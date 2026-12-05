import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

/** A SubQ app through the gateway proxy: the upstream URL, the key header, the untouched body and the ledger row with its estimated cost. */

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

const NOW = new Date("2026-12-03T10:00:00.000Z");
let upstream: ReturnType<typeof Bun.serve>;
let seen: Seen[];
let answer: () => Response;
let store: CapturingStore;
let ledger: LedgerBuffer;
let deps: GatewayDeps;
let token: string;
let requested: string[];

beforeEach(async () => {
  seen = [];
  requested = [];
  answer = () => new Response("{}", { headers: { "content-type": "application/json" } });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
      return answer();
    },
  });
  store = new CapturingStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `SYNTHETIC_FIXTURE-subq-${identity}` }),
      refreshAfter401: async () => {
        throw new Error("a static key is never refreshed");
      },
    } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a", "b"],
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      requested.push(u.href);
      return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: () => {},
  };
  const app: GatewayApp = { name: "sq", owner: "o", namespace: "ns", provider: "subq", style: "openai", target: { kind: "pin", identity: "id1" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: "sq", prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  token = t.token;
});

afterEach(async () => {
  await upstream.stop(true);
  await ledger.close();
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await createGatewayApp(deps).request(`http://gw.test${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } });
  return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
}

describe("subq through the gateway", () => {
  test("a chat completion goes to api.subq.ai/v1 with the stored key, the body unchanged and the usage priced", async () => {
    // Savant takes temperature omitted or 1: the gateway passes the body as it is and adds none.
    const body = JSON.stringify({ model: "subq-savant-1.4", messages: [{ role: "user", content: "hi" }], temperature: 1 });
    answer = () => new Response(JSON.stringify({ model: "subq-savant-1.4", usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 500 } } }), { headers: { "content-type": "application/json" } });
    const res = await call("/sq/chat/completions", { method: "POST", body, headers: { "content-type": "application/json" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-gateway-upstream")).toBe("subq");
    expect(seen).toHaveLength(1);
    expect(requested[0]).toBe("https://api.subq.ai/v1/chat/completions");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer SYNTHETIC_FIXTURE-subq-id1");
    expect(seen[0]!.body).toBe(body);
    await ledger.flush();
    expect(store.written).toHaveLength(1);
    expect(store.written[0]).toMatchObject({ provider: "subq", identity: "id1", model: "subq-savant-1.4", inputTokens: 500, cacheReadTokens: 500, outputTokens: 100 });
    // 500 in at $0.10, 500 cached at $0.01, 100 out at $0.50 per million.
    expect(store.written[0]!.estCostUsd).toBeCloseTo((500 * 0.1 + 500 * 0.01 + 100 * 0.5) / 1_000_000, 12);
  });

  test("a Responses call is read with the Responses usage shape", async () => {
    answer = () => new Response(JSON.stringify({ model: "subq-snap-1.2", usage: { input_tokens: 2000, output_tokens: 50 } }), { headers: { "content-type": "application/json" } });
    await call("/sq/responses", { method: "POST", body: JSON.stringify({ model: "subq-snap-1.2", input: "x" }), headers: { "content-type": "application/json" } });
    expect(requested[0]).toBe("https://api.subq.ai/v1/responses");
    await ledger.flush();
    expect(store.written[0]).toMatchObject({ provider: "subq", model: "subq-snap-1.2", inputTokens: 2000, outputTokens: 50 });
    expect(store.written[0]!.estCostUsd).toBeCloseTo((2000 * 0.04) / 1_000_000, 12);
  });

  test("the Snap decisions API passes through, and the model list is a GET of /v1/models", async () => {
    await call("/sq/systemone", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(requested[0]).toBe("https://api.subq.ai/v1/systemone");
    expect(seen[0]!.method).toBe("POST");
    answer = () => new Response(JSON.stringify({ object: "list", data: [{ id: "subq-savant-1.4", object: "model" }] }), { headers: { "content-type": "application/json" } });
    const list = await call("/sq/models", { method: "GET" });
    expect(list.status).toBe(200);
    expect(requested.at(-1)).toBe("https://api.subq.ai/v1/models");
    expect(seen.at(-1)!.headers.get("authorization")).toBe("Bearer SYNTHETIC_FIXTURE-subq-id1");
  });

  test.each([false, true])("Snap decisions record Responses usage with stream=%s", async (stream) => {
    const reply = { model: "subq-snap-1.2", usage: { input_tokens: 17, output_tokens: 8 } };
    const payload = stream
      ? `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n`
      : JSON.stringify(reply);
    answer = () => new Response(payload, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
    const res = await call("/sq/systemone", { method: "POST", body: JSON.stringify({ stream }), headers: { "content-type": "application/json" } });
    expect(await res.text()).toBe(payload);
    expect(requested[0]).toBe("https://api.subq.ai/v1/systemone");
    await ledger.flush();
    expect(store.written[0]).toMatchObject({ provider: "subq", model: "subq-snap-1.2", inputTokens: 17, outputTokens: 8, streamed: stream });
  });

  test("a 401 from SubQ goes back to the client: a static key is never refreshed", async () => {
    answer = () => new Response(JSON.stringify({ error: { message: "invalid key" } }), { status: 401, headers: { "content-type": "application/json" } });
    const res = await call("/sq/chat/completions", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(1);
  });
});
