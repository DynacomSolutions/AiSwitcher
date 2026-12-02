import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { breakdownRollupKey } from "./breakdown-rollup-requests.ts";

/**
 * Files of the daily breakdown rollup, all under `<cache>/usage/breakdown-daily/`:
 *
 *   <key>.json         the served rollup of one target (columnar sums). Readers parse it. Rewritten when the sums change.
 *   <key>.d/<xx>.json      one shard (256, by the first two hex digits of the source key): the cells of its source files with a
 *                          fingerprint each. Collector only; only the shards that changed are rewritten.
 *   <key>.d/<xx>.sub.json  the pre-summed subtotal of one shard, with a revision and the hash of the shard text it was summed from. The
 *                          served rollup records which revision it holds. A shard whose hash does not match is summed again.
 *   <key>.manifest.json    the fingerprint of every source file (current and retained), the zone and flags. Small: an
 *                          unchanged tick reads only this.
 *   <key>.lock             one collector per target at a time (owner pid, host, boot id, pid namespace; stale timeout; never signals).
 *   <key>.attempt          written by the collector that works on the target, removed when it stops (also on SIGTERM). One left
 *                          behind with no live lock means the collector died mid-target.
 *   status.json        failures and files that lag behind, for readers. Rewritten only when its content changes.
 *   progress.json      when the collector last checked each target, strikes and holds. Collector only.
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

export function breakdownRollupAttemptPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.attempt`);
}

/** Test seam: called before every atomic write with its path. A test makes a write throw by throwing here. */
export const rollupTestHooks: { beforeWrite?: (path: string) => void } = {};

/** Counts of atomic writes since the last reset, for tests and benchmarks. */
export const rollupWriteStats = { files: 0, bytes: 0, paths: [] as string[] };
export function resetRollupWriteStats(): void {
  rollupWriteStats.files = 0;
  rollupWriteStats.bytes = 0;
  rollupWriteStats.paths = [];
}

/** Atomic write: a temporary file named by this code, fsync, rename. */
export function atomicWriteJson(path: string, value: unknown): void {
  rollupTestHooks.beforeWrite?.(path);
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

/** Where a process runs. Two processes share a pid space only when all three fields are equal. */
export interface RollupOwnerEnv {
  host: string;
  /** Kernel boot id; "" where it cannot be read. */
  boot: string;
  /** Inode of the pid namespace; "" where it cannot be read. */
  ns: string;
}

export function currentRollupEnv(): RollupOwnerEnv {
  let boot = "";
  let ns = "";
  try { boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { /* not Linux, or hidden */ }
  try { ns = readlinkSync("/proc/self/ns/pid"); } catch { /* not Linux, or hidden */ }
  return { host: hostname(), boot, ns };
}

interface LockRecord { pid: number; id: string; env?: RollupOwnerEnv }

/** The current JSON record, or the older `pid:uuid` text (written before the environment was recorded). */
function parseLock(text: string): LockRecord | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockRecord>;
    if (typeof value.pid === "number" && typeof value.id === "string") return { pid: value.pid, id: value.id, ...(value.env ? { env: value.env } : {}) };
  } catch { /* older format */ }
  const pid = Number.parseInt(text.split(":")[0] ?? "", 10);
  return Number.isFinite(pid) ? { pid, id: text } : undefined;
}

const sameEnv = (a: RollupOwnerEnv, b: RollupOwnerEnv): boolean => a.host === b.host && a.boot === b.boot && a.ns === b.ns;

export interface RollupLock {
  /** Keeps the lock fresh. Call between files. */
  touch(): void;
  release(): void;
}

export interface RollupLockOptions {
  staleMs?: number;
  now?: number;
  /** Test seam: this process's environment. */
  env?: RollupOwnerEnv;
  /** Test seam: called after the stale lock was read and before it is claimed. */
  beforeClaim?: () => void;
}

/**
 * One collector per target. Created with O_EXCL; the file holds the owner's pid, host, boot id and pid namespace. A lock is stale when it
 * was not touched for `staleMs`, or, only when the owner runs in this same host, boot and pid namespace, when its pid is gone. A lock
 * from another host or namespace counts as live until the timeout (its pid means nothing here). A stale lock is claimed by a rename;
 * if what the rename took is not what was judged stale (another collector replaced it in between), it is put back and the takeover
 * fails. The owner is never signalled. Returns undefined when another live collector holds the lock.
 */
export function acquireRollupLock(path: string, options: RollupLockOptions = {}): RollupLock | undefined {
  const staleMs = options.staleMs ?? ROLLUP_LOCK_STALE_MS;
  const now = options.now ?? Date.now();
  const env = options.env ?? currentRollupEnv();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mine = JSON.stringify({ pid: process.pid, id: randomUUID(), env } satisfies LockRecord);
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
    let judged: string | undefined;
    let stale = false;
    try {
      judged = readFileSync(path, "utf8");
      const owner = parseLock(judged);
      const timedOut = now - statSync(path).mtimeMs > staleMs;
      // An older lock has no environment: its owner is assumed to be on this host.
      const local = owner !== undefined && (owner.env === undefined || sameEnv(owner.env, env));
      stale = owner === undefined || timedOut || (local && !pidAlive(owner.pid));
    } catch { stale = true; }
    if (!stale) return undefined;
    options.beforeClaim?.();
    const claim = `${path}.${process.pid}.${randomUUID()}.stale`;
    try { renameSync(path, claim); } catch { /* another collector replaced it first */ }
    let claimed: string | undefined;
    try { claimed = readFileSync(claim, "utf8"); } catch { claimed = undefined; }
    if (claimed !== undefined && judged !== undefined && claimed !== judged) {
      // We took a lock that is not the stale one: put it back, and leave the target to its owner.
      try { linkSync(claim, path); } catch { /* a newer lock already exists: that one wins */ }
      try { unlinkSync(claim); } catch { /* gone */ }
      return undefined;
    }
    try { unlinkSync(claim); } catch { /* gone */ }
    if (!create()) return undefined;
  }
  return {
    touch() { try { const t = new Date(); utimesSync(path, t, t); } catch { /* lock replaced */ } },
    release() { try { if (readFileSync(path, "utf8") === mine) unlinkSync(path); } catch { /* already gone */ } },
  };
}

/* ----------------------------------- attempt mark ---------------------------------- */

export function writeRollupAttempt(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, String(Date.now()), { mode: 0o600 });
  } catch { /* a missing mark only costs the strike of a killed child */ }
}

export function clearRollupAttempt(path: string): void {
  try { unlinkSync(path); } catch { /* none */ }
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

/** Parsed rollups and recent built answers kept for readers, evicted least recently used first once their bytes pass `maxBytes`. */
export class RollupCache {
  private readonly entries = new Map<string, { rev: string; bytes: number; value: unknown }>();
  private total = 0;

  constructor(public maxBytes: number) {}

  private lookup(key: string, rev: string): unknown {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.rev !== rev) { this.drop(key); return undefined; }
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  private store(key: string, rev: string, bytes: number, value: unknown): void {
    this.drop(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { rev, bytes, value });
    this.total += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.total <= this.maxBytes) break;
      if (oldest === key) continue;
      this.entries.delete(oldest);
      this.total -= entry.bytes;
    }
  }

  get(path: string, rev: string): RollupFile | undefined {
    return this.lookup(`file:${path}`, rev) as RollupFile | undefined;
  }

  set(path: string, file: RollupFile): void {
    this.store(`file:${path}`, file.rev, file.bytes, file);
  }

  /** A built series answer by its ETag. Counted inside the same bound as the parsed rollups. */
  getBody<T>(etag: string): T | undefined {
    return this.lookup(`body:${etag}`, etag) as T | undefined;
  }

  setBody(etag: string, bytes: number, body: unknown): void {
    this.store(`body:${etag}`, etag, bytes, body);
  }

  drop(key: string): void {
    for (const name of [key, `file:${key}`]) {
      const entry = this.entries.get(name);
      if (!entry) continue;
      this.entries.delete(name);
      this.total -= entry.bytes;
    }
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
  /** key -> consecutive attempts that did not finish. */
  strikes: Record<string, number>;
  /** key -> ms before which the target is not tried again. */
  holdUntil: Record<string, number>;
}

export function readRollupProgress(root: string): RollupProgress {
  try {
    const value = JSON.parse(readFileSync(progressPath(root), "utf8")) as Partial<RollupProgress>;
    const object = (x: unknown): Record<string, number> => (x && typeof x === "object" ? (x as Record<string, number>) : {});
    return { checked: object(value.checked), strikes: object(value.strikes), holdUntil: object(value.holdUntil) };
  } catch {
    return { checked: {}, strikes: {}, holdUntil: {} };
  }
}

export function writeRollupProgress(root: string, progress: RollupProgress): void {
  atomicWriteJson(progressPath(root), { schemaVersion: 2, ...progress });
}
