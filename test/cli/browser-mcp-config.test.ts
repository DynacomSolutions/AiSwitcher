import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { runBrowserCommand } from "../../src/cli/browser/dispatch.ts";
import { runMcpConfig } from "../../src/cli/browser/mcp-config.ts";
import { CliUsageError } from "../../src/cli/errors.ts";

const root = mkdtempSync(join(tmpdir(), "ais-mcp-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const GW = "https://gw.example.test/gateway";
const TOKEN = "aisg_SYNTHETIC_FIXTURE_agy_token";
const deps = (out: string[], extra: object = {}) => ({ gatewayUrl: async () => GW, aisBinary: () => "/bin/ais", defaultDirs: async () => [], out: (l: string) => out.push(l), home: () => join(root, "home"), env: {}, ...extra });
const folder = (name: string, files: Record<string, string> = {}): string => {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(d, f, ".."), { recursive: true });
    writeFileSync(join(d, f), text);
  }
  return d;
};
const read = (p: string): string => readFileSync(p, "utf8");

test("grok: config.toml block with bearer_token_file, idempotent, check, remove", async () => {
  const d = folder("grok-a", { "config.toml": 'theme = "x"\n' });
  const out: string[] = [];
  expect(await runMcpConfig([d], { tool: "grok", check: true }, deps(out))).toBe(false);
  expect(await runMcpConfig([d], { tool: "grok" }, deps(out))).toBe(true);
  const text = read(join(d, "config.toml"));
  expect(text).toContain('theme = "x"');
  expect(text).toContain(`bearer_token_file = ${JSON.stringify(join(d, "ais-browser-token"))}`);
  expect(await runMcpConfig([d], { tool: "grok" }, deps(out))).toBe(true);
  expect(read(join(d, "config.toml"))).toBe(text);
  expect(await runMcpConfig([d], { tool: "grok", check: true }, deps(out))).toBe(true);
  expect(await runMcpConfig([d], { tool: "grok", remove: true }, deps(out))).toBe(true);
  expect(read(join(d, "config.toml"))).toBe('theme = "x"\n');
});

test("opencode: mcp.servers entry in opencode.json keeps the other keys", async () => {
  const d = folder("oc-a", { "opencode.json": '{"model":"m"}' });
  const out: string[] = [];
  expect(await runMcpConfig([d], { tool: "opencode" }, deps(out))).toBe(true);
  const json = JSON.parse(read(join(d, "opencode.json")));
  expect(json.model).toBe("m");
  expect(json.mcp.servers["ais-browser"]).toEqual({ type: "remote", url: `${GW}/browser/mcp`, headers: { Authorization: `Bearer {file:${join(d, "ais-browser-token")}}` } });
  expect(await runMcpConfig([d], { tool: "opencode", remove: true }, deps(out))).toBe(true);
  expect(JSON.parse(read(join(d, "opencode.json")))).toEqual({ model: "m" });
});

test("kimi and zai: mcp.json and crush.json", async () => {
  const k = folder("kimi-a");
  const z = folder("zai-a");
  const out: string[] = [];
  expect(await runMcpConfig([k], { tool: "kimi" }, deps(out))).toBe(true);
  expect(JSON.parse(read(join(k, "mcp.json"))).mcpServers["ais-browser"]).toEqual({ url: `${GW}/browser/mcp`, bearerTokenEnvVar: "AIS_BROWSER_AGENT_TOKEN" });
  expect(await runMcpConfig([z], { tool: "zai" }, deps(out))).toBe(true);
  expect(JSON.parse(read(join(z, "crush.json"))).mcp["ais-browser"].type).toBe("http");
  // No token text in either file.
  expect(read(join(k, "mcp.json")) + read(join(z, "crush.json"))).not.toContain("aisg_");
});

test("agy: needs a token file, writes it into a 0600 file, never into a wider one", async () => {
  const d = folder("gem-a");
  const out: string[] = [];
  expect(await runMcpConfig([d], { tool: "gemini" }, deps(out))).toBe(false);
  expect(out.join("\n")).toContain("no token file");
  writeFileSync(join(d, "ais-browser-token"), `${TOKEN}\n`, { mode: 0o600 });
  // An older, wider file is narrowed.
  mkdirSync(join(d, "config"), { recursive: true });
  writeFileSync(join(d, "config", "mcp_config.json"), "{}", { mode: 0o644 });
  chmodSync(join(d, "config", "mcp_config.json"), 0o644);
  expect(await runMcpConfig([d], { tool: "gemini" }, deps(out))).toBe(true);
  const f = join(d, "config", "mcp_config.json");
  expect(JSON.parse(read(f)).mcpServers["ais-browser"].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(statSync(f).mode & 0o777).toBe(0o600);
  expect(out.join("\n")).not.toContain(TOKEN);
});

test("--pod: creates the folder, uses AIS_BROWSER_AGENT_TOKEN_FILE, writes both agy paths and the helper env", async () => {
  const tf = join(root, "pod-token");
  writeFileSync(tf, `${TOKEN}\n`);
  const home = join(root, "pod-home");
  const out: string[] = [];
  const podDeps = deps(out, { home: () => home, env: { AIS_BROWSER_AGENT_TOKEN_FILE: tf } });
  const g = join(root, "pod-gemini");
  expect(await runMcpConfig([g], { tool: "gemini", pod: true }, podDeps)).toBe(true);
  expect(read(join(g, "config", "mcp_config.json"))).toContain(TOKEN);
  expect(read(join(home, ".gemini", "config", "mcp_config.json"))).toContain(TOKEN);
  const c = join(root, "pod-codex");
  expect(await runMcpConfig([c], { tool: "codex", pod: true }, podDeps)).toBe(true);
  expect(read(join(c, "config.toml"))).toContain(`env AIS_BROWSER_AGENT_TOKEN_FILE='${tf}'`);
  const o = join(root, "pod-opencode");
  expect(await runMcpConfig([o], { tool: "opencode", pod: true }, podDeps)).toBe(true);
  expect(read(join(o, "opencode.json"))).toContain(`{file:${tf}}`);
  // The token is in the agy files only.
  expect(read(join(c, "config.toml")) + read(join(o, "opencode.json"))).not.toContain(TOKEN);
});

test("a foreign ais-browser entry, a symlinked file and a non-JSON file are skipped and left as they are", async () => {
  const out: string[] = [];
  const own = folder("oc-own", { "opencode.json": '{"mcp":{"servers":{"ais-browser":{"type":"remote","url":"https://other.example.test/mcp"}}}}' });
  const before = read(join(own, "opencode.json"));
  expect(await runMcpConfig([own], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(own, "opencode.json"))).toBe(before);
  const link = folder("oc-link");
  writeFileSync(join(root, "real.json"), "{}");
  symlinkSync(join(root, "real.json"), join(link, "opencode.json"));
  expect(await runMcpConfig([link], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(root, "real.json"))).toBe("{}");
  const bad = folder("oc-bad", { "opencode.json": "{ // comment\n}" });
  expect(await runMcpConfig([bad], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(bad, "opencode.json"))).toBe("{ // comment\n}");
  const tomlOwn = folder("grok-own", { "config.toml": '[mcp_servers.ais-browser]\ncommand = "x"\n' });
  expect(await runMcpConfig([tomlOwn], { tool: "grok" }, deps(out))).toBe(false);
  expect(out.join("\n")).toContain("own ais-browser entry");
  expect(out.join("\n")).toContain("symlink");
});

test("a folder of another provider is skipped for every tool", async () => {
  const out: string[] = [];
  const k = folder("t3-kimi-pool-acp", { "config.toml": "x = 1\n" });
  expect(await runMcpConfig([k], { tool: "codex" }, deps(out))).toBe(false);
  expect(read(join(k, "config.toml"))).toBe("x = 1\n");
  const c = folder("t3-codex-alpha");
  expect(await runMcpConfig([c], { tool: "grok" }, deps(out))).toBe(false);
  expect(out.join("\n")).toContain("belongs to kimi");
  expect(out.join("\n")).toContain("belongs to codex");
});

test("--tool=all and a ACP-only tool: claude and relay clients need no file; a bad tool is a usage error", async () => {
  const out: string[] = [];
  expect(await runMcpConfig([], { tool: "claude" }, deps(out))).toBe(true);
  expect(out.join("\n")).toContain("claude-plugin (plugin)");
  await expect(runMcpConfig([], { tool: "nope" }, deps(out))).rejects.toBeInstanceOf(CliUsageError);
  await expect(runMcpConfig([], { tool: "grok" }, deps(out))).rejects.toThrow(/No folders found/);
  await expect(runMcpConfig([folder("g2")], { tool: "grok" }, deps(out, { gatewayUrl: async () => undefined }))).rejects.toThrow(/AIS_GATEWAY_PROXY_URL/);
});

test("default folders come from the client's registry list", async () => {
  const a = folder("kimi-def-a");
  const out: string[] = [];
  expect(await runMcpConfig([], { tool: "kimi" }, deps(out, { defaultDirs: async () => [a] }))).toBe(true);
  expect(read(join(a, "mcp.json"))).toContain("bearerTokenEnvVar");
});

test("ais browser mcp-config and the codex-config alias write the same Codex block", async () => {
  const a = folder("alias-a", { "config.toml": 'm = "x"\n' });
  const b = folder("alias-b", { "config.toml": 'm = "x"\n' });
  const run = (sub: string, dir: string, flags: string[]) => {
    const { positionals, flags: f } = parseArgs([sub, dir, ...flags]);
    return runBrowserCommand(positionals, f, { out: () => {} });
  };
  const saved = process.env.AIS_GATEWAY_PROXY_URL;
  process.env.AIS_GATEWAY_PROXY_URL = GW;
  try {
    await run("mcp-config", a, ["--tool=codex"]);
    await run("codex-config", b, []);
  } finally {
    if (saved === undefined) delete process.env.AIS_GATEWAY_PROXY_URL;
    else process.env.AIS_GATEWAY_PROXY_URL = saved;
  }
  expect(read(join(a, "config.toml")).replaceAll(a, "D")).toBe(read(join(b, "config.toml")).replaceAll(b, "D"));
});
