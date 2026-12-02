import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRetired } from "../../identities/retired.ts";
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
import { collectTargets } from "./run.ts";
import { aisNativeTokscaleConfigDir, readTokscaleBucketTimezone, tokscalePinnedZone } from "./tokscale.ts";

/**
 * Daily rollup of the per-tool-call breakdown.
 *
 * Each source file keeps a daily aggregate next to its projection cache
 * (day, kind, name, model -> calls and tokens). Each identity keeps one rollup
 * file: the sum of its file aggregates plus a manifest of file fingerprints.
 * The collector refreshes the rollups. Readers (`breakdown-series.ts`) read
 * only the rollup files and never scan history.
 *
 * DAY KEYS follow the usage snapshot rule: the day is cut in the zone Tokscale
 * buckets in (`scanner.bucketTimezone` of the isolated native config, when
 * chrono-tz parses it), otherwise in the machine's local zone. A zone change
 * rebuilds every file aggregate from its cached events and every rollup.
 *
 * THE ATTRIBUTION RULE is the one in `breakdown.ts` (the same walk, through
 * `AttributionSink`). Cost is priced when a rollup is assembled, per
 * (day, kind, name, model) cell, so it stays an ESTIMATE at chat list rates.
 */

export const ROLLUP_SCHEMA_VERSION = 1 as const;
const ROLLUP_TOOLS = ["claude", "codex"] as const;
export type RollupTool = (typeof ROLLUP_TOOLS)[number];

export function hasRollupReader(tool: string): tool is RollupTool {
  return (ROLLUP_TOOLS as readonly string[]).includes(tool);
}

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

function validCell(value: unknown): value is DailyCell {
  return Array.isArray(value) && value.length === 9 && (value[0] === null || typeof value[0] === "string") &&
    typeof value[1] === "string" && typeof value[2] === "string" && typeof value[3] === "string" &&
    value.slice(4).every((n) => typeof n === "number" && Number.isFinite(n));
}

/* --------------------------------- rollup --------------------------------- */

/** Columnar, dictionary-encoded rollup of one identity. A day index of -1 is an undated event. */
export interface BreakdownRollup {
  schemaVersion: typeof ROLLUP_SCHEMA_VERSION;
  tool: RollupTool;
  identity: string;
  zone: string;
  generatedAt: string;
  filesRead: number;
  retired?: true;
  /** sha256(source path) -> source fingerprint, for every file in the sum. */
  manifest: Record<string, string>;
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
  /** Changes whenever the file is rewritten: size and modification time. */
  rev: string;
}

export function breakdownRollupPath(root: string, tool: string, identityName: string, configDir: string): string {
  return join(root, `${breakdownRollupKey(tool, identityName, configDir)}.json`);
}

function atomicWrite(path: string, value: unknown): void {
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

function validRollup(value: unknown): value is BreakdownRollup {
  const r = value as Partial<BreakdownRollup> | undefined;
  if (!r || r.schemaVersion !== ROLLUP_SCHEMA_VERSION || typeof r.tool !== "string" || typeof r.identity !== "string" ||
      typeof r.zone !== "string" || typeof r.generatedAt !== "string" || typeof r.filesRead !== "number" ||
      !r.manifest || typeof r.manifest !== "object" || !r.dict || !r.cols || !Array.isArray(r.unpricedModels)) return false;
  const { days, kinds, names, models } = r.dict;
  if (![days, kinds, names, models].every(Array.isArray)) return false;
  const lengths = Object.values(r.cols).map((column) => (Array.isArray(column) ? column.length : -1));
  return lengths.length === 10 && lengths.every((n) => n >= 0 && n === lengths[0]);
}

const parseCache = new Map<string, RollupFile>();

/** For tests: forget parsed rollups. */
export function clearBreakdownRollupCache(): void {
  parseCache.clear();
}

/** The change marker of a rollup file, from its stat alone. Undefined when the file is absent. */
export function breakdownRollupRev(path: string): string | undefined {
  try {
    const info = statSync(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** Reads one rollup. A parsed copy is reused while its size and modification time are unchanged. */
export function readBreakdownRollup(path: string): RollupFile | undefined {
  const rev = breakdownRollupRev(path);
  if (rev === undefined) {
    parseCache.delete(path);
    return undefined;
  }
  const hit = parseCache.get(path);
  if (hit?.rev === rev) return hit;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!validRollup(value)) return undefined;
    const file = { rollup: value, rev };
    parseCache.set(path, file);
    return file;
  } catch {
    return undefined;
  }
}

function buildRollup(
  tool: RollupTool,
  identity: Identity,
  zone: string,
  now: Date,
  manifest: Record<string, string>,
  parts: DailyCell[][],
): BreakdownRollup {
  const sums = new Map<string, DailyCell>();
  for (const part of parts) {
    for (const cell of part) {
      const key = `${cell[0] ?? ""}\u0000${cell[1]}\u0000${cell[2]}\u0000${cell[3]}`;
      const sum = sums.get(key);
      if (!sum) {
        sums.set(key, [...cell] as DailyCell);
        continue;
      }
      for (let i = 4; i < 9; i++) (sum[i] as number) += cell[i] as number;
    }
  }
  const cells = [...sums.values()].sort((a, b) =>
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
    const [day, kind, name, model, calls, input, output, cacheRead, cacheWrite] = cell;
    let cost = 0;
    if (input + output + cacheRead + cacheWrite > 0) {
      const priced = estimateChatModelTokenCost(model, input, output, cacheRead, cacheWrite);
      if (priced === undefined) unpriced.add(model);
      else cost = priced;
    }
    cols.day.push(day === null ? -1 : dayAt.get(day)!);
    cols.kind.push(kindAt.get(kind)!);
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
    zone,
    generatedAt: now.toISOString(),
    filesRead: Object.keys(manifest).length,
    ...(isRetired(identity) ? { retired: true as const } : {}),
    manifest,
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
}

export type RollupRefreshOutcome = "updated" | "unchanged" | "failed" | "unavailable";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * Brings one identity's rollup up to date. Only changed or new source files are parsed: the others come from their
 * cached daily aggregate. The sum is rebuilt from the aggregates, so a deleted source file leaves the rollup.
 * A failed read keeps the last good rollup.
 */
export async function refreshIdentityRollup(
  tool: ToolConfig["toolName"],
  identity: Identity,
  deps: RollupDeps = {},
): Promise<RollupRefreshOutcome> {
  if (!hasRollupReader(tool)) return "unavailable";
  const root = deps.rollupRoot ?? breakdownRollupRoot();
  const zone = deps.zone ?? usageDayZone();
  const path = breakdownRollupPath(root, tool, identity.name, identity.configDir);
  const listed = listSourceFiles(tool, identity, new Date(0), deps);
  if (listed.sourceFailure) return "failed";

  const fingerprint = deps.sourceFingerprint ?? sourceFingerprint;
  const manifest: Record<string, string> = {};
  try {
    for (const file of listed.files) manifest[sha256(file)] = fingerprint(file);
  } catch {
    return "failed";
  }

  const existing = readBreakdownRollup(path)?.rollup;
  if (existing && existing.zone === zone && existing.schemaVersion === ROLLUP_SCHEMA_VERSION && sameManifest(existing.manifest, manifest) &&
      (existing.retired === true) === isRetired(identity)) {
    return "unchanged";
  }

  const parts: DailyCell[][] = [];
  for (const file of listed.files) {
    const projected = await projectSourceFile(tool, identity, file, deps, {
      zone,
      compute: (events) => dailyCellsFromEvents(tool, events, zone),
    });
    if (projected.sourceError || !projected.daily) return "failed";
    parts.push(projected.daily.cells.filter(validCell));
  }
  try {
    atomicWrite(path, buildRollup(tool, identity, zone, deps.now?.() ?? new Date(), manifest, parts));
  } catch {
    return "failed";
  }
  parseCache.delete(path);
  return "updated";
}

function sameManifest(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(b);
  if (Object.keys(a).length !== keys.length) return false;
  return keys.every((key) => a[key] === b[key]);
}

export interface RollupRefreshSummary {
  updated: number;
  unchanged: number;
  failed: number;
}

export interface RollupCollectorDeps extends RollupDeps {
  /** Test seam: the identities to keep current. Defaults to every non-retired identity of a tool with a reader. */
  targets?: () => Promise<Array<{ toolName: ToolConfig["toolName"]; identity: Identity }>>;
}

/**
 * Collector entry: refreshes the rollup of every non-retired claude and codex identity. Identities named by
 * source-dirty markers go first. `run` bounds the concurrency (the scan worker limiter in the daemon).
 */
export async function refreshBreakdownRollups(
  run: <T>(job: () => Promise<T>) => Promise<T>,
  deps: RollupCollectorDeps = {},
): Promise<RollupRefreshSummary> {
  const root = deps.rollupRoot ?? breakdownRollupRoot();
  const requested = takeBreakdownRollupRequests(root);
  const targets = (await (deps.targets ?? (() => collectTargets({})))())
    .filter((target) => hasRollupReader(target.toolName) && !isRetired(target.identity));
  const wanted = new Set(requested.map((request) => `${request.tool}\u0000${request.identity}`));
  const ordered = [
    ...targets.filter((target) => wanted.has(`${target.toolName}\u0000${target.identity.name}`)),
    ...targets.filter((target) => !wanted.has(`${target.toolName}\u0000${target.identity.name}`)),
  ];
  const summary: RollupRefreshSummary = { updated: 0, unchanged: 0, failed: 0 };
  await Promise.all(ordered.map((target) => run(async () => {
    try {
      const outcome = await refreshIdentityRollup(target.toolName, target.identity, { ...deps, rollupRoot: root });
      if (outcome === "updated") summary.updated++;
      else if (outcome === "unchanged") summary.unchanged++;
      else summary.failed++;
    } catch {
      summary.failed++;
    }
  })));
  return summary;
}
