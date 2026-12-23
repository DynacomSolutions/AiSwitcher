import { describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, isSubscriptionUsageBody, type GatewayDeps } from "../../src/gateway/app.ts";
import { affinityConfigFromEnv, PoolAffinity } from "../../src/gateway/affinity.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { pickIdentity, type PoolRoundRobinState } from "../../src/gateway/select.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const live = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: NOW.toISOString() });
const ROUTE_LIMIT_BODY = JSON.stringify({ code: "route_rate_limit_exceeded", message: "Rate limit exceeded" });
const OPENAI_OK = JSON.stringify({ id: "resp_ok", model: "gpt-6.2-sol", usage: { input_tokens: 5, output_tokens: 3 } });

function codexPoolApp(over: Partial<GatewayApp> = {}): GatewayApp {
  return {
    name: "agents-codex",
    owner: "agents",
    namespace: "agents",
    provider: "codex",
    style: "openai",
    target: { kind: "pool" },
    state: "active",
    createdAt: "2026-11-01T00:00:00.000Z",
    ...over,
  };
}

describe("Codex burst 429 failover and round-robin session affinity (mo-u0mrm8)", () => {
  test("route_rate_limit_exceeded is never classified as subscription exhaustion", () => {
    expect(isSubscriptionUsageBody(new TextEncoder().encode(ROUTE_LIMIT_BODY))).toBe(false);
  });

  test("Codex route_rate_limit_exceeded 429 triggers short burst hold, fails over immediately, and does not trigger auto-reset or usage refresh", async () => {
    const clock = { ms: NOW.getTime() };
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const app = codexPoolApp();
    await store.putApp(app);
    const token = generateToken();
    await store.addToken({ app: app.name, prefix: token.prefix, hash: token.hash, createdAt: NOW.toISOString() });

    const seen: string[] = [];
    const failovers: Array<{ app: string; reason: string }> = [];
    let refreshes = 0;
    let autoResetCalls = 0;
    const usage: Record<string, PoolUsage> = { a: live(10), b: live(20), c: live(30) };
    let aThrottled = true;

    const affinity = new PoolAffinity(affinityConfigFromEnv({}), undefined, () => clock.ms);
    const deps = {
      store,
      ledger,
      affinity,
      creds: {
        get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}` }),
        refreshAfter401: async () => { throw new Error("unused"); },
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p: string, id: string) => usage[id],
      refreshUsage: async () => { refreshes++; },
      poolMembers: async () => ["a", "b", "c"],
      autoReset: {
        enabled: async () => true,
        recover: async () => { autoResetCalls++; return { status: "skipped" }; },
      },
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        const who = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer tok-", "");
        seen.push(who);
        if (who === "a" && aThrottled) {
          return new Response(ROUTE_LIMIT_BODY, {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "10" },
          });
        }
        return new Response(OPENAI_OK, { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
      now: () => new Date(clock.ms),
      sleep: async (ms: number) => { clock.ms += ms; },
      metrics: { ...noopMetrics, failover: (name: string, reason: string) => failovers.push({ app: name, reason }) },
      log: () => {},
    } as unknown as GatewayDeps;

    const gw = createGatewayApp(deps);
    const send = (sessionId: string) =>
      gw.request("http://gw.test/agents-codex/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.token}`,
          "content-type": "application/json",
          "user-agent": "codex_cli_rs/0.167.0",
          "session-id": sessionId,
        },
        body: JSON.stringify({ model: "gpt-6.2-sol", input: [] }),
      });

    // Request 1 (session 1): starts on a (lowest util), gets route_rate_limit_exceeded 429, immediately fails over to b.
    const res1 = await send("SYNTHETIC_FIXTURE-codex-s1");
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-ais-subscription-exhausted")).toBeNull();
    expect(seen).toEqual(["a", "b"]);
    expect(failovers).toEqual([{ app: "agents-codex", reason: "burst_rate_limit" }]);
    expect(refreshes).toBe(0);
    expect(autoResetCalls).toBe(0);
    expect((await affinity.lookup("codex", "agents-codex", "SYNTHETIC_FIXTURE-codex-s1")).member).toBe("b");

    // Request 2 (session 2 while a is still burst-held): skips a, lands on c (round-robin).
    seen.length = 0;
    const res2 = await send("SYNTHETIC_FIXTURE-codex-s2");
    expect(res2.status).toBe(200);
    expect(seen).toEqual(["c"]);

    // Request 3 (session 1 again): stays pinned on b even though a's hold expires and a has lower usage.
    aThrottled = false;
    clock.ms += 11_000;
    seen.length = 0;
    const res3 = await send("SYNTHETIC_FIXTURE-codex-s1");
    expect(res3.status).toBe(200);
    expect(seen).toEqual(["b"]);

    // Request 4 (session 3, new session after a's hold expired): round-robin picks a.
    seen.length = 0;
    const res4 = await send("SYNTHETIC_FIXTURE-codex-s3");
    expect(res4.status).toBe(200);
    expect(seen).toEqual(["a"]);
    await ledger.close();
  });

  test("Codex pool where every eligible member returns route_rate_limit_exceeded waits via waitForShortHold and serves 200", async () => {
    const clock = { ms: NOW.getTime() };
    const start = clock.ms;
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const app = codexPoolApp();
    await store.putApp(app);
    const token = generateToken();
    await store.addToken({ app: app.name, prefix: token.prefix, hash: token.hash, createdAt: NOW.toISOString() });

    const seen: string[] = [];
    const sleeps: number[] = [];
    const usage: Record<string, PoolUsage> = { a: live(10), b: live(20) };

    const deps = {
      store,
      ledger,
      affinity: new PoolAffinity(affinityConfigFromEnv({}), undefined, () => clock.ms),
      creds: {
        get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}` }),
        refreshAfter401: async () => { throw new Error("unused"); },
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p: string, id: string) => usage[id],
      poolMembers: async () => ["a", "b"],
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        const who = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer tok-", "");
        seen.push(who);
        if (clock.ms < start + 6_000) {
          return new Response(ROUTE_LIMIT_BODY, {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "6" },
          });
        }
        return new Response(OPENAI_OK, { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
      now: () => new Date(clock.ms),
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock.ms += ms;
      },
      metrics: noopMetrics,
      log: () => {},
    } as unknown as GatewayDeps;

    const gw = createGatewayApp(deps);
    const res = await gw.request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        "user-agent": "codex_cli_rs/0.167.0",
        "session-id": "SYNTHETIC_FIXTURE-codex-wait",
      },
      body: JSON.stringify({ model: "gpt-6.2-sol", input: [] }),
    });
    expect(res.status).toBe(200);
    expect(seen.slice(0, 2)).toEqual(["a", "b"]);
    expect(seen.length).toBe(3);
    expect(sleeps).toEqual([6_000]);
    expect(clock.ms).toBe(start + 6_000);
    await ledger.close();
  });

  test("new Codex sessions round-robin across eligible members with headroom while existing sessions stay pinned", async () => {
    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const app = codexPoolApp({ reservePercent: 90 });
    await store.putApp(app);
    const token = generateToken();
    await store.addToken({ app: app.name, prefix: token.prefix, hash: token.hash, createdAt: NOW.toISOString() });

    const seen: string[] = [];
    // a (10%), b (40%), c (95% >= reserve 90), d (60%), e (100% full)
    const usage: Record<string, PoolUsage> = {
      a: live(10),
      b: live(40),
      c: live(95),
      d: live(60),
      e: live(100),
    };
    const deps = {
      store,
      ledger,
      affinity: new PoolAffinity(affinityConfigFromEnv({}), undefined, () => NOW.getTime()),
      creds: {
        get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}` }),
        refreshAfter401: async () => { throw new Error("unused"); },
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p: string, id: string) => usage[id],
      poolMembers: async () => ["a", "b", "c", "d", "e"],
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        const who = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer tok-", "");
        seen.push(who);
        return new Response(OPENAI_OK, { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
    } as unknown as GatewayDeps;

    const gw = createGatewayApp(deps);
    const send = async (sessionId: string) => {
      const before = seen.length;
      const res = await gw.request("http://gw.test/agents-codex/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.token}`,
          "content-type": "application/json",
          "user-agent": "codex_cli_rs/0.167.0",
        },
        body: JSON.stringify({ model: "gpt-6.2-sol", input: [], prompt_cache_key: sessionId }),
      });
      expect(res.status).toBe(200);
      return seen[before]!;
    };

    // 4 new sessions round-robin across eligible members below reserve (a, b, d) and skip c (>=90%) and e (100%).
    expect(await send("SYNTHETIC_FIXTURE-rr-1")).toBe("a");
    expect(await send("SYNTHETIC_FIXTURE-rr-2")).toBe("b");
    expect(await send("SYNTHETIC_FIXTURE-rr-3")).toBe("d");
    expect(await send("SYNTHETIC_FIXTURE-rr-4")).toBe("a");

    // Existing sessions stay pinned to their assigned member even when a has the lowest utilisation.
    expect(await send("SYNTHETIC_FIXTURE-rr-2")).toBe("b");
    expect(await send("SYNTHETIC_FIXTURE-rr-3")).toBe("d");
    expect(await send("SYNTHETIC_FIXTURE-rr-2")).toBe("b");
    expect(seen.includes("c")).toBe(false);
    expect(seen.includes("e")).toBe(false);
    await ledger.close();
  });

  test("pickIdentity round-robin skips excluded and at/above-reserve members and preserves fallback when none have known headroom", async () => {
    const app = codexPoolApp({ reservePercent: 85 });
    const rr: PoolRoundRobinState = new Map();
    const readings: Record<string, PoolUsage | undefined> = {
      a: live(10),
      b: live(85), // at reserve -> skipped
      c: live(50),
      d: live(20),
    };
    const deps = {
      usageFor: async (_p: string, id: string) => readings[id],
      poolMembers: async () => ["a", "b", "c", "d"],
      now: () => NOW,
    };

    // Starts at lowest-util (a), then rotates through eligible members in pool order (c, d, a), skipping b.
    expect(await pickIdentity(app, deps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "a" });
    expect(await pickIdentity(app, deps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "c" });
    expect(await pickIdentity(app, deps, new Set(["d"]), undefined, false, undefined, rr)).toEqual({ identity: "a" });
    expect(await pickIdentity(app, deps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "c" });
    expect(await pickIdentity(app, deps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "d" });

    // Preferred (pinned) member stays put and does not advance the round-robin cursor.
    expect(await pickIdentity(app, deps, undefined, undefined, false, "c", rr)).toEqual({ identity: "c" });
    expect(await pickIdentity(app, deps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "a" });

    // When no member has known headroom below reserve, falls back to unknown usage.
    const noHeadroomReadings: Record<string, PoolUsage | undefined> = {
      a: live(90),
      b: undefined,
    };
    const fallbackDeps = {
      usageFor: async (_p: string, id: string) => noHeadroomReadings[id],
      poolMembers: async () => ["a", "b"],
      now: () => NOW,
    };
    expect(await pickIdentity(app, fallbackDeps, undefined, undefined, false, undefined, rr)).toEqual({ identity: "b" });
  });
});
