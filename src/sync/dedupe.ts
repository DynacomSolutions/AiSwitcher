import { copyFile, mkdir, open, readdir, rename, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { type ReadStream, type Stats, closeSync, constants, createReadStream, fstatSync, fsyncSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseIdentitiesFile } from "../identities/store.ts";
import type { Identity, ToolConfig } from "../identities/types.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG } from "../identities/tool-configs.ts";
import { matchDirectory } from "../identities/match.ts";
import { aisRemoteCacheDir } from "../shared/ais-home.ts";
import { hashPrefix, type PrefixCache } from "./tail-sync.ts";
import { filesEqual as filesEqualPair, hasOpenOwner, hasOpenOwnerBeforeWrite, type OpenOwnerPass } from "./tree-merge.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_FILE_PATTERN = new RegExp(`^(${UUID})\\.jsonl$`, "i");
const UUID_IN_FILE_PATTERN = new RegExp(`(${UUID})(?=\\.jsonl$)`, "i");
const UUID_DIR_PATTERN = new RegExp(`^${UUID}$`, "i");
const KIMI_SESSION_DIR_PATTERN = new RegExp(`^session_(${UUID})$`, "i");

type DedupableToolName = "claude" | "codex" | "grok" | "kimi";

interface ToolLayout {
  cfg: ToolConfig;
  rootName: string;
  legacyRelative: string;
}

const TOOL_LAYOUTS: ToolLayout[] = [
  { cfg: CLAUDE_CONFIG, rootName: ".claude", legacyRelative: "projects" },
  { cfg: CODEX_CONFIG, rootName: ".codex", legacyRelative: "sessions" },
  { cfg: GROK_CONFIG, rootName: ".grok", legacyRelative: "sessions" },
  { cfg: KIMI_CONFIG, rootName: ".kimi-code", legacyRelative: "sessions" },
];

interface SessionCopy {
  toolName: DedupableToolName;
  sessionId: string;
  /** Main JSONL for file-backed tools; session directory for directory-backed tools. */
  path: string;
  sidecarDir?: string;
  identityName?: string;
  legacy: boolean;
  live: boolean;
  datasetRoot: string;
}

interface LoadedLayout extends ToolLayout {
  identities: Identity[];
  configDirs: Map<string, string>;
}

export interface DedupeResult {
  duplicateSessions: number;
  divergentSessions: number;
  mergedJsonlFiles: number;
  deferredJsonlFiles: number;
  copiedFiles: number;
  archivedPaths: number;
  assignedLegacySessions: number;
  unresolvedLegacySessions: number;
  archiveRoot?: string;
}

export interface DedupeOptions {
  home?: string;
  /** Additional trees laid out relative to home, normally rsync conflict backups. */
  supplementalRoots?: string[];
  dryRun?: boolean;
  /** Merge supplemental/conflicting copies without pruning live paths yet. */
  archiveDuplicates?: boolean;
  archiveRoot?: string;
  now?: Date;
}

export type JsonlMergeResult = "merged" | "unchanged" | "deferred" | "busy";
// "busy" is a deferral caused only by a live open owner: callers skip it without copying.
export type JsonlBeforeAppendHook = (destination: string) => Promise<void>;
let beforeJsonlAppend: JsonlBeforeAppendHook | undefined;
let beforeJsonlCreate: JsonlBeforeAppendHook | undefined;
let afterJsonlCreate: ((destination: string) => void) | undefined;
let beforeJsonlWrite: ((destination: string) => void) | undefined;
type JsonlWriter = (fd: number, payload: Buffer) => number;
const nativeJsonlWriter: JsonlWriter = (fd, payload) => writeSync(fd, payload, 0, payload.length);
let jsonlWriter = nativeJsonlWriter;
/** Test hook: interleave native writes after the final size or snapshot check. */
export function setJsonlWriter(writer?: JsonlWriter): void { jsonlWriter = writer ?? nativeJsonlWriter; }
/** Test hook for deterministic native-writer races. */
export function setJsonlBeforeAppendHook(hook?: JsonlBeforeAppendHook): void {
  beforeJsonlAppend = hook;
}
/** Test hook for deterministic exclusive-create races. */
export function setJsonlBeforeCreateHook(hook?: JsonlBeforeAppendHook): void {
  beforeJsonlCreate = hook;
}
/** Test hook for a native write between exclusive creation and our write. */
export function setJsonlAfterCreateHook(hook?: (destination: string) => void): void {
  afterJsonlCreate = hook;
}
/** Test hook after the final newline check, before the fresh owner check. */
export function setJsonlBeforeWriteHook(hook?: (destination: string) => void): void {
  beforeJsonlWrite = hook;
}

function slash(path: string): string {
  return path.split(sep).join("/");
}

function pathWithin(root: string, path: string): string | undefined {
  const rel = slash(relative(root, path));
  if (!rel || rel === ".." || rel.startsWith("../")) return undefined;
  return rel;
}

function expandForHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return resolve(home, path.slice(2));
  return resolve(path);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function loadLayouts(home: string): Promise<LoadedLayout[]> {
  const layouts: LoadedLayout[] = [];
  for (const layout of TOOL_LAYOUTS) {
    const registryPath = join(home, layout.rootName, "identities.json");
    const file = Bun.file(registryPath);
    const parsed = (await file.exists())
      ? parseIdentitiesFile(await file.json())
      : { version: 1 as const, identities: [] };
    const configDirs = new Map<string, string>();
    for (const identity of parsed.identities) {
      configDirs.set(identity.name, expandForHome(identity.configDir, home));
    }
    layouts.push({ ...layout, identities: parsed.identities, configDirs });
  }
  return layouts;
}

async function* walkFiles(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* walkFiles(path);
    else if (entry.isFile()) yield path;
  }
}

async function scanProfile(
  toolName: DedupableToolName,
  profileDir: string,
  identityName: string | undefined,
  datasetRoot: string,
  live: boolean,
  legacy: boolean,
): Promise<SessionCopy[]> {
  const sessionRoot =
    toolName === "claude" ? join(profileDir, "projects") : join(profileDir, "sessions");
  const copies: SessionCopy[] = [];

  if (toolName === "claude") {
    for await (const path of walkFiles(sessionRoot)) {
      const match = basename(path).match(UUID_FILE_PATTERN);
      if (!match) continue;
      const sessionId = match[1]!.toLowerCase();
      const sidecarDir = join(dirname(path), sessionId);
      copies.push({
        toolName,
        sessionId,
        path,
        ...(await exists(sidecarDir) ? { sidecarDir } : {}),
        identityName,
        legacy,
        live,
        datasetRoot,
      });
    }
    return copies;
  }

  if (toolName === "codex") {
    for await (const path of walkFiles(sessionRoot)) {
      if (!path.endsWith(".jsonl")) continue;
      const match = basename(path).match(UUID_IN_FILE_PATTERN);
      if (!match) continue;
      copies.push({
        toolName,
        sessionId: match[1]!.toLowerCase(),
        path,
        identityName,
        legacy,
        live,
        datasetRoot,
      });
    }
    return copies;
  }

  const marker = toolName === "grok" ? "summary.json" : "state.json";
  for await (const path of walkFiles(sessionRoot)) {
    if (basename(path) !== marker) continue;
    const sessionDir = dirname(path);
    const dirName = basename(sessionDir);
    const match = toolName === "grok" ? dirName.match(UUID_DIR_PATTERN) : dirName.match(KIMI_SESSION_DIR_PATTERN);
    if (!match) continue;
    copies.push({
      toolName,
      sessionId: (toolName === "grok" ? dirName : match[1]!).toLowerCase(),
      path: sessionDir,
      identityName,
      legacy,
      live,
      datasetRoot,
    });
  }
  return copies;
}

async function collectCopies(home: string, supplementalRoots: string[], layouts: LoadedLayout[]): Promise<SessionCopy[]> {
  const datasets = [{ root: home, live: true }, ...supplementalRoots.map((root) => ({ root, live: false }))];
  const copies: SessionCopy[] = [];

  for (const dataset of datasets) {
    for (const layout of layouts) {
      const toolName = layout.cfg.toolName as DedupableToolName;
      for (const [identityName, liveConfigDir] of layout.configDirs) {
        const rel = pathWithin(home, liveConfigDir);
        if (!rel) continue;
        copies.push(
          ...(await scanProfile(
            toolName,
            join(dataset.root, rel),
            identityName,
            dataset.root,
            dataset.live,
            false,
          )),
        );
      }

      const legacyProfile = join(dataset.root, layout.rootName);
      copies.push(
        ...(await scanProfile(toolName, legacyProfile, undefined, dataset.root, dataset.live, true)),
      );
    }
  }
  return copies;
}

function copyOrder(home: string, a: SessionCopy, b: SessionCopy): number {
  if (a.live !== b.live) return a.live ? -1 : 1;
  if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
  const aIdentity = a.identityName ?? "~legacy";
  const bIdentity = b.identityName ?? "~legacy";
  const byIdentity = aIdentity.localeCompare(bIdentity);
  if (byIdentity !== 0) return byIdentity;
  return (pathWithin(home, a.path) ?? a.path).localeCompare(pathWithin(home, b.path) ?? b.path);
}

const JSONL_STREAM_CHUNK = 1 << 20;
const NEWLINE_BYTE = Buffer.from("\n");

async function closeReadStream(stream: ReadStream): Promise<void> {
  if (stream.closed) return;
  await new Promise<void>((resolve) => {
    stream.once("close", resolve);
    stream.once("error", () => {});
    stream.destroy();
  });
}

/** Stream complete `\n`-terminated records as raw byte Buffers.
 * Only complete newline-terminated records are yielded: a live writer may have
 * emitted half a JSON object when rsync took its snapshot, and that source
 * snapshot remains retained for recovery. Byte-level scanning avoids JS max
 * string limits and preserves malformed UTF-8 intact. */
export async function* streamCompleteJsonlLines(
  path: string,
  options: { start?: number; end?: number; chunkBytes?: number } = {},
): AsyncGenerator<Buffer> {
  const { start, end, chunkBytes = JSONL_STREAM_CHUNK } = options;
  if (start !== undefined && end !== undefined && start > end) return;
  const stream = createReadStream(path, {
    highWaterMark: chunkBytes,
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
  });
  let held: Buffer[] = [];
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      let offset = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, offset)) {
        const part = chunk.subarray(offset, nl);
        yield held.length > 0 ? Buffer.concat([...held, part]) : part;
        held = [];
        offset = nl + 1;
      }
      if (offset < chunk.length) held.push(Buffer.from(chunk.subarray(offset)));
    }
  } finally {
    await closeReadStream(stream);
  }
}

/** 128-bit digest of a raw JSONL record (22 base64url chars) for bounded-memory multiset counts. */
export function jsonlLineKey(line: Buffer): string {
  return createHash("sha256").update(line).digest("base64url").slice(0, 22);
}

/** Stream complete `\n`-terminated records from an in-memory Buffer (for Buffer-backed tail callers). */
function* iterCompleteBufferLines(bytes: Buffer): Generator<Buffer> {
  let offset = 0;
  for (let nl = bytes.indexOf(10); nl !== -1; nl = bytes.indexOf(10, offset)) {
    yield bytes.subarray(offset, nl);
    offset = nl + 1;
  }
}

/** Write `payload` to `fd` via `jsonlWriter` in a single call.
 * Stops on a short write (without retrying) so callers treat any partial write as deferred. */
function writeAllJsonl(fd: number, payload: Buffer): number {
  const written = jsonlWriter(fd, payload);
  return written > 0 ? written : 0;
}

/** Re-check before a subsequent batch write that `fd` still has the expected byte size
 * and `destination` still resolves to the same `(dev, ino)` (catching concurrent appends
 * or rename/replace between async source reads). */
function destinationUnchangedForBatch(fd: number, destination: string, expectedSize: number): boolean {
  try {
    const fdStat = fstatSync(fd);
    if (fdStat.size !== expectedSize) return false;
    const pathStat = statSync(destination);
    return fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino;
  } catch {
    return false;
  }
}

class JsonlBatchWriter {
  private pending: Buffer[] = [];
  private held = 0;
  totalWritten = 0;
  failed = false;

  constructor(
    private readonly fd: number,
    private readonly destination: string,
    private readonly baseSize: number,
    private readonly limit = JSONL_STREAM_CHUNK,
    private hasWrittenBatch = false,
  ) {}

  private writePayload(payload: Buffer): boolean {
    if (this.hasWrittenBatch && !destinationUnchangedForBatch(this.fd, this.destination, this.baseSize + this.totalWritten)) {
      this.failed = true;
      return false;
    }
    const written = writeAllJsonl(this.fd, payload);
    this.totalWritten += written;
    this.hasWrittenBatch = true;
    if (written !== payload.length) {
      this.failed = true;
      return false;
    }
    return true;
  }

  pushLine(line: Buffer): boolean {
    if (this.failed) return false;
    if (line.length + 1 >= this.limit) {
      if (this.held > 0 && !this.flush()) return false;
      const payload = Buffer.allocUnsafe(line.length + 1);
      line.copy(payload, 0);
      payload[line.length] = 10;
      return this.writePayload(payload);
    }
    this.pending.push(Buffer.from(line), NEWLINE_BYTE);
    this.held += line.length + 1;
    if (this.held >= this.limit) return this.flush();
    return true;
  }

  flush(): boolean {
    if (this.failed) return false;
    if (this.held === 0) return true;
    const payload = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.held);
    this.pending = [];
    this.held = 0;
    return this.writePayload(payload);
  }
}

/** Last byte of a file at `size`, or undefined when empty or unreadable. */
async function readLastByte(path: string, size: number): Promise<number | undefined> {
  if (size <= 0) return undefined;
  const handle = await open(path, "r");
  try {
    const byte = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(byte, 0, 1, size - 1);
    return bytesRead === 1 ? byte[0] : undefined;
  } finally {
    await handle.close();
  }
}

/** Byte length of the complete newline-terminated prefix of `path`, or 0 when no newline exists. */
async function completePrefixLength(path: string, size: number): Promise<number> {
  if (size <= 0) return 0;
  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(JSONL_STREAM_CHUNK, size));
    let remaining = size;
    while (remaining > 0) {
      const readLen = Math.min(buf.length, remaining);
      const pos = remaining - readLen;
      const { bytesRead } = await handle.read(buf, 0, readLen, pos);
      if (bytesRead === 0) break;
      const idx = buf.subarray(0, bytesRead).lastIndexOf(10);
      if (idx !== -1) return pos + idx + 1;
      remaining = pos;
    }
    return 0;
  } finally {
    await handle.close();
  }
}

/** Count complete newline-terminated records in `path` without holding the file in RAM. */
async function countCompleteLines(path: string): Promise<number> {
  let count = 0;
  const stream = createReadStream(path, { highWaterMark: JSONL_STREAM_CHUNK });
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      for (let pos = chunk.indexOf(10); pos !== -1; pos = chunk.indexOf(10, pos + 1)) count++;
    }
  } finally {
    await closeReadStream(stream);
  }
  return count;
}

/** Stream complete-prefix bytes from `source` into an already-open destination `fd`
 * in 1 MiB newline-aligned chunks so concurrent O_APPEND writers never see a split line. */
async function streamCopyRangeToFd(
  source: string,
  fd: number,
  destination: string,
  baseSize: number,
  length: number,
): Promise<{ written: number; failed: boolean }> {
  if (length <= 0) return { written: 0, failed: false };
  const stream = createReadStream(source, { highWaterMark: JSONL_STREAM_CHUNK, start: 0, end: length - 1 });
  let total = 0;
  let hasWrittenBatch = false;
  let carry: Buffer[] = [];
  let carryLen = 0;

  const writeBatch = (payload: Buffer): boolean => {
    if (hasWrittenBatch && !destinationUnchangedForBatch(fd, destination, baseSize + total)) return false;
    const written = writeAllJsonl(fd, payload);
    total += written;
    hasWrittenBatch = true;
    return written === payload.length;
  };

  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      const lastNl = chunk.lastIndexOf(10);
      if (lastNl === -1) {
        carry.push(Buffer.from(chunk));
        carryLen += chunk.length;
        continue;
      }
      const head = chunk.subarray(0, lastNl + 1);
      const payload = carry.length > 0 ? Buffer.concat([...carry, head], carryLen + head.length) : head;
      carry = [];
      carryLen = 0;
      if (!writeBatch(payload)) return { written: total, failed: true };
      if (lastNl + 1 < chunk.length) {
        const tail = Buffer.from(chunk.subarray(lastNl + 1));
        carry.push(tail);
        carryLen = tail.length;
      }
    }
    if (carryLen > 0) {
      const payload = carry.length === 1 ? carry[0]! : Buffer.concat(carry, carryLen);
      if (!writeBatch(payload)) return { written: total, failed: true };
    }
    return { written: total, failed: total !== length };
  } finally {
    await closeReadStream(stream);
  }
}

function multiset(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

/** A multiset union preserves every occurrence present in the most complete
 * copy without counting a copied session twice. The longest source keeps its
 * native ordering; genuinely divergent events are appended in source order. */
export function mergeJsonlLineSets(sources: string[][]): string[] {
  if (sources.length === 0) return [];
  const base = [...sources].sort((a, b) => b.length - a.length)[0]!;
  return mergeJsonlLineSetsOnto(base, sources);
}

/** Add every missing occurrence to an existing destination without ever
 * removing or rewriting one of its lines. This is deliberately separate from
 * mergeJsonlLineSets(): a live agent may append to the destination while a
 * detached sync is running, so choosing another copy as the base and replacing
 * the file can lose an event written between the read and the rewrite. */
function mergeJsonlLineSetsOnto(base: string[], sources: string[][]): string[] {
  const desired = new Map<string, number>();
  for (const lines of sources) {
    const counts = multiset(lines);
    for (const [line, count] of counts) desired.set(line, Math.max(desired.get(line) ?? 0, count));
  }

  const merged = [...base];
  const present = multiset(merged);
  for (const lines of sources) {
    const seenInSource = new Map<string, number>();
    for (const line of lines) {
      const occurrence = (seenInSource.get(line) ?? 0) + 1;
      seenInSource.set(line, occurrence);
      if (occurrence <= (present.get(line) ?? 0)) continue;
      if ((present.get(line) ?? 0) >= (desired.get(line) ?? 0)) continue;
      merged.push(line);
      present.set(line, (present.get(line) ?? 0) + 1);
    }
  }
  return merged;
}

async function filesEqual(paths: string[]): Promise<boolean> {
  if (paths.length < 2) return true;
  const reference = paths[0]!;
  for (const path of paths.slice(1)) {
    if (!(await filesEqualPair(reference, path, false))) return false;
  }
  return true;
}

function sameFileSnapshot(a: { dev: number; ino: number; size: number; mtimeMs: number }, b: { dev: number; ino: number; size: number; mtimeMs: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

/** Open `destination` with full live-owner and snapshot guards right before the first append batch.
 * Never opens `destination` when no missing lines are found, so unchanged replays incur no ownership check. */
async function openGuardedAppendFd(
  destination: string,
  before: Stats,
  ownerPass: OpenOwnerPass,
): Promise<{ fd: number } | { status: "busy" | "deferred" }> {
  await beforeJsonlAppend?.(destination);
  // Filter busy files with the pass's budgeted lookup before opening a handle.
  // A snapshot miss still needs a fresh ownership check before writing below.
  if ((await hasOpenOwner(destination, ownerPass)) !== false) return { status: "busy" };

  let fd: number;
  try { fd = openSync(destination, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0)); }
  catch { return { status: "deferred" }; }
  try {
    const descriptorSnapshot = fstatSync(fd);
    const pathSnapshot = statSync(destination);
    if (!sameFileSnapshot(before, descriptorSnapshot) || !sameFileSnapshot(before, pathSnapshot)) {
      closeSync(fd);
      return { status: "deferred" };
    }
    if (descriptorSnapshot.size > 0) {
      const lastByte = Buffer.alloc(1);
      if (readSync(fd, lastByte, 0, 1, descriptorSnapshot.size - 1) !== 1 || lastByte[0] !== 10) {
        closeSync(fd);
        return { status: "deferred" };
      }
    }
    beforeJsonlWrite?.(destination);
    if ((await hasOpenOwnerBeforeWrite(destination, fd)) !== false) {
      closeSync(fd);
      return { status: "deferred" };
    }
    // The ownership lookup can yield; reject changes made while it ran.
    if (!sameFileSnapshot(before, fstatSync(fd)) || !sameFileSnapshot(before, statSync(destination))) {
      closeSync(fd);
      return { status: "deferred" };
    }
    return { fd };
  } catch {
    closeSync(fd);
    return { status: "deferred" };
  }
}

/** Stream missing lines from `lineStreams` into `destination` in a single pass.
 * Buffers up to 1 MiB of newline-aligned additions before lazily opening `destination`
 * with full live-owner/snapshot guards; unchanged replays never open `destination`. */
async function appendMissingLinesSinglePass(
  destination: string,
  before: Stats,
  present: Map<string, number>,
  sources: Array<() => AsyncIterable<Buffer> | Iterable<Buffer>>,
  dryRun: boolean,
  ownerPass: OpenOwnerPass,
): Promise<JsonlMergeResult> {
  let fd: number | undefined;
  let pending: Buffer[] = [];
  let held = 0;
  let totalWritten = 0;
  let hasWrittenBatch = false;

  const writePayload = async (payload: Buffer): Promise<JsonlMergeResult | undefined> => {
    if (fd === undefined) {
      const opened = await openGuardedAppendFd(destination, before, ownerPass);
      if ("status" in opened) return opened.status;
      fd = opened.fd;
    } else if (hasWrittenBatch && !destinationUnchangedForBatch(fd, destination, before.size + totalWritten)) {
      return "deferred";
    }
    // shortcut: a native partial write can follow the final snapshot, upgrade
    // when vendors expose a write lock or ais owns the writers.
    try {
      const written = writeAllJsonl(fd, payload);
      totalWritten += written;
      hasWrittenBatch = true;
      if (written !== payload.length) return "deferred";
    } catch {
      return "deferred";
    }
    return undefined;
  };

  const flushBatch = async (): Promise<JsonlMergeResult | undefined> => {
    if (held === 0) return undefined;
    const payload = pending.length === 1 ? pending[0]! : Buffer.concat(pending, held);
    pending = [];
    held = 0;
    return writePayload(payload);
  };

  try {
    for (const openSource of sources) {
      const seen = new Map<string, number>();
      for await (const line of openSource()) {
        const key = jsonlLineKey(line);
        const count = (seen.get(key) ?? 0) + 1;
        seen.set(key, count);
        if (count <= (present.get(key) ?? 0)) continue;
        if (dryRun) return "merged";
        present.set(key, (present.get(key) ?? 0) + 1);
        if (line.length + 1 >= JSONL_STREAM_CHUNK) {
          if (held > 0) {
            const abort = await flushBatch();
            if (abort) return abort;
          }
          const payload = Buffer.allocUnsafe(line.length + 1);
          line.copy(payload, 0);
          payload[line.length] = 10;
          const abort = await writePayload(payload);
          if (abort) return abort;
          continue;
        }
        pending.push(Buffer.from(line), NEWLINE_BYTE);
        held += line.length + 1;
        if (held >= JSONL_STREAM_CHUNK) {
          const abort = await flushBatch();
          if (abort) return abort;
        }
      }
    }
    if (held === 0 && fd === undefined) return "unchanged";
    const abort = await flushBatch();
    if (abort) return abort;
    try {
      fsyncSync(fd!);
      const afterWrite = fstatSync(fd!);
      if (afterWrite.size !== before.size + totalWritten || !sameFileSnapshot(afterWrite, statSync(destination))) {
        return "deferred";
      }
    } catch {
      return "deferred";
    }
    return "merged";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function streamMissingLinesToFd(
  fd: number,
  destination: string,
  baseSize: number,
  hasWrittenBatch: boolean,
  present: Map<string, number>,
  sources: string[],
): Promise<{ written: number; failed: boolean }> {
  const writer = new JsonlBatchWriter(fd, destination, baseSize, JSONL_STREAM_CHUNK, hasWrittenBatch);
  for (const source of sources) {
    const seen = new Map<string, number>();
    for await (const line of streamCompleteJsonlLines(source)) {
      const key = jsonlLineKey(line);
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      if (count <= (present.get(key) ?? 0)) continue;
      present.set(key, (present.get(key) ?? 0) + 1);
      if (!writer.pushLine(line)) return { written: writer.totalWritten, failed: true };
    }
  }
  const flushed = writer.flush();
  return { written: writer.totalWritten, failed: !flushed };
}

export async function mergeJsonlFiles(
  paths: string[],
  destination: string,
  dryRun: boolean,
  ownerPass: OpenOwnerPass = { lookups: 0 },
): Promise<JsonlMergeResult> {
  const uniquePaths = [...new Set(paths)];
  if (uniquePaths.length === 0) return "unchanged";
  const destinationExists = await exists(destination);

  // Pick the source with the most complete lines (tie-breaking by input order,
  // matching mergeJsonlLineSets) so its native ordering is preserved verbatim.
  if (!destinationExists) {
    if (dryRun) return "merged";
    let basePath = uniquePaths[0]!;
    if (uniquePaths.length > 1) {
      let bestCount = -1;
      for (const path of uniquePaths) {
        const count = await countCompleteLines(path);
        if (count > bestCount) {
          bestCount = count;
          basePath = path;
        }
      }
    }
    const baseSize = (await stat(basePath)).size;
    const baseCompleteLen = await completePrefixLength(basePath, baseSize);
    const extraSources = uniquePaths.filter((path) => path !== basePath);

    await mkdir(dirname(destination), { recursive: true });
    await beforeJsonlCreate?.(destination);
    let target: number;
    try {
      // Exclusive creation and the write use the same handle. O_APPEND also
      // protects native bytes written after creation from an offset-zero write.
      target = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "deferred";
      throw error;
    }
    try {
      afterJsonlCreate?.(destination);
      const preSize = fstatSync(target).size;
      if (preSize !== 0) return "deferred";
      // Stream the base source's complete newline-terminated prefix directly into
      // the exclusive handle (bounded by 1 MiB chunks), then stream-merge any
      // additional sources onto the same handle.
      // shortcut: a native partial write can follow the size check, upgrade
      // when vendors expose a write lock or ais owns the writers.
      const baseCopy = await streamCopyRangeToFd(basePath, target, destination, preSize, baseCompleteLen);
      if (baseCopy.failed) return "deferred";
      let totalWritten = baseCopy.written;
      if (extraSources.length > 0) {
        const present = new Map<string, number>();
        if (baseCompleteLen > 0) {
          for await (const line of streamCompleteJsonlLines(basePath, { start: 0, end: baseCompleteLen - 1 })) {
            const key = jsonlLineKey(line);
            present.set(key, (present.get(key) ?? 0) + 1);
          }
        }
        const extra = await streamMissingLinesToFd(target, destination, preSize + totalWritten, totalWritten > 0, present, extraSources);
        totalWritten += extra.written;
        if (extra.failed) return "deferred";
      }
      try {
        fsyncSync(target);
        const createdSnapshot = fstatSync(target);
        const pathSnapshot = statSync(destination);
        if (createdSnapshot.size !== preSize + totalWritten || !sameFileSnapshot(createdSnapshot, pathSnapshot)) return "deferred";
      } catch {
        return "deferred";
      }
    } finally {
      closeSync(target);
    }
    return "merged";
  }

  // Read by path without holding a descriptor so the fresh owner check below
  // does not mistake this merge's own read handle for a native writer.
  let before: Stats;
  try {
    before = await stat(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "deferred";
    throw error;
  }
  if (before.size > 0) {
    const lastByte = await readLastByte(destination, before.size).catch(() => undefined);
    if (lastByte !== 10) return "deferred";
  }
  const present = new Map<string, number>();
  try {
    if (before.size > 0) {
      for await (const line of streamCompleteJsonlLines(destination)) {
        const key = jsonlLineKey(line);
        present.set(key, (present.get(key) ?? 0) + 1);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "deferred";
    throw error;
  }
  let afterRead: Stats;
  try { afterRead = await stat(destination); }
  catch { return "deferred"; }
  if (!sameFileSnapshot(before, afterRead)) return "deferred";

  const candidateSources: string[] = [];
  for (const path of uniquePaths) {
    if (resolve(path) === resolve(destination)) continue;
    const srcStat = await stat(path).catch(() => undefined);
    if (srcStat && srcStat.dev === before.dev && srcStat.ino === before.ino) continue;
    candidateSources.push(path);
  }
  if (candidateSources.length === 0) return "unchanged";

  return appendMissingLinesSinglePass(
    destination,
    before,
    present,
    candidateSources.map((source) => () => streamCompleteJsonlLines(source)),
    dryRun,
    ownerPass,
  );
}

export type JsonlTailResult = JsonlMergeResult | "diverged";

export type TailSource = Buffer | { path: string; start: number; end: number };

/** Merge the bytes a sender holds beyond `offset` into a live history. The sender proved that the first
 * `offset` bytes of its file hash to `prefix`; this checks the destination's do too. Both then hold the same
 * prefix P: destination = P+X, sender = P+T, and the multiset union is P+X+(T minus X). Only the complete
 * lines of T the destination lacks are appended, so anything written to it meanwhile stays untouched.
 * "diverged" means the prefixes differ or the file shrank: the caller falls back to a full transfer. */
export async function mergeJsonlTail(
  destination: string,
  offset: number,
  prefix: string,
  tail: TailSource,
  ownerPass: OpenOwnerPass = { lookups: 0 },
  cache?: PrefixCache,
): Promise<JsonlTailResult> {
  let before: Stats;
  try { before = await stat(destination); } catch { return "diverged"; }
  if (before.size < offset) return "diverged";

  let hasCompleteTail: boolean;
  let tailCompleteEnd = -1;
  if (Buffer.isBuffer(tail)) {
    const lastNl = tail.lastIndexOf(10);
    hasCompleteTail = lastNl !== -1;
    tailCompleteEnd = lastNl;
  } else {
    const rangeLen = Math.max(0, tail.end - tail.start);
    if (rangeLen === 0) {
      hasCompleteTail = false;
    } else {
      const handle = await open(tail.path, "r");
      let shrank = false;
      try {
        const buf = Buffer.allocUnsafe(Math.min(JSONL_STREAM_CHUNK, rangeLen));
        let remaining = rangeLen;
        while (remaining > 0) {
          const readLen = Math.min(buf.length, remaining);
          const pos = tail.start + remaining - readLen;
          const { bytesRead } = await handle.read(buf, 0, readLen, pos);
          if (bytesRead < readLen) {
            shrank = true;
            break;
          }
          const idx = buf.subarray(0, bytesRead).lastIndexOf(10);
          if (idx !== -1) {
            tailCompleteEnd = pos + idx;
            break;
          }
          remaining -= readLen;
        }
      } finally {
        await handle.close();
      }
      if (shrank) return "deferred";
      hasCompleteTail = tailCompleteEnd >= tail.start;
    }
  }

  // Cheap busy check first: a history a native tool has open cannot be appended to, so skip the prefix hash.
  if (hasCompleteTail && (await hasOpenOwner(destination, ownerPass)) !== false) return "busy";
  if ((await hashPrefix(destination, offset, cache)) !== prefix) return "diverged";
  if (!hasCompleteTail) return "unchanged"; // the sender holds nothing beyond what we verified

  const extraSize = Number(before.size) - offset;
  if (extraSize > 0) {
    const lastByte = await readLastByte(destination, Number(before.size)).catch(() => undefined);
    if (lastByte !== 10) return "deferred";
  }
  const present = new Map<string, number>();
  try {
    if (extraSize > 0) {
      for await (const line of streamCompleteJsonlLines(destination, { start: offset, end: Number(before.size) - 1 })) {
        const key = jsonlLineKey(line);
        present.set(key, (present.get(key) ?? 0) + 1);
      }
    }
    if (!sameFileSnapshot(before, await stat(destination))) return "deferred";
  } catch { return "deferred"; }

  const iterateTail = (): AsyncIterable<Buffer> | Iterable<Buffer> =>
    Buffer.isBuffer(tail)
      ? iterCompleteBufferLines(tail.subarray(0, tailCompleteEnd + 1))
      : streamCompleteJsonlLines(tail.path, { start: tail.start, end: tailCompleteEnd });

  return appendMissingLinesSinglePass(destination, before, present, [iterateTail], false, ownerPass);
}

async function listRelativeFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for await (const path of walkFiles(root)) {
    const rel = pathWithin(root, path);
    if (rel) files.push(rel);
  }
  return files;
}

async function mergeDirectories(
  sourceDirs: string[],
  destination: string,
  dryRun: boolean,
  result: DedupeResult,
): Promise<void> {
  const byRelativePath = new Map<string, string[]>();
  for (const sourceDir of [...new Set(sourceDirs)]) {
    for (const rel of await listRelativeFiles(sourceDir)) {
      const paths = byRelativePath.get(rel) ?? [];
      paths.push(join(sourceDir, rel));
      byRelativePath.set(rel, paths);
    }
  }

  for (const [rel, paths] of byRelativePath) {
    const target = join(destination, rel);
    if (rel.endsWith(".jsonl")) {
      const mergeResult = await mergeJsonlFiles(paths, target, dryRun);
      if (mergeResult === "merged") result.mergedJsonlFiles++;
      else if (mergeResult === "deferred" || mergeResult === "busy") result.deferredJsonlFiles++;
      continue;
    }
    const candidates = await Promise.all(
      paths.map(async (path) => ({ path, info: await stat(path) })),
    );
    candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || b.info.size - a.info.size || a.path.localeCompare(b.path));
    const chosen = candidates[0]!.path;
    if ((await exists(target)) && (await filesEqual([target, chosen]))) continue;
    if (!dryRun) {
      await mkdir(dirname(target), { recursive: true });
      await copyFile(chosen, target);
    }
    result.copiedFiles++;
  }
}

async function moveToArchive(path: string, home: string, archiveRoot: string): Promise<boolean> {
  if (!(await exists(path))) return false;
  const rel = pathWithin(home, path);
  if (!rel) throw new Error(`Refusing to archive deduplicated path outside home: ${path}`);
  let destination = join(archiveRoot, rel);
  if (await exists(destination)) destination = `${destination}.${crypto.randomUUID()}`;
  await mkdir(dirname(destination), { recursive: true });
  await rename(path, destination);
  return true;
}

/** Read the recorded working directory from the first 100 lines of a JSONL session
 * without loading the full file into memory. Stops and closes the stream immediately on match or at 100 lines. */
export async function readRecordedCwdFromJsonl(path: string, maxLines = 100): Promise<string | undefined> {
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  let held: Buffer[] = [];
  let seenLines = 0;
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      let offset = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, offset)) {
        const part = chunk.subarray(offset, nl);
        const lineBuf = held.length > 0 ? Buffer.concat([...held, part]) : part;
        held = [];
        offset = nl + 1;
        const line = lineBuf.toString("utf8");
        if (line.trim()) {
          const entry = JSON.parse(line) as { cwd?: string; payload?: { cwd?: string } };
          const cwd = entry.cwd ?? entry.payload?.cwd;
          if (cwd) return cwd;
        }
        if (++seenLines >= maxLines) return undefined;
      }
      if (offset < chunk.length) held.push(Buffer.from(chunk.subarray(offset)));
    }
    if (seenLines < maxLines && held.length > 0) {
      const line = Buffer.concat(held).toString("utf8");
      if (line.trim()) {
        const entry = JSON.parse(line) as { cwd?: string; payload?: { cwd?: string } };
        const cwd = entry.cwd ?? entry.payload?.cwd;
        if (cwd) return cwd;
      }
    }
  } finally {
    await closeReadStream(stream);
  }
  return undefined;
}

async function recordedCwd(copy: SessionCopy): Promise<string | undefined> {
  try {
    if (copy.toolName === "grok") {
      const summary = (await Bun.file(join(copy.path, "summary.json")).json()) as { info?: { cwd?: string } };
      return summary.info?.cwd;
    }
    if (copy.toolName === "kimi") {
      const state = (await Bun.file(join(copy.path, "state.json")).json()) as { workDir?: string };
      return state.workDir;
    }
    return await readRecordedCwdFromJsonl(copy.path);
  } catch {
    // An unreadable legacy session remains in place rather than being guessed.
  }
  return undefined;
}

async function identityForLegacy(copy: SessionCopy, layout: LoadedLayout): Promise<string | undefined> {
  let identityName: string | undefined;
  const cwd = await recordedCwd(copy);
  if (cwd) {
    const matched = matchDirectory(cwd, layout.identities);
    if (matched && !("ambiguous" in matched)) identityName = matched.identity.name;
  }
  if (!identityName && layout.identities.length === 1) identityName = layout.identities[0]!.name;
  return identityName;
}

async function destinationForLegacy(copy: SessionCopy, layout: LoadedLayout): Promise<SessionCopy | undefined> {
  const identityName = copy.identityName ?? (await identityForLegacy(copy, layout));
  if (!identityName) return undefined;
  const configDir = layout.configDirs.get(identityName);
  if (!configDir) return undefined;
  const legacyRoot = join(copy.datasetRoot, layout.rootName, layout.legacyRelative);
  const rel = pathWithin(legacyRoot, copy.path);
  if (!rel) return undefined;
  const sessionRoot = copy.toolName === "claude" ? join(configDir, "projects") : join(configDir, "sessions");
  const path = join(sessionRoot, rel);
  return {
    ...copy,
    path,
    ...(copy.sidecarDir ? { sidecarDir: join(dirname(path), copy.sessionId) } : {}),
    identityName,
    legacy: false,
    live: true,
    datasetRoot: dirname(configDir),
  };
}

function destinationForSupplemental(copy: SessionCopy, home: string): SessionCopy | undefined {
  const rel = pathWithin(copy.datasetRoot, copy.path);
  if (!rel) return undefined;
  const path = join(home, rel);
  return {
    ...copy,
    path,
    ...(copy.sidecarDir ? { sidecarDir: join(dirname(path), copy.sessionId) } : {}),
    live: true,
    datasetRoot: home,
  };
}

async function mergeGroup(
  group: SessionCopy[],
  home: string,
  layouts: LoadedLayout[],
  dryRun: boolean,
  archiveDuplicates: boolean,
  archiveRoot: string,
  result: DedupeResult,
): Promise<void> {
  const liveCopies = group.filter((copy) => copy.live);
  let canonical =
    liveCopies.length > 0
      ? [...liveCopies].sort((a, b) => copyOrder(home, a, b))[0]!
      : destinationForSupplemental([...group].sort((a, b) => copyOrder(home, a, b))[0]!, home);
  if (!canonical) return;

  if (canonical.legacy && group.every((copy) => copy.legacy)) {
    const canonicalToolName = canonical.toolName;
    const layout = layouts.find((candidate) => candidate.cfg.toolName === canonicalToolName)!;
    const assigned = await destinationForLegacy(canonical, layout);
    if (assigned) {
      canonical = assigned;
      result.assignedLegacySessions++;
    } else {
      result.unresolvedLegacySessions++;
    }
  }

  const duplicateLiveCopies = liveCopies.filter((copy) => copy.path !== canonical.path);
  if (duplicateLiveCopies.length > 0) result.duplicateSessions++;
  const deferredBefore = result.deferredJsonlFiles;

  if (canonical.toolName === "claude" || canonical.toolName === "codex") {
    const paths = [canonical.path, ...group.map((copy) => copy.path)].filter(
      (path, index, all) => all.indexOf(path) === index && group.some((copy) => copy.path === path),
    );
    if (!(await filesEqual(paths))) result.divergentSessions++;
    const mergeResult = await mergeJsonlFiles(paths, canonical.path, dryRun);
    if (mergeResult === "merged") result.mergedJsonlFiles++;
    else if (mergeResult === "deferred" || mergeResult === "busy") result.deferredJsonlFiles++;
    if (canonical.toolName === "claude") {
      const sidecars = group.map((copy) => copy.sidecarDir).filter((path): path is string => Boolean(path));
      if (sidecars.length > 0) {
        await mergeDirectories(sidecars, canonical.sidecarDir ?? join(dirname(canonical.path), canonical.sessionId), dryRun, result);
      }
    }
  } else {
    await mergeDirectories(group.map((copy) => copy.path), canonical.path, dryRun, result);
  }

  if (result.deferredJsonlFiles > deferredBefore) return;

  if (dryRun) {
    result.archivedPaths += duplicateLiveCopies.reduce(
      (count, copy) => count + 1 + (copy.sidecarDir ? 1 : 0),
      0,
    );
    return;
  }

  if (!archiveDuplicates) return;

  for (const copy of duplicateLiveCopies) {
    if (await moveToArchive(copy.path, home, archiveRoot)) result.archivedPaths++;
    if (copy.sidecarDir && (await moveToArchive(copy.sidecarDir, home, archiveRoot))) result.archivedPaths++;
  }
}

/**
 * Deduplicate native usage/session stores by each tool's stable session ID.
 * Copies within the same identity, legacy top-level roots, machine-specific
 * cwd buckets, and retained conflict snapshots are unioned before an explicit
 * dedupe may move redundant live paths into a recoverable cache archive.
 */
export async function deduplicateUsageData(options: DedupeOptions = {}): Promise<DedupeResult> {
  const home = options.home ?? homedir();
  const supplementalRoots = options.supplementalRoots ?? [];
  const dryRun = options.dryRun ?? false;
  const archiveDuplicates = options.archiveDuplicates ?? true;
  const archiveRoot =
    options.archiveRoot ??
    join(aisRemoteCacheDir(home), "dedupe-backups", (options.now ?? new Date()).toISOString().replaceAll(":", "-"));
  const result: DedupeResult = {
    duplicateSessions: 0,
    divergentSessions: 0,
    mergedJsonlFiles: 0,
    deferredJsonlFiles: 0,
    copiedFiles: 0,
    archivedPaths: 0,
    assignedLegacySessions: 0,
    unresolvedLegacySessions: 0,
  };

  const layouts = await loadLayouts(home);
  const copies = await collectCopies(home, supplementalRoots, layouts);

  // A stable session ID is only a dedupe key inside one identity. The old
  // global key silently moved a valid session out of one identity whenever a
  // copy existed under another. Legacy top-level copies are associated with a
  // sole existing identity for that ID where possible, otherwise by their
  // recorded cwd/directory rules; ambiguous archives remain in the legacy
  // store instead of being guessed or hidden.
  const identitiesBySession = new Map<string, Set<string>>();
  for (const copy of copies) {
    if (copy.legacy || !copy.identityName) continue;
    const key = `${copy.toolName}:${copy.sessionId}`;
    const identities = identitiesBySession.get(key) ?? new Set<string>();
    identities.add(copy.identityName);
    identitiesBySession.set(key, identities);
  }
  for (const copy of copies) {
    if (!copy.legacy) continue;
    const identities = identitiesBySession.get(`${copy.toolName}:${copy.sessionId}`);
    if (identities?.size === 1) {
      copy.identityName = [...identities][0];
      continue;
    }
    const layout = layouts.find((candidate) => candidate.cfg.toolName === copy.toolName)!;
    copy.identityName = await identityForLegacy(copy, layout);
  }

  const groups = new Map<string, SessionCopy[]>();
  for (const copy of copies) {
    const key = `${copy.toolName}:${copy.identityName ?? "~legacy"}:${copy.sessionId}`;
    const group = groups.get(key) ?? [];
    group.push(copy);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    if (group.length === 1 && group[0]!.live && !group[0]!.legacy) continue;
    await mergeGroup(group, home, layouts, dryRun, archiveDuplicates, archiveRoot, result);
  }

  if (!dryRun && result.archivedPaths > 0) result.archiveRoot = archiveRoot;
  return result;
}
