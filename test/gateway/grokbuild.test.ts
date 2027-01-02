import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayApp, styleForPath, type GatewayDeps } from "../../src/gateway/app.ts";
import { CONNECT_FLAG_END_STREAM, encodeConnectFrame } from "../../src/gateway/connect-rpc.ts";
import { CredentialCache, GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { GATEWAY_ERROR_HEADER, GATEWAY_UPSTREAM_HEADER } from "../../src/gateway/errors.ts";
import { ProtoWriter } from "../../src/gateway/gemini-live-proto.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { CODEX_MODELS_FRESH_MS } from "../../src/gateway/models-cache.ts";
import { GROKBUILD_BACKEND_BASE, GROKBUILD_CATALOG_BASE, GROKBUILD_SHARED_PREFIX, grokbuildAdapter } from "../../src/gateway/providers/grokbuild.ts";
import { APP_STYLE_HEADER, routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { GROKBUILD_KEY_FILE, grokbuildFingerprint, isGrokbuildApiKey, parseGrokbuildKey } from "../../src/identities/grokbuild-key.ts";

/** Captures ledger rows flushed by the gateway during a test. */
class RecordingStore extends MemoryGatewayStore {
  readonly rows: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.rows.push(...rows);
    await super.appendUsage(rows);
  }
}

/** Builds a synthetic JWT carrying an `exp` claim (seconds since epoch) and a SYNTHETIC_FIXTURE marker. */
function makeSyntheticJwt(label: string, expSec: number): string {
  const head = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub: `SYNTHETIC_FIXTURE-${label}`, exp: expSec })).toString("base64url");
  return `${head}.${body}.SYNTHETIC_FIXTURE-${label}`;
}

interface UpstreamHit {
  host: "catalog" | "backend";
  method: string;
  path: string;
  auth: string | null;
  requestId: string | null;
  contentType: string | null;
  body: Uint8Array;
}

describe("grokbuild gateway provider", () => {
  let dir = "";
  let server: ReturnType<typeof Bun.serve>;
  let serverBase = "";

  const hits: UpstreamHit[] = [];
  const KEY_POOL_A = "cur_SYNTHETIC_FIXTURE_pool_a_key_0001";
  const KEY_POOL_B = "cur_SYNTHETIC_FIXTURE_pool_b_key_0003";
  const KEY_DYNACOM = "cur_SYNTHETIC_FIXTURE_dynacom_key_0002";

  // Mutable state for fake upstream scenarios.
  let exchangeCounter = 0;
  let forceModelsStatus: number | null = null;
  let forceRunStatus: number | null = null;
  let forceRun429ForTokens = new Set<string>();
  let rejectNextRunForToken: string | null = null;
  let rejectExchangeForKey: string | null = null;
  const concatBytes = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out;
  };
  let expectedBinaryResponse: Uint8Array<ArrayBuffer> = concatBytes(
    new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x05, 0xde, 0xad, 0xbe, 0xef, 0x42]),
    encodeConnectFrame(new TextEncoder().encode("{}"), CONNECT_FLAG_END_STREAM),
  );
  const issuedJwts = new Map<string, string>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "ais-gw-grokbuild-"));
    for (const [identity, apiKey] of [
      ["pool-a", KEY_POOL_A],
      ["pool-b", KEY_POOL_B],
      ["dynacom", KEY_DYNACOM],
    ] as const) {
      const folder = join(dir, "grokbuild", identity);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, GROKBUILD_KEY_FILE), JSON.stringify({ apiKey }));
    }

    // Real local HTTP fake upstream server serving both catalog (api.cursor.com) and backend (api2.cursor.sh) paths.
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const hostTag = (req.headers.get("x-fake-host") as "catalog" | "backend") ?? "backend";
        const body = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
        hits.push({
          host: hostTag,
          method: req.method,
          path: url.pathname + url.search,
          auth: req.headers.get("authorization"),
          requestId: req.headers.get("x-request-id"),
          contentType: req.headers.get("content-type"),
          body,
        });

        // Token exchange on api2.cursor.sh
        if (url.pathname === "/auth/exchange_user_api_key" && req.method === "POST") {
          const auth = req.headers.get("authorization") ?? "";
          const key = auth.replace(/^Bearer\s+/i, "");
          if (rejectExchangeForKey !== null && key === rejectExchangeForKey) {
            return Response.json({ code: "unauthenticated", message: "API key revoked" }, { status: 401 });
          }
          if (key !== KEY_POOL_A && key !== KEY_POOL_B && key !== KEY_DYNACOM) {
            return Response.json({ code: "unauthenticated", message: "unknown API key" }, { status: 401 });
          }
          exchangeCounter += 1;
          const label = `${key === KEY_POOL_A ? "pool-a" : key === KEY_POOL_B ? "pool-b" : "dynacom"}-${exchangeCounter}`;
          const jwt = makeSyntheticJwt(label, Math.floor(Date.now() / 1000) + 3600);
          issuedJwts.set(key, jwt);
          return Response.json({ accessToken: jwt });
        }

        // REST catalog GET /v1/models on api.cursor.com
        if (url.pathname === "/v1/models" && req.method === "GET") {
          if (forceModelsStatus !== null) {
            return Response.json({ code: "unavailable", message: "catalog outage" }, { status: forceModelsStatus });
          }
          const auth = req.headers.get("authorization") ?? "";
          if (auth === `Bearer ${KEY_POOL_A}`) {
            return Response.json({
              items: [
                { id: "grok-code-fast-1", displayName: "Grok Code Fast 1" },
                { id: "grok-build-pool-only", displayName: "Grok Build Pool Only" },
              ],
            });
          }
          if (auth === `Bearer ${KEY_DYNACOM}`) {
            return Response.json({
              items: [
                { id: "grok-code-fast-1", displayName: "Grok Code Fast 1" },
                { id: "grok-build-dynacom-only", displayName: "Grok Build Dynacom Only" },
              ],
            });
          }
          return Response.json({ code: "unauthenticated", message: "invalid API key" }, { status: 401 });
        }

        // REST catalog GET /v1/me on api.cursor.com
        if (url.pathname === "/v1/me" && req.method === "GET") {
          const auth = req.headers.get("authorization") ?? "";
          const who = auth === `Bearer ${KEY_POOL_A}` ? "pool-a" : auth === `Bearer ${KEY_DYNACOM}` ? "dynacom" : null;
          if (!who) return Response.json({ code: "unauthenticated", message: "invalid API key" }, { status: 401 });
          return Response.json({ apiKeyName: `key-${who}`, createdAt: "2026-12-01T00:00:00Z", userId: who === "pool-a" ? 1 : 2 });
        }

        // ConnectRPC streaming RunSSE on api2.cursor.sh
        if (url.pathname === "/agent.v1.AgentService/RunSSE" && req.method === "POST") {
          const auth = req.headers.get("authorization") ?? "";
          const token = auth.replace(/^Bearer\s+/i, "");
          if (rejectNextRunForToken !== null && token === rejectNextRunForToken) {
            rejectNextRunForToken = null;
            return Response.json({ code: "unauthenticated", message: "expired session JWT" }, { status: 401 });
          }
          if (forceRunStatus === 429 || forceRun429ForTokens.has(token)) {
            return new Response(JSON.stringify({ code: "resource_exhausted", message: "Cursor rate limit reached" }), {
              status: 429,
              headers: { "content-type": "application/json", "retry-after": "17" },
            });
          }
          const validJwts = new Set(issuedJwts.values());
          if (!validJwts.has(token)) {
            return Response.json({ code: "unauthenticated", message: "not an exchanged JWT" }, { status: 401 });
          }
          // Stream two raw binary protobuf Connect frames chunked without touching bytes.
          const part1 = expectedBinaryResponse.subarray(0, 5);
          const part2 = expectedBinaryResponse.subarray(5);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(part1);
              controller.enqueue(part2);
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "application/connect+proto",
              "x-cursor-echo-request-id": req.headers.get("x-request-id") ?? "",
            },
          });
        }

        // ConnectRPC unary BidiAppend, ServerConfigService, AnalyticsService
        if (url.pathname === "/aiserver.v1.BidiService/BidiAppend" || url.pathname.startsWith("/aiserver.v1.")) {
          return new Response(body, {
            status: 200,
            headers: {
              "content-type": req.headers.get("content-type") ?? "application/proto",
              "x-cursor-echo-request-id": req.headers.get("x-request-id") ?? "",
            },
          });
        }

        return Response.json({ code: "not_found", message: `unexpected path ${url.pathname}` }, { status: 404 });
      },
    });
    serverBase = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  /** Redirects real Cursor upstream URLs to our local fake Bun.serve while preserving method, headers, and raw body bytes. */
  const routedFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let mapped = rawUrl;
    let hostTag: "catalog" | "backend" = "backend";
    if (rawUrl.startsWith(GROKBUILD_CATALOG_BASE)) {
      mapped = serverBase + rawUrl.slice(GROKBUILD_CATALOG_BASE.length);
      hostTag = "catalog";
    } else if (rawUrl.startsWith(GROKBUILD_BACKEND_BASE)) {
      mapped = serverBase + rawUrl.slice(GROKBUILD_BACKEND_BASE.length);
      hostTag = "backend";
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("x-fake-host", hostTag);
    return fetch(mapped, { ...init, headers });
  }) as typeof fetch;

  async function setupGateway(
    nowMsRef = { value: Date.parse("2026-12-07T06:00:00.000Z") },
    members: string[] = ["pool-a"],
  ) {
    hits.length = 0;
    forceModelsStatus = null;
    forceRunStatus = null;
    forceRun429ForTokens = new Set();
    rejectNextRunForToken = null;
    rejectExchangeForKey = null;

    const store = new RecordingStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const creds = new CredentialCache({
      resolveConfigDir: async (provider, identity) => (provider === "grokbuild" ? join(dir, "grokbuild", identity) : undefined),
      now: () => nowMsRef.value,
      grokbuild: { backendBase: serverBase, fetchImpl: routedFetch },
    });

    const poolApp: GatewayApp = {
      name: "agents-grokbuild",
      owner: "t3",
      namespace: "agents",
      provider: "grokbuild",
      style: "cursor",
      target: { kind: "pool" },
      state: "active",
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    const dynacomApp: GatewayApp = {
      name: "t3-grokbuild-dynacom",
      owner: "t3",
      namespace: "agents",
      provider: "grokbuild",
      style: "cursor",
      target: { kind: "pin", identity: "dynacom" },
      state: "active",
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    const poolTok = generateToken();
    const dynacomTok = generateToken();
    await store.putApp(poolApp);
    await store.addToken({ app: poolApp.name, prefix: poolTok.prefix, hash: poolTok.hash, createdAt: "2026-12-07T00:00:00.000Z" });
    await store.putApp(dynacomApp);
    await store.addToken({ app: dynacomApp.name, prefix: dynacomTok.prefix, hash: dynacomTok.hash, createdAt: "2026-12-07T00:00:00.000Z" });

    const deps: GatewayDeps = {
      store,
      ledger,
      creds,
      usageFor: async () => undefined,
      poolMembers: async () => members,
      fetch: routedFetch,
      now: () => new Date(nowMsRef.value),
      metrics,
      log: () => undefined,
    };
    const gw = createGatewayApp(deps);
    return { gw, store, ledger, creds, poolTok: poolTok.token, dynacomTok: dynacomTok.token, nowMsRef };
  }

  test("key parser and fingerprint handle valid, expired, and malformed records", () => {
    expect(isGrokbuildApiKey(KEY_POOL_A)).toBe(true);
    expect(isGrokbuildApiKey("has space")).toBe(false);
    expect(grokbuildFingerprint(KEY_POOL_A)).toMatch(/^[0-9a-f]{16}$/);
    expect(parseGrokbuildKey("{}")).toBeUndefined();
    expect(parseGrokbuildKey("not-json")).toBeUndefined();
    expect(parseGrokbuildKey(JSON.stringify({ apiKey: KEY_POOL_A, email: "user@example.test" }))).toEqual({
      apiKey: KEY_POOL_A,
      email: "user@example.test",
    });
    expect(() => grokbuildAdapter.upstreamBase("openai")).toThrow(/grokbuild.*openai/);
  });

  test("GET /<app>/ais/app returns cursor style without calling upstream", async () => {
    const { gw, poolTok, ledger, store } = await setupGateway();
    const res = await gw.request("http://gw.test/agents-grokbuild/ais/app", {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get(APP_STYLE_HEADER)).toBe("cursor");
    expect(await res.json()).toEqual({ app: "agents-grokbuild", provider: "grokbuild", style: "cursor" });
    expect(hits).toHaveLength(0);
    await ledger.flush();
    expect(store.rows).toHaveLength(0);
  });

  test("token exchange returns only the gateway token and never leaks real credentials", async () => {
    const { gw, poolTok, ledger, store } = await setupGateway();
    const res = await gw.request("http://gw.test/agents-grokbuild/auth/exchange_user_api_key", {
      method: "POST",
      headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ accessToken: poolTok });
    expect(text).not.toContain(KEY_POOL_A);
    expect(text).not.toContain(KEY_DYNACOM);
    expect(hits).toHaveLength(0);
    await ledger.flush();
    expect(store.rows).toHaveLength(0);
  });

  test("streaming ConnectRPC RunSSE and BidiAppend are byte-identical and preserve x-request-id", async () => {
    const { gw, poolTok, ledger, store } = await setupGateway();
    const reqBytes = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x04, 0xca, 0xfe, 0xba, 0xbe]);
    const reqId = "req-12345678-abcd-4000-8000-000000000001";

    const runRes = await gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
      method: "POST",
      headers: {
        authorization: `Bearer ${poolTok}`,
        "content-type": "application/connect+proto",
        "connect-protocol-version": "1",
        "x-cursor-streaming": "true",
        "x-request-id": reqId,
      },
      body: reqBytes,
    });
    expect(runRes.status).toBe(200);
    const runOut = new Uint8Array(await runRes.arrayBuffer());
    expect(runOut).toEqual(expectedBinaryResponse);
    expect(runRes.headers.get("x-cursor-echo-request-id")).toBe(reqId);
    // Real credentials must never appear in response headers or body.
    expect(JSON.stringify([...runRes.headers.entries()])).not.toContain(KEY_POOL_A);

    const runHit = hits.find((h) => h.path === "/agent.v1.AgentService/RunSSE")!;
    expect(runHit.host).toBe("backend");
    expect(runHit.body).toEqual(reqBytes);
    expect(runHit.requestId).toBe(reqId);
    expect(runHit.auth).toBe(`Bearer ${issuedJwts.get(KEY_POOL_A)}`);
    expect(runHit.auth).not.toContain(poolTok);
    expect(runHit.auth).not.toContain(KEY_POOL_A);

    // Companion BidiAppend carries identical binary payload and x-request-id.
    const appendBytes = new Uint8Array([0x0a, 0x03, 0x01, 0x02, 0x03, 0xff]);
    const appendRes = await gw.request("http://gw.test/agents-grokbuild/aiserver.v1.BidiService/BidiAppend", {
      method: "POST",
      headers: {
        authorization: `Bearer ${poolTok}`,
        "content-type": "application/proto",
        "x-request-id": reqId,
      },
      body: appendBytes,
    });
    expect(appendRes.status).toBe(200);
    expect(new Uint8Array(await appendRes.arrayBuffer())).toEqual(appendBytes);
    expect(appendRes.headers.get("x-cursor-echo-request-id")).toBe(reqId);

    // Ledger row recorded with session id and serving account.
    await ledger.flush();
    const runRows = store.rows.filter((r) => r.provider === "grokbuild" && r.status === "ok");
    expect(runRows.length).toBeGreaterThanOrEqual(1);
    expect(runRows[0]).toMatchObject({
      app: "agents-grokbuild",
      provider: "grokbuild",
      identity: "pool-a",
      sessionKey: reqId,
      routeKind: "model",
      httpStatus: 200,
    });
  });

  test("401 from upstream triggers token re-exchange and replays request transparently", async () => {
    const { gw, poolTok } = await setupGateway();
    // Prime initial exchange.
    const first = await gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
      method: "POST",
      headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/connect+proto", "x-request-id": "req-refresh-0001" },
      body: new Uint8Array([0x01, 0x02]),
    });
    expect(first.status).toBe(200);
    const staleJwt = issuedJwts.get(KEY_POOL_A)!;

    // Make upstream reject the stale JWT once with 401.
    rejectNextRunForToken = staleJwt;
    const beforeCount = exchangeCounter;
    const second = await gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
      method: "POST",
      headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/connect+proto", "x-request-id": "req-refresh-0002" },
      body: new Uint8Array([0x03, 0x04]),
    });
    expect(second.status).toBe(200);
    expect(exchangeCounter).toBe(beforeCount + 1);
    const freshJwt = issuedJwts.get(KEY_POOL_A)!;
    expect(freshJwt).not.toBe(staleJwt);
    const runHits = hits.filter((h) => h.path === "/agent.v1.AgentService/RunSSE");
    expect(runHits.at(-2)?.auth).toBe(`Bearer ${staleJwt}`);
    expect(runHits.at(-1)?.auth).toBe(`Bearer ${freshJwt}`);
  });

  test("401 from exchange endpoint marks login-dead", async () => {
    const { creds } = await setupGateway();
    rejectExchangeForKey = KEY_POOL_A;
    let caught: unknown;
    try {
      await creds.get("grokbuild", "pool-a");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GatewayCredentialError);
    expect((caught as GatewayCredentialError).code).toBe("login-dead");
  });

  test("429 upstream error passes through native Cursor shape unchanged", async () => {
    const { gw, poolTok } = await setupGateway();
    forceRunStatus = 429;
    const res = await gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
      method: "POST",
      headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/connect+proto", "x-request-id": "req-429-0001" },
      body: new Uint8Array([0x01]),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get(GATEWAY_UPSTREAM_HEADER)).toBe("grokbuild");
    expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBeNull();
    expect(res.headers.get("retry-after")).toBe("17");
    expect(await res.json()).toEqual({ code: "resource_exhausted", message: "Cursor rate limit reached" });
  });

  test("model list uses SWR cache, serves stale on upstream failure, and stays meta (no session row)", async () => {
    const clock = { value: Date.parse("2026-12-07T06:00:00.000Z") };
    const { gw, poolTok, ledger, store } = await setupGateway(clock);

    // 1. Cold read fetches upstream api.cursor.com/v1/models with member's API key (not exchanged JWT).
    const r1 = await gw.request("http://gw.test/agents-grokbuild/v1/models", {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(r1.status).toBe(200);
    const body1 = (await r1.json()) as { items: Array<{ id: string }> };
    expect(body1.items.map((m) => m.id)).toEqual(["grok-code-fast-1", "grok-build-pool-only"]);
    const modelHits1 = hits.filter((h) => h.path === "/v1/models");
    expect(modelHits1).toHaveLength(1);
    expect(modelHits1[0]!.host).toBe("catalog");
    expect(modelHits1[0]!.auth).toBe(`Bearer ${KEY_POOL_A}`);

    // 2. Fresh hit serves from SWR cache without hitting upstream again.
    const r2 = await gw.request("http://gw.test/agents-grokbuild/v1/models", {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(r2.status).toBe(200);
    expect(hits.filter((h) => h.path === "/v1/models")).toHaveLength(1);

    // 3. Advance past fresh TTL and fail upstream -> stale 200 served.
    clock.value += CODEX_MODELS_FRESH_MS + 10_000;
    forceModelsStatus = 500;
    const r3 = await gw.request("http://gw.test/agents-grokbuild/v1/models", {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(r3.status).toBe(200);
    const body3 = (await r3.json()) as { items: Array<{ id: string }> };
    expect(body3.items.map((m) => m.id)).toEqual(["grok-code-fast-1", "grok-build-pool-only"]);

    // Model list and meta calls must never write agent-session ledger rows.
    const meRes = await gw.request("http://gw.test/agents-grokbuild/v1/me", {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ apiKeyName: "key-pool-a" });

    const cfgRes = await gw.request("http://gw.test/agents-grokbuild/aiserver.v1.ServerConfigService/GetServerConfig", {
      method: "POST",
      headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/proto" },
      body: new Uint8Array([0x08, 0x01]),
    });
    expect(cfgRes.status).toBe(200);

    await ledger.flush();
    expect(store.rows).toHaveLength(0);
  });

  test("two accounts stay strictly isolated on both /<app>/* and shared /_grokbuild/* mount", async () => {
    const { gw, poolTok, dynacomTok, ledger, store } = await setupGateway();

    // Shared mount /_grokbuild/* resolves Pool vs Dynacom purely by Bearer gateway token.
    const poolMe = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/v1/me`, {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    const dynacomMe = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/v1/me`, {
      headers: { authorization: `Bearer ${dynacomTok}` },
    });
    expect(poolMe.status).toBe(200);
    expect(dynacomMe.status).toBe(200);
    expect(await poolMe.json()).toMatchObject({ apiKeyName: "key-pool-a" });
    expect(await dynacomMe.json()).toMatchObject({ apiKeyName: "key-dynacom" });

    // Model lists are isolated per account.
    const poolModelsRes = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/v1/models`, {
      headers: { authorization: `Bearer ${poolTok}` },
    });
    const dynacomModelsRes = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/v1/models`, {
      headers: { authorization: `Bearer ${dynacomTok}` },
    });
    const poolModelIds = ((await poolModelsRes.json()) as { items: Array<{ id: string }> }).items.map((m) => m.id);
    const dynacomModelIds = ((await dynacomModelsRes.json()) as { items: Array<{ id: string }> }).items.map((m) => m.id);
    expect(poolModelIds).toContain("grok-build-pool-only");
    expect(dynacomModelIds).toContain("grok-build-dynacom-only");
    expect(dynacomModelIds).not.toContain("grok-build-pool-only");

    // Inference on shared mount attributes ledger rows to the owning app and account.
    const dynSession = "SYNTHETIC_FIXTURE-dynacom-01";
    const dynRun = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/agent.v1.AgentService/RunSSE`, {
      method: "POST",
      headers: { authorization: `Bearer ${dynacomTok}`, "content-type": "application/connect+proto", "x-request-id": dynSession },
      body: new Uint8Array([0x01]),
    });
    expect(dynRun.status).toBe(200);
    expect(new Uint8Array(await dynRun.arrayBuffer())).toEqual(expectedBinaryResponse);
    await ledger.flush();
    expect(store.rows.find((r) => r.sessionKey === dynSession)).toMatchObject({
      app: "t3-grokbuild-dynacom",
      identity: "dynacom",
      provider: "grokbuild",
    });

    // Invalid token on shared mount gets native Cursor 401 error shape.
    const bad = await gw.request(`http://gw.test/${GROKBUILD_SHARED_PREFIX}/v1/me`, {
      headers: { authorization: "Bearer aisg_aaaaaaaa_SYNTHETIC_FIXTURE_invalid_secret_0000000000" },
    });
    expect(bad.status).toBe(401);
    expect(bad.headers.get(GATEWAY_ERROR_HEADER)).toBe("bad_token");
    expect(await bad.json()).toMatchObject({ code: "unauthenticated" });
  });

  test("credential-minting RPCs and non-allowlisted DashboardService / REST paths are denied", async () => {
    const { gw, poolTok } = await setupGateway();
    for (const path of [
      "/aiserver.v1.DashboardService/CreateUserApiKey",
      "/aiserver.v1.DashboardService/DeleteUserApiKey",
      "/aiserver.v1.DashboardService/SetHardLimit",
      "/aiserver.v1.DashboardService/InviteTeamMember",
      "/aiserver.v1.DashboardService/GetBillingPortalUrl",
      "/aiserver.v1.DashboardService/UpdateUserPrivacyMode",
      "/auth/poll",
    ]) {
      const res = await gw.request(`http://gw.test/agents-grokbuild${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(403);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("path_denied");
    }

    for (const path of ["/v0/agents", "/v0/me", "/v1/agents", "/v1/billing", "/v1/settings"]) {
      const res = await gw.request(`http://gw.test/agents-grokbuild${path}`, {
        method: "GET",
        headers: { authorization: `Bearer ${poolTok}` },
      });
      expect(res.status).toBe(404);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("path_denied");
    }

    const keysRes = await gw.request("http://gw.test/agents-grokbuild/v1/api-keys", {
      method: "GET",
      headers: { authorization: `Bearer ${poolTok}` },
    });
    expect(keysRes.status).toBe(403);
    expect(keysRes.headers.get(GATEWAY_ERROR_HEADER)).toBe("path_denied");
    expect(hits).toHaveLength(0);

    // Allowlisted read-only DashboardService RPCs pass through to api2.cursor.sh.
    for (const path of [
      "/aiserver.v1.DashboardService/GetMe",
      "/aiserver.v1.DashboardService/GetPlanInfo",
      "/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
      "/aiserver.v1.DashboardService/GetUsageBasedPremiumRequests",
      "/aiserver.v1.DashboardService/GetHardLimit",
      "/aiserver.v1.DashboardService/GetUserPrivacyMode",
    ]) {
      const res = await gw.request(`http://gw.test/agents-grokbuild${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${poolTok}`, "content-type": "application/proto" },
        body: new Uint8Array([0x08, 0x01]),
      });
      expect(res.status).toBe(200);
    }
    expect(hits.filter((h) => h.path.startsWith("/aiserver.v1.DashboardService/"))).toHaveLength(6);
  });

  test("multi-member pool fails over on 429 and on credential failure", async () => {
    // 1. Member A returns 429 on RunSSE -> gateway fails over to member B and succeeds.
    const ctx1 = await setupGateway(undefined, ["pool-a", "pool-b"]);
    // Prime pool-a exchange so we know its JWT and can force 429 for pool-a only.
    const credA = await ctx1.creds.get("grokbuild", "pool-a");
    forceRun429ForTokens.add(credA.accessToken);
    const res1 = await ctx1.gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx1.poolTok}`,
        "content-type": "application/connect+proto",
        "x-request-id": "req-failover-429",
      },
      body: new Uint8Array([0x01, 0x02, 0x03]),
    });
    expect(res1.status).toBe(200);
    expect(new Uint8Array(await res1.arrayBuffer())).toEqual(expectedBinaryResponse);
    await ctx1.ledger.flush();
    const rows429 = ctx1.store.rows.filter((r) => r.sessionKey === "req-failover-429");
    expect(rows429).toHaveLength(2);
    expect(rows429[0]).toMatchObject({
      app: "agents-grokbuild",
      provider: "grokbuild",
      identity: "pool-a",
      status: "upstream_error",
      httpStatus: 429,
      attempt: 1,
    });
    expect(rows429[1]).toMatchObject({
      app: "agents-grokbuild",
      provider: "grokbuild",
      identity: "pool-b",
      status: "ok",
      httpStatus: 200,
      attempt: 2,
    });
    expect(rows429[0]!.attemptKey).toBeTruthy();
    expect(rows429[1]!.attemptKey).toBeTruthy();
    expect(rows429[0]!.attemptKey).not.toBe(rows429[1]!.attemptKey);

    // 2. Member A fails credential exchange (401 -> login-dead) on BidiAppend -> fails over to member B and succeeds.
    const ctx2 = await setupGateway(undefined, ["pool-a", "pool-b"]);
    rejectExchangeForKey = KEY_POOL_A;
    const appendBytes = new Uint8Array([0x0a, 0x02, 0xde, 0xad]);
    const res2 = await ctx2.gw.request("http://gw.test/agents-grokbuild/aiserver.v1.BidiService/BidiAppend", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx2.poolTok}`,
        "content-type": "application/proto",
        "x-request-id": "req-failover-cred",
      },
      body: appendBytes,
    });
    expect(res2.status).toBe(200);
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(appendBytes);
    await ctx2.ledger.flush();
    expect(ctx2.store.rows.find((r) => r.sessionKey === "req-failover-cred")).toMatchObject({
      app: "agents-grokbuild",
      provider: "grokbuild",
      identity: "pool-b",
      status: "ok",
      httpStatus: 200,
    });
  });

  test("CredentialCache invalidates cached grokbuild entries and liveness when apiKeyExpiresAtMs passes", async () => {
    const t0 = Date.parse("2026-12-07T06:00:00.000Z");
    const expiresAt = t0 + 60_000;
    const expiringFolder = join(dir, "grokbuild", "expiring");
    await mkdir(expiringFolder, { recursive: true });
    await writeFile(join(expiringFolder, GROKBUILD_KEY_FILE), JSON.stringify({ apiKey: KEY_POOL_A, apiKeyExpiresAtMs: expiresAt }));

    const clock = { value: t0 };
    const { creds } = await setupGateway(clock);

    // Before expiry: liveness is alive and get() succeeds (populates both caches).
    expect(await creds.loggedOut("grokbuild", "expiring")).toBe(false);
    const liveCred = await creds.get("grokbuild", "expiring");
    expect(liveCred.apiKey).toBe(KEY_POOL_A);
    expect(liveCred.apiKeyExpiresAtMs).toBe(expiresAt);

    // Advance past apiKeyExpiresAtMs without modifying the file (mtime unchanged).
    clock.value = expiresAt + 1;
    expect(await creds.loggedOut("grokbuild", "expiring")).toBe(true);
    let caught: unknown;
    try {
      await creds.get("grokbuild", "expiring");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GatewayCredentialError);
    expect((caught as GatewayCredentialError).code).toBe("login-dead");
  });

  test("styleForPath formats shared /_grokbuild mount errors as cursor", async () => {
    const { store } = await setupGateway();
    expect(await styleForPath({ store }, `/${GROKBUILD_SHARED_PREFIX}`)).toBe("cursor");
    expect(await styleForPath({ store }, `/${GROKBUILD_SHARED_PREFIX}/v1/models`)).toBe("cursor");
  });

  test("RunSSE extracts token usage and vendor cost from binary ConnectRPC protobuf frames while relaying byte-identically", async () => {
    const usageWriter = new ProtoWriter();
    usageWriter.writeVarint(1, 1_000);
    usageWriter.writeVarint(2, 300);
    usageWriter.writeVarint(3, 200);
    usageWriter.writeVarint(4, 50);

    const modelDetails = new ProtoWriter();
    modelDetails.writeString(1, "grok-build-latest");

    const serverMsg = new ProtoWriter();
    serverMsg.writeMessage(4, modelDetails.finish());
    serverMsg.writeMessage(12, usageWriter.finish());

    const prevBinary = expectedBinaryResponse;
    expectedBinaryResponse = concatBytes(
      encodeConnectFrame(serverMsg.finish()),
      encodeConnectFrame(new TextEncoder().encode("{}"), CONNECT_FLAG_END_STREAM),
    );

    try {
      const { gw, poolTok, ledger, store } = await setupGateway();
      const runReq = new ProtoWriter();
      runReq.writeMessage(4, modelDetails.finish());
      const clientMsg = new ProtoWriter();
      clientMsg.writeMessage(1, runReq.finish());
      const reqBytes = encodeConnectFrame(clientMsg.finish());

      const res = await gw.request("http://gw.test/agents-grokbuild/agent.v1.AgentService/RunSSE", {
        method: "POST",
        headers: {
          authorization: `Bearer ${poolTok}`,
          "content-type": "application/connect+proto",
          "connect-protocol-version": "1",
          "x-request-id": "req-meter-0001",
        },
        body: reqBytes,
      });
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(expectedBinaryResponse);

      await ledger.flush();
      const row = store.rows.find((r) => r.provider === "grokbuild" && r.sessionKey === "req-meter-0001");
      expect(row).toBeDefined();
      expect(row).toMatchObject({
        app: "agents-grokbuild",
        provider: "grokbuild",
        identity: "pool-a",
        model: "grok-build-latest",
        inputTokens: 1000,
        outputTokens: 300,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        status: "ok",
        routeKind: "model",
      });
      const expectedCost = (1000 * 2 + 300 * 6 + 200 * 0.3 + 50 * 2) / 1_000_000;
      expect(row!.estCostUsd).toBeCloseTo(expectedCost, 10);
    } finally {
      expectedBinaryResponse = prevBinary;
    }
  });

  test("regression: existing providers routes are unchanged", () => {
    expect(routeFor("claude", "anthropic", "POST", "/v1/messages")).toBeUndefined();
    expect(routeFor("claude", "anthropic", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("codex", "openai", "POST", "/v1/responses")).toBeUndefined();
    expect(routeFor("codex", "openai", "GET", "/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("grok", "openai", "POST", "/xai/v1/chat/completions")).toMatchObject({ kind: "upstream", url: "https://api.x.ai/v1/chat/completions", side: false });
    expect(routeFor("grok", "openai", "POST", "/cli-chat-proxy/v1/responses")).toMatchObject({ kind: "upstream", url: "https://cli-chat-proxy.grok.com/v1/responses", side: false });
    expect(routeFor("kimi", "anthropic", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("zai", "anthropic", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("opencode", "openai", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("subq", "openai", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("bedrock", "openai", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("gemini", "gemini", "GET", "/v1beta/models")).toMatchObject({ kind: "upstream", models: "list" });
  });
});
