import { randomUUID } from "node:crypto";

/**
 * Wire facts of the Gemini (Google One AI Ultra, Antigravity) route. They come from third-party open-source Antigravity clients,
 * not from Google. The route is the owner's choice and is against Google's terms (docs/agents/gateway.md, "gemini").
 *
 * The client speaks the public Gemini API (`/v1beta/models/<model>:streamGenerateContent?alt=sse`, as `@ai-sdk/google` sends it).
 * Upstream speaks `v1internal`: the same request wrapped in an envelope with the project, and each answer wrapped in
 * `{ response, traceId }`. This module wraps the request and unwraps the answer. It holds no secret and does no I/O.
 */

/** Upstream hosts, in the order tried. Quota reads stay on the first. */
export const GEMINI_DAILY_BASE = "https://daily-cloudcode-pa.googleapis.com";
export const GEMINI_PROD_BASE = "https://cloudcode-pa.googleapis.com";

/** Hostname of the upstream, for the models-check memo and tests. */
export const GEMINI_LIST_METHOD = "fetchAvailableModels";

export type GeminiMethod = "streamGenerateContent" | "generateContent" | "countTokens";

const MODEL_CALL = /^\/(?:v1(?:beta|alpha)?\/)?models\/([^/:]+):(streamGenerateContent|generateContent|countTokens)$/;

function decode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/** The model and the method of a client model call, or undefined when the path is not one the route serves. An id with a slash (also an encoded one) is refused. */
export function parseGeminiPath(rest: string): { model: string; method: GeminiMethod } | undefined {
  const m = MODEL_CALL.exec(rest.endsWith("/") ? rest.slice(0, -1) : rest);
  if (!m) return undefined;
  const id = decode(m[1] as string);
  if (id === undefined || id === "" || /[\s/\\]/.test(id)) return undefined;
  return { model: id, method: m[2] as GeminiMethod };
}

export const geminiModelFromPath = (rest: string): string | undefined => parseGeminiPath(rest)?.model;

/** The model-list paths a client may call: the collection and one model, in any of the public version prefixes. */
export function parseGeminiListPath(rest: string): { id: string } | undefined {
  const m = /^\/(?:v1(?:beta|alpha)?\/)?models(?:\/([^/:]+))?\/?$/.exec(rest);
  if (!m) return undefined;
  if (m[1] === undefined) return { id: "" };
  const id = decode(m[1]);
  return id === undefined || id === "" || /[\s/\\]/.test(id) ? undefined : { id };
}

const enc = new TextEncoder();

/**
 * The v1internal envelope around the client's body. The body is parsed once and must be a plain JSON object; the envelope is built as
 * an object, and the client's whole body goes under `request` and nowhere else. So no client key can set `model`, `project`,
 * `requestId` or any other envelope field, and a body that is not one JSON object (for example one with trailing members after
 * its closing brace) is refused. Returns undefined when the body is not a JSON object.
 */
export function wrapGenerate(model: string, project: string, body: Uint8Array, requestId: string = newRequestId(), creditTypes: readonly string[] = []): Uint8Array | undefined {
  const request = validatedRequest(body);
  if (!request) return undefined;
  // `enabledCreditTypes` lets Google draw purchased credits once the plan windows are full. It comes from the owner setting only, never from the client body.
  const head = JSON.stringify({ project, requestId, model, userAgent: "antigravity", requestType: "agent", ...(creditTypes.length > 0 ? { enabledCreditTypes: [...creditTypes] } : {}) });
  // The envelope is joined from bytes: the head, `"request":`, the validated request bytes and a closing brace. The body is not written out again.
  const prefix = enc.encode(`${head.slice(0, -1)},"request":`);
  const out = new Uint8Array(prefix.length + request.length + 1);
  out.set(prefix, 0);
  out.set(request, prefix.length);
  out[out.length - 1] = 0x7d;
  return out;
}

/**
 * Keys that mean something to `v1internal` at the top of its envelope. A client body must not carry them inside `request`: the upstream
 * may read them from there. They are removed before the body is sent. `enabledCreditTypes` comes from the owner setting only.
 */
export const GEMINI_ENVELOPE_KEYS: readonly string[] = ["model", "project", "requestId", "request_id", "userAgent", "user_agent", "requestType", "request_type", "enabledCreditTypes", "enabled_credit_types"];

const ENVELOPE_KEYS_LOWER: ReadonlySet<string> = new Set(GEMINI_ENVELOPE_KEYS.map((k) => k.toLowerCase()));
const isEnvelopeKey = (key: string): boolean => ENVELOPE_KEYS_LOWER.has(key.toLowerCase());

/** The verdict of one body, kept by the identity of its bytes: a pool replay of the same request does not parse it again. */
const validated = new WeakMap<Uint8Array, Uint8Array | null>();

/**
 * The bytes to send as `request`, or undefined when the body is not one JSON object. The body is parsed once for each request (the
 * result is cached on the body's bytes) and the parsed object is not kept. A body with no envelope key goes as it came, byte for byte.
 * Only a body that carries an envelope key is written out again, without those keys.
 */
function validatedRequest(body: Uint8Array): Uint8Array | undefined {
  const known = validated.get(body);
  if (known !== undefined) return known ?? undefined;
  let result: Uint8Array | null = null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (isObj(parsed)) {
      // Matched without regard to case: the upstream may read `RequestId` or `ENABLEDCREDITTYPES` as the envelope key.
      const clean = Object.keys(parsed).some(isEnvelopeKey);
      if (clean) {
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) if (!isEnvelopeKey(k)) rest[k] = v;
        result = enc.encode(JSON.stringify(rest));
      } else {
        // A byte order mark is valid before JSON text but not inside the envelope.
        result = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? body.subarray(3) : body;
      }
    }
  } catch {
    result = null;
  }
  validated.set(body, result);
  return result ?? undefined;
}

/** `agent/<uuid>/<epoch ms>/<uuid>/<n>`, the shape the Antigravity client sends. */
export function newRequestId(now: number = Date.now()): string {
  return `agent/${randomUUID()}/${now}/${randomUUID()}/1`;
}

/**
 * The upstream's count-tokens request, built from the client's `{ contents }` (or `{ generateContentRequest: { contents } }`).
 * Not proven live: the shape follows the public Code Assist client. An upstream refusal reaches the client as it is.
 */
export function wrapCountTokens(model: string, body: Uint8Array): Uint8Array | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const top = parsed as Record<string, unknown>;
    const inner = typeof top.generateContentRequest === "object" && top.generateContentRequest !== null ? (top.generateContentRequest as Record<string, unknown>) : top;
    if (!Array.isArray(inner.contents)) return undefined;
    return enc.encode(JSON.stringify({ request: { model: `models/${model}`, contents: inner.contents } }));
  } catch {
    return undefined;
  }
}

/** The URL path of the upstream call, the query reduced to `alt=sse` (anything else a client sent, such as a key, never goes upstream). */
export function upstreamQuery(search: string, method: GeminiMethod): string {
  if (method !== "streamGenerateContent") return "";
  const alt = new URLSearchParams(search).get("alt");
  return alt === "sse" ? "?alt=sse" : "";
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Called with the credit balances (`remainingCredits`) that an answer or stream event carried outside its `response`. */
export type CreditObserver = (credits: GeminiCreditBalance[]) => void;

/**
 * The JSON text of an answer or of one stream event with the `response` envelope removed. Text without an envelope is returned as it is.
 * `remainingCredits` is not part of the public answer: it goes to `onCredits` and never to the client.
 */
export function unwrapJsonText(text: string, onCredits?: CreditObserver): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (!isObj(parsed) || !isObj(parsed.response)) return text;
  if (onCredits) {
    const credits = parseRemainingCredits(parsed.remainingCredits);
    if (credits) {
      try {
        onCredits(credits);
      } catch {
        // an observer never changes the answer
      }
    }
  }
  return JSON.stringify(parsed.response);
}

/** Longest event (one `data:` line) the unwrap holds. A longer one ends the stream with an error event, so memory stays bounded. */
export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/** The message of the SSE error event sent when one event is longer than the cap. */
export const SSE_EVENT_TOO_LARGE_MESSAGE = "AIS gateway: the Gemini upstream sent one stream event that is too large; the stream ends here";

/**
 * Unwraps each `data:` line of an SSE stream. Other lines (comments, blank lines) pass as they are. Lines end with LF, CRLF or a bare
 * CR (all three are SSE line ends) and each leaves with its own end. The stream keeps streaming: each complete line leaves as soon
 * as it is whole, and at most one unfinished line is held. An event over `maxEventBytes` ends the stream: the client first gets one
 * SSE `error` event (Google error shape) and `onTooLarge` runs once, so the cause is logged.
 */
export function unwrapSseStream(body: ReadableStream<Uint8Array>, opts: { maxEventBytes?: number; onTooLarge?: () => void; onCredits?: CreditObserver } = {}): ReadableStream<Uint8Array> {
  const max = opts.maxEventBytes ?? MAX_SSE_EVENT_BYTES;
  const decoder = new TextDecoder();
  let held = "";
  let scanFrom = 0;
  let stopped = false;
  const line = (raw: string): string => {
    if (!raw.startsWith("data:")) return raw;
    const value = raw.slice(5);
    const lead = value.startsWith(" ") ? " " : "";
    return `data:${lead}${unwrapJsonText(value.slice(lead.length), opts.onCredits)}`;
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (stopped) return;
        held += decoder.decode(chunk, { stream: true });
        let out = "";
        let start = 0;
        let i = scanFrom;
        while (i < held.length) {
          const ch = held[i];
          if (ch === "\n") {
            out += `${line(held.slice(start, i))}\n`;
            start = i = i + 1;
          } else if (ch === "\r") {
            // A CR at the end of the text may be the first half of a CRLF split across chunks: wait for the next byte.
            if (i + 1 >= held.length) break;
            const end = held[i + 1] === "\n" ? "\r\n" : "\r";
            out += `${line(held.slice(start, i))}${end}`;
            start = i = i + end.length;
          } else i++;
        }
        held = held.slice(start);
        scanFrom = Math.min(i - start, held.length);
        if (out) controller.enqueue(enc.encode(out));
        if (held.length > max) {
          stopped = true;
          held = "";
          try {
            opts.onTooLarge?.();
          } catch {
            // Observation must never affect the stream.
          }
          controller.enqueue(enc.encode(`event: error\ndata: ${JSON.stringify(googleError(502, SSE_EVENT_TOO_LARGE_MESSAGE))}\n\n`));
          controller.terminate();
        }
      },
      flush(controller) {
        if (stopped) return;
        const rest = held + decoder.decode();
        held = "";
        if (!rest) return;
        // A CR that ended the stream is a line end.
        controller.enqueue(enc.encode(rest.endsWith("\r") ? `${line(rest.slice(0, -1))}\r` : line(rest)));
      },
    }),
  );
}

/** Largest upstream error body the gateway reads. */
export const MAX_UPSTREAM_ERROR_BYTES = 1024 * 1024;

/** Largest non-streamed answer that is unwrapped. */
export const MAX_JSON_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * True for an upstream refusal that says the account is suspended: an `ErrorInfo` with reason `TOS_VIOLATION` on a 403 or 412, a 403 whose
 * body names `TOS_VIOLATION`, or a 412 `FAILED_PRECONDITION` whose message is the exact "suspended Antigravity access" form. Any other 412
 * (for example "This model is disabled for your project tier") is an ordinary refusal and does not block the member.
 */
export function isGeminiSuspension(status: number, bytes: Uint8Array): boolean {
  if (status !== 403 && status !== 412) return false;
  if (errorInfos(bytes).some((d) => d.reason === "TOS_VIOLATION")) return true;
  // A 403 blocks a member only on the ErrorInfo reason, never on body text that holds the word: a client can echo text into an error.
  if (status === 403) return false;
  const text = new TextDecoder().decode(bytes.subarray(0, 64 * 1024));
  return /FAILED_PRECONDITION/.test(text) && /suspended Antigravity access/i.test(text);
}

export const GEMINI_SUSPENDED_MESSAGE =
  "AIS gateway: Google has suspended this Antigravity login (terms of service). The gateway does not retry it. Check the Google account, then log in again";

export function googleError(status: number, message: string, reason?: string): { error: Json } {
  const grpc = status === 400 ? "INVALID_ARGUMENT" : status === 401 ? "UNAUTHENTICATED" : status === 403 ? "PERMISSION_DENIED" : status === 404 ? "NOT_FOUND" : status === 412 ? "FAILED_PRECONDITION" : status === 429 ? "RESOURCE_EXHAUSTED" : status === 503 ? "UNAVAILABLE" : "UNKNOWN";
  return { error: { code: status, message, status: grpc, ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } : {}) } };
}

/**
 * An honest client error from an upstream error body. A Google error body (`{ error: { code, message, status, details } }`) is kept
 * as it is, so a client still reads RetryInfo and ErrorInfo. A suspension gets a plain message. A body that is not a Google error
 * (an HTML page from an edge, an empty body) becomes a Google error with the upstream status and a fixed sentence.
 */
export function mapGeminiError(status: number, bytes: Uint8Array): { body: string; suspended: boolean } {
  if (isGeminiSuspension(status, bytes)) return { body: JSON.stringify(googleError(status, GEMINI_SUSPENDED_MESSAGE, "TOS_VIOLATION")), suspended: true };
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (isObj(parsed) && isObj(parsed.error)) return { body: JSON.stringify(parsed), suspended: false };
    if (isObj(parsed) && isObj(parsed.response)) return { body: JSON.stringify(parsed.response), suspended: false };
  } catch {
    // not JSON: fall through to the fixed sentence
  }
  return { body: JSON.stringify(googleError(status, `AIS gateway: the Gemini upstream answered ${status} without a readable error`)), suspended: false };
}

/** One entry of `fetchAvailableModels` in the public list shape. */
function listEntry(id: string, info: Json): Json {
  const name = typeof info.displayName === "string" && info.displayName ? info.displayName : id;
  return {
    name: `models/${id}`,
    version: "ais-antigravity",
    displayName: name,
    description: `${name} through the Antigravity route`,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
  };
}

/**
 * `fetchAvailableModels` (`{ models: { <key>: { displayName, modelName, quotaInfo } } }`) as the public list
 * (`{ models: [{ name: "models/<id>", displayName, supportedGenerationMethods }] }`). Undefined when the body is not a model map.
 * Quota figures are left out: this list names models only.
 */
export function mapAvailableModels(body: unknown): { models: Json[] } | undefined {
  if (!isObj(body) || !isObj(body.models)) return undefined;
  const out: Json[] = [];
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(body.models)) {
    if (!isObj(value)) continue;
    const id = typeof value.modelName === "string" && value.modelName ? value.modelName : key;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(listEntry(id, value));
  }
  return { models: out };
}

/** The upstream request that lists a member's models. */
export function availableModelsRequest(project: string): { body: string } {
  return { body: JSON.stringify({ project }) };
}

/** A Google duration such as `3600s`, `1.5s` or `1h2m3s` in seconds, or undefined. */
export function parseGoogleDuration(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const parts = [...v.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join("") !== v) return undefined;
  let secs = 0;
  for (const p of parts) secs += Number(p[1]) * (p[2] === "h" ? 3600 : p[2] === "m" ? 60 : p[2] === "ms" ? 0.001 : 1);
  return Number.isFinite(secs) ? secs : undefined;
}

/** The `ErrorInfo` entries of a Google error body (`error.details[]`), without any message text. */
function errorInfos(bytes: Uint8Array): Json[] {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
    const details = isObj(parsed) && isObj(parsed.error) && Array.isArray(parsed.error.details) ? parsed.error.details : [];
    return details.filter((d): d is Json => isObj(d) && typeof d.reason === "string");
  } catch {
    return [];
  }
}

/** True for the long quota refusal (ErrorInfo reason `QUOTA_EXHAUSTED`). A short `RetryInfo` rate limit is not one. */
export function geminiQuotaExhausted(bytes: Uint8Array): boolean {
  return errorInfos(bytes).some((d) => d.reason === "QUOTA_EXHAUSTED");
}

/** The reset of a long quota refusal as epoch seconds (`metadata.quotaResetDelay` counted from `nowMs`), or undefined. */
export function geminiQuotaResetAt(bytes: Uint8Array, nowMs: number): number | undefined {
  for (const d of errorInfos(bytes)) {
    if (d.reason !== "QUOTA_EXHAUSTED" || !isObj(d.metadata)) continue;
    const secs = parseGoogleDuration(d.metadata.quotaResetDelay);
    if (secs !== undefined && secs > 0) return Math.floor(nowMs / 1000 + secs);
  }
  return undefined;
}

/** The `RetryInfo.retryDelay` of a Google error body in seconds (any detail that carries a `retryDelay`), or undefined. */
export function geminiRetryDelaySecs(bytes: Uint8Array): number | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
    const details = isObj(parsed) && isObj(parsed.error) && Array.isArray(parsed.error.details) ? parsed.error.details : [];
    for (const d of details) {
      if (!isObj(d)) continue;
      const secs = parseGoogleDuration(d.retryDelay);
      if (secs !== undefined && secs >= 0) return secs;
    }
  } catch {
    // not a Google error body
  }
  return undefined;
}

/**
 * What an upstream refusal means for the member and the model:
 * - `suspended`: 403 TOS_VIOLATION or 412 (hard stop, the member is blocked).
 * - `quota`: 429 with ErrorInfo `QUOTA_EXHAUSTED` (long hold until `resetAtSec`).
 * - `rate`: any other 429 (`RESOURCE_EXHAUSTED`, with or without `RetryInfo`): a short hold of `retryAfterSec`.
 * - `capacity`: 503 `MODEL_CAPACITY_EXHAUSTED`: the model has no room. It is no fault of the member.
 * - `other`: anything else.
 */
export type GeminiLimit =
  | { kind: "suspended" | "other" }
  | { kind: "quota"; resetAtSec?: number; retryAfterSec?: number }
  | { kind: "rate"; retryAfterSec?: number }
  | { kind: "capacity"; retryAfterSec?: number };

export function classifyGeminiError(status: number, bytes: Uint8Array, nowMs: number): GeminiLimit {
  if (isGeminiSuspension(status, bytes)) return { kind: "suspended" };
  const retry = geminiRetryDelaySecs(bytes);
  if (status === 429) {
    if (geminiQuotaExhausted(bytes)) {
      const resetAtSec = geminiQuotaResetAt(bytes, nowMs);
      return { kind: "quota", ...(resetAtSec !== undefined ? { resetAtSec } : {}), ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
    }
    return { kind: "rate", ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
  }
  if (status === 503 && errorInfos(bytes).some((d) => d.reason === "MODEL_CAPACITY_EXHAUSTED")) {
    return { kind: "capacity", ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
  }
  return { kind: "other" };
}

/** One credit balance of the SSE `remainingCredits` list. */
export interface GeminiCreditBalance {
  creditType: string;
  amount: number;
}

/** `remainingCredits: [{ creditType, creditAmount }]` of one answer or stream event (before the envelope is removed). Undefined when absent or malformed. */
export function parseRemainingCredits(v: unknown): GeminiCreditBalance[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: GeminiCreditBalance[] = [];
  for (const e of v) {
    if (!isObj(e) || typeof e.creditType !== "string" || e.creditType === "") continue;
    const raw = e.creditAmount;
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
    if (Number.isFinite(n) && n >= 0) out.push({ creditType: e.creditType, amount: n });
  }
  return out.length > 0 ? out : undefined;
}

/** The credit balances an upstream JSON answer or stream event carries at its top level. */
export function creditsOfEnvelope(text: string): GeminiCreditBalance[] | undefined {
  if (!text.includes("remainingCredits")) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObj(parsed) ? parseRemainingCredits(parsed.remainingCredits) : undefined;
  } catch {
    return undefined;
  }
}

/** Bucket scope of the quota summary: which models a window limits. */
export type GeminiScope = "Gemini" | "Third-party" | "Argon";

export interface GeminiQuotaBucket {
  id: string;
  /** `5h`, `weekly` or the raw window text. */
  window: string;
  scope?: GeminiScope;
  /** Share still free, 0 to 1. */
  remaining: number;
  resetsAt?: string;
}

export function geminiScopeOfBucket(id: string): GeminiScope | undefined {
  if (/argon/i.test(id)) return "Argon";
  if (/^3p/i.test(id)) return "Third-party";
  if (/^gemini/i.test(id)) return "Gemini";
  return undefined;
}

/**
 * The family of a model id, for the scope of a window: Claude and GPT-OSS models are "Third-party", an id with `argon` is
 * Argon (which a Gemini window also limits), the rest is Gemini.
 */
export function geminiFamilyOf(model: string): "Gemini" | "Third-party" | "Argon" {
  const m = model.toLowerCase();
  if (/claude|gpt|oss|llama|mistral/.test(m)) return "Third-party";
  if (m.includes("argon")) return "Argon";
  return "Gemini";
}

/** True when a window scope (`Gemini`, `Third-party`, `Argon`) limits requests for `model`. */
export function geminiScopeApplies(scope: string, model: string | undefined): boolean {
  if (model === undefined) return false;
  const family = geminiFamilyOf(model);
  if (scope === "Third-party") return family === "Third-party";
  if (scope === "Argon") return family === "Argon";
  if (scope === "Gemini") return family === "Gemini" || family === "Argon";
  return false;
}

export const GEMINI_SCOPES: readonly string[] = ["Gemini", "Third-party", "Argon"];

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/** `5h` or `weekly` from a window name (`5h`, `WINDOW_5H`, `FIVE_HOURS`, `weekly`, `WEEK`, `7d`) or a bucket id; else the raw text. */
function windowName(raw: unknown, id: string): string {
  const text = typeof raw === "string" && raw !== "" ? raw : "";
  for (const t of [text, id]) {
    if (/week|(^|[^a-z0-9])7d|168/i.test(t)) return "weekly";
    if (/(^|[^a-z0-9])5h|five|5[ _-]?hour|18000/i.test(t)) return "5h";
  }
  return text;
}

/** An instant as ISO text from an ISO string, epoch seconds or milliseconds, or a protobuf `{seconds, nanos}`; else undefined. */
function instantOf(v: unknown): string | undefined {
  let ms = Number.NaN;
  if (typeof v === "string") ms = /^\d+$/.test(v) ? Number(v) * (v.length > 11 ? 1 : 1000) : Date.parse(v);
  else if (typeof v === "number") ms = v < 1e11 ? v * 1000 : v;
  else if (isObj(v) && (typeof v.seconds === "string" || typeof v.seconds === "number")) ms = Number(v.seconds) * 1000 + (typeof v.nanos === "number" ? Math.floor(v.nanos / 1e6) : 0);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

const numberOf = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN);

/** The share still free of one bucket. A missing figure is left out, except next to a reset time: proto3 JSON omits a zero, and only a used bucket has a reset. */
function bucketRemaining(b: Json, hasReset: boolean): number {
  const left = numberOf(b.remainingFraction ?? b.remaining_fraction);
  if (Number.isFinite(left)) return left;
  const used = numberOf(b.usedFraction ?? b.used_fraction);
  if (Number.isFinite(used)) return 1 - used;
  return hasReset && !("remainingFraction" in b) && !("remaining_fraction" in b) ? 0 : Number.NaN;
}

/**
 * The buckets of `retrieveUserQuotaSummary` (`groups[].buckets[]`: bucketId, window, resetTime, remainingFraction, disabled).
 * The reader is tolerant: it finds the bucket lists wherever they sit (a wrapper object, groups, camel or snake case), reads the
 * window from its name or the bucket id, and reads a reset as text, epoch or `{seconds}`. A bucket with no number or a disabled
 * bucket is left out: an unknown share is never read as zero. Undefined when the body holds no bucket list at all.
 */
export function parseQuotaSummary(body: unknown): GeminiQuotaBucket[] | undefined {
  const out: GeminiQuotaBucket[] = [];
  let seen = false;
  const addBucket = (b: unknown): void => {
    const id = isObj(b) ? (typeof b.bucketId === "string" ? b.bucketId : typeof b.bucket_id === "string" ? b.bucket_id : typeof b.id === "string" ? b.id : "") : "";
    if (!isObj(b) || id === "" || b.disabled === true) return;
    const resetsAt = instantOf(b.resetTime ?? b.reset_time);
    const frac = bucketRemaining(b, resetsAt !== undefined);
    if (!Number.isFinite(frac)) return;
    const scope = geminiScopeOfBucket(id);
    out.push({ id, window: windowName(b.window, id), ...(scope ? { scope } : {}), remaining: clamp01(frac), ...(resetsAt ? { resetsAt } : {}) });
  };
  const walk = (node: unknown, depth: number): void => {
    if (depth > 6) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, depth + 1);
      return;
    }
    if (!isObj(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "buckets" && Array.isArray(value)) {
        seen = true;
        for (const b of value) addBucket(b);
      } else walk(value, depth + 1);
    }
  };
  walk(body, 0);
  return seen ? out : undefined;
}

/**
 * The key paths of a JSON body (`groups[].buckets[].bucketId`), never a value: the log line that says what shape Google sent when the
 * quota summary could not be read. Sorted, at most 80 paths, depth 6.
 */
export function jsonShape(body: unknown): string[] {
  const paths = new Set<string>();
  const walk = (node: unknown, path: string, depth: number): void => {
    if (paths.size >= 80) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, `${path}[]`, depth);
      if (node.length === 0) paths.add(`${path}[]`);
      return;
    }
    if (isObj(node) && depth < 6) {
      const keys = Object.keys(node);
      if (keys.length === 0) paths.add(`${path}{}`);
      for (const k of keys) walk(node[k], path === "" ? k : `${path}.${k}`, depth + 1);
      return;
    }
    paths.add(`${path === "" ? "(root)" : path}:${node === null ? "null" : Array.isArray(node) ? "array" : typeof node}`);
  };
  walk(body, "", 0);
  return [...paths].sort().map((p) => p.replace(/[^\w.\[\]{}:()-]/g, "?").slice(0, 80));
}

/** The per-model `quotaInfo` (`remainingFraction`, `resetTime`) of `fetchAvailableModels`: the fallback when the summary is not served. */
export function parseModelQuota(body: unknown): Array<{ model: string; remaining: number; resetsAt?: string }> | undefined {
  if (!isObj(body) || !isObj(body.models)) return undefined;
  const out: Array<{ model: string; remaining: number; resetsAt?: string }> = [];
  for (const [key, value] of Object.entries(body.models)) {
    if (!isObj(value) || !isObj(value.quotaInfo)) continue;
    const q = value.quotaInfo;
    const frac = typeof q.remainingFraction === "number" ? q.remainingFraction : Number.NaN;
    if (!Number.isFinite(frac)) continue;
    const model = typeof value.modelName === "string" && value.modelName ? value.modelName : key;
    out.push({ model, remaining: clamp01(frac), ...(typeof q.resetTime === "string" && Number.isFinite(Date.parse(q.resetTime)) ? { resetsAt: new Date(q.resetTime).toISOString() } : {}) });
  }
  return out;
}

/** The upstream request of the quota summary. */
export const GEMINI_QUOTA_METHOD = "retrieveUserQuotaSummary";
