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

describe("floor lease and forceReleaseFloor", () => {
  test("a holder that produces no output loses the floor after the idle lease, gets cancelled, and the user turn goes to the next agent", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const { engine, sockets } = await makeRoom([eve, ara], {
      floorLeaseIdleMs: 60,
      userTurnDispatchDelayMs: 10,
      awaitFinalDispatchMs: 2_000,
    });
    const [wsEve, wsAra] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();

    // Eve (the ear) hears the user, a final transcript arrives, and Eve takes the floor.
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "What do you all think about tea?",
    });
    await Bun.sleep(25);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    // Eve accepted a response but never produces output.
    wsEve.emitJson({ type: "response.created", response: { id: "resp-eve-1" } });
    wsEve.sent = [];
    const araBefore = wsAra.sent.length;

    await Bun.sleep(120);

    // Lease expired: cancel sent, Eve back to listening, Ara now holds the floor with the user's words.
    expect(wsEve.sent.some((m) => m.type === "response.cancel")).toBe(true);
    const dbg = engine.getDebugSnapshot();
    expect(dbg.agents.find((a) => a.agentId === "seat-eve")!.state).toBe("listening");
    expect(dbg.counters.forcedReleases).toBeGreaterThanOrEqual(1);
    expect(dbg.events.some((e) => e.kind === "floor-force-release")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsAra.sent.slice(araBefore).some((m) => m.type === "response.create")).toBe(true);
    // Ara holds the user's words (delivered as canonical context when the final transcript landed).
    const araItems = wsAra.sent
      .filter((m) => m.type === "conversation.item.create")
      .map((m) => JSON.stringify(m));
    expect(araItems.some((t) => t.includes("What do you all think about tea?"))).toBe(true);

    engine.disconnectAll();
  });

  test("forced release clears openQuestionOwnerId and lastSpeakerId that point to the holder", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const { engine, sockets } = await makeRoom([eve, ara], { floorLeaseIdleMs: 50 });
    const [wsEve, wsAra] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();

    // Eve finishes a turn that ends in a question, so she owns the open question and is the last speaker.
    engine.triggerAgent("seat-eve");
    wsEve.emitJson({ type: "response.created", response: { id: "r1" } });
    wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Shall we begin?", response_id: "r1" });
    wsEve.emitJson({ type: "response.done", response: { id: "r1", status: "completed" } });
    const afterTurn = engine.getDebugSnapshot();
    expect(afterTurn.openQuestionOwnerId).toBe("seat-eve");
    expect(afterTurn.lastSpeakerId).toBe("seat-eve");

    // Round-table follow-up hands the floor back to Eve and she stalls.
    engine.triggerAgent("seat-eve");
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    await Bun.sleep(120);

    const after = engine.getDebugSnapshot();
    expect(after.floor.holderId).not.toBe("seat-eve");
    expect(after.openQuestionOwnerId).toBeNull();
    expect(after.lastSpeakerId).toBeNull();
    expect(after.agents.find((a) => a.agentId === "seat-eve")!.state).toBe("listening");
    engine.disconnectAll();
  });

  test("output chunks renew the lease; the hard cap still ends a talkative holder", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets } = await makeRoom([eve], {
      floorLeaseIdleMs: 70,
      floorLeaseHardCapMs: 220,
      thinkingTimeoutMs: 5_000,
    });
    const [wsEve] = sockets as [FakeWebSocket];
    wsEve.emitOpen();
    engine.triggerAgent("seat-eve");
    wsEve.emitJson({ type: "response.created", response: { id: "r1" } });

    // A transcript delta every 40 ms keeps the idle lease alive well past 70 ms.
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(40);
      wsEve.emitJson({ type: "response.output_audio_transcript.delta", delta: "word ", response_id: "r1" });
    }
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    // Output continues but the 220 ms hard cap fires.
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(40);
      wsEve.emitJson({ type: "response.output_audio_transcript.delta", delta: "more ", response_id: "r1" });
    }
    await Bun.sleep(30);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getDebugSnapshot().counters.forcedReleases).toBe(1);
    engine.disconnectAll();
  });
});

describe("forceReleaseFloor does not double-answer", () => {
  async function userTurn(opts: EngineOptionsLike) {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const { engine, sockets } = await makeRoom([eve, ara], { userTurnDispatchDelayMs: 10, awaitFinalDispatchMs: 2_000, ...opts });
    const [wsEve, wsAra] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "What do you all think about tea?",
    });
    await Bun.sleep(25);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    wsEve.emitJson({ type: "response.created", response: { id: "resp-eve-1" } });
    return { engine, wsEve, wsAra };
  }

  test("an idle release after the holder produced output does not redispatch to the next agent", async () => {
    const { engine, wsEve, wsAra } = await userTurn({ floorLeaseIdleMs: 80 });
    wsEve.emitJson({ type: "response.output_audio_transcript.delta", delta: "Tea is ", response_id: "resp-eve-1" });
    const araBefore = wsAra.sent.length;
    await Bun.sleep(180);
    expect(engine.getDebugSnapshot().counters.forcedReleases).toBeGreaterThanOrEqual(1);
    expect(wsAra.sent.slice(araBefore).some((m) => m.type === "response.create")).toBe(false);
    engine.disconnectAll();
  });

  test("a hard-cap release does not redispatch to the next agent", async () => {
    const { engine, wsEve, wsAra } = await userTurn({ floorLeaseIdleMs: 5_000, floorLeaseHardCapMs: 120 });
    const araBefore = wsAra.sent.length;
    await Bun.sleep(200);
    expect(engine.getDebugSnapshot().counters.forcedReleases).toBe(1);
    expect(wsEve.sent.some((m) => m.type === "response.cancel")).toBe(true);
    expect(wsAra.sent.slice(araBefore).some((m) => m.type === "response.create")).toBe(false);
    engine.disconnectAll();
  });
});

describe("exitThinking and suppressed-peer state reset", () => {
  test("exitThinking stops the watchdog, returns to listening and gives up a held floor", async () => {
    const zeph = slot("seat-zeph", "Zephyr", "gemini");
    const { engine, sockets } = await makeRoom([zeph], { thinkingTimeoutMs: 5_000, floorLeaseIdleMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();
    ws.emitJson({ setupComplete: {} });
    engine.triggerAgent("seat-zeph");
    const session = sessionOf(engine, "seat-zeph");
    expect(session.state).toBe("thinking");
    expect(session.thinkingTimer).not.toBeNull();
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-zeph");

    (engine as unknown as { exitThinking(s: unknown): void }).exitThinking(session);

    expect(session.state).toBe("listening");
    expect(session.thinkingTimer).toBeNull();
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    engine.disconnectAll();
  });

  test("a Gemini turnComplete that matches no branch no longer leaves the agent in thinking", async () => {
    const zeph = slot("seat-zeph", "Zephyr", "gemini");
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets } = await makeRoom([eve, zeph], { thinkingTimeoutMs: 5_000, floorLeaseIdleMs: 5_000 });
    const [wsEve, wsZeph] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsZeph.emitOpen();
    wsZeph.emitJson({ setupComplete: {} });
    // Another agent holds the floor while Gemini sits in thinking (stale trigger).
    engine.triggerAgent("seat-zeph");
    const session = sessionOf(engine, "seat-zeph");
    engine.triggerAgent("seat-eve");
    session.state = "thinking";
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    wsZeph.emitJson({ serverContent: { turnComplete: true } });

    expect(session.state).toBe("listening");
    expect(session.thinkingTimer).toBeNull();
    // Eve keeps the floor: exitThinking only releases the floor of the session itself.
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    engine.disconnectAll();
  });

  test("handing the floor to a peer returns thinking or speaking peers to listening", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const { engine, sockets } = await makeRoom([eve, ara], { thinkingTimeoutMs: 5_000, floorLeaseIdleMs: 5_000 });
    const [wsEve, wsAra] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();
    engine.triggerAgent("seat-ara");
    const ara1 = sessionOf(engine, "seat-ara");
    expect(ara1.state).toBe("thinking");

    (engine as unknown as { suppressPeerForHandoff(s: unknown): void }).suppressPeerForHandoff(ara1);

    expect(ara1.state).toBe("listening");
    expect(ara1.suppressedTurn).toBe(true);
    expect(ara1.thinkingTimer).toBeNull();
    engine.disconnectAll();
  });
});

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

  test("events of a cancelled response id are dropped and cannot end the next response", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets, assistantTranscripts } = await makeRoom([eve], { thinkingTimeoutMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();
    engine.triggerAgent("seat-eve");
    ws.emitJson({ type: "response.created", response: { id: "old-1" } });
    ws.emitJson({ type: "response.output_audio_transcript.delta", delta: "Old words", response_id: "old-1" });
    expect(assistantTranscripts.at(-1)?.text).toBe("Old words");

    engine.interruptAll();
    expect(ws.sent.some((m) => m.type === "response.cancel")).toBe(true);
    const before = assistantTranscripts.length;

    // A new response starts. Late events of the cancelled one must not touch it.
    engine.triggerAgent("seat-eve");
    ws.emitJson({ type: "response.created", response: { id: "new-2" } });
    ws.emitJson({ type: "response.output_audio_transcript.delta", delta: "stale tail", response_id: "old-1" });
    ws.emitJson({ type: "response.output_audio.delta", delta: pcm(2_400), response_id: "old-1" });
    ws.emitJson({ type: "response.done", response: { id: "old-1", status: "cancelled" } });

    expect(assistantTranscripts.length).toBe(before);
    expect(sessionOf(engine, "seat-eve").hasActiveResponse).toBe(true);
    expect(engine.getDebugSnapshot().counters.droppedChunks).toBeGreaterThanOrEqual(3);

    // Events of the active response still flow.
    ws.emitJson({ type: "response.output_audio_transcript.delta", delta: "Fresh", response_id: "new-2" });
    expect(assistantTranscripts.at(-1)?.text).toBe("Fresh");
    engine.disconnectAll();
  });

  test("barge-in while response.create is in flight cancels the response as soon as response.created arrives", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets } = await makeRoom([eve], { thinkingTimeoutMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();
    engine.triggerAgent("seat-eve");
    expect(ws.sent.some((m) => m.type === "response.create")).toBe(true);
    ws.sent = [];

    // The user cuts in before the provider answered the create.
    engine.interruptAll();
    expect(ws.sent.some((m) => m.type === "response.cancel")).toBe(false);

    ws.emitJson({ type: "response.created", response: { id: "late-1" } });
    const cancels = ws.sent.filter((m) => m.type === "response.cancel");
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.response_id).toBe("late-1");
    // Audio of that response is dropped.
    ws.emitJson({ type: "response.output_audio.delta", delta: pcm(2_400), response_id: "late-1" });
    expect(engine.getDebugSnapshot().counters.droppedChunks).toBeGreaterThanOrEqual(1);
    engine.disconnectAll();
  });

  test("an already-active error queues the create and sends it on the next response.done", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets } = await makeRoom([eve], { thinkingTimeoutMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();
    engine.triggerAgent("seat-eve");
    ws.sent = [];

    ws.emitJson({
      type: "error",
      error: { code: "conversation_already_has_active_response", message: "Conversation already has an active response" },
    });
    expect(ws.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getDebugSnapshot().counters.createsRejected).toBe(1);

    ws.emitJson({ type: "response.done", response: { id: "blocking-1", status: "completed" } });
    expect(ws.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    engine.disconnectAll();
  });
});

describe("barge-in: Gemini discardUntilBoundary", () => {
  async function geminiRoom(options?: EngineOptionsLike) {
    const zeph = slot("seat-zeph", "Zephyr", "gemini");
    const room = await makeRoom([zeph], { thinkingTimeoutMs: 5_000, floorLeaseIdleMs: 5_000, ...options });
    const [ws] = room.sockets as [FakeWebSocket];
    ws.emitOpen();
    ws.emitJson({ setupComplete: {} });
    ws.sent = [];
    return { ...room, ws };
  }

  const triggerFrames = (ws: FakeWebSocket) =>
    ws.sent.filter((m) => (m.clientContent as { turnComplete?: boolean } | undefined)?.turnComplete === true);

  test("drops old model output after a barge-in and sends the queued trigger at the boundary", async () => {
    const { engine, ws, assistantTranscripts } = await geminiRoom();
    engine.triggerAgent("seat-zeph");
    ws.emitJson({ serverContent: { modelTurn: { parts: [{ text: "Old answer part one. " }] } } });
    expect(assistantTranscripts.at(-1)?.text).toContain("Old answer");
    ws.sent = [];
    const before = assistantTranscripts.length;

    // The user starts speaking: Gemini transcribes it while the old turn still drains.
    ws.emitJson({ serverContent: { inputTranscription: { text: "wait a moment" } } });
    expect(sessionOf(engine, "seat-zeph").discardUntilBoundary).toBe(true);

    ws.emitJson({ serverContent: { modelTurn: { parts: [{ text: "stale tail" }] } } });
    ws.emitJson({ serverContent: { outputTranscription: { text: "stale transcript" } } });
    expect(assistantTranscripts.length).toBe(before);
    expect(engine.getDebugSnapshot().counters.droppedChunks).toBeGreaterThanOrEqual(2);

    // Dispatching the new user turn must wait for the boundary and must not clear the flag.
    engine.sendUserTextMessage("hello Zephyr");
    expect(sessionOf(engine, "seat-zeph").discardUntilBoundary).toBe(true);
    expect(triggerFrames(ws)).toHaveLength(0);

    ws.emitJson({ serverContent: { turnComplete: true } });
    expect(sessionOf(engine, "seat-zeph").discardUntilBoundary).toBe(false);
    const sent = triggerFrames(ws);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain("hello Zephyr");
    // The boundary frame of the old turn did not end the new turn.
    expect(sessionOf(engine, "seat-zeph").state).toBe("thinking");
    engine.disconnectAll();
  });

  test("the queued trigger is sent after the 4 s cap even if no boundary arrives", async () => {
    const { engine, ws } = await geminiRoom({ geminiDiscardBoundaryCapMs: 50 });
    engine.triggerAgent("seat-zeph");
    ws.emitJson({ serverContent: { modelTurn: { parts: [{ text: "Old answer. " }] } } });
    ws.emitJson({ serverContent: { inputTranscription: { text: "stop" } } });
    ws.sent = [];
    engine.sendUserTextMessage("new question");
    expect(triggerFrames(ws)).toHaveLength(0);
    await Bun.sleep(100);
    expect(sessionOf(engine, "seat-zeph").discardUntilBoundary).toBe(false);
    expect(triggerFrames(ws)).toHaveLength(1);
    engine.disconnectAll();
  });

  test("a provider interrupted frame is itself the boundary and starts no discard window", async () => {
    const { engine, ws } = await geminiRoom();
    engine.triggerAgent("seat-zeph");
    ws.emitJson({ serverContent: { modelTurn: { parts: [{ text: "Old answer. " }] } } });
    ws.emitJson({ serverContent: { interrupted: true } });
    expect(sessionOf(engine, "seat-zeph").discardUntilBoundary).toBe(false);
    engine.disconnectAll();
  });

  test("Gemini speaking watchdog re-arms while a response is active and ends the turn after drained playback and idle", async () => {
    const { engine, ws } = await geminiRoom({ geminiEndOfTurnIdleMs: 60, speakingWatchdogRearmMs: 40 });
    engine.triggerAgent("seat-zeph");
    ws.emitJson({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm(240) } }] } } });
    const session = sessionOf(engine, "seat-zeph");
    expect(session.state).toBe("speaking");
    // No turnComplete ever arrives. The watchdog must not give up, and must not hang forever.
    await Bun.sleep(400);
    expect(session.hasActiveResponse).toBe(false);
    expect(session.state).toBe("listening");
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    engine.disconnectAll();
  });
});

describe("non-ear dispatch waits for the final user transcript", () => {
  async function twoGrokRoom(options?: EngineOptionsLike) {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const room = await makeRoom([eve, ara], {
      userTurnDispatchDelayMs: 15,
      thinkingTimeoutMs: 5_000,
      floorLeaseIdleMs: 5_000,
      ...options,
    });
    const [wsEve, wsAra] = room.sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();
    wsEve.sent = [];
    wsAra.sent = [];
    return { ...room, wsEve, wsAra };
  }

  test("holds the dispatch until the final transcript arrives and sends the user line with the trigger", async () => {
    const { engine, wsEve, wsAra } = await twoGrokRoom({ awaitFinalDispatchMs: 2_000 });
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "conversation.item.input_audio_transcription.delta", delta: "Ara what do" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    await Bun.sleep(50);

    // Interim text only: Ara is not triggered yet.
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getDebugSnapshot().activeUserTurn.awaitingFinalForDispatch).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara what do you think about tea?",
    });

    expect(engine.getDebugSnapshot().activeUserTurn.awaitingFinalForDispatch).toBe(false);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    const lines = wsAra.sent.filter((m) => m.type === "conversation.item.create").map((m) => JSON.stringify(m));
    expect(lines.some((t) => t.includes("Ara what do you think about tea?"))).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    engine.disconnectAll();
  });

  test("falls back to the interim text after the timeout when no final transcript arrives", async () => {
    const { engine, wsEve, wsAra } = await twoGrokRoom({ awaitFinalDispatchMs: 60 });
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "conversation.item.input_audio_transcription.delta", delta: "Ara tell me a joke" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    await Bun.sleep(30);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    await Bun.sleep(120);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    const lines = wsAra.sent.filter((m) => m.type === "conversation.item.create").map((m) => JSON.stringify(m));
    expect(lines.some((t) => t.includes("Ara tell me a joke"))).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    engine.disconnectAll();
  });
});

describe("user transcripts: Gemini finals, unique turn ids, stuck userSpeaking", () => {
  test("Gemini inputTranscription finished:true is emitted as a final transcript and the next utterance starts a new turn", async () => {
    const zeph = slot("seat-zeph", "Zephyr", "gemini");
    const { engine, sockets, userTranscripts } = await makeRoom([zeph], { thinkingTimeoutMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();
    ws.emitJson({ setupComplete: {} });

    ws.emitJson({ serverContent: { inputTranscription: { text: "hello" } } });
    ws.emitJson({ serverContent: { inputTranscription: { text: "hello there" } } });
    ws.emitJson({ serverContent: { inputTranscription: { text: "hello there Zephyr", finished: true } } });
    const first = userTranscripts.filter((t) => t.turnId === userTranscripts[0]!.turnId);
    expect(first.at(-1)).toMatchObject({ text: "hello there Zephyr", isFinal: true });

    // A barge-in utterance after the final one must not be dropped as a late interim.
    ws.emitJson({ serverContent: { inputTranscription: { text: "and one more thing" } } });
    ws.emitJson({ serverContent: { inputTranscription: { text: "and one more thing please", finished: true } } });
    const second = userTranscripts.at(-1)!;
    expect(second).toMatchObject({ text: "and one more thing please", isFinal: true });
    expect(second.turnId).not.toBe(userTranscripts[0]!.turnId);
    // The draft was reset, so the second turn does not carry the first one's words.
    expect(userTranscripts.some((t) => t.turnId === second.turnId && t.text.includes("hello"))).toBe(false);
    engine.disconnectAll();
  });

  test("user turn ids carry a per-engine id so a reload never collides with saved room turns", async () => {
    const zeph = slot("seat-zeph", "Zephyr", "gemini");
    const roomA = await makeRoom([zeph], { thinkingTimeoutMs: 5_000 });
    const [wsA] = roomA.sockets as [FakeWebSocket];
    wsA.emitOpen();
    wsA.emitJson({ setupComplete: {} });
    wsA.emitJson({ serverContent: { inputTranscription: { text: "first run", finished: true } } });
    const idA = roomA.userTranscripts[0]!.turnId!;
    roomA.engine.disconnectAll();

    const roomB = await makeRoom([zeph], { thinkingTimeoutMs: 5_000 });
    const [wsB] = roomB.sockets as [FakeWebSocket];
    wsB.emitOpen();
    wsB.emitJson({ setupComplete: {} });
    wsB.emitJson({ serverContent: { inputTranscription: { text: "second run", finished: true } } });
    const idB = roomB.userTranscripts[0]!.turnId!;

    expect(idA).toMatch(/^user-turn-[a-z0-9]+-\d+$/);
    expect(idB).toMatch(/^user-turn-[a-z0-9]+-\d+$/);
    expect(idA).not.toBe("user-turn-1");
    expect(idB).not.toBe("user-turn-1");
    expect(idA).not.toBe(idB);
    roomB.engine.disconnectAll();
  });

  test("speech_stopped from the ear is not swallowed while its own agent is speaking, and a lost speech_stopped resets after the safety timeout", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const { engine, sockets } = await makeRoom([eve], { userSpeakingSafetyMs: 60, thinkingTimeoutMs: 5_000 });
    const [ws] = sockets as [FakeWebSocket];
    ws.emitOpen();

    // The ear holds the floor and is speaking, then the user speaks and stops.
    engine.triggerAgent("seat-eve");
    ws.emitJson({ type: "response.created", response: { id: "r1" } });
    sessionOf(engine, "seat-eve").state = "speaking";
    ws.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(engine.getDebugSnapshot().userSpeaking).toBe(true);
    ws.emitJson({ type: "input_audio_buffer.speech_stopped" });
    expect(engine.getDebugSnapshot().userSpeaking).toBe(false);

    // A lost speech_stopped must not block agents forever.
    ws.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(engine.getDebugSnapshot().userSpeaking).toBe(true);
    await Bun.sleep(120);
    expect(engine.getDebugSnapshot().userSpeaking).toBe(false);
    expect(engine.getDebugSnapshot().events.some((e) => e.kind === "user-speaking-safety-reset")).toBe(true);
    engine.disconnectAll();
  });
});

describe("engine debug surface", () => {
  test("getDebugSnapshot reports floor, ear, modes, per-agent table and counters; subscribeDebug is throttled", async () => {
    const eve = slot("seat-eve", "Grok Eve", "grok");
    const ara = slot("seat-ara", "Grok Ara", "grok");
    const { engine, sockets } = await makeRoom([eve, ara], { thinkingTimeoutMs: 5_000, floorLeaseIdleMs: 5_000 });
    const [wsEve, wsAra] = sockets as [FakeWebSocket, FakeWebSocket];
    wsEve.emitOpen();
    wsAra.emitOpen();
    const seen: VoiceDebugSnapshot[] = [];
    const off = engine.subscribeDebug((s) => seen.push(s));

    engine.triggerAgent("seat-ara");
    wsAra.emitJson({ type: "response.created", response: { id: "r1" } });
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });

    const snap = engine.getDebugSnapshot();
    expect(snap.roomMode).toBe("round-table");
    expect(snap.micMode).toBe("open");
    expect(snap.earId).toBe("seat-eve");
    expect(snap.userSpeaking).toBe(true);
    expect(snap.agents.map((a) => a.agentId).sort()).toEqual(["seat-ara", "seat-eve"]);
    expect(snap.agents.find((a) => a.agentId === "seat-eve")!.isEar).toBe(true);
    expect(snap.counters.floorGrants).toBeGreaterThanOrEqual(1);
    expect(snap.counters.bargeIns).toBeGreaterThanOrEqual(1);
    expect(snap.counters.createsSent).toBeGreaterThanOrEqual(1);
    expect(snap.events.some((e) => e.kind === "floor-grant")).toBe(true);
    expect(snap.events.some((e) => e.direction === "out" && e.kind === "response.create")).toBe(true);
    expect(snap.events.some((e) => e.direction === "in" && e.kind === "response.created")).toBe(true);
    // No credential-shaped value ever reaches the log.
    expect(JSON.stringify(snap)).not.toContain("SYNTHETIC_FIXTURE");

    // Many events in a burst reach the subscriber at most a handful of times.
    expect(seen.length).toBeLessThanOrEqual(3);
    off();
    engine.clearDebug();
    expect(engine.getDebugSnapshot().events.length).toBe(0);
    engine.disconnectAll();
  });
});
