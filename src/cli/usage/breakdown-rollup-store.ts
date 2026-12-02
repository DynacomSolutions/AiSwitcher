import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { breakdownRollupKey } from "./breakdown-rollup-requests.ts";

/**
 * Files of the daily breakdown rollup, all under `<cache>/usage/breakdown-daily/`:
 *
 *   <key>.json         the served rollup of one target (columnar sums). Readers parse it. Rewritten when the sums change.
 *   <key>.d/<xx>.json      one shard (256, by the first two hex digits of the source key): the cells of its source files with a
 *                          fingerprint each. Collector only; only the shards that changed are rewritten.
 *   <key>.d/<xx>.sub.json  the pre-summed subtotal of one shard, with a revision. The served rollup records which revision it holds.
 *   <key>.manifest.json    the fingerprint of every source file (current and retained), the zone and flags. Small: an
 *                          unchanged tick reads only this.
 *   <key>.lock             one collector per target at a time (owner pid, stale timeout; never signals the owner).
 *   status.json        failures and files that lag behind, for readers. Rewritten only when its content changes.
 *   progress.json      when the collector last checked each target, the attempt in flight, strikes and holds. Collector only.
 *   requests/          coalesced refresh markers (breakdown-rollup-requests.ts).
 */

export const ROLLUP_SCHEMA_VERSION = 1 as const;
export type RollupTool = "claude" | "codex";
export type RollupTargetKind = "identity" | "pool";

export function hasRollupReader(tool: string): tool is RollupTool {
  return tool === "claude" || tool === "codex";
}

/** Columnar, dictionary-encoded rollup of one target. A day index of -1 is an undated event. */
export interface BreakdownRollup {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  tool: RollupTool;
  identity: string;
  /** A pool folder holds the sessions of pooled launches. They are counted on the pool, never split per member. */
  kind: RollupTargetKind;
  zone: string;
  generatedAt: string;
  filesRead: number;
  retired?: true;
  dict: { days: string[]; kinds: string[]; names: string[]; models: string[] };
  cols: {
    day: number[]; kind: number[]; name: number[]; model: number[];
    calls: number[]; input: number[]; output: number[]; cacheRead: number[]; cacheWrite: number[]; cost: number[];
  };
  /** Models with tokens and no list price: their tokens are excluded from `cost`. */
  unpricedModels: string[];
  /** Source files that no longer exist but still count: their cells are retained, never re-read. */
  filesRetained?: number;
  /** shard id -> revision of the shard subtotal this rollup holds. Collector bookkeeping for incremental updates. */
  shards?: Record<string, string>;
}

export interface RollupFile {
  rollup: BreakdownRollup;
  /** Changes whenever the file is rewritten. */
  rev: string;
  bytes: number;
}

export function breakdownRollupPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.json`);
}

export function breakdownRollupShardDir(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.d`);
}

export function breakdownRollupManifestPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.manifest.json`);
}

export function breakdownRollupLockPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.lock`);
}

/** Counts of atomic writes since the last reset, for tests and benchmarks. */
export const rollupWriteStats = { files: 0, bytes: 0, paths: [] as string[] };
export function resetRollupWriteStats(): void {
  rollupWriteStats.files = 0;
  rollupWriteStats.bytes = 0;
  rollupWriteStats.paths = [];
}

/** Atomic write: a temporary file named by this code, fsync, rename. */
export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    const text = JSON.stringify(value);
    rollupWriteStats.files++;
    rollupWriteStats.bytes += text.length;
    if (rollupWriteStats.paths.length < 10_000) rollupWriteStats.paths.push(path);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* best-effort temp cleanup */ }
    throw error;
  }
}

const TEMP_NAME = /^(?:[a-f0-9]{64}(?:\.manifest)?\.json|[a-f0-9]{2}(?:\.sub)?\.json|status\.json|progress\.json)\.\d+\.[0-9a-f-]{36}\.tmp$/u;

/** Removes temporary files of an interrupted write, only those this code names, only in the rollup folder. */
export function removeStaleRollupTemporaries(root: string, olderThanMs = 3_600_000, now = Date.now()): number {
  let removed = 0;
  const sweep = (directory: string): void => {
    let names: string[];
    try { names = readdirSync(directory); } catch { return; }
    for (const name of names) {
      if (!TEMP_NAME.test(name)) continue;
      try {
        if (now - statSync(join(directory, name)).mtimeMs < olderThanMs) continue;
        unlinkSync(join(directory, name));
        removed++;
      } catch { /* gone, or in use */ }
    }
  };
  sweep(root);
  let entries: string[] = [];
  try { entries = readdirSync(root); } catch { /* no folder yet */ }
  for (const name of entries) if (/^[a-f0-9]{64}\.d$/u.test(name)) sweep(join(root, name));
  return removed;
}

/* ------------------------------------ lock --------------------------------------- */

/** A lock older than this is taken over, whatever its owner does: the owner touches it between files. */
export const ROLLUP_LOCK_STALE_MS = 15 * 60_000;

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface RollupLock {
  /** Keeps the lock fresh. Call between files. */
  touch(): void;
  release(): void;
}

/**
 * One collector per target. Created with O_EXCL and the owner's pid. A lock is stale when its owner pid is gone or when it was not
 * touched for `staleMs`; a stale lock is replaced. The owner is never signalled. Returns undefined when another live collector holds it.
 */
export function acquireRollupLock(path: string, staleMs = ROLLUP_LOCK_STALE_MS, now = Date.now()): RollupLock | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mine = `${process.pid}:${randomUUID()}`;
  const create = (): boolean => {
    try {
      const fd = openSync(path, "wx", 0o600);
      try { writeFileSync(fd, mine, "utf8"); } finally { closeSync(fd); }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  if (!create()) {
    let stale = false;
    try {
      const owner = Number.parseInt(readFileSync(path, "utf8").split(":")[0] ?? "", 10);
      stale = !Number.isFinite(owner) || !pidAlive(owner) || now - statSync(path).mtimeMs > staleMs;
    } catch { stale = true; }
    if (!stale) return undefined;
    // Replace through a rename: of two collectors that find the same stale lock, only one create wins afterwards.
    const claim = `${path}.${process.pid}.${randomUUID()}.stale`;
    try { renameSync(path, claim); unlinkSync(claim); } catch { /* another collector replaced it first */ }
    if (!create()) return undefined;
  }
  return {
    touch() { try { const t = new Date(); utimesSync(path, t, t); } catch { /* lock replaced */ } },
    release() { try { if (readFileSync(path, "utf8") === mine) unlinkSync(path); } catch { /* already gone */ } },
  };
}

/* ------------------------------ file change marker ----------------------------- */

/** The change marker of a file, from its stat alone: inode, size and both times. Undefined when it is absent. */
export function fileRev(path: string): string | undefined {
  try {
    const info = statSync(path);
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return undefined;
  }
}

export const breakdownRollupRev = fileRev;

/* ---------------------------------- reader cache --------------------------------- */

function validRollup(value: unknown): value is BreakdownRollup {
  const r = value as Partial<BreakdownRollup> | undefined;
  if (!r || r.schemaVersion !== ROLLUP_SCHEMA_VERSION || typeof r.tool !== "string" || typeof r.identity !== "string" ||
      (r.kind !== "identity" && r.kind !== "pool") || typeof r.zone !== "string" || typeof r.generatedAt !== "string" ||
      typeof r.filesRead !== "number" || !r.dict || !r.cols || !Array.isArray(r.unpricedModels)) return false;
  const { days, kinds, names, models } = r.dict;
  if (![days, kinds, names, models].every(Array.isArray)) return false;
  const lengths = Object.values(r.cols).map((column) => (Array.isArray(column) ? column.length : -1));
  return lengths.length === 10 && lengths.every((n) => n >= 0 && n === lengths[0]);
}

/** Heap bytes the cache counts per byte of JSON text. Measured with Bun 1.4 (`process.memoryUsage().heapUsed` after `JSON.parse` of a
 * 200,000 row rollup, 13.8 MB of text): 1.16 bytes per byte. The cache counts 2, so the bound holds with headroom for the dictionaries
 * and the response arrays built from a rollup. The bound counts heap, not file size. */
export const PARSED_HEAP_FACTOR = 2;

/** Parsed rollups kept for readers, evicted least recently used first once their file bytes pass `maxBytes`. */
export class RollupCache {
  private readonly entries = new Map<string, RollupFile>();
  private total = 0;

  constructor(public maxBytes: number) {}

  get(path: string, rev: string): RollupFile | undefined {
    const hit = this.entries.get(path);
    if (!hit) return undefined;
    if (hit.rev !== rev) { this.drop(path); return undefined; }
    this.entries.delete(path);
    this.entries.set(path, hit);
    return hit;
  }

  set(path: string, file: RollupFile): void {
    this.drop(path);
    if (file.bytes > this.maxBytes) return;
    this.entries.set(path, file);
    this.total += file.bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.maxBytes) break;
      if (oldest === path) continue;
      this.entries.delete(oldest);
      this.total -= entry.bytes;
    }
  }

  drop(path: string): void {
    const entry = this.entries.get(path);
    if (!entry) return;
    this.entries.delete(path);
    this.total -= entry.bytes;
  }

  clear(): void {
    this.entries.clear();
    this.total = 0;
  }

  get bytes(): number { return this.total; }
  get size(): number { return this.entries.size; }
}

function defaultCacheBytes(): number {
  const raw = Number.parseInt(process.env.AIS_BREAKDOWN_ROLLUP_CACHE_MB ?? "", 10);
  return (Number.isFinite(raw) && raw > 0 ? raw : 64) * 1024 * 1024;
}

/** The server's cache of parsed rollups. The collector never uses it: it reads parts files. */
export const rollupReadCache = new RollupCache(defaultCacheBytes());

/** For tests: forget parsed rollups. */
export function clearBreakdownRollupCache(): void {
  rollupReadCache.clear();
}

/** Reads one rollup. A parsed copy is reused while its inode, size and times are unchanged. */
export function readBreakdownRollup(path: string, cache: RollupCache = rollupReadCache): RollupFile | undefined {
  const rev = fileRev(path);
  if (rev === undefined) {
    cache.drop(path);
    return undefined;
  }
  const hit = cache.get(path, rev);
  if (hit) return hit;
  try {
    const text = readFileSync(path, "utf8");
    const value = JSON.parse(text) as unknown;
    if (!validRollup(value)) return undefined;
    const file: RollupFile = { rollup: value, rev, bytes: text.length * PARSED_HEAP_FACTOR };
    cache.set(path, file);
    return file;
  } catch {
    return undefined;
  }
}

/* ------------------------------------ status ------------------------------------- */

export interface RollupStatusEntry {
  /** First failed refresh of this target since its last good one. */
  failedSince?: string;
  /** Source files whose content may be newer than the rollup (changing during a read, or unreadable). */
  behind?: number;
  behindSince?: string;
}

export interface RollupStatus {
  schemaVersion: 1;
  entries: Record<string, RollupStatusEntry>;
}

const statusPath = (root: string): string => join(root, "status.json");
const statusCache = new Map<string, { rev: string; status: RollupStatus }>();

export function readRollupStatus(root: string): RollupStatus {
  const path = statusPath(root);
  const rev = fileRev(path);
  if (rev === undefined) return { schemaVersion: 1, entries: {} };
  const hit = statusCache.get(path);
  if (hit?.rev === rev) return hit.status;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<RollupStatus>;
    const status: RollupStatus = value.schemaVersion === 1 && value.entries && typeof value.entries === "object"
      ? { schemaVersion: 1, entries: value.entries }
      : { schemaVersion: 1, entries: {} };
    statusCache.set(path, { rev, status });
    return status;
  } catch {
    return { schemaVersion: 1, entries: {} };
  }
}

/** Writes the status only when it differs from what is on disk, so readers' ETags stay stable between changes. */
export function writeRollupStatus(root: string, status: RollupStatus): boolean {
  const entries = Object.fromEntries(Object.entries(status.entries).filter(([, entry]) => entry.failedSince || entry.behind));
  const next: RollupStatus = { schemaVersion: 1, entries };
  if (JSON.stringify(readRollupStatus(root).entries) === JSON.stringify(entries)) return false;
  atomicWriteJson(statusPath(root), next);
  return true;
}

export function rollupStatusRev(root: string): string {
  return fileRev(statusPath(root)) ?? "none";
}

/* ----------------------------------- progress ------------------------------------ */

const progressPath = (root: string): string => join(root, "progress.json");

export interface RollupProgress {
  /** key -> ms of the last check of that target. */
  checked: Record<string, number>;
  /** Written before a target does work, removed when it finishes. A child killed mid-target leaves it behind. */
  attempt?: { key: string; at: number };
  /** key -> consecutive attempts that did not finish. */
  strikes: Record<string, number>;
  /** key -> ms before which the target is not tried again. */
  holdUntil: Record<string, number>;
}

export function readRollupProgress(root: string): RollupProgress {
  try {
    const value = JSON.parse(readFileSync(progressPath(root), "utf8")) as Partial<RollupProgress>;
    const object = (x: unknown): Record<string, number> => (x && typeof x === "object" ? (x as Record<string, number>) : {});
    const attempt = value.attempt && typeof value.attempt.key === "string" && typeof value.attempt.at === "number" ? value.attempt : undefined;
    return { checked: object(value.checked), ...(attempt ? { attempt } : {}), strikes: object(value.strikes), holdUntil: object(value.holdUntil) };
  } catch {
    return { checked: {}, strikes: {}, holdUntil: {} };
  }
}

export function writeRollupProgress(root: string, progress: RollupProgress): void {
  atomicWriteJson(progressPath(root), { schemaVersion: 2, ...progress });
}
