import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp, type AdminLimitRow } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { fetchGeminiUsage, GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../src/gateway/gemini-quota.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { mapGatewayLimits } from "../../src/identities/gateway-limits-reader.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const NOW = new Date("2026-12-12T10:00:00.000Z");
let inner: MemoryGatewayStore;
let store: CachedGatewayStore;
let failLedger = false;

const ultraReading = async (): Promise<PoolUsage> =>
  fetchGeminiUsage({ identity: "ultra-1", accessToken: "tok-SYNTHETIC_FIXTURE", geminiRoute: "google-ai-plan" }, (() => {
    throw new Error("the Ultra route must make no quota call");
  }) as unknown as typeof fetch, () => NOW.getTime());

const base = { provider: "gemini" as const, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false };
const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const limits = async (): Promise<AdminLimitRow[]> => {
  const app = createAdminApp({
    store,
    adminToken: ADMIN,
    now: () => NOW,
    usageFor: async (_p, identity) => (identity === "ag-1" ? { status: "live", windows: [{ label: "five-hour", utilization: 20 }], capturedAt: NOW.toISOString() } : ultraReading()),
    poolMembers: async () => ["ultra-1", "ultra-idle", "ag-1"],
  });
  const res = await app.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } });
  return ((await res.json()) as { limits: AdminLimitRow[] }).limits;
};

beforeEach(async () => {
  failLedger = false;
  inner = new MemoryGatewayStore();
  const original = inner.usageByIdentity.bind(inner);
  inner.usageByIdentity = async (...a) => {
    if (failLedger) throw new Error("db down");
    return original(...a);
  };
  store = new CachedGatewayStore(inner);
  await store.warm();
  await inner.appendUsage([
    { ...base, ts: at(3600_000), app: "a1", identity: "ultra-1", model: "gemini-4-neon", inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
    { ...base, ts: at(7200_000), app: "a2", identity: "ultra-1", model: "gemini-4-neon", inputTokens: 50, outputTokens: 10 },
    { ...base, ts: at(8 * 86400_000), app: "a1", identity: "ultra-1", model: "gemini-4-neon", inputTokens: 9999, outputTokens: 9999 },
    { ...base, ts: at(3600_000), app: "a1", identity: "ag-1", model: "gemini-3", inputTokens: 7, outputTokens: 7 },
    { ...base, ts: at(3600_000), provider: "claude", app: "a1", identity: "ultra-1", inputTokens: 5000, outputTokens: 5000 },
  ]);
});
afterEach(() => store.stop());

describe("Google AI Ultra quota", () => {
  test("the reading is an unknown quota with a reason: no windows, no zero, no quota call", async () => {
    const r = await ultraReading();
    expect(r.status).toBe("unavailable");
    expect(r.windows).toEqual([]);
    expect(r.quotaUnknown).toBe(true);
    expect(r.error).toBe(GEMINI_ULTRA_QUOTA_UNKNOWN);
    expect(r.maxUtilization).toBeUndefined();
  });

  test("each login gets its own ledger: only its provider, only its identity, only the window", async () => {
    const rows = await limits();
    const ultra = rows.find((r) => r.identity === "ultra-1")!;
    expect(ultra.quotaUnknown).toBe(true);
    expect(ultra.ledger).toMatchObject({ status: "ok", days: 7, requests: 2, inputTokens: 150, outputTokens: 30, cacheReadTokens: 5, cacheWriteTokens: 0 });
    const ag = rows.find((r) => r.identity === "ag-1")!;
    expect(ag.quotaUnknown).toBeUndefined();
    expect(ag.ledger).toMatchObject({ status: "ok", requests: 1, inputTokens: 7 });
  });

  test("a login with no request says no-activity and carries no counts", async () => {
    const idle = (await limits()).find((r) => r.identity === "ultra-idle")!;
    expect(idle.ledger?.status).toBe("no-activity");
    expect(idle.ledger?.requests).toBeUndefined();
    expect(idle.ledger?.since).toBe(at(7 * 86400_000));
  });

  test("an unreadable ledger is an error, never a count", async () => {
    failLedger = true;
    const ultra = (await limits()).find((r) => r.identity === "ultra-1")!;
    expect(ultra.ledger).toMatchObject({ status: "error", error: "the gateway ledger could not be read" });
    expect(ultra.ledger?.requests).toBeUndefined();
  });

  test("the console mapping keeps the unknown quota, the reason and the ledger on the row", async () => {
    const [row] = mapGatewayLimits({ limits: (await limits()).filter((r) => r.identity === "ultra-1") });
    expect(row).toMatchObject({ toolName: "gemini", status: "unavailable", quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN, windows: [] });
    expect(row!.ledger).toMatchObject({ status: "ok", requests: 2 });
  });

  test("the mapping drops a malformed ledger and never zeroes it", () => {
    const [row] = mapGatewayLimits({ limits: [{ provider: "gemini", identity: "x", status: "unavailable", ledger: { status: "ok", since: "bad", until: "bad", days: 7, requests: 3 } }] });
    expect(row!.ledger).toBeUndefined();
  });
});

describe("Gemini ledger cost bounds", () => {
  const appWith = (freshBudgetMs?: number) => createAdminApp({
    store,
    adminToken: ADMIN,
    now: () => NOW,
    ...(freshBudgetMs !== undefined ? { freshBudgetMs } : {}),
    usageFor: async () => ultraReading(),
    poolMembers: async () => ["ultra-1", "ultra-idle"],
  });
  const get = (app: ReturnType<typeof appWith>, path: string) => app.request(`http://admin.test${path}`, { headers: { authorization: `Bearer ${ADMIN}` } });

  test("a burst of refreshes shares one ledger scan", async () => {
    let scans = 0;
    const original = inner.usageByIdentity.bind(inner);
    inner.usageByIdentity = async (...a) => (scans++, original(...a));
    const app = appWith();
    await Promise.all([get(app, "/limits?provider=gemini"), get(app, "/limits?provider=gemini"), get(app, "/limits?provider=gemini")]);
    await get(app, "/limits?provider=gemini");
    expect(scans).toBe(1);
  });

  test("a failed scan is not cached: the next answer reads again", async () => {
    let scans = 0;
    const original = inner.usageByIdentity.bind(inner);
    inner.usageByIdentity = async (...a) => { scans++; if (scans === 1) throw new Error("db down"); return original(...a); };
    const app = appWith();
    await get(app, "/limits?provider=gemini");
    await new Promise((r) => setTimeout(r, 5));
    const rows = ((await (await get(app, "/limits?provider=gemini")).json()) as { limits: AdminLimitRow[] }).limits;
    expect(scans).toBe(2);
    expect(rows.find((r) => r.identity === "ultra-1")!.ledger?.status).toBe("ok");
  });

  test("a slow scan is bounded: the row says so and carries no count", async () => {
    const original = inner.usageByIdentity.bind(inner);
    inner.usageByIdentity = async (...a) => { await new Promise((r) => setTimeout(r, 1500)); return original(...a); };
    const started = Date.now();
    const rows = ((await (await get(appWith(50), "/limits?provider=gemini")).json()) as { limits: AdminLimitRow[] }).limits;
    expect(Date.now() - started).toBeLessThan(1200);
    const ledger = rows.find((r) => r.identity === "ultra-1")!.ledger!;
    expect(ledger.status).toBe("error");
    expect(ledger.error).toContain("took too long");
    expect(ledger.requests).toBeUndefined();
  });

  test("the T3 quota answer never scans the ledger", async () => {
    let scans = 0;
    inner.usageByIdentity = async () => { scans++; return []; };
    const res = await get(appWith(), "/t3/quota?provider=gemini");
    expect(res.status).toBe(200);
    expect(scans).toBe(0);
  });
});
