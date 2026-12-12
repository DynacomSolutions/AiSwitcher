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
import { isGeminiIdentityName, writeGeminiGrant } from "../../src/identities/gemini-grant.ts";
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
  poolMember: true,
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

  test("a pool without figures shows the eligible fallback member", () => {
    expect(geminiPoolRow([])).toBeUndefined();
    expect(withGeminiPoolRow([])).toEqual([]);
    const only = [{ toolName: "gemini", provider: "google", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable", gatewayPoolMember: true }] as unknown as ToolLimitResult[];
    expect(geminiPoolRow(only)!.identity.swapPool).toEqual({ accounts: [MEMBER], active: MEMBER });
  });

  test("the live monthly Ultra display does not change pool ranking", () => {
    const mapped = [
      row("sample-ultra", undefined, {
        status: "live",
        geminiUltra: { capturedAt: Date.parse("2026-11-29T08:00:00.000Z"), remainingPercent: 100 },
      }),
      row("sample-antigravity", 40),
    ].map((r) => mapGatewayLimitRow(r)!);
    expect(mapped[0]?.windows[0]?.usedPercent).toBe(0);
    expect(geminiPoolActive(mapped)).toBe("sample-antigravity");
  });

  test("adds the row once and never for another provider", () => {
    const claude = [{ toolName: "claude", provider: "anthropic", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable" }] as unknown as ToolLimitResult[];
    expect(withGeminiPoolRow(claude)).toBe(claude);
    const gem = [{ toolName: "gemini", provider: "google", identity: { name: MEMBER, label: MEMBER, configDir: "" }, windows: [], status: "unavailable", gatewayPoolMember: true }] as unknown as ToolLimitResult[];
    const once = withGeminiPoolRow(gem);
    expect(once.map((r) => r.identity.name)).toEqual([MEMBER, GEMINI_POOL_NAME]);
    expect(withGeminiPoolRow(once)).toBe(once);
    expect(geminiPoolIdentity([MEMBER], MEMBER).swapPool).toEqual({ accounts: [MEMBER], active: MEMBER });
  });
});

describe("the pool holds only the rows the gateway marks as pool members", () => {
  const rowsOf = (...raw: Array<ReturnType<typeof row>>) => raw.map((r) => mapGatewayLimitRow(r)!);
  const PINNED = "sample-pinned";

  test("a pinned blocked or retired login is no member and is never named active", () => {
    const mapped = rowsOf(row("sample-a", 50), row(PINNED, 5, { poolMember: false }));
    const pool = geminiPoolRow(mapped)!;
    expect(pool.identity.swapPool).toEqual({ accounts: ["sample-a"], active: "sample-a" });
    expect(pool.error).toContain("sample-a");
    expect(pool.error).not.toContain(PINNED);
    // Only a pinned row: a gateway that marks rows but has no member gives an empty pool, with its reason.
    const none = geminiPoolRow(rowsOf(row(PINNED, 5, { poolMember: false })))!;
    expect(none.identity.swapPool).toEqual({ accounts: [] });
    expect(none.error).toContain("no member in the gateway pool");
  });

  test("an older gateway marks nothing: the local member list decides, and without it or with an empty store the row lists none and says why", () => {
    const mapped = rowsOf(row("sample-a", 50, { poolMember: undefined }), row(PINNED, 5, { poolMember: undefined }));
    expect(geminiPoolRow(mapped, ["sample-a"])!.identity.swapPool).toEqual({ accounts: ["sample-a"], active: "sample-a" });
    const blind = geminiPoolRow(mapped)!;
    expect(blind.identity.swapPool).toEqual({ accounts: [] });
    expect(blind.error).toContain("older version");
    const emptyStore = geminiPoolRow(mapped, [])!;
    expect(emptyStore.identity.swapPool).toEqual({ accounts: [] });
    expect(emptyStore.error).toContain("older version");
  });

  test("the active member skips a revoked login and a member held as a whole, and keeps one held for a single model", () => {
    const now = Date.parse("2026-11-29T08:00:00.000Z");
    const hold = (until: string, over: Record<string, unknown> = {}) => [{ kind: "rate", until, reason: "RATE_LIMIT_EXCEEDED", ...over }];
    const mapped = rowsOf(
      row("sample-a", 10, { loginRevoked: true }),
      row("sample-b", 20, { holds: hold("2026-11-29T09:00:00.000Z") }),
      row("sample-c", 30, { holds: hold("2026-11-29T07:00:00.000Z") }),
      row("sample-d", 40, { holds: hold("2026-11-29T09:00:00.000Z", { model: "gemini-x" }) }),
    );
    // sample-a is revoked and sample-b is held: sample-c (its hold ended) has the most headroom of those left.
    expect(geminiPoolActive(mapped, now)).toBe("sample-c");
    expect(geminiPoolActive(mapped.filter((r) => r.identity.name === "sample-d" || r.identity.name === "sample-a"), now)).toBe("sample-d");
    expect(geminiPoolActive(mapped.filter((r) => r.identity.name === "sample-a" || r.identity.name === "sample-b"), now)).toBeUndefined();
  });

  test("a Gemini login cannot be named like the pool", () => {
    expect(isGeminiIdentityName(GEMINI_POOL_NAME)).toBe(false);
    expect(isGeminiIdentityName(MEMBER)).toBe(true);
  });
});

describe("ais limits and /api/limits read the pool from the gateway rows", () => {
  test("a read of the provider adds the pool row; the report prints a pointer to the members", async () => {
    const asked: string[] = [];
    const rows = await fetchGeminiLimits(undefined, false, { fetch: adminFetch([row(MEMBER, 30), row(OTHER, 60)], asked), secretsPath: await secretsFile() });
    expect(asked).toEqual(["http://admin.test/limits?provider=gemini"]);
    expect(rows.map((r) => r.identity.name)).toEqual([MEMBER, OTHER, GEMINI_POOL_NAME]);
    const text = formatLimitsReport(rows, new Date("2026-11-29T08:00:00.000Z")).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("Google One AI (2 identities)");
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
    // Without provider: "gemini", identity: "agent-pool" passes through and does not drop other providers' rows.
    const claudePool = { provider: "claude", identity: GEMINI_POOL_NAME, status: "unavailable", windows: [], error: "x" };
    const crossAsked: string[] = [];
    const cross = await loadGatewayLimits({ fetch: adminFetch([claudePool], crossAsked), secretsPath, identity: GEMINI_POOL_NAME });
    expect(crossAsked).toEqual([`http://admin.test/limits?identity=${GEMINI_POOL_NAME}`]);
    expect(cross.rows.map((r) => `${r.toolName}/${r.identity.name}`)).toEqual([`claude/${GEMINI_POOL_NAME}`]);
  });

  test("an older gateway: the pool is the local member list, and the row says so when this host has none", async () => {
    const secretsPath = await secretsFile();
    const old = adminFetch([row(MEMBER, 30, { poolMember: undefined }), row(OTHER, 60, { poolMember: undefined })]);
    const withLocal = await loadGatewayLimits({ fetch: old, secretsPath, provider: "gemini", geminiPoolMembers: async () => [MEMBER] });
    expect(withLocal.rows.find((r) => r.identity.name === GEMINI_POOL_NAME)!.identity.swapPool?.accounts).toEqual([MEMBER]);
    const failed = await loadGatewayLimits({ fetch: old, secretsPath, provider: "gemini", geminiPoolMembers: async () => { throw new Error("store unreadable"); } });
    const pool = failed.rows.find((r) => r.identity.name === GEMINI_POOL_NAME)!;
    expect(pool.identity.swapPool?.accounts).toEqual([]);
    expect(pool.error).toContain("older version");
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
