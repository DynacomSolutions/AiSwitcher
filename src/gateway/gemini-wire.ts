import { randomUUID } from "node:crypto";
import { normaliseModelDisplayLabel } from "../identities/model-display-label.ts";
import { scanModel } from "./model-scan.ts";

/**
 * Wire facts of the Gemini (Google One AI Ultra, Antigravity) route. The route is the owner's choice and is against Google's terms
 * (docs/agents/gateway.md, "gemini").
 *
 * The gateway is a pass-through for the Code Assist hosts (30 Nov 2026, owner design): the Antigravity CLI (`agy`, in its own Google
 * sign-in mode) builds every request (envelope, project, model, request id, User-Agent) and the gateway forwards it unchanged. It
 * replaces only `Authorization` with the member's token, and the one body field `project` with the member's own project (see
 * `withMemberProject`). This module holds that path logic and the read-only answer readers. It holds no secret and does no I/O.
 *
 * The wire facts come from a capture of the real client (`agy` 1.5.20 in its own Google sign-in mode, run with
 * `--cloud_code_endpoint=<gateway app URL>`): it calls `POST /v1internal:<method>` on the daily Code Assist host, then
 * `POST /v1internal:streamGenerateContent?alt=sse`. The envelope keys, in order, are `project`, `requestId`, `request`, `model`,
 * `userAgent` and `requestType`; `request` holds the public request (`contents`, `systemInstruction`, `tools`, `generationConfig`,
 * `sessionId`). Each answer is `{ response, traceId, remainingCredits? }`.
 */

/** The daily Code Assist host: every client call of the pass-through and the gateway's own list and quota summary reads go here. */
export const GEMINI_DAILY_BASE = "https://daily-cloudcode-pa.googleapis.com";

/** Hostname of the upstream, for the models-check memo and tests. */
export const GEMINI_LIST_METHOD = "fetchAvailableModels";

/** The Code Assist methods that run a model (allowlist, caps, token row). Every other method writes a status-only row. */
const MODEL_METHODS: ReadonlySet<string> = new Set(["streamGenerateContent", "generateContent", "countTokens"]);

/** `/v1internal:<method>` as the client sends it to an app. The method is a plain word (letters and digits). */
const V1INTERNAL = /^\/v1internal:([A-Za-z][A-Za-z0-9]{0,63})\/?$/;

/** The Code Assist call a path names: its method and whether it runs a model. */
export function parseCodeAssistPath(rest: string): { method: string; model: boolean } | undefined {
  const m = V1INTERNAL.exec(rest);
  if (!m) return undefined;
  return { method: m[1] as string, model: MODEL_METHODS.has(m[1] as string) };
}

/** The upstream URL of a Code Assist call: the daily host, the method and the client's own query. */
export function codeAssistUrl(call: { method: string }, search: string): string {
  return `${GEMINI_DAILY_BASE}/v1internal:${call.method}${search}`;
}

/** The model-list paths a client may call: the collection and one model, in any of the public version prefixes. */
export function parseGeminiListPath(rest: string): { id: string } | undefined {
  const m = /^\/(?:v1(?:beta|alpha)?\/)?models(?:\/([^/:]+))?\/?$/.exec(rest);
  if (!m) return undefined;
  if (m[1] === undefined) return { id: "" };
  let id: string;
  try {
    id = decodeURIComponent(m[1]);
  } catch {
    return undefined;
  }
  return id === "" || /[\s/\\]/.test(id) ? undefined : { id };
}

/** The public model methods the gateway serves (restored from commit 567308c038, which had the native public form). */
export type GeminiPublicMethod = "streamGenerateContent" | "generateContent" | "countTokens";

/** Exactly `/v1beta/models/<model>:<method>` or `/v1/models/<model>:<method>`: no other version prefix and no sub-path. */
const PUBLIC_MODEL_CALL = /^\/v1(?:beta)?\/models\/([^/:]+):(streamGenerateContent|generateContent|countTokens)$/;

/**
 * Exactly `/v1beta/interactions` or `/v1/interactions`: the Google Interactions API create call that OpenCode sends natively for the
 * Gemini 4 models. No id, no sub-path (`store: false` means the client reads nothing back later).
 */
export function parseInteractionsPath(rest: string): boolean {
  return /^\/v1(?:beta)?\/interactions\/?$/.test(rest);
}

function decodeSegment(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/** The model and the method of a public model call, or undefined when the path is not one of the three. An id with a slash (also an encoded one) is refused. */
export function parsePublicCall(rest: string): { model: string; method: GeminiPublicMethod } | undefined {
  const m = PUBLIC_MODEL_CALL.exec(rest.endsWith("/") ? rest.slice(0, -1) : rest);
  if (!m) return undefined;
  const id = decodeSegment(m[1] as string);
  if (id === undefined || id === "" || /[\s/\\]/.test(id)) return undefined;
  return { model: id, method: m[2] as GeminiPublicMethod };
}

/** The model a public call names in its path (the adapter's `modelFromPath`). */
/** The valid thinking level of a public generation body (`generationConfig.thinkingConfig.thinkingLevel`), or undefined. */
export function thinkingLevelOf(body: Uint8Array | undefined): string | undefined {
  if (!body || body.length === 0) return undefined;
  const text = new TextDecoder().decode(body);
  if (!/thinking_?level|\\u/i.test(text)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const root = obj(parsed);
  const config = obj(root?.generationConfig) ?? obj(root?.generation_config);
  const thinking = obj(config?.thinkingConfig) ?? obj(config?.thinking_config);
  const level = thinking?.thinkingLevel ?? thinking?.thinking_level;
  return typeof level === "string" && /^[A-Za-z]{1,20}$/.test(level) ? level : undefined;
}

/**
 * The catalogue id of a public generation call. agy 1.5.20 in the gateway form names the base model in the path and puts the level in the
 * body (`generationConfig.thinkingConfig.thinkingLevel`, capture of 1 Dec 2026), but Code Assist knows a level model only by its listed id
 * `<base>-<level>` and answers 404 to the base. When the live list holds `<model>-<level>`, that id is the model; else the model stays.
 * The body is read only, and only when the list holds an id that starts with `<model>-`.
 */
export function levelModelId(model: string, body: Uint8Array | undefined, known: ReadonlySet<string>): string {
  if (!body || body.length === 0) return model;
  let any = false;
  for (const id of known) if (id.startsWith(`${model}-`)) { any = true; break; }
  if (!any) return model;
  return pickLevelModel(model, thinkingLevelOf(body), known);
}

/**
 * The listed id for a model and a thinking level: `<model>-<level>` when the list holds it, else the model. Shared by `levelModelId` (a
 * parsed body) and the streaming rewrite (a level it read while the body passed), so both pick the same id.
 */
export function pickLevelModel(model: string, level: unknown, known: ReadonlySet<string>): string {
  if (typeof level !== "string" || !/^[A-Za-z]{1,20}$/.test(level)) return model;
  const id = `${model}-${level.toLowerCase()}`;
  return known.has(id) ? id : model;
}

export const publicModelFromPath = (rest: string): string | undefined => parsePublicCall(rest)?.model;

/** How the answer of a public call is framed for the client: SSE events, a JSON array of chunks (a stream without `alt=sse`), or one JSON body. */
export type PublicFrame = "sse" | "array" | "json";

/** The framing the client asked for. The upstream is always asked for SSE on a stream; `array` is built from it. */
export function publicFrameOf(method: GeminiPublicMethod, search: string): PublicFrame {
  if (method !== "streamGenerateContent") return "json";
  return new URLSearchParams(search).get("alt") === "sse" ? "sse" : "array";
}

const enc = new TextEncoder();

/**
 * Keys of a public request body that never go into the Cloud Code `request`.
 * - The envelope keys (`model`, `project`, `requestId`, ...): a client body must not set an envelope field.
 * - `labels`: client metadata (the Gemini SDK and agy send it). The Cloud Code `request` is not proved to accept it, so it is dropped.
 */
export const DROPPED_KEYS: ReadonlySet<string> = new Set(["model", "project", "requestid", "useragent", "requesttype", "enabledcredittypes", "labels"]);

/** A body key in its comparison form: lower case, no underscore (proto JSON accepts `cachedContent` and `cached_content`). */
export const norm = (k: string): string => k.toLowerCase().replace(/_/g, "");

/** The surface family of a stored resource that a request body names. */
export type StoredFamily = "cachedContents" | "corpora" | "files";

/** The result of building the Cloud Code envelope of a public call. `stored_resource`: the body names a stored resource, which the surface refuses. */
export type PublicEnvelope = { kind: "ok"; body: Uint8Array } | { kind: "invalid" } | { kind: "stored_resource"; family: StoredFamily; slug?: string };

/** The reason slug of a refused file reference. */
export const UNOWNED_FILE_SLUG = "unowned_file_reference";
/** The reason slug of a body that is too deeply nested to check for file references (refused: fail closed). */
export const FILE_SCAN_LIMIT_SLUG = "file_scan_limit";

type Stored = { family: StoredFamily; slug?: string };
const UNOWNED: Stored = { family: "files", slug: UNOWNED_FILE_SLUG };
const SCAN_LIMIT: Stored = { family: "files", slug: FILE_SCAN_LIMIT_SLUG };

/** The parts of a content: any `fileData` is refused, and `functionResponse.parts` are walked. Every entry is read; a nesting limit refuses. */
function partsStored(parts: unknown, depth: number): Stored | undefined {
  if (depth > 6) return SCAN_LIMIT;
  for (const part of Array.isArray(parts) ? parts : [parts]) {
    if (!isObj(part)) continue;
    for (const [k, v] of Object.entries(part)) {
      const key = norm(k);
      if (key === "filedata") return UNOWNED;
      if (key === "functionresponse" && isObj(v)) {
        for (const [fk, fv] of Object.entries(v)) {
          if (norm(fk) !== "parts") continue;
          const hit = partsStored(fv, depth + 1);
          if (hit) return hit;
        }
      }
    }
  }
  return undefined;
}

/** One content, or a list of contents: only their `parts` (the content positions) are read. */
function contentStored(content: unknown): Stored | undefined {
  for (const c of Array.isArray(content) ? content : [content]) {
    if (!isObj(c)) continue;
    for (const [k, v] of Object.entries(c)) {
      if (norm(k) !== "parts") continue;
      const hit = partsStored(v, 0);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * The stored resource that a public request body points at, or undefined. A body-level default deny: the surface refuses stored resources, so
 * a body must not use them either. Keys are compared without case and underscores. Only the schema positions are read, so a tool schema or a
 * function argument named `fileData` is not a file reference: `cachedContent`; `contents[].parts[]` and `systemInstruction.parts[]` (and
 * `functionResponse.parts[]`) must hold no `fileData`; the keys of `tools[]` must not be `fileSearch` or `retrieval`. Every entry is read, with no
 * size limit; a nesting limit refuses (fail closed).
 */
export function namesStoredResource(req: Json, depth = 0): Stored | undefined {
  if (depth > 2) return SCAN_LIMIT;
  for (const [k, v] of Object.entries(req)) {
    const key = norm(k);
    if (key === "cachedcontent") return { family: "cachedContents" };
    if (key === "contents" || key === "systeminstruction") {
      const hit = contentStored(v);
      if (hit) return hit;
    } else if (key === "tools") {
      for (const tool of Array.isArray(v) ? v : [v]) {
        if (!isObj(tool)) continue;
        for (const tk of Object.keys(tool)) if (norm(tk) === "filesearch" || norm(tk) === "retrieval") return { family: "corpora" };
      }
    } else if (key === "generatecontentrequest" && isObj(v)) {
      const hit = namesStoredResource(v, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** The bytes of a public generate envelope before the client's request object: `{"project":..,"requestId":..,"model":..,"request":`. */
export function generateEnvelopeHead(model: string, project: string, requestId: string = newRequestId()): string {
  const head = JSON.stringify({ project, requestId, model });
  return `${head.slice(0, -1)},"request":`;
}

/**
 * The bytes of a streamed public generate envelope before the client's request object: `{"project":..,"requestId":..,"request":`.
 * The `model` member is written after the request (`,"model":..}`) because the thinking level that picks it is in the request body.
 */
export function generateEnvelopeStart(project: string, requestId: string = newRequestId()): string {
  const head = JSON.stringify({ project, requestId });
  return `${head.slice(0, -1)},"request":`;
}

/**
 * The Cloud Code envelope `{ project, requestId, model, request }` of a public `generateContent` or `streamGenerateContent` body
 * (field names as in the Gemini CLI's Code Assist client and the agy capture, see the head of this file). The client's body goes
 * under `request` and nowhere else, minus the dropped keys, so no client key can set an envelope field. A body that is not one JSON
 * object is `invalid`; one that names a stored resource is `stored_resource`. What is checked is what is sent: the body is parsed once and
 * the parsed object is written out again, so a duplicate key cannot show one value to the check and another to the upstream.
 */
export function wrapGenerate(model: string, project: string, body: Uint8Array, requestId: string = newRequestId()): PublicEnvelope {
  const request = validatedRequest(body);
  if (typeof request === "object" && "stored" in request) return { kind: "stored_resource", family: request.stored, ...(request.slug ? { slug: request.slug } : {}) };
  if (!request) return { kind: "invalid" };
  const prefix = enc.encode(generateEnvelopeHead(model, project, requestId));
  const out = new Uint8Array(prefix.length + request.length + 1);
  out.set(prefix, 0);
  out.set(request, prefix.length);
  out[out.length - 1] = 0x7d;
  return { kind: "ok", body: out };
}

/** A `fileUri` value that names a stored resource: `files/...`, `cachedContents/...` (after any non-word character) or a `gs://` URI. */
export const STORED_URI = /^gs:\/\/|(?:^|[^A-Za-z0-9])(?:files|cachedContents)\/[^/\s]/i;

/** What `checkCodeAssistFileRefs` found. `rewritten`: the body had a repeated key, so the parsed object (what was checked) is the one to send. */
export type CodeAssistFileCheck = { kind: "unchanged" } | { kind: "rewritten"; body: Uint8Array } | { kind: "refuse" } | { kind: "invalid" };

/**
 * A Code Assist body is read only when its bytes hold `fileUri`, `file_uri` or a `\u` escape (a key can be spelled with an escape, so the
 * bytes alone cannot show it). Such a body is parsed; a `fileUri` (any key case, underscores ignored, the value trimmed) that names a stored
 * resource is refused, and a body that does not parse is `invalid`. A body with a repeated key is sent as the parsed object, so what is checked
 * is what is sent (a duplicate key cannot show one value to the check and another to the upstream). Every other body passes as it came, as on main.
 * Every array entry is read, with no size limit.
 */
export function checkCodeAssistFileRefs(body: Uint8Array): CodeAssistFileCheck {
  const text = new TextDecoder().decode(body);
  if (!/file_?uri|\\u/i.test(text)) return { kind: "unchanged" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const v of node) stack.push(v);
    } else if (isObj(node)) {
      for (const [k, v] of Object.entries(node)) {
        if (norm(k) === "fileuri" && typeof v === "string" && STORED_URI.test(v.trim())) return { kind: "refuse" };
        stack.push(v);
      }
    }
  }
  // Bytes pass as they came, unless a key repeats: JSON.parse keeps the last value, another parser may keep the first. Then the parsed object is sent.
  return hasDuplicateKeys(text) ? { kind: "rewritten", body: enc.encode(JSON.stringify(parsed)) } : { kind: "unchanged" };
}

/** True when any JSON object of the text has the same key twice (keys compared after unescaping). The text is valid JSON. */
export function hasDuplicateKeys(text: string): boolean {
  const stack: Array<{ keys: Set<string> | null; expectKey: boolean }> = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.keys && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (ch === "{") stack.push({ keys: new Set(), expectKey: true });
    else if (ch === "[") stack.push({ keys: null, expectKey: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top?.keys) top.expectKey = true;
    }
    i++;
  }
  return false;
}

/** The verdict of one body, kept by the identity of its bytes: a pool replay of the same request does not parse it again. */
const validated = new WeakMap<Uint8Array, Uint8Array | { stored: StoredFamily; slug?: string } | null>();

function validatedRequest(body: Uint8Array): Uint8Array | { stored: StoredFamily; slug?: string } | undefined {
  const known = validated.get(body);
  if (known !== undefined) return known ?? undefined;
  let result: Uint8Array | { stored: StoredFamily; slug?: string } | null = null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (isObj(parsed)) {
      const stored = namesStoredResource(parsed);
      if (stored) result = { stored: stored.family, ...(stored.slug ? { slug: stored.slug } : {}) };
      else {
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) if (!DROPPED_KEYS.has(norm(k))) rest[k] = v;
        result = enc.encode(JSON.stringify(rest));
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
 * The Cloud Code count-tokens envelope, built from the client's `{ contents }` (or `{ generateContentRequest: { contents } }`):
 * `{ request: { model: "models/<id>", contents } }`, as the upstream contract table says and as the Gemini CLI's Code Assist client sends it
 * (it adds no other field, no `project`).
 * Not proved live. An upstream refusal reaches the client as it is. A body that names `cachedContent` is `cached_content`.
 */
export function wrapCountTokens(model: string, body: Uint8Array): PublicEnvelope {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isObj(parsed)) return { kind: "invalid" };
    const inner = isObj(parsed.generateContentRequest) ? parsed.generateContentRequest : parsed;
    const stored = namesStoredResource(parsed);
    if (stored) return { kind: "stored_resource", ...stored };
    if (!Array.isArray(inner.contents)) return { kind: "invalid" };
    return { kind: "ok", body: enc.encode(JSON.stringify({ request: { model: `models/${model}`, contents: inner.contents } })) };
  } catch {
    return { kind: "invalid" };
  }
}

function unwrapJsonObject(obj: Json, rawText: string | undefined, projectId?: string): { value: unknown; changed: boolean } {
  if (isObj(obj.response)) return { value: obj.response, changed: true };
  if (isObj(obj.error)) {
    const raw = rawText ?? JSON.stringify(obj);
    return {
      value: cleanPublicError(typeof obj.error.code === "number" ? obj.error.code : 500, enc.encode(raw), projectId),
      changed: true,
    };
  }
  return { value: obj, changed: false };
}

/**
 * The JSON text of an answer or of one stream event with the Cloud Code `response` envelope removed. Text without an envelope is returned as
 * it is, except an error (`{ error }`, or an array holding one): it is rebuilt with `cleanPublicError`, so an error event inside a 200 stream
 * shows no member data.
 */
export function unwrapJsonText(text: string, projectId?: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  if (Array.isArray(parsed)) {
    let changed = false;
    const out = parsed.map((item) => {
      if (!isObj(item)) return item;
      const unwrapped = unwrapJsonObject(item, undefined, projectId);
      if (unwrapped.changed) changed = true;
      return unwrapped.value;
    });
    return changed ? JSON.stringify(out) : text;
  }
  if (!isObj(parsed)) return text;
  const unwrapped = unwrapJsonObject(parsed, text, projectId);
  return unwrapped.changed ? JSON.stringify(unwrapped.value) : text;
}

/** Longest event (one `data:` line) the unwrap holds. A longer one ends the stream with an error event, so memory stays bounded. */
export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

/** The message of the SSE error event sent when one event is longer than the cap. */
export const SSE_EVENT_TOO_LARGE_MESSAGE = "AIS gateway: the Gemini upstream sent one stream event that is too large; the stream ends here";

/** Largest non-streamed answer that is unwrapped. */
export const MAX_JSON_ANSWER_BYTES = 64 * 1024 * 1024;

/**
 * Unwraps each `data:` line of an SSE stream (`data: {"response":{...}}` becomes `data: {...}`). Other lines pass as they are. Lines end
 * with LF, CRLF or a bare CR and each leaves with its own end. Each complete line leaves as soon as it is whole, and at most one
 * unfinished line is held. An event over `maxEventBytes` ends the stream: the client first gets one SSE `error` event (Google error
 * shape) and `onTooLarge` runs once. Restored from commit 567308c038.
 */
export function unwrapSseStream(body: ReadableStream<Uint8Array>, opts: { maxEventBytes?: number; onTooLarge?: () => void; project?: string } = {}): ReadableStream<Uint8Array> {
  const max = opts.maxEventBytes ?? MAX_SSE_EVENT_BYTES;
  const decoder = new TextDecoder();
  let held = "";
  let scanFrom = 0;
  let stopped = false;
  const line = (raw: string): string => {
    if (!raw.startsWith("data:")) return raw;
    const value = raw.slice(5);
    const lead = value.startsWith(" ") ? " " : "";
    return `data:${lead}${unwrapJsonText(value.slice(lead.length), opts.project)}`;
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
        controller.enqueue(enc.encode(rest.endsWith("\r") ? `${line(rest.slice(0, -1))}\r` : line(rest)));
      },
    }),
  );
}

/**
 * Re-frames an (already unwrapped) SSE stream as the JSON array of chunks that the public API answers a `streamGenerateContent`
 * call without `alt=sse` with: `[{...},\n{...}]`. Each `data:` payload is one element; other lines are dropped. An empty stream is `[]`.
 */
export function sseToJsonArray(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let held = "";
  let count = 0;
  const element = (raw: string): string => {
    if (!raw.startsWith("data:")) return "";
    const v = raw.slice(5).trim();
    if (v === "" || v === "[DONE]") return "";
    const lead = count === 0 ? "[" : ",\n";
    count += 1;
    return `${lead}${v}`;
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        held += decoder.decode(chunk, { stream: true });
        const parts = held.split(/\r\n|\n|\r/);
        held = parts.pop() ?? "";
        const out = parts.map(element).join("");
        if (out) controller.enqueue(enc.encode(out));
      },
      flush(controller) {
        const rest = element(held + decoder.decode());
        controller.enqueue(enc.encode(`${rest}${count === 0 ? "[" : ""}]`));
      },
    }),
  );
}

const ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";

/**
 * A Google error body for the client of a public call, rebuilt from the upstream error: the code, the status name, the message (cleaned of
 * links, emails, project ids and long ids by `scrubGoogleText`), each `ErrorInfo` reason with only validated quota reset fields, and each `RetryInfo`
 * delay. Every other detail and metadata value (a project, an account, a validation link) is dropped, so an app never sees member data. A body
 * that is not a Google error gives a plain one of the same status.
 */
export function cleanPublicError(status: number, bytes: Uint8Array, projectId?: string): { error: Json } {
  const generic = `AIS gateway: the Gemini upstream answered ${status}`;
  const err = parseGoogleErrorBody(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  if (!err) return googleError(status, generic);
  const message = typeof err.message === "string" ? scrubGoogleText(err.message, projectId).slice(0, 300) : "";
  const base = googleError(status, message || generic).error;
  const named = reviewedCode(err.status, GOOGLE_ERROR_STATUSES);
  let quotaReset: string | undefined;
  const details: Json[] = [];
  for (const d of (Array.isArray(err.details) ? err.details : []).slice(0, 20)) {
    if (!isObj(d)) continue;
    if (d["@type"] === ERROR_INFO_TYPE && typeof d.reason === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(d.reason)) {
      const reset = isObj(d.metadata) && typeof d.metadata.quotaResetDelay === "string" && parseGoogleDuration(d.metadata.quotaResetDelay) !== undefined ? d.metadata.quotaResetDelay : undefined;
      const at = status === 429 && d.reason === "QUOTA_EXHAUSTED" && isObj(d.metadata) ? quotaTimestamp(d.metadata.quotaResetTimeStamp) : undefined;
      if (at !== undefined) quotaReset ??= new Date(at).toISOString();
      const metadata = { ...(reset ? { quotaResetDelay: reset } : {}), ...(at !== undefined ? { quotaResetTimeStamp: new Date(at).toISOString() } : {}) };
      details.push({ "@type": ERROR_INFO_TYPE, reason: d.reason, ...(Object.keys(metadata).length ? { metadata } : {}) });
    } else if (d["@type"] === RETRY_INFO_TYPE && typeof d.retryDelay === "string" && parseGoogleDuration(d.retryDelay) !== undefined) {
      details.push({ "@type": RETRY_INFO_TYPE, retryDelay: d.retryDelay });
    }
  }
  // The native client saves only the message in its error step. Keep the canonical reset there too.
  const publicMessage = quotaReset && !/\bResets at \d{4}-/.test(String(base.message)) ? `${base.message} Resets at ${quotaReset}.` : base.message;
  return { error: { code: status, message: publicMessage, status: named ?? base.status, ...(details.length > 0 ? { details } : {}) } };
}

/**
 * The part of one public JSON answer that the usage tap reads: `usageMetadata`, `modelVersion`, and per candidate its `finishReason` and the
 * names of its `functionCall` parts. The tap gets this digest instead of the whole answer, so an answer over the tap's size limit still counts.
 */
export function usageDigest(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const root = isObj(parsed) && isObj(parsed.response) ? parsed.response : parsed;
    if (!isObj(root)) return undefined;
    const candidates = Array.isArray(root.candidates)
      ? root.candidates.filter(isObj).map((c) => ({
          ...(c.finishReason !== undefined ? { finishReason: c.finishReason } : {}),
          content: { parts: (isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts : []).filter((p) => isObj(p) && isObj(p.functionCall)).map((p) => ({ functionCall: { name: ((p as Json).functionCall as Json).name } })) },
        }))
      : undefined;
    return JSON.stringify({ ...(root.usageMetadata !== undefined ? { usageMetadata: root.usageMetadata } : {}), ...(root.modelVersion !== undefined ? { modelVersion: root.modelVersion } : {}), ...(candidates ? { candidates } : {}) });
  } catch {
    return undefined;
  }
}

/**
 * What `withMemberProject` did to a body. `refuse`: the body cannot take the member's project safely (a byte order mark, bytes that are
 * not UTF-8, or a top-level `project` that is not a string), so the call gets no upstream.
 */
export type MemberProjectResult = { kind: "unchanged" | "rewritten"; body: Uint8Array } | { kind: "refuse" } | { kind: "duplicate" } | { kind: "invalid" };

const REFUSE: MemberProjectResult = { kind: "refuse" };
const DUPLICATE: MemberProjectResult = { kind: "duplicate" };
const INVALID: MemberProjectResult = { kind: "invalid" };

/** The index after the closing quote of the JSON string that starts at `at`. */
function stringEnd(text: string, at: number): number {
  let j = at + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
  return j + 1;
}

/**
 * How often the top-level object of the text holds the key `name` (0, 1, or 2 for "more than once"), and where the string value of the
 * first one stands (`undefined` when that value is not a string). Keys are compared after unescaping, so `"pro\u006aect"` counts.
 * The text must be one valid JSON object (the caller has parsed it); nested objects are skipped.
 */
function findTopLevelString(text: string, name: string): { count: 0 | 1 | 2; value?: { start: number; end: number } } {
  let depth = 0;
  let expectKey = false;
  let value: { start: number; end: number } | undefined;
  let seen = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      const end = stringEnd(text, i);
      if (depth === 1 && expectKey) {
        expectKey = false;
        if ((JSON.parse(text.slice(i, end)) as string) === name) {
          if (seen) return { count: 2, value };
          seen = true;
          let start = text.indexOf(":", end) + 1; // valid JSON: only white space stands between the key, the colon and the value
          while (" \t\n\r".includes(text[start] as string)) start++;
          if (text[start] === '"') value = { start, end: stringEnd(text, start) };
        }
      }
      i = end;
      continue;
    }
    if (ch === "{" || ch === "[") {
      depth++;
      expectKey = ch === "{" && depth === 1;
    } else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) expectKey = true;
    i++;
  }
  return { count: seen ? 1 : 0, value };
}

/** The bytes decoded as UTF-8, or undefined when a byte of them is not UTF-8. `stream` holds back a character that the cut of the head splits. */
function utf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return undefined;
  }
}

/** The text as one JSON object, or undefined when it is not one. */
function parseObject(text: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isObj(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ONE body field that the gateway changes: `project`. agy caches the project of its latest `loadCodeAssist` answer, and the pool
 * answers that call with any member, so the project in a body may belong to another member than the one whose token goes out. A body
 * with a top-level `project` gets the serving member's own project in that place, wherever it stands; every other byte stays. agy
 * writes it first, but a step between agy and the gateway (agent-compaction) can write the members in another order, and the order of
 * the members of a JSON object has no meaning (RFC 8259). The streamed form (gemini-stream.ts) has the same rule.
 *
 * When the body has no `project` and `insert` is set (a model method), the member's project is inserted as the FIRST member, right
 * after the opening brace: agy sends a generate envelope without `project` when `loadCodeAssist` gave it none (R7b). Any other body
 * without a `project` (loadCodeAssist, onboardUser, writeTrajectoryAcls) is returned as it came, the same array; so is every body
 * for a member with no project.
 *
 * Three bodies are refused (`refuse`) and never changed: one that starts with a byte order mark, one that is not UTF-8 (a replacement
 * character would move the bytes that follow), and one with a top-level `project` that is not a string, on every method. A non-empty
 * body that is not one JSON object (an array, a trailing comma, single quotes) is `invalid`: the same refusal, 400, because a looser
 * upstream parser could read another `project` in it.
 *
 * A body that names a top-level `project` twice (`{"project":"a","project":"b"}`) is `duplicate`: the gateway would replace the first
 * and the upstream parser would keep the last, so another member's project could ride with this member's token. The call is refused
 * (400), not re-serialised: writing the parsed object again would change number and string bytes that the client sent. The whole body
 * is parsed once (it must be one JSON object), then its top-level keys are read once to find `project` and a repeat of it.
 */
export function withMemberProject(body: Uint8Array, project: string | undefined, insert = false): MemberProjectResult {
  const unchanged: MemberProjectResult = { kind: "unchanged", body };
  if (!project || body.length === 0) return unchanged;
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return REFUSE;
  const text = utf8(body);
  if (text === undefined) return REFUSE;
  // The body must be one JSON object. A looser parser upstream could read a body that this one rejects (a trailing comma, single
  // quotes) with another `project` than the one checked here, so such a body never goes out.
  if (!parseObject(text)) return INVALID;
  const { count, value } = findTopLevelString(text, "project");
  if (count === 0) return insert ? insertProject(body, text, project) : unchanged;
  if (count > 1) return DUPLICATE;
  if (!value) return REFUSE;
  const old = text.slice(value.start, value.end);
  if (JSON.parse(old) === project) return unchanged;
  const at = Buffer.byteLength(text.slice(0, value.start));
  const rest = body.subarray(at + Buffer.byteLength(old));
  const member = enc.encode(JSON.stringify(project));
  const out = new Uint8Array(at + member.length + rest.length);
  out.set(body.subarray(0, at));
  out.set(member, at);
  out.set(rest, at + member.length);
  return { kind: "rewritten", body: out };
}

const OBJECT_OPEN = /^\s*\{/;

/** `"project":"<id>"` as the first member of a plain JSON object; an empty object gets its closing brace after it. The same array when the body is no object. */
function insertProject(body: Uint8Array, text: string, project: string): MemberProjectResult {
  const open = OBJECT_OPEN.exec(text)?.[0];
  if (!open) return { kind: "unchanged", body };
  const at = enc.encode(open).length;
  const empty = /^\s*\}\s*$/.test(utf8(body.subarray(at, Math.min(body.length, at + 64))) ?? "");
  const member = enc.encode(`"project":${JSON.stringify(project)}${empty ? "" : ","}`);
  const out = new Uint8Array(member.length + body.length);
  out.set(body.subarray(0, at));
  out.set(member, at);
  out.set(body.subarray(at), at + member.length);
  return { kind: "rewritten", body: out };
}

/**
 * The model of a Code Assist envelope: its top-level `model`, as a bare id (`models/<id>` and `<id>` both give `<id>`). The app model
 * allowlist, the ledger and the hold family read it. Undefined for a body that names no model (loadCodeAssist, fetchAvailableModels).
 */
export function envelopeModel(body: Uint8Array): string | undefined {
  const scanned = scanModel(body);
  if (!scanned.ok) {
    // Not a plain object for the scanner (an escaped key, a byte order mark): one parse decides.
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      return isObj(parsed) && typeof parsed.model === "string" ? parsed.model.replace(/^models\//, "") : undefined;
    } catch {
      return undefined;
    }
  }
  return scanned.model?.replace(/^models\//, "");
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Called with the credit balances (`remainingCredits`) that an answer or stream event carried outside its `response`. */
export type CreditObserver = (credits: GeminiCreditBalance[]) => void;

/**
 * A read-only tee of an answer: every byte passes unchanged. Each complete line (an SSE `data:` line, or the one JSON body) that holds
 * `remainingCredits` outside its `response` is read, and the balances go to `onCredits`. A line over 8 MiB is passed and not read.
 * An observer never changes the answer.
 */
export function observeCredits(body: ReadableStream<Uint8Array>, onCredits: CreditObserver): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let held = "";
  let skip = false;
  const read = (line: string): void => {
    const text = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!text.startsWith("{") || !text.includes("remainingCredits")) return;
    try {
      const parsed: unknown = JSON.parse(text);
      const credits = isObj(parsed) ? parseRemainingCredits(parsed.remainingCredits) : undefined;
      if (credits) onCredits(credits);
    } catch {
      // not JSON, or an observer failed: the answer is not touched
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        const text = held + decoder.decode(chunk, { stream: true });
        const parts = text.split(/\r\n|\n|\r/);
        held = parts.pop() ?? "";
        if (held.length > 8 * 1024 * 1024) {
          held = "";
          skip = true;
        }
        for (const line of parts) if (!skip) read(line);
        if (parts.length > 0) skip = false;
      },
      flush() {
        if (!skip && held) read(held);
      },
    }),
  );
}

/** Largest upstream error body the gateway reads. */
export const MAX_UPSTREAM_ERROR_BYTES = 1024 * 1024;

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


export function googleError(status: number, message: string, reason?: string): { error: Json } {
  const grpc = status === 400 ? "INVALID_ARGUMENT" : status === 401 ? "UNAUTHENTICATED" : status === 403 ? "PERMISSION_DENIED" : status === 404 ? "NOT_FOUND" : status === 412 ? "FAILED_PRECONDITION" : status === 429 ? "RESOURCE_EXHAUSTED" : status === 503 ? "UNAVAILABLE" : "UNKNOWN";
  return { error: { code: status, message, status: grpc, ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] } : {}) } };
}

/** One entry of `fetchAvailableModels` in the public list shape. */
function listEntry(id: string, info: Json, fieldProved = false, now: number = Date.now()): Json {
  const name = normaliseModelDisplayLabel(id, typeof info.displayName === "string" ? info.displayName : undefined);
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

const GOOGLE_ERROR_STATUSES = new Set([
  "ABORTED", "ALREADY_EXISTS", "CANCELLED", "DATA_LOSS", "DEADLINE_EXCEEDED", "FAILED_PRECONDITION", "INTERNAL",
  "INVALID_ARGUMENT", "NOT_FOUND", "OUT_OF_RANGE", "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "UNAUTHENTICATED",
  "UNAVAILABLE", "UNIMPLEMENTED", "UNKNOWN",
]);
const QUOTA_REFUSAL_REASONS = new Set([
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "MODEL_CAPACITY_EXHAUSTED", "QUOTA_EXHAUSTED", "RATE_LIMIT_EXCEEDED",
  "SERVICE_DISABLED", "SUBSCRIPTION_REQUIRED", "TOS_VIOLATION", "VALIDATION_REQUIRED",
]);
const reviewedCode = (value: unknown, allowed: ReadonlySet<string>): string | undefined =>
  typeof value === "string" && allowed.has(value) ? value : undefined;

const isValidationInfo = (d: unknown): boolean => isObj(d) && d.reason === "VALIDATION_REQUIRED";

function parseGoogleErrorBody(text: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(text.slice(0, 64 * 1024));
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    return isObj(root) && isObj(root.error) ? root.error : undefined;
  } catch {
    return undefined;
  }
}

/** The fields of a quota refusal that AIS can report. */
export interface GoogleErrorDetail {
  status?: string;
  reason?: string;
  validationRequired?: true;
  missingScope?: true;
}

export function googleErrorDetail(text: string): GoogleErrorDetail | undefined {
  const err = parseGoogleErrorBody(text);
  if (!err) return undefined;
  const details = Array.isArray(err.details) ? err.details : [];
  const status = reviewedCode(err.status, GOOGLE_ERROR_STATUSES);
  const validationRequired = details.some(isValidationInfo);
  if (validationRequired) return { ...(status ? { status } : {}), reason: "VALIDATION_REQUIRED", validationRequired: true };
  const reason = details.flatMap((d) => isObj(d) ? reviewedCode(d.reason, QUOTA_REFUSAL_REASONS) ?? [] : [])[0];
  const missingScope = reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT"
    || (typeof err.message === "string" && /insufficient (?:authentication )?scopes?/i.test(err.message));
  if (!status && !reason && !missingScope) return undefined;
  return { ...(status ? { status } : {}), ...(reason ? { reason } : {}), ...(missingScope ? { missingScope: true } : {}) };
}

/** Remove common identifiers from the non-validation model diagnostics. */
export function scrubGoogleText(text: string, projectId?: string): string {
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

/** True when a Google error body is `VALIDATION_REQUIRED`. Not a quota or a ban answer. */
export function geminiValidationRequired(bytes: Uint8Array): boolean {
  return errorInfos(bytes).some(isValidationInfo);
}

/** True for the long quota refusal (ErrorInfo reason `QUOTA_EXHAUSTED`). A short `RetryInfo` rate limit is not one. */
export function geminiQuotaExhausted(bytes: Uint8Array): boolean {
  return errorInfos(bytes).some((d) => d.reason === "QUOTA_EXHAUSTED");
}

/**
 * Google's text for an exhausted plan allowance on the Google AI Ultra route: "You've reached your monthly Google AI Ultra allowance in
 * third-party apps. Switch to a Gemini API key ... or wait for it to reset." Observed in T3 threads, 20 Dec 2026. The refusal carries no
 * `QUOTA_EXHAUSTED` ErrorInfo and no `RetryInfo` (the `gemini_refusal` log line had no `google` details), so the text is the only mark.
 * The pattern needs a sentence about a period allowance, never a per-minute rate text.
 */
const ALLOWANCE_TEXT = /\b(?:reached|exceeded|used(?: up)?|exhausted)\b[^.\n]*\b(?:monthly|weekly|daily|annual|period)\b[^.\n]*\ballowance\b/i;

/** The message of a Google error body: `error.message` of an object or array-wrapped body, a top-level `message`, or the plain text of a body that is not JSON. */
function geminiErrorMessage(bytes: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(bytes);
  try {
    const parsed: unknown = JSON.parse(text);
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!isObj(root)) return undefined;
    if (isObj(root.error) && typeof root.error.message === "string") return root.error.message;
    if (typeof root.message === "string") return root.message;
    return typeof root.error === "string" ? root.error : undefined;
  } catch {
    return text.trim() === "" ? undefined : text;
  }
}

/** True when a 429 body says that the member's period allowance on the Google AI Ultra route is used up (not a burst limit). */
export function geminiAllowanceExhausted(bytes: Uint8Array): boolean {
  const message = geminiErrorMessage(bytes);
  return message !== undefined && ALLOWANCE_TEXT.test(message);
}

export type GeminiResetSource = "quota_timestamp" | "quota_delay";

function quotaTimestamp(stamp: unknown): number | undefined {
  if (typeof stamp !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(stamp)) return undefined;
  const at = Date.parse(stamp);
  const day = stamp.slice(0, 10);
  const midnight = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(at) && Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(day) ? at : undefined;
}

/** Google can report the same reset as an absolute timestamp and a relative delay. Prefer the timestamp. */
function geminiQuotaReset(bytes: Uint8Array, nowMs: number, models?: readonly string[]): { resetAtSec: number; resetSource: GeminiResetSource } | undefined {
  let relative: number | undefined;
  for (const d of errorInfos(bytes)) {
    if (d.reason !== "QUOTA_EXHAUSTED" || !isObj(d.metadata)) continue;
    const named = d.metadata.model;
    if (models !== undefined && typeof named === "string" && !models.some((id) => id.replace(/^models\//, "") === named.replace(/^models\//, ""))) continue;
    const stamp = d.metadata.quotaResetTimeStamp;
    const at = quotaTimestamp(stamp);
    if (at !== undefined && at > nowMs) return { resetAtSec: Math.ceil(at / 1000), resetSource: "quota_timestamp" };
    const secs = parseGoogleDuration(d.metadata.quotaResetDelay);
    if (secs !== undefined && secs > 0 && !Number.isNaN(new Date(nowMs + secs * 1000).getTime())) relative ??= Math.ceil(nowMs / 1000 + secs);
  }
  return relative !== undefined ? { resetAtSec: relative, resetSource: "quota_delay" } : undefined;
}

/** The model a `QUOTA_EXHAUSTED` ErrorInfo names in its metadata (the refusal is that model's own quota), or undefined. */
export function geminiQuotaModel(bytes: Uint8Array): string | undefined {
  for (const d of errorInfos(bytes)) {
    if (d.reason !== "QUOTA_EXHAUSTED" || !isObj(d.metadata)) continue;
    const m = d.metadata.model;
    if (typeof m === "string" && m.trim() !== "") return m.trim();
  }
  return undefined;
}

export function geminiQuotaResetAt(bytes: Uint8Array, nowMs: number, models?: readonly string[]): number | undefined {
  return geminiQuotaReset(bytes, nowMs, models)?.resetAtSec;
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
  | ({ kind: "quota"; retryAfterSec?: number } & ({ resetAtSec: number; resetSource: GeminiResetSource } | { resetAtSec?: undefined; resetSource?: undefined }))
  | { kind: "rate"; retryAfterSec?: number }
  | { kind: "capacity"; retryAfterSec?: number };

/**
 * True when a 402 or 403 response indicates the account lacks an eligible Google AI Ultra / per-user quota plan.
 * Pool selection fails over to the next member cleanly without writing a TOS-violation blocked marker.
 */
export function isGeminiPlanIneligible(status: number, bytes: Uint8Array): boolean {
  if (status !== 402 && status !== 403) return false;
  if (status === 402) return true;
  if (errorInfos(bytes).some((d) => d.reason === "SUBSCRIPTION_REQUIRED")) return true;
  const err = parseGoogleErrorBody(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  const msg = typeof err?.message === "string" ? err.message : "";
  return /(?:google ai ultra|per[- ]?user quota|not eligible for|eligible plan|subscription required)/i.test(msg);
}

/** True when a 429 body carries a `google.rpc.QuotaFailure` for a long-window quota (Month/Per30Days/Week/PerDay) or zero quotaValue. */
export function geminiQuotaFailureExhausted(bytes: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
    const details = isObj(parsed) && isObj(parsed.error) && Array.isArray(parsed.error.details) ? parsed.error.details : [];
    for (const d of details) {
      if (!isObj(d) || !Array.isArray(d.violations)) continue;
      for (const v of d.violations) {
        if (!isObj(v)) continue;
        if (typeof v.quotaId === "string" && /Month|Per30Days|Week|PerDay/i.test(v.quotaId)) return true;
        if (v.quotaValue === "0" || v.quotaValue === 0) return true;
      }
    }
  } catch {
    // not a Google error body
  }
  return false;
}

export function classifyGeminiError(status: number, bytes: Uint8Array, nowMs: number): GeminiLimit {
  if (isGeminiSuspension(status, bytes) || isGeminiPlanIneligible(status, bytes)) return { kind: "suspended" };
  const retry = geminiRetryDelaySecs(bytes);
  if (status === 429) {
    if (geminiQuotaExhausted(bytes) || geminiQuotaFailureExhausted(bytes) || geminiAllowanceExhausted(bytes)) {
      const base = { kind: "quota" as const, ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
      const reset = geminiQuotaReset(bytes, nowMs);
      if (reset) return { ...base, ...reset };
      if (retry !== undefined && retry > 0) {
        return { ...base, resetAtSec: Math.ceil(nowMs / 1000 + retry), resetSource: "quota_delay" };
      }
      return base;
    }
    return { kind: "rate", ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
  }
  if (status === 503 && errorInfos(bytes).some((d) => d.reason === "MODEL_CAPACITY_EXHAUSTED")) {
    return { kind: "capacity", ...(retry !== undefined ? { retryAfterSec: retry } : {}) };
  }
  return { kind: "other" };
}

/** True when a Google 404 error body is a `NOT_FOUND` error (object or array-wrapped). */
export function isGeminiNotFoundError(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  const err = parseGoogleErrorBody(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  if (!err) return false;
  if (err.status === "NOT_FOUND") return true;
  return typeof err.message === "string" && /requested entity was not found/i.test(err.message);
}

/** True when Google's error response indicates a missing or unknown model (HTTP 404 or a NOT_FOUND / model_not_found payload). */
export function isGeminiModelNotFound(status: number, bytes?: Uint8Array): boolean {
  if (status === 404) return true;
  if (!bytes || bytes.length === 0) return false;
  const err = parseGoogleErrorBody(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  if (!err) return false;
  if (err.status === "NOT_FOUND" || err.code === "model_not_found") return true;
  return errorInfos(bytes).some((d) => d.reason === "MODEL_NOT_FOUND");
}

/** One credit balance of the SSE `remainingCredits` list. */
export interface GeminiCreditBalance {
  creditType: string;
  amount: number;
}

/** `remainingCredits: [{ creditType, creditAmount }]` of one answer or stream event. Undefined when absent or malformed. */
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

/** Keys of a bucket that this reader understands. Any other key with a non-nullish value makes a missing figure unknown. */
const KNOWN_BUCKET_KEYS = new Set(["bucketId", "bucket_id", "id", "window", "resetTime", "reset_time", "remainingFraction", "remaining_fraction", "usedFraction", "used_fraction", "disabled", "unlimited"]);

/** The share still free of one bucket as the bucket states it, or NaN when it states no figure. */
function statedRemaining(b: Json): number {
  const left = numberOf(b.remainingFraction ?? b.remaining_fraction);
  if (Number.isFinite(left)) return left;
  const used = numberOf(b.usedFraction ?? b.used_fraction);
  return Number.isFinite(used) ? 1 - used : Number.NaN;
}

/** True when the bucket holds any key this reader does not understand (including string flags like `isUnlimited: "true"` or `status: "UNLIMITED"`). */
function hasUnknownKey(b: Json): boolean {
  for (const [k, v] of Object.entries(b)) {
    if (!KNOWN_BUCKET_KEYS.has(k) && v !== undefined && v !== null) return true;
  }
  return false;
}

/**
 * proto3 JSON leaves out a zero, so a used-up bucket may carry a reset time and no `remainingFraction`. That is read as 0 left only when
 * every part of the claim is proved: another bucket of the same answer states its figure under `remainingFraction`, `remaining_fraction`
 * or `usedFraction` (so the field name is known), this bucket has a reset time after `now`, it is not disabled or unlimited in any form,
 * and it holds no unknown key. Anything else is unknown (NaN), never zero.
 */
export function inferRemaining(b: Json, resetsAt: string | undefined, fieldProved: boolean, now: number): number {
  const stated = statedRemaining(b);
  if (Number.isFinite(stated)) return stated;
  const futureReset = resetsAt !== undefined && Date.parse(resetsAt) > now;
  const named = ["remainingFraction", "remaining_fraction", "usedFraction", "used_fraction"].some((k) => k in b);
  return fieldProved && futureReset && !named && !flagSet(b.disabled) && !flagSet(b.unlimited) && !hasUnknownKey(b) ? 0 : Number.NaN;
}

/**
 * The buckets of `retrieveUserQuotaSummary` (`groups[].buckets[]`: bucketId, window, resetTime, remainingFraction, disabled).
 * The reader is tolerant: it finds the bucket lists wherever they sit (a wrapper object, groups, camel or snake case), reads the
 * window from its name or the bucket id, and reads a reset as text, epoch or `{seconds}`. A bucket id that appears twice is one bucket:
 * a stated figure wins over an inferred or unknown one, an inferred figure wins over unknown, and the lowest remaining share wins ties.
 * A disabled bucket with a figure is left out, and so is a bucket with neither figure nor reset. A bucket with a reset but no trusted
 * figure is kept WITHOUT `remaining` (see `inferRemaining`): an unknown share is never read as zero. Undefined when the body holds no
 * bucket list at all.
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
  const byId = new Map<string, { bucket: GeminiQuotaBucket; rank: number }>();
  for (const b of objects) {
    const id = typeof b.bucketId === "string" ? b.bucketId : typeof b.bucket_id === "string" ? b.bucket_id : typeof b.id === "string" ? b.id : "";
    if (id === "") continue;
    const resetsAt = instantOf(b.resetTime ?? b.reset_time);
    const stated = Number.isFinite(statedRemaining(b));
    const frac = inferRemaining(b, resetsAt, fieldProved, now);
    const known = Number.isFinite(frac);
    if (flagSet(b.disabled) && stated) continue;
    if (!known && resetsAt === undefined) continue;
    const scope = geminiScopeOfBucket(id);
    const bucket: GeminiQuotaBucket = { id, window: windowName(b.window, id), ...(scope ? { scope } : {}), ...(known ? { remaining: clamp01(frac) } : {}), ...(resetsAt ? { resetsAt } : {}) };
    const rank = stated ? 2 : known ? 1 : 0;
    const have = byId.get(id);
    if (
      have === undefined
      || rank > have.rank
      || (rank === have.rank && bucket.remaining !== undefined && have.bucket.remaining !== undefined && bucket.remaining < have.bucket.remaining)
    ) {
      byId.set(id, { bucket, rank });
    }
  }
  return [...byId.values()].map((e) => e.bucket);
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

/** The upstream request of the quota summary. */
export const GEMINI_QUOTA_METHOD = "retrieveUserQuotaSummary";

/** A key of an error detail that may be logged: a plain identifier, with a leading `@` allowed (`@type`). Any other key shows as `<key>`. */
const SAFE_DETAIL_KEY = /^@?[A-Za-z_][A-Za-z0-9_]{0,40}$/;

/** A link in text as its host only: the path, the query and the fragment (which may carry a token or an id) are dropped. */
const linksToHost = (text: string): string => text.replace(/\bhttps?:\/\/([^\s/?#"'<>)\]\\]+)[^\s"'<>)\]\\]*/gi, "$1");

interface QuotaRefusalDetail {
  reason?: string;
  quotaResetDelaySecs?: number;
  retryDelaySecs?: number;
}

/** Keep reviewed reason codes and numeric durations from named quota fields. */
export function quotaRefusalDetails(text: string): QuotaRefusalDetail[] {
  return reviewedQuotaDetails(parseGoogleErrorBody(text)?.details);
}

function reviewedQuotaDetails(details: unknown): QuotaRefusalDetail[] {
  if (!Array.isArray(details)) return [];
  return details.slice(0, 20).filter(isObj).flatMap((d) => {
    const reason = reviewedCode(d.reason, QUOTA_REFUSAL_REASONS);
    const quotaResetDelaySecs = isObj(d.metadata) ? parseGoogleDuration(d.metadata.quotaResetDelay) : undefined;
    const retryDelaySecs = parseGoogleDuration(d.retryDelay);
    if (!reason && quotaResetDelaySecs === undefined && retryDelaySecs === undefined) return [];
    return [{
      ...(reason ? { reason } : {}),
      ...(quotaResetDelaySecs !== undefined ? { quotaResetDelaySecs } : {}),
      ...(retryDelaySecs !== undefined ? { retryDelaySecs } : {}),
    }];
  });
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
  quotaResetDelaySecs?: number;
  violations?: Array<{ subject?: string; description?: string; quotaMetric?: string; quotaId?: string }>;
}

const cleanLogText = (v: unknown, projectId: string | undefined, max: number): string | undefined => (typeof v === "string" && v !== "" ? scrubGoogleText(linksToHost(v), projectId).slice(0, max) : undefined);

/**
 * The shape of a Google error body for the log: the `error.status` word and the `@type` of every detail. Never a message, never a value.
 * Each is shape-checked, so no free text can pass into the log.
 */
export function geminiErrorShape(bytes: Uint8Array): { status?: string; detailTypes: string[] } {
  const err = parseGoogleErrorBody(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  if (!err) return { detailTypes: [] };
  const status = typeof err.status === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.status) ? err.status : undefined;
  const detailTypes = (Array.isArray(err.details) ? err.details : []).flatMap((d) => (isObj(d) && typeof d["@type"] === "string" && /^[A-Za-z0-9./_-]{1,120}$/.test(d["@type"]) ? [d["@type"]] : []));
  return { ...(status ? { status } : {}), detailTypes };
}

/**
 * The refusal of a Google error body for the log: `error.status`, the first `ErrorInfo` (reason, domain, metadata without private keys),
 * `RetryInfo.retryDelay` and the `QuotaFailure` violations (the subject is cut to its kind when it names a project or an account).
 * `projectId` (the login's own) is removed from every text. Undefined when the body is not a Google error with any of these.
 */
export function geminiRefusalLog(bytes: Uint8Array, projectId?: string, method?: string): GeminiRefusalLog | undefined {
  const text = new TextDecoder().decode(bytes.subarray(0, 64 * 1024));
  const err = parseGoogleErrorBody(text);
  if (!err) return undefined;
  const validationRequired = Array.isArray(err.details) && err.details.some(isValidationInfo);
  if (method === GEMINI_QUOTA_METHOD || validationRequired) {
    const status = reviewedCode(err.status, GOOGLE_ERROR_STATUSES);
    const details = reviewedQuotaDetails(err.details);
    const reason = validationRequired ? "VALIDATION_REQUIRED" : details.find((d) => d.reason !== undefined)?.reason;
    const retryDelaySecs = details.find((d) => d.retryDelaySecs !== undefined)?.retryDelaySecs;
    const quotaResetDelaySecs = details.find((d) => d.quotaResetDelaySecs !== undefined)?.quotaResetDelaySecs;
    if (!status && !reason && retryDelaySecs === undefined && quotaResetDelaySecs === undefined) return undefined;
    return {
      ...(status ? { status } : {}),
      ...(reason ? { reason } : {}),
      ...(retryDelaySecs !== undefined ? { retryDelaySecs } : {}),
      ...(quotaResetDelaySecs !== undefined ? { quotaResetDelaySecs } : {}),
    };
  }
  const out: GeminiRefusalLog = {};
  const status = err.status;
  if (typeof status === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(status)) out.status = status;
  const details = Array.isArray(err.details) ? err.details.filter(isObj).slice(0, 20) : [];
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
