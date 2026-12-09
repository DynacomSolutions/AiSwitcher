import { afterEach, describe, expect, test } from "bun:test";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  buildThreadContextPrompt,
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

function installBrowserMocks() {
  MockWebSocket.instances = [];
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
});

describe("voice web tool declarations across all providers", () => {
  test("includes web_search and web_fetch in VOICE_ROOM_TOOLS, Codex, Grok, and prompt instructions", () => {
    const names = VOICE_ROOM_TOOLS.map((t) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(WEB_SEARCH_TOOL.parameters.required).toEqual(["query"]);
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
  });

  test("executes web_search and web_fetch for Grok Realtime and Gemini StreamVoice and emits status entries", async () => {
    installBrowserMocks();

    const statusEvents: Array<{ agentId: string; text: string }> = [];
    const searchCalls: Array<Record<string, unknown>> = [];
    const fetchCalls: Array<Record<string, unknown>> = [];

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
          transport: "websocket",
          model: model ?? "default",
          voice: voice ?? "Ara",
          app: `agents-${provider}`,
          url: provider === "gemini" ? "wss://console.example.test/gateway/agents-gemini/v1beta/live" : "wss://console.example.test/gateway/agents-grok/xai/v1/realtime",
          token: "SYNTHETIC_FIXTURE_SESSION_TOKEN",
        };
        return { session };
      },
      exchangeVoiceCodexOffer: async () => ({ sdp: "", app: "agents-codex", model: "gpt-realtime-1.5", voice: "alloy" }),
      voiceWebSearch: async (body: { query: string; categories?: "general" | "news"; timeRange?: "day" | "week" | "month" | "year"; maxResults?: number }) => {
        searchCalls.push(body as unknown as Record<string, unknown>);
        return {
          query: body.query,
          results: [
            {
              title: "AI Breakthrough",
              url: "https://example.com/ai-news",
              snippet: "A concise summary of the latest news.",
              publishedDate: "2026-12-09",
            },
          ],
        };
      },
      voiceWebFetch: async (body: { url: string; maxChars?: number }) => {
        fetchCalls.push(body as unknown as Record<string, unknown>);
        return {
          url: body.url,
          title: "AI Breakthrough",
          contentType: "text/html",
          content: "Full article text from example.com.",
          truncated: false,
        };
      },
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

    const grokAgent: VoiceAgentSlot = {
      id: "agent-grok-ara",
      name: "Grok Ara",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Ara",
      paletteId: "ember",
    };

    await engine.joinAgent({
      agent: grokAgent,
      instructions: "Test",
      micMode: "open",
      muted: true,
      roomMode: "round-table",
    });
    await new Promise((r) => setTimeout(r, 10));

    const grokWs = MockWebSocket.instances[0]!;
    grokWs.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-search-1",
      name: "web_search",
      arguments: JSON.stringify({ query: "latest AI news", categories: "news", timeRange: "day" }),
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toEqual({ query: "latest AI news", categories: "news", timeRange: "day" });
    expect(statusEvents).toContainEqual({
      agentId: "agent-grok-ara",
      text: 'Grok Ara searched the web: "latest AI news" (1 result)',
    });

    const grokToolOutputFrame = grokWs.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => m.type === "conversation.item.create" && (m.item as Record<string, unknown>)?.call_id === "call-search-1");
    expect(grokToolOutputFrame).toBeDefined();
    const grokOutput = JSON.parse((grokToolOutputFrame!.item as { output: string }).output) as {
      ok: boolean;
      resultCount: number;
      results: Array<{ source: string; title: string }>;
    };
    expect(grokOutput.ok).toBe(true);
    expect(grokOutput.resultCount).toBe(1);
    expect(grokOutput.results[0]!.source).toBe("example.com");

    // Now test Gemini StreamVoice setup declarations and web_fetch tool call
    const geminiAgent: VoiceAgentSlot = {
      id: "agent-gemini-live",
      name: "Gemini Live",
      provider: "gemini",
      model: "models/antigravity-voice",
      voice: "Zephyr",
      paletteId: "sapphire",
    };

    await engine.joinAgent({
      agent: geminiAgent,
      instructions: "Test",
      micMode: "open",
      muted: true,
      roomMode: "round-table",
    });
    await new Promise((r) => setTimeout(r, 10));

    const geminiWs = MockWebSocket.instances[1]!;
    const setupFrame = JSON.parse(geminiWs.sent[0]!) as {
      setup: { tools: Array<{ functionDeclarations: Array<{ name: string }> }> };
    };
    const geminiToolNames = setupFrame.setup.tools[0]!.functionDeclarations.map((d) => d.name);
    expect(geminiToolNames).toContain("web_search");
    expect(geminiToolNames).toContain("web_fetch");

    geminiWs.emitMessage({ setupComplete: {} });
    geminiWs.emitMessage({
      toolCall: {
        functionCalls: [
          {
            id: "gem-fetch-1",
            name: "web_fetch",
            args: { url: "https://example.com/ai-news" },
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toEqual({ url: "https://example.com/ai-news" });
    expect(statusEvents).toContainEqual({
      agentId: "agent-gemini-live",
      text: "Gemini Live read example.com",
    });

    const geminiReplyFrame = geminiWs.sent
      .map((s) => JSON.parse(s) as Record<string, unknown>)
      .find((m) => Boolean(m.toolResponse)) as
      | { toolResponse: { functionResponses: Array<{ id: string; name: string; response: Record<string, unknown> }> } }
      | undefined;
    expect(geminiReplyFrame).toBeDefined();
    expect(geminiReplyFrame!.toolResponse.functionResponses[0]!.response).toMatchObject({
      ok: true,
      url: "https://example.com/ai-news",
      source: "example.com",
      title: "AI Breakthrough",
    });

    engine.disconnectAll();
  });
});
