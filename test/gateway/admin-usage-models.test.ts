import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { summariseGatewayAgents } from "../../src/server/gateway-agents.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
let now: Date;
let inner: MemoryGatewayStore;
let store: CachedGatewayStore;
let app: ReturnType<typeof createAdminApp>;

const call = (path: string, token: string | null = ADMIN) =>
  app.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeEach(async () => {
  now = new Date("2026-11-02T10:00:00.000Z");
  inner = new MemoryGatewayStore();
  store = new CachedGatewayStore(inner);
  await store.warm();
  app = createAdminApp({ store, adminToken: ADMIN, now: () => now });
});
afterEach(() => store.stop());

describe("admin GET /usage/models", () => {
  const at = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const base = { app: "web", provider: "claude" as const, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false };
  const seed = () =>
    inner.appendUsage([
      { ...base, ts: at(3600_000), identity: "m1", model: "sonnet", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, estCostUsd: 0.5 },
      { ...base, ts: at(2 * 3600_000), identity: "m1", model: "sonnet", inputTokens: 1, outputTokens: 1, estCostUsd: 0.1 },
      { ...base, ts: at(3600_000), identity: "m1", model: "opus", inputTokens: 7, outputTokens: 0, estCostUsd: 0.25 },
      { ...base, ts: at(3600_000), identity: "m1", inputTokens: 2, outputTokens: 2 },
      { ...base, ts: at(5 * 86400_000), identity: "m1", model: "sonnet", inputTokens: 1000, outputTokens: 0, estCostUsd: 9 },
      { ...base, ts: at(3600_000), provider: "codex", identity: "m1", model: "gpt", inputTokens: 2, outputTokens: 2, estCostUsd: 1 },
    ]);

  test("401 without the admin token", async () => {
    expect((await call("/usage/models", null)).status).toBe(401);
    expect((await call("/usage/models", "wrong")).status).toBe(401);
  });

  test("groups the ledger by provider, identity, app and model, keeping a null model", async () => {
    await seed();
    const day = (await (await call("/usage/models?days=1&provider=claude")).json()) as any;
    expect(day.since).toBe(at(86400_000));
    expect(day.models).toEqual([
      { provider: "claude", identity: "m1", app: "web", model: "sonnet", inputTokens: 11, outputTokens: 6, cacheReadTokens: 100, cacheWriteTokens: 0, estCostUsd: 0.6, unpricedRequests: 0, requests: 2, firstTs: at(2 * 3600_000), lastTs: at(3600_000) },
      { provider: "claude", identity: "m1", app: "web", model: "opus", inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.25, unpricedRequests: 0, requests: 1, firstTs: at(3600_000), lastTs: at(3600_000) },
      { provider: "claude", identity: "m1", app: "web", model: null, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 1, requests: 1, firstTs: at(3600_000), lastTs: at(3600_000) },
    ]);
  });

  test("a wider window includes older rows; since/until bound the read", async () => {
    await seed();
    const wide = (await (await call("/usage/models?days=7&provider=claude")).json()) as any;
    expect(wide.models.find((r: any) => r.model === "sonnet").inputTokens).toBe(1011);
    const win = (await (await call(`/usage/models?since=${encodeURIComponent(at(2 * 3600_000))}&until=${encodeURIComponent(at(1800_000))}`)).json()) as any;
    expect(win.models.map((r: any) => `${r.provider}/${r.model}`).sort()).toEqual(["claude/null", "claude/opus", "claude/sonnet", "codex/gpt"]);
    expect(win.until).toBe(at(1800_000));
  });

  test("the provider filter and window validation match /usage/identities", async () => {
    await seed();
    const codex = (await (await call("/usage/models?days=1&provider=codex")).json()) as any;
    expect(codex.models.map((r: any) => r.model)).toEqual(["gpt"]);
    expect((await call("/usage/models?days=0")).status).toBe(400);
    expect((await call("/usage/models?days=91")).status).toBe(400);
    expect((await call("/usage/models?since=nope")).status).toBe(400);
    expect((await call("/usage/models?until=nope")).status).toBe(400);
    expect((await call("/usage/models?provider=bogus")).status).toBe(400);
    expect((await call("/usage/models?by=bogus")).status).toBe(400);
    expect((await call(`/usage/models?since=${encodeURIComponent(at(91 * 86400_000))}`)).status).toBe(400);
  });

  test("by=route_kind splits model, account, side and legacy null rows while default stays merged", async () => {
    await inner.appendUsage([
      { ...base, ts: at(60_000), identity: "m1", inputTokens: 0, outputTokens: 0, status: "rejected", httpStatus: 429, routeKind: "model" },
      { ...base, ts: at(50_000), identity: "m1", inputTokens: 0, outputTokens: 0, status: "ok", httpStatus: 200, routeKind: "side" },
      { ...base, ts: at(40_000), identity: "m1", inputTokens: 0, outputTokens: 0, status: "ok", httpStatus: 200, routeKind: "account" },
      { ...base, ts: at(30_000), identity: "m1", inputTokens: 0, outputTokens: 0, status: "ok", httpStatus: 200 },
    ]);
    const merged = (await (await call("/usage/models?days=1&provider=claude")).json()) as any;
    expect(merged.by).toBeUndefined();
    expect(merged.models).toHaveLength(1);
    expect(merged.models[0].requests).toBe(4);
    expect(merged.models[0].routeKind).toBeUndefined();

    const split = (await (await call("/usage/models?days=1&provider=claude&by=route_kind")).json()) as any;
    expect(split.by).toBe("route_kind");
    expect(split.models.map((r: any) => r.routeKind)).toEqual(["model", "side", "account", null]);
    expect(split.models.every((r: any) => r.requests === 1 && r.model === null)).toBe(true);
  });

  test("proxy records route_kind: daily_cap model refusal counts as active agent, GET /models and account probes do not", async () => {
    const proxyStore = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(proxyStore, { max: 100, flushMs: 3_600_000 });
    const tCap = generateToken();
    const tProbe = generateToken();
    await proxyStore.putApp({ name: "cap-app", owner: "o", namespace: "agents", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "alice" }, dailyTokens: 10, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
    await proxyStore.addToken({ app: "cap-app", prefix: tCap.prefix, hash: tCap.hash, createdAt: now.toISOString() });
    await proxyStore.putApp({ name: "probe-app", owner: "o", namespace: "agents", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "bob" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
    await proxyStore.addToken({ app: "probe-app", prefix: tProbe.prefix, hash: tProbe.hash, createdAt: now.toISOString() });
    // Prior usage outside the 10-min agent window exhausts cap-app's daily token cap.
    await proxyStore.appendUsage([
      { ...base, app: "cap-app", ts: at(30 * 60_000), identity: "alice", model: "sonnet", inputTokens: 10, outputTokens: 5, routeKind: "model" },
    ]);
    const deps: GatewayDeps = {
      store: proxyStore,
      ledger,
      creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "SYNTHETIC_FIXTURE_token" }), refreshAfter401: async () => ({ identity: "bob", accessToken: "SYNTHETIC_FIXTURE_token" }) } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["alice", "bob"],
      fetch: (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/v1/models")) return new Response(JSON.stringify({ data: [{ id: "sonnet" }] }), { status: 200, headers: { "content-type": "application/json" } });
        if (u.includes("/api/oauth/usage")) return new Response(JSON.stringify({ five_hour: { utilization: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
      now: () => now,
      metrics: noopMetrics,
      log: () => {},
    };
    const gw = createGatewayApp(deps);
    // 1. Model-route refusal with no model in body (daily_cap hit).
    const capRes = await gw.fetch(new Request("http://gw/cap-app/v1/messages", { method: "POST", headers: { authorization: `Bearer ${tCap.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" }, body: "{}" }));
    expect(capRes.status).toBe(429);
    // 2. GET /v1/models probe on probe-app.
    const modelsRes = await gw.fetch(new Request("http://gw/probe-app/v1/models", { method: "GET", headers: { authorization: `Bearer ${tProbe.token}`, "user-agent": "claude-cli/2.1.321" } }));
    expect(modelsRes.status).toBe(200);
    // 3. Account/usage probe on probe-app.
    const accountRes = await gw.fetch(new Request("http://gw/probe-app/api/oauth/usage", { method: "GET", headers: { authorization: `Bearer ${tProbe.token}`, "user-agent": "claude-cli/2.1.321" } }));
    expect(accountRes.status).toBe(200);
    await ledger.flush();
    await ledger.close();

    const rows = await proxyStore.usageByModel(new Date(now.getTime() - 10 * 60_000), undefined, { byRouteKind: true });
    expect(rows.find((r) => r.app === "cap-app")).toMatchObject({ model: null, routeKind: "model", requests: 1 });
    // Meta calls (a model list, a usage read) write no ledger row at all (owner rule, 5 Dec 2026).
    expect(rows.filter((r) => r.app === "probe-app")).toEqual([]);

    const summary = summariseGatewayAgents({ configured: true, sessions: [] }, now, { configured: true, rows });
    expect(summary.total).toBe(1);
    expect(summary.noSessionId).toBe(1);
    expect(summary.sessions.map((s) => s.app)).toEqual(["cap-app"]);
  });
});

describe("admin GET /usage/models/daily", () => {
  const base = { app: "web", provider: "claude" as const, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false };
  const seed = () =>
    inner.appendUsage([
      { ...base, ts: "2026-11-02T08:00:00.000Z", identity: "m1", model: "sonnet", inputTokens: 10, outputTokens: 5, estCostUsd: 0.5 },
      { ...base, ts: "2026-11-02T18:30:00.000Z", identity: "m1", model: "sonnet", inputTokens: 1, outputTokens: 1, estCostUsd: 0.1 },
      { ...base, ts: "2026-11-01T08:00:00.000Z", provider: "codex", identity: "c1", model: "gpt", inputTokens: 2, outputTokens: 2, estCostUsd: 1 },
    ]);

  test("401 without the admin token", async () => {
    expect((await call("/usage/models/daily", null)).status).toBe(401);
  });

  test("returns per-day rows, UTC by default, and the zone shifts the day", async () => {
    await seed();
    const utc = (await (await call("/usage/models/daily?days=7")).json()) as any;
    expect(utc.tz).toBe("UTC");
    expect(utc.days.map((r: any) => `${r.day}/${r.provider}/${r.inputTokens}`)).toEqual(["2026-11-01/codex/2", "2026-11-02/claude/11"]);
    const bkk = (await (await call("/usage/models/daily?days=7&tz=Asia/Bangkok&provider=claude")).json()) as any;
    expect(bkk.tz).toBe("Asia/Bangkok");
    expect(bkk.days.map((r: any) => `${r.day}/${r.inputTokens}`)).toEqual(["2026-11-02/10", "2026-11-03/1"]);
  });

  test("by=app keeps the keys apart with their app group; the default keeps apps summed", async () => {
    await inner.appendUsage([
      { ...base, ts: "2026-11-02T08:00:00.000Z", identity: "m1", model: "sonnet", inputTokens: 10, outputTokens: 5, estCostUsd: 0.5 },
      { ...base, app: "t3-claude-m1", ts: "2026-11-02T09:00:00.000Z", identity: "m1", model: "sonnet", inputTokens: 1, outputTokens: 1, estCostUsd: 0.1 },
    ]);
    const summed = (await (await call("/usage/models/daily?days=7")).json()) as any;
    expect(summed.by).toBeUndefined();
    expect(summed.days.map((r: any) => [r.app, r.inputTokens])).toEqual([[undefined, 11]]);
    const byApp = (await (await call("/usage/models/daily?days=7&by=app")).json()) as any;
    expect(byApp.by).toBe("app");
    expect(byApp.days.map((r: any) => [r.app, r.consumer, r.inputTokens]).sort()).toEqual([["t3-claude-m1", "t3", 1], ["web", "web", 10]]);
    // The sum over apps equals the summed read.
    expect(byApp.days.reduce((n: number, r: any) => n + r.inputTokens, 0)).toBe(summed.days[0].inputTokens);
    expect((await call("/usage/models/daily?by=model")).status).toBe(400);
  });

  test("validates the window, provider and zone like /usage/models", async () => {
    expect((await call("/usage/models/daily?days=0")).status).toBe(400);
    expect((await call("/usage/models/daily?days=91")).status).toBe(400);
    expect((await call("/usage/models/daily?provider=bogus")).status).toBe(400);
    expect((await call("/usage/models/daily?tz=Mars/Base")).status).toBe(400);
    expect((await call("/usage/models/daily?tz=%2B07:00")).status).toBe(400);
  });
});
