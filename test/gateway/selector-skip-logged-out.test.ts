import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import {
  writeGeminiBlocked,
  writeGeminiGrant,
  writeGeminiRevoked,
  type GeminiGrant,
} from "../../src/identities/gemini-grant.ts";
import { GeminiLoginError } from "../../src/identities/gemini-oauth.ts";
import { createAlerter } from "../../src/gateway/alerts.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CredentialCache, GatewayCredentialError, NO_GRANT_DEAD_TTL_MS } from "../../src/gateway/credentials.ts";
import { MODELS_DEV_CATALOG_URL } from "../../src/gateway/gemini-interactions.ts";
import { HoardKvClient } from "../../src/gateway/kv-cache.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics, PrometheusMetrics } from "../../src/gateway/metrics.ts";
import {
  CODEX_MODELS_STALE_MS,
  MODELS_AGE_HEADER,
  MODELS_CACHE_HEADER,
  MODELS_STALE_REASON_HEADER,
  MODELS_UPDATED_AT_HEADER,
} from "../../src/gateway/models-cache.ts";
import { recoverOnSuccess, watchCredentialReads } from "../../src/gateway/serve.ts";
import { eligibleMembers, partitionMembers, pickIdentity } from "../../src/gateway/select.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

const SCRATCH = join(import.meta.dir, ".tmp");
const BASE_NOW_MS = Date.parse("2027-01-02T07:00:00.000Z");

const live = (u: number, nowMs = BASE_NOW_MS): PoolUsage => ({
  status: "live",
  maxUtilization: u,
  capturedAt: new Date(nowMs).toISOString(),
});

const syntheticDpop = {
  kty: "EC" as const,
  crv: "P-256" as const,
  x: "SYNTHETIC_FIXTURE_X",
  y: "SYNTHETIC_FIXTURE_Y",
  d: "SYNTHETIC_FIXTURE_D",
};

const ultraGrant = (name: string, over: Partial<GeminiGrant> = {}): GeminiGrant => ({
  accessToken: `SYNTHETIC_FIXTURE-ultra-access-${name}`,
  refreshToken: `SYNTHETIC_FIXTURE-ultra-refresh-${name}`,
  expiresAt: BASE_NOW_MS + 3_600_000,
  route: "google-ai-plan",
  dpopKey: syntheticDpop,
  mintedAt: BASE_NOW_MS - 60_000,
  ...over,
});

const claudePoolApp: GatewayApp = {
  name: "agents-claude",
  owner: "o",
  namespace: "agents",
  consumer: "agents",
  provider: "claude",
  style: "anthropic",
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
};

const ultraPoolApp: GatewayApp = {
  name: "agents-gemini-opencode",
  owner: "o",
  namespace: "agents",
  consumer: "agents",
  provider: "gemini",
  style: "gemini",
  target: { kind: "pool", route: "google-ai-plan" },
  state: "active",
  createdAt: "2026-12-01T00:00:00.000Z",
};

describe("selector skips logged-out / blocked / unusable members with real CredentialCache", () => {
  let work = "";

  beforeEach(async () => {
    await mkdir(SCRATCH, { recursive: true });
    work = await mkdtemp(join(SCRATCH, "gw-skip-logged-out-"));
  });

  afterEach(async () => {
    await rm(work, { recursive: true, force: true });
  });

  test("pickIdentity and eligibleMembers preserve CredentialCache `this` binding and skip dead Claude logins", async () => {
    const deadDir = join(work, "claude", "dead-1");
    const healthyDir = join(work, "claude", "healthy-1");
    await mkdir(deadDir, { recursive: true });
    await mkdir(healthyDir, { recursive: true });
    // healthy-1 has a live OAuth grant; dead-1 has no credentials file at all.
    await writeFile(
      join(healthyDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "SYNTHETIC_FIXTURE-claude-access-healthy",
          refreshToken: "SYNTHETIC_FIXTURE-claude-refresh-healthy",
          expiresAt: BASE_NOW_MS + 3_600_000,
        },
      }),
    );

    const cache = new CredentialCache({
      now: () => BASE_NOW_MS,
      resolveConfigDir: async (_provider, id) => join(work, "claude", id),
    });

    const deps = {
      poolMembers: async () => ["dead-1", "healthy-1"],
      usageFor: async (_p: string, id: string) => (id === "dead-1" ? live(1) : live(60)),
      creds: cache,
    };

    expect(await partitionMembers(claudePoolApp, deps)).toEqual({
      configured: ["dead-1", "healthy-1"],
      eligible: ["healthy-1"],
      skipped: ["dead-1"],
    });
    expect(await eligibleMembers(claudePoolApp, deps)).toEqual(["healthy-1"]);
    // dead-1 has lower utilisation (1% vs 60%), yet must be skipped in favour of healthy-1.
    expect(await pickIdentity(claudePoolApp, deps)).toEqual({ identity: "healthy-1" });
  });

  test("pickIdentity skips unrefreshable expired OAuth logins but keeps refreshable expired logins", async () => {
    const expiredNoRefresh = join(work, "claude", "expired-no-refresh");
    const expiredWithRefresh = join(work, "claude", "expired-with-refresh");
    await mkdir(expiredNoRefresh, { recursive: true });
    await mkdir(expiredWithRefresh, { recursive: true });
    await writeFile(
      join(expiredNoRefresh, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "SYNTHETIC_FIXTURE-claude-expired-only",
          expiresAt: BASE_NOW_MS - 60_000,
        },
      }),
    );
    await writeFile(
      join(expiredWithRefresh, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "SYNTHETIC_FIXTURE-claude-expired-refreshable",
          refreshToken: "SYNTHETIC_FIXTURE-claude-refresh-live",
          expiresAt: BASE_NOW_MS - 60_000,
        },
      }),
    );

    const cache = new CredentialCache({
      now: () => BASE_NOW_MS,
      resolveConfigDir: async (_provider, id) => join(work, "claude", id),
    });

    expect(await cache.loggedOut("claude", "expired-no-refresh")).toBe(true);
    expect(await cache.loggedOut("claude", "expired-with-refresh")).toBe(false);

    const deps = {
      poolMembers: async () => ["expired-no-refresh", "expired-with-refresh"],
      usageFor: async (_p: string, id: string) => (id === "expired-no-refresh" ? live(1) : live(50)),
      creds: cache,
    };
    expect(await pickIdentity(claudePoolApp, deps)).toEqual({ identity: "expired-with-refresh" });
  });

  test("pickIdentity skips revoked and blocked Gemini Ultra logins on a real CredentialCache and returns login-dead when none remain", async () => {
    await writeGeminiGrant("ultra-revoked", ultraGrant("revoked"), work);
    await writeGeminiRevoked("ultra-revoked", ultraGrant("revoked").refreshToken, "invalid_grant", () => new Date(BASE_NOW_MS), work);
    await writeGeminiGrant("ultra-blocked", ultraGrant("blocked"), work);
    await writeGeminiBlocked("ultra-blocked", new GeminiLoginError("tos_violation", "suspended", 403), () => new Date(BASE_NOW_MS), work);
    await writeGeminiGrant("ultra-live", ultraGrant("live"), work);

    const cache = new CredentialCache({
      now: () => BASE_NOW_MS,
      resolveConfigDir: async (_provider, id) => join(work, "gemini", id),
    });

    const mixedDeps = {
      poolMembers: async () => ["ultra-revoked", "ultra-blocked", "ultra-live"],
      usageFor: async () => undefined,
      creds: cache,
    };
    expect(await eligibleMembers(ultraPoolApp, mixedDeps)).toEqual(["ultra-live"]);
    expect(await pickIdentity(ultraPoolApp, mixedDeps)).toEqual({ identity: "ultra-live" });

    const allDeadDeps = {
      poolMembers: async () => ["ultra-revoked", "ultra-blocked"],
      usageFor: async () => undefined,
      creds: cache,
    };
    expect(await eligibleMembers(ultraPoolApp, allDeadDeps)).toEqual([]);
    expect(await pickIdentity(ultraPoolApp, allDeadDeps)).toEqual({ reject: "login-dead" });
  });

  test("watchCredentialReads marks unmanaged logins as loggedOut so the selector skips them", async () => {
    const cache = new CredentialCache({
      now: () => BASE_NOW_MS,
      resolveConfigDir: async (_provider, id) => join(work, "claude", id),
    });
    for (const id of ["unmanaged", "managed"]) {
      const dir = join(work, "claude", id);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: `SYNTHETIC_FIXTURE-claude-${id}`,
            refreshToken: `SYNTHETIC_FIXTURE-refresh-${id}`,
            expiresAt: BASE_NOW_MS + 3_600_000,
          },
        }),
      );
    }
    const wrapped = watchCredentialReads(
      cache,
      { recover() {}, fire() {} } as never,
      new Map(),
      async (_provider, id) => id === "unmanaged",
    );
    expect(await wrapped.loggedOut?.("claude", "unmanaged")).toBe(true);
    expect(await wrapped.loggedOut?.("claude", "managed")).toBe(false);
    expect(
      await pickIdentity(claudePoolApp, {
        poolMembers: async () => ["unmanaged", "managed"],
        usageFor: async (_p, id) => (id === "unmanaged" ? live(1) : live(50)),
        creds: wrapped,
      }),
    ).toEqual({ identity: "managed" });
  });

  test("no-grant dead diagnosis expires after bounded TTL without requiring a file change", async () => {
    let clock = BASE_NOW_MS;
    const idDir = join(work, "claude", "ttl-id");
    await mkdir(idDir, { recursive: true });
    await writeFile(
      join(idDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "SYNTHETIC_FIXTURE-claude-access-ttl",
          refreshToken: "SYNTHETIC_FIXTURE-claude-refresh-ttl",
          expiresAt: BASE_NOW_MS + 3_600_000,
        },
      }),
    );

    let refreshCalls = 0;
    const cache = new CredentialCache({
      now: () => clock,
      resolveConfigDir: async (_provider, id) => join(work, "claude", id),
      refresh: (async () => {
        refreshCalls += 1;
        return { tool: "claude", identity: "ttl-id", outcome: "no-grant", written: [], writeFailures: [], detail: "missing" };
      }) as never,
    });

    await expect(cache.refreshAfter401("claude", "ttl-id", "SYNTHETIC_FIXTURE-claude-access-ttl")).rejects.toMatchObject({
      code: "login-dead",
    });
    expect(refreshCalls).toBe(1);
    expect(await cache.loggedOut("claude", "ttl-id")).toBe(true);
    // Still within the bounded TTL: refresh is skipped.
    clock += NO_GRANT_DEAD_TTL_MS - 1_000;
    expect(await cache.loggedOut("claude", "ttl-id")).toBe(true);
    await expect(cache.refreshAfter401("claude", "ttl-id", "SYNTHETIC_FIXTURE-claude-access-ttl")).rejects.toMatchObject({
      code: "login-dead",
    });
    expect(refreshCalls).toBe(1);

    // Once the bounded TTL expires (even with the same file mtime), the identity is no longer locked out.
    clock += 2_000;
    expect(await cache.loggedOut("claude", "ttl-id")).toBe(false);
    await expect(cache.refreshAfter401("claude", "ttl-id", "SYNTHETIC_FIXTURE-claude-access-ttl")).rejects.toMatchObject({
      code: "login-dead",
    });
    expect(refreshCalls).toBe(2);
  });

  test("concurrent Gemini sign-in landing during a failed refresh is never marked dead by rememberDead", async () => {
    const oldGrant: GeminiGrant = {
      accessToken: "SYNTHETIC_FIXTURE-agy-access-old",
      refreshToken: "SYNTHETIC_FIXTURE-agy-refresh-old",
      expiresAt: BASE_NOW_MS - 1_000,
      route: "antigravity",
      projectId: "proj-agy-race",
      mintedAt: BASE_NOW_MS - 120_000,
    };
    const newGrant: GeminiGrant = {
      accessToken: "SYNTHETIC_FIXTURE-agy-access-new",
      refreshToken: "SYNTHETIC_FIXTURE-agy-refresh-new",
      expiresAt: BASE_NOW_MS + 3_600_000,
      route: "antigravity",
      projectId: "proj-agy-race",
      mintedAt: BASE_NOW_MS + 1_000,
    };
    await writeGeminiGrant("agy-race", oldGrant, work);

    const cache = new CredentialCache({
      now: () => BASE_NOW_MS,
      resolveConfigDir: async (_provider, id) => join(work, "gemini", id),
      gemini: {
        client: { clientId: "SYNTHETIC_FIXTURE-client", clientSecret: "SYNTHETIC_FIXTURE-secret" },
        fetchImpl: (async () => {
          // Simulate a user completing a fresh sign-in while the old refresh request is in flight.
          await writeGeminiGrant("agy-race", newGrant, work);
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      },
    });

    await expect(cache.get("gemini", "agy-race")).rejects.toMatchObject({ code: "login-dead" });
    // The concurrent new sign-in must NOT be marked logged out, and subsequent get() must return the new token.
    expect(await cache.loggedOut("gemini", "agy-race")).toBe(false);
    const cred = await cache.get("gemini", "agy-race");
    expect(cred.accessToken).toBe("SYNTHETIC_FIXTURE-agy-access-new");
  });
});

describe("models_list skips logged-out members, preserves last-known catalogue with age, and keeps list/generation health separate", () => {
  let clock: number;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let logs: Array<Record<string, unknown>>;
  let credGets: Array<{ provider: string; identity: string }>;
  let upstreamCalls: Array<{ url: string; method: string; auth: string | null }>;
  let deadMembers: Set<string>;
  let transientCredFail: Set<string>;
  let poolByProvider: Record<string, string[]>;
  let geminiRoutes: Record<string, "antigravity" | "google-ai-plan">;
  let upstreamHandler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
  let deps: GatewayDeps;
  const tokens: Record<string, string> = {};

  const addApp = async (app: GatewayApp): Promise<string> => {
    await store.putApp(app);
    const issued = generateToken();
    await store.addToken({
      app: app.name,
      prefix: issued.prefix,
      hash: issued.hash,
      createdAt: new Date(clock).toISOString(),
    });
    tokens[app.name] = issued.token;
    return issued.token;
  };

  const modelsDevOk = (...ids: string[]) =>
    Response.json({
      google: {
        models: Object.fromEntries(
          ids.map((id) => [
            id,
            {
              name: id,
              tool_call: true,
              modalities: { input: ["text"], output: ["text"] },
            },
          ]),
        ),
      },
    });

  const claudeListOk = (...ids: string[]) =>
    Response.json({
      data: ids.map((id) => ({ id, type: "model" })),
      has_more: false,
      first_id: ids[0] ?? null,
      last_id: ids.at(-1) ?? null,
    });

  beforeEach(() => {
    clock = BASE_NOW_MS;
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    logs = [];
    credGets = [];
    upstreamCalls = [];
    deadMembers = new Set();
    transientCredFail = new Set();
    poolByProvider = {
      gemini: ["ultra-1", "ultra-2", "ultra-3", "agy-1"],
      claude: ["cl-dead-1", "cl-dead-2", "cl-dead-3", "cl-dead-4", "cl-live-1"],
    };
    geminiRoutes = {
      "ultra-1": "google-ai-plan",
      "ultra-2": "google-ai-plan",
      "ultra-3": "google-ai-plan",
      "agy-1": "antigravity",
    };
    upstreamHandler = (url) => {
      if (url === MODELS_DEV_CATALOG_URL) return modelsDevOk("gemini-4-neon");
      if (url.includes("/v1/models")) return claudeListOk("claude-opus-5-6");
      return Response.json({ id: "msg_1", type: "message", content: [{ type: "text", text: "ok" }] });
    };
    deps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (provider: GatewayProvider, identity: string) => {
          credGets.push({ provider, identity });
          if (deadMembers.has(identity)) throw new GatewayCredentialError("login-dead", provider, identity);
          if (transientCredFail.has(identity)) throw new GatewayCredentialError("refresh-failed", provider, identity);
          return {
            identity,
            accessToken: `SYNTHETIC_FIXTURE-tok-${identity}`,
            ...(provider === "gemini"
              ? {
                  geminiRoute: geminiRoutes[identity] ?? "antigravity",
                  ...(geminiRoutes[identity] === "google-ai-plan" ? {} : { projectId: `proj-${identity}` }),
                }
              : {}),
          };
        },
        refreshAfter401: async () => {
          throw new Error("not used");
        },
        loggedOut: async (_provider: GatewayProvider, identity: string) => deadMembers.has(identity),
        geminiRouteOf: async (identity: string) => geminiRoutes[identity] ?? "antigravity",
      },
      usageFor: async () => live(10, clock),
      poolMembers: async (provider: GatewayProvider) => poolByProvider[provider] ?? [],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        upstreamCalls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
        return upstreamHandler(url, init);
      }) as typeof fetch,
      now: () => new Date(clock),
      metrics: noopMetrics,
      log: (line) => {
        try {
          logs.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Ignore non-JSON log lines.
        }
      },
    };
  });

  afterEach(async () => {
    await ledger.close();
  });

  test("mixed dead/healthy Gemini Ultra pool skips dead logins on models_list and logs candidate trace without credentials", async () => {
    deadMembers = new Set(["ultra-1", "ultra-2"]);
    const token = await addApp(ultraPoolApp);
    const gw = createGatewayApp(deps);
    const res = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get(MODELS_CACHE_HEADER)).toBe("fresh");
    expect(res.headers.get(MODELS_UPDATED_AT_HEADER)).toBe(new Date(clock).toISOString());
    const body = (await res.json()) as { models: Array<{ name: string }> };
    expect(body.models.map((m) => m.name)).toEqual(["models/gemini-4-neon"]);
    // Dead members are never passed to creds.get.
    expect(credGets).toEqual([{ provider: "gemini", identity: "ultra-3" }]);
    expect(upstreamCalls).toEqual([{ url: MODELS_DEV_CATALOG_URL, method: "GET", auth: null }]);
    const trace = logs.find((l) => l.event === "models_list_outcome");
    expect(trace).toMatchObject({
      event: "models_list_outcome",
      app: "agents-gemini-opencode",
      provider: "gemini",
      outcome: "ok",
      configured: 3,
      eligible: 1,
      skipped: 2,
    });
    expect(JSON.stringify(trace)).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("all-dead Gemini Ultra pool (cold) never loops over logged-out members and returns honest 401 no_eligible_login", async () => {
    deadMembers = new Set(["ultra-1", "ultra-2", "ultra-3"]);
    const token = await addApp(ultraPoolApp);
    const gw = createGatewayApp(deps);
    const res = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-ais-gateway-error")).toBe("no_eligible_login");
    // Critical ASTRA-02 check: 0 credential gets and 0 upstream calls (no fan-out across the 3 dead logins).
    expect(credGets).toEqual([]);
    expect(upstreamCalls).toEqual([]);
    const reqLog = logs.find((l) => l.event === "request");
    expect(reqLog).toMatchObject({
      app: "agents-gemini-opencode",
      status: "credential_error",
      http: 401,
      reason: "no_eligible_login",
    });
    const trace = logs.find((l) => l.event === "models_list_outcome");
    expect(trace).toMatchObject({
      outcome: "no_eligible_login",
      configured: 3,
      eligible: 0,
      skipped: 3,
      candidates: [
        { candidate: "ultra-1", stage: "selector", outcome: "logged_out" },
        { candidate: "ultra-2", stage: "selector", outcome: "logged_out" },
        { candidate: "ultra-3", stage: "selector", outcome: "logged_out" },
      ],
    });
  });

  test("mixed dead/healthy Claude pool skips all 4 dead Claude members on models_list and single-model lookup", async () => {
    deadMembers = new Set(["cl-dead-1", "cl-dead-2", "cl-dead-3", "cl-dead-4"]);
    const token = await addApp(claudePoolApp);
    const gw = createGatewayApp(deps);

    const listRes = await gw.request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    expect(credGets).toEqual([{ provider: "claude", identity: "cl-live-1" }]);
    expect(upstreamCalls.map((c) => c.auth)).toEqual(["Bearer SYNTHETIC_FIXTURE-tok-cl-live-1"]);

    credGets = [];
    upstreamCalls = [];
    upstreamHandler = () => Response.json({ id: "claude-opus-5-6", type: "model" });
    const singleRes = await gw.request("http://gw.test/agents-claude/v1/models/claude-opus-5-6", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(singleRes.status).toBe(200);
    expect(credGets).toEqual([{ provider: "claude", identity: "cl-live-1" }]);
  });

  test("all-dead pool preserves last-known catalogue with explicit age, then returns honest 401 no_eligible_login after stale TTL", async () => {
    deadMembers = new Set(["ultra-1", "ultra-2"]);
    const token = await addApp(ultraPoolApp);
    const gw = createGatewayApp(deps);
    const initialAt = clock;

    const freshRes = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(freshRes.status).toBe(200);
    expect(freshRes.headers.get(MODELS_CACHE_HEADER)).toBe("fresh");

    // Now the last Ultra member also logs out and 125 seconds pass.
    deadMembers.add("ultra-3");
    credGets = [];
    upstreamCalls = [];
    logs = [];
    clock += 125_000;

    const staleRes = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get(MODELS_CACHE_HEADER)).toBe("stale");
    expect(staleRes.headers.get(MODELS_STALE_REASON_HEADER)).toBe("no_eligible_login");
    expect(staleRes.headers.get(MODELS_AGE_HEADER)).toBe("125");
    expect(staleRes.headers.get("age")).toBe("125");
    expect(staleRes.headers.get(MODELS_UPDATED_AT_HEADER)).toBe(new Date(initialAt).toISOString());
    const staleBody = (await staleRes.json()) as { models: Array<{ name: string }> };
    expect(staleBody.models.map((m) => m.name)).toEqual(["models/gemini-4-neon"]);
    expect(credGets).toEqual([]);
    expect(upstreamCalls).toEqual([]);
    expect(logs.find((l) => l.event === "models_list_outcome")).toMatchObject({
      outcome: "stale_no_eligible_login",
      ageSeconds: 125,
      skipped: 3,
      eligible: 0,
    });

    // Generation health stays completely separate: a generation call on the same dead pool still fails honestly with 401 credential_error.
    const genRes = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "opencode/2.6.7",
      },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(genRes.status).toBe(401);
    expect(genRes.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");

    // Once the stale window expires, models_list returns honest 401 no_eligible_login instead of serving expired data.
    clock += CODEX_MODELS_STALE_MS + 1_000;
    const expiredRes = await gw.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("x-ais-gateway-error")).toBe("no_eligible_login");
  });

  test("distinguishes no_eligible_login (401), transient credential_unavailable (502), and upstream_error (5xx)", async () => {
    const token = await addApp(claudePoolApp);
    const gw = createGatewayApp(deps);

    // 1. All members logged out -> 401 no_eligible_login (credential_error)
    deadMembers = new Set(["cl-dead-1", "cl-dead-2", "cl-dead-3", "cl-dead-4", "cl-live-1"]);
    const noLogin = await gw.request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(noLogin.status).toBe(401);
    expect(noLogin.headers.get("x-ais-gateway-error")).toBe("no_eligible_login");
    expect(logs.filter((l) => l.event === "request").at(-1)).toMatchObject({ status: "credential_error", reason: "no_eligible_login" });

    // 2. One eligible member has a transient refresh failure -> 502 credential_unavailable (credential_error)
    deadMembers = new Set(["cl-dead-1", "cl-dead-2", "cl-dead-3", "cl-dead-4"]);
    transientCredFail = new Set(["cl-live-1"]);
    const transient = await gw.request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(transient.status).toBe(502);
    expect(transient.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");
    expect(logs.filter((l) => l.event === "request").at(-1)).toMatchObject({ status: "credential_error", reason: "credential_unavailable" });

    // 3. Eligible member succeeds auth, upstream returns 503 -> upstream 503 passthrough (upstream_error)
    transientCredFail.clear();
    upstreamHandler = () => new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "backend overloaded" } }), { status: 503, headers: { "content-type": "application/json" } });
    const upstreamFail = await gw.request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(upstreamFail.status).toBe(503);
    expect(upstreamFail.headers.get("x-ais-gateway-error")).toBeNull();
    expect(upstreamFail.headers.get("x-ais-gateway-upstream")).toBe("claude");
    expect(logs.filter((l) => l.event === "request").at(-1)).toMatchObject({ status: "upstream_error", http: 503 });
  });

  test("list failure on a healthy pool never degrades or blocks generation calls", async () => {
    deadMembers = new Set(["cl-dead-1", "cl-dead-2", "cl-dead-3", "cl-dead-4"]);
    const token = await addApp(claudePoolApp);
    const gw = createGatewayApp(deps);

    upstreamHandler = (url) => {
      if (url.includes("/v1/models")) {
        return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "list endpoint down" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({
        id: "msg_ok",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content: [{ type: "text", text: "generation healthy" }],
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    };

    const listRes = await gw.request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(503);

    const genRes = await gw.request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "user-agent": "claude-cli/2.1.358 (external, cli)",
      },
      body: JSON.stringify({ model: "claude-opus-5-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(genRes.status).toBe(200);
    expect(await genRes.json()).toMatchObject({ id: "msg_ok" });
  });

  test("stale 200 preserved catalogue on a dead pinned login never clears an open refresh-failed alert", async () => {
    const pinnedApp: GatewayApp = {
      name: "pinned-claude",
      owner: "o",
      namespace: "agents",
      consumer: "agents",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pin", identity: "pin-dead-1" },
      state: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const seen: Array<{ kind: string; key: string }> = [];
    const alerter = createAlerter((a) => void seen.push({ kind: a.kind, key: a.key }));
    const metrics = recoverOnSuccess(new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 }), alerter);
    deps = { ...deps, metrics };
    const token = await addApp(pinnedApp);
    const gw = createGatewayApp(deps);

    // 1. Prime the preserved catalogue while the pinned login is healthy.
    const fresh = await gw.request("http://gw.test/pinned-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get(MODELS_CACHE_HEADER)).toBe("fresh");

    // 2. The pinned login dies and raises a refresh-failed alert.
    deadMembers.add("pin-dead-1");
    alerter.raise("refresh-failed", "claude/pin-dead-1", "refresh revoked");
    expect(seen).toEqual([{ kind: "refresh-failed", key: "claude/pin-dead-1" }]);

    // 3. Serving the preserved stale 200 catalogue must NOT clear the open refresh-failed alert.
    clock += 90_000;
    const stale = await gw.request("http://gw.test/pinned-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(stale.status).toBe(200);
    expect(stale.headers.get(MODELS_CACHE_HEADER)).toBe("stale");
    expect(stale.headers.get(MODELS_STALE_REASON_HEADER)).toBe("no_eligible_login");

    // Raising the same alert again is suppressed because the alert is STILL open.
    alerter.raise("refresh-failed", "claude/pin-dead-1", "still dead");
    expect(seen).toEqual([{ kind: "refresh-failed", key: "claude/pin-dead-1" }]);

    // 4. Once the login actually recovers and a live upstream 200 succeeds, the alert clears so a future failure notifies again.
    deadMembers.delete("pin-dead-1");
    const recovered = await gw.request("http://gw.test/pinned-claude/v1/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "user-agent": "claude-cli/2.1.358 (external, cli)",
      },
      body: JSON.stringify({ model: "claude-opus-5-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(recovered.status).toBe(200);
    await recovered.text();
    alerter.raise("refresh-failed", "claude/pin-dead-1", "new failure");
    expect(seen).toEqual([
      { kind: "refresh-failed", key: "claude/pin-dead-1" },
      { kind: "refresh-failed", key: "claude/pin-dead-1" },
    ]);
  });

  test("banned models in a preserved stale catalogue (e.g. L2 KV written before ban) are stripped on serve", async () => {
    const kvEntries = new Map<string, string>();
    const kvFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const key = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
      if (init?.method === "PUT") {
        kvEntries.set(key, String(init.body));
        return new Response("{}", { status: 200 });
      }
      const value = kvEntries.get(key);
      return value === undefined ? new Response("", { status: 404 }) : new Response(value, { status: 200 });
    }) as typeof fetch;
    const kv = new HoardKvClient({ baseUrl: "http://kv.test", fetch: kvFetch, log: () => {} });

    // Prime L2 KV via a healthy replica, then inject a banned model into the stored L2 catalogue to simulate
    // a catalogue cached before that model was added to BANNED_GATEWAY_MODELS.
    deps = { ...deps, kvCache: kv };
    const token = await addApp(ultraPoolApp);
    const gwPrime = createGatewayApp(deps);
    upstreamHandler = (url) => {
      if (url === MODELS_DEV_CATALOG_URL) return modelsDevOk("gemini-4-neon", "gemini-4-hydrogen", "gemini-flash-worker-agy");
      return Response.json({});
    };
    const fresh = await gwPrime.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fresh.status).toBe(200);
    const freshBody = (await fresh.json()) as { models: Array<{ name: string }> };
    // Filtered before storing too.
    expect(freshBody.models.map((m) => m.name)).toEqual(["models/gemini-4-neon"]);
    await new Promise((r) => setTimeout(r, 20));

    // Tamper the L2 KV preserved envelope to re-insert newly banned models, then query from a cold replica
    // whose pool members are all logged out.
    const preservedKvKey = [...kvEntries.keys()].find((k) => k.includes("app-models-last"));
    expect(preservedKvKey).toBeDefined();
    const storedEnv = JSON.parse(kvEntries.get(preservedKvKey!)!) as {
      value: { body: string; etag: string };
      freshUntil: number;
      updatedAt: number;
    };
    const poisonedBody = JSON.stringify({
      models: [
        { name: "models/gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen" },
        { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon" },
        { name: "models/gemini-flash-worker-agy", displayName: "Gemini Flash Worker" },
      ],
    });
    kvEntries.set(
      preservedKvKey!,
      JSON.stringify({
        ...storedEnv,
        value: { body: poisonedBody, etag: 'W/"poisoned"' },
      }),
    );

    // Cold replica with a fresh store (empty L1) and all pool members dead reads the poisoned L2 envelope.
    const coldStore = new MemoryGatewayStore();
    await coldStore.putApp(ultraPoolApp);
    const coldIssued = generateToken();
    await coldStore.addToken({
      app: ultraPoolApp.name,
      prefix: coldIssued.prefix,
      hash: coldIssued.hash,
      createdAt: new Date(clock).toISOString(),
    });
    const coldLedger = new LedgerBuffer(coldStore, { max: 100, flushMs: 3_600_000 });
    deadMembers = new Set(["ultra-1", "ultra-2", "ultra-3"]);
    clock += 60_000;
    const gwCold = createGatewayApp({ ...deps, store: coldStore, ledger: coldLedger, kvCache: kv });
    const stale = await gwCold.request("http://gw.test/agents-gemini-opencode/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${coldIssued.token}` },
    });
    await coldLedger.close();

    expect(stale.status).toBe(200);
    expect(stale.headers.get(MODELS_CACHE_HEADER)).toBe("stale");
    expect(stale.headers.get(MODELS_STALE_REASON_HEADER)).toBe("no_eligible_login");
    expect(stale.headers.get("etag")).not.toBe('W/"poisoned"');
    const staleBody = (await stale.json()) as { models: Array<{ name: string }> };
    expect(staleBody.models.map((m) => m.name)).toEqual(["models/gemini-4-neon"]);
  });
});
