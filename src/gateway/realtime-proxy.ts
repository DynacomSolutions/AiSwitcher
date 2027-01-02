/**
 * Websocket proxy for the ChatGPT realtime (voice) routes of a codex app.
 *
 * The gateway strips `upgrade` and `connection` from every proxied request, so a realtime socket could never pass. This module
 * handles ONE case: a `GET` with `Upgrade: websocket` on an app route that `realtimeSocketUrl` names. The gateway checks the app
 * token (header or browser `Sec-WebSocket-Protocol` subprotocol), picks eligible member logins, opens the upstream socket with
 * the member's own login and `chatgpt-account-id` (with 1-shot 401 refresh and bounded pool failover), and only then accepts the
 * client socket. Frames are relayed unchanged in both directions. Text control frames (`session.created`, `session.updated`,
 * `response.done`) are passively inspected for model and token usage to record `gateway_usage` ledger rows; no audio or
 * transcript content is ever logged or stored.
 */
import { chooseAccountMembers, newAccountState, type AccountState } from "./account.ts";
import { BASALT_CLUSTER_IDENTITY } from "./providers/basalt.ts";
import { adapterFor, type ProviderAdapter, type ProviderCredential } from "./providers/index.ts";
import { decodeSegment, upstreamHeaders, queryCarriesToken, type GatewayDeps } from "./app.ts";
import { dayStartIct } from "./caps.ts";
import { validateOAuthRealtimeRequest } from "./cli-guard.ts";
import { fallbackCount } from "./side-count.ts";
import { badTokenLogEntry, extractToken } from "./auth.ts";
import { providerError } from "./errors.ts";
import type { LedgerBuffer } from "./ledger-buffer.ts";
import { CLAUDE_ORG_UUID_RE, collapseSlashes, realtimeSocketUrl, sideDailyLimitFromEnv } from "./routes.ts";
import { clientFamily, sessionKeyFromHeaders } from "./session-key.ts";
import { parseToken, verifyToken } from "./tokens.ts";
import { GatewayCredentialError } from "./credentials.ts";
import { CLAUDE_VOICE_SCOPE } from "../identities/oauth-refresh.ts";
import { redactText } from "./upstream-error.ts";
import { estimateCostWarn } from "./usage.ts";
import { PROJECT_HEADER, validProjectLabel } from "../shared/project-label.ts";
import type { GatewayMetrics } from "./metrics.ts";
import { extractThoughtLevelFromObject, splitModelThoughtLevel, type ThoughtLevel } from "./telemetry-labels.ts";
import type { GatewayProvider } from "./types.ts";
import {
  closeAllGeminiLive,
  createGeminiLiveSession,
  resetGeminiLiveDrain,
  type GeminiLiveOptions,
  type GeminiLiveSession,
} from "./gemini-live-bridge.ts";
import { isGeminiLivePath } from "./gemini-surface.ts";

/** Early upstream events captured between upstream `open` and `relayOpen(ws)`. */
interface EarlyUpstreamState {
  messages: Array<string | ArrayBuffer>;
  closedCode?: number;
  errored: boolean;
  detach: () => void;
}

/** What the server keeps per relayed socket (`ws.data`). */
export interface RealtimeSession {
  kind: "realtime";
  upstream: WebSocket;
  app: string;
  provider: GatewayProvider;
  route: string;
  identity: string;
  /** True once either side has closed: no further frame is relayed. */
  closed: boolean;
  /** The client socket, set when it opens. The drain closes it with 1012. */
  client?: RelaySocket;
  /** Buffered upstream messages and close/error state captured before `relayOpen`. */
  early?: EarlyUpstreamState;
  /** Optional ledger buffer for passive `response.done` usage metering. */
  ledger?: LedgerBuffer;
  /** Optional Prometheus metrics sink for passive realtime turn metering. */
  metrics?: GatewayMetrics;
  /** Clock for ledger timestamps (defaults to `new Date()`). */
  now?: () => Date;
  /** Structured logger for unpriced-model warnings. */
  log?: (line: string) => void;
  /** Active realtime model, seeded from query `?model=` and updated from `session.created` / `session.updated`. */
  model?: string;
  /** Thinking/reasoning level observed on realtime session or response frames. */
  thoughtLevel?: ThoughtLevel;
  /** Client session key from request headers, when present. */
  sessionKey?: string;
  /** Client family derived from User-Agent, when present. */
  clientFamily?: string;
  /** Validated `org/repo` project label from `x-ais-project`, when present. */
  project?: string;
}

export type RealtimePrep =
  | { kind: "none" }
  | { kind: "refused"; res: Response }
  | { kind: "upgrade"; session: RealtimeSession | GeminiLiveSession; protocol: string | undefined };

/** Opens the upstream socket. Replaced in tests; never given a token it can log. */
export type ConnectUpstream = (url: string, headers: Record<string, string>, protocols: string[]) => WebSocket;

const defaultConnect: ConnectUpstream = (url, headers, protocols) => {
  // Bun's WebSocket accepts request headers as an init option.
  const init = { headers, ...(protocols.length > 0 ? { protocols } : {}) } as unknown as string[];
  return new WebSocket(url, init as never);
};

/** Maximum eligible pool members tried for one realtime upgrade before returning 502. */
export const MAX_REALTIME_FAILOVER_MEMBERS = 5;

const SUBPROTOCOL_TOKEN_PREFIX = /^(?:xai-client-secret|openai-insecure-api-key|gemini-api-key|claude-client-secret|personaplex-client-secret)\./i;

function isCredentialSubprotocol(p: string): boolean {
  return SUBPROTOCOL_TOKEN_PREFIX.test(p) || parseToken(p) !== undefined || p.toLowerCase().includes("aisg_");
}

function clientSecretSubprotocol(req: Request, prefix: string): string | undefined {
  const raw = req.headers.get("sec-websocket-protocol");
  if (!raw) return undefined;
  const lowerPrefix = prefix.endsWith(".") ? prefix.toLowerCase() : `${prefix.toLowerCase()}.`;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p || !p.toLowerCase().startsWith(lowerPrefix)) continue;
    const candidate = p.slice(lowerPrefix.length).trim();
    if (parseToken(candidate) !== undefined) return p;
  }
  return undefined;
}

/** Extracts a gateway token from `Sec-WebSocket-Protocol` (`xai-client-secret.<token>`, `openai-insecure-api-key.<token>`, `gemini-api-key.<token>`, `claude-client-secret.<token>`, `personaplex-client-secret.<token>`, or bare `<aisg_...>`). */
export function extractSubprotocolToken(req: Request): string | undefined {
  const raw = req.headers.get("sec-websocket-protocol");
  if (!raw) return undefined;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const candidate = SUBPROTOCOL_TOKEN_PREFIX.test(p) ? p.replace(SUBPROTOCOL_TOKEN_PREFIX, "").trim() : p;
    if (parseToken(candidate) !== undefined) return candidate;
  }
  return undefined;
}

const CLAUDE_REALTIME_ANTHROPIC_VERSION = "2023-06-01";
const CLAUDE_REALTIME_X_APP = "cli";
const CLAUDE_403_PROBE_TIMEOUT_MS = 3_000;
const CLAUDE_ORG_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CLAUDE_ORG_PROFILE_BETA = "oauth-2025-04-20";
const CLAUDE_ORG_PROFILE_TIMEOUT_MS = 4_000;
const CLAUDE_ORG_CACHE_TTL_MS = 15 * 60_000;

const claudeOrgUuidCache = new Map<string, { uuid: string; expiresAt: number }>();

/** True when a Claude realtime target URL is one of the WebRTC voice routes (bare, org, app/org, or app/org/agent_chat). */
export function isClaudeVoiceWebrtcPath(target: string): boolean {
  return (
    target.endsWith("/api/ws/voice/webrtc") ||
    /\/api\/ws\/voice\/webrtc\/organizations\/[A-Za-z0-9_-]{1,128}$/.test(target) ||
    /\/api\/ws\/voice\/webrtc\/app\/organizations\/[A-Za-z0-9_-]{1,128}(?:\/agent_chat)?$/.test(target)
  );
}

/** Clears the in-memory Claude organization UUID cache (for tests). */
export function clearClaudeOrgUuidCache(): void {
  claudeOrgUuidCache.clear();
}

/**
 * Resolves and caches a Claude identity's Anthropic `organization.uuid` via `GET /api/oauth/profile`.
 * Cached per identity in memory for 15 minutes. Returns undefined on error or invalid UUID; never logs tokens.
 */
export async function resolveClaudeOrganizationUuid(
  identity: string,
  cred: ProviderCredential,
  headers: Record<string, string> = {},
  fetchFn: typeof fetch = fetch,
): Promise<string | undefined> {
  const now = Date.now();
  const cached = claudeOrgUuidCache.get(identity);
  if (cached && cached.expiresAt > now) {
    return cached.uuid;
  }
  if (cached) {
    claudeOrgUuidCache.delete(identity);
  }
  if (!cred.accessToken) return undefined;

  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "user-agent" || lower === "anthropic-version" || lower === "x-app") {
      reqHeaders[lower] = v;
    }
  }
  reqHeaders["Authorization"] = `Bearer ${cred.accessToken}`;
  reqHeaders["anthropic-beta"] = CLAUDE_ORG_PROFILE_BETA;
  reqHeaders["accept"] = "application/json";

  try {
    const res = await fetchFn(CLAUDE_ORG_PROFILE_URL, {
      method: "GET",
      headers: reqHeaders,
      signal: AbortSignal.timeout(CLAUDE_ORG_PROFILE_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return undefined;
    const body: unknown = await res.json();
    const org = isObj(body) && isObj(body.organization) ? body.organization : undefined;
    const uuid = org && typeof org.uuid === "string" ? org.uuid.trim() : "";
    if (!uuid || !CLAUDE_ORG_UUID_RE.test(uuid)) return undefined;
    claudeOrgUuidCache.set(identity, { uuid, expiresAt: Date.now() + CLAUDE_ORG_CACHE_TTL_MS });
    return uuid;
  } catch {
    return undefined;
  }
}

/** Builds clean upstream handshake headers for a realtime WebSocket upgrade. */
export function realtimeUpstreamHeaders(adapter: ProviderAdapter, cred: ProviderCredential, incoming: Headers, targetUrl?: string): Record<string, string> {
  const headers = upstreamHeaders(adapter, cred, incoming, targetUrl);
  for (const name of [...headers.keys()]) {
    if (name.startsWith("sec-websocket-") || name.startsWith("sec-fetch-") || name.startsWith("sec-ch-")) headers.delete(name);
  }
  for (const h of ["accept-encoding", "origin", "referer", "host", "upgrade", "connection"]) headers.delete(h);
  if (adapter.provider === "claude") {
    if (!headers.get("anthropic-version")?.trim()) headers.set("anthropic-version", CLAUDE_REALTIME_ANTHROPIC_VERSION);
    if (!headers.get("x-app")?.trim()) headers.set("x-app", CLAUDE_REALTIME_X_APP);
  }
  return Object.fromEntries(headers.entries());
}

/**
 * Best-effort HTTP diagnostic probe when a real Claude realtime WebSocket upgrade fails with 403.
 * Returns a sanitised body snippet (no tokens or query strings) only when the probe itself returns
 * 403 or 401; returns undefined for other statuses (e.g. a non-upgrade HTTP/2 404) or on error/timeout.
 */
export async function probeClaude403Detail(
  wsUrl: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const httpUrl = wsUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:");
    const res = await fetchFn(httpUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CLAUDE_403_PROBE_TIMEOUT_MS),
      redirect: "error",
    });
    if (res.status !== 403 && res.status !== 401) return undefined;
    const text = (await res.text()).trim();
    return sanitiseHandshakeDetail(text || `HTTP ${res.status}`);
  } catch {
    return undefined;
  }
}

/** Diagnostic error raised when an upstream WebSocket handshake fails before opening. */
export class RealtimeHandshakeError extends Error {
  readonly httpStatus: number | undefined;
  readonly reason: string;
  readonly detail: string | undefined;

  constructor(reason: string, opts: { httpStatus?: number; detail?: string } = {}) {
    super(opts.detail ? `${reason}: ${opts.detail}` : reason);
    this.name = "RealtimeHandshakeError";
    this.reason = reason;
    this.httpStatus = opts.httpStatus;
    this.detail = opts.detail;
  }
}

function sanitiseHandshakeDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // Remove query strings from any URL in runtime error messages before redacting.
  const withoutQuery = raw.replace(/((?:wss?|https?):\/\/[^\s'"?]+)\?[^\s'"]*/gi, "$1");
  const redacted = redactText(withoutQuery, 160);
  return redacted || undefined;
}

function parseHandshakeHttpStatus(msg: string | undefined): number | undefined {
  if (!msg) return undefined;
  const m = /(?:Expected 101 status code:|status(?:\s+code)?[:\s]+)\s*(\d{3})\b/i.exec(msg);
  if (!m) return undefined;
  const code = Number(m[1]);
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
}

function errorMessageOf(event: Event): string | undefined {
  const e = event as { message?: unknown; error?: { message?: unknown } };
  if (typeof e.message === "string" && e.message.trim() !== "") return e.message;
  if (typeof e.error?.message === "string" && e.error.message.trim() !== "") return e.error.message;
  return undefined;
}

/** Live relay sessions. The drain closes them (they are not pending requests, so `waitIdle` never sees them). */
const live = new Set<RealtimeSession>();
/** Prepared sessions whose upstream is open but `relayOpen(ws)` has not run yet. */
const pending = new Set<RealtimeSession>();
/** Set when a drain starts: a relay that opens after that is closed at once (it would block `server.stop`). */
let draining = false;
/** Test hook: a new gateway in the same process starts without the flag of an earlier one. */
export function resetRealtimeDrain(): void {
  draining = false;
  resetGeminiLiveDrain();
}
export const liveRealtimeCount = (): number => live.size;

function attachEarlyUpstream(ws: WebSocket): EarlyUpstreamState {
  let detached = false;
  const state: EarlyUpstreamState = {
    messages: [],
    errored: false,
    detach: () => {
      if (detached) return;
      detached = true;
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("close", onClose);
      ws.removeEventListener("error", onError);
    },
  };
  const onMessage = (e: MessageEvent): void => {
    if (detached) return;
    state.messages.push(e.data as string | ArrayBuffer);
  };
  const onClose = (e: CloseEvent): void => {
    if (detached) return;
    if (state.closedCode === undefined) state.closedCode = e.code;
    state.detach();
  };
  const onError = (): void => {
    if (detached) return;
    state.errored = true;
    state.detach();
  };
  ws.addEventListener("message", onMessage);
  ws.addEventListener("close", onClose);
  ws.addEventListener("error", onError);
  return state;
}

function detachEarly(s: RealtimeSession): EarlyUpstreamState | undefined {
  const early = s.early;
  if (!early) return undefined;
  s.early = undefined;
  early.detach();
  return early;
}

/** Cleans up a prepared session when the client upgrade is aborted before `relayOpen`. */
export function abortPendingRealtime(s: RealtimeSession, code?: number): void {
  pending.delete(s);
  const early = detachEarly(s);
  if (early) early.messages.length = 0;
  s.closed = true;
  try {
    if (code !== undefined) s.upstream.close(code);
    else s.upstream.close();
  } catch {
    // already closed
  }
}

/** Closes every relay at the start of a drain: the client with 1012 (it reconnects to another replica), the upstream with 1001. */
export function closeAllRealtime(code = 1012): void {
  draining = true;
  closeAllGeminiLive(code);
  for (const s of [...pending]) {
    pending.delete(s);
    const early = detachEarly(s);
    if (early) early.messages.length = 0;
    s.closed = true;
    try {
      s.client?.close(code, "service restart");
    } catch {
      // already closed
    }
    try {
      s.upstream.close(1001);
    } catch {
      // already closed
    }
  }
  for (const s of [...live]) {
    const early = detachEarly(s);
    if (early) early.messages.length = 0;
    s.closed = true;
    live.delete(s);
    try {
      s.client?.close(code, "service restart");
    } catch {
      // already closed
    }
    try {
      s.upstream.close(1001);
    } catch {
      // already closed
    }
  }
}

/** Side-count fallback while the store cannot answer. */
const sideFallback = new Map<string, number>();

/** The same two daily checks as the account and model routes. Returns a 429 answer, or undefined when the session may open. */
async function dailyRefusal(deps: GatewayDeps, app: { name: string; dailyTokens?: number; style: import("./types.ts").ApiStyle }): Promise<Response | undefined> {
  if (app.dailyTokens !== undefined) {
    let used = 0;
    try {
      used = await deps.store.usageSince(app.name, dayStartIct(deps.now()));
    } catch {
      deps.metrics.failOpen(app.name, "cap_check_failed");
    }
    if (used >= app.dailyTokens) {
      deps.metrics.rejection(app.name, "daily_cap");
      return providerError(app.style, 429, "daily token cap reached", "daily_cap");
    }
  }
  const limit = deps.sideDailyLimit ?? sideDailyLimitFromEnv();
  if (limit !== undefined) {
    const day = new Date(dayStartIct(deps.now()).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    let n: number | undefined;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5_000);
    try {
      n = await deps.store.bumpSideCount(app.name, day, ctl.signal);
      deps.sideCountHealth?.(true);
    } catch {
      n = undefined;
    } finally {
      clearTimeout(timer);
    }
    if (n === undefined) {
      deps.metrics.failOpen(app.name, "side_count_failed");
      deps.sideCountHealth?.(false);
      n = fallbackCount(sideFallback, app.name, day);
    }
    if (n > limit) {
      deps.metrics.rejection(app.name, "daily_cap");
      return providerError(app.style, 429, "daily limit for list, search and speech calls reached", "side_daily_cap");
    }
  }
  return undefined;
}

/** Logs the end of a successful handshake: the server calls it after the client upgrade works. */
export function logRealtimeUpgrade(log: (line: string) => void, s: RealtimeSession | GeminiLiveSession, ok: boolean): void {
  const provider = s.kind === "gemini-live" ? "gemini" : s.provider;
  const app = s.kind === "gemini-live" ? s.app.name : s.app;
  const reason = s.kind === "gemini-live" ? "gemini:live" : s.route;
  log(JSON.stringify({ event: "request", app, provider, identity: s.identity, kind: "meta", status: ok ? "ok" : "rejected", http: ok ? 101 : 426, reason }));
}

export const REALTIME_CONNECT_TIMEOUT_MS = 15_000;

export function isWebSocketUpgrade(req: Request): boolean {
  return req.method === "GET" && (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

/** The client's offered subprotocols without any that carry a credential. */
function offeredProtocols(req: Request): string[] {
  const raw = req.headers.get("sec-websocket-protocol");
  if (!raw) return [];
  return raw.split(",").map((p) => p.trim()).filter((p) => p !== "" && !isCredentialSubprotocol(p));
}

function connectOnce(
  connect: ConnectUpstream,
  url: string,
  headers: Record<string, string>,
  protocols: string[],
  timeoutMs: number,
): Promise<{ ws: WebSocket; early: EarlyUpstreamState }> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = connect(url, headers, protocols);
    } catch (err) {
      const detail = sanitiseHandshakeDetail(err instanceof Error ? err.message : String(err));
      reject(new RealtimeHandshakeError("upstream_connect_threw", { ...(detail ? { detail } : {}) }));
      return;
    }
    ws.binaryType = "arraybuffer";
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const fail = (err: RealtimeHandshakeError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const early = attachEarlyUpstream(ws);
      resolve({ ws, early });
    };
    const onError = (e: Event): void => {
      const msg = errorMessageOf(e);
      const httpStatus = parseHandshakeHttpStatus(msg);
      const detail = sanitiseHandshakeDetail(msg);
      const reason = httpStatus !== undefined ? `upstream_http_${httpStatus}` : "upstream_refused";
      fail(new RealtimeHandshakeError(reason, { ...(httpStatus !== undefined ? { httpStatus } : {}), ...(detail ? { detail } : {}) }));
    };
    const onClose = (e: CloseEvent): void => {
      const detail = sanitiseHandshakeDetail(e.reason || undefined);
      fail(new RealtimeHandshakeError(`upstream_closed_${e.code}`, { ...(detail ? { detail } : {}) }));
    };
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // already closed
      }
      fail(new RealtimeHandshakeError("upstream_timeout"));
    }, timeoutMs);
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
    ws.addEventListener("close", onClose, { once: true });
  });
}

/**
 * Decides one request. `none`: not a realtime upgrade (the normal route handles it). `refused`: a ready answer (bad token,
 * no login, upstream refused). `upgrade`: the upstream socket is open and the server must accept the client socket.
 */
export async function prepareRealtime(
  req: Request,
  deps: GatewayDeps,
  log: (line: string) => void,
  opts: { connect?: ConnectUpstream; state?: AccountState; timeoutMs?: number; geminiLive?: GeminiLiveOptions } = {},
): Promise<RealtimePrep> {
  if (!isWebSocketUpgrade(req)) return { kind: "none" };
  const url = new URL(req.url);
  const slash = url.pathname.indexOf("/", 1);
  if (slash === -1) return { kind: "none" };
  const appName = decodeSegment(url.pathname.slice(1, slash));
  if (appName === "") return { kind: "none" };
  const rest = collapseSlashes(url.pathname.slice(slash));
  let app;
  try {
    app = await deps.store.getApp(appName);
  } catch {
    return { kind: "refused", res: providerError("openai", 502, "gateway store unavailable", "store_unavailable") };
  }
  if (!app) return { kind: "none" };

  if (app.provider === "gemini") {
    if (!isGeminiLivePath(rest)) return { kind: "none" };
    const style = app.style;
    const queryTokenRejected = queryCarriesToken(url.search);
    const subprotocolToken = extractSubprotocolToken(req);
    const token = queryTokenRejected ? undefined : (extractToken(req, app.name) ?? subprotocolToken);
    let valid = false;
    if (token) {
      try {
        valid = await verifyToken(deps.store, app.name, token, deps.now());
      } catch {
        return { kind: "refused", res: providerError(style, 502, "gateway store unavailable", "store_unavailable") };
      }
    }
    if (!valid) {
      deps.metrics.authFailure("bad-token", app.name);
      log(badTokenLogEntry({ req, app: app.name, provider: app.provider, path: rest || "/", queryTokenRejected, subprotocolToken }));
      return { kind: "refused", res: providerError(style, 401, "invalid or missing gateway token", "bad_token") };
    }
    const cliVerdict = validateOAuthRealtimeRequest(app.provider, req.headers.get("user-agent"));
    if (!cliVerdict.ok) {
      deps.metrics.blockedNonCli?.(app.provider, cliVerdict.reason);
      log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity: "-", kind: "meta", status: "rejected", http: 403, reason: `official_cli_required:${cliVerdict.reason}`, method: "GET", path: url.pathname }));
      return { kind: "refused", res: providerError(style, 403, cliVerdict.message, "official_cli_required") };
    }
    const capped = await dailyRefusal(deps, app);
    if (capped) {
      log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity: "-", kind: "meta", status: "rejected", http: 429, reason: "gemini:live", method: "GET", path: url.pathname }));
      return { kind: "refused", res: capped };
    }
    const protocols = offeredProtocols(req);
    const sessionKey = sessionKeyFromHeaders(req.headers);
    const client = clientFamily(req.headers.get("user-agent"));
    const project = validProjectLabel(req.headers.get(PROJECT_HEADER));
    return {
      kind: "upgrade",
      session: createGeminiLiveSession(app, deps, log, {
        ...opts.geminiLive,
        ledger: opts.geminiLive?.ledger ?? deps.ledger,
        now: opts.geminiLive?.now ?? deps.now,
        ...(sessionKey ? { sessionKey } : {}),
        ...(client ? { clientFamily: client } : {}),
        ...(project ? { project } : {}),
      }),
      protocol: protocols[0],
    };
  }

  if (app.provider !== "basalt" && app.provider !== "claude" && app.provider !== "codex" && app.provider !== "grok") return { kind: "none" };
  const target = realtimeSocketUrl(app.provider, rest);
  if (!target) return { kind: "none" };
  const isClaudeWebrtc = app.provider === "claude" && isClaudeVoiceWebrtcPath(target);
  const isClaudeTts = app.provider === "claude" && target.endsWith("/api/ws/text_to_speech/text_stream");
  const route =
    app.provider === "basalt"
      ? "basalt:personaplex"
      : app.provider === "grok"
        ? `grok:${target.slice(target.lastIndexOf("/") + 1)}`
        : app.provider === "claude"
          ? `claude:${isClaudeWebrtc ? "voice" : isClaudeTts ? "tts" : "stt"}`
          : "codex:realtime";
  const style = app.style;
  const queryTokenRejected = queryCarriesToken(url.search);
  const subprotocolToken = extractSubprotocolToken(req);
  const token = queryTokenRejected ? undefined : (extractToken(req, app.name) ?? subprotocolToken);
  let valid = false;
  if (token) {
    try {
      valid = await verifyToken(deps.store, app.name, token, deps.now());
    } catch {
      return { kind: "refused", res: providerError(style, 502, "gateway store unavailable", "store_unavailable") };
    }
  }
  if (!valid) {
    deps.metrics.authFailure("bad-token", app.name);
    log(badTokenLogEntry({ req, app: app.name, provider: app.provider, path: rest || "/", queryTokenRejected, subprotocolToken }));
    return { kind: "refused", res: providerError(style, 401, "invalid or missing gateway token", "bad_token") };
  }
  const cliVerdict = validateOAuthRealtimeRequest(app.provider, req.headers.get("user-agent"));
  if (!cliVerdict.ok) {
    deps.metrics.blockedNonCli?.(app.provider, cliVerdict.reason);
    log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity: "-", kind: "meta", status: "rejected", http: 403, reason: `official_cli_required:${cliVerdict.reason}`, method: "GET", path: url.pathname }));
    return { kind: "refused", res: providerError(style, 403, cliVerdict.message, "official_cli_required") };
  }
  const capped = await dailyRefusal(deps, app);
  const done = (status: number, identity: string, reason: string, diag?: { upstreamStatus?: number; diagReason?: string; detail?: string; orgResolved?: boolean }): void => {
    log(JSON.stringify({
      event: "request",
      app: app.name,
      provider: app.provider,
      identity,
      kind: "meta",
      status: status < 400 ? "ok" : "rejected",
      http: status,
      reason,
      ...(status >= 400 ? { method: "GET", path: url.pathname } : {}),
      ...(diag?.upstreamStatus !== undefined ? { upstreamStatus: diag.upstreamStatus } : {}),
      ...(diag?.diagReason ? { diagReason: diag.diagReason } : {}),
      ...(diag?.detail ? { detail: diag.detail } : {}),
      ...(diag?.orgResolved === false ? { orgResolved: false } : {}),
    }));
  };
  if (capped) {
    done(429, "-", route);
    return { kind: "refused", res: capped };
  }
  const state = opts.state ?? newAccountState();
  const ctrl = new AbortController();
  const areq = { app, deps, state, op: "forward" as const, method: "GET", url: target, search: "", headers: req.headers, body: undefined, style, signal: ctrl.signal };
  let members: string[];
  if (app.provider === "basalt") {
    members = [BASALT_CLUSTER_IDENTITY];
  } else {
    try {
      members = await chooseAccountMembers(areq);
    } catch {
      done(502, "-", route, { diagReason: "member_lookup_failed" });
      return { kind: "refused", res: providerError(style, 502, "the realtime request to the provider failed", "realtime_failed") };
    }
    if (members.length === 0) {
      done(409, "-", route, { diagReason: "no_login" });
      return { kind: "refused", res: providerError(style, 409, "no login is available for this app", "no_login") };
    }
  }
  const adapter = adapterFor(app.provider);
  const connect = opts.connect ?? defaultConnect;
  const timeoutMs = opts.timeoutMs ?? REALTIME_CONNECT_TIMEOUT_MS;
  const protocols = offeredProtocols(req);
  const upstreamUrl = target + url.search;
  const isBareClaudeWebrtc = app.provider === "claude" && target.endsWith("/api/ws/voice/webrtc");
  const prefetchedCreds = new Map<string, ProviderCredential>();
  let orderedMembers = members;
  if (app.provider === "claude" && members.length > 1) {
    const scopeChecks = await Promise.all(
      members.map(async (member) => {
        let scopes: readonly string[] | undefined;
        if (typeof deps.creds.scopesOf === "function") {
          scopes = await deps.creds.scopesOf(app.provider, member).catch(() => undefined);
        } else {
          const cred = await deps.creds.get(app.provider, member).catch(() => undefined);
          if (cred) prefetchedCreds.set(member, cred);
          scopes = cred?.scopes;
        }
        return { member, hasVoiceScope: scopes?.includes(CLAUDE_VOICE_SCOPE) === true };
      }),
    );
    const withVoiceScope: string[] = [];
    const withoutVoiceScope: string[] = [];
    for (const entry of scopeChecks) {
      if (entry.hasVoiceScope) withVoiceScope.push(entry.member);
      else withoutVoiceScope.push(entry.member);
    }
    if (withVoiceScope.length > 0) {
      orderedMembers = [...withVoiceScope, ...withoutVoiceScope];
    }
  }
  const candidates = orderedMembers.slice(0, MAX_REALTIME_FAILOVER_MEMBERS);
  const queryModel = url.searchParams.get("model")?.trim() || undefined;
  const sessionKey = sessionKeyFromHeaders(req.headers);
  const client = clientFamily(req.headers.get("user-agent"));
  const project = validProjectLabel(req.headers.get(PROJECT_HEADER));

  let lastMember = candidates[0]!;
  let lastErr: unknown;
  let lastOrgResolved: boolean | undefined;
  let allCredErrors = true;

  for (let i = 0; i < candidates.length; i++) {
    const member = candidates[i]!;
    lastMember = member;
    const hasNext = i + 1 < candidates.length;
    let cred: ProviderCredential;
    if (app.provider === "basalt") {
      cred = { identity: member, accessToken: "" };
    } else {
      const prefetched = prefetchedCreds.get(member);
      if (prefetched) {
        cred = prefetched;
      } else {
        try {
          cred = await deps.creds.get(app.provider, member);
        } catch (err) {
          lastErr = err;
          if (!(err instanceof GatewayCredentialError)) allCredErrors = false;
          log(JSON.stringify({
            event: "realtime_handshake_failed",
            app: app.name,
            provider: app.provider,
            identity: member,
            ...(app.provider === "claude" ? { hasVoiceScope: null } : {}),
            reason: err instanceof GatewayCredentialError ? `credential:${err.code}` : "credential_error",
            action: hasNext ? "failover" : "abort",
          }));
          if (hasNext) continue;
          break;
        }
      }
    }
    let lastDialedUrl = upstreamUrl;
    let orgResolved: boolean | undefined;
    const dial = async (c: ProviderCredential): Promise<{ ws: WebSocket; early: EarlyUpstreamState }> => {
      let candidateUrls: string[] = [upstreamUrl];
      if (isBareClaudeWebrtc) {
        const baseHeaders = realtimeUpstreamHeaders(adapter, c, req.headers, upstreamUrl);
        const orgUuid = await resolveClaudeOrganizationUuid(member, c, baseHeaders, deps.fetch);
        if (orgUuid) {
          orgResolved = true;
          lastOrgResolved = true;
          const wsOrigin = target.slice(0, -"/api/ws/voice/webrtc".length);
          const encodedOrg = encodeURIComponent(orgUuid);
          candidateUrls = [
            `${wsOrigin}/api/ws/voice/webrtc/app/organizations/${encodedOrg}/agent_chat${url.search}`,
            `${wsOrigin}/api/ws/voice/webrtc/organizations/${encodedOrg}${url.search}`,
            `${wsOrigin}/api/ws/voice/webrtc/app/organizations/${encodedOrg}${url.search}`,
          ];
        } else {
          orgResolved = false;
          lastOrgResolved = false;
          log(JSON.stringify({
            event: "realtime_org_unresolved",
            app: app.name,
            provider: app.provider,
            identity: member,
            orgResolved: false,
          }));
        }
      }
      let lastCandidateErr: unknown;
      for (let j = 0; j < candidateUrls.length; j++) {
        const candidateUrl = candidateUrls[j]!;
        lastDialedUrl = candidateUrl;
        const headers = realtimeUpstreamHeaders(adapter, c, req.headers, candidateUrl);
        try {
          return await connectOnce(connect, candidateUrl, headers, protocols, timeoutMs);
        } catch (err) {
          lastCandidateErr = err;
          const is404 = err instanceof RealtimeHandshakeError && err.httpStatus === 404;
          if (is404 && j + 1 < candidateUrls.length) {
            continue;
          }
          throw err;
        }
      }
      throw lastCandidateErr;
    };
    const claudeScopeField = (c: ProviderCredential | undefined): { hasVoiceScope: boolean | null } | Record<string, never> =>
      app.provider === "claude"
        ? { hasVoiceScope: c?.scopes ? c.scopes.includes(CLAUDE_VOICE_SCOPE) : null }
        : {};
    let activeCred: ProviderCredential = cred;
    let failureLogged = false;
    try {
      let connected: { ws: WebSocket; early: EarlyUpstreamState };
      try {
        connected = await dial(cred);
      } catch (err) {
        const is401 = err instanceof RealtimeHandshakeError && err.httpStatus === 401;
        if (is401 && adapter.refreshable) {
          log(JSON.stringify({
            event: "realtime_handshake_failed",
            app: app.name,
            provider: app.provider,
            identity: member,
            ...claudeScopeField(activeCred),
            ...(orgResolved === false ? { orgResolved: false } : {}),
            upstreamStatus: 401,
            reason: err.reason,
            ...(err.detail ? { detail: err.detail } : {}),
            action: "refresh",
          }));
          let refreshed: ProviderCredential | undefined;
          try {
            refreshed = await deps.creds.refreshAfter401(app.provider, member, cred.accessToken);
          } catch (refreshErr) {
            log(JSON.stringify({
              event: "realtime_handshake_failed",
              app: app.name,
              provider: app.provider,
              identity: member,
              ...claudeScopeField(activeCred),
              ...(orgResolved === false ? { orgResolved: false } : {}),
              upstreamStatus: 401,
              reason: refreshErr instanceof GatewayCredentialError ? `refresh:${refreshErr.code}` : "refresh_failed",
              action: hasNext ? "failover" : "abort",
            }));
            failureLogged = true;
            throw err;
          }
          activeCred = refreshed;
          connected = await dial(refreshed);
        } else {
          throw err;
        }
      }
      const { ws: upstream, early } = connected;
      const negotiated = upstream.protocol
        ? (!isCredentialSubprotocol(upstream.protocol) ? upstream.protocol : undefined)
        : (protocols[0] ??
          (app.provider === "basalt"
            ? clientSecretSubprotocol(req, "personaplex-client-secret")
            : app.provider === "claude"
              ? clientSecretSubprotocol(req, "claude-client-secret")
              : undefined));
      const session: RealtimeSession = {
        kind: "realtime",
        upstream,
        app: app.name,
        provider: app.provider,
        route,
        identity: member,
        closed: false,
        early,
        ledger: deps.ledger,
        metrics: deps.metrics,
        now: deps.now,
        log,
        ...(queryModel ? { model: queryModel } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(client ? { clientFamily: client } : {}),
        ...(project ? { project } : {}),
      };
      pending.add(session);
      return {
        kind: "upgrade",
        session,
        protocol: negotiated,
      };
    } catch (err) {
      allCredErrors = false;
      let effectiveErr: unknown = err;
      if (
        app.provider === "claude" &&
        connect === defaultConnect &&
        err instanceof RealtimeHandshakeError &&
        err.httpStatus === 403
      ) {
        const probeDetail = await probeClaude403Detail(
          lastDialedUrl,
          realtimeUpstreamHeaders(adapter, activeCred, req.headers, lastDialedUrl),
        );
        if (probeDetail) {
          const combinedDetail = err.detail ? `${err.detail} (${probeDetail})` : probeDetail;
          effectiveErr = new RealtimeHandshakeError(err.reason, {
            httpStatus: err.httpStatus,
            detail: sanitiseHandshakeDetail(combinedDetail) ?? probeDetail,
          });
        }
      }
      lastErr = effectiveErr;
      if (!failureLogged) {
        const hs = effectiveErr instanceof RealtimeHandshakeError ? effectiveErr : undefined;
        log(JSON.stringify({
          event: "realtime_handshake_failed",
          app: app.name,
          provider: app.provider,
          identity: member,
          ...claudeScopeField(activeCred),
          ...(orgResolved === false ? { orgResolved: false } : {}),
          ...(hs?.httpStatus !== undefined ? { upstreamStatus: hs.httpStatus } : {}),
          reason: hs?.reason ?? "upstream_error",
          ...(hs?.detail ? { detail: hs.detail } : {}),
          action: hasNext ? "failover" : "abort",
        }));
      }
      if (hasNext) continue;
    }
  }

  const code = allCredErrors && lastErr instanceof GatewayCredentialError ? 409 : 502;
  const hs = lastErr instanceof RealtimeHandshakeError ? lastErr : undefined;
  done(code, lastMember, route, hs ? { ...(hs.httpStatus !== undefined ? { upstreamStatus: hs.httpStatus } : {}), diagReason: hs.reason, ...(hs.detail ? { detail: hs.detail } : {}), ...(lastOrgResolved === false ? { orgResolved: false } : {}) } : (lastOrgResolved === false ? { orgResolved: false } : undefined));
  return {
    kind: "refused",
    res: code === 409
      ? providerError(style, 409, "no login is available for this app", "no_login")
      : providerError(style, 502, "the realtime connection to the provider failed", "realtime_failed"),
  };
}

/** The server's websocket handlers for a relayed socket. `ws` is Bun's server socket; its `data` is the session. */
export interface RelaySocket {
  data: RealtimeSession;
  send(data: string | ArrayBuffer | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
}

const closeCode = (code: number): number => (code === 1000 || code === 1001 || code === 1012 || code === 1013 || (code >= 3000 && code <= 4999) ? code : 1011);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);

const nonEmptyString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/**
 * Passively inspects an upstream Claude voice text frame for model updates (`session_server_initialized`, `message_sse`)
 * and Anthropic token usage (`message_sse`). Never logs or stores any audio or transcript content.
 */
function observeClaudeRealtimeFrame(s: RealtimeSession, text: string): void {
  if (!text.includes('"message_sse"') && !text.includes('"session_server_initialized"')) return;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObj(parsed) || typeof parsed.type !== "string") return;
    if (parsed.type === "session_server_initialized") {
      const model =
        nonEmptyString(parsed.voice_model) ??
        nonEmptyString(parsed.model) ??
        (isObj(parsed.session) ? (nonEmptyString(parsed.session.voice_model) ?? nonEmptyString(parsed.session.model)) : undefined) ??
        (isObj(parsed.config) ? (nonEmptyString(parsed.config.voice_model) ?? nonEmptyString(parsed.config.model)) : undefined);
      if (model) s.model = model;
      const lvl = extractThoughtLevelFromObject(s.provider, parsed) ?? (isObj(parsed.session) ? extractThoughtLevelFromObject(s.provider, parsed.session) : undefined) ?? (isObj(parsed.config) ? extractThoughtLevelFromObject(s.provider, parsed.config) : undefined);
      if (lvl) s.thoughtLevel = lvl;
      return;
    }
    if (parsed.type !== "message_sse") return;
    let payload: Record<string, unknown> = parsed;
    if (isObj(parsed.data)) {
      payload = parsed.data;
    } else if (typeof parsed.data === "string" && parsed.data.trimStart().startsWith("{")) {
      const inner: unknown = JSON.parse(parsed.data);
      if (isObj(inner)) payload = inner;
    } else if (isObj(parsed.event)) {
      payload = parsed.event;
    }
    const msg = isObj(payload.message) ? payload.message : undefined;
    const frameModel =
      nonEmptyString(payload.voice_model) ??
      nonEmptyString(payload.model) ??
      (msg ? nonEmptyString(msg.model) : undefined) ??
      nonEmptyString(parsed.voice_model) ??
      nonEmptyString(parsed.model);
    if (frameModel) s.model = frameModel;
    if (!s.ledger) return;
    const usage = isObj(payload.usage)
      ? payload.usage
      : msg && isObj(msg.usage)
        ? msg.usage
        : isObj(parsed.usage)
          ? parsed.usage
          : undefined;
    if (!usage) return;
    const rawIn = nonNegInt(usage.input_tokens);
    const rawOut = nonNegInt(usage.output_tokens);
    const rawCacheRead = nonNegInt(usage.cache_read_input_tokens);
    const rawCacheWrite = nonNegInt(usage.cache_creation_input_tokens);
    const rawCacheWrite1h = isObj(usage.cache_creation) ? nonNegInt(usage.cache_creation.ephemeral_1h_input_tokens) : undefined;
    if (rawIn === undefined && rawOut === undefined && rawCacheRead === undefined && rawCacheWrite === undefined && rawCacheWrite1h === undefined) return;
    const inputTokens = rawIn ?? 0;
    const outputTokens = rawOut ?? 0;
    const cacheReadTokens = rawCacheRead ?? 0;
    const cacheWrite1hTokens = rawCacheWrite1h !== undefined && rawCacheWrite1h > 0 ? rawCacheWrite1h : undefined;
    const cacheWriteTokens = Math.max(rawCacheWrite ?? 0, cacheWrite1hTokens ?? 0);
    const turnModel = frameModel ?? s.model;
    const resolvedThoughtLevel: ThoughtLevel =
      extractThoughtLevelFromObject(s.provider, payload) ??
      (msg ? extractThoughtLevelFromObject(s.provider, msg) : undefined) ??
      s.thoughtLevel ??
      splitModelThoughtLevel(turnModel).thoughtLevel ??
      "none";
    const cost = estimateCostWarn(
      s.provider,
      {
        ...(turnModel ? { model: turnModel } : {}),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
      },
      s.log,
    );
    const rawStop =
      nonEmptyString(payload.stop_reason) ??
      (isObj(payload.delta) ? nonEmptyString(payload.delta.stop_reason) : undefined) ??
      (msg ? nonEmptyString(msg.stop_reason) : undefined);
    const stopReason = rawStop?.slice(0, 64);
    s.ledger.push({
      ts: (s.now ? s.now() : new Date()).toISOString(),
      app: s.app,
      provider: s.provider,
      identity: s.identity,
      ...(turnModel ? { model: turnModel } : {}),
      thoughtLevel: resolvedThoughtLevel,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
      ...(cost !== undefined ? { estCostUsd: cost } : {}),
      status: "ok",
      httpStatus: 200,
      latencyMs: 0,
      streamed: true,
      ...(s.sessionKey ? { sessionKey: s.sessionKey } : {}),
      ...(s.clientFamily ? { client: s.clientFamily } : {}),
      ...(s.project ? { project: s.project } : {}),
      ...(stopReason ? { stopReason } : {}),
      routeKind: "model",
    });
    s.metrics?.request({
      app: s.app,
      provider: s.provider,
      identity: s.identity,
      status: "ok",
      httpStatus: 200,
      ...(turnModel ? { model: turnModel } : {}),
      thoughtLevel: resolvedThoughtLevel,
      tokens: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
      },
    });
  } catch {
    // Passive metering must never disrupt frame relay.
  }
}

/**
 * Passively inspects an upstream realtime text frame for model updates (`session.created`, `session.updated`)
 * and completed response token usage (`response.done`), or Claude voice `session_server_initialized` / `message_sse` frames.
 * Never logs or stores any audio or transcript content.
 */
function observeRealtimeFrame(s: RealtimeSession, text: string): void {
  if (s.provider === "basalt") return;
  if (s.provider === "claude") {
    observeClaudeRealtimeFrame(s, text);
    return;
  }
  if (!text.includes('"response.done"') && !text.includes('"session.created"') && !text.includes('"session.updated"')) return;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObj(parsed) || typeof parsed.type !== "string") return;
    if (parsed.type === "session.created" || parsed.type === "session.updated") {
      if (isObj(parsed.session)) {
        if (typeof parsed.session.model === "string" && parsed.session.model.trim() !== "") {
          s.model = parsed.session.model.trim();
        }
        const lvl = extractThoughtLevelFromObject(s.provider, parsed.session);
        if (lvl) s.thoughtLevel = lvl;
      }
      return;
    }
    if (parsed.type !== "response.done" || !s.ledger || !isObj(parsed.response)) return;
    const resp = parsed.response;
    const usage = isObj(resp.usage) ? resp.usage : undefined;
    if (!usage) return;
    const rawIn = nonNegInt(usage.input_tokens);
    const rawOut = nonNegInt(usage.output_tokens);
    if (rawIn === undefined && rawOut === undefined) return;
    const cachedRaw =
      (isObj(usage.input_token_details) ? nonNegInt(usage.input_token_details.cached_tokens) : undefined) ??
      (isObj(usage.input_tokens_details) ? nonNegInt(usage.input_tokens_details.cached_tokens) : undefined) ??
      0;
    const totalIn = rawIn ?? 0;
    const cacheReadTokens = Math.min(cachedRaw, totalIn);
    const inputTokens = totalIn - cacheReadTokens;
    const outputTokens = rawOut ?? 0;
    const turnModel = typeof resp.model === "string" && resp.model.trim() !== "" ? resp.model.trim() : s.model;
    const resolvedThoughtLevel: ThoughtLevel =
      extractThoughtLevelFromObject(s.provider, resp) ??
      s.thoughtLevel ??
      splitModelThoughtLevel(turnModel).thoughtLevel ??
      "none";
    const cost = estimateCostWarn(s.provider, { ...(turnModel ? { model: turnModel } : {}), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 }, s.log);
    const stopReason = typeof resp.status === "string" && resp.status.trim() !== "" ? resp.status.trim().slice(0, 64) : undefined;
    const turnStatus = stopReason === "failed" ? "upstream_error" : "ok";
    s.ledger.push({
      ts: (s.now ? s.now() : new Date()).toISOString(),
      app: s.app,
      provider: s.provider,
      identity: s.identity,
      ...(turnModel ? { model: turnModel } : {}),
      thoughtLevel: resolvedThoughtLevel,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      ...(cost !== undefined ? { estCostUsd: cost } : {}),
      status: turnStatus,
      httpStatus: 200,
      latencyMs: 0,
      streamed: true,
      ...(s.sessionKey ? { sessionKey: s.sessionKey } : {}),
      ...(s.clientFamily ? { client: s.clientFamily } : {}),
      ...(s.project ? { project: s.project } : {}),
      ...(stopReason ? { stopReason } : {}),
      routeKind: "model",
    });
    s.metrics?.request({
      app: s.app,
      provider: s.provider,
      identity: s.identity,
      status: turnStatus,
      httpStatus: 200,
      ...(turnModel ? { model: turnModel } : {}),
      thoughtLevel: resolvedThoughtLevel,
      tokens: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
    });
  } catch {
    // Passive metering must never disrupt frame relay.
  }
}

/** Wires the upstream socket to the client socket once the client socket is open. */
export function relayOpen(ws: RelaySocket): void {
  const s = ws.data;
  s.client = ws;
  pending.delete(s);
  const early = detachEarly(s);
  if (draining) {
    if (early) early.messages.length = 0;
    s.closed = true;
    try {
      ws.close(1012, "service restart");
    } catch {
      // already closed
    }
    try {
      s.upstream.close(1001);
    } catch {
      // already closed
    }
    return;
  }
  if (early) {
    const buffered = early.messages.splice(0);
    for (const frame of buffered) {
      if (s.closed) break;
      try {
        ws.send(frame);
      } catch {
        // the client socket is gone: its close handler ends the upstream
      }
      if (typeof frame === "string") observeRealtimeFrame(s, frame);
    }
    if (early.closedCode !== undefined || early.errored) {
      s.closed = true;
      try {
        ws.close(early.closedCode !== undefined ? closeCode(early.closedCode) : 1011, "");
      } catch {
        // already closed
      }
      return;
    }
  }
  if (s.closed) return;
  live.add(s);
  s.upstream.addEventListener("message", (e: MessageEvent) => {
    if (s.closed) return;
    try {
      ws.send(e.data as string | ArrayBuffer);
    } catch {
      // the client socket is gone: its close handler ends the upstream
    }
    if (typeof e.data === "string") observeRealtimeFrame(s, e.data);
  });
  s.upstream.addEventListener("close", (e: CloseEvent) => {
    if (s.closed) return;
    s.closed = true;
    live.delete(s);
    try {
      ws.close(closeCode(e.code), "");
    } catch {
      // already closed
    }
  });
  s.upstream.addEventListener("error", () => {
    if (s.closed) return;
    s.closed = true;
    live.delete(s);
    try {
      ws.close(1011, "");
    } catch {
      // already closed
    }
  });
}

export function relayMessage(ws: RelaySocket, data: string | Buffer | ArrayBuffer | Uint8Array): void {
  const s = ws.data;
  if (s.closed || s.upstream.readyState !== WebSocket.OPEN) return;
  try {
    s.upstream.send(data as string | ArrayBuffer | Uint8Array);
  } catch {
    // the upstream is closing: its close event ends the client socket
  }
}

export function relayClose(ws: RelaySocket, code?: number): void {
  const s = ws.data;
  pending.delete(s);
  const early = detachEarly(s);
  if (early) early.messages.length = 0;
  live.delete(s);
  if (s.closed) return;
  s.closed = true;
  try {
    s.upstream.close(code !== undefined ? closeCode(code) : 1000);
  } catch {
    // already closed
  }
}
