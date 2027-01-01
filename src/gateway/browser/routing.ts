import { Hono } from "hono";
import { BROWSER_TOOLS, SESSION_END_TOOL, THREAD_END_TOOL, DEFAULT_CALL_TIMEOUT_MS, REQUEST_GROUP_CALL_TIMEOUT_MS, UPLOAD_CALL_TIMEOUT_MS, WAIT_CALL_TIMEOUT_MS, validateOpenUrl, type BrowserErrorCode, type BrowserTool, type CallRequest, type CallResult, type PeerBrowser } from "../../browser/protocol.ts";
import { stableChatId } from "../../browser/chat-id.ts";
import { validateToolArgs } from "../../browser/tool-args.ts";
import type { BrowserAgent, BrowserBinding } from "../../browser/types.ts";
import type { GatewayMetrics } from "../metrics.ts";
import { BodyTooLarge, readBoundedText } from "../pair-common.ts";
import type { ChatAuth } from "./chat-auth.ts";
import { authAgentToken, authBrowserToken } from "./auth.ts";
import type { BrowserHub } from "./hub.ts";
import type { BrowserDeps } from "./deps.ts";

/**
 * The caller of a browser call: the (provider, identity) of an agent token. The provider is absent for a token from before
 * providers (see `BrowserAgent`) and for a chat principal (a chat scope replaces the binding rules).
 */
export type CallerRef = BrowserAgent;

/**
 * Connected bindings an agent may use: pinned to its (provider, identity), or bound to a pool it currently belongs to. A binding
 * with a provider serves the tokens of that provider only. A binding stored without one serves every provider's token of the
 * name, as before providers were part of the key. Pool members are read from the binding's provider registry, or from all of
 * them for a binding with none. A caller with no provider (a token from before providers) matches no provider binding.
 */
export async function allowedBindings(agent: BrowserAgent, connected: BrowserBinding[], poolMembers: (pool: string, provider?: string) => Promise<string[]>): Promise<BrowserBinding[]> {
  const out: BrowserBinding[] = [];
  for (const b of connected) {
    const bound = b.target.provider;
    if (bound !== undefined && bound !== agent.provider) continue;
    if (b.target.kind === "identity") {
      if (b.target.identity === agent.identity) out.push(b);
    } else if ((await poolMembers(b.target.pool, bound)).includes(agent.identity)) out.push(b);
  }
  return out;
}

/**
 * Connected provider-scoped bindings that would serve this agent if its token had a provider: the cause of a "no browser" answer for a
 * token from before providers. Empty for a token that has a provider.
 */
async function providerBindingsOf(agent: BrowserAgent, connected: BrowserBinding[], poolMembers: (pool: string, provider?: string) => Promise<string[]>): Promise<BrowserBinding[]> {
  if (agent.provider !== undefined) return [];
  const out: BrowserBinding[] = [];
  for (const b of connected) {
    const bound = b.target.provider;
    if (bound === undefined) continue;
    if (b.target.kind === "identity" ? b.target.identity === agent.identity : (await poolMembers(b.target.pool, bound)).includes(agent.identity)) out.push(b);
  }
  return out;
}

/**
 * Session sent to the extension. Identity bindings keep the caller's real identity. A pool
 * binding owns tabs per pool, not per member (the active member changes on every swap), so the
 * identity is `pool:<P>` and the tab group title is the session name alone; the caller was already checked
 * to be a live member of P.
 */
export function forwardedSession(b: BrowserBinding, identity: string, id: string, label: string, chatId?: string, rootChatId?: string): { id: string; identity: string; label: string; chatId?: string; rootChatId?: string } {
  const chat = { ...(chatId ? { chatId } : {}), ...(rootChatId ? { rootChatId } : {}) };
  if (b.target.kind !== "pool") return { id, identity, label, ...chat };
  return { id, identity: `pool:${b.target.pool}`, label: label.slice(0, 80), ...chat };
}

/** A chat call may use one binding and the tabs linked to the chat. Nothing else. */
export interface CallScope { binding: string; color: string; linked: ReadonlySet<number> }

/** Session ids that start with this belong to chats. Only a chat token may use them. */
const RESERVED_SESSION_PREFIX = "chat:";
export const usesReservedSessionId = (id: string): boolean => id.toLowerCase().startsWith(RESERVED_SESSION_PREFIX);

/** Tools a chat may call without a `tabId`. */
const TABLESS_TOOLS: ReadonlySet<string> = new Set(["tabs_context", "tabs_create", "wait"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);


/** The hub surface the call routes need. The cluster hub adds cancel fan-out between replicas. */
export type CallHub = Pick<BrowserHub, "connected" | "call" | "abort" | "revoke" | "extensionVersion"> & {
  /** Opens a validated http/https URL in a connected browser tab. */
  openUrl?: BrowserHub["openUrl"];
  /** Tells the other replicas to abort the in-flight MCP call with this key (the call may run on any replica). */
  broadcastCancel?(key: string): void;
  /** Registers the handler for cancels that arrive from other replicas. */
  onCancel?(handler: (key: string) => void): void;
};

export interface CallDeps extends BrowserDeps {
  hub: CallHub;
  metrics?: GatewayMetrics;
  /** Resolves per-chat tokens. Without it, every chat token is refused. */
  chat?: ChatAuth;
}

/** An HTTP-shaped answer: `/browser/call` returns it as is, the MCP endpoint reads the `CallResult` out of it. */
export interface CallOutcome { status: number; body: CallResult | { error: string } }

/** The (provider, identity) behind `Authorization: Bearer <agent token>`, or undefined. Shared by `/browser/call` and `/browser/mcp`. */
export async function agentFromRequest(deps: Pick<BrowserDeps, "store">, req: Request): Promise<BrowserAgent | undefined> {
  const m = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "");
  return m?.[1] ? authAgentToken(deps.store, m[1].trim()) : undefined;
}

/**
 * The call path behind `POST /browser/call`, as a function: the MCP endpoint runs the same code in-process.
 * `body` is the untrusted `{browser?, session, tool, args}` object. Tool-level failures are status 200 with `ok:false`.
 */
export function createBrowserCaller(deps: CallDeps): (agent: CallerRef, body: unknown, signal?: AbortSignal, scope?: CallScope) => Promise<CallOutcome> {
  const fail = (id: string, tool: string, error: BrowserErrorCode, message: string): CallOutcome => {
    deps.metrics?.browserCall(tool, error, 0);
    return { status: 200, body: { id, ok: false, error, message } };
  };
  const reject = (status: number, error: string): CallOutcome => ({ status, body: { error } });
  const poolMembers = async (pool: string, provider?: string): Promise<string[]> => (await deps.browserPoolMembers?.(pool, provider)) ?? [];

  return async (agent, body, signal, scope) => {
    const { identity } = agent;
    if (!isObj(body) || !isObj(body.session) || typeof body.session.id !== "string" || body.session.id === "" || body.session.id.length > 128) return reject(400, "session.id is required");
    if (!scope && usesReservedSessionId(body.session.id)) return reject(400, "reserved session id prefix");
    const tool = body.tool;
    if (typeof tool !== "string" || (tool !== SESSION_END_TOOL && !(BROWSER_TOOLS as readonly string[]).includes(tool))) return reject(400, "unknown tool");
    if (body.args !== undefined && !isObj(body.args)) return reject(400, "args must be an object");
    if (body.browser !== undefined && typeof body.browser !== "string") return reject(400, "browser must be a string");
    const id = crypto.randomUUID();
    const args = (body.args ?? {}) as Record<string, unknown>;
    // An upload carries file content only. A path (or anything else outside the schema) and an oversized upload stop here, before any browser sees them.
    if (tool === "upload_file") {
      const invalid = validateToolArgs("upload_file", args);
      if (invalid) return reject(400, invalid);
    }
    const label = typeof body.session.label === "string" ? body.session.label.slice(0, 80) : "";
    // The chat id is optional: an older shim sends none. A malformed one is dropped, never an error.
    const chatId = typeof body.session.chatId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.session.chatId) ? body.session.chatId : undefined;

    const rootChatId = typeof body.session.rootChatId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.session.rootChatId) ? body.session.rootChatId : undefined;

    const connected = deps.hub.connected();
    // A chat scope replaces the identity rules: the one binding that made the chat, and only if it is connected.
    const allowed = scope ? connected.filter((b) => b.name === scope.binding) : await allowedBindings(agent, connected, poolMembers);
    if (scope && tool !== "list_browsers" && tool !== SESSION_END_TOOL) {
      // `tabs_create` stays allowed: the extension links the created tab to the chat and sends `chat.link` before the result.
      if (tool === "tabs_create" && args.groupId !== undefined) return fail(id, tool, "forbidden_tab", "A chat cannot open a tab in a granted group.");
      const needsTab = !TABLESS_TOOLS.has(tool);
      if (needsTab || "tabId" in args) {
        const t = args.tabId;
        if (typeof t !== "number" || !scope.linked.has(t)) return fail(id, tool, "forbidden_tab", `Tab ${typeof t === "number" || typeof t === "string" ? String(t).slice(0, 40) : "(none)"} is not linked to this chat.`);
      }
    }
    const session = (b: BrowserBinding, sid: string): CallRequest["session"] => ({ ...forwardedSession(b, identity, sid, label, scope ? undefined : chatId, scope ? undefined : rootChatId), ...(scope ? { color: scope.color, chat: true as const } : {}) });
    if (tool === "list_browsers") {
      deps.metrics?.browserCall(tool, "ok", 0);
      return { status: 200, body: { id, ok: true, content: [{ type: "text", text: JSON.stringify(allowed.map(summary)) }] } satisfies CallResult };
    }
    if (tool === SESSION_END_TOOL) {
      const sessionId = body.session.id;
      // Best-effort notice: tell the named browser, else every browser this identity may drive (the caller cannot know which one holds the session's tabs).
      const targets = !scope && typeof body.browser === "string" ? allowed.filter((b) => b.name === body.browser) : allowed;
      await Promise.all(targets.map((b) => deps.hub.call(b.name, { id: crypto.randomUUID(), session: session(b, sessionId), tool: SESSION_END_TOOL, args }, 5_000).catch(() => undefined)));
      deps.metrics?.browserCall(tool, "ok", 0);
      return { status: 200, body: { id, ok: true, content: [{ type: "text", text: "ok" }] } satisfies CallResult };
    }
    let chosen: BrowserBinding | undefined;
    if (scope) {
      // The `browser` argument is ignored: a chat has one browser.
      chosen = allowed[0];
      if (!chosen) return fail(id, tool, "no_browser", "The browser of this chat is not connected.");
    } else if (typeof body.browser === "string") {
      chosen = allowed.find((b) => b.name === body.browser);
      if (!chosen) {
        if (connected.some((b) => b.name === body.browser)) return reject(403, "browser not available to this identity");
        return fail(id, tool, "no_browser", "That browser is not connected.");
      }
    } else if (allowed.length === 0) {
      const blocking = await providerBindingsOf(agent, connected, poolMembers);
      if (blocking.length > 0) {
        const providers = [...new Set(blocking.map((b) => b.target.provider))].join(", ");
        return fail(id, tool, "no_browser", `This agent token has no provider (it is from before providers), and the connected browser binding for ${identity} serves a token of provider ${providers} only. Mint a token for that provider: ais browser agent-token ${identity} --tool=${blocking[0]!.target.provider}`);
      }
      return fail(id, tool, "no_browser", "No browser is bound to this identity and connected.");
    } else if (allowed.length > 1) {
      return fail(id, tool, "ambiguous_browser", `Several browsers are connected (${allowed.map((b) => b.name).join(", ")}); pass \`browser\`.`);
    } else chosen = allowed[0];
    if (!chosen) return fail(id, tool, "no_browser", "No browser is bound to this identity and connected.");

    const onAbort = (): void => deps.hub.abort(id);
    signal?.addEventListener("abort", onAbort, { once: true });
    const result = await deps.hub.call(
      chosen.name,
      { id, session: session(chosen, body.session.id), tool: tool as BrowserTool, args },
      tool === "wait" ? WAIT_CALL_TIMEOUT_MS + 5_000 : tool === "upload_file" ? UPLOAD_CALL_TIMEOUT_MS : tool === "request_group" ? REQUEST_GROUP_CALL_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS,
    );
    signal?.removeEventListener("abort", onAbort);
    if (scope && tool === "tabs_context" && result.ok) return { status: 200, body: scopeTabsContext(result, scope.linked) };
    return { status: 200, body: result };
  };
}

/**
 * Defence in depth: a chat sees only its linked tabs. The reply drops `otherTabs` and `grantedGroups`, and keeps the
 * `sessionTabs` entries that are linked. A reply this code cannot read is refused, not passed through.
 */
function scopeTabsContext(result: Extract<CallResult, { ok: true }>, linked: ReadonlySet<number>): CallResult {
  try {
    const content = result.content.map((c) => {
      if (c.type !== "text") throw new Error("unexpected content");
      const v = JSON.parse(c.text) as unknown;
      if (!isObj(v)) throw new Error("unexpected shape");
      const mine = Array.isArray(v.sessionTabs) ? v.sessionTabs.filter((t) => isObj(t) && typeof t.tabId === "number" && linked.has(t.tabId)) : [];
      return { ...c, text: JSON.stringify({ ...v, sessionTabs: mine, otherTabs: [], grantedGroups: [] }) };
    });
    return { ...result, content };
  } catch {
    return { id: result.id, ok: false, error: "internal", message: "The tab list could not be read." };
  }
}

const summary = (b: BrowserBinding) => ({ name: b.name, profileLabel: b.profileLabel, target: b.target });

/** The active browser binding behind `Authorization: Bearer <browser token>`, or undefined. */
export async function browserFromRequest(deps: Pick<BrowserDeps, "store">, req: Request): Promise<BrowserBinding | undefined> {
  const m = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "");
  return m?.[1] ? authBrowserToken(deps.store, m[1].trim()) : undefined;
}

const toPeerBrowser = (b: BrowserBinding): PeerBrowser => ({ id: b.name, label: b.profileLabel || b.name, online: true });

/** Largest request body for `/browser/call`: matches `/browser/mcp` (base64 file uploads plus envelope). */
export const CALL_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Largest request body for `/browser/open-url`: carries only `{ targetBrowserId, url }`. */
export const OPEN_URL_MAX_BODY_BYTES = 64 * 1024;

/** Agent and paired-browser routes, mounted at /browser. Tool-level failures are 200 with `ok:false`; HTTP errors are for auth and malformed requests. */
export function createCallRoutes(deps: CallDeps): Hono {
  const hono = new Hono();
  const caller = createBrowserCaller(deps);
  hono.post("/call", async (c) => {
    const a = await agentFromRequest(deps, c.req.raw);
    if (!a) return c.json({ error: "unauthorised" }, 401);
    let text: string;
    try {
      text = await readBoundedText(c.req.raw, CALL_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge) return c.json({ error: "request body too large" }, 413);
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const out = await caller(a, body, c.req.raw.signal);
    return c.json(out.body, out.status as 200);
  });
  hono.get("/peers", async (c) => {
    const self = await browserFromRequest(deps, c.req.raw);
    if (!self) return c.json({ error: "unauthorised" }, 401);
    const peers = deps.hub
      .connected()
      .filter((b) => b.name !== self.name)
      .map(toPeerBrowser)
      .sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()) || a.id.localeCompare(b.id));
    return c.json({ self: self.name, peers });
  });
  hono.post("/open-url", async (c) => {
    const self = await browserFromRequest(deps, c.req.raw);
    if (!self) return c.json({ error: "unauthorised" }, 401);
    let text: string;
    try {
      text = await readBoundedText(c.req.raw, OPEN_URL_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge) return c.json({ error: "request body too large" }, 413);
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    if (!isObj(body) || typeof body.targetBrowserId !== "string" || !body.targetBrowserId.trim()) {
      return c.json({ error: "targetBrowserId is required" }, 400);
    }
    const checked = validateOpenUrl(body.url);
    if (!checked.ok) return c.json({ error: checked.error }, 400);
    if (!deps.hub.openUrl) return c.json({ error: "open_url is not available" }, 501);
    const result = await deps.hub.openUrl(body.targetBrowserId.trim(), checked.url);
    return c.json(result, 200);
  });
  hono.delete("/threads/:thread", async (c) => {
    const a = await agentFromRequest(deps, c.req.raw);
    if (!a) return c.json({ error: "unauthorised" }, 401);
    const rawThread = c.req.param("thread");
    if (!rawThread || rawThread.length > 512) return c.json({ error: "thread is required (max 512 chars)" }, 400);
    const normalized = stableChatId({ T3CODE_THREAD_ID: rawThread });
    if (!normalized) return c.json({ error: "invalid thread id" }, 400);
    const scope = c.req.query("scope") ?? "thread";
    if (scope !== "thread" && scope !== "root") return c.json({ error: "scope must be thread or root" }, 400);
    const browser = c.req.query("browser")?.trim() || undefined;
    const poolMembers = async (pool: string, provider?: string): Promise<string[]> => (await deps.browserPoolMembers?.(pool, provider)) ?? [];
    const connected = deps.hub.connected();
    const allowed = await allowedBindings(a, connected, poolMembers);
    let targets: BrowserBinding[];
    if (browser) {
      const found = allowed.find((b) => b.name === browser);
      if (!found) {
        if (connected.some((b) => b.name === browser)) return c.json({ error: "browser not available to this identity" }, 403);
        targets = [];
      } else {
        targets = [found];
      }
    } else {
      targets = allowed;
    }
    const results = await Promise.all(
      targets.map(async (b): Promise<
        | { ok: true; browser: string; result: CallResult }
        | { ok: false; browser: string; error: "timeout"; message: string }
      > => {
        try {
          const r = await deps.hub.call(
            b.name,
            {
              id: crypto.randomUUID(),
              session: forwardedSession(b, a.identity, "thread-end", "thread end"),
              tool: THREAD_END_TOOL,
              args: { thread: normalized, scope },
            },
            5_000,
          );
          return { ok: true, browser: b.name, result: r };
        } catch (err) {
          return { ok: false, browser: b.name, error: "timeout", message: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    let sessionsEnded = 0;
    const failed: Array<{ browser: string; error: string; message: string }> = [];
    for (const entry of results) {
      if (!entry.ok) {
        failed.push({ browser: entry.browser, error: entry.error, message: entry.message });
        deps.metrics?.browserCall(THREAD_END_TOOL, entry.error, 0);
        continue;
      }
      const r = entry.result;
      if (!r.ok) {
        failed.push({ browser: entry.browser, error: r.error, message: r.message });
        deps.metrics?.browserCall(THREAD_END_TOOL, r.error, 0);
        continue;
      }
      const text = r.content.find((item) => item.type === "text")?.text;
      if (!text) {
        failed.push({ browser: entry.browser, error: "internal", message: "empty extension response" });
        deps.metrics?.browserCall(THREAD_END_TOOL, "internal", 0);
        continue;
      }
      try {
        const parsed = JSON.parse(text) as { sessionsEnded?: unknown };
        if (typeof parsed.sessionsEnded !== "number" || !Number.isFinite(parsed.sessionsEnded) || parsed.sessionsEnded < 0) {
          failed.push({ browser: entry.browser, error: "internal", message: "invalid extension response" });
          deps.metrics?.browserCall(THREAD_END_TOOL, "internal", 0);
          continue;
        }
        sessionsEnded += parsed.sessionsEnded;
        deps.metrics?.browserCall(THREAD_END_TOOL, "ok", 0);
      } catch {
        failed.push({ browser: entry.browser, error: "internal", message: "malformed extension response" });
        deps.metrics?.browserCall(THREAD_END_TOOL, "internal", 0);
      }
    }
    if (targets.length === 0) deps.metrics?.browserCall(THREAD_END_TOOL, "ok", 0);
    if (failed.length > 0) {
      return c.json({ ok: false, thread: normalized, scope, browsers: targets.length, sessionsEnded, failed }, 502);
    }
    return c.json({ ok: true, thread: normalized, scope, browsers: targets.length, sessionsEnded }, 200);
  });
  return hono;
}
