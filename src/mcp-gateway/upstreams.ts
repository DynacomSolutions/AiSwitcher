import { readFile } from "node:fs/promises";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, ToolListChangedNotificationSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { stableChatId } from "../browser/chat-id.ts";
import { launchHeaders } from "../browser/mcp-launch.ts";
import { launchSessionLabel } from "../browser/session-label.ts";
import { resolveRootThread, type T3Root } from "../browser/t3-root-thread.ts";
import { t3ThreadTitle } from "../browser/t3-thread-title.ts";
import { expandPath } from "../identities/match.ts";
import type { Upstream } from "./config.ts";
import { MOMENTO_SERVER_NAME, type MomentoOutageStamp } from "./outage-stamp.ts";
import { fullName, type CatalogueTool } from "./search.ts";

export const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
export const TERMINATE_SESSION_TIMEOUT_MS = 3_000;

/** True when an HTTP upstream URL points at the AIS browser MCP endpoint. */
export function isBrowserMcpUrl(url: URL): boolean {
  return url.pathname.endsWith("/browser/mcp") || url.pathname.endsWith("/browser/mcp/");
}

function detectTool(env: NodeJS.ProcessEnv): string {
  const fromWrapper = env.AI_PROFILE_SWITCHER_TOOL?.trim().toLowerCase();
  if (fromWrapper) return fromWrapper;
  if (env.CLAUDE_CONFIG_DIR || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID) return "claude";
  if (env.CODEX_HOME || env.CODEX_SESSION_ID) return "codex";
  if (env.KIMI_HOME) return "kimi";
  if (env.GROK_HOME) return "grok";
  if (env.OPENCODE_CONFIG_DIR) return "opencode";
  if (env.CRUSH_GLOBAL_CONFIG) return "zai";
  if (env.GEMINI_CLI_HOME) return "gemini";
  return "agent";
}

export interface BrowserUpstreamHeaderDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  resolveRoot?: (env: NodeJS.ProcessEnv) => Promise<T3Root | undefined> | T3Root | undefined;
  readThreadTitle?: (env: NodeJS.ProcessEnv) => string | undefined;
  resolveLabel?: typeof launchSessionLabel;
}

/** Resolves `X-AIS-*` browser session headers for an AIS browser MCP upstream. */
export async function resolveBrowserUpstreamHeaders(deps: BrowserUpstreamHeaderDeps = {}): Promise<Record<string, string>> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const tool = detectTool(env);
  const chatId = stableChatId(env);
  const root = chatId === undefined ? undefined : await Promise.resolve((deps.resolveRoot ?? resolveRootThread)(env)).catch(() => undefined);
  const readTitle = deps.readThreadTitle ?? t3ThreadTitle;
  const title = root?.title || readTitle(env);
  const label = title || (await (deps.resolveLabel ?? launchSessionLabel)(env, tool, cwd, () => undefined).catch(() => "")) || undefined;
  return launchHeaders({ label, chatId, rootChatId: root?.chatId });
}

/** What the pool needs from one connected upstream. The SDK client provides it; tests supply fakes. */
export interface UpstreamClient {
  listTools(): Promise<Tool[]>;
  callTool(tool: string, args: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs: number }): Promise<CallToolResult>;
  onToolsChanged(listener: () => void): void;
  onClose?(listener: () => void): void;
  close(opts?: { terminateSession?: boolean }): Promise<void>;
}

export type UpstreamHealthListener = (name: string, state: "ready" | "failed", reason?: string) => void | Promise<void>;

export interface UpstreamPoolOptions {
  outageStamp?: MomentoOutageStamp;
  onUpstreamHealth?: UpstreamHealthListener;
}

export type Connector = (upstream: Upstream) => Promise<UpstreamClient>;

export type UpstreamState =
  | { name: string; state: "idle" }
  | { name: string; state: "starting" }
  | { name: string; state: "ready"; tools: number }
  | { name: string; state: "failed"; reason: string };

/** The text of an error, without anything that looks like a bearer token. */
export function safeReason(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/(bearer\s+)[^\s"']+/gi, "$1[redacted]").slice(0, 300) || "unknown error";
}

async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Connects with the official SDK: a child process for stdio, Streamable HTTP with a bearer token from its file for http. */
export function createSdkConnector(deps: BrowserUpstreamHeaderDeps = {}): Connector {
  return async (upstream) => {
    const client = new Client({ name: "ais-mcp-gateway", version: "1" }, { capabilities: {} });
    let httpTransport: StreamableHTTPClientTransport | undefined;
    if (upstream.kind === "stdio") {
      const env: Record<string, string> = { ...getDefaultEnvironment() };
      for (const key of upstream.env) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
      await client.connect(new StdioClientTransport({ command: expandPath(upstream.command), args: upstream.args, env, stderr: "ignore" }));
    } else {
      const url = new URL(upstream.url);
      const headers: Record<string, string> = isBrowserMcpUrl(url) ? await resolveBrowserUpstreamHeaders(deps) : {};
      if (upstream.tokenFile) {
        const token = (await readFile(expandPath(upstream.tokenFile), "utf8")).trim();
        if (token === "") throw new Error("the token file is empty");
        headers.Authorization = `Bearer ${token}`;
      }
      httpTransport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      await client.connect(httpTransport);
    }
    return {
      listTools: async () => {
        const tools: Tool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : {});
          tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      },
      callTool: async (tool, args, opts) =>
        (await client.callTool({ name: tool, arguments: args }, undefined, { timeout: opts.timeoutMs, ...(opts.signal ? { signal: opts.signal } : {}) })) as CallToolResult,
      onToolsChanged: (listener) => client.setNotificationHandler(ToolListChangedNotificationSchema, async () => listener()),
      onClose: (listener) => {
        const previous = client.onclose;
        client.onclose = () => {
          previous?.();
          listener();
        };
      },
      close: async (opts?: { terminateSession?: boolean }) => {
        if (httpTransport && opts?.terminateSession !== false) {
          await withTimeout(httpTransport.terminateSession(), TERMINATE_SESSION_TIMEOUT_MS, "terminating session").catch(() => undefined);
        }
        await client.close();
      },
    };
  };
}

export const sdkConnector: Connector = createSdkConnector();

interface Slot {
  upstream: Upstream;
  client?: UpstreamClient;
  connecting?: Promise<UpstreamClient>;
  tools?: CatalogueTool[];
  listing?: Promise<CatalogueTool[]>;
  failure?: string;
}

interface ClientLifecycle {
  inFlight: number;
  pendingClose: boolean;
  closed: boolean;
  lost: boolean;
}

/**
 * True when a `callTool` error indicates the upstream transport or session should be detached so the next call reconnects.
 * Keeps the shared client alive on request timeouts, JSON-RPC errors returned by a live server (including server-sent
 * `-32000` when the transport did not close), and HTTP 4xx responses (except HTTP 404 for an expired Streamable HTTP
 * session and HTTP 401/UnauthorizedError so a rotated token file is re-read).
 */
export function shouldResetClient(err: unknown, connectionLost = false): boolean {
  if (err instanceof McpError) {
    return connectionLost && err.code === ErrorCode.ConnectionClosed;
  }
  if (err instanceof UnauthorizedError) {
    return true;
  }
  if (err instanceof StreamableHTTPError) {
    return err.code === 401 || err.code === 404 || err.code === undefined || err.code < 0 || err.code >= 500;
  }
  return true;
}

/**
 * True when a `callTool` error represents a genuine upstream outage (transport/network failure, unexpected connection loss,
 * or HTTP 5xx) rather than a model-triggerable or per-request error (HTTP 4xx, auth 401/403, JSON-RPC error from a live
 * server including `-32000`, or a single slow call timeout).
 */
export function isOutageError(err: unknown, connectionLost = false): boolean {
  if (err instanceof McpError) {
    return connectionLost && err.code === ErrorCode.ConnectionClosed;
  }
  if (err instanceof UnauthorizedError) {
    return false;
  }
  if (err instanceof StreamableHTTPError) {
    return err.code === undefined || err.code < 0 || err.code >= 500;
  }
  return true;
}

/**
 * The upstream servers of one gateway session. Each connects on first use, alone: a slow or failed server never holds up
 * another. A failed connect, listTools, or transport error detaches the dead client (closing it without terminating the
 * remote session once its in-flight calls drain) so the next use reconnects cleanly.
 * Non-empty tool lists are cached until the server says they changed or the transport drops.
 */
export class UpstreamPool {
  private readonly slots = new Map<string, Slot>();
  private readonly lifecycles = new WeakMap<UpstreamClient, ClientLifecycle>();
  private readonly liveClients = new Set<UpstreamClient>();
  private readonly outageStamp?: MomentoOutageStamp;
  private readonly onUpstreamHealth?: UpstreamHealthListener;
  private closing = false;

  constructor(
    upstreams: readonly Upstream[],
    private readonly connector: Connector = sdkConnector,
    private readonly connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    opts: UpstreamPoolOptions = {},
  ) {
    for (const upstream of upstreams) this.slots.set(upstream.name, { upstream });
    this.outageStamp = opts.outageStamp;
    this.onUpstreamHealth = opts.onUpstreamHealth;
  }

  names(): string[] {
    return [...this.slots.keys()];
  }

  hasServer(server: string): boolean {
    return this.slots.has(server);
  }

  /** Returns the already-cached tools of one server without issuing any network call. */
  cachedServerTools(server: string): CatalogueTool[] | undefined {
    return this.slots.get(server)?.tools;
  }

  /**
   * Returns the tools of one server (cached when available, otherwise discovered lazily without mutating health/outage state).
   * Never throws.
   */
  async serverTools(server: string): Promise<CatalogueTool[]> {
    const slot = this.slots.get(server);
    if (!slot) return [];
    if (slot.tools) return slot.tools;
    try {
      return await this.toolsOf(slot, false);
    } catch {
      return [];
    }
  }

  private async reportHealth(name: string, state: "ready" | "failed", reason?: string): Promise<void> {
    if (this.closing) return;
    if (name === MOMENTO_SERVER_NAME && this.outageStamp) {
      if (state === "failed") await this.outageStamp.markFailed(reason ?? "unknown error");
      else await this.outageStamp.markReady();
    }
    if (this.onUpstreamHealth) {
      try {
        await this.onUpstreamHealth(name, state, reason);
      } catch {
        // Best-effort health hook.
      }
    }
  }

  private trackClient(client: UpstreamClient): ClientLifecycle {
    let lc = this.lifecycles.get(client);
    if (!lc) {
      lc = { inFlight: 0, pendingClose: false, closed: false, lost: false };
      this.lifecycles.set(client, lc);
      this.liveClients.add(client);
    }
    return lc;
  }

  private closeClient(client: UpstreamClient, terminateSession: boolean): Promise<void> {
    const lc = this.lifecycles.get(client);
    if (lc) {
      if (lc.closed) return Promise.resolve();
      lc.closed = true;
    }
    this.liveClients.delete(client);
    return client.close({ terminateSession }).catch(() => undefined);
  }

  private detachClient(slot: Slot, expected?: UpstreamClient): boolean {
    const stale = slot.client;
    if (!stale || (expected !== undefined && stale !== expected)) return false;
    slot.client = undefined;
    slot.tools = undefined;
    const lc = this.lifecycles.get(stale);
    if (lc && lc.inFlight > 0) {
      lc.pendingClose = true;
    } else {
      void this.closeClient(stale, false);
    }
    return true;
  }

  private finishInFlight(client: UpstreamClient): void {
    const lc = this.lifecycles.get(client);
    if (!lc) return;
    lc.inFlight = Math.max(0, lc.inFlight - 1);
    if (lc.inFlight === 0 && lc.pendingClose && !lc.closed) {
      void this.closeClient(client, false);
    }
  }

  private async client(slot: Slot): Promise<UpstreamClient> {
    if (this.closing) throw new Error("gateway pool is closing");
    if (slot.client) return slot.client;
    if (!slot.connecting) {
      slot.connecting = withTimeout(this.connector(slot.upstream), this.connectTimeoutMs, "connecting")
        .then(async (client) => {
          if (this.closing) {
            await client.close({ terminateSession: true }).catch(() => undefined);
            throw new Error("gateway pool is closing");
          }
          this.trackClient(client);
          slot.client = client;
          slot.failure = undefined;
          client.onToolsChanged(() => {
            if (slot.client === client) slot.tools = undefined;
          });
          client.onClose?.(() => {
            this.liveClients.delete(client);
            const lc = this.lifecycles.get(client);
            if (lc) {
              if (!lc.closed && !this.closing && slot.client === client) {
                lc.lost = true;
              }
              lc.closed = true;
            }
            if (slot.client === client) {
              slot.client = undefined;
              slot.tools = undefined;
            }
          });
          return client;
        })
        .catch(async (err: unknown) => {
          if (!this.closing) {
            slot.failure = safeReason(err);
            await this.reportHealth(slot.upstream.name, "failed", slot.failure);
          }
          throw err;
        })
        .finally(() => {
          slot.connecting = undefined;
        });
    }
    return slot.connecting;
  }

  private async toolsOf(slot: Slot, updateHealth = true): Promise<CatalogueTool[]> {
    if (slot.tools) return slot.tools;
    if (!slot.listing) {
      slot.listing = (async () => {
        const client = await this.client(slot);
        const lc = this.trackClient(client);
        lc.inFlight++;
        let listed: Tool[];
        try {
          listed = await withTimeout(client.listTools(), this.connectTimeoutMs, "listing tools");
        } catch (err) {
          const isCurrent = slot.client === client || (lc.lost && slot.client === undefined);
          if (!this.closing && isCurrent) {
            this.detachClient(slot, client);
            if (updateHealth) {
              slot.failure = safeReason(err);
              await this.reportHealth(slot.upstream.name, "failed", slot.failure);
            }
          }
          throw err;
        } finally {
          this.finishInFlight(client);
        }
        const server = slot.upstream.name;
        const tools = listed.map((t) => ({ server, tool: t.name, name: fullName(server, t.name), description: t.description ?? "", inputSchema: t.inputSchema }));
        if (!this.closing && slot.client === client) {
          // Do not cache an empty tool list or clear the outage stamp: a transient startup blip should re-discover on the next call.
          if (tools.length > 0) {
            slot.tools = tools;
            if (updateHealth) {
              slot.failure = undefined;
              await this.reportHealth(server, "ready");
            }
          }
        }
        return tools;
      })().finally(() => {
        slot.listing = undefined;
      });
    }
    return slot.listing;
  }

  /**
   * Best-effort read of all servers' tools for error suggestions without mutating outage/health state.
   */
  async bestEffortTools(): Promise<CatalogueTool[]> {
    const slots = [...this.slots.values()];
    const results = await Promise.allSettled(slots.map((s) => this.toolsOf(s, false)));
    const tools: CatalogueTool[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") tools.push(...r.value);
    }
    return tools;
  }

  /** Every tool of every server that answers, and the state of each server. Servers are read in parallel. */
  async catalogue(): Promise<{ tools: CatalogueTool[]; states: UpstreamState[] }> {
    const slots = [...this.slots.values()];
    const results = await Promise.allSettled(slots.map((s) => this.toolsOf(s)));
    const tools: CatalogueTool[] = [];
    const states: UpstreamState[] = slots.map((slot, i) => {
      const r = results[i]!;
      if (r.status === "fulfilled") {
        tools.push(...r.value);
        return { name: slot.upstream.name, state: "ready", tools: r.value.length };
      }
      return { name: slot.upstream.name, state: "failed", reason: slot.failure ?? safeReason(r.reason) };
    });
    return { tools, states };
  }

  /** Calls one tool. An unknown server or a failed connect is an error for the caller to show, never a retry. */
  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    const slot = this.slots.get(server);
    if (!slot) throw new Error(`no server named "${server}" (see tool_servers)`);
    const client = await this.client(slot);
    const lc = this.trackClient(client);
    lc.inFlight++;
    try {
      const result = await client.callTool(tool, args, { timeoutMs: slot.upstream.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) });
      if (!this.closing && slot.client === client && !result.isError) {
        slot.failure = undefined;
        await this.reportHealth(server, "ready");
      }
      return result;
    } catch (err) {
      const isCurrent = slot.client === client || (lc.lost && slot.client === undefined);
      if (!this.closing && !signal?.aborted && isCurrent) {
        if (shouldResetClient(err, lc.lost)) {
          this.detachClient(slot, client);
        }
        if (isOutageError(err, lc.lost)) {
          slot.failure = safeReason(err);
          await this.reportHealth(server, "failed", slot.failure);
        }
      }
      throw err;
    } finally {
      this.finishInFlight(client);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    const pendingConnects: Promise<unknown>[] = [];
    const clients = new Set<UpstreamClient>(this.liveClients);
    for (const slot of this.slots.values()) {
      if (slot.connecting) pendingConnects.push(slot.connecting);
      if (slot.client) clients.add(slot.client);
      slot.client = undefined;
      slot.tools = undefined;
    }
    await Promise.allSettled([...[...clients].map((c) => this.closeClient(c, true)), ...pendingConnects]);
  }
}
