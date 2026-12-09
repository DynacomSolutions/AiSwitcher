import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { verifyToken } from "../../src/gateway/tokens.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
let now: Date;
let inner: MemoryGatewayStore;
let store: CachedGatewayStore;
let app: ReturnType<typeof createAdminApp>;

const body = { owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" } };
const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const { token = ADMIN, ...rest } = init;
  return app.request(`http://admin.test${path}`, {
    ...rest,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...(rest.headers as Record<string, string>) },
  });
};
const put = (name: string, over: object = {}) => call(`/apps/${name}`, { method: "PUT", body: JSON.stringify({ ...body, ...over }) });

beforeEach(async () => {
  now = new Date("2026-11-02T10:00:00.000Z");
  inner = new MemoryGatewayStore();
  store = new CachedGatewayStore(inner);
  await store.warm();
  app = createAdminApp({ store, adminToken: ADMIN, now: () => now });
});
afterEach(() => store.stop());

describe("admin api", () => {
  test("admin rejects missing or wrong token", async () => {
    expect((await call("/apps", { token: null })).status).toBe(401);
    expect((await call("/apps", { token: "wrong" })).status).toBe(401);
    expect((await call("/apps", { token: `${ADMIN}x` })).status).toBe(401);
    expect((await call("/apps", { headers: { authorization: `Basic ${ADMIN}` }, token: null })).status).toBe(401);
    expect((await call("/apps")).status).toBe(200);
  });

  test("Codex reset admin route pins the requested identity and requires admin auth", async () => {
    const identities: Array<{ identity: string; requestId: string }> = [];
    app = createAdminApp({ store, adminToken: ADMIN, now: () => now, canonical: async (provider, identity) => {
      expect(provider).toBe("codex");
      return identity === "codex-alias" ? "codex-member" : identity;
    }, spendCodexReset: async (identity, requestId) => { identities.push({ identity, requestId }); return { identity, result: "already_redeemed", windowsReset: 0 }; } });
    const path = "/limits/codex/codex-alias/resets/use";
    const redeemRequestId = crypto.randomUUID();
    expect((await call(path, { method: "POST", token: null })).status).toBe(401);
    expect((await call(path, { method: "POST", body: JSON.stringify({ redeemRequestId }) })).status).toBe(200);
    expect(identities).toEqual([{ identity: "codex-member", requestId: redeemRequestId }]);
  });

  test("a create-only PUT (If-None-Match: *) creates a free name and never changes an existing app", async () => {
    const once = (name: string, over: object = {}) => call(`/apps/${name}`, { method: "PUT", headers: { "if-none-match": "*" }, body: JSON.stringify({ ...body, ...over }) });
    expect((await once("co")).status).toBe(201);
    const again = await once("co", { owner: "intruder", target: { kind: "pin", identity: "id2" } });
    expect(again.status).toBe(409);
    const view = (await (await call("/apps/co")).json()) as { owner: string; target: { identity: string } };
    expect(view.owner).toBe("o");
    expect(view.target.identity).toBe("id1");
    // Without the header the same PUT still updates (the console edit and the CLI rely on it).
    expect((await put("co", { owner: "o3" })).status).toBe(200);
    // Two racing creators (the read of both saw no app): exactly one gets 201.
    const results = await Promise.all([once("race"), once("race"), once("race")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
  });

  test("a create-only PUT on a revoked name answers 409 and keeps it revoked", async () => {
    expect((await put("gone")).status).toBe(201);
    expect((await call("/apps/gone/revoke", { method: "POST" })).status).toBe(200);
    const res = await call("/apps/gone", { method: "PUT", headers: { "if-none-match": "*" }, body: JSON.stringify(body) });
    expect(res.status).toBe(409);
    expect(((await (await call("/apps/gone")).json()) as { state: string }).state).toBe("revoked");
  });

  test("a gemini app has the gemini style only", async () => {
    expect((await put("gem", { provider: "gemini", style: "gemini", target: { kind: "pool" } })).status).toBe(201);
    expect(((await (await call("/apps/gem")).json()) as { style: string }).style).toBe("gemini");
    const wrong = await put("gem2", { provider: "gemini", style: "openai", target: { kind: "pool" } });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(await wrong.json())).toContain("gemini supports only the gemini style");
    expect((await put("web2", { provider: "claude", style: "gemini" })).status).toBe(400);
  });

  test("put creates an app, get returns it, bad input is 400", async () => {
    expect((await put("web")).status).toBe(201);
    const got = (await (await call("/apps/web")).json()) as any;
    expect(got.name).toBe("web");
    expect(got.state).toBe("active");
    expect((await call("/apps/missing")).status).toBe(404);
    expect((await put("web", { provider: "nope" })).status).toBe(400);
    expect((await put("Bad Name")).status).toBe(400);
    expect((await put("healthz")).status).toBe(400);
    expect((await put("web", { target: { kind: "pin" } })).status).toBe(400);
    expect((await call("/apps/web", { method: "PUT", body: "{" })).status).toBe(400);
  });

  test("create token returns once and list never shows it", async () => {
    await put("web");
    const res = await call("/apps/web/tokens", { method: "POST" });
    expect(res.status).toBe(201);
    const made = (await res.json()) as any;
    expect(made.token).toMatch(/^aisg_/);
    const stored = (await inner.tokensFor("web"))[0]!;
    const secret = made.token.split("_").slice(2).join("_");
    for (const path of ["/apps", "/apps/web"]) {
      const text = await (await call(path)).text();
      expect(text).not.toContain(made.token);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(stored.hash);
      expect(text).not.toContain('"hash"');
    }
    expect(await verifyToken(store, "web", made.token, now)).toBe(true);
  });

  test("rotate keeps old token valid for overlap", async () => {
    await put("web");
    const first = (await (await call("/apps/web/tokens", { method: "POST" })).json()) as any;
    const second = (await (await call("/apps/web/tokens", { method: "POST" })).json()) as any;
    const old = (await inner.tokensFor("web")).find((t) => t.prefix === first.prefix)!;
    expect(Date.parse(old.expiresAt!)).toBe(now.getTime() + 24 * 3600_000);
    const fresh = (await inner.tokensFor("web")).find((t) => t.prefix === second.prefix)!;
    expect(fresh.expiresAt).toBeUndefined();
    expect(await verifyToken(store, "web", first.token, now)).toBe(true);
    expect(await verifyToken(store, "web", second.token, now)).toBe(true);
    const later = new Date(now.getTime() + 24 * 3600_000 + 1);
    expect(await verifyToken(store, "web", first.token, later)).toBe(false);
    expect(await verifyToken(store, "web", second.token, later)).toBe(true);
  });

  test("revoke is immediate", async () => {
    await put("web");
    const made = (await (await call("/apps/web/tokens", { method: "POST" })).json()) as any;
    expect(await verifyToken(store, "web", made.token, now)).toBe(true);
    expect((await call("/apps/web/revoke", { method: "POST" })).status).toBe(200);
    expect(await verifyToken(store, "web", made.token, now)).toBe(false);
    expect((await call("/apps/web/tokens", { method: "POST" })).status).toBe(409);
    expect((await call("/apps/nope/revoke", { method: "POST" })).status).toBe(404);
  });

  test("usage sums tokens per app over the window", async () => {
    await put("web");
    await put("other", { provider: "codex", style: "openai" });
    await inner.appendUsage([
      { ts: new Date(now.getTime() - 3600_000).toISOString(), app: "web", provider: "claude", identity: "id1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 1, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false },
      { ts: new Date(now.getTime() - 5 * 86400_000).toISOString(), app: "web", provider: "claude", identity: "id1", inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false },
    ]);
    const one = (await (await call("/usage?app=web&days=1")).json()) as any;
    expect(one.usage).toEqual([{ app: "web", consumer: "web", provider: "claude", days: 1, tokens: 16, lastUsedAt: new Date(now.getTime() - 3600_000).toISOString() }]);
    const wide = (await (await call("/usage?days=7&provider=claude")).json()) as any;
    expect(wide.usage).toEqual([{ app: "web", consumer: "web", provider: "claude", days: 7, tokens: 116, lastUsedAt: new Date(now.getTime() - 3600_000).toISOString() }]);
    expect((await call("/usage?days=0")).status).toBe(400);
  });

  test("usage/identities groups the ledger by provider and identity", async () => {
    const at = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const base = { app: "web", provider: "claude" as const, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false };
    await inner.appendUsage([
      { ...base, ts: at(3600_000), identity: "m1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, estCostUsd: 0.5 },
      { ...base, ts: at(3 * 3600_000), identity: "m1", inputTokens: 1, outputTokens: 1 },
      { ...base, ts: at(3600_000), identity: "m2", inputTokens: 7, outputTokens: 0, estCostUsd: 0.25 },
      { ...base, ts: at(5 * 86400_000), identity: "m2", inputTokens: 1000, outputTokens: 0 },
      { ...base, ts: at(3600_000), provider: "codex", identity: "m1", inputTokens: 2, outputTokens: 2, estCostUsd: 1 },
    ]);
    const day = (await (await call("/usage/identities?days=1&provider=claude")).json()) as any;
    expect(day.identities).toEqual([
      { provider: "claude", identity: "m1", app: "web", inputTokens: 11, outputTokens: 6, cacheReadTokens: 100, cacheWriteTokens: 0, estCostUsd: 0.5, unpricedRequests: 1, requests: 2 },
      { provider: "claude", identity: "m2", app: "web", inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.25, unpricedRequests: 0, requests: 1 },
    ]);
    const wide = (await (await call("/usage/identities?days=7&provider=claude")).json()) as any;
    expect(wide.identities.find((r: any) => r.identity === "m2").inputTokens).toBe(1007);
    const win = (await (await call(`/usage/identities?since=${encodeURIComponent(at(2 * 3600_000))}&until=${encodeURIComponent(at(1800_000))}`)).json()) as any;
    expect(win.identities.map((r: any) => `${r.provider}/${r.identity}`)).toEqual(["claude/m1", "claude/m2", "codex/m1"]);
    expect((await call("/usage/identities?days=0")).status).toBe(400);
    expect((await call("/usage/identities?since=nope")).status).toBe(400);
    expect((await call("/usage/identities?provider=bogus")).status).toBe(400);
  });

  test("names are DNS-1123 labels", async () => {
    for (const bad of ["with_underscore", "-lead", "trail-", "UPPER", "a".repeat(64)]) expect((await put(bad)).status).toBe(400);
    expect((await put("a")).status).toBe(201);
    expect((await put("a-b-1")).status).toBe(201);
    expect((await put("a".repeat(63))).status).toBe(201);
  });

  test("provider and style combinations follow what the adapter supports", async () => {
    expect((await put("x2", { provider: "opencode", style: "anthropic" })).status).toBe(400);
    expect((await put("x3", { provider: "claude", style: "openai" })).status).toBe(400);
    expect((await put("x4", { provider: "codex", style: "anthropic" })).status).toBe(400);
    expect((await put("x6", { provider: "opencode", style: "openai" })).status).toBe(201);
    expect((await put("x7", { provider: "kimi", style: "openai" })).status).toBe(201);
    expect((await put("x8", { provider: "zai", style: "anthropic" })).status).toBe(201);
  });

  test("caps and reserve are validated", async () => {
    for (const dailyTokens of [-1, 0, 1.5, "10"]) expect((await put("c1", { dailyTokens })).status).toBe(400);
    for (const reservePercent of [0, -5, 101, "50", Number.NaN]) expect((await put("c2", { reservePercent })).status).toBe(400);
    expect((await put("c3", { dailyTokens: 1000, reservePercent: 1 })).status).toBe(201);
    expect((await put("c4", { reservePercent: 100 })).status).toBe(201);
  });

  test("a pinned or listed identity must exist and not be retired", async () => {
    const checked = createAdminApp({
      store,
      adminToken: ADMIN,
      now: () => now,
      identityState: async (_p, name) => (name === "gone" ? "missing" : name === "old" ? "retired" : "ok"),
    });
    const req = (b: object) =>
      checked.request("http://admin.test/apps/ident", { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ ...body, ...b }) });
    expect((await req({ target: { kind: "pin", identity: "gone" } })).status).toBe(400);
    expect((await req({ target: { kind: "pin", identity: "old" } })).status).toBe(400);
    expect((await req({ target: { kind: "pin", identity: "id1" } })).status).toBe(201);
    expect((await req({ target: { kind: "pool" } })).status).toBe(200);
  });

  test("a pool app with a member list is refused, on create and on update", async () => {
    for (const identities of [["id1"], [], ["id1", "gone"]]) {
      const res = await put("poolapp", { target: { kind: "pool", identities } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("pool apps follow the live pool; member lists are not accepted");
    }
    expect((await put("poolapp", { target: { kind: "pool" } })).status).toBe(201);
    const again = await put("poolapp", { target: { kind: "pool", identities: ["id1"] } });
    expect(again.status).toBe(400);
  });

  test("a stored legacy member list is not shown", async () => {
    await inner.putApp({ name: "legacy", owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pool", identities: ["old"] } as never, state: "active", createdAt: now.toISOString() });
    await store.warm();
    const res = await call("/apps/legacy");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { target: unknown }).target).toEqual({ kind: "pool" });
  });

  test("a swap pool name is rejected as a pin; a real identity and an alias are accepted", async () => {
    const checked = createAdminApp({
      store,
      adminToken: ADMIN,
      now: () => now,
      identityState: async (_p, name) => (name === "shared-pool" ? "pool" : "ok"),
    });
    const req = (b: object) =>
      checked.request("http://admin.test/apps/poolpin", { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ ...body, ...b }) });
    const bad = await req({ target: { kind: "pin", identity: "shared-pool" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("swap pool");
    expect((await req({ target: { kind: "pin", identity: "real-account" } })).status).toBe(201);
    expect((await req({ target: { kind: "pin", identity: "alias-of-real" } })).status).toBe(200);
  });

  test("name error message matches the DNS-1123 rule", async () => {
    const res = await put("Bad_Name");
    const msg = ((await res.json()) as { error: string }).error;
    expect(msg).toContain("63");
    expect(msg).not.toContain("_");
  });

  test("an unreadable identity registry is a 500 with a clear reason", async () => {
    const broken = createAdminApp({
      store,
      adminToken: ADMIN,
      now: () => now,
      identityState: async () => {
        throw new SyntaxError("Unexpected token in identities.json");
      },
    });
    const res = await broken.request("http://admin.test/apps/ident", { method: "PUT", headers: { authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(body) });
    expect(res.status).toBe(500);
    const msg = ((await res.json()) as { error: string }).error;
    expect(msg).toContain("identity registry unreadable");
    expect(msg).not.toContain("identities.json");
  });

  test("PUT /apps/:name accepts defaultProject: null and empty string to clear defaultProject cleanly", async () => {
    const created = await put("projapp", { defaultProject: "Acme/Widget" });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { defaultProject?: string }).defaultProject).toBe("acme/widget");

    const clearedNull = await put("projapp", { defaultProject: null });
    expect(clearedNull.status).toBe(200);
    expect(((await clearedNull.json()) as { defaultProject?: string }).defaultProject).toBeUndefined();

    const setAgain = await put("projapp", { defaultProject: "acme/other" });
    expect(setAgain.status).toBe(200);
    expect(((await setAgain.json()) as { defaultProject?: string }).defaultProject).toBe("acme/other");

    const clearedEmpty = await put("projapp", { defaultProject: "" });
    expect(clearedEmpty.status).toBe(200);
    expect(((await clearedEmpty.json()) as { defaultProject?: string }).defaultProject).toBeUndefined();

    const invalid = await put("projapp", { defaultProject: "not-a-valid-label" });
    expect(invalid.status).toBe(400);
  });
});
