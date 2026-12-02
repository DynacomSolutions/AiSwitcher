import { beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp, type AdminDeps } from "../../src/gateway/admin.ts";
import { geminiQuotaBody } from "../../src/gateway/admin-t3-quota.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { instancesToken } from "../../src/gateway/instances-token.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const STAMP = "2026-12-02T08:00:00.000Z";
const FIVE = "2026-12-02T14:30:00.000Z";
const WEEK = "2026-12-05T09:00:00.000Z";

const live = (five: number, week: number): PoolUsage => ({
  status: "live",
  maxUtilization: Math.max(five, week),
  windows: [
    { label: "five-hour", utilization: five, resetsAt: FIVE },
    { label: "seven-day", utilization: week, resetsAt: WEEK },
    { label: "per-model", model: "Pro", utilization: 99, resetsAt: WEEK },
  ],
  capturedAt: STAMP,
});
const readings = new Map<string, PoolUsage>([
  ["gemini/SYNTHETIC_FIXTURE-gemini-a", live(40, 12)],
  ["gemini/spare", live(10, 5)],
  ["gemini/cold", { status: "unavailable", error: "no reading", capturedAt: STAMP }],
  ["claude/m1", live(1, 1)],
]);

let store: CachedGatewayStore;
const app = (extra: Partial<AdminDeps> = {}) => createAdminApp({
  store,
  adminToken: ADMIN,
  now: () => new Date("2026-12-02T09:00:00.000Z"),
  instances: { namespaces: ["dev"] } as never,
  usageFor: async (provider, identity) => readings.get(`${provider}/${identity}`),
  poolMembers: async (provider) => (provider === "gemini" ? ["SYNTHETIC_FIXTURE-gemini-a", "spare", "cold"] : provider === "claude" ? ["m1"] : []),
  ...extra,
});
const get = (a: ReturnType<typeof app>, path: string, token: string | null = ADMIN) =>
  a.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeEach(() => {
  store = new CachedGatewayStore(new MemoryGatewayStore());
});

describe("T3 quota body for Gemini", () => {
  test("answers T3's http quota shape: one account per login with a figure, and the pool", async () => {
    const res = await get(app(), "/t3/quota?provider=gemini");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      version: 1,
      accounts: [
        { id: "SYNTHETIC_FIXTURE-gemini-a", label: "SYNTHETIC_FIXTURE-gemini-a", providerInstanceId: "t3-gemini-SYNTHETIC_FIXTURE-gemini-a-acp", windows: [
          { id: "five-hour", kind: "session", label: "5-hour", usedPercent: 40, resetsAt: FIVE },
          { id: "seven-day", kind: "weekly", label: "Weekly", usedPercent: 12, resetsAt: WEEK },
        ] },
        { id: "spare", label: "spare", providerInstanceId: "t3-gemini-spare-acp", windows: [
          { id: "five-hour", kind: "session", label: "5-hour", usedPercent: 10, resetsAt: FIVE },
          { id: "seven-day", kind: "weekly", label: "Weekly", usedPercent: 5, resetsAt: WEEK },
        ] },
        // The pool shows the member it would use first (the one with the most room); never a sum or an invented figure.
        { id: "agent-pool", label: "Pool", providerInstanceId: "t3-gemini-pool-acp", windows: [
          { id: "five-hour", kind: "session", label: "5-hour", usedPercent: 10, resetsAt: FIVE },
          { id: "seven-day", kind: "weekly", label: "Weekly", usedPercent: 5, resetsAt: WEEK },
        ] },
      ],
    });
  });

  test("a login with no reading gives no account, never a zero; no per-model window, hold or error text leaves", async () => {
    const text = JSON.stringify(await (await get(app(), "/t3/quota")).json());
    expect(text).not.toContain("cold");
    expect(text).not.toContain("no reading");
    expect(text).not.toContain("per-model");
    expect(text).not.toContain("99");
  });

  test("the t3-instances scope token reads it; a wrong token and no token do not", async () => {
    const scope = instancesToken(ADMIN);
    expect((await get(app(), "/t3/quota", scope)).status).toBe(200);
    expect((await get(app(), "/t3/quota", "wrong")).status).toBe(401);
    expect((await get(app(), "/t3/quota", null)).status).toBe(401);
    // The scope still opens nothing else: /limits stays admin only.
    expect((await get(app(), "/limits", scope)).status).toBe(401);
  });

  test("only Gemini is served", async () => {
    expect((await get(app(), "/t3/quota?provider=claude")).status).toBe(400);
  });

  test("a gateway with no limits source answers 404", async () => {
    expect((await get(app({ usageFor: undefined }), "/t3/quota")).status).toBe(404);
  });
});

describe("geminiQuotaBody", () => {
  const row = (identity: string, five: number, week: number, poolMember?: boolean) => ({ provider: "gemini" as const, identity, status: "live" as const, ...(poolMember !== undefined ? { poolMember } : {}), windows: live(five, week).windows });

  test("a pinned login that is not a pool member never stands for the pool", () => {
    const body = geminiQuotaBody([row("pinned", 1, 1, false), row("member", 50, 20, true)]);
    const pool = body.accounts.find((a) => a.id === "agent-pool")!;
    expect(pool.windows.map((w) => w.usedPercent)).toEqual([50, 20]);
  });

  test("no member with a figure: no pool account", () => {
    expect(geminiQuotaBody([row("pinned", 1, 1, false)]).accounts.map((a) => a.id)).toEqual(["pinned"]);
    expect(geminiQuotaBody([]).accounts).toEqual([]);
  });

  test("a window without a reset time stays; a bad percent is clamped", () => {
    const body = geminiQuotaBody([{ provider: "gemini", identity: "x", status: "live", windows: [{ label: "five-hour", utilization: 130 }] }]);
    expect(body.accounts[0]!.windows).toEqual([{ id: "five-hour", kind: "session", label: "5-hour", usedPercent: 100 }]);
  });
});

describe("real Gemini bucket shapes", () => {
  test("windows that fetchGeminiUsage reads from Google's buckets reach the T3 quota body", async () => {
    const { parseQuotaSummary } = await import("../../src/gateway/gemini-wire.ts");
    const buckets = parseQuotaSummary({ groups: [{ buckets: [
      { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.6, resetTime: FIVE },
      { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.9, resetTime: WEEK },
    ] }] }, Date.parse(STAMP))!;
    // The same mapping as bucketWindow in gemini-quota.ts: the scope of a Gemini bucket is "Gemini".
    const windows = buckets.map((b) => ({ label: b.window === "5h" ? "five-hour" : "seven-day", utilization: 100 - b.remaining! * 100, resetsAt: b.resetsAt, model: b.scope }));
    expect(windows.every((w) => w.model === "Gemini")).toBe(true);
    const body = geminiQuotaBody([{ provider: "gemini", identity: "SYNTHETIC_FIXTURE-gemini-a", status: "live", windows }]);
    expect(body.accounts[0]!.windows.map((w) => [w.id, Math.round(w.usedPercent)])).toEqual([["five-hour", 40], ["seven-day", 10]]);
  });
});
