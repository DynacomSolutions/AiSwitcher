import { afterEach, describe, expect, test } from "bun:test";
import {
  buildClaudeAgentHello,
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
      defaultVoice: "default",
      pathSuffix: "/api/ws/voice/webrtc",
    });
    expect(defaultPaletteForProvider("claude")).toBe("gold");
    expect(providerLabel("claude")).toBe("Claude Voice");
    expect(providerFamilyLabel("claude")).toBe("Anthropic / Claude");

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
      voice: "default",
      paletteId: "gold",
    });
  });
});

describe("VoiceRoomEngine Claude ws-webrtc transport", () => {
  test("completes ws-webrtc handshake, keep_alive, message_sse/text_reply_end, playback, server_interrupt, agent_peer, and close_stream", async () => {
    installBrowserMocks();

    const snapshots: VoiceRoomSnapshot[] = [];
    const transcripts: Array<{ agentId: string; text: string; isFinal: boolean }> = [];
    const interrupted: Array<{ agentId: string; text: string }> = [];
    const toolStatuses: Array<{ agentId: string; text: string }> = [];
    const errors: Array<{ agentId: string; message: string }> = [];

    const engine = await createEngine(
      {
        onSnapshotChange: (snap: VoiceRoomSnapshot) => snapshots.push(snap),
        onError: (agentId: string, _name: string, message: string) => errors.push({ agentId, message }),
        onUserTranscript: () => {},
        onAssistantTranscript: (agentId: string, text: string, isFinal: boolean) =>
          transcripts.push({ agentId, text, isFinal }),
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
            voice: "default",
            app: "agents-claude",
            url: "wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc",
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

    expect(ws.url).toBe("wss://gw.example.com/gateway/agents-claude/api/ws/voice/webrtc");
    expect(ws.protocols).toEqual(["claude-client-secret.SYNTHETIC_FIXTURE_TOKEN"]);
    expect(pc.addedTracks).toHaveLength(1);

    ws.open();
    ws.emitJson({ type: "session_server_initialized" });
    await flushMicrotasks();

    const offerMsg = ws.sentJson().find((m) => m.type === "media_offer");
    expect(offerMsg).toEqual({
      type: "media_offer",
      sdp: "v=0\r\nfake-claude-offer",
    });

    // Server sends media_answer using nested answer.sdp shape
    ws.emitJson({ type: "media_answer", answer: { sdp: "v=0\r\nfake-claude-answer" } });
    await flushMicrotasks();

    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: "v=0\r\nfake-claude-answer" });
    const helloMsg = ws
      .sentJson()
      .find((m) => m.type === "agent_peer" && (m.data as { type?: string })?.type === "agent.hello");
    expect(helloMsg).toBeDefined();
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");

    // Wait for keep_alive heartbeat
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(ws.sentJson().some((m) => m.type === "keep_alive")).toBe(true);

    // Stream assistant text via message_sse (multiple shapes + unknown shape) and commit on text_reply_end
    ws.emitJson({ type: "message_sse", delta: { text: "Hello " } });
    ws.emitJson({ type: "message_sse", data: JSON.stringify({ delta: { text: "from Claude." } }) });
    ws.emitJson({ type: "message_sse", data: { unknown: 123 } });
    ws.emitJson({ type: "text_reply_end" });

    expect(transcripts).toEqual([
      { agentId: CLAUDE_AGENT.id, text: "Hello ", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello from Claude.", isFinal: false },
      { agentId: CLAUDE_AGENT.id, text: "Hello from Claude.", isFinal: true },
    ]);

    // Playback start/end updates speaking state and sends playback_complete
    ws.emitJson({ type: "playback_start" });
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("speaking");
    ws.emitJson({ type: "playback_end" });
    expect(engine.getSnapshot().agents[CLAUDE_AGENT.id]?.state).toBe("listening");
    expect(ws.sentJson().some((m) => m.type === "playback_complete")).toBe(true);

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
});
