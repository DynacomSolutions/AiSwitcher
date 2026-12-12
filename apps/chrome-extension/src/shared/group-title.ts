/**
 * The title of an agent tab group in Chrome. A verified thread title is shown as it is. A fallback label from the shim
 * (`Claude in <folder> (<hash>)`, `Claude in (<hash>)`, `Codex (<hash>)`, with or without a hash) or a bare technical id
 * (`thread:`, `delegated-task:`, `t3h:`, `mcp:launch:` ids, UUIDs, long hex) is never shown: it becomes the folder name,
 * or "Agent tabs" when no folder is known.
 *
 * A fallback title is display only. It never identifies a group: a session never joins a group because its title equals
 * "Agent tabs" or a folder name, since a group of the user or of an unrelated chat can carry the same text.
 */
const TOOLS = "Claude|Codex|Kimi|Z\\.ai|Grok|OpenCode|Gemini|Agent";
/** The short session hash the shim adds. A label cut at 60 code points may lose the closing bracket or digits. */
const HASH_SUFFIX = /\s*\((?:[0-9a-f]+\)?)?$/i;
const FALLBACK = new RegExp(`^(?:${TOOLS})(?: in(?: (.*))?)?$`, "i");
const TECHNICAL = /^(?:(?:thread|delegated-task|t3h|mcp|launch|session|chat)(?::[^\s:]+)+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;
export const GENERIC_GROUP_TITLE = "Agent tabs";

function parseFallback(label: string): { folder: string } | undefined {
  const t = label.trim();
  const m = FALLBACK.exec(t.replace(HASH_SUFFIX, ""));
  if (!m) return undefined;
  return { folder: (m[1] ?? "").trim() };
}

/** True when the label is a shim fallback or a technical id: it is not a verified thread title. */
export function isFallbackLabel(label: string): boolean {
  const t = label.trim();
  return t === "" || parseFallback(t) !== undefined || TECHNICAL.test(t);
}

/** True when a title in Chrome is one this module made for a fallback: it may be replaced by a verified title. */
export function isProvisionalTitle(title: string): boolean {
  return title === "" || title === GENERIC_GROUP_TITLE || isFallbackLabel(title);
}

/** The readable group title for a session label. */
export function groupTitle(label: string): string {
  const t = label.trim();
  if (t === "") return GENERIC_GROUP_TITLE;
  const f = parseFallback(t);
  if (f) return f.folder || GENERIC_GROUP_TITLE;
  return TECHNICAL.test(t) ? GENERIC_GROUP_TITLE : t;
}
