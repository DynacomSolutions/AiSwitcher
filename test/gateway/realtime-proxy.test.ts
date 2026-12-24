import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearClaudeOrgUuidCache } from "../../src/gateway/realtime-proxy.ts";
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
  namespace: "agents", consumer: "agents",
  provider: "codex",
  style: "openai",
  target: { kind: "pin", identity: "id1" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

beforeEach(() => {
  clearClaudeOrgUuidCache();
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
    realtimeConnect: over.realtimeConnect ?? ((url, headers, protocols) => {
      // Fake upstream: map chatgpt.com, api.x.ai, api.anthropic.com or PersonaPlex cluster service to the local server, keeping path and query.
      const u = new URL(url);
      expect(["chatgpt.com", "api.x.ai", "api.anthropic.com", "personaplex.local-llm.svc.cluster.local:8998"]).toContain(u.host);
      return new WebSocket(`ws://127.0.0.1:${chatgpt.port}${u.pathname}${u.search}`, { headers: { ...headers, "x-test-host": u.host }, ...(protocols.length > 0 ? { protocols } : {}) } as never);
    }),
  };
  const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals: false }, hooks);
  gateways.push(g);
  const end = Date.now() + 3000;
  while (!g.ready() && Date.now() < end) await Bun.sleep(10);
  return g;
}

const defaultCliUaFor = (url: string): string | undefined => {
  if (/\/cvoice/.test(url)) return "claude-cli/2.1.321 (external, cli)";
  if (/\/gvoice/.test(url)) return "grok-shell/1.0.79 (linux; x86_64)";
  if (/\/voice/.test(url)) return "codex_cli_rs/0.167.0 (Linux)";
  return undefined;
};

const open = (url: string, headers: Record<string, string>): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const hasUa = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent");
    const defaultUa = hasUa ? undefined : defaultCliUaFor(url);
    const merged = defaultUa ? { "user-agent": defaultUa, ...headers } : headers;
    const ws = new WebSocket(url, { headers: merged } as never);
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
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, "user-agent": "codex_cli_rs/0.167.0", authorization: `Bearer ${token.value}` } });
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
    const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, "user-agent": "codex_cli_rs/0.167.0", authorization: `Bearer ${token.value}` } });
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
      const res = await fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, "user-agent": "codex_cli_rs/0.167.0", authorization: `Bearer ${token.value}` } });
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
    const pending = fetch(`http://127.0.0.1:${g.port}/voice/v1/realtime`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": WS_KEY, "user-agent": "codex_cli_rs/0.167.0", authorization: `Bearer ${token.value}` } }).then((r) => r.status, () => 0);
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
        const sock = new WebSocket(`ws://127.0.0.1:${g.port}/voice/v1/realtime`, { protocols: offer, headers: { "user-agent": "codex_cli_rs/0.167.0" } } as never);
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
            "User-Agent: codex_cli_rs/0.167.0",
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
      headers: { upgrade: "websocket", "user-agent": "codex_cli_rs/0.167.0", authorization: `Bearer ${token.value}` },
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
          "user-agent": "grok-shell/1.0.79 (linux; x86_64)",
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
        "user-agent": "grok-shell/1.0.79 (linux; x86_64)",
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

describe("Claude voice websockets", () => {
  test("upgrades /api/ws/voice/webrtc and /api/ws/speech_to_text/voice_stream via claude-client-secret.<token> with Bearer and anthropic-beta", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "cvoice", provider: "claude", style: "anthropic" });
    for (const [label, path, wantPath, offered, expectUpstreamProto, expect101Proto] of [
      ["webrtc with claude-client-secret", "/api/ws/voice/webrtc?session=abc", "/api/ws/voice/webrtc?session=abc", `claude-client-secret.${token.value}`, [], `claude-client-secret.${token.value}`],
      ["webrtc with extra protocol", "/api/ws/voice/webrtc", "/api/ws/voice/webrtc", `claude-client-secret.${token.value}, voice-v1`, ["voice-v1"], "voice-v1"],
      ["stt voice_stream with bare token", "/api/ws/speech_to_text/voice_stream?encoding=linear16", "/api/ws/speech_to_text/voice_stream?encoding=linear16", token.value, [], null],
    ] as const) {
      upgrades.length = 0;
      const res = await fetch(`http://127.0.0.1:${g.port}/cvoice${path}`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-version": "13",
          "sec-websocket-key": WS_KEY,
          "sec-websocket-protocol": offered,
          "anthropic-beta": "custom-beta-1",
          "user-agent": "claude-cli/2.1.321 (external, cli)",
        },
      });
      expect(res.status, label).toBe(101);
      expect(res.headers.get("sec-websocket-protocol"), label).toBe(expect101Proto);
      expect(upgrades, label).toHaveLength(1);
      expect(upgrades[0]!.headers.get("x-test-host"), label).toBe("api.anthropic.com");
      expect(upgrades[0]!.path, label).toBe(wantPath);
      expect(upgrades[0]!.headers.get("authorization"), label).toBe(`Bearer ${MEMBER_LOGIN}`);
      expect(upgrades[0]!.headers.get("anthropic-version"), label).toBe("2023-06-01");
      expect(upgrades[0]!.headers.get("x-app"), label).toBe("cli");
      expect(upgrades[0]!.headers.get("user-agent") ?? "", label).toMatch(/^claude-cli\//);
      const betas = (upgrades[0]!.headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim());
      expect(betas, label).toContain("oauth-2025-04-20");
      expect(betas, label).toContain("custom-beta-1");
      expect(upgrades[0]!.protocols, label).toEqual([...expectUpstreamProto]);
      expect(JSON.stringify([...upgrades[0]!.headers.entries()]), label).not.toContain(token.value);
      expect(JSON.stringify([...upgrades[0]!.headers.entries()]), label).not.toContain("claude-client-secret");
    }
  });

  test("401 refresh retries with refreshed Claude OAuth token and pool failover switches member", async () => {
    const staleToken = ["claude", "stale", "SYNTHETIC_FIXTURE"].join("-");
    const freshToken = ["claude", "fresh", "SYNTHETIC_FIXTURE"].join("-");
    const secondMemberToken = ["claude", "member2", "SYNTHETIC_FIXTURE"].join("-");

    // Case 1: 401 on first dial -> refreshAfter401 -> succeeds on second dial.
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (req.headers.get("authorization") === `Bearer ${staleToken}`) {
          return new Response("expired", { status: 401 });
        }
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });
    let refreshedCount = 0;
    const token1 = { value: "" };
    const g1 = await boot(
      token1,
      { name: "cvoice-refresh", provider: "claude", style: "anthropic" },
      {
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: staleToken }),
          refreshAfter401: async (_p: string, identity: string) => {
            refreshedCount += 1;
            return { identity, accessToken: freshToken };
          },
        } as unknown as GatewayHooks["creds"],
      },
    );
    const ws1 = await open(`ws://127.0.0.1:${g1.port}/cvoice-refresh/api/ws/voice/webrtc`, {
      authorization: `Bearer ${token1.value}`,
    });
    ws1.close();
    expect(refreshedCount).toBe(1);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${freshToken}`);
    expect(upgrades[0]!.headers.get("anthropic-beta")).toContain("oauth-2025-04-20");

    // Case 2: pool failover when member m1 fails with 503 -> dials member m2 and succeeds.
    upgrades.length = 0;
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (req.headers.get("authorization") === `Bearer ${staleToken}`) {
          return new Response("unavailable", { status: 503 });
        }
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });
    const token2 = { value: "" };
    const g2 = await boot(
      token2,
      { name: "cvoice-pool", provider: "claude", style: "anthropic", target: { kind: "pool" } },
      {
        poolMembers: async () => ["m1", "m2"],
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: identity === "m1" ? staleToken : secondMemberToken }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: staleToken }),
        } as unknown as GatewayHooks["creds"],
      },
    );
    const ws2 = await open(`ws://127.0.0.1:${g2.port}/cvoice-pool/api/ws/voice/webrtc`, {
      authorization: `Bearer ${token2.value}`,
    });
    ws2.close();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${secondMemberToken}`);
  });

  test("prioritises Claude pool members with user:voice scope ahead of 6+ members lacking it on /api/ws/voice/webrtc", async () => {
    const dialedTokens: string[] = [];
    const voiceMemberToken = ["claude", "voice", "m7", "SYNTHETIC_FIXTURE"].join("-");
    const tokenFor = (identity: string) =>
      identity === "m7" ? voiceMemberToken : ["claude", "novoice", identity, "SYNTHETIC_FIXTURE"].join("-");

    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const auth = req.headers.get("authorization") ?? "";
        dialedTokens.push(auth);
        if (auth !== `Bearer ${voiceMemberToken}`) {
          return new Response("missing user:voice scope", { status: 403 });
        }
        upgrades.push({ path: new URL(req.url).pathname + new URL(req.url).search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });

    const token = { value: "" };
    const g = await boot(
      token,
      { name: "cvoice-scope", provider: "claude", style: "anthropic", target: { kind: "pool" } },
      {
        poolMembers: async () => ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: tokenFor(identity),
            scopes: identity === "m7" ? ["user:inference", "user:profile", "user:voice"] : ["user:inference", "user:profile"],
          }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: tokenFor(identity) }),
        } as unknown as GatewayHooks["creds"],
      },
    );

    const ws = await open(`ws://127.0.0.1:${g.port}/cvoice-scope/api/ws/voice/webrtc`, {
      authorization: `Bearer ${token.value}`,
    });
    ws.close();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${voiceMemberToken}`);
    expect(dialedTokens).toEqual([`Bearer ${voiceMemberToken}`]);
  });

  test("preserves existing pool order on /api/ws/voice/webrtc when no Claude member reports user:voice", async () => {
    const firstToken = ["claude", "unknown", "m1", "SYNTHETIC_FIXTURE"].join("-");
    const secondToken = ["claude", "unknown", "m2", "SYNTHETIC_FIXTURE"].join("-");

    const token = { value: "" };
    const g = await boot(
      token,
      { name: "cvoice-noscope", provider: "claude", style: "anthropic", target: { kind: "pool" } },
      {
        poolMembers: async () => ["m1", "m2"],
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: identity === "m1" ? firstToken : secondToken,
          }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: firstToken }),
        } as unknown as GatewayHooks["creds"],
      },
    );

    const ws = await open(`ws://127.0.0.1:${g.port}/cvoice-noscope/api/ws/voice/webrtc`, {
      authorization: `Bearer ${token.value}`,
    });
    ws.close();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("authorization")).toBe(`Bearer ${firstToken}`);
  });

  test("logs hasVoiceScope boolean/null on realtime_handshake_failed for Claude without leaking tokens", async () => {
    const { prepareRealtime } = await import("../../src/gateway/realtime-proxy.ts");
    const memberTokens: Record<string, string> = {
      mVoice: ["claude", "voice", "SYNTHETIC_FIXTURE"].join("-"),
      mNoVoice: ["claude", "novoice", "SYNTHETIC_FIXTURE"].join("-"),
      mUnknown: ["claude", "unknown", "SYNTHETIC_FIXTURE"].join("-"),
    };

    const appRecord = {
      ...codexApp,
      name: "cvoice-403",
      provider: "claude" as const,
      style: "anthropic" as const,
      target: { kind: "pool" as const },
    };
    await store.putApp(appRecord);
    const t = generateToken();
    await store.addToken({ app: appRecord.name, prefix: t.prefix, hash: t.hash, createdAt: appRecord.createdAt });

    const logs: string[] = [];
    const deps = {
      store,
      ledger: { push() {} } as never,
      creds: {
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: memberTokens[identity]!,
          ...(identity === "mVoice"
            ? { scopes: ["user:inference", "user:voice"] }
            : identity === "mNoVoice"
              ? { scopes: ["user:inference", "user:profile"] }
              : {}),
        }),
        refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: memberTokens[identity]! }),
      } as never,
      usageFor: async () => undefined,
      poolMembers: async () => ["mVoice", "mNoVoice", "mUnknown"],
      fetch,
      now: () => new Date("2026-12-08T00:00:00Z"),
      metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
    };

    const req403 = new Request("http://127.0.0.1/cvoice-403/api/ws/voice/webrtc", {
      headers: {
        upgrade: "websocket",
        authorization: `Bearer ${t.token}`,
        "user-agent": "claude-cli/2.1.321 (external, cli)",
      },
    });
    const fake403Ws = (): WebSocket => {
      const et = new EventTarget();
      queueMicrotask(() => {
        const ev = new Event("error");
        (ev as unknown as { message: string }).message = "Expected 101 status code: 403";
        et.dispatchEvent(ev);
      });
      return Object.assign(et, { binaryType: "arraybuffer", close() {} }) as unknown as WebSocket;
    };

    const res = await prepareRealtime(req403, deps, (line) => logs.push(line), {
      connect: () => fake403Ws(),
    });
    expect(res.kind).toBe("refused");

    const failureEvents = logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter((ev): ev is Record<string, unknown> => ev?.event === "realtime_handshake_failed");

    expect(failureEvents).toHaveLength(3);
    const byIdentity = new Map(failureEvents.map((ev) => [ev.identity, ev]));
    expect(byIdentity.get("mVoice")?.hasVoiceScope).toBe(true);
    expect(byIdentity.get("mVoice")?.upstreamStatus).toBe(403);
    expect(byIdentity.get("mNoVoice")?.hasVoiceScope).toBe(false);
    expect(byIdentity.get("mUnknown")?.hasVoiceScope).toBeNull();
    const joinedLogs = logs.join("\n");
    for (const secret of Object.values(memberTokens)) {
      expect(joinedLogs).not.toContain(secret);
    }
  });

  test("passively meters Claude message_sse usage (including 1h cache write) without logging transcripts", async () => {
    const secretTranscript = "CONFIDENTIAL_VOICE_TRANSCRIPT_DO_NOT_LOG";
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
            type: "session_server_initialized",
            voice_model: "claude-sonnet-4-6",
          }));
          ws.send(JSON.stringify({
            type: "message_sse",
            data: {
              type: "message_delta",
              text: secretTranscript,
              delta: { stop_reason: "end_turn" },
              usage: {
                input_tokens: 400,
                output_tokens: 120,
                cache_read_input_tokens: 2000,
                cache_creation_input_tokens: 500,
                cache_creation: {
                  ephemeral_1h_input_tokens: 300,
                },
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
    const logs: string[] = [];
    const origInfo = console.info;
    console.info = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      const token = { value: "" };
      const g = await boot(
        token,
        { name: "cvoice-meter", provider: "claude", style: "anthropic" },
        { ledger: { max: 1, flushMs: 50 } },
      );
      const ws = await open(`ws://127.0.0.1:${g.port}/cvoice-meter/api/ws/voice/webrtc`, {
        authorization: `Bearer ${token.value}`,
      });
      let frames = 0;
      await new Promise<void>((resolve) => {
        ws.onmessage = () => {
          frames += 1;
          if (frames >= 2) resolve();
        };
      });
      ws.close();
      const deadline = Date.now() + 3000;
      while (recordedRows.length === 0 && Date.now() < deadline) await Bun.sleep(20);
      expect(recordedRows).toHaveLength(1);
      expect(recordedRows[0]).toMatchObject({
        app: "cvoice-meter",
        provider: "claude",
        model: "claude-sonnet-4-6",
        inputTokens: 400,
        outputTokens: 120,
        cacheReadTokens: 2000,
        cacheWriteTokens: 500,
        cacheWrite1hTokens: 300,
        stopReason: "end_turn",
        routeKind: "model",
      });
      expect(recordedRows[0]!.estCostUsd).toBeGreaterThan(0);
      expect(logs.join("\n")).not.toContain(secretTranscript);
      expect(JSON.stringify(recordedRows)).not.toContain(secretTranscript);
    } finally {
      console.info = origInfo;
    }
  });

  test("echoes claude-client-secret.<token> for sole subprotocol browser WebSocket client without sending it upstream", async () => {
    const token = { value: "" };
    const g = await boot(token, { name: "cvoice-subproto", provider: "claude", style: "anthropic" });
    const offered = `claude-client-secret.${token.value}`;
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${g.port}/cvoice-subproto/api/ws/voice/webrtc`, { protocols: [offered], headers: { "user-agent": "claude-cli/2.1.321 (external, cli)" } } as never);
      sock.onopen = () => resolve(sock);
      sock.onerror = () => reject(new Error("ws error"));
    });
    expect(ws.protocol).toBe(offered);
    ws.close();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.protocols).toEqual([]);
    expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain(token.value);
    expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain("claude-client-secret");
  });

  test("realtimeUpstreamHeaders strips browser sec-ch-ua* client-hint headers", async () => {
    const { realtimeUpstreamHeaders } = await import("../../src/gateway/realtime-proxy.ts");
    const { adapterFor } = await import("../../src/gateway/providers/index.ts");
    const adapter = adapterFor("claude");
    const incoming = new Headers({
      "sec-ch-ua": '"Chromium";v="140", "Not=A?Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Linux"',
      "sec-ch-ua-full-version-list": '"Chromium";v="140.0"',
      "sec-fetch-mode": "websocket",
      "anthropic-beta": "custom-beta-1",
    });
    const out = realtimeUpstreamHeaders(adapter, { identity: "id1", accessToken: MEMBER_LOGIN }, incoming);
    expect(out["sec-ch-ua"]).toBeUndefined();
    expect(out["sec-ch-ua-mobile"]).toBeUndefined();
    expect(out["sec-ch-ua-platform"]).toBeUndefined();
    expect(out["sec-ch-ua-full-version-list"]).toBeUndefined();
    expect(out["sec-fetch-mode"]).toBeUndefined();
    expect(out["anthropic-version"]).toBe("2023-06-01");
    expect(out["x-app"]).toBe("cli");
    expect(out["user-agent"]).toBeUndefined();
  });

  test("probeClaude403Detail ignores 404 non-upgrade responses and only returns 403/401 details", async () => {
    const { probeClaude403Detail } = await import("../../src/gateway/realtime-proxy.ts");
    const url = "wss://api.anthropic.com/api/ws/voice/webrtc";
    const headers = { authorization: `Bearer ${MEMBER_LOGIN}` };

    const notFoundDetail = await probeClaude403Detail(
      url,
      headers,
      (async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not found" } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    );
    expect(notFoundDetail).toBeUndefined();

    const forbiddenDetail = await probeClaude403Detail(
      url,
      headers,
      (async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "permission_error", message: "missing user:voice scope" } }), {
          status: 403,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    );
    expect(forbiddenDetail).toContain("missing user:voice scope");

    const unauthDetail = await probeClaude403Detail(
      url,
      headers,
      (async () =>
        new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid bearer token" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    );
    expect(unauthDetail).toContain("invalid bearer token");
  });

  test("resolves Claude organization UUID, rewrites bare /api/ws/voice/webrtc to /app/organizations/<orgUuid>/agent_chat with query preservation, falls back on 404, and reuses cache", async () => {
    const { resolveClaudeOrganizationUuid, clearClaudeOrgUuidCache, isClaudeVoiceWebrtcPath } = await import("../../src/gateway/realtime-proxy.ts");
    clearClaudeOrgUuidCache();

    const orgUuid = "org_11112222-3333-4444-5555-666677778888";
    expect(isClaudeVoiceWebrtcPath("wss://api.anthropic.com/api/ws/voice/webrtc")).toBe(true);
    expect(isClaudeVoiceWebrtcPath(`wss://api.anthropic.com/api/ws/voice/webrtc/organizations/${orgUuid}`)).toBe(true);
    expect(isClaudeVoiceWebrtcPath(`wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/${orgUuid}`)).toBe(true);
    expect(isClaudeVoiceWebrtcPath(`wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat`)).toBe(true);
    expect(isClaudeVoiceWebrtcPath("wss://api.anthropic.com/api/ws/speech_to_text/voice_stream")).toBe(false);

    const profileCalls: Array<{ url: string; auth: string | null; beta: string | null }> = [];
    const profileFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const h = new Headers(init?.headers);
      profileCalls.push({ url, auth: h.get("authorization"), beta: h.get("anthropic-beta") });
      return Response.json({ organization: { uuid: orgUuid } });
    }) as unknown as typeof fetch;

    // Direct helper check + cache reuse
    const first = await resolveClaudeOrganizationUuid("id-direct", { identity: "id-direct", accessToken: MEMBER_LOGIN }, {}, profileFetch);
    const second = await resolveClaudeOrganizationUuid("id-direct", { identity: "id-direct", accessToken: MEMBER_LOGIN }, {}, profileFetch);
    expect(first).toBe(orgUuid);
    expect(second).toBe(orgUuid);
    expect(profileCalls).toHaveLength(1);
    expect(profileCalls[0]).toEqual({
      url: "https://api.anthropic.com/api/oauth/profile",
      auth: `Bearer ${MEMBER_LOGIN}`,
      beta: "oauth-2025-04-20",
    });

    // End-to-end: primary /app/organizations/<orgUuid>/agent_chat succeeds and preserves query params
    profileCalls.length = 0;
    clearClaudeOrgUuidCache();
    const dialedPaths: string[] = [];
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const u = new URL(req.url);
        dialedPaths.push(u.pathname + u.search);
        upgrades.push({ path: u.pathname + u.search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });

    const token1 = { value: "" };
    const g1 = await boot(
      token1,
      { name: "cvoice-org", provider: "claude", style: "anthropic" },
      { fetch: profileFetch },
    );
    const ws1 = await open(`ws://127.0.0.1:${g1.port}/cvoice-org/api/ws/voice/webrtc?voice=buttery&tts_speed=1.00`, {
      authorization: `Bearer ${token1.value}`,
    });
    ws1.close();
    expect(dialedPaths).toEqual([`/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat?voice=buttery&tts_speed=1.00`]);
    expect(profileCalls).toHaveLength(1);

    // Second dial for the same identity reuses the cached org UUID (no second profile fetch)
    dialedPaths.length = 0;
    const ws1b = await open(`ws://127.0.0.1:${g1.port}/cvoice-org/api/ws/voice/webrtc?voice=airy`, {
      authorization: `Bearer ${token1.value}`,
    });
    ws1b.close();
    expect(dialedPaths).toEqual([`/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat?voice=airy`]);
    expect(profileCalls).toHaveLength(1);

    // Fallback: primary /app/organizations/<orgUuid>/agent_chat returns 404 -> retries /organizations/<orgUuid> then /app/organizations/<orgUuid> on the same member
    dialedPaths.length = 0;
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const u = new URL(req.url);
        dialedPaths.push(u.pathname + u.search);
        if (
          u.pathname === `/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat` ||
          u.pathname === `/api/ws/voice/webrtc/organizations/${orgUuid}`
        ) {
          return new Response("not found", { status: 404 });
        }
        upgrades.push({ path: u.pathname + u.search, headers: req.headers });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: { message() {} },
    });
    const ws2 = await open(`ws://127.0.0.1:${g1.port}/cvoice-org/api/ws/voice/webrtc?voice=glassy&connect_reason=initial`, {
      authorization: `Bearer ${token1.value}`,
    });
    ws2.close();
    expect(dialedPaths).toEqual([
      `/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat?voice=glassy&connect_reason=initial`,
      `/api/ws/voice/webrtc/organizations/${orgUuid}?voice=glassy&connect_reason=initial`,
      `/api/ws/voice/webrtc/app/organizations/${orgUuid}?voice=glassy&connect_reason=initial`,
    ]);

    // Direct /api/ws/voice/webrtc/app/organizations/<orgUuid>/agent_chat path also prioritises user:voice scope and logs claude:voice
    const { prepareRealtime } = await import("../../src/gateway/realtime-proxy.ts");
    const agentChatLogs: string[] = [];
    const agentChatDialed: Array<{ url: string; identity: string }> = [];
    const appAgentChat = {
      ...codexApp,
      name: "cvoice-agent-chat",
      provider: "claude" as const,
      style: "anthropic" as const,
      target: { kind: "pool" as const },
    };
    await store.putApp(appAgentChat);
    const tokAgentChat = generateToken();
    await store.addToken({ app: appAgentChat.name, prefix: tokAgentChat.prefix, hash: tokAgentChat.hash, createdAt: appAgentChat.createdAt });
    const reqAgentChat = new Request(`http://127.0.0.1/cvoice-agent-chat/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat?voice=mellow`, {
      headers: { upgrade: "websocket", "user-agent": "claude-cli/2.1.321 (external, cli)", authorization: `Bearer ${tokAgentChat.token}` },
    });
    const prepAgentChat = await prepareRealtime(
      reqAgentChat,
      {
        store,
        ledger: { push() {} } as never,
        creds: {
          scopesOf: async (_p: string, identity: string) =>
            identity === "id-voice-ready" ? ["user:inference", "user:voice"] : ["user:inference"],
          get: async (_p: string, identity: string) => ({ identity, accessToken: `${MEMBER_LOGIN}-${identity}` }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: `${MEMBER_LOGIN}-${identity}` }),
        } as never,
        usageFor: async () => undefined,
        poolMembers: async () => ["id-no-voice-1", "id-no-voice-2", "id-voice-ready"],
        fetch: (async () => new Response("unused", { status: 500 })) as unknown as typeof fetch,
        now: () => new Date("2026-12-08T00:00:00Z"),
        metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
      },
      (line) => agentChatLogs.push(line),
      {
        connect: (url, headers) => {
          const auth = headers["authorization"] ?? headers["Authorization"] ?? "";
          agentChatDialed.push({ url, identity: auth.replace(/^Bearer\s+/, "") });
          const et = new EventTarget();
          queueMicrotask(() => et.dispatchEvent(new Event("open")));
          return Object.assign(et, { binaryType: "arraybuffer", protocol: "", close() {} }) as unknown as WebSocket;
        },
      },
    );
    expect(prepAgentChat.kind).toBe("upgrade");
    if (prepAgentChat.kind === "upgrade" && prepAgentChat.session.kind === "realtime") {
      expect(prepAgentChat.session.identity).toBe("id-voice-ready");
      expect(prepAgentChat.session.route).toBe("claude:voice");
    }
    expect(agentChatDialed).toEqual([
      {
        url: `wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat?voice=mellow`,
        identity: `${MEMBER_LOGIN}-id-voice-ready`,
      },
    ]);

    // When org UUID resolution fails, falls back to bare path and logs orgResolved: false
    clearClaudeOrgUuidCache();
    const logs: string[] = [];
    const fallbackUrls: string[] = [];
    const appRecord = {
      ...codexApp,
      name: "cvoice-org-fail",
      provider: "claude" as const,
      style: "anthropic" as const,
      target: { kind: "pin" as const, identity: "id-org-fail" },
    };
    await store.putApp(appRecord);
    const tokFail = generateToken();
    await store.addToken({ app: appRecord.name, prefix: tokFail.prefix, hash: tokFail.hash, createdAt: appRecord.createdAt });
    const reqFallback = new Request("http://127.0.0.1/cvoice-org-fail/api/ws/voice/webrtc?voice=buttery", {
      headers: { upgrade: "websocket", "user-agent": "claude-cli/2.1.321 (external, cli)", authorization: `Bearer ${tokFail.token}` },
    });
    const prep = await prepareRealtime(
      reqFallback,
      {
        store,
        ledger: { push() {} } as never,
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN }),
        } as never,
        usageFor: async () => undefined,
        poolMembers: async () => ["id-org-fail"],
        fetch: (async () => new Response("error", { status: 500 })) as unknown as typeof fetch,
        now: () => new Date("2026-12-08T00:00:00Z"),
        metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
      },
      (line) => logs.push(line),
      {
        connect: (url) => {
          fallbackUrls.push(url);
          const et = new EventTarget();
          queueMicrotask(() => et.dispatchEvent(new Event("open")));
          return Object.assign(et, { binaryType: "arraybuffer", protocol: "", close() {} }) as unknown as WebSocket;
        },
      },
    );
    expect(prep.kind).toBe("upgrade");
    expect(fallbackUrls).toEqual(["wss://api.anthropic.com/api/ws/voice/webrtc?voice=buttery"]);
    expect(logs.some((line) => line.includes('"orgResolved":false'))).toBe(true);
  });

  test("prepareRealtime proxies /api/ws/text_to_speech/text_stream with query params, logs claude:tts, and prefers user:voice members for TTS and STT", async () => {
    const { isClaudeVoiceWebrtcPath, logRealtimeUpgrade, prepareRealtime } = await import("../../src/gateway/realtime-proxy.ts");
    expect(isClaudeVoiceWebrtcPath("wss://api.anthropic.com/api/ws/text_to_speech/text_stream")).toBe(false);

    const appRecord: GatewayApp = {
      ...codexApp,
      name: "cvoice-tts",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pool" },
    };
    await store.putApp(appRecord);
    const tok = generateToken();
    await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: appRecord.createdAt });

    const ttsQuery = "?output_format=pcm_24000&voice=buttery&tts_speed=1.15&organization_uuid=org_11112222-3333-4444-5555-666677778888";
    const dialed: Array<{ url: string; auth: string }> = [];
    const deps = {
      store,
      ledger: { push() {} } as never,
      creds: {
        scopesOf: async (_p: string, identity: string) =>
          identity === "id-voice-ready" ? ["user:inference", "user:voice"] : ["user:inference"],
        get: async (_p: string, identity: string) => ({ identity, accessToken: `${MEMBER_LOGIN}-${identity}` }),
        refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: `${MEMBER_LOGIN}-${identity}` }),
      } as never,
      usageFor: async () => undefined,
      poolMembers: async () => ["id-no-voice-1", "id-no-voice-2", "id-voice-ready"],
      fetch: (async () => new Response("unused", { status: 500 })) as unknown as typeof fetch,
      now: () => new Date("2026-12-19T00:00:00Z"),
      metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
    };

    const connect = (url: string, headers: Record<string, string>) => {
      dialed.push({ url, auth: headers["authorization"] ?? headers["Authorization"] ?? "" });
      const et = new EventTarget();
      queueMicrotask(() => et.dispatchEvent(new Event("open")));
      return Object.assign(et, { binaryType: "arraybuffer", protocol: "", close() {} }) as unknown as WebSocket;
    };

    const ttsReq = new Request(`http://127.0.0.1/cvoice-tts/api/ws/text_to_speech/text_stream${ttsQuery}`, {
      headers: { upgrade: "websocket", "user-agent": "claude-cli/2.1.321 (external, cli)", authorization: `Bearer ${tok.token}` },
    });
    const ttsPrep = await prepareRealtime(ttsReq, deps, () => undefined, { connect });
    expect(ttsPrep.kind).toBe("upgrade");
    if (ttsPrep.kind !== "upgrade" || ttsPrep.session.kind !== "realtime") {
      throw new Error("expected realtime upgrade session for claude:tts");
    }
    expect(ttsPrep.session.route).toBe("claude:tts");
    expect(ttsPrep.session.identity).toBe("id-voice-ready");
    expect(dialed).toEqual([
      {
        url: `wss://api.anthropic.com/api/ws/text_to_speech/text_stream${ttsQuery}`,
        auth: `Bearer ${MEMBER_LOGIN}-id-voice-ready`,
      },
    ]);

    const upgradeLogs: Array<Record<string, unknown>> = [];
    logRealtimeUpgrade((line) => upgradeLogs.push(JSON.parse(line) as Record<string, unknown>), ttsPrep.session, true);
    expect(upgradeLogs).toHaveLength(1);
    expect(upgradeLogs[0]).toMatchObject({
      app: "cvoice-tts",
      provider: "claude",
      identity: "id-voice-ready",
      http: 101,
      reason: "claude:tts",
    });

    // STT also prefers user:voice-scoped pool members and logs claude:stt.
    dialed.length = 0;
    const sttReq = new Request("http://127.0.0.1/cvoice-tts/api/ws/speech_to_text/voice_stream?encoding=linear16", {
      headers: { upgrade: "websocket", "user-agent": "claude-cli/2.1.321 (external, cli)", authorization: `Bearer ${tok.token}` },
    });
    const sttPrep = await prepareRealtime(sttReq, deps, () => undefined, { connect });
    expect(sttPrep.kind).toBe("upgrade");
    if (sttPrep.kind !== "upgrade" || sttPrep.session.kind !== "realtime") {
      throw new Error("expected realtime upgrade session for claude:stt");
    }
    expect(sttPrep.session.route).toBe("claude:stt");
    expect(sttPrep.session.identity).toBe("id-voice-ready");
    expect(dialed).toEqual([
      {
        url: "wss://api.anthropic.com/api/ws/speech_to_text/voice_stream?encoding=linear16",
        auth: `Bearer ${MEMBER_LOGIN}-id-voice-ready`,
      },
    ]);
  });
});

describe("PersonaPlex (basalt) voice websockets", () => {
  test("upgrades /personaplex/api/chat via personaplex-client-secret.<token>, forwards query, echoes subprotocol, and relays binary frames unchanged", async () => {
    const receivedBinary: Uint8Array[] = [];
    chatgpt.stop(true);
    chatgpt = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        const u = new URL(req.url);
        const rawProto = req.headers.get("sec-websocket-protocol");
        const protocols = rawProto ? rawProto.split(",").map((p) => p.trim()).filter(Boolean) : [];
        upgrades.push({ path: u.pathname + u.search, headers: req.headers, protocols });
        return srv.upgrade(req, { data: undefined } as never) ? undefined : new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          // Send 0x03 status, 0x00 ready handshake, 0x01 PCM16 audio, and 0x02 text token.
          const statusBytes = new TextEncoder().encode(JSON.stringify({ status: "starting", message: "Waking GPU" }));
          const statusFrame = new Uint8Array(1 + statusBytes.length);
          statusFrame[0] = 0x03;
          statusFrame.set(statusBytes, 1);
          ws.send(statusFrame);
          ws.send(new Uint8Array([0x00]));
          ws.send(new Uint8Array([0x01, 0x10, 0x00, 0xf0, 0xff]));
          const textBytes = new TextEncoder().encode("Hello");
          const textFrame = new Uint8Array(1 + textBytes.length);
          textFrame[0] = 0x02;
          textFrame.set(textBytes, 1);
          ws.send(textFrame);
        },
        message(_ws, data) {
          if (data instanceof Uint8Array) {
            receivedBinary.push(new Uint8Array(data));
          }
        },
      },
    });

    const token = { value: "" };
    const g = await boot(
      token,
      { name: "agents-basalt", provider: "basalt", style: "openai" },
      {
        creds: {
          get: async () => {
            throw new Error("basalt must not perform OAuth/key lookup");
          },
          refreshAfter401: async () => {
            throw new Error("basalt is not refreshable");
          },
        },
      },
    );

    const offeredSubprotocol = `personaplex-client-secret.${token.value}`;
    const query = "?voice_prompt=NATF2.pt&text_prompt=You%20are%20helpful.&format=pcm16";
    const res = await fetch(`http://127.0.0.1:${g.port}/agents-basalt/personaplex/api/chat${query}`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
        "sec-websocket-protocol": offeredSubprotocol,
      },
    });
    expect(res.status).toBe(101);
    expect(res.headers.get("sec-websocket-protocol")).toBe(offeredSubprotocol);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]!.headers.get("x-test-host")).toBe("personaplex.local-llm.svc.cluster.local:8998");
    expect(upgrades[0]!.path).toBe(`/api/chat${query}`);
    expect(upgrades[0]!.headers.get("authorization")).toBeNull();
    expect(upgrades[0]!.protocols).toEqual([]);
    expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain(token.value);
    expect(JSON.stringify([...upgrades[0]!.headers.entries()])).not.toContain("personaplex-client-secret");

    // End-to-end binary relay in both directions.
    const ws = new WebSocket(`ws://127.0.0.1:${g.port}/agents-basalt/personaplex/api/chat${query}`, [offeredSubprotocol]);
    ws.binaryType = "arraybuffer";
    const clientFrames: Uint8Array[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for PersonaPlex frames")), 3000);
      ws.onopen = () => {
        ws.send(new Uint8Array([0x01, 0x01, 0x02, 0x03, 0x04]));
      };
      ws.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer) {
          clientFrames.push(new Uint8Array(e.data));
          if (clientFrames.length >= 4) {
            clearTimeout(timer);
            resolve();
          }
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("ws error"));
      };
    });
    const deadline = Date.now() + 2000;
    while (receivedBinary.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    ws.close();

    expect(clientFrames.map((f) => f[0])).toEqual([0x03, 0x00, 0x01, 0x02]);
    expect(Array.from(clientFrames[2]!)).toEqual([0x01, 0x10, 0x00, 0xf0, 0xff]);
    expect(new TextDecoder().decode(clientFrames[3]!.subarray(1))).toBe("Hello");
    expect(receivedBinary).toHaveLength(1);
    expect(Array.from(receivedBinary[0]!)).toEqual([0x01, 0x01, 0x02, 0x03, 0x04]);
  });
});

describe("early upstream frame buffering before relayOpen", () => {
  beforeEach(async () => {
    const { resetRealtimeDrain } = await import("../../src/gateway/realtime-proxy.ts");
    resetRealtimeDrain();
  });

  async function prepareClaudeVoice(connect: import("../../src/gateway/realtime-proxy.ts").ConnectUpstream) {
    const { prepareRealtime } = await import("../../src/gateway/realtime-proxy.ts");
    const appRecord: GatewayApp = {
      ...codexApp,
      name: "cvoice-early",
      provider: "claude",
      style: "anthropic",
      target: { kind: "pin", identity: "id1" },
    };
    await store.putApp(appRecord);
    const tok = generateToken();
    await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: appRecord.createdAt });
    const req = new Request("http://127.0.0.1/cvoice-early/api/ws/voice/webrtc/organizations/org-1234", {
      headers: { upgrade: "websocket", "user-agent": "claude-cli/2.1.321 (external, cli)", authorization: `Bearer ${tok.token}` },
    });
    const prep = await prepareRealtime(
      req,
      {
        store,
        ledger: { push() {} } as never,
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN }),
        } as never,
        usageFor: async () => undefined,
        poolMembers: async () => ["id1"],
        fetch,
        now: () => new Date("2026-12-19T00:00:00Z"),
        metrics: { authFailure() {}, rejection() {}, failOpen() {} } as never,
      },
      () => undefined,
      { connect },
    );
    expect(prep.kind).toBe("upgrade");
    if (prep.kind !== "upgrade" || prep.session.kind !== "realtime") {
      throw new Error("expected realtime upgrade session");
    }
    return prep.session;
  }

  test("buffers text and binary frames emitted immediately after open and flushes in order on relayOpen", async () => {
    const { liveRealtimeCount, relayClose, relayOpen } = await import("../../src/gateway/realtime-proxy.ts");
    const initFrame = JSON.stringify({ type: "session_server_initialized", voice_model: "claude-sonnet-4-5" });
    const binPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer;
    let upstreamTarget!: EventTarget;

    const session = await prepareClaudeVoice(() => {
      const et = new EventTarget();
      upstreamTarget = et;
      queueMicrotask(() => {
        et.dispatchEvent(new Event("open"));
        // Synchronously emit frames right after open, before prepareRealtime's caller or relayOpen runs.
        et.dispatchEvent(new MessageEvent("message", { data: initFrame }));
        et.dispatchEvent(new MessageEvent("message", { data: binPayload }));
      });
      return Object.assign(et, { binaryType: "arraybuffer", protocol: "", readyState: WebSocket.OPEN, close() {} }) as unknown as WebSocket;
    });

    const sent: Array<string | ArrayBuffer | Uint8Array> = [];
    const closes: number[] = [];
    const clientWs = {
      data: session,
      send(data: string | ArrayBuffer | Uint8Array) {
        sent.push(data);
      },
      close(code?: number) {
        if (code !== undefined) closes.push(code);
      },
    };

    relayOpen(clientWs);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(initFrame);
    expect(sent[1]).toBe(binPayload);
    expect(session.model).toBe("claude-sonnet-4-5");
    expect(closes).toEqual([]);
    expect(liveRealtimeCount()).toBe(1);

    // Subsequent live frame arrives exactly once (early listener was detached).
    upstreamTarget.dispatchEvent(new MessageEvent("message", { data: '{"type":"ping"}' }));
    expect(sent).toHaveLength(3);
    expect(sent[2]).toBe('{"type":"ping"}');

    relayClose(clientWs);
    expect(liveRealtimeCount()).toBe(0);
  });

  test("flushes buffered frame and then closes client with recorded code when upstream closes before relayOpen", async () => {
    const { liveRealtimeCount, relayOpen } = await import("../../src/gateway/realtime-proxy.ts");
    const fatalFrame = JSON.stringify({ type: "error_fatal", message: "voice unavailable" });

    const session = await prepareClaudeVoice(() => {
      const et = new EventTarget();
      queueMicrotask(() => {
        et.dispatchEvent(new Event("open"));
        et.dispatchEvent(new MessageEvent("message", { data: fatalFrame }));
        et.dispatchEvent(new CloseEvent("close", { code: 4003, reason: "forbidden" }));
      });
      return Object.assign(et, { binaryType: "arraybuffer", protocol: "", readyState: WebSocket.CLOSED, close() {} }) as unknown as WebSocket;
    });

    const events: string[] = [];
    const clientWs = {
      data: session,
      send(data: string | ArrayBuffer | Uint8Array) {
        events.push(`send:${String(data)}`);
      },
      close(code?: number) {
        events.push(`close:${code}`);
      },
    };

    relayOpen(clientWs);
    expect(events).toEqual([`send:${fatalFrame}`, "close:4003"]);
    expect(session.closed).toBe(true);
    expect(liveRealtimeCount()).toBe(0);
  });

  test("closes client with 1011 when upstream errors before relayOpen", async () => {
    const { liveRealtimeCount, relayOpen } = await import("../../src/gateway/realtime-proxy.ts");

    const session = await prepareClaudeVoice(() => {
      const et = new EventTarget();
      queueMicrotask(() => {
        et.dispatchEvent(new Event("open"));
        et.dispatchEvent(new Event("error"));
      });
      return Object.assign(et, { binaryType: "arraybuffer", protocol: "", readyState: WebSocket.CLOSED, close() {} }) as unknown as WebSocket;
    });

    const closes: number[] = [];
    const clientWs = {
      data: session,
      send() {},
      close(code?: number) {
        if (code !== undefined) closes.push(code);
      },
    };

    relayOpen(clientWs);
    expect(closes).toEqual([1011]);
    expect(session.closed).toBe(true);
    expect(liveRealtimeCount()).toBe(0);
  });

  test("relayClose and closeAllRealtime clean up early buffer and listeners if relayOpen never runs", async () => {
    const { closeAllRealtime, relayClose, resetRealtimeDrain } = await import("../../src/gateway/realtime-proxy.ts");

    // Case 1: relayClose without relayOpen
    let upstream1Closed = 0;
    let upstream1Target!: EventTarget;
    const session1 = await prepareClaudeVoice(() => {
      const et = new EventTarget();
      upstream1Target = et;
      queueMicrotask(() => {
        et.dispatchEvent(new Event("open"));
        et.dispatchEvent(new MessageEvent("message", { data: "early-1" }));
      });
      return Object.assign(et, {
        binaryType: "arraybuffer",
        protocol: "",
        readyState: WebSocket.OPEN,
        close() {
          upstream1Closed += 1;
        },
      }) as unknown as WebSocket;
    });

    expect(session1.early?.messages).toEqual(["early-1"]);
    relayClose({ data: session1, send() {}, close() {} });
    expect(session1.early).toBeUndefined();
    expect(session1.closed).toBe(true);
    expect(upstream1Closed).toBe(1);
    // Further events on upstream1 must not re-buffer or throw.
    upstream1Target.dispatchEvent(new MessageEvent("message", { data: "after-close" }));

    // Case 2: closeAllRealtime without relayOpen
    let upstream2ClosedCode: number | undefined;
    const session2 = await prepareClaudeVoice(() => {
      const et = new EventTarget();
      queueMicrotask(() => {
        et.dispatchEvent(new Event("open"));
        et.dispatchEvent(new MessageEvent("message", { data: "early-2" }));
      });
      return Object.assign(et, {
        binaryType: "arraybuffer",
        protocol: "",
        readyState: WebSocket.OPEN,
        close(code?: number) {
          upstream2ClosedCode = code;
        },
      }) as unknown as WebSocket;
    });

    expect(session2.early?.messages).toEqual(["early-2"]);
    try {
      closeAllRealtime(1012);
      expect(session2.early).toBeUndefined();
      expect(session2.closed).toBe(true);
      expect(upstream2ClosedCode).toBe(1001);
    } finally {
      resetRealtimeDrain();
    }
  });

  test("preserves session.created reasoning.effort on response.done ledger row and Prometheus metric without zero latency", async () => {
    const { prepareRealtime, relayClose, relayOpen } = await import("../../src/gateway/realtime-proxy.ts");
    const { PrometheusMetrics } = await import("../../src/gateway/metrics.ts");
    const appRecord: GatewayApp = {
      ...codexApp,
      name: "voice-thought-level",
      target: { kind: "pin", identity: "id1" },
    };
    await store.putApp(appRecord);
    const tok = generateToken();
    await store.addToken({ app: appRecord.name, prefix: tok.prefix, hash: tok.hash, createdAt: appRecord.createdAt });

    const pushedRows: Array<Record<string, unknown>> = [];
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    let upstreamTarget!: EventTarget;

    const req = new Request("http://127.0.0.1/voice-thought-level/backend-api/codex/realtime", {
      headers: {
        upgrade: "websocket",
        "user-agent": "codex_cli_rs/0.167.0 (Linux)",
        authorization: `Bearer ${tok.token}`,
        "session-id": "SYNTHETIC_FIXTURE-rt-sess-1",
      },
    });
    const prep = await prepareRealtime(
      req,
      {
        store,
        ledger: { push(row: Record<string, unknown>) { pushedRows.push(row); } } as never,
        creds: {
          get: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN, accountId: "acct-member" }),
          refreshAfter401: async (_p: string, identity: string) => ({ identity, accessToken: MEMBER_LOGIN, accountId: "acct-member" }),
        } as never,
        usageFor: async () => undefined,
        poolMembers: async () => ["id1"],
        fetch,
        now: () => new Date("2026-12-24T08:00:00Z"),
        metrics,
      },
      () => undefined,
      {
        connect: () => {
          const et = new EventTarget();
          upstreamTarget = et;
          queueMicrotask(() => {
            et.dispatchEvent(new Event("open"));
          });
          return Object.assign(et, { binaryType: "arraybuffer", protocol: "", readyState: WebSocket.OPEN, close() {} }) as unknown as WebSocket;
        },
      },
    );
    expect(prep.kind).toBe("upgrade");
    if (prep.kind !== "upgrade" || prep.session.kind !== "realtime") {
      throw new Error("expected realtime upgrade session");
    }

    const clientWs = { data: prep.session, send() {}, close() {} };
    relayOpen(clientWs);

    // 1. session.created establishes reasoning.effort = "high"
    upstreamTarget.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        type: "session.created",
        session: { model: "gpt-realtime", reasoning: { effort: "high" } },
      }),
    }));
    // 2. session.updated without reasoning must NOT clear s.thoughtLevel
    upstreamTarget.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        type: "session.updated",
        session: { model: "gpt-realtime" },
      }),
    }));
    // 3. response.done carries usage without its own reasoning object -> must inherit "high"
    upstreamTarget.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({
        type: "response.done",
        response: {
          status: "completed",
          usage: { input_tokens: 150, output_tokens: 45, input_token_details: { cached_tokens: 30 } },
        },
      }),
    }));

    relayClose(clientWs);

    expect(pushedRows).toHaveLength(1);
    expect(pushedRows[0]).toMatchObject({
      app: "voice-thought-level",
      provider: "codex",
      identity: "id1",
      model: "gpt-realtime",
      thoughtLevel: "high",
      inputTokens: 120,
      cacheReadTokens: 30,
      outputTokens: 45,
      sessionKey: "SYNTHETIC_FIXTURE-rt-sess-1",
    });

    const prom = metrics.render();
    expect(prom).toContain('ais_gateway_requests_total{app="voice-thought-level",provider="codex",identity="id1",status="ok",model="gpt-realtime",thought_level="high"} 1');
    expect(prom).toContain('ais_gateway_tokens_total{app="voice-thought-level",provider="codex",identity="id1",kind="input",model="gpt-realtime",thought_level="high"} 120');
    expect(prom).toContain('ais_gateway_tokens_total{app="voice-thought-level",provider="codex",identity="id1",kind="output",model="gpt-realtime",thought_level="high"} 45');
    expect(prom).toContain("ais_gateway_upstream_seconds_count 0");
  });
});
