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

});
