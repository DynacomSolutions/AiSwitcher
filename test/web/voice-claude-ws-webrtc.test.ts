import { afterEach, describe, expect, test } from "bun:test";
import {
  buildClaudeAgentHello,
  defaultPaletteForProvider,
  FALLBACK_PROVIDERS,
  formatClaudeVoiceError,
  normalizeVoiceForProvider,
  providerFamilyLabel,
  providerLabel,
  providerSupportsVoicePreview,
  type MicMode,
  type RoomMode,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import {
  claudePreviewSampleText,
  startClaudeWebRtcPreview,
  type PreviewWebSocket,
} from "../../apps/web/src/features/voice/claude-webrtc-preview.ts";
import type {
  PreviewAudioElement,
  PreviewDataChannel,
  PreviewPeerConnection,
  PreviewTrack,
} from "../../apps/web/src/features/voice/codex-webrtc-preview.ts";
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
  leaveAgent(agentId: string): void;
  disconnectAll(): void;
}

interface FakeSessionDesc {
  type: string;
  sdp?: string;
}

interface FakeTrack {
  enabled: boolean;
  readyState: string;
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
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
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

  emitClose(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED;
  }

  sentJson(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  iceGatheringState = "complete";
  connectionState = "connected";
  iceConnectionState = "connected";
  localDescription: FakeSessionDesc | null = null;
  remoteDescription: FakeSessionDesc | null = null;
  addedTracks: FakeTrack[] = [];
  closed = false;

  ontrack: ((ev: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  private listeners = new Map<string, Set<() => void>>();

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack(track: FakeTrack): Record<string, unknown> {
    this.addedTracks.push(track);
    return {};
  }

  addEventListener(event: string, cb: () => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(cb);
    this.listeners.set(event, set);
  }

  removeEventListener(event: string, cb: () => void): void {
    this.listeners.get(event)?.delete(cb);
  }

  async createOffer(): Promise<FakeSessionDesc> {
    return { type: "offer", sdp: "v=0\r\nfake-claude-offer" };
  }

  async setLocalDescription(desc: FakeSessionDesc): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: FakeSessionDesc): Promise<void> {
    this.remoteDescription = desc;
  }

  close(): void {
    this.closed = true;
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

class FakeAudioContext {
  state = "running";
  currentTime = 0;
  sampleRate = 24_000;
  destination = {};

  async resume(): Promise<void> {}
  async close(): Promise<void> {}
  createGain(): FakeGainNode {
    return new FakeGainNode();
  }
  createAnalyser(): FakeAnalyserNode {
    return new FakeAnalyserNode();
  }
  createMediaStreamSource(): { connect(): void; disconnect(): void } {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor(): {
    onaudioprocess: ((ev: unknown) => void) | null;
    connect(): void;
    disconnect(): void;
  } {
    return { onaudioprocess: null, connect() {}, disconnect() {} };
  }
}

function makeFakeTrack(): FakeTrack {
  const track: FakeTrack = {
    enabled: true,
    readyState: "live",
    stop() {
      this.readyState = "ended";
    },
    clone() {
      return makeFakeTrack();
    },
  };
  return track;
}

const g = globalThis as Record<string, unknown>;
const originalGlobals = {
  window: g.window,
  navigator: g.navigator,
  WebSocket: g.WebSocket,
  RTCPeerConnection: g.RTCPeerConnection,
  AudioContext: g.AudioContext,
  Audio: g.Audio,
};

function installBrowserMocks(): void {
  FakeWebSocket.instances = [];
  FakeRTCPeerConnection.instances = [];

  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    AudioContext: FakeAudioContext,
  };
  g.navigator = {
    mediaDevices: {
      async getUserMedia() {
        const track = makeFakeTrack();
        return {
          getAudioTracks: () => [track],
          getTracks: () => [track],
        };
      },
    },
  };
  g.WebSocket = FakeWebSocket;
  g.RTCPeerConnection = FakeRTCPeerConnection;
  g.AudioContext = FakeAudioContext;
  g.Audio = class {
    autoplay = false;
    muted = false;
    srcObject: unknown = null;
    play(): Promise<void> {
      return Promise.resolve();
    }
  };
}

afterEach(() => {
  g.window = originalGlobals.window;
  g.navigator = originalGlobals.navigator;
  g.WebSocket = originalGlobals.WebSocket;
  g.RTCPeerConnection = originalGlobals.RTCPeerConnection;
  g.AudioContext = originalGlobals.AudioContext;
  g.Audio = originalGlobals.Audio;
});

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function createEngine(
  callbacks: Record<string, unknown>,
  apiClient: Record<string, unknown>,
  options?: Record<string, unknown>,
): Promise<VoiceRoomEngineLike> {
  const mod = (await import(VOICE_ENGINE_MODULE)) as {
    VoiceRoomEngine: new (
      cb: Record<string, unknown>,
      api: Record<string, unknown>,
      opts?: Record<string, unknown>,
    ) => VoiceRoomEngineLike;
  };
  return new mod.VoiceRoomEngine(callbacks, apiClient, options);
}

const CLAUDE_AGENT: VoiceAgentSlot = {
  id: "agent-claude-voice",
  name: "Claude Voice",
  provider: "claude",
  model: "claude-voice",
  voice: "default",
  paletteId: "gold",
};

describe("Claude voice model helpers and storage validation", () => {
  test("exports claude catalog metadata, labels, palette, and buildClaudeAgentHello", () => {
    const claudeSpec = FALLBACK_PROVIDERS.find((p) => p.id === "claude");
    expect(claudeSpec).toMatchObject({
      id: "claude",
      label: "Claude Voice",
      transport: "ws-webrtc",
      defaultModel: "claude-voice",
      defaultVoice: "buttery",
      voices: ["buttery", "airy", "mellow", "glassy", "rounded"],
      pathSuffix: "/api/ws/voice/webrtc",
    });
    expect(normalizeVoiceForProvider("claude", "default")).toBe("buttery");
    expect(normalizeVoiceForProvider("claude", "airy")).toBe("airy");
    expect(normalizeVoiceForProvider("claude", "mellow")).toBe("mellow");
    expect(normalizeVoiceForProvider("claude", "")).toBe("buttery");
    expect(defaultPaletteForProvider("claude")).toBe("gold");
    expect(providerLabel("claude")).toBe("Claude Voice");
    expect(providerFamilyLabel("claude")).toBe("Anthropic / Claude");
    expect(providerSupportsVoicePreview("claude")).toBe(true);

    const hello = buildClaudeAgentHello("  Be concise.  ", [
      { speakerName: "User", text: "Hello Claude" },
      { speakerName: "Claude Voice", text: "Hi there" },
    ]);
    expect(hello).toEqual({
      type: "agent_peer",
      data: {
        type: "agent.hello",
        protocol: "agent-peer/1",
        features: ["tasks", "turns", "status"],
        note: "Be concise.",
        handover: "User: Hello Claude\nClaude Voice: Hi there",
      },
    });
  });

  test("sanitizeSavedVoiceAgents retains valid claude agents", () => {
    const sanitized = sanitizeSavedVoiceAgents([
      {
        id: "agent-claude-1",
        name: "Claude Voice",
        provider: "claude",
        model: "claude-voice",
        voice: "default",
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized![0]).toMatchObject({
      id: "agent-claude-1",
      provider: "claude",
      model: "claude-voice",
      voice: "buttery",
      paletteId: "gold",
    });
  });
});

describe("VoiceRoomEngine Claude ws-webrtc transport", () => {
  test("completes ws-webrtc handshake, keep_alive, message_sse/text_reply_end, playback, server_interrupt, agent_peer, and close_stream", async () => {
    installBrowserMocks();

    const snapshots: VoiceRoomSnapshot[] = [];
    const userTranscripts: Array<{ text: string; isFinal?: boolean }> = [];
    const transcripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];
    const playbackEvents: Array<{ agentId: string; isSpeaking: boolean; spokenCharIndex?: number }> = [];
    const interrupted: Array<{ agentId: string; text: string }> = [];
    const toolStatuses: Array<{ agentId: string; text: string }> = [];
    const errors: Array<{ agentId: string; message: string }> = [];

    const engine = await createEngine(
      {
        onSnapshotChange: (snap: VoiceRoomSnapshot) => snapshots.push(snap),
        onError: (agentId: string, _name: string, message: string) => errors.push({ agentId, message }),
        onUserTranscript: (text: string, meta?: { isFinal?: boolean }) =>
          userTranscripts.push({ text, isFinal: meta?.isFinal }),
        onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) =>
          transcripts.push({ agentId, text, isFinal }),
        onPlaybackProgress: (progress: { agentId: string; isSpeaking: boolean; spokenCharIndex?: number }) =>
          playbackEvents.push({
            agentId: progress.agentId,
            isSpeaking: progress.isSpeaking,
            spokenCharIndex: progress.spokenCharIndex,
          }),
        onAssistantInterrupted: (agentId: string, truncatedText: string) =>
          interrupted.push({ agentId, text: truncatedText }),
        onToolStatus: (agentId: string, text: string) => toolStatuses.push({ agentId, text }),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "claude",
            transport: "ws-webrtc",
            model: "claude-voice",
            voice: "buttery",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc?connect_reason=reconnect",
            token: "SYNTHETIC_FIXTURE_TOKEN",
          } satisfies VoiceSessionInfo,
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("should not call codex offer endpoint");
        },
      },
      { claudeKeepaliveMs: 25 },
    );

    await engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "Help the user with code.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    const pc = FakeRTCPeerConnection.instances[0]!;

    const parsedWsUrl = new URL(ws.url);
    expect(parsedWsUrl.origin + parsedWsUrl.pathname).toBe("wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc");
    expect(parsedWsUrl.searchParams.get("input_encoding")).toBe("linear16");
    expect(parsedWsUrl.searchParams.get("input_sample_rate")).toBe("16000");
    expect(parsedWsUrl.searchParams.get("input_channels")).toBe("1");
    expect(parsedWsUrl.searchParams.get("output_format")).toBe("opus_48000_32");
    expect(parsedWsUrl.searchParams.get("timezone")).toBeTruthy();
    expect(parsedWsUrl.searchParams.get("tts_speed")).toBe("1.00");
    expect(parsedWsUrl.searchParams.get("server_interrupt_enabled")).toBe("true");
    expect(parsedWsUrl.searchParams.get("client_aec")).toBe("true");
    // Pre-existing query param is preserved without duplication
    expect(parsedWsUrl.searchParams.getAll("connect_reason")).toEqual(["reconnect"]);
    // Legacy "default" voice normalises to "buttery"
    expect(parsedWsUrl.searchParams.get("voice")).toBe("buttery");
    expect(parsedWsUrl.searchParams.get("capabilities")).toBe("session_configuration,history_records,webrtc_media");
    // Default "claude-voice" model is omitted from query params
    expect(parsedWsUrl.searchParams.has("model")).toBe(false);
    expect(ws.protocols).toEqual(["claude-client-secret.SYNTHETIC_FIXTURE_TOKEN"]);
    expect(pc.addedTracks).toHaveLength(1);

    ws.open();
    ws.emitJson({ type: "session_server_initialized" });
    await flushMicrotasks();

    expect(ws.sentJson()).toContainEqual({
      type: "session_configure",
      data: { system: "Help the user with code.", no_tools: true },
    });
    expect(ws.sentJson().some((m) => m.type === "media_offer")).toBe(false);

    ws.emitJson({ type: "session_configured", data: { applied: true } });
    await flushMicrotasks();

    expect(ws.sentJson()).toContainEqual({
      type: "history_replace",
      data: { records: [] },
    });
    expect(ws.sentJson().some((m) => m.type === "media_offer")).toBe(false);

    ws.emitJson({ type: "history_replaced" });
    await flushMicrotasks();

    const offerMsg = ws.sentJson().find((m) => m.type === "media_offer");
    expect(offerMsg).toEqual({
      type: "media_offer",
      data: { sdp: "v=0\r\nfake-claude-offer" },
    });

    // Server sends media_answer using canonical data.sdp shape
    ws.emitJson({ type: "media_answer", data: { sdp: "v=0\r\nfake-claude-answer" } });
    await flushMicrotasks();

    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: "v=0\r\nfake-claude-answer" });
    const helloMsg = ws
      .sentJson()
      .find((m) => m.type === "agent_peer" && (m.data as { type?: string })?.type === "agent.hello");
    expect(helloMsg).toBeDefined();
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");

    // User interim transcription and user_input_end
    ws.emitJson({ type: "transcription_start" });
    ws.emitJson({ type: "transcript_interim", text: "Hello Claude" });
    expect(userTranscripts).toContainEqual({ text: "Hello Claude", isFinal: false });
    ws.emitJson({ type: "user_input_end" });

    // Wait for keep_alive heartbeat
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ws.sentJson().some((m) => m.type === "keep_alive")).toBe(true);

    // Stream assistant text via message_sse (multiple shapes including content_block_delta + unknown shape) and commit on text_reply_end
    ws.emitJson({ type: "message_sse", delta: { text: "Hello " } });
    ws.emitJson({ type: "message_sse", event: { type: "content_block_delta", delta: { text: "world " } } });
    ws.emitJson({ type: "message_sse", event: { type: "content_block_delta", data: { delta: { text: "again " } } } });
    ws.emitJson({ type: "message_sse", data: JSON.stringify({ type: "content_block_delta", delta: { text: "from Claude." } }) });
    ws.emitJson({ type: "message_sse", data: { unknown: 123 } });
    ws.emitJson({ type: "text_reply_end" });

    expect(transcripts).toEqual([
      { agentId: CLAUDE_AGENT.id, text: "Hello ", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello world ", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello world again ", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello world again from Claude.", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello world again from Claude.", isFinal: true },
    ]);

    // Playback start, tts_word progress, and playback_end update speaking state and send playback_complete
    ws.emitJson({ type: "playback_start" });
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("speaking");
    ws.emitJson({ type: "tts_word", word: "world", char_index: 6 });
    expect(playbackEvents).toContainEqual({
      agentId: CLAUDE_AGENT.id,
      isSpeaking: true,
      spokenCharIndex: 6,
    });
    ws.emitJson({ type: "playback_end" });
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");
    expect(ws.sentJson().some((m) => m.type === "playback_complete")).toBe(true);
    expect(playbackEvents.some((e) => e.agentId === CLAUDE_AGENT.id && !e.isSpeaking)).toBe(true);

    // Server interrupt triggers barge-in
    ws.emitJson({ type: "playback_start" });
    ws.emitJson({ type: "message_sse", text: "Partial reply" });
    ws.emitJson({ type: "server_interrupt" });
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");
    expect(interrupted).toHaveLength(1);

    // agent_peer task emits tool status and responds with agent.ack + agent.result
    ws.emitJson({
      type: "agent_peer",
      data: { type: "agent.task", id: "task-1", text: "Check build status" },
    });
    expect(toolStatuses).toContainEqual({
      agentId: CLAUDE_AGENT.id,
      text: "agent.task: Check build status",
    });
    expect(
      ws
        .sentJson()
        .some(
          (m) =>
            m.type === "agent_peer" &&
            (m.data as { type?: string; id?: string })?.type === "agent.ack" &&
            (m.data as { id?: string })?.id === "task-1",
        ),
    ).toBe(true);
    expect(
      ws
        .sentJson()
        .some(
          (m) =>
            m.type === "agent_peer" &&
            (m.data as { type?: string; id?: string })?.type === "agent.result" &&
            (m.data as { id?: string })?.id === "task-1",
        ),
    ).toBe(true);

    // Leave agent sends close_stream and closes both WS and PC
    engine.leaveAgent(CLAUDE_AGENT.id);
    expect(ws.sentJson().some((m) => m.type === "close_stream")).toBe(true);
    expect(ws.closed).toBe(true);
    expect(pc.closed).toBe(true);
    expect(errors).toEqual([]);
  });

  test("surfaces clear error message for bad_credential and allow_voice_call", async () => {
    installBrowserMocks();

    const errors: string[] = [];
    const engine = await createEngine(
      {
        onSnapshotChange: () => {},
        onError: (_id: string, _name: string, message: string) => errors.push(message),
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "claude",
            transport: "ws-webrtc",
            model: "claude-voice",
            voice: "default",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
            token: "SYNTHETIC_FIXTURE_TOKEN",
          } satisfies VoiceSessionInfo,
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unused");
        },
      },
      { claudeKeepaliveMs: 0 },
    );

    await engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.emitJson({ type: "error", code: "bad_credential" });
    await flushMicrotasks();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("user:voice");
    engine.disconnectAll();
  });

  test("includes explicit non-default model in query, treats session_configured applied=false as error, and falls back to media_offer if session_configured never arrives", async () => {
    installBrowserMocks();

    const errors: string[] = [];
    const engine = await createEngine(
      {
        onSnapshotChange: () => {},
        onError: (_id: string, _name: string, message: string) => errors.push(message),
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "claude",
            transport: "ws-webrtc",
            model: "claude-sonnet-5-5",
            voice: "airy",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
            token: "SYNTHETIC_FIXTURE_TOKEN",
          } satisfies VoiceSessionInfo,
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unused");
        },
      },
      { claudeKeepaliveMs: 0, claudeConfigureFallbackMs: 30 },
    );

    // Case 1: session_configured with applied: false surfaces error
    await engine.joinAgent({
      agent: { ...CLAUDE_AGENT, model: "claude-sonnet-5-5", voice: "airy" },
      instructions: "Test instructions",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws1 = FakeWebSocket.instances[0]!;
    const u1 = new URL(ws1.url);
    expect(u1.searchParams.get("model")).toBe("claude-sonnet-5-5");
    expect(u1.searchParams.get("voice")).toBe("airy");

    ws1.open();
    ws1.emitJson({ type: "session_server_initialized" });
    ws1.emitJson({ type: "session_configured", data: { applied: false, reason: "unsupported config" } });
    await flushMicrotasks();

    expect(errors).toEqual(["unsupported config"]);

    // Case 2: fallback timer sends media_offer if session_configured is never returned
    errors.length = 0;
    await engine.joinAgent({
      agent: { ...CLAUDE_AGENT, id: "agent-claude-fallback", model: "claude-voice", voice: "glassy" },
      instructions: "Fallback test",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.open();
    ws2.emitJson({ type: "session_server_initialized" });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flushMicrotasks();

    const fallbackOffer = ws2.sentJson().find((m) => m.type === "media_offer");
    expect(fallbackOffer).toEqual({
      type: "media_offer",
      data: { sdp: "v=0\r\nfake-claude-offer" },
    });
    expect(errors).toEqual([]);
    engine.disconnectAll();
  });

  test("surfaces nested msg.data errors for conversation_unavailable, media_unsupported, bad_credential, and allow_voice_call", async () => {
    expect(
      formatClaudeVoiceError({
        type: "error",
        data: {
          type: "error_fatal",
          error_code: "conversation_unavailable",
          display_message: "This chat is no longer available.",
          retryable: false,
          chat_refused_before_any_turn: true,
        },
      }),
    ).toBe("Claude Voice error (conversation_unavailable): This chat is no longer available.");

    expect(
      formatClaudeVoiceError({
        type: "error",
        data: {
          error_code: "media_unsupported",
          display_message: "Audio codec not supported by this session.",
        },
      }),
    ).toBe("Claude Voice error (media_unsupported): Audio codec not supported by this session.");

    expect(
      formatClaudeVoiceError({
        type: "error",
        data: {
          error_code: "bad_credential",
          display_message: "Missing user:voice scope.",
        },
      }),
    ).toBe(
      "Claude Voice authentication failed (Missing user:voice scope.). Ensure your Claude account has the user:voice OAuth scope.",
    );

    expect(
      formatClaudeVoiceError({
        type: "error",
        data: {
          error_code: "allow_voice_call",
          display_message: "Voice calls disabled for org.",
        },
      }),
    ).toBe("Claude Voice is disabled by organization policy (Voice calls disabled for org.).");

    installBrowserMocks();

    const errors: string[] = [];
    const engine = await createEngine(
      {
        onSnapshotChange: () => {},
        onError: (_id: string, _name: string, message: string) => errors.push(message),
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      {
        createVoiceSession: async () => ({
          session: {
            provider: "claude",
            transport: "ws-webrtc",
            model: "claude-voice",
            voice: "buttery",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
            token: "SYNTHETIC_FIXTURE_TOKEN",
          } satisfies VoiceSessionInfo,
        }),
        exchangeVoiceCodexOffer: async () => {
          throw new Error("unused");
        },
      },
      { claudeKeepaliveMs: 0 },
    );

    await engine.joinAgent({
      agent: CLAUDE_AGENT,
      instructions: "",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const ws = FakeWebSocket.instances[0]!;
    ws.open();
    ws.emitJson({
      type: "error",
      data: {
        type: "error_fatal",
        error_code: "conversation_unavailable",
        display_message: "This chat is no longer available.",
        retryable: false,
        chat_refused_before_any_turn: true,
      },
    });
    await flushMicrotasks();

    expect(errors).toEqual(["Claude Voice error (conversation_unavailable): This chat is no longer available."]);
    engine.disconnectAll();
  });
});

class FakePreviewSocket implements PreviewWebSocket {
  readonly url: string;
  readonly protocols: string | string[] | undefined;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

class FakePreviewTrack implements PreviewTrack {
  onunmute: (() => void) | null = null;
  stopped = false;
  stop(): void {
    this.stopped = true;
  }
}

class FakePreviewAudioElement implements PreviewAudioElement {
  autoplay = false;
  srcObject: unknown = null;
  played = false;
  paused = false;
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;

  play(): Promise<void> {
    this.played = true;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }
}

class FakePreviewPeerConnection extends EventTarget implements PreviewPeerConnection {
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: { type?: string; sdp?: string } | null = null;
  remoteDescription: { type: "answer"; sdp: string } | null = null;
  ontrack: ((ev: { streams?: readonly unknown[]; track?: PreviewTrack }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly transceivers: Array<{ kind: string; init?: { direction?: string } }> = [];
  closed = false;

  addTransceiver(kind: string, init?: { direction?: string }): Record<string, unknown> {
    this.transceivers.push({ kind, init });
    return {};
  }

  createDataChannel(_label: string): PreviewDataChannel {
    throw new Error("Claude preview does not use a WebRTC data channel");
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n" };
  }

  async setLocalDescription(desc: { type?: string; sdp?: string }): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: { type: "answer"; sdp: string }): Promise<void> {
    this.remoteDescription = desc;
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

describe("Claude WebSocket + WebRTC voice preview", () => {
  test("creates receive-only transceiver, authenticates with claude-client-secret, completes handshake, plays track, and cleans up on playback_end", async () => {
    const fakePc = new FakePreviewPeerConnection();
    const fakeAudio = new FakePreviewAudioElement();
    const fakeTrack = new FakePreviewTrack();
    const fakeStream = { id: "claude-preview-stream" };
    let fakeWs: FakePreviewSocket | null = null;
    const sessionRequests: Array<{ provider: string; model?: string; voice?: string; app?: string }> = [];
    let playingCount = 0;

    const handle = startClaudeWebRtcPreview({
      voice: "airy",
      model: "claude-voice",
      app: "agents-claude",
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      createWebSocket: (url, protocols) => {
        fakeWs = new FakePreviewSocket(url, protocols);
        return fakeWs;
      },
      onPlaying: () => {
        playingCount += 1;
      },
      createSession: async (body) => {
        sessionRequests.push(body);
        return {
          session: {
            provider: "claude",
            transport: "ws-webrtc",
            model: "claude-voice",
            voice: "airy",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
            token: "SYNTHETIC_FIXTURE_PREVIEW_TOKEN",
          },
        };
      },
    });

    await flushMicrotasks();

    expect(sessionRequests).toEqual([
      {
        provider: "claude",
        model: "claude-voice",
        voice: "airy",
        app: "agents-claude",
      },
    ]);
    expect(fakePc.transceivers).toEqual([{ kind: "audio", init: { direction: "recvonly" } }]);
    expect(fakeWs).not.toBeNull();
    const ws = fakeWs!;
    expect(ws.protocols).toEqual(["claude-client-secret.SYNTHETIC_FIXTURE_PREVIEW_TOKEN"]);
    const wsUrl = new URL(ws.url);
    expect(wsUrl.searchParams.get("voice")).toBe("airy");
    expect(wsUrl.searchParams.get("capabilities")).toBe("session_configuration,history_records,webrtc_media");

    ws.open();
    ws.emitJson({ type: "session_server_initialized" });
    await flushMicrotasks();

    const configureMsg = ws.sent.find((m) => m.type === "session_configure");
    expect(configureMsg).toBeDefined();
    expect((configureMsg?.data as { no_tools?: boolean; system?: string })?.no_tools).toBe(true);
    expect((configureMsg?.data as { system?: string })?.system).toContain(claudePreviewSampleText("airy"));

    ws.emitJson({ type: "session_configured", data: { applied: true } });
    await flushMicrotasks();
    expect(ws.sent).toContainEqual({ type: "history_replace", data: { records: [] } });

    ws.emitJson({ type: "history_replaced" });
    await flushMicrotasks();
    expect(ws.sent).toContainEqual({
      type: "media_offer",
      data: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n" },
    });

    ws.emitJson({
      type: "media_answer",
      data: { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n" },
    });
    await flushMicrotasks();

    expect(fakePc.remoteDescription).toEqual({
      type: "answer",
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n",
    });
    expect(
      ws.sent.some(
        (m) =>
          m.type === "agent_peer" &&
          (m.data as { type?: string; text?: string })?.type === "agent.written" &&
          (m.data as { text?: string })?.text?.includes(claudePreviewSampleText("airy")),
      ),
    ).toBe(true);

    fakePc.ontrack?.({ streams: [fakeStream], track: fakeTrack });
    ws.emitJson({ type: "playback_start" });
    expect(playingCount).toBe(1);
    expect(fakeAudio.played).toBe(true);

    ws.emitJson({ type: "playback_end" });
    await handle.done;

    expect(ws.sent).toContainEqual({ type: "playback_complete" });
    expect(ws.sent).toContainEqual({ type: "close_stream" });
    expect(ws.closed).toBe(true);
    expect(fakePc.closed).toBe(true);
    expect(fakeTrack.stopped).toBe(true);
    expect(fakeAudio.paused).toBe(true);
  });

  test("rejects with formatted nested msg.data error on server fatal error", async () => {
    const fakePc = new FakePreviewPeerConnection();
    const fakeAudio = new FakePreviewAudioElement();
    let fakeWs: FakePreviewSocket | null = null;

    const handle = startClaudeWebRtcPreview({
      voice: "buttery",
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      createWebSocket: (url, protocols) => {
        fakeWs = new FakePreviewSocket(url, protocols);
        return fakeWs;
      },
      createSession: async () => ({
        session: {
          provider: "claude",
          transport: "ws-webrtc",
          model: "claude-voice",
          voice: "buttery",
          app: "agents-claude",
          url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
          token: "SYNTHETIC_FIXTURE_PREVIEW_TOKEN",
        },
      }),
    });

    await flushMicrotasks();
    const ws = fakeWs!;
    ws.open();
    ws.emitJson({
      type: "error",
      data: {
        type: "error_fatal",
        error_code: "conversation_unavailable",
        display_message: "This chat is no longer available.",
        retryable: false,
      },
    });

    await expect(handle.done).rejects.toThrow(
      "Claude Voice error (conversation_unavailable): This chat is no longer available.",
    );
    expect(ws.closed).toBe(true);
    expect(fakePc.closed).toBe(true);
  });

  test("stop() resolves cleanly and closes WebSocket and peer connection", async () => {
    const fakePc = new FakePreviewPeerConnection();
    let fakeWs: FakePreviewSocket | null = null;

    const handle = startClaudeWebRtcPreview({
      voice: "mellow",
      createPeerConnection: () => fakePc,
      createWebSocket: (url, protocols) => {
        fakeWs = new FakePreviewSocket(url, protocols);
        return fakeWs;
      },
      createSession: async () => ({
        session: {
          provider: "claude",
          transport: "ws-webrtc",
          model: "claude-voice",
          voice: "mellow",
          app: "agents-claude",
          url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
          token: "SYNTHETIC_FIXTURE_PREVIEW_TOKEN",
        },
      }),
    });

    await flushMicrotasks();
    fakeWs!.open();
    handle.stop();
    await handle.done;

    expect(fakeWs!.sent).toContainEqual({ type: "close_stream" });
    expect(fakeWs!.closed).toBe(true);
    expect(fakePc.closed).toBe(true);
  });
});
