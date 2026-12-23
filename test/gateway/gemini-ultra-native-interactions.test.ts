import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { GEMINI_INTERACTIONS_URL } from "../../src/gateway/gemini-interactions.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

class CapturingStore extends MemoryGatewayStore {
  written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const sse = (events: unknown[], status = 200): Response =>
  new Response(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status, headers: { "content-type": "text/event-stream" } });

const NATIVE_FRAMES = [
  { event_type: "interaction.created", interaction: { id: "ix-1" } },
  { event_type: "step.start", index: 0, step: { type: "model_output" } },
  { event_type: "step.delta", index: 0, delta: { type: "text", text: "hi there" } },
  { event_type: "step.stop", index: 0 },
  { event_type: "interaction.completed", interaction: { id: "ix-1", status: "completed", usage: { total_input_tokens: 21, total_output_tokens: 5, total_thought_tokens: 3 } } },
];

const NATIVE_BODY = JSON.stringify({
  model: "gemini-4-neon",
  input: [{ type: "user_input", content: [{ type: "text", text: "say hi" }] }],
  stream: true,
  store: false,
});

async function rig(routes: Record<string, "antigravity" | "google-ai-plan">, route: "antigravity" | "google-ai-plan", answer: (who: string, url: string) => Response) {
  const store = new CapturingStore();
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool", route }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-12-01T00:00:00.000Z" });
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const calls: Array<{ url: string; auth: string; body: string; headers: Headers }> = [];
  const deps: GatewayDeps = {
    store,
    ledger,
    creds: {
      get: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, geminiRoute: routes[identity] ?? "antigravity", ...(routes[identity] === "google-ai-plan" ? {} : { projectId: `proj-${identity}` }) }),
      refreshAfter401: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`, geminiRoute: routes[identity] ?? "antigravity" }),
      geminiRouteOf: async (identity) => routes[identity] ?? "antigravity",
    },
    usageFor: async () => ({ status: "unavailable", windows: [], quotaUnknown: true, error: "unknown", capturedAt: "2026-12-01T00:00:00.000Z" }),
    poolMembers: async () => Object.keys(routes),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const auth = h.get("authorization") ?? "";
      const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? "");
      calls.push({ url: String(url), auth, body, headers: h });
      return answer(/tok-(.+?)-SYNTHETIC/.exec(auth)?.[1] ?? "?", String(url));
    }) as unknown as typeof fetch,
    now: () => new Date("2026-12-12T00:00:00.000Z"),
    metrics: noopMetrics,
    log: () => undefined,
  };
  const hono = createGatewayApp(deps);
  /** The calls to the Interactions endpoint only (the gateway also reads the model catalogue for its own checks). */
  const interactionCalls = () => calls.filter((c) => c.url === GEMINI_INTERACTIONS_URL);
  const post = (path: string, body = NATIVE_BODY) =>
    hono.request(`/gem${path}`, { method: "POST", headers: { "x-goog-api-key": t.token, "content-type": "application/json", "user-agent": "opencode/2.5.1" }, body });
  const rows = async () => {
    await ledger.flush();
    return store.written;
  };
  return { post, get calls() { return interactionCalls(); }, all: calls, rows };
}

describe("native Interactions API on a google-ai-plan app (OpenCode, Gemini 4 models)", () => {
  test("POST /v1beta/interactions is forwarded as sent to the per-user-quota URL with the member token, and the SSE passes through", async () => {
    const r = await rig({ "ultra-1": "google-ai-plan" }, "google-ai-plan", () => sse(NATIVE_FRAMES));
    const res = await r.post("/v1beta/interactions");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain('"event_type":"step.delta"');
    expect(text).toContain("hi there");
    expect(r.calls).toHaveLength(1);
    expect(r.all[0]!.url).toBe(GEMINI_INTERACTIONS_URL);
    expect(r.all[0]!.auth).toBe("Bearer tok-ultra-1-SYNTHETIC_FIXTURE");
    expect(r.all[0]!.headers.get("x-goog-api-key")).toBeNull();
    expect(JSON.parse(r.all[0]!.body)).toEqual({ ...JSON.parse(NATIVE_BODY), generation_config: { thinking_summaries: "auto" } });
  });

  test("thought summaries are asked for only when the client names no value", async () => {
    const send = async (generation_config?: unknown) => {
      const r = await rig({ "ultra-1": "google-ai-plan" }, "google-ai-plan", () => sse(NATIVE_FRAMES));
      await (await r.post("/v1beta/interactions", JSON.stringify({ ...JSON.parse(NATIVE_BODY), ...(generation_config === undefined ? {} : { generation_config }) }))).text();
      return JSON.parse(r.all[0]!.body).generation_config;
    };
    expect(await send({ max_output_tokens: 100 })).toEqual({ max_output_tokens: 100, thinking_summaries: "auto" });
    expect(await send({ thinking_level: "high" })).toEqual({ thinking_level: "high", thinking_summaries: "auto" });
    expect(await send({ thinking_summaries: "none" })).toEqual({ thinking_summaries: "none" });
    expect(await send({ thinking_summaries: "auto", thinking_level: "low" })).toEqual({ thinking_summaries: "auto", thinking_level: "low" });
  });

  test("usage and model are metered from the Interactions frames", async () => {
    const r = await rig({ "ultra-1": "google-ai-plan" }, "google-ai-plan", () => sse(NATIVE_FRAMES));
    await (await r.post("/v1beta/interactions")).text();
    const rows = await r.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identity: "ultra-1", status: "ok", model: "gemini-4-neon", inputTokens: 21, outputTokens: 8 });
  });

  test("a non-streaming call (JSON answer) passes through and is metered", async () => {
    const answerBody = { id: "ix-2", status: "completed", usage: { total_input_tokens: 9, total_output_tokens: 2 }, steps: [] };
    const r = await rig({ "ultra-1": "google-ai-plan" }, "google-ai-plan", () => new Response(JSON.stringify(answerBody), { status: 200, headers: { "content-type": "application/json" } }));
    const res = await r.post("/v1beta/interactions", JSON.stringify({ model: "gemini-flash-lite-latest", input: "title", stream: false, store: false }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(answerBody);
    expect((await r.rows())[0]).toMatchObject({ status: "ok", model: "gemini-flash-lite-latest", inputTokens: 9, outputTokens: 2 });
  });

  test("a short 429 on one member fails over to the next member", async () => {
    const r = await rig({ "ultra-1": "google-ai-plan", "ultra-2": "google-ai-plan" }, "google-ai-plan", (who) =>
      who === "ultra-1"
        ? new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateInteractionsPer30Days" }] }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3600s" }] } }), { status: 429, headers: { "content-type": "application/json" } })
        : sse(NATIVE_FRAMES));
    const res = await r.post("/v1beta/interactions");
    expect(res.status).toBe(200);
    await res.text();
    expect(r.calls.map((c) => c.auth)).toEqual(["Bearer tok-ultra-1-SYNTHETIC_FIXTURE", "Bearer tok-ultra-2-SYNTHETIC_FIXTURE"]);
  });

  test("every member exhausted gives the native quota refusal (429) and no member is called twice", async () => {
    const exhausted = () => new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateInteractionsPer30Days" }] }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3600s" }] } }), { status: 429, headers: { "content-type": "application/json" } });
    const r = await rig({ "ultra-1": "google-ai-plan", "ultra-2": "google-ai-plan" }, "google-ai-plan", exhausted);
    const res = await r.post("/v1beta/interactions");
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("RESOURCE_EXHAUSTED");
    expect(r.calls).toHaveLength(2);
  });

  test("an antigravity-route app does not serve /interactions and makes no upstream call", async () => {
    const r = await rig({ "ag-1": "antigravity" }, "antigravity", () => sse(NATIVE_FRAMES));
    const res = await r.post("/v1beta/interactions");
    expect([403, 404, 501]).toContain(res.status);
    expect(r.all).toEqual([]);
  });

  test("a body that is not one JSON object is refused with 400 and no upstream call", async () => {
    const r = await rig({ "ultra-1": "google-ai-plan" }, "google-ai-plan", () => sse(NATIVE_FRAMES));
    const res = await r.post("/v1beta/interactions", "not json");
    expect(res.status).toBe(400);
    expect(r.all).toEqual([]);
  });
});
