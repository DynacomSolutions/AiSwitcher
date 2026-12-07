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
let upgrades: Array<{ host?: string; path: string; headers: Headers; protocols?: string[] }>;
let gateways: Array<{ stop(): Promise<void> }>;
let store: MemoryGatewayStore;
let refuseUpstream: boolean;
let lastFrameTypes: Array<"string" | "binary">;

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
  lastFrameTypes = [];
  chatgpt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (refuseUpstream) return new Response("denied", { status: 401 });
      const rawProto = req.headers.get("sec-websocket-protocol");
      const protocols = rawProto ? rawProto.split(",").map((p) => p.trim()).filter(Boolean) : [];
      upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers, protocols });
      const chosen = protocols[0];
      return srv.upgrade(req, { data: undefined, ...(chosen ? { headers: { "sec-websocket-protocol": chosen } } : {}) } as never) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, data) {
        lastFrameTypes.push(typeof data === "string" ? "string" : "binary");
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
  const appRecord: GatewayApp = { ...codexApp, ...extra };
  await store.putApp(appRecord);
  const t = generateToken();
  token.value = t.token;
  await store.addToken({ app: appRecord.name, prefix: t.prefix, hash: t.hash, createdAt: appRecord.createdAt });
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
      // Fake upstream: map chatgpt.com or api.x.ai to the local server, keeping path and query.
      const u = new URL(url);
      expect(["chatgpt.com", "api.x.ai"]).toContain(u.host);
      return new WebSocket(`ws://127.0.0.1:${chatgpt.port}${u.pathname}${u.search}`, { headers: { ...headers, "x-test-host": u.host }, ...(protocols.length > 0 ? { protocols } : {}) } as never);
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
      const ws = { data: { kind: "realtime", upstream, app: "a", provider: "codex", route: "codex:realtime", identity: "i", closed: false }, send() {}, close: (c: number) => closed.push(["client", c]) } as never;
      relayOpen(ws);
      expect(closed).toEqual([["client", 1012], ["upstream", 1001]]);
    } finally {
      resetRealtimeDrain();
    }
  });
});

describe("Grok voice websockets and browser subprotocol auth", () => {
  for (const [label, path, wantPath] of [
    ["xai v1 realtime", "/xai/v1/realtime?voice=ara", "/v1/realtime?voice=ara"],
    ["xai realtime", "/xai/realtime", "/v1/realtime"],
    ["bare v1 realtime", "/v1/realtime", "/v1/realtime"],
    ["xai v1 stt", "/xai/v1/stt?language=en", "/v1/stt?language=en"],
    ["bare stt", "/stt", "/v1/stt"],
    ["xai v1 tts", "/xai/v1/tts", "/v1/tts"],
    ["bare tts", "/tts", "/v1/tts"],
  ] as const) {
    test(`${label}: upgrades to wss://api.x.ai${wantPath} with member bearer and never leaks app token`, async () => {
      const token = { value: "" };
      const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
      const ws = await open(`ws://127.0.0.1:${g.port}/gvoice${path}`, { authorization: `Bearer ${token.value}` });
      const got = new Promise<string>((r) => (ws.onmessage = (e) => r(String(e.data))));
      ws.send("hello-grok");
      expect(await got).toBe("echo:hello-grok");
      ws.close();
      expect(upgrades).toHaveLength(1);
      expect(upgrades[0]!.headers.get("x-test-host")).toBe("api.x.ai");
      expect(upgrades[0]!.path).toBe(wantPath);
      expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${MEMBER_LOGIN}`);
      expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain(token.value);
    });
  }

  test("binary PCM chunks relay untouched over /xai/v1/stt", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
    const ws = await open(`ws://127.0.0.1:${g.port}/gvoice/xai/v1/stt`, { authorization: `Bearer ${token.value}` });
    ws.binaryType = "arraybuffer";
    const pcm = new Uint8Array([0x00, 0x7f, 0x80, 0xff, 0x12, 0x34, 0x56, 0x78]);
    const got = new Promise<ArrayBuffer>((r) => (ws.onmessage = (e) => r(e.data as ArrayBuffer)));
    ws.send(pcm);
    const out = await got;
    expect(out).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(out)]).toEqual([...pcm]);
    expect(lastFrameTypes).toEqual(["binary"]);
    ws.close();
  });

  test("browser WS auth via Sec-WebSocket-Protocol strips xai-client-secret.*, openai-insecure-api-key.*, and bare aisg_* from upstream and 101", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
    for (const [label, offered, expectUpstream, expect101] of [
      ["xai-client-secret with realtime", `realtime, xai-client-secret.${token.value}`, ["realtime"], "realtime"],
      ["xai-client-secret alone", `xai-client-secret.${token.value}`, [], null],
      ["openai-insecure-api-key alone", `openai-insecure-api-key.${token.value}`, [], null],
      ["bare aisg token alone", token.value, [], null],
    ] as const) {
      upgrades.length = 0;
      const res = await fetch(`http://127.0.0.1:${g.port}/gvoice/xai/v1/realtime`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-version": "13",
          "sec-websocket-key": WS_KEY,
          "sec-websocket-protocol": offered,
        },
      });
      expect(res.status, label).toBe(101);
      expect(res.headers.get("sec-websocket-protocol"), label).toBe(expect101);
      expect(upgrades, label).toHaveLength(1);
      expect(upgrades[0]!.protocols, label).toEqual([...expectUpstream]);
      expect(JSON.stringify([...upgrades[0]!.headers.entries()]), label).not.toContain(token.value);
      expect(JSON.stringify([...upgrades[0]!.headers.entries()]), label).not.toContain("xai-client-secret");
    }
  });

  test("xai-client-secret.* is stripped even when Authorization header is used", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
    const fakeSecret = ["xai", "client", "secret", "SYNTHETIC_FIXTURE"].join("-");
    const res = await fetch(`http://127.0.0.1:${g.port}/gvoice/xai/v1/realtime`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
        authorization: `Bearer ${token.value}`,
        "sec-websocket-protocol": `xai-client-secret.${fakeSecret}, realtime`,
      },
    });
    expect(res.status).toBe(101);
    expect(res.headers.get("sec-websocket-protocol")).toBe("realtime");
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.protocols).toEqual(["realtime"]);
    expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain(fakeSecret);
  });

  test("invalid subprotocol token is refused with 401 and nothing reaches api.x.ai", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
    const wrong = ["aisg", "abcdefgh", "SYNTHETIC_FIXTURE-wrong"].join("_");
    const res = await fetch(`http://127.0.0.1:${g.port}/gvoice/xai/v1/realtime`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
        "sec-websocket-protocol": `xai-client-secret.${wrong}`,
      },
    });
    expect(res.status).toBe(401);
    expect(upgrades).toHaveLength(0);
  });

  test("query-string token is rejected with 401 even alongside a valid Sec-WebSocket-Protocol token", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "gvoice", provider: "grok", style: "openai" });
    const res = await fetch(`http://127.0.0.1:${g.port}/gvoice/xai/v1/realtime?token=${encodeURIComponent(token.value)}`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
        "sec-websocket-protocol": `xai-client-secret.${token.value}, realtime`,
      },
    });
    expect(res.status).toBe(401);
    expect(upgrades).toHaveLength(0);
  });

  test("logRealtimeUpgrade emits real provider and route for grok:realtime, grok:stt and grok:tts", async () => {
    const { logRealtimeUpgrade } = await import("../../src/gateway/realtime-proxy.ts");
    const lines: Array<Record<string, unknown>> = [];
    for (const route of ["grok:realtime", "grok:stt", "grok:tts"]) {
      lines.length = 0;
      logRealtimeUpgrade(
        (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
        { kind: "realtime", upstream: {} as WebSocket, app: "gvoice", provider: "grok", route, identity: "id1", closed: false },
        true,
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]!.provider).toBe("grok");
      expect(lines[0]!.reason).toBe(route);
      expect(lines[0]!.http).toBe(101);
    }
  });
});
