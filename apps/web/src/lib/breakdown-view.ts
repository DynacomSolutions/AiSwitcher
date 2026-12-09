import { identityToken, splitToken, type AccountTree } from "./account-tree";
import { dayField, GRANULARITIES, MAX_BUCKETS, nextBucketKey, periodRange, type UsagePeriod } from "./usage-view";
import { bucketStart, type BucketGranularity } from "./usage-cube";
import { enumField, sortedListField, numberEnumField, type UrlField } from "./url-state-core";
import type { BreakdownSeriesIdentity, BreakdownSeriesResponse } from "../types/api";

/**
 * Pure model of the Breakdown page: the URL schema, the one server query, the decoded rows, and every figure of the
 * page. No React, no DOM and no alias imports, so unit tests run in plain bun. Every figure is an ESTIMATE.
 */

/** Full provider catalog for the Breakdown tool filter; dynamic providers from the series also merge in. */
export const BREAKDOWN_TOOLS = [
  "claude",
  "codex",
  "gemini",
  "grok",
  "kimi",
  "opencode",
  "zai",
  "subq",
  "localllm",
  "basalt",
  "bedrock",
] as const;
export const BREAKDOWN_METRICS = ["cost", "tokens", "calls"] as const;
export type BreakdownMetric = (typeof BREAKDOWN_METRICS)[number];

/** Build Tool filter options from the full provider catalog plus any providers present in the breakdown series. */
export function breakdownToolOptions(identities: readonly BreakdownSeriesIdentity[] | undefined): Array<{ value: string; label: string }> {
  const seen = new Set<string>(BREAKDOWN_TOOLS);
  for (const item of identities ?? []) {
    const tool = item.tool?.trim() || splitToken(item.id)?.provider || "";
    if (tool) seen.add(tool);
  }
  return [...seen].map((t) => ({ value: t, label: t }));
}

/** Kinds in stack order, bottom first. A kind the server adds later is appended in sorted order. */
export const KIND_ORDER = ["conversation", "mcp", "edit", "web", "tool", "other"] as const;
export const KIND_LABELS: Record<string, string> = { conversation: "chat", mcp: "mcp", edit: "edit", web: "web", tool: "tool", other: "other" };
export const kindLabel = (kind: string): string => KIND_LABELS[kind] ?? kind;

const PROVIDER_SLUG = /^[a-z0-9-]{1,32}$/;

function toolListField(): UrlField<string[]> {
  const sorted = (items: readonly string[]) => [...new Set(items)].sort();
  return {
    default: [],
    parse: (raw) => sorted(raw.split(",").map((s) => s.trim()).filter((s) => PROVIDER_SLUG.test(s))),
    format: (value) => sorted(value.filter((s) => PROVIDER_SLUG.test(s))).join(","),
  };
}

export const BREAKDOWN_SCHEMA = {
  tool: toolListField(),
  kind: sortedListField(),
  identity: sortedListField(),
  pool: sortedListField(),
  since: numberEnumField([7, 30, 90, 0] as const, 0),
  g: enumField(GRANULARITIES, "day"),
  metric: enumField(BREAKDOWN_METRICS, "cost"),
  from: dayField(),
  to: dayField(),
};

export interface BreakdownState {
  tool: string[];
  kind: string[];
  identity: string[];
  pool: string[];
  since: UsagePeriod;
  g: BucketGranularity;
  metric: BreakdownMetric;
  from: string;
  to: string;
}

/** The tree with only the providers that have a breakdown source. */
export function breakdownTree(tree: AccountTree): AccountTree {
  return { providers: tree.providers.filter((p) => (BREAKDOWN_TOOLS as readonly string[]).includes(p.provider)) };
}

const PERIODS: readonly number[] = [7, 30, 90];

/**
 * Old links. The first page kept its state in memory, but a hand-made link used `?identity=<name>` or
 * `?identity=<tool>:<name>` and `?days=N`. Returns the new query, or null when the link needs no change.
 * A bare name needs the tree, so it is only rewritten when the tree is known. An unknown name is dropped.
 */
export function mapLegacyBreakdownParams(params: URLSearchParams, tree: AccountTree | undefined): URLSearchParams | null {
  const out = new URLSearchParams(params);
  let changed = false;
  const days = out.get("days");
  if (days !== null) {
    out.delete("days");
    changed = true;
    const n = Number(days);
    if (PERIODS.includes(n) && !out.has("since")) out.set("since", String(n));
  }
  const raw = out.get("identity");
  if (raw !== null) {
    const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
    const legacy = items.some((s) => !s.includes(".") || s.includes(":"));
    if (legacy) {
      if (!tree) return changed ? out : null; // wait for the tree
      const known = tree.providers.flatMap((p) => [...p.direct, ...p.retired, ...p.pools.flatMap((x) => x.members)]);
      const next = new Set<string>();
      for (const item of items) {
        const colon = item.indexOf(":");
        if (colon > 0) next.add(identityToken(item.slice(0, colon), item.slice(colon + 1)));
        else if (item.includes(".")) next.add(item);
        else for (const k of known) if (k.name === item) next.add(identityToken(k.provider, k.name));
      }
      if (next.size > 0) out.set("identity", [...next].sort().join(","));
      else out.delete("identity");
      changed = true;
    }
  }
  return changed ? out : null;
}

export interface BreakdownQuery {
  /** The selection names accounts that the tool filter excludes: nothing can match, so no request is made. */
  empty: boolean;
  identity: string[];
  pool: string[];
  tool: string;
  from: string;
  /** True when 2+ tools are selected so the server includes the identity column for client-side tool filtering. */
  includeIdentity?: boolean;
}

/**
 * The one server query for a state: identity set, pool set, tool and range. Kind, bucketing and ranking stay on the
 * client. A selection with a tool filter drops tokens of other tools. Nothing selected means all, so the lists stay empty.
 */
export function breakdownQuery(state: BreakdownState, today: string): BreakdownQuery {
  const singleTool = state.tool.length === 1 ? state.tool[0]! : "";
  const selectedTools = new Set(state.tool);
  const keep = (token: string) => {
    const tool = splitToken(token)?.provider;
    return selectedTools.size === 0 || (tool !== undefined && selectedTools.has(tool));
  };
  const identity = [...new Set(state.identity)].filter(keep).sort();
  const pool = [...new Set(state.pool)].filter(keep).sort();
  const asked = state.identity.length + state.pool.length > 0;
  return {
    empty: asked && identity.length + pool.length === 0,
    identity,
    pool,
    tool: singleTool,
    from: periodRange(state.since, today).from ?? "",
    ...(state.tool.length > 1 ? { includeIdentity: true } : {}),
  };
}

/** The query as URL parameters, stable for one view. */
export function breakdownParams(q: BreakdownQuery): Record<string, string> {
  return {
    group: q.includeIdentity ? "identity,name" : "name",
    ...(q.identity.length ? { identity: q.identity.join(",") } : {}),
    ...(q.pool.length ? { pool: q.pool.join(",") } : {}),
    ...(q.tool ? { tool: q.tool } : {}),
    ...(q.from ? { from: q.from } : {}),
  };
}

export interface BreakdownRow {
  /** Day key, or "" for an undated event (all-time answers only). */
  day: string;
  /** Provider/tool key when the server included the identity column. */
  tool?: string;
  kind: string;
  name: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface DecodedBreakdown {
  rows: BreakdownRow[];
  kinds: string[];
  grain: BreakdownSeriesResponse["grain"];
  identities: BreakdownSeriesIdentity[];
  complete: boolean;
  truncated: boolean;
  notes: string[];
  zone: string | undefined;
  source: "gateway-ledger" | "transcripts";
  toolDataFrom: string | null;
}

/** Decode the columnar answer. A missing name column gives the kind as the name. */
export function decodeBreakdownSeries(r: BreakdownSeriesResponse): DecodedBreakdown {
  const c = r.columns;
  const rows: BreakdownRow[] = [];
  for (let i = 0; i < r.rows; i += 1) {
    const kind = r.kinds[c.kind[i]!] ?? "other";
    const nameIndex = c.name?.[i];
    const dayIndex = c.day[i]!;
    const identityIndex = c.identity?.[i];
    const identityMeta = identityIndex !== undefined ? r.identities[identityIndex] : undefined;
    const tool = identityMeta?.tool?.trim() || (identityMeta ? splitToken(identityMeta.id)?.provider : undefined);
    rows.push({
      day: dayIndex < 0 ? "" : (r.days[dayIndex] ?? ""),
      ...(tool ? { tool } : {}),
      kind,
      name: nameIndex === undefined ? kind : (r.names[nameIndex] ?? kind),
      calls: c.calls[i] ?? 0,
      input: c.input[i] ?? 0,
      output: c.output[i] ?? 0,
      cacheRead: c.cacheRead[i] ?? 0,
      cacheWrite: c.cacheWrite[i] ?? 0,
      cost: c.costUsd[i] ?? 0,
    });
  }
  return { rows, kinds: orderKinds(r.kinds), grain: r.grain, identities: r.identities, complete: r.complete, truncated: r.truncated, notes: r.notes, zone: r.zone, source: r.source ?? "transcripts", toolDataFrom: r.toolDataFrom ?? null };
}

/** Known kinds in stack order, then any other kind sorted. */
export function orderKinds(kinds: readonly string[]): string[] {
  const known = KIND_ORDER.filter((k) => kinds.includes(k));
  const extra = kinds.filter((k) => !(KIND_ORDER as readonly string[]).includes(k)).sort();
  return [...known, ...extra];
}

/** The rows that pass the tool filter, kind filter and the period. Undated rows only pass with no period. */
export function filterRows(
  rows: readonly BreakdownRow[],
  state: Pick<BreakdownState, "kind" | "since"> & { tool?: readonly string[] },
  today: string,
): BreakdownRow[] {
  const kinds = new Set(state.kind);
  const tools = new Set(state.tool ?? []);
  const { from } = periodRange(state.since, today);
  return rows.filter((r) => {
    if (tools.size > 0 && r.tool !== undefined && !tools.has(r.tool)) return false;
    if (kinds.size > 0 && !kinds.has(r.kind)) return false;
    if (from !== undefined && (r.day === "" || r.day < from)) return false;
    return true;
  });
}

export interface BreakdownTotals {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Input, output, cache read and cache write. */
  tokens: number;
  /** Prompt side: input, cache read and cache write. */
  prompt: number;
  cost: number;
}

export const emptyBreakdownTotals = (): BreakdownTotals => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, prompt: 0, cost: 0 });

function addRow(t: BreakdownTotals, r: BreakdownRow): void {
  t.calls += r.calls;
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.tokens += r.input + r.output + r.cacheRead + r.cacheWrite;
  t.prompt += r.input + r.cacheRead + r.cacheWrite;
  t.cost += r.cost;
}

export function totalsOfRows(rows: readonly BreakdownRow[]): BreakdownTotals {
  const t = emptyBreakdownTotals();
  for (const r of rows) addRow(t, r);
  return t;
}

export function metricValue(t: BreakdownTotals | BreakdownRow, metric: BreakdownMetric): number {
  if (metric === "calls") return t.calls;
  if (metric === "cost") return t.cost;
  return t.input + t.output + t.cacheRead + t.cacheWrite;
}

/** Totals per kind, in stack order. */
export function totalsByKind(rows: readonly BreakdownRow[], kinds: readonly string[]): Array<{ kind: string; totals: BreakdownTotals }> {
  const by = new Map<string, BreakdownTotals>();
  for (const r of rows) {
    let t = by.get(r.kind);
    if (!t) by.set(r.kind, (t = emptyBreakdownTotals()));
    addRow(t, r);
  }
  const order = orderKinds([...new Set([...kinds, ...by.keys()])]);
  return order.map((kind) => ({ kind, totals: by.get(kind) ?? emptyBreakdownTotals() }));
}

/** The grain the chart can show: never finer than the answer. A week answer cannot show days, a month answer neither days nor weeks. */
export function effectiveGranularity(selected: BucketGranularity, grain: BreakdownSeriesResponse["grain"]): BucketGranularity {
  const rank = { day: 0, week: 1, month: 2 } as const;
  return rank[selected] >= rank[grain] ? selected : grain;
}

export interface BreakdownBucket {
  key: string;
  values: Record<string, number>;
}

export interface BreakdownChart {
  buckets: BreakdownBucket[];
  /** Kinds in stack order. */
  series: string[];
  /** Metric value of rows with no date: in the totals, not in a bucket. */
  undated: number;
}

/**
 * One value per kind and bucket for the chosen metric. Empty buckets between the first and the last are zero (a day with
 * no calls is a real zero). Undated rows are counted apart. A run past MAX_BUCKETS loses the oldest buckets.
 */
export function buildBreakdownChart(rows: readonly BreakdownRow[], kinds: readonly string[], by: BucketGranularity, metric: BreakdownMetric): BreakdownChart {
  const perBucket = new Map<string, Map<string, number>>();
  const used = new Set<string>();
  let undated = 0;
  for (const r of rows) {
    const value = metricValue(r, metric);
    if (!Number.isFinite(value) || value === 0) continue;
    if (r.day === "") {
      undated += value;
      continue;
    }
    const key = bucketStart(r.day, by);
    let bucket = perBucket.get(key);
    if (!bucket) perBucket.set(key, (bucket = new Map()));
    bucket.set(r.kind, (bucket.get(r.kind) ?? 0) + value);
    used.add(r.kind);
  }
  const series = orderKinds([...kinds, ...used]).filter((k) => used.has(k));
  if (perBucket.size === 0) return { buckets: [], series: [], undated };
  const keys = [...perBucket.keys()].sort();
  const dense: string[] = [];
  for (let key = keys[0]!; key <= keys[keys.length - 1]!; key = nextBucketKey(key, by)) dense.push(key);
  const kept = dense.length > MAX_BUCKETS ? dense.slice(dense.length - MAX_BUCKETS) : dense;
  const buckets = kept.map((key) => {
    const values: Record<string, number> = {};
    const bucket = perBucket.get(key);
    for (const kind of series) values[kind] = bucket?.get(kind) ?? 0;
    return { key, values };
  });
  return { buckets, series, undated };
}

export interface ConsumerRow {
  kind: string;
  name: string;
  totals: BreakdownTotals;
  /** Share of the metric total, 0 to 1. */
  share: number;
}

/** Top consumers: totals per (kind, name), biggest metric first. Ties go to name. */
export function rankConsumers(rows: readonly BreakdownRow[], metric: BreakdownMetric): ConsumerRow[] {
  const by = new Map<string, { kind: string; name: string; totals: BreakdownTotals }>();
  for (const r of rows) {
    const key = `${r.kind}\u0000${r.name}`;
    let entry = by.get(key);
    if (!entry) by.set(key, (entry = { kind: r.kind, name: r.name, totals: emptyBreakdownTotals() }));
    addRow(entry.totals, r);
  }
  const all = [...by.values()];
  const total = all.reduce((sum, e) => sum + metricValue(e.totals, metric), 0);
  return all
    .map((e) => ({ ...e, share: total > 0 ? metricValue(e.totals, metric) / total : 0 }))
    .sort((a, b) => metricValue(b.totals, metric) - metricValue(a.totals, metric) || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
}

export interface SeriesStatus {
  /** Targets with no rollup yet. */
  building: string[];
  /** Targets whose rollup may lag, with the files behind in all of them. */
  stale: string[];
  filesBehind: number;
  /** Targets whose build failed, and the oldest failure time. */
  failed: string[];
  failedSince: string | undefined;
  /** Source files that are gone but still count. */
  filesRetained: number;
  /** Targets in the answer. */
  total: number;
  ready: number;
}

/** What the answer says about its own freshness. Pure over the identity list. */
export function seriesStatus(identities: readonly BreakdownSeriesIdentity[]): SeriesStatus {
  const s: SeriesStatus = { building: [], stale: [], filesBehind: 0, failed: [], failedSince: undefined, filesRetained: 0, total: identities.length, ready: 0 };
  for (const i of identities) {
    s.filesRetained += i.filesRetained ?? 0;
    if (i.state === "building") s.building.push(i.id);
    else if (i.state === "stale") {
      s.stale.push(i.id);
      s.filesBehind += i.filesBehind ?? 0;
    } else if (i.state === "missing") {
      s.failed.push(i.id);
      if (i.failedSince && (s.failedSince === undefined || i.failedSince < s.failedSince)) s.failedSince = i.failedSince;
    } else s.ready += 1;
  }
  // A stale target still has rows, so it counts as read.
  s.ready += s.stale.length;
  return s;
}

/** The honest text of the reserved status slot. Empty when all is current. */
export function statusText(s: SeriesStatus, hasRows: boolean, formatTime: (iso: string) => string = (iso) => iso): string {
  const parts: string[] = [];
  if (s.building.length > 0) {
    parts.push(
      hasRows || s.ready > 0
        ? `Building the first rollup for ${s.building.length} of ${s.total} accounts. Figures cover the other ${s.ready} only.`
        : `Building the first rollup for ${s.building.length === 1 ? "this account" : `${s.building.length} accounts`}. Figures appear when it is ready.`,
    );
  }
  if (s.stale.length > 0) parts.push(`${s.stale.length} ${s.stale.length === 1 ? "account" : "accounts"} may lag${s.filesBehind > 0 ? ` by ${s.filesBehind} ${s.filesBehind === 1 ? "file" : "files"}` : ""}. The last good sums are shown.`);
  if (s.failed.length > 0) parts.push(`The rollup failed${s.failedSince ? ` since ${formatTime(s.failedSince)}` : ""} for ${s.failed.length} ${s.failed.length === 1 ? "account" : "accounts"}. Figures leave them out.`);
  if (s.filesRetained > 0) parts.push(`${s.filesRetained} source ${s.filesRetained === 1 ? "file is" : "files are"} gone but still count.`);
  return parts.join(" ");
}

/** True while the first build runs and no figure exists yet: the page must say so, not show an empty chart. */
export function isBuilding(s: SeriesStatus, hasRows: boolean): boolean {
  return !hasRows && s.building.length > 0;
}

/** How many filter groups are set. Identity and pool count as one group. The period counts when it is not "All time". */
export function breakdownFilterCount(state: Pick<BreakdownState, "tool" | "kind" | "identity" | "pool" | "since">): number {
  return [state.tool.length, state.kind.length, state.identity.length + state.pool.length].filter((n) => n > 0).length + (state.since === 0 ? 0 : 1);
}

/** The chart data with the kind names shown to the reader (`conversation` reads "chat"). Order and values stay. */
export function labelChart(chart: BreakdownChart): BreakdownChart {
  return {
    undated: chart.undated,
    series: chart.series.map(kindLabel),
    buckets: chart.buckets.map((b) => ({ key: b.key, values: Object.fromEntries(Object.entries(b.values).map(([k, v]) => [kindLabel(k), v])) })),
  };
}

export const sourceLabel = (source: DecodedBreakdown["source"]): string => (source === "gateway-ledger" ? "Gateway ledger" : "Transcripts");

/**
 * Notes that only the ledger source needs, in one text for the reserved slot. The source name is always first. A rollup that
 * is behind says so, the first day with tool data is named, and call counts per name are a lower bound. All figures are estimates.
 */
export function sourceNotes(d: Pick<DecodedBreakdown, "source" | "complete" | "toolDataFrom">): string {
  const parts = [`Source: ${sourceLabel(d.source)} (estimates).`];
  if (d.source !== "gateway-ledger") return parts.join(" ");
  if (!d.complete) parts.push("Rollup is catching up. Totals are partial.");
  parts.push(d.toolDataFrom ? `Tool data starts on ${d.toolDataFrom}. Earlier days count as chat.` : "No tool data yet. All figures count as chat.");
  parts.push("Per-tool call counts are a lower bound.");
  return parts.join(" ");
}
