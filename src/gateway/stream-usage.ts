import { skipJsonWhitespace } from "./model-scan.ts";

type JsonObject = Record<string, unknown>;

const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;

export interface StreamFlags {
  stream: boolean | null;
  includeUsageSet: boolean | null;
}

/**
 * Finds the last top-level stream_options member in validated JSON.
 * The original text preserves large integers, duplicate keys and all other request fields.
 */
function optionsStart(json: string): number {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < json.length; i++) {
    const ch = json[i];
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === '"') {
      const key = i;
      while (json[++i] !== '"') if (json[i] === "\\") i++;
      if (depth !== 1) continue;
      let next = i + 1;
      while (/\s/.test(json[next] ?? "")) next++;
      if (json[next] !== ":" || JSON.parse(json.slice(key, i + 1)) !== "stream_options") continue;
      do { next++; } while (/\s/.test(json[next] ?? ""));
      start = next;
    }
  }
  return start;
}

/** Reads two booleans. A rewrite is possible only for a complete UTF-8 JSON object. */
export function streamUsage(bytes: Uint8Array | undefined, inject = false): { flags: StreamFlags; rewritten?: Uint8Array } {
  const flags: StreamFlags = { stream: null, includeUsageSet: null };
  if (!bytes || bytes[skipJsonWhitespace(bytes, 0)] !== 0x7b) return { flags };
  try {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const root = object(JSON.parse(json));
    if (!root) return { flags };
    const options = object(root.stream_options);
    flags.stream = root.stream === undefined ? false : typeof root.stream === "boolean" ? root.stream : null;
    flags.includeUsageSet = options !== undefined && Object.hasOwn(options, "include_usage");
    if (!inject || flags.stream !== true || flags.includeUsageSet) return { flags };
    if (!options && Object.hasOwn(root, "stream_options")) return { flags };
    const at = options ? optionsStart(json) : json.indexOf("{");
    if (json[at] !== "{") return { flags };
    const member = options ? '"include_usage":true' : '"stream_options":{"include_usage":true}';
    const comma = options && Object.keys(options).length === 0 ? "" : ",";
    const rewritten = new TextEncoder().encode(json.slice(0, at + 1) + member + comma + json.slice(at + 1));
    return { flags, rewritten };
  } catch {
    return { flags };
  }
}
