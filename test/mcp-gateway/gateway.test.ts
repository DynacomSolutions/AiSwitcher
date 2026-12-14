import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { parseGatewayConfig, type Upstream } from "../../src/mcp-gateway/config.ts";
import { searchTools, splitName, type CatalogueTool } from "../../src/mcp-gateway/search.ts";
import { boundResult, GATEWAY_TOOLS, handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { safeReason, UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const tool = (server: string, name: string, description = ""): CatalogueTool => ({ server, tool: name, name: `${server}__${name}`, description, inputSchema: { type: "object" } });
const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

describe("config", () => {
  test("accepts stdio and http entries and refuses bad ones one by one", () => {
    const { upstreams, errors } = parseGatewayConfig({
      servers: {
        donsetch: { type: "stdio", command: "donsetch", args: ["mcp"], env: ["DONSETCH_CACHE_DIR"] },
        momento: { type: "http", url: "http://momento.example.test/mcp", tokenFile: "/run/momento/token", timeoutMs: 5000 },
        "Bad__Name": { type: "stdio", command: "x" },
        leak: { type: "http", url: "https://user:pass@example.test/mcp" },
        envval: { type: "stdio", command: "x", env: ["TOKEN=abc"] },
        odd: { type: "ftp" },
      },
    });
    expect(upstreams.map((u) => u.name)).toEqual(["donsetch", "momento"]);
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).not.toContain("pass");
    expect(errors.join("\n")).not.toContain("abc");
  });

  test("a document with no servers object is one error", () => {
    expect(parseGatewayConfig({}).errors).toEqual(["the config has no \"servers\" object"]);
  });
});

describe("search", () => {
  const tools = [
    tool("donsetch", "web_search", "Web search across providers"),
    tool("donsetch", "web_fetch", "Read a URL as markdown"),
    tool("cloudwarden-secrets", "secret_request", "Request a secret value with owner approval"),
    tool("momento", "create_issue", "Create a task on the board"),
  ];

  test("an exact tool name wins, then name words, then description words", () => {
    expect(searchTools(tools, "web_fetch", { limit: 5 })[0]?.name).toBe("donsetch__web_fetch");
    expect(searchTools(tools, "secret", { limit: 5 }).map((t) => t.name)).toEqual(["cloudwarden-secrets__secret_request"]);
    expect(searchTools(tools, "board task", { limit: 5 }).map((t) => t.name)).toEqual(["momento__create_issue"]);
  });

  test("server filter, limit and empty query", () => {
    expect(searchTools(tools, "", { limit: 2 })).toHaveLength(2);
    expect(searchTools(tools, "web", { limit: 5, server: "momento" })).toEqual([]);
    expect(searchTools(tools, "zzz", { limit: 5 })).toEqual([]);
  });

  test("full names split at the first separator", () => {
    expect(splitName("cloudwarden-secrets__secret_get")).toEqual({ server: "cloudwarden-secrets", tool: "secret_get" });
    expect(splitName("a__b__c")).toEqual({ server: "a", tool: "b__c" });
    expect(splitName("nosep")).toBeUndefined();
    expect(splitName("__x")).toBeUndefined();
  });
});

function fakeClient(tools: Tool[], opts: { onCall?: (tool: string, args: Record<string, unknown>) => CallToolResult } = {}): UpstreamClient & { change(): void; lists: number } {
  let listener: (() => void) | undefined;
  const c = {
    lists: 0,
    listTools: async () => {
      c.lists++;
      return tools;
    },
    callTool: async (name: string, args: Record<string, unknown>) => opts.onCall?.(name, args) ?? { content: [{ type: "text" as const, text: `${name}:${JSON.stringify(args)}` }] },
    onToolsChanged: (l: () => void) => {
      listener = l;
    },
    close: async () => {},
    change: () => listener?.(),
  };
  return c;
}

const up = (name: string): Upstream => ({ name, kind: "stdio", command: "x", args: [], env: [] });

describe("upstream pool and gateway tools", () => {
  test("a failed server never hides the others, and search reports it", async () => {
    const good = fakeClient([{ name: "web_search", description: "Web search", inputSchema: { type: "object" } }]);
    const pool = new UpstreamPool([up("donsetch"), up("broken")], async (u) => {
      if (u.name === "broken") throw new Error("spawn failed: Bearer SYNTHETIC_FIXTURE_TOKEN");
      return good;
    });
    const r = JSON.parse(textOf(await handleGatewayCall(pool, "tool_search", { query: "web" })));
    expect(r.tools.map((t: { name: string }) => t.name)).toEqual(["donsetch__web_search"]);
    expect(r.unavailableServers[0]).toMatchObject({ name: "broken", state: "failed" });
    expect(JSON.stringify(r)).not.toContain("SYNTHETIC_FIXTURE_TOKEN");
    const servers = JSON.parse(textOf(await handleGatewayCall(pool, "tool_servers", {}, undefined, ["server \"x\": bad"])));
    expect(servers.servers).toEqual([{ name: "donsetch", state: "ready", tools: 1 }, expect.objectContaining({ name: "broken", state: "failed" })]);
    expect(servers.configErrors).toEqual(["server \"x\": bad"]);
  });

  test("tool_call routes by full name, and bad names or arguments are tool errors", async () => {
    const pool = new UpstreamPool([up("donsetch")], async () => fakeClient([]));
    expect(textOf(await handleGatewayCall(pool, "tool_call", { name: "donsetch__web_fetch", arguments: { url: "https://example.test" } }))).toBe('web_fetch:{"url":"https://example.test"}');
    expect((await handleGatewayCall(pool, "tool_call", { name: "nosep" })).isError).toBe(true);
    expect((await handleGatewayCall(pool, "tool_call", { name: "donsetch__x", arguments: [1] })).isError).toBe(true);
    const unknown = await handleGatewayCall(pool, "tool_call", { name: "missing__x" });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain("no server named \"missing\"");
    expect((await handleGatewayCall(pool, "nope", {})).isError).toBe(true);
  });

  test("the tool list is cached until the server says it changed", async () => {
    const c = fakeClient([{ name: "a", inputSchema: { type: "object" } }]);
    const pool = new UpstreamPool([up("s")], async () => c);
    await pool.catalogue();
    await pool.catalogue();
    expect(c.lists).toBe(1);
    c.change();
    await pool.catalogue();
    expect(c.lists).toBe(2);
  });

  test("a failed connect is tried again on the next use", async () => {
    let attempts = 0;
    const pool = new UpstreamPool([up("s")], async () => {
      attempts++;
      if (attempts === 1) throw new Error("not yet");
      return fakeClient([{ name: "a", inputSchema: { type: "object" } }]);
    });
    expect((await pool.catalogue()).states[0]?.state).toBe("failed");
    expect((await pool.catalogue()).states[0]).toEqual({ name: "s", state: "ready", tools: 1 });
  });

  test("a large result is cut inside the bound with a note", () => {
    const big: CallToolResult = { content: [{ type: "text", text: "a".repeat(2000) }, { type: "text", text: "b".repeat(2000) }] };
    const cut = boundResult(big, 3000);
    expect(Buffer.byteLength(JSON.stringify(cut))).toBeLessThan(3400);
    expect(textOf(cut)).toContain("parts were cut".replace("parts", "part(s)"));
    expect(boundResult({ content: [{ type: "text", text: "small" }] })).toEqual({ content: [{ type: "text", text: "small" }] });
  });

  test("safeReason hides bearer tokens", () => {
    expect(safeReason(new Error("401 Bearer SYNTHETIC_FIXTURE_abc"))).toBe("401 Bearer [redacted]");
  });

  test("the gateway always exposes exactly three tools", () => {
    expect(GATEWAY_TOOLS.map((t) => t.name)).toEqual(["tool_search", "tool_call", "tool_servers"]);
  });
});

describe("ais mcp gateway end to end", () => {
  const dir = mkdtempSync(join(tmpdir(), "ais-mcp-gw-"));
  const fake = resolve(import.meta.dir, "../fixtures/mcp-fake-upstream.ts");
  const ais = resolve(import.meta.dir, "../../src/ais.ts");
  let httpProc: ReturnType<typeof Bun.spawn> | undefined;
  afterAll(() => {
    httpProc?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  test("stdio and http upstreams behind one stdio gateway, with env pass-through and a bad server", async () => {
    const portFile = join(dir, "port");
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "SYNTHETIC_FIXTURE_mcp_token\n");
    httpProc = Bun.spawn([process.execPath, fake], { env: { ...process.env, MCP_FAKE_HTTP_PORT_FILE: portFile, MCP_FAKE_TOKEN: "SYNTHETIC_FIXTURE_mcp_token", MCP_FAKE_LABEL: "web" }, stdout: "ignore", stderr: "ignore" });
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await Bun.sleep(50);
    const port = readFileSync(portFile, "utf8");
    const config = join(dir, "mcp-gateway.json");
    writeFileSync(config, JSON.stringify({
      servers: {
        local: { type: "stdio", command: process.execPath, args: [fake], env: ["MCP_FAKE_PASSED", "MCP_FAKE_LABEL"] },
        web: { type: "http", url: `http://127.0.0.1:${port}/mcp`, tokenFile },
        dead: { type: "stdio", command: join(dir, "no-such-binary") },
      },
    }));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "BUN_OPTIONS") env[k] = v;
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [ais, "mcp", "gateway", `--config=${config}`],
      env: { ...env, MCP_FAKE_PASSED: "yes", MCP_FAKE_BLOCKED: "leak", MCP_FAKE_LABEL: "local" },
      stderr: "ignore",
    }));
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["tool_search", "tool_call", "tool_servers"]);
      const search = JSON.parse(textOf((await client.callTool({ name: "tool_search", arguments: { query: "echo" } })) as CallToolResult));
      expect(search.tools.map((t: { name: string }) => t.name).sort()).toEqual(["local__echo", "web__echo"]);
      expect(search.unavailableServers.map((s: { name: string }) => s.name)).toEqual(["dead"]);
      expect(textOf((await client.callTool({ name: "tool_call", arguments: { name: "web__echo", arguments: { text: "hi" } } })) as CallToolResult)).toBe("web:hi");
      expect(textOf((await client.callTool({ name: "tool_call", arguments: { name: "local__echo", arguments: { text: "yo" } } })) as CallToolResult)).toBe("local:yo");
      expect(textOf((await client.callTool({ name: "tool_call", arguments: { name: "local__secret_env" } })) as CallToolResult)).toBe("passed=yes blocked=unset");
    } finally {
      await client.close();
    }
  }, 60_000);
});
