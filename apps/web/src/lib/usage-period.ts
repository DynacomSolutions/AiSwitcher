import { formatDateMs } from "./format";
import type { TokscaleReport, UsageResult } from "../types/api";

export type SinceDays = 7 | 30 | 90 | 0;

export interface UsageDayRange {
  from?: string;
  to?: string;
}

export function addDay(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** Both dates are inclusive. Today is the calendar day in the console zone. */
export function periodRange(since: SinceDays, today: string): UsageDayRange {
  return since === 0 ? {} : { from: addDay(today, 1 - since), to: today };
}

export function withinRange(dateKey: string, { from, to }: UsageDayRange): boolean {
  return (from === undefined || dateKey >= from) && (to === undefined || dateKey <= to);
}

/** Human label for a period, used in card and column headings. */
export function periodLabel(since: SinceDays): string {
  return since === 0 ? "all time" : `last ${since} days`;
}

function reportFromDays(result: UsageResult, range: UsageDayRange): TokscaleReport {
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, messages = 0, cost = 0;
  for (const [day, v] of Object.entries(result.dailyTotals ?? {})) {
    if (!withinRange(day, range)) continue;
    input += v[0]; output += v[1]; cacheRead += v[2]; cacheWrite += v[3]; messages += v[4]; cost += v[5];
  }
  return { entries: [], totalInput: input, totalOutput: output, totalCacheRead: cacheRead, totalCacheWrite: cacheWrite, totalMessages: messages, totalCost: cost };
}

export interface PeriodRows {
  rows: UsageResult[];
  /** Series with a report but no exact per-day figures: they only count under "All time". */
  withoutHistory: number;
}

/** Restrict every series to the selected period by summing its exact per-day
 * figures. "All time" returns the reports untouched, so totals equal the CLI's
 * TOTAL row exactly. Nothing is estimated: a series whose source cannot split
 * by day is left out of a period view and counted in `withoutHistory`. */
export function applyPeriod(results: UsageResult[], range: UsageDayRange): PeriodRows {
  if (range.from === undefined && range.to === undefined) return { rows: results, withoutHistory: 0 };
  const rows: UsageResult[] = [];
  let withoutHistory = 0;
  for (const result of results) {
    if (!result.report) {
      rows.push(result);
      continue;
    }
    if (!result.dailyTotals || Object.keys(result.dailyTotals).length === 0) {
      withoutHistory += 1;
      continue;
    }
    const report = reportFromDays(result, range);
    if (report.totalMessages === 0 && report.totalCost === 0 && report.totalInput === 0 && report.totalCacheRead === 0 && report.totalCacheWrite === 0 && report.totalOutput === 0) continue;
    rows.push({ ...result, report });
  }
  return { rows, withoutHistory };
}

export type Granularity = "day" | "week" | "month";

export interface Bucket {
  [key: string]: string | number;
  date: string;
}

function parseDay(dateKey: string): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1);
}

/** Full "YYYY-MM-DD" key of the bucket a day belongs to: the day itself, its
 * Monday, or the first of its month. Always a day key, so bucket keys and the
 * dense axis built from them compare equal. */
export function bucketKey(dateKey: string, granularity: Granularity): string {
  if (granularity === "day") return dateKey;
  const date = parseDay(dateKey);
  if (Number.isNaN(date.getTime())) return dateKey;
  if (granularity === "month") return `${dateKey.slice(0, 7)}-01`;
  const sinceMonday = (date.getDay() + 6) % 7;
  return formatDateMs(new Date(date.getFullYear(), date.getMonth(), date.getDate() - sinceMonday).getTime());
}

/** What the usage chart plots: tokens (input, cache write and output) or estimated cost in USD. */
export type ChartMetric = "tokens" | "cost";

/** One series' per-day values for the metric. Tokens come from `dailyUsage`;
 * cost is the estimated USD column of the exact per-day totals, the same
 * figures the period cost card sums. */
function dailySeries(result: UsageResult, metric: ChartMetric): [string, number][] {
  if (metric === "tokens") return Object.entries(result.dailyUsage ?? {});
  return Object.entries(result.dailyTotals ?? {}).map(([day, v]) => [day, v[5]]);
}

/** Providers with in-period tokens (or cost), biggest first. */
export function providersByTokens(results: UsageResult[], since: SinceDays, nowMs: number = Date.now(), metric: ChartMetric = "tokens"): string[] {
  const totals = new Map<string, number>();
  const range = periodRange(since, formatDateMs(nowMs));
  for (const result of results) {
    for (const [date, value] of dailySeries(result, metric)) {
      if (!withinRange(date, range) || !Number.isFinite(value)) continue;
      totals.set(result.provider, (totals.get(result.provider) ?? 0) + value);
    }
  }
  return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([provider]) => provider);
}

/** Per-bucket totals of the metric (tokens by default, or estimated cost)
 * stacked by provider: one key per real provider, no top-N cut and no
 * "other" key. Buckets are
 * padded with zeros between the first and last active bucket, and a partial
 * first or last week or month is included in full for the days inside the
 * period. */
export function buildBuckets(
  results: UsageResult[],
  granularity: Granularity,
  since: SinceDays,
  nowMs: number = Date.now(),
  metric: ChartMetric = "tokens",
): Bucket[] {
  const perProvider = new Map<string, Map<string, number>>();
  const totals = new Map<string, number>();
  const range = periodRange(since, formatDateMs(nowMs));
  for (const result of results) {
    for (const [date, value] of dailySeries(result, metric)) {
      if (!withinRange(date, range) || !Number.isFinite(value)) continue;
      const key = bucketKey(date, granularity);
      let series = perProvider.get(result.provider);
      if (!series) perProvider.set(result.provider, (series = new Map()));
      series.set(key, (series.get(key) ?? 0) + value);
      totals.set(key, (totals.get(key) ?? 0) + value);
    }
  }
  if (totals.size === 0) return [];
  const keys = [...totals.keys()].sort();

  const dense: string[] = [];
  const cursor = parseDay(keys[0]!);
  const last = parseDay(keys[keys.length - 1]!);
  while (cursor <= last && dense.length < 800) {
    dense.push(formatDateMs(cursor.getTime()));
    if (granularity === "month") cursor.setMonth(cursor.getMonth() + 1);
    else cursor.setDate(cursor.getDate() + (granularity === "week" ? 7 : 1));
  }

  return dense.map((date) => {
    const bucket: Bucket = { date };
    for (const [provider, series] of perProvider) bucket[provider] = series.get(date) ?? 0;
    return bucket;
  });
}
