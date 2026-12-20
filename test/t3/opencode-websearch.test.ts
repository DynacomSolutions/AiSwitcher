import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installOpencodeWebsearchPlugin, OPENCODE_WEBSEARCH_PLUGIN_SOURCE, opencodeWebsearchPluginPath } from "../../src/t3/instances/opencode-websearch.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// The plugin is plain JavaScript that ships as text, so the test loads it as a module through an untyped import.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mod: any = await import(new URL("../../src/t3/instances/opencode-websearch-plugin.js", import.meta.url).href);
const { default: plugin, donsetchCommand, mapEnvelope, PROVIDER_ID, provider, runSearch } = mod;

let dir: string;
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "oc-websearch-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

/** A fake `donsetch` that prints `body` (or sleeps) and exits with `code`. */
async function fake(body: string, code = 0, sleep = 0): Promise<{ env: NodeJS.ProcessEnv }> {
  const bin = join(dir, "donsetch");
  await writeFile(bin, `#!/bin/sh\n${sleep ? `sleep ${sleep}\n` : ""}cat <<'EOF_BODY'\n${body}\nEOF_BODY\nexit ${code}\n`);
  await chmod(bin, 0o755);
  const cfg = join(dir, "mcp-gateway.json");
  await writeFile(cfg, JSON.stringify({ servers: { donsetch: { type: "stdio", command: bin, args: ["mcp"], env: [] } } }));
  return { env: { ...process.env, AIS_MCP_GATEWAY_CONFIG: cfg } };
}

const OK = { ok: true, content: "x", meta: { degraded: false, results: [{ title: "T1", url: "https://example.test/a", snippet: "S1" }, { title: "T2", url: "https://example.test/b" }, { url: "" }] } };

describe("plugin selection", () => {
  test("registers the provider and makes it the default", () => {
    const added: unknown[] = [];
    let chosen: string | undefined;
    plugin.setup({ websearch: { transform: (fn: (r: unknown) => void) => fn({ add: (p: unknown) => added.push(p), default: { get: () => chosen, set: (id: string) => (chosen = id) } }) } });
    expect(added).toEqual([provider]);
    expect(chosen).toBe(PROVIDER_ID);
  });
});

describe("mapping and honesty", () => {
  test("maps title, url and snippet to the OpenCode result and drops entries without a url", () => {
    expect(mapEnvelope(OK)).toEqual([
      { url: "https://example.test/a", title: "T1", content: "S1", time: {} },
      { url: "https://example.test/b", title: "T2", time: {} },
    ]);
  });
  test("a failed envelope throws what DonSeTch said", () => {
    expect(() => mapEnvelope({ ok: false, error: "all sources failed" })).toThrow("all sources failed");
    expect(() => mapEnvelope({ ok: true, meta: {} })).toThrow("no result list");
    expect(() => mapEnvelope(null)).toThrow("no result envelope");
  });
  test("a degraded search keeps its results and says so on the first one", () => {
    const [first] = mapEnvelope({ ok: true, meta: { degraded: true, confidence: "low", next_action: "retry", results: [{ url: "https://example.test/a", snippet: "S" }] } });
    expect(first?.content).toBe("[DonSeTch search degraded: retry; confidence low] S");
  });
  test("an empty honest answer stays empty and is not invented", () => {
    expect(mapEnvelope({ ok: true, meta: { results: [] } })).toEqual([]);
  });
  test("runs the command named in the gateway config and returns the mapped results", async () => {
    const { env } = await fake(JSON.stringify(OK));
    expect(donsetchCommand(env).command).toBe(join(dir, "donsetch"));
    expect((await runSearch("q", { env })).map((r: { url: string }) => r.url)).toEqual(["https://example.test/a", "https://example.test/b"]);
  });
  test("a query that starts with a dash is passed after --", async () => {
    const seen: string[][] = [];
    const { env } = await fake("{}");
    const spawnFn = ((_c: string, args: string[]) => {
      seen.push(args);
      throw new Error("stop");
    }) as never;
    await expect(runSearch("--help", { env, spawnFn })).rejects.toThrow("stop");
    expect(seen[0]?.slice(-2)).toEqual(["--", "--help"]);
  });
  test("a non-zero exit with no JSON is an error that carries the output", async () => {
    const { env } = await fake("boom: no sources", 3);
    await expect(runSearch("q", { env })).rejects.toThrow("exit 3): boom: no sources");
  });
  test("a failed envelope from the binary is an error", async () => {
    const { env } = await fake(JSON.stringify({ ok: false, error: "deadline exceeded" }), 1);
    await expect(runSearch("q", { env })).rejects.toThrow("deadline exceeded");
  });
  test("a missing binary is an error that names the command", async () => {
    const cfg = join(dir, "c.json");
    await writeFile(cfg, JSON.stringify({ servers: { donsetch: { type: "stdio", command: join(dir, "absent"), args: [] } } }));
    await expect(runSearch("q", { env: { ...process.env, AIS_MCP_GATEWAY_CONFIG: cfg } })).rejects.toThrow("could not start DonSeTch");
  });
  test("with no gateway config the bare name is used", () => {
    expect(donsetchCommand({ AIS_MCP_GATEWAY_CONFIG: join(dir, "none.json") }).command).toBe("donsetch");
  });
});

describe("provider", () => {
  test("a failed search logs the reason to stderr and still rejects", async () => {
    const cfg = join(dir, "c.json");
    await writeFile(cfg, JSON.stringify({ servers: { donsetch: { type: "stdio", command: join(dir, "absent"), args: [] } } }));
    const saved = process.env.AIS_MCP_GATEWAY_CONFIG;
    process.env.AIS_MCP_GATEWAY_CONFIG = cfg;
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as never;
    try {
      await expect(provider.execute({ query: "q" }, {})).rejects.toThrow("could not start DonSeTch");
    } finally {
      process.stderr.write = write;
      if (saved === undefined) delete process.env.AIS_MCP_GATEWAY_CONFIG;
      else process.env.AIS_MCP_GATEWAY_CONFIG = saved;
    }
    expect(lines.join("")).toContain("ais-websearch: could not start DonSeTch");
  });
});

describe("abort", () => {
  test("an aborted signal stops a slow search at once", async () => {
    const { env } = await fake(JSON.stringify(OK), 0, 5);
    const ac = new AbortController();
    const started = Date.now();
    const run = runSearch("q", { env, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await expect(run).rejects.toThrow("aborted");
    expect(Date.now() - started).toBeLessThan(3000);
  });
  test("a signal that is already aborted never starts the command", async () => {
    const ac = new AbortController();
    ac.abort();
    let started = false;
    await expect(runSearch("q", { signal: ac.signal, spawnFn: (() => ((started = true), undefined)) as never })).rejects.toThrow("aborted");
    expect(started).toBe(false);
  });
});

describe("install", () => {
  test("writes the plugin once, then reports current, and repairs a changed file", async () => {
    expect(await installOpencodeWebsearchPlugin(dir, false)).toBe(true);
    const path = opencodeWebsearchPluginPath(dir);
    expect(await readFile(path, "utf8")).toBe(OPENCODE_WEBSEARCH_PLUGIN_SOURCE);
    expect(await installOpencodeWebsearchPlugin(dir, false)).toBe(false);
    await writeFile(path, "// edited\n");
    expect(await installOpencodeWebsearchPlugin(dir, false)).toBe(true);
    expect(await readFile(path, "utf8")).toBe(OPENCODE_WEBSEARCH_PLUGIN_SOURCE);
  });
  test("check mode reports the change and writes nothing", async () => {
    expect(await installOpencodeWebsearchPlugin(dir, true)).toBe(true);
    await expect(stat(opencodeWebsearchPluginPath(dir))).rejects.toThrow();
  });
  test("the shipped text is the plugin file", async () => {
    expect(OPENCODE_WEBSEARCH_PLUGIN_SOURCE).toBe(await readFile(join(import.meta.dir, "..", "..", "src", "t3", "instances", "opencode-websearch-plugin.js"), "utf8"));
  });
});

describe("instance sync", () => {
  const app = (name: string, provider: string, identity: string): GatewayApp => ({ name, provider, target: { kind: "pin", identity }, state: "active", style: "openai" });
  test("every OpenCode instance gets the plugin in its folder, and a second run leaves it current", async () => {
    const home = join(dir, "home");
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(join(home, ".t3", "userdata", "settings.json"), "{}\n", { mode: 0o600 });
    const tokens = join(home, "tokens");
    await writeFile(tokens, `AIS_GATEWAY_APP_T3_SUBQ_DYNACOM_TOKEN=${["aisg", "tok1"].join("_")}\n`);
    const opts = { apps: [app("t3-subq-dynacom", "subq", "dynacom")], home, env: {}, secretsPath: tokens, gatewayRoot: "https://gw.example.test/gateway", now: () => 1_700_000_000_000 };
    const first = await syncT3Instances(opts);
    expect(first.filter((i) => i.status === "failed")).toEqual([]);
    const path = opencodeWebsearchPluginPath(join(home, ".t3", "gateway", "t3-subq-dynacom"));
    expect(await readFile(path, "utf8")).toBe(OPENCODE_WEBSEARCH_PLUGIN_SOURCE);
    await rm(path);
    const second = await syncT3Instances(opts);
    expect(second.find((i) => i.id === "t3-subq-dynacom")?.status).toBe("updated");
    expect(await readFile(path, "utf8")).toBe(OPENCODE_WEBSEARCH_PLUGIN_SOURCE);
    const third = await syncT3Instances(opts);
    expect(third.find((i) => i.id === "t3-subq-dynacom")?.status).toBe("current");
  });
});
