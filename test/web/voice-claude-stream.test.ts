import { afterEach, describe, expect, test } from "bun:test";
import type {
  MicMode,
  RoomMode,
  VoiceAgentSlot,
  VoiceRoomSnapshot,
  VoiceTranscriptItem,
} from "../../apps/web/src/features/voice/model.ts";
import type { VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

const VOICE_ENGINE_MODULE = ["..", "..", "apps", "web", "src", "features", "voice", "voice-engine.ts"].join("/");
const SYNTHETIC_TOKEN = "ais_SYNTHETIC_FIXTURE_claude_stream_token";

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
  sendTextMessage(text: string): void;
  commitSpeech(): void;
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
  sentText: string[] = [];
  sentBinary: Uint8Array[] = [];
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

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitBinary(bytes: Uint8Array): void {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: ab });
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sentText.push(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.sentBinary.push(new Uint8Array(data.slice(0)));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.sentBinary.push(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
    }
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sentText.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

class FakeGainNode {
  gain = { value: 1 };
  connect(): void {}
  disconnect(): void {}
}

class FakeAnalyserNode {
  fftSize = 256;
  smoothingTimeConstant = 0.8;
  getByteTimeDomainData(arr: Uint8Array): void {
    arr.fill(128);
  }
  connect(): void {}
  disconnect(): void {}
}

class FakeScriptProcessorNode {
  static last: FakeScriptProcessorNode | null = null;
  onaudioprocess: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
  constructor() {
    FakeScriptProcessorNode.last = this;
  }
  connect(): void {}
  disconnect(): void {}
  emitAudio(samples: Float32Array): void {
    this.onaudioprocess?.({
      inputBuffer: {
        getChannelData: () => samples,
      },
    });
  }
}

interface PlayedBufferRecord {
  channels: number;
  length: number;
  sampleRate: number;
  samples: Float32Array;
  stopped: boolean;
  onended: (() => void) | null;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 48_000;
  currentTime = 0;
  state = "running";
  destination = {};
  playedBuffers: PlayedBufferRecord[] = [];
  closed = false;

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  async resume(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
  createGain(): FakeGainNode {
    return new FakeGainNode();
  }
  createAnalyser(): FakeAnalyserNode {
    return new FakeAnalyserNode();
  }
  createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
    return { connect: () => {}, disconnect: () => {} };
  }
  createScriptProcessor(): FakeScriptProcessorNode {
    return new FakeScriptProcessorNode();
  }
  createBuffer(channels: number, length: number, sampleRate: number): {
    duration: number;
    sampleRate: number;
    getChannelData: () => Float32Array;
    copyToChannel: (source: Float32Array, channelNumber: number) => void;
  } {
    const data = new Float32Array(length);
    const record: PlayedBufferRecord = {
      channels,
      length,
      sampleRate,
      samples: data,
      stopped: false,
      onended: null,
    };
    this.playedBuffers.push(record);
    return {
      duration: length / sampleRate,
      sampleRate,
      getChannelData: () => data,
      copyToChannel: (source: Float32Array) => {
        data.set(source.subarray(0, data.length));
      },
    };
  }
  createBufferSource(): {
    buffer: unknown;
    onended: (() => void) | null;
    connect: () => void;
    start: (when?: number) => void;
    stop: () => void;
    disconnect: () => void;
  } {
    const record = this.playedBuffers[this.playedBuffers.length - 1];
    const src = {
      buffer: null as unknown,
      onended: null as (() => void) | null,
      connect: () => {},
      start: () => {
        if (record) {
          record.onended = src.onended;
        }
      },
      stop: () => {
        if (record) {
          record.stopped = true;
        }
      },
      disconnect: () => {},
    };
    return src;
  }
}

const g = globalThis as unknown as Record<string, unknown>;
const origGlobals = {
  WebSocket: g.WebSocket,
  AudioContext: g.AudioContext,
  navigator: g.navigator,
  window: g.window,
  fetch: g.fetch,
};

function installBrowserMocks(fetchMock: typeof fetch): void {
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];
  FakeScriptProcessorNode.last = null;

  (globalThis as unknown as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as unknown as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as unknown as Record<string, unknown>).fetch = fetchMock;

  const fakeTrack = {
    enabled: true,
    readyState: "live",
    stop: () => {},
    clone: () => fakeTrack,
  };
  const fakeStream = {
    getTracks: () => [fakeTrack],
    getAudioTracks: () => [fakeTrack],
  };

  (globalThis as unknown as Record<string, unknown>).navigator = {
    mediaDevices: {
      getUserMedia: async () => fakeStream,
    },
  };
  (globalThis as unknown as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    AudioContext: FakeAudioContext,
  };
}

afterEach(() => {
  (globalThis as unknown as Record<string, unknown>).WebSocket = origGlobals.WebSocket;
  (globalThis as unknown as Record<string, unknown>).AudioContext = origGlobals.AudioContext;
  (globalThis as unknown as Record<string, unknown>).navigator = origGlobals.navigator;
  (globalThis as unknown as Record<string, unknown>).window = origGlobals.window;
  (globalThis as unknown as Record<string, unknown>).fetch = origGlobals.fetch;
});

const CLAUDE_AGENT: VoiceAgentSlot = {
  id: "agent-claude-stream",
  name: "Claude Voice",
  provider: "claude",
  model: "claude-voice",
  voice: "buttery",
  paletteId: "gold",
};

const CLAUDE_SESSION: VoiceSessionInfo = {
  provider: "claude",
  transport: "claude-stream",
  model: "claude-voice",
  voice: "buttery",
  app: "ais-voice-claude",
  url: "wss://gw.example.com/gateway/ais-voice-claude/api/ws/speech_to_text/voice_stream",
  ttsUrl: "wss://gw.example.com/gateway/ais-voice-claude/api/ws/text_to_speech/text_stream",
  turnUrl: "/api/voice/claude/turn",
  token: SYNTHETIC_TOKEN,
};

async function createEngine(
  callbacks?: {
    onUserTranscript?: (text: string, meta?: { isFinal?: boolean }) => void;
    onAssistantTranscript?: (agentId: string, text: string, isFinal: boolean) => void;
    onError?: (agentId: string, name: string, message: string) => void;
  },
  options?: { claudeKeepaliveMs?: number },
): Promise<VoiceRoomEngineLike> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (
      callbacks: Record<string, unknown>,
      apiClient: { createVoiceSession: () => Promise<{ session: VoiceSessionInfo }> },
      options?: { claudeKeepaliveMs?: number },
    ) => VoiceRoomEngineLike;
  };
  return new mod.VoiceRoomEngine(
    {
      onSnapshotChange: () => {},
      onError: callbacks?.onError ?? (() => {}),
      onUserTranscript: callbacks?.onUserTranscript ?? (() => {}),
      onAssistantTranscript: callbacks?.onAssistantTranscript ?? (() => {}),
      onPlaybackProgress: () => {},
      onAssistantInterrupted: () => {},
      onToolStatus: () => {},
      onToolSendToThread: async () => ({ ok: true }),
      onAnalysersReady: () => {},
    },
    {
      createVoiceSession: async () => ({ session: CLAUDE_SESSION }),
    },
    options,
  );
}

function makeSseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(ev));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("Claude two-way voice stream (claude-stream)", () => {
  test("extractClaudeTtsChunks splits on sentence boundaries and maxChars", async () => {
    const mod = (await import(VOICE_ENGINE_MODULE)) as {
      extractClaudeTtsChunks: (buf: string, maxChars?: number) => { chunks: string[]; remainder: string };
    };
    const r1 = mod.extractClaudeTtsChunks("Hello there. How are you? Almost");
    expect(r1.chunks).toEqual(["Hello there.", "How are you?"]);
    expect(r1.remainder).toBe("Almost");

    const r2 = mod.extractClaudeTtsChunks("Line one\nLine two", 120);
    expect(r2.chunks).toEqual(["Line one"]);
    expect(r2.remainder).toBe("Line two");

    const longText = "word ".repeat(30).trim();
    const r3 = mod.extractClaudeTtsChunks(longText, 50);
    expect(r3.chunks.length).toBeGreaterThanOrEqual(2);
    expect(r3.chunks.every((c) => c.length <= 50)).toBe(true);
  });

  test("full two-way lifecycle: STT connect + KeepAlive, mic PCM16, turn SSE -> TTS chunks + 16kHz playback, and CloseStream on teardown", async () => {
    const turnRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const assistantTranscripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];

    installBrowserMocks((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      turnRequests.push({
        url,
        headers,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return makeSseResponse([
        `event: delta\ndata: {"text":"Hello there. "}\n\n`,
        `event: delta\ndata: {"text":"Nice to meet you!"}\n\n`,
        `event: done\ndata: {}\n\n`,
      ]);
    }) as typeof fetch);

    const engine = await createEngine(
      {
        onAssistantTranscript: (agentId, text, isFinal) => assistantTranscripts.push({ agentId, text, isFinal }),
      },
      { claudeKeepaliveMs: 15 },
    );
    const joinPromise = engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "Be brief and helpful.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const sttWs = FakeWebSocket.instances[0]!;
    expect(sttWs.url).toContain("/api/ws/speech_to_text/voice_stream?");
    expect(sttWs.url).toContain("encoding=linear16");
    expect(sttWs.url).toContain("sample_rate=16000");
    expect(sttWs.url).toContain("channels=1");
    expect(sttWs.url).toContain("keepalive_ack=true");
    expect(sttWs.protocols).toEqual([`claude-client-secret.${SYNTHETIC_TOKEN}`]);

    sttWs.open();
    await joinPromise;

    const snapAfterOpen = engine.getSnapshot();
    expect(snapAfterOpen.agents[CLAUDE_AGENT.id]?.state).toBe("listening");

    // KeepAlive fires on claudeKeepaliveMs interval
    await Bun.sleep(25);
    expect(sttWs.sentJson().some((msg) => msg.type === "KeepAlive")).toBe(true);

    // Mic PCM16 frames from onaudioprocess are resampled (48kHz -> 16kHz) and sent as binary
    expect(FakeScriptProcessorNode.last).not.toBeNull();
    const micSamples = new Float32Array(480);
    micSamples.fill(0.25);
    FakeScriptProcessorNode.last!.emitAudio(micSamples);
    expect(sttWs.sentBinary.length).toBeGreaterThanOrEqual(1);
    // 480 samples @ 48kHz -> 160 samples @ 16kHz -> 320 bytes PCM16
    expect(sttWs.sentBinary[0]!.byteLength).toBe(320);

    // STT emits interim + final + endpoint -> triggers POST /api/voice/claude/turn + TTS WS
    sttWs.emitJson({ type: "TranscriptInterim", data: "Hello" });
    sttWs.emitJson({ type: "TranscriptText", data: "Hello Claude" });
    sttWs.emitJson({ type: "TranscriptEndpoint" });

    await Bun.sleep(15);

    expect(turnRequests).toHaveLength(1);
    expect(turnRequests[0]?.url).toBe("/api/voice/claude/turn");
    expect(turnRequests[0]?.headers["x-ais-console"]).toBe("1");
    expect(turnRequests[0]?.body).toEqual({
      model: "claude-voice",
      system: "Be brief and helpful.",
      messages: [{ role: "user", content: "Hello Claude" }],
    });

    // TTS WS was opened with output_format=pcm_16000&voice=buttery and protocol
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ttsWs = FakeWebSocket.instances[1]!;
    expect(ttsWs.url).toContain("/api/ws/text_to_speech/text_stream?");
    expect(ttsWs.url).toContain("output_format=pcm_16000");
    expect(ttsWs.url).toContain("voice=buttery");
    expect(ttsWs.protocols).toEqual([`claude-client-secret.${SYNTHETIC_TOKEN}`]);
    expect(ttsWs.binaryType).toBe("arraybuffer");

    // Open TTS WS -> queued text_chunk + close_stream flush immediately
    ttsWs.open();
    await Bun.sleep(5);
    const ttsMessages = ttsWs.sentJson();
    expect(ttsMessages.some((m) => m.type === "text_chunk" && m.text === "Hello there.")).toBe(true);
    expect(ttsMessages.some((m) => m.type === "text_chunk" && m.text === "Nice to meet you!")).toBe(true);
    expect(ttsMessages[ttsMessages.length - 1]).toEqual({ type: "close_stream" });

    // Assistant transcript deltas were emitted
    const assistantTranscript = assistantTranscripts.map((t) => t.text).join("");
    expect(assistantTranscript).toContain("Hello there.");
    expect(assistantTranscript).toContain("Nice to meet you!");

    // TTS sends binary 16 kHz PCM16 audio -> played via AudioContext.createBuffer(..., 16000)
    const pcm16 = new Int16Array(320);
    pcm16.fill(4096);
    ttsWs.emitBinary(new Uint8Array(pcm16.buffer));
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("speaking");

    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.playedBuffers.length).toBeGreaterThanOrEqual(1);
    expect(ctx.playedBuffers[0]?.sampleRate).toBe(16_000);
    expect(ctx.playedBuffers[0]?.length).toBe(320);

    // SpeechComplete + audio buffer onended transitions back to listening
    ttsWs.emitJson({ type: "SpeechComplete" });
    ctx.playedBuffers[0]?.onended?.();
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");

    // Teardown sends CloseStream and closes STT WS
    engine.leaveAgent(CLAUDE_AGENT.id);
    expect(sttWs.sentJson().some((msg) => msg.type === "CloseStream")).toBe(true);
    expect(sttWs.closed).toBe(true);
  });

  test("barge-in aborts in-flight turn fetch, closes TTS WS, and stops playback", async () => {
    let capturedSignal: AbortSignal | undefined;

    installBrowserMocks((async (_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }) as typeof fetch);

    const engine = await createEngine(undefined, { claudeKeepaliveMs: 60_000 });
    const joinPromise = engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    await Bun.sleep(5);
    const sttWs = FakeWebSocket.instances[0]!;
    sttWs.open();
    await joinPromise;

    // Trigger a turn via sendTextMessage
    engine.sendTextMessage("Tell me a long story");
    await Bun.sleep(10);

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ttsWs = FakeWebSocket.instances[1]!;
    ttsWs.open();

    // Feed a TTS audio chunk so assistant is speaking
    const pcm16 = new Int16Array(160);
    pcm16.fill(2048);
    ttsWs.emitBinary(new Uint8Array(pcm16.buffer));
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("speaking");

    // User barges in with TranscriptInterim
    sttWs.emitJson({ type: "TranscriptInterim", data: "Wait stop" });
    await Bun.sleep(5);

    expect(capturedSignal?.aborted).toBe(true);
    expect(ttsWs.closed).toBe(true);
    expect(FakeAudioContext.instances[0]?.playedBuffers[0]?.stopped).toBe(true);
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");

    engine.disconnectAll();
  });

  test("commitSpeech flushes pending STT utterance into a Claude turn", async () => {
    const turnBodies: Array<Record<string, unknown>> = [];

    installBrowserMocks((async (_input: string | URL | Request, init?: RequestInit) => {
      turnBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return makeSseResponse([
        `event: delta\ndata: {"text":"Got it."}\n\n`,
        `event: done\ndata: {}\n\n`,
      ]);
    }) as typeof fetch);

    const engine = await createEngine(undefined, { claudeKeepaliveMs: 60_000 });
    const joinPromise = engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "",
      micMode: "ptt",
      muted: false,
      roomMode: "direct",
    });

    await Bun.sleep(5);
    const sttWs = FakeWebSocket.instances[0]!;
    sttWs.open();
    await joinPromise;

    // TranscriptText without TranscriptEndpoint yet
    sttWs.emitJson({ type: "TranscriptText", data: "Manual commit test" });
    expect(turnBodies).toHaveLength(0);

    engine.commitSpeech();
    await Bun.sleep(10);

    expect(turnBodies).toHaveLength(1);
    expect(turnBodies[0]?.messages).toEqual([{ role: "user", content: "Manual commit test" }]);

    engine.disconnectAll();
  });
});
