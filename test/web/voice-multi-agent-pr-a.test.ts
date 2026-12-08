import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildThreadContextPrompt,
  computeReconnectDelayMs,
  createDefaultAgents,
  extractHeardPrefix,
  findMentionedAgents,
  formatCanonicalTurnLine,
  isAgentActiveInRoom,
  ROUND_TABLE_COOLDOWN_MS,
  routeAddressees,
  stateLabel,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import { orbStateCue } from "../../apps/web/src/features/voice/orb-visuals.ts";
import {
  loadSavedVoiceAgents,
  saveVoiceAgents,
  VOICE_SAVED_AGENTS_STORAGE_KEY,
} from "../../apps/web/src/features/voice/panel-prefs.ts";
import {
  createSpacebarPttController,
  isEditableKeyboardTarget,
} from "../../apps/web/src/features/voice/spacebar-ptt.ts";
import type { VoiceCodexOfferResponse, VoiceProviderId, VoiceSessionInfo } from "../../apps/web/src/types/api.ts";
import type { CanonicalRoomTurn, MicMode, RoomMode } from "../../apps/web/src/features/voice/model.ts";

interface VoiceRoomEngineLike {
  getSnapshot(): VoiceRoomSnapshot;
  getCanonicalTranscript(): readonly CanonicalRoomTurn[];
  getAuthoritativeEarId(): string | null;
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
  setPttPressed(pressed: boolean): void;
  sendUserTextMessage(text: string, preferredAgentId?: string): boolean;
  triggerAgent(agentId: string, prompt?: string): void;
}

interface VoiceRoomEngineOptionsLike {
  userTurnDispatchDelayMs?: number;
  maxBotToBotTurns?: number;
  instructionRefreshIntervalTurns?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxReconnectAttempts?: number;
  reconnectRandom?: () => number;
}

const VOICE_ENGINE_MODULE = "../../apps/web/src/features/voice/voice-engine.ts";

async function loadVoiceRoomEngineCtor(): Promise<
  new (callbacks: unknown, apiClient?: unknown, options?: VoiceRoomEngineOptionsLike) => VoiceRoomEngineLike
> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (
      callbacks: unknown,
      apiClient?: unknown,
      options?: VoiceRoomEngineOptionsLike,
    ) => VoiceRoomEngineLike;
  };
  return mod.VoiceRoomEngine;
}

class FakeTrack {
  enabled = true;
  stopped = false;
  stop() {
    this.stopped = true;
  }
  clone() {
    return new FakeTrack();
  }
}

class FakeMediaStream {
  tracks: FakeTrack[] = [new FakeTrack()];
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

class FakeGainNode {
  gain = { value: 1 };
  connect() {}
  disconnect() {}
}

class FakeAnalyserNode {
  fftSize = 256;
  smoothingTimeConstant = 0.75;
  connect() {}
  disconnect() {}
  getByteTimeDomainData(arr: Uint8Array) {
    arr.fill(128);
  }
}

class FakeBufferSource {
  buffer: { duration: number } | null = null;
  stopped = false;
  onended: (() => void) | null = null;
  connect() {}
  start() {}
  stop() {
    this.stopped = true;
  }
}

class FakeScriptProcessor {
  onaudioprocess: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  state: "running" | "suspended" = "running";
  sampleRate = 48_000;
  currentTime = 0;
  outputLatency = 0;
  destination = {};
  scriptProcessors: FakeScriptProcessor[] = [];
  bufferSources: FakeBufferSource[] = [];
  async resume() {
    this.state = "running";
  }
  async close() {}
  createGain() {
    return new FakeGainNode();
  }
  createAnalyser() {
    return new FakeAnalyserNode();
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const p = new FakeScriptProcessor();
    this.scriptProcessors.push(p);
    return p;
  }
  createBuffer(_ch: number, length: number, sampleRate: number) {
    return {
      duration: length / sampleRate,
      copyToChannel() {},
    };
  }
  createBufferSource() {
    const s = new FakeBufferSource();
    this.bufferSources.push(s);
    return s;
  }
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;

  constructor(public url: string, public protocols?: string | string[]) {
    FakeWebSocket.instances.push(this);
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emitJson(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitError() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onerror?.();
  }

  emitClose(code = 1006, reason = "") {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

class FakeDataChannel {
  readyState: "connecting" | "open" | "closed" = "connecting";
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    this.readyState = "closed";
  }

  emitOpen() {
    this.readyState = "open";
    this.onopen?.();
  }

  emitJson(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitClose() {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  iceConnectionState = "connected";
  localDescription: { sdp: string } | null = null;
  dc: FakeDataChannel | null = null;
  addedTracks: FakeTrack[] = [];
  ontrack: ((ev: { streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack(track: FakeTrack) {
    this.addedTracks.push(track);
  }

  createDataChannel() {
    this.dc = new FakeDataChannel();
    return this.dc;
  }

  async createOffer() {
    return { type: "offer", sdp: "v=0\r\n" };
  }

  async setLocalDescription(desc: { sdp: string }) {
    this.localDescription = desc;
  }

  async setRemoteDescription() {}
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.connectionState = "closed";
  }

  emitIceState(state: string) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  emitConnectionState(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

const origWindow = (globalThis as Record<string, unknown>).window;
const origNavigator = (globalThis as Record<string, unknown>).navigator;
const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;
const origRTCPeerConnection = (globalThis as Record<string, unknown>).RTCPeerConnection;

let audioContexts: FakeAudioContext[] = [];

function installFakeBrowser() {
  FakeWebSocket.instances = [];
  FakeRTCPeerConnection.instances = [];
  audioContexts = [];

  class TrackedAudioContext extends FakeAudioContext {
    constructor() {
      super();
      audioContexts.push(this);
    }
  }

  (globalThis as Record<string, unknown>).window = {
    AudioContext: TrackedAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  (globalThis as Record<string, unknown>).navigator = {
    mediaDevices: {
      getUserMedia: async () => new FakeMediaStream(),
    },
  };
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
}

afterEach(() => {
  (globalThis as Record<string, unknown>).window = origWindow;
  (globalThis as Record<string, unknown>).navigator = origNavigator;
  (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
  (globalThis as Record<string, unknown>).RTCPeerConnection = origRTCPeerConnection;
});

function makeAgent(
  id: string,
  name: string,
  provider: VoiceProviderId,
  overrides?: Partial<VoiceAgentSlot>,
): VoiceAgentSlot {
  return {
    id,
    name,
    provider,
    model:
      provider === "grok"
        ? "grok-voice-realtime"
        : provider === "gemini"
          ? "models/antigravity-voice"
          : "gpt-realtime-1.5",
    voice: provider === "grok" ? "Eve" : provider === "gemini" ? "Zephyr" : "alloy",
    paletteId: provider === "grok" ? "ember" : provider === "gemini" ? "sapphire" : "emerald",
    ...overrides,
  };
}

async function createEngineHarness(options?: VoiceRoomEngineOptionsLike) {
  const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
  const snapshots: VoiceRoomSnapshot[] = [];
  const errors: Array<{ agentId: string; agentName: string; message: string }> = [];
  const interrupted: Array<{ agentId: string; truncatedText: string }> = [];
  let createSessionCalls = 0;

  const callbacks = {
    onSnapshotChange: (snap: VoiceRoomSnapshot) => snapshots.push(snap),
    onError: (agentId: string, agentName: string, message: string) => errors.push({ agentId, agentName, message }),
    onUserTranscript: () => {},
    onAssistantTranscript: () => {},
    onAssistantInterrupted: (agentId: string, truncatedText: string) => interrupted.push({ agentId, truncatedText }),
    onToolSendToThread: async () => ({ ok: true }),
    onAnalysersReady: () => {},
  };

  const apiClient = {
    createVoiceSession: async (body: {
      provider: VoiceProviderId;
      model?: string;
      voice?: string;
      app?: string;
    }) => {
      createSessionCalls += 1;
      const session: VoiceSessionInfo = {
        provider: body.provider,
        transport: body.provider === "codex" ? "webrtc" : "websocket",
        model: body.model ?? "grok-voice-realtime",
        voice: body.voice ?? "Eve",
        app: body.app ?? "voice-app",
        url: "wss://voice.example.invalid/ws",
        token: `tok-SYNTHETIC_FIXTURE-${createSessionCalls}`,
      };
      return { session };
    },
    exchangeVoiceCodexOffer: async (): Promise<VoiceCodexOfferResponse> => ({
      sdp: "v=0\r\n",
      app: "voice-app",
      model: "gpt-realtime-1.5",
      voice: "alloy",
    }),
  };

  const engine = new VoiceRoomEngine(callbacks, apiClient, options);
  return {
    engine,
    snapshots,
    errors,
    interrupted,
    getCreateSessionCalls: () => createSessionCalls,
  };
}

function makePcmBase64(sampleCount: number): string {
  const bytes = new Uint8Array(sampleCount * 2);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

describe("PR A: One Ear, N Gated Mouths (multi-agent idle-seat mic gating)", () => {
  test("never streams raw mic audio to idle seats in a 3-agent room and delivers ordered text turns", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 30 });
    const codex = makeAgent("seat-codex", "Codex Voice", "codex");
    const grok = makeAgent("seat-grok", "Grok Ara", "grok", { voice: "Ara" });
    const gem = makeAgent("seat-gem", "Gemini Zephyr", "gemini", { voice: "Zephyr" });

    await engine.joinAgent({ agent: codex, instructions: "Codex", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: grok, instructions: "Grok", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gem, instructions: "Gemini", micMode: "open", muted: false, roomMode: "round-table" });

    const pcCodex = FakeRTCPeerConnection.instances[0]!;
    const dcCodex = pcCodex.dc!;
    const [wsGrok, wsGem] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsGrok.emitOpen();
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // Authoritative ear is Codex (WebRTC); Grok and Gemini are idle seats.
    expect(engine.getAuthoritativeEarId()).toBe("seat-codex");
    expect(pcCodex.addedTracks[0]?.enabled).toBe(true);

    // Idle Grok seat has turn_detection: null so Grok cannot race on VAD.
    const grokUpdates = wsGrok.sent.filter((m) => m.type === "session.update");
    const lastGrokUpdate = grokUpdates[grokUpdates.length - 1] as { session: { turn_detection: unknown } };
    expect(lastGrokUpdate.session.turn_detection).toBeNull();

    // Streaming mic audio sends ZERO PCM frames to idle Grok and Gemini seats.
    wsGrok.sent = [];
    wsGem.sent = [];
    const proc = audioContexts[0]!.scriptProcessors[0]!;
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });

    expect(wsGrok.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(0);
    expect(wsGem.sent.filter((m) => "realtimeInput" in m)).toHaveLength(0);

    // Authoritative ear finalises user transcript -> clean ordered [Turn #1 · You]: ... delivered to Grok & Gemini.
    dcCodex.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Grok Ara, summarize the database layout.",
    });

    const grokCreate = wsGrok.sent.find((m) => m.type === "conversation.item.create") as {
      item: { content: Array<{ text: string }> };
    };
    expect(grokCreate?.item.content[0]?.text).toBe("[Turn #1 · You]: Grok Ara, summarize the database layout.");

    const gemCtx = wsGem.sent.find((m) => "clientContent" in m) as {
      clientContent: { turns: Array<{ parts: Array<{ text: string }> }>; turnComplete: boolean };
    };
    expect(gemCtx?.clientContent.turnComplete).toBe(false);
    expect(gemCtx?.clientContent.turns[0]?.parts[0]?.text).toBe(
      "[Turn #1 · You]: Grok Ara, summarize the database layout.",
    );

    engine.disconnectAll();
  });

  test("keeps mic on authoritative ear while non-ear seat speaks and allows ear speech_started to barge in", async () => {
    installFakeBrowser();
    const { engine, interrupted } = await createEngineHarness({ userTurnDispatchDelayMs: 25 });
    const codex = makeAgent("seat-codex", "Codex Voice", "codex");
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: codex, instructions: "Codex", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const pcCodex = FakeRTCPeerConnection.instances[0]!;
    const dcCodex = pcCodex.dc!;
    const [wsRex] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsRex.emitOpen();

    expect(engine.getAuthoritativeEarId()).toBe("seat-codex");
    wsRex.sent = [];

    // User addresses non-ear seat Grok Rex directly.
    dcCodex.emitJson({ type: "input_audio_buffer.speech_started" });
    dcCodex.emitJson({ type: "input_audio_buffer.speech_stopped" });
    dcCodex.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Rex, explain the deployment steps.",
    });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");

    // Rex starts playing audio (2s PCM at 24kHz).
    const twoSecPcm = makePcmBase64(48_000);
    wsRex.emitJson({ type: "response.created" });
    wsRex.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-rex-1",
      delta: "First build the image and then push it to the registry before rolling out.",
    });
    wsRex.emitJson({ type: "response.output_audio.delta", item_id: "item-rex-1", delta: twoSecPcm });
    expect(engine.getSnapshot().agents["seat-rex"]?.state).toBe("speaking");

    // While non-ear Rex is speaking, mic must stay enabled on authoritative ear Codex and NOT forward to Rex.
    expect(pcCodex.addedTracks[0]?.enabled).toBe(true);
    wsRex.sent = [];
    const proc = audioContexts[0]!.scriptProcessors[0]!;
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsRex.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(0);

    // User speaks into authoritative ear Codex -> must barge in and interrupt speaking non-ear Rex.
    audioContexts[0]!.currentTime = 0.82;
    dcCodex.emitJson({ type: "input_audio_buffer.speech_started" });

    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]?.agentId).toBe("seat-rex");
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["seat-rex"]?.state).toBe("listening");
    expect(wsRex.sent).toContainEqual({ type: "response.cancel" });

    engine.disconnectAll();
  });

  test("fatal drop of authoritative ear restores auto-response CALM_SERVER_VAD and mic on sole surviving seat", async () => {
    installFakeBrowser();
    const { engine, errors } = await createEngineHarness();
    const codex = makeAgent("seat-codex", "Codex Voice", "codex");
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: codex, instructions: "Codex", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const pcCodex = FakeRTCPeerConnection.instances[0]!;
    const dcCodex = pcCodex.dc!;
    const [wsRex] = FakeWebSocket.instances;
    dcCodex.emitOpen();
    wsRex.emitOpen();

    // Initially Codex is the ear and Rex has turn_detection: null.
    expect(engine.getAuthoritativeEarId()).toBe("seat-codex");
    const initialRexUpdates = wsRex.sent.filter((m) => m.type === "session.update") as Array<{
      session: { turn_detection: unknown };
    }>;
    expect(initialRexUpdates[initialRexUpdates.length - 1]?.session.turn_detection).toBeNull();

    // Fatal provider error drops the authoritative ear (Codex) -> room shrinks to 1 agent (Rex).
    wsRex.sent = [];
    dcCodex.emitJson({
      type: "error",
      error: { code: "session_expired", message: "Fatal upstream error" },
    });

    expect(errors).toHaveLength(1);
    expect(engine.getSnapshot().agents["seat-codex"]?.state).toBe("error");
    expect(engine.getAuthoritativeEarId()).toBe("seat-rex");

    // Surviving Grok Rex immediately receives CALM_SERVER_VAD (with auto-response, no create_response: false).
    const postDropUpdates = wsRex.sent.filter((m) => m.type === "session.update") as Array<{
      session: { turn_detection: { type?: string; create_response?: boolean } | null };
    }>;
    expect(postDropUpdates.length).toBeGreaterThanOrEqual(1);
    const survivorVad = postDropUpdates[postDropUpdates.length - 1]?.session.turn_detection;
    expect(survivorVad?.type).toBe("server_vad");
    expect(survivorVad?.create_response).toBeUndefined();

    // Surviving Grok Rex now receives mic PCM frames.
    wsRex.sent = [];
    const proc = audioContexts[0]!.scriptProcessors[0]!;
    proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(256) } });
    expect(wsRex.sent.filter((m) => m.type === "input_audio_buffer.append")).toHaveLength(1);

    engine.disconnectAll();
  });
});

describe("PR A: Playback-aligned canonical transcript & interrupted-turn sync (PACE)", () => {
  test("commits monotonic turns and syncs only the heard prefix on barge-in to peers and Grok self-grounding", async () => {
    installFakeBrowser();
    const { engine, interrupted } = await createEngineHarness();
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // Ara generates 2 seconds of audio (48000 samples at 24kHz) and a long sentence.
    const twoSecPcm = makePcmBase64(48_000);
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-ara-1",
      delta: "First we deploy the cache on port 6379 and then we expose it publicly through the ingress.",
    });
    wsAra.emitJson({ type: "response.output_audio.delta", item_id: "item-ara-1", delta: twoSecPcm });

    // User interrupts after 1.0s of actual rendered audio (1.02s - 0.02s start offset = 1000ms = 50%).
    audioContexts[0]!.currentTime = 1.02;
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });

    expect(interrupted).toHaveLength(1);
    const canonical = engine.getCanonicalTranscript();
    expect(canonical).toHaveLength(1);
    expect(canonical[0]?.seq).toBe(1);
    expect(canonical[0]?.status).toBe("interrupted");
    expect(canonical[0]?.speakerName).toBe("Grok Ara");
    expect(canonical[0]?.interruptedBy).toBe("You");
    expect(canonical[0]?.playedAudioMs).toBe(1000);
    // Heard prefix must include the first half and drop the unspoken tail ("ingress").
    expect(canonical[0]?.text).toContain("First we deploy");
    expect(canonical[0]?.text).not.toContain("ingress");

    const expectedLine = formatCanonicalTurnLine(canonical[0]!);
    expect(expectedLine).toMatch(/^\[Turn #1 · Grok Ara \(interrupted by You\)\]: "First we deploy.*"$/);

    // Peer Rex must receive the canonical interrupted turn line silently.
    const rexItems = wsRex.sent
      .filter((m) => m.type === "conversation.item.create")
      .map((m) => (m as { item: { content: Array<{ text: string }> } }).item.content[0]?.text);
    expect(rexItems).toContain(expectedLine);

    // Interrupted Grok Ara must receive both conversation.item.truncate AND PACE self-grounding notice.
    expect(wsAra.sent).toContainEqual({
      type: "conversation.item.truncate",
      item_id: "item-ara-1",
      content_index: 0,
      audio_end_ms: 1000,
    });
    const araGrounding = wsAra.sent
      .filter((m) => m.type === "conversation.item.create")
      .map((m) => (m as { item: { content: Array<{ text: string }> } }).item.content[0]?.text)
      .find((t) => t?.includes("[Room grounding · Turn #1]"));
    expect(araGrounding).toBeDefined();
    expect(araGrounding).not.toContain("ingress");

    // Helper check for extractHeardPrefix (never cuts mid-word)
    expect(extractHeardPrefix("alpha beta gamma delta", 0.45)).toBe("alpha beta");

    engine.disconnectAll();
  });

  test("clears PACE playbackLedger after normal turn completion so Gemini turn 2 interruption reports only turn 2 elapsed playback", async () => {
    installFakeBrowser();
    const { engine, interrupted } = await createEngineHarness();
    const gem = makeAgent("seat-gem", "Gemini Zephyr", "gemini", { voice: "Zephyr" });

    await engine.joinAgent({ agent: gem, instructions: "Gemini", micMode: "open", muted: false, roomMode: "direct" });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    // Turn 1: Gemini plays 2.0s of audio (48000 samples at 24kHz) and completes normally.
    const twoSecPcm = makePcmBase64(48_000);
    wsGem.emitJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: twoSecPcm } }] },
        outputTranscription: { text: "Turn one completed cleanly." },
      },
    });
    const turn1Source = audioContexts[0]!.bufferSources[0]!;
    audioContexts[0]!.currentTime = 2.05;
    wsGem.emitJson({ serverContent: { turnComplete: true } });
    turn1Source.onended?.();
    expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("listening");

    // Turn 2: Gemini starts a fresh 1.0s audio turn (24000 samples at 24kHz) at t=5.0s.
    audioContexts[0]!.currentTime = 5.0;
    const oneSecPcm = makePcmBase64(24_000);
    wsGem.emitJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: oneSecPcm } }] },
        outputTranscription: { text: "Alpha beta gamma delta epsilon zeta." },
      },
    });

    // User interrupts 0.4s into turn 2 (5.42s - 5.02s start offset = 400ms).
    audioContexts[0]!.currentTime = 5.42;
    wsGem.emitJson({ serverContent: { interrupted: true } });

    expect(interrupted).toHaveLength(1);
    const canonical = engine.getCanonicalTranscript();
    expect(canonical).toHaveLength(2);
    expect(canonical[1]?.status).toBe("interrupted");
    // Must report ~400ms from turn 2 only, NOT 2000ms+ cumulative samples from turn 1 + turn 2.
    expect(canonical[1]?.playedAudioMs).toBe(400);

    engine.disconnectAll();
  });
});

describe("PR A: Smart addressee routing cascade", () => {
  const seatAra = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
  const seatRex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });
  const seatGem = makeAgent("seat-gem", "Gemini Zephyr", "gemini", { voice: "Zephyr" });
  const roster = [seatAra, seatRex, seatGem];

  test("1. routes explicit single or multiple mentions in order and ignores ambiguous shared provider names", () => {
    const single = routeAddressees({
      transcript: "Hey Rex, what do you think?",
      joinedAgents: roster,
      lastSpeakerId: "seat-ara",
    });
    expect(single).toEqual({ kind: "mention", targetIds: ["seat-rex"], directOnly: true });

    const multi = routeAddressees({
      transcript: "Zephyr and Ara, compare those two plans.",
      joinedAgents: roster,
    });
    expect(multi).toEqual({ kind: "mention", targetIds: ["seat-gem", "seat-ara"], directOnly: true });

    // Bare "Grok" is ambiguous when two Grok seats are joined -> must NOT arbitrarily match seat 1.
    expect(findMentionedAgents("Grok, answer this", [seatAra, seatRex])).toEqual([]);
  });

  test("2. routes group cues sequentially to all joined agents", () => {
    for (const phrase of ["Everyone, what do you think?", "All of you weigh in", "All three of you", "Hey guys, thoughts?"]) {
      const route = routeAddressees({
        transcript: phrase,
        joinedAgents: roster,
        lastSpeakerId: "seat-ara",
      });
      expect(route.kind).toBe("group");
      expect(route.targetIds).toEqual(["seat-ara", "seat-rex", "seat-gem"]);
      expect(route.directOnly).toBe(false);
      expect(route.discussionMode).toBeUndefined();
    }
  });

  test("3. defaults unaddressed replies to open question owner or last speaker without letting peers jump in", async () => {
    const openQ = routeAddressees({
      transcript: "Thursday works better.",
      joinedAgents: roster,
      lastSpeakerId: "seat-ara",
      openQuestionOwnerId: "seat-rex",
    });
    expect(openQ).toEqual({ kind: "last-speaker", targetIds: ["seat-rex"], directOnly: true });

    const lastOnly = routeAddressees({
      transcript: "Yes, go ahead.",
      joinedAgents: roster,
      lastSpeakerId: "seat-gem",
    });
    expect(lastOnly).toEqual({ kind: "last-speaker", targetIds: ["seat-gem"], directOnly: true });

    // End-to-end engine verification: after Ara asks a question, unaddressed reply goes ONLY to Ara.
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 25 });
    await engine.joinAgent({ agent: seatAra, instructions: "Ara", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: seatRex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // Ara speaks and asks a question (direct turn so Rex doesn't jump in).
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, help me pick a day.",
    });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Tuesday or Thursday?" });

    // User replies without naming anyone -> MUST route back to Ara only, NOT Rex!
    wsAra.sent = [];
    wsRex.sent = [];
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Thursday.",
    });

    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    expect(wsRex.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // Ara finishes -> Rex must still NOT jump in on an unaddressed reply.
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Great, Thursday is booked." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsRex.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });
});

describe("PR A: Bot-to-bot conversation and multi-turn discussion", () => {
  test("Agent A addressing Agent B by name automatically grants floor to Agent B with canonical turn context", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 25 });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara", micMode: "open", muted: false, roomMode: "direct" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "direct" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // User addresses Ara directly; Ara explicitly hands off to Rex by name.
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, kick this off.",
    });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    wsRex.sent = [];
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "I like Postgres for durability. Rex, what do you think?",
    });

    // Rex receives Ara's canonical turn immediately, then gets response.create after cooldown.
    const rexCreate = wsRex.sent.find((m) => m.type === "conversation.item.create") as {
      item: { content: Array<{ text: string }> };
    };
    expect(rexCreate?.item.content[0]?.text).toBe(
      "[Turn #2 · Grok Ara]: I like Postgres for durability. Rex, what do you think?",
    );

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");
    expect(wsRex.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("Grok Ara saying 'I'm Grok Ara' in a room with Grok Rex does NOT trigger a false ping-pong handoff", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 25 });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara", micMode: "open", muted: false, roomMode: "direct" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "direct" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // User addresses Ara directly; Ara introduces herself using the shared provider word "Grok".
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, introduce yourself.",
    });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    wsRex.sent = [];
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Hi! I'm Grok Ara and I'm ready to help.",
    });

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(wsRex.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("user prompting a discussion runs multiple bot-to-bot turns under floor lock, respects cap, and stops on user interrupt", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 25, maxBotToBotTurns: 3 });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // User prompts bot-to-bot discussion.
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Discuss this with each other and debate the trade-offs.",
    });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    // Turn 1: Ara -> hands off to Rex (bot-to-bot turn #1)
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Point 1 from Ara." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 50);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");

    // Turn 2: Rex -> hands back to Ara (bot-to-bot turn #2)
    wsRex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Counterpoint 2 from Rex." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 50);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    // Turn 3: Ara -> hands off to Rex (bot-to-bot turn #3, hitting maxBotToBotTurns = 3)
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Rebuttal 3 from Ara." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 50);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");

    // Turn 4: Rex finishes -> cap (3) reached -> pauses to check in with user!
    wsAra.sent = [];
    wsRex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Final point 4 from Rex." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 50);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().hopsExhausted).toBe(true);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // Start a fresh discussion and verify immediate cancellation on user interrupt.
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsAra.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Debate caching strategies amongst yourselves.",
    });
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Opening point." });
    // User interrupts during cooldown -> cancels scheduled bot handoff immediately.
    wsRex.sent = [];
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 50);
    expect(wsRex.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });
});

describe("PR A: Baked-in starting context, customPrompt persistence, and long-call rule refresh", () => {
  test("bakes name, seat ID, provider family, exact model ID, roster, baseline parity rule, and customPrompt", () => {
    const defaults = createDefaultAgents();
    const customAgent: VoiceAgentSlot = {
      ...defaults[0],
      customPrompt: "Act as a strict security reviewer and focus on auth edge cases.",
    };
    const prompt = buildThreadContextPrompt({
      activeAgent: customAgent,
      allAgents: [customAgent, defaults[1], defaults[2]],
      roomMode: "round-table",
      t3Messages: [],
      voiceTranscript: [],
    });

    expect(prompt).toContain("Name: Grok Eve");
    expect(prompt).toContain("Seat ID: agent-grok-eve");
    expect(prompt).toContain("Provider: xAI / Grok");
    expect(prompt).toContain("Model: grok-voice-realtime");
    expect(prompt).toContain("OpenAI / ChatGPT");
    expect(prompt).toContain("Google / Gemini");
    expect(prompt).toContain("Agents running on the same model share identical baseline capabilities");
    expect(prompt).toContain("Act as a strict security reviewer and focus on auth edge cases.");
    expect(prompt).toContain("Bot-to-bot conversation is supported and encouraged");
  });

  test("persists saved voice agents including customPrompt in storage", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const customList: VoiceAgentSlot[] = [
      makeAgent("seat-1", "Security Ara", "grok", {
        voice: "Ara",
        customPrompt: "Check every SQL query for parameterisation.",
      }),
      makeAgent("seat-2", "Architect Codex", "codex", {
        customPrompt: "Keep designs minimal and resilient.",
      }),
    ];

    saveVoiceAgents(customList, fakeStorage);
    expect(store.has(VOICE_SAVED_AGENTS_STORAGE_KEY)).toBe(true);

    const loaded = loadSavedVoiceAgents(fakeStorage);
    expect(loaded).toHaveLength(2);
    expect(loaded[0]?.customPrompt).toBe("Check every SQL query for parameterisation.");
    expect(loaded[1]?.customPrompt).toBe("Keep designs minimal and resilient.");
  });

  test("VoiceCallModal wires Custom prompt textarea and Edit agent control", () => {
    const modalSource = readFileSync(
      resolve(import.meta.dir, "../../apps/web/src/features/voice/VoiceCallModal.tsx"),
      "utf8",
    );
    expect(modalSource).toContain('data-slot="voice-call-custom-prompt"');
    expect(modalSource).toContain('data-slot="voice-call-edit-agent"');
    expect(modalSource).toContain("Custom prompt");
  });

  test("periodically refreshes session.update instructions on long calls to prevent rule drift", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ instructionRefreshIntervalTurns: 3 });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", {
      voice: "Ara",
      customPrompt: "Always answer in haiku.",
    });

    await engine.joinAgent({
      agent: ara,
      instructions: "Base starting context for Ara.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsAra.sent = [];

    // Complete 3 canonical turns -> triggers periodic session.update refresh.
    wsAra.emitJson({ type: "conversation.item.input_audio_transcription.completed", transcript: "Turn one" });
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Reply two" });
    wsAra.emitJson({ type: "conversation.item.input_audio_transcription.completed", transcript: "Turn three" });

    const refreshUpdates = wsAra.sent.filter((m) => m.type === "session.update") as Array<{
      session: { instructions?: string };
    }>;
    expect(refreshUpdates.length).toBeGreaterThanOrEqual(1);
    const refreshedText = refreshUpdates[refreshUpdates.length - 1]?.session.instructions ?? "";
    expect(refreshedText).toContain("Base starting context for Ara.");
    expect(refreshedText).toContain("Always answer in haiku.");
    expect(refreshedText).toContain("[Turn #1 · You]: Turn one");

    engine.disconnectAll();
  });
});

describe("PR A: Spacebar Push-to-Talk with editable-focus guard and blur release", () => {
  test("ignores Space inside input, textarea, select, contenteditable, and textbox elements", () => {
    expect(isEditableKeyboardTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableKeyboardTarget({
        tagName: "DIV",
        getAttribute: (name: string) => (name === "role" ? "textbox" : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: "BODY", isContentEditable: false } as unknown as EventTarget)).toBe(
      false,
    );
  });

  test("ignores Space on focused interactive controls (<button>, <a href>, [role='switch'])", () => {
    const buttonTarget = { tagName: "BUTTON", isContentEditable: false };
    const linkWithHref = {
      tagName: "A",
      isContentEditable: false,
      getAttribute: (name: string) => (name === "href" ? "/voice" : null),
    };
    const linkWithoutHref = {
      tagName: "A",
      isContentEditable: false,
      getAttribute: () => null,
    };
    const switchTarget = {
      tagName: "DIV",
      isContentEditable: false,
      getAttribute: (name: string) => (name === "role" ? "switch" : null),
    };

    expect(isEditableKeyboardTarget(buttonTarget)).toBe(true);
    expect(isEditableKeyboardTarget(linkWithHref)).toBe(true);
    expect(isEditableKeyboardTarget(linkWithoutHref)).toBe(false);
    expect(isEditableKeyboardTarget(switchTarget)).toBe(true);

    let pttActivated = 0;
    let prevented = 0;
    const controller = createSpacebarPttController({
      isConnected: () => true,
      getMicMode: () => "ptt",
      isMuted: () => false,
      onActivatePtt: () => {
        pttActivated += 1;
      },
      onReleasePtt: () => {},
    });

    for (const target of [buttonTarget, linkWithHref, switchTarget]) {
      const handled = controller.handleKeyDown({
        code: "Space",
        key: " ",
        target,
        preventDefault: () => {
          prevented += 1;
        },
      });
      expect(handled).toBe(false);
    }
    expect(pttActivated).toBe(0);
    expect(prevented).toBe(0);
  });

  test("activates PTT on Space keydown, releases on keyup and window.blur, and respects modal/input guards", () => {
    let pttActive = false;
    let muted = true;
    let micMode: "ptt" | "open" = "ptt";
    let modalOpen = false;
    let tempUnmuted = false;

    const controller = createSpacebarPttController({
      isConnected: () => true,
      isModalOpen: () => modalOpen,
      getMicMode: () => micMode,
      isMuted: () => muted,
      onActivatePtt: () => {
        pttActive = true;
      },
      onReleasePtt: () => {
        pttActive = false;
      },
      onTempUnmuteStart: () => {
        tempUnmuted = true;
        muted = false;
      },
      onTempUnmuteEnd: () => {
        tempUnmuted = false;
        muted = true;
      },
    });

    let prevented = 0;
    const makeSpace = (targetTag = "BODY", repeat = false) => ({
      code: "Space",
      key: " ",
      repeat,
      target: { tagName: targetTag, isContentEditable: false } as unknown as EventTarget,
      preventDefault: () => {
        prevented += 1;
      },
    });

    // Ignored inside textarea
    expect(controller.handleKeyDown(makeSpace("TEXTAREA"))).toBe(false);
    expect(pttActive).toBe(false);

    // Ignored when modal is open
    modalOpen = true;
    expect(controller.handleKeyDown(makeSpace("BODY"))).toBe(false);
    expect(pttActive).toBe(false);
    modalOpen = false;

    // Works on normal body target
    expect(controller.handleKeyDown(makeSpace("BODY"))).toBe(true);
    expect(pttActive).toBe(true);
    expect(prevented).toBe(1);

    // Key repeat keeps active without double-triggering
    expect(controller.handleKeyDown(makeSpace("BODY", true))).toBe(true);
    expect(pttActive).toBe(true);

    // Releases cleanly on window.blur
    expect(controller.handleBlur()).toBe(true);
    expect(pttActive).toBe(false);

    // Releases cleanly on keyup
    controller.handleKeyDown(makeSpace("BODY"));
    expect(pttActive).toBe(true);
    expect(controller.handleKeyUp(makeSpace("BODY"))).toBe(true);
    expect(pttActive).toBe(false);

    // In muted Open Mic mode, holding Space temporarily unmutes and releases on keyup
    micMode = "open";
    muted = true;
    expect(controller.handleKeyDown(makeSpace("BODY"))).toBe(true);
    expect(tempUnmuted).toBe(true);
    expect(muted).toBe(false);
    expect(controller.handleKeyUp(makeSpace("BODY"))).toBe(true);
    expect(tempUnmuted).toBe(false);
    expect(muted).toBe(true);
  });
});

describe("PR A: Automatic WebSocket / WebRTC reconnect with backoff, checkpoint replay, and hangup cleanup", () => {
  test("computeReconnectDelayMs applies capped exponential backoff with jitter and orb shows Reconnecting…", () => {
    expect(stateLabel("reconnecting")).toBe("Reconnecting…");
    expect(orbStateCue("reconnecting")).toBe("Reconnecting…");
    expect(isAgentActiveInRoom("reconnecting")).toBe(true);

    const d1 = computeReconnectDelayMs(1, { baseDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0, random: () => 0.5 });
    const d2 = computeReconnectDelayMs(2, { baseDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0, random: () => 0.5 });
    const d3 = computeReconnectDelayMs(3, { baseDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0, random: () => 0.5 });
    const d5 = computeReconnectDelayMs(5, { baseDelayMs: 500, maxDelayMs: 4000, jitterRatio: 0, random: () => 0.5 });
    expect(d1).toBe(500);
    expect(d2).toBe(1000);
    expect(d3).toBe(2000);
    expect(d5).toBe(4000); // capped
  });

  test("reconnects dropped Grok WS and Codex WebRTC ICE failure without dropping peers, replays checkpoint, and cancels on hangup", async () => {
    installFakeBrowser();
    const { engine, errors, getCreateSessionCalls } = await createEngineHarness({
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 120,
      reconnectRandom: () => 0.5,
    });
    const codex = makeAgent("seat-codex", "Codex Voice", "codex", {
      customPrompt: "Be concise and technical.",
    });
    const grok = makeAgent("seat-grok", "Grok Ara", "grok", {
      voice: "Ara",
      customPrompt: "Focus on API ergonomics.",
    });

    await engine.joinAgent({
      agent: codex,
      instructions: "Codex starting context.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
    await engine.joinAgent({
      agent: grok,
      instructions: "Grok starting context.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    const pc1 = FakeRTCPeerConnection.instances[0]!;
    const dc1 = pc1.dc!;
    const ws1 = FakeWebSocket.instances[0]!;
    dc1.emitOpen();
    ws1.emitOpen();

    // Commit a canonical turn before disconnect so checkpoint replay can be verified.
    dc1.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "We decided on Postgres for the ledger.",
    });

    // Unexpected Grok WS close -> ONLY Grok enters "reconnecting"; Codex stays "listening"!
    ws1.emitClose(1006, "pod restart");
    expect(engine.getSnapshot().agents["seat-grok"]?.state).toBe("reconnecting");
    expect(engine.getSnapshot().agents["seat-codex"]?.state).toBe("listening");
    expect(errors).toHaveLength(0);

    await Bun.sleep(60);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    expect(engine.getSnapshot().agents["seat-grok"]?.state).toBe("listening");

    // Verify reconnected Grok session replayed starting context + customPrompt + canonical turn checkpoint.
    const grokReconnectSetup = ws2.sent[0] as { session: { instructions: string } };
    expect(grokReconnectSetup.session.instructions).toContain("Grok starting context.");
    expect(grokReconnectSetup.session.instructions).toContain("Focus on API ergonomics.");
    expect(grokReconnectSetup.session.instructions).toContain(
      "[Turn #1 · You]: We decided on Postgres for the ledger.",
    );

    // Unexpected Codex WebRTC ICE disconnect -> ONLY Codex enters "reconnecting"; Grok stays "listening"!
    pc1.emitIceState("disconnected");
    expect(engine.getSnapshot().agents["seat-codex"]?.state).toBe("reconnecting");
    expect(engine.getSnapshot().agents["seat-grok"]?.state).toBe("listening");

    await Bun.sleep(60);
    expect(FakeRTCPeerConnection.instances).toHaveLength(2);
    const pc2 = FakeRTCPeerConnection.instances[1]!;
    pc2.dc!.emitOpen();
    expect(engine.getSnapshot().agents["seat-codex"]?.state).toBe("listening");
    const codexReconnectSetup = pc2.dc!.sent[0] as { session: { instructions: string } };
    expect(codexReconnectSetup.session.instructions).toContain("Codex starting context.");
    expect(codexReconnectSetup.session.instructions).toContain("Be concise and technical.");
    expect(codexReconnectSetup.session.instructions).toContain(
      "[Turn #1 · You]: We decided on Postgres for the ledger.",
    );

    // Explicit Hang Up / disconnectAll while a reconnect timer is pending MUST cancel it immediately!
    const callsBeforeDrop = getCreateSessionCalls();
    ws2.emitClose(1006, "network blip");
    expect(engine.getSnapshot().agents["seat-grok"]?.state).toBe("reconnecting");
    engine.disconnectAll();

    await Bun.sleep(80);
    expect(getCreateSessionCalls()).toBe(callsBeforeDrop);
    expect(Object.keys(engine.getSnapshot().agents)).toHaveLength(0);
  });

  test("ignores stale transport error/close arriving after a newer reconnect attempt took over", async () => {
    installFakeBrowser();
    const { engine, errors } = await createEngineHarness({
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 100,
      reconnectRandom: () => 0.5,
    });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });

    await engine.joinAgent({
      agent: ara,
      instructions: "Grok starting context.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws1 = FakeWebSocket.instances[0]!;
    // Capture original handlers before cleanup detaches them, to simulate a queued/in-flight stale callback.
    const staleOnError = ws1.onerror;
    const staleOnClose = ws1.onclose;
    ws1.emitOpen();
    expect(engine.getSnapshot().agents["seat-ara"]?.state).toBe("listening");

    // Trigger reconnect from ws1 close -> ws1 handlers must be detached immediately.
    ws1.emitClose(1006, "first drop");
    expect(ws1.onerror).toBeNull();
    expect(ws1.onclose).toBeNull();
    expect(ws1.onmessage).toBeNull();
    expect(ws1.onopen).toBeNull();
    expect(engine.getSnapshot().agents["seat-ara"]?.state).toBe("reconnecting");

    // Wait for ws2 to take over and become healthy.
    await Bun.sleep(50);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    expect(engine.getSnapshot().agents["seat-ara"]?.state).toBe("listening");

    // Even if stale ws1 error/close callbacks fire late, ws2 must stay listening and no ws3 is created.
    staleOnError?.();
    staleOnClose?.({ code: 1006, reason: "late stale close" });
    await Bun.sleep(50);

    expect(engine.getSnapshot().agents["seat-ara"]?.state).toBe("listening");
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(errors).toHaveLength(0);

    engine.disconnectAll();
  });

  test("sendUserTextMessage uses smart routing, records canonical turns, and recovers after exhausted bot-to-bot discussion", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({ userTurnDispatchDelayMs: 25, maxBotToBotTurns: 1 });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: rex, instructions: "Rex", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsAra, wsRex] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsRex.emitOpen();
    wsAra.sent = [];
    wsRex.sent = [];

    // 1. Multi-mention routes in mention order (Rex first, then Ara) and records canonical turn.
    expect(engine.sendUserTextMessage("Rex and Ara, compare Redis vs Postgres")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");
    const canonicalAfterFirst = engine.getCanonicalTranscript();
    expect(canonicalAfterFirst).toHaveLength(1);
    expect(canonicalAfterFirst[0]?.text).toBe("Rex and Ara, compare Redis vs Postgres");
    expect(
      wsAra.sent.some(
        (m) =>
          m.type === "conversation.item.create" &&
          JSON.stringify(m).includes("[Turn #1 · You]: Rex and Ara, compare Redis vs Postgres"),
      ),
    ).toBe(true);

    wsRex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Redis is fast in memory." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Postgres gives durability." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);

    // 2. Unaddressed follow-up defaults to lastSpeakerId (Ara) without letting Rex jump in.
    wsAra.sent = [];
    wsRex.sent = [];
    expect(engine.sendUserTextMessage("Tell me more about durability.", rex.id)).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsRex.sent.some((m) => m.type === "response.create")).toBe(false);
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "WAL keeps writes durable." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(wsRex.sent.some((m) => m.type === "response.create")).toBe(false);

    // 3. Exhaust bot-to-bot discussion (maxBotToBotTurns: 1), then recover cleanly via a typed discussion cue.
    wsAra.sent = [];
    wsRex.sent = [];
    expect(engine.sendUserTextMessage("Discuss this with each other.")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    wsAra.emitJson({ type: "response.output_audio_transcript.done", transcript: "Ara turn 1." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-rex");
    wsRex.emitJson({ type: "response.output_audio_transcript.done", transcript: "Rex turn 1." });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().hopsExhausted).toBe(true);

    // A new typed message resets consecutiveBotTurns / hopsExhausted and starts a fresh discussion.
    wsAra.sent = [];
    wsRex.sent = [];
    expect(engine.sendUserTextMessage("Brainstorm next steps together.")).toBe(true);
    expect(engine.getSnapshot().hopsExhausted).toBe(false);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    engine.disconnectAll();
  });

  test("authoritative Gemini ear inputTranscription triggers barge-in in a Gemini-only multi-agent room", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness();
    const gemA = makeAgent("seat-gem-a", "Gemini Zephyr", "gemini", { voice: "Zephyr" });
    const gemB = makeAgent("seat-gem-b", "Gemini Puck", "gemini", { voice: "Puck" });

    await engine.joinAgent({ agent: gemA, instructions: "Gem A", micMode: "open", muted: false, roomMode: "round-table" });
    await engine.joinAgent({ agent: gemB, instructions: "Gem B", micMode: "open", muted: false, roomMode: "round-table" });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.emitOpen();
    wsB.emitOpen();
    wsA.emitJson({ setupComplete: {} });
    wsB.emitJson({ setupComplete: {} });
    wsA.sent = [];
    wsB.sent = [];

    // Gem B holds the floor and is actively speaking.
    engine.triggerAgent(gemB.id, "Speak now.");
    wsB.emitJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: makePcmBase64(2400) } }] },
        outputTranscription: { text: "Here is a long explanation from Puck." },
      },
    });
    expect(engine.getSnapshot().speakingAgentId).toBe(gemB.id);
    expect(engine.getSnapshot().agents[gemB.id]?.state).toBe("speaking");

    // Authoritative Gemini ear (Gem A) hears user speech -> must barge in and stop Gem B!
    wsA.emitJson({
      serverContent: {
        inputTranscription: { text: "Hold on a second" },
      },
    });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents[gemB.id]?.state).toBe("listening");

    engine.disconnectAll();
  });

  test("mid-call joinAgent appends canonical checkpoint once on connect and never duplicates it on reconnect", async () => {
    installFakeBrowser();
    const { engine } = await createEngineHarness({
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 100,
      reconnectRandom: () => 0.5,
    });
    const ara = makeAgent("seat-ara", "Grok Ara", "grok", { voice: "Ara" });
    const rex = makeAgent("seat-rex", "Grok Rex", "grok", { voice: "Rex" });

    await engine.joinAgent({ agent: ara, instructions: "Ara base.", micMode: "open", muted: false, roomMode: "round-table" });
    const wsAra = FakeWebSocket.instances[0]!;
    wsAra.emitOpen();
    engine.sendUserTextMessage("First canonical turn.");

    // Mid-call joiner Rex joins with base instructions (no pre-baked canonicalTurns).
    await engine.joinAgent({ agent: rex, instructions: "Rex base.", micMode: "open", muted: false, roomMode: "round-table" });
    const wsRex1 = FakeWebSocket.instances[1]!;
    wsRex1.emitOpen();
    const initialUpdate = wsRex1.sent.find((m) => m.type === "session.update") as {
      session: { instructions: string };
    };
    const initialCheckpointMatches =
      initialUpdate.session.instructions.match(/Canonical ordered room transcript \(latest turns\):/g) ?? [];
    expect(initialCheckpointMatches).toHaveLength(1);
    expect(initialUpdate.session.instructions).toContain("First canonical turn.");

    // Trigger reconnect for Rex -> must still contain exactly one checkpoint block.
    wsRex1.emitClose(1006, "drop");
    await Bun.sleep(60);
    const wsRex2 = FakeWebSocket.instances[2]!;
    wsRex2.emitOpen();
    const reconnectUpdate = wsRex2.sent.find((m) => m.type === "session.update") as {
      session: { instructions: string };
    };
    const reconnectCheckpointMatches =
      reconnectUpdate.session.instructions.match(/Canonical ordered room transcript \(latest turns\):/g) ?? [];
    expect(reconnectCheckpointMatches).toHaveLength(1);

    engine.disconnectAll();
  });
});
