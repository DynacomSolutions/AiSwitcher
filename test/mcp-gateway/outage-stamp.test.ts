import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import { createMomentoOutageStamp, resolveMomentoOutageStampPath } from "../../src/mcp-gateway/outage-stamp.ts";
import { handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { DEFAULT_CONNECT_TIMEOUT_MS, UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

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
