import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { extractToken } from "../../src/gateway/auth.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../../src/identities/gemini-oauth.ts";
import { geminiUserAgent, pinGeminiUserAgent, resetGeminiUserAgentPin } from "../../src/gateway/gemini-ua.ts";
import {
  geminiRefusalLog,
  geminiCapacityRetrySecs,
  modelQuotaRows,
  geminiQuotaExhausted,
  geminiQuotaResetAt,
  isGeminiSuspension,
  mapAvailableModels,
  mapGeminiError,
  parseGeminiListPath,
  parseGeminiPath,
  parseGoogleDuration,
  unwrapJsonText,
  unwrapSseStream,
  upstreamQuery,
  wrapCountTokens,
  wrapGenerate,
} from "../../src/gateway/gemini-wire.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { CredentialCache, GatewayCredentialError, geminiExcluded, geminiPoolMemberNames, loadRegistryFor, loginCommand } from "../../src/gateway/credentials.ts";
import { memberDir } from "../../src/identities/gateway-members.ts";
import { GeminiLoginError, type GeminiClient } from "../../src/identities/gemini-oauth.ts";
import { geminiFingerprint, geminiGrantPath, readGeminiBlocked, readGeminiGrant, readGeminiRevoked, writeGeminiGrant, type GeminiGrant } from "../../src/identities/gemini-grant.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { runModelsCheck } from "../../src/gateway/models-check.ts";
import { routeFor } from "../../src/gateway/routes.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
import { UsageTap } from "../../src/gateway/usage.ts";

const NOW = new Date("2026-11-29T08:00:00.000Z");
const PROJECT = "SYNTHETIC_FIXTURE-gemini-project-0001";
const enc = new TextEncoder();
const dec = new TextDecoder();

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const event = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
const wrapped = (response: unknown): string => event({ response, traceId: "SYNTHETIC_FIXTURE-trace" });
const chunk = (text: string, extra: Record<string, unknown> = {}) => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, ...extra }], modelVersion: "gemini-synthetic-1" });
const usage = { promptTokenCount: 100, candidatesTokenCount: 20, cachedContentTokenCount: 40, thoughtsTokenCount: 5, totalTokenCount: 125 };

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

function streamOf(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      c.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

describe("gemini wire: paths and envelope", () => {
  test("model calls and lists are told apart", () => {
    expect(parseGeminiPath("/v1beta/models/gemini-x:streamGenerateContent")).toEqual({ model: "gemini-x", method: "streamGenerateContent" });
    expect(parseGeminiPath("/v1/models/models%2Fgemini-x:generateContent")).toBeUndefined();
    expect(parseGeminiPath("/models/gemini-x:countTokens")).toEqual({ model: "gemini-x", method: "countTokens" });
    expect(parseGeminiPath("/v1/models/models%2Fgemini-x:countTokens")).toBeUndefined();
    expect(parseGeminiListPath("/v1beta/models/models%2Fgemini-x")).toBeUndefined();
    expect(parseGeminiPath("/v1beta/tunedModels/x:generateContent")).toBeUndefined();
    expect(parseGeminiPath("/v1beta/models/x:embedContent")).toBeUndefined();
    expect(parseGeminiListPath("/v1beta/models")).toEqual({ id: "" });
    expect(parseGeminiListPath("/models/gemini-x")).toEqual({ id: "gemini-x" });
    expect(parseGeminiListPath("/v1beta/models/gemini-x:generateContent")).toBeUndefined();
  });

  test("the envelope holds project, request id, model, client body and nothing else of the client", () => {
    const client = enc.encode('{"contents":[{"role":"user","parts":[{"text":"hi é"}]}],"generationConfig":{"temperature":0.2}}');
    const out = wrapGenerate("gemini-x", PROJECT, client, "agent/id/1/id/1");
    expect(out).toBeDefined();
    const parsed = JSON.parse(dec.decode(out!));
    expect(parsed).toEqual({
      project: PROJECT,
      requestId: "agent/id/1/id/1",
      model: "gemini-x",
      request: JSON.parse(dec.decode(client)),
    });
    expect(wrapGenerate("m", PROJECT, enc.encode("[1]"))).toBeUndefined();
    expect(wrapGenerate("m", PROJECT, enc.encode("not json"))).toBeUndefined();
    expect(wrapGenerate("m", PROJECT, enc.encode(" \n{}\n "))).toBeDefined();
    expect(wrapGenerate("m", PROJECT, enc.encode("{"))).toBeUndefined();
    expect(wrapGenerate("m", PROJECT, enc.encode(' {"a":1}\n'))).toBeDefined();
    expect(wrapGenerate("m", PROJECT, new Uint8Array([0x7b, 0xff, 0x7d]))).toBeUndefined();
  });

  test("a body that injects envelope keys is refused: it is not one JSON object", () => {
    const contents = '"contents":[{"role":"user","parts":[{"text":"hi"}]}]';
    const injected = `{${contents}},"model":"not-allowed-model","project":"SYNTHETIC_FIXTURE-other","enabledCreditTypes":["GOOGLE_ONE_AI"],"request":{${contents}}`;
    expect(wrapGenerate("gemini-x", PROJECT, enc.encode(injected))).toBeUndefined();
    // A valid object that names envelope keys loses them: the envelope itself is built from the path and the grant, and the upstream may read these keys inside `request` too.
    const sneaky = enc.encode(JSON.stringify({ contents: [], model: "not-allowed-model", project: "SYNTHETIC_FIXTURE-other", enabledCreditTypes: ["GOOGLE_ONE_AI"], request: { x: 1 } }));
    const out = JSON.parse(dec.decode(wrapGenerate("gemini-x", PROJECT, sneaky)!)) as Record<string, unknown>;
    expect(Object.keys(out).sort()).toEqual(["model", "project", "request", "requestId"]);
    expect(out).toMatchObject({ model: "gemini-x", project: PROJECT });
    expect(out).not.toHaveProperty("enabledCreditTypes");
    expect(out.request).toEqual({ contents: [], request: { x: 1 } });
  });

  test("a generated request id has the Antigravity shape", () => {
    const out = JSON.parse(dec.decode(wrapGenerate("m", PROJECT, enc.encode("{}"))!)) as { requestId: string };
    expect(out.requestId).toMatch(/^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/);
  });

  test("count tokens takes contents from either body form", () => {
    const direct = JSON.parse(dec.decode(wrapCountTokens("m", enc.encode('{"contents":[{"parts":[{"text":"a"}]}]}'))!));
    expect(direct).toEqual({ request: { model: "models/m", contents: [{ parts: [{ text: "a" }] }] } });
    const nested = JSON.parse(dec.decode(wrapCountTokens("m", enc.encode('{"generateContentRequest":{"contents":[1]}}'))!));
    expect(nested.request.contents).toEqual([1]);
    expect(wrapCountTokens("m", enc.encode("{}"))).toBeUndefined();
  });

  test("only alt=sse of a streamed call goes upstream, never a key", () => {
    expect(upstreamQuery("?alt=sse&key=SYNTHETIC_FIXTURE-k", "streamGenerateContent")).toBe("?alt=sse");
    expect(upstreamQuery("?alt=sse", "generateContent")).toBe("");
    expect(upstreamQuery("?alt=json", "streamGenerateContent")).toBe("");
  });

  test("x-goog-api-key carries a gateway token", () => {
    const t = generateToken().token;
    expect(extractToken(new Request("http://x/app/v1beta/models", { headers: { "x-goog-api-key": t } }), "app")).toBe(t);
  });
});

describe("gemini wire: answers", () => {
  test("a non-streamed answer loses its envelope; a body without one is kept", () => {
    expect(JSON.parse(unwrapJsonText(JSON.stringify({ response: chunk("a"), traceId: "t", remainingCredits: [] })))).toEqual(chunk("a"));
    expect(unwrapJsonText('{"totalTokens":3}')).toBe('{"totalTokens":3}');
    expect(unwrapJsonText("not json")).toBe("not json");
  });

  test("a stream is unwrapped event by event, whatever the chunk boundaries", async () => {
    const wire = `: ping\n\n${wrapped(chunk("héllo €"))}${wrapped({ ...chunk("two"), usageMetadata: usage })}${event({ error: { code: 429, message: "x" } })}`;
    const expected = `: ping\n\n${event(chunk("héllo €"))}${event({ ...chunk("two"), usageMetadata: usage })}${event({ error: { code: 429, message: "x" } })}`;
    const bytes = enc.encode(wire);
    for (const size of [1, 2, 3, 5, 7, 64, bytes.length]) {
      expect(await readAll(unwrapSseStream(streamOf(bytes, size)))).toBe(expected);
    }
  });

  test("CRLF lines and a last line without a newline are handled", async () => {
    const wire = `data: ${JSON.stringify({ response: { a: 1 } })}\r\n\r\ndata: ${JSON.stringify({ response: { b: 2 } })}`;
    expect(await readAll(unwrapSseStream(streamOf(enc.encode(wire), 4)))).toBe('data: {"a":1}\r\n\r\ndata: {"b":2}');
  });

  test("the stream keeps streaming: the first event leaves before the upstream ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const upstream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(enc.encode(wrapped(chunk("first"))));
        await gate;
        c.enqueue(enc.encode(wrapped(chunk("second"))));
        c.close();
      },
    });
    const reader = unwrapSseStream(upstream).getReader();
    const first = await reader.read();
    expect(dec.decode(first.value)).toBe(event(chunk("first")));
    release();
    const rest = await reader.read();
    expect(dec.decode(rest.value)).toBe(event(chunk("second")));
    expect((await reader.read()).done).toBe(true);
  });

  test("bare CR line ends are lines too, also when a CRLF is split between chunks", async () => {
    const wire = `: ping\r${wrapped(chunk("a")).replace(/\n/g, "\r")}data: ${JSON.stringify({ response: { b: 2 } })}\r\n\r\ndata: ${JSON.stringify({ response: { c: 3 } })}\r`;
    const expected = `: ping\r${event(chunk("a")).replace(/\n/g, "\r")}data: {"b":2}\r\n\r\ndata: {"c":3}\r`;
    const bytes = enc.encode(wire);
    for (const size of [1, 2, 3, 7, 64, bytes.length]) {
      expect(await readAll(unwrapSseStream(streamOf(bytes, size)))).toBe(expected);
    }
  });

  test("an event past the cap ends the stream with an SSE error event, logs once, and holds no more memory", async () => {
    let pulled = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(new Uint8Array(1024).fill(0x61));
      },
    });
    let logged = 0;
    const out = await readAll(unwrapSseStream(huge, { maxEventBytes: 4096, onTooLarge: () => logged++ }));
    expect(out).toMatch(/^event: error\ndata: /);
    const data = JSON.parse(out.split("data: ")[1]!) as { error: { code: number; message: string } };
    expect(data.error).toMatchObject({ code: 502, message: expect.stringContaining("too large") });
    expect(logged).toBe(1);
    expect(pulled).toBeLessThan(64);
  });
});

describe("gemini wire: errors", () => {
  const body = (status: number, reason: string, message = "m") => enc.encode(JSON.stringify({ error: { code: status, message, status: "X", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } }));

  test("a suspension is a hard error with a plain message", () => {
    expect(isGeminiSuspension(403, body(403, "TOS_VIOLATION"))).toBe(true);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"Google has suspended Antigravity access"}}'))).toBe(true);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"other precondition"}}'))).toBe(false);
    // "disabled" and "violat" alone are no suspension: a model switched off for a project tier is an ordinary refusal.
    const tier = enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"This model is disabled for your project tier"}}');
    expect(isGeminiSuspension(412, tier)).toBe(false);
    expect(mapGeminiError(412, tier)).toEqual({ body: dec.decode(tier), suspended: false });
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"policy violation in the request"}}'))).toBe(false);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"x","details":[{"reason":"TOS_VIOLATION"}]}}'))).toBe(true);
    expect(isGeminiSuspension(403, body(403, "OTHER"))).toBe(false);
    expect(isGeminiSuspension(429, body(429, "TOS_VIOLATION"))).toBe(false);
    const mapped = mapGeminiError(403, body(403, "TOS_VIOLATION"));
    expect(mapped.suspended).toBe(true);
    expect((JSON.parse(mapped.body) as { error: { message: string; code: number } }).error).toMatchObject({ code: 403, message: expect.stringContaining("AIS gateway: Google has suspended") });
  });

  test("a Google error body stays as it is, so a client still reads RetryInfo", () => {
    const raw = { error: { code: 429, message: "Resource has been exhausted", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] } };
    const mapped = mapGeminiError(429, enc.encode(JSON.stringify(raw)));
    expect(JSON.parse(mapped.body)).toEqual(raw);
    expect(mapped.suspended).toBe(false);
  });

  test("an answer that is not a Google error becomes one, with the upstream status", () => {
    const html = JSON.parse(mapGeminiError(502, enc.encode("<html>bad gateway</html>")).body) as { error: { code: number; message: string; status: string } };
    expect(html.error).toMatchObject({ code: 502, status: "UNKNOWN" });
    expect(html.error.message).toContain("AIS gateway:");
    expect(html.error.message).not.toContain("html");
  });

  test("a long quota refusal and its reset are read from ErrorInfo", () => {
    const quota = enc.encode(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "1h2m3s" } }] } }));
    expect(geminiQuotaExhausted(quota)).toBe(true);
    expect(geminiQuotaResetAt(quota, 1_000_000)).toBe(1000 + 3723);
    expect(geminiQuotaExhausted(enc.encode(JSON.stringify({ error: { details: [{ "@type": "RetryInfo", retryDelay: "3s" }] } })))).toBe(false);
    expect(parseGoogleDuration("3600s")).toBe(3600);
    expect(parseGoogleDuration("1.5s")).toBe(1.5);
    expect(parseGoogleDuration("soon")).toBeUndefined();
  });
});

describe("gemini wire: model list", () => {
  test("fetchAvailableModels becomes the public list shape; a model's quota rides as aisQuota", () => {
    const out = mapAvailableModels({ models: { "gemini-a": { displayName: "Model A", quotaInfo: { remainingFraction: 0.5 } }, other: { modelName: "model-b" }, bad: 3 } });
    expect(out?.models.map((m) => m.name)).toEqual(["models/gemini-a", "models/model-b"]);
    expect(out?.models[0]).toMatchObject({ displayName: "Model A", supportedGenerationMethods: expect.arrayContaining(["streamGenerateContent"]) });
    expect(out?.models[0]).toMatchObject({ aisQuota: { remainingFraction: 0.5 } });
    expect(out?.models[1]).not.toHaveProperty("aisQuota");
    expect(mapAvailableModels({ nothing: true })).toBeUndefined();
  });

  test("every model key of the answer is read, not only `models`", () => {
    const out = mapAvailableModels({
      models: { "model-a": { displayName: "Model A" } },
      extraModels: { "model-b": { displayName: "Model B" }, "model-a": { displayName: "again" } },
      agentModelSorts: [{ groups: [{ modelIds: ["model-c", "model-a", "not a model id"] }] }],
      defaultAgentModelId: "model-d",
      tabModelIds: ["tab-only-model"],
      imageGenerationModelIds: ["image-only-model"],
    });
    expect((out!.models as Array<{ name: string }>).map((m) => m.name)).toEqual(["models/model-a", "models/model-b", "models/model-c", "models/model-d"]);
  });
});

describe("usage tap: gemini", () => {
  test("a stream's last usageMetadata wins; thinking counts as output; cache is split from input", () => {
    const tap = new UsageTap("gemini", "text/event-stream");
    tap.write(enc.encode(event(chunk("a"))));
    tap.write(enc.encode(event({ ...chunk("b", { finishReason: "STOP" }), usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1 } })));
    tap.write(enc.encode(event({ ...chunk("c"), usageMetadata: usage })));
    expect(tap.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(tap.status()).toBe("ok");
    expect(tap.meta().stopReason).toBe("STOP");
  });

  test("a JSON answer gives counts and names the tool calls", () => {
    const tap = new UsageTap("gemini", "application/json");
    tap.write(enc.encode(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "read_file", args: { path: "x" } } }, { text: "t" }] } }], usageMetadata: usage, modelVersion: "gemini-synthetic-1" })));
    expect(tap.result().outputTokens).toBe(25);
    expect(tap.meta()).toEqual({ stopReason: "STOP", toolCalls: 1, toolNames: ["read_file"] });
  });

  test("a Google error body inside a 200 stream is a stream error", () => {
    const tap = new UsageTap("gemini", "text/event-stream");
    tap.write(enc.encode(event({ error: { code: 503, message: "overloaded", status: "UNAVAILABLE" } })));
    tap.result();
    expect(tap.streamError()?.message).toBe("overloaded");
  });
});

describe("routes", () => {
  test("only Gemini model calls and lists are served; every other path is denied", () => {
    expect(routeFor("gemini", "gemini", "POST", "/v1beta/models/x:streamGenerateContent")).toBeUndefined();
    expect(routeFor("gemini", "gemini", "GET", "/v1beta/models")).toMatchObject({ kind: "upstream", side: true, models: "list" });
    expect(routeFor("gemini", "gemini", "GET", "/v1beta/models/x")).toMatchObject({ kind: "upstream", models: "one", modelId: "x" });
    expect(routeFor("gemini", "gemini", "GET", "/models")).toMatchObject({ kind: "upstream", models: "list" });
    for (const [m, p] of [["POST", "/v1internal:loadCodeAssist"], ["POST", "/v1beta/models/x:embedContent"], ["GET", "/v1beta/files"], ["DELETE", "/v1beta/models/x"], ["GET", "/v1beta/models/x:streamGenerateContent"]] as const) {
      expect(routeFor("gemini", "gemini", m, p)).toEqual({ kind: "deny", status: 404 });
    }
  });
});

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

interface Rig {
  calls: Call[];
  store: CapturingStore;
  ledger: LedgerBuffer;
  deps: GatewayDeps;
  token: string;
  call(path: string, init?: RequestInit): Promise<Response>;
  rows(): Promise<UsageRow[]>;
}

async function rig(answer: (call: Call, n: number) => Response | Promise<Response>, over: { members?: string[]; app?: Partial<GatewayApp>; project?: string | undefined; creds?: GatewayDeps["creds"]; log?: (line: string) => void } = {}): Promise<Rig> {
  const calls: Call[] = [];
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over.app };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const project = "project" in over ? over.project : PROJECT;
  const deps: GatewayDeps = {
    store,
    ledger,
    creds:
      over.creds ??
      ({
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, ...(project ? { projectId: project } : {}) }),
        refreshAfter401: async () => {
          throw new Error("this rig has no refresh: a test that needs one passes its own credentials");
        },
      } as unknown as GatewayDeps["creds"]),
    usageFor: async () => undefined,
    poolMembers: async () => over.members ?? ["a"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? init.body : init?.body ? dec.decode(init.body as Uint8Array) : "";
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body };
      calls.push(c);
      return answer(c, calls.length);
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: over.log ?? (() => undefined),
    sleep: async () => {},
  };
  const gw = createGatewayApp(deps);
  return {
    calls,
    store,
    ledger,
    deps,
    token: t.token,
    call: async (path, init = {}) => {
      const res = await gw.request(`http://gw.test${path}`, { ...init, headers: { "x-goog-api-key": t.token, ...(init.headers as Record<string, string>) } });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    },
    rows: async () => {
      await ledger.flush();
      return store.written;
    },
  };
}

const sse = (text: string): Response => new Response(text, { headers: { "content-type": "text/event-stream" } });
const GEN = "/gem/v1beta/models/gemini-synthetic-1:streamGenerateContent?alt=sse&key=SYNTHETIC_FIXTURE-leak";
const REQ = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });

describe("gateway: Gemini model call", () => {
  test("a streamed call is wrapped, sent with the member login, unwrapped, and counted", async () => {
    const r = await rig(() => sse(wrapped(chunk("a")) + wrapped({ ...chunk("b", { finishReason: "STOP" }), usageMetadata: usage })));
    const res = await r.call(GEN, { method: "POST", body: REQ, headers: { "content-type": "application/json", "user-agent": "client/9", "x-goog-api-client": "gl-node/1" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(event(chunk("a")) + event({ ...chunk("b", { finishReason: "STOP" }), usageMetadata: usage }));
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0]!;
    expect(c.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    expect(c.method).toBe("POST");
    expect(c.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    expect(c.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
    expect(c.headers.get("x-goog-api-key")).toBeNull();
    expect(c.headers.get("x-goog-api-client")).toBeNull();
    expect(c.headers.get("accept")).toBeNull();
    expect(c.body).not.toContain("SYNTHETIC_FIXTURE-leak");
    expect(JSON.parse(c.body)).toMatchObject({ project: PROJECT, model: "gemini-synthetic-1", request: JSON.parse(REQ) });
    const rows = await r.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "gemini", identity: "a", model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, status: "ok", streamed: true, stopReason: "STOP" });
  });

  test("a non-streamed call is unwrapped", async () => {
    const r = await rig(() => Response.json({ response: { ...chunk("whole"), usageMetadata: usage }, traceId: "t" }));
    const res = await r.call("/gem/v1beta/models/gemini-synthetic-1:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...chunk("whole"), usageMetadata: usage });
    expect(r.calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
    expect((await r.rows())[0]).toMatchObject({ outputTokens: 25, status: "ok", streamed: false });
  });

  test("a model allowlist reads the model from the path", async () => {
    const r = await rig(() => Response.json({ response: chunk("x") }), { app: { models: ["allowed"] } });
    const res = await r.call("/gem/v1beta/models/other:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { status: string } }).error.status).toBe("PERMISSION_DENIED");
    expect(r.calls).toHaveLength(0);
  });

  test("the second host gets the call once when the first fails; an account refusal never goes there", async () => {
    const r = await rig((_c, n) => (n === 1 ? new Response("<html>x</html>", { status: 502 }) : Response.json({ response: chunk("ok") })));
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(r.calls.map((c) => new URL(c.url).host)).toEqual(["daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"]);

    const dead = await rig(() => {
      throw new TypeError("connect failed");
    });
    const failed = await dead.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(failed.status).toBe(502);
    expect(dead.calls).toHaveLength(2);

    const refused = await rig(() => new Response("{}", { status: 404 }));
    await refused.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(refused.calls).toHaveLength(2);

    // The override variable switches the User-Agent retry off, so this checks the host fallback alone.
    const saved = process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    process.env.AIS_GATEWAY_GEMINI_USER_AGENT = ANTIGRAVITY_USER_AGENT;
    try {
      const forbidden = await rig(() => new Response(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "no" } }), { status: 403 }));
      await forbidden.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
      expect(forbidden.calls).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
      else process.env.AIS_GATEWAY_GEMINI_USER_AGENT = saved;
    }
  });

  test("a suspension (403 TOS_VIOLATION, 412) is a hard error: one call, no retry, no next member, a clear message", async () => {
    const tos = JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "raw", details: [{ reason: "TOS_VIOLATION" }] } });
    const r = await rig(() => new Response(tos, { status: 403, headers: { "content-type": "application/json" } }), { members: ["a", "b"] });
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("Google has suspended this Antigravity login");
    expect(body.error.message).not.toContain("raw");
    expect(r.calls).toHaveLength(1);
    expect((await r.rows())[0]).toMatchObject({ status: "upstream_error", httpStatus: 403 });

    const p = await rig(() => new Response('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"Google has suspended Antigravity access"}}', { status: 412 }), { members: ["a", "b"] });
    const res412 = await p.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res412.status).toBe(412);
    expect(p.calls).toHaveLength(1);
  });

  test("a long quota refusal moves the call to the next member; a rate limit passes through with its RetryInfo", async () => {
    const quota = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "q", details: [{ reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } }] } });
    const r = await rig((c) => (c.headers.get("authorization")?.includes("tok-a-") ? new Response(quota, { status: 429 }) : Response.json({ response: chunk("from b") })), { members: ["a", "b"] });
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(r.calls).toHaveLength(2);
    expect(((await res.json()) as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> }).candidates[0]!.content.parts[0]!.text).toBe("from b");

    const retry = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" }] } });
    const burst = await rig(() => new Response(retry, { status: 429 }));
    const out = await burst.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(out.status).toBe(429);
    // The only member rests for Google's delay: the client gets the gateway's Gemini-shaped answer with the delay in retry-after.
    expect(out.headers.get("x-ais-gateway-error")).toBe("pool_members_held");
    expect(out.headers.get("retry-after")).toBe("7");
    expect(((await out.json()) as { error: { status: string } }).error.status).toBe("RESOURCE_EXHAUSTED");
  });

  test("honest gateway errors: no project, bad body, a path that is not served, no body stream", async () => {
    const noProject = await rig(() => Response.json({}), { project: undefined });
    const a = await noProject.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(a.status).toBe(502);
    expect(((await a.json()) as { error: { message: string } }).error.message).toContain("no Cloud Code project");
    expect(noProject.calls).toHaveLength(0);

    const r = await rig(() => Response.json({}));
    const bad = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: "[1]" });
    expect(bad.status).toBe(400);
    const denied = await r.call("/gem/v1beta/tunedModels/m:generateContent", { method: "POST", body: REQ });
    expect(denied.status).toBe(404);
    const internal = await r.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: "{}" });
    expect(internal.status).toBe(404);
    expect(r.calls).toHaveLength(0);
  });

  test("a wrong gateway token is refused and the upstream hears nothing", async () => {
    const r = await rig(() => Response.json({}));
    const res = await createGatewayApp(r.deps).request("http://gw.test/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ, headers: { "x-goog-api-key": "aisg_wrong" } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { status: string } }).error.status).toBe("UNAUTHENTICATED");
    expect(r.calls).toHaveLength(0);
  });
});

describe("gateway: Gemini model list", () => {
  const catalogue = (names: string[]) => Response.json({ models: Object.fromEntries(names.map((n) => [n, { displayName: n.toUpperCase(), quotaInfo: { remainingFraction: 0.9 } }])) });

  test("the pool list is the union of every member's list, in the public shape", async () => {
    const r = await rig((c) => catalogue(c.headers.get("authorization")?.includes("tok-a-") ? ["alpha", "shared"] : ["shared", "beta"]), { members: ["a", "b"] });
    const res = await r.call("/gem/v1beta/models");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { models: Array<{ name: string; displayName: string }> };
    expect(body.models.map((m) => m.name).sort()).toEqual(["models/alpha", "models/beta", "models/shared"]);
    expect(JSON.stringify(body)).not.toContain("quota");
    for (const c of r.calls) {
      expect(c.method).toBe("POST");
      expect(c.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
      expect(JSON.parse(c.body)).toEqual({ project: PROJECT });
    }
    expect((await r.call("/gem/models")).status).toBe(200);
  });

  test("one model is cut from the list; an unknown model is 404", async () => {
    const r = await rig(() => catalogue(["alpha"]));
    const one = await r.call("/gem/v1beta/models/alpha");
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ name: "models/alpha", displayName: "ALPHA" });
    const none = await r.call("/gem/v1beta/models/missing");
    expect(none.status).toBe(404);
    expect(((await none.json()) as { error: { status: string } }).error.status).toBe("NOT_FOUND");
  });

  test("a member whose list fails is left out, a failing pool answers an error", async () => {
    const r = await rig((c) => (c.headers.get("authorization")?.includes("tok-b-") ? new Response("{}", { status: 500 }) : catalogue(["alpha"])), { members: ["a", "b"] });
    const body = (await (await r.call("/gem/v1beta/models")).json()) as { models: unknown[] };
    expect(body.models).toHaveLength(1);
    const down = await rig(() => new Response("{}", { status: 500 }));
    expect((await down.call("/gem/v1beta/models")).status).toBe(500);
  });
});

describe("models check: Gemini", () => {
  test("the upstream list, the gateway list and the diff come from the same reads", async () => {
    const r = await rig((c) => (c.url.endsWith(":fetchAvailableModels") ? Response.json({ models: { alpha: { displayName: "A" }, beta: { displayName: "B" } } }) : new Response("{}", { status: 404 })), { members: ["a"], app: { name: "gem-pool", target: { kind: "pool" } } });
    const apps = await r.store.listApps();
    const report = await runModelsCheck({ deps: r.deps, apps, identities: [{ provider: "gemini", identity: "a" }] });
    const entry = report.entries.find((e) => e.id === "pool.gemini");
    expect(entry?.upstream).toMatchObject({ ok: true, models: ["alpha", "beta"] });
    expect(entry?.apps[0]).toMatchObject({ verdict: "match", style: "gemini" });
    const identity = report.entries.find((e) => e.id === "gemini.a");
    expect(identity?.upstream.models).toEqual(["alpha", "beta"]);
    expect(identity?.fingerprint).toBeDefined();
    // Each (list URL, login, body) is asked once, though the identity, the pool and the app all read it.
    expect(r.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  test("a failing Gemini list shows as an upstream error, and the check never sends a model call", async () => {
    const r = await rig(() => new Response('{"error":{"code":403,"message":"no"}}', { status: 403 }), { members: ["a"] });
    const report = await runModelsCheck({ deps: r.deps, apps: await r.store.listApps(), identities: [{ provider: "gemini", identity: "a" }] });
    const entry = report.entries.find((e) => e.id === "gemini.a");
    expect(entry?.upstream.ok).toBe(false);
    expect(entry?.upstream.stages.find((s) => !s.ok)).toMatchObject({ stage: "upstream", errorClass: "forbidden" });
    expect(r.calls.every((c) => c.url.endsWith(":fetchAvailableModels"))).toBe(true);
  });
});

describe("Gemini grant: the login store of the console sign-in is the one source", () => {
  const CLIENT: GeminiClient = { clientId: "client-id-SYNTHETIC_FIXTURE", clientSecret: "client-secret-SYNTHETIC_FIXTURE" };
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
  const NO_NETWORK = async (): Promise<Response> => {
    throw new Error("no token request expected");
  };
  let root: string;
  let cache: CredentialCache;
  let tokenCalls: number;
  let tokenAnswer: () => Response;
  const grant = (over: Partial<GeminiGrant> = {}): GeminiGrant => ({
    accessToken: "access-old-SYNTHETIC_FIXTURE",
    refreshToken: "refresh-one-SYNTHETIC_FIXTURE",
    expiresAt: Date.now() + 3_600_000,
    projectId: PROJECT,
    mintedAt: 1,
    ...over,
  });
  const make = (fetchImpl: (u: string, i?: RequestInit) => Promise<Response>): CredentialCache =>
    new CredentialCache({ resolveConfigDir: async (_p, identity) => memberDir("gemini", identity, root), gemini: { client: CLIENT, fetchImpl } });
  const tokenEndpoint = async (): Promise<Response> => {
    tokenCalls++;
    return tokenAnswer();
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "gw-gemini-grant-"));
    tokenCalls = 0;
    tokenAnswer = () => json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
    cache = make(tokenEndpoint);
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("the members are the folders the console sign-in wrote, in one registry; the grant sits at the path the sign-in uses", async () => {
    await writeGeminiGrant("work", grant(), root);
    await writeGeminiGrant("home", grant(), root);
    expect(geminiGrantPath("work", root)).toBe(join(root, "gemini", "work", "antigravity.json"));
    const file = await loadRegistryFor("gemini", root);
    expect(file.identities.map((i) => [i.name, i.configDir])).toEqual([["home", join(root, "gemini", "home")], ["work", join(root, "gemini", "work")]]);
    expect(loginCommand("gemini", "work")).toContain("console Auth page");
  });

  test("a token with time left is sent as stored, with its project, and no token request is made", async () => {
    await writeGeminiGrant("work", grant({ tier: { id: "t", name: "Google One AI Ultra" } }), root);
    const c = make(NO_NETWORK);
    expect(await c.get("gemini", "work")).toMatchObject({ identity: "work", accessToken: "access-old-SYNTHETIC_FIXTURE", projectId: PROJECT });
    expect(await c.loggedOut("gemini", "work")).toBe(false);
  });

  test("an expired token is refreshed before the send, under the shared lock, and the new token is stored", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 1000 }), root);
    const cred = await cache.get("gemini", "work");
    expect(cred.accessToken).toBe("access-new-SYNTHETIC_FIXTURE");
    expect(cred.projectId).toBe(PROJECT);
    expect(tokenCalls).toBe(1);
    expect((await readGeminiGrant("work", root))?.accessToken).toBe("access-new-SYNTHETIC_FIXTURE");
    // The next call reads the stored token: no second request, and the refresh token did not fork.
    await cache.get("gemini", "work");
    expect(tokenCalls).toBe(1);
    expect((await readGeminiGrant("work", root))?.refreshToken).toBe("refresh-one-SYNTHETIC_FIXTURE");
  });

  test("a refresh that fails while the old token still has time left serves the old token", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() + 120_000 }), root);
    const c = make(async () => {
      throw new Error("offline");
    });
    expect((await c.get("gemini", "work")).accessToken).toBe("access-old-SYNTHETIC_FIXTURE");
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 5000 }), root);
    await expect(c.get("gemini", "work")).rejects.toMatchObject({ code: "refresh-failed" });
  });

  test("a 401 forces one refresh and one retry; a second 401 does not refresh again", async () => {
    await writeGeminiGrant("work", grant(), root);
    const seen: string[] = [];
    const r = await rig(
      (c) => {
        seen.push(c.headers.get("authorization") ?? "");
        return c.headers.get("authorization") === "Bearer access-new-SYNTHETIC_FIXTURE" ? sse(wrapped(chunk("ok"))) : new Response('{"error":{"code":401,"message":"expired"}}', { status: 401 });
      },
      { members: ["work"], creds: cache as unknown as GatewayDeps["creds"] },
    );
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(seen).toEqual(["Bearer access-old-SYNTHETIC_FIXTURE", "Bearer access-new-SYNTHETIC_FIXTURE"]);
    expect(tokenCalls).toBe(1);
    expect(r.calls.filter((c) => c.url.includes(":streamGenerateContent"))).toHaveLength(2);
    // The refresh token is the same one: nothing forked.
    expect((await readGeminiGrant("work", root))?.refreshToken).toBe("refresh-one-SYNTHETIC_FIXTURE");
  });

  test("a 401 whose token another caller already renewed is retried with the stored token and no token request", async () => {
    await writeGeminiGrant("work", grant(), root);
    const stale = (await cache.get("gemini", "work")).accessToken;
    await writeGeminiGrant("work", grant({ accessToken: "access-other-SYNTHETIC_FIXTURE" }), root);
    expect((await cache.refreshAfter401("gemini", "work", stale)).accessToken).toBe("access-other-SYNTHETIC_FIXTURE");
    expect(tokenCalls).toBe(0);
  });

  test("invalid_grant is an honest error that names the console Auth page, marks the login dead and spends no further request", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 1000 }), root);
    tokenAnswer = () => json(400, { error: "invalid_grant" });
    const err = await cache.get("gemini", "work").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayCredentialError);
    expect((err as GatewayCredentialError).code).toBe("login-dead");
    expect((err as GatewayCredentialError).clientMessage).toContain("console Auth page");
    expect((err as GatewayCredentialError).cause).toBeInstanceOf(GeminiLoginError);
    expect(JSON.stringify([(err as Error).message, (err as GatewayCredentialError).clientMessage])).not.toContain("SYNTHETIC_FIXTURE");
    expect(await readGeminiRevoked("work", root)).toMatchObject({ fingerprint: geminiFingerprint("refresh-one-SYNTHETIC_FIXTURE") });
    expect(await cache.loggedOut("gemini", "work")).toBe(true);
    await expect(cache.get("gemini", "work")).rejects.toMatchObject({ code: "login-dead" });
    expect(tokenCalls).toBe(1);
    // A new sign-in (another refresh token) ends it.
    await writeGeminiGrant("work", grant({ refreshToken: "refresh-two-SYNTHETIC_FIXTURE" }), root);
    expect(await cache.loggedOut("gemini", "work")).toBe(false);
    expect((await cache.get("gemini", "work")).accessToken).toBe("access-old-SYNTHETIC_FIXTURE");
  });

  test("through the gateway, a dead login answers the client a plain 502 with the sign-in instruction", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 1000 }), root);
    tokenAnswer = () => json(400, { error: "invalid_grant" });
    const r = await rig(() => sse(wrapped(chunk("never sent"))), { members: ["work"], creds: cache as unknown as GatewayDeps["creds"] });
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await res.text()).toContain("console Auth page");
    expect(r.calls.filter((c) => c.url.includes(":streamGenerateContent"))).toHaveLength(0);
  });

  const TOS = JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "raw", details: [{ reason: "TOS_VIOLATION" }] } });

  test("Google blocks the account on a refresh: login-blocked, a marker, and no later token request or upstream call for it", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 1000 }), root);
    tokenAnswer = () => json(403, { error: "access_denied", error_description: "TOS_VIOLATION" });
    const err = await cache.get("gemini", "work").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayCredentialError);
    expect((err as GatewayCredentialError).code).toBe("login-blocked");
    expect((err as GatewayCredentialError).loggedOut).toBe(true);
    expect((err as GatewayCredentialError).clientMessage).toContain("blocked by Google");
    expect((err as GatewayCredentialError).clientMessage).toContain("console Auth page");
    expect(await readGeminiBlocked("work", root)).toMatchObject({ code: "tos_violation" });
    expect(await cache.loggedOut("gemini", "work")).toBe(true);
    await expect(cache.get("gemini", "work")).rejects.toMatchObject({ code: "login-blocked" });
    await expect(cache.refreshAfter401("gemini", "work", "access-old-SYNTHETIC_FIXTURE")).rejects.toMatchObject({ code: "login-blocked" });
    expect(tokenCalls).toBe(1);
  });

  test("a suspension answer to a model call marks the member: the pool skips it at once and sends nothing more to it", async () => {
    await writeGeminiGrant("a", grant(), root);
    await writeGeminiGrant("b", grant({ accessToken: "access-b-SYNTHETIC_FIXTURE", refreshToken: "refresh-b-SYNTHETIC_FIXTURE" }), root);
    const auth: string[] = [];
    const r = await rig(
      (c) => {
        auth.push(c.headers.get("authorization") ?? "");
        return c.headers.get("authorization") === "Bearer access-old-SYNTHETIC_FIXTURE" ? new Response(TOS, { status: 403, headers: { "content-type": "application/json" } }) : new Response('{"response":{"candidates":[]}}', { headers: { "content-type": "application/json" } });
      },
      { members: ["a", "b"], creds: cache as unknown as GatewayDeps["creds"] },
    );
    const first = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(first.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(r.calls).toHaveLength(1);
    expect(await readGeminiBlocked("a", root)).toMatchObject({ code: "tos_violation", httpStatus: 403 });
    expect(await cache.loggedOut("gemini", "a")).toBe(true);
    expect(await cache.loggedOut("gemini", "b")).toBe(false);
    for (let i = 0; i < 4; i++) await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(auth.filter((a) => a === "Bearer access-old-SYNTHETIC_FIXTURE")).toHaveLength(1);
    expect(auth.filter((a) => a === "Bearer access-b-SYNTHETIC_FIXTURE").length).toBeGreaterThanOrEqual(1);
    // A later sign-in (a grant minted after the marker) ends the block.
    await writeGeminiGrant("a", grant({ mintedAt: Date.now() + 10_000 }), root);
    expect(await cache.loggedOut("gemini", "a")).toBe(false);
  });

  test("the pool lists the members that signed in, not retired in a registry and not blocked", async () => {
    for (const n of ["a", "b", "c"]) await writeGeminiGrant(n, grant(), root);
    const reg = join(root, "tool-registry.json");
    await Bun.write(reg, JSON.stringify({ version: 1, identities: [{ name: "b", label: "b", configDir: "/x/b", retired: true }, { name: "a", label: "a", configDir: "/x/a" }, { name: "c", label: "c", configDir: "/x/c" }] }));
    expect(await geminiPoolMemberNames(root, [reg])).toEqual(["a", "c"]);
    await Bun.write(join(root, "gemini", "c", "login-blocked.json"), JSON.stringify({ at: new Date().toISOString(), code: "tos_violation", suspended: true }));
    expect(await geminiPoolMemberNames(root, [reg])).toEqual(["a"]);
    // A member in no registry was deleted: it is retired here, so the pool does not list it either.
    await writeGeminiGrant("d", grant(), root);
    expect(await geminiPoolMemberNames(root, [reg])).toEqual(["a"]);
    expect((await loadRegistryFor("gemini", root, [reg])).identities.find((i) => i.name === "d")?.retired).toBe(true);
    const file = await loadRegistryFor("gemini", root, [reg]);
    expect(file.identities.find((i) => i.name === "b")?.retired).toBe(true);
    await expect(make(NO_NETWORK).get("gemini", "c")).rejects.toMatchObject({ code: "login-blocked" });
  });

  test("a missing or incomplete grant is a logged-out member", async () => {
    await expect(cache.get("gemini", "nobody")).rejects.toMatchObject({ code: "login-dead" });
    expect(await cache.loggedOut("gemini", "nobody")).toBe(true);
  });
});

describe("gateway: Gemini review fixes", () => {
  const INJECTED = '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]},"model":"not-allowed-model","enabledCreditTypes":["GOOGLE_ONE_AI"],"request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}';
  const grantCreds = (extra: Record<string, unknown> = {}) =>
    ({
      get: async (_p: string, identity: string) => ({ identity, accessToken: "tok-SYNTHETIC_FIXTURE", projectId: PROJECT }),
      ...extra,
    }) as unknown as GatewayDeps["creds"];

  test("a body that injects envelope keys is a 400 and nothing goes upstream", async () => {
    const r = await rig(() => Response.json({ response: chunk("x") }), { members: ["a", "b"] });
    const res = await r.call("/gem/v1beta/models/gemini-synthetic-1:generateContent", { method: "POST", body: INJECTED });
    expect(res.status).toBe(400);
    expect(r.calls).toHaveLength(0);
    const rows = await r.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "rejected", httpStatus: 400 });
  });

  test("the client query never reaches the upstream on a list, a single model or a call", async () => {
    const r = await rig((c) => (c.url.endsWith(":fetchAvailableModels") ? Response.json({ models: { alpha: { displayName: "A" } } }) : Response.json({ response: chunk("x") })), { members: ["a", "b"] });
    expect((await r.call("/gem/v1beta/models?key=SYNTHETIC_FIXTURE-leak&pageSize=5")).status).toBe(200);
    expect((await r.call("/gem/v1beta/models/alpha?key=SYNTHETIC_FIXTURE-leak")).status).toBe(200);
    expect((await r.call("/gem/v1beta/models/m:generateContent?key=SYNTHETIC_FIXTURE-leak", { method: "POST", body: REQ })).status).toBe(200);
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(3);
    for (const c of r.calls) {
      expect(c.url).not.toContain("?");
      const seen = JSON.stringify([c.url, c.body, [...c.headers.entries()]]);
      expect(seen).not.toContain("SYNTHETIC_FIXTURE-leak");
      expect(seen).not.toContain("pageSize");
    }
  });

  test("the upstream call carries only the adapter's own headers, none of the client's", async () => {
    const r = await rig((c) => (c.url.endsWith(":fetchAvailableModels") ? Response.json({ models: { alpha: {} } }) : Response.json({ response: chunk("x") })));
    const client = {
      "content-type": "application/json",
      accept: "text/event-stream",
      "accept-encoding": "br",
      "user-agent": "client/9",
      "x-goog-fieldmask": "candidates",
      "x-goog-user-project": "SYNTHETIC_FIXTURE-billing",
      origin: "https://app.example",
      referer: "https://app.example/page",
      "x-stainless-os": "Linux",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "x",
      "x-custom": "1",
    };
    await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ, headers: client });
    await r.call("/gem/v1beta/models", { headers: client });
    expect(r.calls).toHaveLength(2);
    for (const c of r.calls) {
      expect([...c.headers.keys()].sort()).toEqual(["accept-encoding", "authorization", "content-type", "user-agent"]);
      expect(c.headers.get("accept-encoding")).toBe("identity");
      expect(c.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
      expect(c.headers.get("content-type")).toBe("application/json");
      expect(c.headers.get("user-agent")).toBe(c.url.includes(":fetchAvailableModels") ? ANTIGRAVITY_CLIENT_USER_AGENT : ANTIGRAVITY_USER_AGENT);
    }
  });

  test("a 412 that is not a suspension passes through as an honest error with no block marker; the real form blocks", async () => {
    const tier = '{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"This model is disabled for your project tier"}}';
    const marked: string[] = [];
    const r = await rig(() => new Response(tier, { status: 412, headers: { "content-type": "application/json" } }), {
      members: ["a", "b"],
      creds: grantCreds({ markBlocked: async (_p: string, identity: string) => void marked.push(identity) }),
    });
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(412);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(await res.text()).toBe(tier);
    expect(marked).toEqual([]);

    const p = await rig(() => new Response('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"Google has suspended Antigravity access"}}', { status: 412 }), {
      creds: grantCreds({ markBlocked: async (_p: string, identity: string) => void marked.push(identity) }),
    });
    const s = await p.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(s.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(marked).toHaveLength(1);
  });

  test("an upstream error body past the cap, with no content-length, is a 502 and is not read whole", async () => {
    let pulled = 0;
    const big = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled++;
            if (pulled > 100) return c.close();
            c.enqueue(new Uint8Array(512 * 1024).fill(0x61));
          },
        }),
        { status: 500 },
      );
    const r = await rig(big);
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("upstream answer too large");
    expect(pulled).toBeLessThan(20);
  });

  test("a non-streamed answer past the cap is a 502, also with no content-length", async () => {
    const ok = new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(4 * 1024 * 1024).fill(0x61));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const out = await geminiAdapter.transformResponse!(ok);
    expect(out.status).toBe(502);
    expect(((await out.json()) as { error: { message: string } }).error.message).toContain("upstream answer too large");
  });

  test("a body that breaks while it is read is a 502 upstream error, not a 500", async () => {
    const broken = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('{"respon'));
            c.error(new Error("connection reset"));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const r = await rig(broken);
    const res = await r.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { status: string } }).error.status).toBe("UNKNOWN");
    const err = await geminiAdapter.transformResponse!(new Response(broken().body, { status: 429 }));
    expect(err.status).toBe(502);
  });

  test("an over-long stream event is logged as too large and the client gets an error event", async () => {
    const lines: string[] = [];
    const huge = new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const out = await geminiAdapter.transformResponse!(huge, { log: (l) => lines.push(l) });
    const text = await out.text();
    expect(text).toContain("event: error");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("event too large");
  });

  test("prepare refusals are the gateway's answer: logged as rejected, never an upstream error, no member failover", async () => {
    const noProject = await rig(() => Response.json({}), { project: undefined, members: ["a", "b"] });
    const a = await noProject.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: REQ });
    expect(a.status).toBe(502);
    expect(a.headers.get("x-ais-gateway-error")).toBe("no_project");
    expect(noProject.calls).toHaveLength(0);
    expect((await noProject.rows()).map((x) => x.status)).toEqual(["rejected"]);

    const bad = await rig(() => Response.json({}), { members: ["a", "b"] });
    const b = await bad.call("/gem/v1beta/models/m:generateContent", { method: "POST", body: "[1]" });
    expect(b.status).toBe(400);
    expect((await bad.rows()).map((x) => x.status)).toEqual(["rejected"]);
    expect(bad.calls).toHaveLength(0);
  });

  test("streamGenerateContent without alt=sse is a 400 that says why; with it the call goes", async () => {
    const r = await rig(() => sse(wrapped(chunk("a"))));
    const no = await r.call("/gem/v1beta/models/m:streamGenerateContent", { method: "POST", body: REQ });
    expect(no.status).toBe(400);
    expect(((await no.json()) as { error: { message: string } }).error.message).toContain("alt=sse");
    expect(r.calls).toHaveLength(0);
    expect((await r.call("/gem/v1beta/models/m:streamGenerateContent?alt=json", { method: "POST", body: REQ })).status).toBe(400);
    expect((await r.call("/gem/v1beta/models/m:streamGenerateContent?alt=sse", { method: "POST", body: REQ })).status).toBe(200);
    expect(r.calls).toHaveLength(1);
  });

  test("an eligibility check that fails excludes the member and logs a warning with the reason only", async () => {
    const warns: string[] = [];
    const boom = async (): Promise<boolean> => {
      throw Object.assign(new Error("EACCES: SYNTHETIC_FIXTURE-user registry.json"), { code: "EACCES" });
    };
    expect(await geminiExcluded("a", ["/x"], boom, (l) => warns.push(l))).toBe(true);
    expect(warns).toHaveLength(1);
    const w = JSON.parse(warns[0]!) as Record<string, string>;
    expect(w).toMatchObject({ level: "warn", event: "gemini_eligibility_failed", identity: "a", reason: "Error:EACCES" });
    expect(warns[0]).not.toContain("SYNTHETIC_FIXTURE-user");
    // A check that works still decides both ways, with no warning.
    expect(await geminiExcluded("a", ["/x"], async () => false, (l) => warns.push(l))).toBe(false);
    expect(await geminiExcluded("a", ["/x"], async () => true, (l) => warns.push(l))).toBe(true);
    expect(warns).toHaveLength(1);
  });
});

describe("gateway: Gemini generation retry on a 403", () => {
  const refuse = (): Response => Response.json({ error: { code: 403, message: "SYNTHETIC_FIXTURE refusal", status: "PERMISSION_DENIED" } }, { status: 403 });
  const okAnswer = (): Response => sse(wrapped({ ...chunk("a", { finishReason: "STOP" }), usageMetadata: usage }));
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    resetGeminiUserAgentPin();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    else process.env.AIS_GATEWAY_GEMINI_USER_AGENT = saved;
    resetGeminiUserAgentPin();
  });

  const validation = (): Response => Response.json({ error: { code: 403, message: "SYNTHETIC_FIXTURE verify", status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED" }] } }, { status: 403 });
  const suspended = (): Response => Response.json({ error: { code: 403, message: "SYNTHETIC_FIXTURE", status: "PERMISSION_DENIED", details: [{ reason: "TOS_VIOLATION" }] } }, { status: 403 });

  test("generation sends antigravity/1.0 by default and makes one call", async () => {
    const r = await rig(() => okAnswer());
    expect((await r.call(GEN, { method: "POST", body: REQ })).status).toBe(200);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
  });

  test("a 403 for the CLI string is retried once with antigravity/1.0 and the string is pinned", async () => {
    pinGeminiUserAgent(ANTIGRAVITY_CLIENT_USER_AGENT);
    const r = await rig((c) => (c.headers.get("user-agent") === ANTIGRAVITY_CLIENT_USER_AGENT ? refuse() : okAnswer()));
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[0]!.headers.get("user-agent")).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
    expect(r.calls[1]!.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
    expect(r.calls[1]!.url).toBe(r.calls[0]!.url);
    expect(r.calls[1]!.body).toBe(r.calls[0]!.body);
    expect(geminiUserAgent("generation")).toBe(ANTIGRAVITY_USER_AGENT);
    await r.call(GEN, { method: "POST", body: REQ });
    expect(r.calls).toHaveLength(3);
    expect(r.calls[2]!.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
  });

  test("a 403 VALIDATION_REQUIRED for the CLI string is a client-string refusal: retried once with antigravity/1.0", async () => {
    pinGeminiUserAgent(ANTIGRAVITY_CLIENT_USER_AGENT);
    const r = await rig((c) => (c.headers.get("user-agent") === ANTIGRAVITY_CLIENT_USER_AGENT ? validation() : okAnswer()));
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(r.calls.map((c) => c.headers.get("user-agent"))).toEqual([ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT]);
  });

  test("a 403 VALIDATION_REQUIRED for antigravity/1.0 is about the account: one call, no retry", async () => {
    const r = await rig(() => validation());
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
  });

  test("a suspension is never retried, whatever the string", async () => {
    pinGeminiUserAgent(ANTIGRAVITY_CLIENT_USER_AGENT);
    const r = await rig(() => suspended());
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(r.calls).toHaveLength(1);
  });

  test("a 403 for both strings returns the 403 after exactly two calls and pins nothing", async () => {
    pinGeminiUserAgent(ANTIGRAVITY_CLIENT_USER_AGENT);
    const r = await rig(() => refuse());
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(r.calls).toHaveLength(2);
    expect(geminiUserAgent("generation")).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
  });

  test("with the override variable set the string wins and a 403 is not retried", async () => {
    process.env.AIS_GATEWAY_GEMINI_USER_AGENT = ANTIGRAVITY_CLIENT_USER_AGENT;
    const r = await rig(() => refuse());
    const res = await r.call(GEN, { method: "POST", body: REQ });
    expect(res.status).toBe(403);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.headers.get("user-agent")).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
  });
});

describe("the one Antigravity User-Agent", () => {
  test("no source file of the Gemini route names a User-Agent of its own: every call uses the constant", async () => {
    const { readFileSync } = await import("node:fs");
    const files = ["src/gateway/gemini-quota.ts", "src/gateway/gemini-wire.ts", "src/gateway/providers/gemini.ts", "src/identities/gemini-oauth.ts", "src/identities/gemini-grant.ts", "src/server/gemini-login.ts"];
    for (const f of files) {
      const text = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
      // A string literal that looks like a client name and version is allowed only in the definition of the constant.
      const literals = [...text.matchAll(/["'](?:antigravity|GeminiCLI|google-api-nodejs-client|Antigravity)\/[^"']*["']/g)].map((m) => m[0]);
      // The two constants: antigravity/1.0 and the CLI string.
      expect(literals).toEqual(f === "src/identities/gemini-oauth.ts" ? ['"antigravity/1.0"', `"${ANTIGRAVITY_CLIENT_USER_AGENT}"`] : []);
    }
  });
});

const UP_ERR = (details: unknown[], message = "Resource has been exhausted (e.g. check quota).", code = 429, status = "RESOURCE_EXHAUSTED"): string => JSON.stringify({ error: { code, message, status, details } });
const RESET = "2099-12-01T03:00:00.000Z";
const MODEL = "gemini-synthetic-1";
const LIST_ZERO = { models: { [MODEL]: { displayName: "Synthetic One", quotaInfo: { remainingFraction: 0, resetTime: RESET } }, other: { displayName: "Other", quotaInfo: { remainingFraction: 0.5, resetTime: RESET } } } };

describe("gemini wire: refusal log and capacity retry", () => {
  const body = UP_ERR([
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", domain: "cloudcode-pa.googleapis.com", metadata: { model: MODEL, quotaResetDelay: "3.5s", quotaResetTimeStamp: "2099-12-01T03:00:00Z", consumer: `projects/${PROJECT}`, project_id: PROJECT, uiMessage: `quota of ${PROJECT} at https://example.com/x?token=SYNTHETIC_FIXTURE-t` } },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "4s" },
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ subject: `project:${PROJECT}`, description: `limit for ${PROJECT}`, quotaMetric: "metric.example/requests" }] },
  ]);

  test("reason, timings, retry delay and violations are kept; private keys, project ids and links are not", () => {
    const log = geminiRefusalLog(enc.encode(body), PROJECT)!;
    expect(log).toMatchObject({ status: "RESOURCE_EXHAUSTED", reason: "RATE_LIMIT_EXCEEDED", retryDelaySecs: 4 });
    expect(log.metadata).toMatchObject({ model: MODEL, quotaResetDelay: "3.5s", quotaResetTimeStamp: "2099-12-01T03:00:00Z" });
    expect(log.metadata).not.toHaveProperty("consumer");
    expect(log.metadata).not.toHaveProperty("project_id");
    expect(log.violations).toEqual([{ subject: "project:<redacted>", description: "limit for <project>", quotaMetric: "metric.example/requests" }]);
    const text = JSON.stringify(log);
    expect(text).not.toContain(PROJECT);
    expect(text).not.toContain("SYNTHETIC_FIXTURE-t");
    expect(text).not.toContain("https://");
    expect(geminiRefusalLog(enc.encode("<html>"), PROJECT)).toBeUndefined();
  });

  test("only a capacity refusal with a delay under 10 s is retried", () => {
    const cap = (delay: string | undefined, reason = "MODEL_CAPACITY_EXHAUSTED") => enc.encode(UP_ERR([{ reason }, ...(delay ? [{ retryDelay: delay }] : [])]));
    expect(geminiCapacityRetrySecs(429, cap("2s"))).toBe(2);
    expect(geminiCapacityRetrySecs(503, cap("0.5s"))).toBe(0.5);
    expect(geminiCapacityRetrySecs(429, cap("10s"))).toBeUndefined();
    expect(geminiCapacityRetrySecs(429, cap(undefined))).toBeUndefined();
    expect(geminiCapacityRetrySecs(429, cap("2s", "QUOTA_EXHAUSTED"))).toBeUndefined();
    expect(geminiCapacityRetrySecs(500, cap("2s"))).toBeUndefined();
  });

  test("the per-model quota rows come from the mapped list, with any model name", () => {
    expect(modelQuotaRows(mapAvailableModels(LIST_ZERO))).toEqual([
      { model: MODEL, displayName: "Synthetic One", remainingFraction: 0, resetTime: RESET },
      { model: "other", displayName: "Other", remainingFraction: 0.5, resetTime: RESET },
    ]);
  });
});

describe("gateway: Gemini 429 details and per-model quota", () => {
  const isList = (c: Call): boolean => c.url.endsWith(":fetchAvailableModels");
  const PIN = { app: { name: "gem", target: { kind: "pin", identity: "a" } } as Partial<GatewayApp> };

  test("a 429 for a model with no quota left says so, with the reset time; the log line names the model, the UA kind, the host and Google's reason", async () => {
    const out: string[] = [];
    const r = await rig((c) => (isList(c) ? Response.json(LIST_ZERO) : new Response(UP_ERR([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", metadata: { quotaResetDelay: "9000s", project_id: PROJECT } }]), { status: 429 })), { ...PIN, log: (l) => void out.push(l) });
    const res = await r.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(res.status).toBe(429);
    const err = ((await res.json()) as { error: { message: string; status: string; details: Array<{ reason: string; metadata: Record<string, string> }> } }).error;
    expect(err.message).toMatch(new RegExp(`^AIS gateway: ${MODEL} quota used up until \\d+ \\w+ \\d\\d:\\d\\d ICT \\(`));
    expect(err.details[0]).toMatchObject({ reason: "QUOTA_EXHAUSTED", metadata: { model: MODEL } });
    // The call went once to the model, never again on the same account.
    expect(r.calls.filter((c) => !isList(c))).toHaveLength(1);
    const row = out.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request")!;
    expect(row).toMatchObject({ provider: "gemini", model: MODEL, ua: "antigravity-1.0", host: "daily", http: 429, reason: "model_quota_exhausted", google: { status: "RESOURCE_EXHAUSTED", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "9000s" } } });
    const all = out.join("\n");
    expect(all).not.toContain(PROJECT);
    expect(all).not.toContain("tok-a-SYNTHETIC_FIXTURE");
  });

  test("a 429 for a model that still has quota passes through unchanged, with Google's reason in the log", async () => {
    const out: string[] = [];
    const r = await rig((c) => (isList(c) ? Response.json({ models: { [MODEL]: { quotaInfo: { remainingFraction: 0.4, resetTime: RESET } } } }) : new Response(UP_ERR([{ reason: "RATE_LIMIT_EXCEEDED" }, { retryDelay: "30s" }]), { status: 429 })), { ...PIN, log: (l) => void out.push(l) });
    const res = await r.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Resource has been exhausted (e.g. check quota).");
    const row = out.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request")!;
    expect(row).toMatchObject({ reason: "provider_rate_limit", google: { reason: "RATE_LIMIT_EXCEEDED", retryDelaySecs: 30 } });
  });

  test("a capacity refusal with a short delay is tried once more before the client gets a byte", async () => {
    const waits: number[] = [];
    const cap = UP_ERR([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED" }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" }]);
    const r = await rig((_c, n) => (n === 1 ? new Response(cap, { status: 429 }) : Response.json({ response: chunk("after retry") })), PIN);
    r.deps.sleep = async (ms) => void waits.push(ms);
    const res = await r.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(res.status).toBe(200);
    expect(waits).toEqual([2000]);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]!.body).toBe(r.calls[0]!.body);
    expect(r.calls[1]!.url).toBe(r.calls[0]!.url);
  });

  test("a capacity refusal is retried once only; a long delay or a quota refusal is not retried", async () => {
    const cap = (delay: string, reason = "MODEL_CAPACITY_EXHAUSTED") => UP_ERR([{ reason }, { retryDelay: delay }], "busy", 503, "UNAVAILABLE");
    const twice = await rig(() => new Response(cap("1s"), { status: 503 }), PIN);
    const a = await twice.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(a.status).toBe(503);
    expect(twice.calls).toHaveLength(2);
    const long = await rig(() => new Response(cap("30s"), { status: 503 }), PIN);
    await long.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(long.calls).toHaveLength(1);
    const quota = await rig((c) => (isList(c) ? Response.json({}) : new Response(cap("1s", "QUOTA_EXHAUSTED"), { status: 429 })), PIN);
    await quota.call(`/gem/v1beta/models/${MODEL}:generateContent`, { method: "POST", body: REQ });
    expect(quota.calls.filter((c) => !isList(c))).toHaveLength(1);
  });

  test("the model check shows each model's quota; the list that a client gets never carries it", async () => {
    const r = await rig((c) => (isList(c) ? Response.json(LIST_ZERO) : new Response("{}", { status: 404 })), { members: ["a"], app: { name: "gem-pin", target: { kind: "pin", identity: "a" } } });
    const report = await runModelsCheck({ deps: r.deps, apps: await r.store.listApps(), identities: [{ provider: "gemini", identity: "a" }] });
    const entry = report.entries.find((e) => e.id === "gemini.a")!;
    expect(entry.upstream.quota).toEqual([
      { model: MODEL, displayName: "Synthetic One", remainingFraction: 0, resetTime: RESET },
      { model: "other", displayName: "Other", remainingFraction: 0.5, resetTime: RESET },
    ]);
    const list = await r.call("/gem/v1beta/models");
    expect(await list.text()).not.toContain("aisQuota");
    const one = await r.call(`/gem/v1beta/models/${MODEL}`);
    expect(await one.text()).not.toContain("aisQuota");
  });
});
