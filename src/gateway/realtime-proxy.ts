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
import { upstreamHeaders, queryCarriesToken, type GatewayDeps } from "./app.ts";
import { extractToken } from "./auth.ts";
import { providerError } from "./errors.ts";
import { collapseSlashes, realtimeSocketUrl } from "./routes.ts";
import { parseToken, verifyToken } from "./tokens.ts";
import { GatewayCredentialError } from "./credentials.ts";

/** What the server keeps per relayed socket (`ws.data`). */
export interface RealtimeSession {
  kind: "realtime";
  upstream: WebSocket;
  app: string;
  identity: string;
  /** Frames that arrive from the client before the upstream socket is open are never lost: the upstream is open before the upgrade. */
  closed: boolean;
}

export type RealtimePrep =
  | { kind: "none" }
  | { kind: "refused"; res: Response }
  | { kind: "upgrade"; session: RealtimeSession; protocol: string | undefined };

/** Opens the upstream socket. Replaced in tests; never given a token it can log. */
export type ConnectUpstream = (url: string, headers: Record<string, string>, protocols: string[]) => WebSocket;

const defaultConnect: ConnectUpstream = (url, headers, protocols) => {
  // Bun's WebSocket accepts request headers as an init option.
  const init = { headers, ...(protocols.length > 0 ? { protocols } : {}) } as unknown as string[];
  return new WebSocket(url, init as never);
};

export const REALTIME_CONNECT_TIMEOUT_MS = 15_000;

export function isWebSocketUpgrade(req: Request): boolean {
  return req.method === "GET" && (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

/** The client's offered subprotocols without any that carry a credential. */
function offeredProtocols(req: Request): string[] {
  const raw = req.headers.get("sec-websocket-protocol");
  if (!raw) return [];
  return raw.split(",").map((p) => p.trim()).filter((p) => p !== "" && !/^openai-insecure-api-key\./i.test(p) && parseToken(p) === undefined && !p.toLowerCase().includes("aisg_"));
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
  opts: { connect?: ConnectUpstream; state?: AccountState; timeoutMs?: number } = {},
): Promise<RealtimePrep> {
  if (!isWebSocketUpgrade(req)) return { kind: "none" };
  const url = new URL(req.url);
  const slash = url.pathname.indexOf("/", 1);
  if (slash === -1) return { kind: "none" };
  const appName = decodeURIComponent(url.pathname.slice(1, slash));
  const rest = collapseSlashes(url.pathname.slice(slash));
  let app;
  try {
    app = await deps.store.getApp(appName);
  } catch {
    return { kind: "refused", res: providerError("openai", 502, "gateway store unavailable", "store_unavailable") };
  }
  if (!app || app.provider !== "codex") return { kind: "none" };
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
  const done = (status: number, identity: string, reason: string): void => {
    log(JSON.stringify({ event: "request", app: app.name, provider: app.provider, identity, kind: "meta", status: status < 400 ? "ok" : "rejected", http: status, reason, ...(status >= 400 ? { method: "GET", path: url.pathname } : {}) }));
  };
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
    done(101, member, "codex:realtime");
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

const closeCode = (code: number): number => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1011);

/** Wires the upstream socket to the client socket once the client socket is open. */
export function relayOpen(ws: RelaySocket): void {
  const s = ws.data;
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
    try {
      ws.close(closeCode(e.code), "");
    } catch {
      // already closed
    }
  });
  s.upstream.addEventListener("error", () => {
    if (s.closed) return;
    s.closed = true;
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
  if (s.closed) return;
  s.closed = true;
  try {
    s.upstream.close(code !== undefined ? closeCode(code) : 1000);
  } catch {
    // already closed
  }
}
