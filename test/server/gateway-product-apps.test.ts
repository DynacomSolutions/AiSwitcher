import { describe, expect, test, spyOn } from "bun:test";
import { createApp } from "../../src/server/app.ts";
import { ensureProductApp, parseProductAppRequest } from "../../src/server/gateway-product-apps.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";
import { consoleHaRoute } from "../../src/server/console-ha.ts";

const ADMIN = { url: "http://admin.example.test", token: "admin-token-SYNTHETIC_FIXTURE" };
const STYLES: Record<string, string> = { claude: "anthropic", codex: "openai", gemini: "gemini", grok: "openai", opencode: "openai", subq: "openai", zai: "anthropic" };

interface Stored { name: string; [k: string]: unknown }

/** A stateful fake gateway admin: apps by name, create-only PUT, token mint with a counter. */
function fakeAdmin() {
  const apps = new Map<string, Stored>();
  for (const [p, style] of Object.entries(STYLES)) apps.set(`agents-${p}`, { name: `agents-${p}`, owner: "owner1", namespace: "ns1", provider: p, style, target: { kind: "pool" }, consumer: "agents", state: "active" });
  apps.set("t3-claude-alice", { name: "t3-claude-alice", owner: "owner1", namespace: "ns1", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "alice" }, state: "active" });
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const minted: string[] = [];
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
      apps.set(name, { name, state: "active", ...body });
      return Response.json(apps.get(name), { status: 201 });
    }
    if (method === "POST" && url.pathname.endsWith("/tokens")) {
      const token = `gw_tok${++n}_SYNTHETIC_FIXTURE`;
      minted.push(token);
      return Response.json({ token, previousTokensExpireAt: "2026-12-08T00:00:00.000Z" });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  }) as unknown as typeof fetch;
  return { apps, calls, minted, doFetch };
}

const call = (f: ReturnType<typeof fakeAdmin>, product: string, provider: string, rotate = false, logs: string[] = []) =>
  ensureProductApp({ product, provider, rotate }, { admin: ADMIN, fetch: f.doFetch, log: (l) => logs.push(l) });

describe("product pool apps", () => {
  test("creates the seven ergon apps with the agents-* wiring, one token each, and no token in logs or console output", async () => {
    const f = fakeAdmin();
    const logs: string[] = [];
    const err = spyOn(console, "error").mockImplementation(() => {});
    const out = spyOn(console, "log").mockImplementation(() => {});
    try {
      const tokens: string[] = [];
      for (const p of Object.keys(STYLES)) {
        const r = await call(f, "ergon", p, false, logs);
        expect(r).toMatchObject({ app: `ergon-${p}`, state: "created", style: STYLES[p], target: { kind: "pool" }, consumer: "ergon" });
        tokens.push(r.token!);
        expect(f.apps.get(`ergon-${p}`)).toMatchObject({ provider: p, style: STYLES[p], target: { kind: "pool" }, namespace: "ns1", owner: "owner1", consumer: "ergon" });
      }
      expect(new Set(tokens).size).toBe(7);
      expect(f.minted.length).toBe(7);
      const seen = JSON.stringify([logs, err.mock.calls, out.mock.calls]);
      for (const t of tokens) expect(seen).not.toContain(t);
      expect(logs.length).toBe(7);
      expect(logs[0]).toContain("product=ergon");
      expect(logs[0]).toContain("result=created");
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  test("a second call mints nothing and says existed; the shared agents app is untouched", async () => {
    const f = fakeAdmin();
    await call(f, "ergon", "claude");
    const before = f.minted.length;
    const r = await call(f, "ergon", "claude");
    expect(r.state).toBe("existed");
    expect(r.token).toBeUndefined();
    expect(f.minted.length).toBe(before);
    expect(f.calls.filter((c) => c.method === "POST" && c.path.startsWith("/apps/agents-")).length).toBe(0);
  });

  test("rotate mints one new token for the product app only", async () => {
    const f = fakeAdmin();
    const first = await call(f, "ergon", "codex");
    const r = await call(f, "ergon", "codex", true);
    expect(r.state).toBe("rotated");
    expect(r.token).toBeTruthy();
    expect(r.token).not.toBe(first.token);
    const posts = f.calls.filter((c) => c.method === "POST").map((c) => c.path);
    expect(posts).toEqual(["/apps/ergon-codex/tokens", "/apps/ergon-codex/tokens"]);
  });

  test("agents-* and t3-* names cannot be formed or touched", async () => {
    const f = fakeAdmin();
    for (const product of ["agents", "t3", "t3-claude", "agents-x"]) expect(() => parseProductAppRequest({ product, provider: "claude", rotate: true })).toThrow();
    expect(f.calls.length).toBe(0);
  });

  test("a same-named app with other wiring is refused and left unchanged", async () => {
    const f = fakeAdmin();
    f.apps.set("ergon-claude", { name: "ergon-claude", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "bob" }, state: "active" });
    await expect(call(f, "ergon", "claude", true)).rejects.toMatchObject({ status: 409 });
    expect(f.minted.length).toBe(0);
  });

  test("bad product or provider gives 400 through the route, with no admin call", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    for (const body of [{ product: "Ergon", provider: "claude" }, { product: "e", provider: "claude" }, { product: "ergon-x", provider: "claude" }, { product: "a".repeat(25), provider: "claude" }, { product: "ergon", provider: "nope" }, { product: "agents", provider: "claude" }, { product: "ergon", provider: "claude", rotate: "yes" }, { product: "ergon" }]) {
      const res = await app.request("/api/gateway/apps/product", { method: "POST", headers: mutating, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    expect(f.calls.length).toBe(0);
  });

  test("the route returns the token once with no-store, and refuses a request that carries only an app token", async () => {
    const f = fakeAdmin();
    const app = routeApp(f);
    const ok = await app.request("/api/gateway/apps/product", { method: "POST", headers: { ...mutating, authorization: "Bearer t" }, body: JSON.stringify({ product: "ergon", provider: "zai" }) });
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

const headers = { Host: "127.0.0.1:47129" };
const mutating = { ...headers, "X-AIS-Console": "1", "content-type": "application/json" };
const baseDeps = { token: "t", port: 47129, startedAt: Date.now() };
function routeApp(f: ReturnType<typeof fakeAdmin>) {
  return createApp({ ...baseDeps, peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }) });
}
function untrusted(f: ReturnType<typeof fakeAdmin>) {
  return createApp({ ...baseDeps, peerAddress: "192.0.2.9", peerPort: 50000, peerUid: () => undefined, gatewayProductApp: (r) => ensureProductApp(r, { admin: ADMIN, fetch: f.doFetch, log: () => {} }) });
}
