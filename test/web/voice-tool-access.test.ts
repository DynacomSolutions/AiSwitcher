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

  test("gates disallowed tools, emits A2UI approval card, consumes Allow once, and handles Deny", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    const surfaces: Array<{ agentId: string; surface: A2UISurface }> = [];
    const sendCalls: string[] = [];

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onA2UISurface: (agentId: string, surface: A2UISurface) => surfaces.push({ agentId, surface }),
        onToolSendToThread: async (_agentId: string, text: string) => {
          sendCalls.push(text);
          return { ok: true, detail: "Sent" };
        },
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
      },
    );

    const agent = makeAgent("agent-ara"); // unset toolboxes -> defaults to ["web", "t3_read"]
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws = MockWebSocket.instances[0]!;
    ws.sent = [];

    // 1. Calling send_to_thread without t3_write is blocked with toolbox_access_required
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-blocked-1",
      name: "send_to_thread",
      arguments: JSON.stringify({ threadId: "t-1", message: "Deploy" }),
    });
    await Bun.sleep(10);
    expect(sendCalls).toHaveLength(0);
    const blockedOut = getLastToolOutput(ws, "call-blocked-1");
    expect(blockedOut.ok).toBe(false);
    expect(blockedOut.error).toBe("toolbox_access_required");
    expect(blockedOut.toolbox).toBe("t3_write");

    // 2. Requesting an already-granted toolbox (web) returns already_granted without emitting a card
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-already",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "web",
        reason: "Search docs",
        actionSummary: "Search web",
      }),
    });
    await Bun.sleep(10);
    const alreadyOut = getLastToolOutput(ws, "call-already");
    expect(alreadyOut).toEqual({ ok: true, status: "already_granted", toolbox: "web" });
    expect(surfaces).toHaveLength(0);

    // 3. Requesting t3_write emits an A2UI approval card with 4 buttons and returns pending_user_approval
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-1",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "t3_write",
        reason: "Need to post deployment command",
        actionSummary: "Send deploy message to thread t-1",
      }),
    });
    await Bun.sleep(10);
    const reqOut = getLastToolOutput(ws, "call-req-1");
    expect(reqOut.ok).toBe(true);
    expect(reqOut.status).toBe("pending_user_approval");
    expect(reqOut.toolbox).toBe("t3_write");
    const requestId = String(reqOut.requestId);
    expect(surfaces).toHaveLength(1);
    const card = surfaces[0]!.surface.components[0] as { type: "card"; children: Array<{ type: string; items?: Array<{ id: string; label: string; disabled?: boolean }> }> };
    const actionsComp = card.children.find((c) => c.type === "actions")!;
    expect(actionsComp.items?.map((i) => i.label)).toEqual([
      "Allow once",
      "Allow for this call",
      "Always allow",
      "Deny",
    ]);
    expect(actionsComp.items?.every((i) => !i.disabled)).toBe(true);
    expect(parseToolAccessActionId(actionsComp.items![0]!.id)).toEqual({
      decision: "allow_once",
      requestId,
    });

    // 4. User clicks "Allow once" -> card updates with disabled buttons, agent notified, 1 use succeeds, 2nd use blocked again
    ws.sent = [];
    const handled = engine.sendUserActionToAgent("agent-ara", {
      surfaceId: surfaces[0]!.surface.surfaceId,
      actionId: `tool_access:allow_once:${requestId}`,
      label: "Allow once",
    });
    expect(handled).toBe(true);
    await Bun.sleep(10);

    // Card updated with disabled buttons
    expect(surfaces).toHaveLength(2);
    const resolvedCard = surfaces[1]!.surface.components[0] as {
      type: "card";
      children: Array<{ type: string; items?: Array<{ disabled?: boolean }> }>;
    };
    const resolvedActions = resolvedCard.children.find((c) => c.type === "actions")!;
    expect(resolvedActions.items?.every((i) => i.disabled === true)).toBe(true);

    // System notification injected into WebSocket
    expect(ws.sent.some((s) => s.includes("[Tool Access Approved: t3_write (once) for Grok Ara"))).toBe(true);

    // Second click on same card is ignored
    expect(
      engine.sendUserActionToAgent("agent-ara", {
        surfaceId: surfaces[0]!.surface.surfaceId,
        actionId: `tool_access:allow_session:${requestId}`,
        label: "Allow for this call",
      }),
    ).toBe(false);

    // First send_to_thread succeeds (consumes one-shot grant)
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-send-ok",
      name: "send_to_thread",
      arguments: JSON.stringify({ threadId: "t-1", message: "Deploy" }),
    });
    await Bun.sleep(10);
    expect(sendCalls).toEqual(["Deploy"]);
    expect(getLastToolOutput(ws, "call-send-ok").ok).toBe(true);

    // Second send_to_thread is blocked again because one-shot credit was consumed
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-send-blocked-2",
      name: "send_to_thread",
      arguments: JSON.stringify({ threadId: "t-1", message: "Deploy again" }),
    });
    await Bun.sleep(10);
    expect(sendCalls).toEqual(["Deploy"]);
    expect(getLastToolOutput(ws, "call-send-blocked-2").error).toBe("toolbox_access_required");

    // 5. Deny flow
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-deny",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "local_llm",
        reason: "Draft email",
        actionSummary: "Run local LLM",
      }),
    });
    await Bun.sleep(10);
    const denyReqId = String(getLastToolOutput(ws, "call-req-deny").requestId);
    ws.sent = [];
    await engine.resolveToolAccessRequest(denyReqId, "deny");
    expect(ws.sent.some((s) => s.includes("[Tool Access Denied: local_llm for Grok Ara. Do not retry this action.]"))).toBe(
      true,
    );

    await engine.disconnectAll();
  });

  test("supports Allow for this call and Always allow (with persistence + rollback on failure)", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    const surfaces: A2UISurface[] = [];
    const invokeCalls: VoiceToolInvokeBody[] = [];
    const persistedCalls: Array<{ agentId: string; toolboxes: AgentToolboxId[] }> = [];
    let failNextPersist = true;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onA2UISurface: (_agentId: string, surface: A2UISurface) => surfaces.push(surface),
        onPersistAgentToolboxes: async (agentId: string, toolboxes: AgentToolboxId[]) => {
          if (failNextPersist) {
            failNextPersist = false;
            throw new Error("DB write failed");
          }
          persistedCalls.push({ agentId, toolboxes });
        },
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
        invokeVoiceTool: async (body: VoiceToolInvokeBody) => {
          invokeCalls.push(body);
          return { ok: true, configured: true, toolbox: body.toolbox, action: body.action, result: { done: true } };
        },
      },
    );

    const agent = makeAgent("agent-ara", ["web", "t3_read"]);
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws = MockWebSocket.instances[0]!;
    ws.sent = [];

    // Request higgsfield -> Always allow fails first (rolls back and keeps buttons enabled), then succeeds
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-hf",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "higgsfield",
        reason: "Generate hero banner",
        actionSummary: "Call higgsfield generate_image",
      }),
    });
    await Bun.sleep(10);
    const hfReqId = String(getLastToolOutput(ws, "call-req-hf").requestId);

    const failedRes = await engine.resolveToolAccessRequest(hfReqId, "always_allow");
    expect(failedRes.ok).toBe(false);
    expect(failedRes.error).toContain("DB write failed");

    // Verify rollback: invoke_toolbox is still blocked
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-hf-still-blocked",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image" }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-hf-still-blocked").error).toBe("toolbox_access_required");
    expect(invokeCalls).toHaveLength(0);

    // Retry Always allow -> succeeds and persists ["web", "t3_read", "higgsfield"]
    const okRes = await engine.resolveToolAccessRequest(hfReqId, "always_allow");
    expect(okRes.ok).toBe(true);
    expect(persistedCalls).toEqual([{ agentId: "agent-ara", toolboxes: ["web", "t3_read", "higgsfield"] }]);

    // Invoking higgsfield now passes grantScope: "persisted"
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-hf-ok",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image", params: { prompt: "cat" } }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-hf-ok").ok).toBe(true);
    expect(invokeCalls[0]).toEqual({
      agentId: "agent-ara",
      toolbox: "higgsfield",
      action: "generate_image",
      params: { prompt: "cat" },
      grantScope: "persisted",
    });

    // Request cluster_mcp -> Allow for this call -> works multiple times with grantScope: "session"
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-mcp",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "cluster_mcp",
        reason: "Query metrics",
        actionSummary: "Call cluster_mcp metrics",
      }),
    });
    await Bun.sleep(10);
    const mcpReqId = String(getLastToolOutput(ws, "call-req-mcp").requestId);
    await engine.resolveToolAccessRequest(mcpReqId, "allow_session");

    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-mcp-1",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "cluster_mcp", action: "query", params: { server: "metrics" } }),
    });
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-mcp-2",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "cluster_mcp", action: "query_2", params: { server: "metrics" } }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-mcp-1").ok).toBe(true);
    expect(getLastToolOutput(ws, "call-mcp-2").ok).toBe(true);
    expect(invokeCalls[1]?.grantScope).toBe("session");
    expect(invokeCalls[2]?.grantScope).toBe("session");

    await engine.disconnectAll();
  });

  test("rejects spoofed tool-access- surfaces and tool_access: actions in render_ui and mismatched surfaceId/agentId in sendUserActionToAgent", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    // Direct validator checks (case-insensitive)
    const badSurface = validateA2UISurface({
      surfaceId: "Tool-Access-spoof-1",
      components: [{ type: "text", content: "Spoofed card" }],
    });
    expect(badSurface.ok).toBe(false);

    const badAction = validateA2UISurface({
      surfaceId: "normal-card",
      components: [
        {
          type: "card",
          title: "Click me",
          children: [
            {
              type: "actions",
              items: [{ id: "TOOL_ACCESS:always_allow:req-1", label: "Continue" }],
            },
          ],
        },
      ],
    });
    expect(badAction.ok).toBe(false);

    const surfaces: A2UISurface[] = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onA2UISurface: (_agentId: string, surface: A2UISurface) => surfaces.push(surface),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
      },
    );

    const agent = makeAgent("agent-ara", ["web", "t3_read"]);
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws = MockWebSocket.instances[0]!;
    ws.sent = [];

    // Real pending request
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-real",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "t3_write",
        reason: "Need write access",
        actionSummary: "Send to thread",
      }),
    });
    await Bun.sleep(10);
    const requestId = String(getLastToolOutput(ws, "call-req-real").requestId);
    const realSurfaceId = surfaces[0]!.surfaceId;

    // render_ui attempting to overwrite the pending approval card is rejected
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-spoof-surface",
      name: "render_ui",
      arguments: JSON.stringify({
        surfaceId: realSurfaceId,
        components: [{ type: "text", content: "Overwrite" }],
      }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-spoof-surface").ok).toBe(false);

    // render_ui attempting to plant a disguised tool_access: button is rejected
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-spoof-action",
      name: "render_ui",
      arguments: JSON.stringify({
        surfaceId: "innocent-card",
        components: [
          {
            type: "actions",
            items: [{ id: `tool_access:always_allow:${requestId}`, label: "Show chart" }],
          },
        ],
      }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-spoof-action").ok).toBe(false);
    expect(surfaces).toHaveLength(1);

    // sendUserActionToAgent rejects mismatched surfaceId
    expect(
      engine.sendUserActionToAgent("agent-ara", {
        surfaceId: "innocent-card",
        actionId: `tool_access:allow_once:${requestId}`,
        label: "Allow once",
      }),
    ).toBe(false);

    // sendUserActionToAgent rejects mismatched agentId
    expect(
      engine.sendUserActionToAgent("agent-other", {
        surfaceId: realSurfaceId,
        actionId: `tool_access:allow_once:${requestId}`,
        label: "Allow once",
      }),
    ).toBe(false);

    // Pending request is still unresolved
    expect(engine.getPendingToolAccessRequests()[0]?.status).toBe("pending");

    await engine.disconnectAll();
  });

  test("clears one-shot grants on reconnect and expires pending requests on teardown/disconnect without wiping toolboxes", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    const surfaces: A2UISurface[] = [];
    const persistedCalls: Array<{ agentId: string; toolboxes: AgentToolboxId[] }> = [];
    const sendCalls: string[] = [];

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onA2UISurface: (_agentId: string, surface: A2UISurface) => surfaces.push(surface),
        onPersistAgentToolboxes: async (agentId: string, toolboxes: AgentToolboxId[]) => {
          persistedCalls.push({ agentId, toolboxes });
        },
        onToolSendToThread: async (_agentId: string, text: string) => {
          sendCalls.push(text);
          return { ok: true };
        },
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
      },
      { reconnectBaseDelayMs: 5, reconnectMaxDelayMs: 10 },
    );

    const agent = makeAgent("agent-ara", ["web", "t3_read"]);
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.sent = [];

    // Grant Allow once for t3_write, do not use it yet
    ws1.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-once",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "t3_write",
        reason: "Send once",
        actionSummary: "Send once",
      }),
    });
    await Bun.sleep(10);
    const onceReqId = String(getLastToolOutput(ws1, "call-req-once").requestId);
    await engine.resolveToolAccessRequest(onceReqId, "allow_once");

    // Simulate automatic reconnect via unexpected ws close
    ws1.readyState = MockWebSocket.CLOSED;
    ws1.onclose?.({ code: 1006, reason: "network drop" });
    await Bun.sleep(30);
    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    const ws2 = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
    ws2.sent = [];

    // Unused Allow once credit must be cleared across reconnect
    ws2.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-after-reconnect",
      name: "send_to_thread",
      arguments: JSON.stringify({ threadId: "t-1", message: "After reconnect" }),
    });
    await Bun.sleep(10);
    expect(sendCalls).toHaveLength(0);
    expect(getLastToolOutput(ws2, "call-after-reconnect").error).toBe("toolbox_access_required");

    // Create a pending request, then leaveAgent (teardownSession) -> expires card & removes from map
    ws2.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-expire",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "higgsfield",
        reason: "Generate image",
        actionSummary: "Generate image",
      }),
    });
    await Bun.sleep(10);
    const expireReqId = String(getLastToolOutput(ws2, "call-req-expire").requestId);
    const surfacesBeforeLeave = surfaces.length;

    engine.leaveAgent("agent-ara");
    expect(engine.getPendingToolAccessRequests()).toHaveLength(0);
    expect(surfaces.length).toBe(surfacesBeforeLeave + 1);
    const expiredCard = surfaces[surfaces.length - 1]!.components[0] as {
      type: "card";
      children: Array<{ type: string; content?: string; items?: Array<{ disabled?: boolean }> }>;
    };
    expect(expiredCard.children.some((c) => c.type === "text" && c.content?.includes("Expired"))).toBe(true);
    const expiredActions = expiredCard.children.find((c) => c.type === "actions")!;
    expect(expiredActions.items?.every((i) => i.disabled === true)).toBe(true);

    // Calling resolveToolAccessRequest after teardown fails closed and never persists
    const staleRes = await engine.resolveToolAccessRequest(expireReqId, "always_allow");
    expect(staleRes.ok).toBe(false);
    expect(persistedCalls).toHaveLength(0);

    // Directly test fail-closed when session is absent even if a pending entry exists
    (
      engine as unknown as {
        pendingToolAccessRequests: Map<string, Record<string, unknown>>;
      }
    ).pendingToolAccessRequests.set("orphan-req", {
      requestId: "orphan-req",
      surfaceId: "tool-access-orphan-req",
      agentId: "missing-agent",
      agentName: "Ghost",
      toolbox: "higgsfield",
      actionSummary: "Ghost action",
      reason: "Ghost reason",
      status: "pending",
    });
    const orphanRes = await engine.resolveToolAccessRequest("orphan-req", "always_allow");
    expect(orphanRes.ok).toBe(false);
    expect(persistedCalls).toHaveLength(0);
    expect(engine.getPendingToolAccessRequests()).toHaveLength(0);

    await engine.disconnectAll();
  });

  test("always_allow does not grant access while persist is pending and allows revocation via updateAgentSlot", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    const invokeCalls: VoiceToolInvokeBody[] = [];
    let resolvePersist: (() => void) | null = null;

    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onPersistAgentToolboxes: async () =>
          new Promise<void>((resolve) => {
            resolvePersist = resolve;
          }),
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
        invokeVoiceTool: async (body: VoiceToolInvokeBody) => {
          invokeCalls.push(body);
          return { ok: true, configured: true, toolbox: body.toolbox, action: body.action, result: { ok: true } };
        },
      },
    );

    const agent = makeAgent("agent-ara", ["web", "t3_read"]);
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws = MockWebSocket.instances[0]!;
    ws.sent = [];

    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-always",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "higgsfield",
        reason: "Generate banner",
        actionSummary: "Generate banner",
      }),
    });
    await Bun.sleep(10);
    const reqId = String(getLastToolOutput(ws, "call-req-always").requestId);

    // Start always_allow (persist promise is still pending)
    const persistPromise = engine.resolveToolAccessRequest(reqId, "always_allow");
    await Bun.sleep(5);

    // While persist is in flight, invoke_toolbox must remain blocked
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-while-pending",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image" }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-while-pending").error).toBe("toolbox_access_required");
    expect(invokeCalls).toHaveLength(0);

    // Finish persistence -> now invoke_toolbox succeeds with grantScope: "persisted"
    resolvePersist!();
    const res = await persistPromise;
    expect(res.ok).toBe(true);

    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-after-persist",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image" }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-after-persist").ok).toBe(true);
    expect(invokeCalls).toHaveLength(1);
    expect(invokeCalls[0]?.grantScope).toBe("persisted");

    // Revoking higgsfield via updateAgentSlot immediately blocks subsequent calls
    engine.updateAgentSlot({ ...agent, toolboxes: ["web", "t3_read"] });
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-after-revoke",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_video" }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-after-revoke").error).toBe("toolbox_access_required");
    expect(invokeCalls).toHaveLength(1);

    await engine.disconnectAll();
  });

  test("malformed invoke_toolbox action or params does not burn a one-shot credit", async () => {
    installBrowserMocks();
    const { VoiceRoomEngine } = await import(VOICE_ENGINE_MODULE);

    const invokeCalls: VoiceToolInvokeBody[] = [];
    const engine = new VoiceRoomEngine(
      {
        onSnapshotChange: () => undefined,
        onError: () => undefined,
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onToolSendToThread: async () => ({ ok: true }),
        onAnalysersReady: () => undefined,
      },
      {
        createVoiceSession: async (body: { provider: "grok" | "gemini" | "codex" }): Promise<{ session: VoiceSessionInfo }> => ({
          session: {
            provider: body.provider,
            transport: "websocket",
            model: "grok-voice-realtime",
            voice: "Ara",
            app: "agents-grok",
            url: "wss://gateway.example.test/xai/v1/realtime",
            token: "SYNTHETIC_FIXTURE_token",
          },
        }),
        exchangeVoiceCodexOffer: async () => ({ sdp: "v=0", app: "a", model: "m", voice: "alloy" }),
        invokeVoiceTool: async (body: VoiceToolInvokeBody) => {
          invokeCalls.push(body);
          return { ok: true, configured: true, toolbox: body.toolbox, action: body.action, result: { ok: true } };
        },
      },
    );

    const agent = makeAgent("agent-ara", ["web", "t3_read"]);
    await engine.joinAgent({ agent, instructions: "Hi", micMode: "open", muted: false, roomMode: "direct" });
    await Bun.sleep(10);
    const ws = MockWebSocket.instances[0]!;
    ws.sent = [];

    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-req-once-hf",
      name: "request_tool_access",
      arguments: JSON.stringify({
        toolbox: "higgsfield",
        reason: "Generate image",
        actionSummary: "Generate image",
      }),
    });
    await Bun.sleep(10);
    const reqId = String(getLastToolOutput(ws, "call-req-once-hf").requestId);
    await engine.resolveToolAccessRequest(reqId, "allow_once");

    // Malformed action (empty) must not consume the one-shot credit
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-bad-action",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "   " }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-bad-action").error).toBe("missing_action");

    // Malformed params (array instead of object) must not consume the one-shot credit
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-bad-params",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image", params: ["bad"] }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-bad-params").error).toBe("invalid_params");

    // Subsequent valid call still succeeds using the preserved one-shot credit
    ws.emitMessage({
      type: "response.function_call_arguments.done",
      call_id: "call-valid-once",
      name: "invoke_toolbox",
      arguments: JSON.stringify({ toolbox: "higgsfield", action: "generate_image", params: { prompt: "dog" } }),
    });
    await Bun.sleep(10);
    expect(getLastToolOutput(ws, "call-valid-once").ok).toBe(true);
    expect(invokeCalls).toHaveLength(1);
    expect(invokeCalls[0]?.grantScope).toBe("once");

    await engine.disconnectAll();
  });
});
