import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { classifySurface, refusedFamilies, sanitiseSurfacePath, surfaceTableMarkdown, SURFACE } from "../../src/gateway/gemini-surface.ts";
import { cleanPublicError, checkCodeAssistFileRefs, hasDuplicateKeys, parsePublicCall, sseToJsonArray, unwrapJsonText, unwrapSseStream, wrapCountTokens, wrapGenerate } from "../../src/gateway/gemini-wire.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

/** The fixed Gemini surface: the table, the public v1beta routes and the refusals. Every value is synthetic. */

const NOW = new Date("2026-11-30T08:00:00.000Z");
const dec = new TextDecoder();
const MAIN = "gemini-synthetic-1";
const LITE = "gemini-synthetic-lite";
const projectOf = (member: string): string => `SYNTHETIC_FIXTURE-project-${member}`;
const APP_TOKEN_FRAGMENT = "aisg_";

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: "follow" | "error" | "manual" | undefined;
}

interface Rig {
  calls: Call[];
  logs: string[];
  token: string;
  store: CapturingStore;
  geminiState: GeminiState;
  request(path: string, init?: RequestInit & { auth?: boolean }): Promise<Response>;
  rows(): Promise<UsageRow[]>;
}

const sseText = (events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const wrapEvent = (response: unknown): unknown => ({ response, traceId: "SYNTHETIC_FIXTURE-trace", remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: "10" }] });
const part = (text: string, extra: Record<string, unknown> = {}) => ({ candidates: [{ content: { role: "model", parts: [{ text }] }, ...extra }], modelVersion: MAIN, responseId: "SYNTHETIC_FIXTURE-resp" });
const usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 20, cachedContentTokenCount: 40, thoughtsTokenCount: 5, totalTokenCount: 125 };
const LIST = { models: { [MAIN]: { displayName: "Synthetic 1" }, [LITE]: { displayName: "Synthetic Lite" } } };

/** A pool app `gem` of one member. */
async function rig(answer: (call: Call) => Response | Promise<Response>, over: { members?: string[]; creds?: GatewayDeps["creds"]; list?: () => Response | Promise<Response>; metrics?: GatewayDeps["metrics"] } = {}): Promise<Rig> {
  const calls: Call[] = [];
  const logs: string[] = [];
  const store = new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const geminiState = new GeminiState();
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  const creds: GatewayDeps["creds"] =
    over.creds ??
    ({
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) }),
      refreshAfter401: async () => {
        throw new Error("no refresh in this rig");
      },
      markBlocked: async () => undefined,
      loggedOut: async () => false,
    } as unknown as GatewayDeps["creds"]);
  const deps: GatewayDeps = {
    store,
    ledger,
    creds,
    usageFor: async () => undefined,
    poolMembers: async () => over.members ?? ["a"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = typeof init?.body === "string" ? init.body : init?.body ? dec.decode(init.body as Uint8Array) : "";
      const call: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body, redirect: init?.redirect };
      calls.push(call);
      if (url.endsWith("/v1internal:fetchAvailableModels") && !call.headers.has("x-test-own-list")) return over.list ? over.list() : Response.json(LIST);
      return answer(call);
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics: over.metrics ?? noopMetrics,
    log: (line) => void logs.push(line),
    sleep: async () => {},
    geminiState,
  };
  const gw = createGatewayApp(deps);
  return {
    calls,
    logs,
    token: t.token,
    store,
    geminiState,
    request: async (path, init = {}) => {
      const { auth = true, ...rest } = init;
      const headers = { ...(auth ? { "x-goog-api-key": t.token } : {}), ...(rest.headers as Record<string, string> | undefined) };
      const res = await gw.request(`http://gw.test${path}`, { ...rest, headers });
      return new Response(await res.arrayBuffer().catch(() => new ArrayBuffer(0)), { status: res.status, headers: res.headers });
    },
    rows: async () => {
      await ledger.flush();
      return store.written;
    },
  };
}

const upstreamCalls = (r: Rig): Call[] => r.calls.filter((c) => !c.url.endsWith(":fetchAvailableModels"));
const publicBody = { contents: [{ role: "user", parts: [{ text: "hi" }] }], systemInstruction: { parts: [{ text: "be brief" }] }, generationConfig: { temperature: 0.2 } };
const toolBody = { ...publicBody, tools: [{ functionDeclarations: [{ name: "read_file", description: "reads a file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } } }] }], toolConfig: { functionCallingConfig: { mode: "AUTO" } }, labels: { client: "agy" } };
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const STREAM = (events: unknown[]): Response => new Response(sseText(events), { headers: { "content-type": "text/event-stream" } });

describe("gemini surface: the table", () => {
  test("the first matching row decides; no row means default deny with family unknown", () => {
    expect(classifySurface("POST", "/v1beta/models/x:generateContent")).toMatchObject({ verdict: "pass", row: { family: "generate" } });
    expect(classifySurface("POST", "/v1beta/models/x:streamGenerateContent")).toMatchObject({ verdict: "pass", row: { family: "stream" } });
    expect(classifySurface("POST", "/v1beta/models/x:countTokens")).toMatchObject({ verdict: "pass", row: { family: "count" } });
    expect(classifySurface("GET", "/v1/models")).toMatchObject({ verdict: "pass", row: { kind: "list" } });
    expect(classifySurface("GET", "/v1beta/models/x")).toMatchObject({ verdict: "pass", row: { kind: "list" } });
    expect(classifySurface("GET", "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent")).toMatchObject({ verdict: "pass", row: { family: "live", kind: "live" } });
    expect(classifySurface("GET", "/v1beta/live")).toMatchObject({ verdict: "pass", row: { family: "live", kind: "live" } });
    expect(classifySurface("GET", "/ws/other")).toMatchObject({ verdict: "refuse", status: 404, family: "unknown" });
    expect(classifySurface("GET", "/v1beta/models/x:generateContent")).toMatchObject({ verdict: "refuse", status: 404, family: "unknown" });
    // Only the exact spelling passes: a variant is refused as unknown, never forwarded.
    for (const p of ["/V1BETA/models/x:generateContent", "/upload/v1beta/models/x:generateContent", "/v1beta/models/a:b:generateContent", "/v1beta/models/x%3AgenerateContent", "/v1alpha/models/x:generateContent", "/v1beta/Models/x:generateContent", "/v1beta/models/x:GenerateContent", "/v1beta/models/x/y:generateContent", "/oauth2/v2/token", "/v1internal:x/y", "/_prod/v1internal:loadCodeAssist", "/"]) {
      expect(classifySurface("POST", p)).toMatchObject({ verdict: "refuse", status: 404, family: "unknown" });
    }
  });

  test("the docs table is the table of the code", async () => {
    const docs = await Bun.file(new URL("../../docs/agents/gateway.md", import.meta.url)).text();
    expect(docs).toContain(surfaceTableMarkdown());
  });

  test("every refused family names a reason slug and a reason sentence; PASS rows name their upstream and enforcement", () => {
    for (const f of refusedFamilies()) {
      expect(f.slug).toMatch(/^[a-z_]+$/);
      expect(f.reason.length).toBeGreaterThan(20);
    }
    for (const r of SURFACE.filter((x) => x.verdict === "pass")) {
      expect(r.upstream).not.toBe("-");
      expect(r.enforcement.length).toBeGreaterThan(5);
    }
  });

  test("sanitised paths keep the fixed words and nothing else", () => {
    expect(sanitiseSurfacePath("/v1beta/files/abc123SECRETid")).toBe("/v1beta/files/{id}");
    expect(sanitiseSurfacePath("/v1beta/models/gemini-x:generateContent")).toBe("/v1beta/models/{id}:generateContent");
    expect(sanitiseSurfacePath("/v1beta/models/gemini-x:evil@example.invalid")).toBe("/v1beta/models/{id}:{method}");
    expect(sanitiseSurfacePath("/upload/v1beta/files")).toBe("/upload/v1beta/files");
    expect(sanitiseSurfacePath("/zzz/user@example.invalid/SYNTHETIC_FIXTURE_TOKEN")).toBe("/{id}/{id}/{id}");
  });
});

describe("gemini surface: the public v1beta routes", () => {
  test("restored path and body helpers", () => {
    expect(parsePublicCall("/v1beta/models/m:streamGenerateContent")).toEqual({ model: "m", method: "streamGenerateContent" });
    expect(parsePublicCall("/v1beta/models/m:countTokens/")).toEqual({ model: "m", method: "countTokens" });
    expect(parsePublicCall("/v1/models/m:generateContent")).toEqual({ model: "m", method: "generateContent" });
    expect(parsePublicCall("/v1alpha/models/m:generateContent")).toBeUndefined();
    expect(parsePublicCall("/v1beta/models/a%2Fb:generateContent")).toBeUndefined();
    const out = wrapGenerate("m", "p1", new TextEncoder().encode(JSON.stringify({ contents: [], model: "evil", project: "evil", labels: { a: "b" }, RequestId: "x" })), "rid");
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(JSON.parse(dec.decode(out.body))).toEqual({ project: "p1", requestId: "rid", model: "m", request: { contents: [] } });
    expect(wrapGenerate("m", "p1", new TextEncoder().encode(JSON.stringify({ contents: [], cachedContent: "cachedContents/x" }))).kind).toBe("stored_resource");
    // Proto JSON also takes snake_case; stored resources named in tools or parts are refused too.
    for (const body of [{ contents: [], cached_content: "cachedContents/x" }, { contents: [], CachedContent: "x" }, { contents: [], tools: [{ fileSearch: { fileSearchStoreNames: ["s"] } }] }, { contents: [], tools: [{ retrieval: {} }] }, { contents: [{ parts: [{ fileData: { fileUri: "https://example.invalid/v1beta/files/abc" } }] }] }]) {
      expect(wrapGenerate("m", "p1", new TextEncoder().encode(JSON.stringify(body))).kind).toBe("stored_resource");
    }
    // Any fileData is refused on a public call (any case, underscores ignored, any depth); inlineData stays allowed.
    for (const body of [{ contents: [{ parts: [{ fileData: { fileUri: "https://example.invalid/video.mp4" } }] }] }, { contents: [{ parts: [{ file_data: { file_uri: "x" } }] }] }, { contents: [], systemInstruction: { parts: [{ FILEDATA: { fileUri: "x" } }] } }]) {
      expect(wrapGenerate("m", "p1", new TextEncoder().encode(JSON.stringify(body)))).toMatchObject({ kind: "stored_resource", family: "files", slug: "unowned_file_reference" });
    }
    expect(wrapGenerate("m", "p1", new TextEncoder().encode(JSON.stringify({ contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: "SYNTHETIC_FIXTURE" } }] }] }))).kind).toBe("ok");
    expect(wrapGenerate("m", "p1", new TextEncoder().encode("[1]")).kind).toBe("invalid");
    const count = wrapCountTokens("m", new TextEncoder().encode(JSON.stringify({ generateContentRequest: { contents: [{ parts: [{ text: "x" }] }], model: "ignored" } })));
    expect(count.kind === "ok" && JSON.parse(dec.decode(count.body))).toEqual({ request: { model: "models/m", contents: [{ parts: [{ text: "x" }] }] } });
    expect(unwrapJsonText('{"response":{"a":1},"traceId":"t"}')).toBe('{"a":1}');
    expect(unwrapJsonText('{"a":1}')).toBe('{"a":1}');
  });

  test("unwrapSseStream and sseToJsonArray frame the stream", async () => {
    const raw = sseText([wrapEvent(part("a")), wrapEvent(part("b", { finishReason: "STOP" }))]);
    const stream = (): ReadableStream<Uint8Array> => new Response(raw).body!;
    const sse = await new Response(unwrapSseStream(stream())).text();
    expect(sse).toBe(sseText([part("a"), part("b", { finishReason: "STOP" })]));
    const array = JSON.parse(await new Response(sseToJsonArray(unwrapSseStream(stream()))).text()) as unknown[];
    expect(array).toEqual([part("a"), part("b", { finishReason: "STOP" })]);
    expect(await new Response(sseToJsonArray(new Response("").body!)).text()).toBe("[]");
  });

  test("a public body that is not a Gemini request gets the same body_invalid text as a Code Assist body", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("never"))));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent?key=${r.token}`, { method: "POST", auth: false, headers: { "content-type": "application/json" }, body: "[1,2]" });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ais-gateway-error")).toBe("body_invalid");
    expect(await res.text()).toContain("the request body is not one JSON object");
    expect(upstreamCalls(r)).toHaveLength(0);
  });

  test("a usage miss shows the upstream envelope before the public response is reframed", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("SYNTHETIC_FIXTURE-response-text"))));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(toolBody));
    expect(res.status).toBe(200);
    const line = r.logs.find((log) => log.includes('"event":"request"'))!;
    const log = JSON.parse(line);
    expect(log).toMatchObject({
      tap: "none", method: "POST", path: "/gem/v1beta/models/{id}:generateContent", upstreamContentType: "application/json",
      responseShape: { format: "json", paths: expect.arrayContaining(["$.response:object", "$.response.candidates:array"]) },
    });
    expect(line).not.toContain("SYNTHETIC_FIXTURE");
    expect(await res.json()).toEqual(part("SYNTHETIC_FIXTURE-response-text"));
  });

  test("generateContent: the envelope has the member project, the model and the body; the app token and the client headers never go upstream", async () => {
    const r = await rig(() => Response.json(wrapEvent({ ...part("hello"), usageMetadata })));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent?key=${r.token}&x=1`, { ...post(toolBody), auth: false, headers: { "content-type": "application/json", "x-goog-user-project": "SYNTHETIC_FIXTURE-billing", "x-goog-api-client": "genai-js/1.0" } });
    expect(res.status).toBe(200);
    const answer = (await res.json()) as Record<string, unknown>;
    // Unwrapped: the public shape, with no envelope and no credit balances.
    expect(answer).toEqual({ ...part("hello"), usageMetadata });
    const [c] = upstreamCalls(r);
    expect(c!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent");
    expect(c!.redirect).toBe("manual");
    const sent = JSON.parse(c!.body) as { project: string; model: string; requestId: string; request: Record<string, unknown> };
    expect(sent.project).toBe(projectOf("a"));
    expect(sent.model).toBe(MAIN);
    expect(sent.requestId).toMatch(/^agent\//);
    expect(Object.keys(sent.request).sort()).toEqual(["contents", "generationConfig", "systemInstruction", "toolConfig", "tools"]);
    expect(JSON.stringify(sent.request)).not.toContain("labels");
    expect(c!.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    expect(c!.headers.get("x-goog-user-project")).toBeNull();
    expect(c!.headers.get("x-goog-api-client")).toBeNull();
    for (const [k, v] of c!.headers) expect(`${k}=${v}`).not.toContain(APP_TOKEN_FRAGMENT);
    expect(c!.url).not.toContain("key=");
    expect(c!.body).not.toContain(r.token);
    for (const line of r.logs) expect(line).not.toContain(r.token);
    const [row] = await r.rows();
    expect(row).toMatchObject({ provider: "gemini", model: MAIN, inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, status: "ok" });
  });

  test("streamGenerateContent with alt=sse: SSE events unwrapped, tools out, usage counted", async () => {
    const call = { functionCall: { name: "read_file", args: { path: "a.txt" } } };
    const r = await rig(() => STREAM([wrapEvent(part("think")), wrapEvent({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "hmm" }, call] }, finishReason: "STOP" }], usageMetadata, modelVersion: MAIN })]));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent?alt=sse`, post(toolBody));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    const events = text.split("\n\n").filter(Boolean).map((e) => JSON.parse(e.replace(/^data: /, "")) as { candidates: Array<{ content: { parts: unknown[] }; finishReason?: string }> });
    expect(events).toHaveLength(2);
    expect(events[1]!.candidates[0]!.content.parts).toEqual([{ thought: true, text: "hmm" }, call]);
    expect(events[1]!.candidates[0]!.finishReason).toBe("STOP");
    expect(text).not.toContain("traceId");
    expect(text).not.toContain("remainingCredits");
    const [c] = upstreamCalls(r);
    expect(c!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    const [row] = await r.rows();
    expect(row).toMatchObject({ model: MAIN, inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, streamed: true, stopReason: "STOP", toolCalls: 1, toolNames: ["read_file"] });
  });

  test("streamGenerateContent without alt=sse: the client gets a JSON array, the upstream is still SSE, usage is counted", async () => {
    const r = await rig(() => STREAM([wrapEvent(part("a")), wrapEvent({ ...part("b", { finishReason: "STOP" }), usageMetadata })]));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent`, post(publicBody));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const array = (await res.json()) as unknown[];
    expect(array).toHaveLength(2);
    expect(array[0]).toEqual(part("a"));
    expect(upstreamCalls(r)[0]!.url).toEndWith("streamGenerateContent?alt=sse");
    const [row] = await r.rows();
    expect(row).toMatchObject({ model: MAIN, inputTokens: 60, outputTokens: 25, cacheReadTokens: 40 });
  });

  test("countTokens: the Cloud Code envelope, no pre-flight model list fetch, no usage tokens", async () => {
    const r = await rig(() => Response.json({ totalTokens: 7 }));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:countTokens`, post({ contents: publicBody.contents, generateContentRequest: undefined }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ totalTokens: 7 });
    const sent = JSON.parse(upstreamCalls(r)[0]!.body) as unknown;
    expect(sent).toEqual({ request: { model: `models/${MAIN}`, contents: publicBody.contents } });
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(0);
    // countTokens is meta (owner rule, 5 Dec 2026): no ledger row.
    expect(await r.rows()).toHaveLength(0);
  });

  test("countTokens is no usage tap miss", async () => {
    const taps: string[] = [];
    const r = await rig(() => Response.json({ totalTokens: 5 }), { metrics: { ...noopMetrics, usageTap: (e: { result: string }) => void taps.push(e.result) } as unknown as GatewayDeps["metrics"] });
    const res = await r.request("/gem/v1beta/models/gemini-x:countTokens", post({ contents: publicBody.contents }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ totalTokens: 5 });
    expect(taps).toEqual([]);
  });

  test("a chat call succeeds without fetching the live model list, even when the live list endpoint is unavailable", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("ok"))), {
      list: () => new Response(JSON.stringify({ error: { code: 503, message: "Unavailable", status: "UNAVAILABLE" } }), { status: 503, headers: { "content-type": "application/json" } }),
    });
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res.status).toBe(200);
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(0);
    expect(upstreamCalls(r)).toHaveLength(1);
    expect(r.geminiState.cachedLiveModels("gem", NOW.getTime())).toBeUndefined();
  });

  test("an unknown model is forwarded upstream, returns the upstream error, and invalidates the cached live model list", async () => {
    const upstream404 = JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } });
    const r = await rig(() => new Response(upstream404, { status: 404, headers: { "content-type": "application/json" } }));
    // Populate the cached live models list via GET /models first.
    const listed = await r.request("/gem/v1beta/models");
    expect(listed.status).toBe(200);
    expect(r.geminiState.cachedLiveModels("gem", NOW.getTime())?.has(MAIN)).toBe(true);
    // Call an unknown model: it must reach upstream, return the upstream 404, and invalidate the cache.
    const res = await r.request("/gem/v1beta/models/gemini-not-in-the-pool:generateContent", post(publicBody));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: number; status: string; message: string } };
    expect(body.error).toMatchObject({ code: 404, status: "NOT_FOUND", message: "Requested entity was not found." });
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(upstreamCalls(r)).toHaveLength(1);
    expect(r.geminiState.cachedLiveModels("gem", NOW.getTime())).toBeUndefined();
    // A subsequent GET /models refreshes and repopulates the cache cleanly.
    const listedAgain = await r.request("/gem/v1beta/models");
    expect(listedAgain.status).toBe(200);
    expect(r.geminiState.cachedLiveModels("gem", NOW.getTime())?.has(MAIN)).toBe(true);
  });

  test("cold cache populates live model list once for thinking-level mapping and reuses cache on subsequent calls", async () => {
    const listWithLevels = { models: { "gemini-4-neon-low": { displayName: "Gemini 4 Neon Low" }, "gemini-4-neon-medium": { displayName: "Gemini 4 Neon Medium" } } };
    const r = await rig(() => Response.json(wrapEvent(part("ok"))), { list: () => Response.json(listWithLevels) });
    // Cold geminiState (no prior GET /models): first request with thinkingLevel fetches the model list once and maps to gemini-4-neon-medium.
    const bodyWithLevel = { ...publicBody, generationConfig: { thinkingConfig: { thinkingLevel: "medium" } } };
    const first = await r.request("/gem/v1beta/models/gemini-4-neon:generateContent", post(bodyWithLevel));
    expect(first.status).toBe(200);
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(1);
    expect((JSON.parse(upstreamCalls(r)[0]!.body) as { model: string }).model).toBe("gemini-4-neon-medium");
    // Second chat request reuses the cached model list with zero extra list fetches.
    const second = await r.request("/gem/v1beta/models/gemini-4-neon:generateContent", post(bodyWithLevel));
    expect(second.status).toBe(200);
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(1);
    expect((JSON.parse(upstreamCalls(r)[1]!.body) as { model: string }).model).toBe("gemini-4-neon-medium");
  });

  test("failed live model list fetch on cold cache still proceeds upstream without synthetic 503", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("ok"))), {
      list: () => new Response(JSON.stringify({ error: { code: 503, message: "Unavailable", status: "UNAVAILABLE" } }), { status: 503, headers: { "content-type": "application/json" } }),
    });
    const bodyWithLevel = { ...publicBody, generationConfig: { thinkingConfig: { thinkingLevel: "medium" } } };
    const res = await r.request("/gem/v1beta/models/gemini-4-neon:generateContent", post(bodyWithLevel));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(r.calls.filter((c) => c.url.endsWith(":fetchAvailableModels"))).toHaveLength(1);
    expect(upstreamCalls(r)).toHaveLength(1);
    expect((JSON.parse(upstreamCalls(r)[0]!.body) as { model: string }).model).toBe("gemini-4-neon");
  });

  test("auth: x-goog-api-key, Authorization Bearer and the key query all work; a wrong key is 401; the key never reaches the log", async () => {
    const r = await rig(() => Response.json({ models: [] }));
    for (const init of [{ headers: { "x-goog-api-key": r.token }, auth: false }, { headers: { authorization: `Bearer ${r.token}` }, auth: false }] as Array<RequestInit & { auth?: boolean }>) {
      expect((await r.request("/gem/v1beta/models", init)).status).toBe(200);
    }
    expect((await r.request(`/gem/v1beta/models?key=${r.token}&pageSize=5`, { auth: false })).status).toBe(200);
    expect((await r.request("/gem/v1beta/models?key=aisg_wrong_SYNTHETIC_FIXTURE", { auth: false })).status).toBe(401);
    for (const line of r.logs) expect(line).not.toContain(r.token);
  });

  test("a bad body is 400 and a cachedContent body is refused 403 with the family; no upstream call", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("x"))));
    const bad = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, { method: "POST", body: "[1]", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    const cached = await r.request(`/gem/v1beta/models/${MAIN}:generateContent?key=SYNTHETIC_FIXTURE-secret-key`, post({ ...publicBody, cachedContent: "cachedContents/SYNTHETIC_FIXTURE-cache-id" }));
    expect(cached.status).toBe(403);
    const text = await cached.text();
    expect(text).toContain("cachedContents");
    expect(text).toContain("stored_resource_cached_contents");
    expect(text).not.toContain("SYNTHETIC_FIXTURE-cache-id");
    expect(text).not.toContain("SYNTHETIC_FIXTURE-secret-key");
    expect(upstreamCalls(r)).toHaveLength(0);
  });

  test("an upstream error keeps its status and Google shape; a non-JSON error becomes a Google error of the same status", async () => {
    const quota = JSON.stringify({ error: { code: 429, message: "Quota", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } }] } });
    const r = await rig(() => new Response(quota, { status: 429, headers: { "content-type": "application/json" } }));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { status: string } }).error.status).toBe("RESOURCE_EXHAUSTED");
    const html = await rig(() => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    const res2 = await html.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res2.status).toBe(502);
    expect(((await res2.json()) as { error: { code: number } }).error.code).toBe(502);
  });

  test("a redirect from the upstream is never followed or relayed: 502, and only one host is asked", async () => {
    const r = await rig(() => new Response(null, { status: 302, headers: { location: "https://other.example.invalid/steal" } }));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_redirect");
    expect(r.calls.every((c) => c.url.startsWith("https://daily-cloudcode-pa.googleapis.com/") && c.redirect === "manual")).toBe(true);
    expect(JSON.stringify(r.calls.map((c) => c.url))).not.toContain("other.example");
  });

  test("a member with no project makes no call", async () => {
    const creds = { get: async (_p: string, identity: string) => ({ identity, accessToken: "tok-SYNTHETIC_FIXTURE" }), refreshAfter401: async () => { throw new Error("x"); }, markBlocked: async () => undefined, loggedOut: async () => false } as unknown as GatewayDeps["creds"];
    const r = await rig(() => Response.json({}), { creds });
    // The list needs a project too, so the model bound cannot be read: nothing goes out.
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect([502, 503]).toContain(res.status);
    expect(upstreamCalls(r)).toHaveLength(0);
  });
});

describe("gemini surface: agy 1.5.20 gateway-mode sequence", () => {
  test("the four calls in order: list v1beta with pageSize, list v1, helper stream (no tools), main stream (tools); 200s, SSE, usage for both streams", async () => {
    const r = await rig((c) => {
      const model = /models\/([^:]+):/.exec(c.url) ?? /v1internal:stream/.exec(c.url);
      void model;
      const sent = JSON.parse(c.body) as { model: string };
      return STREAM([wrapEvent(part(`from ${sent.model}`)), wrapEvent({ ...part("done", { finishReason: "STOP" }), usageMetadata, modelVersion: sent.model })]);
    });
    const h = { "x-goog-api-key": r.token, "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)", "x-goog-ext-525006001-bin": "SYNTHETIC_FIXTURE" };
    const l1 = await r.request("/gem/v1beta/models?pageSize=1000", { headers: h, auth: false });
    expect(l1.status).toBe(200);
    const list1 = (await l1.json()) as { models: Array<{ name: string }> };
    expect(list1.models.map((m) => m.name).sort()).toEqual([`models/${MAIN}`, `models/${LITE}`]);
    const l2 = await r.request("/gem/v1/models", { headers: h, auth: false });
    expect(l2.status).toBe(200);
    expect(((await l2.json()) as { models: unknown[] }).models).toHaveLength(2);
    const helper = await r.request(`/gem/v1beta/models/${LITE}:streamGenerateContent?alt=sse`, { ...post({ contents: publicBody.contents, systemInstruction: publicBody.systemInstruction, labels: { x: "y" }, generationConfig: {} }), headers: { ...h, "content-type": "application/json" }, auth: false });
    expect(helper.status).toBe(200);
    expect(await helper.text()).toContain(`from ${LITE}`);
    const main = await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent?alt=sse`, { ...post(toolBody), headers: { ...h, "content-type": "application/json" }, auth: false });
    expect(main.status).toBe(200);
    expect(main.headers.get("content-type")).toContain("text/event-stream");
    expect(await main.text()).toContain(`from ${MAIN}`);
    const streams = upstreamCalls(r);
    expect(streams.map((c) => (JSON.parse(c.body) as { model: string }).model)).toEqual([LITE, MAIN]);
    expect(streams.every((c) => c.url.endsWith("streamGenerateContent?alt=sse"))).toBe(true);
    const rows = (await r.rows()).filter((x) => x.streamed);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, status: "ok" });
  });
});

describe("gemini surface: refusals", () => {
  const refusals: Array<{ family: string; slug: string; method: string; path: string }> = [
    { family: "files", slug: "stored_resource_files", method: "GET", path: "/gem/v1beta/files/SYNTHETIC_FIXTURE-file-id" },
    { family: "files", slug: "stored_resource_files", method: "POST", path: "/gem/upload/v1beta/files" },
    { family: "cachedContents", slug: "stored_resource_cached_contents", method: "POST", path: "/gem/v1beta/cachedContents" },
    { family: "batches", slug: "stored_resource_batches", method: "GET", path: "/gem/v1beta/batches/SYNTHETIC_FIXTURE-batch" },
    { family: "batches", slug: "stored_resource_batches", method: "POST", path: `/gem/v1beta/models/${MAIN}:batchGenerateContent` },
    { family: "tunedModels", slug: "stored_resource_tuned_models", method: "POST", path: "/gem/v1beta/tunedModels/SYNTHETIC_FIXTURE-tuned:generateContent" },
    { family: "corpora", slug: "stored_resource_corpora", method: "GET", path: "/gem/v1beta/corpora/SYNTHETIC_FIXTURE-corpus" },
    { family: "corpora", slug: "stored_resource_corpora", method: "GET", path: "/gem/v1beta/fileSearchStores/SYNTHETIC_FIXTURE-store" },
    { family: "operations", slug: "long_running_operations", method: "GET", path: "/gem/v1beta/operations/SYNTHETIC_FIXTURE-op" },
    { family: "operations", slug: "long_running_operations", method: "GET", path: `/gem/v1beta/models/${MAIN}/operations/SYNTHETIC_FIXTURE-op` },
    { family: "account", slug: "account_change", method: "POST", path: "/gem/v1internal:onboardUser" },
    { family: "account", slug: "account_change", method: "POST", path: "/gem/v1internal:setCodeAssistGlobalUserSetting" },
    { family: "embeddings", slug: "no_quota_path_embeddings", method: "POST", path: `/gem/v1beta/models/${MAIN}:embedContent` },
    { family: "embeddings", slug: "no_quota_path_embeddings", method: "POST", path: `/gem/v1beta/models/${MAIN}:batchEmbedContents` },
    { family: "predict", slug: "no_quota_path_predict", method: "POST", path: "/gem/v1beta/models/imagen-synthetic:predict" },
    { family: "predict", slug: "no_quota_path_predict", method: "POST", path: "/gem/v1beta/models/veo-synthetic:predictLongRunning" },
  ];

  for (const c of refusals) {
    test(`${c.method} ${c.path.replace(/SYNTHETIC_FIXTURE-[a-z]+/, "{id}")} is refused 403 (${c.family}); the body names family, slug and a sanitised path; no upstream call`, async () => {
      const r = await rig(() => Response.json({}));
      const res = await r.request(`${c.path}?key=SYNTHETIC_FIXTURE-query-secret&pageToken=SYNTHETIC_FIXTURE-page`, { method: c.method, ...(c.method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-ais-gateway-error")).toBe(c.slug);
      const text = await res.text();
      expect(text.length).toBeGreaterThan(40);
      const body = JSON.parse(text) as { error: { code: number; status: string; message: string; details: Array<{ reason: string; metadata: Record<string, string> }> } };
      expect(body.error).toMatchObject({ code: 403, status: "PERMISSION_DENIED" });
      expect(body.error.message).toContain(`family ${c.family}`);
      expect(body.error.message).toContain(c.slug);
      expect(body.error.details[0]).toMatchObject({ reason: c.slug, metadata: { family: c.family, method: c.method } });
      expect(body.error.details[0]!.metadata.path).toStartWith("/gem/");
      // Neither the response nor the gateway log holds the query secret or any resource id.
      const everything = text + r.logs.join("\n");
      expect(everything).not.toContain("SYNTHETIC_FIXTURE-query-secret");
      expect(everything).not.toContain("SYNTHETIC_FIXTURE-page");
      expect(everything).not.toMatch(/SYNTHETIC_FIXTURE-(file-id|batch|tuned|corpus|store|op)/);
      expect(r.calls).toHaveLength(0);
      const line = r.logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request");
      expect(line).toMatchObject({ status: "rejected", http: 403 });
      expect(String(line?.path)).toStartWith("/gem/");
    });
  }

  test("an unknown path is 404 with the same body (family unknown); nothing is empty or bare", async () => {
    const r = await rig(() => Response.json({}));
    for (const [method, path] of [["POST", "/gem/v1beta/models/x/y:generateContent"], ["GET", "/gem/oauth2/v2/userinfo"], ["POST", "/gem/v1internal:SYNTHETIC_FIXTURE_unknown"], ["GET", "/gem/v1alpha/SYNTHETIC_FIXTURE-thing"], ["DELETE", `/gem/v1beta/models/${MAIN}`]] as const) {
      const res = await r.request(`${path}?key=SYNTHETIC_FIXTURE-query-secret`, { method });
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { message: string; status: string; details: Array<{ reason: string; metadata: { family: string; path: string } }> } };
      expect(body.error.status).toBe("NOT_FOUND");
      expect(body.error.details[0]!.metadata.family).toBe("unknown");
      expect(body.error.message).toContain("family unknown");
      expect(JSON.stringify(body)).not.toContain("SYNTHETIC_FIXTURE");
    }
    expect(r.logs.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
    expect(r.calls).toHaveLength(0);
  });

  test("a wrong token is 401 before any family answer", async () => {
    const r = await rig(() => Response.json({}));
    const res = await r.request("/gem/v1beta/files", { auth: false, headers: { "x-goog-api-key": "aisg_wrong_SYNTHETIC_FIXTURE" } });
    expect(res.status).toBe(401);
  });
});

describe("gemini surface: review fixes", () => {
  test("H1/H2: a Code Assist call keeps the behaviour of main: no model bound, every method passes upstream except the account writes", async () => {
    const r = await rig((c) => (c.url.endsWith(":countTokens") ? Response.json({ totalTokens: 3 }) : Response.json(wrapEvent({ ...part("ok"), usageMetadata }))));
    // A model that the chat list does not hold (agy uses tab, command and image models here) is not refused.
    const gen = await r.request("/gem/v1internal:generateContent", post({ project: "SYNTHETIC_FIXTURE-cached", model: "models/gemini-tab-model-not-listed", request: { contents: [] } }));
    expect(gen.status).toBe(200);
    // The Gemini CLI countTokens shape has no top-level model.
    const count = await r.request("/gem/v1internal:countTokens", post({ request: { model: "models/gemini-x", contents: [] } }));
    expect(count.status).toBe(200);
    for (const method of ["writeTrajectoryAcls", "recordCodeAssistMetrics", "embedContent", "getCodeAssistGlobalUserSetting"]) {
      const res = await r.request(`/gem/v1internal:${method}`, post({ trajectoryId: "SYNTHETIC_FIXTURE-traj" }));
      expect(res.status).toBe(200);
    }
    const urls = upstreamCalls(r).map((c) => c.url);
    expect(urls).toContain("https://daily-cloudcode-pa.googleapis.com/v1internal:writeTrajectoryAcls");
    expect(urls).toContain("https://daily-cloudcode-pa.googleapis.com/v1internal:embedContent");
    // Only the account writes are refused.
    for (const method of ["onboardUser", "setCodeAssistGlobalUserSetting"]) expect((await r.request(`/gem/v1internal:${method}`, post({}))).status).toBe(403);
    expect(urls).not.toContain("https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser");
  });

  test("only a valid quota reset survives the public error filter and the client message", () => {
    const stamp = "2031-06-20T11:00:00.000Z";
    const clean = (quotaResetTimeStamp: string, reason = "QUOTA_EXHAUSTED", status = 429) => cleanPublicError(status,
      new TextEncoder().encode(JSON.stringify({ error: { code: status, message: "Quota", details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, metadata: { quotaResetTimeStamp, consumer: "private" } },
      ] } }))).error;
    expect(clean(stamp)).toEqual({ code: 429, status: "RESOURCE_EXHAUSTED", message: `Quota Resets at ${stamp}.`,
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetTimeStamp: stamp } }] });
    for (const error of [clean("2031-02-30T11:00:00Z"), clean(stamp + " private"), clean(stamp, "VALIDATION_REQUIRED"), clean(stamp, undefined, 403)]) {
      expect(error.message).toBe("Quota");
      expect(JSON.stringify(error)).not.toMatch(/metadata|private/);
    }
  });

  test("M1: a public upstream error is rebuilt: no project, email or link; reason, quota reset and retry delay stay", async () => {
    const dirty = JSON.stringify({
      error: {
        code: 403,
        message: `Verify at https://accounts.example.invalid/verify?token=SYNTHETIC_FIXTURE-t for user@example.invalid in projects/${projectOf("a")}`,
        status: "PERMISSION_DENIED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", domain: "example.invalid", metadata: { consumer: `projects/${projectOf("a")}`, validationLink: "https://accounts.example.invalid/v", quotaResetDelay: "3600s" } },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" },
          { "@type": "type.googleapis.com/google.rpc.Help", links: [{ url: "https://accounts.example.invalid/help" }] },
        ],
      },
    });
    const r = await rig(() => new Response(dirty, { status: 403, headers: { "content-type": "application/json" } }));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res.status).toBe(403);
    const text = await res.text();
    for (const secret of [projectOf("a"), "user@example.invalid", "accounts.example.invalid", "SYNTHETIC_FIXTURE-t", "validationLink", "consumer"]) expect(text).not.toContain(secret);
    const body = JSON.parse(text) as { error: { status: string; details: Array<Record<string, unknown>> } };
    expect(body.error.status).toBe("PERMISSION_DENIED");
    expect(body.error.details).toEqual([
      { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", metadata: { quotaResetDelay: "3600s" } },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "7s" },
    ]);
  });

  test("M2: snake_case cachedContent, a file search tool and a Files API part are refused 403 with their family; no upstream call", async () => {
    const r = await rig(() => Response.json(wrapEvent(part("x"))));
    for (const [body, family] of [
      [{ ...publicBody, cached_content: "cachedContents/SYNTHETIC_FIXTURE-c" }, "cachedContents"],
      [{ ...publicBody, tools: [{ fileSearch: { fileSearchStoreNames: ["fileSearchStores/SYNTHETIC_FIXTURE-s"] } }] }, "corpora"],
      [{ contents: [{ parts: [{ fileData: { fileUri: "https://example.invalid/v1beta/files/SYNTHETIC_FIXTURE-f" } }] }] }, "files"],
    ] as const) {
      const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(body));
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain(`family ${family}`);
      expect(text).not.toContain("SYNTHETIC_FIXTURE-");
    }
    expect(upstreamCalls(r)).toHaveLength(0);
  });

  test("M3: a JSON-array stream counts usage from its events when the stream breaks", async () => {
    const enc = new TextEncoder();
    const r = await rig(() => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(enc.encode(sseText([wrapEvent({ ...part("a"), usageMetadata })])));
              return;
            }
            c.error(new Error("upstream broke"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const res = await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent`, post(publicBody));
    expect(res.status).toBe(200);
    const [row] = await r.rows();
    expect(row).toMatchObject({ status: "stream_error", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40 });
  });

  test("M3: a JSON answer over the tap limit still counts usage", async () => {
    const big = "x".repeat(5 * 1024 * 1024);
    const r = await rig(() => Response.json(wrapEvent({ ...part(big), usageMetadata })));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post(publicBody));
    expect(res.status).toBe(200);
    expect((await res.text()).length).toBeGreaterThan(5 * 1024 * 1024);
    const [row] = await r.rows();
    expect(row).toMatchObject({ status: "ok", inputTokens: 60, outputTokens: 25 });
  });

  test("L2: the live list is used when stale for a short time only, and one shared read is not tied to one client", async () => {
    const state = new GeminiState();
    const t0 = 1_000_000;
    expect([...(await state.liveModels("a", t0, async () => new Set(["m"])))!]).toEqual(["m"]);
    const failing = async (): Promise<Set<string>> => {
      throw new Error("down");
    };
    expect([...(await state.liveModels("a", t0 + 60_000, failing))!]).toEqual(["m"]);
    expect(await state.liveModels("a", t0 + 25 * 60 * 60_000, failing)).toBeUndefined();
    let calls = 0;
    const slow = async (): Promise<Set<string>> => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Set(["n"]);
    };
    const [x, y] = await Promise.all([state.liveModels("b", t0, slow), state.liveModels("b", t0, slow)]);
    expect(calls).toBe(1);
    expect(x).toBe(y);
  });
});

describe("gemini surface: file references", () => {
  test("a public call with any fileData part is refused 403 (family files, unowned_file_reference), the URI is never echoed, and inlineData passes", async () => {
    const r = await rig((c) => (c.url.endsWith(":countTokens") ? Response.json({ totalTokens: 1 }) : Response.json(wrapEvent({ ...part("ok"), usageMetadata }))));
    const uri = "https://example.invalid/v1beta/files/SYNTHETIC_FIXTURE-unowned-file";
    const bodies: Array<[string, unknown]> = [
      ["generateContent", { contents: [{ role: "user", parts: [{ fileData: { mimeType: "video/mp4", fileUri: uri } }] }] }],
      ["streamGenerateContent", { contents: [{ role: "user", parts: [{ file_data: { mime_type: "video/mp4", file_uri: uri } }] }] }],
      ["countTokens", { contents: [{ role: "user", parts: [{ FileData: { fileUri: uri } }] }] }],
      ["generateContent", { contents: [{ parts: [{ text: "x" }] }], systemInstruction: { parts: [{ fileData: { fileUri: uri } }] } }],
    ];
    for (const [method, body] of bodies) {
      const res = await r.request(`/gem/v1beta/models/${MAIN}:${method}?alt=sse`, post(body));
      expect(res.status).toBe(403);
      expect(res.headers.get("x-ais-gateway-error")).toBe("unowned_file_reference");
      const text = await res.text();
      expect(text).toContain("family files");
      expect(text).not.toContain("SYNTHETIC_FIXTURE");
      expect(text).not.toContain("example.invalid");
    }
    expect(r.logs.join("\n")).not.toContain("SYNTHETIC_FIXTURE-unowned-file");
    expect(upstreamCalls(r)).toHaveLength(0);
    const inline = await r.request(`/gem/v1beta/models/${MAIN}:generateContent`, post({ contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "SYNTHETIC_FIXTURE" } }] }] }));
    expect(inline.status).toBe(200);
    expect(upstreamCalls(r)).toHaveLength(1);
  });

  test("on v1internal only a fileUri that names a stored resource is refused; every other body passes as on main", async () => {
    const r = await rig(() => Response.json(wrapEvent({ ...part("ok"), usageMetadata })));
    const env = (fileUri: string) => ({ project: "x", model: `models/${MAIN}`, request: { contents: [{ parts: [{ fileData: { fileUri } }] }] } });
    for (const uri of ["https://example.invalid/v1beta/files/SYNTHETIC_FIXTURE-f", "files/SYNTHETIC_FIXTURE-f", "cachedContents/SYNTHETIC_FIXTURE-c", "gs://synthetic-bucket/SYNTHETIC_FIXTURE.mp4"]) {
      const res = await r.request("/gem/v1internal:generateContent", post(env(uri)));
      expect(res.status).toBe(403);
      expect(res.headers.get("x-ais-gateway-error")).toBe("unowned_file_reference");
      expect(await res.text()).not.toContain("SYNTHETIC_FIXTURE");
    }
    expect(upstreamCalls(r)).toHaveLength(0);
    for (const body of [env("https://example.invalid/video.mp4"), { project: "x", model: `models/${MAIN}`, request: { contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: "SYNTHETIC_FIXTURE" } }] }] } }]) {
      expect((await r.request("/gem/v1internal:generateContent", post(body))).status).toBe(200);
    }
    expect(upstreamCalls(r)).toHaveLength(2);
  });
});

describe("gemini surface: regression tests of the fixture probe (H1, H2)", () => {
  test("POST /v1internal:countTokens with the model only in request.model passes upstream (not 400 model_required)", async () => {
    const r = await rig(() => Response.json({ totalTokens: 4 }));
    const res = await r.request("/gem/v1internal:countTokens", post({ request: { model: "models/gemini-not-in-any-list", contents: [{ parts: [{ text: "x" }] }] } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(upstreamCalls(r).map((c) => c.url)).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:countTokens"]);
  });

  test("POST /v1internal:writeTrajectoryAcls passes upstream (not 403 account_change)", async () => {
    const r = await rig(() => Response.json({}));
    const res = await r.request("/gem/v1internal:writeTrajectoryAcls", post({ trajectoryId: "SYNTHETIC_FIXTURE-trajectory" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    const calls = upstreamCalls(r);
    expect(calls.map((c) => c.url)).toEqual(["https://daily-cloudcode-pa.googleapis.com/v1internal:writeTrajectoryAcls"]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
  });

  test("public query-key auth, JSON, SSE and count stay green together", async () => {
    const r = await rig((c) => (c.url.endsWith(":countTokens") ? Response.json({ totalTokens: 2 }) : c.url.includes("streamGenerateContent") ? STREAM([wrapEvent({ ...part("s"), usageMetadata })]) : Response.json(wrapEvent({ ...part("j"), usageMetadata }))));
    const q = `?key=${r.token}`;
    expect((await r.request(`/gem/v1beta/models/${MAIN}:generateContent${q}`, { ...post(publicBody), auth: false })).status).toBe(200);
    expect((await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent${q}&alt=sse`, { ...post(publicBody), auth: false })).status).toBe(200);
    expect((await r.request(`/gem/v1/models/${MAIN}:countTokens${q}`, { ...post({ contents: publicBody.contents }), auth: false })).status).toBe(200);
  });
});

describe("gemini surface: file reference checks are complete (delta review N1 to N6)", () => {
  const enc = new TextEncoder();
  const filePart = { fileData: { fileUri: "https://example.invalid/v1beta/files/SYNTHETIC_FIXTURE-f" } };
  const text = { parts: [{ text: "x" }] };

  test("N1: a fileData part after 200 contents or 200 parts is still refused; a nesting limit refuses", () => {
    const manyContents = { contents: [...Array.from({ length: 250 }, () => ({ role: "user", ...text })), { role: "user", parts: [filePart] }] };
    expect(wrapGenerate("m", "p", enc.encode(JSON.stringify(manyContents)))).toMatchObject({ kind: "stored_resource", slug: "unowned_file_reference" });
    const manyParts = { contents: [{ role: "user", parts: [...Array.from({ length: 250 }, () => ({ text: "x" })), filePart] }] };
    expect(wrapGenerate("m", "p", enc.encode(JSON.stringify(manyParts)))).toMatchObject({ kind: "stored_resource", slug: "unowned_file_reference" });
    expect(wrapCountTokens("m", enc.encode(JSON.stringify({ generateContentRequest: manyParts })))).toMatchObject({ kind: "stored_resource", slug: "unowned_file_reference" });
    const deep = (n: number): unknown => (n === 0 ? { text: "x" } : { functionResponse: { name: "f", parts: [deep(n - 1)] } });
    expect(wrapGenerate("m", "p", enc.encode(JSON.stringify({ contents: [{ parts: [deep(9)] }] })))).toMatchObject({ kind: "stored_resource", slug: "file_scan_limit" });
    expect(wrapGenerate("m", "p", enc.encode(JSON.stringify({ contents: [{ parts: [deep(3)] }] }))).kind).toBe("ok");
  });

  test("N5: a tool schema or a function argument named fileData is not a file reference", () => {
    const body = {
      contents: [{ parts: [{ functionCall: { name: "f", args: { fileData: "x" } } }] }],
      tools: [{ functionDeclarations: [{ name: "f", parameters: { type: "OBJECT", properties: { fileData: { type: "STRING" } } } }] }],
    };
    expect(wrapGenerate("m", "p", enc.encode(JSON.stringify(body))).kind).toBe("ok");
  });

  test("N3: what is checked is what is sent: a duplicate key cannot hide a file reference on a public call", () => {
    const raw = `{"contents":[{"parts":[${JSON.stringify(filePart)}]}],"contents":[{"parts":[{"text":"x"}]}]}`;
    const out = wrapGenerate("m", "p", enc.encode(raw));
    // JSON.parse keeps the last value; the body that goes out is that parsed value, so the file part is gone, never forwarded.
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") expect(dec.decode(out.body)).not.toContain("fileData");
    const dupCall = checkCodeAssistFileRefs(enc.encode(`{"request":{"contents":[{"parts":[{"fileData":{"fileUri":"files/x"}}]}]},"request":{"contents":[]}}`));
    expect(dupCall.kind).toBe("rewritten");
    if (dupCall.kind === "rewritten") expect(dec.decode(dupCall.body)).toBe('{"request":{"contents":[]}}');
  });

  test("N2/N4: Code Assist decides on the parsed JSON: an escaped key, a long array, white space and a gs:// case are all refused; others pass", () => {
    const refuse = (json: string): string => checkCodeAssistFileRefs(enc.encode(json)).kind;
    expect(refuse('{"request":{"contents":[{"parts":[{"fileData":{"file\\u0055ri":"files/x"}}]}]}}')).toBe("refuse");
    const long = Array.from({ length: 700 }, () => ({ text: "x" }));
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [...long, { fileData: { fileUri: "files/x" } }] }] } }))).toBe("refuse");
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [{ fileData: { fileUri: "  files/x" } }] }] } }))).toBe("refuse");
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [{ file_data: { file_uri: "\tGS://bucket/x" } }] }] } }))).toBe("refuse");
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [{ fileData: { fileUri: "cachedContents/x" } }] }] } }))).toBe("refuse");
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [{ fileData: { fileUri: "https://example.invalid/clip.mp4" } }] }] } }))).toBe("unchanged");
    expect(refuse(JSON.stringify({ request: { contents: [{ parts: [{ text: "plain" }] }] } }))).toBe("unchanged");
    expect(refuse("{ not json with fileUri")).toBe("invalid");
    // The scanner for repeated keys: only a real repeat in the same object counts.
    expect(hasDuplicateKeys('{"a":1,"b":{"a":2},"c":[{"a":1},{"a":2}],"d":"a","e":"x\\"a\\""}')).toBe(false);
    expect(hasDuplicateKeys('{"a":1,"b":2,"a":3}')).toBe(true);
    expect(hasDuplicateKeys('{"b":{"x":1,"y":2,"x":3}}')).toBe(true);
    expect(hasDuplicateKeys('{"k\\u0041":1,"kA":2}')).toBe(true);
  });

  test("N2 end to end: an escaped fileUri key on /v1internal is refused 403, and a rewritten body keeps the member project first", async () => {
    const r = await rig(() => Response.json(wrapEvent({ ...part("ok"), usageMetadata })));
    const refused = await r.request("/gem/v1internal:generateContent", { method: "POST", headers: { "content-type": "application/json" }, body: `{"project":"x","model":"models/${MAIN}","request":{"contents":[{"parts":[{"fileData":{"file\\u0055ri":"files/SYNTHETIC_FIXTURE-f"}}]}]}}` });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("SYNTHETIC_FIXTURE");
    expect(upstreamCalls(r)).toHaveLength(0);
    const ok = await r.request("/gem/v1internal:generateContent", post({ project: "other-project", model: `models/${MAIN}`, request: { contents: [{ parts: [{ fileData: { fileUri: "https://example.invalid/clip.mp4" } }] }] } }));
    expect(ok.status).toBe(200);
    expect((JSON.parse(upstreamCalls(r)[0]!.body) as { project: string }).project).toBe(projectOf("a"));
  });

  test("N6: an error event inside a 200 public stream is rebuilt without member data", async () => {
    const dirty = { error: { code: 500, message: `failed in projects/${projectOf("a")} for user@example.invalid see https://accounts.example.invalid/x`, status: "INTERNAL", details: [{ "@type": "type.googleapis.com/google.rpc.Help", links: [{ url: "https://accounts.example.invalid/help" }] }] } };
    const r = await rig(() => new Response(`data: ${JSON.stringify(wrapEvent(part("a")))}\n\ndata: ${JSON.stringify(dirty)}\n\n`, { headers: { "content-type": "text/event-stream" } }));
    const res = await r.request(`/gem/v1beta/models/${MAIN}:streamGenerateContent?alt=sse`, post(publicBody));
    const out = await res.text();
    for (const secret of [projectOf("a"), "user@example.invalid", "accounts.example.invalid"]) expect(out).not.toContain(secret);
    expect(out).toContain('"status":"INTERNAL"');
    expect(unwrapJsonText(JSON.stringify(dirty), projectOf("a"))).not.toContain("user@example.invalid");
  });
});
