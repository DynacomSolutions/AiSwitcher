import { api } from "../../lib/api";
import { assertSecureUrl } from "../../lib/secure-url";
import type { VoiceProviderId, VoiceSessionInfo } from "../../types/api";
import {
  type SpeakerIdentity,
  VoiceSpeakerDiarizer,
} from "./speaker-diarizer";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  CALM_SERVER_VAD,
  findMentionedAgent,
  GEMINI_KEEPALIVE_INTERVAL_MS,
  isAlreadyHasActiveResponseError,
  isBenignCancelRaceError,
  joinTranscriptChunks,
  MAX_AGENT_HOPS,
  MUTED_SPEECH_DISMISS_SILENCE_MS,
  MUTED_SPEECH_POLL_MS,
  MUTED_SPEECH_RMS_THRESHOLD,
  MUTED_SPEECH_SUSTAIN_MS,
  normalizeVoiceForProvider,
  ROUND_TABLE_COOLDOWN_MS,
  THINKING_WATCHDOG_MS,
  truncateTranscriptAtSpokenPosition,
  USER_TURN_DISPATCH_DELAY_MS,
  VOICE_T3_TOOLS,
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
  GEMINI_KEEPALIVE_INTERVAL_MS,
  MAX_AGENT_HOPS,
  MUTED_SPEECH_DISMISS_SILENCE_MS,
  MUTED_SPEECH_RMS_THRESHOLD,
  MUTED_SPEECH_SUSTAIN_MS,
  ROUND_TABLE_COOLDOWN_MS,
  THINKING_WATCHDOG_MS,
  USER_TURN_DISPATCH_DELAY_MS,
};

const MAX_GEMINI_RECONNECT_ATTEMPTS = 2;
const DEFAULT_GEMINI_RECONNECT_DELAY_MS = 800;
// 20ms of 16kHz PCM16 silence (320 samples = 640 zero bytes) for idle Gemini Live keepalive.
const SILENT_PCM16_20MS_BASE64 = float32ToPcm16Base64(new Float32Array(320));

export interface VoicePlaybackProgress {
  agentId: string;
  spokenMs: number;
  totalAudioMs: number | null;
  spokenRatio: number;
  spokenCharIndex?: number;
  isSpeaking: boolean;
}

export interface UserTranscriptMeta {
  turnId: string;
  isFinal: boolean;
  speaker?: SpeakerIdentity;
}

export interface VoiceRoomCallbacks {
  onSnapshotChange: (snapshot: VoiceRoomSnapshot) => void;
  onError: (agentId: string, agentName: string, message: string) => void;
  onUserTranscript: (text: string, meta?: UserTranscriptMeta) => void;
  onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => void;
  onPlaybackProgress?: (progress: VoicePlaybackProgress) => void;
  onAssistantInterrupted?: (
    agentId: string,
    truncatedText: string,
    spokenCharIndex: number,
    alreadyFinalized: boolean,
  ) => void;
  onMutedSpeechDetected?: (speakingWhileMuted: boolean) => void;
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
  hasActiveResponse: boolean;
  assistantDraft: string;
  userTranscriptDraft: string;
  pendingFinalTranscript: string | null;
  pendingAudioOnlyAdvance: boolean;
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
  lastConnectOpts: VoiceAgentConnectOptions;
  geminiKeepaliveTimer: number | null;
  geminiReconnectTimer: number | null;
  geminiReconnectAttempts: number;
  lastWsSendAt: number;
}

export interface VoiceRoomEngineOptions {
  thinkingTimeoutMs?: number;
  geminiKeepaliveMs?: number;
  geminiReconnectDelayMs?: number;
  userTurnDispatchDelayMs?: number;
  mutedSpeechSustainMs?: number;
  mutedSpeechDismissMs?: number;
  mutedSpeechPollMs?: number;
}

export class VoiceRoomEngine {
  private callbacks: VoiceRoomCallbacks;
  private apiClient: VoiceRoomApiClient;
  private sessions = new Map<string, AgentSession>();
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private readonly speakerDiarizer = new VoiceSpeakerDiarizer();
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
  private spokenInCurrentRound = new Set<string>();
  private directAddressedTurn = false;
  private roundDispatched = false;
  private userSpeaking = false;
  private roundTableTimer: number | null = null;
  private roundDispatchTimer: number | null = null;
  private agentHopCount = 0;
  private hopsExhausted = false;

  private userTurnSeq = 0;
  private activeUserTurnId: string | null = null;
  private activeUserTurnBestText = "";
  private activeUserTurnHasFinal = false;
  private activeUserTurnSpeaker: SpeakerIdentity | null = null;
  private activeUserTurnFinalAgents = new Set<string>();
  private roundUserTranscript: string | null = null;
  private thinkingTimeoutMs: number;
  private geminiKeepaliveMs: number;
  private geminiReconnectDelayMs: number;
  private userTurnDispatchDelayMs: number;
  private mutedSpeechSustainMs: number;
  private mutedSpeechDismissMs: number;
  private mutedSpeechPollMs: number;
  private mutedSpeechMonitorId: number | null = null;
  private mutedSpeechAboveSince = 0;
  private mutedSpeechLastVoiceAt = 0;
  private mutedSpeechAlertActive = false;

  constructor(
    callbacks: VoiceRoomCallbacks,
    apiClient: VoiceRoomApiClient = api,
    options?: VoiceRoomEngineOptions,
  ) {
    this.callbacks = callbacks;
    this.apiClient = apiClient;
    this.thinkingTimeoutMs = options?.thinkingTimeoutMs ?? THINKING_WATCHDOG_MS;
    this.geminiKeepaliveMs = options?.geminiKeepaliveMs ?? GEMINI_KEEPALIVE_INTERVAL_MS;
    this.geminiReconnectDelayMs = options?.geminiReconnectDelayMs ?? DEFAULT_GEMINI_RECONNECT_DELAY_MS;
    this.userTurnDispatchDelayMs = options?.userTurnDispatchDelayMs ?? USER_TURN_DISPATCH_DELAY_MS;
    this.mutedSpeechSustainMs = options?.mutedSpeechSustainMs ?? MUTED_SPEECH_SUSTAIN_MS;
    this.mutedSpeechDismissMs = options?.mutedSpeechDismissMs ?? MUTED_SPEECH_DISMISS_SILENCE_MS;
    this.mutedSpeechPollMs = options?.mutedSpeechPollMs ?? MUTED_SPEECH_POLL_MS;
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
    this.syncMutedSpeechMonitor();
  }

  isMuted(): boolean {
    return this.muted;
  }

  setRoomMode(mode: RoomMode): void {
    if (this.roomMode === mode) return;
    this.roomMode = mode;
    if (mode === "direct") {
      this.clearRoundTableTimer();
      this.clearRoundDispatchTimer();
      this.speakerQueue = [];
      this.agentHopCount = 0;
      this.hopsExhausted = false;
    }
    // Sync turn detection across active Grok/Codex sessions
    this.syncTurnDetectionForAllSessions();
    this.emitSnapshot();
  }

  setMicMode(mode: MicMode): void {
    this.micMode = mode;
    if (mode === "open") {
      this.pttPressed = false;
      this.userSpeaking = false;
    }
    this.syncTrackEnabled();
    this.syncMutedSpeechMonitor();
    this.syncTurnDetectionForAllSessions();
  }

  setPttPressed(pressed: boolean): void {
    const wasPressed = this.pttPressed;
    this.pttPressed = pressed;
    if (pressed) {
      this.userSpeaking = true;
      this.beginUserTurn();
      this.bargeInForUserTurn();
      return;
    }
    if (this.micMode === "ptt" && wasPressed && !pressed) {
      this.userSpeaking = false;
      this.agentHopCount = 0;
      this.hopsExhausted = false;
      this.spokenInCurrentRound.clear();
      this.roundUserTranscript = null;
      this.directAddressedTurn = false;
      this.roundDispatched = false;
      this.speakerQueue = [];
      this.commitTurnForRoom();
    } else {
      this.userSpeaking = false;
    }
    this.syncTrackEnabled();
  }

  private beginUserTurn(): string {
    this.userTurnSeq += 1;
    const turnId = `user-turn-${this.userTurnSeq}`;
    this.activeUserTurnId = turnId;
    this.activeUserTurnBestText = "";
    this.activeUserTurnHasFinal = false;
    this.activeUserTurnSpeaker = null;
    this.activeUserTurnFinalAgents.clear();
    for (const s of this.sessions.values()) {
      s.userTranscriptDraft = "";
    }
    return turnId;
  }

  private clearRoundDispatchTimer(): void {
    if (this.roundDispatchTimer !== null) {
      window.clearTimeout(this.roundDispatchTimer);
      this.roundDispatchTimer = null;
    }
  }

  private bargeInForUserTurn(triggeringSession?: AgentSession): void {
    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.directAddressedTurn = false;
    this.roundDispatched = false;
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakingAgentId = null;

    for (const session of this.getActiveLiveSessions()) {
      const wasActive =
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking ||
        session.hasActiveResponse;
      if (wasActive) {
        const isTriggeringVad = Boolean(triggeringSession && session.agent.id === triggeringSession.agent.id);
        this.handleAgentBargeIn(session, {
          fromManualInterrupt: !isTriggeringVad,
          skipSnapshot: true,
        });
      } else {
        this.clearThinkingTimer(session);
        this.stopAgentPlayback(session);
        session.suppressedTurn = false;
        if (session.outputGain) {
          session.outputGain.gain.value = 1;
        }
        session.state = "listening";
      }
    }
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  private clearRoundTableTimer(): void {
    if (this.roundTableTimer !== null) {
      window.clearTimeout(this.roundTableTimer);
      this.roundTableTimer = null;
    }
  }

  private isMultiAgentRoom(): boolean {
    return this.getJoinedSessions().length >= 2;
  }

  private effectiveTurnDetection(): ServerVadConfig | null {
    if (this.micMode !== "open") return null;
    if (this.isMultiAgentRoom()) {
      return { ...CALM_SERVER_VAD, create_response: false };
    }
    return { ...CALM_SERVER_VAD };
  }

  private syncTurnDetectionForAllSessions(): void {
    for (const session of this.getActiveLiveSessions()) {
      this.sendTurnDetectionUpdate(session);
    }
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
        (s.state === "speaking" || s.webrtcSpeaking || s.activeSources.size > 0)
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
      session.activeSources.size > 0;
    if (isThisSessionSpeaking) return true;
    if (this.isAnyAgentSpeaking()) {
      return false;
    }
    return true;
  }

  private syncTrackEnabled(): void {
    const enabled = this.canTransmitMic();
    const shouldMonitorLocalMutedMic =
      this.muted && this.micMode === "open" && this.getJoinedSessions().length > 0;
    const anySharedWebRtcTrack = Array.from(this.sessions.values()).some(
      (s) => !s.closed && s.micTrack !== null && !s.ownsMicTrack,
    );
    const baseTrackEnabled = enabled || (shouldMonitorLocalMutedMic && !anySharedWebRtcTrack);
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = baseTrackEnabled;
      }
    }
    for (const s of this.sessions.values()) {
      if (s.closed) continue;
      const forwardMic = this.shouldForwardMicToSession(s);
      if (s.micTrack) {
        s.micTrack.enabled = forwardMic;
      }
    }
  }

  private stopMutedSpeechMonitor(): void {
    if (this.mutedSpeechMonitorId !== null) {
      window.clearInterval(this.mutedSpeechMonitorId);
      this.mutedSpeechMonitorId = null;
    }
    this.mutedSpeechAboveSince = 0;
    this.mutedSpeechLastVoiceAt = 0;
    if (this.mutedSpeechAlertActive) {
      this.mutedSpeechAlertActive = false;
      this.callbacks.onMutedSpeechDetected?.(false);
    }
  }

  private syncMutedSpeechMonitor(): void {
    const shouldRun =
      this.muted &&
      this.micMode === "open" &&
      this.getJoinedSessions().length > 0 &&
      this.inputAnalyser !== null;

    if (!shouldRun) {
      this.stopMutedSpeechMonitor();
      return;
    }
    if (this.mutedSpeechMonitorId !== null) return;

    const analyser = this.inputAnalyser;
    if (!analyser) return;
    const buf = new Uint8Array(analyser.fftSize);
    this.mutedSpeechMonitorId = window.setInterval(() => {
      if (!this.muted || this.micMode !== "open" || !this.inputAnalyser || this.getJoinedSessions().length === 0) {
        this.stopMutedSpeechMonitor();
        return;
      }
      this.inputAnalyser.getByteTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const centered = (buf[i] - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / buf.length);
      const now = Date.now();
      if (rms >= MUTED_SPEECH_RMS_THRESHOLD) {
        this.mutedSpeechLastVoiceAt = now;
        if (this.mutedSpeechAboveSince === 0) {
          this.mutedSpeechAboveSince = now;
        } else if (!this.mutedSpeechAlertActive && now - this.mutedSpeechAboveSince >= this.mutedSpeechSustainMs) {
          this.mutedSpeechAlertActive = true;
          this.callbacks.onMutedSpeechDetected?.(true);
        }
      } else {
        this.mutedSpeechAboveSince = 0;
        if (
          this.mutedSpeechAlertActive &&
          this.mutedSpeechLastVoiceAt > 0 &&
          now - this.mutedSpeechLastVoiceAt >= this.mutedSpeechDismissMs
        ) {
          this.mutedSpeechAlertActive = false;
          this.mutedSpeechLastVoiceAt = 0;
          this.callbacks.onMutedSpeechDetected?.(false);
        }
      }
    }, this.mutedSpeechPollMs);
  }

  async joinAgent(opts: VoiceAgentConnectOptions): Promise<void> {
    const { agent } = opts;
    const wasEmptyRoom = this.getJoinedSessions().length === 0;
    // Always unmute when starting a brand-new call (0 -> >=1 active agents).
    this.muted = wasEmptyRoom ? false : opts.muted;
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
      hasActiveResponse: false,
      assistantDraft: "",
      userTranscriptDraft: "",
      pendingFinalTranscript: null,
      pendingAudioOnlyAdvance: false,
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
      lastConnectOpts: opts,
      geminiKeepaliveTimer: null,
      geminiReconnectTimer: null,
      geminiReconnectAttempts: 0,
      lastWsSendAt: Date.now(),
    };
    const gen = session.connectGen;
    this.sessions.set(agent.id, session);
    this.syncTurnDetectionForAllSessions();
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
        voice: normalizeVoiceForProvider(agent.provider, agent.voice),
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
    this.syncTurnDetectionForAllSessions();
    this.syncMutedSpeechMonitor();
    this.maybeCleanupSharedAudio();
    this.emitSnapshot();
  }

  disconnectAll(): void {
    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.stopMutedSpeechMonitor();
    this.speakerQueue = [];
    for (const agentId of Array.from(this.sessions.keys())) {
      this.teardownSession(agentId, false);
    }
    this.sessions.clear();
    this.speakingAgentId = null;
    this.lastSpeakerId = null;
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.activeUserTurnId = null;
    this.activeUserTurnBestText = "";
    this.activeUserTurnHasFinal = false;
    this.activeUserTurnSpeaker = null;
    this.activeUserTurnFinalAgents.clear();
    this.directAddressedTurn = false;
    this.roundDispatched = false;
    this.userSpeaking = false;
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakerDiarizer.reset();
    this.cleanupAudio();
    this.callbacks.onAnalysersReady(null, null);
    this.emitSnapshot();
  }

  resetSpeakers(): void {
    this.speakerDiarizer.reset();
  }

  getEnrolledSpeakers(): readonly SpeakerIdentity[] {
    return this.speakerDiarizer.getSpeakers();
  }

  feedSpeakerAudio(samples16k: Float32Array | Int16Array): void {
    this.speakerDiarizer.pushAudio(samples16k);
  }

  interruptAll(): void {
    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.directAddressedTurn = false;
    this.roundDispatched = false;
    this.userSpeaking = false;
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakingAgentId = null;

    for (const session of this.getActiveLiveSessions()) {
      const wasActive =
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking;
      this.clearThinkingTimer(session);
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

  sendUserTextMessage(text: string, preferredAgentId?: string): boolean {
    const clean = text.trim();
    if (!clean) return false;
    const live = this.getActiveLiveSessions();
    if (live.length === 0) return false;

    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.spokenInCurrentRound.clear();
    this.directAddressedTurn = false;
    this.userSpeaking = false;
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.roundUserTranscript = clean;
    this.roundDispatched = true;

    const mentioned = findMentionedAgent(
      clean,
      live.map((s) => s.agent),
    );
    const speaker =
      (mentioned ? live.find((s) => s.agent.id === mentioned.id) : undefined) ??
      (preferredAgentId ? live.find((s) => s.agent.id === preferredAgentId) : undefined) ??
      live[0];

    this.speakerQueue =
      this.roomMode === "round-table"
        ? live.filter((s) => s.agent.id !== speaker.agent.id).map((s) => s.agent.id)
        : [];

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
      } else {
        this.clearThinkingTimer(session);
        this.stopAgentPlayback(session);
        this.cancelAgentResponse(session);
        session.suppressedTurn = true;
        if (session.outputGain) {
          session.outputGain.gain.value = 0;
        }
        if (session.state === "speaking" || session.state === "thinking") {
          session.state = "listening";
        }
      }
      this.sendTextContext(session, clean, shouldRespond);
    }

    this.syncTrackEnabled();
    this.emitSnapshot();
    return true;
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

    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.speakingAgentId = null;

    const primary = live[0];
    const shouldPrimaryRespond = this.roomMode === "round-table" || live.length === 1;
    if (shouldPrimaryRespond) {
      this.speakingAgentId = primary.agent.id;
      this.roundDispatched = true;
      this.speakerQueue = this.roomMode === "round-table" ? live.slice(1).map((s) => s.agent.id) : [];
    }

    for (const session of live) {
      const shouldRespond = shouldPrimaryRespond && session.agent.id === primary.agent.id;
      if (shouldPrimaryRespond && !shouldRespond) {
        session.suppressedTurn = true;
        if (session.outputGain) session.outputGain.gain.value = 0;
      } else {
        session.suppressedTurn = false;
        if (session.outputGain) session.outputGain.gain.value = 1;
      }
      if (shouldRespond && session.hasActiveResponse) {
        this.cancelAgentResponse(session);
      }
      if (session.agent.provider === "gemini") {
        if (session.ws?.readyState === WebSocket.OPEN) {
          session.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
          session.lastWsSendAt = Date.now();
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
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  private sendTextContext(session: AgentSession, text: string, triggerResponse: boolean): void {
    if (session.closed) return;
    if (session.agent.provider === "gemini") {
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
        session.lastWsSendAt = Date.now();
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
    if (session.agent.provider === "gemini") {
      if (session.ws?.readyState !== WebSocket.OPEN) {
        if (this.speakingAgentId === session.agent.id) {
          this.speakingAgentId = null;
        }
        return;
      }
      this.enterThinking(session);
      const prompt = optionalPrompt ?? "Please respond concisely to the conversation now.";
      session.hasActiveResponse = true;
      session.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: prompt }] }],
            turnComplete: true,
          },
        }),
      );
      session.lastWsSendAt = Date.now();
      return;
    }

    this.enterThinking(session);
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
      session.pendingAudioOnlyAdvance = false;
      session.state = "listening";
      this.spokenInCurrentRound.add(session.agent.id);
      if (this.speakingAgentId === session.agent.id) {
        this.speakingAgentId = null;
      }
      this.syncTrackEnabled();
      if (this.roomMode === "round-table" && !this.userSpeaking) {
        this.scheduleNextSpeakerAfterTurn(session.agent.id);
      }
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
      activeText.length > 0 ? Math.round(spokenRatio * activeText.length) : undefined;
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
        session.activeSources.size === 0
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

  private handleAgentBargeIn(
    session: AgentSession,
    opts?: { fromManualInterrupt?: boolean; skipSnapshot?: boolean; serverConfirmed?: boolean },
  ): void {
    if (session.closed) return;
    const audioEndMs = this.getElapsedPlaybackMs(session);
    const spokenRatio = this.getSpokenRatio(session);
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
    if (wasGenerating) {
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
      const truncated = truncateTranscriptAtSpokenPosition(draftText.trim(), spokenRatio);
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
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.directAddressedTurn = false;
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
    this.stopPlaybackProgressMonitor(session);
    for (const src of session.activeSources) {
      try {
        src.stop();
      } catch {
        // ignore already-stopped buffer sources
      }
    }
    session.activeSources.clear();
    session.nextPlayTime = 0;
    session.playbackStartAudioTime = null;
    session.webrtcPlaybackStartWallMs = null;
    session.totalQueuedAudioMs = 0;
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
    this.clearGeminiTimers(session);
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
    this.stopMutedSpeechMonitor();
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
        const downsampled16k = downsample(input, sampleRate, 16_000);
        this.speakerDiarizer.pushAudio(downsampled16k);
        let pcm16k: string | null = null;
        let pcm24k: string | null = null;
        for (const s of this.sessions.values()) {
          if (s.closed || !s.onPcmChunk || !s.pcmRate) continue;
          if (!this.shouldForwardMicToSession(s)) continue;
          if (s.pcmRate === 16_000) {
            if (pcm16k === null) pcm16k = float32ToPcm16Base64(downsampled16k);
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
      this.syncMutedSpeechMonitor();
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
      this.clearRoundDispatchTimer();
      this.roundDispatched = true;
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
        const playbackDrained =
          !this.audioCtx || session.nextPlayTime <= this.audioCtx.currentTime + 0.05;
        if (
          !session.closed &&
          playbackDrained &&
          !session.hasActiveResponse &&
          (session.pendingFinalTranscript !== null || session.pendingAudioOnlyAdvance)
        ) {
          if (session.speakingResetTimer !== null) {
            window.clearTimeout(session.speakingResetTimer);
            session.speakingResetTimer = null;
          }
          this.finishAgentSpeaking(session);
        }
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
      // Wait for response generation to finish too before releasing the floor.
      if (session.hasActiveResponse) return;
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
    const audioOnlyAdvance = session.pendingAudioOnlyAdvance;
    session.pendingFinalTranscript = null;
    session.pendingAudioOnlyAdvance = false;
    if (pending) {
      this.broadcastAgentReplyAndAdvance(session, pending);
    } else if (audioOnlyAdvance || (wasSpeaker && this.roomMode === "round-table" && this.speakerQueue.length > 0)) {
      this.spokenInCurrentRound.add(session.agent.id);
      if (this.roomMode === "round-table" && !this.userSpeaking) {
        this.scheduleNextSpeakerAfterTurn(session.agent.id);
      }
      this.emitSnapshot();
    } else {
      this.emitSnapshot();
    }
  }

  private onAgentTranscriptFinal(session: AgentSession, finalText: string): void {
    const clean = finalText.trim();
    if (!clean || session.suppressedTurn) return;

    this.userSpeaking = false;
    this.clearRoundDispatchTimer();
    this.roundDispatched = true;
    this.clearThinkingTimer(session);
    session.lastFinalizedTranscript = clean;
    this.callbacks.onAssistantTranscript(session.agent.id, clean, true);

    const hasQueuedPcm = Boolean(this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08);
    if (hasQueuedPcm || session.webrtcSpeaking || session.hasActiveResponse) {
      // Wait for BOTH response generation AND local audio playback to finish before advancing.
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

  private scheduleNextSpeakerAfterTurn(finishedAgentId: string): void {
    const peers = this.getActiveLiveSessions().filter((s) => s.agent.id !== finishedAgentId);
    if (peers.length === 0 || this.userSpeaking || this.roomMode !== "round-table" || this.directAddressedTurn) {
      return;
    }

    this.clearRoundTableTimer();

    let nextSpeakerId: string | null = null;
    while (this.speakerQueue.length > 0 && !nextSpeakerId) {
      const candidate = this.speakerQueue.shift() ?? null;
      if (
        candidate &&
        candidate !== finishedAgentId &&
        !this.spokenInCurrentRound.has(candidate) &&
        peers.some((p) => p.agent.id === candidate)
      ) {
        nextSpeakerId = candidate;
      }
    }
    if (!nextSpeakerId) {
      nextSpeakerId = this.pickNextUnspokenAgent(finishedAgentId);
    }

    if (!nextSpeakerId) {
      this.hopsExhausted = true;
      return;
    }

    const scheduledId = nextSpeakerId;
    const scheduledGen = this.sessions.get(scheduledId)?.connectGen ?? null;
    if (scheduledGen !== null) {
      this.agentHopCount += 1;
      this.roundTableTimer = window.setTimeout(() => {
        this.roundTableTimer = null;
        if (
          this.roomMode !== "round-table" ||
          this.speakingAgentId !== null ||
          this.userSpeaking ||
          this.directAddressedTurn
        ) {
          return;
        }
        if (this.getActiveLiveSessions().length < 2) return;
        const target = this.sessions.get(scheduledId);
        if (
          !target ||
          target.closed ||
          target.connectGen !== scheduledGen ||
          this.spokenInCurrentRound.has(target.agent.id) ||
          (target.state !== "listening" && target.state !== "thinking" && target.state !== "speaking")
        ) {
          return;
        }
        // Suppress all non-floor peers so only the scheduled speaker can produce audio.
        for (const other of this.getActiveLiveSessions()) {
          if (other.agent.id !== target.agent.id) {
            other.suppressedTurn = true;
            if (other.outputGain) other.outputGain.gain.value = 0;
            if (other.hasActiveResponse) {
              this.cancelAgentResponse(other);
            }
          }
        }
        this.speakingAgentId = target.agent.id;
        target.suppressedTurn = false;
        if (target.outputGain) target.outputGain.gain.value = 1;
        if (target.hasActiveResponse) {
          this.cancelAgentResponse(target);
        }
        const handoffPrompt =
          target.agent.provider === "gemini"
            ? this.roundUserTranscript
              ? `User asked: "${this.roundUserTranscript}". Please respond concisely as ${target.agent.name} based on the conversation so far.`
              : `Please respond concisely as ${target.agent.name} based on the conversation so far.`
            : undefined;
        this.sendResponseTrigger(target, handoffPrompt);
        this.syncTrackEnabled();
        this.emitSnapshot();
      }, ROUND_TABLE_COOLDOWN_MS);
    }
  }

  private broadcastAgentReplyAndAdvance(speaker: AgentSession, transcript: string): void {
    this.spokenInCurrentRound.add(speaker.agent.id);
    const peers = this.getActiveLiveSessions().filter((s) => s.agent.id !== speaker.agent.id);
    if (peers.length === 0) {
      this.emitSnapshot();
      return;
    }

    const formatted = `[${speaker.agent.name}]: ${transcript}`;

    if (this.roomMode === "direct" || this.directAddressedTurn) {
      // Share context silently with all peers; no auto-reply cross-talk
      for (const peer of peers) {
        this.sendTextContext(peer, formatted, false);
      }
      this.emitSnapshot();
      return;
    }

    // Round-table mode: share context silently first, then hand off promptly to the next
    // unspoken peer (at most one full round per user utterance so bots never loop endlessly).
    this.clearRoundTableTimer();
    for (const peer of peers) {
      this.sendTextContext(peer, formatted, false);
    }

    if (this.userSpeaking) {
      this.emitSnapshot();
      return;
    }

    this.scheduleNextSpeakerAfterTurn(speaker.agent.id);
    this.emitSnapshot();
  }

  private scheduleRoundDispatch(): void {
    if (this.roundDispatchTimer !== null || this.speakingAgentId !== null || this.roundDispatched) return;
    this.roundDispatchTimer = window.setTimeout(() => {
      this.roundDispatchTimer = null;
      this.dispatchRoundFromUserTurn(this.roundUserTranscript ?? undefined);
    }, this.userTurnDispatchDelayMs);
  }

  private dispatchRoundFromUserTurn(transcript?: string): void {
    this.clearRoundDispatchTimer();
    if (this.userSpeaking || this.speakingAgentId !== null || this.roundDispatched) return;
    const live = this.getActiveLiveSessions();
    if (live.length === 0) return;

    const clean = transcript?.trim() || this.roundUserTranscript?.trim() || "";
    const mentioned = clean && live.length > 1 ? findMentionedAgent(clean, live.map((s) => s.agent)) : null;

    if (this.roomMode === "direct" && live.length > 1 && !mentioned) {
      return;
    }

    const ordered = mentioned
      ? [
          ...live.filter((s) => s.agent.id === mentioned.id),
          ...live.filter((s) => s.agent.id !== mentioned.id),
        ]
      : [...live];

    const [first, ...rest] = ordered;
    if (!first) return;

    this.roundDispatched = true;
    this.spokenInCurrentRound.clear();
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakerQueue = this.roomMode === "round-table" ? rest.map((s) => s.agent.id) : [];

    for (const other of rest) {
      this.clearThinkingTimer(other);
      this.stopAgentPlayback(other);
      this.cancelAgentResponse(other);
      other.suppressedTurn = true;
      if (other.outputGain) other.outputGain.gain.value = 0;
      if (other.state === "speaking" || other.state === "thinking") {
        other.state = "listening";
      }
    }

    this.speakingAgentId = first.agent.id;
    first.suppressedTurn = false;
    if (first.outputGain) first.outputGain.gain.value = 1;
    if (first.hasActiveResponse) {
      this.cancelAgentResponse(first);
    }
    const prompt =
      first.agent.provider === "gemini" && clean
        ? `User asked: "${clean}". Please respond concisely as ${first.agent.name}.`
        : undefined;
    this.sendResponseTrigger(first, prompt);
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  private pickNextUnspokenAgent(afterAgentId: string | null): string | null {
    const live = this.getActiveLiveSessions();
    if (live.length < 2) return null;
    const startIdx = afterAgentId ? live.findIndex((s) => s.agent.id === afterAgentId) : -1;
    for (let offset = 1; offset <= live.length; offset++) {
      const idx = (startIdx + offset) % live.length;
      const candidate = live[idx];
      if (!this.spokenInCurrentRound.has(candidate.agent.id)) {
        return candidate.agent.id;
      }
    }
    return null;
  }

  private pickNextRoundRobinAgent(afterAgentId: string | null): string | null {
    const live = this.getActiveLiveSessions();
    if (live.length < 2) return null;
    if (!afterAgentId) return live[0].agent.id;
    const idx = live.findIndex((s) => s.agent.id === afterAgentId);
    if (idx === -1) return live[0].agent.id;
    return live[(idx + 1) % live.length].agent.id;
  }

  private handleUserTranscript(text: string, opts?: { isFinal?: boolean; agentId?: string }): void {
    const clean = text.trim();
    if (!clean) return;
    const isFinal = opts?.isFinal !== false;
    const agentId = opts?.agentId;

    if (
      isFinal &&
      this.activeUserTurnHasFinal &&
      ((agentId && this.activeUserTurnFinalAgents.has(agentId)) ||
        (!agentId && this.getActiveLiveSessions().length <= 1))
    ) {
      this.beginUserTurn();
    }

    const turnId = this.activeUserTurnId ?? this.beginUserTurn();
    const prevBest = this.activeUserTurnBestText;

    let shouldEmit = false;
    if (!prevBest) {
      shouldEmit = true;
    } else if (this.activeUserTurnHasFinal && !isFinal) {
      // Ignore late interim deltas once a final transcript exists for this spoken turn.
      shouldEmit = false;
    } else if (!this.activeUserTurnHasFinal && isFinal) {
      // Final transcript upgrades interim text (keep whichever is substantially more complete).
      shouldEmit = clean.length >= Math.floor(prevBest.length * 0.5) || clean !== prevBest;
    } else if (clean !== prevBest) {
      // Among multiple providers reporting on the same turn, keep the cleanest/longest text.
      if (clean.length > prevBest.length) {
        shouldEmit = true;
      } else if (clean.length === prevBest.length && /[.?!]$/.test(clean) && !/[.?!]$/.test(prevBest)) {
        shouldEmit = true;
      }
    }

    if (isFinal) {
      if (agentId) this.activeUserTurnFinalAgents.add(agentId);
      if (!this.activeUserTurnSpeaker) {
        this.activeUserTurnSpeaker = this.speakerDiarizer.classifyCurrentTurn();
      }
    }

    if (shouldEmit) {
      this.activeUserTurnBestText = clean;
      if (isFinal) this.activeUserTurnHasFinal = true;
      this.roundUserTranscript = clean;
      if (this.speakingAgentId === null && this.roundTableTimer === null) {
        for (const s of this.getActiveLiveSessions()) {
          if (s.suppressedTurn) {
            s.suppressedTurn = false;
            if (s.outputGain) s.outputGain.gain.value = 1;
          }
        }
      }
      this.callbacks.onUserTranscript(clean, {
        turnId,
        isFinal,
        speaker: this.activeUserTurnSpeaker ?? undefined,
      });
    } else if (isFinal && !this.activeUserTurnHasFinal) {
      this.activeUserTurnHasFinal = true;
    }

    // If a multi-agent turn is waiting in the post-speech_stopped grace window, dispatch now
    // with the transcript so an addressed agent is placed first in the queue.
    if (isFinal && this.roundDispatchTimer !== null && !this.userSpeaking && this.speakingAgentId === null) {
      this.dispatchRoundFromUserTurn(this.activeUserTurnBestText || clean);
      return;
    }

    // If the user explicitly named an agent in a multi-agent room and no round/cooldown is active,
    // route to that agent first (and queue peers in round-table mode).
    const liveAgents = this.getActiveLiveSessions().map((s) => s.agent);
    if (
      isFinal &&
      liveAgents.length > 1 &&
      this.speakingAgentId === null &&
      this.roundTableTimer === null &&
      !this.roundDispatched &&
      !this.userSpeaking
    ) {
      const mentioned = findMentionedAgent(this.activeUserTurnBestText || clean, liveAgents);
      if (mentioned) {
        this.dispatchRoundFromUserTurn(this.activeUserTurnBestText || clean);
      }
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

    if (toolName === "list_projects" || toolName === "list_t3_projects") {
      if (!this.apiClient.getVoiceT3Projects) {
        return { ok: false, detail: "T3 projects API is unavailable" };
      }
      const res = await this.apiClient.getVoiceT3Projects({ environmentId });
      return { ok: !res.error, configured: res.configured, projects: res.projects, ...(res.error ? { detail: res.error } : {}) };
    }

    if (toolName === "list_threads" || toolName === "list_t3_threads") {
      if (!this.apiClient.getVoiceT3Threads) {
        return { ok: false, detail: "T3 threads API is unavailable" };
      }
      const projectId = str("projectId") || str("project") || undefined;
      const res = await this.apiClient.getVoiceT3Threads({ projectId, environmentId, limit: 25 });
      return { ok: !res.error, configured: res.configured, threads: res.threads, ...(res.error ? { detail: res.error } : {}) };
    }

    if (toolName === "read_thread" || toolName === "read_t3_thread") {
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

    if (toolName === "create_thread" || toolName === "create_t3_thread") {
      const projectId = str("projectId") || str("project") || str("projectName");
      const title = str("title");
      const prompt = str("prompt") || undefined;
      if (!projectId) {
        return {
          ok: false,
          detail: 'Missing required "projectId" argument (pass a project ID, name, or org/repo, or call list_projects first)',
        };
      }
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

    if (toolName === "send_to_thread" || toolName === "send_to_t3_thread") {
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
            voice: normalizeVoiceForProvider("grok", remoteSession.voice),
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

  private clearGeminiTimers(session: AgentSession): void {
    if (session.geminiKeepaliveTimer !== null) {
      window.clearInterval(session.geminiKeepaliveTimer);
      session.geminiKeepaliveTimer = null;
    }
    if (session.geminiReconnectTimer !== null) {
      window.clearTimeout(session.geminiReconnectTimer);
      session.geminiReconnectTimer = null;
    }
  }

  private startGeminiKeepalive(session: AgentSession, ws: WebSocket, gen: number): void {
    if (session.geminiKeepaliveTimer !== null) {
      window.clearInterval(session.geminiKeepaliveTimer);
      session.geminiKeepaliveTimer = null;
    }
    if (this.geminiKeepaliveMs <= 0) return;
    session.geminiKeepaliveTimer = window.setInterval(() => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) {
        this.clearGeminiTimers(session);
        return;
      }
      if (!session.setupComplete || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - session.lastWsSendAt < Math.max(0, this.geminiKeepaliveMs - 1_000)) return;
      ws.send(
        JSON.stringify({
          realtimeInput: {
            mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: SILENT_PCM16_20MS_BASE64 }],
          },
        }),
      );
      session.lastWsSendAt = Date.now();
    }, this.geminiKeepaliveMs);
  }

  private scheduleGeminiReconnect(session: AgentSession, gen: number, closeDetail?: string): void {
    if (session.closed || gen !== session.connectGen) return;
    this.clearGeminiTimers(session);
    this.clearThinkingTimer(session);
    this.stopAgentPlayback(session);
    session.onPcmChunk = null;
    session.pcmRate = null;
    session.ws = null;
    session.setupComplete = false;
    session.hasActiveResponse = false;
    if (this.speakingAgentId === session.agent.id) {
      this.speakingAgentId = null;
    }

    session.geminiReconnectAttempts += 1;
    const attempt = session.geminiReconnectAttempts;
    if (attempt > MAX_GEMINI_RECONNECT_ATTEMPTS) {
      this.handleAgentDrop(session, closeDetail ?? "Gemini Live connection closed");
      return;
    }

    session.state = "connecting";
    session.error = null;
    this.syncTrackEnabled();
    this.emitSnapshot();

    const delayMs = this.geminiReconnectDelayMs * attempt;
    session.geminiReconnectTimer = window.setTimeout(() => {
      session.geminiReconnectTimer = null;
      if (session.closed || gen !== session.connectGen) return;
      void (async () => {
        try {
          const { session: remoteSession } = await this.apiClient.createVoiceSession({
            provider: session.agent.provider,
            model: session.agent.model,
            voice: normalizeVoiceForProvider(session.agent.provider, session.agent.voice),
            app: session.agent.app,
          });
          if (session.closed || gen !== session.connectGen) return;
          await this.connectGeminiWebSocket(session, remoteSession, session.lastConnectOpts, gen);
        } catch (err) {
          if (session.closed || gen !== session.connectGen) return;
          const message = err instanceof Error ? err.message : "Failed to reconnect Gemini Live";
          this.handleAgentDrop(session, message);
        }
      })();
    }, delayMs);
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

    const ws = new WebSocket(wsUrl, ["gemini-live", `gemini-api-key.${remoteSession.token}`]);
    session.ws = ws;
    session.lastWsSendAt = Date.now();

    ws.onopen = () => {
      if (session.closed || gen !== session.connectGen) return;
      ws.send(
        JSON.stringify({
          setup: {
            model: remoteSession.model,
            agentName: opts.agent.name,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: normalizeVoiceForProvider("gemini", remoteSession.voice) },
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
      session.lastWsSendAt = Date.now();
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
        session.geminiReconnectAttempts = 0;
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
            session.lastWsSendAt = Date.now();
          }
        };
        session.state = "listening";
        this.startGeminiKeepalive(session, ws, gen);
        this.emitSnapshot();
      }
      const serverContent = msg.serverContent as Record<string, unknown> | undefined;
      if (serverContent) {
        const anotherAgentHoldsFloor =
          this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id;

        if (serverContent.interrupted === true) {
          const isSpeakingOrBusy =
            !anotherAgentHoldsFloor &&
            (this.speakingAgentId === session.agent.id ||
              session.state === "speaking" ||
              session.state === "thinking" ||
              session.activeSources.size > 0);
          if (isSpeakingOrBusy) {
            this.handleAgentBargeIn(session, { serverConfirmed: true });
          } else {
            session.hasActiveResponse = false;
            this.clearThinkingTimer(session);
            session.assistantDraft = "";
            if (session.suppressedTurn && !anotherAgentHoldsFloor) {
              session.suppressedTurn = false;
              if (session.outputGain) session.outputGain.gain.value = 1;
            }
          }
        }
        const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(modelTurn?.parts)) {
          if (anotherAgentHoldsFloor) {
            session.suppressedTurn = true;
            if (session.outputGain) session.outputGain.gain.value = 0;
          } else {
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
        }
        const outputTranscript = (serverContent.outputTranscription as { text?: string } | undefined)?.text;
        if (
          typeof outputTranscript === "string" &&
          outputTranscript.trim() &&
          !session.suppressedTurn &&
          !anotherAgentHoldsFloor
        ) {
          session.assistantDraft += outputTranscript;
          this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
        }
        const inputTranscript = (serverContent.inputTranscription as { text?: string } | undefined)?.text;
        if (typeof inputTranscript === "string" && inputTranscript.trim()) {
          if (!anotherAgentHoldsFloor) {
            if (session.state === "speaking" || session.activeSources.size > 0) {
              this.handleAgentBargeIn(session, { serverConfirmed: true });
            } else {
              session.suppressedTurn = false;
              if (session.outputGain) {
                session.outputGain.gain.value = 1;
              }
            }
            const chunk = inputTranscript.trim();
            if (
              session.userTranscriptDraft &&
              chunk.toLowerCase().startsWith(session.userTranscriptDraft.toLowerCase())
            ) {
              session.userTranscriptDraft = chunk;
            } else {
              session.userTranscriptDraft = joinTranscriptChunks(session.userTranscriptDraft, chunk);
            }
            this.handleUserTranscript(session.userTranscriptDraft, { isFinal: false, agentId: session.agent.id });
          }
        }
        if (serverContent.turnComplete) {
          session.hasActiveResponse = false;
          this.clearThinkingTimer(session);
          const finalText = session.assistantDraft.trim();
          session.assistantDraft = "";
          if (finalText && !session.suppressedTurn && !anotherAgentHoldsFloor) {
            this.onAgentTranscriptFinal(session, finalText);
          } else if (session.pendingFinalTranscript && !session.suppressedTurn && !anotherAgentHoldsFloor) {
            const hasQueuedPcm = Boolean(
              this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08,
            );
            if (!hasQueuedPcm && !session.webrtcSpeaking) {
              this.finishAgentSpeaking(session);
            }
          } else if (session.state === "speaking" && !session.suppressedTurn && !anotherAgentHoldsFloor) {
            // Audio-only turn completed generation; advance queue when local playback finishes.
            session.pendingAudioOnlyAdvance = true;
            const hasQueuedPcm = Boolean(
              this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08,
            );
            if (!hasQueuedPcm && session.activeSources.size === 0) {
              this.finishAgentSpeaking(session);
            }
          } else if (session.state === "thinking" && !anotherAgentHoldsFloor) {
            session.state = "listening";
            this.spokenInCurrentRound.add(session.agent.id);
            if (this.speakingAgentId === session.agent.id) {
              this.speakingAgentId = null;
            }
            this.syncTrackEnabled();
            if (this.roomMode === "round-table" && !this.userSpeaking) {
              this.scheduleNextSpeakerAfterTurn(session.agent.id);
            }
            this.emitSnapshot();
          }
          if (session.suppressedTurn && !anotherAgentHoldsFloor) {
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
        this.scheduleGeminiReconnect(session, gen, `Gemini Live closed: ${reason} (code ${code})`);
        return;
      }
      this.scheduleGeminiReconnect(session, gen);
    };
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
            voice: normalizeVoiceForProvider("codex", remoteSession.voice),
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
      voice: normalizeVoiceForProvider("codex", remoteSession.voice),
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
    const anotherAgentHoldsFloor =
      this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id;

    if (type === "input_audio_buffer.speech_started") {
      // Ignore peer VAD speaker bleed ONLY while another peer is actively playing audio.
      if (anotherAgentHoldsFloor && this.isAnyAgentSpeaking()) {
        return;
      }
      const startingFreshUserBurst = !this.userSpeaking;
      this.userSpeaking = true;
      if (startingFreshUserBurst) {
        this.beginUserTurn();
      }
      const isAnyBusy =
        this.speakingAgentId !== null ||
        this.getActiveLiveSessions().some(
          (s) =>
            s.state === "speaking" ||
            s.state === "thinking" ||
            s.activeSources.size > 0 ||
            s.webrtcSpeaking ||
            s.hasActiveResponse,
        );
      if (isAnyBusy) {
        // Full-duplex conversational barge-in: immediately stop all speaking/thinking agents,
        // truncate model context, cancel active responses, and open the floor to the user.
        this.bargeInForUserTurn(session);
        return;
      }
      this.clearRoundTableTimer();
      this.clearRoundDispatchTimer();
      this.speakerQueue = [];
      this.spokenInCurrentRound.clear();
      this.roundUserTranscript = null;
      this.directAddressedTurn = false;
      this.roundDispatched = false;
      this.agentHopCount = 0;
      this.hopsExhausted = false;
      for (const s of this.getActiveLiveSessions()) {
        s.suppressedTurn = false;
        if (s.outputGain) s.outputGain.gain.value = 1;
        if (s.state !== "listening") {
          this.clearThinkingTimer(s);
          s.state = "listening";
        }
      }
      this.emitSnapshot();
    } else if (type === "input_audio_buffer.speech_stopped") {
      if (anotherAgentHoldsFloor && this.isAnyAgentSpeaking()) {
        return;
      }
      if (this.speakingAgentId === session.agent.id && session.state === "speaking") {
        return;
      }
      this.userSpeaking = false;
      if (this.speakingAgentId === null) {
        for (const s of this.getActiveLiveSessions()) {
          if (s.suppressedTurn) {
            s.suppressedTurn = false;
            if (s.outputGain) s.outputGain.gain.value = 1;
          }
        }
      }
      if (this.isMultiAgentRoom() && this.micMode === "open") {
        // Multi-agent Open Mic uses create_response: false, so the single coordinator sequences speakers.
        this.scheduleRoundDispatch();
      } else if (this.roomMode === "round-table" || this.getActiveLiveSessions().length <= 1) {
        this.enterThinking(session);
        this.emitSnapshot();
      }
    } else if (type === "response.created") {
      session.hasActiveResponse = true;
      session.currentAssistantItemId = null;
      session.lastFinalizedTranscript = null;
      if (this.pttPressed) {
        this.cancelAgentResponse(session);
        return;
      }
      this.userSpeaking = false;
      if (session.suppressedTurn && !anotherAgentHoldsFloor) {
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
        session.pendingFinalTranscript = null;
        if (session.outputGain && !anotherAgentHoldsFloor) session.outputGain.gain.value = 1;
        if (session.state !== "listening") {
          session.state = "listening";
          this.emitSnapshot();
        }
      } else if (type === "response.done" && session.assistantDraft.trim()) {
        const finalText = session.assistantDraft.trim();
        session.assistantDraft = "";
        this.onAgentTranscriptFinal(session, finalText);
      } else if (type === "response.done" && session.pendingFinalTranscript) {
        const hasQueuedPcm = Boolean(
          this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08,
        );
        if (!hasQueuedPcm && !session.webrtcSpeaking) {
          this.finishAgentSpeaking(session);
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
      if (anotherAgentHoldsFloor) {
        session.suppressedTurn = true;
        if (session.outputGain) session.outputGain.gain.value = 0;
        this.cancelAgentResponse(session);
        return;
      }
      if (typeof msg.item_id === "string" && msg.item_id.length > 0) {
        session.currentAssistantItemId = msg.item_id;
      }
      this.playPcm16Chunk(session, msg.delta, 24_000);
    } else if (
      (type === "response.output_audio_transcript.delta" || type === "response.audio_transcript.delta") &&
      typeof msg.delta === "string"
    ) {
      if (anotherAgentHoldsFloor) {
        session.suppressedTurn = true;
        return;
      }
      if (typeof msg.item_id === "string" && msg.item_id.length > 0) {
        session.currentAssistantItemId = msg.item_id;
      }
      if (!session.suppressedTurn) {
        session.assistantDraft += msg.delta;
        this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
      }
    } else if (type === "response.output_audio_transcript.done" || type === "response.audio_transcript.done") {
      if (anotherAgentHoldsFloor) {
        session.suppressedTurn = true;
        session.assistantDraft = "";
        return;
      }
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
    } else if (
      type === "conversation.item.input_audio_transcription.delta" &&
      typeof msg.delta === "string"
    ) {
      if (msg.delta) {
        session.userTranscriptDraft += msg.delta;
        if (session.userTranscriptDraft.trim()) {
          this.handleUserTranscript(session.userTranscriptDraft, { isFinal: false, agentId: session.agent.id });
        }
      }
    } else if (type === "conversation.item.input_audio_transcription.completed" && typeof msg.transcript === "string") {
      session.userTranscriptDraft = "";
      if (msg.transcript.trim()) {
        this.handleUserTranscript(msg.transcript.trim(), { isFinal: true, agentId: session.agent.id });
      }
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
