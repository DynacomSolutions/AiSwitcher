/**
 * Pure text edits for the `ais-browser` MCP entry in a client's config file. No I/O here: the command
 * (`src/cli/browser/mcp-config.ts`) reads and writes the files.
 *
 * - TOML clients (Codex, Grok) get a managed block between two marker lines. The first marker keeps its old
 *   `codex-config` wording, because blocks written by earlier builds carry it.
 * - JSON clients (OpenCode, Kimi, agy, Crush) get one key set at a path. The entry is ours when its URL ends with
 *   `/browser/mcp`. Any other entry of that name is foreign and is never changed.
 */

export const BEGIN = "# >>> ais-browser (managed by ais browser codex-config) >>>";
export const END = "# <<< ais-browser <<<";

/** The marker lines of a managed block. Each TOML client has its own pair, so one client never strips another's block. */
export interface Markers {
  begin: string;
  end: string;
}
/** Codex keeps the first marker pair: blocks written by earlier builds carry it. */
export const CODEX_MARKERS: Markers = { begin: BEGIN, end: END };
export const GROK_MARKERS: Markers = { begin: "# >>> ais-browser (managed by ais browser mcp-config, grok) >>>", end: "# <<< ais-browser (grok) <<<" };

/** `text` without the managed block of `markers`. */
export function stripBlock(text: string, markers: Markers = CODEX_MARKERS): string {
  const a = text.indexOf(markers.begin);
  if (a < 0) return text;
  const e = text.indexOf(markers.end, a);
  if (e < 0) return text;
  return `${text.slice(0, a)}${text.slice(e + markers.end.length).replace(/^\n/, "")}`.replace(/\n{3,}/g, "\n\n");
}

/**
 * True when the config has its own `ais-browser` server outside the managed block: a table header in any quoting
 * (`[mcp_servers.ais-browser]`, `['ais-browser']`, `["ais-browser"]`, also sub-tables), an inline entry under `[mcp_servers]`,
 * or a dotted key (`mcp_servers.ais-browser.url = ...`, `mcp_servers."ais-browser" = {...}`).
 */
export function hasForeignEntry(text: string, markers: Markers = CODEX_MARKERS): boolean {
  const name = `(?:ais-browser|"ais-browser"|'ais-browser')`;
  const header = new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${name}\\s*[\\].]`, "m");
  const dotted = new RegExp(`^\\s*mcp_servers\\s*\\.\\s*${name}\\s*[.=]`, "m");
  const rest = stripBlock(text, markers);
  if (header.test(rest) || dotted.test(rest)) return true;
  // An inline entry inside a `[mcp_servers]` table.
  let inServers = false;
  for (const line of rest.split("\n")) {
    const t = line.trim();
    const h = /^\[\s*([^\]]*?)\s*\]\s*(?:#.*)?$/.exec(t);
    if (h && !t.startsWith("[[")) inServers = h[1] === "mcp_servers";
    else if (inServers && new RegExp(`^${name}\\s*(?:[.=])`).test(t)) return true;
  }
  return false;
}

/** `text` with the managed block replaced by `block`, or removed when `block` is undefined. */
export function applyBlock(text: string, block: string | undefined, markers: Markers = CODEX_MARKERS): string {
  const base = stripBlock(text, markers).replace(/\n*$/, "\n");
  return block ? `${base === "\n" ? "" : `${base}\n`}${block}` : base === "\n" ? "" : base;
}

/** The managed block for a TOML client: the table lines between the two markers. */
export function tomlBlock(lines: string[], markers: Markers = CODEX_MARKERS): string {
  return [markers.begin, ...lines, markers.end, ""].join("\n");
}

/** A JSON string literal, which is also a valid TOML basic string for the values used here. */
export const tomlString = (s: string): string => JSON.stringify(s);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** True for an entry this command wrote: an object whose URL ends with the gateway browser path. */
export function isOurJsonEntry(v: unknown): boolean {
  if (!isObj(v)) return false;
  const url = typeof v.url === "string" ? v.url : typeof v.serverUrl === "string" ? v.serverUrl : "";
  return /\/browser\/mcp\/?$/.test(url);
}

export interface JsonEdit {
  text: string;
  /** An entry of that name exists that this command did not write. Nothing was changed. */
  foreign: boolean;
}

/** Throws when `text` is not a JSON object (a client file with comments or a different root is not touched). */
export function applyJsonEntry(text: string, path: string[], value: Json | undefined): JsonEdit {
  let root: Json;
  if (text.trim() === "") root = {};
  else {
    const parsed: unknown = JSON.parse(text);
    if (!isObj(parsed)) throw new Error("not a JSON object");
    root = parsed;
  }
  const key = path[path.length - 1]!;
  const parents: Json[] = [root];
  let cur: Json = root;
  for (const step of path.slice(0, -1)) {
    const next = cur[step];
    if (next === undefined) {
      if (value === undefined) return { text, foreign: false };
      cur[step] = {};
    } else if (!isObj(next)) throw new Error(`${step} is not an object`);
    cur = cur[step] as Json;
    parents.push(cur);
  }
  if (cur[key] !== undefined && !isOurJsonEntry(cur[key])) return { text, foreign: true };
  if (value === undefined) {
    if (cur[key] === undefined) return { text, foreign: false };
    delete cur[key];
    // Drop the empty tables this entry sat in.
    for (let i = parents.length - 1; i > 0 && Object.keys(parents[i]!).length === 0; i--) delete parents[i - 1]![path[i - 1]!];
  } else cur[key] = value;
  return { text: `${JSON.stringify(root, null, 2)}\n`, foreign: false };
}
