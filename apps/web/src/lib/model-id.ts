/** Mirrors `src/shared/model-id.ts`, which the web bundle cannot import.
 * Keep the two in step. The server folds placeholder model ids under
 * `NO_MODEL_LABEL`, so a model filter must never offer them as a model. */
export const NO_MODEL_LABEL = "(no model reported)";

/** False for an empty id, `unknown`, `<synthetic>`, any id wholly in angle brackets and the fixed no-model label. */
export function isReportableModel(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "unknown" || trimmed === NO_MODEL_LABEL) return false;
  return !(trimmed.startsWith("<") && trimmed.endsWith(">"));
}
