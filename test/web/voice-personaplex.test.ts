import { afterEach, describe, expect, test } from "bun:test";
import {
  buildPersonaPlexTextPrompt,
  connectStatusIncludesEta,
  defaultPaletteForProvider,
  FALLBACK_PROVIDERS,
  formatConnectingElapsed,
  formatConnectingEta,
  parsePersonaPlexStatusFrame,
  PERSONAPLEX_TEXT_PROMPT_MAX_CHARS,
  providerFamilyLabel,
  providerLabel,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import { orbStateCue } from "../../apps/web/src/features/voice/orb-visuals.ts";
import { sanitizeSavedVoiceAgents } from "../../apps/web/src/features/voice/panel-prefs.ts";
import type { VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

const VOICE_ENGINE_MODULE = ["..", "..", "apps", "web", "src", "features", "voice", "voice-engine.ts"].join("/");

interface VoiceRoomEngineLike {
  getSnapshot(): VoiceRoomSnapshot;
  joinAgent(opts: {
    agent: VoiceAgentSlot;
    instructions: string;
    micMode: MicMode;
    muted: boolean;
    roomMode: RoomMode;
  }): Promise<void>;
  setMuted(muted: boolean): void;
  leaveAgent(agentId: string): void;
  disconnectAll(): void;
}

interface FakeTrack {
  enabled: boolean;
  readyState: string;
  stopped: boolean;
  stop(): void;
  clone(): FakeTrack;
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols: string | string[] | undefined;
  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  sent: Array<string | Uint8Array | ArrayBuffer> = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  emitBinary(bytes: Uint8Array): void {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: buf });
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }
}

class FakeGainNode {
  gain = { value: 1 };
  connect(): void {}
  disconnect(): void {}
}

class FakeAnalyserNode {
  fftSize = 256;
  smoothingTimeConstant = 0.75;
  frequencyBinCount = 128;
  connect(): void {}
  disconnect(): void {}
  getByteTimeDomainData(arr: Uint8Array): void {
    arr.fill(128);
  }
  getByteFrequencyData(arr: Uint8Array): void {
    arr.fill(0);
  }
}

class FakeAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  copied: Float32Array | null = null;

  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
  }

  copyToChannel(src: Float32Array): void {
    this.copied = new Float32Array(src);
  }
}

class FakeBufferSource {
  buffer: FakeAudioBuffer | null = null;
  startedAt: number | null = null;
  stopped = false;
  onended: (() => void) | null = null;

  connect(): void {}
  disconnect(): void {}
  start(when = 0): void {
    this.startedAt = when;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeScriptProcessor {
  onaudioprocess: ((ev: { inputBuffer: { getChannelData(ch: number): Float32Array } }) => void) | null = null;
  connect(): void {}
  disconnect(): void {}

  pushMicSamples(samples: Float32Array): void {
    this.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () => samples,
      },
    });
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state = "running";
  currentTime = 0;
  sampleRate = 24_000;
  destination = {};
  closed = false;
  processor: FakeScriptProcessor | null = null;
  createdBuffers: FakeAudioBuffer[] = [];
  createdSources: FakeBufferSource[] = [];

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  async resume(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.state = "closed";
  }
  createGain(): FakeGainNode {
    return new FakeGainNode();
  }
  createAnalyser(): FakeAnalyserNode {
    return new FakeAnalyserNode();
  }
  createMediaStreamSource(): { connect(): void; disconnect(): void } {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor(): FakeScriptProcessor {
    const p = new FakeScriptProcessor();
    this.processor = p;
    return p;
  }
  createBuffer(channels: number, length: number, sampleRate: number): FakeAudioBuffer {
    const buf = new FakeAudioBuffer(channels, length, sampleRate);
    this.createdBuffers.push(buf);
    return buf;
  }
  createBufferSource(): FakeBufferSource {
    const src = new FakeBufferSource();
    this.createdSources.push(src);
    return src;
  }
}

function makeFakeTrack(): FakeTrack {
  const track: FakeTrack = {
    enabled: true,
    readyState: "live",
    stopped: false,
    stop() {
      track.stopped = true;
      track.readyState = "ended";
    },
    clone() {
      return makeFakeTrack();
    },
  };
  return track;
}

const g = globalThis as Record<string, unknown>;
const savedGlobals = new Map<string, unknown>();

function installBrowserFakes(): { tracks: FakeTrack[] } {
  const tracks: FakeTrack[] = [];
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];

  const keys = ["window", "WebSocket", "AudioContext", "navigator"];
  for (const key of keys) {
    if (!savedGlobals.has(key)) savedGlobals.set(key, g[key]);
  }

  const fakeWin = {
    AudioContext: FakeAudioContext,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    location: { protocol: "https:", host: "console.example.com" },
  };
  g.window = fakeWin;
  g.WebSocket = FakeWebSocket;
  g.AudioContext = FakeAudioContext;
  g.navigator = {
    mediaDevices: {
      getUserMedia: async () => {
        const track = makeFakeTrack();
        tracks.push(track);
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        };
      },
    },
  };
  return { tracks };
}

function restoreBrowserFakes(): void {
  for (const [key, value] of savedGlobals.entries()) {
    if (value === undefined) delete g[key];
    else g[key] = value;
  }
  savedGlobals.clear();
}

afterEach(() => {
  restoreBrowserFakes();
});

describe("PersonaPlex voice model metadata", () => {
  test("FALLBACK_PROVIDERS, labels, palette, and saved-agent sanitization include personaplex", () => {
    const spec = FALLBACK_PROVIDERS.find((p) => p.id === "personaplex");
    expect(spec).toMatchObject({
      id: "personaplex",
      label: "PersonaPlex (Local)",
      transport: "personaplex-ws",
      defaultModel: "nvidia/personaplex-7b-v1",
      models: ["nvidia/personaplex-7b-v1"],
      defaultVoice: "NATF2",
      pathSuffix: "/personaplex/api/chat",
    });
    expect(spec?.voices).toHaveLength(18);
    expect(providerLabel("personaplex")).toBe("PersonaPlex (Local)");
    expect(providerFamilyLabel("personaplex")).toBe("NVIDIA / PersonaPlex");
    expect(defaultPaletteForProvider("personaplex")).toBe("violet");

    const sanitized = sanitizeSavedVoiceAgents([
      {
        id: "agent-pp-1",
        name: "PersonaPlex NATF2",
        provider: "personaplex",
        model: "nvidia/personaplex-7b-v1",
        voice: "NATF2",
        paletteId: "violet",
        customPrompt: "Be helpful",
        systemPrompt: "",
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized![0]!.provider).toBe("personaplex");
  });
});

describe("VoiceRoomEngine personaplex-ws transport", () => {
  const agent: VoiceAgentSlot = {
    id: "agent-pp",
    name: "PersonaPlex NATF2",
    provider: "personaplex",
    model: "nvidia/personaplex-7b-v1",
    voice: "NATF2",
    paletteId: "violet",
    customPrompt: "You are a helpful assistant.",
    systemPrompt: "",
  };

  test("connects with query params and subprotocol, handles 0x03/0x00/0x01/0x02 frames, streams 0x01 mic PCM16, and cleans up on hangup", async () => {
    const { tracks } = installBrowserFakes();
    const { VoiceRoomEngine } = (await import(VOICE_ENGINE_MODULE)) as {
      VoiceRoomEngine: new (
        callbacks: Record<string, unknown>,
        apiClient: Record<string, unknown>,
      ) => VoiceRoomEngineLike;
    };

    const statuses: Array<{ agentId: string; text: string }> = [];
    const transcripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];
    const errors: Array<{ agentId: string; message: string }> = [];
    const snapshots: VoiceRoomSnapshot[] = [];

    const sessionInfo: VoiceSessionInfo = {
      provider: "personaplex",
      transport: "personaplex-ws",
      model: "nvidia/personaplex-7b-v1",
      voice: "NATF2",
      app: "agents-basalt",
      url: "wss://gw.example.com/gateway/agents-basalt/personaplex/api/chat",
      token: "aisg_SYNTHETIC_FIXTURE_personaplex_tok",
    };

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: (snap: VoiceRoomSnapshot) => snapshots.push(snap),
        onError: (agentId: string, _name: string, message: string) => errors.push({ agentId, message }),
        onUserTranscript: () => {},
        onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) =>
          transcripts.push({ agentId, text, isFinal }),
        onToolStatus: (agentId: string, text: string) => statuses.push({ agentId, text }),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({ session: sessionInfo }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unexpected codex offer");
        },
      },
    );

    await engine.joinAgent({
      agent,
      instructions: "You are a helpful assistant.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    const parsedUrl = new URL(ws.url);
    expect(parsedUrl.origin + parsedUrl.pathname).toBe(
      "wss://gw.example.com/gateway/agents-basalt/personaplex/api/chat",
    );
    expect(parsedUrl.searchParams.get("voice_prompt")).toBe("NATF2.pt");
    expect(parsedUrl.searchParams.get("text_prompt")).toBe("You are a helpful assistant.");
    expect(parsedUrl.searchParams.get("format")).toBe("pcm16");
    expect(ws.protocols).toEqual(["personaplex-client-secret.aisg_SYNTHETIC_FIXTURE_personaplex_tok"]);
    expect(ws.binaryType).toBe("arraybuffer");

    ws.open();

    // Mic audio before 0x00 handshake must NOT be sent.
    const audioCtx = FakeAudioContext.instances[0]!;
    expect(audioCtx.processor).not.toBeNull();
    audioCtx.processor!.pushMicSamples(new Float32Array([0.5, -0.5, 0.25, -0.25]));
    expect(ws.sent).toHaveLength(0);

    // 0x03 queue/startup status frame surfaces in snapshot without spamming onToolStatus/transcript.
    const emitProgress = (payload: Record<string, unknown>): void => {
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      const frame = new Uint8Array(1 + encoded.length);
      frame[0] = 0x03;
      frame.set(encoded, 1);
      ws.emitBinary(frame);
    };

    emitProgress({ status: "starting", message: "Waking hq GPU worker" });
    expect(statuses).toEqual([]);
    const connectingSnap = engine.getSnapshot().agents["agent-pp"];
    expect(connectingSnap?.state).toBe("connecting");
    expect(connectingSnap?.connectStatus).toBe("Waking hq GPU worker");
    expect(connectingSnap?.connectPhase).toBe("starting");
    expect(typeof connectingSnap?.connectStartedAt).toBe("number");

    // Repeated 0x03 heartbeats (identical or with changing elapsed_secs / eta_secs) update
    // the live snapshot in place and must never emit onToolStatus rows into the transcript.
    emitProgress({ status: "starting", message: "Waking hq GPU worker" });
    for (const [elapsed, eta] of [
      [10, 118],
      [12, 116],
      [14, 114],
      [60, 60],
    ]) {
      emitProgress({
        status: "loading",
        phase: "loading",
        message: "Loading PersonaPlex 7B weights onto GPU...",
        elapsed_secs: elapsed,
        eta_secs: eta,
      });
    }
    expect(statuses).toEqual([]);
    const loadingSnap = engine.getSnapshot().agents["agent-pp"];
    expect(loadingSnap?.connectStatus).toBe("Loading PersonaPlex 7B weights onto GPU... · ~1m remaining");
    expect(loadingSnap?.connectPhase).toBe("loading");
    expect(loadingSnap?.connectEtaSeconds).toBe(60);

    // Updated 0x03 frame with queue_position and eta_secs updates snapshot without adding transcript rows.
    emitProgress({
      status: "queued",
      phase: "queue",
      message: "Waiting for GPU slot",
      queue_position: 2,
      eta_secs: 120,
    });
    expect(statuses).toEqual([]);
    const queuedSnap = engine.getSnapshot().agents["agent-pp"];
    expect(queuedSnap?.connectStatus).toBe("Waiting for GPU slot (position 2) · ~2m remaining");
    expect(queuedSnap?.connectPhase).toBe("queue");
    expect(queuedSnap?.connectQueuePosition).toBe(2);
    expect(queuedSnap?.connectEtaSeconds).toBe(120);

    // 0x00 ready handshake transitions to listening, clears connecting metadata, and enables mic streaming.
    ws.emitBinary(new Uint8Array([0x00]));
    const readySnap = engine.getSnapshot().agents["agent-pp"];
    expect(readySnap?.state).toBe("listening");
    expect(readySnap?.connectStartedAt).toBeUndefined();
    expect(readySnap?.connectStatus).toBeUndefined();
    expect(readySnap?.connectPhase).toBeUndefined();
    expect(readySnap?.connectQueuePosition).toBeUndefined();
    expect(readySnap?.connectEtaSeconds).toBeUndefined();

    audioCtx.processor!.pushMicSamples(new Float32Array([0.5, -0.5]));
    expect(ws.sent).toHaveLength(1);
    const outFrame = ws.sent[0] as Uint8Array;
    expect(outFrame).toBeInstanceOf(Uint8Array);
    expect(outFrame[0]).toBe(0x01);
    expect(outFrame.byteLength).toBe(1 + 4);

    // Mute suppresses outgoing mic frames.
    engine.setMuted(true);
    audioCtx.processor!.pushMicSamples(new Float32Array([0.5, -0.5]));
    expect(ws.sent).toHaveLength(1);

    // 0x01 incoming 24 kHz s16le PCM audio schedules Web Audio playback.
    const pcmIn = new Uint8Array(1 + 8);
    pcmIn[0] = 0x01;
    const view = new DataView(pcmIn.buffer, 1);
    view.setInt16(0, 16384, true);
    view.setInt16(2, -16384, true);
    view.setInt16(4, 8192, true);
    view.setInt16(6, -8192, true);
    ws.emitBinary(pcmIn);

    expect(audioCtx.createdBuffers).toHaveLength(1);
    expect(audioCtx.createdBuffers[0]!.sampleRate).toBe(24_000);
    expect(audioCtx.createdBuffers[0]!.length).toBe(4);
    expect(audioCtx.createdSources).toHaveLength(1);
    expect(audioCtx.createdSources[0]!.startedAt).not.toBeNull();
    expect(engine.getSnapshot().agents["agent-pp"]?.state).toBe("speaking");

    // 0x02 incoming UTF-8 text tokens append to live assistant transcript.
    const tok1 = new TextEncoder().encode("Hello ");
    const frame1 = new Uint8Array(1 + tok1.length);
    frame1[0] = 0x02;
    frame1.set(tok1, 1);
    ws.emitBinary(frame1);

    const tok2 = new TextEncoder().encode("world!");
    const frame2 = new Uint8Array(1 + tok2.length);
    frame2[0] = 0x02;
    frame2.set(tok2, 1);
    ws.emitBinary(frame2);

    expect(transcripts).toEqual([
      { agentId: "agent-pp", text: "Hello ", isFinal: false },
      { agentId: "agent-pp", text: "Hello world!", isFinal: false },
    ]);
    expect(errors).toEqual([]);

    // Hangup cleanly closes WebSocket, stops mic tracks, and closes AudioContext.
    engine.disconnectAll();
    expect(ws.closed).toBe(true);
    expect(tracks.every((t) => t.stopped)).toBe(true);
    expect(audioCtx.closed).toBe(true);
  });

  test("uses concise default persona instead of huge Voice Room instructions in text_prompt", async () => {
    installBrowserFakes();
    const { VoiceRoomEngine } = (await import(VOICE_ENGINE_MODULE)) as {
      VoiceRoomEngine: new (
        callbacks: Record<string, unknown>,
        apiClient: Record<string, unknown>,
      ) => VoiceRoomEngineLike;
    };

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
            provider: "personaplex",
            transport: "personaplex-ws",
            model: "nvidia/personaplex-7b-v1",
            voice: "NATM0",
            app: "agents-basalt",
            url: "wss://gw.example.com/gateway/agents-basalt/personaplex/api/chat",
            token: "aisg_SYNTHETIC_FIXTURE_personaplex_tok2",
          },
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unexpected");
        },
      },
    );

    const massiveRoomPrompt = "Voice Room T3 tool instructions ".repeat(400);
    await engine.joinAgent({
      agent: { ...agent, voice: "NATM0", customPrompt: "", systemPrompt: "" },
      instructions: massiveRoomPrompt,
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const parsedUrl = new URL(FakeWebSocket.instances[0]!.url);
    expect(parsedUrl.searchParams.get("voice_prompt")).toBe("NATM0.pt");
    expect(parsedUrl.searchParams.get("text_prompt")).toBe(
      "You are PersonaPlex NATF2, a helpful, natural conversational voice assistant.",
    );
    expect(parsedUrl.searchParams.get("format")).toBe("pcm16");
    expect(FakeWebSocket.instances[0]!.url.length).toBeLessThan(1024);

    engine.disconnectAll();
  });

  test("surfaces an honest error and clears connecting state when WebSocket closes before 0x00 ready", async () => {
    installBrowserFakes();
    const { VoiceRoomEngine } = (await import(VOICE_ENGINE_MODULE)) as {
      VoiceRoomEngine: new (
        callbacks: Record<string, unknown>,
        apiClient: Record<string, unknown>,
      ) => VoiceRoomEngineLike;
    };

    const errors: Array<{ agentId: string; message: string }> = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: (agentId: string, _name: string, message: string) => errors.push({ agentId, message }),
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "personaplex",
            transport: "personaplex-ws",
            model: "nvidia/personaplex-7b-v1",
            voice: "NATF2",
            app: "agents-basalt",
            url: "wss://gw.example.com/gateway/agents-basalt/personaplex/api/chat",
            token: "aisg_SYNTHETIC_FIXTURE_personaplex_tok3",
          },
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unexpected");
        },
      },
    );

    await engine.joinAgent({
      agent,
      instructions: "Ignored room instructions",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    const statusJson = new TextEncoder().encode(JSON.stringify({ status: "starting", message: "Booting worker" }));
    const statusFrame = new Uint8Array(1 + statusJson.length);
    statusFrame[0] = 0x03;
    statusFrame.set(statusJson, 1);
    ws.emitBinary(statusFrame);
    expect(engine.getSnapshot().agents["agent-pp"]?.connectStatus).toBe("Booting worker");

    // Pre-ready close with code only surfaces code in error and clears connecting metadata.
    ws.emitClose(1011, "");
    expect(errors).toEqual([
      { agentId: "agent-pp", message: "PersonaPlex disconnected before ready (code 1011)" },
    ]);
    const droppedSnap = engine.getSnapshot().agents["agent-pp"];
    expect(droppedSnap?.state).toBe("error");
    expect(droppedSnap?.error).toBe("PersonaPlex disconnected before ready (code 1011)");
    expect(droppedSnap?.connectStartedAt).toBeUndefined();
    expect(droppedSnap?.connectStatus).toBeUndefined();

    // Re-join and close with explicit server reason -> surfaces exact reason.
    errors.length = 0;
    await engine.joinAgent({
      agent,
      instructions: "Ignored room instructions",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });
    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.emitClose(1008, "Worker GPU busy");
    expect(errors).toEqual([{ agentId: "agent-pp", message: "Worker GPU busy" }]);
    expect(engine.getSnapshot().agents["agent-pp"]?.error).toBe("Worker GPU busy");

    engine.disconnectAll();
  });
});

describe("PersonaPlex connecting status formatting & prompt budget helpers", () => {
  test("formatConnectingElapsed and formatConnectingEta format durations cleanly", () => {
    expect(formatConnectingElapsed(0)).toBe("0s");
    expect(formatConnectingElapsed(-5)).toBe("0s");
    expect(formatConnectingElapsed(42.8)).toBe("42s");
    expect(formatConnectingElapsed(75)).toBe("1m 15s");
    expect(formatConnectingElapsed(120)).toBe("2m");
    expect(formatConnectingElapsed(3661)).toBe("1h 1m");

    expect(formatConnectingEta(undefined)).toBeNull();
    expect(formatConnectingEta(0)).toBeNull();
    expect(formatConnectingEta(-10)).toBeNull();
    expect(formatConnectingEta(45)).toBe("~45s remaining");
    expect(formatConnectingEta(120)).toBe("~2m remaining");
    expect(formatConnectingEta(90)).toBe("~1m 30s remaining");
  });

  test("parsePersonaPlexStatusFrame parses structured fields without duplicating position or ETA", () => {
    expect(parsePersonaPlexStatusFrame(JSON.stringify({ status: "starting" }))).toMatchObject({
      statusText: "Starting GPU worker…",
      phase: "starting",
    });

    expect(
      parsePersonaPlexStatusFrame(JSON.stringify({ status: "queued", queue_position: 3, eta_secs: 90 })),
    ).toMatchObject({
      statusText: "Queued (position 3)… · ~1m 30s remaining",
      phase: "queued",
      queuePosition: 3,
      etaSeconds: 90,
    });

    // When message already contains position and ETA, do not duplicate them.
    const preformatted = parsePersonaPlexStatusFrame(
      JSON.stringify({
        status: "queued",
        message: "Queued (position 2), ~2m remaining",
        queue_position: 2,
        eta_secs: 120,
      }),
    );
    expect(preformatted.statusText).toBe("Queued (position 2), ~2m remaining");
    expect(connectStatusIncludesEta(preformatted.statusText)).toBe(true);

    // Invalid JSON falls back to raw text.
    expect(parsePersonaPlexStatusFrame("Warming GPU")).toEqual({ statusText: "Warming GPU" });
    expect(parsePersonaPlexStatusFrame("   ")).toEqual({ statusText: "PersonaPlex starting…" });
  });

  test("buildPersonaPlexTextPrompt respects customPrompt, systemPrompt, default, and char budget", () => {
    expect(
      buildPersonaPlexTextPrompt({ name: "Moshi", customPrompt: "Speak like a pirate.", systemPrompt: "Other" }),
    ).toBe("Speak like a pirate.");
    expect(
      buildPersonaPlexTextPrompt({ name: "Moshi", customPrompt: "  ", systemPrompt: "Be concise." }),
    ).toBe("Be concise.");
    expect(buildPersonaPlexTextPrompt({ name: "Moshi", customPrompt: "", systemPrompt: "" })).toBe(
      "You are Moshi, a helpful, natural conversational voice assistant.",
    );

    const oversized = "A".repeat(PERSONAPLEX_TEXT_PROMPT_MAX_CHARS + 200);
    const bounded = buildPersonaPlexTextPrompt({ name: "Moshi", customPrompt: oversized, systemPrompt: "" });
    expect(bounded.length).toBeLessThanOrEqual(PERSONAPLEX_TEXT_PROMPT_MAX_CHARS);
  });

  test("orbStateCue includes elapsed time only when connecting or reconnecting", () => {
    expect(orbStateCue("connecting")).toBe("Connecting");
    expect(orbStateCue("connecting", "42s")).toBe("Connecting · 42s");
    expect(orbStateCue("reconnecting", "1m 15s")).toBe("Reconnecting… · 1m 15s");
    expect(orbStateCue("listening", "42s")).toBe("Listening");
  });
});
