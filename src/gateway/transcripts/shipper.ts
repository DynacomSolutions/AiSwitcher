import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { copyFile, lstat, mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexSessionMetaId, codexSessionMetaProject } from "../../cli/sessions/codex.ts";
import { absoluteProjectPath, projectFromCwd } from "../../cli/sessions/indexer-shared.ts";
import { contextOfKnown } from "../../shared/project-context.ts";
import { validProjectLabel } from "../../shared/project-label.ts";
import { metadataFromSystemText } from "../session-key.ts";
import { buildKnownProjectIndex, decodeProjectKey, labelFromCwd, type KnownProjectIndex } from "../transcript-project.ts";
import {
  isSqliteTranscript,
  partObjectKey,
  walkTranscripts,
  type TranscriptFile,
  type WalkTranscriptsStats,
} from "./classify.ts";
import type { NodeProgress, PartRecord, TranscriptFileRow, TranscriptIndex } from "./index-store.ts";
import { ObjectStoreError, type ObjectStore } from "./object-store.ts";
import { openTranscript, UnsafeFile } from "./safe-open.ts";
import { MAX_PART_PLAIN_BYTES, sealPart, sha256Hex } from "./seal.ts";

/**
 * The transcript shipper: ships the bytes of every transcript file under a read-only root to the object store, as append-only
 * parts, and records each part in the Postgres index (board row 23.451, release 2).
 *
 * Rules (never weaken):
 * - Local files are opened for reading only (`safe-open.ts`: no write, no symlink, no FIFO, same inode as the listing, real
 *   path under the root). The shipper never writes, renames, truncates or deletes one.
 * - A part is a byte range cut at a line end, gzipped (and optionally age encrypted when `recipient` is set via
 *   `AIS_TRANSCRIPT_ENCRYPT=1`/`true`). The object goes first, the index row second, so the index names no missing object.
 *   A crash between the two leaves an unreferenced object (its key holds a random nonce), and the next pass ships the range
 *   again under a new key.
 * - Objects are never overwritten and never deleted: every write has a fresh random key.
 * - A file that shrank, or whose head or last shipped bytes changed, is `diverged`: the old generation stays as it is, and the
 *   new content ships as the next generation from byte 0.
 */

export interface ShipperOptions {
  root: string;
  node: string;
  index: TranscriptIndex;
  store: ObjectStore;
  concurrency: number;
  flushGapMs: number;
  settleMs: number;
  partBytes: number;
  retryMs: number;
  /** Optional public age recipient (`age1...`). Undefined stores plain `.jsonl.gz` / `.sqlite.gz`. The shipper never holds the private key. */
  recipient?: string;
  /** Optional temp directory for SQLite online `VACUUM INTO` snapshots (defaults to `os.tmpdir()`). */
  snapshotTempDir?: string;
  walk?: typeof walkTranscripts;
  now?: () => number;
  log?: (message: string) => void;
}

const HEAD_BYTES = 4096;
/** One line longer than this is cut at the limit, not at a line end. It is also the largest part. */
const MAX_LINE_BYTES = MAX_PART_PLAIN_BYTES;
/** Bytes of a part that the event time scan decodes at each end. */
const TIME_WINDOW_BYTES = 64 * 1024;
/** Bytes of a part that the project detector decodes when a file has no detected project yet. */
const PROJECT_SCAN_BYTES = 256 * 1024;
/** Current transcript metadata extraction schema version (migration 0055). Bump to re-backfill already-shipped files. */
export const TRANSCRIPT_METADATA_VERSION = 5;
const MAX_EVENT_MS = 4_102_444_800_000;
const validEventMs = (ms: number): number | null => (Number.isFinite(ms) && ms > 0 && ms < MAX_EVENT_MS ? ms : null);
/** A dependency call that takes longer than this fails, so a hung connection is an error and not a stuck loop. */
const PG_TIMEOUT_MS = 60_000;
const MAX_RETRY_MS = 15 * 60_000;
const SAVE_EVERY_MS = 10_000;
const SCAN_BATCH_SIZE = 64;

const sha256 = sha256Hex;

/** A one-at-a-time lock. A part that outgrows the normal size takes it, so only one large buffer set is live. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((r) => (release = r));
    const prev = this.tail;
    this.tail = prev.then(() => next);
    await prev;
    return release;
  }
}

const withTimeout = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

function countLines(b: Uint8Array): number {
  let n = 0;
  for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) n += 1;
  return b[b.length - 1] === 10 ? n : n + 1;
}

export interface ScanResult extends NodeProgress {
  shippedParts: number;
  shippedBytes: number;
  failures: number;
  walkStats?: WalkTranscriptsStats;
}

export interface ShipperHealth {
  ok: boolean;
  reasons: string[];
}

/** Why a file was skipped by the open checks, for the log and the metric. Never a path. */
export interface SkipCounts {
  total: number;
}

interface Tracked {
  row: TranscriptFileRow;
}

class Diverged extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** An error text with no path, endpoint or secret: its class and code only. */
export function safeError(err: unknown): string {
  if (err instanceof ObjectStoreError) return err.message;
  const e = err as { name?: unknown; code?: unknown } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.code === "string" || typeof e?.code === "number" ? ` (${e.code})` : "";
  return `${name}${code}`;
}

const trackKey = (r: { tool: string; identity: string; projectKey: string; sessionId: string }): string => `${r.tool}\u0000${r.identity}\u0000${r.projectKey}\u0000${r.sessionId}`;

/** The time of the first line that has a `timestamp`, `created_at`, `createdAt`, `updated_at`, `updatedAt`, `ts`, or `time`. */
function eventTimeOf(lines: string[]): number | null {
  for (const line of lines) {
    if (
      !line.includes("\"timestamp\"") &&
      !line.includes("\"created_at\"") &&
      !line.includes("\"createdAt\"") &&
      !line.includes("\"updated_at\"") &&
      !line.includes("\"updatedAt\"") &&
      !line.includes("\"ts\"") &&
      !line.includes("\"time\"")
    ) continue;
    try {
      const obj = JSON.parse(line) as {
        timestamp?: unknown;
        created_at?: unknown;
        createdAt?: unknown;
        updated_at?: unknown;
        updatedAt?: unknown;
        ts?: unknown;
        time?: unknown;
      };
      const t = obj.timestamp ?? obj.created_at ?? obj.createdAt ?? obj.updated_at ?? obj.updatedAt ?? obj.ts ?? obj.time;
      const ms = typeof t === "string" || typeof t === "number" ? new Date(t).getTime() : NaN;
      if (Number.isFinite(ms) && ms > 0 && ms < MAX_EVENT_MS) return ms;
    } catch {
      // A torn or foreign line has no time.
    }
  }
  return null;
}

const TRANSCRIPT_CWD_KEYS = ["cwd", "workingDirectory", "working_directory", "workdir", "workDir", "workspace", "workspacePath", "projectRoot", "repoRoot"] as const;
const TRANSCRIPT_NESTED_KEYS = ["payload", "info", "meta", "metadata", "session", "context", "environment", "event"] as const;
const TOOL_PATH_ARG_KEYS = ["Path", "DirectoryPath", "SearchPath", "TargetFile", "Cwd", "AbsolutePath", "cwd", "path", "file_path", "directory", "notebook_path", "workdir", "workDir", "target_file"] as const;
export const CANONICAL_REPO_PATH_RE = /\/repositories\/(?:\.worktrees\/[^./\s"'<>()[\]`,;:]+\/[^/\s"'<>()[\]`,;:]+\/\.?[A-Za-z0-9_-][^/\s"'<>()[\]`,;:]*|[^./\s"'<>()[\]`,;:]+\/\.?[A-Za-z0-9_-][^/\s"'<>()[\]`,;:]*)/g;
/** A repo-local worktree folder (`<repo>/.worktrees/<task>`): the repository is the folder before `.worktrees`. */
const REPO_LOCAL_WORKTREE_RE = /\/[A-Za-z0-9_][A-Za-z0-9._-]*\/\.worktrees\/[^/\s"'<>()[\]`,;:]+/g;

/** Strips trailing prose punctuation (`.`, `,`, `;`, `:`, `)`, `]`, `'`, `"`) from an extracted repo path or label. */
export function stripTrailingRepoPunctuation(raw: string): string {
  return raw.replace(/[.,;:)\]'"]+$/u, "");
}

const PATH_TOKEN_DELIMITERS = new Set([" ", "\t", "\r", "\n", '"', "'", "<", ">", "(", ")", "[", "]", "`", ",", ";", "=", "|", "{", "}"]);
const URL_OR_HOST_PREFIX = /^(?:(?!file:\/\/)[a-z][a-z0-9+.-]*:\/\/|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?\/)/iu;

/**
 * True when the `/repositories/...` or `/.worktrees/...` match at `index` is the tail of a URL (`https://docs.example.test/en/repositories/a/b`)
 * or of a host-led path (`docs.example.test/repositories/a/b`), not a filesystem path. A `file://` URL is a filesystem path: it is not rejected. The token before the match is read back to the
 * previous delimiter: a URL scheme or a leading host name in it means the match is a web page.
 */
function isUrlPathMatch(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && !PATH_TOKEN_DELIMITERS.has(text[start - 1]!)) start -= 1;
  const prefix = text.slice(start, index);
  return prefix !== "" && URL_OR_HOST_PREFIX.test(prefix + "/");
}

/** Extracts normalized `org/repo` labels from canonical repository/worktree paths embedded in text. */
export function extractCanonicalRepoProjects(rawText: string, known?: Iterable<string>): string[] {
  if (!rawText.includes("/repositories/") && !rawText.includes("/.worktrees/")) return [];
  const context = contextOfKnown(known);
  const out: string[] = [];
  const canonicalRanges: Array<[number, number]> = [];
  for (const m of rawText.matchAll(CANONICAL_REPO_PATH_RE)) {
    if (isUrlPathMatch(rawText, m.index ?? 0)) continue;
    canonicalRanges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
    const cleaned = stripTrailingRepoPunctuation(m[0]);
    const p = validProjectLabel(projectFromCwd(cleaned, context), context);
    if (p) out.push(p);
  }
  // A repo-local worktree names its repository only through the one known owner of that repository: no owner map, no label.
  if (context && context.repoOwners.size > 0 && rawText.includes("/.worktrees/")) {
    for (const m of rawText.matchAll(REPO_LOCAL_WORKTREE_RE)) {
      const at = m.index ?? 0;
      // A folder inside a canonical `repositories/...` match is already counted once.
      if (canonicalRanges.some(([from, to]) => at >= from && at < to)) continue;
      if (isUrlPathMatch(rawText, at)) continue;
      const p = validProjectLabel(projectFromCwd(stripTrailingRepoPunctuation(m[0]), context), context);
      if (p) out.push(p);
    }
  }
  return out;
}

function unquoteArgValue(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let v = raw.trim();
  if (v.length >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === "string") v = parsed.trim();
    } catch {
      v = v.slice(1, -1).trim();
    }
  }
  return absoluteProjectPath(v);
}

function projectFromStructuredEntry(obj: Record<string, unknown>, known?: KnownProjectIndex): string | undefined {
  for (const key of TRANSCRIPT_CWD_KEYS) {
    const val = obj[key];
    if (typeof val !== "string") continue;
    const p = labelFromCwd(val, known);
    if (p) return p;
  }
  if (typeof obj.project === "string") {
    const cleaned = stripTrailingRepoPunctuation(obj.project);
    const p = labelFromCwd(cleaned, known) ?? validProjectLabel(cleaned);
    if (p) return p;
  }
  return undefined;
}

function recordProjectHit(counts: Map<string, number>, list: string[], project: string): void {
  counts.set(project, (counts.get(project) ?? 0) + 1);
  list.push(project);
}

function collectToolArgsObject(
  argsObj: Record<string, unknown>,
  toolCallCounts: Map<string, number>,
  lineToolProjects: string[],
  known?: KnownProjectIndex,
): void {
  const checkedPathKeys = new Set<string>();
  for (const k of TOOL_PATH_ARG_KEYS) {
    checkedPathKeys.add(k);
    const pth = unquoteArgValue(argsObj[k]);
    if (!pth) continue;
    const p = labelFromCwd(stripTrailingRepoPunctuation(pth), known);
    if (p) recordProjectHit(toolCallCounts, lineToolProjects, p);
  }
  for (const [k, val] of Object.entries(argsObj)) {
    if (checkedPathKeys.has(k) || typeof val !== "string" || val.length === 0) continue;
    for (const p of extractCanonicalRepoProjects(val, known)) {
      recordProjectHit(toolCallCounts, lineToolProjects, p);
    }
  }
}

function parseArgsRecord(rawArgs: unknown): Record<string, unknown> | undefined {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string" && rawArgs.startsWith("{")) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Ignore malformed JSON arguments.
    }
  }
  return undefined;
}

function collectToolCallPaths(
  tc: unknown,
  toolCallCounts: Map<string, number>,
  lineToolProjects: string[],
  known?: KnownProjectIndex,
): void {
  if (!tc || typeof tc !== "object") return;
  const obj = tc as { args?: unknown; arguments?: unknown; input?: unknown; function?: { arguments?: unknown } };
  const argsObj =
    parseArgsRecord(obj.args) ??
    parseArgsRecord(obj.input) ??
    parseArgsRecord(obj.arguments) ??
    parseArgsRecord(obj.function?.arguments);
  if (argsObj) {
    collectToolArgsObject(argsObj, toolCallCounts, lineToolProjects, known);
  } else if (typeof obj.input === "string") {
    for (const p of extractCanonicalRepoProjects(obj.input, known)) {
      recordProjectHit(toolCallCounts, lineToolProjects, p);
    }
  }
}

function collectContentBlockToolUses(
  raw: unknown,
  toolCallCounts: Map<string, number>,
  lineToolProjects: string[],
  known?: KnownProjectIndex,
): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { type?: unknown; input?: unknown };
    if (rec.type === "tool_use" && rec.input !== undefined) {
      collectToolCallPaths({ input: rec.input }, toolCallCounts, lineToolProjects, known);
    }
  }
}

function textStringsFromCandidate(raw: unknown): string[] {
  if (typeof raw === "string") return raw.length > 0 ? [raw] : [];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0) {
      out.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as { text?: unknown; content?: unknown };
      if (typeof rec.text === "string" && rec.text.length > 0) out.push(rec.text);
      else if (typeof rec.content === "string" && rec.content.length > 0) out.push(rec.content);
    }
  }
  return out;
}

export interface TranscriptLineProjects {
  directProject?: string;
  toolProjects: string[];
  contentProjects: string[];
}

function pickPlurality(
  counts: ReadonlyMap<string, number>,
  tieBreaker?: ReadonlyMap<string, number>,
): string | undefined {
  if (counts.size === 0) return undefined;
  if (counts.size === 1) return counts.keys().next().value;
  let bestCount = 0;
  let leaders: string[] = [];
  for (const [proj, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      leaders = [proj];
    } else if (count === bestCount) {
      leaders.push(proj);
    }
  }
  if (leaders.length === 1) return leaders[0];
  if (tieBreaker && leaders.length > 1) {
    let bestTie = -1;
    let tieLeaders: string[] = [];
    for (const proj of leaders) {
      const score = tieBreaker.get(proj) ?? 0;
      if (score > bestTie) {
        bestTie = score;
        tieLeaders = [proj];
      } else if (score === bestTie) {
        tieLeaders.push(proj);
      }
    }
    if (tieLeaders.length === 1 && bestTie > 0) return tieLeaders[0];
  }
  return undefined;
}

/**
 * Streaming project tracker over parsed JSONL transcript entries.
 * Tracks structured `cwd`/`project` headers, `tool_use` / `tool_calls` repo paths, and canonical
 * repository paths in text content across an entire transcript with bounded memory.
 */
export class TranscriptProjectTracker {
  private directProject: string | undefined;
  private firstLine = true;
  private conflictingHeader = false;
  private readonly known: KnownProjectIndex;
  private readonly toolCallCounts = new Map<string, number>();
  private readonly contentCounts = new Map<string, number>();

  /** `known` (`org/repo` labels) enables matching legacy working folders that `projectFromCwd` rejects. */
  constructor(known?: Iterable<string>, private readonly codexSessionId?: string) {
    this.known = buildKnownProjectIndex(known);
  }

  observeEntry(entry: Record<string, unknown>): TranscriptLineProjects {
    const toolProjects: string[] = [];
    const contentProjects: string[] = [];

    let direct = projectFromStructuredEntry(entry, this.known);
    if (!direct && entry.agentsMdFiles && typeof entry.agentsMdFiles === "object" && !Array.isArray(entry.agentsMdFiles)) {
      for (const filePath of Object.keys(entry.agentsMdFiles as Record<string, unknown>)) {
        if (!filePath.startsWith("/")) continue;
        const p = labelFromCwd(stripTrailingRepoPunctuation(filePath), this.known);
        if (p) {
          direct = p;
          break;
        }
      }
    }
    if (!direct) {
      for (const nk of TRANSCRIPT_NESTED_KEYS) {
        const nested = entry[nk];
        if (!nested || typeof nested !== "object" || Array.isArray(nested)) continue;
        const found = projectFromStructuredEntry(nested as Record<string, unknown>, this.known);
        if (found) {
          direct = found;
          break;
        }
      }
    }

    const msg = entry.message && typeof entry.message === "object" && !Array.isArray(entry.message) ? (entry.message as Record<string, unknown>) : undefined;
    const ev = entry.event && typeof entry.event === "object" && !Array.isArray(entry.event) ? (entry.event as Record<string, unknown>) : undefined;
    const payload = entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload) ? (entry.payload as Record<string, unknown>) : undefined;

    // Anthropic `tool_use` content blocks (Claude transcripts).
    collectContentBlockToolUses(entry.content, this.toolCallCounts, toolProjects, this.known);
    collectContentBlockToolUses(msg?.content, this.toolCallCounts, toolProjects, this.known);
    collectContentBlockToolUses(payload?.content, this.toolCallCounts, toolProjects, this.known);

    // OpenAI / Kimi / Grok `tool_calls` arrays.
    const calls = Array.isArray(entry.tool_calls)
      ? entry.tool_calls
      : Array.isArray(msg?.tool_calls)
        ? msg.tool_calls
        : Array.isArray(ev?.tool_calls)
          ? ev.tool_calls
          : undefined;
    if (calls) {
      for (const tc of calls) collectToolCallPaths(tc, this.toolCallCounts, toolProjects, this.known);
    }

    // Codex `response_item` function_call / custom_tool_call payloads.
    if (payload && (payload.type === "function_call" || payload.type === "custom_tool_call")) {
      collectToolCallPaths(payload, this.toolCallCounts, toolProjects, this.known);
    }

    const textCandidates = [
      entry.content,
      entry.systemPrompt,
      msg?.content,
      payload?.content,
      ev?.content,
    ];
    for (const candidate of textCandidates) {
      for (const rawText of textStringsFromCandidate(candidate)) {
        if (!direct) {
          const fromHeader = metadataFromSystemText(rawText).project;
          if (fromHeader) direct = fromHeader;
        }
        for (const p of extractCanonicalRepoProjects(rawText, this.known)) {
          recordProjectHit(this.contentCounts, contentProjects, p);
        }
      }
    }

    if (direct && !this.directProject) this.directProject = direct;
    return { ...(direct ? { directProject: direct } : {}), toolProjects, contentProjects };
  }

  observeLine(line: string): TranscriptLineProjects {
    const isHeader = this.firstLine;
    this.firstLine = false;
    if (this.conflictingHeader || line.trim() === "") return { toolProjects: [], contentProjects: [] };
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { toolProjects: [], contentProjects: [] };
      }
      if (this.codexSessionId !== undefined && parsed.type === "session_meta") {
        const payload = parsed.payload;
        if (!isHeader || !payload || typeof payload !== "object" || Array.isArray(payload) ||
            codexSessionMetaId(payload) !== this.codexSessionId) return { toolProjects: [], contentProjects: [] };
        const cwd = typeof payload.cwd === "string" ? labelFromCwd(payload.cwd, this.known, { learned: false }) : undefined;
        const project = codexSessionMetaProject(payload, cwd ?? null);
        this.conflictingHeader = project === null;
        if (project) this.directProject = project;
        return { ...(project ? { directProject: project } : {}), toolProjects: [], contentProjects: [] };
      }
      return this.observeEntry(parsed as Record<string, unknown>);
    } catch {
      return { toolProjects: [], contentProjects: [] };
    }
  }

  resolve(opts?: { allowPlurality?: boolean }): string | undefined {
    if (this.conflictingHeader || this.directProject) return this.directProject;
    const allowPlurality = opts?.allowPlurality === true;
    if (this.toolCallCounts.size > 0) {
      if (allowPlurality) {
        const leader = pickPlurality(this.toolCallCounts, this.contentCounts);
        if (leader) return leader;
      } else {
        if (this.toolCallCounts.size === 1) return [...this.toolCallCounts.keys()][0];
        let total = 0;
        let best: [string, number] = ["", 0];
        for (const [proj, count] of this.toolCallCounts) {
          total += count;
          if (count > best[1]) best = [proj, count];
        }
        if (best[1] * 2 > total) return best[0];
      }
    }
    if (this.contentCounts.size === 1) return [...this.contentCounts.keys()][0];
    if (allowPlurality && this.contentCounts.size > 1) {
      return pickPlurality(this.contentCounts);
    }
    return undefined;
  }
}

/**
 * Extracts a lower-case `org/repo` project label from the plaintext bytes of a transcript part, or undefined.
 * Priority: structured `cwd`/`project` fields, `agentsMdFiles` repo paths, explicit workspace headers (`Working directory:`,
 * `Active Workspaces:`, `Workspace Path:`, `<cwd>`), and canonical repository paths in `tool_calls`/`tool_use` args or unambiguous `content` paths.
 */
export function detectProjectFromTranscriptBytes(
  tool: string,
  plain: Uint8Array,
  opts?: { allowPlurality?: boolean; sessionId?: string },
): string | undefined {
  if (plain.byteLength === 0) return undefined;
  const slice = plain.byteLength <= PROJECT_SCAN_BYTES ? plain : plain.subarray(0, PROJECT_SCAN_BYTES);
  const lines = new TextDecoder().decode(slice).split("\n");
  const tracker = new TranscriptProjectTracker(undefined, tool === "codex" ? opts?.sessionId : undefined);
  for (const line of lines) {
    const hit = tracker.observeLine(line);
    if (hit.directProject) return hit.directProject;
  }
  return tracker.resolve({ allowPlurality: opts?.allowPlurality === true });
}

export function eventTimes(text: string): { first: number | null; last: number | null } {
  const lines = text.split("\n");
  const head = lines.slice(0, 8);
  const tail = lines.slice(-8).reverse();
  return { first: eventTimeOf(head), last: eventTimeOf(tail) };
}

/** Event times of a part, from the first and last lines only. Decodes at most 64 KiB at each end. */
export function eventTimesOfBytes(plain: Uint8Array): { first: number | null; last: number | null } {
  if (plain.byteLength <= 2 * TIME_WINDOW_BYTES) return eventTimes(new TextDecoder().decode(plain));
  const dec = new TextDecoder();
  return {
    first: eventTimes(dec.decode(plain.subarray(0, TIME_WINDOW_BYTES))).first,
    last: eventTimes(dec.decode(plain.subarray(plain.byteLength - TIME_WINDOW_BYTES))).last,
  };
}

/**
 * Captures a clean, self-contained SQLite snapshot using `VACUUM INTO` on a read-only connection so live WAL databases
 * are read safely without locking out writers or writing to the source directory. When the source directory is mounted
 * read-only (preventing SQLite from creating `-shm`), stages the database and any regular `-wal`/`-shm` sidecars into a
 * private temporary directory before running `VACUUM INTO`. The snapshot path is valid only until the consumer returns.
 */
export async function withSqliteSnapshot<T>(
  dbPath: string,
  tempRoot: string | undefined,
  consume: (snapshotPath: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tempRoot ?? tmpdir(), "ais-sqlite-snap-"));
  const snapPath = join(dir, "snapshot.sqlite");
  let db: Database | undefined;
  try {
    try {
      db = new Database(dbPath, { readonly: true });
      db.run("PRAGMA busy_timeout = 5000");
      db.run("VACUUM INTO ?", [snapPath]);
    } catch {
      db?.close();
      db = undefined;
      // A failed VACUUM can leave its destination behind. The retry needs a fresh file.
      await rm(snapPath, { force: true });
      const stagedPath = join(dir, "staged.sqlite");
      await copyFile(dbPath, stagedPath);
      for (const suffix of ["-wal", "-shm"]) {
        try {
          const st = await lstat(dbPath + suffix);
          if (st.isFile()) await copyFile(dbPath + suffix, stagedPath + suffix);
        } catch {
          // Sidecar absent.
        }
      }
      db = new Database(stagedPath, { readonly: true });
      db.run("PRAGMA busy_timeout = 5000");
      db.run("VACUUM INTO ?", [snapPath]);
    } finally {
      db?.close();
    }
    return await consume(snapPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export class TranscriptShipper {
  private readonly tracked = new Map<string, Tracked>();
  private loaded = false;
  private readonly backoff = new Map<string, { until: number; delay: number }>();
  private readonly lastCheck = new Map<string, { size: number; mtimeMs: number }>();
  private readonly now: () => number;
  private readonly log: (m: string) => void;

  private readonly bigPart = new Mutex();
  private stopping = false;

  // Health and metrics state. Health reads the loop beat only. Store and index reachability are metrics, never liveness.
  private lastProgressMs: number;
  /** Whether the last call to the store and to Postgres worked. They start as up: the first probe corrects them. The metric for the store shows only after `storeChecked`. */
  storeUp = true;
  indexUp = true;
  failuresTotal = 0;
  /** Files skipped by the open checks (symlink, FIFO, swapped file, path outside the root). */
  unsafeSkips = 0;
  /** Files that vanished between the listing and the open (deleted, moved or renamed). Normal, not unsafe. */
  goneSkips = 0;
  /** True once a call to the object store has ended. Until then `ais_transcript_store_up` has no series. */
  storeChecked = false;
  /** True when the last pass found no transcript file under the root (a missing or empty mount). */
  rootEmpty = false;
  lastShipSeconds = 0;
  progress: NodeProgress | undefined;
  lastScanMs = 0;
  ticks = 0;

  constructor(private readonly o: ShipperOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((m) => console.warn(`transcript-ship: ${m}`));
    this.lastProgressMs = this.now();
  }

  /** Asks the loop to end: it stops between files and between parts. In flight work finishes or is abandoned by the caller. */
  requestStop(): void {
    this.stopping = true;
  }

  get stopRequested(): boolean {
    return this.stopping;
  }

  get lastBeatMs(): number {
    return this.lastProgressMs;
  }

  /** A sign of life of the loop. Health reads it. */
  beat(): void {
    this.lastProgressMs = this.now();
  }

  /**
   * Liveness: the ship loop is not stuck. Nothing else. A store or Postgres outage is not a reason to restart this
   * container (a restart cannot fix it, and a restart loop hides it), so it shows as the metrics `ais_transcript_store_up`
   * and `ais_transcript_index_up` and an alert instead.
   */
  health(stuckMs: number): ShipperHealth {
    const t = this.now();
    const reasons: string[] = [];
    if (t - this.lastProgressMs > stuckMs) reasons.push(`no ship loop progress for ${Math.round((t - this.lastProgressMs) / 60_000)} min`);
    return { ok: reasons.length === 0, reasons };
  }

  private async pg<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const v = await withTimeout(fn(), PG_TIMEOUT_MS);
      this.indexUp = true;
      return v;
    } catch (err) {
      this.indexUp = false;
      throw err;
    }
  }

  private async st<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const v = await fn();
      this.storeUp = true;
      return v;
    } catch (err) {
      if (err instanceof ObjectStoreError) this.storeUp = false;
      throw err;
    } finally {
      this.storeChecked = true;
    }
  }

  /** Probes the index and the store. Run at the start of each pass, so an idle node still notices an outage. */
  async probe(): Promise<void> {
    await this.pg(() => this.o.index.ping());
    await this.st(() => this.o.store.exists("_probe/ping"));
  }

  /** One pass: walk the root, ship what is pending, save the node progress. */
  async scanOnce(): Promise<ScanResult> {
    this.beat();
    await this.probe();
    if (!this.loaded) {
      for (const row of await this.pg(() => this.o.index.loadNode(this.o.node))) this.tracked.set(trackKey(row), { row });
      this.loaded = true;
    }
    const t0 = this.now();
    // Metadata prepass: one walk (lstat only, no file reads) lists every file. The pass then ships newest-first across the
    // whole list, so a live file never waits behind an older backlog, and the totals cover every file from the start.
    const files: TranscriptFile[] = [];
    const walkStats: WalkTranscriptsStats = { dirErrors: 0, statErrors: 0, unclassifiedFiles: 0 };
    for await (const f of (this.o.walk ?? walkTranscripts)(this.o.root, {
      stats: walkStats,
      onError: (err) => {
        this.log(`walk ${err.op} error (${err.code ?? "ERR"}) ${err.relPath || err.path}: ${err.message}`);
      },
    })) {
      if (this.stopping) break;
      files.push(f);
      this.beat();
    }
    const result = { shippedParts: 0, shippedBytes: 0, failures: 0, lastError: undefined as string | undefined };
    if (this.stopping) {
      // An interrupted walk knows only part of the list: it saves nothing, so no partial total can look complete.
      this.ticks += 1;
      this.beat();
      const p = this.progress;
      return { ...(p ?? { filesTotal: 0, filesShipped: 0, bytesTotal: 0, bytesShipped: 0, filesDiverged: 0, lastScanAtMs: this.lastScanMs, complete: false }), complete: false, shippedParts: 0, shippedBytes: 0, failures: 0 };
    }
    this.rootEmpty = files.length === 0;
    this.beat();
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const shippedOf = (f: TranscriptFile): number =>
      isSqliteTranscript(f)
        ? this.isSqliteUpToDate(f) ? f.size : 0
        : Math.min(this.tracked.get(trackKey(f))?.row.shippedBytes ?? 0, f.size);
    const divergedOf = (f: TranscriptFile): boolean => (this.tracked.get(trackKey(f))?.row.generation ?? 0) > 0;
    const counts = { filesTotal: files.length, filesShipped: 0, bytesTotal: 0, bytesShipped: 0, filesDiverged: 0 };
    for (const f of files) {
      counts.bytesTotal += f.size;
      const shipped = shippedOf(f);
      counts.bytesShipped += shipped;
      if (shipped === f.size) counts.filesShipped += 1;
      if (divergedOf(f)) counts.filesDiverged += 1;
    }
    let lastSave = t0;
    const checkpoint = async (): Promise<void> => {
      if (this.now() - lastSave >= SAVE_EVERY_MS) {
        lastSave = this.now();
        await this.saveProgress(counts, result).catch(() => undefined);
      }
    };
    const processBatch = async (batch: TranscriptFile[]): Promise<void> => {
      const work = batch.filter((f) => this.needsWork(f, t0));
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (this.stopping) return;
          const f = work[next++];
          if (!f) return;
          const before = shippedOf(f);
          const wasDiverged = divergedOf(f);
          try {
            const r = await this.shipFile(f);
            result.shippedParts += r.parts;
            result.shippedBytes += r.bytes;
            this.backoff.delete(trackKey(f));
          } catch (err) {
            result.failures += 1;
            this.failuresTotal += 1;
            result.lastError = safeError(err);
            const key = trackKey(f);
            const delay = Math.min((this.backoff.get(key)?.delay ?? this.o.retryMs / 2) * 2, MAX_RETRY_MS);
            this.backoff.set(key, { until: this.now() + delay, delay });
            this.log(`${f.tool}/${f.identity} ${f.sessionId}: ${result.lastError}`);
          }
          const after = shippedOf(f);
          counts.bytesShipped += after - before;
          counts.filesShipped += Number(after === f.size) - Number(before === f.size);
          counts.filesDiverged += Number(divergedOf(f)) - Number(wasDiverged);
          this.beat();
          await checkpoint();
        }
      };
      await Promise.all(Array.from({ length: Math.min(work.length, Math.max(1, this.o.concurrency)) }, worker));
    };
    for (let i = 0; i < files.length && !this.stopping; i += SCAN_BATCH_SIZE) {
      await processBatch(files.slice(i, i + SCAN_BATCH_SIZE));
      await checkpoint();
    }
    // A stop during shipping leaves the list fully counted, so the saved shipped counts stay honest but never complete.
    const out = await this.saveProgress(counts, result, { walkComplete: !this.stopping });
    this.ticks += 1;
    this.beat();
    return {
      ...out,
      shippedParts: result.shippedParts,
      shippedBytes: result.shippedBytes,
      failures: result.failures,
      ...(walkStats.dirErrors > 0 || walkStats.statErrors > 0 || walkStats.unclassifiedFiles > 0 ? { walkStats } : {}),
    };
  }

  private isSqliteUpToDate(f: TranscriptFile): boolean {
    const key = trackKey(f);
    const row = this.tracked.get(key)?.row;
    if (!row || row.shippedBytes <= 0) return false;
    const seen = this.lastCheck.get(key);
    // The index cursor alone cannot distinguish a complete snapshot from a partial upload after a restart.
    return seen !== undefined && seen.size === f.size && seen.mtimeMs === f.mtimeMs;
  }

  private pendingOf(f: TranscriptFile): number {
    const row = this.tracked.get(trackKey(f))?.row;
    const shipped = row?.shippedBytes ?? 0;
    if (f.size < shipped) return f.size; // shrank: the whole file ships again as a new generation
    return f.size - shipped;
  }

  private needsMetadataBackfill(row: TranscriptFileRow | undefined): boolean {
    if (!row || row.shippedBytes <= 0 || !this.o.index.updateFileMetadata) return false;
    if ((row.metadataVersion ?? 0) >= TRANSCRIPT_METADATA_VERSION) return false;
    return !row.detectedProject || row.firstEventAtMs === null || row.lastEventAtMs === null;
  }

  private needsWork(f: TranscriptFile, t: number): boolean {
    const key = trackKey(f);
    const b = this.backoff.get(key);
    if (b && b.until > t) return false;
    const row = this.tracked.get(key)?.row;
    if (isSqliteTranscript(f)) {
      if (this.isSqliteUpToDate(f)) return false;
      if (!row || row.shippedBytes === 0) return f.size > 0;
      const sinceShip = row.lastShippedAtMs === null ? Infinity : t - row.lastShippedAtMs;
      return sinceShip >= this.o.flushGapMs;
    }
    if (row && f.size < row.shippedBytes) return true; // shrank: a new generation ships
    if (this.needsMetadataBackfill(row)) return true;
    const pending = this.pendingOf(f);
    if (pending > 0) {
      // A live file ships at most once per flush gap, unless a whole part is waiting. A file with no part yet ships at once.
      if (!row || row.shippedBytes === 0) return true;
      const sinceShip = row.lastShippedAtMs === null ? Infinity : t - row.lastShippedAtMs;
      return sinceShip >= this.o.flushGapMs || pending >= this.o.partBytes;
    }
    if (!row || row.shippedBytes === 0) return false; // empty file
    // Fully shipped by size. A change of the modification time after the last ship may hide a rewrite of the same size.
    const seen = this.lastCheck.get(key);
    if (seen && seen.size === f.size && seen.mtimeMs === f.mtimeMs) return false;
    if (!seen && row.lastShippedAtMs !== null && f.mtimeMs <= row.lastShippedAtMs + 1000) return false;
    return true;
  }

  private async saveProgress(
    counts: Omit<NodeProgress, "lastScanAtMs" | "complete">,
    r: { failures: number; lastError: string | undefined; shippedBytes: number },
    final?: { walkComplete: boolean },
  ): Promise<NodeProgress> {
    const p: NodeProgress = {
      ...counts,
      lastScanAtMs: this.now(),
      // An empty root may indicate a missing mount.
      complete: final?.walkComplete === true && counts.filesTotal > 0 && counts.filesShipped === counts.filesTotal,
    };
    this.progress = p;
    this.lastScanMs = p.lastScanAtMs;
    await this.pg(() => this.o.index.saveNode(this.o.node, p, { failuresDelta: final ? r.failures : 0, ...(r.lastError !== undefined ? { lastError: r.lastError } : {}), shippedNow: r.shippedBytes > 0 }));
    return p;
  }

  /** Ships the pending bytes of one file. Returns the parts and bytes sent. Throws on a failure that the caller counts. */
  private async shipFile(f: TranscriptFile): Promise<{ parts: number; bytes: number }> {
    const key = trackKey(f);
    if (isSqliteTranscript(f)) return this.shipSqliteFile(f, key);
    let attempts = 0;
    for (;;) {
      attempts += 1;
      try {
        return await this.shipFileOnce(f, key);
      } catch (err) {
        if (err instanceof UnsafeFile) {
          if (err.reason === "missing") this.goneSkips += 1;
          else this.unsafeSkips += 1;
          this.log(`${f.tool}/${f.identity} ${f.sessionId}: skipped (${err.reason})`);
          return { parts: 0, bytes: 0 };
        }
        if (attempts >= 4 || !(err instanceof Diverged)) throw err;
        const t = this.tracked.get(key)?.row;
        const reason = err.reason;
        if (t) {
          this.log(`${f.tool}/${f.identity} ${f.sessionId}: diverged (${reason}); shipping a new generation`);
          await this.pg(() => this.o.index.markDiverged(t.id, reason));
          const next = await this.pg(() => this.o.index.openFile(this.o.node, f, t.generation + 1, f.relPath));
          this.tracked.set(key, { row: next });
        }
      }
    }
  }

  /**
   * Ships a SQLite session database using a clean online `VACUUM INTO` snapshot. If the snapshot matches the last
   * shipped generation (same byte length, head hash, and tail hash), nothing is uploaded. Otherwise a new generation is
   * opened so prior snapshots stay immutable in object storage.
   */
  private async shipSqliteFile(f: TranscriptFile, key: string): Promise<{ parts: number; bytes: number }> {
    let mtimeMs = f.mtimeMs;
    try {
      const opened = await openTranscript(this.o.root, f.path, f);
      mtimeMs = Math.max(f.mtimeMs, opened.mtimeMs);
      await opened.fh.close();
    } catch (err) {
      if (err instanceof UnsafeFile) {
        if (err.reason === "missing") this.goneSkips += 1;
        else this.unsafeSkips += 1;
        this.log(`${f.tool}/${f.identity} ${f.sessionId}: skipped (${err.reason})`);
        return { parts: 0, bytes: 0 };
      }
      throw err;
    }
    return withSqliteSnapshot(f.path, this.o.snapshotTempDir, async (snapshotPath) => {
      const snapshot = await open(snapshotPath, "r");
      try {
        return await this.shipSnapshot(f, key, snapshot, mtimeMs);
      } finally {
        await snapshot.close();
      }
    });
  }

  private async shipSnapshot(f: TranscriptFile, key: string, snapshot: FileHandle, mtimeMs: number): Promise<{ parts: number; bytes: number }> {
    const { size } = await snapshot.stat();
    if (size === 0) {
      this.lastCheck.set(key, { size: f.size, mtimeMs: f.mtimeMs });
      return { parts: 0, bytes: 0 };
    }
    const headLen = Math.min(HEAD_BYTES, size);
    const headSha = sha256(await readSnapshotAt(snapshot, 0, new Uint8Array(headLen)));

    let row = this.tracked.get(key)?.row;
    if (row && row.shippedBytes === size && row.headSha256 === headSha && row.tailSha256 &&
        row.tailLen > 0 && row.tailLen <= headLen &&
        row.tailSha256 === sha256(await readSnapshotAt(snapshot, size - row.tailLen, new Uint8Array(row.tailLen)))) {
      this.lastCheck.set(key, { size: f.size, mtimeMs: f.mtimeMs });
      return { parts: 0, bytes: 0 };
    }
    if (row && row.shippedBytes > 0) {
      await this.pg(() => this.o.index.markDiverged(row!.id, "sqlite snapshot updated"));
      row = await this.pg(() => this.o.index.openFile(this.o.node, f, row!.generation + 1, f.relPath));
      this.tracked.set(key, { row });
    } else if (!row) {
      row = await this.pg(() => this.o.index.openFile(this.o.node, f, 0, f.relPath));
      this.tracked.set(key, { row });
    }

    const eventMs = validEventMs(mtimeMs);
    let offset = row.shippedBytes;
    let parts = 0;
    let bytes = 0;
    // One worker owns this buffer and reuses it only after the current part has been sealed and committed.
    const buffer = new Uint8Array(Math.min(this.o.partBytes, size));
    while (offset < size && !this.stopping) {
      const end = Math.min(offset + buffer.byteLength, size);
      const plain = await readSnapshotAt(snapshot, offset, buffer.subarray(0, end - offset));
      const encrypted = Boolean(this.o.recipient);
      const objectKey = partObjectKey(f, row.generation, offset, end, randomBytes(12).toString("hex"), { encrypted });
      const plainHash = sha256(plain);
      const sealed = await sealPart(plain, this.o.recipient);
      await this.st(() => this.o.store.put(objectKey, sealed.stored));
      const partTailLen = Math.min(HEAD_BYTES, plain.byteLength);
      const part: PartRecord = {
        startOffset: offset,
        endOffset: end,
        plainBytes: plain.byteLength,
        objectBytes: sealed.stored.byteLength,
        lines: 0,
        sha256: plainHash,
        storedSha256: sealed.storedSha256,
        encrypted,
        tailSha256: sha256(plain.subarray(plain.byteLength - partTailLen)),
        tailLen: partTailLen,
        objectKey,
        firstEventAtMs: eventMs,
        lastEventAtMs: eventMs,
        metadataVersion: TRANSCRIPT_METADATA_VERSION,
      };
      const head: { sha256: string; len: number } | null = row.headSha256 === null ? { sha256: headSha, len: headLen } : null;
      const ok = await this.pg(() => this.o.index.commitPart(row!.id, part, head));
      if (!ok) {
        const fresh = await this.pg(() => this.o.index.openFile(this.o.node, f, row!.generation, f.relPath));
        this.tracked.set(key, { row: fresh });
        row = fresh;
        offset = fresh.shippedBytes;
        continue;
      }
      row = {
        ...row,
        shippedBytes: end,
        headSha256: row.headSha256 ?? headSha,
        headLen: row.headLen || headLen,
        tailSha256: part.tailSha256,
        tailLen: partTailLen,
        firstEventAtMs: minNull(row.firstEventAtMs, part.firstEventAtMs),
        lastEventAtMs: maxNull(row.lastEventAtMs, part.lastEventAtMs),
        metadataVersion: Math.max(row.metadataVersion ?? 0, TRANSCRIPT_METADATA_VERSION),
        lastShippedAtMs: this.now(),
      };
      this.tracked.set(key, { row });
      this.lastShipSeconds = Math.floor(this.now() / 1000);
      this.beat();
      parts += 1;
      bytes += plain.byteLength;
      offset = end;
    }
    if (offset === size) this.lastCheck.set(key, { size: f.size, mtimeMs: f.mtimeMs });
    return { parts, bytes };
  }

  private async shipFileOnce(f: TranscriptFile, key: string): Promise<{ parts: number; bytes: number }> {
    // Read-only and symlink-safe: see `safe-open.ts`. A swapped file, a symlink or a FIFO throws `UnsafeFile`.
    const { fh, size, mtimeMs } = await openTranscript(this.o.root, f.path, f);
    try {
      let row = this.tracked.get(key)?.row;
      if (row && row.shippedBytes > 0) await this.verify(fh, row, size);
      if (!row) {
        row = await this.pg(() => this.o.index.openFile(this.o.node, f, 0, f.relPath));
        this.tracked.set(key, { row });
      }
      const allowPlurality = decodeProjectKey(f.projectKey) === undefined;
      if (this.needsMetadataBackfill(row) && size > 0) {
        const headBuf = await readAt(fh, 0, Math.min(size, PROJECT_SCAN_BYTES));
        const headTimes = eventTimesOfBytes(headBuf);
        let detectedProject = !row.detectedProject ? detectProjectFromTranscriptBytes(f.tool, headBuf, { allowPlurality, sessionId: f.sessionId }) : undefined;
        let firstEventAtMs = row.firstEventAtMs === null ? headTimes.first : null;
        let lastEventAtMs = row.lastEventAtMs === null ? headTimes.last : null;
        if (size > PROJECT_SCAN_BYTES && (row.lastEventAtMs === null || (f.tool !== "codex" && !row.detectedProject && !detectedProject))) {
          const tailLen = Math.min(size, TIME_WINDOW_BYTES);
          const tailBuf = await readAt(fh, size - tailLen, tailLen);
          const tailTimes = eventTimesOfBytes(tailBuf);
          if (row.lastEventAtMs === null && tailTimes.last !== null) lastEventAtMs = tailTimes.last;
          if (f.tool !== "codex" && !row.detectedProject && !detectedProject) detectedProject = detectProjectFromTranscriptBytes(f.tool, tailBuf, { allowPlurality });
        }
        const fallbackMs = validEventMs(mtimeMs);
        if (row.firstEventAtMs === null && firstEventAtMs === null && fallbackMs !== null) firstEventAtMs = lastEventAtMs ?? fallbackMs;
        if (row.lastEventAtMs === null && lastEventAtMs === null && fallbackMs !== null) lastEventAtMs = firstEventAtMs ?? fallbackMs;
        await this.pg(() =>
          this.o.index.updateFileMetadata!(row!.id, {
            firstEventAtMs,
            lastEventAtMs,
            detectedProject: detectedProject ?? null,
            metadataVersion: TRANSCRIPT_METADATA_VERSION,
          }),
        );
        row = {
          ...row,
          firstEventAtMs: minNull(row.firstEventAtMs, firstEventAtMs),
          lastEventAtMs: maxNull(row.lastEventAtMs, lastEventAtMs),
          detectedProject: row.detectedProject ?? detectedProject ?? null,
          metadataVersion: Math.max(row.metadataVersion ?? 0, TRANSCRIPT_METADATA_VERSION),
        };
        this.tracked.set(key, { row });
      }
      const settled = this.now() - mtimeMs >= this.o.settleMs;
      let offset = row.shippedBytes;
      let parts = 0;
      let bytes = 0;
      let conflicts = 0;
      while (offset < size && !this.stopping) {
        const { plain, release } = await this.cut(fh, offset, size, settled);
        try {
          if (plain === undefined) break; // an unfinished last line of a live file: wait for the line end
          const end = offset + plain.byteLength;
          const encrypted = Boolean(this.o.recipient);
          const objectKey = partObjectKey(f, row.generation, offset, end, randomBytes(12).toString("hex"), { encrypted });
          const plainHash = sha256(plain);
          const sealed = await sealPart(plain, this.o.recipient);
          await this.st(() => this.o.store.put(objectKey, sealed.stored));
          const times = eventTimesOfBytes(plain);
          const fallbackMs = offset === 0 && end >= size && times.first === null && times.last === null ? validEventMs(mtimeMs) : null;
          const firstEventAtMs = times.first ?? fallbackMs;
          const lastEventAtMs = times.last ?? fallbackMs;
          const detectedProject: string | undefined = !row.detectedProject && (f.tool !== "codex" || offset === 0)
            ? detectProjectFromTranscriptBytes(f.tool, plain, { allowPlurality, sessionId: f.sessionId }) : undefined;
          const metadataVersion: number = offset === 0 ? TRANSCRIPT_METADATA_VERSION : (row.metadataVersion ?? 0);
          const tailLen = Math.min(HEAD_BYTES, plain.byteLength);
          const part: PartRecord = {
            startOffset: offset,
            endOffset: end,
            plainBytes: plain.byteLength,
            objectBytes: sealed.stored.byteLength,
            lines: countLines(plain),
            sha256: plainHash,
            storedSha256: sealed.storedSha256,
            encrypted,
            tailSha256: sha256(plain.subarray(plain.byteLength - tailLen)),
            tailLen,
            objectKey,
            firstEventAtMs,
            lastEventAtMs,
            ...(detectedProject ? { detectedProject } : {}),
            metadataVersion,
          };
          const head: { sha256: string; len: number } | null = row.headSha256 === null ? { sha256: sha256(plain.subarray(0, Math.min(HEAD_BYTES, plain.byteLength))), len: Math.min(HEAD_BYTES, plain.byteLength) } : null;
          const ok = await this.pg(() => this.o.index.commitPart(row!.id, part, head));
          if (!ok) {
            // The cursor moved under us (another shipper of this node). Take the stored cursor and go on from it.
            const fresh = await this.pg(() => this.o.index.openFile(this.o.node, f, row!.generation, f.relPath));
            this.tracked.set(key, { row: fresh });
            row = fresh;
            offset = fresh.shippedBytes;
            if (++conflicts > 3) throw new Error("cursor conflict");
            continue;
          }
          row = {
            ...row,
            shippedBytes: end,
            headSha256: row.headSha256 ?? head!.sha256,
            headLen: row.headLen || head?.len || 0,
            tailSha256: part.tailSha256,
            tailLen,
            firstEventAtMs: minNull(row.firstEventAtMs, part.firstEventAtMs),
            lastEventAtMs: maxNull(row.lastEventAtMs, part.lastEventAtMs),
            detectedProject: row.detectedProject ?? detectedProject ?? null,
            metadataVersion: Math.max(row.metadataVersion ?? 0, metadataVersion),
            lastShippedAtMs: this.now(),
          };
          this.tracked.set(key, { row });
          this.lastShipSeconds = Math.floor(this.now() / 1000);
          this.beat();
          parts += 1;
          bytes += plain.byteLength;
          offset = end;
        } finally {
          release?.();
        }
      }
      this.lastCheck.set(key, { size, mtimeMs });
      return { parts, bytes };
    } finally {
      await fh.close();
    }
  }

  /** Throws `Diverged` when the file no longer holds the bytes that were shipped. */
  private async verify(fh: FileHandle, row: TranscriptFileRow, size: number): Promise<void> {
    if (size < row.shippedBytes) throw new Diverged(`shrank from ${row.shippedBytes} to ${size} bytes`);
    if (row.headSha256 && row.headLen > 0) {
      const head = await readAt(fh, 0, row.headLen);
      if (head.byteLength !== row.headLen || sha256(head) !== row.headSha256) throw new Diverged("the head changed");
    }
    if (row.tailSha256 && row.tailLen > 0) {
      const tail = await readAt(fh, row.shippedBytes - row.tailLen, row.tailLen);
      if (tail.byteLength !== row.tailLen || sha256(tail) !== row.tailSha256) throw new Diverged("the shipped bytes changed");
    }
  }

  /**
   * The next part: up to `partBytes` from `offset`, cut at the last line end. A longer line extends the part to its end, up
   * to the line cap. That extension takes the large-part lock (held until `release` is called), so with all workers busy at
   * most one large buffer set is live. Returns `plain` undefined when the only bytes left are an unfinished line of a file
   * that is still being written.
   */
  private async cut(fh: FileHandle, offset: number, size: number, settled: boolean): Promise<{ plain: Uint8Array | undefined; release?: () => void }> {
    let want = Math.min(this.o.partBytes, size - offset);
    let release: (() => void) | undefined;
    try {
      for (;;) {
        const buf = await readAt(fh, offset, want);
        const nl = buf.lastIndexOf(10);
        const out = (plain: Uint8Array | undefined) => {
          const r = release;
          release = undefined;
          return r ? { plain, release: r } : { plain };
        };
        if (nl >= 0) return out(buf.subarray(0, nl + 1));
        const reachedEnd = offset + buf.byteLength >= size;
        if (reachedEnd) return out(settled ? buf : undefined);
        if (want >= MAX_LINE_BYTES) return out(buf); // a line without an end for 32 MiB is cut here
        if (!release) release = await this.bigPart.lock();
        want = Math.min(want * 2, MAX_LINE_BYTES, size - offset);
      }
    } finally {
      // Only reached with a held lock on a throw: the happy paths hand the lock to the caller through `out`.
      release?.();
    }
  }
}

function readAt(fh: FileHandle, position: number, length: number): Promise<Uint8Array> {
  return readIntoAt(fh, position, new Uint8Array(length));
}

async function readSnapshotAt(fh: FileHandle, position: number, buffer: Uint8Array): Promise<Uint8Array> {
  const bytes = await readIntoAt(fh, position, buffer);
  if (bytes.byteLength !== buffer.byteLength) throw new Error("SQLite snapshot ended before the expected offset");
  return bytes;
}

async function readIntoAt(fh: FileHandle, position: number, buffer: Uint8Array): Promise<Uint8Array> {
  let got = 0;
  while (got < buffer.byteLength) {
    const { bytesRead } = await fh.read(buffer, got, buffer.byteLength - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === buffer.byteLength ? buffer : buffer.subarray(0, got);
}

const minNull = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.min(a, b));
const maxNull = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));
