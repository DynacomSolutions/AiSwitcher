import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, exhaustedUntil, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { FALLBACK_RESET_SECONDS, RESET_SETTLE_BUFFER_SEC, genericLimitResponse, nativeLimitResponse } from "../../src/gateway/native-limit.ts";
import { pickIdentity, reserveUtilisationOf, utilisationOf } from "../../src/gateway/select.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";
import { MemoryUsageReadings } from "../../src/gateway/usage-readings.ts";
import { createUsageSource, hasCrossedResetBoundary } from "../../src/gateway/usage-source.ts";

const RESET_1500 = "2026-12-07T15:00:00.000Z";
const RESET_1600 = "2026-12-07T16:00:00.000Z";
const RESET_WEEK = "2026-12-12T15:00:00.000Z";
const AFTER_RESET = Date.parse("2026-12-07T15:00:25.000Z");
const BEFORE_RESET = Date.parse("2026-12-07T14:59:50.000Z");

const poolApp: GatewayApp = {
  name: "claude-pool",
  owner: "o",
  namespace: "n",
  provider: "claude",
  style: "anthropic",
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
};

const claudeUsage = (fivePct: number, fiveReset: string, weekPct: number, capturedAt: string): PoolUsage => ({
  status: "live",
  maxUtilization: Math.max(fivePct, weekPct),
  capturedAt,
  windows: [
    { label: "session (5h)", utilization: fivePct, resetsAt: fiveReset },
    { label: "week (all)", utilization: weekPct, resetsAt: RESET_WEEK },
  ],
});

describe("select.ts post-reset window filtering", () => {
  test("ignores an expired 5h window (resetsAt <= now) and uses the remaining active windows instead of maxUtilization", async () => {
    const memberA = claudeUsage(100, RESET_1500, 22, new Date(BEFORE_RESET).toISOString());
    const memberB = claudeUsage(100, RESET_1600, 17, new Date(BEFORE_RESET).toISOString());

    // Before reset, both members are at 100%.
    expect(reserveUtilisationOf(memberA, BEFORE_RESET)).toBe(100);
    expect(reserveUtilisationOf(memberB, BEFORE_RESET)).toBe(100);

    // At 15:00:25Z, memberA's 5h window already reset at 15:00:00Z, leaving only the 22% weekly window.
    expect(utilisationOf(memberA, AFTER_RESET)).toBe(22);
    expect(reserveUtilisationOf(memberA, AFTER_RESET)).toBe(22);
    expect(reserveUtilisationOf(memberB, AFTER_RESET)).toBe(100);

    const picked = await pickIdentity(poolApp, {
      usageFor: async (_p, id) => (id === "member-a" ? memberA : memberB),
      poolMembers: async () => ["member-a", "member-b"],
      now: () => new Date(AFTER_RESET),
    });
    expect(picked).toEqual({ identity: "member-a" });
  });

  test("treats a reading whose windows have all expired as unknown (undefined) rather than pre-reset maxUtilization", async () => {
    const allExpired: PoolUsage = {
      status: "live",
      maxUtilization: 100,
      capturedAt: new Date(BEFORE_RESET).toISOString(),
      windows: [{ label: "session (5h)", utilization: 100, resetsAt: RESET_1500 }],
    };
    expect(utilisationOf(allExpired, AFTER_RESET)).toBeUndefined();
    expect(reserveUtilisationOf(allExpired, AFTER_RESET)).toBeUndefined();

    const picked = await pickIdentity(poolApp, {
      usageFor: async () => allExpired,
      poolMembers: async () => ["member-a"],
      now: () => new Date(AFTER_RESET),
    });
    expect(picked).toEqual({ identity: "member-a" });
  });

  test("falls back to maxUtilization when windows are absent or empty", () => {
    expect(utilisationOf({ status: "live", maxUtilization: 85, capturedAt: "" }, AFTER_RESET)).toBe(85);
    expect(utilisationOf({ status: "live", maxUtilization: 85, capturedAt: "", windows: [] }, AFTER_RESET)).toBe(85);
  });
});

describe("usage-source.ts reset-boundary expiry and single-flight refresh", () => {
  test("marks a pre-reset cached reading stale once now crosses resetsAt and triggers one single-flight refresh", async () => {
    let clock = BEFORE_RESET;
    let fetches = 0;
    let releaseFetch!: () => void;
    const preReset = claudeUsage(100, RESET_1500, 22, new Date(BEFORE_RESET).toISOString());
    const postReset = claudeUsage(0, "2026-12-07T20:00:00.000Z", 22, new Date(AFTER_RESET).toISOString());

    const src = createUsageSource({
      ttlMs: 45_000,
      now: () => clock,
      fetchUsage: async () => {
        fetches++;
        if (fetches === 1) return preReset;
        await new Promise<void>((resolve) => { releaseFetch = resolve; });
        return postReset;
      },
    });

    await src.prefill("claude", "member-a");
    expect(fetches).toBe(1);
    const before = await src.get("claude", "member-a");
    expect(before?.stale).toBeUndefined();
    expect(fetches).toBe(1);

    // Advance 35s (still within the 45s TTL, but 25s past the 15:00:00Z reset boundary).
    clock = AFTER_RESET;
    expect(hasCrossedResetBoundary(preReset, clock, BEFORE_RESET)).toBe(true);

    // A burst of concurrent reads all see stale: true and share ONE upstream refresh.
    const burst = await Promise.all([
      src.get("claude", "member-a"),
      src.get("claude", "member-a"),
      src.get("claude", "member-a"),
    ]);
    for (const r of burst) {
      expect(r?.stale).toBe(true);
      expect(r?.windows?.[0]?.utilization).toBe(100);
    }
    expect(fetches).toBe(2);

    releaseFetch();
    await src.idle();

    const after = await src.get("claude", "member-a");
    expect(after?.stale).toBeUndefined();
    expect(after?.windows?.[0]?.utilization).toBe(0);
    expect(fetches).toBe(2);
  });

  test("rejects a pre-reset shared reading as not young and refreshes upstream once", async () => {
    let clock = BEFORE_RESET;
    const shared = new MemoryUsageReadings(() => clock);
    const preReset = claudeUsage(100, RESET_1500, 22, new Date(BEFORE_RESET).toISOString());
    const postReset = claudeUsage(0, "2026-12-07T20:00:00.000Z", 22, new Date(AFTER_RESET).toISOString());
    await shared.save("claude", "member-a", preReset, 0);

    clock = AFTER_RESET;
    let fetches = 0;
    const src = createUsageSource({
      ttlMs: 45_000,
      now: () => clock,
      shared,
      random: () => 0,
      fetchUsage: async () => {
        fetches++;
        return postReset;
      },
    });

    // First read sees the pre-reset shared row marked stale and triggers a background upstream refresh.
    const first = await src.get("claude", "member-a");
    expect(first?.stale).toBe(true);
    await src.idle();
    expect(fetches).toBe(1);

    const second = await src.get("claude", "member-a");
    expect(second?.stale).toBeUndefined();
    expect(second?.windows?.[0]?.utilization).toBe(0);
    expect(fetches).toBe(1);
  });

  test("does not spin-loop upstream if the post-reset refresh itself still returns a lagging past resetsAt", async () => {
    let clock = BEFORE_RESET;
    let fetches = 0;
    const preReset = claudeUsage(100, RESET_1500, 22, new Date(BEFORE_RESET).toISOString());

    const src = createUsageSource({
      ttlMs: 45_000,
      now: () => clock,
      fetchUsage: async () => {
        fetches++;
        return claudeUsage(100, RESET_1500, 22, new Date(clock).toISOString());
      },
    });

    await src.prefill("claude", "member-a");
    expect(fetches).toBe(1);
    expect(preReset.windows?.[0]?.resetsAt).toBe(RESET_1500);

    clock = AFTER_RESET;
    await src.get("claude", "member-a");
    await src.idle();
    expect(fetches).toBe(2);

    // 1 second later (after the post-reset poll), no extra fetch is started within TTL.
    clock += 1_000;
    await src.get("claude", "member-a");
    await src.idle();
    expect(fetches).toBe(2);
  });
});

describe("native-limit.ts 60-second reset-settle buffer", () => {
  test("adds RESET_SETTLE_BUFFER_SEC to provider window resets (15:00:00Z -> 15:01:00Z / 22:01 ICT) while keeping guessed fallback and short holds unchanged", async () => {
    const now = new Date("2026-12-07T14:30:00.000Z");
    const full = claudeUsage(100, RESET_1500, 22, now.toISOString());

    const claudeRes = nativeLimitResponse("claude", [full], 100, now, [], true)!;
    const expectedSec = Date.parse(RESET_1500) / 1000 + RESET_SETTLE_BUFFER_SEC;
    expect(claudeRes.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(claudeRes.headers.get("anthropic-ratelimit-unified-5h-reset")).toBe(String(expectedSec));
    expect(claudeRes.headers.get("retry-after")).toBe(String(1800 + RESET_SETTLE_BUFFER_SEC));
    const claudeBody = (await claudeRes.json()) as { error: { message: string } };
    expect(claudeBody.error.message).toContain("22:01 ICT");
    expect(claudeBody.error.message).toContain("15:01 GMT");
    expect(claudeBody.error.message).toMatch(/Resets at 2026-12-07T15:01:00\.000Z\.$/);

    // Guessed fallback reset stays at FALLBACK_RESET_SECONDS without an extra buffer.
    const guessedRes = nativeLimitResponse("claude", [], 100, now)!;
    expect(guessedRes.headers.get("retry-after")).toBe(String(FALLBACK_RESET_SECONDS));
    expect(guessedRes.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(Math.floor(now.getTime() / 1000) + FALLBACK_RESET_SECONDS));

    // Short burst hold passed directly to genericLimitResponse stays unbuffered.
    const holdReset = Math.floor(now.getTime() / 1000) + 15;
    const holdRes = genericLimitResponse("anthropic", holdReset, now, "AIS gateway: hold", "rate");
    expect(holdRes.headers.get("retry-after")).toBe("15");
    expect(await holdRes.text()).toContain(`Resets at ${new Date(holdReset * 1000).toISOString()}.`);
  });
});

describe("end-to-end gateway reset boundary behaviour", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let deps: GatewayDeps;
  let clock: number;
  let seen: string[];
  let readings: Record<string, PoolUsage | undefined>;
  let upstreamHandler: (member: string) => Response;

  beforeEach(() => {
    clock = AFTER_RESET;
    seen = [];
    readings = {
      "member-a": claudeUsage(100, RESET_1500, 22, new Date(BEFORE_RESET).toISOString()),
      "member-b": claudeUsage(100, RESET_1600, 22, new Date(BEFORE_RESET).toISOString()),
    };
    upstreamHandler = () => new Response('{"id":"msg_1","type":"message"}', { headers: { "content-type": "application/json" } });
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const member = (req.headers.get("authorization") ?? "").replace("Bearer tok-", "");
        seen.push(member);
        await req.arrayBuffer();
        return upstreamHandler(member);
      },
    });
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 10000, flushMs: 3_600_000 });
    deps = {
      store,
      ledger,
      creds: {
        get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}` }),
        refreshAfter401: async () => { throw new Error("unused"); },
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p, id) => readings[id],
      poolMembers: async () => ["member-a", "member-b"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => new Date(clock),
      metrics: noopMetrics,
      log: () => {},
    };
  });

  afterEach(async () => {
    await upstream.stop(true);
    await ledger.close();
  });

  const addPoolToken = async () => {
    await store.putApp(poolApp);
    const t = generateToken();
    await store.addToken({ app: poolApp.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-12-01T00:00:00.000Z" });
    return t.token;
  };

  const post = (gw: ReturnType<typeof createGatewayApp>, token: string) =>
    gw.request("http://gw.test/claude-pool/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "claude-fable-5-2", messages: [] }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });

  test("at 15:00:25Z with member-a cached 5h=100% resetsAt=15:00:00Z, 7d=22% and member-b 5h=100% resetsAt=16:00:00Z, routes to member-a instead of returning 429 until 16:00Z", async () => {
    const token = await addPoolToken();
    const gw = createGatewayApp(deps);
    const res = await post(gw, token);
    expect(res.status).toBe(200);
    expect(seen).toEqual(["member-a"]);
  });

  test("when member-a just passed reset and upstream briefly returns a 429 with past reset (15:00:00Z), holds ~60s instead of jumping to member-b's 16:00:00Z reset", async () => {
    const token = await addPoolToken();
    const gw = createGatewayApp(deps);
    let lagging = true;
    upstreamHandler = () => (lagging
      ? new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
          "anthropic-ratelimit-unified-reset": String(Date.parse(RESET_1500) / 1000),
        },
      })
      : new Response('{"id":"msg_ok","type":"message"}', { headers: { "content-type": "application/json" } }));

    // Request 1 at 15:00:25Z: tries member-a, gets lagging 429 with past reset 15:00:00Z.
    // Must report ~60s settle reset (15:01:25Z), NOT member-b's 16:01:00Z!
    const res1 = await post(gw, token);
    expect(res1.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    const expectedSec = Math.floor(AFTER_RESET / 1000) + RESET_SETTLE_BUFFER_SEC;
    expect(res1.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(res1.headers.get("retry-after")).toBe(String(RESET_SETTLE_BUFFER_SEC));
    expect(await res1.text()).toContain("Resets at 2026-12-07T15:01:25.000Z.");

    // Request 2 at 15:00:35Z while member-a is still in its 60s settle hold:
    // Must STILL report 15:01:25Z (50s left), NOT jump to member-b's 16:01:00Z!
    clock += 10_000;
    const res2 = await post(gw, token);
    expect(res2.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    expect(res2.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(res2.headers.get("retry-after")).toBe("50");
    expect(await res2.text()).toContain("Resets at 2026-12-07T15:01:25.000Z.");

    // Request 3 at 15:01:26Z after the 60s settle hold clears: retries member-a and succeeds!
    lagging = false;
    clock = AFTER_RESET + (RESET_SETTLE_BUFFER_SEC + 1) * 1000;
    const res3 = await post(gw, token);
    expect(res3.status).toBe(200);
    expect(seen).toEqual(["member-a", "member-a"]);
  });

  test("when member-a returns a 429 with reset within 60s (15:00:40Z), reports 15:01:40Z rather than member-b's 16:01:00Z", async () => {
    const token = await addPoolToken();
    const gw = createGatewayApp(deps);
    const soonResetSec = Date.parse("2026-12-07T15:00:40.000Z") / 1000;
    upstreamHandler = () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-reset": String(soonResetSec),
      },
    });

    const res = await post(gw, token);
    expect(res.status).toBe(429);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(soonResetSec + RESET_SETTLE_BUFFER_SEC));
    expect(await res.text()).toContain("Resets at 2026-12-07T15:01:40.000Z.");
  });

  test("exhaustedUntil uses a 60s settle hold instead of 5 minutes when upstream reports a past reset with no future retry-after", () => {
    const h = new Headers({ "anthropic-ratelimit-unified-reset": String(Date.parse(RESET_1500) / 1000) });
    expect(exhaustedUntil(h, AFTER_RESET)).toBe(AFTER_RESET + RESET_SETTLE_BUFFER_SEC * 1000);
  });

  test("rounds the settle reset up from sub-second clocks so resuming at Resets at + 50ms picks member-a instead of jumping to member-b", async () => {
    clock = Date.parse("2026-12-07T15:00:25.400Z");
    const token = await addPoolToken();
    const gw = createGatewayApp(deps);
    let lagging = true;
    upstreamHandler = () => (lagging
      ? new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
          "anthropic-ratelimit-unified-reset": String(Date.parse(RESET_1500) / 1000),
        },
      })
      : new Response('{"id":"msg_ok","type":"message"}', { headers: { "content-type": "application/json" } }));

    // Request 1 at 15:00:25.400Z: hold ends at 15:01:25.400Z, so reported reset rounds up to 15:01:26.000Z.
    const res1 = await post(gw, token);
    expect(res1.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    const expectedSec = Date.parse("2026-12-07T15:01:26.000Z") / 1000;
    expect(res1.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(await res1.text()).toContain("Resets at 2026-12-07T15:01:26.000Z.");

    // Request 2 at 15:01:25.050Z (inside the final sub-second tail of the hold):
    // still reports 15:01:26.000Z instead of dropping member-a and jumping to member-b at 16:01:00.000Z.
    clock = Date.parse("2026-12-07T15:01:25.050Z");
    const res2 = await post(gw, token);
    expect(res2.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    expect(res2.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(await res2.text()).toContain("Resets at 2026-12-07T15:01:26.000Z.");

    // Request 3 at Resets at + 50ms (15:01:26.050Z): hold expired at 15:01:25.400Z, so member-a serves.
    lagging = false;
    clock = Date.parse("2026-12-07T15:01:26.050Z");
    const res3 = await post(gw, token);
    expect(res3.status).toBe(200);
    expect(seen).toEqual(["member-a", "member-a"]);
  });

  test("keeps the 60s settle hold when refreshUsage returns a fresh but lagging 5h=100% reading with past resetsAt", async () => {
    const token = await addPoolToken();
    let refreshes = 0;
    let bridgeReadDone!: () => void;
    const bridgeRead = new Promise<void>((resolve) => { bridgeReadDone = resolve; });
    const baseUsageFor = deps.usageFor;
    let refreshCompleted = false;
    deps.refreshUsage = async (_p, id) => {
      refreshes++;
      if (id === "member-a") {
        readings["member-a"] = claudeUsage(100, RESET_1500, 22, new Date(clock).toISOString());
      }
      refreshCompleted = true;
    };
    deps.usageFor = async (p, id) => {
      const reading = await baseUsageFor(p, id);
      if (refreshCompleted && id === "member-a") bridgeReadDone();
      return reading;
    };

    const gw = createGatewayApp(deps);
    upstreamHandler = () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-reset": String(Date.parse(RESET_1500) / 1000),
      },
    });

    // Request 1 at 15:00:25Z gets a lagging 429 and starts refreshUsage.
    const res1 = await post(gw, token);
    expect(res1.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    const expectedSec = Math.floor(AFTER_RESET / 1000) + RESET_SETTLE_BUFFER_SEC;
    expect(res1.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));

    // Wait for bridgeUntilReading to read the fresh lagging usage and settle.
    await bridgeRead;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshes).toBe(1);

    // Request 2 at 15:00:35Z: the 60s settle hold must still block member-a instead of hammering upstream.
    clock += 10_000;
    const res2 = await post(gw, token);
    expect(res2.status).toBe(429);
    expect(seen).toEqual(["member-a"]);
    expect(res2.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(expectedSec));
    expect(res2.headers.get("retry-after")).toBe("50");
    expect(await res2.text()).toContain("Resets at 2026-12-07T15:01:25.000Z.");
  });
});
