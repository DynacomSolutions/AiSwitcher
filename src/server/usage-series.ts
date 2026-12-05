import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { consumerOf } from "../gateway/types.ts";
import type { GatewayModelUsageView, PoolMembership } from "../gateway/usage-view.ts";
import { isRemovedUsageProvider } from "../cli/usage/providers.ts";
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
 *    their host totals (an estimate; the totals per model and per provider stay exact). Model null stays only where
 *    the report names no model.
 *
 * No usage counts twice. The payload of `/api/usage` is already spliced by `spliceHostRowsWithGateway`: for one
 * provider and identity, days before the first gateway day come from the host, and days from the first gateway day on
 * come from the gateway only. The cube follows the same cut: a day that has gateway rows takes its rows from the
 * gateway, and every other day of the payload is a host row.
 */

/** The row count for all time above which days older than {@link WEEK_AFTER_DAYS} days go out at week grain. */
export const MAX_SERIES_ROWS = 200_000;
/** Days older than this many days are the ones that go to week grain when the row count passes the limit. */
export const WEEK_AFTER_DAYS = 180;

export type SeriesGrain = "day" | "week";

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
}

export interface BuildUsageSeriesInput {
  /** The `/api/usage` answer, already merged with the gateway ledger. */
  payload: unknown;
  /** The gateway view that the payload was merged with. Absent or unconfigured: host rows only. */
  gateway?: GatewayModelUsageView;
  /** Live pools by tool, to name the pool of an identity. */
  pools?: ReadonlyMap<string, readonly PoolMembership[]>;
  zone: string;
  now?: Date;
  maxRows?: number;
  weekAfterDays?: number;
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

/**
 * Shares the host rows without a model (`rows[from..]`, source host, model -1) across the models of the report entries.
 * The weight of a model is its report total minus what the gateway ledger already holds for it, per field. Each row is
 * split with cumulative rounding and the last model takes the rest, so a row and the sum of its parts are equal. A
 * field with no weight stays on the row under no model. Returns null when nothing changes.
 */
function splitHostRows(
  rows: Row[],
  from: number,
  hostId: number,
  entries: ReportEntryLike[],
  gwByModel: ReadonlyMap<string, Partial<ModelTotals>>,
  modelId: (name: string) => number,
): Row[] | null {
  const host = new Map<string, ModelTotals>();
  for (const e of entries) {
    const model = reportableModelOrLabel(typeof e.model === "string" ? e.model : null);
    const have = host.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
    have.input += num(e.input); have.output += num(e.output); have.cacheRead += num(e.cacheRead); have.cacheWrite += num(e.cacheWrite);
    have.reasoning += num(e.reasoning); have.messages += num(e.messageCount); have.cost += num(e.cost);
    host.set(model, have);
  }
  const names = [...host.keys()].sort();
  const weights = new Map<string, ModelTotals>();
  const sums: ModelTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
  for (const name of names) {
    const h = host.get(name)!;
    const g = gwByModel.get(name);
    const w = { ...h };
    for (const f of FIELDS) { w[f] = Math.max(0, h[f] - (g?.[f] ?? 0)); sums[f] += w[f]; }
    weights.set(name, w);
  }
  if (names.length === 0 || FIELDS.every((f) => sums[f] <= RESIDUAL_EPS)) return null;

  const result: Row[] = [];
  let changed = false;
  for (let i = from; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.source !== hostId || r.model !== -1) { result.push(r); continue; }
    changed = true;
    const left: Row = { ...r };
    const parts = new Map<string, Row>();
    for (const f of FIELDS) {
      if (sums[f] <= RESIDUAL_EPS) continue;
      const value = r[f];
      let prev = 0;
      let cum = 0;
      names.forEach((name, idx) => {
        cum += weights.get(name)![f] / sums[f];
        const upto = idx === names.length - 1 ? value : f === "cost" ? value * Math.min(1, cum) : Math.round(value * Math.min(1, cum));
        const part = upto - prev;
        prev = upto;
        if (part === 0) return;
        const row = parts.get(name) ?? { ...r, model: modelId(name), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messages: 0, cost: 0 };
        row[f] = part;
        parts.set(name, row);
      });
      left[f] = 0;
    }
    result.push(...parts.values(), left);
  }
  return changed ? result : null;
}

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
      if (isRemovedUsageProvider(row.provider) || noUsage.has(bucketKey(row))) continue;
      if (row.app !== undefined) appGrain = true;
      const identity = row.identity === NO_ACCOUNT_LEDGER_IDENTITY ? GATEWAY_NO_ACCOUNT_NAME : row.identity;
      const key = keyOf(PROVIDER_BY_TOOL[row.provider] ?? row.provider, identity);
      const days = gwRows.get(key) ?? new Map();
      days.set(row.day, [...(days.get(row.day) ?? []), { ...row, identity }]);
      gwRows.set(key, days);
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

    // Undated legacy host usage: sources with no dailyTotals, or spliced rows whose report carries undated pre-coverage host totals.
    if (report) {
      const remIn = Math.max(0, (reportTotals?.input ?? 0) - datedInput);
      const remOut = Math.max(0, (reportTotals?.output ?? 0) - datedOutput);
      const remCr = Math.max(0, (reportTotals?.cacheRead ?? 0) - datedCacheRead);
      const remCw = Math.max(0, (reportTotals?.cacheWrite ?? 0) - datedCacheWrite);
      const remReas = dailyEntries.length === 0 ? (reportTotals?.reasoning ?? 0) : 0;
      const remMsg = Math.max(0, (reportTotals?.messages ?? 0) - datedMessages);
      const remCost = Math.max(0, (reportTotals?.cost ?? 0) - datedCost);
      const hasResidual =
        dailyEntries.length === 0
          ? hasReportTotals || reportEntries.length > 0
          : remIn > RESIDUAL_EPS || remOut > RESIDUAL_EPS || remCr > RESIDUAL_EPS || remCw > RESIDUAL_EPS || remMsg > RESIDUAL_EPS || remCost > RESIDUAL_EPS;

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
    if (split) out.splice(hostFrom, out.length - hostFrom, ...split);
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
    const cutoff = addDays(now.toISOString().slice(0, 10), -(input.weekAfterDays ?? WEEK_AFTER_DAYS));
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
  return {
    generatedAt: cube.generatedAt,
    zone: cube.zone,
    dayRule: `A day is a calendar day (YYYY-MM-DD) in the zone ${cube.zone}, the zone the host usage view and the gateway day rows both use. A week-grain row carries the Monday of its week. An undated legacy host row has day -1 (null) and appears in all-time reads only.`,
    from: first,
    to: last,
    noModelLabel: NO_MODEL_LABEL,
    modelRule: "Host transcripts have per-model totals but no per-day model split. Each host row is shared across the models of its report in proportion to their host totals, so the total of a model is exact and its day split is an estimate. A row with model null is host usage whose report names no model. The noModelLabel row is usage whose source named no real model. Clients keep it out of model filters.",
    appRule: "A row with app null has no app: host rows, and gateway rows when the admin does not answer a per-app day read (gatewayAppGrain is false).",
    costRule: "cost is an ESTIMATE (costKind estimate). Provider-reported real spend never enters this cube; read realCost from /api/usage.",
    gatewayAppGrain: cube.gatewayAppGrain,
    segments: cube.segments,
    rows: picked.length,
    dict: { day: days, ...cube.dict },
    columns,
    errors: cube.errors,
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
