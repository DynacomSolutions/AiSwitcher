import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import { createMomentoOutageStamp, resolveMomentoOutageStampPath } from "../../src/mcp-gateway/outage-stamp.ts";
import { handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { createSdkConnector, DEFAULT_CONNECT_TIMEOUT_MS, isOutageError, shouldResetClient, UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const up = (name: string): Upstream => ({ name, kind: "stdio", command: "x", args: [], env: [] });
const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

const tempDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "ais-mcp-outage-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("resolveMomentoOutageStampPath", () => {
  test("precedence: AGENT_GUARD_MOMENTO_OUTAGE_STAMP > AGENT_GUARD_CACHE_DIR > XDG_CACHE_HOME > ~/.cache", () => {
    const fakeHome = "/synthetic-home";
    expect(resolveMomentoOutageStampPath({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: "/custom/outage.stamp", AGENT_GUARD_CACHE_DIR: "/a", XDG_CACHE_HOME: "/b" }, fakeHome)).toBe("/custom/outage.stamp");
    expect(resolveMomentoOutageStampPath({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: "~/custom/outage.stamp" }, fakeHome)).toBe("/synthetic-home/custom/outage.stamp");
    expect(resolveMomentoOutageStampPath({ AGENT_GUARD_CACHE_DIR: "/a/cache", XDG_CACHE_HOME: "/b" }, fakeHome)).toBe("/a/cache/momento-outage.stamp");
    expect(resolveMomentoOutageStampPath({ XDG_CACHE_HOME: "/b/xdg" }, fakeHome)).toBe("/b/xdg/agent-guard/momento-outage.stamp");
    expect(resolveMomentoOutageStampPath({}, fakeHome)).toBe("/synthetic-home/.cache/agent-guard/momento-outage.stamp");
  });
});

describe("momento outage stamp and upstream recovery", () => {
  test("listTools failure drops the dead client, writes stamp (0600, no symlink follow), surfaces degraded warning, and recovers on retry", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    const targetFile = join(dir, "do-not-overwrite");
    writeFileSync(targetFile, "original\n");
    symlinkSync(targetFile, stampPath);

    let connects = 0;
    let closedOld = 0;
    const pool = new UpstreamPool(
      [up("momento"), up("ais-browser")],
      async (u): Promise<UpstreamClient> => {
        if (u.name === "ais-browser") {
          return {
            listTools: async () => [{ name: "open", description: "Open tab", inputSchema: { type: "object" } }],
            callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
            onToolsChanged: () => {},
            close: async () => {},
          };
        }
        connects++;
        const attempt = connects;
        return {
          listTools: async (): Promise<Tool[]> => {
            if (attempt === 1) throw new Error("server_login_retry: Bearer SYNTHETIC_FIXTURE_secret");
            return [{ name: "ask_user_question", description: "Ask owner", inputSchema: { type: "object" } }];
          },
          callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
          onToolsChanged: () => {},
          close: async () => {
            if (attempt === 1) closedOld++;
          },
        };
      },
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    // 1. First search: momento fails listTools -> degraded warning, stamp written atomically (replacing symlink, target untouched), dead client dropped.
    const r1 = await handleGatewayCall(pool, "tool_search", { query: "ask_user_question" }, undefined, ["server \"bad\": invalid"]);
    expect(r1.isError).toBeUndefined();
    const body1 = JSON.parse(textOf(r1));
    expect(body1.degraded).toBe(true);
    expect(body1.unavailableServers).toEqual([expect.objectContaining({ name: "momento", state: "failed" })]);
    expect(body1.configErrors).toEqual(["server \"bad\": invalid"]);
    expect(body1.warning).toContain("momento");
    expect(JSON.stringify(body1)).not.toContain("SYNTHETIC_FIXTURE_secret");
    expect(closedOld).toBe(1);

    expect(existsSync(stampPath)).toBe(true);
    expect(lstatSync(stampPath).isSymbolicLink()).toBe(false);
    expect(statSync(stampPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(targetFile, "utf8")).toBe("original\n");
    const stampText = readFileSync(stampPath, "utf8");
    expect(stampText).toContain("server_login_retry");
    expect(stampText).not.toContain("SYNTHETIC_FIXTURE_secret");

    // 2. Second search: momento reconnects (connects === 2), discovers tools, clears stamp, no longer degraded (except configErrors).
    const r2 = await handleGatewayCall(pool, "tool_search", { query: "ask_user_question", server: "momento" });
    expect(r2.isError).toBeUndefined();
    const body2 = JSON.parse(textOf(r2));
    expect(connects).toBe(2);
    expect(body2.tools.map((t: { name: string }) => t.name)).toEqual(["momento__ask_user_question"]);
    expect(body2.degraded).toBeUndefined();
    expect(body2.unavailableServers).toBeUndefined();
    expect(existsSync(stampPath)).toBe(false);
  });

  test("tool_search filtering a failed or unknown server returns isError=true with explicit warning", async () => {
    const pool = new UpstreamPool([up("momento")], async () => {
      throw new Error("503 service unavailable");
    });
    const failedRes = await handleGatewayCall(pool, "tool_search", { query: "issue", server: "momento" });
    expect(failedRes.isError).toBe(true);
    const failedBody = JSON.parse(textOf(failedRes));
    expect(failedBody.degraded).toBe(true);
    expect(failedBody.warning).toContain('Requested server "momento" is unavailable');

    const unknownRes = await handleGatewayCall(pool, "tool_search", { query: "issue", server: "ghost" });
    expect(unknownRes.isError).toBe(true);
    const unknownBody = JSON.parse(textOf(unknownRes));
    expect(unknownBody.degraded).toBe(true);
    expect(unknownBody.warning).toContain('Requested server "ghost" is not configured');
  });

  test("transport error in tool_call invalidates client and writes stamp; protocol InvalidParams error and client abort do not", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    let connects = 0;
    let mode: "ok" | "invalid_params" | "abort" | "transport_err" = "ok";

    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => {
        connects++;
        return {
          listTools: async () => [{ name: "get_issue", description: "Get issue", inputSchema: { type: "object" } }],
          callTool: async () => {
            if (mode === "invalid_params") throw new McpError(ErrorCode.InvalidParams, "bad arg");
            if (mode === "abort") throw new Error("aborted");
            if (mode === "transport_err") throw new Error("ECONNRESET");
            return { content: [{ type: "text", text: "ok" }] };
          },
          onToolsChanged: () => {},
          close: async () => {},
        };
      },
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    await pool.catalogue();
    expect(connects).toBe(1);

    // InvalidParams is a healthy protocol error -> keeps client, no outage stamp.
    mode = "invalid_params";
    const rInvalid = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} });
    expect(rInvalid.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(false);

    // Client abort -> keeps client, no outage stamp.
    mode = "abort";
    const ac = new AbortController();
    ac.abort();
    const rAbort = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} }, ac.signal);
    expect(rAbort.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(false);

    // Transport error -> drops client, writes outage stamp.
    mode = "transport_err";
    const rErr = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} });
    expect(rErr.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(true);

    // Next call reconnects (connects === 2) and removes stamp on success.
    mode = "ok";
    const rOk = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} });
    expect(rOk.isError).toBeUndefined();
    expect(connects).toBe(2);
    expect(existsSync(stampPath)).toBe(false);
  });

  test("empty tool list is not cached so transient startup blip recovers on next catalogue", async () => {
    let calls = 0;
    const pool = new UpstreamPool([up("momento")], async (): Promise<UpstreamClient> => ({
      listTools: async () => {
        calls++;
        return calls === 1 ? [] : [{ name: "get_issue", description: "Get issue", inputSchema: { type: "object" } }];
      },
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      onToolsChanged: () => {},
      close: async () => {},
    }));
    const first = await pool.catalogue();
    expect(first.tools).toEqual([]);
    const second = await pool.catalogue();
    expect(second.tools.map((t) => t.name)).toEqual(["momento__get_issue"]);
    expect(calls).toBe(2);
  });

  test("non-momento upstream failure never writes momento-outage.stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    const pool = new UpstreamPool(
      [up("donsetch")],
      async () => {
        throw new Error("boom");
      },
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );
    await pool.catalogue();
    expect(existsSync(stampPath)).toBe(false);
  });

  test("HTTP 400/401/403/413/429 and JSON-RPC -32603/-32042/-32050/-32001 never write momento-outage.stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    const nonOutageErrors: unknown[] = [
      new StreamableHTTPError(400, "Bad Request"),
      new StreamableHTTPError(401, "Unauthorized"),
      new UnauthorizedError(),
      new StreamableHTTPError(403, "Forbidden"),
      new StreamableHTTPError(404, "Session not found"),
      new StreamableHTTPError(413, "Payload Too Large"),
      new StreamableHTTPError(429, "Too Many Requests"),
      new McpError(ErrorCode.InternalError, "internal"),
      new McpError(ErrorCode.UrlElicitationRequired, "elicit"),
      new McpError(-32050, "custom server error"),
      new McpError(ErrorCode.ConnectionClosed, "server-sent -32000"),
      new McpError(ErrorCode.RequestTimeout, "Request timed out"),
    ];
    for (const err of nonOutageErrors) {
      expect(isOutageError(err, false)).toBe(false);
    }
    expect(shouldResetClient(new McpError(ErrorCode.InternalError, "internal"), false)).toBe(false);
    expect(shouldResetClient(new McpError(ErrorCode.ConnectionClosed, "server -32000"), false)).toBe(false);
    expect(shouldResetClient(new McpError(ErrorCode.RequestTimeout, "timeout"), false)).toBe(false);
    expect(shouldResetClient(new StreamableHTTPError(413, "Payload Too Large"))).toBe(false);
    expect(shouldResetClient(new StreamableHTTPError(429, "Too Many Requests"))).toBe(false);
    expect(shouldResetClient(new StreamableHTTPError(503, "Unavailable"))).toBe(true);
    expect(isOutageError(new StreamableHTTPError(503, "Unavailable"))).toBe(true);
    expect(shouldResetClient(new McpError(ErrorCode.ConnectionClosed, "closed"), true)).toBe(true);
    expect(isOutageError(new McpError(ErrorCode.ConnectionClosed, "closed"), true)).toBe(true);

    let nextErr: unknown;
    let connects = 0;
    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => {
        connects++;
        return {
          listTools: async () => [{ name: "get_issue", description: "Get issue", inputSchema: { type: "object" } }],
          callTool: async () => {
            throw nextErr;
          },
          onToolsChanged: () => {},
          close: async () => {},
        };
      },
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    await pool.catalogue();
    expect(connects).toBe(1);

    for (const err of nonOutageErrors) {
      nextErr = err;
      const res = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} });
      expect(res.isError).toBe(true);
      expect(existsSync(stampPath)).toBe(false);
    }
  });

  test("isError tool result does not clear an existing momento-outage.stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    const stamp = createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath });
    await stamp.markFailed("prior 503");
    expect(existsSync(stampPath)).toBe(true);

    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => ({
        listTools: async () => [{ name: "get_issue", description: "Get issue", inputSchema: { type: "object" } }],
        callTool: async () => ({ content: [{ type: "text", text: "db fault" }], isError: true }),
        onToolsChanged: () => {},
        close: async () => {},
      }),
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: stamp },
    );

    const res = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: {} });
    expect(res.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(true);
  });

  test("late failure from an already-replaced client never re-writes the outage stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    let connects = 0;
    let rejectLateCall!: (err: Error) => void;
    let closeCalls = 0;

    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => {
        connects++;
        const id = connects;
        return {
          listTools: async () => [{ name: "op", description: "Op", inputSchema: { type: "object" } }],
          callTool: async (tool) => {
            if (id === 1 && tool === "slow") {
              return await new Promise<CallToolResult>((_, reject) => {
                rejectLateCall = reject;
              });
            }
            if (id === 1 && tool === "boom") {
              throw new StreamableHTTPError(503, "Service Unavailable");
            }
            return { content: [{ type: "text", text: `ok-from-${id}` }] };
          },
          onToolsChanged: () => {},
          close: async () => {
            if (id === 1) closeCalls++;
          },
        };
      },
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    await pool.catalogue();
    // Start a slow call on client 1.
    const slowPromise = handleGatewayCall(pool, "tool_call", { name: "momento__slow", arguments: {} });
    await Bun.sleep(10);

    // Another call on client 1 fails with 503 -> detaches client 1 (deferred close while slow call is in flight) and writes stamp.
    const boomRes = await handleGatewayCall(pool, "tool_call", { name: "momento__boom", arguments: {} });
    expect(boomRes.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(true);
    expect(closeCalls).toBe(0);

    // Client 2 connects, succeeds, and clears the stamp.
    const recovered = await handleGatewayCall(pool, "tool_call", { name: "momento__op", arguments: {} });
    expect(recovered.isError).toBeUndefined();
    expect(textOf(recovered)).toBe("ok-from-2");
    expect(connects).toBe(2);
    expect(existsSync(stampPath)).toBe(false);

    // Now the old in-flight call on client 1 fails late -> must NOT re-write stamp or touch client 2, and now closes client 1.
    rejectLateCall(new Error("ECONNRESET"));
    const slowRes = await slowPromise;
    expect(slowRes.isError).toBe(true);
    expect(existsSync(stampPath)).toBe(false);
    expect(closeCalls).toBe(1);

    // Subsequent call still uses client 2 without reconnecting.
    const next = await handleGatewayCall(pool, "tool_call", { name: "momento__op", arguments: {} });
    expect(textOf(next)).toBe("ok-from-2");
    expect(connects).toBe(2);
  });

  test("pool.close() during an in-flight listTools does not write momento-outage.stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    let rejectList!: (err: Error) => void;
    let terminateOnShutdown: boolean | undefined;

    const pool = new UpstreamPool(
      [up("momento")],
      async (): Promise<UpstreamClient> => ({
        listTools: () =>
          new Promise<Tool[]>((_, reject) => {
            rejectList = reject;
          }),
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        onToolsChanged: () => {},
        close: async (opts) => {
          terminateOnShutdown = opts?.terminateSession;
          rejectList(new Error("Connection closed"));
        },
      }),
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    const catPromise = pool.catalogue();
    await Bun.sleep(10);
    await pool.close();
    await catPromise;
    expect(terminateOnShutdown).toBe(true);
    expect(existsSync(stampPath)).toBe(false);
  });

  test("real SDK HTTP transport: sibling calls survive -32603, timeout, and 503 with zero session DELETEs until shutdown", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    let deleteCount = 0;
    let releaseSibling!: () => void;
    let siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          deleteCount++;
          return new Response(null, { status: 204 });
        }
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const body = (await req.json()) as { id?: number | string; method?: string; params?: { name?: string } };
        const sessionHeaders = { "content-type": "application/json", "mcp-session-id": "test-session-1" };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-http", version: "1" } },
            }),
            { status: 200, headers: sessionHeaders },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202, headers: { "mcp-session-id": "test-session-1" } });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "sibling", inputSchema: { type: "object" } }, { name: "fail", inputSchema: { type: "object" } }] },
            }),
            { status: 200, headers: sessionHeaders },
          );
        }
        if (body.method === "tools/call") {
          const tool = body.params?.name;
          if (tool === "sibling") {
            await siblingGate;
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "sibling-ok" }] } }),
              { status: 200, headers: sessionHeaders },
            );
          }
          if (tool === "err_32603") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "internal failure" } }),
              { status: 200, headers: sessionHeaders },
            );
          }
          if (tool === "err_32000") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "server-defined error" } }),
              { status: 200, headers: sessionHeaders },
            );
          }
          if (tool === "err_503") {
            return new Response("Service Unavailable", { status: 503 });
          }
          if (tool === "err_timeout") {
            await Bun.sleep(500);
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "late" }] } }),
              { status: 200, headers: sessionHeaders },
            );
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const pool = new UpstreamPool(
      [{ name: "momento", kind: "http", url: `http://127.0.0.1:${server.port}/mcp`, timeoutMs: 120 }],
      createSdkConnector(),
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );

    try {
      await pool.catalogue();

      // 1. Sibling survives JSON-RPC -32603 and live server-sent -32000 without DELETE or stamp.
      const sib1 = handleGatewayCall(pool, "tool_call", { name: "momento__sibling", arguments: {} });
      const f1 = await handleGatewayCall(pool, "tool_call", { name: "momento__err_32603", arguments: {} });
      expect(f1.isError).toBe(true);
      const f1b = await handleGatewayCall(pool, "tool_call", { name: "momento__err_32000", arguments: {} });
      expect(f1b.isError).toBe(true);
      expect(deleteCount).toBe(0);
      expect(existsSync(stampPath)).toBe(false);
      releaseSibling();
      const sib1Res = await sib1;
      expect(sib1Res.isError).toBeUndefined();
      expect(textOf(sib1Res)).toBe("sibling-ok");

      // 2. Sibling survives request timeout without DELETE or stamp.
      // Start the timing-out call slightly earlier so it hits the 120ms timeout while the sibling still has budget left.
      siblingGate = new Promise<void>((resolve) => {
        releaseSibling = resolve;
      });
      const f2Promise = handleGatewayCall(pool, "tool_call", { name: "momento__err_timeout", arguments: {} });
      await Bun.sleep(50);
      const sib2 = handleGatewayCall(pool, "tool_call", { name: "momento__sibling", arguments: {} });
      const f2 = await f2Promise;
      expect(f2.isError).toBe(true);
      expect(deleteCount).toBe(0);
      expect(existsSync(stampPath)).toBe(false);
      releaseSibling();
      const sib2Res = await sib2;
      expect(sib2Res.isError).toBeUndefined();
      expect(textOf(sib2Res)).toBe("sibling-ok");

      // 3. Sibling survives HTTP 503 with zero DELETEs; stamp IS written for 503.
      siblingGate = new Promise<void>((resolve) => {
        releaseSibling = resolve;
      });
      const sib3 = handleGatewayCall(pool, "tool_call", { name: "momento__sibling", arguments: {} });
      const f3 = await handleGatewayCall(pool, "tool_call", { name: "momento__err_503", arguments: {} });
      expect(f3.isError).toBe(true);
      expect(deleteCount).toBe(0);
      expect(existsSync(stampPath)).toBe(true);
      releaseSibling();
      const sib3Res = await sib3;
      expect(sib3Res.isError).toBeUndefined();
      expect(textOf(sib3Res)).toBe("sibling-ok");
      expect(deleteCount).toBe(0);

      // 4. Shutdown DOES send session DELETE for active client.
      await pool.catalogue();
      await pool.close();
      expect(deleteCount).toBe(1);
    } finally {
      await pool.close();
      server.stop(true);
    }
  }, 15_000);

  test("real SDK stdio transport: unexpected process exit during tools/list and tools/call writes momento-outage.stamp", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "momento-outage.stamp");
    const crashScript = join(dir, "crash-upstream.ts");
    writeFileSync(
      crashScript,
      `import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
const mode = process.env.CRASH_MODE ?? "call";
const server = new Server({ name: "crash", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (mode === "list") process.exit(1);
  return { tools: [{ name: "boom", inputSchema: { type: "object" } }] };
});
server.setRequestHandler(CallToolRequestSchema, async () => {
  if (mode === "call") process.exit(1);
  return { content: [{ type: "text", text: "ok" }] };
});
await server.connect(new StdioServerTransport());
`,
    );

    // 1. Exit during tools/list writes outage stamp.
    const prevMode = process.env.CRASH_MODE;
    process.env.CRASH_MODE = "list";
    const poolList = new UpstreamPool(
      [{ name: "momento", kind: "stdio", command: process.execPath, args: [crashScript], env: ["CRASH_MODE"] }],
      createSdkConnector(),
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );
    try {
      const cat = await poolList.catalogue();
      expect(cat.states[0]).toMatchObject({ name: "momento", state: "failed" });
      expect(existsSync(stampPath)).toBe(true);
    } finally {
      await poolList.close();
      rmSync(stampPath, { force: true });
    }

    // 2. Exit during tools/call writes outage stamp, and next call reconnects cleanly.
    process.env.CRASH_MODE = "call";
    const poolCall = new UpstreamPool(
      [{ name: "momento", kind: "stdio", command: process.execPath, args: [crashScript], env: ["CRASH_MODE"] }],
      createSdkConnector(),
      DEFAULT_CONNECT_TIMEOUT_MS,
      { outageStamp: createMomentoOutageStamp({ AGENT_GUARD_MOMENTO_OUTAGE_STAMP: stampPath }) },
    );
    try {
      await poolCall.catalogue();
      expect(existsSync(stampPath)).toBe(false);
      const res = await handleGatewayCall(poolCall, "tool_call", { name: "momento__boom", arguments: {} });
      expect(res.isError).toBe(true);
      expect(existsSync(stampPath)).toBe(true);

      // Recover on next call when upstream stops crashing.
      process.env.CRASH_MODE = "ok";
      const ok = await handleGatewayCall(poolCall, "tool_call", { name: "momento__boom", arguments: {} });
      expect(ok.isError).toBeUndefined();
      expect(textOf(ok)).toBe("ok");
      expect(existsSync(stampPath)).toBe(false);
    } finally {
      await poolCall.close();
      if (prevMode === undefined) delete process.env.CRASH_MODE;
      else process.env.CRASH_MODE = prevMode;
    }
  }, 15_000);

  test("ais mcp gateway e2e writes momento-outage.stamp when momento fails discovery", async () => {
    const dir = makeTmp();
    const stampPath = join(dir, "guard-cache", "momento-outage.stamp");
    const config = join(dir, "mcp-gateway.json");
    writeFileSync(
      config,
      JSON.stringify({
        servers: {
          momento: { type: "stdio", command: join(dir, "no-such-momento") },
        },
      }),
    );
    const ais = resolve(import.meta.dir, "../../src/ais.ts");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "BUN_OPTIONS") env[k] = v;
    env.AGENT_GUARD_MOMENTO_OUTAGE_STAMP = stampPath;

    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [ais, "mcp", "gateway", `--config=${config}`],
        env,
        stderr: "ignore",
      }),
    );
    try {
      const res = (await client.callTool({ name: "tool_servers", arguments: {} })) as CallToolResult;
      const body = JSON.parse(textOf(res));
      expect(body.degraded).toBe(true);
      expect(body.servers[0]).toMatchObject({ name: "momento", state: "failed" });
      expect(existsSync(stampPath)).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);
});
