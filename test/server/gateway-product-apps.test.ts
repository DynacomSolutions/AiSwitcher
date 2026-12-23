import { describe, expect, test, spyOn } from "bun:test";
import { createApp } from "../../src/server/app.ts";
import { ensureProductApp, parseProductAppRequest, productRouteToken, productRouteTokenWarning } from "../../src/server/gateway-product-apps.ts";
import { GATEWAY_PROVIDERS, isOAuthSubscriptionProvider } from "../../src/gateway/types.ts";
import { EMPTY_APP_GRACE_MS, poolAppsNamespace } from "../../src/server/gateway-ensure.ts";
import { consoleHaConfig, consoleHaRoute } from "../../src/server/console-ha.ts";

const ADMIN = { url: "http://admin.example.test", token: "admin-token-SYNTHETIC_FIXTURE" };
const STYLES: Record<string, string> = { claude: "anthropic", codex: "openai", gemini: "gemini", grok: "openai", kimi: "anthropic", opencode: "openai", subq: "openai", zai: "anthropic", bedrock: "anthropic", grokbuild: "cursor", localllm: "openai", basalt: "openai" };
const NON_OAUTH_PROVIDERS = Object.keys(STYLES).filter((p) => !isOAuthSubscriptionProvider(p as (typeof GATEWAY_PROVIDERS)[number]));
const OAUTH_PROVIDERS = Object.keys(STYLES).filter((p) => isOAuthSubscriptionProvider(p as (typeof GATEWAY_PROVIDERS)[number]));

interface Stored { name: string; [k: string]: unknown }

/** A stateful fake gateway admin: apps by name, create-only PUT, token mint with a counter. */
function fakeAdmin() {
  const apps = new Map<string, Stored>();
  for (const [p, style] of Object.entries(STYLES)) apps.set(`agents-${p}`, { name: `agents-${p}`, owner: "owner1", namespace: "ns1", provider: p, style, target: { kind: "pool" }, consumer: "agents", state: "active", tokens: [{ prefix: "gw_base", createdAt: "2026-11-01T00:00:00.000Z" }] });
  apps.set("t3-claude-alice", { name: "t3-claude-alice", owner: "owner1", namespace: "ns1", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "alice" }, state: "active" });
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const minted: string[] = [];
  const control = { failMint: false, now: Date.parse("2026-12-07T00:00:00.000Z"), mintDelayMs: 0 };
  let n = 0;
  const doFetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body });
    const name = url.pathname.split("/")[2] ?? "";
    if (method === "GET") {
      const a = apps.get(name);
      return a ? Response.json(a) : Response.json({ error: "no such app" }, { status: 404 });
    }
    if (method === "PUT") {
      if (new Headers(init?.headers).get("if-none-match") === "*" && apps.has(name)) return Response.json({ error: "exists" }, { status: 409 });
      apps.set(name, { name, state: "active", tokens: [], createdAt: new Date(control.now).toISOString(), ...body });
      return Response.json(apps.get(name), { status: 201 });
    }
    if (method === "POST" && url.pathname.endsWith("/tokens")) {
      if (control.mintDelayMs) await new Promise((r) => setTimeout(r, control.mintDelayMs));
      if (control.failMint) return Response.json({ error: "mint failed" }, { status: 500 });
      const token = `gw_tok${++n}_SYNTHETIC_FIXTURE`;
      minted.push(token);
      const a = apps.get(name);
      if (a) a.tokens = [...((a.tokens as unknown[]) ?? []), { prefix: token.slice(0, 8), createdAt: "2026-12-07T00:00:00.000Z" }];
      return Response.json({ token, previousTokensExpireAt: "2026-12-08T00:00:00.000Z" });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  }) as unknown as typeof fetch;
  return { apps, calls, minted, control, doFetch };
}

const call = (f: ReturnType<typeof fakeAdmin>, product: string, provider: string, rotate = false, logs: string[] = []) =>
  ensureProductApp({ product, provider, rotate }, { admin: ADMIN, fetch: f.doFetch, log: (l) => logs.push(l), now: () => f.control.now });

describe("product pool apps", () => {
  test("creates ergon apps for API-key and self-hosted providers with the agents-* wiring, one token each, and no token in logs or console output", async () => {
    const f = fakeAdmin();
    const logs: string[] = [];
    const err = spyOn(console, "error").mockImplementation(() => {});
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      const tokens: string[] = [];
      for (const p of NON_OAUTH_PROVIDERS) {
        const r = await call(f, "ergon", p, false, logs);
        expect(r).toMatchObject({ app: `ergon-${p}`, state: "created", style: STYLES[p], target: { kind: "pool" }, consumer: "ergon" });
        tokens.push(r.token!);
        expect(f.apps.get(`ergon-${p}`)).toMatchObject({ provider: p, style: STYLES[p], target: { kind: "pool" }, namespace: "ns1", owner: "ais-console-product", consumer: "ergon" });
      }
      expect(new Set(tokens).size).toBe(NON_OAUTH_PROVIDERS.length);
      expect(f.minted.length).toBe(NON_OAUTH_PROVIDERS.length);
      const seen = JSON.stringify([logs, err.mock.calls, out.mock.calls]);
      for (const t of tokens) expect(seen).not.toContain(t);
      expect(logs.length).toBe(NON_OAUTH_PROVIDERS.length);
      expect(logs[0]).toContain("product=ergon");
      expect(logs[0]).toContain("result=created");
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  test("refuses OAuth-subscription providers with 403 oauth_pool_cli_only and makes no admin calls", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    for (const p of OAUTH_PROVIDERS) {
      await expect(call(f, "ergon", p)).rejects.toMatchObject({ status: 403, code: "oauth_pool_cli_only" });
      const res = await app.request("/api/gateway/apps/product", { method: "POST", headers: bearer, body: JSON.stringify({ product: "ergon", provider: p }) });
      expect(res.status).toBe(403);
      const json = (await res.json()) as { code?: string };
      expect(json.code).toBe("oauth_pool_cli_only");
    }
    expect(f.calls.length).toBe(0);
    expect(f.minted.length).toBe(0);
  });

  test("a second call mints nothing and says existed; the shared agents app is untouched", async () => {
    const f = fakeAdmin();
    await call(f, "ergon", "zai");
    const before = f.minted.length;
    const r = await call(f, "ergon", "zai");
    expect(r.state).toBe("existed");
    expect(r.token).toBeUndefined();
    expect(f.minted.length).toBe(before);
    expect(f.calls.filter((c) => c.method === "POST" && c.path.startsWith("/apps/agents-")).length).toBe(0);
  });

  test("rotate mints one new token for the product app only", async () => {
    const f = fakeAdmin();
    const first = await call(f, "ergon", "opencode");
    const r = await call(f, "ergon", "opencode", true);
    expect(r.state).toBe("rotated");
    expect(r.token).toBeTruthy();
    expect(r.token).not.toBe(first.token);
    const posts = f.calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(posts).toEqual(["/apps/ergon-opencode/tokens", "/apps/ergon-opencode/tokens"]);
  });

  test("agents-* and t3-* names cannot be formed or touched", async () => {
    const f = fakeAdmin();
    for (const product of ["agents", "t3", "t3-claude", "agents-x"]) expect(() => parseProductAppRequest({ product, provider: "zai", rotate: true })).toThrow();
    expect(f.calls.length).toBe(0);
  });

  test("a same-named app with other wiring is refused and left unchanged", async () => {
    const f = fakeAdmin();
    f.apps.set("ergon-zai", { name: "ergon-zai", provider: "zai", style: "anthropic", target: { kind: "pin", identity: "bob" }, state: "active" });
    await expect(call(f, "ergon", "zai", true)).rejects.toMatchObject({ status: 409 });
    expect(f.minted.length).toBe(0);
  });

  test("bad product or provider gives 400 through the route, with no admin call", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    for (const body of [{ product: "Ergon", provider: "claude" }, { product: "e", provider: "claude" }, { product: "ergon-x", provider: "claude" }, { product: "a".repeat(25), provider: "claude" }, { product: "ergon", provider: "nope" }, { product: "agents", provider: "claude" }, { product: "ergon", provider: "claude", rotate: "yes" }, { product: "ergon" }]) {
      const res = await app.request("/api/gateway/apps/product", { method: "POST", headers: bearer, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    expect(f.calls.length).toBe(0);
  });

  test("the route returns the token once with no-store, and refuses a request that carries only an app token", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    const ok = await app.request("/api/gateway/apps/product", { method: "POST", headers: bearer, body: JSON.stringify({ product: "ergon", provider: "zai" }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const json = (await ok.json()) as { token: string; state: string };
    expect(json.state).toBe("created");
    expect(json.token).toBe(f.minted[0]);
    // Only an app token: wrong bearer, and the peer is not a trusted loopback peer.
    const before = f.calls.length;
    const denied = await untrusted(f).request("/api/gateway/apps/product", { method: "POST", headers: { ...mutating, authorization: "Bearer gw_apptoken_SYNTHETIC_FIXTURE" }, body: JSON.stringify({ product: "ergon", provider: "grok" }) });
    expect(denied.status).toBe(401);
    expect(f.calls.length).toBe(before);
  });

  test("the portable (HA) console admits the route", () => {
    expect(consoleHaRoute("POST", "/api/gateway/apps/product")).toBe(true);
    expect(consoleHaRoute("GET", "/api/gateway/apps/product")).toBe(false);
  });

  test("every gateway provider is accepted by the parser", () => {
    for (const p of GATEWAY_PROVIDERS) expect(parseProductAppRequest({ product: "ergon", provider: p }).provider).toBe(p);
  });
});

describe("product pool apps: review fixes", () => {
  const json = (r: Response) => r.json() as Promise<Record<string, unknown>>;
  const post = (app: ReturnType<typeof routeApp>, body: unknown, h: Record<string, string> = bearer) => app.request("/api/gateway/apps/product", { method: "POST", headers: h, body: JSON.stringify(body) });

  test("B1: the product app copies models, dailyTokens and reservePercent from agents-<provider>", async () => {
    const f = fakeAdmin();
    Object.assign(f.apps.get("agents-zai")!, { models: ["glm-5"], dailyTokens: 1000, reservePercent: 40 });
    await call(f, "ergon", "zai");
    expect(f.apps.get("ergon-zai")).toMatchObject({ models: ["glm-5"], dailyTokens: 1000, reservePercent: 40, namespace: "ns1" });
    // A provider without limits gets none (no invented cap).
    await call(f, "ergon", "opencode");
    expect(f.apps.get("ergon-opencode")).not.toHaveProperty("models");
    expect(f.apps.get("ergon-opencode")).not.toHaveProperty("dailyTokens");
  });

  test("B2: a foreign foo-zai pool app is never rotated, and an app in another namespace is refused", async () => {
    const f = fakeAdmin();
    f.apps.set("foo-zai", { name: "foo-zai", owner: "someone", namespace: "ns1", provider: "zai", style: "anthropic", target: { kind: "pool" }, consumer: "foo", state: "active", tokens: [{ prefix: "gw_x", createdAt: "2026-11-01T00:00:00.000Z" }] });
    await expect(call(f, "foo", "zai", true)).rejects.toMatchObject({ status: 409 });
    f.apps.set("ergon-opencode", { name: "ergon-opencode", owner: "ais-console-product", namespace: "elsewhere", provider: "opencode", style: "openai", target: { kind: "pool" }, consumer: "ergon", state: "active", tokens: [] });
    await expect(call(f, "ergon", "opencode", true)).rejects.toMatchObject({ status: 409 });
    expect(f.minted.length).toBe(0);
    expect(f.calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("B3: a same-uid loopback peer without the bearer gets 401 and nothing is called", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    const { authorization: _a, ...noBearer } = bearer;
    const res = await post(app, { product: "ergon", provider: "zai" }, noBearer);
    expect(res.status).toBe(401);
    expect(f.calls.length).toBe(0);
    expect((await post(app, { product: "ergon", provider: "zai" }, { ...bearer, authorization: "Bearer gw_app_SYNTHETIC_FIXTURE" })).status).toBe(401);
  });

  test("B3: the portable (HA) console needs the HA bearer: none or an app token gives 401, the HA bearer 200", async () => {
    const f = fakeAdmin();
    const ha = { token: "h".repeat(40), storeSettings: () => ({ url: "http://store.example.test", token: "s", key: Buffer.alloc(32) }) } as never;
    const app = createApp({ ...baseDeps, ha, peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
    const { authorization: _a, ...noBearer } = bearer;
    expect((await post(app as never, { product: "ergon", provider: "zai" }, noBearer)).status).toBe(401);
    expect((await post(app as never, { product: "ergon", provider: "zai" }, { ...bearer, authorization: "Bearer gw_app_SYNTHETIC_FIXTURE" })).status).toBe(401);
    expect(f.calls.length).toBe(0);
    const ok = await post(app as never, { product: "ergon", provider: "zai" }, { ...bearer, authorization: `Bearer ${"h".repeat(40)}` });
    expect(ok.status).toBe(200);
  });

  test("Q1: an unset or empty permitted list refuses everything (403); an unlisted product is 403", async () => {
    const f = fakeAdmin();
    const mk = (list?: string[]) => createApp({ ...baseDeps, peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), ...(list ? { productApps: () => new Set(list) } : {}) });
    const saved = process.env.AIS_CONSOLE_PRODUCT_APPS;
    try {
      delete process.env.AIS_CONSOLE_PRODUCT_APPS;
      expect((await post(mk() as never, { product: "ergon", provider: "zai" })).status).toBe(403);
      process.env.AIS_CONSOLE_PRODUCT_APPS = " , ";
      expect((await post(mk() as never, { product: "ergon", provider: "zai" })).status).toBe(403);
      process.env.AIS_CONSOLE_PRODUCT_APPS = "ergon, other";
      expect((await post(mk() as never, { product: "ergon", provider: "zai" })).status).toBe(200);
      expect((await post(mk() as never, { product: "nope", provider: "zai" })).status).toBe(403);
    } finally {
      if (saved === undefined) delete process.env.AIS_CONSOLE_PRODUCT_APPS;
      else process.env.AIS_CONSOLE_PRODUCT_APPS = saved;
    }
    expect(f.apps.has("nope-zai")).toBe(false);
  });

  test("S2: a gateway 409 keeps its status and a 400 keeps its status", async () => {
    const f = fakeAdmin();
    f.apps.get("agents-zai")!.state = "revoked";
    await expect(call(f, "ergon", "zai")).rejects.toMatchObject({ status: 409 });
    const f2 = fakeAdmin();
    const real = f2.doFetch;
    const bad = (async (input: unknown, init?: RequestInit) => (init?.method === "PUT" ? Response.json({ error: "style is required" }, { status: 400 }) : real(input as never, init))) as unknown as typeof fetch;
    await expect(ensureProductApp({ product: "ergon", provider: "zai", rotate: false }, { admin: ADMIN, fetch: bad, log: () => {} })).rejects.toMatchObject({ status: 400 });
  });

  test("S3: a mint that fails after the create recovers on the next call, once", async () => {
    const f = fakeAdmin();
    f.control.failMint = true;
    await expect(call(f, "ergon", "zai")).rejects.toBeDefined();
    expect(f.apps.has("ergon-zai")).toBe(true);
    f.control.failMint = false;
    // Inside the grace a retry waits; after it the retry recovers.
    await expect(call(f, "ergon", "zai")).rejects.toMatchObject({ status: 409 });
    f.control.now += EMPTY_APP_GRACE_MS + 1;
    const r = await call(f, "ergon", "zai");
    expect(r.state).toBe("recovered");
    expect(r.token).toBeTruthy();
    const again = await call(f, "ergon", "zai");
    expect(again.state).toBe("existed");
    expect(again.token).toBeUndefined();
    expect(f.minted.length).toBe(1);
  });

  test("N1: three parallel first calls mint exactly one token", async () => {
    const f = fakeAdmin();
    f.control.mintDelayMs = 20;
    const results = await Promise.allSettled([call(f, "ergon", "zai"), call(f, "ergon", "zai"), call(f, "ergon", "zai")]);
    expect(f.minted.length).toBe(1);
    expect(results.filter((r) => r.status === "fulfilled" && r.value.state === "created").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason.status === 409)).toBe(true);
  });

  test("Q2: a product app survives the ensurer's namespace move to the pool namespace", async () => {
    const f = fakeAdmin();
    await call(f, "ergon", "opencode");
    f.apps.get("ergon-opencode")!.namespace = poolAppsNamespace();
    f.control.now += EMPTY_APP_GRACE_MS + 1;
    const r = await call(f, "ergon", "opencode", true);
    expect(r.state).toBe("rotated");
  });

  test("the route response carries the new state and the token only once", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    const first = await json(await post(app, { product: "ergon", provider: "subq" }));
    expect(first.state).toBe("created");
    const second = await json(await post(app, { product: "ergon", provider: "subq" }));
    expect(second.state).toBe("existed");
    expect(second).not.toHaveProperty("token");
  });
});

const headers = { Host: "127.0.0.1:47129" };
const bearer = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json", authorization: "Bearer t" };
const mutating = { ...headers, "X-AIS-Console": "1", "content-type": "application/json" };
const baseDeps = { token: "t", port: 47129, startedAt: Date.now() };
function routeApp(f: ReturnType<typeof fakeAdmin>) {
  return createApp({ ...baseDeps, peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
}
function untrusted(f: ReturnType<typeof fakeAdmin>) {
  return createApp({ ...baseDeps, peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
}

describe("product pool apps: route-scoped credential", () => {
  const ADMIN_TOKEN = "admin-route-token-SYNTHETIC_FIXTURE-0123456789";
  const DEDICATED = "dedicated-route-token-SYNTHETIC_FIXTURE-0123456789";
  const hdr = (auth?: string) => ({ Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) });
  const body = JSON.stringify({ product: "ergon", provider: "zai" });
  // A remote peer: no loopback shortcut can help, only a bearer.
  const appWith = (f: ReturnType<typeof fakeAdmin>, token: string | undefined) =>
    createApp({ ...baseDeps, peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, productRouteToken: async () => token, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
  const post = (app: ReturnType<typeof appWith>, auth?: string, extra: Record<string, string> = {}) => app.request("/api/gateway/apps/product", { method: "POST", headers: { ...hdr(auth), ...extra }, body });

  test("401 without a token and with a wrong token", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    expect((await post(app)).status).toBe(401);
    expect((await post(app, "wrong-token")).status).toBe(401);
    expect(f.calls.length).toBe(0);
  });

  test("200 with the route credential, and the console bearer still works", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    const res = await post(app, ADMIN_TOKEN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { state: string }).state).toBe("created");
    expect((await post(app, "t")).status).toBe(200);
  });

  test("the route credential still needs X-AIS-Console and answers 403 for an unlisted product", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    const noHeader = await app.request("/api/gateway/apps/product", { method: "POST", headers: { Host: "127.0.0.1:47129", "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` }, body });
    expect(noHeader.status).toBe(403);
    const other = await app.request("/api/gateway/apps/product", { method: "POST", headers: hdr(ADMIN_TOKEN), body: JSON.stringify({ product: "other", provider: "claude" }) });
    expect(other.status).toBe(403);
    expect(f.calls.length).toBe(0);
  });

  test("the route credential grants no other route", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    for (const [method, path] of [["GET", "/api/status"], ["POST", "/api/gateway/apps/ensure"], ["POST", "/api/gateway/apps/agents-claude/rotate"], ["GET", "/api/gateway/apps"]] as const) {
      const res = await app.request(path, { method, headers: hdr(ADMIN_TOKEN) });
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain(ADMIN_TOKEN);
    }
    expect(f.calls.length).toBe(0);
  });

  test("the route credential is read once per request, so two reads cannot disagree", async () => {
    const f = fakeAdmin();
    let reads = 0;
    // A source that changes on every read: a second read would return a value that no longer matches.
    const app = createApp({ ...baseDeps, peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, productRouteToken: async () => `${ADMIN_TOKEN}-${++reads === 1 ? "a" : "b"}`, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
    expect((await post(app, `${ADMIN_TOKEN}-a`)).status).toBe(200);
    expect(reads).toBe(1);
    expect((await post(app, "wrong-SYNTHETIC_FIXTURE")).status).toBe(401);
    expect(reads).toBe(2);
    // No credential read for a request that fails the cheap checks.
    await app.request("/api/gateway/apps/product", { method: "POST", headers: hdr(), body });
    await app.request("/api/status", { headers: hdr(`${ADMIN_TOKEN}-b`) });
    expect(reads).toBe(2);
  });

  test("an error body never holds a token", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    const text = await (await post(app, "wrong-token-SYNTHETIC_FIXTURE")).text();
    expect(text).not.toContain("wrong-token-SYNTHETIC_FIXTURE");
    expect(text).not.toContain(ADMIN_TOKEN);
  });

  test("a dedicated env token wins, the admin token is then refused here, and a short or empty one gives no route credential", async () => {
    const admin = async () => ADMIN_TOKEN;
    expect(await productRouteToken({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: DEDICATED }, admin)).toBe(DEDICATED);
    expect(await productRouteToken({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: "short" }, admin)).toBeUndefined();
    expect(await productRouteToken({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: "" }, admin)).toBeUndefined();
    expect(await productRouteToken({}, admin)).toBe(ADMIN_TOKEN);
    expect(productRouteTokenWarning({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: "short" })).toContain("only the console bearer");
    const sentinel = "SYNTHETIC_FIXTURE_uniq7f3a";
    expect(productRouteTokenWarning({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: sentinel })).toContain("only the console bearer");
    expect(productRouteTokenWarning({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: sentinel })).not.toContain(sentinel);
    expect(productRouteTokenWarning({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: "" })).toContain("empty");
    expect(productRouteTokenWarning({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: DEDICATED })).toBeUndefined();
    expect(productRouteTokenWarning({})).toBeUndefined();
    const f = fakeAdmin();
    const app = appWith(f, await productRouteToken({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: DEDICATED }, admin));
    expect((await post(app, ADMIN_TOKEN)).status).toBe(401);
    expect((await post(app, DEDICATED)).status).toBe(200);
    expect((await app.request("/api/status", { headers: hdr(DEDICATED) })).status).toBe(401);
  });


  test("path variants and non-POST methods stay 401 or 405 with the route token, and never mint with the bearer", async () => {
    const f = fakeAdmin();
    const app = appWith(f, ADMIN_TOKEN);
    for (const token of [ADMIN_TOKEN, "t"]) {
      for (const path of ["/api/gateway/apps/product/", "/api/gateway//apps/product", "/api/gateway/apps/PRODUCT", "/api/gateway/apps/product/rotate", "/api/gateway/apps/ensure"]) {
        const res = await app.request(path, { method: "POST", headers: hdr(token), body });
        // The console bearer may legitimately run a real route (for example ensure); it must never mint here.
        if (token === ADMIN_TOKEN) expect(res.status).toBe(401);
        else expect(res.status).not.toBe(200);
      }
    }
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const res = await app.request("/api/gateway/apps/product", { method, headers: hdr(ADMIN_TOKEN), ...(method === "GET" ? {} : { body }) });
      expect([401, 405]).toContain(res.status);
    }
    expect(f.calls.length).toBe(0);
  });

  test("an empty or unset product list gives 403 with the route credential", async () => {
    for (const list of [new Set<string>(), new Set([""])]) {
      const f = fakeAdmin();
      const app = createApp({ ...baseDeps, peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, productRouteToken: async () => ADMIN_TOKEN, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => list });
      expect((await post(app, ADMIN_TOKEN)).status).toBe(403);
      expect(f.calls.length).toBe(0);
    }
  });

  test("no token value reaches a log on the route credential path", async () => {
    const f = fakeAdmin();
    const err = spyOn(console, "error").mockImplementation(() => {});
    const out = spyOn(console, "log").mockImplementation(() => {});
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const app = appWith(f, ADMIN_TOKEN);
      const ok = await post(app, ADMIN_TOKEN);
      expect(ok.status).toBe(200);
      const minted = ((await ok.json()) as { token: string }).token;
      await post(app, "wrong-token-SYNTHETIC_FIXTURE");
      const seen = JSON.stringify([err.mock.calls, out.mock.calls, warn.mock.calls]);
      for (const t of [ADMIN_TOKEN, minted, "wrong-token-SYNTHETIC_FIXTURE"]) expect(seen).not.toContain(t);
    } finally {
      err.mockRestore();
      out.mockRestore();
      warn.mockRestore();
    }
  });

  test("an empty dedicated token leaves only the console bearer", async () => {
    const f = fakeAdmin();
    const app = appWith(f, await productRouteToken({ AIS_CONSOLE_PRODUCT_APPS_TOKEN: "" }, async () => ADMIN_TOKEN));
    expect((await post(app, ADMIN_TOKEN)).status).toBe(401);
    expect((await post(app, "")).status).toBe(401);
    expect((await post(app, "t")).status).toBe(200);
  });

  test("HA mode through createApp: the route credential reaches only the product route", async () => {
    const haToken = "SYNTHETIC_FIXTURE-ha-console-token".padEnd(40, "_");
    const ha = consoleHaConfig({ AIS_CONSOLE_HA: "1", AIS_CONSOLE_TOKEN: haToken, AIS_GATEWAY_ADMIN_URL: "https://gateway.example.test/", AIS_GATEWAY_ADMIN_TOKEN: "SYNTHETIC_FIXTURE-ha-admin-token".padEnd(40, "_"), AIS_GATEWAY_STORE_KEY: Buffer.from("SYNTHETIC_FIXTURE".padEnd(32, "_")).toString("base64") })!;
    const f = fakeAdmin();
    const app = createApp({ ...baseDeps, ha, allowedHosts: new Set(["127.0.0.1:47129", "127.0.0.1"]), peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, productRouteToken: async () => DEDICATED, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }), productApps: () => new Set(["ergon"]) });
    expect((await post(app, DEDICATED)).status).toBe(200);
    expect((await post(app, ADMIN_TOKEN)).status).toBe(401);
    for (const [method, path] of [["POST", "/api/gateway/apps/product/"], ["POST", "/api/identities/claude"], ["POST", "/api/gateway/identities/claude"], ["GET", "/api/status"]] as const) {
      expect((await app.request(path, { method, headers: hdr(DEDICATED), ...(method === "POST" ? { body } : {}) })).status).toBe(401);
    }
  });

  test("the portable (HA) console path stays open for the route", () => {
    expect(consoleHaRoute("POST", "/api/gateway/apps/product")).toBe(true);
  });
});
