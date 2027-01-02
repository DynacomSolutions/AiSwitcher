import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { REPLAY_LIMIT_BYTES, createGatewayApp, isModelScopedRejection, scopedResetUntil, type GatewayDeps } from "../../src/gateway/app.ts";
import { createAutoResetRecovery, type AutoResetRecovery } from "../../src/gateway/auto-reset.ts";
import { MemoryAutoResetStore } from "../../src/gateway/auto-reset-store.ts";
import { extractToken } from "../../src/gateway/auth.ts";
import { checkCaps, dayStartIct } from "../../src/gateway/caps.ts";
import { GatewayCredentialError, RefreshCooldownError } from "../../src/gateway/credentials.ts";
import { providerError } from "../../src/gateway/errors.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { RESET_SETTLE_BUFFER_SEC } from "../../src/gateway/native-limit.ts";
import { eligibleMembers, pickIdentity } from "../../src/gateway/select.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken, hashSecret, parseToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { watchFollowers } from "./follower-watch.ts";

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Seen {
  url: string;
  headers: Headers;
  body: Uint8Array;
}

const NOW = new Date("2026-11-02T10:00:00.000Z");
const enc = new TextEncoder();
const live = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: NOW.toISOString() });

function baseApp(over: Partial<GatewayApp>): GatewayApp {
  return {
    name: "pin",
    owner: "o",
    namespace: "agents", consumer: "agents",
    provider: "claude",
    style: "anthropic",
    target: { kind: "pin", identity: "id1" },
    state: "active",
    createdAt: "2026-11-01T00:00:00.000Z",
    ...over,
  };
}

let upstream: ReturnType<typeof Bun.serve>;
let handler: (req: Request, seen: Seen) => Response | Promise<Response>;
let seen: Seen[];
let store: CapturingStore;
let ledger: LedgerBuffer;
let tokens: Record<string, string>;
let usage: Record<string, PoolUsage | undefined>;
let refreshCalls: number;
let refreshImpl: () => Promise<{ identity: string; accessToken: string }>;
let logs: string[];
let deps: GatewayDeps;
let servers: Array<ReturnType<typeof Bun.serve>>;
let origWarn: typeof console.warn;
let origInfo: typeof console.info;
let origLog: typeof console.log;

async function addApp(app: GatewayApp): Promise<string> {
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  tokens[app.name] = t.token;
  return t.token;
}

beforeEach(async () => {
  seen = [];
  servers = [];
  tokens = {};
  usage = {};
  refreshCalls = 0;
  logs = [];
  refreshImpl = async () => ({ identity: "id1", accessToken: "fresh-id1" });
  handler = () => new Response("{}", { headers: { "content-type": "application/json" } });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const s: Seen = { url: req.url, headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) };
      seen.push(s);
      return handler(req, s);
    },
  });
  store = new CapturingStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  deps = {
    // No real waiting in tests: with a fixed clock, short holds never end, so the wait gives up after its cap.
    sleep: async () => {},
    store,
    ledger,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}` }),
      refreshAfter401: async () => {
        refreshCalls += 1;
        return refreshImpl();
      },
    } as unknown as GatewayDeps["creds"],
    usageFor: async (_p, identity) => usage[identity],
    poolMembers: async () => ["a", "b"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      headers.set("x-orig-host", u.host);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, { ...init, headers });
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line) => logs.push(line),
  };
  origWarn = console.warn;
  origInfo = console.info;
  origLog = console.log;
  console.warn = (...a: unknown[]) => void logs.push(a.join(" "));
  console.info = (...a: unknown[]) => void logs.push(a.join(" "));
  console.log = (...a: unknown[]) => void logs.push(a.join(" "));
});

afterEach(async () => {
  console.warn = origWarn;
  console.info = origInfo;
  console.log = origLog;
  for (const s of servers) await s.stop(true);
  await upstream.stop(true);
  await ledger.close();
});

const rows = async (): Promise<UsageRow[]> => {
  await ledger.flush();
  return store.written;
};

const callRaw = async (path: string, token: string | undefined, init: RequestInit = {}) => {
  const appName = path.split("/").filter(Boolean)[0] ?? "";
  let row: GatewayApp | undefined;
  try {
    row = appName ? await store.getApp(appName) : undefined;
  } catch {
    row = undefined;
  }
  const ua =
    row?.provider === "codex"
      ? "codex_cli_rs/0.167.0"
      : row?.provider === "gemini"
        ? "antigravity/cli/1.5.20"
        : row?.provider === "grok"
          ? "grok-shell/1.0.79"
          : row?.provider === "kimi"
            ? "kimi-code-cli/0.26.0"
            : "claude-cli/2.1.321";
  return createGatewayApp(deps).request(`http://gw.test${path}`, {
    ...init,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "user-agent": ua, ...(init.headers as Record<string, string>) },
  });
};

/** Like callRaw but drains the body, as a real client does (the ledger row is written when the body ends). */
async function call(path: string, token: string | undefined, init: RequestInit = {}): Promise<Response> {
  const res = await callRaw(path, token, init);
  const bytes = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
  return new Response(bytes, { status: res.status, headers: res.headers });
}

const anthropicJson = JSON.stringify({
  type: "message",
  model: "claude-sonnet-4-5",
  usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 3, cache_creation_input_tokens: 5 },
});

describe("helpers", () => {
  test("extractToken accepts bearer, x-api-key, api-key and basic, never the query", () => {
    const t = generateToken().token;
    const r = (init: Record<string, string>, q = "") => new Request(`http://x/app/v1${q}`, { headers: init });
    expect(extractToken(r({ authorization: `Bearer ${t}` }), "app")).toBe(t);
    expect(extractToken(r({ "x-api-key": t }), "app")).toBe(t);
    expect(extractToken(r({ "api-key": t }), "app")).toBe(t);
    expect(extractToken(r({ authorization: `Basic ${btoa(`app:${t}`)}` }), "app")).toBe(t);
    expect(extractToken(r({ authorization: `Basic ${btoa(`other:${t}`)}` }), "app")).toBeUndefined();
    expect(extractToken(r({}, `?key=${t}`), "app")).toBeUndefined();
    expect(extractToken(r({ authorization: "Bearer" }), "app")).toBeUndefined();
  });

  test("providerError shapes", async () => {
    expect(await providerError("anthropic", 401, "m", "bad_token").json()).toEqual({ type: "error", error: { type: "authentication_error", message: "AIS gateway: m" } });
    const o = (await providerError("openai", 429, "m", "x").json()) as { error: { type: string; message: string } };
    expect(o.error).toMatchObject({ type: "rate_limit_error", message: "AIS gateway: m" });
  });

  test("checkCaps and ICT day start", () => {
    const a = baseApp({ models: ["m1"], dailyTokens: 100 });
    expect(checkCaps(a, "m2", 0)).toMatchObject({ status: 403 });
    expect(checkCaps(a, undefined, 0)).toMatchObject({ status: 403 });
    expect(checkCaps(a, "m1", 100)).toMatchObject({ status: 429 });
    expect(checkCaps(a, "m1", 99)).toEqual({ ok: true });
    // 2026-11-02T10:00Z is 17:00 ICT on 2 Nov; midnight ICT is 2026-11-01T17:00Z.
    expect(dayStartIct(NOW).toISOString()).toBe("2026-11-01T17:00:00.000Z");
    expect(dayStartIct(new Date("2026-11-01T16:59:00.000Z")).toISOString()).toBe("2026-10-31T17:00:00.000Z");
  });
});

describe("auth", () => {
  test("unknown app 404 in provider shape", async () => {
    const res = await call("/v1/messages", undefined, {});
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error?: { type: string } };
    expect(body.error?.type).toBeDefined();
    const res2 = await call("/nope/v1/messages", "x");
    expect(res2.status).toBe(404);
    expect(((await res2.json()) as { type: string }).type).toBe("error");
    const res3 = await call("/nope/v1/chat/completions", "x");
    expect(res3.status).toBe(404);
    expect(((await res3.json()) as { error: object }).error).toBeDefined();
  });

  test("bad token 401", async () => {
    await addApp(baseApp({}));
    expect((await call("/pin/v1/messages", undefined, { method: "POST", body: "{}" })).status).toBe(401);
    const other = generateToken().token;
    expect((await call("/pin/v1/messages", other, { method: "POST", body: "{}" })).status).toBe(401);
    expect(seen.length).toBe(0);
  });

  test("revoked app token is rejected", async () => {
    const t = await addApp(baseApp({}));
    await store.revokeApp("pin");
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(401);
  });

  test("token in query string is rejected and never logged", async () => {
    const t = await addApp(baseApp({}));
    const secret = parseToken(t)!.secret;
    const res = await call(`/pin/v1/messages?api_key=${t}`, undefined, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    // Even with valid header auth the raw query token is refused, and nothing reaches upstream.
    const res2 = await call(`/pin/v1/messages?api_key=${t}`, t, { method: "POST", body: "{}" });
    expect(res2.status).toBe(401);
    const res3 = await call("/pin/v1/messages", undefined, { method: "POST", body: "{}", headers: { authorization: `Bearer ${t} extra` } });
    expect(res3.status).toBe(401);
    expect(seen.length).toBe(0);
    const all = logs.join("\n");
    expect(all).not.toContain(t);
    expect(all).not.toContain(secret);
    expect(all).not.toContain(hashSecret(secret));
  });

  test("bearer, x-api-key and basic all authenticate", async () => {
    const t = await addApp(baseApp({}));
    const mk = (headers: Record<string, string>) => call("/pin/v1/messages", undefined, { method: "POST", body: "{}", headers });
    expect((await mk({ authorization: `Bearer ${t}` })).status).toBe(200);
    expect((await mk({ "x-api-key": t })).status).toBe(200);
    expect((await mk({ "api-key": t })).status).toBe(200);
    expect((await mk({ authorization: `Basic ${btoa(`pin:${t}`)}` })).status).toBe(200);
    expect(seen.length).toBe(4);
  });
});

describe("forwarding", () => {
  test("body bytes reach upstream unchanged and url keeps path and query", async () => {
    const t = await addApp(baseApp({}));
    const body = new Uint8Array(4096);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31) % 256;
    const res = await call("/pin/v1/messages?beta=true", t, { method: "POST", body, headers: { "content-type": "application/octet-stream" } });
    expect(res.status).toBe(200);
    expect(Buffer.from(seen[0]!.body).equals(Buffer.from(body))).toBe(true);
    expect(seen[0]!.url.endsWith("/v1/messages?beta=true")).toBe(true);
    expect(seen[0]!.headers.get("x-orig-host")).toBe("api.anthropic.com");
    expect(seen[0]!.headers.get("accept-encoding")).toBe("identity");
  });

  test("sse with no content-type is sniffed, unchanged for the client, and recorded as streamed", async () => {
    const t = await addApp(baseApp({}));
    const sse = enc.encode(
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
    handler = () => new Response(sse);
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.headers.get("content-type") ?? "").not.toContain("event-stream");
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(sse))).toBe(true);
    const r = await rows();
    expect(r[0]).toMatchObject({ inputTokens: 10, outputTokens: 42, streamed: true, status: "ok" });
  });

  test("response sse bytes reach client unchanged", async () => {
    const t = await addApp(baseApp({}));
    const sse = enc.encode(
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    );
    handler = () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(sse))).toBe(true);
    const r = await rows();
    expect(r[0]).toMatchObject({ inputTokens: 10, outputTokens: 42, streamed: true, status: "ok" });
  });

  test("gateway token never reaches upstream; credential comes from the adapter", async () => {
    const t = await addApp(baseApp({}));
    await call("/pin/v1/messages", t, {
      method: "POST",
      body: "{}",
      headers: { "x-api-key": t, "api-key": t, cookie: "a=b", "proxy-authorization": "x", "anthropic-beta": "foo", "anthropic-version": "2023-06-01" },
    });
    const h = seen[0]!.headers;
    expect(h.get("authorization")).toBe("Bearer tok-id1");
    expect(h.get("x-api-key")).toBeNull();
    expect(h.get("api-key")).toBeNull();
    expect(h.get("cookie")).toBeNull();
    expect(h.get("proxy-authorization")).toBeNull();
    expect(h.get("anthropic-beta")).toBe("foo,oauth-2025-04-20");
    expect(h.get("anthropic-version")).toBe("2023-06-01");
    const all = [...h.entries()].map(([k, v]) => `${k}:${v}`).join("\n");
    expect(all).not.toContain(t);
  });

  test("one ledger row per request with identity and counts", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5" }) });
    expect(await res.text()).toBe(anthropicJson);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({
      app: "pin", provider: "claude", identity: "id1", model: "claude-sonnet-4-5",
      inputTokens: 12, outputTokens: 34, cacheReadTokens: 3, cacheWriteTokens: 5, status: "ok", httpStatus: 200, streamed: false,
    });
    expect(JSON.stringify(r[0])).not.toContain(t);
  });

  test("upstream error status passes through and is recorded", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response('{"error":"x"}', { status: 500, headers: { "content-type": "application/json" } });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(500);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ httpStatus: 500, status: "upstream_error" });
  });

  test("openai chat stream without usage records zeros and logs tap status", async () => {
    const t = await addApp(baseApp({ name: "oa", provider: "kimi", style: "openai" }));
    const sse = 'data: {"model":"k2","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
    handler = () => new Response(sse, { headers: { "content-type": "text/event-stream" } });
    const req = JSON.stringify({ model: "k2", stream: true });
    const res = await call("/oa/v1/chat/completions", t, { method: "POST", body: req });
    expect(await res.text()).toBe(sse);
    expect(Buffer.from(seen[0]!.body).toString()).toBe(req);
    const r = await rows();
    expect(r[0]).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(logs.join("\n")).toContain('"tap":"none"');
  });
});

describe("caps and selection", () => {
  test("model outside allowlist 403, with a ledger row", async () => {
    const t = await addApp(baseApp({ models: ["claude-sonnet-4-5"] }));
    const res = await call("/pin/v1/messages", t, { method: "POST", body: JSON.stringify({ model: "claude-opus-4" }) });
    expect(res.status).toBe(403);
    expect(seen.length).toBe(0);
    const ok = await call("/pin/v1/messages", t, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5" }) });
    expect(ok.status).toBe(200);
    const r = await rows();
    expect(r.length).toBe(2);
    expect(r[0]).toMatchObject({ httpStatus: 403, status: "rejected" });
  });

  test("daily cap 429 and in-flight stream completes", async () => {
    const t = await addApp(baseApp({ dailyTokens: 50 }));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    handler = () => {
      const body = new ReadableStream({
        async start(c) {
          c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":40,"output_tokens":1}}}\n\n'));
          await gate;
          c.enqueue(enc.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":30}}\n\n'));
          c.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const first = await callRaw("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(first.status).toBe(200);
    release();
    await first.text();
    await rows();
    handler = () => new Response("{}");
    const second = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(second.status).toBe(429);
    expect(seen.length).toBe(1);
    const r = await rows();
    expect(r.length).toBe(2);
    expect(r[0]).toMatchObject({ inputTokens: 40, outputTokens: 30, status: "ok" });
    expect(r[1]).toMatchObject({ httpStatus: 429, status: "rejected" });
  });

  test("daily cap counts cache-write tokens", async () => {
    const t = await addApp(baseApp({ dailyTokens: 50 }));
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    await call("/pin/v1/messages", t, { method: "POST", body: "{}" }); // 12 + 34 + 5 = 51
    await rows();
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(429);
  });

  test("pinned identity over reserve 429 names reason", async () => {
    const t = await addApp(baseApp({ reservePercent: 70 }));
    usage.id1 = live(75);
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("rate_limit_error");
    expect(seen.length).toBe(0);
    usage.id1 = live(60);
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
    usage.id1 = undefined;
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
  });

  test("the default reserve is 100: a member at 90% is still picked", async () => {
    const app = baseApp({ name: "pool", target: { kind: "pool" } });
    usage.a = live(90);
    usage.b = live(95);
    expect(await pickIdentity(app, deps)).toEqual({ identity: "a" });
    usage.a = live(100);
    usage.b = live(100);
    expect(await pickIdentity(app, deps)).toEqual({ reject: "no-headroom" });
  });

  test("a held replay can probe 100 percent members but skips members below 100 and above reserve", async () => {
    const app = baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 80 });
    usage.a = live(95);
    usage.b = live(100);
    expect(await pickIdentity(app, deps, undefined, undefined, true)).toEqual({ identity: "b" });
    usage.b = live(99);
    expect(await pickIdentity(app, deps, undefined, undefined, true)).toEqual({ reject: "no-headroom" });
  });

  test("pool selection and capacity checks share logged-out eligibility", async () => {
    const app = baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 80 });
    const withDead = { ...deps, creds: { ...deps.creds, loggedOut: async (_provider: string, name: string) => name === "a" } } as GatewayDeps;
    usage.a = live(10);
    usage.b = live(20);
    expect(await eligibleMembers(app, withDead)).toEqual(["b"]);
    expect(await pickIdentity(app, withDead)).toEqual({ identity: "b" });
  });

  test("pool picks lowest utilisation below reserve", async () => {
    const app = baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 80 });
    usage.a = live(70);
    usage.b = live(20);
    expect(await pickIdentity(app, deps)).toEqual({ identity: "b" });
    expect(await pickIdentity(app, deps, "b")).toEqual({ identity: "a" });
    usage.a = live(90);
    expect(await pickIdentity(app, deps, "b")).toEqual({ reject: "no-headroom" });
    usage.a = undefined;
    expect(await pickIdentity(app, deps, "b")).toEqual({ identity: "a" });
    const t = await addApp({ ...app, name: "pool" });
    usage.a = live(70);
    usage.b = live(20);
    await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-b");
    expect((await rows())[0]!.identity).toBe("b");
  });
});

describe("failover and refresh", () => {
  test("pool fails over once on 429 before first byte", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-a"
        ? new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429, headers: { "content-type": "application/json" } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const body = JSON.stringify({ model: "claude-sonnet-4-5", n: 1 });
    const res = await call("/pool/v1/messages", t, { method: "POST", body });
    expect(res.status).toBe(200);
    expect(seen.length).toBe(2);
    expect(Buffer.from(seen[1]!.body).toString()).toBe(body);
    const r = await rows();
    expect(r.map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["a", "upstream_error", 429, 1],
      ["b", "ok", 200, 2],
    ]);
    expect(r[0]!.attemptKey).toBeTruthy();
    expect(r[1]!.attemptKey).toBeTruthy();
    expect(r[0]!.attemptKey).not.toBe(r[1]!.attemptKey);
  });

  test("fails over through every member until one succeeds", async () => {
    deps.poolMembers = async () => ["a", "b", "c", "d"];
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    usage.c = live(30);
    usage.d = live(40);
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-d"
        ? new Response(anthropicJson, { headers: { "content-type": "application/json" } })
        : new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429, headers: { "content-type": "application/json" } });
    const body = JSON.stringify({ model: "claude-sonnet-4-5", n: 2 });
    const res = await call("/pool/v1/messages", t, { method: "POST", body });
    expect(res.status).toBe(200);
    expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a", "Bearer tok-b", "Bearer tok-c", "Bearer tok-d"]);
    for (const x of seen) expect(Buffer.from(x.body).toString()).toBe(body);
    const r = await rows();
    expect(r.map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["a", "upstream_error", 429, 1],
      ["b", "upstream_error", 429, 2],
      ["c", "upstream_error", 429, 3],
      ["d", "ok", 200, 4],
    ]);
    expect(new Set(r.map((x) => x.attemptKey)).size).toBe(4);
  });

  test("first 429 then second serves: the client sees 200", async () => {
    deps.poolMembers = async () => ["first", "second"];
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.first = live(10);
    usage.second = live(20);
    handler = (_req, s) =>
      s.headers.get("authorization")?.endsWith("-first")
        ? new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429, headers: { "content-type": "application/json" } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect((await rows()).map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["first", "upstream_error", 429, 1],
      ["second", "ok", 200, 2],
    ]);
  });

  test("200 SSE usage-limit failover records consumed tokens from the failed attempt without double-counting as ok", async () => {
    const t = await addApp(baseApp({ name: "pool-cx", provider: "codex", style: "openai", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    const failedSse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r1","model":"gpt-5.4"}}\n\n',
      'event: response.failed\ndata: {"type":"response.failed","response":{"model":"gpt-5.4","status":"failed","error":{"code":"usage_limit_reached","message":"usage limit reached"},"usage":{"input_tokens":120,"output_tokens":10}}}\n\n',
    ].join("");
    const okSse = 'event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5.4","status":"completed","usage":{"input_tokens":120,"output_tokens":50}}}\n\n';
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-a"
        ? new Response(failedSse, { status: 200, headers: { "content-type": "text/event-stream" } })
        : new Response(okSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    const res = await call("/pool-cx/responses", t, { method: "POST", body: JSON.stringify({ model: "gpt-5.4", stream: true }) });
    expect(res.status).toBe(200);
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ identity: "a", status: "upstream_error", httpStatus: 200, streamed: true, inputTokens: 120, outputTokens: 10, attempt: 1 });
    expect(r[0]!.estCostUsd).toBeGreaterThan(0);
    expect(r[1]).toMatchObject({ identity: "b", status: "ok", httpStatus: 200, streamed: true, inputTokens: 120, outputTokens: 50, attempt: 2 });
    expect(r[0]!.attemptKey).not.toBe(r[1]!.attemptKey);
  });

  test("an exhausted member fails over within a request and is not held across requests", async () => {
    let clock = NOW.getTime();
    deps.now = () => new Date(clock);
    const gw = createGatewayApp(deps);
    const call = (path: string, token: string, init: RequestInit) => (async () => { const r = await gw.request(`http://gw.test${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } }); return new Response(await r.arrayBuffer(), { status: r.status }); })();
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    let aLimited = true;
    const resetAt = Math.floor((clock + 120_000) / 1000);
    handler = (_req, s) =>
      aLimited && s.headers.get("authorization") === "Bearer tok-a"
        ? new Response("{}", { status: 429, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    // Within one request, a's 429 fails over to b.
    expect((await call("/pool/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // Once a is upgraded or reset, the next request tries a immediately (no cross-request quota hold).
    aLimited = false;
    seen.length = 0;
    expect((await call("/pool/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a"]);
  });

  const burstSetup = async (members: "pair" | "single") => {
    const clock = { ms: NOW.getTime() };
    deps.now = () => new Date(clock.ms);
    deps.sleep = async (ms) => { clock.ms += ms; };
    const gw = createGatewayApp(deps);
    const call = async () => { const r = await gw.request("http://gw.test/pool/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } }); return new Response(await r.arrayBuffer(), { status: r.status }); };
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = members === "pair" ? live(20) : undefined;
    return { clock, call, who: () => seen.map((x) => x.headers.get("authorization")) };
  };

  test("burst 429 without unified headers holds the member back at most 60 s", async () => {
    const { clock, call, who } = await burstSetup("pair");
    const raw = '{"error":"ordinary throttle"}';
    let aThrottled = true;
    handler = (_req, s) =>
      aThrottled && s.headers.get("authorization") === "Bearer tok-a"
        ? new Response(raw, { status: 429, headers: { "retry-after": "30" } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    // a answers burst 429 -> immediately fails over to b (200) and holds a for 30 s.
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // While a is burst-held, next request goes straight to b without hitting a.
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-b"]);
    // Once the 30 s burst hold expires, a is eligible again.
    aThrottled = false;
    clock.ms += 31_000;
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });
  test("burst 429 honours retry-after seconds and HTTP dates, capped at 60 s", async () => {
    const { call } = await burstSetup("pair");
    let retry = "30";
    handler = () => new Response("ordinary throttle", { status: 429, headers: { "retry-after": retry } });
    for (const value of ["30", new Date(NOW.getTime() + 20_000).toUTCString(), "3600"]) {
      retry = value;
      const res = await call();
      expect(res.status).toBe(429);
      expect(await res.text()).toBe("ordinary throttle");
    }
  });
  test("unified rejected 429 fails over within the request and leaves no cross-request hold", async () => {
    const { clock, call, who } = await burstSetup("pair");
    const resetAt = Math.floor((clock.ms + 600_000) / 1000);
    let aLimited = true;
    handler = (_req, s) =>
      aLimited && s.headers.get("authorization") === "Bearer tok-a"
        ? new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // Still limited: next request still tries a and fails over to b.
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // As soon as a recovers (even before resetAt), a serves immediately.
    aLimited = false;
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("a model-scoped 429 (a Fable-only weekly limit) fails over within the request and leaves no cross-request hold", async () => {
    const { clock, who } = await burstSetup("pair");
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool2", target: { kind: "pool" } }));
    const callModel = async (model: string) => {
      current = model;
      const r = await gw.request("http://gw.test/pool2/v1/messages", { method: "POST", body: JSON.stringify({ model, max_tokens: 1, messages: [] }), headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    let current = "";
    let aFableLimited = true;
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    const fableFull = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(resetAt),
      "anthropic-ratelimit-unified-representative-claim": "seven_day_overage_included",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d-utilization": "0.7",
      "anthropic-ratelimit-unified-7d_oi-status": "rejected",
      "anthropic-ratelimit-unified-7d_oi-reset": String(resetAt),
    };
    handler = (_req, s) =>
      aFableLimited && s.headers.get("authorization") === "Bearer tok-a" && current === "claude-fable-test"
        ? new Response("{}", { status: 429, headers: fableFull })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    // Fable on a (lowest usage): Fable-full, fails over to b.
    expect((await callModel("claude-fable-test")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // Opus still goes to a.
    seen.length = 0;
    expect((await callModel("claude-opus-test")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
    // Once a recovers for Fable, a serves Fable immediately with no cross-request hold.
    aFableLimited = false;
    seen.length = 0;
    expect((await callModel("claude-fable-test")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("a streamed (over the replay cap) model-scoped 429 does not block the member across requests once recovered", async () => {
    const { clock, who } = await burstSetup("pair");
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool3", target: { kind: "pool" } }));
    const big = (model: string) => JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "x".repeat(33 * 1024 * 1024) }] });
    const callBody = async (body: string) => {
      const r = await gw.request("http://gw.test/pool3/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${t}`, "content-length": String(body.length), "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    let current = "";
    let aFableLimited = true;
    handler = (_req, s) =>
      aFableLimited && s.headers.get("authorization") === "Bearer tok-a" && current === "claude-fable-test"
        ? new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt), "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d_oi-status": "rejected" } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    current = "claude-fable-test";
    expect((await callBody(big("claude-fable-test"))).status).toBe(429); // no replay for a streamed body
    expect(who()).toEqual(["Bearer tok-a"]);
    // Once recovered, the next request tries a directly and succeeds.
    aFableLimited = false;
    seen.length = 0;
    expect((await callBody(big("claude-fable-test"))).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
    seen.length = 0;
    current = "claude-opus-test";
    expect((await callBody(JSON.stringify({ model: "claude-opus-test", max_tokens: 1, messages: [] }))).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  /** A reading with a Fable weekly window, as the claude adapter gives it. */
  const fableReading = (sevenDay: number, fable: number, extra: Partial<PoolUsage> = {}): PoolUsage => ({
    ...live(sevenDay),
    windows: [
      { label: "seven-day", utilization: sevenDay },
      { label: "seven-day (Fable)", model: "Fable", utilization: fable },
    ],
    ...extra,
  });
  const fableHeaders = (resetAt: number) => ({
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(resetAt),
    "anthropic-ratelimit-unified-7d-status": "allowed",
    "anthropic-ratelimit-unified-7d_oi-status": "rejected",
    "anthropic-ratelimit-unified-7d_oi-reset": String(resetAt),
  });
  const settle = () => new Promise((r) => setTimeout(r, 10));

  // Incident 12 Nov 2026: a big Fable request went to the member at 100% Fable while another had Fable headroom.
  test("a streamed Fable request goes straight to the member whose source reading has Fable headroom", async () => {
    const { who } = await burstSetup("pair");
    usage.a = fableReading(10, 100); // lowest 7d, Fable full
    usage.b = fableReading(40, 20);
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool4", target: { kind: "pool" } }));
    const send = async (model: string) => {
      const body = JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "x".repeat(9 * 1024 * 1024) }] });
      const r = await gw.request("http://gw.test/pool4/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${t}`, "content-length": String(body.length), "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    expect((await send("claude-opus-5-5")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]); // a full Fable week never blocks Opus
  });

  test("a quota 429 refreshes usage immediately and leaves no cross-request hold even if usage refresh stays stale", async () => {
    const { clock, who } = await burstSetup("pair");
    const refreshed: string[] = [];
    let next: PoolUsage = fableReading(10, 15);
    deps.refreshUsage = async (_p, id) => {
      refreshed.push(id);
      usage[id] = next;
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool5", target: { kind: "pool" } }));
    const send = async (model: string) => {
      const r = await gw.request("http://gw.test/pool5/v1/messages", { method: "POST", body: JSON.stringify({ model, max_tokens: 1, messages: [] }), headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    let full = true;
    handler = (_req, s) =>
      full && s.headers.get("authorization") === "Bearer tok-a"
        ? new Response("{}", { status: 429, headers: fableHeaders(resetAt) })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    await settle();
    expect(refreshed).toEqual(["a"]); // one fresh read, straight after the 429
    full = false;
    seen.length = 0;
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);

    // Even when the background refresh returns a stale reading, the provider's live answer is ground truth.
    full = true;
    next = fableReading(10, 100, { stale: true });
    seen.length = 0;
    await send("claude-fable-5-2");
    await settle();
    full = false;
    seen.length = 0;
    usage.b = { ...live(20), stale: true };
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  // Incident 24 Nov 2026: the busiest members answered burst 429s often, each one read their usage fresh (per replica,
  // past the shared reading), their usage endpoint answered 429, and their readings went stale.
  test("a burst 429 does not read the member's usage again", async () => {
    const { call, who } = await burstSetup("pair");
    let refreshes = 0;
    deps.refreshUsage = async () => { refreshes++; };
    const raw = '{"error":"ordinary throttle"}';
    handler = () => new Response(raw, { status: 429, headers: { "retry-after": "5" } });
    const res = await call();
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(raw);
    expect(new Set(who())).toEqual(new Set(["Bearer tok-a", "Bearer tok-b"]));
    expect(refreshes).toBe(0);
  });
  test("an account upgraded or reset out of band serves immediately without waiting for a probe interval", async () => {
    const { clock, who } = await burstSetup("pair");
    deps.refreshUsage = async (_p, id) => {
      usage[id] = { ...live(100), stale: true }; // usage API still reports stale 100%
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "poolp", target: { kind: "pool" } }));
    const send = async () => {
      const r = await gw.request("http://gw.test/poolp/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    let reset = false;
    handler = (_req, s) =>
      reset && s.headers.get("authorization") === "Bearer tok-a"
        ? new Response(anthropicJson, { headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } });
    expect((await send()).status).toBe(429);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    await settle();
    // Account upgraded/reset out of band: the very next request succeeds immediately without waiting 5 minutes.
    reset = true;
    seen.length = 0;
    expect((await send()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
    seen.length = 0;
    expect((await send()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("when every member refuses quota, subsequent requests ask upstream directly instead of holding for 5 minutes", async () => {
    const { clock, who } = await burstSetup("pair");
    deps.refreshUsage = async (_p, id) => {
      usage[id] = { ...live(100), stale: true };
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "poolq", target: { kind: "pool" } }));
    const send = async () => {
      const r = await gw.request("http://gw.test/poolq/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = () => new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } });
    expect((await send()).status).toBe(429);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    await settle();
    seen.length = 0;
    expect((await send()).status).toBe(429);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
  });

  test("exhausted pool failover does not re-poll every remaining member on each iteration (no O(N^2) storm)", async () => {
    const { clock, who } = await burstSetup("pair");
    const members = ["a", "b", "c"];
    deps.poolMembers = async () => members;
    deps.creds = {
      get: async (_p: string, id: string) => ({ accessToken: `tok-${id}`, style: "anthropic" }),
      refreshAfter401: async () => { throw new Error("unexpected 401"); },
    } as never;
    const capturedAt = new Date(clock.ms).toISOString();
    for (const id of members) usage[id] = { status: "live", maxUtilization: 100, capturedAt };
    const refreshes: string[] = [];
    deps.refreshUsage = async (_p, id) => {
      refreshes.push(id);
      usage[id] = { status: "live", maxUtilization: 100, capturedAt };
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-no-storm", target: { kind: "pool" } }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = () => new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } });
    const r = await gw.request("http://gw.test/pool-no-storm/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
    await r.arrayBuffer();
    await settle();
    expect(r.status).toBe(429);
    expect(new Set(who())).toEqual(new Set(["Bearer tok-a", "Bearer tok-b", "Bearer tok-c"]));
    // Initial freshDepsFor refreshed each of the 3 members once; failover loop must NOT re-poll them (3 + 2 + 1).
    // Because each member already has a fresh 100% reading (< USAGE_TTL_MS), holdQuota skips the redundant post-429 poll.
    const counts = new Map<string, number>();
    for (const id of refreshes) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const id of members) expect(counts.get(id)).toBe(1);
  });

  test("holdQuota refreshes a member whose fresh cached reading is < 100% (e.g. 95%) even inside USAGE_TTL_MS", async () => {
    const { clock } = await burstSetup("pair");
    const capturedAt = new Date(clock.ms).toISOString();
    usage.a = { status: "live", maxUtilization: 95, capturedAt, windows: [{ label: "seven-day", utilization: 95, resetsAt: new Date(clock.ms + 3600_000).toISOString() }] };
    usage.b = { status: "live", maxUtilization: 96, capturedAt, windows: [{ label: "seven-day", utilization: 96, resetsAt: new Date(clock.ms + 3600_000).toISOString() }] };
    const refreshed: string[] = [];
    deps.refreshUsage = async (_p, id) => {
      refreshed.push(id);
      usage[id] = { status: "live", maxUtilization: 100, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 100, resetsAt: new Date(clock.ms + 3600_000).toISOString() }] };
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-95-to-100", target: { kind: "pool" } }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-a"
        ? new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const r = await gw.request("http://gw.test/pool-95-to-100/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
    await r.arrayBuffer();
    await settle();
    expect(r.status).toBe(200);
    expect(refreshed).toEqual(["a"]);
    expect(usage.a?.maxUtilization).toBe(100);
  });

  test("failed refresh under explicit reservePercent < 100 never turns into a cached 429 refusal on pool recheck", async () => {
    const { clock } = await burstSetup("single");
    deps.poolMembers = async () => ["a"];
    usage.a = { status: "live", maxUtilization: 95, capturedAt: new Date(clock.ms - 5_000).toISOString(), windows: [{ label: "seven-day", utilization: 95, resetsAt: new Date(clock.ms + 3600_000).toISOString() }] };
    let refreshes = 0;
    deps.refreshUsage = async () => {
      refreshes++;
      throw new Error("usage api down");
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-res-fail", target: { kind: "pool" }, reservePercent: 80 }));
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const r = await gw.request("http://gw.test/pool-res-fail/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
    expect(r.status).toBe(200);
    expect(refreshes).toBe(1);
  });

  test("default reservePercent=100 uses refreshUsageAuto while explicit reservePercent < 100 uses live refreshUsage", async () => {
    const { clock } = await burstSetup("single");
    deps.poolMembers = async () => ["a"];
    usage.a = { status: "live", maxUtilization: 100, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 100, resetsAt: new Date(clock.ms + 3600_000).toISOString() }] };
    let liveCalls = 0;
    let autoCalls = 0;
    deps.refreshUsage = async () => {
      liveCalls++;
      usage.a = { status: "live", maxUtilization: 20, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 20 }] };
    };
    deps.refreshUsageAuto = async () => {
      autoCalls++;
    };
    const gw = createGatewayApp(deps);
    const tDefault = await addApp(baseApp({ name: "pool-auto", target: { kind: "pool" }, reservePercent: 100 }));
    const tExplicit = await addApp(baseApp({ name: "pool-live", target: { kind: "pool" }, reservePercent: 80 }));
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });

    expect((await gw.request("http://gw.test/pool-auto/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tDefault}`, "user-agent": "claude-cli/2.1.321" } })).status).toBe(200);
    expect(autoCalls).toBe(1);
    expect(liveCalls).toBe(0);

    usage.a = { status: "live", maxUtilization: 95, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 95 }] };
    expect((await gw.request("http://gw.test/pool-live/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${tExplicit}`, "user-agent": "claude-cli/2.1.321" } })).status).toBe(200);
    expect(liveCalls).toBe(1);
  });

  test("failover with explicit reservePercent < 100 checks fallback candidate live before dispatching", async () => {
    const { clock, who } = await burstSetup("pair");
    const capturedAt = new Date(clock.ms).toISOString();
    const resetsAt = new Date(clock.ms + 3600_000).toISOString();
    usage.a = { status: "live", maxUtilization: 20, capturedAt, windows: [{ label: "seven-day", utilization: 20, resetsAt }] };
    usage.b = { status: "live", maxUtilization: 20, capturedAt, windows: [{ label: "seven-day", utilization: 20, resetsAt }] };
    const refreshed: string[] = [];
    deps.refreshUsage = async (_p, id) => {
      refreshed.push(id);
      if (id === "b") {
        usage.b = { status: "live", maxUtilization: 95, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 95, resetsAt }] };
      }
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-failover-reserve", target: { kind: "pool" }, reservePercent: 80 }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = () =>
      new Response("{}", {
        status: 429,
        headers: {
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-7d-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(resetAt),
        },
      });
    const r = await gw.request("http://gw.test/pool-failover-reserve/v1/messages", {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" },
    });
    await r.arrayBuffer();
    await settle();
    expect(r.status).toBe(429);
    // Fallback member b was cached at 20% but live at 95% >= 80%: it must be checked live and NOT dispatched.
    expect(who()).toEqual(["Bearer tok-a"]);
    expect(refreshed).toContain("b");
  });

  test("failover with explicit reservePercent < 100 re-refreshes fallback member even if it was already refreshed during initial selection", async () => {
    const { clock, who } = await burstSetup("pair");
    const capturedAt = new Date(clock.ms).toISOString();
    const resetsAt = new Date(clock.ms + 3600_000).toISOString();
    // Both start cached at 90% >= 80%, forcing initial selection to refresh both a and b.
    usage.a = { status: "live", maxUtilization: 90, capturedAt, windows: [{ label: "seven-day", utilization: 90, resetsAt }] };
    usage.b = { status: "live", maxUtilization: 90, capturedAt, windows: [{ label: "seven-day", utilization: 90, resetsAt }] };
    let bPolls = 0;
    let aInFlight = false;
    deps.refreshUsage = async (_p, id) => {
      if (id === "a") {
        usage.a = { status: "live", maxUtilization: 20, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 20, resetsAt }] };
      } else if (id === "b") {
        bPolls++;
        // During initial selection b is 20%; once a's request has run, b rises to 95%.
        const pct = aInFlight ? 95 : 20;
        usage.b = { status: "live", maxUtilization: pct, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: pct, resetsAt }] };
      }
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-failover-reserve-inflight", target: { kind: "pool" }, reservePercent: 80 }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = () => {
      aInFlight = true;
      return new Response("{}", {
        status: 429,
        headers: {
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-7d-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(resetAt),
        },
      });
    };
    const r = await gw.request("http://gw.test/pool-failover-reserve-inflight/v1/messages", {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" },
    });
    await r.arrayBuffer();
    await settle();
    expect(r.status).toBe(429);
    // Member b rose from 20% to 95% while member a was in flight; failover must re-check b live and NOT dispatch to it.
    expect(who()).toEqual(["Bearer tok-a"]);
    expect(bPolls).toBeGreaterThanOrEqual(2);
  });

  test("no-headroom failover with explicit reservePercent < 100 force-refreshes remaining members instead of reusing pre-flight readings", async () => {
    const { clock, who } = await burstSetup("pair");
    const capturedAt = new Date(clock.ms).toISOString();
    const resetsAt = new Date(clock.ms + 3600_000).toISOString();
    // Both start cached at 90% >= 80%, forcing initial selection to refresh BOTH a and b to 20%
    // so b is recorded in refreshedThisRequest before a is dispatched.
    usage.a = { status: "live", maxUtilization: 90, capturedAt, windows: [{ label: "seven-day", utilization: 90, resetsAt }] };
    usage.b = { status: "live", maxUtilization: 90, capturedAt, windows: [{ label: "seven-day", utilization: 90, resetsAt }] };
    let bPolls = 0;
    let aInFlight = false;
    deps.refreshUsage = async (_p, id) => {
      if (id === "a") {
        usage.a = { status: "live", maxUtilization: 20, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 20, resetsAt }] };
      } else if (id === "b") {
        bPolls++;
        // Initial pre-flight refresh sees b at 20%; while a runs, b's shared reading jumps to 95%.
        const pct = aInFlight ? 95 : 20;
        usage.b = { status: "live", maxUtilization: pct, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: pct, resetsAt }] };
      }
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-no-headroom-force", target: { kind: "pool" }, reservePercent: 80 }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = () => {
      aInFlight = true;
      // Member b's cached reading rises to 95% (>= 80% reserve) while a is in flight so failover hits the
      // no-headroom branch rather than returning b from pickCapable directly.
      usage.b = { status: "live", maxUtilization: 95, capturedAt: new Date(clock.ms).toISOString(), windows: [{ label: "seven-day", utilization: 95, resetsAt }] };
      return new Response("{}", {
        status: 429,
        headers: {
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-7d-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(resetAt),
        },
      });
    };
    const r = await gw.request("http://gw.test/pool-no-headroom-force/v1/messages", {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" },
    });
    await r.arrayBuffer();
    await settle();
    expect(r.status).toBe(429);
    // b was already refreshed to 20% during initial selection; failover hits no-headroom and MUST pass
    // force: true so b is re-polled live (95%) and never dispatched on its stale pre-flight reading.
    expect(who()).toEqual(["Bearer tok-a"]);
    expect(bPolls).toBeGreaterThanOrEqual(2);
    expect(usage.b?.maxUtilization).toBe(95);
  });

  test("model-scoped Fable quota 429 refreshes live even when account maxUtilization is 100% and Fable reads 95%", async () => {
    const { clock } = await burstSetup("pair");
    const capturedAt = new Date(clock.ms).toISOString();
    const resetsAt = new Date(clock.ms + 3600_000).toISOString();
    usage.a = {
      status: "live",
      maxUtilization: 100,
      capturedAt,
      windows: [
        { label: "seven-day", utilization: 100, resetsAt },
        { label: "fable-week", model: "Fable", utilization: 95, resetsAt },
      ],
    };
    usage.b = {
      status: "live",
      maxUtilization: 100,
      capturedAt,
      windows: [
        { label: "seven-day", utilization: 100, resetsAt },
        { label: "fable-week", model: "Fable", utilization: 96, resetsAt },
      ],
    };
    const refreshed: string[] = [];
    deps.refreshUsage = async (_p, id) => {
      refreshed.push(id);
      if (id === "a") {
        usage.a = {
          status: "live",
          maxUtilization: 100,
          capturedAt: new Date(clock.ms).toISOString(),
          windows: [
            { label: "seven-day", utilization: 100, resetsAt },
            { label: "fable-week", model: "Fable", utilization: 100, resetsAt },
          ],
        };
      }
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool-fable-refresh", target: { kind: "pool" } }));
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-a"
        ? new Response("{}", {
          status: 429,
          headers: {
            "anthropic-ratelimit-unified-status": "rejected",
            "anthropic-ratelimit-unified-representative-claim": "seven_day_fable",
            "anthropic-ratelimit-unified-7d_fable-status": "rejected",
            "anthropic-ratelimit-unified-reset": String(resetAt),
          },
        })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const r = await gw.request("http://gw.test/pool-fable-refresh/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "claude-fable-5-2" }),
      headers: { authorization: `Bearer ${t}`, "content-type": "application/json", "user-agent": "claude-cli/2.1.321" },
    });
    await r.arrayBuffer();
    await settle();
    expect(refreshed).toContain("a");
    expect(usage.a?.windows?.find((w) => w.model === "Fable")?.utilization).toBe(100);
  });

  test("a model-scoped 429 does not hold the member across requests after recovery", async () => {
    const { clock, who } = await burstSetup("single");
    deps.poolMembers = async () => ["a"];
    deps.refreshUsage = async (_p, id) => {
      usage[id] = fableReading(10, 100, { stale: true });
    };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "poolm", target: { kind: "pool" } }));
    const send = async (model: string) => {
      const r = await gw.request("http://gw.test/poolm/v1/messages", { method: "POST", body: JSON.stringify({ model, max_tokens: 1, messages: [] }), headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status });
    };
    const resetAt = Math.floor((clock.ms + 6 * 86_400_000) / 1000);
    let reset = false;
    handler = () => (reset ? new Response(anthropicJson, { headers: { "content-type": "application/json" } }) : new Response("{}", { status: 429, headers: fableHeaders(resetAt) }));
    expect((await send("claude-fable-5-2")).status).toBe(429);
    await settle();
    reset = true;
    seen.length = 0;
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect((await send("claude-fable-5-2")).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-a"]);
  });

  test("scopedResetUntil: the rejected scoped window's own reset, else the general one", () => {
    const now = NOW.getTime();
    const own = Math.floor((now + 3 * 86_400_000) / 1000);
    const general = Math.floor((now + 3_600_000) / 1000);
    expect(scopedResetUntil(new Headers({ "anthropic-ratelimit-unified-reset": String(general), "anthropic-ratelimit-unified-7d_oi-status": "rejected", "anthropic-ratelimit-unified-7d_oi-reset": String(own) }), now)).toBe(own * 1000);
    expect(scopedResetUntil(new Headers({ "anthropic-ratelimit-unified-reset": String(general), "anthropic-ratelimit-unified-7d_oi-status": "rejected" }), now)).toBe(general * 1000);
  });

  test("isModelScopedRejection: scoped window only, never when an account window is rejected", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    expect(isModelScopedRejection(h({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-7d_oi-status": "rejected" }))).toBe(true);
    expect(isModelScopedRejection(h({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-7d_oi-status": "rejected" }))).toBe(false);
    expect(isModelScopedRejection(h({ "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-5h-status": "rejected" }))).toBe(false);
    expect(isModelScopedRejection(h({ "anthropic-ratelimit-unified-status": "rejected" }))).toBe(false);
    expect(isModelScopedRejection(h({ "anthropic-ratelimit-unified-overage-status": "rejected", "anthropic-ratelimit-unified-status": "rejected" }))).toBe(false);
  });

  test("Codex usage_limit_reached 429 fails over within the request and does not hold the member across requests", async () => {
    const clock = { ms: NOW.getTime() };
    deps.now = () => new Date(clock.ms);
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "cx", provider: "codex", style: "openai", target: { kind: "pool" } }));
    const call = async () => { const r = await gw.request("http://gw.test/cx/v1/responses", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "codex_cli_rs/0.167.0" } }); return new Response(await r.arrayBuffer(), { status: r.status }); };
    usage.a = live(10);
    usage.b = live(20);
    let aLimited = true;
    handler = (_req, s) => (aLimited && s.headers.get("authorization") === "Bearer tok-a" ? new Response('{"error":{"type":"usage_limit_reached"}}', { status: 429 }) : new Response("{}", { headers: { "content-type": "application/json" } }));
    // Request 1: a fails with usage_limit_reached, fails over to b within the same request.
    expect((await call()).status).toBe(200);
    expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    // Account a is upgraded (5h limit removed): Request 2 tries a immediately and succeeds.
    aLimited = false;
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(seen.map((x) => x.headers.get("authorization"))).toEqual(["Bearer tok-a"]);
  });

  test("every member burst-held: the gateway waits for the first hold and serves 200, no 429 reaches the client", async () => {
    const { clock, call, who } = await burstSetup("pair");
    const start = clock.ms;
    const raw = '{"error":"busy"}';
    handler = () =>
      clock.ms < start + 5_000
        ? new Response(raw, { status: 429, headers: { "retry-after": "5" } })
        : new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const res = await call();
    expect(res.status).toBe(200);
    expect(who().slice(0, 2)).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    expect(clock.ms).toBe(start + 5_000);
  });
  test("a new request while every member is burst-held waits instead of being rejected", async () => {
    const { clock, call } = await burstSetup("pair");
    let limited = true;
    handler = () => (limited ? new Response("{}", { status: 429, headers: { "retry-after": "60" } }) : new Response(anthropicJson, { headers: { "content-type": "application/json" } }));
    expect((await call()).status).toBe(429); // upstream keeps refusing past the wait budget
    limited = false;
    clock.ms += 1_000;
    expect((await call()).status).toBe(200);
  });

  test("a quota-exhausted pool still answers 429 at once, without waiting", async () => {
    const { clock, call } = await burstSetup("pair");
    const start = clock.ms;
    const resetAt = Math.floor((clock.ms + 600_000) / 1000);
    handler = () => new Response("{}", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(resetAt) } });
    expect((await call()).status).toBe(429);
    expect(clock.ms).toBe(start);
  });

  const rejected = (reset: number, claim = "seven_day"): Response =>
    new Response('{"type":"error","error":{"type":"rate_limit_error","message":"weekly"}}', { status: 429, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset), "anthropic-ratelimit-unified-representative-claim": claim } });
  const ok = (): Response => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
  const staleFull = (): PoolUsage => ({ status: "live", stale: true, maxUtilization: 100, capturedAt: NOW.toISOString() } as PoolUsage);
  const poolOf = async (names: string[]) => {
    deps.poolMembers = async () => names;
    const clock = { ms: NOW.getTime() };
    deps.now = () => new Date(clock.ms);
    deps.sleep = async (ms) => { clock.ms += ms; };
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 100 }));
    const call = async () => { const r = await gw.request("http://gw.test/pool/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } }); return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers }); };
    return { clock, call, who: () => seen.map((x) => x.headers.get("authorization")) };
  };

  // Incident 19 Nov 2026: a burst 429 from the only member with headroom, then full members answered weekly 429s,
  // and the last full member's answer reached the client although the first member freed within seconds.
  test("a burst-held member with headroom is waited for after full members answered weekly 429s", async () => {
    const { clock, call } = await poolOf(["h", "full1", "full2"]);
    usage.h = live(29);
    usage.full1 = staleFull();
    usage.full2 = undefined;
    const start = clock.ms;
    const reset = Math.floor((start + 3 * 86_400_000) / 1000);
    handler = (_req, s) =>
      s.headers.get("authorization") === "Bearer tok-h"
        ? clock.ms < start + 5_000
          ? new Response("ordinary throttle", { status: 429, headers: { "retry-after": "5" } })
          : ok()
        : rejected(reset);
    const res = await call();
    expect(res.status).toBe(200);
    expect(clock.ms).toBe(start + 5_000);
  });
  test("a burst member that keeps refusing gives the short retry 429, never a full member's weekly answer", async () => {
    const { call } = await poolOf(["h", "full1"]);
    usage.h = live(29);
    usage.full1 = staleFull();
    const reset = Math.floor((NOW.getTime() + 3 * 86_400_000) / 1000);
    handler = (_req, s) => (s.headers.get("authorization") === "Bearer tok-h" ? new Response("{}", { status: 429, headers: { "retry-after": "60" } }) : rejected(reset));
    const res = await call();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect(res.headers.get("anthropic-ratelimit-unified-status")).not.toBe("rejected");
    expect(await res.text()).not.toContain("weekly");
  });

  test("all members exhausted: the native answer carries the earliest reset, from a never-tried member's live reading", async () => {
    const { clock, call } = await poolOf(["a", "b"]);
    const start = clock.ms;
    const early = Math.floor((clock.ms + 3_600_000) / 1000);
    const late = Math.floor((clock.ms + 5 * 86_400_000) / 1000);
    usage.a = staleFull();
    usage.b = { status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "session", utilization: 100, resetsAt: new Date(early * 1000).toISOString() }] };
    handler = () => rejected(late);
    const res = await call();
    expect(res.status).toBe(429);
    expect(clock.ms).toBe(start);
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(early + RESET_SETTLE_BUFFER_SEC));
    expect(res.headers.get("anthropic-ratelimit-unified-representative-claim")).toBe("five_hour");
  });

  test("all members exhausted: the native answer carries the earliest reset, from a tried stale member's 429", async () => {
    const { clock, call } = await poolOf(["a", "b"]);
    const early = Math.floor((clock.ms + 2 * 86_400_000) / 1000);
    const late = Math.floor((clock.ms + 5 * 86_400_000) / 1000);
    usage.a = staleFull();
    usage.b = staleFull();
    handler = (_req, s) => (s.headers.get("authorization") === "Bearer tok-a" ? rejected(late) : rejected(early));
    const res = await call();
    expect(res.status).toBe(429);
    expect(seen.length).toBe(2);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(early + RESET_SETTLE_BUFFER_SEC));
    expect(res.headers.get("anthropic-ratelimit-unified-representative-claim")).toBe("seven_day");
  });

  test("single-member pool: burst 429 reaches the client once and recovers within the hold window", async () => {
    const { clock, call } = await burstSetup("single");
    usage.b = live(100);
    let limited = true;
    handler = () => (limited ? new Response("{}", { status: 429 }) : new Response(anthropicJson, { headers: { "content-type": "application/json" } }));
    expect((await call()).status).toBe(429);
    limited = false;
    clock.ms += 16_000;
    expect((await call()).status).toBe(200);
  });

  /** Pool app whose `get` throws `fail(id)` while it returns an error (until `sig[id]` changes for login-dead). */
  const credSetup = async (members: string[], fail: (id: string, sig: string) => Error | undefined, handlerFor?: (who: string) => Response) => {
    const clock = { ms: NOW.getTime() };
    deps.now = () => new Date(clock.ms);
    deps.sleep = async (ms) => { clock.ms += ms; };
    const sig: Record<string, string> = Object.fromEntries(members.map((m) => [m, "s1"]));
    const gets: string[] = [];
    const get = deps.creds.get.bind(deps.creds);
    deps.creds = {
      get: async (p: GatewayApp["provider"], id: string) => {
        gets.push(id);
        const e = fail(id, sig[id]!);
        if (e) throw e;
        return get(p, id);
      },
      refreshAfter401: deps.creds.refreshAfter401,
      signature: async (_p: string, id: string) => sig[id],
    } as unknown as GatewayDeps["creds"];
    deps.poolMembers = async () => members;
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    const call = async () => { const r = await gw.request("http://gw.test/pool/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } }); return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers }); };
    members.forEach((m, i) => (usage[m] = live(10 * (i + 1))));
    handler = (_req, s) => (handlerFor ? handlerFor(s.headers.get("authorization")!.slice("Bearer tok-".length)) : new Response(anthropicJson, { headers: { "content-type": "application/json" } }));
    return { clock, sig, gets, call, who: () => seen.map((x) => x.headers.get("authorization")) };
  };
  const deadLogin = (dead: string[]) => (id: string, sig: string) => (dead.includes(id) && sig === "s1" ? new GatewayCredentialError("login-dead", "claude", id) : undefined);

  test("a refresh-failed (short) hold is released the moment the credential changes, not after the hold", async () => {
    const failing = (id: string, sig: string) => (id === "a" && sig === "s1" ? new GatewayCredentialError("refresh-failed", "claude", id) : undefined);
    const { sig, call, who } = await credSetup(["a", "b"], failing);
    await call();
    seen.length = 0;
    await call();
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    sig.a = "s2"; // portal re-login rewrote the credential file; no clock advance
    await call();
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("a dead-login pool member is skipped and the request succeeds on the next member", async () => {
    const { call, who } = await credSetup(["a", "b"], deadLogin(["a"]));
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-b"]);
  });

  test("a held dead-login member is retried once its credential changes", async () => {
    const { clock, sig, call, who } = await credSetup(["a", "b"], deadLogin(["a"]));
    await call();
    seen.length = 0;
    clock.ms += 5 * 60_000;
    await call();
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    sig.a = "s2";
    await call();
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("a dead-login member is not read for ten minutes, then once more", async () => {
    const { clock, gets, call } = await credSetup(["a", "b"], deadLogin(["a"]));
    await call();
    expect(gets.filter((g) => g === "a").length).toBe(1);
    clock.ms += 10 * 60_000 - 1000;
    await call();
    await call();
    expect(gets.filter((g) => g === "a").length).toBe(1);
    clock.ms += 2000;
    await call();
    expect(gets.filter((g) => g === "a").length).toBe(2);
  });

  test("an all-dead pool returns 502 with the safe message after trying both members", async () => {
    const { call, gets } = await credSetup(["a", "b"], deadLogin(["a", "b"]));
    const res = await call();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("is logged out");
    expect(gets.sort()).toEqual(["a", "b"]);
    expect(seen.length).toBe(0);
  });

  test("a dead login on a pinned app keeps returning 502 without failover", async () => {
    const t = await addApp(baseApp({ name: "pinned", target: { kind: "pin", identity: "a" } }));
    const get = deps.creds.get.bind(deps.creds);
    deps.creds = { ...deps.creds, get: async (p: GatewayApp["provider"], id: string) => { if (id === "a") throw new GatewayCredentialError("login-dead", p, id); return get(p, id); } } as GatewayDeps["creds"];
    const gw = createGatewayApp(deps);
    const r = await gw.request("http://gw.test/pinned/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
    expect(r.status).toBe(502);
    expect(seen.length).toBe(0);
  });

  test("a transient credential error holds the member only for the short default", async () => {
    let failOnce = true;
    const { clock, call, who } = await credSetup(["a", "b"], (id) => {
      if (id === "a" && failOnce) {
        failOnce = false;
        return new GatewayCredentialError("refresh-failed", "claude", id);
      }
      return undefined;
    });
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    clock.ms += 20_000;
    await call();
    expect(who()).toEqual(["Bearer tok-a"]);
  });

  test("a credential hold is not overwritten by an earlier member's burst hold", async () => {
    const { call, who } = await credSetup(["a", "b", "c"], deadLogin(["b"]), (w) => (w === "a" ? new Response("ordinary throttle", { status: 429 }) : new Response(anthropicJson, { headers: { "content-type": "application/json" } })));
    const res = await call();
    expect(res.status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-c"]);
  });
  test("a second 401 after successful renewal passes through without trying another member", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = () => new Response('{"error":{"type":"authentication_error","message":"still unauthorised"}}', { status: 401, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("still unauthorised");
    expect(refreshCalls).toBe(1);
    expect(seen).toHaveLength(2); // original request and one post-renewal retry
    expect((await rows())[0]).toMatchObject({ httpStatus: 401, status: "upstream_error" });
  });

  test("a payment-required answer does not prove subscription usage exhaustion", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    const raw = '{"error":{"type":"payment_required","message":"update billing details"}}';
    handler = () => new Response(raw, { status: 402, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(402);
    expect(await res.text()).toBe(raw);
    expect(seen).toHaveLength(1);
  });

  test("a pool 401 whose refresh is in cooldown holds the member and fails over", async () => {
    refreshImpl = async () => {
      throw new RefreshCooldownError("claude", "a");
    };
    const { clock, call, who } = await credSetup(["a", "b"], () => undefined, (w) => (w === "a" ? new Response("{}", { status: 401 }) : new Response(anthropicJson, { headers: { "content-type": "application/json" } })));
    expect((await call()).status).toBe(200);
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]);
    seen.length = 0;
    await call();
    expect(who()).toEqual(["Bearer tok-b"]);
    seen.length = 0;
    clock.ms += 20_000;
    await call();
    expect(who()[0]).toBe("Bearer tok-a");
  });

  test("while only a burst hold remains, the client gets a plain short 429 without unified headers", async () => {
    const { call } = await credSetup(["a"], () => undefined, () => new Response("ordinary throttle", { status: 429, headers: { "retry-after": "15" } }));
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("15");
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBeNull();
    expect(await res.text()).toBe("ordinary throttle");
  });
  test("while only credential holds remain, the client gets the stored 502 message", async () => {
    const { call } = await credSetup(["a"], deadLogin(["a"]));
    expect((await call()).status).toBe(502);
    const res = await call();
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("is logged out");
  });

  test("a burst hold is preferred over a credential hold in the rejection, even when the dead member has lower usage", async () => {
    const { call } = await credSetup(["a", "b"], deadLogin(["a"]), () => new Response("ordinary throttle", { status: 429, headers: { "retry-after": "15" } }));
    const res = await call();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("15");
    expect(await res.text()).toBe("ordinary throttle");
  });
  test("all members exhausted gives one 429 with a reason in the log", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    const raw = '{"error":"ordinary throttle"}';
    handler = () => new Response(raw, { status: 429, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(raw);
    expect(seen).toHaveLength(2);
    expect((await rows()).at(-1)).toMatchObject({ status: "upstream_error", httpStatus: 429 });
  });
  test("a member at 100% is skipped even with reserve 100", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 100 }));
    usage.a = { ...live(10), windows: [{ label: "seven-day", utilization: 100 }] };
    usage.b = live(99.5);
    await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok-b");
  });

  test("429 on a pinned app passes through without failover", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response("{}", { status: 429 });
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(429);
    expect(seen.length).toBe(1);
  });

  test("no failover after first byte", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = () => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode("data: one\n\n"));
          setTimeout(() => c.error(new Error("boom")), 20);
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(seen.length).toBe(1);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]!.status).toBe("stream_error");
  });

  test("body over replay limit streams through without failover", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = () => new Response("{}", { status: 429, headers: { "content-type": "application/json" } });
    const big = new Uint8Array(32 * 1024 * 1024 + 1000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
    const res = await call("/pool/v1/messages", t, { method: "POST", body: big, headers: { "content-type": "application/octet-stream" } });
    expect(res.status).toBe(429);
    expect(seen.length).toBe(1);
    expect(seen[0]!.body.length).toBe(big.length);
    expect(Buffer.from(seen[0]!.body).equals(Buffer.from(big))).toBe(true);
  });

  test("401 triggers one refresh and retry", async () => {
    const t = await addApp(baseApp({}));
    handler = (_req, s) =>
      s.headers.get("authorization") === `Bearer ${"fresh"}-id1`
        ? new Response(anthropicJson, { headers: { "content-type": "application/json" } })
        : new Response('{"e":"auth"}', { status: 401 });
    const body = '{"model":"x"}';
    const res = await call("/pin/v1/messages", t, { method: "POST", body });
    expect(res.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(seen.length).toBe(2);
    expect(Buffer.from(seen[1]!.body).toString()).toBe(body);
    const r = await rows();
    expect(r.map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["id1", "upstream_error", 401, 1],
      ["id1", "ok", 200, 2],
    ]);
    expect(r[0]!.attemptKey).not.toBe(r[1]!.attemptKey);
  });

  test("a second 401 is passed through without another refresh", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response('{"e":"auth"}', { status: 401 });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(seen.length).toBe(2);
  });

  test("refresh cooldown passes the upstream 401 through unchanged", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response('{"upstream":"401"}', { status: 401 });
    refreshImpl = async () => {
      throw new RefreshCooldownError("claude", "id1");
    };
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('{"upstream":"401"}');
  });

  test("credential errors give a provider-shaped error with the reason only", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response("{}", { status: 401 });
    refreshImpl = async () => {
      throw new GatewayCredentialError("refresh-failed", "claude", "id1", new Error("cause-marker-path leak-marker"));
    };
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).toContain("refresh-failed");
    expect(text).not.toContain("cause-marker");
    expect(text).not.toContain("id1");
    expect(logs.join("\n")).not.toContain("leak-marker");
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ httpStatus: 502, status: "credential_error" });
    // The request log row names the stable code, never the cause.
    expect(logs.find((l) => l.includes('"event":"request"') && l.includes('"credential_error"'))).toContain('"reason":"credential:refresh-failed"');
  });

  test("a dead login logs its code in the credential_error row", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response("{}", { status: 401 });
    refreshImpl = async () => {
      throw new GatewayCredentialError("login-dead", "claude", "id1");
    };
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(502);
    expect(logs.find((l) => l.includes('"event":"request"') && l.includes('"credential_error"'))).toContain('"reason":"credential:login-dead"');
  });
});

describe("dead login", () => {
  test("the cluster gateway tells the client which login is out and how to log back in", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response("{}", { status: 401 });
    refreshImpl = async () => {
      throw new GatewayCredentialError("login-dead", "claude", "id1");
    };
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.message).toContain('claude identity "id1" is logged out');
    expect(body.error.message).toContain("claude --identity=id1");
    expect(res.status).toBe(502);
  });

  test("every gateway-made response carries x-ais-gateway: 1 (errors, unknown app, success)", async () => {
    const t = await addApp(baseApp({}));
    const bad = await call("/pin/v1/messages", "wrong", { method: "POST", body: "{}" });
    expect(bad.status).toBe(401);
    expect(bad.headers.get("x-ais-gateway")).toBe("1");
    const unknown = await call("/nope/v1/messages", t, { method: "POST", body: "{}" });
    expect(unknown.headers.get("x-ais-gateway")).toBe("1");
    handler = () => new Response("{}", { status: 200 });
    const ok = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(ok.headers.get("x-ais-gateway")).toBe("1");
  });
});

describe("client abort", () => {
  test("client abort mid-stream aborts upstream and records client_aborted", async () => {
    const t = await addApp(baseApp({}));
    let upstreamAborted!: () => void;
    const aborted = new Promise<void>((r) => (upstreamAborted = r));
    handler = (req) => {
      req.signal.addEventListener("abort", () => upstreamAborted());
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":9,"output_tokens":1}}}\n\n'));
        },
        cancel() {
          upstreamAborted();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const gw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGatewayApp(deps).fetch });
    servers.push(gw);
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gw.port}/pin/v1/messages`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value?.length).toBeGreaterThan(0);
    ac.abort();
    await reader.read().catch(() => undefined);
    await Promise.race([aborted, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not aborted")), 3000))]);
    let r: UsageRow[] = [];
    for (let i = 0; i < 50 && r.length === 0; i++) {
      r = await rows();
      if (r.length === 0) await new Promise((x) => setTimeout(x, 40));
    }
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ status: "client_aborted", inputTokens: 9, streamed: true });
    const reqLog = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request");
    expect(reqLog).toMatchObject({ status: "client_aborted", tap: "aborted" });
  });

  test("client abort right after response.completed before EOF records ok and tap ok", async () => {
    const t = await addApp(baseApp({ name: "cx-abort-after", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" } }));
    let upstreamAborted!: () => void;
    const aborted = new Promise<void>((r) => (upstreamAborted = r));
    handler = (req) => {
      req.signal.addEventListener("abort", () => upstreamAborted());
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: response.completed\ndata: {"type":"response.completed","response":{"model":"gpt-5","status":"completed","usage":{"input_tokens":12,"output_tokens":5}}}\n\n'));
        },
        cancel() {
          upstreamAborted();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const gw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGatewayApp(deps).fetch });
    servers.push(gw);
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gw.port}/cx-abort-after/v1/responses`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "codex_cli_rs/0.167.0" },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value?.length).toBeGreaterThan(0);
    ac.abort();
    await reader.read().catch(() => undefined);
    await Promise.race([aborted, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not aborted")), 3000))]);
    let r: UsageRow[] = [];
    for (let i = 0; i < 50 && r.length === 0; i++) {
      r = await rows();
      if (r.length === 0) await new Promise((x) => setTimeout(x, 40));
    }
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ status: "ok", inputTokens: 12, outputTokens: 5, streamed: true });
    const reqLog = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request");
    expect(reqLog).toMatchObject({ status: "ok", tap: "ok" });
  });

  test("client abort mid-stream before response.completed records client_aborted and tap aborted", async () => {
    const t = await addApp(baseApp({ name: "cx-abort-mid", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" } }));
    let upstreamAborted!: () => void;
    const aborted = new Promise<void>((r) => (upstreamAborted = r));
    handler = (req) => {
      req.signal.addEventListener("abort", () => upstreamAborted());
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: response.in_progress\ndata: {"type":"response.in_progress","response":{"status":"in_progress"}}\n\n'));
        },
        cancel() {
          upstreamAborted();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const gw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGatewayApp(deps).fetch });
    servers.push(gw);
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gw.port}/cx-abort-mid/v1/responses`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "codex_cli_rs/0.167.0" },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value?.length).toBeGreaterThan(0);
    ac.abort();
    await reader.read().catch(() => undefined);
    await Promise.race([aborted, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not aborted")), 3000))]);
    let r: UsageRow[] = [];
    for (let i = 0; i < 50 && r.length === 0; i++) {
      r = await rows();
      if (r.length === 0) await new Promise((x) => setTimeout(x, 40));
    }
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ status: "client_aborted", streamed: true });
    const reqLog = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request");
    expect(reqLog).toMatchObject({ status: "client_aborted", tap: "aborted" });
  });

  test("client abort right after Anthropic message_stop before EOF records ok and tap ok", async () => {
    const t = await addApp(baseApp({}));
    let upstreamAborted!: () => void;
    const aborted = new Promise<void>((r) => (upstreamAborted = r));
    handler = (req) => {
      req.signal.addEventListener("abort", () => upstreamAborted());
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(
            'event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":9,"output_tokens":1}}}\n\n' +
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n' +
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ));
        },
        cancel() {
          upstreamAborted();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    const gw = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createGatewayApp(deps).fetch });
    servers.push(gw);
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${gw.port}/pin/v1/messages`, {
      method: "POST",
      body: "{}",
      headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value?.length).toBeGreaterThan(0);
    ac.abort();
    await reader.read().catch(() => undefined);
    await Promise.race([aborted, new Promise((_, rej) => setTimeout(() => rej(new Error("upstream not aborted")), 3000))]);
    let r: UsageRow[] = [];
    for (let i = 0; i < 50 && r.length === 0; i++) {
      r = await rows();
      if (r.length === 0) await new Promise((x) => setTimeout(x, 40));
    }
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ status: "ok", inputTokens: 9, outputTokens: 7, streamed: true });
    const reqLog = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request");
    expect(reqLog).toMatchObject({ status: "ok", tap: "ok" });
  });
});

describe("fix round 1", () => {
  test("encoded or cased gateway token in the query is rejected and never forwarded", async () => {
    const t = await addApp(baseApp({}));
    const encoded = t.replace("_", "%5F");
    for (const q of [`?key=${encoded}`, `?key=${t.toUpperCase()}`, `?${encoded}=1`, `?a=x&key=${encodeURIComponent(t)}`, `?key=${t.replace("aisg_", "AiSg%5f")}`]) {
      const res = await call(`/pin/v1/messages${q}`, t, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { type: string }).type).toBe("error");
    }
    expect(seen.length).toBe(0);
    expect(logs.join("\n")).not.toContain(parseToken(t)!.secret);
    expect((await call("/pin/v1/messages?beta=true", t, { method: "POST", body: "{}" })).status).toBe(200);
  });

  test("poolMembers throwing gives the app's error shape and exactly one row", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    deps.poolMembers = async () => {
      throw new Error("members unavailable at /srv/secret");
    };
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text).type).toBe("error");
    expect(text).not.toContain("srv");
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ app: "pool", httpStatus: 500 });
  });

  test("upload abort gives one client_aborted row", async () => {
    const t = await addApp(baseApp({}));
    const ac = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(enc.encode("{"));
        queueMicrotask(() => {
          ac.abort();
          c.error(new Error("client went away"));
        });
      },
    });
    await Promise.resolve(callRaw("/pin/v1/messages", t, { method: "POST", body, signal: ac.signal, duplex: "half" } as RequestInit)).catch(() => undefined);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]!.status).toBe("client_aborted");
    expect(seen.length).toBe(0);
  });

  test("a client that is already gone gets no upstream call", async () => {
    const t = await addApp(baseApp({}));
    const ac = new AbortController();
    ac.abort();
    await Promise.resolve(callRaw("/pin/v1/messages", t, { method: "POST", body: "{}", signal: ac.signal })).catch(() => undefined);
    expect(seen.length).toBe(0);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]!.status).toBe("client_aborted");
  });

  test("headers named by Connection are stripped both ways, and proxy-connection", async () => {
    const t = await addApp(baseApp({}));
    const real = deps.fetch;
    let sent: Headers | undefined;
    deps.fetch = (async (_u: string, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return new Response("{}", { headers: { connection: "x-resp-hop", "x-resp-hop": "1", "proxy-connection": "keep-alive", "x-keep": "yes" } });
    }) as unknown as typeof fetch;
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}", headers: { connection: "x-req-hop", "x-req-hop": "1", "proxy-connection": "keep-alive", "x-keep": "yes" } });
    deps.fetch = real;
    expect(sent!.get("x-req-hop")).toBeNull();
    expect(sent!.get("proxy-connection")).toBeNull();
    expect(sent!.get("x-keep")).toBe("yes");
    expect(res.headers.get("x-resp-hop")).toBeNull();
    expect(res.headers.get("proxy-connection")).toBeNull();
    expect(res.headers.get("x-keep")).toBe("yes");
  });

  const poolApp = async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    return t;
  };
  const forbidden = (error: object) => new Response(JSON.stringify({ error }), { status: 403, headers: { "content-type": "application/json" } });

  test("a 403 permission error does not fail over; a 403 quota error does", async () => {
    const t = await poolApp();
    handler = () => forbidden({ type: "permission_error", message: "insufficient permissions for this key" });
    expect((await call("/pool/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(403);
    expect(seen.length).toBe(1);
    seen.length = 0;
    handler = (_r, s) => (s.headers.get("authorization") === "Bearer tok-a" ? forbidden({ type: "insufficient_quota" }) : new Response("{}", { headers: { "content-type": "application/json" } }));
    expect((await call("/pool/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(seen.length).toBe(2);
  });

  test("an oversized 403 body is only peeked at and still passes through unchanged", async () => {
    const t = await poolApp();
    const big = JSON.stringify({ pad: "x".repeat(200 * 1024), error: { type: "insufficient_quota" } });
    handler = () => new Response(big, { status: 403, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe(big);
    expect(seen.length).toBe(1);
  });

  // Changed: a pool no longer passes the last member's 429 through. A burst 429 with the only other member unusable
  // now ends in the gateway's own short retry answer.
  test("a failover target that cannot be tried ends in the short retry 429", async () => {
    const t = await poolApp();
    const get = deps.creds.get.bind(deps.creds);
    deps.creds = { ...deps.creds, get: async (p: GatewayApp["provider"], id: string) => { if (id === "b") throw new GatewayCredentialError("no-credential", p, id); return get(p, id); }, refreshAfter401: deps.creds.refreshAfter401 } as GatewayDeps["creds"];
    usage.a = live(5);
    const raw = '{"orig":"429"}';
    handler = () => new Response(raw, { status: 429, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(raw);
    expect(seen).toHaveLength(1);
    expect((await rows())[0]).toMatchObject({ httpStatus: 429, status: "upstream_error" });
  });
  test("an over-limit body 401 refreshes the credential but is not retried", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response('{"e":"auth"}', { status: 401 });
    const big = new Uint8Array(32 * 1024 * 1024 + 10);
    const res = await call("/pin/v1/messages", t, { method: "POST", body: big, headers: { "content-type": "application/octet-stream" } });
    expect(res.status).toBe(401);
    expect(refreshCalls).toBe(1);
    expect(seen.length).toBe(1);
  });

  test("a chunked body over the limit streams through without failover", async () => {
    const t = await poolApp();
    handler = () => new Response("{}", { status: 429, headers: { "content-type": "application/json" } });
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (n++ < 33) c.enqueue(chunk);
        else c.close();
      },
    });
    const res = await call("/pool/v1/messages", t, { method: "POST", body, duplex: "half", headers: { "content-type": "application/octet-stream" } } as RequestInit);
    expect(res.status).toBe(429);
    expect(seen.length).toBe(1);
    expect(seen[0]!.body.length).toBe(33 * 1024 * 1024);
  });

  test("cap check failing open is counted", async () => {
    const t = await addApp(baseApp({ dailyTokens: 10 }));
    const failures: string[] = [];
    deps.metrics = { ...noopMetrics, failOpen: (_a, reason) => void failures.push(reason) };
    store.usageSince = async () => {
      throw new Error("db down");
    };
    expect((await call("/pin/v1/messages", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(failures).toEqual(["cap_check_failed"]);
  });

  test("encoded slashes and dot segments in the path are rejected", async () => {
    const t = await addApp(baseApp({}));
    for (const p of ["/pin/v1%2Fmessages", "/pin/v1/a%5Cb", "/pin/v1/a%2fb"]) {
      const res = await call(p, t, { method: "POST", body: "{}" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { type: string }).type).toBe("error");
    }
    expect(seen.length).toBe(0);
    expect((await rows()).length).toBe(0); // a refused path is meta: a log line and a meta count, no ledger row
  });

  test("a bare % in the query does not cause a false 401", async () => {
    const t = await addApp(baseApp({}));
    const res = await call("/pin/v1/messages?q=100%", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(seen.length).toBe(1);
    // A token hidden next to a bare % is still caught.
    const bad = await call(`/pin/v1/messages?q=100%&k=${t.replace("_", "%5F")}`, t, { method: "POST", body: "{}" });
    expect(bad.status).toBe(401);
    expect(seen.length).toBe(1);
  });

  test("a body read failure without an abort is a 400 in the app's shape with one row", async () => {
    const t = await addApp(baseApp({}));
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("socket reset at /srv/secret"));
      },
    });
    const res = await call("/pin/v1/messages", t, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain("srv");
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ httpStatus: 400, status: "rejected" });
    expect(seen.length).toBe(0);
  });

  test("%2F is allowed only in the final segment after /models/", async () => {
    const t = await addApp(baseApp({ name: "oa", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" } }));
    const ok = await call("/oa/v1/models/org%2Fmodel", t, { method: "GET" });
    expect(ok.status).toBe(200);
    expect(new URL(seen[0]!.url).pathname.endsWith("/v1/models/org%2Fmodel")).toBe(true);
    expect((await call("/oa/v1/models/org%2fmodel", t, { method: "GET" })).status).toBe(200);
    for (const p of ["/oa/v1%2Fmodels/x", "/oa/v1/models%2Fx", "/oa/v1/models/a%2Fb/c", "/oa/v1/other/a%2Fb", "/oa/v1/models/%2e%2e%2Fx", "/oa/v1/models/a%2F%2e%2e", "/oa/v1/models/a%5Cb"]) {
      const res = await call(p, t, { method: "GET" });
      expect(res.status).toBe(400);
    }
    expect(seen.length).toBe(2);
  });

  test("dot segments hidden in the model id, or %2F outside the openai models route, are refused with no upstream call", async () => {
    const t = await addApp(baseApp({ name: "oa", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" } }));
    for (const p of ["/oa/v1/models/..%2F..%2Fx", "/oa/v1/models/a%2F..%2Fb", "/oa/v1/models/.%2Fx", "/oa/v1/models/a%2F%2Fb", "/oa/v1/models/%2Fx", "/oa/v1/models/x%2F", "/oa/v1/foo/models/..%2Fbar", "/oa/v1/foo/models/org%2Fmodel", "/oa/v1/models/a%2F."]) {
      expect((await call(p, t, { method: "GET" })).status).toBe(400);
    }
    expect(seen.length).toBe(0);
    const an = await addApp(baseApp({ name: "an" }));
    expect((await call("/an/v1/models/org%2Fmodel", an, { method: "GET" })).status).toBe(400);
    expect(seen.length).toBe(0);
    expect((await call("/oa/v1/models/org%2Fmodel", t, { method: "GET" })).status).toBe(200);
  });

  test("a body read failure followed by an abort on the next tick is client_aborted", async () => {
    const t = await addApp(baseApp({}));
    const ac = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error("socket reset"));
        setTimeout(() => ac.abort(), 0);
      },
    });
    const res = await Promise.resolve(callRaw("/pin/v1/messages", t, { method: "POST", body, signal: ac.signal, duplex: "half" } as RequestInit)).catch(() => undefined);
    if (res) await res.arrayBuffer().catch(() => undefined);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ status: "client_aborted", httpStatus: 499 });
    expect(seen.length).toBe(0);
  });

  test("an aborted failover attempt cancels the original 429 body", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(5);
    usage.b = live(10);
    const ac = new AbortController();
    let cancelled = false;
    let calls = 0;
    deps.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('{"e":"rl"}'));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 429, headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor((NOW.getTime() + 3600000) / 1000)) } });
      }
      ac.abort();
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    await Promise.resolve(callRaw("/pool/v1/messages", t, { method: "POST", body: "{}", signal: ac.signal })).catch(() => undefined);
    expect(calls).toBe(2);
    expect(cancelled).toBe(true);
    const r = await rows();
    expect(r.length).toBe(2);
    expect(new Set(r.map((row) => row.attemptKey)).size).toBe(2);
    expect(r.some((row) => row.status === "upstream_error" && row.httpStatus === 429 && row.identity === "a")).toBe(true);
    expect(r.some((row) => row.status === "client_aborted" && row.httpStatus === 499 && row.identity === "b")).toBe(true);
  });

  test("a store failure before auth gives 502, a metric and no ledger row", async () => {
    const t = await addApp(baseApp({}));
    const fails: Array<[string, string | undefined]> = [];
    deps.metrics = { ...noopMetrics, authFailure: (reason, app) => void fails.push([reason, app]) };
    store.tokensFor = async () => {
      throw new Error("db down");
    };
    const known = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(known.status).toBe(502);
    expect(((await known.json()) as { type: string }).type).toBe("error"); // anthropic shape
    store.getApp = async () => {
      throw new Error("db down");
    };
    const unknown = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(unknown.status).toBe(502);
    expect(((await unknown.json()) as { type: string }).type).toBe("error"); // guessed from the path: anthropic
    const guessedOpenai = await call("/pin/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(guessedOpenai.status).toBe(502);
    expect(((await guessedOpenai.json()) as { error: { type: string } }).error.type).toBe("server_error");
    expect(fails).toEqual([
      ["auth-error", "pin"],
      ["auth-error", undefined],
      ["auth-error", undefined],
    ]);
    expect((await rows()).length).toBe(0);
    expect(seen.length).toBe(0);
  });
});

describe("native limit answers", () => {
  test("all providers switch on confirmed usage exhaustion and expose a whole-pool limit", async () => {
    const cases = [
      ["claude", "anthropic", "/v1/messages"],
      ["codex", "openai", "/v1/responses"],
      ["kimi", "openai", "/v1/chat/completions"],
      ["grok", "openai", "/v1/chat/completions"],
      ["zai", "openai", "/v1/chat/completions"],
      ["opencode", "openai", "/v1/chat/completions"],
    ] as const;
    for (const [provider, style, path] of cases) {
      const token = await addApp(baseApp({ name: `pool-${provider}`, provider, style, target: { kind: "pool" } }));
      usage.a = live(10);
      usage.b = live(20);
      seen.length = 0;
      handler = (_req, seenReq) => [...seenReq.headers.values()].some((value) => value.includes("tok-a"))
        ? new Response('{"error":{"type":"usage_limit_reached","message":"usage limit reached"}}', { status: 429, headers: { "content-type": "application/json" } })
        : new Response("{}", { headers: { "content-type": "application/json" } });
      const success = await call(`/pool-${provider}${path}`, token, { method: "POST", body: "{}" });
      expect(success.status).toBe(200);
      expect(seen.map((x) => [...x.headers.values()].find((value) => value.includes("tok-"))?.replace(/^Bearer /, ""))).toEqual(["tok-a", "tok-b"]);

      seen.length = 0;
      handler = () => new Response('{"error":{"type":"usage_limit_reached","message":"usage limit reached"}}', { status: 429, headers: { "content-type": "application/json" } });
      const exhausted = await call(`/pool-${provider}${path}`, token, { method: "POST", body: "{}" });
      expect(exhausted.status).toBe(429);
      expect(await exhausted.text()).toContain("Resets at");
      expect(seen).toHaveLength(2);

      seen.length = 0;
      const invalid = '{"error":{"type":"invalid_request_error","message":"bad request fixture"}}';
      handler = (_req, seenReq) => [...seenReq.headers.values()].some((value) => value.includes("tok-a"))
        ? new Response('{"error":{"type":"usage_limit_reached","message":"usage limit reached"}}', { status: 429, headers: { "content-type": "application/json" } })
        : new Response(invalid, { status: 400, headers: { "content-type": "application/json" } });
      const mixed = await call(`/pool-${provider}${path}`, token, { method: "POST", body: "{}" });
      expect(mixed.status).toBe(400);
      expect(await mixed.text()).toBe(invalid);
      expect(seen).toHaveLength(2);
    }
  });
  const win = (five: number, fiveReset: string, seven = 10): PoolUsage => ({
    status: "live",
    maxUtilization: Math.max(five, seven),
    capturedAt: NOW.toISOString(),
    windows: [
      { label: "five-hour", utilization: five, resetsAt: fiveReset },
      { label: "seven-day", utilization: seven, resetsAt: "2026-11-05T09:00:00.000Z" },
    ],
  });

  test("pool with every member over the reserve answers with the Anthropic limit shape and the earliest reset", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" }, reservePercent: 80 }));
    usage.a = win(100, "2026-11-02T14:00:00.000Z");
    usage.b = win(90, "2026-11-02T12:30:00.000Z");
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("x-ais-gateway")).toBe("1");
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(1793622600 + RESET_SETTLE_BUFFER_SEC));
    expect(res.headers.get("anthropic-ratelimit-unified-representative-claim")).toBe("five_hour");
    expect(res.headers.get("retry-after")).toBe(String(9000 + RESET_SETTLE_BUFFER_SEC));
    const message = ((await res.clone().json()) as { error: { message: string } }).error.message;
    expect(message).toContain("(reset after 2h 31m 0s)");
    expect(message).toMatch(/^You\'ve hit your [^\n]*\blimit\b/);
    expect(message).toMatch(/\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/);
    expect(message).toMatch(/Resets at 2026-11-02T12:31:00\.000Z\.$/);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("rate_limit_error");
    expect(seen.length).toBe(0);
    expect((await rows())[0]).toMatchObject({ status: "rejected", httpStatus: 429 });
  });

  test("a pinned member over the reserve answers natively too", async () => {
    const t = await addApp(baseApp({ reservePercent: 70 }));
    usage.id1 = win(75, "2026-11-02T12:30:00.000Z");
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(1793622600 + RESET_SETTLE_BUFFER_SEC));
    expect(seen.length).toBe(0);
  });

  test("codex apps answer with usage_limit_reached and resets_at when over an explicit reserve", async () => {
    const t = await addApp(baseApp({ name: "cx", provider: "codex", style: "openai", target: { kind: "pool" }, reservePercent: 90 }));
    const full = (reset: string): PoolUsage => ({ status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "session", utilization: 100, resetsAt: reset }] });
    usage.a = full("2026-11-02T14:00:00.000Z");
    usage.b = full("2026-11-02T12:30:00.000Z");
    const res = await call("/cx/v1/responses", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: { type: "usage_limit_reached", message: "You've hit your 5-hour limit (AIS gateway: all pool members are at their limit; resets 19:31 ICT Mon 2 Nov, 12:31 GMT Mon 2 Nov). Resets at 2026-11-02T12:31:00.000Z.", resets_at: 1793622600 + RESET_SETTLE_BUFFER_SEC, resets_in_seconds: 9000 + RESET_SETTLE_BUFFER_SEC } });
    expect(res.headers.get("x-codex-primary-reset-at")).toBe(String(1793622600 + RESET_SETTLE_BUFFER_SEC));
  });

  test("upgraded Codex account with cached 100% usage at default reservePercent=100 is never refused from cache", async () => {
    const t = await addApp(baseApp({ name: "cx-up", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" }, reservePercent: 100 }));
    usage.id1 = { status: "rate-limited", maxUtilization: 100, capturedAt: new Date(NOW.getTime() - 30_000).toISOString(), windows: [{ label: "session", utilization: 100, resetsAt: "2026-11-02T12:30:00.000Z" }] };
    handler = () => new Response('{"id":"resp_ok"}', { status: 200, headers: { "content-type": "application/json" } });
    const res = await call("/cx-up/v1/responses", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("explicit reservePercent < 100 refreshes live before refusing and never refuses on a stale or failed refresh", async () => {
    const t = await addApp(baseApp({ name: "cx-res", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" }, reservePercent: 80 }));
    let refreshedTo: PoolUsage | "throw" = { status: "live", maxUtilization: 20, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 20 }] };
    let refreshes = 0;
    deps.refreshUsage = async (_p, id) => {
      refreshes++;
      if (refreshedTo === "throw") throw new Error("usage api down");
      usage[id] = refreshedTo;
    };
    handler = () => new Response('{"id":"resp_ok"}', { status: 200, headers: { "content-type": "application/json" } });

    // Cached 95% (30s old) -> live refresh shows 20% -> allowed!
    usage.id1 = { status: "live", maxUtilization: 95, capturedAt: new Date(NOW.getTime() - 30_000).toISOString(), windows: [{ label: "week", utilization: 95 }] };
    expect((await call("/cx-res/v1/responses", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(refreshes).toBe(1);
    expect(seen).toHaveLength(1);

    // Cached 95% (30s old) -> live refresh confirms 95% -> refused against explicit reservePercent=80!
    seen.length = 0;
    usage.id1 = { status: "live", maxUtilization: 95, capturedAt: new Date(NOW.getTime() - 30_000).toISOString(), windows: [{ label: "week", utilization: 95, resetsAt: "2026-11-02T12:30:00.000Z" }] };
    refreshedTo = { status: "live", maxUtilization: 95, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 95, resetsAt: "2026-11-02T12:30:00.000Z" }] };
    expect((await call("/cx-res/v1/responses", t, { method: "POST", body: "{}" })).status).toBe(429);
    expect(refreshes).toBe(2);
    expect(seen).toHaveLength(0);

    // Cached 95% (30s old) -> live refresh throws -> never refuses on stale/failed read, asks upstream!
    usage.id1 = { status: "live", maxUtilization: 95, capturedAt: new Date(NOW.getTime() - 30_000).toISOString(), windows: [{ label: "week", utilization: 95 }] };
    refreshedTo = "throw";
    expect((await call("/cx-res/v1/responses", t, { method: "POST", body: "{}" })).status).toBe(200);
    expect(refreshes).toBe(3);
    expect(seen).toHaveLength(1);
  });

  test("Codex uses the official per-member resets_at body to choose the earliest pool reset", async () => {
    const token = await addApp(baseApp({ name: "codex-reset-pool", provider: "codex", style: "openai", target: { kind: "pool" }, reservePercent: 100 }));
    usage.a = live(10);
    usage.b = live(20);
    handler = (_req, seenReq) => {
      const member = [...seenReq.headers.values()].find((value) => value.includes("tok-"))?.replace(/^Bearer /, "");
      const reset = member === "tok-a" ? 1_793_626_800 : 1_793_622_600;
      return new Response(JSON.stringify({ error: { type: "usage_limit_reached", message: "usage limit reached", resets_at: reset, resets_in_seconds: 9000 } }), { status: 429, headers: { "content-type": "application/json" } });
    };
    const res = await call("/codex-reset-pool/v1/responses", token, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(seen.map((request) => [...request.headers.values()].find((value) => value.includes("tok-"))?.replace(/^Bearer /, ""))).toEqual(["tok-a", "tok-b"]);
    expect(res.headers.get("x-codex-secondary-reset-at")).toBe(String(1793622600 + RESET_SETTLE_BUFFER_SEC));
    expect((await res.json() as { error: { resets_at: number } }).error.resets_at).toBe(1793622600 + RESET_SETTLE_BUFFER_SEC);
  });

  test("a provider without a native shape keeps the generic reason", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", target: { kind: "pool" }, reservePercent: 50 }));
    usage.a = live(90);
    usage.b = live(90);
    const res = await call("/k/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    const message = ((await res.json()) as { error: { message: string } }).error.message;
    expect(message).toContain("no pool member has headroom");
    expect(message).toMatch(/^You've hit your [^\n]*\blimit\b/);
    expect(message).toMatch(/\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/);
    expect(res.headers.get("retry-after")).toBe(String(300)); // no member reports a reset: the fallback
    expect(message.endsWith(`Resets at ${new Date(NOW.getTime() + 300_000).toISOString()}.`)).toBe(true);
  });

  test("a pinned kimi member at its reserve answers with the reset in the text", async () => {
    const t = await addApp(baseApp({ name: "kp", provider: "kimi", style: "openai", target: { kind: "pin", identity: "id1" }, reservePercent: 50 }));
    usage.id1 = { status: "live", maxUtilization: 90, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 90, resetsAt: "2026-11-02T14:00:00.000Z" }] };
    const res = await call("/kp/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(14400 + RESET_SETTLE_BUFFER_SEC));
    const message = ((await res.json()) as { error: { message: string } }).error.message;
    expect(message).toBe("You've hit your weekly limit (AIS gateway: identity is at its usage reserve; resets 21:01 ICT Mon 2 Nov, 14:01 GMT Mon 2 Nov). Resets at 2026-11-02T14:01:00.000Z.");
  });

  const realBody = '{"type":"error","error":{"type":"rate_limit_error","message":"Number 3 SYNTHETIC_FIXTURE"},"request_id":"req_SYNTHETIC_FIXTURE"}';
  const realHeaders = {
    "content-type": "application/json",
    "retry-after": "1234",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": "1793622600",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-5h-utilization": "1.0",
  };

  test("a real upstream 429 passes through byte for byte for a pinned app", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response(realBody, { status: 429, headers: realHeaders });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(seen.length).toBe(1);
    expect(await res.text()).toBe(realBody);
    for (const [k, v] of Object.entries(realHeaders)) expect(res.headers.get(k)).toBe(v);
  });

  // Changed: a pool used to pass the last member's 429 through. It now answers natively with the pool's earliest reset.
  test("a pool whose members all answer a real 429 gives the native answer, not the last member's", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = () => new Response(realBody, { status: 429, headers: realHeaders });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(seen.length).toBe(2); // both members tried
    expect(await res.text()).not.toContain("SYNTHETIC_FIXTURE");
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    expect(res.headers.get("anthropic-ratelimit-unified-reset")).toBe(String(1793622600 + RESET_SETTLE_BUFFER_SEC));
  });

  test("a pool of a provider with no native shape answers an upstream 429 with the reset in the text", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    handler = () => new Response(realBody, { status: 429, headers: realHeaders });
    const res = await call("/k/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(seen).toHaveLength(2);
    expect(await res.text()).toBe(realBody);
    for (const [k, v] of Object.entries(realHeaders)) expect(res.headers.get(k)).toBe(v);
  });
  test("a pool at true capacity answers with the reset of the full weekly window, not a short hold", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", style: "openai", target: { kind: "pool" } }));
    usage.a = { status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "session (5h)", utilization: 51, resetsAt: "2026-11-02T15:00:00.000Z" }, { label: "week", utilization: 100, resetsAt: "2026-11-05T09:00:00.000Z" }] };
    usage.b = { status: "unavailable", noPlan: true, capturedAt: NOW.toISOString() };
    const raw = '{"error":{"message":"quota used up","type":"rate_limit_error"}}';
    handler = () => new Response(raw, { status: 429, headers: { "content-type": "application/json" } });
    const res = await call("/k/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    const message = ((await res.json()) as { error: { message: string } }).error.message;
    expect(message).toContain("You've hit your weekly limit");
    expect(message).toContain("Resets at 2026-11-05T09:01:00.000Z.");
    expect(res.headers.get("retry-after")).toBe(String((Date.parse("2026-11-05T09:00:00.000Z") - NOW.getTime()) / 1000 + RESET_SETTLE_BUFFER_SEC));
    expect(seen).toHaveLength(2);
  });
  test("a pool with another member free keeps the served member's short hold, not another member's full window", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", style: "openai", target: { kind: "pool" } }));
    usage.a = { status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 100, resetsAt: "2026-11-05T09:00:00.000Z" }] };
    usage.b = live(10);
    handler = (_req, s) => (s.headers.get("authorization") === "Bearer tok-a" ? new Response('{"error":{"message":"slow down","type":"rate_limit_error"}}', { status: 429 }) : new Response('{"error":{"message":"busy","type":"rate_limit_error"}}', { status: 429 }));
    const res = await call("/k/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
  });

  test("a stale full figure does not turn a burst 429 into a multi-day reset", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", style: "openai", target: { kind: "pool" } }));
    usage.a = { status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), stale: true, windows: [{ label: "week", utilization: 100, resetsAt: "2026-11-05T09:00:00.000Z" }] };
    usage.b = undefined;
    handler = () => new Response('{"error":{"message":"burst","type":"rate_limit_error"}}', { status: 429 });
    const res = await call("/k/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
  });

  test("a cold-cache member in a real burst answers short (at most 60 s)", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    usage.a = { status: "rate-limited", maxUtilization: 100, capturedAt: NOW.toISOString(), windows: [{ label: "seven-day", utilization: 100, resetsAt: "2026-11-05T09:00:00.000Z" }] };
    usage.b = undefined; // cold cache: no figure yet, not a no-plan signal
    handler = () => new Response("{}", { status: 429 });
    await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    const res = await call("/pool/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeLessThanOrEqual(60);
  });

  test("an upstream 429 whose text already ends in a reset time passes through byte for byte", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", style: "openai", target: { kind: "pin", identity: "id1" } }));
    usage.id1 = live(10);
    const own = '{"error":{"message":"You\'ve hit your usage limit (resets 19:30 ICT Mon 2 Nov, 12:30 GMT Mon 2 Nov). Resets at 2026-11-02T12:30:00.000Z.","type":"rate_limit_error"}}';
    handler = () => new Response(own, { status: 429, headers: { "content-type": "application/json" } });
    const res = await call("/k/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(own);
  });

  test("a pinned member's upstream 429 without a reset in its text gets one from the usage reading", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", style: "openai", target: { kind: "pin", identity: "id1" } }));
    usage.id1 = { status: "live", maxUtilization: 10, capturedAt: NOW.toISOString(), windows: [{ label: "week", utilization: 10, resetsAt: "2026-11-02T14:00:00.000Z" }] };
    const raw = '{"error":{"message":"quota used up","type":"rate_limit_error"}}';
    handler = () => new Response(raw, { status: 429, headers: { "content-type": "application/json" } });
    const res = await call("/k/v1/chat/completions", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(14400 + RESET_SETTLE_BUFFER_SEC));
    const message = ((await res.json()) as { error: { message: string } }).error.message;
    expect(message).toBe("You've hit your weekly limit (AIS gateway: provider usage limit reached; resets 21:01 ICT Mon 2 Nov, 14:01 GMT Mon 2 Nov). Resets at 2026-11-02T14:01:00.000Z.");
  });
  test("a non-429 upstream error of a provider with no native shape passes through byte for byte", async () => {
    const t = await addApp(baseApp({ name: "k", provider: "kimi", target: { kind: "pool" } }));
    usage.a = live(10);
    usage.b = live(20);
    const bad = '{"error":{"message":"bad request SYNTHETIC_FIXTURE","type":"invalid_request_error"}}';
    handler = () => new Response(bad, { status: 400, headers: { "content-type": "application/json", "x-upstream": "1" } });
    const res = await call("/k/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-upstream")).toBe("1");
    expect(await res.text()).toBe(bad);
  });
});

describe("upstream errors in the request log", () => {
  const requestLog = (): Record<string, unknown> => logs.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } }).filter((l) => l.event === "request").at(-1) ?? {};

  test("a refused request logs the provider's error type and message, and the body still passes byte for byte", async () => {
    const t = await addApp(baseApp({}));
    const body = '{"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.1.image: Could not process image SYNTHETIC_FIXTURE"},"request_id":"req_SYNTHETIC_FIXTURE"}';
    handler = () => new Response(body, { status: 400, headers: { "content-type": "application/json" } });
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(body);
    expect(requestLog()).toMatchObject({ app: "pin", provider: "claude", status: "upstream_error", http: 400, upstream: { type: "invalid_request_error", message: "messages.3.content.1.image: Could not process image SYNTHETIC_FIXTURE" } });
  });

  test("every provider's error shape is summarised, with credentials removed and the message cut", async () => {
    const cases: Array<[Partial<GatewayApp>, string, number, string, Record<string, string>]> = [
      [{ name: "cx", provider: "codex", style: "openai" }, "/cx/backend-api/codex/responses", 400, '{"detail":"Stream must be set to true"}', { message: "Stream must be set to true" }],
      [{ name: "oc", provider: "opencode", style: "openai" }, "/oc/chat/completions", 401, '{"type":"error","error":{"type":"AuthError","message":"Invalid API key sk-SYNTHETIC_FIXTURE_0123456789abcdef"}}', { type: "AuthError", message: "Invalid API key [redacted]" }],
      [{ name: "gk", provider: "grok", style: "openai" }, "/gk/chat/completions", 404, "<html><body>Not Found</body></html>", { message: "Not Found" }],
      [{ name: "za", provider: "zai", style: "openai" }, "/za/chat/completions", 500, JSON.stringify({ error: { code: "1234", message: "word ".repeat(200) } }), { code: "1234", message: `${"word ".repeat(200).slice(0, 299)}…` }],
    ];
    for (const [over, path, status, body, want] of cases) {
      const t = await addApp(baseApp(over));
      handler = () => new Response(body, { status });
      const res = await call(path, t, { method: "POST", body: "{}" });
      expect(res.status).toBe(status);
      expect(requestLog()).toMatchObject({ provider: over.provider, status: "upstream_error", http: status });
      expect(requestLog().upstream).toEqual(want);
    }
  });

  test("an error with no body, and a success, log no error summary", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response(null, { status: 503 });
    await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(requestLog()).toMatchObject({ status: "upstream_error", http: 503 });
    expect(requestLog().upstream).toBeUndefined();
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(requestLog().upstream).toBeUndefined();
  });

  test("a failed pool model list logs the provider's error", async () => {
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    handler = () => new Response('{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}', { status: 401, headers: { "content-type": "application/json" } });
    const res = await call("/pool/v1/models", t, { method: "GET" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { type: "authentication_error" } });
    expect(requestLog()).toMatchObject({ status: "upstream_error", http: 401, upstream: { type: "authentication_error", message: "OAuth token has expired" } });
  });

  test("an upstream call that fails outright logs the failure's name, never its message", async () => {
    const t = await addApp(baseApp({}));
    deps.fetch = (async () => {
      throw Object.assign(new Error("connect to 192.0.2.1 SYNTHETIC_FIXTURE failed"), { code: "ECONNREFUSED" });
    }) as unknown as typeof fetch;
    const res = await call("/pin/v1/messages", t, { method: "POST", body: "{}" });
    expect(res.status).toBe(502);
    expect(requestLog()).toMatchObject({ status: "upstream_error", http: 502, reason: "ECONNREFUSED" });
    expect(logs.join("\n")).not.toContain("192.0.2.1");
  });
});

describe("pool usage signals before streamed content", () => {
  test("Anthropic and Codex Responses quota errors switch before emitting any member error", async () => {
    const cases = [
      ["claude", "anthropic", "/v1/messages", 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"weekly usage limit reached"}}\n\n'],
      ["codex", "openai", "/v1/responses", ': ping\n\nevent: response.created\ndata: {"type":"response.created"}\n\nevent: response.in_progress\ndata: {"type":"response.in_progress"}\n\nevent: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"usage_limit_reached","message":"usage limit reached"}}}\n\n'],
    ] as const;
    for (const [provider, style, path, quotaEvent] of cases) {
      const token = await addApp(baseApp({ name: `stream-${provider}`, provider, style, target: { kind: "pool" } }));
      seen.length = 0;
      handler = (_req, seenReq) => {
        const isFirst = [...seenReq.headers.values()].some((value) => value.includes("tok-a"));
        return new Response(isFirst ? quotaEvent : "event: message_start\ndata: {\"type\":\"message_start\",\"text\":\"served\"}\n\n", { headers: { "content-type": "text/event-stream" } });
      };
      const res = await call(`/stream-${provider}${path}`, token, { method: "POST", body: JSON.stringify({ stream: true }) });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(2);
      expect(text).toContain("served");
      expect(text).not.toContain("usage limit reached");
      expect(text).not.toContain("weekly limit");
    }
  });
});

describe("errors inside a 200 stream", () => {
  const events = (name: string): Array<Record<string, unknown>> => logs.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } }).filter((l) => l.event === name);
  let counted: Array<{ app: string; provider: string; event: string; errorType?: string | undefined }>;
  let requested: Array<{ status: string; httpStatus: number }>;
  beforeEach(() => {
    counted = [];
    requested = [];
    deps.metrics = { ...noopMetrics, request: (e) => void requested.push({ status: e.status, httpStatus: e.httpStatus }), streamError: (e) => void counted.push(e) };
  });

  const cases: Array<[string, Partial<GatewayApp>, string, string, Record<string, unknown>]> = [
    ["responses error", { provider: "codex", style: "responses" as never }, "/s/v1/responses", 'event: error\ndata: {"type":"error","code":"server_error","message":"The model failed"}\n\n', { type: "error", code: "server_error", message: "The model failed" }],
    ["responses response.failed", { provider: "codex", style: "responses" as never }, "/s/v1/responses", 'data: {"type":"response.created","response":{"model":"gpt-6.2-sol"}}\n\ndata: {"type":"response.failed","response":{"id":"resp_1","error":{"code":"rate_limit_exceeded","message":"Slow down"}}}\n\n', { type: "response.failed", code: "rate_limit_exceeded", message: "Slow down", requestId: "resp_1" }],
    ["responses error without message", { provider: "codex", style: "responses" as never }, "/s/v1/responses", 'data: {"type":"error"}\n\n', { type: "error" }],
    ["chat completions error chunk", { provider: "kimi", style: "openai" }, "/s/v1/chat/completions", 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"error":{"message":"upstream timeout","type":"server_error","code":"timeout"}}\n\n', { type: "error", errorType: "server_error", code: "timeout", message: "upstream timeout" }],
    ["anthropic event: error", { provider: "claude", style: "anthropic" }, "/s/v1/messages", 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_9"}\n\n', { type: "error", errorType: "overloaded_error", message: "Overloaded", requestId: "req_9" }],
  ];

  for (const [name, over, path, sse, want] of cases) {
    test(`${name}: bytes unchanged, one log line, a metric, status stream_error`, async () => {
      const t = await addApp(baseApp({ name: "s", ...over }));
      handler = () => new Response(sse, { headers: { "content-type": "text/event-stream", "x-request-id": "up-123" } });
      const res = await call(path, t, { method: "POST", body: JSON.stringify({ model: "m1", stream: true, messages: [{ role: "user", content: "PROMPT_SECRET_TEXT" }] }) });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(sse);
      const lines = events("stream_error");
      expect(lines.length).toBe(1);
      expect(lines[0]).toMatchObject({ app: "s", upstream: over.provider, http: 200, requestId: "up-123", ...want });
      expect(JSON.stringify(logs)).not.toContain("PROMPT_SECRET_TEXT");
      expect(counted.length).toBe(1);
      expect(counted[0]).toMatchObject({ app: "s", provider: over.provider, event: want.type });
      expect(requested).toEqual([{ status: "stream_error", httpStatus: 200 }]);
      expect((await rows())[0]).toMatchObject({ status: "stream_error", httpStatus: 200 });
      expect(events("request")[0]).toMatchObject({ status: "stream_error", http: 200 });
    });
  }

  test("a healthy stream stays ok and logs no stream error", async () => {
    const t = await addApp(baseApp({ name: "s" }));
    handler = () => new Response('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":1,"output_tokens":1}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { "content-type": "text/event-stream" } });
    await call("/s/v1/messages", t, { method: "POST", body: "{}" });
    expect(events("stream_error").length).toBe(0);
    expect(counted.length).toBe(0);
    expect(requested).toEqual([{ status: "ok", httpStatus: 200 }]);
  });

  test("an HTTP error body is an upstream_error, not a stream error", async () => {
    const t = await addApp(baseApp({ name: "s" }));
    handler = () => new Response('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}', { status: 400, headers: { "content-type": "application/json" } });
    await call("/s/v1/messages", t, { method: "POST", body: "{}" });
    expect(events("stream_error").length).toBe(0);
    expect(requested).toEqual([{ status: "upstream_error", httpStatus: 400 }]);
  });
});

/** A recovery double whose pool rule follows `enabled`, like a provider with one pool that holds every member. */
function recovery(parts: { enabled: () => Promise<boolean>; recover: AutoResetRecovery["recover"] }): AutoResetRecovery {
  const out: AutoResetRecovery = { ...parts, enabledFor: () => out.enabled() };
  return out;
}

describe("automatic Codex pool reset proxy", () => {
  const first429 = ' { "error" : { "type" : "usage_limit_reached", "message": "Weekly limit é" } }\n';
  const body = JSON.stringify({ model: "example", stream: true, input: "fixture" });
  const accepted = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n';

  const addCodex = (over: Partial<GatewayApp> = {}) => addApp(baseApp({
    name: "auto", provider: "codex", style: "openai", target: { kind: "pool" }, ...over,
  }));

  function refusal(text = first429, retry = "89") {
    return new Response(text, { status: 429, headers: { "retry-after": retry, "x-codex-secondary-reset-at": "1793622600" } });
  }

  function fullWeek(percent = 100): PoolUsage {
    return { ...live(percent), windows: [{ label: "week", utilization: percent, resetsAt: "2026-11-06T10:00:00.000Z" }] };
  }

  async function start(recover: NonNullable<GatewayDeps["autoReset"]>["recover"], enabled = true) {
    const token = await addCodex();
    deps.autoReset = recovery({ enabled: async () => enabled, recover });
    const gateway = createGatewayApp(deps);
    return async (init: RequestInit = {}, path = "/auto/v1/responses") => gateway.request(`http://gw.test${path}`, {
      method: "POST", body, ...init, headers: { authorization: `Bearer ${token}`, "user-agent": "codex_cli_rs/0.167.0", ...(init.headers as Record<string, string>) },
    });
  }

  test("off skips automatic recovery and still tries upstream directly instead of refusing from cached 100%", async () => {
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return undefined; }, false);
    usage.a = fullWeek();
    usage.b = fullWeek();
    handler = () => refusal();
    const cached = await request();
    expect(cached.headers.get("x-ais-gateway-upstream")).toBeNull();
    await cached.arrayBuffer();
    expect(seen).toHaveLength(2);
    seen.length = 0;
    usage.a = live(10);
    usage.b = live(20);
    const provider = await request();
    expect(provider.headers.get("x-ais-gateway-upstream")).toBeNull();
    await provider.arrayBuffer();
    expect(seen).toHaveLength(2);
    expect(recoveries).toBe(0);
  });

  // Selection trusts a cached reading until the usage source replaces it (it serves the old figure while it refreshes).
  // The renewal pre-check must trust the same figure, or a pool that the cache calls full is refused with no renewal.
  const aged = (reading: PoolUsage, ageMs: number): PoolUsage => ({ ...reading, capturedAt: new Date(NOW.getTime() - ageMs).toISOString() });

  test.each([60_000, 600_000])("renews a pool that a %i ms old cached reading calls full, then replays the request", async (ageMs) => {
    let recoveries = 0;
    const request = await start(async (input) => {
      recoveries++;
      expect(seen).toHaveLength(1);
      expect(input.members).toEqual(["a", "b"]);
      return "b";
    });
    usage.a = aged(fullWeek(), ageMs);
    usage.b = aged(fullWeek(), ageMs);
    handler = () => seen.length < 2 ? refusal() : new Response(accepted, { headers: { "content-type": "text/event-stream" } });
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(accepted);
    expect(recoveries).toBe(1);
    expect(seen).toHaveLength(2);
    expect(new TextDecoder().decode(seen[1].body)).toBe(body);
  });

  test("off asks upstream directly for a cached reading of any age without triggering recovery", async () => {
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return "b"; }, false);
    usage.a = aged(fullWeek(), 600_000);
    usage.b = aged(fullWeek(), 600_000);
    handler = () => refusal();
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("x-ais-gateway-upstream")).toBeNull();
    await response.arrayBuffer();
    expect(seen).toHaveLength(2);
    expect(recoveries).toBe(0);
  });

  test("on passes a provider 429 through unchanged when recovery finds nothing to renew", async () => {
    const request = await start(async () => undefined);
    usage.a = aged(fullWeek(), 600_000);
    usage.b = aged(fullWeek(), 600_000);
    handler = () => refusal();
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("89");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(enc.encode(first429));
    expect(seen).toHaveLength(1);
  });

  describe("in-flight deduplication and no cross-request backoff after full-pool recovery", () => {
    const setup = async (recover: NonNullable<GatewayDeps["autoReset"]>["recover"]) => {
      const request = await start(recover);
      usage.a = aged(fullWeek(), 600_000);
      usage.b = aged(fullWeek(), 600_000);
      handler = () => refusal();
      return request;
    };

    test("a subsequent request after a failed recovery asks upstream directly instead of holding across requests", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return undefined; });
      const probe = await request();
      expect(probe.status).toBe(429);
      await probe.arrayBuffer();
      expect(seen).toHaveLength(1);
      expect(recoveries).toBe(1);
      // Account upgraded/reset out of band: next request immediately succeeds without waiting 5 minutes.
      handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      const next = await request();
      expect(next.status).toBe(200);
      expect(await next.text()).toBe(accepted);
      expect(seen).toHaveLength(2);
      expect(recoveries).toBe(1);
    });

    test("a probe timeout, 5xx, 400, or client abort leaves no cross-request wait behind", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return undefined; });
      handler = () => new Response("{}", { status: 503 });
      await (await request()).arrayBuffer();
      expect(seen).toHaveLength(1);
      handler = () => new Response("{}", { status: 400 });
      const bad = await request();
      expect(bad.status).toBe(400);
      await bad.arrayBuffer();
      expect(seen).toHaveLength(2);
      handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      expect((await request()).status).toBe(200);
      expect(seen).toHaveLength(3);
      expect(recoveries).toBe(0);
    });

    test("a probe timeout does not leave a flight or wait stuck for subsequent requests", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return undefined; });
      const original = globalThis.setTimeout;
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(((...[fn, delay, ...args]: Parameters<typeof original>) =>
        original(fn, delay === 5_000 ? 20 : delay, ...args)) as typeof setTimeout);
      try {
        const realFetch = deps.fetch;
        deps.fetch = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
          seen.push({} as Seen);
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        })) as unknown as typeof fetch;
        const first = await request();
        expect(first.status).toBeGreaterThanOrEqual(429);
        await first.arrayBuffer();
        expect(seen).toHaveLength(1);
        expect(recoveries).toBe(0);
        deps.fetch = realFetch;
        handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
        const next = await request();
        expect(next.status).toBe(200);
        expect(seen).toHaveLength(2);
      } finally {
        timer.mockRestore();
      }
    });

    test("a client that leaves during recovery leaves no cross-request wait behind", async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const controller = new AbortController();
      const request = await setup(async () => { started.resolve(); await release.promise; return undefined; });
      const pending = request({ signal: controller.signal }).catch(() => undefined);
      await started.promise;
      controller.abort();
      release.resolve();
      await pending;
      await Bun.sleep(20);
      handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      const next = await request();
      expect(next.status).toBe(200);
      expect(seen).toHaveLength(2);
    });

    test("a restored pool leaves no wait", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return "b"; });
      handler = () => seen.length === 1 ? refusal() : new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      expect((await request()).status).toBe(200);
      expect(recoveries).toBe(1);
      handler = () => refusal();
      await (await request()).arrayBuffer();
      expect(seen.length).toBeGreaterThanOrEqual(3);
      expect(recoveries).toBe(2);
    });

    test("requests that arrive during a running recovery make one probe and one recovery", async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; started.resolve(); await release.promise; return undefined; });
      const followers = watchFollowers();
      try {
        const first = request();
        await started.promise;
        const others = [request(), request(), request()];
        await followers.until(3);
        // The followers wait for the running recovery and ask no provider meanwhile.
        expect(seen).toHaveLength(1);
        release.resolve();
        await (await first).arrayBuffer();
        // The recovery failed: each follower gets the pool's own full-pool answer, with no probe of its own.
        for (const other of await Promise.all(others)) {
          expect(other.status).toBe(429);
          await other.arrayBuffer();
        }
        expect(seen).toHaveLength(1);
        expect(recoveries).toBe(1);
      } finally {
        followers.restore();
        release.resolve();
      }
    });

    test("a leader client that leaves while the renewal spends does not end it for the followers", async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const controller = new AbortController();
      let recoveries = 0;
      let engineSignal: AbortSignal | undefined;
      const request = await setup(async (input) => {
        recoveries++;
        engineSignal = input.signal;
        // The spend is sent: from here the client leaving must not stop the renewal.
        input.onSpendStarted?.();
        started.resolve();
        // The renewal runs on after the client has left, then the pool has room.
        await release.promise;
        usage.b = live(10);
        return "b";
      });
      handler = () => seen.length === 1 ? refusal() : new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      const followers = watchFollowers();
      try {
        const leader = request({ signal: controller.signal }).catch(() => undefined);
        await started.promise;
        const follower = request();
        await followers.until(1);
        controller.abort();
        // The client has left, but the renewal signal stays open and the follower still waits.
        expect(engineSignal?.aborted).toBe(false);
        expect(seen).toHaveLength(1);
        release.resolve();
        await leader;
        const answer = await follower;
        expect(answer.status).toBe(200);
        expect(await answer.text()).toBe(accepted);
        // No wait stands: a later request is served at once, with no second renewal.
        const later = await request();
        expect(later.status).toBe(200);
        await later.arrayBuffer();
        expect(recoveries).toBe(1);
        expect(seen).toHaveLength(3);
      } finally {
        followers.restore();
        release.resolve();
      }
    });

    // The renewal restored the pool, but the replay gives the leader no answer. The pool has room, so no wait may start (row 21.414).
    describe("a restored pool whose replay gives no answer starts no wait", () => {
      const replays: Array<[string, (clock: { skew: number }) => Response]> = [
        ["the deadline passed", (clock) => { clock.skew = 60_000; return new Response(accepted, { headers: { "content-type": "text/event-stream" } }); }],
        ["the replay is not ok", () => new Response("{}", { status: 500 })],
        ["the replay stream starts with an error event", () => new Response('event: error\ndata: {"type":"error","code":"server_error","message":"The model failed"}\n\n', { headers: { "content-type": "text/event-stream" } })],
      ];

      test.each(replays)("%s: followers are served, the leader gets the provider 429 and a later request probes again", async (_name, replay) => {
        const clock = { skew: 0 };
        const real = performance.now.bind(performance);
        const timer = spyOn(performance, "now").mockImplementation(() => real() + clock.skew);
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let recoveries = 0;
        const request = await setup(async () => {
          recoveries++;
          started.resolve();
          await release.promise;
          usage.b = live(10);
          return "b";
        });
        handler = () => {
          if (seen.length === 1) return refusal();
          if (seen.length === 2) return replay(clock);
          clock.skew = 0;
          return new Response(accepted, { headers: { "content-type": "text/event-stream" } });
        };
        const followers = watchFollowers();
        try {
          const leader = request();
          await started.promise;
          const others = [request(), request()];
          await followers.until(2);
          release.resolve();
          const answer = await leader;
          clock.skew = 0;
          expect(answer.status).toBe(429);
          expect(new Uint8Array(await answer.arrayBuffer())).toEqual(enc.encode(first429));
          for (const other of await Promise.all(others)) {
            expect(other.status).toBe(200);
            expect(await other.text()).toBe(accepted);
          }
          // No wait stands: the pool is full again on the same reset times, and the next request probes at once.
          usage.a = aged(fullWeek(), 600_000);
          usage.b = aged(fullWeek(), 600_000);
          handler = () => refusal();
          await (await request()).arrayBuffer();
          expect(recoveries).toBe(2);
        } finally {
          timer.mockRestore();
          followers.restore();
          release.resolve();
        }
      });
    });

    // The next request probes again only when no wait stands. Each case below runs one leader, then one more request.
    const secondRequestProbes = async (request: (init?: RequestInit) => Promise<Response>, probesBefore: number): Promise<boolean> => {
      handler = () => refusal();
      await (await request()).arrayBuffer();
      return seen.length > probesBefore;
    };

    test("a drain right after the restore keeps the restored member and starts no wait", async () => {
      const drain = new AbortController();
      deps.drainSignal = drain.signal;
      let recoveries = 0;
      const request = await setup(async () => {
        recoveries++;
        // The drain starts in the same step as the restore: the recovery signal stops before the engine reads the member.
        drain.abort();
        return "b";
      });
      await (await request()).arrayBuffer();
      deps.drainSignal = undefined;
      expect(recoveries).toBe(1);
      const probesBefore = seen.length;
      expect(await secondRequestProbes(request, probesBefore)).toBe(true);
      expect(recoveries).toBe(2);
    });

    describe("a replay that is a quota refusal returns 429 without creating a cross-request hold", () => {
      const refusals: Array<[string, () => Response]> = [
        ["a 429", () => refusal()],
        ["a usage-limit error event", () => new Response('event: error\ndata: {"type":"error","error":{"type":"usage_limit_reached","message":"Weekly limit"}}\n\n', { headers: { "content-type": "text/event-stream" } })],
      ];

      test.each(refusals)("%s: a later request asks upstream directly once recovered", async (_name, replay) => {
        let recoveries = 0;
        const request = await setup(async () => { recoveries++; return "b"; });
        handler = () => seen.length === 1 ? refusal() : replay();
        const leader = await request();
        expect(leader.status).toBe(429);
        await leader.arrayBuffer();
        expect(recoveries).toBe(1);
        expect(seen).toHaveLength(2);
        // Once upstream stops refusing, the next request succeeds immediately without waiting.
        handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
        const next = await request();
        expect(next.status).toBe(200);
        expect(seen).toHaveLength(3);
      });
    });

    test("a proven Codex 429 on the replay does not block subsequent requests once the account recovers", async () => {
      let clock = NOW.getTime();
      deps.now = () => new Date(clock);
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return "b"; });
      const resetsAt = Math.floor(NOW.getTime() / 1000) + 2 * 3600;
      const replay = () => new Response(`{"error":{"type":"usage_limit_reached","message":"Weekly limit","resets_at":${resetsAt}}}`, { status: 429, headers: { "retry-after": "30" } });
      handler = () => seen.length === 1 ? refusal(first429, "7200") : replay();
      await (await request()).arrayBuffer();
      expect(recoveries).toBe(1);
      expect(seen).toHaveLength(2);
      // Account upgraded/reset before the old resets_at: next request succeeds immediately.
      usage.a = live(10);
      usage.b = live(10);
      handler = () => new Response(accepted, { headers: { "content-type": "text/event-stream" } });
      const later = await request();
      expect(later.status).toBe(200);
      expect(await later.text()).toBe(accepted);
      expect(seen).toHaveLength(3);
      expect(recoveries).toBe(1);
    });

    // A short rate limit says nothing about the quota: the pool was just restored, so no 5 min wait may start.
    test("a short rate-limit 429 on the replay keeps the restored member and starts no wait", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return "b"; });
      const rateLimit = () => new Response('{"error":{"type":"rate_limit_exceeded","message":"Too many requests"}}', { status: 429, headers: { "retry-after": "1" } });
      handler = () => seen.length === 1 ? refusal() : rateLimit();
      const leader = await request();
      await leader.arrayBuffer();
      expect(recoveries).toBe(1);
      expect(seen).toHaveLength(2);
      expect(await secondRequestProbes(request, seen.length)).toBe(true);
      expect(recoveries).toBe(2);
    });

    test("a replay body that is not whole keeps the restored member and starts no wait", async () => {
      let recoveries = 0;
      const request = await setup(async () => { recoveries++; return "b"; });
      // A non-stream answer past the replay limit cannot be held back: the leader gets the 429, and no wait starts.
      handler = () => seen.length === 1 ? refusal() : new Response(new Uint8Array(REPLAY_LIMIT_BYTES + 1), { headers: { "content-type": "application/json" } });
      const leader = await request();
      expect(leader.status).toBe(429);
      expect(new Uint8Array(await leader.arrayBuffer())).toEqual(enc.encode(first429));
      expect(recoveries).toBe(1);
      expect(await secondRequestProbes(request, seen.length)).toBe(true);
      expect(recoveries).toBe(2);
    });

    describe("an error after the replay starts keeps the restored member and starts no wait", () => {
      test("the credential read fails", async () => {
        let restored = false;
        const get = deps.creds.get.bind(deps.creds);
        deps.creds = { ...deps.creds, get: async (p: GatewayApp["provider"], id: string) => { if (restored && id === "b") throw new Error("credential store unavailable"); return get(p, id); } } as GatewayDeps["creds"];
        let recoveries = 0;
        const request = await setup(async () => { recoveries++; restored = true; return "b"; });
        const leader = await request();
        expect(leader.status).toBe(429);
        expect(new Uint8Array(await leader.arrayBuffer())).toEqual(enc.encode(first429));
        expect(recoveries).toBe(1);
        restored = false;
        expect(await secondRequestProbes(request, seen.length)).toBe(true);
        expect(recoveries).toBe(2);
      });

      test("the send fails", async () => {
        let recoveries = 0;
        const request = await setup(async () => { recoveries++; return "b"; });
        const send = deps.fetch;
        let calls = 0;
        deps.fetch = ((input: string | URL | Request, init?: RequestInit) => {
          if (++calls === 2) return Promise.reject(new Error("connection reset"));
          return send(input, init);
        }) as typeof fetch;
        const leader = await request();
        expect(leader.status).toBe(429);
        expect(new Uint8Array(await leader.arrayBuffer())).toEqual(enc.encode(first429));
        expect(recoveries).toBe(1);
        expect(await secondRequestProbes(request, seen.length)).toBe(true);
        expect(recoveries).toBe(2);
      });
    });
  });

  test("a pool that is off asks upstream directly without running another pool's recovery", async () => {
    let recoveries = 0;
    const token = await addCodex();
    deps.autoReset = {
      enabled: async () => true,
      enabledFor: async (members) => members.includes("elsewhere"),
      recover: async () => { recoveries++; return "b"; },
    };
    const gateway = createGatewayApp(deps);
    usage.a = aged(fullWeek(), 600_000);
    usage.b = aged(fullWeek(), 600_000);
    handler = () => refusal();
    const response = await gateway.request("http://gw.test/auto/v1/responses", { method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "codex_cli_rs/0.167.0" } });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-ais-gateway-upstream")).toBeNull();
    await response.arrayBuffer();
    expect(seen).toHaveLength(2);
    expect(recoveries).toBe(0);
  });

  test("failed recovery returns the first 429 bytes and headers", async () => {
    const request = await start(async (input) => {
      const { members, reservePercent, model, deadlineAt } = input;
      expect(input).toHaveProperty("provider429At", NOW.getTime());
      expect((deadlineAt ?? 0) - performance.now()).toBeGreaterThan(24_000);
      expect(members).toEqual(["a", "b"]);
      expect(reservePercent).toBe(100);
      expect(model).toBe("example");
      return "b";
    });
    let sent = 0;
    handler = () => {
      sent++;
      if (sent === 1) return refusal();
      if (sent === 2) return refusal('{"error":{"code":"usage_limit_reached"}}', "3");
      return new Response('event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"server_error"}}}\n\n', { headers: { "content-type": "text/event-stream" } });
    };
    const response = await request({ body: " \r\n\t" + body });
    expect(sent).toBe(3);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("89");
    expect(response.headers.get("x-codex-secondary-reset-at")).toBe("1793622600");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(enc.encode(first429));
  });

  const responsesMetadata =
    'event: response.created\ndata: {"type":"response.created"}\n\n' +
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"message","content":[]}}\n\n' +
    'event: response.content_part.added\ndata: {"type":"response.content_part.added","part":{"type":"output_text","text":""}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":""}\n\n';
  const chatMetadata = 'data: {"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null}]}\r\n\r\n';

  test.each([
    ["responses", responsesMetadata + 'event: response.failed\ndata: {"type":"response.failed"}\n\n'],
    ["responses", responsesMetadata + 'data: {"type":"response.incomplete"}\n\n'],
    ["responses", responsesMetadata + 'data: {"type":"response.cancelled"}\n\n'],
    ["responses", responsesMetadata + "data: [DONE]\n\n"],
    ["responses", responsesMetadata + accepted.trimEnd() + "\n"],
    ["responses", responsesMetadata + ":".repeat(64 * 1024) + "\n\n" + accepted],
    ["chat/completions", chatMetadata + 'data: {"error":{"message":"failed"}}\n\n'],
    ["chat/completions", chatMetadata + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'],
    ["chat/completions", chatMetadata + "data: [DONE]\n\n"],
    ["chat/completions", chatMetadata],
  ])("returns the exact first 429 when a %s replay fails before content (%#)", async (path, replay) => {
    const request = await start(async () => "b");
    handler = () => seen.length < 3 ? refusal() : new Response(replay, { headers: { "content-type": "text/event-stream" } });
    const response = await request({}, "/auto/v1/" + path);
    expect(seen).toHaveLength(3);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("89");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(enc.encode(first429));
  });

  test.each([
    ["responses", responsesMetadata, accepted.replace('"ok"', '"é"')],
    ["responses", responsesMetadata, 'data: {"type":"response.function_call_arguments.delta","delta":"{}"}\n\n'],
    ["responses", responsesMetadata, 'event: response.completed\ndata: {"response":{"status":"completed"}}\n\n'],
    ["chat/completions", chatMetadata, 'data: {"choices":[{"delta":{"content":"é"}}]}\r\n\r\n'],
    ["chat/completions", chatMetadata, 'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{}"}}]}}]}\n\n'],
    ["chat/completions", chatMetadata, 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'],
  ])("relays the exact %s replay after content or completion (%#)", async (path, metadata, content) => {
    const request = await start(async () => "b");
    const bytes = enc.encode(metadata + content);
    let at = 0;
    handler = () => seen.length < 3 ? refusal() : new Response(new ReadableStream<Uint8Array>({
      pull(stream) {
        if (at < bytes.length) stream.enqueue(bytes.subarray(at, ++at));
        else stream.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const response = await request({}, "/auto/v1/" + path);
    expect(seen).toHaveLength(3);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  test("failed recovery preserves another provider error in ordinary failover", async () => {
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return "a"; });
    handler = () => seen.length === 1 ? refusal() : new Response("ordinary error", { status: 503 });
    const response = await request();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("ordinary error");
    expect(recoveries).toBe(0);
  });

  test("replays once as the confirmed member and stops the drain listener after acceptance", async () => {
    const drain = new AbortController();
    deps.drainSignal = drain.signal;
    let replaySignal: AbortSignal | undefined;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const request = await start(async () => "b");
    const calls: RequestInit[] = [];
    deps.fetch = (async (_url: string, init: RequestInit) => {
      calls.push(init);
      if (calls.length < 3) return refusal();
      replaySignal = init.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        stream = controller;
        controller.enqueue(enc.encode(accepted));
      } }), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const response = await request();
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(new Headers(calls[2].headers).get("authorization")).toBe("Bearer tok-b");
    expect(calls.map((call) => new TextDecoder().decode(call.body as Uint8Array))).toEqual([body, body, body]);
    drain.abort();
    expect(replaySignal?.aborted).toBe(false);
    stream?.enqueue(enc.encode("data: [DONE]\n\n"));
    stream?.close();
    expect(await response.text()).toBe(accepted + "data: [DONE]\n\n");
  });

  test.each([
    [429, '{"error":{"type":"insufficient_quota"}}', "application/json"],
    [429, '{"error":{"type":"billing_hard_limit_reached"}}', "application/json"],
    [429, '{"error":{"type":"rate_limit_exceeded"}}', "application/json"],
    [402, '{"error":{"type":"usage_limit_reached"}}', "application/json"],
    [403, '{"error":{"type":"usage_limit_reached"}}', "application/json"],
    [200, 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"usage_limit_reached"}}}\n\n', "text/event-stream"],
  ])("does not claim for status %i with body %s", async (status, text, contentType) => {
    let checks = 0;
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return undefined; });
    deps.autoReset!.enabled = async () => { checks++; return true; };
    handler = () => new Response(text, { status, headers: { "content-type": contentType } });
    await (await request()).arrayBuffer();
    expect(checks).toBe(status === 429 ? 1 : 0);
    expect(recoveries).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
  });

  test("contacts one provider before running fresh recovery for a full cached pool", async () => {
    usage.a = fullWeek();
    usage.b = fullWeek();
    let members: string[] | undefined;
    deps.canonical = async (_provider, name) => name === "b" ? "canonical-b" : name;
    const request = await start(async (input) => {
      expect(seen).toHaveLength(1);
      members = input.members;
      return undefined;
    });
    handler = () => refusal('{"error":{"message":"You reached your subscription usage limit"}}');
    const response = await request();
    expect(response.headers.get("retry-after")).toBe("89");
    expect(await response.text()).toContain("subscription usage limit");
    expect(members).toEqual(["a", "canonical-b"]);
    expect(seen).toHaveLength(1);
  });

  test("fresh proof must include a configured logged-out member before spending", async () => {
    const token = await addCodex();
    const pool = "synthetic-pool";
    const policyStore = new MemoryAutoResetStore(() => deps.now().getTime());
    await policyStore.setEnabled("codex", pool, true);
    deps.creds.loggedOut = async (_provider, name) => name === "b";
    usage.a = live(10);
    let creditReads = 0;
    let spends = 0;
    const verified: string[] = [];
    deps.autoReset = createAutoResetRecovery({
      store: policyStore,
      pools: async () => [{ name: pool, members: ["a", "b"] }],
      freshUsage: async (name) => {
        verified.push(name);
        return name === "a" ? fullWeek() : undefined;
      },
      readCredits: async () => {
        creditReads++;
        return { availableCount: 1, creditExpiries: [{ id: "fixture-credit", endsAt: "2026-11-05T00:00:00.000Z" }] };
      },
      spend: async () => {
        spends++;
        return { result: "reset" };
      },
      now: () => deps.now().getTime(),
      log: () => {},
    });
    handler = () => refusal();
    const response = await call("/auto/v1/responses", token, { method: "POST", body });
    expect(response.status).toBe(429);
    expect(await response.text()).toBe(first429);
    expect(seen).toHaveLength(1);
    expect(verified).toEqual(["a", "b"]);
    expect(creditReads).toBe(0);
    expect(spends).toBe(0);
  });

  // One replica does not probe twice while its probe runs (see the backoff tests), so only a second replica joins the claim.
  test("a second replica joins the durable claim after each request gets a real 429", async () => {
    const token = await addCodex();
    const account = "a";
    const pool = "synthetic-pool";
    const credit = "RateLimitResetCredit_SYNTHETIC_FIXTURE_FOLLOW";
    const policyStore = new MemoryAutoResetStore(() => deps.now().getTime());
    const posted = Promise.withResolvers<void>();
    const unblockPost = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const receipts: Array<{ wall: number | undefined; deadline: number | undefined }> = [];
    const find = policyStore.findClaim.bind(policyStore);
    policyStore.findClaim = async (key) => {
      const claim = await find(key);
      if (claim?.status === "pending") joined.resolve();
      return claim;
    };
    await policyStore.setEnabled("codex", pool, true);
    deps.poolMembers = async () => [account];
    let restored = false;
    let attempts = 0;
    let posts = 0;
    let clock = NOW.getTime();
    deps.now = () => new Date(clock);
    const reading = () => ({ ...fullWeek(restored ? 10 : 100), capturedAt: deps.now().toISOString() });
    deps.usageFor = async () => reading();
    const makeReplica = () => {
      const recovery = createAutoResetRecovery({
        store: policyStore,
        pools: async () => [{ name: pool, members: [account] }],
        freshUsage: async () => reading(),
        readCredits: async () => ({ availableCount: 1, creditExpiries: [{ id: credit, endsAt: "2026-11-05T00:00:00.000Z" }] }),
        spend: async () => {
          posts++;
          posted.resolve();
          await unblockPost.promise;
          restored = true;
          return { result: "reset", creditId: credit };
        },
        now: () => deps.now().getTime(),
        log: () => {},
      });
      return createGatewayApp({ ...deps, autoReset: {
        enabled: recovery.enabled,
        enabledFor: recovery.enabledFor,
        recover: (input) => {
          receipts.push({ wall: input.provider429At, deadline: input.deadlineAt });
          return recovery.recover(input);
        },
      }, fetch: (async () => {
        attempts++;
        return restored ? Response.json({ accepted: true }) : refusal();
      }) as unknown as typeof fetch });
    };
    const firstReplica = makeReplica();
    const secondReplica = makeReplica();
    const infer = (gateway: ReturnType<typeof makeReplica>) => gateway.request("http://gw.test/auto/v1/responses", {
      method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "codex_cli_rs/0.167.0" },
    });
    const first = infer(firstReplica);
    try {
      await posted.promise;
      clock += 1_000;
      const second = infer(secondReplica);
      await joined.promise;
      expect(attempts).toBe(2);
      expect(receipts.map((entry) => entry.wall)).toEqual([NOW.getTime(), NOW.getTime() + 1_000]);
      expect(receipts[1].deadline ?? 0).toBeGreaterThan(receipts[0].deadline ?? Infinity);
      unblockPost.resolve();
      expect(await (await first).json()).toEqual({ accepted: true });
      expect(await (await second).json()).toEqual({ accepted: true });
      expect(posts).toBe(1);
      expect(attempts).toBe(4);
    } finally {
      unblockPost.resolve();
    }
  });

  test("never probes a reserve-only, short-window-only or stale cached refusal", async () => {
    const token = await addCodex({ reservePercent: 80 });
    deps.autoReset = recovery({
      enabled: async () => { throw new Error("unexpected eligibility read"); },
      recover: async () => { throw new Error("unexpected recovery"); },
    });
    const send = async () => call("/auto/v1/responses", token, { method: "POST", body });
    usage.a = fullWeek(90);
    usage.b = fullWeek();
    expect((await send()).status).toBe(429);
    usage.a = { ...fullWeek(), windows: [{ label: "session", utilization: 100, resetsAt: "2026-11-02T11:00:00.000Z" }] };
    expect((await send()).status).toBe(429);
    // A stale reading permits ordinary inference. The fresh full-pool probe stays inapplicable.
    usage.a = { ...fullWeek(), stale: true };
    expect((await send()).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  test("guards pins, side calls and unbuffered bodies", async () => {
    const token = await addCodex();
    const pin = await addCodex({ name: "auto-pin", target: { kind: "pin", identity: "a" } });
    let checks = 0;
    deps.autoReset = recovery({ enabled: async () => { checks++; return true; }, recover: async () => undefined });
    handler = () => refusal();
    const scripts = [
      call("/auto-pin/v1/responses", pin, { method: "POST", body }),
      call("/auto/v1/audio/transcriptions", token, { method: "POST", body }),
      call("/auto/v1/responses", token, { method: "POST", body, headers: { "content-length": String(33 * 1024 * 1024) } }),
    ];
    expect((await Promise.all(scripts)).map((res) => res.status)).toEqual([429, 429, 429]);
    expect(checks).toBe(0);
  });

  test.each(["client", "drain"] as const)("ends recovery on %s cancellation", async (kind) => {
    const controller = new AbortController();
    if (kind === "drain") deps.drainSignal = controller.signal;
    const began = Promise.withResolvers<void>();
    let stopped: AbortSignal | undefined;
    const request = await start(async ({ signal }) => {
      stopped = signal;
      began.resolve();
      return new Promise(() => {});
    });
    handler = () => refusal();
    const pending = request(kind === "client" ? { signal: controller.signal } : {});
    await began.promise;
    controller.abort();
    const response = await pending;
    expect(stopped?.aborted).toBe(true);
    expect(response.status).toBe(kind === "client" ? 499 : 429);
    await response.arrayBuffer();
  });

  const shortenHoldTimer = () => {
    const original = globalThis.setTimeout;
    return spyOn(globalThis, "setTimeout").mockImplementation(((...[fn, delay, ...args]: Parameters<typeof original>) =>
      original(fn, delay !== undefined && delay > 24_000 && delay <= 25_000 ? 40 : delay, ...args)
    ) as typeof setTimeout);
  };

  test("off still waits for a slow upstream 429 body", async () => {
    const bodyStarted = Promise.withResolvers<void>();
    const finishBody = Promise.withResolvers<void>();
    const request = await start(async () => { throw new Error("unexpected recovery"); }, false);
    let sent = 0;
    deps.fetch = (async () => {
      if (++sent > 1) return refusal();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(stream) {
          bodyStarted.resolve();
          await finishBody.promise;
          stream.enqueue(enc.encode(first429));
          stream.close();
        },
      }), { status: 429 });
    }) as unknown as typeof fetch;
    let answered = false;
    const timer = shortenHoldTimer();
    try {
      const pending = request().then((response) => {
        answered = true;
        return response;
      });
      await bodyStarted.promise;
      await Bun.sleep(80);
      expect(answered).toBe(false);
      expect(sent).toBe(1);
      finishBody.resolve();
      const response = await pending;
      expect(response.status).toBe(429);
      expect(response.headers.get("x-ais-gateway-upstream")).toBeNull();
      await response.arrayBuffer();
      expect(sent).toBe(2);
    } finally {
      finishBody.resolve();
      timer.mockRestore();
    }
  });

  test("captures both 429 clocks before inspecting the slow body", async () => {
    const policyRead = Promise.withResolvers<void>();
    const finishBody = Promise.withResolvers<void>();
    let receipt: { wall?: number; deadline?: number } | undefined;
    let wall = NOW.getTime();
    let beforeHeaders = 0;
    let afterHeaders = 0;
    deps.now = () => new Date(wall);
    const request = await start(async ({ provider429At, deadlineAt }) => {
      receipt = { wall: provider429At, deadline: deadlineAt };
      return undefined;
    });
    deps.autoReset!.enabled = async () => {
      afterHeaders = performance.now();
      policyRead.resolve();
      return true;
    };
    let sent = 0;
    deps.fetch = (async () => {
      if (++sent > 1) return refusal();
      beforeHeaders = performance.now();
      return new Response(new ReadableStream<Uint8Array>({
        async pull(stream) {
          await finishBody.promise;
          stream.enqueue(enc.encode(first429));
          stream.close();
        },
      }), { status: 429 });
    }) as unknown as typeof fetch;
    const pending = request();
    try {
      await policyRead.promise;
      wall += 1_000;
      await Bun.sleep(10);
      finishBody.resolve();
      const response = await pending;
      expect(response.status).toBe(429);
      expect(await response.text()).toBe(first429);
      expect(receipt?.wall).toBe(NOW.getTime());
      expect(receipt?.deadline ?? 0).toBeGreaterThanOrEqual(beforeHeaders + 25_000);
      expect(receipt?.deadline ?? Infinity).toBeLessThanOrEqual(afterHeaders + 25_000);
    } finally {
      finishBody.resolve();
    }
  });

  test("returns the original 429 when the rule lookup stalls", async () => {
    const rule = Promise.withResolvers<boolean>();
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return undefined; });
    deps.autoReset!.enabled = () => rule.promise;
    handler = () => refusal();
    const timer = shortenHoldTimer();
    try {
      const response = await Promise.race([request(), Bun.sleep(1000).then(() => undefined)]);
      expect(response?.status).toBe(429);
      expect(response?.headers.get("retry-after")).toBe("89");
      expect(response?.headers.get("x-codex-secondary-reset-at")).toBe("1793622600");
      expect(await response?.text()).toBe(first429);
      expect(seen).toHaveLength(1);
      expect(recoveries).toBe(0);
    } finally {
      rule.resolve(false);
      timer.mockRestore();
    }
  });

  test("returns the provider 429 headers before reading the body when the rules database fails", async () => {
    const token = await addCodex();
    const policyStore = new MemoryAutoResetStore(() => deps.now().getTime());
    let ruleReads = 0;
    policyStore.enabled = async () => { ruleReads++; throw new Error("fixture database failure"); };
    deps.autoReset = createAutoResetRecovery({
      store: policyStore,
      pools: async () => [{ name: "synthetic-pool", members: ["a", "b"] }],
      freshUsage: async () => { throw new Error("unexpected recovery"); },
      readCredits: async () => { throw new Error("unexpected credit read"); },
      spend: async () => { throw new Error("unexpected spend"); },
      now: () => deps.now().getTime(),
      log: () => {},
    });
    let recoveries = 0;
    const recover = deps.autoReset.recover;
    deps.autoReset.recover = (input) => { recoveries++; return recover(input); };
    const finishBody = Promise.withResolvers<void>();
    let sent = 0;
    deps.fetch = (async () => {
      sent++;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(stream) {
          await finishBody.promise;
          stream.enqueue(enc.encode(first429));
          stream.close();
        },
      }), { status: 429, statusText: "Fixture limit", headers: { "retry-after": "89" } });
    }) as unknown as typeof fetch;
    try {
      const response = await Promise.race([
        callRaw("/auto/v1/responses", token, { method: "POST", body }),
        Bun.sleep(1000).then(() => undefined),
      ]);
      expect(response?.status).toBe(429);
      expect(response?.statusText).toBe("Fixture limit");
      expect(response?.headers.get("retry-after")).toBe("89");
      expect(response?.headers.get("x-ais-gateway-upstream")).toBe("codex");
      finishBody.resolve();
      expect(new Uint8Array(await response!.arrayBuffer())).toEqual(enc.encode(first429));
      expect(ruleReads).toBe(1);
      expect(recoveries).toBe(0);
      expect(sent).toBe(1);
    } finally {
      finishBody.resolve();
    }
  });

  test("returns the initial 429 headers by the deadline and preserves its unread body", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let recoveries = 0;
    const request = await start(async () => { recoveries++; return undefined; });
    deps.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        controller = stream;
        stream.enqueue(enc.encode(first429.substring(0, 40)));
      },
    }), { status: 429, headers: { "retry-after": "89", "x-codex-secondary-reset-at": "1793622600" } })) as unknown as typeof fetch;
    const timer = shortenHoldTimer();
    try {
      const response = await request();
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("89");
      expect(response.headers.get("x-codex-secondary-reset-at")).toBe("1793622600");
      expect(recoveries).toBe(0);
      controller?.enqueue(enc.encode(first429.substring(40)));
      controller?.close();
      expect(await response.text()).toBe(first429);
    } finally {
      timer.mockRestore();
    }
  });

  test.each(["headers", "JSON body"] as const)("returns the exact first 429 if replay stalls at %s", async (stage) => {
    let calls = 0;
    let cancelled = false;
    const headers = Promise.withResolvers<Response>();
    const signal = Promise.withResolvers<AbortSignal>();
    const stalled = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(enc.encode("{")); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "application/json" } });
    const request = await start(async () => "b");
    deps.fetch = (async (_url: string, init?: RequestInit) => {
      if (++calls < 3) return refusal();
      signal.resolve(init!.signal!);
      return stage === "headers" ? headers.promise : stalled();
    }) as unknown as typeof fetch;
    const timer = shortenHoldTimer();
    try {
      const response = await request();
      expect((await signal.promise).aborted).toBe(true);
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("89");
      expect(await response.text()).toBe(first429);
      if (stage === "headers") {
        headers.resolve(stalled());
        await Bun.sleep(0);
      }
      expect(cancelled).toBe(true);
    } finally {
      timer.mockRestore();
    }
  });

  test("caps recovery at 25s even if the replay stalls before its first event", async () => {
    let signal: AbortSignal | undefined;
    let cancelled = false;
    const request = await start(async () => "b");
    let calls = 0;
    deps.fetch = (async (_url: string, init: RequestInit) => {
      if (++calls < 3) return refusal();
      signal = init.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(enc.encode("event: response.output_text.delta\n")); },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const at = performance.now();
    const response = await request();
    expect(performance.now() - at).toBeLessThan(28_000);
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(await response.text()).toBe(first429);
  }, 30_000);
});

describe("automatic Claude pool reset proxy", () => {
  const body = JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "fixture" }] });
  const limitBody = '{"type":"error","error":{"type":"rate_limit_error","message":"Claude usage limit reached"}}';
  const addClaudePool = () => addApp(baseApp({ name: "cpool", provider: "claude", style: "anthropic", target: { kind: "pool" } }));
  const fullWeek = (): PoolUsage => ({
    ...live(100), windows: [{ label: "seven-day", utilization: 100, resetsAt: "2026-11-06T10:00:00.000Z" }],
  });
  const exhausted = (scope = "7d") => new Response(limitBody, {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "89", [`anthropic-ratelimit-unified-${scope}-status`]: "rejected", "anthropic-ratelimit-unified-reset": "1793622600" },
  });
  const send = (token: string) => callRaw("/cpool/v1/messages", token, { method: "POST", body });

  test("a Claude pool uses the Claude recovery, never the Codex one", async () => {
    const token = await addClaudePool();
    const asked: string[][] = [];
    let codex = 0;
    deps.autoReset = recovery({ enabled: async () => true, recover: async () => { codex++; return undefined; } });
    deps.autoResets = {
      claude: recovery({ enabled: async () => true, recover: async (input) => { asked.push(input.members); return "b"; } }),
    };
    usage.a = fullWeek();
    usage.b = fullWeek();
    let sent = 0;
    handler = () => (++sent <= 1 ? exhausted() : new Response(anthropicJson, { headers: { "content-type": "application/json" } }));
    const response = await send(token);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(anthropicJson);
    expect(asked).toEqual([["a", "b"]]);
    expect(sent).toBe(2);
    expect(codex).toBe(0);
  });

  test("a Codex-only recovery never runs for a Claude pool", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoReset = recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } });
    usage.a = live(10);
    usage.b = live(10);
    handler = () => exhausted();
    const response = await send(token);
    expect(response.status).toBe(429);
    await response.arrayBuffer();
    expect(recoveries).toBe(0);
  });

  test("a rejection of one model window is not a reset case", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } }) };
    usage.a = live(10);
    usage.b = live(10);
    handler = () => exhausted("7d_oi");
    await (await send(token)).arrayBuffer();
    expect(recoveries).toBe(0);
  });

  test("with every rule off the Claude 429 follows the ordinary path", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => false, recover: async () => { recoveries++; return "b"; } }) };
    usage.a = live(10);
    usage.b = live(10);
    handler = () => exhausted();
    const response = await send(token);
    expect(response.status).toBe(429);
    await response.arrayBuffer();
    expect(recoveries).toBe(0);
  });

  test("a failed rule read does not stop failover on a header-proven Claude 429", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = {
      claude: recovery({ enabled: async () => { throw new Error("rule store unavailable"); }, recover: async () => { recoveries++; return "b"; } }),
    };
    usage.a = live(10);
    usage.b = live(10);
    let sent = 0;
    handler = () => (++sent <= 1 ? exhausted() : new Response(anthropicJson, { headers: { "content-type": "application/json" } }));
    const response = await send(token);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(anthropicJson);
    expect(sent).toBe(2);
    expect(recoveries).toBe(0);
  });

  test("a refused probe without a recovery releases the followers and starts the wait", async () => {
    const token = await addClaudePool();
    const answerProbe = Promise.withResolvers<void>();
    const probeSent = Promise.withResolvers<void>();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } }) };
    usage.a = fullWeek();
    usage.b = fullWeek();
    handler = async () => {
      // A refusal of one model window is no reset case: no recovery runs for it.
      probeSent.resolve();
      await answerProbe.promise;
      return exhausted("7d_oi");
    };
    const gateway = createGatewayApp(deps);
    const call = () => gateway.request("http://gw.test/cpool/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } });
    const followers = watchFollowers();
    try {
      const leader = call();
      await probeSent.promise;
      const follower = call();
      await followers.until(1);
      expect(seen).toHaveLength(1);
      answerProbe.resolve();
      const [leaderRes, followerRes] = await Promise.all([leader, follower]);
      expect(leaderRes.status).toBe(429);
      expect(followerRes.status).toBe(429);
      await Promise.all([leaderRes.arrayBuffer(), followerRes.arrayBuffer()]);
      expect(seen).toHaveLength(1);
      expect(recoveries).toBe(0);
    } finally {
      followers.restore();
      answerProbe.resolve();
    }
  });

  test("a failed recovery keeps the pool's own out-of-capacity answer", async () => {
    const token = await addClaudePool();
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => undefined }) };
    usage.a = live(10);
    usage.b = live(10);
    handler = () => exhausted();
    const response = await send(token);
    expect(response.status).toBe(429);
    await response.arrayBuffer();
  });

  test("a restored pool whose replay gives no answer gives the leader the pool's out-of-capacity answer and starts no wait", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } }) };
    // Both members look full on their readings, so the request is the full-pool probe and the recovery runs.
    // The reset time equals the one in the provider's 429, so the 429 changes no reading and the probe key stays the same.
    const full = (): PoolUsage => ({ ...live(100), windows: [{ label: "seven-day", utilization: 100, resetsAt: new Date(1793622600 * 1000).toISOString() }] });
    usage.a = full();
    usage.b = full();
    // The first call is the probe (a proven 429). The replay on the restored member fails with a 5xx.
    handler = () => seen.length === 1 ? exhausted() : new Response("{}", { status: 503 });
    // One gateway for both requests: the probe state lives in it.
    const gateway = createGatewayApp(deps);
    const call = () => gateway.request("http://gw.test/cpool/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } });
    const leader = await call();
    // The leader gets the pool's own answer, not the replay's 503 and not the member's raw 429.
    expect(leader.status).toBe(429);
    const out = await leader.text();
    expect(out).not.toBe(limitBody);
    expect(leader.headers.get("x-ais-gateway-error")).toBe("provider_limit");
    expect(JSON.parse(out).error.message).toContain("all pool members are at their limit");
    expect(recoveries).toBe(1);
    expect(seen).toHaveLength(2);
    // No 5 min wait stands: the next request probes the provider again and runs a second recovery.
    handler = () => exhausted();
    await (await call()).arrayBuffer();
    expect(recoveries).toBe(2);
    expect(seen.length).toBeGreaterThan(2);
  });

  test("a short rate-limit 429 on the replay keeps the restored member and starts no wait", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } }) };
    const full = (): PoolUsage => ({ ...live(100), windows: [{ label: "seven-day", utilization: 100, resetsAt: new Date(1793622600 * 1000).toISOString() }] });
    usage.a = full();
    usage.b = full();
    // The probe is a proven 429. The replay is a plain rate limit: only retry-after, no `rejected` status.
    const rateLimit = () => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}', { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
    handler = () => seen.length === 1 ? exhausted() : rateLimit();
    const gateway = createGatewayApp(deps);
    const call = () => gateway.request("http://gw.test/cpool/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } });
    await (await call()).arrayBuffer();
    expect(recoveries).toBe(1);
    expect(seen).toHaveLength(2);
    // No 5 min wait stands: the next request probes the provider again and runs a second recovery.
    handler = () => exhausted();
    await (await call()).arrayBuffer();
    expect(recoveries).toBe(2);
    expect(seen.length).toBeGreaterThan(2);
  });

  test("a proven quota 429 on the replay does not block subsequent requests once recovered", async () => {
    const token = await addClaudePool();
    let recoveries = 0;
    deps.autoResets = { claude: recovery({ enabled: async () => true, recover: async () => { recoveries++; return "b"; } }) };
    const full = (): PoolUsage => ({ ...live(100), windows: [{ label: "seven-day", utilization: 100, resetsAt: new Date(1793622600 * 1000).toISOString() }] });
    usage.a = full();
    usage.b = full();
    handler = () => exhausted();
    const gateway = createGatewayApp(deps);
    const call = () => gateway.request("http://gw.test/cpool/v1/messages", { method: "POST", body, headers: { authorization: `Bearer ${token}`, "user-agent": "claude-cli/2.1.321" } });
    await (await call()).arrayBuffer();
    expect(recoveries).toBe(1);
    expect(seen).toHaveLength(2);
    // Once upstream stops refusing, the next request succeeds immediately.
    handler = () => new Response(anthropicJson, { headers: { "content-type": "application/json" } });
    const ok = await call();
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(3);
  });
});

describe("ledger metadata: TTFB, stop reason and tool calls", () => {
  const sseResponse = (parts: string[], delayMs = 0): Response => {
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        for (const p of parts) {
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
          c.enqueue(enc.encode(p));
        }
        c.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  };

  test("anthropic non-streamed: stop reason, tool names, request tool errors; no content reaches the row", async () => {
    const t = await addApp(baseApp({}));
    const answer = JSON.stringify({
      type: "message", model: "claude-sonnet-4-5", stop_reason: "tool_use",
      content: [{ type: "text", text: "CANARY_RESPONSE_TEXT" }, { type: "tool_use", id: "toolu_1", name: "Read", input: { p: "CANARY_TOOL_INPUT" } }],
      usage: { input_tokens: 12, output_tokens: 34 },
    });
    handler = () => new Response(answer, { headers: { "content-type": "application/json" } });
    const request = JSON.stringify({
      model: "claude-sonnet-4-5",
      messages: [
        { role: "user", content: "CANARY_PROMPT_TEXT" },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "Bash", input: {} }, { type: "tool_use", id: "toolu_00", name: "Bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", is_error: true, content: "CANARY_TOOL_RESULT" }, { type: "tool_result", tool_use_id: "toolu_00", content: "fine" }] },
      ],
    });
    await call("/pin/v1/messages", t, { method: "POST", body: request });
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ stopReason: "tool_use", toolCalls: 1, toolNames: ["Read"], toolErrors: 1 });
    expect(typeof r[0]!.ttfbMs).toBe("number");
    expect(r[0]!.ttfbMs!).toBeLessThanOrEqual(r[0]!.latencyMs);
    expect(JSON.stringify(r[0])).not.toContain("CANARY");
    expect(logs.join("\n")).not.toContain("CANARY");
  });

  test("anthropic streamed: TTFB is the first upstream byte, before the stream ends; bytes pass through unchanged", async () => {
    const t = await addApp(baseApp({}));
    const parts = [
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Edit","input":{}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    handler = () => sseResponse(parts, 60);
    const res = await call("/pin/v1/messages", t, { method: "POST", body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [{ role: "user", content: "hi" }] }) });
    expect(await res.text()).toBe(parts.join(""));
    const r = await rows();
    expect(r[0]).toMatchObject({ streamed: true, stopReason: "tool_use", toolCalls: 1, toolNames: ["Edit"], toolErrors: 0, outputTokens: 42 });
    expect(r[0]!.ttfbMs!).toBeGreaterThanOrEqual(50);
    expect(r[0]!.latencyMs - r[0]!.ttfbMs!).toBeGreaterThanOrEqual(80);
  });

  test("codex responses stream: status, calls counted once, names only; tool errors stay unknown", async () => {
    const t = await addApp(baseApp({ name: "cx", provider: "codex", style: "openai", target: { kind: "pin", identity: "id1" } }));
    const call1 = { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"CANARY_TOOL_INPUT\"}" };
    const ev = (e: string, d: unknown): string => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`;
    const parts = [
      ev("response.created", { type: "response.created", response: { model: "gpt-5", status: "in_progress" } }),
      ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: call1 }),
      ev("response.completed", { type: "response.completed", response: { model: "gpt-5", status: "completed", output: [call1], usage: { input_tokens: 10, output_tokens: 2 } } }),
    ];
    handler = () => sseResponse(parts);
    await call("/cx/v1/responses", t, { method: "POST", body: JSON.stringify({ model: "gpt-5", input: [{ type: "function_call_output", call_id: "call_0", output: "CANARY_TOOL_RESULT" }] }) });
    const r = await rows();
    expect(r[0]).toMatchObject({ stopReason: "completed", toolCalls: 1, toolNames: ["shell"] });
    expect(r[0]!.toolErrors).toBeUndefined();
    expect(JSON.stringify(r[0])).not.toContain("CANARY");
  });

  test("chat completions non-streamed: finish_reason and tool names", async () => {
    const t = await addApp(baseApp({ name: "oa", provider: "kimi", style: "openai", target: { kind: "pin", identity: "id1" } }));
    handler = () => new Response(JSON.stringify({ model: "gpt-5", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }), { headers: { "content-type": "application/json" } });
    await call("/oa/v1/chat/completions", t, { method: "POST", body: JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] }) });
    const r = await rows();
    expect(r[0]).toMatchObject({ stopReason: "tool_calls", toolCalls: 1, toolNames: ["lookup"] });
  });

  test("a failed or refused request does not count its tool errors, and an error body has no tool metadata", async () => {
    const t = await addApp(baseApp({}));
    const request = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", is_error: true, content: "x" }] }] });
    handler = () => new Response('{"type":"error","error":{"type":"overloaded_error","message":"busy"}}', { status: 529, headers: { "content-type": "application/json" } });
    await call("/pin/v1/messages", t, { method: "POST", body: request });
    const failed = (await rows())[0]!;
    expect(failed.status).toBe("upstream_error");
    expect(failed.toolErrors).toBeUndefined();
    expect(failed.toolCalls).toBeUndefined();
    expect(failed.stopReason).toBeUndefined();
  });

  test("count_tokens requests do not count tool errors", async () => {
    const t = await addApp(baseApp({}));
    handler = () => new Response('{"input_tokens":5}', { headers: { "content-type": "application/json" } });
    const request = JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", is_error: true, content: "x" }] }] });
    await call("/pin/v1/messages/count_tokens", t, { method: "POST", body: request });
    expect((await rows()).length).toBe(0); // count_tokens is meta: no ledger row, so no tool errors counted
  });

  test("a rejected request records no response metadata", async () => {
    const t = await addApp(baseApp({ models: ["claude-sonnet-4-5"] }));
    await call("/pin/v1/messages", t, { method: "POST", body: JSON.stringify({ model: "other-model", messages: [{ role: "user", content: "hi" }] }) });
    const r = await rows();
    expect(r[0]).toMatchObject({ status: "rejected" });
    expect(r[0]!.ttfbMs).toBeUndefined();
    expect(r[0]!.toolCalls).toBeUndefined();
    expect(r[0]!.stopReason).toBeUndefined();
  });
});

// The short-hold branch of `outOfCapacity`: a pool whose members are only briefly (burst) held. In practice a member gets a
// burst hold from a Claude model-scoped 429 with no model to scope it to (the other burst holds belong to Gemini, which is
// answered earlier, and to credential failures, which are not burst holds). A usage-limit body on Codex or Kimi is a proven
// quota refusal, a long hold, never a burst hold, so those pools cannot reach the branch over HTTP.
describe("short-hold answers of a pool (no custom hold text, no fabricated usage limit)", () => {
  const scoped429 = (): Response => new Response('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": "30",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-7d-status": "allowed",
      "anthropic-ratelimit-unified-7d_oi-status": "rejected",
    },
  });
  const claudePool = async () => {
    const clock = { ms: NOW.getTime() };
    deps.now = () => new Date(clock.ms);
    deps.sleep = async () => {}; // a fixed clock: the short-hold wait gives up at its cap and the refusal reaches the client
    deps.poolMembers = async () => ["a", "b"];
    usage.a = live(10);
    usage.b = live(20);
    const gw = createGatewayApp(deps);
    const t = await addApp(baseApp({ name: "pool", target: { kind: "pool" } }));
    const run = async () => {
      const r = await gw.request("http://gw.test/pool/v1/messages", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, "user-agent": "claude-cli/2.1.321" } });
      return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
    };
    return { clock, run, who: () => seen.map((x) => x.headers.get("authorization")) };
  };
  const expectGenericRate = (res: Response, text: string, startMs: number) => {
    expect(res.status).toBe(429);
    expect(text).toContain("You've hit your rate limit");
    const reset = /Resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\./.exec(text);
    expect(reset).not.toBeNull();
    // The real end of the 30 s hold (its retry-after), not a window reset.
    expect(Date.parse(reset![1]!)).toBe(startMs + 30_000);
    expect(res.headers.get("retry-after")).toBe("30");
    // Nothing is fabricated: no unified usage headers, no five_hour claim, no custom "held" text.
    expect(res.headers.get("anthropic-ratelimit-unified-status")).toBeNull();
    expect(res.headers.get("anthropic-ratelimit-unified-5h-utilization")).toBeNull();
    expect(res.headers.get("anthropic-ratelimit-unified-representative-claim")).toBeNull();
    expect(text).not.toContain("five_hour");
    expect(text).not.toContain("held");
  };

  test("Claude pool, every member answered a burst 429 in this request (after upstream): provider 429 reaches the client unchanged", async () => {
    const { run, who } = await claudePool();
    handler = scoped429;
    const res = await run();
    const text = await res.text();
    expect(who()).toEqual(["Bearer tok-a", "Bearer tok-b"]); // upstream was reached
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(text).toBe('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');
  });

  test("Claude pool, every member still burst-held (before upstream): generic rate answer with the hold reset", async () => {
    const { clock, run, who } = await claudePool();
    handler = scoped429;
    const startMs = clock.ms;
    await run();
    seen.length = 0;
    const res = await run();
    const text = await res.text();
    expect(who()).toEqual([]); // answered before any upstream call
    expectGenericRate(res, text, startMs);
  });

  test("Claude pool: the real reset follows the hold as the clock moves", async () => {
    const { clock, run } = await claudePool();
    handler = scoped429;
    await run();
    clock.ms += 10_000;
    const startMs = NOW.getTime();
    const res = await run();
    const text = await res.text();
    expect(res.status).toBe(429);
    expect(Date.parse(/Resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\./.exec(text)![1]!)).toBe(startMs + 30_000);
    expect(res.headers.get("retry-after")).toBe("20");
    expect(text).not.toContain("five_hour");
  });

  for (const [provider, path, body] of [
    ["codex", "/pool/v1/responses", '{"error":{"type":"rate_limit_exceeded","message":"slow down"}}'],
    ["kimi", "/pool/v1/chat/completions", '{"error":{"type":"rate_limit_error","message":"busy"}}'],
  ] as const) {
    test(`${provider} pool: an ordinary upstream 429 reaches the client unchanged, with no limit answer made up`, async () => {
      deps.poolMembers = async () => ["a", "b"];
      usage.a = live(10);
      usage.b = live(20);
      const gw = createGatewayApp(deps);
      const t = await addApp(baseApp({ name: "pool", provider, style: "openai", target: { kind: "pool" } }));
      handler = () => new Response(body, { status: 429, headers: { "content-type": "application/json", "retry-after": "7", "x-vendor": "kept" } });
      const res = await gw.request(`http://gw.test${path}`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}`, ...(provider === "codex" ? { "user-agent": "codex_cli_rs/0.167.0" } : provider === "kimi" ? { "user-agent": "kimi-code-cli/0.26.0" } : {}) } });
      expect(res.status).toBe(429);
      expect(await res.text()).toBe(body);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(res.headers.get("x-vendor")).toBe("kept");
      expect(res.headers.get("x-codex-primary-used-percent")).toBeNull();
    });
  }
});
