import { afterEach, describe, expect, test } from "bun:test";
import {
  findExcludedAgents,
  findMentionedAgents,
  hasDeferredFollowUpCue,
  ROUND_TABLE_COOLDOWN_MS,
  routeAddressees,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import type { VoiceCodexOfferResponse, VoiceProviderId, VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

interface VoiceRoomEngineLike {
  getSnapshot(): VoiceRoomSnapshot;
  getAuthoritativeEarId(): string | null;
  joinAgent(opts: {
    agent: VoiceAgentSlot;
    instructions: string;
    micMode: MicMode;
    muted: boolean;
    roomMode: RoomMode;
  }): Promise<void>;
  disconnectAll(): void;
  interruptAll(): void;
  setRoomMode(mode: RoomMode): void;
  sendUserTextMessage(text: string, preferredAgentId?: string): boolean;
}

interface VoiceRoomEngineOptionsLike {
  userTurnDispatchDelayMs?: number;
  maxBotToBotTurns?: number;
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
    return new FakeScriptProcessor();
  }
  createBuffer(_ch: number, length: number, sampleRate: number) {
    return {
      duration: length / sampleRate,
      copyToChannel() {},
    };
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
  remoteDescription: unknown = null;
  dc: FakeRTCDataChannel | null = null;
  ontrack: ((ev: { streams: unknown[] }) => void) | null = null;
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
  async setRemoteDescription(desc: unknown) {
    this.remoteDescription = desc;
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.connectionState = "closed";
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

function makePcmBase64(sampleCount: number): string {
  const bytes = new Uint8Array(sampleCount * 2);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function makeGrokAgent(id: string, name: string, voice: string): VoiceAgentSlot {
  return {
    id,
    name,
    provider: "grok",
    model: "grok-voice-realtime",
    voice,
    paletteId: voice === "Eve" ? "ember" : "violet",
  };
}

async function createTwoGrokRoom(options?: VoiceRoomEngineOptionsLike) {
  installFakeBrowser();
  const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
  let createCalls = 0;
  const assistantTranscripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];

  const engine = new VoiceRoomEngine(
    {
      onSnapshotChange: () => {},
      onError: () => {},
      onUserTranscript: () => {},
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
          transport: "websocket",
          model: body.model ?? "grok-voice-realtime",
          voice: body.voice ?? "Eve",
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

  const eve = makeGrokAgent("seat-eve", "Grok Eve", "Eve");
  const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");

  await engine.joinAgent({
    agent: eve,
    instructions: "Eve base instructions.",
    micMode: "open",
    muted: false,
    roomMode: "round-table",
  });
  await engine.joinAgent({
    agent: ara,
    instructions: "Ara base instructions.",
    micMode: "open",
    muted: false,
    roomMode: "round-table",
  });

  const [wsEve, wsAra] = FakeWebSocket.instances;
  wsEve!.emitOpen();
  wsAra!.emitOpen();
  wsEve!.sent = [];
  wsAra!.sent = [];

  return { engine, eve, ara, wsEve: wsEve!, wsAra: wsAra!, assistantTranscripts };
}

function getCreatedItemTexts(ws: FakeWebSocket): string[] {
  return ws.sent
    .filter((m) => m.type === "conversation.item.create")
    .map((m) => {
      const item = m.item as { content?: Array<{ text?: string }> } | undefined;
      return item?.content?.[0]?.text ?? "";
    });
}

describe("Bug 1: Grok authoritative ear prevents duplicate triggers and interrupted-turn loops", () => {
  test("does not inject duplicate user text or double-trigger response.create when Grok ear auto-responds to a clean user turn", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });
    expect(engine.getAuthoritativeEarId()).toBe("seat-eve");

    // Eve finishes her Medieval Spawn turn cleanly.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Medieval Spawn was a cursed knight." });
    wsEve.emitJson({ type: "response.done" });
    wsEve.sent = [];
    wsAra.sent = [];

    // User asks a follow-up question; Grok ignores create_response: false and auto-creates a response on speech_stopped.
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Okay, do they have, uh, any crossovers with Constantine?",
    });

    await Bun.sleep(60);

    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    // Eve captured raw audio and already auto-started a clean response: no duplicate user text, cancel, or response.create.
    expect(getCreatedItemTexts(wsEve)).toHaveLength(0);
    expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    // Peer Ara receives the canonical user turn silently without being triggered.
    expect(getCreatedItemTexts(wsAra)).toEqual([
      "[Turn #2 · You]: Okay, do they have, uh, any crossovers with Constantine?",
    ]);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("cancels stale Grok auto-response after interruption, injects new user question, and sends latest-only instructions", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });

    // Eve is mid-turn talking about Medieval Spawn.
    const twoSecPcm = makePcmBase64(48_000);
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-eve-1",
      delta: "Medieval Spawn is Sir John of York who made a pact with Malebolgia in the Dark Ages.",
    });
    wsEve.emitJson({ type: "response.output_audio.delta", item_id: "item-eve-1", delta: twoSecPcm });

    // User interrupts Eve.
    audioContexts[0]!.currentTime = 0.82;
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });

    // Grounding notice must explicitly forbid repeating or continuing the interrupted reply.
    const groundingTexts = getCreatedItemTexts(wsEve);
    expect(groundingTexts.some((t) => t.includes("[Room grounding · Turn #1]"))).toBe(true);
    expect(groundingTexts.some((t) => t.includes("Do NOT repeat or continue your interrupted reply"))).toBe(true);

    wsEve.sent = [];
    wsAra.sent = [];

    // User finishes speaking; Grok auto-starts a stale response before transcription completes.
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "You just repeated yourself, Eve. I asked a question. Can you see it?",
    });

    // Engine must cancel the stale response, inject the authoritative new user turn, and instruct Eve to answer only it.
    expect(wsEve.sent.map((m) => m.type)).toEqual([
      "response.cancel",
      "conversation.item.create",
      "response.create",
    ]);
    expect(getCreatedItemTexts(wsEve)).toEqual([
      "[Turn #2 · You]: You just repeated yourself, Eve. I asked a question. Can you see it?",
    ]);
    const respCreate = wsEve.sent.find((m) => m.type === "response.create") as {
      response?: { instructions?: string };
    };
    expect(respCreate.response?.instructions).toContain("Eve base instructions.");
    expect(respCreate.response?.instructions).toContain("Answer ONLY the latest user message");
    expect(respCreate.response?.instructions).toContain("Do NOT repeat or continue");
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    engine.disconnectAll();
  });

  test("ignores in-flight audio, transcript, and response.done from cancelled stale turn until recovery response.created arrives (round-table and direct)", async () => {
    for (const mode of ["round-table", "direct"] as const) {
      const { engine, wsEve, assistantTranscripts } = await createTwoGrokRoom({
        userTurnDispatchDelayMs: 40,
      });

      // Eve is mid-turn and user interrupts her.
      const twoSecPcm = makePcmBase64(48_000);
      wsEve.emitJson({ type: "response.created" });
      wsEve.emitJson({
        type: "response.output_audio_transcript.delta",
        item_id: "item-eve-old",
        delta: "Medieval Spawn is Sir John of York.",
      });
      wsEve.emitJson({ type: "response.output_audio.delta", item_id: "item-eve-old", delta: twoSecPcm });
      audioContexts[0]!.currentTime = 0.8;
      wsEve.emitJson({ type: "input_audio_buffer.speech_started" });

      wsEve.sent = [];
      assistantTranscripts.length = 0;

      // User finishes speaking; Grok ear auto-starts a stale response before transcription completes.
      wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
      wsEve.emitJson({ type: "response.created" });

      // If testing direct mode, switch before stale recovery completes (Eve already holds floor).
      if (mode === "direct") {
        engine.setRoomMode("direct");
        wsEve.sent = [];
      }

      wsEve.emitJson({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Eve, can you see my new question?",
      });

      expect(wsEve.sent.map((m) => m.type)).toEqual([
        "response.cancel",
        "conversation.item.create",
        "response.create",
      ]);
      const recoveryCreate = wsEve.sent.find((m) => m.type === "response.create") as {
        response?: { instructions?: string };
      };
      expect(recoveryCreate.response?.instructions).toContain("Eve base instructions.");
      expect(recoveryCreate.response?.instructions).toContain("Answer ONLY the latest user message");

      // In-flight events from the cancelled stale response arrive BEFORE recovery response.created.
      wsEve.sent = [];
      wsEve.emitJson({
        type: "response.output_audio.delta",
        item_id: "item-eve-stale",
        delta: makePcmBase64(24_000),
      });
      wsEve.emitJson({
        type: "response.output_audio_transcript.delta",
        item_id: "item-eve-stale",
        delta: "Continuing stale Medieval Spawn reply...",
      });
      wsEve.emitJson({
        type: "response.output_audio_transcript.done",
        item_id: "item-eve-stale",
        transcript: "Continuing stale Medieval Spawn reply...",
      });
      wsEve.emitJson({
        type: "response.done",
        response: { status: "cancelled" },
      });

      // Stale events must NOT leak transcripts, drop state to listening, or release the floor.
      expect(assistantTranscripts).toHaveLength(0);
      expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
      expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");

      // Now the recovery response.created arrives and delivers the clean reply.
      wsEve.emitJson({ type: "response.created" });
      expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);
      wsEve.emitJson({
        type: "response.output_audio_transcript.done",
        item_id: "item-eve-clean",
        transcript: "Yes, I see your new question now!",
      });
      wsEve.emitJson({ type: "response.done", response: { status: "completed" } });

      expect(assistantTranscripts).toEqual([
        { agentId: "seat-eve", text: "Yes, I see your new question now!", isFinal: true },
      ]);

      engine.disconnectAll();
    }
  });

  test("reconciles Grok ear when response.done arrives before user transcription while audio is still playing", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });

    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.created" });
    // Queue 2 seconds of PCM audio so playback is still active when response.done arrives.
    wsEve.emitJson({
      type: "response.output_audio.delta",
      item_id: "item-eve-early",
      delta: makePcmBase64(48_000),
    });
    wsEve.emitJson({
      type: "response.output_audio_transcript.done",
      item_id: "item-eve-early",
      transcript: "Premature Eve reply before transcript.",
    });
    wsEve.emitJson({ type: "response.done", response: { status: "completed" } });

    // Eve still holds floor while queued PCM plays.
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    wsEve.sent = [];
    wsAra.sent = [];

    // Late user transcript actually addressed Ara -> must still reroute cleanly to Ara.
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, what do you think about Constantine?",
    });

    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(getCreatedItemTexts(wsAra)).toEqual([
      "[Turn #1 · You]: Ara, what do you think about Constantine?",
    ]);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("preserves interruptedBeforeUserTurn when speech_stopped arrives before cancelled response.done", async () => {
    const { engine, wsEve } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });

    // Eve is mid-turn and user interrupts her.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-eve-int",
      delta: "Medieval Spawn lore that gets interrupted.",
    });
    wsEve.emitJson({
      type: "response.output_audio.delta",
      item_id: "item-eve-int",
      delta: makePcmBase64(48_000),
    });
    audioContexts[0]!.currentTime = 0.5;
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.sent = [];

    // speech_stopped arrives BEFORE the interrupted response's cancelled response.done.
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.done", response: { status: "cancelled" } });

    // Next, Grok auto-creates a stale response and transcription completes.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Actually, tell me about Constantine instead.",
    });

    // interruptedBeforeUserTurn must still have been true, triggering stale recovery.
    expect(wsEve.sent.map((m) => m.type)).toEqual([
      "response.cancel",
      "conversation.item.create",
      "response.create",
    ]);
    const respCreate = wsEve.sent.find((m) => m.type === "response.create") as {
      response?: { instructions?: string };
    };
    expect(respCreate.response?.instructions).toContain("Eve base instructions.");
    expect(respCreate.response?.instructions).toContain("Answer ONLY the latest user message");

    engine.disconnectAll();
  });

  test("dispatches immediately on speech_stopped when user transcription completes before speech_stopped", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });

    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    // Final user transcript arrives BEFORE speech_stopped.
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, what do you think about Constantine?",
    });

    // Still speaking, so not dispatched yet.
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // speech_stopped arrives -> must dispatch immediately to Ara instead of letting Eve claim floor.
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // If Grok ear still emits an unrequested response.created during a directAddressedTurn
    // in round-table mode, it is cancelled immediately WITHOUT adding Eve to speakerQueue.
    wsEve.sent = [];
    wsEve.emitJson({ type: "response.created" });
    expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    // Once Ara finishes, Eve must NOT be triggered from speakerQueue.
    wsEve.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Constantine is a classic Vertigo antihero.",
    });
    wsAra.emitJson({ type: "response.done", response: { status: "completed" } });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("recovers when premature dispatch timer fires before Grok ear transcription completes", async () => {
    const { engine, wsEve } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25 });

    // Eve finishes Medieval Spawn.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Medieval Spawn lore." });
    wsEve.emitJson({ type: "response.done" });
    wsEve.sent = [];

    // User stops speaking and the dispatch timer fires before transcription arrives.
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    await Bun.sleep(45);
    wsEve.emitJson({ type: "response.created" });

    wsEve.sent = [];
    // Late user transcription arrives with the actual question.
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "I also remember in one of the DC cartoon movies that Constantine had another orange demon with him.",
    });

    expect(wsEve.sent.map((m) => m.type)).toEqual([
      "response.cancel",
      "conversation.item.create",
      "response.create",
    ]);
    expect(getCreatedItemTexts(wsEve)[0]).toContain("Constantine had another orange demon with him");
    const respCreate = wsEve.sent.find((m) => m.type === "response.create") as {
      response?: { instructions?: string };
    };
    expect(respCreate.response?.instructions).toContain("Answer ONLY the latest user message");

    engine.disconnectAll();
  });

  test("cancels Eve premature auto-response and routes cleanly to Ara when user addresses Ara", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 40 });

    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Ara, what do you think about Constantine?",
    });

    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(1);
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(getCreatedItemTexts(wsAra)).toEqual([
      "[Turn #1 · You]: Ara, what do you think about Constantine?",
    ]);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    engine.disconnectAll();
  });

  test("defers stale recovery when transcript arrives between premature response.create #1 and response.created #1", async () => {
    const { engine, wsEve, assistantTranscripts } = await createTwoGrokRoom({
      userTurnDispatchDelayMs: 25,
    });

    // Eve finishes turn 1 cleanly.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Medieval Spawn lore." });
    wsEve.emitJson({ type: "response.done", response: { status: "completed" } });
    wsEve.sent = [];
    assistantTranscripts.length = 0;

    // User stops speaking and the dispatch timer fires response.create #1 before transcription completes.
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    await Bun.sleep(45);
    expect(wsEve.sent.map((m) => m.type)).toEqual(["response.create"]);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");

    // Transcription completes DURING the WebSocket RTT window BEFORE response.created #1 returns.
    wsEve.sent = [];
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Tell me about Constantine's orange demon ally.",
    });

    // Must inject the authoritative user turn now, WITHOUT sending a colliding response.create #2 yet.
    expect(wsEve.sent.map((m) => m.type)).toEqual(["conversation.item.create"]);
    expect(getCreatedItemTexts(wsEve)).toEqual([
      "[Turn #2 · You]: Tell me about Constantine's orange demon ally.",
    ]);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");

    // When response.created #1 arrives, cancel #1 and send recovery response.create #2 immediately.
    wsEve.sent = [];
    wsEve.emitJson({ type: "response.created" });
    expect(wsEve.sent.map((m) => m.type)).toEqual(["response.cancel", "response.create"]);
    const recoveryCreate = wsEve.sent.find((m) => m.type === "response.create") as {
      response?: { instructions?: string };
    };
    expect(recoveryCreate.response?.instructions).toContain("Eve base instructions.");
    expect(recoveryCreate.response?.instructions).toContain("Answer ONLY the latest user message");

    // Late events from cancelled #1 arriving before response.created #2 must be ignored.
    wsEve.sent = [];
    wsEve.emitJson({
      type: "response.output_audio_transcript.delta",
      item_id: "item-eve-r1",
      delta: "Stale response from #1...",
    });
    wsEve.emitJson({ type: "response.done", response: { status: "cancelled" } });
    expect(assistantTranscripts).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");

    // Recovery response.created #2 arrives and delivers the clean reply.
    wsEve.emitJson({ type: "response.created" });
    expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);
    wsEve.emitJson({
      type: "response.output_audio_transcript.done",
      item_id: "item-eve-r2",
      transcript: "That is Etrigan the Demon, bound to Jason Blood.",
    });
    wsEve.emitJson({ type: "response.done", response: { status: "completed" } });
    expect(assistantTranscripts).toEqual([
      { agentId: "seat-eve", text: "That is Etrigan the Demon, bound to Jason Blood.", isFinal: true },
    ]);

    engine.disconnectAll();
  });

  test("ignores late cancelled response.done when speech_stopped dispatches immediately after interruption (round-table and direct)", async () => {
    for (const mode of ["round-table", "direct"] as const) {
      const { engine, wsEve, assistantTranscripts } = await createTwoGrokRoom({
        userTurnDispatchDelayMs: 40,
      });

      // Eve is mid-turn and user interrupts her.
      wsEve.emitJson({ type: "response.created" });
      wsEve.emitJson({
        type: "response.output_audio_transcript.delta",
        item_id: "item-eve-int",
        delta: "Medieval Spawn lore that gets interrupted.",
      });
      wsEve.emitJson({
        type: "response.output_audio.delta",
        item_id: "item-eve-int",
        delta: makePcmBase64(48_000),
      });
      audioContexts[0]!.currentTime = 0.5;
      wsEve.emitJson({ type: "input_audio_buffer.speech_started" });

      if (mode === "direct") {
        engine.setRoomMode("direct");
      }

      wsEve.sent = [];
      assistantTranscripts.length = 0;

      // Final transcript arrives BEFORE speech_stopped; this clears suppressedTurn while interruptedBeforeUserTurn stays true.
      wsEve.emitJson({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "Eve, tell me about Constantine instead.",
      });
      expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

      // speech_stopped dispatches immediately BEFORE the interrupted turn's late cancelled response.done arrives.
      wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
      expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
      expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");
      expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(1);
      const respCreate = wsEve.sent.find((m) => m.type === "response.create") as {
        response?: { instructions?: string };
      };
      expect(respCreate.response?.instructions).toContain("Eve base instructions.");
      expect(respCreate.response?.instructions).toContain("Answer ONLY the latest user message");

      // Late cancelled response.done (and stale transcript) from the interrupted turn arrive BEFORE new response.created.
      wsEve.sent = [];
      wsEve.emitJson({
        type: "response.output_audio_transcript.delta",
        item_id: "item-eve-int",
        delta: "Stale tail from interrupted turn...",
      });
      wsEve.emitJson({ type: "response.done", response: { status: "cancelled" } });

      // Must remain guarded: no leaked transcript, floor retained, state stays thinking.
      expect(assistantTranscripts).toHaveLength(0);
      expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
      expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("thinking");

      // Now the recovery response.created arrives and delivers the clean reply.
      wsEve.emitJson({ type: "response.created" });
      expect(wsEve.sent.filter((m) => m.type === "response.cancel")).toHaveLength(0);
      wsEve.emitJson({
        type: "response.output_audio_transcript.done",
        item_id: "item-eve-new",
        transcript: "John Constantine is a trench-coated occult detective.",
      });
      wsEve.emitJson({ type: "response.done", response: { status: "completed" } });
      expect(assistantTranscripts).toEqual([
        {
          agentId: "seat-eve",
          text: "John Constantine is a trench-coated occult detective.",
          isFinal: true,
        },
      ]);

      engine.disconnectAll();
    }
  });
});

describe("Bug 2: Promised follow-up handoff automatically returns floor to the waiting agent", () => {
  test("hasDeferredFollowUpCue detects natural turn-sharing promises without matching false positives", () => {
    expect(
      hasDeferredFollowUpCue(
        "Take the medieval era, Eve - you've clearly got the passion for it. I'll jump in on Heaven's War since that's where the cosmic stakes really explode.",
      ),
    ).toBe(true);
    expect(hasDeferredFollowUpCue("Go ahead, Eve, and I'll follow up right after.")).toBe(true);
    expect(hasDeferredFollowUpCue("I'll take Heaven's War next, Eve.")).toBe(true);
    expect(hasDeferredFollowUpCue("After you, Eve, I'll cover the cosmic arc.")).toBe(true);
    expect(hasDeferredFollowUpCue("You go first, Eve, then I'll share my take.")).toBe(true);

    // Negative cases: ordinary wrap-ups, deferrals, questions, and present-turn remarks must NOT match.
    expect(hasDeferredFollowUpCue("I like Postgres for durability. Rex, what do you think?")).toBe(false);
    expect(hasDeferredFollowUpCue("Good point, Eve, and I'll leave it there.")).toBe(false);
    expect(hasDeferredFollowUpCue("Go ahead, Eve, and I'll step back.")).toBe(false);
    expect(hasDeferredFollowUpCue("How do you start a migration, Eve?")).toBe(false);
    expect(hasDeferredFollowUpCue("Let me add one detail: X. Eve, what do you think?")).toBe(false);
  });

  test("Ara handing off to Eve with a promise to jump in next automatically gets the floor after Eve finishes", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25 });

    // User addresses Ara first.
    expect(engine.sendUserTextMessage("Ara, how should we split the Spawn arcs?")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    wsEve.sent = [];
    wsAra.sent = [];

    // Ara hands off to Eve and promises to jump in on Heaven's War next.
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript:
        "Take the medieval era, Eve - you've clearly got the passion for it. I'll jump in on Heaven's War since that's where the cosmic stakes really explode.",
    });
    wsAra.emitJson({ type: "response.done" });

    // Eve receives Ara's turn and gets the floor after cooldown.
    expect(getCreatedItemTexts(wsEve)[0]).toContain("Take the medieval era, Eve");
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(1);

    // Eve completes her Medieval Spawn explanation WITHOUT naming Ara.
    wsAra.sent = [];
    wsEve.sent = [];
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Medieval Spawn was Sir John of York, a twelfth-century Hellspawn bound by honor and dark magic.",
    });
    wsEve.emitJson({ type: "response.done" });

    // Ara must receive Eve's completed turn BEFORE response.create fires.
    expect(getCreatedItemTexts(wsAra)).toEqual([
      "[Turn #3 · Grok Eve]: Medieval Spawn was Sir John of York, a twelfth-century Hellspawn bound by honor and dark magic.",
    ]);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    expect(wsAra.sent.map((m) => m.type)).toEqual(["conversation.item.create", "response.create"]);

    // Once Ara finishes Heaven's War, the room yields cleanly back to the user (no endless loop).
    wsEve.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Now in Heaven's War, Spawn faces both angelic and demonic armies across cosmic realms.",
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("promised follow-up yields immediately when the user speaks and respects maxBotToBotTurns cap", async () => {
    // 1. User speaks while Eve is finishing -> cancels Ara's pending follow-up immediately.
    const room1 = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25 });
    expect(room1.engine.sendUserTextMessage("Ara, split the topic with Eve.")).toBe(true);
    room1.wsAra.emitJson({ type: "response.created" });
    room1.wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Take the medieval era, Eve. I'll jump in on Heaven's War right after.",
    });
    room1.wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(room1.engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    room1.wsEve.emitJson({ type: "response.created" });
    room1.wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Medieval Spawn details." });
    room1.wsEve.emitJson({ type: "response.done" });

    // User speaks during cooldown -> Ara must NOT be triggered.
    room1.wsAra.sent = [];
    room1.wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(room1.wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    room1.engine.disconnectAll();

    // 2. maxBotToBotTurns = 1: Ara -> Eve uses the 1 allowed bot turn, so Ara's follow-up stops at the cap.
    const room2 = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25, maxBotToBotTurns: 1 });
    expect(room2.engine.sendUserTextMessage("Ara, split the topic with Eve.")).toBe(true);
    room2.wsAra.emitJson({ type: "response.created" });
    room2.wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Take the medieval era, Eve. I'll jump in on Heaven's War right after.",
    });
    room2.wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(room2.engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    room2.wsAra.sent = [];
    room2.wsEve.emitJson({ type: "response.created" });
    room2.wsEve.emitJson({ type: "response.output_audio_transcript.done", transcript: "Medieval Spawn details." });
    room2.wsEve.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(room2.engine.getSnapshot().speakingAgentId).toBeNull();
    expect(room2.engine.getSnapshot().hopsExhausted).toBe(true);
    expect(room2.wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    room2.engine.disconnectAll();
  });

  test("switching to direct mode clears pendingFollowUpSpeakerId and prevents automatic follow-up", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25 });
    expect(engine.sendUserTextMessage("Ara, split the topic with Eve.")).toBe(true);

    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Take the medieval era, Eve. I'll jump in on Heaven's War right after.",
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-eve");

    // Switch room mode to direct while Eve is speaking.
    engine.setRoomMode("direct");
    wsAra.sent = [];
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Medieval Spawn details.",
    });
    wsEve.emitJson({ type: "response.done" });
    await Bun.sleep(ROUND_TABLE_COOLDOWN_MS + 60);

    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    engine.disconnectAll();
  });
});

describe("Bug 3: Tool-call deduplication, per-turn cap, and interrupt toolTurnGen guard", () => {
  test("blocks duplicate tool calls in the same turn, skips network call, defers response.create until response.done, and uses Grok instructions (no tool_choice)", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let projectApiCalls = 0;
    let threadApiCalls = 0;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Ara",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-dup",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        getVoiceT3Projects: async () => {
          projectApiCalls += 1;
          return { configured: true, projects: [{ id: "p-1", name: "AiSwitcher" }] };
        },
        getVoiceT3Threads: async () => {
          threadApiCalls += 1;
          return { configured: true, threads: [] };
        },
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
    await engine.joinAgent({ agent: ara, instructions: "Test", micMode: "open", muted: false, roomMode: "direct" });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();
    wsAra.sent = [];

    expect(engine.sendUserTextMessage("List projects and threads")).toBe(true);
    wsAra.sent = [];

    // First turn: Ara speaks filler and calls list_projects + list_threads in parallel.
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.output_audio_transcript.done",
      transcript: "Listing projects and threads in parallel right now.",
    });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-proj-1",
      name: "list_projects",
      arguments: JSON.stringify({ environmentId: "env-1" }),
    });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-thr-1",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-1", environmentId: "env-1" }),
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);

    expect(projectApiCalls).toBe(1);
    expect(threadApiCalls).toBe(1);

    // Verify concise count + projects/threads payload on first call.
    const firstOutputs = wsAra.sent
      .filter((m) => m.type === "conversation.item.create")
      .map((m) => JSON.parse(((m.item as { output: string }).output)) as Record<string, unknown>);
    expect(firstOutputs).toHaveLength(2);
    expect(firstOutputs[0]).toMatchObject({ ok: true, count: 1, projects: [{ id: "p-1", name: "AiSwitcher" }] });
    expect(firstOutputs[1]).toMatchObject({ ok: true, count: 0, threads: [] });

    const firstRespCreate = wsAra.sent.filter((m) => m.type === "response.create");
    expect(firstRespCreate).toHaveLength(1);
    expect(firstRespCreate[0]).toEqual({ type: "response.create" });

    // Second response in same turn: Ara tries to call list_threads with the same args (reordered keys!).
    wsAra.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-thr-dup",
      name: "list_threads",
      arguments: JSON.stringify({ environmentId: "env-1", projectId: "p-1" }),
    });

    // While hasActiveResponse is still true (before response.done), function_call_output is sent
    // but response.create MUST be deferred to avoid conversation_already_has_active_response!
    expect(wsAra.sent.filter((m) => m.type === "conversation.item.create")).toHaveLength(1);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);

    // Network call must NOT be repeated and floor must remain held by Ara.
    expect(threadApiCalls).toBe(1);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    const dupOutput = wsAra.sent.find((m) => m.type === "conversation.item.create");
    expect(dupOutput).toBeDefined();
    const parsedDup = JSON.parse((dupOutput!.item as { output: string }).output) as Record<string, unknown>;
    expect(parsedDup.ok).toBe(false);
    expect(parsedDup.duplicate).toBe(true);
    expect(String(parsedDup.message)).toContain("already called this exact tool");

    // Follow-up response.create for Grok MUST use response.instructions and NEVER send tool_choice.
    const forcedCreates = wsAra.sent.filter((m) => m.type === "response.create");
    expect(forcedCreates).toHaveLength(1);
    const forcedResp = (forcedCreates[0] as { response?: Record<string, unknown> }).response;
    expect(forcedResp).toBeDefined();
    expect(forcedResp).not.toHaveProperty("tool_choice");
    expect(String(forcedResp?.instructions)).toContain("Test");
    expect(String(forcedResp?.instructions)).toContain("Do NOT call any more tools");

    engine.disconnectAll();
  });

  test("enforces total tool-call cap (>= 4) with Grok instructions (no tool_choice) and resets on new user turn", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let threadApiCalls = 0;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Ara",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-cap",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        getVoiceT3Threads: async () => {
          threadApiCalls += 1;
          return { configured: true, threads: [] };
        },
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
    await engine.joinAgent({ agent: ara, instructions: "Test", micMode: "open", muted: false, roomMode: "direct" });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();

    expect(engine.sendUserTextMessage("Check all projects")).toBe(true);

    // Make 4 distinct tool calls in one turn.
    for (let i = 1; i <= 4; i++) {
      wsAra.sent = [];
      wsAra.emitJson({ type: "response.created" });
      wsAra.emitJson({
        type: "response.function_call_arguments.done",
        call_id: `call-${i}`,
        name: "list_threads",
        arguments: JSON.stringify({ projectId: `p-${i}` }),
      });
      wsAra.emitJson({ type: "response.done" });
      await Bun.sleep(15);
    }

    expect(threadApiCalls).toBe(4);
    // On reaching 4 calls, Grok response.create uses response.instructions (no tool_choice).
    const fourthCreate = wsAra.sent.find((m) => m.type === "response.create") as {
      response?: Record<string, unknown>;
    };
    expect(fourthCreate).toBeDefined();
    expect(fourthCreate.response).not.toHaveProperty("tool_choice");
    expect(String(fourthCreate.response?.instructions)).toContain("Test");
    expect(String(fourthCreate.response?.instructions)).toContain("Do NOT call any more tools");

    // A 5th distinct call in the same turn is refused without hitting the network,
    // and its response.create is deferred until response.done while keeping turn counters intact.
    wsAra.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-5",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-5" }),
    });
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);

    expect(threadApiCalls).toBe(4);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");
    const capOutput = wsAra.sent.find((m) => m.type === "conversation.item.create");
    const parsedCap = JSON.parse((capOutput!.item as { output: string }).output) as Record<string, unknown>;
    expect(parsedCap.ok).toBe(false);
    expect(parsedCap.capReached).toBe(true);
    const fifthCreate = wsAra.sent.find((m) => m.type === "response.create") as {
      response?: Record<string, unknown>;
    };
    expect(fifthCreate).toBeDefined();
    expect(fifthCreate.response).not.toHaveProperty("tool_choice");
    expect(String(fifthCreate.response?.instructions)).toContain("Do NOT call any more tools");

    // A 6th distinct call in the same turn is STILL blocked (turn counters were NOT wiped on response.done!).
    wsAra.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-6",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-6" }),
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);
    expect(threadApiCalls).toBe(4);

    // A new user turn resets the tool-call cap cleanly.
    expect(engine.sendUserTextMessage("Now check project 5")).toBe(true);
    wsAra.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-5-fresh",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-5" }),
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);

    expect(threadApiCalls).toBe(5);
    expect(wsAra.sent.find((m) => m.type === "response.create")).toEqual({ type: "response.create" });

    engine.disconnectAll();
  });

  test("user barge-in or interrupt during an in-flight tool call drops stale resolution completely", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let resolveSearch!: (val: { query: string; results: Array<{ title: string; url: string; snippet: string }> }) => void;
    const toolStatuses: Array<{ agentId: string; text: string }> = [];

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolStatus: (agentId: string, text: string) => {
          toolStatuses.push({ agentId, text });
        },
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Ara",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-barge",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        voiceWebSearch: () =>
          new Promise((resolve) => {
            resolveSearch = resolve;
          }),
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
    await engine.joinAgent({ agent: ara, instructions: "Test", micMode: "open", muted: false, roomMode: "direct" });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();

    expect(engine.sendUserTextMessage("Search for latest news")).toBe(true);
    wsAra.sent = [];

    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-slow-search",
      name: "web_search",
      arguments: JSON.stringify({ query: "latest news" }),
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(5);

    // User interrupts while the web_search promise is still in flight.
    wsAra.sent = [];
    engine.interruptAll();
    wsAra.sent = [];

    // Now the stale search resolves.
    resolveSearch({
      query: "latest news",
      results: [{ title: "Headline", url: "https://example.invalid/news", snippet: "Summary" }],
    });
    await Bun.sleep(20);

    // Must NOT emit onToolStatus, must NOT send function_call_output, must NOT send response.create!
    expect(toolStatuses).toHaveLength(0);
    expect(wsAra.sent.filter((m) => m.type === "conversation.item.create")).toHaveLength(0);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("handles parallel tool calls (sync duplicate rejection + async allowed call) without premature response.create", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let resolveThreads!: (val: { configured: boolean; threads: unknown[] }) => void;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Ara",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-parallel",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        getVoiceT3Projects: async () => ({ configured: true, projects: [{ id: "p-1", name: "AiSwitcher" }] }),
        getVoiceT3Threads: () =>
          new Promise((resolve) => {
            resolveThreads = resolve;
          }),
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
    await engine.joinAgent({ agent: ara, instructions: "Parallel base.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();

    expect(engine.sendUserTextMessage("Check projects")).toBe(true);
    wsAra.sent = [];

    // First response calls list_projects once.
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-p1",
      name: "list_projects",
      arguments: JSON.stringify({ environmentId: "env-1" }),
    });
    wsAra.emitJson({ type: "response.done" });
    await Bun.sleep(15);

    // Second response calls duplicate list_projects (rejected synchronously) AND new list_threads (async) in parallel.
    wsAra.sent = [];
    wsAra.emitJson({ type: "response.created" });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-p1-dup",
      name: "list_projects",
      arguments: JSON.stringify({ environmentId: "env-1" }),
    });
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-t1",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-1" }),
    });

    // Duplicate output sent, but NO response.create yet.
    expect(wsAra.sent.filter((m) => m.type === "conversation.item.create")).toHaveLength(1);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    // response.done arrives while call-t1 is still in flight -> STILL no response.create!
    wsAra.emitJson({ type: "response.done" });
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    // Now call-t1 resolves -> single response.create emitted with Grok no-more-tools instructions.
    resolveThreads({ configured: true, threads: [] });
    await Bun.sleep(15);

    expect(wsAra.sent.filter((m) => m.type === "conversation.item.create")).toHaveLength(2);
    const creates = wsAra.sent.filter((m) => m.type === "response.create");
    expect(creates).toHaveLength(1);
    const resp = (creates[0] as { response?: Record<string, unknown> }).response;
    expect(resp).not.toHaveProperty("tool_choice");
    expect(String(resp?.instructions)).toContain("Parallel base.");
    expect(String(resp?.instructions)).toContain("Do NOT call any more tools");

    engine.disconnectAll();
  });

  test("Codex sends tool_choice: none on follow-up after 4th allowed call and defers sync rejection until response.done", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let threadApiCalls = 0;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "codex" as const,
            transport: "webrtc" as const,
            model: "gpt-realtime-1.5",
            voice: "alloy",
            app: "voice-app",
          },
        }),
        exchangeVoiceCodexOffer: async (): Promise<VoiceCodexOfferResponse> => ({
          sdp: "v=0\r\n",
          app: "voice-app",
          model: "gpt-realtime-1.5",
          voice: "alloy",
        }),
        getVoiceT3Threads: async () => {
          threadApiCalls += 1;
          return { configured: true, threads: [] };
        },
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const codexAgent: VoiceAgentSlot = {
      id: "seat-codex",
      name: "Codex Voice",
      provider: "codex",
      model: "gpt-realtime-1.5",
      voice: "alloy",
      paletteId: "cyan",
    };
    await engine.joinAgent({
      agent: codexAgent,
      instructions: "Codex base.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });
    const pc = FakeRTCPeerConnection.instances[0]!;
    const dc = pc.dc!;
    dc.emitOpen();

    expect(engine.sendUserTextMessage("Check all projects")).toBe(true);

    for (let i = 1; i <= 4; i++) {
      dc.sent = [];
      dc.emitJson({ type: "response.created" });
      dc.emitJson({
        type: "response.function_call_arguments.done",
        call_id: `codex-call-${i}`,
        name: "list_threads",
        arguments: JSON.stringify({ projectId: `p-${i}` }),
      });
      dc.emitJson({ type: "response.done" });
      await Bun.sleep(15);
    }

    expect(threadApiCalls).toBe(4);
    expect(dc.sent.find((m) => m.type === "response.create")).toEqual({
      type: "response.create",
      response: { tool_choice: "none" },
    });

    // 5th call is rejected synchronously while hasActiveResponse is true; deferred until response.done.
    dc.sent = [];
    dc.emitJson({ type: "response.created" });
    dc.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "codex-call-5",
      name: "list_threads",
      arguments: JSON.stringify({ projectId: "p-5" }),
    });
    expect(dc.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    dc.emitJson({ type: "response.done" });
    expect(dc.sent.filter((m) => m.type === "response.create")).toEqual([
      { type: "response.create", response: { tool_choice: "none" } },
    ]);

    engine.disconnectAll();
  });

  test("input_audio_buffer.speech_started interrupts an agent with pendingToolCalls > 0 and drops stale resolution", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let resolveSearch!: (val: { query: string; results: Array<{ title: string; url: string; snippet: string }> }) => void;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Ara",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-vad-barge",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        voiceWebSearch: () =>
          new Promise((resolve) => {
            resolveSearch = resolve;
          }),
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const ara = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
    await engine.joinAgent({ agent: ara, instructions: "Test", micMode: "open", muted: false, roomMode: "direct" });
    const [wsAra] = FakeWebSocket.instances;
    wsAra.emitOpen();

    // Trigger a tool call without holding speakingAgentId / thinking state explicitly.
    wsAra.sent = [];
    wsAra.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "call-vad-search",
      name: "web_search",
      arguments: JSON.stringify({ query: "weather" }),
    });
    await Bun.sleep(5);

    // User begins speaking -> speech_started sees pendingToolCalls > 0 in isAnyBusy and barges in.
    wsAra.emitJson({ type: "input_audio_buffer.speech_started" });
    wsAra.sent = [];

    resolveSearch({
      query: "weather",
      results: [{ title: "Sunny", url: "https://example.invalid/weather", snippet: "Clear skies" }],
    });
    await Bun.sleep(15);

    expect(wsAra.sent.filter((m) => m.type === "conversation.item.create")).toHaveLength(0);
    expect(wsAra.sent.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });

  test("Gemini inputTranscription barges in while thinking and empty turnComplete resets per-turn tool state", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    let threadApiCalls = 0;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "gemini" as const,
            transport: "websocket" as const,
            model: "gemini-2.5-flash-native-audio-preview",
            voice: "Puck",
            app: "voice-app",
            url: "wss://voice.example.invalid/gemini",
            token: "tok-SYNTHETIC_FIXTURE-gemini",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
        getVoiceT3Threads: async () => {
          threadApiCalls += 1;
          return { configured: true, threads: [] };
        },
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const geminiAgent: VoiceAgentSlot = {
      id: "seat-gem",
      name: "Gemini Live",
      provider: "gemini",
      model: "gemini-2.5-flash-native-audio-preview",
      voice: "Puck",
      paletteId: "emerald",
    };
    await engine.joinAgent({
      agent: geminiAgent,
      instructions: "Gemini base.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });
    const [wsGem] = FakeWebSocket.instances;
    wsGem.emitOpen();
    wsGem.emitJson({ setupComplete: {} });

    expect(engine.sendUserTextMessage("Check threads")).toBe(true);
    expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("thinking");

    // Call list_threads once during this turn.
    wsGem.emitJson({
      toolCall: {
        functionCalls: [{ id: "gem-1", name: "list_threads", args: { projectId: "p-1" } }],
      },
    });
    await Bun.sleep(15);
    expect(threadApiCalls).toBe(1);

    // Empty turnComplete must reset per-turn tool state so the same call works on the next turn.
    wsGem.emitJson({ serverContent: { turnComplete: true } });
    expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("listening");

    // Next turn: enter thinking, then user interrupts via inputTranscription while state === "thinking".
    expect(engine.sendUserTextMessage("Check again")).toBe(true);
    expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("thinking");
    wsGem.emitJson({ serverContent: { inputTranscription: { text: "Wait hold on" } } });
    expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("listening");

    // Same tool call is allowed because tool state was reset cleanly.
    wsGem.emitJson({
      toolCall: {
        functionCalls: [{ id: "gem-2", name: "list_threads", args: { projectId: "p-1" } }],
      },
    });
    await Bun.sleep(15);
    expect(threadApiCalls).toBe(2);

    engine.disconnectAll();
  });

  test("Gemini in listening state with in-flight async tool call barges in on inputTranscription and interrupted and drops stale resolution", async () => {
    for (const trigger of ["inputTranscription", "interrupted"] as const) {
      installFakeBrowser();
      const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
      let resolveSearch!: (val: {
        query: string;
        results: Array<{ title: string; url: string; snippet: string }>;
      }) => void;
      const toolStatuses: Array<{ agentId: string; text: string }> = [];

      const engine = new VoiceRoomEngine(
        {
          onSnapshotChange: () => {},
          onError: () => {},
          onUserTranscript: () => {},
          onAssistantTranscript: () => {},
          onToolSendToThread: async () => ({ ok: true }),
          onToolStatus: (agentId: string, text: string) => {
            toolStatuses.push({ agentId, text });
          },
          onAnalysersReady: () => {},
        },
        {
          createVoiceSession: async () => ({
            session: {
              provider: "gemini" as const,
              transport: "websocket" as const,
              model: "gemini-2.5-flash-native-audio-preview",
              voice: "Puck",
              app: "voice-app",
              url: "wss://voice.example.invalid/gemini",
              token: "tok-SYNTHETIC_FIXTURE-gemini-barge",
            },
          }),
          exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
          voiceWebSearch: () =>
            new Promise((resolve) => {
              resolveSearch = resolve;
            }),
        },
        { userTurnDispatchDelayMs: 25 },
      );

      const geminiAgent: VoiceAgentSlot = {
        id: "seat-gem",
        name: "Gemini Live",
        provider: "gemini",
        model: "gemini-2.5-flash-native-audio-preview",
        voice: "Puck",
        paletteId: "emerald",
      };
      await engine.joinAgent({
        agent: geminiAgent,
        instructions: "Gemini base.",
        micMode: "open",
        muted: false,
        roomMode: "direct",
      });
      const [wsGem] = FakeWebSocket.instances;
      wsGem.emitOpen();
      wsGem.emitJson({ setupComplete: {} });

      // Session is in "listening" state (not thinking/speaking) when the async tool call arrives.
      expect(engine.getSnapshot().agents["seat-gem"]?.state).toBe("listening");
      expect(engine.getSnapshot().speakingAgentId).toBeNull();
      wsGem.sent = [];

      wsGem.emitJson({
        toolCall: {
          functionCalls: [{ id: `gem-search-${trigger}`, name: "web_search", args: { query: "weather" } }],
        },
      });
      await Bun.sleep(5);

      // Barge-in arrives while session is still "listening" with pendingToolCalls === 1.
      if (trigger === "inputTranscription") {
        wsGem.emitJson({ serverContent: { inputTranscription: { text: "Stop searching" } } });
      } else {
        wsGem.emitJson({ serverContent: { interrupted: true } });
      }
      wsGem.sent = [];

      // Stale promise resolves after handleAgentBargeIn bumped toolTurnGen.
      resolveSearch({
        query: "weather",
        results: [{ title: "Sunny", url: "https://example.invalid/weather", snippet: "Clear skies" }],
      });
      await Bun.sleep(15);

      // Must suppress stale onToolStatus and stale toolResponse.
      expect(toolStatuses).toHaveLength(0);
      expect(wsGem.sent.filter((m) => "toolResponse" in m)).toHaveLength(0);

      engine.disconnectAll();
    }
  });
});

describe("Bug 4: Negative / exclusion addressee routing", () => {
  const seatAra = makeGrokAgent("seat-ara", "Grok Ara", "Ara");
  const seatEve = makeGrokAgent("seat-eve", "Grok Eve", "Eve");

  test("routes ONLY to Ara and excludes Eve on 'I told you Ara is finding it, not you, Eve. Eve, shut the fuck up.'", () => {
    const text = "I told you Ara is finding it, not you, Eve. Eve, shut the fuck up.";
    expect(findExcludedAgents(text, [seatAra, seatEve]).map((a) => a.id)).toEqual(["seat-eve"]);
    expect(findMentionedAgents(text, [seatAra, seatEve]).map((a) => a.id)).toEqual(["seat-ara"]);

    const route = routeAddressees({
      transcript: text,
      joinedAgents: [seatAra, seatEve],
      lastSpeakerId: "seat-eve",
    });
    expect(route).toEqual({
      kind: "mention",
      targetIds: ["seat-ara"],
      directOnly: true,
    });
  });

  test("excludes Eve on 'Eve, be quiet' and 'Eve, shut up' without ever routing to Eve", () => {
    // 2-agent room where Eve was last speaker: Eve is excluded, never routed to Eve.
    const routeTwo = routeAddressees({
      transcript: "Eve, be quiet",
      joinedAgents: [seatEve, seatAra],
      lastSpeakerId: "seat-eve",
    });
    expect(routeTwo.targetIds).not.toContain("seat-eve");
    expect(routeTwo.targetIds).toEqual(["seat-ara"]);

    // 1-agent room with only Eve: stays silent (empty targetIds).
    const routeSolo = routeAddressees({
      transcript: "Eve, shut up",
      joinedAgents: [seatEve],
      lastSpeakerId: "seat-eve",
    });
    expect(routeSolo.targetIds).toEqual([]);

    // Prefix exclusion variants.
    for (const phrase of [
      "Shut up, Eve",
      "I wasn't talking to Eve",
      "I didn't ask you, Eve",
      "Eve, stop talking",
      "Eve, step back",
      "Eve, back off",
    ]) {
      expect(findExcludedAgents(phrase, [seatAra, seatEve]).map((a) => a.id)).toEqual(["seat-eve"]);
      expect(findMentionedAgents(phrase, [seatAra, seatEve])).toEqual([]);
      const r = routeAddressees({
        transcript: phrase,
        joinedAgents: [seatEve, seatAra],
        lastSpeakerId: "seat-eve",
      });
      expect(r.targetIds).not.toContain("seat-eve");
    }
  });

  test("cancels Eve premature auto-response and routes cleanly to Ara when Eve is excluded", async () => {
    const { engine, wsEve, wsAra } = await createTwoGrokRoom({ userTurnDispatchDelayMs: 25 });
    wsEve.sent = [];
    wsAra.sent = [];

    // User speaks, Eve (authoritative ear) starts a premature auto-response before transcription completes.
    wsEve.emitJson({ type: "input_audio_buffer.speech_started" });
    wsEve.emitJson({ type: "input_audio_buffer.speech_stopped" });
    wsEve.emitJson({ type: "response.created" });

    // Transcription completes excluding Eve and addressing Ara.
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "I told you Ara is finding it, not you, Eve. Eve, shut up.",
    });
    await Bun.sleep(40);

    // Eve must be cancelled and Ara must hold the floor.
    expect(wsEve.sent.some((m) => m.type === "response.cancel")).toBe(true);
    expect(wsAra.sent.some((m) => m.type === "response.create")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe("seat-ara");

    engine.disconnectAll();
  });

  test("guards findExcludedAgents against conversational false positives while matching valid exclusions", () => {
    for (const safePhrase of [
      "Don't stop, Eve",
      "Do not stop, Eve",
      "Why not, Eve?",
      "It's very quiet, Eve",
      "Eve, stop the timer",
      "Eve, quiet the music",
    ]) {
      expect(findExcludedAgents(safePhrase, [seatAra, seatEve])).toEqual([]);
      expect(findMentionedAgents(safePhrase, [seatAra, seatEve]).map((a) => a.id)).toEqual(["seat-eve"]);
    }

    for (const excludePhrase of [
      "Ara is finding it, not you, Eve. Eve, shut up.",
      "not Eve",
      "stop, Eve",
      "quiet, Eve",
      "be quiet, Eve",
      "stay quiet, Eve",
      "Eve, stop!",
      "Eve, quiet.",
    ]) {
      expect(findExcludedAgents(excludePhrase, [seatAra, seatEve]).map((a) => a.id)).toEqual(["seat-eve"]);
    }

    // Linear-time regression check on long whitespace input (no quadratic ReDoS).
    const start = performance.now();
    const longSpaces = `Eve${" ".repeat(25_000)}hello`;
    expect(findExcludedAgents(longSpaces, [seatEve])).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  test("cancels in-flight response and stays silent on single-agent exclusion in handleUserTranscript and sendUserTextMessage", async () => {
    installFakeBrowser();
    const VoiceRoomEngine = await loadVoiceRoomEngineCtor();
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async (body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string }) => ({
          session: {
            provider: body.provider,
            transport: "websocket" as const,
            model: body.model ?? "grok-voice-realtime",
            voice: body.voice ?? "Eve",
            app: body.app ?? "voice-app",
            url: "wss://voice.example.invalid/ws",
            token: "tok-SYNTHETIC_FIXTURE-solo-excl",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ answerSdp: "" }),
      },
      { userTurnDispatchDelayMs: 25 },
    );

    const eve = makeGrokAgent("seat-eve", "Grok Eve", "Eve");
    await engine.joinAgent({ agent: eve, instructions: "Solo Eve.", micMode: "open", muted: false, roomMode: "direct" });
    const [wsEve] = FakeWebSocket.instances;
    wsEve.emitOpen();
    wsEve.sent = [];

    // 1. Voice transcript excludes the sole agent while a server-VAD response is in flight.
    wsEve.emitJson({ type: "response.created" });
    wsEve.emitJson({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "Eve, shut up.",
    });

    expect(wsEve.sent.some((m) => m.type === "response.cancel")).toBe(true);
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("listening");

    // 2. Typed text message excludes the sole agent while a response is in flight.
    wsEve.sent = [];
    wsEve.emitJson({ type: "response.created" });
    expect(engine.sendUserTextMessage("Eve, be quiet")).toBe(true);
    expect(wsEve.sent.some((m) => m.type === "response.cancel")).toBe(true);
    expect(wsEve.sent.filter((m) => m.type === "response.create")).toHaveLength(0);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    expect(engine.getSnapshot().agents["seat-eve"]?.state).toBe("listening");

    engine.disconnectAll();
  });
});
