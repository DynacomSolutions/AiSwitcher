import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayApp, upstreamHeaders, type GatewayDeps } from "../../src/gateway/app.ts";
import { extractToken } from "../../src/gateway/auth.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../../src/identities/gemini-oauth.ts";
import { levelModelId,
  codeAssistUrl,
  envelopeModel,
  geminiRefusalLog,
  modelQuotaRows,
  geminiQuotaExhausted,
  geminiQuotaResetAt,
  isGeminiSuspension,
  mapAvailableModels,
  observeCredits,
  parseCodeAssistPath,
  parseGeminiListPath,
  parseGoogleDuration,
  withMemberProject,
  type MemberProjectResult,
} from "../../src/gateway/gemini-wire.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { isModelCall } from "../../src/gateway/overload.ts";
import { geminiAdapter, withSseKeepalive } from "../../src/gateway/providers/gemini.ts";
import { CredentialCache, GatewayCredentialError, NotRefreshableError, RefreshCooldownError, geminiExcluded, geminiPoolMemberNames, loadRegistryFor, loginCommand } from "../../src/gateway/credentials.ts";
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
/** The project a client keeps from its latest loadCodeAssist answer: any pool member may have given it. */
const CACHED = "SYNTHETIC_FIXTURE-cached-project-0002";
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

/**
 * The envelope of a Code Assist generation call, as the Antigravity CLI sends it (agy 1.5.20): `project`, `requestId`, `request`,
 * `model`, `userAgent`, `requestType`. The client keeps the project of its latest loadCodeAssist answer, so it can be another
 * member's. Every value is synthetic.
 */
const CLIENT_UA = ANTIGRAVITY_CLIENT_USER_AGENT;
const REQUEST_ID = "agent/SYNTHETIC_FIXTURE-uuid-1/1764403200000/SYNTHETIC_FIXTURE-uuid-2/1";
const envelope = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    project: CACHED,
    requestId: REQUEST_ID,
    request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], systemInstruction: { parts: [{ text: "be brief" }] }, generationConfig: { temperature: 0.2 }, sessionId: "SYNTHETIC_FIXTURE-session-0001" },
    model: "models/gemini-synthetic-1",
    userAgent: CLIENT_UA,
    requestType: "agent",
    ...over,
  });

describe("gemini wire: paths and the one body change", () => {
  test("a Code Assist path names its method, whether it runs a model, and the host the client asked for", () => {
    expect(parseCodeAssistPath("/v1internal:loadCodeAssist")).toEqual({ method: "loadCodeAssist", model: false });
    expect(parseCodeAssistPath("/v1internal:streamGenerateContent")).toEqual({ method: "streamGenerateContent", model: true });
    expect(parseCodeAssistPath("/v1internal:generateContent/")).toEqual({ method: "generateContent", model: true });
    expect(parseCodeAssistPath("/v1internal:countTokens")?.model).toBe(true);
    expect(parseCodeAssistPath("/v1internal:fetchAvailableModels")?.model).toBe(false);
    // The production host prefix is gone: one host serves every client call.
    for (const p of ["/v1beta/models/gemini-x:streamGenerateContent", "/v1internal:", "/v1internal:load_CodeAssist", "/v1internal:streamGenerateContent:extra", "/v1internal:a/b", "/_prod/v1internal:loadCodeAssist", "/_prod/v1internal:x/y", `/v1internal:${"a".repeat(65)}`, "/v1internal:loadCodeAssist?alt=sse"]) {
      expect(parseCodeAssistPath(p)).toBeUndefined();
    }
    expect(codeAssistUrl({ method: "loadCodeAssist" }, "?alt=sse")).toBe(`${DAILY}/v1internal:loadCodeAssist?alt=sse`);
    expect(isModelCall("POST", "/v1internal:streamGenerateContent")).toBe(true);
    expect(isModelCall("POST", "/_prod/v1internal:generateContent")).toBe(false);
    expect(isModelCall("POST", "/v1internal:loadCodeAssist")).toBe(false);
  });

  test("the model-list paths are told apart from the Code Assist paths", () => {
    expect(parseGeminiListPath("/v1beta/models")).toEqual({ id: "" });
    expect(parseGeminiListPath("/v1beta/models/")).toEqual({ id: "" });
    expect(parseGeminiListPath("/models/gemini-x")).toEqual({ id: "gemini-x" });
    expect(parseGeminiListPath("/v1beta/models/models%2Fgemini-x")).toBeUndefined();
    expect(parseGeminiListPath("/v1beta/models/gemini-x:generateContent")).toBeUndefined();
  });

  test("the leading project member is replaced; every other byte of the body stays", () => {
    const out = withMemberProject(enc.encode(envelope()), PROJECT);
    expect(out.kind).toBe("rewritten");
    expect(dec.decode(bytesOf(out))).toBe(envelope({ project: PROJECT }));
    // Odd spacing stays; the id is written as JSON writes it.
    expect(dec.decode(bytesOf(withMemberProject(enc.encode('{ "project" : "SYNTHETIC_FIXTURE-old" , "model" : "models/x" }'), PROJECT)))).toBe(`{ "project" : "${PROJECT}" , "model" : "models/x" }`);
    expect(dec.decode(bytesOf(withMemberProject(enc.encode('{"project":"caf\\u00e9-old","a":1}'), PROJECT)))).toBe(`{"project":"${PROJECT}","a":1}`);
    // The text after the project is not touched: escapes and UTF-8 stay as they came.
    const tail = '"request":{"contents":[{"parts":[{"text":"café \\"q\\" \\u00e9"}]}]},"model":"models/gemini-synthetic-1","userAgent":"x"}';
    expect(dec.decode(bytesOf(withMemberProject(enc.encode(`{"project":"x",${tail}`), PROJECT)))).toBe(`{"project":"${PROJECT}",${tail}`);
    // A body with no leading project (loadCodeAssist, onboardUser), a member with no project, an empty body: the same array.
    const plain = enc.encode('{"metadata":{"ideType":"ANTIGRAVITY"}}');
    sameAs(plain, withMemberProject(plain, PROJECT));
    const body = enc.encode(envelope());
    sameAs(body, withMemberProject(body, undefined));
    const empty = new Uint8Array(0);
    sameAs(empty, withMemberProject(empty, PROJECT));
    // The member's own project already: the same array.
    const own = enc.encode(envelope({ project: PROJECT }));
    sameAs(own, withMemberProject(own, PROJECT));
    // An object that starts after a long head of whitespace: the same rule.
    const pad = " ".repeat(600);
    expect(dec.decode(bytesOf(withMemberProject(enc.encode(`${pad}{"project":"${CACHED}"}`), PROJECT)))).toBe(`${pad}{"project":"${PROJECT}"}`);
    // A byte order mark, and a head with a byte that is not UTF-8: refused, never changed.
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(envelope({ project: CACHED }))]);
    expect(withMemberProject(bom, PROJECT)).toEqual({ kind: "refuse" });
    expect(withMemberProject(new Uint8Array([...enc.encode('{"project":"x","a":"'), 0xff, ...enc.encode('"}')]), PROJECT)).toEqual({ kind: "refuse" });
    // A character that the cut of the head splits is valid UTF-8: the body is not refused.
    const split = enc.encode(`{"requestId":"${"\u00e9".repeat(300)}"}`);
    sameAs(split, withMemberProject(split, PROJECT));
  });

  test("the order of the top-level members has no meaning: the project is replaced wherever it stands, and every other byte stays", () => {
    const text = (project: string, body: (p: string) => string): string => body(JSON.stringify(project));
    const shapes: Array<(p: string) => string> = [
      // The alphabetical order that agent-compaction writes.
      (p) => `{"model":"models/gemini-synthetic-1","project":${p},"request":{"contents":[{"parts":[{"text":"hi"}],"role":"user"}]},"requestId":"r","requestType":"agent","userAgent":"x"}`,
      // The last member, after a nested key and a text with the same name, escapes, and characters of 2, 3 and 4 bytes.
      (p) => `{"request":{"project":"nested","contents":[{"parts":[{"text":"caf\u00e9 \u0e01 \u{1f600} \\"project\\":\\"text\\" \\\\"}]}]},"project":${p}}`,
      // White space, and an escaped spelling of the key.
      (p) => `{ "a" : [1, {"project": 2}] ,\n\t"project" \r\n : \t ${p} , "b" : -1.5e3 }`,
      (p) => `{"a":true,"pro\\u006aect":${p},"b":null}`,
      (p) => `{"pro\\u006aect":${p}}`,
    ];
    for (const shape of shapes) {
      for (const insert of [false, true]) {
        // The client's value can be any string: with escapes, or empty.
        for (const cached of [CACHED, 'q"\\}{,:', "", "\u0e01"]) {
          const out = withMemberProject(enc.encode(text(cached, shape)), PROJECT, insert);
          expect(out.kind).toBe("rewritten");
          expect(dec.decode(bytesOf(out))).toBe(text(PROJECT, shape));
        }
        const own = enc.encode(text(PROJECT, shape));
        sameAs(own, withMemberProject(own, PROJECT, insert));
      }
    }
  });

  test("a body that names a top-level project twice is refused as a duplicate; a nested or text project is not", () => {
    const dup = (tail: string): Uint8Array => enc.encode(`{"project":"${PROJECT}",${tail}`);
    // The first key is already the member's own: the second would still win upstream.
    expect(withMemberProject(enc.encode(`{"project":"${PROJECT}","project":"${CACHED}","model":"models/x"}`), PROJECT, true)).toEqual({ kind: "duplicate" });
    expect(withMemberProject(enc.encode(`{"project":"${CACHED}","project":"${PROJECT}"}`), PROJECT)).toEqual({ kind: "duplicate" });
    // Later in the body, after nested values and an escaped spelling of the key.
    expect(withMemberProject(dup(`"request":{"project":"n","a":[{"project":1}]},"project":"${CACHED}"}`), PROJECT)).toEqual({ kind: "duplicate" });
    expect(withMemberProject(dup(`"pro\\u006aect":"${CACHED}"}`), PROJECT)).toEqual({ kind: "duplicate" });
    // Neither of them leads, in any spelling and with any value: still a duplicate.
    expect(withMemberProject(enc.encode(`{"model":"m","project":"${PROJECT}","request":{},"project":"${CACHED}"}`), PROJECT, true)).toEqual({ kind: "duplicate" });
    expect(withMemberProject(enc.encode(`{"a":1,"pro\\u006aect":"${CACHED}","project":"${PROJECT}"}`), PROJECT)).toEqual({ kind: "duplicate" });
    expect(withMemberProject(enc.encode(`{"a":1,"project":null,"project":"${CACHED}"}`), PROJECT)).toEqual({ kind: "duplicate" });
    // One that is not a string, with no leading member: refused for a model method, which would insert a second key.
    expect(withMemberProject(enc.encode('{"model":"models/x","project":null}'), PROJECT, true)).toEqual({ kind: "refuse" });
    // One top-level project, with the word elsewhere (text, nested key): not a duplicate.
    const fine = dup('"request":{"project":"n","contents":[{"parts":[{"text":"project project"}]}]},"model":"models/x"}');
    expect(withMemberProject(fine, PROJECT).kind).toBe("unchanged");
    expect(withMemberProject(dup(`"request":{"project":"n"}}`), "SYNTHETIC_FIXTURE-other").kind).toBe("rewritten");
  });

  test("a non-empty body that is not one JSON object is invalid, whatever the method and whatever it holds", () => {
    // A trailing comma or single quotes: a looser upstream parser could read a second project that the check does not see.
    for (const text of ['{"project":"a","project":"b",}', `{"project":"a",'project':"b"}`, '{"project":"a"} {"project":"b"}', "[1]", '"x"', "null", "7", "{", " ", "{}x"]) {
      for (const insert of [false, true]) expect(withMemberProject(enc.encode(text), PROJECT, insert)).toEqual({ kind: "invalid" });
    }
    // A body that is one JSON object is not invalid, with or without a project.
    expect(withMemberProject(enc.encode(' {"a":[1,{"project":"n"}]} '), PROJECT).kind).toBe("unchanged");
  });

  test("a top-level project that is not a string is refused on every method", () => {
    for (const value of ["null", "1", "true", '{"a":1}', '["x"]']) {
      for (const text of [`{"project":${value},"a":1}`, `{"a":1,"project":${value}}`]) {
        for (const insert of [false, true]) expect(withMemberProject(enc.encode(text), PROJECT, insert)).toEqual({ kind: "refuse" });
      }
    }
    // An escaped spelling of the key is the same key.
    expect(withMemberProject(enc.encode('{"pro\\u006aect":7}'), PROJECT)).toEqual({ kind: "refuse" });
    expect(withMemberProject(enc.encode('{"project":"a"}'), PROJECT).kind).toBe("rewritten");
  });

  test("a model method always carries the member's project first: replaced when agy sent one, inserted when it sent none; any other method without a project stays as it came", () => {
    const noProject = enc.encode(JSON.stringify({ requestId: REQUEST_ID, request: { contents: [] }, model: "models/gemini-synthetic-1", userAgent: CLIENT_UA, requestType: "agent" }));
    const out = withMemberProject(noProject, PROJECT, true);
    expect(out.kind).toBe("rewritten");
    expect(dec.decode(bytesOf(out))).toBe(JSON.stringify({ project: PROJECT, requestId: REQUEST_ID, request: { contents: [] }, model: "models/gemini-synthetic-1", userAgent: CLIENT_UA, requestType: "agent" }));
    // The body stays as it came after the brace; the member goes right after the opening brace, before the first key.
    expect(dec.decode(bytesOf(withMemberProject(enc.encode('{ "requestId" : "x" }'), PROJECT, true)))).toBe(`{"project":"${PROJECT}", "requestId" : "x" }`);
    expect(dec.decode(bytesOf(withMemberProject(enc.encode(' \n{ } '), PROJECT, true)))).toBe(` \n{"project":"${PROJECT}" } `);
    expect(dec.decode(bytesOf(withMemberProject(enc.encode("{}"), PROJECT, true)))).toBe(`{"project":"${PROJECT}"}`);
    // A project that is present is replaced, as for any method.
    expect(dec.decode(bytesOf(withMemberProject(enc.encode(envelope()), PROJECT, true)))).toBe(envelope({ project: PROJECT }));
    // Not a model method and no project (loadCodeAssist, onboardUser): the same array.
    const load = enc.encode('{"metadata":{"ideType":"ANTIGRAVITY"}}');
    sameAs(load, withMemberProject(load, PROJECT));
    // A member with no project: the same array.
    sameAs(noProject, withMemberProject(noProject, undefined, true));
  });

  test("the model of the envelope: models/<id> and <id> give the bare id; a body with no model gives undefined", () => {
    expect(envelopeModel(enc.encode(envelope()))).toBe("gemini-synthetic-1");
    expect(envelopeModel(enc.encode(envelope({ model: "gemini-synthetic-1" })))).toBe("gemini-synthetic-1");
    expect(envelopeModel(enc.encode('{"project":"x","model":"models/zz-third-party-1","request":{}}'))).toBe("zz-third-party-1");
    expect(envelopeModel(enc.encode('{"metadata":{"ideType":"ANTIGRAVITY"}}'))).toBeUndefined();
    expect(envelopeModel(enc.encode('{"project":"x","request":{"model":"inner"}}'))).toBeUndefined();
    expect(envelopeModel(enc.encode('{"model":3}'))).toBeUndefined();
    expect(envelopeModel(enc.encode("not json"))).toBeUndefined();
    // The last duplicate wins, as in JSON.parse; an escaped key is read too.
    expect(envelopeModel(enc.encode('{"model":"a","model":"models/b"}'))).toBe("b");
    expect(envelopeModel(enc.encode('{"mod\\u0065l":"models/escaped"}'))).toBe("escaped");
    expect(envelopeModel(enc.encode('{ "request" : {} , "model" : "models/spaced" }'))).toBe("spaced");
  });

  test("x-goog-api-key carries a gateway token", () => {
    const t = generateToken().token;
    expect(extractToken(new Request("http://x/app/v1beta/models", { headers: { "x-goog-api-key": t } }), "app")).toBe(t);
  });
});

describe("gemini wire: answers pass unchanged", () => {
  /** The wire form (`creditAmount`) and the balance the observer hands on (`amount`). */
  const CREDITS = { creditType: "GOOGLE_ONE_AI", creditAmount: 41 };
  const BALANCE = { creditType: "GOOGLE_ONE_AI", amount: 41 };
  const wire = `: ping\n\n${wrapped(chunk("héllo €"))}${wrapped({ ...chunk("two"), usageMetadata: usage })}${event({ response: { candidates: [] }, traceId: "SYNTHETIC_FIXTURE-trace", remainingCredits: [CREDITS] })}${event({ error: { code: 429, message: "x" } })}`;

  test("every byte of a stream passes, whatever the chunk boundaries; remainingCredits is read and stays in the bytes", async () => {
    const bytes = enc.encode(wire);
    const seen: unknown[] = [];
    for (const size of [1, 2, 3, 5, 7, 64, bytes.length]) {
      seen.length = 0;
      expect(await readAll(observeCredits(streamOf(bytes, size), (c) => seen.push(c)))).toBe(wire);
      expect(seen).toEqual([[BALANCE]]);
    }
  });

  test("CRLF lines and a last line without a newline pass and are read", async () => {
    const text = `data: ${JSON.stringify({ response: { a: 1 }, remainingCredits: [CREDITS] })}\r\n\r\ndata: ${JSON.stringify({ response: { b: 2 }, remainingCredits: [CREDITS] })}`;
    const seen: unknown[] = [];
    expect(await readAll(observeCredits(streamOf(enc.encode(text), 4), (c) => seen.push(c)))).toBe(text);
    expect(seen).toEqual([[BALANCE], [BALANCE]]);
  });

  test("a JSON answer passes unchanged and its credits are read; a body without credits changes nothing", async () => {
    const text = JSON.stringify({ response: chunk("whole"), traceId: "SYNTHETIC_FIXTURE-trace", remainingCredits: [CREDITS] });
    const seen: unknown[] = [];
    expect(await new Response(observeCredits(streamOf(enc.encode(text), 3), (c) => seen.push(c))).text()).toBe(text);
    expect(seen).toEqual([[BALANCE]]);
    const plain = JSON.stringify({ currentTier: { id: "free-tier" } });
    expect(await new Response(observeCredits(streamOf(enc.encode(plain), 8), (c) => seen.push(c))).text()).toBe(plain);
    expect(seen).toEqual([[BALANCE]]);
  });

  test("the stream keeps streaming: the first event leaves before the upstream ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = wrapped(chunk("first"));
    const upstream = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(enc.encode(first));
        await gate;
        c.enqueue(enc.encode(wrapped(chunk("second"))));
        c.close();
      },
    });
    const reader = observeCredits(upstream, () => undefined).getReader();
    expect(dec.decode((await reader.read()).value)).toBe(first);
    release();
    expect(dec.decode((await reader.read()).value)).toBe(wrapped(chunk("second")));
    expect((await reader.read()).done).toBe(true);
  });

  test("a line over 8 MiB passes and is not read", async () => {
    let pulls = 0;
    const huge = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        if (pulls > 10) return c.close();
        c.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
      },
    });
    let seen = 0;
    const out = await new Response(observeCredits(huge, () => seen++)).text();
    expect(out.length).toBe(10 * 1024 * 1024);
    expect(seen).toBe(0);
  });
});

describe("gemini wire: errors", () => {
  const body = (status: number, reason: string, message = "m") => enc.encode(JSON.stringify({ error: { code: status, message, status: "X", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } }));
  const tos = (status: number): string => JSON.stringify({ error: { code: status, message: "raw words of Google", status: status === 403 ? "PERMISSION_DENIED" : "FAILED_PRECONDITION", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }] } });
  const TIER = '{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"This model is disabled for your project tier"}}';

  test("a suspension is told by the ErrorInfo reason TOS_VIOLATION on a 403 or a 412, or by the one proved 412 message", () => {
    expect(isGeminiSuspension(403, body(403, "TOS_VIOLATION"))).toBe(true);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"Google has suspended Antigravity access"}}'))).toBe(true);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"other precondition"}}'))).toBe(false);
    // "disabled" alone is no suspension: a model switched off for a project tier is an ordinary refusal.
    expect(isGeminiSuspension(412, enc.encode(TIER))).toBe(false);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"policy violation in the request"}}'))).toBe(false);
    expect(isGeminiSuspension(412, enc.encode('{"error":{"code":412,"status":"FAILED_PRECONDITION","message":"x","details":[{"reason":"TOS_VIOLATION"}]}}'))).toBe(true);
    expect(isGeminiSuspension(403, body(403, "OTHER"))).toBe(false);
    expect(isGeminiSuspension(429, body(429, "TOS_VIOLATION"))).toBe(false);
  });

  test("an error answer passes unchanged: a suspension gets the marker header, every other error is returned as it is", async () => {
    const suspended = await geminiAdapter.transformResponse!(new Response(tos(403), { status: 403, headers: { "content-type": "application/json" } }));
    expect(suspended.status).toBe(403);
    expect(suspended.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(await suspended.text()).toBe(tos(403));
    const tier = await geminiAdapter.transformResponse!(new Response(TIER, { status: 412, headers: { "content-type": "application/json" } }));
    expect(tier.headers.get("x-ais-gateway-error")).toBeNull();
    expect(await tier.text()).toBe(TIER);
    const validation = Response.json({ error: { code: 403, message: "Verify your account to continue.", status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED" }] } }, { status: 403 });
    const verify = await geminiAdapter.transformResponse!(validation);
    expect(verify.headers.get("x-ais-gateway-error")).toBeNull();
    expect(await verify.text()).toContain("VALIDATION_REQUIRED");
    // Any other status is handed back unread.
    const retry = { error: { code: 429, message: "Resource has been exhausted", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }] } };
    const rate = new Response(JSON.stringify(retry), { status: 429, headers: { "content-type": "application/json" } });
    expect(await geminiAdapter.transformResponse!(rate)).toBe(rate);
    expect(await rate.text()).toBe(JSON.stringify(retry));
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

describe("gemini wire: level model id", () => {
  const known = new Set(["gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-pro-orchestrator-neon"]);
  const body = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
  test("a base model with a level in the body becomes the listed level id (agy 1.5.20 gateway form)", () => {
    expect(levelModelId("gemini-4-neon", body({ contents: [], generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" } } }), known)).toBe("gemini-4-neon-medium");
    expect(levelModelId("gemini-4-neon", body({ generation_config: { thinking_config: { thinking_level: "low" } } }), known)).toBe("gemini-4-neon-low");
  });
  test("the model stays when the level id is not listed, the body names no level, or the body is not JSON", () => {
    expect(levelModelId("gemini-4-neon", body({ generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } }), known)).toBe("gemini-4-neon");
    expect(levelModelId("gemini-4-neon", body({ generationConfig: {} }), known)).toBe("gemini-4-neon");
    expect(levelModelId("gemini-4-neon", body({ generationConfig: { thinkingConfig: { thinkingLevel: "../x" } } }), known)).toBe("gemini-4-neon");
    expect(levelModelId("gemini-pro-orchestrator-neon", body({ generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } } }), known)).toBe("gemini-pro-orchestrator-neon");
    expect(levelModelId("gemini-4-neon", new TextEncoder().encode("{not json"), known)).toBe("gemini-4-neon");
    expect(levelModelId("gemini-4-neon", undefined, known)).toBe("gemini-4-neon");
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

  test("the stream_error log line of a Gemini call holds no upstream message and no project id", async () => {
    const wire = event({ error: { code: 503, message: `The model is overloaded for project ${projectOf("a")}; retry later`, status: "UNAVAILABLE" } });
    const r = await rig(() => sse(wire));
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    // The client gets Google's answer as it came; the log line names the code only.
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(wire);
    const lines = r.logs.filter((l) => l.event === "stream_error");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ upstream: "gemini", http: 200, type: "error", code: "503" });
    expect(lines[0]).not.toHaveProperty("message");
    expect(JSON.stringify(r.logs)).not.toContain(projectOf("a"));
  });

  test("a Code Assist answer is read inside its envelope: a JSON body and SSE data lines give the same counts", () => {
    const response = { candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: { name: "read_file", args: { path: "x" } } }, { text: "t" }] } }], usageMetadata: usage, modelVersion: "gemini-synthetic-1" };
    const json = new UsageTap("gemini", "application/json");
    json.write(enc.encode(JSON.stringify({ response, traceId: "SYNTHETIC_FIXTURE-trace", remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 7 }] })));
    expect(json.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(json.meta()).toEqual({ stopReason: "STOP", toolCalls: 1, toolNames: ["read_file"] });
    const sse = new UsageTap("gemini", "text/event-stream");
    sse.write(enc.encode(wrapped(chunk("a"))));
    sse.write(enc.encode(wrapped({ ...response, candidates: [{ ...response.candidates[0], content: { parts: [{ text: "b" }] } }] })));
    expect(sse.result()).toEqual({ model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(sse.status()).toBe("ok");
  });

  test("an answer of a method that runs no model gives no count and no error", () => {
    const tap = new UsageTap("gemini", "application/json");
    tap.write(enc.encode(JSON.stringify({ currentTier: { id: "free-tier" }, allowedTiers: [] })));
    expect(tap.result()).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(tap.status()).toBe("none");
  });
});
describe("routes", () => {
  test("every Code Assist call passes through on the model path; lists are served; every other path is denied", () => {
    for (const p of ["/v1internal:loadCodeAssist", "/v1internal:streamGenerateContent", "/v1internal:generateContent", "/v1internal:fetchAvailableModels", "/v1internal:retrieveUserQuota", "/v1internal:countTokens"]) {
      expect(routeFor("gemini", "gemini", "POST", p)).toBeUndefined();
    }
    expect(routeFor("gemini", "gemini", "GET", "/v1beta/models")).toMatchObject({ kind: "upstream", side: true, models: "list" });
    expect(routeFor("gemini", "gemini", "GET", "/v1beta/models/x")).toMatchObject({ kind: "upstream", models: "one", modelId: "x" });
    expect(routeFor("gemini", "gemini", "GET", "/models")).toMatchObject({ kind: "upstream", models: "list" });
    expect(routeFor("gemini", "gemini", "GET", "/v1/models")).toMatchObject({ kind: "upstream", models: "list" });
    // The userinfo call never reaches the gateway (the connect proxy answers it for agy): the path is denied like any other.
    for (const [m, p] of [["POST", "/_prod/v1internal:loadCodeAssist"], ["POST", "/_prod/v1internal:x/y"], ["GET", "/oauth2/v2/userinfo"], ["GET", "/v1internal:loadCodeAssist"], ["DELETE", "/v1internal:loadCodeAssist"], ["POST", "/v1internal:load_CodeAssist"], ["POST", "/v1internal:x/y"], ["GET", "/v1beta/files"], ["DELETE", "/v1beta/models/x"], ["GET", "/v1beta/models/x:streamGenerateContent"], ["GET", "/oauth2/v2/userinfo/extra"], ["POST", "/oauth2/v2/userinfo"], ["GET", "/oauth2/v2/token"], ["POST", "/v1beta/tunedModels/x:generateContent"]] as const) {
      expect(routeFor("gemini", "gemini", m, p)).toMatchObject({ kind: "deny", refusal: expect.objectContaining({ family: expect.any(String) }) });
    }
    // The public model methods are model-path routes too (the restored native form); a wrong HTTP method is not.
    for (const m of ["generateContent", "streamGenerateContent", "countTokens"]) expect(routeFor("gemini", "gemini", "POST", `/v1beta/models/x:${m}`)).toBeUndefined();
  });
});
/** A state whose live model list holds every model: the model bound is the subject of its own tests only. */
class OpenModelsState extends GeminiState {
  override async liveModels(): Promise<Set<string> | undefined> {
    return { has: () => true } as unknown as Set<string>;
  }
}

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
  /** Members a suspension blocked (the marker write of the credential cache). */
  blocked: Set<string>;
  /** Members whose token was refreshed after a 401, in order. */
  refreshed: string[];
  state: GeminiState;
  logs: Array<Record<string, unknown>>;
  call(path: string, init?: RequestInit): Promise<Response>;
  rows(): Promise<UsageRow[]>;
}

interface RigOptions {
  /** true: the real model bound (the live pool list is read through `fetch`). Default: every model passes, so a test is about its own subject. */
  liveModels?: boolean;
  members?: string[];
  app?: Partial<GatewayApp>;
  creds?: GatewayDeps["creds"];
  log?: (line: string) => void;
  /** Provider holds shared by replicas (hold-share.ts). Two rigs given the same share and `replicaOf` behave as two gateway replicas. */
  /** Another rig whose store, app and token this rig reuses: a second replica of the same gateway. */
  replicaOf?: Rig;
  metrics?: GatewayDeps["metrics"];
  /** The state of the replica (its live model list, holds and credits). Default: a state that lists every model. */
  state?: GeminiState;
}

/** A pool app `gem` with the given members; each member has its own token and its own project. The gateway token goes out as a Bearer, as the CLI sends it. */
async function rig(answer: (call: Call, n: number) => Response | Promise<Response>, over: RigOptions = {}): Promise<Rig> {
  const calls: Call[] = [];
  const store = over.replicaOf?.store ?? new CapturingStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z", ...over.app };
  const t = over.replicaOf ? { token: over.replicaOf.token } : generateToken();
  if (!over.replicaOf) {
    await store.putApp(app);
    const issued = t as ReturnType<typeof generateToken>;
    await store.addToken({ app: app.name, prefix: issued.prefix, hash: issued.hash, createdAt: NOW.toISOString() });
  }
  const blocked = new Set<string>();
  const refreshed: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const state = over.state ?? (over.liveModels ? new GeminiState() : new OpenModelsState());
  const creds: GatewayDeps["creds"] = over.creds ?? ({
    get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) }),
    refreshAfter401: async (_p: string, identity: string) => {
      refreshed.push(identity);
      return { identity, accessToken: `tok-${identity}-fresh-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) };
    },
    markBlocked: async (_p: string, identity: string) => {
      blocked.add(identity);
    },
    loggedOut: async (_p: string, identity: string) => blocked.has(identity),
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
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body };
      calls.push(c);
      return answer(c, calls.length);
    }) as unknown as typeof fetch,
    now: () => NOW,
    metrics: over.metrics ?? noopMetrics,
    log: (line) => {
      over.log?.(line);
      try {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not a JSON line
      }
    },
    sleep: async () => {},
    geminiState: state,
  };
  const gw = createGatewayApp(deps);
  return {
    calls,
    store,
    ledger,
    deps,
    token: t.token,
    blocked,
    refreshed,
    state,
    logs,
    call: async (path, init = {}) => {
      const res = await gw.request(`http://gw.test${path}`, { ...init, headers: { authorization: `Bearer ${t.token}`, "user-agent": CLIENT_UA, ...(init.headers as Record<string, string>) } });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
    },
    rows: async () => {
      await ledger.flush();
      return store.written;
    },
  };
}

const sse = (text: string): Response => new Response(text, { headers: { "content-type": "text/event-stream" } });
const json = (text: string, status = 200): Response => new Response(text, { status, headers: { "content-type": "application/json" } });
const GEN = "/gem/v1internal:streamGenerateContent?alt=sse";
/** The headers the CLI sends: its own User-Agent, content type and client headers. */
const CLIENT_HEADERS = { "content-type": "application/json", accept: "text/event-stream", "user-agent": CLIENT_UA, "x-goog-api-client": "gl-go/1.0.0", "x-client-trace-id": "SYNTHETIC_FIXTURE-trace-0003", "x-goog-fieldmask": "candidates", "x-custom-header": "kept" };
/** The CLI headers with the string that Google accepts: a refusal for it is never retried. */
const AG_HEADERS = { ...CLIENT_HEADERS, "user-agent": ANTIGRAVITY_USER_AGENT };
const projectOf = (member: string): string => `SYNTHETIC_FIXTURE-project-${member}`;
const DAILY = "https://daily-cloudcode-pa.googleapis.com";

const requestLog = (r: Rig): Array<Record<string, unknown>> => r.logs.filter((l) => l.event === "request");
/** The bytes of a body result that is not a refusal. */
const bytesOf = (r: MemberProjectResult): Uint8Array => {
  if (r.kind === "refuse" || r.kind === "duplicate" || r.kind === "invalid") throw new Error("unexpected refusal");
  return r.body;
};
/** The result is `unchanged` and holds the same array. */
const sameAs = (body: Uint8Array, r: MemberProjectResult): void => {
  expect(r.kind).toBe("unchanged");
  expect(bytesOf(r)).toBe(body);
};
const info = (reason: string, metadata?: Record<string, string>): Record<string, unknown> => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, ...(metadata ? { metadata } : {}) });
const googleError = (code: number, status: string, details: unknown[], message = "m"): string => JSON.stringify({ error: { code, message, status, details } });
const MODEL_ID = "gemini-synthetic-1";
const QUOTA = googleError(429, "RESOURCE_EXHAUSTED", [info("QUOTA_EXHAUSTED", { quotaResetDelay: "3600s" })], "Quota exhausted");
const TOS = googleError(403, "PERMISSION_DENIED", [info("TOS_VIOLATION")], "raw words of Google");
const STREAM_B = wrapped({ ...chunk("from b", { finishReason: "STOP" }), usageMetadata: usage });

describe("gateway: Gemini pass-through", () => {
  test("a streamed call goes out as the client sent it: only Authorization and the leading project change, and the answer reaches the client as it came", async () => {
    const wire = wrapped(chunk("a")) + wrapped({ ...chunk("b", { finishReason: "STOP" }), usageMetadata: usage });
    const r = await rig(() => sse(wire));
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ais-gateway-upstream")).toBe("gemini");
    expect(await res.text()).toBe(wire);
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.url).toBe(`${DAILY}/v1internal:streamGenerateContent?alt=sse`);
    expect(c.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    for (const [k, v] of Object.entries(CLIENT_HEADERS)) expect(c.headers.get(k)).toBe(v);
    expect(c.headers.get("accept-encoding")).toBe("identity");
    // The body is the client's envelope, byte for byte, with the member's project in its leading member.
    expect(c.body).toBe(envelope({ project: projectOf("a") }));
    const sent = JSON.parse(c.body) as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(["project", "requestId", "request", "model", "userAgent", "requestType"]);
    expect(sent.requestId).toBe(REQUEST_ID);
    expect(sent.userAgent).toBe(CLIENT_UA);
    expect(sent.request).toEqual(JSON.parse(envelope()).request);
    const rows = await r.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "gemini", identity: "a", model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, cacheReadTokens: 40, status: "ok", streamed: true, stopReason: "STOP" });
    const line = requestLog(r)[0]!;
    expect(line).toMatchObject({ method: "streamGenerateContent", model: "gemini-synthetic-1", ua: "client-1.5.20", host: "daily", status: "ok", http: 200 });
    expect(JSON.stringify(r.logs)).not.toContain("SYNTHETIC_FIXTURE-project");
    expect(JSON.stringify(r.logs)).not.toContain("tok-a");
  });

  test("the client's query goes with the call, and a JSON answer passes unchanged", async () => {
    const answer = JSON.stringify({ response: { ...chunk("whole"), usageMetadata: usage }, traceId: "SYNTHETIC_FIXTURE-trace" });
    const r = await rig(() => json(answer));
    const res = await r.call("/gem/v1internal:generateContent?alt=json&x=1", { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(answer);
    expect(r.calls[0]!.url).toBe(`${DAILY}/v1internal:generateContent?alt=json&x=1`);
    expect(r.calls[0]!.body).toBe(envelope({ project: projectOf("a") }));
    expect((await r.rows())[0]).toMatchObject({ model: "gemini-synthetic-1", inputTokens: 60, outputTokens: 25, status: "ok", streamed: false });
    expect(requestLog(r)[0]).toMatchObject({ method: "generateContent", host: "daily" });
    // The production host prefix is not a path of the gateway.
    const old = await r.call("/gem/_prod/v1internal:generateContent", { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(old.status).toBe(404);
    expect(r.calls).toHaveLength(1);
  });

  test("every other Code Assist method passes the same way: the client's path, body and headers, and the project only when the body leads with one", async () => {
    const loadAnswer = JSON.stringify({ currentTier: { id: "free-tier", name: "Free" }, allowedTiers: [], ineligibleTiers: [] });
    const listAnswer = JSON.stringify({ models: { "zz-model-a": { displayName: "A" } } });
    const r = await rig((c) => json(c.url.endsWith(":loadCodeAssist") ? loadAnswer : listAnswer));
    const headers = { "content-type": "application/json", "user-agent": CLIENT_UA, "x-goog-api-client": "gl-go/1.0.0" };
    const load = await r.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: '{"metadata":{"ideType":"ANTIGRAVITY"}}', headers });
    expect(load.status).toBe(200);
    expect(await load.text()).toBe(loadAnswer);
    const models = await r.call("/gem/v1internal:fetchAvailableModels", { method: "POST", body: `{"project":"${CACHED}"}`, headers });
    expect(models.status).toBe(200);
    expect(await models.text()).toBe(listAnswer);
    expect(r.calls.map((c) => c.url)).toEqual([`${DAILY}/v1internal:loadCodeAssist`, `${DAILY}/v1internal:fetchAvailableModels`]);
    expect(r.calls.map((c) => c.body)).toEqual(['{"metadata":{"ideType":"ANTIGRAVITY"}}', `{"project":"${projectOf("a")}"}`]);
    for (const c of r.calls) {
      expect(c.method).toBe("POST");
      expect(c.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
      expect(c.headers.get("user-agent")).toBe(CLIENT_UA);
      expect(c.headers.get("x-goog-api-client")).toBe("gl-go/1.0.0");
    }
    // A method that runs no model is meta (owner rule, 5 Dec 2026): it writes no ledger row.
    expect(await r.rows()).toHaveLength(0);
    expect(requestLog(r).map((l) => l.method)).toEqual(["loadCodeAssist", "fetchAvailableModels"]);
  });

  test("a generate body without a project gets the serving member's project first; loadCodeAssist without one is sent as it came", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const { project: _dropped, ...rest } = JSON.parse(envelope()) as Record<string, unknown>;
    const noProject = JSON.stringify(rest);
    expect((await r.call(GEN, { method: "POST", body: noProject, headers: CLIENT_HEADERS })).status).toBe(200);
    expect(r.calls[0]!.body).toBe(`{"project":"${projectOf("a")}",${noProject.slice(1)}`);
    const load = '{"metadata":{"ideType":"ANTIGRAVITY"}}';
    expect((await r.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: load })).status).toBe(200);
    expect(r.calls[1]!.body).toBe(load);
    const count = '{"totalTokens":3}';
    expect((await r.call("/gem/v1internal:countTokens", { method: "POST", body: '{"request":{"contents":[]},"model":"models/gemini-synthetic-1"}' })).status).toBe(200);
    expect(r.calls[2]!.body).toBe(`{"project":"${projectOf("a")}","request":{"contents":[]},"model":"models/gemini-synthetic-1"}`);
    expect(count).toBe('{"totalTokens":3}');
  });

  test("a member with no Cloud Code project makes no call: 502 no_project for every Code Assist method, and the upstream hears nothing", async () => {
    const creds = {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
      refreshAfter401: async () => {
        throw new Error("no refresh in this rig");
      },
    } as unknown as GatewayDeps["creds"];
    const r = await rig(() => sse(wrapped(chunk("ok"))), { creds });
    for (const [path, body] of [[GEN, envelope()], ["/gem/v1internal:countTokens", '{"request":{"contents":[]},"model":"models/gemini-synthetic-1"}'], ["/gem/v1internal:loadCodeAssist", '{"metadata":{"ideType":"ANTIGRAVITY"}}']] as const) {
      const res = await r.call(path, { method: "POST", body, headers: CLIENT_HEADERS });
      expect(res.status).toBe(502);
      expect(res.headers.get("x-ais-gateway-error")).toBe("no_project");
    }
    expect(r.calls).toHaveLength(0);
    // countTokens and loadCodeAssist are meta and write no ledger row; generateContent does.
    expect((await r.rows()).map((x) => [x.status, x.httpStatus])).toEqual([["rejected", 502]]);
  });

  test("a body that cannot take the member's project safely is refused before any call: 502 unsupported_request_body, and the upstream hears nothing", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode(envelope({ project: CACHED }))]);
    const broken = new Uint8Array([...enc.encode('{"project":"x","request":{"parts":[{"text":"'), 0xff, 0xfe, ...enc.encode('"}]},"model":"models/gemini-synthetic-1"}')]);
    const other = enc.encode(JSON.stringify({ requestId: REQUEST_ID, request: { contents: [] }, model: "models/gemini-synthetic-1", project: { id: CACHED } }));
    const load = enc.encode(JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" }, project: [CACHED] }));
    for (const [path, body] of [[GEN, bom], [GEN, broken], [GEN, other], ["/gem/v1internal:loadCodeAssist", load]] as const) {
      const res = await r.call(path, { method: "POST", body, headers: CLIENT_HEADERS });
      expect(res.status).toBe(502);
      expect(res.headers.get("x-ais-gateway-error")).toBe("unsupported_request_body");
    }
    expect(r.calls).toHaveLength(0);
    expect((await r.rows()).map((x) => [x.status, x.httpStatus])).toEqual([["rejected", 502], ["rejected", 502], ["rejected", 502]]); // the method that runs no model is meta: no row
    expect(JSON.stringify(r.logs)).not.toContain(CACHED);
  });

  test("a body whose project does not lead (the key order that agent-compaction writes) goes out with the serving member's project", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const body = (project: string): string => `{"model":"models/gemini-synthetic-1","project":"${project}","request":{"contents":[]},"requestId":"${REQUEST_ID}","requestType":"agent","userAgent":"${CLIENT_UA}"}`;
    const load = (project: string): string => `{"metadata":{"ideType":"ANTIGRAVITY"},"project":"${project}"}`;
    for (const [path, shape] of [[GEN, body], ["/gem/v1internal:loadCodeAssist", load]] as const) {
      const before = r.calls.length;
      const res = await r.call(path, { method: "POST", body: shape(CACHED), headers: CLIENT_HEADERS });
      expect(res.status).toBe(200);
      await res.text();
      expect(r.calls).toHaveLength(before + 1);
      const call = r.calls[before]!;
      // The project belongs to the member whose token goes out, and nothing else of the body changed.
      const sent = JSON.parse(String(call.body)) as { project: string };
      expect(String(call.body)).toBe(shape(sent.project));
      expect(sent.project).not.toBe(CACHED);
      expect(sent.project).toStartWith("SYNTHETIC_FIXTURE-project-");
    }
    expect(JSON.stringify(r.logs)).not.toContain(CACHED);
  });

  test("a body with a repeated project key is refused with 400 duplicate_project and the upstream hears nothing", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const dup = `{"project":"${PROJECT}","project":"${CACHED}","requestId":"${REQUEST_ID}","request":{"contents":[]},"model":"models/gemini-synthetic-1"}`;
    for (const [path, body] of [[GEN, dup], ["/gem/v1internal:loadCodeAssist", `{"project":"${PROJECT}","project":"${CACHED}","metadata":{}}`]] as const) {
      const res = await r.call(path, { method: "POST", body, headers: CLIENT_HEADERS });
      expect(res.status).toBe(400);
      expect(res.headers.get("x-ais-gateway-error")).toBe("duplicate_project");
    }
    expect(r.calls).toHaveLength(0);
    expect(JSON.stringify(r.logs)).not.toContain(CACHED);
  });

  test("a Code Assist body that is not one JSON object is refused with 400 body_invalid and the upstream hears nothing", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const bodies = [
      `{"project":"${PROJECT}","project":"${CACHED}",}`,
      `{"project":"${PROJECT}",'project':"${CACHED}"}`,
      `{"project":"${PROJECT}"} {"project":"${CACHED}"}`,
      `[{"project":"${CACHED}"}]`,
    ];
    for (const path of [GEN, "/gem/v1internal:loadCodeAssist"]) {
      for (const body of bodies) {
        const res = await r.call(path, { method: "POST", body, headers: CLIENT_HEADERS });
        expect(res.status).toBe(400);
        expect(res.headers.get("x-ais-gateway-error")).toBe("body_invalid");
        // One slug, one text, whichever check refused the body.
        expect(await res.text()).toContain("the request body is not one JSON object");
      }
    }
    expect(r.calls).toHaveLength(0);
    expect(JSON.stringify(r.logs)).not.toContain(CACHED);
  });

  test("a top-level project that is not a string is refused for every Code Assist method, not only a model method", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    for (const path of ["/gem/v1internal:loadCodeAssist", "/gem/v1internal:writeTrajectoryAcls", GEN]) {
      for (const body of ['{"metadata":{},"project":null}', '{"project":{"id":"x"},"metadata":{}}']) {
        const res = await r.call(path, { method: "POST", body, headers: CLIENT_HEADERS });
        expect(res.status).toBe(502);
        expect(res.headers.get("x-ais-gateway-error")).toBe("unsupported_request_body");
      }
    }
    expect(r.calls).toHaveLength(0);
  });

  test("a content encoding on a Code Assist body is refused with 415, and the content type that goes upstream is always application/json", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const body = envelope();
    for (const encoding of ["gzip", "br", "deflate, gzip", "zstd"]) {
      const res = await r.call(GEN, { method: "POST", body, headers: { ...CLIENT_HEADERS, "content-encoding": encoding } });
      expect(res.status).toBe(415);
      expect(res.headers.get("x-ais-gateway-error")).toBe("unsupported_content_encoding");
    }
    expect(r.calls).toHaveLength(0);
    // `identity` is no encoding. Any client content type (none, text, a charset) leaves as application/json; the other client headers stay.
    for (const type of [undefined, "text/plain", "application/x-www-form-urlencoded", "application/json; charset=utf-8", "application/octet-stream"]) {
      const { "content-type": _drop, ...rest } = CLIENT_HEADERS;
      const res = await r.call(GEN, { method: "POST", body, headers: { ...rest, ...(type ? { "content-type": type } : {}), "content-encoding": "identity" } });
      expect(res.status).toBe(200);
      const sent = r.calls[r.calls.length - 1]!;
      expect(sent.headers.get("content-type")).toBe("application/json");
      expect(sent.headers.get("x-custom-header")).toBe("kept");
      expect(sent.headers.get("user-agent")).toBe(CLIENT_UA);
      expect(sent.headers.get("content-encoding")).toBe("identity");
    }
    expect(r.calls).toHaveLength(5);
  });

  test("an escaped duplicate of project does not get 400: the file check collapses it to the last value, and the member's project replaces it", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    const dup = `{"project":"${CACHED}","pro\\u006aect":"${CACHED}-last","requestId":"${REQUEST_ID}","request":{"contents":[]},"model":"models/gemini-synthetic-1"}`;
    const res = await r.call(GEN, { method: "POST", body: dup, headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(r.calls).toHaveLength(1);
    const sent = JSON.parse(r.calls[0]!.body) as Record<string, unknown>;
    expect(Object.keys(sent).filter((k) => k === "project")).toHaveLength(1);
    expect(sent.project).toBe(projectOf("a"));
    expect(r.calls[0]!.body).not.toContain(CACHED);
  });

  test("the app model allowlist and the ledger read the envelope's model; a method that runs no model has no allowlist", async () => {
    // The answer names no model of its own, so the row keeps the model of the request.
    const r = await rig(() => sse(wrapped({ candidates: [{ finishReason: "STOP" }] })), { app: { models: ["zz-allowed"] } });
    const denied = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("x-ais-gateway-error")).toBe("model");
    expect(r.calls).toHaveLength(0);
    const ok = await r.call(GEN, { method: "POST", body: envelope({ model: "models/zz-allowed" }), headers: CLIENT_HEADERS });
    expect(ok.status).toBe(200);
    expect(r.calls[0]!.body).toBe(envelope({ project: projectOf("a"), model: "models/zz-allowed" }));
    expect((await r.rows()).map((x) => [x.status, x.model])).toEqual([["rejected", "gemini-synthetic-1"], ["ok", "zz-allowed"]]);
    const plain = await rig(() => json("{}"), { app: { models: ["zz-allowed"] } });
    expect((await plain.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: "{}" })).status).toBe(200);
    expect(plain.calls).toHaveLength(1);
  });

  test("a method that runs no model has no daily token cap, and its rows add no tokens", async () => {
    const r = await rig(() => sse(wrapped({ ...chunk("x"), usageMetadata: usage })), { app: { dailyTokens: 50 } });
    expect((await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS })).status).toBe(200);
    await r.rows();
    // 60 input and 25 output tokens: the cap of 50 is reached for the next model call.
    const capped = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(capped.status).toBe(429);
    expect(capped.headers.get("x-ais-gateway-error")).toBe("daily_cap");
    expect((await r.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: "{}" })).status).toBe(200);
    expect(r.calls).toHaveLength(2);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "ok", http: 200, method: "loadCodeAssist" });
  });

  test("a path that is not a Code Assist call is denied with 404, and a wrong gateway token is refused; the upstream hears nothing", async () => {
    const r = await rig(() => sse(wrapped(chunk("ok"))));
    for (const [method, path] of [["POST", "/gem/v1internal:load_CodeAssist"], ["GET", "/gem/v1internal:loadCodeAssist"], ["POST", "/gem/oauth2/v2/token"], ["GET", "/gem/oauth2/v2/userinfo"], ["POST", "/gem/_prod/v1internal:loadCodeAssist"]] as const) {
      const res = await r.call(path, { method, body: "{}" });
      expect(res.status).toBe(404);
      expect(res.headers.get("x-ais-gateway-error")).toBe("unknown_path");
      expect(((await res.json()) as { error: { message: string } }).error.message).toContain("family unknown");
    }
    const wrong = await createGatewayApp(r.deps).request(`http://gw.test${GEN}`, { method: "POST", body: envelope(), headers: { authorization: "Bearer aisg_wrong_SYNTHETIC_FIXTURE" } });
    expect(wrong.status).toBe(401);
    expect(((await wrong.json()) as { error: { status: string } }).error.status).toBe("UNAUTHENTICATED");
    expect(r.calls).toHaveLength(0);
  });


  test("a 401 gets one refresh and one retry with the fresh token", async () => {
    const expired = '{"error":{"code":401,"message":"expired","status":"UNAUTHENTICATED"}}';
    const r = await rig((c) => (c.headers.get("authorization")?.includes("-fresh-") ? sse(wrapped(chunk("fresh", { finishReason: "STOP" }))) : json(expired, 401)));
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(wrapped(chunk("fresh", { finishReason: "STOP" })));
    expect(r.refreshed).toEqual(["a"]);
    expect(r.calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer tok-a-SYNTHETIC_FIXTURE", "Bearer tok-a-fresh-SYNTHETIC_FIXTURE"]);
    expect(r.calls[1]!.body).toBe(r.calls[0]!.body);
    const rows = await r.rows();
    expect(rows.map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["a", "upstream_error", 401, 1],
      ["a", "ok", 200, 2],
    ]);
    expect(rows[0]!.attemptKey).toBeTruthy();
    expect(rows[1]!.attemptKey).toBeTruthy();
    expect(rows[0]!.attemptKey).not.toBe(rows[1]!.attemptKey);
  });

  test("a 401 never reaches a Code Assist client: a pool member that answers 401 twice is held back and the next member serves", async () => {
    const expired = '{"error":{"code":401,"message":"expired","status":"UNAUTHENTICATED"}}';
    const r = await rig((c) => (c.headers.get("authorization")?.includes("tok-a-") ? json(expired, 401) : sse(STREAM_B)), { members: ["a", "b"] });
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(STREAM_B);
    // a: the call, the one refresh, the retry; then b.
    expect(r.calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer tok-a-SYNTHETIC_FIXTURE", "Bearer tok-a-fresh-SYNTHETIC_FIXTURE", "Bearer tok-b-SYNTHETIC_FIXTURE"]);
    expect(r.refreshed).toEqual(["a"]);
    expect(r.logs.find((l) => l.event === "failover")).toMatchObject({ reason: "credential", from: "a", to: "b" });
    // Nothing is held back for the next request: a is asked again (owner rule, 7 Dec 2026).
    expect((await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS })).status).toBe(200);
    expect(r.calls[3]!.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    // The same on a method that runs no model.
    const load = await rig((c) => (c.headers.get("authorization")?.includes("tok-a-") ? json(expired, 401) : json('{"currentTier":{"id":"free-tier"}}')), { members: ["a", "b"] });
    expect((await load.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: '{"metadata":{"ideType":"ANTIGRAVITY"}}' })).status).toBe(200);
    expect(load.calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer tok-a-SYNTHETIC_FIXTURE", "Bearer tok-a-fresh-SYNTHETIC_FIXTURE", "Bearer tok-b-SYNTHETIC_FIXTURE"]);
  });

  test("a 401 whose refresh cannot run (a cooldown, or a login that is not refreshable) never reaches a Code Assist client: the client gets the native 401 UNAUTHENTICATED of the gateway", async () => {
    const expired = '{"error":{"code":401,"message":"expired","status":"UNAUTHENTICATED"}}';
    for (const failure of [new RefreshCooldownError("gemini", "a"), new NotRefreshableError("gemini", "a")]) {
      const creds = {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) }),
        refreshAfter401: async () => {
          throw failure;
        },
      } as unknown as GatewayDeps["creds"];
      const r = await rig(() => json(expired, 401), { creds });
      const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
      expect(res.status).toBe(401);
      expect(res.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");
      // Google's 401 is neither retried nor the client's answer.
      expect(r.calls).toHaveLength(1);
      expect(requestLog(r).at(-1)).toMatchObject({ status: "credential_error", http: 401 });
      // A pin answers the same 401.
      const pin = await rig(() => json(expired, 401), { creds, app: { target: { kind: "pin", identity: "a" } } });
      const pinned = await pin.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
      expect(pinned.status).toBe(401);
      expect(pinned.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");
    }
  });

  test("a member alone that answers 401 twice: the client gets the gateway's native 401 UNAUTHENTICATED credential error and nothing is held", async () => {
    const expired = '{"error":{"code":401,"message":"expired","status":"UNAUTHENTICATED"}}';
    const r = await rig(() => json(expired, 401), { members: ["a"] });
    const first = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(first.status).toBe(401);
    expect(first.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");
    const body = (await first.json()) as { error: { code: number; status: string; message: string } };
    expect(body.error).toMatchObject({ code: 401, status: "UNAUTHENTICATED" });
    expect(body.error.message).toContain("AIS gateway");
    expect(r.calls).toHaveLength(2);
    expect(r.refreshed).toEqual(["a"]);
    const rows = await r.rows();
    expect(rows.map((x) => [x.identity, x.status, x.httpStatus, x.attempt])).toEqual([
      ["a", "upstream_error", 401, 1],
      ["a", "credential_error", 401, 2],
    ]);
    expect(rows[0]!.attemptKey).toBeTruthy();
    expect(rows[1]!.attemptKey).toBeTruthy();
    expect(rows[0]!.attemptKey).not.toBe(rows[1]!.attemptKey);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "credential_error", http: 401, reason: "credential:refresh-failed" });
    // Nothing is held: the next call asks Google again.
    const again = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(again.status).toBe(401);
    expect(r.calls.length).toBeGreaterThan(2);
    // A pin answers the same 401.
    const pin = await rig(() => json(expired, 401), { app: { target: { kind: "pin", identity: "a" } } });
    const pinned = await pin.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(pinned.status).toBe(401);
    expect(pinned.headers.get("x-ais-gateway-error")).toBe("credential_unavailable");
    expect(pin.calls).toHaveLength(2);
  });

  test("a 401 on a method that runs no model gets the same refresh and retry", async () => {
    const r = await rig((c) => (c.headers.get("authorization")?.includes("-fresh-") ? json('{"currentTier":{"id":"free-tier"}}') : json('{"error":{"code":401}}', 401)));
    const res = await r.call("/gem/v1internal:loadCodeAssist", { method: "POST", body: '{"metadata":{"ideType":"ANTIGRAVITY"}}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"currentTier":{"id":"free-tier"}}');
    expect(r.refreshed).toEqual(["a"]);
    expect(r.calls.map((c) => c.body)).toEqual(['{"metadata":{"ideType":"ANTIGRAVITY"}}', '{"metadata":{"ideType":"ANTIGRAVITY"}}']);
  });

  test("a limit answer holds the member and the next member gets the same request with its own token and its own project", async () => {
    const r = await rig((c) => (c.headers.get("authorization")?.includes("tok-a-") ? json(QUOTA, 429) : sse(STREAM_B)), { members: ["a", "b"] });
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(STREAM_B);
    const url = `${DAILY}/v1internal:streamGenerateContent?alt=sse`;
    expect(r.calls.map((c) => [c.url, c.headers.get("authorization")])).toEqual([
      [url, "Bearer tok-a-SYNTHETIC_FIXTURE"],
      [url, "Bearer tok-b-SYNTHETIC_FIXTURE"],
    ]);
    expect(r.calls[0]!.body).toBe(envelope({ project: projectOf("a") }));
    expect(r.calls[1]!.body).toBe(envelope({ project: projectOf("b") }));
    const rows = await r.rows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ identity: "a", model: "gemini-synthetic-1", status: "upstream_error", httpStatus: 429, inputTokens: 0, outputTokens: 0 });
    expect(rows[1]).toMatchObject({ identity: "b", model: "gemini-synthetic-1", status: "ok", httpStatus: 200, inputTokens: 60, outputTokens: 25 });
    expect(r.logs.find((l) => l.event === "gemini_refusal")).toMatchObject({ method: "streamGenerateContent", model: "gemini-synthetic-1", http: 429, kind: "quota", google: { reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "3600s" } } });
    expect(r.logs.find((l) => l.event === "failover")).toMatchObject({ reason: "quota", from: "a", to: "b" });
    expect(JSON.stringify(r.logs)).not.toContain("SYNTHETIC_FIXTURE-project");
    expect(JSON.stringify(r.logs)).not.toContain("tok-");
  });


  test("a suspension blocks the member at once: the next member serves, and the blocked member is never asked again", async () => {
    const r = await rig((c) => (c.headers.get("authorization")?.includes("tok-a-") ? json(TOS, 403) : sse(STREAM_B)), { members: ["a", "b"] });
    const first = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(STREAM_B);
    expect([...r.blocked]).toEqual(["a"]);
    expect(r.calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer tok-a-SYNTHETIC_FIXTURE", "Bearer tok-b-SYNTHETIC_FIXTURE"]);
    for (let i = 0; i < 3; i++) await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(r.calls.filter((c) => c.headers.get("authorization")?.includes("tok-a-"))).toHaveLength(1);
    expect(r.calls.filter((c) => c.headers.get("authorization")?.includes("tok-b-"))).toHaveLength(4);
    const rows = await r.rows();
    expect(rows[0]).toMatchObject({ identity: "a", status: "upstream_error", httpStatus: 403 });
  });

  test("a suspension by every member: the client gets Google's own answer, unchanged, and each member is blocked", async () => {
    const r = await rig(() => json(TOS, 403), { members: ["a", "b"] });
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(await res.text()).toBe(TOS);
    expect(r.calls).toHaveLength(2);
    expect([...r.blocked]).toEqual(["a", "b"]);
    // Not the pool's limit answer: no hold, no 429.
    expect((await r.rows()).map((x) => [x.identity, x.status, x.httpStatus])).toEqual([["a", "upstream_error", 403], ["b", "upstream_error", 403]]);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_suspended" });
  });

  test("a pin app answers a suspension with Google's own answer and blocks its member", async () => {
    const r = await rig(() => json(TOS, 403), { app: { target: { kind: "pin", identity: "a" } } });
    const res = await r.call(GEN, { method: "POST", body: envelope() });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBe("upstream_suspended");
    expect(await res.text()).toBe(TOS);
    expect(r.calls).toHaveLength(1);
    expect([...r.blocked]).toEqual(["a"]);
  });

  test("403 VALIDATION_REQUIRED passes through unchanged: the member is not held or blocked, and the log names the reason", async () => {
    const verify = googleError(403, "PERMISSION_DENIED", [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", metadata: { validation_url: "https://accounts.google.com/signin/continue?plt=SYNTHETIC_FIXTURE-plt" } }], "Verify your account to continue.");
    const r = await rig(() => json(verify, 403), { members: ["a", "b"] });
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: AG_HEADERS });
    expect(res.status).toBe(403);
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
    expect(await res.text()).toBe(verify);
    expect(r.calls).toHaveLength(1);
    expect([...r.blocked]).toEqual([]);
    expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_validation_required" });
    expect(requestLog(r).at(-1)!.google).toEqual({ status: "PERMISSION_DENIED", reason: "VALIDATION_REQUIRED" });
    expect(JSON.stringify(requestLog(r))).not.toContain("accounts.google.com");
    expect(JSON.stringify(requestLog(r))).not.toContain("SYNTHETIC_FIXTURE-plt");
    // Not a hold: the next call reaches Google again.
    await r.call(GEN, { method: "POST", body: envelope(), headers: AG_HEADERS });
    expect(r.calls).toHaveLength(2);
  });

  test("the credit balance of an answer reaches the state and stays in the client's bytes (JSON and SSE)", async () => {
    const credits = [{ creditType: "GOOGLE_ONE_AI", creditAmount: 321 }];
    const answer = JSON.stringify({ response: { ...chunk("paid"), usageMetadata: usage }, traceId: "t", remainingCredits: credits });
    const r = await rig(() => json(answer));
    const res = await r.call("/gem/v1internal:generateContent", { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(await res.text()).toBe(answer);
    expect(r.state.creditsOf("a")).toEqual({ balances: [{ creditType: "GOOGLE_ONE_AI", amount: 321 }], at: NOW.toISOString() });
    const stream = `data: ${JSON.stringify({ response: { ...chunk("paid", { finishReason: "STOP" }), usageMetadata: usage }, traceId: "t", remainingCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 5 }] })}\n\n`;
    const s = await rig(() => sse(stream));
    const streamed = await s.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(await streamed.text()).toBe(stream);
    expect(s.state.creditsOf("a")?.balances).toEqual([{ creditType: "GOOGLE_ONE_AI", amount: 5 }]);
    expect((await s.rows())[0]).toMatchObject({ inputTokens: 60, outputTokens: 25, status: "ok", streamed: true });
  });

  test("a 429 passes through as it came: no rewrite, no model list read, and Google's reason is in the request log", async () => {
    const out: string[] = [];
    const refusal = googleError(429, "RESOURCE_EXHAUSTED", [info("RATE_LIMIT_EXCEEDED", { model: "gemini-synthetic-1", quotaResetDelay: "3.5s", consumer: `projects/${projectOf("a")}`, project_id: projectOf("a") }), { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "4s" }], "Resource has been exhausted (e.g. check quota).");
    // A pin has one member, so the member's own answer is the client's.
    const r = await rig(() => json(refusal, 429), { app: { target: { kind: "pin", identity: "a" } }, log: (l) => void out.push(l) });
    const res = await r.call(GEN, { method: "POST", body: envelope(), headers: CLIENT_HEADERS });
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Resource has been exhausted (e.g. check quota).");
    expect(r.calls).toHaveLength(1);
    const line = out.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request")!;
    expect(line).toMatchObject({ provider: "gemini", method: "streamGenerateContent", model: "gemini-synthetic-1", ua: "client-1.5.20", host: "daily", http: 429, google: { status: "RESOURCE_EXHAUSTED", reason: "RATE_LIMIT_EXCEEDED", retryDelaySecs: 4 } });
    expect(line.google).toMatchObject({ metadata: { model: "gemini-synthetic-1", quotaResetDelay: "3.5s" } });
    expect(JSON.stringify(line)).not.toContain("SYNTHETIC_FIXTURE-project");
    expect(JSON.stringify(line)).not.toContain("tok-");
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
      expect(c.url).toBe(`${DAILY}/v1internal:fetchAvailableModels`);
      expect(JSON.parse(c.body)).toEqual({ project: projectOf(c.headers.get("authorization")?.includes("tok-a-") ? "a" : "b") });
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
    const res = await r.call(GEN, { method: "POST", body: envelope() });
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

  test("through the gateway, a dead login answers the client a native 401 with the sign-in instruction", async () => {
    await writeGeminiGrant("work", grant({ expiresAt: Date.now() - 1000 }), root);
    tokenAnswer = () => json(400, { error: "invalid_grant" });
    const r = await rig(() => sse(wrapped(chunk("never sent"))), { members: ["work"], creds: cache as unknown as GatewayDeps["creds"] });
    const res = await r.call(GEN, { method: "POST", body: envelope() });
    expect(res.status).toBe(401);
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

  test("a suspension answer to a model call marks the member: the pool skips it at once, the next member serves, and nothing more goes to it", async () => {
    await writeGeminiGrant("a", grant(), root);
    await writeGeminiGrant("b", grant({ accessToken: "access-b-SYNTHETIC_FIXTURE", refreshToken: "refresh-b-SYNTHETIC_FIXTURE" }), root);
    const auth: string[] = [];
    const ok = '{"response":{"candidates":[]},"traceId":"SYNTHETIC_FIXTURE-trace"}';
    const r = await rig(
      (c) => {
        auth.push(c.headers.get("authorization") ?? "");
        return c.headers.get("authorization") === "Bearer access-old-SYNTHETIC_FIXTURE" ? new Response(TOS, { status: 403, headers: { "content-type": "application/json" } }) : new Response(ok, { headers: { "content-type": "application/json" } });
      },
      { members: ["a", "b"], creds: cache as unknown as GatewayDeps["creds"] },
    );
    const first = await r.call(GEN, { method: "POST", body: envelope() });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(ok);
    // The grant of each member names the same project, so the body is the same for both calls.
    expect(r.calls.map((c) => c.body)).toEqual([envelope({ project: PROJECT }), envelope({ project: PROJECT })]);
    expect(await readGeminiBlocked("a", root)).toMatchObject({ code: "tos_violation", httpStatus: 403 });
    expect(await cache.loggedOut("gemini", "a")).toBe(true);
    expect(await cache.loggedOut("gemini", "b")).toBe(false);
    for (let i = 0; i < 4; i++) await r.call(GEN, { method: "POST", body: envelope() });
    expect(auth.filter((a) => a === "Bearer access-old-SYNTHETIC_FIXTURE")).toHaveLength(1);
    expect(auth.filter((a) => a === "Bearer access-b-SYNTHETIC_FIXTURE")).toHaveLength(5);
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
  test("the client's query string reaches Google as it came, on a model call and on any other method", async () => {
    const r = await rig(() => sse(wrapped(chunk("x"))));
    expect((await r.call("/gem/v1internal:streamGenerateContent?alt=sse&client=SYNTHETIC_FIXTURE-1", { method: "POST", body: envelope() })).status).toBe(200);
    expect((await r.call("/gem/v1internal:loadCodeAssist?x=1", { method: "POST", body: "{}" })).status).toBe(200);
    expect(r.calls.map((c) => c.url)).toEqual([`${DAILY}/v1internal:streamGenerateContent?alt=sse&client=SYNTHETIC_FIXTURE-1`, `${DAILY}/v1internal:loadCodeAssist?x=1`]);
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

describe("the User-Agent of the gateway's own Gemini reads", () => {
  test("no source file of the Gemini route names a User-Agent of its own: the gateway's list and summary reads use the constants, and a client call keeps its own", async () => {
    const { readFileSync } = await import("node:fs");
    const files = ["src/gateway/gemini-quota.ts", "src/gateway/gemini-wire.ts", "src/gateway/providers/gemini.ts", "src/identities/gemini-oauth.ts", "src/identities/gemini-grant.ts", "src/server/gemini-login.ts"];
    for (const f of files) {
      const text = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
      // A string literal that looks like a client name and version is allowed only in the definition of the constant.
      const literals = [...text.matchAll(/["'](?:antigravity|GeminiCLI|google-api-nodejs-client|Antigravity)\/[^"']*["']/g)].map((m) => m[0]);
      // The two constants: antigravity/1.0 and the CLI string.
      expect(literals).toEqual(f === "src/identities/gemini-oauth.ts" ? ['"antigravity/1.0"', `"${ANTIGRAVITY_CLIENT_USER_AGENT}"`] : []);
    }
    // A client call keeps its own User-Agent and client headers: the adapter sets the credential header only.
    const cred = { identity: "a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: PROJECT };
    expect(geminiAdapter.authHeaders(cred, new Headers())).toEqual({ authorization: "Bearer tok-a-SYNTHETIC_FIXTURE" });
    const headers = upstreamHeaders(geminiAdapter, cred, new Headers({ "user-agent": "client/9", "x-goog-api-client": "gl-go/1", "x-goog-api-key": "aisg_SYNTHETIC_FIXTURE", authorization: "Bearer aisg_SYNTHETIC_FIXTURE", cookie: "c=1", "accept-encoding": "br", "x-forwarded-for": "192.0.2.1", "cf-connecting-ip": "192.0.2.1" }));
    expect(headers.get("user-agent")).toBe("client/9");
    expect(headers.get("x-goog-api-client")).toBe("gl-go/1");
    expect(headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    expect(headers.get("accept-encoding")).toBe("identity");
    for (const gone of ["x-goog-api-key", "cookie", "x-forwarded-for", "cf-connecting-ip", "host", "content-length"]) expect(headers.has(gone)).toBe(false);
  });
});
const UP_ERR = (details: unknown[], message = "Resource has been exhausted (e.g. check quota).", code = 429, status = "RESOURCE_EXHAUSTED"): string => JSON.stringify({ error: { code, message, status, details } });
const RESET = "2099-12-01T03:00:00.000Z";
const MODEL = "gemini-synthetic-1";
const LIST_ZERO = { models: { [MODEL]: { displayName: "Synthetic One", quotaInfo: { remainingFraction: 0, resetTime: RESET } }, other: { displayName: "Other", quotaInfo: { remainingFraction: 0.5, resetTime: RESET } } } };

describe("gemini wire: refusal log", () => {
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

  test("the request log line of a 403 whose message names the member's project holds no project id and no message", async () => {
    const out: string[] = [];
    const refusal = googleError(403, "PERMISSION_DENIED", [info("ACCESS_TOKEN_EXPIRED")], `Caller has no permission to use project ${projectOf("a")}; check the project`);
    const r = await rig(() => json(refusal, 403), { app: { name: "gem", target: { kind: "pin", identity: "a" } } as Partial<GatewayApp>, log: (l) => void out.push(l) });
    const res = await r.call("/gem/v1internal:generateContent", { method: "POST", body: envelope(), headers: { "user-agent": ANTIGRAVITY_USER_AGENT, "content-type": "application/json" } });
    expect(res.status).toBe(403);
    // The client gets Google's answer as it came; the log line names the reason only.
    expect(await res.text()).toBe(refusal);
    const line = out.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request")!;
    expect(line).toMatchObject({ provider: "gemini", method: "generateContent", http: 403, upstream: { code: "403" } });
    expect(line.upstream).not.toHaveProperty("message");
    expect(out.join("\n")).not.toContain(projectOf("a"));
  });

  test("the per-model quota rows come from the mapped list, with any model name", () => {
    expect(modelQuotaRows(mapAvailableModels(LIST_ZERO))).toEqual([
      { model: MODEL, displayName: "Synthetic One", remainingFraction: 0, resetTime: RESET },
      { model: "other", displayName: "Other", remainingFraction: 0.5, resetTime: RESET },
    ]);
  });
});

describe("gateway: Gemini 429 details", () => {
  const isList = (c: Call): boolean => c.url.endsWith(":fetchAvailableModels");
  const PIN = { app: { name: "gem", target: { kind: "pin", identity: "a" } } as Partial<GatewayApp> };

  test("a 429 is never rewritten and no model list is read for it: the client gets Google's answer as it came, and the log names the reason", async () => {
    const out: string[] = [];
    const refusal = UP_ERR([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", metadata: { quotaResetDelay: "9000s", project_id: PROJECT } }]);
    const r = await rig(() => json(refusal, 429), { ...PIN, log: (l) => void out.push(l) });
    const res = await r.call("/gem/v1internal:generateContent", { method: "POST", body: envelope(), headers: { "user-agent": ANTIGRAVITY_USER_AGENT, "content-type": "application/json" } });
    expect(res.status).toBe(429);
    expect(await res.text()).toBe(refusal);
    expect(r.calls).toHaveLength(1);
    const row = out.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "request")!;
    expect(row).toMatchObject({ provider: "gemini", method: "generateContent", model: MODEL, ua: "antigravity-1.0", host: "daily", http: 429, reason: "provider_rate_limit", google: { status: "RESOURCE_EXHAUSTED", reason: "RATE_LIMIT_EXCEEDED", metadata: { quotaResetDelay: "9000s" } } });
    const all = out.join("\n");
    expect(all).not.toContain(PROJECT);
    expect(all).not.toContain("tok-a-SYNTHETIC_FIXTURE");
  });

  test("a short capacity 503 waits once and retries upstream; if Google still answers 503 it passes through unchanged", async () => {
    const cap = UP_ERR([{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_CAPACITY_EXHAUSTED" }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" }], "busy", 503, "UNAVAILABLE");
    const waits: number[] = [];
    const r = await rig(() => json(cap, 503), PIN);
    r.deps.sleep = async (ms) => void waits.push(ms);
    const res = await r.call("/gem/v1internal:generateContent", { method: "POST", body: envelope() });
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(cap);
    expect(r.calls).toHaveLength(2);
    expect(waits).toEqual([2_000]);
    // Google sent no retry-after header, so the answer has none: the gateway writes none.
    expect(res.headers.get("retry-after")).toBeNull();
    expect(res.headers.get("x-ais-gateway-error")).toBeNull();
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

describe("gateway: Gemini pass-through forwards a client call once", () => {
  const VERIFY = googleError(403, "PERMISSION_DENIED", [info("VALIDATION_REQUIRED")], "Verify your account to continue.");
  const SUMMARY = "/gem/v1internal:retrieveUserQuotaSummary";
  const PIN = { app: { name: "gem", target: { kind: "pin", identity: "a" } } as Partial<GatewayApp> };
  const post = (r: Rig, path: string, ua: string = CLIENT_UA): Promise<Response> => r.call(path, { method: "POST", body: envelope(), headers: { "content-type": "application/json", "user-agent": ua } });
  const uaOf = (c: Call): string | null => c.headers.get("user-agent");
  let savedEnv: string | undefined;
  beforeEach(() => {
    savedEnv = process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
    else process.env.AIS_GATEWAY_GEMINI_USER_AGENT = savedEnv;
  });
  // Google refuses every client string: nothing may reach it a second time, with any string.
  const refuse = (): Response => json(VERIFY, 403);

  for (const [name, path] of [["streamGenerateContent", GEN], ["generateContent", "/gem/v1internal:generateContent"], ["retrieveUserQuotaSummary", SUMMARY]] as const) {
    test(`${name} refused with 403 VALIDATION_REQUIRED: one upstream call, the real 403 reaches the client`, async () => {
      const r = await rig(refuse, PIN);
      const res = await post(r, path);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(VERIFY);
      expect(r.calls.map(uaOf)).toEqual([CLIENT_UA]);
      expect(requestLog(r).at(-1)).toMatchObject({ status: "upstream_error", http: 403, reason: "upstream_validation_required", ua: "client-1.5.20" });
    });
  }

  test("a call that is answered 200 is forwarded once with the client's own string", async () => {
    const r = await rig(() => json(JSON.stringify({ response: { summary: "SYNTHETIC_FIXTURE-ok" } })), PIN);
    const res = await post(r, SUMMARY, "antigravity/SYNTHETIC_FIXTURE-9.9 (other)");
    expect(res.status).toBe(200);
    expect(r.calls.map(uaOf)).toEqual(["antigravity/SYNTHETIC_FIXTURE-9.9 (other)"]);
  });

  test("a quota summary 429 relays the response and logs only reviewed codes and numeric quota data", async () => {
    const description = "Synthetic private quota note for account abc73";
    const body = googleError(429, "RESOURCE_EXHAUSTED", [
      info("QUOTA_EXHAUSTED", { quotaResetDelay: "3.5s", hint: description }),
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "2s" },
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ subject: "abc73", description }] },
    ], description);
    const r = await rig(() => new Response(body, { status: 429, headers: {
      "content-type": "application/json", "retry-after": "3",
    } }), PIN);
    const res = await post(r, SUMMARY);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("3");
    expect(await res.text()).toBe(body);
    expect(r.calls.map(uaOf)).toEqual([CLIENT_UA]);
    expect(requestLog(r).at(-1)?.google).toEqual({
      status: "RESOURCE_EXHAUSTED", reason: "QUOTA_EXHAUSTED", retryDelaySecs: 2, quotaResetDelaySecs: 3.5,
    });
    expect(JSON.stringify(r.logs)).not.toContain(description);
    expect(JSON.stringify(r.logs)).not.toContain("abc73");
  });

  test("two calls in a row both carry the client's own string: nothing is pinned", async () => {
    const r = await rig(refuse, PIN);
    await post(r, SUMMARY);
    await post(r, SUMMARY);
    await post(r, GEN);
    expect(r.calls.map(uaOf)).toEqual([CLIENT_UA, CLIENT_UA, CLIENT_UA]);
    expect(r.calls.map(uaOf)).not.toContain(ANTIGRAVITY_USER_AGENT);
  });

  test("a suspension and another 403 pass through after one call", async () => {
    const other = googleError(403, "PERMISSION_DENIED", [info("SOMETHING_ELSE")], "Denied.");
    for (const body of [TOS, other]) {
      const r = await rig(() => json(body, 403), PIN);
      const res = await post(r, SUMMARY);
      expect(res.status).toBe(403);
      expect(await res.text()).toBe(body);
      expect(r.calls).toHaveLength(1);
    }
  });

  test("AIS_GATEWAY_GEMINI_USER_AGENT set: the call is still forwarded once", async () => {
    process.env.AIS_GATEWAY_GEMINI_USER_AGENT = "SYNTHETIC_FIXTURE-ua/1";
    const r = await rig(refuse, PIN);
    const res = await post(r, SUMMARY);
    expect(res.status).toBe(403);
    expect(r.calls.map(uaOf)).toEqual([CLIENT_UA]);
  });
});

describe("gateway: Gemini public SSE keepalives", () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  test("emits : keepalive comments during silent gaps on frame=sse and forwards unwrapped events", async () => {
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode(wrapped(chunk("first"))));
        await sleep(75);
        controller.enqueue(enc.encode(wrapped({ ...chunk("second"), usageMetadata: usage })));
        controller.close();
      },
    });
    const res = await geminiAdapter.transformResponse!(
      new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      { log: () => undefined, frame: "sse", keepaliveMs: 25 },
    );
    const body = await res.text();
    const keepalives = body.match(/: keepalive\n\n/g) ?? [];
    expect(keepalives.length).toBeGreaterThanOrEqual(2);
    expect(body).toContain('"text":"first"');
    expect(body).toContain('"text":"second"');
    // UsageTap cleanly ignores SSE keepalive comments and extracts exact Gemini token counts.
    const tap = new UsageTap("gemini", "text/event-stream");
    tap.write(enc.encode(": keepalive\n\n"));
    tap.write(enc.encode(body));
    expect(tap.status()).toBe("ok");
    expect(tap.result()).toMatchObject({ inputTokens: 60, outputTokens: 25, cacheReadTokens: 40 });
  });

  test("resets the keepalive timer whenever an upstream chunk arrives", async () => {
    const upstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i++) {
          await sleep(15);
          controller.enqueue(enc.encode(wrapped(chunk(`c${i}`))));
        }
        controller.close();
      },
    });
    const res = await geminiAdapter.transformResponse!(
      new Response(upstream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      { log: () => undefined, frame: "sse", keepaliveMs: 50 },
    );
    const body = await res.text();
    expect(body).not.toContain(": keepalive");
    expect(body).toContain('"text":"c0"');
    expect(body).toContain('"text":"c3"');
  });

  test("clears timers and propagates upstream error and downstream cancel", async () => {
    // Upstream error
    const errStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await sleep(10);
        controller.error(new Error("SYNTHETIC_FIXTURE upstream boom"));
      },
    });
    const wrappedErr = withSseKeepalive(errStream, 20);
    await expect(readAll(wrappedErr)).rejects.toThrow("SYNTHETIC_FIXTURE upstream boom");

    // Downstream cancel
    let cancelled = false;
    const silentStream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const wrappedCancel = withSseKeepalive(silentStream, 20);
    const reader = wrappedCancel.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(dec.decode(first.value)).toBe(": keepalive\n\n");
    await reader.cancel("client_left");
    expect(cancelled).toBe(true);
    // Allow another interval to pass to confirm no unhandled timer error occurs.
    await sleep(35);
  });

  test("does not emit SSE keepalive comments on frame=array or frame=json", async () => {
    // frame=array
    const arrayUpstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await sleep(45);
        controller.enqueue(enc.encode(wrapped(chunk("arr"))));
        controller.close();
      },
    });
    const arrayRes = await geminiAdapter.transformResponse!(
      new Response(arrayUpstream, { status: 200, headers: { "content-type": "text/event-stream" } }),
      { log: () => undefined, frame: "array", keepaliveMs: 15 },
    );
    const arrayText = await arrayRes.text();
    expect(arrayText).not.toContain(": keepalive");
    expect(JSON.parse(arrayText)).toEqual([chunk("arr")]);

    // frame=json
    const jsonUpstream = new ReadableStream<Uint8Array>({
      async start(controller) {
        await sleep(45);
        controller.enqueue(enc.encode(JSON.stringify({ response: chunk("one") })));
        controller.close();
      },
    });
    const jsonRes = await geminiAdapter.transformResponse!(
      new Response(jsonUpstream, { status: 200, headers: { "content-type": "application/json" } }),
      { log: () => undefined, frame: "json", keepaliveMs: 15 },
    );
    const jsonText = await jsonRes.text();
    expect(jsonText).not.toContain(": keepalive");
    expect(JSON.parse(jsonText)).toEqual(chunk("one"));
  });
});
