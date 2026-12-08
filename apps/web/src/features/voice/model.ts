import type {
  VoiceProviderId,
  VoiceProviderSpec,
  VoiceT3Message,
  VoiceT3ThreadSummary,
} from "../../types/api";

export const MAX_AGENT_HOPS = 2;
export const ROUND_TABLE_COOLDOWN_MS = 700;
export const THINKING_WATCHDOG_MS = 20_000;
export const GEMINI_CHAT_FALLBACK_MODEL = "gemini-2.5-flash";
export const GEMINI_INPUT_DEBOUNCE_MS = 700;
export const GEMINI_PTT_FLUSH_WAIT_MS = 600;
export const GEMINI_HISTORY_MAX_TURNS = 40;

export interface GeminiContentTurn {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
}

export interface ServerVadConfig {
  type: "server_vad";
  silence_duration_ms?: number;
  interrupt_response?: boolean;
}

export const CALM_SERVER_VAD: ServerVadConfig = {
  type: "server_vad",
  silence_duration_ms: 950,
  interrupt_response: true,
};

export interface VoiceToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required?: string[];
  };
}

export const LIST_PROJECTS_TOOL: VoiceToolDefinition = {
  name: "list_projects",
  description: "List available T3 Code projects. Read-only.",
  parameters: {
    type: "object",
    properties: {
      environmentId: {
        type: "string",
        description: "Optional T3 environment ID to filter projects.",
      },
    },
  },
};

export const LIST_THREADS_TOOL: VoiceToolDefinition = {
  name: "list_threads",
  description: "List T3 Code threads, optionally filtered by projectId or environmentId. Read-only.",
  parameters: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "Optional T3 project ID to filter threads.",
      },
      environmentId: {
        type: "string",
        description: "Optional T3 environment ID to filter threads.",
      },
    },
  },
};

export const READ_THREAD_TOOL: VoiceToolDefinition = {
  name: "read_thread",
  description: "Read a T3 Code thread and its recent messages. Read-only.",
  parameters: {
    type: "object",
    properties: {
      threadId: {
        type: "string",
        description: "ID of the T3 Code thread to read.",
      },
      environmentId: {
        type: "string",
        description: "Optional T3 environment ID.",
      },
    },
    required: ["threadId"],
  },
};

export const CREATE_THREAD_TOOL: VoiceToolDefinition = {
  name: "create_thread",
  description:
    "Create a new T3 Code thread in a project. NEVER call this unless the user explicitly asks you to create a thread.",
  parameters: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description: "ID of the T3 project to create the thread in.",
      },
      title: {
        type: "string",
        description: "Short title for the new T3 thread.",
      },
      prompt: {
        type: "string",
        description: "Optional initial prompt or instructions for the new thread.",
      },
      environmentId: {
        type: "string",
        description: "Optional T3 environment ID.",
      },
    },
    required: ["projectId", "title"],
  },
};

export const SEND_TO_THREAD_TOOL: VoiceToolDefinition = {
  name: "send_to_thread",
  description:
    "Send a message or instruction to a T3 Code thread. NEVER call this unless the user explicitly asks you to send or run it.",
  parameters: {
    type: "object",
    properties: {
      threadId: {
        type: "string",
        description: "Target T3 thread ID (uses the currently linked thread if omitted).",
      },
      message: {
        type: "string",
        description: "Clear instruction or message to post to the T3 Code thread.",
      },
      environmentId: {
        type: "string",
        description: "Optional T3 environment ID.",
      },
    },
    required: ["message"],
  },
};

export const VOICE_T3_TOOLS: readonly VoiceToolDefinition[] = [
  LIST_PROJECTS_TOOL,
  LIST_THREADS_TOOL,
  READ_THREAD_TOOL,
  CREATE_THREAD_TOOL,
  SEND_TO_THREAD_TOOL,
] as const;

export function buildCodexSessionUpdate(opts: {
  instructions?: string;
  voice?: string;
  turnDetection: ServerVadConfig | null;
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
    session.tools = VOICE_T3_TOOLS.map((tool) => ({ type: "function", ...tool }));
  }
  return {
    type: "session.update",
    session,
  };
}

export function buildGrokSessionUpdate(opts: {
  instructions?: string;
  voice?: string;
  turnDetection: ServerVadConfig | null;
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
    session.tools = VOICE_T3_TOOLS.map((tool) => ({ type: "function", ...tool }));
  }
  return {
    type: "session.update",
    session,
  };
}

export type VoiceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";
export type MicMode = "open" | "ptt";
export type RoomMode = "round-table" | "direct";

/** True only while an agent is actively in the voice room (not idle or disconnected/error). */
export function isAgentActiveInRoom(state: VoiceState | undefined): boolean {
  return state === "connecting" || state === "listening" || state === "thinking" || state === "speaking";
}

/** Filters an aura agent list down to agents currently active in the voice room. */
export function selectActiveAuraAgents<T extends { state: VoiceState }>(agents: readonly T[] | undefined): T[] {
  if (!agents || agents.length === 0) return [];
  return agents.filter((agent) => isAgentActiveInRoom(agent.state));
}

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
  model?: string;
  paletteId?: string;
  sentToT3?: boolean;
}

export interface LiveCaptionState {
  speaker?: string;
  agentId?: string;
  text: string;
  isSpeaking?: boolean;
  isInterrupted?: boolean;
  /** Fraction of the current utterance spoken so far in [0, 1]. */
  spokenRatio?: number;
  /** Character index in `text` currently being spoken (exact when known, or derived from spokenRatio). */
  spokenCharIndex?: number;
  /** Elapsed playback milliseconds for the current speaking turn. */
  spokenMs?: number;
  /** Total queued audio milliseconds for the current speaking turn, when known. */
  totalAudioMs?: number;
}

export interface CaptionHighlightSegments {
  spoken: string;
  active: string;
  upcoming: string;
  spokenCharIndex: number;
}

export function computeCaptionHighlight(
  text: string,
  opts: {
    spokenRatio?: number;
    spokenCharIndex?: number;
    isSpeaking?: boolean;
  } = {},
): CaptionHighlightSegments {
  if (!text) {
    return { spoken: "", active: "", upcoming: "", spokenCharIndex: 0 };
  }

  const hasExplicitIndex = typeof opts.spokenCharIndex === "number" && Number.isFinite(opts.spokenCharIndex);
  const hasExplicitRatio = typeof opts.spokenRatio === "number" && Number.isFinite(opts.spokenRatio);

  if (!hasExplicitIndex && !hasExplicitRatio) {
    return { spoken: text, active: "", upcoming: "", spokenCharIndex: text.length };
  }

  const clampedIndex = hasExplicitIndex
    ? Math.max(0, Math.min(text.length, Math.round(opts.spokenCharIndex!)))
    : Math.max(0, Math.min(text.length, Math.round(Math.max(0, Math.min(1, opts.spokenRatio!)) * text.length)));

  if (!opts.isSpeaking && clampedIndex >= text.length) {
    return { spoken: text, active: "", upcoming: "", spokenCharIndex: text.length };
  }

  const words: Array<{ start: number; end: number }> = [];
  const wordRe = /\S+/g;
  let match: RegExpExecArray | null = wordRe.exec(text);
  while (match !== null) {
    words.push({ start: match.index, end: match.index + match[0].length });
    match = wordRe.exec(text);
  }

  if (words.length === 0) {
    return { spoken: text, active: "", upcoming: "", spokenCharIndex: clampedIndex };
  }

  let wordIdx = 0;
  for (let i = 0; i < words.length; i++) {
    if (clampedIndex >= words[i].start) {
      wordIdx = i;
    } else {
      break;
    }
  }

  // Highlight a short 1-3 word phrase starting at the current spoken word, stopping at sentence boundaries.
  let endWordIdx = wordIdx;
  const maxPhraseWords = 3;
  const maxPhraseChars = 28;
  while (
    endWordIdx + 1 < words.length &&
    endWordIdx - wordIdx + 1 < maxPhraseWords &&
    !/[.!?;:]$/.test(text.slice(words[endWordIdx].start, words[endWordIdx].end)) &&
    words[endWordIdx + 1].end - words[wordIdx].start <= maxPhraseChars
  ) {
    endWordIdx += 1;
  }

  const activeStart = words[wordIdx].start;
  const activeEnd = words[endWordIdx].end;

  return {
    spoken: text.slice(0, activeStart),
    active: text.slice(activeStart, activeEnd),
    upcoming: text.slice(activeEnd),
    spokenCharIndex: clampedIndex,
  };
}

export function truncateTranscriptAtSpokenPosition(
  text: string,
  spokenRatio?: number,
  spokenCharIndex?: number,
): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  const hasIndex = typeof spokenCharIndex === "number" && Number.isFinite(spokenCharIndex);
  const hasRatio = typeof spokenRatio === "number" && Number.isFinite(spokenRatio);
  if (!hasIndex && !hasRatio) {
    return `${trimmed} [interrupted]`;
  }

  const rawCut = hasIndex
    ? Math.max(0, Math.min(trimmed.length, Math.round(spokenCharIndex!)))
    : Math.max(0, Math.min(trimmed.length, Math.round(Math.max(0, Math.min(1, spokenRatio!)) * trimmed.length)));

  if (rawCut >= trimmed.length) {
    return trimmed;
  }
  if (rawCut <= 0) {
    return "[interrupted]";
  }

  // Advance to the end of the current word so we never cut mid-word.
  let cut = rawCut;
  while (cut < trimmed.length && !/\s/.test(trimmed[cut])) {
    cut += 1;
  }

  const spokenPart = trimmed.slice(0, cut).trimEnd();
  if (!spokenPart) return "[interrupted]";
  if (cut >= trimmed.length) return spokenPart;
  return `${spokenPart}... [interrupted]`;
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
    defaultModel: "models/proactive-observer-v10",
    models: [
      "models/proactive-observer-v10",
      "models/proactive-observer",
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
      model: "models/proactive-observer-v10",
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

export function isTextOnlyGeminiLiveModel(model: string): boolean {
  const bare = shortModelName(model.trim()).toLowerCase();
  return bare === "proactive-observer" || bare.startsWith("proactive-observer-");
}

/**
 * Returns true when a realtime voice provider error reports that a response is
 * already active on the server.
 */
export function isAlreadyHasActiveResponseError(code: unknown, message: unknown): boolean {
  const normalizedCode = typeof code === "string" ? code.trim().toLowerCase() : "";
  if (normalizedCode === "conversation_already_has_active_response") {
    return true;
  }
  const normalizedMessage = typeof message === "string" ? message.trim().toLowerCase() : "";
  return normalizedMessage.includes("already has an active response");
}

/**
 * Returns true when a realtime voice provider error is a benign cancellation or
 * duplicate-response race during turn-taking or interruption.
 */
export function isBenignCancelRaceError(code: unknown, message: unknown): boolean {
  if (isAlreadyHasActiveResponseError(code, message)) {
    return true;
  }
  const normalizedCode = typeof code === "string" ? code.trim().toLowerCase() : "";
  if (
    normalizedCode === "response_cancel_not_active" ||
    normalizedCode === "cancelled" ||
    normalizedCode === "canceled" ||
    normalizedCode === "aborted"
  ) {
    return true;
  }
  const normalizedMessage = typeof message === "string" ? message.trim().toLowerCase() : "";
  if (!normalizedMessage) return false;
  return (
    normalizedMessage.includes("cancellation failed: no active response") ||
    normalizedMessage.includes("no active response") ||
    normalizedMessage.includes("response_cancel_not_active")
  );
}

/**
 * Joins incremental speech transcript fragments cleanly without doubling spaces
 * or inserting a space before trailing punctuation.
 */
export function joinTranscriptChunks(existing: string, next: string): string {
  if (!next) return existing;
  if (!existing) return next.trimStart();
  const trimmedNext = next.trimStart();
  if (!trimmedNext) return existing;
  if (/\s$/.test(existing) || /^\s/.test(next) || /^[.,!?;:'")\]}]/.test(trimmedNext)) {
    return `${existing}${trimmedNext}`;
  }
  return `${existing} ${trimmedNext}`;
}

function isPureTextTurn(turn: GeminiContentTurn): boolean {
  return (
    turn.parts.length === 1 &&
    typeof turn.parts[0]?.text === "string" &&
    Object.keys(turn.parts[0]).every((k) => k === "text")
  );
}

function isValidLeadingGeminiUserTurn(turn: GeminiContentTurn): boolean {
  if (turn.role !== "user" || turn.parts.length === 0) return false;
  const hasFunctionResponse = turn.parts.some((p) => "functionResponse" in p && p.functionResponse !== undefined);
  if (hasFunctionResponse) return false;
  return turn.parts.some((p) => typeof p.text === "string" && p.text.trim().length > 0);
}

/**
 * Appends a turn to Gemini chat history while coalescing consecutive `user`
 * turns and trimming to at most `maxTurns` starting on a valid `user` text turn.
 */
export function appendGeminiHistoryTurn(
  history: GeminiContentTurn[],
  turn: GeminiContentTurn,
  maxTurns: number = GEMINI_HISTORY_MAX_TURNS,
): void {
  const prev = history[history.length - 1];
  if (prev && prev.role === "user" && turn.role === "user") {
    if (isPureTextTurn(prev) && isPureTextTurn(turn)) {
      const prevText = String(prev.parts[0].text);
      const nextText = String(turn.parts[0].text);
      prev.parts = [{ text: `${prevText}\n${nextText}` }];
    } else {
      prev.parts = [...prev.parts, ...turn.parts];
    }
  } else {
    history.push({ role: turn.role, parts: [...turn.parts] });
  }

  if (history.length > maxTurns) {
    history.splice(0, history.length - maxTurns);
    while (history.length > 0 && !isValidLeadingGeminiUserTurn(history[0])) {
      history.shift();
    }
  }
}

/**
 * Derives the gateway HTTP `streamGenerateContent?alt=sse` endpoint from a
 * Gemini Live WebSocket URL (for example `wss://host/gateway/app/v1beta/live`).
 */
export function deriveGeminiStreamUrl(
  liveWsUrl: string,
  chatModel: string = GEMINI_CHAT_FALLBACK_MODEL,
): string {
  const httpBase = liveWsUrl
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "");
  const cleanModel = shortModelName(chatModel.trim()) || GEMINI_CHAT_FALLBACK_MODEL;
  const endpointSuffix = `/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
  if (/\/v1beta\/live$/i.test(httpBase)) {
    return httpBase.replace(/\/v1beta\/live$/i, endpointSuffix);
  }
  if (/\/ws\/google\.ai\.generativelanguage\.v1beta\.GenerativeService\.BidiGenerateContent$/i.test(httpBase)) {
    return httpBase.replace(
      /\/ws\/google\.ai\.generativelanguage\.v1beta\.GenerativeService\.BidiGenerateContent$/i,
      endpointSuffix,
    );
  }
  return `${httpBase}${endpointSuffix}`;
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
    "You are collaborating with the user and other voice agents to discuss ideas, brainstorm, answer questions, and help plan delegation.",
    "Keep spoken replies natural, crisp, and brief unless the user asks for deep detail.",
    "NEVER ask another voice agent to execute tasks or take action.",
    "You have read-only T3 Code tools (list_projects, list_threads, read_thread) to inspect projects and threads when helpful.",
    "You also have write tools (create_thread, send_to_thread), but you must NEVER call send_to_thread or create_thread unless the user explicitly asks you to send, create, or run it.",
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
