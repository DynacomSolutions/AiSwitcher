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

  test("sendUserTextMessage returns false when zero agents are joined or text is empty", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();

    expect(engine.sendUserTextMessage("Hello anyone?")).toBe(false);
    expect(engine.sendUserTextMessage("   ")).toBe(false);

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
    expect(FakeWebSocket.instances).toHaveLength(0);

    const modalSource = await Bun.file(
      new URL("../../apps/web/src/features/voice/VoiceCallModal.tsx", import.meta.url),
    ).text();
    expect(modalSource).not.toContain("Gateway app (optional)");
    expect(modalSource).not.toContain("call-new-app");

    engine.disconnectAll();
  });

  test("Grok OAuth WebSocket voice fails closed without opening any WebSocket", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");

    await engine.joinAgent({ agent: grok, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("error");
    expect(errors.some((e) => e.agentId === "agent-grok" && /disabled|OAuth/i.test(e.message))).toBe(true);
    engine.disconnectAll();
  });

  test("Gemini Live OAuth WebSocket voice fails closed without opening any WebSocket", async () => {
    installFakeBrowser();
    const { engine, errors } = await createTestEngine();
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");

    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(engine.getSnapshot().agents["agent-gem"]?.state).toBe("error");
    expect(errors.some((e) => e.agentId === "agent-gem" && /disabled|OAuth/i.test(e.message))).toBe(true);
    engine.disconnectAll();
  });
});
