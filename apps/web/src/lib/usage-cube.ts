import { isReportableModel } from "./model-id";
import type { UsageSeriesResponse } from "../types/api";

/**
 * Pure helpers for the usage day cube (`GET /api/usage/series`): decode the columns, filter exactly, bucket by
 * day, week or month, and total by token type. No React, no DOM and no alias imports, so the root typecheck and the
 * unit tests run without the web dependencies.
 */

export type CubeGrain = "day" | "week";
export type BucketGranularity = "day" | "week" | "month";

/** One decoded cube row. `day`, `pool`, `app`, `consumer` and `model` are null when the source has none. */
export interface CubeRow {
  /** "YYYY-MM-DD", the Monday of the week on a week-grain row, or null for an undated legacy host row. */
  day: string | null;
  grain: CubeGrain;
  provider: string;
  identity: string;
  pool: string | null;
  app: string | null;
  consumer: string | null;
  model: string | null;
  source: "gateway" | "host";
  costKind: "estimate" | "real";
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  messages: number;
  cost: number;
}

export interface DecodedCube {
  rows: CubeRow[];
  noModelLabel: string;
  gatewayAppGrain: boolean;
  zone: string;
  generatedAt: string;
}

/** Totals by token type. Cost is split by kind: an estimate never adds to real spend. */
export interface CubeTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  /** input + output + cacheRead + cacheWrite. Reasoning is a part of output on the sources that report it, so it is not added. */
  tokens: number;
  messages: number;
  costEstimate: number;
  costReal: number;
}

export interface CubeBucket extends CubeTotals {
  /** The bucket start: the day, the Monday of the week or the first of the month. */
  key: string;
  /** True when a week-grain row sits in a day bucket: the row cannot be split by day. */
  coarse: boolean;
}

/** Name filters. A field left out, or an empty set, does not filter. Identity and pool keys are `provider.name` (see below). */
export interface CubeFilter {
  providers?: ReadonlySet<string>;
  /** Keys from {@link identityKey}. */
  identities?: ReadonlySet<string>;
  /** Keys from {@link identityKey} with the pool name. Rows of a pool member outside a pool have no pool. */
  pools?: ReadonlySet<string>;
  /** Exact model ids. A row with a null model never matches an active model filter. */
  models?: ReadonlySet<string>;
  /** Gateway keys. A row with a null app never matches an active app filter. */
  apps?: ReadonlySet<string>;
  consumers?: ReadonlySet<string>;
  /** Inclusive day range. */
  from?: string;
  to?: string;
}

/** The `provider.name` key of an identity (or of a pool, with the pool name), the same form the URL state uses. */
export function identityKey(provider: string, name: string): string {
  return `${provider}.${name}`;
}

const at = (list: readonly string[], i: number | undefined): string | null => (i === undefined || i < 0 ? null : list[i] ?? null);

/** Decodes the columnar answer into rows. A malformed column (shorter than `rows`) gives zeros, never a throw. */
export function decodeUsageSeries(res: UsageSeriesResponse): DecodedCube {
  const { dict, columns, segments } = res;
  const n = res.rows;
  const grainOf = (day: string): CubeGrain => (segments.some((s) => s.grain === "week" && day >= s.from && day <= s["to"]) ? "week" : "day");
  const rows: CubeRow[] = [];
  for (let i = 0; i < n; i++) {
    const dayIdx = columns.day[i];
    if (dayIdx === undefined || dayIdx >= dict.day.length) continue;
    const day = dayIdx < 0 ? null : dict.day[dayIdx]!;
    const provider = at(dict.provider, columns.provider[i]);
    const identity = at(dict.identity, columns.identity[i]);
    if (provider === null || identity === null) continue;
    rows.push({
      day,
      grain: day === null ? "day" : grainOf(day),
      provider,
      identity,
      pool: at(dict.pool, columns.pool[i]),
      app: at(dict.app, columns.app[i]),
      consumer: at(dict.consumer, columns.consumer[i]),
      model: at(dict.model, columns.model[i]),
      source: (dict.source[columns.source[i] ?? -1] ?? "host"),
      costKind: (dict.costKind[columns.costKind[i] ?? -1] ?? "estimate"),
      input: columns.input[i] ?? 0,
      output: columns.output[i] ?? 0,
      cacheRead: columns.cacheRead[i] ?? 0,
      cacheWrite: columns.cacheWrite[i] ?? 0,
      reasoning: columns.reasoning[i] ?? 0,
      messages: columns.messages[i] ?? 0,
      cost: columns.cost[i] ?? 0,
    });
  }
  return { rows, noModelLabel: res.noModelLabel, gatewayAppGrain: res.gatewayAppGrain, zone: res.zone, generatedAt: res.generatedAt };
}

const active = <T>(set: ReadonlySet<T> | undefined): set is ReadonlySet<T> => set !== undefined && set.size > 0;

/** The rows that pass every active filter. Filters combine with AND. A week-grain row counts for a range when its week overlaps it. */
export function filterCube(rows: readonly CubeRow[], filter: CubeFilter): CubeRow[] {
  const { from, to } = filter;
  return rows.filter((r) => {
    if (active(filter.providers) && !filter.providers.has(r.provider)) return false;
    if (active(filter.identities) && !filter.identities.has(identityKey(r.provider, r.identity))) return false;
    if (active(filter.pools) && (r.pool === null || !filter.pools.has(identityKey(r.provider, r.pool)))) return false;
    if (active(filter.models) && (r.model === null || !filter.models.has(r.model))) return false;
    if (active(filter.apps) && (r.app === null || !filter.apps.has(r.app))) return false;
    if (active(filter.consumers) && (r.consumer === null || !filter.consumers.has(r.consumer))) return false;
    if (from !== undefined || to !== undefined) {
      if (r.day === null) return false;
      const end = r.grain === "week" ? addDays(r.day, 6) : r.day;
      if (from !== undefined && end < from) return false;
      if (to !== undefined && r.day > to) return false;
    }
    return true;
  });
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The bucket start of a day: the day, the Monday of its week, or the first of its month. Pure string and UTC maths, so no zone shifts it. */
export function bucketStart(day: string, by: BucketGranularity): string {
  if (by === "day") return day;
  if (by === "month") return `${day.slice(0, 7)}-01`;
  const back = (new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay() + 6) % 7;
  return addDays(day, -back);
}

export function emptyTotals(): CubeTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, tokens: 0, messages: 0, costEstimate: 0, costReal: 0 };
}

function add(into: CubeTotals, r: CubeRow): void {
  into.input += r.input;
  into.output += r.output;
  into.cacheRead += r.cacheRead;
  into.cacheWrite += r.cacheWrite;
  into.reasoning += r.reasoning;
  into.tokens += r.input + r.output + r.cacheRead + r.cacheWrite;
  into.messages += r.messages;
  if (r.costKind === "real") into.costReal += r.cost;
  else into.costEstimate += r.cost;
}

/** Totals by token type over the rows. */
export function totalsOf(rows: readonly CubeRow[]): CubeTotals {
  const t = emptyTotals();
  for (const r of rows) add(t, r);
  return t;
}

/** Buckets the rows by day, week (Monday start) or month, oldest first. Only buckets that hold rows appear. */
export function bucketCube(rows: readonly CubeRow[], by: BucketGranularity): CubeBucket[] {
  const buckets = new Map<string, CubeBucket>();
  for (const r of rows) {
    if (r.day === null) continue;
    const key = bucketStart(r.day, by);
    let b = buckets.get(key);
    if (!b) {
      b = { ...emptyTotals(), key, coarse: false };
      buckets.set(key, b);
    }
    add(b, r);
    // A week row has no days inside it, so a day bucket made from it is a whole week at once.
    if (r.grain === "week" && by === "day") b.coarse = true;
  }
  return [...buckets.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The models a filter may offer: reportable ids only, never the no-model label, sorted. */
export function modelOptions(rows: readonly CubeRow[]): string[] {
  return [...new Set(rows.flatMap((r) => (r.model !== null && isReportableModel(r.model) ? [r.model] : [])))].sort((a, b) => a.localeCompare(b));
}

/** Totals per model over the rows, biggest first. The null and no-model rows come last under their own label. */
export function totalsByModel(rows: readonly CubeRow[], noModelLabel: string): Array<{ model: string | null; label: string; totals: CubeTotals }> {
  const by = new Map<string | null, CubeTotals>();
  for (const r of rows) {
    const key = r.model === null || !isReportableModel(r.model) ? null : r.model;
    const t = by.get(key) ?? emptyTotals();
    add(t, r);
    by.set(key, t);
  }
  return [...by.entries()]
    .map(([model, totals]) => ({ model, label: model ?? noModelLabel, totals }))
    .sort((a, b) => (a.model === null ? 1 : 0) - (b.model === null ? 1 : 0) || b.totals.tokens - a.totals.tokens || a.label.localeCompare(b.label));
}
