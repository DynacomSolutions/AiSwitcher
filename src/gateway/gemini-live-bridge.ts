/**
 * Zero-dependency WebSocket-to-gRPC (HTTP/2) bridge for Gemini Live bidirectional voice.
 *
 * Accepts a standard Gemini Live WebSocket connection from a gateway app, translates
 * camelCase JSON frames into `google.gca.aicode.v1main` protobuf frames over HTTP/2 gRPC
 * to `https://aicode.googleapis.com/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent`
 * using the selected Gemini pool/pinned member's Antigravity OAuth token.
 */
import http2, { type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders } from "node:http2";
import type { GatewayDeps } from "./app.ts";
import { geminiUserAgent } from "./gemini-ua.ts";
import {
  decodeServerMessage,
  encodeClientMessage,
  encodeGrpcFrame,
  GrpcFrameSplitter,
} from "./gemini-live-proto.ts";
import { pickIdentity } from "./select.ts";
import type { GatewayApp } from "./types.ts";

export const GEMINI_LIVE_UPSTREAM_ORIGIN = "https://aicode.googleapis.com";
export const GEMINI_LIVE_GRPC_PATH = "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent";
export const GEMINI_LIVE_SETUP_TIMEOUT_MS = 15_000;
/** Short in-memory hold recorded on gRPC 8 RESOURCE_EXHAUSTED for Gemini Live only. */
export const GEMINI_LIVE_EXHAUSTED_HOLD_MS = 60_000;
/** Max buffered client frames while awaiting upstream `setupComplete`. */
export const GEMINI_LIVE_MAX_PENDING_FRAMES = 32;
/** Max buffered client frame bytes while awaiting upstream `setupComplete` (4 MiB). */
export const GEMINI_LIVE_MAX_PENDING_BYTES = 4 * 1024 * 1024;

/** gRPC canonical status codes used for pre-setupComplete failover decisions. */
const GRPC_OK = 0;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_RESOURCE_EXHAUSTED = 8;
const GRPC_UNAVAILABLE = 14;
const GRPC_UNAUTHENTICATED = 16;

export interface GeminiLiveOptions {
  /** Override upstream HTTP/2 origin (e.g. `http://127.0.0.1:<port>` in tests). */
  endpoint?: string;
  /** Override setupComplete timeout in milliseconds (default 15 s). */
  setupTimeoutMs?: number;
}

export interface GeminiLiveSocket {
  data: GeminiLiveSession;
  send(data: string | ArrayBuffer | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
}

export interface GeminiLiveSession {
  kind: "gemini-live";
  app: GatewayApp;
  deps: GatewayDeps;
  log: (line: string) => void;
  options: GeminiLiveOptions;
  /** Set once the client WebSocket opens. */
  client?: GeminiLiveSocket;
  /** Active HTTP/2 client connection. */
  h2Client?: ClientHttp2Session;
  /** Active HTTP/2 bidirectional gRPC stream. */
  h2Stream?: ClientHttp2Stream;
  /** Selected member identity once picked. */
  identity: string;
  /** Model name from the client's `setup` frame. */
  model: string;
  /** Epoch ms when the client WebSocket opened. */
  startedAtMs: number;
  /** Number of completed model turns (`serverContent.turnComplete`). */
  turns: number;
  /** Decoded PCM/audio bytes sent by client. */
  audioBytesIn: number;
  /** Decoded PCM/audio bytes received from upstream. */
  audioBytesOut: number;
  /** Lifecycle phase. */
  phase: "awaiting-setup" | "connecting" | "open" | "closed";
  /** Client messages received while waiting for `setupComplete`. */
  pendingClientFrames: Uint8Array[];
  /** Total byte length of buffered client frames while connecting. */
  pendingClientBytes: number;
  /** True once session summary has been logged. */
  logged: boolean;
  /** Active timeout handle while awaiting `setup` or `setupComplete`. */
  setupTimer?: ReturnType<typeof setTimeout>;
}

const liveSessions = new Set<GeminiLiveSession>();
const liveExhaustedHolds = new Map<string, number>();
let draining = false;

/** Test hook: resets drain state and live exhausted holds. */
export function resetGeminiLiveDrain(): void {
  draining = false;
  liveExhaustedHolds.clear();
}

export const liveGeminiCount = (): number => liveSessions.size;

/** Returns whether `member` currently has a live-only RESOURCE_EXHAUSTED hold. */
export function isGeminiLiveHeld(member: string, nowMs: number): boolean {
  const until = liveExhaustedHolds.get(member);
  if (until === undefined) return false;
  if (until <= nowMs) {
    liveExhaustedHolds.delete(member);
    return false;
  }
  return true;
}

function recordGeminiLiveHold(member: string, nowMs: number): void {
  liveExhaustedHolds.set(member, nowMs + GEMINI_LIVE_EXHAUSTED_HOLD_MS);
}

/** Closes every active Gemini Live session on SIGTERM drain (WS 1012 + clean HTTP/2 end). */
export function closeAllGeminiLive(code = 1012): void {
  draining = true;
  for (const s of [...liveSessions]) {
    closeSession(s, code, "service restart", "drained");
  }
}

function isClosed(s: GeminiLiveSession): boolean {
  return s.phase === "closed";
}

function isOpen(s: GeminiLiveSession): boolean {
  return s.phase === "open";
}

function isConnecting(s: GeminiLiveSession): boolean {
  return s.phase === "connecting";
}

function clearSetupTimer(s: GeminiLiveSession): void {
  if (s.setupTimer !== undefined) {
    clearTimeout(s.setupTimer);
    s.setupTimer = undefined;
  }
}

function teardownUpstream(s: GeminiLiveSession): void {
  const stream = s.h2Stream;
  const client = s.h2Client;
  s.h2Stream = undefined;
  s.h2Client = undefined;
  if (stream) {
    try {
      if (!stream.writableEnded) stream.end();
    } catch {
      // stream already ended
    }
    try {
      if (!stream.destroyed) stream.close();
    } catch {
      // already closed
    }
  }
  if (client) {
    try {
      if (!client.closed && !client.destroyed) client.close();
    } catch {
      // already closed
    }
  }
}

function logSessionMetadata(
  s: GeminiLiveSession,
  status: string,
  grpcStatus?: number,
  errorCategory?: string,
): void {
  if (s.logged) return;
  s.logged = true;
  const nowMs = s.deps.now().getTime();
  const durationMs = Math.max(0, nowMs - s.startedAtMs);
  s.log(
    JSON.stringify({
      event: "gemini_live",
      app: s.app.name,
      provider: "gemini",
      identity: s.identity,
      model: s.model,
      durationMs,
      turns: s.turns,
      audioBytesIn: s.audioBytesIn,
      audioBytesOut: s.audioBytesOut,
      status,
      ...(grpcStatus !== undefined ? { grpcStatus } : {}),
      ...(errorCategory ? { errorCategory } : {}),
    }),
  );
}

export type PermissionDeniedCategory = "scope" | "model" | "project" | "location" | "license" | "other";

/** Classifies a gRPC 7 PERMISSION_DENIED message into a safe non-secret category without logging raw text. */
export function classifyPermissionDenied(message: string): PermissionDeniedCategory {
  if (/\bscope\b|insufficient_scope|missing.*scope|oauth.*scope/i.test(message)) return "scope";
  if (/\bmodel\b|unsupported.*model|invalid.*model|model.*not.*found/i.test(message)) return "model";
  if (/\bproject\b|user.?project|billing|service.*disabled|api.*not.*enabled/i.test(message)) return "project";
  if (/\blocation\b|\bregion\b|geo|country/i.test(message)) return "location";
  if (/\blicense\b|monetization|entitlement|subscription|\btier\b/i.test(message)) return "license";
  return "other";
}

function closeSession(
  s: GeminiLiveSession,
  wsCode: number,
  wsReason: string,
  logStatus: string,
  grpcStatus?: number,
  errorCategory?: string,
): void {
  if (s.phase === "closed") return;
  s.phase = "closed";
  s.pendingClientFrames.length = 0;
  s.pendingClientBytes = 0;
  clearSetupTimer(s);
  liveSessions.delete(s);
  teardownUpstream(s);
  try {
    s.client?.close(wsCode, wsReason);
  } catch {
    // client already closed
  }
  logSessionMetadata(s, logStatus, grpcStatus, errorCategory);
}

function parseGrpcStatus(headers: IncomingHttpHeaders): number | undefined {
  const raw = headers["grpc-status"];
  if (raw === undefined) return undefined;
  const text = (Array.isArray(raw) ? raw[0] : String(raw))?.trim() ?? "";
  if (text === "") return undefined;
  const n = Number(text);
  return Number.isInteger(n) ? n : undefined;
}

function httpStatusToGrpc(httpStatus: number | undefined): number | undefined {
  if (httpStatus === undefined || httpStatus === 200) return undefined;
  if (httpStatus === 401) return GRPC_UNAUTHENTICATED;
  if (httpStatus === 403) return GRPC_PERMISSION_DENIED;
  if (httpStatus === 429) return GRPC_RESOURCE_EXHAUSTED;
  if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) return GRPC_UNAVAILABLE;
  return 2; // UNKNOWN
}

function wsCloseCodeForGrpc(grpcStatus: number | undefined): number {
  if (grpcStatus === undefined || grpcStatus === GRPC_OK) return 1000;
  if (grpcStatus === GRPC_PERMISSION_DENIED || grpcStatus === GRPC_UNAUTHENTICATED) return 1008;
  if (grpcStatus === GRPC_RESOURCE_EXHAUSTED || grpcStatus === GRPC_UNAVAILABLE) return 1013;
  return 1011;
}

export function createGeminiLiveSession(
  app: GatewayApp,
  deps: GatewayDeps,
  log: (line: string) => void,
  options: GeminiLiveOptions = {},
): GeminiLiveSession {
  return {
    kind: "gemini-live",
    app,
    deps,
    log,
    options,
    identity: "-",
    model: "-",
    startedAtMs: deps.now().getTime(),
    turns: 0,
    audioBytesIn: 0,
    audioBytesOut: 0,
    phase: "awaiting-setup",
    pendingClientFrames: [],
    pendingClientBytes: 0,
    logged: false,
  };
}

/** Called by Bun's WebSocket `open` handler for a Gemini Live session. */
export function geminiLiveOpen(ws: GeminiLiveSocket): void {
  const s = ws.data;
  s.client = ws;
  s.startedAtMs = s.deps.now().getTime();
  if (draining) {
    closeSession(s, 1012, "service restart", "drained");
    return;
  }
  liveSessions.add(s);
  const timeoutMs = s.options.setupTimeoutMs ?? GEMINI_LIVE_SETUP_TIMEOUT_MS;
  s.setupTimer = setTimeout(() => {
    if (s.phase === "awaiting-setup" || s.phase === "connecting") {
      closeSession(s, 1011, "setup timeout", "setup_timeout");
    }
  }, timeoutMs);
}

/** Called by Bun's WebSocket `message` handler for a Gemini Live session. */
export function geminiLiveMessage(ws: GeminiLiveSocket, data: string | Buffer | ArrayBuffer | Uint8Array): void {
  const s = ws.data;
  if (s.phase === "closed") return;

  const text = typeof data === "string"
    ? data
    : new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    closeSession(s, 1003, "invalid JSON", "invalid_json");
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    closeSession(s, 1003, "invalid message object", "invalid_json");
    return;
  }

  let encoded;
  try {
    encoded = encodeClientMessage(parsed as Record<string, unknown>);
  } catch {
    closeSession(s, 1003, "invalid live message", "encode_error");
    return;
  }
  s.audioBytesIn += encoded.audioBytesIn;
  const frame = encodeGrpcFrame(encoded.bytes);

  if (s.phase === "awaiting-setup") {
    if (encoded.kind !== "setup") {
      closeSession(s, 1008, "first message must be setup", "missing_setup");
      return;
    }
    const rawModel = encoded.model?.trim();
    const bareModel = rawModel ? rawModel.replace(/^models\//, "") : undefined;
    s.model = rawModel || "-";
    if (s.app.models && s.app.models.length > 0) {
      const allowed = new Set(s.app.models.map((m) => m.trim().replace(/^models\//, "")));
      if (!bareModel || !allowed.has(bareModel)) {
        s.deps.metrics.rejection(s.app.name, "model");
        closeSession(s, 1008, "model not allowed for this app", "model_not_allowed");
        return;
      }
    }
    s.phase = "connecting";
    void connectAndEstablish(s, frame).catch(() => {
      closeSession(s, 1011, "internal setup error", "internal_error");
    });
    return;
  }

  if (s.phase === "connecting") {
    if (
      s.pendingClientFrames.length >= GEMINI_LIVE_MAX_PENDING_FRAMES ||
      s.pendingClientBytes + frame.byteLength > GEMINI_LIVE_MAX_PENDING_BYTES
    ) {
      closeSession(s, 1009, "pending frame buffer exceeded", "buffer_overflow");
      return;
    }
    s.pendingClientFrames.push(frame);
    s.pendingClientBytes += frame.byteLength;
    return;
  }

  if (s.h2Stream && !s.h2Stream.writableEnded && !s.h2Stream.destroyed) {
    try {
      s.h2Stream.write(frame);
    } catch {
      closeSession(s, 1011, "upstream write failed", "upstream_write_error");
    }
  }
}

/** Called by Bun's WebSocket `close` handler for a Gemini Live session. */
export function geminiLiveClose(ws: GeminiLiveSocket, _code?: number): void {
  const s = ws.data;
  if (s.phase === "closed") return;
  s.phase = "closed";
  s.pendingClientFrames.length = 0;
  s.pendingClientBytes = 0;
  clearSetupTimer(s);
  liveSessions.delete(s);
  teardownUpstream(s);
  logSessionMetadata(s, "ok");
}

// --- Upstream HTTP/2 gRPC attempt + pre-setupComplete failover ---------------

type AttemptResult =
  | { kind: "established"; client: ClientHttp2Session; stream: ClientHttp2Stream; splitter: GrpcFrameSplitter }
  | { kind: "grpc-error"; grpcStatus: number; message: string }
  | { kind: "aborted" };

function attemptUpstreamStream(
  s: GeminiLiveSession,
  accessToken: string,
  setupFrame: Uint8Array,
  remainingTimeoutMs: number,
  projectId?: string,
): Promise<AttemptResult> {
  return new Promise((resolve) => {
    if (s.phase === "closed" || remainingTimeoutMs <= 0) {
      resolve({ kind: "aborted" });
      return;
    }

    const origin = s.options.endpoint ?? GEMINI_LIVE_UPSTREAM_ORIGIN;
    const splitter = new GrpcFrameSplitter();
    let settled = false;
    let established = false;
    let headerGrpcStatus: number | undefined;
    let headerHttpStatus: number | undefined;
    let headerMessage = "";
    const extraServerMessages: string[] = [];
    let client: ClientHttp2Session | undefined;
    let stream: ClientHttp2Stream | undefined;

    const finishError = (grpcStatus: number, message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(attemptTimer);
      if (stream) {
        try {
          if (!stream.destroyed) stream.close();
        } catch {
          // ignore
        }
        if (s.h2Stream === stream) s.h2Stream = undefined;
      }
      if (client) {
        try {
          if (!client.destroyed) client.destroy();
        } catch {
          // ignore
        }
        if (s.h2Client === client) s.h2Client = undefined;
      }
      resolve({ kind: "grpc-error", grpcStatus, message });
    };

    const attemptTimer = setTimeout(() => {
      finishError(GRPC_UNAVAILABLE, "setupComplete timeout");
    }, remainingTimeoutMs);

    try {
      client = http2.connect(origin);
    } catch (err) {
      finishError(GRPC_UNAVAILABLE, err instanceof Error ? err.message : "upstream connect failed");
      return;
    }
    s.h2Client = client;

    client.on("error", (err) => {
      if (!established) {
        finishError(GRPC_UNAVAILABLE, err.message);
      } else if (s.h2Client === client) {
        closeSession(s, 1011, "upstream connection error", "upstream_error", GRPC_UNAVAILABLE);
      }
    });

    try {
      const reqHeaders: http2.OutgoingHttpHeaders = {
        ":method": "POST",
        ":path": GEMINI_LIVE_GRPC_PATH,
        "content-type": "application/grpc",
        te: "trailers",
        authorization: `Bearer ${accessToken}`,
        "user-agent": geminiUserAgent("generation"),
      };
      const cleanProject = projectId?.trim();
      if (cleanProject) {
        reqHeaders["x-goog-user-project"] = cleanProject;
      }
      stream = client.request(reqHeaders);
    } catch (err) {
      finishError(GRPC_UNAVAILABLE, err instanceof Error ? err.message : "upstream request failed");
      return;
    }
    s.h2Stream = stream;

    stream.on("response", (headers) => {
      headerHttpStatus = typeof headers[":status"] === "number" ? headers[":status"] : Number(headers[":status"]);
      headerGrpcStatus = parseGrpcStatus(headers);
      const rawMsg = headers["grpc-message"];
      if (rawMsg !== undefined) headerMessage = Array.isArray(rawMsg) ? rawMsg.join("; ") : String(rawMsg);
    });

    stream.on("data", (chunk: Buffer | Uint8Array) => {
      if (s.h2Stream !== stream || isClosed(s)) return;
      let frames;
      try {
        frames = splitter.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      } catch (err) {
        if (!established) {
          finishError(2, err instanceof Error ? err.message : "invalid gRPC frame");
        } else {
          closeSession(s, 1011, "invalid upstream frame", "decode_error");
        }
        return;
      }

      for (const frame of frames) {
        if (s.h2Stream !== stream || isClosed(s)) return;
        if (frame.compressed) {
          if (!established) finishError(2, "compressed gRPC frames are unsupported");
          else closeSession(s, 1011, "compressed frame unsupported", "decode_error");
          return;
        }
        let decoded;
        try {
          decoded = decodeServerMessage(frame.payload);
        } catch (err) {
          if (!established) finishError(2, err instanceof Error ? err.message : "protobuf decode error");
          else closeSession(s, 1011, "upstream decode error", "decode_error");
          return;
        }
        s.audioBytesOut += decoded.audioBytesOut;
        if (decoded.isTurnComplete) s.turns += 1;
        const jsonText = JSON.stringify(decoded.json);

        if (!established) {
          if (decoded.isSetupComplete) {
            established = true;
            settled = true;
            clearTimeout(attemptTimer);
            clearSetupTimer(s);
            s.phase = "open";
            s.h2Client = client;
            s.h2Stream = stream;
            // Send setupComplete (and any pre-setupComplete messages) synchronously before
            // forwarding subsequent frames decoded from the same HTTP/2 DATA chunk.
            try {
              s.client?.send(jsonText);
              for (const extra of extraServerMessages) s.client?.send(extra);
            } catch {
              closeSession(s, 1011, "client send failed", "client_send_error");
              resolve({ kind: "aborted" });
              return;
            }
            resolve({ kind: "established", client: client!, stream: stream!, splitter });
          } else {
            extraServerMessages.push(jsonText);
          }
        } else {
          try {
            s.client?.send(jsonText);
          } catch {
            closeSession(s, 1011, "client send failed", "client_send_error");
            return;
          }
        }
      }
    });

    let trailerGrpcStatus: number | undefined;
    stream.on("trailers", (trailers) => {
      trailerGrpcStatus = parseGrpcStatus(trailers);
      const rawMsg = trailers["grpc-message"];
      if (rawMsg !== undefined) headerMessage = Array.isArray(rawMsg) ? rawMsg.join("; ") : String(rawMsg);
    });

    stream.on("error", (err) => {
      if (!established) {
        finishError(GRPC_UNAVAILABLE, err.message);
      } else if (s.h2Stream === stream) {
        closeSession(s, 1011, "upstream stream error", "upstream_error", GRPC_UNAVAILABLE);
      }
    });

    stream.on("end", () => {
      const grpcStatus = trailerGrpcStatus ?? headerGrpcStatus ?? httpStatusToGrpc(headerHttpStatus);
      if (!established) {
        finishError(grpcStatus ?? GRPC_UNAVAILABLE, headerMessage || "upstream ended before setupComplete");
      } else if (s.h2Stream === stream) {
        const wsCode = wsCloseCodeForGrpc(grpcStatus);
        const status = grpcStatus === undefined || grpcStatus === GRPC_OK ? "ok" : "upstream_error";
        closeSession(s, wsCode, status === "ok" ? "stream ended" : "upstream error", status, grpcStatus ?? GRPC_OK);
      }
    });

    stream.on("close", () => {
      const grpcStatus = trailerGrpcStatus ?? headerGrpcStatus ?? httpStatusToGrpc(headerHttpStatus);
      if (!established && !settled) {
        finishError(grpcStatus ?? GRPC_UNAVAILABLE, headerMessage || "upstream closed before setupComplete");
      } else if (established && s.h2Stream === stream && s.phase !== "closed") {
        const wsCode = wsCloseCodeForGrpc(grpcStatus);
        const status = grpcStatus === undefined || grpcStatus === GRPC_OK ? "ok" : "upstream_error";
        closeSession(s, wsCode, status === "ok" ? "stream closed" : "upstream error", status, grpcStatus);
      }
    });

    // Send the setup frame on the open bidirectional stream without ending it.
    try {
      stream.write(setupFrame);
    } catch (err) {
      finishError(GRPC_UNAVAILABLE, err instanceof Error ? err.message : "upstream write failed");
    }
  });
}

async function connectAndEstablish(s: GeminiLiveSession, setupFrame: Uint8Array): Promise<void> {
  const timeoutMs = s.options.setupTimeoutMs ?? GEMINI_LIVE_SETUP_TIMEOUT_MS;
  const deadline = s.startedAtMs + timeoutMs;
  const excluded = new Set<string>();
  const nowMs = s.deps.now().getTime();

  let lastGrpcStatus: number | undefined;
  let lastReason: string | undefined;
  let lastErrorCategory: string | undefined;

  // Seed excluded set with members currently under a short live RESOURCE_EXHAUSTED hold (pool apps only).
  if (s.app.target.kind === "pool") {
    for (const [member, until] of liveExhaustedHolds) {
      if (until > nowMs) excluded.add(member);
      else liveExhaustedHolds.delete(member);
    }
    if (excluded.size > 0) {
      lastReason = "resource_exhausted";
    }
  }

  while (s.phase === "connecting") {
    const remaining = deadline - s.deps.now().getTime();
    if (remaining <= 0) {
      closeSession(s, 1011, "setup timeout", "setup_timeout");
      return;
    }

    let picked;
    try {
      picked = await pickIdentity(s.app, s.deps, excluded, s.model === "-" ? undefined : s.model);
    } catch {
      closeSession(s, 1011, "identity selection failed", "selection_error");
      return;
    }
    if ("reject" in picked) {
      const reason = lastReason ?? picked.reject;
      const wsCode = lastGrpcStatus !== undefined ? wsCloseCodeForGrpc(lastGrpcStatus) : 1013;
      closeSession(s, wsCode, reason, reason, lastGrpcStatus, lastErrorCategory);
      return;
    }

    const member = picked.identity;
    s.identity = member;

    let accessToken: string;
    let projectId: string | undefined;
    try {
      const cred = await s.deps.creds.get("gemini", member);
      accessToken = cred.accessToken;
      projectId = cred.projectId;
    } catch {
      excluded.add(member);
      lastReason = "no_login";
      if (s.app.target.kind === "pin") {
        closeSession(s, 1008, "no login available", "no_login");
        return;
      }
      continue;
    }

    let result = await attemptUpstreamStream(
      s,
      accessToken,
      setupFrame,
      deadline - s.deps.now().getTime(),
      projectId,
    );

    // gRPC 16 UNAUTHENTICATED: run 1 locked Gemini token refresh and retry once on the same member.
    if (result.kind === "grpc-error" && result.grpcStatus === GRPC_UNAUTHENTICATED && s.phase === "connecting") {
      try {
        const refreshed = await s.deps.creds.refreshAfter401("gemini", member, accessToken);
        if (s.phase !== "connecting") return;
        result = await attemptUpstreamStream(
          s,
          refreshed.accessToken,
          setupFrame,
          deadline - s.deps.now().getTime(),
          refreshed.projectId ?? projectId,
        );
      } catch {
        // Refresh failed; fall through to pool failover or close.
      }
    }

    if (result.kind === "established") {
      if (!isOpen(s)) return;
      // Flush any client frames buffered while waiting for setupComplete.
      const queued = s.pendingClientFrames.splice(0);
      s.pendingClientBytes = 0;
      for (const frame of queued) {
        if (!isOpen(s)) return;
        try {
          result.stream.write(frame);
        } catch {
          closeSession(s, 1011, "upstream write failed", "upstream_write_error");
          return;
        }
      }
      return;
    }

    if (!isConnecting(s)) return;

    if (result.kind === "aborted") {
      closeSession(s, 1011, "setup aborted", "setup_timeout");
      return;
    }

    lastGrpcStatus = result.grpcStatus;
    if (result.grpcStatus === GRPC_PERMISSION_DENIED) {
      // Old token lacking `aicode` scope: exclude only for this live attempt, never suspend for cloudcode-pa.
      const errorCategory = classifyPermissionDenied(result.message);
      lastErrorCategory = errorCategory;
      s.log(
        JSON.stringify({
          event: "gemini_live_permission_denied",
          app: s.app.name,
          provider: "gemini",
          identity: member,
          model: s.model,
          grpcStatus: GRPC_PERMISSION_DENIED,
          errorCategory,
        }),
      );
      excluded.add(member);
      lastReason = "permission_denied";
      if (s.app.target.kind === "pin") {
        closeSession(s, 1008, "permission_denied", "permission_denied", GRPC_PERMISSION_DENIED, errorCategory);
        return;
      }
      continue;
    }

    if (result.grpcStatus === GRPC_RESOURCE_EXHAUSTED) {
      recordGeminiLiveHold(member, s.deps.now().getTime());
      excluded.add(member);
      lastReason = "resource_exhausted";
      if (s.app.target.kind === "pin") {
        closeSession(s, 1013, "resource exhausted", "resource_exhausted", GRPC_RESOURCE_EXHAUSTED);
        return;
      }
      continue;
    }

    if (result.grpcStatus === GRPC_UNAUTHENTICATED) {
      excluded.add(member);
      lastReason = "unauthenticated";
      if (s.app.target.kind === "pin") {
        closeSession(s, 1008, "unauthenticated", "unauthenticated", GRPC_UNAUTHENTICATED);
        return;
      }
      continue;
    }

    // Other pre-setupComplete errors do not failover silently across unrelated members.
    closeSession(s, wsCloseCodeForGrpc(result.grpcStatus), "upstream error", "upstream_error", result.grpcStatus);
    return;
  }
}
