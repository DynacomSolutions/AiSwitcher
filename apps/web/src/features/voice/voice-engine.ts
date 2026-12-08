import { api } from "../../lib/api";
import { assertSecureUrl } from "../../lib/secure-url";
import type { VoiceProviderId, VoiceSessionInfo } from "../../types/api";
import {
  appendGeminiHistoryTurn,
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  CALM_SERVER_VAD,
  deriveGeminiStreamUrl,
  findMentionedAgent,
  GEMINI_INPUT_DEBOUNCE_MS,
  GEMINI_PTT_FLUSH_WAIT_MS,
  isAlreadyHasActiveResponseError,
  isBenignCancelRaceError,
  isTextOnlyGeminiLiveModel,
  joinTranscriptChunks,
  MAX_AGENT_HOPS,
  ROUND_TABLE_COOLDOWN_MS,
  THINKING_WATCHDOG_MS,
  truncateTranscriptAtSpokenPosition,
  VOICE_T3_TOOLS,
  type GeminiContentTurn,
  type MicMode,
  type RoomMode,
  type ServerVadConfig,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
  type VoiceState,
} from "./model";

export {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  MAX_AGENT_HOPS,
  ROUND_TABLE_COOLDOWN_MS,
  THINKING_WATCHDOG_MS,
};

export interface VoicePlaybackProgress {
  agentId: string;
  spokenMs: number;
  totalAudioMs: number | null;
  spokenRatio: number;
  spokenCharIndex?: number;
  isSpeaking: boolean;
}

export interface VoiceRoomCallbacks {
  onSnapshotChange: (snapshot: VoiceRoomSnapshot) => void;
  onError: (agentId: string, agentName: string, message: string) => void;
  onUserTranscript: (text: string) => void;
  onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => void;
  onPlaybackProgress?: (progress: VoicePlaybackProgress) => void;
  onAssistantInterrupted?: (
    agentId: string,
    truncatedText: string,
    spokenCharIndex: number,
    alreadyFinalized: boolean,
  ) => void;
  onToolSendToThread: (
    agentId: string,
    text: string,
    opts?: { threadId?: string; environmentId?: string },
  ) => Promise<{ ok: boolean; detail?: string }>;
  onToolCreateThread?: (
    agentId: string,
    opts: { projectId: string; title: string; prompt?: string; environmentId?: string },
  ) => Promise<{ ok: boolean; thread?: unknown; detail?: string }>;
  getDefaultEnvironmentId?: () => string | undefined;
  onAnalysersReady: (input: AnalyserNode | null, output: AnalyserNode | null) => void;
}

export interface VoiceRoomApiClient {
  createVoiceSession: typeof api.createVoiceSession;
  exchangeVoiceCodexOffer: typeof api.exchangeVoiceCodexOffer;
  getVoiceT3Projects?: typeof api.getVoiceT3Projects;
  getVoiceT3Threads?: typeof api.getVoiceT3Threads;
  getVoiceT3Thread?: typeof api.getVoiceT3Thread;
  createVoiceT3Thread?: typeof api.createVoiceT3Thread;
  sendVoiceT3Message?: typeof api.sendVoiceT3Message;
}

export interface VoiceAgentConnectOptions {
  agent: VoiceAgentSlot;
  instructions: string;
  micMode: MicMode;
  muted: boolean;
  roomMode: RoomMode;
}

function float32ToPcm16Base64(input: Float32Array): string {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(len / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

function downsample(buffer: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return buffer;
  const ratio = fromRate / toRate;
  const newLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(buffer.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += buffer[j];
      count++;
    }
    result[i] = count > 0 ? sum / count : 0;
  }
  return result;
}

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: BrowserSpeechRecognitionAlternative;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex?: number;
  results: {
    length: number;
    [index: number]: BrowserSpeechRecognitionResult;
  };
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onspeechend: (() => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

interface AgentSession {
  agent: VoiceAgentSlot;
  state: VoiceState;
  error: string | null;
  closed: boolean;
  connectGen: number;
  ws: WebSocket | null;
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  remoteAudioEl: HTMLAudioElement | null;
  outputGain: GainNode | null;
  remoteSource: MediaStreamAudioSourceNode | null;
  remoteAnalyser: AnalyserNode | null;
  activeSources: Set<AudioBufferSourceNode>;
  nextPlayTime: number;
  speakingResetTimer: number | null;
  thinkingTimer: number | null;
  remoteAudioMonitorId: number | null;
  webrtcSpeaking: boolean;
  webrtcSilenceSince: number;
  speechSynthActive: boolean;
  hasActiveResponse: boolean;
  activeAbortController: AbortController | null;
  geminiUseHttpFallback: boolean;
  geminiChatUrl: string | null;
  geminiToken: string | null;
  geminiInstructions: string;
  geminiHistory: GeminiContentTurn[];
  geminiInputTranscriptBuffer: string;
  geminiInputDebounceTimer: number | null;
  geminiPttCommitPending: boolean;
  geminiPttShouldRespond: boolean;
  geminiPttCommitTimer: number | null;
  geminiReceivedWsTranscription: boolean;
  geminiSpeechFinalBuffer: string;
  geminiSpeechInterim: string;
  speechRecognition: BrowserSpeechRecognition | null;
  speechRecognitionRunning: boolean;
  speechRecognitionDisabled: boolean;
  assistantDraft: string;
  pendingFinalTranscript: string | null;
  lastFinalizedTranscript: string | null;
  pcmRate: number | null;
  onPcmChunk: ((pcm16Base64: string) => void) | null;
  suppressedTurn: boolean;
  setupComplete: boolean;
  micTrack: MediaStreamTrack | null;
  ownsMicTrack: boolean;
  currentAssistantItemId: string | null;
  playbackStartAudioTime: number | null;
  webrtcPlaybackStartWallMs: number | null;
  totalQueuedAudioMs: number;
  playbackProgressTimer: number | null;
  ttsUtterance: SpeechSynthesisUtterance | null;
  ttsSpokenCharIndex: number | undefined;
  ttsTextLength: number;
  textOnlyGemini: boolean;
  audioPlayedForTurn: boolean;
}

export interface VoiceRoomEngineOptions {
  thinkingTimeoutMs?: number;
  geminiInputDebounceMs?: number;
  geminiPttFlushWaitMs?: number;
}

export class VoiceRoomEngine {
  private callbacks: VoiceRoomCallbacks;
  private apiClient: VoiceRoomApiClient;
  private sessions = new Map<string, AgentSession>();
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private inputAnalyser: AnalyserNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private audioSetupPromise: Promise<void> | null = null;
  private audioSetupGen = 0;

  private muted = false;
  private micMode: MicMode = "open";
  private pttPressed = false;
  private roomMode: RoomMode = "round-table";

  private speakingAgentId: string | null = null;
  private lastSpeakerId: string | null = null;
  private speakerQueue: string[] = [];
  private roundTableTimer: number | null = null;
  private agentHopCount = 0;
  private hopsExhausted = false;

  private lastUserTranscript = "";
  private lastUserTranscriptAt = 0;
  private thinkingTimeoutMs: number;
  private geminiInputDebounceMs: number;
  private geminiPttFlushWaitMs: number;

  constructor(
    callbacks: VoiceRoomCallbacks,
    apiClient: VoiceRoomApiClient = api,
    options?: VoiceRoomEngineOptions,
  ) {
    this.callbacks = callbacks;
    this.apiClient = apiClient;
    this.thinkingTimeoutMs = options?.thinkingTimeoutMs ?? THINKING_WATCHDOG_MS;
    this.geminiInputDebounceMs = options?.geminiInputDebounceMs ?? GEMINI_INPUT_DEBOUNCE_MS;
    this.geminiPttFlushWaitMs = options?.geminiPttFlushWaitMs ?? GEMINI_PTT_FLUSH_WAIT_MS;
  }

  getSnapshot(): VoiceRoomSnapshot {
    const agents: VoiceRoomSnapshot["agents"] = {};
    for (const [id, session] of this.sessions) {
      agents[id] = {
        agentId: id,
        state: session.state,
        error: session.error,
      };
    }
    return {
      agents,
      speakingAgentId: this.speakingAgentId,
      roomMode: this.roomMode,
      agentHopCount: this.agentHopCount,
      maxAgentHops: MAX_AGENT_HOPS,
      hopsExhausted: this.hopsExhausted,
    };
  }

  private emitSnapshot(): void {
    this.callbacks.onSnapshotChange(this.getSnapshot());
  }

  private getJoinedSessions(): AgentSession[] {
    const out: AgentSession[] = [];
    for (const s of this.sessions.values()) {
      if (!s.closed && s.state !== "idle" && s.state !== "error") {
        out.push(s);
      }
    }
    return out;
  }

  private getActiveLiveSessions(): AgentSession[] {
    const out: AgentSession[] = [];
    for (const s of this.sessions.values()) {
      if (!s.closed && (s.state === "listening" || s.state === "thinking" || s.state === "speaking")) {
        out.push(s);
      }
    }
    return out;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncTrackEnabled();
  }

  setRoomMode(mode: RoomMode): void {
    if (this.roomMode === mode) return;
    this.roomMode = mode;
    if (mode === "direct") {
      this.clearRoundTableTimer();
      this.speakerQueue = [];
      this.agentHopCount = 0;
      this.hopsExhausted = false;
    }
    // Sync turn detection across active Grok/Codex sessions
    for (const session of this.getActiveLiveSessions()) {
      this.sendTurnDetectionUpdate(session);
    }
    this.emitSnapshot();
  }

  setMicMode(mode: MicMode): void {
    this.micMode = mode;
    if (mode === "open") {
      this.pttPressed = false;
      for (const session of this.getActiveLiveSessions()) {
        this.clearGeminiPttCommitTimer(session);
        session.geminiPttCommitPending = false;
        session.geminiPttShouldRespond = false;
      }
    }
    this.syncTrackEnabled();
    for (const session of this.getActiveLiveSessions()) {
      this.sendTurnDetectionUpdate(session);
    }
  }

  setPttPressed(pressed: boolean): void {
    const wasPressed = this.pttPressed;
    this.pttPressed = pressed;
    if (pressed) {
      this.clearRoundTableTimer();
      for (const session of this.getActiveLiveSessions()) {
        this.clearGeminiPttCommitTimer(session);
        session.geminiPttCommitPending = false;
        session.geminiPttShouldRespond = false;
      }
    }
    if (this.micMode === "ptt" && wasPressed && !pressed) {
      this.agentHopCount = 0;
      this.hopsExhausted = false;
      this.commitTurnForRoom();
    }
    this.syncTrackEnabled();
  }

  private clearRoundTableTimer(): void {
    if (this.roundTableTimer !== null) {
      window.clearTimeout(this.roundTableTimer);
      this.roundTableTimer = null;
    }
  }

  private effectiveTurnDetection(): ServerVadConfig | null {
    if (this.micMode !== "open") return null;
    return { ...CALM_SERVER_VAD };
  }

  private sendTurnDetectionUpdate(session: AgentSession): void {
    if (session.closed) return;
    const turnDetection = this.effectiveTurnDetection();
    if (session.agent.provider === "codex" && session.dc?.readyState === "open") {
      session.dc.send(
        JSON.stringify(
          buildCodexSessionUpdate({
            turnDetection,
          }),
        ),
      );
    } else if (session.agent.provider === "grok" && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(
        JSON.stringify(
          buildGrokSessionUpdate({
            turnDetection,
          }),
        ),
      );
    }
  }

  private canTransmitMic(): boolean {
    if (this.muted) return false;
    if (this.micMode === "ptt") return this.pttPressed;
    return true;
  }

  private isAnyAgentSpeaking(): boolean {
    for (const s of this.sessions.values()) {
      if (
        !s.closed &&
        (s.state === "speaking" ||
          s.webrtcSpeaking ||
          s.speechSynthActive ||
          s.activeSources.size > 0 ||
          s.ttsUtterance !== null)
      ) {
        return true;
      }
    }
    return false;
  }

  private shouldForwardMicToSession(session: AgentSession): boolean {
    if (!this.canTransmitMic()) return false;
    if (this.micMode === "ptt" && this.pttPressed) return true;
    const isThisSessionSpeaking =
      session.agent.id === this.speakingAgentId ||
      session.state === "speaking" ||
      session.webrtcSpeaking ||
      session.activeSources.size > 0 ||
      session.speechSynthActive ||
      session.ttsUtterance !== null;
    if (isThisSessionSpeaking) return true;
    if (this.isAnyAgentSpeaking()) {
      return false;
    }
    return true;
  }

  private syncTrackEnabled(): void {
    const enabled = this.canTransmitMic();
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = enabled;
      }
    }
    for (const s of this.sessions.values()) {
      if (s.closed) continue;
      const forwardMic = this.shouldForwardMicToSession(s);
      if (s.micTrack) {
        s.micTrack.enabled = forwardMic;
      }
      if (s.agent.provider === "gemini" && s.geminiUseHttpFallback && s.setupComplete) {
        if (forwardMic && !s.geminiReceivedWsTranscription && !s.speechRecognitionDisabled) {
          this.ensureSpeechRecognitionStarted(s);
        } else if (!forwardMic && s.speechRecognitionRunning) {
          if (!(this.micMode === "ptt" && s.geminiPttCommitPending)) {
            this.stopSpeechRecognition(s, true);
          }
        }
      }
    }
  }

  async joinAgent(opts: VoiceAgentConnectOptions): Promise<void> {
    const { agent } = opts;
    this.muted = opts.muted;
    this.micMode = opts.micMode;
    this.roomMode = opts.roomMode;

    // Clean up any existing session for this agent id before reconnecting
    this.teardownSession(agent.id, false);

    const session: AgentSession = {
      agent,
      state: "connecting",
      error: null,
      closed: false,
      connectGen: (this.sessions.get(agent.id)?.connectGen ?? 0) + 1,
      ws: null,
      pc: null,
      dc: null,
      remoteAudioEl: null,
      outputGain: null,
      remoteSource: null,
      remoteAnalyser: null,
      activeSources: new Set(),
      nextPlayTime: 0,
      speakingResetTimer: null,
      thinkingTimer: null,
      remoteAudioMonitorId: null,
      webrtcSpeaking: false,
      webrtcSilenceSince: 0,
      speechSynthActive: false,
      hasActiveResponse: false,
      activeAbortController: null,
      geminiUseHttpFallback: false,
      geminiChatUrl: null,
      geminiToken: null,
      geminiInstructions: opts.instructions,
      geminiHistory: [],
      geminiInputTranscriptBuffer: "",
      geminiInputDebounceTimer: null,
      geminiPttCommitPending: false,
      geminiPttShouldRespond: false,
      geminiPttCommitTimer: null,
      geminiReceivedWsTranscription: false,
      geminiSpeechFinalBuffer: "",
      geminiSpeechInterim: "",
      speechRecognition: null,
      speechRecognitionRunning: false,
      speechRecognitionDisabled: false,
      assistantDraft: "",
      pendingFinalTranscript: null,
      lastFinalizedTranscript: null,
      pcmRate: null,
      onPcmChunk: null,
      suppressedTurn: false,
      setupComplete: false,
      micTrack: null,
      ownsMicTrack: false,
      currentAssistantItemId: null,
      playbackStartAudioTime: null,
      webrtcPlaybackStartWallMs: null,
      totalQueuedAudioMs: 0,
      playbackProgressTimer: null,
      ttsUtterance: null,
      ttsSpokenCharIndex: undefined,
      ttsTextLength: 0,
      textOnlyGemini: false,
      audioPlayedForTurn: false,
    };
    const gen = session.connectGen;
    this.sessions.set(agent.id, session);
    this.emitSnapshot();

    try {
      await this.ensureAudio();
      if (session.closed || session.connectGen !== gen) return;

      if (this.audioCtx && this.outputAnalyser) {
        const gain = this.audioCtx.createGain();
        gain.gain.value = 1;
        gain.connect(this.outputAnalyser);
        session.outputGain = gain;
      }

      const { session: remoteSession } = await this.apiClient.createVoiceSession({
        provider: agent.provider,
        model: agent.model,
        voice: agent.voice,
        app: agent.app,
      });
      if (session.closed || session.connectGen !== gen) return;

      if (remoteSession.transport === "webrtc") {
        await this.connectCodexWebRtc(session, remoteSession, opts, gen);
      } else if (remoteSession.provider === "gemini") {
        await this.connectGeminiWebSocket(session, remoteSession, opts, gen);
      } else {
        await this.connectGrokWebSocket(session, remoteSession, opts, gen);
      }
    } catch (err) {
      if (session.closed || session.connectGen !== gen) return;
      const message = err instanceof Error ? err.message : "Failed to connect voice session";
      this.handleAgentDrop(session, message);
    }
  }

  leaveAgent(agentId: string): void {
    this.teardownSession(agentId, true);
    this.maybeCleanupSharedAudio();
    this.emitSnapshot();
  }

  disconnectAll(): void {
    this.clearRoundTableTimer();
    this.speakerQueue = [];
    for (const agentId of Array.from(this.sessions.keys())) {
      this.teardownSession(agentId, false);
    }
    this.sessions.clear();
    this.speakingAgentId = null;
    this.lastSpeakerId = null;
    this.speakerQueue = [];
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.cleanupAudio();
    this.callbacks.onAnalysersReady(null, null);
    this.emitSnapshot();
  }

  interruptAll(): void {
    this.clearRoundTableTimer();
    this.speakerQueue = [];
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakingAgentId = null;

    for (const session of this.getActiveLiveSessions()) {
      const wasActive =
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking ||
        session.speechSynthActive ||
        session.ttsUtterance !== null;
      this.clearThinkingTimer(session);
      this.clearGeminiInputDebounceTimer(session);
      this.clearGeminiPttCommitTimer(session);
      session.geminiPttCommitPending = false;
      session.geminiPttShouldRespond = false;
      if (wasActive) {
        this.handleAgentBargeIn(session, { fromManualInterrupt: true, skipSnapshot: true });
      } else {
        this.stopAgentPlayback(session);
        this.cancelAgentResponse(session);
        session.state = "listening";
      }
    }
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  triggerAgent(agentId: string, prompt?: string): void {
    const target = this.sessions.get(agentId);
    if (!target || target.closed || target.state === "idle" || target.state === "error" || target.state === "connecting") {
      return;
    }

    this.clearRoundTableTimer();

    const targetAlreadyActive =
      this.speakingAgentId === agentId || target.state === "thinking" || target.state === "speaking";

    // Interrupt any other currently speaking agent so only one speaks at a time
    for (const other of this.getActiveLiveSessions()) {
      if (other.agent.id !== agentId) {
        this.clearThinkingTimer(other);
        this.stopAgentPlayback(other);
        this.cancelAgentResponse(other);
        other.suppressedTurn = true;
        if (other.outputGain) {
          other.outputGain.gain.value = 0;
        }
        if (other.state === "speaking" || other.state === "thinking") {
          other.state = "listening";
        }
      }
    }

    this.speakerQueue = this.speakerQueue.filter((id) => id !== agentId);
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakingAgentId = agentId;
    target.suppressedTurn = false;
    if (target.outputGain) {
      target.outputGain.gain.value = 1;
    }

    const hasForcedPrompt = Boolean(prompt && prompt.trim().length > 0);
    if (targetAlreadyActive) {
      if (hasForcedPrompt) {
        this.stopAgentPlayback(target);
        this.cancelAgentResponse(target);
        this.sendResponseTrigger(target, prompt);
      }
      this.syncTrackEnabled();
      this.emitSnapshot();
      return;
    }

    this.sendResponseTrigger(target, prompt);
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  continueDiscussion(): void {
    const live = this.getActiveLiveSessions();
    if (live.length < 2) return;
    this.clearRoundTableTimer();
    this.agentHopCount = 0;
    this.hopsExhausted = false;

    const nextId = this.pickNextRoundRobinAgent(this.lastSpeakerId ?? this.speakingAgentId);
    if (nextId) {
      const target = this.sessions.get(nextId);
      if (target) {
        this.speakingAgentId = nextId;
        target.suppressedTurn = false;
        if (target.outputGain) target.outputGain.gain.value = 1;
        this.sendResponseTrigger(target, "Continue the discussion concisely based on what was just said.");
      }
    }
    this.emitSnapshot();
  }

  injectContextUpdate(text: string, preferredAgentId?: string): void {
    const clean = text.trim();
    if (!clean) return;
    const live = this.getActiveLiveSessions();
    if (live.length === 0) return;
    this.clearRoundTableTimer();

    const speaker =
      (preferredAgentId ? live.find((s) => s.agent.id === preferredAgentId) : undefined) ?? live[0];

    for (const session of live) {
      const shouldRespond = session.agent.id === speaker.agent.id;
      if (shouldRespond) {
        const speakerAlreadyActive =
          this.speakingAgentId === session.agent.id || session.state === "thinking" || session.state === "speaking";
        if (speakerAlreadyActive) {
          this.stopAgentPlayback(session);
          this.cancelAgentResponse(session);
        }
        session.suppressedTurn = false;
        if (session.outputGain) {
          session.outputGain.gain.value = 1;
        }
        this.speakingAgentId = session.agent.id;
        this.enterThinking(session);
      }
      this.sendTextContext(session, clean, shouldRespond);
    }
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  private commitTurnForRoom(): void {
    const live = this.getActiveLiveSessions();
    if (live.length === 0) return;

    const primary = live[0];
    for (const session of live) {
      session.suppressedTurn = false;
      if (session.outputGain) session.outputGain.gain.value = 1;
      const shouldRespond =
        (this.roomMode === "round-table" || live.length === 1) && session.agent.id === primary.agent.id;
      if (session.agent.provider === "gemini") {
        if (session.geminiUseHttpFallback) {
          if (session.ws?.readyState === WebSocket.OPEN) {
            session.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          }
          this.clearGeminiInputDebounceTimer(session);
          this.clearGeminiPttCommitTimer(session);
          session.geminiPttCommitPending = true;
          session.geminiPttShouldRespond = shouldRespond;
          if (session.speechRecognitionRunning) {
            this.stopSpeechRecognition(session, false);
          }
          const gen = session.connectGen;
          session.geminiPttCommitTimer = window.setTimeout(() => {
            session.geminiPttCommitTimer = null;
            this.flushGeminiPttCommit(session, gen);
          }, this.geminiPttFlushWaitMs);
        } else if (session.ws?.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          if (shouldRespond) {
            session.hasActiveResponse = true;
            this.enterThinking(session);
          }
        }
      } else {
        const commitMsg = JSON.stringify({ type: "input_audio_buffer.commit" });
        const respMsg = JSON.stringify({ type: "response.create" });
        if (session.dc?.readyState === "open") {
          session.dc.send(commitMsg);
          if (shouldRespond) {
            session.dc.send(respMsg);
            this.enterThinking(session);
          }
        } else if (session.ws?.readyState === WebSocket.OPEN) {
          session.ws.send(commitMsg);
          if (shouldRespond) {
            session.ws.send(respMsg);
            this.enterThinking(session);
          }
        }
      }
    }
    this.emitSnapshot();
  }

  private appendGeminiHistory(session: AgentSession, turn: GeminiContentTurn): void {
    appendGeminiHistoryTurn(session.geminiHistory, turn);
  }

  private clearGeminiInputDebounceTimer(session: AgentSession): void {
    if (session.geminiInputDebounceTimer !== null) {
      window.clearTimeout(session.geminiInputDebounceTimer);
      session.geminiInputDebounceTimer = null;
    }
  }

  private clearGeminiPttCommitTimer(session: AgentSession): void {
    if (session.geminiPttCommitTimer !== null) {
      window.clearTimeout(session.geminiPttCommitTimer);
      session.geminiPttCommitTimer = null;
    }
  }

  private consumeGeminiBufferedUtterance(session: AgentSession): string {
    const wsText = session.geminiInputTranscriptBuffer.trim();
    const srText = joinTranscriptChunks(session.geminiSpeechFinalBuffer, session.geminiSpeechInterim).trim();
    session.geminiInputTranscriptBuffer = "";
    session.geminiSpeechFinalBuffer = "";
    session.geminiSpeechInterim = "";
    return wsText || srText;
  }

  private flushGeminiOpenMicBuffer(session: AgentSession, gen: number): void {
    this.clearGeminiInputDebounceTimer(session);
    if (session.closed || gen !== session.connectGen) return;
    const text = this.consumeGeminiBufferedUtterance(session);
    if (!text) return;
    this.handleUserTranscript(text, { sourceSession: session, triggerFallbackResponse: true });
  }

  private flushGeminiPttCommit(session: AgentSession, gen: number): void {
    this.clearGeminiPttCommitTimer(session);
    const shouldRespond = session.geminiPttShouldRespond;
    session.geminiPttCommitPending = false;
    session.geminiPttShouldRespond = false;
    if (session.closed || gen !== session.connectGen) return;
    const text = this.consumeGeminiBufferedUtterance(session);
    if (!text) {
      if (session.state === "thinking" && !session.hasActiveResponse) {
        session.state = "listening";
        if (this.speakingAgentId === session.agent.id) {
          this.speakingAgentId = null;
        }
        this.emitSnapshot();
      }
      return;
    }
    this.handleUserTranscript(text, { sourceSession: session, triggerFallbackResponse: shouldRespond });
  }

  private handleGeminiFallbackInputTranscription(session: AgentSession, chunk: string, gen: number): void {
    if (session.closed || gen !== session.connectGen) return;
    session.geminiReceivedWsTranscription = true;
    if (session.speechRecognitionRunning) {
      this.stopSpeechRecognition(session, true);
    }
    session.geminiInputTranscriptBuffer = joinTranscriptChunks(session.geminiInputTranscriptBuffer, chunk);

    if (this.micMode === "ptt") {
      if (session.geminiPttCommitPending) {
        this.clearGeminiPttCommitTimer(session);
        const settleMs = Math.min(200, this.geminiPttFlushWaitMs);
        session.geminiPttCommitTimer = window.setTimeout(() => {
          session.geminiPttCommitTimer = null;
          this.flushGeminiPttCommit(session, gen);
        }, settleMs);
      }
      return;
    }

    this.clearGeminiInputDebounceTimer(session);
    session.geminiInputDebounceTimer = window.setTimeout(() => {
      session.geminiInputDebounceTimer = null;
      this.flushGeminiOpenMicBuffer(session, gen);
    }, this.geminiInputDebounceMs);
  }

  private getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
    if (typeof window === "undefined") return null;
    const w = window as unknown as {
      SpeechRecognition?: BrowserSpeechRecognitionCtor;
      webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
    };
    const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    return typeof ctor === "function" ? ctor : null;
  }

  private ensureSpeechRecognitionStarted(session: AgentSession): void {
    if (
      session.closed ||
      !session.geminiUseHttpFallback ||
      session.geminiReceivedWsTranscription ||
      session.speechRecognitionDisabled ||
      session.speechRecognitionRunning
    ) {
      return;
    }
    const Ctor = this.getSpeechRecognitionCtor();
    if (!Ctor) return;

    const gen = session.connectGen;
    let rec = session.speechRecognition;
    if (!rec) {
      rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "en-US";
      rec.onresult = (ev) => {
        if (session.closed || gen !== session.connectGen || session.geminiReceivedWsTranscription) return;
        const startIdx = typeof ev.resultIndex === "number" ? ev.resultIndex : 0;
        let sawFinal = false;
        let latestInterim = "";
        for (let i = startIdx; i < ev.results.length; i++) {
          const result = ev.results[i];
          const transcript = result?.[0]?.transcript?.trim() ?? "";
          if (!transcript) continue;
          if (result.isFinal) {
            session.geminiSpeechFinalBuffer = joinTranscriptChunks(session.geminiSpeechFinalBuffer, transcript);
            sawFinal = true;
          } else {
            latestInterim = joinTranscriptChunks(latestInterim, transcript);
          }
        }
        session.geminiSpeechInterim = sawFinal ? "" : latestInterim;

        if (this.micMode === "ptt") {
          if (sawFinal && session.geminiPttCommitPending) {
            this.flushGeminiPttCommit(session, gen);
          }
          return;
        }

        if (sawFinal) {
          this.flushGeminiOpenMicBuffer(session, gen);
        } else if (session.geminiSpeechInterim) {
          this.clearGeminiInputDebounceTimer(session);
          session.geminiInputDebounceTimer = window.setTimeout(() => {
            session.geminiInputDebounceTimer = null;
            this.flushGeminiOpenMicBuffer(session, gen);
          }, this.geminiInputDebounceMs);
        }
      };
      rec.onspeechend = () => {
        if (session.closed || gen !== session.connectGen || session.geminiReceivedWsTranscription) return;
        const hasBuffered = Boolean(session.geminiSpeechFinalBuffer.trim() || session.geminiSpeechInterim.trim());
        if (!hasBuffered) return;
        if (this.micMode === "ptt") {
          if (session.geminiPttCommitPending) {
            this.flushGeminiPttCommit(session, gen);
          }
        } else {
          this.flushGeminiOpenMicBuffer(session, gen);
        }
      };
      rec.onerror = (ev) => {
        if (session.closed || gen !== session.connectGen) return;
        const code = typeof ev?.error === "string" ? ev.error : "";
        if (code === "not-allowed" || code === "service-not-allowed") {
          session.speechRecognitionDisabled = true;
          session.speechRecognitionRunning = false;
        }
      };
      rec.onend = () => {
        session.speechRecognitionRunning = false;
        if (session.closed || gen !== session.connectGen) return;
        if (session.geminiPttCommitPending && !session.geminiReceivedWsTranscription) {
          const hasBuffered = Boolean(session.geminiSpeechFinalBuffer.trim() || session.geminiSpeechInterim.trim());
          if (hasBuffered) {
            this.flushGeminiPttCommit(session, gen);
          }
          return;
        }
        if (
          this.micMode === "open" &&
          !session.geminiReceivedWsTranscription &&
          !session.speechRecognitionDisabled &&
          this.shouldForwardMicToSession(session)
        ) {
          this.ensureSpeechRecognitionStarted(session);
        }
      };
      session.speechRecognition = rec;
    }

    try {
      session.speechRecognitionRunning = true;
      rec.start();
    } catch {
      session.speechRecognitionRunning = false;
    }
  }

  private stopSpeechRecognition(session: AgentSession, abort: boolean): void {
    const rec = session.speechRecognition;
    if (!rec) return;
    if (!session.speechRecognitionRunning && !abort) return;
    session.speechRecognitionRunning = false;
    try {
      if (abort) {
        rec.abort();
      } else {
        rec.stop();
      }
    } catch {
      // ignore speech recognition stop/abort errors
    }
  }

  private sendTextContext(session: AgentSession, text: string, triggerResponse: boolean): void {
    if (session.closed) return;
    if (session.agent.provider === "gemini") {
      if (session.geminiUseHttpFallback) {
        this.appendGeminiHistory(session, { role: "user", parts: [{ text }] });
        if (triggerResponse) {
          void this.runGeminiStreamTurn(session, session.connectGen);
        }
        return;
      }
      if (session.ws?.readyState === WebSocket.OPEN) {
        if (triggerResponse) {
          session.hasActiveResponse = true;
        }
        session.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text }] }],
              turnComplete: triggerResponse,
            },
          }),
        );
      }
      return;
    }

    const payloadCreate = JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    const payloadRespond = JSON.stringify({ type: "response.create" });

    if (session.dc?.readyState === "open") {
      session.dc.send(payloadCreate);
      if (triggerResponse) session.dc.send(payloadRespond);
    } else if (session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(payloadCreate);
      if (triggerResponse) session.ws.send(payloadRespond);
    }
  }

  private sendResponseTrigger(session: AgentSession, optionalPrompt?: string): void {
    if (session.closed) return;
    this.enterThinking(session);
    if (session.agent.provider === "gemini") {
      const prompt = optionalPrompt ?? "Please respond concisely to the conversation now.";
      if (session.geminiUseHttpFallback) {
        if (optionalPrompt) {
          this.appendGeminiHistory(session, { role: "user", parts: [{ text: optionalPrompt }] });
        } else if (
          session.geminiHistory.length === 0 ||
          session.geminiHistory[session.geminiHistory.length - 1].role !== "user"
        ) {
          this.appendGeminiHistory(session, { role: "user", parts: [{ text: prompt }] });
        }
        void this.runGeminiStreamTurn(session, session.connectGen);
        return;
      }
      if (session.ws?.readyState === WebSocket.OPEN) {
        session.hasActiveResponse = true;
        session.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: "user", parts: [{ text: prompt }] }],
              turnComplete: true,
            },
          }),
        );
      }
      return;
    }

    if (optionalPrompt) {
      this.sendTextContext(session, optionalPrompt, true);
      return;
    }

    const payloadRespond = JSON.stringify({ type: "response.create" });
    if (session.dc?.readyState === "open") {
      session.dc.send(payloadRespond);
    } else if (session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(payloadRespond);
    }
  }

  private enterThinking(session: AgentSession): void {
    if (session.closed) return;
    session.state = "thinking";
    this.clearThinkingTimer(session);
    const gen = session.connectGen;
    session.thinkingTimer = window.setTimeout(() => {
      session.thinkingTimer = null;
      if (session.closed || session.connectGen !== gen || session.state !== "thinking") return;
      this.cancelAgentResponse(session);
      session.suppressedTurn = false;
      session.assistantDraft = "";
      session.pendingFinalTranscript = null;
      session.state = "listening";
      if (this.speakingAgentId === session.agent.id) {
        this.speakingAgentId = null;
      }
      this.syncTrackEnabled();
      this.emitSnapshot();
    }, this.thinkingTimeoutMs);
  }

  private clearThinkingTimer(session: AgentSession): void {
    if (session.thinkingTimer !== null) {
      window.clearTimeout(session.thinkingTimer);
      session.thinkingTimer = null;
    }
  }

  private cancelAgentResponse(session: AgentSession): void {
    if (session.closed) return;
    if (session.agent.provider === "gemini") {
      if (session.activeAbortController) {
        session.activeAbortController.abort();
        session.activeAbortController = null;
      }
      this.stopSpeechSynthesis(session);
      session.hasActiveResponse = false;
      return;
    }
    if (!session.hasActiveResponse) return;
    session.hasActiveResponse = false;
    if (session.agent.provider === "codex" && session.dc?.readyState === "open") {
      session.dc.send(JSON.stringify({ type: "response.cancel" }));
    } else if (session.agent.provider === "grok" && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: "response.cancel" }));
    }
  }

  private stopSpeechSynthesis(session: AgentSession): void {
    if (!session.speechSynthActive && session.ttsUtterance === null) return;
    session.speechSynthActive = false;
    session.ttsUtterance = null;
    try {
      if (typeof window !== "undefined" && "speechSynthesis" in window && window.speechSynthesis) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // ignore speech synthesis cancellation errors
    }
  }

  private speakBrowserTts(session: AgentSession, text: string, gen: number): boolean {
    if (
      session.closed ||
      session.suppressedTurn ||
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      !window.speechSynthesis ||
      typeof SpeechSynthesisUtterance !== "function"
    ) {
      return false;
    }
    try {
      const utterance = new SpeechSynthesisUtterance(text);
      session.speechSynthActive = true;
      session.ttsUtterance = utterance;
      session.ttsSpokenCharIndex = 0;
      session.ttsTextLength = text.length;
      session.playbackStartAudioTime = this.audioCtx ? this.audioCtx.currentTime : null;
      session.webrtcPlaybackStartWallMs = Date.now();
      session.state = "speaking";
      this.syncTrackEnabled();
      this.emitSnapshot();
      this.emitPlaybackProgress(session, true);
      utterance.onboundary = (ev) => {
        if (session.closed || session.ttsUtterance !== utterance) return;
        if (typeof ev.charIndex === "number" && Number.isFinite(ev.charIndex)) {
          session.ttsSpokenCharIndex = Math.max(0, Math.min(text.length, ev.charIndex));
          this.emitPlaybackProgress(session, true);
        }
      };
      const onDone = () => {
        if (!session.speechSynthActive && session.ttsUtterance !== utterance) return;
        session.speechSynthActive = false;
        if (session.ttsUtterance === utterance) {
          session.ttsUtterance = null;
        }
        session.ttsSpokenCharIndex = text.length;
        if (session.closed || session.connectGen !== gen) return;
        this.emitPlaybackProgress(session, false);
        this.finishAgentSpeaking(session);
      };
      utterance.onend = onDone;
      utterance.onerror = onDone;
      window.speechSynthesis.speak(utterance);
      return true;
    } catch {
      session.speechSynthActive = false;
      session.ttsUtterance = null;
      return false;
    }
  }

  private truncateAgentItem(session: AgentSession, itemId: string, audioEndMs: number): void {
    if (session.closed || !itemId) return;
    const payload = JSON.stringify({
      type: "conversation.item.truncate",
      item_id: itemId,
      content_index: 0,
      audio_end_ms: Math.max(0, Math.round(audioEndMs)),
    });
    if (session.agent.provider === "codex" && session.dc?.readyState === "open") {
      session.dc.send(payload);
    } else if (session.agent.provider === "grok" && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(payload);
    }
  }

  private getElapsedPlaybackMs(session: AgentSession): number {
    if (this.audioCtx && session.playbackStartAudioTime !== null) {
      const elapsed = Math.max(0, Math.round((this.audioCtx.currentTime - session.playbackStartAudioTime) * 1000));
      if (session.totalQueuedAudioMs > 0) {
        return Math.min(elapsed, Math.round(session.totalQueuedAudioMs));
      }
      if (elapsed > 0) {
        return elapsed;
      }
    }
    if (session.webrtcPlaybackStartWallMs !== null) {
      return Math.max(0, Date.now() - session.webrtcPlaybackStartWallMs);
    }
    return 0;
  }

  private getSpokenRatio(session: AgentSession): number {
    if (session.ttsSpokenCharIndex !== undefined && session.ttsTextLength > 0) {
      return Math.max(0, Math.min(1, session.ttsSpokenCharIndex / session.ttsTextLength));
    }
    const elapsedMs = this.getElapsedPlaybackMs(session);
    if (session.totalQueuedAudioMs > 0) {
      return Math.max(0, Math.min(1, elapsedMs / session.totalQueuedAudioMs));
    }
    const textLen = (session.assistantDraft || session.pendingFinalTranscript || session.lastFinalizedTranscript || "").length;
    if (elapsedMs > 0 && textLen > 0) {
      // Estimate ~15 characters per second for streaming WebRTC playback without known total duration.
      const estimatedChars = (elapsedMs / 1000) * 15;
      return Math.max(0, Math.min(0.95, estimatedChars / textLen));
    }
    return 0;
  }

  private emitPlaybackProgress(session: AgentSession, isSpeaking: boolean): void {
    if (!this.callbacks.onPlaybackProgress) return;
    const spokenMs = this.getElapsedPlaybackMs(session);
    const totalAudioMs = session.totalQueuedAudioMs > 0 ? Math.round(session.totalQueuedAudioMs) : null;
    const spokenRatio = isSpeaking ? this.getSpokenRatio(session) : 1;
    const activeText = session.assistantDraft || session.pendingFinalTranscript || session.lastFinalizedTranscript || "";
    const spokenCharIndex =
      session.ttsSpokenCharIndex !== undefined
        ? session.ttsSpokenCharIndex
        : activeText.length > 0
          ? Math.round(spokenRatio * activeText.length)
          : undefined;
    this.callbacks.onPlaybackProgress({
      agentId: session.agent.id,
      spokenMs,
      totalAudioMs,
      spokenRatio,
      spokenCharIndex,
      isSpeaking,
    });
  }

  private startPlaybackProgressMonitor(session: AgentSession): void {
    if (session.playbackProgressTimer !== null) return;
    session.playbackProgressTimer = window.setInterval(() => {
      if (session.closed) {
        this.stopPlaybackProgressMonitor(session);
        return;
      }
      if (
        session.state !== "speaking" &&
        !session.webrtcSpeaking &&
        session.activeSources.size === 0 &&
        !session.speechSynthActive &&
        !session.ttsUtterance
      ) {
        this.stopPlaybackProgressMonitor(session);
        return;
      }
      this.emitPlaybackProgress(session, true);
    }, 60);
  }

  private stopPlaybackProgressMonitor(session: AgentSession): void {
    if (session.playbackProgressTimer !== null) {
      window.clearInterval(session.playbackProgressTimer);
      session.playbackProgressTimer = null;
    }
  }

  private speakTextFallback(session: AgentSession, text: string): boolean {
    if (
      session.closed ||
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      !window.speechSynthesis ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      return false;
    }
    const clean = text.trim();
    if (!clean) return false;
    if (!this.claimOrQueueFloor(session)) return false;

    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore speechSynthesis cancel errors in restricted environments
    }

    const utterance = new SpeechSynthesisUtterance(clean);
    session.speechSynthActive = true;
    session.ttsUtterance = utterance;
    session.ttsSpokenCharIndex = 0;
    session.ttsTextLength = clean.length;
    session.playbackStartAudioTime = this.audioCtx ? this.audioCtx.currentTime : null;
    session.webrtcPlaybackStartWallMs = Date.now();
    session.state = "speaking";
    this.syncTrackEnabled();
    this.emitSnapshot();
    this.emitPlaybackProgress(session, true);

    utterance.onboundary = (ev) => {
      if (session.closed || session.ttsUtterance !== utterance) return;
      if (typeof ev.charIndex === "number" && Number.isFinite(ev.charIndex)) {
        session.ttsSpokenCharIndex = Math.max(0, Math.min(clean.length, ev.charIndex));
        this.emitPlaybackProgress(session, true);
      }
    };

    const finishTts = () => {
      if (session.ttsUtterance !== utterance) return;
      session.speechSynthActive = false;
      session.ttsUtterance = null;
      session.ttsSpokenCharIndex = clean.length;
      if (!session.closed) {
        this.emitPlaybackProgress(session, false);
        this.finishAgentSpeaking(session);
      }
    };
    utterance.onend = finishTts;
    utterance.onerror = finishTts;

    window.speechSynthesis.speak(utterance);
    return true;
  }

  private handleAgentBargeIn(
    session: AgentSession,
    opts?: { fromManualInterrupt?: boolean; skipSnapshot?: boolean; serverConfirmed?: boolean },
  ): void {
    if (session.closed) return;
    const audioEndMs = this.getElapsedPlaybackMs(session);
    const spokenRatio = this.getSpokenRatio(session);
    const spokenCharIndex = session.ttsSpokenCharIndex;
    const itemId = session.currentAssistantItemId;
    const draftText = session.assistantDraft || session.pendingFinalTranscript || session.lastFinalizedTranscript || "";
    const wasAlreadyFinalized =
      !session.assistantDraft && Boolean(session.pendingFinalTranscript || session.lastFinalizedTranscript);
    const wasGenerating = session.hasActiveResponse;

    this.clearThinkingTimer(session);
    this.stopAgentPlayback(session);

    if (itemId) {
      this.truncateAgentItem(session, itemId, audioEndMs);
    }
    if (wasGenerating || session.activeAbortController !== null) {
      this.cancelAgentResponse(session);
    }

    if (opts?.serverConfirmed) {
      session.suppressedTurn = false;
      if (session.outputGain) {
        session.outputGain.gain.value = 1;
      }
    } else if (opts?.fromManualInterrupt || wasGenerating) {
      session.suppressedTurn = true;
      if (session.outputGain) {
        session.outputGain.gain.value = 0;
      }
    }

    session.assistantDraft = "";
    session.pendingFinalTranscript = null;
    session.lastFinalizedTranscript = null;
    session.currentAssistantItemId = null;

    if (draftText.trim()) {
      const truncated = truncateTranscriptAtSpokenPosition(draftText.trim(), spokenRatio, spokenCharIndex);
      this.callbacks.onAssistantInterrupted?.(session.agent.id, truncated, truncated.length, wasAlreadyFinalized);
    }

    this.callbacks.onPlaybackProgress?.({
      agentId: session.agent.id,
      spokenMs: audioEndMs,
      totalAudioMs: null,
      spokenRatio: 1,
      isSpeaking: false,
    });

    session.state = "listening";
    if (this.speakingAgentId === session.agent.id) {
      this.speakingAgentId = null;
    }
    this.clearRoundTableTimer();
    this.agentHopCount = 0;
    this.hopsExhausted = false;

    if (!opts?.skipSnapshot) {
      this.syncTrackEnabled();
      this.emitSnapshot();
    }
  }

  private stopAgentPlayback(session: AgentSession): void {
    if (session.speakingResetTimer !== null) {
      window.clearTimeout(session.speakingResetTimer);
      session.speakingResetTimer = null;
    }
    this.stopSpeechSynthesis(session);
    this.stopPlaybackProgressMonitor(session);
    for (const src of session.activeSources) {
      try {
        src.stop();
      } catch {
        // ignore already-stopped buffer sources
      }
    }
    session.activeSources.clear();
    if (
      (session.ttsUtterance !== null || session.agent.provider === "gemini") &&
      typeof window !== "undefined" &&
      "speechSynthesis" in window &&
      window.speechSynthesis
    ) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore speechSynthesis cancel errors
      }
    }
    session.ttsUtterance = null;
    session.ttsSpokenCharIndex = undefined;
    session.ttsTextLength = 0;
    session.nextPlayTime = 0;
    session.playbackStartAudioTime = null;
    session.webrtcPlaybackStartWallMs = null;
    session.totalQueuedAudioMs = 0;
    session.audioPlayedForTurn = false;
    session.webrtcSpeaking = false;
    session.webrtcSilenceSince = 0;
  }

  private teardownSession(agentId: string, removeFromMap: boolean): void {
    const session = this.sessions.get(agentId);
    if (!session) return;
    this.clearRoundTableTimer();
    session.closed = true;
    session.connectGen += 1;
    session.onPcmChunk = null;
    session.pcmRate = null;
    session.setupComplete = false;
    session.hasActiveResponse = false;
    this.clearThinkingTimer(session);
    this.clearGeminiInputDebounceTimer(session);
    this.clearGeminiPttCommitTimer(session);
    session.geminiPttCommitPending = false;
    session.geminiPttShouldRespond = false;
    session.geminiInputTranscriptBuffer = "";
    session.geminiSpeechFinalBuffer = "";
    session.geminiSpeechInterim = "";
    if (session.speechRecognition) {
      session.speechRecognition.onresult = null;
      session.speechRecognition.onspeechend = null;
      session.speechRecognition.onerror = null;
      session.speechRecognition.onend = null;
      this.stopSpeechRecognition(session, true);
      session.speechRecognition = null;
    }
    if (session.activeAbortController) {
      session.activeAbortController.abort();
      session.activeAbortController = null;
    }
    if (session.micTrack) {
      if (session.ownsMicTrack) {
        try {
          session.micTrack.stop();
        } catch {
          // ignore
        }
      }
      session.micTrack = null;
      session.ownsMicTrack = false;
    }
    this.stopAgentPlayback(session);
    if (session.remoteAudioMonitorId !== null) {
      window.clearInterval(session.remoteAudioMonitorId);
      session.remoteAudioMonitorId = null;
    }
    if (session.ws) {
      try {
        session.ws.close();
      } catch {
        // ignore
      }
      session.ws = null;
    }
    if (session.dc) {
      try {
        session.dc.close();
      } catch {
        // ignore
      }
      session.dc = null;
    }
    if (session.pc) {
      try {
        session.pc.close();
      } catch {
        // ignore
      }
      session.pc = null;
    }
    if (session.remoteAudioEl) {
      session.remoteAudioEl.srcObject = null;
      session.remoteAudioEl = null;
    }
    if (session.outputGain) {
      try {
        session.outputGain.disconnect();
      } catch {
        // ignore
      }
      session.outputGain = null;
    }
    if (session.remoteSource) {
      try {
        session.remoteSource.disconnect();
      } catch {
        // ignore
      }
      session.remoteSource = null;
    }
    if (session.remoteAnalyser) {
      try {
        session.remoteAnalyser.disconnect();
      } catch {
        // ignore
      }
      session.remoteAnalyser = null;
    }

    const wasSpeaking = this.speakingAgentId === agentId;
    if (wasSpeaking) {
      this.speakingAgentId = null;
    }
    this.speakerQueue = this.speakerQueue.filter((id) => id !== agentId);

    if (removeFromMap) {
      this.sessions.delete(agentId);
    } else {
      session.state = "idle";
      session.error = null;
    }

    if (wasSpeaking && this.speakerQueue.length > 0) {
      while (this.speakerQueue.length > 0) {
        const nextId = this.speakerQueue.shift();
        if (!nextId) continue;
        const nextSession = this.sessions.get(nextId);
        if (
          nextSession &&
          !nextSession.closed &&
          (nextSession.state === "listening" || nextSession.state === "thinking" || nextSession.state === "speaking")
        ) {
          this.speakingAgentId = nextId;
          nextSession.suppressedTurn = false;
          if (nextSession.outputGain) nextSession.outputGain.gain.value = 1;
          this.sendResponseTrigger(nextSession);
          break;
        }
      }
    }
    this.syncTrackEnabled();
  }

  private handleAgentDrop(session: AgentSession, errorMessage?: string): void {
    if (session.closed) return;
    const agentId = session.agent.id;
    const agentName = session.agent.name;
    this.teardownSession(agentId, false);
    if (errorMessage) {
      session.state = "error";
      session.error = errorMessage;
      this.callbacks.onError(agentId, agentName, errorMessage);
    } else {
      session.state = "idle";
      session.error = null;
    }
    this.maybeCleanupSharedAudio();
    this.emitSnapshot();
  }

  private maybeCleanupSharedAudio(): void {
    if (this.getJoinedSessions().length === 0) {
      this.cleanupAudio();
      this.callbacks.onAnalysersReady(null, null);
    }
  }

  private cleanupAudio(): void {
    this.audioSetupGen += 1;
    this.audioSetupPromise = null;
    if (this.processorNode) {
      try {
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
      this.processorNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.inputAnalyser = null;
    this.outputAnalyser = null;
  }

  private async ensureAudio(): Promise<void> {
    if (this.audioCtx && this.micStream && this.outputAnalyser && this.inputAnalyser) {
      if (this.audioCtx.state === "suspended") {
        await this.audioCtx.resume();
      }
      return;
    }
    if (this.audioSetupPromise) {
      return this.audioSetupPromise;
    }

    const setupGen = ++this.audioSetupGen;
    const currentPromise = (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone access is not available in this browser context");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (setupGen !== this.audioSetupGen || this.getJoinedSessions().length === 0) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }

      const AudioContextCtor =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioContextCtor();
      try {
        if (ctx.state === "suspended") {
          await ctx.resume();
        }
      } catch (err) {
        for (const track of stream.getTracks()) track.stop();
        ctx.close().catch(() => undefined);
        throw err;
      }
      if (setupGen !== this.audioSetupGen || this.getJoinedSessions().length === 0) {
        for (const track of stream.getTracks()) track.stop();
        ctx.close().catch(() => undefined);
        return;
      }

      this.micStream = stream;
      this.syncTrackEnabled();
      this.audioCtx = ctx;

      const inputAnalyser = ctx.createAnalyser();
      inputAnalyser.fftSize = 256;
      inputAnalyser.smoothingTimeConstant = 0.78;

      const outputAnalyser = ctx.createAnalyser();
      outputAnalyser.fftSize = 256;
      outputAnalyser.smoothingTimeConstant = 0.75;
      outputAnalyser.connect(ctx.destination);

      const micSource = ctx.createMediaStreamSource(stream);
      micSource.connect(inputAnalyser);

      // Single shared PCM processor fans out mic audio to all joined WebSocket agents
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const sampleRate = ctx.sampleRate;
      processor.onaudioprocess = (ev) => {
        if (!this.canTransmitMic()) return;
        const input = ev.inputBuffer.getChannelData(0);
        let pcm16k: string | null = null;
        let pcm24k: string | null = null;
        for (const s of this.sessions.values()) {
          if (s.closed || !s.onPcmChunk || !s.pcmRate) continue;
          if (!this.shouldForwardMicToSession(s)) continue;
          if (s.pcmRate === 16_000) {
            if (pcm16k === null) pcm16k = float32ToPcm16Base64(downsample(input, sampleRate, 16_000));
            s.onPcmChunk(pcm16k);
          } else {
            if (pcm24k === null) pcm24k = float32ToPcm16Base64(downsample(input, sampleRate, 24_000));
            s.onPcmChunk(pcm24k);
          }
        }
      };
      micSource.connect(processor);
      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      processor.connect(silentGain);
      silentGain.connect(ctx.destination);

      this.inputAnalyser = inputAnalyser;
      this.outputAnalyser = outputAnalyser;
      this.processorNode = processor;
      this.callbacks.onAnalysersReady(inputAnalyser, outputAnalyser);
    })();

    this.audioSetupPromise = currentPromise;
    try {
      await currentPromise;
    } finally {
      if (this.audioSetupPromise === currentPromise) {
        this.audioSetupPromise = null;
      }
    }
  }

  private claimOrQueueFloor(session: AgentSession): boolean {
    const id = session.agent.id;
    // In Direct mode, if an agent wasn't explicitly triggered and another agent or no one was requested,
    // allow a single agent if it's the only one in the room; if multiple agents are joined in Direct mode,
    // only allow the explicitly triggered speaker (`speakingAgentId === id`).
    const liveCount = this.getActiveLiveSessions().length;
    if (this.roomMode === "direct" && liveCount > 1 && this.speakingAgentId !== id) {
      session.suppressedTurn = true;
      if (session.outputGain) session.outputGain.gain.value = 0;
      this.cancelAgentResponse(session);
      return false;
    }

    if (this.speakingAgentId === null || this.speakingAgentId === id) {
      this.speakingAgentId = id;
      session.suppressedTurn = false;
      if (session.outputGain) session.outputGain.gain.value = 1;
      return true;
    }

    // Another agent already holds the floor: suppress this concurrent reply and queue it for after
    session.suppressedTurn = true;
    if (session.outputGain) session.outputGain.gain.value = 0;
    this.cancelAgentResponse(session);
    if (this.roomMode === "round-table" && !this.speakerQueue.includes(id)) {
      this.speakerQueue.push(id);
    }
    return false;
  }

  private playPcm16Chunk(session: AgentSession, base64Audio: string, sampleRate: number): void {
    if (!this.audioCtx || !session.outputGain || session.closed || session.suppressedTurn) return;
    if (!this.claimOrQueueFloor(session)) return;

    const samples = base64Pcm16ToFloat32(base64Audio);
    if (samples.length === 0) return;

    const audioBuffer = this.audioCtx.createBuffer(1, samples.length, sampleRate);
    audioBuffer.copyToChannel(samples, 0);

    const source = this.audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(session.outputGain);
    session.activeSources.add(source);
    source.onended = () => {
      session.activeSources.delete(source);
      if (session.activeSources.size === 0) {
        this.syncTrackEnabled();
      }
    };

    const now = this.audioCtx.currentTime;
    const startAt = Math.max(now + 0.02, session.nextPlayTime);
    if (session.playbackStartAudioTime === null) {
      session.playbackStartAudioTime = startAt;
      session.totalQueuedAudioMs = 0;
    }
    source.start(startAt);
    session.nextPlayTime = startAt + audioBuffer.duration;
    session.totalQueuedAudioMs += audioBuffer.duration * 1000;
    session.audioPlayedForTurn = true;

    if (session.state !== "speaking") {
      this.clearThinkingTimer(session);
      session.state = "speaking";
      this.syncTrackEnabled();
      this.emitSnapshot();
    }
    this.startPlaybackProgressMonitor(session);
    this.emitPlaybackProgress(session, true);

    if (session.speakingResetTimer !== null) window.clearTimeout(session.speakingResetTimer);
    const remainingMs = Math.max(250, Math.round((session.nextPlayTime - now) * 1000) + 180);
    session.speakingResetTimer = window.setTimeout(() => {
      if (session.closed) return;
      session.speakingResetTimer = null;
      this.finishAgentSpeaking(session);
    }, remainingMs);
  }

  private startWebRtcOutputMonitor(session: AgentSession, gen: number): void {
    if (session.remoteAudioMonitorId !== null) {
      window.clearInterval(session.remoteAudioMonitorId);
      session.remoteAudioMonitorId = null;
    }
    const analyser = session.remoteAnalyser;
    if (!analyser) return;
    const buf = new Uint8Array(analyser.fftSize);
    session.remoteAudioMonitorId = window.setInterval(() => {
      if (session.closed || gen !== session.connectGen || !session.remoteAnalyser) return;
      session.remoteAnalyser.getByteTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const centered = (buf[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / buf.length);
      if (rms > 0.015) {
        session.webrtcSilenceSince = 0;
        if (session.suppressedTurn) return;
        if (!session.webrtcSpeaking) {
          if (!this.claimOrQueueFloor(session)) return;
          this.clearThinkingTimer(session);
          session.webrtcSpeaking = true;
          session.playbackStartAudioTime = this.audioCtx ? this.audioCtx.currentTime : null;
          session.webrtcPlaybackStartWallMs = Date.now();
          session.state = "speaking";
          this.syncTrackEnabled();
          this.emitSnapshot();
          this.startPlaybackProgressMonitor(session);
          this.emitPlaybackProgress(session, true);
        }
      } else if (session.suppressedTurn) {
        const now = Date.now();
        if (session.webrtcSilenceSince === 0) {
          session.webrtcSilenceSince = now;
        } else if (now - session.webrtcSilenceSince > 350) {
          session.suppressedTurn = false;
          session.webrtcSilenceSince = 0;
          if (session.outputGain) session.outputGain.gain.value = 1;
        }
      } else if (session.webrtcSpeaking) {
        const now = Date.now();
        if (session.webrtcSilenceSince === 0) {
          session.webrtcSilenceSince = now;
        } else if (now - session.webrtcSilenceSince > 350) {
          session.webrtcSpeaking = false;
          session.webrtcSilenceSince = 0;
          this.finishAgentSpeaking(session);
        }
      }
    }, 80);
  }

  private finishAgentSpeaking(session: AgentSession): void {
    if (session.closed) return;
    this.clearThinkingTimer(session);
    this.stopPlaybackProgressMonitor(session);
    this.emitPlaybackProgress(session, false);
    session.playbackStartAudioTime = null;
    session.webrtcPlaybackStartWallMs = null;
    session.totalQueuedAudioMs = 0;
    session.audioPlayedForTurn = false;
    session.currentAssistantItemId = null;
    session.lastFinalizedTranscript = null;
    const wasSpeaker = this.speakingAgentId === session.agent.id;
    session.state = "listening";
    if (wasSpeaker) {
      this.lastSpeakerId = session.agent.id;
      this.speakingAgentId = null;
    }
    this.syncTrackEnabled();
    const pending = session.pendingFinalTranscript;
    session.pendingFinalTranscript = null;
    if (pending) {
      this.broadcastAgentReplyAndAdvance(session, pending);
    } else {
      this.emitSnapshot();
    }
  }

  private onAgentTranscriptFinal(session: AgentSession, finalText: string): void {
    const clean = finalText.trim();
    if (!clean || session.suppressedTurn) return;

    this.clearThinkingTimer(session);
    session.lastFinalizedTranscript = clean;
    this.callbacks.onAssistantTranscript(session.agent.id, clean, true);

    const hasQueuedPcm = Boolean(this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08);
    if (hasQueuedPcm || session.webrtcSpeaking || session.speechSynthActive || session.ttsUtterance !== null) {
      // Wait for audio to finish playing before advancing the speaker queue
      session.pendingFinalTranscript = clean;
      return;
    }

    session.lastFinalizedTranscript = null;
    session.currentAssistantItemId = null;
    this.emitPlaybackProgress(session, false);
    session.state = "listening";
    if (this.speakingAgentId === session.agent.id) {
      this.lastSpeakerId = session.agent.id;
      this.speakingAgentId = null;
    }
    this.syncTrackEnabled();
    this.broadcastAgentReplyAndAdvance(session, clean);
  }

  private broadcastAgentReplyAndAdvance(speaker: AgentSession, transcript: string): void {
    const peers = this.getActiveLiveSessions().filter((s) => s.agent.id !== speaker.agent.id);
    if (peers.length === 0) {
      this.emitSnapshot();
      return;
    }

    const formatted = `[${speaker.agent.name}]: ${transcript}`;

    if (this.roomMode === "direct") {
      // Share context silently with all peers; no auto-reply cross-talk
      for (const peer of peers) {
        this.sendTextContext(peer, formatted, false);
      }
      this.emitSnapshot();
      return;
    }

    // Round-table mode: share context silently first, then trigger at most one next speaker
    // after a short cooldown so agents do not cut across each other.
    this.clearRoundTableTimer();
    for (const peer of peers) {
      this.sendTextContext(peer, formatted, false);
    }

    let nextSpeakerId: string | null = null;
    if (this.agentHopCount < MAX_AGENT_HOPS) {
      while (this.speakerQueue.length > 0 && !nextSpeakerId) {
        const candidate = this.speakerQueue.shift() ?? null;
        if (candidate && candidate !== speaker.agent.id && peers.some((p) => p.agent.id === candidate)) {
          nextSpeakerId = candidate;
        }
      }
      if (!nextSpeakerId) {
        nextSpeakerId = this.pickNextRoundRobinAgent(speaker.agent.id);
      }
    } else {
      this.hopsExhausted = true;
    }

    if (nextSpeakerId) {
      const scheduledId = nextSpeakerId;
      const scheduledGen = this.sessions.get(scheduledId)?.connectGen ?? null;
      if (scheduledGen !== null) {
        this.agentHopCount += 1;
        this.roundTableTimer = window.setTimeout(() => {
          this.roundTableTimer = null;
          if (this.roomMode !== "round-table" || this.speakingAgentId !== null) return;
          if (this.getActiveLiveSessions().length < 2) return;
          const target = this.sessions.get(scheduledId);
          if (
            !target ||
            target.closed ||
            target.connectGen !== scheduledGen ||
            (target.state !== "listening" && target.state !== "thinking" && target.state !== "speaking")
          ) {
            return;
          }
          this.speakingAgentId = target.agent.id;
          target.suppressedTurn = false;
          if (target.outputGain) target.outputGain.gain.value = 1;
          this.sendResponseTrigger(target);
          this.syncTrackEnabled();
          this.emitSnapshot();
        }, ROUND_TABLE_COOLDOWN_MS);
      }
    }
    this.emitSnapshot();
  }

  private pickNextRoundRobinAgent(afterAgentId: string | null): string | null {
    const live = this.getActiveLiveSessions();
    if (live.length < 2) return null;
    if (!afterAgentId) return live[0].agent.id;
    const idx = live.findIndex((s) => s.agent.id === afterAgentId);
    if (idx === -1) return live[0].agent.id;
    return live[(idx + 1) % live.length].agent.id;
  }

  private handleUserTranscript(
    text: string,
    opts?: { sourceSession?: AgentSession; triggerFallbackResponse?: boolean },
  ): void {
    const clean = text.trim();
    if (!clean) return;

    const now = Date.now();
    if (
      clean.toLowerCase() === this.lastUserTranscript.toLowerCase() &&
      now - this.lastUserTranscriptAt < 2_500
    ) {
      return;
    }
    this.lastUserTranscript = clean;
    this.lastUserTranscriptAt = now;
    this.clearRoundTableTimer();
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    if (this.speakingAgentId === null) {
      for (const s of this.getActiveLiveSessions()) {
        if (s.suppressedTurn) {
          s.suppressedTurn = false;
          if (s.outputGain) s.outputGain.gain.value = 1;
        }
      }
    }
    this.callbacks.onUserTranscript(clean);

    // Keep HTTP-fallback Gemini sessions in sync with spoken user transcripts
    const liveSessions = this.getActiveLiveSessions();
    for (const s of liveSessions) {
      if (s.agent.provider === "gemini" && s.geminiUseHttpFallback) {
        this.appendGeminiHistory(s, { role: "user", parts: [{ text: clean }] });
      }
    }

    // If user named a specific joined agent, route directly to them
    const liveAgents = liveSessions.map((s) => s.agent);
    if (liveAgents.length > 1) {
      const mentioned = findMentionedAgent(clean, liveAgents);
      if (mentioned) {
        this.triggerAgent(mentioned.id);
        return;
      }
      if (
        opts?.triggerFallbackResponse &&
        opts.sourceSession &&
        opts.sourceSession.agent.provider === "gemini" &&
        opts.sourceSession.geminiUseHttpFallback &&
        !opts.sourceSession.closed &&
        this.speakingAgentId === null
      ) {
        this.speakingAgentId = opts.sourceSession.agent.id;
        void this.runGeminiStreamTurn(opts.sourceSession, opts.sourceSession.connectGen);
      }
    } else if (
      liveSessions.length === 1 &&
      liveSessions[0].agent.provider === "gemini" &&
      liveSessions[0].geminiUseHttpFallback &&
      opts?.triggerFallbackResponse !== false &&
      !liveSessions[0].hasActiveResponse
    ) {
      this.speakingAgentId = liveSessions[0].agent.id;
      void this.runGeminiStreamTurn(liveSessions[0], liveSessions[0].connectGen);
    }
  }

  private waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2_000): Promise<void> {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", onStateChange);
        pc.removeEventListener("icecandidate", onCandidate);
        resolve();
      };
      const onStateChange = () => {
        if (pc.iceGatheringState === "complete") finish();
      };
      const onCandidate = (ev: RTCPeerConnectionIceEvent) => {
        if (ev.candidate === null) finish();
      };
      const timer = window.setTimeout(finish, timeoutMs);
      pc.addEventListener("icegatheringstatechange", onStateChange);
      pc.addEventListener("icecandidate", onCandidate);
    });
  }

  private async executeVoiceTool(
    session: AgentSession,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const str = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    const defaultEnvId = this.callbacks.getDefaultEnvironmentId?.()?.trim() || undefined;
    const environmentId = str("environmentId") || defaultEnvId;

    if (toolName === "list_projects") {
      if (!this.apiClient.getVoiceT3Projects) {
        return { ok: false, detail: "T3 projects API is unavailable" };
      }
      const res = await this.apiClient.getVoiceT3Projects({ environmentId });
      return { ok: !res.error, configured: res.configured, projects: res.projects, ...(res.error ? { detail: res.error } : {}) };
    }

    if (toolName === "list_threads") {
      if (!this.apiClient.getVoiceT3Threads) {
        return { ok: false, detail: "T3 threads API is unavailable" };
      }
      const projectId = str("projectId") || undefined;
      const res = await this.apiClient.getVoiceT3Threads({ projectId, environmentId, limit: 25 });
      return { ok: !res.error, configured: res.configured, threads: res.threads, ...(res.error ? { detail: res.error } : {}) };
    }

    if (toolName === "read_thread") {
      const threadId = str("threadId");
      if (!threadId) return { ok: false, detail: 'Missing required "threadId" argument' };
      if (!this.apiClient.getVoiceT3Thread) {
        return { ok: false, detail: "T3 thread read API is unavailable" };
      }
      const res = await this.apiClient.getVoiceT3Thread(threadId, { environmentId, limit: 20 });
      return {
        ok: Boolean(res.thread) && !res.error,
        configured: res.configured,
        thread: res.thread,
        messages: res.messages,
        ...(res.error ? { detail: res.error } : {}),
      };
    }

    if (toolName === "create_thread") {
      const projectId = str("projectId");
      const title = str("title");
      const prompt = str("prompt") || undefined;
      if (!projectId) return { ok: false, detail: 'Missing required "projectId" argument' };
      if (!title) return { ok: false, detail: 'Missing required "title" argument' };
      if (this.callbacks.onToolCreateThread) {
        const res = await this.callbacks.onToolCreateThread(session.agent.id, {
          projectId,
          title,
          prompt,
          environmentId,
        });
        return {
          ok: res.ok,
          ...(res.thread ? { thread: res.thread } : {}),
          detail: res.detail ?? (res.ok ? "Created T3 thread" : "Failed to create T3 thread"),
        };
      }
      if (!this.apiClient.createVoiceT3Thread) {
        return { ok: false, detail: "T3 thread creation API is unavailable" };
      }
      const created = await this.apiClient.createVoiceT3Thread({
        projectId,
        title,
        prompt,
        environmentId,
        agentName: session.agent.name,
      });
      return { ok: created.ok, thread: created.thread, detail: `Created T3 thread "${created.thread.title}"` };
    }

    if (toolName === "send_to_thread") {
      const message = str("message") || str("text");
      const threadId = str("threadId") || undefined;
      if (!message) return { ok: false, detail: 'Missing required "message" argument' };
      const res = await this.callbacks.onToolSendToThread(session.agent.id, message, {
        ...(threadId ? { threadId } : {}),
        ...(environmentId ? { environmentId } : {}),
      });
      return { ok: res.ok, detail: res.detail ?? (res.ok ? "Sent to T3 thread" : "Failed") };
    }

    return { ok: false, detail: `Unknown tool "${toolName}"` };
  }

  private async connectGrokWebSocket(
    session: AgentSession,
    remoteSession: VoiceSessionInfo,
    opts: VoiceAgentConnectOptions,
    gen: number,
  ): Promise<void> {
    if (!remoteSession.token) {
      throw new Error("Grok voice session did not include an authentication token");
    }
    const wsUrl = assertSecureUrl(remoteSession.url, "Grok Realtime WebSocket");
    const ws = new WebSocket(wsUrl, ["realtime", `xai-client-secret.${remoteSession.token}`]);
    session.ws = ws;

    ws.onopen = () => {
      if (session.closed || gen !== session.connectGen) return;
      ws.send(
        JSON.stringify(
          buildGrokSessionUpdate({
            voice: remoteSession.voice,
            instructions: opts.instructions,
            turnDetection: this.effectiveTurnDetection(),
            includeAudioFormat: true,
            includeTools: true,
          }),
        ),
      );
      session.setupComplete = true;
      session.pcmRate = 24_000;
      session.onPcmChunk = (audio) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
        }
      };
      session.state = "listening";
      this.emitSnapshot();
    };

    ws.onmessage = (event) => {
      if (session.closed || gen !== session.connectGen) return;
      if (typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(session, msg, (payload) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
      });
    };

    ws.onerror = () => {
      if (session.closed || gen !== session.connectGen) return;
      this.handleAgentDrop(session, "Grok Realtime WebSocket connection failed");
    };

    ws.onclose = () => {
      if (session.closed || gen !== session.connectGen) return;
      this.handleAgentDrop(session);
    };
  }

  private async connectGeminiWebSocket(
    session: AgentSession,
    remoteSession: VoiceSessionInfo,
    opts: VoiceAgentConnectOptions,
    gen: number,
  ): Promise<void> {
    if (!remoteSession.token) {
      throw new Error("Gemini voice session did not include an authentication token");
    }
    const wsUrl = assertSecureUrl(remoteSession.url, "Gemini Live WebSocket");
    const textOnly = isTextOnlyGeminiLiveModel(remoteSession.model);
    session.geminiUseHttpFallback = textOnly;
    session.geminiChatUrl = textOnly
      ? assertSecureUrl(deriveGeminiStreamUrl(wsUrl), "Gemini streamGenerateContent endpoint")
      : null;
    session.geminiToken = remoteSession.token;
    session.geminiInstructions = opts.instructions;
    session.geminiHistory = [];

    const ws = new WebSocket(wsUrl, ["gemini-live", `gemini-api-key.${remoteSession.token}`]);
    session.ws = ws;

    ws.onopen = () => {
      if (session.closed || gen !== session.connectGen) return;
      session.textOnlyGemini = textOnly;
      ws.send(
        JSON.stringify({
          setup: {
            model: remoteSession.model,
            generationConfig: textOnly
              ? {
                  responseModalities: ["TEXT"],
                }
              : {
                  responseModalities: ["AUDIO"],
                  speechConfig: {
                    voiceConfig: {
                      prebuiltVoiceConfig: { voiceName: remoteSession.voice },
                    },
                  },
                },
            systemInstruction: {
              parts: [{ text: opts.instructions }],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: [...VOICE_T3_TOOLS] }],
          },
        }),
      );
      // Stay in "connecting" until upstream confirms setupComplete.
      session.state = "connecting";
      this.emitSnapshot();
    };

    ws.onmessage = async (event) => {
      if (session.closed || gen !== session.connectGen) return;
      const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text().catch(() => "");
      if (!text || session.closed || gen !== session.connectGen) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.error !== undefined) {
        const errObj = msg.error as { message?: unknown; code?: unknown; status?: unknown } | undefined;
        if (isBenignCancelRaceError(errObj?.code ?? errObj?.status, errObj?.message)) {
          if (isAlreadyHasActiveResponseError(errObj?.code ?? errObj?.status, errObj?.message)) {
            session.hasActiveResponse = true;
          } else {
            session.hasActiveResponse = false;
            this.clearThinkingTimer(session);
          }
          return;
        }
        const errText = typeof errObj?.message === "string" ? errObj.message : "Gemini Live returned an error";
        this.handleAgentDrop(session, errText);
        return;
      }
      if (msg.setupComplete !== undefined && !session.setupComplete) {
        session.setupComplete = true;
        session.pcmRate = 16_000;
        session.onPcmChunk = (data) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                realtimeInput: {
                  mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data }],
                },
              }),
            );
          }
        };
        session.state = "listening";
        if (session.geminiUseHttpFallback) {
          this.syncTrackEnabled();
        }
        this.emitSnapshot();
      }
      const serverContent = msg.serverContent as Record<string, unknown> | undefined;
      if (serverContent) {
        if (serverContent.interrupted === true) {
          const isSpeakingOrBusy =
            this.speakingAgentId === session.agent.id ||
            session.state === "speaking" ||
            session.state === "thinking" ||
            session.activeSources.size > 0 ||
            session.speechSynthActive ||
            session.ttsUtterance !== null;
          if (isSpeakingOrBusy) {
            this.handleAgentBargeIn(session, { serverConfirmed: true });
          } else {
            session.hasActiveResponse = false;
            this.clearThinkingTimer(session);
            session.assistantDraft = "";
            if (session.suppressedTurn) {
              session.suppressedTurn = false;
              if (session.outputGain) session.outputGain.gain.value = 1;
            }
          }
        }
        const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(modelTurn?.parts)) {
          session.hasActiveResponse = true;
          for (const part of modelTurn.parts) {
            const inline = part.inlineData as { mimeType?: string; data?: string } | undefined;
            if (inline?.data && inline.mimeType?.startsWith("audio/pcm")) {
              this.playPcm16Chunk(session, inline.data, 24_000);
            }
            if (typeof part.text === "string" && part.text.trim() && !session.suppressedTurn) {
              session.assistantDraft += part.text;
              this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
            }
          }
        }
        const outputTranscript = (serverContent.outputTranscription as { text?: string } | undefined)?.text;
        if (typeof outputTranscript === "string" && outputTranscript.trim() && !session.suppressedTurn) {
          session.assistantDraft += outputTranscript;
          this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
        }
        const inputTranscript = (serverContent.inputTranscription as { text?: string } | undefined)?.text;
        if (typeof inputTranscript === "string" && inputTranscript.trim()) {
          if (
            session.state === "speaking" ||
            session.speechSynthActive ||
            session.ttsUtterance !== null ||
            session.activeSources.size > 0
          ) {
            this.handleAgentBargeIn(session, { serverConfirmed: true });
          } else {
            session.suppressedTurn = false;
            if (session.outputGain) {
              session.outputGain.gain.value = 1;
            }
          }
          if (session.geminiUseHttpFallback) {
            this.handleGeminiFallbackInputTranscription(session, inputTranscript, gen);
          } else {
            this.handleUserTranscript(inputTranscript);
          }
        }
        if (serverContent.turnComplete) {
          session.hasActiveResponse = false;
          this.clearThinkingTimer(session);
          const finalText = session.assistantDraft.trim();
          session.assistantDraft = "";
          if (finalText) {
            if (session.textOnlyGemini && !session.audioPlayedForTurn && !session.suppressedTurn) {
              this.speakTextFallback(session, finalText);
            }
            this.onAgentTranscriptFinal(session, finalText);
          } else if (session.state === "thinking") {
            session.state = "listening";
            if (this.speakingAgentId === session.agent.id) {
              this.speakingAgentId = null;
            }
            this.syncTrackEnabled();
            this.emitSnapshot();
          }
          if (session.suppressedTurn) {
            session.suppressedTurn = false;
            if (session.outputGain) session.outputGain.gain.value = 1;
          }
        }
      }

      const toolCall = msg.toolCall as
        | { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> }
        | undefined;
      if (Array.isArray(toolCall?.functionCalls)) {
        for (const call of toolCall.functionCalls) {
          if (!call.name) continue;
          const sendToolReply = (response: Record<string, unknown>) => {
            if (session.closed || gen !== session.connectGen || ws.readyState !== WebSocket.OPEN) return;
            ws.send(
              JSON.stringify({
                toolResponse: {
                  functionResponses: [
                    {
                      id: call.id,
                      name: call.name,
                      response,
                    },
                  ],
                },
              }),
            );
          };
          this.executeVoiceTool(session, call.name, call.args ?? {})
            .then((res) => sendToolReply(res))
            .catch((err) => {
              const detail = err instanceof Error ? err.message : `Failed to run ${call.name}`;
              sendToolReply({ ok: false, detail });
            });
        }
      }
    };

    ws.onerror = () => {
      if (session.closed || gen !== session.connectGen) return;
      // Wait for onclose when possible so close reason is preserved; if already closed, drop now.
      if (ws.readyState === WebSocket.CLOSED) {
        this.handleAgentDrop(session, "Gemini Live WebSocket connection failed");
      }
    };

    ws.onclose = (ev) => {
      if (session.closed || gen !== session.connectGen) return;
      const reason = typeof ev?.reason === "string" ? ev.reason.trim() : "";
      const code = typeof ev?.code === "number" ? ev.code : 0;
      if (!session.setupComplete) {
        const detail = reason
          ? `Gemini Live setup failed: ${reason}${code ? ` (code ${code})` : ""}`
          : `Gemini Live closed before setup completed${code ? ` (code ${code})` : ""}`;
        this.handleAgentDrop(session, detail);
        return;
      }
      if (code && code !== 1000 && code !== 1001 && reason) {
        this.handleAgentDrop(session, `Gemini Live closed: ${reason} (code ${code})`);
        return;
      }
      this.handleAgentDrop(session);
    };
  }

  private async runGeminiStreamTurn(session: AgentSession, gen: number, depth = 0): Promise<void> {
    if (session.closed || gen !== session.connectGen || !session.geminiChatUrl || !session.geminiToken) {
      return;
    }
    const lastTurn = session.geminiHistory[session.geminiHistory.length - 1];
    if (!lastTurn || lastTurn.role !== "user") {
      if (session.state === "thinking" && !session.hasActiveResponse) {
        session.state = "listening";
        if (this.speakingAgentId === session.agent.id) {
          this.speakingAgentId = null;
        }
        this.emitSnapshot();
      }
      return;
    }

    if (session.activeAbortController) {
      session.activeAbortController.abort();
      session.activeAbortController = null;
    }

    const controller = new AbortController();
    session.activeAbortController = controller;
    session.suppressedTurn = false;
    if (session.outputGain) {
      session.outputGain.gain.value = 1;
    }
    session.hasActiveResponse = true;
    session.assistantDraft = "";
    this.enterThinking(session);
    this.emitSnapshot();

    let replyText = "";
    const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const consumePayload = (payload: unknown): void => {
      if (!payload || typeof payload !== "object") return;
      if (Array.isArray(payload)) {
        for (const item of payload) consumePayload(item);
        return;
      }
      const candidates = (payload as { candidates?: unknown }).candidates;
      if (!Array.isArray(candidates)) return;
      for (const candidate of candidates) {
        const parts = (candidate as { content?: { parts?: unknown } })?.content?.parts;
        if (!Array.isArray(parts)) continue;
        for (const rawPart of parts) {
          if (!rawPart || typeof rawPart !== "object") continue;
          const part = rawPart as Record<string, unknown>;
          if (part.thought === true) continue;
          if (typeof part.text === "string" && part.text.length > 0) {
            replyText += part.text;
            if (!session.suppressedTurn) {
              session.assistantDraft = replyText;
              this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
            }
          }
          const fc = part.functionCall as { name?: unknown; args?: unknown } | undefined;
          if (fc && typeof fc.name === "string" && fc.name.trim()) {
            const args =
              fc.args && typeof fc.args === "object" && !Array.isArray(fc.args)
                ? (fc.args as Record<string, unknown>)
                : {};
            functionCalls.push({ name: fc.name, args });
          }
        }
      }
    };

    try {
      const response = await fetch(session.geminiChatUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": session.geminiToken,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: session.geminiInstructions }],
          },
          contents: session.geminiHistory,
          tools: [{ functionDeclarations: [...VOICE_T3_TOOLS] }],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        throw new Error(bodyText.trim().slice(0, 200) || `Gemini stream failed (HTTP ${response.status})`);
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (response.body && contentType.includes("text/event-stream")) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (session.closed || gen !== session.connectGen || controller.signal.aborted) {
            reader.cancel().catch(() => undefined);
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;
            try {
              consumePayload(JSON.parse(dataStr));
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
        const tail = buffer.trim();
        if (tail.startsWith("data:")) {
          const dataStr = tail.slice(5).trim();
          if (dataStr && dataStr !== "[DONE]") {
            try {
              consumePayload(JSON.parse(dataStr));
            } catch {
              // ignore malformed tail chunk
            }
          }
        }
      } else {
        const text = await response.text();
        if (text.trim().startsWith("data:")) {
          for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;
            try {
              consumePayload(JSON.parse(dataStr));
            } catch {
              // ignore malformed SSE chunk
            }
          }
        } else if (text.trim()) {
          consumePayload(JSON.parse(text));
        }
      }

      if (session.closed || gen !== session.connectGen || controller.signal.aborted) {
        return;
      }

      if (functionCalls.length > 0 && depth < 3) {
        this.appendGeminiHistory(session, {
          role: "model",
          parts: functionCalls.map((fc) => ({ functionCall: { name: fc.name, args: fc.args } })),
        });
        const responseParts: Array<Record<string, unknown>> = [];
        for (const call of functionCalls) {
          let result: Record<string, unknown>;
          try {
            result = await this.executeVoiceTool(session, call.name, call.args);
          } catch (err) {
            result = { ok: false, detail: err instanceof Error ? err.message : `Failed to run ${call.name}` };
          }
          if (session.closed || gen !== session.connectGen || controller.signal.aborted) {
            return;
          }
          responseParts.push({
            functionResponse: {
              name: call.name,
              response: result,
            },
          });
        }
        this.appendGeminiHistory(session, { role: "user", parts: responseParts });
        if (session.activeAbortController === controller) {
          session.activeAbortController = null;
        }
        await this.runGeminiStreamTurn(session, gen, depth + 1);
        return;
      }

      if (session.activeAbortController === controller) {
        session.activeAbortController = null;
        session.hasActiveResponse = false;
        this.clearThinkingTimer(session);
      }

      const finalText = replyText.trim();
      session.assistantDraft = "";
      if (finalText) {
        this.appendGeminiHistory(session, { role: "model", parts: [{ text: finalText }] });
        if (!session.suppressedTurn) {
          this.speakBrowserTts(session, finalText, gen);
          this.onAgentTranscriptFinal(session, finalText);
        } else {
          session.suppressedTurn = false;
          if (session.outputGain) session.outputGain.gain.value = 1;
          session.state = "listening";
          if (this.speakingAgentId === session.agent.id) {
            this.speakingAgentId = null;
          }
          this.syncTrackEnabled();
          this.emitSnapshot();
        }
      } else {
        session.suppressedTurn = false;
        if (session.outputGain) session.outputGain.gain.value = 1;
        session.state = "listening";
        if (this.speakingAgentId === session.agent.id) {
          this.speakingAgentId = null;
        }
        this.syncTrackEnabled();
        this.emitSnapshot();
      }
    } catch (err) {
      if (session.activeAbortController === controller) {
        session.activeAbortController = null;
        session.hasActiveResponse = false;
        this.clearThinkingTimer(session);
      }
      if (
        session.closed ||
        gen !== session.connectGen ||
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError")
      ) {
        return;
      }
      const detail = err instanceof Error ? err.message : "Gemini request failed";
      session.assistantDraft = "";
      session.state = "listening";
      if (this.speakingAgentId === session.agent.id) {
        this.speakingAgentId = null;
      }
      this.callbacks.onError(session.agent.id, session.agent.name, detail);
      this.syncTrackEnabled();
      this.emitSnapshot();
    }
  }

  private async connectCodexWebRtc(
    session: AgentSession,
    remoteSession: VoiceSessionInfo,
    opts: VoiceAgentConnectOptions,
    gen: number,
  ): Promise<void> {
    const pc = new RTCPeerConnection();
    session.pc = pc;

    if (this.micStream) {
      const tracks = this.micStream.getAudioTracks();
      if (tracks.length > 0) {
        const baseTrack = tracks[0];
        const perPeerTrack = typeof baseTrack.clone === "function" ? baseTrack.clone() : baseTrack;
        session.micTrack = perPeerTrack;
        session.ownsMicTrack = perPeerTrack !== baseTrack;
        perPeerTrack.enabled = this.shouldForwardMicToSession(session);
        pc.addTrack(perPeerTrack, this.micStream);
      }
    }

    pc.ontrack = (ev) => {
      if (session.closed || gen !== session.connectGen) return;
      const stream = ev.streams[0];
      if (!stream || !this.audioCtx || !session.outputGain) return;
      const audioEl = new Audio();
      audioEl.autoplay = true;
      audioEl.muted = true;
      audioEl.srcObject = stream;
      audioEl.play().catch(() => undefined);
      session.remoteAudioEl = audioEl;

      const remoteAnalyser = this.audioCtx.createAnalyser();
      remoteAnalyser.fftSize = 256;
      remoteAnalyser.smoothingTimeConstant = 0.75;
      session.remoteAnalyser = remoteAnalyser;

      const remoteSource = this.audioCtx.createMediaStreamSource(stream);
      session.remoteSource = remoteSource;
      remoteSource.connect(remoteAnalyser);
      remoteAnalyser.connect(session.outputGain);
      this.startWebRtcOutputMonitor(session, gen);
    };

    const dc = pc.createDataChannel("oai-events");
    session.dc = dc;

    dc.onopen = () => {
      if (session.closed || gen !== session.connectGen) return;
      dc.send(
        JSON.stringify(
          buildCodexSessionUpdate({
            instructions: opts.instructions,
            voice: remoteSession.voice,
            turnDetection: this.effectiveTurnDetection(),
            includeTranscription: true,
            includeTools: true,
          }),
        ),
      );
      session.setupComplete = true;
      session.state = "listening";
      this.emitSnapshot();
    };

    dc.onmessage = (ev) => {
      if (session.closed || gen !== session.connectGen || typeof ev.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(session, msg, (payload) => {
        if (dc.readyState === "open") dc.send(JSON.stringify(payload));
      });
    };

    pc.onconnectionstatechange = () => {
      if (session.closed || gen !== session.connectGen) return;
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.handleAgentDrop(session, "Codex Realtime WebRTC connection dropped");
      }
    };

    const offer = await pc.createOffer();
    if (session.closed || gen !== session.connectGen) return;
    await pc.setLocalDescription(offer);
    if (session.closed || gen !== session.connectGen) return;
    await this.waitForIceGathering(pc, 2_000);
    if (session.closed || gen !== session.connectGen) return;
    const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";

    const answer = await this.apiClient.exchangeVoiceCodexOffer({
      sdp: localSdp,
      model: remoteSession.model,
      voice: remoteSession.voice,
      app: remoteSession.app,
    });
    if (session.closed || gen !== session.connectGen) return;
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  }

  private handleRealtimeJsonEvent(
    session: AgentSession,
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "input_audio_buffer.speech_started") {
      // NEVER cancel/interrupt a currently speaking peer because another peer's VAD fired on speaker bleed.
      if (this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id) {
        return;
      }
      const isThisSessionBusy =
        this.speakingAgentId === session.agent.id ||
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking;
      if (isThisSessionBusy) {
        // Full-duplex conversational barge-in: immediately cut off local audio, truncate model context,
        // cancel only if a response is still actively generating, and return cleanly to listening.
        this.handleAgentBargeIn(session);
        return;
      }
      this.clearRoundTableTimer();
      this.agentHopCount = 0;
      this.hopsExhausted = false;
      session.suppressedTurn = false;
      if (session.outputGain) session.outputGain.gain.value = 1;
      if (session.state !== "listening") {
        this.clearThinkingTimer(session);
        session.state = "listening";
        this.emitSnapshot();
      }
    } else if (type === "input_audio_buffer.speech_stopped") {
      if (this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id) {
        return;
      }
      if (this.speakingAgentId === session.agent.id && session.state === "speaking") {
        return;
      }
      if (session.suppressedTurn && this.speakingAgentId === null) {
        session.suppressedTurn = false;
        if (session.outputGain) session.outputGain.gain.value = 1;
      }
      if (this.roomMode === "round-table" || this.getActiveLiveSessions().length <= 1) {
        this.enterThinking(session);
        this.emitSnapshot();
      }
    } else if (type === "response.created") {
      session.hasActiveResponse = true;
      session.currentAssistantItemId = null;
      session.lastFinalizedTranscript = null;
      if (session.suppressedTurn) {
        this.cancelAgentResponse(session);
        return;
      }
      if (this.claimOrQueueFloor(session)) {
        this.enterThinking(session);
        this.emitSnapshot();
      }
    } else if (type === "response.output_item.added") {
      const item = msg.item as { id?: unknown; role?: unknown; type?: unknown } | undefined;
      if (typeof item?.id === "string" && item.id.length > 0 && item.type !== "function_call") {
        session.currentAssistantItemId = item.id;
      }
    } else if (type === "response.done" || type === "response.cancelled" || type === "response.canceled") {
      session.hasActiveResponse = false;
      this.clearThinkingTimer(session);
      if (session.suppressedTurn) {
        session.suppressedTurn = false;
        session.assistantDraft = "";
        if (session.outputGain) session.outputGain.gain.value = 1;
        if (session.state !== "listening") {
          session.state = "listening";
          this.emitSnapshot();
        }
      } else if (session.state === "thinking" && !session.webrtcSpeaking && session.activeSources.size === 0) {
        session.state = "listening";
        if (this.speakingAgentId === session.agent.id) {
          this.speakingAgentId = null;
        }
        this.syncTrackEnabled();
        this.emitSnapshot();
      }
    } else if (
      (type === "response.output_audio.delta" || type === "response.audio.delta") &&
      typeof msg.delta === "string"
    ) {
      if (typeof msg.item_id === "string" && msg.item_id.length > 0) {
        session.currentAssistantItemId = msg.item_id;
      }
      this.playPcm16Chunk(session, msg.delta, 24_000);
    } else if (
      (type === "response.output_audio_transcript.delta" || type === "response.audio_transcript.delta") &&
      typeof msg.delta === "string"
    ) {
      if (typeof msg.item_id === "string" && msg.item_id.length > 0) {
        session.currentAssistantItemId = msg.item_id;
      }
      if (!session.suppressedTurn) {
        session.assistantDraft += msg.delta;
        this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
      }
    } else if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
      if (typeof msg.item_id === "string" && msg.item_id.length > 0) {
        session.currentAssistantItemId = msg.item_id;
      }
      const finalText = typeof msg.transcript === "string" ? msg.transcript : session.assistantDraft;
      session.assistantDraft = "";
      if (finalText.trim() && !session.suppressedTurn) {
        this.onAgentTranscriptFinal(session, finalText.trim());
      } else {
        if (session.suppressedTurn) {
          session.suppressedTurn = false;
          if (session.outputGain) session.outputGain.gain.value = 1;
        }
        if (session.state !== "listening") {
          session.state = "listening";
          this.emitSnapshot();
        }
      }
    } else if (type === "conversation.item.input_audio_transcription.completed" && typeof msg.transcript === "string") {
      if (msg.transcript.trim()) this.handleUserTranscript(msg.transcript.trim());
    } else if (type === "response.function_call_arguments.done" && typeof msg.name === "string") {
      const callId = typeof msg.call_id === "string" ? msg.call_id : "";
      const toolName = msg.name;
      const sendToolOutput = (result: Record<string, unknown>) => {
        if (session.closed) return;
        send({
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: JSON.stringify(result),
          },
        });
        send({ type: "response.create" });
      };
      let parsedArgs: Record<string, unknown> = {};
      try {
        const raw = JSON.parse(typeof msg.arguments === "string" ? msg.arguments : "{}");
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsedArgs = raw as Record<string, unknown>;
        }
      } catch {
        sendToolOutput({ ok: false, detail: `Invalid JSON arguments for "${toolName}"` });
        return;
      }
      this.executeVoiceTool(session, toolName, parsedArgs)
        .then((res) => sendToolOutput(res))
        .catch((err) => {
          const detail = err instanceof Error ? err.message : `Failed to run ${toolName}`;
          sendToolOutput({ ok: false, detail });
        });
    } else if (type === "error") {
      const errObj = msg.error as { message?: unknown; code?: unknown } | undefined;
      // Ignore benign cancellation or duplicate-response errors during speaker arbitration
      if (isBenignCancelRaceError(errObj?.code, errObj?.message)) {
        if (isAlreadyHasActiveResponseError(errObj?.code, errObj?.message)) {
          session.hasActiveResponse = true;
        } else {
          session.hasActiveResponse = false;
        }
        return;
      }
      const errText = typeof errObj?.message === "string" ? errObj.message : "Voice provider returned an error";
      this.handleAgentDrop(session, errText);
    }
  }
}

export type VoiceProviderOrFallback = VoiceProviderId;
