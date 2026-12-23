import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { HoardKvClient, hoardKvFromEnv, SwrCache } from "../../src/gateway/kv-cache.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const KV_BASE = "http://kv.example.invalid";
const KV_TOKEN = "kv-token-SYNTHETIC_FIXTURE";

interface KvOp {
  method: string;
  url: string;
  auth: string | null;
  ttl: string | null;
}

/** In-memory HoardDB KV HTTP fake matching `/v1/namespaces/{ns}/values/{key}`. */
function createFakeKv() {
  const entries = new Map<string, string>();
  const ops: KvOp[] = [];
  let mode: "ok" | "503" | "throw" = "ok";

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    const parsed = new URL(url);
    const headers = new Headers(init?.headers);
    ops.push({
      method,
      url: parsed.pathname,
      auth: headers.get("authorization"),
      ttl: parsed.searchParams.get("expiration_ttl"),
    });

    if (mode === "throw") throw new TypeError("kv unreachable");
    if (mode === "503") return new Response("raft busy", { status: 503 });

    const match = /^\/v1\/namespaces\/([^/]+)\/values\/(.+)$/.exec(parsed.pathname);
    if (!match) return new Response("bad path", { status: 400 });
    const fullKey = `${decodeURIComponent(match[1]!)}:${decodeURIComponent(match[2]!)}`;

    if (method === "GET") {
      const hit = entries.get(fullKey);
      if (hit === undefined) return new Response("not found", { status: 404 });
      return new Response(hit, { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "PUT") {
      const body = typeof init?.body === "string" ? init.body : "";
      entries.set(fullKey, body);
      return new Response(null, { status: 200 });
    }
    if (method === "DELETE") {
      const existed = entries.delete(fullKey);
      return new Response(null, { status: existed ? 200 : 404 });
    }
    return new Response("method not allowed", { status: 405 });
  }) as unknown as typeof fetch;

  return {
    entries,
    ops,
    fetch: fakeFetch,
    setMode(next: "ok" | "503" | "throw") {
      mode = next;
    },
    counts(method?: string): number {
      return method ? ops.filter((o) => o.method === method).length : ops.length;
    },
    clearOps() {
      ops.length = 0;
    },
  };
}

const flushMicrotasks = async (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

describe("HoardKvClient and SwrCache", () => {
  test("hoardKvFromEnv returns undefined when AIS_GATEWAY_KV_URL is absent", () => {
    expect(hoardKvFromEnv({})).toBeUndefined();
    expect(hoardKvFromEnv({ AIS_GATEWAY_KV_URL: "   " })).toBeUndefined();
  });

  test("L1 fresh hit performs 0 KV calls and 0 loader calls", async () => {
    const kvFake = createFakeKv();
    let nowMs = 1_000_000;
    const kv = new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => nowMs, log: () => {} });
    const cache = new SwrCache<string>({ prefix: "demo:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });

    cache.set("k1", "v1");
    await flushMicrotasks();
    expect(kvFake.counts("PUT")).toBe(1);
    expect(kvFake.ops[0]?.auth).toBe(`Bearer ${KV_TOKEN}`);
    expect(kvFake.ops[0]?.ttl).toBe("86400");
    kvFake.clearOps();

    let loads = 0;
    nowMs += 60_000;
    const hit = await cache.get("k1", async () => {
      loads += 1;
      return "v2";
    });
    expect(hit).toBe("v1");
    expect(loads).toBe(0);
    expect(kvFake.counts()).toBe(0);
    expect(cache.peek("k1")).toBe("v1");
  });

  test("cold-pod L2 fresh hit performs 1 KV GET and 0 loader calls", async () => {
    const kvFake = createFakeKv();
    let nowMs = 2_000_000;
    const podA = new SwrCache<string>({
      prefix: "shared:",
      freshTtlMs: 10 * 60_000,
      staleTtlMs: 24 * 60 * 60_000,
      kv: new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => nowMs, log: () => {} }),
      now: () => nowMs,
    });
    podA.set("item", "warm-value");
    await flushMicrotasks();
    kvFake.clearOps();

    // Fresh pod with empty L1 reading from shared L2 KV.
    const podB = new SwrCache<string>({
      prefix: "shared:",
      freshTtlMs: 10 * 60_000,
      staleTtlMs: 24 * 60 * 60_000,
      kv: new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => nowMs, log: () => {} }),
      now: () => nowMs,
    });
    expect(podB.peek("item")).toBeUndefined();

    let loads = 0;
    const val = await podB.get("item", async () => {
      loads += 1;
      return "upstream-value";
    });
    expect(val).toBe("warm-value");
    expect(loads).toBe(0);
    expect(kvFake.counts("GET")).toBe(1);
    expect(podB.peek("item")).toBe("warm-value");
  });

  test("stale L1 and stale L2 hits return stale value immediately and trigger one coalesced background refresh", async () => {
    const kvFake = createFakeKv();
    let nowMs = 3_000_000;
    const kv = new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => nowMs, log: () => {} });

    const podA = new SwrCache<string>({ prefix: "swr:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });
    podA.set("k", "v1");
    await flushMicrotasks();

    // Advance past freshTtlMs (stale L1).
    nowMs += 11 * 60_000;
    let l1Loads = 0;
    let releaseL1!: () => void;
    const gateL1 = new Promise<void>((resolve) => { releaseL1 = resolve; });
    const loaderL1 = async () => {
      l1Loads += 1;
      await gateL1;
      return "v2";
    };

    const [r1, r2] = await Promise.all([podA.get("k", loaderL1), podA.get("k", loaderL1)]);
    expect(r1).toBe("v1");
    expect(r2).toBe("v1");
    expect(l1Loads).toBe(1);

    releaseL1();
    await flushMicrotasks();
    expect(podA.peek("k")).toBe("v2");

    // Advance past freshTtlMs again and read from cold podB (stale L2).
    nowMs += 11 * 60_000;
    const podB = new SwrCache<string>({ prefix: "swr:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });
    let l2Loads = 0;
    let releaseL2!: () => void;
    const gateL2 = new Promise<void>((resolve) => { releaseL2 = resolve; });
    const loaderL2 = async () => {
      l2Loads += 1;
      await gateL2;
      return "v3";
    };

    const [b1, b2] = await Promise.all([podB.get("k", loaderL2), podB.get("k", loaderL2)]);
    expect(b1).toBe("v2");
    expect(b2).toBe("v2");
    expect(l2Loads).toBe(1);

    releaseL2();
    await flushMicrotasks();
    expect(podB.peek("k")).toBe("v3");

    // Verify L2 was updated to v3 by reading from a third cold pod.
    const podC = new SwrCache<string>({ prefix: "swr:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });
    expect(await podC.get("k", async () => "never")).toBe("v3");
  });

  test("invalidate clears L1 and L2 and prevents stale in-flight writes", async () => {
    const kvFake = createFakeKv();
    let nowMs = 4_000_000;
    const kv = new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => nowMs, log: () => {} });
    const cache = new SwrCache<string>({ prefix: "inv:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
    const pendingLoad = cache.get("k", async () => {
      await staleGate;
      return "stale-write";
    });
    await flushMicrotasks();

    cache.invalidate("k");
    await flushMicrotasks();
    expect(kvFake.counts("DELETE")).toBe(1);

    // Let the pre-invalidation load finish; its write must be ignored.
    releaseStale();
    await pendingLoad;
    await flushMicrotasks();
    expect(cache.peek("k")).toBeUndefined();
    expect(kvFake.counts("PUT")).toBe(0);

    // A fresh load after invalidation succeeds and populates L1 + L2.
    expect(await cache.get("k", async () => "fresh-value")).toBe("fresh-value");
    await flushMicrotasks();
    expect(cache.peek("k")).toBe("fresh-value");
    expect(kvFake.counts("PUT")).toBe(1);
  });

  test("fails open on KV 503 and network errors while rate-limiting error logs and never logging tokens", async () => {
    const kvFake = createFakeKv();
    let nowMs = 5_000_000;
    const logs: string[] = [];
    const kv = new HoardKvClient({
      baseUrl: KV_BASE,
      token: KV_TOKEN,
      fetch: kvFake.fetch,
      logBackoffMs: 60_000,
      now: () => nowMs,
      log: (line) => void logs.push(line),
    });
    const cache = new SwrCache<string>({ prefix: "fail:", freshTtlMs: 10 * 60_000, staleTtlMs: 24 * 60 * 60_000, kv, now: () => nowMs });

    kvFake.setMode("503");
    expect(await cache.get("k1", async () => "from-upstream-1")).toBe("from-upstream-1");
    await flushMicrotasks();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(KV_TOKEN);

    // Second error within backoff window does not emit another log line.
    kvFake.setMode("throw");
    expect(await cache.get("k2", async () => "from-upstream-2")).toBe("from-upstream-2");
    await flushMicrotasks();
    expect(logs).toHaveLength(1);

    // After backoff window elapses, next error logs once again.
    nowMs += 61_000;
    expect(await cache.get("k3", async () => "from-upstream-3")).toBe("from-upstream-3");
    await flushMicrotasks();
    expect(logs).toHaveLength(2);
    expect(logs[1]).not.toContain(KV_TOKEN);
  });
});

describe("gateway integration with HoardDB KV SWR cache", () => {
  test("cold Gemini pod maps gemini-4-neon + medium -> gemini-4-neon-medium from L2 KV with 0 upstream listAppModels calls", async () => {
    const kvFake = createFakeKv();
    const NOW = new Date("2026-12-01T08:00:00.000Z");
    const kv = new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => NOW.getTime(), log: () => {} });

    // Pod A populates live models in shared L2 KV.
    const podAState = new GeminiState("pod-a", kv);
    podAState.noteLiveModels("gem", new Set(["gemini-4-neon-medium", "gemini-4-neon-high"]), NOW.getTime());
    await flushMicrotasks();
    kvFake.clearOps();

    // Pod B starts cold with an empty L1 GeminiState backed by the same L2 KV.
    const podBState = new GeminiState("pod-b", kv);
    expect(podBState.cachedLiveModels("gem", NOW.getTime())).toBeUndefined();

    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const app: GatewayApp = { name: "gem", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });

    let listCalls = 0;
    let forwardedModel: string | undefined;
    const dec = new TextDecoder();
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-proj-${identity}` }),
        refreshAfter401: async () => { throw new Error("no refresh"); },
        markBlocked: async () => undefined,
        loggedOut: async () => false,
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["a"],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/v1internal:fetchAvailableModels")) {
          listCalls += 1;
          return Response.json({ models: {} });
        }
        const rawBody = typeof init?.body === "string" ? init.body : init?.body ? dec.decode(init.body as Uint8Array) : "";
        const parsed = JSON.parse(rawBody) as { model?: string };
        forwardedModel = parsed.model;
        return Response.json({
          response: {
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }],
            modelVersion: parsed.model,
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          },
        });
      }) as unknown as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
      sleep: async () => {},
      geminiState: podBState,
      kvCache: kv,
    };

    const loaded = await podBState.liveModels("gem", NOW.getTime(), async () => {
      listCalls += 1;
      return new Set();
    });
    expect(loaded).toEqual(new Set(["gemini-4-neon-medium", "gemini-4-neon-high"]));
    expect(kvFake.counts("GET")).toBe(1);

    const gw = createGatewayApp(deps);
    const res = await gw.request("http://gw.test/gem/v1internal:generateContent", {
      method: "POST",
      headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)" },
      body: JSON.stringify({
        project: "SYNTHETIC_FIXTURE-proj-old",
        model: "gemini-4-neon-medium",
        request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
      }),
    });

    expect(res.status).toBe(200);
    expect(forwardedModel).toBe("gemini-4-neon-medium");
    expect(listCalls).toBe(0);
    await ledger.close();
  });

  test("cold Claude pod serves pinned /api/oauth/profile and member org UUID from L2 KV with 0 upstream Anthropic calls", async () => {
    const kvFake = createFakeKv();
    const NOW = new Date("2026-12-01T08:00:00.000Z");
    const kv = new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kvFake.fetch, now: () => NOW.getTime(), log: () => {} });

    const profileBody = {
      account: { uuid: "acct-warm-a" },
      organization: { uuid: "org-warm-a", organization_type: "claude_max", rate_limit_tier: "default_claude_ai" },
    };

    const makePod = async (onFetch: (url: string) => Response) => {
      const store = new MemoryGatewayStore();
      const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
      const app: GatewayApp = { name: "cl", owner: "o", namespace: "agents", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "a" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
      await store.putApp(app);
      const t = generateToken();
      await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
      const gw = createGatewayApp({
        store,
        ledger,
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
          refreshAfter401: async () => { throw new Error("no refresh"); },
        } as unknown as GatewayDeps["creds"],
        usageFor: async () => undefined,
        poolMembers: async () => ["a"],
        fetch: (async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          return onFetch(url);
        }) as unknown as typeof fetch,
        now: () => NOW,
        metrics: noopMetrics,
        log: () => {},
        sleep: async () => {},
        kvCache: kv,
      });
      return { gw, token: t.token, close: () => ledger.close() };
    };

    // Pod A warms both pinned profile and member org UUID in L2 KV.
    let podAUpstreamCalls = 0;
    const podA = await makePod((url) => {
      podAUpstreamCalls += 1;
      if (url.endsWith("/api/oauth/profile")) return Response.json(profileBody);
      return Response.json({ result: "ok" });
    });
    const warmProfile = await podA.gw.request("http://gw.test/cl/api/oauth/profile", {
      method: "GET",
      headers: { authorization: `Bearer ${podA.token}`, "user-agent": "claude-cli/2.1.321" },
    });
    expect(warmProfile.status).toBe(200);
    expect(await warmProfile.json()).toEqual(profileBody);
    const warmOrg = await podA.gw.request("http://gw.test/cl/api/organizations/ignored-org/reset_rate_limits", {
      method: "POST",
      headers: { authorization: `Bearer ${podA.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
      body: JSON.stringify({ grant_id: "g1" }),
    });
    expect(warmOrg.status).toBe(200);
    expect(podAUpstreamCalls).toBe(3); // 1 profile + 1 memberOrg profile probe + 1 reset POST
    await flushMicrotasks();
    await podA.close();
    kvFake.clearOps();

    // Pod B starts completely cold (fresh AccountState) with the same L2 KV.
    let podBProfileCalls = 0;
    let podBResetUrl: string | undefined;
    const podB = await makePod((url) => {
      if (url.endsWith("/api/oauth/profile")) {
        podBProfileCalls += 1;
        return new Response("should not be called", { status: 500 });
      }
      podBResetUrl = url;
      return Response.json({ result: "reset-from-pod-b" });
    });

    const coldProfile = await podB.gw.request("http://gw.test/cl/api/oauth/profile", {
      method: "GET",
      headers: { authorization: `Bearer ${podB.token}`, "user-agent": "claude-cli/2.1.321" },
    });
    expect(coldProfile.status).toBe(200);
    expect(await coldProfile.json()).toEqual(profileBody);
    expect(podBProfileCalls).toBe(0);

    const coldOrg = await podB.gw.request("http://gw.test/cl/api/organizations/client-org/reset_rate_limits", {
      method: "POST",
      headers: { authorization: `Bearer ${podB.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
      body: JSON.stringify({ grant_id: "g2" }),
    });
    expect(coldOrg.status).toBe(200);
    expect(podBProfileCalls).toBe(0);
    expect(podBResetUrl).toContain("/api/organizations/org-warm-a/reset_rate_limits");
    expect(kvFake.counts("GET")).toBe(2);
    await podB.close();
  });
});

describe("SwrCache bounds", () => {
  test("L1 stays within maxEntries and drops expired entries first", () => {
    let t = 1_000;
    const c = new SwrCache<string>({ prefix: "p:", freshTtlMs: 10, staleTtlMs: 100, now: () => t, maxEntries: 4 });
    for (let i = 0; i < 100; i++) c.set(`k${i}`, "v");
    const size = () => (c as unknown as { l1: Map<string, unknown> }).l1.size;
    expect(size()).toBeLessThanOrEqual(4);
    t += 1_000;
    c.set("new", "v");
    expect(size()).toBeLessThanOrEqual(4);
    expect(c.peek("new")).toBe("v");
  });

  test("the KV store gets at most maxKvKeys distinct keys, and a known key still updates", async () => {
    const kv = createFakeKv();
    const c = new SwrCache<string>({ prefix: "p:", freshTtlMs: 10, staleTtlMs: 100_000, kv: new HoardKvClient({ baseUrl: KV_BASE, token: KV_TOKEN, fetch: kv.fetch, log: () => {} }), now: () => 5, maxKvKeys: 3 });
    for (let i = 0; i < 20; i++) c.set(`k${i}`, "v");
    c.set("k0", "w");
    await new Promise((r) => setTimeout(r, 20));
    expect(new Set(kv.ops.filter((o) => o.method === "PUT").map((o) => o.url)).size).toBe(3);
    expect(c.peek("k19")).toBe("v");
  });
});
