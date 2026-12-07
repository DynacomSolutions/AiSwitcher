/**
 * Websocket proxy for the ChatGPT realtime (voice) routes of a codex app.
 *
 * The gateway strips `upgrade` and `connection` from every proxied request, so a realtime socket could never pass. This module
 * handles ONE case: a `GET` with `Upgrade: websocket` on an app route that `realtimeSocketUrl` names. The gateway checks the app
 * token, picks the member login as an account call does (the pin, else the least-used allowed member), opens the upstream socket
 * with the member's own login and `chatgpt-account-id`, and only then accepts the client socket. Frames are relayed unchanged in
 * both directions. The app token and the member token never cross: the client's credential headers are replaced as for any other
 * forward. No audio or text is read, stored or logged. One `request` log line (method, path, status) is written at the upgrade.
 * The exact upstream path is not proven against the live ChatGPT host (docs/agents/gateway.md, "Realtime websocket").
 */
import { chooseAccountMember, newAccountState, type AccountState } from "./account.ts";
import { adapterFor } from "./providers/index.ts";
import { decodeSegment, upstreamHeaders, queryCarriesToken, type GatewayDeps } from "./app.ts";
import { dayStartIct } from "./caps.ts";
import { fallbackCount } from "./side-count.ts";
import { extractToken } from "./auth.ts";
import { providerError } from "./errors.ts";
import { collapseSlashes, realtimeSocketUrl, sideDailyLimitFromEnv } from "./routes.ts";
import { parseToken, verifyToken } from "./tokens.ts";
import { GatewayCredentialError } from "./credentials.ts";
import {
  closeAllGeminiLive,
  createGeminiLiveSession,
  resetGeminiLiveDrain,
  type GeminiLiveOptions,
  type GeminiLiveSession,
} from "./gemini-live-bridge.ts";
import { isGeminiLivePath } from "./gemini-surface.ts";

/** What the server keeps per relayed socket (`ws.data`). */
export interface RealtimeSession {
  kind: "realtime";
  upstream: WebSocket;
  app: string;
  identity: string;
  /** True once either side has closed: no further frame is relayed. */
  closed: boolean;
  /** The client socket, set when it opens. The drain closes it with 1012. */
  client?: RelaySocket;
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

/** Live relay sessions. The drain closes them (they are not pending requests, so `waitIdle` never sees them). */
const live = new Set<RealtimeSession>();
/** Set when a drain starts: a relay that opens after that is closed at once (it would block `server.stop`). */
let draining = false;
/** Test hook: a new gateway in the same process starts without the flag of an earlier one. */
export function resetRealtimeDrain(): void {
  draining = false;
  resetGeminiLiveDrain();
}
export const liveRealtimeCount = (): number => live.size;

/** Closes every relay at the start of a drain: the client with 1012 (it reconnects to another replica), the upstream with 1001. */
export function closeAllRealtime(code = 1012): void {
  draining = true;
  closeAllGeminiLive(code);
  for (const s of [...live]) {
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
  const provider = s.kind === "gemini-live" ? "gemini" : "codex";
  const app = s.kind === "gemini-live" ? s.app.name : s.app;
  const reason = s.kind === "gemini-live" ? "gemini:live" : "codex:realtime";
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
  return raw
    .split(",")
    .map((p) => p.trim())
    .filter(
      (p) =>
        p !== "" &&
        !/^openai-insecure-api-key\./i.test(p) &&
        !/^gemini-api-key\./i.test(p) &&
        parseToken(p) === undefined &&
        !p.toLowerCase().includes("aisg_"),
    );
}

/** Extracts a gateway token from standard headers or `Sec-WebSocket-Protocol` (`aisg_...` or `gemini-api-key.<token>`). Never query string. */
function extractWebSocketToken(req: Request, app: string): string | undefined {
  const fromHeader = extractToken(req, app);
  if (fromHeader) return fromHeader;
  const raw = req.headers.get("sec-websocket-protocol");
  if (!raw) return undefined;
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (!p) continue;
    if (parseToken(p) !== undefined) return p;
    const m = /^gemini-api-key\.(.+)$/i.exec(p);
    if (m && parseToken(m[1]!) !== undefined) return m[1]!;
  }
  return undefined;
}

function connectOnce(connect: ConnectUpstream, url: string, headers: Record<string, string>, protocols: string[], timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = connect(url, headers, protocols);
    } catch (err) {
      reject(err);
      return;
    }
    ws.binaryType = "arraybuffer";
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // already closed
      }
      reject(new Error("upstream websocket timed out"));
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(ws);
    }, { once: true });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("upstream websocket refused"));
    }, { once: true });
    ws.addEventListener("close", () => {
      clearTimeout(timer);
      reject(new Error("upstream websocket closed"));
    }, { once: true });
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
    const token = queryCarriesToken(url.search) ? undefined : extractWebSocketToken(req, app.name);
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
      return { kind: "refused", res: providerError(style, 401, "invalid or missing gateway token", "bad_token") };
    }
    const capped = await dailyRefusal(deps, app);
    if (capped) {
      log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity: "-", kind: "meta", status: "rejected", http: 429, reason: "gemini:live", method: "GET", path: url.pathname }));
      return { kind: "refused", res: capped };
    }
    const protocols = offeredProtocols(req);
    return {
      kind: "upgrade",
      session: createGeminiLiveSession(app, deps, log, opts.geminiLive),
      protocol: protocols[0],
    };
  }

  if (app.provider !== "codex") return { kind: "none" };
  const target = realtimeSocketUrl(app.provider, rest);
  if (!target) return { kind: "none" };
  const style = app.style;
  const token = queryCarriesToken(url.search) ? undefined : extractToken(req, app.name);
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
    return { kind: "refused", res: providerError(style, 401, "invalid or missing gateway token", "bad_token") };
  }
  const capped = await dailyRefusal(deps, app);
  const done = (status: number, identity: string, reason: string): void => {
    log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity, kind: "meta", status: status < 400 ? "ok" : "rejected", http: status, reason, ...(status >= 400 ? { method: "GET", path: url.pathname } : {}) }));
  };
  if (capped) {
    done(429, "-", "codex:realtime");
    return { kind: "refused", res: capped };
  }
  const state = opts.state ?? newAccountState();
  const ctrl = new AbortController();
  const areq = { app, deps, state, op: "forward" as const, method: "GET", url: target, search: "", headers: req.headers, body: undefined, style, signal: ctrl.signal };
  let member: string | undefined;
  try {
    member = await chooseAccountMember(areq);
  } catch {
    done(502, "-", "codex:realtime");
    return { kind: "refused", res: providerError(style, 502, "the realtime request to the provider failed", "realtime_failed") };
  }
  if (!member) {
    done(409, "-", "codex:realtime");
    return { kind: "refused", res: providerError(style, 409, "no login is available for this app", "no_login") };
  }
  const protocols = offeredProtocols(req);
  try {
    const cred = await deps.creds.get(app.provider, member);
    const headers = upstreamHeaders(adapterFor(app.provider), cred, req.headers);
    for (const name of [...headers.keys()]) if (name.startsWith("sec-websocket-")) headers.delete(name);
    headers.delete("accept-encoding");
    const upstream = await connectOnce(opts.connect ?? defaultConnect, target + url.search, Object.fromEntries(headers.entries()), protocols, opts.timeoutMs ?? REALTIME_CONNECT_TIMEOUT_MS);
    return { kind: "upgrade", session: { kind: "realtime", upstream, app: app.name, identity: member, closed: false }, protocol: upstream.protocol || undefined };
  } catch (err) {
    const code = err instanceof GatewayCredentialError ? 409 : 502;
    done(code, member, "codex:realtime");
    return { kind: "refused", res: code === 409 ? providerError(style, 409, "no login is available for this app", "no_login") : providerError(style, 502, "the realtime connection to the provider failed", "realtime_failed") };
  }
}

/** The server's websocket handlers for a relayed socket. `ws` is Bun's server socket; its `data` is the session. */
export interface RelaySocket {
  data: RealtimeSession;
  send(data: string | ArrayBuffer | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
}

const closeCode = (code: number): number => (code === 1000 || code === 1001 || code === 1012 || code === 1013 || (code >= 3000 && code <= 4999) ? code : 1011);

/** Wires the upstream socket to the client socket once the client socket is open. */
export function relayOpen(ws: RelaySocket): void {
  const s = ws.data;
  s.client = ws;
  if (draining) {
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
  live.add(s);
  s.upstream.addEventListener("message", (e: MessageEvent) => {
    if (s.closed) return;
    try {
      ws.send(e.data as string | ArrayBuffer);
    } catch {
      // the client socket is gone: its close handler ends the upstream
    }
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
    s.upstream.send(data as string);
  } catch {
    // the upstream is closing: its close event ends the client socket
  }
}

export function relayClose(ws: RelaySocket, code?: number): void {
  const s = ws.data;
  live.delete(s);
  if (s.closed) return;
  s.closed = true;
  try {
    s.upstream.close(code !== undefined ? closeCode(code) : 1000);
  } catch {
    // already closed
  }
}
