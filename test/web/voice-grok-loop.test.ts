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


});

describe("Bug 3: Tool-call deduplication, per-turn cap, and interrupt toolTurnGen guard", () => {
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

});
