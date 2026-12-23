import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const NOW = new Date("2026-11-02T10:00:00.000Z");
const ADMIN = "SYNTHETIC_FIXTURE_ADMIN_TOKEN_0001";
const enc = new TextEncoder();

const app: GatewayApp = {
  name: "pin",
  owner: "o",
  namespace: "agents",
  provider: "claude",
  style: "anthropic",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

describe("upstream LLM calls never use Bun's 300 s fetch timeout", () => {
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let inits: Array<RequestInit & { timeout?: boolean }>;
  let answer: () => Response;
  let token: string;
  let deps: GatewayDeps;

  beforeEach(async () => {
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    inits = [];
    answer = () => new Response("{}", { headers: { "content-type": "application/json" } });
    await store.putApp(app);
    const t = generateToken();
    await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
    token = t.token;
    deps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `SYNTHETIC_FIXTURE_TOK_${identity}` }),
        refreshAfter401: async () => ({ identity: "id1", accessToken: "SYNTHETIC_FIXTURE_FRESH" }),
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["id1"],
      fetch: ((_input: string | URL | Request, init?: RequestInit) => {
        inits.push((init ?? {}) as RequestInit & { timeout?: boolean });
        return Promise.resolve(answer());
      }) as typeof fetch,
      now: () => NOW,
      metrics: noopMetrics,
      log: () => {},
    };
  });

  afterEach(async () => {
    await ledger.close();
  });

  const send = async (): Promise<Response> => {
    const res = await createGatewayApp(deps).request("http://gw.test/pin/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } });
    await res.arrayBuffer();
    return res;
  };

  test("a buffered answer: the upstream call carries timeout false and the request signal", async () => {
    const res = await send();
    expect(res.status).toBe(200);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.timeout).toBe(false);
    expect(inits[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test("a streamed answer: the upstream call carries timeout false", async () => {
    const sse = enc.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\n');
    answer = () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
    const res = await send();
    expect(res.status).toBe(200);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.timeout).toBe(false);
  });
});

describe("serve: idle timeout per request", () => {
  let store: MemoryGatewayStore;
  let started: Array<{ stop(): Promise<void> }>;
  let upstream: ReturnType<typeof Bun.serve>;
  let origWarn: typeof console.warn;
  let origInfo: typeof console.info;

  beforeEach(() => {
    store = new MemoryGatewayStore();
    started = [];
    upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("{}", { headers: { "content-type": "application/json" } }) });
    origWarn = console.warn;
    origInfo = console.info;
    console.warn = () => {};
    console.info = () => {};
  });

  afterEach(async () => {
    console.warn = origWarn;
    console.info = origInfo;
    for (const g of started) await g.stop();
    await upstream.stop(true);
  });

  const hooks = (): GatewayHooks => ({
    host: "127.0.0.1",
    refreshBackend: new MemoryRefreshBackend(),
    migrate: async () => {},
    openStore: () => store,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: "SYNTHETIC_FIXTURE_UPSTREAM_CRED" }),
      refreshAfter401: async () => ({ identity: "id1", accessToken: "SYNTHETIC_FIXTURE_X" }),
    } as unknown as GatewayHooks["creds"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
    }) as typeof fetch,
    usageFor: async () => undefined,
    poolMembers: async () => ["id1"],
    notify: () => {},
    warmBackoff: { initialMs: 10, maxMs: 20 },
    ledger: { max: 1000, flushMs: 3_600_000 },
    refreshIntervalMs: 3_600_000,
    exit: () => {},
    noHeartbeat: true,
  });

  test("proxied provider requests set the idle timeout to 0; probes never do", async () => {
    // Wrap the first Bun.serve (the client listener) so its per-request `timeout(req, 0)` calls are recorded.
    const calls: Array<{ path: string; seconds: number }> = [];
    const real = Bun.serve.bind(Bun);
    let wrapped = false;
    const spy = spyOn(Bun, "serve").mockImplementation(((options: Parameters<typeof Bun.serve>[0]) => {
      const opts = options as unknown as { fetch?: (req: Request, srv: { timeout(r: Request, s: number): void }) => unknown };
      if (!wrapped && typeof opts.fetch === "function" && "websocket" in (options as object)) {
        wrapped = true;
        const inner = opts.fetch;
        return real({
          ...(options as object),
          fetch: (req: Request, srv: { timeout(r: Request, s: number): void }) =>
            inner(req, {
              ...srv,
              timeout: (r: Request, s: number) => {
                calls.push({ path: new URL(r.url).pathname, seconds: s });
                srv.timeout(r, s);
              },
              requestIP: (r: Request) => (srv as unknown as { requestIP(r: Request): unknown }).requestIP(r),
              upgrade: (r: Request) => (srv as unknown as { upgrade(r: Request): unknown }).upgrade(r),
            } as never),
        } as never);
      }
      return real(options as never);
    }) as typeof Bun.serve);
    try {
      await store.putApp(app);
      const t = generateToken();
      await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });
      const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals: false }, hooks());
      started.push(g);
      const url = `http://127.0.0.1:${g.port}`;
      for (const probe of ["/healthz", "/readyz", "/metrics"]) await (await fetch(`${url}${probe}`)).arrayBuffer();
      expect(calls).toEqual([]);
      const res = await fetch(`${url}/pin/v1/messages`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${t.token}`, "user-agent": "claude-cli/2.1.321" } });
      await res.arrayBuffer();
      expect(res.status).toBe(200);
      expect(calls).toEqual([{ path: "/pin/v1/messages", seconds: 0 }]);
    } finally {
      spy.mockRestore();
    }
  });
});
