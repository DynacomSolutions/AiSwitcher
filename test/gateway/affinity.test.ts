import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCreditIdentities, resetCodexSettingsCache } from "../../src/gateway/codex-settings.ts";
import { resetGeminiSettingsCache } from "../../src/gateway/gemini-settings.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import {
  AFFINITY_DEFAULT_LOOKUP_MS,
  AFFINITY_DEFAULT_TTL_MINUTES,
  AFFINITY_KV_PREFIX,
  AFFINITY_L1_TRUST_MS,
  AFFINITY_MAX_ENTRIES,
  affinityConfigFromEnv,
  affinityFlagName,
  PoolAffinity,
  type AffinityConfig,
} from "../../src/gateway/affinity.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, PrometheusMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { pickIdentity } from "../../src/gateway/select.ts";
import { sessionKeyFromBodyTailWithSource } from "../../src/gateway/session-key.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";

/**
 * Pool session affinity. Owner rule: a conversation stays on its own member until that member cannot serve it. Then it moves to the
 * least-used eligible member and stays there. There is no balancing move. A new session goes to the least-used member.
 */
const NOW = new Date("2026-12-05T08:00:00.000Z");
const KV_BASE = "http://kv.example.invalid";
const live = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: NOW.toISOString() });
const sid = (n: number | string): string => `SYNTHETIC_FIXTURE-session-${n}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Shared store double (the HoardDB KV HTTP API) and clock.

function fakeKv(mode: { value: "ok" | "throw" | "hang"; failPut?: boolean } = { value: "ok" }) {
  const entries = new Map<string, { body: string; ttl: string | null }>();
  const ops: Array<{ method: string; key: string; ttl: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const key = decodeURIComponent(/\/values\/(.+)$/.exec(url.pathname)![1]!);
    ops.push({ method, key, ttl: url.searchParams.get("expiration_ttl") });
    if (mode.value === "throw") throw new TypeError("kv unreachable");
    if (mode.value === "hang") return new Promise<Response>(() => {});
    if (method === "GET") {
      const hit = entries.get(key);
      return hit ? new Response(hit.body, { headers: { "content-type": "application/json" } }) : new Response("not found", { status: 404 });
    }
    if (method === "PUT") {
      if (mode.failPut) return new Response("busy", { status: 503 });
      entries.set(key, { body: typeof init?.body === "string" ? init.body : "", ttl: url.searchParams.get("expiration_ttl") });
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: entries.delete(key) ? 200 : 404 });
  }) as unknown as typeof fetch;
  const client = new HoardKvClient({ baseUrl: KV_BASE, fetch: fetchImpl, log: () => {}, timeoutMs: 5_000 });
  return { client, entries, ops, mode };
}

const settle = (ms = 15): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function config(providers: GatewayProvider[], over: Partial<AffinityConfig> = {}): AffinityConfig {
  return { providers: new Set(providers), ttlMs: AFFINITY_DEFAULT_TTL_MINUTES * 60_000, lookupBudgetMs: AFFINITY_DEFAULT_LOOKUP_MS, ...over };
}

// ---------------------------------------------------------------------------------------------------------------------------------

describe("affinity flags", () => {
  test("codex is on by default when unset; every other provider flag is off by default", () => {
    const cfg = affinityConfigFromEnv({});
    expect([...cfg.providers]).toEqual(["codex"]);
    const affinity = new PoolAffinity(cfg);
    for (const p of GATEWAY_PROVIDERS) expect(affinity.enabled(p)).toBe(p === "codex");
    expect(cfg.ttlMs).toBe(6 * 3_600_000);
    expect(cfg.lookupBudgetMs).toBe(20);
  });

  test("codex default-on affinity can be disabled explicitly with 0, false, off or no", () => {
    for (const v of ["0", "false", "FALSE", "off", " no "]) {
      const cfg = affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CODEX: v });
      expect(cfg.providers.has("codex")).toBe(false);
    }
    for (const v of ["1", "true", "on", "yes", ""]) {
      const cfg = affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CODEX: v });
      expect(cfg.providers.has("codex")).toBe(true);
    }
  });

  test("each provider has its own flag that turns on that provider", () => {
    for (const p of GATEWAY_PROVIDERS) {
      const cfg = affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CODEX: "0", [affinityFlagName(p)]: "1" });
      expect([...cfg.providers]).toEqual([p]);
    }
    expect(affinityFlagName("gemini")).toBe("AIS_GATEWAY_AFFINITY_GEMINI");
  });

  test("only 1, true, on and yes turn a flag on; anything else is off", () => {
    for (const v of ["1", "true", "TRUE", "on", " yes "]) expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CLAUDE: v }).providers.has("claude")).toBe(true);
    for (const v of ["0", "false", "off", "", "maybe", "2"]) expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_CLAUDE: v }).providers.has("claude")).toBe(false);
  });

  test("the time to live and the lookup budget are config values; a bad value falls back to the default", () => {
    expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_TTL_MINUTES: "30", AIS_GATEWAY_AFFINITY_LOOKUP_MS: "5" })).toMatchObject({ ttlMs: 30 * 60_000, lookupBudgetMs: 5 });
    expect(affinityConfigFromEnv({ AIS_GATEWAY_AFFINITY_TTL_MINUTES: "abc", AIS_GATEWAY_AFFINITY_LOOKUP_MS: "-3" })).toMatchObject({ ttlMs: 360 * 60_000, lookupBudgetMs: 20 });
  });
});

describe("PoolAffinity store", () => {
  test("record then lookup answers from memory; the shared store holds a hashed key, the member and the TTL", async () => {
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    expect(a.record("claude", "pool-app", sid(1), "bob")).toBe(true);
    expect(await a.lookup("claude", "pool-app", sid(1))).toEqual({ member: "bob", failOpen: false });
    await settle();
    const [key, value] = [...kv.entries][0]!;
    expect(key.startsWith(`${AFFINITY_KV_PREFIX}claude:`)).toBe(true);
    expect(key).not.toContain(sid(1));
    expect(value.body).not.toContain(sid(1));
    expect(JSON.parse(value.body)).toMatchObject({ member: "bob" });
    expect(value.ttl).toBe(String(6 * 3600));
    expect(kv.ops.filter((o) => o.method === "GET")).toHaveLength(0);
  });

  test("the key depends on provider, app and session: another app or provider has its own pin", async () => {
    const a = new PoolAffinity(config(["claude", "codex"]), undefined, () => NOW.getTime());
    a.record("claude", "app-one", sid(1), "bob");
    expect((await a.lookup("claude", "app-one", sid(1))).member).toBe("bob");
    expect((await a.lookup("claude", "app-two", sid(1))).member).toBeUndefined();
    expect((await a.lookup("codex", "app-one", sid(1))).member).toBeUndefined();
    expect((await a.lookup("claude", "app-one", sid(2))).member).toBeUndefined();
  });

  test("a second replica reads the pin from the shared store", async () => {
    const kv = fakeKv();
    const one = new PoolAffinity(config(["gemini"]), kv.client, () => NOW.getTime());
    const two = new PoolAffinity(config(["gemini"]), kv.client, () => NOW.getTime());
    one.record("gemini", "pool-app", sid(1), "alice");
    await settle();
    expect(await two.lookup("gemini", "pool-app", sid(1))).toEqual({ member: "alice", failOpen: false, readAt: NOW.getTime() });
    expect(two.size).toBe(1);
  });

  test("the pin ends after the time to live without a served request, and a served request moves the end (sliding)", async () => {
    let t = NOW.getTime();
    const a = new PoolAffinity(config(["claude"], { ttlMs: 60 * 60_000 }), undefined, () => t);
    a.record("claude", "p", sid(1), "bob");
    t += 40 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
    a.record("claude", "p", sid(1), "bob"); // served again: the end moves
    t += 40 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
    t += 21 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBeUndefined();
  });

  test("a pin that stays is refreshed in the shared store when less than half of its TTL is left, after a read; a moved pin is written at once", async () => {
    let t = NOW.getTime();
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"], { ttlMs: 60 * 60_000 }), kv.client, () => t);
    a.record("claude", "p", sid(1), "bob");
    for (let i = 0; i < 5; i++) {
      t += 60_000;
      a.record("claude", "p", sid(1), "bob");
    }
    await settle();
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(1);
    expect(kv.ops.filter((o) => o.method === "GET")).toHaveLength(0);
    t += 30 * 60_000;
    a.record("claude", "p", sid(1), "bob");
    await settle();
    expect(kv.ops.filter((o) => o.method === "GET")).toHaveLength(1); // read first
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(2);
    a.record("claude", "p", sid(1), "alice");
    await settle();
    expect(kv.ops.filter((o) => o.method === "PUT")).toHaveLength(3);
  });

  test("a replica with an old pin never writes it over a newer pin: the stay path reads first and adopts the stored member", async () => {
    let t = NOW.getTime();
    const cfg = config(["claude"], { ttlMs: 180 * 60_000 });
    const kv = fakeKv();
    const a = new PoolAffinity(cfg, kv.client, () => t);
    const b = new PoolAffinity(cfg, kv.client, () => t);
    a.record("claude", "p", sid(1), "alice");
    await settle();
    t += 91 * 60_000;
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("alice"); // trust time passed: refreshed behind, the store still says alice
    await settle();
    t += 5_000;
    expect((await b.lookup("claude", "p", sid(1))).member).toBe("alice"); // cold replica reads the store
    b.record("claude", "p", sid(1), "bob"); // failover on replica b moves the pin
    await settle();
    t += 10_000; // replica a still trusts its memory (inside the 60 s trust time) and serves from alice
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("alice");
    a.record("claude", "p", sid(1), "alice"); // the write is due: it must read first
    await settle();
    const stored = [...kv.entries.values()].map((e) => JSON.parse(e.body) as { member: string });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.member).toBe("bob");
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob"); // adopted
  });

  test("a pin that another replica moved is adopted after the trust time, read in the background", async () => {
    let t = NOW.getTime();
    const kv = fakeKv();
    const one = new PoolAffinity(config(["claude"]), kv.client, () => t);
    const two = new PoolAffinity(config(["claude"]), kv.client, () => t);
    one.record("claude", "p", sid(1), "bob");
    await settle();
    expect((await two.lookup("claude", "p", sid(1))).member).toBe("bob");
    two.record("claude", "p", sid(1), "alice"); // failover on replica two
    await settle();
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("bob"); // still trusted
    t += AFFINITY_L1_TRUST_MS;
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("bob"); // answers at once, refreshes behind
    await settle();
    expect((await one.lookup("claude", "p", sid(1))).member).toBe("alice");
  });

  test("the request that starts a refresh never writes its older pin over the newer one (record with the pinned member)", async () => {
    let t = NOW.getTime();
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"]), kv.client, () => t);
    const b = new PoolAffinity(config(["claude"]), kv.client, () => t);
    a.record("claude", "p", sid(1), "alice");
    await settle();
    t += 1_000;
    expect((await b.lookup("claude", "p", sid(1))).member).toBe("alice");
    b.record("claude", "p", sid(1), "bob"); // alice could not serve on replica b
    await settle();
    t += AFFINITY_L1_TRUST_MS;
    const seen = await a.lookup("claude", "p", sid(1)); // answers alice at once and refreshes behind
    expect(seen.member).toBe("alice");
    await settle(); // the refresh lands while the request to alice runs
    expect(a.record("claude", "p", sid(1), "alice", seen.member)).toBe(true); // alice answered 2xx
    await settle();
    expect([...kv.entries.values()].map((e) => (JSON.parse(e.body) as { member: string }).member)).toEqual(["bob"]);
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
    // A real move (served by another member than the lookup said) still writes.
    a.record("claude", "p", sid(1), "carol", "bob");
    await settle();
    expect([...kv.entries.values()].map((e) => (JSON.parse(e.body) as { member: string }).member)).toEqual(["carol"]);
  });

  test("replicas that adopt a pin keep the stored write time, so rolling deploys under half a TTL apart still refresh the store", async () => {
    const ttl = 360 * 60_000;
    let t = NOW.getTime();
    const kv = fakeKv();
    const first = new PoolAffinity(config(["claude"]), kv.client, () => t);
    first.record("claude", "p", sid(1), "alice");
    await settle();
    t += 170 * 60_000;
    const second = new PoolAffinity(config(["claude"]), kv.client, () => t);
    expect((await second.lookup("claude", "p", sid(1))).member).toBe("alice");
    for (let i = 0; i < 170; i++) {
      t += 60_000;
      await second.lookup("claude", "p", sid(1));
      second.record("claude", "p", sid(1), "alice", "alice");
    }
    await settle();
    const third = new PoolAffinity(config(["claude"]), kv.client, () => t);
    expect((await third.lookup("claude", "p", sid(1))).member).toBe("alice");
    for (let i = 0; i < 21; i++) {
      t += 60_000;
      await third.lookup("claude", "p", sid(1));
      third.record("claude", "p", sid(1), "alice", "alice");
    }
    await settle();
    expect(t - NOW.getTime()).toBeGreaterThan(ttl); // more than one TTL since the first write
    const fourth = new PoolAffinity(config(["claude"]), kv.client, () => t);
    expect((await fourth.lookup("claude", "p", sid(1))).member).toBe("alice"); // the store still holds the pin
  });

  test("a store slower than the lookup budget: the first lookup fails open, the late 'missing' makes the next one a clean miss", async () => {
    let calls = 0;
    const slow = new HoardKvClient({
      baseUrl: KV_BASE,
      log: () => {},
      fetch: (async () => {
        calls++;
        await settle(40);
        return new Response("nf", { status: 404 });
      }) as unknown as typeof fetch,
    });
    const a = new PoolAffinity(config(["claude"], { lookupBudgetMs: 5 }), slow, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    await settle(80);
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: false }); // a clean miss: the caller may pin
    expect(calls).toBe(2); // the live marker does not skip the read; it is late again, so it is the clean miss
    expect(a.record("claude", "p", sid(1), "bob")).toBe(true);
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ member: "bob", failOpen: false });
  });

  test("a live miss marker still reads the store: a pin that another replica wrote since is adopted, never written over; an always-slow store still gets the clean miss", async () => {
    const stored = new Map<string, string>();
    let delay = 40;
    let gets = 0;
    const client = new HoardKvClient({
      baseUrl: KV_BASE,
      log: () => {},
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const key = decodeURIComponent(/\/values\/(.+)$/.exec(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname)![1]!);
        if ((init?.method ?? "GET") === "PUT") {
          stored.set(key, typeof init?.body === "string" ? init.body : "");
          return new Response(null, { status: 200 });
        }
        gets++;
        await settle(delay);
        const hit = stored.get(key);
        return hit ? new Response(hit, { headers: { "content-type": "application/json" } }) : new Response("nf", { status: 404 });
      }) as unknown as typeof fetch,
    });
    const a = new PoolAffinity(config(["claude"], { lookupBudgetMs: 5 }), client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    await settle(80); // the late "missing" answer set the 30 s marker
    // Another replica pins the session now.
    const other = new PoolAffinity(config(["claude"]), client, () => NOW.getTime());
    other.record("claude", "p", sid(1), "bob");
    await settle();
    expect(stored.size).toBe(1);
    delay = 0; // the store answers in time now
    const found = await a.lookup("claude", "p", sid(1));
    expect(found).toEqual({ member: "bob", failOpen: false, readAt: NOW.getTime() }); // the real pin, not a clean miss
    expect(a.record("claude", "p", sid(1), "bob", found.member)).toBe(true); // the pinned member served: the pin stays and nothing is written over it
    await settle();
    expect([...stored.values()].map((v) => (JSON.parse(v) as { member: string }).member)).toEqual(["bob"]);
    // A store that is always slow still gives the clean miss while the marker lives, and the read happens each time (the budget is paid).
    delay = 40;
    const b = new PoolAffinity(config(["claude"], { lookupBudgetMs: 5 }), client, () => NOW.getTime());
    const getsBefore = gets;
    expect(await b.lookup("claude", "p", sid(9))).toEqual({ failOpen: true });
    await settle(80);
    expect(await b.lookup("claude", "p", sid(9))).toEqual({ failOpen: false });
    expect(gets - getsBefore).toBe(2);
  });

  test("a failed refresh write does not count as written: the background read sets the write time from the stored pin, so the pin is written again in time", async () => {
    const ttl = 60 * 60_000;
    let t = NOW.getTime();
    const mode = { value: "ok" as const, failPut: false };
    const kv = fakeKv(mode);
    const a = new PoolAffinity(config(["claude"], { ttlMs: ttl }), kv.client, () => t);
    a.record("claude", "p", sid(1), "bob");
    await settle();
    const storedAt = () => (JSON.parse([...kv.entries.values()][0]!.body) as { at: number }).at;
    expect(storedAt()).toBe(NOW.getTime());
    t += 31 * 60_000;
    mode.failPut = true;
    a.record("claude", "p", sid(1), "bob", "bob"); // half a TTL is gone: the stay path reads, then the write fails
    await settle();
    expect(storedAt()).toBe(NOW.getTime()); // the store still holds the old write time
    mode.failPut = false;
    t += 60_000;
    await a.lookup("claude", "p", sid(1)); // the trust time is over: the background read sets the write time from the store
    await settle();
    t += 60_000;
    a.record("claude", "p", sid(1), "bob", "bob");
    await settle();
    expect(storedAt()).toBe(t); // written again; before the fix the next write came a half TTL after the failed one, after the stored pin had expired
  });

  test("a failing store is fail-open: the lookup says so, and a pin in memory still answers", async () => {
    const kv = fakeKv({ value: "throw" });
    const a = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    expect(a.size).toBe(0);
    expect(a.record("claude", "p", sid(1), "bob")).toBe(true); // a caller that served a request whose lookup was clean
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ member: "bob", failOpen: false });
  });

  test("a missing key (404) is not an error: no pin and no fail-open", async () => {
    const kv = fakeKv();
    const a = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: false });
  });

  test("a store that answers 500 is an error, not a missing pin", async () => {
    const client = new HoardKvClient({ baseUrl: KV_BASE, fetch: (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch, log: () => {} });
    const a = new PoolAffinity(config(["claude"]), client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
  });

  test("a store that hangs costs the request at most the lookup budget; a late answer is kept in memory", async () => {
    const kv = fakeKv({ value: "hang" });
    const a = new PoolAffinity(config(["claude"], { lookupBudgetMs: 15 }), kv.client, () => NOW.getTime());
    const t0 = performance.now();
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    expect(performance.now() - t0).toBeLessThan(250);
    // A slow but working store: the late answer is adopted.
    const slow = new HoardKvClient({
      baseUrl: KV_BASE,
      log: () => {},
      fetch: (async () => {
        await settle(40);
        return new Response(JSON.stringify({ member: "alice", at: NOW.getTime() }), { headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const b = new PoolAffinity(config(["claude"], { lookupBudgetMs: 5 }), slow, () => NOW.getTime());
    expect(await b.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    await settle(80);
    expect(await b.lookup("claude", "p", sid(1))).toEqual({ member: "alice", failOpen: false });
  });

  test("a store client that throws never reaches the caller", async () => {
    const broken = { getJson: async () => { throw new Error("boom"); }, getJsonResult: async () => { throw new Error("boom"); }, putJson: () => { throw new Error("boom"); } } as unknown as HoardKvClient;
    const a = new PoolAffinity(config(["claude"]), broken, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    expect(a.record("claude", "p", sid(1), "bob")).toBe(true); // the write error is swallowed, memory has the pin
    expect((await a.lookup("claude", "p", sid(1))).member).toBe("bob");
  });

  test("memory is bounded and drops the least recently used pin first", async () => {
    const a = new PoolAffinity(config(["claude"]), undefined, () => NOW.getTime());
    for (let i = 0; i < AFFINITY_MAX_ENTRIES; i++) a.record("claude", "p", sid(i), "bob");
    expect((await a.lookup("claude", "p", sid(0))).member).toBe("bob"); // use moves it to the young end
    a.record("claude", "p", sid("new"), "bob");
    expect(a.size).toBe(AFFINITY_MAX_ENTRIES);
    expect((await a.lookup("claude", "p", sid(0))).member).toBe("bob");
    expect((await a.lookup("claude", "p", sid(1))).member).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe("pickIdentity with a preferred member", () => {
  const pool = (over: Partial<GatewayApp> = {}): GatewayApp => ({
    name: "a", owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over,
  });
  const depsFor = (readings: Record<string, PoolUsage | undefined>, loggedOut: string[] = []) => ({
    usageFor: async (_p: string, id: string) => readings[id],
    poolMembers: async () => Object.keys(readings),
    creds: { loggedOut: async (_p: string, id: string) => loggedOut.includes(id) } as unknown as NonNullable<GatewayDeps["creds"]>,
  });

  test("the preferred member stays although another member has more headroom", async () => {
    const d = depsFor({ alice: live(10), bob: live(60) });
    expect(await pickIdentity(pool(), d)).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a preferred member at the reserve moves to the least-used member", async () => {
    const d = depsFor({ alice: live(40), bob: live(90) });
    expect(await pickIdentity(pool({ reservePercent: 90 }), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool({ reservePercent: 95 }), d, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a full preferred member stays only when the call allows a full member", async () => {
    const d = depsFor({ alice: live(40), bob: live(100) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("a full preferred member moves while another member is below the reserve, and stays only when none is (allowFull)", async () => {
    const d = depsFor({ alice: live(40), bob: live(100) });
    expect(await pickIdentity(pool(), d, undefined, undefined, true, "bob")).toEqual({ identity: "alice" }); // allowFull is not a reason to stay while plan room exists
    const none = depsFor({ alice: live(100), bob: live(100) });
    expect(await pickIdentity(pool(), none, undefined, undefined, true, "bob")).toEqual({ identity: "bob" });
    expect(await pickIdentity(pool(), none, undefined, undefined, false, "bob")).toEqual({ reject: "no-headroom" });
  });

  test("Gemini credits: a full pinned member keeps spending credits only when no member has plan room", async () => {
    const dir = mkdtempSync(join(tmpdir(), "affinity-gemini-"));
    const file = join(dir, "gateway-gemini.json");
    writeFileSync(file, JSON.stringify({ enabledCreditTypes: ["GOOGLE_ONE_AI"] }));
    const saved = process.env.AIS_GATEWAY_GEMINI_SETTINGS;
    process.env.AIS_GATEWAY_GEMINI_SETTINGS = file;
    resetGeminiSettingsCache();
    try {
      const withCredits = (u: number): PoolUsage => ({ ...live(u), extraUsage: { available: true } as PoolUsage["extraUsage"] });
      const gem = pool({ provider: "gemini", style: "gemini" });
      // Bob is full and has credits; alice has plan room: the session moves to alice.
      expect(await pickIdentity(gem, depsFor({ alice: live(40), bob: withCredits(100) }), undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
      // Every member is full: bob stays and spends its credits.
      expect(await pickIdentity(gem, depsFor({ alice: live(100), bob: withCredits(100) }), undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
      // Bob is full with no credits and alice is full too: bob is refused.
      expect(await pickIdentity(gem, depsFor({ alice: live(100), bob: live(100) }), undefined, undefined, false, "bob")).toEqual({ reject: "no-headroom" });
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_SETTINGS;
      else process.env.AIS_GATEWAY_GEMINI_SETTINGS = saved;
      resetGeminiSettingsCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Codex credits: only a listed identity spends credits when full, and only when no member has plan room", async () => {
    const dir = mkdtempSync(join(tmpdir(), "affinity-codex-"));
    const file = join(dir, "gateway-codex.json");
    writeFileSync(file, JSON.stringify({ creditIdentities: ["bob"] }));
    const saved = process.env.AIS_GATEWAY_CODEX_SETTINGS;
    process.env.AIS_GATEWAY_CODEX_SETTINGS = file;
    resetCodexSettingsCache();
    try {
      const withCredits = (u: number): PoolUsage => ({ ...live(u), extraUsage: { available: true } as PoolUsage["extraUsage"] });
      const codex = pool({ provider: "codex", style: "openai" });
      // A listed member with credits is not used while another member has plan room.
      expect(await pickIdentity(codex, depsFor({ alice: live(40), bob: withCredits(100) }))).toEqual({ identity: "alice" });
      // Every member is full: the listed member with credits serves.
      expect(await pickIdentity(codex, depsFor({ alice: live(100), bob: withCredits(100) }))).toEqual({ identity: "bob" });
      // A member that is not listed never spends its credits.
      expect(await pickIdentity(codex, depsFor({ alice: withCredits(100), carol: withCredits(100) }))).toEqual({ reject: "no-headroom" });
      // A listed member with no credits available stays refused.
      expect(await pickIdentity(codex, depsFor({ alice: live(100), bob: live(100) }))).toEqual({ reject: "no-headroom" });
      // A pin: a full listed identity with credits serves; an unlisted one is refused at the reserve.
      const pin = (identity: string) => pool({ provider: "codex", style: "openai", target: { kind: "pin", identity } });
      expect(await pickIdentity(pin("bob"), depsFor({ bob: withCredits(100) }))).toEqual({ identity: "bob" });
      expect(await pickIdentity(pin("carol"), depsFor({ carol: withCredits(100) }))).toEqual({ reject: "reserve" });
      // Credits never cover a member that is over the reserve but not full.
      expect(await pickIdentity(pool({ provider: "codex", style: "openai", reservePercent: 90 }), depsFor({ bob: withCredits(95) }))).toEqual({ reject: "no-headroom" });
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_CODEX_SETTINGS;
      else process.env.AIS_GATEWAY_CODEX_SETTINGS = saved;
      resetCodexSettingsCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Codex credit setting: a malformed value allows no identity", () => {
    expect(parseCreditIdentities({ creditIdentities: [" bob ", "bob", "", 3, "alice"] })).toEqual(["bob", "alice"]);
    expect(parseCreditIdentities({ creditIdentities: "bob" })).toEqual([]);
    expect(parseCreditIdentities(null)).toEqual([]);
  });

  test("a held (excluded) preferred member moves; the list of the others decides", async () => {
    const d = depsFor({ alice: live(40), bob: live(5), carol: live(20) });
    expect(await pickIdentity(pool(), d, new Set(["bob"]), undefined, false, "bob")).toEqual({ identity: "carol" });
  });

  test("a logged-out preferred member moves", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) }, ["bob"]);
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("a preferred name that is no longer a pool member is ignored", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "dave")).toEqual({ identity: "bob" });
  });

  test("a preferred member with no fresh figure stays only while no other member has a known figure below the reserve", async () => {
    const d = depsFor({ alice: live(10), bob: undefined });
    expect(await pickIdentity(pool(), d)).toEqual({ identity: "alice" });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
    const stale = depsFor({ alice: live(10), bob: { ...live(5), stale: true } });
    expect(await pickIdentity(pool(), stale, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
    const noOneKnown = depsFor({ alice: undefined, bob: { ...live(5), stale: true } });
    expect(await pickIdentity(pool(), noOneKnown, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
    const othersFull = depsFor({ alice: live(100), bob: undefined });
    expect(await pickIdentity(pool(), othersFull, undefined, undefined, false, "bob")).toEqual({ identity: "bob" });
  });

  test("a full window of another model does not move the member; a full window of this model does", async () => {
    const withFable = (fable: number): PoolUsage => ({
      status: "live", maxUtilization: 20, capturedAt: NOW.toISOString(),
      windows: [{ label: "seven-day", utilization: 20 }, { label: "seven-day (Fable)", model: "Fable", utilization: fable }],
    });
    const d = depsFor({ alice: withFable(10), bob: withFable(100) });
    expect(await pickIdentity(pool(), d, undefined, "claude-opus-5-5", false, "bob")).toEqual({ identity: "bob" });
    expect(await pickIdentity(pool(), d, undefined, "claude-fable-5-2", false, "bob")).toEqual({ identity: "alice" });
  });

  test("a pinned app ignores the preference", async () => {
    const d = depsFor({ alice: live(10), bob: live(10) });
    expect(await pickIdentity(pool({ target: { kind: "pin", identity: "alice" } }), d, undefined, undefined, false, "bob")).toEqual({ identity: "alice" });
  });

  test("property: with a preference, the pick is either the preferred member (when it passes the normal test alone) or exactly the normal pick", async () => {
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const names = ["a", "b", "c", "d"];
    for (let i = 0; i < 300; i++) {
      const readings: Record<string, PoolUsage | undefined> = {};
      for (const n of names) readings[n] = rnd(5) === 0 ? undefined : live(rnd(101));
      const reserve = 50 + rnd(51);
      const app = pool({ reservePercent: reserve });
      const exclude = rnd(3) === 0 ? new Set([names[rnd(4)]!]) : undefined;
      const prefer = names[rnd(4)]!;
      const d = depsFor(readings);
      const plain = await pickIdentity(app, d, exclude);
      const withPref = await pickIdentity(app, d, exclude, undefined, false, prefer);
      const below = (n: string): boolean => readings[n] !== undefined && readings[n]!.maxUtilization! < Math.min(reserve, 99.999);
      const roomElsewhere = names.some((n) => n !== prefer && !exclude?.has(n) && below(n));
      const preferredOk = !exclude?.has(prefer) && (readings[prefer] === undefined ? !roomElsewhere : below(prefer));
      if ("identity" in withPref && withPref.identity === prefer && preferredOk) continue;
      expect(withPref).toEqual(plain);
    }
  });

  test("no preference: the answer is the normal pick (flag-off path)", async () => {
    const d = depsFor({ alice: live(40), bob: live(5) });
    expect(await pickIdentity(pool(), d, undefined, undefined, false, undefined)).toEqual(await pickIdentity(pool(), d));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The gateway app, one provider at a time.

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Spec {
  provider: GatewayProvider;
  style: ApiStyle;
  path: string;
  answer: string;
  /** How this client sends its session id (and nothing else when `id` is undefined). */
  request(id: string | undefined): { headers?: Record<string, string>; body: Record<string, unknown> };
}

const OPENAI_ANSWER = '{"model":"m-synthetic","usage":{"prompt_tokens":3,"completion_tokens":2}}';
let savedLocalLlmUrl: string | undefined;
beforeAll(() => {
  savedLocalLlmUrl = process.env.AIS_LOCAL_LLM_URL;
  process.env.AIS_LOCAL_LLM_URL = "http://localllm.example.invalid:8080/v1";
});
afterAll(() => {
  if (savedLocalLlmUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedLocalLlmUrl;
});
const ANTHROPIC_ANSWER = '{"model":"m-synthetic","usage":{"input_tokens":3,"output_tokens":2}}';
const GEMINI_ANSWER = `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 }, modelVersion: "m-synthetic" } })}\n\n`;
const geminiEnvelope = (request: Record<string, unknown>) => ({ project: "SYNTHETIC_FIXTURE-project-x", requestId: "r", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], ...request }, model: "models/m-synthetic", userAgent: "x", requestType: "agent" });
const header = (name: string) => (id: string | undefined) => ({ ...(id ? { headers: { [name]: id } } : {}), body: {} as Record<string, unknown> });

const SPECS: Spec[] = [
  { provider: "claude", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { model: "m-synthetic", max_tokens: 1 } }) },
  { provider: "codex", style: "openai", path: "/v1/responses", answer: OPENAI_ANSWER, request: (id) => ({ ...(id ? { headers: { "session-id": id } } : {}), body: { model: "m-synthetic", input: [] } }) },
  {
    provider: "opencode", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER,
    request: (id) => ({
      ...(id ? { headers: { "x-opencode-session-id": id, "x-session-id": sid(0), "x-opencode-session": sid(0) } } : {}),
      body: { model: "m-synthetic", messages: [] },
    }),
  },
  { provider: "grok", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-grok-conv-id")(id), body: { model: "m-synthetic", messages: [] } }) },
  { provider: "kimi", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { model: "m-synthetic", max_tokens: 1 } }) },
  { provider: "zai", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { model: "m-synthetic", max_tokens: 1 } }) },
  { provider: "subq", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-session-id")(id), body: { model: "m-synthetic", messages: [] } }) },
  { provider: "bedrock", style: "anthropic", path: "/model/m-synthetic/invoke", answer: ANTHROPIC_ANSWER, request: (id) => ({ ...(id ? { headers: { "x-claude-code-session-id": id } } : {}), body: { anthropic_version: "bedrock-2023-05-31", max_tokens: 1 } }) },
  { provider: "gemini", style: "gemini", path: "/v1internal:generateContent", answer: GEMINI_ANSWER, request: (id) => ({ body: geminiEnvelope(id ? { sessionId: id } : {}) }) },
  { provider: "grokbuild", style: "cursor", path: "/agent.v1.AgentService/RunSSE", answer: '{"tokenUsage":{"inputTokens":2,"outputTokens":1}}', request: (id) => ({ ...(id ? { headers: { "x-request-id": id } } : {}), body: { requestId: id ?? "req" } }) },
  { provider: "localllm", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-session-id")(id), body: { model: "m-synthetic", messages: [] } }) },
  { provider: "basalt", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-session-id")(id), body: { model: "m-synthetic", messages: [] } }) },
];

const CLAUDE_QUOTA = (): Response => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"synthetic"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "3600", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": "1796461200" } });
const GEMINI_QUOTA = (): Response => new Response(JSON.stringify({ error: { code: 429, message: "m", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } }] } }), { status: 429, headers: { "content-type": "application/json" } });

interface HarnessOptions {
  /** Providers whose affinity flag is on. */
  flags?: GatewayProvider[];
  usage: Record<string, number>;
  members?: string[];
  kv?: HoardKvClient;
  reserve?: number;
  loggedOut?: string[];
  by?: (member: string) => Response;
  throwingAffinity?: boolean;
  /** A clock that the test moves (milliseconds). Default: the fixed `NOW`. */
  clock?: { t: number };
  sleep?: (ms: number) => Promise<void>;
  /** A member whose credential fails with a short error (a short hold) while this returns true. */
  credFail?: (member: string) => boolean;
}

function harness(spec: Spec, opts: HarnessOptions) {
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const usage = { ...opts.usage };
  const outcomes: Array<{ app: string; provider: string; outcome: string }> = [];
  const metrics: GatewayMetrics = { ...noopMetrics, affinity: (app, provider, outcome) => void outcomes.push({ app, provider, outcome }) };
  const affinity = new PoolAffinity(config(opts.flags ?? []), opts.kv, () => opts.clock?.t ?? NOW.getTime());
  const app: GatewayApp = { name: "pool-app", owner: "o", namespace: "agents", consumer: "agents", provider: spec.provider, style: spec.style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...(opts.reserve ? { reservePercent: opts.reserve } : {}) };
  const t = generateToken();
  let ready: Promise<void> | undefined;
  /** Each request starts 6 s later: past the 5 s memo of a fresh Gemini reading, so the next request reads the changed usage. */
  let tick = 0;
  const setup = async () => {
    await store.putApp(app);
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  };
  const deps = {
    store,
    ledger,
    affinity: opts.throwingAffinity ? ({ enabled: () => true, lookup: async () => { throw new Error("boom"); }, record: () => { throw new Error("boom"); } } as unknown as PoolAffinity) : affinity,
    creds: {
      get: async (_p: string, identity: string) => (opts.credFail?.(identity) ? Promise.reject(new GatewayCredentialError("refresh-failed", spec.provider, identity)) : { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-project-${identity}`, region: "eu-west-1" }),
      loggedOut: async (_p: string, identity: string) => (opts.loggedOut ?? []).includes(identity),
    } as unknown as GatewayDeps["creds"],
    usageFor: async (_p: string, id: string) => ({ ...live(usage[id] ?? 50), capturedAt: deps.now().toISOString() }),
    poolMembers: async () => opts.members ?? ["alice", "bob"],
    fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
      const member = /tok-(\w+?)-SYNTHETIC/.exec(new Headers(init?.headers).get("authorization") ?? "")?.[1] ?? "";
      if (opts.by) return opts.by(member);
      return new Response(spec.answer, { headers: { "content-type": spec.provider === "gemini" ? "text/event-stream" : "application/json" } });
    }) as unknown as typeof fetch,
    now: () => (opts.clock ? new Date(opts.clock.t) : new Date(NOW.getTime() + tick)),
    metrics,
    log: () => {},
    sleep: opts.sleep ?? (async () => {}),
  } as unknown as GatewayDeps;
  const gateway = createGatewayApp(deps);
  return {
    affinity,
    outcomes,
    rows: store.written,
    setUsage(next: Record<string, number>) {
      for (const k of Object.keys(usage)) delete usage[k];
      Object.assign(usage, next);
    },
    /** One request. Returns the member that the ledger names for it. */
    async send(id: string | undefined): Promise<string> {
      ready ??= setup();
      await ready;
      tick += 6_000;
      const r = spec.request(id);
      const before = store.written.length;
      const cliUa =
        spec.provider === "claude"
          ? "claude-cli/2.1.321"
          : spec.provider === "codex"
            ? "codex_cli_rs/0.167.0"
            : spec.provider === "gemini"
              ? "antigravity/cli/1.5.20"
              : spec.provider === "grok"
                ? "grok-shell/1.0.79"
                : spec.provider === "kimi"
                  ? "kimi-code-cli/0.26.0"
                  : undefined;
      const res = await gateway.request(`http://gw.test/${app.name}${spec.path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", ...(cliUa ? { "user-agent": cliUa } : {}), ...r.headers },
        body: JSON.stringify(r.body),
      });
      await res.arrayBuffer();
      await ledger.flush();
      const last = store.written.at(-1);
      expect(store.written.length).toBeGreaterThan(before);
      return last!.identity;
    },
  };
}

describe("every provider: one account per conversation until it cannot serve", () => {
  test("the table covers every gateway provider", () => {
    expect(new Set(SPECS.map((s) => s.provider))).toEqual(new Set(GATEWAY_PROVIDERS));
  });

  for (const spec of SPECS) {
    test(`${spec.provider}: a new session takes the least-used member, stays when the other has more headroom, moves only when its member is full, and stays there`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 30, bob: 5 } });
      expect(await h.send(sid(1))).toBe("bob"); // new: the least-used member
      h.setUsage({ alice: 5, bob: 30 }); // the other member now has more headroom
      expect(await h.send(sid(1))).toBe("bob"); // stays: no balancing move
      expect(await h.send(sid(2))).toBe("alice"); // a new session goes to the least-used member
      expect(await h.send(sid(1))).toBe("bob"); // two sessions on two members, each unmoved
      h.setUsage({ alice: 100, bob: 30 }); // alice cannot serve
      expect(await h.send(sid(2))).toBe("bob"); // moves to the least-used eligible member
      h.setUsage({ alice: 1, bob: 40 }); // alice is empty again
      expect(await h.send(sid(2))).toBe("bob"); // stays after the move
      expect(h.rows.map((r) => r.identity)).toEqual(["bob", "bob", "alice", "bob", "bob", "bob"]);
      expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit", "new", "hit", "repin", "hit"]);
      expect(h.outcomes.every((o) => o.app === "pool-app" && o.provider === spec.provider)).toBe(true);
      // Two sessions on one member is allowed.
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(1))).member).toBe("bob");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(2))).member).toBe("bob");
    });

    test(`${spec.provider}: flag off gives exactly the old picks and no affinity metric`, async () => {
      const h = harness(spec, { flags: [], usage: { alice: 30, bob: 5 } });
      expect(await h.send(sid(1))).toBe("bob");
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(sid(1))).toBe("alice"); // the least-used member again, as before this feature
      h.setUsage({ alice: 30, bob: 5 });
      expect(await h.send(sid(1))).toBe("bob");
      expect(h.outcomes).toEqual([]);
      expect(h.affinity.size).toBe(0);
    });

    test(`${spec.provider}: the flag of another provider does not turn it on`, async () => {
      const other = GATEWAY_PROVIDERS.find((p) => p !== spec.provider)!;
      const h = harness(spec, { flags: [other], usage: { alice: 30, bob: 5 } });
      await h.send(sid(1));
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(sid(1))).toBe("alice");
      expect(h.outcomes).toEqual([]);
    });

    test(`${spec.provider}: a request with no session key takes the old pick and is never pinned`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 30, bob: 5 } });
      expect(await h.send(undefined)).toBe("bob");
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(undefined)).toBe("alice");
      expect(h.outcomes).toEqual([]);
      expect(h.affinity.size).toBe(0);
    });

    test(`${spec.provider}: the ledger identity is the pinned member`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 5, bob: 30 } });
      const served = await h.send(sid(7));
      expect(served).toBe("alice");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(7))).member).toBe(served);
      h.setUsage({ alice: 100, bob: 30 });
      const moved = await h.send(sid(7));
      expect(moved).toBe("bob");
      expect((await h.affinity.lookup(spec.provider, "pool-app", sid(7))).member).toBe(moved);
      expect(h.rows.at(-1)).toMatchObject({ identity: moved, sessionKey: sid(7), status: "ok" });
    });
  }
});

describe("affinity rules in the gateway app", () => {
  const claude = SPECS.find((s) => s.provider === "claude")!;
  const gemini = SPECS.find((s) => s.provider === "gemini")!;

  test("the member answers a quota 429: the request fails over, the pin moves to the member that served, and it stays after the hold", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" ? CLAUDE_QUOTA() : new Response(ANTHROPIC_ANSWER, { headers: { "content-type": "application/json" } })) });
    expect(await h.send(sid(1))).toBe("alice"); // bob is least used, answers 429, alice serves
    expect(h.rows.at(-1)!.identity).toBe("alice");
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new"]);
    h.setUsage({ alice: 60, bob: 1 });
    expect(await h.send(sid(1))).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
  });

  test("a pinned member that answers a quota 429 mid-session moves the pin to the member that finally served", async () => {
    let bobBlocked = false;
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" && bobBlocked ? CLAUDE_QUOTA() : new Response(ANTHROPIC_ANSWER, { headers: { "content-type": "application/json" } })) });
    expect(await h.send(sid(1))).toBe("bob");
    bobBlocked = true;
    expect(await h.send(sid(1))).toBe("alice");
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "repin"]);
  });

  test("a logged-out pinned member moves the session, and it does not move back when the login returns", async () => {
    const loggedOut: string[] = [];
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, loggedOut });
    expect(await h.send(sid(1))).toBe("bob");
    loggedOut.push("bob");
    expect(await h.send(sid(1))).toBe("alice");
    loggedOut.length = 0;
    expect(await h.send(sid(1))).toBe("alice");
  });

  test("the reserve of the app moves a pinned member, as the normal pick does", async () => {
    const h = harness(gemini, { flags: ["gemini"], reserve: 90, usage: { alice: 40, bob: 10 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 40, bob: 91 });
    expect(await h.send(sid(1))).toBe("alice");
    h.setUsage({ alice: 80, bob: 10 });
    expect(await h.send(sid(1))).toBe("alice"); // no move back to the member with more headroom
    h.setUsage({ alice: 89, bob: 10 });
    expect(await h.send(sid(1))).toBe("alice"); // still under the reserve
  });

  test("Gemini: a member that Google refuses for quota is held, the session moves to the member that serves and stays there", async () => {
    const ok = () => new Response(GEMINI_ANSWER, { headers: { "content-type": "text/event-stream" } });
    let bobOut = false;
    const h = harness(gemini, { flags: ["gemini"], usage: { alice: 30, bob: 5 }, by: (m) => (m === "bob" && bobOut ? GEMINI_QUOTA() : ok()) });
    expect(await h.send(sid(1))).toBe("bob");
    bobOut = true;
    expect(await h.send(sid(1))).toBe("alice");
    bobOut = false; // the member answers again, but the session does not go back (no balancing move)
    h.setUsage({ alice: 60, bob: 1 });
    expect(await h.send(sid(1))).toBe("alice");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "repin", "hit"]);
  });

  test("the store failing never fails the request: the normal pick serves, no pin is written, and the outcome is fail_open", async () => {
    const kv = fakeKv({ value: "throw" });
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("alice"); // no pin was recorded: the normal pick
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["fail_open", "fail_open"]);
    expect(h.affinity.size).toBe(0);
    expect(kv.entries.size).toBe(0);
  });

  for (const failure of ["throw", "hang"] as const) {
    test(`a cold replica whose store ${failure === "throw" ? "fails" : "hangs"} serves by the normal pick, writes nothing over the real pin, and goes back to the pinned member when the store answers`, async () => {
      const kv = fakeKv();
      const one = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 30 }, kv: kv.client });
      expect(await one.send(sid(1))).toBe("alice");
      await settle();
      const two = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
      kv.mode.value = failure;
      const t0 = performance.now();
      expect(await two.send(sid(1))).toBe("bob"); // the normal pick: bob is the least used
      expect(performance.now() - t0).toBeLessThan(1_000);
      expect(two.outcomes.map((o) => o.outcome)).toEqual(["fail_open"]);
      expect(two.affinity.size).toBe(0);
      await settle();
      expect([...kv.entries.values()].map((e) => (JSON.parse(e.body) as { member: string }).member)).toEqual(["alice"]);
      kv.mode.value = "ok";
      expect(await two.send(sid(1))).toBe("alice"); // the store says alice again
      expect(two.outcomes.map((o) => o.outcome)).toEqual(["fail_open", "hit"]);
    });
  }

  test("an affinity module that throws never fails the request", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, throwingAffinity: true });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("alice"); // the old pick
  });

  test("a second replica with the shared store keeps the session on its member", async () => {
    const kv = fakeKv();
    const one = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 }, kv: kv.client });
    const two = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 30 }, kv: kv.client });
    expect(await one.send(sid(1))).toBe("bob");
    await settle();
    expect(await two.send(sid(1))).toBe("bob"); // replica two has more headroom on alice, but the session is pinned to bob
    expect(two.outcomes.map((o) => o.outcome)).toEqual(["hit"]);
  });

  test("the preferred member cannot serve inside the trust window: the store is read and the stored pin of another replica is preferred, not a third member", async () => {
    const kv = fakeKv();
    const members = ["alice", "bob", "carol"];
    const one = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 40, carol: 50 }, members, kv: kv.client });
    expect(await one.send(sid(1))).toBe("alice");
    await settle();
    const two = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 40, carol: 50 }, members, kv: kv.client });
    expect(await two.send(sid(1))).toBe("alice"); // replica two now holds alice in memory
    const other = new PoolAffinity(config(["claude"]), kv.client, () => NOW.getTime());
    other.record("claude", "pool-app", sid(1), "bob"); // a third replica moved the pin to bob
    await settle();
    two.setUsage({ alice: 100, bob: 40, carol: 1 }); // alice cannot serve; carol is the least used
    expect(await two.send(sid(1))).toBe("bob"); // not carol
    expect(two.outcomes.map((o) => o.outcome)).toEqual(["hit", "hit"]); // the stored pin (bob) is the pin of this request
    expect((await two.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("bob");
  });

  test("a rejected request (no member has headroom) pins nothing", async () => {
    const h = harness(claude, { flags: ["claude"], reserve: 90, usage: { alice: 100, bob: 100 } });
    await h.send(sid(1));
    expect(h.rows.at(-1)).toMatchObject({ status: "rejected", identity: "-" });
    expect(h.affinity.size).toBe(0);
    expect(h.outcomes).toEqual([]);
  });

  test("two apps with the same session id are pinned apart", async () => {
    const h = harness(claude, { flags: ["claude"], usage: { alice: 30, bob: 5 } });
    await h.send(sid(1));
    expect((await h.affinity.lookup("claude", "pool-app", sid(1))).member).toBe("bob");
    expect((await h.affinity.lookup("claude", "other-app", sid(1))).member).toBeUndefined();
  });
});

describe("a prompt_cache_key is not a conversation id (only Codex's is)", () => {
  const cacheKeyBody = (extra: Record<string, unknown> = {}) => (id: string | undefined) => ({ body: { model: "m-synthetic", messages: [], input: [], ...(id ? { prompt_cache_key: id } : {}), ...extra } });
  const CACHE_KEY_SPECS: Spec[] = [
    { provider: "grok", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: cacheKeyBody() },
    { provider: "kimi", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: cacheKeyBody() },
    { provider: "zai", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: cacheKeyBody() },
    { provider: "subq", style: "openai", path: "/chat/completions", answer: OPENAI_ANSWER, request: cacheKeyBody() },
    { provider: "opencode", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: cacheKeyBody() },
  ];
  for (const spec of CACHE_KEY_SPECS) {
    test(`${spec.provider}: a body with only a prompt_cache_key gets no affinity (the normal pick, no pin, no metric)`, async () => {
      const h = harness(spec, { flags: [spec.provider], usage: { alice: 30, bob: 5 } });
      expect(await h.send(sid(1))).toBe("bob");
      expect(h.rows.at(-1)!.sessionKey).toBe(sid(1)); // the ledger still records it
      h.setUsage({ alice: 5, bob: 30 });
      expect(await h.send(sid(1))).toBe("alice");
      expect(h.outcomes).toEqual([]);
      expect(h.affinity.size).toBe(0);
    });
  }

  test("codex: its prompt_cache_key is the conversation id, so it pins", async () => {
    const codex: Spec = { provider: "codex", style: "openai", path: "/v1/responses", answer: OPENAI_ANSWER, request: cacheKeyBody() };
    const h = harness(codex, { flags: ["codex"], usage: { alice: 30, bob: 5 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
  });

  test("a header id beside a prompt_cache_key is used (the header names one conversation)", async () => {
    const grok: Spec = { provider: "grok", style: "openai", path: "/v1/chat/completions", answer: OPENAI_ANSWER, request: (id) => ({ ...header("x-grok-conv-id")(id), body: { model: "m-synthetic", messages: [], prompt_cache_key: "SYNTHETIC_FIXTURE-user-wide-key" } }) };
    const h = harness(grok, { flags: ["grok"], usage: { alice: 30, bob: 5 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
  });

  test("session-key reports where a body id came from", () => {
    const enc = new TextEncoder();
    expect(sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({ prompt_cache_key: sid(1) })))).toEqual({ key: sid(1), cacheKey: true, quoted: false });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({ request: { sessionId: sid(2) } })))).toEqual({ key: sid(2), cacheKey: false, quoted: false });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({ metadata: { user_id: JSON.stringify({ session_id: sid(3) }) } })))).toEqual({ key: sid(3), cacheKey: false, quoted: false });
    expect(sessionKeyFromBodyTailWithSource(enc.encode("{}"))).toBeUndefined();
    // An escaped session_id in message text is flagged (the ledger still reads it); one inside metadata.user_id is the client's own.
    const quoted = JSON.stringify({ messages: [{ role: "user", content: `see {"session_id":"${sid(4)}"}` }] });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(quoted))).toEqual({ key: sid(4), cacheKey: false, quoted: true });
  });

  test("a quoted session_id in message text gets no affinity, and the ledger still records it; metadata.user_id still pins", async () => {
    const quotedSpec: Spec = { provider: "claude", style: "anthropic", path: "/v1/messages", answer: ANTHROPIC_ANSWER, request: (id) => ({ body: { model: "m-synthetic", max_tokens: 1, messages: [{ role: "user", content: `see {"session_id":"${id}"}` }] } }) };
    const h = harness(quotedSpec, { flags: ["claude"], usage: { alice: 30, bob: 5 } });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.rows.at(-1)!.sessionKey).toBe(sid(1));
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("alice");
    expect(h.outcomes).toEqual([]);
    const ownSpec: Spec = { ...quotedSpec, request: (id) => ({ body: { model: "m-synthetic", max_tokens: 1, metadata: { user_id: JSON.stringify({ device_id: "d", session_id: id }) } } }) };
    const g = harness(ownSpec, { flags: ["claude"], usage: { alice: 30, bob: 5 } });
    expect(await g.send(sid(1))).toBe("bob");
    g.setUsage({ alice: 5, bob: 30 });
    expect(await g.send(sid(1))).toBe("bob");
    expect(g.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
  });
});

describe("follow-ups: the lookup that read the store is not read again; the client's own session id is found", () => {
  const claude = SPECS.find((x) => x.provider === "claude")!;
  const gemini = SPECS.find((x) => x.provider === "gemini")!;
  const bodySpec = (base: Spec, body: (id: string) => Record<string, unknown>): Spec => ({ ...base, request: (id) => ({ body: body(id ?? "") }) });

  test("a failover request whose lookup read the store does not read it a second time", async () => {
    const kv = fakeKv();
    const members = ["alice", "bob", "carol"];
    const one = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 40, carol: 50 }, members, kv: kv.client });
    expect(await one.send(sid(1))).toBe("alice");
    await settle();
    const two = harness(claude, { flags: ["claude"], usage: { alice: 100, bob: 40, carol: 50 }, members, kv: kv.client }); // no pin in memory
    const before = kv.ops.filter((o) => o.method === "GET").length;
    expect(await two.send(sid(1))).toBe("bob"); // alice cannot serve: the least-used eligible member
    expect(kv.ops.filter((o) => o.method === "GET").length - before).toBe(1); // the lookup read; no second read
  });

  test("session-key: a quoted session_id before the real metadata.user_id does not hide it, and a plain session_id in a tool input does not replace it", () => {
    const enc = new TextEncoder();
    const REAL = "real-session-0001";
    const user = { metadata: { user_id: JSON.stringify({ device_id: "d", session_id: REAL }) } };
    const quotedFirst = JSON.stringify({ messages: [{ role: "user", content: `see {"session_id":"quoted-text-0002"}` }], ...user });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(quotedFirst))).toEqual({ key: REAL, cacheKey: false, quoted: false });
    const toolInput = JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "n", input: { session_id: "tool-input-0003" } }] }], ...user });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(toolInput))).toEqual({ key: REAL, cacheKey: false, quoted: false });
    // The older shape: the suffix inside user_id wins over a plain field of a tool input.
    const uuid = "12345678-1234-1234-1234-123456789abc";
    const old = JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "tool_use", input: { session_id: "tool-input-0003" } }] }], metadata: { user_id: `user_abc_account_${uuid}_session_${uuid.replace("1234567", "7654321")}` } });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(old))?.key).toBe(uuid.replace("1234567", "7654321"));
    // Without a user_id the last plain field wins; a quoted field is the last choice, and a plain field of another source beats it.
    expect(sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify({ a: { session_id: "plain-first-0004" }, b: { session_id: "plain-last-0005" } })))?.key).toBe("plain-last-0005");
    const quotedAndCache = JSON.stringify({ input: [{ role: "user", content: `see {"session_id":"quoted-text-0002"}` }], prompt_cache_key: "cache-key-0006" });
    expect(sessionKeyFromBodyTailWithSource(enc.encode(quotedAndCache))).toEqual({ key: "cache-key-0006", cacheKey: true, quoted: false });
  });

  test("claude: a quoted session_id in an earlier message does not hide the real metadata.user_id, so the conversation pins; the ledger records the real id", async () => {
    const spec = bodySpec(claude, (id) => ({
      model: "m-synthetic",
      max_tokens: 1,
      messages: [{ role: "user", content: `see {"session_id":"quoted-text-0002"}` }],
      metadata: { user_id: JSON.stringify({ device_id: "d", session_id: id }) },
    }));
    const h = harness(spec, { flags: ["claude"], usage: { alice: 30, bob: 5 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
    expect(h.rows.at(-1)!.sessionKey).toBe(sid(1));
  });

  test("gemini: only a quoted session_id in the tail: the whole body is parsed for the client's own request.sessionId, so the conversation pins", async () => {
    const spec = bodySpec(gemini, (id) => {
      const env = geminiEnvelope({});
      (env as { request: unknown }).request = { sessionId: id, contents: [{ role: "user", parts: [{ text: `${"x".repeat(6000)} see {"session_id":"quoted-text-0002"}` }] }] };
      return env;
    });
    const h = harness(spec, { flags: ["gemini"], usage: { alice: 30, bob: 5 } });
    expect(await h.send(sid(1))).toBe("bob");
    h.setUsage({ alice: 5, bob: 30 });
    expect(await h.send(sid(1))).toBe("bob");
    expect(h.outcomes.map((o) => o.outcome)).toEqual(["new", "hit"]);
    expect(h.rows.at(-1)!.sessionKey).toBe(sid(1));
  });
  test("a failover request that waited for a short hold reads the store again: another request moved the pin meanwhile, so the session does not go to a third member", async () => {
    const kv = fakeKv();
    const members = ["alice", "bob", "carol"];
    const clock = { t: NOW.getTime() };
    const one = harness(claude, { flags: ["claude"], usage: { alice: 5, bob: 40, carol: 50 }, members, kv: kv.client });
    expect(await one.send(sid(1))).toBe("alice"); // the session is pinned to alice in the store
    await settle();
    const other = new PoolAffinity(config(["claude"]), kv.client, () => clock.t);
    let carolFails = true;
    const two = harness(claude, {
      flags: ["claude"],
      usage: { alice: 100, bob: 100, carol: 1 },
      members,
      kv: kv.client,
      clock,
      credFail: (member) => carolFails && member === "carol",
      sleep: async (ms) => {
        // While this request waits, another request of the session is served by bob and pins it.
        other.record("claude", "pool-app", sid(1), "bob");
        await settle();
        two.setUsage({ alice: 100, bob: 10, carol: 1 });
        carolFails = false;
        clock.t += ms + 30_000;
      },
    });
    await two.send(sid(99)); // carol's credential fails: a short hold on carol (the request goes to another member)
    expect(await two.send(sid(1))).toBe("bob"); // alice is the stored pin but full; carol is held; the wait ends; bob is the stored pin now, not carol
  });

  test("session-key: a plain session_id nested in a tool input never replaces the real top-level id, and a user_id key outside metadata is not the client's", () => {
    const enc = new TextEncoder();
    const key = (v: unknown) => sessionKeyFromBodyTailWithSource(enc.encode(JSON.stringify(v)));
    const tool = { role: "assistant", content: [{ type: "tool_use", input: { session_id: "model-made-0002" } }] };
    expect(key({ session_id: "real-top-0001", messages: [tool] })).toEqual({ key: "real-top-0001", cacheKey: false, quoted: false });
    // Only a nested id: it is reported as not the client's own (affinity ignores it).
    expect(key({ messages: [tool] })).toEqual({ key: "model-made-0002", cacheKey: false, quoted: true });
    // Gemini CLI request.session_id; a model-written user_id in function call args does not inject an id.
    const inject = { functionCall: { args: { user_id: JSON.stringify({ session_id: "evil-inject-0006" }) } } };
    expect(key({ request: { session_id: "gem-real-0005" }, tail: [inject] })).toEqual({ key: "gem-real-0005", cacheKey: false, quoted: false });
    // The same inside a metadata object of a tool input is not metadata.user_id either.
    expect(key({ request: { session_id: "gem-real-0005" }, tail: [{ functionCall: { args: { metadata: { user_id: JSON.stringify({ session_id: "evil-inject-0006" }) } } } }] })?.key).toBe("gem-real-0005");
    // agy: a plain session_id in function call args does not beat request.sessionId.
    expect(key({ request: { contents: [{ parts: [{ functionCall: { args: { session_id: "model-made-0003" } } }] }], sessionId: "agy-real-0004" } })).toEqual({ key: "agy-real-0004", cacheKey: false, quoted: false });
    // Claude metadata.user_id still works with the model's own text around it, and braces inside strings do not confuse the depth.
    const user = { metadata: { user_id: JSON.stringify({ device_id: "d", session_id: "claude-real-0007" }) } };
    expect(key({ messages: [{ role: "user", content: "text with } and { and \"quotes\"" }, tool], ...user })?.key).toBe("claude-real-0007");
  });

  test("a late store error removes the miss marker: the next lookup fails open instead of giving a clean miss", async () => {
    let mode: "missing" | "error" = "missing";
    const client = new HoardKvClient({
      baseUrl: KV_BASE,
      log: () => {},
      fetch: (async () => {
        await settle(30);
        return mode === "missing" ? new Response("nf", { status: 404 }) : new Response("busy", { status: 503 });
      }) as unknown as typeof fetch,
    });
    const a = new PoolAffinity(config(["claude"], { lookupBudgetMs: 5 }), client, () => NOW.getTime());
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
    await settle(60); // late "missing": the marker stands
    mode = "error";
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: false }); // late again: the clean miss, the read has not ended yet
    await settle(60); // the read ended with an error: the marker is gone
    expect(await a.lookup("claude", "p", sid(1))).toEqual({ failOpen: true });
  });
});

describe("affinity metric", () => {
  test("the counter is exported by app, provider and outcome", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.affinity("pool-app", "gemini", "hit");
    m.affinity("pool-app", "gemini", "hit");
    m.affinity("pool-app", "gemini", "repin");
    m.affinity("pool-app", "gemini", "new");
    m.affinity("pool-app", "gemini", "fail_open");
    const text = m.render();
    expect(text).toContain("# TYPE ais_gateway_pool_affinity_total counter");
    expect(text).toContain('ais_gateway_pool_affinity_total{app="pool-app",provider="gemini",outcome="hit"} 2');
    for (const o of ["repin", "new", "fail_open"]) expect(text).toContain(`ais_gateway_pool_affinity_total{app="pool-app",provider="gemini",outcome="${o}"} 1`);
  });
});
