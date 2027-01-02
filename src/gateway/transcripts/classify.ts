import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { claudeRefsFromPath } from "../../cli/sessions/claude-indexer.ts";
import { validProjectLabel } from "../../shared/project-label.ts";

/**
 * Which files under the agent identity root are transcripts, and whose. Layout of the root (one folder for each tool, one
 * for each identity under it):
 *
 *   claude/<identity>/projects/<project-key>/<session>.jsonl            (and subagents/<any depth>/agent-<id>.jsonl)
 *   claude/<identity>.projects/<project-key>/<session>.jsonl            (projects kept beside the identity folder)
 *   codex/<identity>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl      (and archived_sessions/)
 *   pi/<identity>/sessions/<bucket>/<time>_<id>.jsonl                   (and flat sessions/<time>_<id>.jsonl)
 *   grok/<identity>/sessions/<bucket>/<id>/chat_history.jsonl
 *   kimi/<identity>/sessions/<session path>/agents/<agent>/wire.jsonl
 *   gemini/<identity>/sessions/<bucket>/<session>.jsonl
 *   gemini/<identity>/agy-state/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   gemini/<identity>/agy-state/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   gemini/<identity>/agy-state/<org>/<repo>/[antigravity-cli/]brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   gemini/<identity>/agy-state/<group>/<sub>/<repo>/[antigravity-cli/]brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   gemini/<identity>/agy-state/_unscoped/[antigravity-cli/]brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   opencode/<identity>/[data/opencode/]opencode.db                     (SQLite online snapshot)
 *   zai/<identity>/[.../]crush.db                                       (SQLite online snapshot)
 *   crush/<identity>/[.../]crush.db                                     (SQLite online snapshot)
 *   zcode/<identity>/[cli/db/]db.sqlite                                 (SQLite online snapshot)
 *   grok/<identity>/[sessions/]session_search.sqlite                    (SQLite online snapshot)
 *   cursor/<identity>/[.../]state.vscdb                                 (SQLite online snapshot)
 *   grokbuild/<identity>/[.../]state.vscdb                              (SQLite online snapshot)
 */

export type TranscriptFormat = "jsonl" | "sqlite";

export interface TranscriptRef {
  tool: string;
  identity: string;
  /** The tool's own grouping of sessions (Claude project key, pi and grok bucket). `_` where the tool has none. */
  projectKey: string;
  /** The session id. A Claude subagent is `<session>/<agentId>`, a Kimi subagent `<session>/<agentDir>`. */
  sessionId: string;
  /** File format. Omitted (defaults to `"jsonl"`) for JSONL transcripts; `"sqlite"` for SQLite session databases. */
  format?: TranscriptFormat;
}

/** True when a transcript reference represents a SQLite database requiring online snapshot shipping. */
export const isSqliteTranscript = (ref: Pick<TranscriptRef, "format">): boolean => ref.format === "sqlite";

export interface TranscriptFile extends TranscriptRef {
  /** Absolute path. */
  path: string;
  /** Path under the root, with `/`. */
  relPath: string;
  size: number;
  mtimeMs: number;
  /** Device and inode at listing time. The shipper opens the file again and requires the same pair (no swap). */
  dev: bigint;
  ino: bigint;
}

export interface WalkTranscriptsError {
  /** Absolute directory or file path that failed to read or stat. */
  path: string;
  /** Path relative to the walked root, when known. */
  relPath?: string;
  /** Filesystem operation that failed. */
  op: "readdir" | "lstat" | "realpath";
  /** POSIX error code (for example `EACCES`, `EPERM`, `EIO`), when available. */
  code?: string;
  /** Human-readable error message. */
  message: string;
}

export interface WalkTranscriptsStats {
  /** Inaccessible directories or unexpected read errors encountered during the walk. */
  dirErrors: number;
  /** Non-ENOENT file stat errors encountered during the walk. */
  statErrors: number;
  /** `.jsonl` files under walked tool directories whose layout did not match any classifier rule. */
  unclassifiedFiles: number;
}

export interface WalkTranscriptsOptions {
  /** Called for each directory read, permission, or unexpected stat error encountered during the walk. */
  onError?: (err: WalkTranscriptsError) => void;
  /** Called when a `.jsonl` file under a walked directory does not match any known transcript layout. */
  onUnclassified?: (file: { path: string; relPath: string }) => void;
  /** Optional mutable counter object incremented as the walk runs. */
  stats?: WalkTranscriptsStats;
}

const NO_PROJECT = "_";
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SQLITE_FILENAMES = new Set(["opencode.db", "crush.db", "db.sqlite", "session_search.sqlite", "state.vscdb"]);

const stem = (name: string): string => (name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name);

function classifySqliteTranscript(tool: string, identity: string, rest: readonly string[], file: string): TranscriptRef | undefined {
  if (tool === "opencode" && file === "opencode.db") {
    if (rest.length === 1 || (rest.length === 3 && rest[0] === "data" && rest[1] === "opencode") || (rest.length === 2 && rest[0] === "data")) {
      return { tool, identity, projectKey: NO_PROJECT, sessionId: file, format: "sqlite" };
    }
    return undefined;
  }
  if ((tool === "zai" || tool === "crush") && file === "crush.db") {
    const dirParts = rest.slice(0, -1);
    const projectKey = dirParts.length === 0 || (dirParts.length === 1 && dirParts[0] === "data") ? NO_PROJECT : dirParts.join("/");
    return { tool, identity, projectKey, sessionId: file, format: "sqlite" };
  }
  if ((tool === "zcode" || tool === "zai") && file === "db.sqlite") {
    if (rest.length === 1 || (rest.length === 3 && rest[0] === "cli" && rest[1] === "db")) {
      return { tool, identity, projectKey: NO_PROJECT, sessionId: file, format: "sqlite" };
    }
    return undefined;
  }
  if (tool === "grok" && file === "session_search.sqlite") {
    if (rest.length === 1 || (rest.length === 2 && rest[0] === "sessions")) {
      return { tool, identity, projectKey: NO_PROJECT, sessionId: file, format: "sqlite" };
    }
    return undefined;
  }
  if ((tool === "cursor" || tool === "grokbuild") && file === "state.vscdb") {
    const dirParts = rest.slice(0, -1);
    const projectKey = dirParts.length === 0 ? NO_PROJECT : dirParts.join("/");
    return { tool, identity, projectKey, sessionId: file, format: "sqlite" };
  }
  return undefined;
}

/** A Claude project folder followed by a session or subagent file. Return the original folder key. */
export function claudeProjectFolder(parts: readonly string[]): string | undefined {
  const [key, session, group] = parts;
  const file = parts.at(-1);
  if (!key || !session || !file?.endsWith(".jsonl") || parts.some((part) => !part || part.startsWith("."))) return undefined;
  if (parts.length === 2 || (parts.length >= 4 && group === "subagents" && file.startsWith("agent-"))) return key;
  return undefined;
}

/**
 * Classifies Antigravity/Gemini brain transcript paths under `gemini/<identity>/agy-state/...`.
 * Supports:
 * - Legacy flat layouts:
 *     `agy-state/brain/<convId>/.system_generated/logs/transcript.jsonl`
 *     `agy-state/antigravity-cli/brain/<convId>/.system_generated/logs/transcript.jsonl`
 * - Partitioned 1-segment layouts (`_unscoped` or unknown single-segment partitions -> `projectKey: "_"`):
 *     `agy-state/<partition>/[antigravity-cli/]brain/<convId>/.system_generated/logs/transcript.jsonl`
 * - Partitioned 2- and 3-segment layouts (`<org>/<repo>` and `<group>/<sub>/<repo>`):
 *     `agy-state/<org>/<repo>/[antigravity-cli/]brain/<convId>/.system_generated/logs/transcript.jsonl`
 *     `agy-state/<group>/<sub>/<repo>/[antigravity-cli/]brain/<convId>/.system_generated/logs/transcript.jsonl`
 *   When `validProjectLabel` accepts the partition label, it becomes `projectKey`; otherwise the transcript
 *   still ships under `projectKey: "_"` so no valid partition is ever silently dropped.
 */
function classifyGeminiAgyState(identity: string, rest: readonly string[]): TranscriptRef | undefined {
  if (identity.startsWith(".") || rest[0] !== "agy-state") return undefined;
  // Minimum shape is `agy-state/brain/<convId>/.system_generated/logs/transcript.jsonl` (length 6).
  if (rest.length < 6) return undefined;
  if (rest[rest.length - 1] !== "transcript.jsonl") return undefined;
  if (rest[rest.length - 2] !== "logs" || rest[rest.length - 3] !== ".system_generated") return undefined;
  const convId = rest[rest.length - 4];
  if (!convId || convId.startsWith(".") || convId === "..") return undefined;
  if (rest[rest.length - 5] !== "brain") return undefined;

  let prefixEnd = rest.length - 5;
  if (prefixEnd > 1 && rest[prefixEnd - 1] === "antigravity-cli") {
    prefixEnd -= 1;
  }
  const partition = rest.slice(1, prefixEnd);
  if (partition.length === 0) {
    return { tool: "gemini", identity, projectKey: NO_PROJECT, sessionId: convId };
  }
  if (partition.length > 3) return undefined;
  if (partition.some((seg) => !seg || seg === "." || seg === ".." || seg === "brain" || seg === "antigravity-cli")) {
    return undefined;
  }
  if (partition.length === 1) {
    return { tool: "gemini", identity, projectKey: NO_PROJECT, sessionId: convId };
  }
  if (partition[0] === "_unscoped") return undefined;
  const projectKey = validProjectLabel(partition.join("/")) ?? NO_PROJECT;
  return { tool: "gemini", identity, projectKey, sessionId: convId };
}

/** Classify a path relative to the supplied root. The root's location does not affect the result. */
export function classifyTranscript(relPath: string): TranscriptRef | undefined {
  const seg = relPath.split("/");
  if (seg.length < 3 || seg.some((s) => s === "") || /[\x00-\x1f\x7f]/.test(relPath)) return undefined;
  const file = seg[seg.length - 1]!;
  const tool = seg[0]!;
  let identity = seg[1]!;
  const rest = seg.slice(2);
  if (SQLITE_FILENAMES.has(file)) {
    if (seg.some((s) => s.startsWith("."))) return undefined;
    return classifySqliteTranscript(tool, identity, rest, file);
  }
  if (!file.endsWith(".jsonl")) return undefined;
  // Antigravity/Gemini stores transcripts under `.system_generated/logs/transcript.jsonl`.
  if (tool === "gemini" && rest[0] === "agy-state" && file === "transcript.jsonl") {
    return classifyGeminiAgyState(identity, rest);
  }
  if (seg.some((s) => s.startsWith("."))) return undefined;
  if (tool === "claude") {
    let tail: string[];
    if (identity.endsWith(".projects") && identity.length > ".projects".length) {
      identity = identity.slice(0, -".projects".length);
      tail = rest;
    } else if (rest[0] === "projects") {
      tail = rest.slice(1);
    } else return undefined;
    const projectKey = claudeProjectFolder(tail);
    if (!projectKey) return undefined;
    return { tool, identity, projectKey, sessionId: claudeRefsFromPath(tail.slice(1).join("/")).sessionRef };
  }
  if (tool === "codex") {
    if ((rest[0] !== "sessions" && rest[0] !== "archived_sessions") || !file.startsWith("rollout-")) return undefined;
    return { tool, identity, projectKey: NO_PROJECT, sessionId: UUID_TAIL.exec(file)?.[1] ?? stem(file) };
  }
  if (tool === "pi") {
    if (rest[0] !== "sessions" || (rest.length !== 2 && rest.length !== 3)) return undefined;
    const s = stem(file);
    const at = s.indexOf("_");
    return {
      tool,
      identity,
      projectKey: rest.length === 3 ? rest[1]! : NO_PROJECT,
      sessionId: at >= 0 ? s.slice(at + 1) : s,
    };
  }
  if (tool === "grok") {
    if (rest[0] !== "sessions" || rest.length !== 4 || file !== "chat_history.jsonl") return undefined;
    return { tool, identity, projectKey: rest[1]!, sessionId: rest[2]! };
  }
  if (tool === "kimi") {
    if (rest[0] !== "sessions" || file !== "wire.jsonl") return undefined;
    const agents = rest.lastIndexOf("agents");
    if (agents < 2 || rest.length !== agents + 3) return undefined;
    const session = rest.slice(1, agents).join("~");
    const agent = rest[agents + 1]!;
    return { tool, identity, projectKey: NO_PROJECT, sessionId: agent === "main" ? session : `${session}/${agent}` };
  }
  if (tool === "gemini" || tool === "subq") {
    if (rest[0] !== "sessions" || rest.length !== 3) return undefined;
    return { tool, identity, projectKey: rest[1]!, sessionId: stem(file) };
  }
  return undefined;
}

/** One safe object key segment: letters, digits, `.`, `_` and `-` stay; every other byte becomes `%XX`. */
export function keySegment(value: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(value)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9._-]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (out === "") return "%00";
  if (out === "." || out === "..") return out.replace(/\./g, "%2E");
  return out;
}

/**
 * The key of one part. Generation 0 is `tool/identity/project-key/session-id/<offset>-<end>.<nonce>.jsonl.gz` (or `.jsonl.gz.age`
 * when `opts.encrypted` is true). A later generation (after a rewrite) sits under `g<n>/`. The nonce is random for each write
 * attempt so a unique key keeps a write from ever replacing an object (Bun's S3 client cannot send a conditional put). A crash
 * between the object and the index row leaves an unreferenced object, which is harmless.
 */
export function partObjectKey(
  ref: TranscriptRef,
  generation: number,
  start: number,
  end: number,
  nonce: string,
  opts?: { encrypted?: boolean },
): string {
  const base = [ref.tool, ref.identity, ref.projectKey, ref.sessionId].map(keySegment).join("/");
  const extBase = isSqliteTranscript(ref) ? "sqlite.gz" : "jsonl.gz";
  const ext = opts?.encrypted ? `${extBase}.age` : extBase;
  return `${base}/${generation > 0 ? `g${generation}/` : ""}${start}-${end}.${keySegment(nonce)}.${ext}`;
}

/** Folders of an identity worth walking, by tool. Everything else (auth, caches, plugins) is skipped before any stat. */
const WALK_DIRS: Record<string, readonly string[]> = {
  claude: ["projects"],
  codex: ["sessions", "archived_sessions"],
  pi: ["sessions"],
  grok: ["sessions"],
  kimi: ["sessions"],
  gemini: ["sessions"],
  subq: ["sessions"],
  opencode: ["data"],
  zai: ["data", "cli"],
  crush: ["data"],
  zcode: ["cli"],
  cursor: ["User"],
  grokbuild: ["User"],
};

/** SQLite database files that may sit directly inside `<tool>/<identity>/`. */
const ROOT_SQLITE_FILES: Record<string, readonly string[]> = {
  opencode: ["opencode.db"],
  zai: ["crush.db"],
  crush: ["crush.db"],
  zcode: ["db.sqlite"],
  grok: ["session_search.sqlite"],
  cursor: ["state.vscdb"],
  grokbuild: ["state.vscdb"],
};

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return undefined;
}

function reportWalkError(
  opts: WalkTranscriptsOptions | undefined,
  path: string,
  relPath: string | undefined,
  op: WalkTranscriptsError["op"],
  err: unknown,
): void {
  if (!opts) return;
  if (opts.stats) {
    if (op === "lstat") opts.stats.statErrors += 1;
    else opts.stats.dirErrors += 1;
  }
  const code = errorCode(err);
  const message = err instanceof Error ? err.message : String(err);
  opts.onError?.({
    path,
    ...(relPath !== undefined ? { relPath } : {}),
    op,
    ...(code !== undefined ? { code } : {}),
    message,
  });
}

const isMissingPathCode = (code: string | undefined): boolean => code === "ENOENT" || code === "ENOTDIR";

async function subdirs(
  path: string,
  relPath: string | undefined,
  opts: WalkTranscriptsOptions | undefined,
  reportMissing = false,
): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch (err) {
    if (reportMissing || !isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, path, relPath, "readdir", err);
    }
    return [];
  }
}

async function* walkFiles(
  dir: string,
  rel: string,
  opts: WalkTranscriptsOptions | undefined,
): AsyncGenerator<{ path: string; rel: string }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (!isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, dir, rel, "readdir", err);
    }
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    // Symlinks are never followed: a loop or a link out of the root would ship foreign files.
    if (e.isDirectory()) yield* walkFiles(join(dir, e.name), `${rel}/${e.name}`, opts);
    else if (e.isFile() && (e.name.endsWith(".jsonl") || SQLITE_FILENAMES.has(e.name))) yield { path: join(dir, e.name), rel: `${rel}/${e.name}` };
  }
}

const underRoot = (real: string, realRoot: string): boolean =>
  real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);

interface AgyBrainCandidate {
  /** Expected real path of the partition directory that owns this brain candidate. */
  realPartition: string;
  /** Path of the candidate brain directory relative to `root`. */
  brainRel: string;
}

/**
 * Walks Antigravity/Gemini brain transcripts under `gemini/<identity>/agy-state`.
 * Supports legacy flat layouts (`agy-state/[antigravity-cli/]brain`) and 1-, 2-, and 3-segment partitioned layouts
 * (`agy-state/<p1>[/<p2>[/<p3>]]/[antigravity-cli/]brain`).
 * `brain` may be a symlink to `antigravity-cli/brain` (or vice versa) within its own partition; we resolve via `realpath`,
 * enforce partition-scoped containment (preventing cross-partition, cross-identity, and flat-to-partition hijacking),
 * report rejected symlinks via `onError`, and deduplicate by resolved brain directory so each file is yielded once.
 */
async function* walkGeminiAgyBrain(
  root: string,
  realRoot: string,
  identity: string,
  opts: WalkTranscriptsOptions | undefined,
): AsyncGenerator<{ path: string; rel: string }> {
  const seenBrains = new Set<string>();
  const identityRel = `gemini/${identity}`;
  const identityPath = join(root, identityRel);
  let realIdentity: string;
  try {
    realIdentity = await realpath(identityPath);
  } catch (err) {
    if (!isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, identityPath, identityRel, "realpath", err);
    }
    return;
  }
  if (!underRoot(realIdentity, realRoot)) {
    reportWalkError(
      opts,
      identityPath,
      identityRel,
      "realpath",
      Object.assign(new Error("gemini identity path escapes transcript root"), { code: "EPERM" }),
    );
    return;
  }

  const agyStateRel = `${identityRel}/agy-state`;
  const agyStatePath = join(root, agyStateRel);
  let realAgyState: string | undefined;
  try {
    realAgyState = await realpath(agyStatePath);
  } catch (err) {
    if (!isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, agyStatePath, agyStateRel, "realpath", err);
    }
    return;
  }
  if (!realAgyState || !underRoot(realAgyState, realIdentity) || !underRoot(realAgyState, realRoot)) {
    reportWalkError(
      opts,
      agyStatePath,
      agyStateRel,
      "realpath",
      Object.assign(new Error("agy-state path escapes gemini identity root"), { code: "EPERM" }),
    );
    return;
  }

  const candidates: AgyBrainCandidate[] = [];

  const collectPartitions = async (dirPath: string, dirRel: string, realDir: string, depth: number): Promise<void> => {
    if (depth === 3) {
      candidates.push(
        { realPartition: realDir, brainRel: `${dirRel}/brain` },
        { realPartition: realDir, brainRel: `${dirRel}/antigravity-cli/brain` },
      );
      return;
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch (err) {
      if (!isMissingPathCode(errorCode(err))) {
        reportWalkError(opts, dirPath, dirRel, "readdir", err);
      }
      return;
    }
    if (entries.some((e) => e.name === "brain")) {
      candidates.push({ realPartition: realDir, brainRel: `${dirRel}/brain` });
    }
    if (entries.some((e) => e.name === "antigravity-cli")) {
      candidates.push({ realPartition: realDir, brainRel: `${dirRel}/antigravity-cli/brain` });
    }
    for (const entry of entries) {
      // Never follow symlinks at partition directory levels; allow dot-prefixed orgs/repos (except `.`/`..`).
      if (!entry.isDirectory() || entry.name === "." || entry.name === "..") continue;
      if (entry.name === "brain" || entry.name === "antigravity-cli") continue;
      const childRel = `${dirRel}/${entry.name}`;
      const childPath = join(dirPath, entry.name);
      const childReal = join(realDir, entry.name);
      if (depth === 0 && entry.name === "_unscoped") {
        candidates.push(
          { realPartition: childReal, brainRel: `${childRel}/brain` },
          { realPartition: childReal, brainRel: `${childRel}/antigravity-cli/brain` },
        );
        continue;
      }
      await collectPartitions(childPath, childRel, childReal, depth + 1);
    }
  };

  await collectPartitions(agyStatePath, agyStateRel, realAgyState, 0);

  for (const { realPartition, brainRel } of candidates) {
    const brainPath = join(root, brainRel);
    let realBrain: string | undefined;
    try {
      realBrain = await realpath(brainPath);
    } catch (err) {
      if (!isMissingPathCode(errorCode(err))) {
        reportWalkError(opts, brainPath, brainRel, "realpath", err);
      }
      continue;
    }
    const allowedBrain = join(realPartition, "brain");
    const allowedCliBrain = join(realPartition, "antigravity-cli", "brain");
    if (!realBrain || !underRoot(realBrain, realRoot) || (realBrain !== allowedBrain && realBrain !== allowedCliBrain)) {
      reportWalkError(
        opts,
        brainPath,
        brainRel,
        "realpath",
        Object.assign(new Error("brain symlink escapes its agy-state partition"), { code: "EPERM" }),
      );
      continue;
    }
    if (seenBrains.has(realBrain)) continue;
    seenBrains.add(realBrain);
    let convs;
    try {
      convs = await readdir(brainPath, { withFileTypes: true });
    } catch (err) {
      if (!isMissingPathCode(errorCode(err))) {
        reportWalkError(opts, brainPath, brainRel, "readdir", err);
      }
      continue;
    }
    for (const c of convs) {
      if (!c.isDirectory() || c.name.startsWith(".")) continue;
      const sysDir = join(brainPath, c.name, ".system_generated");
      const logsDir = join(sysDir, "logs");
      const filePath = join(logsDir, "transcript.jsonl");
      try {
        const [sysSt, logsSt] = await Promise.all([lstat(sysDir), lstat(logsDir)]);
        if (!sysSt.isDirectory() || !logsSt.isDirectory()) continue;
      } catch (err) {
        if (!isMissingPathCode(errorCode(err))) {
          reportWalkError(opts, logsDir, `${brainRel}/${c.name}/.system_generated/logs`, "lstat", err);
        }
        continue;
      }
      yield { path: filePath, rel: `${brainRel}/${c.name}/.system_generated/logs/transcript.jsonl` };
    }
  }
}

async function statTranscriptFile(
  ref: TranscriptRef,
  path: string,
  relPath: string,
  opts: WalkTranscriptsOptions | undefined,
): Promise<TranscriptFile | undefined> {
  let st;
  try {
    // lstat: a symlink is never a transcript, whatever it points at.
    st = await lstat(path, { bigint: true });
  } catch (err) {
    if (!isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, path, relPath, "lstat", err);
    }
    return undefined;
  }
  if (!st.isFile()) return undefined;
  let size = Number(st.size);
  let mtimeMs = Number(st.mtimeMs);
  if (isSqliteTranscript(ref)) {
    // Include WAL file size/mtime in change detection so uncommitted WAL writes trigger a fresh snapshot.
    try {
      const walSt = await lstat(`${path}-wal`, { bigint: true });
      if (walSt.isFile()) {
        size += Number(walSt.size);
        mtimeMs = Math.max(mtimeMs, Number(walSt.mtimeMs));
      }
    } catch {
      // No WAL file present.
    }
  }
  return { ...ref, path, relPath, size, mtimeMs, dev: st.dev, ino: st.ino };
}

/**
 * Every transcript file under the root, with its size and modification time. Opens nothing for writing. A file that
 * vanishes between the listing and the stat is skipped; permission and I/O errors are reported via `opts`.
 */
export async function* walkTranscripts(root: string, opts?: WalkTranscriptsOptions): AsyncGenerator<TranscriptFile> {
  let realRoot = root;
  try {
    realRoot = await realpath(root);
  } catch (err) {
    if (!isMissingPathCode(errorCode(err))) {
      reportWalkError(opts, root, "", "realpath", err);
    }
  }
  for (const tool of await subdirs(root, "", opts, true)) {
    const want = WALK_DIRS[tool];
    const rootSqlite = ROOT_SQLITE_FILES[tool];
    if (!want && !rootSqlite) continue;
    for (const entry of await subdirs(join(root, tool), tool, opts)) {
      if (rootSqlite) {
        for (const dbName of rootSqlite) {
          const rel = `${tool}/${entry}/${dbName}`;
          const ref = classifyTranscript(rel);
          if (!ref) continue;
          const file = await statTranscriptFile(ref, join(root, rel), rel, opts);
          if (file) yield file;
        }
      }
      const starts: string[] = !want
        ? []
        : tool === "claude" && entry.endsWith(".projects")
          ? [`${tool}/${entry}`]
          : (await subdirs(join(root, tool, entry), `${tool}/${entry}`, opts))
              .filter((d) => want.includes(d))
              .map((d) => `${tool}/${entry}/${d}`);
      for (const rel of starts) {
        for await (const f of walkFiles(join(root, rel), rel, opts)) {
          const ref = classifyTranscript(f.rel);
          if (!ref) {
            if (opts?.stats) opts.stats.unclassifiedFiles += 1;
            opts?.onUnclassified?.({ path: f.path, relPath: f.rel });
            continue;
          }
          const file = await statTranscriptFile(ref, f.path, f.rel, opts);
          if (file) yield file;
        }
      }
      if (tool === "gemini") {
        for await (const f of walkGeminiAgyBrain(root, realRoot, entry, opts)) {
          const ref = classifyTranscript(f.rel);
          if (!ref) {
            if (opts?.stats) opts.stats.unclassifiedFiles += 1;
            opts?.onUnclassified?.({ path: f.path, relPath: f.rel });
            continue;
          }
          const file = await statTranscriptFile(ref, f.path, f.rel, opts);
          if (file) yield file;
        }
      }
    }
  }
}
