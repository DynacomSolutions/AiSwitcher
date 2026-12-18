import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { stableChatId } from "../browser/chat-id.ts";
import { launchHeaders } from "../browser/mcp-launch.ts";
import { launchSessionLabel } from "../browser/session-label.ts";
import { resolveRootThread, type T3Root } from "../browser/t3-root-thread.ts";
import { t3ThreadTitle } from "../browser/t3-thread-title.ts";
import { expandPath } from "../identities/match.ts";
import type { Upstream } from "./config.ts";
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
  close(): Promise<void>;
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
      close: async () => {
        if (httpTransport) {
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

/**
 * The upstream servers of one gateway session. Each connects on first use, alone: a slow or failed server never holds up
 * another. A failed connect is tried again on the next use. Tool lists are cached until the server says they changed.
 */
export class UpstreamPool {
  private readonly slots = new Map<string, Slot>();

  constructor(upstreams: readonly Upstream[], private readonly connector: Connector = sdkConnector, private readonly connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS) {
    for (const upstream of upstreams) this.slots.set(upstream.name, { upstream });
  }

  names(): string[] {
    return [...this.slots.keys()];
  }

  private async client(slot: Slot): Promise<UpstreamClient> {
    if (slot.client) return slot.client;
    if (!slot.connecting) {
      slot.connecting = withTimeout(this.connector(slot.upstream), this.connectTimeoutMs, "connecting")
        .then((client) => {
          slot.client = client;
          slot.failure = undefined;
          client.onToolsChanged(() => {
            slot.tools = undefined;
          });
          return client;
        })
        .catch((err: unknown) => {
          slot.failure = safeReason(err);
          throw err;
        })
        .finally(() => {
          slot.connecting = undefined;
        });
    }
    return slot.connecting;
  }

  private async toolsOf(slot: Slot): Promise<CatalogueTool[]> {
    if (slot.tools) return slot.tools;
    if (!slot.listing) {
      slot.listing = (async () => {
        const client = await this.client(slot);
        const listed = await withTimeout(client.listTools(), this.connectTimeoutMs, "listing tools");
        const server = slot.upstream.name;
        const tools = listed.map((t) => ({ server, tool: t.name, name: fullName(server, t.name), description: t.description ?? "", inputSchema: t.inputSchema }));
        slot.tools = tools;
        return tools;
      })()
        .catch((err: unknown) => {
          slot.failure = safeReason(err);
          throw err;
        })
        .finally(() => {
          slot.listing = undefined;
        });
    }
    return slot.listing;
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
    return client.callTool(tool, args, { timeoutMs: slot.upstream.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) });
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.slots.values()].map((s) => s.client?.close()));
  }
}
