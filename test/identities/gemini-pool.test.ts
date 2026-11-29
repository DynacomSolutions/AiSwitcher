import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchGeminiLimits } from "../../src/cli/limits/gemini-limits.ts";
import { formatLimitsReport } from "../../src/cli/limits/report.ts";
import type { ToolLimitResult } from "../../src/cli/limits/types.ts";
import { CredentialCache, geminiPoolMemberNames } from "../../src/gateway/credentials.ts";
import { memberDir } from "../../src/identities/gateway-members.ts";
import { loadGatewayLimits, mapGatewayLimitRow } from "../../src/identities/gateway-limits-reader.ts";
import { GEMINI_POOL_NAME, geminiPoolActive, geminiPoolIdentity, geminiPoolRow, withGeminiPoolRow } from "../../src/identities/pool/gemini-pool.ts";
import { writeGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { mergeGatewayLimits } from "../../src/server/gateway-limits.ts";
import { loadGatewayOnlyPoolRefs } from "../../src/server/pools-usage.ts";

/**
 * The Gemini agent-pool is derived (src/identities/pool/gemini-pool.ts): the eligible logins of the member store, listed as a pool
 * on every surface. Every credential-shaped value below is synthetic.
 */

const MEMBER = "sample-member";
const OTHER = "sample-other";
const secretsLine = "AIS_GATEWAY_ADMIN_URL=http://admin.test\nAIS_GATEWAY_ADMIN_TOKEN=tok-SYNTHETIC_FIXTURE\n";

const row = (identity: string, used?: number, over: Record<string, unknown> = {}) => ({
  provider: "gemini",
  identity,
  status: used === undefined ? "unavailable" : "live",
  windows: used === undefined ? [] : [{ label: "five-hour", utilization: used, resetsAt: "2026-11-29T13:00:00.000Z", model: "Gemini" }],
  capturedAt: "2026-11-29T08:00:00.000Z",
  ...(used === undefined ? { error: "no usage reading from the gateway yet" } : {}),
  ...over,
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ais-gemini-pool-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const adminFetch = (limits: unknown[], asked: string[] = []) =>
  (async (input: string | URL | Request) => {
    asked.push(String(input));
    return new Response(JSON.stringify({ limits }), { status: 200 });
  }) as unknown as typeof fetch;

async function secretsFile(): Promise<string> {
  const path = join(dir, "secrets");
  await Bun.write(path, secretsLine);
  return path;
}

describe("the Gemini agent-pool row", () => {
  test("lists every member, sorted, and names the member with the most headroom as the first one tried", () => {
    const mapped = [row("sample-b", 70), row("sample-a", 20), row("sample-c")].map((r) => mapGatewayLimitRow(r)!);
    const pool = geminiPoolRow(mapped)!;
    expect(pool.identity).toMatchObject({ name: GEMINI_POOL_NAME, swapPool: { accounts: ["sample-a", "sample-b", "sample-c"], active: "sample-a" } });
    expect(pool).toMatchObject({ toolName: "gemini", provider: "google", status: "unavailable", windows: [], gatewayManaged: true });
    expect(pool.error).toContain("sample-a");
    expect(geminiPoolActive(mapped)).toBe("sample-a");
  });

  test("a pool with no member row is no pool, and no member has a figure: no active member is named", () => {
    expect(geminiPoolRow([])).toBeUndefined();
    expect(withGeminiPoolRow([])).toEqual([]);
    const only = [{ toolName: "gemini", provider: "google", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable" }] as unknown as ToolLimitResult[];
    expect(geminiPoolRow(only)!.identity.swapPool).toEqual({ accounts: [MEMBER] });
    expect(geminiPoolRow(only)!.error).toContain("none has a figure yet");
  });

  test("adds the row once and never for another provider", () => {
    const claude = [{ toolName: "claude", provider: "anthropic", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable" }] as unknown as ToolLimitResult[];
    expect(withGeminiPoolRow(claude)).toBe(claude);
    const gem = [{ toolName: "gemini", provider: "google", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable" }] as unknown as ToolLimitResult[];
    const once = withGeminiPoolRow(gem);
    expect(once.map((r) => r.identity.name)).toEqual([MEMBER, GEMINI_POOL_NAME]);
    expect(withGeminiPoolRow(once)).toBe(once);
    expect(geminiPoolIdentity([MEMBER], MEMBER).swapPool).toEqual({ accounts: [MEMBER], active: MEMBER });
  });
});

describe("ais limits and /api/limits read the pool from the gateway rows", () => {
  test("a read of the provider adds the pool row; the report prints a pointer to the members", async () => {
    const asked: string[] = [];
    const rows = await fetchGeminiLimits(undefined, false, { fetch: adminFetch([row(MEMBER, 30), row(OTHER, 60)], asked), secretsPath: await secretsFile() });
    expect(asked).toEqual(["http://admin.test/limits?provider=gemini"]);
    expect(rows.map((r) => r.identity.name)).toEqual([MEMBER, OTHER, GEMINI_POOL_NAME]);
    const text = formatLimitsReport(rows, new Date("2026-11-29T08:00:00.000Z")).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain(`${GEMINI_POOL_NAME}`);
    expect(text).toContain(`→ members: *${MEMBER} (active), ${OTHER}`);
  });

  test("a read of one member adds no pool row; a read of the pool asks the gateway for every member and keeps the pool row only", async () => {
    const secretsPath = await secretsFile();
    const asked: string[] = [];
    const fetch = adminFetch([row(MEMBER, 30), row(OTHER, 60)], asked);
    expect((await loadGatewayLimits({ fetch, secretsPath, provider: "gemini", identity: MEMBER })).rows.map((r) => r.identity.name)).toEqual([MEMBER, OTHER]);
    expect(asked.at(-1)).toBe("http://admin.test/limits?provider=gemini&identity=sample-member");
    const pool = await loadGatewayLimits({ fetch, secretsPath, provider: "gemini", identity: GEMINI_POOL_NAME });
    expect(asked.at(-1)).toBe("http://admin.test/limits?provider=gemini");
    expect(pool.rows.map((r) => r.identity.name)).toEqual([GEMINI_POOL_NAME]);
    expect(pool.rows[0]!.identity.swapPool?.accounts).toEqual([MEMBER, OTHER]);
    // The named read through the CLI source answers the pool too.
    expect((await fetchGeminiLimits(GEMINI_POOL_NAME, true, { fetch, secretsPath })).map((r) => r.identity.name)).toEqual([GEMINI_POOL_NAME]);
  });

  test("another provider's read never gains a pool row, and a read of all providers adds only Gemini's", async () => {
    const secretsPath = await secretsFile();
    const claude = { provider: "claude", identity: MEMBER, status: "unavailable", windows: [], error: "x" };
    expect((await loadGatewayLimits({ fetch: adminFetch([claude]), secretsPath, provider: "claude" })).rows.map((r) => r.identity.name)).toEqual([MEMBER]);
    const all = await loadGatewayLimits({ fetch: adminFetch([claude, row(OTHER, 10)]), secretsPath });
    expect(all.rows.map((r) => `${r.toolName}/${r.identity.name}`)).toEqual([`claude/${MEMBER}`, `gemini/${OTHER}`, `gemini/${GEMINI_POOL_NAME}`]);
  });

  test("the console merge keeps the pool row next to the member rows", async () => {
    const view = await loadGatewayLimits({ fetch: adminFetch([row(MEMBER, 30)]), secretsPath: await secretsFile(), provider: "gemini" });
    const merged = (await mergeGatewayLimits({ results: [] }, view, { tool: "gemini" }, async () => [])) as { results: ToolLimitResult[] };
    // The merge sorts the rows it adds by name.
    expect(merged.results.map((r) => r.identity.name).sort()).toEqual([GEMINI_POOL_NAME, MEMBER]);
    expect(merged.results.find((r) => r.identity.name === GEMINI_POOL_NAME)!.identity.swapPool?.accounts).toEqual([MEMBER]);
  });
});

describe("the pool is the member store, with no second copy of any grant", () => {
  test("the pool members are the eligible logins, the gateway reads the grant in place, and nothing is written", async () => {
    const now = Date.now();
    await writeGeminiGrant(MEMBER, { accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", expiresAt: now + 3_600_000, projectId: "project-SYNTHETIC_FIXTURE", mintedAt: now }, dir);
    const before = await readFile(join(memberDir("gemini", MEMBER, dir), "antigravity.json"), "utf8");
    // No registry file at all: the login is left alone, so it is a member.
    expect(await geminiPoolMemberNames(dir, [])).toEqual([MEMBER]);
    const cache = new CredentialCache({ resolveConfigDir: async (_p, identity) => memberDir("gemini", identity, dir), gemini: { fetchImpl: async () => { throw new Error("no network in this test"); } } });
    const cred = await cache.get("gemini", MEMBER);
    expect(cred).toMatchObject({ identity: MEMBER, accessToken: "access-SYNTHETIC_FIXTURE", projectId: "project-SYNTHETIC_FIXTURE" });
    // One grant file for the one login: the pool holds no copy, so the refresh token cannot fork.
    expect(await readFile(join(memberDir("gemini", MEMBER, dir), "antigravity.json"), "utf8")).toBe(before);
    expect(await readdir(join(dir, "gemini"))).toEqual([MEMBER]);
    expect(await readdir(memberDir("gemini", MEMBER, dir))).toEqual(["antigravity.json"]);
  });

  test("the pools usage lists the pool with its members, and no pool when the store gives none or cannot be read", async () => {
    expect(await loadGatewayOnlyPoolRefs(async () => [MEMBER, OTHER])).toEqual([{ tool: "gemini", name: GEMINI_POOL_NAME, members: [{ name: MEMBER, allowed: true }, { name: OTHER, allowed: true }] }]);
    expect(await loadGatewayOnlyPoolRefs(async () => [])).toEqual([]);
    expect(await loadGatewayOnlyPoolRefs(async () => { throw new Error("store down"); })).toEqual([]);
  });
});
