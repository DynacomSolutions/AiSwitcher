/**
 * Live voice debug recorder.
 *
 * Pure TypeScript with no React or browser dependencies, so the root `bun test` can import it.
 * It keeps a bounded ring buffer of redacted engine and wire events plus counters that the
 * Voice Debug Drawer renders. It never stores audio payloads, SDP bodies, credentials or
 * system prompts: those are reduced to sizes before they enter the buffer.
 */

export type VoiceDebugDirection = "in" | "out" | "engine";

export interface VoiceDebugEvent {
  /** Monotonic sequence number, unique inside one recorder. */
  seq: number;
  /** Epoch milliseconds. */
  time: number;
  direction: VoiceDebugDirection;
  /** Agent ID, or null for room-level events. */
  agent: string | null;
  /** Provider ID (codex, grok, gemini), or null for room-level events. */
  provider: string | null;
  kind: string;
  /** Redacted, length-capped summary. Never holds audio, SDP or secrets. */
  detail: string;
}

export interface VoiceDebugCounters {
  bargeIns: number;
  cancels: number;
  bufferClears: number;
  createsSent: number;
  createsRejected: number;
  turnsCompleted: number;
  watchdogs: number;
  droppedChunks: number;
  userTurns: number;
  userFinals: number;
  floorGrants: number;
  floorReleases: number;
  forcedReleases: number;
}

export type VoiceDebugCounterName = keyof VoiceDebugCounters;

export interface VoiceDebugAgentRow {
  agentId: string;
  name: string;
  provider: string;
  state: string;
  /** Milliseconds spent in the current `thinking` state, or null when not thinking. */
  thinkingForMs: number | null;
  suppressed: boolean;
  hasActiveResponse: boolean;
  pendingToolCalls: number;
  activeSources: number;
  discardUntilBoundary: boolean;
  isEar: boolean;
}

export interface VoiceDebugSnapshot {
  time: number;
  floor: {
    holderId: string | null;
    holderName: string | null;
    /** Milliseconds since the holder received the floor, or null when free. */
    ageMs: number | null;
    /** Milliseconds until the lease expires, or null when no lease runs. */
    leaseRemainingMs: number | null;
  };
  userSpeaking: boolean;
  pttPressed: boolean;
  earId: string | null;
  roomMode: string;
  micMode: string;
  speakerQueue: string[];
  lastSpeakerId: string | null;
  openQuestionOwnerId: string | null;
  activeUserTurn: {
    id: string | null;
    hasFinal: boolean;
    textLength: number;
    awaitingFinalForDispatch: boolean;
  };
  counters: VoiceDebugCounters;
  agents: VoiceDebugAgentRow[];
  events: VoiceDebugEvent[];
}

export const VOICE_DEBUG_MAX_EVENTS = 400;
export const VOICE_DEBUG_AUDIO_COALESCE_MS = 500;
export const VOICE_DEBUG_NOTIFY_INTERVAL_MS = 250;
const MAX_DETAIL_CHARS = 240;
const MAX_STRING_VALUE_CHARS = 80;

export function emptyVoiceDebugCounters(): VoiceDebugCounters {
  return {
    bargeIns: 0,
    cancels: 0,
    bufferClears: 0,
    createsSent: 0,
    createsRejected: 0,
    turnsCompleted: 0,
    watchdogs: 0,
    droppedChunks: 0,
    userTurns: 0,
    userFinals: 0,
    floorGrants: 0,
    floorReleases: 0,
    forcedReleases: 0,
  };
}

/** Byte length of the data a base64 string decodes to. */
export function base64ByteLength(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (b64.endsWith("==")) padding = 2;
  else if (b64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

const SECRET_KEY_RE =
  /(token|secret|password|passwd|authorization|api[-_]?key|credential|bearer|cookie|private[-_]?key)/i;
const AUDIO_KEY_RE = /^(audio|data|pcm|samples|inlinedata|mediachunks|delta_audio)$/i;
const SDP_KEY_RE = /^(sdp|offer|answer)$/i;
const BULKY_KEY_RE = /^(instructions|systeminstruction|system_instruction)$/i;
const SECRET_VALUE_RE =
  /^(sk-|xai-|gsk_|AIza|ghp_|gho_|ghs_|ya29\.|Bearer\s|eyJ[A-Za-z0-9_-]{8,}\.)/;

function looksLikeSecretValue(value: string): boolean {
  if (SECRET_VALUE_RE.test(value)) return true;
  // Long unbroken base64 or hex runs are never useful in a debug line.
  return value.length >= 200 && /^[A-Za-z0-9+/=_-]+$/.test(value);
}

function sanitize(value: unknown, key: string, depth: number): unknown {
  if (SECRET_KEY_RE.test(key)) return "[redacted]";
  if (BULKY_KEY_RE.test(key) && value !== null && typeof value === "object") {
    const size = Array.isArray(value) ? value.length : Object.keys(value as object).length;
    let bytes = 0;
    try {
      bytes = JSON.stringify(value)?.length ?? 0;
    } catch {
      bytes = 0;
    }
    return `[omitted ${Array.isArray(value) ? "items" : "keys"}=${size} chars=${bytes}]`;
  }
  if (typeof value === "string") {
    if (SDP_KEY_RE.test(key)) return `[sdp ${value.length} chars]`;
    if (AUDIO_KEY_RE.test(key)) return `[${base64ByteLength(value)} bytes]`;
    if (BULKY_KEY_RE.test(key)) return `[${value.length} chars]`;
    if (looksLikeSecretValue(value)) return "[redacted]";
    if (value.length > MAX_STRING_VALUE_CHARS) {
      return `${value.slice(0, MAX_STRING_VALUE_CHARS)}...(+${value.length - MAX_STRING_VALUE_CHARS})`;
    }
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return "[nested]";
  if (Array.isArray(value)) {
    if (/^tools$/i.test(key) || /^functionDeclarations$/i.test(key)) return `[${value.length} tools]`;
    if (AUDIO_KEY_RE.test(key)) return `[${value.length} items]`;
    return value.slice(0, 6).map((item) => sanitize(item, key, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = sanitize(v, k, depth + 1);
  }
  return out;
}

/** Returns a redacted single-line JSON summary of any value. Never throws. */
export function redactForDebug(value: unknown): string {
  try {
    const clean = sanitize(value, "", 0);
    const text = typeof clean === "string" ? clean : JSON.stringify(clean);
    if (text.length > MAX_DETAIL_CHARS) return `${text.slice(0, MAX_DETAIL_CHARS)}...`;
    return text;
  } catch {
    return "[unserialisable]";
  }
}

/** Scrubs free text: bearer values, `key=value` secrets, known token prefixes and long base64 runs. */
export function scrubDebugText(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer [redacted]")
    .replace(
      /\b((?:[A-Za-z0-9_-]*(?:token|secret|password|api[-_]?key|authorization|credential)[A-Za-z0-9_-]*))\s*[=:]\s*[^\s"',}]+/gi,
      "$1=[redacted]",
    )
    .replace(/\b(?:sk|xai|gsk|ghp|gho|ghs|tok)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(?:AIza|ya29\.)[A-Za-z0-9_.-]{12,}/g, "[redacted]")
    .replace(/[A-Za-z0-9+/=_-]{120,}/g, "[long value redacted]");
}

export interface DebugFrameSummary {
  kind: string;
  detail: string;
  /** Set when the frame carries audio. The caller coalesces these instead of logging each one. */
  audioBytes?: number;
}

function isAudioDeltaType(type: string): boolean {
  return type === "response.output_audio.delta" || type === "response.audio.delta";
}

/** Summarises one wire frame for the debug log without ever including audio, SDP or credentials. */
export function summarizeWireFrame(payload: Record<string, unknown>): DebugFrameSummary {
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "input_audio_buffer.append" && typeof payload.audio === "string") {
    return { kind: "audio", detail: "", audioBytes: base64ByteLength(payload.audio) };
  }
  if (isAudioDeltaType(type) && typeof payload.delta === "string") {
    return { kind: "audio", detail: "", audioBytes: base64ByteLength(payload.delta) };
  }
  const realtimeInput = (payload.realtimeInput ?? payload.realtime_input) as
    | { mediaChunks?: Array<{ data?: unknown }> }
    | undefined;
  if (realtimeInput && Array.isArray(realtimeInput.mediaChunks)) {
    let bytes = 0;
    for (const chunk of realtimeInput.mediaChunks) {
      if (typeof chunk?.data === "string") bytes += base64ByteLength(chunk.data);
    }
    if (bytes > 0) return { kind: "audio", detail: "", audioBytes: bytes };
  }
  const serverContent = payload.serverContent as Record<string, unknown> | undefined;
  if (serverContent && typeof serverContent === "object") {
    const flags: string[] = [];
    let audioBytes = 0;
    const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
    if (Array.isArray(modelTurn?.parts)) {
      for (const part of modelTurn.parts) {
        const inline = part.inlineData as { data?: unknown } | undefined;
        if (typeof inline?.data === "string") audioBytes += base64ByteLength(inline.data);
        else if (typeof part.text === "string") flags.push(`text(${part.text.length})`);
      }
    }
    const outTr = serverContent.outputTranscription as { text?: unknown } | undefined;
    if (typeof outTr?.text === "string") flags.push(`outputTranscription(${outTr.text.length})`);
    const inTr = serverContent.inputTranscription as { text?: unknown; finished?: unknown } | undefined;
    if (inTr && typeof inTr === "object") {
      const len = typeof inTr.text === "string" ? inTr.text.length : 0;
      flags.push(`inputTranscription(${len}${inTr.finished === true ? ",finished" : ""})`);
    }
    if (serverContent.interrupted === true) flags.push("interrupted");
    if (serverContent.turnComplete === true) flags.push("turnComplete");
    if (audioBytes > 0 && flags.length === 0) {
      return { kind: "audio", detail: "", audioBytes };
    }
    if (audioBytes > 0) flags.unshift(`audio(${audioBytes}b)`);
    return { kind: "serverContent", detail: flags.join(" ") };
  }
  const clientContent = (payload.clientContent ?? payload.client_content) as
    | { turns?: unknown; turnComplete?: unknown }
    | undefined;
  if (clientContent && typeof clientContent === "object") {
    return {
      kind: "clientContent",
      detail: redactForDebug({ turnComplete: clientContent.turnComplete, turns: clientContent.turns }),
    };
  }
  if (type) {
    const { type: _type, ...rest } = payload;
    void _type;
    const detail = Object.keys(rest).length > 0 ? redactForDebug(rest) : "";
    return { kind: type, detail };
  }
  const topKey = Object.keys(payload)[0] ?? "frame";
  const rest = payload[topKey];
  return { kind: topKey, detail: redactForDebug(rest) };
}

interface AudioAggregate {
  direction: VoiceDebugDirection;
  agent: string | null;
  provider: string | null;
  startedAt: number;
  chunks: number;
  bytes: number;
}

export interface VoiceDebugRecorderOptions {
  now?: () => number;
  maxEvents?: number;
  coalesceMs?: number;
  notifyIntervalMs?: number;
}

export class VoiceDebugRecorder {
  private events: VoiceDebugEvent[] = [];
  private counters: VoiceDebugCounters = emptyVoiceDebugCounters();
  private seq = 0;
  private readonly audioAgg = new Map<string, AudioAggregate>();
  private readonly listeners = new Set<() => void>();
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  private notifyDirty = false;
  private readonly nowFn: () => number;
  private readonly maxEvents: number;
  private readonly coalesceMs: number;
  private readonly notifyIntervalMs: number;

  constructor(options: VoiceDebugRecorderOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.maxEvents = Math.max(1, options.maxEvents ?? VOICE_DEBUG_MAX_EVENTS);
    this.coalesceMs = options.coalesceMs ?? VOICE_DEBUG_AUDIO_COALESCE_MS;
    this.notifyIntervalMs = options.notifyIntervalMs ?? VOICE_DEBUG_NOTIFY_INTERVAL_MS;
  }

  /** Records one event. Pending audio summaries for the same agent are written first to keep order. */
  log(
    direction: VoiceDebugDirection,
    kind: string,
    detail = "",
    ctx?: { agent?: string | null; provider?: string | null },
  ): void {
    const agent = ctx?.agent ?? null;
    this.flushAudio(agent);
    const scrubbed = scrubDebugText(detail);
    this.push({
      direction,
      agent,
      provider: ctx?.provider ?? null,
      kind,
      detail: scrubbed.length > MAX_DETAIL_CHARS ? `${scrubbed.slice(0, MAX_DETAIL_CHARS)}...` : scrubbed,
    });
    this.scheduleNotify();
  }

  /** Records a wire frame. Audio frames are coalesced to one summary per window and agent. */
  frame(
    direction: "in" | "out",
    payload: Record<string, unknown>,
    ctx?: { agent?: string | null; provider?: string | null },
  ): DebugFrameSummary {
    const summary = summarizeWireFrame(payload);
    if (summary.audioBytes !== undefined) {
      this.audio(direction, summary.audioBytes, ctx);
    } else {
      this.log(direction, summary.kind, summary.detail, ctx);
    }
    return summary;
  }

  /** Adds an audio chunk to the running per-agent summary. Only byte counts are kept. */
  audio(
    direction: "in" | "out",
    bytes: number,
    ctx?: { agent?: string | null; provider?: string | null },
  ): void {
    const agent = ctx?.agent ?? null;
    const key = `${direction}:${agent ?? ""}`;
    const now = this.nowFn();
    const existing = this.audioAgg.get(key);
    if (existing && now - existing.startedAt >= this.coalesceMs) {
      this.flushAudioKey(key);
    }
    const agg = this.audioAgg.get(key);
    if (agg) {
      agg.chunks += 1;
      agg.bytes += bytes;
    } else {
      this.audioAgg.set(key, {
        direction,
        agent,
        provider: ctx?.provider ?? null,
        startedAt: now,
        chunks: 1,
        bytes,
      });
    }
    this.scheduleNotify();
  }

  count(name: VoiceDebugCounterName, by = 1): void {
    this.counters[name] += by;
    this.scheduleNotify();
  }

  getCounters(): VoiceDebugCounters {
    return { ...this.counters };
  }

  /**
   * Returns the buffered events without flushing young audio buckets, so a 4 Hz read never splits
   * a summary window. Buckets older than the coalesce window are flushed.
   */
  getEventsSnapshot(): VoiceDebugEvent[] {
    const now = this.nowFn();
    for (const [key, agg] of [...this.audioAgg.entries()]) {
      if (now - agg.startedAt >= this.coalesceMs) this.flushAudioKey(key);
    }
    return this.events.slice();
  }

  /** Flushes every pending audio summary now. */
  flushAudioSummaries(): void {
    this.flushAudio(undefined);
  }

  /** Returns the buffered events, oldest first. Pending audio summaries are flushed first. */
  getEvents(): VoiceDebugEvent[] {
    this.flushAudio(undefined);
    return this.events.slice();
  }

  clear(): void {
    this.events = [];
    this.audioAgg.clear();
    this.counters = emptyVoiceDebugCounters();
    this.scheduleNotify();
  }

  /** Subscribes to changes. Notifications fire at most once per interval (4 Hz by default). */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.notifyTimer !== null) {
      clearTimeout(this.notifyTimer);
      this.notifyTimer = null;
    }
    this.listeners.clear();
  }

  private push(partial: Omit<VoiceDebugEvent, "seq" | "time">): void {
    this.seq += 1;
    this.events.push({ seq: this.seq, time: this.nowFn(), ...partial });
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
  }

  /** `undefined` flushes every agent. A string or null flushes only that agent. */
  private flushAudio(agent: string | null | undefined): void {
    for (const [key, agg] of [...this.audioAgg.entries()]) {
      if (agent === undefined || agg.agent === agent) this.flushAudioKey(key);
    }
  }

  private flushAudioKey(key: string): void {
    const agg = this.audioAgg.get(key);
    if (!agg) return;
    this.audioAgg.delete(key);
    this.push({
      direction: agg.direction,
      agent: agg.agent,
      provider: agg.provider,
      kind: "audio",
      detail: `${agg.chunks} chunks, ${agg.bytes} bytes`,
    });
  }

  private scheduleNotify(): void {
    if (this.listeners.size === 0) return;
    if (this.notifyTimer !== null) {
      this.notifyDirty = true;
      return;
    }
    this.fireListeners();
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      if (this.notifyDirty) {
        this.notifyDirty = false;
        this.scheduleNotify();
      }
    }, this.notifyIntervalMs);
  }

  private fireListeners(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A faulty debug listener must never break the voice engine.
      }
    }
  }
}

/** A holder stuck in `thinking` longer than this turns the floor chip red. */
export const STUCK_THINKING_MS = 10_000;

export function formatDebugSeconds(ms: number | null): string {
  if (ms === null) return "-";
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Longest `thinking` time among all agents, with the agent name. Null when nobody is thinking. */
export function longestThinking(snapshot: VoiceDebugSnapshot): { name: string; ms: number } | null {
  let best: { name: string; ms: number } | null = null;
  for (const agent of snapshot.agents) {
    if (agent.thinkingForMs === null) continue;
    if (best === null || agent.thinkingForMs > best.ms) best = { name: agent.name, ms: agent.thinkingForMs };
  }
  return best;
}

/** Floor status chip text and tone. Turns `stuck` (red) after 10 s in `thinking`. */
export function floorChip(snapshot: VoiceDebugSnapshot): { label: string; tone: "free" | "held" | "stuck" } {
  const stuck = longestThinking(snapshot);
  if (stuck && stuck.ms >= STUCK_THINKING_MS) {
    return { label: `${stuck.name} thinking ${formatDebugSeconds(stuck.ms)}`, tone: "stuck" };
  }
  if (snapshot.floor.holderId !== null) {
    const who = snapshot.floor.holderName ?? snapshot.floor.holderId;
    return { label: `Floor: ${who} ${formatDebugSeconds(snapshot.floor.ageMs)}`, tone: "held" };
  }
  return { label: "Floor: free", tone: "free" };
}

export interface DebugShortcutEvent {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
}

/** True for a plain Shift+D that is not typed into an input, textarea, select or editable element. */
export function shouldHandleDebugShortcut(event: DebugShortcutEvent): boolean {
  if (event.repeat) return false;
  if (!event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key !== "D" && event.key !== "d") return false;
  const target = event.target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?(name: string): string | null;
  } | null | undefined;
  if (target) {
    const tag = (target.tagName ?? "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return false;
    if (target.isContentEditable === true) return false;
    const role = target.getAttribute?.("role");
    if (role === "textbox" || role === "combobox" || role === "searchbox") return false;
  }
  return true;
}
