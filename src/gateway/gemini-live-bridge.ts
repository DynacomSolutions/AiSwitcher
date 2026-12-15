/**
 * Zero-dependency WebSocket-to-gRPC (HTTP/2) bridge for Gemini Live bidirectional voice.
 *
 * Accepts a standard Gemini Live WebSocket connection from a gateway app, translates
 * camelCase JSON frames into `google.gca.aicode.v1main` protobuf frames over HTTP/2 gRPC
 * to `https://aicode.googleapis.com/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent`
 * using the selected Gemini pool/pinned member's Antigravity OAuth token.
 */
import { randomUUID } from "node:crypto";
import http2, { type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders } from "node:http2";
import type { GatewayDeps } from "./app.ts";
import { geminiUserAgent } from "./gemini-ua.ts";
import { scrubGoogleText } from "./gemini-wire.ts";
import type { LedgerBuffer } from "./ledger-buffer.ts";
import { estimateCostWarn } from "./usage.ts";
import {
  decodeGrpcStatusDetails,
  decodeServerMessage,
  decodeStreamVoiceResponse,
  encodeClientMessage,
  encodeGrpcFrame,
  encodeStreamVoiceLanguageServerReply,
  encodeStreamVoiceLanguageServerResponse,
  encodeStreamVoiceMicAudio,
  encodeStreamVoiceSetup,
  encodeStreamVoiceUserTranscript,
  GrpcFrameSplitter,
  STREAM_VOICE_BACKEND_LOCAL,
  STREAM_VOICE_FAILURE_REASON_NAME,
  STREAM_VOICE_LS_METHOD,
  STREAM_VOICE_LS_METHOD_NAME,
  STREAM_VOICE_STATE,
  type GeminiLiveModalityTokenCount,
  type GeminiLiveUsageMetadata,
} from "./gemini-live-proto.ts";
import { pickIdentity } from "./select.ts";
import type { GatewayApp } from "./types.ts";

export const GEMINI_LIVE_UPSTREAM_ORIGIN = "https://aicode.googleapis.com";
export const GEMINI_LIVE_GRPC_PATH = "/google.gca.aicode.v1alpha.PredictionService/BidiGenerateContent";
export const GEMINI_LIVE_GRPC_PATH_V1MAIN = "/google.gca.aicode.v1main.PredictionService/BidiGenerateContent";
/** Antigravity native bidirectional voice gRPC path on `aicode.googleapis.com`. */
export const GEMINI_LIVE_STREAM_VOICE_GRPC_PATH =
  "/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StreamVoice";
/** Wire User-Agent matching Antigravity Desktop 2.39.0 `StreamVoice` requests. */
export const GEMINI_LIVE_STREAM_VOICE_USER_AGENT =
  "antigravity/hub/2.39.0 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer) grpc-go/1.87.0-dev";
/** Client and language server version sent in `VoiceClientMessage.Setup`. */
export const GEMINI_LIVE_STREAM_VOICE_VERSION = "2.39.0";
/** Default native bidirectional audio model routed through `StreamVoice`. */
export const GEMINI_LIVE_NATIVE_VOICE_MODEL = "models/antigravity-voice";
/** Default model accepted by `aicode.googleapis.com` BidiGenerateContent (`fetchAvailableModels.audioTranscriptionModelIds`). */
export const GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL = "models/proactive-observer-v10";
export const GEMINI_LIVE_SETUP_TIMEOUT_MS = 15_000;
/**
 * Grace window after `StreamVoice` returns HTTP/2 200 headers (without a gRPC error)
 * before emitting `setupComplete` if upstream stays open without sending `LISTENING`.
 */
export const GEMINI_LIVE_STREAM_VOICE_READY_GRACE_MS = 250;
/**
 * Idle settle window after the last `StreamVoice` assistant output chunk
 * (`voice_audio`, `voice_transcript`, or `audio_timing`) before emitting
 * `serverContent.turnComplete`. `StreamVoice` has no dedicated turn-complete
 * wire frame; `AudioTiming` reports per-chunk timing, not turn completion.
 */
export const GEMINI_LIVE_STREAM_VOICE_TURN_IDLE_MS = 600;
/**
 * Settle window after `StreamVoice` returns to `LISTENING` while a user turn is pending and the
 * assistant produced no output. When it elapses the bridge emits `serverContent.turnComplete` so a
 * client that waits for the model never hangs on an empty turn.
 */
export const GEMINI_LIVE_STREAM_VOICE_EMPTY_TURN_MS = 1_200;
/** Short in-memory hold recorded on gRPC 8 RESOURCE_EXHAUSTED for Gemini Live only. */
export const GEMINI_LIVE_EXHAUSTED_HOLD_MS = 60_000;
/** Max buffered client frames while awaiting upstream `setupComplete`. */
export const GEMINI_LIVE_MAX_PENDING_FRAMES = 32;
/** Max buffered client frame bytes while awaiting upstream `setupComplete` (4 MiB). */
export const GEMINI_LIVE_MAX_PENDING_BYTES = 4 * 1024 * 1024;
/** Max character length of redacted gRPC diagnostic messages in logs and error frames. */
export const GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS = 180;
/** 100 ms of 16 kHz PCM16 silence (1600 samples = 3200 zero bytes) used to flush `StreamVoice` text/handoff turns. */
export const STREAM_VOICE_SILENCE_100MS_PCM = new Uint8Array(3_200);
/** Max buffered `clientContent` (`turnComplete: false`) context entries held per `StreamVoice` session. */
const MAX_PENDING_STREAM_VOICE_CONTEXT = 16;
/** RFC 6455 WebSocket close reason payload limit in UTF-8 bytes. */
const WS_CLOSE_REASON_MAX_BYTES = 123;
const utf8Encoder = new TextEncoder();

/** gRPC canonical status codes used for pre-setupComplete failover decisions. */
const GRPC_OK = 0;
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_RESOURCE_EXHAUSTED = 8;
const GRPC_UNAVAILABLE = 14;
const GRPC_UNAUTHENTICATED = 16;

export interface GeminiLiveOptions {
  /** Override upstream HTTP/2 origin (e.g. `http://127.0.0.1:<port>` in tests). */
  endpoint?: string;
  /** Override setupComplete timeout in milliseconds (default 15 s). */
  setupTimeoutMs?: number;
  /** Override `StreamVoice` post-200 ready grace window in milliseconds (default 250 ms). */
  streamVoiceReadyGraceMs?: number;
  /** Override `StreamVoice` assistant turn idle settle window in milliseconds (default 600 ms). */
  streamVoiceTurnIdleMs?: number;
  /** Override the empty-turn settle window after `LISTENING` in milliseconds (default 1200 ms). */
  streamVoiceEmptyTurnMs?: number;
  /** Optional ledger buffer override for usage metering (defaults to `deps.ledger`). */
  ledger?: LedgerBuffer;
  /** Optional clock override for ledger timestamps (defaults to `deps.now`). */
  now?: () => Date;
  /** Client session key from request headers, when present. */
  sessionKey?: string;
  /** Client family derived from User-Agent, when present. */
  clientFamily?: string;
  /** Validated `org/repo` project label from `x-ais-project`, when present. */
  project?: string;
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
  /** Upstream gRPC protocol selected from the setup model. */
  upstreamProtocol: "bidi" | "stream-voice";
  /** Monotonic mic audio sequence number for `StreamVoice`. */
  micSeq: number;
  /** Lifecycle phase. */
  phase: "awaiting-setup" | "connecting" | "open" | "closed";
  /** Client messages received while waiting for `setupComplete`. */
  pendingClientFrames: Uint8Array[];
  /** Total byte length of buffered client frames while connecting. */
  pendingClientBytes: number;
  /** Last upstream HTTP/2 `:status` header observed on this session. */
  h2Status?: number;
  /** Bounded non-secret list of `VoiceServerMessage` frame kinds received from upstream. */
  receivedFrameTypes: string[];
  /** Bounded non-secret list of `LanguageServerCall` method names received from upstream. */
  lsCallMethods: string[];
  /** True once session summary has been logged. */
  logged: boolean;
  /** Active timeout handle while awaiting `setup` or `setupComplete`. */
  setupTimer?: ReturnType<typeof setTimeout>;
  /** True while a `StreamVoice` assistant turn has streamed output awaiting idle turn completion. */
  streamVoiceTurnActive: boolean;
  /** Active `StreamVoice` assistant turn sequence number when reported by upstream. */
  streamVoiceTurnSeq?: number;
  /** Active idle settle timer for emitting `turnComplete` on `StreamVoice` turns. */
  streamVoiceTurnTimer?: ReturnType<typeof setTimeout>;
  /**
   * True from the moment a final user turn is flushed upstream until the assistant produces output
   * or a `turnComplete` is emitted. Used to complete empty turns.
   */
  streamVoiceUserTurnPending: boolean;
  /** Last final `user_speech` emitted on `StreamVoice`, used to deduplicate repeats. */
  lastStreamVoiceUserSpeech?: { seq?: number; text: string };
  /** Buffered `clientContent` (`turnComplete: false`) context lines awaiting a final `StreamVoice` turn. */
  pendingStreamVoiceContext: string[];
  /** Ledger buffer for passive Gemini Live `usageMetadata` metering. */
  ledger?: LedgerBuffer;
  /** Clock for ledger timestamps (defaults to `deps.now`). */
  now?: () => Date;
  /** Client session key from request headers, when present. */
  sessionKey?: string;
  /** Client family derived from User-Agent, when present. */
  clientFamily?: string;
  /** Validated `org/repo` project label from `x-ais-project`, when present. */
  project?: string;
  /** Latest un-flushed `usageMetadata` received during an in-flight turn. */
  pendingUsage?: GeminiLiveUsageMetadata;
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

function clearStreamVoiceTurnTimer(s: GeminiLiveSession): void {
  if (s.streamVoiceTurnTimer !== undefined) {
    clearTimeout(s.streamVoiceTurnTimer);
    s.streamVoiceTurnTimer = undefined;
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
  grpcDetail?: string,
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
      ...(grpcDetail ? { grpcDetail } : {}),
      ...(s.h2Status !== undefined ? { h2Status: s.h2Status } : {}),
      ...(s.receivedFrameTypes.length > 0 ? { receivedFrameTypes: s.receivedFrameTypes } : {}),
      ...(s.lsCallMethods.length > 0 ? { lsCallMethods: s.lsCallMethods } : {}),
    }),
  );
}

export type PermissionDeniedCategory = "scope" | "model" | "project" | "location" | "license" | "other";

/** Percent-decodes a gRPC `grpc-message` header value without throwing on malformed escapes. */
export function decodeGrpcMessage(raw: string): string {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/**
 * Redacts a gRPC error message for safe logging and client diagnostics:
 * percent-decodes, strips URLs, emails, project IDs, bearer/OAuth tokens,
 * UUIDs, long hex IDs, and long numeric IDs, and caps length at 180 chars.
 */
export function redactGrpcMessage(message: string, projectId?: string): string {
  const preScrubbed = decodeGrpcMessage(message)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\baisg_[\w.-]+/gi, "<token>");
  let out = scrubGoogleText(preScrubbed, projectId).replace(/\s+/g, " ").trim();
  if (out.length > GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS) {
    out = `${out.slice(0, GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS - 3).trimEnd()}...`;
  }
  return out;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  let end = text.length;
  while (end > 0) {
    const candidate = `${text.slice(0, end).trimEnd()}...`;
    if (utf8Encoder.encode(candidate).byteLength <= maxBytes) return candidate;
    end -= 1;
  }
  return "";
}

function formatPermissionDeniedCloseReason(category: PermissionDeniedCategory, grpcDetail: string): string {
  const base = grpcDetail ? `permission_denied (${category}): ${grpcDetail}` : `permission_denied (${category})`;
  return truncateUtf8(base, WS_CLOSE_REASON_MAX_BYTES);
}

function buildPermissionDeniedErrorFrame(category: PermissionDeniedCategory, grpcDetail: string): string {
  return JSON.stringify({
    error: {
      code: 403,
      status: "PERMISSION_DENIED",
      category,
      message: grpcDetail || "permission_denied",
    },
  });
}

/** Classifies a gRPC 7 PERMISSION_DENIED message and ErrorInfo reasons into a safe non-secret category. */
export function classifyPermissionDenied(
  message: string,
  errorReasons: readonly string[] = [],
): PermissionDeniedCategory {
  for (const rawReason of errorReasons) {
    const reason = rawReason.trim();
    if (!reason) continue;
    if (/^LOCATION_NOT_ELIGIBLE$|LOCATION|GEO|COUNTRY|REGION/i.test(reason)) return "location";
    if (/^ACCESS_TOKEN_SCOPE_INSUFFICIENT$|SCOPE/i.test(reason)) return "scope";
    if (/LICENSE|ENTITLEMENT|SUBSCRIPTION|TIER/i.test(reason)) return "license";
    if (/PROJECT|SERVICE_DISABLED|BILLING/i.test(reason)) return "project";
    if (/MODEL/i.test(reason)) return "model";
  }
  const decoded = decodeGrpcMessage(message);
  if (/\bscope\b|insufficient_scope|missing.*scope|oauth.*scope|authentication scopes/i.test(decoded)) return "scope";
  if (/\bmodel\b|unsupported.*model|invalid.*model|model.*not.*found/i.test(decoded)) return "model";
  if (/\bproject\b|user.?project|serviceusage|billing|service.*disabled|api.*not.*enabled/i.test(decoded)) return "project";
  if (/\blocation\b|\bregion\b|geo|country|location_not_eligible|not available here|voice.*not available/i.test(decoded)) {
    return "location";
  }
  if (/\blicense\b|monetization|entitlement|subscription|\btier\b/i.test(decoded)) return "license";
  return "other";
}

/** Returns true when `model` routes through Antigravity's native `StreamVoice` gRPC stream. */
export function isStreamVoiceModel(model: string): boolean {
  const bare = model.trim().replace(/^models\//, "").toLowerCase();
  return (
    bare === "antigravity-voice" ||
    bare.startsWith("antigravity-voice-") ||
    bare === "gemini-live-native-audio"
  );
}

/** Default Antigravity StreamVoice voice (matches Antigravity Hub default). */
export const GEMINI_STREAM_VOICE_DEFAULT = "Fola";

/**
 * Legacy public Gemini Live API voice names mapped to their closest real Antigravity
 * `StreamVoice` voice (male -> male, female -> female) so saved agents continue working.
 */
export const GEMINI_LEGACY_VOICE_ALIASES: Readonly<Record<string, string>> = {
  puck: "Finn",
  charon: "Neno",
  fenrir: "Arlo",
  aoede: "Cleo",
  kore: "Fola",
};

/**
 * Resolves a Gemini `StreamVoice` voice name: defaults to `"Fola"` when omitted,
 * maps legacy public-API names (`Puck`, `Charon`, `Fenrir`, `Aoede`, `Kore`) to
 * real Antigravity voices, and passes all other names (including `"Zephyr"`) through verbatim.
 */
export function resolveGeminiStreamVoice(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return GEMINI_STREAM_VOICE_DEFAULT;
  const lower = trimmed.toLowerCase();
  return Object.hasOwn(GEMINI_LEGACY_VOICE_ALIASES, lower)
    ? GEMINI_LEGACY_VOICE_ALIASES[lower]!
    : trimmed;
}

export function extractSetupVoice(setupObj: Record<string, unknown>): string {
  const genCfg = (setupObj.generationConfig ?? setupObj.generation_config) as Record<string, unknown> | undefined;
  const speechCfg = (genCfg?.speechConfig ?? genCfg?.speech_config) as Record<string, unknown> | undefined;
  const voiceCfg = (speechCfg?.voiceConfig ?? speechCfg?.voice_config) as Record<string, unknown> | undefined;
  const prebuilt = (voiceCfg?.prebuiltVoiceConfig ?? voiceCfg?.prebuilt_voice_config) as
    | Record<string, unknown>
    | undefined;
  const raw = prebuilt?.voiceName ?? prebuilt?.voice_name;
  return resolveGeminiStreamVoice(typeof raw === "string" ? raw : undefined);
}

function extractSetupSystemInstruction(setupObj: Record<string, unknown>): string | undefined {
  const direct = setupObj.personaInstructions ?? setupObj.persona_instructions;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const sysInstr = setupObj.systemInstruction ?? setupObj.system_instruction;
  if (typeof sysInstr === "string" && sysInstr.trim()) {
    return sysInstr.trim();
  }
  if (sysInstr && typeof sysInstr === "object" && !Array.isArray(sysInstr)) {
    const parts = (sysInstr as { parts?: unknown }).parts;
    if (Array.isArray(parts)) {
      const texts: string[] = [];
      for (const part of parts) {
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          const t = (part as { text: string }).text.trim();
          if (t) texts.push(t);
        }
      }
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return undefined;
}

function extractSetupAgentName(setupObj: Record<string, unknown>, personaInstructions?: string): string | undefined {
  const direct = setupObj.agentName ?? setupObj.agent_name;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  if (personaInstructions) {
    const roomMatch = personaInstructions.match(/Your name in this room is\s+([^.\n]+)\./i);
    if (roomMatch?.[1]?.trim()) return roomMatch[1].trim();
    const quotedMatch = personaInstructions.match(/You are\s+"([^"]+)"/i);
    if (quotedMatch?.[1]?.trim()) return quotedMatch[1].trim();
  }
  return undefined;
}

function buildStreamVoiceSetupFrame(setupMsg: Record<string, unknown>): Uint8Array {
  const setupObj =
    typeof setupMsg.setup === "object" && setupMsg.setup !== null && !Array.isArray(setupMsg.setup)
      ? (setupMsg.setup as Record<string, unknown>)
      : {};
  const personaInstructions = extractSetupSystemInstruction(setupObj);
  const agentName = extractSetupAgentName(setupObj, personaInstructions);
  const payload = encodeStreamVoiceSetup({
    cascadeId: randomUUID(),
    voice: extractSetupVoice(setupObj),
    sampleRateHertz: 16_000,
    playbackSpeed: 1.0,
    sendsUserTranscript: true,
    runtimeEnvironment: {
      host: "antigravity_app",
      binary: "antigravity",
      os: "linux",
    },
    clientVersion: GEMINI_LIVE_STREAM_VOICE_VERSION,
    languageServerVersion: GEMINI_LIVE_STREAM_VOICE_VERSION,
    backend: STREAM_VOICE_BACKEND_LOCAL,
    callId: randomUUID(),
    ...(agentName ? { agentName } : {}),
    ...(personaInstructions ? { personaInstructions } : {}),
  });
  return encodeGrpcFrame(payload);
}

function appendStreamVoiceSilencePulse(frames: Uint8Array[], s: GeminiLiveSession): void {
  s.audioBytesIn += STREAM_VOICE_SILENCE_100MS_PCM.byteLength;
  s.micSeq += 1;
  frames.push(encodeGrpcFrame(encodeStreamVoiceMicAudio(STREAM_VOICE_SILENCE_100MS_PCM, s.micSeq)));
}

function flushStreamVoiceUserTurn(frames: Uint8Array[], s: GeminiLiveSession, turnTexts: string[]): void {
  const combinedParts: string[] = [];
  if (s.pendingStreamVoiceContext.length > 0) {
    combinedParts.push(...s.pendingStreamVoiceContext.splice(0));
  }
  for (const t of turnTexts) {
    if (t) combinedParts.push(t);
  }
  if (combinedParts.length === 0) return;
  s.streamVoiceUserTurnPending = true;
  frames.push(encodeGrpcFrame(encodeStreamVoiceUserTranscript(combinedParts.join("\n"), true)));
  // StreamVoice is audio-clocked: follow a final UserTranscript with a short 16 kHz PCM16
  // silence pulse so upstream always receives a mic_audio + mic_seq tick to commit the turn.
  appendStreamVoiceSilencePulse(frames, s);
}

function encodeStreamVoiceClientFrames(
  msg: Record<string, unknown>,
  s: GeminiLiveSession,
): Uint8Array[] {
  const frames: Uint8Array[] = [];
  const rt = (msg.realtimeInput ?? msg.realtime_input) as Record<string, unknown> | undefined;
  if (rt && typeof rt === "object") {
    const chunks = (rt.mediaChunks ?? rt.media_chunks) as Array<Record<string, unknown>> | undefined;
    const blobs: Array<Record<string, unknown>> = [];
    if (Array.isArray(chunks)) {
      for (const c of chunks) if (c && typeof c === "object") blobs.push(c);
    }
    if (rt.audio && typeof rt.audio === "object") {
      blobs.push(rt.audio as Record<string, unknown>);
    }
    for (const blob of blobs) {
      const data = blob.data;
      if (typeof data === "string" && data.length > 0) {
        const pcm = new Uint8Array(Buffer.from(data, "base64"));
        if (pcm.byteLength > 0) {
          s.audioBytesIn += pcm.byteLength;
          s.micSeq += 1;
          frames.push(encodeGrpcFrame(encodeStreamVoiceMicAudio(pcm, s.micSeq)));
        }
      }
    }
    if (rt.audioStreamEnd === true || rt.audio_stream_end === true) {
      appendStreamVoiceSilencePulse(frames, s);
    }
    if (typeof rt.text === "string" && rt.text.trim()) {
      flushStreamVoiceUserTurn(frames, s, [rt.text.trim()]);
    }
  }

  const cc = (msg.clientContent ?? msg.client_content) as Record<string, unknown> | undefined;
  if (cc && typeof cc === "object") {
    const texts: string[] = [];
    if (Array.isArray(cc.turns)) {
      for (const turn of cc.turns) {
        if (!turn || typeof turn !== "object") continue;
        const parts = (turn as { parts?: unknown }).parts;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
          if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
            const t = (part as { text: string }).text.trim();
            if (t) texts.push(t);
          }
        }
      }
    }
    const turnComplete = cc.turnComplete ?? cc.turn_complete;
    if (turnComplete === false) {
      for (const t of texts) {
        s.pendingStreamVoiceContext.push(t);
        if (s.pendingStreamVoiceContext.length > MAX_PENDING_STREAM_VOICE_CONTEXT) {
          s.pendingStreamVoiceContext.shift();
        }
      }
    } else if (texts.length > 0 || (turnComplete === true && s.pendingStreamVoiceContext.length > 0)) {
      flushStreamVoiceUserTurn(frames, s, texts);
    }
  }

  return frames;
}

/** Normalises a Gemini Live setup model name so bare IDs carry the `models/` resource prefix. */
export function normalizeGeminiLiveModel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("models/") ||
    trimmed.startsWith("projects/") ||
    trimmed.startsWith("publishers/") ||
    trimmed.startsWith("locations/")
  ) {
    return trimmed;
  }
  return `models/${trimmed}`;
}

/** Returns true when a gRPC 3 INVALID_ARGUMENT message rejects `BidiGenerateContentSetup.model`. */
export function isGeminiLiveInvalidModelError(message: string): boolean {
  const decoded = decodeGrpcMessage(message);
  return /BidiGenerateContentSetup\.model\b|invalid model\b/i.test(decoded);
}

/** Returns true when a gRPC 3 INVALID_ARGUMENT message states the model only supports text output. */
export function isGeminiLiveTextOnlyModelError(message: string): boolean {
  const decoded = decodeGrpcMessage(message);
  return /only supports text output/i.test(decoded);
}

function isModelAllowedForApp(app: GatewayApp, model: string): boolean {
  if (!app.models || app.models.length === 0) return true;
  const bare = model.trim().replace(/^models\//, "");
  if (!bare) return false;
  const allowed = new Set(app.models.map((m) => m.trim().replace(/^models\//, "")));
  return allowed.has(bare);
}

function rewriteSetupMessage(
  setupMessage: Record<string, unknown>,
  patch: { model?: string; responseModalities?: string[] },
): Record<string, unknown> {
  const rawSetup = setupMessage.setup;
  const setupObj =
    typeof rawSetup === "object" && rawSetup !== null && !Array.isArray(rawSetup)
      ? { ...(rawSetup as Record<string, unknown>) }
      : {};
  if (patch.model !== undefined) {
    setupObj.model = patch.model;
  }
  if (patch.responseModalities !== undefined) {
    const rawGen = setupObj.generationConfig ?? setupObj.generation_config;
    const genObj =
      typeof rawGen === "object" && rawGen !== null && !Array.isArray(rawGen)
        ? { ...(rawGen as Record<string, unknown>) }
        : {};
    delete genObj.response_modalities;
    delete genObj.speechConfig;
    delete genObj.speech_config;
    genObj.responseModalities = patch.responseModalities;
    delete setupObj.generation_config;
    setupObj.generationConfig = genObj;
  }
  return { ...setupMessage, setup: setupObj };
}

function sumModalityTokens(details: readonly GeminiLiveModalityTokenCount[] | undefined): number | undefined {
  if (!details || details.length === 0) return undefined;
  let total = 0;
  for (const item of details) total += item.tokenCount;
  return total;
}

/**
 * Records one Gemini Live turn's token usage to `gateway_usage` using vendor pricing from `model-pricing.ts`.
 * Never logs or stores any audio or transcript content.
 */
function recordGeminiLiveUsage(s: GeminiLiveSession, usage: GeminiLiveUsageMetadata, stopReason?: string): void {
  const ledger = s.ledger ?? s.deps.ledger;
  if (!ledger) return;
  try {
    const promptRaw = usage.promptTokenCount ?? sumModalityTokens(usage.promptTokensDetails);
    const toolPrompt = usage.toolUsePromptTokenCount ?? 0;
    const responseRaw = usage.responseTokenCount ?? usage.candidatesTokenCount ?? sumModalityTokens(usage.responseTokensDetails);
    const thoughts = usage.thoughtsTokenCount ?? 0;
    const cachedRaw = usage.cachedContentTokenCount ?? sumModalityTokens(usage.cacheTokensDetails) ?? 0;
    if (promptRaw === undefined && responseRaw === undefined && toolPrompt === 0 && thoughts === 0 && cachedRaw === 0) {
      return;
    }
    const totalIn = (promptRaw ?? 0) + toolPrompt;
    const cacheReadTokens = Math.min(cachedRaw, totalIn);
    const inputTokens = totalIn - cacheReadTokens;
    const outputTokens = (responseRaw ?? 0) + thoughts;
    if (inputTokens + outputTokens + cacheReadTokens <= 0) return;

    const model = s.model && s.model !== "-" ? s.model.replace(/^models\//, "") : undefined;
    const cost = estimateCostWarn(
      "gemini",
      { ...(model ? { model } : {}), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: 0 },
      s.log,
    );
    const clock = s.now ?? s.deps.now;
    ledger.push({
      ts: clock().toISOString(),
      app: s.app.name,
      provider: "gemini",
      identity: s.identity,
      ...(model ? { model } : {}),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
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
  } catch {
    // Passive metering must never disrupt frame relay.
  }
}

function flushPendingGeminiLiveUsage(s: GeminiLiveSession, stopReason?: string): void {
  if (!s.pendingUsage) return;
  const usage = s.pendingUsage;
  s.pendingUsage = undefined;
  recordGeminiLiveUsage(s, usage, stopReason);
}

function closeSession(
  s: GeminiLiveSession,
  wsCode: number,
  wsReason: string,
  logStatus: string,
  grpcStatus?: number,
  errorCategory?: string,
  grpcDetail?: string,
  errorFrame?: string,
): void {
  if (s.phase === "closed") return;
  s.phase = "closed";
  flushPendingGeminiLiveUsage(s, "session_close");
  s.pendingClientFrames.length = 0;
  s.pendingClientBytes = 0;
  clearSetupTimer(s);
  clearStreamVoiceTurnTimer(s);
  s.streamVoiceTurnActive = false;
  s.streamVoiceTurnSeq = undefined;
  s.pendingStreamVoiceContext.length = 0;
  liveSessions.delete(s);
  teardownUpstream(s);
  if (errorFrame) {
    try {
      s.client?.send(errorFrame);
    } catch {
      // client already closed
    }
  }
  try {
    s.client?.close(wsCode, truncateUtf8(wsReason, WS_CLOSE_REASON_MAX_BYTES));
  } catch {
    // client already closed
  }
  logSessionMetadata(s, logStatus, grpcStatus, errorCategory, grpcDetail);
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
  const clock = options.now ?? deps.now;
  return {
    kind: "gemini-live",
    app,
    deps,
    log,
    options,
    identity: "-",
    model: "-",
    startedAtMs: clock().getTime(),
    turns: 0,
    audioBytesIn: 0,
    audioBytesOut: 0,
    upstreamProtocol: "bidi",
    micSeq: 0,
    phase: "awaiting-setup",
    pendingClientFrames: [],
    pendingClientBytes: 0,
    receivedFrameTypes: [],
    lsCallMethods: [],
    logged: false,
    streamVoiceTurnActive: false,
    streamVoiceUserTurnPending: false,
    pendingStreamVoiceContext: [],
    ledger: options.ledger ?? deps.ledger,
    now: clock,
    ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
    ...(options.clientFamily ? { clientFamily: options.clientFamily } : {}),
    ...(options.project ? { project: options.project } : {}),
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

  if (s.phase === "awaiting-setup") {
    let encoded;
    try {
      encoded = encodeClientMessage(parsed as Record<string, unknown>);
    } catch {
      closeSession(s, 1003, "invalid live message", "encode_error");
      return;
    }
    if (encoded.kind !== "setup") {
      closeSession(s, 1008, "first message must be setup", "missing_setup");
      return;
    }
    const rawModel = encoded.model?.trim();
    const normalizedModel = rawModel ? normalizeGeminiLiveModel(rawModel) : undefined;
    s.model = normalizedModel || "-";
    if (!isModelAllowedForApp(s.app, rawModel ?? "")) {
      s.deps.metrics.rejection(s.app.name, "model");
      closeSession(s, 1008, "model not allowed for this app", "model_not_allowed");
      return;
    }
    const setupMsg =
      normalizedModel && normalizedModel !== rawModel
        ? rewriteSetupMessage(parsed as Record<string, unknown>, { model: normalizedModel })
        : (parsed as Record<string, unknown>);
    const useStreamVoice = isStreamVoiceModel(normalizedModel ?? "");
    s.upstreamProtocol = useStreamVoice ? "stream-voice" : "bidi";
    const setupFrame = useStreamVoice
      ? buildStreamVoiceSetupFrame(setupMsg)
      : setupMsg === parsed
        ? encodeGrpcFrame(encoded.bytes)
        : encodeGrpcFrame(encodeClientMessage(setupMsg).bytes);
    s.phase = "connecting";
    void connectAndEstablish(s, setupFrame, setupMsg).catch(() => {
      closeSession(s, 1011, "internal setup error", "internal_error");
    });
    return;
  }

  let frames: Uint8Array[];
  if (s.upstreamProtocol === "stream-voice") {
    frames = encodeStreamVoiceClientFrames(parsed as Record<string, unknown>, s);
    if (frames.length === 0) return;
  } else {
    let encoded;
    try {
      encoded = encodeClientMessage(parsed as Record<string, unknown>);
    } catch {
      closeSession(s, 1003, "invalid live message", "encode_error");
      return;
    }
    s.audioBytesIn += encoded.audioBytesIn;
    frames = [encodeGrpcFrame(encoded.bytes)];
  }

  if (s.phase === "connecting") {
    for (const frame of frames) {
      if (
        s.pendingClientFrames.length >= GEMINI_LIVE_MAX_PENDING_FRAMES ||
        s.pendingClientBytes + frame.byteLength > GEMINI_LIVE_MAX_PENDING_BYTES
      ) {
        closeSession(s, 1009, "pending frame buffer exceeded", "buffer_overflow");
        return;
      }
      s.pendingClientFrames.push(frame);
      s.pendingClientBytes += frame.byteLength;
    }
    return;
  }

  if (s.h2Stream && !s.h2Stream.writableEnded && !s.h2Stream.destroyed) {
    for (const frame of frames) {
      try {
        s.h2Stream.write(frame);
      } catch {
        closeSession(s, 1011, "upstream write failed", "upstream_write_error");
        return;
      }
    }
  }
}

/** Called by Bun's WebSocket `close` handler for a Gemini Live session. */
export function geminiLiveClose(ws: GeminiLiveSocket, _code?: number): void {
  const s = ws.data;
  if (s.phase === "closed") return;
  s.phase = "closed";
  flushPendingGeminiLiveUsage(s, "session_close");
  s.pendingClientFrames.length = 0;
  s.pendingClientBytes = 0;
  clearSetupTimer(s);
  clearStreamVoiceTurnTimer(s);
  s.streamVoiceTurnActive = false;
  s.streamVoiceTurnSeq = undefined;
  s.pendingStreamVoiceContext.length = 0;
  liveSessions.delete(s);
  teardownUpstream(s);
  logSessionMetadata(s, "ok");
}

// --- Upstream HTTP/2 gRPC attempt + pre-setupComplete failover ---------------

type AttemptResult =
  | { kind: "established"; client: ClientHttp2Session; stream: ClientHttp2Stream; splitter: GrpcFrameSplitter }
  | { kind: "grpc-error"; grpcStatus: number; message: string; errorReasons?: string[] }
  | { kind: "aborted" };

interface AttemptOptions {
  grpcPath: string;
  protocol: "bidi" | "stream-voice";
  userProject?: string;
}

function attemptUpstreamStream(
  s: GeminiLiveSession,
  accessToken: string,
  setupFrame: Uint8Array,
  remainingTimeoutMs: number,
  attemptOpts: AttemptOptions,
): Promise<AttemptResult> {
  return new Promise((resolve) => {
    if (s.phase === "closed" || remainingTimeoutMs <= 0) {
      resolve({ kind: "aborted" });
      return;
    }

    const origin = s.options.endpoint ?? GEMINI_LIVE_UPSTREAM_ORIGIN;
    const splitter = new GrpcFrameSplitter();
    s.h2Status = undefined;
    s.receivedFrameTypes = [];
    s.lsCallMethods = [];
    const maxDiagnosticEntries = 32;
    let settled = false;
    let established = false;
    let headerGrpcStatus: number | undefined;
    let headerHttpStatus: number | undefined;
    let headerMessage = "";
    const headerErrorReasons: string[] = [];
    const extraServerMessages: string[] = [];
    let client: ClientHttp2Session | undefined;
    let stream: ClientHttp2Stream | undefined;
    let readyGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const clearReadyGraceTimer = (): void => {
      if (readyGraceTimer !== undefined) {
        clearTimeout(readyGraceTimer);
        readyGraceTimer = undefined;
      }
    };

    const collectStatusDetails = (headers: IncomingHttpHeaders): void => {
      const rawBin = headers["grpc-status-details-bin"];
      if (rawBin === undefined) return;
      const values = Array.isArray(rawBin) ? rawBin : [String(rawBin)];
      for (const value of values) {
        const details = decodeGrpcStatusDetails(value);
        for (const reason of details.errorReasons) {
          if (!headerErrorReasons.includes(reason)) headerErrorReasons.push(reason);
        }
        if (!headerMessage && details.message) {
          headerMessage = details.message;
        }
      }
    };

    const finishError = (grpcStatus: number, message: string, errorReasons?: string[]): void => {
      if (settled) return;
      settled = true;
      clearTimeout(attemptTimer);
      clearReadyGraceTimer();
      clearStreamVoiceTurnTimer(s);
      s.streamVoiceTurnActive = false;
      s.streamVoiceTurnSeq = undefined;
      s.pendingStreamVoiceContext.length = 0;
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
      const reasons = errorReasons && errorReasons.length > 0 ? errorReasons : headerErrorReasons.length > 0 ? [...headerErrorReasons] : undefined;
      resolve({ kind: "grpc-error", grpcStatus, message, ...(reasons ? { errorReasons: reasons } : {}) });
    };

    const markStreamVoiceEstablished = (initialOutMessages: string[] = []): boolean => {
      if (established || settled || isClosed(s) || !stream || s.h2Stream !== stream) return false;
      established = true;
      settled = true;
      clearTimeout(attemptTimer);
      clearReadyGraceTimer();
      clearSetupTimer(s);
      s.phase = "open";
      s.h2Client = client;
      s.h2Stream = stream;
      try {
        s.client?.send(JSON.stringify({ setupComplete: {} }));
        for (const extra of extraServerMessages) s.client?.send(extra);
        extraServerMessages.length = 0;
        for (const outMsg of initialOutMessages) s.client?.send(outMsg);
      } catch {
        closeSession(s, 1011, "client send failed", "client_send_error");
        resolve({ kind: "aborted" });
        return false;
      }
      resolve({ kind: "established", client: client!, stream: stream!, splitter });
      return true;
    };

    const flushStreamVoiceTurnComplete = (sendNow: boolean): string | undefined => {
      if (!s.streamVoiceTurnActive) return undefined;
      clearStreamVoiceTurnTimer(s);
      s.streamVoiceTurnActive = false;
      s.streamVoiceTurnSeq = undefined;
      s.streamVoiceUserTurnPending = false;
      // Buffered `turnComplete: false` context is NOT cleared: it holds the user's words and
      // interruption notices that the next final turn must still carry.
      s.turns += 1;
      const msg = JSON.stringify({ serverContent: { turnComplete: true } });
      if (sendNow && established && !isClosed(s)) {
        try {
          s.client?.send(msg);
        } catch {
          closeSession(s, 1011, "client send failed", "client_send_error");
        }
      }
      return msg;
    };

    const armStreamVoiceTurnTimer = (): void => {
      clearStreamVoiceTurnTimer(s);
      const idleMs = Math.max(0, s.options.streamVoiceTurnIdleMs ?? GEMINI_LIVE_STREAM_VOICE_TURN_IDLE_MS);
      s.streamVoiceTurnTimer = setTimeout(() => {
        s.streamVoiceTurnTimer = undefined;
        if (s.h2Stream !== stream || isClosed(s) || !established) return;
        flushStreamVoiceTurnComplete(true);
      }, idleMs);
    };

    const armEmptyTurnTimer = (): void => {
      clearStreamVoiceTurnTimer(s);
      const emptyMs = Math.max(0, s.options.streamVoiceEmptyTurnMs ?? GEMINI_LIVE_STREAM_VOICE_EMPTY_TURN_MS);
      s.streamVoiceTurnTimer = setTimeout(() => {
        s.streamVoiceTurnTimer = undefined;
        if (s.h2Stream !== stream || isClosed(s) || !established) return;
        if (!s.streamVoiceUserTurnPending || s.streamVoiceTurnActive) return;
        s.streamVoiceUserTurnPending = false;
        s.turns += 1;
        try {
          s.client?.send(JSON.stringify({ serverContent: { turnComplete: true } }));
        } catch {
          closeSession(s, 1011, "client send failed", "client_send_error");
        }
      }, emptyMs);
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
        ":path": attemptOpts.grpcPath,
        "content-type": "application/grpc",
        te: "trailers",
        authorization: `Bearer ${accessToken}`,
        "user-agent":
          attemptOpts.protocol === "stream-voice"
            ? GEMINI_LIVE_STREAM_VOICE_USER_AGENT
            : geminiUserAgent("generation"),
        ...(attemptOpts.protocol === "stream-voice" ? { "x-aicode-account-track": "consumer" } : {}),
      };
      const cleanProject = attemptOpts.userProject?.trim();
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
      if (Number.isFinite(headerHttpStatus)) {
        s.h2Status = headerHttpStatus;
      }
      headerGrpcStatus = parseGrpcStatus(headers);
      const rawMsg = headers["grpc-message"];
      if (rawMsg !== undefined) {
        headerMessage = decodeGrpcMessage(Array.isArray(rawMsg) ? rawMsg.join("; ") : String(rawMsg));
      }
      collectStatusDetails(headers);
      if (
        attemptOpts.protocol === "stream-voice" &&
        !established &&
        !settled &&
        headerHttpStatus === 200 &&
        (headerGrpcStatus === undefined || headerGrpcStatus === GRPC_OK)
      ) {
        const graceMs = Math.max(
          0,
          Math.min(s.options.streamVoiceReadyGraceMs ?? GEMINI_LIVE_STREAM_VOICE_READY_GRACE_MS, remainingTimeoutMs),
        );
        clearReadyGraceTimer();
        readyGraceTimer = setTimeout(() => {
          readyGraceTimer = undefined;
          markStreamVoiceEstablished();
        }, graceMs);
      }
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

        if (attemptOpts.protocol === "stream-voice") {
          let sv;
          try {
            sv = decodeStreamVoiceResponse(frame.payload);
          } catch (err) {
            if (!established) finishError(2, err instanceof Error ? err.message : "protobuf decode error");
            else closeSession(s, 1011, "upstream decode error", "decode_error");
            return;
          }

          for (const ft of sv.frameTypes) {
            if (s.receivedFrameTypes.length < maxDiagnosticEntries) {
              s.receivedFrameTypes.push(ft);
            }
          }

          if (sv.languageServerCall) {
            const method = sv.languageServerCall.method;
            const methodName = sv.languageServerCall.isCancel
              ? "CANCEL"
              : method !== undefined
                ? (STREAM_VOICE_LS_METHOD_NAME[method] ?? `METHOD_${method}`)
                : "METHOD_UNSPECIFIED";
            if (s.lsCallMethods.length < maxDiagnosticEntries) {
              s.lsCallMethods.push(methodName);
            }
            if (!stream.writableEnded && !stream.destroyed) {
              try {
                if (sv.languageServerCall.isCancel) {
                  // gRPC CANCELLED (1) cleanly closes a cancelled server-streaming call.
                  stream.write(encodeGrpcFrame(encodeStreamVoiceLanguageServerReply(sv.languageServerCall.callId, 1, "cancelled")));
                } else if (method === STREAM_VOICE_LS_METHOD.STREAM_AGENT_STATE_UPDATES) {
                  // Server-streaming RPC: send an initial empty update and keep the call open until cancelled.
                  stream.write(encodeGrpcFrame(encodeStreamVoiceLanguageServerResponse(sv.languageServerCall.callId)));
                } else {
                  // Unary RPC: send a response message before the OK end status to satisfy gRPC unary semantics.
                  stream.write(encodeGrpcFrame(encodeStreamVoiceLanguageServerResponse(sv.languageServerCall.callId)));
                  stream.write(encodeGrpcFrame(encodeStreamVoiceLanguageServerReply(sv.languageServerCall.callId, 0)));
                }
              } catch {
                // ignore write error on closing stream
              }
            }
          }

          const outMessages: string[] = [];
          const incomingSeq = sv.voiceTranscript?.seq ?? sv.audioTiming?.seq;
          if (
            s.streamVoiceTurnActive &&
            incomingSeq !== undefined &&
            s.streamVoiceTurnSeq !== undefined &&
            incomingSeq !== s.streamVoiceTurnSeq
          ) {
            const completed = flushStreamVoiceTurnComplete(false);
            if (completed) outMessages.push(completed);
          }

          let hasAssistantOutput = false;
          if (sv.voiceAudio && sv.voiceAudio.byteLength > 0) {
            hasAssistantOutput = true;
            s.audioBytesOut += sv.voiceAudio.byteLength;
            outMessages.push(
              JSON.stringify({
                serverContent: {
                  modelTurn: {
                    role: "model",
                    parts: [
                      {
                        inlineData: {
                          mimeType: "audio/pcm;rate=24000",
                          data: Buffer.from(
                            sv.voiceAudio.buffer,
                            sv.voiceAudio.byteOffset,
                            sv.voiceAudio.byteLength,
                          ).toString("base64"),
                        },
                      },
                    ],
                  },
                },
              }),
            );
          }
          if (sv.voiceTranscript?.text) {
            hasAssistantOutput = true;
            outMessages.push(
              JSON.stringify({
                serverContent: {
                  outputTranscription: { text: sv.voiceTranscript.text },
                },
              }),
            );
          }
          if (sv.audioTiming && (s.streamVoiceTurnActive || (sv.audioTiming.audioMs ?? 0) > 0)) {
            // AudioTiming is per-chunk playback timing (not turn completion); extend the idle settle window.
            hasAssistantOutput = true;
          }
          if (sv.userSpeech?.text && !sv.userSpeech.interim) {
            const trimmedSpeech = sv.userSpeech.text.trim();
            const isDuplicate =
              s.lastStreamVoiceUserSpeech !== undefined &&
              s.lastStreamVoiceUserSpeech.seq === sv.userSpeech.seq &&
              s.lastStreamVoiceUserSpeech.text === trimmedSpeech;
            if (trimmedSpeech && !isDuplicate) {
              s.lastStreamVoiceUserSpeech = { seq: sv.userSpeech.seq, text: trimmedSpeech };
              outMessages.push(
                JSON.stringify({
                  serverContent: {
                    inputTranscription: {
                      text: sv.userSpeech.text,
                      finished: true,
                    },
                  },
                }),
              );
            }
          }
          if (sv.clearAudio) {
            clearStreamVoiceTurnTimer(s);
            s.streamVoiceTurnActive = false;
            s.streamVoiceTurnSeq = undefined;
            // The `interrupted` frame is the boundary of the abandoned turn. Buffered context stays.
            s.streamVoiceUserTurnPending = false;
            hasAssistantOutput = false;
            outMessages.push(JSON.stringify({ serverContent: { interrupted: true } }));
          }
          if (hasAssistantOutput) {
            s.streamVoiceTurnActive = true;
            s.streamVoiceUserTurnPending = false;
            if (incomingSeq !== undefined) s.streamVoiceTurnSeq = incomingSeq;
          }

          if (!established) {
            if (sv.status?.state === STREAM_VOICE_STATE.FAILED) {
              const reasonName = STREAM_VOICE_FAILURE_REASON_NAME[sv.status.failureReason] ?? "OTHER";
              const detail = sv.status.message?.trim() || reasonName;
              const grpcCode =
                sv.status.failureReason === 5
                  ? GRPC_PERMISSION_DENIED
                  : sv.status.failureReason === 2
                    ? GRPC_RESOURCE_EXHAUSTED
                    : GRPC_UNAVAILABLE;
              finishError(grpcCode, detail);
              return;
            }
            if (sv.status?.state === STREAM_VOICE_STATE.STARTING) {
              clearReadyGraceTimer();
            }
            const ready =
              sv.status?.state === STREAM_VOICE_STATE.LISTENING ||
              Boolean(sv.voiceAudio) ||
              Boolean(sv.voiceTranscript) ||
              Boolean(sv.userSpeech) ||
              sv.ackMicSeq !== undefined;
            if (ready) {
              if (!markStreamVoiceEstablished(outMessages)) return;
              if (s.streamVoiceTurnActive) armStreamVoiceTurnTimer();
            } else {
              for (const outMsg of outMessages) extraServerMessages.push(outMsg);
            }
          } else {
            for (const outMsg of outMessages) {
              try {
                s.client?.send(outMsg);
              } catch {
                closeSession(s, 1011, "client send failed", "client_send_error");
                return;
              }
            }
            if (hasAssistantOutput && s.streamVoiceTurnActive) {
              armStreamVoiceTurnTimer();
            }
            if (sv.status?.state === STREAM_VOICE_STATE.LISTENING && s.streamVoiceTurnActive) {
              flushStreamVoiceTurnComplete(true);
              if (isClosed(s)) return;
            } else if (
              sv.status?.state === STREAM_VOICE_STATE.LISTENING &&
              s.streamVoiceUserTurnPending &&
              !s.streamVoiceTurnActive
            ) {
              // Back to LISTENING with a pending user turn and no output: complete the empty turn.
              armEmptyTurnTimer();
            }
            if (sv.status?.state === STREAM_VOICE_STATE.FAILED) {
              const reasonName = STREAM_VOICE_FAILURE_REASON_NAME[sv.status.failureReason] ?? "OTHER";
              const rawDetail = sv.status.message?.trim() || reasonName;
              const detail = redactGrpcMessage(rawDetail);
              if (sv.status.failureReason === 5) {
                const category = classifyPermissionDenied(rawDetail, headerErrorReasons);
                const wsReason = formatPermissionDeniedCloseReason(category, detail);
                const errorFrame = buildPermissionDeniedErrorFrame(category, detail);
                closeSession(s, 1008, wsReason, "permission_denied", GRPC_PERMISSION_DENIED, category, detail, errorFrame);
                return;
              }
              const grpcCode = sv.status.failureReason === 2 ? GRPC_RESOURCE_EXHAUSTED : GRPC_UNAVAILABLE;
              closeSession(s, wsCloseCodeForGrpc(grpcCode), detail || "stream voice failed", "upstream_error", grpcCode, undefined, detail);
              return;
            }
            if (sv.status?.state === STREAM_VOICE_STATE.STOPPING) {
              flushStreamVoiceTurnComplete(true);
              if (isClosed(s)) return;
              closeSession(s, 1000, "stream stopped", "ok", GRPC_OK);
              return;
            }
          }
          continue;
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
        if (decoded.usageMetadata) {
          if (decoded.isTurnComplete) {
            s.pendingUsage = undefined;
            recordGeminiLiveUsage(s, decoded.usageMetadata, "turn_complete");
          } else if (decoded.json.serverContent === undefined) {
            // Standalone usageMetadata frame (commonly emitted immediately after turnComplete).
            s.pendingUsage = undefined;
            recordGeminiLiveUsage(s, decoded.usageMetadata, "usage_metadata");
          } else {
            s.pendingUsage = decoded.usageMetadata;
          }
        } else if (decoded.isTurnComplete) {
          flushPendingGeminiLiveUsage(s, "turn_complete");
        }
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
      if (rawMsg !== undefined) {
        headerMessage = decodeGrpcMessage(Array.isArray(rawMsg) ? rawMsg.join("; ") : String(rawMsg));
      }
      collectStatusDetails(trailers);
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
        if (attemptOpts.protocol === "stream-voice" && status === "ok" && s.streamVoiceTurnActive) {
          flushStreamVoiceTurnComplete(true);
          if (isClosed(s)) return;
        }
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

async function connectAndEstablish(
  s: GeminiLiveSession,
  setupFrame: Uint8Array,
  setupMessage: Record<string, unknown>,
): Promise<void> {
  const timeoutMs = s.options.setupTimeoutMs ?? GEMINI_LIVE_SETUP_TIMEOUT_MS;
  const deadline = s.startedAtMs + timeoutMs;
  const excluded = new Set<string>();
  const nowMs = s.deps.now().getTime();

  let lastGrpcStatus: number | undefined;
  let lastReason: string | undefined;
  let lastErrorCategory: PermissionDeniedCategory | undefined;
  let lastGrpcDetail: string | undefined;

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
      const wsReason =
        lastGrpcStatus === GRPC_PERMISSION_DENIED && lastErrorCategory
          ? formatPermissionDeniedCloseReason(lastErrorCategory, lastGrpcDetail ?? "")
          : reason;
      const errorFrame =
        lastGrpcStatus === GRPC_PERMISSION_DENIED && lastErrorCategory
          ? buildPermissionDeniedErrorFrame(lastErrorCategory, lastGrpcDetail ?? "")
          : undefined;
      closeSession(s, wsCode, wsReason, reason, lastGrpcStatus, lastErrorCategory, lastGrpcDetail, errorFrame);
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

    // Consumer Antigravity companion projects reject `x-goog-user-project` with
    // PERMISSION_DENIED (no `serviceusage.services.use` grant), so omit it first.
    const primaryProtocol = s.upstreamProtocol;
    let activeAttempt: AttemptOptions =
      primaryProtocol === "stream-voice"
        ? { grpcPath: GEMINI_LIVE_STREAM_VOICE_GRPC_PATH, protocol: "stream-voice" }
        : { grpcPath: GEMINI_LIVE_GRPC_PATH, protocol: "bidi" };
    let activeSetupMsg = setupMessage;
    let activeSetupFrame = setupFrame;
    let result = await attemptUpstreamStream(
      s,
      accessToken,
      activeSetupFrame,
      deadline - s.deps.now().getTime(),
      activeAttempt,
    );

    // gRPC 16 UNAUTHENTICATED: run 1 locked Gemini token refresh and retry once on the same member.
    if (result.kind === "grpc-error" && result.grpcStatus === GRPC_UNAUTHENTICATED && s.phase === "connecting") {
      try {
        const refreshed = await s.deps.creds.refreshAfter401("gemini", member, accessToken);
        if (s.phase !== "connecting") return;
        accessToken = refreshed.accessToken;
        projectId = refreshed.projectId ?? projectId;
        result = await attemptUpstreamStream(
          s,
          accessToken,
          activeSetupFrame,
          deadline - s.deps.now().getTime(),
          activeAttempt,
        );
      } catch {
        // Refresh failed; fall through to pool failover or close.
      }
    }

    // gRPC 3 INVALID_ARGUMENT on BidiGenerateContent: if aicode.googleapis.com rejects the
    // requested model name or AUDIO output modality, retry on the same member with the supported
    // upstream live model (when allowed by `app.models`) and/or TEXT response modality.
    if (
      activeAttempt.protocol === "bidi" &&
      result.kind === "grpc-error" &&
      result.grpcStatus === GRPC_INVALID_ARGUMENT &&
      s.phase === "connecting"
    ) {
      const currentModel = normalizeGeminiLiveModel(
        typeof (activeSetupMsg.setup as Record<string, unknown> | undefined)?.model === "string"
          ? ((activeSetupMsg.setup as Record<string, unknown>).model as string)
          : "",
      );
      if (
        isGeminiLiveInvalidModelError(result.message) &&
        currentModel !== GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL &&
        isModelAllowedForApp(s.app, GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL)
      ) {
        const rem = deadline - s.deps.now().getTime();
        if (rem > 0) {
          activeSetupMsg = rewriteSetupMessage(activeSetupMsg, { model: GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL });
          activeSetupFrame = encodeGrpcFrame(encodeClientMessage(activeSetupMsg).bytes);
          const next = await attemptUpstreamStream(s, accessToken, activeSetupFrame, rem, activeAttempt);
          if (next.kind === "established") {
            s.model = GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL;
          }
          result = next;
        }
      }

      if (
        result.kind === "grpc-error" &&
        result.grpcStatus === GRPC_INVALID_ARGUMENT &&
        isGeminiLiveTextOnlyModelError(result.message) &&
        s.phase === "connecting"
      ) {
        const rem = deadline - s.deps.now().getTime();
        if (rem > 0) {
          activeSetupMsg = rewriteSetupMessage(activeSetupMsg, { responseModalities: ["TEXT"] });
          activeSetupFrame = encodeGrpcFrame(encodeClientMessage(activeSetupMsg).bytes);
          const next = await attemptUpstreamStream(s, accessToken, activeSetupFrame, rem, activeAttempt);
          if (next.kind === "established") {
            const finalModel = (activeSetupMsg.setup as Record<string, unknown> | undefined)?.model;
            if (typeof finalModel === "string" && finalModel.trim()) {
              s.model = finalModel.trim();
            }
          }
          result = next;
        }
      }
    }

    // gRPC 7 PERMISSION_DENIED (non-scope): try alternate gRPC path (v1main for bidi) and, if the
    // account carries a projectId, `x-goog-user-project` before burning the member.
    // Keep the primary PERMISSION_DENIED result when all fallbacks fail so a secondary
    // managed-project `x-goog-user-project` rejection never masks the root diagnostic.
    if (result.kind === "grpc-error" && result.grpcStatus === GRPC_PERMISSION_DENIED && s.phase === "connecting") {
      const firstCategory = classifyPermissionDenied(result.message, result.errorReasons);
      if (firstCategory !== "scope" && firstCategory !== "location") {
        const cleanProject = projectId?.trim();
        const fallbacks: AttemptOptions[] =
          activeAttempt.protocol === "stream-voice"
            ? cleanProject
              ? [{ grpcPath: GEMINI_LIVE_STREAM_VOICE_GRPC_PATH, protocol: "stream-voice" as const, userProject: cleanProject }]
              : []
            : firstCategory === "project" && cleanProject
              ? [
                  { grpcPath: GEMINI_LIVE_GRPC_PATH, protocol: "bidi" as const, userProject: cleanProject },
                  { grpcPath: GEMINI_LIVE_GRPC_PATH_V1MAIN, protocol: "bidi" as const },
                ]
              : [
                  { grpcPath: GEMINI_LIVE_GRPC_PATH_V1MAIN, protocol: "bidi" as const },
                  ...(cleanProject ? [{ grpcPath: GEMINI_LIVE_GRPC_PATH, protocol: "bidi" as const, userProject: cleanProject }] : []),
                ];

        for (const fallback of fallbacks) {
          if (!isConnecting(s)) break;
          const rem = deadline - s.deps.now().getTime();
          if (rem <= 0) break;
          const next = await attemptUpstreamStream(s, accessToken, activeSetupFrame, rem, fallback);
          if (next.kind === "established" || next.kind === "aborted") {
            activeAttempt = fallback;
            result = next;
            break;
          }
          if (
            next.grpcStatus === GRPC_PERMISSION_DENIED &&
            classifyPermissionDenied(next.message, next.errorReasons) === "scope"
          ) {
            activeAttempt = fallback;
            result = next;
            break;
          }
        }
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
      // Old token lacking `aicode` scope or project refusal: exclude only for this live attempt, never suspend for cloudcode-pa.
      const errorCategory = classifyPermissionDenied(result.message, result.errorReasons);
      const grpcDetail = redactGrpcMessage(result.message, projectId);
      lastErrorCategory = errorCategory;
      lastGrpcDetail = grpcDetail;
      s.log(
        JSON.stringify({
          event: "gemini_live_permission_denied",
          app: s.app.name,
          provider: "gemini",
          identity: member,
          model: s.model,
          grpcStatus: GRPC_PERMISSION_DENIED,
          errorCategory,
          grpcDetail,
          grpcPath: activeAttempt.grpcPath,
          sentUserProject: Boolean(activeAttempt.userProject?.trim()),
        }),
      );
      excluded.add(member);
      lastReason = "permission_denied";
      if (s.app.target.kind === "pin") {
        const wsReason = formatPermissionDeniedCloseReason(errorCategory, grpcDetail);
        const errorFrame = buildPermissionDeniedErrorFrame(errorCategory, grpcDetail);
        closeSession(
          s,
          1008,
          wsReason,
          "permission_denied",
          GRPC_PERMISSION_DENIED,
          errorCategory,
          grpcDetail,
          errorFrame,
        );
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
    const grpcDetail = redactGrpcMessage(result.message, projectId);
    const wsReason = grpcDetail
      ? truncateUtf8(`upstream error (grpc ${result.grpcStatus}): ${grpcDetail}`, WS_CLOSE_REASON_MAX_BYTES)
      : "upstream error";
    closeSession(s, wsCloseCodeForGrpc(result.grpcStatus), wsReason, "upstream_error", result.grpcStatus, undefined, grpcDetail);
    return;
  }
}
