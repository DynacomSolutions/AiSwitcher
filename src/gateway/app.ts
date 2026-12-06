import { createHash } from "node:crypto";
import { Hono } from "hono";
import { ROUTE_MODEL_ALIASES } from "../identities/model-pricing.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import { exhaustedWeeklyReset, RECOVERY_MS, type AutoResetRecovery } from "./auto-reset.ts";
import { isAutoResetProvider, type AutoResetProvider } from "./auto-reset-view.ts";
import { extractToken } from "./auth.ts";
import { BodyBudget } from "./body-budget.ts";
import type { BrowserHub } from "./browser/hub.ts";
import { createPairRoutes } from "./browser/pair.ts";
import { createDeviceTokenRoutes } from "./device/app-token.ts";
import { createDevicePairRoutes } from "./device/pair.ts";
import type { ChatAuth } from "./browser/chat-auth.ts";
import { createMcpRoutes } from "./browser/mcp.ts";
import { createCallRoutes, type CallHub } from "./browser/routing.ts";
import { checkCaps, dayStartIct } from "./caps.ts";
import { GatewayCredentialError, NotRefreshableError, RefreshCooldownError, type CredentialCache } from "./credentials.ts";
import { GATEWAY_ERROR_HEADER, GATEWAY_UPSTREAM_HEADER, limitError, markGatewayError, providerError, withRetryInfo } from "./errors.ts";
import type { LedgerBuffer } from "./ledger-buffer.ts";
import { formatTraceparent, randomSpanId, type OtelExporter } from "./otel.ts";
import type { RunawayTracker } from "./runaway.ts";
import { clientFamily, sessionKeyFromBodyTailWithSource, sessionKeyFromGeminiBody, sessionKeyFromHeaders } from "./session-key.ts";
import { PROJECT_HEADER, validProjectLabel } from "../shared/project-label.ts";
import { isUploadRequest, mediaAware, rejectedUpload } from "./media-recovery.ts";
import type { GatewayMetrics } from "./metrics.ts";
import { adapterFor } from "./providers/index.ts";
import { zaiErrorEnvelope } from "./providers/zai.ts";
import type { ProviderAdapter, ProviderCredential, RequestRefusal } from "./providers/index.ts";
import { fullWindowReset, geminiMemberAvailability, genericLimitResponse, nativeLimitResponse, summariseLimit, type GeminiBlocker, type LimitCandidate } from "./native-limit.ts";
import { bounded } from "./refresh-guard.ts";
import { scanModel, skipJsonWhitespace } from "./model-scan.ts";
import { fallbackCount, Gate } from "./side-count.ts";
import { ACCOUNT_BODY_LIMIT, forwardAccount, readCapped, newAccountState, type AccountState, type CodexRedemptionGuard } from "./account.ts";
import { listAppModels, poolModels } from "./models-union.ts";
import { refusalBody, sanitiseSurfacePath, type SurfaceRefusal } from "./gemini-surface.ts";
import { parseToken } from "./tokens.ts";
import { codexRenewalEvents, firstEventOf, isModelCall, type FirstEvent, type RetryInfo } from "./overload.ts";
import { classifyGeminiError, geminiRefusalLog, isGeminiModelNotFound, isGeminiSuspension, parseCodeAssistPath, levelModelId, pickLevelModel, thinkingLevelOf, parsePublicCall, publicFrameOf, type GeminiRefusalLog, geminiFamilyOf, geminiValidationRequired, geminiQuotaExhausted, geminiQuotaModel, geminiQuotaResetAt, parseGoogleDuration } from "./gemini-wire.ts";
import { GeminiState, type GeminiHoldTiming } from "./gemini-state.ts";
import type { HoardKvClient } from "./kv-cache.ts";
import type { PoolAffinity } from "./affinity.ts";
import type { HoldShare } from "./hold-share.ts";
import { HoldSync } from "./hold-sync.ts";
import { geminiUaKind } from "./gemini-ua.ts";
import { collapseSlashes, PIN_FORWARD, routeFor, serveRoute, sideDailyLimitFromEnv, type AccountOp, type ResetCreditsCache } from "./routes.ts";
import { DEFAULT_RESERVE_PERCENT, allowedMembers, creditsCoverFullWindow, eligibleMembers, memberUsages, pickIdentity, reserveUtilisationOf, usageForModel, utilisationOf } from "./select.ts";
import type { GatewayStore } from "./store.ts";
import { verifyToken } from "./tokens.ts";

export { scanModel };
import type { ApiStyle, GatewayApp, GatewayProvider, RouteKind, UsageRow } from "./types.ts";
import { ErrorPeek, failureName, redactText, summariseUpstreamError, type UpstreamErrorSummary } from "./upstream-error.ts";
import { estimateCostWarn, hasUsageTokens, UsageTap } from "./usage.ts";
import type { ResponseMeta, UsageCounts } from "./usage.ts";
import type { ResetLogger } from "./reset-log.ts";
import { countToolErrors } from "./request-meta.ts";
import { streamUsage, type StreamFlags } from "./stream-usage.ts";
import { usageLogContentType, usageLogMethod, usageLogPath, type UsageShape } from "./usage-shape.ts";

export interface GatewayDeps {
  store: GatewayStore;
  ledger: LedgerBuffer;
  creds: Pick<CredentialCache, "get" | "refreshAfter401"> & Partial<Pick<CredentialCache, "signature" | "loggedOut" | "markBlocked">>;
  usageFor(provider: GatewayProvider, identity: string): Promise<PoolUsage | undefined>;
  /** Reads one member's usage from the source now and waits (single-flight); `usageFor` answers with it afterwards. */
  refreshUsage?(provider: GatewayProvider, identity: string): Promise<void>;
  /** The Codex recovery. `autoResets` carries it too, with the recoveries of the other providers. */
  autoReset?: AutoResetRecovery;
  /** The automatic reset recovery of each provider with a reset API. */
  autoResets?: Partial<Record<GatewayProvider, AutoResetRecovery>>;
  withCodexRedemption?: CodexRedemptionGuard;
  /** Writes one reset log row for each reset that an app sends through the account routes. Absent: no row. */
  resetLog?: ResetLogger;
  /** Encoded canonical member and reset generation pairs, in input order. */
  codexResetGenerations?(identities: readonly string[]): Promise<string[]>;
  poolMembers(provider: GatewayProvider): Promise<string[]>;
  /** Resolves an alias to the identity's canonical name. Ledger rows, metrics and alerts use the canonical name. */
  canonical?(provider: GatewayProvider, identity: string): Promise<string>;
  fetch: typeof fetch;
  now(): Date;
  metrics: GatewayMetrics;
  /** Gemini holds and credit balances that the limits read-out shows. Absent: the app keeps its own (not visible outside it). */
  geminiState?: GeminiState;
  /** Optional shared HoardDB KV client backing L2 SWR caches (Gemini live models, pinned Claude profiles, member orgs). */
  kvCache?: HoardKvClient;
  /** Optional pre-built account state (tests). */
  accountState?: AccountState;
  /** Pool session affinity (affinity.ts, docs/agents/gateway.md "Pool session affinity"). Absent, or a provider flag off: the normal pick, exactly as before. */
  affinity?: PoolAffinity;
  /**
   * Gemini holds shared by every gateway replica (hold-share.ts). Absent: each replica keeps its own holds. A table that
   * cannot be reached never stops a request: the replica keeps its own holds.
   */
  holdShare?: HoldShare;
  /**
   * One JSON line per request (app, provider, identity, status, tap status). Never carries tokens, bodies or query strings. An
   * upstream error adds the provider's own error type, code and message, cut short and redacted (upstream-error.ts). Defaults to console.info.
   */
  log?: (line: string) => void;
  /** Member accounts of a swap pool, or undefined for an unknown pool. */
  browserPoolMembers?(pool: string, provider?: string): Promise<string[] | undefined>;
  browserIdentityExists?(identity: string, provider?: string): Promise<string | undefined>;
  /** Browser relay; the agent call routes are only mounted when present. */
  browserHub?: CallHub;
  /** Resolves per-chat browser tokens for `/browser/mcp`. Without it, chat tokens get 401. */
  chat?: ChatAuth;
  /** Most request-body bytes held for replay at once across all requests. Defaults to AIS_GATEWAY_BODY_BUDGET_MB, else BODY_BUDGET_BYTES. */
  bodyBudgetBytes?: number;
  /** Side and served requests (lists, search, speech, pool-served routes) an app may make per day. Defaults to AIS_GATEWAY_SIDE_DAILY_LIMIT, else no limit (not counted at all). */
  sideDailyLimit?: number;
  /** Longest a side-count database call may take before the replica counts from memory (default 5 s). */
  sideCountTimeoutMs?: number;
  /** Told after each side-count store call whether it worked (the server turns a failure into an owner alert). */
  sideCountHealth?(ok: boolean): void;
  /** Waits `ms` or until `signal` aborts; tests inject a fake clock. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Aborts when the gateway stops, ending short waits and automatic reset probes early. */
  drainSignal?: AbortSignal;
  /** Detects runaway sessions (runaway.ts). Detection only: it never blocks, slows or refuses a request. Absent in most tests. */
  runaway?: RunawayTracker;
  /** Optional metadata-only OTLP/HTTP span exporter (otel.ts). Absent when disabled (zero overhead). */
  otel?: OtelExporter;
}

/** Side-count database calls in flight at once for the whole gateway process (all apps share one gate); the rest queue for a slot. */
const SIDE_COUNT_MAX_INFLIGHT = 4;

/** Default cap on request-body bytes buffered at one time (the rest wait, holding no memory). */
export const BODY_BUDGET_BYTES = 1024 * 1024 * 1024;

/** The budget in bytes: `AIS_GATEWAY_BODY_BUDGET_MB` when it is a positive number, else the default. */
export function bodyBudgetFromEnv(env: Record<string, string | undefined> = process.env): number {
  const mb = Number(env.AIS_GATEWAY_BODY_BUDGET_MB ?? "");
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : BODY_BUDGET_BYTES;
}

/**
 * Request bodies up to this size are buffered so they can be replayed (401 retry, failover). It matches Anthropic's own request size
 * limit (32 MB), so every request the provider accepts can fail over to another member; long agent threads with screenshots run past 8 MiB.
 */
export const REPLAY_LIMIT_BYTES = 32 * 1024 * 1024;
const AUTO_RESET_HOLD_MS = 25_000;
/** Quota errors (403) are only inspected up to this size; the same bound holds for the error summary in the request log. */
export const ERROR_PEEK_BYTES = 64 * 1024;
const CODEX_PROBE_WAIT_MS = 2_500;

/** Headers a front proxy adds that identify the client or the path to it. */
const PROXY_METADATA = new Set(["cdn-loop", "forwarded", "x-real-ip", "x-request-id", "x-client-ip", "true-client-ip"]);

const HOP_BY_HOP = ["connection", "proxy-connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "trailers", "transfer-encoding", "upgrade"];
/** Error types or codes that mean "this login is out of quota". A bare 403 (for example "insufficient permissions") is not one. */
const QUOTA_CODES = /^(insufficient_quota|rate_limit_error|rate_limit_exceeded|usage_limit_reached|quota_exceeded|billing_hard_limit_reached)$/i;

export type Body = { kind: "none" } | { kind: "buffered"; bytes: Uint8Array } | { kind: "stream"; stream: ReadableStream<Uint8Array>; /** The first bytes, for sniffing the model. */ head?: Uint8Array };

/** How much of a streamed body is read up front to find its model. */
const STREAM_HEAD_BYTES = 64 * 1024;

/** The declared Content-Length, or NaN when absent or malformed (`Number("")` would be a misleading 0). */
export function declaredLength(req: Request): number {
  const h = req.headers.get("content-length");
  return h !== null && /^\d+$/.test(h.trim()) ? Number(h) : Number.NaN;
}

export async function readBody(req: Request): Promise<Body> {
  if (!req.body) return { kind: "none" };
  const declared = declaredLength(req);
  // A declared length within the limit: let the runtime read the body natively into one buffer. Reading it chunk by
  // chunk in JS made 64 KiB garbage chunks plus a large copy per request, and under 50 concurrent 2 MB bodies the
  // collector fell behind (RSS above 1 GiB). The runtime refuses a body longer than its declared length.
  if (Number.isFinite(declared) && declared >= 0 && declared <= REPLAY_LIMIT_BYTES) {
    return { kind: "buffered", bytes: new Uint8Array(await req.arrayBuffer()) };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflow = Number.isFinite(declared) && declared > REPLAY_LIMIT_BYTES;
  while (!overflow) {
    const r = await reader.read();
    if (r.done) {
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) {
        bytes.set(c, at);
        at += c.length;
      }
      return { kind: "buffered", bytes };
    }
    chunks.push(r.value);
    size += r.value.length;
    overflow = size > REPLAY_LIMIT_BYTES;
  }
  // Too big to replay. Read a little first (when nothing is read yet) so the model can be sniffed: a quota answer for
  // a streamed body still holds the member for that model. The bytes go on unchanged.
  while (size < STREAM_HEAD_BYTES) {
    const r = await reader.read();
    if (r.done) break;
    chunks.push(r.value);
    size += r.value.length;
  }
  const headLen = Math.min(size, STREAM_HEAD_BYTES);
  const head = new Uint8Array(headLen);
  let at = 0;
  for (const c of chunks) {
    if (at >= headLen) break;
    const take = c.subarray(0, Math.min(c.length, headLen - at));
    head.set(take, at);
    at += take.length;
  }
  // Hand the read part and the rest on, byte for byte.
  return { kind: "stream", stream: chainStream(chunks, reader), head };
}

/** The already-read chunks followed by the rest of the reader, unmodified. */
export function chainStream(chunks: Uint8Array[], reader: { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(reason?: unknown): Promise<void> }): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (i < chunks.length) {
        c.enqueue(chunks[i++] as Uint8Array);
        return;
      }
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** True when the query string carries a gateway token in any spelling (raw, percent-encoded, in a name or a value). */
export function queryCarriesToken(search: string): boolean {
  const needle = "aisg_";
  const lower = search.toLowerCase();
  if (lower.includes(needle) || lower.includes("aisg%5f")) return true;
  try {
    for (const [k, v] of new URLSearchParams(search)) {
      if (k.toLowerCase().includes(needle) || v.toLowerCase().includes(needle)) return true;
    }
  } catch {
    // fall through to the lenient checks below
  }
  try {
    if (decodeURIComponent(lower).includes(needle)) return true;
  } catch {
    // A bare % is legal in practice (`?q=100%`). The raw and URLSearchParams forms above already decode leniently, so nothing is hidden.
  }
  return false;
}

/** Removes the headers a `Connection` header names, plus the fixed hop-by-hop set. */
export function stripHopByHop(headers: Headers): void {
  for (const name of (headers.get("connection") ?? "").split(",")) {
    const n = name.trim().toLowerCase();
    if (n) headers.delete(n);
  }
  for (const h of HOP_BY_HOP) headers.delete(h);
}

/** The request headers for the provider: hop-by-hop and gateway-auth headers removed, the adapter's credential headers set. */
export function upstreamHeaders(adapter: ProviderAdapter, cred: ProviderCredential, incoming: Headers): Headers {
  const headers = new Headers(incoming);
  stripHopByHop(headers);
  // `x-ais-project` is the wrapper's project label for the ledger. It stays at the gateway and never goes to a provider.
  for (const h of [...adapter.stripRequestHeaders, "host", "content-length", "accept-encoding", PROJECT_HEADER.toLowerCase()]) headers.delete(h);
  // Cloudflare (tunnel, Access) adds its own headers, including Access JWTs and client ids/secrets: none of them goes to a provider.
  // Proxy metadata (client and pod addresses, request ids, envoy/forwarding headers) stays inside too.
  for (const name of [...headers.keys()]) if (name.startsWith("cf-") || name.startsWith("x-envoy-") || name.startsWith("x-forwarded-") || PROXY_METADATA.has(name)) headers.delete(name);
  headers.set("accept-encoding", "identity");
  for (const [k, v] of Object.entries(adapter.authHeaders(cred, incoming))) headers.set(k, v);
  return headers;
}

/** Reads at most `cap` bytes of a response body; the response is re-created unchanged. */
export async function peek(res: Response, cap: number, signal?: AbortSignal, preserveOnStop = false): Promise<{ bytes: Uint8Array; whole: boolean; res: Response }> {
  if (!res.body) return { bytes: new Uint8Array(0), whole: true, res };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let whole = false;
  let pending: ReturnType<typeof reader.read> | undefined;
  try {
    while (size <= cap) {
      const read = () => pending = reader.read();
      const r = signal ? await untilStopped(signal, read) : await read();
      pending = undefined;
      if (r.done) {
        whole = true;
        break;
      }
      chunks.push(r.value);
      size += r.value.length;
    }
  } catch (err) {
    if (!preserveOnStop || !signal?.aborted) {
      void reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const bytes = new Uint8Array(Math.min(cap, size));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.length;
  }
  const body = whole ? bytes : chainStream(chunks, {
    read() {
      const next = pending ?? reader.read();
      pending = undefined;
      return next;
    },
    cancel: (reason) => reader.cancel(reason),
  });
  const out = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  return { bytes, whole, res: out };
}

/** Stop waiting even when a fetch or another dependency ignores cancellation. */
async function untilStopped<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const stop = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([stop, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Reads the start of an event-stream answer until its first event is known, at most `cap` bytes. A normal stream is
 * decided on its first `event:` line, so it flows on without delay. The response is re-created with every byte read
 * put back in front of the rest of the body.
 */
export async function peekFirstEvent(res: Response, cap: number, signal?: AbortSignal, codexRenewal = false): Promise<{ first: FirstEvent; res: Response }> {
  if (!res.body) return { first: { state: codexRenewal ? "pending" : "pass" }, res };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  const readRenewal = codexRenewal ? codexRenewalEvents() : undefined;
  let size = 0;
  let first: FirstEvent = { state: "pending" };
  try {
    while (first.state === "pending" && (readRenewal ? size < cap : size <= cap)) {
      const r = signal ? await untilStopped(signal, () => reader.read()) : await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      if (readRenewal) {
        first = readRenewal(r.value.subarray(0, cap - size));
        size += r.value.length;
        continue;
      }
      size += r.value.length;
      const all = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) {
        all.set(chunk, at);
        at += chunk.length;
      }
      first = firstEventOf(all);
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  if (!readRenewal && first.state === "pending") first = { state: "pass" };
  return { first, res: new Response(chainStream(chunks, reader), { status: res.status, statusText: res.statusText, headers: res.headers }) };
}

export function isQuotaBody(bytes: Uint8Array): boolean {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
    const top = obj(parsed);
    const err = obj(top.error);
    return [top.type, top.code, err.type, err.code].some((v) => typeof v === "string" && QUOTA_CODES.test(v));
  } catch {
    return false;
  }
}

/** True only for an explicit subscription-usage exhaustion signal, not a transient rate-limit code. */
function isSubscriptionUsageError(type: string | undefined, code: string | undefined, message: string | undefined): boolean {
  if (type && /^(insufficient_quota|usage_limit_reached|quota_exceeded|billing_hard_limit_reached)$/i.test(type)) return true;
  if (code && /^(insufficient_quota|usage_limit_reached|quota_exceeded|billing_hard_limit_reached)$/i.test(code)) return true;
  return message !== undefined && /(?:you['’]ve hit your .{0,40}limit|usage limit (?:reached|exhausted)|subscription (?:usage )?limit (?:reached|exhausted))/i.test(message);
}

function subscriptionResetAt(bytes: Uint8Array): number | undefined {
  try {
    const top = JSON.parse(new TextDecoder().decode(bytes)) as { resets_at?: unknown; error?: { resets_at?: unknown }; response?: { error?: { resets_at?: unknown } } };
    const value = top.error?.resets_at ?? top.response?.error?.resets_at ?? top.resets_at;
    const reset = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    return Number.isFinite(reset) && reset > 0 ? Math.floor(reset) : geminiQuotaResetAt(bytes, Date.now());
  } catch { return undefined; }
}

function isSubscriptionUsageBody(bytes: Uint8Array): boolean {
  if (geminiQuotaExhausted(bytes)) return true;
  try {
    const top = JSON.parse(new TextDecoder().decode(bytes)) as { type?: unknown; code?: unknown; message?: unknown; error?: { type?: unknown; code?: unknown; message?: unknown } };
    const error = top.error;
    return isSubscriptionUsageError(
      typeof error?.type === "string" ? error.type : typeof error?.code === "string" ? error.code : typeof top.type === "string" ? top.type : typeof top.code === "string" ? top.code : undefined,
      typeof error?.code === "string" ? error.code : typeof top.code === "string" ? top.code : undefined,
      typeof error?.message === "string" ? error.message : typeof top.message === "string" ? top.message : typeof top.error === "string" ? top.error : undefined,
    );
  } catch {
    return false;
  }
}

/** Codex's subscription error is distinct from billing, throttling and the gateway's own 429. */
function isCodexSubscription429(bytes: Uint8Array): boolean {
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { type?: unknown; code?: unknown; message?: unknown; error?: { type?: unknown; code?: unknown; message?: unknown } | string } | null;
    const error = typeof body?.error === "object" ? body.error : undefined;
    const code = [error?.type, error?.code, body?.type, body?.code];
    if (code.includes("usage_limit_reached")) return true;
    const message = error?.message ?? body?.message ?? body?.error;
    return typeof message === "string" && /(?:subscription (?:usage )?limit (?:reached|exhausted)|(?:reached|hit) (?:your |the )?subscription (?:usage )?limit)/i.test(message);
  } catch {
    return false;
  }
}

/** A streamed body's model, when its JSON names `model` before the head ends (Claude Code sends it first). */
const HEAD_MODEL = /^\s*\{\s*"model"\s*:\s*"([A-Za-z0-9._:\[\]\/-]{1,200})"/;

function requestModel(body: Body): string | undefined {
  if (body.kind === "stream") {
    if (!body.head) return undefined;
    return HEAD_MODEL.exec(new TextDecoder().decode(body.head))?.[1];
  }
  if (body.kind !== "buffered") return undefined;
  const start = skipJsonWhitespace(body.bytes, 0);
  if (body.bytes[start] !== 0x7b) return undefined;
  const scanned = scanModel(body.bytes, start);
  if (scanned.ok) return scanned.model;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body.bytes));
    const m = typeof parsed === "object" && parsed !== null ? (parsed as { model?: unknown }).model : undefined;
    return typeof m === "string" ? m : undefined;
  } catch {
    return undefined;
  }
}

function guessStyle(path: string): ApiStyle {
  return /\/messages(\/|$)/.test(path) ? "anthropic" : "openai";
}

/** The error shape for a request before auth: the app's own style when the path names a known app, else a guess from the path (OpenAI by default). */
export async function styleForPath(deps: Pick<GatewayDeps, "store">, pathname: string): Promise<ApiStyle> {
  const slash = pathname.indexOf("/", 1);
  const name = decodeSegment(pathname.slice(1, slash === -1 ? undefined : slash));
  try {
    const found = name ? await deps.store.getApp(name) : undefined;
    if (found) return found.style;
  } catch {
    // fall through to the guess
  }
  return guessStyle(pathname);
}

function defaultLog(line: string): void {
  console.info(line);
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // already closed
  }
}

/** The upstream's own id for the request, from its response headers, for the stream error log line. */
function upstreamRequestId(h: Headers): string | undefined {
  for (const name of ["x-request-id", "request-id", "openai-request-id", "x-oai-request-id"]) {
    const v = h.get(name);
    if (v) return redactText(v, 80);
  }
  return undefined;
}

/** Set on every response the gateway app itself produces. A 5xx without it came from an edge in front (for example "no healthy upstream" during a restart). */
export const GATEWAY_MARK_HEADER = "x-ais-gateway";
const ZERO_USAGE_DIAGNOSTIC_WINDOW_MS = 10 * 60_000;
const ZERO_USAGE_DIAGNOSTIC_MAX_KEYS = 256;

/** Marks `res` as gateway-made; returns a copy when the headers are immutable. */
export function markGatewayResponse(res: Response): Response {
  try {
    res.headers.set(GATEWAY_MARK_HEADER, "1");
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set(GATEWAY_MARK_HEADER, "1");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function createGatewayApp(deps: GatewayDeps): Hono {
  const hono = new Hono();
  hono.use("*", async (c, next) => {
    await next();
    c.res = markGatewayResponse(c.res);
  });
  const log = deps.log ?? defaultLog;
  const zeroUsageDiagnosticUntil = new Map<string, number>();
  const allowZeroUsageDiagnostic = (app: GatewayApp): boolean => {
    const key = `${app.provider}:${app.name}`;
    const now = deps.now().getTime();
    if ((zeroUsageDiagnosticUntil.get(key) ?? -Infinity) > now) return false;
    if (zeroUsageDiagnosticUntil.size === ZERO_USAGE_DIAGNOSTIC_MAX_KEYS) {
      for (const [name, until] of zeroUsageDiagnosticUntil) {
        if (until <= now) zeroUsageDiagnosticUntil.delete(name);
      }
      if (zeroUsageDiagnosticUntil.size === ZERO_USAGE_DIAGNOSTIC_MAX_KEYS) return false;
    }
    zeroUsageDiagnosticUntil.set(key, now + ZERO_USAGE_DIAGNOSTIC_WINDOW_MS);
    return true;
  };
  const budget = new BodyBudget(deps.bodyBudgetBytes ?? bodyBudgetFromEnv(), (n) => deps.metrics.bodyBudgetWaiting?.(n));
  const exhausted = new Map<string, number>();
  /** Provider-confirmed subscription exhaustion, keyed by member and (when needed) requested model scope. */
  const provenQuota = new Map<string, number>();
  const resetCredits: ResetCreditsCache = {};
  const accountState = deps.accountState ?? newAccountState(deps.kvCache);
  const sideGate = new Gate(SIDE_COUNT_MAX_INFLIGHT);
  const codexProbeGate = new Gate(1);
  const sideCounts = new Map<string, number>(); // fallback only, while the store is down
  /** Short holds (burst 429, credential failures) by member key; quota exhaustion has no entry. */
  const holds = new Map<string, Hold>();
  const geminiQuotaChecks = new Map<string, Promise<void>>();
  /** Quota holds (proven exhaustion, model-scoped): the time from which one request may probe the member again, by hold key. */
  const probes = new Map<string, number>();
  /** The claimed full-pool probes of this replica that run now, by claim key. A follower waits on one. */
  const fullPoolFlights = new Map<string, FullPoolFlight>();
  const geminiState = deps.geminiState ?? new GeminiState(undefined, deps.kvCache);
  const geminiHoldSync = deps.holdShare && new HoldSync({
    provider: "gemini",
    share: deps.holdShare,
    now: () => deps.now().getTime(),
    exhausted,
    keep: (key) => holds.get(key)?.kind === "cred" || Boolean(holds.get(key)?.false429?.trial), // a local credential hold or active false-429 trial is never replaced or dropped
    apply: (h, until) => {
      const existing = holds.get(h.key);
      if (existing?.false429?.trial) return;
      exhausted.set(h.key, until);
      if (h.kind === "rate") {
        provenQuota.delete(h.key);
        holds.set(h.key, existing?.false429 ? { kind: "burst", long: false, false429: existing.false429 } : { kind: "burst", long: false });
      } else {
        provenQuota.set(h.key, until);
        holds.delete(h.key);
        probes.set(h.key, deps.now().getTime() + QUOTA_PROBE_INTERVAL_MS); // another replica probes; this one waits its turn
      }
      geminiState.setHold(memberOfHoldKey("gemini", h.key), { kind: h.kind, until, reason: h.reason, ...(h.family !== undefined ? { family: h.family } : {}) });
    },
    drop: (key) => {
      exhausted.delete(key);
      provenQuota.delete(key);
      holds.delete(key);
      probes.delete(key);
      geminiState.dropHold(memberOfHoldKey("gemini", key), familyOfHoldKey("gemini", key));
    },
    onError: (op) => deps.metrics.holdShareError?.(op),
  });
  const handle = (req: Request): Promise<Response> =>
    proxy(req, deps, log, budget, exhausted, provenQuota, holds, probes, fullPoolFlights, resetCredits, sideCounts, sideGate, codexProbeGate, accountState, geminiState, geminiQuotaChecks, allowZeroUsageDiagnostic, geminiHoldSync)
      .then(withRetryInfo)
      .catch(async () => providerError(await styleForPath(deps, new URL(req.url).pathname), 500, "internal error while handling the request", "internal_error"));
  // Before the catch-all proxy routes: "browser" is not an app name.
  const browserDeps = { store: deps.store, now: deps.now, metrics: deps.metrics, ...(deps.browserPoolMembers ? { browserPoolMembers: deps.browserPoolMembers } : {}), ...(deps.browserIdentityExists ? { browserIdentityExists: deps.browserIdentityExists } : {}) };
  const chatDeps = deps.chat ? { chat: deps.chat } : {};
  hono.route("/browser", createPairRoutes(browserDeps));
  if (deps.browserHub) {
    hono.route("/browser", createCallRoutes({ ...browserDeps, hub: deps.browserHub }));
    hono.route("/browser", createMcpRoutes({ ...browserDeps, ...chatDeps, hub: deps.browserHub }));
  }
  // Device pairing (remote mode) and app tokens for paired devices: "api" is not an app name.
  const deviceDeps = { store: deps.store, now: deps.now, metrics: deps.metrics };
  hono.route("/api", createDevicePairRoutes(deviceDeps));
  hono.route("/api", createDeviceTokenRoutes(deviceDeps));
  hono.all("/:app", (c) => handle(c.req.raw));
  hono.all("/:app/*", (c) => handle(c.req.raw));
  return hono;
}

async function proxy(req: Request, deps: GatewayDeps, log: (line: string) => void, budget: BodyBudget, exhausted: Map<string, number>, provenQuota: Map<string, number>, holds: Map<string, Hold>, probes: Map<string, number>, fullPoolFlights: Map<string, FullPoolFlight>, resetCredits: ResetCreditsCache, sideCounts: Map<string, number>, sideGate: Gate, codexProbeGate: Gate, accountState: AccountState, geminiState: GeminiState, geminiQuotaChecks: Map<string, Promise<void>>, allowZeroUsageDiagnostic: (app: GatewayApp) => boolean, holdSync?: HoldSync): Promise<Response> {
  const started = performance.now();
  const startedWallMs = deps.now().getTime();
  const url = new URL(req.url);
  const slash = url.pathname.indexOf("/", 1);
  const appName = decodeSegment(url.pathname.slice(1, slash === -1 ? undefined : slash));
  // Repeated slashes are collapsed once, here: every rule below and the path sent upstream see the same path.
  const rest = slash === -1 ? "" : collapseSlashes(url.pathname.slice(slash));

  let found: GatewayApp | undefined;
  try {
    found = appName ? await deps.store.getApp(appName) : undefined;
  } catch {
    deps.metrics.authFailure("auth-error");
    return providerError(guessStyle(url.pathname), 502, "gateway store unavailable", "store_unavailable");
  }
  if (!found) {
    deps.metrics.authFailure("unknown-app");
    return providerError(guessStyle(url.pathname), 404, "no app of this name", "unknown_app");
  }
  const app: GatewayApp = found;
  // The style of this request is the app's style. A zai app of either style is a plain proxy to its own Z.AI base: the
  // request path never picks the upstream (owner rule: the gateway is a proxy to the original APIs, not a custom harness).
  const style = app.style;
  const adapter = adapterFor(app.provider);

  // A Gemini SDK may send its key as `?key=`. For a Gemini app that one parameter is read as a gateway token candidate and removed, so
  // it never reaches the log, the model path or the upstream. Every other query that carries a token is still refused.
  let queryKey: string | undefined;
  if (app.provider === "gemini" && url.searchParams.has("key")) {
    queryKey = url.searchParams.get("key") ?? undefined;
    url.searchParams.delete("key");
  }
  const token = queryCarriesToken(url.search) ? undefined : (extractToken(req, app.name) ?? (queryKey !== undefined && parseToken(queryKey) !== undefined ? queryKey : undefined));
  let valid = false;
  if (token) {
    try {
      valid = await verifyToken(deps.store, app.name, token, deps.now());
    } catch {
      deps.metrics.authFailure("auth-error", app.name);
      return providerError(style, 502, "gateway store unavailable", "store_unavailable");
    }
  }
  if (!valid) {
    deps.metrics.authFailure("bad-token", app.name);
    return providerError(style, 401, "invalid or missing gateway token", "bad_token");
  }

  const canon = async (name: string): Promise<string> => {
    try {
      return (await deps.canonical?.(app.provider, name)) ?? name;
    } catch {
      return name;
    }
  };
  const identityForRow = app.target.kind === "pin" ? await canon(app.target.identity) : "-";
  const trace = deps.otel?.startRequest(req.headers.get("traceparent"));
  let otelRouteKind = "model";
  // The client's own session id and tool family: a header read now, the body tail once the body is read.
  let sessionKey: string | undefined = sessionKeyFromHeaders(req.headers);
  /** True when the id came from a body `prompt_cache_key`: a client-chosen key that may be one value per user or project. Pool affinity ignores it (except for Codex). */
  let sessionKeyIsCacheKey = false;
  /** True when the id was an escaped `session_id` inside message text (not the client's own field). Pool affinity ignores it. */
  let sessionKeyIsQuoted = false;
  const client = clientFamily(req.headers.get("user-agent"));
  // The project `org/repo` of the working folder, sent by the wrappers. Shape-checked: anything else is dropped. Never logged.
  const project = validProjectLabel(req.headers.get(PROJECT_HEADER));
  let recorded = false;
  /** Gemini only: the Code Assist method and what the last upstream call used (the User-Agent kind and the host), the login's project (never logged) and what Google said. */
  const geminiCall: { method?: string; ua?: string; host?: "daily"; project?: string; google?: GeminiRefusalLog } = {};
  /** Milliseconds from the request's arrival to the first upstream body byte; set once by the response pump. */
  let ttfbMs: number | undefined;
  /** `tool_result` blocks with `is_error: true` in the last message of the request body (Anthropic Messages only). */
  let toolErrors: number | undefined;
  /** True once an upload answer was read ahead (`peek`): its bytes reach the pump late, so it has no TTFB. */
  let peekedUpload = false;
  /** Route kind recorded on the ledger row. Defaults to "side" until the route is classified in `run`. */
  let routeKind: RouteKind = "side";
  /** True for a meta request (see `record`). Starts true: a refusal before the route is classified is not an agent turn. */
  let metaCall = true;
  let tapDiagnostic: (StreamFlags & { upstreamContentType: string; responseShape: UsageShape }) | undefined;
  /** Gemini request log fields: the Code Assist method, the model id, the User-Agent kind and the host of the last call. None of them is secret. */
  const geminiLogFields = (): Record<string, string> => ({ ...(geminiCall.method ? { method: geminiCall.method } : {}), ...(model !== undefined ? { model } : {}), ...(geminiCall.ua ? { ua: geminiCall.ua } : {}), ...(geminiCall.host ? { host: geminiCall.host } : {}) });
  // Owner rule (6 Dec 2026): a Z.ai or Kimi ledger row never shows a Claude label (`claude-*`, or a bare sonnet, opus or haiku alias). No Claude
  // model runs on these routes. When the answer names no model, or echoes a Claude name, `model` is the model the route serves; this holds for
  // error and refused rows too. The client's own name stays in `requested_model`. Every name is still accepted and forwarded unchanged.
  const servedModel = (answered: string | undefined, requested: string | undefined): string | undefined => {
    const name = answered ?? requested;
    const target = app.provider === "zai" || app.provider === "kimi" ? ROUTE_MODEL_ALIASES[app.provider]?.claude : undefined;
    if (name === undefined || target === undefined) return name;
    const claudeLabel = (m: string): boolean => /^(?:claude-|(?:opus|sonnet|haiku)(?:-|$))/.test(m.trim().toLowerCase());
    if (answered !== undefined && !claudeLabel(answered)) return answered;
    return claudeLabel(name) ? target : name;
  };
  const record = (identity: string, status: string, httpStatus: number, counts: UsageCounts | undefined, streamed: boolean, tap?: string, model?: string, reason?: string, upstream?: UpstreamErrorSummary, meta?: ResponseMeta): void => {
    if (recorded) return;
    recorded = true;
    const latencyMs = Math.round(performance.now() - started);
    // Owner rule (5 Dec 2026): only a model call that serves an agent turn is `inference`. A model list, a usage or limit read, a token or
    // profile read, a catalogue read and a refused path are `meta`: no session key, no ledger row, no session or Console session count. A meta call that the
    // provider billed in tokens (an embedding, for example) still writes its row, without a session key, so real spend stays complete.
    const inference = !metaCall;
    const c = counts ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const cost = counts ? estimateCostWarn(app.provider, { ...counts, model: counts.model ?? model }, log) : undefined;
    const row: UsageRow = {
      ts: deps.now().toISOString(),
      app: app.name,
      provider: app.provider,
      identity,
      ...(servedModel(c.model, model) ? { model: servedModel(c.model, model) } : {}),
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      ...(counts?.reasoningTokens !== undefined ? { reasoningTokens: counts.reasoningTokens } : {}),
      cacheReadTokens: c.cacheReadTokens,
      cacheWriteTokens: c.cacheWriteTokens,
      ...(cost !== undefined ? { estCostUsd: cost } : {}),
      status,
      httpStatus,
      latencyMs,
      streamed,
      ...(inference && sessionKey ? { sessionKey } : {}),
      ...(client ? { client } : {}),
      ...(project ? { project } : {}),
      ...(ttfbMs !== undefined ? { ttfbMs } : {}),
      ...(meta?.stopReason ? { stopReason: meta.stopReason } : {}),
      ...(meta ? { toolCalls: meta.toolCalls, ...(meta.toolNames.length > 0 ? { toolNames: meta.toolNames } : {}) } : {}),
      // Only a served request counts its tool errors: a client resends the same body after a refusal or a failure.
      ...(status === "ok" && toolErrors !== undefined ? { toolErrors } : {}),
      routeKind,
      // `model` above is the served model (the upstream's own word); the name the client asked for stays apart.
      ...(model ? { requestedModel: model } : {}),
    };
    // The TTFB and tool metrics take served requests only, so error bodies and client retries do not skew them.
    const served = status === "ok";
    try {
      if (inference || hasUsageTokens(c)) deps.ledger.push(row);
      if (!inference) deps.metrics.metaRequest?.(app.name, app.provider, otelRouteKind === "model" ? "other" : otelRouteKind);
      deps.metrics.request({ app: app.name, provider: app.provider, identity, status, httpStatus, latencyMs, ...(counts ? { tokens: c } : {}), ...(served ? { ...(row.model ? { model: row.model } : {}), ...(ttfbMs !== undefined ? { ttfbMs } : {}), ...(meta ? { toolCalls: meta.toolCalls } : {}), ...(toolErrors ? { toolErrors } : {}) } : {}) });
      // An answer of 400 or more also names the method and the path of the request (never its query: that can hold a token).
      // A Gemini call keeps `method` for its Code Assist method (`geminiLogFields`), so it adds the path only.
      // A served model-route request must carry a tap result. "absent" says it never reached the tap, so a silent drop shows in the log and the metric.
      // A client abort or a stream error inside a 200 answer is no tap miss: the answer was cut, so it logs and counts "aborted". A Gemini countTokens call runs no model and has no usage.
      const tapExpected = !metaCall && routeKind === "model" && httpStatus < 400;
      const cut = status === "client_aborted" || status === "stream_error";
      const loggedTap = tapExpected ? (cut ? "aborted" : (tap ?? "absent")) : tap;
      const diagnostic = tapDiagnostic;
      if (tapExpected) deps.metrics.usageTap?.({ app: app.name, provider: app.provider, result: loggedTap ?? "absent", ...(diagnostic && loggedTap !== "ok" ? { format: diagnostic.responseShape.format } : {}) });
      const loggedUpstream = upstream && (app.provider === "gemini" ? { code: String(httpStatus) } : upstream);
      const pathFields = diagnostic
        ? { method: usageLogMethod(req.method), path: `/${app.name}${app.provider === "gemini" ? sanitiseSurfacePath(rest) : usageLogPath(rest)}` }
        : httpStatus >= 400
          ? { ...(app.provider !== "gemini" ? { method: req.method } : {}), path: app.provider === "gemini" ? `/${app.name}${sanitiseSurfacePath(rest)}` : url.pathname }
          : {};
      log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity, kind: inference ? "inference" : "meta", ...(app.provider === "gemini" && !diagnostic ? geminiLogFields() : {}), status, http: httpStatus, ...pathFields, ...diagnostic, ...(loggedTap ? { tap: loggedTap } : {}), ...(reason ? { reason } : {}), ...(loggedUpstream ? { upstream: loggedUpstream } : {}), ...(geminiCall.google && httpStatus >= 400 ? { google: geminiCall.google } : {}) }));
      // Detection only. One JSON line when a session starts to run away: its key and identity, never any content.
      const runaway = !inference ? undefined : deps.runaway?.observe({ sessionKey, provider: app.provider, app: app.name, identity, tokens: c.inputTokens + c.outputTokens + c.cacheWriteTokens, toolErrors, served });
      if (runaway) {
        const fingerprint = createHash("sha256").update(runaway.sessionKey).digest("hex").slice(0, 12);
        log(JSON.stringify({
          event: "runaway_session",
          session: fingerprint,
          app: runaway.app,
          provider: runaway.provider,
          identity: runaway.identity,
          reasons: runaway.reasons,
          requests: runaway.requests,
          tokens: runaway.tokens,
          toolErrorStreak: runaway.toolErrorStreak,
          windowSeconds: runaway.windowSeconds,
        }));
      }
      if (trace && deps.otel) {
        deps.otel.recordRootSpan({
          traceId: trace.traceId,
          spanId: trace.rootSpanId,
          ...(trace.parentSpanId !== undefined ? { parentSpanId: trace.parentSpanId } : {}),
          startTimeMs: startedWallMs,
          endTimeMs: startedWallMs + Math.max(0, performance.now() - started),
          provider: app.provider,
          ...(row.model !== undefined ? { model: row.model } : {}),
          app: app.name,
          identity,
          routeKind: otelRouteKind,
          httpStatus,
          status,
          ...(reason !== undefined ? { reason } : {}),
          ...(counts ? { usage: { inputTokens: c.inputTokens, outputTokens: c.outputTokens, cacheReadTokens: c.cacheReadTokens, cacheWriteTokens: c.cacheWriteTokens } } : {}),
        });
      }
    } catch {
      // Observation must never affect the response.
    }
  };
  const reject = (status: number, message: string, identity = identityForRow, model?: string, reason?: string, slug?: string): Response => {
    record(identity, "rejected", status, undefined, false, undefined, model, reason);
    return providerError(style, status, message, slug ?? (reason ?? "rejected").replace(/[^a-z0-9_-]+/gi, "_"));
  };
  /**
   * A refusal of the Gemini surface (gemini-surface.ts): a Google-shaped body with the family, the reason slug, a sentence and the
   * sanitised path. Never a bare status. The request log line and the body hold the sanitised path only (no query, no ids).
   */
  const refuseSurface = (r: SurfaceRefusal, status: number = r.status): Response => {
    record(identityForRow, "rejected", status, undefined, false, undefined, undefined, `refused_${r.family}`);
    return new Response(JSON.stringify(refusalBody({ ...r, status: status as 403 | 404 }, req.method, app.name, rest)), { status, headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: r.slug } });
  };

  let identity = identityForRow;
  let model: string | undefined;
  /** The listed level id of a public Gemini call, when it differs from the path model. */
  let publicModel: string | undefined;
  const ctrl = new AbortController();
  const shortWaitDrained = new Error("gateway drained during a short hold");
  let shortWaitUsed = false;
  const checkShortWaitDrain = (): void => {
    if (shortWaitUsed && deps.drainSignal?.aborted) throw shortWaitDrained;
  };
  const onAbort = (): void => ctrl.abort();
  req.signal.addEventListener("abort", onAbort, { once: true });
  if (req.signal.aborted) ctrl.abort(); // already gone: the listener will never fire
  let releaseBody: (() => void) | undefined;
  let releaseAutoReset: (() => void) | undefined;
  let releaseCodexProbe: (() => void) | undefined;
  let releaseGeminiTrial: ((accepted?: boolean) => void) | undefined;
  /** The full-pool probe this request claimed. Its wait is set in `finally` unless the probe settled it first. */
  let fullPoolProbeKey: string | undefined;
  let fullPoolFlight: FullPoolFlight | undefined;
  /** Ends the probe's flight: a follower that waits on it selects again. Leaves a newer flight of the same key alone. */
  const settleFullPoolFlight = (): void => {
    const flight = fullPoolFlight;
    fullPoolFlight = undefined;
    if (flight === undefined) return;
    if (fullPoolFlights.get(flight.key) === flight) fullPoolFlights.delete(flight.key);
    flight.settle();
  };
  const clearFullPoolProbe = (): void => {
    if (fullPoolProbeKey !== undefined) probes.delete(fullPoolProbeKey);
    fullPoolProbeKey = undefined;
    settleFullPoolFlight();
  };
  const holdFullPoolProbe = (): void => {
    if (fullPoolProbeKey !== undefined) probes.set(fullPoolProbeKey, deps.now().getTime() + QUOTA_PROBE_INTERVAL_MS);
    fullPoolProbeKey = undefined;
    settleFullPoolFlight();
  };
  try {
    return await run();
  } catch (err) {
    // Anything unexpected after auth: one ledger row and the app's own error shape, never the cause.
    req.signal.removeEventListener("abort", onAbort);
    if (req.signal.aborted || ctrl.signal.aborted) {
      record(identity, "client_aborted", 499, undefined, false, undefined, model);
      return new Response(null, { status: 499 });
    }
    if (err === shortWaitDrained) {
      record(identity, "rejected", 503, undefined, false, undefined, model, "hold_drained");
      return providerError(style, 503, "gateway is draining", "hold_drained");
    }
    record(identity, "error", 500, undefined, false, undefined, model);
    return providerError(style, 500, "internal error while handling the request", "internal_error");
  } finally {
    // Any end without a settled probe (a refusal, a 5xx answer, a timeout, a client that left) starts the wait.
    holdFullPoolProbe();
    releaseAutoReset?.();
    releaseCodexProbe?.();
    releaseGeminiTrial?.();
    releaseBody?.();
  }

  async function run(): Promise<Response> {
  if (!pathAllowed(rest, style) && app.provider === "gemini") return refuseSurface({ status: 404, family: "unknown", slug: "path_not_allowed", reason: "Encoded slashes and dot segments are not allowed in the path." });
  if (!pathAllowed(rest, style)) {
    otelRouteKind = "deny";
    return reject(400, "encoded slashes and dot segments are not allowed in the path", identityForRow, undefined, undefined, "path_not_allowed");
  }
  let route = routeFor(app.provider, style, req.method, rest);
  // ChatGPT account paths a codex client asks for under /backend-api (plugins and the like): never forwarded with a login.
  if (route?.kind === "deny" && route.refusal) {
    otelRouteKind = "deny";
    return refuseSurface(route.refusal);
  }
  if (route?.kind === "deny") {
    otelRouteKind = "deny";
    return reject(route.status, "this path is not available through the gateway", identityForRow, undefined, undefined, "path_denied");
  }
  // A pinned app has one identity, so a pool-served answer (usage, reset credits) is replaced by the provider's own for that identity.
  if (route?.kind === "serve" && app.target.kind === "pin" && PIN_FORWARD[route.name]) route = { kind: "account", op: "forward", url: PIN_FORWARD[route.name] as string };
  /** A list, search or speech call is not a model call: no model allowlist, and its upstream errors never touch logins or the pool. */
  const side = route?.kind === "upstream" && route.side;
  /**
   * A Gemini Code Assist call (`POST /v1internal:<method>`): a pass-through on the model path, so
   * every method gets the pool behaviour (the member pick, the refresh after a 401, the hold and the failover after a limit answer).
   */
  const geminiPost = app.provider === "gemini" && route === undefined && req.method.toUpperCase() === "POST";
  /** A public model call (`/v1beta/models/<m>:<method>`): it takes the same model path as a Code Assist call, with its body and answer converted by the adapter. */
  const publicCall = geminiPost ? parsePublicCall(rest) : undefined;
  const codeAssist = geminiPost ? (parseCodeAssistPath(rest) ?? (publicCall ? { method: publicCall.method, model: true } : undefined)) : undefined;
  if (codeAssist) geminiCall.method = codeAssist.method;
  /** A Code Assist call that runs no model (loadCodeAssist, fetchAvailableModels, ...): no model allowlist, no daily token cap, and a ledger row with the status only. */
  const plainCall = codeAssist !== undefined && !codeAssist.model;
  // Classify uploads for accounting. The pass-through still checks the provider's file status.
  const fileUpload = mediaAware(app.provider) && isUploadRequest(req.method, rest);
  routeKind =
    route?.kind === "account" || route?.kind === "serve"
      ? "account"
      : side || plainCall
        ? "side"
        : isModelCall(req.method, rest) || (req.method.toUpperCase() === "POST" && adapter.modelFromPath?.(rest) !== undefined)
          ? "model"
          : "side";
  // Only a route that is not a list, probe, account or served call is an agent turn (an unknown POST path is treated as one: it may be a model call).
  metaCall = route?.kind === "account" || route?.kind === "serve" || side || plainCall || fileUpload || /\/count_tokens\/?$/.test(rest) || codeAssist?.method === "countTokens" || req.method.toUpperCase() === "GET" || req.method.toUpperCase() === "HEAD";
  // Unknown POST paths stay inference (they may be model calls). An unknown GET or HEAD, a count call and a probe are meta.
  if (!metaCall && routeKind === "side") routeKind = "model";
  otelRouteKind = route?.kind === "account"
    ? "account"
    : route?.kind === "serve"
      ? "serve"
      : route?.kind === "upstream" && route.models !== undefined
        ? "models_list"
        : side || fileUpload
          ? "side"
          : plainCall
            ? "plain"
            : "model";
  /**
   * Side and served calls are counted per app and day, apart from tokens, in the gateway's shared store (so the limit holds across
   * replicas and restarts). If the store cannot answer in time the count falls back to this replica's memory, the failure is
   * counted and raised as an owner alert, and the request goes on.
   */
  const sideLimit = deps.sideDailyLimit ?? sideDailyLimitFromEnv();
  // The app-style read is not a side call and is never capped: a client must always be able to learn its own style.
  const appStyleRead = route?.kind === "serve" && route.name === "app-style";
  if (sideLimit !== undefined && !appStyleRead && (side || route?.kind === "serve" || (route?.kind === "account" && route.count !== false))) {
    const day = new Date(dayStartIct(deps.now()).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    let n: number | undefined;
    // At most SIDE_COUNT_MAX_INFLIGHT store calls run at once. The others queue for a slot inside the same time limit as the call itself:
    // waiting for the gate is normal load, not a failure. Only a database error or running out of time falls back to memory (and alerts).
    const limitMs = deps.sideCountTimeoutMs ?? 5_000;
    const deadline = Date.now() + limitMs;
    const release = await sideGate.acquire(limitMs, ctrl.signal);
    // A client that left while waiting is neither counted nor given a slot.
    if (ctrl.signal.aborted || req.signal.aborted) {
      release?.(); // the abort may have landed after a slot was granted: hand it on, never leak it
      throw new DOMException("aborted", "AbortError");
    }
    if (release) {
      const abort = new AbortController();
      const query = deps.store.bumpSideCount(app.name, day, abort.signal);
      // The slot is freed when the call ends, however late; a write that lands after the timeout is not used for the limit.
      query.then(release, release);
      try {
        n = await bounded(query, Math.max(1, deadline - Date.now()), "side count");
        deps.sideCountHealth?.(true);
      } catch {
        abort.abort();
        n = undefined;
      }
    }
    if (n === undefined) {
      deps.metrics.failOpen(app.name, "side_count_failed");
      deps.sideCountHealth?.(false);
      n = fallbackCount(sideCounts, app.name, day);
    }
    if (n > sideLimit) {
      deps.metrics.rejection(app.name, "daily_cap");
      return reject(429, "daily limit for list, search and speech calls reached", identityForRow, undefined, "side_daily_cap");
    }
  }
  /** An app's model list: the union over its allowed members, see models-union.ts. A pin is a one-member pool. Listing consumes no quota, so it answers before any reserve pick. */
  const modelsList = route?.kind === "upstream" && route.models !== undefined ? route : undefined;
  if (route?.kind === "serve" || route?.kind === "account" || modelsList) {
    // Answered from the gateway's own pool state, or forwarded to the provider's account API with the member's login (no token rows). The daily cap still applies.
    if (app.dailyTokens !== undefined && !appStyleRead) {
      let usedNow = 0;
      try {
        usedNow = await deps.store.usageSince(app.name, dayStartIct(deps.now()));
      } catch {
        deps.metrics.failOpen(app.name, "cap_check_failed");
      }
      if (usedNow >= app.dailyTokens) {
        deps.metrics.rejection(app.name, "daily_cap");
        return reject(429, "daily token cap reached", identityForRow, undefined, "daily_cap");
      }
    }
    if (route?.kind === "account") {
      let bytes: Uint8Array | undefined;
      if (req.body) {
        // Bounded: a declared length over the limit is refused unread; otherwise the body is read in chunks inside the body budget and cut off at the limit.
        const declared = declaredLength(req);
        if (Number.isFinite(declared) && declared > ACCOUNT_BODY_LIMIT) return reject(413, "request body too large for an account call", identityForRow, undefined, undefined, "body_too_large");
        releaseBody = await budget.reserve(Number.isFinite(declared) ? declared : ACCOUNT_BODY_LIMIT, ctrl.signal);
        bytes = await readCapped(req.body, ACCOUNT_BODY_LIMIT);
        if (!bytes) return reject(413, "request body too large for an account call", identityForRow, undefined, undefined, "body_too_large");
      }
      const out = await forwardAccount({ app, deps, state: accountState, op: route.op as AccountOp, method: req.method, url: route.url, search: url.search, headers: req.headers, body: bytes, style, signal: ctrl.signal });
      req.signal.removeEventListener("abort", onAbort);
      const who = out.identity ? await canon(out.identity) : identityForRow;
      record(who, out.res.status >= 400 ? "rejected" : "ok", out.res.status, undefined, false, undefined, undefined, out.cls);
      return out.res;
    }
    if (modelsList) {
      const listed = await poolModels({
        app,
        deps,
        style,
        url: app.provider === "gemini" ? modelsList.url : modelsList.url + url.search,
        incoming: req.headers,
        signal: ctrl.signal,
        single: modelsList.models === "one",
        ...(modelsList.modelId !== undefined ? { modelId: modelsList.modelId } : {}),
        ...(app.provider === "gemini" && modelsList.models !== "one" ? { onListed: (ids) => geminiState.noteLiveModels(app.name, ids, deps.now().getTime()) } : {}),
      });
      req.signal.removeEventListener("abort", onAbort);
      if (listed.status < 400) {
        record(identityForRow, "ok", listed.status, undefined, false);
        return listed;
      }
      const refused = await peek(listed, ERROR_PEEK_BYTES);
      record(identityForRow, "upstream_error", listed.status, undefined, false, undefined, undefined, undefined, summariseUpstreamError(refused.bytes));
      return refused.res;
    }
    if (route?.kind !== "serve") throw new Error("unreachable: not a served route");
    const served = await serveRoute(route.name, { app, style, deps, signal: ctrl.signal, cache: resetCredits });
    req.signal.removeEventListener("abort", onAbort);
    record(identityForRow, served.status >= 400 ? "rejected" : "ok", served.status, undefined, false);
    return served;
  }
  let body: Body;
  try {
    // Reserve the declared size first; a request that does not fit waits without reading its body.
    const declared = declaredLength(req);
    const reserve = !req.body ? 0 : Number.isFinite(declared) ? (declared > REPLAY_LIMIT_BYTES ? 0 : declared) : REPLAY_LIMIT_BYTES; // unknown length (chunked): up to the replay cap may be buffered
    // A queued request waits until it fits or its client leaves (the abort rejects here and is recorded below). The gateway never answers 503 for capacity.
    // Nothing buffered (no body, empty, or streamed past the replay cap) means nothing to reserve: it never queues behind others.
    if (reserve > 0) {
      const queuedAt = performance.now();
      releaseBody = await budget.reserve(reserve, ctrl.signal);
      deps.metrics.bodyBudgetWait?.((performance.now() - queuedAt) / 1000);
    }
    body = await readBody(req);
  } catch {
    // An abort can land a tick after the read error it caused: look again before calling it a bad body.
    if (!req.signal.aborted && !ctrl.signal.aborted) await new Promise((r) => setTimeout(r, 0));
    if (req.signal.aborted || ctrl.signal.aborted) {
      record(identity, "client_aborted", 499, undefined, false, undefined, undefined);
      return new Response(null, { status: 499 });
    }
    return reject(400, "request body could not be read", identityForRow, undefined, undefined, "body_unreadable");
  }
  model = adapter.modelFromPath?.(rest) ?? (adapter.modelFromBody ? adapter.modelFromBody(body.kind === "buffered" ? body.bytes : body.kind === "stream" ? body.head : undefined) : requestModel(body));
  // A provider that adapts the request (Gemini: the member's project in the body) and has no streaming form needs the whole body: one over the replay cap is not sent.
  if (adapter.prepare && !adapter.prepareStream && body.kind === "stream") return reject(413, "request too large for this provider", identityForRow, model, undefined, "body_too_large");
  // Use the cached live model list for thinking-level mapping; on a cold or invalidated cache,
  // fetch it once (coalesced and cached) when the request carries a thinking level, and never reject pre-flight if unavailable.
  let geminiKnown = publicCall ? geminiState.cachedLiveModels(app.name, deps.now().getTime()) : undefined;
  const thinkingLevel = publicCall && geminiKnown === undefined && body.kind === "buffered" ? thinkingLevelOf(body.bytes) : undefined;
  if (publicCall && geminiKnown === undefined && thinkingLevel !== undefined) {
    geminiKnown = await geminiState
      .liveModels(app.name, deps.now().getTime(), () => listAppModels(app, deps, AbortSignal.timeout(LIVE_MODELS_READ_MS)).then((l) => new Set(l.map((e) => e.id))))
      .catch(() => undefined);
  }
  if (publicCall && geminiKnown && body.kind === "buffered") {
    // agy names the base model and puts the level in the body: the listed level id is the model that Code Assist knows.
    const levelled = thinkingLevel !== undefined ? pickLevelModel(publicCall.model, thinkingLevel, geminiKnown) : levelModelId(publicCall.model, body.bytes, geminiKnown);
    if (levelled !== publicCall.model) model = publicModel = levelled;
  }
  if (body.kind === "buffered" && adapter.usageStyle(style) === "anthropic" && /\/messages\/?$/.test(rest)) toolErrors = countToolErrors(body.bytes);
  if (!sessionKey && body.kind === "buffered") {
    const fromBody = sessionKeyFromBodyTailWithSource(body.bytes);
    sessionKey = fromBody?.key;
    sessionKeyIsCacheKey = fromBody?.cacheKey === true;
    sessionKeyIsQuoted = fromBody?.quoted === true;
    if (app.provider === "gemini" && (sessionKey === undefined || sessionKeyIsQuoted)) {
      // No id in the tail, or only an id quoted in message text: the whole body is parsed for the client's own `request.sessionId`.
      const own = sessionKeyFromGeminiBody(body.bytes);
      if (own !== undefined) {
        sessionKey = own;
        sessionKeyIsCacheKey = false;
        sessionKeyIsQuoted = false;
      }
    }
  }
  if (!side && app.models && app.models.length > 0 && body.kind === "stream") {
    deps.metrics.rejection(app.name, "model");
    return reject(413, "request too large to verify the model allowlist", identityForRow, model, undefined, "body_too_large");
  }
  let used = 0;
  if (app.dailyTokens !== undefined && !plainCall) {
    try {
      used = await deps.store.usageSince(app.name, dayStartIct(deps.now()));
    } catch {
      used = 0; // Database lost after warm: keep serving, and count it.
      deps.metrics.failOpen(app.name, "cap_check_failed");
    }
  }
  // A side route and a Code Assist call that runs no model have no model allowlist; the plain call has no daily token cap either.
  const caps = checkCaps(side || plainCall ? { ...app, models: undefined, ...(plainCall ? { dailyTokens: undefined } : {}) } : app, model, used);
  if (!("ok" in caps)) {
    deps.metrics.rejection(app.name, caps.status === 403 ? "model" : "daily_cap");
  }
  if (!("ok" in caps)) return reject(caps.status, caps.reason, identityForRow, model, caps.status === 403 ? "model" : "daily_cap");

  const nowMs = deps.now().getTime();
  const exKey = (name: string): string => `${app.provider}\u0000${name}`;
  /**
   * What a model-scoped hold is scoped to. Gemini: the model family (a full third-party window never stops a Gemini model on
   * the same member, and the reverse). Every other provider: the model itself.
   */
  const holdScope: string | undefined = app.provider === "gemini" ? (model !== undefined ? geminiFamilyOf(model) : undefined) : model;
  /** The hold key of `name` for this request's scope, or undefined when the request has no scope. */
  const scopedKey = (name: string): string | undefined => (holdScope !== undefined ? `${exKey(name)}${MODEL_HOLD_SEP}${holdScope}` : undefined);
  let ownGeminiTrial: { member: string; promise: Promise<void>; holds: Array<{ key: string; hold: FalseGeminiRefusal }> } | undefined;
  const geminiSendHeld = Symbol("gemini_send_held");
  const geminiRefusals = new Map<string, { family: string | undefined; generation: number }>();
  /**
   * Gemini only: a quota refusal whose Google body names its model limits that model alone (other models of the same member still
   * serve), so its hold key is the model, not the family. The scope text is the model id; a family name never equals one.
   */
  const geminiModelScope: string | undefined = app.provider === "gemini" ? model : undefined;
  const modelScopedKey = (name: string): string | undefined => (geminiModelScope !== undefined ? `${exKey(name)}${MODEL_HOLD_SEP}${geminiModelScope}` : undefined);
  /** Pool members still marked exhausted (their reset has not passed). */
  const exhaustedNames = async (): Promise<Set<string>> => {
    if (app.provider === "gemini") await holdSync?.pull(); // holds that other replicas share, before this replica picks a member
    const out = new Set<string>();
    const now = deps.now().getTime();
    for (const [key, until] of [...provenQuota]) if (until <= now) provenQuota.delete(key);
    for (const [k, until] of [...exhausted]) {
      const soft = holds.get(k)?.false429;
      // A soft hold stays in place after its cooldown so one request can probe it.
      if (until <= now && !soft) {
        exhausted.delete(k);
        provenQuota.delete(k);
        holds.delete(k);
        probes.delete(k);
        geminiQuotaChecks.delete(k);
      } else if (k.startsWith(`${app.provider}\u0000`)) {
        if (ownGeminiTrial && soft?.trial === ownGeminiTrial.promise) continue;
        const rest = k.slice(app.provider.length + 1);
        const scoped = rest.indexOf(MODEL_HOLD_SEP);
        if (scoped >= 0) {
          // A model-scoped hold (a Fable-only limit, say) keeps the member out for that model only.
          const scope = rest.slice(scoped + MODEL_HOLD_SEP.length);
          if ((holdScope !== undefined && scope === holdScope) || (geminiModelScope !== undefined && scope === geminiModelScope)) out.add(rest.slice(0, scoped));
          continue;
        }
        const name = rest;
        // A member held for a credential failure (short or long) is released as soon as its credential file changes:
        // a fresh login must not wait out the hold.
        const h = holds.get(k);
        if (h?.kind === "cred" && (await credentialSignature(deps, app.provider, name)) !== h.sig) {
          exhausted.delete(k);
          holds.delete(k);
        } else out.add(name);
      }
    }
    return out;
  };
  /** Hold a member whose credential failed: ten minutes (or until its credential file changes) when only a person can fix it, else briefly. */
  const holdCredentialFailure = async (name: string, err: unknown): Promise<void> => {
    const long = err instanceof GatewayCredentialError && (err.loggedOut || err.code === "retired" || err.code === "unknown-identity" || err.code === "unmanaged-login");
    const message = err instanceof GatewayCredentialError ? err.clientMessage : "upstream credential unavailable";
    exhausted.set(exKey(name), deps.now().getTime() + (long ? CREDENTIAL_HOLD_MS : BURST_HOLD_DEFAULT_MS));
    holds.set(exKey(name), { kind: "cred", long, message, sig: await credentialSignature(deps, app.provider, name) });
  };
  /** Resets that members' own proven-exhaustion 429s reported during this request (they count even when a reading is stale). */
  const limitResets: LimitCandidate[] = [];
  const noteLimitReset = (headers: Headers): void => {
    const reset = Number(headers.get("anthropic-ratelimit-unified-reset"));
    if (!Number.isFinite(reset) || reset <= 0) return;
    const claim = headers.get("anthropic-ratelimit-unified-representative-claim") ?? "";
    limitResets.push({ resetAtSec: reset, claim: claim.startsWith("five_hour") ? "short" : "long" });
  };
  const geminiRefusalTimes = new WeakMap<Response, GeminiHoldTiming>();
  /** Hold a member after confirmed exhaustion until reset, or after an ordinary rate limit for its retry window. */
  const holdQuota = (name: string, res: Response): void => {
    const nowMs = deps.now().getTime();
    const geminiScoped = app.provider === "gemini" && res.headers.get(GEMINI_LIMIT_HEADER) === "quota" && holdScope !== undefined;
    const geminiOwnModel = geminiScoped && res.headers.get(GEMINI_SCOPE_HEADER) === "model" && geminiModelScope !== undefined;
    const geminiKey = geminiOwnModel ? modelScopedKey(name) : scopedKey(name);
    const proofKey = (res.status === 429 && isModelScopedRejection(res.headers) ? scopedKey(name) : geminiScoped ? geminiKey : undefined) ?? exKey(name);
    const proven = res.headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1" || (res.status === 429 && provesSubscriptionExhaustion(res.headers));
    if (proven) provenQuota.set(proofKey, exhaustedUntil(res.headers, nowMs));
    if (res.status === 429 && isModelScopedRejection(res.headers)) {
      // Only one model's own window is full (Anthropic's per-model weekly limits): the account still serves every other
      // model, so it is held for this model only, until that window's own reset. Without a model to scope it to, it is a
      // brief burst hold.
      const key = scopedKey(name);
      if (key !== undefined) bridgeUntilReading(name, key, scopedResetUntil(res.headers, nowMs));
      else {
        exhausted.set(exKey(name), burstHoldUntil(res.headers, nowMs));
        holds.set(exKey(name), { kind: "burst", long: false });
      }
    } else if (res.headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1" || (res.status === 429 && provesSubscriptionExhaustion(res.headers))) {
      if (res.status === 429) noteLimitReset(res.headers);
      // A Gemini quota refusal belongs to the family of the model that was asked (third-party quota never holds a Gemini model).
      const key = (geminiScoped ? geminiKey : undefined) ?? exKey(name);
      holds.delete(key);
      const timing = geminiRefusalTimes.get(res);
      const until = timing
        ? Math.max(timing.reset?.at ?? nowMs + EXHAUSTED_DEFAULT_MS, timing.retry?.at ?? 0)
        : exhaustedUntil(res.headers, nowMs);
      if (timing && proven) provenQuota.set(proofKey, until);
      // Google named the model and gave its own reset: the aggregate quota summary cannot overrule it (no false-429 downgrade).
      bridgeUntilReading(name, key, until, geminiOwnModel);
    } else if (res.status === 429) {
      // A burst 429 (no window rejected) is not about usage: its hold is the provider's retry-after. The usage source is
      // not read again for it: the busiest member answers burst 429s most often, and a fresh read for each one (per
      // replica, past the shared reading) got its usage endpoint answering 429, so its reading went stale. The regular
      // shared poll keeps the figure current.
      const key = exKey(name);
      const rateLimitedTrial = ownGeminiTrial?.member === name;
      if (app.provider === "gemini" && (provenQuota.get(key) ?? 0) > nowMs) {
        if (rateLimitedTrial) releaseGeminiTrial?.();
        return;
      }
      const burstUntil = burstHoldUntil(res.headers, nowMs);
      const trialRetryAt = rateLimitedTrial ? geminiRefusalTimes.get(res)?.retry?.at : undefined;
      const until = Math.max(burstUntil, trialRetryAt ?? 0);
      const previous = holds.get(key);
      const previousUntil = exhausted.get(key) ?? 0;
      // Keep the later deadline and its provider timing together when Gemini refusals overlap.
      const keepBurst = app.provider === "gemini" && previous?.kind === "burst" && !previous.false429 &&
        previousUntil > nowMs && previousUntil >= until;
      if (!keepBurst) {
        exhausted.set(key, until);
        holds.set(key, { kind: "burst", long: false });
        if (app.provider === "gemini") noteGeminiHold(name, res);
      }
      // Publish the rate hold before waking followers. The family hold still admits one trial after the delay.
      if (rateLimitedTrial) releaseGeminiTrial?.();
      return;
    }
    if (app.provider === "gemini") noteGeminiHold(name, res);
  };
  /** The Gemini hold of a member as the limits read-out shows it: a quota hold lasts until the reset, any other 429 is a short rate hold. */
  const noteGeminiHold = (name: string, res: Response): void => {
    const quota = res.headers.get(GEMINI_LIMIT_HEADER) === "quota";
    const ownModel = quota && res.headers.get(GEMINI_SCOPE_HEADER) === "model" && geminiModelScope !== undefined;
    const family = quota ? (ownModel ? geminiModelScope : holdScope) : undefined;
    const key = (quota ? (ownModel ? modelScopedKey(name) : scopedKey(name)) : undefined) ?? exKey(name);
    const until = exhausted.get(key);
    if (until === undefined) return;
    const reason = quota ? "QUOTA_EXHAUSTED" : "RESOURCE_EXHAUSTED";
    geminiState.setHold(name, { kind: quota ? "quota" : "rate", until, reason, ...(family !== undefined ? { family } : {}) }, geminiRefusalTimes.get(res));
    holdSync?.publish({ key, kind: quota ? "quota" : "rate", reason, ...(family !== undefined ? { family } : {}) }, until);
    const timing = geminiRefusalTimes.get(res);
    const stamp = timing?.reset ?? timing?.retry;
    // Which time Google gave: a quota timestamp or delay, a Retry-After, or none (the gateway default stands in).
    log(JSON.stringify({ event: "gemini_hold_set", app: app.name, member: name, kind: quota ? "quota" : "rate", scope: ownModel ? "model" : "family",
      ...(model !== undefined ? { model } : {}), source: stamp?.source ?? "fallback", reset: new Date(until).toISOString(), fromGoogle: stamp !== undefined }));
  };
  /** Reads the member's usage from the source now (single-flight per member), so the next pick decides on real data. */
  const refreshFromSource = (name: string): Promise<void> =>
    deps.refreshUsage ? deps.refreshUsage(app.provider, name).catch(() => undefined) : Promise.resolve();
  /** A Gemini reading must give a current figure for a window that applies to this request. */
  const geminiQuotaUsed = (reading: PoolUsage | undefined, refusedAt: number, forModel: string | undefined): number | undefined => {
    if (!reading || reading.stale || reading.error || reading.noPlan || (reading.status !== "live" && reading.status !== "rate-limited") ||
      !(Date.parse(reading.capturedAt) >= refusedAt)) return undefined;
    const applicable = usageForModel(reading, forModel)?.windows;
    return utilisationOf({ ...reading, maxUtilization: undefined, windows: applicable });
  };
  /** Apply a quota reading that is newer than the refusal. Only the matching member and scope change. */
  const reconcileGeminiQuota = (name: string, key: string, reading: PoolUsage | undefined, fromRefusalCheck = false): boolean => {
    if (key === modelScopedKey(name)) return false; // Per-model quota hold: the aggregate quota summary cannot overrule it.
    const now = deps.now().getTime();
    const family = familyOfHoldKey("gemini", key);
    const timing = geminiState.timingOf(name, family, now);
    if (!timing || holds.has(key) || (exhausted.get(key) ?? 0) <= now) return false;
    const refusedAt = timing.observedAt;
    const util = geminiQuotaUsed(reading, refusedAt + (fromRefusalCheck ? 0 : 1), timing.model);
    if (!reading || util === undefined || util >= 100) return false;
    const generation = geminiState.quotaGeneration(name, family);
    if (generation === undefined) return false;
    const soft: FalseGeminiRefusal = { refusedAt, confirmedAt: reading.capturedAt, generation };
    const retry = timing.retry;
    const shortUntil = Math.max((fromRefusalCheck ? now : refusedAt) + GEMINI_FALSE_429_HOLD_MS, Math.min(retry?.at ?? 0, refusedAt + GEMINI_RETRY_RESPECT_MS));
    provenQuota.delete(key);
    probes.delete(key);
    geminiQuotaChecks.delete(key);
    exhausted.set(key, shortUntil);
    holds.set(key, { kind: "burst", long: false, false429: soft });
    geminiState.setHold(name, { kind: "rate", until: shortUntil, reason: "false_429", ...(family !== undefined ? { family } : {}) },
      { observedAt: refusedAt, ...(retry ? { retry } : {}) });
    if (shortUntil > now) holdSync?.publish({ key, kind: "rate", reason: "false_429", ...(family !== undefined ? { family } : {}) }, shortUntil);
    else holdSync?.retract(key);
    return true;
  };
  /**
   * A quota hold only bridges until the source has been read again: when the fresh reading (live, not stale) shows the
   * windows that apply to this request's model below 100%, the hold ends; otherwise it stands until the provider's reset.
   */
  const bridgeUntilReading = (name: string, key: string, until: number, final = false): void => {
    exhausted.set(key, until);
    probes.set(key, deps.now().getTime() + QUOTA_PROBE_INTERVAL_MS);
    if (final) return; // Per-model quota hold: the aggregate quota summary cannot overrule it.
    const gemini = app.provider === "gemini";
    const family = key === exKey(name) ? undefined : holdScope;
    const generation = gemini ? geminiState.noteQuotaRefusal(name, family) : undefined;
    if (generation !== undefined) geminiRefusals.set(name, { family, generation });
    if (!deps.refreshUsage || recoverySignal) return; // Recovery reads direct usage and publishes confirmed headroom.
    const forModel = model;
    const current = () => exhausted.get(key) === until && (!gemini || geminiQuotaChecks.get(key) === check);
    const check = refreshFromSource(name).then(async () => {
      if (!current()) return;
      const reading = await deps.usageFor(app.provider, name).catch(() => undefined);
      if (gemini) {
        if (current()) reconcileGeminiQuota(name, key, reading, true);
        return;
      }
      const util = reading?.status === "live" && !reading.stale ? utilisationOf(usageForModel(reading, forModel)) : undefined;
      if (util !== undefined && util < 100 && current()) {
        exhausted.delete(key);
        provenQuota.delete(key);
        probes.delete(key);
      }
    }).finally(() => {
      if (geminiQuotaChecks.get(key) === check) geminiQuotaChecks.delete(key);
    });
    if (gemini) geminiQuotaChecks.set(key, check);
  };
  /** The hold keys that keep `name` out of this request: its account-wide hold and its hold for this request's model. */
  const holdKeysFor = (name: string): string[] =>
    [exKey(name), ...(scopedKey(name) !== undefined ? [scopedKey(name)!] : []), ...(modelScopedKey(name) !== undefined ? [modelScopedKey(name)!] : [])].filter((k) => exhausted.has(k));
  /**
   * A provider Retry-After keeps a probe back, but never longer than `GEMINI_RETRY_RESPECT_MS` after the refusal: a quota hold that
   * lasts days must still wake itself by probe (the retry time can equal the whole quota window).
   */
  const geminiRetryPending = (name: string, keys: string[], now: number): boolean =>
    keys.some((key) => {
      const timing = geminiState.timingOf(name, familyOfHoldKey("gemini", key), now);
      const at = timing?.retry?.at;
      return at !== undefined && Math.min(at, timing!.observedAt + GEMINI_RETRY_RESPECT_MS) > now;
    });
  const reconcileGeminiMember = (name: string, reading: PoolUsage | undefined, skipPending = false): boolean => {
    let changed = false;
    for (const key of holdKeysFor(name)) {
      if ((!skipPending || !geminiQuotaChecks.has(key)) && reconcileGeminiQuota(name, key, reading)) changed = true;
    }
    return changed;
  };
  /**
   * A held member whose quota-hold probe is due: only quota holds (no short burst or credential hold) whose interval
   * has passed. Claims the probe at once (no await between the check and the claim), so one request per member and
   * interval probes on this replica.
   */
  const claimProbe = (held: ReadonlySet<string>): string | undefined => {
    const now = deps.now().getTime();
    for (const name of held) {
      const keys = holdKeysFor(name);
      if (keys.length === 0 || keys.some((k) => holds.has(k) || (probes.get(k) ?? 0) > now)) continue;
      if (app.provider === "gemini" && geminiRetryPending(name, keys, now)) continue;
      for (const k of keys) probes.set(k, now + QUOTA_PROBE_INTERVAL_MS);
      return name;
    }
    return undefined;
  };
  /** Gives a claimed probe slot back when the probe was not sent. */
  const releaseProbeClaim = (name: string): void => {
    for (const k of holdKeysFor(name)) probes.delete(k);
  };
  /** A member answered the request without a quota error: its account-wide hold and its hold for this model are over. */
  const releaseHolds = (name: string): void => {
    if (ownGeminiTrial?.member === name) {
      releaseGeminiTrial?.(true);
      return;
    }
    let keptGeminiHold = false;
    for (const k of holdKeysFor(name)) {
      if (holds.get(k)?.false429 || geminiQuotaChecks.has(k) ||
        (app.provider === "gemini" && geminiRetryPending(name, [k], deps.now().getTime()))) {
        keptGeminiHold = true;
        continue;
      }
      exhausted.delete(k);
      holds.delete(k);
      probes.delete(k);
      if (app.provider === "gemini") {
        log(JSON.stringify({ event: "gemini_hold_cleared", app: app.name, member: name, scope: k.includes(MODEL_HOLD_SEP) ? "model" : "family", ...(model !== undefined ? { model } : {}) }));
        geminiState.dropHold(name, familyOfHoldKey("gemini", k));
        holdSync?.retract(k); // the member serves again: no replica need keep it out
      }
    }
    if (app.provider === "gemini" && !keptGeminiHold) {
      geminiState.clearHold(name, holdScope);
      if (geminiModelScope !== undefined) geminiState.clearHold(name, geminiModelScope);
    }
  };
  // While the pool still has headroom and only short holds (burst 429s, brief credential retries) stand in the way,
  // the gateway waits for the first hold to end instead of answering 429: a client CLI treats a 429 as a hard limit.
  const waitStart = deps.now().getTime();
  const waitDeadline = performance.now() + SHORT_HOLD_WAIT_BUDGET_MS;
  const remainingWait = (): number => Math.min(
    waitStart + SHORT_HOLD_WAIT_BUDGET_MS - deps.now().getTime(),
    Math.ceil(waitDeadline - performance.now()),
  );
  let waits = 0;
  let retryMember: string | undefined;
  const waitForShortHold = async (exclude?: ReadonlySet<string>): Promise<boolean> => {
    ctrl.signal.throwIfAborted();
    retryMember = undefined;
    if (app.target.kind !== "pool" || waits >= SHORT_HOLD_MAX_WAITS) return false;
    const left = remainingWait();
    if (left <= 0) return false;
    shortWaitUsed = true;
    checkShortWaitDrain();
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(left), ...(deps.drainSignal ? [deps.drainSignal] : [])]);
    try {
      return await untilStopped(signal, async () => {
        const held = await exhaustedNames();
        if (held.size === 0) return false;
        const eligible = app.provider === "gemini" ? new Set(await eligibleMembers(app, deps)) : undefined;
        const keys = new Map([...held].filter((name) => !exclude?.has(name) && (!eligible || eligible.has(name))).map((name) => [name, holdKeysFor(name)]));
        if (eligible) {
          const quotaMembers = [...keys].filter(([, applicable]) => applicable.some((key) => !holds.has(key) && !geminiQuotaChecks.has(key)));
          const cached = await Promise.all(quotaMembers.map(async ([name]) => ({
            name, reading: await deps.usageFor(app.provider, name).catch(() => undefined),
          })));
          signal.throwIfAborted();
          let reconciled = false;
          for (const { name, reading } of cached) {
            if (reconcileGeminiMember(name, reading, true)) reconciled = true;
          }
          if (reconciled) {
            waits++;
            return true;
          }
        }
        const short = [...keys].filter(([, keys]) => keys.length > 0 && keys.every((k) => holds.get(k)?.long === false));
        const checks = [...keys.values()].filter((keys) => keys.every((k) => holds.get(k)?.long === false || geminiQuotaChecks.has(k)))
          .flatMap((keys) => keys.flatMap((k) => geminiQuotaChecks.get(k) ?? []));
        const waitForCheck = async (): Promise<boolean> => {
          if (checks.length === 0) return false;
          waits++;
          await Promise.race(checks);
          return true;
        };
        if (short.length === 0) return waitForCheck();
        const quotaOut = new Set([...held, ...(exclude ?? [])]);
        const now = deps.now().getTime();
        const candidates = short.map(([name, keys]) => ({ name, keys, until: Math.max(...keys.map((k) => exhausted.get(k) ?? now)) }))
          .sort((a, b) => a.until - b.until);
        for (const { name, keys, until } of candidates) {
          quotaOut.delete(name);
          const soft = keys.flatMap((k) => {
            const h = holds.get(k)?.false429;
            return h ? [{ key: k, hold: h }] : [];
          });
          if (soft.length) {
            let reading = await deps.usageFor(app.provider, name).catch(() => undefined);
            // The cache TTL can expire during the cooldown. Keep the confirmed sample if the cache only aged it.
            if (reading?.stale && !reading.error && soft.every(({ hold }) => reading?.capturedAt === hold.confirmedAt)) {
              reading = { ...reading, stale: false };
            }
            const util = geminiQuotaUsed(reading, Math.max(...soft.map(({ hold }) => hold.refusedAt)), model);
            if (util === undefined || util >= Math.min(100, app.reservePercent ?? DEFAULT_RESERVE_PERCENT)) continue;
          } else if (!("identity" in (await pickIdentity(app, deps, quotaOut, model)))) continue;
          signal.throwIfAborted();
          if (keys.some((k) => holds.get(k)?.long !== false) || soft.some(({ key, hold }) => holds.get(key)?.false429 !== hold)) {
            waits++;
            return true;
          }
          const flights = soft.flatMap(({ hold }) => hold.trial ?? []);
          const remaining = remainingWait();
          if (remaining <= 0) return false;
          const delay = Math.max(...keys.map((k) => exhausted.get(k) ?? now)) - deps.now().getTime();
          if (flights.length > 0) {
            waits++;
            await Promise.race(flights);
            if (holdKeysFor(name).length === 0) retryMember = name;
          } else if (delay <= 0 && soft.length) {
            waits++;
            releaseGeminiTrial?.();
            const trial = Promise.withResolvers<void>();
            ownGeminiTrial = { member: name, promise: trial.promise, holds: soft };
            for (const { hold } of soft) hold.trial = trial.promise;
            releaseGeminiTrial = (accepted) => {
              for (const { key, hold } of soft) {
                if (holds.get(key)?.false429 !== hold) continue;
                if (accepted) {
                  const family = key === exKey(name) ? undefined : holdScope;
                  geminiState.noteQuotaRecovery(name, family, hold.generation);
                  exhausted.delete(key);
                  holds.delete(key);
                  probes.delete(key);
                  geminiState.dropHold(name, family);
                  if (app.provider === "gemini") holdSync?.retract(key);
                } else delete hold.trial;
              }
              if (ownGeminiTrial?.promise === trial.promise) ownGeminiTrial = undefined;
              trial.resolve();
              releaseGeminiTrial = undefined;
            };
            retryMember = name;
          } else {
            waits++;
            await (deps.sleep ?? defaultSleep)(Math.min(Math.max(delay, SHORT_HOLD_MIN_SLEEP_MS), remaining), signal);
            if (soft.length === 0 && until <= deps.now().getTime()) retryMember = name;
          }
          return true;
        }
        return waitForCheck();
      });
    } catch (err) {
      ctrl.signal.throwIfAborted();
      checkShortWaitDrain();
      if (signal.aborted) return false;
      throw err;
    }
  };
  /**
   * Find the first eligible Gemini member with a known recovery time. A short provider rate limit gets the standard rate-limit
   * answer with the real reset. A soft refusal can carry a quota body that the gateway downgraded, so this answer also replaces
   * the provider's own 429 after an upstream call.
   */
  const geminiPoolLimit = async (reason: string, why: string | undefined, refusedBy: string = identityForRow): Promise<Response> => {
    const res = await geminiPoolLimitUncapped(reason, why, refusedBy);
    const wait = Number(res.headers.get("retry-after"));
    if (res.status === 429 && wait > GEMINI_CLIENT_RETRY_CAP_S && (await exhaustedNames()).size > 0) res.headers.set("retry-after", String(GEMINI_CLIENT_RETRY_CAP_S)); // withRetryInfo derives the body delay from it
    return res;
  };
  const geminiPoolLimitUncapped = async (reason: string, why: string | undefined, refusedBy: string = identityForRow): Promise<Response> => {
    await exhaustedNames();
    const readings = await Promise.all((await eligibleMembers(app, deps)).map(async (name) => ({
      name, reading: await deps.usageFor(app.provider, name).catch(() => undefined),
    })));
    const now = deps.now();
    const nowMs = now.getTime();
    const reserve = app.reservePercent ?? DEFAULT_RESERVE_PERCENT;
    let first: GeminiBlocker | undefined;
    /** The earliest reset Google itself gave in a 429, for members whose end is otherwise unknown. Used only when no member has a known end. */
    let providerReset: GeminiBlocker | undefined;
    let credential: Hold | undefined;
    let quotaBlocked = false;
    let nextProviderRetry = Infinity;
    for (const { name, reading } of readings) {
      reconcileGeminiMember(name, reading);
      const usage = usageForModel(reading, model);
      if (usage?.noPlan) continue;
      const blockers: GeminiBlocker[] = [];
      let cred: Hold | undefined;
      let providerRetry: number | undefined;
      for (const key of holdKeysFor(name)) {
        const until = exhausted.get(key)!;
        const h = holds.get(key);
        const perModel = key === modelScopedKey(name);
        if (h?.kind === "cred") {
          if (until > nowMs) cred = h;
        } else if (h?.kind === "burst") {
          if (until > nowMs || h.false429?.trial) blockers.push({ kind: "rate", at: Math.max(until, nowMs + 1) });
        } else if (until > nowMs) {
          const timing = geminiState.timingOf(name, familyOfHoldKey("gemini", key), nowMs);
          // Synced holds from another replica carry no GeminiHoldTiming; fall back to the shared deadline.
          const reset = timing ? timing.reset?.at : until;
          if (reset === undefined) blockers.push({ kind: "quota", ...(perModel ? { perModel: true } : {}) });
          else if (reset > nowMs) blockers.push({ kind: "quota", at: reset, ...(perModel ? { perModel: true } : {}) });
          const retry = timing?.retry?.at;
          if (retry !== undefined && retry > nowMs) {
            blockers.push({ kind: "rate", at: retry });
            providerRetry = Math.max(providerRetry ?? 0, retry);
          }
        }
      }
      const available = geminiMemberAvailability(blockers, creditsCoverFullWindow(app, usage) ? undefined : usage, reserve, nowMs);
      if (available?.kind === "quota") {
        quotaBlocked = true;
        if (available.at === undefined) {
          for (const b of blockers) {
            if (b.kind === "quota" && b.at !== undefined && (providerReset?.at === undefined || b.at < providerReset.at)) providerReset = b;
          }
        }
        if (!cred && available.at === undefined && providerRetry !== undefined) {
          nextProviderRetry = Math.min(nextProviderRetry, providerRetry);
        }
      }
      if (cred) {
        if (!available) credential ??= cred;
      } else if (available?.at !== undefined && (first?.at === undefined || available.at < first.at)) first = available;
    }
    // A reading with no reset time must not hide the reset Google gave in its own 429. Never invent a time: this one is the provider's.
    if (!first && providerReset) first = providerReset;
    if (!first && !quotaBlocked && credential) {
      record(refusedBy, "credential_error", 502, undefined, false, undefined, model, reason);
      return providerError(style, 502, credential.message ?? "upstream credential unavailable", "credential_unavailable");
    }
    record(refusedBy, "rejected", 429, undefined, false, undefined, model, reason);
    const message = `AIS gateway: ${why ?? "no eligible Gemini pool member has headroom"}`;
    if (first?.at === undefined) {
      const res = limitError(style, `You've hit your usage limit (${message}). The provider reset time is unknown.`, "provider_limit");
      if (Number.isFinite(nextProviderRetry)) res.headers.set("retry-after", String(Math.ceil((nextProviderRetry - nowMs) / 1000)));
      return res;
    }
    if (first.kind === "quota") {
      if (first.perModel && model !== undefined) {
        return genericLimitResponse(style, Math.ceil(first.at / 1000), now, `AIS gateway: Google limits model ${model} on every pool member for now`, "rate");
      }
      return genericLimitResponse(style, Math.ceil(first.at / 1000), now, message);
    }
    // A short rate hold: the standard rate-limit answer, with the hold's real end as the reset time.
    return genericLimitResponse(style, Math.ceil(first.at / 1000), now, message, "rate");
  };
  /**
   * The answer for a pool that is out of capacity. When a member would be free without the short holds, the answer is
   * about the hold, not about usage. Else the provider's native limit answer, whose reset is the earliest across the pool
   * (readings plus the members' own 429 resets). With `why`, a provider without a native shape gets the generic limit answer; without it, the caller keeps the upstream answer.
   * With `afterUpstream` (a member answered this request with a 429), a pool that is only briefly rate limited returns undefined
   * so that the provider's own 429 stands, except for Gemini (its own answer has the real reset).
   */
  const outOfCapacity = async (rejectKind: "no-headroom" | "reserve" | "no-identities", reason: string, why?: string, afterUpstream = false): Promise<Response | undefined> => {
    // After a member answered this request, the refusal is recorded against the last member that was tried (as the ledger rows of a
    // failed recovery are); with no member tried it stays the app's own identity ("-" for a pool).
    const refusedBy = afterUpstream ? identity : identityForRow;
    if (app.provider === "gemini" && rejectKind !== "no-identities") return geminiPoolLimit(reason, why, refusedBy);
    // When a member would be free without the short holds, the answer is about the hold, not about usage.
    if (rejectKind === "no-headroom" && app.target.kind === "pool") {
      // Only the short holds are ignored: members out for proven quota exhaustion stay excluded.
      const held = await exhaustedNames();
      const quotaOut = new Set([...held].filter((n) => holdKeysFor(n).some((k) => !holds.has(k))));
      const reasonKey = (name: string): string | undefined => holdKeysFor(name)
        .sort((a, b) => exhausted.get(b)! - exhausted.get(a)!)[0];
      const holdOf = (name: string): Hold | undefined => holds.get(reasonKey(name) ?? "");
      let free = await pickIdentity(app, deps, quotaOut, model);
      let h = "identity" in free ? holdOf(free.identity) : undefined;
      if (h?.kind === "cred") {
        // A burst-held member frees sooner than a credential-held one, so it decides the answer.
        const noCred = new Set([...quotaOut, ...[...held].filter((name) => holdKeysFor(name).some((k) => holds.get(k)?.kind === "cred"))]);
        const alt = await pickIdentity(app, deps, noCred, model);
        if ("identity" in alt && holdOf(alt.identity)?.kind === "burst") {
          free = alt;
          h = holdOf(alt.identity);
        }
      }
      // A burst-held member with no usage reading and no plan to read (it can never serve) must not pull the answer to a
      // short retry while every member that has a reading is full: the answer is then the true reset of the full window.
      const unreadable = h?.kind === "burst" && "identity" in free && (await deps.usageFor(app.provider, free.identity).catch(() => undefined))?.noPlan === true;
      const trueReset = unreadable ? fullWindowReset(await memberUsages(app, deps, model), app.reservePercent ?? DEFAULT_RESERVE_PERCENT, deps.now()) : undefined;
      if (h?.kind === "burst" && "identity" in free && trueReset === undefined) {
        const secs = Math.min(60, Math.max(1, Math.ceil(((exhausted.get(reasonKey(free.identity) ?? "") ?? 0) - deps.now().getTime()) / 1000)));
        if (afterUpstream) return undefined;
        record(refusedBy, "rejected", 429, undefined, false, undefined, model, reason);
        // The standard rate-limit answer (kind "rate"), with the real end of the short hold as its reset time. A short hold
        // is not a usage limit, so no provider-native usage shape (5h-utilization, usage_limit_reached) is built for it.
        const nowDate = deps.now();
        const holdReset = Math.floor(nowDate.getTime() / 1000) + secs;
        return genericLimitResponse(style, holdReset, nowDate, `AIS gateway: ${why ?? "no pool member has headroom below the reserve"}`, "rate");
      }
      if (h?.kind === "cred") {
        record(refusedBy, "credential_error", 502, undefined, false, undefined, model, reason);
        return providerError(style, 502, h.message ?? "upstream credential unavailable", "credential_unavailable");
      }
    }
    if (rejectKind !== "no-identities") {
      const usages = await memberUsages(app, deps, model);
      const reserve = app.reservePercent ?? DEFAULT_RESERVE_PERCENT;
      const now = deps.now();
      const answer = nativeLimitResponse(app.provider, usages, reserve, now, limitResets, app.target.kind === "pool" && app.provider === "claude")
        ?? (why === undefined ? undefined : genericLimitResponse(style, summariseLimit(usages, reserve, now, limitResets).resetAtSec, now, `AIS gateway: ${why}`));
      if (answer) {
        record(refusedBy, "rejected", 429, undefined, false, undefined, model, reason);
        return answer;
      }
    }
    return undefined;
  };
  const autoReset = isAutoResetProvider(app.provider) && app.target.kind === "pool" && !side &&
    body.kind === "buffered" && isModelCall(req.method, rest)
    ? deps.autoResets?.[app.provider] ?? (app.provider === "codex" ? deps.autoReset : undefined) : undefined;
  const autoResetSignal = deps.drainSignal ? AbortSignal.any([ctrl.signal, deps.drainSignal]) : ctrl.signal;
  let cachedQuotaProbe = false;
  let rulesEnabled: Promise<boolean> | undefined;
  const enabled = () => rulesEnabled ??= Promise.resolve().then(() => autoReset?.enabled() ?? false);
  type QuotaReceipt = { deadlineAt: number; provider429At: number };
  const quotaReceipts = new WeakMap<Response, QuotaReceipt>();
  let firstQuota: (QuotaReceipt & { identity: string; name: string; bytes: Uint8Array; headers: Headers; statusText: string }) | undefined;
  let recoverySignal: AbortSignal | undefined;
  /** The recovery signal without the client: the deadline and the drain only. A renewal that has sent its spend outlives the client. */
  let recoveryOwnSignal: AbortSignal | undefined;
  const startRecovery = (deadlineAt: number): AbortSignal => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    const remaining = deadlineAt - performance.now();
    const timer = setTimeout(stop, Math.max(0, remaining));
    // Only the drain ends the own signal: the client leaving is added by the combined signal below.
    deps.drainSignal?.addEventListener("abort", stop, { once: true });
    if (deps.drainSignal?.aborted || remaining <= 0) stop();
    releaseAutoReset = () => {
      clearTimeout(timer);
      deps.drainSignal?.removeEventListener("abort", stop);
      releaseAutoReset = undefined;
    };
    recoveryOwnSignal = controller.signal;
    return AbortSignal.any([ctrl.signal, controller.signal]);
  };

  let capacityWaited = false;
  const waitForModelCapacity = async (delayMs: number): Promise<void> => {
    ctrl.signal.throwIfAborted();
    shortWaitUsed = true;
    checkShortWaitDrain();
    const signal = deps.drainSignal ? AbortSignal.any([ctrl.signal, deps.drainSignal]) : ctrl.signal;
    await (deps.sleep ?? defaultSleep)(Math.max(0, delayMs), signal);
    ctrl.signal.throwIfAborted();
    checkShortWaitDrain();
  };
  const modelCapacityLimitResponse = (until: number, reason: string): Response => {
    const now = deps.now();
    deps.metrics.rejection(app.name, "model_capacity");
    // A member told the gateway it has no capacity, so the row names the last member tried; a request that tried none keeps "-".
    record(identity, "rejected", 429, undefined, false, undefined, model, reason);
    const label = model !== undefined ? `model ${model}` : "this model";
    return genericLimitResponse(style, Math.ceil(until / 1000), now, `AIS gateway: Google reports no capacity for ${label}`, "rate");
  };
  const holdModelCapacity = (name: string, until: number): void => {
    const key = modelScopedKey(name);
    if (key === undefined) return;
    exhausted.set(key, until);
    holds.set(key, { kind: "burst", long: true });
  };

  const allPoolLoginsDead = (): Response => {
    record(identityForRow, "credential_error", 502, undefined, false, undefined, model, "credential:login-dead");
    return providerError(style, 502, `all ${app.provider} pool logins are logged out (saved logins cannot be refreshed); sign in again on the console Auth page`, "credential_unavailable");
  };

  if (app.provider === "gemini" && !side && isModelCall(req.method, rest)) {
    // Google said this model has no capacity (503 MODEL_CAPACITY_EXHAUSTED). Short backoffs wait and continue upstream;
    // longer backoffs try another unheld pool member or return a standard 429 with the reset time so clients snooze.
    const now = deps.now().getTime();
    const until = geminiState.modelBackoffUntil(model, now);
    if (until !== undefined) {
      const remainingMs = until - now;
      if (remainingMs <= MODEL_CAPACITY_WAIT_MAX_MS) {
        capacityWaited = true;
        await waitForModelCapacity(remainingMs);
      } else {
        const alt = app.target.kind === "pool" ? await pickIdentity(app, deps, await exhaustedNames(), model) : undefined;
        if (alt && "reject" in alt && alt.reject === "login-dead") return allPoolLoginsDead();
        if (!alt || !("identity" in alt)) return modelCapacityLimitResponse(until, "model_capacity:backoff");
      }
    }
  }
  // Session affinity: a pool request with a session key prefers the member its session is pinned to. `pickIdentity` keeps that member only
  // when it passes every normal check; otherwise the least-used pick runs. The lookup is fail-open and never refuses or delays the request.
  const affinity = deps.affinity;
  // Only an id known to name one conversation counts: a header id, or a body id other than `prompt_cache_key`. A `prompt_cache_key` is
  // client-chosen and can be shared by every conversation of one user or project, so only Codex (whose key is the conversation id) may use it.
  const affinitySession = affinity !== undefined && affinity.enabled(app.provider) && app.target.kind === "pool" && !side && !metaCall && !sessionKeyIsQuoted && (!sessionKeyIsCacheKey || app.provider === "codex") ? sessionKey : undefined;
  let pinned: string | undefined;
  let affinityFailedOpen = false;
  let pinReadAt: number | undefined;
  if (affinity && affinitySession !== undefined) {
    try {
      const found = await affinity.lookup(app.provider, app.name, affinitySession);
      pinned = found.member;
      pinReadAt = found.readAt;
      affinityFailedOpen = found.failOpen;
    } catch {
      affinityFailedOpen = true; // Fail open: the normal pick.
    }
    if (affinityFailedOpen) deps.metrics.affinity?.(app.name, app.provider, "fail_open");
  }
  let picked = await pickIdentity(app, deps, app.target.kind === "pool" ? await exhaustedNames() : undefined, model, false, pinned);
  while ("reject" in picked && picked.reject === "no-headroom" && (await waitForShortHold())) picked = await pickIdentity(app, deps, await exhaustedNames(), model, false, pinned);
  if (affinity && affinitySession !== undefined && pinned !== undefined && !(pinReadAt !== undefined && affinity.recentRead(pinReadAt)) && "identity" in picked && picked.identity !== pinned) {
    // The preferred member could not serve. This replica may hold an old copy of the pin (another replica can have moved it within the trust
    // time), so read the store once, within the lookup budget, and prefer the stored member when it can serve. A lookup that read the store
    // a moment ago (younger than the lookup budget) already has the stored pin: no second read (it would cost the budget twice). After a
    // wait for a short hold the read is older, so the store is read again: another request of the session may have moved the pin.
    const stored = await affinity.reread(app.provider, app.name, affinitySession);
    if (stored !== undefined && stored !== pinned) {
      pinned = stored;
      const again = await pickIdentity(app, deps, await exhaustedNames(), model, false, stored);
      if ("identity" in again) picked = again;
    }
  }
  if ("reject" in picked && picked.reject === "no-headroom" && app.target.kind === "pool") {
    // Nobody has headroom and a quota hold stands in the way. The hold only ends early on a live usage reading, and the
    // usage endpoint itself answers 429 for full accounts, so a reset spent out of band (or an early provider reset) would
    // otherwise wait out the whole week. At most once per interval and member, this request goes to the held member:
    // the provider's own answer is the ground truth (a 200 ends the hold; a refusal renews it and passes through).
    const held = await exhaustedNames();
    const probe = claimProbe(held);
    if (probe !== undefined) {
      const p = await pickIdentity(app, deps, new Set([...held].filter((n) => n !== probe)), model);
      if ("identity" in p) {
        log(JSON.stringify({ event: "quota_probe", app: app.name, provider: app.provider, identity: p.identity, ...(model !== undefined ? { model } : {}) }));
        picked = p;
      } else releaseProbeClaim(probe);
    }
  }
  if (app.target.kind === "pool" && "identity" in picked) {
    // Recheck immediately before a send. Held replays must not bypass the configured reserve.
    const current = usageForModel(await deps.usageFor(app.provider, picked.identity).catch(() => undefined), model);
    const currentUtil = reserveUtilisationOf(current);
    if (currentUtil !== undefined && currentUtil >= (app.reservePercent ?? DEFAULT_RESERVE_PERCENT) && !creditsCoverFullWindow(app, current)) picked = { reject: "no-headroom" };
  }
  if (ownGeminiTrial && (!("identity" in picked) || picked.identity !== ownGeminiTrial.member)) releaseGeminiTrial?.();
  if (autoReset && "reject" in picked && picked.reject === "no-headroom" && !autoResetSignal.aborted) {
    // The cached full-pool probe (any age) is one provider call per interval and pool state, like a quota-hold probe.
    // The claim key holds each member's weekly reset time, so a changed reset time ends the wait before the interval does.
    // The reading's capture time stays out of the key: Codex usage is re-read often and would give a new key each time.
    /** The flight of a probe that another request of this replica runs now: this request may wait for it. */
    let followed: FullPoolFlight | undefined;
    const fullCandidate = async (claim = false): Promise<string | undefined> => {
      const members = await eligibleMembers(app, deps);
      const candidate = members.find((name) => !holds.has(exKey(name)));
      if (candidate === undefined) return undefined;
      const configured = await allowedMembers(app, deps);
      const readings = await Promise.all(configured.map((name) => deps.usageFor(app.provider, name)));
      // Any age: selection refused this request on the same cached figure. The provider's 429 and the fresh reads in recovery decide the spend.
      const checkedAt = deps.now().getTime();
      if (!isAutoResetProvider(app.provider)) return undefined;
      const resets = readings.map((reading) => exhaustedWeeklyReset(reading, checkedAt, app.provider as AutoResetProvider, Infinity));
      if (resets.some((reset) => reset === undefined)) return undefined;
      // A reset time without its own `reset_at` is `now + seconds left` and moves about 1 s per read: the key uses whole minutes.
      const key = `${FULL_POOL_PROBE_PREFIX}${app.provider}:${configured.map((name, i) => `${name}@${Math.floor((resets[i] as number) / 60_000)}`).join(",")}`;
      if ((probes.get(key) ?? 0) > checkedAt) {
        if (!claim) followed = fullPoolFlights.get(key);
        return undefined;
      }
      if (claim) {
        // A client that left while this check ran claims nothing: the abort path has already cleared the claim state.
        if (autoResetSignal.aborted) return undefined;
        // Claim at once (no await after the check). The key stays in flight for the longest probe and recovery, so a
        // request that arrives meanwhile does not probe too. A failed probe lengthens it to the interval; success clears it.
        for (const [k, until] of probes) if (k.startsWith(FULL_POOL_PROBE_PREFIX) && until <= checkedAt) probes.delete(k);
        probes.set(key, checkedAt + FULL_POOL_PROBE_IN_FLIGHT_MS);
        fullPoolProbeKey = key;
        settleFullPoolFlight();
        fullPoolFlight = newFullPoolFlight(key);
        fullPoolFlights.set(key, fullPoolFlight);
      }
      return candidate;
    };
    // Only a pool with auto-reset on may probe. Another pool of the provider that is on does not count.
    const poolEnabled = async (): Promise<boolean> => {
      const members = await eligibleMembers(app, deps);
      return autoReset.enabledFor ? autoReset.enabledFor(members) : enabled();
    };
    const canProbe = await untilStopped(autoResetSignal, async () =>
      await fullCandidate() !== undefined && await poolEnabled()).catch(() => false);
    if (!canProbe && followed !== undefined && !autoResetSignal.aborted) {
      // Another request of this replica renews the pool now. Codex clients do not hold a refused request, so this one waits for
      // the renewal (at most its probe and recovery), then selects again: a restored pool has published readings with room.
      await waitForFlight(followed, autoResetSignal);
      if (!autoResetSignal.aborted) picked = await pickIdentity(app, deps, await exhaustedNames(), model);
    }
    if (canProbe) {
      releaseCodexProbe = await codexProbeGate.acquire(CODEX_PROBE_WAIT_MS, autoResetSignal);
      if (releaseCodexProbe) {
        const probe = await untilStopped(autoResetSignal, () => fullCandidate(true)).catch(() => undefined);
        if (probe !== undefined && !autoResetSignal.aborted) {
          cachedQuotaProbe = true;
          picked = { identity: probe };
        } else {
          clearFullPoolProbe(); // Claimed but not sent: no wait.
          releaseCodexProbe();
          releaseCodexProbe = undefined;
          picked = await pickIdentity(app, deps, await exhaustedNames(), model);
        }
      }
    }
  }
  const pick = picked;
  if ("reject" in pick) {
    if (pick.reject === "login-dead") return allPoolLoginsDead();
    const why = pick.reject === "reserve" ? "identity is at its usage reserve" : pick.reject === "no-identities" ? `no identities configured for ${app.provider}` : "no pool member has headroom below the reserve";
    const reason = pick.reject === "no-headroom" && app.target.kind === "pool" && (await exhaustedNames()).size > 0 ? "no-headroom:exhausted" : pick.reject;
    deps.metrics.rejection(app.name, pick.reject === "reserve" ? "reserve" : pick.reject === "no-identities" ? "no_identities" : "no_headroom");
    // Out of capacity (or at the reserve): answer in the provider's own limit shape so its CLI shows its built-in limit handling.
    const out = await outOfCapacity(pick.reject, reason, why);
    if (out) return out;
    return reject(429, why, identityForRow, model, reason);
  }

  const upstreamUrl = (route?.kind === "upstream" ? route.url : adapter.upstreamBase(style) + rest) + url.search;
  const replayable = body.kind !== "stream";
  const injectFlag = process.env.AIS_GATEWAY_STREAM_USAGE_INJECT;
  const encoding = req.headers.get("content-encoding")?.trim().toLowerCase();
  const injectUsage = (injectFlag === "1" || injectFlag === "true") && route === undefined &&
    (app.provider === "subq" || app.provider === "kimi") && style === "openai" &&
    req.method === "POST" && /^(?:\/v1)?\/chat\/completions\/?$/.test(rest) && (!encoding || encoding === "identity");
  let outgoingUsage = injectUsage && body.kind === "buffered" ? streamUsage(body.bytes, true) : undefined;

  /** Answers that the adapter's `prepare` refused (slug as value): not sent upstream, so never an upstream error. */
  const refusals = new WeakMap<Response, string>();
  const refusal = (res: Response, slug: string): Response => {
    refusals.set(res, slug);
    return res;
  };
  const refusalAnswer = (r: RequestRefusal["refuse"]): Response =>
    r.family
      ? new Response(JSON.stringify(refusalBody({ status: r.status === 404 ? 404 : 403, family: r.family, slug: r.slug, reason: r.message }, req.method, app.name, rest)), { status: r.status, headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: r.slug } })
      : providerError(style, r.status, r.message, r.slug);
  const send = (cred: ProviderCredential, signal = ctrl.signal, attemptSpanId?: string): Promise<Response> => {
    // A client that is already gone gets no upstream call.
    if (req.signal.aborted || signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    checkShortWaitDrain();
    let headers = upstreamHeaders(adapter, cred, req.headers);
    if (trace && attemptSpanId) {
      headers.set("traceparent", formatTraceparent(trace.traceId, attemptSpanId, trace.traceFlags));
    }
    const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, signal, redirect: "manual" };
    // Bun's own 300 s fetch timeout must not abort a slow upstream LLM call (a long first-token wait).
    // The client abort, the drain and the call budget still cancel it through `signal`.
    (init as { timeout?: boolean }).timeout = false;
    if (body.kind === "buffered" && body.bytes.length > 0) init.body = outgoingUsage?.rewritten ?? body.bytes;
    else if (body.kind === "stream") {
      init.body = body.stream;
      init.duplex = "half";
    }
    let target = upstreamUrl;
    let streamFault: (() => RequestRefusal | undefined) | undefined;
    if (adapter.prepare && route === undefined) {
      // The provider adapts the client's call (Gemini: the host the client named, and the member's own project in the leading `project` member).
      // A body over the replay cap goes through the provider's streaming form: it is rewritten as it passes and never held.
      const input = { cred, style, method: req.method, rest, search: url.search, headers: req.headers, ...(publicModel ? { publicModel } : {}) };
      const prepared = body.kind === "stream" && adapter.prepareStream ? adapter.prepareStream({ ...input, body: body.stream, ...(geminiKnown ? { known: geminiKnown } : {}), onModel: (m) => { model = m; } }) : adapter.prepare({ ...input, body: body.kind === "buffered" ? body.bytes : undefined });
      // A refusal is the gateway's own answer to the request or the login, not an upstream failure: it is logged as `rejected`.
      if (!prepared) return Promise.resolve(refusal(providerError(style, 404, "this path is not available through the gateway", "path_denied"), "path_denied"));
      if ("refuse" in prepared) {
        const r = prepared.refuse;
        const answer = refusalAnswer(r);
        return Promise.resolve(refusal(answer, r.slug));
      }
      if ("fault" in prepared) streamFault = prepared.fault;
      target = prepared.url;
      // A GET or HEAD carries no body (an empty one would make fetch refuse the call).
      if (!(prepared.body instanceof Uint8Array && prepared.body.length === 0 && (req.method === "GET" || req.method === "HEAD"))) init.body = prepared.body;
      else delete init.body;
      if ("fault" in prepared) init.duplex = "half";
      if (prepared.ownHeaders) {
        // Only the adapter's own headers go: the client's headers (SDK metadata, a billing project) stay here.
        headers = new Headers(prepared.ownHeaders);
        headers.set("accept-encoding", "identity");
        for (const [k, v] of Object.entries(adapter.authHeaders(cred, new Headers()))) headers.set(k, v);
        init.headers = headers;
      } else if (prepared.setHeaders) {
        for (const [k, v] of Object.entries(prepared.setHeaders)) headers.set(k, v);
      }
    }
    if (app.provider === "gemini") {
      geminiCall.project = cred.projectId;
      geminiCall.ua = geminiUaKind(req.headers.get("user-agent"));
      geminiCall.host = "daily";
    }
    // A streamed body that stopped on a fault (a duplicate project, a stored resource) never reaches Google whole: the client gets the refusal.
    const faulted = (): Response | undefined => {
      const r = streamFault?.();
      return r ? refusal(refusalAnswer(r.refuse), r.refuse.slug) : undefined;
    };
    const first = deps.fetch(target, init).catch((err: unknown) => {
      const answer = faulted();
      if (answer) return answer;
      throw err;
    });
    // A client call is forwarded once with the client's own `User-Agent`; Google's answer, also a 403 VALIDATION_REQUIRED, goes back unchanged.
    return first.then((res) => {
      if (!refusals.has(res)) {
        const answer = faulted();
        if (answer) {
          void discard(res);
          return answer;
        }
      }
      // The member's token goes to the one Code Assist host only. A redirect is never followed (`redirect: "manual"`) and never relayed
      // (its `Location` could name another host): it is an upstream error.
      if (app.provider === "gemini" && res.status >= 300 && res.status < 400) {
        void discard(res);
        return providerError(style, 502, "the Gemini upstream answered with a redirect, which the gateway never follows", "upstream_redirect");
      }
      if (autoReset && res.status === 429) {
        const receivedAt = performance.now();
        const provider429At = deps.now().getTime();
        quotaReceipts.set(res, { deadlineAt: receivedAt + AUTO_RESET_HOLD_MS, provider429At });
      }
      return res;
    });
  };

  /** One attempt for `identity`, including at most one 401 refresh and retry. */
  const attempt = async (ident: string, signal = ctrl.signal, holdName = ident): Promise<Response> => {
    const attemptNum = trace ? trace.nextAttempt() : 0;
    const attemptSpanId = trace ? randomSpanId() : undefined;
    const attemptStartMono = trace ? performance.now() : 0;
    const attemptStartWallMs = trace ? startedWallMs + Math.max(0, attemptStartMono - started) : 0;
    const recordAttempt = (httpStatus: number | undefined, error: boolean, reason?: string): void => {
      if (!trace || !deps.otel || !attemptSpanId) return;
      deps.otel.recordAttemptSpan({
        traceId: trace.traceId,
        spanId: attemptSpanId,
        parentSpanId: trace.rootSpanId,
        startTimeMs: attemptStartWallMs,
        endTimeMs: attemptStartWallMs + Math.max(0, performance.now() - attemptStartMono),
        provider: app.provider,
        ...(model !== undefined ? { model } : {}),
        app: app.name,
        identity: ident,
        attempt: attemptNum,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        error,
        ...(reason !== undefined ? { reason } : {}),
      });
    };
    try {
      let cred = await deps.creds.get(app.provider, ident);
      const checkedSend = async (): Promise<Response> => {
        if (app.provider === "gemini" && app.target.kind === "pool") {
          // A refusal can arrive while this request gets or refreshes the credential.
          const keys = holdKeysFor(holdName);
          const trial = ownGeminiTrial?.member === holdName ? ownGeminiTrial : undefined;
          if (geminiRetryPending(holdName, keys, deps.now().getTime()) ||
            keys.some((key) => {
              const soft = holds.get(key)?.false429;
              return soft && (!trial || soft.trial !== trial.promise);
            }) ||
            trial?.holds.some(({ key, hold }) => holds.get(key)?.false429 !== hold)) {
            throw geminiSendHeld;
          }
        }
        const res = await send(cred, signal, attemptSpanId);
        if (signal.aborted) {
          void discard(res);
          signal.throwIfAborted();
        }
        return res;
      };
      let res = await checkedSend();
      if (res.status === 401 && adapter.refreshable && !side) {
        try {
          cred = await deps.creds.refreshAfter401(app.provider, ident, cred.accessToken);
        } catch (err) {
          if (err instanceof RefreshCooldownError || err instanceof NotRefreshableError) {
            if ((app.target.kind === "pool" && replayable) || codeAssist) {
              // A pool member whose refresh cannot run is held back and the next member tries the request. A Code Assist call never
              // gets the 401 itself: agy does not retry a 401, it ends the turn with an error (R8c), so the client gets the gateway's 502.
              await discard(res);
              throw err;
            }
            recordAttempt(res.status, res.status >= 400);
            return res; // pass the upstream 401 through
          }
          if (!replayable) {
            recordAttempt(res.status, res.status >= 400);
            return res; // The body cannot be replayed anyway: the client sees the 401.
          }
          await discard(res);
          throw err;
        }
        // The credential is refreshed for the next request; a streamed body cannot be sent again.
        if (!replayable) {
          recordAttempt(res.status, res.status >= 400);
          return res;
        }
        await discard(res);
        res = await checkedSend();
        // A second 401 on a Code Assist call never reaches the client (agy does not retry a 401: it ends the turn with an error, R9c).
        // The member counts as a credential failure: a pool holds it back and gives the request to the next member, and the client gets
        // the gateway's 502 when nobody serves.
        if (res.status === 401 && codeAssist) {
          await discard(res);
          throw new GatewayCredentialError("refresh-failed", app.provider, ident);
        }
      }
      recordAttempt(res.status, res.status >= 400);
      return res;
    } catch (err) {
      const reason = err === geminiSendHeld
        ? "send_held"
        : ctrl.signal.aborted || signal.aborted
          ? "aborted"
          : err instanceof GatewayCredentialError
            ? `credential:${err.code}`
            : failureName(err);
      recordAttempt(undefined, true, reason);
      throw err;
    }
  };

  /**
   * A Gemini 429. `QUOTA_EXHAUSTED` is the long refusal: the member is held until the reset that Google names. Any other 429
   * (`RESOURCE_EXHAUSTED`, with a `RetryInfo` delay or without) is a short refusal: the member rests for that delay (at most a
   * minute) and the pool serves the call from the next member. Both are quota answers for the failover: the next member gets the call.
   */
  const geminiQuota = async (res: Response, signal?: AbortSignal): Promise<{ quota: boolean; res: Response }> => {
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole) return { quota: false, res: p.res };
    const now = deps.now().getTime();
    const limit = classifyGeminiError(429, p.bytes, now);
    // A refusal that the pool answers with the next member is not a request row, so its own line says what Google said.
    const google = geminiRefusalLog(p.bytes, geminiCall.project, geminiCall.method);
    log(JSON.stringify({ event: "gemini_refusal", app: app.name, ...geminiLogFields(), http: 429, kind: limit.kind, ...(google ? { google } : {}) }));
    // The label comes from the client, so only a model of the app's live pool list is a label; any other is "other".
    const listed = model === undefined ? undefined : await geminiState.liveModels(app.name, deps.now().getTime(), () => listAppModels(app, deps, AbortSignal.timeout(LIVE_MODELS_READ_MS)).then((l) => new Set(l.map((e) => e.id)))).catch(() => undefined);
    deps.metrics.geminiRefusal?.(app.name, model !== undefined && listed?.has(model) ? model : "other", limit.kind === "quota" ? "quota" : "rate");
    const headers = new Headers(p.res.headers);
    const headerAt = retryAfterTime(headers, now);
    const retryInfo = limit.kind === "quota" || limit.kind === "rate" ? limit.retryAfterSec : undefined;
    const infoAt = retryInfo === undefined ? undefined : now + retryInfo * 1000;
    const timing: GeminiHoldTiming = { observedAt: now, ...(model !== undefined ? { model } : {}) };
    if (headerAt !== undefined) timing.retry = { at: headerAt, source: "retry_after" };
    else if (infoAt !== undefined && !Number.isNaN(new Date(infoAt).getTime())) timing.retry = { at: infoAt, source: "retry_info" };
    if (limit.kind === "quota") {
      headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
      headers.set(GEMINI_LIMIT_HEADER, "quota");
      if (geminiQuotaModel(p.bytes) !== undefined) headers.set(GEMINI_SCOPE_HEADER, "model");
      if (limit.resetAtSec !== undefined) {
        headers.set(SUBSCRIPTION_RESET_HEADER, String(limit.resetAtSec));
        timing.reset = { at: limit.resetAtSec * 1000, source: limit.resetSource };
      }
    } else {
      const wait = timing.retry ? (timing.retry.at - now) / 1000 : GEMINI_RATE_HOLD_DEFAULT_S;
      headers.set("retry-after", String(Math.min(60, Math.max(1, Math.ceil(wait)))));
      headers.set(GEMINI_LIMIT_HEADER, "rate");
    }
    // The client must come back by the probe interval, or it never sends the request that wakes the hold: the headers and the RetryInfo of
    // the answer are capped. The reset time in the message, the ErrorInfo and the reset header stay Google's real time.
    let answerBody: ReadableStream<Uint8Array> | Uint8Array | null = p.res.body;
    if (Number(headers.get("retry-after")) > GEMINI_CLIENT_RETRY_CAP_S) {
      headers.set("retry-after", String(GEMINI_CLIENT_RETRY_CAP_S));
      const capped = cappedRetryInfo(p.bytes);
      if (capped) { answerBody = capped; headers.delete("content-length"); }
    }
    const answer = new Response(answerBody, { status: p.res.status, statusText: p.res.statusText, headers });
    geminiRefusalTimes.set(answer, timing);
    return { quota: true, res: answer };
  };
  /** Members this request blocked (a suspension): the marker is written once for each. */
  const blockedHere = new Set<string>();
  /**
   * A ledger row with the status only, for the Gemini call a member refused for a limit or a suspension when the pool hands the
   * request to the next member. No tokens and no metric: the request itself keeps its one row and its one request count.
   */
  const noteRefusedAttempt = (member: string, httpStatus: number): void => {
    if (metaCall) return; // a refused list or probe is meta: no ledger row
    try {
      deps.ledger.push({
        ts: deps.now().toISOString(),
        app: app.name,
        provider: app.provider,
        identity: member,
        status: "upstream_error",
        httpStatus,
        latencyMs: Math.round(performance.now() - started),
        streamed: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        ...(model !== undefined ? { model } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(client ? { client } : {}),
        ...(project ? { project } : {}),
      });
    } catch {
      // Observation must never affect the response.
    }
  };
  /**
   * A Gemini suspension (403 or 412 TOS_VIOLATION): the member is blocked now and the pool gives the request to the next member. The
   * answer is kept as it is: it reaches the client when no member is left, never the pool's limit answer. Any other 403 or 412 is an
   * ordinary refusal of the request: it passes through, and the member is neither held nor blocked.
   */
  const geminiSuspension = async (res: Response, name: string, signal?: AbortSignal): Promise<{ quota: boolean; res: Response; suspended?: true }> => {
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole || !isGeminiSuspension(res.status, p.bytes)) return { quota: false, res: p.res };
    blockedHere.add(name);
    await deps.creds.markBlocked?.(app.provider, name, res.status).catch(() => undefined);
    return { quota: true, res: p.res, suspended: true };
  };

  /** 429 is quota or rate limit. 402 is a payment-required signal some providers use for exhausted credit. A 403 counts only when its (bounded) JSON body names a quota error type or code. */
  const isQuota = async (res: Response, name: string, signal?: AbortSignal): Promise<{ quota: boolean; res: Response; relay?: true; suspended?: true }> => {
    if (side) return { quota: false, res }; // a side route's 402/403/429 is its own, not a sign this login is out of quota
    if (res.headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1" || res.headers.has(GEMINI_LIMIT_HEADER)) return { quota: true, res };
    if (app.provider === "gemini" && (res.status === 403 || res.status === 412)) return geminiSuspension(res, name, signal);
    if (app.provider === "gemini" && res.status === 429) return geminiQuota(res, signal);
    if (res.status === 402 || res.status === 429) {
      const receipt = quotaReceipts.get(res);
      // Claude proves an exhausted subscription with its headers, so no body is needed. Recovery needs a receipt for this response.
      const claudeProof = res.status === 429 && app.provider === "claude" && provesSubscriptionExhaustion(res.headers);
      if (claudeProof && !receipt) return { quota: true, res };
      let initialSignal = !firstQuota && receipt ? startRecovery(receipt.deadlineAt) : undefined;
      if (initialSignal && receipt) {
        const active = await untilStopped(initialSignal, enabled).catch(() => undefined);
        if (ctrl.signal.aborted) {
          void discard(res);
          ctrl.signal.throwIfAborted();
        }
        // The headers prove the exhaustion, so a failed or late setting read must not stop failover to the next member.
        if (claudeProof && active !== true) {
          releaseAutoReset?.();
          return { quota: true, res };
        }
        if (active === undefined || initialSignal.aborted || performance.now() >= receipt.deadlineAt) {
          releaseAutoReset?.();
          return { quota: false, res, relay: true };
        }
        if (active === false) {
          releaseAutoReset?.();
          initialSignal = undefined;
        }
      }
      // If inspection stops, return the buffered prefix and the pending read with the rest of the body.
      const p = await peek(res, ERROR_PEEK_BYTES, initialSignal ?? signal, initialSignal !== undefined);
      if (ctrl.signal.aborted) {
        void discard(p.res);
        ctrl.signal.throwIfAborted();
      }
      if (initialSignal && receipt && (initialSignal.aborted || performance.now() >= receipt.deadlineAt)) {
        releaseAutoReset?.();
        return { quota: false, res: p.res, relay: true };
      }
      const quota = claudeProof || (p.whole && isSubscriptionUsageBody(p.bytes));
      // Only an account-wide limit can be renewed. A rejection of one model window is not a reset case.
      const recoverable = receipt && p.whole && (claudeProof ? !isModelScopedRejection(res.headers) : isCodexSubscription429(p.bytes));
      if (recoverable && !firstQuota && initialSignal) {
        firstQuota = {
          ...receipt,
          identity: name === identity ? identity : await untilStopped(initialSignal, () => canon(name)).catch(() => name),
          name,
          bytes: p.bytes,
          headers: new Headers(res.headers),
          statusText: res.statusText,
        };
        recoverySignal = initialSignal;
      } else if (initialSignal) {
        releaseAutoReset?.();
      }
      if (!quota && !(recoverable && firstQuota)) return { quota: false, res: p.res };
      const headers = new Headers(p.res.headers);
      headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
      const reset = subscriptionResetAt(p.bytes);
      if (reset !== undefined) {
        headers.set(SUBSCRIPTION_RESET_HEADER, String(reset));
        limitResets.push({ resetAtSec: reset, claim: "long" });
      }
      return { quota: true, res: new Response(p.res.body, { status: p.res.status, statusText: p.res.statusText, headers }) };
    }
    if (res.status !== 403) return { quota: false, res };
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    const quota = p.whole && isSubscriptionUsageBody(p.bytes);
    if (!quota) return { quota: false, res: p.res };
    const headers = new Headers(p.res.headers);
    headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
    const reset = subscriptionResetAt(p.bytes);
    if (reset !== undefined) {
      headers.set(SUBSCRIPTION_RESET_HEADER, String(reset));
      limitResets.push({ resetAtSec: reset, claim: "long" });
    }
    return { quota: true, res: new Response(p.res.body, { status: p.res.status, statusText: p.res.statusText, headers }) };
  };


  type GeminiCapacityCheck =
    | { capacity: false; res: Response }
    | { capacity: true; res: Response; delayMs: number; until: number };
  const checkGeminiCapacity = async (res: Response, name: string, signal?: AbortSignal): Promise<GeminiCapacityCheck> => {
    if (app.provider !== "gemini" || side || !isModelCall(req.method, rest) || res.status !== 503) {
      return { capacity: false, res };
    }
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole) return { capacity: false, res: p.res };
    const now = deps.now().getTime();
    const limit = classifyGeminiError(503, p.bytes, now);
    if (limit.kind !== "capacity") return { capacity: false, res: p.res };
    const secs = Math.min(GEMINI_CAPACITY_BACKOFF_MAX_S, Math.max(1, Math.ceil(limit.retryAfterSec ?? GEMINI_CAPACITY_BACKOFF_DEFAULT_S)));
    const delayMs = secs * 1000;
    const until = now + delayMs;
    if (model !== undefined) geminiState.setModelBackoff(model, until, "MODEL_CAPACITY_EXHAUSTED");
    if (delayMs > MODEL_CAPACITY_WAIT_MAX_MS && app.target.kind === "pool") holdModelCapacity(name, until);
    return { capacity: true, res: p.res, delayMs, until };
  };

  /** A bounded stream prefix may confirm subscription exhaustion before the client sees any response event. */
  const retryable = async (res: Response, signal?: AbortSignal): Promise<{ retry?: RetryInfo; res: Response }> => {
    if (side || !isModelCall(req.method, rest)) return { res };
    const requestId = upstreamRequestId(res.headers);
    if (res.status === 200 && (res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const p = await peekFirstEvent(res, ERROR_PEEK_BYTES, signal);
      if (p.first.state !== "error") return { res: p.res };
      if (isSubscriptionUsageError(p.first.errorType, p.first.errorCode, p.first.errorMessage)) {
        const headers = new Headers(p.res.headers);
        headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
        const id = requestId ?? p.first.requestId;
        return { retry: { reason: "server_error", quota: true, http: 200, errorType: p.first.errorType, ...(id ? { requestId: id } : {}) }, res: new Response(p.res.body, { status: 200, headers }) };
      }
      return { res: p.res };
    }
    return { res };
  };

  /**
   * `retryable`, but a body that breaks while it is read gives a failed result (no `res`, a `server_error` retry) and
   * not an exception, so the next member still gets the request. A client that is gone still throws.
   */
  const classify = async (res: Response, signal?: AbortSignal): Promise<{ retry?: RetryInfo; res?: Response }> => {
    try {
      return await retryable(res, signal);
    } catch (err) {
      if (req.signal.aborted || ctrl.signal.aborted || signal?.aborted) throw err;
      // A no-op when the peek already locked the body; it frees the connection when the failure came earlier.
      await discard(res);
      return { retry: { reason: "server_error", http: res.status, errorType: "read_failed" } };
    }
  };

  /**
   * Recovery uses the member that supplied fresh headroom and sends one replay. `own` has the deadline and the drain but not the
   * client. A client that leaves stops the renewal until its spend is sent. After that the renewal runs on, because the credit is
   * spent and followers wait for the result. A restored pool then loses its holds, and `res` is absent as nobody waits for it.
   * `res` is absent too when the pool is restored but the replay gives no answer for the client (the deadline, a replay that is
   * not ok, not whole or not passing, an error). The member still returns, so the caller starts no wait on a pool that has room.
   * A replay that is itself a quota refusal is the exception: a 402, a 429 that proves the quota (Claude: the headers; other
   * providers: a usage-limit body), or a usage-limit event. The member is held again and `recover` returns nothing, so the wait
   * starts as after a failed renewal. A short rate-limit 429 proves nothing: the member is kept and no wait starts.
   */
  const recover = async (own: AbortSignal, { deadlineAt, provider429At }: QuotaReceipt): Promise<{ res?: Response; identity: string; name: string } | undefined> => {
    if (!autoReset) return undefined;
    let unused: Response | undefined;
    let spendSent = false;
    const early = new AbortController();
    const leave = () => { if (!spendSent) early.abort(ctrl.signal.reason); };
    ctrl.signal.addEventListener("abort", leave, { once: true });
    if (ctrl.signal.aborted) leave();
    const signal = AbortSignal.any([own, early.signal]);
    /** Set once the pool is restored. Any later failure keeps it: the pool has room, so no wait may start. */
    let kept: { identity: string; name: string } | undefined;
    try {
      return await untilStopped(signal, async () => {
        const members = await allowedMembers(app, deps);
        const names = new Map(await Promise.all(members.map(async (name) => [await canon(name), name] as const)));
        signal.throwIfAborted();
        const input = {
          members: [...names.keys()],
          reservePercent: app.reservePercent ?? DEFAULT_RESERVE_PERCENT,
          model,
          signal,
          deadlineAt,
          provider429At,
          onSpendStarted: () => { spendSent = true; },
        };
        const restored = await autoReset.recover(input);
        if (restored === undefined) return undefined;
        const name = names.get(restored);
        if (name === undefined) return undefined;
        // The pool has room again, also when the client has left or a stop follows at once: no member stays held and no wait starts.
        // The member is kept before any stop check, so a drain or the deadline here cannot start a wait.
        kept = { identity: restored, name };
        releaseHolds(name);
        signal.throwIfAborted();
        if (ctrl.signal.aborted) return kept;
        // The renewal is done and client-proof. The replay is for the client, so it stops when the client leaves.
        const replay = AbortSignal.any([own, ctrl.signal]);
        // A client that left after the renewal: the pool is restored and nobody waits for the replay.
        try {
          const credential = await deps.creds.get(app.provider, restored);
          replay.throwIfAborted();
          const res = await send(credential, replay);
          if (replay.aborted) {
            void discard(res);
            return kept;
          }
          unused = res;
          if (!res.ok) {
            // A 402 or a proven quota 429 means the member has no room after all: hold it and keep the wait (no `kept`).
            // A short rate-limit 429 proves nothing about the quota: the pool stays restored and starts no wait.
            if (res.status === 402) {
              holdQuota(name, res);
              return undefined;
            }
            if (res.status === 429) {
              let headers = res.headers;
              let proven = app.provider === "claude" && provesSubscriptionExhaustion(headers);
              if (app.provider !== "claude") {
                // Other providers prove it in the (bounded) body: only a usage-limit error counts.
                const peeked = await peek(res, ERROR_PEEK_BYTES, replay);
                unused = peeked.res;
                if (replay.aborted) return kept;
                proven = peeked.whole && (isCodexSubscription429(peeked.bytes) || isSubscriptionUsageBody(peeked.bytes));
                if (proven) {
                  // The marker gives the long exhaustion hold of an ordinary proven 429, not the short rate-limit hold.
                  headers = new Headers(peeked.res.headers);
                  headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
                  // The body reset time makes the hold last until the real reset, as for a first proven quota 429.
                  const reset = subscriptionResetAt(peeked.bytes);
                  if (reset !== undefined) {
                    headers.set(SUBSCRIPTION_RESET_HEADER, String(reset));
                    limitResets.push({ resetAtSec: reset, claim: "long" });
                  }
                }
              }
              if (!proven) return kept;
              holdQuota(name, new Response(null, { status: res.status, headers }));
              return undefined;
            }
            return kept;
          }
          if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
            // Codex events need the renewal reader. Other providers use the general first-event check.
            const peeked = await peekFirstEvent(res, ERROR_PEEK_BYTES, replay, app.provider === "codex");
            unused = peeked.res;
            if (replay.aborted) return kept;
            if (peeked.first.state === "error") {
              let fields: FirstEvent = peeked.first;
              if (app.provider === "codex") {
                // The Codex renewal reader names no error fields. The general reader finds them in the bytes it has already read.
                const again = await peekFirstEvent(peeked.res, ERROR_PEEK_BYTES, replay);
                unused = again.res;
                if (replay.aborted) return kept;
                fields = again.first;
              }
              if (fields.state === "error" && isSubscriptionUsageError(fields.errorType, fields.errorCode, fields.errorMessage)) {
                // A usage-limit event in the replay stream is a quota refusal too: hold the member and keep the wait.
                const headers = new Headers(peeked.res.headers);
                headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
                holdQuota(name, new Response(null, { status: res.status, headers }));
                return undefined;
              }
            }
            if (peeked.first.state !== "pass") return kept;
          } else if (res.body) {
            const peeked = await peek(res, REPLAY_LIMIT_BYTES, replay);
            unused = peeked.res;
            if (replay.aborted) return kept;
            if (!peeked.whole) return kept;
          }
          if (performance.now() >= deadlineAt) return kept;
          const accepted = unused;
          unused = undefined;
          return { res: accepted, identity: restored, name };
        } catch {
          // A replay that broke (the client left, the deadline, a send error) is no failed renewal. The `finally` below discards `unused`.
          return kept;
        }
      });
    } catch {
      // A stop after the restore (the deadline, the drain, also at once after it) keeps the restored member: `kept` is set before
      // any stop check. A stop before the restore leaves nothing restored.
      return kept;
    } finally {
      ctrl.signal.removeEventListener("abort", leave);
      if (unused) void discard(unused);
    }
  };

  identity = await canon(pick.identity);
  /** The pool member (as named in the pool) whose answer the client gets. */
  let servedBy = pick.identity;
  let up: Response;
  try {
    // Every Code Assist call of Gemini gets the failover, model method or not.
    const poolReplay = app.target.kind === "pool" && replayable && !side && (isModelCall(req.method, rest) || codeAssist !== undefined);
    let first: Response | undefined;
    let credErr: unknown;
    try {
      if (cachedQuotaProbe) {
        // Limit the probe's wait for headers. Accepted responses keep their normal stream lifetime.
        const probeController = new AbortController();
        const abortProbe = () => probeController.abort();
        autoResetSignal.addEventListener("abort", abortProbe, { once: true });
        const timer = setTimeout(abortProbe, 5_000);
        const signal = AbortSignal.any([ctrl.signal, probeController.signal]);
        try {
          if (autoResetSignal.aborted) abortProbe();
          first = await untilStopped(signal, () => attempt(identity, signal));
        } finally {
          clearTimeout(timer);
          autoResetSignal.removeEventListener("abort", abortProbe);
          releaseCodexProbe?.();
          releaseCodexProbe = undefined;
        }

      } else {
        first = await attempt(identity, ctrl.signal, pick.identity);
      }
    } catch (err) {
      if (err === geminiSendHeld && !ctrl.signal.aborted) {
        if (ownGeminiTrial?.member === pick.identity) releaseGeminiTrial?.();
        // A held send must not leave a quota hold standing: when a member's probe slot is free, one request wakes it.
        const heldNames = app.provider === "gemini" ? await exhaustedNames() : new Set<string>();
        const probe = app.provider === "gemini" ? claimProbe(heldNames) : undefined;
        if (probe !== undefined) {
          // The probe passes the same checks as a pick-time probe: pool members, logged-out filter and the reserve recheck.
          const eligible = await pickIdentity(app, deps, new Set([...heldNames].filter((n) => n !== probe)), model);
          let allowed = "identity" in eligible && eligible.identity === probe;
          if (allowed) {
            const current = usageForModel(await deps.usageFor(app.provider, probe).catch(() => undefined), model);
            const util = reserveUtilisationOf(current);
            if (util !== undefined && util >= (app.reservePercent ?? DEFAULT_RESERVE_PERCENT) && !creditsCoverFullWindow(app, current)) allowed = false;
          }
          if (!allowed) releaseProbeClaim(probe); // no request went out: the slot stays free for the next request
          if (allowed) {
            log(JSON.stringify({ event: "quota_probe", app: app.name, provider: app.provider, identity: probe, path: "send_held", ...(model !== undefined ? { model } : {}) }));
            try {
              first = await attempt(probe, ctrl.signal, probe);
              servedBy = probe;
              identity = await canon(probe);
            } catch (probeErr) {
              if (ctrl.signal.aborted) throw probeErr;
              if (isCredentialFailure(probeErr)) await holdCredentialFailure(probe, probeErr);
              else if (probeErr !== geminiSendHeld) throw probeErr;
            }
          }
        }
        if (first === undefined) {
          deps.metrics.rejection(app.name, "no_headroom");
          return geminiPoolLimit("no-headroom:exhausted", undefined);
        }
      } else {
        if (!poolReplay || ctrl.signal.aborted || req.signal.aborted || !isCredentialFailure(err)) {
          if (ownGeminiTrial?.member === pick.identity) releaseGeminiTrial?.();
          throw err;
        }
        credErr = err;
        await holdCredentialFailure(pick.identity, err);
        if (ownGeminiTrial?.member === pick.identity) releaseGeminiTrial?.();
      }
    }
    let cur: Response | undefined = first;
    if (!poolReplay && cur) {
      if (app.target.kind === "pool") {
        // A body that cannot be replayed (streamed, over the replay cap) gets no failover, but its quota answer still holds
        // the member back, so the next request does not land on the same full member.
        const q = await isQuota(cur, servedBy);
        cur = q.res;
        if (q.quota) {
          holdQuota(servedBy, cur);
          if (ownGeminiTrial?.member === pick.identity) releaseGeminiTrial?.();
        }
      }
      if (app.provider === "gemini" && !side && isModelCall(req.method, rest) && cur.status === 503) {
        const cap = await checkGeminiCapacity(cur, servedBy);
        cur = cap.res;
        if (cap.capacity) {
          if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS) {
            if (!capacityWaited && replayable) {
              capacityWaited = true;
              await discard(cur);
              await waitForModelCapacity(cap.delayMs);
              cur = await attempt(servedBy, ctrl.signal, servedBy);
              const cap2 = await checkGeminiCapacity(cur, servedBy);
              cur = cap2.res;
              if (cap2.capacity && cap2.delayMs > MODEL_CAPACITY_WAIT_MAX_MS) {
                await discard(cur);
                req.signal.removeEventListener("abort", onAbort);
                return modelCapacityLimitResponse(cap2.until, "model_capacity:backoff");
              }
            }
          } else {
            await discard(cur);
            req.signal.removeEventListener("abort", onAbort);
            return modelCapacityLimitResponse(cap.until, "model_capacity:backoff");
          }
        }
      }
    }
    if (poolReplay) {
      let quota = false;
      /** Set while the answer in `cur` is a Gemini suspension: the next member gets the request, and the answer stands when none is left (never the pool's limit answer). */
      let suspended = false;
      /** Set while the answer in `cur` is an overload or server error: the next member gets the request. It is not quota, so no member is held back for it. */
      let retry: RetryInfo | undefined;
      /** Set while the answer in `cur` is a long Gemini model capacity backoff (> 30 s): try another eligible member, or return 429 when none is left. */
      let capacityFailover = false;
      let capacityLongUntil: number | undefined;
      /** Members that answered an overload or server error: not asked again for this request, whatever a short-hold wait clears. */
      const overloaded = new Set<string>();
      if (cur) {
        const cap = await checkGeminiCapacity(cur, servedBy);
        cur = cap.res;
        if (cap.capacity) {
          if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS) {
            if (!capacityWaited && replayable) {
              capacityWaited = true;
              await discard(cur);
              cur = undefined;
              await waitForModelCapacity(cap.delayMs);
              const excluded = new Set([...(await exhaustedNames()), pick.identity]);
              const alt = await pickIdentity(app, deps, excluded, model);
              const retryName = "identity" in alt ? alt.identity : pick.identity;
              cur = await attempt(retryName, ctrl.signal, retryName);
              servedBy = retryName;
              identity = await canon(retryName);
              const cap2 = await checkGeminiCapacity(cur, retryName);
              cur = cap2.res;
              if (cap2.capacity && cap2.delayMs > MODEL_CAPACITY_WAIT_MAX_MS) {
                capacityFailover = true;
                capacityLongUntil = cap2.until;
              }
            }
          } else {
            capacityFailover = true;
            capacityLongUntil = cap.until;
          }
        }
        if (cur && !capacityFailover) {
          const q = await isQuota(cur, servedBy);
          cur = q.res;
          quota = q.quota;
          suspended = q.suspended === true;
          if (quota && !suspended) holdQuota(servedBy, cur);
          else if (!q.relay) {
            const o = await classify(cur);
            cur = o.res;
            retry = o.retry;
            if (retry?.quota) {
              quota = true;
              holdQuota(servedBy, cur!);
              retry = undefined;
            } else if (retry) overloaded.add(servedBy);
            if (!cur) credErr = credErr ?? new Error("upstream answer unreadable");
          }
          if ((quota || suspended || !cur || retry) && ownGeminiTrial?.member === servedBy) releaseGeminiTrial?.();
        } else if (capacityFailover && ownGeminiTrial?.member === servedBy) {
          releaseGeminiTrial?.();
        }
      }
      // Every quota answer before the first byte marks that member exhausted until its reset (or briefly for a burst
      // 429), and a credential failure holds the member back; then the next eligible member gets the replayed body,
      // until one answers or none is left (the last answer then stands, or the credential error if there was none).
      const tried = new Set<string>();
      let name = servedBy;
      const whileRecovering = <T>(work: () => Promise<T>): Promise<T> => recoverySignal ? untilStopped(recoverySignal, work) : work();
      try {
        while (quota || suspended || !cur || retry || capacityFailover) {
          tried.add(name);
          const next = await whileRecovering(async () => pickIdentity(app, deps, new Set([...(await exhaustedNames()), ...tried, ...overloaded]), model));
          if (ownGeminiTrial && (!("identity" in next) || next.identity !== ownGeminiTrial.member)) releaseGeminiTrial?.();
          if (!("identity" in next)) {
            // Everyone left is only briefly held: wait for the first to free, then try the pool again from the top.
            if (next.reject !== "login-dead" && quota && !suspended && cur && !cachedQuotaProbe && !recoverySignal) {
              const waited = await waitForShortHold(app.provider === "gemini" ? overloaded : undefined);
              let acceptedElsewhere = false;
              if (remainingWait() > 0) {
                for (const member of tried) {
                  const refusal = geminiRefusals.get(member);
                  if (!refusal || !geminiState.quotaRecoveredSince(member, refusal.family, refusal.generation)) continue;
                  geminiRefusals.delete(member);
                  tried.delete(member);
                  acceptedElsewhere = true;
                }
              }
              if (waited || acceptedElsewhere) {
                if (app.provider !== "gemini") tried.clear();
                else if (retryMember !== undefined) tried.delete(retryMember);
                name = "";
                continue;
              }
            }
            break;
          }
          // A Gemini call that another member now takes: the refused call keeps a row of its own, with the status only.
          if (app.provider === "gemini" && cur && (quota || suspended)) noteRefusedAttempt(identity, cur.status);
          name = next.identity;
          // If the next identity cannot even be tried, it is skipped; the client keeps the last upstream answer.
          let second: Response;
          try {
            second = await whileRecovering(() => attempt(next.identity, recoverySignal));
          } catch (err) {
            if (err === shortWaitDrained) {
              if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
              throw err;
            }
            if (req.signal.aborted || ctrl.signal.aborted) {
              if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
              if (cur) void discard(cur);
              throw new DOMException("aborted", "AbortError");
            }
            if (recoverySignal?.aborted) {
              if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
              throw err;
            }
            if (err === geminiSendHeld && ownGeminiTrial?.member === name) releaseGeminiTrial?.();
            if (isCredentialFailure(err)) {
              credErr = err;
              await whileRecovering(() => holdCredentialFailure(name, err));
            }
            if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
            tried.add(name);
            continue;
          }
          // Check for Gemini 503 MODEL_CAPACITY_EXHAUSTED on the failover response.
          if (app.provider === "gemini" && !side && isModelCall(req.method, rest) && second.status === 503) {
            let cap = await checkGeminiCapacity(second, name, recoverySignal);
            second = cap.res;
            if (cap.capacity) {
              if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS && !capacityWaited && replayable) {
                capacityWaited = true;
                await discard(second);
                await waitForModelCapacity(cap.delayMs);
                second = await whileRecovering(() => attempt(name, recoverySignal));
                cap = await checkGeminiCapacity(second, name, recoverySignal);
                second = cap.res;
              }
              if (cap.capacity) {
                const to = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
                if (cur) void discard(cur);
                cur = second;
                identity = to;
                servedBy = next.identity;
                quota = false;
                suspended = false;
                retry = undefined;
                if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
                if (cap.delayMs > MODEL_CAPACITY_WAIT_MAX_MS) {
                  capacityFailover = true;
                  capacityLongUntil = capacityLongUntil === undefined ? cap.until : Math.min(capacityLongUntil, cap.until);
                  continue;
                }
                capacityFailover = false;
                break;
              }
            }
          }
          // The new answer is read before the old one goes: a body that breaks (in `isQuota` or `classify`) leaves the old answer standing.
          let sq: Awaited<ReturnType<typeof isQuota>>;
          let o: { retry?: RetryInfo; res?: Response };
          try {
            sq = await isQuota(second, name, recoverySignal);
            o = sq.quota || sq.relay ? { res: sq.res, retry: undefined } : await classify(sq.res, recoverySignal);
            if (o.retry?.quota && o.res) sq = { quota: true, res: o.res };
          } catch (err) {
            if (req.signal.aborted || ctrl.signal.aborted) {
              if (cur) void discard(cur);
              throw err;
            }
            if (recoverySignal?.aborted) {
              void discard(second);
              throw err;
            }
            await discard(second);
            sq = { quota: false, res: second };
            o = { retry: { reason: "server_error", http: second.status, errorType: "read_failed" } };
          }
          if (!o.res) {
            overloaded.add(name);
            if (ownGeminiTrial?.member === name) releaseGeminiTrial?.();
            credErr = credErr ?? new Error("upstream answer unreadable");
            if (!cur) retry = o.retry;
            continue;
          }
          if (!sq.quota && !o.retry) {
            releaseAutoReset?.();
            recoverySignal = undefined;
          }
          if ((quota || suspended || capacityFailover) && !sq.quota && o.res.status >= 400) {
            // Once one member is exhausted or suspended, a real error from the next member is the useful answer.
            // Do not hide it by trying another login or by synthesising a whole-pool limit.
            if (cur) void discard(cur);
            cur = o.res;
            quota = false;
            suspended = false;
            retry = undefined;
            capacityFailover = false;
            identity = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
            servedBy = next.identity;
            break;
          }
          const left = quota || suspended ? "quota" : capacityFailover ? "model_capacity" : retry ? retry.reason : "credential";
          const from = identity;
          const to = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
          if (cur) void discard(cur);
          deps.metrics.failover(app.name, left);
          try {
            log(JSON.stringify({ event: "failover", app: app.name, reason: left, from, to, ...(retry ? { http: retry.http, ...(retry.errorType ? { errorType: retry.errorType } : {}), ...(retry.requestId ? { requestId: retry.requestId } : {}) } : {}) }));
          } catch {
            // Observation must never affect the response.
          }
          cur = o.res;
          identity = to;
          servedBy = next.identity;
          quota = sq.quota;
          suspended = sq.suspended === true;
          retry = o.retry;
          capacityFailover = false;
          if (quota && !suspended) holdQuota(name, cur);
          else if (retry) overloaded.add(name);
          if ((quota || suspended || retry) && ownGeminiTrial?.member === name) releaseGeminiTrial?.();
        }
      } catch (err) {
        if (!recoverySignal?.aborted || ctrl.signal.aborted) {
          if (cur) void discard(cur);
          throw err;
        }
      }
      if (!cur) throw credErr;
      // An enabled recovery still needs fresh proof from members with failed credentials.
      if (quota && credErr && !firstQuota) {
        void discard(cur);
        throw credErr;
      }
      if (capacityFailover && capacityLongUntil !== undefined) {
        await discard(cur);
        req.signal.removeEventListener("abort", onAbort);
        return modelCapacityLimitResponse(capacityLongUntil, "model_capacity:backoff");
      }
      if (quota && firstQuota && recoverySignal) {
        const original = firstQuota;
        void discard(cur);
        const restored = await recover(recoveryOwnSignal ?? recoverySignal, original);
        releaseAutoReset?.();
        // A failed recovery starts the wait, also when the client left. A restored pool has no wait.
        if (restored) clearFullPoolProbe();
        else holdFullPoolProbe();
        if (ctrl.signal.aborted && restored?.res) void discard(restored.res);
        ctrl.signal.throwIfAborted();
        // A restored pool without a replay answer (the deadline, a failed replay) gives the client the same error as a failed renewal.
        cur = restored?.res ?? new Response(original.bytes, { status: 429, statusText: original.statusText, headers: original.headers });
        servedBy = restored?.res ? restored.name : original.name;
        identity = restored?.res ? restored.identity : original.identity;
        // A Codex client gets the provider's own 429. A Claude client keeps the pool's out-of-capacity answer, with its reset times.
        quota = restored?.res === undefined && app.provider === "claude";
      } else {
        releaseAutoReset?.();
        // A probe that the provider refused for quota without a recovery (a model window, a missing receipt) starts the wait at once.
        // Followers then select again now, not when this request ends (its answer may stream for a long time).
        // Any other 400+ answer waits for the end of the request: a repaired media answer below 400 must still end the wait.
        if (cachedQuotaProbe && quota) holdFullPoolProbe();
      }
      firstQuota = undefined;
      if (quota && !suspended) {
        // No member is left: the client gets the pool's own out-of-capacity answer, not the last member's 429. A suspension is not
        // a limit: its answer reaches the client as it is.
        const out = await outOfCapacity("no-headroom", "no-headroom:exhausted", "no pool member has headroom below the reserve", true);
        if (out) {
          await discard(cur);
          req.signal.removeEventListener("abort", onAbort);
          return out;
        }
      }
    }
    if (!cur) throw credErr;
    up = cur;
    if (app.target.kind === "pool" && !side && up.status < 400) {
      if (!ownGeminiTrial || (up.ok && !refusals.has(up))) releaseHolds(servedBy);
      clearFullPoolProbe(); // The provider accepted the request: the pool has room, so no wait.
    }
  } catch (err) {
    if (err === shortWaitDrained) throw err;
    req.signal.removeEventListener("abort", onAbort);
    if (ctrl.signal.aborted) {
      record(identity, "client_aborted", 499, undefined, false, undefined, model);
      return new Response(null, { status: 499 });
    }
    if (err instanceof GatewayCredentialError && err.code === "refresh-lock-timeout" && (err.cause as { why?: unknown } | undefined)?.why === "shutdown") {
      // This replica is stopping and starts no refresh: the same retryable answer as the drain, so the client retries on another replica.
      record(identity, "rejected", 503, undefined, false, undefined, model, "refresh_draining");
      return providerError(style, 503, "gateway is draining", "hold_drained");
    }
    if (err instanceof GatewayCredentialError) {
      // The stable code (login-dead, refresh-failed, ...) goes in the log row, so a 502 names its cause.
      record(identity, "credential_error", 502, undefined, false, undefined, model, `credential:${err.code}`);
      return providerError(style, 502, err.clientMessage, "credential_unavailable");
    }
    // Never echo the error: it may carry paths or provider text.
    const credential = err instanceof RefreshCooldownError || err instanceof NotRefreshableError || (err as { name?: string } | null)?.name === "SwapLockError";
    record(identity, credential ? "credential_error" : "upstream_error", 502, undefined, false, undefined, model, credential ? undefined : failureName(err));
    return providerError(style, 502, credential ? "upstream credential unavailable" : "could not reach the upstream provider or the connection broke before an answer", credential ? "credential_unavailable" : "upstream_unreachable");
  }

  if (!side && route === undefined && mediaAware(app.provider) && isUploadRequest(req.method, rest) && up.status >= 200 && up.status < 300) {
    // An upload the provider stored but marked as failed is useless: every request naming it is refused. Answered as an
    // error, so the client keeps no id for it and falls back to sending the file inline.
    const p = await peek(up, ERROR_PEEK_BYTES);
    up = p.res;
    peekedUpload = true;
    const rejected = p.whole ? rejectedUpload(p.bytes) : undefined;
    if (rejected) {
      await discard(up);
      req.signal.removeEventListener("abort", onAbort);
      const details = redactText(rejected.details, 200);
      record(identity, "upstream_error", 422, undefined, false, undefined, model, "upload_rejected", { type: "file_status_error", message: details });
      return providerError("openai", 422, `upload rejected by provider: ${details}`, "upload_rejected");
    }
  }



  // Z.ai answers some failures with HTTP 200 and a JSON envelope `{"code":404,"msg":"...","success":false}`. On an inference request
  // that is a failed request: it is recorded with its real code and the client gets an error, never an "ok" row with no usage.
  // Only a small, whole JSON body is read. An event stream and a large answer pass untouched.
  if (app.provider === "zai" && !metaCall && !side && route === undefined && up.status === 200 && !refusals.get(up) && (up.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
    const p = await peek(up, ERROR_PEEK_BYTES);
    up = p.res;
    const envelope = p.whole ? zaiErrorEnvelope(p.bytes) : undefined;
    if (envelope) {
      await discard(up);
      req.signal.removeEventListener("abort", onAbort);
      const status = envelope.code >= 400 && envelope.code <= 599 ? envelope.code : 502;
      const said = redactText(envelope.message, 200);
      const hint = style === "anthropic" && /\/chat\/completions\/?$/.test(rest) ? " A Chat Completions path needs an OpenAI-style Z.ai app. This app is Anthropic-style: use /v1/messages or ask for an OpenAI-style app." : "";
      record(identity, "upstream_error", status, undefined, false, undefined, model, "upstream_error_envelope", { type: "zai_error_envelope", code: String(envelope.code), message: said });
      return providerError(style, status, `Z.ai answered HTTP 200 with an error envelope (code ${envelope.code}${said ? `: ${said}` : ""}).${hint}`, "upstream_error_envelope");
    }
  }

  // Retain only the two client flags for a diagnostic after the response ends.
  const observeShape = up.status >= 200 && up.status < 300 && !plainCall && !fileUpload;
  const requestFlags = observeShape
    ? outgoingUsage?.flags ?? streamUsage(body.kind === "buffered" ? body.bytes : undefined).flags
    : undefined;
  const upstreamType = up.headers.get("content-type") ?? "";
  const upstreamContentType = observeShape ? usageLogContentType(upstreamType) : undefined;
  // The upstream has answered: no replay is possible or needed any more, so the request bytes can go.
  outgoingUsage = undefined;
  body = { kind: "none" };
  releaseBody?.();
  // The provider reads its own answer for the client (Gemini: the credit balances, the marker header of a suspension) after every
  // quota and failover decision. The bytes are never changed: the tap and the client see the same answer.
  /** Why a Gemini refusal was relayed (a request log reason); the provider's own words come from the error peek. */
  let geminiReason: string | undefined;
  const refused = refusals.get(up);
  if (app.provider === "gemini" && !side && up.status >= 400 && !refused) {
    const p = await peek(up, ERROR_PEEK_BYTES);
    up = p.res;
    const limit = p.whole ? classifyGeminiError(up.status, p.bytes, deps.now().getTime()) : { kind: "other" as const };
    // What Google said (reason, metadata without ids, retry delay, quota violations) goes in the request log line.
    const google = p.whole ? geminiRefusalLog(p.bytes, geminiCall.project, geminiCall.method) : undefined;
    if (google) geminiCall.google = google;
    if (isGeminiModelNotFound(up.status, p.whole ? p.bytes : undefined)) {
      geminiState.invalidateLiveModels(app.name);
    }
    if (limit.kind === "capacity") {
      // The model has no room (503 MODEL_CAPACITY_EXHAUSTED): a short backoff for the model, no hold on the member. Google's answer
      // passes as it came, its headers included: the capped delay is the one the gateway keeps for its own backoff answer, not one it writes.
      const secs = Math.min(GEMINI_CAPACITY_BACKOFF_MAX_S, Math.max(1, Math.ceil(limit.retryAfterSec ?? GEMINI_CAPACITY_BACKOFF_DEFAULT_S)));
      if (model !== undefined) geminiState.setModelBackoff(model, deps.now().getTime() + secs * 1000, "MODEL_CAPACITY_EXHAUSTED");
      geminiReason = "model_capacity";
    } else if (limit.kind === "suspended") geminiReason = "upstream_suspended";
    else if (limit.kind === "quota") geminiReason = "provider_quota";
    else if (limit.kind === "rate") geminiReason = "provider_rate_limit";
    // Report the account validation refusal and relay the response unchanged.
    else if (up.status === 403 && p.whole && geminiValidationRequired(p.bytes)) geminiReason = "upstream_validation_required";
  }
  /** Gemini public call with an array or JSON frame: the adapter feeds the usage tap itself (see `tapWrite`), so the pump does not. */
  let sideTap: ((chunk: Uint8Array) => void) | undefined;
  /** Digest bytes that the adapter wrote before the tap existed (a JSON frame is read whole inside `transformResponse`). */
  const pendingTap: Uint8Array[] = [];
  const usageStyle = adapter.usageStyle(style, rest);
  // A Gemini public response is reframed, and its usage tap can receive only a digest.
  let rawShapeTap: UsageTap | undefined;
  if (observeShape && publicCall && !refused && up.body) {
    const raw = new UsageTap(usageStyle, upstreamType, "shape");
    const observed = up.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        raw.write(chunk);
        controller.enqueue(chunk);
      },
    }));
    up = new Response(observed, up);
    rawShapeTap = raw;
  }
  if (adapter.transformResponse && !refused) up = await adapter.transformResponse(up, { log, onCredits: (credits) => geminiState.noteCredits(servedBy, credits, deps.now()), ...(publicCall ? { frame: publicFrameOf(publicCall.method, url.search), ...(geminiCall.project ? { project: geminiCall.project } : {}), tapWrite: (chunk: Uint8Array) => (sideTap ? sideTap(chunk) : void pendingTap.push(chunk)) } : {}) });
  // Google suspended the member's account: the marker keeps every later call (and every pool pick) away from it.
  if (up.headers.get(GATEWAY_ERROR_HEADER) === "upstream_suspended" && !blockedHere.has(servedBy)) await deps.creds.markBlocked?.(app.provider, servedBy, up.status).catch(() => undefined);
  const headers = new Headers(up.headers);
  headers.delete(SUBSCRIPTION_EXHAUSTED_HEADER);
  headers.delete(SUBSCRIPTION_RESET_HEADER);
  headers.delete(GEMINI_LIMIT_HEADER);
  headers.delete(GEMINI_SCOPE_HEADER);
  // A provider's answer passes through unchanged: this header only says whose answer it is. A limit answer the gateway made itself has its own header.
  if (!headers.has(GATEWAY_ERROR_HEADER)) headers.set(GATEWAY_UPSTREAM_HEADER, app.provider);
  stripHopByHop(headers);
  if (headers.has("content-encoding")) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const contentType = up.headers.get("content-type") ?? "";
  const sideFed = publicCall !== undefined && !refused && up.status < 400 && publicFrameOf(publicCall.method, url.search) !== "sse";
  // An array frame is tapped as the SSE events it is built from; a JSON frame is tapped as a digest of the answer.
  const tap = new UsageTap(usageStyle, sideFed && publicFrameOf(publicCall!.method, url.search) === "array" ? "text/event-stream" : contentType, observeShape && !rawShapeTap ? "miss" : undefined);
  if (sideFed) {
    sideTap = (chunk) => tap.write(chunk);
    for (const chunk of pendingTap.splice(0)) tap.write(chunk);
  }
  const httpStatus = up.status;
  const okStatus = refused ? "rejected" : httpStatus >= 400 ? "upstream_error" : "ok";
  // A member served the request (a 2xx answer has started): it is the session's pin from now on, also after a failover. The pin is the member
  // name as the pool lists it (`servedBy`). The ledger row names `canon(servedBy)`: the same name, because the pool lists canonical names.
  // Only this moment pins; a refused or failed request never moves a pin. A 200 whose body later fails (`stream_error`) still pins: the
  // member did answer, and waiting for the end of the stream would leave parallel requests of one session unpinned.
  // A request whose lookup failed open records nothing: the real pin may still stand in the store.
  if (affinity && affinitySession !== undefined && okStatus === "ok" && !affinityFailedOpen) {
    let pinWritten = false;
    try {
      pinWritten = affinity.record(app.provider, app.name, affinitySession, servedBy, pinned);
    } catch {
      // Fail open: the response goes on.
    }
    deps.metrics.affinity?.(app.name, app.provider, !pinWritten ? "fail_open" : pinned === undefined ? "new" : pinned === servedBy ? "hit" : "repin");
  }
  /** The provider's own words for a refusal, for the request log: the first bytes of the error body as it streams to the client. */
  const errorPeek = httpStatus >= 400 ? new ErrorPeek(ERROR_PEEK_BYTES) : undefined;
  const finish = (status: string): void => {
    req.signal.removeEventListener("abort", onAbort);
    const counts = plainCall || fileUpload ? undefined : tap.result();
    // An error inside a 200 answer: the status line said success, the body said otherwise. It is logged and counted, and
    // a request that would have been "ok" is recorded as "stream_error" (the bytes the client got are unchanged).
    // A Gemini line carries no upstream message: Google's message can name the member's project.
    const inBody = httpStatus < 400 && !recorded ? tap.streamError() : undefined;
    if (inBody) {
      try {
        const requestId = inBody.requestId ?? upstreamRequestId(up.headers);
        deps.metrics.streamError?.({ app: app.name, provider: app.provider, event: inBody.event, errorType: inBody.type });
        log(JSON.stringify({ event: "stream_error", app: app.name, upstream: app.provider, style: usageStyle, ...(counts?.model ?? model ? { model: counts?.model ?? model } : {}), http: httpStatus, type: inBody.event, ...(inBody.type ? { errorType: inBody.type } : {}), ...(inBody.code ? { code: inBody.code } : {}), ...(inBody.message && app.provider !== "gemini" ? { message: inBody.message } : {}), ...(requestId ? { requestId } : {}) }));
      } catch {
        // Observation must never affect the response.
      }
    }
    // Code Assist probes and file uploads do not report token usage.
    const tapStatus = plainCall || fileUpload ? undefined : tap.status();
    const zeroUsage = !metaCall && tapStatus === "ok" && counts !== undefined && !hasUsageTokens(counts);
    if (!recorded && requestFlags && upstreamContentType && status === "ok" && !inBody &&
      (tapStatus === "none" || tapStatus === "unparseable" || (zeroUsage && allowZeroUsageDiagnostic(app)))) {
      rawShapeTap?.status();
      tapDiagnostic = { ...requestFlags, upstreamContentType, responseShape: (rawShapeTap ?? tap).shape() };
    }
    // Input counted but no output: log the key names of the usage object (never values) so a missing output counter shows its wire name.
    if (!metaCall && tapStatus === "ok" && counts !== undefined && counts.outputTokens === 0 && counts.inputTokens + counts.cacheReadTokens > 0 && status === "ok" && !inBody && allowZeroUsageDiagnostic(app)) {
      try {
        log(JSON.stringify({ event: "usage_output_missing", app: app.name, provider: app.provider, style: usageStyle, streamed: tap.isSse(), usageKeys: tap.usageKeys() ?? [] }));
      } catch {
        // Observation must never affect the response.
      }
    }
    // Tool metadata only from an answer that was read whole: not an error body, an oversized or an unparseable one.
    const meta = !plainCall && httpStatus < 400 && (tapStatus === "ok" || tapStatus === "none") ? tap.meta() : undefined;
    record(identity, inBody && status === "ok" ? "stream_error" : status, httpStatus, counts, tap.isSse(), tapStatus, model, refused ?? geminiReason, errorPeek?.summary(), meta);
  };

  if (!up.body) {
    finish(okStatus);
    return new Response(null, { status: httpStatus, statusText: up.statusText, headers });
  }
  const reader = up.body.getReader();
  const out = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) {
          finish(okStatus);
          c.close();
          return;
        }
        if (ttfbMs === undefined && !peekedUpload && r.value.length > 0) ttfbMs = Math.round(performance.now() - started);
        if (!sideFed) tap.write(r.value);
        errorPeek?.write(r.value);
        c.enqueue(r.value);
      } catch {
        finish(ctrl.signal.aborted ? "client_aborted" : "stream_error");
        try {
          c.error(new Error("upstream stream failed"));
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      ctrl.abort();
      finish("client_aborted");
      return reader.cancel().catch(() => undefined);
    },
  });
  // A client that vanishes before pulling again: the request signal ends the upstream read.
  req.signal.addEventListener("abort", () => finish("client_aborted"), { once: true });
  return new Response(out, { status: httpStatus, statusText: up.statusText, headers });
  }
}

/** The form T3 Code reads a reset time from: `Resets at <ISO UTC>Z.` at the end of the message. */
const LIMIT_RESET_TEXT = /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/;

interface FalseGeminiRefusal {
  refusedAt: number;
  confirmedAt: string;
  trial?: Promise<void>;
  generation: number;
}

interface Hold {
  kind: "burst" | "cred";
  /** Held for the long credential period and released early when the credential signature changes. */
  long: boolean;
  sig?: string | undefined;
  /** Client message for a credential hold. */
  message?: string;
  false429?: FalseGeminiRefusal;
}

const CREDENTIAL_HOLD_MS = 10 * 60_000;

function isCredentialFailure(err: unknown): boolean {
  return err instanceof GatewayCredentialError || err instanceof RefreshCooldownError || err instanceof NotRefreshableError || (err as { name?: string } | null)?.name === "SwapLockError";
}

async function credentialSignature(deps: GatewayDeps, provider: GatewayProvider, name: string): Promise<string | undefined> {
  try {
    return await deps.creds.signature?.(provider, name);
  } catch {
    return undefined;
  }
}

const BURST_HOLD_DEFAULT_MS = 15_000;
/** Longest read of the live model list (the model bound of a public Gemini call). */
const LIVE_MODELS_READ_MS = 10_000;
/** Internal marker on a Gemini 429 that the gateway classified (`quota` or `rate`); stripped before the client sees it. */
const GEMINI_LIMIT_HEADER = "x-ais-gemini-limit";
/** `model` on a Gemini quota refusal whose Google body names its model: the hold is for that model alone. */
const GEMINI_SCOPE_HEADER = "x-ais-gemini-scope";
/** A Gemini 429 without a `RetryInfo` delay holds the member this long (seconds). */
const GEMINI_RATE_HOLD_DEFAULT_S = 30;
/** A member that Google refused for quota while its quota summary shows room rests this long (a false 429). */
const GEMINI_FALSE_429_HOLD_MS = 60_000;
/** A model with no capacity (503) is left alone this long when Google names no delay, and never longer than the cap. */
const GEMINI_CAPACITY_BACKOFF_DEFAULT_S = 30;
const GEMINI_CAPACITY_BACKOFF_MAX_S = 120;
/** Longest model capacity backoff (503 MODEL_CAPACITY_EXHAUSTED) the gateway waits out before retrying upstream. */
const MODEL_CAPACITY_WAIT_MAX_MS = 30_000;
/** How often (per member, per replica) one request may probe a member held for quota while the pool has no headroom. */
const QUOTA_PROBE_INTERVAL_MS = 5 * 60_000;
/** A provider Retry-After holds a quota probe back for at most this long after the refusal. */
const GEMINI_RETRY_RESPECT_MS = 15 * 60_000;
/** The longest `retry-after` that the gateway sends for a held Gemini model: the probe interval. A client that waits longer never wakes the hold. */
const GEMINI_CLIENT_RETRY_CAP_S = QUOTA_PROBE_INTERVAL_MS / 1000;
/** The body of a Google error with every RetryInfo delay above the cap set to the cap, or undefined when nothing changes. */
function cappedRetryInfo(bytes: Uint8Array): Uint8Array | undefined {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { error?: { details?: unknown } };
    const details = parsed.error?.details;
    if (!Array.isArray(details)) return undefined;
    let changed = false;
    for (const d of details as Array<Record<string, unknown> | null>) {
      const secs = d && typeof d === "object" ? parseGoogleDuration(d.retryDelay) : undefined;
      if (d && secs !== undefined && secs > GEMINI_CLIENT_RETRY_CAP_S) { d.retryDelay = `${GEMINI_CLIENT_RETRY_CAP_S}s`; changed = true; }
    }
    return changed ? new TextEncoder().encode(JSON.stringify(parsed)) : undefined;
  } catch {
    return undefined;
  }
}
const FULL_POOL_PROBE_PREFIX = "full-pool:";
/** A claimed full-pool probe is in flight at most this long: the probe wait (5 s) plus one recovery, with a margin. */
export const FULL_POOL_PROBE_IN_FLIGHT_MS = RECOVERY_MS + 10_000;
/** One claimed full-pool probe that runs on this replica. `settle` wakes the followers and is safe to call twice. */
interface FullPoolFlight {
  key: string;
  done: Promise<void>;
  settle(): void;
}
function newFullPoolFlight(key: string): FullPoolFlight {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { key, done: promise, settle: resolve };
}
/** Waits until the flight settles, the client leaves or the longest probe and recovery has passed. Never rejects. */
async function waitForFlight(flight: FullPoolFlight, signal: AbortSignal): Promise<void> {
  const stop = new AbortController();
  try {
    await Promise.race([flight.done, defaultSleep(FULL_POOL_PROBE_IN_FLIGHT_MS, AbortSignal.any([signal, stop.signal]))]);
  } finally {
    stop.abort();
  }
}
/** Longest a request waits in total for short member holds to end before the client gets the 429. */
/** Includes the quota check and the cooldown before a short-hold retry. */
const SHORT_HOLD_WAIT_BUDGET_MS = 90_000;
const SHORT_HOLD_MAX_WAITS = 8;
const SHORT_HOLD_MIN_SLEEP_MS = 250;
const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
const BURST_HOLD_MAX_MS = 60_000;
/** Internal marker set on a 429 whose body proved Codex subscription exhaustion; stripped before the client sees it. */
const SUBSCRIPTION_EXHAUSTED_HEADER = "x-ais-subscription-exhausted";
const SUBSCRIPTION_RESET_HEADER = "x-ais-subscription-reset-at";

/** True when a 429 proves subscription exhaustion (unified status or a 5h/7d window `rejected`, or Codex `usage_limit_reached`), not a transient rate limit. */
export function provesSubscriptionExhaustion(headers: Headers): boolean {
  if (headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1") return true;
  for (const k of ["status", "5h-status", "7d-status"]) if (headers.get(`anthropic-ratelimit-unified-${k}`)?.trim().toLowerCase() === "rejected") return true;
  return false;
}

/** Separates a member from the model its hold is scoped to, inside an `exhausted` key. */
const MODEL_HOLD_SEP = "\u0000model\u0000";

/** The member of a hold key (`<provider>\0<member>` with an optional model scope after `MODEL_HOLD_SEP`). */
function memberOfHoldKey(provider: string, key: string): string {
  const rest = key.slice(provider.length + 1);
  const at = rest.indexOf(MODEL_HOLD_SEP);
  return at >= 0 ? rest.slice(0, at) : rest;
}

/** The model scope of a hold key, or undefined for a member-wide hold. */
function familyOfHoldKey(provider: string, key: string): string | undefined {
  const rest = key.slice(provider.length + 1);
  const at = rest.indexOf(MODEL_HOLD_SEP);
  return at >= 0 ? rest.slice(at + MODEL_HOLD_SEP.length) : undefined;
}
const ACCOUNT_WINDOW_STATUS = /^anthropic-ratelimit-unified-(5h|7d)-status$/;
const SCOPED_WINDOW_STATUS = /^anthropic-ratelimit-unified-([a-z0-9]+_[a-z0-9_]+)-status$/;

/**
 * True when a 429 rejects one model-scoped window only (for example `7d_oi`, a model's own weekly limit), while the
 * account-wide 5h and 7d windows still allow: the account is out of that model, not out of capacity. Observed live:
 * a Fable request on an account at 100% of its Fable weekly answered `7d-status: allowed`, `7d_oi-status: rejected`,
 * `representative-claim: seven_day_overage_included`, and the same account served Opus normally.
 */
export function isModelScopedRejection(headers: Headers): boolean {
  if (headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1") return false;
  let scopedRejected = false;
  for (const [k, v] of headers) {
    const rejected = v.trim().toLowerCase() === "rejected";
    if (!rejected) continue;
    if (ACCOUNT_WINDOW_STATUS.test(k)) return false; // an account-wide window is full: the whole account is out
    if (SCOPED_WINDOW_STATUS.test(k)) scopedRejected = true;
  }
  return scopedRejected;
}

/** Epoch ms until which a member that answered a burst 429 is held back: its retry-after (seconds or HTTP date), capped at 60 s, default 15 s. */
export function burstHoldUntil(headers: Headers, nowMs: number): number {
  const retryAt = retryAfterTime(headers, nowMs);
  const ms = retryAt === undefined ? BURST_HOLD_DEFAULT_MS : Math.max(0, retryAt - nowMs);
  return nowMs + Math.min(ms, BURST_HOLD_MAX_MS);
}

function retryAfterTime(headers: Headers, nowMs: number): number | undefined {
  const retry = headers.get("retry-after");
  if (retry !== null && retry.trim() !== "") {
    const secs = Number(retry);
    const at = Number.isFinite(secs) && secs >= 0 ? nowMs + secs * 1000 : Date.parse(retry);
    if (!Number.isNaN(new Date(at).getTime())) return at;
  }
  return undefined;
}

/**
 * Epoch ms until which a member stays held for one model after a model-scoped 429: the rejected scoped window's own
 * reset header (for example `anthropic-ratelimit-unified-7d_oi-reset`), else the general reset (exhaustedUntil).
 */
export function scopedResetUntil(headers: Headers, nowMs: number): number {
  const resets: number[] = [];
  for (const [k, v] of headers) {
    const m = SCOPED_WINDOW_STATUS.exec(k);
    if (!m || v.trim().toLowerCase() !== "rejected") continue;
    const raw = headers.get(`anthropic-ratelimit-unified-${m[1]}-reset`) ?? "";
    const n = Number(raw);
    const at = raw.trim() !== "" && Number.isFinite(n) && n > 0 ? (n < 1e11 ? n * 1000 : n) : Date.parse(raw);
    if (Number.isFinite(at) && at > nowMs && at <= nowMs + EXHAUSTED_MAX_MS) resets.push(at);
  }
  return resets.length > 0 ? Math.max(...resets) : exhaustedUntil(headers, nowMs);
}

const EXHAUSTED_DEFAULT_MS = 5 * 60_000;
const EXHAUSTED_MAX_MS = 7 * 24 * 3_600_000;

/** Epoch ms until which a member that answered a quota error counts as exhausted: its reset header, else five minutes. */
export function exhaustedUntil(headers: Headers, nowMs: number): number {
  const candidates: number[] = [];
  const unified = Number(headers.get("anthropic-ratelimit-unified-reset") ?? "");
  const iso = Date.parse(headers.get("anthropic-ratelimit-unified-reset") ?? "");
  if (Number.isFinite(unified) && unified > 0) candidates.push(unified < 1e11 ? unified * 1000 : unified);
  else if (Number.isFinite(iso)) candidates.push(iso);
  const bodyReset = Number(headers.get(SUBSCRIPTION_RESET_HEADER) ?? "");
  if (Number.isFinite(bodyReset) && bodyReset > 0) candidates.push(bodyReset < 1e11 ? bodyReset * 1000 : bodyReset);
  const retry = headers.get("retry-after");
  if (retry !== null) {
    const secs = Number(retry);
    if (retry.trim() !== "" && Number.isFinite(secs) && secs >= 0) candidates.push(nowMs + secs * 1000);
    else if (Number.isFinite(Date.parse(retry))) candidates.push(Date.parse(retry));
  }
  const valid = candidates.filter((t) => t > nowMs && t <= nowMs + EXHAUSTED_MAX_MS);
  return valid.length > 0 ? Math.max(...valid) : nowMs + EXHAUSTED_DEFAULT_MS;
}

/**
 * Encoded slashes, backslashes and dots are refused, with one exception: `%2F` in the id of an OpenAI-style
 * `[/v1]/models/<id>` route (model ids such as `org/model`). The id is split on `%2F` and no piece may be empty, `.` or `..`.
 */
function pathAllowed(rest: string, style: ApiStyle): boolean {
  const m = style === "openai" ? /^(?:\/v1)?\/models\/([^/]+)$/.exec(rest) : null;
  if (m) {
    const id = m[1] as string;
    if (/%5c|%2e/i.test(id)) return false;
    return id.split(/%2f/i).every((piece) => piece !== "" && piece !== "." && piece !== "..");
  }
  return !/%2f|%5c|%2e/i.test(rest);
}

function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return "";
  }
}
