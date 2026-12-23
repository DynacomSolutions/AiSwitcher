import { afterEach, beforeEach, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

// A request answered with 400 or more names its method and its path in the request log line. The query string is never
// written: it can hold a token.
const NOW = new Date("2026-11-30T03:00:00.000Z");
const APP = "logged-app";
const SSE = [
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "grok-fixture", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`,
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "grok-fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`,
  "data: [DONE]\n\n",
].join("");

let store: MemoryGatewayStore;
let ledger: LedgerBuffer;
let logs: string[];
let reply: () => Response;

const app = (provider: GatewayProvider): GatewayApp => ({ name: APP, owner: "o", namespace: "agents", consumer: "agents", provider, style: provider === "claude" ? "anthropic" : "openai", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" });
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const lastLine = (): Record<string, unknown> => logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "request").at(-1)!;

beforeEach(() => {
  store = new MemoryGatewayStore();
  ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  logs = [];
  reply = () => new Response(SSE, { headers: { "content-type": "text/event-stream" } });
});
afterEach(async () => {
  await ledger.close();
});

/** One app of `provider` with one pool member. The call sends to `path` with the app token. */
async function rig(provider: GatewayProvider, path: string): Promise<(init: RequestInit) => Promise<Response>> {
  await store.putApp(app(provider));
  const t = generateToken();
  await store.addToken({ app: APP, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: `SYNTHETIC_FIXTURE-key-${identity}` }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a"],
    fetch: (async () => reply()) as unknown as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: (line) => logs.push(line),
  } satisfies GatewayDeps;
  return async (init) => {
    const ua = provider === "grok" ? "grok-shell/1.0.79" : "claude-cli/2.1.321";
    const res = await createGatewayApp(deps).request(`http://gw.test/${APP}${path}`, { ...init, headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", "user-agent": ua } });
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
  };
}
const body = (model: string): string => JSON.stringify({ model, messages: [] });

test("an upstream error names the method and the path", async () => {
  const call = await rig("grok", "/chat/completions");
  reply = () => json({ error: { type: "invalid_request_error", message: "bad shape" } }, 404);
  expect((await call({ method: "POST", body: body("grok-fixture") })).status).toBe(404);
  expect(lastLine()).toMatchObject({ event: "request", provider: "grok", status: "upstream_error", http: 404, method: "POST", path: `/${APP}/chat/completions`, upstream: { message: "bad shape" } });
});

test("the query string stays out of the line", async () => {
  const call = await rig("grok", "/chat/completions?api_key=SYNTHETIC_FIXTURE-query-value-0001");
  reply = () => json({ error: { type: "invalid_request_error", message: "bad shape" } }, 400);
  await call({ method: "POST", body: body("grok-fixture") });
  const line = lastLine();
  expect(line.path).toBe(`/${APP}/chat/completions`);
  expect(JSON.stringify(line)).not.toContain("SYNTHETIC_FIXTURE-query-value");
});

test("a passing request keeps its line as before, with no method and no path", async () => {
  const call = await rig("grok", "/chat/completions");
  expect((await call({ method: "POST", body: body("grok-fixture") })).status).toBe(200);
  const line = lastLine();
  expect(line).toMatchObject({ status: "ok", http: 200 });
  expect(line).not.toHaveProperty("method");
  expect(line).not.toHaveProperty("path");
});

test("every provider gets the two fields, and its other fields stay", async () => {
  const call = await rig("claude", "/v1/messages");
  reply = () => json({ type: "error", error: { type: "invalid_request_error", message: "messages: bad shape" } }, 400);
  await call({ method: "POST", body: JSON.stringify({ model: "claude-fixture", max_tokens: 8, messages: [] }) });
  const line = lastLine();
  expect(line).toMatchObject({ provider: "claude", status: "upstream_error", http: 400, method: "POST", path: `/${APP}/v1/messages`, upstream: { type: "invalid_request_error", message: "messages: bad shape" } });
  expect(line.tap).toBeTypeOf("string");
});
