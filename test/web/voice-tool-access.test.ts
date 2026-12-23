import { afterEach, describe, expect, test } from "bun:test";
import { validateA2UISurface, type A2UISurface } from "../../apps/web/src/features/voice/a2ui.ts";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  VOICE_ROOM_TOOLS,
  type AgentToolboxId,
  type VoiceAgentSlot,
} from "../../apps/web/src/features/voice/model.ts";
import {
  effectivePersistedToolboxes,
  parseToolAccessActionId,
  resolveRequiredToolbox,
} from "../../apps/web/src/features/voice/tool-access.ts";
import type { VoiceSessionInfo, VoiceToolInvokeBody } from "../../apps/web/src/types/api.ts";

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
  g.WebSocket = MockWebSocket;
  g.AudioContext = FakeAudioContext;
  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    AudioContext: FakeAudioContext,
    location: {
      protocol: "https:",
      host: "console.example.test",
      hostname: "console.example.test",
      origin: "https://console.example.test",
    },
  };
  g.navigator = {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [{ enabled: true, stop() {} }],
        getAudioTracks: () => [{ enabled: true, stop() {}, clone() { return this; } }],
      }),
    },
  };
}

function restoreBrowserMocks() {
  g.window = origWindow;
  g.WebSocket = origWebSocket;
  g.navigator = origNavigator;
  g.AudioContext = origAudioContext;
}

function makeAgent(id: string, toolboxes?: string[]): VoiceAgentSlot {
  return {
    id,
    name: "Grok Ara",
    provider: "grok",
    model: "grok-voice-realtime",
    voice: "Ara",
    paletteId: "ember",
    ...(toolboxes !== undefined ? { toolboxes } : {}),
  };
}

function getLastToolOutput(ws: MockWebSocket, callId: string): Record<string, unknown> {
  const outputs = ws.sent
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((m) => m.type === "conversation.item.create")
    .map((m) => m.item as Record<string, unknown>)
    .filter((item) => item?.type === "function_call_output" && item.call_id === callId);
  expect(outputs.length).toBeGreaterThan(0);
  return JSON.parse(String(outputs[outputs.length - 1]!.output)) as Record<string, unknown>;
}

afterEach(() => {
  restoreBrowserMocks();
});

describe("voice toolboxes and request_tool_access approval cards", () => {
  test("declares request_tool_access and invoke_toolbox in VOICE_ROOM_TOOLS, Codex, and Grok", () => {
    const names = VOICE_ROOM_TOOLS.map((t) => t.name);
    expect(names).toContain("request_tool_access");
    expect(names).toContain("invoke_toolbox");

    const codex = buildCodexSessionUpdate({ turnDetection: null, includeTools: true }) as {
      session: { tools: Array<{ name: string }> };
    };
    expect(codex.session.tools.map((t) => t.name)).toContain("request_tool_access");
    expect(codex.session.tools.map((t) => t.name)).toContain("invoke_toolbox");

    const grok = buildGrokSessionUpdate({ turnDetection: null, includeTools: true }) as {
      session: { tools: Array<{ name: string }> };
    };
    expect(grok.session.tools.map((t) => t.name)).toContain("request_tool_access");
    expect(grok.session.tools.map((t) => t.name)).toContain("invoke_toolbox");
  });

  test("maps tools to toolboxes and defaults empty/unset agent toolboxes to web + t3_read", () => {
    expect(effectivePersistedToolboxes({ toolboxes: undefined })).toEqual(["web", "t3_read"]);
    expect(effectivePersistedToolboxes({ toolboxes: [] })).toEqual(["web", "t3_read"]);
    expect(effectivePersistedToolboxes({ toolboxes: ["higgsfield"] })).toEqual(["higgsfield"]);

    expect(resolveRequiredToolbox("web_search")).toBe("web");
    expect(resolveRequiredToolbox("web_fetch")).toBe("web");
    expect(resolveRequiredToolbox("list_projects")).toBe("t3_read");
    expect(resolveRequiredToolbox("list_threads")).toBe("t3_read");
    expect(resolveRequiredToolbox("read_thread")).toBe("t3_read");
    expect(resolveRequiredToolbox("create_thread")).toBe("t3_write");
    expect(resolveRequiredToolbox("launch_thread")).toBe("t3_write");
    expect(resolveRequiredToolbox("send_to_thread")).toBe("t3_write");
    expect(resolveRequiredToolbox("invoke_toolbox", { toolbox: "higgsfield" })).toBe("higgsfield");
    expect(resolveRequiredToolbox("invoke_toolbox", { toolbox: "local_llm" })).toBe("local_llm");
    expect(resolveRequiredToolbox("invoke_toolbox", { toolbox: "cluster_mcp" })).toBe("cluster_mcp");
    expect(resolveRequiredToolbox("request_tool_access")).toBeNull();
    expect(resolveRequiredToolbox("render_ui")).toBeNull();
  });

});
