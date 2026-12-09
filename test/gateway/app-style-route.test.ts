import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { APP_STYLE_HEADER, routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";

/** `GET /<app>/ais/app`: the gateway answers the app's own name, provider and API style. Not a session, not inference, never upstream. */
const NOW = new Date("2026-12-06T08:00:00.000Z");
const WRONG_TOKEN = ["aisg", "abcdefgh", "wrongwrong"].join("_");

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

async function setup(provider: GatewayProvider, style: ApiStyle, extra: Partial<GatewayApp> = {}, depsExtra: Partial<GatewayDeps> = {}) {
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const t = generateToken();
  const app: GatewayApp = { name: "style-app", owner: "o", namespace: "ns", provider, style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...extra };
  await store.putApp(app);
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const upstream: string[] = [];
  const credReads: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const deps = {
    store,
    ledger,
    creds: { get: async (_p: string, id: string) => (credReads.push(id), { identity: id, accessToken: "SYNTHETIC_FIXTURE-member" }), loggedOut: async () => false } as unknown as GatewayDeps["creds"],
    usageFor: async () => ({ status: "live" as const, maxUtilization: 5, capturedAt: NOW.toISOString() }),
    poolMembers: async () => ["alice", "bob"],
    fetch: (async (u: string | URL | Request) => {
      upstream.push(String(u));
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line: string) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not JSON
      }
    },
    sleep: async () => {},
    ...depsExtra,
  } as unknown as GatewayDeps;
  const gw = createGatewayApp(deps);
  const get = (path: string, init: RequestInit = {}, token: string | null = t.token) =>
    gw.request(`http://gw.test/${app.name}${path}`, { method: "GET", ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });
  return { app, store, ledger, get, upstream, credReads, logs, token: t.token };
}

describe("GET /<app>/ais/app", () => {
  const CASES: Array<[GatewayProvider, ApiStyle]> = [
    ["zai", "anthropic"],
    ["zai", "openai"],
    ["kimi", "anthropic"],
    ["kimi", "openai"],
    ["claude", "anthropic"],
    ["codex", "openai"],
    ["grok", "openai"],
    ["opencode", "openai"],
    ["bedrock", "anthropic"],
    ["subq", "openai"],
    ["gemini", "gemini"],
    ["grokbuild", "cursor"],
    ["localllm", "openai"],
    ["basalt", "openai"],
  ];
  test("the case table covers every gateway provider", () => {
    expect(new Set(CASES.map(([p]) => p))).toEqual(new Set(GATEWAY_PROVIDERS));
  });
  for (const [provider, style] of CASES) {
    test(`${provider} ${style}: exactly three fields, header, no upstream, no credential read, no ledger row`, async () => {
      const s = await setup(provider, style);
      const res = await s.get("/ais/app");
      expect(res.status).toBe(200);
      expect(res.headers.get(APP_STYLE_HEADER)).toBe(style);
      expect(res.headers.get("content-type")).toContain("application/json");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({ app: "style-app", provider, style });
      expect(Object.keys(body).sort()).toEqual(["app", "provider", "style"]);
      await s.ledger.flush();
      expect(s.store.written).toEqual([]);
      expect(s.upstream).toEqual([]);
      expect(s.credReads).toEqual([]);
      const line = s.logs.find((l) => l.event === "request");
      expect(line?.kind).toBe("meta");
      expect(line?.http).toBe(200);
    });
  }
  test("a pinned app answers the same three fields", async () => {
    const s = await setup("codex", "openai", { target: { kind: "pin", identity: "alice" } });
    const res = await s.get("/ais/app");
    expect(await res.json()).toEqual({ app: "style-app", provider: "codex", style: "openai" });
    expect(s.upstream).toEqual([]);
  });
  test("the own token is required: none and a wrong one give the usual 401", async () => {
    const s = await setup("zai", "anthropic");
    const none = await s.get("/ais/app", {}, null);
    const bad = await s.get("/ais/app", {}, WRONG_TOKEN);
    const other = await s.get("/v1/models", {}, null);
    expect(none.status).toBe(401);
    expect(bad.status).toBe(401);
    expect(none.status).toBe(other.status);
    expect(await none.text()).not.toContain("openai");
    expect(s.upstream).toEqual([]);
  });
  test("a daily token cap does not block the read", async () => {
    const s = await setup("zai", "openai", { dailyTokens: 1 });
    await s.store.appendUsage([{ ts: NOW.toISOString(), app: "style-app", provider: "zai", identity: "alice", inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, routeKind: "model" } as UsageRow]);
    expect((await s.get("/ais/app")).status).toBe(200);
  });
  test("a trailing slash and a case change reach the same route", async () => {
    const s = await setup("kimi", "anthropic");
    expect((await s.get("/ais/app/")).status).toBe(200);
    expect((await s.get("/AIS/App")).status).toBe(200);
  });
  test("another method is refused with 404 and is never forwarded", async () => {
    for (const [provider, style] of [["claude", "anthropic"], ["zai", "anthropic"], ["codex", "openai"], ["gemini", "gemini"]] as Array<[GatewayProvider, ApiStyle]>) {
      const s = await setup(provider, style);
      for (const method of ["POST", "PUT", "DELETE"]) {
        const res = await s.get("/ais/app", { method, body: "{}" });
        expect(res.status).toBe(404);
      }
      expect(s.upstream).toEqual([]);
    }
  });
  test("a revoked app gives 401", async () => {
    const s = await setup("zai", "anthropic");
    await s.store.revokeApp("style-app");
    expect((await s.get("/ais/app")).status).toBe(401);
    expect(s.upstream).toEqual([]);
  });
  test("another app's token on this app's path gives 401", async () => {
    const s = await setup("zai", "anthropic");
    const o = generateToken();
    await s.store.putApp({ name: "other-app", owner: "o", namespace: "ns", provider: "zai", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
    await s.store.addToken({ app: "other-app", prefix: o.prefix, hash: o.hash, createdAt: NOW.toISOString() });
    expect((await s.get("/ais/app", {}, o.token)).status).toBe(401);
    expect(s.upstream).toEqual([]);
  });
  test("encoded spellings reach the route, and an encoded slash is refused", async () => {
    const s = await setup("kimi", "openai");
    expect((await s.get("/%61is/app")).status).toBe(200);
    expect((await s.get("/ais;x/app")).status).toBe(200);
    expect((await s.get("/ais%2fapp")).status).toBe(400);
    expect(s.upstream).toEqual([]);
  });
  test("a side daily limit of 0 does not block the read and never counts it", async () => {
    let bumps = 0;
    const s = await setup("zai", "anthropic", {}, { sideDailyLimit: 0 });
    const real = s.store.bumpSideCount.bind(s.store);
    s.store.bumpSideCount = async (...a: Parameters<typeof real>) => (bumps++, real(...a));
    expect((await s.get("/ais/app")).status).toBe(200);
    expect(bumps).toBe(0);
  });
  test("no log line contains the token", async () => {
    const s = await setup("zai", "anthropic");
    await s.get("/ais/app");
    await s.get("/ais/app", {}, WRONG_TOKEN);
    expect(JSON.stringify(s.logs)).not.toContain(s.token);
    expect(JSON.stringify(s.logs)).not.toContain(WRONG_TOKEN);
  });
  test("the grok prefix path /xai/ais/app is not the style answer", async () => {
    const s = await setup("grok", "openai");
    const res = await s.get("/xai/ais/app");
    expect(res.headers.get(APP_STYLE_HEADER)).toBeNull();
    expect(routeFor("grok", "openai", "GET", "/xai/ais/app")).not.toEqual({ kind: "serve", name: "app-style" });
  });
  test("routeFor: no provider forwards the path for any style, and near paths are not captured", () => {
    for (const provider of GATEWAY_PROVIDERS) {
      for (const style of ["anthropic", "openai", "gemini"] as const) {
        expect(routeFor(provider, style, "GET", "/ais/app")).toEqual({ kind: "serve", name: "app-style" });
        expect(routeFor(provider, style, "POST", "/ais/app")).toEqual({ kind: "deny", status: 404 });
        expect(routeFor(provider, style, "GET", "/v1/ais/app")).not.toEqual({ kind: "serve", name: "app-style" });
      }
    }
  });
});
