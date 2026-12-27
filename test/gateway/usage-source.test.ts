import { codexResetRelieved, poolResetReview, poolUtilisation } from "../../src/gateway/pool-reset.ts";
import { afterEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { pickIdentity } from "../../src/gateway/select.ts";
import { codexResetInventory, createCodexResetSource, fetchCodexResetCredits, fetchGatewayCodexUsage, createUsageSource as createUsageSourceRaw, fetchOpencodeUsage, AUTO_REFRESH_MIN_AGE_MS, MANUAL_REFRESH_MIN_AGE_MS, USAGE_TTL_MS, withOpencodeUsage, withUsageAuthRefresh, zaiTokenUsage } from "../../src/gateway/usage-source.ts";
import { MemoryUsageReadings, type UsageReadings } from "../../src/gateway/usage-readings.ts";
import { fetchGeminiUsage } from "../../src/gateway/gemini-quota.ts";
import { MemoryResetCreditInvalidations } from "../../src/gateway/reset-credit-cache.ts";

/** The source with a silent log by default, so the tests print no `usage-read` lines. A test that reads the log passes its own. */
const createUsageSource = (o: Parameters<typeof createUsageSourceRaw>[0]): ReturnType<typeof createUsageSourceRaw> => createUsageSourceRaw({ log: () => {}, ...o });
import type { GatewayApp } from "../../src/gateway/types.ts";

const live = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: "2026-11-02T00:00:00.000Z" });
const app: GatewayApp = {
  name: "a", owner: "o", namespace: "n", provider: "claude", style: "anthropic",
  target: { kind: "pin", identity: "id1" }, reservePercent: 80, state: "active", createdAt: "2026-11-01T00:00:00.000Z",
};

describe("fresh usage refresh ordering", () => {
  test("a reset reconciliation starts a read after an older fresh read finishes", async () => {
    let release!: () => void;
    let started!: () => void;
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const releaseFirst = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const source = createUsageSource({
      fetchUsage: async (_provider, _identity, opts) => {
        calls++;
        if (calls === 1) {
          started();
          await releaseFirst;
          return { status: "live", windows: [{ label: "~7d", utilization: 100 }], capturedAt: "2026-11-26T10:00:00.000Z" };
        }
        expect(opts?.fresh).toBe(true);
        return { status: "live", windows: [{ label: "~7d", utilization: 0 }], capturedAt: "2026-11-26T10:00:01.000Z" };
      },
    });
    const older = source.refreshNow("codex", "codex-SYNTHETIC_FIXTURE");
    await firstStarted;
    const reconciliation = source.refreshNowAfterInflight("codex", "codex-SYNTHETIC_FIXTURE");
    release();
    await Promise.all([older, reconciliation]);
    expect(calls).toBe(2);
    expect(await source.get("codex", "codex-SYNTHETIC_FIXTURE")).toMatchObject({ windows: [{ utilization: 0 }] });
  });
});

describe("zai token usage", () => {
  test("the web tools window does not count, so pickIdentity does not refuse", async () => {
    const u = zaiTokenUsage({ tool: "zai", status: "ok", windows: [
      { label: "session", category: "session", usedPercent: 10 },
      { label: "week", category: "week", usedPercent: 10 },
      { label: "web tools", category: "other", usedPercent: 100 },
    ] } as never);
    expect(u.maxUtilization).toBe(10);
    const zapp: GatewayApp = { ...app, provider: "zai" };
    expect(await pickIdentity(zapp, { usageFor: async () => u, poolMembers: async () => ["id1"] })).toEqual({ identity: "id1" });
  });
});

describe("Codex reset source", () => {
  test("uses account-scoped upstream headers and parses provider credits without converting them to grants", async () => {
    const calls: Array<{ url: string; auth?: string | null; account?: string | null }> = [];
    const doFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), auth: headers.get("authorization"), account: headers.get("chatgpt-account-id") });
      const index = calls.length;
      return Response.json({
        available_count: index === 1 ? 2 : 0,
        credits: index === 1 ? [{
          id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_002",
          title: "Full reset",
          status: "available",
          expires_at: "2026-12-01T22:27:07.649Z",
        }] : [],
      });
    };
    const first = await fetchCodexResetCredits({ identity: "codex-a", accessToken: "access-SYNTHETIC_FIXTURE_A", accountId: "account-SYNTHETIC_FIXTURE_A" }, doFetch);
    const second = await fetchCodexResetCredits({ identity: "codex-b", accessToken: "access-SYNTHETIC_FIXTURE_B", accountId: "account-SYNTHETIC_FIXTURE_B" }, doFetch);
    expect(calls).toEqual([
      { url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", auth: "Bearer access-SYNTHETIC_FIXTURE_A", account: "account-SYNTHETIC_FIXTURE_A" },
      { url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", auth: "Bearer access-SYNTHETIC_FIXTURE_B", account: "account-SYNTHETIC_FIXTURE_B" },
    ]);
    expect(first).toMatchObject({ availableCount: 2, creditExpiries: [{ id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_002", endsAt: "2026-12-01T22:27:07.649Z" }] });
    expect(first).not.toHaveProperty("grants");
    expect(second).toMatchObject({ availableCount: 0 });
    expect(Date.parse(second!.readAt!)).toBeGreaterThan(0);
  });
  test.each([null, {}, { credits: [] }, { available_count: "0", credits: [] }])("treats invalid inventory %j as unknown", async (body) => {
    const result = await fetchCodexResetCredits({ identity: "codex-a", accessToken: "access-SYNTHETIC_FIXTURE_A" }, async () => Response.json(body));
    expect(result).toBeUndefined();
  });
  test("keeps legacy inventory visible and accepts only Codex reset credits for automatic use", () => {
    const now = Date.parse("2026-11-27T00:00:00.000Z");
    const expires_at = "2026-12-01T00:00:00.000Z";
    const credit = { status: "available", expires_at };
    const inventory = { available_count: 3, credits: [
      { ...credit, id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_LEGACY" },
      { ...credit, id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_OTHER", reset_type: "other" },
      { ...credit, id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_CODEX", reset_type: "codex_rate_limits" },
    ] };
    expect(codexResetInventory(inventory, now)?.creditExpiries).toHaveLength(3);
    expect(codexResetInventory(inventory, now, "automatic")).toMatchObject({
      availableCount: 3,
      creditExpiries: [{ id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_CODEX", endsAt: expires_at }],
    });
  });
  test("caches repeated reads, keeps known zero, and retains a prior result after errors", async () => {
    let now = 1_000;
    let calls = 0;
    let fail = false;
    const source = createCodexResetSource({
      ttlMs: 100,
      now: () => now,
      fetchCredits: async () => {
        calls++;
        if (fail) throw new Error("synthetic upstream error");
        return { availableCount: 0 };
      },
    });
    expect(await source("codex-a")).toEqual({ availableCount: 0 });
    expect(await source("codex-a")).toEqual({ availableCount: 0 });
    expect(calls).toBe(1);
    now += 101;
    fail = true;
    expect(await source("codex-a")).toEqual({ availableCount: 0, stale: true });
    expect(calls).toBe(2);
    expect(await source("codex-a")).toEqual({ availableCount: 0, stale: true });
    expect(calls).toBe(2);
    expect(await source("codex-b")).toBeUndefined();
    expect(calls).toBe(3);
  });

  test("peek answers the cached credits as stale at once, whatever their age, and nothing when none are cached", async () => {
    let now = 1_000;
    const source = createCodexResetSource({ ttlMs: 100, now: () => now, fetchCredits: async () => ({ availableCount: 3, readAt: "2026-11-27T09:00:00.000Z" }) });
    expect(source.peek("codex-a")).toBeUndefined();
    await source("codex-a");
    now += 10_000;
    expect(source.peek("codex-a")).toEqual({ availableCount: 3, readAt: "2026-11-27T09:00:00.000Z", stale: true });
  });

  test("a spend invalidation clears reset counts on every replica", async () => {
    const invalidations = new MemoryResetCreditInvalidations();
    let count = 2;
    let calls = 0;
    const sourceA = createCodexResetSource({ invalidations, fetchCredits: async () => { calls++; return { availableCount: count }; } });
    const sourceB = createCodexResetSource({ invalidations, fetchCredits: async () => { calls++; return { availableCount: count }; } });
    expect(await sourceA("codex-SYNTHETIC_FIXTURE")).toEqual({ availableCount: 2 });
    expect(await sourceB("codex-SYNTHETIC_FIXTURE")).toEqual({ availableCount: 2 });
    count = 1;
    await sourceA.invalidate("codex-SYNTHETIC_FIXTURE");
    expect(await sourceB("codex-SYNTHETIC_FIXTURE")).toEqual({ availableCount: 1 });
    expect(calls).toBe(3);
  });

  test("a read from an old generation cannot complete as the current value", async () => {
    const invalidations = new MemoryResetCreditInvalidations();
    let release!: () => void;
    let started!: () => void;
    const firstFetch = new Promise<void>((r) => (release = r));
    const fetchStarted = new Promise<void>((r) => (started = r));
    let count = 2;
    let calls = 0;
    const source = createCodexResetSource({ invalidations, fetchCredits: async () => {
      calls++;
      if (calls === 1) { started(); await firstFetch; }
      return { availableCount: count };
    } });
    const oldRead = source("codex-SYNTHETIC_FIXTURE");
    await fetchStarted;
    count = 1;
    await source.invalidate("codex-SYNTHETIC_FIXTURE");
    release();
    expect(await oldRead).toEqual({ availableCount: 1 });
    expect(calls).toBe(2);
  });

  test("a failed read after a spend cannot restore a previous credit count", async () => {
    const identity = "codex-SYNTHETIC_FIXTURE";
    const invalidations = new MemoryResetCreditInvalidations();
    let calls = 0;
    const source = createCodexResetSource({ invalidations, ttlMs: 0, fetchCredits: async () => {
      calls++;
      if (calls === 1) return { availableCount: 1 };
      if (calls === 2) await invalidations.invalidate(identity);
      return undefined;
    } });
    expect(await source(identity)).toEqual({ availableCount: 1 });
    expect(await source(identity)).toBeUndefined();
    expect(calls).toBe(3);
  });

  test("a failed initial generation check fetches live before it can cache a value", async () => {
    let checks = 0;
    let calls = 0;
    const invalidations = {
      version: async () => {
        checks++;
        if (checks === 1) throw new Error("synthetic version read failure");
        return "current";
      },
      invalidate: async () => {},
    };
    const source = createCodexResetSource({ invalidations, fetchCredits: async () => ({ availableCount: ++calls === 1 ? 2 : 1 }) });
    expect(await source("codex-SYNTHETIC_FIXTURE")).toEqual({ availableCount: 1 });
    expect(calls).toBe(2);
  });
});

describe("usage source", () => {
  test("reserve rejects once the cache holds usage above the threshold", async () => {
    const src = createUsageSource({ fetchUsage: async () => live(95), ttlMs: 45_000 });
    const deps = { usageFor: src.get, poolMembers: async () => ["id1"] };
    expect(await pickIdentity(app, deps)).toEqual({ identity: "id1" }); // cold miss allows
    await src.idle();
    expect(await pickIdentity(app, deps)).toEqual({ reject: "reserve" });
  });

  test("cold miss returns undefined at once and fills in the background", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const src = createUsageSource({ fetchUsage: async () => (await hold, live(10)) });
    expect(await src.get("claude", "id1")).toBeUndefined();
    release();
    await src.idle();
    expect(await src.get("claude", "id1")).toEqual(live(10));
  });

  test("concurrent misses trigger one fetch", async () => {
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(1)) });
    await Promise.all([src.get("claude", "id1"), src.get("claude", "id1"), src.get("claude", "id1")]);
    await src.idle();
    expect(calls).toBe(1);
  });

  test("stale value is served while a refresh runs, once", async () => {
    let t = 0;
    let calls = 0;
    let value = live(10);
    let gate: Promise<void> = Promise.resolve();
    const src = createUsageSource({ fetchUsage: async () => (calls++, await gate, value), ttlMs: 1000, now: () => t });
    await src.prefill("claude", "id1");
    let open!: () => void;
    gate = new Promise<void>((r) => (open = r));
    expect(await src.get("claude", "id1")).toEqual(live(10));
    t = 2000;
    value = live(60);
    expect(await src.get("claude", "id1")).toEqual(live(10));
    expect(await src.get("claude", "id1")).toEqual(live(10));
    open();
    await src.idle();
    expect(calls).toBe(2);
    expect(await src.get("claude", "id1")).toEqual(live(60));
  });

  test("a Gemini login that moves to Google AI Ultra drops the old route's windows and reads as quota unknown, not stale", async () => {
    let t = 0;
    let ultra = false;
    const unknown = { status: "unavailable" as const, windows: [], quotaUnknown: true as const, error: "SYNTHETIC quota unknown", capturedAt: "2026-12-12T00:00:00.000Z" };
    const src = createUsageSource({ fetchUsage: async () => (ultra ? unknown : { ...live(40), windows: [{ label: "five-hour", utilization: 40 }] } as PoolUsage), ttlMs: 1000, now: () => t });
    await src.prefill("gemini", "sample-ultra");
    expect((await src.get("gemini", "sample-ultra"))?.windows?.length).toBeGreaterThan(0);
    ultra = true;
    t = 2000;
    await src.get("gemini", "sample-ultra");
    await src.idle();
    const after = await src.get("gemini", "sample-ultra");
    expect(after?.quotaUnknown).toBe(true);
    expect(after?.windows).toEqual([]);
    expect(after?.stale).toBeUndefined();
  });

  test("unavailable means no figure, and a failing fetch keeps the old value", async () => {
    let mode: "unavailable" | "throw" = "unavailable";
    let t = 0;
    const src = createUsageSource({
      fetchUsage: async () => {
        if (mode === "throw") throw new Error("x");
        return { status: "unavailable", capturedAt: "x" } as PoolUsage;
      },
      ttlMs: 1000,
      now: () => t,
    });
    await src.prefill("claude", "id1");
    expect(await src.get("claude", "id1")).toBeUndefined();
    mode = "throw";
    t = 5000;
    await src.get("claude", "id1");
    await src.idle();
    expect(await src.get("claude", "id1")).toBeUndefined();
  });
});

test("a reading with no figure (usage API 429 or unavailable) keeps the last figure", async () => {
  let next: PoolUsage = { status: "rate-limited", maxUtilization: 100, windows: [{ label: "seven-day", utilization: 100 }], capturedAt: "a" };
  let t = 0;
  const src = createUsageSource({ fetchUsage: async () => next, ttlMs: 1000, now: () => t });
  await src.prefill("claude", "id1");
  for (const empty of [{ status: "rate-limited", error: "HTTP 429", capturedAt: "b" }, { status: "unavailable", capturedAt: "c" }] as PoolUsage[]) {
    next = empty;
    t += 5000;
    await src.get("claude", "id1");
    await src.idle();
    expect((await src.get("claude", "id1"))?.maxUtilization).toBe(100);
  }
});

// Incident 11 Nov 2026: a pinned T3 app stayed refused ("identity is at its usage reserve") after the owner reset the
// account. Anthropic's usage API kept answering 429, so the gateway kept the pre-reset 95% and refused every model call.
test("a kept figure is shown but never refuses: an account reset upstream gets through", async () => {
  let next: PoolUsage = live(95);
  let t = 0;
  const src = createUsageSource({ fetchUsage: async () => next, ttlMs: 1000, now: () => t });
  const deps = { usageFor: src.get, poolMembers: async () => ["id1"] };
  await src.prefill("claude", "id1");
  expect(await pickIdentity(app, deps)).toEqual({ reject: "reserve" }); // fresh 95%: refused
  next = { status: "rate-limited", error: "HTTP 429", capturedAt: "b" };
  t += 5000;
  await src.get("claude", "id1");
  await src.idle();
  const kept = await src.get("claude", "id1");
  expect(kept?.maxUtilization).toBe(95); // still shown
  expect(kept?.stale).toBe(true);
  expect(await pickIdentity(app, deps)).toEqual({ identity: "id1" }); // but not refused on
  next = live(90);
  t += 5000;
  await src.get("claude", "id1");
  await src.idle();
  expect((await src.get("claude", "id1"))?.stale).toBeUndefined();
  expect(await pickIdentity(app, deps)).toEqual({ reject: "reserve" }); // a fresh figure refuses again
});

// Incident 16 Nov 2026: while the usage endpoint backs off after a 429, the claude reading repeats the last good figures
// (100% for a full account) as "rate-limited". Taken as fresh, it kept a member that had been reset out of band refused
// even after its quota hold ended.
test("a claude reading served during the usage 429 backoff (old figures) is stale; codex at 100% is not", async () => {
  const backoff: PoolUsage = { status: "rate-limited", maxUtilization: 100, windows: [{ label: "seven-day", utilization: 100 }], error: "usage endpoint answered HTTP 429", capturedAt: "b" };
  const src = createUsageSource({ fetchUsage: async () => backoff });
  await src.prefill("claude", "id1");
  expect(await src.get("claude", "id1")).toMatchObject({ maxUtilization: 100, stale: true });
  expect(await pickIdentity(app, { usageFor: src.get, poolMembers: async () => ["id1"] })).toEqual({ identity: "id1" });
  await src.prefill("codex", "id1");
  expect((await src.get("codex", "id1"))?.stale).toBeUndefined(); // codex says "rate-limited" for a live reading at 100%
});

test("a failed fetch also marks the kept figure stale", async () => {
  let fail = false;
  let t = 0;
  const src = createUsageSource({
    fetchUsage: async () => {
      if (fail) throw new Error("x");
      return live(97);
    },
    ttlMs: 1000,
    now: () => t,
  });
  await src.prefill("claude", "id1");
  fail = true;
  t += 5000;
  await src.get("claude", "id1");
  await src.idle();
  expect(await src.get("claude", "id1")).toMatchObject({ maxUtilization: 97, stale: true });
});

test("a pool prefers a fresh member under the reserve, and treats a stale one as unknown", async () => {
  const poolApp: GatewayApp = { ...app, target: { kind: "pool" } };
  const usages: Record<string, PoolUsage> = { a: { ...live(99), stale: true }, b: live(50) };
  const deps = { usageFor: async (_p: string, n: string) => usages[n], poolMembers: async () => ["a", "b"] };
  expect(await pickIdentity(poolApp, deps)).toEqual({ identity: "b" });
  usages.b = live(95);
  expect(await pickIdentity(poolApp, deps)).toEqual({ identity: "a" });
});

describe("reserve uses numbers only", () => {
  const pinned = (usage: PoolUsage | undefined) => pickIdentity(app, { usageFor: async () => usage, poolMembers: async () => [] });
  test("rate-limited without a number is no figure", async () => {
    expect(await pinned({ status: "rate-limited", capturedAt: "x" })).toEqual({ identity: "id1" });
    expect(await pinned({ status: "rate-limited", maxUtilization: 100, capturedAt: "x" })).toEqual({ reject: "reserve" });
  });
  test("codex at 100 percent is still rejected, and a worst window counts when there is no max", async () => {
    const codexApp = { ...app, provider: "codex" as const };
    expect(await pickIdentity(codexApp, { usageFor: async () => ({ status: "rate-limited", maxUtilization: 100, capturedAt: "x" }), poolMembers: async () => [] })).toEqual({ reject: "reserve" });
    expect(await pinned({ status: "live", windows: [{ label: "a", utilization: 10 }, { label: "b", utilization: 90 }], capturedAt: "x" })).toEqual({ reject: "reserve" });
  });
  test("a pool treats a number-less rate-limited member as unknown, not full", async () => {
    const pool: GatewayApp = { ...app, target: { kind: "pool" } };
    const usageFor = async (_p: string, i: string): Promise<PoolUsage> => (i === "a" ? { status: "rate-limited", capturedAt: "x" } : { status: "live", maxUtilization: 95, capturedAt: "x" });
    expect(await pickIdentity(pool, { usageFor: usageFor as never, poolMembers: async () => ["a", "b"] })).toEqual({ identity: "a" });
  });
});

describe("empty pool", () => {
  const pool: GatewayApp = { ...app, target: { kind: "pool" } };
  test("a provider with no identities is its own rejection", async () => {
    expect(await pickIdentity(pool, { usageFor: async () => undefined, poolMembers: async () => [] })).toEqual({ reject: "no-identities" });
  });
  test("a stored member list is ignored: the live pool decides", async () => {
    const legacy = { ...app, target: { kind: "pool", identities: ["ghost"] } } as unknown as GatewayApp;
    expect(await pickIdentity(legacy, { usageFor: async () => undefined, poolMembers: async () => ["a"] })).toEqual({ identity: "a" });
  });
  test("members that are all over the reserve stay no-headroom", async () => {
    const full = async (): Promise<PoolUsage> => ({ status: "live", maxUtilization: 99, capturedAt: "x" });
    expect(await pickIdentity(pool, { usageFor: full as never, poolMembers: async () => ["a"] })).toEqual({ reject: "no-headroom" });
  });
});

describe("pool selection details", () => {
  const pool: GatewayApp = { ...app, target: { kind: "pool" } };
  test("extra usage breaks a tie between equal members", async () => {
    const usageFor = async (_p: string, i: string): Promise<PoolUsage> => ({
      status: "live",
      maxUtilization: 50,
      capturedAt: "x",
      ...(i === "b" ? { extraUsage: { available: true } } : {}),
    }) as PoolUsage;
    expect(await pickIdentity(pool, { usageFor: usageFor as never, poolMembers: async () => ["a", "b"] })).toEqual({ identity: "b" });
  });

  test("a member that joins the pool is picked by an existing pool app", async () => {
    let members = ["old"];
    const full = async (_p: string, i: string): Promise<PoolUsage> => ({ status: "live", maxUtilization: i === "old" ? 100 : 10, capturedAt: "x" });
    const deps = { usageFor: full as never, poolMembers: async () => members };
    expect(await pickIdentity(pool, deps)).toEqual({ reject: "no-headroom" });
    members = ["old", "new"];
    expect(await pickIdentity(pool, deps)).toEqual({ identity: "new" });
  });

  test("a stored member list does not hide a new member", async () => {
    const legacy = { ...app, target: { kind: "pool", identities: ["old"] } } as unknown as GatewayApp;
    const usageFor = async (_p: string, i: string): Promise<PoolUsage> => ({ status: "live", maxUtilization: i === "old" ? 100 : 10, capturedAt: "x" }) as PoolUsage;
    expect(await pickIdentity(legacy, { usageFor: usageFor as never, poolMembers: async () => ["old", "new"] })).toEqual({ identity: "new" });
  });
});

describe("refreshNow (after a quota answer)", () => {
  test("reads the source with `fresh`, once for concurrent calls, after a plain read already in flight", async () => {
    const calls: Array<boolean | undefined> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const src = createUsageSource({
      fetchUsage: async (_p, _i, opts) => {
        calls.push(opts?.fresh);
        if (!opts?.fresh) await gate;
        return live(opts?.fresh ? 77 : 10);
      },
    });
    void src.get("claude", "id1"); // a plain read that may predate the quota answer
    const both = Promise.all([src.refreshNow("claude", "id1"), src.refreshNow("claude", "id1")]);
    release();
    await both;
    expect(calls).toEqual([undefined, true]);
    expect((await src.get("claude", "id1"))?.maxUtilization).toBe(77);
  });
});

describe("opencode Go usage reading", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  const answer = (status: number, body: unknown, seen?: { url?: string; auth?: string }): void => {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (seen) { seen.url = String(url); seen.auth = new Headers(init?.headers).get("authorization") ?? undefined; }
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  };

  test("reads the three windows with the member's key, percent and ISO reset", async () => {
    const seen: { url?: string; auth?: string } = {};
    answer(200, { usage: { rolling: { percent: 51, resetsAt: "2026-11-20T10:23:00.000Z" }, weekly: { percent: 100, status: "rate-limited", resetsAt: "2026-11-23T00:00:00.000Z" }, monthly: { percent: 20, resetsAt: "2026-12-01T00:00:00.000Z" } } }, seen);
    const u = await fetchOpencodeUsage("KEY-1");
    expect(seen.url).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(seen.auth).toBe("Bearer KEY-1");
    expect(u?.status).toBe("rate-limited");
    expect(u?.windows?.map((w) => [w.label, w.utilization, w.resetsAt])).toEqual([
      ["session (5h)", 51, "2026-11-20T10:23:00.000Z"], ["week", 100, "2026-11-23T00:00:00.000Z"], ["month", 20, "2026-12-01T00:00:00.000Z"],
    ]);
  });

  test("a key with no plan (no windows, or untouched windows with no reset) is a distinct no-plan state", async () => {
    answer(200, { usage: {} });
    expect(await fetchOpencodeUsage("K")).toMatchObject({ noPlan: true });
    answer(200, { usage: { rolling: { percent: 0 }, weekly: { percent: 0 }, monthly: { percent: 0 } } });
    expect(await fetchOpencodeUsage("K")).toMatchObject({ noPlan: true });
  });

  test("a failed read gives no figure, and the source keeps the last figure as stale", async () => {
    answer(200, { usage: { weekly: { percent: 100, resetsAt: "2026-11-23T00:00:00.000Z" } } });
    const fetchUsage = withOpencodeUsage({ get: async () => ({ accessToken: "K" }) }, async () => undefined);
    const src = createUsageSource({ fetchUsage, ttlMs: 0 });
    await src.prefill("opencode", "m1");
    answer(500, {});
    await src.prefill("opencode", "m1");
    const kept = await src.get("opencode", "m1");
    expect(kept?.stale).toBe(true);
    expect(kept?.windows?.[0]?.utilization).toBe(100);
  });

  test("withOpencodeUsage sends other providers to the base fetcher", async () => {
    const f = withOpencodeUsage({ get: async () => { throw new Error("no"); } }, async () => live(5));
    expect(await f("claude", "x")).toEqual(live(5));
  });

  test("a no-plan reading is kept by the source", async () => {
    answer(200, { usage: {} });
    const src = createUsageSource({ fetchUsage: withOpencodeUsage({ get: async () => ({ accessToken: "K" }) }, async () => undefined) });
    await src.prefill("opencode", "m2");
    expect((await src.get("opencode", "m2"))?.noPlan).toBe(true);
  });
});

describe("withUsageAuthRefresh", () => {
  const rejected: PoolUsage = { status: "unavailable", error: "usage endpoint answered HTTP 401 for the gateway member store login", capturedAt: "2026-12-14T00:00:00.000Z" };
  const creds = (calls: string[], fail?: Error) => ({
    get: async () => ({ accessToken: "OLD_SYNTHETIC_FIXTURE" }),
    refreshAfter401: async (provider: string, identity: string, stale: string) => {
      calls.push(`${provider}/${identity}/${stale}`);
      if (fail) throw fail;
      return {};
    },
  });

  test("a 401 usage read runs the guarded refresh with the refused token, then reads fresh once", async () => {
    const calls: string[] = [];
    const reads: Array<boolean | undefined> = [];
    const f = withUsageAuthRefresh(creds(calls), async (_p, _i, opts) => {
      reads.push(opts?.fresh);
      return reads.length === 1 ? rejected : live(40);
    }, () => {});
    expect(await f("codex", "personal")).toEqual(live(40));
    expect(calls).toEqual(["codex/personal/OLD_SYNTHETIC_FIXTURE"]);
    expect(reads).toEqual([undefined, true]);
  });

  test("a failed refresh keeps the first answer and reads only once", async () => {
    const calls: string[] = [];
    let reads = 0;
    const lines: string[] = [];
    const err = Object.assign(new Error("dead"), { code: "login-dead" });
    const f = withUsageAuthRefresh(creds(calls, err), async () => { reads++; return rejected; }, (l) => lines.push(l));
    expect(await f("claude", "a")).toEqual(rejected);
    expect(reads).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "usage-auth-refresh", outcome: "failed", code: "login-dead" });
  });

  test("other failures, other providers and good reads never refresh", async () => {
    const calls: string[] = [];
    const other: PoolUsage = { ...rejected, error: "usage endpoint answered HTTP 500" };
    expect(await withUsageAuthRefresh(creds(calls), async () => other, () => {})("codex", "a")).toEqual(other);
    expect(await withUsageAuthRefresh(creds(calls), async () => rejected, () => {})("zai", "a")).toEqual(rejected);
    expect(await withUsageAuthRefresh(creds(calls), async () => live(5), () => {})("codex", "a")).toEqual(live(5));
    expect(calls).toEqual([]);
  });
});

describe("usage source with shared readings", () => {
  const none: PoolUsage = { status: "unavailable", capturedAt: "2026-11-02T00:00:00.000Z" };
  const clock = () => {
    let t = 1_000_000;
    return { now: () => t, advance: (ms: number) => void (t += ms) };
  };
  const mk = (c: ReturnType<typeof clock>) => new MemoryUsageReadings(c.now);
  class ReconnectingStore extends MemoryUsageReadings {
    offline = false;
    afterNextSample?: () => Promise<void>;

    override async load(...args: Parameters<MemoryUsageReadings["load"]>) {
      if (this.offline) throw new Error("synthetic store outage");
      const afterSample = this.afterNextSample;
      this.afterNextSample = undefined;
      const row = await super.load(...args);
      await afterSample?.();
      return row;
    }

    override async observationTime() {
      if (this.offline) throw new Error("synthetic store outage");
      return super.observationTime();
    }
  }

  test("a young shared reading skips upstream", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 10_000);
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(90)), shared, now: c.now });
    await src.prefill("claude", "id1");
    expect(calls).toBe(0);
    expect((await src.get("claude", "id1"))?.maxUtilization).toBe(30);
  });

  test("an old shared reading is not used while upstream answers", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 100_000);
    const src = createUsageSource({ fetchUsage: async () => live(90), shared, now: c.now });
    await src.prefill("claude", "id1");
    expect((await src.get("claude", "id1"))?.maxUtilization).toBe(90);
  });

  test("upstream with no figure and no local value falls back to the stale shared reading", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 100_000);
    const src = createUsageSource({ fetchUsage: async () => none, shared, now: c.now });
    await src.prefill("claude", "id1");
    expect(await src.get("claude", "id1")).toMatchObject({ maxUtilization: 30, stale: true });
  });

  test("an upstream error with no local value also falls back", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 100_000);
    const src = createUsageSource({ fetchUsage: async () => { throw new Error("boom"); }, shared, now: c.now });
    await src.prefill("claude", "id1");
    expect(await src.get("claude", "id1")).toMatchObject({ maxUtilization: 30, stale: true });
  });

  test("the fallback picks the newer of the local and the shared figure", async () => {
    const c = clock();
    const shared = mk(c);
    let n = 0;
    const src = createUsageSource({ fetchUsage: async () => (n++ === 0 ? { ...live(10), capturedAt: "2026-11-02T00:00:00.000Z" } : none), shared, now: c.now });
    await src.prefill("claude", "id1");
    c.advance(100_000);
    await shared.save("claude", "id1", { ...live(70), capturedAt: "2026-11-03T00:00:00.000Z" }, 60_000);
    await src.prefill("claude", "id1");
    expect(await src.get("claude", "id1")).toMatchObject({ maxUtilization: 70, stale: true });
  });

  test("a good upstream read is saved, an empty one is not", async () => {
    const c = clock();
    const shared = mk(c);
    const src = createUsageSource({ fetchUsage: async (_p, i) => (i === "a" ? live(55) : none), shared, now: c.now });
    await src.prefill("claude", "a");
    await src.prefill("claude", "b");
    expect((await shared.load("claude", "a"))?.reading.maxUtilization).toBe(55);
    expect((await shared.load("claude", "b"))?.reading.maxUtilization).toBeUndefined();
  });

  test("a claude rate-limited read with a figure is not saved, a codex one is", async () => {
    const c = clock();
    const shared = mk(c);
    const limited: PoolUsage = { ...live(100), status: "rate-limited" };
    const src = createUsageSource({ fetchUsage: async () => limited, shared, now: c.now });
    await src.prefill("claude", "id1");
    await src.prefill("codex", "id1");
    expect((await shared.load("claude", "id1"))?.reading.maxUtilization).toBeUndefined();
    expect((await shared.load("codex", "id1"))?.reading.maxUtilization).toBe(100);
  });

  test("a last-good read is saved with its own age, clamped to the ttl", async () => {
    const c = clock();
    const shared = mk(c);
    const old: PoolUsage = { ...live(40), capturedAt: new Date(c.now() - 20_000).toISOString() };
    const src = createUsageSource({ fetchUsage: async () => old, shared, now: c.now });
    await src.prefill("claude", "id1");
    expect((await shared.load("claude", "id1"))?.ageMs).toBe(20_000);
  });

  test("a cold Gemini refusal stays unavailable on the other replica", async () => {
    const c = clock();
    const shared = mk(c);
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const failed: PoolUsage = { status: "unavailable", windows: [], error, capturedAt: new Date(c.now()).toISOString() };
    const a = createUsageSource({ fetchUsage: async () => failed, shared, now: c.now });
    let calls = 0;
    const b = createUsageSource({ fetchUsage: async () => { calls++; return undefined; }, shared, now: c.now });

    await a.prefill("gemini", "g1");
    await b.prefill("gemini", "g1");
    expect(await a.get("gemini", "g1")).toEqual(failed);
    expect(await b.get("gemini", "g1")).toEqual(failed);
    expect(b.lastFailure("gemini", "g1")).toEqual({ error, at: failed.capturedAt });
    expect(calls).toBe(0);
  });

  test("a delayed Gemini refusal write cannot replace a newer recovery", async () => {
    const c = clock();
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    let queued!: () => void;
    let release!: () => void;
    const refusalQueued = new Promise<void>((resolve) => { queued = resolve; });
    const releaseRefusal = new Promise<void>((resolve) => { release = resolve; });
    class DelayedStore extends MemoryUsageReadings {
      override async save(...args: Parameters<MemoryUsageReadings["save"]>): Promise<void> {
        if (args[2].error === error) {
          queued();
          await releaseRefusal;
        }
        await super.save(...args);
      }
    }
    const shared = new DelayedStore(c.now);
    const reading = (utilization: number): PoolUsage => ({
      status: "live", capturedAt: new Date(c.now()).toISOString(), windows: [{ label: "five-hour", utilization, model: "Gemini" }],
    });
    let next = reading(93.125);
    const a = createUsageSource({ fetchUsage: async () => next, shared, now: c.now });
    const b = createUsageSource({ fetchUsage: async () => reading(74.625), shared, now: c.now });

    await a.prefill("gemini", "g1");
    c.advance(16_000);
    next = { status: "unavailable", windows: [], error, capturedAt: new Date(c.now()).toISOString() };
    const pending = a.refreshNow("gemini", "g1");
    await refusalQueued;
    c.advance(1_000);
    try {
      await b.refreshNow("gemini", "g1");
    } finally {
      release();
    }
    await pending;
    const recovered = reading(74.625);
    expect((await shared.load("gemini", "g1"))?.reading).toEqual(recovered);
    expect(await a.get("gemini", "g1")).toEqual(recovered);
    expect(a.lastFailure("gemini", "g1")).toBeUndefined();
  });

  test("a Gemini refusal keeps the latest shared success when replica capture clocks disagree", async () => {
    const c = clock();
    const shared = mk(c);
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const fastClock = () => c.now() + 120_000;
    const reading = (now: () => number, utilization: number): PoolUsage => ({
      status: "live", capturedAt: new Date(now()).toISOString(), windows: [{ label: "five-hour", utilization }],
    });
    let next = reading(fastClock, 90.987);
    const a = createUsageSource({ fetchUsage: async () => next, shared, now: fastClock });
    const b = createUsageSource({ fetchUsage: async () => reading(c.now, 20.123), shared, now: c.now });
    await a.prefill("gemini", "g1");
    c.advance(10_000);
    await b.refreshNow("gemini", "g1");
    const latestGood = await b.get("gemini", "g1");
    expect(latestGood!.capturedAt < next.capturedAt).toBe(true);
    c.advance(6_000);
    next = { status: "unavailable", error, capturedAt: new Date(fastClock()).toISOString() };
    await a.refreshNow("gemini", "g1");
    const expected = { ...latestGood!, stale: true, error };
    expect(await a.get("gemini", "g1")).toEqual(expected);
    expect(await b.get("gemini", "g1")).toEqual(expected);
    expect(await shared.load("gemini", "g1")).toMatchObject({ reading: expected, observedAtMs: c.now() });
  });

  test("a Gemini refusal repairs a future row even if the clock catches it before the write", async () => {
    const c = clock();
    const shared = mk(c);
    const future = c.now();
    const readStartedAt = future - 1000;
    await shared.save("gemini", "g1", {
      status: "live", capturedAt: new Date(future).toISOString(), windows: [{ label: "five-hour", utilization: 5 }],
    }, 0, future);
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const failed: PoolUsage = { status: "unavailable", windows: [], error, capturedAt: new Date(readStartedAt).toISOString() };
    const a = createUsageSource({ fetchUsage: async () => { c.advance(1100); return failed; }, shared, now: c.now });
    let calls = 0;
    const b = createUsageSource({ fetchUsage: async () => { calls++; return undefined; }, shared, now: c.now });
    await b.prefill("gemini", "g1");
    expect(await b.get("gemini", "g1")).toMatchObject({ status: "live", windows: [{ utilization: 5 }] });
    c.advance(-1000);
    await a.refreshNow("gemini", "g1");
    expect(await shared.load("gemini", "g1")).toMatchObject({ reading: failed, observedAtMs: readStartedAt });
    expect(await a.get("gemini", "g1")).toEqual(failed);
    expect(await b.get("gemini", "g1")).toEqual(failed);
    expect(calls).toBe(0);
  });

  test("a Gemini success wins a tied refusal on both replicas", async () => {
    const c = clock();
    const shared = mk(c);
    const capturedAt = new Date(c.now()).toISOString();
    const failure: PoolUsage = { status: "unavailable", error: "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)", windows: [], capturedAt };
    const success: PoolUsage = { status: "live", windows: [{ label: "five-hour", utilization: 20 }], capturedAt };
    const a = createUsageSource({ fetchUsage: async () => failure, shared, now: c.now });
    const b = createUsageSource({ fetchUsage: async () => success, shared, now: c.now });
    await a.refreshNow("gemini", "g1");
    expect(await a.get("gemini", "g1")).toEqual(failure);
    await b.refreshNow("gemini", "g1");
    expect(await a.get("gemini", "g1")).toEqual(success);
    await a.refreshNow("gemini", "g1");
    expect(await b.get("gemini", "g1")).toEqual(success);
    expect(a.lastFailure("gemini", "g1")).toBeUndefined();
  });

  test("consecutive Gemini shared refusals preserve local windows from a host clock 120 seconds fast", async () => {
    const c = clock();
    const shared = new ReconnectingStore(c.now);
    shared.offline = true;
    const fastClock = () => c.now() + 120_000;
    const lastGood: PoolUsage = {
      status: "rate-limited", capturedAt: new Date(fastClock()).toISOString(),
      windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }],
    };
    let error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const a = createUsageSource({ fetchUsage: async () => lastGood, shared, now: fastClock });
    const b = createUsageSource({
      fetchUsage: async () => ({ status: "unavailable", windows: [], error, capturedAt: new Date(c.now()).toISOString() }),
      shared, now: c.now,
    });
    const pinned: GatewayApp = { ...app, provider: "gemini", style: "gemini", target: { kind: "pin", identity: "g1" } };
    const pick = () => pickIdentity(pinned, { usageFor: a.get, poolMembers: async () => ["g1"] }, undefined, "gemini-example");
    await a.refreshNow("gemini", "g1");
    expect(await pick()).toEqual({ reject: "reserve" });
    expect(await a.get("gemini", "g1")).toEqual(lastGood);

    shared.offline = false;
    c.advance(16_000);
    await b.refreshNow("gemini", "g1");
    expect(await b.get("gemini", "g1")).toMatchObject({ status: "unavailable", windows: [], error });
    expect(await a.get("gemini", "g1")).toEqual({ ...lastGood, stale: true, error });
    expect(a.lastFailure("gemini", "g1")).toEqual({ error, at: new Date(c.now()).toISOString() });
    expect(await pick()).toEqual({ identity: "g1" });

    c.advance(16_000);
    error = "retrieveUserQuotaSummary answered HTTP 503";
    await b.refreshNow("gemini", "g1");
    expect(await b.get("gemini", "g1")).toMatchObject({ status: "unavailable", windows: [], error });
    expect(await a.get("gemini", "g1")).toEqual({ ...lastGood, stale: true, error });
    expect(a.lastFailure("gemini", "g1")).toEqual({ error, at: new Date(c.now()).toISOString() });
    expect(await pick()).toEqual({ identity: "g1" });
  });

  test("an unchanged Gemini shared success cannot clear a newer local refusal on reconnect", async () => {
    const c = clock();
    const shared = new ReconnectingStore(c.now);
    const full: PoolUsage = {
      status: "rate-limited", capturedAt: new Date(c.now()).toISOString(),
      windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }],
    };
    await shared.save("gemini", "g1", full, 0, c.now());
    const fastClock = () => c.now() + 120_000;
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const source = createUsageSource({
      fetchUsage: async () => ({ status: "unavailable", windows: [], error, capturedAt: new Date(fastClock()).toISOString() }),
      shared, now: fastClock,
    });
    const pinned: GatewayApp = { ...app, provider: "gemini", style: "gemini", target: { kind: "pin", identity: "g1" } };
    const pick = () => pickIdentity(pinned, { usageFor: source.get, poolMembers: async () => ["g1"] }, undefined, "gemini-example");
    await source.prefill("gemini", "g1");
    expect(await pick()).toEqual({ reject: "reserve" });

    c.advance(10_000);
    shared.offline = true;
    await source.refreshNow("gemini", "g1");
    const localFailure = { error, at: new Date(fastClock()).toISOString() };
    expect(source.lastFailure("gemini", "g1")).toEqual(localFailure);

    c.advance(1000);
    shared.offline = false;
    expect(await source.get("gemini", "g1")).toEqual({ ...full, stale: true, error });
    expect(source.lastFailure("gemini", "g1")).toEqual(localFailure);
    expect(await pick()).toEqual({ identity: "g1" });

    c.advance(1000);
    const recovered = { ...full, capturedAt: new Date(c.now()).toISOString() };
    await shared.save("gemini", "g1", recovered, 0, c.now());
    expect(await source.get("gemini", "g1")).toEqual(recovered);
    expect(source.lastFailure("gemini", "g1")).toBeUndefined();
    expect(await pick()).toEqual({ reject: "reserve" });
  });

  test.each(["in order", "out of order"])("older shared Gemini refusal and success preserve a local refusal when delivered %s", async (order) => {
    const c = clock();
    const start = c.now();
    const shared = new ReconnectingStore(c.now);
    const fastClock = () => c.now() + 120_000;
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const refusal = (): PoolUsage => ({ status: "unavailable", error, windows: [], capturedAt: new Date(fastClock()).toISOString() });
    const full = (): PoolUsage => ({
      status: "rate-limited", capturedAt: new Date(start + 7000).toISOString(),
      windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }],
    });
    const source = createUsageSource({ fetchUsage: async () => refusal(), shared, now: fastClock });
    const pinned: GatewayApp = { ...app, provider: "gemini", style: "gemini", target: { kind: "pin", identity: "g1" } };
    const pick = () => pickIdentity(pinned, { usageFor: source.get, poolMembers: async () => ["g1"] }, undefined, "gemini-example");
    c.advance(10_000);
    shared.offline = true;
    await source.refreshNow("gemini", "g1");
    const local = refusal();
    c.advance(1000);
    shared.offline = false;
    await shared.save("gemini", "g1", { ...local, error: "retrieveUserQuotaSummary answered HTTP 503" }, 0, start + 5000);

    if (order === "out of order") {
      const sampled = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      shared.afterNextSample = async () => { sampled.resolve(); await release.promise; };
      const delayed = source.get("gemini", "g1");
      await sampled.promise;
      try {
        await shared.save("gemini", "g1", full(), 0, start + 7000);
        expect(await source.get("gemini", "g1")).toEqual(local);
      } finally {
        release.resolve();
        await delayed;
      }
    } else {
      expect(await source.get("gemini", "g1")).toEqual(local);
      await shared.save("gemini", "g1", full(), 0, start + 7000);
    }
    expect(source.lastFailure("gemini", "g1")).toEqual({ error, at: local.capturedAt });
    expect(await pick()).toEqual({ identity: "g1" });

    const recovered = { ...full(), capturedAt: new Date(c.now()).toISOString() };
    await shared.save("gemini", "g1", recovered, 0, c.now());
    expect(await source.get("gemini", "g1")).toEqual(recovered);
    expect(source.lastFailure("gemini", "g1")).toBeUndefined();
    expect(await pick()).toEqual({ reject: "reserve" });
  });

  test.each([[0, 150], [75, 75], [150, 0]])("Gemini reconnect orders observations with %dms before and %dms after the store sample", async (before, after) => {
    const c = clock();
    const start = c.now();
    let beforeSample = 0;
    class DelayedStore extends ReconnectingStore {
      override async load(...args: Parameters<MemoryUsageReadings["load"]>) {
        const delay = beforeSample;
        beforeSample = 0;
        c.advance(delay);
        return super.load(...args);
      }
    }
    const shared = new DelayedStore(c.now);
    const fastClock = () => c.now() + 120_000;
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    const createFull = (at: number): PoolUsage => ({
      status: "rate-limited", capturedAt: new Date(at).toISOString(),
      windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }],
    });
    const source = createUsageSource({
      fetchUsage: async () => ({ status: "unavailable", error, windows: [], capturedAt: new Date(fastClock()).toISOString() }),
      shared, now: fastClock,
    });
    c.advance(9900);
    const old = createFull(c.now());
    await shared.save("gemini", "g1", old, 0, c.now());
    await source.prefill("gemini", "g1");
    c.advance(100);
    shared.offline = true;
    await source.refreshNow("gemini", "g1");
    const localFailure = { error, at: new Date(fastClock()).toISOString() };

    c.advance(1000);
    shared.offline = false;
    const delayed = () => {
      beforeSample = before;
      shared.afterNextSample = async () => { c.advance(after); };
      return source.get("gemini", "g1");
    };
    expect(await delayed()).toEqual({ ...old, stale: true, error });
    expect(source.lastFailure("gemini", "g1")).toEqual(localFailure);

    const newerAt = start + 10_050;
    const newer = createFull(newerAt);
    await shared.save("gemini", "g1", newer, 0, newerAt);
    // A later sample with less delay resolves any overlap in the ordering bound.
    expect(await delayed()).toEqual(before > 50 ? { ...old, stale: true, error } : newer);
    expect(await source.get("gemini", "g1")).toEqual(newer);
    expect(source.lastFailure("gemini", "g1")).toBeUndefined();
  });

  for (const skew of [-120_000, 120_000]) {
    test.each([
      ["success", "success"], ["success", "refusal"], ["refusal", "success"], ["refusal", "refusal"],
    ] as const)(`Gemini reconnect orders local %s and shared %s with clock skew ${skew}ms`, async (localOutcome, sharedOutcome) => {
      const c = clock();
      const shared = new ReconnectingStore(c.now);
      const localClock = () => c.now() + skew;
      const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
      const success = (utilization: number, time: number): PoolUsage => ({
        status: utilization === 100 ? "rate-limited" : "live", capturedAt: new Date(time).toISOString(),
        windows: [{ label: "five-hour", utilization, model: "Gemini" }],
      });
      const refusal = (time: number, reason: string): PoolUsage =>
        ({ status: "unavailable", windows: [], capturedAt: new Date(time).toISOString(), error: reason });
      const remoteReading = (reason: string) =>
        sharedOutcome === "success" ? success(100, c.now()) : refusal(c.now(), reason);
      let upstream: PoolUsage;
      const source = createUsageSource({ fetchUsage: async () => upstream, shared, now: localClock });
      const pinned: GatewayApp = {
        ...app, provider: "gemini", style: "gemini", target: { kind: "pin", identity: "g1" }, reservePercent: 80,
      };
      const pick = () => pickIdentity(pinned, { usageFor: source.get, poolMembers: async () => ["g1"] }, undefined, "gemini-example");
      c.advance(5000);
      const old = remoteReading("retrieveUserQuotaSummary answered HTTP 503");
      await shared.save("gemini", "g1", old, 0, c.now());
      await source.prefill("gemini", "g1");
      expect(await source.get("gemini", "g1")).toEqual(old);

      c.advance(5000);
      shared.offline = true;
      upstream = refusal(localClock(), error);
      await source.refreshNow("gemini", "g1");
      expect(source.lastFailure("gemini", "g1")).toEqual({ error, at: upstream.capturedAt });
      c.advance(2000);
      if (localOutcome === "success") {
        upstream = success(10, localClock());
        await source.refreshNow("gemini", "g1");
        expect(await source.get("gemini", "g1")).toEqual(upstream);
        expect(source.lastFailure("gemini", "g1")).toBeUndefined();
      }
      const local = await source.get("gemini", "g1");
      const failure = source.lastFailure("gemini", "g1");
      expect(await pick()).toEqual({ identity: "g1" });

      c.advance(1000);
      shared.offline = false;
      expect(await source.get("gemini", "g1")).toEqual(local);
      expect(source.lastFailure("gemini", "g1")).toEqual(failure);
      expect(await pick()).toEqual({ identity: "g1" });

      c.advance(1000);
      const laterError = "retrieveUserQuotaSummary answered HTTP 429";
      const later = remoteReading(laterError);
      await shared.save("gemini", "g1", later, 0, c.now());
      const current = sharedOutcome === "refusal" && localOutcome === "success"
        ? { ...local!, stale: true, error: laterError }
        : later;
      expect(await source.get("gemini", "g1")).toEqual(current);
      expect(source.lastFailure("gemini", "g1")).toEqual(sharedOutcome === "refusal"
        ? { error: laterError, at: new Date(c.now()).toISOString() }
        : undefined);
      expect(await pick()).toEqual(sharedOutcome === "success" ? { reject: "reserve" } : { identity: "g1" });
    });
  }

  test("a Gemini local success wins when the store reconnects during the quota request", async () => {
    const c = clock();
    const shared = new ReconnectingStore(c.now);
    const full: PoolUsage = { status: "rate-limited", windows: [{ label: "five-hour", utilization: 100 }], capturedAt: new Date(c.now()).toISOString() };
    await shared.save("gemini", "g1", full, 0, c.now());
    c.advance(12_000);
    shared.offline = true;
    const recovered: PoolUsage = { status: "live", windows: [{ label: "five-hour", utilization: 10 }], capturedAt: new Date(c.now()).toISOString() };
    const source = createUsageSource({
      fetchUsage: async () => { shared.offline = false; return recovered; },
      shared, now: c.now,
    });
    await source.refreshNow("gemini", "g1");
    expect(await source.get("gemini", "g1")).toEqual(recovered);
  });

  test("a warm and cold Gemini replica both mark 100% stale at 46 seconds with refresh jitter", async () => {
    const c = clock();
    const shared = mk(c);
    const reading: PoolUsage = {
      status: "rate-limited", capturedAt: new Date(c.now()).toISOString(),
      windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }],
    };
    await shared.save("gemini", "g1", reading, 0, c.now());
    const source = () => createUsageSource({
      fetchUsage: async () => undefined, shared, now: c.now, ttlMs: 45_000, random: () => 0.75, claimWaitMs: 0,
    });
    const warm = source();
    const cold = source();
    await warm.prefill("gemini", "g1");
    expect(await warm.get("gemini", "g1")).toEqual(reading);
    c.advance(46_000);
    const views = await Promise.all([warm.get("gemini", "g1"), cold.get("gemini", "g1")]);
    expect(views).toEqual([{ ...reading, stale: true }, { ...reading, stale: true }]);
    await Promise.all([warm.idle(), cold.idle()]);
  });

  test("shared store errors never fail a read and are logged once", async () => {
    const broken: UsageReadings = {
      load: async () => { throw new Error("db down"); },
      loadAll: async () => { throw new Error("db down"); },
      save: async () => { throw new Error("db down"); },
      claim: async () => { throw new Error("db down"); },
      release: async () => { throw new Error("db down"); },
    };
    const logs: string[] = [];
    let errors = 0;
    const src = createUsageSource({ fetchUsage: async () => live(10), shared: broken, log: (l) => void logs.push(l), onSharedError: () => void errors++ });
    await src.prefill("claude", "id1");
    await src.refreshNow("claude", "id1");
    expect((await src.get("claude", "id1"))?.maxUtilization).toBe(10);
    expect(logs.length).toBe(1);
    expect(errors).toBeGreaterThan(1);
  });

  test("a shared load that never resolves does not stop the upstream read", async () => {
    const hung: UsageReadings = {
      load: () => new Promise(() => {}),
      loadAll: () => new Promise(() => {}),
      save: () => new Promise(() => {}),
      claim: () => new Promise(() => {}),
      release: () => new Promise(() => {}),
    };
    const c = clock();
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(10)), shared: hung, sharedTimeoutMs: 20, now: c.now, log: () => {} });
    await src.prefill("claude", "id1");
    expect(calls).toBe(1);
    expect((await src.get("claude", "id1"))?.stale).toBeUndefined();
    c.advance(50_000);
    await src.get("claude", "id1");
    await src.idle();
    expect(calls).toBe(2);
  });

  test("a fresh read goes upstream even when the shared reading is young, and saves", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 1_000);
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(100)), shared, now: c.now });
    c.advance(1);
    await src.refreshNow("claude", "id1");
    expect(calls).toBe(1);
    expect((await shared.load("claude", "id1"))?.reading.maxUtilization).toBe(100);
  });

  test("six replicas past the ttl poll upstream about once", async () => {
    const c = clock();
    const shared = mk(c);
    let calls = 0;
    const fetchUsage = async () => (calls++, await Bun.sleep(200), live(60));
    const srcs = Array.from({ length: 6 }, () => createUsageSource({ fetchUsage, shared, now: c.now }));
    await Promise.all(srcs.map((x) => x.prefill("claude", "id1")));
    expect(calls).toBeLessThanOrEqual(2);
    for (const x of srcs) expect((await x.get("claude", "id1"))?.maxUtilization).toBe(60);
  });

  test("an entry taken from the shared row gets per-replica jitter on its expiry", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(30), 0);
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(90)), shared, now: c.now, random: () => 1 });
    await src.prefill("claude", "id1");
    c.advance(50_000); // past the ttl (45 s) but inside ttl plus jitter (60 s)
    await src.get("claude", "id1");
    await src.idle();
    expect(calls).toBe(0);
    c.advance(15_000);
    await src.get("claude", "id1");
    await src.idle();
    expect(calls).toBe(1);
  });

  test("a stored row dated in the future is overwritten by a later save and is not served as live", async () => {
    const c = clock();
    const shared = mk(c);
    await shared.save("claude", "id1", live(1), -60_000); // dated one minute ahead
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => (calls++, live(77)), shared, now: c.now });
    await src.prefill("claude", "id1");
    expect(calls).toBe(1);
    expect((await shared.load("claude", "id1"))?.reading.maxUtilization).toBe(77);
  });

  test("seed fills the cache without overwriting, and marks old readings stale", async () => {
    const c = clock();
    const src = createUsageSource({ fetchUsage: async () => none, now: c.now, random: () => 0 });
    src.seed([
      { provider: "claude", identity: "old", reading: live(20), ageMs: 100_000 },
      { provider: "claude", identity: "new", reading: live(21), ageMs: 1_000 },
    ]);
    expect(await src.get("claude", "old")).toMatchObject({ maxUtilization: 20, stale: true });
    expect((await src.get("claude", "new"))?.stale).toBeUndefined();
  });

  test("the metrics hook counts upstream and shared reads", async () => {
    const c = clock();
    const shared = mk(c);
    const reads: string[] = [];
    const src = createUsageSource({ fetchUsage: async () => live(1), shared, now: c.now, onRead: (p, s) => void reads.push(`${p}/${s}`) });
    await src.prefill("claude", "id1");
    expect(reads).toEqual(["claude/upstream"]);
    await shared.save("claude", "id3", live(3), 0);
    await src.prefill("claude", "id3");
    expect(reads.at(-1)).toBe("claude/shared");
  });

  test("a newer shared Claude reading supersedes another replica's cached pre-reset reading inside ttl", async () => {
    const c = clock();
    const shared = mk(c);
    const preReset: PoolUsage = {
      status: "live", maxUtilization: 100, windows: [{ label: "seven-day", utilization: 100 }],
      capturedAt: new Date(c.now()).toISOString(),
    };
    let current = preReset;
    const replicaA = createUsageSource({ fetchUsage: async () => current, shared, now: c.now, ttlMs: 45_000, random: () => 0 });
    const replicaB = createUsageSource({ fetchUsage: async () => current, shared, now: c.now, ttlMs: 45_000, random: () => 0 });

    await replicaA.prefill("claude", "acct");
    await replicaB.prefill("claude", "acct");
    expect((await replicaA.get("claude", "acct"))?.maxUtilization).toBe(100);
    expect((await replicaB.get("claude", "acct"))?.maxUtilization).toBe(100);

    c.advance(5_000);
    const postReset: PoolUsage = {
      status: "live", maxUtilization: 0, windows: [{ label: "seven-day", utilization: 0 }],
      capturedAt: new Date(c.now()).toISOString(),
    };
    current = postReset;
    await replicaA.refreshNow("claude", "acct");

    // Well inside ttl, replicaB must see the newer shared post-reset reading instead of flip-flopping to 100%.
    expect(await replicaB.get("claude", "acct")).toEqual(postReset);
    expect(await replicaB.get("claude", "acct")).toEqual(postReset);

    // An older shared row must not overwrite a newer local publication.
    c.advance(1_000);
    const published: PoolUsage = {
      status: "live", maxUtilization: 5, windows: [{ label: "seven-day", utilization: 5 }],
      capturedAt: new Date(c.now()).toISOString(),
    };
    await replicaB.publish("claude", "acct", published);
    await shared.save("claude", "acct", postReset, 1_000);
    expect(await replicaB.get("claude", "acct")).toEqual(published);
  });

  test("adopting a newer shared non-Gemini reading in get clears lastFailure", async () => {
    const c = clock();
    const shared = mk(c);
    const replicaA = createUsageSource({
      fetchUsage: async () => ({ status: "live", maxUtilization: 0, capturedAt: new Date(c.now()).toISOString() }),
      shared, now: c.now, ttlMs: 45_000, random: () => 0,
    });
    const replicaB = createUsageSource({
      fetchUsage: async () => ({ status: "unavailable", error: "usage endpoint answered HTTP 500", capturedAt: new Date(c.now()).toISOString() }),
      shared, now: c.now, ttlMs: 45_000, random: () => 0,
    });

    await replicaB.prefill("claude", "acct");
    expect(replicaB.lastFailure("claude", "acct")?.error).toContain("HTTP 500");

    c.advance(5_000);
    await replicaA.refreshNow("claude", "acct");
    expect((await replicaB.get("claude", "acct"))?.maxUtilization).toBe(0);
    expect(replicaB.lastFailure("claude", "acct")).toBeUndefined();
  });
});

describe("usage read outcome log", () => {
  test("a member's failing upstream read is logged once when it starts and once when it recovers", async () => {
    const answers: PoolUsage[] = [
      live(10),
      { status: "rate-limited", maxUtilization: 10, error: "usage endpoint answered HTTP 429", capturedAt: "2026-11-02T00:00:00.000Z" },
      { status: "rate-limited", maxUtilization: 10, error: "usage endpoint answered HTTP 429", capturedAt: "2026-11-02T00:00:00.000Z" },
      live(20),
    ];
    let t = 0;
    const logs: string[] = [];
    const src = createUsageSource({ fetchUsage: async () => answers.shift(), ttlMs: 10, now: () => t, log: (l) => void logs.push(l) });
    for (let i = 0; i < 4; i++) {
      await src.get("claude", "id1");
      await src.idle();
      t += 20;
    }
    expect(logs.map((l) => JSON.parse(l))).toEqual([
      { event: "usage-read", provider: "claude", identity: "id1", outcome: "failed", error: "usage endpoint answered HTTP 429" },
      { event: "usage-read", provider: "claude", identity: "id1", outcome: "recovered" },
    ]);
  });
});

describe("usage read log", () => {
  const events = (logs: string[]): Array<{ event: string; provider: string; identity: string; outcome: string; error?: string }> => logs.map((l) => JSON.parse(l));
  const none = { status: "unavailable", capturedAt: "x" } as PoolUsage;

  test("a provider with no usage reader (grok) logs nothing and gives no figure", async () => {
    const logs: string[] = [];
    const src = createUsageSource({ fetchUsage: async () => undefined, log: (l) => void logs.push(l) });
    await src.prefill("grok", "id1");
    expect(await src.get("grok", "id1")).toBeUndefined();
    await src.idle();
    expect(logs).toEqual([]);
  });

  test("a provider with a reader logs a failure once and the recovery once, with the error text in the log only", async () => {
    const logs: string[] = [];
    let next: PoolUsage = { ...none, error: "HTTP 500" };
    let t = 0;
    const src = createUsageSource({ fetchUsage: async () => next, ttlMs: 1000, now: () => t, log: (l) => void logs.push(l) });
    await src.prefill("claude", "id1");
    t += 5000;
    next = { ...none, error: "HTTP 502" }; // another error text: still failed, no second line
    await src.prefill("claude", "id1");
    t += 5000;
    next = live(10);
    await src.prefill("claude", "id1");
    expect(events(logs)).toEqual([{ event: "usage-read", provider: "claude", identity: "id1", outcome: "failed", error: "HTTP 500" }, { event: "usage-read", provider: "claude", identity: "id1", outcome: "recovered" }]);
  });

  test("two replicas share stale Gemini windows and the refusal, then see recovery", async () => {
    const link = "https://accounts.google.com/signin/continue?plt=SYNTHETIC_FIXTURE-plt";
    const accountId = "acct-16";
    const verification = "Verify your account to continue.";
    const error = "Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)";
    let now = Date.parse("2026-11-30T08:00:00Z");
    const clock = () => now;
    let calls = 0;
    const fake = (async () => {
      calls++;
      if (calls === 2) return Response.json({
        error: {
          code: 403, status: "PERMISSION_DENIED", message: verification,
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", metadata: { validation_url: link, accountId, hint: verification } }],
        },
      }, { status: 403 });
      return Response.json({ buckets: [
        { bucketId: "gemini-5h", remainingFraction: calls === 1 ? 0.09013 : 0.19013, resetTime: "2026-11-30T12:00:00Z" },
        { bucketId: "gemini-weekly", remainingFraction: 0.99763, resetTime: "2026-12-03T00:00:00Z" },
      ] });
    }) as unknown as typeof fetch;
    const cred = { identity: "g1", accessToken: "tok-SYNTHETIC_FIXTURE", projectId: "SYNTHETIC_FIXTURE-proj" };
    const shared = new MemoryUsageReadings(clock);
    const logs = [[], []] as [string[], string[]];
    const sourceWithLog = (lines: string[]) => createUsageSource({
      fetchUsage: () => fetchGeminiUsage(cred, fake, clock), shared, now: clock, log: (line) => void lines.push(line),
    });
    const a = sourceWithLog(logs[0]);
    const b = sourceWithLog(logs[1]);
    const pinned: GatewayApp = { ...app, provider: "gemini", style: "gemini", target: { kind: "pin", identity: "g1" } };
    const pick = () => pickIdentity(pinned, { usageFor: b.get, poolMembers: async () => ["g1"], now: () => new Date(now) }, undefined, "gemini-example");

    await a.prefill("gemini", "g1");
    await b.prefill("gemini", "g1");
    expect(calls).toBe(1);
    const good = await a.get("gemini", "g1");
    expect(good?.status).toBe("live");
    expect(good?.windows?.[0]?.utilization).toBeCloseTo(90.987, 9);
    expect(good?.windows?.[1]?.utilization).toBeCloseTo(0.237, 9);
    expect(await pick()).toEqual({ reject: "reserve" });

    now += 16_000;
    expect(await a.refreshManual("gemini", "g1")).toBe(true);
    const failureAt = new Date(now).toISOString();
    for (const source of [a, b]) {
      expect(await source.get("gemini", "g1")).toEqual({ ...good!, stale: true, error });
      expect(source.lastFailure("gemini", "g1")).toEqual({ error, at: failureAt });
    }
    expect(await pick()).toEqual({ identity: "g1" });
    expect(calls).toBe(2);
    for (const lines of logs) {
      expect(events(lines)).toEqual([{ event: "usage-read", provider: "gemini", identity: "g1", outcome: "failed", error }]);
      for (const bad of [link, accountId, verification]) expect(lines[0]).not.toContain(bad);
    }

    now += 16_000;
    await b.refreshNow("gemini", "g1");
    const recovered = await b.get("gemini", "g1");
    expect(recovered?.windows?.[0]?.utilization).toBeCloseTo(80.987, 9);
    expect(recovered?.capturedAt).toBe(new Date(now).toISOString());
    expect(recovered?.stale).toBeUndefined();
    expect(await a.get("gemini", "g1")).toEqual(recovered);
    expect(a.lastFailure("gemini", "g1")).toBeUndefined();
    expect(b.lastFailure("gemini", "g1")).toBeUndefined();
    expect(await pick()).toEqual({ reject: "reserve" });
    expect(calls).toBe(3);
  });

  test("a thrown fetch logs a failure with the error text", async () => {
    const logs: string[] = [];
    const src = createUsageSource({ fetchUsage: async () => { throw new Error("boom"); }, log: (l) => void logs.push(l) });
    await src.prefill("claude", "id1");
    expect(events(logs)).toEqual([{ event: "usage-read", provider: "claude", identity: "id1", outcome: "failed", error: "boom" }]);
  });

  test("a young shared reading marks a failed member recovered", async () => {
    const logs: string[] = [];
    const shared = new MemoryUsageReadings();
    let t = 1_000_000;
    let fail = true;
    const src = createUsageSource({ fetchUsage: async () => (fail ? none : live(10)), shared, ttlMs: 45_000, now: () => t, log: (l) => void logs.push(l) });
    await src.prefill("claude", "id1");
    expect(events(logs).map((e) => e.outcome)).toEqual(["failed"]);
    fail = false;
    await shared.save("claude", "id1", live(20), 0);
    t += 60_000;
    await src.prefill("claude", "id1");
    expect(events(logs).map((e) => e.outcome)).toEqual(["failed", "recovered"]);
  });
});

describe("lastFailure", () => {
  test("keeps the newest read failure until a read works again", async () => {
    let fail = true;
    const src = createUsageSource({
      ttlMs: 45_000,
      fetchUsage: async () => (fail ? { status: "unavailable", error: "usage endpoint answered HTTP 401", capturedAt: "" } as PoolUsage : live(10)),
    });
    expect(src.lastFailure("codex", "a")).toBeUndefined();
    await src.refreshNow("codex", "a");
    expect(src.lastFailure("codex", "a")?.error).toBe("usage endpoint answered HTTP 401");
    expect(src.lastFailure("codex", "b")).toBeUndefined();
    fail = false;
    await src.refreshNow("codex", "a");
    expect(src.lastFailure("codex", "a")).toBeUndefined();
  });
});

describe("refreshManual", () => {
  test("default refreshManual always forces a fresh upstream read (bypasses quiet period and overwrites shared cache)", async () => {
    let clock = 1_000_000;
    let calls = 0;
    let util = 100;
    const shared = new MemoryUsageReadings(() => clock);
    const src = createUsageSource({
      now: () => clock,
      shared,
      fetchUsage: async () => {
        calls++;
        return { status: "live", maxUtilization: util, capturedAt: new Date(clock).toISOString(), windows: util > 0 ? [{ label: "5h", utilization: util }] : [] };
      },
    });
    expect(await src.refreshManual("codex", "a")).toBe(true);
    expect(calls).toBe(1);
    expect((await src.get("codex", "a"))?.maxUtilization).toBe(100);
    // Even 1 second later (well inside MANUAL_REFRESH_MIN_AGE_MS), a Force Refresh fetches fresh and clears old windows.
    clock += 1_000;
    util = 0;
    expect(await src.refreshManual("codex", "a")).toBe(true);
    expect(calls).toBe(2);
    expect(await src.get("codex", "a")).toMatchObject({ maxUtilization: 0, windows: [] });
    expect((await shared.load("codex", "a"))?.reading).toMatchObject({ maxUtilization: 0, windows: [] });
  });

  test("parallel manual refreshes with an explicit minAgeMs join one upstream read and respect the quiet period", async () => {
    let clock = 1_000_000;
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const src = createUsageSource({
      now: () => clock,
      fetchUsage: async () => {
        calls++;
        await gate;
        return live(10);
      },
    });
    const first = Promise.all([
      src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS),
      src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS),
      src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS),
    ]);
    await Promise.resolve();
    release();
    const ran = await first;
    expect(calls).toBe(1);
    expect(ran.filter(Boolean)).toHaveLength(1);
    // Under 15 seconds later: explicit minAgeMs keeps the young reading.
    clock += 14_000;
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(false);
    expect(calls).toBe(1);
    // Past 15 seconds: a new read.
    clock += 2_000;
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    expect(calls).toBe(2);
    // Another identity has its own age.
    expect(await src.refreshManual("codex", "b", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    expect(calls).toBe(3);
  });

  test("a failed read starts the quiet period only when an explicit minAgeMs is passed", async () => {
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => { calls++; throw new Error("boom"); } });
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(false);
    expect(calls).toBe(1);
    // Default force refresh (minAgeMs = 0) always retries immediately.
    expect(await src.refreshManual("codex", "a")).toBe(true);
    expect(calls).toBe(2);
  });
});

describe("refreshManual age and sign-in", () => {
  test("a refresh that joins a plain read with an old shared reading starts its own read", async () => {
    let clock = Date.parse("2026-11-27T10:00:00.000Z");
    const shared = new MemoryUsageReadings(() => clock);
    // A shared reading 40 s old is young for the 45 s cache, so the plain read stands on it.
    const old: PoolUsage = { status: "live", maxUtilization: 10, capturedAt: new Date(clock - 40_000).toISOString() };
    await shared.save("codex", "a", old, 40_000);
    const reads: Array<boolean | undefined> = [];
    const src = createUsageSource({
      now: () => clock,
      shared,
      fetchUsage: async (_p, _i, opts) => { reads.push(opts?.fresh); return { status: "live", maxUtilization: 20, capturedAt: new Date(clock).toISOString() }; },
    });
    void src.get("codex", "a"); // starts the plain read, which answers from the shared reading
    const ran = await src.refreshManual("codex", "a");
    expect(ran).toBe(true);
    expect(reads).toEqual([true]);
    expect(await src.get("codex", "a")).toMatchObject({ maxUtilization: 20 });
  });

  test("a force refresh after a plain read always starts its own fresh upstream read", async () => {
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => { calls++; return { status: "live", maxUtilization: calls === 1 ? 100 : 20, capturedAt: new Date().toISOString() }; } });
    void src.get("codex", "a");
    expect(await src.refreshManual("codex", "a")).toBe(true);
    expect(calls).toBe(2);
    expect(await src.get("codex", "a")).toMatchObject({ maxUtilization: 20 });
  });

  test("a refresh with an explicit minAgeMs that joins a plain read with a young reading keeps it", async () => {
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => { calls++; return { status: "live", maxUtilization: 20, capturedAt: new Date().toISOString() }; } });
    void src.get("codex", "a");
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(false);
    expect(calls).toBe(1);
  });

  test("a new sign-in ends the quiet period after a failed read when minAgeMs is passed", async () => {
    let calls = 0;
    const src = createUsageSource({ fetchUsage: async () => { calls++; throw new Error("login rejected"); } });
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(false);
    src.forgetUpstream("codex", "a");
    expect(await src.refreshManual("codex", "a", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    expect(calls).toBe(2);
    // Another identity keeps its own quiet period.
    expect(await src.refreshManual("codex", "b", MANUAL_REFRESH_MIN_AGE_MS)).toBe(true);
    src.forgetUpstream("codex", "a");
    expect(await src.refreshManual("codex", "b", MANUAL_REFRESH_MIN_AGE_MS)).toBe(false);
  });
});

describe("failure text", () => {
  test("a token in a read error is redacted before it is stored or logged", async () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJTWU5USEVUSUMifQ.SYNTHETIC_FIXTURE_signature_0123456789";
    const logs: string[] = [];
    const src = createUsageSource({
      log: (line) => logs.push(line),
      fetchUsage: async (provider) => {
        if (provider === "kimi") return { status: "unavailable", error: `could not read the credential file: Bearer ${jwt}`, capturedAt: "" } as PoolUsage;
        throw new SyntaxError(`JSON Parse error: Unexpected identifier "${jwt}"`);
      },
    });
    await src.refreshNow("codex", "a");
    await src.refreshNow("kimi", "k");
    for (const failure of [src.lastFailure("codex", "a"), src.lastFailure("kimi", "k")]) {
      expect(failure?.error).toBeTruthy();
      expect(failure?.error).not.toContain(jwt);
      expect(failure?.error).not.toContain("SYNTHETIC_FIXTURE_signature");
    }
    expect(logs.join("\n")).not.toContain("SYNTHETIC_FIXTURE_signature");
  });
});

describe("codex reset credits on a manual refresh", () => {
  const credits = { availableCount: 2 };

  test("a failed read after expire keeps the last known credits as stale, and a spend drops them", async () => {
    let fail = false;
    const source = createCodexResetSource({
      invalidations: new MemoryResetCreditInvalidations(),
      fetchCredits: async () => {
        if (fail) throw new Error("OpenAI refused");
        return credits;
      },
    });
    expect(await source("a")).toEqual(credits);
    fail = true;
    source.expire("a");
    expect(await source("a")).toEqual({ availableCount: 2, stale: true });
    // A spend still drops the cache: no old count may show.
    await source.invalidate("a");
    expect(await source("a")).toBeUndefined();
  });

  test("expire makes the next read ask OpenAI again, and writes nothing shared", async () => {
    let calls = 0;
    const shared = new MemoryResetCreditInvalidations();
    const source = createCodexResetSource({ invalidations: shared, fetchCredits: async () => { calls++; return { availableCount: calls }; } });
    expect((await source("a"))?.availableCount).toBe(1);
    expect((await source("a"))?.availableCount).toBe(1);
    const version = await shared.version("a");
    source.expire("a");
    expect((await source("a"))?.availableCount).toBe(2);
    expect(await shared.version("a")).toBe(version);
  });
});

describe("direct Codex auto-reset usage", () => {
  const now = Date.parse("2026-11-02T00:00:00.000Z");
  const identity = "codex-SYNTHETIC_FIXTURE";
  const credential = { identity, accessToken: "access-SYNTHETIC_FIXTURE", accountId: "account-SYNTHETIC_FIXTURE" };
  const resetAt = (now + 3_600_000) / 1000;

  function read(used: number, allowed?: boolean, absolute = true, additional_rate_limits?: unknown) {
    const fetcher = (async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/backend-api/wham/usage");
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(credential.accountId);
      return Response.json({ rate_limit: { allowed, primary_window: {
        used_percent: used, limit_window_seconds: 604800,
        ...(absolute ? { reset_at: resetAt } : { reset_after_seconds: 3600 }),
      } }, additional_rate_limits });
    }) as typeof fetch;
    return fetchGatewayCodexUsage(credential, fetcher, () => now, new AbortController().signal);
  }

  test("uses the absolute reset and a consistent optional permission flag", async () => {
    expect(await read(100, false)).toMatchObject({
      status: "rate-limited", codexRateLimitAllowed: false,
      windows: [{ label: "week", utilization: 100, resetsAt: new Date(resetAt * 1000).toISOString() }],
    });
    expect(await read(10, true)).toMatchObject({ status: "live", codexRateLimitAllowed: true });
    expect(await read(100)).toMatchObject({ status: "rate-limited" });
    expect(await read(100, true)).toBeUndefined();
    expect(await read(10, false)).toBeUndefined();
    expect(await read(100, false, false)).toBeUndefined();
  });

  test("keeps scoped windows separate from the account total and rejects malformed model evidence", async () => {
    const model = "fixture-model";
    const window = { used_percent: 99, limit_window_seconds: 604_800, reset_at: resetAt };
    const allowed = { normal_model_slug: model, rate_limit: { allowed: true, limit_reached: false, primary_window: window } };
    expect(await read(10, true, true, [allowed])).toMatchObject({
      status: "live",
      maxUtilization: 10,
      windows: [{ label: "week", utilization: 10 }, { label: "week", model, utilization: 99 }],
    });
    expect(await read(10, true, true, [{ ...allowed, rate_limit: { ...allowed.rate_limit, primary_window: { ...window, used_percent: "unknown" } } }])).toBeUndefined();
    expect(await read(100, false, false, [allowed])).toBeUndefined();
  });

  test("uses a Codex model window for a pool crossing, review and recovery", async () => {
    let nowAt = now;
    let modelUsed = 94;
    let unknownWindow = false;
    const fetcher = (async () => Response.json({
      rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: resetAt } },
      additional_rate_limits: [{
        normal_model_slug: "fixture-model",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: modelUsed, limit_window_seconds: 18_000, reset_at: resetAt },
        },
      }, ...(unknownWindow ? [{ normal_model_slug: "unknown-fixture-model" }] : [])],
    })) as unknown as typeof fetch;
    const readPool = () => fetchGatewayCodexUsage(credential, fetcher, () => nowAt, new AbortController().signal, "pool");
    const scope = { tool: "codex" as const, pool: "sample-pool", members: [identity] };
    const creditId = "credit-SYNTHETIC_FIXTURE-pool";
    const inventory = [{ availableCount: 1, creditExpiries: [{ id: creditId, endsAt: new Date(now + 1_000_000).toISOString() }] }];
    const high = await readPool();
    expect(poolUtilisation([high], now)).toEqual({ complete: true, percent: 94 });
    expect(poolResetReview(scope, [high], inventory, new Set(), now).candidate?.creditId).toBe(creditId);

    unknownWindow = true;
    expect(poolUtilisation([await readPool()], now)).toEqual({ complete: false, percent: 94 });
    nowAt += 1_000;
    modelUsed = 10;
    expect(poolUtilisation([await readPool()], nowAt)).toEqual({ complete: false, percent: 40 });
    unknownWindow = false;
    const recovered = await readPool();
    expect(poolUtilisation([recovered], nowAt)).toEqual({ complete: true, percent: 40 });
    expect(poolResetReview(scope, [recovered], inventory, new Set(), nowAt).availability).toBe("below_threshold");
    expect(codexResetRelieved(recovered, now, high)).toBe(true);
  });

  test("a direct publication survives an older upstream poll and reaches the shared cache", async () => {
    const polling = Promise.withResolvers<void>();
    const finishPoll = Promise.withResolvers<PoolUsage>();
    const shared = new MemoryUsageReadings(() => now);
    const source = createUsageSource({
      shared,
      now: () => now,
      fetchUsage: async () => {
        polling.resolve();
        return finishPoll.promise;
      },
    });
    const pending = source.refreshNow("codex", identity);
    await polling.promise;
    const recovered = { ...live(10), capturedAt: new Date(now).toISOString() };
    await source.publish("codex", identity, recovered);
    finishPoll.resolve({ ...live(100), capturedAt: new Date(now - 1_000).toISOString() });
    await pending;
    expect(await source.get("codex", identity)).toEqual(recovered);
    expect((await shared.load("codex", identity))?.reading).toEqual(recovered);
  });

  test("upgraded Codex account dropping its 5-hour window parses cleanly and clears cached 5h windows on force refresh", async () => {
    const weeklyReset = (now + 7 * 86_400_000) / 1000;
    const fiveHourReset = (now + 5 * 3_600_000) / 1000;
    // 1. primary_window: null, secondary_window: weekly -> only weekly window, no 5h window.
    const weeklySecondaryOnly = (async () => Response.json({
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: null,
        secondary_window: { used_percent: 12, limit_window_seconds: 604_800, reset_at: weeklyReset },
      },
    })) as unknown as typeof fetch;
    const r1 = await fetchGatewayCodexUsage(credential, weeklySecondaryOnly, () => now, new AbortController().signal, "pool");
    expect(r1).toMatchObject({
      status: "live",
      maxUtilization: 12,
      windows: [{ label: "week", utilization: 12, resetsAt: new Date(weeklyReset * 1000).toISOString() }],
    });

    // 2. primary_window: weekly (604800s), secondary_window: null -> weekly window, not 5h.
    const weeklyPrimaryOnly = (async () => Response.json({
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 25, limit_window_seconds: 604_800, reset_at: weeklyReset },
        secondary_window: null,
      },
    })) as unknown as typeof fetch;
    const r2 = await fetchGatewayCodexUsage(credential, weeklyPrimaryOnly, () => now, new AbortController().signal, "pool");
    expect(r2).toMatchObject({
      status: "live",
      maxUtilization: 25,
      windows: [{ label: "week", utilization: 25, resetsAt: new Date(weeklyReset * 1000).toISOString() }],
    });

    // 3. Both primary_window and secondary_window null with allowed: true, limit_reached: false -> live 0% with empty windows, overwriting stale 5h=100% cache.
    let upgraded = false;
    const shared = new MemoryUsageReadings(() => now);
    const source = createUsageSource({
      shared,
      now: () => now,
      fetchUsage: async () => {
        const fetcher = (async () => Response.json(upgraded
          ? { rate_limit: { allowed: true, limit_reached: false, primary_window: null, secondary_window: null } }
          : { rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: fiveHourReset } } },
        )) as unknown as typeof fetch;
        return fetchGatewayCodexUsage(credential, fetcher, () => now, new AbortController().signal, "pool");
      },
    });
    await source.refreshNow("codex", identity);
    expect(await source.get("codex", identity)).toMatchObject({ status: "rate-limited", maxUtilization: 100 });
    upgraded = true;
    // Force refresh even at the exact same timestamp overwrites both local and shared cache.
    expect(await source.refreshManual("codex", identity)).toBe(true);
    expect(await source.get("codex", identity)).toMatchObject({ status: "live", maxUtilization: 0, windows: [] });
    expect((await shared.load("codex", identity))?.reading).toMatchObject({ status: "live", maxUtilization: 0, windows: [] });
  });
});

describe("refreshAuto cross-replica coordination and throttling (mo-3zo0de)", () => {
  const clock = (start = Date.parse("2026-12-27T00:00:00.000Z")) => {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  };
  const readingAt = (provider: "claude" | "codex", u: number, t: number, extra: Partial<PoolUsage> = {}): PoolUsage => ({
    status: provider === "codex" && u >= 100 ? "rate-limited" : "live",
    maxUtilization: u,
    windows: [{ label: "seven-day", utilization: u, resetsAt: new Date(t + 3600_000).toISOString() }],
    capturedAt: new Date(t).toISOString(),
    ...extra,
  });

  for (const provider of ["claude", "codex"] as const) {
    test(`${provider}: six replicas calling refreshAuto simultaneously poll upstream at most once`, async () => {
      const c = clock();
      const shared = new MemoryUsageReadings(c.now);
      let calls = 0;
      const fetchUsage = async () => {
        calls++;
        await Bun.sleep(150);
        return readingAt(provider, 100, c.now());
      };
      const replicas = Array.from({ length: 6 }, () => createUsageSource({ fetchUsage, shared, now: c.now, ttlMs: USAGE_TTL_MS, random: () => 0 }));
      await Promise.all(replicas.map((r) => r.refreshAuto(provider, "acct-1")));
      expect(calls).toBeLessThanOrEqual(2);
      for (const r of replicas) expect((await r.get(provider, "acct-1"))?.maxUtilization).toBe(100);
    });

    test(`${provider}: throttles repeat auto refreshes on fresh or exhausted readings, allows immediate after cooldown or reset`, async () => {
      const c = clock();
      const shared = new MemoryUsageReadings(c.now);
      let calls = 0;
      let util = 50;
      let resetAtMs = c.now() + 40_000;
      const src = createUsageSource({
        fetchUsage: async () => {
          calls++;
          return readingAt(provider, util, c.now(), { windows: [{ label: "five-hour", utilization: util, resetsAt: new Date(resetAtMs).toISOString() }] });
        },
        shared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        random: () => 0,
      });

      // Initial read (< 100%).
      await src.refreshAuto(provider, "acct-1");
      expect(calls).toBe(1);

      // Inside AUTO_REFRESH_MIN_AGE_MS: reused without polling upstream.
      c.advance(AUTO_REFRESH_MIN_AGE_MS - 1_000);
      await src.refreshAuto(provider, "acct-1");
      expect(calls).toBe(1);

      // Past AUTO_REFRESH_MIN_AGE_MS on a < 100% member: polls upstream immediately (catches quota 429).
      util = 100;
      c.advance(2_000);
      await src.refreshAuto(provider, "acct-1");
      expect(calls).toBe(2);

      // Exhausted reading (100%) inside USAGE_TTL_MS (and before resetAtMs=40s): does NOT hammer upstream again.
      c.advance(AUTO_REFRESH_MIN_AGE_MS + 5_000);
      await src.refreshAuto(provider, "acct-1");
      expect(calls).toBe(2);

      // Crossing the reset boundary (46s > 40s) triggers an immediate refresh even inside USAGE_TTL_MS.
      c.advance(10_000);
      util = 0;
      resetAtMs = c.now() + 3600_000;
      await src.refreshAuto(provider, "acct-1");
      expect(calls).toBe(3);

      // Manual refresh and post-reset refreshNow still bypass AUTO_REFRESH_MIN_AGE_MS immediately.
      expect(await src.refreshManual(provider, "acct-1", 0)).toBe(true);
      expect(calls).toBe(4);
      await src.refreshNow(provider, "acct-1");
      expect(calls).toBe(5);
    });
  }

  test("adopting a fresh shared Claude reading clears pod-local backoff, preventing synthetic 429 flip-flops", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const cleared: string[] = [];
    const replicaA = createUsageSource({
      fetchUsage: async () => readingAt("claude", 100, c.now()),
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
    });
    const replicaB = createUsageSource({
      fetchUsage: async () => ({ status: "rate-limited", error: "usage endpoint answered HTTP 429", capturedAt: new Date(c.now()).toISOString() }),
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
      clearClaudeBackoff: (id) => { cleared.push(id); },
    });

    await replicaB.prefill("claude", "acct-1");
    expect(cleared).toEqual([]);

    c.advance(5_000);
    await replicaA.refreshNow("claude", "acct-1");

    // replicaB adopts the fresh shared reading via get() and clears its pod-local backoff.
    expect((await replicaB.get("claude", "acct-1"))?.maxUtilization).toBe(100);
    expect(cleared).toEqual(["acct-1"]);

    // When replicaB later adopts a fresh shared reading via refreshAuto, it clears backoff too.
    c.advance(USAGE_TTL_MS + 1_000);
    await replicaA.refreshNow("claude", "acct-1");
    c.advance(1_000);
    await replicaB.refreshAuto("claude", "acct-1");
    expect(cleared).toEqual(["acct-1", "acct-1"]);
  });

  test("six replicas hitting a 429 on Claude poll upstream at most once (no follower storm)", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let calls = 0;
    const fetchUsage = async (): Promise<PoolUsage> => {
      calls++;
      await Bun.sleep(40);
      return { status: "rate-limited", error: "usage endpoint answered HTTP 429", maxUtilization: 95, windows: [{ label: "seven-day", utilization: 95, resetsAt: new Date(c.now() + 3600_000).toISOString() }], capturedAt: new Date(c.now() - 60_000).toISOString() };
    };
    const replicas = Array.from({ length: 6 }, () =>
      createUsageSource({ fetchUsage, shared, now: c.now, ttlMs: USAGE_TTL_MS, claimWaitMs: 120, claimHoldMs: 5_000, random: () => 0 }),
    );
    await Promise.all(replicas.map((r) => r.refreshAuto("claude", "acct-1")));
    expect(calls).toBe(1);
  });

  test("six replicas hitting a fast Codex 429 or 503 poll upstream once (shared failure claim held)", async () => {
    for (const failure of [
      { status: "rate-limited" as const, error: "usage endpoint answered HTTP 429" },
      { status: "unavailable" as const, error: "usage endpoint answered HTTP 503" },
    ]) {
      const c = clock();
      const shared = new MemoryUsageReadings(c.now);
      let calls = 0;
      const fetchUsage = async (): Promise<PoolUsage> => {
        calls++;
        return { ...failure, capturedAt: new Date(c.now()).toISOString() };
      };
      const replicas = Array.from({ length: 6 }, () =>
        createUsageSource({ fetchUsage, shared, now: c.now, ttlMs: USAGE_TTL_MS, claimWaitMs: 120, claimHoldMs: 5_000, random: () => 0 }),
      );
      await Promise.all(replicas.map((r) => r.refreshAuto("codex", "acct-1")));
      expect(calls).toBe(1);

      // Explicit manual refresh still bypasses the claim hold and hits upstream.
      await replicas[0]!.refreshNow("codex", "acct-1");
      expect(calls).toBe(2);
    }
  });

  test("older shared Claude reading does not clear a newer pod-local 429 backoff", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const cleared: Array<{ id: string; newerThanMs?: number }> = [];
    const replicaA = createUsageSource({
      fetchUsage: async () => readingAt("claude", 20, c.now()),
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
    });
    const replicaB = createUsageSource({
      fetchUsage: async () => ({ status: "rate-limited", error: "usage endpoint answered HTTP 429", capturedAt: new Date(c.now()).toISOString() }),
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
      clearClaudeBackoff: (id, newerThanMs) => { cleared.push({ id, newerThanMs }); },
    });

    // replicaA reads a fresh 20% reading at t=0.
    await replicaA.refreshNow("claude", "acct-1");
    // replicaB fails with 429 at t=10s (newer than replicaA's t=0 reading).
    c.advance(10_000);
    await replicaB.refreshNow("claude", "acct-1");
    expect(cleared).toEqual([]);

    // replicaB calls get() and refreshAuto(): the older t=0 shared reading must NOT clear the t=10s backoff.
    await replicaB.get("claude", "acct-1");
    await replicaB.refreshAuto("claude", "acct-1");
    expect(cleared).toEqual([]);

    // Once replicaA records a genuinely newer reading at t=20s, replicaB accepts it and clears backoff.
    c.advance(10_000);
    await replicaA.refreshNow("claude", "acct-1");
    await replicaB.get("claude", "acct-1");
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.id).toBe("acct-1");
    expect(cleared[0]?.newerThanMs).toBeGreaterThan(c.now() - 10_000);
  });

  test("stale Claude 429 carry-forward never regresses a newer shared reading", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const newerTime = c.now();
    const olderTime = newerTime - 2 * 3600_000;
    const replica = createUsageSource({
      fetchUsage: async () => ({
        status: "rate-limited",
        error: "usage endpoint answered HTTP 429",
        maxUtilization: 12,
        windows: [{ label: "seven-day", utilization: 12 }],
        capturedAt: new Date(olderTime).toISOString(),
      }),
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
    });
    await shared.save("claude", "acct-1", readingAt("claude", 100, newerTime), 0);
    expect((await replica.get("claude", "acct-1"))?.maxUtilization).toBe(100);
    await replica.refreshNow("claude", "acct-1");
    const after = await replica.get("claude", "acct-1");
    expect(after?.maxUtilization).toBe(100);
    expect(after?.stale).toBe(true);
  });

  test("refreshAfterQuota polls immediately for a partial reading inside autoMinAgeMs", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let polls = 0;
    const src = createUsageSource({
      fetchUsage: async () => {
        polls++;
        return readingAt("codex", 100, c.now());
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      autoRefreshMinAgeMs: 15_000,
      random: () => 0,
    });
    await shared.save("codex", "acct-1", readingAt("codex", 95, c.now()), 0);
    c.advance(2_000);
    await src.refreshAfterQuota("codex", "acct-1");
    expect(polls).toBe(1);
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(100);
  });

  test("six replicas calling refreshAfterQuota respect an active failure claim", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let polls = 0;
    // Hold an active failure claim (as left by a 429/5xx poll from another replica).
    expect(await shared.claim("codex", "acct-1", 60_000)).toBe(true);
    const replicas = Array.from({ length: 6 }, () =>
      createUsageSource({
        fetchUsage: async () => {
          polls++;
          return readingAt("codex", 100, c.now());
        },
        shared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        claimWaitMs: 50,
        claimHoldMs: 60_000,
        random: () => 0,
      }),
    );
    await Promise.all(replicas.map((r) => r.refreshAfterQuota("codex", "acct-1")));
    expect(polls).toBe(0);
  });

  test("successful poll releases its claim so a reset 5s later immediately triggers one coordinated refresh", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const resetAtMs = c.now() + 5_000;
    let polls = 0;
    const makeReplica = () =>
      createUsageSource({
        fetchUsage: async () => {
          polls++;
          if (polls === 1) {
            return {
              status: "live" as const,
              maxUtilization: 100,
              windows: [{ label: "five-hour", utilization: 100, resetsAt: new Date(resetAtMs).toISOString() }],
              capturedAt: new Date(c.now()).toISOString(),
            };
          }
          return {
            status: "live" as const,
            maxUtilization: 0,
            windows: [{ label: "five-hour", utilization: 0, resetsAt: new Date(resetAtMs + 5 * 3600_000).toISOString() }],
            capturedAt: new Date(c.now()).toISOString(),
          };
        },
        shared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        autoRefreshMinAgeMs: 15_000,
        claimWaitMs: 50,
        claimHoldMs: 30_000,
        random: () => 0,
      });
    const r1 = makeReplica();
    const r2 = makeReplica();
    await r1.refreshAuto("codex", "acct-1");
    expect(polls).toBe(1);
    // Before reset, autoMinAgeMs still throttles subsequent refreshAuto calls.
    c.advance(2_000);
    await r2.refreshAuto("codex", "acct-1");
    expect(polls).toBe(1);
    // Advance past the reset boundary (5s after first poll, well inside 30s claimHoldMs).
    c.advance(4_000);
    await r2.refreshAuto("codex", "acct-1");
    expect(polls).toBe(2);
    expect((await r2.get("codex", "acct-1"))?.maxUtilization).toBe(0);
  });

  test("concurrent refreshNow does not coalesce onto a claim-blocked refreshAfterQuota", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    // Hold an active failure claim so refreshAfterQuota blocks waiting for the claim.
    expect(await shared.claim("codex", "acct-1", 60_000)).toBe(true);
    let polls = 0;
    const src = createUsageSource({
      fetchUsage: async () => {
        polls++;
        return readingAt("codex", 95, c.now());
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 120,
      claimHoldMs: 60_000,
      random: () => 0,
    });
    const quotaPromise = src.refreshAfterQuota("codex", "acct-1");
    await Bun.sleep(10);
    await src.refreshNow("codex", "acct-1");
    expect(polls).toBe(1);
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(95);
    await quotaPromise;
    expect(polls).toBe(1);
  });

  test("six replicas calling refreshAfterQuota when upstream returns 95% poll upstream once", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    await shared.save("codex", "acct-1", readingAt("codex", 90, c.now()), 0);
    c.advance(2_000);
    let polls = 0;
    const replicas = Array.from({ length: 6 }, () =>
      createUsageSource({
        fetchUsage: async () => {
          polls++;
          await Bun.sleep(30);
          return readingAt("codex", 95, c.now());
        },
        shared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        claimWaitMs: 300,
        claimHoldMs: 5_000,
        random: () => 0,
      }),
    );
    await Promise.all(replicas.map((r) => r.refreshAfterQuota("codex", "acct-1")));
    expect(polls).toBe(1);
    for (const r of replicas) {
      expect((await r.get("codex", "acct-1"))?.maxUtilization).toBe(95);
    }
  });

  test("slow poll finishing after claim expiry does not release another replica's newer failure claim", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let releaseSlowPoll!: () => void;
    const slowPollGate = new Promise<void>((resolve) => { releaseSlowPoll = resolve; });
    const slowReplica = createUsageSource({
      fetchUsage: async () => {
        await slowPollGate;
        return readingAt("codex", 25, c.now());
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 50,
      claimHoldMs: 5_000,
      random: () => 0,
    });
    let failingPolls = 0;
    const failingReplica = createUsageSource({
      fetchUsage: async () => {
        failingPolls++;
        return { status: "rate-limited", error: "usage endpoint answered HTTP 429", capturedAt: new Date(c.now()).toISOString() };
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 50,
      claimHoldMs: 5_000,
      random: () => 0,
    });
    // Start slow poll (claims with hold=5s).
    const slowPromise = slowReplica.refreshAuto("codex", "acct-1");
    await Bun.sleep(20);
    // Advance past slow poll's 5s claim hold so failingReplica acquires a new claim and leaves it held on 429.
    c.advance(6_000);
    await failingReplica.refreshAuto("codex", "acct-1");
    expect(failingPolls).toBe(1);
    // Slow poll now finishes and succeeds; its conditional release MUST NOT clear failingReplica's newer claim.
    releaseSlowPoll();
    await slowPromise;
    expect(await shared.claim("codex", "acct-1", 5_000)).toBe(false);
  });

  test("overlapping reset refreshes across a reset boundary poll upstream only once", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const resetAtMs = c.now() + 5_000;
    await shared.save("codex", "acct-1", {
      status: "live",
      maxUtilization: 100,
      windows: [{ label: "five-hour", utilization: 100, resetsAt: new Date(resetAtMs).toISOString() }],
      capturedAt: new Date(c.now()).toISOString(),
    }, 0);
    // Advance past the reset boundary.
    c.advance(6_000);

    // Simulate replica 2 acquiring the claim immediately after replica 1 saved & released.
    let polls = 0;
    let firstDone = false;
    const origClaimOwned = shared.claimOwned.bind(shared);
    let r2ClaimIntercepted = false;
    const customShared: UsageReadings = {
      load: (p, i) => shared.load(p, i),
      loadAll: () => shared.loadAll(),
      save: (p, i, r, a, o, f, force) => shared.save(p, i, r, a, o, f, force),
      claim: (p, i, h) => shared.claim(p, i, h),
      release: (p, i, t) => shared.release(p, i, t),
      async claimOwned(p, i, h) {
        // When the second replica tries to claim after seeing the pre-reset reading, let the first save complete first.
        if (!firstDone && r2ClaimIntercepted) {
          await Bun.sleep(40);
        }
        r2ClaimIntercepted = true;
        return origClaimOwned(p, i, h);
      },
    };
    const makeReplica = () =>
      createUsageSource({
        fetchUsage: async () => {
          polls++;
          await Bun.sleep(20);
          firstDone = true;
          return {
            status: "live",
            maxUtilization: 0,
            windows: [{ label: "five-hour", utilization: 0, resetsAt: new Date(resetAtMs + 5 * 3600_000).toISOString() }],
            capturedAt: new Date(c.now()).toISOString(),
          };
        },
        shared: customShared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        autoRefreshMinAgeMs: 15_000,
        claimWaitMs: 50,
        claimHoldMs: 30_000,
        random: () => 0,
      });
    const r1 = makeReplica();
    const r2 = makeReplica();
    await Promise.all([r1.refreshAuto("codex", "acct-1"), r2.refreshAuto("codex", "acct-1")]);
    expect(polls).toBe(1);
    expect((await r2.get("codex", "acct-1"))?.maxUtilization).toBe(0);
  });

  test("late refreshAfterQuota does not overwrite a newer refreshNow reset reading locally or in shared storage", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let releaseQuotaPoll!: () => void;
    const quotaGate = new Promise<void>((resolve) => { releaseQuotaPoll = resolve; });
    let call = 0;
    const src = createUsageSource({
      fetchUsage: async () => {
        call++;
        if (call === 1) {
          // Older slow quota poll returning 100%
          await quotaGate;
          return readingAt("codex", 100, c.now());
        }
        // Newer refreshNow poll after reset returning 0%
        return readingAt("codex", 0, c.now());
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 50,
      claimHoldMs: 5_000,
      random: () => 0,
    });

    const quotaPromise = src.refreshAfterQuota("codex", "acct-1");
    await Bun.sleep(15);
    c.advance(2_000);
    await src.refreshNow("codex", "acct-1");
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(0);
    expect((await shared.load("codex", "acct-1"))?.reading.maxUtilization).toBe(0);

    // Now the older quota poll finishes; it must not overwrite the newer 0% reading locally or in shared storage.
    releaseQuotaPoll();
    await quotaPromise;
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(0);
    expect((await shared.load("codex", "acct-1"))?.reading.maxUtilization).toBe(0);
  });

  test("refreshAfterQuota polls upstream when account is 100% exhausted and a model window is still 95% (unchanged exhaustion)", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const resetAt = new Date(c.now() + 3600_000).toISOString();
    await shared.save("claude", "acct-1", {
      status: "live",
      maxUtilization: 100,
      capturedAt: new Date(c.now()).toISOString(),
      windows: [
        { label: "seven-day", utilization: 100, resetsAt: resetAt },
        { label: "seven-day-sonnet", utilization: 95, resetsAt: resetAt },
      ],
    }, 0);
    c.advance(2_000);
    let polls = 0;
    const src = createUsageSource({
      fetchUsage: async () => {
        polls++;
        return {
          status: "live" as const,
          maxUtilization: 100,
          capturedAt: new Date(c.now()).toISOString(),
          windows: [
            { label: "seven-day", utilization: 100, resetsAt: resetAt },
            { label: "seven-day-sonnet", utilization: 100, resetsAt: resetAt },
          ],
        };
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 50,
      claimHoldMs: 5_000,
      random: () => 0,
    });
    await src.refreshAfterQuota("claude", "acct-1");
    expect(polls).toBe(1);
    const after = await src.get("claude", "acct-1");
    expect(after?.windows?.find((w) => w.label === "seven-day-sonnet")?.utilization).toBe(100);
  });

  test("late refreshAfterQuota does not overwrite a newer shared reading adopted by get()", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    let releaseQuotaPoll!: () => void;
    const quotaGate = new Promise<void>((resolve) => { releaseQuotaPoll = resolve; });
    const src = createUsageSource({
      fetchUsage: async () => {
        await quotaGate;
        return readingAt("codex", 100, c.now());
      },
      shared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      claimWaitMs: 50,
      claimHoldMs: 5_000,
      random: () => 0,
    });

    const quotaPromise = src.refreshAfterQuota("codex", "acct-1");
    await Bun.sleep(15);
    c.advance(2_000);
    // Another replica writes a newer 90% reading to shared storage and this replica adopts it via get().
    await shared.save("codex", "acct-1", readingAt("codex", 90, c.now()), 0, c.now());
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(90);

    // The older in-flight quota poll now finishes with 100%; it must NOT overwrite 90% locally or in shared storage.
    releaseQuotaPoll();
    await quotaPromise;
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(90);
    expect((await shared.load("codex", "acct-1"))?.reading.maxUtilization).toBe(90);
  });

  test("delayed shared reading in refreshAuto does not overwrite a newer shared reading adopted by get()", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const oldTime = c.now();
    await shared.save("codex", "acct-1", readingAt("codex", 100, oldTime), 0, oldTime);

    let releaseDelayedLoad!: () => void;
    const delayedLoadGate = new Promise<void>((resolve) => { releaseDelayedLoad = resolve; });
    let delayFirst = true;
    const delayedShared: UsageReadings = {
      observationTime: () => shared.observationTime(),
      async load(p, i) {
        if (delayFirst) {
          delayFirst = false;
          const snap = await shared.load(p, i);
          await delayedLoadGate;
          return snap;
        }
        return shared.load(p, i);
      },
      loadAll: () => shared.loadAll(),
      save: (p, i, r, a, o, f, force) => shared.save(p, i, r, a, o, f, force),
      claim: (p, i, h) => shared.claim(p, i, h),
      claimOwned: (p, i, h) => shared.claimOwned(p, i, h),
      release: (p, i, t) => shared.release(p, i, t),
    };
    const src = createUsageSource({
      fetchUsage: async () => readingAt("codex", 100, c.now()),
      shared: delayedShared,
      now: c.now,
      ttlMs: USAGE_TTL_MS,
      random: () => 0,
    });

    const autoPromise = src.refreshAuto("codex", "acct-1");
    await Bun.sleep(10);
    c.advance(2_000);
    await shared.save("codex", "acct-1", readingAt("codex", 90, c.now()), 0, c.now());
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(90);

    releaseDelayedLoad();
    await autoPromise;
    expect((await src.get("codex", "acct-1"))?.maxUtilization).toBe(90);
  });

  test("store observationTime() failure still preserves write ordering for refreshNow and refreshAfterQuota", async () => {
    const c = clock();
    const shared = new MemoryUsageReadings(c.now);
    const flakyClockShared: UsageReadings = {
      observationTime: async () => { throw new Error("clock unavailable"); },
      load: (p, i) => shared.load(p, i),
      loadAll: () => shared.loadAll(),
      save: (p, i, r, a, o, f, force) => shared.save(p, i, r, a, o, f, force),
      claim: (p, i, h) => shared.claim(p, i, h),
      claimOwned: (p, i, h) => shared.claimOwned(p, i, h),
      release: (p, i, t) => shared.release(p, i, t),
    };
    for (const mode of ["refreshNow", "refreshAfterQuota"] as const) {
      let releasePoll!: () => void;
      const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });
      const id = `acct-${mode}`;
      const src = createUsageSource({
        fetchUsage: async () => {
          await pollGate;
          return readingAt("codex", 100, c.now());
        },
        shared: flakyClockShared,
        now: c.now,
        ttlMs: USAGE_TTL_MS,
        log: () => {},
        random: () => 0,
      });

      const pollPromise = src[mode]("codex", id);
      await Bun.sleep(15);
      c.advance(2_000);
      await shared.save("codex", id, readingAt("codex", 90, c.now()), 0, c.now());
      expect((await src.get("codex", id))?.maxUtilization).toBe(90);

      c.advance(1_000);
      releasePoll();
      await pollPromise;
      expect((await src.get("codex", id))?.maxUtilization).toBe(90);
      expect((await shared.load("codex", id))?.reading.maxUtilization).toBe(90);
    }
  });
});
