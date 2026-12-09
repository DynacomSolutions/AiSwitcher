import { api } from "../../lib/api";
import { assertSecureUrl } from "../../lib/secure-url";
import type {
  VoiceProviderId,
  VoiceRoomCheckpointDto,
  VoiceSessionInfo,
} from "../../types/api";
import {
  formatA2UIUserActionMessage,
  RESERVED_TOOL_ACCESS_ACTION_PREFIX,
  validateA2UISurface,
  type A2UISurface,
  type A2UIUserActionEvent,
} from "./a2ui";
import { agentSlotToUpsertBody } from "./agents-storage";
import {
  buildToolAccessApprovalSurface,
  effectivePersistedToolboxes,
  formatToolAccessNotification,
  isAgentToolboxId,
  isBridgeToolboxId,
  makeToolAccessSurfaceId,
  parseToolAccessActionId,
  resolveRequiredToolbox,
  type PendingToolAccessRequest,
  type ToolAccessDecision,
  type ToolGrantScope,
} from "./tool-access";
import {
  InterjectionGate,
  isInterjectionUrgency,
  type InterjectionGateOptions,
  type RaisedHandState,
} from "./interjection-gate";
import {
  type SpeakerIdentity,
  VoiceSpeakerDiarizer,
} from "./speaker-diarizer";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildRoomCheckpointBlock,
  CALM_SERVER_VAD,
  computeReconnectDelayMs,
  DEFAULT_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_RECONNECT_BASE_DELAY_MS,
  DEFAULT_RECONNECT_MAX_DELAY_MS,
  extractHeardPrefix,
  findMentionedAgents,
  formatCanonicalTurnLine,
  GEMINI_KEEPALIVE_INTERVAL_MS,
  hasBotDiscussionCue,
  hasDeferredFollowUpCue,
  hasGroupAddresseeCue,
  INSTRUCTION_REFRESH_INTERVAL_TURNS,
  isAlreadyHasActiveResponseError,
  isBenignCancelRaceError,
  joinTranscriptChunks,
  MAX_AGENT_HOPS,
  MAX_BOT_TO_BOT_TURNS,
  MUTED_SPEECH_DISMISS_SILENCE_MS,
  MUTED_SPEECH_POLL_MS,
  MUTED_SPEECH_RMS_THRESHOLD,
  MUTED_SPEECH_SUSTAIN_MS,
  normalizeVoiceForProvider,
  ROUND_TABLE_COOLDOWN_MS,
  routeAddressees,
  THINKING_WATCHDOG_MS,
  truncateTranscriptAtSpokenPosition,
  USER_TURN_DISPATCH_DELAY_MS,
  VOICE_ROOM_TOOLS,
  type AddresseeRouteResult,
  type AgentToolboxId,
  type CanonicalRoomTurn,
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
  INSTRUCTION_REFRESH_INTERVAL_TURNS,
  MAX_AGENT_HOPS,
  MAX_BOT_TO_BOT_TURNS,
  MUTED_SPEECH_DISMISS_SILENCE_MS,
  MUTED_SPEECH_RMS_THRESHOLD,
  MUTED_SPEECH_SUSTAIN_MS,
  ROUND_TABLE_COOLDOWN_MS,
  THINKING_WATCHDOG_MS,
  USER_TURN_DISPATCH_DELAY_MS,
};

// 20ms of 16kHz PCM16 silence (320 samples = 640 zero bytes) for idle Gemini Live keepalive.
const SILENT_PCM16_20MS_BASE64 = float32ToPcm16Base64(new Float32Array(320));
const GROK_ANSWER_LATEST_ONLY_INSTRUCTIONS =
  "Answer ONLY the latest user message above. Do NOT repeat or continue your previous reply.";
const GROK_NO_MORE_TOOLS_INSTRUCTIONS =
  "IMPORTANT: You have reached the tool-call limit for this turn. Do NOT call any more tools. Answer the user directly in speech right now using the results you already have.";
const MAX_TOOL_CALLS_PER_TURN = 4;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k])}`)
    .join(",")}}`;
}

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
  onA2UISurface?: (agentId: string, surface: A2UISurface) => void;
  onPersistAgentToolboxes?: (agentId: string, toolboxes: AgentToolboxId[]) => Promise<void>;
  onHandRaised?: (hand: RaisedHandState | null) => void;
  onToolStatus?: (agentId: string, text: string) => void;
  onToolSendToThread: (
    agentId: string,
    text: string,
    opts?: { threadId?: string; environmentId?: string },
  ) => Promise<{ ok: boolean; detail?: string }>;
  onToolCreateThread?: (
    agentId: string,
    opts: { projectId?: string; title: string; prompt?: string; environmentId?: string },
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
  getVoiceRoom?: typeof api.getVoiceRoom;
  appendVoiceRoomTurn?: typeof api.appendVoiceRoomTurn;
  clearVoiceRoom?: typeof api.clearVoiceRoom;
  voiceWebSearch?: typeof api.voiceWebSearch;
  voiceWebFetch?: typeof api.voiceWebFetch;
  invokeVoiceTool?: typeof api.invokeVoiceTool;
  updateVoiceAgent?: typeof api.updateVoiceAgent;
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

interface PlaybackLedgerEntry {
  itemId: string;
  sampleRate: number;
  receivedSamples: number;
  playedSamples: number;
  done: boolean;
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
  pendingToolCalls: number;
  toolCallCountsThisTurn: Map<string, number>;
  totalToolCallsThisTurn: number;
  toolTurnGen: number;
  forceNoToolsNextResponse: boolean;
  awaitingToolFollowUpResponse: boolean;
  pendingToolFollowUpCreate: boolean;
  pendingToolFollowUpDisableTools: boolean;
  setupComplete: boolean;
  micTrack: MediaStreamTrack | null;
  ownsMicTrack: boolean;
  currentAssistantItemId: string | null;
  playbackStartAudioTime: number | null;
  webrtcPlaybackStartWallMs: number | null;
  totalQueuedAudioMs: number;
  playbackProgressTimer: number | null;
  playbackLedger: Map<string, PlaybackLedgerEntry>;
  lastSyncedSeq: number;
  lastConnectOpts: VoiceAgentConnectOptions;
  geminiKeepaliveTimer: number | null;
  reconnectTimer: number | null;
  reconnectAttempts: number;
  lastWsSendAt: number;
  grokAutoResponseBeforeTranscript: boolean;
  interruptedBeforeUserTurn: boolean;
  awaitingRecoveryResponseCreated: boolean;
  pendingDeferredRecovery: boolean;
  sessionGrantedToolboxes: Set<AgentToolboxId>;
  oneShotToolboxes: Map<AgentToolboxId, number>;
}

export interface VoiceRoomEngineOptions {
  thinkingTimeoutMs?: number;
  geminiKeepaliveMs?: number;
  geminiReconnectDelayMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxReconnectAttempts?: number;
  reconnectRandom?: () => number;
  instructionRefreshIntervalTurns?: number;
  maxBotToBotTurns?: number;
  userTurnDispatchDelayMs?: number;
  mutedSpeechSustainMs?: number;
  mutedSpeechDismissMs?: number;
  mutedSpeechPollMs?: number;
  roomId?: string;
  interjectionGate?: InterjectionGateOptions;
  now?: () => number;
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
  private openQuestionOwnerId: string | null = null;
  private speakerQueue: string[] = [];
  private spokenInCurrentRound = new Set<string>();
  private directAddressedTurn = false;
  private queuedGroupTurn = false;
  private roundDispatched = false;
  private userSpeaking = false;
  private bargeInSeq = 0;
  private roundTableTimer: number | null = null;
  private roundDispatchTimer: number | null = null;
  private agentHopCount = 0;
  private hopsExhausted = false;
  private botToBotDiscussionActive = false;
  private consecutiveBotTurns = 0;
  private maxBotToBotTurns: number;
  private pendingFollowUpSpeakerId: string | null = null;
  private roundDispatchedWithoutTranscript = false;

  private roomId: string;
  private roomTurnSeq = 0;
  private canonicalLog: CanonicalRoomTurn[] = [];
  private lastInstructionRefreshTurnCount = 0;
  private readonly interjectionGate: InterjectionGate;
  private readonly nowFn: () => number;
  private activeSpeakerStartedAtMs: number | null = null;
  private activeSpeakerTurnId: string | null = null;
  private userContinuousSpeechStartMs: number | null = null;
  private userAgendaDriftCount = 0;

  private userTurnSeq = 0;
  private activeUserTurnId: string | null = null;
  private activeUserTurnBestText = "";
  private activeUserTurnHasFinal = false;
  private activeUserTurnCommittedSeq: number | null = null;
  private activeUserTurnSpeaker: SpeakerIdentity | null = null;
  private activeUserTurnFinalAgents = new Set<string>();
  private roundUserTranscript: string | null = null;
  private thinkingTimeoutMs: number;
  private geminiKeepaliveMs: number;
  private reconnectBaseDelayMs: number;
  private reconnectMaxDelayMs: number;
  private maxReconnectAttempts: number;
  private reconnectRandom?: () => number;
  private instructionRefreshIntervalTurns: number;
  private userTurnDispatchDelayMs: number;
  private mutedSpeechSustainMs: number;
  private mutedSpeechDismissMs: number;
  private mutedSpeechPollMs: number;
  private mutedSpeechMonitorId: number | null = null;
  private mutedSpeechAboveSince = 0;
  private mutedSpeechLastVoiceAt = 0;
  private mutedSpeechAlertActive = false;
  private pendingToolAccessRequests = new Map<string, PendingToolAccessRequest>();
  private toolAccessReqSeq = 0;

  constructor(
    callbacks: VoiceRoomCallbacks,
    apiClient: VoiceRoomApiClient = api,
    options?: VoiceRoomEngineOptions,
  ) {
    this.callbacks = callbacks;
    this.apiClient = apiClient;
    this.thinkingTimeoutMs = options?.thinkingTimeoutMs ?? THINKING_WATCHDOG_MS;
    this.geminiKeepaliveMs = options?.geminiKeepaliveMs ?? GEMINI_KEEPALIVE_INTERVAL_MS;
    this.reconnectBaseDelayMs =
      options?.reconnectBaseDelayMs ?? options?.geminiReconnectDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs = options?.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    this.maxReconnectAttempts = options?.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    this.reconnectRandom = options?.reconnectRandom;
    this.instructionRefreshIntervalTurns =
      options?.instructionRefreshIntervalTurns ?? INSTRUCTION_REFRESH_INTERVAL_TURNS;
    this.maxBotToBotTurns = options?.maxBotToBotTurns ?? MAX_BOT_TO_BOT_TURNS;
    this.userTurnDispatchDelayMs = options?.userTurnDispatchDelayMs ?? USER_TURN_DISPATCH_DELAY_MS;
    this.mutedSpeechSustainMs = options?.mutedSpeechSustainMs ?? MUTED_SPEECH_SUSTAIN_MS;
    this.mutedSpeechDismissMs = options?.mutedSpeechDismissMs ?? MUTED_SPEECH_DISMISS_SILENCE_MS;
    this.mutedSpeechPollMs = options?.mutedSpeechPollMs ?? MUTED_SPEECH_POLL_MS;
    this.roomId = options?.roomId?.trim() || "default";
    this.interjectionGate = new InterjectionGate(options?.interjectionGate);
    this.nowFn = options?.now ?? (() => Date.now());
  }

  getRoomId(): string {
    return this.roomId;
  }

  getInterjectionGate(): InterjectionGate {
    return this.interjectionGate;
  }

  setInterjectionsEnabled(enabled: boolean): void {
    this.interjectionGate.setEnabled(enabled);
    if (!enabled) {
      this.callbacks.onHandRaised?.(null);
    }
    this.emitSnapshot();
  }

  isInterjectionsEnabled(): boolean {
    return this.interjectionGate.isEnabled();
  }

  getRaisedHand(): RaisedHandState | null {
    return this.interjectionGate.getRaisedHand();
  }

  acceptRaisedHand(): boolean {
    const hand = this.interjectionGate.acceptHandRaise();
    this.callbacks.onHandRaised?.(null);
    if (!hand) {
      this.emitSnapshot();
      return false;
    }
    const target = this.sessions.get(hand.agentId);
    if (!target || target.closed || target.state === "idle" || target.state === "error") {
      this.emitSnapshot();
      return false;
    }
    for (const other of this.getActiveLiveSessions()) {
      if (other.agent.id !== target.agent.id) {
        other.suppressedTurn = true;
        if (other.outputGain) other.outputGain.gain.value = 0;
        if (other.hasActiveResponse) {
          this.cancelAgentResponse(other);
        }
      }
    }
    this.pendingFollowUpSpeakerId = null;
    this.grantFloor(target.agent.id, { forceReset: true });
    target.suppressedTurn = false;
    if (target.outputGain) target.outputGain.gain.value = 1;
    const prompt = `The user paused and acknowledged your raised hand (${hand.reason}). Gently ask once in one brief sentence whether they want to park the side topic and return to the main agenda.`;
    this.sendResponseTrigger(target, prompt);
    this.syncTrackEnabled();
    this.emitSnapshot();
    return true;
  }

  dismissRaisedHand(declined = true): void {
    this.interjectionGate.dismissHandRaise(declined);
    this.callbacks.onHandRaised?.(null);
    this.emitSnapshot();
  }

  hydrateFromCheckpoint(checkpoint: VoiceRoomCheckpointDto): void {
    if (!checkpoint) return;
    let maxTurnSeq = 0;
    for (const turn of checkpoint.turns ?? []) {
      if (turn.turnSeq > maxTurnSeq) {
        maxTurnSeq = turn.turnSeq;
      }
    }
    const effectiveSeq = Math.max(checkpoint.seq ?? 0, maxTurnSeq);
    if (effectiveSeq > this.roomTurnSeq) {
      this.roomTurnSeq = effectiveSeq;
    }
    const existingSeqs = new Set(this.canonicalLog.map((t) => t.seq));
    for (const turn of checkpoint.turns ?? []) {
      if (existingSeqs.has(turn.turnSeq)) continue;
      const validatedSurface = turn.uiSurface ? validateA2UISurface(turn.uiSurface) : null;
      const entry: CanonicalRoomTurn = {
        seq: turn.turnSeq,
        turnId: turn.turnId || `turn-${turn.turnSeq}`,
        speakerType: turn.speakerType === "user" ? "user" : "agent",
        speakerId: turn.speakerId,
        speakerName: turn.speakerName,
        status: turn.interrupted ? "interrupted" : "completed",
        text: turn.text,
        ...(turn.interruptedBy ? { interruptedBy: turn.interruptedBy } : {}),
        ...(turn.playedAudioMs !== undefined ? { playedAudioMs: turn.playedAudioMs } : {}),
        ...(validatedSurface?.ok ? { uiSurface: validatedSurface.surface } : {}),
        createdAt: turn.createdAt,
      };
      this.canonicalLog.push(entry);
      existingSeqs.add(turn.turnSeq);
    }
    this.canonicalLog.sort((a, b) => a.seq - b.seq);
    this.lastInstructionRefreshTurnCount = this.canonicalLog.length;
  }

  async syncCheckpointFromServer(): Promise<VoiceRoomCheckpointDto | null> {
    if (!this.apiClient.getVoiceRoom) return null;
    try {
      const res = await this.apiClient.getVoiceRoom(this.roomId, {
        afterSeq: this.roomTurnSeq > 0 ? this.roomTurnSeq : undefined,
        limit: 100,
      });
      if (res?.room) {
        this.hydrateFromCheckpoint(res.room);
        return res.room;
      }
    } catch {
      // Non-fatal: live media continues even if checkpoint read fails temporarily.
    }
    return null;
  }

  async clearRoomHistory(): Promise<void> {
    this.roomTurnSeq = 0;
    this.canonicalLog = [];
    this.lastInstructionRefreshTurnCount = 0;
    this.interjectionGate.reset();
    this.callbacks.onHandRaised?.(null);
    if (this.apiClient.clearVoiceRoom) {
      await this.apiClient.clearVoiceRoom(this.roomId).catch(() => undefined);
    }
    this.emitSnapshot();
  }

  sendUserActionToAgent(
    agentId: string | undefined,
    action: { surfaceId: string; actionId: string; label: string },
  ): boolean {
    if (action.actionId.toLowerCase().startsWith(RESERVED_TOOL_ACCESS_ACTION_PREFIX)) {
      const parsedToolAccess = parseToolAccessActionId(action.actionId);
      if (!parsedToolAccess) {
        return false;
      }
      const pending = this.pendingToolAccessRequests.get(parsedToolAccess.requestId);
      if (
        !pending ||
        pending.status !== "pending" ||
        action.surfaceId !== pending.surfaceId ||
        (agentId !== undefined && agentId !== pending.agentId)
      ) {
        return false;
      }
      void this.resolveToolAccessRequest(parsedToolAccess.requestId, parsedToolAccess.decision);
      return true;
    }

    const live = this.getActiveLiveSessions().filter((s) => this.isSessionLiveAndOpen(s));
    if (live.length === 0) return false;
    const requested = agentId ? this.sessions.get(agentId) : undefined;
    const target =
      (this.isSessionLiveAndOpen(requested) ? requested : undefined) ??
      (agentId ? undefined : live[0]);
    if (!target) return false;

    const event: A2UIUserActionEvent = {
      type: "a2ui.user_action",
      surfaceId: action.surfaceId,
      actionId: action.actionId,
      label: action.label,
      agentId: target.agent.id,
      timestamp: new Date(this.nowFn()).toISOString(),
    };
    const formatted = formatA2UIUserActionMessage(event);

    const turn = this.appendCanonicalTurn({
      turnId: `action-${this.roomTurnSeq + 1}`,
      speakerType: "user",
      speakerId: "user",
      speakerName: "You",
      status: "completed",
      text: formatted,
    });

    try {
      for (const peer of live) {
        if (peer.agent.id !== target.agent.id) {
          this.sendTextContext(peer, formatted, false);
          peer.lastSyncedSeq = turn.seq;
          peer.suppressedTurn = true;
          if (peer.outputGain) peer.outputGain.gain.value = 0;
          if (peer.hasActiveResponse) this.cancelAgentResponse(peer);
        }
      }

      this.pendingFollowUpSpeakerId = null;
      this.grantFloor(target.agent.id, { forceReset: true });
      target.suppressedTurn = false;
      if (target.outputGain) target.outputGain.gain.value = 1;
      if (target.hasActiveResponse) this.cancelAgentResponse(target);
      this.enterThinking(target);
      this.sendTextContext(target, formatted, true);
      target.lastSyncedSeq = turn.seq;
      this.syncTrackEnabled();
      this.emitSnapshot();
      return true;
    } catch {
      this.releaseFloor(target.agent.id);
      this.clearThinkingTimer(target);
      if (!target.closed && (target.state === "thinking" || target.state === "speaking")) {
        target.state = "listening";
      }
      for (const peer of live) {
        if (peer.agent.id !== target.agent.id) {
          peer.suppressedTurn = false;
          if (peer.outputGain) peer.outputGain.gain.value = 1;
        }
      }
      this.syncTrackEnabled();
      this.emitSnapshot();
      return false;
    }
  }

  getPendingToolAccessRequests(): PendingToolAccessRequest[] {
    return Array.from(this.pendingToolAccessRequests.values()).map((r) => ({ ...r }));
  }

  private expirePendingToolAccessRequests(agentId?: string): void {
    for (const [requestId, req] of Array.from(this.pendingToolAccessRequests.entries())) {
      if (agentId !== undefined && req.agentId !== agentId) continue;
      this.pendingToolAccessRequests.delete(requestId);
      if (req.status === "pending" || req.status === "resolving") {
        req.status = "expired";
        req.errorMessage = undefined;
        this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      }
    }
  }

  private checkToolboxGrant(session: AgentSession, toolbox: AgentToolboxId): ToolGrantScope | null {
    if (effectivePersistedToolboxes(session.agent).includes(toolbox)) {
      return "persisted";
    }
    if (session.sessionGrantedToolboxes.has(toolbox)) {
      return "session";
    }
    if ((session.oneShotToolboxes.get(toolbox) ?? 0) > 0) {
      return "once";
    }
    return null;
  }

  private consumeToolboxGrant(session: AgentSession, toolbox: AgentToolboxId): ToolGrantScope | null {
    const scope = this.checkToolboxGrant(session, toolbox);
    if (scope === "once") {
      const remaining = (session.oneShotToolboxes.get(toolbox) ?? 1) - 1;
      if (remaining > 0) {
        session.oneShotToolboxes.set(toolbox, remaining);
      } else {
        session.oneShotToolboxes.delete(toolbox);
      }
    }
    return scope;
  }

  private injectToolAccessNotification(target: AgentSession | undefined, message: string): void {
    const live = this.getActiveLiveSessions().filter((s) => this.isSessionLiveAndOpen(s));
    if (!target || !this.isSessionLiveAndOpen(target)) return;

    const turn = this.appendCanonicalTurn({
      turnId: `tool-access-${this.roomTurnSeq + 1}`,
      speakerType: "user",
      speakerId: "user",
      speakerName: "You",
      status: "completed",
      text: message,
    });

    this.resetToolState(target, false);

    try {
      for (const peer of live) {
        if (peer.agent.id !== target.agent.id) {
          this.sendTextContext(peer, message, false);
          peer.lastSyncedSeq = turn.seq;
          peer.suppressedTurn = true;
          if (peer.outputGain) peer.outputGain.gain.value = 0;
          if (peer.hasActiveResponse) this.cancelAgentResponse(peer);
        }
      }

      this.pendingFollowUpSpeakerId = null;
      this.grantFloor(target.agent.id, { forceReset: true });
      target.suppressedTurn = false;
      if (target.outputGain) target.outputGain.gain.value = 1;
      if (target.hasActiveResponse) this.cancelAgentResponse(target);
      this.enterThinking(target);
      this.sendTextContext(target, message, true);
      target.lastSyncedSeq = turn.seq;
      this.syncTrackEnabled();
      this.emitSnapshot();
    } catch {
      this.releaseFloor(target.agent.id);
      this.clearThinkingTimer(target);
      if (!target.closed && (target.state === "thinking" || target.state === "speaking")) {
        target.state = "listening";
      }
      for (const peer of live) {
        if (peer.agent.id !== target.agent.id) {
          peer.suppressedTurn = false;
          if (peer.outputGain) peer.outputGain.gain.value = 1;
        }
      }
      this.syncTrackEnabled();
      this.emitSnapshot();
    }
  }

  async resolveToolAccessRequest(
    requestId: string,
    decision: ToolAccessDecision,
  ): Promise<{ ok: boolean; error?: string }> {
    const req = this.pendingToolAccessRequests.get(requestId);
    if (!req || req.status !== "pending") {
      return { ok: false, error: "Tool access request is unknown or already resolved." };
    }

    const session = this.sessions.get(req.agentId);
    if (!session || session.closed) {
      this.pendingToolAccessRequests.delete(requestId);
      req.status = "expired";
      req.errorMessage = undefined;
      this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      return { ok: false, error: "Agent session is no longer active." };
    }
    req.errorMessage = undefined;

    if (decision === "deny") {
      req.status = "denied";
      this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      this.injectToolAccessNotification(session, formatToolAccessNotification(req, "deny"));
      return { ok: true };
    }

    if (decision === "allow_once") {
      req.status = "approved_once";
      session.oneShotToolboxes.set(req.toolbox, (session.oneShotToolboxes.get(req.toolbox) ?? 0) + 1);
      this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      this.injectToolAccessNotification(session, formatToolAccessNotification(req, "allow_once"));
      return { ok: true };
    }

    if (decision === "allow_session") {
      req.status = "approved_session";
      session.sessionGrantedToolboxes.add(req.toolbox);
      this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      this.injectToolAccessNotification(session, formatToolAccessNotification(req, "allow_session"));
      return { ok: true };
    }

    // decision === "always_allow": persist first, then update session agent toolboxes on success.
    req.status = "resolving";
    this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));

    const prevAgent = session.agent;
    const currentToolboxes = effectivePersistedToolboxes(prevAgent);
    const nextToolboxes: AgentToolboxId[] = currentToolboxes.includes(req.toolbox)
      ? currentToolboxes
      : [...currentToolboxes, req.toolbox];

    try {
      if (this.callbacks.onPersistAgentToolboxes) {
        await this.callbacks.onPersistAgentToolboxes(req.agentId, nextToolboxes);
      } else if (this.apiClient.updateVoiceAgent) {
        await this.apiClient.updateVoiceAgent(
          req.agentId,
          agentSlotToUpsertBody({ ...prevAgent, toolboxes: nextToolboxes }),
        );
      } else {
        throw new Error("Agent persistence API is unavailable.");
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : "Failed to save permanent toolbox permission.";
      if (!session.closed && this.pendingToolAccessRequests.get(requestId) === req) {
        req.status = "pending";
        req.errorMessage = message;
        this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
      }
      return { ok: false, error: message };
    }

    if (session.closed || this.pendingToolAccessRequests.get(requestId) !== req) {
      return { ok: false, error: "Agent session is no longer active." };
    }

    const updatedAgent: VoiceAgentSlot = { ...session.agent, toolboxes: nextToolboxes };
    session.agent = updatedAgent;
    if (session.lastConnectOpts) {
      session.lastConnectOpts = {
        ...session.lastConnectOpts,
        agent: updatedAgent,
      };
    }
    req.status = "approved_always";
    req.errorMessage = undefined;
    this.callbacks.onA2UISurface?.(req.agentId, buildToolAccessApprovalSurface(req));
    this.injectToolAccessNotification(session, formatToolAccessNotification(req, "always_allow"));
    return { ok: true };
  }

  getCanonicalTranscript(): readonly CanonicalRoomTurn[] {
    return this.canonicalLog;
  }

  getAuthoritativeEarId(): string | null {
    return this.getAuthoritativeEarSession()?.agent.id ?? null;
  }

  updateAgentSlot(updated: VoiceAgentSlot, refreshedInstructions?: string): void {
    const session = this.sessions.get(updated.id);
    if (!session || session.closed) return;
    // Provider cannot be hot-swapped on a live transport without reconnecting; preserve the active provider.
    const nextAgent: VoiceAgentSlot =
      updated.provider === session.agent.provider
        ? updated
        : { ...updated, provider: session.agent.provider };
    session.agent = nextAgent;
    if (refreshedInstructions !== undefined) {
      session.lastConnectOpts = {
        ...session.lastConnectOpts,
        agent: nextAgent,
        instructions: refreshedInstructions,
      };
    } else {
      session.lastConnectOpts = {
        ...session.lastConnectOpts,
        agent: nextAgent,
      };
    }
    this.pushSessionInstructionRefresh(session);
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
      maxAgentHops: this.botToBotDiscussionActive ? this.maxBotToBotTurns : MAX_AGENT_HOPS,
      hopsExhausted: this.hopsExhausted,
      raisedHand: this.interjectionGate.getRaisedHand(),
      interjectionsEnabled: this.interjectionGate.isEnabled(),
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

  private isSessionTransportOpen(session: AgentSession): boolean {
    if (session.agent.provider === "gemini") {
      return session.ws?.readyState === WebSocket.OPEN;
    }
    return session.dc?.readyState === "open" || session.ws?.readyState === WebSocket.OPEN;
  }

  private isSessionLiveAndOpen(session: AgentSession | undefined): session is AgentSession {
    if (!session || session.closed) return false;
    if (session.state !== "listening" && session.state !== "thinking" && session.state !== "speaking") {
      return false;
    }
    return this.isSessionTransportOpen(session);
  }

  private grantFloor(agentId: string, opts?: { forceReset?: boolean; nowMs?: number }): void {
    const nowMs = opts?.nowMs ?? this.nowFn();
    const isNewGrant =
      opts?.forceReset === true ||
      this.speakingAgentId !== agentId ||
      this.activeSpeakerStartedAtMs === null;
    this.speakingAgentId = agentId;
    if (isNewGrant) {
      this.activeSpeakerStartedAtMs = nowMs;
      this.activeSpeakerTurnId = `turn-${this.roomTurnSeq + 1}`;
    }
    this.userContinuousSpeechStartMs = null;
  }

  private releaseFloor(expectedAgentId?: string): boolean {
    if (expectedAgentId !== undefined && this.speakingAgentId !== expectedAgentId) {
      return false;
    }
    const hadFloor = this.speakingAgentId !== null;
    this.speakingAgentId = null;
    this.activeSpeakerStartedAtMs = null;
    this.activeSpeakerTurnId = null;
    return hadFloor;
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
      this.pendingFollowUpSpeakerId = null;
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
      this.userContinuousSpeechStartMs = null;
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
      this.userContinuousSpeechStartMs = null;
      this.agentHopCount = 0;
      this.consecutiveBotTurns = 0;
      this.botToBotDiscussionActive = false;
      this.pendingFollowUpSpeakerId = null;
      this.hopsExhausted = false;
      this.spokenInCurrentRound.clear();
      this.roundUserTranscript = null;
      this.directAddressedTurn = false;
      this.roundDispatched = false;
      this.roundDispatchedWithoutTranscript = false;
      this.speakerQueue = [];
      this.commitTurnForRoom();
    } else {
      this.userSpeaking = false;
      this.userContinuousSpeechStartMs = null;
    }
    this.syncTrackEnabled();
  }

  private beginUserTurn(): string {
    this.userTurnSeq += 1;
    const turnId = `user-turn-${this.userTurnSeq}`;
    this.activeUserTurnId = turnId;
    this.activeUserTurnBestText = "";
    this.activeUserTurnHasFinal = false;
    this.activeUserTurnCommittedSeq = null;
    this.activeUserTurnSpeaker = null;
    this.activeUserTurnFinalAgents.clear();
    this.roundDispatchedWithoutTranscript = false;
    for (const s of this.sessions.values()) {
      s.userTranscriptDraft = "";
      s.grokAutoResponseBeforeTranscript = false;
      s.awaitingRecoveryResponseCreated = false;
      s.pendingDeferredRecovery = false;
      this.resetToolState(s, false);
    }
    return turnId;
  }

  private resetToolState(session: AgentSession, invalidateInFlight: boolean): void {
    session.toolCallCountsThisTurn.clear();
    session.totalToolCallsThisTurn = 0;
    session.forceNoToolsNextResponse = false;
    session.awaitingToolFollowUpResponse = false;
    session.pendingToolFollowUpCreate = false;
    session.pendingToolFollowUpDisableTools = false;
    if (invalidateInFlight) {
      session.toolTurnGen += 1;
      session.pendingToolCalls = 0;
    }
  }

  private checkToolCallBudget(
    session: AgentSession,
    toolName: string,
    args: Record<string, unknown>,
  ): { blocked: true; result: Record<string, unknown> } | { blocked: false } {
    const key = `${toolName}:${stableStringify(args)}`;
    const previousCount = session.toolCallCountsThisTurn.get(key) ?? 0;
    if (previousCount >= 1) {
      session.forceNoToolsNextResponse = true;
      return {
        blocked: true,
        result: {
          ok: false,
          duplicate: true,
          message:
            "You already called this exact tool with these arguments in this turn. Use the result you already received and answer the user directly.",
        },
      };
    }
    if (session.totalToolCallsThisTurn >= MAX_TOOL_CALLS_PER_TURN) {
      session.forceNoToolsNextResponse = true;
      return {
        blocked: true,
        result: {
          ok: false,
          capReached: true,
          message:
            "You reached the tool call limit for this turn. Do not call any more tools; answer the user directly now using the results you already have.",
        },
      };
    }
    session.toolCallCountsThisTurn.set(key, previousCount + 1);
    session.totalToolCallsThisTurn += 1;
    return { blocked: false };
  }

  private clearRoundDispatchTimer(): void {
    if (this.roundDispatchTimer !== null) {
      window.clearTimeout(this.roundDispatchTimer);
      this.roundDispatchTimer = null;
    }
  }

  private bargeInForUserTurn(triggeringSession?: AgentSession): void {
    this.bargeInSeq += 1;
    this.clearRoundTableTimer();
    this.clearRoundDispatchTimer();
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.directAddressedTurn = false;
    this.queuedGroupTurn = false;
    this.roundDispatched = false;
    this.roundDispatchedWithoutTranscript = false;
    this.agentHopCount = 0;
    this.consecutiveBotTurns = 0;
    this.botToBotDiscussionActive = false;
    this.pendingFollowUpSpeakerId = null;
    this.hopsExhausted = false;
    this.releaseFloor();
    if (this.userContinuousSpeechStartMs === null) {
      this.userContinuousSpeechStartMs = this.nowFn();
    }

    for (const session of this.getActiveLiveSessions()) {
      const wasActive =
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking ||
        session.hasActiveResponse ||
        session.pendingToolCalls > 0 ||
        session.pendingToolFollowUpCreate;
      this.resetToolState(session, true);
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

  /**
   * Selects the single authoritative ear session for speech/STT capture in
   * multi-agent rooms ("One Ear, N Gated Mouths"). Prefers Codex (reliable
   * `create_response: false` + native transcription), then Grok, then Gemini.
   */
  private getAuthoritativeEarSession(): AgentSession | null {
    const live = this.getActiveLiveSessions();
    const candidates = live.length > 0 ? live : this.getJoinedSessions().filter((s) => s.state !== "reconnecting");
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    return (
      candidates.find((s) => s.agent.provider === "codex") ??
      candidates.find((s) => s.agent.provider === "grok") ??
      candidates.find((s) => s.agent.provider === "gemini") ??
      candidates[0]
    );
  }

  private effectiveTurnDetectionForSession(session: AgentSession): ServerVadConfig | null {
    if (this.micMode !== "open") return null;
    if (!this.isMultiAgentRoom()) {
      return { ...CALM_SERVER_VAD };
    }
    const ear = this.getAuthoritativeEarSession();
    if (ear && ear.agent.id === session.agent.id) {
      return { ...CALM_SERVER_VAD, create_response: false };
    }
    // Idle/non-ear seats in multi-agent rooms disable server VAD completely to eliminate Grok VAD races.
    return null;
  }

  private syncTurnDetectionForAllSessions(): void {
    for (const session of this.getActiveLiveSessions()) {
      this.sendTurnDetectionUpdate(session);
    }
  }

  private sendTurnDetectionUpdate(session: AgentSession): void {
    if (session.closed) return;
    const turnDetection = this.effectiveTurnDetectionForSession(session);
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
    if (session.state === "reconnecting" || session.state === "connecting") return false;
    if (!this.isMultiAgentRoom()) {
      return true;
    }
    // Multi-agent room ("One Ear, N Gated Mouths"): keep mic forwarding strictly on the authoritative ear.
    const ear = this.getAuthoritativeEarSession();
    return Boolean(ear && ear.agent.id === session.agent.id);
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
      pendingToolCalls: 0,
      toolCallCountsThisTurn: new Map(),
      totalToolCallsThisTurn: 0,
      toolTurnGen: 0,
      forceNoToolsNextResponse: false,
      awaitingToolFollowUpResponse: false,
      pendingToolFollowUpCreate: false,
      pendingToolFollowUpDisableTools: false,
      setupComplete: false,
      micTrack: null,
      ownsMicTrack: false,
      currentAssistantItemId: null,
      playbackStartAudioTime: null,
      webrtcPlaybackStartWallMs: null,
      totalQueuedAudioMs: 0,
      playbackProgressTimer: null,
      playbackLedger: new Map(),
      lastSyncedSeq: this.roomTurnSeq,
      lastConnectOpts: opts,
      geminiKeepaliveTimer: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      lastWsSendAt: Date.now(),
      grokAutoResponseBeforeTranscript: false,
      interruptedBeforeUserTurn: false,
      awaitingRecoveryResponseCreated: false,
      pendingDeferredRecovery: false,
      sessionGrantedToolboxes: new Set(),
      oneShotToolboxes: new Map(),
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

      const initialConnectOpts: VoiceAgentConnectOptions =
        this.canonicalLog.length > 0
          ? { ...opts, instructions: this.buildSessionInstructionsWithCheckpoint(session, true) }
          : opts;
      if (remoteSession.transport === "webrtc") {
        await this.connectCodexWebRtc(session, remoteSession, initialConnectOpts, gen);
      } else if (remoteSession.provider === "gemini") {
        await this.connectGeminiWebSocket(session, remoteSession, initialConnectOpts, gen);
      } else {
        await this.connectGrokWebSocket(session, remoteSession, initialConnectOpts, gen);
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
    this.expirePendingToolAccessRequests();
    this.releaseFloor();
    this.lastSpeakerId = null;
    this.openQuestionOwnerId = null;
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.activeUserTurnId = null;
    this.activeUserTurnBestText = "";
    this.activeUserTurnHasFinal = false;
    this.activeUserTurnCommittedSeq = null;
    this.activeUserTurnSpeaker = null;
    this.activeUserTurnFinalAgents.clear();
    this.directAddressedTurn = false;
    this.queuedGroupTurn = false;
    this.roundDispatched = false;
    this.roundDispatchedWithoutTranscript = false;
    this.userSpeaking = false;
    this.agentHopCount = 0;
    this.consecutiveBotTurns = 0;
    this.botToBotDiscussionActive = false;
    this.pendingFollowUpSpeakerId = null;
    this.hopsExhausted = false;
    this.roomTurnSeq = 0;
    this.canonicalLog = [];
    this.lastInstructionRefreshTurnCount = 0;
    this.activeSpeakerStartedAtMs = null;
    this.activeSpeakerTurnId = null;
    this.userContinuousSpeechStartMs = null;
    this.userAgendaDriftCount = 0;
    this.interjectionGate.reset();
    this.callbacks.onHandRaised?.(null);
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
    this.roundDispatchedWithoutTranscript = false;
    this.userSpeaking = false;
    this.userContinuousSpeechStartMs = null;
    this.agentHopCount = 0;
    this.consecutiveBotTurns = 0;
    this.botToBotDiscussionActive = false;
    this.pendingFollowUpSpeakerId = null;
    this.hopsExhausted = false;
    this.releaseFloor();

    for (const session of this.getActiveLiveSessions()) {
      const wasActive =
        session.state === "speaking" ||
        session.state === "thinking" ||
        session.activeSources.size > 0 ||
        session.webrtcSpeaking ||
        session.pendingToolCalls > 0 ||
        session.pendingToolFollowUpCreate;
      this.resetToolState(session, true);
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
    if (
      !target ||
      target.closed ||
      target.state === "idle" ||
      target.state === "error" ||
      target.state === "connecting" ||
      target.state === "reconnecting"
    ) {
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

    const hasForcedPrompt = Boolean(prompt && prompt.trim().length > 0);
    this.speakerQueue = this.speakerQueue.filter((id) => id !== agentId);
    this.pendingFollowUpSpeakerId = null;
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.grantFloor(agentId, { forceReset: !targetAlreadyActive || hasForcedPrompt });
    target.suppressedTurn = false;
    if (target.outputGain) {
      target.outputGain.gain.value = 1;
    }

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
    this.pendingFollowUpSpeakerId = null;
    this.agentHopCount = 0;
    this.hopsExhausted = false;

    const nextId = this.pickNextRoundRobinAgent(this.lastSpeakerId ?? this.speakingAgentId);
    if (nextId) {
      const target = this.sessions.get(nextId);
      if (target) {
        this.grantFloor(nextId, { forceReset: true });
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
    this.userSpeaking = false;
    this.agentHopCount = 0;
    this.consecutiveBotTurns = 0;
    this.pendingFollowUpSpeakerId = null;
    this.hopsExhausted = false;
    this.roundUserTranscript = clean;
    this.roundDispatched = true;
    this.roundDispatchedWithoutTranscript = false;

    const route = routeAddressees({
      transcript: clean,
      joinedAgents: live.map((s) => s.agent),
      lastSpeakerId: this.lastSpeakerId,
      openQuestionOwnerId: this.openQuestionOwnerId,
    });
    const sessionById = new Map(live.map((s) => [s.agent.id, s]));
    let ordered = route.targetIds
      .map((id) => sessionById.get(id))
      .filter((s): s is AgentSession => Boolean(s));

    if (route.kind === "default" && preferredAgentId) {
      const preferred = sessionById.get(preferredAgentId);
      if (preferred) {
        ordered = [preferred, ...ordered.filter((s) => s.agent.id !== preferred.agent.id)];
      }
    }

    const [speaker, ...rest] = ordered;
    if (!speaker) {
      this.directAddressedTurn = route.directOnly;
      this.queuedGroupTurn = false;
      this.botToBotDiscussionActive = false;
      this.speakerQueue = [];
      this.releaseFloor();
      for (const session of live) {
        this.resetToolState(session, true);
        this.clearThinkingTimer(session);
        this.stopAgentPlayback(session);
        this.cancelAgentResponse(session);
        session.assistantDraft = "";
        session.pendingFinalTranscript = null;
        session.interruptedBeforeUserTurn = false;
        session.suppressedTurn = true;
        if (session.outputGain) {
          session.outputGain.gain.value = 0;
        }
        if (session.state === "speaking" || session.state === "thinking") {
          session.state = "listening";
        }
      }
      this.syncTrackEnabled();
      this.emitSnapshot();
      return true;
    }

    this.directAddressedTurn = route.directOnly;
    this.queuedGroupTurn = route.kind === "group" && rest.length > 0;
    this.botToBotDiscussionActive = Boolean(route.discussionMode);
    this.speakerQueue = route.directOnly
      ? rest.map((s) => s.agent.id)
      : this.roomMode === "round-table" || route.kind === "group"
        ? rest.map((s) => s.agent.id)
        : [];

    const turn = this.appendCanonicalTurn({
      turnId: `user-text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      speakerType: "user",
      speakerId: "user",
      speakerName: "You",
      status: "completed",
      text: clean,
    });
    const formattedUserTurn = formatCanonicalTurnLine(turn);

    for (const session of live) {
      this.resetToolState(session, true);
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
        this.grantFloor(session.agent.id, { forceReset: true });
        this.enterThinking(session);
      } else {
        this.clearThinkingTimer(session);
        this.stopAgentPlayback(session);
        this.cancelAgentResponse(session);
        session.interruptedBeforeUserTurn = false;
        session.suppressedTurn = true;
        if (session.outputGain) {
          session.outputGain.gain.value = 0;
        }
        if (session.state === "speaking" || session.state === "thinking") {
          session.state = "listening";
        }
      }
      this.sendTextContext(session, shouldRespond ? clean : formattedUserTurn, shouldRespond);
      session.lastSyncedSeq = turn.seq;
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
    this.pendingFollowUpSpeakerId = null;

    const speaker =
      (preferredAgentId ? live.find((s) => s.agent.id === preferredAgentId) : undefined) ?? live[0];

    for (const session of live) {
      this.resetToolState(session, true);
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
        this.grantFloor(session.agent.id, { forceReset: true });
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
    this.releaseFloor();

    const ear = this.getAuthoritativeEarSession() ?? live[0];
    const primary = ear;
    const shouldPrimaryRespond = this.roomMode === "round-table" || live.length === 1;
    if (shouldPrimaryRespond) {
      this.grantFloor(primary.agent.id, { forceReset: true });
      this.roundDispatched = true;
      this.speakerQueue =
        this.roomMode === "round-table"
          ? live.filter((s) => s.agent.id !== primary.agent.id).map((s) => s.agent.id)
          : [];
    }

    const multiAgent = this.isMultiAgentRoom();
    for (const session of live) {
      const isEar = session.agent.id === ear.agent.id;
      const shouldRespond = shouldPrimaryRespond && session.agent.id === primary.agent.id;
      if (shouldPrimaryRespond && !shouldRespond) {
        session.suppressedTurn = true;
        if (session.outputGain) session.outputGain.gain.value = 0;
      } else {
        session.suppressedTurn = false;
        if (session.outputGain) session.outputGain.gain.value = 1;
      }
      // In multi-agent rooms, only the authoritative ear received mic audio; never commit empty buffers on idle seats.
      if (multiAgent && !isEar) {
        continue;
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

  private sendResponseTrigger(
    session: AgentSession,
    optionalPrompt?: string,
    responseInstructions?: string,
  ): void {
    if (session.closed) return;
    if (session.agent.provider === "gemini") {
      if (session.ws?.readyState !== WebSocket.OPEN) {
        this.releaseFloor(session.agent.id);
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

    const payloadRespond = JSON.stringify(
      responseInstructions
        ? { type: "response.create", response: { instructions: responseInstructions } }
        : { type: "response.create" },
    );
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
      session.awaitingRecoveryResponseCreated = false;
      session.pendingDeferredRecovery = false;
      session.suppressedTurn = false;
      session.assistantDraft = "";
      session.pendingFinalTranscript = null;
      session.pendingAudioOnlyAdvance = false;
      session.state = "listening";
      this.spokenInCurrentRound.add(session.agent.id);
      this.releaseFloor(session.agent.id);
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
    this.resetToolState(session, true);
    if (session.agent.provider === "gemini") {
      session.hasActiveResponse = false;
      return;
    }
    if (!session.hasActiveResponse) {
      session.awaitingRecoveryResponseCreated = false;
      session.pendingDeferredRecovery = false;
      return;
    }
    session.hasActiveResponse = false;
    session.grokAutoResponseBeforeTranscript = false;
    session.awaitingRecoveryResponseCreated = false;
    session.pendingDeferredRecovery = false;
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
    const activeItemKey = session.currentAssistantItemId ?? "__active__";
    const ledgerEntry = session.playbackLedger.get(activeItemKey);
    const maxLedgerMs =
      ledgerEntry && ledgerEntry.sampleRate > 0
        ? Math.round((ledgerEntry.receivedSamples / ledgerEntry.sampleRate) * 1000)
        : null;
    const confirmedPlayedMs =
      ledgerEntry && ledgerEntry.sampleRate > 0
        ? Math.round((Math.min(ledgerEntry.playedSamples, ledgerEntry.receivedSamples) / ledgerEntry.sampleRate) * 1000)
        : 0;

    if (this.audioCtx && session.playbackStartAudioTime !== null) {
      const rawLatency = (this.audioCtx as { outputLatency?: number }).outputLatency;
      const outputLatencySec = typeof rawLatency === "number" && Number.isFinite(rawLatency) && rawLatency > 0 ? rawLatency : 0;
      const elapsed = Math.max(
        0,
        Math.round((this.audioCtx.currentTime - session.playbackStartAudioTime - outputLatencySec) * 1000),
      );
      const upperBound =
        maxLedgerMs !== null && session.totalQueuedAudioMs > 0
          ? Math.min(maxLedgerMs, Math.round(session.totalQueuedAudioMs))
          : maxLedgerMs !== null
            ? maxLedgerMs
            : session.totalQueuedAudioMs > 0
              ? Math.round(session.totalQueuedAudioMs)
              : null;
      const clamped = upperBound !== null ? Math.min(elapsed, upperBound) : elapsed;
      if (clamped > 0 || confirmedPlayedMs > 0) {
        return Math.max(clamped, upperBound !== null ? Math.min(confirmedPlayedMs, upperBound) : confirmedPlayedMs);
      }
      return 0;
    }
    if (confirmedPlayedMs > 0) {
      return confirmedPlayedMs;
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
    opts?: { fromManualInterrupt?: boolean; skipSnapshot?: boolean; serverConfirmed?: boolean; interruptedBy?: string },
  ): void {
    if (session.closed) return;
    const audioEndMs = this.getElapsedPlaybackMs(session);
    const spokenRatio = this.getSpokenRatio(session);
    const itemId = session.currentAssistantItemId;
    const draftText = session.assistantDraft || session.pendingFinalTranscript || session.lastFinalizedTranscript || "";
    const wasAlreadyFinalized =
      !session.assistantDraft && Boolean(session.pendingFinalTranscript || session.lastFinalizedTranscript);
    const wasGenerating = session.hasActiveResponse;
    const interruptedBy =
      opts?.interruptedBy?.trim() || this.activeUserTurnSpeaker?.speakerLabel || "You";

    this.resetToolState(session, true);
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
    session.awaitingRecoveryResponseCreated = false;
    session.pendingDeferredRecovery = false;

    if (draftText.trim()) {
      const cleanDraft = draftText.trim();
      const heardPrefix = extractHeardPrefix(cleanDraft, spokenRatio);
      const truncated = truncateTranscriptAtSpokenPosition(cleanDraft, spokenRatio);
      this.callbacks.onAssistantInterrupted?.(session.agent.id, truncated, truncated.length, wasAlreadyFinalized);

      // PACE: Commit only the confirmed heard prefix to the canonical room log and sync it to all peers.
      const turn = this.appendCanonicalTurn({
        turnId: `turn-${this.roomTurnSeq + 1}`,
        speakerType: "agent",
        speakerId: session.agent.id,
        speakerName: session.agent.name,
        status: "interrupted",
        text: heardPrefix,
        interruptedBy,
        playedAudioMs: audioEndMs,
      });
      const canonicalLine = formatCanonicalTurnLine(turn);
      for (const peer of this.getActiveLiveSessions()) {
        if (peer.agent.id === session.agent.id) continue;
        this.sendTextContext(peer, canonicalLine, false);
        peer.lastSyncedSeq = turn.seq;
      }
      // Self-grounding repair for Grok (ignores in-flight truncate) and Gemini (no truncate event).
      if (session.agent.provider === "grok" || session.agent.provider === "gemini") {
        const groundingNotice = `[Room grounding · Turn #${turn.seq}]: Your previous reply was interrupted by ${interruptedBy}. Only this prefix was heard: "${heardPrefix}". Discard any unspoken tail. Do NOT repeat or continue your interrupted reply; wait for and answer only ${interruptedBy}'s new message.`;
        this.sendTextContext(session, groundingNotice, false);
        if (session.agent.provider === "grok") {
          session.interruptedBeforeUserTurn = true;
        }
      }
      session.lastSyncedSeq = turn.seq;
    }

    this.callbacks.onPlaybackProgress?.({
      agentId: session.agent.id,
      spokenMs: audioEndMs,
      totalAudioMs: null,
      spokenRatio: 1,
      isSpeaking: false,
    });

    session.state = "listening";
    this.releaseFloor(session.agent.id);
    this.clearRoundTableTimer();
    this.speakerQueue = [];
    this.spokenInCurrentRound.clear();
    this.roundUserTranscript = null;
    this.directAddressedTurn = false;
    this.pendingFollowUpSpeakerId = null;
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
    session.playbackLedger.clear();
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
    session.grokAutoResponseBeforeTranscript = false;
    session.interruptedBeforeUserTurn = false;
    session.awaitingRecoveryResponseCreated = false;
    session.pendingDeferredRecovery = false;
    session.oneShotToolboxes.clear();
    session.sessionGrantedToolboxes.clear();
    this.expirePendingToolAccessRequests(agentId);
    this.resetToolState(session, true);
    this.clearThinkingTimer(session);
    this.clearSessionTimers(session);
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
      const deadWs = session.ws;
      session.ws = null;
      deadWs.onopen = null;
      deadWs.onmessage = null;
      deadWs.onerror = null;
      deadWs.onclose = null;
      try {
        deadWs.close();
      } catch {
        // ignore
      }
    }
    if (session.dc) {
      const deadDc = session.dc;
      session.dc = null;
      deadDc.onopen = null;
      deadDc.onmessage = null;
      deadDc.onerror = null;
      deadDc.onclose = null;
      try {
        deadDc.close();
      } catch {
        // ignore
      }
    }
    if (session.pc) {
      const deadPc = session.pc;
      session.pc = null;
      deadPc.ontrack = null;
      deadPc.onconnectionstatechange = null;
      deadPc.oniceconnectionstatechange = null;
      try {
        deadPc.close();
      } catch {
        // ignore
      }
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

    const wasSpeaking = this.releaseFloor(agentId);
    this.speakerQueue = this.speakerQueue.filter((id) => id !== agentId);
    if (this.pendingFollowUpSpeakerId === agentId) {
      this.pendingFollowUpSpeakerId = null;
    }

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
          this.grantFloor(nextId, { forceReset: true });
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
    this.syncTurnDetectionForAllSessions();
    this.syncTrackEnabled();
    this.syncMutedSpeechMonitor();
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
    if (this.userSpeaking) {
      session.suppressedTurn = true;
      if (session.outputGain) session.outputGain.gain.value = 0;
      this.cancelAgentResponse(session);
      return false;
    }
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
      this.grantFloor(id);
      session.suppressedTurn = false;
      if (session.outputGain) session.outputGain.gain.value = 1;
      return true;
    }

    // Another agent already holds the floor: suppress this concurrent reply and queue it for after
    session.suppressedTurn = true;
    if (session.outputGain) session.outputGain.gain.value = 0;
    this.cancelAgentResponse(session);
    if (this.roomMode === "round-table" && !this.directAddressedTurn && !this.speakerQueue.includes(id)) {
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

    const itemKey = session.currentAssistantItemId ?? "__active__";
    let ledgerEntry = session.playbackLedger.get(itemKey);
    if (!ledgerEntry || ledgerEntry.sampleRate !== sampleRate) {
      ledgerEntry = {
        itemId: itemKey,
        sampleRate,
        receivedSamples: 0,
        playedSamples: 0,
        done: false,
      };
      session.playbackLedger.set(itemKey, ledgerEntry);
    }
    ledgerEntry.receivedSamples += samples.length;
    const chunkSampleCount = samples.length;
    const entryRef = ledgerEntry;

    source.onended = () => {
      session.activeSources.delete(source);
      entryRef.playedSamples = Math.min(entryRef.receivedSamples, entryRef.playedSamples + chunkSampleCount);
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
    session.playbackLedger.clear();
    session.playbackStartAudioTime = null;
    session.webrtcPlaybackStartWallMs = null;
    session.totalQueuedAudioMs = 0;
    session.currentAssistantItemId = null;
    session.lastFinalizedTranscript = null;
    const wasSpeaker = this.releaseFloor(session.agent.id);
    session.state = "listening";
    session.grokAutoResponseBeforeTranscript = false;
    session.interruptedBeforeUserTurn = false;
    session.awaitingRecoveryResponseCreated = false;
    session.pendingDeferredRecovery = false;
    if (
      session.pendingToolCalls === 0 &&
      !session.awaitingToolFollowUpResponse &&
      !session.pendingToolFollowUpCreate &&
      !session.hasActiveResponse
    ) {
      this.resetToolState(session, false);
    }
    if (wasSpeaker) {
      this.roundDispatchedWithoutTranscript = false;
      this.lastSpeakerId = session.agent.id;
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
    this.userContinuousSpeechStartMs = null;
    this.clearRoundDispatchTimer();
    this.roundDispatched = true;
    this.clearThinkingTimer(session);
    session.lastFinalizedTranscript = clean;
    this.callbacks.onAssistantTranscript(session.agent.id, clean, true);

    const hasQueuedPcm = Boolean(this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08);
    if (hasQueuedPcm || session.webrtcSpeaking || session.hasActiveResponse) {
      if (this.activeUserTurnHasFinal) {
        this.roundDispatchedWithoutTranscript = false;
        session.grokAutoResponseBeforeTranscript = false;
        session.interruptedBeforeUserTurn = false;
      }
      // Wait for BOTH response generation AND local audio playback to finish before advancing.
      session.pendingFinalTranscript = clean;
      return;
    }

    this.roundDispatchedWithoutTranscript = false;
    session.interruptedBeforeUserTurn = false;
    session.grokAutoResponseBeforeTranscript = false;
    if (
      session.pendingToolCalls === 0 &&
      !session.awaitingToolFollowUpResponse &&
      !session.pendingToolFollowUpCreate
    ) {
      this.resetToolState(session, false);
    }

    this.emitPlaybackProgress(session, false);
    session.playbackLedger.clear();
    session.playbackStartAudioTime = null;
    session.webrtcPlaybackStartWallMs = null;
    session.totalQueuedAudioMs = 0;
    session.lastFinalizedTranscript = null;
    session.currentAssistantItemId = null;
    session.state = "listening";
    if (this.releaseFloor(session.agent.id)) {
      this.lastSpeakerId = session.agent.id;
    }
    this.syncTrackEnabled();
    this.broadcastAgentReplyAndAdvance(session, clean);
  }

  private appendCanonicalTurn(
    turn: Omit<CanonicalRoomTurn, "seq" | "createdAt">,
  ): CanonicalRoomTurn {
    this.roomTurnSeq += 1;
    const entry: CanonicalRoomTurn = {
      ...turn,
      seq: this.roomTurnSeq,
      createdAt: new Date(this.nowFn()).toISOString(),
    };
    this.canonicalLog.push(entry);
    this.maybeRefreshLongCallInstructions();
    if (this.apiClient.appendVoiceRoomTurn) {
      const roster = this.getJoinedSessions().map((s) => ({
        id: s.agent.id,
        name: s.agent.name,
        provider: s.agent.provider,
      }));
      void this.apiClient
        .appendVoiceRoomTurn(this.roomId, {
          turnId: entry.turnId,
          speakerType: entry.speakerType,
          speakerId: entry.speakerId,
          speakerName: entry.speakerName,
          text: entry.text,
          interrupted: entry.status === "interrupted",
          ...(entry.interruptedBy ? { interruptedBy: entry.interruptedBy } : {}),
          ...(entry.playedAudioMs !== undefined ? { playedAudioMs: entry.playedAudioMs } : {}),
          ...(entry.uiSurface ? { uiSurface: entry.uiSurface as unknown as Record<string, unknown> } : {}),
          floorHolderId: this.speakingAgentId,
          roster,
        })
        .catch(() => undefined);
    }
    return entry;
  }

  private buildSessionInstructionsWithCheckpoint(
    session: AgentSession,
    includeCheckpoint: boolean,
  ): string {
    const parts: string[] = [];
    const base = session.lastConnectOpts.instructions.trim();
    if (base) {
      parts.push(base);
    }
    const customPrompt = session.agent.customPrompt?.trim();
    if (customPrompt && !base.includes(customPrompt)) {
      parts.push(`User custom prompt for ${session.agent.name}:\n${customPrompt}`);
    }
    if (includeCheckpoint && this.canonicalLog.length > 0) {
      parts.push(buildRoomCheckpointBlock(this.canonicalLog, 16));
    }
    return parts.join("\n\n");
  }

  private buildGrokAnswerLatestOnlyInstructions(session: AgentSession): string {
    const base = this.buildSessionInstructionsWithCheckpoint(session, false).trim();
    return base
      ? `${base}\n\n${GROK_ANSWER_LATEST_ONLY_INSTRUCTIONS}`
      : GROK_ANSWER_LATEST_ONLY_INSTRUCTIONS;
  }

  private buildGrokNoMoreToolsInstructions(session: AgentSession): string {
    const base = this.buildSessionInstructionsWithCheckpoint(session, false).trim();
    return base ? `${base}\n\n${GROK_NO_MORE_TOOLS_INSTRUCTIONS}` : GROK_NO_MORE_TOOLS_INSTRUCTIONS;
  }

  private buildToolFollowUpResponseCreatePayload(
    session: AgentSession,
    disableTools: boolean,
  ): Record<string, unknown> {
    if (!disableTools) {
      return { type: "response.create" };
    }
    if (session.agent.provider === "codex") {
      return { type: "response.create", response: { tool_choice: "none" } };
    }
    return {
      type: "response.create",
      response: { instructions: this.buildGrokNoMoreToolsInstructions(session) },
    };
  }

  private pushSessionInstructionRefresh(session: AgentSession): void {
    if (session.closed || !session.setupComplete) return;
    const refreshed = this.buildSessionInstructionsWithCheckpoint(session, true);
    const turnDetection = this.effectiveTurnDetectionForSession(session);
    if (session.agent.provider === "codex" && session.dc?.readyState === "open") {
      session.dc.send(
        JSON.stringify(
          buildCodexSessionUpdate({
            instructions: refreshed,
            turnDetection,
          }),
        ),
      );
    } else if (session.agent.provider === "grok" && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(
        JSON.stringify(
          buildGrokSessionUpdate({
            instructions: refreshed,
            turnDetection,
          }),
        ),
      );
    } else if (session.agent.provider === "gemini" && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: `[Room rules & identity refresh]\n${refreshed}` }] }],
            turnComplete: false,
          },
        }),
      );
      session.lastWsSendAt = Date.now();
    }
  }

  private maybeRefreshLongCallInstructions(): void {
    if (this.instructionRefreshIntervalTurns <= 0) return;
    if (this.canonicalLog.length - this.lastInstructionRefreshTurnCount < this.instructionRefreshIntervalTurns) {
      return;
    }
    this.lastInstructionRefreshTurnCount = this.canonicalLog.length;
    for (const session of this.getActiveLiveSessions()) {
      this.pushSessionInstructionRefresh(session);
    }
  }

  private scheduleNextSpeakerAfterTurn(
    finishedAgentId: string,
    opts?: { explicitTargetId?: string | null; allowRepeat?: boolean },
  ): void {
    const peers = this.getActiveLiveSessions().filter((s) => s.agent.id !== finishedAgentId);
    if (peers.length === 0 || this.userSpeaking) {
      return;
    }

    if (this.consecutiveBotTurns >= this.maxBotToBotTurns) {
      this.hopsExhausted = true;
      this.botToBotDiscussionActive = false;
      return;
    }

    const explicitTargetId = opts?.explicitTargetId ?? null;
    const allowRepeat = Boolean(opts?.allowRepeat || explicitTargetId || this.botToBotDiscussionActive);

    if (
      !explicitTargetId &&
      !this.botToBotDiscussionActive &&
      this.roomMode !== "round-table" &&
      this.speakerQueue.length === 0
    ) {
      return;
    }

    this.clearRoundTableTimer();

    let nextSpeakerId: string | null = null;
    let dequeuedFromQueue = false;
    if (explicitTargetId && peers.some((p) => p.agent.id === explicitTargetId)) {
      nextSpeakerId = explicitTargetId;
      this.speakerQueue = this.speakerQueue.filter((id) => id !== explicitTargetId);
    }

    while (!nextSpeakerId && this.speakerQueue.length > 0) {
      const candidate = this.speakerQueue.shift() ?? null;
      if (
        candidate &&
        candidate !== finishedAgentId &&
        (allowRepeat || !this.spokenInCurrentRound.has(candidate)) &&
        peers.some((p) => p.agent.id === candidate)
      ) {
        nextSpeakerId = candidate;
        dequeuedFromQueue = true;
      }
    }

    if (!nextSpeakerId && this.botToBotDiscussionActive) {
      nextSpeakerId = this.pickNextRoundRobinAgent(finishedAgentId);
    } else if (!nextSpeakerId && !this.directAddressedTurn && this.roomMode === "round-table") {
      nextSpeakerId = this.pickNextUnspokenAgent(finishedAgentId);
    }

    if (!nextSpeakerId) {
      this.queuedGroupTurn = false;
      if (!this.directAddressedTurn && this.roomMode === "round-table") {
        this.hopsExhausted = true;
      }
      return;
    }

    const scheduledId = nextSpeakerId;
    const scheduledGen = this.sessions.get(scheduledId)?.connectGen ?? null;
    const wasExplicitOrDiscussion = Boolean(
      explicitTargetId ||
        this.directAddressedTurn ||
        this.botToBotDiscussionActive ||
        (dequeuedFromQueue && this.queuedGroupTurn),
    );
    if (this.speakerQueue.length === 0) {
      this.queuedGroupTurn = false;
    }
    if (scheduledGen !== null) {
      this.agentHopCount += 1;
      this.consecutiveBotTurns += 1;
      this.roundTableTimer = window.setTimeout(() => {
        this.roundTableTimer = null;
        if (
          this.speakingAgentId !== null ||
          this.userSpeaking ||
          (!wasExplicitOrDiscussion && (this.roomMode !== "round-table" || this.directAddressedTurn))
        ) {
          return;
        }
        if (this.getActiveLiveSessions().length < 2) return;
        const target = this.sessions.get(scheduledId);
        if (
          !target ||
          target.closed ||
          target.connectGen !== scheduledGen ||
          (!allowRepeat && this.spokenInCurrentRound.has(target.agent.id)) ||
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
        this.grantFloor(target.agent.id, { forceReset: true });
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
    this.lastSpeakerId = speaker.agent.id;
    if (transcript.trim().endsWith("?")) {
      this.openQuestionOwnerId = speaker.agent.id;
    } else if (this.openQuestionOwnerId === speaker.agent.id) {
      this.openQuestionOwnerId = null;
    }

    const turn = this.appendCanonicalTurn({
      turnId: `turn-${this.roomTurnSeq + 1}`,
      speakerType: "agent",
      speakerId: speaker.agent.id,
      speakerName: speaker.agent.name,
      status: "completed",
      text: transcript,
    });
    speaker.lastSyncedSeq = turn.seq;

    const liveSessions = this.getActiveLiveSessions();
    const peers = liveSessions.filter((s) => s.agent.id !== speaker.agent.id);
    if (peers.length === 0) {
      this.emitSnapshot();
      return;
    }

    const formatted = formatCanonicalTurnLine(turn);

    // Share canonical turn silently with all peers first so every seat stays in sync.
    this.clearRoundTableTimer();
    for (const peer of peers) {
      this.sendTextContext(peer, formatted, false);
      peer.lastSyncedSeq = turn.seq;
    }

    if (this.userSpeaking) {
      this.emitSnapshot();
      return;
    }

    // Check if the speaking agent explicitly addressed another joined agent by name/alias.
    // Run over the full active roster first so shared provider words (e.g. "Grok") remain ambiguous.
    const addressedPeers = findMentionedAgents(
      transcript,
      liveSessions.map((s) => s.agent),
    ).filter((agent) => agent.id !== speaker.agent.id);
    const explicitPeerId = addressedPeers[0]?.id ?? null;

    if (explicitPeerId) {
      if (this.pendingFollowUpSpeakerId === explicitPeerId) {
        this.pendingFollowUpSpeakerId = null;
      } else if (hasDeferredFollowUpCue(transcript)) {
        // Speaker handed the floor to a peer and explicitly promised to jump in next.
        this.pendingFollowUpSpeakerId = speaker.agent.id;
      }
      this.scheduleNextSpeakerAfterTurn(speaker.agent.id, {
        explicitTargetId: explicitPeerId,
        allowRepeat: true,
      });
      this.emitSnapshot();
      return;
    }

    if (this.botToBotDiscussionActive) {
      this.scheduleNextSpeakerAfterTurn(speaker.agent.id, { allowRepeat: true });
      this.emitSnapshot();
      return;
    }

    if (this.roomMode === "direct" && this.speakerQueue.length === 0) {
      this.pendingFollowUpSpeakerId = null;
      this.emitSnapshot();
      return;
    }

    if (
      this.pendingFollowUpSpeakerId &&
      this.pendingFollowUpSpeakerId !== speaker.agent.id &&
      peers.some((p) => p.agent.id === this.pendingFollowUpSpeakerId)
    ) {
      const followUpId = this.pendingFollowUpSpeakerId;
      this.pendingFollowUpSpeakerId = null;
      this.scheduleNextSpeakerAfterTurn(speaker.agent.id, {
        explicitTargetId: followUpId,
        allowRepeat: true,
      });
      this.emitSnapshot();
      return;
    }

    if (this.directAddressedTurn && this.speakerQueue.length === 0) {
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
    const route = routeAddressees({
      transcript: clean,
      joinedAgents: live.map((s) => s.agent),
      lastSpeakerId: this.lastSpeakerId,
      openQuestionOwnerId: this.openQuestionOwnerId,
    });

    if (
      this.roomMode === "direct" &&
      live.length > 1 &&
      route.kind !== "mention" &&
      route.kind !== "group"
    ) {
      return;
    }

    const sessionById = new Map(live.map((s) => [s.agent.id, s]));
    const ordered = route.targetIds
      .map((id) => sessionById.get(id))
      .filter((s): s is AgentSession => Boolean(s));

    const [first, ...rest] = ordered;
    if (!first) return;

    const nonTargeted = live.filter((s) => s.agent.id !== first.agent.id);

    this.roundDispatched = true;
    this.roundDispatchedWithoutTranscript = clean.length === 0;
    this.directAddressedTurn = route.directOnly;
    this.queuedGroupTurn = route.kind === "group" && rest.length > 0;
    this.botToBotDiscussionActive = Boolean(route.discussionMode);
    this.pendingFollowUpSpeakerId = null;
    this.consecutiveBotTurns = 0;
    this.userContinuousSpeechStartMs = null;
    this.spokenInCurrentRound.clear();
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakerQueue =
      route.directOnly
        ? rest.map((s) => s.agent.id)
        : this.roomMode === "round-table" || route.kind === "group"
          ? rest.map((s) => s.agent.id)
          : [];

    for (const other of nonTargeted) {
      this.clearThinkingTimer(other);
      this.stopAgentPlayback(other);
      this.cancelAgentResponse(other);
      other.interruptedBeforeUserTurn = false;
      other.pendingDeferredRecovery = false;
      other.suppressedTurn = true;
      if (other.outputGain) other.outputGain.gain.value = 0;
      if (other.state === "speaking" || other.state === "thinking") {
        other.state = "listening";
      }
    }

    const wasSuppressed = first.suppressedTurn;
    const hadActiveResponse = first.hasActiveResponse;
    this.grantFloor(first.agent.id, { forceReset: true });
    first.suppressedTurn = false;
    if (first.outputGain) first.outputGain.gain.value = 1;

    const wasGrokInterrupted = first.agent.provider === "grok" && first.interruptedBeforeUserTurn;
    if (wasGrokInterrupted) {
      first.interruptedBeforeUserTurn = false;
    }
    first.pendingDeferredRecovery = false;
    if (hadActiveResponse) {
      this.cancelAgentResponse(first);
    }
    if (first.agent.provider === "grok" && (hadActiveResponse || wasSuppressed || wasGrokInterrupted)) {
      first.awaitingRecoveryResponseCreated = true;
    }
    const prompt =
      first.agent.provider === "gemini" && clean
        ? `User asked: "${clean}". Please respond concisely as ${first.agent.name}.`
        : undefined;
    this.sendResponseTrigger(
      first,
      prompt,
      wasGrokInterrupted ? this.buildGrokAnswerLatestOnlyInstructions(first) : undefined,
    );
    this.syncTrackEnabled();
    this.emitSnapshot();
  }

  private applyRouteStateForEar(
    route: AddresseeRouteResult,
    ear: AgentSession,
    live: AgentSession[],
  ): void {
    const rest = route.targetIds
      .filter((id) => id !== ear.agent.id)
      .filter((id) => live.some((s) => s.agent.id === id));
    this.directAddressedTurn = route.directOnly;
    this.queuedGroupTurn = route.kind === "group" && rest.length > 0;
    this.botToBotDiscussionActive = Boolean(route.discussionMode);
    this.pendingFollowUpSpeakerId = null;
    this.consecutiveBotTurns = 0;
    this.spokenInCurrentRound.clear();
    this.agentHopCount = 0;
    this.hopsExhausted = false;
    this.speakerQueue =
      route.directOnly
        ? rest
        : this.roomMode === "round-table" || route.kind === "group"
          ? rest
          : [];
    for (const other of live) {
      if (other.agent.id === ear.agent.id) continue;
      this.clearThinkingTimer(other);
      this.stopAgentPlayback(other);
      this.cancelAgentResponse(other);
      other.interruptedBeforeUserTurn = false;
      other.pendingDeferredRecovery = false;
      other.suppressedTurn = true;
      if (other.outputGain) other.outputGain.gain.value = 0;
      if (other.state === "speaking" || other.state === "thinking") {
        other.state = "listening";
      }
    }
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

    let committedUserTurnLine: string | null = null;
    if (isFinal && this.activeUserTurnCommittedSeq === null) {
      const committedText = this.activeUserTurnBestText || clean;
      const speakerName = this.activeUserTurnSpeaker?.speakerLabel ?? "You";
      const speakerId = this.activeUserTurnSpeaker?.speakerId ?? "user";
      const turn = this.appendCanonicalTurn({
        turnId,
        speakerType: "user",
        speakerId,
        speakerName,
        status: "completed",
        text: committedText,
      });
      this.activeUserTurnCommittedSeq = turn.seq;
      // Deliver clean ordered speaker-attributed text turn to all joined seats that did NOT capture the raw mic audio.
      const formattedUserTurn = formatCanonicalTurnLine(turn);
      committedUserTurnLine = formattedUserTurn;
      for (const peer of this.getActiveLiveSessions()) {
        if (agentId && peer.agent.id === agentId) {
          peer.lastSyncedSeq = turn.seq;
          continue;
        }
        this.sendTextContext(peer, formattedUserTurn, false);
        peer.lastSyncedSeq = turn.seq;
      }
    }

    // Handle single-agent exclusion cleanly: if the sole live agent is explicitly
    // excluded by the user's message, cancel any in-flight response and keep it silent.
    const activeSessions = this.getActiveLiveSessions();
    if (isFinal && activeSessions.length === 1 && !this.userSpeaking) {
      const solo = activeSessions[0]!;
      const finalText = this.activeUserTurnBestText || clean;
      const route = routeAddressees({
        transcript: finalText,
        joinedAgents: [solo.agent],
        lastSpeakerId: this.lastSpeakerId,
        openQuestionOwnerId: this.openQuestionOwnerId,
      });
      if (route.targetIds.length === 0) {
        this.clearRoundTableTimer();
        this.clearRoundDispatchTimer();
        this.speakerQueue = [];
        this.roundDispatched = true;
        this.roundDispatchedWithoutTranscript = false;
        this.clearThinkingTimer(solo);
        this.stopAgentPlayback(solo);
        this.cancelAgentResponse(solo);
        solo.assistantDraft = "";
        solo.pendingFinalTranscript = null;
        solo.interruptedBeforeUserTurn = false;
        solo.pendingDeferredRecovery = false;
        solo.suppressedTurn = true;
        if (solo.outputGain) solo.outputGain.gain.value = 0;
        solo.state = "listening";
        this.releaseFloor(solo.agent.id);
        this.syncTrackEnabled();
        this.emitSnapshot();
        return;
      }
    }

    // Reconcile Grok authoritative ear responses that started before input_audio_transcription.completed
    // (either because Grok ignored create_response: false or because the dispatch timer fired early).
    if (isFinal && this.isMultiAgentRoom() && !this.userSpeaking) {
      const ear = this.getAuthoritativeEarSession();
      const activeSpeaker = this.speakingAgentId ? this.sessions.get(this.speakingAgentId) : undefined;
      const isGrokEarHoldingFloor = Boolean(
        ear &&
          activeSpeaker &&
          activeSpeaker.agent.id === ear.agent.id &&
          ear.agent.provider === "grok" &&
          (!agentId || agentId === ear.agent.id),
      );
      if (
        isGrokEarHoldingFloor &&
        ear &&
        (ear.grokAutoResponseBeforeTranscript || this.roundDispatchedWithoutTranscript)
      ) {
        const finalText = this.activeUserTurnBestText || clean;
        const live = this.getActiveLiveSessions();
        const route = routeAddressees({
          transcript: finalText,
          joinedAgents: live.map((s) => s.agent),
          lastSpeakerId: this.lastSpeakerId,
          openQuestionOwnerId: this.openQuestionOwnerId,
        });
        const firstTargetId = route.targetIds[0] ?? null;
        const needsRerouteOrSilence =
          route.targetIds.length === 0 || Boolean(firstTargetId && firstTargetId !== ear.agent.id);
        const needsStaleRecoveryOnEar =
          ear.interruptedBeforeUserTurn || this.roundDispatchedWithoutTranscript;

        ear.grokAutoResponseBeforeTranscript = false;
        this.roundDispatchedWithoutTranscript = false;

        if (needsRerouteOrSilence) {
          this.clearThinkingTimer(ear);
          this.stopAgentPlayback(ear);
          this.cancelAgentResponse(ear);
          ear.assistantDraft = "";
          ear.pendingFinalTranscript = null;
          ear.interruptedBeforeUserTurn = false;
          ear.pendingDeferredRecovery = false;
          ear.suppressedTurn = true;
          if (ear.outputGain) ear.outputGain.gain.value = 0;
          ear.state = "listening";
          this.releaseFloor(ear.agent.id);
          if (firstTargetId) {
            this.roundDispatched = false;
            this.dispatchRoundFromUserTurn(finalText);
          } else {
            this.roundDispatched = true;
            this.syncTrackEnabled();
            this.emitSnapshot();
          }
          return;
        }

        if (needsStaleRecoveryOnEar) {
          const isInFlightResponseCreate = ear.state === "thinking" && !ear.hasActiveResponse;
          this.clearThinkingTimer(ear);
          this.stopAgentPlayback(ear);
          if (!isInFlightResponseCreate) {
            this.cancelAgentResponse(ear);
          }
          ear.assistantDraft = "";
          ear.pendingFinalTranscript = null;
          ear.interruptedBeforeUserTurn = false;
          this.applyRouteStateForEar(route, ear, live);
          if (committedUserTurnLine) {
            this.sendTextContext(ear, committedUserTurnLine, false);
          }
          this.grantFloor(ear.agent.id, { forceReset: true });
          ear.suppressedTurn = false;
          if (ear.outputGain) ear.outputGain.gain.value = 1;
          if (isInFlightResponseCreate) {
            ear.pendingDeferredRecovery = true;
            this.enterThinking(ear);
          } else {
            ear.awaitingRecoveryResponseCreated = true;
            this.sendResponseTrigger(ear, undefined, this.buildGrokAnswerLatestOnlyInstructions(ear));
          }
          this.syncTrackEnabled();
          this.emitSnapshot();
          return;
        }

        this.applyRouteStateForEar(route, ear, live);
        return;
      }
    }

    // If a multi-agent turn is waiting in the post-speech_stopped grace window, dispatch now
    // with the transcript so an addressed agent is placed first in the queue.
    if (isFinal && this.roundDispatchTimer !== null && !this.userSpeaking && this.speakingAgentId === null) {
      this.dispatchRoundFromUserTurn(this.activeUserTurnBestText || clean);
      return;
    }

    // If the user explicitly named an agent, group cue, or discussion cue in a multi-agent room
    // and no round/cooldown is active, route deterministically right away.
    const liveAgents = this.getActiveLiveSessions().map((s) => s.agent);
    if (
      isFinal &&
      liveAgents.length > 1 &&
      this.speakingAgentId === null &&
      this.roundTableTimer === null &&
      !this.roundDispatched &&
      !this.userSpeaking
    ) {
      const finalText = this.activeUserTurnBestText || clean;
      if (
        findMentionedAgents(finalText, liveAgents).length > 0 ||
        hasGroupAddresseeCue(finalText) ||
        hasBotDiscussionCue(finalText)
      ) {
        this.dispatchRoundFromUserTurn(finalText);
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
    expectedToolTurnGen?: number,
  ): Promise<Record<string, unknown>> {
    const toolGen = session.connectGen;
    const toolTurnGen = expectedToolTurnGen ?? session.toolTurnGen;
    const str = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    const defaultEnvId = this.callbacks.getDefaultEnvironmentId?.()?.trim() || undefined;
    const environmentId = str("environmentId") || defaultEnvId;

    if (toolName === "request_tool_access") {
      const rawToolbox = str("toolbox");
      if (!isAgentToolboxId(rawToolbox)) {
        return {
          ok: false,
          error: "invalid_toolbox",
          message:
            '"toolbox" must be one of: web, t3_read, t3_write, higgsfield, local_llm, cluster_mcp.',
        };
      }
      const reason = str("reason");
      if (!reason) {
        return { ok: false, error: "missing_reason", message: 'Missing required "reason" argument.' };
      }
      const actionSummary = str("actionSummary") || str("action_summary") || reason;

      if (this.checkToolboxGrant(session, rawToolbox) !== null) {
        return {
          ok: true,
          status: "already_granted",
          toolbox: rawToolbox,
        };
      }

      if (session.closed || session.connectGen !== toolGen || session.toolTurnGen !== toolTurnGen) {
        return { ok: false, detail: "Interrupted before approval card could render." };
      }

      this.toolAccessReqSeq += 1;
      const requestId = `req-${Date.now().toString(36)}-${this.toolAccessReqSeq}`;
      const surfaceId = makeToolAccessSurfaceId(requestId);
      const pending: PendingToolAccessRequest = {
        requestId,
        surfaceId,
        agentId: session.agent.id,
        agentName: session.agent.name,
        toolbox: rawToolbox,
        actionSummary: actionSummary.slice(0, 240),
        reason: reason.slice(0, 400),
        status: "pending",
      };
      this.pendingToolAccessRequests.set(requestId, pending);
      this.callbacks.onA2UISurface?.(session.agent.id, buildToolAccessApprovalSurface(pending));
      return {
        ok: true,
        status: "pending_user_approval",
        requestId,
        toolbox: rawToolbox,
        message: "Approval card shown to the user. Wait for their decision before retrying the action.",
      };
    }

    if (toolName === "invoke_toolbox") {
      const rawToolbox = str("toolbox");
      if (!isBridgeToolboxId(rawToolbox)) {
        return {
          ok: false,
          error: "invalid_toolbox",
          message: '"toolbox" must be one of: higgsfield, local_llm, cluster_mcp.',
        };
      }
      const action = str("action");
      if (!action) {
        return { ok: false, error: "missing_action", message: 'Missing required "action" argument.' };
      }
      const rawParams = args.params;
      if (
        rawParams !== undefined &&
        rawParams !== null &&
        (typeof rawParams !== "object" || Array.isArray(rawParams))
      ) {
        return { ok: false, error: "invalid_params", message: '"params" must be a JSON object.' };
      }
      const params = (rawParams && typeof rawParams === "object" ? rawParams : {}) as Record<string, unknown>;
      if (!this.apiClient.invokeVoiceTool) {
        return { ok: false, detail: "Voice tool bridge API is unavailable" };
      }
      const grantScope = this.consumeToolboxGrant(session, rawToolbox);
      if (!grantScope) {
        return {
          ok: false,
          error: "toolbox_access_required",
          toolbox: rawToolbox,
          message: "Call request_tool_access with this toolbox and a short reason so the user can approve it.",
        };
      }
      try {
        const res = await this.apiClient.invokeVoiceTool({
          agentId: session.agent.id,
          toolbox: rawToolbox,
          action,
          params,
          grantScope,
        });
        if (!session.closed && session.connectGen === toolGen && session.toolTurnGen === toolTurnGen) {
          this.callbacks.onToolStatus?.(
            session.agent.id,
            `${session.agent.name} ran ${rawToolbox}.${action}`,
          );
        }
        return { ...res };
      } catch (err) {
        const detail =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : `Failed to invoke ${rawToolbox}.${action}.`;
        return { ok: false, toolbox: rawToolbox, action, error: detail };
      }
    }

    const requiredToolbox = resolveRequiredToolbox(toolName, args);
    if (requiredToolbox !== null) {
      const activeGrantScope = this.consumeToolboxGrant(session, requiredToolbox);
      if (!activeGrantScope) {
        return {
          ok: false,
          error: "toolbox_access_required",
          toolbox: requiredToolbox,
          message: "Call request_tool_access with this toolbox and a short reason so the user can approve it.",
        };
      }
    }

    if (toolName === "list_projects" || toolName === "list_t3_projects") {
      if (!this.apiClient.getVoiceT3Projects) {
        return { ok: false, detail: "T3 projects API is unavailable" };
      }
      const res = await this.apiClient.getVoiceT3Projects({ environmentId });
      const projects = Array.isArray(res.projects) ? res.projects : [];
      return {
        ok: !res.error,
        configured: res.configured,
        count: projects.length,
        projects,
        ...(res.error ? { detail: res.error } : {}),
      };
    }

    if (toolName === "list_threads" || toolName === "list_t3_threads") {
      if (!this.apiClient.getVoiceT3Threads) {
        return { ok: false, detail: "T3 threads API is unavailable" };
      }
      const projectId = str("projectId") || str("project") || undefined;
      const res = await this.apiClient.getVoiceT3Threads({ projectId, environmentId, limit: 25 });
      const threads = Array.isArray(res.threads) ? res.threads : [];
      return {
        ok: !res.error,
        configured: res.configured,
        count: threads.length,
        threads,
        ...(res.error ? { detail: res.error } : {}),
      };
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

    if (toolName === "create_thread" || toolName === "create_t3_thread" || toolName === "launch_thread") {
      const projectId = str("projectId") || str("project") || str("projectName") || undefined;
      const title = str("title");
      const prompt = str("prompt") || undefined;
      if (!title) return { ok: false, detail: 'Missing required "title" argument' };
      if (this.callbacks.onToolCreateThread) {
        const res = await this.callbacks.onToolCreateThread(session.agent.id, {
          ...(projectId ? { projectId } : {}),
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
        ...(projectId ? { projectId } : {}),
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

    if (toolName === "request_interjection") {
      const reason = str("reason");
      const targetSpeaker = str("targetSpeaker") || undefined;
      const rawUrgency = str("urgency");
      if (!reason) {
        return { ok: false, granted: false, detail: 'Missing required "reason" argument' };
      }
      if (!isInterjectionUrgency(rawUrgency)) {
        return {
          ok: false,
          granted: false,
          detail: '"urgency" must be "error_correction" or "redirect_suggestion"',
        };
      }
      const nowMs = this.nowFn();
      const activeSpeakerType: "user" | "agent" | null = this.userSpeaking
        ? "user"
        : this.speakingAgentId
          ? "agent"
          : null;
      const activeSpeakerId = this.userSpeaking ? "user" : this.speakingAgentId;
      const continuousUserSpeechMs =
        this.userContinuousSpeechStartMs !== null ? Math.max(0, nowMs - this.userContinuousSpeechStartMs) : 0;

      const decision = this.interjectionGate.evaluate(
        {
          agentId: session.agent.id,
          agentName: session.agent.name,
          reason,
          targetSpeaker,
          urgency: rawUrgency,
        },
        {
          nowMs,
          activeTurnId: this.activeSpeakerTurnId ?? this.activeUserTurnId,
          activeSpeakerId,
          activeSpeakerType,
          activeSpeakerStartedAtMs:
            activeSpeakerType === "user"
              ? this.userContinuousSpeechStartMs
              : this.activeSpeakerStartedAtMs,
          continuousUserSpeechMs,
          agendaDriftCount: this.userAgendaDriftCount,
        },
      );

      if (decision.action === "deny") {
        return {
          ok: false,
          granted: false,
          code: decision.code,
          detail: decision.detail,
          ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
        };
      }

      if (decision.action === "raise_hand") {
        this.callbacks.onHandRaised?.(decision.hand);
        this.emitSnapshot();
        return {
          ok: true,
          granted: false,
          action: "hand_raised",
          detail:
            "Hand raised in the UI. Do not interrupt the user mid-sentence; wait for a natural pause to ask once whether to redirect.",
        };
      }

      // Approved error_correction: cut the active agent cleanly with PACE heard-prefix recording and grant one concise corrective turn.
      if (!this.isSessionLiveAndOpen(session)) {
        return {
          ok: false,
          granted: false,
          detail: "Requesting agent session is not live and open.",
        };
      }
      try {
        const interruptedSession = this.speakingAgentId ? this.sessions.get(this.speakingAgentId) : undefined;
        if (interruptedSession && interruptedSession.agent.id !== session.agent.id) {
          this.handleAgentBargeIn(interruptedSession, {
            fromManualInterrupt: true,
            skipSnapshot: true,
            interruptedBy: session.agent.name,
          });
        }
        for (const other of this.getActiveLiveSessions()) {
          if (other.agent.id !== session.agent.id) {
            other.suppressedTurn = true;
            if (other.outputGain) other.outputGain.gain.value = 0;
            if (other.hasActiveResponse) {
              this.cancelAgentResponse(other);
            }
          }
        }
        this.grantFloor(session.agent.id, { forceReset: true, nowMs });
        session.suppressedTurn = false;
        if (session.outputGain) session.outputGain.gain.value = 1;
        this.enterThinking(session);
        this.syncTrackEnabled();
        this.emitSnapshot();
      } catch (err) {
        this.releaseFloor(session.agent.id);
        this.clearThinkingTimer(session);
        if (!session.closed && (session.state === "thinking" || session.state === "speaking")) {
          session.state = "listening";
        }
        this.syncTrackEnabled();
        this.emitSnapshot();
        const detail = err instanceof Error ? err.message : "Failed to hand off floor for interjection";
        return { ok: false, granted: false, detail };
      }
      return {
        ok: true,
        granted: true,
        action: "interject_now",
        detail: `Floor granted for one concise correction: ${decision.reason}. State the correction briefly and yield.`,
      };
    }

    if (toolName === "web_search") {
      const query = str("query");
      if (!query) return { ok: false, detail: 'Missing required "query" argument' };
      if (!this.apiClient.voiceWebSearch) {
        return { ok: false, detail: "Web search API is unavailable" };
      }
      const rawCategory = str("categories");
      const categories =
        rawCategory === "general" || rawCategory === "news" || rawCategory === "images"
          ? rawCategory
          : undefined;
      const rawTimeRange = str("timeRange") || str("time_range");
      const timeRange =
        rawTimeRange === "day" || rawTimeRange === "week" || rawTimeRange === "month" || rawTimeRange === "year"
          ? rawTimeRange
          : undefined;
      const rawMax = args.maxResults ?? args.max_results;
      const maxResults =
        typeof rawMax === "number" && Number.isFinite(rawMax)
          ? Math.min(8, Math.max(1, Math.floor(rawMax)))
          : undefined;
      try {
        const res = await this.apiClient.voiceWebSearch({
          query,
          ...(categories ? { categories } : {}),
          ...(timeRange ? { timeRange } : {}),
          ...(maxResults !== undefined ? { maxResults } : {}),
        });
        const count = res.results.length;
        const shortQuery = query.length > 80 ? `${query.slice(0, 77)}...` : query;
        if (!session.closed && session.connectGen === toolGen && session.toolTurnGen === toolTurnGen) {
          this.callbacks.onToolStatus?.(
            session.agent.id,
            `${session.agent.name} searched the web: "${shortQuery}" (${count} ${count === 1 ? "result" : "results"})`,
          );
        }
        return {
          ok: true,
          query: res.query,
          resultCount: count,
          results: res.results.map((item) => {
            let source = "";
            try {
              source = new URL(item.url).hostname.replace(/^www\./, "");
            } catch {
              source = "";
            }
            return {
              title: item.title,
              url: item.url,
              ...(source ? { source } : {}),
              snippet: item.snippet,
              ...(item.publishedDate ? { publishedDate: item.publishedDate } : {}),
              ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
              ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}),
            };
          }),
        };
      } catch {
        return {
          ok: false,
          detail: "Web search failed. Try a different query or answer from existing knowledge.",
        };
      }
    }

    if (toolName === "web_fetch") {
      const url = str("url");
      if (!url) return { ok: false, detail: 'Missing required "url" argument' };
      if (!this.apiClient.voiceWebFetch) {
        return { ok: false, detail: "Web fetch API is unavailable" };
      }
      const rawMaxChars = args.maxChars ?? args.max_chars;
      const maxChars =
        typeof rawMaxChars === "number" && Number.isFinite(rawMaxChars)
          ? Math.min(12_000, Math.max(500, Math.floor(rawMaxChars)))
          : undefined;
      try {
        const res = await this.apiClient.voiceWebFetch({
          url,
          ...(maxChars !== undefined ? { maxChars } : {}),
        });
        let host = res.url;
        try {
          host = new URL(res.url).hostname.replace(/^www\./, "");
        } catch {
          host = res.url;
        }
        if (!session.closed && session.connectGen === toolGen && session.toolTurnGen === toolTurnGen) {
          this.callbacks.onToolStatus?.(session.agent.id, `${session.agent.name} read ${host}`);
        }
        return {
          ok: true,
          url: res.url,
          source: host,
          ...(res.title ? { title: res.title } : {}),
          content: res.content,
          truncated: res.truncated,
        };
      } catch {
        return {
          ok: false,
          detail: "Could not fetch that web page. Try another source or search result.",
        };
      }
    }

    if (toolName === "render_ui") {
      if (session.closed || session.connectGen !== toolGen || session.toolTurnGen !== toolTurnGen) {
        return { ok: false, detail: "Interrupted before UI surface could render." };
      }
      const validated = validateA2UISurface(args);
      if (!validated.ok) {
        return { ok: false, detail: validated.error };
      }
      const surface = validated.surface;
      this.callbacks.onA2UISurface?.(session.agent.id, surface);
      this.appendCanonicalTurn({
        turnId: `ui-${this.roomTurnSeq + 1}`,
        speakerType: "agent",
        speakerId: session.agent.id,
        speakerName: session.agent.name,
        status: "completed",
        text: surface.title ? `[UI Surface: ${surface.title}]` : `[UI Surface: ${surface.surfaceId}]`,
        uiSurface: surface,
      });
      return {
        ok: true,
        surfaceId: surface.surfaceId,
        detail: "Rendered declarative A2UI surface in the room chat feed.",
      };
    }

    return { ok: false, detail: `Unknown tool "${toolName}"` };
  }

  private async connectGrokWebSocket(
    session: AgentSession,
    remoteSession: VoiceSessionInfo,
    opts: VoiceAgentConnectOptions,
    gen: number,
  ): Promise<void> {
    if (session.closed || gen !== session.connectGen) return;
    if (!remoteSession.token) {
      throw new Error("Grok voice session did not include an authentication token");
    }
    const wsUrl = assertSecureUrl(remoteSession.url, "Grok Realtime WebSocket");
    const ws = new WebSocket(wsUrl, ["realtime", `xai-client-secret.${remoteSession.token}`]);
    session.ws = ws;

    ws.onopen = () => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      ws.send(
        JSON.stringify(
          buildGrokSessionUpdate({
            voice: normalizeVoiceForProvider("grok", remoteSession.voice),
            instructions: opts.instructions,
            turnDetection: this.effectiveTurnDetectionForSession(session),
            includeAudioFormat: true,
            includeTools: true,
          }),
        ),
      );
      session.setupComplete = true;
      session.reconnectAttempts = 0;
      session.lastSyncedSeq = this.roomTurnSeq;
      session.pcmRate = 24_000;
      session.onPcmChunk = (audio) => {
        if (!session.closed && gen === session.connectGen && session.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
        }
      };
      session.state = "listening";
      this.syncTurnDetectionForAllSessions();
      this.syncTrackEnabled();
      this.emitSnapshot();
    };

    ws.onmessage = (event) => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      if (typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(session, msg, (payload) => {
        if (!session.closed && gen === session.connectGen && session.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      });
    };

    ws.onerror = () => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      if (session.setupComplete || session.reconnectAttempts > 0) {
        this.scheduleSessionReconnect(session, gen, "Grok Realtime WebSocket connection failed");
      } else {
        this.handleAgentDrop(session, "Grok Realtime WebSocket connection failed");
      }
    };

    ws.onclose = () => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      if (session.setupComplete || session.reconnectAttempts > 0) {
        this.scheduleSessionReconnect(session, gen, "Grok Realtime WebSocket closed");
      } else {
        this.handleAgentDrop(session);
      }
    };
  }

  private clearSessionTimers(session: AgentSession): void {
    if (session.geminiKeepaliveTimer !== null) {
      window.clearInterval(session.geminiKeepaliveTimer);
      session.geminiKeepaliveTimer = null;
    }
    if (session.reconnectTimer !== null) {
      window.clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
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
        if (session.geminiKeepaliveTimer !== null) {
          window.clearInterval(session.geminiKeepaliveTimer);
          session.geminiKeepaliveTimer = null;
        }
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

  private cleanupSessionTransportForReconnect(session: AgentSession): void {
    this.clearSessionTimers(session);
    this.clearThinkingTimer(session);
    this.stopAgentPlayback(session);
    session.onPcmChunk = null;
    session.pcmRate = null;
    session.setupComplete = false;
    session.hasActiveResponse = false;
    session.grokAutoResponseBeforeTranscript = false;
    session.interruptedBeforeUserTurn = false;
    session.awaitingRecoveryResponseCreated = false;
    session.pendingDeferredRecovery = false;
    session.oneShotToolboxes.clear();
    this.resetToolState(session, true);
    session.assistantDraft = "";
    session.pendingFinalTranscript = null;
    session.pendingAudioOnlyAdvance = false;
    session.lastFinalizedTranscript = null;
    session.currentAssistantItemId = null;

    if (session.remoteAudioMonitorId !== null) {
      window.clearInterval(session.remoteAudioMonitorId);
      session.remoteAudioMonitorId = null;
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
    if (session.ws) {
      const deadWs = session.ws;
      session.ws = null;
      deadWs.onopen = null;
      deadWs.onmessage = null;
      deadWs.onerror = null;
      deadWs.onclose = null;
      try {
        deadWs.close();
      } catch {
        // ignore
      }
    }
    if (session.dc) {
      const deadDc = session.dc;
      session.dc = null;
      deadDc.onopen = null;
      deadDc.onmessage = null;
      deadDc.onerror = null;
      deadDc.onclose = null;
      try {
        deadDc.close();
      } catch {
        // ignore
      }
    }
    if (session.pc) {
      const deadPc = session.pc;
      session.pc = null;
      deadPc.ontrack = null;
      deadPc.onconnectionstatechange = null;
      deadPc.oniceconnectionstatechange = null;
      try {
        deadPc.close();
      } catch {
        // ignore
      }
    }
    if (session.remoteAudioEl) {
      session.remoteAudioEl.srcObject = null;
      session.remoteAudioEl = null;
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
  }

  private scheduleSessionReconnect(session: AgentSession, gen: number, closeDetail?: string): void {
    if (session.closed || gen !== session.connectGen || session.reconnectTimer !== null) return;
    // Increment generation per reconnect attempt so stale async connects or transport events are ignored.
    const reconnectGen = ++session.connectGen;
    this.cleanupSessionTransportForReconnect(session);

    const wasSpeaking = this.releaseFloor(session.agent.id);
    if (this.pendingFollowUpSpeakerId === session.agent.id) {
      this.pendingFollowUpSpeakerId = null;
    }

    session.reconnectAttempts += 1;
    const attempt = session.reconnectAttempts;
    if (attempt > this.maxReconnectAttempts) {
      this.handleAgentDrop(session, closeDetail ?? `${session.agent.name} connection lost`);
      return;
    }

    session.state = "reconnecting";
    session.error = null;
    // Re-sync ear election and mic tracks for surviving peers without dropping the room.
    this.syncTurnDetectionForAllSessions();
    this.syncTrackEnabled();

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
          this.grantFloor(nextId, { forceReset: true });
          nextSession.suppressedTurn = false;
          if (nextSession.outputGain) nextSession.outputGain.gain.value = 1;
          this.sendResponseTrigger(nextSession);
          break;
        }
      }
    }
    this.emitSnapshot();

    const delayMs = computeReconnectDelayMs(attempt, {
      baseDelayMs: this.reconnectBaseDelayMs,
      maxDelayMs: this.reconnectMaxDelayMs,
      random: this.reconnectRandom,
    });
    session.reconnectTimer = window.setTimeout(() => {
      session.reconnectTimer = null;
      if (session.closed || reconnectGen !== session.connectGen) return;
      void (async () => {
        try {
          const { session: remoteSession } = await this.apiClient.createVoiceSession({
            provider: session.agent.provider,
            model: session.agent.model,
            voice: normalizeVoiceForProvider(session.agent.provider, session.agent.voice),
            app: session.agent.app,
          });
          if (session.closed || reconnectGen !== session.connectGen) return;
          await this.syncCheckpointFromServer();
          if (session.closed || reconnectGen !== session.connectGen) return;
          const checkpointInstructions = this.buildSessionInstructionsWithCheckpoint(session, true);
          const reconnectOpts: VoiceAgentConnectOptions = {
            ...session.lastConnectOpts,
            instructions: checkpointInstructions,
          };
          if (remoteSession.transport === "webrtc") {
            await this.connectCodexWebRtc(session, remoteSession, reconnectOpts, reconnectGen);
          } else if (remoteSession.provider === "gemini") {
            await this.connectGeminiWebSocket(session, remoteSession, reconnectOpts, reconnectGen);
          } else {
            await this.connectGrokWebSocket(session, remoteSession, reconnectOpts, reconnectGen);
          }
        } catch (err) {
          if (session.closed || reconnectGen !== session.connectGen) return;
          const message = err instanceof Error ? err.message : `Failed to reconnect ${session.agent.name}`;
          this.scheduleSessionReconnect(session, reconnectGen, message);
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
    if (session.closed || gen !== session.connectGen) return;
    if (!remoteSession.token) {
      throw new Error("Gemini voice session did not include an authentication token");
    }
    const wsUrl = assertSecureUrl(remoteSession.url, "Gemini Live WebSocket");

    const ws = new WebSocket(wsUrl, ["gemini-live", `gemini-api-key.${remoteSession.token}`]);
    session.ws = ws;
    session.lastWsSendAt = Date.now();

    ws.onopen = () => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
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
            tools: [{ functionDeclarations: [...VOICE_ROOM_TOOLS] }],
          },
        }),
      );
      session.lastWsSendAt = Date.now();
      // Stay in "connecting" (or "reconnecting") until upstream confirms setupComplete.
      session.state = session.reconnectAttempts > 0 ? "reconnecting" : "connecting";
      this.emitSnapshot();
    };

    ws.onmessage = async (event) => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text().catch(() => "");
      if (!text || session.closed || gen !== session.connectGen || session.ws !== ws) return;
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
        session.reconnectAttempts = 0;
        session.lastSyncedSeq = this.roomTurnSeq;
        session.pcmRate = 16_000;
        session.onPcmChunk = (data) => {
          if (!session.closed && gen === session.connectGen && session.ws === ws && ws.readyState === WebSocket.OPEN) {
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
        this.syncTurnDetectionForAllSessions();
        this.syncTrackEnabled();
        this.emitSnapshot();
      }
      const serverContent = msg.serverContent as Record<string, unknown> | undefined;
      if (serverContent) {
        const anotherAgentHoldsFloor =
          this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id;
        const ear = this.getAuthoritativeEarSession();
        const isAuthoritativeEar = Boolean(ear && ear.agent.id === session.agent.id);

        if (serverContent.interrupted === true) {
          const isSpeakingOrBusy =
            !anotherAgentHoldsFloor &&
            (this.speakingAgentId === session.agent.id ||
              session.state === "speaking" ||
              session.state === "thinking" ||
              session.activeSources.size > 0 ||
              session.pendingToolCalls > 0);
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
          if (anotherAgentHoldsFloor || session.suppressedTurn || this.userSpeaking) {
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
          !anotherAgentHoldsFloor &&
          !this.userSpeaking
        ) {
          session.assistantDraft += outputTranscript;
          this.callbacks.onAssistantTranscript(session.agent.id, session.assistantDraft, false);
        }
        const inputTranscript = (serverContent.inputTranscription as { text?: string } | undefined)?.text;
        if (typeof inputTranscript === "string" && inputTranscript.trim()) {
          if (!anotherAgentHoldsFloor || isAuthoritativeEar) {
            if (anotherAgentHoldsFloor && isAuthoritativeEar) {
              this.bargeInForUserTurn(session);
            } else if (
              session.state === "speaking" ||
              session.state === "thinking" ||
              session.activeSources.size > 0 ||
              session.pendingToolCalls > 0
            ) {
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
          } else if (
            (session.state === "thinking" || this.speakingAgentId === session.agent.id) &&
            !anotherAgentHoldsFloor
          ) {
            this.resetToolState(session, false);
            session.state = "listening";
            this.spokenInCurrentRound.add(session.agent.id);
            this.releaseFloor(session.agent.id);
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
          const toolTurnGen = session.toolTurnGen;
          session.pendingToolCalls += 1;
          let completed = false;
          const sendToolReply = (response: Record<string, unknown>) => {
            if (completed) return;
            completed = true;
            const stale =
              session.closed ||
              gen !== session.connectGen ||
              session.toolTurnGen !== toolTurnGen;
            if (!stale) {
              session.pendingToolCalls = Math.max(0, session.pendingToolCalls - 1);
            }
            if (stale || session.ws !== ws || ws.readyState !== WebSocket.OPEN) {
              if (call.name === "request_interjection" && response.granted === true) {
                this.releaseFloor(session.agent.id);
                this.clearThinkingTimer(session);
                if (!session.closed && session.state === "thinking") session.state = "listening";
                this.syncTrackEnabled();
                this.emitSnapshot();
              }
              return;
            }
            if (call.name === "request_interjection" && response.granted !== true) {
              session.suppressedTurn = true;
              if (session.outputGain) session.outputGain.gain.value = 0;
            }
            try {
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
            } catch {
              if (this.speakingAgentId === session.agent.id) {
                this.releaseFloor(session.agent.id);
                this.clearThinkingTimer(session);
                if (!session.closed && (session.state === "thinking" || session.state === "speaking")) {
                  session.state = "listening";
                }
                this.syncTrackEnabled();
                this.emitSnapshot();
              }
            }
          };
          const callArgs = call.args ?? {};
          const budget = this.checkToolCallBudget(session, call.name, callArgs);
          if (budget.blocked) {
            sendToolReply(budget.result);
            continue;
          }
          this.executeVoiceTool(session, call.name, callArgs, toolTurnGen)
            .then((res) => sendToolReply(res))
            .catch((err) => {
              const detail = err instanceof Error ? err.message : `Failed to run ${call.name}`;
              sendToolReply({ ok: false, detail });
            });
        }
      }
    };

    ws.onerror = () => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      // Wait for onclose when possible so close reason is preserved; if already closed, handle now.
      if (ws.readyState === WebSocket.CLOSED) {
        if (session.setupComplete || session.reconnectAttempts > 0) {
          this.scheduleSessionReconnect(session, gen, "Gemini Live WebSocket connection failed");
        } else {
          this.handleAgentDrop(session, "Gemini Live WebSocket connection failed");
        }
      }
    };

    ws.onclose = (ev) => {
      if (session.closed || gen !== session.connectGen || session.ws !== ws) return;
      const reason = typeof ev?.reason === "string" ? ev.reason.trim() : "";
      const code = typeof ev?.code === "number" ? ev.code : 0;
      if (!session.setupComplete && session.reconnectAttempts === 0) {
        const detail = reason
          ? `Gemini Live setup failed: ${reason}${code ? ` (code ${code})` : ""}`
          : `Gemini Live closed before setup completed${code ? ` (code ${code})` : ""}`;
        this.handleAgentDrop(session, detail);
        return;
      }
      if (code && code !== 1000 && code !== 1001 && reason) {
        this.scheduleSessionReconnect(session, gen, `Gemini Live closed: ${reason} (code ${code})`);
        return;
      }
      this.scheduleSessionReconnect(session, gen);
    };
  }

  private async connectCodexWebRtc(
    session: AgentSession,
    remoteSession: VoiceSessionInfo,
    opts: VoiceAgentConnectOptions,
    gen: number,
  ): Promise<void> {
    if (session.closed || gen !== session.connectGen) return;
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
      if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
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
      if (session.closed || gen !== session.connectGen || session.dc !== dc || session.pc !== pc) return;
      dc.send(
        JSON.stringify(
          buildCodexSessionUpdate({
            instructions: opts.instructions,
            voice: normalizeVoiceForProvider("codex", remoteSession.voice),
            turnDetection: this.effectiveTurnDetectionForSession(session),
            includeTranscription: true,
            includeTools: true,
          }),
        ),
      );
      session.setupComplete = true;
      session.reconnectAttempts = 0;
      session.lastSyncedSeq = this.roomTurnSeq;
      session.state = "listening";
      this.syncTurnDetectionForAllSessions();
      this.syncTrackEnabled();
      this.emitSnapshot();
    };

    dc.onclose = () => {
      if (session.closed || gen !== session.connectGen || session.dc !== dc || session.pc !== pc) return;
      if (session.setupComplete || session.reconnectAttempts > 0) {
        this.scheduleSessionReconnect(session, gen, "Codex Realtime data channel closed");
      }
    };

    dc.onmessage = (ev) => {
      if (
        session.closed ||
        gen !== session.connectGen ||
        session.dc !== dc ||
        session.pc !== pc ||
        typeof ev.data !== "string"
      ) {
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(session, msg, (payload) => {
        if (!session.closed && gen === session.connectGen && session.dc === dc && dc.readyState === "open") {
          dc.send(JSON.stringify(payload));
        }
      });
    };

    pc.onconnectionstatechange = () => {
      if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.scheduleSessionReconnect(session, gen, "Codex Realtime WebRTC connection dropped");
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
      if (pc.iceConnectionState === "failed" || pc.iceConnectionState === "disconnected") {
        this.scheduleSessionReconnect(session, gen, "Codex Realtime WebRTC ICE disconnected");
      }
    };

    const offer = await pc.createOffer();
    if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
    await pc.setLocalDescription(offer);
    if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
    await this.waitForIceGathering(pc, 2_000);
    if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
    const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";

    const answer = await this.apiClient.exchangeVoiceCodexOffer({
      sdp: localSdp,
      model: remoteSession.model,
      voice: normalizeVoiceForProvider("codex", remoteSession.voice),
      app: remoteSession.app,
    });
    if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    if (session.closed || gen !== session.connectGen || session.pc !== pc) return;
  }

  private handleRealtimeJsonEvent(
    session: AgentSession,
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    const anotherAgentHoldsFloor =
      this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id;
    const ear = this.getAuthoritativeEarSession();
    const isAuthoritativeEar = Boolean(ear && ear.agent.id === session.agent.id);

    if (type === "input_audio_buffer.speech_started") {
      // Ignore non-ear peer VAD speaker bleed while another peer is actively playing audio.
      // The authoritative ear must always be allowed to trigger full-duplex barge-in.
      if (anotherAgentHoldsFloor && this.isAnyAgentSpeaking() && !isAuthoritativeEar) {
        return;
      }
      const isAnyBusy =
        this.speakingAgentId !== null ||
        this.getActiveLiveSessions().some(
          (s) =>
            s.state === "speaking" ||
            s.state === "thinking" ||
            s.activeSources.size > 0 ||
            s.webrtcSpeaking ||
            s.hasActiveResponse ||
            s.pendingToolCalls > 0 ||
            s.pendingToolFollowUpCreate,
        );
      const startingFreshUserBurst = !this.userSpeaking;
      this.userSpeaking = true;
      if (startingFreshUserBurst) {
        this.beginUserTurn();
        if (this.userContinuousSpeechStartMs === null) {
          this.userContinuousSpeechStartMs = this.nowFn();
        }
      }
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
      this.roundDispatchedWithoutTranscript = false;
      this.agentHopCount = 0;
      this.consecutiveBotTurns = 0;
      this.botToBotDiscussionActive = false;
      this.pendingFollowUpSpeakerId = null;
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
      if (anotherAgentHoldsFloor && this.isAnyAgentSpeaking() && !isAuthoritativeEar) {
        return;
      }
      if (this.speakingAgentId === session.agent.id && session.state === "speaking") {
        return;
      }
      this.userSpeaking = false;
      this.userContinuousSpeechStartMs = null;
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
        if (this.activeUserTurnHasFinal && this.speakingAgentId === null && !this.roundDispatched) {
          this.dispatchRoundFromUserTurn(this.activeUserTurnBestText || this.roundUserTranscript || undefined);
        } else {
          this.scheduleRoundDispatch();
        }
      } else if (this.roomMode === "round-table" || this.getActiveLiveSessions().length <= 1) {
        this.enterThinking(session);
        this.emitSnapshot();
      }
    } else if (type === "response.created") {
      const wasAwaitingRecovery = session.awaitingRecoveryResponseCreated;
      session.awaitingRecoveryResponseCreated = false;
      session.hasActiveResponse = true;
      session.currentAssistantItemId = null;
      session.lastFinalizedTranscript = null;
      session.playbackLedger.clear();
      if (this.pttPressed || (this.userSpeaking && this.isMultiAgentRoom())) {
        session.pendingDeferredRecovery = false;
        session.suppressedTurn = true;
        if (session.outputGain) session.outputGain.gain.value = 0;
        this.cancelAgentResponse(session);
        return;
      }
      if (session.pendingDeferredRecovery) {
        session.pendingDeferredRecovery = false;
        if (session.suppressedTurn || anotherAgentHoldsFloor) {
          this.cancelAgentResponse(session);
          return;
        }
        this.cancelAgentResponse(session);
        session.assistantDraft = "";
        session.pendingFinalTranscript = null;
        session.awaitingRecoveryResponseCreated = true;
        this.sendResponseTrigger(session, undefined, this.buildGrokAnswerLatestOnlyInstructions(session));
        this.emitSnapshot();
        return;
      }
      if (session.suppressedTurn && (!anotherAgentHoldsFloor || this.directAddressedTurn)) {
        this.cancelAgentResponse(session);
        return;
      }
      if (this.userSpeaking && !this.isMultiAgentRoom()) {
        // Single-agent server VAD (create_response: true) may emit response.created directly
        // without a preceding speech_stopped event.
        this.userSpeaking = false;
        this.userContinuousSpeechStartMs = null;
      }
      const isGrokEarAutoResponse =
        !wasAwaitingRecovery &&
        session.agent.provider === "grok" &&
        isAuthoritativeEar &&
        this.isMultiAgentRoom() &&
        this.activeUserTurnId !== null &&
        !this.roundDispatched;
      if (isGrokEarAutoResponse) {
        if (this.activeUserTurnHasFinal) {
          const finalText = this.activeUserTurnBestText || this.roundUserTranscript || "";
          const live = this.getActiveLiveSessions();
          const route = routeAddressees({
            transcript: finalText,
            joinedAgents: live.map((s) => s.agent),
            lastSpeakerId: this.lastSpeakerId,
            openQuestionOwnerId: this.openQuestionOwnerId,
          });
          const firstTargetId = route.targetIds[0] ?? null;
          const needsRerouteOrSilence =
            route.targetIds.length === 0 || Boolean(firstTargetId && firstTargetId !== session.agent.id);
          if (needsRerouteOrSilence || session.interruptedBeforeUserTurn) {
            session.suppressedTurn = true;
            if (session.outputGain) session.outputGain.gain.value = 0;
            this.cancelAgentResponse(session);
            if (firstTargetId) {
              this.dispatchRoundFromUserTurn(finalText || undefined);
            } else {
              this.roundDispatched = true;
              this.syncTrackEnabled();
              this.emitSnapshot();
            }
            return;
          }
          session.grokAutoResponseBeforeTranscript = false;
          if (this.claimOrQueueFloor(session)) {
            this.applyRouteStateForEar(route, session, live);
            this.enterThinking(session);
            this.emitSnapshot();
          }
          return;
        }
        session.grokAutoResponseBeforeTranscript = true;
      }
      if (this.claimOrQueueFloor(session)) {
        this.enterThinking(session);
        this.emitSnapshot();
      }
    } else if (type === "response.output_item.added") {
      if (session.awaitingRecoveryResponseCreated) {
        return;
      }
      const item = msg.item as { id?: unknown; role?: unknown; type?: unknown } | undefined;
      if (typeof item?.id === "string" && item.id.length > 0 && item.type !== "function_call") {
        session.currentAssistantItemId = item.id;
      }
    } else if (type === "response.done" || type === "response.cancelled" || type === "response.canceled") {
      if (session.awaitingRecoveryResponseCreated) {
        return;
      }
      const wasActiveResponse = session.hasActiveResponse;
      session.hasActiveResponse = false;
      const responseObj = msg.response as { status?: unknown } | undefined;
      const responseStatus = typeof responseObj?.status === "string" ? responseObj.status.toLowerCase() : "";
      const isCancelledOrIncompleteDone =
        type !== "response.done" ||
        responseStatus === "cancelled" ||
        responseStatus === "canceled" ||
        responseStatus === "incomplete" ||
        responseStatus === "failed";
      const hasQueuedPcm = Boolean(
        this.audioCtx && session.nextPlayTime > this.audioCtx.currentTime + 0.08,
      );
      const stillPlayingAudio =
        hasQueuedPcm || session.webrtcSpeaking || session.activeSources.size > 0;
      const keepEarlyTurnFlags =
        !isCancelledOrIncompleteDone &&
        !session.suppressedTurn &&
        !this.activeUserTurnHasFinal &&
        stillPlayingAudio &&
        this.speakingAgentId === session.agent.id;
      if (!keepEarlyTurnFlags) {
        session.grokAutoResponseBeforeTranscript = false;
      }
      if (
        !isCancelledOrIncompleteDone &&
        !session.suppressedTurn &&
        wasActiveResponse &&
        !keepEarlyTurnFlags
      ) {
        session.interruptedBeforeUserTurn = false;
      }
      if (
        !isCancelledOrIncompleteDone &&
        session.pendingToolCalls > 0 &&
        !session.suppressedTurn &&
        !anotherAgentHoldsFloor
      ) {
        this.enterThinking(session);
        this.emitSnapshot();
        return;
      }
      if (
        !isCancelledOrIncompleteDone &&
        session.pendingToolCalls === 0 &&
        session.pendingToolFollowUpCreate &&
        !session.suppressedTurn &&
        !anotherAgentHoldsFloor &&
        !this.userSpeaking &&
        !this.pttPressed
      ) {
        session.pendingToolFollowUpCreate = false;
        const forceNoTools =
          session.pendingToolFollowUpDisableTools ||
          session.forceNoToolsNextResponse ||
          session.totalToolCallsThisTurn >= MAX_TOOL_CALLS_PER_TURN;
        session.pendingToolFollowUpDisableTools = false;
        session.forceNoToolsNextResponse = false;
        session.awaitingToolFollowUpResponse = true;
        if (session.state === "thinking" || this.speakingAgentId === session.agent.id) {
          this.enterThinking(session);
        }
        try {
          send(this.buildToolFollowUpResponseCreatePayload(session, forceNoTools));
        } catch {
          session.awaitingToolFollowUpResponse = false;
          if (this.speakingAgentId === session.agent.id) {
            this.releaseFloor(session.agent.id);
            this.clearThinkingTimer(session);
            if (!session.closed && (session.state === "thinking" || session.state === "speaking")) {
              session.state = "listening";
            }
            this.syncTrackEnabled();
            this.emitSnapshot();
          }
          return;
        }
        this.emitSnapshot();
        return;
      }
      session.pendingToolFollowUpCreate = false;
      session.pendingToolFollowUpDisableTools = false;
      if (!isCancelledOrIncompleteDone && session.pendingToolCalls === 0) {
        session.awaitingToolFollowUpResponse = false;
      }
      this.clearThinkingTimer(session);
      if (session.suppressedTurn) {
        session.suppressedTurn = false;
        session.assistantDraft = "";
        session.pendingFinalTranscript = null;
        if (session.outputGain && !anotherAgentHoldsFloor) session.outputGain.gain.value = 1;
        const released = this.releaseFloor(session.agent.id);
        if (released) {
          this.roundDispatchedWithoutTranscript = false;
        }
        if (session.state !== "listening" || released) {
          session.state = "listening";
          this.syncTrackEnabled();
          this.emitSnapshot();
        }
      } else if (!isCancelledOrIncompleteDone && session.assistantDraft.trim()) {
        const finalText = session.assistantDraft.trim();
        session.assistantDraft = "";
        this.onAgentTranscriptFinal(session, finalText);
      } else if (!isCancelledOrIncompleteDone && session.pendingFinalTranscript) {
        if (!hasQueuedPcm && !session.webrtcSpeaking) {
          this.finishAgentSpeaking(session);
        }
      } else if (
        (session.state === "thinking" || this.speakingAgentId === session.agent.id) &&
        !session.webrtcSpeaking &&
        session.activeSources.size === 0
      ) {
        this.resetToolState(session, false);
        session.state = "listening";
        if (this.releaseFloor(session.agent.id)) {
          this.roundDispatchedWithoutTranscript = false;
        }
        this.syncTrackEnabled();
        this.emitSnapshot();
      }
    } else if (
      (type === "response.output_audio.delta" || type === "response.audio.delta") &&
      typeof msg.delta === "string"
    ) {
      if (session.awaitingRecoveryResponseCreated) {
        return;
      }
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
      if (session.awaitingRecoveryResponseCreated) {
        return;
      }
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
      if (session.awaitingRecoveryResponseCreated) {
        session.assistantDraft = "";
        return;
      }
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
      if (session.awaitingRecoveryResponseCreated) {
        return;
      }
      const callId = typeof msg.call_id === "string" ? msg.call_id : "";
      const toolName = msg.name;
      const toolGen = session.connectGen;
      const toolTurnGen = session.toolTurnGen;
      const startBargeInSeq = this.bargeInSeq;
      session.pendingToolCalls += 1;
      if (!session.suppressedTurn && !anotherAgentHoldsFloor && (session.state === "thinking" || this.speakingAgentId === session.agent.id)) {
        this.enterThinking(session);
      }
      let completed = false;
      const sendToolOutput = (result: Record<string, unknown>) => {
        if (completed) return;
        completed = true;
        const stale = session.closed || session.connectGen !== toolGen || session.toolTurnGen !== toolTurnGen;
        if (!stale) {
          session.pendingToolCalls = Math.max(0, session.pendingToolCalls - 1);
        }
        if (stale) {
          if (toolName === "request_interjection" && result.granted === true) {
            this.releaseFloor(session.agent.id);
            this.clearThinkingTimer(session);
            this.syncTrackEnabled();
            this.emitSnapshot();
          }
          return;
        }
        try {
          send({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: JSON.stringify(result),
            },
          });
          if (toolName === "request_interjection" && result.granted !== true) {
            session.suppressedTurn = true;
            if (session.outputGain) session.outputGain.gain.value = 0;
            return;
          }
          const anotherAgentHoldsFloorNow =
            this.speakingAgentId !== null && this.speakingAgentId !== session.agent.id;
          const bargedIn = this.bargeInSeq !== startBargeInSeq;
          if (
            this.userSpeaking ||
            this.pttPressed ||
            anotherAgentHoldsFloorNow ||
            session.suppressedTurn ||
            bargedIn
          ) {
            session.pendingToolFollowUpCreate = false;
            session.pendingToolFollowUpDisableTools = false;
            if (session.pendingToolCalls === 0 && this.speakingAgentId === session.agent.id) {
              this.releaseFloor(session.agent.id);
              this.clearThinkingTimer(session);
              if (session.state === "thinking") {
                session.state = "listening";
              }
              this.syncTrackEnabled();
              this.emitSnapshot();
            }
            return;
          }
          const disableTools =
            session.pendingToolFollowUpDisableTools ||
            session.forceNoToolsNextResponse ||
            session.totalToolCallsThisTurn >= MAX_TOOL_CALLS_PER_TURN;
          session.forceNoToolsNextResponse = false;
          session.pendingToolFollowUpCreate = true;
          session.pendingToolFollowUpDisableTools = disableTools;
          if (session.pendingToolCalls === 0 && !session.hasActiveResponse) {
            session.pendingToolFollowUpCreate = false;
            session.pendingToolFollowUpDisableTools = false;
            if (session.state === "thinking" || this.speakingAgentId === session.agent.id) {
              this.enterThinking(session);
            }
            session.awaitingToolFollowUpResponse = true;
            send(this.buildToolFollowUpResponseCreatePayload(session, disableTools));
          }
        } catch {
          session.awaitingToolFollowUpResponse = false;
          if (this.speakingAgentId === session.agent.id) {
            this.releaseFloor(session.agent.id);
            this.clearThinkingTimer(session);
            if (!session.closed && (session.state === "thinking" || session.state === "speaking")) {
              session.state = "listening";
            }
            this.syncTrackEnabled();
            this.emitSnapshot();
          }
        }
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
      const budget = this.checkToolCallBudget(session, toolName, parsedArgs);
      if (budget.blocked) {
        sendToolOutput(budget.result);
        return;
      }
      this.executeVoiceTool(session, toolName, parsedArgs, toolTurnGen)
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
