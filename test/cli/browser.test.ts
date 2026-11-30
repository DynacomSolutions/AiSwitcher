import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { parseArgs } from "../../src/cli/args.ts";
import { agentTokenKey, legacyAgentTokenKey, localIdentityDirs } from "../../src/cli/browser/admin.ts";
import { writeGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { runBrowserCommand } from "../../src/cli/browser/dispatch.ts";

const SCRATCH = process.env.AIS_TEST_SCRATCH_DIR ? join(process.env.AIS_TEST_SCRATCH_DIR, "browser-cli") : join(import.meta.dir, "..", "gateway", ".tmp", "browser-cli");
const TOKEN = "aisbr_SECRETTOKEN0123456789";
/** The token the mock gateway mints for a provider: one per (provider, identity). */
const tokenFor = (provider: string): string => `${TOKEN}_${provider}`;
type Match = { provider: string; dir: string; name: string; retired?: boolean };
type Local = { name: string; matches: Match[]; gatewayOnly?: boolean; canonicalNames?: string[] };
let errs: string[];
let dir: string;
let secrets: string;
let out: string[];
let seen: { method: string; path: string; body: unknown }[];
let app: Hono;
let dirs: string[];
/** The identity the mock gateway names in its mint answer (the real one always does). */
let mintedIdentity: string | undefined;
/** True: the mock is a gateway from before providers: one shared token, no provider in the answer. */
let oldGateway = false;
let nextOld = 0;
/** True: the mock gateway fails every mint with a 500. */
let failMint = false;

const run = (line: string, identityDirs?: (id: string, tool?: string) => Promise<Local>) => {
  const { positionals, flags } = parseArgs(line.split(" ").filter(Boolean));
  return runBrowserCommand(positionals.slice(1), flags, {
    secretsPath: secrets,
    fetch: ((url: string, init: RequestInit) => app.request(url, init)) as unknown as typeof fetch,
    out: (s) => out.push(s),
    err: (s) => errs.push(s),
    // The default registry: `work` in the claude and codex registries. Like the real lookup, `tool` limits it to one provider.
    identityDirs: identityDirs ?? (async (_id, tool) => ({ name: "work", matches: ([{ provider: "claude", dir: dirs[0]!, name: "work" }, { provider: "codex", dir: dirs[1]!, name: "work" }] as Match[]).filter((m) => tool === undefined || m.provider === tool) })),
  });
};

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, "case-"));
  secrets = join(dir, "secrets");
  writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=adm-1\nOTHER=keep\n", { mode: 0o600 });
  dirs = [join(dir, "claude-work"), join(dir, "codex-work")];
  out = [];
  errs = [];
  seen = [];
  mintedIdentity = undefined;
  oldGateway = false;
  nextOld = 0;
  failMint = false;
  app = new Hono();
  app.all("*", async (c) => {
    const body = c.req.method === "POST" || c.req.method === "PUT" ? await c.req.json().catch(() => undefined) : undefined;
    seen.push({ method: c.req.method, path: new URL(c.req.url).pathname + new URL(c.req.url).search, body });
    const p = new URL(c.req.url).pathname;
    if (p.endsWith("/approve")) return c.json({ binding: { name: "my-chrome", target: (body as { target: unknown }).target, profileLabel: "P", state: "active" } });
    if (p === "/browser/bindings") return c.json({ bindings: [{ name: "my-chrome", target: { kind: "pool", pool: "p1" }, profileLabel: "P", state: "active" }, { name: "old-one", target: { kind: "identity", identity: "a" }, profileLabel: "Q", state: "active" }] });
    if (p.endsWith("/tokens") && c.req.method === "POST" && failMint) return c.json({ error: { message: "down" } }, 500);
    if (p.endsWith("/tokens") && c.req.method === "POST") {
      const provider = (body as { provider?: string } | undefined)?.provider ?? "claude";
      return c.json({ token: oldGateway ? `${TOKEN}_old${nextOld++}` : tokenFor(provider), ...(oldGateway ? {} : { provider }), ...(mintedIdentity ? { identity: mintedIdentity } : {}) });
    }
    if (p.endsWith("/tokens/unscoped") && c.req.method === "DELETE") return c.json({ revoked: true, unscoped: true, ...(mintedIdentity ? { identity: mintedIdentity } : {}) });
    if (p.endsWith("/tokens") && c.req.method === "DELETE") return c.json({ revoked: true, ...(!oldGateway && c.req.query("provider") ? { provider: c.req.query("provider") } : {}), ...(mintedIdentity ? { identity: mintedIdentity } : {}) });
    return c.json({ ok: true });
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

describe("approve", () => {
  test("identity target body", async () => {
    await run("browser approve ABCD2345 --identity=work --name=my-chrome");
    expect(seen[0]).toEqual({ method: "POST", path: "/browser/pairings/ABCD2345/approve", body: { target: { kind: "identity", identity: "work" }, name: "my-chrome" } });
    expect(seen[0]!.body).not.toHaveProperty("pool");
    // No provider: the binding is the older kind, and the user is told.
    expect(out.join("\n")).toContain("No --provider");
  });
  test("the provider goes into the target for an identity and for a pool", async () => {
    await run("browser approve ABCD2345 --identity=work --provider=codex");
    expect(seen[0]!.body).toEqual({ target: { kind: "identity", identity: "work", provider: "codex" } });
    expect(out.join("\n")).toContain("identity:work (codex)");
    expect(out.join("\n")).not.toContain("No --provider");
    await run("browser approve ABCD2346 --pool=p1 --provider=kimi");
    expect(seen[1]!.body).toEqual({ target: { kind: "pool", pool: "p1", provider: "kimi" } });
  });
  test("an unknown provider is a usage error and nothing is sent", async () => {
    await expect(run("browser approve ABCD2345 --identity=work --provider=nope")).rejects.toThrow(/--provider="nope"/);
    expect(seen).toEqual([]);
  });
  test("pool target body, no name", async () => {
    await run("browser approve ABCD2345 --pool=p1");
    expect(seen[0]!.body).toEqual({ target: { kind: "pool", pool: "p1" } });
  });
  test("mutually exclusive and one required", async () => {
    await expect(run("browser approve ABCD2345 --identity=a --pool=b")).rejects.toThrow(/not both/);
    await expect(run("browser approve ABCD2345")).rejects.toThrow(/Choose a target/);
    await expect(run("browser approve --identity=a")).rejects.toThrow(/Usage/);
    expect(seen).toEqual([]);
  });
});

test("list and revoke", async () => {
  await run("browser list");
  expect(out.join("\n")).toContain("pool:p1 (any provider)");
  await run("browser revoke my-chrome");
  expect(seen[1]).toMatchObject({ method: "DELETE", path: "/browser/bindings/my-chrome" });
});

test("approve trims and uppercases the pairing code", async () => {
  await run("browser approve  abcd2345 --identity=work");
  expect(seen[0]?.path).toBe("/browser/pairings/ABCD2345/approve");
});

const secretsText = (): string => readFileSync(secrets, "utf8");
const fileToken = (d: string): string => readFileSync(join(d, "ais-browser-token"), "utf8").trim();

describe("agent-token", () => {
  test("unwritable target fails before any server token is rotated", async () => {
    writeFileSync(join(dir, "blocker"), "x");
    await expect(run("browser agent-token work", async () => ({ name: "work", matches: [{ provider: "claude", dir: dirs[0]!, name: "work" }, { provider: "codex", dir: join(dir, "blocker", "sub"), name: "work" }] }))).rejects.toThrow();
    expect(seen).toEqual([]);
  });
  test("a later write failure tells the user to re-run", async () => {
    mkdirSync(join(dirs[1]!, "ais-browser-token", "x"), { recursive: true });
    await expect(run("browser agent-token work")).rejects.toThrow();
    expect(out.join("\n")).toContain("re-run ais browser agent-token work to mint again (provider codex)");
  });
  test("mints one token per provider: each folder gets its own, 0600, and each key carries the provider; no token is printed", async () => {
    await run("browser agent-token work");
    expect(seen.map((x) => [x.method, x.path, x.body])).toEqual([
      ["POST", "/browser/agents/work/tokens", { provider: "claude" }],
      ["POST", "/browser/agents/work/tokens", { provider: "codex" }],
      // The one shared token from before providers is revoked once both tokens are written.
      ["DELETE", "/browser/agents/work/tokens/unscoped", undefined],
    ]);
    expect(fileToken(dirs[0]!)).toBe(tokenFor("claude"));
    expect(fileToken(dirs[1]!)).toBe(tokenFor("codex"));
    for (const d of dirs) expect(statSync(join(d, "ais-browser-token")).mode & 0o777).toBe(0o600);
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN=${tokenFor("claude")}`);
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CODEX__WORK_TOKEN=${tokenFor("codex")}`);
    expect(secretsText()).toContain("OTHER=keep");
    expect(out.join("\n")).not.toContain(TOKEN);
  });
  test("the same name under two providers: a folder gets the token of its own provider only", async () => {
    const codex = join(dir, "codex-dynacom");
    const kimi = join(dir, "kimi-dynacom");
    mintedIdentity = "dynacom";
    await run("browser agent-token dynacom", async () => ({ name: "dynacom", matches: [{ provider: "codex", dir: codex, name: "dynacom" }, { provider: "kimi", dir: kimi, name: "dynacom" }] }));
    expect(fileToken(codex)).toBe(tokenFor("codex"));
    expect(fileToken(kimi)).toBe(tokenFor("kimi"));
    expect(fileToken(codex)).not.toBe(fileToken(kimi));
    expect(secretsText()).toContain("AIS_BROWSER_AGENT_CODEX__DYNACOM_TOKEN=");
    expect(secretsText()).toContain("AIS_BROWSER_AGENT_KIMI__DYNACOM_TOKEN=");
  });
  test("--tool mints for that provider only and passes it on", async () => {
    const asked: Array<string | undefined> = [];
    const kimiDir = join(dir, "kimi-work");
    await run("browser agent-token work --tool=kimi", async (_id, tool) => (asked.push(tool), { name: "work", matches: [{ provider: "kimi", dir: kimiDir, name: "work" }] }));
    expect(asked).toEqual(["kimi"]);
    expect(seen).toHaveLength(1);
    expect(fileToken(kimiDir)).toBe(tokenFor("kimi"));
    expect(statSync(join(kimiDir, "ais-browser-token")).mode & 0o777).toBe(0o600);
    expect(secretsText()).toContain("AIS_BROWSER_AGENT_KIMI__WORK_TOKEN=");
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN");
  });
  test("an unknown --tool is a usage error", async () => {
    await expect(run("browser agent-token work --tool=nope")).rejects.toThrow(/--tool="nope"/);
    expect(seen).toEqual([]);
  });
  test("an older gateway that names no identity: an alias collision writes no folder, the canonical name writes its own", async () => {
    const kimi = join(dir, "kimi-wolf");
    const grok = join(dir, "grok-work");
    const matches: Match[] = [{ provider: "kimi", dir: kimi, name: "wolf" }, { provider: "grok", dir: grok, name: "work" }];
    mintedIdentity = undefined;
    // "w" is an alias of both and the canonical name of neither: nothing is written to a folder.
    await run("browser agent-token w", async () => ({ name: "wolf", matches }));
    expect(existsSync(join(kimi, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(grok, "ais-browser-token"))).toBe(false);
    expect(out.join("\n")).toContain("no folder was written");
    expect(out.join("\n")).not.toContain(TOKEN);
    // Revoke with the same alias clears nothing.
    mkdirSync(kimi, { recursive: true });
    writeFileSync(join(kimi, "ais-browser-token"), "keep");
    await run("browser agent-token w --revoke", async () => ({ name: "wolf", matches }));
    expect(readFileSync(join(kimi, "ais-browser-token"), "utf8")).toBe("keep");
    // The exact canonical name writes only the folder of that identity.
    await run("browser agent-token work", async () => ({ name: "wolf", matches }));
    expect(fileToken(grok)).toBe(tokenFor("grok"));
    expect(readFileSync(join(kimi, "ais-browser-token"), "utf8")).toBe("keep");
  });
  test("a revoke by alias on a gateway that names no identity removes the keys under the typed name", async () => {
    const matches: Match[] = [{ provider: "kimi", dir: join(dir, "kimi-wolf"), name: "wolf" }];
    mintedIdentity = undefined;
    await run("browser agent-token w", async () => ({ name: "wolf", matches }));
    expect(secretsText()).toContain(agentTokenKey("kimi", "w"));
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("w")}=old-shared-value\n${agentTokenKey("kimi", "wolf")}=keep\n`, { mode: 0o600 });
    await run("browser agent-token w --revoke", async () => ({ name: "wolf", matches }));
    expect(secretsText()).not.toContain(agentTokenKey("kimi", "w") + "=");
    expect(secretsText()).not.toContain(legacyAgentTokenKey("w") + "=");
    // The key of the canonical identity is another key and stays.
    expect(secretsText()).toContain(`${agentTokenKey("kimi", "wolf")}=keep`);
    expect(out.join("\n")).toContain("no folder was cleared");
  });
  test("a revoke by alias on a gateway that names no identity keeps the keys that another identity's canonical name shares", async () => {
    // "foo-bar" is an alias of "wolf"; "foo_bar" is the canonical name of another identity and builds the same key.
    const matches: Match[] = [{ provider: "kimi", dir: join(dir, "kimi-wolf"), name: "wolf" }];
    mintedIdentity = undefined;
    writeFileSync(secrets, `${secretsText()}${agentTokenKey("kimi", "foo_bar")}=keep-1\n${legacyAgentTokenKey("foo_bar")}=keep-2\n`, { mode: 0o600 });
    await run("browser agent-token foo-bar --revoke", async () => ({ name: "wolf", matches, canonicalNames: ["wolf", "foo_bar"] }));
    expect(secretsText()).toContain(`${agentTokenKey("kimi", "foo_bar")}=keep-1`);
    expect(secretsText()).toContain(`${legacyAgentTokenKey("foo_bar")}=keep-2`);
    expect(errs.join("\n")).toContain('also the key of the identity "foo_bar"');
    expect(errs.join("\n")).not.toContain("keep-");
    expect(seen.some((r) => r.method === "DELETE")).toBe(true);
  });
  test("the real lookup sees a gemini-only identity, so a revoke keeps its key and warns", async () => {
    // "foo-bar" is an alias of "wolf" in the kimi registry; "foo_bar" exists only in the gemini member store and builds the same key.
    const kimiFile = join(dir, "kimi-identities.json");
    writeFileSync(kimiFile, JSON.stringify({ version: 1, identities: [{ name: "wolf", label: "wolf", configDir: join(dir, "kimi-wolf"), aliases: ["foo-bar"] }] }));
    const geminiRoot = join(dir, "gemini-members");
    await writeGeminiGrant("foo_bar", { accessToken: "a-SYNTHETIC_FIXTURE", refreshToken: "r-SYNTHETIC_FIXTURE", expiresAt: Date.now() + 1_000_000, projectId: "p-SYNTHETIC_FIXTURE", mintedAt: Date.now() }, geminiRoot);
    const sources = { registries: { kimi: { identitiesJsonPath: kimiFile } }, geminiRoot, geminiRegistryPaths: [] as string[] };
    const local = await localIdentityDirs("foo-bar", undefined, sources);
    expect(local.canonicalNames).toEqual(expect.arrayContaining(["wolf", "foo_bar"]));
    mintedIdentity = undefined;
    writeFileSync(secrets, `${secretsText()}${agentTokenKey("gemini", "foo_bar")}=keep-1\n`, { mode: 0o600 });
    await run("browser agent-token foo-bar --revoke", (id, tool) => localIdentityDirs(id, tool, sources));
    expect(secretsText()).toContain(`${agentTokenKey("gemini", "foo_bar")}=keep-1`);
    expect(errs.join("\n")).toContain('also the key of the identity "foo_bar"');
    expect(errs.join("\n")).not.toContain("keep-");
  });
  test("an alias that matches another identity in another registry is not written; retired matches are skipped", async () => {
    const mine = join(dir, "claude-work");
    const other = join(dir, "kimi-other");
    const retired = join(dir, "grok-work-old");
    mintedIdentity = "work";
    const matches: Match[] = [{ provider: "claude", dir: mine, name: "work" }, { provider: "kimi", dir: other, name: "other" }, { provider: "grok", dir: retired, name: "work", retired: true }];
    await run("browser agent-token w", async () => ({ name: "work", matches }));
    expect(fileToken(mine)).toBe(tokenFor("claude"));
    expect(existsSync(join(other, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(retired, "ais-browser-token"))).toBe(false);
    // The kimi registry holds only another identity, so no kimi token is minted at all, and no grok token for the retired one.
    expect(seen.filter((x) => x.method === "POST").map((x) => (x.body as { provider: string }).provider)).toEqual(["claude", "kimi"]);
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN=${tokenFor("claude")}`);
    expect(out.join("\n")).toContain("belong to another identity");
    // Revoke clears only the folders of the named identity, retired ones included.
    mkdirSync(retired, { recursive: true });
    writeFileSync(join(retired, "ais-browser-token"), "x");
    writeFileSync(join(other, "ais-browser-token"), "keep");
    await run("browser agent-token w --revoke", async () => ({ name: "work", matches }));
    expect(existsSync(join(mine, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(retired, "ais-browser-token"))).toBe(false);
    expect(readFileSync(join(other, "ais-browser-token"), "utf8")).toBe("keep");
  });
  test("a gateway-only identity (gemini) gets the server token and ~/.secrets, no folder", async () => {
    await run("browser agent-token gem", async () => ({ name: "gem", matches: [], gatewayOnly: true }));
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/browser/agents/gem/tokens", body: { provider: "gemini" } });
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_GEMINI__GEM_TOKEN=${tokenFor("gemini")}`);
    expect(out.join("\n")).not.toContain(TOKEN);
  });
  test("errors when no tool has the identity, without minting", async () => {
    await expect(run("browser agent-token ghost", async () => ({ name: "ghost", matches: [] }))).rejects.toThrow(/not found/);
    expect(seen).toEqual([]);
  });
  test("a gateway from before providers: one token for all folders under the old key, one mint only", async () => {
    oldGateway = true;
    await run("browser agent-token work");
    expect(seen.filter((x) => x.method === "POST")).toHaveLength(1);
    expect(fileToken(dirs[0]!)).toBe(`${TOKEN}_old0`);
    expect(fileToken(dirs[1]!)).toBe(`${TOKEN}_old0`);
    expect(secretsText()).toContain(`${legacyAgentTokenKey("work")}=${TOKEN}_old0`);
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN");
    expect(out.join("\n")).toContain("older than this AIS");
  });
  test("--revoke without --tool revokes every provider; with --tool, that provider only", async () => {
    await run("browser agent-token work");
    await run("browser agent-token work --revoke");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/browser/agents/work/tokens" });
    for (const d of dirs) expect(existsSync(join(d, "ais-browser-token"))).toBe(false);
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_");
    expect(secretsText()).toContain("OTHER=keep");

    await run("browser agent-token work");
    await run("browser agent-token work --tool=codex --revoke");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/browser/agents/work/tokens?provider=codex" });
    expect(existsSync(join(dirs[1]!, "ais-browser-token"))).toBe(false);
    expect(fileToken(dirs[0]!)).toBe(tokenFor("claude"));
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_CODEX__WORK_TOKEN");
    expect(secretsText()).toContain("AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN");
  });
});

describe("~/.secrets key names", () => {
  test("the key carries the provider after a double underscore; the older key has none", () => {
    expect(agentTokenKey("codex", "My-Work")).toBe("AIS_BROWSER_AGENT_CODEX__MY_WORK_TOKEN");
    expect(legacyAgentTokenKey("My-Work")).toBe("AIS_BROWSER_AGENT_MY_WORK_TOKEN");
  });
  test("no (provider, identity) key equals the older key of another identity, for every provider", () => {
    for (const provider of ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini"]) {
      // `claude-work` (older key) and `work` under claude (new key) once gave the same name.
      expect(agentTokenKey(provider, "work")).not.toBe(legacyAgentTokenKey(`${provider}-work`));
      expect(agentTokenKey(provider, "work")).not.toBe(legacyAgentTokenKey(`${provider}_work`));
      expect(agentTokenKey(provider, "work")).not.toBe(legacyAgentTokenKey(`${provider}--work`));
    }
  });
  test("a mint or revoke for `work` never touches the older key of the identity `claude-work`", async () => {
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("claude-work")}=other-identity-value\n`, { mode: 0o600 });
    await run("browser agent-token work");
    expect(secretsText()).toContain(`${legacyAgentTokenKey("claude-work")}=other-identity-value`);
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN=${tokenFor("claude")}`);
    await run("browser agent-token work --revoke");
    expect(secretsText()).toContain(`${legacyAgentTokenKey("claude-work")}=other-identity-value`);
    expect(secretsText()).not.toContain("CLAUDE__WORK");
  });
  test("a mint with --tool leaves the older key and its token; a revoke of one provider leaves them; a revoke of all clears the key", async () => {
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("work")}=old-shared-value\n`, { mode: 0o600 });
    await run("browser agent-token work --tool=codex");
    expect(seen.some((x) => x.path.endsWith("/tokens/unscoped"))).toBe(false);
    expect(secretsText()).toContain(`${legacyAgentTokenKey("work")}=old-shared-value`);
    await run("browser agent-token work --tool=claude --revoke");
    expect(secretsText()).toContain(`${legacyAgentTokenKey("work")}=old-shared-value`);
    await run("browser agent-token work --revoke");
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_WORK_TOKEN");
  });
  test("a full mint revokes the old token from before providers and removes its key", async () => {
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("work")}=old-shared-value\n`, { mode: 0o600 });
    await run("browser agent-token work");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/browser/agents/work/tokens/unscoped" });
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_WORK_TOKEN");
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN=${tokenFor("claude")}`);
    expect(secretsText()).toContain(`AIS_BROWSER_AGENT_CODEX__WORK_TOKEN=${tokenFor("codex")}`);
    expect(out.join("\n")).toContain("from before providers");
  });
  test("a partial failure keeps the old token and its key, and prints the exact revoke command", async () => {
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("work")}=old-shared-value\n`, { mode: 0o600 });
    mkdirSync(join(dirs[1]!, "ais-browser-token", "x"), { recursive: true });
    await expect(run("browser agent-token work")).rejects.toThrow();
    expect(seen.some((x) => x.path.endsWith("/tokens/unscoped"))).toBe(false);
    expect(secretsText()).toContain(`${legacyAgentTokenKey("work")}=old-shared-value`);
    expect(out.join("\n")).toContain("not revoked. After a full mint, run: ais browser agent-token work --revoke-old");
  });
  test("a failed POST in a full mint prints the revoke-old command; a mint with --tool does not", async () => {
    failMint = true;
    await expect(run("browser agent-token work")).rejects.toThrow();
    expect(out.join("\n")).toContain("not revoked. After a full mint, run: ais browser agent-token work --revoke-old");
    out.length = 0;
    await expect(run("browser agent-token work --tool=codex")).rejects.toThrow();
    expect(out.join("\n")).not.toContain("--revoke-old");
  });
  test("a mint where the gateway names no identity keeps the old token and prints the revoke command", async () => {
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("w")}=old-shared-value\n`, { mode: 0o600 });
    // "w" is no canonical name here, and this gateway answers without one: no folder is written.
    await run("browser agent-token w", async () => ({ name: "wolf", matches: [{ provider: "kimi", dir: join(dir, "kimi-wolf"), name: "wolf" }] }));
    expect(seen.some((x) => x.path.endsWith("/tokens/unscoped"))).toBe(false);
    expect(secretsText()).toContain(`${legacyAgentTokenKey("w")}=old-shared-value`);
    expect(out.join("\n")).toContain("run: ais browser agent-token w --revoke-old");
    // The gateway named no identity, so the "belongs to another identity" line has nothing to compare and is not printed.
    expect(out.join("\n")).not.toContain("belong to another identity");
  });
  test("a --tool mint or revoke on a new gateway says the old token is still valid and names --revoke-old", async () => {
    await run("browser agent-token work --tool=codex");
    expect(out.join("\n")).toContain("still valid");
    expect(out.join("\n")).toContain("ais browser agent-token work --revoke-old");
    out.length = 0;
    mintedIdentity = "work";
    await run("browser agent-token work --tool=codex --revoke");
    expect(out.join("\n")).toContain("ais browser agent-token work --revoke-old");
    // A full mint or revoke says nothing of the kind, and an older gateway has no provider-scoped tokens to compare.
    out.length = 0;
    await run("browser agent-token work --revoke");
    expect(out.join("\n")).not.toContain("still valid");
    out.length = 0;
    oldGateway = true;
    await run("browser agent-token work --tool=codex");
    expect(out.join("\n")).not.toContain("still valid");
  });
  test("--revoke-old revokes the old token and its key only: the per-provider tokens and files stay", async () => {
    await run("browser agent-token work");
    writeFileSync(secrets, `${secretsText()}${legacyAgentTokenKey("work")}=old-shared-value\n`, { mode: 0o600 });
    await run("browser agent-token work --revoke-old");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/browser/agents/work/tokens/unscoped" });
    expect(secretsText()).not.toContain("AIS_BROWSER_AGENT_WORK_TOKEN");
    expect(secretsText()).toContain("AIS_BROWSER_AGENT_CLAUDE__WORK_TOKEN");
    expect(fileToken(dirs[0]!)).toBe(tokenFor("claude"));
    expect(fileToken(dirs[1]!)).toBe(tokenFor("codex"));
  });
});
