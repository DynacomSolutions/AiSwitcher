import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp, REPLAY_LIMIT_BYTES, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { estimateCost } from "../../src/gateway/usage.ts";

// Z.ai serves OpenAI and Anthropic with one key. The gateway forwards by app: the app's style picks the upstream base, the
// usage tap and the error shape. The request path never picks them. glm-acp-agent 1.18.0 sends `POST <base>/chat/completions`
// (no /v1) to the base URL of an openai-style app, so the app base passes through as it is.
const NOW = new Date("2026-11-29T10:00:00.000Z");
const OPENAI_BASE = "https://api.z.ai/api/coding/paas/v4";
const ANTHROPIC_BASE = "https://api.z.ai/api/anthropic";

class RecordingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const app = (name: string, style: GatewayApp["style"]): GatewayApp => ({
  name,
  owner: "o",
  namespace: "ns",
  provider: "zai",
  style,
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
});

const sseChunk = (d: unknown): string => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`;
const OPENAI_SSE = [
  sseChunk({ id: "c1", model: "glm-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] }),
  sseChunk({ id: "c1", model: "glm-fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 21, completion_tokens: 8 } }),
  sseChunk("[DONE]"),
].join("");
const OPENAI_JSON = JSON.stringify({ id: "c2", object: "chat.completion", model: "glm-fixture", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
const ANTHROPIC_JSON = JSON.stringify({ type: "message", model: "glm-fixture", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 12, output_tokens: 34 } });
const ANTHROPIC_NOT_FOUND = JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Not Found" } });

let store: RecordingStore;
let ledger: LedgerBuffer;
let urls: string[];
let reply: (body: RequestInit["body"]) => Response | Promise<Response>;
let deps: GatewayDeps;
let tokens: Record<string, string>;
let origInfo: typeof console.info;

async function addApp(a: GatewayApp): Promise<void> {
  await store.putApp(a);
  const t = generateToken();
  await store.addToken({ app: a.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  tokens[a.name] = t.token;
}

beforeEach(() => {
  store = new RecordingStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  urls = [];
  tokens = {};
  origInfo = console.info;
  console.info = () => {};
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, member: string) => ({ identity: member, accessToken: "SYNTHETIC_FIXTURE-zai-key-0001" }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return reply(init?.body);
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: () => {},
  };
});

afterEach(async () => {
  console.info = origInfo;
  await ledger.close();
});

async function call(name: string, method: string, path: string, body?: unknown): Promise<Response> {
  const res = await createGatewayApp(deps).request(`http://gw.test/${name}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { authorization: `Bearer ${tokens[name]}` } });
  const bytes = await res.arrayBuffer();
  return new Response(bytes, { status: res.status, headers: res.headers });
}
const post = (name: string, path: string, body: unknown): Promise<Response> => call(name, "POST", path, body);
const rows = async (): Promise<UsageRow[]> => {
  await ledger.flush();
  return store.written;
};

describe("zai routes by app style", () => {
  test("chat paths are plain pass-through: no route picks the upstream by path", () => {
    for (const style of ["openai", "anthropic"] as const) {
      for (const path of ["/chat/completions", "/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens", "/Chat/Completions", "/%63hat/completions", "/chat/completions;x"]) {
        expect(routeFor("zai", style, "POST", path), `${style} ${path}`).toBeUndefined();
      }
    }
  });

  test("both styles list the models at the one vendor path (the OpenAI-compatible base)", () => {
    for (const style of ["anthropic", "openai"] as const) {
      for (const path of ["/models", "/v1/models"]) expect(routeFor("zai", style, "GET", path)).toMatchObject({ kind: "upstream", url: `${OPENAI_BASE}/models`, models: "list" });
      expect(routeFor("zai", style, "GET", "/models/glm-fixture")).toMatchObject({ kind: "upstream", url: `${OPENAI_BASE}/models/glm-fixture`, models: "one" });
      expect(routeFor("zai", style, "GET", "/v1/models/glm-fixture")).toMatchObject({ kind: "upstream", url: `${OPENAI_BASE}/models/glm-fixture`, models: "one" });
    }
  });

  test("an Anthropic-style zai app: GET /models and /v1/models reach the vendor model list with the app's own upstream key, and the list is the vendor's", async () => {
    await addApp(app("zai-anthropic", "anthropic"));
    const sent: { url: string; authorization: string | null }[] = [];
    deps = {
      ...deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, authorization: new Headers(init?.headers).get("authorization") });
        return Response.json({ object: "list", data: [{ id: "glm-fixture-a" }, { id: "glm-fixture-b" }] });
      }) as typeof fetch,
    };
    for (const path of ["/models", "/v1/models"]) {
      const res = await createGatewayApp(deps).request(`http://gw.test/zai-anthropic${path}`, { headers: { authorization: `Bearer ${tokens["zai-anthropic"]}`, "anthropic-version": "2023-06-01" } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual(["glm-fixture-a", "glm-fixture-b"]);
    }
    // The second read is answered by the list cache: one upstream call for both paths.
    expect(sent.map((s) => s.url)).toEqual([`${OPENAI_BASE}/models`]);
    expect(sent.every((s) => s.authorization === "Bearer SYNTHETIC_FIXTURE-zai-key-0001")).toBe(true);
    // The gateway token of the app never goes upstream.
    expect(sent.some((s) => s.authorization?.includes(tokens["zai-anthropic"]!))).toBe(false);
  });

  test("the Anthropic-style app keeps its Claude routes; both styles keep the monitor account calls", () => {
    expect(routeFor("zai", "anthropic", "GET", "/api/oauth/usage")).toEqual({ kind: "serve", name: "claude-style-usage" });
    expect(routeFor("zai", "anthropic", "GET", "/api/oauth/profile")).toEqual({ kind: "serve", name: "claude-style-profile" });
    expect(routeFor("zai", "openai", "GET", "/api/oauth/usage")).toEqual({ kind: "deny", status: 404 });
    for (const style of ["openai", "anthropic"] as const) {
      expect(routeFor("zai", style, "GET", "/api/monitor/usage/quota/limit")).toEqual({ kind: "account", op: "forward", url: "https://api.z.ai/api/monitor/usage/quota/limit" });
    }
  });
});

describe("an OpenAI-style zai app", () => {
  test("POST /chat/completions goes to the OpenAI base; SSE passes through unchanged and the openai-chat tap records usage", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
    const res = await post("t3-zai-pool", "/chat/completions", { model: "glm-5.4", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
    expect(await res.text()).toBe(OPENAI_SSE);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ app: "t3-zai-pool", provider: "zai", status: "ok", httpStatus: 200, streamed: true, inputTokens: 21, outputTokens: 8, stopReason: "stop" });
  });

  test("a JSON chat answer passes through and the openai-chat tap reads its usage", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    reply = () => new Response(OPENAI_JSON, { headers: { "content-type": "application/json" } });
    const res = await post("t3-zai-pool", "/chat/completions", { model: "glm-5.4", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
    expect(await res.text()).toBe(OPENAI_JSON);
    expect((await rows())[0]).toMatchObject({ status: "ok", streamed: false, inputTokens: 5, outputTokens: 7, stopReason: "stop" });
  });

  test("POST /v1/chat/completions is not rewritten: it goes under the app base as the client wrote it", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
    await post("t3-zai-pool", "/v1/chat/completions", { model: "glm-5.4", stream: true, messages: [] });
    expect(urls).toEqual([`${OPENAI_BASE}/v1/chat/completions`]);
  });

  test("an error answer has the OpenAI shape", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    const res = await createGatewayApp(deps).request("http://gw.test/t3-zai-pool/chat/completions", { method: "POST", body: "{}", headers: { authorization: "Bearer SYNTHETIC_FIXTURE-bad-token" } });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { type?: string; error: { type: string; code: string | null } };
    expect(body.type).toBeUndefined();
    expect(body.error.type).toBeDefined();
    expect(body.error.code).toBe("invalid_api_key");
  });
});

describe("an Anthropic-style zai app", () => {
  test.each(["claude-opus-5", "claude-sonnet-5-5", "claude-haiku-4-5-20260101"])("forwards the supported alias %s to Z.ai", async (model) => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => Response.json({});
    const res = await post("agents-zai", "/v1/messages", { model, messages: [] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
  });

  test.each([
    "claude-3-5-haiku-20241022",
    "claude-3-7-sonnet-20250219",
    "claude-3-opus-20240229",
    "claude-sonnet-4-5-latest",
    "claude-3-5-haiku-latest",
    "claude-opus-4-5@20251101",
    "claude-sonnet-4.5",
    "claude-opus-4-6-thinking",
    "claude-sonnet-4-5[1m]",
    "claude-fable-5",
    "claude-sonnet-unknown",
  ])("forwards %s unchanged, records the session at the served model price and labels the row with the served model", async (model) => {
    await addApp(app("agents-zai", "anthropic"));
    const sessionKey = "SYNTHETIC_FIXTURE-zai-session";
    const body = { model, messages: [], metadata: { user_id: JSON.stringify({ session_id: sessionKey }) } };
    reply = async (sent) => {
      expect(await new Response(sent).text()).toBe(JSON.stringify(body));
      return Response.json({ type: "message", usage: { input_tokens: 12, output_tokens: 34 } });
    };
    const res = await post("agents-zai", "/v1/messages", body);
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
    const recorded = await rows();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ identity: "a", sessionKey, model: "glm-5.3-flash", requestedModel: model, status: "ok", inputTokens: 12, outputTokens: 34 });
    const expectedCost = estimateCost("zai", { model: "glm-5.3-flash", inputTokens: 12, outputTokens: 34, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(expectedCost).toBeGreaterThan(0);
    expect(recorded[0]?.estCostUsd).toBeCloseTo(expectedCost!, 12);
  });

  test("a bare alias and an error row also carry the served model", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => Response.json({ type: "message", model: "sonnet", usage: { input_tokens: 1, output_tokens: 1 } });
    expect((await post("agents-zai", "/v1/messages", { model: "sonnet", messages: [] })).status).toBe(200);
    reply = () => new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "x" } }), { status: 500, headers: { "content-type": "application/json" } });
    expect((await post("agents-zai", "/v1/messages", { model: "claude-haiku-4-5", messages: [] })).status).toBe(500);
    const recorded = await rows();
    expect(recorded.map((r) => [r.model, r.requestedModel, r.status])).toEqual([["glm-5.3-flash", "sonnet", "ok"], ["glm-5.3-flash", "claude-haiku-4-5", expect.any(String)]]);
  });

  test("the console usage view (admin /usage/models) shows the GLM model, never the Claude name", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => Response.json({ type: "message", model: "claude-haiku-4-5", usage: { input_tokens: 12, output_tokens: 34 } });
    expect((await post("agents-zai", "/v1/messages", { model: "claude-haiku-4-5", messages: [] })).status).toBe(200);
    await rows();
    const adminToken = "SYNTHETIC_FIXTURE-admin-token-0001";
    const admin = createAdminApp({ store, adminToken, now: () => NOW });
    const res = await admin.request("http://admin.test/usage/models?days=1&provider=zai", { headers: { authorization: `Bearer ${adminToken}` } });
    const view = (await res.json()) as { models: Array<{ model: string | null }> };
    expect(view.models.map((m) => m.model)).toEqual(["glm-5.3-flash"]);
  });

  test("streams a body larger than the replay limit to Z.ai", async () => {
    await addApp(app("agents-zai", "anthropic"));
    const encoder = new TextEncoder();
    const start = encoder.encode('{"model":"claude-sonnet-4-5-latest","messages":[{"role":"user","content":"');
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    const end = encoder.encode('"}]}');
    const chunkCount = Math.ceil(REPLAY_LIMIT_BYTES / chunk.length);
    let remaining = chunkCount;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(start);
      },
      pull(controller) {
        if (remaining > 0) {
          controller.enqueue(chunk);
          remaining--;
        } else {
          controller.enqueue(end);
          controller.close();
        }
      },
    });
    reply = async (sent) => {
      expect(sent).toBeInstanceOf(ReadableStream);
      const reader = (sent as ReadableStream<Uint8Array>).getReader();
      let bytes = 0;
      for (let part = await reader.read(); !part.done; part = await reader.read()) bytes += part.value.length;
      expect(bytes).toBe(start.length + chunkCount * chunk.length + end.length);
      return Response.json({});
    };
    const res = await createGatewayApp(deps).request("http://gw.test/agents-zai/v1/messages", {
      method: "POST",
      body,
      headers: { authorization: `Bearer ${tokens["agents-zai"]}` },
    });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
    await res.arrayBuffer();
  });

  test("POST /v1/messages goes to the Anthropic base with the anthropic tap", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => new Response(ANTHROPIC_JSON, { headers: { "content-type": "application/json" } });
    const res = await post("agents-zai", "/v1/messages", { model: "glm-fixture", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
    expect(await res.text()).toBe(ANTHROPIC_JSON);
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: "ok", inputTokens: 12, outputTokens: 34, stopReason: "end_turn" });
  });

  for (const path of ["/chat/completions", "/v1/chat/completions", "/Chat/Completions", "/%63hat/completions"]) {
    test(`POST ${path} is no longer sent to the OpenAI base: the Anthropic base gets it and its answer passes through`, async () => {
      await addApp(app("agents-zai", "anthropic"));
      reply = () => new Response(ANTHROPIC_NOT_FOUND, { status: 404, headers: { "content-type": "application/json" } });
      const res = await post("agents-zai", path, { model: "glm-5.4", stream: true, messages: [{ role: "user", content: "hi" }] });
      expect(urls).toEqual([`${ANTHROPIC_BASE}${path}`]);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(ANTHROPIC_NOT_FOUND);
      expect((await rows())[0]).toMatchObject({ status: "upstream_error", httpStatus: 404, inputTokens: 0, outputTokens: 0 });
    });
  }

  test("the usage tap follows the app style: an OpenAI stream on the Anthropic-style app records no OpenAI usage", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
    const res = await post("agents-zai", "/chat/completions", { model: "glm-5.4", stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/chat/completions`]);
    // An OpenAI SSE stream on an Anthropic-style app never emits Anthropic `message_stop`, so it is recorded as incomplete_stream with zero usage.
    expect((await rows())[0]).toMatchObject({ status: "incomplete_stream", streamed: true, inputTokens: 0, outputTokens: 0 });
  });

  test("an error answer has the Anthropic shape", async () => {
    await addApp(app("agents-zai", "anthropic"));
    const res = await createGatewayApp(deps).request("http://gw.test/agents-zai/chat/completions", { method: "POST", body: "{}", headers: { authorization: "Bearer SYNTHETIC_FIXTURE-bad-token" } });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { type?: string; error: { type: string } };
    expect(body.type).toBe("error");
    expect(body.error.type).toBeDefined();
  });
});

describe("an HTTP 200 Z.ai error envelope on an inference request", () => {
  const ENVELOPE = JSON.stringify({ code: 404, msg: "Not found", success: false });
  const envelopeReply = (): Response => new Response(ENVELOPE, { headers: { "content-type": "application/json" } });

  test("a Chat Completions POST on an Anthropic-style app reaches the Anthropic base, the mismatch the live logs showed", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = envelopeReply;
    await post("agents-zai", "/chat/completions", { model: "glm-5.2", stream: true, messages: [] });
    expect(urls).toEqual([`${ANTHROPIC_BASE}/chat/completions`]);
  });

  test("the envelope is a failed request with its real code, the session and the serving account, and the client gets an error", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = envelopeReply;
    const sessionKey = "SYNTHETIC_FIXTURE-zai-session";
    const res = await createGatewayApp(deps).request("http://gw.test/agents-zai/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [], prompt_cache_key: sessionKey }),
      headers: { authorization: `Bearer ${tokens["agents-zai"]}` },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_error_envelope");
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(body.type).toBe("error");
    expect(body.error.message).toContain("code 404");
    expect(body.error.message).toContain("OpenAI-style Z.ai app");
    const r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: "upstream_error", httpStatus: 404, identity: "a", sessionKey, model: "glm-5.2" });
  });

  test("an OpenAI-style app gets the OpenAI error shape and no Anthropic hint", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    reply = () => new Response(JSON.stringify({ code: 1305, msg: "busy", success: false }), { headers: { "content-type": "application/json" } });
    const res = await post("t3-zai-pool", "/chat/completions", { model: "glm-5.2", messages: [] });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { type?: string; error: { message: string } };
    expect(body.type).toBeUndefined();
    expect(body.error.message).toContain("code 1305");
    expect(body.error.message).not.toContain("OpenAI-style Z.ai app");
    expect((await rows())[0]).toMatchObject({ status: "upstream_error", httpStatus: 502 });
  });

  test("a real JSON answer and an event stream are never taken for an envelope", async () => {
    await addApp(app("t3-zai-pool", "openai"));
    reply = () => new Response(OPENAI_JSON, { headers: { "content-type": "application/json" } });
    expect((await post("t3-zai-pool", "/chat/completions", { model: "glm-5.2", messages: [] })).status).toBe(200);
    reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
    const res = await post("t3-zai-pool", "/chat/completions", { model: "glm-5.2", stream: true, messages: [] });
    expect(await res.text()).toBe(OPENAI_SSE);
    expect((await rows()).map((x) => x.status)).toEqual(["ok", "ok"]);
  });

  test("a model list answer is not touched", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = envelopeReply;
    const res = await call("agents-zai", "GET", "/models");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ENVELOPE);
  });
});
