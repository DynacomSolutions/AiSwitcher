import { accessSync, constants } from "node:fs";
import { skipJsonWhitespace } from "./model-scan.ts";
import type { GatewayMetrics } from "./metrics.ts";
import { SUBQ_BASE } from "./providers/subq.ts";
import { GATEWAY_PROVIDERS, type ApiStyle, type GatewayProvider } from "./types.ts";

/**
 * Universal gateway-level automated compaction middleware.
 *
 * Works across every provider routed through AIS Gateway:
 * - Anthropic Messages (`messages`, `system`, `tools`)
 * - OpenAI Chat Completions (`messages`, `tools`/`functions`)
 * - OpenAI / Codex Responses (`input`, `instructions`, `tools`)
 * - Gemini public (`contents`, `systemInstruction`, `tools`) and Code Assist (`request.contents`, ...)
 *
 * Execution order when a buffered inference payload exceeds `triggerTokens`:
 * 1. Preferred: shell out to the native Rust binary (`/usr/local/bin/choice-hook compact`) when present.
 * 2. Fallback: in-process `/v1/systemone` summarisation (SubQ Snap 384k primary, Jev 32k secondary).
 *
 * Safety invariants:
 * - Gated off by default (`AIS_GATEWAY_COMPACTION_ENABLED=false`); toggleable globally or per app.
 * - Preserves system instructions, tool definitions, recent turns, and tool-call/tool-result pairs.
 * - Strictly fails open on any error, timeout, validation failure, or missing backend: the original
 *   request bytes proceed upstream untouched.
 */

export const COMPACTION_DEFAULT_TRIGGER_TOKENS = 200_000;
export const COMPACTION_DEFAULT_TARGET_TOKENS = 120_000;
export const COMPACTION_DEFAULT_PRESERVE_RECENT = 6;
export const COMPACTION_DEFAULT_CHOICE_HOOK_BIN = "/usr/local/bin/choice-hook";
export const COMPACTION_DEFAULT_CHOICE_HOOK_TIMEOUT_MS = 8_000;
export const COMPACTION_DEFAULT_SYSTEMONE_URL = `${SUBQ_BASE}/systemone`;
export const COMPACTION_DEFAULT_SYSTEMONE_MODEL = "subq-snap-latest";
export const COMPACTION_DEFAULT_JEV_MODEL = "jev";
export const COMPACTION_DEFAULT_SYSTEMONE_TIMEOUT_MS = 12_000;

/** Safe prompt budgets for the two `/v1/systemone` tiers (leaving headroom for instructions and summary output). */
export const COMPACTION_SUBQ_SNAP_INPUT_BUDGET_TOKENS = 340_000;
export const COMPACTION_JEV_INPUT_BUDGET_TOKENS = 26_000;

export const COMPACTION_TRIGGERS = ["threshold", "header", "other"] as const;
export type CompactionTrigger = (typeof COMPACTION_TRIGGERS)[number];

export const COMPACTION_OUTCOMES = ["compacted", "skipped", "timeout", "error", "fail_open"] as const;
export type CompactionOutcome = (typeof COMPACTION_OUTCOMES)[number];

export const COMPACTION_ROLES = ["main", "subagent", "one_shot", "unknown"] as const;
export type CompactionRole = (typeof COMPACTION_ROLES)[number];

export const COMPACTION_MODEL_FAMILIES = [
  "opus",
  "sonnet",
  "haiku",
  "claude",
  "gpt-6",
  "gpt-5",
  "gpt-4",
  "o1",
  "o3",
  "o4",
  "codex",
  "gpt",
  "gemini-4",
  "gemini-3",
  "gemini-2.5",
  "gemini",
  "grok",
  "kimi",
  "glm",
  "subq-savant",
  "subq-snap",
  "subq",
  "qwen",
  "deepseek",
  "llama",
  "other",
  "unknown",
] as const;
export type CompactionModelFamily = (typeof COMPACTION_MODEL_FAMILIES)[number];

export type CompactionFormat =
  | "anthropic-messages"
  | "openai-chat"
  | "openai-responses"
  | "gemini-contents"
  | "gemini-codeassist";

export type CompactionEngine = "choice-hook" | "systemone-snap" | "systemone-jev" | "none";

export interface CompactionPolicy {
  triggerTokens: number;
  targetTokens: number;
  preserveRecentMessages: number;
}

export interface CompactionAppOverride extends Partial<CompactionPolicy> {
  enabled?: boolean;
}

export interface CompactionConfig extends CompactionPolicy {
  enabled: boolean;
  /** Optional allowlist of gateway app names. */
  apps?: ReadonlySet<string>;
  /** Optional denylist of gateway app names that never compact. */
  excludedApps?: ReadonlySet<string>;
  /** Optional allowlist of gateway providers. Empty/absent means every provider. */
  providers?: ReadonlySet<GatewayProvider>;
  /** Optional per-app overrides (thresholds or explicit enabled flag). */
  appOverrides?: Readonly<Record<string, CompactionAppOverride>>;
  /** Native Rust binary path (default `/usr/local/bin/choice-hook`). */
  choiceHookBin: string;
  /** Max wait in ms for `choice-hook compact`. */
  choiceHookTimeoutMs: number;
  /** Primary `/v1/systemone` URL (SubQ Snap 384k). */
  systemoneUrl: string;
  /** Optional explicit API key for primary `/v1/systemone`. */
  systemoneApiKey?: string;
  /** Primary `/v1/systemone` model (default `subq-snap-latest`). */
  systemoneModel: string;
  /** True when `systemoneUrl` was explicitly configured (permits keyless cluster-internal endpoints). */
  systemoneUrlExplicit?: boolean;
  /** Optional secondary `/v1/systemone` URL (Jev 32k fallback). */
  jevUrl?: string;
  /** Optional API key for Jev 32k fallback. */
  jevApiKey?: string;
  /** Secondary model name for Jev 32k fallback (default `jev`). */
  jevModel: string;
  /** Max wait in ms for each `/v1/systemone` HTTP call. */
  systemoneTimeoutMs: number;
}

export interface ChoiceHookExecInput {
  bin: string;
  args: string[];
  stdin: Uint8Array;
  timeoutMs: number;
  maxStdoutBytes: number;
  signal?: AbortSignal;
}

export interface ChoiceHookExecOutput {
  ok: boolean;
  exitCode: number | null;
  stdout: Uint8Array;
  timedOut?: boolean;
  error?: string;
}

export interface CompactionDeps {
  fetch?: typeof fetch;
  metrics?: Pick<GatewayMetrics, "compaction">;
  log?: (line: string) => void;
  /** Resolves a SubQ API key from the gateway's credential store when no static key is configured. */
  resolveSubqApiKey?: () => Promise<string | undefined>;
  /** Tests: override binary existence check. */
  binaryExists?: (path: string) => boolean;
  /** Tests: override subprocess runner for `choice-hook compact`. */
  execChoiceHook?: (input: ChoiceHookExecInput) => Promise<ChoiceHookExecOutput>;
}

export interface CompactionRequest {
  app: string;
  provider: GatewayProvider;
  style: ApiStyle;
  rest: string;
  headers: Headers;
  bytes: Uint8Array;
  model?: string;
  sessionKey?: string;
  signal?: AbortSignal;
}

export interface CompactionResult {
  bytes: Uint8Array;
  compacted: boolean;
  triggered: boolean;
  outcome?: CompactionOutcome;
  trigger?: CompactionTrigger;
  engine?: CompactionEngine;
  format?: CompactionFormat;
  role?: CompactionRole;
  modelFamily?: CompactionModelFamily;
  tokensBefore?: number;
  tokensAfter?: number;
  tokensFreed?: number;
  reason?: string;
}

type JsonObject = Record<string, unknown>;

const TRUE_VALUES = new Set(["1", "true", "on", "yes"]);
const FALSE_VALUES = new Set(["0", "false", "off", "no"]);
const PROVIDER_SET: ReadonlySet<string> = new Set(GATEWAY_PROVIDERS);
const SUMMARY_PREFIX = "[Compacted earlier conversation context]\n\n";
const ACK_TEXT = "Understood. Continuing with the compacted context.";
const MAX_ESTIMATE_DEPTH = 32;
const MEDIA_TOKEN_ESTIMATE = 1_600;
const SKIP_PATH_PATTERN = /\/(?:systemone|compact|embeddings|count_tokens|tokenize-text)(?:\/|$)|:countTokens(?:$|\?)/i;

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function csvSet(raw: string | undefined): Set<string> | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  const items = trimmed
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? new Set(items) : undefined;
}

function parseAppOverrides(raw: string | undefined): Record<string, CompactionAppOverride> | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isJsonObject(parsed)) return undefined;
    const out: Record<string, CompactionAppOverride> = {};
    for (const [app, val] of Object.entries(parsed)) {
      if (!app || !isJsonObject(val)) continue;
      const entry: CompactionAppOverride = {};
      if (typeof val.enabled === "boolean") entry.enabled = val.enabled;
      if (typeof val.triggerTokens === "number" && Number.isFinite(val.triggerTokens) && val.triggerTokens > 0) {
        entry.triggerTokens = Math.floor(val.triggerTokens);
      }
      if (typeof val.targetTokens === "number" && Number.isFinite(val.targetTokens) && val.targetTokens > 0) {
        entry.targetTokens = Math.floor(val.targetTokens);
      }
      if (
        typeof val.preserveRecentMessages === "number" &&
        Number.isFinite(val.preserveRecentMessages) &&
        val.preserveRecentMessages >= 0
      ) {
        entry.preserveRecentMessages = Math.floor(val.preserveRecentMessages);
      }
      if (Object.keys(entry).length > 0) out[app] = entry;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads gateway compaction settings from the environment.
 * Off by default (`AIS_GATEWAY_COMPACTION_ENABLED` unset or false).
 * Setting `AIS_GATEWAY_COMPACTION_APPS` without an explicit `AIS_GATEWAY_COMPACTION_ENABLED=false`
 * enables compaction only for those named apps for safe per-app rollout.
 */
export function compactionConfigFromEnv(env: Record<string, string | undefined> = process.env): CompactionConfig {
  const rawEnabled = (env.AIS_GATEWAY_COMPACTION_ENABLED ?? "").trim().toLowerCase();
  const apps = csvSet(env.AIS_GATEWAY_COMPACTION_APPS);
  const excludedApps = csvSet(env.AIS_GATEWAY_COMPACTION_EXCLUDE_APPS);
  const rawProviders = csvSet(env.AIS_GATEWAY_COMPACTION_PROVIDERS);
  let providers: Set<GatewayProvider> | undefined;
  if (rawProviders) {
    providers = new Set<GatewayProvider>();
    for (const p of rawProviders) {
      const lower = p.toLowerCase();
      if (PROVIDER_SET.has(lower)) providers.add(lower as GatewayProvider);
    }
    if (providers.size === 0) providers = undefined;
  }

  let enabled = false;
  if (TRUE_VALUES.has(rawEnabled)) {
    enabled = true;
  } else if (FALSE_VALUES.has(rawEnabled)) {
    enabled = false;
  } else if (apps && apps.size > 0) {
    enabled = true;
  }

  const triggerTokens = positiveInt(env.AIS_GATEWAY_COMPACTION_TRIGGER_TOKENS, COMPACTION_DEFAULT_TRIGGER_TOKENS);
  const rawTarget = positiveInt(env.AIS_GATEWAY_COMPACTION_TARGET_TOKENS, COMPACTION_DEFAULT_TARGET_TOKENS);
  const targetTokens = rawTarget < triggerTokens ? rawTarget : Math.max(1, Math.floor(triggerTokens * 0.6));
  const preserveRecentMessages = nonNegativeInt(
    env.AIS_GATEWAY_COMPACTION_PRESERVE_RECENT,
    COMPACTION_DEFAULT_PRESERVE_RECENT,
  );

  const explicitSystemoneUrl = env.AIS_GATEWAY_COMPACTION_SYSTEMONE_URL?.trim();
  const systemoneApiKey = env.AIS_GATEWAY_COMPACTION_SYSTEMONE_API_KEY?.trim();
  const jevUrl = env.AIS_GATEWAY_COMPACTION_JEV_URL?.trim();
  const jevApiKey = env.AIS_GATEWAY_COMPACTION_JEV_API_KEY?.trim();
  const appOverrides = parseAppOverrides(env.AIS_GATEWAY_COMPACTION_APP_OVERRIDES);

  return {
    enabled,
    ...(apps ? { apps } : {}),
    ...(excludedApps ? { excludedApps } : {}),
    ...(providers ? { providers } : {}),
    ...(appOverrides ? { appOverrides } : {}),
    triggerTokens,
    targetTokens,
    preserveRecentMessages,
    choiceHookBin: env.AIS_GATEWAY_COMPACTION_CHOICE_HOOK_BIN?.trim() || COMPACTION_DEFAULT_CHOICE_HOOK_BIN,
    choiceHookTimeoutMs: positiveInt(
      env.AIS_GATEWAY_COMPACTION_CHOICE_HOOK_TIMEOUT_MS,
      COMPACTION_DEFAULT_CHOICE_HOOK_TIMEOUT_MS,
    ),
    systemoneUrl: explicitSystemoneUrl || COMPACTION_DEFAULT_SYSTEMONE_URL,
    ...(explicitSystemoneUrl ? { systemoneUrlExplicit: true } : {}),
    ...(systemoneApiKey ? { systemoneApiKey } : {}),
    systemoneModel: env.AIS_GATEWAY_COMPACTION_SYSTEMONE_MODEL?.trim() || COMPACTION_DEFAULT_SYSTEMONE_MODEL,
    ...(jevUrl ? { jevUrl } : {}),
    ...(jevApiKey ? { jevApiKey } : {}),
    jevModel: env.AIS_GATEWAY_COMPACTION_JEV_MODEL?.trim() || COMPACTION_DEFAULT_JEV_MODEL,
    systemoneTimeoutMs: positiveInt(
      env.AIS_GATEWAY_COMPACTION_SYSTEMONE_TIMEOUT_MS,
      COMPACTION_DEFAULT_SYSTEMONE_TIMEOUT_MS,
    ),
  };
}

/** Resolves whether compaction is active for one `(app, provider)` pair and its effective thresholds. */
export function resolveCompactionPolicy(
  config: CompactionConfig,
  app: string,
  provider: GatewayProvider,
): CompactionPolicy | undefined {
  if (config.excludedApps?.has(app)) return undefined;
  const override = config.appOverrides?.[app];
  if (override?.enabled === false) return undefined;

  let active = config.enabled;
  if (override?.enabled === true) {
    active = true;
  } else {
    if (!active) return undefined;
    if (config.apps && config.apps.size > 0 && !config.apps.has(app)) return undefined;
    if (config.providers && config.providers.size > 0 && !config.providers.has(provider)) return undefined;
  }

  const triggerTokens = override?.triggerTokens ?? config.triggerTokens;
  const rawTarget = override?.targetTokens ?? config.targetTokens;
  const targetTokens = rawTarget < triggerTokens ? rawTarget : Math.max(1, Math.floor(triggerTokens * 0.6));
  const preserveRecentMessages = override?.preserveRecentMessages ?? config.preserveRecentMessages;
  return { triggerTokens, targetTokens, preserveRecentMessages };
}

/** Bounded model-family classifier for Prometheus labels. */
export function modelFamilyOf(model: string | undefined, provider?: GatewayProvider): CompactionModelFamily {
  const m = (model ?? "").trim().toLowerCase();
  if (m) {
    if (m.includes("opus")) return "opus";
    if (m.includes("sonnet")) return "sonnet";
    if (m.includes("haiku")) return "haiku";
    if (m.includes("claude")) return "claude";
    if (m.includes("gpt-6")) return "gpt-6";
    if (m.includes("gpt-5")) return "gpt-5";
    if (m.includes("gpt-4")) return "gpt-4";
    if (/(?:^|[-_/])o4(?:[-_.]|$)/.test(m)) return "o4";
    if (/(?:^|[-_/])o3(?:[-_.]|$)/.test(m)) return "o3";
    if (/(?:^|[-_/])o1(?:[-_.]|$)/.test(m)) return "o1";
    if (m.includes("codex")) return "codex";
    if (m.includes("gpt")) return "gpt";
    if (m.includes("gemini-4")) return "gemini-4";
    if (m.includes("gemini-3")) return "gemini-3";
    if (m.includes("gemini-2.5") || m.includes("gemini-2-5")) return "gemini-2.5";
    if (m.includes("gemini")) return "gemini";
    if (m.includes("grok")) return "grok";
    if (m.includes("kimi") || m.includes("moonshot")) return "kimi";
    if (m.includes("glm")) return "glm";
    if (m.includes("savant")) return "subq-savant";
    if (m.includes("snap")) return "subq-snap";
    if (m.includes("subq")) return "subq";
    if (m.includes("qwen")) return "qwen";
    if (m.includes("deepseek")) return "deepseek";
    if (m.includes("llama")) return "llama";
    return "other";
  }
  switch (provider) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "gemini":
      return "gemini";
    case "grok":
    case "grokbuild":
      return "grok";
    case "kimi":
      return "kimi";
    case "zai":
      return "glm";
    case "subq":
      return "subq";
    default:
      return "unknown";
  }
}

/** Classifies the caller role (`main`, `subagent`, `one_shot`, `unknown`) from headers, app name, and turn shape. */
export function detectCompactionRole(
  headers: Headers,
  app: string,
  sessionKey: string | undefined,
  turnCount: number,
): CompactionRole {
  const roleHeaders = ["x-ais-role", "x-agent-role", "x-t3-role", "x-t3-thread-role"];
  for (const h of roleHeaders) {
    const val = headers.get(h)?.trim().toLowerCase();
    if (!val) continue;
    if (val === "subagent" || val === "sub-agent" || val === "sub_agent" || val === "child" || val === "worker") {
      return "subagent";
    }
    if (val === "one-shot" || val === "one_shot" || val === "oneshot") {
      return "one_shot";
    }
    if (val === "main" || val === "primary" || val === "coordinator" || val === "root") {
      return "main";
    }
  }
  for (const flag of ["x-claude-code-subagent", "x-subagent"]) {
    const val = headers.get(flag)?.trim().toLowerCase();
    if (val && TRUE_VALUES.has(val)) return "subagent";
  }
  const lowerApp = app.toLowerCase();
  if (lowerApp.includes("subagent")) return "subagent";
  if (lowerApp.includes("oneshot") || lowerApp.includes("one-shot")) return "one_shot";
  if (!sessionKey && turnCount <= 1) return "one_shot";
  return "main";
}

/** Detects which conversational payload format a JSON request body uses. */
export function detectPayloadFormat(root: JsonObject, style: ApiStyle, rest: string): CompactionFormat | undefined {
  if (style === "gemini" && isJsonObject(root.request) && Array.isArray(root.request.contents)) {
    return "gemini-codeassist";
  }
  if (Array.isArray(root.contents) && (style === "gemini" || /generateContent/i.test(rest))) {
    return "gemini-contents";
  }
  if (isJsonObject(root.request) && Array.isArray(root.request.contents) && /generateContent/i.test(rest)) {
    return "gemini-codeassist";
  }
  if (Array.isArray(root.input) && (style === "openai" || /\/responses(?:\/|$)/.test(rest))) {
    return "openai-responses";
  }
  if (Array.isArray(root.messages) && (style === "anthropic" || /\/messages(?:\/|$)/.test(rest))) {
    return "anthropic-messages";
  }
  if (Array.isArray(root.messages) && (style === "openai" || /\/chat\/completions(?:\/|$)/.test(rest))) {
    return "openai-chat";
  }
  if (Array.isArray(root.input)) return "openai-responses";
  if (Array.isArray(root.messages)) return style === "anthropic" ? "anthropic-messages" : "openai-chat";
  return undefined;
}

/**
 * Fast tokenizer-free token estimator for plain text.
 * Runs in O(n) with zero allocations, weighting ASCII prose (~4 chars/token),
 * dense code/JSON punctuation (~2.5 chars/token), and non-ASCII/CJK (~1.5 chars/token).
 */
export function estimateTextTokens(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  if (len > 256 && text.startsWith("data:") && text.includes(";base64,")) {
    return MEDIA_TOKEN_ESTIMATE;
  }
  let normal = 0;
  let punct = 0;
  let nonAscii = 0;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code > 127) {
      nonAscii++;
    } else if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 32 ||
      code === 10 ||
      code === 9 ||
      code === 13
    ) {
      normal++;
    } else {
      punct++;
    }
  }
  return Math.ceil(normal * 0.25 + punct * 0.4 + nonAscii * 0.65);
}

/** Fast tokenizer-free estimator over arbitrary parsed JSON values without re-serialising. */
export function estimateValueTokens(value: unknown, depth = 0, parentKey?: string): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") {
    if (parentKey === "data" && value.length > 512) return MEDIA_TOKEN_ESTIMATE;
    return estimateTextTokens(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return 1;
  if (depth >= MAX_ESTIMATE_DEPTH) return 8;
  if (Array.isArray(value)) {
    let total = 2;
    for (let i = 0; i < value.length; i++) {
      total += estimateValueTokens(value[i], depth + 1);
    }
    return total;
  }
  if (typeof value === "object") {
    const obj = value as JsonObject;
    // Inline media blocks (Anthropic image/document base64, Gemini inlineData) cost a bounded media budget.
    if (obj.type === "base64" && typeof obj.data === "string" && obj.data.length > 512) {
      return MEDIA_TOKEN_ESTIMATE;
    }
    let total = 3;
    for (const [k, v] of Object.entries(obj)) {
      total += 1 + estimateValueTokens(v, depth + 1, k);
    }
    return total;
  }
  return 0;
}

function getConversationContainer(root: JsonObject, format: CompactionFormat): { container: JsonObject; key: "messages" | "input" | "contents"; items: unknown[] } {
  if (format === "gemini-codeassist") {
    const req = root.request as JsonObject;
    return { container: req, key: "contents", items: req.contents as unknown[] };
  }
  if (format === "gemini-contents") {
    return { container: root, key: "contents", items: root.contents as unknown[] };
  }
  if (format === "openai-responses") {
    return { container: root, key: "input", items: root.input as unknown[] };
  }
  return { container: root, key: "messages", items: root.messages as unknown[] };
}

function isSystemMessage(item: unknown, format: CompactionFormat): boolean {
  if (!isJsonObject(item)) return false;
  if (format === "openai-chat" || format === "openai-responses") {
    const role = item.role;
    return role === "system" || role === "developer";
  }
  return false;
}

/** Estimates total, immutable-header, and compactable-conversation tokens for a parsed payload. */
export function estimatePayloadTokens(
  root: JsonObject,
  format: CompactionFormat,
): { totalTokens: number; headerTokens: number; conversationTokens: number } {
  const { container, key, items } = getConversationContainer(root, format);
  let headerTokens = 0;
  for (const [k, v] of Object.entries(container)) {
    if (k === key) continue;
    headerTokens += 1 + estimateValueTokens(v, 1, k);
  }
  if (format === "gemini-codeassist") {
    for (const [k, v] of Object.entries(root)) {
      if (k === "request") continue;
      headerTokens += 1 + estimateValueTokens(v, 1, k);
    }
  }
  let conversationTokens = 0;
  for (const item of items) {
    const itemTokens = 4 + estimateValueTokens(item, 1);
    if (isSystemMessage(item, format)) headerTokens += itemTokens;
    else conversationTokens += itemTokens;
  }
  return { totalTokens: headerTokens + conversationTokens, headerTokens, conversationTokens };
}

interface TurnGroup {
  items: unknown[];
  tokens: number;
}

interface CallPairInfo {
  callIds: string[];
  resultIds: string[];
  hasCall: boolean;
  hasResult: boolean;
  isReasoning: boolean;
}

function inspectItemCalls(item: unknown, format: CompactionFormat): CallPairInfo {
  const callIds: string[] = [];
  const resultIds: string[] = [];
  let hasCall = false;
  let hasResult = false;
  let isReasoning = false;
  if (!isJsonObject(item)) return { callIds, resultIds, hasCall, hasResult, isReasoning };

  if (format === "anthropic-messages") {
    const content = item.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isJsonObject(block)) continue;
        if (block.type === "tool_use") {
          hasCall = true;
          if (typeof block.id === "string" && block.id) callIds.push(block.id);
        } else if (block.type === "tool_result") {
          hasResult = true;
          if (typeof block.tool_use_id === "string" && block.tool_use_id) resultIds.push(block.tool_use_id);
        } else if (isJsonObject(block.toolUse)) {
          hasCall = true;
          if (typeof block.toolUse.toolUseId === "string" && block.toolUse.toolUseId) callIds.push(block.toolUse.toolUseId);
        } else if (isJsonObject(block.toolResult)) {
          hasResult = true;
          if (typeof block.toolResult.toolUseId === "string" && block.toolResult.toolUseId) {
            resultIds.push(block.toolResult.toolUseId);
          }
        }
      }
    }
    return { callIds, resultIds, hasCall, hasResult, isReasoning };
  }

  if (format === "openai-chat") {
    if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) {
      hasCall = true;
      for (const tc of item.tool_calls) {
        if (isJsonObject(tc) && typeof tc.id === "string" && tc.id) callIds.push(tc.id);
      }
    }
    if (isJsonObject(item.function_call)) {
      hasCall = true;
    }
    if (item.role === "tool") {
      hasResult = true;
      if (typeof item.tool_call_id === "string" && item.tool_call_id) resultIds.push(item.tool_call_id);
    } else if (item.role === "function") {
      hasResult = true;
    }
    return { callIds, resultIds, hasCall, hasResult, isReasoning };
  }

  if (format === "openai-responses") {
    const t = typeof item.type === "string" ? item.type : "";
    if (t === "reasoning") {
      isReasoning = true;
    } else if (
      t === "function_call" ||
      t === "custom_tool_call" ||
      t === "local_shell_call" ||
      t === "computer_call" ||
      t === "mcp_call"
    ) {
      hasCall = true;
      const cid = typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" ? item.id : "";
      if (cid) callIds.push(cid);
    } else if (
      t === "function_call_output" ||
      t === "custom_tool_call_output" ||
      t === "local_shell_call_output" ||
      t === "computer_call_output" ||
      t === "mcp_call_output"
    ) {
      hasResult = true;
      if (typeof item.call_id === "string" && item.call_id) resultIds.push(item.call_id);
    }
    return { callIds, resultIds, hasCall, hasResult, isReasoning };
  }

  // Gemini (`gemini-contents` / `gemini-codeassist`)
  const parts = item.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (!isJsonObject(part)) continue;
      const fc = isJsonObject(part.functionCall) ? part.functionCall : isJsonObject(part.function_call) ? part.function_call : undefined;
      if (fc) {
        hasCall = true;
        if (typeof fc.id === "string" && fc.id) callIds.push(fc.id);
      }
      const fr = isJsonObject(part.functionResponse)
        ? part.functionResponse
        : isJsonObject(part.function_response)
          ? part.function_response
          : undefined;
      if (fr) {
        hasResult = true;
        if (typeof fr.id === "string" && fr.id) resultIds.push(fr.id);
      }
    }
  }
  return { callIds, resultIds, hasCall, hasResult, isReasoning };
}

/**
 * Groups conversation items into atomic turn units using interval merging over tool-call IDs
 * and adjacent call/result pairs, guaranteeing no cut can ever split a tool call from its result.
 */
export function groupAtomicTurns(items: unknown[], format: CompactionFormat): TurnGroup[] {
  const n = items.length;
  if (n === 0) return [];

  const infos = items.map((item) => inspectItemCalls(item, format));
  // Union-find over [0..n-1] via merged inclusive index intervals.
  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) intervals.push([i, i]);

  const callIndexById = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const info = infos[i]!;
    for (const id of info.callIds) {
      if (!callIndexById.has(id)) callIndexById.set(id, i);
    }
    if (info.isReasoning && i + 1 < n) {
      intervals.push([i, i + 1]);
    }
    if (info.hasResult) {
      let matchedById = false;
      for (const id of info.resultIds) {
        const start = callIndexById.get(id);
        if (start !== undefined && start <= i) {
          intervals.push([start, i]);
          matchedById = true;
        }
      }
      if (!matchedById && i > 0 && (infos[i - 1]!.hasCall || infos[i - 1]!.hasResult)) {
        intervals.push([i - 1, i]);
      }
    }
  }

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of intervals) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }

  return merged.map(([s, e]) => {
    const slice = items.slice(s, e + 1);
    let tokens = 0;
    for (const it of slice) tokens += 4 + estimateValueTokens(it, 1);
    return { items: slice, tokens };
  });
}

function collectPairingIssues(
  items: unknown[],
  format: CompactionFormat,
): { unmatchedCalls: Set<string>; unmatchedResults: Set<string>; orphanAdjacentResults: number; orphanAdjacentCalls: number } {
  const seenCalls = new Set<string>();
  const matchedCalls = new Set<string>();
  const unmatchedResults = new Set<string>();
  let orphanAdjacentResults = 0;
  let orphanAdjacentCalls = 0;

  const infos = items.map((item) => inspectItemCalls(item, format));
  let prevHadCallOrResult = false;
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i]!;
    if (info.hasResult) {
      if (info.resultIds.length > 0) {
        for (const id of info.resultIds) {
          if (seenCalls.has(id)) matchedCalls.add(id);
          else unmatchedResults.add(id);
        }
      } else if (!prevHadCallOrResult) {
        orphanAdjacentResults++;
      }
    }
    if (info.hasCall && info.callIds.length === 0) {
      const next = infos[i + 1];
      if (!next || !next.hasResult) orphanAdjacentCalls++;
    }
    for (const id of info.callIds) seenCalls.add(id);
    prevHadCallOrResult = info.hasCall || info.hasResult;
  }

  const unmatchedCalls = new Set<string>();
  for (const id of seenCalls) {
    if (!matchedCalls.has(id)) unmatchedCalls.add(id);
  }
  return { unmatchedCalls, unmatchedResults, orphanAdjacentResults, orphanAdjacentCalls };
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Verifies that a compacted payload preserves system instructions, tool definitions,
 * valid non-empty conversation structure, and valid tool-call/tool-result pairing.
 */
export function validateCompactedPayload(
  original: JsonObject,
  compacted: JsonObject,
  format: CompactionFormat,
): { ok: true } | { ok: false; reason: string } {
  const detected = detectPayloadFormat(compacted, format === "anthropic-messages" ? "anthropic" : format.startsWith("gemini") ? "gemini" : "openai", "");
  if (detected !== format) return { ok: false, reason: "format_mismatch" };

  const orig = getConversationContainer(original, format);
  const comp = getConversationContainer(compacted, format);
  if (!Array.isArray(comp.items) || comp.items.length === 0) {
    return { ok: false, reason: "empty_conversation" };
  }

  // Verify immutable system/tool fields were not dropped or corrupted.
  const preservedKeys =
    format === "anthropic-messages"
      ? ["system", "tools"]
      : format === "openai-chat"
        ? ["tools", "functions"]
        : format === "openai-responses"
          ? ["instructions", "tools"]
          : ["systemInstruction", "system_instruction", "tools", "toolConfig", "tool_config"];

  for (const k of preservedKeys) {
    if (orig.container[k] !== undefined && !stableEqual(orig.container[k], comp.container[k])) {
      return { ok: false, reason: `header_mutated:${k}` };
    }
  }

  if (format === "openai-chat" || format === "openai-responses") {
    const origSystem = orig.items.filter((it) => isSystemMessage(it, format));
    const compSystem = comp.items.filter((it) => isSystemMessage(it, format));
    if (origSystem.length > compSystem.length) {
      return { ok: false, reason: "system_messages_dropped" };
    }
  }

  // Verify compaction introduced no new unmatched tool calls or orphaned tool results.
  const origIssues = collectPairingIssues(orig.items, format);
  const compIssues = collectPairingIssues(comp.items, format);

  for (const id of compIssues.unmatchedResults) {
    if (!origIssues.unmatchedResults.has(id)) return { ok: false, reason: "orphan_tool_result" };
  }
  for (const id of compIssues.unmatchedCalls) {
    if (!origIssues.unmatchedCalls.has(id)) return { ok: false, reason: "orphan_tool_call" };
  }
  if (compIssues.orphanAdjacentResults > origIssues.orphanAdjacentResults) {
    return { ok: false, reason: "orphan_adjacent_tool_result" };
  }
  if (compIssues.orphanAdjacentCalls > origIssues.orphanAdjacentCalls) {
    return { ok: false, reason: "orphan_adjacent_tool_call" };
  }

  if (format === "anthropic-messages") {
    const first = comp.items[0];
    if (!isJsonObject(first) || first.role !== "user") {
      return { ok: false, reason: "anthropic_first_role_not_user" };
    }
  }

  return { ok: true };
}

function itemRoleOf(item: unknown, format: CompactionFormat): string {
  if (!isJsonObject(item)) return "unknown";
  if (typeof item.role === "string") return item.role;
  if (format === "openai-responses" && typeof item.type === "string") return item.type;
  return "unknown";
}

function summariseValueToText(value: unknown, maxChars: number, depth = 0): string {
  if (maxChars <= 0 || value === null || value === undefined) return "";
  if (typeof value === "string") {
    if (value.length > 256 && value.startsWith("data:") && value.includes(";base64,")) return "[media omitted]";
    if (value.length <= maxChars) return value;
    const head = Math.floor(maxChars * 0.65);
    const tail = Math.max(0, maxChars - head - 24);
    return `${value.slice(0, head)}\n...[truncated]...\n${tail > 0 ? value.slice(value.length - tail) : ""}`;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (depth >= 8) return "[nested]";
  if (Array.isArray(value)) {
    const parts: string[] = [];
    let used = 0;
    for (const entry of value) {
      const remaining = maxChars - used;
      if (remaining <= 0) break;
      const rendered = summariseValueToText(entry, remaining, depth + 1);
      if (rendered) {
        parts.push(rendered);
        used += rendered.length + 1;
      }
    }
    return parts.join("\n");
  }
  if (isJsonObject(value)) {
    if (value.type === "text" && typeof value.text === "string") {
      return summariseValueToText(value.text, maxChars, depth + 1);
    }
    if (value.type === "input_text" && typeof value.text === "string") {
      return summariseValueToText(value.text, maxChars, depth + 1);
    }
    if (value.type === "output_text" && typeof value.text === "string") {
      return summariseValueToText(value.text, maxChars, depth + 1);
    }
    if (value.type === "image" || value.type === "image_url" || isJsonObject(value.inlineData) || isJsonObject(value.inline_data)) {
      return "[media omitted]";
    }
    if (value.type === "tool_use") {
      const name = typeof value.name === "string" ? value.name : "tool";
      const input = summariseValueToText(value.input, Math.max(64, maxChars - name.length - 16), depth + 1);
      return `[tool_use ${name}] ${input}`;
    }
    if (value.type === "tool_result") {
      const body = summariseValueToText(value.content, Math.max(64, maxChars - 16), depth + 1);
      return `[tool_result] ${body}`;
    }
    if (typeof value.text === "string") {
      return summariseValueToText(value.text, maxChars, depth + 1);
    }
    if (isJsonObject(value.functionCall)) {
      const name = typeof value.functionCall.name === "string" ? value.functionCall.name : "fn";
      const args = summariseValueToText(value.functionCall.args, Math.max(64, maxChars - name.length - 18), depth + 1);
      return `[functionCall ${name}] ${args}`;
    }
    if (isJsonObject(value.functionResponse)) {
      const name = typeof value.functionResponse.name === "string" ? value.functionResponse.name : "fn";
      const resp = summariseValueToText(value.functionResponse.response, Math.max(64, maxChars - name.length - 22), depth + 1);
      return `[functionResponse ${name}] ${resp}`;
    }
    try {
      const raw = JSON.stringify(value);
      return summariseValueToText(raw, maxChars, depth + 1);
    } catch {
      return "[object]";
    }
  }
  return "";
}

/** Renders older atomic turn groups into a bounded plain-text transcript for `/v1/systemone`. */
function renderGroupsTranscript(groups: readonly TurnGroup[], format: CompactionFormat, maxTokens: number): string {
  const maxChars = Math.max(2_048, maxTokens * 3);
  const allItems = groups.flatMap((g) => g.items);
  if (allItems.length === 0) return "";
  const perItemCap = Math.max(256, Math.floor(maxChars / allItems.length));
  const lines: string[] = [];
  let totalChars = 0;

  for (const item of allItems) {
    const remaining = maxChars - totalChars;
    if (remaining <= 64) break;
    const role = itemRoleOf(item, format);
    let body = "";
    if (isJsonObject(item)) {
      if (item.content !== undefined) {
        body = summariseValueToText(item.content, Math.min(perItemCap, remaining), 0);
      } else if (Array.isArray(item.parts)) {
        body = summariseValueToText(item.parts, Math.min(perItemCap, remaining), 0);
      } else if (item.type === "function_call" || item.type === "custom_tool_call") {
        const name = typeof item.name === "string" ? item.name : "tool";
        const args = summariseValueToText(item.arguments ?? item.input, Math.min(perItemCap, remaining), 0);
        body = `[call ${name}] ${args}`;
      } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        body = `[output] ${summariseValueToText(item.output, Math.min(perItemCap, remaining), 0)}`;
      } else {
        body = summariseValueToText(item, Math.min(perItemCap, remaining), 0);
      }
      if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) {
        const tcText = summariseValueToText(item.tool_calls, Math.min(512, remaining), 0);
        body = body ? `${body}\n${tcText}` : tcText;
      }
    } else {
      body = summariseValueToText(item, Math.min(perItemCap, remaining), 0);
    }
    const line = `[${role}]: ${body}`;
    lines.push(line);
    totalChars += line.length + 1;
  }
  return lines.join("\n");
}

/** Extracts summary text from a `/v1/systemone` response across Responses, Snap, and Chat shapes. */
export function extractSystemoneSummary(parsed: unknown): string | undefined {
  if (!isJsonObject(parsed)) return undefined;
  if (typeof parsed.output_text === "string" && parsed.output_text.trim()) return parsed.output_text.trim();
  if (typeof parsed.summary === "string" && parsed.summary.trim()) return parsed.summary.trim();
  if (typeof parsed.decision === "string" && parsed.decision.trim()) return parsed.decision.trim();

  if (Array.isArray(parsed.output)) {
    const chunks: string[] = [];
    for (const item of parsed.output) {
      if (!isJsonObject(item)) continue;
      if (typeof item.text === "string" && item.text.trim()) chunks.push(item.text.trim());
      if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isJsonObject(block) && typeof block.text === "string" && block.text.trim()) {
            chunks.push(block.text.trim());
          }
        }
      }
    }
    if (chunks.length > 0) return chunks.join("\n").trim();
  }

  if (Array.isArray(parsed.choices)) {
    const first = parsed.choices[0];
    if (isJsonObject(first) && isJsonObject(first.message) && typeof first.message.content === "string" && first.message.content.trim()) {
      return first.message.content.trim();
    }
  }

  if (Array.isArray(parsed.content)) {
    const chunks: string[] = [];
    for (const block of parsed.content) {
      if (isJsonObject(block) && typeof block.text === "string" && block.text.trim()) {
        chunks.push(block.text.trim());
      }
    }
    if (chunks.length > 0) return chunks.join("\n").trim();
  }
  return undefined;
}

/** Builds a new provider-native request payload with the summary spliced before the preserved recent turns. */
export function buildCompactedPayload(
  original: JsonObject,
  format: CompactionFormat,
  systemItems: unknown[],
  recentItems: unknown[],
  summary: string,
): JsonObject {
  const summaryText = `${SUMMARY_PREFIX}${summary.trim()}`;

  if (format === "anthropic-messages") {
    const firstRole = isJsonObject(recentItems[0]) ? recentItems[0].role : undefined;
    const prefix: unknown[] = [{ role: "user", content: summaryText }];
    if (firstRole === "user") {
      prefix.push({ role: "assistant", content: ACK_TEXT });
    }
    return {
      ...original,
      messages: [...prefix, ...recentItems],
    };
  }

  if (format === "openai-chat") {
    const firstRole = isJsonObject(recentItems[0]) ? recentItems[0].role : undefined;
    const prefix: unknown[] = [...systemItems, { role: "user", content: summaryText }];
    if (firstRole === "user") {
      prefix.push({ role: "assistant", content: ACK_TEXT });
    }
    return {
      ...original,
      messages: [...prefix, ...recentItems],
    };
  }

  if (format === "openai-responses") {
    const summaryItem = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: summaryText }],
    };
    return {
      ...original,
      input: [...systemItems, summaryItem, ...recentItems],
    };
  }

  // Gemini (`gemini-contents` or `gemini-codeassist`)
  const firstRole = isJsonObject(recentItems[0]) ? recentItems[0].role : undefined;
  const prefix: unknown[] = [{ role: "user", parts: [{ text: summaryText }] }];
  if (firstRole === "user") {
    prefix.push({ role: "model", parts: [{ text: ACK_TEXT }] });
  }
  const nextContents = [...prefix, ...recentItems];
  if (format === "gemini-codeassist") {
    const origReq = original.request as JsonObject;
    return {
      ...original,
      request: {
        ...origReq,
        contents: nextContents,
      },
    };
  }
  return {
    ...original,
    contents: nextContents,
  };
}

function defaultBinaryExists(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function readStreamCapped(stream: ReadableStream<Uint8Array>, cap: number): Promise<{ bytes: Uint8Array; overflow: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.length;
      if (size > cap) {
        await reader.cancel().catch(() => undefined);
        return { bytes: new Uint8Array(0), overflow: true };
      }
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return { bytes: out, overflow: false };
}

async function defaultExecChoiceHook(input: ChoiceHookExecInput): Promise<ChoiceHookExecOutput> {
  if (input.signal?.aborted) {
    return { ok: false, exitCode: null, stdout: new Uint8Array(0), error: "aborted" };
  }
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  const onAbort = (): void => {
    try {
      proc?.kill("SIGKILL");
    } catch {
      // Ignore kill race.
    }
  };
  try {
    proc = Bun.spawn([input.bin, ...input.args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    input.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc?.kill("SIGKILL");
      } catch {
        // Ignore kill race.
      }
    }, input.timeoutMs);

    const stdin = proc.stdin;
    if (stdin && typeof stdin !== "number") {
      stdin.write(input.stdin);
      await stdin.end();
    }

    const stdoutStream = proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : undefined;
    const [outRead, exitCode] = await Promise.all([
      stdoutStream ? readStreamCapped(stdoutStream, input.maxStdoutBytes) : Promise.resolve({ bytes: new Uint8Array(0), overflow: false }),
      proc.exited,
    ]);
    if (timedOut) {
      return { ok: false, exitCode, stdout: new Uint8Array(0), timedOut: true, error: "choice_hook_timeout" };
    }
    if (outRead.overflow) {
      return { ok: false, exitCode, stdout: new Uint8Array(0), error: "choice_hook_stdout_overflow" };
    }
    return { ok: exitCode === 0, exitCode, stdout: outRead.bytes };
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      stdout: new Uint8Array(0),
      ...(timedOut ? { timedOut: true } : {}),
      error: err instanceof Error ? err.message : "choice_hook_spawn_error",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

interface SystemoneEndpoint {
  engine: "systemone-snap" | "systemone-jev";
  url: string;
  model: string;
  apiKey?: string;
  maxInputTokens: number;
}

/**
 * Universal gateway compaction middleware.
 * Safe to hold as a singleton on `GatewayDeps`; every call is stateless and strictly fail-open.
 */
export class GatewayCompactor {
  private readonly config: CompactionConfig;
  private readonly fetchFn: typeof fetch;
  private readonly metrics: Pick<GatewayMetrics, "compaction"> | undefined;
  private readonly log: (line: string) => void;
  private readonly resolveSubqApiKey: (() => Promise<string | undefined>) | undefined;
  private readonly binaryExists: (path: string) => boolean;
  private readonly execChoiceHook: (input: ChoiceHookExecInput) => Promise<ChoiceHookExecOutput>;

  constructor(config: CompactionConfig, deps: CompactionDeps = {}) {
    this.config = config;
    this.fetchFn = deps.fetch ?? fetch;
    this.metrics = deps.metrics;
    this.log = deps.log ?? (() => {});
    this.resolveSubqApiKey = deps.resolveSubqApiKey;
    this.binaryExists = deps.binaryExists ?? defaultBinaryExists;
    this.execChoiceHook = deps.execChoiceHook ?? defaultExecChoiceHook;
  }

  /** Fast O(1) gate check before touching the request body. */
  isEnabledFor(app: string, provider: GatewayProvider): boolean {
    return resolveCompactionPolicy(this.config, app, provider) !== undefined;
  }

  /**
   * Inspects one buffered inference request and compacts it when it exceeds `triggerTokens`.
   * Never throws; always returns either compacted valid JSON bytes or the original unmodified bytes.
   */
  async maybeCompact(req: CompactionRequest): Promise<CompactionResult> {
    try {
      return await this.run(req);
    } catch {
      const modelFamily = modelFamilyOf(req.model, req.provider);
      const role = detectCompactionRole(req.headers, req.app, req.sessionKey, 2);
      this.record(req, {
        trigger: "threshold",
        outcome: "error",
        engine: "none",
        role,
        modelFamily,
        reason: "unexpected_error",
      });
      return {
        bytes: req.bytes,
        compacted: false,
        triggered: true,
        outcome: "error",
        trigger: "threshold",
        engine: "none",
        role,
        modelFamily,
        reason: "unexpected_error",
      };
    }
  }

  private async run(req: CompactionRequest): Promise<CompactionResult> {
    const policy = resolveCompactionPolicy(this.config, req.app, req.provider);
    if (!policy) return { bytes: req.bytes, compacted: false, triggered: false };
    if (SKIP_PATH_PATTERN.test(req.rest)) return { bytes: req.bytes, compacted: false, triggered: false };
    if (req.bytes.byteLength === 0) return { bytes: req.bytes, compacted: false, triggered: false };

    const explicitHeader = req.headers.get("x-ais-compact")?.trim().toLowerCase();
    const forceHeader = explicitHeader !== undefined && TRUE_VALUES.has(explicitHeader);
    const trigger: CompactionTrigger = forceHeader ? "header" : "threshold";

    // Lossless lower bound: every token is >= 1 UTF-8 byte, so bodies smaller than triggerTokens bytes
    // can never reach triggerTokens (avoids JSON.parse on normal-sized requests).
    if (!forceHeader && req.bytes.byteLength < policy.triggerTokens) {
      return { bytes: req.bytes, compacted: false, triggered: false };
    }

    const start = skipJsonWhitespace(req.bytes, 0);
    if (req.bytes[start] !== 0x7b) {
      return { bytes: req.bytes, compacted: false, triggered: false };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(req.bytes));
    } catch {
      return { bytes: req.bytes, compacted: false, triggered: false };
    }
    if (!isJsonObject(parsed)) return { bytes: req.bytes, compacted: false, triggered: false };

    const format = detectPayloadFormat(parsed, req.style, req.rest);
    if (!format) return { bytes: req.bytes, compacted: false, triggered: false };

    const est = estimatePayloadTokens(parsed, format);
    if (!forceHeader && est.totalTokens < policy.triggerTokens) {
      return { bytes: req.bytes, compacted: false, triggered: false };
    }

    const { items } = getConversationContainer(parsed, format);
    const modelName = req.model ?? (typeof parsed.model === "string" ? parsed.model : undefined);
    const modelFamily = modelFamilyOf(modelName, req.provider);
    const role = detectCompactionRole(req.headers, req.app, req.sessionKey, items.length);
    const startedMs = performance.now();

    // Tier 1: Prefer native Rust `/usr/local/bin/choice-hook compact` when executable is present.
    let hookTimedOut = false;
    let hookErrorReason: string | undefined;
    if (this.binaryExists(this.config.choiceHookBin)) {
      const hookRes = await this.tryChoiceHook(req, parsed, format, policy, role, modelName, est.totalTokens);
      if (hookRes.kind === "compacted") {
        this.record(req, {
          trigger,
          outcome: "compacted",
          engine: "choice-hook",
          format,
          role,
          modelFamily,
          tokensBefore: est.totalTokens,
          tokensAfter: hookRes.tokensAfter,
          tokensFreed: hookRes.tokensFreed,
          latencyMs: Math.round(performance.now() - startedMs),
        });
        return {
          bytes: hookRes.bytes,
          compacted: true,
          triggered: true,
          outcome: "compacted",
          trigger,
          engine: "choice-hook",
          format,
          role,
          modelFamily,
          tokensBefore: est.totalTokens,
          tokensAfter: hookRes.tokensAfter,
          tokensFreed: hookRes.tokensFreed,
        };
      }
      hookTimedOut = hookRes.timedOut === true;
      hookErrorReason = hookRes.reason;
    }

    // Tier 2: In-process `/v1/systemone` fallback (SubQ Snap 384k primary, Jev 32k secondary).
    const fallback = await this.trySystemone(req, parsed, format, policy, est);
    const latencyMs = Math.round(performance.now() - startedMs);

    if (fallback.kind === "compacted") {
      this.record(req, {
        trigger,
        outcome: "compacted",
        engine: fallback.engine,
        format,
        role,
        modelFamily,
        tokensBefore: est.totalTokens,
        tokensAfter: fallback.tokensAfter,
        tokensFreed: fallback.tokensFreed,
        latencyMs,
      });
      return {
        bytes: fallback.bytes,
        compacted: true,
        triggered: true,
        outcome: "compacted",
        trigger,
        engine: fallback.engine,
        format,
        role,
        modelFamily,
        tokensBefore: est.totalTokens,
        tokensAfter: fallback.tokensAfter,
        tokensFreed: fallback.tokensFreed,
      };
    }

    const finalOutcome: CompactionOutcome =
      fallback.kind === "skipped"
        ? "skipped"
        : fallback.kind === "timeout" || (fallback.kind === "fail_open" && hookTimedOut)
          ? "timeout"
          : fallback.kind === "fail_open"
            ? hookErrorReason
              ? "error"
              : "fail_open"
            : "error";

    const finalReason = fallback.reason ?? hookErrorReason;
    this.record(req, {
      trigger,
      outcome: finalOutcome,
      engine: "none",
      format,
      role,
      modelFamily,
      tokensBefore: est.totalTokens,
      tokensAfter: est.totalTokens,
      tokensFreed: 0,
      latencyMs,
      ...(finalReason ? { reason: finalReason } : {}),
    });
    return {
      bytes: req.bytes,
      compacted: false,
      triggered: true,
      outcome: finalOutcome,
      trigger,
      engine: "none",
      format,
      role,
      modelFamily,
      tokensBefore: est.totalTokens,
      tokensAfter: est.totalTokens,
      tokensFreed: 0,
      ...(finalReason ? { reason: finalReason } : {}),
    };
  }

  private async tryChoiceHook(
    req: CompactionRequest,
    original: JsonObject,
    format: CompactionFormat,
    policy: CompactionPolicy,
    role: CompactionRole,
    modelName: string | undefined,
    tokensBefore: number,
  ): Promise<{ kind: "compacted"; bytes: Uint8Array; tokensAfter: number; tokensFreed: number } | { kind: "failed"; reason: string; timedOut?: boolean }> {
    const args = [
      "compact",
      "--provider",
      req.provider,
      "--format",
      format,
      "--role",
      role,
      "--trigger-tokens",
      String(policy.triggerTokens),
      "--target-tokens",
      String(policy.targetTokens),
      "--preserve-recent",
      String(policy.preserveRecentMessages),
      ...(modelName ? ["--model", modelName] : []),
    ];

    const execOut = await this.execChoiceHook({
      bin: this.config.choiceHookBin,
      args,
      stdin: req.bytes,
      timeoutMs: this.config.choiceHookTimeoutMs,
      maxStdoutBytes: Math.max(req.bytes.byteLength + 1024 * 1024, 2 * 1024 * 1024),
      ...(req.signal ? { signal: req.signal } : {}),
    });

    if (!execOut.ok) {
      return {
        kind: "failed",
        reason: execOut.error ?? `choice_hook_exit_${execOut.exitCode ?? "null"}`,
        ...(execOut.timedOut ? { timedOut: true } : {}),
      };
    }

    let parsedOut: unknown;
    try {
      parsedOut = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(execOut.stdout));
    } catch {
      return { kind: "failed", reason: "choice_hook_invalid_json" };
    }
    if (!isJsonObject(parsedOut)) return { kind: "failed", reason: "choice_hook_non_object" };

    // Support either a direct provider payload or an envelope `{ payload: { ... } }`.
    const candidate =
      isJsonObject(parsedOut.payload) && detectPayloadFormat(parsedOut, req.style, req.rest) === undefined
        ? parsedOut.payload
        : parsedOut;

    const valid = validateCompactedPayload(original, candidate, format);
    if (!valid.ok) return { kind: "failed", reason: `choice_hook_${valid.reason}` };

    const estAfter = estimatePayloadTokens(candidate, format);
    if (estAfter.totalTokens >= tokensBefore) {
      return { kind: "failed", reason: "choice_hook_no_reduction" };
    }

    const bytes = new TextEncoder().encode(JSON.stringify(candidate));
    return {
      kind: "compacted",
      bytes,
      tokensAfter: estAfter.totalTokens,
      tokensFreed: Math.max(0, tokensBefore - estAfter.totalTokens),
    };
  }

  private async trySystemone(
    req: CompactionRequest,
    original: JsonObject,
    format: CompactionFormat,
    policy: CompactionPolicy,
    estBefore: { totalTokens: number; headerTokens: number; conversationTokens: number },
  ): Promise<
    | { kind: "compacted"; engine: "systemone-snap" | "systemone-jev"; bytes: Uint8Array; tokensAfter: number; tokensFreed: number }
    | { kind: "skipped" | "timeout" | "error" | "fail_open"; reason: string }
  > {
    const { items } = getConversationContainer(original, format);
    const systemItems: unknown[] = [];
    const nonSystemItems: unknown[] = [];
    for (const item of items) {
      if (isSystemMessage(item, format)) systemItems.push(item);
      else nonSystemItems.push(item);
    }

    const groups = groupAtomicTurns(nonSystemItems, format);
    if (groups.length === 0) return { kind: "skipped", reason: "no_turns" };

    // Keep whole atomic groups from the tail until at least `preserveRecentMessages` raw items are preserved.
    let keptCount = 0;
    let splitIdx = groups.length;
    for (let i = groups.length - 1; i >= 0; i--) {
      if (keptCount >= policy.preserveRecentMessages && i >= 0) break;
      keptCount += groups[i]!.items.length;
      splitIdx = i;
    }

    const olderGroups = groups.slice(0, splitIdx);
    const recentGroups = groups.slice(splitIdx);
    if (olderGroups.length === 0 || recentGroups.length === 0) {
      return { kind: "skipped", reason: "too_few_turns" };
    }

    const recentItems = recentGroups.flatMap((g) => g.items);
    const recentTokens = recentGroups.reduce((sum, g) => sum + g.tokens, 0);
    const summaryBudgetTokens = Math.max(
      512,
      Math.min(8_000, policy.targetTokens - estBefore.headerTokens - recentTokens),
    );

    const endpoints = await this.resolveSystemoneEndpoints();
    if (endpoints.length === 0) {
      return { kind: "fail_open", reason: "no_systemone_backend" };
    }

    let lastFailure: { kind: "timeout" | "error"; reason: string } = { kind: "error", reason: "systemone_failed" };

    for (const ep of endpoints) {
      const transcript = renderGroupsTranscript(olderGroups, format, ep.maxInputTokens);
      if (!transcript) return { kind: "skipped", reason: "empty_older_transcript" };

      const callRes = await this.callSystemone(ep, transcript, summaryBudgetTokens, req.signal);
      if (callRes.kind !== "ok") {
        lastFailure = callRes;
        continue;
      }

      const candidate = buildCompactedPayload(original, format, systemItems, recentItems, callRes.summary);
      const valid = validateCompactedPayload(original, candidate, format);
      if (!valid.ok) {
        lastFailure = { kind: "error", reason: `systemone_${valid.reason}` };
        continue;
      }

      const estAfter = estimatePayloadTokens(candidate, format);
      if (estAfter.totalTokens >= estBefore.totalTokens) {
        return { kind: "skipped", reason: "no_token_reduction" };
      }

      const bytes = new TextEncoder().encode(JSON.stringify(candidate));
      return {
        kind: "compacted",
        engine: ep.engine,
        bytes,
        tokensAfter: estAfter.totalTokens,
        tokensFreed: Math.max(0, estBefore.totalTokens - estAfter.totalTokens),
      };
    }

    return lastFailure;
  }

  private async resolveSystemoneEndpoints(): Promise<SystemoneEndpoint[]> {
    const endpoints: SystemoneEndpoint[] = [];
    let primaryKey = this.config.systemoneApiKey;
    if (!primaryKey && this.resolveSubqApiKey) {
      try {
        primaryKey = await this.resolveSubqApiKey();
      } catch {
        primaryKey = undefined;
      }
    }
    if (primaryKey || this.config.systemoneUrlExplicit) {
      endpoints.push({
        engine: "systemone-snap",
        url: this.config.systemoneUrl,
        model: this.config.systemoneModel,
        ...(primaryKey ? { apiKey: primaryKey } : {}),
        maxInputTokens: COMPACTION_SUBQ_SNAP_INPUT_BUDGET_TOKENS,
      });
    }
    if (this.config.jevUrl) {
      endpoints.push({
        engine: "systemone-jev",
        url: this.config.jevUrl,
        model: this.config.jevModel,
        ...(this.config.jevApiKey ? { apiKey: this.config.jevApiKey } : {}),
        maxInputTokens: COMPACTION_JEV_INPUT_BUDGET_TOKENS,
      });
    }
    return endpoints;
  }

  private async callSystemone(
    ep: SystemoneEndpoint,
    transcript: string,
    summaryBudgetTokens: number,
    reqSignal?: AbortSignal,
  ): Promise<{ kind: "ok"; summary: string } | { kind: "timeout" | "error"; reason: string }> {
    const timeoutSignal = AbortSignal.timeout(this.config.systemoneTimeoutMs);
    const signal = reqSignal ? AbortSignal.any([reqSignal, timeoutSignal]) : timeoutSignal;

    const systemPrompt =
      `You are a fast conversation compactor for an AI gateway. Summarise the earlier turns concisely so work can continue without loss of context. ` +
      `Preserve user goals, decisions, exact file paths, symbol names, commands, test outcomes, errors, constraints, and open tasks. ` +
      `Stay under ${summaryBudgetTokens} tokens.`;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (ep.apiKey) headers.authorization = `Bearer ${ep.apiKey}`;

    const body = JSON.stringify({
      model: ep.model,
      input: [
        { role: "system", content: systemPrompt },
        { role: "user", content: transcript },
      ],
      max_output_tokens: summaryBudgetTokens,
      stream: false,
    });

    try {
      const res = await this.fetchFn(ep.url, { method: "POST", headers, body, signal });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { kind: "error", reason: `systemone_http_${res.status}` };
      }
      const parsed: unknown = await res.json();
      const summary = extractSystemoneSummary(parsed);
      if (!summary) return { kind: "error", reason: "systemone_empty_summary" };
      return { kind: "ok", summary };
    } catch (err) {
      if (timeoutSignal.aborted) return { kind: "timeout", reason: "systemone_timeout" };
      if (reqSignal?.aborted) return { kind: "error", reason: "client_aborted" };
      const msg = err instanceof Error ? err.name : "fetch_error";
      return { kind: "error", reason: `systemone_${msg}` };
    }
  }

  private record(
    req: CompactionRequest,
    event: {
      trigger: CompactionTrigger;
      outcome: CompactionOutcome;
      engine: CompactionEngine;
      format?: CompactionFormat;
      role: CompactionRole;
      modelFamily: CompactionModelFamily;
      tokensBefore?: number;
      tokensAfter?: number;
      tokensFreed?: number;
      latencyMs?: number;
      reason?: string;
    },
  ): void {
    try {
      this.metrics?.compaction?.({
        trigger: event.trigger,
        provider: req.provider,
        outcome: event.outcome,
        role: event.role,
        modelFamily: event.modelFamily,
        ...(event.tokensFreed !== undefined && event.tokensFreed > 0 ? { tokensFreed: event.tokensFreed } : {}),
      });
      this.log(
        JSON.stringify({
          event: "gateway_compaction",
          app: req.app,
          provider: req.provider,
          ...(event.format ? { format: event.format } : {}),
          trigger: event.trigger,
          outcome: event.outcome,
          engine: event.engine,
          role: event.role,
          model_family: event.modelFamily,
          ...(event.tokensBefore !== undefined ? { tokens_before: event.tokensBefore } : {}),
          ...(event.tokensAfter !== undefined ? { tokens_after: event.tokensAfter } : {}),
          ...(event.tokensFreed !== undefined ? { tokens_freed: event.tokensFreed } : {}),
          ...(event.latencyMs !== undefined ? { latency_ms: event.latencyMs } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
        }),
      );
    } catch {
      // Metrics and logging must never affect the live request.
    }
  }
}
