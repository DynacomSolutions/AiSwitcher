import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { isRetired } from "../../identities/retired.ts";
import { isSwapPool } from "../../identities/swap-pool.ts";
import "../../identities/model-price-source.ts";
import { estimateChatModelTokenCost } from "../../identities/model-pricing.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";
import { reportableModelOrLabel } from "../../shared/model-id.ts";
import {
  attributeClaudeEvents,
  attributeCodexEvents,
  listSourceFiles,
  projectSourceFile,
  type AttributionSink,
  type BreakdownDeps,
  type BreakdownKind,
  type UsageLot,
} from "./breakdown.ts";
import { sourceFingerprint } from "./breakdown-projection-cache.ts";
import { breakdownRollupKey, breakdownRollupRoot, clearBreakdownRollupRequest, readBreakdownRollupRequests } from "./breakdown-rollup-requests.ts";
import {
  ROLLUP_SCHEMA_VERSION,
  RollupCache,
  acquireRollupLock,
  atomicWriteJson,
  clearRollupAttempt,
  breakdownRollupAttemptPath,
  breakdownRollupLockPath,
  breakdownRollupManifestPath,
  breakdownRollupPath,
  breakdownRollupShardDir,
  fileRev,
  hasRollupReader,
  readBreakdownRollup,
  readRollupProgress,
  readRollupStatus,
  removeStaleRollupTemporaries,
  writeRollupAttempt,
  writeRollupProgress,
  writeRollupStatus,
  type BreakdownRollup,
  type RollupStatusEntry,
  type RollupTargetKind,
  type RollupTool,
} from "./breakdown-rollup-store.ts";
import { collectTargets } from "./run.ts";
import { aisNativeTokscaleConfigDir, readTokscaleBucketTimezone, tokscalePinnedZone } from "./tokscale.ts";

export { hasRollupReader, ROLLUP_SCHEMA_VERSION };

/**
 * Daily rollup of the per-tool-call breakdown.
 *
 * Files per target (see breakdown-rollup-store.ts):
 *   - `<key>.d/<xx>.json`: one of 256 SHARDS (first two hex digits of the source key). It holds the day cells of its source files with a
 *     fingerprint each. Only the collector reads it, and only the shards that hold a changed file are read and rewritten.
 *   - `<key>.d/<xx>.sub.json`: the pre-summed subtotal of that shard, with a revision.
 *   - `<key>.manifest.json`: the fingerprint of every source file (current and retained) plus zone and flags. An unchanged tick reads
 *     only this file and stats the sources.
 *   - `<key>.json`: the served rollup. It holds the revision of each shard subtotal it contains. An update takes the served rollup,
 *     subtracts the old subtotal of each changed shard and adds the new one, so it never reads the other shards. If a revision does not
 *     match (a crash between writes, a resumed run) the rollup is rebuilt from all subtotals, one shard at a time.
 * Write order: shard, subtotal, rollup, manifest. The manifest goes last, so any run that stopped early (a crash, ENOSPC) leaves it behind
 * the files and the next run goes through the same shards again. The subtotal records the hash of the shard text it was summed from: a
 * shard written without its subtotal shows as a mismatch on that next visit and is summed again, so the served rollup is never kept
 * with a wrong sum. A subtotal revision that the rollup does not hold makes the next run rebuild the rollup from all subtotals.
 *
 * A source file that no longer exists is RETAINED: its cells stay in the rollup and are never re-read. Claude deletes old transcripts
 * (`cleanupPeriodDays`) and Breakdown defaults to all time, so history must not shrink (the same idea as the retained sessions of the
 * usage snapshot, `retained-sessions.ts`). A source that is REPLACED (same path, new content) updates its cells. A file that moved
 * (same device, inode, size and mtime under a new path) replaces its retained entry instead of counting twice. After a zone change the
 * retained cells keep the day keys of their old zone: their events are gone.
 *
 * DAY KEYS follow the usage snapshot rule: the day is cut in the zone Tokscale buckets in (`scanner.bucketTimezone` of
 * the isolated native config, when chrono-tz parses it), otherwise in the machine's local zone. A zone change re-cuts every current
 * file from the projection cache.
 *
 * THE ATTRIBUTION RULE is the one in `breakdown.ts` (the same walk, through `AttributionSink`). Cost is priced when a
 * rollup is assembled, per (day, kind, name, model) cell, so it stays an ESTIMATE at chat list rates.
 *
 * A file that changes during both reads does not fail the identity: its second read is used and it counts as "behind"
 * (status.json), so the series shows the identity as `stale` until a clean read. A file that cannot be read keeps its
 * last cells and counts as behind too.
 */

/** The IANA zone day keys are cut in: Tokscale's pinned zone, else the local zone. */
export function usageDayZone(): string {
  return tokscalePinnedZone(readTokscaleBucketTimezone(aisNativeTokscaleConfigDir())) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** "YYYY-MM-DD" of an instant in `zone`. Memoised per minute, because every real zone offset is whole minutes. */
export function dayKeyFormatter(zone: string): (ms: number) => string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  const memo = new Map<number, string>();
  return (ms) => {
    const minute = Math.floor(ms / 60_000);
    const hit = memo.get(minute);
    if (hit !== undefined) return hit;
    const parts: Record<string, string> = {};
    for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
    const key = `${(parts.year ?? "").padStart(4, "0")}-${parts.month}-${parts.day}`;
    if (memo.size > 50_000) memo.clear();
    memo.set(minute, key);
    return key;
  };
}

/* ----------------------------- file aggregate ----------------------------- */

/** [day | null, kind, name, model, calls, input, output, cacheRead, cacheWrite]. A null day is an undated event. */
export type DailyCell = [string | null, string, string, string, number, number, number, number, number];

class DailyAccumulator implements AttributionSink {
  private readonly cells = new Map<string, DailyCell>();

  constructor(private readonly dayKey: (ms: number) => string) {}

  private cell(atMs: number | undefined, kind: BreakdownKind, name: string, rawModel: string): DailyCell {
    const day = atMs === undefined ? null : this.dayKey(atMs);
    const model = reportableModelOrLabel(rawModel);
    const key = `${day ?? ""}\u0000${kind}\u0000${name}\u0000${model}`;
    let cell = this.cells.get(key);
    if (!cell) this.cells.set(key, (cell = [day, kind, name, model, 0, 0, 0, 0, 0]));
    return cell;
  }

  addProject(): void { /* projects are not part of the daily rollup */ }

  add(kind: BreakdownKind, name: string, model: string, tokens: UsageLot, atMs: number | undefined): void {
    const cell = this.cell(atMs, kind, name, model);
    cell[5] += tokens.input;
    cell[6] += tokens.output;
    cell[7] += tokens.cacheRead;
    cell[8] += tokens.cacheWrite;
  }

  countCall(kind: BreakdownKind, name: string, atMs: number | undefined, _server?: string, model = "unknown"): void {
    this.cell(atMs, kind, name, model)[4] += 1;
  }

  result(): DailyCell[] {
    return [...this.cells.values()].filter((cell) => cell[4] + cell[5] + cell[6] + cell[7] + cell[8] > 0);
  }
}

/** The daily cells of one file's projection events, through the shared attribution walk. All time: no window. */
export function dailyCellsFromEvents(tool: RollupTool, events: readonly unknown[][], zone: string): DailyCell[] {
  const sink = new DailyAccumulator(dayKeyFormatter(zone));
  if (tool === "claude") attributeClaudeEvents(events, Number.NEGATIVE_INFINITY, sink);
  else attributeCodexEvents(events, Number.NEGATIVE_INFINITY, sink);
  return sink.result();
}

/* ---------------------------------- shards ---------------------------------- */

const STRIDE = 9;

/** Per-file cells, flat. `c` holds STRIDE numbers per cell: day, kind, name, model as indexes into the shard's `strings`
 * (day -1 is an undated event), then calls, input, output, cacheRead, cacheWrite. */
interface ShardFile {
  fp: string;
  c: number[];
  /** The cells may be older than the file: it changed during both reads, or could not be read. */
  m?: 1;
}

interface Shard {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  strings: string[];
  files: Record<string, ShardFile>;
}

interface ShardSub {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  rev: string;
  /** sha256 of the shard file text this subtotal was summed from. */
  h: string;
  strings: string[];
  c: number[];
}

interface RollupManifest {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  zone: string;
  kind: RollupTargetKind;
  retired: boolean;
  /** Keys of files whose cells may be older than the file. */
  moving: string[];
  /** Source key -> fingerprint, for the current files and the retained ones. */
  files: Record<string, string>;
  /** Source key -> session id (the file's base name), so a retained entry can be dropped when that session shows up as a current file. */
  ids?: Record<string, string>;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const shardOf = (key: string): string => key.slice(0, 2);

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
}

/** The shard and the hash of its text on disk ("" when there is none, so a subtotal of a vanished shard never matches). */
function readShard(path: string): { shard: Shard; hash: string } {
  let text = "";
  try { text = readFileSync(path, "utf8"); } catch { /* none yet */ }
  try {
    const value = JSON.parse(text) as Partial<Shard>;
    if (value && value.schemaVersion === ROLLUP_SCHEMA_VERSION && Array.isArray(value.strings) && value.files && typeof value.files === "object") {
      let ok = true;
      for (const file of Object.values(value.files)) if (!file || typeof file.fp !== "string" || !Array.isArray(file.c) || file.c.length % STRIDE !== 0) ok = false;
      if (ok) return { shard: value as Shard, hash: sha256(text) };
    }
  } catch { /* damaged or missing */ }
  return { shard: { schemaVersion: ROLLUP_SCHEMA_VERSION, strings: [], files: {} }, hash: "" };
}

function readSub(path: string): ShardSub | undefined {
  const value = readJson<Partial<ShardSub>>(path);
  if (!value || value.schemaVersion !== ROLLUP_SCHEMA_VERSION || typeof value.rev !== "string" || typeof value.h !== "string" || !Array.isArray(value.strings) ||
      !Array.isArray(value.c) || value.c.length % STRIDE !== 0) return undefined;
  return value as ShardSub;
}

/** Shard ids that have a shard file but no subtotal file: one directory listing, no file reads. */
function shardsWithoutSub(shardDir: string): string[] {
  let names: string[] = [];
  try { names = readdirSync(shardDir); } catch { return []; }
  const subs = new Set(names.filter((name) => /^[a-f0-9]{2}\.sub\.json$/u.test(name)).map((name) => name.slice(0, 2)));
  return names.filter((name) => /^[a-f0-9]{2}\.json$/u.test(name)).map((name) => name.slice(0, 2)).filter((id) => !subs.has(id));
}

function readManifest(path: string): RollupManifest | undefined {
  const value = readJson<Partial<RollupManifest>>(path);
  if (!value || value.schemaVersion !== ROLLUP_SCHEMA_VERSION || typeof value.zone !== "string" || !value.files ||
      typeof value.files !== "object" || !Array.isArray(value.moving)) return undefined;
  return value as RollupManifest;
}

function encodeCells(cells: readonly DailyCell[], strings: string[], index: Map<string, number>): number[] {
  const at = (value: string): number => {
    let found = index.get(value);
    if (found === undefined) { found = strings.length; strings.push(value); index.set(value, found); }
    return found;
  };
  const out: number[] = [];
  for (const [day, kind, name, model, ...numbers] of cells) out.push(day === null ? -1 : at(day), at(kind), at(name), at(model), ...numbers);
  return out;
}

function decodeCells(strings: readonly string[], c: readonly number[]): DailyCell[] {
  const out: DailyCell[] = [];
  for (let i = 0; i < c.length; i += STRIDE) {
    out.push([c[i]! < 0 ? null : strings[c[i]!]!, strings[c[i + 1]!]!, strings[c[i + 2]!]!, strings[c[i + 3]!]!, c[i + 4]!, c[i + 5]!, c[i + 6]!, c[i + 7]!, c[i + 8]!]);
  }
  return out;
}

const cellKey = (cell: DailyCell): string => `${cell[0] ?? ""}\u0000${cell[1]}\u0000${cell[2]}\u0000${cell[3]}`;

/** Adds `cells` times `sign` into `into`. A cell that reaches zero is dropped. */
function addCells(into: Map<string, DailyCell>, cells: readonly DailyCell[], sign: 1 | -1): void {
  for (const cell of cells) {
    const key = cellKey(cell);
    let sum = into.get(key);
    if (!sum) into.set(key, (sum = [cell[0], cell[1], cell[2], cell[3], 0, 0, 0, 0, 0]));
    for (let n = 4; n < STRIDE; n++) (sum[n] as number) += sign * (cell[n] as number);
    if (sum[4] === 0 && sum[5] === 0 && sum[6] === 0 && sum[7] === 0 && sum[8] === 0) into.delete(key);
  }
}

/** Rewrites a shard with a fresh string table, so replaced files leave no strings behind. */
function compactShard(shard: Shard): Shard {
  const strings: string[] = [];
  const index = new Map<string, number>();
  const files: Record<string, ShardFile> = {};
  for (const [key, file] of Object.entries(shard.files)) {
    files[key] = { fp: file.fp, c: encodeCells(decodeCells(shard.strings, file.c), strings, index), ...(file.m ? { m: 1 as const } : {}) };
  }
  return { schemaVersion: ROLLUP_SCHEMA_VERSION, strings, files };
}

function sumShard(shard: Shard): DailyCell[] {
  const sums = new Map<string, DailyCell>();
  for (const file of Object.values(shard.files)) addCells(sums, decodeCells(shard.strings, file.c), 1);
  return [...sums.values()];
}

function rollupCells(rollup: BreakdownRollup): Map<string, DailyCell> {
  const out = new Map<string, DailyCell>();
  const { dict, cols } = rollup;
  for (let i = 0; i < cols.day.length; i++) {
    const cell: DailyCell = [cols.day[i]! < 0 ? null : dict.days[cols.day[i]!]!, dict.kinds[cols.kind[i]!]!, dict.names[cols.name[i]!]!, dict.models[cols.model[i]!]!,
      cols.calls[i]!, cols.input[i]!, cols.output[i]!, cols.cacheRead[i]!, cols.cacheWrite[i]!];
    out.set(cellKey(cell), cell);
  }
  return out;
}

/* --------------------------------- rollup --------------------------------- */

function buildRollup(
  tool: RollupTool,
  identity: Identity,
  kind: RollupTargetKind,
  zone: string,
  now: Date,
  filesRead: number,
  filesRetained: number,
  shards: Record<string, string>,
  summed: DailyCell[],
): BreakdownRollup {
  const cells = summed.sort((a, b) =>
    (a[0] ?? "").localeCompare(b[0] ?? "") || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]) || a[3].localeCompare(b[3]));
  const days = [...new Set(cells.map((cell) => cell[0]).filter((day): day is string => day !== null))].sort();
  const kinds = [...new Set(cells.map((cell) => cell[1]))].sort();
  const names = [...new Set(cells.map((cell) => cell[2]))].sort();
  const models = [...new Set(cells.map((cell) => cell[3]))].sort();
  const index = (list: string[]) => new Map(list.map((value, i) => [value, i]));
  const dayAt = index(days);
  const kindAt = index(kinds);
  const nameAt = index(names);
  const modelAt = index(models);
  const cols: BreakdownRollup["cols"] = { day: [], kind: [], name: [], model: [], calls: [], input: [], output: [], cacheRead: [], cacheWrite: [], cost: [] };
  const unpriced = new Set<string>();
  for (const cell of cells) {
    const [day, cellKind, name, model, calls, input, output, cacheRead, cacheWrite] = cell;
    let cost = 0;
    if (input + output + cacheRead + cacheWrite > 0) {
      const priced = estimateChatModelTokenCost(model, input, output, cacheRead, cacheWrite);
      if (priced === undefined) unpriced.add(model);
      else cost = priced;
    }
    cols.day.push(day === null ? -1 : dayAt.get(day)!);
    cols.kind.push(kindAt.get(cellKind)!);
    cols.name.push(nameAt.get(name)!);
    cols.model.push(modelAt.get(model)!);
    cols.calls.push(calls);
    cols.input.push(input);
    cols.output.push(output);
    cols.cacheRead.push(cacheRead);
    cols.cacheWrite.push(cacheWrite);
    cols.cost.push(cost);
  }
  return {
    schemaVersion: ROLLUP_SCHEMA_VERSION,
    tool,
    identity: identity.name,
    kind,
    zone,
    generatedAt: now.toISOString(),
    filesRead,
    ...(filesRetained > 0 ? { filesRetained } : {}),
    shards,
    ...(isRetired(identity) ? { retired: true as const } : {}),
    dict: { days, kinds, names, models },
    cols,
    unpricedModels: [...unpriced].sort(),
  };
}

export interface RollupDeps extends BreakdownDeps {
  /** Rollup directory; defaults to `~/.ais/cache/usage/breakdown-daily`. */
  rollupRoot?: string;
  /** Day zone override for tests; defaults to `usageDayZone()`. */
  zone?: string;
  /** Epoch ms after which a refresh stops starting new work. At least one changed file is always processed. */
  deadline?: number;
  /** Resident set size in bytes. Test seam; defaults to the process's. */
  rss?: () => number;
  /** Stop between files when the resident set passes this. Default `AIS_BREAKDOWN_ROLLUP_RSS_MB` or 1 GiB. */
  maxRssBytes?: number;
  /** Called once, right after the target's lock is taken and before it does any work (the collector writes its attempt mark here). */
  onWork?: () => void;
  /** Files of the target, when the caller listed them already. */
  prelisted?: { files: string[]; unreadable: boolean; sourceFailure: boolean };
  /** True when a session id (a source file's base name) is a current file of ANOTHER target. A retained entry with such an id is dropped. */
  foreignId?: (id: string) => boolean;
}

export type RollupRefreshOutcome = "updated" | "unchanged" | "failed" | "partial" | "unavailable" | "locked";

export interface RollupRefreshResult {
  outcome: RollupRefreshOutcome;
  /** Source files whose cells may be older than the file (changing during a read, or unreadable). */
  behind: number;
}

/** The scan child stops cleanly between files above this resident set and resumes on the next tick. 1 GiB: the sharded update of a
 * 10,000 file identity peaks far below it (see the benchmark in docs/agents/usage-tokscale.md), so only a runaway reaches it. */
export function breakdownRollupMaxRssBytes(): number {
  const raw = Number.parseInt(process.env.AIS_BREAKDOWN_ROLLUP_RSS_MB ?? "", 10);
  return (Number.isFinite(raw) && raw > 0 ? raw : 1024) * 1024 * 1024;
}

/** What a SIGTERM must undo: the lock of the target in hand and its attempt mark (see installRollupTermHandler). */
let activeLockRelease: (() => void) | undefined;
let activeAttemptClear: (() => void) | undefined;

const isMissingFile = (error: unknown): boolean => !!error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT";

/** First four parts of a real stat fingerprint (device, inode, size, mtime). Undefined for any other fingerprint form. */
function moveKeyOf(fp: string): string | undefined {
  const parts = fp.split(":");
  return parts.length >= 5 ? parts.slice(0, 4).join(":") : undefined;
}

/**
 * Brings one target's rollup up to date. Only changed and new files cost work: their events come from the projection cache or the
 * source, and only the shards that hold them are read and rewritten. Removed files are retained. An unchanged target reads only its
 * manifest. A failed listing keeps the last good rollup. One collector per target (a lock file): a busy target answers `locked`.
 */
export async function refreshIdentityRollup(
  tool: ToolConfig["toolName"],
  identity: Identity,
  deps: RollupDeps = {},
): Promise<RollupRefreshResult> {
  if (!hasRollupReader(tool)) return { outcome: "unavailable", behind: 0 };
  const root = deps.rollupRoot ?? breakdownRollupRoot();
  const zone = deps.zone ?? usageDayZone();
  const kind: RollupTargetKind = isSwapPool(identity) ? "pool" : "identity";
  const retired = isRetired(identity);
  const rollupPath = breakdownRollupPath(root, tool, identity.name, identity.configDir);
  const manifestPath = breakdownRollupManifestPath(root, tool, identity.name, identity.configDir);
  const shardDir = breakdownRollupShardDir(root, tool, identity.name, identity.configDir);

  const listed = deps.prelisted ?? listSourceFiles(tool, identity, new Date(0), deps);
  if (listed.sourceFailure) return { outcome: "failed", behind: 0 };

  const fingerprint = deps.sourceFingerprint ?? sourceFingerprint;
  const current = new Map<string, { file: string; fp: string }>();
  const unstatable: string[] = [];
  for (const file of listed.files) {
    const key = sha256(file);
    try {
      current.set(key, { file, fp: fingerprint(file) });
    } catch (error) {
      if (!isMissingFile(error)) unstatable.push(key);
    }
  }

  const manifest = readManifest(manifestPath);
  const zoneSame = manifest?.zone === zone;
  // A retained entry whose session id is a current file (in this or another target) counts twice: it is dropped.
  const currentIds = new Set([...current.values()].map((value) => basename(value.file)));
  const supersededKeys = Object.entries(manifest?.ids ?? {})
    .filter(([key, id]) => !current.has(key) && !unstatable.includes(key) && (currentIds.has(id) || deps.foreignId?.(id) === true))
    .map(([key]) => key);
  const subless = manifest !== undefined ? shardsWithoutSub(shardDir) : [];
  const upToDate = manifest !== undefined && zoneSame && subless.length === 0 && manifest.kind === kind && manifest.retired === retired && manifest.moving.length === 0 &&
    unstatable.length === 0 && supersededKeys.length === 0 && fileRev(rollupPath) !== undefined &&
    [...current].every(([key, value]) => manifest.files[key] === value.fp);
  if (upToDate) return { outcome: "unchanged", behind: 0 };

  const lock = acquireRollupLock(breakdownRollupLockPath(root, tool, identity.name, identity.configDir));
  if (!lock) return { outcome: "locked", behind: 0 };
  activeLockRelease = () => lock.release();
  try {
    deps.onWork?.();
    mkdirSync(shardDir, { recursive: true, mode: 0o700 });
    const known = manifest?.files ?? {};
    const retainedFps = new Map<string, string>();
    for (const [key, fp] of Object.entries(known)) {
      const moveKey = moveKeyOf(fp);
      if (!current.has(key) && !unstatable.includes(key) && moveKey) retainedFps.set(moveKey, key);
    }

    // Work per shard: the files to parse and the retained entries a moved file replaces.
    const work = new Map<string, { parse: Array<[string, { file: string; fp: string }]>; drop: string[] }>();
    const slot = (key: string) => { let w = work.get(shardOf(key)); if (!w) work.set(shardOf(key), (w = { parse: [], drop: [] })); return w; };
    const dropped = new Set<string>();
    const dropRetained = (key: string): void => { if (dropped.has(key)) return; dropped.add(key); slot(key).drop.push(key); };
    // A shard whose subtotal is missing is visited even when none of its files changed (see `unsummed` below).
    for (const id of subless) if (!work.has(id)) work.set(id, { parse: [], drop: [] });
    for (const key of supersededKeys) { dropRetained(key); const fp = known[key]; const mk = fp ? moveKeyOf(fp) : undefined; if (mk) retainedFps.delete(mk); }
    for (const [key, now] of current) {
      if (zoneSame && known[key] === now.fp && !manifest!.moving.includes(key)) continue;
      slot(key).parse.push([key, now]);
      const moved = !known[key] ? moveKeyOf(now.fp) : undefined;
      const old = moved ? retainedFps.get(moved) : undefined;
      if (old) { dropRetained(old); retainedFps.delete(moved!); }
    }

    const existing = readBreakdownRollup(rollupPath, new RollupCache(0))?.rollup;
    let delta: Map<string, DailyCell> | undefined = existing && existing.zone === zone && zoneSame && existing.shards ? rollupCells(existing) : undefined;
    const revs: Record<string, string> = { ...(existing?.shards ?? {}) };
    const moving = new Set<string>();
    for (const key of unstatable) moving.add(key);

    const rss = deps.rss ?? (() => process.memoryUsage.rss());
    const maxRss = deps.maxRssBytes ?? breakdownRollupMaxRssBytes();
    let processed = 0;
    let partial = false;
    const overBudget = (): boolean => {
      if (processed === 0) return false;
      if (deps.deadline !== undefined && Date.now() > deps.deadline) return true;
      if (rss() > maxRss) {
        try { Bun.gc(true); } catch { /* no gc hook */ }
        return rss() > maxRss;
      }
      return false;
    };

    for (const [id, { parse, drop }] of [...work.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const shardPath = join(shardDir, `${id}.json`);
      const subPath = join(shardDir, `${id}.sub.json`);
      const { shard, hash: shardHash } = readShard(shardPath);
      const oldSub = readSub(subPath);
      let oldCells: DailyCell[] = [];
      if (delta) {
        // The subtotal on disk must be the one the rollup holds. If not, rebuild from every subtotal at the end.
        if (oldSub && revs[id] === oldSub.rev) oldCells = decodeCells(oldSub.strings, oldSub.c);
        else if (oldSub || revs[id] !== undefined) delta = undefined;
      }
      for (const key of drop) delete shard.files[key];
      const index = new Map(shard.strings.map((value, i) => [value, i]));
      // A subtotal summed from other shard text (the previous run wrote the shard and died before its subtotal) is summed again.
      // A shard with files and no readable subtotal (its first subtotal write failed, or the file was lost or damaged) is summed too:
      // otherwise delta never holds its cells and the rollup misses the shard until one of its files changes.
      const unsummed = shardHash !== "" && Object.keys(shard.files).length > 0 && oldSub === undefined;
      let changed = drop.length > 0 || unsummed || (oldSub !== undefined && oldSub.h !== shardHash);
      for (const [key, now] of parse) {
        if (overBudget()) { partial = true; break; }
        processed++;
        lock.touch();
        const prev = shard.files[key];
        if (prev && prev.fp === now.fp && !prev.m && zoneSame) continue; // a resumed or healed run: already parsed
        const projected = await projectSourceFile(tool, identity, now.file, deps, true);
        changed = true;
        if (projected.sourceError) {
          // Keep the last cells of a file that cannot be read, and say they are behind.
          if (prev) { shard.files[key] = { ...prev, m: 1 }; moving.add(key); }
          continue;
        }
        shard.files[key] = { fp: now.fp, c: encodeCells(dailyCellsFromEvents(tool, projected.events, zone), shard.strings, index), ...(projected.moving ? { m: 1 as const } : {}) };
        if (projected.moving) moving.add(key);
      }
      if (changed || partial) {
        const compact = compactShard(shard);
        const sums = sumShard(compact);
        const subStrings: string[] = [];
        const rev = randomUUID();
        const text = JSON.stringify(compact);
        atomicWriteJson(shardPath, compact);
        atomicWriteJson(subPath, { schemaVersion: ROLLUP_SCHEMA_VERSION, rev, h: sha256(text), strings: subStrings, c: encodeCells(sums, subStrings, new Map()) } satisfies ShardSub);
        if (delta) { addCells(delta, oldCells, -1); addCells(delta, sums, 1); }
        revs[id] = rev;
      }
      if (partial) break;
    }
    // Files that were moving before and were not parsed again this run still count as behind.
    for (const key of manifest?.moving ?? []) if (current.has(key) && !work.get(shardOf(key))?.parse.some(([k]) => k === key)) moving.add(key);
    if (partial) return { outcome: "partial", behind: 0 };

    // The served rollup: the incremental sum, or a rebuild from every shard subtotal (one at a time).
    let summed: DailyCell[];
    if (delta) {
      summed = [...delta.values()];
    } else {
      const all = new Map<string, DailyCell>();
      for (const key of Object.keys(revs)) delete revs[key];
      // Every shard that has a subtotal or a shard file. A shard whose subtotal is missing, damaged or summed from other text is summed
      // again here (one shard in memory at a time), so a rebuild never misses a shard.
      const ids = new Set<string>();
      try { for (const name of readdirSync(shardDir)) { const m = /^([a-f0-9]{2})(?:\.sub)?\.json$/u.exec(name); if (m) ids.add(m[1]!); } } catch { /* none */ }
      for (const id of [...ids].sort()) {
        const subPath = join(shardDir, `${id}.sub.json`);
        let sub = readSub(subPath);
        const { shard, hash } = readShard(join(shardDir, `${id}.json`));
        if (hash !== "" && (!sub || sub.h !== hash)) {
          const strings: string[] = [];
          const rev = randomUUID();
          sub = { schemaVersion: ROLLUP_SCHEMA_VERSION, rev, h: hash, strings, c: encodeCells(sumShard(shard), strings, new Map()) };
          atomicWriteJson(subPath, sub);
        }
        if (!sub) continue;
        addCells(all, decodeCells(sub.strings, sub.c), 1);
        revs[id] = sub.rev;
      }
      summed = [...all.values()];
    }
    const files: Record<string, string> = { ...known };
    const ids: Record<string, string> = { ...(manifest?.ids ?? {}) };
    for (const [key, value] of current) { files[key] = value.fp; ids[key] = basename(value.file); }
    for (const key of drop_keys(work)) { delete files[key]; delete ids[key]; }
    const retainedCount = Object.keys(files).filter((key) => !current.has(key)).length;
    atomicWriteJson(rollupPath, buildRollup(tool, identity, kind, zone, deps.now?.() ?? new Date(), current.size, retainedCount, revs, summed));
    atomicWriteJson(manifestPath, { schemaVersion: ROLLUP_SCHEMA_VERSION, zone, kind, retired, moving: [...moving], files, ids } satisfies RollupManifest);
    return { outcome: "updated", behind: moving.size };
  } catch {
    return { outcome: "failed", behind: 0 };
  } finally {
    activeLockRelease = undefined;
    lock.release();
  }
}

function drop_keys(work: Map<string, { drop: string[] }>): string[] {
  return [...work.values()].flatMap((w) => w.drop);
}

/* -------------------------------- collector -------------------------------- */

export interface RollupRefreshSummary {
  updated: number;
  unchanged: number;
  failed: number;
  /** Targets left for the next tick: the time or memory budget ended, a target stopped part way, another collector held it,
   * or its last attempt died and it is held back. */
  deferred: number;
}

export interface RollupCollectorTarget {
  toolName: ToolConfig["toolName"];
  identity: Identity;
}

export interface RollupCollectorDeps extends RollupDeps {
  /** Test seam: the targets to keep current. Defaults to every claude and codex identity and pool folder, retired ones too. */
  targets?: () => Promise<RollupCollectorTarget[]>;
  /** Time budget of one call in ms. Default `AIS_BREAKDOWN_ROLLUP_BUDGET_MS` or 45 s. */
  budgetMs?: number;
  clock?: () => number;
}

/** Retired targets are checked again after this long. Their files rarely change. */
export const RETIRED_RECHECK_MS = 3_600_000;

/** A target whose attempt did not finish (a child killed mid-target) is held back this long after the first strike, then 4 times
 * longer for each further strike, up to a cap. Other targets run meanwhile. */
export const ROLLUP_HOLD_BASE_MS = 5 * 60_000;
export const ROLLUP_HOLD_MAX_MS = 6 * 3_600_000;

export function breakdownRollupBudgetMs(): number {
  const raw = Number.parseInt(process.env.AIS_BREAKDOWN_ROLLUP_BUDGET_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 45_000;
}

/** What a SIGTERM must undo, for the child that runs the collector: the attempt mark and the lock of the target in hand. A planned stop
 * (a restart, a deploy) then leaves no strike and no `failedSince`. A SIGKILL cannot run this; that is what the strike is for. */
export function installRollupTermHandler(): void {
  process.once("SIGTERM", () => {
    try { activeAttemptClear?.(); } catch { /* best effort */ }
    try { activeLockRelease?.(); } catch { /* best effort */ }
    process.exit(143);
  });
}

/**
 * Collector entry. It runs in the scan child process (never in the server's event loop), one target at a time, inside a time
 * budget and a memory ceiling. Order: active targets named by source-dirty markers, active targets with no rollup, the other active
 * targets (least recently checked first), then retired targets (no rollup first, then those that are due; a request marker does not
 * move a retired target up). An unfinished target resumes on the next call from its shards. A target whose last attempt did not finish
 * (an attempt mark with no live lock: the child was killed) gets a strike and is held back, so the others still run. The attempt mark
 * is a file per target next to its lock, so a second collector never mistakes a live target for a dead one. Request markers go only
 * when their target finished. Retired targets are not live probes: only their local files are read.
 */
export async function refreshBreakdownRollups(deps: RollupCollectorDeps = {}): Promise<RollupRefreshSummary> {
  const root = deps.rollupRoot ?? breakdownRollupRoot();
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const deadline = started + (deps.budgetMs ?? breakdownRollupBudgetMs());
  removeStaleRollupTemporaries(root);
  const requested = new Set(readBreakdownRollupRequests(root).map((request) => `${request.tool}\u0000${request.identity}`));
  const targets = (await (deps.targets ?? (() => collectTargets({}, undefined, { includePools: true })))())
    .filter((target) => hasRollupReader(target.toolName));
  const progress = readRollupProgress(root);
  const status = structuredClone(readRollupStatus(root).entries) as Record<string, RollupStatusEntry>;
  const now = (): string => new Date(clock()).toISOString();

  const keyOf = (target: RollupCollectorTarget): string => breakdownRollupKey(target.toolName, target.identity.name, target.identity.configDir);
  const attemptOf = (target: RollupCollectorTarget): string => breakdownRollupAttemptPath(root, target.toolName, target.identity.name, target.identity.configDir);
  const lockOf = (target: RollupCollectorTarget): string => breakdownRollupLockPath(root, target.toolName, target.identity.name, target.identity.configDir);

  // An attempt mark with no live lock means the previous child died while it worked on that target.
  for (const target of targets) {
    if (!existsSync(attemptOf(target))) continue;
    const lock = acquireRollupLock(lockOf(target));
    if (!lock) continue; // a live collector holds it: that is its own attempt
    const key = keyOf(target);
    const strikes = (progress.strikes[key] ?? 0) + 1;
    progress.strikes[key] = strikes;
    progress.holdUntil[key] = started + Math.min(ROLLUP_HOLD_MAX_MS, ROLLUP_HOLD_BASE_MS * 4 ** (strikes - 1));
    const entry = status[key] ?? {};
    entry.failedSince ??= now();
    status[key] = entry;
    clearRollupAttempt(attemptOf(target));
    lock.release();
  }

  // Session ids of every target's current files, so a retained entry that another target now holds as a current file is dropped.
  const listings = new Map<string, ReturnType<typeof listSourceFiles>>();
  const idOwners = new Map<string, Set<string>>();
  for (const target of targets) {
    const tool = target.toolName as RollupTool;
    const listed = listSourceFiles(tool, target.identity, new Date(0), deps);
    const key = keyOf(target);
    listings.set(key, listed);
    for (const file of listed.files) {
      const id = basename(file);
      let owners = idOwners.get(id);
      if (!owners) idOwners.set(id, (owners = new Set()));
      owners.add(key);
    }
  }

  const exists = (target: RollupCollectorTarget): boolean => fileRev(breakdownRollupPath(root, target.toolName, target.identity.name, target.identity.configDir)) !== undefined;
  const ranked = targets.flatMap((target) => {
    const key = keyOf(target);
    if ((progress.holdUntil[key] ?? 0) > started) return [];
    const asked = requested.has(`${target.toolName}\u0000${target.identity.name}`);
    const checked = progress.checked[key] ?? 0;
    const has = exists(target);
    if (isRetired(target.identity)) {
      if (has && started - checked < RETIRED_RECHECK_MS) return [];
      return [{ target, key, checked, asked, rank: has ? 4 : 3 }];
    }
    return [{ target, key, checked, asked, rank: asked ? 0 : has ? 2 : 1 }];
  }).sort((a, b) => a.rank - b.rank || a.checked - b.checked);
  const heldBack = targets.filter((target) => (progress.holdUntil[keyOf(target)] ?? 0) > started).length;

  const summary: RollupRefreshSummary = { updated: 0, unchanged: 0, failed: 0, deferred: heldBack };
  const save = (): void => {
    try { writeRollupProgress(root, progress); } catch { /* the next call rebuilds it */ }
  };
  let index = 0;
  try {
    for (; index < ranked.length; index++) {
      const { target, key, asked } = ranked[index]!;
      if (index > 0 && (clock() > deadline || (deps.rss ?? (() => process.memoryUsage.rss()))() > (deps.maxRssBytes ?? breakdownRollupMaxRssBytes()))) break;
      let worked = false;
      let result: RollupRefreshResult;
      try {
        result = await refreshIdentityRollup(target.toolName, target.identity, {
          ...deps,
          rollupRoot: root,
          deadline,
          prelisted: listings.get(key),
          foreignId: (id) => { const owners = idOwners.get(id); return owners !== undefined && [...owners].some((owner) => owner !== key); },
          onWork: () => {
            worked = true;
            writeRollupAttempt(attemptOf(target));
            activeAttemptClear = () => clearRollupAttempt(attemptOf(target));
          },
        });
      } catch {
        result = { outcome: "failed", behind: 0 };
      }
      // Ours only when this run took the lock: a `locked` answer leaves the other collector's mark alone.
      if (worked) { clearRollupAttempt(attemptOf(target)); activeAttemptClear = undefined; }
      if (result.outcome === "partial") {
        // Progress, not a failure: it clears an earlier strike.
        delete progress.strikes[key];
        delete progress.holdUntil[key];
        summary.deferred++; index++; save(); break;
      }
      if (result.outcome === "locked") { summary.deferred++; continue; }
      progress.checked[key] = clock();
      const entry = status[key] ?? {};
      if (result.outcome === "failed") {
        summary.failed++;
        entry.failedSince ??= now();
      } else {
        if (result.outcome === "updated") summary.updated++;
        else summary.unchanged++;
        delete entry.failedSince;
        delete progress.strikes[key];
        delete progress.holdUntil[key];
        if (result.behind > 0) { entry.behind = result.behind; entry.behindSince ??= now(); }
        else { delete entry.behind; delete entry.behindSince; }
        if (asked) clearBreakdownRollupRequest(target.toolName, target.identity.name, root);
      }
      status[key] = entry;
      if (worked) save();
    }
  } finally {
    summary.deferred += Math.max(0, ranked.length - index);
    // A target that left the registry loses its bookkeeping. Its files stay: they are history.
    const live = new Set(targets.map(keyOf));
    for (const map of [progress.checked, progress.strikes, progress.holdUntil, status] as Array<Record<string, unknown>>) {
      for (const key of Object.keys(map)) if (!live.has(key)) delete map[key];
    }
    save();
    try { writeRollupStatus(root, { schemaVersion: 1, entries: status }); } catch { /* readers fall back to rollup presence */ }
  }
  return summary;
}
