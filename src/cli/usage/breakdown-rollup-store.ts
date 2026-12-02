import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { breakdownRollupKey } from "./breakdown-rollup-requests.ts";

/**
 * Files of the daily breakdown rollup, all under `<cache>/usage/breakdown-daily/`:
 *
 *   <key>.json         the served rollup of one target (columnar sums). Readers parse it. Rewritten when the sums change.
 *   <key>.parts.json   the collector's per-file cells with a fingerprint per source file. Collector only.
 *   <key>.manifest.json  the fingerprint of every source file, the zone and flags. Small: an unchanged tick reads only this.
 *   status.json        failures and files that lag behind, for readers. Rewritten only when its content changes.
 *   progress.json      when the collector last checked each target. Collector only.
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

export function breakdownRollupPartsPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.parts.json`);
}

/** Atomic write: a temporary file named by this code, fsync, rename. */
export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value), "utf8");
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

const TEMP_NAME = /^(?:[a-f0-9]{64}(?:\.parts|\.manifest)?\.json|status\.json|progress\.json)\.\d+\.[0-9a-f-]{36}\.tmp$/u;

/** Removes temporary files of an interrupted write, only those this code names, only in the rollup folder. */
export function removeStaleRollupTemporaries(root: string, olderThanMs = 3_600_000, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(root); } catch { return 0; }
  for (const name of names) {
    if (!TEMP_NAME.test(name)) continue;
    try {
      if (now - statSync(join(root, name)).mtimeMs < olderThanMs) continue;
      unlinkSync(join(root, name));
      removed++;
    } catch { /* gone, or in use */ }
  }
  return removed;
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
    const file: RollupFile = { rollup: value, rev, bytes: text.length };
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

/** key -> ms of the last check of that target. */
export function readRollupProgress(root: string): Record<string, number> {
  try {
    const value = JSON.parse(readFileSync(progressPath(root), "utf8")) as { checked?: Record<string, number> };
    return value.checked && typeof value.checked === "object" ? value.checked : {};
  } catch {
    return {};
  }
}

export function writeRollupProgress(root: string, checked: Record<string, number>): void {
  atomicWriteJson(progressPath(root), { schemaVersion: 1, checked });
}
