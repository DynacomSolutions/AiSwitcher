import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { parseArgs } from "../../src/cli/args.ts";
import { runBrowserCommand } from "../../src/cli/browser/dispatch.ts";

const SCRATCH = process.env.AIS_TEST_SCRATCH_DIR ? join(process.env.AIS_TEST_SCRATCH_DIR, "browser-cli") : join(import.meta.dir, "..", "gateway", ".tmp", "browser-cli");
const TOKEN = "aisbr_SECRETTOKEN0123456789";
let dir: string;
let secrets: string;
let out: string[];
let seen: { method: string; path: string; body: unknown }[];
let app: Hono;
let dirs: string[];
/** The identity the mock gateway names in its mint answer (the real one always does). */
let mintedIdentity: string | undefined;

const run = (line: string, identityDirs?: (id: string, tool?: string) => Promise<{ name: string; dirs: string[]; gatewayOnly?: boolean; matches?: Array<{ dir: string; name: string; retired?: boolean }> }>) => {
  const { positionals, flags } = parseArgs(line.split(" ").filter(Boolean));
  return runBrowserCommand(positionals.slice(1), flags, {
    secretsPath: secrets,
    fetch: ((url: string, init: RequestInit) => app.request(url, init)) as unknown as typeof fetch,
    out: (s) => out.push(s),
    identityDirs: identityDirs ?? (async () => ({ name: "work", dirs })),
  });
};

beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, "case-"));
  secrets = join(dir, "secrets");
  writeFileSync(secrets, "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=adm-1\nOTHER=keep\n", { mode: 0o600 });
  dirs = [join(dir, "claude-work"), join(dir, "codex-work")];
  out = [];
  seen = [];
  mintedIdentity = undefined;
  app = new Hono();
  app.all("*", async (c) => {
    const body = c.req.method === "POST" || c.req.method === "PUT" ? await c.req.json().catch(() => undefined) : undefined;
    seen.push({ method: c.req.method, path: new URL(c.req.url).pathname, body });
    const p = new URL(c.req.url).pathname;
    if (p.endsWith("/approve")) return c.json({ binding: { name: "my-chrome", target: (body as { target: unknown }).target, profileLabel: "P", state: "active" } });
    if (p === "/browser/bindings") return c.json({ bindings: [{ name: "my-chrome", target: { kind: "pool", pool: "p1" }, profileLabel: "P", state: "active" }] });
    if (p.endsWith("/tokens") && c.req.method === "POST") return c.json({ token: TOKEN, ...(mintedIdentity ? { identity: mintedIdentity } : {}) });
    if (p.endsWith("/tokens") && c.req.method === "DELETE") return c.json({ revoked: true, ...(mintedIdentity ? { identity: mintedIdentity } : {}) });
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
  expect(out.join("\n")).toContain("pool:p1");
  await run("browser revoke my-chrome");
  expect(seen[1]).toMatchObject({ method: "DELETE", path: "/browser/bindings/my-chrome" });
});

test("approve trims and uppercases the pairing code", async () => {
  await run("browser approve  abcd2345 --identity=work");
  expect(seen[0]?.path).toBe("/browser/pairings/ABCD2345/approve");
});

describe("agent-token", () => {
  test("unwritable target fails before the server token is rotated", async () => {
    writeFileSync(join(dir, "blocker"), "x");
    await expect(run("browser agent-token work", async () => ({ name: "work", dirs: [dirs[0]!, join(dir, "blocker", "sub")] }))).rejects.toThrow();
    expect(seen).toEqual([]);
  });
  test("a later write failure tells the user to re-run", async () => {
    mkdirSync(join(dirs[1]!, "ais-browser-token", "x"), { recursive: true });
    await expect(run("browser agent-token work")).rejects.toThrow();
    expect(out.join("\n")).toContain("re-run ais browser agent-token work to mint again");
  });
  test("writes 0600 files and secrets key, never prints token", async () => {
    await run("browser agent-token work");
    for (const d of dirs) {
      const f = join(d, "ais-browser-token");
      expect(readFileSync(f, "utf8").trim()).toBe(TOKEN);
      expect(statSync(f).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(secrets, "utf8")).toContain(`AIS_BROWSER_AGENT_WORK_TOKEN=${TOKEN}`);
    expect(readFileSync(secrets, "utf8")).toContain("OTHER=keep");
    expect(out.join("\n")).not.toContain(TOKEN);
  });
  test("mints for a Kimi or Z.ai identity folder like any other, and passes --tool on", async () => {
    const asked: Array<string | undefined> = [];
    const kimiDir = join(dir, "kimi-work");
    await run("browser agent-token work --tool=kimi", async (_id, tool) => (asked.push(tool), { name: "work", dirs: [kimiDir] }));
    expect(asked).toEqual(["kimi"]);
    expect(readFileSync(join(kimiDir, "ais-browser-token"), "utf8").trim()).toBe(TOKEN);
    expect(statSync(join(kimiDir, "ais-browser-token")).mode & 0o777).toBe(0o600);
  });
  test("an older gateway that names no identity: an alias collision writes no folder, the canonical name writes its own", async () => {
    const kimi = join(dir, "kimi-wolf");
    const grok = join(dir, "grok-work");
    const matches = [{ dir: kimi, name: "wolf" }, { dir: grok, name: "work" }];
    mintedIdentity = undefined;
    // "w" is an alias of both and the canonical name of neither: nothing is written to a folder.
    await run("browser agent-token w", async () => ({ name: "wolf", dirs: [kimi, grok], matches }));
    expect(existsSync(join(kimi, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(grok, "ais-browser-token"))).toBe(false);
    expect(out.join("\n")).toContain("no folder was written");
    expect(out.join("\n")).not.toContain(TOKEN);
    // Revoke with the same alias clears nothing.
    mkdirSync(kimi, { recursive: true });
    writeFileSync(join(kimi, "ais-browser-token"), "keep");
    await run("browser agent-token w --revoke", async () => ({ name: "wolf", dirs: [kimi, grok], matches }));
    expect(readFileSync(join(kimi, "ais-browser-token"), "utf8")).toBe("keep");
    // The exact canonical name writes only the folder of that identity.
    await run("browser agent-token work", async () => ({ name: "wolf", dirs: [kimi, grok], matches }));
    expect(readFileSync(join(grok, "ais-browser-token"), "utf8").trim()).toBe(TOKEN);
    expect(readFileSync(join(kimi, "ais-browser-token"), "utf8")).toBe("keep");
  });
  test("an alias that matches another identity in another registry is not written; retired matches are skipped", async () => {
    const mine = join(dir, "claude-work");
    const other = join(dir, "kimi-other");
    const retired = join(dir, "grok-work-old");
    mintedIdentity = "work";
    await run("browser agent-token w", async () => ({
      name: "work",
      dirs: [mine, other],
      matches: [{ dir: mine, name: "work" }, { dir: other, name: "other" }, { dir: retired, name: "work", retired: true }],
    }));
    expect(readFileSync(join(mine, "ais-browser-token"), "utf8").trim()).toBe(TOKEN);
    expect(existsSync(join(other, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(retired, "ais-browser-token"))).toBe(false);
    expect(readFileSync(secrets, "utf8")).toContain(`AIS_BROWSER_AGENT_WORK_TOKEN=${TOKEN}`);
    expect(out.join("\n")).toContain("belong to another identity");
    // Revoke clears only the folders of the named identity, retired ones included.
    mkdirSync(retired, { recursive: true });
    writeFileSync(join(retired, "ais-browser-token"), "x");
    writeFileSync(join(other, "ais-browser-token"), "keep");
    await run("browser agent-token w --revoke", async () => ({ name: "work", dirs: [mine, other], matches: [{ dir: mine, name: "work" }, { dir: other, name: "other" }, { dir: retired, name: "work", retired: true }] }));
    expect(existsSync(join(mine, "ais-browser-token"))).toBe(false);
    expect(existsSync(join(retired, "ais-browser-token"))).toBe(false);
    expect(readFileSync(join(other, "ais-browser-token"), "utf8")).toBe("keep");
  });
  test("a gateway-only identity (gemini) gets the server token and ~/.secrets, no folder", async () => {
    await run("browser agent-token gem", async () => ({ name: "gem", dirs: [], gatewayOnly: true }));
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/browser/agents/gem/tokens" });
    expect(readFileSync(secrets, "utf8")).toContain(`AIS_BROWSER_AGENT_GEM_TOKEN=${TOKEN}`);
    expect(out.join("\n")).not.toContain(TOKEN);
  });
  test("errors when no tool has the identity, without minting", async () => {
    await expect(run("browser agent-token ghost", async () => ({ name: "ghost", dirs: [] }))).rejects.toThrow(/not found/);
    expect(seen).toEqual([]);
  });
  test("--revoke deletes files and key", async () => {
    await run("browser agent-token work");
    await run("browser agent-token work --revoke");
    expect(seen.at(-1)).toMatchObject({ method: "DELETE", path: "/browser/agents/work/tokens" });
    for (const d of dirs) expect(existsSync(join(d, "ais-browser-token"))).toBe(false);
    const text = readFileSync(secrets, "utf8");
    expect(text).not.toContain("AIS_BROWSER_AGENT_WORK_TOKEN");
    expect(text).toContain("OTHER=keep");
  });
});
