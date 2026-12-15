import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { consumerOf } from "../gateway/types.ts";
import { distributeByWeights } from "../gateway/historical-ingest.ts";
import type { GatewayModelUsageView, GatewayUsageHistoryView, PoolMembership } from "../gateway/usage-view.ts";
import { isRemovedUsageProvider } from "../cli/usage/providers.ts";
import { estimateChatModelTokenCost } from "../identities/model-pricing.ts";
import { NO_MODEL_LABEL, reportableModelOrLabel } from "../shared/model-id.ts";
import { GATEWAY_NO_ACCOUNT_NAME, NO_ACCOUNT_LEDGER_IDENTITY, PROVIDER_BY_TOOL, TOOL_BY_PROVIDER, bucketKey, mergeProviderKey, noUsageBuckets } from "./gateway-usage.ts";

/**
 * The usage day cube: `GET /api/usage/series`.
 *
 * One row is one day of one provider, identity, pool, app, consumer, model and source. The console page filters and
 * buckets the rows on the client, so a filter change needs no request and every figure follows every filter exactly.
 * `/api/usage` stays the CLI-shaped table. The cube is built from the answer of `/api/usage` itself, so the two never
 * disagree, and it never reads a transcript or a ledger of its own.
 *
 * The grain of each source, as found in the code:
 *  - gateway ledger: day x provider x identity x model from `/usage/models/daily`; day x app too when the admin
 *    answers a `by=app` read (an older admin sends rows with apps summed, and `app` is then null);
 *  - host transcripts and imported host history: day x provider x identity only (`dailyTotals`). The host has per-model
 *    totals but no per-day model split, so each host row is shared across the models of the report in proportion to
 *    their host totals and span (an estimate; only the total of an identity stays exact). Model null stays only where
 *    the report names no model.
 *
 * No usage counts twice. A day that has gateway rows takes its rows from the gateway. Any day where gateway rows are
 * absent (whether before the first gateway day or on a post-cutoff outage/gap day) retains valid host usage from the
 * payload or optional `hostHistory`, rather than suppressing post-cutoff gap days behind a one-way first-day cutoff.
 */

/** The row count for all time above which days older than {@link WEEK_AFTER_DAYS} days go out at week grain. */
export const MAX_SERIES_ROWS = 200_000;
/** Days older than this many days are the ones that go to week grain when the row count passes the limit. */
export const WEEK_AFTER_DAYS = 180;

export type SeriesGrain = "day" | "week";

type CounterEvidence = {
  zone: "Asia/Bangkok";
  day: string;
  provider: "subq";
  source: "victoriametrics";
  sourceLabel: string;
  observedOn: string;
} & (
  | { state: "observed"; observedModel: string; observedUncachedInput: number; observedInputEstimateUsd?: number }
  | { state: "no-series"; observedModel?: never; observedUncachedInput: null }
  | { state: "no-usable-input"; observedModel: string; observedUncachedInput: null; note: string }
);

const SUBQ_COUNTER_SOURCE = {
  zone: "Asia/Bangkok",
  provider: "subq",
  source: "victoriametrics",
  sourceLabel: "daily metric counters",
  observedOn: "2026-12-06",
} as const;
export const SUBQ_COUNTER_ESTIMATE_MODEL = "subq-savant-1.4";
// These fixed observations overlap ledger usage. They stay outside the cube rows.
const SUBQ_COUNTER_EVIDENCE: readonly CounterEvidence[] = [
  { ...SUBQ_COUNTER_SOURCE, day: "2026-12-02", state: "no-series", observedUncachedInput: null },
  { ...SUBQ_COUNTER_SOURCE, day: "2026-12-03", state: "observed", observedModel: SUBQ_COUNTER_ESTIMATE_MODEL, observedUncachedInput: 677_937 },
  { ...SUBQ_COUNTER_SOURCE, day: "2026-12-04", state: "observed", observedModel: SUBQ_COUNTER_ESTIMATE_MODEL, observedUncachedInput: 161_321 },
  {
    ...SUBQ_COUNTER_SOURCE, day: "2026-12-05", state: "no-usable-input",
    observedModel: "subq-snap-1.2", observedUncachedInput: null,
    note: "On 5 December, the Snap input counter showed zero increase. The usage tap recorded 745 outcomes with missing usage.",
  },
];

export interface UsageSeriesError {
  source: "gateway" | "host";
  provider?: string;
  identity?: string;
  message: string;
}

export interface UsageSeriesSegment {
  /** First and last bucket start in this segment ("YYYY-MM-DD"). */
  from: string;
  to: string;
  grain: SeriesGrain;
}

/** Name dictionaries. Name columns hold an index into the matching list; -1 means null (`day`, `pool`, `app`, `consumer`, `model`). */
export interface UsageSeriesDict {
  day: string[];
  provider: string[];
  identity: string[];
  pool: string[];
  app: string[];
  consumer: string[];
  model: string[];
  source: Array<"gateway" | "host">;
  /** "estimate" is a local or ledger token-based estimate. "real" is provider-reported spend. The cube holds estimates only today. */
  costKind: Array<"estimate" | "real">;
}

export interface UsageSeriesColumns {
  day: number[];
  provider: number[];
  identity: number[];
  pool: number[];
  app: number[];
  consumer: number[];
  model: number[];
  source: number[];
  costKind: number[];
  input: number[];
  output: number[];
  cacheRead: number[];
  cacheWrite: number[];
  reasoning: number[];
  messages: number[];
  cost: number[];
}

export interface UsageSeriesResponse {
  generatedAt: string;
  /** IANA zone of every day key. */
  zone: string;
  dayRule: string;
  /** The first and last day that the answer holds, or null for an empty cube. */
  from: string | null;
  to: string | null;
  /** The fixed model label for usage whose source named no real model. Clients leave it out of model filters. */
  noModelLabel: string;
  /** What a null model and a null app mean. */
  modelRule: string;
  appRule: string;
  costRule: string;
  /** Whether the gateway rows carry an app (the admin answered `by=app`). */
  gatewayAppGrain: boolean;
  segments: UsageSeriesSegment[];
  rows: number;
  dict: UsageSeriesDict;
  columns: UsageSeriesColumns;
  errors: UsageSeriesError[];
  counterEvidence?: CounterEvidence[];
}

/** One cube row with name indexes, the shape the builder works on. */
interface Row {
  /** "YYYY-MM-DD", the Monday of its week when `week` is true, or null for an undated legacy host row. */
  day: string | null;
  provider: number;
  identity: number;
  pool: number;
  app: number;
  consumer: number;
  model: number;
  source: number;
  costKind: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  messages: number;
  cost: number;
  /** True on a row folded to week grain: `day` is then the Monday of its week. */
  week?: true;
}

/** The built cube, all time. Requests slice it by day range. */
export interface UsageSeriesCube {
  generatedAt: string;
  zone: string;
  gatewayAppGrain: boolean;
  dict: Omit<UsageSeriesDict, "day">;
  rows: Row[];
  errors: UsageSeriesError[];
  segments: UsageSeriesSegment[];
  /** null means the shared snapshot has no rate. Omit for the local price source. */
  counterInputRate?: number | null;
}

export interface BuildUsageSeriesInput {
  /** The `/api/usage` answer, already merged with the gateway ledger. */
  payload: unknown;
  /** The gateway view that the payload was merged with. Absent or unconfigured: host rows only. */
  gateway?: GatewayModelUsageView;
  /** Optional host history snapshot view used to recover valid host daily usage on post-cutoff outage/gap days where gateway rows are absent. */
  hostHistory?: GatewayUsageHistoryView;
  /** Live pools by tool, to name the pool of an identity. */
  pools?: ReadonlyMap<string, readonly PoolMembership[]>;
  zone: string;
  now?: Date;
  maxRows?: number;
  weekAfterDays?: number;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Selects valid host days that have no live gateway rows for the same day.
 * Unlike a one-way `day < firstGatewayDay` cutoff, this preserves host usage on outage/gap days
 * after the first live gateway observation while still preventing double counting on days the gateway covers.
 */
export function selectUncoveredHostDays(hostDays: Iterable<string>, gatewayDays?: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const day of hostDays) {
    if (!ISO_DAY.test(day)) continue;
    if (gatewayDays?.has(day)) continue;
    out.add(day);
  }
  return [...out].sort();
}

class Dict<T extends string> {
  readonly list: T[] = [];
  private readonly index = new Map<string, number>();
  id(value: T | null | undefined): number {
    if (value === null || value === undefined) return -1;
    let at = this.index.get(value);
    if (at === undefined) {
      at = this.list.length;
      this.list.push(value);
      this.index.set(value, at);
    }
    return at;
  }
}

interface ReportEntryLike {
  model?: unknown;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  messageCount?: number;
  cost?: number;
  firstDay?: string;
  lastDay?: string;
}

interface ReportLike {
  entries?: ReportEntryLike[];
  models?: ReportEntryLike[];
  totalInput?: number;
  totalOutput?: number;
  totalCacheRead?: number;
  totalCacheWrite?: number;
  totalReasoning?: number;
  totalMessages?: number;
  totalCost?: number;
}

interface ResultLike {
  provider?: unknown;
  identity?: { name?: unknown };
  dailyTotals?: Record<string, number[]>;
  dailyUsage?: Record<string, number>;
  report?: ReportLike;
  error?: unknown;
  pending?: unknown;
}

const RESIDUAL_EPS = 1e-6;

function cmpRow(a: Row, b: Row): number {
  const dayCmp = a.day === null ? (b.day === null ? 0 : -1) : b.day === null ? 1 : a.day < b.day ? -1 : a.day > b.day ? 1 : 0;
  return dayCmp || a.provider - b.provider || a.identity - b.identity || a.app - b.app || a.model - b.model;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

type ModelTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; messages: number; cost: number };
const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "messages", "cost"] as const;
const NF = FIELDS.length;
/** A weight below this share of its report total is float noise, not usage. */
const WEIGHT_EPS = 1e-9;
/** Cost is allocated in millionths of a dollar, so a share below that makes no row. */
const COST_UNIT = 1e6;

/**
 * Shares the host rows without a model (`rows[from..]`, source host, model -1) across the models of the report entries.
 * Per field, in whole units (cost in millionths of a dollar):
 *  - the target of a model is its weight (report total minus the ledger share) scaled to the sum of the rows, rounded
 *    by largest remainder, so the targets add up to the rows exactly;
 *  - a model counts on a dated row only inside the first and last day its entry names (an entry with no span counts
 *    on every day; an undated row, or a row where no model with weight counts, uses every model with weight);
 *  - the rows go in day order. Each row is shared by the pace each model still needs (target left over the volume it
 *    can still receive), inside the bounds that keep an exact split reachable. The shares of a row always add up to
 *    its value, so the day, identity and provider totals are exact and no usage is invented;
 *  - then the model totals are repaired: units move along rows from a model over its target to a model under it, as
 *    far as the spans allow.
 * Every model with a target of one unit or more appears. A field that no model carries stays on the row under no
 * model. Returns null when nothing changes.
 */
function splitHostRows(
  rows: Row[],
  from: number,
  hostId: number,
  entries: ReportEntryLike[],
  gwByModel: ReadonlyMap<string, Partial<ModelTotals>>,
  modelId: (name: string) => number,
): Row[] | null {
  const host = new Map<string, ModelTotals & { first?: string; last?: string }>();
  for (const e of entries) {
    const model = reportableModelOrLabel(typeof e.model === "string" ? e.model : null);
    const have = host.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
    have.input += num(e.input); have.output += num(e.output); have.cacheRead += num(e.cacheRead); have.cacheWrite += num(e.cacheWrite);
    have.reasoning += num(e.reasoning); have.messages += num(e.messageCount); have.cost += num(e.cost);
    if (typeof e.firstDay === "string" && (have.first === undefined || e.firstDay < have.first)) have.first = e.firstDay;
    if (typeof e.lastDay === "string" && (have.last === undefined || e.lastDay > have.last)) have.last = e.lastDay;
    host.set(model, have);
  }
  const names = [...host.keys()].sort();
  const n = names.length;
  const target: number[] = [];
  for (let i = from; i < rows.length; i++) if (rows[i]!.source === hostId && rows[i]!.model === -1) target.push(i);
  if (target.length === 0 || n === 0) return null;
  const m = target.length;

  const weight = new Float64Array(NF * n);
  const wsum = new Float64Array(NF);
  names.forEach((name, j) => {
    const h = host.get(name)!;
    const g = gwByModel.get(name);
    FIELDS.forEach((f, fi) => {
      const diff = h[f] - (g?.[f] ?? 0);
      const w = diff > WEIGHT_EPS * Math.max(h[f], g?.[f] ?? 0, 1) ? diff : 0;
      weight[fi * n + j] = w;
      wsum[fi] += w;
    });
  });
  const scale = FIELDS.map((f) => (f === "cost" ? COST_UNIT : 1));
  const spanOk = new Uint8Array(m * n); // The model counts on the row by its span alone.
  for (let k = 0; k < m; k++) {
    const day = rows[target[k]!]!.day;
    for (let j = 0; j < n; j++) {
      const h = host.get(names[j]!)!;
      spanOk[k * n + j] = day !== null && (h.first === undefined || day >= h.first) && (h.last === undefined || day <= h.last) ? 1 : 0;
    }
  }

  // The unit values of each row and field, and the parts: X[(fi * m + k) * n + j].
  const X = new Float64Array(NF * m * n);
  const done = new Uint8Array(NF);
  const inn = new Uint8Array(m * n);
  const room = new Float64Array(n);
  const need = new Float64Array(n);
  const dev = new Float64Array(n);
  const idx: number[] = [];
  const lo = new Float64Array(n);
  const hi = new Float64Array(n);
  const pace = new Float64Array(n);
  const wgt = new Float64Array(n);
  const share = new Float64Array(n);

  for (let fi = 0; fi < NF; fi++) {
    const sc = scale[fi]!;
    const f = FIELDS[fi]!;
    const val = (k: number): number => rows[target[k]!]![f] * sc;
    let total = 0;
    for (let k = 0; k < m; k++) total += val(k);
    if (!(wsum[fi]! > RESIDUAL_EPS) || !(total > 0)) continue;
    done[fi] = 1;
    // Which models take part in each row.
    room.fill(0);
    for (let k = 0; k < m; k++) {
      let any = false;
      for (let j = 0; j < n; j++) { inn[k * n + j] = spanOk[k * n + j] && weight[fi * n + j]! > 0 ? 1 : 0; if (inn[k * n + j]) any = true; }
      if (!any) for (let j = 0; j < n; j++) inn[k * n + j] = weight[fi * n + j]! > 0 ? 1 : 0;
      const u = val(k);
      for (let j = 0; j < n; j++) if (inn[k * n + j]) room[j] += u;
    }
    // Targets by largest remainder.
    const want: number[] = [];
    let floorSum = 0;
    for (let j = 0; j < n; j++) { const v = (weight[fi * n + j]! / wsum[fi]!) * total; want.push(v); need[j] = Math.floor(v); floorSum += need[j]!; }
    const targetTotal = new Float64Array(need);
    let leftT = Math.floor(total + 1e-6) - floorSum;
    const byFrac = want.map((_, j) => j).filter((j) => weight[fi * n + j]! > 0).sort((a, b) => (want[b]! - Math.floor(want[b]!)) - (want[a]! - Math.floor(want[a]!)) || a - b);
    for (let t = 0; leftT >= 1 && byFrac.length > 0; ) {
      const give = Math.min(byFrac.length, leftT);
      for (let q = 0; q < give; q++) { targetTotal[byFrac[(t + q) % byFrac.length]!]! += 1; need[byFrac[(t + q) % byFrac.length]!]! += 1; }
      leftT -= give; t += give;
    }

    // Sequential pass.
    for (let k = 0; k < m; k++) {
      const u = val(k);
      if (u <= 0) continue;
      idx.length = 0;
      for (let j = 0; j < n; j++) if (inn[k * n + j]) idx.push(j);
      if (idx.length === 0) continue;
      let sumLo = 0;
      let sumHi = 0;
      let sumP = 0;
      let sumW = 0;
      for (const j of idx) {
        const r = Math.max(0, need[j]!);
        const v = room[j]!;
        lo[j] = Math.max(0, r - (v - u));
        hi[j] = Math.max(lo[j]!, Math.min(r, u));
        pace[j] = v > 0 ? r / v : 0;
        wgt[j] = weight[fi * n + j]!;
        sumLo += lo[j]!; sumHi += hi[j]!; sumP += pace[j]!; sumW += wgt[j]!;
      }
      if (sumP <= 0) for (const j of idx) pace[j] = wgt[j]!;
      if (sumLo >= u) {
        for (const j of idx) share[j] = (lo[j]! * u) / sumLo;
      } else if (sumHi <= u) {
        // Every model is at its upper bound: the rest goes by weight, so the row keeps its value.
        const extra = u - sumHi;
        for (const j of idx) share[j] = hi[j]! + (extra * wgt[j]!) / sumW;
      } else {
        // Find the scale c with the sum of clamp(c * pace, lo, hi) equal to u.
        let cLo = 0;
        let cHi = 1;
        const sumAt = (c: number): number => { let s2 = 0; for (const j of idx) s2 += Math.min(hi[j]!, Math.max(lo[j]!, c * pace[j]!)); return s2; };
        for (let g = 0; g < 200 && sumAt(cHi) < u; g++) cHi *= 2;
        for (let it = 0; it < 60; it++) { const mid = (cLo + cHi) / 2; if (sumAt(mid) < u) cLo = mid; else cHi = mid; }
        let acc = 0;
        let freeSum = 0;
        for (const j of idx) { share[j] = Math.min(hi[j]!, Math.max(lo[j]!, cHi * pace[j]!)); acc += share[j]!; if (share[j]! > lo[j]! && share[j]! < hi[j]!) freeSum += share[j]!; }
        const diff = u - acc;
        if (diff !== 0) {
          if (freeSum > 0) { for (const j of idx) if (share[j]! > lo[j]! && share[j]! < hi[j]!) share[j] = share[j]! + (diff * share[j]!) / freeSum; }
          else share[idx[0]!] = share[idx[0]!]! + diff;
        }
      }
      // Whole units. The shares add up to u, so fewer units than models are left over.
      const base = (fi * m + k) * n;
      let floors = 0;
      for (const j of idx) { const fl = Math.max(0, Math.floor(share[j]! + 1e-9)); X[base + j] = fl; floors += fl; }
      let left = u - floors;
      if (left >= idx.length) { const each = Math.floor(left / idx.length); for (const j of idx) X[base + j]! += each; left -= each * idx.length; }
      if (left > 1e-9) {
        const order = idx.slice().sort((a, b) => (share[b]! - Math.floor(share[b]! + 1e-9)) - (share[a]! - Math.floor(share[a]! + 1e-9)) || a - b);
        for (let t = 0; left >= 1 - 1e-9 && t < order.length; t++) { X[base + order[t]!]! += 1; left -= 1; }
        if (left > 1e-9) X[base + order[0]!]! += left;
      }
      for (const j of idx) { need[j]! -= X[base + j]!; room[j]! -= u; }
    }

    // Repair: move units along rows from models over their target to models under it.
    const cols = new Float64Array(n);
    for (let k = 0; k < m; k++) for (let j = 0; j < n; j++) cols[j] += X[(fi * m + k) * n + j]!;
    for (let j = 0; j < n; j++) dev[j] = cols[j]! - targetTotal[j]!;
    const bestK = new Int32Array(n * n);
    const bestAmt = new Float64Array(n * n);
    const prev = new Int32Array(n);
    for (let round = 0; round < 5000; round++) {
      let anySurplus = false;
      for (let j = 0; j < n; j++) if (dev[j]! >= 1 - 1e-9) anySurplus = true;
      if (!anySurplus) break;
      bestAmt.fill(0);
      for (let k = 0; k < m; k++) {
        const base = (fi * m + k) * n;
        for (let a = 0; a < n; a++) {
          const x = X[base + a]!;
          if (x <= 1e-9 || dev[a]! < 1 - 1e-9 && false) continue;
          for (let b = 0; b < n; b++) if (b !== a && inn[k * n + b] && x > bestAmt[a * n + b]!) { bestAmt[a * n + b] = x; bestK[a * n + b] = k; }
        }
      }
      prev.fill(-2);
      const queue: number[] = [];
      for (let j = 0; j < n; j++) if (dev[j]! >= 1 - 1e-9) { prev[j] = -1; queue.push(j); }
      let end = -1;
      for (let qi = 0; qi < queue.length && end < 0; qi++) {
        const a = queue[qi]!;
        for (let b = 0; b < n; b++) {
          if (prev[b] !== -2 || bestAmt[a * n + b]! <= 1e-9) continue;
          prev[b] = a; queue.push(b);
          if (dev[b]! <= -1 + 1e-9) { end = b; break; }
        }
      }
      if (end < 0) break;
      const path: number[] = [end];
      while (prev[path[0]!]! >= 0) path.unshift(prev[path[0]!]!);
      let delta = Math.min(dev[path[0]!]!, -dev[end]!);
      for (let h = 0; h + 1 < path.length; h++) delta = Math.min(delta, bestAmt[path[h]! * n + path[h + 1]!]!);
      if (!(delta > 1e-9)) break;
      for (let h = 0; h + 1 < path.length; h++) {
        const a = path[h]!;
        const b = path[h + 1]!;
        const base = (fi * m + bestK[a * n + b]!) * n;
        X[base + a]! -= delta; X[base + b]! += delta;
      }
      dev[path[0]!]! -= delta; dev[end]! += delta;
    }
  }

  const at = new Map<number, number>();
  target.forEach((i, k) => at.set(i, k));
  const result: Row[] = [];
  for (let i = from; i < rows.length; i++) {
    const k = at.get(i);
    const src = rows[i]!;
    if (k === undefined) { result.push(src); continue; }
    const rest = { ...src };
    for (let fi = 0; fi < NF; fi++) if (done[fi] && src[FIELDS[fi]!] > 0) (rest as unknown as Record<string, number>)[FIELDS[fi]!] = 0;
    for (let j = 0; j < n; j++) {
      let any = false;
      for (let fi = 0; fi < NF; fi++) if (done[fi] && X[(fi * m + k) * n + j]! > 0) { any = true; break; }
      if (!any) continue;
      const row: Row = { ...src, model: modelId(names[j]!), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
      for (let fi = 0; fi < NF; fi++) if (done[fi]) (row as unknown as Record<string, number>)[FIELDS[fi]!] = X[(fi * m + k) * n + j]! / scale[fi]!;
      result.push(row);
    }
    if (!isEmptyRow(rest)) result.push(rest);
  }
  return result;
}

const isEmptyRow = (r: Row): boolean => r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning + r.messages + r.cost === 0;

/** The Monday of the week that holds a "YYYY-MM-DD" day. */
export function weekStart(day: string): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  const back = (new Date(ms).getUTCDay() + 6) % 7;
  return new Date(ms - back * 86_400_000).toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The pool name of an identity: the first live pool of its tool that lists it as a member, or null. */
function poolOf(pools: ReadonlyMap<string, readonly PoolMembership[]> | undefined, provider: string, identity: string): string | null {
  const tool = TOOL_BY_PROVIDER[provider] ?? provider;
  return pools?.get(tool)?.find((p) => p.members.includes(identity))?.name ?? null;
}

/**
 * Builds the all-time cube from the merged `/api/usage` payload and the gateway view behind it. See the module comment
 * for the grain of each source and for how a usage never counts twice.
 */
export function buildUsageSeries(input: BuildUsageSeriesInput): UsageSeriesCube {
  const now = input.now ?? new Date();
  const providers = new Dict<string>();
  const identities = new Dict<string>();
  const pools = new Dict<string>();
  const apps = new Dict<string>();
  const consumers = new Dict<string>();
  const models = new Dict<string>();
  const sources = new Dict<"gateway" | "host">();
  const costKinds = new Dict<"estimate" | "real">();
  const errors: UsageSeriesError[] = [];
  const out: Row[] = [];
  const estimate = costKinds.id("estimate");
  const gatewayId = sources.id("gateway");
  const hostId = sources.id("host");

  const keyOf = (provider: string, name: string): string => `${mergeProviderKey(provider)}\u0000${name}`;

  // The gateway day rows by provider and identity, after the same filters that built the gateway row of /api/usage
  // (no-usage buckets, removed providers, the no-account name), so a day of the payload equals the sum of its rows.
  const gw = input.gateway;
  const gwRows = new Map<string, Map<string, NonNullable<GatewayModelUsageView["daily"]>>>();
  let appGrain = false;
  if (gw?.configured && !gw.error) {
    if (gw.dailyError) errors.push({ source: "gateway", message: `gateway per-day usage unavailable: ${gw.dailyError}` });
    const daily = gw.daily ?? [];
    const noUsage = noUsageBuckets(gw.rows, daily);
    for (const row of daily) {
      if (!gw.ledgerReport && (isRemovedUsageProvider(row.provider) || noUsage.has(bucketKey(row)))) continue;
      if (row.app !== undefined) appGrain = true;
      const identity = row.identity === NO_ACCOUNT_LEDGER_IDENTITY ? GATEWAY_NO_ACCOUNT_NAME : row.identity;
      const key = keyOf(PROVIDER_BY_TOOL[row.provider] ?? row.provider, identity);
      const days = gwRows.get(key) ?? new Map();
      days.set(row.day, [...(days.get(row.day) ?? []), { ...row, identity }]);
      gwRows.set(key, days);
    }
  }

  // Optional host history daily rows (host-snapshot-daily) for non-destructive gap recovery on days where gateway rows are absent.
  const hostHistoryDaily = new Map<string, Map<string, [number, number, number, number, number, number]>>();
  if (input.hostHistory?.configured && !input.hostHistory.error) {
    for (const row of input.hostHistory.rows) {
      if (row.source !== "host-snapshot-daily" || !row.day || !ISO_DAY.test(row.day)) continue;
      if (isRemovedUsageProvider(row.provider)) continue;
      const key = keyOf(PROVIDER_BY_TOOL[row.provider] ?? row.provider, row.identity);
      const byDay = hostHistoryDaily.get(key) ?? new Map<string, [number, number, number, number, number, number]>();
      const cur = byDay.get(row.day) ?? [0, 0, 0, 0, 0, 0];
      cur[0] += num(row.inputTokens);
      cur[1] += num(row.outputTokens);
      cur[2] += num(row.cacheReadTokens);
      cur[3] += num(row.cacheWriteTokens);
      cur[4] += num(row.messages);
      cur[5] += num(row.estCostUsd);
      byDay.set(row.day, cur);
      hostHistoryDaily.set(key, byDay);
    }
  }

  const results = (input.payload as { results?: unknown } | null | undefined)?.results;
  for (const raw of Array.isArray(results) ? (results as ResultLike[]) : []) {
    const rawProvider = typeof raw.provider === "string" ? raw.provider : "";
    const name = typeof raw.identity?.name === "string" ? raw.identity.name : "";
    if (rawProvider === "" || name === "") continue;
    const provider = mergeProviderKey(rawProvider);
    if (typeof raw.error === "string" && raw.error !== "") errors.push({ source: gwRows.has(keyOf(provider, name)) ? "gateway" : "host", provider, identity: name, message: raw.error });
    if (raw.pending) errors.push({ source: "host", provider, identity: name, message: "usage scan pending" });
    const totals = raw.dailyTotals;
    const dailyEntries = totals ? Object.entries(totals) : [];
    const report = raw.report;
    const reportEntries = Array.isArray(report?.entries) ? report.entries : Array.isArray(report?.models) ? report.models : [];
    const reportTotals = report
      ? {
          input: num(report.totalInput),
          output: num(report.totalOutput),
          cacheRead: num(report.totalCacheRead),
          cacheWrite: num(report.totalCacheWrite),
          reasoning: num(report.totalReasoning),
          messages: num(report.totalMessages),
          cost: num(report.totalCost),
        }
      : undefined;
    const hasReportTotals =
      reportTotals !== undefined &&
      reportTotals.input + reportTotals.output + reportTotals.cacheRead + reportTotals.cacheWrite + reportTotals.reasoning + reportTotals.messages + reportTotals.cost > 0;
    if (dailyEntries.length === 0 && !hasReportTotals && reportEntries.length === 0) continue;

    const pool = pools.id(poolOf(input.pools, provider, name));
    const providerId = providers.id(provider);
    const identityId = identities.id(name);
    const gatewayDays = gwRows.get(keyOf(provider, name));
    let datedInput = 0;
    let datedOutput = 0;
    let datedCacheRead = 0;
    let datedCacheWrite = 0;
    let datedReasoning = 0;
    let datedMessages = 0;
    let datedCost = 0;
    let hostDayCount = 0;
    const gwByModel = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number; messages: number; cost: number }>();
    const hostFrom = out.length;

    for (const [day, v] of dailyEntries) {
      const fromGateway = gatewayDays?.get(day);
      if (fromGateway) {
        // Sum rows that share every cube key, so the row count stays small.
        const merged = new Map<string, Row>();
        for (const r of fromGateway) {
          const model = reportableModelOrLabel(r.model);
          const app = r.app === undefined ? null : r.app;
          const consumer = r.app === undefined ? null : (r.consumer ?? consumerOf(r.app));
          const row: Row = {
            day, provider: providerId, identity: identityId, pool, app: apps.id(app), consumer: consumers.id(consumer), model: models.id(model), source: gatewayId, costKind: estimate,
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0,
          };
          const key = `${row.app}|${row.model}`;
          const have = merged.get(key) ?? row;
          have.input += r.inputTokens; have.output += r.outputTokens; have.cacheRead += r.cacheReadTokens; have.cacheWrite += r.cacheWriteTokens;
          have.messages += r.requests; have.cost += r.estCostUsd;
          merged.set(key, have);
          const byModel = gwByModel.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messages: 0, cost: 0 };
          byModel.input += r.inputTokens; byModel.output += r.outputTokens; byModel.cacheRead += r.cacheReadTokens; byModel.cacheWrite += r.cacheWriteTokens;
          byModel.messages += r.requests; byModel.cost += r.estCostUsd;
          gwByModel.set(model, byModel);
          datedInput += r.inputTokens; datedOutput += r.outputTokens; datedCacheRead += r.cacheReadTokens; datedCacheWrite += r.cacheWriteTokens;
          datedMessages += r.requests; datedCost += r.estCostUsd;
        }
        out.push(...merged.values());
      } else {
        const input = num(v[0]);
        const output = num(v[1]);
        const cacheRead = num(v[2]);
        const cacheWrite = num(v[3]);
        const messages = num(v[4]);
        const cost = num(v[5]);
        hostDayCount += 1;
        datedInput += input; datedOutput += output; datedCacheRead += cacheRead; datedCacheWrite += cacheWrite;
        datedMessages += messages; datedCost += cost;
        out.push({
          day, provider: providerId, identity: identityId, pool, app: -1, consumer: -1, model: -1, source: hostId, costKind: estimate,
          input, output, cacheRead, cacheWrite, reasoning: 0, messages, cost,
        });
      }
    }

    const coveredDays = new Set<string>(dailyEntries.map(([d]) => d));
    const gatewayDaySet = gatewayDays ? new Set<string>(gatewayDays.keys()) : undefined;

    // Non-destructive post-cutoff gap recovery from hostHistory: any day absent from both dailyEntries and live gateway rows stays.
    const historyDays = hostHistoryDaily.get(keyOf(provider, name));
    if (historyDays) {
      for (const day of selectUncoveredHostDays(historyDays.keys(), gatewayDaySet)) {
        if (coveredDays.has(day)) continue;
        const v = historyDays.get(day)!;
        const [input, output, cacheRead, cacheWrite, messages, cost] = v;
        if (input + output + cacheRead + cacheWrite + messages + cost <= 0) continue;
        coveredDays.add(day);
        hostDayCount += 1;
        datedInput += input; datedOutput += output; datedCacheRead += cacheRead; datedCacheWrite += cacheWrite;
        datedMessages += messages; datedCost += cost;
        out.push({
          day, provider: providerId, identity: identityId, pool, app: -1, consumer: -1, model: -1, source: hostId, costKind: estimate,
          input, output, cacheRead, cacheWrite, reasoning: 0, messages, cost,
        });
      }
    }

    // Host daily token weights (`host-snapshot-daily-tokens` -> `dailyUsage`):
    // distribute any remaining host residual across uncovered daily dates (including post-cutoff outage/gap days)
    // instead of emitting `day: null`.
    if (report && raw.dailyUsage) {
      const remIn = Math.max(0, (reportTotals?.input ?? 0) - datedInput);
      const remOut = Math.max(0, (reportTotals?.output ?? 0) - datedOutput);
      const remCr = Math.max(0, (reportTotals?.cacheRead ?? 0) - datedCacheRead);
      const remCw = Math.max(0, (reportTotals?.cacheWrite ?? 0) - datedCacheWrite);
      const remReas = dailyEntries.length === 0 ? (reportTotals?.reasoning ?? 0) : 0;
      const remMsg = Math.max(0, (reportTotals?.messages ?? 0) - datedMessages);
      const remCost = Math.max(0, (reportTotals?.cost ?? 0) - datedCost);
      const hasResidual =
        remIn > RESIDUAL_EPS ||
        remOut > RESIDUAL_EPS ||
        remCr > RESIDUAL_EPS ||
        remCw > RESIDUAL_EPS ||
        remReas > RESIDUAL_EPS ||
        remMsg > RESIDUAL_EPS ||
        remCost > RESIDUAL_EPS;
      if (hasResidual) {
        const hostTokenDays = selectUncoveredHostDays(
          Object.entries(raw.dailyUsage)
            .filter(([d, tokens]) => !coveredDays.has(d) && num(tokens) > 0)
            .map(([d]) => d),
          gatewayDaySet,
        ).map((d) => [d, raw.dailyUsage![d]!] as const);
        if (hostTokenDays.length > 0) {
          const weights = hostTokenDays.map(([, tokens]) => num(tokens));
          const inParts = distributeByWeights(remIn, weights, 1);
          const outParts = distributeByWeights(remOut, weights, 1);
          const crParts = distributeByWeights(remCr, weights, 1);
          const cwParts = distributeByWeights(remCw, weights, 1);
          const reasParts = distributeByWeights(remReas, weights, 1);
          const msgParts = distributeByWeights(remMsg, weights, 1);
          const costParts = distributeByWeights(remCost, weights, COST_UNIT);
          for (let i = 0; i < hostTokenDays.length; i++) {
            const day = hostTokenDays[i]![0];
            const input = inParts[i]!;
            const output = outParts[i]!;
            const cacheRead = crParts[i]!;
            const cacheWrite = cwParts[i]!;
            const reasoning = reasParts[i]!;
            const messages = msgParts[i]!;
            const cost = costParts[i]!;
            if (input + output + cacheRead + cacheWrite + reasoning + messages + cost <= 0) continue;
            hostDayCount += 1;
            datedInput += input;
            datedOutput += output;
            datedCacheRead += cacheRead;
            datedCacheWrite += cacheWrite;
            datedReasoning += reasoning;
            datedMessages += messages;
            datedCost += cost;
            out.push({
              day,
              provider: providerId,
              identity: identityId,
              pool,
              app: -1,
              consumer: -1,
              model: -1,
              source: hostId,
              costKind: estimate,
              input,
              output,
              cacheRead,
              cacheWrite,
              reasoning,
              messages,
              cost,
            });
          }
        }
      }
    }

    // Undated legacy host usage: sources with no dailyTotals, or spliced rows whose report carries undated pre-coverage host totals.
    if (report) {
      const remIn = Math.max(0, (reportTotals?.input ?? 0) - datedInput);
      const remOut = Math.max(0, (reportTotals?.output ?? 0) - datedOutput);
      const remCr = Math.max(0, (reportTotals?.cacheRead ?? 0) - datedCacheRead);
      const remCw = Math.max(0, (reportTotals?.cacheWrite ?? 0) - datedCacheWrite);
      const remReas = dailyEntries.length === 0 ? Math.max(0, (reportTotals?.reasoning ?? 0) - datedReasoning) : 0;
      const remMsg = Math.max(0, (reportTotals?.messages ?? 0) - datedMessages);
      const remCost = Math.max(0, (reportTotals?.cost ?? 0) - datedCost);
      const hasResidual =
        dailyEntries.length === 0 && hostDayCount === 0
          ? hasReportTotals || reportEntries.length > 0
          : remIn > RESIDUAL_EPS ||
            remOut > RESIDUAL_EPS ||
            remCr > RESIDUAL_EPS ||
            remCw > RESIDUAL_EPS ||
            remReas > RESIDUAL_EPS ||
            remMsg > RESIDUAL_EPS ||
            remCost > RESIDUAL_EPS;

      if (hasResidual) {
        let emittedFromEntries = 0;
        if (hostDayCount === 0 && reportEntries.length > 0) {
          const mergedEntries = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; messages: number; cost: number }>();
          for (const e of reportEntries) {
            const model = reportableModelOrLabel(typeof e.model === "string" ? e.model : null);
            const have = mergedEntries.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
            have.input += num(e.input);
            have.output += num(e.output);
            have.cacheRead += num(e.cacheRead);
            have.cacheWrite += num(e.cacheWrite);
            have.reasoning += num(e.reasoning);
            have.messages += num(e.messageCount);
            have.cost += num(e.cost);
            mergedEntries.set(model, have);
          }
          for (const [model, e] of mergedEntries) {
            const gwModel = gwByModel.get(model);
            const input = Math.max(0, e.input - (gwModel?.input ?? 0));
            const output = Math.max(0, e.output - (gwModel?.output ?? 0));
            const cacheRead = Math.max(0, e.cacheRead - (gwModel?.cacheRead ?? 0));
            const cacheWrite = Math.max(0, e.cacheWrite - (gwModel?.cacheWrite ?? 0));
            const reasoning = dailyEntries.length === 0 ? e.reasoning : 0;
            const messages = Math.max(0, e.messages - (gwModel?.messages ?? 0));
            const cost = Math.max(0, e.cost - (gwModel?.cost ?? 0));
            if (input <= RESIDUAL_EPS && output <= RESIDUAL_EPS && cacheRead <= RESIDUAL_EPS && cacheWrite <= RESIDUAL_EPS && reasoning <= RESIDUAL_EPS && messages <= RESIDUAL_EPS && cost <= RESIDUAL_EPS) continue;
            emittedFromEntries += 1;
            out.push({
              day: null, provider: providerId, identity: identityId, pool, app: -1, consumer: -1, model: models.id(model), source: hostId, costKind: estimate,
              input, output, cacheRead, cacheWrite, reasoning, messages, cost,
            });
          }
        }
        if (emittedFromEntries === 0 && (remIn + remOut + remCr + remCw + remReas + remMsg + remCost > 0)) {
          out.push({
            day: null, provider: providerId, identity: identityId, pool, app: -1, consumer: -1, model: -1, source: hostId, costKind: estimate,
            input: remIn, output: remOut, cacheRead: remCr, cacheWrite: remCw, reasoning: remReas, messages: remMsg, cost: remCost,
          });
        }
      }
    }

    // Host rows with no model (dated days and the undated rest) take the per-model split of the report. The host has
    // per-model totals but no per-day model split, so each row is shared in proportion to the host share of each model.
    const split = splitHostRows(out, hostFrom, hostId, reportEntries, gwByModel, (m) => models.id(m));
    if (split) {
      out.length = hostFrom;
      for (const r of split) out.push(r);
    }
  }

  // Zero rows carry nothing: drop them (the gateway writes rows for refusals and probes with no usage).
  const rows = out.filter((r) => r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning + r.messages + r.cost !== 0);
  rows.sort(cmpRow);

  const maxRows = input.maxRows ?? MAX_SERIES_ROWS;
  const first = rows.find((r) => r.day !== null)?.day ?? undefined;
  const last = rows.findLast((r) => r.day !== null)?.day ?? undefined;
  let finalRows = rows;
  let segments: UsageSeriesSegment[] = first && last ? [{ from: first, to: last, grain: "day" }] : [];
  if (rows.length > maxRows && first && last) {
    const limit = addDays(now.toISOString().slice(0, 10), -(input.weekAfterDays ?? WEEK_AFTER_DAYS));
    // Fold as few old days as the cap needs: the oldest week start, up to `limit`, whose row count fits. Rows are sorted by day.
    const weekOf = new Map<string, string>();
    const wk = (day: string): string => { let w = weekOf.get(day); if (w === undefined) { w = weekStart(day); weekOf.set(day, w); } return w; };
    const candidates = [...new Set(rows.filter((r) => r.day !== null && r.day <= limit).map((r) => wk(r.day!)))].filter((d) => d < limit).sort().concat(limit);
    let cutoff = limit;
    const nUndated = rows.reduce((c, r) => c + (r.day === null ? 1 : 0), 0);
    const keys = new Set<string>();
    let ptr = nUndated;
    for (const c of candidates) {
      while (ptr < rows.length && rows[ptr]!.day! < c) {
        const r = rows[ptr]!;
        keys.add(`${wk(r.day!)}|${r.provider}|${r.identity}|${r.pool}|${r.app}|${r.consumer}|${r.model}|${r.source}|${r.costKind}`);
        ptr += 1;
      }
      if (nUndated + (rows.length - ptr) + keys.size <= maxRows) { cutoff = c; break; }
    }
    const undated: Row[] = [];
    const merged = new Map<string, Row>();
    const kept: Row[] = [];
    for (const r of rows) {
      if (r.day === null) { undated.push(r); continue; }
      if (r.day >= cutoff) { kept.push(r); continue; }
      const start = weekStart(r.day);
      const key = `${start}|${r.provider}|${r.identity}|${r.pool}|${r.app}|${r.consumer}|${r.model}|${r.source}|${r.costKind}`;
      const have = merged.get(key);
      if (!have) { merged.set(key, { ...r, day: start, week: true }); continue; }
      have.input += r.input; have.output += r.output; have.cacheRead += r.cacheRead; have.cacheWrite += r.cacheWrite;
      have.reasoning += r.reasoning; have.messages += r.messages; have.cost += r.cost;
    }
    const weekly = [...merged.values()].sort(cmpRow);
    if (weekly.length > 0) {
      finalRows = [...undated, ...weekly, ...kept];
      const dayFrom = kept[0]?.day ?? undefined;
      segments = [{ from: weekly[0]!.day!, to: weekly[weekly.length - 1]!.day!, grain: "week" }, ...(dayFrom ? [{ from: dayFrom, to: last, grain: "day" as const }] : [])];
    }
  }

  return {
    generatedAt: now.toISOString(),
    zone: input.zone,
    gatewayAppGrain: appGrain,
    dict: { provider: providers.list, identity: identities.list, pool: pools.list, app: apps.list, consumer: consumers.list, model: models.list, source: sources.list, costKind: costKinds.list },
    rows: finalRows,
    errors,
    segments,
  };
}

/** True when a week-grain row (start day) overlaps the range, or a day row lies in it. Undated rows never match a bounded range. */
function inRange(day: string | null, grain: SeriesGrain, from?: string, to?: string): boolean {
  if (day === null) return false;
  const end = grain === "week" ? addDays(day, 6) : day;
  return (from === undefined || end >= from) && (to === undefined || day <= to);
}

/** The columnar answer for a day range (both ends optional and inclusive). Dictionaries are cut to the names that rows use. */
export function sliceUsageSeries(cube: UsageSeriesCube, range: { from?: string; to?: string } = {}): UsageSeriesResponse {
  const { from: rangeFrom, to: rangeTo } = range;
  const picked = rangeFrom === undefined && rangeTo === undefined ? cube.rows : cube.rows.filter((r) => inRange(r.day, r.week ? "week" : "day", rangeFrom, rangeTo));
  const days: string[] = [];
  const dayIndex = new Map<string, number>();
  const columns: UsageSeriesColumns = { day: [], provider: [], identity: [], pool: [], app: [], consumer: [], model: [], source: [], costKind: [], input: [], output: [], cacheRead: [], cacheWrite: [], reasoning: [], messages: [], cost: [] };
  for (const r of picked) {
    if (r.day === null) {
      columns.day.push(-1);
    } else {
      let d = dayIndex.get(r.day);
      if (d === undefined) { d = days.length; days.push(r.day); dayIndex.set(r.day, d); }
      columns.day.push(d);
    }
    columns.provider.push(r.provider); columns.identity.push(r.identity); columns.pool.push(r.pool); columns.app.push(r.app); columns.consumer.push(r.consumer);
    columns.model.push(r.model); columns.source.push(r.source); columns.costKind.push(r.costKind);
    columns.input.push(r.input); columns.output.push(r.output); columns.cacheRead.push(r.cacheRead); columns.cacheWrite.push(r.cacheWrite);
    columns.reasoning.push(r.reasoning); columns.messages.push(r.messages); columns.cost.push(r.cost);
  }
  const first = days[0] ?? null;
  const last = days.length > 0 ? days[days.length - 1]! : null;
  const counterEvidence = SUBQ_COUNTER_EVIDENCE
    .filter((record) => inRange(record.day, "day", rangeFrom, rangeTo))
    .map((record) => {
      if (record.state !== "observed") return record;
      const rate = cube.counterInputRate;
      const estimate = rate === undefined
        ? estimateChatModelTokenCost(record.observedModel, record.observedUncachedInput, 0, 0, 0)
        : rate === null ? undefined : (record.observedUncachedInput * rate) / 1_000_000;
      return estimate === undefined ? record : { ...record, observedInputEstimateUsd: estimate };
    });
  return {
    generatedAt: cube.generatedAt,
    zone: cube.zone,
    dayRule: `A day is a calendar day (YYYY-MM-DD) in the zone ${cube.zone}, the zone the host usage view and the gateway day rows both use. A week-grain row carries the Monday of its week. An undated legacy host row has day -1 (null) and appears in all-time reads only.`,
    from: first,
    to: last,
    noModelLabel: NO_MODEL_LABEL,
    modelRule: "Host transcripts have per-model totals but no per-day model split. Each host row is shared across the models of its report, in proportion to their host totals and only on days inside the span of the model, so the day split of a model is an estimate and only the total of an identity is exact. A row with model null is host usage whose report names no model. The noModelLabel row is usage whose source named no real model. Clients keep it out of model filters.",
    appRule: "A row with app null has no app: host rows, and gateway rows when the admin does not answer a per-app day read (gatewayAppGrain is false).",
    costRule: "cost is an ESTIMATE (costKind estimate). Provider-reported real spend never enters this cube; read realCost from /api/usage.",
    gatewayAppGrain: cube.gatewayAppGrain,
    segments: cube.segments,
    rows: picked.length,
    dict: { day: days, ...cube.dict },
    columns,
    errors: cube.errors,
    ...(counterEvidence.length > 0 ? { counterEvidence } : {}),
  };
}

export interface EncodedSeries {
  body: Uint8Array;
  gzip: Uint8Array;
  etag: string;
}

const encodedByCube = new WeakMap<UsageSeriesCube, Map<string, EncodedSeries>>();

/** The JSON body, its gzip form and a strong ETag, kept per cube and range so a repeat request does no work. */
export function encodeUsageSeries(cube: UsageSeriesCube, range: { from?: string; to?: string } = {}): EncodedSeries {
  const { from, to } = range;
  const key = `${from ?? ""}|${to ?? ""}`;
  let cache = encodedByCube.get(cube);
  if (!cache) { cache = new Map(); encodedByCube.set(cube, cache); }
  const have = cache.get(key);
  if (have) return have;
  // The tag leaves out generatedAt, so a refresh that finds the same data keeps the tag and clients get a 304.
  const { generatedAt, ...rest } = sliceUsageSeries(cube, range);
  const restJson = JSON.stringify(rest);
  const body = new TextEncoder().encode(`{"generatedAt":${JSON.stringify(generatedAt)},${restJson.slice(1)}`);
  const entry: EncodedSeries = { body, gzip: gzipSync(body), etag: `"${createHash("sha256").update(restJson).digest("hex").slice(0, 32)}"` };
  // A handful of ranges per cube is plenty; the cube itself is replaced every refresh.
  if (cache.size >= 8) cache.clear();
  cache.set(key, entry);
  return entry;
}

/** True when an `If-None-Match` header names the tag (the weak form and a list are handled; `*` matches). */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((t) => {
    const tag = t.trim().replace(/^W\//, "");
    return tag === "*" || tag === etag;
  });
}
