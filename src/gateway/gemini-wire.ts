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

/** The model and the method of a client model call, or undefined when the path is not one the route serves. A `models/` prefix on the id is dropped. */
export function parseGeminiPath(rest: string): { model: string; method: GeminiMethod } | undefined {
  const m = MODEL_CALL.exec(rest.endsWith("/") ? rest.slice(0, -1) : rest);
  if (!m) return undefined;
  const id = decode(m[1] as string);
  if (id === undefined || id === "" || /[\s/\\]/.test(id)) return undefined;
  return { model: id.replace(/^models\//, ""), method: m[2] as GeminiMethod };
}

export const geminiModelFromPath = (rest: string): string | undefined => parseGeminiPath(rest)?.model;

/** The model-list paths a client may call: the collection and one model, in any of the public version prefixes. */
export function parseGeminiListPath(rest: string): { id: string } | undefined {
  const m = /^\/(?:v1(?:beta|alpha)?\/)?models(?:\/([^/:]+))?\/?$/.exec(rest);
  if (!m) return undefined;
  if (m[1] === undefined) return { id: "" };
  const id = decode(m[1]);
  return id === undefined || id === "" ? undefined : { id: id.replace(/^models\//, "") };
}

const isWs = (b: number | undefined): boolean => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;

/** True when the bytes look like one JSON object (first and last non-space bytes are braces). The upstream checks the rest. */
export function looksLikeJsonObject(bytes: Uint8Array): boolean {
  let a = 0;
  let z = bytes.length - 1;
  while (a <= z && isWs(bytes[a])) a++;
  while (z >= a && isWs(bytes[z])) z--;
  return a < z && bytes[a] === 0x7b && bytes[z] === 0x7d;
}

const enc = new TextEncoder();

/**
 * The v1internal envelope around the client's body, built by byte concatenation: the body is not parsed or copied twice, so a
 * large request stays as large as it came. Returns undefined when the body is not a JSON object.
 */
export function wrapGenerate(model: string, project: string, body: Uint8Array, requestId: string = newRequestId()): Uint8Array | undefined {
  if (!looksLikeJsonObject(body)) return undefined;
  const head = JSON.stringify({ project, requestId, model, userAgent: "antigravity", requestType: "agent" });
  const prefix = enc.encode(`${head.slice(0, -1)},"request":`);
  const out = new Uint8Array(prefix.length + body.length + 1);
  out.set(prefix, 0);
  out.set(body, prefix.length);
  out[out.length - 1] = 0x7d;
  return out;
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

/** The JSON text of an answer or of one stream event with the `response` envelope removed. Text without an envelope is returned as it is. */
export function unwrapJsonText(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  return isObj(parsed) && isObj(parsed.response) ? JSON.stringify(parsed.response) : text;
}

/** Longest event (one `data:` line) the unwrap holds. A longer one ends the stream with an error, so memory stays bounded. */
export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/**
 * Unwraps each `data:` line of an SSE stream. Other lines (comments, blank lines) pass as they are. The stream keeps streaming:
 * each complete line leaves as soon as it is whole, and at most one unfinished line is held.
 */
export function unwrapSseStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let held = "";
  const line = (raw: string): string => {
    const cr = raw.endsWith("\r") ? "\r" : "";
    const content = cr ? raw.slice(0, -1) : raw;
    if (!content.startsWith("data:")) return raw;
    const value = content.slice(5);
    const lead = value.startsWith(" ") ? " " : "";
    return `data:${lead}${unwrapJsonText(value.slice(lead.length))}${cr}`;
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        held += decoder.decode(chunk, { stream: true });
        let nl = held.indexOf("\n");
        let out = "";
        while (nl >= 0) {
          out += `${line(held.slice(0, nl))}\n`;
          held = held.slice(nl + 1);
          nl = held.indexOf("\n");
        }
        if (held.length > MAX_SSE_EVENT_BYTES) {
          held = "";
          controller.error(new Error("stream event too large"));
          return;
        }
        if (out) controller.enqueue(enc.encode(out));
      },
      flush(controller) {
        const rest = held + decoder.decode();
        held = "";
        if (rest) controller.enqueue(enc.encode(line(rest)));
      },
    }),
  );
}

/** Largest non-streamed answer that is unwrapped. */
export const MAX_JSON_ANSWER_BYTES = 64 * 1024 * 1024;

/** True for an upstream refusal that says the account is suspended: 403 TOS_VIOLATION, or 412 FAILED_PRECONDITION that says so. */
export function isGeminiSuspension(status: number, bytes: Uint8Array): boolean {
  if (status !== 403 && status !== 412) return false;
  const text = new TextDecoder().decode(bytes.subarray(0, 64 * 1024));
  if (status === 403) return /TOS_VIOLATION/.test(text);
  return /FAILED_PRECONDITION/.test(text) && /suspend|violat|disabled/i.test(text);
}

export const GEMINI_SUSPENDED_MESSAGE =
  "AIS gateway: Google has suspended this Antigravity login (terms of service). The gateway does not retry it. Check the Google account, then log in again";

function googleError(status: number, message: string, reason?: string): { error: Json } {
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
