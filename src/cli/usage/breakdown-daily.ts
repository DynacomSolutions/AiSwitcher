import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
import { breakdownRollupKey, breakdownRollupRoot, takeBreakdownRollupRequests } from "./breakdown-rollup-requests.ts";
import {
  ROLLUP_SCHEMA_VERSION,
  atomicWriteJson,
  breakdownRollupPartsPath,
  breakdownRollupPath,
  fileRev,
  hasRollupReader,
  readRollupProgress,
  readRollupStatus,
  removeStaleRollupTemporaries,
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
 * Three files per target (see breakdown-rollup-store.ts):
 *   - `<key>.parts.json`: the day cells of EACH source file, with the file's fingerprint. Only the collector reads it.
 *   - `<key>.manifest.json`: the fingerprint of every source file plus the zone and flags. Small. An unchanged tick reads
 *     only this file and stats the sources.
 *   - `<key>.json`: the served rollup, the sum of the parts.
 * A change in one source file re-reads and re-parses that file only (its events come from the projection cache when its
 * fingerprint matches, else from the source). Cells of every other file come from the parts file. A new file is parsed,
 * a removed file leaves the sum. The rollup is written first, then the parts, then the manifest, so a crash between the
 * writes only costs a recompute from the parts.
 *
 * DAY KEYS follow the usage snapshot rule: the day is cut in the zone Tokscale buckets in (`scanner.bucketTimezone` of
 * the isolated native config, when chrono-tz parses it), otherwise in the machine's local zone. A zone change discards the
 * parts and rebuilds them from the projection cache.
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

/* ---------------------------------- parts ---------------------------------- */

const STRIDE = 9;

/** Per-file cells, flat. `c` holds STRIDE numbers per cell: day, kind, name, model as indexes into `strings`
 * (day -1 is an undated event), then calls, input, output, cacheRead, cacheWrite. */
interface PartsFile {
  fp: string;
  c: number[];
  /** The cells may be older than the file: it changed during both reads, or could not be read. */
  m?: 1;
}

interface RollupParts {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  zone: string;
  /** Strings the files used when the table was last compacted. Dead strings are cleared once the table outgrows this. */
  live?: number;
  strings: string[];
  files: Record<string, PartsFile>;
}

interface RollupManifest {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  zone: string;
  kind: RollupTargetKind;
  retired: boolean;
  behind: number;
  files: Record<string, string>;
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
}

function readParts(path: string, zone: string): RollupParts | undefined {
  const value = readJson<Partial<RollupParts>>(path);
  if (!value || value.schemaVersion !== ROLLUP_SCHEMA_VERSION || value.zone !== zone || !Array.isArray(value.strings) ||
      !value.files || typeof value.files !== "object") return undefined;
  for (const file of Object.values(value.files)) {
    if (!file || typeof file.fp !== "string" || !Array.isArray(file.c) || file.c.length % STRIDE !== 0) return undefined;
  }
  return value as RollupParts;
}

function readManifest(path: string): RollupManifest | undefined {
  const value = readJson<Partial<RollupManifest>>(path);
  if (!value || value.schemaVersion !== ROLLUP_SCHEMA_VERSION || typeof value.zone !== "string" || !value.files ||
      typeof value.files !== "object" || typeof value.behind !== "number") return undefined;
  return value as RollupManifest;
}

function encodeCells(cells: DailyCell[], strings: string[], index: Map<string, number>): number[] {
  const at = (value: string): number => {
    let found = index.get(value);
    if (found === undefined) { found = strings.length; strings.push(value); index.set(value, found); }
    return found;
  };
  const out: number[] = [];
  for (const [day, kind, name, model, ...numbers] of cells) {
    out.push(day === null ? -1 : at(day), at(kind), at(name), at(model), ...numbers);
  }
  return out;
}

/** Rebuilds the string table from the strings the files still use, so removed files do not leave strings behind. */
function compactParts(parts: RollupParts): RollupParts {
  const strings: string[] = [];
  const index = new Map<string, number>();
  const remap = (old: number): number => {
    const value = parts.strings[old]!;
    let found = index.get(value);
    if (found === undefined) { found = strings.length; strings.push(value); index.set(value, found); }
    return found;
  };
  const files: Record<string, PartsFile> = {};
  for (const [key, file] of Object.entries(parts.files)) {
    const c = file.c.slice();
    for (let i = 0; i < c.length; i += STRIDE) {
      if (c[i]! >= 0) c[i] = remap(c[i]!);
      c[i + 1] = remap(c[i + 1]!);
      c[i + 2] = remap(c[i + 2]!);
      c[i + 3] = remap(c[i + 3]!);
    }
    files[key] = { fp: file.fp, c, ...(file.m ? { m: 1 as const } : {}) };
  }
  return { schemaVersion: ROLLUP_SCHEMA_VERSION, zone: parts.zone, live: strings.length, strings, files };
}

/** Compacting remaps every cell, so it runs only when the dead strings could matter. */
function compactIfNeeded(parts: RollupParts, filesRemoved: boolean): RollupParts {
  const live = parts.live ?? 0;
  if (parts.live !== undefined && parts.strings.length <= live * 1.5 + 256 && !filesRemoved) return parts;
  return compactParts(parts);
}

/** Sums the cells of every file by (day, kind, name, model). */
function sumParts(parts: RollupParts): DailyCell[] {
  const strings = parts.strings;
  const size = strings.length + 1;
  // Four indexes fit one safe integer while the table has up to about 8000 strings; a bigger table uses text keys.
  const numeric = size <= 8000;
  const sums = new Map<number | string, DailyCell>();
  for (const file of Object.values(parts.files)) {
    const c = file.c;
    for (let i = 0; i < c.length; i += STRIDE) {
      const key = numeric ? (((c[i]! + 1) * size + c[i + 1]!) * size + c[i + 2]!) * size + c[i + 3]! : `${c[i]},${c[i + 1]},${c[i + 2]},${c[i + 3]}`;
      let sum = sums.get(key);
      if (!sum) {
        sum = [c[i]! < 0 ? null : strings[c[i]!]!, strings[c[i + 1]!]!, strings[c[i + 2]!]!, strings[c[i + 3]!]!, 0, 0, 0, 0, 0];
        sums.set(key, sum);
      }
      for (let n = 4; n < STRIDE; n++) (sum[n] as number) += c[i + n]!;
    }
  }
  return [...sums.values()];
}

/* --------------------------------- rollup --------------------------------- */

function buildRollup(
  tool: RollupTool,
  identity: Identity,
  kind: RollupTargetKind,
  zone: string,
  now: Date,
  filesRead: number,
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
}

export type RollupRefreshOutcome = "updated" | "unchanged" | "failed" | "partial" | "unavailable";

export interface RollupRefreshResult {
  outcome: RollupRefreshOutcome;
  /** Source files whose cells may be older than the file (changing during a read, or unreadable). */
  behind: number;
}

const isMissingFile = (error: unknown): boolean => !!error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Brings one target's rollup up to date. Only changed, new and removed files cost work: their cells come from the
 * projection cache or the source, every other file's cells come from the parts file, and an unchanged target reads
 * only its manifest. A failed listing keeps the last good rollup.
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
  const partsPath = breakdownRollupPartsPath(root, tool, identity.name, identity.configDir);
  const manifestPath = join(root, `${breakdownRollupKey(tool, identity.name, identity.configDir)}.manifest.json`);

  const listed = listSourceFiles(tool, identity, new Date(0), deps);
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
  if (manifest && manifest.zone === zone && manifest.kind === kind && manifest.retired === retired && manifest.behind === 0 &&
      unstatable.length === 0 && fileRev(rollupPath) !== undefined && sameFingerprints(manifest.files, current)) {
    return { outcome: "unchanged", behind: 0 };
  }

  const loaded = readParts(partsPath, zone);
  const parts: RollupParts = loaded ?? { schemaVersion: ROLLUP_SCHEMA_VERSION, zone, strings: [], files: {} };
  const index = new Map(parts.strings.map((value, i) => [value, i]));
  const filesBefore = Object.keys(parts.files).length;
  for (const key of Object.keys(parts.files)) {
    if (!current.has(key) && !unstatable.includes(key)) delete parts.files[key];
  }

  const changed = [...current.entries()].filter(([key, now]) => {
    const prev = parts.files[key];
    return !prev || prev.fp !== now.fp || prev.m === 1;
  });
  let processed = 0;
  let partial = false;
  for (const [key, now] of changed) {
    if (processed > 0 && deps.deadline !== undefined && Date.now() > deps.deadline) { partial = true; break; }
    processed++;
    const projected = await projectSourceFile(tool, identity, now.file, deps, true);
    const prev = parts.files[key];
    if (projected.sourceError) {
      // Keep the last cells of a file that cannot be read, and say they are behind.
      if (prev) parts.files[key] = { ...prev, m: 1 };
      else delete parts.files[key];
      continue;
    }
    parts.files[key] = {
      fp: now.fp,
      c: encodeCells(dailyCellsFromEvents(tool, projected.events, zone), parts.strings, index),
      ...(projected.moving ? { m: 1 as const } : {}),
    };
  }
  for (const key of unstatable) if (parts.files[key]) parts.files[key]!.m = 1;

  const removedFiles = Object.keys(parts.files).length < filesBefore;
  const compact = compactIfNeeded(parts, removedFiles);
  try {
    if (partial) {
      // Progress only: the served rollup stays at its last complete state.
      atomicWriteJson(partsPath, compact);
      return { outcome: "partial", behind: 0 };
    }
    const behind = Object.values(compact.files).filter((file) => file.m === 1).length +
      changed.filter(([key]) => !compact.files[key]).length;
    atomicWriteJson(rollupPath, buildRollup(tool, identity, kind, zone, deps.now?.() ?? new Date(), current.size, sumParts(compact)));
    atomicWriteJson(partsPath, compact);
    atomicWriteJson(manifestPath, {
      schemaVersion: ROLLUP_SCHEMA_VERSION,
      zone,
      kind,
      retired,
      behind,
      files: Object.fromEntries([...current.entries()].map(([key, value]) => [key, value.fp])),
    } satisfies RollupManifest);
    return { outcome: "updated", behind };
  } catch {
    return { outcome: "failed", behind: 0 };
  }
}

function sameFingerprints(stored: Record<string, string>, current: Map<string, { fp: string }>): boolean {
  if (Object.keys(stored).length !== current.size) return false;
  for (const [key, value] of current) if (stored[key] !== value.fp) return false;
  return true;
}

/* -------------------------------- collector -------------------------------- */

export interface RollupRefreshSummary {
  updated: number;
  unchanged: number;
  failed: number;
  /** Targets left for the next tick because the time budget ended or a target stopped part way. */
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

export function breakdownRollupBudgetMs(): number {
  const raw = Number.parseInt(process.env.AIS_BREAKDOWN_ROLLUP_BUDGET_MS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 45_000;
}

/**
 * Collector entry. It runs in the scan child process (never in the server's event loop), one target at a time, inside a time
 * budget. Order: targets named by source-dirty markers, active targets with no rollup, the other active targets (least
 * recently checked first), retired targets with no rollup, then retired targets that are due. An unfinished target resumes
 * on the next call from its parts file. Retired targets are not live probes: only their local files are read.
 */
export async function refreshBreakdownRollups(deps: RollupCollectorDeps = {}): Promise<RollupRefreshSummary> {
  const root = deps.rollupRoot ?? breakdownRollupRoot();
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const deadline = started + (deps.budgetMs ?? breakdownRollupBudgetMs());
  removeStaleRollupTemporaries(root);
  const requested = new Set(takeBreakdownRollupRequests(root).map((request) => `${request.tool}\u0000${request.identity}`));
  const targets = (await (deps.targets ?? (() => collectTargets({}, undefined, { includePools: true })))())
    .filter((target) => hasRollupReader(target.toolName));
  const progress = readRollupProgress(root);
  const status = structuredClone(readRollupStatus(root).entries) as Record<string, RollupStatusEntry>;

  const keyOf = (target: RollupCollectorTarget): string => breakdownRollupKey(target.toolName, target.identity.name, target.identity.configDir);
  const exists = (target: RollupCollectorTarget): boolean => fileRev(breakdownRollupPath(root, target.toolName, target.identity.name, target.identity.configDir)) !== undefined;
  const ranked = targets.flatMap((target) => {
    const key = keyOf(target);
    const asked = requested.has(`${target.toolName}\u0000${target.identity.name}`);
    const checked = progress[key] ?? 0;
    const has = exists(target);
    if (isRetired(target.identity)) {
      if (has && !asked && started - checked < RETIRED_RECHECK_MS) return [];
      return [{ target, key, checked, rank: asked ? 0 : has ? 4 : 3 }];
    }
    return [{ target, key, checked, rank: asked ? 0 : has ? 2 : 1 }];
  }).sort((a, b) => a.rank - b.rank || a.checked - b.checked);

  const summary: RollupRefreshSummary = { updated: 0, unchanged: 0, failed: 0, deferred: 0 };
  const now = (): string => new Date(clock()).toISOString();
  let index = 0;
  try {
    for (; index < ranked.length; index++) {
      const { target, key } = ranked[index]!;
      if (index > 0 && clock() > deadline) break;
      let result: RollupRefreshResult;
      try {
        result = await refreshIdentityRollup(target.toolName, target.identity, { ...deps, rollupRoot: root, deadline });
      } catch {
        result = { outcome: "failed", behind: 0 };
      }
      if (result.outcome === "partial") { summary.deferred++; index++; break; }
      progress[key] = clock();
      const entry = status[key] ?? {};
      if (result.outcome === "failed") {
        summary.failed++;
        entry.failedSince ??= now();
      } else {
        if (result.outcome === "updated") summary.updated++;
        else if (result.outcome === "unchanged") summary.unchanged++;
        delete entry.failedSince;
        if (result.behind > 0) { entry.behind = result.behind; entry.behindSince ??= now(); }
        else { delete entry.behind; delete entry.behindSince; }
      }
      status[key] = entry;
    }
  } finally {
    summary.deferred += Math.max(0, ranked.length - index);
    // A target that left the registry loses its bookkeeping. Its files stay: they are history.
    const live = new Set(targets.map(keyOf));
    for (const key of Object.keys(progress)) if (!live.has(key)) delete progress[key];
    for (const key of Object.keys(status)) if (!live.has(key)) delete status[key];
    try { writeRollupProgress(root, progress); } catch { /* the next call rebuilds it */ }
    try { writeRollupStatus(root, { schemaVersion: 1, entries: status }); } catch { /* readers fall back to rollup presence */ }
  }
  return summary;
}
