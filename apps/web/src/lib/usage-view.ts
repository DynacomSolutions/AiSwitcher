import { normalizeProjectProvider } from "./usage-projects";
import { expandSelection, type AccountTree } from "./account-tree";
import { isReportableModel } from "./model-id";
import { addDay, periodRange, withinRange, type SinceDays } from "./usage-period";
import type { UsageCounterEvidence } from "../types/api";
import { enumField, sortedListField, numberEnumField, type UrlField } from "./url-state-core";
import {
  bucketStart, filterCube, identityKey, modelOptions, totalsByModel, totalsOf,
  type BucketGranularity, type CubeFilter, type CubeRow, type CubeTotals, type DecodedCube,
} from "./usage-cube";

/**
 * Pure model of the Usage page: the URL schema, the filter built from it, and every figure of the page computed from
 * the day cube. No React, no DOM and no alias imports, so unit tests run in plain bun.
 */

export const GRANULARITIES = ["day", "week", "month"] as const;
export const METRICS = ["tokens", "cost"] as const;
export type UsageMetric = (typeof METRICS)[number];
export type UsagePeriod = SinceDays;
export { periodRange };

/** A day key (`YYYY-MM-DD`) that names a real day. Anything else gives the default. */
export function dayField(): UrlField<string> {
  return {
    default: "",
    parse: (raw) => {
      const time = Date.parse(`${raw}T00:00:00Z`);
      return /^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(time) && new Date(time).toISOString().startsWith(raw) ? raw : undefined;
    },
    format: (value) => value,
  };
}

/**
 * Everything the Usage page keeps in the query string. Filters are lists in one key each. `identity` and `pool` hold
 * the tree tokens. `from` and `to` are the visible bucket range of the chart. The tab is a path segment, not here.
 */
export const USAGE_SCHEMA = {
  provider: sortedListField(),
  identity: sortedListField(),
  pool: sortedListField(),
  model: sortedListField(),
  app: sortedListField(),
  since: numberEnumField([7, 30, 90, 0] as const, 0),
  g: enumField(GRANULARITIES, "month"),
  metric: enumField(METRICS, "cost"),
  from: dayField(),
  to: dayField(),
};

export interface UsageState {
  provider: string[];
  identity: string[];
  pool: string[];
  model: string[];
  app: string[];
  since: UsagePeriod;
  g: BucketGranularity;
  metric: UsageMetric;
  from: string;
  to: string;
}

/** The cube names a provider by its upstream name. The tree names it by the wrapped tool. */
const CUBE_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  gemini: "google",
  grok: "xai",
  opencode: "opencode-go",
};

const NO_MATCH = "\u0000no-match";

/** The cube form of a tree token (`tool.name`): the provider part changes, the name stays. */
export function cubeToken(token: string): string {
  const dot = token.indexOf(".");
  if (dot <= 0) return token;
  const tool = token.slice(0, dot);
  return identityKey(CUBE_PROVIDER[tool] ?? tool, token.slice(dot + 1));
}

/** Today as a day key in an IANA zone. A bad zone falls back to UTC. */
export function dayInZone(nowMs: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(nowMs);
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

const bedrockProviders = ["bedrock", "aws-bedrock", "aws_bedrock"];

function providerSelection(providers: readonly string[]): Set<string> {
  return new Set(providers.flatMap(provider => bedrockProviders.includes(provider) ? bedrockProviders : [provider]));
}

export function filterCounterEvidence(
  evidence: readonly UsageCounterEvidence[] | undefined, state: UsageState, nowMs: number,
): UsageCounterEvidence[] {
  if (!evidence || state.identity.length + state.pool.length + state.model.length + state.app.length > 0) return [];
  const providers = providerSelection(state.provider);
  return evidence.filter((record) =>
    (providers.size === 0 || providers.has(record.provider)) &&
    withinRange(record.day, periodRange(state.since, dayInZone(nowMs, record.zone))),
  );
}

/** Build the shared selection filters. A pool token expands to its members through the tree. */
function selectionFilter(state: UsageState, tree: AccountTree): CubeFilter {
  // The gateway uses bedrock. Imported series can retain the AWS spelling.
  const identities = [...expandSelection(tree, { identity: state.identity, pool: state.pool })].flatMap(token => {
    const key = cubeToken(token);
    return key.startsWith("bedrock.") ? bedrockProviders.map(provider => identityKey(provider, key.slice("bedrock.".length))) : [key];
  });
  // A selection that names nothing the tree knows must match nothing, not everything.
  if (identities.length === 0 && state.identity.length + state.pool.length > 0) identities.push(NO_MATCH);
  return {
    providers: providerSelection(state.provider),
    identities: new Set(identities),
    models: new Set(state.model.filter(isReportableModel)),
    apps: new Set(state.app),
  };
}

/** The cube applies the selected period to its daily rows. */
export function cubeFilter(state: UsageState, tree: AccountTree, today: string): CubeFilter {
  return { ...selectionFilter(state, tree), ...periodRange(state.since, today) };
}

export interface UsageOptions {
  providers: string[];
  models: string[];
  apps: string[];
}

/** Filter choices from all rows, so the lists stay the same while a filter is active. Never a junk model id. */
export function usageOptions(rows: readonly CubeRow[]): UsageOptions {
  const sorted = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b));
  return {
    providers: sorted(rows.map((r) => r.provider)),
    models: modelOptions(rows),
    apps: sorted(rows.flatMap((r) => (r.app === null ? [] : [r.app]))),
  };
}

export type TokenSegmentKey = "input" | "cacheWrite" | "output" | "cacheRead";

/** The four parts of the total, in the order of the stacked bar. They add up to `tokens`. */
export function tokenSegments(totals: CubeTotals): Array<{ key: TokenSegmentKey; label: string; value: number }> {
  return [
    { key: "input", label: "Input", value: totals.input },
    { key: "cacheWrite", label: "Cache write", value: totals.cacheWrite },
    { key: "output", label: "Output", value: totals.output },
    { key: "cacheRead", label: "Cache read", value: totals.cacheRead },
  ];
}

/** Tokens of host rows inside an active model filter: their per-day model split is an estimate. Null when no model filter is active or none are in. */
export function hostModelEstimate(rows: readonly CubeRow[], filter: CubeFilter): number | null {
  if (!filter.models || filter.models.size === 0) return null;
  const tokens = totalsOf(filterCube(rows, filter).filter((r) => r.source === "host")).tokens;
  return tokens > 0 ? tokens : null;
}

const hasNoModel = (r: CubeRow): boolean => r.model === null || !isReportableModel(r.model);

/** Tokens that an active model filter leaves out because the row names no real model. Null when no model filter is active. */
export function modelLeftOut(rows: readonly CubeRow[], filter: CubeFilter): number | null {
  if (!filter.models || filter.models.size === 0) return null;
  return totalsOf(filterCube(rows, { ...filter, models: undefined }).filter(hasNoModel)).tokens;
}

/** Tokens that an active app filter leaves out because the row has no app (host usage). Null when no app filter is active. */
export function appLeftOut(rows: readonly CubeRow[], filter: CubeFilter): number | null {
  if (!filter.apps || filter.apps.size === 0) return null;
  return totalsOf(filterCube(rows, { ...filter, apps: undefined }).filter((r) => r.app === null)).tokens;
}

/** Tokens omitted from the time-series chart because the row has no date (legacy host snapshot). Null when none are left out. */
export function undatedLeftOut(rows: readonly CubeRow[], filter: CubeFilter): number | null {
  const tokens = totalsOf(filterCube(rows, { ...filter, from: undefined, to: undefined }).filter((r) => r.day === null)).tokens;
  return tokens > 0 ? tokens : null;
}

/** Gateway admin `/usage?days=` window for the active Usage period (capped at the 90-day admin maximum). */
export function gatewayUsageDays(since: UsagePeriod): number {
  return since > 0 ? Math.min(since, 90) : 90;
}

export interface ChartBucket {
  key: string;
  /** Value per series key. */
  values: Record<string, number>;
  /** True when a week row sits in a day bucket: the bucket is a whole week at once. */
  coarse: boolean;
}

export interface ChartData {
  buckets: ChartBucket[];
  /** Provider ids, biggest first. */
  series: string[];
  /** Active providers with non-zero tokens and $0 estimated cost in cost mode. */
  zeroCostSeries: string[];
}

/** The key of the bucket after `key`. */
export function nextBucketKey(key: string, by: BucketGranularity): string {
  if (by === "day") return addDay(key, 1);
  if (by === "week") return addDay(key, 7);
  const [y, m] = key.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** Most buckets a chart holds. A longer run is cut at the oldest end. */
export const MAX_BUCKETS = 2000;

/**
 * The stacked chart data: one value per provider and bucket. `tokens` is the total of the card (all four token types),
 * `cost` is the estimate only. Real spend never enters. Buckets with no usage between the first and last are zero.
 */
export function buildChartData(rows: readonly CubeRow[], by: BucketGranularity, metric: UsageMetric): ChartData {
  const perBucket = new Map<string, Map<string, number>>();
  const coarse = new Set<string>();
  const totals = new Map<string, number>();
  const tokensByProvider = new Map<string, number>();
  for (const r of rows) {
    if (r.day === null) continue;
    const tokens = r.input + r.output + r.cacheRead + r.cacheWrite;
    const value = metric === "cost" ? (r.costKind === "real" ? 0 : r.cost) : tokens;
    const hasCost = metric === "cost" && Number.isFinite(value) && value > 0;
    const hasTokens = Number.isFinite(tokens) && tokens > 0;
    if (metric === "cost" ? !hasCost && !hasTokens : !hasTokens) continue;
    const key = bucketStart(r.day, by);
    let bucket = perBucket.get(key);
    if (!bucket) perBucket.set(key, (bucket = new Map()));
    const add = Number.isFinite(value) && value > 0 ? value : 0;
    bucket.set(r.provider, (bucket.get(r.provider) ?? 0) + add);
    totals.set(r.provider, (totals.get(r.provider) ?? 0) + add);
    if (hasTokens) tokensByProvider.set(r.provider, (tokensByProvider.get(r.provider) ?? 0) + tokens);
    if (r.grain === "week" && by === "day") coarse.add(key);
  }
  if (perBucket.size === 0) return { buckets: [], series: [], zeroCostSeries: [] };
  const keys = [...perBucket.keys()].sort();
  const first = keys[0]!;
  const last = keys[keys.length - 1]!;
  // Walk back from the newest bucket, so a cut loses the oldest ones.
  const dense: string[] = [];
  for (let key = first; key <= last; key = nextBucketKey(key, by)) dense.push(key);
  const kept = dense.length > MAX_BUCKETS ? dense.slice(dense.length - MAX_BUCKETS) : dense;
  const series = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || (tokensByProvider.get(b[0]) ?? 0) - (tokensByProvider.get(a[0]) ?? 0) || a[0].localeCompare(b[0]))
    .map(([provider]) => provider);
  const zeroCostSeries =
    metric === "cost"
      ? series.filter((provider) => (totals.get(provider) ?? 0) === 0 && (tokensByProvider.get(provider) ?? 0) > 0)
      : [];
  const buckets = kept.map((key) => {
    const values: Record<string, number> = {};
    const bucket = perBucket.get(key);
    for (const provider of series) values[provider] = bucket?.get(provider) ?? 0;
    return { key, values, coarse: coarse.has(key) };
  });
  return { buckets, series, zeroCostSeries };
}

export interface ModelRow {
  model: string | null;
  label: string;
  providers: string[];
  totals: CubeTotals;
}

/** The By model table: totals per model over the filtered rows, with the providers that used it. */
export function modelRows(rows: readonly CubeRow[], noModelLabel: string): ModelRow[] {
  const providers = new Map<string | null, Set<string>>();
  for (const r of rows) {
    const key = hasNoModel(r) ? null : r.model;
    const set = providers.get(key) ?? new Set<string>();
    set.add(r.provider);
    providers.set(key, set);
  }
  return totalsByModel(rows, noModelLabel).map((m) => ({ ...m, providers: [...(providers.get(m.model) ?? [])].sort() }));
}

export interface UsageView {
  rows: CubeRow[];
  totals: CubeTotals;
  chart: ChartData;
  models: ModelRow[];
  modelLeftOut: number | null;
  hostModelEstimate: number | null;
  appLeftOut: number | null;
  undatedLeftOut: number | null;
  noModelLabel: string;
}

/** Every figure of the page for one state. The total card, the chart and the model table all read the same filtered rows. */
export function buildUsageView(cube: DecodedCube, state: UsageState, tree: AccountTree, today: string): UsageView {
  const filter = cubeFilter(state, tree, today);
  const rows = filterCube(cube.rows, filter);
  return {
    rows,
    totals: totalsOf(rows),
    chart: buildChartData(rows, state.g, state.metric),
    models: modelRows(rows, cube.noModelLabel),
    modelLeftOut: modelLeftOut(cube.rows, filter),
    hostModelEstimate: hostModelEstimate(cube.rows, filter),
    appLeftOut: appLeftOut(cube.rows, filter),
    undatedLeftOut: undatedLeftOut(cube.rows, filter),
    noModelLabel: cube.noModelLabel,
  };
}

/** How many filter groups are set. Identity and pool count as one group. The period counts when it is not "All time". */
export function activeFilterCount(state: UsageState): number {
  const groups = [state.provider.length, state.identity.length + state.pool.length, state.model.length, state.app.length];
  return groups.filter((n) => n > 0).length + (state.since === 0 ? 0 : 1);
}

const CHART_PALETTE = ["#8b5cf6", "#22d3ee", "#f59e0b", "#34d399", "#f472b6", "#94a3b8", "#ef4444", "#3b82f6", "#a3e635", "#14b8a6", "#d946ef", "#fb923c"];

/** Colour of the series at `index` (biggest first). The palette comes first; any further series gets a golden-angle hue, so no two share a colour. */
export function chartColour(index: number): string {
  if (index < CHART_PALETTE.length) return CHART_PALETTE[index]!;
  const step = index - CHART_PALETTE.length;
  return `hsl(${Math.round((step * 137.508 + 20) % 360)} ${62 + (step % 3) * 8}% ${48 + (step % 2) * 10}%)`;
}

/** The slice of a usage source row that a source filter reads. */
export interface SourceLike {
  provider: string;
  identity: { name: string };
  report?: { entries: ReadonlyArray<{ model: string }> };
}

/**
 * The sources of `/api/usage` that pass the provider, identity, pool and model filters. The app filter does not apply:
 * a source row has no app. Same rules as the cube, so the sources table and the cards name the same series.
 */
export function filterSources<T extends SourceLike>(results: readonly T[], state: UsageState, tree: AccountTree): T[] {
  const filter = selectionFilter(state, tree);
  return results.filter((r) => {
    if (filter.providers && filter.providers.size > 0 && !filter.providers.has(r.provider)) return false;
    if (filter.identities && filter.identities.size > 0 && !filter.identities.has(identityKey(r.provider, r.identity.name))) return false;
    if (filter.models && filter.models.size > 0 && !r.report?.entries.some((e) => filter.models!.has(e.model))) return false;
    return true;
  });
}

/** The daily ledger is the common reporting grain. A source snapshot can overlap it and must never be added to it. */
export function ledgerUsageView(
  data: import("../types/api").UsageProjectsResponse, state: UsageState, tree: AccountTree, today: string,
) {
  const selection = cubeFilter(state, tree, today);
  const providers = new Set([...selection.providers ?? []].map(normalizeProjectProvider));
  const selected = data.rows.filter((row) => {
    const provider = normalizeProjectProvider(row.provider);
    return (!providers.size || providers.has(provider)) &&
      (!selection.identities?.size || selection.identities.has(cubeToken(provider + "." + row.identity))) &&
      (!selection.apps?.size || (row.app !== undefined && selection.apps.has(row.app))) &&
      (!selection.models?.size || (row.model !== undefined && selection.models.has(row.model))) &&
      withinRange(row.date, selection);
  });
  const rows: CubeRow[] = selected.map((r) => ({
    provider: CUBE_PROVIDER[normalizeProjectProvider(r.provider)] ?? normalizeProjectProvider(r.provider),
    identity: r.identity, day: r.date, grain: "day", app: r.app ?? null, pool: null, consumer: null, model: r.model ?? null,
    source: "gateway", costKind: "estimate", input: r.input, output: r.output, cacheRead: r.cacheRead,
    cacheWrite: r.cacheWrite, reasoning: 0, messages: r.messages, cost: r.cost,
  }));
  const totals = totalsOf(rows);
  const chart = buildChartData(rows, state.g, state.metric);
  const view: UsageView = { rows, totals, chart, models: [], noModelLabel: "", modelLeftOut: null,
    hostModelEstimate: null, appLeftOut: null, undatedLeftOut: null };
  return {
    selected, view,
    unattributed: selected.reduce((sum, r) => sum + (r.project || r.repo ? 0 : r.cost), 0),
    unpriced: selected.reduce((sum, r) => sum + (r.unpriced ?? 0), 0),
  };
}
