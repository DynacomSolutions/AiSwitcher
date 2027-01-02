import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { isModelCall } from "../../src/gateway/overload.ts";
import { routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, GatewayProvider, UsageRow } from "../../src/gateway/types.ts";

// Grok 1.0.79 talks to two upstream hosts. The app path prefix names the host (docs/agents/tools-grok-kimi.md).
const NOW = new Date("2026-11-30T03:00:00.000Z");
const PROXY = "https://cli-chat-proxy.grok.com/v1";
const XAI = "https://api.x.ai/v1";
const APP = "t3-grok-pool";
const KEY_PREFIX = "SYNTHETIC_FIXTURE-grok-key-";

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const app = (provider: GatewayProvider, extra: Partial<GatewayApp> = {}): GatewayApp => ({
  name: APP,
  owner: "o",
  namespace: "agents",
  provider,
  style: provider === "claude" ? "anthropic" : "openai",
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
  ...extra,
});
const read = (u: number): PoolUsage => ({ status: "live", maxUtilization: u, capturedAt: NOW.toISOString() });

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

const sse = (d: unknown): string => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`;
const CHAT_SSE = [
  sse({ id: "c1", object: "chat.completion.chunk", model: "grok-fixture-a", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] }),
  sse({ id: "c1", object: "chat.completion.chunk", model: "grok-fixture-a", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 21, completion_tokens: 8, total_tokens: 29 } }),
  sse("[DONE]"),
].join("");
const chatSse = (): Response => new Response(CHAT_SSE, { headers: { "content-type": "text/event-stream" } });
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const list = (...ids: string[]): Response => json({ object: "list", data: ids.map((id) => ({ id, object: "model", created: 1, owned_by: "xai" })) });
const chatBody = (model = "grok-fixture-a"): string => JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] });
const chat = (init: RequestInit = {}): Promise<Response> => call("/xai/v1/chat/completions", { method: "POST", body: chatBody(), ...init });
/** One gateway holds its member holds in memory, as one replica does: requests that must see a hold share one. */
let gateway: ReturnType<typeof createGatewayApp> | undefined;

let store: CapturingStore;
let ledger: LedgerBuffer;
let calls: Call[];
let logs: string[];
let reply: (c: Call) => Response;
let members: string[];
let usage: Record<string, PoolUsage | undefined>;
let token: string;
let deps: GatewayDeps;

const memberOf = (c: Call): string => (c.headers.get("authorization") ?? "").replace(`Bearer ${KEY_PREFIX}`, "");
const requestLines = (): Array<Record<string, unknown>> => logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "request");

beforeEach(() => {
  store = new CapturingStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  calls = [];
  logs = [];
  members = ["a", "b"];
  usage = { a: read(10), b: read(20) };
  reply = chatSse;
  token = "";
  gateway = undefined;
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `${KEY_PREFIX}${identity}` }) } as unknown as GatewayDeps["creds"],
    usageFor: async (_p, id) => usage[id],
    poolMembers: async () => members,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = init?.body;
      const c: Call = {
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof raw === "string" ? raw : raw instanceof Uint8Array ? new TextDecoder().decode(raw) : "",
      };
      calls.push(c);
      return reply(c);
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line) => logs.push(line),
  };
});

afterEach(async () => {
  await ledger.close();
});

async function addApp(a: GatewayApp, extra: Partial<GatewayDeps> = {}): Promise<void> {
  await store.putApp(a);
  const t = generateToken();
  await store.addToken({ app: a.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  token = t.token;
  deps = { ...deps, ...extra };
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const gw = gateway ?? createGatewayApp(deps);
  const res = await gw.request(`http://gw.test/${APP}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "grok-shell/1.0.79 (linux; x86_64)", ...(init.headers as Record<string, string>) } });
  const bytes = await res.arrayBuffer();
  return new Response(bytes, { status: res.status, headers: res.headers });
}

const rows = async (): Promise<UsageRow[]> => {
  await ledger.flush();
  return store.written;
};

describe("grok route by app path prefix", () => {
  test("a model call under /xai goes to the xAI API, and one under /cli-chat-proxy to the chat proxy", () => {
    for (const tail of ["chat/completions", "responses"]) {
      expect(routeFor("grok", "openai", "POST", `/xai/v1/${tail}`)).toEqual({ kind: "upstream", url: `${XAI}/${tail}`, side: false });
      expect(routeFor("grok", "openai", "POST", `/cli-chat-proxy/v1/${tail}`)).toEqual({ kind: "upstream", url: `${PROXY}/${tail}`, side: false });
      // The version segment is optional after the prefix: each base holds its own.
      expect(routeFor("grok", "openai", "POST", `/xai/${tail}`)).toEqual({ kind: "upstream", url: `${XAI}/${tail}`, side: false });
    }
    // Odd spellings classify the same way. The tail is sent on as the client wrote it.
    expect(routeFor("grok", "openai", "POST", "/XAI/V1/Chat/Completions")).toEqual({ kind: "upstream", url: `${XAI}/Chat/Completions`, side: false });
    expect(routeFor("grok", "openai", "post", "/%78ai/v1/chat/completions")).toEqual({ kind: "upstream", url: `${XAI}/chat/completions`, side: false });
    expect(routeFor("grok", "openai", "POST", "//cli-chat-proxy//v1//responses")).toEqual({ kind: "upstream", url: `${PROXY}/responses`, side: false });
    expect(routeFor("grok", "openai", "POST", "/cli-chat-proxy/v1/responses/")).toEqual({ kind: "upstream", url: `${PROXY}/responses`, side: false });
  });

  test("GET /xai/v1/models is the pool list of the xAI API, and /cli-chat-proxy/v1/models the list of the chat proxy", () => {
    expect(routeFor("grok", "openai", "GET", "/xai/v1/models")).toEqual({ kind: "upstream", url: `${XAI}/models`, side: true, models: "list" });
    expect(routeFor("grok", "openai", "GET", "/xai/models")).toEqual({ kind: "upstream", url: `${XAI}/models`, side: true, models: "list" });
    expect(routeFor("grok", "openai", "GET", "/xai/v1/models/grok-fixture-a")).toEqual({ kind: "upstream", url: `${XAI}/models/grok-fixture-a`, side: true, models: "one" });
    expect(routeFor("grok", "openai", "GET", "/cli-chat-proxy/v1/models")).toEqual({ kind: "upstream", url: `${PROXY}/models`, side: true, models: "list" });
  });

  test("api-key on /xai is served synthetically; /cli-chat-proxy/api-key and tokenize-text are side calls", () => {
    expect(routeFor("grok", "openai", "GET", "/xai/v1/api-key")).toEqual({ kind: "serve", name: "grok-api-key" });
    expect(routeFor("grok", "openai", "GET", "/xai/api-key")).toEqual({ kind: "serve", name: "grok-api-key" });
    expect(routeFor("grok", "openai", "GET", "/XAI/V1/API-KEY;x")).toEqual({ kind: "serve", name: "grok-api-key" });
    expect(routeFor("grok", "openai", "GET", "/cli-chat-proxy/v1/api-key")).toEqual({ kind: "upstream", url: `${PROXY}/api-key`, side: true });
    expect(routeFor("grok", "openai", "POST", "/xai/v1/tokenize-text")).toEqual({ kind: "upstream", url: `${XAI}/tokenize-text`, side: true });
    expect(routeFor("grok", "openai", "POST", "/cli-chat-proxy/v1/tokenize-text")).toEqual({ kind: "upstream", url: `${PROXY}/tokenize-text`, side: true });
    // Only a POST of tokenize-text is the telemetry call. A GET is a plain forward.
    expect(routeFor("grok", "openai", "GET", "/xai/v1/tokenize-text")).toEqual({ kind: "upstream", url: `${XAI}/tokenize-text`, side: false });
  });

  test("billing keeps its account rule on the host the prefix names", () => {
    expect(routeFor("grok", "openai", "GET", "/cli-chat-proxy/v1/billing")).toEqual({ kind: "account", op: "forward", url: `${PROXY}/billing` });
    expect(routeFor("grok", "openai", "GET", "/xai/billing")).toEqual({ kind: "account", op: "forward", url: `${XAI}/billing` });
  });

  test("the bare prefix names nothing", () => {
    for (const m of ["GET", "POST"]) {
      for (const p of ["/xai", "/xai/", "/xai/v1", "/cli-chat-proxy", "/cli-chat-proxy/v1/"]) expect(routeFor("grok", "openai", m, p), `${m} ${p}`).toEqual({ kind: "deny", status: 404 });
    }
  });

  test("the two prefixes count as model calls, so a pool can replay them on the next member", () => {
    expect(isModelCall("POST", "/xai/v1/chat/completions")).toBe(true);
    expect(isModelCall("POST", "/xai/chat/completions")).toBe(true);
    expect(isModelCall("POST", "/cli-chat-proxy/v1/responses")).toBe(true);
    expect(isModelCall("GET", "/xai/v1/chat/completions")).toBe(false);
    expect(isModelCall("POST", "/xai/v1/models")).toBe(false);
    expect(isModelCall("POST", "/xai/v1/tokenize-text")).toBe(false);
    expect(isModelCall("POST", "/xai/v1/responses/resp-1/cancel")).toBe(false);
  });
});

describe("the bare form is unchanged", () => {
  test("a bare app path is routed as before, with every path on the chat proxy", () => {
    expect(routeFor("grok", "openai", "POST", "/chat/completions")).toBeUndefined();
    expect(routeFor("grok", "openai", "POST", "/responses")).toBeUndefined();
    expect(routeFor("grok", "openai", "GET", "/api-key")).toBeUndefined();
    expect(routeFor("grok", "openai", "POST", "/tokenize-text")).toBeUndefined();
    expect(routeFor("grok", "openai", "GET", "/models")).toMatchObject({ kind: "upstream", url: `${PROXY}/models`, models: "list" });
    expect(routeFor("grok", "openai", "GET", "/v1/models")).toMatchObject({ kind: "upstream", url: `${PROXY}/models`, models: "list" });
    expect(routeFor("grok", "openai", "GET", "/v1/billing")).toEqual({ kind: "account", op: "forward", url: `${PROXY}/billing` });
  });

  test("a bare request goes to the chat proxy by its path, never to the xAI API", async () => {
    await addApp(app("grok"));
    for (const [method, path] of [["GET", "/models"], ["GET", "/api-key"], ["POST", "/chat/completions"], ["POST", "/responses"]] as const) {
      calls.length = 0;
      const res = await call(path, { method, ...(method === "POST" ? { body: chatBody() } : {}) });
      // A list asks every member of the pool. Each other path makes one call.
      expect([res.status, calls.map((c) => c.url)], `${method} ${path}`).toEqual([200, path === "/models" ? [`${PROXY}/models`, `${PROXY}/models`] : [`${PROXY}${path}`]]);
    }
  });
});

describe("grok through the gateway", () => {
  test("the chat turn goes to the xAI API with the member's key, the client's headers and the body as it was", async () => {
    await addApp(app("grok"));
    const res = await chat({ headers: { "x-grok-client-version": "1.0.79", "x-xai-token-auth": "xai-grok-cli", traceparent: "00-SYNTHETIC_FIXTURE-trace-01" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(CHAT_SSE);
    expect(calls).toHaveLength(1);
    expect([calls[0]!.url, calls[0]!.method, calls[0]!.body]).toEqual([`${XAI}/chat/completions`, "POST", chatBody()]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY_PREFIX}a`);
    expect(JSON.stringify([...calls[0]!.headers])).not.toContain(token);
    expect(calls[0]!.headers.get("x-grok-client-version")).toBe("1.0.79");
    expect(calls[0]!.headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
    expect(calls[0]!.headers.get("traceparent")).toBe("00-SYNTHETIC_FIXTURE-trace-01");
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ app: APP, provider: "grok", status: "ok", httpStatus: 200, streamed: true, model: "grok-fixture-a", inputTokens: 21, outputTokens: 8 });
  });

  test("the title call goes to the chat proxy", async () => {
    await addApp(app("grok"));
    reply = () =>
      new Response(
        sse({ type: "response.completed", response: { model: "grok-4.6", status: "completed", usage: { input_tokens: 10, output_tokens: 4 } } }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const body = JSON.stringify({ model: "grok-4.6", stream: true, input: "title" });
    const res = await call("/cli-chat-proxy/v1/responses", { method: "POST", body });
    expect(res.status).toBe(200);
    expect(calls.map((c) => [c.url, c.body])).toEqual([[`${PROXY}/responses`, body]]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY_PREFIX}a`);
    expect((await rows())[0]).toMatchObject({ status: "ok", httpStatus: 200 });
  });

  test("GET /xai/v1/models is the union of the members' lists, each read from the xAI API", async () => {
    await addApp(app("grok", { models: ["only-this-model"] }));
    reply = (c) => (memberOf(c) === "a" ? list("grok-fixture-a") : list("grok-fixture-a", "grok-fixture-b"));
    const res = await call("/xai/v1/models");
    expect(res.status).toBe(200);
    expect(calls.map((c) => [c.method, c.url])).toEqual([["GET", `${XAI}/models`], ["GET", `${XAI}/models`]]);
    expect(calls.map((c) => c.headers.get("authorization")).sort()).toEqual([`Bearer ${KEY_PREFIX}a`, `Bearer ${KEY_PREFIX}b`]);
    const body = (await res.json()) as { object: string; data: Array<{ id: string }> };
    expect([body.object, body.data.map((e) => e.id)]).toEqual(["list", ["grok-fixture-a", "grok-fixture-b"]]);
    expect(requestLines().at(-1)).toMatchObject({ status: "ok", http: 200 });
  });

  test("GET /xai/v1/api-key returns synthetic 200 metadata with no upstream call or secret leak", async () => {
    await addApp(app("grok"));
    const key = await call("/xai/v1/api-key");
    expect(key.status).toBe(200);
    expect(key.headers.get("cache-control")).toBe("no-store");
    const raw = await key.text();
    expect(raw).not.toContain(KEY_PREFIX);
    expect(raw).not.toContain(token);
    const body = JSON.parse(raw) as Record<string, unknown>;
    expect(body).toMatchObject({
      redacted_api_key: "ais-gateway***",
      name: `AIS ${APP}`,
      acls: [],
      api_key_blocked: false,
      api_key_disabled: false,
      team_blocked: false,
      disabled: false,
    });
    expect(typeof body.user_id).toBe("string");
    expect(typeof body.team_id).toBe("string");
    expect(typeof body.api_key_id).toBe("string");
    expect(calls).toHaveLength(0);
    expect(await rows()).toHaveLength(0); // api-key is meta: no ledger row
  });

  test("GET /xai/v1/api-key returns 401 when unauthenticated", async () => {
    await addApp(app("grok"));
    const gw = createGatewayApp(deps);
    const missing = await gw.request(`http://gw.test/${APP}/xai/v1/api-key`);
    expect(missing.status).toBe(401);
    const bad = await gw.request(`http://gw.test/${APP}/xai/v1/api-key`, {
      headers: { authorization: "Bearer aisg_SYNTHETIC_FIXTURE_wrong" },
    });
    expect(bad.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("GET /xai/v1/api-key returns 503 when the pool has no usable members", async () => {
    await addApp(app("grok"));
    members = [];
    const key = await call("/xai/v1/api-key");
    expect(key.status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test("tokenize-text goes to the xAI API with the member's key, and never touches the pool", async () => {
    await addApp(app("grok", { models: ["only-this-model"] }));
    reply = (c) => (c.url.endsWith("/tokenize-text") ? json({ tokens: 12, token_ids: [] }) : chatSse());
    const tokenizeBody = JSON.stringify({ text: "hello", model: "grok-4.6" });
    const tok = await call("/xai/v1/tokenize-text", { method: "POST", body: tokenizeBody });
    expect(tok.status).toBe(200);
    expect(await tok.json()).toEqual({ tokens: 12, token_ids: [] });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([["POST", `${XAI}/tokenize-text`, tokenizeBody]]);
    for (const c of calls) expect(c.headers.get("authorization")).toBe(`Bearer ${KEY_PREFIX}a`);
    // No hold and no failover: the next model call is served by the same member.
    calls.length = 0;
    const res = await call("/xai/v1/chat/completions", { method: "POST", body: chatBody("only-this-model") });
    expect([res.status, calls.map((c) => c.url)]).toEqual([200, [`${XAI}/chat/completions`]]);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY_PREFIX}a`);
    expect(logs.some((l) => l.includes('"event":"failover"'))).toBe(false);
    const r = await rows();
    expect(r.map((row) => [row.status, row.httpStatus])).toEqual([["ok", 200]]); // tokenize-text is meta: no ledger row
  });

  test("the side calls count against the side daily limit, and a model call does not", async () => {
    await addApp(app("grok"), { sideDailyLimit: 1 });
    reply = () => list("grok-fixture-a");
    expect((await call("/xai/v1/models")).status).toBe(200);
    const refused = await call("/xai/v1/api-key");
    expect(refused.status).toBe(429);
    expect(calls.map((c) => c.url)).toEqual([`${XAI}/models`, `${XAI}/models`]);
    reply = chatSse;
    expect((await chat()).status).toBe(200);
  });

  test("a 429 on chat/completions fails over to the next member without holding across requests", async () => {
    await addApp(app("grok"));
    gateway = createGatewayApp(deps);
    reply = (c) => (memberOf(c) === "a" ? json({ error: { type: "insufficient_quota", message: "The quota of this member is used (SYNTHETIC_FIXTURE)." } }, 429) : chatSse());
    const first = await chat();
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(CHAT_SSE);
    expect(calls.map((c) => [memberOf(c), c.url, c.body])).toEqual([["a", `${XAI}/chat/completions`, chatBody()], ["b", `${XAI}/chat/completions`, chatBody()]]);
    expect(logs.filter((l) => l.includes('"event":"failover"'))).toEqual([expect.stringContaining('"reason":"quota"')]);
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ identity: "a", status: "upstream_error", httpStatus: 429, attempt: 1 });
    expect(r[1]).toMatchObject({ identity: "b", status: "ok", httpStatus: 200, inputTokens: 21, outputTokens: 8, attempt: 2 });
    expect(r[0]!.attemptKey).toBeTruthy();
    expect(r[1]!.attemptKey).toBeTruthy();
    expect(r[0]!.attemptKey).not.toBe(r[1]!.attemptKey);
    // No cross-request quota hold: once member a recovers, the next request uses it immediately.
    calls.length = 0;
    reply = chatSse;
    expect((await chat()).status).toBe(200);
    expect(calls.map((c) => memberOf(c))).toEqual(["a"]);
  });
});
