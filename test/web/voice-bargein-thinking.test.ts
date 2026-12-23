import { afterEach, describe, expect, test } from "bun:test";
import type {
  MicMode,
  RoomMode,
  VoiceAgentSlot,
  VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import type { VoiceDebugSnapshot } from "../../apps/web/src/features/voice/voice-debug.ts";
import type { VoiceCodexOfferResponse, VoiceProviderId, VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

interface EngineLike {
  getSnapshot(): VoiceRoomSnapshot;
  getDebugSnapshot(): VoiceDebugSnapshot;
  joinAgent(opts: {
    agent: VoiceAgentSlot;
    instructions: string;
    micMode: MicMode;
    muted: boolean;
    roomMode: RoomMode;
  }): Promise<void>;
  disconnectAll(): void;
  interruptAll(): void;
  triggerAgent(agentId: string, prompt?: string): void;
  sendUserTextMessage(text: string, preferredAgentId?: string): boolean;
  clearDebug(): void;
  subscribeDebug(cb: (s: VoiceDebugSnapshot) => void): () => void;
}

interface EngineOptionsLike {
  userTurnDispatchDelayMs?: number;
  floorLeaseIdleMs?: number;
  floorLeaseHardCapMs?: number;
  awaitFinalDispatchMs?: number;
  userSpeakingSafetyMs?: number;
  geminiDiscardBoundaryCapMs?: number;
  geminiEndOfTurnIdleMs?: number;
  speakingWatchdogRearmMs?: number;
  webrtcSuppressSilenceMs?: number;
  thinkingTimeoutMs?: number;
}

interface UserTranscriptCall {
  text: string;
  turnId?: string;
  isFinal?: boolean;
}

const VOICE_ENGINE_MODULE = "../../apps/web/src/features/voice/voice-engine.ts";

async function loadCtor(): Promise<
  new (callbacks: unknown, apiClient?: unknown, options?: EngineOptionsLike) => EngineLike
> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (callbacks: unknown, apiClient?: unknown, options?: EngineOptionsLike) => EngineLike;
  };
  return mod.VoiceRoomEngine;
}

class FakeTrack {
  enabled = true;
  stop() {}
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
  onended: (() => void) | null = null;
  connect() {}
  start() {}
  stop() {}
}

class FakeScriptProcessor {
  onaudioprocess: unknown = null;
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  state = "running";
  sampleRate = 48_000;
  currentTime = 0;
  outputLatency = 0;
  destination = {};
  async resume() {}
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
    return new FakeScriptProcessor();
  }
  createBuffer(_ch: number, length: number, sampleRate: number) {
    return { duration: length / sampleRate, copyToChannel() {} };
  }
  createBufferSource() {
    return new FakeBufferSource();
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

  constructor(
    public url: string,
    public protocols?: string | string[],
  ) {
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
}

class FakeRTCDataChannel {
  readyState: "connecting" | "open" | "closed" = "connecting";
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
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
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  localDescription: { sdp?: string } | null = null;
  dc: FakeRTCDataChannel | null = null;
  ontrack: unknown = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack() {}
  createDataChannel() {
    this.dc = new FakeRTCDataChannel();
    return this.dc;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0" };
  }
  async setLocalDescription(desc: { sdp?: string }) {
    this.localDescription = desc;
  }
  async setRemoteDescription() {}
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.connectionState = "closed";
  }
}

const g = globalThis as Record<string, unknown>;
const origWindow = g.window;
const origNavigator = g.navigator;
const origWebSocket = g.WebSocket;
const origRTC = g.RTCPeerConnection;

function installFakeBrowser() {
  FakeWebSocket.instances = [];
  FakeRTCPeerConnection.instances = [];
  g.window = {
    AudioContext: FakeAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  g.navigator = { mediaDevices: { getUserMedia: async () => new FakeMediaStream() } };
  g.WebSocket = FakeWebSocket;
  g.RTCPeerConnection = FakeRTCPeerConnection;
}

afterEach(() => {
  g.window = origWindow;
  g.navigator = origNavigator;
  g.WebSocket = origWebSocket;
  g.RTCPeerConnection = origRTC;
});

function pcm(sampleCount: number): string {
  return Buffer.alloc(sampleCount * 2).toString("base64");
}

function slot(id: string, name: string, provider: VoiceProviderId): VoiceAgentSlot {
  return {
    id,
    name,
    provider,
    model: provider === "gemini" ? "models/antigravity-voice" : provider === "codex" ? "gpt-realtime-1.5" : "grok-voice-realtime",
    voice: provider === "gemini" ? "Zephyr" : provider === "codex" ? "alloy" : "Eve",
    paletteId: "ember",
  };
}

function wsTypes(ws: FakeWebSocket | FakeRTCDataChannel): string[] {
  return ws.sent.map((m) => String(m.type ?? Object.keys(m)[0]));
}

async function makeRoom(agents: VoiceAgentSlot[], options?: EngineOptionsLike) {
  installFakeBrowser();
  const Ctor = await loadCtor();
  const userTranscripts: UserTranscriptCall[] = [];
  const assistantTranscripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];
  let createCalls = 0;
  const engine = new Ctor(
    {
      onSnapshotChange: () => {},
      onError: () => {},
      onUserTranscript: (text: string, meta?: { turnId?: string; isFinal?: boolean }) => {
        userTranscripts.push({ text, turnId: meta?.turnId, isFinal: meta?.isFinal });
      },
      onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) => {
        assistantTranscripts.push({ agentId, text, isFinal });
      },
      onToolSendToThread: async () => ({ ok: true }),
      onAnalysersReady: () => {},
    },
    {
      createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => {
        createCalls += 1;
        const session: VoiceSessionInfo = {
          provider: body.provider,
          transport: body.provider === "codex" ? "webrtc" : "websocket",
          model: body.model ?? "model",
          voice: body.voice ?? "voice",
          app: body.app ?? "voice-app",
          url: "wss://voice.example.invalid/ws",
          token: `tok-SYNTHETIC_FIXTURE-${createCalls}`,
        };
        return { session };
      },
      exchangeVoiceCodexOffer: async (): Promise<VoiceCodexOfferResponse> => ({
        sdp: "v=0\r\n",
        app: "voice-app",
        model: "gpt-realtime-1.5",
        voice: "alloy",
      }),
    },
    options,
  );
  for (const agent of agents) {
    await engine.joinAgent({
      agent,
      instructions: `${agent.name} base instructions.`,
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
  }
  const sockets = FakeWebSocket.instances;
  const dcs = FakeRTCPeerConnection.instances.map((pc) => pc.dc!);
  return { engine, sockets, dcs, userTranscripts, assistantTranscripts };
}

function sessionOf(engine: EngineLike, id: string): Record<string, unknown> {
  return (engine as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get(id)!;
}

describe("barge-in: Codex, Grok response ids and queued creates", () => {
  test("Codex barge-in sends response.cancel then output_audio_buffer.clear and holds the remote gate until cleared", async () => {
    const cx = slot("seat-cx", "Codex Voice", "codex");
    const { engine, dcs } = await makeRoom([cx], { webrtcSuppressSilenceMs: 1_500 });
    const [dc] = dcs as [FakeRTCDataChannel];
    dc.emitOpen();
    const session = sessionOf(engine, "seat-cx");
    const gate = new FakeGainNode();
    session.remoteGate = gate;

    dc.emitJson({ type: "response.created", response: { id: "resp-1" } });
    dc.emitJson({ type: "response.output_audio.delta", delta: pcm(24_000), item_id: "item-1", response_id: "resp-1" });
    dc.sent = [];

    dc.emitJson({ type: "input_audio_buffer.speech_started" });

    const types = dc.sent.map((m) => String(m.type));
    const cancelAt = types.indexOf("response.cancel");
    const clearAt = types.indexOf("output_audio_buffer.clear");
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(clearAt).toBeGreaterThan(cancelAt);
    expect(gate.gain.value).toBe(0);
    expect(engine.getDebugSnapshot().counters.bufferClears).toBe(1);

    dc.emitJson({ type: "output_audio_buffer.cleared" });
    expect(gate.gain.value).toBe(1);
    engine.disconnectAll();
  });

  test("Codex remote gate is released by the silence fallback when no cleared event arrives", async () => {
    const cx = slot("seat-cx", "Codex Voice", "codex");
    const { engine, dcs } = await makeRoom([cx], { webrtcSuppressSilenceMs: 60 });
    const [dc] = dcs as [FakeRTCDataChannel];
    dc.emitOpen();
    const session = sessionOf(engine, "seat-cx");
    const gate = new FakeGainNode();
    session.remoteGate = gate;
    dc.emitJson({ type: "response.created", response: { id: "resp-1" } });
    dc.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(gate.gain.value).toBe(0);
    await Bun.sleep(120);
    expect(gate.gain.value).toBe(1);
    engine.disconnectAll();
  });

});
