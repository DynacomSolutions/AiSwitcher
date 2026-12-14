import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserEntryFor, relayTokenFiles } from "../../src/acp/browser-entry.ts";
import { AcpRelay } from "../../src/acp/relay.ts";
import { RELAY_BROWSER_AGENTS } from "../../src/browser/clients.ts";

const root = mkdtempSync(join(tmpdir(), "ais-relay-browser-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const GW = "https://gw.example.test/gateway";
const TOKEN = "aisg_SYNTHETIC_FIXTURE_pod_token";
const tokenFile = join(root, "token");
writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

const setup = (method: string, mcpServers?: unknown, extra: object = {}) => JSON.stringify({ jsonrpc: "2.0", id: 3, method, params: { cwd: "/w/proj", ...(mcpServers !== undefined ? { mcpServers } : {}), ...extra } });
const t3Server = { type: "http", name: "t3-code", url: "http://127.0.0.1:1/mcp", headers: [{ name: "authorization", value: "Bearer SYNTHETIC_FIXTURE_t3" }] };
const deps = { gateway: async () => GW, title: () => "Fix the login" };
const env = (agent: string): NodeJS.ProcessEnv => ({ AIS_BROWSER_AGENT_TOKEN_FILE: tokenFile, T3CODE_THREAD_ID: "thread-1", ...(agent === "kimi-code" ? { KIMI_CODE_HOME: join(root, "k") } : {}) });

describe("relay injection for the three ACP browser agents", () => {
  for (const agent of RELAY_BROWSER_AGENTS) {
    test(`${agent}: session/new, session/load and session/resume get the ais-browser server`, async () => {
      const browserEntry = await browserEntryFor(agent, env(agent), deps);
      expect(browserEntry).toBeDefined();
      const r = new AcpRelay({ browserEntry });
      for (const method of ["session/new", "session/load", "session/resume"]) {
        const changed = r.fromClient(setup(method, [t3Server], method === "session/new" ? {} : { sessionId: "s9" }));
        expect(changed).toBeDefined();
        const msg = JSON.parse(changed!);
        expect(msg.id).toBe(3);
        expect(msg.method).toBe(method);
        expect(msg.params.cwd).toBe("/w/proj");
        expect(msg.params.mcpServers[0]).toEqual(t3Server);
        expect(msg.params.mcpServers[1]).toEqual({
          type: "http",
          name: "ais-browser",
          url: `${GW}/browser/mcp`,
          headers: [
            { name: "Authorization", value: `Bearer ${TOKEN}` },
            { name: "X-AIS-Session-Label", value: "Fix%20the%20login" },
            { name: "X-AIS-Chat-Id", value: "thread-1" },
            { name: "X-AIS-Root-Chat-Id", value: "thread-1" },
          ],
        });
      }
    });
  }

  test("a request that already names ais-browser, or any other method, passes unchanged", async () => {
    const r = new AcpRelay({ browserEntry: await browserEntryFor("zcode", env("zcode"), deps) });
    expect(r.fromClient(setup("session/new", [{ type: "http", name: "ais-browser", url: "https://x.example.test", headers: [] }]))).toBeUndefined();
    expect(r.fromClient(setup("session/fork", []))).toBeUndefined();
    expect(r.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s", prompt: [] } }))).toBeUndefined();
    expect(r.fromClient("not json session/new")).toBeUndefined();
  });

  test("a setup request with no mcpServers key gets an array; a bad shape is left alone", async () => {
    const r = new AcpRelay({ browserEntry: await browserEntryFor("glm-acp-agent", env("glm-acp-agent"), deps) });
    expect(JSON.parse(r.fromClient(setup("session/new"))!).params.mcpServers).toHaveLength(1);
    expect(r.fromClient(setup("session/new", "nope"))).toBeUndefined();
  });

  test("a relay with no browser entry changes nothing (today's behaviour)", () => {
    const r = new AcpRelay({});
    expect(r.fromClient(setup("session/new", []))).toBeUndefined();
  });

  test("skips direct ais-browser injection when AIS_MCP_GATEWAY_ENABLED=1", async () => {
    expect(await browserEntryFor("kimi-code", { ...env("kimi-code"), AIS_MCP_GATEWAY_ENABLED: "1" }, deps)).toBeUndefined();
    expect(await browserEntryFor("zcode", { ...env("zcode"), AIS_MCP_GATEWAY_ENABLED: "1" }, deps)).toBeUndefined();
    expect(await browserEntryFor("kimi-code", env("kimi-code"), deps)).toBeDefined();
    expect(await browserEntryFor("zcode", env("zcode"), deps)).toBeDefined();
  });

  test("no token file, no gateway URL or an agent outside the list: no entry", async () => {
    expect(await browserEntryFor("grok-build", env("grok-build"), deps)).toBeUndefined();
    expect(await browserEntryFor("gemini", env("gemini"), deps)).toBeUndefined();
    expect(await browserEntryFor("zcode", {}, deps)).toBeUndefined();
    expect(await browserEntryFor("zcode", env("zcode"), { gateway: async () => undefined })).toBeUndefined();
    const missing = await browserEntryFor("zcode", { AIS_BROWSER_AGENT_TOKEN_FILE: join(root, "none") }, deps);
    const r = new AcpRelay({ browserEntry: missing });
    expect(r.fromClient(setup("session/new", []))).toBeUndefined();
  });

  test("the token file is read again at each setup, so a new token needs no restart", async () => {
    const f = join(root, "rotating");
    writeFileSync(f, "aisg_SYNTHETIC_FIXTURE_one");
    const r = new AcpRelay({ browserEntry: await browserEntryFor("zcode", { AIS_BROWSER_AGENT_TOKEN_FILE: f }, deps) });
    expect(r.fromClient(setup("session/new", []))).toContain("aisg_SYNTHETIC_FIXTURE_one");
    writeFileSync(f, "aisg_SYNTHETIC_FIXTURE_two");
    expect(r.fromClient(setup("session/new", []))).toContain("aisg_SYNTHETIC_FIXTURE_two");
  });

  test("the log never holds the token", async () => {
    const logs: string[] = [];
    const r = new AcpRelay({ log: (l) => logs.push(l), browserEntry: await browserEntryFor("kimi-code", env("kimi-code"), deps) });
    r.fromClient(setup("session/new", []));
    expect(logs.join("\n")).toContain("ais-browser server added");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  test("token files are the agent's own: the pod file, then its own folder, never another agent's", () => {
    mkdirSync(join(root, "k"), { recursive: true });
    expect(relayTokenFiles("kimi-code", { KIMI_CODE_HOME: "/h/kimi", CLAUDE_CONFIG_DIR: "/h/claude", CODEX_HOME: "/h/codex" })).toEqual(["/h/kimi/ais-browser-token"]);
    expect(relayTokenFiles("zcode", { ZCODE_HOME: "/h/z/.zcode", KIMI_CODE_HOME: "/h/kimi" })).toEqual(["/h/z/ais-browser-token"]);
    expect(relayTokenFiles("glm-acp-agent", { KIMI_CODE_HOME: "/h/kimi", CLAUDE_CONFIG_DIR: "/h/claude" })).toEqual([]);
  });
});

describe("through the relay process", () => {
  test("the agent receives the ais-browser server in session/new, and the client answer is unchanged", async () => {
    const { PassThrough } = await import("node:stream");
    const { runAcpRelay } = await import("../../src/acp/relay-process.ts");
    const dir = join(root, "proc");
    mkdirSync(dir, { recursive: true });
    const seen = join(dir, "seen.jsonl");
    const script = join(dir, "agent.cjs");
    writeFileSync(
      script,
      `const fs=require("node:fs");let b="";process.stdin.on("data",d=>{b+=d;for(let n=b.indexOf("\\n");n!==-1;n=b.indexOf("\\n")){const l=b.slice(0,n);b=b.slice(n+1);fs.appendFileSync(process.env.SEEN,l+"\\n");const m=JSON.parse(l);if(m.method==="session/new")process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{sessionId:"s1"}})+"\\n");}});process.stdin.on("end",()=>process.exit(0));`,
    );
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    const browserEntry = await browserEntryFor("kimi-code", env("kimi-code"), deps);
    const exit = runAcpRelay({ command: process.execPath, args: [script], env: { ...process.env, SEEN: seen }, stdin, stdout, stderr: new PassThrough(), log: () => {}, agentName: "kimi-code", browserEntry, limit: false });
    stdin.write(`${setup("session/new", [t3Server])}\n`);
    const deadline = Date.now() + 10_000;
    while (!out.includes('"s1"') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    stdin.end();
    expect(await exit).toBe(0);
    const received = JSON.parse(readFileSync(seen, "utf8").trim().split("\n")[0]!);
    expect(received.params.mcpServers.map((s: { name: string }) => s.name)).toEqual(["t3-code", "ais-browser"]);
    expect(JSON.stringify(received)).toContain(`Bearer ${TOKEN}`);
    expect(JSON.parse(out.trim().split("\n")[0]!).result.sessionId).toBe("s1");
  });
});
