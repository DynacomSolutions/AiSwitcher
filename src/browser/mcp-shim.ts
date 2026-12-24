import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { findCodexThreadId } from "./codex-thread.ts";
import { createInterface } from "node:readline";
import { expandPath } from "../identities/match.ts";
import { allowedAccounts, findPool } from "../identities/pool/swap-pool.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../identities/store.ts";
import { BROWSER_REGISTRIES, BROWSER_TOKEN_FILE_ENV, type BrowserTool } from "./clients.ts";
import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { chatNameResolver, type ChatTool } from "./chat-name.ts";
import { agentSessionId, sessionName } from "./session-label.ts";
import { stableChatId } from "./chat-id.ts";
import { resolveRootThread } from "./t3-root-thread.ts";
import { BROWSER_TOOLS, SESSION_END_TOOL, type CallResult } from "./protocol.ts";
import { mcpTools } from "./tool-schemas.ts";
import { BROWSER_INSTRUCTIONS, LATEST_VERSION, STOPPED_BY_USER_NOTE, SUPPORTED_VERSIONS, errorResult, mapCallResult, type McpContent } from "./mcp-core.ts";
import { readUploadFiles } from "./upload.ts";

export { BROWSER_INSTRUCTIONS, STOPPED_BY_USER_NOTE, mapCallResult };

export const BROWSER_TOKEN_FILE = "ais-browser-token";
const FETCH_TIMEOUT_MS = 130_000;
/** The end notice must never hold the agent's exit up for long. */
export const SESSION_END_TIMEOUT_MS = 2_000;

/** Shims that made at least one browser call (only those announce their end) and those that already did. */
const usedContexts = new WeakSet<ShimContext>();
const endedContexts = new WeakSet<ShimContext>();
/** The last chat-name label seen per shim: reused by the end notice and when a lookup is slow. */
const lastLabels = new WeakMap<ShimContext, string>();
/** A chat-name lookup that takes longer than this is left running in the background; the call goes ahead with the last known label. */
export const CHAT_NAME_WAIT_MS = 1_000;

export interface ShimContext {
  /** Gateway root URL, resolved on each call. */
  gatewayUrl(): Promise<string | undefined>;
  /** Agent token, resolved on each call. */
  token(): Promise<string | undefined>;
  session: { id: string; identity: string; label: string; /** Stable chat id (T3 thread id). Absent: the label alone keys the chat. */ chatId?: string; /** Chat id of the root T3 thread. */ rootChatId?: string };
  /** The root T3 thread (id and title), looked up on each call (the pod route and the database answers are cached for 30 s). Absent: no root id is sent. */
  resolveRoot?(): Promise<{ chatId: string; title?: string } | undefined>;
  /** The session's current chat name, looked up on each call (cached briefly). Absent: `session.label` is used as is. */
  chatName?(): Promise<string>;
  /**
   * Pool mode: resolves the pool's current active member and that member's token on each call.
   * `error` is a ready tool error text. Overrides `token` and `session.identity`/`label`.
   */
  resolveAuth?(): Promise<{ identity?: string; token?: string; error?: string }>;
  fetch: typeof fetch;
  /** In-flight tools/call requests by JSON-RPC id, aborted by notifications/cancelled. */
  inflight?: Map<string | number, AbortController>;
}

interface RpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

async function callTool(ctx: ShimContext, name: string, rawArgs: unknown, signal?: AbortSignal, timeoutMs = FETCH_TIMEOUT_MS, internal = false): Promise<{ isError?: true; content: McpContent[] }> {
  if (!internal && !(BROWSER_TOOLS as readonly string[]).includes(name)) return errorResult(`bad_args: unknown tool ${name}`);
  if (!internal) usedContexts.add(ctx);
  const { browser, ...args } = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<string, unknown>;
  if (name === "upload_file" && args.paths !== undefined) {
    // The files are on this machine (the agent's). Only their content travels on: no path reaches the gateway or Chrome.
    try {
      args.files = await readUploadFiles(args.paths);
    } catch (e) {
      return errorResult(`bad_args: ${e instanceof Error ? e.message : String(e)}`);
    }
    delete args.paths;
  }
  let session = ctx.session;
  const root = !internal && ctx.resolveRoot ? await ctx.resolveRoot().catch(() => undefined) : undefined;
  if (root) session = { ...session, rootChatId: root.chatId, ...(root.title ? { label: root.title } : {}) };
  // The end notice never waits for a chat-name lookup (it can rescan large transcripts): it reuses the last label.
  if (internal) {
    const last = lastLabels.get(ctx);
    if (last) session = { ...session, label: last };
  } else if (ctx.chatName) {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve(lastLabels.get(ctx) ?? ""), CHAT_NAME_WAIT_MS).unref?.());
    const label = await Promise.race([ctx.chatName().catch(() => ""), slow]);
    // The root title names the group; the own chat name only fills in when no root title is known.
    if (label && !root?.title) {
      lastLabels.set(ctx, label);
      session = { ...session, label };
    }
  }
  let token: string | undefined;
  let url: string | undefined;
  if (ctx.resolveAuth) {
    const auth = await ctx.resolveAuth();
    if (auth.error !== undefined || !auth.identity) return errorResult(auth.error ?? "internal: cannot resolve the active pool member");
    token = auth.token;
    session = { id: ctx.session.id, identity: auth.identity, label: session.label, ...(ctx.session.chatId ? { chatId: ctx.session.chatId } : {}), ...(session.rootChatId ? { rootChatId: session.rootChatId } : {}) };
    url = await ctx.gatewayUrl();
  } else {
    [url, token] = await Promise.all([ctx.gatewayUrl(), ctx.token()]);
  }
  if (!url) return errorResult("internal: AIS_GATEWAY_PROXY_URL is not set (env or ~/.secrets)");
  if (!token) return errorResult("internal: no ais-browser-token found; run `ais browser agent-token <identity>`");
  let res: Response;
  try {
    res = await ctx.fetch(`${url.replace(/\/+$/, "")}/browser/call`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      body: JSON.stringify({ ...(typeof browser === "string" ? { browser } : {}), session, tool: name, args }),
    });
  } catch (e) {
    if (signal?.aborted) return errorResult("internal: cancelled");
    return errorResult(`internal: gateway unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.status !== 200) {
    const detail = await res.json().then((j) => (j as { error?: unknown }).error, () => undefined);
    return errorResult(`internal: gateway returned ${res.status}${typeof detail === "string" ? ` (${detail})` : ""}`);
  }
  let result: CallResult;
  try {
    result = (await res.json()) as CallResult;
  } catch {
    return errorResult("internal: gateway returned invalid JSON");
  }
  return mapCallResult(result);
}

/**
 * Best-effort notice that this agent session ended, so the extension can close the tabs the session created. Sent at most once, and only when the
 * session made a browser call. Never throws and never waits longer than SESSION_END_TIMEOUT_MS. An older gateway or extension just rejects it.
 */
export async function sendSessionEnd(ctx: ShimContext): Promise<void> {
  if (!usedContexts.has(ctx) || endedContexts.has(ctx)) return;
  endedContexts.add(ctx);
  const deadline = new Promise<void>((resolve) => setTimeout(resolve, SESSION_END_TIMEOUT_MS).unref?.());
  await Promise.race([callTool(ctx, SESSION_END_TOOL, {}, undefined, SESSION_END_TIMEOUT_MS, true).then(() => {}, () => {}), deadline]);
}

/** Handles one JSON-RPC message; undefined for notifications. */
export async function handleRpc(msg: RpcMessage, ctx: ShimContext): Promise<object | undefined> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id ?? null, result });
  if (typeof msg.method !== "string") return undefined;
  if (msg.method === "notifications/cancelled") {
    const rid = msg.params?.requestId;
    if (typeof rid === "string" || typeof rid === "number") ctx.inflight?.get(rid)?.abort();
    return undefined;
  }
  if (msg.id === undefined || msg.id === null) return undefined;
  switch (msg.method) {
    case "initialize":
      return reply({ protocolVersion: SUPPORTED_VERSIONS.includes(String(msg.params?.protocolVersion)) ? msg.params?.protocolVersion : LATEST_VERSION, capabilities: { tools: {} }, serverInfo: { name: "ais-browser", version: "1" }, instructions: BROWSER_INSTRUCTIONS });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: mcpTools() });
    case "tools/call": {
      const p = msg.params ?? {};
      const ac = new AbortController();
      ctx.inflight?.set(msg.id, ac);
      try {
        return reply(await callTool(ctx, String(p.name ?? ""), p.arguments, ac.signal));
      } finally {
        ctx.inflight?.delete(msg.id);
      }
    }
    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } };
  }
}

export interface ShimOptions { configDir?: string; identity?: string; gateway?: string; pool?: string; tool?: string; registryPath?: string }

/** Parses `--config-dir <d> --identity <n> --gateway <u> --pool <p> --tool <t>` (also `--flag=value`). Unknown args are ignored. */
export function parseShimArgs(argv: string[]): ShimOptions {
  const out: ShimOptions = {};
  const keys = { "--config-dir": "configDir", "--identity": "identity", "--gateway": "gateway", "--pool": "pool", "--tool": "tool" } as const;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (!(flag in keys)) continue;
    const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (value) out[keys[flag as keyof typeof keys]] = value;
  }
  return out;
}

async function readToken(env: NodeJS.ProcessEnv, configDir?: string): Promise<string | undefined> {
  const dirs = [configDir, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME];
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const t = (await readFile(join(dir, BROWSER_TOKEN_FILE), "utf8")).trim();
      if (t) return t;
    } catch {}
  }
  const envFile = env[BROWSER_TOKEN_FILE_ENV]?.trim();
  if (envFile) {
    try {
      const t = (await readFile(envFile, "utf8")).trim();
      if (t) return t;
    } catch {}
  }
  return undefined;
}

export async function readTokenFile(dir: string): Promise<string | undefined> {
  try {
    return (await readFile(join(dir, BROWSER_TOKEN_FILE), "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Active member of swap pool `poolName` (read fresh from the registry) and its token. */
export async function resolvePoolAuth(poolName: string, tool: string, registryPath?: string): Promise<{ identity?: string; token?: string; error?: string }> {
  const cfg = BROWSER_REGISTRIES[tool as BrowserTool];
  if (!cfg) return { error: `internal: no identity registry for ${tool}` };
  let file;
  try {
    file = await loadIdentitiesFile(registryPath ?? cfg.identitiesJsonPath);
  } catch (e) {
    return { error: `internal: cannot read ${tool} identities: ${e instanceof Error ? e.message : String(e)}` };
  }
  const pool = findPool(file, poolName);
  if (!pool) return { error: `internal: swap pool ${poolName} not found` };
  const active = pool.swapPool.active;
  if (!active) return { error: `internal: swap pool ${poolName} has no active member` };
  const member = findIdentityByNameOrAlias(file.identities, active);
  const name = member?.name ?? active;
  if (!member) return { identity: name, error: `active pool member ${name} of pool ${pool.name} is not a known identity` };
  if (isRetired(member)) return { identity: name, error: `active pool member ${name} of pool ${pool.name} is retired` };
  if (!allowedAccounts(pool).includes(member.name)) return { identity: name, error: `active pool member ${name} is not allowed in pool ${pool.name}` };
  const token = await readTokenFile(expandPath(member.configDir));
  if (!token) return { identity: name, error: `no AIS Browser agent token for identity ${name}; run ais browser agent-token ${name}` };
  return { identity: name, token };
}

/** Everything one session context needs, from explicit values (the stdio shim reads them from its env, the shared daemon from request headers). */
export interface ContextSpec {
  /** Session key: sent to the gateway as `session.id`. */
  id: string;
  identity: string;
  tool?: ChatTool;
  /** Folder that holds the browser token (identity mode). */
  configDir?: string;
  /** Folders that may hold the transcript of the session, for the chat name. */
  configDirs: string[];
  gateway?: string;
  /** Swap pool name: resolves the active member on each call. */
  pool?: string;
  /** Tool whose registry resolves the pool (default: `tool`, else claude). */
  poolTool?: string;
  registryPath?: string;
  /** Transcript id, or a lookup for it, for the chat name. */
  lookup?: string | (() => Promise<string | undefined>);
  cwd?: string;
  /** Env used for the token fallback, the gateway URL, the T3 title and the label (T3CODE_*, AIS_SESSION_NAME, CLAUDE_CONFIG_DIR, CODEX_HOME). */
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

export function contextFromSpec(spec: ContextSpec): ShimContext {
  const { env, tool } = spec;
  const chatId = stableChatId(env);
  return {
    ...(chatId ? { resolveRoot: () => resolveRootThread(env) } : {}),
    chatName: chatNameResolver({ ...(tool && spec.lookup ? { tool, id: spec.lookup } : { tool }), configDirs: spec.configDirs, ...(spec.cwd ? { cwd: spec.cwd } : {}) }, env),
    gatewayUrl: async () => spec.gateway || env.AIS_GATEWAY_PROXY_URL || (await readSecretsKey("AIS_GATEWAY_PROXY_URL")),
    token: () => readToken(env, spec.configDir),
    ...(spec.pool ? { resolveAuth: () => resolvePoolAuth(spec.pool!, spec.poolTool ?? tool ?? "claude", spec.registryPath) } : {}),
    session: { id: spec.id, identity: spec.identity, label: sessionName(env, tool, spec.cwd), ...(chatId ? { chatId } : {}) },
    fetch: spec.fetch ?? fetch,
    inflight: new Map(),
  };
}

export function contextFromEnv(env: NodeJS.ProcessEnv = process.env, opts: ShimOptions = {}): ShimContext {
  // Without a session id from the agent, key the session on the parent agent process: a respawned shim keeps the same session (and tab group) instead of starting a new one.
  const claudeId = env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID;
  const id = claudeId || env.CODEX_SESSION_ID || `agent-${process.ppid}`;
  const identity = opts.identity || env.AI_PROFILE_SWITCHER_SESSION || "agent";
  const tool: ChatTool | undefined = claudeId ? "claude" : env.CODEX_SESSION_ID || opts.tool === "codex" ? "codex" : opts.tool === "claude" ? "claude" : undefined;
  // The plugin MCP server gets no session id in its env: a Claude agent process holds `--session-id=<uuid>` on its command line. Only a Claude session looks there.
  const cmdId = !claudeId && tool === "claude" && env === process.env ? agentSessionId() : undefined;
  const codexHome = env.CODEX_HOME || join(homedir(), ".codex");
  const configDirs = [...new Set([opts.configDir, tool === "codex" ? codexHome : env.CLAUDE_CONFIG_DIR].filter((d): d is string => !!d))];
  // The session key stays `agent-<ppid>` for Codex without an id in the env; only the NAME lookup finds the thread.
  const claudeLookupId = claudeId || cmdId;
  const lookup = tool === "claude" && claudeLookupId ? claudeLookupId : tool === "codex" ? (env.CODEX_SESSION_ID || (() => findCodexThreadId(configDirs[0] ?? codexHome, process.ppid, process.cwd()))) : undefined;
  return contextFromSpec({
    id,
    identity,
    ...(tool ? { tool } : {}),
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    configDirs,
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    ...(opts.pool ? { pool: opts.pool } : {}),
    ...(opts.tool ? { poolTool: opts.tool } : {}),
    ...(opts.registryPath ? { registryPath: opts.registryPath } : {}),
    ...(lookup ? { lookup } : {}),
    env,
  });
}

/** Stdio MCP server: newline-delimited JSON-RPC on stdin/stdout; resolves when stdin closes. */
export async function runMcpShim(ctx: ShimContext = contextFromEnv(process.env, parseShimArgs(process.argv)), input: NodeJS.ReadableStream = process.stdin, write: (line: string) => void = (l) => process.stdout.write(l)): Promise<void> {
  const onSignal = (): void => { void sendSessionEnd(ctx).finally(() => process.exit(0)); };
  const signals = input === process.stdin ? (["SIGTERM", "SIGINT", "SIGHUP"] as const) : [];
  for (const sig of signals) process.on(sig, onSignal);
  try {
    await serve(ctx, input, write);
  } finally {
    for (const sig of signals) process.off(sig, onSignal);
  }
  await sendSessionEnd(ctx);
}

async function serve(ctx: ShimContext, input: NodeJS.ReadableStream, write: (line: string) => void): Promise<void> {
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input })) {
    if (!line.trim()) continue;
    const task = (async () => {
      let msg: RpcMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } })}\n`);
          return;
        }
        msg = parsed as RpcMessage;
      } catch {
        write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
        return;
      }
      const out = await handleRpc(msg, ctx).catch((e) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32603, message: e instanceof Error ? e.message : String(e) } }));
      if (out) write(`${JSON.stringify(out)}\n`);
    })().finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}
