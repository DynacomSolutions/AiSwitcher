/** One model id check for usage, pricing and sessions.
 *
 * Some sources write placeholder model ids: Claude Code writes `<synthetic>`
 * on messages it makes locally, and other sources leave the id empty or write
 * `unknown`. These are not models. Tokens and cost on such a row still count
 * in every total, so a row is never dropped when it holds usage. It is folded
 * under {@link NO_MODEL_LABEL} instead, which the web UI leaves out of model
 * filters. A row with no tokens and no cost goes away. */

/** The fixed model name for usage whose source reported no real model. */
export const NO_MODEL_LABEL = "(no model reported)";

/** False for a missing or empty id, `unknown`, `<synthetic>` and any id wholly in angle brackets. */
export function isReportableModel(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "unknown") return false;
  if (trimmed === NO_MODEL_LABEL) return false;
  return !(trimmed.startsWith("<") && trimmed.endsWith(">"));
}

/** The id itself when it names a model, else {@link NO_MODEL_LABEL}. */
export function reportableModelOrLabel(id: unknown): string {
  return isReportableModel(id) ? id : NO_MODEL_LABEL;
}

interface FoldableEntry {
  client?: string;
  model: string;
  provider: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  messageCount: number;
  cost: number;
}

const VALUE_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "cost"] as const;
const NUMERIC = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "messageCount", "cost"] as const;

/** Fold junk-model entries under {@link NO_MODEL_LABEL}, merging entries that
 * then share client and provider. Label entries with no tokens and no cost
 * are dropped, even when they count messages. Sums are unchanged. Real-model entries pass through untouched,
 * in order. */
export function foldJunkModels<T extends FoldableEntry>(entries: readonly T[]): T[] {
  if (entries.every((e) => isReportableModel(e.model))) return entries as T[];
  const out: T[] = [];
  const folded = new Map<string, T>();
  for (const entry of entries) {
    if (isReportableModel(entry.model)) { out.push(entry); continue; }
    const key = `${entry.client ?? ""}\0${entry.provider}`;
    const have = folded.get(key);
    if (!have) {
      const copy = { ...entry, model: NO_MODEL_LABEL };
      folded.set(key, copy);
      out.push(copy);
    } else {
      for (const f of NUMERIC) have[f] += entry[f];
    }
  }
  // A label row that holds no tokens and no cost goes away. Its message count
  // is only a count of local placeholder messages, so it does not keep the row.
  return out.filter((e) => e.model !== NO_MODEL_LABEL || VALUE_FIELDS.some((f) => e[f] !== 0));
}
