import { afterEach, describe, expect, test } from "bun:test";
import {
  endMicGesture,
  MIC_SWAP_DRAG_THRESHOLD_PX,
  moveMicGesture,
  startMicGesture,
} from "../../apps/web/src/features/voice/mic-gesture.ts";
import {
  AUTO_SCROLL_THRESHOLD_PX,
  CHAT_FEED_PIN_THRESHOLD_PX,
  createFeedAutoScrollController,
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildThreadContextPrompt,
  CALM_SERVER_VAD,
  computeCaptionHighlight,
  createDefaultAgents,
  findMentionedAgent,
  isAlreadyHasActiveResponseError,
  isBenignCancelRaceError,
  isFeedScrollable,
  isNearFeedBottom,
  joinTranscriptChunks,
  resolveSelectedThreadId,
  ROUND_TABLE_COOLDOWN_MS,
  SEND_TO_THREAD_TOOL,
  truncateTranscriptAtSpokenPosition,
  upsertUserTranscriptItem,
  VOICE_T3_TOOLS,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
  type VoiceTranscriptItem,
} from "../../apps/web/src/features/voice/model.ts";
import {
  loadVoicePanelPreferences,
  saveVoicePanelPreferences,
  VOICE_PANEL_PREFS_STORAGE_KEY,
} from "../../apps/web/src/features/voice/panel-prefs.ts";
import type {
  VoiceCodexOfferResponse,
  VoiceProviderId,
  VoiceSessionInfo,
  VoiceT3CreateThreadResponse,
  VoiceT3ProjectsResponse,
  VoiceT3ThreadDetailResponse,
  VoiceT3ThreadsResponse,
} from "../../apps/web/src/types/api.ts";

interface VoiceRoomEngineLike {
  getSnapshot(): VoiceRoomSnapshot;
  joinAgent(opts: {
    agent: VoiceAgentSlot;
    instructions: string;
    micMode: MicMode;
    muted: boolean;
    roomMode: RoomMode;
  }): Promise<void>;
  leaveAgent(agentId: string): void;
  disconnectAll(): void;
  interruptAll(): void;
  triggerAgent(agentId: string, prompt?: string): void;
  sendUserTextMessage(text: string, preferredAgentId?: string): boolean;
  injectContextUpdate(text: string, preferredAgentId?: string): void;
  setPttPressed(pressed: boolean): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  resetSpeakers(): void;
  getEnrolledSpeakers(): ReadonlyArray<{ speakerId: string; speakerLabel: string; speakerColor: string }>;
  feedSpeakerAudio(samples16k: Float32Array | Int16Array): void;
}

interface VoicePlaybackProgressLike {
  agentId: string;
  spokenMs: number;
  totalAudioMs: number | null;
  spokenRatio: number;
  spokenCharIndex?: number;
  isSpeaking: boolean;
}

interface VoiceRoomCallbacksLike {
  onSnapshotChange: (snapshot: VoiceRoomSnapshot) => void;
  onError: (agentId: string, agentName: string, message: string) => void;
  onUserTranscript: (
    text: string,
    meta?: {
      turnId: string;
      isFinal: boolean;
      speaker?: { speakerId: string; speakerLabel: string; speakerColor: string };
    },
  ) => void;
  onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => void;
  onPlaybackProgress?: (progress: VoicePlaybackProgressLike) => void;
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
  onAnalysersReady: (input: unknown, output: unknown) => void;
}

interface VoiceRoomApiClientLike {
  createVoiceSession: (body: {
    provider: VoiceProviderId;
    model?: string;
    voice?: string;
    app?: string;
  }) => Promise<{ session: VoiceSessionInfo }>;
  exchangeVoiceCodexOffer: (body: {
    sdp: string;
    model?: string;
    voice?: string;
    app?: string;
  }) => Promise<VoiceCodexOfferResponse>;
  getVoiceT3Projects?: (params?: { environmentId?: string }) => Promise<VoiceT3ProjectsResponse>;
  getVoiceT3Threads?: (params?: { environmentId?: string; projectId?: string; q?: string; limit?: number }) => Promise<VoiceT3ThreadsResponse>;
  getVoiceT3Thread?: (id: string, params?: { environmentId?: string; after?: string; limit?: number }) => Promise<VoiceT3ThreadDetailResponse>;
  createVoiceT3Thread?: (body: {
    projectId: string;
    title: string;
    prompt?: string;
    environmentId?: string;
    agentName?: string;
  }) => Promise<VoiceT3CreateThreadResponse>;
}

const VOICE_ENGINE_MODULE = "../../apps/web/src/features/voice/voice-engine.ts";

interface VoiceRoomEngineOptionsLike {
  thinkingTimeoutMs?: number;
  geminiInputDebounceMs?: number;
  geminiPttFlushWaitMs?: number;
  geminiKeepaliveMs?: number;
  geminiReconnectDelayMs?: number;
  userTurnDispatchDelayMs?: number;
  mutedSpeechSustainMs?: number;
  mutedSpeechDismissMs?: number;
  mutedSpeechPollMs?: number;
}

async function loadVoiceRoomEngineCtor(): Promise<
  new (
    callbacks: VoiceRoomCallbacksLike,
    apiClient?: VoiceRoomApiClientLike,
    options?: VoiceRoomEngineOptionsLike,
  ) => VoiceRoomEngineLike
> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (
      callbacks: VoiceRoomCallbacksLike,
      apiClient?: VoiceRoomApiClientLike,
      options?: VoiceRoomEngineOptionsLike,
    ) => VoiceRoomEngineLike;
  };
  return mod.VoiceRoomEngine;
}

describe("voice room protocol and helpers", () => {
  test("buildCodexSessionUpdate nests voice, transcription, and turn_detection under audio", () => {
    const payload = buildCodexSessionUpdate({
      instructions: "Be concise.",
      voice: "coral",
      turnDetection: { type: "server_vad" },
      includeTranscription: true,
      includeTools: true,
    }) as { type: string; session: Record<string, unknown> };

    expect(payload.type).toBe("session.update");
    expect(payload.session.type).toBe("realtime");
    expect(payload.session.instructions).toBe("Be concise.");
    expect(payload.session.voice).toBeUndefined();
    expect(payload.session.turn_detection).toBeUndefined();
    expect(payload.session.input_audio_transcription).toBeUndefined();

    expect(payload.session.audio).toEqual({
      input: {
        transcription: { model: "gpt-4o-mini-transcribe" },
        turn_detection: { type: "server_vad" },
      },
      output: {
        voice: "coral",
      },
    });
    expect(Array.isArray(payload.session.tools)).toBe(true);
  });

  test("buildCodexSessionUpdate supports PTT null turn_detection without top-level fields", () => {
    const payload = buildCodexSessionUpdate({
      turnDetection: null,
    }) as { type: string; session: Record<string, unknown> };

    expect(payload).toEqual({
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            turn_detection: null,
          },
        },
      },
    });
  });

  test("buildGrokSessionUpdate keeps xAI Realtime top-level voice and turn_detection", () => {
    const payload = buildGrokSessionUpdate({
      instructions: "Hello",
      voice: "Eve",
      turnDetection: { type: "server_vad" },
      includeAudioFormat: true,
      includeTools: true,
    }) as { type: string; session: Record<string, unknown> };

    expect(payload.type).toBe("session.update");
    expect(payload.session.voice).toBe("Eve");
    expect(payload.session.turn_detection).toEqual({ type: "server_vad" });
    expect(payload.session.audio).toEqual({
      input: { format: { type: "audio/pcm", rate: 24000 } },
      output: { format: { type: "audio/pcm", rate: 24000 } },
    });
  });

  test("findMentionedAgent matches agent display name, voice, or provider", () => {
    const agents = createDefaultAgents();
    expect(findMentionedAgent("Hey Codex, what do you think?", agents)?.id).toBe("agent-codex-realtime");
    expect(findMentionedAgent("Eve can you summarize that?", agents)?.id).toBe("agent-grok-eve");
    expect(findMentionedAgent("Gemini please check the logs", agents)?.id).toBe("agent-gemini-hydrogen");
    expect(findMentionedAgent("Let us ship this today", agents)).toBeNull();
  });

  test("buildThreadContextPrompt includes room mode and multi-agent peer guidance", () => {
    const agents = createDefaultAgents();
    const rtPrompt = buildThreadContextPrompt({
      activeAgent: agents[0],
      allAgents: agents,
      roomMode: "round-table",
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(rtPrompt).toContain("live group voice call");
    expect(rtPrompt).toContain("primary focus");
    expect(rtPrompt).toContain("Bot-to-bot conversation is supported and encouraged");
    expect(rtPrompt).toContain("[Turn #N · Speaker]:");
    expect(rtPrompt).toContain("Round-table");
    expect(rtPrompt).toContain("NEVER call send_to_thread or create_thread");
    expect(VOICE_T3_TOOLS.map((t) => t.name)).toEqual([
      "list_projects",
      "list_threads",
      "read_thread",
      "create_thread",
      "send_to_thread",
    ]);
    expect(SEND_TO_THREAD_TOOL.parameters.required).toEqual(["message"]);
    expect(CALM_SERVER_VAD.silence_duration_ms).toBeGreaterThanOrEqual(450);
    expect(CALM_SERVER_VAD.silence_duration_ms).toBeLessThanOrEqual(650);
    expect(CALM_SERVER_VAD.interrupt_response).toBe(true);
    expect(ROUND_TABLE_COOLDOWN_MS).toBeLessThanOrEqual(500);

    const directPrompt = buildThreadContextPrompt({
      activeAgent: agents[0],
      allAgents: agents,
      roomMode: "direct",
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(directPrompt).toContain("Room mode is Direct");
  });

  test("computeCaptionHighlight splits spoken, active phrase, and upcoming text cleanly on word boundaries", () => {
    const text = "Here are the fifteen projects currently tracked across your workspace today.";

    // Without ratio or index, renders as fully spoken text without dimming.
    expect(computeCaptionHighlight(text)).toEqual({
      spoken: text,
      active: "",
      upcoming: "",
      spokenCharIndex: text.length,
    });

    // Mid-utterance via spokenRatio highlights a natural phrase without splitting words.
    const mid = computeCaptionHighlight(text, { spokenRatio: 0.4, isSpeaking: true });
    expect(mid.spoken + mid.active + mid.upcoming).toBe(text);
    expect(mid.active.length).toBeGreaterThan(0);
    expect(mid.spoken.length).toBeGreaterThan(0);
    expect(mid.upcoming.length).toBeGreaterThan(0);
    expect(mid.active.trim()).toBe(mid.active);

    // Explicit spokenCharIndex (e.g. SpeechSynthesisUtterance.onboundary) snaps cleanly to the word at that index.
    const idx = text.indexOf("projects");
    const exact = computeCaptionHighlight(text, { spokenCharIndex: idx, isSpeaking: true });
    expect(exact.spoken + exact.active + exact.upcoming).toBe(text);
    expect(exact.active.startsWith("projects")).toBe(true);
    expect(exact.spokenCharIndex).toBe(idx);

    // Completed utterance (isSpeaking: false, ratio 1) shows all text as spoken.
    expect(computeCaptionHighlight(text, { spokenRatio: 1, isSpeaking: false })).toEqual({
      spoken: text,
      active: "",
      upcoming: "",
      spokenCharIndex: text.length,
    });
  });

  test("truncateTranscriptAtSpokenPosition trims unspoken tail on word boundary and marks interruption", () => {
    const text = "First project is AiSwitcher, second is CloudWarden, third is FileDeck.";
    const cut = truncateTranscriptAtSpokenPosition(text, 0.35);
    expect(cut.endsWith("... [interrupted]")).toBe(true);
    expect(cut).toContain("AiSwitcher");
    expect(cut).not.toContain("FileDeck");
    expect(truncateTranscriptAtSpokenPosition(text, 1)).toBe(text);
  });
});

interface FakeTrack {
  enabled: boolean;
  stopped: boolean;
  stop: () => void;
  clone: () => FakeTrack;
  clones: FakeTrack[];
}

interface FakeGainNode {
  gain: { value: number };
  connect: () => void;
  disconnect: () => void;
}

interface FakeBufferSource {
  buffer: unknown;
  onended: (() => void) | null;
  started: boolean;
  stopped: boolean;
  connect: () => void;
  start: () => void;
  stop: () => void;
}

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "running";
  sampleRate = 24_000;
  currentTime = 0;
  destination = {};
  closed = false;
  gains: FakeGainNode[] = [];
  bufferSources: FakeBufferSource[] = [];
  scriptProcessors: Array<{ onaudioprocess: ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null }> = [];
  resumeImpl: () => Promise<void> = async () => {
    this.state = "running";
  };

  async resume(): Promise<void> {
    await this.resumeImpl();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.state = "closed";
  }

  analysers: Array<{
    fftSize: number;
    smoothingTimeConstant: number;
    sampleByte: number;
    connect: () => void;
    disconnect: () => void;
    getByteTimeDomainData: (arr: Uint8Array) => void;
  }> = [];

  createAnalyser(): Record<string, unknown> {
    const node = {
      fftSize: 256,
      smoothingTimeConstant: 0.75,
      sampleByte: 128,
      connect: () => undefined,
      disconnect: () => undefined,
      getByteTimeDomainData: (arr: Uint8Array) => arr.fill(node.sampleByte),
    };
    this.analysers.push(node);
    return node;
  }

  createGain(): FakeGainNode {
    const node: FakeGainNode = {
      gain: { value: 1 },
      connect: () => undefined,
      disconnect: () => undefined,
    };
    this.gains.push(node);
    return node;
  }

  createMediaStreamSource(): Record<string, unknown> {
    return {
      connect: () => undefined,
      disconnect: () => undefined,
    };
  }

  createScriptProcessor(): Record<string, unknown> {
    const proc = {
      onaudioprocess: null as ((ev: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null,
      connect: () => undefined,
      disconnect: () => undefined,
    };
    this.scriptProcessors.push(proc);
    return proc;
  }

  createBuffer(_channels: number, length: number, sampleRate: number): Record<string, unknown> {
    return {
      duration: length / sampleRate,
      copyToChannel: () => undefined,
    };
  }

  createBufferSource(): FakeBufferSource {
    const src: FakeBufferSource = {
      buffer: null,
      onended: null,
      started: false,
      stopped: false,
      connect: () => undefined,
      start: () => {
        src.started = true;
      },
      stop: () => {
        src.stopped = true;
      },
    };
    this.bufferSources.push(src);
    return src;
  }
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;
  url: string;
  protocols?: string | string[];

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

class FakeRTCDataChannel {
  readyState: "connecting" | "open" | "closed" = "open";
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.readyState = "closed";
  }

  emitOpen(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription: { sdp?: string } | null = null;
  remoteDescription: unknown = null;
  addedTracks: FakeTrack[] = [];
  dc: FakeRTCDataChannel | null = null;
  ontrack: ((ev: { streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack(track: FakeTrack): void {
    this.addedTracks.push(track);
  }

  createDataChannel(): FakeRTCDataChannel {
    this.dc = new FakeRTCDataChannel();
    return this.dc;
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: "offer", sdp: "v=0" };
  }

  async setLocalDescription(desc: { sdp?: string }): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: unknown): Promise<void> {
    this.remoteDescription = desc;
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

function makeFakeTrack(): FakeTrack {
  const track: FakeTrack = {
    enabled: true,
    stopped: false,
    clones: [],
    stop() {
      this.stopped = true;
    },
    clone() {
      const copy = makeFakeTrack();
      copy.enabled = this.enabled;
      this.clones.push(copy);
      return copy;
    },
  };
  return track;
}

function makeFakeStream(): { stream: unknown; tracks: FakeTrack[] } {
  const track = makeFakeTrack();
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
  return { stream, tracks: [track] };
}

function makeAgent(id: string, name: string, provider: "grok" | "gemini" | "codex" = "grok"): VoiceAgentSlot {
  return {
    id,
    name,
    provider,
    model: provider === "gemini" ? "gemini-2.5-flash" : provider === "codex" ? "gpt-realtime-1.5" : "grok-voice",
    voice: provider === "gemini" ? "Hydrogen" : provider === "codex" ? "alloy" : "Eve",
    app: "test-app",
    paletteId: "sapphire",
  };
}

function makeMockApiClient(): VoiceRoomApiClientLike {
  return {
    createVoiceSession: async (req) => {
      const session: VoiceSessionInfo = {
        provider: req.provider,
        transport: req.provider === "codex" ? "webrtc" : "websocket",
        url: "wss://voice.example.invalid/ws",
        token: "SYNTHETIC_FIXTURE_TOKEN",
        model: req.model ?? "grok-voice",
        voice: req.voice ?? "Eve",
        app: req.app ?? "test-app",
      };
      return { session };
    },
    exchangeVoiceCodexOffer: async (body) => ({
      sdp: "v=0",
      app: body.app ?? "test-app",
      model: body.model ?? "gpt-realtime",
      voice: body.voice ?? "coral",
    }),
  };
}

class FakeSpeechRecognition {
  static instances: FakeSpeechRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = "en-US";
  started = 0;
  stopped = 0;
  aborted = 0;
  onresult: ((ev: { resultIndex?: number; results: Array<{ isFinal: boolean; 0: { transcript: string }; length: number }> }) => void) | null = null;
  onspeechend: (() => void) | null = null;
  onerror: ((ev: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;

  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }

  start(): void {
    this.started += 1;
  }

  stop(): void {
    this.stopped += 1;
  }

  abort(): void {
    this.aborted += 1;
  }

  emitFinal(transcript: string): void {
    this.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript }, length: 1 }],
    });
  }

  emitEnd(): void {
    this.onend?.();
  }
}

const PCM_SAMPLE_B64 = btoa(String.fromCharCode(0, 16, 0, 16, 0, 16, 0, 16));

describe("VoiceRoomEngine", () => {
  const globalRecord = globalThis as Record<string, unknown>;
  const origWindow = globalRecord.window;
  const origNavigator = globalRecord.navigator;
  const origWebSocket = globalRecord.WebSocket;
  const origRTCPeerConnection = globalRecord.RTCPeerConnection;
  const origFetch = globalRecord.fetch;
  const origSpeechSynthesisUtterance = globalRecord.SpeechSynthesisUtterance;

  let createdContexts: FakeAudioContext[] = [];
  let createdStreams: Array<{ stream: unknown; tracks: FakeTrack[] }> = [];
  let getUserMediaConstraints: unknown[] = [];
  let getUserMediaImpl: () => Promise<unknown>;
  let nextContextSetup: ((ctx: FakeAudioContext) => void) | null = null;
  let speechCancelledCount = 0;
  let spokenUtterances: Array<{
    text: string;
    onboundary: ((ev: { charIndex: number }) => void) | null;
    onend: (() => void) | null;
    onerror: (() => void) | null;
  }> = [];

  function installFakeBrowser(opts?: { withSpeechRecognition?: boolean }): void {
    createdContexts = [];
    createdStreams = [];
    getUserMediaConstraints = [];
    speechCancelledCount = 0;
    spokenUtterances = [];
    FakeWebSocket.instances = [];
    FakeRTCPeerConnection.instances = [];
    FakeSpeechRecognition.instances = [];
    nextContextSetup = null;
    getUserMediaImpl = async () => {
      const item = makeFakeStream();
      createdStreams.push(item);
      return item.stream;
    };

    class TrackedAudioContext extends FakeAudioContext {
      constructor() {
        super();
        createdContexts.push(this);
        nextContextSetup?.(this);
      }
    }

    class FakeSpeechSynthesisUtterance {
      text: string;
      onboundary: ((ev: { charIndex: number }) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }

    const fakeWindow: Record<string, unknown> = {
      AudioContext: TrackedAudioContext,
      speechSynthesis: {
        cancel: () => {
          speechCancelledCount += 1;
        },
        speak: (utt: FakeSpeechSynthesisUtterance) => {
          spokenUtterances.push(utt);
        },
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };
    if (opts?.withSpeechRecognition) {
      fakeWindow.webkitSpeechRecognition = FakeSpeechRecognition;
    }

    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
      value: FakeSpeechSynthesisUtterance,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        mediaDevices: {
          getUserMedia: (constraints: unknown) => {
            getUserMediaConstraints.push(constraints);
            return getUserMediaImpl();
          },
        },
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "WebSocket", {
      value: FakeWebSocket,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "RTCPeerConnection", {
      value: FakeRTCPeerConnection,
      configurable: true,
      writable: true,
    });
  }

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: origNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, "WebSocket", { value: origWebSocket, configurable: true, writable: true });
    Object.defineProperty(globalThis, "RTCPeerConnection", {
      value: origRTCPeerConnection,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "fetch", {
      value: origFetch,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "SpeechSynthesisUtterance", {
      value: origSpeechSynthesisUtterance,
      configurable: true,
      writable: true,
    });
  });

  async function createTestEngine(options?: VoiceRoomEngineOptionsLike) {
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const snapshots: VoiceRoomSnapshot[] = [];
    const errors: Array<{ agentId: string; agentName: string; message: string }> = [];
    const userTranscripts: string[] = [];
    const userTranscriptEvents: Array<{
      text: string;
      turnId?: string;
      isFinal?: boolean;
      speaker?: { speakerId: string; speakerLabel: string; speakerColor: string };
    }> = [];
    const mutedSpeechEvents: boolean[] = [];
    const assistantTranscripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];
    const analysersCalls: Array<{ input: unknown; output: unknown }> = [];
    const progressEvents: VoicePlaybackProgressLike[] = [];
    const interruptedEvents: Array<{
      agentId: string;
      truncatedText: string;
      spokenCharIndex: number;
      alreadyFinalized: boolean;
    }> = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: (snap) => snapshots.push(snap),
        onError: (agentId, agentName, message) => errors.push({ agentId, agentName, message }),
        onUserTranscript: (text, meta) => {
          userTranscripts.push(text);
          userTranscriptEvents.push({
            text,
            turnId: meta?.turnId,
            isFinal: meta?.isFinal,
            speaker: meta?.speaker,
          });
        },
        onAssistantTranscript: (agentId, text, isFinal) => assistantTranscripts.push({ agentId, text, isFinal }),
        onPlaybackProgress: (progress) => progressEvents.push(progress),
        onAssistantInterrupted: (agentId, truncatedText, spokenCharIndex, alreadyFinalized) =>
          interruptedEvents.push({ agentId, truncatedText, spokenCharIndex, alreadyFinalized }),
        onMutedSpeechDetected: (active) => mutedSpeechEvents.push(active),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: (input, output) => analysersCalls.push({ input, output }),
      },
      makeMockApiClient(),
      options,
    );
    return {
      engine,
      snapshots,
      errors,
      userTranscripts,
      userTranscriptEvents,
      mutedSpeechEvents,
      assistantTranscripts,
      analysersCalls,
      progressEvents,
      interruptedEvents,
    };
  }

  test("floor arbitration queues concurrent peer and triggerAgent keeps active turn without forced prompt", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // Agent A claims floor
    wsA.emitJson({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("thinking");

    // Agent B concurrently creates a response -> suppressed, cancelled, and queued
    wsB.emitJson({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(wsB.sent.some((m) => m.type === "response.cancel")).toBe(true);

    // Calling triggerAgent on already-active speaker without a forced prompt keeps existing turn (no duplicate response.create)
    engine.triggerAgent("agent-a");
    expect(wsA.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // Calling triggerAgent on already-active speaker WITH a forced prompt cancels first, then triggers
    engine.triggerAgent("agent-a", "Focus on latency.");
    const typesA = wsA.sent.map((m) => m.type);
    expect(typesA).toEqual(["response.cancel", "conversation.item.create", "response.create"]);

    engine.disconnectAll();
  });

  test("conversation_already_has_active_response is non-fatal and does not drop the agent", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsA] = FakeWebSocket.instances;
    wsA.emitOpen();

    wsA.emitJson({
      type: "error",
      error: {
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress",
      },
    });

    expect(errors).toHaveLength(0);
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("listening");

    engine.disconnectAll();
  });

  test("interruptAll suppresses in-flight audio until turn completes", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsA] = FakeWebSocket.instances;
    wsA.emitOpen();

    const ctx = createdContexts[0];
    // index 0 is silentGain for processor, index 1 is agentA outputGain
    const agentGain = ctx.gains[1];
    expect(agentGain).toBeDefined();

    // Agent starts speaking
    wsA.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("speaking");
    expect(ctx.bufferSources).toHaveLength(1);

    // User interrupts
    engine.interruptAll();
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("listening");
    expect(agentGain.gain.value).toBe(0);
    expect(ctx.bufferSources[0].stopped).toBe(true);

    // In-flight audio chunk arriving after interruptAll must NOT play or reclaim floor
    wsA.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(ctx.bufferSources).toHaveLength(1);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("listening");

    // Once interrupted response completes, suppression clears and gain restores
    wsA.emitJson({ type: "response.done" });
    expect(agentGain.gain.value).toBe(1);

    // Subsequent turn plays normally
    wsA.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(ctx.bufferSources).toHaveLength(2);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");

    engine.disconnectAll();
  });

  test("mid-turn speaker departure advances floor to the next queued peer", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsB.sent = [];

    // Agent A holds the floor; Agent B gets queued
    wsA.emitJson({ type: "response.created" });
    wsB.emitJson({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    wsB.sent = [];

    // Agent A leaves mid-turn -> Agent B should automatically receive the floor and response.create
    engine.leaveAgent("agent-a");
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-b");
    expect(engine.getSnapshot().agents["agent-b"]?.state).toBe("thinking");
    expect(wsB.sent.some((m) => m.type === "response.create")).toBe(true);

    engine.disconnectAll();
  });

  test("direct mode with single agent in PTT commits and triggers response on release", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "ptt", muted: false, roomMode: "direct" });
    const [wsA] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsA.sent = [];

    engine.setPttPressed(true);
    engine.setPttPressed(false);

    expect(wsA.sent.map((m) => m.type)).toEqual(["input_audio_buffer.commit", "response.create"]);
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("thinking");

    engine.disconnectAll();
  });

  test("ensureAudio cancellation race stops stream and closes AudioContext when cancelled mid-resume", async () => {
    installFakeBrowser();
    const { engine, analysersCalls } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");

    let resolveResume!: () => void;
    nextContextSetup = (ctx) => {
      ctx.state = "suspended";
      ctx.resumeImpl = () =>
        new Promise<void>((resolve) => {
          resolveResume = () => {
            ctx.state = "running";
            resolve();
          };
        });
    };

    const joinPromise = engine.joinAgent({
      agent: agentA,
      instructions: "A",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    // Wait a tick for getUserMedia to resolve and ctx.resume() to be in flight
    await Promise.resolve();
    await Promise.resolve();
    expect(createdStreams).toHaveLength(1);
    expect(createdContexts).toHaveLength(1);

    // Cancel before ctx.resume() resolves
    engine.disconnectAll();
    resolveResume();
    await joinPromise;

    // Local stream track must be stopped and local AudioContext must be closed
    expect(createdStreams[0].tracks[0].stopped).toBe(true);
    expect(createdContexts[0].closed).toBe(true);
    // No non-null analysers should have been emitted for the cancelled setup
    expect(analysersCalls.every((c) => c.input === null && c.output === null)).toBe(true);
  });

  test("Gemini Live stays in connecting until setupComplete and surfaces pre-setup close reason cleanly", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();

    // Must remain connecting until setupComplete arrives (never flash listening)
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("connecting");
    const setupFrame = wsGem.sent[0] as { setup: { tools: Array<{ functionDeclarations: Array<{ name: string }> }> } };
    expect(setupFrame.setup.tools[0].functionDeclarations.map((t) => t.name)).toEqual([
      "list_projects",
      "list_threads",
      "read_thread",
      "create_thread",
      "send_to_thread",
      "web_search",
      "web_fetch",
      "request_interjection",
      "render_ui",
      "request_tool_access",
      "invoke_toolbox",
    ]);

    // Mic audio must not stream before setupComplete
    const proc = createdContexts[0].scriptProcessors[0];
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsGem.sent).toHaveLength(1);

    // Close before setupComplete -> transitions to error with exact close reason
    wsGem.emitClose(1008, "permission_denied");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("error");
    expect(engine.getSnapshot().agents["agent-gem"]?.error).toContain("permission_denied");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("permission_denied");

    // Rejoin and deliver setupComplete -> transitions to listening and enables mic streaming
    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const wsGem2 = FakeWebSocket.instances[1];
    wsGem2.emitOpen();
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("connecting");
    wsGem2.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");

    const proc2 = createdContexts[1].scriptProcessors[0];
    proc2.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsGem2.sent.some((m) => "realtimeInput" in m)).toBe(true);

    engine.disconnectAll();
  });

  test("gates mic forwarding to non-speaking peers while an agent speaks and ignores peer VAD speaker bleed", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();

    // Verify responsive VAD settings with barge-in enabled were sent
    const setupA = wsA.sent[0] as { session: { turn_detection: { silence_duration_ms: number; interrupt_response: boolean } } };
    expect(setupA.session.turn_detection.silence_duration_ms).toBeGreaterThanOrEqual(450);
    expect(setupA.session.turn_detection.silence_duration_ms).toBeLessThanOrEqual(650);
    expect(setupA.session.turn_detection.interrupt_response).toBe(true);

    wsA.sent = [];
    wsB.sent = [];

    // Agent A starts speaking audio
    wsA.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("speaking");

    // Mic audio during Agent A's playback must be gated from non-speaking peer B
    const proc = createdContexts[0].scriptProcessors[0];
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsB.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(0);

    // Speaker bleed causing peer B's VAD speech_started / speech_stopped must NOT interrupt Agent A or flip peer B to thinking
    wsB.emitJson({ type: "input_audio_buffer.speech_started" });
    wsB.emitJson({ type: "input_audio_buffer.speech_stopped" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("speaking");
    expect(engine.getSnapshot().agents["agent-b"]?.state).toBe("listening");
    expect(wsA.sent.some((m) => m.type === "response.cancel")).toBe(false);

    // Explicit Interrupt restores mic forwarding ONLY to the authoritative ear (A); idle seat B stays gated
    wsA.sent = [];
    wsB.sent = [];
    engine.interruptAll();
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsA.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(1);
    expect(wsB.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("round-table waits for cooldown before triggering next peer after Agent A finishes", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // Agent A completes a spoken reply (no audio queued so it advances immediately into cooldown)
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Here is my take." });

    // Peer B immediately gets context silently, but NOT response.create yet during cooldown
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // Wait for cooldown to elapse
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create", "response.create"]);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-b");

    engine.disconnectAll();
  });

  test("round-table cooldown timer is cancelled on session teardown and PTT press", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "ptt", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "ptt", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // 1. Agent A finishes -> schedules cooldown for B, then user presses PTT before cooldown fires
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "First point." });
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);
    engine.setPttPressed(true);

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // 2. Agent A finishes again -> schedules cooldown for B, then Agent A leaves before cooldown fires
    wsB.sent = [];
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Second point." });
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);
    engine.leaveAgent("agent-a");

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    engine.disconnectAll();
  });

  test("keeps authoritative ear WebRTC micTrack open during non-ear peer playback and gates non-ear WebRTC tracks until ear leaves", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");
    const codex2 = makeAgent("agent-codex-2", "Codex Backup", "codex");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: codex, instructions: "C", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: codex2, instructions: "C2", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsGrok] = FakeWebSocket.instances;
    const [pcCodex, pcCodex2] = FakeRTCPeerConnection.instances;
    wsGrok.emitOpen();
    pcCodex.dc?.emitOpen();
    pcCodex2.dc?.emitOpen();

    const codexTrack = pcCodex.addedTracks[0];
    const codex2Track = pcCodex2.addedTracks[0];
    expect(codexTrack).toBeDefined();
    expect(codex2Track).toBeDefined();
    // Codex 1 is the authoritative ear; Codex 2 is a non-ear WebRTC peer so its micTrack is gated off.
    expect(codexTrack.enabled).toBe(true);
    expect(codex2Track.enabled).toBe(false);

    // 1. Non-ear Grok speaks -> authoritative ear Codex 1 micTrack stays enabled for barge-in; non-ear Codex 2 stays gated off
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(codexTrack.enabled).toBe(true);
    expect(codex2Track.enabled).toBe(false);

    // 2. Authoritative ear Codex 1 leaves -> Codex 2 becomes the new authoritative ear and its micTrack is restored
    engine.leaveAgent("agent-codex");
    expect(codex2Track.enabled).toBe(true);

    // 3. Muting gates off the remaining ear's micTrack; unmuting restores it
    engine.setMuted(true);
    expect(codex2Track.enabled).toBe(false);
    engine.setMuted(false);
    expect(codex2Track.enabled).toBe(true);

    engine.disconnectAll();
  });

  test("executes all 5 T3 tools for Grok/Codex and Gemini Live with default environmentId fallback", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const sentCalls: Array<{ agentId: string; text: string; opts?: { threadId?: string; environmentId?: string } }> = [];
    const seenEnvs: { projects?: string; threads?: string; read: Array<string | undefined> } = { read: [] };
    const apiClient: VoiceRoomApiClientLike = {
      ...makeMockApiClient(),
      getVoiceT3Projects: async (params) => {
        seenEnvs.projects = params?.environmentId;
        return {
          configured: true,
          projects: [{ id: "proj-1", name: "AiSwitcher" }],
        };
      },
      getVoiceT3Threads: async (params) => {
        seenEnvs.threads = params?.environmentId;
        return {
          configured: true,
          threads: [{ id: "thr-1", title: "Voice room", projectId: "proj-1" }],
        };
      },
      getVoiceT3Thread: async (id, params) => {
        seenEnvs.read.push(params?.environmentId);
        return {
          configured: true,
          thread: { id, title: "Voice room", messages: [{ id: "m1", role: "user", text: "hi" }] },
          messages: [{ id: "m1", role: "user", text: "hi" }],
        };
      },
      createVoiceT3Thread: async (body) => ({
        ok: true,
        thread: { id: "thr-2", title: body.title, projectId: body.projectId },
        createdAt: "2026-12-08T00:00:00Z",
      }),
    };

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onToolSendToThread: async (agentId, text, opts) => {
          sentCalls.push({ agentId, text, opts });
          return { ok: true, detail: "Sent" };
        },
        getDefaultEnvironmentId: () => "env-selected",
        onAnalysersReady: () => undefined,
      },
      apiClient,
    );

    const grok = { ...makeAgent("agent-grok", "Grok Eve", "grok"), toolboxes: ["web", "t3_read", "t3_write"] };
    const gem = { ...makeAgent("agent-gem", "Gemini Live", "gemini"), toolboxes: ["web", "t3_read", "t3_write"] };
    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "direct" });
    await engine.joinAgent({ agent: gem, instructions: "M", micMode: "open", muted: false, roomMode: "direct" });

    const [wsGrok, wsGem] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    wsGrok.sent = [];
    wsGem.sent = [];

    // Grok calls list_projects and create_thread (omitting environmentId -> defaults to "env-selected")
    wsGrok.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "c1",
      name: "list_projects",
      arguments: JSON.stringify({}),
    });
    wsGrok.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "c2",
      name: "create_thread",
      arguments: JSON.stringify({ projectId: "proj-1", title: "New task" }),
    });

    // Gemini calls list_threads (omitting environmentId), read_thread (omitted + explicit), send_to_thread
    wsGem.emitJson({
      toolCall: {
        functionCalls: [
          { id: "g1", name: "list_threads", args: { projectId: "proj-1" } },
          { id: "g2", name: "read_thread", args: { threadId: "thr-1" } },
          { id: "g2b", name: "read_thread", args: { threadId: "thr-1", environmentId: "env-explicit" } },
          { id: "g3", name: "send_to_thread", args: { threadId: "thr-1", message: "Ship it" } },
        ],
      },
    });

    await Bun.sleep(20);

    const grokOutputs = wsGrok.sent.filter((m) => m.type === "conversation.item.create");
    expect(grokOutputs).toHaveLength(2);
    expect(JSON.stringify(grokOutputs[0])).toContain("AiSwitcher");
    expect(JSON.stringify(grokOutputs[1])).toContain("thr-2");

    const gemReplies = wsGem.sent.filter((m) => "toolResponse" in m);
    expect(gemReplies).toHaveLength(4);
    expect(JSON.stringify(gemReplies[0])).toContain("Voice room");
    expect(JSON.stringify(gemReplies[1])).toContain("hi");
    expect(seenEnvs).toEqual({
      projects: "env-selected",
      threads: "env-selected",
      read: ["env-selected", "env-explicit"],
    });
    expect(sentCalls).toEqual([
      { agentId: "agent-gem", text: "Ship it", opts: { threadId: "thr-1", environmentId: "env-selected" } },
    ]);

    engine.disconnectAll();
  });

  test("Grok Realtime only sends response.cancel when a response is active and treats cancel-race errors as non-fatal", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    // No active response -> interruptAll must NOT send response.cancel
    engine.interruptAll();
    expect(wsGrok.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);

    // response.created marks response active -> interruptAll sends exactly one response.cancel
    wsGrok.emitJson({ type: "response.created" });
    engine.interruptAll();
    expect(wsGrok.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);

    // Second interruptAll sends zero additional cancels
    engine.interruptAll();
    expect(wsGrok.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);

    // response.created followed by response.done clears active flag -> interruptAll sends no cancel
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.done" });
    wsGrok.sent = [];
    engine.interruptAll();
    expect(wsGrok.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);

    // Benign cancel-race error (message-only, no code) must never drop Grok into Error
    wsGrok.emitJson({
      type: "error",
      error: { message: "Cancellation failed: no active response found" },
    });
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("listening");
    expect(engine.getSnapshot().agents["agent-grok"]?.error).toBeNull();
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("streams full-duplex mic audio to the speaking agent during playback in open-mic mode with AEC enabled", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    // Verify AEC, noise suppression, and AGC constraints were requested
    expect(getUserMediaConstraints[0]).toEqual({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    // Grok starts speaking audio
    wsGrok.emitJson({ type: "response.output_audio.delta", item_id: "item-1", delta: PCM_SAMPLE_B64 });
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("speaking");

    // Mic frames MUST continue streaming to the speaking agent in open-mic mode for barge-in
    const proc = createdContexts[0].scriptProcessors[0];
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsGrok.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("barge-in on speech_started flushes audio, sends conversation.item.truncate with accurate audio_end_ms, and guards response.cancel", async () => {
    installFakeBrowser();
    const { engine, interruptedEvents } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    const ctx = createdContexts[0];
    // Create a 2-second PCM16 buffer at 24kHz (48,000 samples = 96,000 bytes)
    const twoSecBytes = new Uint8Array(96_000);
    let binary = "";
    for (let i = 0; i < twoSecBytes.length; i += 0x8000) {
      binary += String.fromCharCode(...twoSecBytes.subarray(i, i + 0x8000));
    }
    const twoSecPcmB64 = btoa(binary);

    // Case 1: Barge-in while response is STILL actively generating (hasActiveResponse === true)
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.output_item.added", item: { id: "item-active-1", type: "message", role: "assistant" } });
    wsGrok.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-active-1",
      delta: "Here are fifteen projects in your workspace: Alpha, Beta, Gamma, Delta, Epsilon.",
    });
    wsGrok.emitJson({ type: "response.output_audio.delta", item_id: "item-active-1", delta: twoSecPcmB64 });
    expect(ctx.bufferSources).toHaveLength(1);
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("speaking");

    // Advance playback clock by 720ms (first chunk started at 0.02s -> 0.72s = 700ms elapsed)
    ctx.currentTime = 0.72;
    wsGrok.emitJson({ type: "input_audio_buffer.speech_started" });

    // Immediate local playback cutoff + truncate + response.cancel + PACE self-grounding notice for Grok
    expect(ctx.bufferSources[0].stopped).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("listening");
    expect(wsGrok.sent.slice(0, 2)).toEqual([
      {
        type: "conversation.item.truncate",
        item_id: "item-active-1",
        content_index: 0,
        audio_end_ms: 700,
      },
      { type: "response.cancel" },
    ]);
    expect(wsGrok.sent[2]?.type).toBe("conversation.item.create");
    expect(interruptedEvents).toHaveLength(1);
    expect(interruptedEvents[0].truncatedText).toContain("[interrupted]");

    // Cancelled response completes -> ready for next turn
    wsGrok.emitJson({ type: "response.done" });
    wsGrok.sent = [];

    // Case 2: Barge-in AFTER response.done arrived while queued audio is still playing (hasActiveResponse === false)
    ctx.currentTime = 5.0;
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.output_item.added", item: { id: "item-queued-2", type: "message", role: "assistant" } });
    wsGrok.emitJson({ type: "response.output_audio.delta", item_id: "item-queued-2", delta: twoSecPcmB64 });
    wsGrok.emitJson({
      type: "response.output_audio_transcript.done",
      item_id: "item-queued-2",
      transcript: "Listing project one, project two, project three, project four.",
    });
    wsGrok.emitJson({ type: "response.done" });

    // Advance 450ms into playback (started at 5.02s -> 5.47s = 450ms elapsed)
    ctx.currentTime = 5.47;
    wsGrok.emitJson({ type: "input_audio_buffer.speech_started" });

    // Must send conversation.item.truncate WITHOUT response.cancel (since response.done already arrived),
    // followed by the PACE self-grounding notice for Grok.
    expect(ctx.bufferSources[1].stopped).toBe(true);
    expect(wsGrok.sent[0]).toEqual({
      type: "conversation.item.truncate",
      item_id: "item-queued-2",
      content_index: 0,
      audio_end_ms: 450,
    });
    expect(wsGrok.sent.some((m) => m.type === "response.cancel")).toBe(false);
    expect(wsGrok.sent[1]?.type).toBe("conversation.item.create");
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("listening");

    // Case 3: Manual interruptAll also sends conversation.item.truncate with accurate audio_end_ms
    wsGrok.sent = [];
    ctx.currentTime = 10.0;
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.output_audio.delta", item_id: "item-manual-3", delta: twoSecPcmB64 });
    ctx.currentTime = 10.52;
    engine.interruptAll();
    expect(wsGrok.sent).toEqual([
      {
        type: "conversation.item.truncate",
        item_id: "item-manual-3",
        content_index: 0,
        audio_end_ms: 500,
      },
      { type: "response.cancel" },
    ]);

    engine.disconnectAll();
  });

  test("Codex Realtime WebRTC only sends response.cancel when a response is active and ignores cancel-race errors", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");

    await engine.joinAgent({ agent: codex, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const [pc] = FakeRTCPeerConnection.instances;
    const dc = pc.dc!;
    dc.emitOpen();
    dc.sent = [];

    // No active response -> interruptAll must NOT send response.cancel over data channel
    engine.interruptAll();
    expect(dc.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);

    // response.created -> active -> interruptAll sends exactly one response.cancel
    dc.emitJson({ type: "response.created" });
    engine.interruptAll();
    expect(dc.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);

    // response.cancelled clears active flag -> no extra cancel
    dc.emitJson({ type: "response.created" });
    dc.emitJson({ type: "response.cancelled" });
    dc.sent = [];
    engine.interruptAll();
    expect(dc.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);

    // Benign cancel-race errors (both coded and message-only) never drop Codex into Error
    dc.emitJson({
      type: "error",
      error: { code: "response_cancel_not_active", message: "Cancellation failed: no active response found" },
    });
    dc.emitJson({
      type: "error",
      error: { message: "Cancellation failed: no active response found" },
    });
    expect(engine.getSnapshot().agents["agent-codex"]?.state).toBe("listening");
    expect(engine.getSnapshot().agents["agent-codex"]?.error).toBeNull();
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("Gemini Live completes full round-trip on native WS and handles benign cancel-race errors without Error state", async () => {
    installFakeBrowser();
    const { engine, errors, assistantTranscripts } = await createTestEngine();
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Be brief.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");

    // User turn -> enters thinking -> receives modelTurn + turnComplete -> exits thinking to listening
    engine.injectContextUpdate("Say hello in five words.", "agent-gem");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");

    wsGem.emitJson({
      serverContent: {
        modelTurn: { parts: [{ text: "Hello from Gemini Live today." }] },
        turnComplete: true,
      },
    });
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");
    expect(assistantTranscripts.some((t) => t.agentId === "agent-gem" && t.isFinal && t.text.includes("Hello from Gemini Live"))).toBe(true);

    // Benign cancel-race error and interrupted frame must never flip Gemini into Error
    wsGem.emitJson({
      error: { status: "CANCELLED", message: "Cancellation failed: no active response found" },
    });
    wsGem.emitJson({
      serverContent: { interrupted: true },
    });
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");
    expect(engine.getSnapshot().agents["agent-gem"]?.error).toBeNull();
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("Gemini Live sends native AUDIO setup and never calls browser speechSynthesis", async () => {
    installFakeBrowser();
    const { engine, errors, assistantTranscripts } = await createTestEngine();
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-native", "Gemini Live", "gemini"),
      model: "models/antigravity-voice",
      voice: "Zephyr",
    };

    await engine.joinAgent({ agent: gem, instructions: "Be concise.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();

    const setupFrame = wsGem.sent[0] as {
      setup?: {
        model?: string;
        generationConfig?: {
          responseModalities?: string[];
          speechConfig?: { voiceConfig?: { prebuiltVoiceConfig?: { voiceName?: string } } };
        };
      };
    };
    expect(setupFrame.setup?.model).toBe("models/antigravity-voice");
    expect(setupFrame.setup?.generationConfig?.responseModalities).toEqual(["AUDIO"]);
    expect(setupFrame.setup?.generationConfig?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe("Zephyr");

    wsGem.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem-native"]?.state).toBe("listening");

    // Send a user turn over WebSocket (no HTTP fetch fallback)
    engine.injectContextUpdate("Say hello.", "agent-gem-native");
    expect(wsGem.sent.some((m) => Boolean((m as { clientContent?: unknown }).clientContent))).toBe(true);

    // Receive native 24kHz PCM audio + outputTranscription + turnComplete
    wsGem.emitJson({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM_SAMPLE_B64 } }],
        },
        outputTranscription: { text: "Hello from native Gemini Live!" },
        turnComplete: true,
      },
    });

    const ctx = createdContexts[0];
    expect(ctx.bufferSources).toHaveLength(1);
    expect(spokenUtterances).toHaveLength(0);
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem-native" && t.isFinal && t.text === "Hello from native Gemini Live!",
      ),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("bounded Thinking watchdog exits Thinking cleanly if a provider never responds", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine({ thinkingTimeoutMs: 40 });
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    engine.triggerAgent("agent-gem", "Hello?");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");

    await Bun.sleep(70);
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(errors).toHaveLength(0);

    // Also verify helper functions directly
    expect(isBenignCancelRaceError("response_cancel_not_active", "")).toBe(true);
    expect(isBenignCancelRaceError(undefined, "Cancellation failed: no active response found")).toBe(true);
    expect(isBenignCancelRaceError("server_error", "Internal server error")).toBe(false);
    expect(isAlreadyHasActiveResponseError("conversation_already_has_active_response", "")).toBe(true);
    expect(isAlreadyHasActiveResponseError(undefined, "Conversation already has an active response")).toBe(true);
    expect(isAlreadyHasActiveResponseError("response_cancel_not_active", "")).toBe(false);
    expect(joinTranscriptChunks("Hello", "world!")).toBe("Hello world!");
    expect(joinTranscriptChunks("Hello", "!")).toBe("Hello!");

    engine.disconnectAll();
  });

  test("conversation_already_has_active_response keeps hasActiveResponse true so subsequent interrupt sends response.cancel", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    wsGrok.emitJson({
      type: "error",
      error: {
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress",
      },
    });
    expect(errors).toHaveLength(0);
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("listening");

    // Because server confirmed a response IS active, interruptAll must send response.cancel
    engine.interruptAll();
    expect(wsGrok.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("Gemini Live reply after serverContent.interrupted without turnComplete plays audio and emits captions", async () => {
    installFakeBrowser();
    const { engine, assistantTranscripts, errors } = await createTestEngine();
    const gem = makeAgent("agent-gem-int", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Be brief.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    const ctx = createdContexts[0];
    const agentGain = ctx.gains[1];
    expect(agentGain).toBeDefined();

    // First turn starts speaking with audio and live captions
    wsGem.emitJson({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM_SAMPLE_B64 } }],
        },
        outputTranscription: { text: "First reply in progress." },
      },
    });
    expect(ctx.bufferSources).toHaveLength(1);
    expect(engine.getSnapshot().agents["agent-gem-int"]?.state).toBe("speaking");

    // Server confirms barge-in with interrupted: true and does NOT send turnComplete
    wsGem.emitJson({ serverContent: { interrupted: true } });
    expect(ctx.bufferSources[0].stopped).toBe(true);
    expect(engine.getSnapshot().agents["agent-gem-int"]?.state).toBe("listening");
    expect(agentGain.gain.value).toBe(1);

    // Next Gemini Live reply immediately plays audio and emits captions
    wsGem.emitJson({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM_SAMPLE_B64 } }],
        },
        outputTranscription: { text: "Fresh reply after barge-in." },
      },
    });

    expect(ctx.bufferSources).toHaveLength(2);
    expect(agentGain.gain.value).toBe(1);
    expect(engine.getSnapshot().agents["agent-gem-int"]?.state).toBe("speaking");
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem-int" && !t.isFinal && t.text === "Fresh reply after barge-in.",
      ),
    ).toBe(true);

    wsGem.emitJson({ serverContent: { turnComplete: true } });
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem-int" && t.isFinal && t.text === "Fresh reply after barge-in.",
      ),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("PTT press immediately barges in across speaking/thinking agents and release dispatches cleanly without lock deadlocks", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "ptt", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "ptt", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // Agent B is speaking and holding the floor
    wsB.emitJson({ type: "response.created" });
    wsB.emitJson({ type: "response.output_item.added", item: { id: "item-b-1", type: "message", role: "assistant" } });
    wsB.emitJson({ type: "response.output_audio.delta", item_id: "item-b-1", delta: PCM_SAMPLE_B64 });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-b");
    expect(engine.getSnapshot().agents["agent-b"]?.state).toBe("speaking");

    // User presses PTT -> immediately stops playback, truncates + cancels Agent B, clears floor lock
    engine.setPttPressed(true);
    expect(createdContexts[0].bufferSources[0].stopped).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-b"]?.state).toBe("listening");
    expect(wsB.sent.some((m) => m.type === "conversation.item.truncate")).toBe(true);
    expect(wsB.sent.some((m) => m.type === "response.cancel")).toBe(true);

    // User releases PTT -> commits turn ONLY on the authoritative ear (A); idle seat B gets no empty commit
    wsA.sent = [];
    wsB.sent = [];
    engine.setPttPressed(false);
    expect(wsA.sent.map((m) => m.type)).toEqual(["input_audio_buffer.commit", "response.create"]);
    expect(wsB.sent.map((m) => m.type)).toEqual([]);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("thinking");

    engine.disconnectAll();
  });

  test("Open Mic VAD barge-in clears stuck thinking lock on another peer and unlocks follow-up response", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // Agent A is stuck in thinking (no audio playing) while holding speakingAgentId
    wsA.emitJson({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-a");
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("thinking");

    // User speaks and Agent B detects speech_started first -> must barge in and cancel Agent A!
    wsB.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-a"]?.state).toBe("listening");
    expect(wsA.sent.some((m) => m.type === "response.cancel")).toBe(true);

    // User stops speaking -> Agent B can immediately respond without being blocked
    wsB.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsB.emitJson({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-b");
    expect(engine.getSnapshot().agents["agent-b"]?.state).toBe("thinking");

    engine.disconnectAll();
  });

  test("round-table hands off promptly to each peer once per user utterance, survives delayed user transcript, and caps at one round", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const agentA = makeAgent("agent-a", "Alpha", "grok");
    const agentB = makeAgent("agent-b", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // User asks a general question -> Agent A speaks and finishes
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Alpha perspective." });
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);

    // Delayed user transcript arrives during cooldown -> must NOT cancel Agent B's handoff!
    wsB.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "What do you both think about this design?",
    });

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.map((m) => m.type)).toEqual(["conversation.item.create", "response.create"]);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-b");

    // Agent B finishes -> everyone has spoken once this round -> must NOT loop back to Agent A!
    wsA.sent = [];
    wsB.emitJson({ type: "response.output_audio_transcript.done", transcript: "Beta addition." });
    expect(wsA.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsA.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // When the user speaks again, a fresh round opens
    wsA.emitJson({ type: "input_audio_buffer.speech_started" });
    wsA.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsB.sent = [];
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Next round Alpha." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("Gemini Live sends idle keepalive frames and cleanly reconnects after an unexpected post-setup close", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine({
      geminiKeepaliveMs: 40,
      geminiReconnectDelayMs: 30,
    });
    const gem = makeAgent("agent-gem-ka", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Stay connected.", micMode: "ptt", muted: false, roomMode: "round-table" });
    const [ws1] = FakeWebSocket.instances;
    ws1.emitOpen();
    ws1.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem-ka"]?.state).toBe("listening");

    // Wait for idle keepalive frame while PTT is not pressed
    ws1.sent = [];
    await Bun.sleep(90);
    expect(ws1.sent.some((m) => "realtimeInput" in m)).toBe(true);

    // Unexpected post-setup close (e.g. proxy idle drop) -> transitions to reconnecting and reconnects cleanly
    ws1.emitClose(1006, "");
    expect(engine.getSnapshot().agents["agent-gem-ka"]?.state).toBe("reconnecting");
    expect(errors).toHaveLength(0);

    await Bun.sleep(80);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];
    ws2.emitOpen();
    ws2.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem-ka"]?.state).toBe("listening");
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("3-agent round-table (Codex + Grok + Gemini) hands off cleanly into Gemini with user question and 24kHz PCM audio", async () => {
    installFakeBrowser();
    const { engine, assistantTranscripts, errors } = await createTestEngine();
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem", "Gemini Live", "gemini"),
      model: "models/antigravity-voice",
      voice: "Zephyr",
    };

    await engine.joinAgent({ agent: codex, instructions: "Codex", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: grok, instructions: "Grok", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "Gemini", micMode: "open", muted: false, roomMode: "round-table" });

    const dcCodex = FakeRTCPeerConnection.instances[0]!.dc!;
    const [wsGrok, wsGem] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    dcCodex.sent = [];
    wsGrok.sent = [];
    wsGem.sent = [];

    // User asks "How's it going?" -> Codex transcribes and answers first.
    dcCodex.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "How's it going?",
    });
    dcCodex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Doing great, ready to help!" });

    // Gemini receives both the canonical user turn and Codex's reply as silent context (turnComplete: false).
    const gemCtxAfterCodex = wsGem.sent.filter((m) => "clientContent" in m);
    expect(gemCtxAfterCodex).toHaveLength(2);
    expect((gemCtxAfterCodex[0] as { clientContent: { turnComplete: boolean } }).clientContent.turnComplete).toBe(false);
    expect((gemCtxAfterCodex[1] as { clientContent: { turnComplete: boolean } }).clientContent.turnComplete).toBe(false);

    // Grok receives handoff after cooldown and answers second.
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-grok");
    wsGrok.emitJson({ type: "response.output_audio_transcript.done", transcript: "Going smoothly on my end too!" });

    // After cooldown, engine hands the floor to Gemini with turnComplete: true + the user's question.
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-gem");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");

    const gemClientContents = wsGem.sent
      .filter((m) => "clientContent" in m)
      .map((m) => (m as { clientContent: { turns: Array<{ parts: Array<{ text: string }> }>; turnComplete: boolean } }).clientContent);
    expect(gemClientContents).toHaveLength(4);
    expect(gemClientContents[0].turnComplete).toBe(false);
    expect(gemClientContents[1].turnComplete).toBe(false);
    expect(gemClientContents[2].turnComplete).toBe(false);
    expect(gemClientContents[3].turnComplete).toBe(true);
    expect(gemClientContents[3].turns[0].parts[0].text).toContain("How's it going?");

    // Gemini responds with native 24kHz PCM audio + outputTranscription + turnComplete (zero speechSynthesis).
    wsGem.emitJson({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM_SAMPLE_B64 } }],
        },
        outputTranscription: { text: "All systems green from Gemini!" },
        turnComplete: true,
      },
    });

    const ctx = createdContexts[0];
    expect(ctx.bufferSources.length).toBeGreaterThanOrEqual(1);
    expect(spokenUtterances).toHaveLength(0);
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem" && t.isFinal && t.text === "All systems green from Gemini!",
      ),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("3-agent handoff into Gemini recovers cleanly to Listening if Gemini produces zero output within watchdog", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine({ thinkingTimeoutMs: 120 });
    const grok = { ...makeAgent("agent-grok", "Grok Eve", "grok"), toolboxes: ["web", "t3_read", "t3_write"] };
    const gem = { ...makeAgent("agent-gem", "Gemini Live", "gemini"), toolboxes: ["web", "t3_read", "t3_write"] };

    await engine.joinAgent({ agent: grok, instructions: "Grok", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "Gemini", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsGrok, wsGem] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    wsGrok.emitJson({ type: "response.output_audio_transcript.done", transcript: "Over to you Gemini." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 30);
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");

    // Gemini never emits audio or text -> watchdog recovers cleanly to listening.
    await Bun.sleep(140);
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("single circular mic gesture swaps PTT <-> Open Mic on drag-up and toggles mute on Open Mic tap", () => {
    // 1. PTT hold and release without dragging up commits PTT.
    const pttHold = startMicGesture(1, 500, "ptt");
    const pttSmallMove = moveMicGesture(pttHold, 480);
    expect(pttSmallMove.action).toBe("none");
    expect(endMicGesture(pttSmallMove.session, false)).toBe("ptt-end");

    // 2. PTT hold + drag up past threshold swaps to Open Mic and release does not commit PTT.
    const pttDrag = moveMicGesture(pttHold, 500 - MIC_SWAP_DRAG_THRESHOLD_PX);
    expect(pttDrag.action).toBe("swap-to-open");
    expect(pttDrag.session.swapped).toBe(true);
    expect(endMicGesture(pttDrag.session, false)).toBe("none");

    // 3. Open Mic clean tap (or slight jitter < 24px) toggles mute.
    const openTap = startMicGesture(2, 500, "open");
    const openJitter = moveMicGesture(openTap, 490);
    expect(openJitter.action).toBe("none");
    expect(endMicGesture(openJitter.session, false)).toBe("toggle-mute");

    // 4. Open Mic mid-drag cancel (30px up then release) neither swaps nor toggles mute.
    const openAbort = moveMicGesture(openTap, 470);
    expect(openAbort.action).toBe("none");
    expect(endMicGesture(openAbort.session, false)).toBe("none");

    // 5. Open Mic hold + drag up past threshold swaps to PTT and release does not toggle mute.
    const openDrag = moveMicGesture(openTap, 500 - MIC_SWAP_DRAG_THRESHOLD_PX - 4);
    expect(openDrag.action).toBe("swap-to-ptt");
    expect(openDrag.session.swapped).toBe(true);
    expect(endMicGesture(openDrag.session, false)).toBe("none");

    // 6. panel-prefs persists micMode across reloads.
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    };
    const defaults = loadVoicePanelPreferences(fakeStorage);
    expect(defaults.micMode).toBe("open");
    saveVoicePanelPreferences({ ...defaults, micMode: "ptt" }, fakeStorage);
    expect(loadVoicePanelPreferences(fakeStorage).micMode).toBe("ptt");
    backing.set(VOICE_PANEL_PREFS_STORAGE_KEY, JSON.stringify({ micMode: "invalid" }));
    expect(loadVoicePanelPreferences(fakeStorage).micMode).toBe("open");
  });

  test("voice.tsx removes Let them continue button and provides single circular bottom-centre mic control", async () => {
    const source = await Bun.file(new URL("../../apps/web/src/pages/voice.tsx", import.meta.url)).text();
    expect(source).not.toContain("Let them continue");
    expect(source).not.toContain("continueDiscussion");
    expect(source).toContain('data-slot="voice-mic-control"');
    expect(source).toContain('data-slot="voice-mic-button"');
    expect(source).toContain('data-slot="voice-mic-swap-pill"');
    expect(source).toContain('data-slot="voice-muted-speech-pill"');
    expect(source).toContain("Mic is muted — tap to unmute");
    expect(source).toContain("data-mic-mode={micMode}");
    expect(source).not.toContain('data-slot="voice-mic-mode-toggle"');
  });

  test("multi-agent room sets create_response: false on Codex/Grok VAD and sequences Codex -> Grok -> Gemini cleanly without interrupting each other", async () => {
    installFakeBrowser();
    const { engine, assistantTranscripts, errors } = await createTestEngine({ userTurnDispatchDelayMs: 40 });
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem", "Gemini Live", "gemini"),
      model: "models/antigravity-voice",
      voice: "Zephyr",
    };

    await engine.joinAgent({ agent: codex, instructions: "Codex", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: grok, instructions: "Grok", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "Gemini", micMode: "open", muted: false, roomMode: "round-table" });

    const dcCodex = FakeRTCPeerConnection.instances[0]!.dc!;
    const [wsGrok, wsGem] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // Authoritative ear (Codex) gets create_response: false; idle Grok seat gets turn_detection: null (no Grok VAD races).
    const codexSessionUpdates = dcCodex.sent.filter((m) => m.type === "session.update");
    const lastCodexUpdate = codexSessionUpdates[codexSessionUpdates.length - 1] as {
      session: { audio: { input: { turn_detection: { create_response?: boolean } } } };
    };
    expect(lastCodexUpdate.session.audio.input.turn_detection.create_response).toBe(false);

    const grokSessionUpdates = wsGrok.sent.filter((m) => m.type === "session.update");
    const lastGrokUpdate = grokSessionUpdates[grokSessionUpdates.length - 1] as {
      session: { turn_detection: unknown };
    };
    expect(lastGrokUpdate.session.turn_detection).toBeNull();

    // Gemini setup must include configured agentName so StreamVoice knows its name.
    const gemSetup = wsGem.sent[0] as { setup?: { agentName?: string } };
    expect(gemSetup.setup?.agentName).toBe("Gemini Live");

    dcCodex.sent = [];
    wsGrok.sent = [];
    wsGem.sent = [];

    // User speaks and stops -> coordinator dispatches Speaker 1 (Codex) ONLY.
    dcCodex.emitJson({ type: "input_audio_buffer.speech_started" });
    dcCodex.emitJson({ type: "input_audio_buffer.speech_stopped" });
    dcCodex.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Everyone, what do you think about shipping today?",
    });

    // Speaker 1 (Codex) triggered immediately; Grok and Gemini receive silent canonical text context (not triggered yet).
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-codex");
    expect(dcCodex.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    expect(wsGrok.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(
      wsGem.sent.filter(
        (m) => "clientContent" in m && (m as { clientContent: { turnComplete: boolean } }).clientContent.turnComplete,
      ),
    ).toHaveLength(0);

    // Unsolicited audio/transcript from Gemini while Codex holds the floor must be suppressed.
    wsGem.emitJson({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: PCM_SAMPLE_B64 } }],
        },
        outputTranscription: { text: "Unsolicited Gemini barge" },
      },
    });
    expect(assistantTranscripts.some((t) => t.agentId === "agent-gem")).toBe(false);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-codex");

    // Codex finishes BOTH transcript and response.done -> hands off cleanly to Speaker 2 (Grok).
    dcCodex.emitJson({ type: "response.created" });
    dcCodex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Codex says ship it." });
    // Still waiting for response.done before advancing!
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-codex");
    dcCodex.emitJson({ type: "response.done" });

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-grok");
    expect(wsGrok.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    // Grok finishes -> hands off cleanly to Speaker 3 (Gemini).
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.output_audio_transcript.done", transcript: "Grok agrees." });
    wsGrok.emitJson({ type: "response.done" });

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-gem");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("Thinking watchdog on stalled Speaker 2 resets it to listening and advances queue to Speaker 3", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine({ thinkingTimeoutMs: 150 });
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: codex, instructions: "C", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: grok, instructions: "R", micMode: "open", muted: false, roomMode: "round-table" });

    const dcCodex = FakeRTCPeerConnection.instances[0]!.dc!;
    const [wsGem, wsGrok] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    wsGrok.emitOpen();
    wsGrok.sent = [];

    // Speaker 1 (Codex) finishes -> hands off to Speaker 2 (Gemini).
    dcCodex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Codex done." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 30);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-gem");
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("thinking");

    // Gemini stalls past watchdog -> resets to listening AND schedules Speaker 3 (Grok)!
    await Bun.sleep(160);
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("listening");

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 30);
    expect(engine.getSnapshot().speakingAgentId).toBe("agent-grok");
    expect(wsGrok.sent.some((m) => m.type === "response.create")).toBe(true);

    engine.disconnectAll();
  });

  test("buildThreadContextPrompt explicitly instructs every agent to use its configured name and lists peers", () => {
    const agents = createDefaultAgents();
    const prompt = buildThreadContextPrompt({
      activeAgent: agents[1],
      allAgents: agents,
      roomMode: "round-table",
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(prompt).toContain(
      "Your name in this room is Gemini Live. Always identify yourself as Gemini Live (never call yourself Antigravity, ChatGPT, or another default name).",
    );
    expect(prompt).toContain("Other participants in this room:");
    expect(prompt).toContain("Grok Eve");
    expect(prompt).toContain("Codex Voice");
  });

  test("deduplicates 3-provider user transcripts into ONE live streaming You bubble per spoken turn", async () => {
    installFakeBrowser();
    const { engine, userTranscriptEvents } = await createTestEngine({ userTurnDispatchDelayMs: 500 });
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");
    const grok = { ...makeAgent("agent-grok", "Grok Eve", "grok"), toolboxes: ["web", "t3_read", "t3_write"] };
    const gem = { ...makeAgent("agent-gem", "Gemini Live", "gemini"), toolboxes: ["web", "t3_read", "t3_write"] };

    await engine.joinAgent({ agent: codex, instructions: "C", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "M", micMode: "open", muted: false, roomMode: "round-table" });

    const dcCodex = FakeRTCPeerConnection.instances[0]!.dc!;
    const [wsGrok, wsGem] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // User starts speaking once -> multiple providers emit speech_started, streaming deltas, and slightly different finals.
    dcCodex.emitJson({ type: "input_audio_buffer.speech_started" });
    wsGrok.emitJson({ type: "input_audio_buffer.speech_started" });

    dcCodex.emitJson({ type: "conversation.item.input_audio_transcription.delta", delta: "How is " });
    dcCodex.emitJson({ type: "conversation.item.input_audio_transcription.delta", delta: "the build" });
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "How is the build going" } } });
    wsGrok.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "How is the build going",
    });
    dcCodex.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "How is the build going today?",
    });

    // Apply all emitted events through upsertUserTranscriptItem just like voice.tsx does.
    let feed: VoiceTranscriptItem[] = [];
    for (const ev of userTranscriptEvents) {
      feed = upsertUserTranscriptItem(feed, ev.turnId!, ev.text, {
        speakerId: ev.speaker?.speakerId,
        speakerLabel: ev.speaker?.speakerLabel,
        speakerColor: ev.speaker?.speakerColor,
      });
    }

    // Exactly ONE You bubble with the cleanest/longest transcript, speaker metadata intact, and live interim updates before final.
    expect(feed).toHaveLength(1);
    expect(feed[0].role).toBe("user");
    expect(feed[0].text).toBe("How is the build going today?");
    expect(feed[0].speakerId).toBe("speaker-1");
    expect(feed[0].speakerLabel).toBe("You");
    expect(typeof feed[0].speakerColor).toBe("string");
    expect(userTranscriptEvents.some((e) => e.isFinal === false)).toBe(true);
    expect(new Set(userTranscriptEvents.map((e) => e.turnId)).size).toBe(1);

    engine.disconnectAll();
  });

  test("auto-unmutes when starting a new call from 0 active agents", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    // Simulate user previously muted before starting a new call.
    engine.setMuted(true);
    expect(engine.isMuted()).toBe(true);

    // Starting a new call (0 -> 1 agent) must force muted = false.
    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: true, roomMode: "direct" });
    expect(engine.isMuted()).toBe(false);

    // Muting during an active call and adding a 2nd agent preserves mute state.
    engine.setMuted(true);
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");
    await engine.joinAgent({ agent: gem, instructions: "M", micMode: "open", muted: true, roomMode: "round-table" });
    expect(engine.isMuted()).toBe(true);

    engine.disconnectAll();
  });

  test("muted-speech detector fires after sustained speech RMS while sending zero audio bytes, and auto-dismisses on unmute or silence", async () => {
    installFakeBrowser();
    const { engine, mutedSpeechEvents } = await createTestEngine({
      mutedSpeechSustainMs: 40,
      mutedSpeechDismissMs: 80,
      mutedSpeechPollMs: 15,
    });
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    // Mute mic in Open Mic mode during active call.
    engine.setMuted(true);
    const ctx = createdContexts[0]!;
    const inputAnalyser = ctx.analysers[0]!;

    // Simulate sustained speech energy above RMS threshold while muted.
    inputAnalyser.sampleByte = 190;
    await Bun.sleep(90);
    expect(mutedSpeechEvents).toContain(true);
    // Zero audio bytes sent to Grok while muted!
    expect(wsGrok.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(0);

    // Return to silence -> auto-dismisses after silence threshold.
    inputAnalyser.sampleByte = 128;
    await Bun.sleep(130);
    expect(mutedSpeechEvents[mutedSpeechEvents.length - 1]).toBe(false);

    // Trigger again and immediately unmute -> immediately dismisses.
    inputAnalyser.sampleByte = 190;
    await Bun.sleep(90);
    expect(mutedSpeechEvents[mutedSpeechEvents.length - 1]).toBe(true);
    engine.setMuted(false);
    expect(mutedSpeechEvents[mutedSpeechEvents.length - 1]).toBe(false);

    engine.disconnectAll();
  });

  test("VoiceChatFeed auto-scroll threshold pauses when user scrolls up >80px and resumes near bottom", async () => {
    expect(AUTO_SCROLL_THRESHOLD_PX).toBe(80);
    expect(isNearFeedBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);
    expect(isNearFeedBottom({ scrollHeight: 1000, scrollTop: 520, clientHeight: 400 })).toBe(true);
    expect(isNearFeedBottom({ scrollHeight: 1000, scrollTop: 519, clientHeight: 400 })).toBe(false);
    expect(isNearFeedBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 })).toBe(false);

    const feedSrc = await Bun.file(
      new URL("../../apps/web/src/features/voice/VoiceChatFeed.tsx", import.meta.url),
    ).text();
    expect(feedSrc).toContain("isNearFeedBottom");
    expect(feedSrc).toContain("createFeedAutoScrollController");
    expect(feedSrc).toContain('behavior: "smooth"');
    expect(feedSrc).toContain("lastItemText");
    expect(feedSrc).toContain('data-slot="voice-chat-jump-latest"');
  });

  test("createFeedAutoScrollController stays unpinned when user scrolls up during streaming and re-pins at bottom", () => {
    expect(CHAT_FEED_PIN_THRESHOLD_PX).toBe(48);
    const ctrl = createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX);
    expect(ctrl.isPinnedToBottom()).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);

    // Programmatic scroll to bottom at initial height 1000, viewport 400 (scrollTop = 600)
    ctrl.noteProgrammaticScroll(600);
    expect(ctrl.onScroll({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);

    // User scrolls up slightly (only 20px, still within 48px of bottom) -> scrollTop decreasing must immediately unpin
    expect(ctrl.onScroll({ scrollHeight: 1000, scrollTop: 580, clientHeight: 400 })).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Streaming chunks arrive and grow scrollHeight while scrollTop stays at 580 -> stays unpinned
    expect(ctrl.onScroll({ scrollHeight: 1120, scrollTop: 580, clientHeight: 400 })).toBe(false);
    expect(ctrl.onScroll({ scrollHeight: 1300, scrollTop: 580, clientHeight: 400 })).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // User scrolls back down within 48px of bottom (1300 - 860 - 400 = 40 <= 48) -> re-pins
    expect(ctrl.onScroll({ scrollHeight: 1300, scrollTop: 860, clientHeight: 400 })).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);

    // Upward wheel intent immediately unpins even before a scroll event fires
    expect(ctrl.onWheel(-24)).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Clicking "Jump to latest" re-pins and stays pinned through intermediate downward scroll frames
    expect(ctrl.startJumpToLatest()).toBe(true);
    expect(ctrl.onScroll({ scrollHeight: 1600, scrollTop: 950, clientHeight: 400 })).toBe(true);
    expect(ctrl.onScroll({ scrollHeight: 1600, scrollTop: 1180, clientHeight: 400 })).toBe(true);

    // Touch drag downward (scrolling content upward) immediately unpins
    ctrl.onTouchStart(200);
    expect(ctrl.onTouchMove(220)).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);
  });

  test("createFeedAutoScrollController stays pinned on layout shrink clamping at the bottom", () => {
    const ctrl = createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX);
    ctrl.noteProgrammaticScroll(600);
    expect(ctrl.onScroll({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);

    // Layout shrinks (e.g. panel widens, interrupted turn collapses, or mobile keyboard closes)
    // and the browser clamps scrollTop downward while remaining at distanceFromBottom === 0.
    expect(ctrl.onScroll({ scrollHeight: 920, scrollTop: 520, clientHeight: 400 })).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);
    expect(ctrl.isPinnedToBottom()).toBe(true);

    // Even sub-pixel clamping within 1px of bottom stays pinned.
    expect(ctrl.onScroll({ scrollHeight: 900, scrollTop: 499.4, clientHeight: 400 })).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);
  });

  test("createFeedAutoScrollController keeps upward unpin on stale programmatic scroll and small streaming deltas until downward scroll", () => {
    const ctrl = createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX);
    ctrl.noteProgrammaticScroll(600);
    expect(ctrl.onScroll({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);

    // Upward wheel unpins immediately.
    expect(ctrl.onWheel(-20, true)).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Stale programmatic scroll event with unchanged scrollTop at bottom must NOT re-pin.
    expect(ctrl.onScroll({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Small streaming growth keeping distanceFromBottom within 48px with unchanged scrollTop must NOT re-pin.
    expect(ctrl.onScroll({ scrollHeight: 1024, scrollTop: 600, clientHeight: 400 })).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Active downward scroll into nearBottom re-pins.
    expect(ctrl.onScroll({ scrollHeight: 1024, scrollTop: 620, clientHeight: 400 })).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);
  });

  test("createFeedAutoScrollController ignores wheel/touch on non-scrollable feeds and resets to pinned when cleared", async () => {
    expect(isFeedScrollable({ scrollHeight: 400, clientHeight: 400 })).toBe(false);
    expect(isFeedScrollable({ scrollHeight: 401, clientHeight: 400 })).toBe(false);
    expect(isFeedScrollable({ scrollHeight: 402, clientHeight: 400 })).toBe(true);

    const ctrl = createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX);
    const scrollable = isFeedScrollable({ scrollHeight: 320, clientHeight: 400 });
    expect(scrollable).toBe(false);

    // Upward wheel and downward finger drag on non-scrollable feed stay pinned.
    expect(ctrl.onWheel(-40, scrollable)).toBe(true);
    ctrl.onTouchStart(200);
    expect(ctrl.onTouchMove(260, scrollable)).toBe(true);
    ctrl.onTouchEnd();
    expect(ctrl.shouldAutoScroll()).toBe(true);

    // Unpin on a scrollable feed, then reset as when clearing the transcript (items.length === 0).
    expect(ctrl.onWheel(-40, true)).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);
    expect(ctrl.reset()).toBe(true);
    expect(ctrl.isPinnedToBottom()).toBe(true);
    expect(ctrl.shouldAutoScroll()).toBe(true);

    const feedSrc = await Bun.file(
      new URL("../../apps/web/src/features/voice/VoiceChatFeed.tsx", import.meta.url),
    ).text();
    expect(feedSrc).toContain("isFeedScrollable(parent)");
    expect(feedSrc).toContain("controller.reset()");
    expect(feedSrc).toContain("h-0 overflow-visible");
    expect(feedSrc).toContain('"touchend"');
    expect(feedSrc).toContain('"touchcancel"');
  });

  test("createFeedAutoScrollController accumulates slow 1px multi-frame touch drags and clears anchor on touch end", () => {
    const ctrl = createFeedAutoScrollController(CHAT_FEED_PIN_THRESHOLD_PX);

    // Dragging finger upward first advances the anchor upward, then slow 1px frames downward accumulate to unpin.
    ctrl.onTouchStart(200);
    expect(ctrl.onTouchMove(195, true)).toBe(true);
    expect(ctrl.onTouchMove(196, true)).toBe(true);
    expect(ctrl.onTouchMove(197, true)).toBe(true);
    expect(ctrl.onTouchMove(198, true)).toBe(false);
    expect(ctrl.shouldAutoScroll()).toBe(false);

    // Ending touch clears the anchor so a fresh gesture starts cleanly.
    ctrl.onTouchEnd();
    ctrl.reset();
    expect(ctrl.onTouchMove(300, true)).toBe(true);
    expect(ctrl.onTouchMove(301, true)).toBe(true);
    expect(ctrl.onTouchMove(302, true)).toBe(true);
    expect(ctrl.onTouchMove(303, true)).toBe(false);
    ctrl.onTouchEnd();
  });

  test("live caption highlight uses color-only styling with zero font-weight, size, or padding shifts", async () => {
    const source = await Bun.file(new URL("../../apps/web/src/pages/voice.tsx", import.meta.url)).text();
    const spokenMatch = source.match(/data-slot="voice-caption-spoken"[^>]*>/);
    const activeMatch = source.match(/data-slot="voice-caption-active"[^>]*>/);
    const upcomingMatch = source.match(/data-slot="voice-caption-upcoming"[^>]*>/);
    expect(spokenMatch).not.toBeNull();
    expect(activeMatch).not.toBeNull();
    expect(upcomingMatch).not.toBeNull();
    for (const tag of [spokenMatch![0], activeMatch![0], upcomingMatch![0]]) {
      expect(tag).not.toContain("font-bold");
      expect(tag).not.toContain("font-semibold");
      expect(tag).not.toContain("px-");
      expect(tag).not.toContain("py-");
      expect(tag).not.toContain("rounded-");
      expect(tag).not.toContain("border");
      expect(tag).not.toContain("backgroundColor");
      expect(tag).not.toContain("boxShadow");
    }
    expect(spokenMatch![0]).toContain("text-white");
    expect(activeMatch![0]).toContain("text-white");
    expect(upcomingMatch![0]).toContain("text-zinc-400");
  });

  test("never auto-selects a T3 thread on load and never injects unsolicited T3 polling updates into voice agents", async () => {
    const sampleThreads = [{ id: "thread-1" }, { id: "thread-2" }];
    // Default empty selection stays unlinked even when threads load.
    expect(resolveSelectedThreadId("", sampleThreads)).toBe("");
    expect(resolveSelectedThreadId(undefined, sampleThreads)).toBe("");
    // Explicit user choice is honoured when present in the loaded list.
    expect(resolveSelectedThreadId("thread-2", sampleThreads)).toBe("thread-2");
    // Stale selection clears back to unlinked rather than falling back to threads[0].
    expect(resolveSelectedThreadId("deleted-thread", sampleThreads)).toBe("");

    // Without an explicitly linked thread, buildThreadContextPrompt leaks zero T3 thread content.
    const agents = createDefaultAgents();
    const unlinkedPrompt = buildThreadContextPrompt({
      activeAgent: agents[0],
      allAgents: agents,
      roomMode: "round-table",
      thread: null,
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(unlinkedPrompt).not.toContain("Linked T3 Code thread:");
    expect(unlinkedPrompt).not.toContain("Recent T3 Code thread messages:");

    // voice.tsx must never auto-select threads[0] or inject unsolicited T3 updates on poll.
    const source = await Bun.file(new URL("../../apps/web/src/pages/voice.tsx", import.meta.url)).text();
    expect(source).toContain("resolveSelectedThreadId");
    expect(source).toContain("No T3 thread linked");
    expect(source).not.toContain("threads[0]?.id");
    expect(source).not.toContain("formatT3DeltaUpdate");
    expect(source).not.toContain("injectContextUpdate");
  });

  test("VoiceRoomEngine classifies distinct human speakers per turn and resets clusters on disconnectAll", async () => {
    installFakeBrowser();
    const { engine, userTranscriptEvents } = await createTestEngine();

    const agent = makeAgent("agent-diar", "Grok Eve", "grok");
    await engine.joinAgent({ agent, instructions: "Help.", micMode: "open", muted: false, roomMode: "direct" });
    const [ws] = FakeWebSocket.instances;
    ws.emitOpen();

    const makeTone = (f0Hz: number, formants: [number, number, number]) => {
      const len = 8_000;
      const buf = new Int16Array(len);
      for (let i = 0; i < len; i++) {
        const t = i / 16_000;
        let s = 0;
        for (let h = 1; h <= 18; h++) {
          const f = h * f0Hz;
          const r1 = Math.exp(-0.5 * Math.pow((f - formants[0]) / 140, 2));
          const r2 = 0.7 * Math.exp(-0.5 * Math.pow((f - formants[1]) / 220, 2));
          const r3 = 0.4 * Math.exp(-0.5 * Math.pow((f - formants[2]) / 320, 2));
          s += (1 / Math.pow(h, 0.75)) * (0.2 + r1 + r2 + r3) * Math.sin(2 * Math.PI * f * t);
        }
        buf[i] = Math.max(-0x8000, Math.min(0x7fff, Math.round(s * 5000)));
      }
      return buf;
    };

    // Speaker 1 speaks
    engine.feedSpeakerAudio(makeTone(114, [480, 1250, 2350]));
    ws.emitJson({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello from person one" });

    // Speaker 2 speaks
    engine.feedSpeakerAudio(makeTone(235, [820, 2250, 3450]));
    ws.emitJson({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello from person two" });

    expect(userTranscriptEvents).toHaveLength(2);
    expect(userTranscriptEvents[0].speaker?.speakerId).toBe("speaker-1");
    expect(userTranscriptEvents[0].speaker?.speakerLabel).toBe("You");
    expect(userTranscriptEvents[1].speaker?.speakerId).toBe("speaker-2");
    expect(userTranscriptEvents[1].speaker?.speakerLabel).toBe("Speaker 2");
    expect(userTranscriptEvents[1].speaker?.speakerColor).not.toBe(userTranscriptEvents[0].speaker?.speakerColor);
    expect(engine.getEnrolledSpeakers()).toHaveLength(2);

    // Ending the call resets speaker clusters cleanly
    engine.disconnectAll();
    expect(engine.getEnrolledSpeakers()).toHaveLength(0);
  });

  test("connectGrokWebSocket preserves non-default Grok voices in session.update", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    const grokRex: VoiceAgentSlot = {
      ...makeAgent("agent-grok-rex", "Grok Rex", "grok"),
      voice: "Rex",
    };

    await engine.joinAgent({
      agent: grokRex,
      instructions: "Speak as Rex.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const [ws] = FakeWebSocket.instances;
    expect(ws).toBeDefined();
    ws.emitOpen();

    const sessionUpdate = ws.sent.find((msg) => msg.type === "session.update") as
      | { type: string; session?: { voice?: string } }
      | undefined;
    expect(sessionUpdate?.session?.voice).toBe("Rex");

    engine.disconnectAll();
  });

  test("sendUserTextMessage delivers typed chat directly to joined voice agents without any linked T3 thread", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    const grok = makeAgent("agent-grok-txt", "Grok Eve", "grok");
    const gem = makeAgent("agent-gem-txt", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: grok, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsGrok, wsGem] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    wsGrok.sent = [];
    wsGem.sent = [];

    // Addressing Gemini by name routes primary response to Gemini while sharing text context with Grok
    const sent = engine.sendUserTextMessage("Gemini Live, check the build logs", grok.id);
    expect(sent).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe(gem.id);
    expect(engine.getSnapshot().agents[gem.id]?.state).toBe("thinking");
    expect(
      wsGem.sent.some((m) => {
        const cc = m.clientContent as { turnComplete?: boolean; turns?: Array<{ parts?: Array<{ text?: string }> }> } | undefined;
        return cc?.turnComplete === true && cc.turns?.[0]?.parts?.[0]?.text === "Gemini Live, check the build logs";
      }),
    ).toBe(true);
    expect(
      wsGrok.sent.some((m) => m.type === "conversation.item.create"),
    ).toBe(true);
    expect(
      wsGrok.sent.some((m) => m.type === "response.create"),
    ).toBe(false);

    engine.disconnectAll();
  });

  test("sendUserTextMessage returns false when zero agents are joined or text is empty", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    expect(engine.sendUserTextMessage("Hello anyone?")).toBe(false);
    expect(engine.sendUserTextMessage("   ")).toBe(false);

    engine.disconnectAll();
  });

  test("sendUserTextMessage works on Codex WebRTC and interrupts an active non-selected speaker", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    const grok = makeAgent("agent-grok-floor", "Grok Eve", "grok");
    const codex = makeAgent("agent-codex-floor", "Codex Voice", "codex");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: codex, instructions: "C", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsGrok] = FakeWebSocket.instances;
    const [pcCodex] = FakeRTCPeerConnection.instances;
    wsGrok.emitOpen();
    pcCodex.dc?.emitOpen();
    wsGrok.sent = [];
    if (pcCodex.dc) pcCodex.dc.sent = [];

    // Grok is actively speaking with queued playback and an active response
    wsGrok.emitJson({ type: "response.created" });
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(engine.getSnapshot().agents[grok.id]?.state).toBe("speaking");
    const ctx = createdContexts[0];
    expect(ctx.bufferSources.length).toBeGreaterThan(0);

    // User sends text message addressing Codex -> interrupts Grok and triggers Codex over WebRTC data channel
    const sent = engine.sendUserTextMessage("Codex Voice, summarize the diff");
    expect(sent).toBe(true);

    const snap = engine.getSnapshot();
    expect(snap.speakingAgentId).toBe(codex.id);
    expect(snap.agents[codex.id]?.state).toBe("thinking");
    expect(snap.agents[grok.id]?.state).toBe("listening");

    // Grok received response.cancel and silent context (no response.create), and active audio source was stopped
    expect(ctx.bufferSources[0].stopped).toBe(true);
    expect(wsGrok.sent.some((m) => m.type === "response.cancel")).toBe(true);
    expect(wsGrok.sent.some((m) => m.type === "conversation.item.create")).toBe(true);
    expect(wsGrok.sent.some((m) => m.type === "response.create")).toBe(false);

    // Codex WebRTC data channel received both conversation.item.create and response.create
    const codexSent = pcCodex.dc?.sent ?? [];
    expect(codexSent.some((m) => m.type === "conversation.item.create")).toBe(true);
    expect(codexSent.some((m) => m.type === "response.create")).toBe(true);

    engine.disconnectAll();
  });

  test("sendUserTextMessage resets spokenInCurrentRound so a second consecutive round-table turn advances to peers", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    const agentA = makeAgent("agent-a-rt", "Alpha", "grok");
    const agentB = makeAgent("agent-b-rt", "Beta", "grok");

    await engine.joinAgent({ agent: agentA, instructions: "A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: agentB, instructions: "B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.sent = [];
    wsB.sent = [];

    // Round 1: user texts Alpha -> Alpha finishes -> Beta gets triggered after cooldown -> Beta finishes
    expect(engine.sendUserTextMessage("First topic", agentA.id)).toBe(true);
    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Alpha round 1." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.some((m) => m.type === "response.create")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe(agentB.id);
    wsB.emitJson({ type: "response.output_audio_transcript.done", transcript: "Beta round 1." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);

    // Round 2: user texts everyone -> spokenInCurrentRound must be reset so Beta gets triggered again
    wsA.sent = [];
    wsB.sent = [];
    expect(engine.sendUserTextMessage("Everyone, second topic", agentA.id)).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe(agentA.id);
    expect(wsB.sent.some((m) => m.type === "response.create")).toBe(false);

    wsA.emitJson({ type: "response.output_audio_transcript.done", transcript: "Alpha round 2." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsB.sent.some((m) => m.type === "response.create")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe(agentB.id);

    engine.disconnectAll();
  });

  test("voice tools accept project names via create_thread / create_t3_thread and voice.tsx keeps voice composer independent of T3 thread", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const createCalls: Array<{ projectId: string; title: string; prompt?: string; environmentId?: string }> = [];
    const listProjectsCalls: Array<{ environmentId?: string }> = [];

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onToolSendToThread: async () => ({ ok: true, detail: "Sent" }),
        onToolCreateThread: async (_agentId, opts) => {
          createCalls.push(opts);
          return {
            ok: true,
            thread: { id: "thr-created-1", title: opts.title, projectId: "proj-1", environmentId: opts.environmentId },
            detail: `Created T3 thread "${opts.title}"`,
          };
        },
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body) => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            url: "wss://voice.example.com/ws",
            token: "SYNTHETIC_FIXTURE_tok",
            app: body.app ?? "voice-app",
            model: body.model ?? "grok-voice",
            voice: body.voice ?? "Eve",
            expiresIn: 60,
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "voice-app", model: "gpt-realtime", voice: "marin" }),
        getVoiceT3Projects: async (params) => {
          listProjectsCalls.push(params ?? {});
          return {
            configured: true,
            projects: [{ id: "proj-1", name: "AiSwitcher", repo: "ExampleOrg/AiSwitcher", environmentId: "env-1" }],
          };
        },
      },
    );

    const grok = { ...makeAgent("agent-grok-tools", "Grok Eve", "grok"), toolboxes: ["web", "t3_read", "t3_write"] };
    await engine.joinAgent({ agent: grok, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGrok] = FakeWebSocket.instances;
    wsGrok.emitOpen();
    wsGrok.sent = [];

    // 1. list_t3_projects alias works alongside list_projects
    wsGrok.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-list-proj",
      name: "list_t3_projects",
      arguments: JSON.stringify({}),
    });
    await Bun.sleep(10);
    expect(listProjectsCalls).toHaveLength(1);

    // 2. create_t3_thread with project name (via `project` alias) works without requiring a raw UUID
    wsGrok.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-create-thr",
      name: "create_t3_thread",
      arguments: JSON.stringify({ project: "ExampleOrg/AiSwitcher", title: "Ship voice fix" }),
    });
    await Bun.sleep(10);
    expect(createCalls).toEqual([
      {
        projectId: "ExampleOrg/AiSwitcher",
        title: "Ship voice fix",
        prompt: undefined,
        environmentId: undefined,
      },
    ]);

    // 3. Verify voice.tsx wires the voice chat panel composer to handleVoiceChatSubmit without T3 gating
    const voicePageSource = await Bun.file(new URL("../../apps/web/src/pages/voice.tsx", import.meta.url)).text();
    expect(voicePageSource).toContain("onSubmit={handleVoiceChatSubmit}");
    expect(voicePageSource).toContain('aria-label="Send message to voice room"');

    // 4. Verify buildThreadContextPrompt tells agents never to ask the user for a raw project ID
    const prompt = buildThreadContextPrompt({
      activeAgent: grok,
      allAgents: [grok],
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(prompt).toContain("never ask the user for a raw project ID");

    engine.disconnectAll();
  });

  test("VoiceRoomEngine omits legacy agent.app when calling createVoiceSession and VoiceCallModal removes the gateway app picker", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const createSessionCalls: Array<Record<string, unknown>> = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onToolSendToThread: async () => ({ ok: true, detail: "Sent" }),
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body) => {
          createSessionCalls.push(body as unknown as Record<string, unknown>);
          return {
            session: {
              provider: body.provider,
              transport: "websocket" as const,
              model: body.model ?? "grok-voice-realtime",
              voice: body.voice ?? "Eve",
              app: "ais-voice-grok",
              url: "wss://gw.example.com/gateway/ais-voice-grok/xai/v1/realtime",
              token: "tok-SYNTHETIC_FIXTURE",
              expiresIn: 60,
            },
          };
        },
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "ais-voice-codex", model: "gpt-realtime-1.5", voice: "alloy" }),
      },
    );

    const legacyAgent: VoiceAgentSlot = {
      ...makeAgent("agent-grok-legacy", "Legacy Grok", "grok"),
      app: "agents-grok",
    };

    await engine.joinAgent({
      agent: legacyAgent,
      instructions: "Test",
      micMode: "open",
      muted: true,
      roomMode: "round-table",
    });

    expect(createSessionCalls).toHaveLength(1);
    expect(createSessionCalls[0]).toEqual({
      provider: "grok",
      model: legacyAgent.model,
      voice: legacyAgent.voice,
    });
    expect("app" in createSessionCalls[0]!).toBe(false);
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(1);

    const modalSource = await Bun.file(
      new URL("../../apps/web/src/features/voice/VoiceCallModal.tsx", import.meta.url),
    ).text();
    expect(modalSource).not.toContain("Gateway app (optional)");
    expect(modalSource).not.toContain("call-new-app");

    engine.disconnectAll();
  });
});
