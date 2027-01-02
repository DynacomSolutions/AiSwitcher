import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { checkCodexRedemptionFence } from "../../src/gateway/pool-reset.ts";
import { noopMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { claudeUsageBodyOf, realtimeSocketUrl, routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  body: string;
  bytes: Uint8Array;
}

const NOW = new Date("2026-11-02T10:00:00.000Z");

let upstream: ReturnType<typeof Bun.serve>;
let seen: Seen[];
let reply: (s: Seen) => Response;
let store: MemoryGatewayStore;
let ledger: LedgerBuffer;
let usage: Record<string, PoolUsage | undefined>;
let requests: Array<{ app: string; provider: string; status: string; httpStatus: number }>;
let deps: GatewayDeps;
let refreshCalls: number;
const tokens: Record<string, string> = {};
const WRONG_APP_TOKEN = ["aisg", "abcdefgh", "SYNTHETIC_FIXTURE-wrong"].join("_");

const metrics: GatewayMetrics = { ...noopMetrics, request: (e) => void requests.push({ app: e.app, provider: e.provider, status: e.status, httpStatus: e.httpStatus }) };

async function addApp(name: string, provider: GatewayProvider, style: ApiStyle, extra: Partial<GatewayApp> = {}): Promise<void> {
  await store.putApp({ name, owner: "o", namespace: "agents", consumer: "agents", provider, style, target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...extra });
  const t = generateToken();
  await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  tokens[name] = t.token;
}

beforeEach(async () => {
  seen = [];
  refreshCalls = 0;
  requests = [];
  usage = {};
  reply = () => new Response("{}", { headers: { "content-type": "application/json" } });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const bytes = new Uint8Array(await req.arrayBuffer());
      const s: Seen = { method: req.method, url: req.url, headers: req.headers, body: new TextDecoder().decode(bytes), bytes };
      seen.push(s);
      return reply(s);
    },
  });
  store = new MemoryGatewayStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}`, accountId: "acct" }), refreshAfter401: async () => (refreshCalls++, { identity: "a", accessToken: "x" }) } as unknown as GatewayDeps["creds"],
    usageFor: async (_p, identity) => usage[identity],
    poolMembers: async () => ["a", "b"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      headers.set("x-orig-host", u.host);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, { ...init, headers });
    }) as typeof fetch,
    now: () => NOW,
    metrics,
    log: () => {},
  };
});

afterEach(async () => {
  await upstream.stop(true);
  await ledger.close();
});

async function call(app: string, path: string, init: RequestInit = {}): Promise<Response> {
  const row = await store.getApp(app);
  const ua =
    row?.provider === "codex"
      ? "codex_cli_rs/0.167.0"
      : row?.provider === "gemini"
        ? "antigravity/cli/1.5.20"
        : row?.provider === "grok"
          ? "grok-shell/1.0.79"
          : row?.provider === "kimi"
            ? "kimi-code-cli/0.26.0"
            : "claude-cli/2.1.321";
  const res = await createGatewayApp(deps).request(`http://gw.test/${app}${path}`, { ...init, headers: { authorization: `Bearer ${tokens[app]}`, "user-agent": ua, ...(init.headers as Record<string, string>) } });
  const bytes = await res.arrayBuffer();
  return new Response(bytes, { status: res.status, headers: res.headers });
}

describe("routeFor", () => {
  test("ordinary chat paths are left to the pass-through", () => {
    expect(routeFor("claude", "anthropic", "POST", "/v1/messages")).toBeUndefined();
    expect(routeFor("codex", "openai", "POST", "/responses")).toBeUndefined();
    expect(routeFor("kimi", "openai", "POST", "/chat/completions")).toBeUndefined();
  });
  test("search and fetch exist for kimi only, as POST", () => {
    expect(routeFor("kimi", "openai", "POST", "/search")).toMatchObject({ kind: "upstream", url: "https://api.kimi.com/coding/v1/search" });
    expect(routeFor("kimi", "anthropic", "POST", "/v1/fetch")).toMatchObject({ url: "https://api.kimi.com/coding/v1/fetch" });
    expect(routeFor("kimi", "openai", "GET", "/search")).toBeUndefined();
    expect(routeFor("zai", "openai", "POST", "/search")).toBeUndefined();
  });
});

describe("model lists", () => {
  const cases: Array<[GatewayProvider, ApiStyle, string, string, string]> = [
    ["claude", "anthropic", "/v1/models", "/v1/models", "api.anthropic.com"],
    ["claude", "anthropic", "/models", "/v1/models", "api.anthropic.com"],
    ["codex", "openai", "/v1/models", "/backend-api/codex/models", "chatgpt.com"],
    ["codex", "openai", "/models", "/backend-api/codex/models", "chatgpt.com"],
    ["kimi", "openai", "/v1/models", "/coding/v1/models", "api.kimi.com"],
    ["kimi", "anthropic", "/v1/models", "/coding/v1/models", "api.kimi.com"],
    ["zai", "openai", "/v1/models", "/api/coding/paas/v4/models", "api.z.ai"],
    // An Anthropic-style zai app lists the models at the same vendor path as an OpenAI-style one.
    ["zai", "anthropic", "/v1/models", "/api/coding/paas/v4/models", "api.z.ai"],
    ["zai", "anthropic", "/models", "/api/coding/paas/v4/models", "api.z.ai"],
    ["grok", "openai", "/v1/models", "/v1/models", "cli-chat-proxy.grok.com"],
    ["opencode", "openai", "/models", "/zen/go/v1/models", "opencode.ai"],
  ];
  for (const [provider, style, path, want, host] of cases) {
    test(`${provider} (${style}) ${path} goes to ${host}${want} with the gateway's own login`, async () => {
      await addApp("app", provider, style, { models: ["only-this-model"] }); // the allowlist must not block a list call
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(200);
      // A pool app asks every member (their plans can differ) and answers with the union.
      expect(seen).toHaveLength(2);
      for (const s of seen) {
        expect(new URL(s.url).pathname).toBe(want);
        expect(s.headers.get("x-orig-host")).toBe(host);
      }
      expect(seen.map((s) => s.headers.get("authorization") ?? s.headers.get("x-api-key") ?? "").sort()).toEqual([expect.stringContaining("tok-a"), expect.stringContaining("tok-b")]);
      expect(requests.at(-1)).toMatchObject({ app: "app", provider, httpStatus: 200 });
    });
  }

  test("a pinned app's list is its one member's answer, through the same union path", async () => {
    await addApp("app", "codex", "openai", { target: { kind: "pin", identity: "b" } });
    reply = () => new Response(JSON.stringify({ models: [{ slug: "m1", visibility: "list" }] }), { headers: { "content-type": "application/json", etag: 'W/"upstream"' } });
    const res = await call("app", "/models?client_version=0.167.2", { method: "GET" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-b");
    expect(await res.json()).toEqual({ models: [{ slug: "m1", visibility: "list", display_name: "M1" }] });
    // The union path gives the list its own ETag, for a pin as for a pool.
    expect(res.headers.get("etag")).toMatch(/^W\/"[0-9a-f]{32}"$/);
  });

  test("codex model-list proxy always sends client_version=99.0.0 upstream and shares one cache entry across client versions", async () => {
    await addApp("app", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    reply = () => new Response(JSON.stringify({ models: [{ slug: "gpt-6.3-astra", visibility: "list" }] }), { headers: { "content-type": "application/json" } });
    for (const path of ["/models", "/backend-api/codex/models", "/backend-api/codex/models?client_version=0.174.0", "/backend-api/codex/models?client_version=0.180.0"]) {
      seen = [];
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(200);
      // Only the first read goes upstream; every other path and client_version shares the same cached list.
      expect(seen).toHaveLength(path === "/models" ? 1 : 0);
      if (seen[0]) expect(new URL(seen[0].url).search).toBe("?client_version=99.0.0");
    }
    seen = [];
    const withLimit = await call("app", "/backend-api/codex/models?client_version=0.174.0&limit=5", { method: "GET" });
    expect(withLimit.status).toBe(200);
    expect(seen).toHaveLength(1);
    const params = new URL(seen[0]!.url).searchParams;
    expect(params.get("client_version")).toBe("99.0.0");
    expect(params.get("limit")).toBe("5");
  });

  test("a single model id and the query string are forwarded", async () => {
    await addApp("app", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    await call("app", "/v1/models/claude-x?limit=5", { method: "GET" });
    expect(seen[0]!.url).toContain("/v1/models/claude-x?limit=5");
  });

  test("a bad token still gets 401 on a list route", async () => {
    await addApp("app", "kimi", "openai");
    const res = await createGatewayApp(deps).request("http://gw.test/app/v1/models", { headers: { authorization: ["Bearer", "wrong"].join(" ") } });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });
});

describe("pool model lists are the union of every member's list", () => {
  const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const memberOf = (s: Seen): string => (s.headers.get("authorization") ?? s.headers.get("x-api-key") ?? "").replace(/^Bearer /, "").replace(/^tok-/, "");
  // Member "a" is on a small plan, member "b" on a large one (a real pool on 12 Nov 2026).
  const codexSmall = { models: [
    { slug: "gpt-reserve", visibility: "hide", priority: 1, from: "a" },
    { slug: "gpt-6-luna", visibility: "list", priority: 5, from: "a" },
    { slug: "gpt-5.6-terra", visibility: "list", priority: 8, from: "a" },
    { slug: "gpt-shared", visibility: "hide", priority: 9, from: "a" },
  ] };
  const codexLarge = { models: [
    { slug: "gpt-reserve", visibility: "hide", priority: 1, from: "b" },
    { slug: "gpt-6.1-sol", visibility: "list", priority: 2, from: "b" },
    { slug: "gpt-6-luna", visibility: "list", priority: 5, from: "b" },
    { slug: "gpt-shared", visibility: "list", priority: 9, from: "b" },
  ] };

  test("codex: every slug either member lists, once, in priority order, whichever member the pool would pick", async () => {
    await addApp("mc", "codex", "openai");
    reply = (s) => jsonRes(memberOf(s) === "a" ? codexSmall : codexLarge, 200, { etag: `W/"${memberOf(s)}"` });
    for (const busy of ["a", "b"]) {
      usage = { a: { identity: "a", windows: [{ label: "five-hour", utilization: busy === "a" ? 90 : 10 }] }, b: { identity: "b", windows: [{ label: "five-hour", utilization: busy === "b" ? 90 : 10 }] } } as unknown as Record<string, PoolUsage>;
      seen = [];
      const res = await call("mc", "/models?client_version=0.167.2", { method: "GET" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { models: Array<{ slug: string; visibility: string; from: string }> };
      expect(body.models.map((m) => m.slug)).toEqual(["gpt-reserve", "gpt-6.1-sol", "gpt-6-luna", "gpt-5.6-terra", "gpt-shared"]);
      // "list" beats "hide", and that entry's fields come from the member that lists it.
      expect(body.models.find((m) => m.slug === "gpt-shared")).toMatchObject({ visibility: "list", from: "b" });
      expect(body.models.find((m) => m.slug === "gpt-reserve")?.visibility).toBe("hide");
      // The union has its own ETag, never one member's.
      expect(res.headers.get("etag")).toMatch(/^W\/"[0-9a-f]{32}"$/);
      // Only the first round reads upstream; the second is served from the cached lists of both accounts.
      expect(seen.map(memberOf).sort()).toEqual(busy === "a" ? ["a", "b"] : []);
      for (const s of seen) {
        expect(new URL(s.url).search).toBe("?client_version=99.0.0");
        expect(s.headers.get("chatgpt-account-id")).toBe("acct");
      }
    }
    expect(requests.at(-1)).toMatchObject({ app: "mc", provider: "codex", status: "ok", httpStatus: 200 });
  });

  test("conditional headers are not sent on (a 304 from one member would leave nothing to merge)", async () => {
    await addApp("mc", "codex", "openai");
    reply = (s) => jsonRes(memberOf(s) === "a" ? codexSmall : codexLarge);
    await call("mc", "/models", { method: "GET", headers: { "if-none-match": 'W/"x"' } });
    expect(seen.every((s) => !s.headers.has("if-none-match"))).toBe(true);
  });

  test("a member that fails is left out; the others still list", async () => {
    await addApp("mc", "codex", "openai");
    reply = (s) => (memberOf(s) === "a" ? jsonRes({ error: { message: "nope" } }, 401) : jsonRes(codexLarge));
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { models: Array<{ slug: string }> }).models.map((m) => m.slug)).toContain("gpt-6.1-sol");
    expect(refreshCalls).toBe(0);
  });

  test("when no member lists, the first member's own answer is passed through", async () => {
    await addApp("mc", "codex", "openai");
    reply = (s) => jsonRes({ error: { message: `out ${memberOf(s)}` } }, 429);
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: { message: "out a" } });
    expect(requests.at(-1)).toMatchObject({ status: "upstream_error", httpStatus: 429 });
  });

  test("a pin asks only its own member", async () => {
    await addApp("mc", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    reply = (s) => jsonRes(memberOf(s) === "a" ? codexSmall : codexLarge);
    const res = await call("mc", "/models", { method: "GET" });
    expect(seen.map(memberOf)).toEqual(["a"]);
    expect(((await res.json()) as { models: Array<{ slug: string }> }).models.map((m) => m.slug)).not.toContain("gpt-6.1-sol");
  });

  test("anthropic style (claude): union by id, first_id/last_id follow the merged list", async () => {
    await addApp("cl", "claude", "anthropic");
    reply = (s) =>
      memberOf(s) === "a"
        ? jsonRes({ data: [{ type: "model", id: "claude-x" }], has_more: false, first_id: "claude-x", last_id: "claude-x" })
        : jsonRes({ data: [{ type: "model", id: "claude-x" }, { type: "model", id: "claude-y" }], has_more: false, first_id: "claude-x", last_id: "claude-y" });
    const res = await call("cl", "/v1/models?limit=1000", { method: "GET" });
    expect(await res.json()).toEqual({
      data: [
        { type: "model", id: "claude-x", display_name: "Claude X" },
        { type: "model", id: "claude-y", display_name: "Claude Y" },
      ],
      has_more: false,
      first_id: "claude-x",
      last_id: "claude-y",
    });
  });

  for (const provider of ["kimi", "zai", "grok", "opencode"] as const) {
    test(`openai style (${provider}): union by id`, async () => {
      await addApp("o", provider, "openai");
      reply = (s) => jsonRes({ object: "list", data: memberOf(s) === "a" ? [{ id: "m1", object: "model" }] : [{ id: "m1", object: "model" }, { id: "m2", object: "model" }] });
      const res = await call("o", "/v1/models", { method: "GET" });
      expect(await res.json()).toEqual({
        object: "list",
        data: [
          { id: "m1", object: "model", display_name: "M1" },
          { id: "m2", object: "model", display_name: "M2" },
        ],
      });
    });
  }

  test("a single model is answered by the first member that has it", async () => {
    await addApp("cl", "claude", "anthropic");
    reply = (s) => (memberOf(s) === "a" ? jsonRes({ type: "error", error: { type: "not_found_error", message: "no" } }, 404) : jsonRes({ type: "model", id: "claude-y" }));
    const res = await call("cl", "/v1/models/claude-y", { method: "GET" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: "model", id: "claude-y", display_name: "Claude Y" });
    expect(seen.map(memberOf)).toEqual(["a", "b"]);
  });

  test("a single model no member has keeps the first member's answer", async () => {
    await addApp("cl", "claude", "anthropic");
    reply = (s) => jsonRes({ type: "error", error: { type: "not_found_error", message: `no ${memberOf(s)}` } }, 404);
    const res = await call("cl", "/v1/models/claude-z", { method: "GET" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("no a");
  });

  test("the daily token cap still applies", async () => {
    await addApp("mc", "codex", "openai", { dailyTokens: 0 });
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(0);
  });
});

describe("model lists never hit the reserve", () => {
  const full: PoolUsage = { status: "live", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 100, resetsAt: "2026-11-05T09:00:00.000Z" }] };
  const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const codexList = { models: [{ slug: "gpt-6.2-astra", visibility: "list", priority: 1 }] };

  test("a pinned codex app at its reserve still lists models (the live empty-list bug)", async () => {
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" }, reservePercent: 100 });
    usage.a = full;
    reply = () => jsonRes(codexList);
    // The live codex client asks /backend-api/models and sends its placeholder login id. /models and /v1/models must answer the same.
    // A codex client with chatgpt_base_url asks /backend-api/codex/models?client_version=...
    for (const path of ["/models", "/v1/models", "/backend-api/models", "/backend-api/codex/models", "/backend-api/codex/models?client_version=1"]) {
      seen = [];
      const res = await call("cx", path, { method: "GET", headers: { "chatgpt-account-id": "ais-cx" } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { models: Array<{ slug: string }> }).models.map((m) => m.slug)).toEqual(["gpt-6.2-astra"]);
      // One upstream read in all; every other path and client_version shares the account's cached list.
      expect(seen.map((s) => s.headers.get("authorization"))).toEqual(path === "/models" ? ["Bearer tok-a"] : []);
      expect(requests.at(-1)).toMatchObject({ app: "cx", provider: "codex", status: "ok", httpStatus: 200 });
    }
  });

  test("only GET /codex/models is a list: the rest of /codex/* keeps the reserve", async () => {
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" }, reservePercent: 90 });
    usage.a = full;
    reply = () => jsonRes(codexList);
    for (const [method, path] of [["POST", "/backend-api/codex/models"], ["GET", "/backend-api/codex/models/x"], ["POST", "/backend-api/codex/responses"]] as const) {
      seen = [];
      const res = await call("cx", path, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status).toBe(429);
      expect(seen).toHaveLength(0);
    }
  });

  test("a pin with a dead login answers 401 on the list, not a bare 502", async () => {
    const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    deps.creds = { get: async () => { throw new GatewayCredentialError("login-dead", "codex", "a"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
    const res = await call("cx", "/models", { method: "GET" });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  test("a transient login failure on every member answers 502 with the client message", async () => {
    const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
    await addApp("mc", "codex", "openai");
    deps.creds = { get: async () => { throw new GatewayCredentialError("refresh-failed", "codex", "a"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(502);
  });

  test("the union leaves out logged-out members, and preserves the last-known catalogue with explicit age when all become logged out", async () => {
    await addApp("mc", "codex", "openai");
    (deps.creds as unknown as { loggedOut: (p: string, n: string) => Promise<boolean> }).loggedOut = async (_p, n) => n === "a";
    reply = () => jsonRes(codexList);
    expect((await call("mc", "/models", { method: "GET" })).status).toBe(200);
    expect(seen.map((s) => s.headers.get("authorization"))).toEqual(["Bearer tok-b"]);
    seen = [];
    (deps.creds as unknown as { loggedOut: () => Promise<boolean> }).loggedOut = async () => true;
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-models-cache")).toBe("stale");
    expect(res.headers.get("x-ais-models-stale-reason")).toBe("no_eligible_login");
    expect(res.headers.get("x-ais-models-age-seconds")).toBe("0");
    expect(res.headers.get("age")).toBe("0");
    // Logged-out members are never polled or looped over when all members are logged out.
    expect(seen).toHaveLength(0);
  });

  test("a chat request of the same pinned app at its reserve still gets the native limit answer", async () => {
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" }, reservePercent: 90 });
    usage.a = full;
    const res = await call("cx", "/v1/responses", { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("usage_limit_reached");
    expect(seen).toHaveLength(0);
  });

  test("a pinned claude app at its reserve lists models and reads one model", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" }, reservePercent: 70 });
    usage.a = { status: "live", maxUtilization: 90, capturedAt: NOW.toISOString() };
    reply = (s) => jsonRes(s.url.endsWith("/claude-x") ? { type: "model", id: "claude-x" } : { data: [{ type: "model", id: "claude-x" }], has_more: false, first_id: "claude-x", last_id: "claude-x" });
    const list = await call("cl", "/v1/models", { method: "GET" });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id)).toEqual(["claude-x"]);
    const one = await call("cl", "/v1/models/claude-x", { method: "GET" });
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ type: "model", id: "claude-x", display_name: "Claude X" });
  });

  test("a pool with every member at its reserve still lists the union", async () => {
    await addApp("mc", "codex", "openai", { reservePercent: 50 });
    usage.a = full;
    usage.b = full;
    reply = (s) => jsonRes({ models: [{ slug: s.headers.get("authorization") === "Bearer tok-a" ? "m-a" : "m-b", visibility: "list", priority: 1 }] });
    const res = await call("mc", "/models", { method: "GET" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { models: Array<{ slug: string }> }).models.map((m) => m.slug).sort()).toEqual(["m-a", "m-b"]);
    expect(seen).toHaveLength(2);
  });

  test("an upstream quota answer for a pin's model list passes through unchanged", async () => {
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    usage.a = full;
    const body = '{"error":{"type":"usage_limit_reached","message":"upstream says full SYNTHETIC_FIXTURE","resets_at":1793622600}}';
    reply = () => new Response(body, { status: 429, headers: { "content-type": "application/json", "retry-after": "1234" } });
    const res = await call("cx", "/models", { method: "GET" });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(body);
    expect(res.headers.get("retry-after")).toBe("1234");
    expect(requests.at(-1)).toMatchObject({ app: "cx", provider: "codex", status: "upstream_error", httpStatus: 429 });
  });

  test("no identities still rejects chat, and an empty pool cannot list", async () => {
    await addApp("mc", "codex", "openai");
    deps.poolMembers = async () => [];
    const chat = await call("mc", "/v1/responses", { method: "POST", body: "{}" });
    expect(chat.status).toBe(429);
    expect(((await chat.json()) as { error: { message: string } }).error.message).toContain("no identities configured");
    const list = await call("mc", "/models", { method: "GET" });
    expect(list.status).toBe(502);
    expect(seen).toHaveLength(0);
  });

  test("the daily side cap still applies to a pin's list at its reserve", async () => {
    await addApp("cx", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    usage.a = full;
    deps.sideDailyLimit = 1;
    reply = () => jsonRes(codexList);
    expect((await call("cx", "/models", { method: "GET" })).status).toBe(200);
    const second = await call("cx", "/models", { method: "GET" });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: { message: string } }).error.message).toContain("daily limit for list, search and speech calls");
  });

  test("the daily token cap still applies to a pin's list", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" }, dailyTokens: 0 });
    const res = await call("cl", "/v1/models", { method: "GET" });
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(0);
  });
});

describe("kimi search and fetch", () => {
  test("search is posted to the coding service with the login, body untouched, and ignores the model allowlist", async () => {
    await addApp("k", "kimi", "openai", { models: ["kimi-for-coding"] });
    reply = () => new Response(JSON.stringify({ search_results: [] }), { headers: { "content-type": "application/json" } });
    const res = await call("k", "/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text_query: "bun test", limit: 3 }) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ search_results: [] });
    expect(seen[0]!.method).toBe("POST");
    expect(new URL(seen[0]!.url).pathname).toBe("/coding/v1/search");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    expect(JSON.parse(seen[0]!.body)).toEqual({ text_query: "bun test", limit: 3 });
  });

  test("fetch keeps the client's accept header", async () => {
    await addApp("k", "kimi", "anthropic");
    reply = () => new Response("# page", { headers: { "content-type": "text/markdown" } });
    const res = await call("k", "/v1/fetch", { method: "POST", headers: { accept: "text/markdown", "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com" }) });
    expect(await res.text()).toBe("# page");
    expect(new URL(seen[0]!.url).pathname).toBe("/coding/v1/fetch");
    expect(seen[0]!.headers.get("accept")).toBe("text/markdown");
  });

  test("the daily token cap still applies", async () => {
    await addApp("k", "kimi", "openai", { dailyTokens: 0 });
    const res = await call("k", "/search", { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(0);
  });
});

describe("speech to text", () => {
  test("a multipart upload reaches the ChatGPT transcribe endpoint byte for byte, with the account login", async () => {
    await addApp("c", "codex", "openai", { models: ["gpt-5"] });
    reply = () => new Response(JSON.stringify({ text: "hello" }), { headers: { "content-type": "application/json" } });
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array([1, 2, 3, 250])], { type: "audio/wav" }), "a.wav");
    form.append("model", "gpt-4o-mini-transcribe");
    const res = await call("c", "/v1/audio/transcriptions", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "hello" });
    expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/transcribe");
    expect(seen[0]!.headers.get("x-orig-host")).toBe("chatgpt.com");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    expect(seen[0]!.headers.get("chatgpt-account-id")).toBe("acct");
    expect(seen[0]!.headers.get("content-type")).toContain("multipart/form-data");
    expect(seen[0]!.body).toContain("gpt-4o-mini-transcribe");
  });

  test("only POST, and only codex apps", async () => {
    await addApp("z", "zai", "openai");
    await call("z", "/v1/audio/transcriptions", { method: "POST", body: "x" });
    expect(new URL(seen[0]!.url).pathname).toBe("/api/coding/paas/v4/v1/audio/transcriptions"); // plain pass-through, not rewritten
  });
});

describe("served from pool state", () => {
  test("claude usage shows the least-used member's windows and never calls the provider", async () => {
    await addApp("cl", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 90, capturedAt: "", windows: [{ label: "five-hour", utilization: 90, resetsAt: "2026-11-02T12:00:00.000Z" }, { label: "seven-day", utilization: 40 }] };
    usage.b = { status: "live", maxUtilization: 30, capturedAt: "", windows: [{ label: "five-hour", utilization: 30, resetsAt: "2026-11-02T13:00:00.000Z" }, { label: "seven-day", utilization: 10, resetsAt: "2026-11-05T00:00:00.000Z" }] };
    const res = await call("cl", "/api/oauth/usage", { method: "GET" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ five_hour: { utilization: 30, resets_at: "2026-11-02T13:00:00.000Z" }, seven_day: { utilization: 10, resets_at: "2026-11-05T00:00:00.000Z" } });
    expect(seen).toHaveLength(0);
    expect(requests.at(-1)).toMatchObject({ provider: "claude", status: "ok", httpStatus: 200 });
  });

  test("claude usage carries a model-scoped window as a limits[] weekly_scoped entry, and none without one", async () => {
    const base = [{ label: "five-hour", utilization: 30, resetsAt: "2026-11-02T13:00:00.000Z" }, { label: "seven-day", utilization: 10, resetsAt: "2026-11-05T00:00:00.000Z" }];
    const withFable = claudeUsageBodyOf({ status: "live", maxUtilization: 30, capturedAt: "", windows: [...base, { label: "seven-day (Fable)", model: "Fable", utilization: 75, resetsAt: "2026-11-05T01:00:00.000Z" }] });
    expect(withFable).toMatchObject({ five_hour: { utilization: 30 }, seven_day: { utilization: 10 } });
    expect(withFable.limits).toEqual([
      { kind: "session", group: "session", percent: 30, resets_at: "2026-11-02T13:00:00.000Z", scope: null },
      { kind: "weekly_all", group: "weekly", percent: 10, resets_at: "2026-11-05T00:00:00.000Z", scope: null },
      { kind: "weekly_scoped", group: "weekly", percent: 75, resets_at: "2026-11-05T01:00:00.000Z", scope: { model: { id: null, display_name: "Fable" }, surface: null } },
    ]);
    const without = claudeUsageBodyOf({ status: "live", maxUtilization: 30, capturedAt: "", windows: base });
    expect(without).not.toHaveProperty("limits");
  });

  test("a claude pool's usage carries the chosen member's Fable window, and a full Fable window does not unselect it", async () => {
    await addApp("cl", "claude", "anthropic");
    const win = [{ label: "five-hour", utilization: 20, resetsAt: "2026-11-02T13:00:00.000Z" }, { label: "seven-day", utilization: 10, resetsAt: "2026-11-05T00:00:00.000Z" }];
    usage.a = { status: "live", maxUtilization: 60, capturedAt: "", windows: [{ label: "five-hour", utilization: 60 }, { label: "seven-day", utilization: 50 }] };
    usage.b = { status: "live", maxUtilization: 20, capturedAt: "", windows: [...win, { label: "seven-day (Fable)", model: "Fable", utilization: 100, resetsAt: "2026-11-05T01:00:00.000Z" }] };
    const body = (await (await call("cl", "/api/oauth/usage", { method: "GET" })).json()) as { five_hour: { utilization: number }; limits: unknown[] };
    expect(body.five_hour.utilization).toBe(20); // b is still the least used on account-wide windows
    expect(body.limits).toContainEqual({ kind: "weekly_scoped", group: "weekly", percent: 100, resets_at: "2026-11-05T01:00:00.000Z", scope: { model: { id: null, display_name: "Fable" }, surface: null } });
  });

  test("claude usage with no figures answers 503 usage_unavailable instead of 200 with null windows", async () => {
    await addApp("cl", "claude", "anthropic");
    const res = await call("cl", "/api/oauth/usage", { method: "GET" });
    expect(res.status).toBe(503);
    expect(res.headers.get("x-ais-gateway-error")).toBe("usage_unavailable");
  });

  test("these claude routes are not special for a provider without them", async () => {
    await addApp("o", "opencode", "openai");
    await call("o", "/api/oauth/usage", { method: "GET" });
    expect(seen).toHaveLength(1); // plain pass-through
  });

  for (const path of ["/api/codex/rate-limit-reset-credits", "/wham/rate-limit-reset-credits", "/rate-limit-reset-credits"]) {
    test(`codex ${path} returns only the summed count`, async () => {
      await addApp("c", "codex", "openai");
      reply = (s) => new Response(JSON.stringify({ available_count: s.headers.get("authorization") === "Bearer tok-a" ? 2 : 1, account_id: "leak", email: "leak@example.com" }));
      const res = await call("c", path, { method: "GET" });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ available_count: 3 });
      expect(text).not.toContain("leak");
      expect(seen.map((s) => new URL(s.url).pathname)).toEqual(["/backend-api/wham/rate-limit-reset-credits", "/backend-api/wham/rate-limit-reset-credits"]);
    });
  }

  test("codex reset credits read from the usage summary shape and unknown member inventory stays unavailable", async () => {
    await addApp("c", "codex", "openai");
    let n = 0;
    reply = () => (++n === 1 ? new Response("nope", { status: 500 }) : new Response(JSON.stringify({ rate_limit_reset_credits: { available_count: 4 } })));
    const res = await call("c", "/wham/rate-limit-reset-credits", { method: "GET" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { message: "AIS gateway: reset credit figures are not available for every account in this app" } });
  });

  test("codex reset credits: 502 when no member can be read", async () => {
    await addApp("c", "codex", "openai");
    reply = () => new Response("nope", { status: 500 });
    expect((await call("c", "/api/codex/rate-limit-reset-credits", { method: "GET" })).status).toBe(502);
  });

  for (const path of ["/backend-api/wham/rate-limit-reset-credits", "/backend-api/api/codex/rate-limit-reset-credits"]) {
    test(`codex reset credits are served under the ChatGPT ${path}`, async () => {
      await addApp("c", "codex", "openai");
      reply = () => new Response(JSON.stringify({ available_count: 1 }));
      expect(await (await call("c", path, { method: "GET" })).json()).toEqual({ available_count: 2 });
    });
  }

  const codexUsageA = (): PoolUsage => ({ status: "live", maxUtilization: 60, capturedAt: "", windows: [{ label: "session", utilization: 60, resetsAt: "2026-11-02T11:00:00.000Z" }, { label: "week", utilization: 20, resetsAt: "2026-11-07T10:00:00.000Z" }] });
  const codexUsageB = (): PoolUsage => ({ status: "live", maxUtilization: 30, capturedAt: "", windows: [{ label: "session", utilization: 12.6, resetsAt: "2026-11-02T12:00:00.000Z" }, { label: "week", utilization: 30, resetsAt: "2026-11-08T10:00:00.000Z" }] });
  const nowSec = NOW.getTime() / 1000;

  for (const path of ["/wham/usage", "/api/codex/usage", "/backend-api/wham/usage", "/backend-api/api/codex/usage", "/backend-api//wham/usage/"]) {
    test(`codex ${path} shows the least-used member's windows in the ChatGPT shape, with no upstream call`, async () => {
      await addApp("c", "codex", "openai");
      usage.a = codexUsageA();
      usage.b = codexUsageB();
      const res = await call("c", path, { method: "GET" });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        plan_type: "pro",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 13, limit_window_seconds: 18_000, reset_after_seconds: 7_200, reset_at: nowSec + 7_200 },
          secondary_window: { used_percent: 30, limit_window_seconds: 604_800, reset_after_seconds: 6 * 86_400, reset_at: nowSec + 6 * 86_400 },
        },
      });
      expect(text).not.toContain("tok-");
      expect(seen).toHaveLength(0);
      expect(requests.at(-1)).toMatchObject({ provider: "codex", status: "ok", httpStatus: 200 });
    });
  }

  test("codex usage of a pool shows a full window as limit_reached", async () => {
    await addApp("c", "codex", "openai");
    usage.a = { ...codexUsageA(), windows: [{ label: "session", utilization: 100 }, { label: "week", utilization: 20, resetsAt: "2026-11-07T10:00:00.000Z" }] };
    const body = (await (await call("c", "/backend-api/wham/usage", { method: "GET" })).json()) as { rate_limit: Record<string, unknown> };
    expect(body.rate_limit).toMatchObject({ allowed: false, limit_reached: true, primary_window: { used_percent: 100, reset_at: nowSec + 18_000 }, secondary_window: { used_percent: 20 } });
  });

  test("codex usage keeps each window's own length: a monthly-only account is one 30-day primary window", async () => {
    await addApp("c", "codex", "openai");
    usage.a = { status: "live", maxUtilization: 99, capturedAt: "", windows: [{ label: "month", utilization: 99, resetsAt: "2026-11-20T10:00:00.000Z" }] };
    const body = (await (await call("c", "/backend-api/wham/usage", { method: "GET" })).json()) as { rate_limit: Record<string, unknown> };
    expect(body.rate_limit).toEqual({ allowed: true, limit_reached: false, primary_window: { used_percent: 99, limit_window_seconds: 30 * 86_400, reset_after_seconds: 18 * 86_400, reset_at: nowSec + 18 * 86_400 }, secondary_window: null });
  });

  test("codex usage orders windows by length whatever their order, and reads ~Nh/~Nd labels", async () => {
    await addApp("c", "codex", "openai");
    usage.a = { status: "live", maxUtilization: 40, capturedAt: "", windows: [{ label: "~3d", utilization: 40 }, { label: "~2h", utilization: 10 }, { label: "mystery", utilization: 90 }] };
    const body = (await (await call("c", "/backend-api/wham/usage", { method: "GET" })).json()) as { rate_limit: { primary_window: Record<string, number>; secondary_window: Record<string, number> } };
    expect(body.rate_limit.primary_window).toMatchObject({ used_percent: 10, limit_window_seconds: 7_200 });
    expect(body.rate_limit.secondary_window).toMatchObject({ used_percent: 40, limit_window_seconds: 3 * 86_400 });
  });

  test("codex usage with no figures is 502, not an invented 0%", async () => {
    await addApp("c", "codex", "openai");
    expect((await call("c", "/backend-api/wham/usage", { method: "GET" })).status).toBe(502);
    expect(seen).toHaveLength(0);
  });

  const reading = (windows: NonNullable<PoolUsage["windows"]>): PoolUsage => ({ status: "live", maxUtilization: Math.max(...windows.map((w) => w.utilization)), capturedAt: "", windows });
  const claudeShape = async (app: string): Promise<Record<string, unknown>> => (await call(app, "/api/oauth/usage", { method: "GET" })).json() as Promise<Record<string, unknown>>;
  const mappings: Array<[string, GatewayProvider, NonNullable<PoolUsage["windows"]>, unknown, unknown]> = [
    ["kimi session + week", "kimi", [{ label: "session", utilization: 12, resetsAt: "2026-11-02T11:00:00.000Z" }, { label: "week", utilization: 30, resetsAt: "2026-11-07T10:00:00.000Z" }], { utilization: 12, resets_at: "2026-11-02T11:00:00.000Z" }, { utilization: 30, resets_at: "2026-11-07T10:00:00.000Z" }],
    ["kimi session + month (month fills seven_day)", "kimi", [{ label: "month", utilization: 55, resetsAt: "2026-11-20T00:00:00.000Z" }, { label: "session", utilization: 5 }], { utilization: 5, resets_at: null }, { utilization: 55, resets_at: "2026-11-20T00:00:00.000Z" }],
    ["zai session + week", "zai", [{ label: "session", utilization: 7, resetsAt: "2026-11-02T14:00:00.000Z" }, { label: "week", utilization: 21 }, { label: "web tools", utilization: 99 }], { utilization: 7, resets_at: "2026-11-02T14:00:00.000Z" }, { utilization: 21, resets_at: null }],
    ["kimi ~Nh and ~Nd labels", "kimi", [{ label: "~3d", utilization: 40 }, { label: "~2h", utilization: 10 }], { utilization: 10, resets_at: null }, { utilization: 40, resets_at: null }],
    ["kimi week only", "kimi", [{ label: "week", utilization: 40 }], null, { utilization: 40, resets_at: null }],
  ];
  for (const [name, provider, windows, five, seven] of mappings) {
    test(`${provider} Claude-style usage: ${name}, with no upstream call`, async () => {
      await addApp("k", provider, "anthropic");
      usage.a = reading(windows);
      const res = await call("k", "/api/oauth/usage", { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ five_hour: five, seven_day: seven, seven_day_opus: null, seven_day_sonnet: null, extra_usage: null });
      expect(seen).toHaveLength(0);
    });
  }

  test("a ~17d window is not taken for the week window", async () => {
    await addApp("k", "kimi", "anthropic");
    usage.a = reading([{ label: "~17d", utilization: 80 }, { label: "week", utilization: 20 }]);
    expect(await claudeShape("k")).toMatchObject({ seven_day: { utilization: 20 } });
  });

  test("an openai-style kimi or zai app is denied Claude-style usage and profile, nothing goes upstream", async () => {
    await addApp("ko", "kimi", "openai");
    await addApp("zo", "zai", "openai");
    for (const app of ["ko", "zo"]) for (const path of ["/api/oauth/usage", "/api/oauth/profile"]) expect((await call(app, path, { method: "GET" })).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  test("kimi Claude-style usage with no readings is 502, never an invented 0%", async () => {
    await addApp("k", "kimi", "anthropic");
    expect((await call("k", "/api/oauth/usage", { method: "GET" })).status).toBe(502);
    usage.a = reading([{ label: "mystery", utilization: 5 }]);
    expect((await call("k", "/api/oauth/usage", { method: "GET" })).status).toBe(502);
    expect(seen).toHaveLength(0);
    expect(await claudeShape("k")).toMatchObject({ type: "error" });
  });

  for (const provider of ["kimi", "zai"] as const) {
    test(`${provider} Claude-style profile is synthetic, stable and carries no member data`, async () => {
      await addApp(`t3-${provider}`, provider, "anthropic");
      const first = (await (await call(`t3-${provider}`, "/api/oauth/profile", { method: "GET" })).json()) as { account: Record<string, unknown>; organization: Record<string, unknown> };
      const again = (await (await call(`t3-${provider}`, "/api/oauth/profile", { method: "GET" })).json()) as typeof first;
      expect(again).toEqual(first);
      expect(first.account).toMatchObject({ email: `t3-${provider}@gateway.invalid`, display_name: expect.stringContaining("(AIS gateway)") });
      expect(first.account.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(first.organization).toMatchObject({ organization_type: "claude_max", has_extra_usage_enabled: false, rate_limit_tier: expect.any(String) });
      expect(first.organization.uuid).not.toBe(first.account.uuid);
      expect(seen).toHaveLength(0);
    });
  }

  test("the bare /backend-api prefix names nothing: 404, never reaches the provider", async () => {
    await addApp("c", "codex", "openai");
    expect((await call("c", "/backend-api", { method: "GET" })).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  const modelBody = (model: string): string => JSON.stringify({ model, input: "x" });
  for (const [method, path, want] of [
    ["POST", "/backend-api/codex/responses", "/backend-api/codex/responses"],
    ["POST", "/backend-api/%63odex/responses", "/backend-api/%63odex/responses"],
    ["POST", "/backend-api/codex;x/responses", "/backend-api/codex;x/responses"],
    ["POST", "/backend-api/%2563odex/responses", "/backend-api/%2563odex/responses"],
    ["POST", "/%62ackend-api/CODEX/responses", "/backend-api/CODEX/responses"],
    ["POST", "/backend-api/conversation", "/backend-api/conversation"],
    ["POST", "/backend-api/f/conversation", "/backend-api/f/conversation"],
    ["POST", "/backend-api/wham/tasks", "/backend-api/wham/tasks"],
    ["POST", "/wham/tasks/abc/retry", "/backend-api/wham/tasks/abc/retry"],
  ] as const) {
    test(`codex ${method} ${path} runs a model: the model path (allowlist, ledger), never an account forward`, async () => {
      await addApp("c", "codex", "openai", { models: ["only-this-model"] });
      const refused = await call("c", path, { method, body: modelBody("other-model") });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(seen).toHaveLength(0);
      const ok = await call("c", path, { method, body: modelBody("only-this-model") });
      expect(ok.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(new URL(seen[0]!.url).pathname.toLowerCase()).toBe(want.toLowerCase());
      expect(requests.filter((r) => r.status === "ok")).toHaveLength(1); // a ledger/metrics row, as for chat
    });
  }
  test("codex cloud task listings are account reads: forwarded, no model path", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    await call("c", "/backend-api/wham/tasks/list", { method: "GET" });
    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/wham/tasks/list");
  });
  test("a codex model call that hits the daily token cap is refused like chat", async () => {
    await addApp("c", "codex", "openai", { dailyTokens: 1 });
    await store.appendUsage([{ ts: NOW.toISOString(), app: "c", provider: "codex", identity: "a", inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false }]);
    expect((await call("c", "/backend-api/conversation", { method: "POST", body: modelBody("m") })).status).toBe(429);
    expect(seen).toHaveLength(0);
  });

  test("a codex account path is forwarded as the client wrote it (case kept), classified in normal form", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    await call("c", "/BACKEND-api/files/file-AbC123", { method: "GET" });
    expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/files/file-AbC123");
  });
  for (const path of ["/backend-api/api_keys", "/backend-api/oauth/token", "/backend-api/accounts/x/API_KEYS"]) {
    test(`codex ${path} mints a credential: 403, nothing sent`, async () => {
      await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
      expect((await call("c", path, { method: "POST", body: "{}" })).status).toBe(403);
      expect(seen).toHaveLength(0);
    });
  }

  test("codex usage paths are not served for another provider", async () => {
    await addApp("k", "kimi", "openai");
    await call("k", "/backend-api/wham/usage", { method: "GET" });
    expect(seen).toHaveLength(1); // plain pass-through
  });
});

describe("claude account paths", () => {
  const forwarded = ["/api/oauth/account", "/API/oauth/account", "/api/oauth//account", "/api//oauth/account", "//api/oauth/account", "/%61pi/oauth/account", "/api/oauth/account;x=1", "/api/oauth/userinfo", "/api/oauth/claude_cli/roles", "/api/claude_cli_profile", "/api/organizations", "/api/bootstrap", "/api/oauth/profile", "/api/oauth//profile", "//api/oauth/profile"];
  for (const path of forwarded) {
    test(`${path} is forwarded with the member's login, never the app token`, async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      const res = await call("cl", path, { method: "GET" });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
      expect(seen[0]!.headers.get("authorization")).not.toContain("aisg_");
      expect(await res.text()).not.toContain("tok-");
    });
  }
  test("a pool app's profile is made up per app: no upstream call, no member email", async () => {
    await addApp("cl", "claude", "anthropic");
    await addApp("cl2", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 80, capturedAt: "" };
    usage.b = { status: "live", maxUtilization: 10, capturedAt: "" };
    reply = () => Response.json({ account: { uuid: "acct-b", email: "b@example.com" }, organization: { uuid: "org-b" } });
    const res = await call("cl", "/api/oauth/profile", { method: "GET" });
    expect(res.status).toBe(200);
    const p = (await res.json()) as { account: { uuid: string; email: string }; organization: { uuid: string } };
    expect(seen).toHaveLength(0);
    expect(JSON.stringify(p)).not.toContain("b@example.com");
    expect(p.account.email).toBe("cl@gateway.invalid");
    const other = (await (await call("cl2", "/api/oauth/profile", { method: "GET" })).json()) as typeof p;
    expect(other.account.email).not.toBe(p.account.email);
    expect(other.account.uuid).not.toBe(p.account.uuid);
    expect(other.organization.uuid).not.toBe(p.organization.uuid);
    expect(seen).toHaveLength(0);
  });
  test("a pinned app's usage with cedar_ember is the member's own body", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    const body = { five_hour: { utilization: 3 }, cedar_ember: { eligible: true, grants: [{ id: "grant-a", resets_left: 2, paused: false, usable_now: true }], next_grant_id: "grant-a" } };
    reply = () => Response.json(body);
    const res = await call("cl", "/api/oauth/usage?cedar_ember=1&skip_spend=1", { method: "GET", headers: { "anthropic-beta": "oauth-2025-04-20" } });
    expect(await res.json()).toEqual(body);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain("/api/oauth/usage?cedar_ember=1&skip_spend=1");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    expect(requests.at(-1)).toMatchObject({ provider: "claude", status: "ok", httpStatus: 200 });
  });
  // Incident 12 Nov 2026: T3's pinned usage reads mostly got Anthropic's 429 (the gateway's poll shares the token), so
  // T3 showed no limits and no reset credits.
  test("a pinned app's usage read is shared for a while and a 429 is answered with the last good body", async () => {
    let t = NOW.getTime();
    deps.now = () => new Date(t);
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    const gw = createGatewayApp(deps); // one gateway: the cache lives in it
    const call = async (app: string, p: string, init: RequestInit = {}): Promise<Response> => await gw.request(`http://gw.test/${app}${p}`, { ...init, headers: { authorization: `Bearer ${tokens[app]}`, "user-agent": "claude-cli/2.1.321" } });
    const body = { seven_day: { utilization: 70 }, cedar_ember: { eligible: true, grants: [{ id: "grant-a", resets_left: 2 }] } };
    let limited = false;
    reply = () => (limited ? new Response("{}", { status: 429, headers: { "retry-after": "60" } }) : Response.json(body));
    const path = "/api/oauth/usage?cedar_ember=1";
    expect(await (await call("cl", path, { method: "GET" })).json()).toEqual(body);
    t += 10_000;
    expect(await (await call("cl", path, { method: "GET" })).json()).toEqual(body);
    expect(seen).toHaveLength(1); // shared: no second upstream read
    limited = true;
    t += 60_000;
    const res = await call("cl", path, { method: "GET" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body); // the 429 is covered by the last good body
    expect(seen).toHaveLength(2);
    // A plain read (no cedar_ember) has its own entry: with nothing good yet and no poll data, it is a 503, never a 429
    // (Claude Code remembers a 429 per bearer for about an hour).
    const plain = await call("cl", "/api/oauth/usage", { method: "GET" });
    expect(plain.status).toBe(503);
    expect(await plain.json()).toMatchObject({ type: "error" });
  });
  describe("pinned claude app: usage from the gateway poll, profile that never fails", () => {
    const poll = (over: Record<string, unknown> = {}) => ({
      status: "live" as const,
      maxUtilization: 41,
      capturedAt: NOW.toISOString(),
      windows: [
        { label: "five-hour", utilization: 12, resetsAt: "2026-11-18T20:00:00Z" },
        { label: "seven-day", utilization: 41, resetsAt: "2026-11-22T00:00:00Z" },
      ],
      ...over,
    });
    test("empty cache, upstream 429 and poll data: 200 with the poll body", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      usage.a = poll({ capturedAt: new Date(NOW.getTime() - 3_600_000).toISOString() }); // too old to skip Anthropic
      reply = () => new Response("{}", { status: 429, headers: { "retry-after": "60" } });
      const res = await call("cl", "/api/oauth/usage", { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ five_hour: { utilization: 12, resets_at: "2026-11-18T20:00:00Z" }, seven_day: { utilization: 41, resets_at: "2026-11-22T00:00:00Z" }, seven_day_opus: null, seven_day_sonnet: null, extra_usage: null });
      expect(seen).toHaveLength(1);
    });
    test("empty cache, upstream 429 or 500 and no poll data: 503, never 429", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      for (const status of [429, 500]) {
        reply = () => new Response("{}", { status });
        const res = await call("cl", "/api/oauth/usage", { method: "GET" });
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBeNull();
      }
    });
    test("fresh poll data is served without calling Anthropic", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      usage.a = poll();
      const res = await call("cl", "/api/oauth/usage", { method: "GET" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { five_hour: { utilization: number } }).five_hour.utilization).toBe(12);
      expect(seen).toHaveLength(0);
    });
    test("a read for reset grants still asks Anthropic, and falls back to the poll body on a 429", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      usage.a = poll();
      reply = () => new Response("{}", { status: 429 });
      const res = await call("cl", "/api/oauth/usage?cedar_ember=1", { method: "GET" });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(((await res.json()) as { seven_day: { utilization: number } }).seven_day.utilization).toBe(41);
    });
    test("profile is the member's own profile, forwarded with the member login", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      const body = { account: { uuid: "acct-a" }, organization: { uuid: "org-a", organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" } };
      reply = () => Response.json(body);
      const res = await call("cl", "/api/oauth/profile", { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(body);
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    });
    for (const status of [401, 403, 429, 503]) {
      test(`profile that Anthropic refuses with ${status} is a synthesised 200 profile`, async () => {
        await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
        reply = () => new Response("{}", { status });
        const res = await call("cl", "/api/oauth/profile", { method: "GET" });
        expect(res.status).toBe(200);
        const p = (await res.json()) as { organization: { organization_type: string; rate_limit_tier: string } };
        expect(p.organization.organization_type).toBeString();
        expect(p.organization.rate_limit_tier).toBeString();
        expect(JSON.stringify(p)).not.toContain("tok-");
      });
    }
    test("pinned profile serves from cache within 10 minutes and revalidates in background afterwards", async () => {
      let t = NOW.getTime();
      deps.now = () => new Date(t);
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      const gw = createGatewayApp(deps);
      const req = () => gw.request("http://gw.test/cl/api/oauth/profile", { method: "GET", headers: { authorization: `Bearer ${tokens["cl"]}`, "user-agent": "claude-cli/2.1.321" } });
      let seq = 0;
      reply = () => Response.json({ account: { uuid: `acct-${++seq}` }, organization: { uuid: "org-a" } });
      const first = await req();
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ account: { uuid: "acct-1" }, organization: { uuid: "org-a" } });
      expect(seen).toHaveLength(1);
      t += 9 * 60_000;
      const cached = await req();
      expect(cached.status).toBe(200);
      expect(await cached.json()).toEqual({ account: { uuid: "acct-1" }, organization: { uuid: "org-a" } });
      expect(seen).toHaveLength(1);
      t += 2 * 60_000;
      const stale = await req();
      expect(stale.status).toBe(200);
      expect(await stale.json()).toEqual({ account: { uuid: "acct-1" }, organization: { uuid: "org-a" } });
      // Wait for the background SWR refresh to settle, then verify the next read serves the updated profile.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(seen).toHaveLength(2);
      const refreshed = await req();
      expect(refreshed.status).toBe(200);
      expect(await refreshed.json()).toEqual({ account: { uuid: "acct-2" }, organization: { uuid: "org-a" } });
      expect(seen).toHaveLength(2);
    });
    test("concurrent pinned profile requests for the same member coalesce into one upstream call", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      const body = { account: { uuid: "acct-a" }, organization: { uuid: "org-a", organization_type: "claude_max" } };
      let calls = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      deps.fetch = (async () => {
        calls += 1;
        await gate;
        return Response.json(body);
      }) as unknown as typeof fetch;
      const gw = createGatewayApp(deps);
      const req = () => gw.request("http://gw.test/cl/api/oauth/profile", { method: "GET", headers: { authorization: `Bearer ${tokens["cl"]}`, "user-agent": "claude-cli/2.1.321" } });
      const pending = Array.from({ length: 6 }, () => req());
      await Promise.resolve();
      release();
      const responses = await Promise.all(pending);
      expect(calls).toBe(1);
      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(body);
      }
    });
    for (const failure of ["429", "503", "network"] as const) {
      test(`pinned profile serves stale cached body within 24 hours on upstream ${failure}, then synthetic after 24 hours`, async () => {
        let t = NOW.getTime();
        deps.now = () => new Date(t);
        await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
        const body = { account: { uuid: "acct-a" }, organization: { uuid: "org-a", organization_type: "claude_pro" } };
        let fail = false;
        let calls = 0;
        deps.fetch = (async () => {
          calls += 1;
          if (!fail) return Response.json(body);
          if (failure === "network") throw new TypeError("connect failed");
          return new Response("{}", { status: Number(failure) });
        }) as unknown as typeof fetch;
        const gw = createGatewayApp(deps);
        const req = () => gw.request("http://gw.test/cl/api/oauth/profile", { method: "GET", headers: { authorization: `Bearer ${tokens["cl"]}`, "user-agent": "claude-cli/2.1.321" } });
        expect(await (await req()).json()).toEqual(body);
        expect(calls).toBe(1);
        fail = true;
        t += 15 * 60_000;
        const stale = await req();
        expect(stale.status).toBe(200);
        expect(await stale.json()).toEqual(body);
        await new Promise((resolve) => setTimeout(resolve, 15));
        expect(calls).toBe(2);
        t += 24 * 60 * 60_000;
        const synthetic = await req();
        expect(synthetic.status).toBe(200);
        const p = (await synthetic.json()) as { account: { email: string }; organization: { uuid: string } };
        expect(p.account.email).toBe("cl@gateway.invalid");
        expect(calls).toBe(3);
      });
    }
    test("concurrent pinned usage misses for the same member coalesce into one upstream call", async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      const body = { seven_day: { utilization: 42 }, cedar_ember: { eligible: true, grants: [{ id: "grant-a", resets_left: 1 }] } };
      let calls = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      deps.fetch = (async () => {
        calls += 1;
        await gate;
        return Response.json(body);
      }) as unknown as typeof fetch;
      const gw = createGatewayApp(deps);
      const req = () => gw.request("http://gw.test/cl/api/oauth/usage?cedar_ember=1", { method: "GET", headers: { authorization: `Bearer ${tokens["cl"]}`, "user-agent": "claude-cli/2.1.321" } });
      const pending = Array.from({ length: 6 }, () => req());
      await Promise.resolve();
      release();
      const responses = await Promise.all(pending);
      expect(calls).toBe(1);
      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(body);
      }
    });
  });
  test("a pool app's usage with cedar_ember keeps the served windows and merges the chosen member's grants", async () => {
    await addApp("cl", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 90, capturedAt: "", windows: [{ label: "five-hour", utilization: 90 }] };
    usage.b = { status: "live", maxUtilization: 30, capturedAt: "", windows: [{ label: "five-hour", utilization: 30 }] };
    reply = (s) => Response.json({ five_hour: { utilization: 99 }, cedar_ember: { eligible: true, grants: [{ id: `grant-${s.headers.get("authorization")}` }] } });
    const res = (await (await call("cl", "/api/oauth/usage?cedar_ember=1", { method: "GET" })).json()) as { five_hour: { utilization: number }; cedar_ember: { grants: Array<{ id: string }> } };
    expect(res.five_hour.utilization).toBe(30); // the served window, not the member's raw one
    expect(res.cedar_ember.grants[0]!.id).toBe("grant-Bearer tok-b");
    expect(seen).toHaveLength(1);
  });
  test("a pinned redeem goes out with the member's login and the member's organisation (a stale local uuid is replaced)", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    reply = (s) => (new URL(s.url).pathname === "/api/oauth/profile" ? Response.json({ organization: { uuid: "org-of-a" } }) : Response.json({ result: "reset" }));
    const payload = '{"program":"cedar_ember","grant_id":"grant-a","request_id":"req-1"}';
    const res = await call("cl", "/api/organizations/org-stale/reset_rate_limits", { method: "POST", body: payload, headers: { "content-type": "application/json" } });
    expect(await res.json()).toEqual({ result: "reset" });
    const post = seen.find((x) => x.method === "POST")!;
    expect(new URL(post.url).pathname).toBe("/api/organizations/org-of-a/reset_rate_limits");
    expect(post.body).toBe(payload);
    expect(post.headers.get("authorization")).toBe("Bearer tok-a");
  });
  test("a matching organisation is left as it is", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    reply = (s) => (new URL(s.url).pathname === "/api/oauth/profile" ? Response.json({ organization: { uuid: "org-of-a" } }) : Response.json({ result: "reset" }));
    await call("cl", "/api/organizations/org-of-a/reset_rate_limits", { method: "POST", body: '{"grant_id":"g"}' });
    expect(new URL(seen.find((x) => x.method === "POST")!.url).pathname).toBe("/api/organizations/org-of-a/reset_rate_limits");
  });
  test("a pool redeem goes to the member that owns the grant, even when another is less used", async () => {
    await addApp("cl", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 5, capturedAt: "" }; // the pool would prefer a
    usage.b = { status: "live", maxUtilization: 95, capturedAt: "" };
    reply = (s) => {
      const who = s.headers.get("authorization");
      const path = new URL(s.url).pathname;
      if (path === "/api/oauth/usage") return Response.json({ cedar_ember: { grants: who === "Bearer tok-b" ? [{ id: "grant-of-b" }] : [{ id: "grant-of-a" }] } });
      if (path === "/api/oauth/profile") return Response.json({ organization: { uuid: who === "Bearer tok-b" ? "org-of-b" : "org-of-a" } });
      return Response.json({ result: "reset" });
    };
    await call("cl", "/api/organizations/org-of-a/reset_rate_limits", { method: "POST", body: '{"program":"cedar_ember","grant_id":"grant-of-b","request_id":"r"}' });
    const post = seen.find((x) => x.method === "POST")!;
    expect(post.headers.get("authorization")).toBe("Bearer tok-b");
    expect(new URL(post.url).pathname).toBe("/api/organizations/org-of-b/reset_rate_limits");
  });
  for (const status of [401, 429]) {
    test(`a ${status} on a telemetry call through the app route leaves the pool alone: the next chat uses the same member`, async () => {
      await addApp("cl", "claude", "anthropic");
      usage.a = { status: "live", maxUtilization: 10, capturedAt: "" };
      usage.b = { status: "live", maxUtilization: 50, capturedAt: "" };
      reply = (s) => (new URL(s.url).pathname === "/api/event_logging/batch" ? new Response("{}", { status, headers: { "retry-after": "60" } }) : Response.json({ id: "m", usage: { input_tokens: 1, output_tokens: 1 } }));
      const res = await call("cl", "/api/event_logging/batch", { method: "POST", body: "{}" });
      expect(res.status).toBe(status);
      expect(seen.every((x) => x.headers.get("authorization") !== "Bearer tok-b")).toBe(true); // no failover to another member
      if (status === 429) expect(seen).toHaveLength(1);
      seen.length = 0;
      expect((await call("cl", "/v1/messages", { method: "POST", body: '{"model":"m","messages":[]}', headers: { "content-type": "application/json" } })).status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    });
  }
  test("the account relay keeps only content headers: no set-cookie, no upstream auth challenge, no hop-by-hop", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    reply = () => new Response("{}", { headers: { "content-type": "application/json", "set-cookie": "sid=1", "www-authenticate": "Bearer realm=x", "x-api-key": "k", authorization: "Bearer leak", connection: "keep-alive", "keep-alive": "timeout=5", "retry-after": "3" } });
    const res = await call("cl", "/api/oauth/profile", { method: "GET" });
    for (const h of ["set-cookie", "www-authenticate", "x-api-key", "authorization", "keep-alive"]) expect(res.headers.get(h)).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
  });
  test("an org that cannot be read is fail-closed: 502 and the client's org is never sent", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    reply = () => Response.json({});
    const res = await call("cl", "/api/organizations/org-stale/reset_rate_limits", { method: "POST", body: '{"grant_id":"g"}' });
    expect(res.status).toBe(502);
    expect(seen.some((x) => x.method === "POST")).toBe(false);
    expect(seen.every((x) => !x.url.includes("org-stale"))).toBe(true);
  });
  for (const path of ["/api/organizations/org-stale/reset_rate_limits", "/api/%6frganizations/org-stale/reset_rate_limits", "/api/organizations;x=1/org-stale/reset_rate_limits", "/API/Organizations/org-stale/reset_rate_limits", "/api/organizations/org-stale", "/api/oauth/organizations/org-stale/x", "/api/%256frganizations/org-stale/x"]) {
    test(`${path}: the organisation sent upstream is the member's`, async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      reply = (s) => (new URL(s.url).pathname === "/api/oauth/profile" ? Response.json({ organization: { uuid: "org-of-a" } }) : Response.json({ ok: true }));
      const res = await call("cl", path, { method: "POST", body: '{"grant_id":"g"}' });
      expect(res.status).toBe(200);
      const post = seen.find((x) => x.method === "POST")!;
      expect(post.url).toContain("org-of-a");
      expect(post.url).not.toContain("org-stale");
    });
  }
  for (const [method, path] of [
    ["POST", "/api/oauth/claude_cli/create_api_key"],
    ["POST", "/api/oauth/claude_cli/create%5Fapi%5Fkey"],
    ["POST", "/api/organizations/o/api_keys"],
    ["GET", "/api/organizations/o/API_KEYS/x"],
    ["POST", "/api/oauth/token"],
  ] as const) {
    test(`claude ${method} ${path} mints a credential: 403, nothing sent`, async () => {
      await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
      expect((await call("cl", path, { method, body: "{}" })).status).toBe(403);
      expect(seen).toHaveLength(0);
    });
  }
  test("account bodies are bounded: declared and undeclared (streamed) bodies over the limit are 413 and not forwarded", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    expect((await call("cl", "/api/event_logging/batch", { method: "POST", body: "x".repeat(2 * 1024 * 1024) })).status).toBe(413);
    const chunk = new Uint8Array(256 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 8) c.enqueue(chunk); else c.close(); } });
    const res = await call("cl", "/api/event_logging/batch", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(seen).toHaveLength(0);
  });
  for (const path of ["/v1/sessions", "/v1/messages/batches", "/v1/complete", "/v1/whatever"]) {
    test(`claude POST ${path} respects the model allowlist and does not replay an unconfirmed 429`, async () => {
      await addApp("cl", "claude", "anthropic", { models: ["only-this-model"] });
      const refused = await call("cl", path, { method: "POST", body: '{"model":"other-model"}' });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(seen).toHaveLength(0);
      usage.a = { status: "live", maxUtilization: 10, capturedAt: "" };
      usage.b = { status: "live", maxUtilization: 50, capturedAt: "" };
      reply = (s) => (s.headers.get("authorization") === "Bearer tok-a" ? new Response("{}", { status: 429, headers: { "retry-after": "5" } }) : Response.json({ ok: true }));
      const ok = await call("cl", path, { method: "POST", body: '{"model":"only-this-model"}' });
      expect(ok.status).toBe(429);
      expect(await ok.text()).toBe("{}");
      expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a"]);
      expect(requests.length).toBeGreaterThan(0);
    });
  }
  test("telemetry, hello and settings calls are not counted against the daily side limit; the rest still is", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    deps.sideDailyLimit = 2;
    for (let i = 0; i < 5; i++) {
      expect((await call("cl", "/api/event_logging/batch", { method: "POST", body: "{}" })).status).toBe(200);
      expect((await call("cl", "/api/hello", { method: "GET" })).status).toBe(200);
      expect((await call("cl", "/api/claude_code/settings", { method: "GET" })).status).toBe(200);
    }
    expect((await call("cl", "/api/oauth/profile", { method: "GET" })).status).toBe(200);
    expect((await call("cl", "/api/oauth/profile", { method: "GET" })).status).toBe(200);
    expect((await call("cl", "/api/oauth/profile", { method: "GET" })).status).toBe(429);
  });
  test("an account call is counted as a side call (no token rows) and not refused at the reserve", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    usage.a = { status: "live", maxUtilization: 100, capturedAt: "" };
    reply = () => Response.json({ five_hour: { utilization: 100, resets_at: "2026-11-02T13:00:00.000Z" } });
    expect((await call("cl", "/api/oauth/usage?cedar_ember=1", { method: "GET" })).status).toBe(200);
    expect(requests.at(-1)).toMatchObject({ provider: "claude", status: "ok", httpStatus: 200 });
    expect(await store.usageSince("cl", new Date(0))).toBe(0);
  });
  test("a call with a bad app token is refused and nothing is sent upstream", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    const res = await createGatewayApp(deps).request("http://gw.test/cl/api/oauth/usage?cedar_ember=1", { headers: { authorization: `Bearer ${WRONG_APP_TOKEN}` } });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
  });
  test("other /api paths Claude Code uses still pass through", async () => {
    await addApp("cl", "claude", "anthropic");
    for (const path of ["/api/hello", "/api/claude_code/settings", "/api/event_logging/batch"]) {
      seen.length = 0;
      expect((await call("cl", path, { method: "GET" })).status).toBe(200);
      expect(seen).toHaveLength(1);
    }
  });
  test("repeated slashes are collapsed before they are sent on", async () => {
    await addApp("cl", "claude", "anthropic");
    await call("cl", "/v1//messages", { method: "POST", body: "{}" });
    expect(new URL(seen[0]!.url).pathname).toBe("/v1/messages");
  });
  test("plain pool usage is still served from pool state, trailing slash included", async () => {
    await addApp("cl", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 25, capturedAt: "", windows: [{ label: "five-hour", utilization: 25, resetsAt: "2026-11-02T13:00:00.000Z" }] };
    expect((await call("cl", "/api/oauth/usage/", { method: "GET" })).status).toBe(200);
    expect(seen).toHaveLength(0);
  });
});

describe("side routes do not disturb logins or the pool", () => {
  for (const status of [402, 403, 429]) {
    test(`transcribe answering ${status} is passed through with no refresh and no hold`, async () => {
      await addApp("c", "codex", "openai");
      reply = (s) => (new URL(s.url).pathname.endsWith("/transcribe") ? new Response('{"detail":"nope"}', { status, headers: { "content-type": "application/json", "retry-after": "30" } }) : new Response("{}"));
      const res = await call("c", "/v1/audio/transcriptions", { method: "POST", body: "x" });
      expect(res.status).toBe(status);
      expect(refreshCalls).toBe(0);
      expect(seen).toHaveLength(1); // no failover to another member
      // a chat call straight after still goes out on the first member
      seen.length = 0;
      const chat = await call("c", "/responses", { method: "POST", body: "{}" });
      expect(chat.status).toBe(200);
      expect(seen).toHaveLength(1);
    });
  }
  for (const path of ["/v1/audio/transcriptions", "/transcribe"]) {
    test(`${path} answering 401 runs 1-shot locked refresh and retries`, async () => {
      await addApp("c", "codex", "openai");
      reply = (s) =>
        s.headers.get("authorization") === "Bearer x"
          ? new Response('{"text":"hello"}', { status: 200, headers: { "content-type": "application/json" } })
          : new Response('{"detail":"expired"}', { status: 401, headers: { "content-type": "application/json" } });
      const res = await call("c", path, { method: "POST", body: "audio-bytes" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ text: "hello" });
      expect(refreshCalls).toBe(1);
      expect(seen).toHaveLength(2);
      expect(seen[1]!.headers.get("authorization")).toBe("Bearer x");
    });
  }
  test("kimi search 403 with a quota-looking body does not mark the member exhausted", async () => {
    await addApp("k", "kimi", "openai");
    reply = (s) => (s.url.includes("/search") ? new Response('{"error":{"type":"insufficient_quota"}}', { status: 403 }) : new Response("{}"));
    expect((await call("k", "/search", { method: "POST", body: "{}" })).status).toBe(403);
    expect(seen).toHaveLength(1);
    await call("k", "/chat/completions", { method: "POST", body: "{}" });
    expect(new URL(seen[1]!.url).pathname).toBe("/coding/v1/chat/completions");
    expect(seen[1]!.headers.get("authorization")).toBe("Bearer tok-a");
  });
  test("chat 401 still refreshes", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    let n = 0;
    reply = () => (++n === 1 ? new Response("{}", { status: 401 }) : new Response("{}"));
    await call("c", "/responses", { method: "POST", body: "{}" });
    expect(refreshCalls).toBe(1);
  });
});

describe("daily limits", () => {
  test("side calls are counted as requests, not tokens, and stop at the side limit", async () => {
    await addApp("k", "kimi", "openai", { dailyTokens: 10 });
    deps.sideDailyLimit = 3;
    const app = createGatewayApp(deps);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await app.request("http://gw.test/k/search", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tokens.k}`, "user-agent": "kimi-code-cli/0.26.0" } })).status);
    await ledger.flush();
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(seen).toHaveLength(3);
    expect(await store.usageSince("k", new Date(0))).toBe(0); // no invented token rows
  });
  test("served routes count against the same limit, and the count restarts the next day", async () => {
    await addApp("cl", "claude", "anthropic");
    usage.a = { status: "live", maxUtilization: 25, capturedAt: "", windows: [{ label: "five-hour", utilization: 25 }] };
    deps.sideDailyLimit = 2;
    let t = NOW.getTime();
    deps.now = () => new Date(t);
    const app = createGatewayApp(deps);
    const get = async () => (await app.request("http://gw.test/cl/api/oauth/usage", { headers: { authorization: `Bearer ${tokens["cl"]}`, "user-agent": "claude-cli/2.1.321" } })).status;
    expect([await get(), await get(), await get()]).toEqual([200, 200, 429]);
    t += 24 * 3_600_000;
    expect(await get()).toBe(200);
  });
  test("two gateway instances sharing one store share the count", async () => {
    await addApp("k", "kimi", "openai");
    deps.sideDailyLimit = 3;
    const a = createGatewayApp(deps);
    const b = createGatewayApp(deps); // another replica, same database
    const hit = async (g: ReturnType<typeof createGatewayApp>) => (await g.request("http://gw.test/k/search", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tokens.k}`, "user-agent": "kimi-code-cli/0.26.0" } })).status;
    expect([await hit(a), await hit(b), await hit(a), await hit(b)]).toEqual([200, 200, 200, 429]);
  });

  test("when the store cannot count, the replica's own memory limits, the failure is counted and reported, and requests go on", async () => {
    await addApp("k", "kimi", "openai");
    deps.sideDailyLimit = 2;
    store.bumpSideCount = async () => {
      throw new Error("db down");
    };
    const health: boolean[] = [];
    const failures: string[] = [];
    deps.sideCountHealth = (ok) => void health.push(ok);
    deps.metrics = { ...noopMetrics, failOpen: (_a, r) => void failures.push(r) };
    const app = createGatewayApp(deps);
    const hit = async () => (await app.request("http://gw.test/k/search", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tokens.k}`, "user-agent": "kimi-code-cli/0.26.0" } })).status;
    expect([await hit(), await hit(), await hit()]).toEqual([200, 200, 429]);
    expect(health.every((h) => h === false)).toBe(true);
    expect(failures).toContain("side_count_failed");
  });

  test("a slow database is cancelled on timeout and never has more than four calls in flight", async () => {
    await addApp("k", "kimi", "openai");
    deps.sideCountTimeoutMs = 150;
    deps.sideDailyLimit = 5_000;
    let calls = 0;
    const signals: AbortSignal[] = [];
    store.bumpSideCount = (_a, _d, signal) => {
      calls += 1;
      if (signal) signals.push(signal);
      return new Promise<number>(() => {});
    };
    const app = createGatewayApp(deps);
    const hit = async () => (await app.request("http://gw.test/k/search", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tokens.k}`, "user-agent": "kimi-code-cli/0.26.0" } })).status;
    const codes = await Promise.all(Array.from({ length: 8 }, hit));
    expect(codes.every((c) => c === 200)).toBe(true);
    expect(calls).toBe(4);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  test("a healthy but slow database: a burst queues for slots, the shared limit holds, and nothing is reported as a failure", async () => {
    await addApp("k", "kimi", "openai");
    deps.sideDailyLimit = 5;
    let n = 0;
    store.bumpSideCount = async () => {
      await Bun.sleep(30);
      return ++n;
    };
    const health: boolean[] = [];
    let failOpens = 0;
    deps.sideCountHealth = (ok) => void health.push(ok);
    deps.metrics = { ...noopMetrics, failOpen: () => void (failOpens += 1) };
    const app = createGatewayApp(deps);
    const hit = async () => (await app.request("http://gw.test/k/search", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tokens.k}`, "user-agent": "kimi-code-cli/0.26.0" } })).status;
    const codes = await Promise.all(Array.from({ length: 20 }, hit));
    expect(codes.filter((c) => c === 200)).toHaveLength(5);
    expect(codes.filter((c) => c === 429)).toHaveLength(15);
    expect(health.filter((h) => !h)).toHaveLength(0);
    expect(failOpens).toBe(0);
  });

  test("chat calls are not counted against the side limit", async () => {
    await addApp("cl", "claude", "anthropic");
    deps.sideDailyLimit = 1;
    for (let i = 0; i < 3; i++) expect((await call("cl", "/v1/messages", { method: "POST", body: "{}" })).status).toBe(200);
  });
  test("a chat call that reports tokens is counted by those tokens, not the fixed cost", async () => {
    await addApp("cl", "claude", "anthropic", { dailyTokens: 100000 });
    reply = () => new Response(JSON.stringify({ type: "message", model: "m", usage: { input_tokens: 5, output_tokens: 7 } }), { headers: { "content-type": "application/json" } });
    await call("cl", "/v1/messages", { method: "POST", body: "{}" });
    await ledger.flush();
    expect(await store.usageSince("cl", new Date(0))).toBe(12);
  });
  test("codex reset credits are cached for a minute per app", async () => {
    await addApp("c", "codex", "openai");
    reply = () => new Response(JSON.stringify({ available_count: 1 }));
    let t = NOW.getTime();
    deps.now = () => new Date(t);
    deps.codexResetGenerations = async (names) => names.map((name) => `${name}:0`);
    const app = createGatewayApp(deps);
    const get = async () => (await app.request("http://gw.test/c/wham/rate-limit-reset-credits", { headers: { authorization: `Bearer ${tokens.c}` } })).text();
    await get();
    const before = seen.length;
    expect(before).toBe(2); // one read per member
    await get();
    expect(seen.length).toBe(before);
    t += 61_000;
    await get();
    expect(seen.length).toBe(before + 2);
  });

  test("pooled reset credit cache follows all member generations and bypasses unavailable generations", async () => {
    await addApp("c", "codex", "openai");
    let members = ["a", "b"];
    let version = 0;
    let available = true;
    deps.poolMembers = async () => members;
    deps.codexResetGenerations = async (names) => {
      if (!available) throw new Error("synthetic generation read failure");
      return names.map((name) => `${name}:${name === "b" ? version : 0}`);
    };
    reply = (request) => Response.json({ available_count: request.headers.get("authorization") === "Bearer tok-b" ? 1 - version : 1 });
    const gw = createGatewayApp(deps);
    const get = async () => (await gw.request("http://gw.test/c/wham/rate-limit-reset-credits", { headers: { authorization: `Bearer ${tokens.c}`, "user-agent": "codex_cli_rs/0.167.0" } })).json();
    expect(await get()).toEqual({ available_count: 2 });
    expect(await get()).toEqual({ available_count: 2 });
    expect(seen).toHaveLength(2);
    version++;
    expect(await get()).toEqual({ available_count: 1 });
    expect(seen).toHaveLength(4);
    available = false;
    expect(await get()).toEqual({ available_count: 1 });
    expect(seen).toHaveLength(6);
    available = true;
    members = ["a"];
    expect(await get()).toEqual({ available_count: 1 });
    expect(seen).toHaveLength(7);
  });

  test.each([1, 2])("pooled reset credit reads react to %i generation changes", async (changes) => {
    await addApp("c", "codex", "openai");
    let version = 0;
    deps.codexResetGenerations = async (names) => names.map((name) => `${name}:${version}`);
    reply = (request) => {
      if (request.headers.get("authorization") !== "Bearer tok-b") return Response.json({ available_count: 1 });
      const count = 2 - version;
      if (version < changes) version++;
      return Response.json({ available_count: count });
    };
    const gw = createGatewayApp(deps);
    const get = () => gw.request("http://gw.test/c/wham/rate-limit-reset-credits", { headers: { authorization: `Bearer ${tokens.c}`, "user-agent": "codex_cli_rs/0.167.0" } });
    const first = await get();
    if (changes === 1) {
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ available_count: 2 });
    } else {
      expect(first.status).toBe(502);
      expect(first.headers.get("x-ais-gateway-error")).toBe("reset_credits_unavailable");
    }
    expect(seen).toHaveLength(4);
    const stable = await get();
    expect(stable.status).toBe(200);
    expect(await stable.json()).toEqual({ available_count: 3 - changes });
    expect(seen).toHaveLength(changes === 1 ? 4 : 6);
  });
});

describe("Cloudflare headers", () => {
  test("no cf-* header, cdn-loop or Access credential reaches a provider; ordinary headers do", async () => {
    await addApp("cl", "claude", "anthropic");
    await call("cl", "/v1/messages", {
      method: "POST",
      body: "{}",
      headers: {
        "cf-access-jwt-assertion": "jwt-value",
        "cf-access-client-id": "id-value",
        "cf-access-client-secret": ["client", "value"].join("-"),
        "cf-connecting-ip": "client-a",
        "cf-ray": "abc",
        "cdn-loop": "cloudflare",
        "anthropic-version": "2023-06-01",
      },
    });
    const names = [...seen[0]!.headers.keys()];
    expect(names.filter((n) => n.startsWith("cf-") || n === "cdn-loop")).toEqual([]);
    expect(seen[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
  });
  test("client and pod addresses and proxy metadata are stripped too", async () => {
    await addApp("cl", "claude", "anthropic");
    const meta = { "x-forwarded-for": "client-a, pod-a", "x-forwarded-proto": "https", "x-forwarded-host": "gw.public.example", "x-real-ip": "client-a", "x-request-id": "r-1", "x-envoy-external-address": "pod-a", "x-envoy-attempt-count": "1", "cf-worker": "w", forwarded: "for=client-a", "true-client-ip": "client-a" };
    await call("cl", "/v1/messages", { method: "POST", body: "{}", headers: { ...meta, "anthropic-version": "2023-06-01" } });
    for (const name of Object.keys(meta)) expect(seen[0]!.headers.get(name)).toBeNull();
    expect(seen[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
  });
  test("side routes strip them too", async () => {
    await addApp("k", "kimi", "openai");
    await call("k", "/search", { method: "POST", body: "{}", headers: { "cf-access-jwt-assertion": "jwt-value" } });
    expect(seen[0]!.headers.get("cf-access-jwt-assertion")).toBeNull();
  });
});

describe("account API of the other providers", () => {
  test("codex: a pinned app's usage and reset credits are the provider's real answers", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    reply = () => Response.json({ plan_type: "plus", available_count: 3 });
    expect(await (await call("c", "/wham/usage", { method: "GET" })).json()).toEqual({ plan_type: "plus", available_count: 3 });
    expect(await (await call("c", "/backend-api/wham/rate-limit-reset-credits", { method: "GET" })).json()).toEqual({ plan_type: "plus", available_count: 3 });
    expect(seen.map((x) => new URL(x.url).pathname)).toEqual(["/backend-api/wham/usage", "/backend-api/wham/rate-limit-reset-credits"]);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    expect(seen[0]!.headers.get("chatgpt-account-id")).toBe("acct");
  });
  test("codex: spending a credit goes to the member that has one, with its login", async () => {
    await addApp("c", "codex", "openai");
    usage.a = { status: "live", maxUtilization: 5, capturedAt: "" };
    reply = (s) => (s.method === "GET" ? Response.json({ available_count: s.headers.get("authorization") === "Bearer tok-b" ? 1 : 0 }) : Response.json({ code: "nothing_to_reset", windows_reset: 0 }));
    const redeemRequestId = crypto.randomUUID();
    for (const path of ["/api/codex/rate-limit-reset-credits/consume", "/backend-api/wham/rate-limit-reset-credits/consume"]) {
      seen.length = 0;
      const res = await call("c", path, { method: "POST", body: JSON.stringify({ redeem_request_id: redeemRequestId }) });
      expect(res.status).toBe(200);
      const post = seen.find((x) => x.method === "POST")!;
      expect(new URL(post.url).pathname).toBe("/backend-api/wham/rate-limit-reset-credits/consume");
      expect(post.headers.get("authorization")).toBe("Bearer tok-b");
      expect(JSON.parse(post.body!)).toEqual({ redeem_request_id: redeemRequestId });
    }
  });
  test("codex: a pinned consume goes to that identity", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    reply = (s) => s.method === "GET" ? Response.json({ available_count: 1 }) : Response.json({ code: "reset", windows_reset: 2 });
    const redeemRequestId = "SYNTHETIC_FIXTURE-opaque-idempotency-key";
    const res = await call("c", "/wham/rate-limit-reset-credits/consume", { method: "POST", body: JSON.stringify({ redeem_request_id: redeemRequestId }) });
    expect(res.status).toBe(200);
    const posts = seen.filter((s) => s.method === "POST");
    expect(posts).toHaveLength(1);
    expect(new URL(posts[0]!.url).pathname).toBe("/backend-api/wham/rate-limit-reset-credits/consume");
    expect(posts[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    expect(posts[0]!.headers.get("chatgpt-account-id")).toBe("acct");
    expect(JSON.parse(posts[0]!.body!)).toEqual({ redeem_request_id: redeemRequestId });
  });
  test.each([false, true])("codex: a forwarded consume cannot repeat a fenced credit (explicit %s)", async (explicit) => {
    const fenced = "credit-SYNTHETIC_FIXTURE-fenced";
    const alternate = "credit-SYNTHETIC_FIXTURE-alternate";
    const selected = explicit ? { credit_id: fenced } : {};
    await addApp("c", "codex", "openai");
    let relevant = true;
    let outcomePending = false;
    let ids = [fenced];
    let count = 1;
    deps.withCodexRedemption = async (run) => run(async (identity, context) => {
      expect(identity).toBe("b");
      await checkCodexRedemptionFence({
        usedCredits: async (requested) => new Set(requested.filter((id) => id === fenced)),
        accountOutcomePending: async () => outcomePending,
        inventoryFenceScope: async () => ({ any: true, relevant }),
      }, identity, context);
    });
    reply = (req) => req.method === "POST" ? new Response("provider body", { status: 403 }) : Response.json(
      req.headers.get("authorization") === "Bearer tok-a" ? { available_count: 1 } :
        { available_count: count, credits: ids.map((id) => ({ id, status: "available" })) },
    );
    // Rank the owner first for provider-selected requests. Explicit requests find the owner by credit ID.
    if (!explicit) deps.poolMembers = async () => ["b", "a"];
    const body = JSON.stringify({ redeem_request_id: crypto.randomUUID(), ...selected }, null, 2);
    const consume = (payload = body) => call("c", "/wham/rate-limit-reset-credits/consume", { method: "POST", body: payload });

    expect((await consume()).status).toBe(409);
    expect(seen.filter((req) => req.method === "POST")).toEqual([]);

    const safeBody = explicit ? body.replace(fenced, alternate) : body;
    ids = [alternate];
    if (!explicit) {
      count = 2;
      expect((await consume(safeBody)).status).toBe(409);
      expect(seen.filter((req) => req.method === "POST")).toEqual([]);
      count = 1;
    }
    outcomePending = true;
    const pending = await consume(safeBody);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ error: { message: expect.stringContaining("unresolved outcome") } });
    expect(seen.filter((req) => req.method === "POST")).toEqual([]);
    outcomePending = false;

    const allowed = await consume(safeBody);
    expect(allowed.status).toBe(403);
    expect(await allowed.text()).toBe("provider body");
    expect(seen.filter((req) => req.method === "POST").map((req) => req.body)).toEqual([safeBody]);
    if (!explicit) {
      relevant = false;
      count = 2;
      expect((await consume(safeBody)).status).toBe(403);
      ids = [alternate, fenced];
      expect((await consume(safeBody)).status).toBe(409);
    }
  });

  test("codex reset preserves an upstream 403", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    reply = (s) => s.method === "GET" ? Response.json({ available_count: 1 }) : new Response("forbidden", { status: 403 });
    const res = await call("c", "/wham/rate-limit-reset-credits/consume", { method: "POST", body: JSON.stringify({ redeem_request_id: crypto.randomUUID() }) });
    expect(res.status).toBe(403);
    expect(seen.filter((s) => s.method === "POST")).toHaveLength(1);
  });
  for (const [method, path, want] of [
    ["GET", "/backend-api/plugins/featured", "/backend-api/plugins/featured"],
    ["GET", "/backend-api/ps/plugins/installed", "/backend-api/ps/plugins/installed"],
    ["GET", "//backend-api/accounts/settings", "/backend-api/accounts/settings"],
    ["GET", "/BACKEND-API/accounts/settings", "/backend-api/accounts/settings"],
    ["POST", "/backend-api/wham/tasks", "/backend-api/wham/tasks"],
    ["GET", "/wham/tasks/list", "/backend-api/wham/tasks/list"],
  ] as const) {
    test(`codex ${method} ${path} is forwarded to ChatGPT with the member's login`, async () => {
      await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
      const res = await call("c", path, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("x-orig-host")).toBe("chatgpt.com");
      expect(new URL(seen[0]!.url).pathname).toBe(want);
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
      expect(seen[0]!.headers.get("chatgpt-account-id")).toBe("acct");
    });
  }
  for (const [label, opts] of [["pool", undefined], ["pinned", { target: { kind: "pin", identity: "a" } }]] as const) {
    test(`codex ${label}: accounts/check is served from the app, no upstream call`, async () => {
      await addApp("c", "codex", "openai", opts as never);
      for (const path of ["/backend-api/wham/accounts/check", "/wham/accounts/check", "//BACKEND-API/wham/accounts/check", "/backend-api/accounts/check/v4-2023-04-27"]) {
        seen.length = 0;
        const res = await call("c", path, { headers: { "chatgpt-account-id": "ais-c" } });
        expect(res.status).toBe(200);
        expect(seen).toHaveLength(0);
        const body = (await res.json()) as { default_account_id: string; accounts: Array<{ id: string; workspace_backend_origin: string }> };
        expect(body.default_account_id).toBe("ais-c");
        expect(body.accounts[0]!.id).toBe("ais-c");
        expect(body.accounts[0]!.workspace_backend_origin).toBe("NO_CONSTRAINT");
      }
    });
  }
  for (const [label, opts] of [["pool", undefined], ["pinned", { target: { kind: "pin", identity: "a" } }]] as const) {
    test(`codex ${label}: ChatGPT app accounts/check reaches ChatGPT with the member's login, voice entitlement unchanged`, async () => {
      await addApp("c", "codex", "openai", opts as never);
      const voice = { accounts: { default: { account: { account_id: "acct" }, features: ["voice_mode", "advanced_voice"], entitlement: { has_active_subscription: true } } } };
      reply = () => Response.json(voice);
      for (const [path, want] of [["/backend-api/accounts/check/v4-2023-04-27", "/backend-api/accounts/check/v4-2023-04-27"], ["/backend-api/wham/accounts/check", "/backend-api/wham/accounts/check"]] as const) {
        seen.length = 0;
        const res = await call("c", path);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(voice);
        expect(seen).toHaveLength(1);
        expect(new URL(seen[0]!.url).pathname).toBe(want);
        expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
      }
    });
    test(`codex ${label}: a 401 and a 403 of ChatGPT accounts/check pass through`, async () => {
      await addApp("c", "codex", "openai", opts as never);
      for (const status of [401, 403]) {
        reply = () => new Response("denied", { status });
        const res = await call("c", "/backend-api/accounts/check/v4-2023-04-27");
        expect(res.status).toBe(status);
      }
    });
  }
  for (const [label, opts] of [["pool", undefined], ["pinned", { target: { kind: "pin", identity: "a" } }]] as const) {
    test(`codex ${label}: ChatGPT app GET /backend-api/models reaches ChatGPT with the member's login and keeps its own list`, async () => {
      await addApp("c", "codex", "openai", opts as never);
      const chatgptList = { models: [{ slug: "gpt-5", tags: ["voice_mode"] }], categories: [] };
      reply = () => Response.json(chatgptList);
      const res = await call("c", "/backend-api/models?history_and_training_disabled=false", { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(chatgptList);
      expect(seen).toHaveLength(1);
      expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/models");
      expect(new URL(seen[0]!.url).search).toBe("?history_and_training_disabled=false");
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    });
    test(`codex ${label}: the codex client keeps the model union (placeholder caller, and /backend-api/codex/models)`, async () => {
      await addApp("c", "codex", "openai", opts as never);
      reply = () => Response.json({ models: [] });
      for (const [path, headers] of [
        ["/backend-api/models", { "chatgpt-account-id": "ais-c" }],
        ["/backend-api/codex/models?client_version=0.174.0", {}],
        ["/backend-api/codex/models?client_version=0.174.0", { "chatgpt-account-id": "ais-c" }],
      ] as const) {
        seen.length = 0;
        const res = await call("c", path, { headers: headers as Record<string, string> });
        expect(res.status).toBe(200);
        expect(((await res.json()) as { models: unknown[] }).models).toEqual([]);
        expect(seen.some((s) => new URL(s.url).pathname === "/backend-api/models")).toBe(false);
      }
    });
  }
  const others: Array<[GatewayProvider, ApiStyle, string, string, string]> = [
    ["kimi", "anthropic", "/usages", "api.kimi.com", "/coding/v1/usages"],
    ["kimi", "openai", "/v1/usages", "api.kimi.com", "/coding/v1/usages"],
    ["zai", "anthropic", "/api/monitor/usage/quota/limit", "api.z.ai", "/api/monitor/usage/quota/limit"],
    ["opencode", "openai", "/usage", "opencode.ai", "/zen/go/v1/usage"],
    ["grok", "openai", "/v1/billing", "cli-chat-proxy.grok.com", "/v1/billing"],
    ["grok", "openai", "/billing", "cli-chat-proxy.grok.com", "/v1/billing"],
  ];
  for (const [provider, style, path, host, want] of others) {
    test(`${provider} ${path} is forwarded to ${host}${want} with the member's login, never the app token`, async () => {
      await addApp("app", provider, style, { target: { kind: "pin", identity: "a" }, models: ["only-this-model"] });
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("x-orig-host")).toBe(host);
      expect(new URL(seen[0]!.url).pathname).toBe(want);
      expect(seen[0]!.headers.get("authorization") ?? seen[0]!.headers.get("x-api-key")).not.toContain("aisg_");
    });
  }
  const fixtures: Array<[GatewayProvider, ApiStyle, string, unknown]> = [
    ["kimi", "openai", "/v1/usages", { user: { membership: { level: "LEVEL_INTERMEDIATE" } }, usage: { limit: "100", remaining: "40" }, limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "90" } }] }],
    ["zai", "anthropic", "/api/monitor/usage/quota/limit", { code: 200, data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", percentage: 12, nextResetTime: 1790000000000 }] } }],
    ["opencode", "openai", "/usage", { plan: "go", windows: [{ label: "rolling", usedPercent: 7 }] }],
    ["grok", "openai", "/v1/billing", { plan: "super", usage: { used: 3, limit: 50 } }],
  ];
  for (const [provider, style, path, fixture] of fixtures) {
    test(`${provider} pool: ${path} is the provider's real body from the least-used member's login`, async () => {
      await addApp("app", provider, style);
      usage.a = { status: "live", maxUtilization: 80, capturedAt: "" };
      usage.b = { status: "live", maxUtilization: 10, capturedAt: "" };
      reply = () => Response.json(fixture);
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(fixture as never);
      expect(seen).toHaveLength(1);
      const sent = seen[0]!.headers.get("authorization") ?? seen[0]!.headers.get("x-api-key");
      expect(sent).toContain("tok-b");
      expect(sent).not.toContain("aisg_");
    });
    test(`${provider}: a pinned app whose identity has no login gets 409, never 500`, async () => {
      await addApp("app", provider, style, { target: { kind: "pin", identity: "ghost" } });
      const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
      deps.creds = { get: async () => { throw new GatewayCredentialError("unknown-identity", provider, "ghost"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(409);
      expect(seen).toHaveLength(0);
    });
    test(`${provider}: a pool with no member gets 409, never 500`, async () => {
      await addApp("app", provider, style);
      deps.poolMembers = async () => [];
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(409);
      expect(res.status).toBeLessThan(500);
      expect(seen).toHaveLength(0);
    });
    test(`${provider}: an unknown app token is 401 and reaches no provider`, async () => {
      await addApp("app", provider, style);
      const res = await createGatewayApp(deps).request(`http://gw.test/app${path}`, { headers: { authorization: `Bearer ${WRONG_APP_TOKEN}` } });
      expect(res.status).toBe(401);
      expect(seen).toHaveLength(0);
    });
  }
  for (const [provider, style, path] of [["claude", "anthropic", "/api/oauth/account"], ["codex", "openai", "/backend-api/accounts/settings"]] as const) {
    test(`${provider}: an empty pool gives 409`, async () => {
      await addApp("app", provider, style);
      deps.poolMembers = async () => [];
      expect((await call("app", path, { method: "GET" })).status).toBe(409);
      expect(seen).toHaveLength(0);
    });
    test(`${provider}: a failed member lookup gives 5xx, not 409`, async () => {
      await addApp("app", provider, style);
      deps.poolMembers = async () => {
        throw new Error("registry unreadable");
      };
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(seen).toHaveLength(0);
    });
    test(`${provider}: a refresh-failed login stays 502`, async () => {
      await addApp("app", provider, style, { target: { kind: "pin", identity: "a" } });
      const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
      deps.creds = { get: async () => { throw new GatewayCredentialError("refresh-failed", provider, "a"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
      expect((await call("app", path, { method: "GET" })).status).toBe(502);
    });
    test(`${provider} pool: a logged-out member is skipped although it is less used`, async () => {
      await addApp("app", provider, style);
      usage.a = { status: "live", maxUtilization: 5, capturedAt: "" };
      usage.b = { status: "live", maxUtilization: 50, capturedAt: "" };
      (deps.creds as unknown as { loggedOut: (p: string, n: string) => Promise<boolean> }).loggedOut = async (_p, n) => n === "a";
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(200);
      expect(seen[0]!.headers.get("authorization")).toContain("tok-b");
    });
    test(`${provider} pool: every member logged out gives 409`, async () => {
      await addApp("app", provider, style);
      (deps.creds as unknown as { loggedOut: () => Promise<boolean> }).loggedOut = async () => true;
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(409);
      expect(await res.text()).not.toContain("tok-");
    });
  }
  test("a pool 409 for a dead login names no member", async () => {
    await addApp("app", "claude", "anthropic");
    const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
    deps.creds = { get: async () => { throw new GatewayCredentialError("login-dead", "claude", "member-secret-name"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
    const res = await call("app", "/api/oauth/account", { method: "GET" });
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain("member-secret-name");
  });
  test("claude pinned organisation call with a dead login gives 409, not 502", async () => {
    await addApp("cl", "claude", "anthropic", { target: { kind: "pin", identity: "a" } });
    const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
    deps.creds = { get: async () => { throw new GatewayCredentialError("login-dead", "claude", "a"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
    const res = await call("cl", "/api/organizations/org-stale/reset_rate_limits", { method: "POST", body: '{"grant_id":"g"}' });
    expect(res.status).toBe(409);
    expect(seen).toHaveLength(0);
  });
  for (const [provider, path] of [["claude", "/api/oauth/usage"], ["codex", "/backend-api/accounts/settings"]] as const) {
    test(`${provider}: a pinned app whose identity has no login gets 409, never 500`, async () => {
      await addApp("app", provider, provider === "claude" ? "anthropic" : "openai", { target: { kind: "pin", identity: "ghost" } });
      const { GatewayCredentialError } = await import("../../src/gateway/credentials.ts");
      deps.creds = { get: async () => { throw new GatewayCredentialError("unknown-identity", provider, "ghost"); }, refreshAfter401: async () => { throw new Error("unused"); } } as unknown as GatewayDeps["creds"];
      const res = await call("app", path, { method: "GET" });
      expect(res.status).toBe(409);
      expect(seen).toHaveLength(0);
    });
  }
  test("an unknown app token reaches no provider on any of these paths", async () => {
    await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
    for (const path of ["/backend-api/plugins/featured", "/wham/usage"]) {
      const res = await createGatewayApp(deps).request(`http://gw.test/c${path}`, { headers: { authorization: `Bearer ${WRONG_APP_TOKEN}` } });
      expect(res.status).toBe(401);
    }
    expect(seen).toHaveLength(0);
  });
});

test("side and served calls have no gateway daily limit unless AIS_GATEWAY_SIDE_DAILY_LIMIT is set", async () => {
  const { sideDailyLimitFromEnv } = await import("../../src/gateway/routes.ts");
  expect(sideDailyLimitFromEnv({})).toBeUndefined();
  expect(sideDailyLimitFromEnv({ AIS_GATEWAY_SIDE_DAILY_LIMIT: "0" })).toBeUndefined();
  expect(sideDailyLimitFromEnv({ AIS_GATEWAY_SIDE_DAILY_LIMIT: "12" })).toBe(12);
});

describe("codex WebRTC /realtime/calls and /settings/voices", () => {
  for (const path of ["/realtime/calls", "/v1/realtime/calls", "/backend-api/codex/realtime/calls", "/backend-api/codex/v1/realtime/calls"]) {
    test(`POST ${path} routes to /backend-api/codex/realtime/calls (strips /v1) and preserves Location`, async () => {
      await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
      reply = () =>
        new Response("v=0\r\n", {
          status: 201,
          headers: { "content-type": "application/sdp", location: "/v1/realtime/calls/rtc_123" },
        });
      const res = await call("c", path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sdp: "v=0\r\n", session: { model: "gpt-realtime-1.5" } }),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("location")).toBe("/v1/realtime/calls/rtc_123");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("x-orig-host")).toBe("chatgpt.com");
      expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/codex/realtime/calls");
    });
  }

  test("POST /v1/realtime/calls enforces app.models allowlist for JSON session.model", async () => {
    await addApp("c", "codex", "openai", { models: ["gpt-realtime-1.5"] });
    const ok = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sdp: "v=0\r\n", session: { model: "gpt-realtime-1.5" } }),
    });
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(1);

    seen.length = 0;
    const denied = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sdp: "v=0\r\n", session: { model: "gpt-4o-realtime-preview" } }),
    });
    expect(denied.status).toBe(403);
    expect(seen).toHaveLength(0);

    // Top-level allowed model with disallowed session.model must be rejected (no allowlist bypass).
    seen.length = 0;
    const bypassed = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-realtime-1.5", sdp: "v=0\r\n", session: { model: "gpt-4o-realtime-preview" } }),
    });
    expect(bypassed.status).toBe(403);
    expect(seen).toHaveLength(0);

    // Disallowed top-level model with allowed session.model must also be rejected.
    seen.length = 0;
    const reverseConflict = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-realtime-preview", sdp: "v=0\r\n", session: { model: "gpt-realtime-1.5" } }),
    });
    expect(reverseConflict.status).toBe(403);
    expect(seen).toHaveLength(0);

    // Encoded / matrix-param paths match classifiedPath parity with routes.ts.
    for (const encodedPath of ["/%761/realtime/calls", "/v1/realtime/calls;x=1"]) {
      seen.length = 0;
      const res = await call("c", encodedPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-realtime-1.5", sdp: "v=0\r\n", session: { model: "gpt-4o-realtime-preview" } }),
      });
      expect(res.status).toBe(403);
      expect(seen).toHaveLength(0);
    }
  });

  test("POST /v1/realtime/calls enforces app.models allowlist for multipart session part and rejects duplicate session parts", async () => {
    await addApp("c", "codex", "openai", { models: ["gpt-realtime-1.5"] });
    const buildForm = (sessions: string[]) => {
      const boundary = "----aisTestBoundary";
      const parts = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="sdp"',
        "",
        "v=0",
      ];
      for (const modelName of sessions) {
        parts.push(
          `--${boundary}`,
          'Content-Disposition: form-data; name="session"',
          "Content-Type: application/json",
          "",
          JSON.stringify({ type: "realtime", model: modelName }),
        );
      }
      parts.push(`--${boundary}--`, "");
      return { contentType: `multipart/form-data; boundary=${boundary}`, body: parts.join("\r\n") };
    };
    const good = buildForm(["gpt-realtime-1.5"]);
    const ok = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": good.contentType },
      body: good.body,
    });
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(1);

    seen.length = 0;
    const bad = buildForm(["gpt-4o-mini-realtime-preview"]);
    const denied = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": bad.contentType },
      body: bad.body,
    });
    expect(denied.status).toBe(403);
    expect(seen).toHaveLength(0);

    // Duplicate multipart session parts (allowed first, disallowed second) must be rejected with 403.
    seen.length = 0;
    const dup = buildForm(["gpt-realtime-1.5", "gpt-4o-mini-realtime-preview"]);
    const dupDenied = await call("c", "/v1/realtime/calls", {
      method: "POST",
      headers: { "content-type": dup.contentType },
      body: dup.body,
    });
    expect(dupDenied.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  for (const path of ["/settings/voices", "/v1/settings/voices", "/backend-api/settings/voices"]) {
    test(`GET ${path} forwards as account call to https://chatgpt.com/backend-api/settings/voices`, async () => {
      await addApp("c", "codex", "openai", { target: { kind: "pin", identity: "a" } });
      reply = () => new Response(JSON.stringify({ voices: ["alloy", "verse"] }), { headers: { "content-type": "application/json" } });
      const res = await call("c", path, { method: "GET" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ voices: ["alloy", "verse"] });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get("x-orig-host")).toBe("chatgpt.com");
      expect(new URL(seen[0]!.url).pathname).toBe("/backend-api/settings/voices");
      expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-a");
    });
  }
});

describe("grok voice stack and client_secrets security fix", () => {
  test("realtime/client_secrets is denied with 403 across methods, trailing slashes, casing, encoding, query params and /cli-chat-proxy", async () => {
    const paths = [
      "/xai/v1/realtime/client_secrets",
      "/xai/realtime/client_secrets",
      "/v1/realtime/client_secrets",
      "/realtime/client_secrets",
      "/cli-chat-proxy/v1/realtime/client_secrets",
      "/cli-chat-proxy/realtime/client_secrets",
      "/xai/v1/realtime/client_secrets/",
      "/v1/realtime/client_secrets/",
      "/cli-chat-proxy/realtime/client_secrets/",
      "/XAI/V1/REALTIME/CLIENT_SECRETS",
      "/V1/REALTIME/CLIENT_SECRETS",
      "/CLI-CHAT-PROXY/REALTIME/CLIENT_SECRETS",
      "/xai/v1/realtime/%63lient_secrets",
      "/v1/realtime/%63lient_secrets",
      "/cli-chat-proxy/realtime/%63lient_secrets",
    ];
    for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"] as const) {
      for (const p of paths) {
        expect(routeFor("grok", "openai", method, p), `${method} ${p}`).toEqual({ kind: "deny", status: 403 });
      }
    }
    await addApp("gv", "grok", "openai");
    for (const [method, p] of [
      ["POST", "/xai/v1/realtime/client_secrets"],
      ["GET", "/xai/v1/realtime/client_secrets?foo=bar"],
      ["DELETE", "/v1/realtime/client_secrets/?ttl=60"],
      ["GET", "/cli-chat-proxy/realtime/client_secrets?x=1"],
      ["POST", "/V1/REALTIME/%63lient_secrets?a=b"],
    ] as const) {
      const res = await call("gv", p, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status, `${method} ${p}`).toBe(403);
    }
    expect(seen).toHaveLength(0);
  });

  test("malformed percent-escapes on grok client_secrets paths are denied and never reach upstream", async () => {
    const malformed = [
      "/v1/REALTIME/client_secrets/%ZZ",
      "/xai/v1/realtime/client_secrets/%ZZ",
      "/cli-chat-proxy/realtime/client_secrets/%ZZ",
    ];
    for (const method of ["GET", "POST", "DELETE"] as const) {
      for (const p of malformed) {
        expect(routeFor("grok", "openai", method, p), `${method} ${p}`).toEqual({ kind: "deny", status: 404 });
      }
    }
    await addApp("gv", "grok", "openai");
    for (const [method, p] of [
      ["POST", "/v1/REALTIME/client_secrets/%ZZ"],
      ["GET", "/xai/v1/realtime/client_secrets/%ZZ"],
      ["DELETE", "/cli-chat-proxy/realtime/client_secrets/%ZZ"],
    ] as const) {
      const res = await call("gv", p, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status, `${method} ${p}`).toBe(404);
    }
    expect(seen).toHaveLength(0);
  });

  test("POST stt and tts route to api.x.ai/v1/{stt|tts} as side routes with refreshOn401", () => {
    for (const [p, want] of [
      ["/xai/v1/stt", "https://api.x.ai/v1/stt"],
      ["/xai/stt", "https://api.x.ai/v1/stt"],
      ["/v1/stt", "https://api.x.ai/v1/stt"],
      ["/stt", "https://api.x.ai/v1/stt"],
      ["/xai/v1/tts", "https://api.x.ai/v1/tts"],
      ["/xai/tts", "https://api.x.ai/v1/tts"],
      ["/v1/tts", "https://api.x.ai/v1/tts"],
      ["/tts", "https://api.x.ai/v1/tts"],
    ] as const) {
      expect(routeFor("grok", "openai", "POST", p), p).toEqual({ kind: "upstream", url: want, side: true, refreshOn401: true });
    }
  });

  test("realtimeSocketUrl supports grok realtime, stt and tts paths and rejects client_secrets", () => {
    for (const [p, want] of [
      ["/xai/v1/realtime", "wss://api.x.ai/v1/realtime"],
      ["/xai/realtime", "wss://api.x.ai/v1/realtime"],
      ["/v1/realtime", "wss://api.x.ai/v1/realtime"],
      ["/realtime", "wss://api.x.ai/v1/realtime"],
      ["/xai/v1/stt", "wss://api.x.ai/v1/stt"],
      ["/xai/stt", "wss://api.x.ai/v1/stt"],
      ["/v1/stt", "wss://api.x.ai/v1/stt"],
      ["/stt", "wss://api.x.ai/v1/stt"],
      ["/xai/v1/tts", "wss://api.x.ai/v1/tts"],
      ["/xai/tts", "wss://api.x.ai/v1/tts"],
      ["/v1/tts", "wss://api.x.ai/v1/tts"],
      ["/tts", "wss://api.x.ai/v1/tts"],
    ] as const) {
      expect(realtimeSocketUrl("grok", p), p).toBe(want);
    }
    expect(realtimeSocketUrl("grok", "/xai/v1/realtime/client_secrets")).toBeUndefined();
    expect(realtimeSocketUrl("grok", "/cli-chat-proxy/v1/realtime")).toBeUndefined();
    expect(realtimeSocketUrl("grok", "/xai/v1/chat/completions")).toBeUndefined();
  });

  test("realtimeSocketUrl supports claude voice webrtc (bare, org, app/org, app/org/agent_chat), speech_to_text voice_stream, and text_to_speech text_stream paths", () => {
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc")).toBe("wss://api.anthropic.com/api/ws/voice/webrtc");
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/")).toBe("wss://api.anthropic.com/api/ws/voice/webrtc");
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/organizations/org-123_abc")).toBe(
      "wss://api.anthropic.com/api/ws/voice/webrtc/organizations/org-123_abc",
    );
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/organizations/Org_MixedCase-42/")).toBe(
      "wss://api.anthropic.com/api/ws/voice/webrtc/organizations/Org_MixedCase-42",
    );
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/org-123_abc")).toBe(
      "wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/org-123_abc",
    );
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/org-123_abc/agent_chat")).toBe(
      "wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/org-123_abc/agent_chat",
    );
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/Org_MixedCase-42/agent_chat/")).toBe(
      "wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/Org_MixedCase-42/agent_chat",
    );
    expect(realtimeSocketUrl("claude", "/api/ws/speech_to_text/voice_stream")).toBe("wss://api.anthropic.com/api/ws/speech_to_text/voice_stream");
    expect(realtimeSocketUrl("claude", "/api/ws/text_to_speech/text_stream")).toBe("wss://api.anthropic.com/api/ws/text_to_speech/text_stream");
    expect(realtimeSocketUrl("claude", "/api/ws/text_to_speech/text_stream/")).toBe("wss://api.anthropic.com/api/ws/text_to_speech/text_stream");
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/organizations/bad$id")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/organizations/" + "a".repeat(129))).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/organizations/org-1/extra")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/bad!org")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/bad!org/agent_chat")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/org-123_abc/other")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/voice/webrtc/app/organizations/org-123_abc/agent_chat/extra")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/v1/messages")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/ws/other")).toBeUndefined();
    expect(realtimeSocketUrl("claude", "/api/oauth/token")).toBeUndefined();
  });

  test("realtimeSocketUrl supports basalt /personaplex/api/chat and respects AIS_PERSONAPLEX_UPSTREAM", () => {
    const prev = process.env.AIS_PERSONAPLEX_UPSTREAM;
    try {
      delete process.env.AIS_PERSONAPLEX_UPSTREAM;
      expect(realtimeSocketUrl("basalt", "/personaplex/api/chat")).toBe(
        "ws://personaplex.local-llm.svc.cluster.local:8998/api/chat",
      );
      expect(realtimeSocketUrl("basalt", "/personaplex/api/chat/")).toBe(
        "ws://personaplex.local-llm.svc.cluster.local:8998/api/chat",
      );
      expect(realtimeSocketUrl("basalt", "/v1/chat/completions")).toBeUndefined();
      expect(realtimeSocketUrl("basalt", "/personaplex/other")).toBeUndefined();

      process.env.AIS_PERSONAPLEX_UPSTREAM = "https://personaplex.example.com:8998///";
      expect(realtimeSocketUrl("basalt", "/personaplex/api/chat")).toBe(
        "wss://personaplex.example.com:8998/api/chat",
      );

      process.env.AIS_PERSONAPLEX_UPSTREAM = "";
      expect(realtimeSocketUrl("basalt", "/personaplex/api/chat")).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.AIS_PERSONAPLEX_UPSTREAM;
      else process.env.AIS_PERSONAPLEX_UPSTREAM = prev;
    }
  });

  test("POST /xai/v1/stt forwards multipart audio to api.x.ai and bypasses model allowlist", async () => {
    await addApp("gv", "grok", "openai", { models: ["grok-only-chat"] });
    reply = () => Response.json({ text: "hello world" });
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }), "clip.wav");
    const res = await call("gv", "/xai/v1/stt", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "hello world" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get("x-orig-host")).toBe("api.x.ai");
    expect(new URL(seen[0]!.url).pathname).toBe("/v1/stt");
  });

  test("POST /xai/v1/tts binary audio/* and application/octet-stream responses pass untouched without tap_miss", async () => {
    const logs: Array<Record<string, unknown>> = [];
    deps.log = (line) => {
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore
      }
    };
    await addApp("gv", "grok", "openai");
    const audioBytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
    for (const ct of ["audio/mpeg", "audio/wav", "application/octet-stream"]) {
      logs.length = 0;
      reply = () => new Response(audioBytes, { status: 200, headers: { "content-type": ct } });
      const res = await call("gv", "/xai/v1/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hi", voice: "ara" }) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe(ct);
      expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([...audioBytes]);
      const reqLog = logs.find((l) => l.event === "request");
      expect(reqLog).toBeDefined();
      expect(reqLog!.tap).toBeUndefined();
      expect(reqLog!.responseShape).toBeUndefined();
    }
  });

  test("POST /xai/v1/tts performs 1-shot locked 401 refresh and retry on expired OIDC token", async () => {
    await addApp("gv", "grok", "openai", { target: { kind: "pin", identity: "a" } });
    const refreshed = ["tok", "refreshed", "SYNTHETIC_FIXTURE"].join("-");
    deps.creds = {
      get: async (_p: string, identity: string) => ({ identity, accessToken: "tok-expired-SYNTHETIC_FIXTURE" }),
      refreshAfter401: async () => {
        refreshCalls += 1;
        return { identity: "a", accessToken: refreshed };
      },
    } as unknown as GatewayDeps["creds"];
    const audioBytes = new Uint8Array([0x49, 0x44, 0x33, 0x04]);
    reply = (s) => (s.headers.get("authorization") === `Bearer ${refreshed}`
      ? new Response(audioBytes, { status: 200, headers: { "content-type": "audio/mpeg" } })
      : new Response("expired", { status: 401 }));
    const res = await call("gv", "/xai/v1/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hi" }) });
    expect(res.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-expired-SYNTHETIC_FIXTURE");
    expect(seen[1]!.headers.get("authorization")).toBe(`Bearer ${refreshed}`);
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([...audioBytes]);
  });

  test("POST /xai/v1/stt performs 1-shot 401 refresh and retry preserving multipart/form-data boundary and binary bytes", async () => {
    await addApp("gv", "grok", "openai", { target: { kind: "pin", identity: "a" } });
    const refreshed = ["tok", "refreshed", "SYNTHETIC_FIXTURE"].join("-");
    deps.creds = {
      get: async (_p: string, identity: string) => ({ identity, accessToken: "tok-expired-SYNTHETIC_FIXTURE" }),
      refreshAfter401: async () => {
        refreshCalls += 1;
        return { identity: "a", accessToken: refreshed };
      },
    } as unknown as GatewayDeps["creds"];
    const boundary = "----AISGrokSttBoundary7MA4YWxkTrZu0gW";
    const enc = new TextEncoder();
    const head = enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    );
    const binaryAudio = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0xfe, 0x80, 0x01, 0x02]);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const payload = new Uint8Array(head.length + binaryAudio.length + tail.length);
    payload.set(head, 0);
    payload.set(binaryAudio, head.length);
    payload.set(tail, head.length + binaryAudio.length);

    reply = (s) => (s.headers.get("authorization") === `Bearer ${refreshed}`
      ? Response.json({ text: "replayed audio" })
      : new Response("expired", { status: 401 }));
    const contentType = `multipart/form-data; boundary=${boundary}`;
    const res = await call("gv", "/xai/v1/stt", {
      method: "POST",
      headers: { "content-type": contentType },
      body: payload,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "replayed audio" });
    expect(refreshCalls).toBe(1);
    expect(seen).toHaveLength(2);
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-expired-SYNTHETIC_FIXTURE");
    expect(seen[1]!.headers.get("authorization")).toBe(`Bearer ${refreshed}`);
    expect(seen[0]!.headers.get("content-type")).toBe(contentType);
    expect(seen[1]!.headers.get("content-type")).toBe(contentType);
    expect([...seen[0]!.bytes]).toEqual([...payload]);
    expect([...seen[1]!.bytes]).toEqual([...payload]);
  });

  test("POST /xai/v1/tts passes 401 through when refreshAfter401 hits cooldown without pool failover", async () => {
    const { RefreshCooldownError } = await import("../../src/gateway/credentials.ts");
    await addApp("gv", "grok", "openai");
    deps.creds = {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
      refreshAfter401: async () => {
        refreshCalls += 1;
        throw new RefreshCooldownError("grok", "a");
      },
    } as unknown as GatewayDeps["creds"];
    reply = () => new Response("expired", { status: 401 });
    const res = await call("gv", "/xai/v1/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hi" }) });
    expect(res.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(seen).toHaveLength(1);
  });
});
