import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics, noopMetrics } from "../../src/gateway/metrics.ts";
import { RESET_SETTLE_BUFFER_SEC, weeklyUtilisation } from "../../src/gateway/native-limit.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const T0 = new Date("2026-11-25T00:00:00.000Z");
const HOURS = 3_600_000;
const mk = (name: string, target: GatewayApp["target"]): GatewayApp => ({
  name, owner: "o", namespace: "agents", consumer: "agents", provider: "claude", style: "anthropic", target, state: "active", createdAt: "2026-11-01T00:00:00.000Z",
});
const weekly = (u: number, resetMs: number): PoolUsage => ({
  status: "live", maxUtilization: u, capturedAt: T0.toISOString(), windows: [{ label: "weekly", utilization: u, resetsAt: new Date(resetMs).toISOString() }],
});

describe("a full Claude pool returns the native 429 limit answer instead of a synthetic hold stream", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let deps: GatewayDeps;
  let clock = T0.getTime();
  let readings: Record<string, PoolUsage | undefined>;
  let seen: string[];
  let sleeps: number[];
  let memberStatus: Record<string, number>;
  let rows: Array<{ identity?: string; status: string; httpStatus: number; attempt?: number; attemptKey?: string }> = [];
  let rejections = 0;

  beforeEach(() => {
    rows = [];
    rejections = 0;
    clock = T0.getTime();
    seen = [];
    sleeps = [];
    memberStatus = {};
    upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        const member = auth.replace("Bearer tok-", "");
        seen.push(member);
        await req.arrayBuffer();
        if (memberStatus[member] === 429) {
          return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "anthropic-ratelimit-unified-status": "rejected",
              "anthropic-ratelimit-unified-representative-claim": "seven_day",
              "anthropic-ratelimit-unified-reset": String(Math.floor((T0.getTime() + 3 * HOURS) / 1000)),
              "retry-after": "5",
            },
          });
        }
        return new Response('event: message_start\ndata: {"type":"message_start"}\n\n', { headers: { "content-type": "text/event-stream" } });
      },
    });
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 100000, flushMs: 3_600_000 });
    const push = ledger.push.bind(ledger);
    ledger.push = ((r: { identity?: string; status: string; httpStatus: number; attempt?: number; attemptKey?: string }) => {
      rows.push({ identity: r.identity, status: r.status, httpStatus: r.httpStatus, attempt: r.attempt, attemptKey: r.attemptKey });
      return push(r as never);
    }) as typeof ledger.push;
    readings = { a: weekly(100, T0.getTime() + 3 * HOURS), b: weekly(100, T0.getTime() + 5 * HOURS) };
    deps = {
      sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      store, ledger,
      creds: { get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}` }), refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"],
      usageFor: async (_p, id) => readings[id],
      poolMembers: async () => ["a", "b"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => new Date(clock),
      metrics: { ...noopMetrics, rejection: () => { rejections++; } },
      log: () => {},
    };
  });
  afterEach(async () => {
    await upstream.stop(true);
    await ledger.close();
  });

  const add = async (app: GatewayApp) => {
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: T0.toISOString() });
    return t.token;
  };
  const post = (gw: ReturnType<typeof createGatewayApp>, app: string, token: string, stream = true) =>
    gw.request(`http://gw.test/${app}/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "claude-opus-4", stream, messages: [] }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
    });

  test("streamed request against a full pool returns native 429 immediately, never a 200 SSE hold stream", async () => {
    const token = await add({ ...mk("pool", { kind: "pool" }), reservePercent: 90 });
    const res = await post(createGatewayApp(deps), "pool", token, true);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(res.headers.get("anthropic-ratelimit-unified-representative-claim")).toBe("seven_day");
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(Math.floor((T0.getTime() + 3 * HOURS) / 1000) + RESET_SETTLE_BUFFER_SEC));
    expect(res.headers.get("retry-after")).toBe(String(3 * 3600 + RESET_SETTLE_BUFFER_SEC));
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(body.error.type).toBe("rate_limit_error");
    expect(body.error.message).toMatch(/^You've hit your weekly limit \(/);
    expect(body.error.message).toMatch(/Resets at 2026-11-25T03:01:00\.000Z\.$/);
    expect(sleeps).toEqual([]);
    expect(seen).toEqual([]);
    expect(rejections).toBe(1);
    expect(rows.map((r) => ({ status: r.status, httpStatus: r.httpStatus }))).toEqual([{ status: "rejected", httpStatus: 429 }]);
  });

  test("streamed request against members over reserve returns native 429 without holding", async () => {
    readings = { a: weekly(95, T0.getTime() + 3 * HOURS), b: weekly(95, T0.getTime() + 5 * HOURS) };
    const token = await add({ ...mk("pool", { kind: "pool" }), reservePercent: 90 });
    const res = await post(createGatewayApp(deps), "pool", token, true);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("retry-after")).toBe(String(3 * 3600 + RESET_SETTLE_BUFFER_SEC));
    expect(await res.text()).toMatch(/Resets at 2026-11-25T03:01:00\.000Z\./);
    expect(sleeps).toEqual([]);
    expect(seen).toEqual([]);
  });

  test("non-streamed request against a full pool returns native 429 with uncapped retry-after", async () => {
    const token = await add({ ...mk("pool", { kind: "pool" }), reservePercent: 90 });
    const res = await post(createGatewayApp(deps), "pool", token, false);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(3 * 3600 + RESET_SETTLE_BUFFER_SEC));
    expect(sleeps).toEqual([]);
  });

  test("pool switches to a member with headroom when the first member returns a confirmed 429", async () => {
    readings = { a: weekly(10, T0.getTime() + 3 * HOURS), b: weekly(20, T0.getTime() + 5 * HOURS) };
    memberStatus = { a: 429, b: 200 };
    const token = await add(mk("pool", { kind: "pool" }));
    const res = await post(createGatewayApp(deps), "pool", token, true);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("message_start");
    expect(seen).toEqual(["a", "b"]);
  });

  test("when every member returns a confirmed 429 upstream, the pool returns native 429 with the reset", async () => {
    readings = { a: weekly(10, T0.getTime() + 3 * HOURS), b: weekly(20, T0.getTime() + 5 * HOURS) };
    memberStatus = { a: 429, b: 429 };
    const token = await add(mk("pool", { kind: "pool" }));
    const res = await post(createGatewayApp(deps), "pool", token, true);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(res.headers.get("retry-after")).toBe(String(3 * 3600 + RESET_SETTLE_BUFFER_SEC));
    expect(await res.text()).toMatch(/Resets at 2026-11-25T03:01:00\.000Z\./);
    expect(seen).toEqual(["a", "b"]);
    expect(sleeps).toEqual([]);
    expect(rows.map((r) => [r.identity, r.status, r.httpStatus, r.attempt])).toEqual([
      ["a", "upstream_error", 429, 1],
      ["b", "rejected", 429, 2],
    ]);
    expect(rows[0]!.attemptKey).toBeTruthy();
    expect(rows[1]!.attemptKey).toBeTruthy();
    expect(rows[0]!.attemptKey).not.toBe(rows[1]!.attemptKey);
  });

  test("fresh full usage readings without a reset report the bounded fallback promptly", async () => {
    readings = {
      a: { status: "live", maxUtilization: 100, capturedAt: T0.toISOString(), windows: [{ label: "weekly", utilization: 100 }] },
      b: { status: "live", maxUtilization: 100, capturedAt: T0.toISOString(), windows: [{ label: "weekly", utilization: 100 }] },
    };
    const token = await add({ ...mk("pool", { kind: "pool" }), reservePercent: 90 });
    const res = await post(createGatewayApp(deps), "pool", token, true);
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Resets at");
    expect(sleeps).toEqual([]);
  });

  test("a pinned app at its explicit reserve keeps its answer: 429 with the real reset", async () => {
    const token = await add({ ...mk("pin", { kind: "pin", identity: "a" }), reservePercent: 90 });
    const res = await post(createGatewayApp(deps), "pin", token, true);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBe(3 * 3600 + RESET_SETTLE_BUFFER_SEC);
    expect(seen).toEqual([]);
  });
});

describe("weeklyUtilisation", () => {
  test("takes the weekly window, ignores a per-model window, and has no figure for a noPlan member", () => {
    const u: PoolUsage = { status: "live", capturedAt: "x", windows: [{ label: "5h", utilization: 99 }, { label: "weekly", utilization: 40 }, { label: "weekly", utilization: 95, model: "Fable" }] };
    expect(weeklyUtilisation(u)).toBe(40);
    expect(weeklyUtilisation({ ...u, noPlan: true })).toBeUndefined();
    expect(weeklyUtilisation(undefined)).toBeUndefined();
  });
});

describe("pool headroom metric", () => {
  test("exports counts per provider and threshold, with no member name", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.poolHeadroom("claude", 90, 1, 9);
    const text = m.render();
    expect(text).toContain('ais_gateway_pool_members_with_headroom{provider="claude",threshold="0.9"} 1');
    expect(text).toContain('ais_gateway_pool_members_with_reading{provider="claude"} 9');
  });
});
