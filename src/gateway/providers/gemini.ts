import {
  GEMINI_DAILY_BASE,
  GEMINI_LIST_METHOD,
  availableModelsRequest,
  codeAssistUrl,
  MAX_JSON_ANSWER_BYTES,
  MAX_SSE_EVENT_BYTES,
  googleError,
  parseInteractionsPath,
  parsePublicCall,
  publicModelFromPath,
  sseToJsonArray,
  unwrapJsonText,
  unwrapSseStream,
  wrapCountTokens,
  wrapGenerate,
  cleanPublicError,
  UNOWNED_FILE_SLUG,
  FILE_SCAN_LIMIT_SLUG,
  checkCodeAssistFileRefs,
  usageDigest,
  envelopeModel,
  isGeminiSuspension,
  mapAvailableModels,
  observeCredits,
  parseCodeAssistPath,
  withMemberProject,
  generateEnvelopeStart,
  newRequestId,
  MAX_UPSTREAM_ERROR_BYTES,
} from "../gemini-wire.ts";
import { rewriteGeminiBody, type StreamFault } from "../gemini-stream.ts";
import {
  GEMINI_INTERACTIONS_URL,
  GEMINI_INTERACTIONS_USER_AGENT,
  MODELS_DEV_CATALOG_URL,
  checkNativeInteractionsBody,
  withThoughtSummaries,
  mapModelsDevGoogleCatalog,
  passInteractionsResponse,
  translateInteractionsResponse,
  translateToInteractionsRequest,
} from "../gemini-interactions.ts";
import { geminiUserAgent } from "../gemini-ua.ts";
import { refusedFamilies } from "../gemini-surface.ts";
import { GATEWAY_ERROR_HEADER } from "../errors.ts";
import type { ResponseBodyBudget } from "../body-budget.ts";
import type { PublicFrame } from "../gemini-wire.ts";
import { bearer, BASE_STRIP_HEADERS, unsupportedStyle, type PreparedStreamRequest, type ProviderAdapter, type RequestRefusal } from "./shared.ts";

/**
 * The Google One AI Ultra subscription through the Antigravity route. It is the owner's choice and it is against Google's terms.
 *
 * A pass-through (30 Nov 2026, owner design): `agy` runs in its own Google sign-in mode and builds every call (path, query, body,
 * `User-Agent`, envelope, project, model, request id). The gateway forwards the call to the Code Assist host the client asked for
 * and changes two things only: `Authorization` (the member's token) and, in the body, the top-level `project` (the member's own
 * project, because agy caches the project of the latest `loadCodeAssist` answer, which any pool member may have given).
 * The gateway builds nothing and holds no static model list. It only READS the answer (usage tap, credit balances, limit errors).
 *
 * - the credential is the member's OAuth access token and its Cloud Code project, from the grant the console sign-in stores
 *   (`src/identities/gemini-grant.ts`). `refreshable` is true: the credential cache refreshes through `ensureFreshGeminiGrant`.
 * - A public call (`POST /<app>/v1beta/models/<model>:generateContent|streamGenerateContent|countTokens`, the form the Gemini SDKs and agy in its
 *   gateway mode send) is converted here: the public body is wrapped in the Cloud Code envelope `{ project, requestId, model, request }` with the
 *   serving member's project (`wrapGenerate`, restored from commit 567308c038), the call goes to `v1internal:<method>` (a stream always as SSE),
 *   and the answer is unwrapped (`{ response }` to the public shape) and framed as the client asked. It goes through the same model path, so
 *   the member pick, the live model bound, the quota holds, the failover and the usage tap are the ones of a Code Assist call.
 * - `listRequest` and `mapList` serve the gateway's own list read (`GET /<app>/v1beta/models`, the union of the pool for the console).
 */

/** Reads at most `cap` bytes of an error body, then cancels. Undefined when the read breaks. */
async function readCapped(res: Response, cap: number): Promise<Uint8Array | undefined> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= cap) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      size += r.value.length;
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  await reader.cancel().catch(() => undefined);
  const out = new Uint8Array(Math.min(size, cap));
  let at = 0;
  for (const c of chunks) {
    const take = c.subarray(0, out.length - at);
    out.set(take, at);
    at += take.length;
    if (at >= out.length) break;
  }
  return out;
}

type PublicCtx = NonNullable<Parameters<NonNullable<ProviderAdapter["transformResponse"]>>[1]> & { frame: PublicFrame };

/** Default silence interval before emitting an SSE keepalive comment on Gemini public streams. */
export const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
const SSE_KEEPALIVE_BYTES = new TextEncoder().encode(": keepalive\n\n");

/**
 * Wraps an SSE stream so that `": keepalive\n\n"` is emitted whenever no upstream chunk arrives for `keepaliveMs`.
 * Keeps long silent thinking gaps alive under HTTP idle timeouts; always clears its timer on close, error, or cancel.
 */
export function withSseKeepalive(source: ReadableStream<Uint8Array>, keepaliveMs: number = DEFAULT_SSE_KEEPALIVE_MS): ReadableStream<Uint8Array> {
  if (!Number.isFinite(keepaliveMs) || keepaliveMs <= 0) return source;
  let reader: ReturnType<ReadableStream<Uint8Array>["getReader"]> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      reader = source.getReader();
      const armTimer = (): void => {
        clearTimer();
        if (finished) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (finished) return;
          try {
            controller.enqueue(SSE_KEEPALIVE_BYTES);
          } catch {
            finished = true;
            return;
          }
          armTimer();
        }, keepaliveMs);
      };
      armTimer();
      void (async () => {
        try {
          for (;;) {
            const r = await reader!.read();
            if (finished) break;
            if (r.done) {
              finished = true;
              clearTimer();
              controller.close();
              break;
            }
            armTimer();
            controller.enqueue(r.value);
          }
        } catch (err) {
          if (!finished) {
            finished = true;
            clearTimer();
            controller.error(err);
          }
        } finally {
          clearTimer();
          try {
            reader?.releaseLock();
          } catch {
            // Reader may already be released after cancel.
          }
        }
      })();
    },
    cancel(reason) {
      finished = true;
      clearTimer();
      return reader ? reader.cancel(reason).catch(() => undefined) : source.cancel(reason).catch(() => undefined);
    },
  });
}

type ByteStreamReader = { read(): Promise<{ done: true; value?: Uint8Array } | { done: false; value: Uint8Array }> };

/** Reads the next chunk from `reader`, failing with `idleTimeout` when no chunk arrives within `idleTimeoutMs` (> 0). */
async function readWithIdleTimeout(
  reader: ByteStreamReader,
  idleTimeoutMs?: number,
): Promise<{ kind: "chunk"; result: { done: true; value?: Uint8Array } | { done: false; value: Uint8Array } } | { kind: "timeout" }> {
  if (!idleTimeoutMs || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    return { kind: "chunk", result: await reader.read() };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<{ kind: "chunk"; result: { done: true; value?: Uint8Array } | { done: false; value: Uint8Array } } | { kind: "timeout" }>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        fn();
      };
      timer = setTimeout(() => {
        done(() => resolve({ kind: "timeout" }));
      }, idleTimeoutMs);
      timer.unref?.();
      reader.read().then(
        (result) => done(() => resolve({ kind: "chunk", result })),
        (err: unknown) => done(() => reject(err)),
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The honest 502/503/504 for an upstream answer that was too large, broke while read, timed out, or exceeded the gateway body budget. */
function upstreamFailure(kind: "big" | "failed" | "budget" | "timeout"): Response {
  if (kind === "budget") {
    return new Response(JSON.stringify(googleError(503, "AIS gateway: response body budget exhausted")), {
      status: 503,
      headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "body_budget_exhausted" },
    });
  }
  if (kind === "timeout") {
    return new Response(JSON.stringify(googleError(504, "AIS gateway: upstream response stream timed out while idle")), {
      status: 504,
      headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "stream_idle_timeout" },
    });
  }
  const message = kind === "big" ? "AIS gateway: upstream answer too large" : "AIS gateway: the Gemini upstream answer broke while it was read";
  return new Response(JSON.stringify(googleError(502, message)), { status: 502, headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "upstream_failure" } });
}

/**
 * The answer of a public call. An error keeps its status: a Google error body passes, anything else becomes a Google error body of the
 * same status. A success is unwrapped (`{ response }` to the public shape) and framed as the client asked (SSE, JSON array or one JSON body).
 * The credit balances are read from the Cloud Code answer first and never reach the client.
 */
async function transformPublic(res: Response, ctx: PublicCtx): Promise<Response> {
  if (res.status >= 400) {
    // Error bodies are already capped at 1 MiB (`MAX_UPSTREAM_ERROR_BYTES`); leave them outside `BodyBudget`
    // so a full budget never rewrites Google's 429/403 into 503 or drops `upstream_suspended`.
    const read = await readFull(res, MAX_UPSTREAM_ERROR_BYTES, undefined, ctx.streamIdleTimeoutMs);
    if (read.kind !== "ok") return upstreamFailure(read.kind);
    try {
      const headers = new Headers(res.headers);
      headers.set("content-type", "application/json");
      headers.delete("content-length");
      headers.delete("content-encoding");
      if (isGeminiSuspension(res.status, read.bytes)) headers.set(GATEWAY_ERROR_HEADER, "upstream_suspended");
      const body = JSON.stringify(cleanPublicError(res.status, read.bytes, ctx.project));
      return new Response(body, { status: res.status, statusText: res.statusText, headers });
    } finally {
      read.release();
    }
  }
  if (!res.body) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  const seen = ctx.onCredits ? observeCredits(res.body, ctx.onCredits) : res.body;
  const tapWrite = ctx.tapWrite;
  if (ctx.frame === "json") {
    const read = await readFull(
      new Response(seen, { status: res.status, headers }),
      MAX_JSON_ANSWER_BYTES,
      ctx.bodyBudget,
      ctx.streamIdleTimeoutMs,
      tapWrite
        ? (chunks) => {
            // Upstream already finished delivering all chunks before the assembled-copy budget check failed:
            // decode the received chunks and write the usage digest so spent tokens are never dropped on 503.
            const decoder = new TextDecoder();
            let rawText = "";
            for (const c of chunks) rawText += decoder.decode(c, { stream: true });
            rawText += decoder.decode();
            const digest = usageDigest(rawText);
            if (digest) tapWrite(new TextEncoder().encode(digest));
          }
        : undefined,
    );
    if (read.kind !== "ok") return upstreamFailure(read.kind);
    let releaseUnwrapped: (() => void) | undefined;
    try {
      headers.set("content-type", "application/json; charset=UTF-8");
      const text = unwrapJsonText(new TextDecoder().decode(read.bytes), ctx.project);
      // Record usage digest before checking the final budget slice so spent tokens are never dropped after Google finished.
      const digest = tapWrite ? usageDigest(text) : undefined;
      if (tapWrite && digest) tapWrite(new TextEncoder().encode(digest));
      // Account for the unwrapped output while both raw bytes and unwrapped text are held in memory.
      if (ctx.bodyBudget) {
        const textBytes = Buffer.byteLength(text, "utf8");
        releaseUnwrapped = ctx.bodyBudget.tryReserve(textBytes);
        if (!releaseUnwrapped) return upstreamFailure("budget");
      }
      return new Response(text, { status: res.status, statusText: res.statusText, headers });
    } finally {
      releaseUnwrapped?.();
      read.release();
    }
  }
  const onTooLarge = (): void => ctx.log(JSON.stringify({ event: "gemini_stream_event_too_large", provider: "gemini", limit: MAX_SSE_EVENT_BYTES }));
  const unwrapped = unwrapSseStream(seen, { onTooLarge, ...(ctx.project ? { project: ctx.project } : {}) });
  if (ctx.frame === "array") {
    headers.set("content-type", "application/json; charset=UTF-8");
    // The usage tap reads the unwrapped SSE events before they become the array: tokens count also when the client leaves, and for any size.
    const tapped = tapWrite
      ? unwrapped.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: (chunk, controller) => { tapWrite(chunk); controller.enqueue(chunk); } }))
      : unwrapped;
    return new Response(sseToJsonArray(tapped), { status: res.status, statusText: res.statusText, headers });
  }
  return new Response(withSseKeepalive(unwrapped, ctx.keepaliveMs), { status: res.status, statusText: res.statusText, headers });
}

/**
 * Reads a whole body with a byte cap, also when no content-length is declared.
 * When `budget` is provided, reserves bytes incrementally as each chunk arrives and accounts for the assembled copy;
 * any failure, idle timeout, or budget exhaustion cancels the upstream reader and releases all reserved bytes before returning.
 */
async function readFull(
  res: Response,
  cap: number,
  budget?: ResponseBodyBudget,
  idleTimeoutMs?: number,
  onCopyBudgetExhausted?: (chunks: readonly Uint8Array[]) => void,
): Promise<{ kind: "ok"; bytes: Uint8Array; release: () => void } | { kind: "big" | "failed" | "budget" | "timeout" }> {
  const rawLen = res.headers.get("content-length");
  const declared = rawLen !== null && rawLen.trim() !== "" ? Number(rawLen) : Number.NaN;
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: "big" };
  }
  if (budget && Number.isFinite(declared) && declared > budget.limit) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: "budget" };
  }
  if (!res.body) return { kind: "ok", bytes: new Uint8Array(0), release: () => undefined };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  const releases: Array<() => void> = [];
  const releaseAll = (): void => {
    for (let i = releases.length - 1; i >= 0; i -= 1) releases[i]!();
    releases.length = 0;
  };
  let size = 0;
  let handedOff = false;
  try {
    for (;;) {
      const next = await readWithIdleTimeout(reader, idleTimeoutMs);
      if (next.kind === "timeout") {
        await reader.cancel().catch(() => undefined);
        return { kind: "timeout" };
      }
      const r = next.result;
      if (r.done) break;
      size += r.value.length;
      if (size > cap) {
        await reader.cancel().catch(() => undefined);
        return { kind: "big" };
      }
      if (budget) {
        const rel = budget.tryReserve(r.value.length);
        if (!rel) {
          await reader.cancel().catch(() => undefined);
          return { kind: "budget" };
        }
        releases.push(rel);
      }
      chunks.push(r.value);
    }
    if (chunks.length === 1) {
      handedOff = true;
      return { kind: "ok", bytes: chunks[0]!, release: releaseAll };
    }
    // Account for the assembled copy while `chunks` and `bytes` coexist, then release the chunk reservations once copied.
    let copyRelease: (() => void) | undefined;
    if (budget && size > 0) {
      copyRelease = budget.tryReserve(size);
      if (!copyRelease) {
        onCopyBudgetExhausted?.(chunks);
        return { kind: "budget" };
      }
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    chunks.length = 0;
    if (copyRelease) {
      releaseAll();
      releases.push(copyRelease);
    }
    handedOff = true;
    return { kind: "ok", bytes, release: releaseAll };
  } catch {
    await reader.cancel().catch(() => undefined);
    return { kind: "failed" };
  } finally {
    if (!handedOff) releaseAll();
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel.
    }
  }
}

/** The refusal a streamed body stopped for (the same answers as the buffered path gives). */
function streamRefusal(f: StreamFault): RequestRefusal {
  switch (f.kind) {
    case "empty":
      return { refuse: { status: 400, message: "the request body is empty", slug: "body_empty" } };
    case "duplicate":
      return { refuse: { status: 400, message: "the request body names the key project more than once", slug: "duplicate_project" } };
    case "refuse":
      return { refuse: { status: 502, message: "the request body cannot carry the login's project safely", slug: "unsupported_request_body" } };
    case "banned_model":
      return { refuse: { status: 403, message: `model "${f.model}" is banned by gateway policy`, slug: "banned_model" } };
    case "stored": {
      const fam = refusedFamilies().find((x) => x.family === f.family);
      const reason = f.slug === UNOWNED_FILE_SLUG ? "A file reference (fileData) points at a stored resource that no app owns. Send the data inline (inlineData) instead." : f.slug === FILE_SCAN_LIMIT_SLUG ? "The request is nested too deeply to check for file references, so it is refused." : (fam?.reason ?? "");
      return { refuse: { status: 403, message: reason, slug: f.slug ?? fam?.slug ?? "stored_resource", family: f.family } };
    }
    default:
      return { refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
  }
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",
  upstreamBase: (style) => {
    if (style !== "gemini") throw unsupportedStyle("gemini", style);
    return GEMINI_DAILY_BASE;
  },
  // The client's own headers go on as they are (User-Agent, content type, x-goog-*, ...). The gateway's credential headers are removed
  // and `Authorization` is the one header that is set: the member's token.
  stripRequestHeaders: [...BASE_STRIP_HEADERS],
  authHeaders: (cred) => ({ authorization: bearer(cred.accessToken) }),
  refreshable: true,
  usageStyle: () => "gemini",
  modelFromPath: publicModelFromPath,
  /** The model of the envelope (`model`, `models/<id>` or `<id>`), as the bare id the list, the allowlist and the ledger use. */
  modelFromBody: (bytes) => (bytes ? envelopeModel(bytes) : undefined),
  /**
   * The client's call as it goes out: the daily host, the method, the client's own query string, and its body bytes with the serving
   * member's project. A member with no project, and a body that cannot take the project safely, get a refusal and make no call.
   */
  prepare: ({ cred, method, rest, search, body, publicModel, headers }) => {
    const isUltra = cred.geminiRoute === "google-ai-plan";
    const callerUa = headers?.get("user-agent")?.trim();
    const interactionsHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...(callerUa ? { "user-agent": callerUa } : {}),
    };
    if (parseInteractionsPath(rest)) {
      // The native Interactions API call of OpenCode (Gemini 4 models): the body is Google's own and goes on as it is, except that
      // thought summaries are asked for when the client names no value (OpenCode names none until an effort variant is chosen).
      if (method.toUpperCase() !== "POST") return undefined;
      if (!isUltra) return { refuse: { status: 501, message: "the Interactions API is served by Google AI Ultra logins only", slug: "unsupported_interactions_route" } };
      const refused = checkNativeInteractionsBody(body);
      if (refused) return refused;
      return { url: GEMINI_INTERACTIONS_URL, body: withThoughtSummaries(body as Uint8Array), ownHeaders: interactionsHeaders };
    }
    const pub = parsePublicCall(rest);
    if (pub) {
      if (method.toUpperCase() !== "POST") return undefined;
      if (isUltra) {
        if (pub.method === "countTokens") {
          return { refuse: { status: 501, message: "Google AI Ultra accounts do not support countTokens", slug: "unsupported_ultra_operation" } };
        }
        if (!body || body.length === 0) return { refuse: { status: 400, message: "the request body is empty", slug: "body_empty" } };
        const translated = translateToInteractionsRequest(body, { isCodeAssist: false, model: publicModel ?? pub.model });
        if (translated.kind === "refuse") return { refuse: translated.refuse };
        return {
          url: GEMINI_INTERACTIONS_URL,
          body: translated.body,
          ownHeaders: interactionsHeaders,
        };
      }
      return {
        refuse: {
          status: 403,
          message: "protocol switching (v1beta to v1internal) is blocked on OAuth pools; use the official Antigravity CLI on v1internal",
          slug: "official_cli_required",
        },
      };
    }
    const call = parseCodeAssistPath(rest);
    if (!call || method.toUpperCase() !== "POST") return undefined;
    // The gateway reads the body as JSON text and never decodes it: an encoded body (gzip, br, ...) could not be checked, so it is refused.
    const encoding = headers?.get("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity") return { refuse: { status: 415, message: "the request body must not use a content encoding", slug: "unsupported_content_encoding" } };
    if (isUltra) {
      return {
        refuse: {
          status: 403,
          message: "protocol switching (v1internal to Google AI Ultra Interactions) is blocked on OAuth pools; use OpenCode on v1beta",
          slug: "official_cli_required",
        },
      };
    }
    // On Code Assist only a file reference to a stored resource (`files/...`, `cachedContents/...`, `gs://`) is refused; every other body passes as on main.
    // A body that is read for it is sent as the parsed object (what is checked is what is sent).
    const files = body ? checkCodeAssistFileRefs(body) : ({ kind: "unchanged" } as const);
    if (files.kind === "refuse") return { refuse: { status: 403, message: "A file reference to a stored resource is refused: no app owns it. Send the data inline instead.", slug: UNOWNED_FILE_SLUG, family: "files" } };
    if (files.kind === "invalid") return { refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
    const checked = files.kind === "rewritten" ? files.body : body;
    // A member with no project makes no call: its token must never go out with a body that can hold another member's project.
    if (!cred.projectId) return { refuse: { status: 502, message: "this Gemini login has no Cloud Code project; log in again", slug: "no_project" } };
    // A model method always carries the serving member's project: replaced when agy sent one, inserted first when it sent none.
    const result = withMemberProject(checked ?? new Uint8Array(0), cred.projectId, call.model);
    if (result.kind === "invalid") return { refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
    if (result.kind === "duplicate") return { refuse: { status: 400, message: "the request body names the key project more than once", slug: "duplicate_project" } };
    if (result.kind === "refuse") return { refuse: { status: 502, message: "the request body cannot carry the login's project safely", slug: "unsupported_request_body" } };
    // The body that goes out is checked as JSON, so it goes out as JSON: the client's own content type (any value, or none) is replaced.
    return { url: codeAssistUrl(call, search), body: result.body, setHeaders: { "content-type": "application/json" } };
  },
  /**
   * The streamed form of `prepare` (a body over the replay cap, never held in memory). Same refusals, same headers. A fault inside the
   * body is found while it passes: the stream fails, no complete body reaches Google, and `fault()` gives the answer for the client.
   */
  prepareStream: ({ cred, method, rest, search, body, publicModel, headers, known, onModel, onSessionKey, onThoughtLevel }) => {
    if (parseInteractionsPath(rest)) return { refuse: { status: 413, message: "request too large for this provider", slug: "body_too_large" } };
    if (cred.geminiRoute === "google-ai-plan") {
      return { refuse: { status: 501, message: "Google AI Ultra accounts do not support streamed request bodies over the replay cap", slug: "unsupported_ultra_operation" } };
    }
    const pub = parsePublicCall(rest);
    let stopped: StreamFault | undefined;
    const fail = (f: StreamFault): Error => {
      stopped ??= f;
      return new Error("gemini request body refused");
    };
    const fault = (): RequestRefusal | undefined => (stopped ? streamRefusal(stopped) : undefined);
    if (pub) {
      if (method.toUpperCase() !== "POST") return undefined;
      return {
        refuse: {
          status: 403,
          message: "protocol switching (v1beta to v1internal) is blocked on OAuth pools; use the official Antigravity CLI on v1internal",
          slug: "official_cli_required",
        },
      };
    }
    const call = parseCodeAssistPath(rest);
    if (!call || method.toUpperCase() !== "POST") return undefined;
    const encoding = headers?.get("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity") return { refuse: { status: 415, message: "the request body must not use a content encoding", slug: "unsupported_content_encoding" } };
    if (!cred.projectId) return { refuse: { status: 502, message: "this Gemini login has no Cloud Code project; log in again", slug: "no_project" } };
    return { url: codeAssistUrl(call, search), body: rewriteGeminiBody(body, { mode: "code-assist", project: cred.projectId, insert: call.model, ...(onModel ? { onModel } : {}), ...(onSessionKey ? { onSessionKey } : {}), ...(onThoughtLevel ? { onThoughtLevel } : {}), fail }), fault, setHeaders: { "content-type": "application/json" } };
  },
  transformResponse: async (res, ctx) => {
    if (ctx?.geminiRoute === "google-ai-plan" && ctx.nativeInteractions) {
      return passInteractionsResponse(res, { ...(ctx.model ? { model: ctx.model } : {}), ...(ctx.tapWrite ? { tapWrite: ctx.tapWrite } : {}), ...(ctx.contextOverflow ? { contextOverflow: ctx.contextOverflow } : {}), ...(ctx.bodyBudget ? { bodyBudget: ctx.bodyBudget } : {}), ...(ctx.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: ctx.streamIdleTimeoutMs } : {}) });
    }
    if (ctx?.geminiRoute === "google-ai-plan") {
      return translateInteractionsResponse(res, {
        isCodeAssist: ctx.isCodeAssist ?? !ctx.frame,
        frame: ctx.frame ?? "sse",
        ...(ctx.model ? { model: ctx.model } : {}),
        ...(ctx.retryContinuation ? { retryContinuation: ctx.retryContinuation } : {}),
        ...(ctx.tapWrite ? { tapWrite: ctx.tapWrite } : {}),
        ...(ctx.contextOverflow ? { contextOverflow: ctx.contextOverflow } : {}),
        ...(ctx.bodyBudget ? { bodyBudget: ctx.bodyBudget } : {}),
        ...(ctx.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: ctx.streamIdleTimeoutMs } : {}),
      });
    }
    if (ctx?.frame) return transformPublic(res, ctx as PublicCtx);
    if (res.status >= 400) {
      // Read only: a suspension gets the marker header (so the member is blocked), the body is never rewritten.
      if (res.status !== 403 && res.status !== 412) return res;
      const [peeked, kept] = res.body ? res.body.tee() : [undefined, undefined];
      const bytes = peeked ? await readCapped(new Response(peeked), MAX_UPSTREAM_ERROR_BYTES) : new Uint8Array(0);
      const headers = new Headers(res.headers);
      if (bytes && isGeminiSuspension(res.status, bytes)) headers.set(GATEWAY_ERROR_HEADER, "upstream_suspended");
      return new Response(kept ?? null, { status: res.status, statusText: res.statusText, headers });
    }
    // Read only: the credit balances go to the state; every byte of the answer reaches the client.
    if (!res.body || !ctx?.onCredits) return res;
    return new Response(observeCredits(res.body, ctx.onCredits), { status: res.status, statusText: res.statusText, headers: res.headers });
  },
  listRequest: (cred, url): { url: string; init: RequestInit; omitAuth?: boolean } | undefined => {
    if (cred.geminiRoute === "google-ai-plan") {
      return {
        url: MODELS_DEV_CATALOG_URL,
        omitAuth: true,
        init: { method: "GET", headers: { accept: "application/json", "user-agent": GEMINI_INTERACTIONS_USER_AGENT } },
      };
    }
    if (!url.includes(`:${GEMINI_LIST_METHOD}`) || !cred.projectId) return undefined;
    // Built here, never from the caller's URL: a client query string (a key, a page size) cannot reach the upstream. A gateway read
    // (the console model check), never a client call.
    return { url: `${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, init: { method: "POST", body: availableModelsRequest(cred.projectId).body, headers: { "user-agent": geminiUserAgent("list") } } };
  },
  mapList: (body, cred) =>
    cred?.geminiRoute === "google-ai-plan"
      ? mapModelsDevGoogleCatalog(body)
      : mapAvailableModels(body),
};
