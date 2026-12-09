import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isRetired } from "../../identities/retired.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG } from "../../identities/tool-configs.ts";
import { loadAll } from "../identities/resolve-tool.ts";
import { classifyToolCall } from "./breakdown.ts";
import {
  breakdownRollupPath,
  fileRev,
  hasRollupReader,
  PARSED_HEAP_FACTOR,
  readBreakdownRollup,
  RollupCache,
  rollupReadCache,
  readRollupStatus,
  rollupStatusRev,
  type BreakdownRollup,
  type RollupStatus,
  type RollupTargetKind,
  type RollupTool,
} from "./breakdown-rollup-store.ts";
import { breakdownRollupKey, breakdownRollupRoot, requestBreakdownRollup } from "./breakdown-rollup-requests.ts";

/**
 * Reader of the daily breakdown rollups. A request reads rollup files only: it never scans transcripts, never
 * parses one. A missing rollup answers `building` and leaves one coalesced marker for the collector.
 * Every figure is an ESTIMATE (see `breakdown.ts`: per-call attribution is heuristic, priced at chat list rates).
 */

export class BreakdownSeriesError extends Error {
  constructor(readonly status: 400, message: string) {
    super(message);
  }
}

export const BREAKDOWN_SERIES_LABEL =
  "ESTIMATES from local session logs. Per-call attribution is heuristic and cost is priced at chat list rates. Never real billed spend.";
export const BREAKDOWN_SERIES_ATTRIBUTION =
  "Prompt-side tokens (input, cache read, cache write) go to the conversation row. Output tokens split evenly across the tool calls of the same model turn.";

/** ready: a current rollup. stale: a rollup that lags (files changing during a read, unreadable files, or a failed refresh).
 * building: no rollup yet. missing: no rollup and the last build failed. */
export type SeriesState = "ready" | "stale" | "building" | "missing";
export type SeriesDimension = "identity" | "name" | "model";
const DIMENSIONS: readonly SeriesDimension[] = ["identity", "name", "model"];

export interface BreakdownSeriesQuery {
  /** `<tool-or-provider>.<name>` or a bare name. Repeated or comma separated at the route. */
  identity: string[];
  /** `<tool-or-provider>.<name>` or a bare name of a swap pool. A pool selects all its members. */
  pool: string[];
  tool?: string;
  /** Inclusive `YYYY-MM-DD`. Absent means no bound. */
  from?: string;
  to?: string;
  /** Show MCP tool rows instead of one row per MCP server. */
  detail?: boolean;
  /** Dimensions to keep besides day and kind. Default: all three. */
  group?: SeriesDimension[];
}

export interface BreakdownSeriesIdentity {
  /** `<tool>.<name>` */
  id: string;
  tool: string;
  identity: string;
  /** A pool folder holds the sessions of pooled launches. They are counted on the pool, never split per member. */
  kind: RollupTargetKind;
  /** Pool only: the member identities. Rows of the members' own folders are separate targets. */
  members?: string[];
  state: SeriesState;
  generatedAt?: string;
  filesRead?: number;
  /** Source files that no longer exist but still count: their cells are retained, never re-read. */
  filesRetained?: number;
  retired?: true;
  /** stale: since when the rollup lags, and how many source files may be newer than it. */
  staleSince?: string;
  filesBehind?: number;
  /** missing: since when builds fail. */
  failedSince?: string;
  /** Models with tokens and no list price; their tokens are excluded from the cost. */
  unpricedModels?: string[];
}

export interface BreakdownSeriesTotals {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** ESTIMATED USD at chat list rates. */
  costUsd: number;
}

export interface BreakdownSeriesColumns {
  /** Index into `days`; -1 is an undated event (all-time answers only). */
  day: number[];
  kind: number[];
  /** Present when `group` keeps `identity`: index into `identities`. */
  identity?: number[];
  /** Present when `group` keeps `name`: index into `names`. */
  name?: number[];
  /** Present when `group` keeps `model`: index into `models`. */
  model?: number[];
  calls: number[];
  input: number[];
  output: number[];
  cacheRead: number[];
  cacheWrite: number[];
  costUsd: number[];
}

export interface BreakdownSeriesResponse {
  /** Always true: every figure is an estimate. */
  estimate: true;
  /** Where the rows come from: `gateway-ledger` (the gateway's daily tool rollup, built in the pod) or `transcripts` (the host collector's files). */
  source: "gateway-ledger" | "transcripts";
  /** Ledger source only: the first day with tool data (migration 0023 and later). Earlier days count under kind `conversation` only. Null when the ledger holds none. */
  toolDataFrom?: string | null;
  label: string;
  attribution: string;
  generatedAt?: string;
  /** The IANA zone the day keys were cut in. */
  zone?: string;
  range: { from: string | null; to: string | null };
  identities: BreakdownSeriesIdentity[];
  days: string[];
  kinds: string[];
  names: string[];
  models: string[];
  columns: BreakdownSeriesColumns;
  rows: number;
  /** Totals of everything in range, also when `truncated` dropped rows. */
  totals: BreakdownSeriesTotals;
  /** The time grain of `days`: a coarser grain (the first day of the week or month) is used when day rows pass the row cap. */
  grain: SeriesGrain;
  /** True when even the coarsest grain passed the cap: only the most expensive rows are listed. */
  truncated: boolean;
  /** True when every listed identity is `ready`. */
  complete: boolean;
  notes: string[];
}

export type SeriesGrain = "day" | "week" | "month";
export const GRAINS: readonly SeriesGrain[] = ["day", "week", "month"];

/** Rows of one answer. Past this the grain coarsens, then rows are dropped (flagged `truncated`). */
export const MAX_SERIES_ROWS = 100_000;

export const POOLED_NOTE = "Pooled sessions are written to the pool folder and counted on the pool. They are not split per member.";

export interface BreakdownSeriesDeps {
  /** Rollup directory; defaults to `~/.ais/cache/usage/breakdown-daily`. */
  root?: string;
  /** Row cap override. */
  maxRows?: number;
  /** Parsed-rollup cache override. */
  cache?: RollupCache;
  /** Test seam: the registries of the tools that have a reader. */
  registries?: () => Promise<Array<{ tool: ToolConfig["toolName"]; identities: Identity[] }>>;
  /** Called once per identity whose rollup is missing. Defaults to writing the collector marker. */
  requestBuild?: (tool: string, identity: string) => void;
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/u;
const TOOL_BY_PROVIDER: Record<string, RollupTool> = { anthropic: "claude", openai: "codex" };

function toolOf(prefix: string): RollupTool | undefined {
  const lower = prefix.toLowerCase();
  if (hasRollupReader(lower)) return lower;
  return TOOL_BY_PROVIDER[lower];
}

/** `claude.alice` -> {tool, name}; a bare `alice` -> {name}. A dotted bare name still works when its prefix names no tool. */
function parseToken(token: string, field: string): { tool?: RollupTool; name: string } {
  const value = token.normalize("NFC").trim();
  if (!value || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) throw new BreakdownSeriesError(400, `invalid ${field}`);
  const dot = value.indexOf(".");
  if (dot > 0) {
    const tool = toolOf(value.slice(0, dot));
    if (tool) {
      const name = value.slice(dot + 1);
      if (!name) throw new BreakdownSeriesError(400, `invalid ${field}`);
      return { tool, name };
    }
  }
  return { name: value };
}

/** Validates and normalises the query. Throws a 400 error for a malformed field. */
export function normalizeBreakdownSeriesQuery(
  input: Partial<BreakdownSeriesQuery>,
  options: { allowAnyTool?: boolean } = {},
): BreakdownSeriesQuery {
  const tool = input.tool?.normalize("NFC").trim().toLowerCase();
  if (tool !== undefined && tool !== "") {
    const valid = options.allowAnyTool ? /^[a-z0-9-]{1,32}$/u.test(tool) : hasRollupReader(tool);
    if (!valid) throw new BreakdownSeriesError(400, `invalid tool: ${tool}`);
  }
  const { from, to } = input;
  for (const [field, value] of [["from", from], ["to", to]] as const) {
    if (value !== undefined && (!DAY_KEY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)))) {
      throw new BreakdownSeriesError(400, `${field} must be YYYY-MM-DD`);
    }
  }
  if (from && to && from > to) throw new BreakdownSeriesError(400, "from is after to");
  const group = input.group ?? [...DIMENSIONS];
  if (!group.every((dimension) => DIMENSIONS.includes(dimension))) throw new BreakdownSeriesError(400, "invalid group");
  return {
    identity: [...new Set((input.identity ?? []).map((value) => value.trim()).filter(Boolean))].sort(),
    pool: [...new Set((input.pool ?? []).map((value) => value.trim()).filter(Boolean))].sort(),
    ...(tool ? { tool } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(input.detail ? { detail: true } : {}),
    group: DIMENSIONS.filter((dimension) => group.includes(dimension)),
  };
}

/* ------------------------------ selection -------------------------------- */

interface Selected {
  tool: RollupTool;
  identity: Identity;
  kind: RollupTargetKind;
}

async function defaultRegistries(): Promise<Array<{ tool: ToolConfig["toolName"]; identities: Identity[] }>> {
  const loaded = await loadAll([CLAUDE_CONFIG, CODEX_CONFIG]);
  return loaded.map(({ cfg, file }) => ({ tool: cfg.toolName, identities: file.identities }));
}

const matches = (identity: Identity, name: string): boolean => identity.name === name || (identity.aliases ?? []).includes(name);

/** No selection: every account and every pool folder, retired ones too (their local history stays). A named `identity`
 * selects accounts. A named `pool` selects the pool folder and the members' own folders. */
async function select(query: BreakdownSeriesQuery, deps: BreakdownSeriesDeps): Promise<Selected[]> {
  const registries = (await (deps.registries ?? defaultRegistries)())
    .filter((registry): registry is { tool: RollupTool; identities: Identity[] } => hasRollupReader(registry.tool))
    .filter((registry) => !query.tool || registry.tool === query.tool);
  const accounts = (registry: { identities: Identity[] }) => registry.identities.filter((identity) => !identity.swapPool);
  const chosen = new Map<string, Selected>();
  const add = (tool: RollupTool, identity: Identity) => {
    chosen.set(`${tool}\u0000${identity.name}`, { tool, identity, kind: identity.swapPool ? "pool" : "identity" });
  };

  if (query.identity.length === 0 && query.pool.length === 0) {
    for (const registry of registries) for (const identity of registry.identities) add(registry.tool, identity);
  }
  for (const token of query.identity) {
    const parsed = parseToken(token, "identity");
    const found = registries.filter((registry) => !parsed.tool || registry.tool === parsed.tool)
      .flatMap((registry) => accounts(registry).filter((identity) => matches(identity, parsed.name)).map((identity) => ({ tool: registry.tool, identity })));
    if (found.length === 0) throw new BreakdownSeriesError(400, `unknown identity: ${token}`);
    for (const item of found) add(item.tool, item.identity);
  }
  for (const token of query.pool) {
    const parsed = parseToken(token, "pool");
    const pools = registries.filter((registry) => !parsed.tool || registry.tool === parsed.tool)
      .flatMap((registry) => registry.identities.filter((identity) => identity.swapPool && matches(identity, parsed.name)).map((pool) => ({ registry, pool })));
    if (pools.length === 0) throw new BreakdownSeriesError(400, `unknown pool: ${token}`);
    for (const { registry, pool } of pools) {
      add(registry.tool, pool);
      for (const member of pool.swapPool!.accounts) {
        const identity = accounts(registry).find((candidate) => candidate.name === member);
        if (identity) add(registry.tool, identity);
      }
    }
  }
  return [...chosen.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.identity.name.localeCompare(b.identity.name));
}

/* ------------------------------- the read -------------------------------- */

interface Resolved {
  selected: Selected;
  id: string;
  key: string;
  path: string;
  rev: string | undefined;
}

function resolve(selected: Selected, root: string): Resolved {
  const path = breakdownRollupPath(root, selected.tool, selected.identity.name, selected.identity.configDir);
  return {
    selected,
    id: `${selected.tool}.${selected.identity.name}`,
    key: breakdownRollupKey(selected.tool, selected.identity.name, selected.identity.configDir),
    path,
    rev: fileRev(path),
  };
}

function etagOf(root: string, maxRows: number, query: BreakdownSeriesQuery, resolved: Resolved[]): string {
  const hash = createHash("sha256").update(JSON.stringify([root, maxRows, query, rollupStatusRev(root)]));
  for (const item of resolved) hash.update(`\0${item.id}\0${item.selected.kind}\0${item.rev ?? "none"}\0${isRetired(item.selected.identity) ? "r" : "a"}`);
  return `"${hash.digest("hex").slice(0, 32)}"`;
}

export interface BreakdownSeriesRead {
  etag: string;
  /** Undefined when `ifNoneMatch` equals `etag`: the caller answers 304. */
  body?: BreakdownSeriesResponse;
}

/** Rough heap size of a built answer: its columns (8 bytes a value, 10 columns) and its dictionaries. Counted in the cache bound. */
export function estimateBodyBytes(body: BreakdownSeriesResponse): number {
  const text = (list: string[]): number => list.reduce((sum, value) => sum + value.length * 2 + 16, 0);
  return body.rows * 80 + text(body.days) + text(body.names) + text(body.models) + text(body.kinds) + body.identities.length * 400 + 2_000;
}

/** Reads the rollups of the selected identities. `ifNoneMatch` skips the build when nothing changed. */
export async function readBreakdownSeries(
  input: Partial<BreakdownSeriesQuery>,
  deps: BreakdownSeriesDeps = {},
  ifNoneMatch?: string,
): Promise<BreakdownSeriesRead> {
  const query = normalizeBreakdownSeriesQuery(input);
  const root = deps.root ?? breakdownRollupRoot();
  const maxRows = deps.maxRows ?? MAX_SERIES_ROWS;
  const selected = await select(query, deps);
  const resolved = selected.map((item) => resolve(item, root));
  const etag = etagOf(root, maxRows, query, resolved);
  if (ifNoneMatch !== undefined && ifNoneMatch.split(",").some((candidate) => candidate.trim().replace(/^W\//u, "") === etag)) return { etag };
  const cache = deps.cache ?? rollupReadCache;
  const kept = cache.getBody<BreakdownSeriesResponse>(etag);
  if (kept) return { etag, body: kept };
  // One pass that needs more parsed rollups than the cache holds would only evict what it just stored: read them without caching.
  const needed = resolved.reduce((sum, item) => sum + Number((item.rev ?? "").split(":")[1] ?? 0) * PARSED_HEAP_FACTOR, 0);
  const reader = needed > cache.maxBytes ? new RollupCache(0) : cache;
  const body = build(query, resolved, { ...deps, cache: reader }, maxRows, readRollupStatus(root));
  // An answer that does not fit the bound is not kept.
  cache.setBody(etag, estimateBodyBytes(body), body);
  return { etag, body };
}

/** For tests. */
export function clearBreakdownSeriesCache(): void {
  rollupReadCache.clear();
}

function weekStart(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

export function bucketOf(day: string, grain: SeriesGrain): string {
  return grain === "day" ? day : grain === "week" ? weekStart(day) : `${day.slice(0, 7)}-01`;
}

function build(query: BreakdownSeriesQuery, resolved: Resolved[], deps: BreakdownSeriesDeps, maxRows: number, status: RollupStatus): BreakdownSeriesResponse {
  const requestBuild = deps.requestBuild ?? ((tool: string, identity: string) => { try { requestBreakdownRollup(tool, identity, deps.root); } catch { /* the collector refreshes every identity on its tick anyway */ } });
  const identities: BreakdownSeriesIdentity[] = [];
  const loaded: Array<{ index: number; rollup: BreakdownRollup }> = [];
  for (const item of resolved) {
    const { selected } = item;
    const retired = isRetired(selected.identity);
    const base = {
      id: item.id, tool: selected.tool, identity: selected.identity.name, kind: selected.kind,
      ...(selected.kind === "pool" ? { members: [...(selected.identity.swapPool?.accounts ?? [])] } : {}),
    };
    const entry = status.entries[item.key];
    const read = item.rev === undefined ? undefined : readBreakdownRollup(item.path, deps.cache);
    if (!read) {
      // The collector builds it: active targets first, retired ones at the lowest priority.
      requestBuild(selected.tool, selected.identity.name);
      identities.push({
        ...base,
        state: entry?.failedSince ? "missing" : "building",
        ...(entry?.failedSince ? { failedSince: entry.failedSince } : {}),
        ...(retired ? { retired: true as const } : {}),
      });
      continue;
    }
    const { rollup } = read;
    const lagging = (entry?.behind ?? 0) > 0 || !!entry?.failedSince;
    identities.push({
      ...base,
      state: lagging ? "stale" : "ready",
      generatedAt: rollup.generatedAt,
      filesRead: rollup.filesRead,
      ...(rollup.filesRetained ? { filesRetained: rollup.filesRetained } : {}),
      ...(lagging ? { staleSince: entry?.behindSince ?? entry?.failedSince, filesBehind: entry?.behind ?? 0 } : {}),
      ...(retired ? { retired: true as const } : {}),
      ...(rollup.unpricedModels.length > 0 ? { unpricedModels: rollup.unpricedModels } : {}),
    });
    loaded.push({ index: identities.length - 1, rollup });
  }

  const group = new Set(query.group ?? DIMENSIONS);
  const { from, to } = query;
  const bounded = from !== undefined || to !== undefined;
  const inRange = (day: string): boolean => (from === undefined || day >= from) && (to === undefined || day <= to);
  const foldName = (kind: string, name: string): string => (kind === "mcp" && !query.detail ? classifyToolCall(name).name : name);

  const kindList = new Set<string>();
  const modelList = new Set<string>();
  for (const { rollup } of loaded) {
    rollup.dict.kinds.forEach((kind) => kindList.add(kind));
    rollup.dict.models.forEach((model) => modelList.add(model));
  }
  const kinds = [...kindList].sort();
  const models = [...modelList].sort();
  const kindAt = new Map(kinds.map((kind, i) => [kind, i]));
  const modelAt = new Map(models.map((model, i) => [model, i]));

  const assemble = (grain: SeriesGrain) => {
    const dayList = new Set<string>();
    for (const { rollup } of loaded) for (const day of rollup.dict.days) if (inRange(day)) dayList.add(bucketOf(day, grain));
    const days = [...dayList].sort();
    const dayAt = new Map(days.map((day, i) => [day, i]));
    const names: string[] = [];
    const nameAt = new Map<string, number>();
    const nameIndex = (name: string): number => {
      let at = nameAt.get(name);
      if (at === undefined) { at = names.length; names.push(name); nameAt.set(name, at); }
      return at;
    };
    const rowAt = new Map<string, number>();
    const col: Required<BreakdownSeriesColumns> = {
      day: [], kind: [], identity: [], name: [], model: [], calls: [], input: [], output: [], cacheRead: [], cacheWrite: [], costUsd: [],
    };
    const totals: BreakdownSeriesTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    for (const { index, rollup } of loaded) {
      const dayMap = rollup.dict.days.map((day) => (inRange(day) ? dayAt.get(bucketOf(day, grain))! : -2));
      const kindMap = rollup.dict.kinds.map((kind) => kindAt.get(kind)!);
      const modelMap = rollup.dict.models.map((model) => modelAt.get(model)!);
      const c = rollup.cols;
      for (let i = 0; i < c.day.length; i++) {
        const sourceDay = c.day[i]!;
        if (sourceDay === -1 ? bounded : dayMap[sourceDay] === -2) continue;
        const day = sourceDay === -1 ? -1 : dayMap[sourceDay]!;
        const kind = kindMap[c.kind[i]!]!;
        let name = 0;
        if (group.has("name")) {
          const sourceName = c.name[i]!;
          name = nameIndex(foldName(rollup.dict.kinds[c.kind[i]!]!, rollup.dict.names[sourceName]!));
        }
        const model = group.has("model") ? modelMap[c.model[i]!]! : 0;
        const identity = group.has("identity") ? index : 0;
        const key = `${day},${identity},${kind},${name},${model}`;
        const calls = c.calls[i]!, input = c.input[i]!, output = c.output[i]!, cacheRead = c.cacheRead[i]!, cacheWrite = c.cacheWrite[i]!, cost = c.cost[i]!;
        totals.calls += calls; totals.input += input; totals.output += output;
        totals.cacheRead += cacheRead; totals.cacheWrite += cacheWrite; totals.costUsd += cost;
        const at = rowAt.get(key);
        if (at === undefined) {
          rowAt.set(key, col.day.length);
          col.day.push(day); col.kind.push(kind); col.identity.push(identity); col.name.push(name); col.model.push(model);
          col.calls.push(calls); col.input.push(input); col.output.push(output);
          col.cacheRead.push(cacheRead); col.cacheWrite.push(cacheWrite); col.costUsd.push(cost);
        } else {
          col.calls[at]! += calls; col.input[at]! += input; col.output[at]! += output;
          col.cacheRead[at]! += cacheRead; col.cacheWrite[at]! += cacheWrite; col.costUsd[at]! += cost;
        }
      }
    }
    return { days, names, col, totals };
  };

  let grain: SeriesGrain = "day";
  let built = assemble(grain);
  for (const next of GRAINS.slice(1)) {
    if (built.col.day.length <= maxRows) break;
    grain = next;
    built = assemble(grain);
  }
  let truncated = false;
  if (built.col.day.length > maxRows) {
    // Even the coarsest grain is too long: keep the most expensive rows. The totals stay those of everything in range.
    truncated = true;
    const order = built.col.costUsd.map((cost, i) => i)
      .sort((a, b) => built.col.costUsd[b]! - built.col.costUsd[a]! || built.col.calls[b]! - built.col.calls[a]! || a - b)
      .slice(0, maxRows)
      .sort((a, b) => a - b);
    const pick = (column: number[]): number[] => order.map((i) => column[i]!);
    const c = built.col;
    built = {
      ...built,
      col: {
        day: pick(c.day), kind: pick(c.kind), identity: pick(c.identity), name: pick(c.name), model: pick(c.model),
        calls: pick(c.calls), input: pick(c.input), output: pick(c.output), cacheRead: pick(c.cacheRead),
        cacheWrite: pick(c.cacheWrite), costUsd: pick(c.costUsd),
      },
    };
  }
  const { days, names, col, totals } = built;

  const columns: BreakdownSeriesColumns = {
    day: col.day,
    kind: col.kind,
    ...(group.has("identity") ? { identity: col.identity } : {}),
    ...(group.has("name") ? { name: col.name } : {}),
    ...(group.has("model") ? { model: col.model } : {}),
    calls: col.calls, input: col.input, output: col.output, cacheRead: col.cacheRead, cacheWrite: col.cacheWrite, costUsd: col.costUsd,
  };
  const newest = loaded.map(({ rollup }) => rollup.generatedAt).sort().at(-1);
  const zones = [...new Set(loaded.map(({ rollup }) => rollup.zone))];
  return {
    estimate: true,
    source: "transcripts",
    label: BREAKDOWN_SERIES_LABEL,
    attribution: BREAKDOWN_SERIES_ATTRIBUTION,
    ...(newest ? { generatedAt: newest } : {}),
    ...(zones.length === 1 ? { zone: zones[0]! } : {}),
    range: { from: from ?? null, to: to ?? null },
    identities,
    days,
    kinds,
    names: group.has("name") ? names : [],
    models: group.has("model") ? models : [],
    columns,
    rows: col.day.length,
    totals,
    grain,
    truncated,
    complete: identities.every((item) => item.state === "ready"),
    notes: identities.some((item) => item.kind === "pool") ? [POOLED_NOTE] : [],
  };
}

/* ---------------------------- change revision ---------------------------- */

/** A cheap fingerprint of every served rollup file and the status file (names, inodes, sizes, times) for the console event topic. */
export function breakdownSeriesRevision(root: string = breakdownRollupRoot()): { revision: string; files: number } {
  let names: string[] = [];
  try { names = readdirSync(root).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)).sort(); } catch { /* no rollups yet */ }
  const hash = createHash("sha256");
  for (const name of names) hash.update(`${name}\0${fileRev(join(root, name)) ?? "gone"}\n`);
  hash.update(`status\0${rollupStatusRev(root)}`);
  return { revision: hash.digest("hex"), files: names.length };
}
