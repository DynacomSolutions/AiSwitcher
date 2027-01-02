import { decompressConnectPayload, CONNECT_FLAG_COMPRESSED } from "./connect-rpc.ts";
import type { GatewayProvider } from "./types.ts";

/**
 * Bounded telemetry labels (`model` and `thought_level`) for Prometheus/VictoriaMetrics
 * and usage ledger recording across all gateway providers.
 */

export const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh", "max", "persistent", "auto", "none"] as const;
export type ThoughtLevel = (typeof THOUGHT_LEVELS)[number];

export const DEFAULT_THOUGHT_LEVEL: ThoughtLevel = "none";
export const MAX_METRIC_MODEL_LENGTH = 80;

const SAFE_METRIC_MODEL_RE = /^[a-z0-9][a-z0-9._:/@-]{0,79}$/;
const GEMINI_LEVEL_SUFFIX_RE = /^(gemini-.+)-(minimal|low|medium|high|xhigh|max)$/i;
const FAST_PARSE_LIMIT_BYTES = 64 * 1024;
const MAX_JSON_PARSE_BYTES = 4 * 1024 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const dec = new TextDecoder();

/** Normalizes any raw provider thinking/reasoning level into the fixed bounded enum. */
export function normalizeThoughtLevel(raw: unknown): ThoughtLevel {
  if (typeof raw !== "string") return "none";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  switch (norm) {
    case "minimal":
    case "min":
    case "low":
      return "low";
    case "medium":
    case "med":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "x_high":
    case "extra_high":
    case "very_high":
      return "xhigh";
    case "max":
    case "maximum":
    case "ultra":
      return "max";
    case "persistent":
      return "persistent";
    case "auto":
    case "dynamic":
      return "auto";
    default:
      return "none";
  }
}

/** True when `raw` explicitly requests no thinking/reasoning (e.g. `"none"`, `"off"`, `"disabled"`). */
function isExplicitNoThought(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase();
  return norm === "none" || norm === "off" || norm === "disabled" || norm === "0";
}

/** True when `raw` is `"disabled"` (the wire effort value codex-cli sends for Astra `persistent` mode). */
function isWireDisabledEffort(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase() === "disabled";
}

const PERSISTENT_MODE_TAG = "<persistent_mode>";

function textContainsPersistentMode(value: unknown): boolean {
  if (typeof value === "string") return value.includes(PERSISTENT_MODE_TAG);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isObj(item) && typeof item.text === "string" && item.text.includes(PERSISTENT_MODE_TAG)) return true;
    }
  }
  return false;
}

/**
 * Detects Codex CLI's `persistent` mode on the wire: `codex-cli` sends `reasoning.effort: "disabled"`
 * alongside a `<persistent_mode>...</persistent_mode>` developer/system instruction block. Only checks
 * system/developer instructions (never `role: "user"` messages) so user text mentioning `<persistent_mode>`
 * cannot spoof the label.
 */
function hasCodexPersistentModePrompt(container: Obj): boolean {
  if (textContainsPersistentMode(container.instructions)) return true;
  const items = Array.isArray(container.input) ? container.input : Array.isArray(container.messages) ? container.messages : undefined;
  if (!items) return false;
  for (const item of items) {
    if (!isObj(item)) continue;
    const role = typeof item.role === "string" ? item.role.toLowerCase() : "";
    if (role !== "developer" && role !== "system") continue;
    if (textContainsPersistentMode(item.content)) return true;
  }
  return false;
}

/**
 * Maps a numeric thinking/reasoning token budget to the fixed `thought_level` enum.
 *
 * Thresholds:
 * - `-1` -> `"auto"` (Gemini dynamic thinking)
 * - `0` -> `"none"`
 * - `1..4096` -> `"low"`
 * - `4097..16384` -> `"medium"`
 * - `16385..32768` -> `"high"`
 * - `> 32768` -> `"max"`
 */
export function thoughtLevelFromBudget(budget: unknown): ThoughtLevel | undefined {
  let n: number | undefined;
  if (typeof budget === "number" && Number.isFinite(budget)) n = Math.floor(budget);
  else if (typeof budget === "string" && /^-?\d{1,12}$/.test(budget.trim())) n = Number(budget.trim());
  if (n === undefined || n < -1) return undefined;
  if (n === -1) return "auto";
  if (n === 0) return "none";
  if (n <= 4096) return "low";
  if (n <= 16384) return "medium";
  if (n <= 32768) return "high";
  return "max";
}

/**
 * Splits a Gemini thinking-level model suffix (e.g. `gemini-4-neon-high` -> `gemini-4-neon` + `high`,
 * `gemini-helium-medium` -> `gemini-helium` + `medium`) and strips any leading `models/` prefix.
 */
export function splitModelThoughtLevel(rawModel: string | undefined): { baseModel?: string; thoughtLevel?: ThoughtLevel } {
  if (!rawModel) return {};
  const trimmed = rawModel.trim().replace(/^models\//i, "");
  if (!trimmed) return {};
  const m = GEMINI_LEVEL_SUFFIX_RE.exec(trimmed);
  if (!m) return { baseModel: trimmed };
  return {
    baseModel: m[1]!,
    thoughtLevel: normalizeThoughtLevel(m[2]),
  };
}

/**
 * Normalizes a raw model identifier for requested-vs-served comparison: trims whitespace,
 * strips any leading `models/` prefix and Gemini thinking-level suffixes, and lowercases.
 */
export function normalizeComparableModel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const split = splitModelThoughtLevel(raw);
  const base = split.baseModel?.trim().toLowerCase();
  return base ? base : undefined;
}

/**
 * Sanitizes a raw model identifier into a bounded, lowercase Prometheus label value.
 * - Missing or empty model -> `"-"` (e.g. meta calls without a model).
 * - Leading `models/` prefix and Gemini thinking-level suffixes (`-low`, `-medium`, `-high`, `-xhigh`, `-max`, `-minimal`) are stripped.
 * - Unknown/malicious/overlong strings or strings containing disallowed characters collapse to `"other"`.
 */
export function sanitizeMetricModel(raw: string | undefined): string {
  if (!raw) return "-";
  const trimmed = raw.trim();
  if (!trimmed) return "-";
  if (trimmed === "-") return "-";
  const split = splitModelThoughtLevel(trimmed);
  const base = (split.baseModel ?? trimmed).toLowerCase();
  if (!base || base === "-") return "-";
  if (base === "other") return "other";
  if (base.length > MAX_METRIC_MODEL_LENGTH || !SAFE_METRIC_MODEL_RE.test(base)) return "other";
  return base;
}

function readGeminiThinking(container: Obj): { level?: ThoughtLevel; explicitNone?: boolean } {
  const gc = isObj(container.generationConfig)
    ? container.generationConfig
    : isObj(container.generation_config)
      ? container.generation_config
      : undefined;
  if (gc) {
    // Interactions API uses `generation_config.thinking_level` directly.
    const directLevel = gc.thinkingLevel ?? gc.thinking_level;
    if (typeof directLevel === "string" && directLevel.trim()) {
      const norm = normalizeThoughtLevel(directLevel);
      if (norm !== "none") return { level: norm };
      if (isExplicitNoThought(directLevel)) return { explicitNone: true };
    }
    const tc = isObj(gc.thinkingConfig)
      ? gc.thinkingConfig
      : isObj(gc.thinking_config)
        ? gc.thinking_config
        : undefined;
    if (tc) {
      const tcLevel = tc.thinkingLevel ?? tc.thinking_level;
      if (typeof tcLevel === "string" && tcLevel.trim()) {
        const norm = normalizeThoughtLevel(tcLevel);
        if (norm !== "none") return { level: norm };
        if (isExplicitNoThought(tcLevel)) return { explicitNone: true };
      }
      const budget = tc.thinkingBudget ?? tc.thinking_budget;
      const fromBudget = thoughtLevelFromBudget(budget);
      if (fromBudget !== undefined) {
        return fromBudget === "none" ? { explicitNone: true } : { level: fromBudget };
      }
      // Note: `includeThoughts: false` only suppresses thought summaries in responses and does NOT disable thinking.
    }
  }
  return {};
}

function readOpenAiReasoning(container: Obj): { level?: ThoughtLevel; explicitNone?: boolean; wireDisabled?: boolean } {
  const candidates: unknown[] = [
    isObj(container.reasoning) ? container.reasoning.effort : undefined,
    container.reasoning_effort,
    container.reasoningEffort,
    isObj(container.session) && isObj(container.session.reasoning) ? container.session.reasoning.effort : undefined,
    isObj(container.reasoningConfig) ? container.reasoningConfig.effort : undefined,
    isObj(container.reasoning_config) ? container.reasoning_config.effort : undefined,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const norm = normalizeThoughtLevel(raw);
    if (norm !== "none") return { level: norm };
    if (isExplicitNoThought(raw)) return { explicitNone: true, ...(isWireDisabledEffort(raw) ? { wireDisabled: true } : {}) };
  }
  return {};
}

function readAnthropicThinking(container: Obj): { level?: ThoughtLevel; explicitNone?: boolean } {
  const outputConfig = isObj(container.output_config)
    ? container.output_config
    : isObj(container.outputConfig)
      ? container.outputConfig
      : undefined;
  const rawEffort = outputConfig?.effort;
  const effortLevel = typeof rawEffort === "string" && rawEffort.trim() ? normalizeThoughtLevel(rawEffort) : undefined;
  const effortExplicitNone = isExplicitNoThought(rawEffort);

  const thinking = isObj(container.thinking) ? container.thinking : undefined;
  if (thinking) {
    const type = typeof thinking.type === "string" ? thinking.type.trim().toLowerCase() : "";
    if (type === "disabled" || type === "none" || type === "off") return { explicitNone: true };
    if (effortLevel && effortLevel !== "none") return { level: effortLevel };
    const fromBudget = thoughtLevelFromBudget(thinking.budget_tokens ?? thinking.budgetTokens);
    if (fromBudget !== undefined) {
      return fromBudget === "none" ? { explicitNone: true } : { level: fromBudget };
    }
    if (type === "adaptive" || type === "enabled") return { level: "medium" };
  }
  if (effortLevel && effortLevel !== "none") return { level: effortLevel };
  if (effortExplicitNone) return { explicitNone: true };
  return {};
}

function readBedrockAdditional(container: Obj): { level?: ThoughtLevel; explicitNone?: boolean } {
  const add = isObj(container.additionalModelRequestFields)
    ? container.additionalModelRequestFields
    : isObj(container.additional_model_request_fields)
      ? container.additional_model_request_fields
      : undefined;
  if (!add) return {};
  const anth = readAnthropicThinking(add);
  if (anth.level || anth.explicitNone) return anth;
  return readOpenAiReasoning(add);
}

/**
 * Extracts normalized `thought_level` from a parsed JSON request object and/or model name
 * across every gateway provider. Returns `undefined` when neither the object nor model
 * specifies an explicit thinking/reasoning level (explicit disable returns `"none"`).
 */
export function extractThoughtLevelFromObject(
  provider: GatewayProvider | string,
  obj: Obj | undefined,
  model?: string,
): ThoughtLevel | undefined {
  const bodyModel =
    typeof obj?.model === "string"
      ? obj.model
      : isObj(obj?.request) && typeof obj.request.model === "string"
        ? obj.request.model
        : undefined;
  const suffixLevel = splitModelThoughtLevel(model ?? bodyModel).thoughtLevel;

  if (!obj) return suffixLevel;

  if (provider === "gemini") {
    const direct = readGeminiThinking(obj);
    if (direct.level) return direct.level;
    if (direct.explicitNone) return "none";
    if (isObj(obj.request)) {
      const nested = readGeminiThinking(obj.request);
      if (nested.level) return nested.level;
      if (nested.explicitNone) return "none";
    }
    return suffixLevel;
  }

  if (provider === "codex") {
    const oai = readOpenAiReasoning(obj);
    if (oai.level) return oai.level;
    if (oai.explicitNone) {
      if (oai.wireDisabled && hasCodexPersistentModePrompt(obj)) return "persistent";
      return "none";
    }
    return suffixLevel;
  }

  if (provider === "claude") {
    const anth = readAnthropicThinking(obj);
    if (anth.level) return anth.level;
    if (anth.explicitNone) return "none";
    const oai = readOpenAiReasoning(obj);
    if (oai.level) return oai.level;
    return suffixLevel;
  }

  // All other providers (grok, grokbuild, opencode, zai, bedrock, basalt, subq, localllm, kimi):
  // inspect OpenAI reasoning, Anthropic effort/thinking, Bedrock additional fields, Gemini thinkingConfig,
  // and nested ConnectRPC runRequest/request containers.
  const containers: Obj[] = [obj];
  for (const key of ["runRequest", "run_request", "request"]) {
    if (isObj(obj[key])) containers.push(obj[key] as Obj);
  }
  for (const c of containers) {
    const oai = readOpenAiReasoning(c);
    if (oai.level) return oai.level;
    if (oai.explicitNone) return "none";
    const anth = readAnthropicThinking(c);
    if (anth.level) return anth.level;
    if (anth.explicitNone) return "none";
    const bedrock = readBedrockAdditional(c);
    if (bedrock.level) return bedrock.level;
    if (bedrock.explicitNone) return "none";
    const gem = readGeminiThinking(c);
    if (gem.level) return gem.level;
    if (gem.explicitNone) return "none";
  }
  return suffixLevel;
}

const FAST_KEY_HINTS = [
  "thinking",
  "reasoning",
  "effort",
  "output_config",
  "outputConfig",
  "additionalModelRequestFields",
];

function mayContainThoughtConfig(buf: Buffer): boolean {
  for (const hint of FAST_KEY_HINTS) {
    if (buf.includes(hint)) return true;
  }
  return false;
}

function unwrapPayloadForJson(provider: GatewayProvider | string, bytes: Uint8Array): Uint8Array {
  if (provider !== "grokbuild" || bytes.byteLength === 0) return bytes;
  if (bytes.byteLength >= 5 && (bytes[0]! & ~0x03) === 0) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 5);
    const len = view.getUint32(1, false);
    if (len > 0 && 5 + len <= bytes.byteLength) {
      const raw = bytes.subarray(5, 5 + len);
      const decompressed = decompressConnectPayload(raw, (bytes[0]! & CONNECT_FLAG_COMPRESSED) !== 0);
      if (decompressed) return decompressed;
    }
  } else if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const decompressed = decompressConnectPayload(bytes, true);
    if (decompressed) return decompressed;
  }
  return bytes;
}

/** Scans only the prefix of a streamed request body before user message arrays (`contents`/`messages`/`input`/`prompt`). */
function scanThoughtLevelFromHead(
  provider: GatewayProvider | string,
  head: Uint8Array,
): { level?: ThoughtLevel; explicitNone?: boolean; persistentHead?: boolean } {
  if (head.byteLength === 0) return {};
  const raw = dec.decode(head);
  let cut = raw.length;
  for (const stop of ['"contents"', '"messages"', '"input"', '"prompt"']) {
    const idx = raw.indexOf(stop);
    if (idx !== -1 && idx < cut) cut = idx;
  }
  const safe = raw.slice(0, cut);
  const persistentHead = provider === "codex" && safe.includes(PERSISTENT_MODE_TAG);

  if (provider === "gemini") {
    const lvl = /"(?:thinkingLevel|thinking_level)"\s*:\s*"([^"\\]{1,32})"/i.exec(safe)?.[1];
    if (lvl) {
      const norm = normalizeThoughtLevel(lvl);
      if (norm !== "none") return { level: norm };
      if (isExplicitNoThought(lvl)) return { explicitNone: true };
    }
    const budget = /"(?:thinkingBudget|thinking_budget)"\s*:\s*(-?\d{1,12})/.exec(safe)?.[1];
    if (budget) {
      const fromBudget = thoughtLevelFromBudget(budget);
      if (fromBudget !== undefined) return fromBudget === "none" ? { explicitNone: true } : { level: fromBudget };
    }
    return { persistentHead };
  }

  const thinkingBlock = /"thinking"\s*:\s*\{([^{}]{0,256})\}/.exec(safe)?.[1];
  if (thinkingBlock) {
    const type = /"type"\s*:\s*"([^"\\]{1,32})"/i.exec(thinkingBlock)?.[1]?.toLowerCase();
    if (type === "disabled" || type === "none" || type === "off") return { explicitNone: true };
  }

  // OpenAI / Codex / Anthropic / general providers in head prefix before messages/input
  const effort = /"(?:reasoning_effort|reasoningEffort|effort)"\s*:\s*"([^"\\]{1,32})"/i.exec(safe)?.[1];
  if (effort) {
    const norm = normalizeThoughtLevel(effort);
    if (norm !== "none") return { level: norm };
    if (isExplicitNoThought(effort)) {
      if (provider === "codex" && isWireDisabledEffort(effort) && persistentHead) return { level: "persistent" };
      return { explicitNone: true };
    }
  }
  if (thinkingBlock) {
    const type = /"type"\s*:\s*"([^"\\]{1,32})"/i.exec(thinkingBlock)?.[1]?.toLowerCase();
    const budget = /"(?:budget_tokens|budgetTokens)"\s*:\s*(\d{1,12})/.exec(thinkingBlock)?.[1];
    if (budget) {
      const fromBudget = thoughtLevelFromBudget(budget);
      if (fromBudget !== undefined) return fromBudget === "none" ? { explicitNone: true } : { level: fromBudget };
    }
    if (type === "enabled" || type === "adaptive") return { level: "medium" };
  }
  const gemLvl = /"(?:thinkingLevel|thinking_level)"\s*:\s*"([^"\\]{1,32})"/i.exec(safe)?.[1];
  if (gemLvl) {
    const norm = normalizeThoughtLevel(gemLvl);
    if (norm !== "none") return { level: norm };
  }
  return { persistentHead };
}

function extractThoughtLevelFromHead(provider: GatewayProvider | string, head: Uint8Array, model?: string): ThoughtLevel {
  const suffixLevel = splitModelThoughtLevel(model).thoughtLevel;
  const scanned = scanThoughtLevelFromHead(provider, head);
  if (scanned.level) return scanned.level;
  if (scanned.explicitNone) return "none";
  return suffixLevel ?? "none";
}

/**
 * Extracts normalized `thought_level` from top-level or `request`-level sibling fields placed after a large
 * message array (`messages`/`input`/`contents`) at the tail of an oversized (`> 4 MiB`) JSON body.
 * Only parses slices after `],` that form valid JSON when wrapped in `{...}` or `{"request":{...}`:
 * any slice still inside an open array has an unmatched `]` and fails `JSON.parse`, preventing user-message spoofing.
 */
function extractThoughtLevelFromTail(
  provider: GatewayProvider | string,
  tail: Uint8Array,
  persistentHead: boolean,
): ThoughtLevel | undefined {
  if (tail.byteLength === 0) return undefined;
  const raw = dec.decode(tail);
  let pos = raw.lastIndexOf("]");
  let iterations = 0;
  while (pos >= 0 && iterations < 12) {
    iterations += 1;
    let comma = pos + 1;
    while (comma < raw.length && (raw[comma] === " " || raw[comma] === "\t" || raw[comma] === "\r" || raw[comma] === "\n")) comma += 1;
    if (raw[comma] === ",") {
      const rest = raw.slice(comma + 1);
      for (const prefix of ["{", '{"request":{']) {
        try {
          const parsed: unknown = JSON.parse(prefix + rest);
          if (!isObj(parsed)) continue;
          const level = extractThoughtLevelFromObject(provider, parsed, undefined);
          if (level !== undefined) {
            if (level === "none" && provider === "codex" && persistentHead && readOpenAiReasoning(parsed).wireDisabled) {
              return "persistent";
            }
            return level;
          }
        } catch {
          // Not a valid top-level or request-level object suffix.
        }
      }
    }
    if (pos <= 0) break;
    pos = raw.lastIndexOf("]", pos - 1);
  }
  return undefined;
}

/**
 * Extracts normalized `thought_level` from a gateway request (buffered bytes, streamed head, and/or model name).
 * Fast-paths large buffered bodies without thinking/reasoning keys so there is no extra JSON parse overhead.
 * When a buffered body exceeds `MAX_JSON_PARSE_BYTES` (4 MiB), falls back to bounded prefix (`64 KiB`) and
 * suffix (`64 KiB`) inspection so large contexts retain their effort label without full-body JSON parsing.
 */
export function extractThoughtLevel(input: {
  provider: GatewayProvider | string;
  model?: string;
  bodyBytes?: Uint8Array;
  bodyHead?: Uint8Array;
}): ThoughtLevel {
  const { provider, model, bodyBytes, bodyHead } = input;
  if (bodyBytes && bodyBytes.byteLength > 0) {
    const payload = unwrapPayloadForJson(provider, bodyBytes);
    if (payload.byteLength <= MAX_JSON_PARSE_BYTES) {
      let firstNonWs = 0;
      while (firstNonWs < payload.byteLength && (payload[firstNonWs] === 0x20 || payload[firstNonWs] === 0x09 || payload[firstNonWs] === 0x0a || payload[firstNonWs] === 0x0d)) {
        firstNonWs += 1;
      }
      if (firstNonWs < payload.byteLength && payload[firstNonWs] === 0x7b) {
        const shouldParse =
          payload.byteLength <= FAST_PARSE_LIMIT_BYTES ||
          mayContainThoughtConfig(Buffer.from(payload.buffer, payload.byteOffset + firstNonWs, payload.byteLength - firstNonWs));
        if (shouldParse) {
          try {
            const parsed: unknown = JSON.parse(dec.decode(payload.subarray(firstNonWs)));
            if (isObj(parsed)) return extractThoughtLevelFromObject(provider, parsed, model) ?? "none";
          } catch {
            // Fall through to suffix fallback.
          }
        }
      }
      return splitModelThoughtLevel(model).thoughtLevel ?? "none";
    }
    const headScan = scanThoughtLevelFromHead(provider, payload.subarray(0, FAST_PARSE_LIMIT_BYTES));
    if (headScan.level) return headScan.level;
    if (headScan.explicitNone) return "none";
    const tailLevel = extractThoughtLevelFromTail(
      provider,
      payload.subarray(Math.max(0, payload.byteLength - FAST_PARSE_LIMIT_BYTES)),
      headScan.persistentHead === true,
    );
    if (tailLevel !== undefined) return tailLevel;
    return splitModelThoughtLevel(model).thoughtLevel ?? "none";
  }
  if (bodyHead && bodyHead.byteLength > 0) {
    return extractThoughtLevelFromHead(provider, bodyHead, model);
  }
  return splitModelThoughtLevel(model).thoughtLevel ?? "none";
}
