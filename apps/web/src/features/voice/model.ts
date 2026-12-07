import type {
  VoiceProviderId,
  VoiceProviderSpec,
  VoiceT3Message,
  VoiceT3ThreadSummary,
} from "../../types/api";

export const MAX_AGENT_HOPS = 2;

export const SEND_TO_THREAD_TOOL = {
  name: "send_to_thread",
  description:
    "Send an instruction, prompt, or update to the linked T3 Code thread so the coding agent acts on it immediately.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Clear instruction or message to post to the T3 Code thread.",
      },
    },
    required: ["text"],
  },
};

export function buildCodexSessionUpdate(opts: {
  instructions?: string;
  voice?: string;
  turnDetection: { type: "server_vad" } | null;
  includeTools?: boolean;
  includeTranscription?: boolean;
}): Record<string, unknown> {
  const audioInput: Record<string, unknown> = {
    turn_detection: opts.turnDetection,
  };
  if (opts.includeTranscription) {
    audioInput.transcription = { model: "gpt-4o-mini-transcribe" };
  }
  const audio: Record<string, unknown> = {
    input: audioInput,
  };
  if (opts.voice) {
    audio.output = { voice: opts.voice };
  }
  const session: Record<string, unknown> = {
    type: "realtime",
    audio,
  };
  if (opts.instructions !== undefined) {
    session.instructions = opts.instructions;
  }
  if (opts.includeTools) {
    session.tools = [{ type: "function", ...SEND_TO_THREAD_TOOL }];
  }
  return {
    type: "session.update",
    session,
  };
}

export function buildGrokSessionUpdate(opts: {
  instructions?: string;
  voice?: string;
  turnDetection: { type: "server_vad" } | null;
  includeTools?: boolean;
  includeAudioFormat?: boolean;
}): Record<string, unknown> {
  const session: Record<string, unknown> = {
    turn_detection: opts.turnDetection,
  };
  if (opts.voice) session.voice = opts.voice;
  if (opts.instructions !== undefined) session.instructions = opts.instructions;
  if (opts.includeAudioFormat) {
    session.audio = {
      input: { format: { type: "audio/pcm", rate: 24000 } },
      output: { format: { type: "audio/pcm", rate: 24000 } },
    };
  }
  if (opts.includeTools) {
    session.tools = [{ type: "function", ...SEND_TO_THREAD_TOOL }];
  }
  return {
    type: "session.update",
    session,
  };
}

export type VoiceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";
export type MicMode = "open" | "ptt";
export type RoomMode = "round-table" | "direct";

export interface AgentConnectionSnapshot {
  agentId: string;
  state: VoiceState;
  error: string | null;
}

export interface VoiceRoomSnapshot {
  agents: Record<string, AgentConnectionSnapshot>;
  speakingAgentId: string | null;
  roomMode: RoomMode;
  agentHopCount: number;
  maxAgentHops: number;
  hopsExhausted: boolean;
}

export interface AuraPalette {
  id: string;
  label: string;
  primary: string;
  secondary: string;
  glow: string;
  rgb: [number, number, number];
  secondaryRgb: [number, number, number];
}

export interface VoiceAgentSlot {
  id: string;
  name: string;
  provider: VoiceProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId: string;
}

export interface VoiceTranscriptItem {
  id: string;
  role: "user" | "assistant" | "system" | "t3";
  text: string;
  createdAt: string;
  agentId?: string;
  agentName?: string;
  provider?: VoiceProviderId;
  paletteId?: string;
  sentToT3?: boolean;
}

export const AURA_PALETTES: readonly AuraPalette[] = [
  {
    id: "ember",
    label: "Ember",
    primary: "#f97316",
    secondary: "#f43f5e",
    glow: "rgba(249, 115, 22, 0.45)",
    rgb: [249, 115, 22],
    secondaryRgb: [244, 63, 94],
  },
  {
    id: "sapphire",
    label: "Sapphire",
    primary: "#38bdf8",
    secondary: "#6366f1",
    glow: "rgba(56, 189, 248, 0.45)",
    rgb: [56, 189, 248],
    secondaryRgb: [99, 102, 241],
  },
  {
    id: "emerald",
    label: "Emerald",
    primary: "#10b981",
    secondary: "#06b6d4",
    glow: "rgba(16, 185, 129, 0.45)",
    rgb: [16, 185, 129],
    secondaryRgb: [6, 182, 212],
  },
  {
    id: "violet",
    label: "Violet",
    primary: "#a855f7",
    secondary: "#ec4899",
    glow: "rgba(168, 85, 247, 0.45)",
    rgb: [168, 85, 247],
    secondaryRgb: [236, 72, 153],
  },
  {
    id: "gold",
    label: "Gold",
    primary: "#eab308",
    secondary: "#f97316",
    glow: "rgba(234, 179, 8, 0.42)",
    rgb: [234, 179, 8],
    secondaryRgb: [249, 115, 22],
  },
  {
    id: "rose",
    label: "Rose",
    primary: "#fb7185",
    secondary: "#c084fc",
    glow: "rgba(251, 113, 133, 0.45)",
    rgb: [251, 113, 133],
    secondaryRgb: [192, 132, 252],
  },
] as const;

export const FALLBACK_PROVIDERS: readonly VoiceProviderSpec[] = [
  {
    id: "grok",
    label: "Grok Realtime",
    transport: "websocket",
    defaultModel: "grok-voice-realtime",
    models: ["grok-voice-realtime"],
    defaultVoice: "Eve",
    voices: ["Eve", "Ara", "Rex", "Sal", "Leo"],
    pathSuffix: "/xai/v1/realtime",
  },
  {
    id: "gemini",
    label: "Gemini Live",
    transport: "websocket",
    defaultModel: "models/gemini-4-hydrogen",
    models: [
      "models/gemini-4-hydrogen",
      "models/gemini-3.5-flash-lite",
      "models/gemini-omni-1.2-flash",
    ],
    defaultVoice: "Aoede",
    voices: ["Aoede", "Puck", "Charon", "Kore", "Fenrir"],
    pathSuffix: "/v1beta/live",
  },
  {
    id: "codex",
    label: "ChatGPT / Codex Realtime",
    transport: "webrtc",
    defaultModel: "gpt-realtime-1.5",
    models: ["gpt-realtime-1.5"],
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
    pathSuffix: "/realtime/calls",
    voicesPathSuffix: "/settings/voices",
  },
];

export function defaultPaletteForProvider(provider: VoiceProviderId): string {
  if (provider === "grok") return "ember";
  if (provider === "gemini") return "sapphire";
  return "emerald";
}

export function paletteById(id: string | undefined): AuraPalette {
  return AURA_PALETTES.find((p) => p.id === id) ?? AURA_PALETTES[1];
}

export function pickNextPalette(existing: readonly VoiceAgentSlot[], provider: VoiceProviderId): string {
  const used = new Set(existing.map((a) => a.paletteId));
  const preferred = defaultPaletteForProvider(provider);
  if (!used.has(preferred)) return preferred;
  const unused = AURA_PALETTES.find((p) => !used.has(p.id));
  return unused ? unused.id : AURA_PALETTES[existing.length % AURA_PALETTES.length].id;
}

export function createDefaultAgents(): VoiceAgentSlot[] {
  return [
    {
      id: "agent-grok-eve",
      name: "Grok Eve",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Eve",
      paletteId: "ember",
    },
    {
      id: "agent-gemini-hydrogen",
      name: "Gemini Live",
      provider: "gemini",
      model: "models/gemini-4-hydrogen",
      voice: "Aoede",
      paletteId: "sapphire",
    },
    {
      id: "agent-codex-realtime",
      name: "Codex Voice",
      provider: "codex",
      model: "gpt-realtime-1.5",
      voice: "alloy",
      paletteId: "emerald",
    },
  ];
}

export function providerLabel(provider: VoiceProviderId): string {
  if (provider === "grok") return "Grok Realtime";
  if (provider === "gemini") return "Gemini Live";
  return "ChatGPT / Codex Realtime";
}

export function shortModelName(model: string): string {
  return model.replace(/^models\//, "");
}

export function stateLabel(state: VoiceState): string {
  switch (state) {
    case "idle":
      return "Standby";
    case "connecting":
      return "Connecting";
    case "listening":
      return "Listening";
    case "thinking":
      return "Thinking";
    case "speaking":
      return "Speaking";
    case "error":
      return "Connection issue";
  }
}

export function roomModeLabel(mode: RoomMode): string {
  return mode === "round-table" ? "Round-table" : "Direct";
}

export function findMentionedAgent(
  transcript: string,
  joinedAgents: readonly VoiceAgentSlot[],
): VoiceAgentSlot | null {
  const lower = transcript.toLowerCase();
  for (const agent of joinedAgents) {
    const candidates = new Set<string>();
    const full = agent.name.trim().toLowerCase();
    if (full.length >= 2) candidates.add(full);
    for (const part of full.split(/\s+/)) {
      if (part.length >= 3 && part !== "voice" && part !== "live" && part !== "agent") {
        candidates.add(part);
      }
    }
    const voice = agent.voice.trim().toLowerCase();
    if (voice.length >= 3) candidates.add(voice);
    candidates.add(agent.provider.toLowerCase());

    for (const token of candidates) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`\\b${escaped}\\b`, "i").test(lower)) {
        return agent;
      }
    }
  }
  return null;
}

export function buildThreadContextPrompt(args: {
  activeAgent: VoiceAgentSlot;
  allAgents: readonly VoiceAgentSlot[];
  roomMode?: RoomMode;
  thread?: VoiceT3ThreadSummary | null;
  t3Messages: readonly VoiceT3Message[];
  voiceTranscript: readonly VoiceTranscriptItem[];
}): string {
  const lines: string[] = [
    `You are "${args.activeAgent.name}", a concise real-time voice collaborator in an AIS Console multi-agent voice room.`,
    "Keep spoken replies natural, crisp, and brief unless the user asks for deep detail.",
    "You have a tool named send_to_thread({ text }) that sends instructions or updates directly to the linked T3 Code thread. Call it whenever the user asks you to send a prompt, command, or instruction to T3 Code.",
  ];

  const peers = args.allAgents.filter((a) => a.id !== args.activeAgent.id);
  if (peers.length > 0) {
    lines.push(
      `Other voice agents live in this same room: ${peers
        .map((p) => `${p.name} (${providerLabel(p.provider)}, ${shortModelName(p.model)})`)
        .join(", ")}.`,
    );
    lines.push(
      "Messages prefixed with [AgentName]: come from other voice agents in this room. Build on their points concisely without repeating what was already said.",
    );
    if (args.roomMode === "round-table") {
      lines.push(
        "Room mode is Round-table: engage constructively with both the user and other agents in short, conversational turns.",
      );
    } else if (args.roomMode === "direct") {
      lines.push(
        "Room mode is Direct: listen to all context silently and speak only when addressed or prompted.",
      );
    }
  }

  if (args.thread) {
    lines.push(`Linked T3 Code thread: "${args.thread.title}" (id: ${args.thread.id}).`);
  }

  const recentT3 = args.t3Messages.slice(-12);
  if (recentT3.length > 0) {
    lines.push("Recent T3 Code thread messages:");
    for (const msg of recentT3) {
      const snippet = msg.text.length > 500 ? `${msg.text.slice(0, 500)}...` : msg.text;
      lines.push(`[T3 ${msg.role}${msg.author ? `:${msg.author}` : ""}] ${snippet}`);
    }
  }

  const recentVoice = args.voiceTranscript.filter((m) => m.role !== "system").slice(-16);
  if (recentVoice.length > 0) {
    lines.push("Recent shared voice chat history:");
    for (const item of recentVoice) {
      const speaker =
        item.role === "user"
          ? "User"
          : item.role === "t3"
            ? "T3 Update"
            : item.agentName ?? "Voice Agent";
      const snippet = item.text.length > 400 ? `${item.text.slice(0, 400)}...` : item.text;
      lines.push(`[${speaker}] ${snippet}`);
    }
  }

  return lines.join("\n");
}

export function formatT3DeltaUpdate(newMessages: readonly VoiceT3Message[]): string {
  if (newMessages.length === 0) return "";
  const lines = ["Live update from the linked T3 Code thread. Briefly speak the key progress to the user:"];
  for (const msg of newMessages.slice(-4)) {
    const snippet = msg.text.length > 360 ? `${msg.text.slice(0, 360)}...` : msg.text;
    lines.push(`[${msg.role}] ${snippet}`);
  }
  return lines.join("\n");
}
