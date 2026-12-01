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
/** Folders the tests make count as registry folders of every provider (the real registry is not read). */
const known: string[] = [];
const deps = (out: string[], extra: object = {}) => ({ gatewayUrl: async () => GW, aisBinary: () => "/bin/ais", defaultDirs: async () => [], registryDirs: async () => known, out: (l: string) => out.push(l), home: () => join(root, "home"), env: {}, ...extra });
const folder = (name: string, files: Record<string, string> = {}): string => {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  known.push(d);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(d, f, ".."), { recursive: true });
    writeFileSync(join(d, f), text);
  }
  return d;
};
const read = (p: string): string => readFileSync(p, "utf8");
/** Per-provider registry folders for the ownership tests. */
const registryOf = { codex: [] as string[], grok: [] as string[] };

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
  const d = folder("oc-a", { "opencode.json": '{"model":"m"}', "ais-browser-token": `${TOKEN}\n` });
  const out: string[] = [];
  expect(await runMcpConfig([d], { tool: "opencode" }, deps(out))).toBe(true);
  const json = JSON.parse(read(join(d, "opencode.json")));
  expect(json.model).toBe("m");
  expect(json.mcp.servers["ais-browser"]).toEqual({ type: "remote", url: `${GW}/browser/mcp`, headers: { Authorization: `Bearer {file:${join(d, "ais-browser-token")}}` } });
  expect(await runMcpConfig([d], { tool: "opencode", remove: true }, deps(out))).toBe(true);
  expect(JSON.parse(read(join(d, "opencode.json")))).toEqual({ model: "m" });
});

test("opencode: a missing or empty token file gives no entry and a warning, and an earlier entry of ours is removed", async () => {
  const d = folder("oc-notoken", { "opencode.json": '{"model":"m"}' });
  const out: string[] = [];
  // No token file: nothing is written, a warning names the path, the result is false (the pod init then only warns).
  expect(await runMcpConfig([d], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(d, "opencode.json"))).toBe('{"model":"m"}');
  expect(out.join("\n")).toContain(`warning: no token file at ${join(d, "ais-browser-token")}`);
  // With a token file the entry is written.
  writeFileSync(join(d, "ais-browser-token"), `${TOKEN}\n`);
  expect(await runMcpConfig([d], { tool: "opencode" }, deps(out))).toBe(true);
  expect(JSON.parse(read(join(d, "opencode.json"))).mcp.servers["ais-browser"].url).toBe(`${GW}/browser/mcp`);
  // The file goes away (an empty file counts as missing): `--check` reports only, a write removes the entry that would now fail OpenCode.
  writeFileSync(join(d, "ais-browser-token"), "\n");
  const withEntry = read(join(d, "opencode.json"));
  expect(await runMcpConfig([d], { tool: "opencode", check: true }, deps(out))).toBe(false);
  expect(read(join(d, "opencode.json"))).toBe(withEntry);
  expect(await runMcpConfig([d], { tool: "opencode" }, deps(out))).toBe(false);
  expect(JSON.parse(read(join(d, "opencode.json")))).toEqual({ model: "m" });
  // A foreign entry of the same name is never removed.
  const own = folder("oc-notoken-own", { "opencode.json": '{"mcp":{"servers":{"ais-browser":{"type":"remote","url":"https://other.example.test/mcp"}}}}' });
  const before = read(join(own, "opencode.json"));
  expect(await runMcpConfig([own], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(own, "opencode.json"))).toBe(before);
  // Clients that read the file themselves later are not affected.
  const g = folder("grok-notoken", { "config.toml": "" });
  expect(await runMcpConfig([g], { tool: "grok" }, deps(out))).toBe(true);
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
  const own = folder("oc-own", { "opencode.json": '{"mcp":{"servers":{"ais-browser":{"type":"remote","url":"https://other.example.test/mcp"}}}}', "ais-browser-token": `${TOKEN}\n` });
  const before = read(join(own, "opencode.json"));
  expect(await runMcpConfig([own], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(own, "opencode.json"))).toBe(before);
  const link = folder("oc-link", { "ais-browser-token": `${TOKEN}\n` });
  writeFileSync(join(root, "real.json"), "{}");
  symlinkSync(join(root, "real.json"), join(link, "opencode.json"));
  expect(await runMcpConfig([link], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(root, "real.json"))).toBe("{}");
  const bad = folder("oc-bad", { "opencode.json": "{ // comment\n}", "ais-browser-token": `${TOKEN}\n` });
  expect(await runMcpConfig([bad], { tool: "opencode" }, deps(out))).toBe(false);
  expect(read(join(bad, "opencode.json"))).toBe("{ // comment\n}");
  const tomlOwn = folder("grok-own", { "config.toml": '[mcp_servers.ais-browser]\ncommand = "x"\n' });
  expect(await runMcpConfig([tomlOwn], { tool: "grok" }, deps(out))).toBe(false);
  expect(out.join("\n")).toContain("own ais-browser entry");
  expect(out.join("\n")).toContain("symlink");
});

test("a named folder that does not belong to the tool is a usage error, and nothing is written", async () => {
  const out: string[] = [];
  const k = folder("t3-kimi-pool-acp", { "config.toml": "x = 1\n" });
  await expect(runMcpConfig([k], { tool: "codex" }, deps(out))).rejects.toThrow(/does not belong to --tool=codex/);
  expect(read(join(k, "config.toml"))).toBe("x = 1\n");
  const c = folder("t3-codex-alpha");
  await expect(runMcpConfig([c], { tool: "grok" }, deps(out))).rejects.toThrow(CliUsageError);
  // A folder in no registry and no T3 folder is refused too (the Codex folder of a person who named it by hand).
  const stray = join(root, "stray-codex");
  mkdirSync(stray, { recursive: true });
  writeFileSync(join(stray, "auth.json"), "{}");
  await expect(runMcpConfig([stray], { tool: "codex" }, deps(out))).rejects.toThrow(/does not belong/);
  await expect(runMcpConfig([stray], { tool: "all" }, deps(out))).rejects.toThrow(/does not belong to any provider/);
  expect(() => readFileSync(join(stray, "config.toml"))).toThrow();
});

test("a T3 folder named with a trailing slash or a trailing dot keeps its provider", async () => {
  const c = folder("t3-codex-trail", { "config.toml": "x = 1\n" });
  for (const spelled of [`${c}/.`, `${c}/`, `${c}/./`]) {
    const out: string[] = [];
    await expect(runMcpConfig([spelled], { tool: "grok", pod: true }, deps(out))).rejects.toThrow(/does not belong to --tool=grok/);
  }
  expect(read(join(c, "config.toml"))).toBe("x = 1\n");
  const out: string[] = [];
  expect(await runMcpConfig([`${c}/.`], { tool: "codex", pod: true }, deps(out, { env: { AIS_BROWSER_AGENT_TOKEN_FILE: join(c, "pod-token") } }))).toBe(true);
  expect(read(join(c, "config.toml"))).toContain("http_headers_helper");
});

test("--tool=all on one Codex folder writes only the Codex block, and --check passes", async () => {
  const d = folder("all-codex", { "auth.json": "{}" });
  registryOf.codex.push(d);
  const out: string[] = [];
  const registry = async (p: string) => (registryOf[p as keyof typeof registryOf] ?? []) as string[];
  const dd = deps(out, { registryDirs: registry });
  expect(await runMcpConfig([d], { tool: "all" }, dd)).toBe(true);
  const text = read(join(d, "config.toml"));
  expect(text).toContain("http_headers_helper");
  expect(text).not.toContain("bearer_token_file");
  for (const f of ["opencode.json", "mcp.json", "crush.json"]) expect(() => readFileSync(join(d, f))).toThrow();
  expect(await runMcpConfig([d], { tool: "all", check: true }, dd)).toBe(true);
  expect(read(join(d, "config.toml"))).toBe(text);
});

test("Codex --remove keeps a Grok block in the same file, and Grok keeps a Codex block", async () => {
  const d = folder("both-blocks", { "auth.json": "{}" });
  registryOf.codex.push(d);
  registryOf.grok.push(d);
  const out: string[] = [];
  const dd = deps(out, { registryDirs: async (p: string) => (registryOf[p as keyof typeof registryOf] ?? []) as string[] });
  const { codexBlock } = await import("../../src/browser/clients.ts");
  const { fileClients } = await import("../../src/browser/clients.ts");
  const grokBlock = (fileClients("grok")[0]!.render({ gateway: GW, ais: "/bin/ais", dir: d, tokenFile: join(d, "t"), tokenFileExplicit: false }) as { block: string }).block;
  writeFileSync(join(d, "config.toml"), `a = 1\n\n${codexBlock(GW, "/bin/ais", d)}\n${grokBlock}`);
  expect(await runMcpConfig([d], { tool: "codex", remove: true }, dd)).toBe(true);
  const after = read(join(d, "config.toml"));
  expect(after).toContain("bearer_token_file");
  expect(after).not.toContain("http_headers_helper");
  // Grok --remove on a file with a Codex block leaves the Codex block.
  writeFileSync(join(d, "config.toml"), `a = 1\n\n${codexBlock(GW, "/bin/ais", d)}`);
  expect(await runMcpConfig([d], { tool: "grok", remove: true }, dd)).toBe(true);
  expect(read(join(d, "config.toml"))).toContain("http_headers_helper");
  // Grok write on a Codex block is skipped, never merged.
  expect(await runMcpConfig([d], { tool: "grok" }, dd)).toBe(false);
  expect(read(join(d, "config.toml"))).not.toContain("bearer_token_file");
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
  const out: string[] = [];
  const { runCodexConfig } = await import("../../src/cli/browser/codex-config.ts");
  expect(await runMcpConfig([a], { tool: "codex" }, deps(out))).toBe(true);
  expect(await runCodexConfig([b], {}, deps(out))).toBe(true);
  expect(read(join(a, "config.toml")).replaceAll(a, "D")).toBe(read(join(b, "config.toml")).replaceAll(b, "D"));
  // The command dispatches both names.
  const { positionals } = parseArgs(["mcp-config", a, "--tool=nope"]);
  await expect(runBrowserCommand(positionals, { tool: "nope" }, { out: () => {} })).rejects.toBeInstanceOf(CliUsageError);
});
