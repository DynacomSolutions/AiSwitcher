import { afterEach, describe, expect, test } from "bun:test";
import {
  appendGeminiHistoryTurn,
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildThreadContextPrompt,
  CALM_SERVER_VAD,
  computeCaptionHighlight,
  createDefaultAgents,
  deriveGeminiStreamUrl,
  findMentionedAgent,
  isAlreadyHasActiveResponseError,
  isBenignCancelRaceError,
  joinTranscriptChunks,
  ROUND_TABLE_COOLDOWN_MS,
  SEND_TO_THREAD_TOOL,
  truncateTranscriptAtSpokenPosition,
  VOICE_T3_TOOLS,
  type GeminiContentTurn,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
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
  injectContextUpdate(text: string, preferredAgentId?: string): void;
  setPttPressed(pressed: boolean): void;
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
  onUserTranscript: (text: string) => void;
  onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => void;
  onPlaybackProgress?: (progress: VoicePlaybackProgressLike) => void;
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
    expect(rtPrompt).toContain("[AgentName]:");
    expect(rtPrompt).toContain("Round-table");
    expect(rtPrompt).toContain("NEVER ask another voice agent to execute tasks");
    expect(rtPrompt).toContain("NEVER call send_to_thread or create_thread");
    expect(VOICE_T3_TOOLS.map((t) => t.name)).toEqual([
      "list_projects",
      "list_threads",
      "read_thread",
      "create_thread",
      "send_to_thread",
    ]);
    expect(SEND_TO_THREAD_TOOL.parameters.required).toEqual(["message"]);
    expect(CALM_SERVER_VAD.silence_duration_ms).toBeGreaterThanOrEqual(900);
    expect(CALM_SERVER_VAD.interrupt_response).toBe(true);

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

  createAnalyser(): Record<string, unknown> {
    return {
      fftSize: 256,
      smoothingTimeConstant: 0.75,
      connect: () => undefined,
      disconnect: () => undefined,
      getByteTimeDomainData: (arr: Uint8Array) => arr.fill(128),
    };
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
        onUserTranscript: (text) => userTranscripts.push(text),
        onAssistantTranscript: (agentId, text, isFinal) => assistantTranscripts.push({ agentId, text, isFinal }),
        onPlaybackProgress: (progress) => progressEvents.push(progress),
        onAssistantInterrupted: (agentId, truncatedText, spokenCharIndex, alreadyFinalized) =>
          interruptedEvents.push({ agentId, truncatedText, spokenCharIndex, alreadyFinalized }),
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

    // Verify calmer VAD settings with barge-in enabled were sent
    const setupA = wsA.sent[0] as { session: { turn_detection: { silence_duration_ms: number; interrupt_response: boolean } } };
    expect(setupA.session.turn_detection.silence_duration_ms).toBeGreaterThanOrEqual(900);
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

    // Explicit Interrupt restores mic forwarding to peer B
    engine.interruptAll();
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsB.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(1);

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

  test("gates WebRTC micTrack during peer playback and restores on source end, triggerAgent, injectContextUpdate, and teardown", async () => {
    installFakeBrowser();
    const { engine } = await createTestEngine();
    const grok = makeAgent("agent-grok", "Grok Eve", "grok");
    const codex = makeAgent("agent-codex", "Codex Voice", "codex");

    await engine.joinAgent({ agent: grok, instructions: "G", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: codex, instructions: "C", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsGrok] = FakeWebSocket.instances;
    const [pcCodex] = FakeRTCPeerConnection.instances;
    wsGrok.emitOpen();
    pcCodex.dc?.emitOpen();

    const codexTrack = pcCodex.addedTracks[0];
    expect(codexTrack).toBeDefined();
    expect(codexTrack.enabled).toBe(true);

    const ctx = createdContexts[0];

    // 1. Grok speaks -> Codex WebRTC micTrack is gated off
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(codexTrack.enabled).toBe(false);

    // Transcript completes while buffer source is still active; when source ends, micTrack must restore
    ctx.currentTime = 10;
    wsGrok.emitJson({ type: "response.output_audio_transcript.done", transcript: "Done speaking." });
    expect(codexTrack.enabled).toBe(false);
    const firstSource = ctx.bufferSources[0];
    firstSource.onended?.();
    expect(codexTrack.enabled).toBe(true);

    // 2. Grok speaks again -> triggerAgent(codex) interrupts Grok and restores Codex micTrack
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(codexTrack.enabled).toBe(false);
    engine.triggerAgent("agent-codex", "Your turn.");
    expect(codexTrack.enabled).toBe(true);

    // 3. Grok's cancelled turn finishes, Grok speaks again -> injectContextUpdate interrupts Grok and restores Codex micTrack
    wsGrok.emitJson({ type: "response.done" });
    engine.interruptAll();
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(codexTrack.enabled).toBe(false);
    engine.injectContextUpdate("New T3 update.", "agent-grok");
    expect(codexTrack.enabled).toBe(true);

    // 4. Grok speaks again -> Grok leaves mid-speech -> teardownSession restores Codex micTrack
    wsGrok.emitJson({ type: "response.output_audio.delta", delta: PCM_SAMPLE_B64 });
    expect(codexTrack.enabled).toBe(false);
    engine.leaveAgent("agent-grok");
    expect(codexTrack.enabled).toBe(true);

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

    const grok = makeAgent("agent-grok", "Grok Eve", "grok");
    const gem = makeAgent("agent-gem", "Gemini Live", "gemini");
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

    // Immediate local playback cutoff + truncate + response.cancel
    expect(ctx.bufferSources[0].stopped).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["agent-grok"]?.state).toBe("listening");
    expect(wsGrok.sent).toEqual([
      {
        type: "conversation.item.truncate",
        item_id: "item-active-1",
        content_index: 0,
        audio_end_ms: 700,
      },
      { type: "response.cancel" },
    ]);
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

    // Must send conversation.item.truncate WITHOUT response.cancel (since response.done already arrived)
    expect(ctx.bufferSources[1].stopped).toBe(true);
    expect(wsGrok.sent).toEqual([
      {
        type: "conversation.item.truncate",
        item_id: "item-queued-2",
        content_index: 0,
        audio_end_ms: 450,
      },
    ]);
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

  test("Gemini proactive-observer-v10 streams real replies via streamGenerateContent and aborts cleanly on interrupt", async () => {
    installFakeBrowser();
    const fetchedUrls: string[] = [];
    let abortObserved = false;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (fetchedUrls.length === 1) {
        const sse = [
          'data: {"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"internal"}]}}]}',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello from "}]}}]}',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini stream!"}]}}]}',
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      // Second call stays pending until aborted by interruptAll()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortObserved = true;
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
        });
      });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

    const { engine, errors, assistantTranscripts } = await createTestEngine();
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-obs", "Gemini Live", "gemini"),
      model: "models/proactive-observer-v10",
    };

    await engine.joinAgent({ agent: gem, instructions: "Be concise.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("listening");

    // First turn: streams real reply and exits Thinking cleanly
    engine.injectContextUpdate("Say hello.", "agent-gem-obs");
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("thinking");
    await Bun.sleep(20);

    expect(fetchedUrls[0]).toBe("https://voice.example.invalid/ws/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(spokenUtterances).toHaveLength(1);
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("speaking");
    spokenUtterances[0].onend?.();
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("listening");
    expect(
      assistantTranscripts.some((t) => t.agentId === "agent-gem-obs" && t.isFinal && t.text === "Hello from Gemini stream!"),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    // Second turn: interrupted mid-flight -> aborts cleanly with zero errors
    engine.triggerAgent("agent-gem-obs", "Tell me a long story.");
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("thinking");
    engine.interruptAll();
    await Bun.sleep(20);

    expect(abortObserved).toBe(true);
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.state).toBe("listening");
    expect(engine.getSnapshot().agents["agent-gem-obs"]?.error).toBeNull();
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
    expect(deriveGeminiStreamUrl("wss://voice.example.invalid/gateway/agents-gemini/v1beta/live")).toBe(
      "https://voice.example.invalid/gateway/agents-gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );

    engine.disconnectAll();
  });

  test("Gemini SSE fallback in PTT sends audioStreamEnd, skips empty turns, and submits buffered utterances once", async () => {
    installFakeBrowser();
    const postedBodies: Array<{ contents: GeminiContentTurn[] }> = [];

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { contents: GeminiContentTurn[] };
      postedBodies.push(body);
      const sse = 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Got it."}]}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

    const { engine, userTranscripts } = await createTestEngine({ geminiPttFlushWaitMs: 35 });
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-ptt", "Gemini Live", "gemini"),
      model: "models/proactive-observer-v10",
    };

    await engine.joinAgent({ agent: gem, instructions: "Be brief.", micMode: "ptt", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });
    wsGem.sent = [];

    // Seed history with a completed user->model turn so geminiHistory ends in "model"
    engine.injectContextUpdate("Initial context", "agent-gem-ptt");
    await Bun.sleep(20);
    expect(postedBodies).toHaveLength(1);

    // Press and release PTT with silence (no new utterance) -> must send audioStreamEnd and NOT post stale history
    engine.setPttPressed(true);
    engine.setPttPressed(false);
    expect(wsGem.sent.some((m) => JSON.stringify(m) === JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))).toBe(true);
    await Bun.sleep(60);
    expect(postedBodies).toHaveLength(1);

    // Press PTT, receive incremental inputTranscription chunks across release -> posts once with full utterance
    wsGem.sent = [];
    engine.setPttPressed(true);
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "Check" } } });
    engine.setPttPressed(false);
    expect(wsGem.sent.some((m) => JSON.stringify(m) === JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))).toBe(true);
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "the build." } } });

    await Bun.sleep(60);
    expect(postedBodies).toHaveLength(2);
    expect(userTranscripts).toEqual(["Check the build."]);
    const lastTurn = postedBodies[1].contents[postedBodies[1].contents.length - 1];
    expect(lastTurn).toEqual({ role: "user", parts: [{ text: "Check the build." }] });

    engine.disconnectAll();
  });

  test("Gemini SSE fallback in open-mic debounces incremental inputTranscription and supports SpeechRecognition fallback", async () => {
    installFakeBrowser({ withSpeechRecognition: true });
    const postedBodies: Array<{ contents: GeminiContentTurn[] }> = [];

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { contents: GeminiContentTurn[] };
      postedBodies.push(body);
      const sse = 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Acknowledged."}]}}]}\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

    const { engine, userTranscripts } = await createTestEngine({ geminiInputDebounceMs: 45 });
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-open", "Gemini Live", "gemini"),
      model: "models/proactive-observer-v10",
    };

    await engine.joinAgent({ agent: gem, instructions: "Be brief.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // SpeechRecognition fallback starts automatically after setupComplete
    expect(FakeSpeechRecognition.instances).toHaveLength(1);
    const rec = FakeSpeechRecognition.instances[0];
    expect(rec.started).toBe(1);

    // SpeechRecognition final result triggers one turn when WS emits no inputTranscription
    rec.emitFinal("Status report please");
    await Bun.sleep(20);
    expect(postedBodies).toHaveLength(1);
    expect(userTranscripts).toEqual(["Status report please"]);

    // Incremental WS inputTranscription chunks are buffered and debounced into one single turn
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "How" } } });
    await Bun.sleep(15);
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "are" } } });
    await Bun.sleep(15);
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "you?" } } });
    expect(postedBodies).toHaveLength(1);

    await Bun.sleep(70);
    expect(postedBodies).toHaveLength(2);
    expect(userTranscripts).toEqual(["Status report please", "How are you?"]);
    expect(joinTranscriptChunks("Hello", "world!")).toBe("Hello world!");
    expect(joinTranscriptChunks("Hello", "!")).toBe("Hello!");

    engine.disconnectAll();
  });

  test("superseded runGeminiStreamTurn catch block does not clobber newer turn active state or Thinking watchdog", async () => {
    installFakeBrowser();
    let callCount = 0;
    let secondAborted = false;

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      callCount += 1;
      const myCall = callCount;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          if (myCall === 2) secondAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

    const { engine, errors } = await createTestEngine({ thinkingTimeoutMs: 70 });
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-race", "Gemini Live", "gemini"),
      model: "models/proactive-observer-v10",
    };

    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // Start turn 1, then immediately supersede it with turn 2
    engine.triggerAgent("agent-gem-race", "First question");
    engine.triggerAgent("agent-gem-race", "Second question");
    expect(callCount).toBe(2);

    // Let turn 1's AbortError catch block settle; turn 2 must remain in "thinking"
    await Bun.sleep(20);
    expect(engine.getSnapshot().agents["agent-gem-race"]?.state).toBe("thinking");
    expect(secondAborted).toBe(false);

    // Wait for turn 2's Thinking watchdog to fire (proving turn 1's catch did not clear turn 2's timer)
    await Bun.sleep(80);
    expect(secondAborted).toBe(true);
    expect(engine.getSnapshot().agents["agent-gem-race"]?.state).toBe("listening");
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("appendGeminiHistoryTurn coalesces consecutive user turns and trims to a valid leading user text turn", () => {
    const history: GeminiContentTurn[] = [];
    appendGeminiHistoryTurn(history, { role: "user", parts: [{ text: "First" }] });
    appendGeminiHistoryTurn(history, { role: "user", parts: [{ text: "Second" }] });
    expect(history).toEqual([{ role: "user", parts: [{ text: "First\nSecond" }] }]);

    // Fill past 40 turns including a functionCall/functionResponse pair right at the trim boundary
    const longHistory: GeminiContentTurn[] = [];
    appendGeminiHistoryTurn(longHistory, { role: "user", parts: [{ text: "Turn 0" }] });
    appendGeminiHistoryTurn(longHistory, { role: "model", parts: [{ functionCall: { name: "list_projects", args: {} } }] });
    appendGeminiHistoryTurn(longHistory, { role: "user", parts: [{ functionResponse: { name: "list_projects", response: { ok: true } } }] });
    appendGeminiHistoryTurn(longHistory, { role: "model", parts: [{ text: "Projects listed." }] });
    for (let i = 1; i <= 20; i++) {
      appendGeminiHistoryTurn(longHistory, { role: "user", parts: [{ text: `User ${i}` }] });
      appendGeminiHistoryTurn(longHistory, { role: "model", parts: [{ text: `Model ${i}` }] });
    }

    expect(longHistory.length).toBeLessThanOrEqual(40);
    expect(longHistory[0].role).toBe("user");
    expect(longHistory[0].parts.some((p) => "functionResponse" in p)).toBe(false);
    expect(typeof longHistory[0].parts[0].text).toBe("string");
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

  test("Gemini Live text-only TTS tracks onboundary charIndex and cancels speechSynthesis on barge-in", async () => {
    installFakeBrowser();
    const { engine, progressEvents } = await createTestEngine();
    const gem: VoiceAgentSlot = {
      id: "agent-gem-tts",
      name: "Gemini Observer",
      provider: "gemini",
      model: "models/proactive-observer-v10",
      voice: "Aoede",
      app: "test-app",
      paletteId: "sapphire",
    };

    await engine.joinAgent({ agent: gem, instructions: "Hi", micMode: "open", muted: false, roomMode: "round-table" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    const replyText = "Checking the deployment status across eu4 and hq0 right now.";
    wsGem.emitJson({
      serverContent: {
        modelTurn: { parts: [{ text: replyText }] },
        turnComplete: true,
      },
    });

    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0].text).toBe(replyText);

    // Fire SpeechSynthesisUtterance.onboundary and verify exact spokenCharIndex is emitted
    spokenUtterances[0].onboundary?.({ charIndex: 13 });
    const lastProgress = progressEvents[progressEvents.length - 1];
    expect(lastProgress?.spokenCharIndex).toBe(13);
    expect(lastProgress?.isSpeaking).toBe(true);

    // Gemini serverContent.interrupted cancels speechSynthesis immediately and returns to listening
    const cancelsBefore = speechCancelledCount;
    wsGem.emitJson({ serverContent: { interrupted: true } });
    expect(speechCancelledCount).toBeGreaterThan(cancelsBefore);
    expect(engine.getSnapshot().agents["agent-gem-tts"]?.state).toBe("listening");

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

  test("Gemini SSE fallback reply after interruptAll emits captions and speaks cleanly", async () => {
    installFakeBrowser();
    let fetchCalls = 0;
    let firstAborted = false;

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            firstAborted = true;
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      const sse = [
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Second "}]}}]}',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"SSE reply!"}]}}]}',
        "",
      ].join("\n");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    Object.defineProperty(globalThis, "fetch", { value: mockFetch, configurable: true, writable: true });

    const { engine, assistantTranscripts, errors } = await createTestEngine({ geminiInputDebounceMs: 20 });
    const gem: VoiceAgentSlot = {
      ...makeAgent("agent-gem-sse-int", "Gemini Live", "gemini"),
      model: "models/proactive-observer-v10",
    };

    await engine.joinAgent({ agent: gem, instructions: "Be brief.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    const ctx = createdContexts[0];
    const agentGain = ctx.gains[1];
    expect(agentGain).toBeDefined();

    // Start first SSE turn via inputTranscription, then manually interrupt mid-flight
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "First question" } } });
    await Bun.sleep(40);
    expect(fetchCalls).toBe(1);
    expect(engine.getSnapshot().agents["agent-gem-sse-int"]?.state).toBe("thinking");

    engine.interruptAll();
    await Bun.sleep(10);
    expect(firstAborted).toBe(true);
    expect(engine.getSnapshot().agents["agent-gem-sse-int"]?.state).toBe("listening");
    expect(agentGain.gain.value).toBe(0);

    // Fresh user turn via inputTranscription must clear suppression, emit captions, and speak cleanly
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "Second question" } } });
    await Bun.sleep(50);

    expect(fetchCalls).toBe(2);
    expect(agentGain.gain.value).toBe(1);
    expect(spokenUtterances).toHaveLength(1);
    expect(spokenUtterances[0].text).toBe("Second SSE reply!");
    expect(engine.getSnapshot().agents["agent-gem-sse-int"]?.state).toBe("speaking");
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem-sse-int" && !t.isFinal && t.text === "Second SSE reply!",
      ),
    ).toBe(true);
    expect(
      assistantTranscripts.some(
        (t) => t.agentId === "agent-gem-sse-int" && t.isFinal && t.text === "Second SSE reply!",
      ),
    ).toBe(true);
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });
});
