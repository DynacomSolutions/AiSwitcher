/**
 * The title of an agent tab group in Chrome. A verified thread title is shown as it is. A fallback label from the shim
 * (`Claude in <folder> (<hash>)`, `Codex (<hash>)`) or a bare technical id is never shown: it becomes the folder name,
 * or "Agent tabs" when no folder is known.
 */
const TOOLS = "Claude|Codex|Kimi|Z\\.ai|Grok|OpenCode|Gemini|Agent";
const FALLBACK = new RegExp(`^(?:${TOOLS})(?: in (.+?))?(?: \\([0-9a-f]{4,}\\))?$`, "i");
const TECHNICAL = /^(?:(?:thread|delegated-task|t3h):\S+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;
export const GENERIC_GROUP_TITLE = "Agent tabs";

/** True when the label is a shim fallback or a technical id: it is not a verified thread title. */
export function isFallbackLabel(label: string): boolean {
  const t = label.trim();
  return t === "" || FALLBACK.test(t) || TECHNICAL.test(t);
}

/** The readable group title for a session label. */
export function groupTitle(label: string): string {
  const t = label.trim();
  if (t === "") return GENERIC_GROUP_TITLE;
  const m = FALLBACK.exec(t);
  if (m) return m[1]?.trim() || GENERIC_GROUP_TITLE;
  return TECHNICAL.test(t) ? GENERIC_GROUP_TITLE : t;
}
