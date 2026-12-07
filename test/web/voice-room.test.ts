import { afterEach, describe, expect, test } from "bun:test";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildThreadContextPrompt,
  createDefaultAgents,
  findMentionedAgent,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import type { VoiceCodexOfferResponse, VoiceProviderId, VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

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
  setPttPressed(pressed: boolean): void;
}

interface VoiceRoomCallbacksLike {
  onSnapshotChange: (snapshot: VoiceRoomSnapshot) => void;
  onError: (agentId: string, agentName: string, message: string) => void;
  onUserTranscript: (text: string) => void;
  onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => void;
  onToolSendToThread: (agentId: string, text: string) => Promise<{ ok: boolean; detail?: string }>;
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
}

const VOICE_ENGINE_MODULE = "../../apps/web/src/features/voice/voice-engine.ts";

async function loadVoiceRoomEngineCtor(): Promise<
  new (callbacks: VoiceRoomCallbacksLike, apiClient?: VoiceRoomApiClientLike) => VoiceRoomEngineLike
> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (
      callbacks: VoiceRoomCallbacksLike,
      apiClient?: VoiceRoomApiClientLike,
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

    const directPrompt = buildThreadContextPrompt({
      activeAgent: agents[0],
      allAgents: agents,
      roomMode: "direct",
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(directPrompt).toContain("Room mode is Direct");
  });
});

interface FakeTrack {
  enabled: boolean;
  stopped: boolean;
  stop: () => void;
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
    return {
      onaudioprocess: null,
      connect: () => undefined,
      disconnect: () => undefined,
    };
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
  onclose: (() => void) | null = null;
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

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function makeFakeStream(): { stream: unknown; tracks: FakeTrack[] } {
  const track: FakeTrack = {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
  return { stream, tracks: [track] };
}

function makeAgent(id: string, name: string, provider: "grok" | "gemini" = "grok"): VoiceAgentSlot {
  return {
    id,
    name,
    provider,
    model: provider === "gemini" ? "gemini-2.5-flash" : "grok-voice",
    voice: provider === "gemini" ? "Hydrogen" : "Eve",
    app: "test-app",
    paletteId: "sapphire",
  };
}

function makeMockApiClient(): VoiceRoomApiClientLike {
  return {
    createVoiceSession: async (req) => {
      const session: VoiceSessionInfo = {
        provider: req.provider,
        transport: "websocket",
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

const PCM_SAMPLE_B64 = btoa(String.fromCharCode(0, 16, 0, 16, 0, 16, 0, 16));

describe("VoiceRoomEngine", () => {
  const globalRecord = globalThis as Record<string, unknown>;
  const origWindow = globalRecord.window;
  const origNavigator = globalRecord.navigator;
  const origWebSocket = globalRecord.WebSocket;

  let createdContexts: FakeAudioContext[] = [];
  let createdStreams: Array<{ stream: unknown; tracks: FakeTrack[] }> = [];
  let getUserMediaImpl: () => Promise<unknown>;
  let nextContextSetup: ((ctx: FakeAudioContext) => void) | null = null;

  function installFakeBrowser(): void {
    createdContexts = [];
    createdStreams = [];
    FakeWebSocket.instances = [];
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

    const fakeWindow = {
      AudioContext: TrackedAudioContext,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
    };

    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        mediaDevices: {
          getUserMedia: () => getUserMediaImpl(),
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
  }

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: origNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, "WebSocket", { value: origWebSocket, configurable: true, writable: true });
  });

  async function createTestEngine() {
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const snapshots: VoiceRoomSnapshot[] = [];
    const errors: Array<{ agentId: string; agentName: string; message: string }> = [];
    const analysersCalls: Array<{ input: unknown; output: unknown }> = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: (snap) => snapshots.push(snap),
        onError: (agentId, agentName, message) => errors.push({ agentId, agentName, message }),
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: (input, output) => analysersCalls.push({ input, output }),
      },
      makeMockApiClient(),
    );
    return { engine, snapshots, errors, analysersCalls };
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
});
