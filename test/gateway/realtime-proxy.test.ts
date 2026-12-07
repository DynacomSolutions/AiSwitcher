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
    realtimeConnect: over.realtimeConnect ?? ((url, headers, protocols) => {
      // Fake ChatGPT: the wss URL of ChatGPT is mapped to the local server, the path and query kept.
      const u = new URL(url);
      expect(u.host).toBe("chatgpt.com");
      return new WebSocket(`ws://127.0.0.1:${chatgpt.port}${u.pathname}${u.search}`, { headers, ...(protocols.length > 0 ? { protocols } : {}) } as never);
    }),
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

  test("browser WebSocket auth via Sec-WebSocket-Protocol strips the token upstream and never echoes it in 101", async () => {
    chatgpt.stop(true);
    const upstreamProtocols: Array<string | null> = [];
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const offered = req.headers.get("sec-websocket-protocol");
        upstreamProtocols.push(offered);
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        const proto = offered?.split(",")[0]?.trim();
        return srv.upgrade(req, { data: undefined, ...(proto ? { headers: { "sec-websocket-protocol": proto } } : {}) } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        message(ws, data) {
          ws.send(typeof data === "string" ? `echo:${data}` : data);
        },
      },
    });
    const token = { value: "" };
    const g = await boot(token);
    for (const offer of [
      ["realtime", `openai-insecure-api-key.${token.value}`],
      ["realtime", token.value],
    ]) {
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const sock = new WebSocket(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, offer);
        sock.onopen = () => resolve(sock);
        sock.onerror = () => reject(new Error("ws error"));
      });
      expect(ws.protocol).toBe("realtime");
      expect(upstreamProtocols.at(-1)).toBe("realtime");
      ws.close();
    }
    // Invalid subprotocol token is rejected with 401.
    const bad = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
        "sec-websocket-protocol": "realtime, openai-insecure-api-key.aisg_badtoken_SYNTHETIC_FIXTURE",
      },
    });
    expect(bad.status).toBe(401);
  });

  test("strips browser Origin, Referer, and Sec-Fetch-* headers before dialing upstream", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/realtime`, {
      authorization: `Bearer ${token.value}`,
      origin: "https://app.example.com",
      referer: "https://app.example.com/voice",
      "sec-fetch-mode": "websocket",
    });
    ws.close();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("origin")).toBeNull();
    expect(upgrades[0]!.headers.get("referer")).toBeNull();
    expect(upgrades[0]!.headers.get("sec-fetch-mode")).toBeNull();
  });

  test("pinned app: 401 handshake runs 1 locked refreshAfter401 retry and succeeds", async () => {
    const FRESH_LOGIN = ["fresh", "login", "SYNTHETIC_FIXTURE"].join("-");
    chatgpt.stop(true);
    let attempts = 0;
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        attempts += 1;
        if (req.headers.get("authorization") !== `Bearer ${FRESH_LOGIN}`) return new Response("expired", { status: 401 });
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        message(ws, data) {
          ws.send(`ok:${String(data)}`);
        },
      },
    });
    let refreshCount = 0;
    const token = { value: "" };
    const g = await boot(token, { target: { kind: "pin", identity: "id1" } }, {
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN, accountId: "acct-member" }),
        refreshAfter401: async (_p: string, identity: string) => {
          refreshCount += 1;
          return { identity, accessToken: FRESH_LOGIN, accountId: "acct-member" };
        },
      } as unknown as GatewayHooks["creds"],
    });
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    const got = new Promise<string>((r) => (ws.onmessage = (e) => r(String(e.data))));
    ws.send("ping");
    expect(await got).toBe("ok:ping");
    ws.close();
    expect(refreshCount).toBe(1);
    expect(attempts).toBe(2);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${FRESH_LOGIN}`);
  });

  test("pool app: fails over to the next healthy member when the first member handshake fails", async () => {
    const SECOND_LOGIN = ["second", "member", "SYNTHETIC_FIXTURE"].join("-");
    chatgpt.stop(true);
    const triedAuth: string[] = [];
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const auth = req.headers.get("authorization") ?? "";
        triedAuth.push(auth);
        if (auth !== `Bearer ${SECOND_LOGIN}`) return new Response("expired", { status: 401 });
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        message(ws, data) {
          ws.send(`failover:${String(data)}`);
        },
      },
    });
    const token = { value: "" };
    const g = await boot(token, { target: { kind: "pool" } }, {
      poolMembers: async () => ["id1", "id2"],
      creds: {
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: identity === "id1" ? MEMBER_LOGIN : SECOND_LOGIN,
          accountId: `acct-${identity}`,
        }),
        refreshAfter401: async () => {
          throw new Error("refresh failed");
        },
      } as unknown as GatewayHooks["creds"],
    });
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    const got = new Promise<string>((r) => (ws.onmessage = (e) => r(String(e.data))));
    ws.send("hello");
    expect(await got).toBe("failover:hello");
    ws.close();
    expect(triedAuth).toEqual([`Bearer ${MEMBER_LOGIN}`, `Bearer ${SECOND_LOGIN}`]);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("chatgpt-account-id")).toBe("acct-id2");
  });

  test("passively meters session.created and response.done into gateway_usage without logging audio", async () => {
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ type: "session.created", session: { id: "sess_1", model: "gpt-realtime-1.5" } }));
          ws.send(JSON.stringify({
            type: "response.done",
            response: {
              id: "resp_1",
              status: "completed",
              usage: {
                total_tokens: 1500,
                input_tokens: 1000,
                output_tokens: 500,
                input_token_details: { cached_tokens: 200, text_tokens: 100, audio_tokens: 900 },
                output_token_details: { text_tokens: 50, audio_tokens: 450 },
              },
            },
          }));
        },
        message() {},
      },
    });
    const recordedRows: Array<import("../../src/gateway/types.ts").UsageRow> = [];
    const origAppend = store.appendUsage.bind(store);
    store.appendUsage = async (rows) => {
      recordedRows.push(...rows);
      await origAppend(rows);
    };
    const token = { value: "" };
    const g = await boot(token, {}, { ledger: { max: 1, flushMs: 50 } });
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    const frames: string[] = [];
    await new Promise<void>((resolve) => {
      ws.onmessage = (e) => {
        frames.push(String(e.data));
        if (frames.length === 2) resolve();
      };
    });
    ws.close();
    const deadline = Date.now() + 3000;
    while (recordedRows.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(recordedRows).toHaveLength(1);
    expect(recordedRows[0]).toMatchObject({
      app: "voice",
      provider: "codex",
      identity: "id1",
      model: "gpt-realtime-1.5",
      inputTokens: 800,
      cacheReadTokens: 200,
      outputTokens: 500,
      cacheWriteTokens: 0,
      status: "ok",
      httpStatus: 200,
      streamed: true,
      stopReason: "completed",
      routeKind: "model",
    });
    expect(recordedRows[0]!.estCostUsd).toBeGreaterThan(0);
  });

  test("101 response never leaks gateway token for credential-only, credential-first, bare prefix, or no-upstream-protocol handshakes", async () => {
    const rawUpgradeHeaders = async (port: number, path: string, headers: Record<string, string>): Promise<string> => {
      const { connect } = await import("node:net");
      return new Promise((resolve, reject) => {
        const sock = connect(port, "127.0.0.1");
        let buf = "";
        sock.on("connect", () => {
          const lines = [
            `GET ${path} HTTP/1.1`,
            `Host: 127.0.0.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Version: 13",
            `Sec-WebSocket-Key: ${WS_KEY}`,
            ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
            "",
            "",
          ];
          sock.write(lines.join("\r\n"));
        });
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const end = buf.indexOf("\r\n\r\n");
          if (end !== -1) {
            sock.destroy();
            resolve(buf.slice(0, end));
          }
        });
        sock.on("error", reject);
      });
    };

    // Case 1: Upstream echoes the first offered subprotocol when offered, or none when none offered.
    chatgpt.stop(true);
    const upstreamProtocols: Array<string | null> = [];
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const offered = req.headers.get("sec-websocket-protocol");
        upstreamProtocols.push(offered);
        const proto = offered?.split(",")[0]?.trim();
        req.headers.delete("sec-websocket-protocol");
        return srv.upgrade(req, { data: undefined, ...(proto ? { headers: { "sec-websocket-protocol": proto } } : {}) } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });
    const token = { value: "" };
    const g = await boot(token);

    // Credential-only: ["openai-insecure-api-key.<tok>"] -> 101 must NOT echo the token or any Sec-WebSocket-Protocol.
    const credOnly = await rawUpgradeHeaders(g.port, "/voice/v1/realtime", {
      "Sec-WebSocket-Protocol": `openai-insecure-api-key.${token.value}`,
    });
    expect(credOnly).toContain("101 ");
    expect(credOnly).not.toContain(token.value);
    expect(credOnly.toLowerCase()).not.toContain("sec-websocket-protocol:");
    expect(upstreamProtocols.at(-1)).toBeNull();

    // Credential-first: ["openai-insecure-api-key.<tok>", "realtime"] -> 101 echoes only "realtime", never the token.
    const credFirst = await rawUpgradeHeaders(g.port, "/voice/v1/realtime", {
      "Sec-WebSocket-Protocol": `openai-insecure-api-key.${token.value}, realtime`,
    });
    expect(credFirst).toContain("101 ");
    expect(credFirst).not.toContain(token.value);
    expect(credFirst.toLowerCase()).toContain("sec-websocket-protocol: realtime");
    expect(upstreamProtocols.at(-1)).toBe("realtime");

    // Bare "openai-insecure-api-key." prefix is stripped too.
    const barePrefix = await rawUpgradeHeaders(g.port, "/voice/v1/realtime", {
      Authorization: `Bearer ${token.value}`,
      "Sec-WebSocket-Protocol": "openai-insecure-api-key., realtime",
    });
    expect(barePrefix).toContain("101 ");
    expect(barePrefix.toLowerCase()).not.toContain("openai-insecure-api-key");
    expect(barePrefix.toLowerCase()).toContain("sec-websocket-protocol: realtime");
    expect(upstreamProtocols.at(-1)).toBe("realtime");

    // No-upstream-protocol: upstream opens with empty ws.protocol ("") -> falls back to safe protocols[0] ("realtime") or none for credential-only, never leaking the token.
    const fakeEmptyProtoWs = (): WebSocket => {
      const et = new EventTarget();
      queueMicrotask(() => et.dispatchEvent(new Event("open")));
      return Object.assign(et, { binaryType: "arraybuffer", protocol: "", readyState: WebSocket.OPEN, send() {}, close() {} }) as unknown as WebSocket;
    };
    const token2 = { value: "" };
    const g2 = await boot(token2, { name: "voice2" }, { realtimeConnect: () => fakeEmptyProtoWs() });
    // Note: boot() uses codexApp.name for token; add a token for voice2 directly.
    const t2 = generateToken();
    await store.addToken({ app: "voice2", prefix: t2.prefix, hash: t2.hash, createdAt: codexApp.createdAt });

    const noProtoWithSafe = await rawUpgradeHeaders(g2.port, "/voice2/v1/realtime", {
      "Sec-WebSocket-Protocol": `openai-insecure-api-key.${t2.token}, realtime`,
    });
    expect(noProtoWithSafe).toContain("101 ");
    expect(noProtoWithSafe).not.toContain(t2.token);
    expect(noProtoWithSafe.toLowerCase()).toContain("sec-websocket-protocol: realtime");

    const noProtoCredOnly = await rawUpgradeHeaders(g2.port, "/voice2/v1/realtime", {
      "Sec-WebSocket-Protocol": `openai-insecure-api-key.${t2.token}`,
    });
    expect(noProtoCredOnly).toContain("101 ");
    expect(noProtoCredOnly).not.toContain(t2.token);
    expect(noProtoCredOnly.toLowerCase()).not.toContain("sec-websocket-protocol:");
  });

  test("refreshAfter401 failure logs once (no duplicate realtime_handshake_failed) and sanitises https query strings", async () => {
    const { prepareRealtime } = await import("../../src/gateway/realtime-proxy.ts");
    const token = { value: "" };
    await store.putApp({ ...codexApp });
    const t = generateToken();
    token.value = t.token;
    await store.addToken({ app: codexApp.name, prefix: t.prefix, hash: t.hash, createdAt: codexApp.createdAt });

    const logs: Array<Record<string, unknown>> = [];
    const deps = {
      store,
      ledger: { push() {} } as never,
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN, accountId: "acct-member" }),
        refreshAfter401: async () => {
          throw new Error("refresh exploded");
        },
      } as never,
      usageFor: async () => undefined,
      poolMembers: async () => ["id1"],
      fetch,
      now: () => new Date("2026-12-08T00:00:00Z"),
      metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
    };

    // 401 followed by refreshAfter401 throw -> exactly 2 realtime_handshake_failed entries (refresh + abort), not 3.
    const req401 = new Request("http://127.0.0.1/voice/v1/realtime", {
      headers: { upgrade: "websocket", authorization: `Bearer ${token.value}` },
    });
    const fake401Ws = (): WebSocket => {
      const et = new EventTarget();
      queueMicrotask(() => {
        const ev = new Event("error");
        (ev as unknown as { message: string }).message = "Expected 101 status code: 401";
        et.dispatchEvent(ev);
      });
      return Object.assign(et, { binaryType: "arraybuffer", close() {} }) as unknown as WebSocket;
    };
    const res401 = await prepareRealtime(req401, deps, (line) => logs.push(JSON.parse(line) as Record<string, unknown>), {
      connect: () => fake401Ws(),
    });
    expect(res401.kind).toBe("refused");
    const hsLogs = logs.filter((l) => l.event === "realtime_handshake_failed");
    expect(hsLogs).toHaveLength(2);
    expect(hsLogs[0]).toMatchObject({ action: "refresh", upstreamStatus: 401 });
    expect(hsLogs[1]).toMatchObject({ action: "abort", reason: "refresh_failed", upstreamStatus: 401 });

    // https:// query strings are stripped in sanitiseHandshakeDetail.
    logs.length = 0;
    const resHttps = await prepareRealtime(req401, deps, (line) => logs.push(JSON.parse(line) as Record<string, unknown>), {
      connect: () => {
        throw new Error("dial failed at https://chatgpt.com/backend-api/codex/v1/realtime?token=secret_value_123");
      },
    });
    expect(resHttps.kind).toBe("refused");
    const errLog = logs.find((l) => l.event === "realtime_handshake_failed");
    expect(errLog?.detail).toContain("https://chatgpt.com/backend-api/codex/v1/realtime");
    expect(String(errLog?.detail ?? "")).not.toContain("secret_value_123");
  });

  test("passively meters response.done with plural input_tokens_details.cached_tokens", async () => {
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({
            type: "response.done",
            response: {
              id: "resp_plural",
              model: "gpt-realtime-1.5",
              status: "completed",
              usage: {
                input_tokens: 1000,
                output_tokens: 250,
                input_tokens_details: { cached_tokens: 150 },
              },
            },
          }));
        },
        message() {},
      },
    });
    const recordedRows: Array<import("../../src/gateway/types.ts").UsageRow> = [];
    const origAppend = store.appendUsage.bind(store);
    store.appendUsage = async (rows) => {
      recordedRows.push(...rows);
      await origAppend(rows);
    };
    const token = { value: "" };
    const g = await boot(token, {}, { ledger: { max: 1, flushMs: 50 } });
    const ws = await open(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { authorization: `Bearer ${token.value}` });
    await new Promise<void>((resolve) => {
      ws.onmessage = () => resolve();
    });
    ws.close();
    const deadline = Date.now() + 3000;
    while (recordedRows.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(recordedRows).toHaveLength(1);
    expect(recordedRows[0]).toMatchObject({
      model: "gpt-realtime-1.5",
      inputTokens: 850,
      cacheReadTokens: 150,
      outputTokens: 250,
    });
  });
});
