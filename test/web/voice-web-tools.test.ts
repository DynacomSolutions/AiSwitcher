import { afterEach, describe, expect, test } from "bun:test";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildThreadContextPrompt,
  CREATE_THREAD_TOOL,
  RENDER_UI_TOOL,
  VOICE_ROOM_TOOLS,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
  type VoiceAgentSlot,
} from "../../apps/web/src/features/voice/model.ts";
import type { VoiceSessionInfo } from "../../apps/web/src/types/api.ts";

const VOICE_ENGINE_MODULE = ["..", "..", "apps", "web", "src", "features", "voice", "voice-engine.ts"].join("/");

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly protocols?: string | string[];
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === MockWebSocket.CONNECTING) {
        this.readyState = MockWebSocket.OPEN;
        this.onopen?.();
      }
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const g = globalThis as Record<string, unknown>;
const origWindow = g.window;
const origWebSocket = g.WebSocket;
const origNavigator = g.navigator;
const origAudioContext = g.AudioContext;
const origRTCPeerConnection = g.RTCPeerConnection;

class FakeDataChannel {
  readyState: "connecting" | "open" | "closed" = "connecting";
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = "closed";
  }

  emitOpen(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  emitJson(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  iceGatheringState = "complete";
  connectionState = "connected";
  iceConnectionState = "connected";
  localDescription: { sdp: string } | null = null;
  dc: FakeDataChannel | null = null;
  ontrack: ((ev: { streams: unknown[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  constructor() {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTrack(): void {}

  createDataChannel(): FakeDataChannel {
    this.dc = new FakeDataChannel();
    queueMicrotask(() => {
      this.dc?.emitOpen();
    });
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
}

function installBrowserMocks() {
  MockWebSocket.instances = [];
  FakeRTCPeerConnection.instances = [];
  class FakeAudioContext {
    sampleRate = 24000;
    currentTime = 0;
    state = "running";
    destination = {};
    resume = async () => {};
    close = async () => {};
    createGain = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
    createAnalyser = () => ({ fftSize: 256, connect() {}, disconnect() {}, getByteTimeDomainData() {} });
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
    createScriptProcessor = () => ({ connect() {}, disconnect() {}, onaudioprocess: null });
  }
  (globalThis as Record<string, unknown>).WebSocket = MockWebSocket;
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).RTCPeerConnection = FakeRTCPeerConnection;
  (globalThis as Record<string, unknown>).window = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AudioContext: FakeAudioContext,
    location: { protocol: "https:", host: "console.example.test", origin: "https://console.example.test" },
  };
  (globalThis as Record<string, unknown>).navigator = {
    mediaDevices: {
      getUserMedia: async () => ({
        getAudioTracks: () => [{ enabled: true, stop() {}, clone() { return this; } }],
        getTracks: () => [{ enabled: true, stop() {} }],
      }),
    },
  };
}

afterEach(() => {
  (globalThis as Record<string, unknown>).window = origWindow;
  (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
  (globalThis as Record<string, unknown>).navigator = origNavigator;
  (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
  (globalThis as Record<string, unknown>).RTCPeerConnection = origRTCPeerConnection;
});

describe("voice web tool declarations across all providers", () => {
  test("includes web_search and web_fetch in VOICE_ROOM_TOOLS, Codex, Grok, and prompt instructions", () => {
    const names = VOICE_ROOM_TOOLS.map((t) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(WEB_SEARCH_TOOL.parameters.required).toEqual(["query"]);
    expect(WEB_SEARCH_TOOL.parameters.properties.categories?.enum).toEqual(["general", "news", "images"]);
    expect(RENDER_UI_TOOL.description).toContain("links");
    expect(RENDER_UI_TOOL.description).toContain("images");
    expect(CREATE_THREAD_TOOL.parameters.required).toEqual(["title"]);
    expect(WEB_FETCH_TOOL.parameters.required).toEqual(["url"]);

    const codexUpdate = buildCodexSessionUpdate({
      turnDetection: null,
      includeTools: true,
    }) as { session: { tools: Array<{ type: string; name: string }> } };
    expect(codexUpdate.session.tools.map((t) => t.name)).toContain("web_search");
    expect(codexUpdate.session.tools.map((t) => t.name)).toContain("web_fetch");

    const grokUpdate = buildGrokSessionUpdate({
      turnDetection: null,
      includeTools: true,
    }) as { session: { tools: Array<{ type: string; name: string }> } };
    expect(grokUpdate.session.tools.map((t) => t.name)).toContain("web_search");
    expect(grokUpdate.session.tools.map((t) => t.name)).toContain("web_fetch");

    const agent: VoiceAgentSlot = {
      id: "agent-grok-ara",
      name: "Grok Ara",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Ara",
      paletteId: "ember",
    };
    const prompt = buildThreadContextPrompt({
      activeAgent: agent,
      allAgents: [agent],
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(prompt).toContain("web_search");
    expect(prompt).toContain("web_fetch");
    expect(prompt).toContain('categories="images"');
    expect(prompt).toContain("render_ui");
    expect(prompt).toContain("NEVER spell out URLs aloud");
  });

  test("Codex WebRTC retains floor during slow web_fetch and suppresses response.create on user barge-in", async () => {
    installBrowserMocks();

    const statusEvents: Array<{ agentId: string; text: string }> = [];
    let resolveSlowFetch:
      | ((val: {
          url: string;
          title?: string;
          contentType: string;
          content: string;
          truncated: boolean;
        }) => void)
      | null = null;

    const makeFetchPromise = () =>
      new Promise<{
        url: string;
        title?: string;
        contentType: string;
        content: string;
        truncated: boolean;
      }>((resolve) => {
        resolveSlowFetch = resolve;
      });

    const apiClient = {
      createVoiceSession: async ({
        provider,
        model,
        voice,
      }: {
        provider: "grok" | "gemini" | "codex";
        model?: string;
        voice?: string;
      }) => {
        const session: VoiceSessionInfo = {
          provider,
          transport: provider === "codex" ? "webrtc" : "websocket",
          model: model ?? "gpt-realtime-1.5",
          voice: voice ?? "alloy",
          app: `agents-${provider}`,
          url: "https://console.example.test/api/voice/codex/offer",
          token: "SYNTHETIC_FIXTURE_SESSION_TOKEN",
        };
        return { session };
      },
      exchangeVoiceCodexOffer: async () => ({
        sdp: "v=0\r\n",
        app: "agents-codex",
        model: "gpt-realtime-1.5",
        voice: "alloy",
      }),
      voiceWebFetch: async () => makeFetchPromise(),
    };

    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => {},
        onError: () => {},
        onUserTranscript: () => {},
        onAssistantTranscript: () => {},
        onToolStatus: (agentId: string, text: string) => statusEvents.push({ agentId, text }),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => {},
      },
      apiClient,
    );

    const codexAgent: VoiceAgentSlot = {
      id: "agent-codex-alloy",
      name: "Codex Alloy",
      provider: "codex",
      model: "gpt-realtime-1.5",
      voice: "alloy",
      paletteId: "jade",
    };

    await engine.joinAgent({
      agent: codexAgent,
      instructions: "Test",
      micMode: "open",
      muted: true,
      roomMode: "round-table",
    });
    await new Promise((r) => setTimeout(r, 15));

    const pc = FakeRTCPeerConnection.instances[0]!;
    const dc = pc.dc!;
    expect(dc.readyState).toBe("open");

    // 1. Normal slow fetch: response.created -> response.function_call_arguments.done -> response.done
    dc.emitJson({ type: "response.created" });
    dc.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "codex-fetch-1",
      name: "web_fetch",
      arguments: JSON.stringify({ url: "https://example.com/slow-page" }),
    });
    dc.emitJson({ type: "response.done" });

    // Floor must be retained and state must remain "thinking" while slow fetch runs
    const midSnapshot = engine.getSnapshot();
    expect(midSnapshot.speakingAgentId).toBe("agent-codex-alloy");
    expect(midSnapshot.agents["agent-codex-alloy"]?.state).toBe("thinking");

    // Resolve slow fetch -> both function_call_output and response.create must be sent
    resolveSlowFetch!({
      url: "https://example.com/slow-page",
      title: "Slow Page",
      contentType: "text/html",
      content: "Fetched content.",
      truncated: false,
    });
    await new Promise((r) => setTimeout(r, 15));

    const sentAfterFirst = dc.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    const firstOutput = sentAfterFirst.find(
      (m) => m.type === "conversation.item.create" && (m.item as Record<string, unknown>)?.call_id === "codex-fetch-1",
    );
    expect(firstOutput).toBeDefined();
    expect(sentAfterFirst.filter((m) => m.type === "response.create")).toHaveLength(1);
    expect(statusEvents).toContainEqual({
      agentId: "agent-codex-alloy",
      text: "Codex Alloy read example.com",
    });

    // 2. Barge-in during slow fetch: user interrupts before fetch resolves -> stale resolution is dropped completely
    dc.sent = [];
    dc.emitJson({ type: "response.created" });
    dc.emitJson({
      type: "response.function_call_arguments.done",
      call_id: "codex-fetch-2",
      name: "web_fetch",
      arguments: JSON.stringify({ url: "https://example.com/barge-in-page" }),
    });
    dc.emitJson({ type: "response.done" });

    // User barges in while fetch is still in flight
    dc.emitJson({ type: "input_audio_buffer.speech_started" });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // Now the delayed fetch resolves
    resolveSlowFetch!({
      url: "https://example.com/barge-in-page",
      title: "Barge-In Page",
      contentType: "text/html",
      content: "Delayed content.",
      truncated: false,
    });
    await new Promise((r) => setTimeout(r, 15));

    const sentAfterBargeIn = dc.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
    const secondOutput = sentAfterBargeIn.find(
      (m) => m.type === "conversation.item.create" && (m.item as Record<string, unknown>)?.call_id === "codex-fetch-2",
    );
    expect(secondOutput).toBeUndefined();
    expect(sentAfterBargeIn.filter((m) => m.type === "response.create")).toHaveLength(0);

    engine.disconnectAll();
  });
});
