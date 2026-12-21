/**
 * Generic, provider-agnostic display-label normaliser for model IDs.
 *
 * Preserves any human-readable label supplied by upstream. When upstream omits a label
 * or returns a raw slug identical to the model ID (with or without a leading provider
 * or `models/` prefix), derives a clean display label from generic token rules without
 * per-model hardcoding or static allowlists.
 */

const UPPERCASE_ACRONYMS = new Set([
  "gpt",
  "glm",
  "oss",
  "ai",
  "vl",
  "tts",
  "stt",
  "ocr",
  "llm",
  "moe",
  "fp8",
  "fp16",
  "bf16",
  "int4",
  "int8",
]);

/** Acronyms that conventionally join with a following version number using a hyphen (e.g. `GPT-5.6`, `GLM-5.2`). */
const HYPHEN_BEFORE_VERSION = new Set(["GPT", "GLM"]);

/** Strips a leading provider/route prefix (`models/`, `gateway/`, `opencode-go/`, etc.) when a non-empty model tail remains. */
export function stripModelIdPrefix(raw: string): string {
  const trimmed = raw.trim();
  const slash = trimmed.lastIndexOf("/");
  if (slash >= 0 && slash < trimmed.length - 1) return trimmed.slice(slash + 1);
  return trimmed;
}

/** True when `label` is missing, blank, or just a raw copy of `id` (with or without a leading prefix). */
export function isRawModelLabel(label: string | null | undefined, id: string): boolean {
  if (typeof label !== "string") return true;
  const trimmed = label.trim();
  if (trimmed === "") return true;
  const trimmedId = id.trim();
  if (trimmed === trimmedId) return true;
  const strippedLabel = stripModelIdPrefix(trimmed);
  const strippedId = stripModelIdPrefix(trimmedId);
  return strippedLabel === strippedId;
}

function formatToken(token: string): string {
  // Pure numeric or dotted version (e.g. `5`, `5.6`, `2.5`)
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  const lower = token.toLowerCase();
  if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase();
  // Short letter+version codes (e.g. `k3`, `k3.1`, `o3`, `r1`, `v2`, `a3b`)
  if (/^[a-z]\d+(?:\.\d+)*[a-z]?$/i.test(token)) return token.toUpperCase();
  // Size / context / variant numeric suffixes (e.g. `256k` -> `256K`, `1m` -> `1M`, `70b` -> `70B`, `4.6v` -> `4.6V`)
  if (/^\d+(?:\.\d+)?[kmbtv]$/i.test(token)) return token.toUpperCase();
  // Preserve already mixed-case tokens (e.g. `SubQ`, `DeepSeek`, `OpenAI`)
  if (/[A-Z]/.test(token) && /[a-z]/.test(token)) return token;
  return token[0]!.toUpperCase() + token.slice(1).toLowerCase();
}

/** Converts a raw model ID slug into a human-readable display label using generic token rules. */
export function formatModelIdAsLabel(id: string): string {
  const stripped = stripModelIdPrefix(id).replace(/^[a-z]+\.(?=[a-z])/i, "");
  if (stripped === "") return id.trim();
  // Already contains spaces: treat as human-readable text.
  if (/\s/.test(stripped)) return stripped;

  // Strip trailing 8-digit YYYYMMDD release date suffix when preceded by `-` or `_`.
  const withoutDate = stripped.replace(/[-_](?:19|20)\d{6}$/, "");
  const base = withoutDate.length > 0 ? withoutDate : stripped;

  const rawTokens = base.split(/[-_]+/).filter((t) => t.length > 0);
  if (rawTokens.length === 0) return stripped;

  // Merge adjacent short numeric tokens into dotted versions (e.g. `5`, `6` -> `5.6`; `3`, `7` -> `3.7`).
  const merged: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    let cur = rawTokens[i]!;
    if (/^\d{1,2}$/.test(cur)) {
      while (i + 1 < rawTokens.length && /^\d{1,2}$/.test(rawTokens[i + 1]!)) {
        cur = `${cur}.${rawTokens[i + 1]!}`;
        i++;
      }
    }
    merged.push(cur);
  }

  const formatted = merged.map(formatToken);
  let out = formatted[0]!;
  for (let i = 1; i < formatted.length; i++) {
    const prev = formatted[i - 1]!;
    const cur = formatted[i]!;
    const joiner = HYPHEN_BEFORE_VERSION.has(prev) && /^\d/.test(cur) ? "-" : " ";
    out += joiner + cur;
  }
  return out;
}

/**
 * Returns the first candidate label that is present and meaningfully distinct from the raw `id`;
 * otherwise normalises `id` via `formatModelIdAsLabel`.
 */
export function resolveModelDisplayLabel(id: string, ...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (!isRawModelLabel(candidate, id)) return candidate!.trim();
  }
  return formatModelIdAsLabel(id);
}

/**
 * Returns a human-readable display label for a model.
 * Preserves `existing` when it is present and meaningfully distinct from the raw `id`;
 * otherwise normalises `id` via `formatModelIdAsLabel`.
 */
export function normaliseModelDisplayLabel(id: string, existing?: string | null): string {
  return resolveModelDisplayLabel(id, existing);
}
