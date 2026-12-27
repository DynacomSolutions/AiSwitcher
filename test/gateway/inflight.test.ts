import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

const ADMIN = "adm-inflight-SYNTHETIC_FIXTURE_0001";

describe("gateway inflight request tracking (mo-frnft9)", () => {
  let now: Date;
  let inner: MemoryGatewayStore;
  let store: CachedGatewayStore;
  let admin: ReturnType<typeof createAdminApp>;

  const callAdmin = (path: string, token: string | null = ADMIN) =>
    admin.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  beforeEach(async () => {
    now = new Date("2026-12-19T10:00:00.000Z");
    inner = new MemoryGatewayStore();
    store = new CachedGatewayStore(inner);
    await store.warm();
    admin = createAdminApp({ store, adminToken: ADMIN, now: () => now });
  });

  afterEach(() => store.stop());

  test("store records, heartbeats, lists and cleans up stale in-flight rows", async () => {
    const t0 = new Date("2026-12-19T09:58:00.000Z");
    const tFresh = new Date("2026-12-19T09:59:30.000Z");
    await store.recordInflightStart({
      requestId: "req-stale-synthetic",
      replicaId: "replica-a",
      app: "agents-claude",
      provider: "claude",
      identity: "alice",
      sessionKey: "sess-1-synthetic",
      model: "claude-sonnet-4-5",
      startedAt: t0.toISOString(),
      heartbeatAt: t0.toISOString(),
    });
    await store.recordInflightStart({
      requestId: "req-fresh-synthetic",
      replicaId: "replica-b",
      app: "agents-subq",
      provider: "subq",
      identity: "subq-a",
      sessionKey: null,
      model: "subq-1",
      project: "example-org/live-repo",
      startedAt: t0.toISOString(),
      heartbeatAt: t0.toISOString(),
    });
    await store.touchInflight(["req-fresh-synthetic"], tFresh);

    // Stale cutoff at 09:58:30 excludes and deletes req-stale-synthetic while keeping req-fresh-synthetic.
    const cutoff = new Date("2026-12-19T09:58:30.000Z");
    const rows = await store.listInflight(cutoff);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestId: "req-fresh-synthetic",
      replicaId: "replica-b",
      app: "agents-subq",
      provider: "subq",
      identity: "subq-a",
      sessionKey: null,
      project: "example-org/live-repo",
      heartbeatAt: tFresh.toISOString(),
    });

    // Even with an older cutoff now, the stale row was opportunistically deleted.
    const afterCleanup = await store.listInflight(new Date("2026-12-19T09:00:00.000Z"));
    expect(afterCleanup.map((r) => r.requestId)).toEqual(["req-fresh-synthetic"]);

    await store.recordInflightEnd("req-fresh-synthetic");
    expect(await store.listInflight(new Date("2026-12-19T09:00:00.000Z"))).toEqual([]);
  });

  test("admin GET /usage/inflight enforces auth, filters by provider/app, and excludes stale rows", async () => {
    expect((await callAdmin("/usage/inflight", null)).status).toBe(401);
    expect((await callAdmin("/usage/inflight", "wrong")).status).toBe(401);
    expect((await callAdmin("/usage/inflight?provider=bogus")).status).toBe(400);

    await store.recordInflightStart({
      requestId: "req-live-claude-synthetic",
      replicaId: "replica-1",
      app: "agents-claude",
      provider: "claude",
      identity: "alice",
      sessionKey: "sess-a-synthetic",
      model: "claude-sonnet-4-5",
      startedAt: new Date(now.getTime() - 10_000).toISOString(),
      heartbeatAt: new Date(now.getTime() - 5_000).toISOString(),
    });
    await store.recordInflightStart({
      requestId: "req-live-subq-synthetic",
      replicaId: "replica-2",
      app: "agents-subq",
      provider: "subq",
      identity: "subq-a",
      sessionKey: null,
      model: "subq-1",
      startedAt: new Date(now.getTime() - 8_000).toISOString(),
      heartbeatAt: new Date(now.getTime() - 4_000).toISOString(),
    });
    await store.recordInflightStart({
      requestId: "req-expired-synthetic",
      replicaId: "replica-dead",
      app: "agents-claude",
      provider: "claude",
      identity: "bob",
      sessionKey: "sess-dead-synthetic",
      model: "claude-sonnet-4-5",
      startedAt: new Date(now.getTime() - 180_000).toISOString(),
      heartbeatAt: new Date(now.getTime() - 120_000).toISOString(),
    });

    const allRes = await callAdmin("/usage/inflight");
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { asOf: string; inflight: Array<{ requestId: string }> };
    expect(allBody.asOf).toBe(now.toISOString());
    expect(allBody.inflight.map((r) => r.requestId)).toEqual(["req-live-subq-synthetic", "req-live-claude-synthetic"]);

    const byProvider = (await (await callAdmin("/usage/inflight?provider=subq")).json()) as { inflight: Array<{ requestId: string }> };
    expect(byProvider.inflight.map((r) => r.requestId)).toEqual(["req-live-subq-synthetic"]);

    const byApp = (await (await callAdmin("/usage/inflight?app=agents-claude")).json()) as { inflight: Array<{ requestId: string }> };
    expect(byApp.inflight.map((r) => r.requestId)).toEqual(["req-live-claude-synthetic"]);
  });

  test("proxy registers in-flight while streaming, heartbeats, removes on finish, skips meta calls, and fails open on DB error", async () => {
    const proxyStore = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(proxyStore, { max: 100, flushMs: 3_600_000 });
    const tok = generateToken();
    await proxyStore.putApp({
      name: "agents-claude",
      owner: "o",
      namespace: "agents",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pin", identity: "alice" },
      state: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
    });
    await proxyStore.addToken({ app: "agents-claude", prefix: tok.prefix, hash: tok.hash, createdAt: now.toISOString() });

    let releaseStream!: () => void;
    let streamOpened!: () => void;
    const streamOpenedPromise = new Promise<void>((resolve) => {
      streamOpened = resolve;
    });
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const deps: GatewayDeps = {
      store: proxyStore,
      ledger,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: "SYNTHETIC_FIXTURE_token" }),
        refreshAfter401: async () => ({ identity: "alice", accessToken: "SYNTHETIC_FIXTURE_token" }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["alice"],
      replicaId: "gw-pod-1-synthetic",
      inflightHeartbeatMs: 15,
      fetch: (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("/v1/models")) {
          return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            streamOpened();
            const enc = new TextEncoder();
            controller.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n'));
            await streamGate;
            controller.enqueue(enc.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'));
            controller.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
      now: () => new Date(),
      metrics: noopMetrics,
      log: () => {},
    };

    const gw = createGatewayApp(deps);

    // 1. Meta call (GET /v1/models) must NOT create an in-flight row.
    const metaRes = await gw.fetch(new Request("http://gw.test/agents-claude/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${tok.token}`, "user-agent": "claude-cli/2.1.321" },
    }));
    expect(metaRes.status).toBe(200);
    expect(await proxyStore.listInflight(new Date(0))).toEqual([]);

    // 2. Streaming model call registers in-flight immediately while open, heartbeats, and clears on stream end.
    const resPromise = gw.fetch(new Request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321", "x-claude-code-session-id": "sess-live-stream-synthetic" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }));
    await streamOpenedPromise;
    // Allow start write + at least one heartbeat tick.
    await new Promise((r) => setTimeout(r, 40));
    const during = await proxyStore.listInflight(new Date(0));
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({
      replicaId: "gw-pod-1-synthetic",
      app: "agents-claude",
      provider: "claude",
      identity: "alice",
      sessionKey: "sess-live-stream-synthetic",
      model: "claude-sonnet-4-5",
    });
    expect(Date.parse(during[0]!.heartbeatAt)).toBeGreaterThanOrEqual(Date.parse(during[0]!.startedAt));

    releaseStream();
    const streamRes = await resPromise;
    expect(streamRes.status).toBe(200);
    await streamRes.text();
    // Wait a tick for async cleanup.
    await new Promise((r) => setTimeout(r, 10));
    expect(await proxyStore.listInflight(new Date(0))).toEqual([]);

    // 3. Fail-open: DB error on recordInflightStart / recordInflightEnd never fails inference.
    const brokenStore = Object.assign(Object.create(Object.getPrototypeOf(proxyStore)), proxyStore, {
      recordInflightStart: async () => { throw new Error("pg unavailable"); },
      recordInflightEnd: async () => { throw new Error("pg unavailable"); },
    }) as MemoryGatewayStore;
    const gwFailOpen = createGatewayApp({
      ...deps,
      store: brokenStore,
      fetch: (async () => new Response(JSON.stringify({ id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 5, output_tokens: 3 } }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    const okRes = await gwFailOpen.fetch(new Request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${tok.token}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] }),
    }));
    expect(okRes.status).toBe(200);
    await ledger.close();
  });
});
