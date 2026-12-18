import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createSdkConnector, isBrowserMcpUrl, resolveBrowserUpstreamHeaders, UpstreamPool } from "../../src/mcp-gateway/upstreams.ts";

describe("isBrowserMcpUrl", () => {
  test("matches /browser/mcp with or without trailing slash and rejects non-browser paths", () => {
    expect(isBrowserMcpUrl(new URL("https://gw.example.com/browser/mcp"))).toBe(true);
    expect(isBrowserMcpUrl(new URL("https://gw.example.com/browser/mcp/"))).toBe(true);
    expect(isBrowserMcpUrl(new URL("https://gw.example.com/v1/browser/mcp"))).toBe(true);
    expect(isBrowserMcpUrl(new URL("https://momento.example.com/mcp"))).toBe(false);
    expect(isBrowserMcpUrl(new URL("https://gw.example.com/mybrowser/mcp"))).toBe(false);
  });
});

describe("resolveBrowserUpstreamHeaders", () => {
  test("sends root chat id, chat id, and title for a top-level T3 thread", async () => {
    const headers = await resolveBrowserUpstreamHeaders({
      env: { T3CODE_THREAD_ID: "thread-top", T3CODE_THREAD_TITLE: "Fix headers" },
      cwd: "/tmp/work/AiSwitcher",
      resolveRoot: async () => ({ chatId: "thread-top", title: "Fix headers" }),
      readThreadTitle: (env) => env.T3CODE_THREAD_TITLE,
    });
    expect(headers).toEqual({
      "X-AIS-Chat-Id": "thread-top",
      "X-AIS-Root-Chat-Id": "thread-top",
      "X-AIS-Session-Label": encodeURIComponent("Fix headers"),
    });
  });

  test("inherits root thread id and root title for a delegated subagent", async () => {
    const headers = await resolveBrowserUpstreamHeaders({
      env: { T3CODE_THREAD_ID: "thread-child-42", T3CODE_THREAD_TITLE: "Child work" },
      cwd: "/tmp/work/AiSwitcher",
      resolveRoot: async () => ({ chatId: "thread-root-1", title: "Parent review" }),
      readThreadTitle: (env) => env.T3CODE_THREAD_TITLE,
    });
    expect(headers).toEqual({
      "X-AIS-Chat-Id": "thread-child-42",
      "X-AIS-Root-Chat-Id": "thread-root-1",
      "X-AIS-Session-Label": encodeURIComponent("Parent review"),
    });
  });

  test("falls back to a readable session label when no T3 thread title is available", async () => {
    const headers = await resolveBrowserUpstreamHeaders({
      env: { AI_PROFILE_SWITCHER_TOOL: "claude", CLAUDE_SESSION_ID: "12345678-1234-1234-1234-123456789abc" },
      cwd: "/work/AiSwitcher",
      readThreadTitle: () => undefined,
    });
    expect(headers["X-AIS-Chat-Id"]).toBeUndefined();
    expect(headers["X-AIS-Root-Chat-Id"]).toBeUndefined();
    expect(decodeURIComponent(headers["X-AIS-Session-Label"] ?? "")).toBe("Claude in AiSwitcher (123456)");
  });

  test("uses Agent fallback label when no tool env var is set", async () => {
    const headers = await resolveBrowserUpstreamHeaders({
      env: {},
      cwd: "/work/AiSwitcher",
      readThreadTitle: () => undefined,
    });
    expect(decodeURIComponent(headers["X-AIS-Session-Label"] ?? "")).toBe("Agent in AiSwitcher");
  });
});

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
}

function startStatefulFakeMcpServer(expectedToken: string) {
  const requests: RecordedRequest[] = [];
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const makeServer = (): Server => {
    const s = new Server({ name: "fake-browser", version: "1" }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "tabs_context", description: "List tabs", inputSchema: { type: "object" } }],
    }));
    return s;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      requests.push({ method: req.method, path: url.pathname, headers });
      if (req.headers.get("authorization") !== `Bearer ${expectedToken}`) {
        return new Response("unauthorised", { status: 401 });
      }
      const sid = req.headers.get("mcp-session-id");
      if (sid && sessions.has(sid)) {
        return sessions.get(sid)!.handleRequest(req);
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => "SYNTHETIC_FIXTURE_session_1",
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      await makeServer().connect(transport);
      return transport.handleRequest(req);
    },
  });
  return { server, requests };
}

describe("HTTP upstream browser headers and session termination", () => {
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("sends X-AIS-* headers to /browser/mcp, omits them on non-browser /mcp, and sends DELETE with Mcp-Session-Id on pool.close()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-mcp-browser-hdr-"));
    dirs.push(dir);
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "SYNTHETIC_FIXTURE_browser_tok\n");

    const browserFake = startStatefulFakeMcpServer("SYNTHETIC_FIXTURE_browser_tok");
    const momentoFake = startStatefulFakeMcpServer("SYNTHETIC_FIXTURE_browser_tok");
    servers.push(browserFake.server, momentoFake.server);

    const connector = createSdkConnector({
      env: { T3CODE_THREAD_ID: "thread-sub-9", T3CODE_THREAD_TITLE: "Subtask" },
      cwd: "/work/AiSwitcher",
      resolveRoot: async () => ({ chatId: "thread-root-1", title: "Root task" }),
      readThreadTitle: (env) => env.T3CODE_THREAD_TITLE,
    });

    const pool = new UpstreamPool(
      [
        { name: "ais-browser", kind: "http", url: `http://127.0.0.1:${browserFake.server.port}/browser/mcp`, tokenFile },
        { name: "momento", kind: "http", url: `http://127.0.0.1:${momentoFake.server.port}/mcp`, tokenFile },
      ],
      connector,
    );

    const cat = await pool.catalogue();
    expect(cat.states).toEqual([
      { name: "ais-browser", state: "ready", tools: 1 },
      { name: "momento", state: "ready", tools: 1 },
    ]);

    const browserInit = browserFake.requests.find((r) => r.method === "POST");
    expect(browserInit?.headers.authorization).toBe("Bearer SYNTHETIC_FIXTURE_browser_tok");
    expect(browserInit?.headers["x-ais-chat-id"]).toBe("thread-sub-9");
    expect(browserInit?.headers["x-ais-root-chat-id"]).toBe("thread-root-1");
    expect(browserInit?.headers["x-ais-session-label"]).toBe(encodeURIComponent("Root task"));

    const momentoInit = momentoFake.requests.find((r) => r.method === "POST");
    expect(momentoInit?.headers.authorization).toBe("Bearer SYNTHETIC_FIXTURE_browser_tok");
    expect(momentoInit?.headers["x-ais-chat-id"]).toBeUndefined();
    expect(momentoInit?.headers["x-ais-root-chat-id"]).toBeUndefined();
    expect(momentoInit?.headers["x-ais-session-label"]).toBeUndefined();

    await pool.close();

    const browserDelete = browserFake.requests.find((r) => r.method === "DELETE");
    expect(browserDelete).toBeDefined();
    expect(browserDelete?.path).toBe("/browser/mcp");
    expect(browserDelete?.headers["mcp-session-id"]).toBe("SYNTHETIC_FIXTURE_session_1");

    const momentoDelete = momentoFake.requests.find((r) => r.method === "DELETE");
    expect(momentoDelete).toBeDefined();
    expect(momentoDelete?.headers["mcp-session-id"]).toBe("SYNTHETIC_FIXTURE_session_1");
  });

  test("SIGTERM on ais mcp gateway terminates the HTTP browser session before exiting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-mcp-sigterm-"));
    dirs.push(dir);
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "SYNTHETIC_FIXTURE_sigterm_tok\n");
    const browserFake = startStatefulFakeMcpServer("SYNTHETIC_FIXTURE_sigterm_tok");
    servers.push(browserFake.server);

    const config = join(dir, "mcp-gateway.json");
    writeFileSync(config, JSON.stringify({
      servers: {
        "ais-browser": { type: "http", url: `http://127.0.0.1:${browserFake.server.port}/browser/mcp`, tokenFile },
      },
    }));

    const ais = resolve(import.meta.dir, "../../src/ais.ts");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "BUN_OPTIONS") env[k] = v;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ais, "mcp", "gateway", `--config=${config}`],
      env: {
        ...env,
        T3CODE_THREAD_ID: "thread-child-sigterm",
        T3CODE_ROOT_THREAD_ID: "thread-root-sigterm",
        T3CODE_ROOT_THREAD_TITLE: "Root Sigterm Title",
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "test", version: "1" });
    await client.connect(transport);
    try {
      await client.callTool({ name: "tool_search", arguments: { query: "tabs" } });
      const initReq = browserFake.requests.find((r) => r.method === "POST");
      expect(initReq?.headers["x-ais-chat-id"]).toBe("thread-child-sigterm");
      expect(initReq?.headers["x-ais-root-chat-id"]).toBe("thread-root-sigterm");
      expect(initReq?.headers["x-ais-session-label"]).toBe(encodeURIComponent("Root Sigterm Title"));

      const pid = transport.pid;
      expect(pid).toBeDefined();
      process.kill(pid!, "SIGTERM");
      for (let i = 0; i < 60 && !browserFake.requests.some((r) => r.method === "DELETE"); i++) {
        await Bun.sleep(50);
      }
      const delReq = browserFake.requests.find((r) => r.method === "DELETE");
      expect(delReq).toBeDefined();
      expect(delReq?.path).toBe("/browser/mcp");
      expect(delReq?.headers["mcp-session-id"]).toBe("SYNTHETIC_FIXTURE_session_1");
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 30_000);
});
