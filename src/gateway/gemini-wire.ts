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
  const head = JSON.stringify({ project, requestId, model, ...(creditTypes.length > 0 ? { enabledCreditTypes: [...creditTypes] } : {}) });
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
function listEntry(id: string, info: Json, fieldProved = false, now: number = Date.now()): Json {
  const name = typeof info.displayName === "string" && info.displayName ? info.displayName : id;
  return {
    name: `models/${id}`,
    version: "ais-antigravity",
    displayName: name,
    description: `${name} through the Antigravity route`,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
    ...quotaOf(info, fieldProved, now),
  };
}

/**
 * The model's own `quotaInfo` as `aisQuota: { remainingFraction?, resetTime? }` (the figure follows `inferRemaining`: stated, or a proved zero).
 * Nothing when the model has none. The console reads it for the per-model quota rows.
 */
function quotaOf(info: Json, fieldProved: boolean, now: number): { aisQuota?: { remainingFraction?: number; resetTime?: string } } {
  if (!isObj(info.quotaInfo)) return {};
  const resetTime = instantOf(info.quotaInfo.resetTime ?? info.quotaInfo.reset_time);
  // The same zero rule as the summary: proto3 JSON leaves out a zero, so a reset with no figure is 0 only when another model states its figure.
  const remaining = inferRemaining(info.quotaInfo, resetTime, fieldProved, now);
  if (!Number.isFinite(remaining) && resetTime === undefined) return {};
  return { aisQuota: { ...(Number.isFinite(remaining) ? { remainingFraction: clamp01(remaining) } : {}), ...(resetTime ? { resetTime } : {}) } };
}

/** A model id as a catalogue names it: a plain token, never a sentence or a path. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * `fetchAvailableModels` (`{ models: { <key>: { displayName, modelName, quotaInfo } } }`) as the public list
 * (`{ models: [{ name: "models/<id>", displayName, supportedGenerationMethods }] }`). Undefined when the body names no model.
 * A model's `quotaInfo` rides on its entry as `aisQuota` (remainingFraction, resetTime) for the console; no other quota key is kept.
 *
 * Every model key of the answer is read, not only `models` (row 24.447, 30 Nov 2026: the catalogue differs by client version): the
 * `models` map, any other top-level map of model objects (an entry with a `displayName` or `modelName`), the `agentModelSorts` groups
 * (`groups[].modelIds[]`) and `defaultAgentModelId`. The lists of other uses (tab, command, image, web search and commit message
 * models) are NOT read: they are no chat models. A model id appears once; the first entry wins.
 */
export function mapAvailableModels(body: unknown): { models: Json[] } | undefined {
  if (!isObj(body)) return undefined;
  const out: Json[] = [];
  const seen = new Set<string>();
  const now = Date.now();
  // The field name is proved when any model of the answer states its figure (see `inferRemaining`).
  const fieldProved = Object.values(body).some((m) => isObj(m) && Object.values(m).some((e) => isObj(e) && isObj(e.quotaInfo) && Number.isFinite(statedRemaining(e.quotaInfo))));
  const add = (id: string, info: Json): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(listEntry(id, info, fieldProved, now));
  };
  const readMap = (map: Json): void => {
    for (const [key, value] of Object.entries(map)) {
      if (!isObj(value)) continue;
      add(typeof value.modelName === "string" && value.modelName ? value.modelName : key, value);
    }
  };
  const isModelMap = (v: unknown): v is Json => isObj(v) && Object.values(v).some((e) => isObj(e) && (typeof e.displayName === "string" || typeof e.modelName === "string"));
  if (isObj(body.models)) readMap(body.models);
  for (const [key, value] of Object.entries(body)) if (key !== "models" && isModelMap(value)) readMap(value);
  const named = (id: unknown): void => {
    if (typeof id === "string" && MODEL_ID.test(id)) add(id, {});
  };
  if (Array.isArray(body.agentModelSorts)) {
    for (const sort of body.agentModelSorts) {
      if (!isObj(sort) || !Array.isArray(sort.groups)) continue;
      for (const group of sort.groups) if (isObj(group) && Array.isArray(group.modelIds)) for (const id of group.modelIds) named(id);
    }
  }
  named(body.defaultAgentModelId);
  return isObj(body.models) || out.length > 0 ? { models: out } : undefined;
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

/** What Google said in a refused call: the status word, the `ErrorInfo` reason and a short, cleaned message. Never a token. */
export interface GoogleErrorDetail {
  status?: string;
  reason?: string;
  message?: string;
  /** True when Google asks the account owner to verify the account (`ErrorInfo.reason` `VALIDATION_REQUIRED`). */
  validationRequired?: true;
  /** The verification link of that answer. Only `accounts.google.com` and `support.google.com` pass. It can carry account ids: show it in a note, never log it. */
  validationUrl?: string;
}

const MAX_VALIDATION_URL_CHARS = 2048;

/** The only hosts a verification link may name. A wider rule (every `*.google.com`) would pass open redirectors such as `www.google.com/url` and user-content hosts. */
const VERIFICATION_HOSTS: ReadonlySet<string> = new Set(["accounts.google.com", "support.google.com"]);

/** A query or fragment key that names a secret (`access_token`, `id_token`, `refresh_token`, `token`, `key`, `password`, `code`, `secret`, or any `*_token`, `*_key`, `*_secret`). Case and `-` do not matter, and `accessToken` counts as `access_token`. */
const SECRET_PARAM_KEY = /^(?:token|key|password|passwd|code|secret)$|_(?:token|key|secret|password)$/;
const isSecretParam = (name: string): boolean => SECRET_PARAM_KEY.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase());

/** Removes every query key (and every `key=value` fragment part) that names a secret, so a kept link never stores or shows one. */
function dropSecretParams(url: URL): void {
  for (const name of [...new Set([...url.searchParams.keys()])]) if (isSecretParam(name)) url.searchParams.delete(name);
  if (url.search === "?") url.search = "";
  if (url.hash.includes("=")) {
    const kept = url.hash.slice(1).split("&").filter((part) => !isSecretParam(decodeURIComponent(part.split("=")[0] ?? "").trim()));
    url.hash = kept.join("&");
  }
}

/**
 * The link as an absolute URL when it is a plain `https` link on `accounts.google.com` or `support.google.com`, else undefined. No
 * credentials in the link, no port, no control characters or spaces. Any other host is never shown, because the text comes from an
 * upstream answer.
 */
export function googleVerificationUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== "string") return undefined;
  const text = candidate.replace(/\\\//g, "/").trim();
  if (text.length === 0 || text.length > MAX_VALIDATION_URL_CHARS || /[\s\u0000-\u001f\u007f"'<>\\]/.test(text)) return undefined;
  try {
    const url = new URL(text);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return undefined;
    if (!VERIFICATION_HOSTS.has(host)) return undefined;
    dropSecretParams(url);
    return url.href;
  } catch {
    return undefined;
  }
}

/** The host of a verification link (never the path or query, which can carry account ids). */
export function validationUrlHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Metadata keys that can hold the link (`validation_url` as the open-source Antigravity clients read it; the others are variants). Case and `_` or `-` do not matter, so `appealUrl` and `appeal_url` both match. */
const VALIDATION_URL_KEY = /^(?:validation|verify|verification|appeal)[_-]?url$/i;

/** The one rule for a `VALIDATION_REQUIRED` answer: an `ErrorInfo` detail with this reason. Text in the message is never read. */
const isValidationInfo = (d: unknown): boolean => isObj(d) && d.reason === "VALIDATION_REQUIRED";

/**
 * The verification link of a `VALIDATION_REQUIRED` answer. In order: a metadata key of an `error.details[]` entry
 * (`validation_url`, as cortexkit antigravity-auth and OmniRoute read it), the `links[].url` of a Help detail, then the first Google
 * link inside the message text. Undefined when none passes `googleVerificationUrl`.
 */
function findValidationUrl(err: Json): string | undefined {
  const details = (Array.isArray(err.details) ? err.details : []).filter(isObj);
  for (const d of details) {
    const meta = isObj(d.metadata) ? d.metadata : undefined;
    for (const [key, value] of Object.entries(meta ?? {})) {
      const url = VALIDATION_URL_KEY.test(key) ? googleVerificationUrl(value) : undefined;
      if (url) return url;
    }
  }
  for (const d of details) {
    for (const link of Array.isArray(d.links) ? d.links : []) {
      const url = isObj(link) ? googleVerificationUrl(link.url) : undefined;
      if (url) return url;
    }
  }
  const text = typeof err.message === "string" ? err.message : "";
  for (const match of text.matchAll(/https:\/\/[^\s"'<>)\]]{1,2048}/gi)) {
    const url = googleVerificationUrl(match[0].replace(/[.,;:!?]+$/, ""));
    if (url) return url;
  }
  return undefined;
}

/**
 * A message with every token-shaped, address-shaped or project-shaped part removed, on one line, at most 200 characters. A Cloud Code
 * project id has 6 to 30 characters and a project number has 12 digits, so a length rule alone is not enough: the login's own
 * `projectId` is replaced wherever it appears, and so are the usual project forms (`projects/<x>`, `project=<x>`, the word after
 * `project `) and every run of 6 or more digits.
 */
export function cleanGoogleMessage(text: string, projectId?: string): string {
  return scrubGoogleText(text, projectId).slice(0, 200);
}

/**
 * `cleanGoogleMessage` without the length cut: tokens, addresses, project references and long ids removed, on one line. A link in a
 * message can carry an account id or a project id: it never stays (a verification link has its own field).
 */
function scrubGoogleText(text: string, projectId?: string): string {
  let out = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/https?:\/\/[^\s"'<>)\]]+/gi, "<link>");
  const own = projectId?.trim();
  if (own) out = out.split(new RegExp(own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join("<project>");
  return out
    .replace(/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, "<token>")
    .replace(/\bya29\.[\w.-]+/g, "<token>")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\bprojects\/[\w.-]+/gi, "projects/<project>")
    .replace(/\bproject=[^\s&"',;)]+/gi, "project=<project>")
    .replace(/\b(project_?id)(\s*[:=]\s*|\s+(?=[\w.-]*[\d-]))(["'`]?)[\w.-]+\3/gi, "$1$2$3<project>$3")
    .replace(/\bprojects:\s*(["'`]?)[\w.-]+\1/gi, "projects: $1<project>$1")
    .replace(/(["'`]project["'`]\s*:\s*)(["'`])[^"'`]*\2/gi, "$1$2<project>$2")
    .replace(/\bproject((?:\s+|\s*[:#'"`]\s*)['"`]?)(?=[\w-]*[\d-])[\w-]{3,}/gi, "project$1<project>")
    .replace(/[A-Za-z0-9_-]{32,}/g, "<id>")
    .replace(/\d{6,}/g, "<number>")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The `error.status`, the first `ErrorInfo.reason` and the first 200 characters of `error.message` of a Google error body. Returns
 * undefined when the body is not a Google error with at least one of the three. Status and reason must be plain upper-case words.
 * `projectId` (the login's own) is removed from the message.
 */
export function googleErrorDetail(text: string, projectId?: string): GoogleErrorDetail | undefined {
  try {
    const parsed: unknown = JSON.parse(text.slice(0, 64 * 1024));
    const err = isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
    if (!err) return undefined;
    const word = (v: unknown): string | undefined => (typeof v === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(v) ? v : undefined);
    const status = word(err.status);
    const info = (Array.isArray(err.details) ? err.details : []).find((d): d is Json => isObj(d) && typeof d.reason === "string" && word(d.reason) !== undefined);
    const reason = info ? word(info.reason) : undefined;
    const message = typeof err.message === "string" ? cleanGoogleMessage(err.message, projectId) : "";
    if (!status && !reason && !message) return undefined;
    const validationRequired = (Array.isArray(err.details) ? err.details : []).some(isValidationInfo);
    const validationUrl = validationRequired ? findValidationUrl(err) : undefined;
    return { ...(status ? { status } : {}), ...(reason ? { reason } : {}), ...(message ? { message } : {}), ...(validationRequired ? { validationRequired: true as const } : {}), ...(validationUrl ? { validationUrl } : {}) };
  } catch {
    return undefined;
  }
}

/** True when a refused call says the token lacks a scope: only a new sign-in helps. */
export function missingScope(d: GoogleErrorDetail | undefined): boolean {
  return d !== undefined && (d.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient (?:authentication )?scopes?/i.test(d.message ?? ""));
}

/** True when a Google error body is `VALIDATION_REQUIRED`: the account owner has to verify the account. Not a quota or a ban answer. */
export function geminiValidationRequired(bytes: Uint8Array): boolean {
  return errorInfos(bytes).some(isValidationInfo);
}

/**
 * The owner's next step for a `VALIDATION_REQUIRED` answer. With a Google link it names the link; without one it names the apps that
 * can do the check. The link can carry account ids, so only a note for the owner may hold it, never a log line.
 */
export function validationRequiredText(url: string | undefined): string {
  const step = url ? `open ${url} while signed in as this account` : "open the Antigravity or Gemini app as this account once to verify it";
  return `Google wants the account verified: ${step}, then the 5h and weekly buckets show`;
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

/**
 * One bucket of the quota summary. `remaining` is left out when the bucket's share is unknown: such a bucket is for display only
 * ("unknown, resets at ...") and must never feed a utilisation, a selection or a hold.
 */
export interface GeminiQuotaBucket {
  id: string;
  /** `5h`, `weekly` or the raw window text. */
  window: string;
  scope?: GeminiScope;
  /** Share still free, 0 to 1. Absent when Google gave no figure that the reader can trust. */
  remaining?: number;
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

/** The words of a window name or bucket id: split at every non-alphanumeric and at a lower-to-upper camel case join, in lower case. */
function tokensOf(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== "");
}

/**
 * `5h`, `weekly` or `monthly` from a window name (`5h`, `WINDOW_5H`, `FIVE_HOURS`, `5 hours`, `weekly`, `WEEK`, `7d`) or a bucket id; else the raw
 * text. Whole tokens only: `gemini-1680` is not weekly (168 must be a token of its own) and `five` counts only as a word.
 */
function windowName(raw: unknown, id: string): string {
  const text = typeof raw === "string" && raw !== "" ? raw : "";
  for (const t of [text, id]) {
    const w = tokensOf(t);
    const has = (...names: string[]): boolean => w.some((x) => names.includes(x));
    const pair = (num: string, ...units: string[]): boolean => w.some((x, i) => x === num && units.includes(w[i + 1] ?? ""));
    if (has("week", "weeks", "weekly", "7d", "7days", "168h") || pair("7", "d", "day", "days") || pair("168", "h", "hour", "hours")) return "weekly";
    if (has("month", "months", "monthly", "30d", "30days") || pair("30", "d", "day", "days") || pair("1", "month", "months")) return "monthly";
    if (has("5h", "5hr", "5hrs", "5hour", "5hours", "five", "18000", "18000s") || pair("5", "h", "hr", "hrs", "hour", "hours")) return "5h";
  }
  return text;
}

/** An instant as ISO text from an ISO string, epoch seconds or milliseconds (below 1e11 is seconds), or a protobuf `{seconds, nanos}`; else undefined. */
function instantOf(v: unknown): string | undefined {
  const epoch = (n: number): number => (n < 1e11 ? n * 1000 : n);
  let ms = Number.NaN;
  if (typeof v === "string") ms = /^\d+$/.test(v) ? epoch(Number(v)) : Date.parse(v);
  else if (typeof v === "number") ms = epoch(v);
  else if (isObj(v) && (typeof v.seconds === "string" || typeof v.seconds === "number")) ms = Number(v.seconds) * 1000 + (typeof v.nanos === "number" ? Math.floor(v.nanos / 1e6) : 0);
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

const numberOf = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN);

/** A flag in any form Google or a proxy might write it: `true`, `"true"`, `1`, `"1"`. Absent, `false`, `0`, `""` and `null` are not set. */
function flagSet(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0) return false;
  if (typeof v === "string") return !["", "false", "0", "no"].includes(v.trim().toLowerCase());
  return true;
}

/** Keys of a bucket that this reader understands. Any other key that holds a number, an object or a flag may be a figure under another name. */
const KNOWN_BUCKET_KEYS = new Set(["bucketId", "bucket_id", "id", "window", "resetTime", "reset_time", "remainingFraction", "remaining_fraction", "usedFraction", "used_fraction", "disabled", "unlimited"]);

/** The share still free of one bucket as the bucket states it, or NaN when it states no figure. */
function statedRemaining(b: Json): number {
  const left = numberOf(b.remainingFraction ?? b.remaining_fraction);
  if (Number.isFinite(left)) return left;
  const used = numberOf(b.usedFraction ?? b.used_fraction);
  return Number.isFinite(used) ? 1 - used : Number.NaN;
}

/** True when the bucket holds a key this reader does not know and that could carry a figure (a number, a numeric string, an object, a flag). */
function mayHideFigure(b: Json): boolean {
  for (const [k, v] of Object.entries(b)) {
    if (KNOWN_BUCKET_KEYS.has(k)) continue;
    if (typeof v === "number" || typeof v === "boolean" || isObj(v) || Array.isArray(v)) return true;
    if (typeof v === "string" && Number.isFinite(numberOf(v))) return true;
  }
  return false;
}

/**
 * proto3 JSON leaves out a zero, so a used-up bucket may carry a reset time and no `remainingFraction`. That is read as 0 left only when
 * every part of the claim is proved: another bucket of the same answer states its figure under `remainingFraction`, `remaining_fraction`
 * or `usedFraction` (so the field name is known), this bucket has a reset time after `now`, it is not disabled or unlimited in any form,
 * and it holds no key that could be a figure under another name. Anything else is unknown (NaN), never zero.
 */
export function inferRemaining(b: Json, resetsAt: string | undefined, fieldProved: boolean, now: number): number {
  const stated = statedRemaining(b);
  if (Number.isFinite(stated)) return stated;
  const futureReset = resetsAt !== undefined && Date.parse(resetsAt) > now;
  const named = ["remainingFraction", "remaining_fraction", "usedFraction", "used_fraction"].some((k) => k in b);
  return fieldProved && futureReset && !named && !flagSet(b.disabled) && !flagSet(b.unlimited) && !mayHideFigure(b) ? 0 : Number.NaN;
}

/**
 * The buckets of `retrieveUserQuotaSummary` (`groups[].buckets[]`: bucketId, window, resetTime, remainingFraction, disabled).
 * The reader is tolerant: it finds the bucket lists wherever they sit (a wrapper object, groups, camel or snake case), reads the
 * window from its name or the bucket id, and reads a reset as text, epoch or `{seconds}`. A bucket id that appears twice is one bucket
 * (a known figure wins over an unknown one). A disabled bucket with a figure is left out, and so is a bucket with neither figure nor
 * reset. A bucket with a reset but no trusted figure is kept WITHOUT `remaining` (see `inferRemaining`): an unknown share is never
 * read as zero. Undefined when the body holds no bucket list at all.
 */
export function parseQuotaSummary(body: unknown, now: number = Date.now()): GeminiQuotaBucket[] | undefined {
  const lists: unknown[][] = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 6) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, depth + 1);
      return;
    }
    if (!isObj(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "buckets" && Array.isArray(value)) lists.push(value);
      else walk(value, depth + 1);
    }
  };
  walk(body, 0);
  if (lists.length === 0) return undefined;
  const objects = lists.flat().filter(isObj);
  const fieldProved = objects.some((b) => Number.isFinite(statedRemaining(b)));
  const byId = new Map<string, GeminiQuotaBucket>();
  for (const b of objects) {
    const id = typeof b.bucketId === "string" ? b.bucketId : typeof b.bucket_id === "string" ? b.bucket_id : typeof b.id === "string" ? b.id : "";
    if (id === "") continue;
    const resetsAt = instantOf(b.resetTime ?? b.reset_time);
    const frac = inferRemaining(b, resetsAt, fieldProved, now);
    const known = Number.isFinite(frac);
    if (flagSet(b.disabled) && Number.isFinite(statedRemaining(b))) continue;
    if (!known && resetsAt === undefined) continue;
    const scope = geminiScopeOfBucket(id);
    const bucket: GeminiQuotaBucket = { id, window: windowName(b.window, id), ...(scope ? { scope } : {}), ...(known ? { remaining: clamp01(frac) } : {}), ...(resetsAt ? { resetsAt } : {}) };
    const have = byId.get(id);
    if (have === undefined || (have.remaining === undefined && bucket.remaining !== undefined)) byId.set(id, bucket);
  }
  return [...byId.values()];
}

/** A map key that can be shown in a log line: a plain identifier. Anything else (an email, a path, an id) is shown as `<key>`. */
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;

/**
 * The key paths of a JSON body (`groups[].buckets[].bucketId`), never a value: the log line that says what shape Google sent when the
 * quota summary could not be read. A key that is not a plain identifier is shown as `<key>`, so a map keyed by an email or id never
 * leaks it. Sorted, at most 80 paths, depth 6.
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
      for (const k of keys) {
        const shown = SAFE_KEY.test(k) ? k : "<key>";
        walk(node[k], path === "" ? shown : `${path}.${shown}`, depth + 1);
      }
      return;
    }
    paths.add(`${path === "" ? "(root)" : path}:${node === null ? "null" : Array.isArray(node) ? "array" : typeof node}`);
  };
  walk(body, "", 0);
  return [...paths].sort().map((p) => p.replace(/[^\w.\[\]{}:()<>-]/g, "?").slice(0, 80));
}

/** One model's quota window from `fetchAvailableModels`. `remaining` is absent when the share is unknown (display only, never a figure). */
export interface GeminiModelQuota {
  model: string;
  /** The model's display name in the answer, when it differs from the id. */
  displayName?: string;
  remaining?: number;
  resetsAt?: string;
}

/**
 * The per-model `quotaInfo` (`remainingFraction`, `resetTime`) of `fetchAvailableModels`: the fallback when the summary is not served.
 * It follows the same zero rule as the summary (`inferRemaining`): a missing figure is 0 only when another model states its figure under
 * `remainingFraction` and this model has a future reset and no other key that could be a figure; else the share is unknown. A model
 * with neither figure nor reset is left out.
 */
export function parseModelQuota(body: unknown, now: number = Date.now()): GeminiModelQuota[] | undefined {
  if (!isObj(body) || !isObj(body.models)) return undefined;
  const entries = Object.entries(body.models).filter((e): e is [string, Json & { quotaInfo: Json }] => isObj(e[1]) && isObj(e[1].quotaInfo));
  const fieldProved = entries.some(([, v]) => Number.isFinite(statedRemaining(v.quotaInfo)));
  const out: GeminiModelQuota[] = [];
  for (const [key, value] of entries) {
    const q = value.quotaInfo;
    const resetsAt = instantOf(q.resetTime ?? q.reset_time);
    const frac = inferRemaining(q, resetsAt, fieldProved, now);
    const known = Number.isFinite(frac);
    if (!known && resetsAt === undefined) continue;
    const model = typeof value.modelName === "string" && value.modelName ? value.modelName : key;
    const displayName = typeof value.displayName === "string" && value.displayName.trim() !== "" && value.displayName !== model ? value.displayName.trim().slice(0, 80) : undefined;
    out.push({ model, ...(displayName ? { displayName } : {}), ...(known ? { remaining: clamp01(frac) } : {}), ...(resetsAt ? { resetsAt } : {}) });
  }
  return out;
}

/** The upstream request of the quota summary. */
export const GEMINI_QUOTA_METHOD = "retrieveUserQuotaSummary";

/** A key of an error detail that may be logged: a plain identifier, with a leading `@` allowed (`@type`). Any other key shows as `<key>`. */
const SAFE_DETAIL_KEY = /^@?[A-Za-z_][A-Za-z0-9_]{0,40}$/;

/** A link in text as its host only: the path, the query and the fragment (which may carry a token or an id) are dropped. */
const linksToHost = (text: string): string => text.replace(/\bhttps?:\/\/([^\s/?#"'<>)\]\\]+)[^\s"'<>)\]\\]*/gi, "$1");

/**
 * The full `error.details` array of a Google error body, cleaned for one log line: every link is cut to its host, tokens, addresses,
 * project references and long ids are removed (`scrubGoogleText`), a key that is not a plain identifier shows as `<key>`, a number of 6 or more digits
 * shows as `<number>`. At most depth 6, 30 keys for each object, 20 entries for each list, 300 characters for each text and 4 KiB in all.
 * Undefined when the body is not a Google error with a details list.
 */
export function redactedErrorDetails(text: string, projectId?: string): unknown[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(0, 64 * 1024));
  } catch {
    return undefined;
  }
  if (!isObj(parsed) || !isObj(parsed.error) || !Array.isArray(parsed.error.details)) return undefined;
  const clean = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return scrubGoogleText(linksToHost(v), projectId).slice(0, 300);
    if (typeof v === "number") return Math.abs(v) >= 100000 ? "<number>" : v;
    if (typeof v === "boolean" || v === null) return v;
    if (depth >= 6) return "<deep>";
    if (Array.isArray(v)) return v.slice(0, 20).map((n) => clean(n, depth + 1));
    if (isObj(v)) return Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, n]) => [SAFE_DETAIL_KEY.test(k) ? k : "<key>", clean(n, depth + 1)]));
    return "<value>";
  };
  const out: unknown[] = [];
  for (const d of parsed.error.details.slice(0, 20)) {
    out.push(clean(d, 1));
    if (JSON.stringify(out).length > 4096) {
      out.pop();
      break;
    }
  }
  return out;
}

/** A plain duration (`3.5s`) or an ISO instant: the only metadata values of a refusal that keep their digits in the log. */
const TIMING_VALUE = /^(?:\d{1,9}(?:\.\d{1,9})?(?:ms|s|m|h)|\d{4}-\d{2}-\d{2}T[\d:.]{5,16}(?:Z|[+-]\d{2}:\d{2}))$/;
/** A metadata key that names an account, a project or a credential: never logged. */
const PRIVATE_METADATA_KEY = /project|consumer|container|account|email|user|token|key|passw|secret|credential|principal|resource/i;
/** A violation subject that names an account or a project: cut to its kind. */
const PRIVATE_SUBJECT = /^(project|projects|user|users|account|organization|organizations|folder|folders|serviceaccount)[:/]/i;

/** What Google said in a refused model call, cleaned for the request log. Never a project id, a token or a link. */
export interface GeminiRefusalLog {
  status?: string;
  reason?: string;
  domain?: string;
  /** `ErrorInfo.metadata` entries whose key is not private, each value cleaned (timings such as `quotaResetDelay` keep their digits). */
  metadata?: Record<string, string>;
  retryDelaySecs?: number;
  violations?: Array<{ subject?: string; description?: string; quotaMetric?: string; quotaId?: string }>;
}

const cleanLogText = (v: unknown, projectId: string | undefined, max: number): string | undefined => (typeof v === "string" && v !== "" ? scrubGoogleText(linksToHost(v), projectId).slice(0, max) : undefined);

/**
 * The refusal of a Google error body for the log: `error.status`, the first `ErrorInfo` (reason, domain, metadata without private keys),
 * `RetryInfo.retryDelay` and the `QuotaFailure` violations (the subject is cut to its kind when it names a project or an account).
 * `projectId` (the login's own) is removed from every text. Undefined when the body is not a Google error with any of these.
 */
export function geminiRefusalLog(bytes: Uint8Array, projectId?: string): GeminiRefusalLog | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  } catch {
    return undefined;
  }
  if (!isObj(parsed) || !isObj(parsed.error)) return undefined;
  const out: GeminiRefusalLog = {};
  const status = parsed.error.status;
  if (typeof status === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(status)) out.status = status;
  const details = Array.isArray(parsed.error.details) ? parsed.error.details.filter(isObj).slice(0, 20) : [];
  for (const d of details) {
    if (typeof d.reason === "string" && out.reason === undefined && /^[A-Z][A-Z0-9_]{1,63}$/.test(d.reason)) {
      out.reason = d.reason;
      const domain = cleanLogText(d.domain, projectId, 80);
      if (domain) out.domain = domain;
      if (isObj(d.metadata)) {
        const meta: Record<string, string> = {};
        for (const [k, v] of Object.entries(d.metadata).slice(0, 20)) {
          if (!SAFE_DETAIL_KEY.test(k) || PRIVATE_METADATA_KEY.test(k) || typeof v !== "string") continue;
          const text = TIMING_VALUE.test(v) ? v : cleanLogText(v, projectId, 120);
          if (text) meta[k] = text;
        }
        if (Object.keys(meta).length > 0) out.metadata = meta;
      }
    }
    const retry = parseGoogleDuration(d.retryDelay);
    if (retry !== undefined && retry >= 0 && out.retryDelaySecs === undefined) out.retryDelaySecs = retry;
    if (Array.isArray(d.violations)) {
      const list = out.violations ?? [];
      for (const v of d.violations.filter(isObj).slice(0, 10)) {
        const subjectRaw = typeof v.subject === "string" ? v.subject : undefined;
        const subject = subjectRaw === undefined ? undefined : PRIVATE_SUBJECT.test(subjectRaw) ? `${subjectRaw.split(/[:/]/)[0]!.toLowerCase()}:<redacted>` : cleanLogText(subjectRaw, projectId, 80);
        const description = cleanLogText(v.description, projectId, 200);
        const quotaMetric = cleanLogText(v.quotaMetric, projectId, 120);
        const quotaId = cleanLogText(v.quotaId, projectId, 120);
        if (subject || description || quotaMetric || quotaId) list.push({ ...(subject ? { subject } : {}), ...(description ? { description } : {}), ...(quotaMetric ? { quotaMetric } : {}), ...(quotaId ? { quotaId } : {}) });
      }
      if (list.length > 0) out.violations = list.slice(0, 10);
    }
  }
  return out.status || out.reason || out.retryDelaySecs !== undefined || out.violations ? out : undefined;
}

/**
 * The wait before the ONE retry of a capacity refusal: a 429 or 503 whose `ErrorInfo.reason` is `MODEL_CAPACITY_EXHAUSTED` (the model
 * has no room; it is not the member's quota) and whose `RetryInfo.retryDelay` is under 10 seconds. Undefined for any other answer,
 * also for a capacity answer with no delay or a long one.
 */
export function geminiCapacityRetrySecs(status: number, bytes: Uint8Array): number | undefined {
  if (status !== 429 && status !== 503) return undefined;
  if (!errorInfos(bytes).some((d) => d.reason === "MODEL_CAPACITY_EXHAUSTED")) return undefined;
  const secs = geminiRetryDelaySecs(bytes);
  return secs !== undefined && secs < 10 ? secs : undefined;
}

/** One model's quota as the console shows it (`fetchAvailableModels` `quotaInfo`). */
export interface GeminiModelQuotaRow {
  model: string;
  displayName?: string;
  remainingFraction?: number;
  resetTime?: string;
}

/**
 * The per-model quota of a mapped model list (`mapAvailableModels` puts `aisQuota` on an entry that had a `quotaInfo`). Every entry is
 * read, no fixed names. An entry with no figure and no reset is left out.
 */
export function modelQuotaRows(list: unknown): GeminiModelQuotaRow[] {
  const entries = isObj(list) && Array.isArray(list.models) ? list.models : [];
  const rows: GeminiModelQuotaRow[] = [];
  for (const e of entries) {
    if (!isObj(e) || !isObj(e.aisQuota) || typeof e.name !== "string") continue;
    const q = e.aisQuota;
    const id = e.name.replace(/^models\//, "");
    const remainingFraction = typeof q.remainingFraction === "number" ? q.remainingFraction : undefined;
    const resetTime = typeof q.resetTime === "string" ? q.resetTime : undefined;
    if (remainingFraction === undefined && resetTime === undefined) continue;
    rows.push({ model: id, ...(typeof e.displayName === "string" && e.displayName !== id ? { displayName: e.displayName } : {}), ...(remainingFraction !== undefined ? { remainingFraction } : {}), ...(resetTime ? { resetTime } : {}) });
  }
  return rows;
}
