import { afterEach, describe, expect, test } from "bun:test";
import {
  defaultPaletteForProvider,
  FALLBACK_PROVIDERS,
  providerFamilyLabel,
  providerLabel,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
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

    // 0x03 queue/startup status frame surfaces in UI.
    const statusJson = new TextEncoder().encode(
      JSON.stringify({ status: "starting", message: "Waking hq GPU worker" }),
    );
    const statusFrame = new Uint8Array(1 + statusJson.length);
    statusFrame[0] = 0x03;
    statusFrame.set(statusJson, 1);
    ws.emitBinary(statusFrame);
    expect(statuses).toEqual([{ agentId: "agent-pp", text: "Waking hq GPU worker" }]);

    // 0x00 ready handshake transitions to listening and enables mic streaming.
    ws.emitBinary(new Uint8Array([0x00]));
    expect(engine.getSnapshot().agents["agent-pp"]?.state).toBe("listening");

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

  test("omits text_prompt query param when instructions are empty", async () => {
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

    await engine.joinAgent({
      agent: { ...agent, voice: "NATM0", customPrompt: "" },
      instructions: "   ",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const parsedUrl = new URL(FakeWebSocket.instances[0]!.url);
    expect(parsedUrl.searchParams.get("voice_prompt")).toBe("NATM0.pt");
    expect(parsedUrl.searchParams.has("text_prompt")).toBe(false);
    expect(parsedUrl.searchParams.get("format")).toBe("pcm16");

    engine.disconnectAll();
  });
});
