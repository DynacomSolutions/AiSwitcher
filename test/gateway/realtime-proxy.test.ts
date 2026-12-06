import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { codexGatewayAccountId } from "../../src/identities/codex-gateway-home.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

// A fake ChatGPT: a websocket server that records the upgrade request and echoes every frame with a prefix.
const MEMBER_LOGIN = ["member", "login", "SYNTHETIC_FIXTURE"].join("-");
const WS_KEY = Buffer.from("sixteen-byte-key").toString("base64");
const ADMIN = "adm-test-value-0001-0123456789abcdef";

let chatgpt: ReturnType<typeof Bun.serve>;
let upgrades: Array<{ path: string; headers: Headers }>;
let gateways: Array<{ stop(): Promise<void> }>;
let store: MemoryGatewayStore;
let refuseUpstream: boolean;

const codexApp: GatewayApp = {
  name: "voice",
  owner: "o",
  namespace: "ns",
  provider: "codex",
  style: "openai",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

beforeEach(() => {
  upgrades = [];
  gateways = [];
  store = new MemoryGatewayStore();
  refuseUpstream = false;
  chatgpt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (refuseUpstream) return new Response("denied", { status: 401 });
      upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
      return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, data) {
        ws.send(typeof data === "string" ? `echo:${data}` : data);
      },
    },
  });
});

afterEach(async () => {
  chatgpt.stop(true);
  for (const g of gateways) await g.stop().catch(() => undefined);
});

async function boot(token: { value: string }, extra: Partial<GatewayApp> = {}, over: Partial<GatewayHooks> = {}) {
  await store.putApp({ ...codexApp, ...extra });
  const t = generateToken();
  token.value = t.token;
  await store.addToken({ app: codexApp.name, prefix: t.prefix, hash: t.hash, createdAt: codexApp.createdAt });
  const hooks: GatewayHooks = {
    host: "127.0.0.1",
    noHeartbeat: true,
    refreshBackend: new MemoryRefreshBackend(),
    migrate: async () => undefined,
    openStore: () => store,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN, accountId: "acct-member" }),
      refreshAfter401: async () => ({ identity: "id1", accessToken: MEMBER_LOGIN }),
    } as unknown as GatewayHooks["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["id1"],
    warmBackoff: { initialMs: 10, maxMs: 20 },
    ledger: { max: 1000, flushMs: 3_600_000 },
    refreshIntervalMs: 3_600_000,
    exit: () => undefined,
    drain: { settleQuietMs: 30, settleMaxMs: 300 },
    ...over,
    realtimeConnect: (url, headers, protocols) => {
      // Fake ChatGPT: the wss URL of ChatGPT is mapped to the local server, the path and query kept.
      const u = new URL(url);
      expect(u.host).toBe("chatgpt.com");
      return new WebSocket(`ws://127.0.0.1:${chatgpt.port}${u.pathname}${u.search}`, { headers, ...(protocols.length > 0 ? { protocols } : {}) } as never);
    },
  };
  const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals: false }, hooks);
  gateways.push(g);
  const end = Date.now() + 3000;
  while (!g.ready() && Date.now() < end) await Bun.sleep(10);
  return g;
}

const open = (url: string, headers: Record<string, string>): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers } as never);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws error"));
  });

describe("ChatGPT realtime (voice) websocket through a codex app", () => {
  for (const [label, path, want] of [
    ["codex base", "/v1/realtime?intent=quicksilver&model=gpt-realtime", "/backend-api/codex/v1/realtime?intent=quicksilver&model=gpt-realtime"],
    ["ChatGPT backend", "/backend-api/realtime?x=1", "/backend-api/realtime?x=1"],
    ["codex prefix under backend-api", "/backend-api/codex/v1/realtime", "/backend-api/codex/v1/realtime"],
  ] as const) {
    test(`${label}: frames pass both ways and ChatGPT sees the member's login, never the app token`, async () => {
      const token = { value: "" };
      const g = await boot(token);
      const ws = await open(`ws://127.0.0.1:${g.port}/voice${path}`, { authorization: `Bearer ${token.value}`, "chatgpt-account-id": codexGatewayAccountId("voice"), "openai-beta": "realtime=v1" });
      const got = new Promise<string>((r) => (ws.onmessage = (e) => r(String(e.data))));
      ws.send("hello-voice");
      expect(await got).toBe("echo:hello-voice");
      ws.close();
      expect(upgrades).toHaveLength(1);
      expect(upgrades[0]!.path).toBe(want);
      expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${MEMBER_LOGIN}`);
      expect(upgrades[0]!.headers.get("chatgpt-account-id")).toBe("acct-member");
      expect(upgrades[0]!.headers.get("openai-beta")).toBe("realtime=v1");
      expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain(token.value);
    });
  }

  test("a binary frame passes unchanged", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    ws.binaryType = "arraybuffer";
    const got = new Promise<ArrayBuffer>((r) => (ws.onmessage = (e) => r(e.data as ArrayBuffer)));
    ws.send(new Uint8Array([1, 2, 3, 250]));
    expect([...new Uint8Array(await got)]).toEqual([1, 2, 3, 250]);
    ws.close();
  });

  test("a wrong app token is refused with 401 and nothing reaches ChatGPT", async () => {
    const token = { value: "" };
    const g = await boot(token);
    await expect(open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${["aisg", "abcdefgh", "wrongwrong"].join("_")}` })).rejects.toThrow();
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
    expect(upgrades).toHaveLength(0);
  });

  test("a refusal by ChatGPT is a 502 to the client, not a hang", async () => {
    refuseUpstream = true;
    const token = { value: "" };
    const g = await boot(token);
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: `Bearer ${token.value}` } });
    expect(res.status).toBe(502);
  });

  test("a websocket on a path that is no realtime route is not relayed", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/ais/app`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: `Bearer ${token.value}` } });
    expect(upgrades).toHaveLength(0);
    expect(res.status).toBe(200);
  });

  test("drain: stop() closes an open voice relay (client 1012, upstream gone) and returns", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    const code = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
    ws.send("x");
    const t0 = Date.now();
    await g.stop();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await code).toBe(1012);
  });

  test("a client close of 1001 reaches ChatGPT as 1001, not 1011", async () => {
    chatgpt.stop(true);
    let serverSideCode: number | undefined;
    chatgpt = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => (srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 })), websocket: { message() {}, close(_ws, code) { serverSideCode = code; } } });
    const token = { value: "" };
    const g = await boot(token);
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    ws.close(1001);
    const end = Date.now() + 3000;
    while (serverSideCode === undefined && Date.now() < end) await Bun.sleep(10);
    expect(serverSideCode).toBe(1001);
  });

  test("a malformed % escape in the app name does not throw", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const res = await fetch(`http://127.0.0.1:${g.port}/%E0%A4%A/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY } });
    expect([401, 404]).toContain(res.status);
  });

  test("over the daily token cap: refused with 429, nothing reaches ChatGPT; under the cap it opens", async () => {
    const token = { value: "" };
    const g = await boot(token, { dailyTokens: 100 });
    await store.appendUsage([{ ts: new Date().toISOString(), app: "voice", provider: "codex", identity: "id1", inputTokens: 80, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false, routeKind: "model" } as never]);
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: `Bearer ${token.value}` } });
    expect(res.status).toBe(429);
    expect(upgrades).toHaveLength(0);
  });

  test("under the daily token cap a voice session opens", async () => {
    const token = { value: "" };
    const g = await boot(token, { dailyTokens: 1_000_000 });
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    ws.close();
    expect(upgrades).toHaveLength(1);
  });

  test("the side daily limit counts each voice session once and refuses over it", async () => {
    const prior = process.env.AIS_GATEWAY_SIDE_DAILY_LIMIT;
    process.env.AIS_GATEWAY_SIDE_DAILY_LIMIT = "1";
    try {
      const token = { value: "" };
      const g = await boot(token);
      const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
      ws.close();
      const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: `Bearer ${token.value}` } });
      expect(res.status).toBe(429);
      expect(upgrades).toHaveLength(1);
    } finally {
      if (prior === undefined) delete process.env.AIS_GATEWAY_SIDE_DAILY_LIMIT;
      else process.env.AIS_GATEWAY_SIDE_DAILY_LIMIT = prior;
    }
  });

  test("a voice socket whose upstream handshake ends after the drain began does not block stop()", async () => {
    chatgpt.stop(true);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let hits = 0;
    const codes: number[] = [];
    chatgpt = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req, srv) { hits += 1; await held; return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 }); },
      websocket: { message() {}, close(_ws, code) { codes.push(code); } },
    });
    const token = { value: "" };
    const g = await boot(token);
    const pending = fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, authorization: `Bearer ${token.value}` } }).then((r) => r.status, () => 0);
    const end = Date.now() + 3000;
    while (hits === 0 && Date.now() < end) await Bun.sleep(10);
    const stopping = g.stop();
    await Bun.sleep(50);
    release();
    const t0 = Date.now();
    await stopping;
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await pending).not.toBe(101);
    const closedBy = Date.now() + 2000;
    while (codes.length === 0 && Date.now() < closedBy) await Bun.sleep(10);
    expect(codes.length).toBe(1);
  });

  test("relayOpen during a drain closes both sockets at once", async () => {
    const { closeAllRealtime, relayOpen, resetRealtimeDrain } = await import("../../src/gateway/realtime-proxy.ts");
    closeAllRealtime(1012);
    try {
      const closed: Array<[string, number]> = [];
      const upstream = { close: (c: number) => closed.push(["upstream", c]), addEventListener() {}, readyState: 1 } as never;
      const ws = { data: { kind: "realtime", upstream, app: "a", identity: "i", closed: false }, send() {}, close: (c: number) => closed.push(["client", c]) } as never;
      relayOpen(ws);
      expect(closed).toEqual([["client", 1012], ["upstream", 1001]]);
    } finally {
      resetRealtimeDrain();
    }
  });
});
