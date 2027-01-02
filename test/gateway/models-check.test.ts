import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { instancesToken } from "../../src/gateway/instances-token.ts";
import type { GatewayDeps } from "../../src/gateway/app.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { createModelsCheckCache, isEntryId, runModelsCheck, type ModelsCheckEntry } from "../../src/gateway/models-check.ts";
import { listUrl } from "../../src/gateway/models-union.ts";
import { CODEX_LIST_CLIENT_VERSION, codexListClientVersion } from "../../src/gateway/providers/codex.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { GATEWAY_PROVIDERS, type GatewayApp, type GatewayProvider, type UsageRow } from "../../src/gateway/types.ts";
import { createApp } from "../../src/server/app.ts";

const ADMIN = "admin-SYNTHETIC_FIXTURE";
const CONSOLE = "console-SYNTHETIC_FIXTURE";
const NOW = new Date("2026-11-29T08:00:00.000Z");

const app = (name: string, provider: GatewayProvider, target: GatewayApp["target"], over: Partial<GatewayApp> = {}): GatewayApp => ({
  name,
  owner: "o",
  namespace: "ns",
  provider,
  style: provider === "claude" ? "anthropic" : "openai",
  target,
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
  ...over,
});

const ids = (...names: string[]) => ({ data: names.map((id) => ({ id })) });

interface Fixture {
  deps: GatewayDeps;
  calls: Array<{ url: string; login: string; method: string }>;
  maxInflightPerLogin: number;
}

/** Synthetic providers: the answer depends on the URL and on whose login asks. Each login token is `tok-<identity>-SYNTHETIC_FIXTURE`. */
function fixture(): Fixture {
  const calls: Fixture["calls"] = [];
  const inflight = new Map<string, number>();
  const out: Fixture = { calls, maxInflightPerLogin: 0, deps: undefined as unknown as GatewayDeps };
  // Both zai styles read the one vendor list (the OpenAI-compatible base), so an app and its provider read the same URL with the same login.
  const answer = (url: string, who: string): Response => {
    if (who === "alpha") return Response.json(ids("model-a", "model-b"));
    if (who === "beta") return new Response(JSON.stringify({ error: { type: "api_error", message: "upstream is down" } }), { status: 500 });
    // grok: the list URL depends on the app style (an anthropic-style app asks `<base>/v1/models`, and the base ends in `/v1`).
    if (who === "gamma") return url.endsWith("/v1/v1/models") ? new Response(JSON.stringify({ error: { type: "permission_error", message: "forbidden for this route" } }), { status: 403 }) : Response.json(ids("grok-a", "grok-b"));
    if (who === "omega") return url.endsWith("/v1/v1/models") ? Response.json(ids("grok-a", "grok-b", "grok-extra")) : Response.json(ids("grok-a", "grok-b"));
    if (who === "delta") return Response.json(ids("glm-5.3", "glm-5-turbo"));
    if (who === "eps") return Response.json(ids("glm-5.3", "glm-4.7"));
    return new Response("{}", { status: 404 });
  };
  out.deps = {
    store: new MemoryGatewayStore(),
    poolMembers: async (p: GatewayProvider) => (p === "claude" ? ["alpha", "beta"] : p === "zai" ? ["delta", "eps"] : []),
    creds: {
      get: async (provider: string, identity: string) => {
        if (identity === "ghost") throw new GatewayCredentialError("login-dead", provider as GatewayProvider, identity);
        return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` };
      },
      refreshAfter401: async () => {
        throw new Error("not used");
      },
      // The zai login `eps` is signed out: a pool app leaves it out, while the provider-side union still reads it.
      loggedOut: async (provider: string, identity: string) => provider === "zai" && identity === "eps",
    },
    fetch: (async (url: string, init: RequestInit) => {
      const login = (new Headers(init.headers).get("authorization") ?? "").replace(/^Bearer tok-/, "").replace("-SYNTHETIC_FIXTURE", "");
      calls.push({ url, login, method: init.method ?? "GET" });
      const n = (inflight.get(login) ?? 0) + 1;
      inflight.set(login, n);
      out.maxInflightPerLogin = Math.max(out.maxInflightPerLogin, n);
      await new Promise((r) => setTimeout(r, 5));
      inflight.set(login, n - 1);
      return answer(url, login);
    }) as unknown as typeof fetch,
    now: () => NOW,
  } as unknown as GatewayDeps;
  return out;
}

const APPS: GatewayApp[] = [
  app("claude-alpha", "claude", { kind: "pin", identity: "alpha" }),
  app("claude-beta", "claude", { kind: "pin", identity: "beta" }),
  app("claude-pool", "claude", { kind: "pool" }),
  app("zai-delta-openai", "zai", { kind: "pin", identity: "delta" }),
  app("zai-delta-anthropic", "zai", { kind: "pin", identity: "delta" }, { style: "anthropic" }),
  app("zai-eps-anthropic", "zai", { kind: "pin", identity: "eps" }, { style: "anthropic" }),
  app("zai-eps-old", "zai", { kind: "pin", identity: "eps" }, { state: "revoked" }),
  app("zai-pool", "zai", { kind: "pool" }, { style: "anthropic" }),
];
const IDENTITIES = [
  { provider: "claude" as const, identity: "alpha" },
  { provider: "claude" as const, identity: "beta" },
  { provider: "zai" as const, identity: "delta" },
  { provider: "zai" as const, identity: "eps" },
];

const entryOf = (entries: ModelsCheckEntry[], id: string): ModelsCheckEntry => entries.find((e) => e.id === id)!;

describe("model list check", () => {
  test("one identity is OK: provider and app lists match and every stage passed", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    const alpha = entryOf(entries, "claude.alpha");
    expect(alpha.upstream).toMatchObject({ ok: true, models: ["model-a", "model-b"] });
    expect(alpha.upstream.stages.map((s) => [s.stage, s.ok])).toEqual([["credential", true], ["upstream", true], ["parse", true]]);
    expect(alpha.apps).toHaveLength(1);
    expect(alpha.apps[0]).toMatchObject({ app: "claude-alpha", verdict: "match", missing: [], extra: [] });
    expect(alpha.apps[0]!.list.stages.at(-1)).toMatchObject({ stage: "route", ok: true, status: 200, count: 2 });
    expect(alpha.mismatches).toBe(0);
    expect(alpha.fingerprint).toMatch(/^[0-9a-f]{12}$/);
  });

  test("an upstream error shows the failing stage, its status and class, never an empty list", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    const beta = entryOf(entries, "claude.beta");
    expect(beta.upstream.ok).toBe(false);
    expect(beta.upstream.models).toEqual([]);
    expect(beta.upstream.stages.find((s) => !s.ok)).toMatchObject({ stage: "upstream", status: 500, errorClass: "server_error" });
    expect(beta.upstream.stages.find((s) => !s.ok)!.detail).toContain("upstream is down");
    expect(beta.apps[0]).toMatchObject({ app: "claude-beta", verdict: "app_error" });
    expect(beta.apps[0]!.list.stages.at(-1)).toMatchObject({ stage: "route", ok: false, status: 500 });
    expect(beta.mismatches).toBe(1);
  });

  test("an Anthropic-style zai app reads the same vendor list as its provider and as an OpenAI-style app: match", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    const delta = entryOf(entries, "zai.delta");
    expect(delta.upstream).toMatchObject({ ok: true, models: ["glm-5.3", "glm-5-turbo"] });
    for (const name of ["zai-delta-openai", "zai-delta-anthropic"]) expect(delta.apps.find((a) => a.app === name)).toMatchObject({ verdict: "match", missing: [], extra: [] });
    // One vendor URL for both styles: the zai list is read once for the login.
    expect(f.calls.filter((c) => c.login === "delta").map((c) => c.url)).toEqual(["https://api.z.ai/api/coding/paas/v4/models"]);
    expect(delta.mismatches).toBe(0);
  });

  test("a diff lists the models missing from the app (a pool app leaves a signed-out member out)", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    const pool = entryOf(entries, "pool.zai");
    expect(pool.upstream).toMatchObject({ ok: true, models: ["glm-5.3", "glm-5-turbo", "glm-4.7"] });
    const a = pool.apps.find((x) => x.app === "zai-pool")!;
    expect(a.verdict).toBe("diff");
    expect(a.missing).toEqual(["glm-4.7"]);
    expect(a.extra).toEqual([]);
    expect(pool.mismatches).toBe(1);
    // A revoked app is listed and is not read or counted.
    const eps = entryOf(entries, "zai.eps");
    expect(eps.apps.find((x) => x.app === "zai-eps-old")).toMatchObject({ verdict: "revoked", state: "revoked" });
    expect(eps.mismatches).toBe(0);
  });

  test("grok: an app list that differs from the provider list shows its extra models, and an app list that fails shows an app error while the provider list is good", async () => {
    const f = fixture();
    const grokApps = [
      app("grok-gamma-openai", "grok", { kind: "pin", identity: "gamma" }),
      app("grok-gamma-anthropic", "grok", { kind: "pin", identity: "gamma" }, { style: "anthropic" }),
      app("grok-omega-anthropic", "grok", { kind: "pin", identity: "omega" }, { style: "anthropic" }),
    ];
    const { entries } = await runModelsCheck({ deps: f.deps, apps: grokApps, identities: [{ provider: "grok", identity: "gamma" }, { provider: "grok", identity: "omega" }] });
    const gamma = entryOf(entries, "grok.gamma");
    expect(gamma.upstream).toMatchObject({ ok: true, models: ["grok-a", "grok-b"] });
    expect(gamma.apps.find((a) => a.app === "grok-gamma-openai")).toMatchObject({ verdict: "match" });
    const failed = gamma.apps.find((a) => a.app === "grok-gamma-anthropic")!;
    expect(failed.verdict).toBe("app_error");
    expect(failed.list.models).toEqual([]);
    expect(failed.list.stages.find((s) => !s.ok)).toMatchObject({ status: 403, errorClass: "forbidden" });
    expect(gamma.mismatches).toBe(1);
    const omega = entryOf(entries, "grok.omega");
    const diff = omega.apps.find((a) => a.app === "grok-omega-anthropic")!;
    expect(diff.verdict).toBe("diff");
    expect(diff.extra).toEqual(["grok-extra"]);
    expect(diff.missing).toEqual([]);
    expect(omega.mismatches).toBe(1);
  });

  test("a pool shows the union stage; a failed member does not hide the others", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    const pool = entryOf(entries, "pool.claude");
    expect(pool).toMatchObject({ kind: "pool", name: "pool", members: ["alpha", "beta"] });
    expect(pool.upstream.models).toEqual(["model-a", "model-b"]);
    expect(pool.upstream.stages.find((s) => s.stage === "union")).toMatchObject({ ok: true, count: 2 });
    expect(pool.apps).toHaveLength(1);
    expect(pool.apps[0]).toMatchObject({ app: "claude-pool", verdict: "match" });
    expect(pool.apps[0]!.list.stages.find((s) => s.stage === "union")?.detail).toBe("1 of 2 members gave a list");
  });

  test("a missing login is the credential stage, not an empty list", async () => {
    const f = fixture();
    const { entries } = await runModelsCheck({ deps: f.deps, apps: [app("claude-ghost", "claude", { kind: "pin", identity: "ghost" })], identities: [{ provider: "claude", identity: "ghost" }] });
    const ghost = entryOf(entries, "claude.ghost");
    expect(ghost.upstream.stages).toEqual([{ stage: "credential", ok: false, detail: "no usable login (login-dead)", errorClass: "credential" }]);
    expect(f.calls).toHaveLength(0);
  });

  test("a timeout and a network failure are classed, with no transport text", async () => {
    const f = fixture();
    const slow: GatewayDeps = { ...f.deps, fetch: ((_url: string, init: RequestInit) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("secret transport text")))) ) as unknown as typeof fetch };
    const { entries } = await runModelsCheck({ deps: slow, apps: [], identities: [{ provider: "claude", identity: "alpha" }], readTimeoutMs: 20 });
    expect(entries[0]!.upstream.stages.at(-1)).toMatchObject({ stage: "upstream", ok: false, errorClass: "timeout" });
    expect(JSON.stringify(entries)).not.toContain("secret transport text");
  });

  test("it only reads: GET, one call per login and URL, one login at a time, and no secret in the report", async () => {
    const f = fixture();
    const report = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES });
    expect(f.calls.every((c) => c.method === "GET")).toBe(true);
    expect(new Set(f.calls.map((c) => `${c.login} ${c.url}`)).size).toBe(f.calls.length);
    expect(f.maxInflightPerLogin).toBe(1);
    const text = JSON.stringify(report);
    expect(text).not.toContain("SYNTHETIC_FIXTURE");
    expect(text).not.toContain("tok-");
    expect(text.toLowerCase()).not.toContain("bearer");
  });

  test("the filter keeps one provider or one entry", async () => {
    const f = fixture();
    const zai = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES, filter: { provider: "zai" } });
    expect(zai.entries.map((e) => e.id)).toEqual(["pool.zai", "zai.delta", "zai.eps"]);
    const one = await runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES, filter: { id: "pool.claude" } });
    expect(one.entries.map((e) => e.id)).toEqual(["pool.claude"]);
  });

  test("entry ids cover every GATEWAY_PROVIDERS entry and the cache runs a key once", async () => {
    for (const p of GATEWAY_PROVIDERS) {
      expect(isEntryId(`pool.${p}`)).toBe(true);
      expect(isEntryId(`${p}.alpha`)).toBe(true);
      expect(isEntryId(`${p}.a-b`)).toBe(true);
    }
    expect(["pool.subq", "pool.basalt", "pool.localllm", "subq.dynacom", "basalt.cluster", "localllm.cluster"].every(isEntryId)).toBe(true);
    expect(["alpha", "pool.nope", "claude.", "claude.A", "../x"].some(isEntryId)).toBe(false);
    let n = 0;
    let t = 0;
    const cached = createModelsCheckCache(1000, () => t);
    const run = async () => (n++, { generatedAt: "x", entries: [] });
    await Promise.all([cached("k", run), cached("k", run)]);
    expect(n).toBe(1);
    t = 2000;
    await cached("k", run);
    expect(n).toBe(2);
  });
});

const usageRow = (appName: string, tokens: number): UsageRow => ({
  ts: NOW.toISOString(), app: appName, provider: "claude", identity: "alpha", inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  status: "ok", httpStatus: 200, latencyMs: 1, streamed: false,
});

describe("what the real route answers before it lists models", () => {
  test("an app over its daily token cap shows a 429 route stage, not a match, and spends no side count", async () => {
    const f = fixture();
    await f.deps.store.appendUsage([usageRow("claude-alpha", 600), usageRow("claude-alpha", 500)]);
    const capped = app("claude-alpha", "claude", { kind: "pin", identity: "alpha" }, { dailyTokens: 1000 });
    const fine = app("claude-pool", "claude", { kind: "pool" }, { dailyTokens: 1_000_000 });
    let bumps = 0;
    const bump = f.deps.store.bumpSideCount.bind(f.deps.store);
    f.deps.store.bumpSideCount = async (...a) => (bumps++, bump(...a));
    const { entries } = await runModelsCheck({ deps: f.deps, apps: [capped, fine], identities: IDENTITIES.slice(0, 1) });
    const row = entryOf(entries, "claude.alpha").apps[0]!;
    expect(row.verdict).toBe("app_error");
    expect(row.list.ok).toBe(false);
    expect(row.list.stages).toEqual([expect.objectContaining({ stage: "route", ok: false, status: 429, errorClass: "rate_limited" })]);
    expect(row.list.stages[0]!.detail).toContain("daily token cap");
    expect(row.list.stages[0]!.detail).toContain("1100 of 1000");
    expect(entryOf(entries, "claude.alpha").mismatches).toBe(1);
    // The provider side of the same entry is still read, and the app under its cap is a match.
    expect(entryOf(entries, "claude.alpha").upstream.ok).toBe(true);
    expect(entryOf(entries, "pool.claude").apps[0]).toMatchObject({ verdict: "match" });
    expect(bumps).toBe(0);
  });

  test("the cap counts today only and stops at the cap, as the real route does", async () => {
    const f = fixture();
    await f.deps.store.appendUsage([{ ...usageRow("claude-alpha", 5000), ts: "2026-11-28T10:00:00.000Z" }, usageRow("claude-alpha", 999)]);
    const a = app("claude-alpha", "claude", { kind: "pin", identity: "alpha" }, { dailyTokens: 1000 });
    const under = (await runModelsCheck({ deps: f.deps, apps: [a], identities: IDENTITIES.slice(0, 1) })).entries[0]!.apps[0]!;
    expect(under.verdict).toBe("match");
    await f.deps.store.appendUsage([usageRow("claude-alpha", 1)]);
    const at = (await runModelsCheck({ deps: f.deps, apps: [a], identities: IDENTITIES.slice(0, 1) })).entries[0]!.apps[0]!;
    expect(at.list.stages[0]).toMatchObject({ stage: "route", status: 429 });
  });

  test("an unreadable usage ledger lets the check go on, like the real route", async () => {
    const f = fixture();
    f.deps.store.usageSince = async () => {
      throw new Error("store down");
    };
    const a = app("claude-alpha", "claude", { kind: "pin", identity: "alpha" }, { dailyTokens: 10 });
    const row = (await runModelsCheck({ deps: f.deps, apps: [a], identities: IDENTITIES.slice(0, 1) })).entries[0]!.apps[0]!;
    expect(row.verdict).toBe("match");
  });
});

describe("a run that runs out of time", () => {
  /** alpha answers at once; every other login never answers until its read is aborted. */
  const hang = (f: Fixture): GatewayDeps => ({
    ...f.deps,
    fetch: ((url: string, init: RequestInit) => {
      if ((new Headers(init.headers).get("authorization") ?? "").includes("tok-alpha-")) return Promise.resolve(Response.json(ids("model-a", "model-b")));
      return new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("secret transport text"))));
    }) as unknown as typeof fetch,
  });

  test("the deadline does not throw: finished reads stay and the others show a timeout stage", async () => {
    const f = fixture();
    const report = await runModelsCheck({ deps: hang(f), apps: APPS, identities: IDENTITIES, deadlineMs: 60, readTimeoutMs: 10_000 });
    const alpha = entryOf(report.entries, "claude.alpha");
    expect(alpha.upstream).toMatchObject({ ok: true, models: ["model-a", "model-b"] });
    expect(alpha.apps[0]).toMatchObject({ verdict: "match" });
    const beta = entryOf(report.entries, "claude.beta");
    expect(beta.upstream.ok).toBe(false);
    expect(beta.upstream.stages.at(-1)).toMatchObject({ stage: "upstream", ok: false, errorClass: "timeout" });
    expect(beta.upstream.stages.at(-1)!.detail).toContain("ran out of time");
    expect(beta.apps[0]).toMatchObject({ verdict: "app_error" });
    expect(beta.apps[0]!.list.stages.at(-1)).toMatchObject({ errorClass: "timeout" });
    expect(entryOf(report.entries, "zai.delta").upstream.stages.at(-1)).toMatchObject({ errorClass: "timeout" });
    expect(JSON.stringify(report)).not.toContain("secret transport text");
  });

  test("the drain of the gateway still stops the run with an abort", async () => {
    const f = fixture();
    const ctrl = new AbortController();
    const run = runModelsCheck({ deps: hang(f), apps: APPS, identities: IDENTITIES, signal: ctrl.signal, readTimeoutMs: 10_000 });
    setTimeout(() => ctrl.abort(), 30);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  test("GET /models-check answers 200 with the timeout stages, and 503 with an honest text only for a drain", async () => {
    const f = fixture();
    const a = createAdminApp({ store: new MemoryGatewayStore(), adminToken: ADMIN, now: () => NOW, modelsCheck: (filter) => runModelsCheck({ deps: hang(f), apps: APPS, identities: IDENTITIES, filter, deadlineMs: 60, readTimeoutMs: 10_000 }) });
    const res = await a.request("http://admin.test/models-check", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: ModelsCheckEntry[] };
    expect(entryOf(body.entries, "claude.beta").upstream.stages.at(-1)).toMatchObject({ errorClass: "timeout" });
    const drained = createAdminApp({ store: new MemoryGatewayStore(), adminToken: ADMIN, now: () => NOW, modelsCheck: async () => { throw new DOMException("aborted", "AbortError"); } });
    const stop = await drained.request("http://admin.test/models-check", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(stop.status).toBe(503);
    expect(((await stop.json()) as { error: string }).error).toContain("stopping");
  });
});

describe("the check cache", () => {
  const report = { generatedAt: "x", entries: [] };

  test("a run that hangs outside the provider reads fails at the limit, leaves the cache, and the next request starts a new run", async () => {
    const f = fixture();
    let hang = true;
    const get = f.deps.creds.get.bind(f.deps.creds);
    f.deps.creds.get = (...a) => (hang ? new Promise<never>(() => undefined) : get(...a));
    const cached = createModelsCheckCache(30_000, Date.now, 40);
    const run = () => runModelsCheck({ deps: f.deps, apps: [app("claude-alpha", "claude", { kind: "pin", identity: "alpha" })], identities: IDENTITIES.slice(0, 1) });
    const first = cached("k", run);
    const joined = cached("k", run);
    await expect(first).rejects.toThrow("did not finish");
    await expect(joined).rejects.toThrow("did not finish");
    hang = false;
    expect((await cached("k", run)).entries.length).toBeGreaterThan(0);
  });

  test("a second request while a run is still going shares it, even after the cache age has passed", async () => {
    let t = 0;
    let n = 0;
    let finish!: () => void;
    const cached = createModelsCheckCache(1000, () => t);
    const run = () => new Promise<typeof report>((resolve) => { n++; finish = () => resolve(report); });
    const first = cached("k", run);
    t = 5000;
    const second = cached("k", run);
    expect(n).toBe(1);
    t = 6000;
    finish();
    await Promise.all([first, second]);
    // The age counts from the end of the run (t = 6000), so the result is still fresh at 6500 and old at 7001.
    t = 6500;
    await cached("k", run);
    expect(n).toBe(1);
    t = 7001;
    const third = cached("k", run);
    expect(n).toBe(2);
    finish();
    await third;
  });

  test("a failed run leaves the cache, so the next request runs again", async () => {
    let t = 0;
    let n = 0;
    const cached = createModelsCheckCache(1000, () => t);
    await expect(cached("k", async () => { n++; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await cached("k", async () => (n++, report))).toBe(report);
    expect(n).toBe(2);
    expect(await cached("k", async () => (n++, report))).toBe(report);
    expect(n).toBe(2);
  });
});

describe("admin and console routes", () => {
  const admin = (withCheck: boolean) => {
    const f = fixture();
    const adminApp = createAdminApp({
      store: new MemoryGatewayStore(),
      adminToken: ADMIN,
      now: () => NOW,
      instances: { namespaces: ["ns"], log() {} },
      ...(withCheck ? { modelsCheck: (filter) => runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES, filter }) } : {}),
    });
    return adminApp;
  };
  const call = (a: ReturnType<typeof admin>, path: string, token: string | null = ADMIN) => a.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  test("GET /models-check needs the admin token, validates the query and is 404 when off", async () => {
    const a = admin(true);
    expect((await call(a, "/models-check", null)).status).toBe(401);
    expect((await call(a, "/models-check", instancesToken(ADMIN))).status).toBe(401);
    expect((await call(a, "/models-check?provider=nope")).status).toBe(400);
    expect((await call(a, "/models-check?id=../x")).status).toBe(400);
    expect((await call(admin(false), "/models-check")).status).toBe(404);
    const ok = await call(a, "/models-check?id=zai.eps");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(((await ok.json()) as { entries: Array<{ id: string }> }).entries.map((e) => e.id)).toEqual(["zai.eps"]);
  });

  test("a run that hangs past the run limit answers 504 with the honest text, and the console shows that text", async () => {
    const f = fixture();
    f.deps.creds.get = () => new Promise<never>(() => undefined);
    const cached = createModelsCheckCache(30_000, Date.now, 40);
    const a = createAdminApp({
      store: new MemoryGatewayStore(),
      adminToken: ADMIN,
      now: () => NOW,
      modelsCheck: (filter) => cached("k", () => runModelsCheck({ deps: f.deps, apps: APPS, identities: IDENTITIES, filter })),
    });
    const res = await call(a, "/models-check");
    expect(res.status).toBe(504);
    expect(((await res.json()) as { error: string }).error).toBe("the models check did not finish in 0 seconds");
    const consoleApp = createApp({
      port: 47129, startedAt: Date.now(), token: CONSOLE,
      gatewayModels: {
        adminConfig: async () => ({ url: "http://admin.test", token: ADMIN }),
        fetch: (async (url: string, init: RequestInit) => {
          const { pathname, search } = new URL(url);
          return a.request(`http://admin.test${pathname}${search}`, init);
        }) as typeof fetch,
      },
    });
    const shown = await consoleApp.request("/api/models", { headers: { Host: "localhost", authorization: `Bearer ${CONSOLE}` } });
    expect(shown.status).toBe(504);
    expect(JSON.stringify(await shown.json())).toContain("did not finish");
  });

  test("the console index counts mismatches and the detail returns one entry; no gateway admin means configured false", async () => {
    const a = admin(true);
    const consoleApp = createApp({
      port: 47129, startedAt: Date.now(), token: CONSOLE,
      gatewayModels: {
        adminConfig: async () => ({ url: "http://admin.test", token: ADMIN }),
        fetch: (async (url: string, init: RequestInit) => {
          const { pathname, search } = new URL(url);
          return a.request(`http://admin.test${pathname}${search}`, init);
        }) as typeof fetch,
      },
    });
    const headers = { Host: "localhost", authorization: `Bearer ${CONSOLE}` };
    const index = (await (await consoleApp.request("/api/models", { headers })).json()) as { configured: boolean; rows: Array<{ id: string; mismatches: number; upstreamOk: boolean; upstreamFailedStage?: string }> };
    expect(index.configured).toBe(true);
    expect(index.rows.map((r) => [r.id, r.mismatches])).toEqual([["pool.claude", 0], ["claude.alpha", 0], ["claude.beta", 1], ["pool.zai", 1], ["zai.delta", 0], ["zai.eps", 0]]);
    expect(index.rows.find((r) => r.id === "claude.beta")).toMatchObject({ upstreamOk: false, upstreamFailedStage: "upstream" });
    const detail = (await (await consoleApp.request("/api/models/zai.eps", { headers })).json()) as { entry: ModelsCheckEntry };
    expect(detail.entry.apps.map((x) => x.verdict)).toEqual(["match", "revoked"]);
    expect((await consoleApp.request("/api/models/bad id", { headers })).status).toBe(400);
    expect((await consoleApp.request("/api/models/zai.nobody", { headers })).status).toBe(404);
    expect((await consoleApp.request("/api/models", { headers: { Host: "localhost" } })).status).toBe(401);
    const none = createApp({ port: 47129, startedAt: Date.now(), token: CONSOLE, gatewayModels: { adminConfig: async () => undefined } });
    expect(await (await none.request("/api/models", { headers })).json()).toEqual({ configured: false, rows: [] });
  });
});

describe("codex rows of the model list check", () => {
  const codexDeps = (reply: (url: string) => Response, poolMembers: string[] = ["synth-one"]): { deps: GatewayDeps; urls: string[] } => {
    const urls: string[] = [];
    const deps = {
      store: new MemoryGatewayStore(),
      poolMembers: async (p: GatewayProvider) => (p === "codex" ? poolMembers : []),
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, accountId: "acct-SYNTHETIC_FIXTURE" }),
        refreshAfter401: async () => {
          throw new Error("not used");
        },
      },
      fetch: (async (url: string) => {
        urls.push(url);
        return reply(url);
      }) as unknown as typeof fetch,
      now: () => NOW,
    } as unknown as GatewayDeps;
    return { deps, urls };
  };
  const codexApp = app("t3-codex-synth-one", "codex", { kind: "pin", identity: "synth-one" });

  test("the codex list request carries client_version, as the real client sends it, in the provider read and in the app read", async () => {
    const { deps, urls } = codexDeps((url) => (url.includes("client_version=") ? Response.json({ models: [{ slug: "gpt-x", visibility: "list" }] }) : new Response(JSON.stringify({ detail: "client_version is required" }), { status: 400 })));
    const { entries } = await runModelsCheck({ deps, apps: [codexApp], identities: [{ provider: "codex", identity: "synth-one" }] });
    const cx = entryOf(entries, "codex.synth-one");
    expect(cx.upstream).toMatchObject({ ok: true, models: ["gpt-x"] });
    expect(cx.apps[0]).toMatchObject({ verdict: "match" });
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(new URL(u).searchParams.get("client_version")).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("codex listUrl defaults to 99.0.0, overrides caller client_version, and honours AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION", () => {
    const base = "https://chatgpt.com/backend-api/codex/models";
    expect(CODEX_LIST_CLIENT_VERSION).toBe("99.0.0");
    expect(codexListClientVersion({ AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION: "99.1.0" })).toBe("99.1.0");
    expect(codexListClientVersion({ AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION: "not-a-version" })).toBe("99.0.0");
    expect(codexListClientVersion({ CODEX_VERSION: "0.174.0" })).toBe("99.0.0");
    expect(codexListClientVersion({})).toBe("99.0.0");
    expect(listUrl("codex", base, "", {})).toBe(`${base}?client_version=99.0.0`);
    expect(listUrl("codex", base, "?client_version=0.174.0", {})).toBe(`${base}?client_version=99.0.0`);
    expect(listUrl("codex", base, "?client_version=0.174.0&limit=5", { AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION: "99.1.0" })).toBe(`${base}?client_version=99.1.0&limit=5`);
    expect(listUrl("claude", "https://api.anthropic.com/v1/models", "?limit=10", {})).toBe("https://api.anthropic.com/v1/models?limit=10");
  });

  test("a provider refusal keeps its status and a redacted cause: no token, link, e-mail address or id", async () => {
    const message = "denied for acct 123e4567-e89b-12d3-a456-426614174000 see https://example.invalid/x?s=1 mail a@example.invalid Bearer SYNTHETIC_FIXTURE_abcdef123456 token=SYNTHETIC_FIXTURE_abcdefghijkl";
    const { deps } = codexDeps(() => new Response(JSON.stringify({ error: { type: "forbidden", message } }), { status: 403 }));
    const { entries } = await runModelsCheck({ deps, apps: [codexApp], identities: [{ provider: "codex", identity: "synth-one" }] });
    const failed = entryOf(entries, "codex.synth-one").upstream.stages.find((s) => !s.ok)!;
    expect(failed).toMatchObject({ stage: "upstream", status: 403, errorClass: "forbidden" });
    expect(failed.detail).toContain("denied for acct <id>");
    for (const secret of ["123e4567", "example.invalid", "abcdef123456", "SYNTHETIC_FIXTURE_abcdefghijkl"]) expect(failed.detail).not.toContain(secret);
  });

  test("the console index carries the failed status and cause of a provider read", async () => {
    const { deps } = codexDeps(() => new Response(JSON.stringify({ detail: "client_version is required" }), { status: 400 }));
    const { indexRow } = await import("../../src/server/gateway-models.ts");
    const { entries } = await runModelsCheck({ deps, apps: [codexApp], identities: [{ provider: "codex", identity: "synth-one" }] });
    expect(indexRow(entryOf(entries, "codex.synth-one"))).toMatchObject({ upstreamOk: false, upstreamFailedStage: "upstream", upstreamFailedStatus: 400, upstreamFailedDetail: "client_version is required" });
  });

  test("a removed provider with an active pool app makes no pool or identity entry", async () => {
    const { deps } = codexDeps(() => new Response(JSON.stringify(ids("m-1")), { status: 200 }));
    const removed = app("synth-ali-pool", "ali" as GatewayProvider, { kind: "pool" });
    const removedPin = app("synth-ali-pin", "ali" as GatewayProvider, { kind: "pin", identity: "synth-one" });
    const { entries } = await runModelsCheck({
      deps,
      apps: [removed, removedPin, app("agents-codex", "codex", { kind: "pool" })],
      identities: [{ provider: "ali" as GatewayProvider, identity: "synth-one" }, { provider: "codex", identity: "synth-one" }],
    });
    expect(entries.map((e) => e.id)).toEqual(["pool.codex", "codex.synth-one"]);
    expect(entries.some((e) => e.provider === ("ali" as string))).toBe(false);
  });

  test("the console drops a removed provider that an older gateway still reports", async () => {
    const entry = (id: string, provider: string) => ({ id, provider, kind: "pool", name: "pool", members: [], upstream: { ok: true, models: [], stages: [] }, apps: [], mismatches: 0 });
    const consoleApp = createApp({
      port: 47129, startedAt: Date.now(), token: CONSOLE,
      gatewayModels: {
        adminConfig: async () => ({ url: "http://admin.test", token: ADMIN }),
        fetch: (async () => new Response(JSON.stringify({ generatedAt: NOW.toISOString(), entries: [entry("pool.ali", "ali"), entry("pool.codex", "codex")] }), { status: 200 })) as unknown as typeof fetch,
      },
    });
    const headers = { Host: "localhost", authorization: `Bearer ${CONSOLE}` };
    const index = (await (await consoleApp.request("/api/models", { headers })).json()) as { rows: Array<{ id: string }> };
    expect(index.rows.map((r) => r.id)).toEqual(["pool.codex"]);
  });

  test("a pool with no member says so instead of 'no member answered'", async () => {
    const { deps } = codexDeps(() => new Response("{}", { status: 500 }), []);
    const pool = app("agents-codex", "codex", { kind: "pool" });
    const { entries } = await runModelsCheck({ deps, apps: [pool], identities: [] });
    const union = entryOf(entries, "pool.codex").upstream.stages.find((s) => s.stage === "union")!;
    expect(union).toMatchObject({ ok: false });
    expect(union.detail).toContain("no active member");
  });

  test("gemini: banned models advertised by upstream and filtered out by the gateway do not cause a false mismatch", async () => {
    const geminiPayload = {
      models: {
        "gemini-4-neon": { displayName: "Gemini 4 Neon" },
        "gemini-helium": { displayName: "Gemini Helium" },
        "gemini-4-hydrogen": { displayName: "Gemini 4 Hydrogen" },
        "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen High" },
        "gemini-flash-worker-agy": { displayName: "Gemini Flash Worker" },
      },
    };
    const deps = {
      store: new MemoryGatewayStore(),
      poolMembers: async (p: GatewayProvider) => (p === "gemini" ? ["gem-one"] : []),
      creds: {
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
          projectId: "proj-SYNTHETIC_FIXTURE",
          geminiRoute: "antigravity" as const,
        }),
        refreshAfter401: async () => {
          throw new Error("not used");
        },
        geminiRouteOf: async () => "antigravity" as const,
      },
      fetch: (async () => Response.json(geminiPayload)) as unknown as typeof fetch,
      now: () => NOW,
    } as unknown as GatewayDeps;

    const gemPool = app("agents-gemini", "gemini", { kind: "pool", route: "antigravity" }, { style: "gemini" });
    const gemPin = app("t3-gemini-gem-one", "gemini", { kind: "pin", identity: "gem-one" }, { style: "gemini" });
    const { entries } = await runModelsCheck({
      deps,
      apps: [gemPool, gemPin],
      identities: [{ provider: "gemini", identity: "gem-one" }],
    });

    for (const id of ["pool.gemini", "gemini.gem-one"]) {
      const entry = entryOf(entries, id);
      expect(entry.mismatches).toBe(0);
      expect(entry.apps).toHaveLength(1);
      expect(entry.apps[0]).toMatchObject({
        verdict: "match",
        missing: [],
        extra: [],
        banned: ["gemini-4-hydrogen", "gemini-4-hydrogen-high", "gemini-flash-worker-agy"],
      });
      expect(entry.apps[0]!.list.models).toEqual(["gemini-4-neon", "gemini-helium"]);
    }
  });
});
