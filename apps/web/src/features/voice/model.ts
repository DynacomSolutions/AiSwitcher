import type {
  VoiceProviderId,
  VoiceProviderSpec,
  VoiceT3Message,
  VoiceT3ThreadSummary,
} from "../../types/api";
import type { A2UISurface } from "./a2ui";
import type { RaisedHandState } from "./interjection-gate";

export const MAX_AGENT_HOPS = 2;
export const MAX_BOT_TO_BOT_TURNS = 8;
export const ROUND_TABLE_COOLDOWN_MS = 320;
export const THINKING_WATCHDOG_MS = 20_000;
export const GEMINI_KEEPALIVE_INTERVAL_MS = 20_000;
export const USER_TURN_DISPATCH_DELAY_MS = 160;
export const INSTRUCTION_REFRESH_INTERVAL_TURNS = 20;
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 800;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 16_000;
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
export const MUTED_SPEECH_RMS_THRESHOLD = 0.03;
export const MUTED_SPEECH_SUSTAIN_MS = 350;
export const MUTED_SPEECH_DISMISS_SILENCE_MS = 3_000;
export const MUTED_SPEECH_POLL_MS = 70;

export interface ServerVadConfig {
  type: "server_vad";
  silence_duration_ms?: number;
  interrupt_response?: boolean;
  create_response?: boolean;
}

export const CALM_SERVER_VAD: ServerVadConfig = {
  type: "server_vad",
  silence_duration_ms: 550,
  interrupt_response: true,
};

export interface VoiceToolParameterSchema {
  type: string;
  description: string;
  enum?: readonly string[];
  items?: Record<string, unknown>;
}

export interface VoiceToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, VoiceToolParameterSchema>;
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
    "Create a new T3 Code thread, either inside a project or with no project attached (omit projectId). When attaching a project, pass a project ID, project name, or org/repo name (fuzzy matching handles spaces, hyphens, and case, or call list_projects first; never ask the user for a raw project ID). NEVER call this unless the user explicitly asks you to create a thread.",
  parameters: {
    type: "object",
    properties: {
      projectId: {
        type: "string",
        description:
          'Optional T3 project ID, project name, or org/repo name (for example "AiSwitcher" or "ExampleOrg/AiSwitcher"). Omit to create a thread with no project attached.',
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
    required: ["title"],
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

export const REQUEST_INTERJECTION_TOOL: VoiceToolDefinition = {
  name: "request_interjection",
  description:
    "Request a controlled interjection when another agent makes a critical error (error_correction) or when the user has been rambling off-track for several minutes (redirect_suggestion). Subject to strict room cooldowns; redirect_suggestion raises a subtle hand in the UI and never cuts the user off mid-sentence.",
  parameters: {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Concise reason for the correction or redirect suggestion.",
      },
      targetSpeaker: {
        type: "string",
        description: "Optional name or ID of the speaker whose claim needs correction or redirection.",
      },
      urgency: {
        type: "string",
        description: 'Either "error_correction" (critical error by another agent) or "redirect_suggestion" (gentle hand-raise for off-track monologue).',
        enum: ["error_correction", "redirect_suggestion"],
      },
    },
    required: ["reason", "urgency"],
  },
};

export const RENDER_UI_TOOL: VoiceToolDefinition = {
  name: "render_ui",
  description:
    'Render a safe declarative A2UI card alongside your spoken reply (never raw HTML or scripts). Supported component types: card, text, metrics, table, checklist, code, actions, links ({ type: "links", items: [{ label, url, description? }] }), and images ({ type: "images", items: [{ url, alt, caption?, sourceUrl? }] }). Use links and images to show clickable URLs and image grids in the chat feed instead of reading URLs aloud.',
  parameters: {
    type: "object",
    properties: {
      surfaceId: {
        type: "string",
        description: "Stable identifier for this UI surface (for example arch-compare-1).",
      },
      title: {
        type: "string",
        description: "Optional short title displayed above the surface.",
      },
      components: {
        type: "array",
        description:
          "Ordered list of declarative A2UI components (card, text, metrics, table, checklist, code, actions, links, images).",
        items: { type: "object" },
      },
    },
    required: ["components"],
  },
};

export const WEB_SEARCH_TOOL: VoiceToolDefinition = {
  name: "web_search",
  description:
    'Search the live web for current news, articles, documentation, images, and up-to-date facts. Use categories="news" with timeRange="day" or "week" for recent news, or categories="images" to find images you can display with render_ui.',
  parameters: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Clear search query (up to 500 characters).",
      },
      categories: {
        type: "string",
        description: 'Search category: "general" for web research, "news" for current news articles, or "images" for image results.',
        enum: ["general", "news", "images"],
      },
      timeRange: {
        type: "string",
        description: 'Optional recency filter: "day", "week", "month", or "year".',
        enum: ["day", "week", "month", "year"],
      },
      maxResults: {
        type: "number",
        description: "Optional number of results to return (1 to 8, default 5).",
      },
    },
    required: ["query"],
  },
};

export const WEB_FETCH_TOOL: VoiceToolDefinition = {
  name: "web_fetch",
  description:
    "Fetch and read the plain-text content of a public web page or news article URL for deeper research.",
  parameters: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "Public http:// or https:// URL to fetch and read.",
      },
      maxChars: {
        type: "number",
        description: "Optional maximum characters of extracted text to return (500 to 12000, default 6000).",
      },
    },
    required: ["url"],
  },
};

export const VOICE_T3_TOOLS: readonly VoiceToolDefinition[] = [
  LIST_PROJECTS_TOOL,
  LIST_THREADS_TOOL,
  READ_THREAD_TOOL,
  CREATE_THREAD_TOOL,
  SEND_TO_THREAD_TOOL,
] as const;

export const VOICE_WEB_TOOLS: readonly VoiceToolDefinition[] = [
  WEB_SEARCH_TOOL,
  WEB_FETCH_TOOL,
] as const;

export const REQUEST_TOOL_ACCESS_TOOL: VoiceToolDefinition = {
  name: "request_tool_access",
  description:
    "Request user approval to access a gated toolbox (web, t3_read, t3_write, higgsfield, local_llm, or cluster_mcp). Call this whenever a tool returns toolbox_access_required, then wait for the user's decision before retrying the action.",
  parameters: {
    type: "object",
    properties: {
      toolbox: {
        type: "string",
        description: "The named toolbox you need access to.",
        enum: ["web", "t3_read", "t3_write", "higgsfield", "local_llm", "cluster_mcp"],
      },
      reason: {
        type: "string",
        description: "Short, clear reason why you need this toolbox right now.",
      },
      actionSummary: {
        type: "string",
        description: "Short summary of the exact action you want to perform once approved.",
      },
    },
    required: ["toolbox", "reason", "actionSummary"],
  },
};

export const INVOKE_TOOLBOX_TOOL: VoiceToolDefinition = {
  name: "invoke_toolbox",
  description:
    "Invoke an action on a configured server-side toolbox (higgsfield, local_llm, or cluster_mcp). Requires access to that toolbox.",
  parameters: {
    type: "object",
    properties: {
      toolbox: {
        type: "string",
        description: "Target server-side toolbox.",
        enum: ["higgsfield", "local_llm", "cluster_mcp"],
      },
      action: {
        type: "string",
        description: "Action or MCP tool name to invoke.",
      },
      params: {
        type: "object",
        description:
          "Optional JSON parameters for the action. For cluster_mcp, include server (allowlisted server name) and arguments.",
      },
    },
    required: ["toolbox", "action"],
  },
};

export const VOICE_ROOM_TOOLS: readonly VoiceToolDefinition[] = [
  ...VOICE_T3_TOOLS,
  ...VOICE_WEB_TOOLS,
  REQUEST_INTERJECTION_TOOL,
  RENDER_UI_TOOL,
  REQUEST_TOOL_ACCESS_TOOL,
  INVOKE_TOOLBOX_TOOL,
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
    audio.output = { voice: normalizeVoiceForProvider("codex", opts.voice) };
  }
  const session: Record<string, unknown> = {
    type: "realtime",
    audio,
  };
  if (opts.instructions !== undefined) {
    session.instructions = opts.instructions;
  }
  if (opts.includeTools) {
    session.tools = VOICE_ROOM_TOOLS.map((tool) => ({ type: "function", ...tool }));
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
  if (opts.voice) session.voice = normalizeVoiceForProvider("grok", opts.voice);
  if (opts.instructions !== undefined) session.instructions = opts.instructions;
  if (opts.includeAudioFormat) {
    session.audio = {
      input: { format: { type: "audio/pcm", rate: 24000 } },
      output: { format: { type: "audio/pcm", rate: 24000 } },
    };
  }
  if (opts.includeTools) {
    session.tools = VOICE_ROOM_TOOLS.map((tool) => ({ type: "function", ...tool }));
  }
  return {
    type: "session.update",
    session,
  };
}

export type VoiceState = "idle" | "connecting" | "reconnecting" | "listening" | "thinking" | "speaking" | "error";
export type MicMode = "open" | "ptt";
export type RoomMode = "round-table" | "direct";

/** True only while an agent is actively in the voice room (not idle or disconnected/error). */
export function isAgentActiveInRoom(state: VoiceState | undefined): boolean {
  return (
    state === "connecting" ||
    state === "reconnecting" ||
    state === "listening" ||
    state === "thinking" ||
    state === "speaking"
  );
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
  connectStartedAt?: number;
  connectStatus?: string;
  connectPhase?: string;
  connectQueuePosition?: number;
  connectEtaSeconds?: number;
}

export const PERSONAPLEX_TEXT_PROMPT_MAX_CHARS = 600;

/**
 * Builds a concise PersonaPlex `text_prompt` from the agent's own persona
 * (`customPrompt` / `systemPrompt`), falling back to a brief conversational default.
 * Deliberately excludes the multi-KB Voice Room / T3 tool-calling prompt so it stays
 * within PersonaPlex's 512-frame KV pin limit and aiohttp's 8 KB URL line limit.
 */
export function buildPersonaPlexTextPrompt(
  agent: Pick<VoiceAgentSlot, "name" | "customPrompt" | "systemPrompt">,
): string {
  const persona = agent.customPrompt?.trim() || agent.systemPrompt?.trim();
  const raw =
    persona ||
    `You are ${agent.name.trim() || "PersonaPlex"}, a helpful, natural conversational voice assistant.`;
  if (raw.length <= PERSONAPLEX_TEXT_PROMPT_MAX_CHARS) {
    return raw;
  }
  return raw.slice(0, PERSONAPLEX_TEXT_PROMPT_MAX_CHARS).trimEnd();
}

export interface ParsedPersonaPlexStatus {
  statusText: string;
  phase?: string;
  queuePosition?: number;
  elapsedSeconds?: number;
  etaSeconds?: number;
}

const STATUS_HAS_QUEUE_POS_RE = /\b(?:position|pos)\s*#?\s*\d+|\bqueue\s*#\s*\d+/i;
const STATUS_HAS_ETA_RE = /\b(?:eta|remaining|left)\b/i;

/** Formats a non-negative duration in seconds into a concise elapsed string (e.g. "42s", "1m 15s", "2m"). */
export function formatConnectingElapsed(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Formats an optional ETA in seconds (e.g. "~2m remaining", "~45s remaining"). Returns null when unset/non-positive. */
export function formatConnectingEta(etaSeconds: number | undefined): string | null {
  if (typeof etaSeconds !== "number" || !Number.isFinite(etaSeconds) || etaSeconds <= 0) {
    return null;
  }
  const rounded = Math.max(1, Math.round(etaSeconds));
  return `~${formatConnectingElapsed(rounded)} remaining`;
}

/** True when a status string already mentions an ETA/remaining duration so callers do not duplicate it. */
export function connectStatusIncludesEta(statusText: string | undefined): boolean {
  return Boolean(statusText && STATUS_HAS_ETA_RE.test(statusText));
}

/**
 * Parses a PersonaPlex `0x03` UTF-8 JSON progress frame (`{ status, phase, message, queue_position, elapsed_secs, eta_secs }`)
 * into structured fields and a concise, non-duplicated status string.
 */
export function parsePersonaPlexStatusFrame(rawPayload: string): ParsedPersonaPlexStatus {
  const trimmed = rawPayload.trim();
  if (!trimmed) {
    return { statusText: "PersonaPlex starting…" };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { statusText: trimmed };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { statusText: trimmed };
  }

  const rawMessage = typeof parsed.message === "string" ? parsed.message.trim() : "";
  const rawStatus = typeof parsed.status === "string" ? parsed.status.trim() : "";
  const rawPhase = typeof parsed.phase === "string" ? parsed.phase.trim() : "";
  const phase = rawPhase || rawStatus || undefined;

  const queuePosition =
    typeof parsed.queue_position === "number" &&
    Number.isFinite(parsed.queue_position) &&
    parsed.queue_position > 0
      ? Math.floor(parsed.queue_position)
      : undefined;

  const elapsedSeconds =
    typeof parsed.elapsed_secs === "number" &&
    Number.isFinite(parsed.elapsed_secs) &&
    parsed.elapsed_secs >= 0
      ? parsed.elapsed_secs
      : undefined;

  const etaSeconds =
    typeof parsed.eta_secs === "number" &&
    Number.isFinite(parsed.eta_secs) &&
    parsed.eta_secs > 0
      ? parsed.eta_secs
      : undefined;

  let base = rawMessage;
  if (!base) {
    const normalizedPhase = phase?.toLowerCase();
    if (normalizedPhase === "queued") {
      base = queuePosition !== undefined ? `Queued (position ${queuePosition})…` : "Queued…";
    } else if (normalizedPhase === "starting") {
      base = "Starting GPU worker…";
    } else if (phase) {
      base = `PersonaPlex ${phase}…`;
    } else {
      base = "PersonaPlex starting…";
    }
  }

  let statusText = base;
  if (queuePosition !== undefined && !STATUS_HAS_QUEUE_POS_RE.test(statusText)) {
    const endsWithEllipsis = statusText.endsWith("…") || statusText.endsWith("...");
    if (endsWithEllipsis) {
      const stripped = statusText.replace(/(?:…|\.\.\.)$/, "").trimEnd();
      statusText = `${stripped} (position ${queuePosition})…`;
    } else {
      statusText = `${statusText} (position ${queuePosition})`;
    }
  }

  const etaLabel = formatConnectingEta(etaSeconds);
  if (etaLabel && !STATUS_HAS_ETA_RE.test(statusText)) {
    statusText = `${statusText} · ${etaLabel}`;
  }

  return {
    statusText,
    phase,
    queuePosition,
    elapsedSeconds,
    etaSeconds,
  };
}

export interface VoiceRoomSnapshot {
  agents: Record<string, AgentConnectionSnapshot>;
  speakingAgentId: string | null;
  roomMode: RoomMode;
  agentHopCount: number;
  maxAgentHops: number;
  hopsExhausted: boolean;
  raisedHand?: RaisedHandState | null;
  interjectionsEnabled?: boolean;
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

export const AGENT_TOOLBOX_OPTIONS = [
  { id: "web", label: "Web" },
  { id: "t3_read", label: "T3 Read" },
  { id: "t3_write", label: "T3 Write" },
  { id: "higgsfield", label: "Higgsfield" },
  { id: "local_llm", label: "Local LLM" },
  { id: "cluster_mcp", label: "Cluster MCP" },
] as const;

export type AgentToolboxId = (typeof AGENT_TOOLBOX_OPTIONS)[number]["id"];

export interface VoiceAgentSlot {
  id: string;
  name: string;
  provider: VoiceProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId: string;
  customPrompt?: string;
  systemPrompt?: string;
  color?: string;
  t3EnvironmentId?: string;
  t3ThreadId?: string;
  team?: string;
  tags?: string[];
  textModel?: string;
  textProviderInstanceId?: string;
  textOptions?: Record<string, unknown>;
  toolboxes?: string[];
  metadata?: Record<string, unknown>;
  sortOrder?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface CanonicalRoomTurn {
  seq: number;
  turnId: string;
  speakerType: "user" | "agent";
  speakerId: string;
  speakerName: string;
  status: "completed" | "interrupted";
  text: string;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: A2UISurface;
  createdAt: string;
}

export function formatCanonicalTurnLine(turn: CanonicalRoomTurn): string {
  if (turn.status === "interrupted") {
    const by = turn.interruptedBy?.trim() || "You";
    return `[Turn #${turn.seq} · ${turn.speakerName} (interrupted by ${by})]: "${turn.text}"`;
  }
  return `[Turn #${turn.seq} · ${turn.speakerName}]: ${turn.text}`;
}

export function buildRoomCheckpointBlock(
  canonicalTurns: readonly CanonicalRoomTurn[],
  maxTurns = 16,
): string {
  const recent = canonicalTurns.slice(-Math.max(1, maxTurns));
  if (recent.length === 0) return "";
  const lines = ["Canonical ordered room transcript (latest turns):"];
  for (const turn of recent) {
    const line = formatCanonicalTurnLine(turn);
    lines.push(line.length > 460 ? `${line.slice(0, 460)}...` : line);
  }
  return lines.join("\n");
}

export function computeReconnectDelayMs(
  attempt: number,
  opts?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
  },
): number {
  const base = Math.max(10, opts?.baseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS);
  const max = Math.max(base, opts?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS);
  const exp = Math.min(max, base * Math.pow(2, Math.max(0, attempt - 1)));
  const jitterRatio = opts?.jitterRatio ?? 0.25;
  const rand = opts?.random ? opts.random() : Math.random();
  const jitterFactor = 1 + (rand * 2 - 1) * jitterRatio;
  return Math.max(10, Math.min(max, Math.round(exp * jitterFactor)));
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
  interrupted?: boolean;
  speakerId?: string;
  speakerLabel?: string;
  speakerColor?: string;
  uiSurface?: A2UISurface;
}

export type VoiceChatMessage = VoiceTranscriptItem;

const INTERRUPTED_SUFFIX_RE = /\[interrupted\]\s*$/i;

export function isInterruptedTranscriptItem(item: VoiceTranscriptItem): boolean {
  if (item.role !== "assistant") return false;
  return item.interrupted === true || INTERRUPTED_SUFFIX_RE.test(item.text.trim());
}

export interface LiveCaptionState {
  speaker?: string;
  speakerId?: string;
  speakerColor?: string;
  agentId?: string;
  provider?: VoiceProviderId;
  paletteId?: string;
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

/**
 * Extracts the confirmed heard prefix of an interrupted assistant turn on a clean
 * word boundary (without appending a trailing `[interrupted]` marker).
 */
export function extractHeardPrefix(
  text: string,
  spokenRatio?: number,
  spokenCharIndex?: number,
): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  const hasIndex = typeof spokenCharIndex === "number" && Number.isFinite(spokenCharIndex);
  const hasRatio = typeof spokenRatio === "number" && Number.isFinite(spokenRatio);
  if (!hasIndex && !hasRatio) {
    return trimmed;
  }

  const rawCut = hasIndex
    ? Math.max(0, Math.min(trimmed.length, Math.round(spokenCharIndex!)))
    : Math.max(0, Math.min(trimmed.length, Math.round(Math.max(0, Math.min(1, spokenRatio!)) * trimmed.length)));

  if (rawCut >= trimmed.length) {
    return trimmed;
  }
  if (rawCut <= 0) {
    return "";
  }

  let cut = rawCut;
  while (cut < trimmed.length && !/\s/.test(trimmed[cut])) {
    cut += 1;
  }
  return trimmed.slice(0, cut).trimEnd();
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

  const spokenPart = extractHeardPrefix(trimmed, spokenRatio, spokenCharIndex);
  if (!spokenPart) return "[interrupted]";
  if (spokenPart.length >= trimmed.length) return spokenPart;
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
    defaultModel: "models/antigravity-voice",
    models: ["models/antigravity-voice"],
    defaultVoice: "Fola",
    voices: ["Fola", "Arlo", "Cleo", "Finn", "Gero", "Lora", "Neno", "Olin", "Tari", "Zephyr"],
    pathSuffix: "/v1beta/live",
  },
  {
    id: "codex",
    label: "ChatGPT / Codex Realtime",
    transport: "webrtc",
    defaultModel: "gpt-realtime-1.5",
    models: ["gpt-realtime-1.5"],
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"],
    pathSuffix: "/realtime/calls",
    voicesPathSuffix: "/settings/voices",
  },
  {
    id: "claude",
    label: "Claude Voice",
    transport: "claude-stream",
    defaultModel: "claude-voice",
    models: ["claude-voice", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
    defaultVoice: "buttery",
    voices: ["buttery", "airy", "mellow", "glassy", "rounded"],
    pathSuffix: "/api/ws/speech_to_text/voice_stream",
  },
  {
    id: "personaplex",
    label: "PersonaPlex (Local)",
    transport: "personaplex-ws",
    defaultModel: "nvidia/personaplex-7b-v1",
    models: ["nvidia/personaplex-7b-v1"],
    defaultVoice: "NATF2",
    voices: [
      "NATF0", "NATF1", "NATF2", "NATF3",
      "NATM0", "NATM1", "NATM2", "NATM3",
      "VARF0", "VARF1", "VARF2", "VARF3", "VARF4",
      "VARM0", "VARM1", "VARM2", "VARM3", "VARM4",
    ],
    pathSuffix: "/personaplex/api/chat",
  },
];

/** Legacy voice names mapped to canonical voices so saved configs remain valid. */
export const LEGACY_VOICE_ALIASES: Partial<Record<VoiceProviderId, Readonly<Record<string, string>>>> = {
  gemini: {
    puck: "Finn",
    charon: "Neno",
    fenrir: "Arlo",
    aoede: "Cleo",
    kore: "Fola",
  },
  claude: {
    default: "buttery",
  },
};

export interface VoiceDescriptor {
  gender: "female" | "male";
  hint: string;
}

/** Register and gender hints for Antigravity StreamVoice voices. */
export const GEMINI_VOICE_DESCRIPTORS: Readonly<Record<string, VoiceDescriptor>> = {
  Fola: { gender: "female", hint: "Female, default" },
  Arlo: { gender: "male", hint: "Male, deep" },
  Cleo: { gender: "female", hint: "Female" },
  Finn: { gender: "male", hint: "Male" },
  Gero: { gender: "female", hint: "Female, alto" },
  Lora: { gender: "female", hint: "Female" },
  Neno: { gender: "male", hint: "Male, deep" },
  Olin: { gender: "male", hint: "Male" },
  Tari: { gender: "female", hint: "Female" },
  Zephyr: { gender: "female", hint: "Female, legacy" },
};

export function voiceHintForProvider(provider: VoiceProviderId, voice: string): string | undefined {
  if (provider !== "gemini") return undefined;
  return Object.hasOwn(GEMINI_VOICE_DESCRIPTORS, voice) ? GEMINI_VOICE_DESCRIPTORS[voice]?.hint : undefined;
}

/**
 * Resolves a voice against a provider's valid voice catalog (case-insensitive,
 * including legacy aliases). Falls back to the provider's default voice when
 * the saved value is missing or invalid (for example, legacy consumer voices
 * such as "ember").
 */
export function normalizeVoiceForProvider(
  provider: VoiceProviderId,
  voice: string | undefined,
  providers: readonly VoiceProviderSpec[] = FALLBACK_PROVIDERS,
): string {
  const spec =
    providers.find((p) => p.id === provider) ??
    FALLBACK_PROVIDERS.find((p) => p.id === provider);
  if (!spec) return voice?.trim() || "";
  const trimmed = voice?.trim();
  if (trimmed) {
    const lower = trimmed.toLowerCase();
    const matched = spec.voices.find((candidate) => candidate.toLowerCase() === lower);
    if (matched) return matched;
    const aliases = Object.hasOwn(LEGACY_VOICE_ALIASES, provider) ? LEGACY_VOICE_ALIASES[provider] : undefined;
    const aliased = aliases && Object.hasOwn(aliases, lower) ? aliases[lower] : undefined;
    if (aliased) {
      const canonicalAlias = spec.voices.find((candidate) => candidate.toLowerCase() === aliased.toLowerCase());
      if (canonicalAlias) return canonicalAlias;
    }
  }
  return spec.defaultVoice;
}

/** Filters an arbitrary voice list down to unique canonical voices valid for `provider`. */
export function filterVoicesForProvider(
  provider: VoiceProviderId,
  voices: readonly string[],
  providers: readonly VoiceProviderSpec[] = FALLBACK_PROVIDERS,
): string[] {
  const spec =
    providers.find((p) => p.id === provider) ??
    FALLBACK_PROVIDERS.find((p) => p.id === provider);
  if (!spec) return [];
  const byLower = new Map(spec.voices.map((v) => [v.toLowerCase(), v]));
  const aliases = Object.hasOwn(LEGACY_VOICE_ALIASES, provider) ? LEGACY_VOICE_ALIASES[provider] : undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of voices) {
    const lower = raw.trim().toLowerCase();
    const aliased = aliases && Object.hasOwn(aliases, lower) ? aliases[lower] : undefined;
    const canonical = byLower.get(lower) ?? (aliased ? byLower.get(aliased.toLowerCase()) : undefined);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

export function defaultPaletteForProvider(provider: VoiceProviderId): string {
  if (provider === "grok") return "ember";
  if (provider === "gemini") return "sapphire";
  if (provider === "claude") return "gold";
  if (provider === "personaplex") return "violet";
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
      model: "models/antigravity-voice",
      voice: "Fola",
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
  if (provider === "claude") return "Claude Voice";
  if (provider === "personaplex") return "PersonaPlex (Local)";
  return "ChatGPT / Codex Realtime";
}

export function providerFamilyLabel(provider: VoiceProviderId): string {
  if (provider === "grok") return "xAI / Grok";
  if (provider === "gemini") return "Google / Gemini";
  if (provider === "claude") return "Anthropic / Claude";
  if (provider === "personaplex") return "NVIDIA / PersonaPlex";
  return "OpenAI / ChatGPT";
}

export function shortModelName(model: string): string {
  return model.replace(/^models\//, "");
}

/**
 * Returns true when the voice provider supports audio preview in the agent form.
 */
export function providerSupportsVoicePreview(_provider: VoiceProviderId): boolean {
  return true;
}

export interface VoicePreviewAudioElement {
  onended: ((...args: never[]) => unknown) | null;
  onerror: ((...args: never[]) => unknown) | null;
  play(): Promise<void>;
}

export interface VoicePreviewAudioParams<TAudio extends VoicePreviewAudioElement = VoicePreviewAudioElement> {
  provider: VoiceProviderId;
  voice: string;
  signal: AbortSignal;
  getVoicePreview: (params: { provider: VoiceProviderId; voice: string }, signal?: AbortSignal) => Promise<Blob>;
  createObjectURL?: (blob: Blob) => string;
  createAudio: (url: string) => TAudio;
  isCurrent: () => boolean;
  onAudioReady: (objectUrl: string, audio: TAudio) => void;
  onEnded: () => void;
  onError: () => void;
  onPlaying: () => void;
}

export async function fetchAndPlayVoicePreviewAudio<TAudio extends VoicePreviewAudioElement>(
  params: VoicePreviewAudioParams<TAudio>,
): Promise<void> {
  const blob = await params.getVoicePreview(
    {
      provider: params.provider,
      voice: params.voice,
    },
    params.signal,
  );
  if (!params.isCurrent()) return;
  const objectUrl = (params.createObjectURL ?? URL.createObjectURL)(blob);
  const audio = params.createAudio(objectUrl);
  params.onAudioReady(objectUrl, audio);
  audio.onended = () => {
    if (!params.isCurrent()) return;
    params.onEnded();
  };
  audio.onerror = () => {
    if (!params.isCurrent()) return;
    params.onError();
  };
  params.onPlaying();
  await audio.play();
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

export function stateLabel(state: VoiceState): string {
  switch (state) {
    case "idle":
      return "Standby";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting…";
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

const GENERIC_AGENT_TOKENS = new Set(["voice", "live", "agent", "realtime", "model", "ai", "bot"]);

const GROUP_ADDRESSEE_CUE_RE =
  /\b(everyone|everybody|all of you|all (?:two|three|four|five|six|\d+)|you all|y'all|you guys|guys|folks|team|both of you|you both|all agents|round[\s-]?table|what do you all think)\b/i;

const BOT_DISCUSSION_CUE_RE =
  /\b(discuss|debate|brainstorm|talk to each other|talk amongst yourselves|talk among yourselves|amongst yourselves|among yourselves|with each other|between yourselves|chat with each other|converse with each other|back and forth|go back and forth|play a game|keep talking|keep discussing)\b/i;

const DEFERRED_FOLLOW_UP_CUE_RE =
  /\b(?:i(?:'ll| will)\s+(?:jump in|chime in|follow up|step in|weigh in|pick up|pick that up|go next|go second|go after|dive in|dive into|build on|do the rest)\b|i(?:'ll| will)\s+(?:take|cover|handle|add|tackle|bring in)\b[^.?!]{0,60}\b(?:next|second|after(?:\s+you|\s+that)?|once\s+you(?:'re| are)\s+done)\b|(?:after\s+you|(?:once|when)\s+you(?:'re| are)\s+done|you\s+go\s+first)\b[^.?!]{0,40}\b(?:then\s+)?i(?:'ll| will)\s+(?!leave\b|step\s+back\b|stay\s+quiet\b|sit\s+back\b|pass\b|stop\b|defer\b)[a-z]+|i(?:'m| am)\s+up\s+next\b)/i;

export function hasGroupAddresseeCue(transcript: string): boolean {
  return GROUP_ADDRESSEE_CUE_RE.test(transcript);
}

export function hasBotDiscussionCue(transcript: string): boolean {
  return BOT_DISCUSSION_CUE_RE.test(transcript);
}

export function hasDeferredFollowUpCue(transcript: string): boolean {
  return DEFERRED_FOLLOW_UP_CUE_RE.test(transcript);
}

const UNAMBIGUOUS_EXCLUSION_PREFIX_SOURCE =
  "(?:not\\s+you|shut\\s+up|shut\\s+the\\s+\\w+\\s+up|be\\s+quiet|stay\\s+quiet|stop\\s+(?:talking|speaking|interrupting)|hush|wasn't\\s+talking\\s+to(?:\\s+you)?|was\\s+not\\s+talking\\s+to(?:\\s+you)?|didn't\\s+ask(?:\\s+you)?|did\\s+not\\s+ask(?:\\s+you)?|don't\\s+talk|do\\s+not\\s+talk|don't\\s+speak|do\\s+not\\s+speak)";

const BARE_EXCLUSION_PREFIX_SOURCE = "(?:not|stop|quiet|leave\\s+it)";

const EXCLUSION_SUFFIX_SOURCE =
  "(?:shut\\s+up\\b|shut\\s+the\\s+\\w+\\s+up\\b|be\\s+quiet\\b|stay\\s+quiet\\b|quiet(?=$|[.?!,;])|stop(?:\\s+(?:talking|speaking|interrupting)\\b|(?=$|[.?!,;]))|hush\\b|don't\\s+talk\\b|do\\s+not\\s+talk\\b|don't\\s+speak\\b|do\\s+not\\s+speak\\b|step\\s+back\\b|back\\s+off\\b)";

function buildUniqueAgentTokens(joinedAgents: readonly VoiceAgentSlot[]): Map<string, string[]> {
  const providerCounts = new Map<VoiceProviderId, number>();
  for (const agent of joinedAgents) {
    providerCounts.set(agent.provider, (providerCounts.get(agent.provider) ?? 0) + 1);
  }

  const tokenCounts = new Map<string, number>();
  const rawAgentTokens = new Map<string, string[]>();

  for (const agent of joinedAgents) {
    const tokens = new Set<string>();
    const full = agent.name.trim().toLowerCase();
    if (full.length >= 2) tokens.add(full);
    for (const part of full.split(/\s+/)) {
      if (part.length >= 3 && !GENERIC_AGENT_TOKENS.has(part)) {
        // Do not let a shared provider word inside the display name (e.g. "Grok" in "Grok Eve" / "Grok Rex")
        // cause an ambiguous match when multiple seats share that provider.
        const isAmbiguousProviderToken =
          (part === "grok" && (providerCounts.get("grok") ?? 0) > 1) ||
          (part === "gemini" && (providerCounts.get("gemini") ?? 0) > 1) ||
          ((part === "codex" || part === "chatgpt" || part === "openai") && (providerCounts.get("codex") ?? 0) > 1);
        if (!isAmbiguousProviderToken) {
          tokens.add(part);
        }
      }
    }
    const voice = agent.voice.trim().toLowerCase();
    if (voice.length >= 3) tokens.add(voice);
    if ((providerCounts.get(agent.provider) ?? 0) === 1) {
      tokens.add(agent.provider.toLowerCase());
      if (agent.provider === "codex") {
        tokens.add("chatgpt");
      }
    }
    const list = Array.from(tokens);
    rawAgentTokens.set(agent.id, list);
    for (const tok of list) {
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1);
    }
  }

  const uniqueAgentTokens = new Map<string, string[]>();
  for (const agent of joinedAgents) {
    const list = (rawAgentTokens.get(agent.id) ?? []).filter((tok) => (tokenCounts.get(tok) ?? 0) === 1);
    uniqueAgentTokens.set(agent.id, list);
  }
  return uniqueAgentTokens;
}

/**
 * Finds all joined agents that were explicitly excluded or told to be quiet
 * (for example, "not you, Eve", "Eve, shut up", "Eve, be quiet").
 */
export function findExcludedAgents(
  transcript: string,
  joinedAgents: readonly VoiceAgentSlot[],
): VoiceAgentSlot[] {
  const lower = transcript.toLowerCase();
  if (!lower.trim() || joinedAgents.length === 0) return [];

  const agentTokens = buildUniqueAgentTokens(joinedAgents);
  const excluded: VoiceAgentSlot[] = [];

  for (const agent of joinedAgents) {
    const tokens = agentTokens.get(agent.id) ?? [];
    let isExcluded = false;
    for (const token of tokens) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const prefixRe = new RegExp(
        `\\b${UNAMBIGUOUS_EXCLUSION_PREFIX_SOURCE}(?:\\s*,\\s*|\\s+)\\b${escaped}\\b`,
        "i",
      );
      const barePrefixRe = new RegExp(
        `(?:^|[.?!,;]\\s*)(?:please\\s+)?${BARE_EXCLUSION_PREFIX_SOURCE}(?:\\s*,\\s*|\\s+)\\b${escaped}\\b`,
        "i",
      );
      const suffixRe = new RegExp(
        `\\b${escaped}\\b(?:\\s*,\\s*|\\s+)(?:please\\s+)?${EXCLUSION_SUFFIX_SOURCE}`,
        "i",
      );
      if (prefixRe.test(lower) || barePrefixRe.test(lower) || suffixRe.test(lower)) {
        isExcluded = true;
        break;
      }
    }
    if (isExcluded) {
      excluded.push(agent);
    }
  }

  return excluded;
}

/**
 * Finds all joined agents explicitly mentioned by display name, distinctive name
 * token, voice name, or unique provider name, ordered by first appearance.
 * Negatively mentioned / excluded agents (for example, "not you, Eve" or "Eve, shut up")
 * are omitted.
 * When multiple joined seats share a provider (for example, two Grok seats),
 * the bare provider name is treated as ambiguous and does not match.
 */
export function findMentionedAgents(
  transcript: string,
  joinedAgents: readonly VoiceAgentSlot[],
): VoiceAgentSlot[] {
  const lower = transcript.toLowerCase();
  if (!lower.trim() || joinedAgents.length === 0) return [];

  const excludedIds = new Set(findExcludedAgents(lower, joinedAgents).map((a) => a.id));
  const agentTokens = buildUniqueAgentTokens(joinedAgents);

  const matched: Array<{ agent: VoiceAgentSlot; index: number }> = [];
  for (const agent of joinedAgents) {
    if (excludedIds.has(agent.id)) continue;
    const tokens = agentTokens.get(agent.id) ?? [];
    let earliest = Number.POSITIVE_INFINITY;
    for (const token of tokens) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = new RegExp(`\\b${escaped}\\b`, "i").exec(lower);
      if (m && m.index < earliest) {
        earliest = m.index;
      }
    }
    if (Number.isFinite(earliest)) {
      matched.push({ agent, index: earliest });
    }
  }

  matched.sort((a, b) => a.index - b.index);
  return matched.map((m) => m.agent);
}

export function findMentionedAgent(
  transcript: string,
  joinedAgents: readonly VoiceAgentSlot[],
): VoiceAgentSlot | null {
  return findMentionedAgents(transcript, joinedAgents)[0] ?? null;
}

export interface AddresseeRouteResult {
  kind: "mention" | "group" | "last-speaker" | "default";
  targetIds: string[];
  directOnly: boolean;
  /** True when the user explicitly invited a multi-turn bot-to-bot discussion or debate. */
  discussionMode?: boolean;
}

/**
 * Deterministic multi-agent addressee routing cascade:
 * 1. Explicit agent name/alias mention(s) -> route only to named agent(s), excluding any negatively-mentioned agent(s).
 * 2. Group / discussion cue ("everyone", "all of you", "discuss with each other", etc.) -> queue eligible joined agents.
 * 3. Unaddressed reply -> default to open question owner or last speaker (if not excluded) instead of letting peers jump in.
 * 4. First unaddressed turn with no prior speaker -> default to room order (excluding negatively-mentioned agents).
 */
export function routeAddressees(args: {
  transcript: string;
  joinedAgents: readonly VoiceAgentSlot[];
  lastSpeakerId?: string | null;
  openQuestionOwnerId?: string | null;
}): AddresseeRouteResult {
  const { transcript, joinedAgents, lastSpeakerId, openQuestionOwnerId } = args;
  if (joinedAgents.length === 0) {
    return { kind: "default", targetIds: [], directOnly: true };
  }

  const clean = transcript.trim();
  const excludedIds = clean ? new Set(findExcludedAgents(clean, joinedAgents).map((a) => a.id)) : new Set<string>();
  const eligibleAgents =
    excludedIds.size > 0 ? joinedAgents.filter((a) => !excludedIds.has(a.id)) : joinedAgents;

  if (eligibleAgents.length === 0) {
    return { kind: "mention", targetIds: [], directOnly: true };
  }

  if (joinedAgents.length === 1) {
    return { kind: "default", targetIds: [eligibleAgents[0].id], directOnly: true };
  }

  const isDiscussion = clean ? hasBotDiscussionCue(clean) : false;
  if (clean) {
    const mentioned = findMentionedAgents(clean, joinedAgents);
    if (mentioned.length > 0) {
      return {
        kind: "mention",
        targetIds: mentioned.map((a) => a.id),
        directOnly: !isDiscussion,
        ...(isDiscussion ? { discussionMode: true } : {}),
      };
    }

    if (hasGroupAddresseeCue(clean) || isDiscussion) {
      return {
        kind: "group",
        targetIds: eligibleAgents.map((a) => a.id),
        directOnly: false,
        ...(isDiscussion ? { discussionMode: true } : {}),
      };
    }
  }

  const eligibleIds = new Set(eligibleAgents.map((a) => a.id));
  const preferredOwner =
    (openQuestionOwnerId && eligibleIds.has(openQuestionOwnerId) ? openQuestionOwnerId : null) ??
    (lastSpeakerId && eligibleIds.has(lastSpeakerId) ? lastSpeakerId : null);

  if (preferredOwner) {
    return {
      kind: "last-speaker",
      targetIds: [preferredOwner],
      directOnly: true,
    };
  }

  return {
    kind: "default",
    targetIds: eligibleAgents.map((a) => a.id),
    directOnly: excludedIds.size > 0 && eligibleAgents.length === 1,
  };
}

export const AUTO_SCROLL_THRESHOLD_PX = 80;
export const CHAT_FEED_PIN_THRESHOLD_PX = 48;

export interface FeedScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export function isNearFeedBottom(
  metrics: FeedScrollMetrics,
  thresholdPx = AUTO_SCROLL_THRESHOLD_PX,
): boolean {
  const distanceFromBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distanceFromBottom <= thresholdPx;
}

export function isFeedScrollable(
  metrics: Pick<FeedScrollMetrics, "scrollHeight" | "clientHeight">,
): boolean {
  return metrics.scrollHeight > metrics.clientHeight + 1;
}

export interface FeedAutoScrollController {
  isPinnedToBottom: () => boolean;
  onWheel: (deltaY: number, isScrollable?: boolean) => boolean;
  onTouchStart: (clientY: number) => void;
  onTouchMove: (clientY: number, isScrollable?: boolean) => boolean;
  onTouchEnd: () => void;
  onScroll: (metrics: FeedScrollMetrics) => boolean;
  shouldAutoScroll: () => boolean;
  noteProgrammaticScroll: (scrollTop: number) => void;
  startJumpToLatest: () => boolean;
  reset: () => boolean;
}

/**
 * Tracks whether the voice chat feed is pinned to the bottom.
 * Immediately unpins on any upward scroll intent (wheel up, touch drag down,
 * or scrollTop decreasing while away from the bottom) so live streaming chunks
 * never yank the user back down.
 * Re-pins only when the user actively scrolls back within `thresholdPx` of the
 * bottom, triggers "Jump to latest", or resets an empty feed.
 */
export function createFeedAutoScrollController(
  thresholdPx = CHAT_FEED_PIN_THRESHOLD_PX,
): FeedAutoScrollController {
  let pinned = true;
  let jumpingToLatest = false;
  let lastScrollTop = 0;
  let touchAnchorY: number | null = null;

  return {
    isPinnedToBottom: () => pinned,
    onWheel: (deltaY: number, isScrollable = true) => {
      if (isScrollable && deltaY < 0) {
        pinned = false;
        jumpingToLatest = false;
      }
      return pinned;
    },
    onTouchStart: (clientY: number) => {
      touchAnchorY = clientY;
    },
    onTouchMove: (clientY: number, isScrollable = true) => {
      if (!isScrollable) {
        return pinned;
      }
      if (touchAnchorY === null) {
        touchAnchorY = clientY;
        return pinned;
      }
      if (clientY < touchAnchorY) {
        // Finger moved upward (scrolling content downward); move anchor upward.
        touchAnchorY = clientY;
        return pinned;
      }
      if (clientY > touchAnchorY + 2) {
        // Dragging finger down scrolls content upward.
        pinned = false;
        jumpingToLatest = false;
      }
      return pinned;
    },
    onTouchEnd: () => {
      touchAnchorY = null;
    },
    onScroll: (metrics: FeedScrollMetrics) => {
      const distanceFromBottom = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
      const movedUp = metrics.scrollTop < lastScrollTop - 1;
      const movedDown = metrics.scrollTop > lastScrollTop + 1;
      lastScrollTop = metrics.scrollTop;

      if (movedUp && distanceFromBottom > 1) {
        pinned = false;
        jumpingToLatest = false;
        return pinned;
      }

      const nearBottom = distanceFromBottom <= thresholdPx;
      if (nearBottom) {
        if (pinned || jumpingToLatest || movedDown) {
          pinned = true;
          jumpingToLatest = false;
        }
        return pinned;
      }

      if (jumpingToLatest) {
        return pinned;
      }

      pinned = false;
      return pinned;
    },
    shouldAutoScroll: () => pinned,
    noteProgrammaticScroll: (scrollTop: number) => {
      lastScrollTop = scrollTop;
    },
    startJumpToLatest: () => {
      pinned = true;
      jumpingToLatest = true;
      return pinned;
    },
    reset: () => {
      pinned = true;
      jumpingToLatest = false;
      lastScrollTop = 0;
      touchAnchorY = null;
      return pinned;
    },
  };
}

export interface UserTranscriptSpeakerMeta {
  speakerId?: string;
  speakerLabel?: string;
  speakerColor?: string;
  uiSurface?: A2UISurface;
}

/**
 * Upserts a single user transcript bubble per active spoken user turn.
 * Updates the existing turn item in place when multiple providers refine
 * the same spoken turn instead of appending duplicate bubbles, while
 * keeping speaker colour and label metadata intact.
 */
export function upsertUserTranscriptItem(
  items: readonly VoiceTranscriptItem[],
  turnId: string,
  text: string,
  createdAtOrMeta?: string | ({ createdAt?: string } & UserTranscriptSpeakerMeta),
): VoiceTranscriptItem[] {
  const clean = text.trim();
  if (!clean) return [...items];
  const createdAt = typeof createdAtOrMeta === "string" ? createdAtOrMeta : createdAtOrMeta?.createdAt;
  const speaker = typeof createdAtOrMeta === "object" && createdAtOrMeta !== null ? createdAtOrMeta : undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].role === "user" && items[i].id === turnId) {
      const existing = items[i];
      const nextSpeakerId = speaker?.speakerId ?? existing.speakerId;
      const nextSpeakerLabel = speaker?.speakerLabel ?? existing.speakerLabel;
      const nextSpeakerColor = speaker?.speakerColor ?? existing.speakerColor;
      if (
        existing.text === clean &&
        existing.speakerId === nextSpeakerId &&
        existing.speakerLabel === nextSpeakerLabel &&
        existing.speakerColor === nextSpeakerColor
      ) {
        return [...items];
      }
      const next = [...items];
      next[i] = {
        ...existing,
        text: clean,
        ...(nextSpeakerId !== undefined ? { speakerId: nextSpeakerId } : {}),
        ...(nextSpeakerLabel !== undefined ? { speakerLabel: nextSpeakerLabel } : {}),
        ...(nextSpeakerColor !== undefined ? { speakerColor: nextSpeakerColor } : {}),
      };
      return next;
    }
  }
  return [
    ...items,
    {
      id: turnId,
      role: "user",
      text: clean,
      createdAt: createdAt ?? new Date().toISOString(),
      ...(speaker?.speakerId !== undefined ? { speakerId: speaker.speakerId } : {}),
      ...(speaker?.speakerLabel !== undefined ? { speakerLabel: speaker.speakerLabel } : {}),
      ...(speaker?.speakerColor !== undefined ? { speakerColor: speaker.speakerColor } : {}),
    },
  ];
}

export function buildThreadContextPrompt(args: {
  activeAgent: VoiceAgentSlot;
  allAgents: readonly VoiceAgentSlot[];
  roomMode?: RoomMode;
  thread?: VoiceT3ThreadSummary | null;
  t3Messages: readonly VoiceT3Message[];
  voiceTranscript: readonly VoiceTranscriptItem[];
  canonicalTurns?: readonly CanonicalRoomTurn[];
}): string {
  const peers = args.allAgents.filter((a) => a.id !== args.activeAgent.id);
  const peerNames = peers.map(
    (p) => `${p.name} (seat ${p.id}, ${providerFamilyLabel(p.provider)}, ${p.model}, voice ${p.voice})`,
  );
  const peerSummary = peerNames.length > 0 ? peerNames.join(", ") : "none (only you and the user)";
  const rosterEntries = (args.allAgents.length > 0 ? args.allAgents : [args.activeAgent]).map((seat) => {
    const tag = seat.id === args.activeAgent.id ? " [you]" : "";
    return `- ${seat.name}${tag}: seatId=${seat.id}, provider=${providerFamilyLabel(seat.provider)}, model=${seat.model}, voice=${seat.voice}`;
  });
  const customPrompt = args.activeAgent.customPrompt?.trim() ?? "";

  const lines: string[] = [
    "=== STARTING CONTEXT ===",
    `Name: ${args.activeAgent.name}`,
    `Seat ID: ${args.activeAgent.id}`,
    `Provider: ${providerFamilyLabel(args.activeAgent.provider)}`,
    `Model: ${args.activeAgent.model}`,
    `Voice: ${args.activeAgent.voice}`,
    "Room roster:",
    ...rosterEntries,
    "Baseline capability rule: Agents running on the same model share identical baseline capabilities. Only provider/model baselines and the user's custom prompt differ between seats.",
    ...(customPrompt ? [`User custom prompt for ${args.activeAgent.name}:`, customPrompt] : []),
    "=== ROOM RULES ===",
    `Your name in this room is ${args.activeAgent.name}. Always identify yourself as ${args.activeAgent.name} (never call yourself Antigravity, ChatGPT, or another default name). Other participants in this room: ${peerSummary}.`,
    `You are "${args.activeAgent.name}" in a live group voice call inside an AIS Console voice room with the user${
      peers.length > 0 ? ` and ${peers.length === 1 ? "another voice agent" : "other named voice agents"}` : ""
    }.`,
    "Collaborate naturally to push forward whatever the user is asking, questioning, or trying to accomplish. The user is the room host and primary focus, so yield immediately whenever the user speaks or redirects.",
    "Keep spoken replies crisp, natural, and concise so everyone in the call can interject freely unless the user asks for deep detail.",
    "You have read-only T3 Code tools (list_projects, list_threads, read_thread) to inspect projects and threads when helpful.",
    "You also have write tools (create_thread, send_to_thread), but you must NEVER call send_to_thread or create_thread unless the user explicitly asks you to send, create, or run it.",
    "When creating a T3 thread, pass the project or repo name directly to create_thread or call list_projects first; omit projectId to create a thread with no project attached; never ask the user for a raw project ID.",
    'You have live web tools (web_search with categories "general", "news", or "images", and web_fetch to read full public articles). You CAN search for images using web_search with categories="images" and display clickable links and inline image galleries in the chat feed using render_ui ("links" and "images" components).',
    'NEVER spell out URLs aloud (never say "dot com slash" or "question mark q equals"). Always send clickable links and image cards via render_ui and mention only the title or source name briefly in speech.',
  ];

  const systemPrompt = args.activeAgent.systemPrompt?.trim();
  if (systemPrompt) {
    lines.push(`Agent system instructions:\n${systemPrompt}`);
  }

  if (peers.length > 0) {
    lines.push(`Other named agents currently in this same room: ${peerNames.join(", ")}.`);
    lines.push(
      "Bot-to-bot conversation is supported and encouraged when the user asks you to discuss, debate, brainstorm, or play a game together. You CAN address and converse directly with the other named agents by name (for example, 'Rex, what do you think?'). Never refuse to speak with another agent when the user invites a group discussion.",
    );
    lines.push(
      "Messages prefixed with [Turn #N · Speaker]: come from the canonical ordered room log. If a turn says (interrupted by ...), only the quoted prefix was heard; never reference unspoken text.",
    );
    if (args.roomMode === "round-table") {
      lines.push(
        "Room mode is Round-table: add concise, complementary value to help the user, then yield the floor so the user or another agent can speak.",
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

  if (args.canonicalTurns && args.canonicalTurns.length > 0) {
    lines.push(buildRoomCheckpointBlock(args.canonicalTurns, 16));
  } else {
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
  }

  return lines.join("\n");
}

/**
 * Resolves the explicitly user-selected T3 thread ID.
 * Never auto-selects the first available thread when no thread was chosen.
 */
export function resolveSelectedThreadId(
  selectedThreadId: string | undefined,
  threads: readonly { id: string }[],
): string {
  const trimmed = selectedThreadId?.trim() ?? "";
  if (!trimmed) return "";
  if (threads.length === 0) return trimmed;
  return threads.some((th) => th.id === trimmed) ? trimmed : "";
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

/**
 * Builds the `agent-peer/1` `agent.hello` payload sent to Claude Voice after
 * WebRTC `media_answer` to pass room instructions and recent conversation turns.
 */
export function buildClaudeAgentHello(
  instructions?: string,
  recentTurns?: readonly { speakerName?: string; text?: string }[],
): Record<string, unknown> {
  const trimmedInstructions = typeof instructions === "string" ? instructions.trim() : "";
  const handoverLines = (recentTurns ?? [])
    .map((turn) => {
      const text = typeof turn?.text === "string" ? turn.text.trim() : "";
      if (!text) return "";
      const speaker =
        typeof turn?.speakerName === "string" && turn.speakerName.trim()
          ? turn.speakerName.trim()
          : "Speaker";
      return `${speaker}: ${text}`;
    })
    .filter((line) => line.length > 0);
  const handover = handoverLines.length > 0 ? handoverLines.join("\n") : undefined;
  const data: Record<string, unknown> = {
    type: "agent.hello",
    protocol: "agent-peer/1",
    features: ["tasks", "turns", "status"],
  };
  if (trimmedInstructions) data.note = trimmedInstructions;
  if (handover) data.handover = handover;
  return {
    type: "agent_peer",
    data,
  };
}

function firstNonEmptyString(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return "";
}

/**
 * Formats a Claude Voice WebSocket `error` frame into a user-facing error message,
 * inspecting top-level fields, `msg.error`, and nested `msg.data` (e.g. `error_fatal`
 * frames carrying `data.error_code` and `data.display_message`).
 */
export function formatClaudeVoiceError(msg: Record<string, unknown>): string {
  const nested =
    msg.error && typeof msg.error === "object" && !Array.isArray(msg.error)
      ? (msg.error as Record<string, unknown>)
      : undefined;
  const data =
    msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
      ? (msg.data as Record<string, unknown>)
      : undefined;

  const code = firstNonEmptyString(
    msg.code,
    msg.error_code,
    nested?.code,
    nested?.error_code,
    data?.error_code,
    data?.code,
    msg.reason,
    nested?.reason,
    data?.reason,
  ).toLowerCase();

  const detail = firstNonEmptyString(
    msg.display_message,
    msg.message,
    nested?.display_message,
    nested?.message,
    data?.display_message,
    data?.message,
    data?.detail,
    msg.detail,
    msg.error,
  );

  if (code === "bad_credential" || detail.toLowerCase().includes("user:voice")) {
    return detail
      ? `Claude Voice authentication failed (${detail}). Ensure your Claude account has the user:voice OAuth scope.`
      : "Claude Voice authentication failed. Ensure your Claude account has the user:voice OAuth scope (run /login in Claude Code if needed).";
  }
  if (code === "allow_voice_call" || detail.toLowerCase().includes("allow_voice_call")) {
    return detail
      ? `Claude Voice is disabled by organization policy (${detail}).`
      : "Claude Voice calls are disabled by your organization policy (allow_voice_call).";
  }
  if (code === "voice_unavailable") {
    return detail
      ? `Claude Voice is unavailable: ${detail}`
      : "Claude Voice is currently unavailable for this account or organization policy.";
  }
  if (code === "offer_refused") {
    return detail
      ? `Claude Voice refused the WebRTC media offer: ${detail}`
      : "Claude Voice refused the WebRTC media offer. Check network connectivity and retry.";
  }
  if (detail && code) return `Claude Voice error (${code}): ${detail}`;
  if (detail) return `Claude Voice error: ${detail}`;
  if (code) return `Claude Voice error: ${code}`;
  return "Claude Voice session error";
}
