import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { isClaudeModelLabel, ROUTE_MODEL_ALIASES } from "../identities/model-pricing.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import { exhaustedWeeklyReset, RECOVERY_MS, type AutoResetRecovery } from "./auto-reset.ts";
import { isAutoResetProvider, type AutoResetProvider } from "./auto-reset-view.ts";
import { badTokenLogEntry, extractToken } from "./auth.ts";
import { BodyBudget } from "./body-budget.ts";
import type { BrowserHub } from "./browser/hub.ts";
import { createPairRoutes } from "./browser/pair.ts";
import { createDeviceTokenRoutes } from "./device/app-token.ts";
import { createDevicePairRoutes } from "./device/pair.ts";
import type { ChatAuth } from "./browser/chat-auth.ts";
import { createMcpRoutes } from "./browser/mcp.ts";
import { createCallRoutes, type CallHub } from "./browser/routing.ts";
import { checkCaps, dayStartIct } from "./caps.ts";
import { bannedGatewayModel } from "./banned-models.ts";
import { validateOAuthCliRequest } from "./cli-guard.ts";
import { GatewayCredentialError, NotRefreshableError, RefreshCooldownError, type CredentialCache } from "./credentials.ts";
import { GATEWAY_ERROR_HEADER, GATEWAY_UPSTREAM_HEADER, limitError, markGatewayError, providerError, withRetryInfo } from "./errors.ts";
import type { LedgerBuffer } from "./ledger-buffer.ts";
import { formatTraceparent, randomSpanId, type OtelExporter } from "./otel.ts";
import type { RunawayTracker } from "./runaway.ts";
import { clientFamily, geminiBodyMetadata, geminiHeadMetadata, grokbuildSessionKeyFromHeaders, sessionKeyFromBodyTailWithSource, sessionKeyFromHeaders, systemProjectFromBody, systemProjectFromHead } from "./session-key.ts";
import { PROJECT_HEADER, validProjectLabel } from "../shared/project-label.ts";
import { isUploadRequest, mediaAware, rejectedUpload } from "./media-recovery.ts";
import { type GatewayMetrics, isAbnormalStopReason } from "./metrics.ts";
import { extractThoughtLevel, normalizeComparableModel, splitModelThoughtLevel, type ThoughtLevel } from "./telemetry-labels.ts";
import { adapterFor } from "./providers/index.ts";
import { GROKBUILD_SHARED_PREFIX } from "./providers/grokbuild.ts";
import { zaiErrorEnvelope } from "./providers/zai.ts";
import type { ProviderAdapter, ProviderCredential, RequestRefusal } from "./providers/index.ts";
import { RESET_SETTLE_BUFFER_SEC, fullWindowReset, genericLimitResponse, limitKind, nativeLimitResponse, summariseLimit, type LimitCandidate, type LimitSlot } from "./native-limit.ts";
import { bounded } from "./refresh-guard.ts";
import { scanModel, skipJsonWhitespace } from "./model-scan.ts";
import { fallbackCount, Gate } from "./side-count.ts";
import { ACCOUNT_BODY_LIMIT, forwardAccount, readCapped, newAccountState, type AccountState, type CodexRedemptionGuard } from "./account.ts";
import { MODELS_CACHE_HEADER, MODELS_STALE_REASON_HEADER } from "./models-cache.ts";
import { cachedMemberModels, listAppModels, listUrl, poolModels } from "./models-union.ts";
import { refusalBody, sanitiseSurfacePath, type SurfaceRefusal } from "./gemini-surface.ts";
import { parseToken } from "./tokens.ts";
import { codexRenewalEvents, firstEventOf, isBidiAppendPath, isModelCall, type FirstEvent, type RetryInfo } from "./overload.ts";
import { classifyGeminiError, geminiErrorShape, geminiRefusalLog, isGeminiModelNotFound, isGeminiNotFoundError, isGeminiPlanIneligible, isGeminiSuspension, parseCodeAssistPath, parseInteractionsPath, levelModelId, pickLevelModel, thinkingLevelOf, parsePublicCall, publicFrameOf, scrubGoogleText, type GeminiRefusalLog, geminiFamilyOf, geminiValidationRequired, geminiAllowanceExhausted, geminiQuotaExhausted, geminiQuotaModel, geminiQuotaResetAt, parseGoogleDuration } from "./gemini-wire.ts";
import { GEMINI_INTERACTIONS_URL, resolveUltraModel, type ContextOverflowFacts } from "./gemini-interactions.ts";
import { GeminiState } from "./gemini-state.ts";
import type { HoardKvClient } from "./kv-cache.ts";
import type { PoolAffinity } from "./affinity.ts";
import { hasCrossedResetBoundary, USAGE_TTL_MS } from "./usage-source.ts";
import { GEMINI_FRESH_READ_MS, geminiFreshUsage, isFreshReading } from "./gemini-fresh.ts";
import { earliestReserveReset, geminiAllowanceRefusal, geminiReserveRefusal, geminiReserveResetAt } from "./gemini-reserve-limit.ts";
import { ultraAllowanceReset } from "./gemini-allowance.ts";
import { ULTRA_USAGE_REQUEST_MS } from "./opencode-ultra-usage.ts";
import { AGY_QUOTA_HEADER, AGY_QUOTA_PATH, agyQuotaKey, agyQuotaModel } from "../shared/agy-quota.ts";
import { geminiUaKind } from "./gemini-ua.ts";
import { classifiedPath, collapseSlashes, chatgptCallerRoute, PIN_FORWARD, routeFor, serveRoute, sideDailyLimitFromEnv, type AccountOp, type ResetCreditsCache } from "./routes.ts";
import { DEFAULT_RESERVE_PERCENT, allowedMembers, creditsCoverFullWindow, eligibleMembers, memberUsages, parseResetMs, pickIdentity, reserveUtilisationOf, usageForModel, utilisationOf, type PoolRoundRobinState } from "./select.ts";
import type { GatewayStore } from "./store.ts";
import { verifyToken } from "./tokens.ts";

export { scanModel };
import type { ApiStyle, GatewayApp, GatewayProvider, RouteKind, UsageRow } from "./types.ts";
import { ErrorPeek, failureName, isCyberPolicyViolation, redactText, summariseUpstreamError, type UpstreamErrorSummary } from "./upstream-error.ts";
import { estimateCostWarn, hasUsageTokens, UsageTap } from "./usage.ts";
import type { ResponseMeta, UsageCounts } from "./usage.ts";
import type { ResetLogger } from "./reset-log.ts";
import { countToolErrors } from "./request-meta.ts";
import { streamUsage, type StreamFlags } from "./stream-usage.ts";
import { usageLogContentType, usageLogMethod, usageLogPath, type UsageShape } from "./usage-shape.ts";
import {
  createLocalGpuWaitState,
  gpuPreempted503,
  isLocalGpuProvider,
  isTransientGpuError,
  startLocalGpuWaitHold,
  wantsStream,
  type LocalGpuProvider,
  type LocalGpuWaitConfig,
  type LocalGpuWaitState,
} from "./local-gpu-wait.ts";

export interface GatewayDeps {
  store: GatewayStore;
  ledger: LedgerBuffer;
  creds: Pick<CredentialCache, "get" | "refreshAfter401"> & Partial<Pick<CredentialCache, "signature" | "loggedOut" | "markBlocked" | "geminiRouteOf" | "scopesOf">>;
  usageFor(provider: GatewayProvider, identity: string): Promise<PoolUsage | undefined>;
  /** Reads one member's usage from the source now and waits (single-flight); `usageFor` answers with it afterwards. */
  refreshUsage?(provider: GatewayProvider, identity: string): Promise<void>;
  /** Claim-coordinated, throttled usage refresh for non-refusing proxy paths (default reserve >= 100). */
  refreshUsageAuto?(provider: GatewayProvider, identity: string): Promise<void>;
  /** Claim-coordinated post-quota usage refresh: bypasses min-age/fresh caches for partial readings while respecting active failure claims. */
  refreshUsageAfterQuota?(provider: GatewayProvider, identity: string): Promise<void>;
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
  /** Optional configuration for local GPU preemption waiting (basalt / localllm). */
  localGpuWait?: LocalGpuWaitConfig;
  /** Replica identifier stored in `gateway_inflight_requests` (defaults to `process.env.HOSTNAME ?? crypto.randomUUID()`). */
  replicaId?: string;
  /** Heartbeat interval for live in-flight requests in ms (default 30_000). */
  inflightHeartbeatMs?: number;
  /** Timeout in ms waiting for upstream response headers before aborting and returning 504. Defaults to AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS, else DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS (0 disables). */
  upstreamHeadersTimeoutMs?: number;
  /** Timeout in ms waiting for the next upstream stream chunk before aborting. Defaults to AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS, else DEFAULT_STREAM_IDLE_TIMEOUT_MS (0 disables). */
  streamIdleTimeoutMs?: number;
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

/** Default timeout waiting for upstream response headers (5 minutes). */
export const DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS = 300_000;
/** Max pool failover retries after an upstream headers timeout (1 retry = 2 total attempts). */
const MAX_HEADERS_TIMEOUT_FAILOVERS = 1;
/** Default per-chunk idle timeout while streaming an upstream response (3 minutes). */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

function parseTimeoutMs(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const ms = Number(trimmed);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : fallback;
}

/** Upstream response-headers timeout in ms: `AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS` (`0` disables), else 300000. */
export function upstreamHeadersTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  return parseTimeoutMs(env.AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS, DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS);
}

/** Per-chunk stream idle timeout in ms: `AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS` (`0` disables), else 180000. */
export function streamIdleTimeoutFromEnv(env: Record<string, string | undefined> = process.env): number {
  return parseTimeoutMs(env.AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS, DEFAULT_STREAM_IDLE_TIMEOUT_MS);
}

class UpstreamHeadersTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`upstream response headers timed out after ${timeoutMs}ms`);
    this.name = "UpstreamHeadersTimeoutError";
  }
}

class StreamIdleTimeoutError extends Error {
  constructor(readonly timeoutMs: number, readonly idleMs: number) {
    super(`upstream stream idle timeout after ${idleMs}ms (limit ${timeoutMs}ms)`);
    this.name = "StreamIdleTimeoutError";
  }
}

/**
 * Disables Bun's default 128 MiB HTTP request body cap on gateway inference listeners so AIS Gateway never imposes its own
 * payload limit; bodies larger than `REPLAY_LIMIT_BYTES` stream straight through without being buffered in memory,
 * letting upstream providers enforce their own limits.
 */
export const UNLIMITED_REQUEST_BODY_BYTES = Number.MAX_SAFE_INTEGER;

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
export function upstreamHeaders(adapter: ProviderAdapter, cred: ProviderCredential, incoming: Headers, targetUrl?: string): Headers {
  const headers = new Headers(incoming);
  stripHopByHop(headers);
  // Internal AIS headers (`x-ais-project`, `x-ais-session`, `x-ais-session-id`) stay at the gateway and never go to a provider.
  for (const h of [...adapter.stripRequestHeaders, "host", "content-length", "accept-encoding", PROJECT_HEADER.toLowerCase(), "x-ais-session", "x-ais-session-id", AGY_QUOTA_HEADER]) headers.delete(h);
  // Cloudflare (tunnel, Access) adds its own headers, including Access JWTs and client ids/secrets: none of them goes to a provider.
  // Proxy metadata (client and pod addresses, request ids, envoy/forwarding headers) stays inside too.
  for (const name of [...headers.keys()]) if (name.startsWith("cf-") || name.startsWith("x-envoy-") || name.startsWith("x-forwarded-") || PROXY_METADATA.has(name)) headers.delete(name);
  headers.set("accept-encoding", "identity");
  for (const [k, v] of Object.entries(adapter.authHeaders(cred, incoming, targetUrl))) headers.set(k, v);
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
export async function peekFirstEvent(res: Response, cap: number, signal?: AbortSignal, codexRenewal = false): Promise<{ first: FirstEvent; res: Response; bytes?: Uint8Array }> {
  if (!res.body) return { first: { state: codexRenewal ? "pending" : "pass" }, res };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  const readRenewal = codexRenewal ? codexRenewalEvents() : undefined;
  let size = 0;
  let first: FirstEvent = { state: "pending" };
  let peekedBytes: Uint8Array | undefined;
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
      peekedBytes = all;
      first = firstEventOf(all);
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  if (!readRenewal && first.state === "pending") first = { state: "pass" };
  return {
    first,
    res: new Response(chainStream(chunks, reader), { status: res.status, statusText: res.statusText, headers: res.headers }),
    ...(first.state === "error" && peekedBytes ? { bytes: peekedBytes } : {}),
  };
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

/** Explicit subscription/usage-limit phrases. Never matches generic per-minute or burst rate-limit text. */
const SUBSCRIPTION_USAGE_MESSAGE = /(?:you['’]ve hit your .{0,40}limit|you(?:['’]ve| have)? (?:reached|exceeded) (?:your |the )?.{0,40}(?:usage|subscription|plan|weekly|monthly|daily|5[- ]hour|7[- ]day|quota) limit|(?:usage|subscription(?: usage)?|quota) limit (?:reached|exhausted|exceeded)|quota (?:used up|exhausted|exceeded)|(?:exhausted|used up|exceeded) (?:your |the )?quota|(?:insufficient|out of) quota)/i;

/** True only for an explicit subscription-usage exhaustion signal, not a transient rate-limit code. */
function isSubscriptionUsageError(type: string | undefined, code: string | undefined, message: string | undefined): boolean {
  if (type && /^(insufficient_quota|usage_limit_reached|quota_exceeded|billing_hard_limit_reached)$/i.test(type)) return true;
  if (code && /^(insufficient_quota|usage_limit_reached|quota_exceeded|billing_hard_limit_reached)$/i.test(code)) return true;
  return message !== undefined && SUBSCRIPTION_USAGE_MESSAGE.test(message);
}

function subscriptionResetAt(bytes: Uint8Array): number | undefined {
  try {
    const top = JSON.parse(new TextDecoder().decode(bytes)) as { resets_at?: unknown; error?: { resets_at?: unknown }; response?: { error?: { resets_at?: unknown } } };
    const value = top.error?.resets_at ?? top.response?.error?.resets_at ?? top.resets_at;
    const reset = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    return Number.isFinite(reset) && reset > 0 ? Math.floor(reset) : geminiQuotaResetAt(bytes, Date.now());
  } catch { return undefined; }
}

export function isSubscriptionUsageBody(bytes: Uint8Array): boolean {
  if (geminiQuotaExhausted(bytes)) return true;
  const text = new TextDecoder().decode(bytes);
  try {
    const top = JSON.parse(text) as { type?: unknown; code?: unknown; message?: unknown; msg?: unknown; detail?: unknown; error?: { type?: unknown; code?: unknown; message?: unknown } | string };
    const error = typeof top.error === "object" && top.error !== null ? top.error : undefined;
    return isSubscriptionUsageError(
      typeof error?.type === "string" ? error.type : typeof error?.code === "string" ? error.code : typeof top.type === "string" ? top.type : typeof top.code === "string" ? top.code : undefined,
      typeof error?.code === "string" ? error.code : typeof top.code === "string" ? top.code : undefined,
      typeof error?.message === "string"
        ? error.message
        : typeof top.message === "string"
          ? top.message
          : typeof top.error === "string"
            ? top.error
            : typeof top.msg === "string"
              ? top.msg
              : typeof top.detail === "string"
                ? top.detail
                : undefined,
    );
  } catch {
    return isSubscriptionUsageError(undefined, undefined, text);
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

/**
 * Extracts a top-level `"model"` string from a streamed request's `body.head` prefix.
 * Walks top-level JSON members until truncated so `"model"` is found whether it appears first
 * or after small preceding fields (such as `"project"` in Gemini Code Assist envelopes), while
 * respecting duplicate-key last-wins semantics within the head and never matching nested `"model"` keys.
 */
function headModel(head: Uint8Array | undefined): string | undefined {
  if (!head || head.length === 0) return undefined;
  const n = head.length;
  let i = skipJsonWhitespace(head, 0);
  if (head[i] !== 0x7b) return undefined;
  i++;
  const strEnd = (from: number): number => {
    let j = from + 1;
    while (j < n) {
      const c = head[j];
      if (c === 0x5c) j += 2;
      else if (c === 0x22) return j;
      else j++;
    }
    return -1;
  };
  let found: string | undefined;
  for (;;) {
    i = skipJsonWhitespace(head, i);
    if (i >= n || head[i] !== 0x22) return found;
    const ke = strEnd(i);
    if (ke < 0) return found;
    let key: string;
    try {
      key = JSON.parse(new TextDecoder().decode(head.subarray(i, ke + 1))) as string;
    } catch {
      return found;
    }
    i = skipJsonWhitespace(head, ke + 1);
    if (i >= n || head[i] !== 0x3a) return found;
    i = skipJsonWhitespace(head, i + 1);
    if (i >= n) return found;
    const vStart = i;
    const c = head[i];
    if (c === 0x22) {
      const ve = strEnd(i);
      if (ve < 0) return found;
      i = ve + 1;
      if (key === "model") {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(head.subarray(vStart, i)));
          found = typeof parsed === "string" && parsed.trim() !== "" ? parsed : undefined;
        } catch {
          return found;
        }
      }
    } else if (c === 0x7b || c === 0x5b) {
      const stack: number[] = [];
      while (i < n) {
        const d = head[i];
        if (d === 0x22) {
          const ve = strEnd(i);
          if (ve < 0) return found;
          i = ve + 1;
          continue;
        }
        if (d === 0x7b) stack.push(0x7d);
        else if (d === 0x5b) stack.push(0x5d);
        else if (d === 0x7d || d === 0x5d) {
          if (stack.pop() !== d) return found;
          if (stack.length === 0) {
            i++;
            break;
          }
        }
        i++;
      }
      if (stack.length !== 0) return found;
      if (key === "model") found = undefined;
    } else {
      while (i < n && head[i] !== 0x2c && head[i] !== 0x7d && head[i] !== 0x20 && head[i] !== 0x0a && head[i] !== 0x0d && head[i] !== 0x09) i++;
      if (i >= n) return found;
      if (key === "model") found = undefined;
    }
    i = skipJsonWhitespace(head, i);
    if (head[i] === 0x2c) {
      i++;
      continue;
    }
    return found;
  }
}

function requestModel(body: Body): string | undefined {
  if (body.kind === "stream") {
    return headModel(body.head);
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

/** Extracts `session.model` from a WebRTC `/realtime/calls` JSON or multipart body so `app.models` allowlists work cleanly. */
async function realtimeCallModel(body: Body, contentType: string): Promise<string | undefined> {
  if (body.kind !== "buffered") return undefined;
  const extractFromJson = (text: string): string | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
      const obj = parsed as { model?: unknown; session?: unknown };
      const topModel = typeof obj.model === "string" && obj.model.trim() !== "" ? obj.model.trim() : undefined;
      let sessionModel: string | undefined;
      if (typeof obj.session === "object" && obj.session !== null && !Array.isArray(obj.session)) {
        const sm = (obj.session as { model?: unknown }).model;
        if (typeof sm === "string" && sm.trim() !== "") sessionModel = sm.trim();
      }
      // Reject conflicting top-level and session models by returning undefined so `app.models` denies the request.
      if (topModel !== undefined && sessionModel !== undefined && topModel !== sessionModel) return undefined;
      return sessionModel ?? topModel;
    } catch {
      return undefined;
    }
  };
  const ct = contentType.toLowerCase();
  if (ct.includes("multipart/form-data")) {
    try {
      const form = await new Response(body.bytes, { headers: { "content-type": contentType } }).formData();
      const sessionParts = form.getAll("session");
      if (sessionParts.length !== 1) return undefined;
      const sessionPart = sessionParts[0]!;
      const sessionText = typeof sessionPart === "string" ? sessionPart : sessionPart instanceof Blob ? await sessionPart.text() : undefined;
      if (sessionText === undefined) return undefined;
      const sessionModel = extractFromJson(sessionText);
      const modelParts = form.getAll("model");
      if (modelParts.length > 0) {
        if (modelParts.length > 1) return undefined;
        const mp = modelParts[0];
        const formModel = typeof mp === "string" && mp.trim() !== "" ? mp.trim() : undefined;
        if (formModel !== undefined && sessionModel !== undefined && formModel !== sessionModel) return undefined;
        return sessionModel ?? formModel;
      }
      return sessionModel;
    } catch {
      return undefined;
    }
  }
  const start = skipJsonWhitespace(body.bytes, 0);
  if (body.bytes[start] !== 0x7b) return undefined;
  return extractFromJson(new TextDecoder().decode(body.bytes));
}

function guessStyle(path: string): ApiStyle {
  return /\/messages(\/|$)/.test(path) ? "anthropic" : "openai";
}

/** The error shape for a request before auth: the app's own style when the path names a known app, else a guess from the path (OpenAI by default). */
export async function styleForPath(deps: Pick<GatewayDeps, "store">, pathname: string): Promise<ApiStyle> {
  const slash = pathname.indexOf("/", 1);
  const name = decodeSegment(pathname.slice(1, slash === -1 ? undefined : slash));
  if (name === GROKBUILD_SHARED_PREFIX) return "cursor";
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
  /** Shared short non-quota holds (credential failures, brief burst 429s) by member key. Quota exhaustion is never held across requests. */
  const sharedHoldDeadlines = new Map<string, number>();
  const resetCredits: ResetCreditsCache = {};
  const accountState = deps.accountState ?? newAccountState(deps.kvCache);
  const sideGate = new Gate(SIDE_COUNT_MAX_INFLIGHT);
  const codexProbeGate = new Gate(1);
  const sideCounts = new Map<string, number>(); // fallback only, while the store is down
  /** Short holds (burst 429, credential failures) by member key; quota exhaustion has no entry and is strictly per-request. */
  const holds = new Map<string, Hold>();
  /** The claimed full-pool probes of this replica that run now, by claim key. A follower waits on one. */
  const fullPoolFlights = new Map<string, FullPoolFlight>();
  /** Per-app round-robin cursor for new (unpinned) pool sessions across eligible members with headroom. */
  const roundRobin: PoolRoundRobinState = new Map();
  const geminiState = deps.geminiState ?? new GeminiState(undefined, deps.kvCache);
  const localGpuWait = createLocalGpuWaitState({
    ...deps.localGpuWait,
    now: deps.localGpuWait?.now ?? (() => deps.now().getTime()),
  });
  const replicaId = deps.replicaId ?? process.env.HOSTNAME ?? crypto.randomUUID();
  const handle = (req: Request): Promise<Response> =>
    proxy(req, deps, log, budget, sharedHoldDeadlines, holds, fullPoolFlights, roundRobin, resetCredits, sideCounts, sideGate, codexProbeGate, accountState, geminiState, allowZeroUsageDiagnostic, localGpuWait, replicaId)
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

async function proxy(req: Request, deps: GatewayDeps, log: (line: string) => void, budget: BodyBudget, sharedHoldDeadlines: Map<string, number>, holds: Map<string, Hold>, fullPoolFlights: Map<string, FullPoolFlight>, roundRobin: PoolRoundRobinState, resetCredits: ResetCreditsCache, sideCounts: Map<string, number>, sideGate: Gate, codexProbeGate: Gate, accountState: AccountState, geminiState: GeminiState, allowZeroUsageDiagnostic: (app: GatewayApp) => boolean, localGpuWait: LocalGpuWaitState, replicaId: string): Promise<Response> {
  const started = performance.now();
  const startedWallMs = deps.now().getTime();
  const url = new URL(req.url);
  const slash = url.pathname.indexOf("/", 1);
  const appName = decodeSegment(url.pathname.slice(1, slash === -1 ? undefined : slash));
  // Repeated slashes are collapsed once, here: every rule below and the path sent upstream see the same path.
  const rest = slash === -1 ? "" : collapseSlashes(url.pathname.slice(slash));

  let found: GatewayApp | undefined;
  let sharedToken: string | undefined;
  if (appName === GROKBUILD_SHARED_PREFIX) {
    // T3 0.1.14 reads one process-wide `CURSOR_BACKEND_URL` across all `cursor` instances in a pod.
    // On `/_grokbuild/*`, resolve the active `grokbuild` app that owns the presented gateway token.
    const queryTokenRejected = queryCarriesToken(url.search);
    const candidate = queryTokenRejected ? undefined : extractToken(req, GROKBUILD_SHARED_PREFIX);
    if (!candidate) {
      deps.metrics.authFailure("bad-token");
      log(badTokenLogEntry({ req, app: GROKBUILD_SHARED_PREFIX, provider: "grokbuild", path: rest || "/", queryTokenRejected }));
      return providerError("cursor", 401, "invalid or missing gateway token", "bad_token");
    }
    try {
      const apps = await deps.store.listApps();
      for (const candidateApp of apps) {
        if (candidateApp.provider !== "grokbuild" || candidateApp.state !== "active") continue;
        if (await verifyToken(deps.store, candidateApp.name, candidate, deps.now())) {
          found = candidateApp;
          sharedToken = candidate;
          break;
        }
      }
    } catch {
      deps.metrics.authFailure("auth-error");
      return providerError("cursor", 502, "gateway store unavailable", "store_unavailable");
    }
    if (!found) {
      deps.metrics.authFailure("bad-token");
      log(badTokenLogEntry({ req, app: GROKBUILD_SHARED_PREFIX, provider: "grokbuild", path: rest || "/" }));
      return providerError("cursor", 401, "invalid or missing gateway token", "bad_token");
    }
  } else {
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
  }
  const app: GatewayApp = found;
  // Owner rule (19 Dec 2026): never cache quotas or hold a member for quota across requests.
  // Per-request quota exclusions keep in-request failover working while leaving subsequent requests free to ask the provider.
  const requestQuotaExhausted = new Map<string, number>();
  const settlingResets = new Map<string, LimitCandidate>();
  if (app.provider === "grokbuild") {
    // Never refuse a grokbuild call from any cross-request hold marker: in-request failover across pool members and app reserve stay active.
    sharedHoldDeadlines = new Map();
    holds = new Map();
  }
  /** The usage source as it is, before the request-path wrapper below (that wrapper drops a slow Ultra reading). */
  const usageBase = deps;
  if (app.provider === "gemini") {
    // Owner rule (7 Dec 2026): a Gemini request is never refused from a marker, a stored or synced hold, or a cached usage reading.
    // The hold state of this request lives in maps that die with it: pool failover inside ONE request still skips a member that
    // really refused, and nothing carries over to the next request or to another replica.
    sharedHoldDeadlines = new Map();
    holds = new Map();
    // The reserve decides on a reading taken now for the window of the requested model. A reading that is missing, old or failed never refuses.
    const base = deps;
    deps = { ...base, usageFor: geminiFreshUsage(base, log, app.name) };
  }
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
  const queryTokenRejected = queryCarriesToken(url.search);
  const token = sharedToken ?? (queryTokenRejected ? undefined : (extractToken(req, app.name) ?? (queryKey !== undefined && parseToken(queryKey) !== undefined ? queryKey : undefined)));
  let valid = sharedToken !== undefined;
  if (token && !valid) {
    try {
      valid = await verifyToken(deps.store, app.name, token, deps.now());
    } catch {
      deps.metrics.authFailure("auth-error", app.name);
      return providerError(style, 502, "gateway store unavailable", "store_unavailable");
    }
  }
  if (!valid) {
    deps.metrics.authFailure("bad-token", app.name);
    log(badTokenLogEntry({ req, app: app.name, provider: app.provider, path: rest || "/", queryTokenRejected, queryKey }));
    return providerError(style, 401, "invalid or missing gateway token", "bad_token");
  }
  const agyKey = app.provider === "gemini" ? agyQuotaKey(req.headers.get(AGY_QUOTA_HEADER)) : undefined;
  if (app.provider === "gemini" && rest === AGY_QUOTA_PATH && req.method === "GET") {
    const lookupModel = agyQuotaModel(url.searchParams.get("model"));
    const receipt = agyKey && lookupModel ? await geminiState.quotaReceipt(app.name, agyKey, lookupModel, deps.now().getTime()) : undefined;
    return new Response(receipt ? JSON.stringify(receipt) : null, {
      status: receipt ? 200 : 404,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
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
  let sessionKey: string | undefined = sessionKeyFromHeaders(req.headers) ?? (app.provider === "grokbuild" ? grokbuildSessionKeyFromHeaders(req.headers) : undefined);
  /** True when the id came from a body `prompt_cache_key`: a client-chosen key that may be one value per user or project. Pool affinity ignores it (except for Codex). */
  let sessionKeyIsCacheKey = false;
  /** True when the id was an escaped `session_id` inside message text (not the client's own field). Pool affinity ignores it. */
  let sessionKeyIsQuoted = false;
  const client = clientFamily(req.headers.get("user-agent"));
  // The project `org/repo` of the working folder, sent by the wrappers. Shape-checked: anything else is dropped. Never logged.
  let project = validProjectLabel(req.headers.get(PROJECT_HEADER));
  let recorded = false;
  const inflightRequestId = randomUUID();
  let inflightTracked = false;
  let inflightEnded = false;
  let inflightTimer: ReturnType<typeof setInterval> | undefined;
  let inflightStreamOwned = false;
  const inflightHeartbeatMs = deps.inflightHeartbeatMs ?? 30_000;
  const startInflight = (activeIdentity: string): void => {
    if (inflightTracked || inflightEnded || metaCall || routeKind !== "model") return;
    inflightTracked = true;
    const nowIso = deps.now().toISOString();
    void deps.store.recordInflightStart({
      requestId: inflightRequestId,
      replicaId,
      app: app.name,
      provider: app.provider,
      identity: activeIdentity,
      sessionKey: sessionKey ?? null,
      model: model ?? null,
      project: project ?? validProjectLabel(app.defaultProject) ?? null,
      startedAt: nowIso,
      heartbeatAt: nowIso,
    }).catch((err: unknown) => {
      try {
        log(JSON.stringify({ event: "inflight_write_error", op: "start", app: app.name, provider: app.provider, error: err instanceof Error ? err.message : String(err) }));
      } catch {
        // Observation must never affect the response.
      }
    });
    if (inflightHeartbeatMs > 0) {
      inflightTimer = setInterval(() => {
        if (inflightEnded) return;
        void deps.store.touchInflight([inflightRequestId], deps.now()).catch(() => undefined);
      }, inflightHeartbeatMs);
      inflightTimer.unref?.();
    }
  };
  const endInflight = (): void => {
    if (inflightEnded) return;
    inflightEnded = true;
    if (inflightTimer !== undefined) {
      clearInterval(inflightTimer);
      inflightTimer = undefined;
    }
    if (!inflightTracked) return;
    void deps.store.recordInflightEnd(inflightRequestId).catch((err: unknown) => {
      try {
        log(JSON.stringify({ event: "inflight_write_error", op: "end", app: app.name, provider: app.provider, error: err instanceof Error ? err.message : String(err) }));
      } catch {
        // Observation must never affect the response.
      }
    });
  };
  interface UpstreamAttemptMeta {
    attempt: number;
    attemptKey: string;
    identity: string;
    startedAt: number;
  }
  const requestAttemptId = trace?.traceId ?? randomUUID();
  let attemptSeq = 0;
  const recordedAttemptKeys = new Set<string>();
  const attemptUsageByRes = new WeakMap<Response, { counts: UsageCounts; streamed: boolean }>();
  let activeAttempt: UpstreamAttemptMeta | undefined;
  let lastAttemptMeta: UpstreamAttemptMeta | undefined;
  const startAttemptMeta = (ident: string): UpstreamAttemptMeta => {
    const attempt = ++attemptSeq;
    const meta: UpstreamAttemptMeta = {
      attempt,
      attemptKey: `${requestAttemptId}:${attempt}`,
      identity: ident,
      startedAt: performance.now(),
    };
    lastAttemptMeta = meta;
    activeAttempt = meta;
    return meta;
  };
  /** Gemini only: the Code Assist method and what the last upstream call used (the User-Agent kind and the host), the login's project (never logged) and what Google said. */
  const geminiCall: {
    method?: string;
    ua?: string;
    host?: "daily";
    project?: string;
    route?: "antigravity" | "google-ai-plan";
    interactionsBody?: Uint8Array;
    interactionsToken?: string;
    /** Google AI Ultra: the model the call ran on, as the prompt-count key (the `model` parameter of `record` is the served label). */
    ultraModel?: string;
    google?: GeminiRefusalLog;
  } = {};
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
    if (answered !== undefined && !isClaudeModelLabel(answered)) return answered;
    return isClaudeModelLabel(name) ? target : name;
  };
  const record = (identity: string, status: string, httpStatus: number, counts: UsageCounts | undefined, streamed: boolean, tap?: string, model?: string, reason?: string, upstream?: UpstreamErrorSummary, meta?: ResponseMeta, diag?: { idleMs?: number; stale?: boolean }): void => {
    endInflight();
    if (recorded) return;
    recorded = true;
    const finalAttempt = activeAttempt && !recordedAttemptKeys.has(activeAttempt.attemptKey) ? activeAttempt : undefined;
    if (finalAttempt) recordedAttemptKeys.add(finalAttempt.attemptKey);
    const latencyMs = Math.round(performance.now() - started);
    // Owner rule (5 Dec 2026): only a model call that serves an agent turn is `inference`. A model list, a usage or limit read, a token or
    // profile read, a catalogue read and a refused path are `meta`: no session key, no ledger row, no session or Console session count. A meta call that the
    // provider billed in tokens (an embedding, for example) still writes its row, without a session key, so real spend stays complete.
    const inference = !metaCall;
    const c = counts ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const skipDuplicateAbortRow = status === "client_aborted" && !finalAttempt && !hasUsageTokens(c) && recordedAttemptKeys.size > 0;
    const finalModel = servedModel(c.model, model);
    const modelSplit = splitModelThoughtLevel(finalModel ?? model);
    const resolvedThoughtLevel: ThoughtLevel =
      thoughtLevel !== undefined && thoughtLevel !== "none"
        ? thoughtLevel
        : (modelSplit.thoughtLevel ?? thoughtLevel ?? "none");
    const cost = counts ? estimateCostWarn(app.provider, { ...counts, model: counts.model ?? model }, log) : undefined;
    const row: UsageRow = {
      ts: deps.now().toISOString(),
      app: app.name,
      provider: app.provider,
      identity,
      ...(finalModel ? { model: finalModel } : {}),
      ...(inference || finalModel !== undefined || resolvedThoughtLevel !== "none" ? { thoughtLevel: resolvedThoughtLevel } : {}),
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      ...(counts?.reasoningTokens !== undefined ? { reasoningTokens: counts.reasoningTokens } : {}),
      cacheReadTokens: c.cacheReadTokens,
      cacheWriteTokens: c.cacheWriteTokens,
      ...(c.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: c.cacheWrite1hTokens } : {}),
      ...(cost !== undefined ? { estCostUsd: cost } : {}),
      status,
      httpStatus,
      latencyMs,
      streamed,
      ...(inference && sessionKey ? { sessionKey } : {}),
      ...(client ? { client } : {}),
      ...(project ?? validProjectLabel(app.defaultProject) ? { project: project ?? validProjectLabel(app.defaultProject) } : {}),
      ...(ttfbMs !== undefined ? { ttfbMs } : {}),
      ...(meta?.stopReason ? { stopReason: meta.stopReason } : {}),
      ...(meta ? { toolCalls: meta.toolCalls, ...(meta.toolNames.length > 0 ? { toolNames: meta.toolNames } : {}) } : {}),
      // Only a served request counts its tool errors: a client resends the same body after a refusal or a failure.
      ...(status === "ok" && toolErrors !== undefined ? { toolErrors } : {}),
      routeKind,
      // `model` above is the served model (the upstream's own word); the name the client asked for stays apart.
      ...(model ? { requestedModel: model } : {}),
      ...(finalAttempt ? { attempt: finalAttempt.attempt, attemptKey: finalAttempt.attemptKey } : {}),
    };
    // The TTFB and tool metrics take served requests only, so error bodies and client retries do not skew them.
    const served = status === "ok";
    try {
      if ((inference || hasUsageTokens(c)) && !skipDuplicateAbortRow) deps.ledger.push(row);
      // Google AI Ultra: the prompt count Google measured is kept per conversation, to prove a context overflow when Google later answers its generic 400.
      if (inference && status === "ok" && geminiCall.route === "google-ai-plan" && sessionKey !== undefined && geminiCall.ultraModel !== undefined && counts) {
        geminiState.notePromptTokens(app.name, sessionKey, geminiCall.ultraModel, counts.inputTokens + counts.cacheReadTokens);
      }
      if (!inference) deps.metrics.metaRequest?.(app.name, app.provider, otelRouteKind === "model" ? "other" : otelRouteKind);
      deps.metrics.request({
        app: app.name,
        provider: app.provider,
        identity,
        status,
        httpStatus,
        ...(diag?.stale ? { stale: true } : {}),
        latencyMs,
        ...(row.model ?? model ? { model: row.model ?? model } : {}),
        admitModel: served,
        thoughtLevel: resolvedThoughtLevel,
        ...(counts ? { tokens: c } : {}),
        ...(served ? { ...(ttfbMs !== undefined ? { ttfbMs } : {}), ...(meta ? { toolCalls: meta.toolCalls } : {}), ...(toolErrors ? { toolErrors } : {}) } : {}),
      });
      const abnormalStopReason = isAbnormalStopReason(meta?.stopReason) ? meta.stopReason : undefined;
      if (abnormalStopReason) deps.metrics.stopReason?.({ provider: app.provider, reason: abnormalStopReason });
      // OPUS-03: detect silent requested-vs-served model substitution after normalizing `models/` prefix, Gemini thought-level suffixes, and case.
      if (inference && httpStatus < 400 && model && c.model) {
        const reqNorm = normalizeComparableModel(model);
        const srvNorm = normalizeComparableModel(finalModel ?? c.model);
        if (reqNorm && srvNorm && reqNorm !== srvNorm) {
          deps.metrics.modelMismatch?.({ app: app.name, provider: app.provider, requested: model, served: finalModel ?? c.model });
          log(JSON.stringify({ event: "model_mismatch", app: app.name, provider: app.provider, identity, requested: model, served: finalModel ?? c.model, normalizedRequested: reqNorm, normalizedServed: srvNorm, status }));
        }
      }
      // CARBON-05: tag cyber/safety policy violations in upstream HTTP error responses.
      const cyberPolicyUpstream = httpStatus >= 400 && isCyberPolicyViolation(upstream);
      const effectiveReason = reason ?? (cyberPolicyUpstream ? "cyber_policy_violation" : undefined);
      if (cyberPolicyUpstream) {
        deps.metrics.streamError?.({ app: app.name, provider: app.provider, event: "upstream_error", errorType: "cyber_policy_violation" });
      }
      // An answer of 400 or more also names the method and the path of the request (never its query: that can hold a token).
      // A Gemini call keeps `method` for its Code Assist method (`geminiLogFields`), so it adds the path only.
      // A served model-route request must carry a tap result. "absent" says it never reached the tap, so a silent drop shows in the log and the metric.
      // A client abort, a stream error inside a 200 answer, an idle timeout, or an incomplete stream is no tap miss: the answer was cut, so it logs and counts "aborted". A Gemini countTokens call runs no model and has no usage.
      const tapExpected = !metaCall && routeKind === "model" && httpStatus < 400;
      const cut = status === "client_aborted" || status === "stream_error" || status === "stream_idle_timeout" || status === "incomplete_stream";
      const loggedTap = tapExpected ? (cut ? "aborted" : (tap ?? "absent")) : tap;
      const diagnostic = tapDiagnostic;
      if (tapExpected) deps.metrics.usageTap?.({ app: app.name, provider: app.provider, result: loggedTap ?? "absent", ...(diagnostic && loggedTap !== "ok" ? { format: diagnostic.responseShape.format } : {}) });
      const gemini404Message = app.provider === "gemini" && httpStatus === 404 && upstream?.message ? redactText(scrubGoogleText(upstream.message, geminiCall.project)) : undefined;
      const loggedUpstream = upstream && (app.provider === "gemini" ? { code: String(httpStatus), ...(gemini404Message ? { message: gemini404Message } : {}) } : upstream);
      const pathFields = diagnostic
        ? { method: usageLogMethod(req.method), path: `/${app.name}${app.provider === "gemini" ? sanitiseSurfacePath(rest) : usageLogPath(rest)}` }
        : httpStatus >= 400
          ? { ...(app.provider !== "gemini" ? { method: req.method } : {}), path: app.provider === "gemini" ? `/${app.name}${sanitiseSurfacePath(rest)}` : url.pathname }
          : {};
      const includeDuration = status === "upstream_headers_timeout" || status === "stream_idle_timeout" || status === "client_aborted" || status === "incomplete_stream";
      log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity, kind: inference ? "inference" : "meta", ...(app.provider === "gemini" && !diagnostic ? geminiLogFields() : {}), status, http: httpStatus, ...(includeDuration ? { durationMs: latencyMs } : {}), ...(diag?.idleMs !== undefined ? { idleMs: diag.idleMs } : {}), ...pathFields, ...diagnostic, ...(loggedTap ? { tap: loggedTap } : {}), ...(abnormalStopReason ? { stopReason: abnormalStopReason } : {}), ...(effectiveReason ? { reason: effectiveReason } : {}), ...(cyberPolicyUpstream ? { cyberPolicyViolation: true } : {}), ...(loggedUpstream ? { upstream: loggedUpstream } : {}), ...(geminiCall.google && httpStatus >= 400 ? { google: geminiCall.google } : {}) }));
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
  let thoughtLevel: ThoughtLevel | undefined;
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
  /** The full-pool probe this request claimed while an active auto-reset recovery runs. */
  let fullPoolFlight: FullPoolFlight | undefined;
  /** Ends the probe's flight: a follower that waits on it learns whether recovery restored capacity. Leaves a newer flight of the same key alone. */
  const settleFullPoolFlight = (restored = false): void => {
    const flight = fullPoolFlight;
    fullPoolFlight = undefined;
    if (flight === undefined) return;
    flight.restored = restored;
    if (fullPoolFlights.get(flight.key) === flight) fullPoolFlights.delete(flight.key);
    flight.settle();
  };
  const clearFullPoolProbe = (): void => {
    settleFullPoolFlight(true);
  };
  const holdFullPoolProbe = (): void => {
    settleFullPoolFlight(false);
  };
  try {
    return await run();
  } catch (err) {
    // Anything unexpected after auth: one ledger row and the app's own error shape, never the cause.
    req.signal.removeEventListener("abort", onAbort);
    if (err instanceof UpstreamHeadersTimeoutError || ctrl.signal.reason instanceof UpstreamHeadersTimeoutError) {
      deps.metrics.streamTimeout?.({ provider: app.provider, phase: "headers" });
      record(identity, "upstream_headers_timeout", 504, undefined, false, undefined, model, "upstream_headers_timeout");
      return providerError(style, 504, "upstream provider timed out before sending response headers", "upstream_headers_timeout");
    }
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
    if (!inflightStreamOwned) endInflight();
    // Any end without a settled probe (a refusal, a 5xx answer, a timeout, a client that left) starts the wait.
    holdFullPoolProbe();
    releaseAutoReset?.();
    releaseCodexProbe?.();
    releaseBody?.();
  }

  async function run(): Promise<Response> {
  if (!pathAllowed(rest, style) && app.provider === "gemini") return refuseSurface({ status: 404, family: "unknown", slug: "path_not_allowed", reason: "Encoded slashes and dot segments are not allowed in the path." });
  if (!pathAllowed(rest, style)) {
    otelRouteKind = "deny";
    return reject(400, "encoded slashes and dot segments are not allowed in the path", identityForRow, undefined, undefined, "path_not_allowed");
  }
  let route = routeFor(app.provider, style, req.method, rest);
  if (app.provider === "codex") route = chatgptCallerRoute(route, app.name, req.headers, rest);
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
  /** Some side routes (Grok speech) still allow one locked 401 refresh and retry so expired OIDC tokens recover cleanly. */
  const refreshOn401 = route?.kind === "upstream" && route.refreshOn401 === true;
  /**
   * A Gemini Code Assist call (`POST /v1internal:<method>`): a pass-through on the model path, so
   * every method gets the pool behaviour (the member pick, the refresh after a 401, the hold and the failover after a limit answer).
   */
  const geminiPost = app.provider === "gemini" && route === undefined && req.method.toUpperCase() === "POST";
  /** A public model call (`/v1beta/models/<m>:<method>`): it takes the same model path as a Code Assist call, with its body and answer converted by the adapter. */
  const publicCall = geminiPost ? parsePublicCall(rest) : undefined;
  /** The native Interactions API call (`POST /v1beta/interactions`, OpenCode with a Gemini 4 model): the Ultra route serves it, the body goes on unchanged. */
  const interactionsCall = geminiPost && parseInteractionsPath(rest);
  const codeAssist = geminiPost ? (parseCodeAssistPath(rest) ?? (publicCall ? { method: publicCall.method, model: true } : interactionsCall ? { method: "interactions", model: true } : undefined)) : undefined;
  const noteAgyReset = (resetAt: number | undefined): void => {
    if (!agyKey || req.signal.aborted || (codeAssist?.method !== "generateContent" && codeAssist?.method !== "streamGenerateContent")) return;
    // ACP selects the levelled model. The public path can name its base model.
    const requested = agyQuotaModel(model);
    const nowMs = deps.now().getTime();
    if (requested) geminiState.noteQuotaReceipt(app.name, agyKey, requested, { startedAt: startedWallMs, resetAt: resetAt !== undefined && resetAt > nowMs ? resetAt : null }, nowMs);
  };
  const providerAgyReset = (bytes: Uint8Array, nowMs: number): number | undefined => {
    // RetryInfo is a retry hint. Only the provider's quota timestamp or quota reset delay proves its reset.
    // Google can name either the public path model or the thinking-level model used for this call.
    const models = [model, publicCall?.model].filter((id): id is string => id !== undefined);
    const seconds = geminiQuotaResetAt(bytes, nowMs, models);
    return seconds === undefined ? undefined : seconds * 1000;
  };
  const agyUsageReset = (usages: Array<PoolUsage | undefined>, nowMs: number): number | undefined => {
    if (!agyKey) return undefined;
    const reset = earliestReserveReset(usages, 100, nowMs, (usage) => creditsCoverFullWindow(app, usage, nowMs));
    return reset === undefined ? undefined : geminiReserveResetAt(reset);
  };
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
  // Fail-closed OAuth official-CLI and protocol-type guard: runs before any body read, credential lookup or upstream call.
  // Gateway-served local metadata (`serve`, including `/ais/app`), gateway model-list union endpoints (`route.models`),
  // and read-only Claude OAuth profile metadata (`claude-profile`, matching Codex's served `accounts/check` route) stay
  // exempt so `ais t3 sync` (which polls `GET /api/oauth/profile` to verify `account.uuid` without a CLI UA) never
  // triggers false 403s. Deliberate exception for pinned Claude apps: pool apps answer synthetically with zero upstream
  // calls, and pinned apps SWR-cache the profile in HoardDB KV (no inference traffic, no UA forgery).
  // `claude-usage` stays guarded so non-CLI reads cannot poison or hide reset grants on pinned apps.
  const cliGuardExempt = route?.kind === "serve"
    || (route?.kind === "upstream" && route.models !== undefined)
    || (route?.kind === "account" && route.op === "claude-profile");
  if (!cliGuardExempt) {
    const geminiRoute = app.provider !== "gemini"
      ? undefined
      : app.target.kind === "pool"
        ? app.target.route
        : await deps.creds.geminiRouteOf?.(app.target.identity).catch(() => undefined);
    const cliVerdict = validateOAuthCliRequest({
      provider: app.provider,
      method: req.method,
      rest,
      userAgent: req.headers.get("user-agent"),
      geminiRoute,
    });
    if (!cliVerdict.ok) {
      deps.metrics.blockedNonCli?.(app.provider, cliVerdict.reason);
      return reject(403, cliVerdict.message, identityForRow, undefined, `official_cli_required:${cliVerdict.reason}`, "official_cli_required");
    }
  }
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
        url: app.provider === "gemini" ? modelsList.url : listUrl(app.provider, modelsList.url, url.search),
        incoming: req.headers,
        signal: ctrl.signal,
        single: modelsList.models === "one",
        ...(modelsList.modelId !== undefined ? { modelId: modelsList.modelId } : {}),
        ...(app.provider === "gemini" && modelsList.models !== "one" ? { onListed: (ids) => geminiState.noteLiveModels(app.name, ids, deps.now().getTime()) } : {}),
      });
      req.signal.removeEventListener("abort", onAbort);
      const staleReason = listed.headers.get(MODELS_STALE_REASON_HEADER) ?? undefined;
      const isStale = staleReason !== undefined || listed.headers.get(MODELS_CACHE_HEADER) === "stale";
      if (listed.status < 400) {
        record(
          identityForRow,
          "ok",
          listed.status,
          undefined,
          false,
          undefined,
          undefined,
          staleReason ? `stale:${staleReason}` : undefined,
          undefined,
          undefined,
          isStale ? { stale: true } : undefined,
        );
        return listed;
      }
      const refused = await peek(listed, ERROR_PEEK_BYTES);
      const gwErr = listed.headers.get(GATEWAY_ERROR_HEADER) ?? undefined;
      const errStatus =
        gwErr === "no_eligible_login" || gwErr === "login_dead" || gwErr === "credential_unavailable"
          ? "credential_error"
          : gwErr === "model_not_found"
            ? "rejected"
            : "upstream_error";
      record(identityForRow, errStatus, listed.status, undefined, false, undefined, undefined, gwErr, summariseUpstreamError(refused.bytes));
      return refused.res;
    }
    if (route?.kind !== "serve") throw new Error("unreachable: not a served route");
    const served = await serveRoute(route.name, { app, style, deps, signal: ctrl.signal, cache: resetCredits, ...(token ? { presentedToken: token } : {}) });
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
  const isRealtimeCall =
    app.provider === "codex" &&
    req.method.toUpperCase() === "POST" &&
    /^(?:\/backend-api)?(?:\/codex)?(?:\/v1)?\/realtime\/calls$/.test(classifiedPath(rest).path);
  if (isRealtimeCall) {
    model = await realtimeCallModel(body, req.headers.get("content-type") ?? "");
  } else {
    model =
      adapter.modelFromPath?.(rest) ??
      (adapter.modelFromBody
        ? adapter.modelFromBody(body.kind === "buffered" ? body.bytes : body.kind === "stream" ? body.head : undefined)
        : requestModel(body)) ??
      (body.kind === "stream"
        ? app.provider === "gemini"
          ? headModel(body.head)?.replace(/^models\//i, "")
          : headModel(body.head)
        : undefined);
  }
  const banned = bannedGatewayModel(model);
  if (banned) {
    deps.metrics.rejection(app.name, "banned_model");
    return reject(403, `model "${banned}" is banned by gateway policy`, identityForRow, model, "banned_model", "banned_model");
  }
  // Fail closed before upstream when a streamed model-bearing Gemini request has no verified model in `body.head`
  // (e.g. `model` placed after a >64 KiB payload in a >32 MiB body), so a banned model cannot bypass the pre-upstream gate.
  if (app.provider === "gemini" && body.kind === "stream" && !side && !plainCall && !fileUpload && (routeKind === "model" || codeAssist?.model === true) && model === undefined) {
    deps.metrics.rejection(app.name, "model");
    return reject(413, "request too large to verify the model before forwarding", identityForRow, model, "body_too_large", "body_too_large");
  }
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
  thoughtLevel = extractThoughtLevel({
    provider: app.provider,
    model,
    ...(body.kind === "buffered" ? { bodyBytes: body.bytes } : body.kind === "stream" && body.head ? { bodyHead: body.head } : {}),
  });
  if (body.kind === "buffered" && adapter.usageStyle(style) === "anthropic" && /\/messages\/?$/.test(rest)) toolErrors = countToolErrors(body.bytes);
  if (!sessionKey && body.kind === "buffered") {
    const fromBody = sessionKeyFromBodyTailWithSource(body.bytes);
    sessionKey = fromBody?.key;
    sessionKeyIsCacheKey = fromBody?.cacheKey === true;
    sessionKeyIsQuoted = fromBody?.quoted === true;
  }
  if (app.provider === "gemini") {
    const needSession = sessionKey === undefined || sessionKeyIsQuoted;
    const needProject = project === undefined;
    if ((needSession || needProject) && body.kind === "buffered") {
      // Parse the buffered Gemini body once for the client's own session id and system-declared working directory.
      const meta = geminiBodyMetadata(body.bytes);
      if (needSession && meta.sessionKey !== undefined) {
        sessionKey = meta.sessionKey;
        sessionKeyIsCacheKey = false;
        sessionKeyIsQuoted = false;
      }
      if (needProject && meta.project !== undefined) project = meta.project;
    } else if ((needSession || needProject) && body.kind === "stream" && body.head) {
      const meta = geminiHeadMetadata(body.head);
      if (needSession && meta.sessionKey !== undefined) {
        sessionKey = meta.sessionKey;
        sessionKeyIsCacheKey = false;
        sessionKeyIsQuoted = false;
      }
      if (needProject && meta.project !== undefined) project = meta.project;
    }
  }
  if (project === undefined) {
    // Fallback for clients that omit X-AIS-Project (e.g. T3 threads, subagents, OpenAI-compatible SDKs):
    // inspect only system/developer instructions, never user message text.
    if (body.kind === "buffered") project = systemProjectFromBody(body.bytes);
    else if (body.kind === "stream" && body.head) project = systemProjectFromHead(body.head);
  }
  if (project === undefined && app.defaultProject !== undefined) {
    project = validProjectLabel(app.defaultProject);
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
  /**
   * Gemini only: a quota refusal whose Google body names its model limits that model alone (other models of the same member still
   * serve), so its hold key is the model, not the family. The scope text is the model id; a family name never equals one.
   */
  const geminiModelScope: string | undefined = app.provider === "gemini" ? model : undefined;
  const geminiRequiresAntigravity = app.provider === "gemini" && (
    plainCall
    || codeAssist?.method === "countTokens"
    || body.kind === "stream"
    || model === undefined
    || resolveUltraModel(model) === undefined
  );
  // A gemini pool app with a route (types.ts, `GeminiPoolRoute`) takes only the members of that route: its T3 client (agy or OpenCode)
  // matches that login type. A request only the Antigravity route can serve also drops the Ultra members of a route-less pool.
  const poolRoute = app.provider === "gemini" && app.target.kind === "pool" ? app.target.route : undefined;
  if ((geminiRequiresAntigravity || interactionsCall || poolRoute !== undefined) && app.target.kind === "pool" && deps.creds.geminiRouteOf) {
    const basePoolMembers = deps.poolMembers.bind(deps);
    const routeOf = deps.creds.geminiRouteOf.bind(deps.creds);
    // A route pool keeps its own members for every request: on the Ultra pool, a request that route cannot serve (a large streamed
    // body, countTokens, another model) gets the provider's clear 501 from its member (providers/gemini.ts), never an empty pool.
    const keep = (route: string | undefined): boolean =>
      poolRoute !== undefined ? route === poolRoute : interactionsCall ? route === "google-ai-plan" : !(geminiRequiresAntigravity && route === "google-ai-plan");
    deps = {
      ...deps,
      poolMembers: async (provider: GatewayProvider): Promise<string[]> => {
        const all = await basePoolMembers(provider);
        if (provider !== "gemini") return all;
        const checked = await Promise.all(all.map(async (name) => (keep(await routeOf(name).catch(() => undefined)) ? name : undefined)));
        return checked.filter((name): name is string => name !== undefined);
      },
    };
  }
  const modelScopedKey = (name: string): string | undefined => (geminiModelScope !== undefined ? `${exKey(name)}${MODEL_HOLD_SEP}${geminiModelScope}` : undefined);
  /** Pool members currently excluded: per-request quota exhaustion plus active short credential/burst holds. */
  const exhaustedNames = async (): Promise<Set<string>> => {
    const out = new Set<string>();
    const now = deps.now().getTime();
    const prefix = `${app.provider}\u0000`;
    for (const [k, until] of [...requestQuotaExhausted]) {
      if (until <= now) {
        requestQuotaExhausted.delete(k);
        settlingResets.delete(k);
      } else if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        const scoped = rest.indexOf(MODEL_HOLD_SEP);
        if (scoped >= 0) {
          const scope = rest.slice(scoped + MODEL_HOLD_SEP.length);
          if ((holdScope !== undefined && scope === holdScope) || (geminiModelScope !== undefined && scope === geminiModelScope)) out.add(rest.slice(0, scoped));
        } else {
          out.add(rest);
        }
      }
    }
    for (const [k, until] of [...sharedHoldDeadlines]) {
      if (until <= now) {
        sharedHoldDeadlines.delete(k);
        holds.delete(k);
      } else if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        const scoped = rest.indexOf(MODEL_HOLD_SEP);
        if (scoped >= 0) {
          const scope = rest.slice(scoped + MODEL_HOLD_SEP.length);
          if ((holdScope !== undefined && scope === holdScope) || (geminiModelScope !== undefined && scope === geminiModelScope)) out.add(rest.slice(0, scoped));
          continue;
        }
        const name = rest;
        // A member held for a credential failure (short or long) is released as soon as its credential file changes:
        // a fresh login must not wait out the hold.
        const h = holds.get(k);
        if (h?.kind === "cred" && (await credentialSignature(deps, app.provider, name)) !== h.sig) {
          sharedHoldDeadlines.delete(k);
          holds.delete(k);
        } else out.add(name);
      }
    }
    return out;
  };
  /** Hold a member for one model after an unsupported-model 400 (for example a ChatGPT account rejecting a Pro-only Codex model). */
  const holdUnsupportedModel = (name: string, message?: string): void => {
    if (holdScope === undefined || holdScope.length > MAX_UNSUPPORTED_MODEL_NAME_LEN) return;
    const key = scopedKey(name);
    if (key === undefined) return;
    const nowMs = deps.now().getTime();
    if (!holds.has(key)) {
      let count = 0;
      let oldestKey: string | undefined;
      let oldestDeadline = Infinity;
      for (const [k, h] of [...holds]) {
        if (h.kind !== "unsupported_model") continue;
        const deadline = sharedHoldDeadlines.get(k) ?? 0;
        if (deadline <= nowMs) {
          sharedHoldDeadlines.delete(k);
          holds.delete(k);
          continue;
        }
        count += 1;
        if (deadline < oldestDeadline) {
          oldestDeadline = deadline;
          oldestKey = k;
        }
      }
      if (count >= MAX_UNSUPPORTED_MODEL_HOLDS && oldestKey !== undefined) {
        sharedHoldDeadlines.delete(oldestKey);
        holds.delete(oldestKey);
      }
    }
    sharedHoldDeadlines.set(key, nowMs + UNSUPPORTED_MODEL_HOLD_MS);
    holds.set(key, { kind: "unsupported_model", long: true, ...(message ? { message } : {}) });
  };
  /** Hold a member whose credential failed: ten minutes (or until its credential file changes) when only a person can fix it, else briefly. */
  const holdCredentialFailure = async (name: string, err: unknown): Promise<void> => {
    const long = err instanceof GatewayCredentialError && (err.loggedOut || err.code === "retired" || err.code === "unknown-identity" || err.code === "unmanaged-login");
    const message = err instanceof GatewayCredentialError ? err.clientMessage : "upstream credential unavailable";
    sharedHoldDeadlines.set(exKey(name), deps.now().getTime() + (long ? CREDENTIAL_HOLD_MS : BURST_HOLD_DEFAULT_MS));
    holds.set(exKey(name), { kind: "cred", long, message, sig: await credentialSignature(deps, app.provider, name) });
  };
  /** Resets that members' own proven-exhaustion 429s reported during this request (they count even when a reading is stale). */
  const limitResets: LimitCandidate[] = [];
  const noteLimitReset = (headers: Headers, key: string, nowMs: number, holdUntilMs: number): void => {
    const resetMs = parseResetMs(headers.get("anthropic-ratelimit-unified-reset") ?? undefined)
      ?? parseResetMs(headers.get(SUBSCRIPTION_RESET_HEADER) ?? undefined);
    if (resetMs === undefined) return;
    const resetSec = Math.ceil(resetMs / 1000);
    const nowSec = Math.floor(nowMs / 1000);
    const claimHeader = headers.get("anthropic-ratelimit-unified-representative-claim") ?? "";
    const claim: LimitSlot = claimHeader.startsWith("five_hour") ? "short" : "long";
    if (resetMs <= nowMs) {
      // Upstream returned a 429 after its reset boundary passed. Hold and report a brief settle window instead of
      // jumping to another member's later reset. Round up from the hold deadline so `holdUntilMs <= resetAtSec * 1000`.
      const candidate: LimitCandidate = { resetAtSec: Math.ceil(holdUntilMs / 1000), claim, buffered: true };
      limitResets.push(candidate);
      settlingResets.set(key, candidate);
    } else if (resetSec <= nowSec + RESET_SETTLE_BUFFER_SEC) {
      const candidate: LimitCandidate = {
        resetAtSec: Math.max(resetSec + RESET_SETTLE_BUFFER_SEC, Math.ceil(holdUntilMs / 1000)),
        claim,
        buffered: true,
      };
      limitResets.push(candidate);
      settlingResets.set(key, candidate);
    } else {
      limitResets.push({ resetAtSec: resetSec, claim });
      settlingResets.delete(key);
    }
  };
  /** Record a quota exhaustion for this request only (in-request failover), or a brief shared burst hold for non-quota 429s. */
  const holdQuota = (name: string, res: Response): void => {
    const nowMs = deps.now().getTime();
    if (app.provider === "gemini" || app.provider === "grokbuild") {
      // Gemini and Grok Build keep no cross-request hold: the member that really refused is skipped for the rest of THIS request only.
      requestQuotaExhausted.set(exKey(name), nowMs + GEMINI_REQUEST_SKIP_MS);
      return;
    }
    const proven = res.headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1" || (res.status === 429 && provesSubscriptionExhaustion(res.headers));
    const until = proven ? exhaustedUntil(res.headers, nowMs) : undefined;
    if (res.status === 429 && isModelScopedRejection(res.headers)) {
      // Only one model's own window is full: skip for this model in this request only (no cross-request quota hold).
      const key = scopedKey(name);
      if (key !== undefined) {
        requestQuotaExhausted.set(key, scopedResetUntil(res.headers, nowMs));
        if ((deps.refreshUsageAfterQuota ?? deps.refreshUsage) && !recoverySignal) void refreshAfterQuota(name, true);
      } else {
        sharedHoldDeadlines.set(exKey(name), burstHoldUntil(res.headers, nowMs));
        holds.set(exKey(name), { kind: "burst", long: false });
      }
    } else if (until !== undefined) {
      // Proven quota exhaustion: skip for the rest of THIS request only; never persist a quota hold across requests.
      const key = exKey(name);
      if (res.status === 429) noteLimitReset(res.headers, key, nowMs, until);
      sharedHoldDeadlines.delete(key);
      holds.delete(key);
      requestQuotaExhausted.set(key, until);
      if ((deps.refreshUsageAfterQuota ?? deps.refreshUsage) && !recoverySignal) void refreshAfterQuota(name, false);
    } else if (res.status === 429) {
      // A burst 429 (no window rejected) is not about usage: its hold is the provider's retry-after.
      const key = exKey(name);
      sharedHoldDeadlines.set(key, burstHoldUntil(res.headers, nowMs));
      holds.set(key, { kind: "burst", long: false });
    }
  };
  /**
   * Refreshes usage from the source after a proven quota 429: skips only when a fresh (< USAGE_TTL_MS, non-stale,
   * no crossed reset boundary) reading already shows exhaustion (>= 100%) for the relevant scope, so exhausted pools
   * do not storm upstream while partial readings (e.g. 95%) immediately update to 100%.
   */
  const refreshAfterQuota = async (name: string, modelScoped: boolean): Promise<void> => {
    const refreshFn = deps.refreshUsageAfterQuota ?? deps.refreshUsage;
    if (!refreshFn) return;
    const current = await deps.usageFor(app.provider, name).catch(() => undefined);
    const nowMs = deps.now().getTime();
    if (current && !current.stale && current.status !== "unavailable") {
      const captured = Date.parse(current.capturedAt ?? "");
      if (Number.isFinite(captured) && nowMs - captured >= 0 && nowMs - captured < USAGE_TTL_MS && !hasCrossedResetBoundary(current, nowMs, captured)) {
        const view = modelScoped ? usageForModel(current, model) : current;
        // For model-scoped quota rejections, check only the matching model-scoped window(s); never suppress
        // a refresh because an account-wide maxUtilization or another model's window is already >= 100%.
        const alreadyFull = modelScoped
          ? (view?.windows ?? []).some((w) => w.model !== undefined && typeof w.utilization === "number" && Number.isFinite(w.utilization) && w.utilization >= 100)
          : view !== undefined && (
            (typeof view.maxUtilization === "number" && Number.isFinite(view.maxUtilization) && view.maxUtilization >= 100) ||
            (view.windows ?? []).some((w) => w.model === undefined && typeof w.utilization === "number" && Number.isFinite(w.utilization) && w.utilization >= 100)
          );
        if (alreadyFull) return;
      }
    }
    await refreshFn(app.provider, name).catch(() => undefined);
  };
  const holdDeadlineFor = (key: string): number | undefined => {
    const a = requestQuotaExhausted.get(key);
    const b = sharedHoldDeadlines.get(key);
    if (a === undefined) return b;
    if (b === undefined) return a;
    return Math.max(a, b);
  };
  /** The hold keys that keep `name` out of this request: its account-wide hold and its hold for this request's model. */
  const holdKeysFor = (name: string): string[] =>
    [exKey(name), ...(scopedKey(name) !== undefined ? [scopedKey(name)!] : []), ...(modelScopedKey(name) !== undefined ? [modelScopedKey(name)!] : [])].filter((k) => requestQuotaExhausted.has(k) || sharedHoldDeadlines.has(k));
  /** A member answered the request without a quota error: its account-wide hold and its hold for this model are over. */
  const releaseHolds = (name: string): void => {
    for (const k of holdKeysFor(name)) {
      requestQuotaExhausted.delete(k);
      sharedHoldDeadlines.delete(k);
      holds.delete(k);
      settlingResets.delete(k);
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
        const keys = new Map([...held].filter((name) => !exclude?.has(name)).map((name) => [name, holdKeysFor(name)]));
        const short = [...keys].filter(([, applicable]) => applicable.length > 0 && applicable.every((k) => holds.get(k)?.long === false));
        if (short.length === 0) return false;
        const quotaOut = new Set([...held, ...(exclude ?? [])]);
        const now = deps.now().getTime();
        const candidates = short.map(([name, applicable]) => ({ name, keys: applicable, until: Math.max(...applicable.map((k) => holdDeadlineFor(k) ?? now)) }))
          .sort((a, b) => a.until - b.until);
        for (const { name, keys: applicable, until } of candidates) {
          quotaOut.delete(name);
          if (!("identity" in (await pickIdentity(app, deps, quotaOut, model)))) continue;
          signal.throwIfAborted();
          if (applicable.some((k) => holds.get(k)?.long !== false)) {
            waits++;
            return true;
          }
          const remaining = remainingWait();
          if (remaining <= 0) return false;
          const delay = Math.max(...applicable.map((k) => holdDeadlineFor(k) ?? now)) - deps.now().getTime();
          waits++;
          await (deps.sleep ?? defaultSleep)(Math.min(Math.max(delay, SHORT_HOLD_MIN_SLEEP_MS), remaining), signal);
          if (until <= deps.now().getTime()) retryMember = name;
          return true;
        }
        return false;
      });
    } catch (err) {
      ctrl.signal.throwIfAborted();
      checkShortWaitDrain();
      if (signal.aborted) return false;
      throw err;
    }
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
    // When a member would be free without the short holds, the answer is about the hold, not about usage.
    if (rejectKind === "no-headroom" && app.target.kind === "pool") {
      // Only burst/cred holds are considered here: exclude members with a proven-quota hold, or members whose only holds
      // are `unsupported_model`. A member carrying both `unsupported_model` and a burst/cred hold stays eligible so the
      // burst/cred reason is reported instead of falling through to a false usage-limit 429.
      const held = await exhaustedNames();
      const quotaOut = new Set([...held].filter((n) => {
        const keys = holdKeysFor(n);
        return keys.some((k) => holds.get(k)?.kind === undefined)
          || (keys.length > 0 && keys.every((k) => holds.get(k)?.kind === "unsupported_model"));
      }));
      const reasonKey = (name: string): string | undefined => holdKeysFor(name)
        .filter((k) => holds.get(k)?.kind !== "unsupported_model")
        .sort((a, b) => (holdDeadlineFor(b) ?? 0) - (holdDeadlineFor(a) ?? 0))[0];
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
        const secs = Math.min(60, Math.max(1, Math.ceil(((holdDeadlineFor(reasonKey(free.identity) ?? "") ?? 0) - deps.now().getTime()) / 1000)));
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
      const activeSettling: LimitCandidate[] = [];
      if (app.target.kind === "pool") {
        const names = await eligibleMembers(app, deps).catch(() => []);
        const nowTime = now.getTime();
        for (const memberName of names) {
          for (const k of holdKeysFor(memberName)) {
            const until = holdDeadlineFor(k);
            const candidate = settlingResets.get(k);
            if (candidate && until !== undefined && until > nowTime) activeSettling.push(candidate);
          }
        }
      }
      const candidates = [...limitResets, ...activeSettling];
      let answer = nativeLimitResponse(app.provider, usages, reserve, now, candidates, app.target.kind === "pool" && app.provider === "claude");
      if (!answer) {
        const info = summariseLimit(usages, reserve, now, candidates);
        if (why !== undefined || !info.guessed) {
          const detail = why ?? "all pool members are at their limit";
          answer = genericLimitResponse(style, info.resetAtSec, now, `AIS gateway: ${detail}`, limitKind(info));
        }
      }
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
  const enabled = () => rulesEnabled ??= Promise.resolve().then(async () => {
    if (!autoReset) return false;
    return autoReset.enabledFor ? autoReset.enabledFor(await eligibleMembers(app, deps)) : autoReset.enabled();
  });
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
  /** Google's own 503 MODEL_CAPACITY_EXHAUSTED answer, as it came (status, headers, body): the gateway writes no capacity answer of its own. */
  const googleCapacityAnswer = (res: Response): Response => {
    req.signal.removeEventListener("abort", onAbort);
    record(identity, "rejected", res.status, undefined, false, undefined, model, "model_capacity");
    const headers = new Headers(res.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  const holdModelCapacity = (name: string, until: number): void => {
    const key = modelScopedKey(name);
    if (key === undefined) return;
    sharedHoldDeadlines.set(key, until);
    holds.set(key, { kind: "burst", long: true });
  };

  /** A dead or unusable login: Gemini clients get Google's own 401 UNAUTHENTICATED (never a limit error, which would make them snooze), others the gateway's 502. */
  const credentialStatus = (): number => (app.provider === "gemini" ? 401 : 502);
  const allPoolLoginsDead = (): Response => {
    const status = credentialStatus();
    record(identityForRow, "credential_error", status, undefined, false, undefined, model, "credential:login-dead");
    return providerError(style, status, `all ${app.provider} pool logins are logged out (saved logins cannot be refreshed); sign in again on the console Auth page`, "credential_unavailable");
  };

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
  /**
   * Validated live-refresh results already fetched during this request (prevents O(N^2) failover re-polling
   * and ensures failed/timed-out refreshes stay `undefined` instead of falling back to cached readings).
   */
  const refreshedThisRequest = new Map<string, PoolUsage | undefined>();
  /** True once initial selection fell through to `allowFull = true` under default reserve >= 100. */
  let fellThroughToAllowFull = false;
  /**
   * Builds a fresh-only view of usage for `names`: when refresh is wired, fetches readings (bounded)
   * at most once per member per request, and discards stale, failed, timed-out or missing readings so a stale cache
   * never refuses a request. Non-refusing default `reserve >= 100` paths may pass `{ auto: true }` to use the
   * claim-coordinated throttled refresher (`deps.refreshUsageAuto`).
   */
  const freshDepsFor = async (names: string[], opts?: { auto?: boolean; force?: boolean }): Promise<GatewayDeps> => {
    const cache = new Map<string, PoolUsage | undefined>();
    const signal = deps.drainSignal ? AbortSignal.any([ctrl.signal, deps.drainSignal]) : ctrl.signal;
    const refreshFn = opts?.auto ? (deps.refreshUsageAuto ?? deps.refreshUsage) : deps.refreshUsage;
    await Promise.all(names.map(async (name) => {
      if (!opts?.force && refreshedThisRequest.has(name)) {
        cache.set(name, refreshedThisRequest.get(name));
        return;
      }
      try {
        if (refreshFn) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), GEMINI_FRESH_READ_MS); });
          try {
            await untilStopped(signal, () => Promise.race([refreshFn(app.provider, name), late]));
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        const reading = await deps.usageFor(app.provider, name);
        const validated = isFreshReading(reading, deps.now().getTime()) ? reading : undefined;
        refreshedThisRequest.set(name, validated);
        cache.set(name, validated);
      } catch {
        refreshedThisRequest.set(name, undefined);
        cache.set(name, undefined);
      }
    }));
    return {
      ...deps,
      usageFor: async (provider, name) => (provider === app.provider && cache.has(name) ? cache.get(name) : deps.usageFor(provider, name)),
    };
  };
  // Round-robin new sessions ONLY when session affinity is active for this request, so the chosen member gets pinned
  // and individual requests of unpinned providers never bounce across accounts and thrash prompt cache.
  const rr = affinitySession !== undefined ? roundRobin : undefined;
  /**
   * Like `pickIdentity`, but when serving a Codex pool with a known `model` and per-member cached model lists
   * (`models-cache.ts`), excludes only members whose cached list is present and does NOT advertise `model`.
   * Members whose model list has not been read yet (`ids === undefined`) stay eligible, and a pinned session
   * member stays pinned unless its own cached list lacks `model`. If every remaining member lacks `model` in
   * cache or all remaining candidates are unavailable/over reserve, falls back cleanly to normal `pickIdentity`
   * so a stale cache never falsely blocks a valid model.
   */
  const pickCapable = async (
    targetApp: GatewayApp,
    targetDeps: GatewayDeps,
    exclude?: string | ReadonlySet<string>,
    targetModel?: string,
    allowFull = false,
    prefer?: string,
    rrState?: PoolRoundRobinState,
  ): Promise<Awaited<ReturnType<typeof pickIdentity>>> => {
    if (targetApp.provider === "codex" && targetApp.target.kind === "pool" && targetModel !== undefined && !side) {
      const skip = typeof exclude === "string" ? new Set([exclude]) : exclude;
      const members = await eligibleMembers(targetApp, targetDeps).catch(() => [] as string[]);
      const remaining = skip && skip.size > 0 ? members.filter((n) => !skip.has(n)) : members;
      const knownIncapable = new Set<string>();
      for (const name of remaining) {
        const ids = cachedMemberModels(targetDeps, targetApp.provider, name);
        if (ids !== undefined && !ids.has(targetModel)) knownIncapable.add(name);
      }
      if (knownIncapable.size > 0 && knownIncapable.size < remaining.length) {
        const capableOrUnknownOnly = new Set(skip);
        for (const name of knownIncapable) capableOrUnknownOnly.add(name);
        const preferred = await pickIdentity(targetApp, targetDeps, capableOrUnknownOnly, targetModel, allowFull, prefer, rrState);
        if ("identity" in preferred) return preferred;
      }
    }
    return pickIdentity(targetApp, targetDeps, exclude, targetModel, allowFull, prefer, rrState);
  };
  let picked = await pickCapable(app, deps, app.target.kind === "pool" ? await exhaustedNames() : undefined, model, false, pinned, rr);
  while ("reject" in picked && picked.reject === "no-headroom" && (await waitForShortHold())) picked = await pickCapable(app, deps, await exhaustedNames(), model, false, pinned, rr);
  if (affinity && affinitySession !== undefined && pinned !== undefined && !(pinReadAt !== undefined && affinity.recentRead(pinReadAt)) && "identity" in picked && picked.identity !== pinned) {
    // The preferred member could not serve. This replica may hold an old copy of the pin (another replica can have moved it within the trust
    // time), so read the store once, within the lookup budget, and prefer the stored member when it can serve. A lookup that read the store
    // a moment ago (younger than the lookup budget) already has the stored pin: no second read (it would cost the budget twice). After a
    // wait for a short hold the read is older, so the store is read again: another request of the session may have moved the pin.
    const stored = await affinity.reread(app.provider, app.name, affinitySession);
    if (stored !== undefined && stored !== pinned) {
      pinned = stored;
      const again = await pickCapable(app, deps, await exhaustedNames(), model, false, stored, rr);
      if ("identity" in again) picked = again;
    }
  }
  const reserve = app.reservePercent ?? DEFAULT_RESERVE_PERCENT;
  // Owner rule (19 Dec 2026): never refuse a request from a cached or stale usage reading.
  // Fast path above selects from cached readings whenever headroom exists; when cached readings look full or over reserve,
  // re-read live from upstream (for explicit reserve < 100, only a fresh live reading may refuse; at reserve 100, try upstream directly).
  let followedFailedFlight = false;
  if (autoReset && app.provider !== "gemini" && "reject" in picked && picked.reject === "no-headroom" && !autoResetSignal.aborted) {
    let followed: FullPoolFlight | undefined;
    const fullCandidate = async (claim = false): Promise<string | undefined> => {
      const members = await eligibleMembers(app, deps);
      const candidate = members.find((name) => !holds.has(exKey(name)));
      if (candidate === undefined) return undefined;
      const configured = await allowedMembers(app, deps);
      const readings = await Promise.all(configured.map((name) => deps.usageFor(app.provider, name)));
      const checkedAt = deps.now().getTime();
      if (!isAutoResetProvider(app.provider)) return undefined;
      const resets = readings.map((reading) => exhaustedWeeklyReset(reading, checkedAt, app.provider as AutoResetProvider, Infinity));
      if (resets.some((reset) => reset === undefined)) return undefined;
      const key = `${FULL_POOL_PROBE_PREFIX}${app.provider}:${configured.map((name, i) => `${name}@${Math.floor((resets[i] as number) / 60_000)}`).join(",")}`;
      const existing = fullPoolFlights.get(key);
      if (existing !== undefined) {
        if (!claim) followed = existing;
        return undefined;
      }
      if (claim) {
        if (autoResetSignal.aborted) return undefined;
        settleFullPoolFlight(false);
        fullPoolFlight = newFullPoolFlight(key);
        fullPoolFlights.set(key, fullPoolFlight);
      }
      return candidate;
    };
    const canProbe = await untilStopped(autoResetSignal, async () =>
      await fullCandidate() !== undefined && await enabled()).catch(() => false);
    if (!canProbe && followed !== undefined && !autoResetSignal.aborted) {
      // Another request of this replica is running auto-reset recovery right now: wait for it, then re-select.
      await waitForFlight(followed, autoResetSignal);
      if (!autoResetSignal.aborted) {
        picked = await pickIdentity(app, deps, await exhaustedNames(), model, false, pinned, rr);
        if ("reject" in picked && !followed.restored) followedFailedFlight = true;
      }
    }
    if (canProbe) {
      releaseCodexProbe = await codexProbeGate.acquire(CODEX_PROBE_WAIT_MS, autoResetSignal);
      if (releaseCodexProbe) {
        const probe = await untilStopped(autoResetSignal, () => fullCandidate(true)).catch(() => undefined);
        if (probe !== undefined && !autoResetSignal.aborted) {
          cachedQuotaProbe = true;
          picked = { identity: probe };
        } else {
          clearFullPoolProbe();
          releaseCodexProbe();
          releaseCodexProbe = undefined;
          picked = await pickIdentity(app, deps, await exhaustedNames(), model, false, pinned, rr);
        }
      }
    }
  }
  if (app.provider !== "gemini" && !followedFailedFlight && "reject" in picked && (picked.reject === "no-headroom" || picked.reject === "reserve")) {
    const held = app.target.kind === "pool" ? await exhaustedNames() : undefined;
    const candidates = app.target.kind === "pin"
      ? [app.target.identity]
      : (await eligibleMembers(app, deps)).filter((name) => !held?.has(name));
    if (candidates.length > 0) {
      const liveDeps = await freshDepsFor(candidates, { auto: reserve >= 100 });
      picked = await pickCapable(app, liveDeps, held, model, false, pinned, rr);
      if ("reject" in picked && (picked.reject === "no-headroom" || picked.reject === "reserve") && reserve >= 100) {
        // Default reserve (100%): never refuse from usage readings alone; ask the provider directly.
        fellThroughToAllowFull = true;
        picked = await pickCapable(app, liveDeps, held, model, true, pinned, rr);
      }
    }
  }
  if (app.target.kind === "pool" && "identity" in picked && reserve < 100) {
    // Recheck immediately before a send for explicit reserve < 100, only on a fresh live reading (never a cached/stale one).
    const liveDeps = app.provider === "gemini" ? deps : await freshDepsFor([picked.identity]);
    const recheckNowMs = deps.now().getTime();
    const current = usageForModel(await liveDeps.usageFor(app.provider, picked.identity).catch(() => undefined), model);
    const currentUtil = reserveUtilisationOf(current, recheckNowMs);
    if (currentUtil !== undefined && currentUtil >= reserve && !creditsCoverFullWindow(app, current, recheckNowMs, picked.identity)) picked = { reject: "no-headroom" };
  }
  if (app.provider === "gemini" && "reject" in picked && (picked.reject === "no-headroom" || picked.reject === "reserve")) {
    // The reserve is reached on every member by a reading taken now. The refusal is the native Google quota answer with the reset
    // of the requested model's windows. With no known reset there is no refusal: the request goes to Google.
    const members = await eligibleMembers(app, deps);
    const readings = await Promise.all(members.map(async (name) => usageForModel(await deps.usageFor(app.provider, name).catch(() => undefined), model)));
    const nowMs = deps.now().getTime();
    const resetAt = earliestReserveReset(readings, app.reservePercent ?? DEFAULT_RESERVE_PERCENT, nowMs, (usage) => creditsCoverFullWindow(app, usage, nowMs));
    if (resetAt !== undefined) {
      noteAgyReset(geminiReserveResetAt(resetAt));
      deps.metrics.rejection(app.name, "reserve");
      record(identityForRow, "rejected", 429, undefined, false, undefined, model, "reserve");
      log(JSON.stringify({ event: "gemini_reserve_refusal", app: app.name, ...(model !== undefined ? { model } : {}), members: members.length, reset: new Date(resetAt).toISOString() }));
      return geminiReserveRefusal(model, resetAt, nowMs);
    }
    log(JSON.stringify({ event: "gemini_usage_degraded", app: app.name, ...(model !== undefined ? { model } : {}), reason: "no_known_reset" }));
    const first = members.find((name) => name === pinned) ?? members[0];
    if (first !== undefined) picked = { identity: first };
  }
  if ("reject" in picked && picked.reject === "no-headroom" && app.provider === "codex" && app.target.kind === "pool" && holdScope !== undefined) {
    const members = await eligibleMembers(app, deps).catch(() => [] as string[]);
    const nowMs = deps.now().getTime();
    const unsupportedHeld = members.filter((name) => {
      const key = scopedKey(name);
      return key !== undefined && (sharedHoldDeadlines.get(key) ?? 0) > nowMs && holds.get(key)?.kind === "unsupported_model";
    });
    if (members.length > 0 && unsupportedHeld.length === members.length) {
      // Every eligible member is held for `unsupported_model`: probe one member (oldest hold first)
      // that has no active account-wide or request-quota hold and passes any explicit reserve < 100,
      // so plan upgrades or transient rejections recover immediately without bypassing holds or reserve.
      // Other held members remain excluded during failover so this request sends at most one probe.
      const candidates = unsupportedHeld
        .filter((name) => {
          const activeKeys = holdKeysFor(name).filter((k) => (holdDeadlineFor(k) ?? 0) > nowMs);
          return activeKeys.every((k) => (requestQuotaExhausted.get(k) ?? 0) <= nowMs && holds.get(k)?.kind === "unsupported_model");
        })
        .sort((a, b) => (sharedHoldDeadlines.get(scopedKey(a) ?? "") ?? 0) - (sharedHoldDeadlines.get(scopedKey(b) ?? "") ?? 0));
      if (candidates.length > 0) {
        if (reserve < 100) {
          const liveDeps = await freshDepsFor(candidates, { auto: reserve >= 100 });
          const recheckNowMs = deps.now().getTime();
          for (const candidate of candidates) {
            const current = usageForModel(await liveDeps.usageFor(app.provider, candidate).catch(() => undefined), model);
            const currentUtil = reserveUtilisationOf(current, recheckNowMs);
            if (currentUtil === undefined || currentUtil < reserve || creditsCoverFullWindow(app, current, recheckNowMs, candidate)) {
              picked = { identity: candidate };
              break;
            }
          }
        } else {
          picked = { identity: candidates[0]! };
        }
      }
    }
  }
  const pick = picked;
  if ("reject" in pick) {
    if (pick.reject === "login-dead") return allPoolLoginsDead();
    if (app.provider === "gemini") {
      // No member can serve and the reason is not a limit: a native UNAVAILABLE error, never a limit error (a limit error makes the client snooze).
      record(identityForRow, "rejected", 503, undefined, false, undefined, model, pick.reject);
      return providerError(style, 503, `no ${app.provider} identity is configured for this app`, "no_identities");
    }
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
  const encoding = req.headers.get("content-encoding")?.trim().toLowerCase();
  const injectFlag = process.env.AIS_GATEWAY_STREAM_USAGE_INJECT;
  const injectUsage = (injectFlag === "1" || injectFlag === "true") && route === undefined &&
    (app.provider === "subq" || app.provider === "kimi" || app.provider === "localllm" || app.provider === "basalt") && style === "openai" &&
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
  const upstreamHeadersTimeoutMs = deps.upstreamHeadersTimeoutMs !== undefined
    ? (Number.isFinite(deps.upstreamHeadersTimeoutMs) && deps.upstreamHeadersTimeoutMs >= 0 ? Math.floor(deps.upstreamHeadersTimeoutMs) : DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS)
    : upstreamHeadersTimeoutFromEnv();
  const streamIdleTimeoutMs = deps.streamIdleTimeoutMs !== undefined
    ? (Number.isFinite(deps.streamIdleTimeoutMs) && deps.streamIdleTimeoutMs >= 0 ? Math.floor(deps.streamIdleTimeoutMs) : DEFAULT_STREAM_IDLE_TIMEOUT_MS)
    : streamIdleTimeoutFromEnv();
  const fetchWithHeadersTimeout = (
    target: string,
    init: RequestInit & { duplex?: "half" },
    signal: AbortSignal,
  ): Promise<Response> => {
    // Bun's own 300 s fetch timeout must not abort a slow upstream LLM call (a long first-token wait).
    // The headers timeout, the client abort, the drain and the call budget still cancel it through `signal`.
    (init as { timeout?: boolean }).timeout = false;
    if (upstreamHeadersTimeoutMs <= 0) return deps.fetch(target, init);
    let headersTimedOut = false;
    let headersTimer: ReturnType<typeof setTimeout> | undefined;
    const headersCtrl = new AbortController();
    init.signal = AbortSignal.any([signal, headersCtrl.signal]);
    const clearHeadersTimer = (): void => {
      if (headersTimer !== undefined) {
        clearTimeout(headersTimer);
        headersTimer = undefined;
      }
    };
    const rawFetch = deps.fetch(target, init);
    return new Promise<Response>((resolve, reject) => {
      headersTimer = setTimeout(() => {
        if (ctrl.signal.aborted || signal.aborted) {
          clearHeadersTimer();
          return;
        }
        headersTimedOut = true;
        const timeoutErr = new UpstreamHeadersTimeoutError(upstreamHeadersTimeoutMs);
        headersCtrl.abort(timeoutErr);
        reject(timeoutErr);
      }, upstreamHeadersTimeoutMs);
      headersTimer.unref?.();
      rawFetch.then(
        (res) => {
          clearHeadersTimer();
          if (headersTimedOut) {
            void discard(res);
            return;
          }
          resolve(res);
        },
        (err: unknown) => {
          clearHeadersTimer();
          if (headersTimedOut) {
            reject(new UpstreamHeadersTimeoutError(upstreamHeadersTimeoutMs));
            return;
          }
          reject(err);
        },
      );
    });
  };
  const send = (cred: ProviderCredential, signal = ctrl.signal, attemptSpanId?: string): Promise<Response> => {
    // A client that is already gone gets no upstream call.
    if (req.signal.aborted || signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
    checkShortWaitDrain();
    let headers = upstreamHeaders(adapter, cred, req.headers, upstreamUrl);
    if (trace && attemptSpanId) {
      headers.set("traceparent", formatTraceparent(trace.traceId, attemptSpanId, trace.traceFlags));
    }
    const init: RequestInit & { duplex?: "half" } = { method: req.method, headers, signal, redirect: "manual" };
    if (body.kind === "buffered" && body.bytes.length > 0) init.body = outgoingUsage?.rewritten ?? body.bytes;
    else if (body.kind === "stream") {
      init.body = body.stream;
      init.duplex = "half";
    }
    let target = upstreamUrl;
    let streamFault: (() => RequestRefusal | undefined) | undefined;
    let streamBannedModel: string | undefined;
    if (adapter.prepare && route === undefined) {
      // The provider adapts the client's call (Gemini: the host the client named, and the member's own project in the top-level `project`).
      // A body over the replay cap goes through the provider's streaming form: it is rewritten as it passes and never held.
      const input = { cred, style, method: req.method, rest, search: url.search, headers: req.headers, ...(publicModel ? { publicModel } : {}) };
      const prepared = body.kind === "stream" && adapter.prepareStream
        ? adapter.prepareStream({
            ...input,
            body: body.stream,
            ...(geminiKnown ? { known: geminiKnown } : {}),
            onModel: (m) => {
              model = m;
              const streamBanned = bannedGatewayModel(m);
              if (streamBanned) {
                streamBannedModel = streamBanned;
                throw new Error(`model "${streamBanned}" is banned by gateway policy`);
              }
            },
            onSessionKey: (key) => {
              if (sessionKey === undefined || sessionKeyIsQuoted) {
                sessionKey = key;
                sessionKeyIsCacheKey = false;
                sessionKeyIsQuoted = false;
              }
            },
            onThoughtLevel: (lvl) => {
              thoughtLevel = lvl;
            },
          })
        : adapter.prepare({ ...input, body: body.kind === "buffered" ? body.bytes : undefined });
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
      geminiCall.route = cred.geminiRoute ?? "antigravity";
      geminiCall.ua = geminiUaKind(req.headers.get("user-agent"));
      geminiCall.host = "daily";
      if (cred.geminiRoute === "google-ai-plan" && init.body instanceof Uint8Array) {
        geminiCall.interactionsBody = init.body;
        geminiCall.interactionsToken = cred.accessToken;
      } else {
        geminiCall.interactionsBody = undefined;
        geminiCall.interactionsToken = undefined;
      }
    }
    // A streamed body that stopped on a fault (a duplicate project, a stored resource, a banned model) never reaches Google whole: the client gets the refusal.
    const faulted = (): Response | undefined => {
      const r = streamFault?.();
      if (r) {
        if (r.refuse.slug === "banned_model") deps.metrics.rejection(app.name, "banned_model");
        return refusal(refusalAnswer(r.refuse), r.refuse.slug);
      }
      if (streamBannedModel) {
        deps.metrics.rejection(app.name, "banned_model");
        return refusal(providerError(style, 403, `model "${streamBannedModel}" is banned by gateway policy`, "banned_model"), "banned_model");
      }
      return undefined;
    };
    const first = fetchWithHeadersTimeout(target, init, signal).catch((err: unknown) => {
      if (err instanceof UpstreamHeadersTimeoutError) throw err;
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

  /** One attempt for `identity`, including at most one 401 refresh and retry (when `allow401Retry` is true). */
  const attempt = async (ident: string, signal = ctrl.signal, holdName = ident, allow401Retry = true): Promise<Response> => {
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
      if (signal.aborted) signal.throwIfAborted();
      if (req.signal.aborted) req.signal.throwIfAborted();
      let cred = await deps.creds.get(app.provider, ident);
      if (signal.aborted) signal.throwIfAborted();
      if (req.signal.aborted) req.signal.throwIfAborted();
      let currentAttemptMeta = startAttemptMeta(ident);
      const checkedSend = async (): Promise<Response> => {
        const res = await send(cred, signal, attemptSpanId);
        if (signal.aborted) {
          void discard(res);
          signal.throwIfAborted();
        }
        return res;
      };
      let res = await checkedSend();
      if (res.status === 401 && adapter.refreshable && (!side || refreshOn401)) {
        try {
          cred = await deps.creds.refreshAfter401(app.provider, ident, cred.accessToken);
        } catch (err) {
          if (side) {
            recordAttempt(res.status, res.status >= 400);
            return res;
          }
          if (err instanceof RefreshCooldownError || err instanceof NotRefreshableError) {
            if ((app.target.kind === "pool" && replayable && !side) || codeAssist) {
              // A pool member whose refresh cannot run is held back and the next member tries the request. A Code Assist call never
              // gets the 401 itself: agy does not retry a 401, it ends the turn with an error (R8c), so the client gets the gateway's 502.
              await discard(res);
              throw err;
            }
            recordAttempt(res.status, res.status >= 400);
            return res; // pass the upstream 401 through
          }
          if (!replayable || side) {
            recordAttempt(res.status, res.status >= 400);
            return res; // The body cannot be replayed anyway (or side route): the client sees the 401.
          }
          await discard(res);
          throw err;
        }
        // The credential is refreshed for the next request; a streamed body or exhausted timeout-retry budget cannot send again.
        if (!replayable || !allow401Retry) {
          recordAttempt(res.status, res.status >= 400);
          return res;
        }
        recordRetryAttempt(currentAttemptMeta, 401, await canon(ident));
        await discard(res);
        if (signal.aborted) signal.throwIfAborted();
        if (req.signal.aborted) req.signal.throwIfAborted();
        currentAttemptMeta = startAttemptMeta(ident);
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
      const reason = err instanceof UpstreamHeadersTimeoutError || ctrl.signal.reason instanceof UpstreamHeadersTimeoutError
        ? "upstream_headers_timeout"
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
  const agyQuotaMembers = new Map<string, number | undefined>();
  /** Members whose 429 said that the plan allowance of the Ultra route is used up (this request). */
  const allowanceMembers = new Set<string>();
  /**
   * The answer when every member of the app refused with a used-up plan allowance: a usage limit with the reset time when the Ultra
   * reader names one for every member, else the same limit with "reset time is unavailable". Never Google's raw text, never a guess.
   * `undefined` when not every eligible member said so (Google's own first refusal then stands).
   */
  const allowanceAnswer = async (): Promise<Response | undefined> => {
    if (allowanceMembers.size === 0) return undefined;
    const members = await eligibleMembers(app, deps).catch(() => [] as string[]);
    if (members.length === 0 || !members.every((name) => allowanceMembers.has(name))) return undefined;
    const signal = deps.drainSignal ? AbortSignal.any([ctrl.signal, deps.drainSignal]) : ctrl.signal;
    const resetAt = await ultraAllowanceReset({ app: app.name, members, state: geminiState, source: usageBase, now: () => deps.now().getTime(), readMs: ULTRA_USAGE_REQUEST_MS, signal }).catch(() => undefined);
    log(JSON.stringify({ event: "gemini_allowance_refusal", app: app.name, ...(model !== undefined ? { model } : {}), members: members.length, ...(resetAt !== undefined ? { reset: new Date(resetAt).toISOString() } : { reset_known: false }) }));
    deps.metrics.rejection(app.name, "allowance");
    return geminiAllowanceRefusal(model, resetAt, deps.now().getTime());
  };
  const geminiQuota = async (res: Response, name: string, signal?: AbortSignal): Promise<{ quota: boolean; res: Response }> => {
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole) return { quota: false, res: p.res };
    const now = deps.now().getTime();
    const limit = classifyGeminiError(429, p.bytes, now);
    if (agyKey && limit.kind === "quota") agyQuotaMembers.set(name, providerAgyReset(p.bytes, now));
    // A refusal that the pool answers with the next member is not a request row, so its own line says what Google said: the member, the model,
    // Google's error code and Google's reset time when it gave one. This line is written for a REAL Google refusal only.
    const google = geminiRefusalLog(p.bytes, geminiCall.project, geminiCall.method);
    const googleReset = limit.kind === "quota" && limit.resetAtSec !== undefined ? new Date(limit.resetAtSec * 1000).toISOString() : undefined;
    // `allowance` marks Google's used-up plan allowance of the Ultra route. `shape` is the error `status` and detail types of the body (no text).
    const allowance = geminiCall.route === "google-ai-plan" && geminiAllowanceExhausted(p.bytes);
    if (allowance) {
      allowanceMembers.add(name);
      if (limit.kind === "quota" && limit.resetAtSec !== undefined && limit.resetAtSec * 1000 > now) {
        geminiState.noteAllowanceReset(app.name, name, limit.resetAtSec * 1000);
      }
    }
    const shape = geminiErrorShape(p.bytes);
    log(JSON.stringify({ event: "gemini_refusal", app: app.name, member: name, ...geminiLogFields(), http: 429, kind: limit.kind, ...(allowance ? { allowance: true } : {}), ...(googleReset ? { reset: googleReset } : {}), ...(google ? { google } : {}), shape: { ...(shape.status ? { status: shape.status } : {}), detailTypes: shape.detailTypes } }));
    // The label comes from the client, so only a model of the app's live pool list is a label; any other is "other".
    const listed = model === undefined ? undefined : await geminiState.liveModels(app.name, deps.now().getTime(), () => listAppModels(app, deps, AbortSignal.timeout(LIVE_MODELS_READ_MS)).then((l) => new Set(l.map((e) => e.id)))).catch(() => undefined);
    deps.metrics.geminiRefusal?.(app.name, model !== undefined && listed?.has(model) ? model : "other", limit.kind === "quota" ? "quota" : "rate");
    // Google's answer stays as it is (status, headers, body bytes): the first refusal of the request is what the client gets when every member
    // refuses. The markers below are for the failover of this request only and are removed before the answer leaves.
    if (geminiFirstRefusal === undefined) {
      const kept = new Headers(p.res.headers);
      kept.delete("content-encoding");
      kept.delete("content-length");
      const limitResetAtSec = limit.kind === "quota" ? limit.resetAtSec : undefined;
      geminiFirstRefusal = { status: p.res.status, statusText: p.res.statusText, headers: kept, bytes: p.bytes, kind: limit.kind === "quota" ? "provider_quota" : "provider_rate_limit", ...(limitResetAtSec !== undefined ? { resetAtSec: limitResetAtSec } : {}) };
    }
    const headers = new Headers(p.res.headers);
    if (limit.kind === "quota") {
      headers.set(SUBSCRIPTION_EXHAUSTED_HEADER, "1");
      headers.set(GEMINI_LIMIT_HEADER, "quota");
      if (geminiQuotaModel(p.bytes) !== undefined) headers.set(GEMINI_SCOPE_HEADER, "model");
      if (limit.resetAtSec !== undefined) headers.set(SUBSCRIPTION_RESET_HEADER, String(limit.resetAtSec));
    } else {
      headers.set(GEMINI_LIMIT_HEADER, "rate");
    }
    return { quota: true, res: new Response(p.res.body, { status: p.res.status, statusText: p.res.statusText, headers }) };
  };
  /** The first real Google 429 of this request (Gemini): the answer when every pool member refuses. */
  let geminiFirstRefusal: { status: number; statusText: string; headers: Headers; bytes: Uint8Array; kind: string; resetAtSec?: number } | undefined;
  /** Members this request blocked (a suspension): the marker is written once for each. */
  const blockedHere = new Set<string>();
  /**
   * Records a failed or retried upstream attempt in the ledger with its own attempt metadata and idempotency key.
   * No metric bump: the request itself keeps its one final row (`record`) and its one request metric count.
   */
  const recordRetryAttempt = (
    meta: UpstreamAttemptMeta | undefined,
    httpStatus: number,
    member: string,
    observed?: { counts: UsageCounts; streamed: boolean },
    latencyMsOverride?: number,
  ): void => {
    if (recorded || !meta || recordedAttemptKeys.has(meta.attemptKey)) return;
    const c = observed?.counts ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const hasTokens = hasUsageTokens(c);
    if (metaCall && !hasTokens) return;
    recordedAttemptKeys.add(meta.attemptKey);
    const inference = !metaCall;
    const cost = observed && hasTokens ? estimateCostWarn(app.provider, { ...observed.counts, model: observed.counts.model ?? model }, log) : undefined;
    try {
      deps.ledger.push({
        ts: deps.now().toISOString(),
        app: app.name,
        provider: app.provider,
        identity: member,
        ...(servedModel(c.model, model) ? { model: servedModel(c.model, model) } : {}),
        inputTokens: c.inputTokens,
        outputTokens: c.outputTokens,
        ...(observed?.counts.reasoningTokens !== undefined ? { reasoningTokens: observed.counts.reasoningTokens } : {}),
        cacheReadTokens: c.cacheReadTokens,
        cacheWriteTokens: c.cacheWriteTokens,
        ...(c.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: c.cacheWrite1hTokens } : {}),
        ...(cost !== undefined ? { estCostUsd: cost } : {}),
        status: "upstream_error",
        httpStatus,
        latencyMs: latencyMsOverride ?? Math.max(0, Math.round(performance.now() - meta.startedAt)),
        streamed: observed?.streamed ?? false,
        ...(inference && sessionKey ? { sessionKey } : {}),
        ...(client ? { client } : {}),
        ...(project ?? validProjectLabel(app.defaultProject) ? { project: project ?? validProjectLabel(app.defaultProject) } : {}),
        routeKind,
        ...(model ? { requestedModel: model } : {}),
        attempt: meta.attempt,
        attemptKey: meta.attemptKey,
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
    if (!p.whole) return { quota: false, res: p.res };
    if (isGeminiSuspension(res.status, p.bytes)) {
      blockedHere.add(name);
      await deps.creds.markBlocked?.(app.provider, name, res.status).catch(() => undefined);
      return { quota: true, res: p.res, suspended: true };
    }
    if (isGeminiPlanIneligible(res.status, p.bytes)) {
      return { quota: true, res: p.res, suspended: true };
    }
    return { quota: false, res: p.res };
  };

  /** 429 is quota or rate limit. 402 is a payment-required signal some providers use for exhausted credit. A 403 counts only when its (bounded) JSON body names a quota error type or code. */
  const isQuota = async (res: Response, name: string, signal?: AbortSignal): Promise<{ quota: boolean; burst?: true; res: Response; relay?: true; suspended?: true }> => {
    if (side) return { quota: false, res }; // a side route's 402/403/429 is its own, not a sign this login is out of quota
    if (res.headers.get(SUBSCRIPTION_EXHAUSTED_HEADER) === "1" || res.headers.has(GEMINI_LIMIT_HEADER)) return { quota: true, res };
    if (app.provider === "gemini" && (res.status === 402 || res.status === 403 || res.status === 412)) return geminiSuspension(res, name, signal);
    if (app.provider === "gemini" && res.status === 429) return geminiQuota(res, name, signal);
    if (app.provider === "grokbuild" && (res.status === 402 || res.status === 429)) return { quota: true, res };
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
      if (!quota && !(recoverable && firstQuota)) {
        // Non-quota HTTP 429 (for example Codex `route_rate_limit_exceeded` or an ordinary per-minute throttle):
        // mark as a burst 429 so `holdQuota` records a brief shared burst hold, the failover loop tries another
        // eligible member immediately, and `waitForShortHold` waits when every eligible member is burst-held.
        // Never set `SUBSCRIPTION_EXHAUSTED_HEADER`, push `limitResets`, or start auto-reset recovery.
        if (res.status === 429) return { quota: true, burst: true, res: p.res };
        return { quota: false, res: p.res };
      }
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


  let transient404Retried = false;
  /**
   * Transient Google 404 NOT_FOUND on a confirmed live Gemini model: runs once per request and never holds or blocks a
   * member. A pool asks each other eligible member once, in pick order, until one answers something else; the last 404
   * returns unchanged when none does. A single identity retries the same member once after a short abortable sleep.
   */
  const retryGeminiTransient404 = async (
    res: Response,
    memberName: string,
    memberIdentity: string,
    extraExcluded?: ReadonlySet<string>,
    signal?: AbortSignal,
    onTarget?: (targetName: string) => void,
  ): Promise<{ res: Response; memberName: string; memberIdentity: string; retried: boolean; tried?: string[] }> => {
    if (
      transient404Retried ||
      app.provider !== "gemini" ||
      side ||
      !replayable ||
      !isModelCall(req.method, rest) ||
      res.status !== 404 ||
      model === undefined ||
      refusals.has(res) ||
      res.headers.has(GATEWAY_ERROR_HEADER)
    ) {
      return { res, memberName, memberIdentity, retried: false };
    }
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole || !isGeminiNotFoundError(p.bytes)) {
      return { res: p.res, memberName, memberIdentity, retried: false };
    }
    const listSignal = signal
      ? AbortSignal.any([ctrl.signal, signal, AbortSignal.timeout(LIVE_MODELS_READ_MS)])
      : AbortSignal.any([ctrl.signal, AbortSignal.timeout(LIVE_MODELS_READ_MS)]);
    const listed = await geminiState
      .liveModels(app.name, deps.now().getTime(), () => listAppModels(app, deps, listSignal).then((l) => new Set(l.map((e) => e.id))))
      .catch(() => undefined);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!listed?.has(model)) {
      return { res: p.res, memberName, memberIdentity, retried: false };
    }
    transient404Retried = true;
    const hopLog = (from: string, to: string, delayMs: number): void => {
      try {
        log(JSON.stringify({
          event: "gemini_transient_404_retry",
          app: app.name,
          from,
          to,
          ...geminiLogFields(),
          http: 404,
          ...(delayMs > 0 ? { delayMs } : {}),
        }));
      } catch {
        // Observation must never affect the response.
      }
    };
    /** Pool: every other eligible member gets the request once, in pick order, until one answers something other than this 404. */
    if (app.target.kind === "pool") {
      const triedHere: string[] = [];
      let curRes = p.res;
      let curName = memberName;
      let curIdentity = memberIdentity;
      let hops = 0;
      for (;;) {
        const excluded = new Set([...(await exhaustedNames()), ...(extraExcluded ?? []), ...triedHere, memberName, curName]);
        const alt = await pickIdentity(app, deps, excluded, model);
        if (!("identity" in alt)) break;
        const targetName = alt.identity;
        const targetIdentity = await canon(targetName);
        onTarget?.(targetName);
        hopLog(curIdentity, targetIdentity, 0);
        const prevProject = geminiCall.project;
        const prevAttempt = lastAttemptMeta;
        triedHere.push(targetName);
        let next: Response;
        try {
          next = await attempt(targetIdentity, signal ?? ctrl.signal, targetName);
        } catch (err) {
          geminiCall.project = prevProject;
          if (ctrl.signal.aborted || req.signal.aborted || signal?.aborted || err === shortWaitDrained) {
            recordRetryAttempt(prevAttempt, 404, curIdentity);
            if (activeAttempt === prevAttempt) activeAttempt = undefined;
            void discard(curRes);
            throw err;
          }
          if (isCredentialFailure(err)) {
            if (lastAttemptMeta && lastAttemptMeta !== prevAttempt && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
              recordRetryAttempt(lastAttemptMeta, 401, targetIdentity);
            }
            await holdCredentialFailure(targetName, err);
            activeAttempt = prevAttempt;
            lastAttemptMeta = prevAttempt;
            continue;
          }
          recordRetryAttempt(prevAttempt, 404, curIdentity);
          void discard(curRes);
          throw err;
        }
        recordRetryAttempt(prevAttempt, 404, curIdentity);
        await discard(curRes);
        hops++;
        curRes = next;
        curName = targetName;
        curIdentity = targetIdentity;
        if (next.status !== 404 || refusals.has(next) || next.headers.has(GATEWAY_ERROR_HEADER)) break;
        const np = await peek(next, ERROR_PEEK_BYTES, signal);
        if (ctrl.signal.aborted) {
          void discard(np.res);
          ctrl.signal.throwIfAborted();
        }
        curRes = np.res;
        if (!np.whole || !isGeminiNotFoundError(np.bytes)) break;
      }
      if (curRes.status === 404 && hops > 0) {
        try {
          log(JSON.stringify({
            event: "gemini_404_all_members",
            app: app.name,
            ...geminiLogFields(),
            tried: [memberName, ...triedHere],
          }));
        } catch {
          // Observation must never affect the response.
        }
      }
      if (hops > 0 || triedHere.length > 0) {
        return { res: curRes, memberName: curName, memberIdentity: curIdentity, retried: true, tried: [memberName, ...triedHere] };
      }
    }
    // Single identity (pin, or a pool with no other eligible member): same member again after a short abortable sleep.
    const targetName = memberName;
    const targetIdentity = memberIdentity;
    const delayMs = GEMINI_TRANSIENT_404_SLEEP_MS;
    onTarget?.(targetName);
    hopLog(memberIdentity, targetIdentity, delayMs);
    const prevProject = geminiCall.project;
    const prevAttempt = lastAttemptMeta;
    try {
      await waitForModelCapacity(delayMs);
      const retryRes = await attempt(targetIdentity, signal ?? ctrl.signal, targetName);
      recordRetryAttempt(prevAttempt, 404, memberIdentity);
      await discard(p.res);
      return { res: retryRes, memberName: targetName, memberIdentity: targetIdentity, retried: true, tried: [memberName] };
    } catch (err) {
      geminiCall.project = prevProject;
      if (ctrl.signal.aborted || req.signal.aborted || signal?.aborted || err === shortWaitDrained) {
        if (lastAttemptMeta !== prevAttempt) {
          recordRetryAttempt(prevAttempt, 404, memberIdentity);
        }
        void discard(p.res);
        throw err;
      }
      if (isCredentialFailure(err)) {
        await holdCredentialFailure(targetName, err);
        activeAttempt = prevAttempt;
        lastAttemptMeta = prevAttempt;
        return { res: p.res, memberName, memberIdentity, retried: true, tried: [memberName] };
      }
      recordRetryAttempt(prevAttempt, 404, memberIdentity);
      void discard(p.res);
      throw err;
    }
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
    if (delayMs > MODEL_CAPACITY_WAIT_MAX_MS && app.target.kind === "pool") holdModelCapacity(name, until);
    return { capacity: true, res: p.res, delayMs, until };
  };

  /**
   * Detects Codex/OpenAI unsupported-model HTTP 400 responses on pool requests and places a model-scoped hold
   * so other models keep using the member while this model fails over to another eligible pool member.
   * Provider parity: Gemini already handles model-not-found via `retryGeminiTransient404` / `isGeminiModelNotFound`.
   * Other pool providers (Claude, Kimi, Grok, Z.ai, OpenCode, Bedrock, Grok Build) expose a uniform model catalogue
   * across pool members rather than tier-divergent ChatGPT OAuth accounts, so per-member unsupported-model holds do not apply.
   */
  const checkUnsupportedModel = async (res: Response, name: string, signal?: AbortSignal): Promise<{ unsupported: boolean; res: Response }> => {
    if (app.provider !== "codex" || app.target.kind !== "pool" || model === undefined || side || !isModelCall(req.method, rest) || res.status !== 400) {
      return { unsupported: false, res };
    }
    const p = await peek(res, ERROR_PEEK_BYTES, signal);
    if (ctrl.signal.aborted) {
      void discard(p.res);
      ctrl.signal.throwIfAborted();
    }
    if (!p.whole || !isUnsupportedModelBody(p.bytes, model)) return { unsupported: false, res: p.res };
    holdUnsupportedModel(name, unsupportedModelMessage(p.bytes));
    return { unsupported: true, res: p.res };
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
        const wrapped = new Response(p.res.body, { status: 200, headers });
        if (p.bytes && p.bytes.length > 0) {
          const tap = new UsageTap(adapter.usageStyle(style, rest), res.headers.get("content-type") ?? "text/event-stream");
          tap.write(p.bytes);
          const counts = tap.result();
          if (counts && hasUsageTokens(counts)) {
            attemptUsageByRes.set(wrapped, { counts, streamed: true });
          }
        }
        return { retry: { reason: "server_error", quota: true, http: 200, errorType: p.first.errorType, ...(id ? { requestId: id } : {}) }, res: wrapped };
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
  const recover = async (own: AbortSignal, { deadlineAt, provider429At }: QuotaReceipt): Promise<{ res?: Response; identity: string; name: string; attempt?: UpstreamAttemptMeta } | undefined> => {
    if (!autoReset) return undefined;
    let unused: Response | undefined;
    let unusedAttempt: UpstreamAttemptMeta | undefined;
    let unusedIdentity: string | undefined;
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
          const replayAttempt = startAttemptMeta(restored);
          const res = await send(credential, replay);
          if (replay.aborted) {
            recordRetryAttempt(replayAttempt, res.status, restored);
            void discard(res);
            return kept;
          }
          unused = res;
          unusedAttempt = replayAttempt;
          unusedIdentity = restored;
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
          const acceptedAttempt = unusedAttempt;
          unused = undefined;
          unusedAttempt = undefined;
          unusedIdentity = undefined;
          return { res: accepted, identity: restored, name, attempt: acceptedAttempt };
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
      if (unused) {
        if (unusedAttempt && unusedIdentity) recordRetryAttempt(unusedAttempt, unused.status, unusedIdentity);
        void discard(unused);
      }
    }
  };

  identity = await canon(pick.identity);
  startInflight(identity);
  /** The pool member (as named in the pool) whose answer the client gets. */
  let servedBy = pick.identity;
  const handleLocalGpuPreempted = async (provider: LocalGpuProvider, preemptedAttempt?: UpstreamAttemptMeta): Promise<Response> => {
    const statusMessage = await localGpuWait.getStatus(provider, ctrl.signal).catch(() =>
      provider === "basalt"
        ? "Waiting for Basalt on hq RTX 5080: reloading model weights; resumes automatically in ~20s."
        : "Waiting for Local LLM on hq0/hq1: reloading model weights; resumes automatically in ~20s.",
    );
    if (
      body.kind === "buffered" &&
      wantsStream(body.bytes) &&
      !req.signal.aborted &&
      !ctrl.signal.aborted &&
      !deps.drainSignal?.aborted &&
      localGpuWait.gate.tryEnter(body.bytes.length)
    ) {
      recordRetryAttempt(preemptedAttempt, 503, identity);
      const bytesLen = body.bytes.length;
      const ownedReleaseBody = releaseBody;
      releaseBody = undefined;
      req.signal.removeEventListener("abort", onAbort);
      const usageStyle = adapter.usageStyle(style, rest);
      const tap = new UsageTap(usageStyle, "text/event-stream");
      inflightStreamOwned = true;
      return startLocalGpuWaitHold({
        provider,
        model,
        bytesLen,
        gate: localGpuWait.gate,
        limits: localGpuWait.limits,
        releaseBody: ownedReleaseBody,
        initialStatus: statusMessage,
        getStatus: (signal) => localGpuWait.getStatus(provider, signal),
        replay: (signal) => attempt(identity, signal, pick.identity),
        clientSignal: req.signal,
        drainSignal: deps.drainSignal,
        now: deps.localGpuWait?.now ?? (() => deps.now().getTime()),
        onReplayAccepted: () => {
          outgoingUsage = undefined;
          body = { kind: "none" };
        },
        onChunk: (chunk) => {
          if (ttfbMs === undefined && chunk.length > 0) ttfbMs = Math.round(performance.now() - started);
          tap.write(chunk);
        },
        onFinish: ({ status, httpStatus, reason }) => {
          const counts = status === "ok" ? tap.result() : undefined;
          const tapStatus = status === "ok" ? tap.status() : undefined;
          record(identity, status, httpStatus, counts, true, tapStatus, model, reason);
        },
      });
    }
    req.signal.removeEventListener("abort", onAbort);
    record(identity, "upstream_error", 503, undefined, false, undefined, model, "gpu_preempted");
    return gpuPreempted503(statusMessage);
  };
  let up: Response;
  try {
    // Every Code Assist call of Gemini gets the failover, model method or not.
    const poolReplay = app.target.kind === "pool" && replayable && !side && (isModelCall(req.method, rest) || codeAssist !== undefined);
    const requestPersistsState = (b: typeof body, defaultStores: boolean): boolean => {
      if (b.kind !== "buffered" || b.bytes.length === 0) return defaultStores;
      try {
        const parsed = JSON.parse(new TextDecoder().decode(b.bytes)) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return defaultStores;
        const store = (parsed as { store?: unknown }).store;
        if (store === false) return false;
        if (store === true) return true;
        return defaultStores;
      } catch {
        return defaultStores;
      }
    };
    // Headers-timeout replay is limited to stateless model/inference calls; never replay state-mutating non-model calls
    // (e.g. writeTrajectoryAcls), ConnectRPC BidiAppend, or requests that persist server-side state (`store: true`,
    // or Gemini Interactions where `store` defaults to `true` unless explicitly set to `false`).
    const timeoutReplayable = poolReplay
      && (isModelCall(req.method, rest) || codeAssist?.model === true)
      && !isBidiAppendPath(rest)
      && !requestPersistsState(body, Boolean(interactionsCall));
    let first: Response | undefined;
    let credErr: unknown;
    let pendingCredAttempt: { meta: UpstreamAttemptMeta; identity: string } | undefined;
    let headersTimeoutErr: UpstreamHeadersTimeoutError | undefined;
    let headersTimeoutFailovers = 0;
    let lastHeadersTimeoutFrom: string | undefined;
    let pendingTimeoutAttempt: { meta: UpstreamAttemptMeta; identity: string; latencyMs: number } | undefined;
    const capturePendingTimeout = (meta: UpstreamAttemptMeta | undefined, ident: string): void => {
      if (!meta) return;
      if (pendingTimeoutAttempt) {
        recordRetryAttempt(pendingTimeoutAttempt.meta, 504, pendingTimeoutAttempt.identity, undefined, pendingTimeoutAttempt.latencyMs);
      }
      pendingTimeoutAttempt = {
        meta,
        identity: ident,
        latencyMs: Math.max(0, Math.round(performance.now() - meta.startedAt)),
      };
    };
    const flushPendingTimeout = (): void => {
      if (!pendingTimeoutAttempt) return;
      recordRetryAttempt(pendingTimeoutAttempt.meta, 504, pendingTimeoutAttempt.identity, undefined, pendingTimeoutAttempt.latencyMs);
      pendingTimeoutAttempt = undefined;
    };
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
      if (err instanceof UpstreamHeadersTimeoutError && timeoutReplayable && !ctrl.signal.aborted && !req.signal.aborted) {
        headersTimeoutErr = err;
        lastHeadersTimeoutFrom = identity;
        capturePendingTimeout(lastAttemptMeta, identity);
      } else if (!poolReplay || ctrl.signal.aborted || req.signal.aborted || !isCredentialFailure(err)) {
        throw err;
      } else {
        if (lastAttemptMeta && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
          pendingCredAttempt = { meta: lastAttemptMeta, identity };
        }
        credErr = err;
        await holdCredentialFailure(pick.identity, err);
      }
    }
    let cur: Response | undefined = first;
    let curAttempt: UpstreamAttemptMeta | undefined = first ? lastAttemptMeta : undefined;
    if (!poolReplay && cur) {
      if (app.target.kind === "pool") {
        // A body that cannot be replayed (streamed, over the replay cap) gets no failover, but its quota answer still holds
        // the member back, so the next request does not land on the same full member.
        const q = await isQuota(cur, servedBy);
        cur = q.res;
        if (q.quota) {
          holdQuota(servedBy, cur);
        } else {
          const u = await checkUnsupportedModel(cur, servedBy);
          cur = u.res;
        }
      }
      if (cur.status === 404) {
        const r404 = await retryGeminiTransient404(cur, servedBy, identity);
        cur = r404.res;
        curAttempt = lastAttemptMeta;
        servedBy = r404.memberName;
        identity = r404.memberIdentity;
      }
      if (app.provider === "gemini" && !side && isModelCall(req.method, rest) && cur.status === 503) {
        const cap = await checkGeminiCapacity(cur, servedBy);
        cur = cap.res;
        if (cap.capacity) {
          if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS) {
            if (!capacityWaited && replayable) {
              capacityWaited = true;
              recordRetryAttempt(curAttempt, cur.status, identity);
              await discard(cur);
              await waitForModelCapacity(cap.delayMs);
              cur = await attempt(servedBy, ctrl.signal, servedBy);
              curAttempt = lastAttemptMeta;
              const cap2 = await checkGeminiCapacity(cur, servedBy);
              cur = cap2.res;
              if (cap2.capacity && cap2.delayMs > MODEL_CAPACITY_WAIT_MAX_MS) {
                return googleCapacityAnswer(cur);
              }
            }
          } else {
            return googleCapacityAnswer(cur);
          }
        }
      }
    }
    if (poolReplay) {
      let quota = false;
      /** True when the answer in `cur` is a non-quota burst 429 (briefly held, never triggers credential-error override or synthetic usage limit). */
      let burst = false;
      /** Set while the answer in `cur` is a Gemini suspension: the next member gets the request, and the answer stands when none is left (never the pool's limit answer). */
      let suspended = false;
      /** Set while the answer in `cur` is an overload or server error: the next member gets the request. It is not quota, so no member is held back for it. */
      let retry: RetryInfo | undefined;
      /** Set while the answer in `cur` is a long Gemini model capacity backoff (> 30 s): try another eligible member, or return 429 when none is left. */
      let capacityFailover = false;
      let capacityLongUntil: number | undefined;
      /** Set while the answer in `cur` is a Codex unsupported-model 400: try another eligible member, or return 400 when none is left. */
      let unsupportedModel = false;
      /** Members that answered an overload or server error: not asked again for this request, whatever a short-hold wait clears. */
      const overloaded = new Set<string>();
      const tried = new Set<string>();
      if (headersTimeoutErr) {
        overloaded.add(servedBy);
        tried.add(servedBy);
      }
      if (cur) {
        if (cur.status === 404) {
          const prevServedBy = servedBy;
          let attemptedTarget = prevServedBy;
          const attemptedTargets: string[] = [];
          try {
            const r404 = await retryGeminiTransient404(cur, servedBy, identity, undefined, undefined, (target) => {
              attemptedTarget = target;
              attemptedTargets.push(target);
            });
            if (r404.memberName !== prevServedBy) tried.add(prevServedBy);
            for (const t of r404.tried ?? []) tried.add(t);
            cur = r404.res;
            curAttempt = lastAttemptMeta;
            servedBy = r404.memberName;
            identity = r404.memberIdentity;
          } catch (err) {
            if (err instanceof UpstreamHeadersTimeoutError && timeoutReplayable && !ctrl.signal.aborted && !req.signal.aborted) {
              headersTimeoutErr = err;
              const targetIdentity = await canon(attemptedTarget).catch(() => attemptedTarget);
              lastHeadersTimeoutFrom = targetIdentity;
              capturePendingTimeout(lastAttemptMeta, targetIdentity);
              overloaded.add(attemptedTarget);
              tried.add(prevServedBy);
              for (const t of attemptedTargets) tried.add(t);
              tried.add(attemptedTarget);
              cur = undefined;
              curAttempt = undefined;
            } else {
              identity = await canon(attemptedTarget).catch(() => attemptedTarget);
              throw err;
            }
          }
        }
        const cap = cur ? await checkGeminiCapacity(cur, servedBy) : undefined;
        if (cap) cur = cap.res;
        if (cap?.capacity) {
          if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS) {
            if (!capacityWaited && replayable) {
              capacityWaited = true;
              recordRetryAttempt(curAttempt, cur!.status, identity);
              await discard(cur!);
              cur = undefined;
              curAttempt = undefined;
              await waitForModelCapacity(cap.delayMs);
              const excluded = new Set([...(await exhaustedNames()), ...tried, servedBy]);
              const alt = await pickIdentity(app, deps, excluded, model);
              const retryName = "identity" in alt ? alt.identity : servedBy;
              try {
                cur = await attempt(retryName, ctrl.signal, retryName);
                curAttempt = lastAttemptMeta;
                servedBy = retryName;
                identity = await canon(retryName);
              } catch (err) {
                if (err instanceof UpstreamHeadersTimeoutError && timeoutReplayable && !ctrl.signal.aborted && !req.signal.aborted) {
                  headersTimeoutErr = err;
                  const retryIdentity = await canon(retryName).catch(() => retryName);
                  lastHeadersTimeoutFrom = retryIdentity;
                  capturePendingTimeout(lastAttemptMeta, retryIdentity);
                  overloaded.add(retryName);
                  tried.add(retryName);
                } else {
                  identity = await canon(retryName).catch(() => retryName);
                  throw err;
                }
              }
              if (cur) {
                const cap2 = await checkGeminiCapacity(cur, retryName);
                cur = cap2.res;
                if (cap2.capacity && cap2.delayMs > MODEL_CAPACITY_WAIT_MAX_MS) {
                  capacityFailover = true;
                  capacityLongUntil = cap2.until;
                }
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
          burst = q.burst === true;
          suspended = q.suspended === true;
          if (quota && !suspended) holdQuota(servedBy, cur);
          else if (!q.relay) {
            const curStatus = cur.status;
            const o = await classify(cur);
            cur = o.res;
            retry = o.retry;
            if (retry?.quota) {
              quota = true;
              burst = false;
              holdQuota(servedBy, cur!);
              retry = undefined;
            } else if (retry) overloaded.add(servedBy);
            if (!cur) {
              recordRetryAttempt(curAttempt, curStatus, identity);
              curAttempt = undefined;
              credErr = credErr ?? new Error("upstream answer unreadable");
            } else if (!quota && !retry) {
              const u = await checkUnsupportedModel(cur, servedBy);
              cur = u.res;
              unsupportedModel = u.unsupported;
            }
          }
        }
      }
      // Every quota answer before the first byte marks that member exhausted until its reset (or briefly for a burst
      // 429), and a credential failure holds the member back; then the next eligible member gets the replayed body,
      // until one answers or none is left (the last answer then stands, or the credential error if there was none).
      let name = servedBy;
      const whileRecovering = <T>(work: () => Promise<T>): Promise<T> => recoverySignal ? untilStopped(recoverySignal, work) : work();
      try {
        while (quota || suspended || !cur || retry || capacityFailover || unsupportedModel) {
          if (headersTimeoutErr && headersTimeoutFailovers >= MAX_HEADERS_TIMEOUT_FAILOVERS) {
            break;
          }
          tried.add(name);
          const next = await whileRecovering(async () => {
            const excluded = new Set([...(await exhaustedNames()), ...tried, ...overloaded]);
            const candidate = await pickCapable(app, deps, excluded, model, false, undefined, rr);
            if ("identity" in candidate) {
              // When explicit reserve < 100 is configured, validate failover candidates live via freshDepsFor
              // so a stale/cached low reading never bypasses the reserve.
              if (reserve < 100 && !cachedQuotaProbe && app.provider !== "gemini") {
                let liveCandidate: Awaited<ReturnType<typeof pickCapable>> = candidate;
                const liveExcluded = new Set(excluded);
                while ("identity" in liveCandidate) {
                  const candidateName = liveCandidate.identity;
                  const liveDeps = await freshDepsFor([candidateName], { force: true });
                  const recheckNowMs = deps.now().getTime();
                  const current = usageForModel(await liveDeps.usageFor(app.provider, candidateName).catch(() => undefined), model);
                  const currentUtil = reserveUtilisationOf(current, recheckNowMs);
                  if (currentUtil === undefined || currentUtil < reserve || creditsCoverFullWindow(app, current, recheckNowMs, candidateName)) {
                    return liveCandidate;
                  }
                  liveExcluded.add(candidateName);
                  liveCandidate = await pickCapable(app, deps, liveExcluded, model, false, undefined, rr);
                }
                if (liveCandidate.reject !== "no-headroom") return liveCandidate;
                const remaining = (await eligibleMembers(app, deps)).filter((n) => !liveExcluded.has(n));
                if (remaining.length === 0) return liveCandidate;
                const liveDeps = await freshDepsFor(remaining, { auto: false, force: true });
                return pickCapable(app, liveDeps, liveExcluded, model, false, undefined, rr);
              }
              return candidate;
            }
            if (candidate.reject !== "no-headroom" || cachedQuotaProbe || app.provider === "gemini") return candidate;
            // Under default reserve >= 100 after initial selection already fell through to allowFull, do not re-poll remaining members.
            if (fellThroughToAllowFull && reserve >= 100) return pickCapable(app, deps, excluded, model, true, undefined, rr);
            // Never skip an untried pool member based on a cached reading alone: refresh live or allow full when reserve >= 100.
            const remaining = (await eligibleMembers(app, deps)).filter((n) => !excluded.has(n));
            if (remaining.length === 0) return candidate;
            const liveDeps = await freshDepsFor(remaining, { auto: reserve >= 100, force: reserve < 100 });
            const refreshed = await pickCapable(app, liveDeps, excluded, model, false, undefined, rr);
            if ("identity" in refreshed || reserve < 100) return refreshed;
            return pickCapable(app, liveDeps, excluded, model, true, undefined, rr);
          });
          if (!("identity" in next)) {
            // Everyone left is only briefly held: wait for the first to free, then try the pool again from the top.
            // Gemini and Grok Build never wait for a hold: nothing persists across requests, and the provider's own refusal is the answer when no member is left.
            if (app.provider !== "gemini" && app.provider !== "grokbuild" && next.reject !== "login-dead" && quota && !suspended && !unsupportedModel && cur && !cachedQuotaProbe && !recoverySignal) {
              const waited = await waitForShortHold();
              if (waited) {
                tried.clear();
                name = "";
                continue;
              }
            }
            break;
          }
          name = next.identity;
          if (pendingCredAttempt) {
            recordRetryAttempt(pendingCredAttempt.meta, 401, pendingCredAttempt.identity);
            pendingCredAttempt = undefined;
          }
          // If the next identity cannot even be tried, it is skipped; the client keeps the last upstream answer.
          let second: Response;
          let secondAttempt: UpstreamAttemptMeta | undefined;
          const countedHeadersTimeoutFailover = headersTimeoutErr !== undefined;
          if (countedHeadersTimeoutFailover) headersTimeoutFailovers++;
          const allow401Retry = !(headersTimeoutErr !== undefined && headersTimeoutFailovers >= MAX_HEADERS_TIMEOUT_FAILOVERS);
          const attemptBefore = lastAttemptMeta;
          try {
            second = await whileRecovering(() => attempt(next.identity, recoverySignal, next.identity, allow401Retry));
            secondAttempt = lastAttemptMeta;
          } catch (err) {
            if (err === shortWaitDrained) {
              throw err;
            }
            if (req.signal.aborted || ctrl.signal.aborted) {
              if (cur) void discard(cur);
              throw new DOMException("aborted", "AbortError");
            }
            if (recoverySignal?.aborted) {
              throw err;
            }
            if (err instanceof UpstreamHeadersTimeoutError) {
              if (!timeoutReplayable) throw err;
              headersTimeoutErr = err;
              const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
              lastHeadersTimeoutFrom = secondIdentity;
              capturePendingTimeout(lastAttemptMeta, secondIdentity);
              overloaded.add(name);
              tried.add(name);
              activeAttempt = curAttempt;
              continue;
            }
            if (isCredentialFailure(err)) {
              const dispatched = lastAttemptMeta !== undefined && lastAttemptMeta !== attemptBefore;
              if (countedHeadersTimeoutFailover && !dispatched) headersTimeoutFailovers--;
              if (lastAttemptMeta && lastAttemptMeta !== attemptBefore && lastAttemptMeta !== curAttempt && lastAttemptMeta !== pendingTimeoutAttempt?.meta && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
                const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
                recordRetryAttempt(lastAttemptMeta, 401, secondIdentity);
              }
              credErr = err;
              await whileRecovering(() => holdCredentialFailure(name, err));
            } else if (lastAttemptMeta && lastAttemptMeta !== curAttempt && lastAttemptMeta !== pendingTimeoutAttempt?.meta && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
              const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
              recordRetryAttempt(lastAttemptMeta, 502, secondIdentity);
            }
            activeAttempt = curAttempt;
            tried.add(name);
            continue;
          }
          if (second.status === 404 && !(headersTimeoutErr && headersTimeoutFailovers >= MAX_HEADERS_TIMEOUT_FAILOVERS)) {
            const prevName = name;
            let attemptedTarget = prevName;
            const attemptedTargets: string[] = [];
            try {
              const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
              const r404 = await whileRecovering(() => retryGeminiTransient404(
                second,
                name,
                secondIdentity,
                new Set([...tried, ...overloaded]),
                recoverySignal,
                (target) => {
                  attemptedTarget = target;
                  attemptedTargets.push(target);
                },
              ));
              if (r404.memberName !== prevName) tried.add(prevName);
              for (const t of r404.tried ?? []) tried.add(t);
              second = r404.res;
              secondAttempt = lastAttemptMeta;
              name = r404.memberName;
              next.identity = r404.memberName;
            } catch (err) {
              if (err === shortWaitDrained) {
                throw err;
              }
              if (req.signal.aborted || ctrl.signal.aborted) {
                if (cur) void discard(cur);
                throw new DOMException("aborted", "AbortError");
              }
              if (recoverySignal?.aborted) {
                throw err;
              }
              if (err instanceof UpstreamHeadersTimeoutError) {
                if (!timeoutReplayable) throw err;
                headersTimeoutErr = err;
                const targetIdentity = await whileRecovering(() => canon(attemptedTarget)).catch(() => attemptedTarget);
                lastHeadersTimeoutFrom = targetIdentity;
                capturePendingTimeout(lastAttemptMeta, targetIdentity);
                overloaded.add(attemptedTarget);
                tried.add(prevName);
                for (const t of attemptedTargets) tried.add(t);
                tried.add(attemptedTarget);
                activeAttempt = curAttempt;
                continue;
              }
              if (isCredentialFailure(err)) {
                if (lastAttemptMeta && lastAttemptMeta !== curAttempt && lastAttemptMeta !== pendingTimeoutAttempt?.meta && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
                  const targetIdentity = await whileRecovering(() => canon(lastAttemptMeta!.identity)).catch(() => lastAttemptMeta!.identity);
                  recordRetryAttempt(lastAttemptMeta, 401, targetIdentity);
                }
                credErr = err;
                await whileRecovering(() => holdCredentialFailure(attemptedTarget, err));
              } else if (lastAttemptMeta && lastAttemptMeta !== curAttempt && lastAttemptMeta !== pendingTimeoutAttempt?.meta && !recordedAttemptKeys.has(lastAttemptMeta.attemptKey)) {
                const targetIdentity = await whileRecovering(() => canon(lastAttemptMeta!.identity)).catch(() => lastAttemptMeta!.identity);
                recordRetryAttempt(lastAttemptMeta, 502, targetIdentity);
              }
              activeAttempt = curAttempt;
              tried.add(prevName);
              for (const t of attemptedTargets) tried.add(t);
              tried.add(attemptedTarget);
              continue;
            }
          }
          // Check for Gemini 503 MODEL_CAPACITY_EXHAUSTED on the failover response.
          if (app.provider === "gemini" && !side && isModelCall(req.method, rest) && second.status === 503) {
            let cap = await checkGeminiCapacity(second, name, recoverySignal);
            second = cap.res;
            if (cap.capacity) {
              if (cap.delayMs <= MODEL_CAPACITY_WAIT_MAX_MS && !capacityWaited && replayable && !(headersTimeoutErr && headersTimeoutFailovers >= MAX_HEADERS_TIMEOUT_FAILOVERS)) {
                capacityWaited = true;
                const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
                recordRetryAttempt(secondAttempt, second.status, secondIdentity);
                await discard(second);
                await waitForModelCapacity(cap.delayMs);
                try {
                  second = await whileRecovering(() => attempt(name, recoverySignal));
                  secondAttempt = lastAttemptMeta;
                } catch (err) {
                  if (err === shortWaitDrained) throw err;
                  if (req.signal.aborted || ctrl.signal.aborted) {
                    if (cur) void discard(cur);
                    throw new DOMException("aborted", "AbortError");
                  }
                  if (recoverySignal?.aborted) throw err;
                  if (err instanceof UpstreamHeadersTimeoutError) {
                    if (!timeoutReplayable) throw err;
                    headersTimeoutErr = err;
                    const retryIdentity = await whileRecovering(() => canon(name)).catch(() => name);
                    lastHeadersTimeoutFrom = retryIdentity;
                    capturePendingTimeout(lastAttemptMeta, retryIdentity);
                    overloaded.add(name);
                    tried.add(name);
                    activeAttempt = curAttempt;
                    continue;
                  }
                  throw err;
                }
                cap = await checkGeminiCapacity(second, name, recoverySignal);
                second = cap.res;
              }
              if (cap.capacity) {
                const to = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
                if (cur) {
                  recordRetryAttempt(curAttempt, cur.status, identity, attemptUsageByRes.get(cur));
                  void discard(cur);
                }
                cur = second;
                curAttempt = secondAttempt;
                activeAttempt = curAttempt;
                identity = to;
                servedBy = next.identity;
                quota = false;
                suspended = false;
                retry = undefined;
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
          let secondUnsupported = false;
          const secondStatus = second.status;
          try {
            sq = await isQuota(second, name, recoverySignal);
            o = sq.quota || sq.relay ? { res: sq.res, retry: undefined } : await classify(sq.res, recoverySignal);
            if (o.retry?.quota && o.res) sq = { quota: true, res: o.res };
            if (!sq.quota && !o.retry && o.res && o.res.status === 400) {
              const u = await checkUnsupportedModel(o.res, name, recoverySignal);
              o = { ...o, res: u.res };
              secondUnsupported = u.unsupported;
            }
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
            const secondIdentity = await whileRecovering(() => canon(name)).catch(() => name);
            recordRetryAttempt(secondAttempt, secondStatus, secondIdentity);
            activeAttempt = curAttempt;
            overloaded.add(name);
            credErr = credErr ?? new Error("upstream answer unreadable");
            if (!cur) retry = o.retry;
            continue;
          }
          if (!sq.quota && !o.retry && !secondUnsupported) {
            releaseAutoReset?.();
            recoverySignal = undefined;
          }
          if ((quota || suspended || capacityFailover || unsupportedModel) && !sq.quota && !secondUnsupported && o.res.status >= 400) {
            // Once one member is exhausted, suspended, or unsupported for this model, a real error from the next member is the useful answer.
            // Do not hide it by trying another login or by synthesising a whole-pool limit.
            const to = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
            if (cur) {
              recordRetryAttempt(curAttempt, cur.status, identity, attemptUsageByRes.get(cur));
              void discard(cur);
            }
            if (headersTimeoutErr && lastHeadersTimeoutFrom) {
              deps.metrics.failover(app.name, "upstream_headers_timeout");
              try {
                log(JSON.stringify({ event: "failover", app: app.name, reason: "upstream_headers_timeout", from: lastHeadersTimeoutFrom, to }));
              } catch {
                // Observation must never affect the response.
              }
            }
            cur = o.res;
            curAttempt = secondAttempt;
            activeAttempt = curAttempt;
            headersTimeoutErr = undefined;
            lastHeadersTimeoutFrom = undefined;
            quota = false;
            suspended = false;
            retry = undefined;
            capacityFailover = false;
            unsupportedModel = false;
            identity = to;
            servedBy = next.identity;
            break;
          }
          // Record whether this member had a burst 429 before the loop overwrites `burst`.
          const left = burst ? "burst_rate_limit" : quota || suspended ? "quota" : capacityFailover ? "model_capacity" : unsupportedModel ? "unsupported_model" : retry ? retry.reason : headersTimeoutErr && !cur ? "upstream_headers_timeout" : "credential";
          const from = !cur && lastHeadersTimeoutFrom ? lastHeadersTimeoutFrom : identity;
          const to = await whileRecovering(() => canon(next.identity)).catch(() => next.identity);
          if (cur) {
            recordRetryAttempt(curAttempt, cur.status, identity, attemptUsageByRes.get(cur));
            void discard(cur);
          }
          deps.metrics.failover(app.name, left);
          try {
            log(JSON.stringify({ event: "failover", app: app.name, reason: left, from, to, ...(retry ? { http: retry.http, ...(retry.errorType ? { errorType: retry.errorType } : {}), ...(retry.requestId ? { requestId: retry.requestId } : {}) } : {}) }));
          } catch {
            // Observation must never affect the response.
          }
          if (headersTimeoutErr && lastHeadersTimeoutFrom && left !== "upstream_headers_timeout") {
            deps.metrics.failover(app.name, "upstream_headers_timeout");
            try {
              log(JSON.stringify({ event: "failover", app: app.name, reason: "upstream_headers_timeout", from: lastHeadersTimeoutFrom, to }));
            } catch {
              // Observation must never affect the response.
            }
            lastHeadersTimeoutFrom = undefined;
          } else if (left === "upstream_headers_timeout") {
            lastHeadersTimeoutFrom = undefined;
          }
          cur = o.res;
          curAttempt = secondAttempt;
          activeAttempt = curAttempt;
          if (!sq.quota && !secondUnsupported) {
            headersTimeoutErr = undefined;
            lastHeadersTimeoutFrom = undefined;
          }
          identity = to;
          servedBy = next.identity;
          quota = sq.quota;
          burst = sq.burst === true;
          suspended = sq.suspended === true;
          retry = o.retry;
          capacityFailover = false;
          unsupportedModel = secondUnsupported;
          if (quota && !suspended) holdQuota(name, cur);
          else if (retry) overloaded.add(name);
        }
      } catch (err) {
        if (!recoverySignal?.aborted || ctrl.signal.aborted) {
          if (pendingTimeoutAttempt) {
            if (!activeAttempt || activeAttempt === pendingTimeoutAttempt.meta || recordedAttemptKeys.has(activeAttempt.attemptKey)) {
              activeAttempt = pendingTimeoutAttempt.meta;
              identity = pendingTimeoutAttempt.identity;
              pendingTimeoutAttempt = undefined;
            } else {
              flushPendingTimeout();
              identity = await canon(activeAttempt.identity).catch(() => activeAttempt!.identity);
            }
          } else if (activeAttempt && !recordedAttemptKeys.has(activeAttempt.attemptKey)) {
            identity = await canon(activeAttempt.identity).catch(() => activeAttempt!.identity);
          }
          if (cur) {
            if (curAttempt && !recordedAttemptKeys.has(curAttempt.attemptKey) && (curAttempt !== activeAttempt || ctrl.signal.aborted || req.signal.aborted)) {
              const curIdentity = await canon(curAttempt.identity).catch(() => curAttempt!.identity);
              recordRetryAttempt(curAttempt, cur.status, curIdentity, attemptUsageByRes.get(cur));
              if (curAttempt === activeAttempt) activeAttempt = undefined;
            }
            void discard(cur);
          }
          throw err;
        }
      }
      if (!cur || (headersTimeoutErr && ((quota && !burst) || headersTimeoutFailovers >= MAX_HEADERS_TIMEOUT_FAILOVERS))) {
        if (headersTimeoutErr) {
          if (cur) {
            recordRetryAttempt(curAttempt, cur.status, identity, attemptUsageByRes.get(cur));
            void discard(cur);
            cur = undefined;
          }
          if (pendingTimeoutAttempt) {
            activeAttempt = pendingTimeoutAttempt.meta;
            identity = pendingTimeoutAttempt.identity;
            pendingTimeoutAttempt = undefined;
          }
          throw headersTimeoutErr;
        }
        flushPendingTimeout();
        throw credErr;
      }
      // Flush any earlier timed-out attempt before another upstream answer becomes final.
      flushPendingTimeout();
      // An enabled recovery still needs fresh proof from members with failed credentials.
      // A burst 429 (short hold) is not a quota exhaustion and must not be replaced by an earlier credential error (502).
      if (quota && !burst && credErr && !firstQuota && app.provider !== "gemini") {
        void discard(cur);
        throw credErr;
      }
      if (capacityFailover && capacityLongUntil !== undefined) {
        return googleCapacityAnswer(cur);
      }
      if (quota && firstQuota && recoverySignal) {
        const original = firstQuota;
        const curStatusBeforeRecover = cur.status;
        const curUsageBeforeRecover = attemptUsageByRes.get(cur);
        void discard(cur);
        const restored = await recover(recoveryOwnSignal ?? recoverySignal, original);
        releaseAutoReset?.();
        // A failed recovery starts the wait, also when the client left. A restored pool has no wait.
        if (restored) clearFullPoolProbe();
        else holdFullPoolProbe();
        if (ctrl.signal.aborted && restored?.res) void discard(restored.res);
        ctrl.signal.throwIfAborted();
        if (restored?.res) {
          recordRetryAttempt(curAttempt, curStatusBeforeRecover, identity, curUsageBeforeRecover);
          curAttempt = restored.attempt;
          activeAttempt = curAttempt;
        } else {
          activeAttempt = curAttempt;
        }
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
      if (app.provider === "gemini" && quota && !suspended && geminiFirstRefusal) {
        // Every member really refused in this request. When Google gave no reset time on a usage/quota refusal and
        // usage readings hold a known reset, answer in Google's native quota shape with that reset; otherwise pass
        // Google's first refusal through byte for byte.
        void discard(cur);
        req.signal.removeEventListener("abort", onAbort);
        const g = geminiFirstRefusal;
        const nowDate = deps.now();
        const nowMs = nowDate.getTime();
        const allowance = await allowanceAnswer();
        if (allowance) {
          record(identity, "rejected", 429, undefined, false, undefined, model, "provider_quota");
          return allowance;
        }
        let knownReset: number | undefined;
        if (agyKey && agyQuotaMembers.size > 0) {
          const members = await eligibleMembers(app, deps).catch(() => []);
          if (members.length > 0 && members.every((name) => agyQuotaMembers.has(name))) {
            const resets = members.map((name) => agyQuotaMembers.get(name)).filter((reset): reset is number => reset !== undefined && reset > nowMs);
            if (resets.length > 0) knownReset = Math.min(...resets);
          }
        }
        const upstreamMessage = summariseUpstreamError(g.bytes)?.message;
        if (g.resetAtSec === undefined && !hasValidResetText(upstreamMessage, nowMs) && (g.kind === "provider_quota" || isSubscriptionUsageBody(g.bytes))) {
          const usages = await memberUsages(app, deps, model);
          knownReset ??= agyUsageReset(usages, nowMs);
          const info = summariseLimit(usages, app.reservePercent ?? DEFAULT_RESERVE_PERCENT, nowDate, limitResets);
          if (!info.guessed) {
            noteAgyReset(knownReset);
            record(identity, "rejected", 429, undefined, false, undefined, model, g.kind);
            return geminiReserveRefusal(model, info.resetAtSec * 1000, nowMs, true);
          }
        } else if (agyQuotaMembers.size > 0 && g.kind === "provider_quota" && g.resetAtSec !== undefined) {
          knownReset ??= agyUsageReset(await memberUsages(app, deps, model), nowMs);
        }
        if (g.kind === "provider_quota" || knownReset !== undefined) noteAgyReset(knownReset);
        record(identity, "rejected", g.status, undefined, false, undefined, model, g.kind);
        return new Response(g.bytes, { status: g.status, statusText: g.statusText, headers: g.headers });
      }
      if (quota && !burst && !suspended && app.provider !== "grokbuild") {
        // No member is left: the client gets the pool's own out-of-capacity answer, not the last member's 429. A suspension or
        // burst 429 is not a usage limit: its answer reaches the client as it is. Grok Build keeps the provider's native 429 unchanged.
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
    if (isLocalGpuProvider(app.provider) && !side && route === undefined && up.status === 503 && !refusals.has(up) && !up.headers.has(GATEWAY_ERROR_HEADER)) {
      const preemptedAttempt = curAttempt;
      await discard(up);
      return await handleLocalGpuPreempted(app.provider, preemptedAttempt);
    }
    if (app.target.kind === "pool" && !side && up.status < 400) {
      releaseHolds(servedBy);
      clearFullPoolProbe(); // The provider accepted the request: the pool has room, so no wait.
    }
    if (up.status === 429 && !side && !refusals.has(up) && !up.headers.has(GATEWAY_ERROR_HEADER) && app.provider !== "claude" && app.provider !== "codex") {
      // A raw upstream usage-limit 429 lacking `Resets at <ISO>Z.` (e.g. pinned app, non-replayable pool body, or
      // grokbuild/gemini bare quota refusal): when usage readings or `limitResets` provide a real reset time, format it
      // with the gateway's standard limit message and `retry-after` so clients and the ACP relay can snooze and resume.
      const p = await peek(up, ERROR_PEEK_BYTES);
      up = p.res;
      const nowDate = deps.now();
      const upstreamMessage = p.whole ? summariseUpstreamError(p.bytes)?.message : undefined;
      if (p.whole && !hasValidResetText(upstreamMessage, nowDate.getTime())) {
        if (app.provider === "gemini") {
          const limit = classifyGeminiError(429, p.bytes, nowDate.getTime());
          const limitResetAtSec = limit.kind === "quota" ? limit.resetAtSec : undefined;
          if (limitResetAtSec === undefined && (limit.kind === "quota" || isSubscriptionUsageBody(p.bytes))) {
            const nowMs = nowDate.getTime();
            const usages = await memberUsages(app, deps, model);
            const info = summariseLimit(usages, app.reservePercent ?? DEFAULT_RESERVE_PERCENT, nowDate, limitResets);
            if (!info.guessed) {
              noteAgyReset(agyUsageReset(usages, nowMs));
              await discard(up);
              body = { kind: "none" };
              releaseBody?.();
              req.signal.removeEventListener("abort", onAbort);
              record(identity, "rejected", 429, undefined, false, undefined, model, "provider_quota");
              return geminiReserveRefusal(model, info.resetAtSec * 1000, nowMs, true);
            }
          }
        } else if (isSubscriptionUsageBody(p.bytes)) {
          const usages = await memberUsages(app, deps, model);
          const extra: LimitCandidate[] = [...limitResets];
          const bodyReset = subscriptionResetAt(p.bytes);
          if (bodyReset !== undefined) extra.push({ resetAtSec: bodyReset, claim: "long" });
          const info = summariseLimit(usages, app.reservePercent ?? DEFAULT_RESERVE_PERCENT, nowDate, extra);
          if (!info.guessed) {
            await discard(up);
            body = { kind: "none" };
            releaseBody?.();
            req.signal.removeEventListener("abort", onAbort);
            const detail = app.target.kind === "pool" ? "AIS gateway: no pool member has headroom below the reserve" : "AIS gateway: provider usage limit reached";
            record(identity, "rejected", 429, undefined, false, undefined, model, "provider_limit");
            return genericLimitResponse(style, info.resetAtSec, nowDate, detail, limitKind(info));
          }
        }
      }
    }
  } catch (err) {
    if (err === shortWaitDrained) throw err;
    req.signal.removeEventListener("abort", onAbort);
    if (err instanceof UpstreamHeadersTimeoutError || ctrl.signal.reason instanceof UpstreamHeadersTimeoutError) {
      deps.metrics.streamTimeout?.({ provider: app.provider, phase: "headers" });
      record(identity, "upstream_headers_timeout", 504, undefined, false, undefined, model, "upstream_headers_timeout");
      return providerError(style, 504, "upstream provider timed out before sending response headers", "upstream_headers_timeout");
    }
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
      record(identity, "credential_error", credentialStatus(), undefined, false, undefined, model, `credential:${err.code}`);
      return providerError(style, credentialStatus(), err.clientMessage, "credential_unavailable");
    }
    if (isLocalGpuProvider(app.provider) && !side && route === undefined && isTransientGpuError(err)) {
      return await handleLocalGpuPreempted(app.provider);
    }
    // Never echo the error: it may carry paths or provider text.
    const credential = err instanceof RefreshCooldownError || err instanceof NotRefreshableError || (err as { name?: string } | null)?.name === "SwapLockError";
    record(identity, credential ? "credential_error" : "upstream_error", credential ? credentialStatus() : 502, undefined, false, undefined, model, credential ? undefined : failureName(err));
    return providerError(style, credential ? credentialStatus() : 502, credential ? "upstream credential unavailable" : "could not reach the upstream provider or the connection broke before an answer", credential ? "credential_unavailable" : "upstream_unreachable");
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
  const upstreamType = up.headers.get("content-type") ?? "";
  // Binary audio / octet-stream responses (e.g. TTS audio) carry no JSON/SSE usage payloads and must never trigger tap_miss.
  const ct = upstreamType.trim();
  const binaryResponse = /^audio\//i.test(ct) || (side && /^application\/octet-stream\b/i.test(ct));
  const observeShape = up.status >= 200 && up.status < 300 && !plainCall && !fileUpload && !binaryResponse;
  const requestFlags = observeShape
    ? outgoingUsage?.flags ?? streamUsage(body.kind === "buffered" ? body.bytes : undefined).flags
    : undefined;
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
    if (agyKey && app.target.kind === "pin" && limit.kind === "quota") noteAgyReset(providerAgyReset(p.bytes, deps.now().getTime()));
    // What Google said (reason, metadata without ids, retry delay, quota violations) goes in the request log line.
    const google = p.whole ? geminiRefusalLog(p.bytes, geminiCall.project, geminiCall.method) : undefined;
    if (google) geminiCall.google = google;
    // One line for every 4xx Google gave: the status, the error `status` field and the `@type` of each detail. No text, no prompt data, no token.
    if (up.status < 500 && p.whole) {
      const shape = geminiErrorShape(p.bytes);
      log(JSON.stringify({ event: "gemini_upstream_4xx", app: app.name, http: up.status, ...(shape.status ? { status: shape.status } : {}), detailTypes: shape.detailTypes }));
    }
    if (isGeminiModelNotFound(up.status, p.whole ? p.bytes : undefined)) {
      geminiState.invalidateLiveModels(app.name);
    }
    if (limit.kind === "capacity") {
      // The model has no room (503 MODEL_CAPACITY_EXHAUSTED). Google's answer passes as it came, its headers included. Nothing is stored.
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
  const geminiRetryContinuation = geminiCall.route === "google-ai-plan" && geminiCall.interactionsBody && geminiCall.interactionsToken
    ? async (continuationToken: string): Promise<Response> => {
        const baseObj = JSON.parse(new TextDecoder().decode(geminiCall.interactionsBody)) as Record<string, unknown>;
        const callerUa = req.headers.get("user-agent")?.trim();
        return fetchWithHeadersTimeout(GEMINI_INTERACTIONS_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(callerUa ? { "user-agent": callerUa } : {}),
            "accept-encoding": "identity",
            authorization: `Bearer ${geminiCall.interactionsToken}`,
          },
          body: JSON.stringify({ ...baseObj, continuation_token: continuationToken }),
          signal: ctrl.signal,
          redirect: "manual",
        }, ctrl.signal);
      }
    : undefined;
  /** The overflow facts of one conversation: the last count Google measured, and the input and output limits of the model from the enumerated list. */
  if (geminiCall.route === "google-ai-plan" && model !== undefined) geminiCall.ultraModel = resolveUltraModel(model)?.model ?? model;
  const geminiOverflowFacts = (session: string, ultraModel: string) => async (): Promise<ContextOverflowFacts | undefined> => {
    // First source: the replica's memory. When it is empty (a restart, or another replica served the last turn), the ledger gives the last count.
    const last = geminiState.lastPromptTokens(app.name, session, ultraModel)
      ?? (await deps.store.lastPromptTokens(app.name, session, ultraModel, new Date(deps.now().getTime() - PROMPT_COUNT_LOOKBACK_MS)).catch(() => undefined));
    if (last === undefined) return undefined;
    const listed = await listAppModels(app, deps, AbortSignal.timeout(LIVE_MODELS_READ_MS)).catch(() => undefined);
    const entry = listed?.find((e) => e.id === ultraModel);
    return { lastPromptTokens: last, ...(entry?.inputTokenLimit !== undefined ? { inputTokenLimit: entry.inputTokenLimit } : {}), ...(entry?.outputTokenLimit !== undefined ? { outputTokenLimit: entry.outputTokenLimit } : {}) };
  };
  const geminiUltraFrame = geminiCall.route === "google-ai-plan"
    ? (publicCall ? publicFrameOf(publicCall.method, url.search) : codeAssist?.method === "generateContent" ? "json" : "sse")
    : undefined;
  if (adapter.transformResponse && !refused) {
    up = await adapter.transformResponse(up, {
      log,
      bodyBudget: budget,
      streamIdleTimeoutMs,
      onCredits: (credits) => geminiState.noteCredits(servedBy, credits, deps.now()),
      ...(geminiCall.route ? { geminiRoute: geminiCall.route } : {}),
      ...(geminiCall.route === "google-ai-plan"
        ? {
            isCodeAssist: !publicCall,
            frame: geminiUltraFrame,
            ...(interactionsCall ? { nativeInteractions: true } : {}),
            ...(model ? { model: resolveUltraModel(model)?.model ?? model } : {}),
            ...(geminiRetryContinuation ? { retryContinuation: geminiRetryContinuation } : {}),
            ...(sessionKey !== undefined && geminiCall.ultraModel !== undefined ? { contextOverflow: geminiOverflowFacts(sessionKey, geminiCall.ultraModel) } : {}),
            ...(publicCall || interactionsCall ? { tapWrite: (chunk: Uint8Array) => (sideTap ? sideTap(chunk) : void pendingTap.push(chunk)) } : {}),
          }
        : publicCall
          ? {
              frame: publicFrameOf(publicCall.method, url.search),
              ...(geminiCall.project ? { project: geminiCall.project } : {}),
              tapWrite: (chunk: Uint8Array) => (sideTap ? sideTap(chunk) : void pendingTap.push(chunk)),
            }
          : {}),
    });
  }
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
  const sideFed = !refused && (
    pendingTap.length > 0 ||
    (up.status < 400 && ((publicCall !== undefined && publicFrameOf(publicCall.method, url.search) !== "sse") || (interactionsCall && geminiCall.route === "google-ai-plan")))
  );
  // An array frame is tapped as the SSE events it is built from; a JSON frame is tapped as a digest of the answer.
  const tap = binaryResponse ? undefined : new UsageTap(usageStyle, sideFed && (interactionsCall || (publicCall !== undefined && publicFrameOf(publicCall.method, url.search) === "array")) ? "text/event-stream" : contentType, observeShape && !rawShapeTap ? "miss" : undefined);
  if (sideFed && tap) {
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
  let onStreamAbort: (() => void) | undefined;
  const finish = (status: string, diag?: { idleMs?: number }): void => {
    req.signal.removeEventListener("abort", onAbort);
    if (onStreamAbort) req.signal.removeEventListener("abort", onStreamAbort);
    const counts = plainCall || fileUpload || !tap ? undefined : tap.result();
    // An error inside a 200 answer: the status line said success, the body said otherwise. It is logged and counted, and
    // a request that would have been "ok" is recorded as "stream_error" (the bytes the client got are unchanged).
    // A Gemini line carries no upstream message: Google's message can name the member's project.
    const inBody = httpStatus < 400 && !recorded && tap ? tap.streamError() : undefined;
    const cyberPolicyStream = inBody ? isCyberPolicyViolation(inBody) : false;
    if (inBody) {
      try {
        const requestId = inBody.requestId ?? upstreamRequestId(up.headers);
        const metricErrorType = cyberPolicyStream ? "cyber_policy_violation" : inBody.type;
        deps.metrics.streamError?.({ app: app.name, provider: app.provider, event: inBody.event, errorType: metricErrorType });
        log(JSON.stringify({ event: "stream_error", app: app.name, upstream: app.provider, style: usageStyle, ...(counts?.model ?? model ? { model: counts?.model ?? model } : {}), http: httpStatus, type: inBody.event, ...(inBody.type ? { errorType: inBody.type } : {}), ...(inBody.code ? { code: inBody.code } : {}), ...(cyberPolicyStream ? { reason: "cyber_policy_violation", cyberPolicyViolation: true } : {}), ...(inBody.message && app.provider !== "gemini" ? { message: inBody.message } : {}), ...(requestId ? { requestId } : {}) }));
      } catch {
        // Observation must never affect the response.
      }
    }
    // Code Assist probes, file uploads and binary audio responses do not report token usage.
    const tapStatus = plainCall || fileUpload || !tap ? undefined : tap.status();
    const isStreamedBody = tap?.isStreamed() ?? false;
    const isCompleteStream = tap?.isComplete() ?? false;
    // Clients such as one-shot `codex exec --json --ephemeral` close the TCP socket right after reading the
    // terminal SSE event without draining chunked EOF (`0\r\n\r\n`). When a 2xx response has no in-body error
    // and the tap has both captured usage AND seen a style-specific terminal event (not mid-stream usage like
    // Anthropic `message_start`, Gemini intermediate `usageMetadata`, Bedrock InvokeModel `message_start`, or
    // Cursor `tokenDelta`), record `okStatus` instead of `client_aborted`.
    // Conversely (ASTRA-16), when a streamed 2xx inference response reaches clean EOF without a protocol-specific
    // terminal marker (and without an in-body `stream_error`), record `incomplete_stream` instead of `ok` while
    // retaining any partial token usage without duplicating billing.
    const effectiveStatus =
      status === "client_aborted" &&
      okStatus === "ok" &&
      httpStatus < 400 &&
      !inBody &&
      (tapStatus === "ok" || (tapStatus === "overflow" && counts !== undefined && hasUsageTokens(counts))) &&
      isCompleteStream
        ? okStatus
        : status === "ok" &&
            okStatus === "ok" &&
            httpStatus < 400 &&
            !inBody &&
            !metaCall &&
            !plainCall &&
            !fileUpload &&
            !binaryResponse &&
            isStreamedBody &&
            tapStatus !== "overflow" &&
            !isCompleteStream
          ? "incomplete_stream"
          : status;
    const zeroUsage = !metaCall && tapStatus === "ok" && counts !== undefined && !hasUsageTokens(counts);
    if (!recorded && requestFlags && upstreamContentType && effectiveStatus === "ok" && !inBody &&
      (tapStatus === "none" || tapStatus === "unparseable" || (zeroUsage && allowZeroUsageDiagnostic(app)))) {
      rawShapeTap?.status();
      if (rawShapeTap || tap) tapDiagnostic = { ...requestFlags, upstreamContentType, responseShape: (rawShapeTap ?? tap)!.shape() };
    }
    // Input counted but no output: log the key names of the usage object (never values) so a missing output counter shows its wire name.
    if (!metaCall && tap && tapStatus === "ok" && counts !== undefined && counts.outputTokens === 0 && counts.inputTokens + counts.cacheReadTokens > 0 && effectiveStatus === "ok" && !inBody && allowZeroUsageDiagnostic(app)) {
      try {
        log(JSON.stringify({ event: "usage_output_missing", app: app.name, provider: app.provider, style: usageStyle, streamed: tap.isSse(), usageKeys: tap.usageKeys() ?? [] }));
      } catch {
        // Observation must never affect the response.
      }
    }
    // Tool metadata only from an answer that was read whole: not an error body, an oversized or an unparseable one.
    const meta = !plainCall && httpStatus < 400 && tap && (tapStatus === "ok" || tapStatus === "none") ? tap.meta() : undefined;
    const finalReason = refused ?? geminiReason ?? (cyberPolicyStream ? "cyber_policy_violation" : undefined);
    record(identity, inBody && effectiveStatus === "ok" ? "stream_error" : effectiveStatus, httpStatus, counts, isStreamedBody, tapStatus, model, finalReason, errorPeek?.summary(), meta, diag);
  };

  if (!up.body) {
    finish(okStatus);
    return new Response(null, { status: httpStatus, statusText: up.statusText, headers });
  }
  const reader = up.body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimedOut = false;
  let lastActivityAt = performance.now();
  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const readNext = (): ReturnType<typeof reader.read> => {
    if (streamIdleTimeoutMs <= 0) return reader.read();
    return new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearIdleTimer();
        fn();
      };
      idleTimer = setTimeout(() => {
        done(() => {
          idleTimedOut = true;
          const idleMs = Math.round(performance.now() - lastActivityAt);
          const timeoutErr = new StreamIdleTimeoutError(streamIdleTimeoutMs, idleMs);
          ctrl.abort(timeoutErr);
          void reader.cancel().catch(() => undefined);
          deps.metrics.streamTimeout?.({ provider: app.provider, phase: "idle" });
          finish("stream_idle_timeout", { idleMs });
          reject(timeoutErr);
        });
      }, streamIdleTimeoutMs);
      idleTimer.unref?.();
      reader.read().then(
        (res) => done(() => resolve(res)),
        (err: unknown) => done(() => reject(err)),
      );
    });
  };
  const out = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await readNext();
        if (r.done) {
          clearIdleTimer();
          finish(okStatus);
          c.close();
          return;
        }
        lastActivityAt = performance.now();
        if (ttfbMs === undefined && !peekedUpload && r.value.length > 0) ttfbMs = Math.round(performance.now() - started);
        if (!sideFed && tap) tap.write(r.value);
        errorPeek?.write(r.value);
        c.enqueue(r.value);
      } catch {
        clearIdleTimer();
        if (!idleTimedOut) finish(ctrl.signal.aborted ? "client_aborted" : "stream_error");
        try {
          c.error(new Error(idleTimedOut ? "upstream stream idle timeout" : "upstream stream failed"));
        } catch {
          // already closed
        }
      } finally {
        clearIdleTimer();
      }
    },
    cancel() {
      clearIdleTimer();
      ctrl.abort();
      finish("client_aborted");
      return reader.cancel().catch(() => undefined);
    },
  });
  // A client that vanishes before pulling again: abort upstream, cancel the reader, and clear any active idle timer.
  onStreamAbort = (): void => {
    clearIdleTimer();
    ctrl.abort();
    finish("client_aborted");
    void reader.cancel().catch(() => undefined);
  };
  req.signal.addEventListener("abort", onStreamAbort, { once: true });
  if (req.signal.aborted) onStreamAbort();
  inflightStreamOwned = true;
  return new Response(out, { status: httpStatus, statusText: up.statusText, headers });
  }
}

/** The form T3 Code reads a reset time from: `Resets at <ISO UTC>Z.` at the end of the message. */
const LIMIT_RESET_TEXT = /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/;

function hasValidResetText(message: string | undefined, nowMs: number): boolean {
  if (message === undefined) return false;
  const match = LIMIT_RESET_TEXT.exec(message);
  if (!match) return false;
  const at = Date.parse(match[1]!);
  return Number.isFinite(at) && at > nowMs;
}

interface Hold {
  kind: "burst" | "cred" | "unsupported_model";
  /** Held for the long credential or unsupported-model period; released early when a credential signature changes (`cred`) or a probe succeeds (`unsupported_model`). */
  long: boolean;
  sig?: string | undefined;
  /** Client message for a credential or unsupported-model hold. */
  message?: string;
}

const CREDENTIAL_HOLD_MS = 10 * 60_000;
/** How long a pool member is skipped for a specific model after returning an unsupported-model 400. */
export const UNSUPPORTED_MODEL_HOLD_MS = 10 * 60_000;
/** Maximum length of a model identifier stored in a model-scoped unsupported-model hold. */
export const MAX_UNSUPPORTED_MODEL_NAME_LEN = 300;
/** Maximum number of active unsupported-model holds kept in memory. */
export const MAX_UNSUPPORTED_MODEL_HOLDS = 256;

const UNSUPPORTED_MODEL_CODES = /^(model_not_found|unsupported_model)$/i;
const UNSUPPORTED_MODEL_RE = /\bmodel\b[^.\n]*is not supported when using codex|is not supported when using codex[^.\n]*\bmodel\b|does not have access to model|\bmodel_not_found\b|\bunsupported_model\b/i;

function unsupportedModelMessage(bytes: Uint8Array): string | undefined {
  const raw = new TextDecoder().decode(bytes).trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; message?: unknown; error?: { message?: unknown } | string };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim().slice(0, 240);
    if (typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
      return parsed.error.message.trim().slice(0, 240);
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim().slice(0, 240);
  } catch {
    // Plain text fallback.
  }
  return raw.slice(0, 240);
}

/**
 * True when an HTTP 400 body indicates the requested top-level `model` is unsupported or inaccessible on this account
 * (e.g. ChatGPT non-Pro Codex accounts rejecting `gpt-6.3-astra`). Never matches normal validation errors
 * such as malformed JSON, invalid parameters, non-model Codex errors (tools/parameters), or errors about another
 * field/model (e.g. `param: "tools[0].model"`).
 */
export function isUnsupportedModelBody(bytes: Uint8Array, requestedModel?: string): boolean {
  const text = new TextDecoder().decode(bytes).trim();
  if (!text) return false;
  const needle = requestedModel?.trim().toLowerCase();
  try {
    const parsed = JSON.parse(text) as {
      code?: unknown;
      detail?: unknown;
      message?: unknown;
      param?: unknown;
      error?: { code?: unknown; type?: unknown; message?: unknown; param?: unknown } | string;
    };
    const err = parsed && typeof parsed.error === "object" && parsed.error !== null ? parsed.error : undefined;
    const codes = [parsed?.code, err?.code, err?.type].filter((v): v is string => typeof v === "string");
    const msgs = [parsed?.detail, parsed?.message, err?.message, typeof parsed?.error === "string" ? parsed.error : undefined].filter((v): v is string => typeof v === "string");
    const matched = codes.some((c) => UNSUPPORTED_MODEL_CODES.test(c.trim())) || msgs.some((m) => UNSUPPORTED_MODEL_RE.test(m));
    if (!matched) return false;
    if (needle !== undefined) {
      const rawParam = typeof err?.param === "string" ? err.param : typeof parsed?.param === "string" ? parsed.param : undefined;
      const param = rawParam?.trim().toLowerCase();
      if (param && param !== "model") return false;
      if (param === "model") return true;
      return needle.length > 0 && msgs.some((m) => m.toLowerCase().includes(needle));
    }
    return true;
  } catch {
    if (!UNSUPPORTED_MODEL_RE.test(text)) return false;
    if (needle !== undefined) return needle.length > 0 && text.toLowerCase().includes(needle);
    return true;
  }
}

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
/** How far back the ledger is read for the last prompt count of a conversation: the time bound lets the database skip old chunks (no index on the session key). */
const PROMPT_COUNT_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Internal marker on a Gemini 429 that the gateway classified (`quota` or `rate`); stripped before the client sees it. */
const GEMINI_LIMIT_HEADER = "x-ais-gemini-limit";
/** `model` on a Gemini quota refusal whose Google body names its model: the hold is for that model alone. */
const GEMINI_SCOPE_HEADER = "x-ais-gemini-scope";
/** A model with no capacity (503) is left alone this long when Google names no delay, and never longer than the cap. */
const GEMINI_CAPACITY_BACKOFF_DEFAULT_S = 30;
const GEMINI_CAPACITY_BACKOFF_MAX_S = 120;
/** Longest model capacity backoff (503 MODEL_CAPACITY_EXHAUSTED) the gateway waits out before retrying upstream. */
const MODEL_CAPACITY_WAIT_MAX_MS = 30_000;
/** Short abortable delay before retrying the same member after a transient Gemini 404 NOT_FOUND on a live model. */
const GEMINI_TRANSIENT_404_SLEEP_MS = 400;
const FULL_POOL_PROBE_PREFIX = "full-pool:";
/** A claimed full-pool probe is in flight at most this long: the probe wait (5 s) plus one recovery, with a margin. */
export const FULL_POOL_PROBE_IN_FLIGHT_MS = RECOVERY_MS + 10_000;
/** One claimed full-pool probe that runs on this replica. `settle` wakes the followers and is safe to call twice. */
interface FullPoolFlight {
  key: string;
  done: Promise<void>;
  restored: boolean;
  settle(): void;
}
function newFullPoolFlight(key: string): FullPoolFlight {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { key, done: promise, restored: false, settle: resolve };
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

/** A Gemini member that refused for real is skipped for the rest of the request (the maps are per request, so this never outlives it). */
const GEMINI_REQUEST_SKIP_MS = 3_600_000;
/** Separates a member from the model its hold is scoped to, inside an `exhausted` key. */
const MODEL_HOLD_SEP = "\u0000model\u0000";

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

/** Epoch ms until which a member that answered a quota error counts as exhausted: its reset header, a 60s settle hold if its reported reset already passed, else five minutes. */
export function exhaustedUntil(headers: Headers, nowMs: number): number {
  const candidates: number[] = [];
  let sawPastReset = false;
  const unified = parseResetMs(headers.get("anthropic-ratelimit-unified-reset") ?? undefined);
  if (unified !== undefined) {
    if (unified <= nowMs) sawPastReset = true;
    else candidates.push(unified);
  }
  const bodyReset = parseResetMs(headers.get(SUBSCRIPTION_RESET_HEADER) ?? undefined);
  if (bodyReset !== undefined) {
    if (bodyReset <= nowMs) sawPastReset = true;
    else candidates.push(bodyReset);
  }
  const retry = headers.get("retry-after");
  if (retry !== null) {
    const secs = Number(retry);
    if (retry.trim() !== "" && Number.isFinite(secs) && secs >= 0) candidates.push(nowMs + secs * 1000);
    else if (Number.isFinite(Date.parse(retry))) candidates.push(Date.parse(retry));
  }
  const valid = candidates.filter((t) => t > nowMs && t <= nowMs + EXHAUSTED_MAX_MS);
  if (valid.length > 0) return Math.max(...valid);
  return nowMs + (sawPastReset ? RESET_SETTLE_BUFFER_SEC * 1000 : EXHAUSTED_DEFAULT_MS);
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

export function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return "";
  }
}
