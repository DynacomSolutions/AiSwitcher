import { afterEach, describe, expect, test } from "bun:test";
import {
  A2UI_MAX_PAYLOAD_BYTES,
  formatA2UIUserActionMessage,
  splitTextWithLinks,
  validateA2UISurface,
  type A2UISurface,
} from "../../apps/web/src/features/voice/a2ui";
import {
  INTERJECTION_AGENT_COOLDOWN_MS,
  INTERJECTION_MIN_SPEAKER_WINDOW_MS,
  INTERJECTION_ROOM_COOLDOWN_MS,
  INTERJECTION_USER_RAMBLE_MIN_MS,
  InterjectionGate,
} from "../../apps/web/src/features/voice/interjection-gate";
import {
  buildCodexSessionUpdate,
  buildGrokSessionUpdate,
  ROUND_TABLE_COOLDOWN_MS,
  type CanonicalRoomTurn,
  type VoiceAgentSlot,
  type VoiceRoomSnapshot,
} from "../../apps/web/src/features/voice/model.ts";
import type {
  VoiceProviderId,
  VoiceRoomAppendTurnBody,
  VoiceRoomAppendTurnResponse,
  VoiceRoomCheckpointDto,
  VoiceSessionInfo,
} from "../../apps/web/src/types/api.ts";

interface VoiceRoomEngineLike {
  setRoomMode(mode: "round-table" | "direct"): void;
  joinAgent(opts: {
    agent: VoiceAgentSlot;
    instructions: string;
    micMode: "open" | "ptt";
    muted: boolean;
    roomMode: "round-table" | "direct";
  }): Promise<void>;
  disconnectAll(): void;
  getSnapshot(): VoiceRoomSnapshot;
  getCanonicalTranscript(): readonly CanonicalRoomTurn[];
  hydrateFromCheckpoint(checkpoint: VoiceRoomCheckpointDto): void;
  sendUserActionToAgent(
    agentId: string | undefined,
    action: { surfaceId: string; actionId: string; label: string },
  ): boolean;
  sendUserTextMessage(text: string, preferredAgentId?: string): boolean;
  triggerAgent(agentId: string, prompt?: string): void;
}

const VOICE_ENGINE_MODULE_PATH = ["..", "..", "apps", "web", "src", "features", "voice", "voice-engine.ts"].join("/");
async function createEngine(
  callbacks: Record<string, unknown>,
  apiClient: Record<string, unknown>,
  options: Record<string, unknown>,
): Promise<VoiceRoomEngineLike> {
  const mod = (await import(VOICE_ENGINE_MODULE_PATH)) as {
    VoiceRoomEngine: new (
      callbacks: Record<string, unknown>,
      apiClient: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => VoiceRoomEngineLike;
  };
  return new mod.VoiceRoomEngine(callbacks, apiClient, options);
}

// Minimal deterministic WebSocket & browser shims for engine tests.
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const origWindow = (globalThis as Record<string, unknown>).window;
const origWebSocket = (globalThis as Record<string, unknown>).WebSocket;
const origNavigator = (globalThis as Record<string, unknown>).navigator;
const origAudioContext = (globalThis as Record<string, unknown>).AudioContext;

function installBrowserShims() {
  FakeWebSocket.instances = [];
  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  class FakeAudioContext {
    sampleRate = 24000;
    currentTime = 0;
    state = "running";
    destination = {};
    createAnalyser() {
      return {
        fftSize: 256,
        frequencyBinCount: 128,
        connect: () => {},
        disconnect: () => {},
        getFloatTimeDomainData: () => {},
      };
    }
    createGain() {
      return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
    }
    createMediaStreamSource() {
      return { connect: () => {}, disconnect: () => {} };
    }
    createScriptProcessor() {
      return { connect: () => {}, disconnect: () => {}, onaudioprocess: null };
    }
    resume = async () => {};
    close = async () => {};
  }
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).window = {
    AudioContext: FakeAudioContext,
    location: { protocol: "https:", hostname: "localhost", origin: "https://localhost:47120" },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
  };
  (globalThis as Record<string, unknown>).navigator = {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [{ enabled: true, stop: () => {}, clone: () => ({ enabled: true, stop: () => {} }) }],
        getAudioTracks: () => [{ enabled: true, stop: () => {}, clone: () => ({ enabled: true, stop: () => {} }) }],
      }),
    },
  };
}

function restoreBrowserShims() {
  (globalThis as Record<string, unknown>).window = origWindow;
  (globalThis as Record<string, unknown>).WebSocket = origWebSocket;
  (globalThis as Record<string, unknown>).navigator = origNavigator;
  (globalThis as Record<string, unknown>).AudioContext = origAudioContext;
}

afterEach(() => {
  restoreBrowserShims();
});

describe("InterjectionGate (Tier 1 hard deterministic gates)", () => {
  test("enforces 6s speaker warmup, 45s room cooldown, 90s per-agent cooldown, and max 1 per turn", () => {
    const gate = new InterjectionGate();
    const baseTime = 1_000_000;

    // 1. Denied before 6 s active-speaker warmup.
    const tooEarly = gate.evaluate(
      {
        agentId: "agent-b",
        agentName: "Beta",
        reason: "Wrong port number",
        urgency: "error_correction",
      },
      {
        nowMs: baseTime + INTERJECTION_MIN_SPEAKER_WINDOW_MS - 1_000,
        activeTurnId: "turn-1",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: baseTime,
        continuousUserSpeechMs: 0,
      },
    );
    expect(tooEarly.action).toBe("deny");
    if (tooEarly.action === "deny") expect(tooEarly.code).toBe("speaker_warmup");

    // 2. Approved once >= 6 s elapsed.
    const approvedAt = baseTime + INTERJECTION_MIN_SPEAKER_WINDOW_MS;
    const ok1 = gate.evaluate(
      {
        agentId: "agent-b",
        agentName: "Beta",
        reason: "Wrong port number",
        urgency: "error_correction",
      },
      {
        nowMs: approvedAt,
        activeTurnId: "turn-1",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: baseTime,
        continuousUserSpeechMs: 0,
      },
    );
    expect(ok1.action).toBe("allow_interrupt");

    // 3. Second agent within 45 s room cooldown is denied.
    const roomBlocked = gate.evaluate(
      {
        agentId: "agent-c",
        agentName: "Gamma",
        reason: "Another error",
        urgency: "error_correction",
      },
      {
        nowMs: approvedAt + INTERJECTION_ROOM_COOLDOWN_MS - 1_000,
        activeTurnId: "turn-2",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: approvedAt,
        continuousUserSpeechMs: 0,
      },
    );
    expect(roomBlocked.action).toBe("deny");
    if (roomBlocked.action === "deny") expect(roomBlocked.code).toBe("room_cooldown");

    // 4. Same agent after 45 s room cooldown but within 90 s per-agent cooldown is denied.
    const agentBlocked = gate.evaluate(
      {
        agentId: "agent-b",
        agentName: "Beta",
        reason: "Second correction too soon",
        urgency: "error_correction",
      },
      {
        nowMs: approvedAt + INTERJECTION_ROOM_COOLDOWN_MS + 1_000,
        activeTurnId: "turn-2",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: approvedAt,
        continuousUserSpeechMs: 0,
      },
    );
    expect(agentBlocked.action).toBe("deny");
    if (agentBlocked.action === "deny") expect(agentBlocked.code).toBe("agent_cooldown");

    // 5. Same turn ID is denied even after cooldowns expire (max 1 winning interjection per turn).
    const sameTurnBlocked = gate.evaluate(
      {
        agentId: "agent-c",
        agentName: "Gamma",
        reason: "Duplicate on turn-1",
        urgency: "error_correction",
      },
      {
        nowMs: approvedAt + INTERJECTION_AGENT_COOLDOWN_MS + 1_000,
        activeTurnId: "turn-1",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: approvedAt,
        continuousUserSpeechMs: 0,
      },
    );
    expect(sameTurnBlocked.action).toBe("deny");
    if (sameTurnBlocked.action === "deny") expect(sameTurnBlocked.code).toBe("turn_limit");

    // 6. Different agent after 45 s on a new turn succeeds.
    const ok2 = gate.evaluate(
      {
        agentId: "agent-c",
        agentName: "Gamma",
        reason: "Critical safety issue",
        urgency: "error_correction",
      },
      {
        nowMs: approvedAt + INTERJECTION_ROOM_COOLDOWN_MS + 1_000,
        activeTurnId: "turn-2",
        activeSpeakerId: "agent-a",
        activeSpeakerType: "agent",
        activeSpeakerStartedAtMs: approvedAt,
        continuousUserSpeechMs: 0,
      },
    );
    expect(ok2.action).toBe("allow_interrupt");
  });

  test("never cuts off the user mid-sentence and enforces 4.5-min ramble hand-raise + decline memory", () => {
    const gate = new InterjectionGate();
    const now = 2_000_000;

    // error_correction while user holds floor is always denied.
    const userCutAttempt = gate.evaluate(
      {
        agentId: "agent-a",
        reason: "Correcting user mid-sentence",
        urgency: "error_correction",
      },
      {
        nowMs: now,
        activeTurnId: "user-1",
        activeSpeakerId: "user",
        activeSpeakerType: "user",
        activeSpeakerStartedAtMs: now - 30_000,
        continuousUserSpeechMs: 30_000,
      },
    );
    expect(userCutAttempt.action).toBe("deny");
    if (userCutAttempt.action === "deny") expect(userCutAttempt.code).toBe("user_floor_protected");

    // redirect_suggestion before 4.5 min without repeated drift is denied.
    const earlyRedirect = gate.evaluate(
      {
        agentId: "agent-a",
        reason: "Off-topic hardware story",
        urgency: "redirect_suggestion",
      },
      {
        nowMs: now,
        activeTurnId: "user-1",
        activeSpeakerId: "user",
        activeSpeakerType: "user",
        activeSpeakerStartedAtMs: now - 120_000,
        continuousUserSpeechMs: 120_000,
      },
    );
    expect(earlyRedirect.action).toBe("deny");
    if (earlyRedirect.action === "deny") expect(earlyRedirect.code).toBe("user_ramble_threshold");

    // At >= 4.5 min, raises a subtle UI hand instead of interrupting.
    const raised = gate.evaluate(
      {
        agentId: "agent-a",
        agentName: "Alpha",
        reason: "Off-topic hardware story",
        urgency: "redirect_suggestion",
      },
      {
        nowMs: now,
        activeTurnId: "user-2",
        activeSpeakerId: "user",
        activeSpeakerType: "user",
        activeSpeakerStartedAtMs: now - INTERJECTION_USER_RAMBLE_MIN_MS,
        continuousUserSpeechMs: INTERJECTION_USER_RAMBLE_MIN_MS,
      },
    );
    expect(raised.action).toBe("raise_hand");
    expect(gate.getRaisedHand()?.agentId).toBe("agent-a");

    // User declines -> stays quiet for that topic even after cooldowns expire.
    gate.dismissHandRaise(true);
    expect(gate.getRaisedHand()).toBeNull();

    const retryDeclined = gate.evaluate(
      {
        agentId: "agent-b",
        reason: "Off-topic hardware story",
        urgency: "redirect_suggestion",
      },
      {
        nowMs: now + INTERJECTION_AGENT_COOLDOWN_MS + 10_000,
        activeTurnId: "user-3",
        activeSpeakerId: "user",
        activeSpeakerType: "user",
        activeSpeakerStartedAtMs: now,
        continuousUserSpeechMs: INTERJECTION_USER_RAMBLE_MIN_MS + 60_000,
      },
    );
    expect(retryDeclined.action).toBe("deny");
    if (retryDeclined.action === "deny") expect(retryDeclined.code).toBe("topic_declined");
  });
});

describe("A2UI validator and tool declarations", () => {
  test("accepts valid declarative surfaces across all 7 supported component types", () => {
    const payload = {
      surfaceId: "arch-compare",
      title: "Architecture Summary",
      components: [
        {
          type: "card",
          title: "Hybrid Broker",
          subtitle: "Direct media + Postgres ledger",
          children: [
            { type: "text", content: "Keeps first-audio latency low.", tone: "accent" },
            {
              type: "metrics",
              items: [
                { label: "First audio", value: "350 ms", delta: "-40 ms" },
                { label: "Durability", value: "ACID" },
              ],
            },
            {
              type: "table",
              columns: ["Option", "Latency"],
              rows: [
                ["Hybrid", "350 ms"],
                ["SFU", "450 ms"],
              ],
            },
            {
              type: "checklist",
              items: [
                { id: "c1", label: "Postgres room store", checked: true },
                { id: "c2", label: "A2UI cards", checked: false },
              ],
            },
            { type: "code", language: "ts", code: "const seq = room.seq + 1;" },
            {
              type: "actions",
              items: [
                { id: "pick-hybrid", label: "Adopt Hybrid", variant: "primary" },
                { id: "dismiss", label: "Cancel", variant: "ghost" },
              ],
            },
          ],
        },
      ],
    };

    const res = validateA2UISurface(payload);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.surface.surfaceId).toBe("arch-compare");
      expect(res.surface.components).toHaveLength(1);
      expect(res.surface.components[0].type).toBe("card");
    }
  });

  test("rejects raw HTML, scripts, event handlers, unknown types, and oversized payloads", () => {
    const withScript = validateA2UISurface({
      surfaceId: "bad-1",
      components: [{ type: "text", content: "<script>alert(1)</script>" }],
    });
    expect(withScript.ok).toBe(false);

    const withImgHandler = validateA2UISurface({
      surfaceId: "bad-2",
      components: [{ type: "text", content: '<img src="x" onerror="alert(1)">' }],
    });
    expect(withImgHandler.ok).toBe(false);

    const withJsUri = validateA2UISurface({
      surfaceId: "bad-3",
      components: [{ type: "text", content: "Click javascript:void(0)" }],
    });
    expect(withJsUri.ok).toBe(false);

    const unknownType = validateA2UISurface({
      surfaceId: "bad-4",
      components: [{ type: "html", content: "<div>hi</div>" }],
    });
    expect(unknownType.ok).toBe(false);

    const oversized = validateA2UISurface({
      surfaceId: "bad-5",
      components: [{ type: "text", content: "a".repeat(A2UI_MAX_PAYLOAD_BYTES + 100) }],
    });
    expect(oversized.ok).toBe(false);
  });

  test("validates A2UI links and images components strictly and rejects unsafe URLs", () => {
    const valid = validateA2UISurface({
      surfaceId: "web-results-1",
      title: "Search Results",
      components: [
        {
          type: "links",
          items: [
            {
              label: "Example Docs",
              url: "https://example.com/docs?q=voice",
              description: "Reference documentation",
            },
            {
              label: "HTTP Archive",
              url: "http://example.org/archive",
            },
          ],
        },
        {
          type: "images",
          items: [
            {
              url: "https://images.example.com/photo-1.jpg",
              alt: "Sunset over mountains",
              caption: "Alpine ridge",
              sourceUrl: "https://example.com/gallery/1",
            },
          ],
        },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.surface.components).toHaveLength(2);
      expect(valid.surface.components[0]?.type).toBe("links");
      expect(valid.surface.components[1]?.type).toBe("images");
    }

    const rfc1918 = [10, 0, 0, 5].join(".");
    const badLinkUrls = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://localhost/admin",
      `https://${rfc1918}/internal`,
      "https://user:pass@example.com/secret",
      "not-a-url",
    ];
    for (const badUrl of badLinkUrls) {
      const res = validateA2UISurface({
        surfaceId: "bad-link",
        components: [{ type: "links", items: [{ label: "Bad", url: badUrl }] }],
      });
      expect(res.ok).toBe(false);
    }

    const badImageUrls = [
      "http://images.example.com/insecure.jpg",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      `https://${rfc1918}/img.png`,
      "https://service.cluster.local/img.png",
      "not-a-url",
    ];
    for (const badUrl of badImageUrls) {
      const res = validateA2UISurface({
        surfaceId: "bad-img",
        components: [{ type: "images", items: [{ url: badUrl, alt: "Bad" }] }],
      });
      expect(res.ok).toBe(false);
    }
  });

  test("splitTextWithLinks auto-linkifies public https URLs cleanly and ignores unsafe or non-https links", () => {
    const segments = splitTextWithLinks(
      "Check https://example.com/docs?q=test (and https://example.org/guide). Ignore javascript:alert(1) and https://localhost/secret.",
    );
    const links = segments.filter((s) => s.type === "link");
    expect(links).toEqual([
      { type: "link", value: "https://example.com/docs?q=test", href: "https://example.com/docs?q=test" },
      { type: "link", value: "https://example.org/guide", href: "https://example.org/guide" },
    ]);
    const reconstructed = segments.map((s) => s.value).join("");
    expect(reconstructed).toBe(
      "Check https://example.com/docs?q=test (and https://example.org/guide). Ignore javascript:alert(1) and https://localhost/secret.",
    );
  });

  test("registers request_interjection and render_ui in Codex and Grok session updates", () => {
    const codexUpdate = buildCodexSessionUpdate({ turnDetection: null, includeTools: true }) as {
      session: { tools: Array<{ name: string }> };
    };
    const codexNames = codexUpdate.session.tools.map((t) => t.name);
    expect(codexNames).toContain("request_interjection");
    expect(codexNames).toContain("render_ui");

    const grokUpdate = buildGrokSessionUpdate({ turnDetection: null, includeTools: true }) as {
      session: { tools: Array<{ name: string }> };
    };
    const grokNames = grokUpdate.session.tools.map((t) => t.name);
    expect(grokNames).toContain("request_interjection");
    expect(grokNames).toContain("render_ui");
  });

  test("formats AG-UI user action events deterministically", () => {
    const msg = formatA2UIUserActionMessage({
      type: "a2ui.user_action",
      surfaceId: "arch-compare",
      actionId: "pick-hybrid",
      label: "Adopt Hybrid",
      timestamp: "2026-12-09T00:00:00.000Z",
    });
    expect(msg).toContain("arch-compare");
    expect(msg).toContain("pick-hybrid");
    expect(msg).toContain("Adopt Hybrid");
  });
});

describe("VoiceRoomEngine PR B integration", () => {
  const grokA: VoiceAgentSlot = {
    id: "agent-grok-a",
    name: "Eve",
    provider: "grok",
    model: "grok-voice-realtime",
    voice: "Eve",
    paletteId: "ember",
  };
  const grokB: VoiceAgentSlot = {
    id: "agent-grok-b",
    name: "Rex",
    provider: "grok",
    model: "grok-voice-realtime",
    voice: "Rex",
    paletteId: "amber",
  };

  async function makeHarness(nowRef = { value: 5_000_000 }) {
    installBrowserShims();
    const surfaces: Array<{ agentId: string; surface: A2UISurface }> = [];
    const appendedTurns: Array<{ roomId: string; body: Record<string, unknown> }> = [];
    const callbacks = {
      onSnapshotChange: () => {},
      onError: () => {},
      onUserTranscript: () => {},
      onAssistantTranscript: () => {},
      onA2UISurface: (agentId: string, surface: A2UISurface) => surfaces.push({ agentId, surface }),
      onToolSendToThread: async () => ({ ok: true }),
      onAnalysersReady: () => {},
    };
    const apiClient = {
      createVoiceSession: async (body: {
        provider: VoiceProviderId;
        model?: string;
        voice?: string;
      }): Promise<{ session: VoiceSessionInfo }> => ({
        session: {
          provider: body.provider,
          transport: "websocket",
          model: body.model ?? "grok-voice-realtime",
          voice: body.voice ?? "Eve",
          app: "grok-app",
          url: "wss://localhost:47120/grok-app/xai/v1/realtime",
          token: "SYNTHETIC_FIXTURE_voice_token",
        },
      }),
      exchangeVoiceCodexOffer: async () => ({
        sdp: "v=0",
        app: "codex-app",
        model: "gpt-realtime-1.5",
        voice: "alloy",
      }),
      appendVoiceRoomTurn: async (
        roomId: string,
        body: VoiceRoomAppendTurnBody,
      ): Promise<VoiceRoomAppendTurnResponse> => {
        appendedTurns.push({ roomId, body: body as unknown as Record<string, unknown> });
        const seq = appendedTurns.length;
        return {
          seq,
          turn: {
            roomId,
            turnSeq: seq,
            turnId: body.turnId ?? `turn-${seq}`,
            speakerType: body.speakerType ?? "agent",
            speakerId: body.speakerId,
            speakerName: body.speakerName,
            text: body.text,
            interrupted: Boolean(body.interrupted),
            createdAt: new Date(nowRef.value).toISOString(),
          },
          room: {
            roomId,
            seq,
            floorHolderId: body.floorHolderId ?? null,
            roster: body.roster ?? [],
            summary: body.summary ?? "",
            turns: [],
            updatedAt: new Date(nowRef.value).toISOString(),
          },
        };
      },
    };
    const engine = await createEngine(callbacks, apiClient, {
      userTurnDispatchDelayMs: 10,
      now: () => nowRef.value,
    });
    return { engine, surfaces, appendedTurns, nowRef };
  }

  test("completes all queued peers on group cue ('All of you weigh in') in direct mode", async () => {
    const { engine } = await makeHarness();
    engine.setRoomMode("direct");

    await engine.joinAgent({
      agent: grokA,
      instructions: "You are Eve.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });
    await engine.joinAgent({
      agent: grokB,
      instructions: "You are Rex.",
      micMode: "open",
      muted: false,
      roomMode: "direct",
    });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.open();
    wsB.open();

    // User triggers group cue in direct mode.
    wsA.receive({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "All of you weigh in on Postgres.",
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(wsA.sent.some((raw) => JSON.parse(raw).type === "response.create")).toBe(true);

    // Agent A finishes speaking -> Agent B should be scheduled even though roomMode is "direct".
    wsA.receive({
      type: "response.output_audio_transcript.done",
      transcript: "Eve here: Postgres is solid.",
    });
    wsA.receive({ type: "response.done" });

    await new Promise((r) => setTimeout(r, ROUND_TABLE_COOLDOWN_MS + 50));
    expect(wsB.sent.some((raw) => JSON.parse(raw).type === "response.create")).toBe(true);

    engine.disconnectAll();
  });

  test("handles render_ui tool + sendUserActionToAgent and request_interjection with PACE heard-prefix", async () => {
    const { engine, surfaces, appendedTurns, nowRef } = await makeHarness();
    await engine.joinAgent({
      agent: grokA,
      instructions: "You are Eve.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
    await engine.joinAgent({
      agent: grokB,
      instructions: "You are Rex.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.open();
    wsB.open();

    // 1. Agent A invokes render_ui with a valid A2UI card.
    wsA.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-ui-1",
      name: "render_ui",
      arguments: JSON.stringify({
        surfaceId: "deploy-plan",
        title: "Deploy Plan",
        components: [
          {
            type: "actions",
            items: [{ id: "approve", label: "Approve", variant: "primary" }],
          },
        ],
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0].surface.surfaceId).toBe("deploy-plan");
    expect(appendedTurns.some((t) => t.body.uiSurface !== undefined)).toBe(true);

    // 2. Clicking the action button sends structured AG-UI user-action event back into Agent A.
    const sent = engine.sendUserActionToAgent(grokA.id, {
      surfaceId: "deploy-plan",
      actionId: "approve",
      label: "Approve",
    });
    expect(sent).toBe(true);
    expect(
      wsA.sent.some((raw) => raw.includes("AG-UI User Action") && raw.includes("approve")),
    ).toBe(true);

    // 3. Agent A starts speaking; after 7 s, Agent B calls request_interjection(error_correction).
    wsA.receive({
      type: "response.output_audio_transcript.delta",
      delta: "Run git reset hard in the bare mirror directory now.",
    });
    nowRef.value += 7_000;

    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-int-1",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Never run writing git commands in the bare mirror.",
        targetSpeaker: "Eve",
        urgency: "error_correction",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const canonical = engine.getCanonicalTranscript();
    const interruptedTurn = canonical.find(
      (t) => t.speakerId === grokA.id && t.status === "interrupted",
    );
    expect(interruptedTurn).toBeDefined();
    expect(interruptedTurn?.interruptedBy).toBe("Rex");
    expect(engine.getSnapshot().speakingAgentId).toBe(grokB.id);

    engine.disconnectAll();
  });

  test("hydrates room checkpoint cleanly on load/reconnect without duplicating turns", async () => {
    const { engine } = await makeHarness();
    engine.hydrateFromCheckpoint({
      roomId: "default",
      seq: 2,
      floorHolderId: null,
      roster: [],
      summary: "Previous summary",
      turns: [
        {
          roomId: "default",
          turnSeq: 1,
          turnId: "turn-1",
          speakerType: "user",
          speakerId: "user",
          speakerName: "Speaker 1",
          text: "First question",
          interrupted: false,
          createdAt: "2026-12-09T00:00:00.000Z",
        },
        {
          roomId: "default",
          turnSeq: 2,
          turnId: "turn-2",
          speakerType: "agent",
          speakerId: "agent-grok-a",
          speakerName: "Eve",
          text: "First answer",
          interrupted: false,
          createdAt: "2026-12-09T00:00:05.000Z",
        },
      ],
      updatedAt: "2026-12-09T00:00:05.000Z",
    });

    // Re-hydrating the same checkpoint should not duplicate turns.
    engine.hydrateFromCheckpoint({
      roomId: "default",
      seq: 2,
      floorHolderId: null,
      roster: [],
      summary: "Previous summary",
      turns: [
        {
          roomId: "default",
          turnSeq: 2,
          turnId: "turn-2",
          speakerType: "agent",
          speakerId: "agent-grok-a",
          speakerName: "Eve",
          text: "First answer",
          interrupted: false,
          createdAt: "2026-12-09T00:00:05.000Z",
        },
      ],
      updatedAt: "2026-12-09T00:00:05.000Z",
    });

    expect(engine.getCanonicalTranscript().map((t) => t.seq)).toEqual([1, 2]);
  });

  test("denied and raise_hand interjections during user speech do not emit response.create or steal floor", async () => {
    const { engine, nowRef } = await makeHarness();
    await engine.joinAgent({
      agent: grokA,
      instructions: "You are Eve.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
    await engine.joinAgent({
      agent: grokB,
      instructions: "You are Rex.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.open();
    wsB.open();

    // User starts speaking (fresh speech_started).
    wsA.receive({ type: "input_audio_buffer.speech_started" });
    wsB.sent.length = 0;

    // 1. Denied interjection (error_correction while user speaks) must send function_call_output ONLY, no response.create.
    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-deny-1",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Wait a second",
        urgency: "error_correction",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const denyPayloads = wsB.sent.map((raw) => JSON.parse(raw) as { type: string; item?: { output?: string } });
    expect(denyPayloads.some((p) => p.type === "conversation.item.create")).toBe(true);
    expect(denyPayloads.some((p) => p.type === "response.create")).toBe(false);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // 2. Stray response.created while user is speaking must NOT steal the floor.
    wsB.receive({ type: "response.created" });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // 3. Advance >= 4.5 min -> redirect_suggestion returns raise_hand (granted: false), still NO response.create.
    wsB.sent.length = 0;
    nowRef.value += INTERJECTION_USER_RAMBLE_MIN_MS;
    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-hand-1",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Side topic drift",
        urgency: "redirect_suggestion",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const handPayloads = wsB.sent.map((raw) => JSON.parse(raw) as { type: string; item?: { output?: string } });
    expect(handPayloads.some((p) => p.type === "conversation.item.create")).toBe(true);
    expect(handPayloads.some((p) => p.type === "response.create")).toBe(false);
    expect(engine.getSnapshot().raisedHand?.agentId).toBe(grokB.id);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // 4. User stops speaking -> ramble timer clears; after cooldown, a fresh speech burst denies early redirect.
    wsA.receive({ type: "input_audio_buffer.speech_stopped" });
    nowRef.value += INTERJECTION_AGENT_COOLDOWN_MS + 1_000;
    wsA.receive({ type: "input_audio_buffer.speech_started" });
    nowRef.value += 60_000;
    wsB.sent.length = 0;
    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-early-redirect",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Another side topic",
        urgency: "redirect_suggestion",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));

    const earlyOut = wsB.sent
      .map((raw) => JSON.parse(raw) as { type: string; item?: { output?: string } })
      .find((p) => p.type === "conversation.item.create");
    expect(earlyOut?.item?.output).toContain("user_ramble_threshold");
    expect(wsB.sent.some((raw) => JSON.parse(raw).type === "response.create")).toBe(false);

    engine.disconnectAll();
  });

  test("cleans up floor lock on interjection send error, non-open A2UI target, and empty turns", async () => {
    const { engine, nowRef } = await makeHarness();
    await engine.joinAgent({
      agent: grokA,
      instructions: "You are Eve.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
    await engine.joinAgent({
      agent: grokB,
      instructions: "You are Rex.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    const [wsA, wsB] = FakeWebSocket.instances;
    wsA.open();
    wsB.open();

    // Normal turn via sendUserTextMessage starts 6s warmup timer for Eve.
    expect(engine.sendUserTextMessage("Eve, explain the layout.")).toBe(true);
    expect(engine.getSnapshot().speakingAgentId).toBe(grokA.id);

    // Within 6s warmup, Rex interjection is denied with speaker_warmup.
    nowRef.value += 2_000;
    wsB.sent.length = 0;
    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-warmup",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Wrong detail",
        urgency: "error_correction",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const warmupOut = wsB.sent
      .map((raw) => JSON.parse(raw) as { type: string; item?: { output?: string } })
      .find((p) => p.type === "conversation.item.create");
    expect(warmupOut?.item?.output).toContain("speaker_warmup");
    expect(engine.getSnapshot().speakingAgentId).toBe(grokA.id);

    // After 6s warmup, Rex interjection is approved, but wsB.send throws -> floor must roll back cleanly.
    nowRef.value += INTERJECTION_MIN_SPEAKER_WINDOW_MS;
    const origSend = wsB.send.bind(wsB);
    wsB.send = () => {
      throw new Error("socket write failed");
    };
    wsB.receive({
      type: "response.function_call_arguments.done",
      call_id: "call-boom",
      name: "request_interjection",
      arguments: JSON.stringify({
        reason: "Critical correction",
        urgency: "error_correction",
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.getSnapshot().speakingAgentId).toBeNull();
    wsB.send = origSend;

    // Empty/cancelled turn while holding floor must release speakingAgentId.
    engine.triggerAgent(grokA.id);
    expect(engine.getSnapshot().speakingAgentId).toBe(grokA.id);
    wsA.receive({ type: "response.done" });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    // Non-open target rejects sendUserActionToAgent without locking floor.
    wsB.readyState = FakeWebSocket.CONNECTING;
    const rejected = engine.sendUserActionToAgent(grokB.id, {
      surfaceId: "card-1",
      actionId: "ok",
      label: "OK",
    });
    expect(rejected).toBe(false);
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    engine.disconnectAll();
  });

  test("suppresses Gemini follow-up audio when request_interjection is denied", async () => {
    const geminiB: VoiceAgentSlot = {
      id: "agent-gemini-b",
      name: "Zephyr",
      provider: "gemini",
      model: "models/antigravity-voice",
      voice: "Zephyr",
      paletteId: "cobalt",
    };
    const { engine } = await makeHarness();
    await engine.joinAgent({
      agent: grokA,
      instructions: "You are Eve.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });
    await engine.joinAgent({
      agent: geminiB,
      instructions: "You are Zephyr.",
      micMode: "open",
      muted: false,
      roomMode: "round-table",
    });

    const [wsA, wsGemini] = FakeWebSocket.instances;
    wsA.open();
    wsGemini.open();
    wsGemini.receive({ setupComplete: {} });

    // User is speaking.
    wsA.receive({ type: "input_audio_buffer.speech_started" });

    // Gemini calls request_interjection -> denied -> follow-up modelTurn must be suppressed.
    wsGemini.receive({
      toolCall: {
        functionCalls: [
          {
            id: "gem-int-1",
            name: "request_interjection",
            args: { reason: "Interrupt user", urgency: "error_correction" },
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    wsGemini.receive({
      serverContent: {
        modelTurn: {
          parts: [{ text: "Sorry to interrupt!" }],
        },
      },
    });
    expect(engine.getSnapshot().speakingAgentId).toBeNull();

    engine.disconnectAll();
  });
});
