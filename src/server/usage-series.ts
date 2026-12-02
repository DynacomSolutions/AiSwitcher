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
 *    totals but no per-day model split, so those rows keep model null. Nothing is split by guess.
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

/**
 * A fact about a source that is not a failure. `no-day-split`: the source has totals but no per-day split (a design limit),
 * so its usage is in `/api/usage` and not in the day series.
 */
export interface UsageSeriesNotice {
  kind: "no-day-split";
  source: "gateway" | "host";
  provider: string;
  identity: string;
  message: string;
}

export interface UsageSeriesSegment {
  /** First and last bucket start in this segment ("YYYY-MM-DD"). */
  from: string;
  to: string;
  grain: SeriesGrain;
}

/** Name dictionaries. Name columns hold an index into the matching list; -1 means null (`pool`, `app`, `consumer`, `model`). */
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
  /** Real failures only: a failed read or a scan still pending. Never a source with no per-day split. */
  errors: UsageSeriesError[];
  /** Sources that are not in the day series by design (see {@link UsageSeriesNotice}). Not errors. */
  notices: UsageSeriesNotice[];
}

/** One cube row with name indexes, the shape the builder works on. */
interface Row {
  day: string;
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
  notices: UsageSeriesNotice[];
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

interface ResultLike {
  provider?: unknown;
  identity?: { name?: unknown };
  dailyTotals?: Record<string, number[]>;
  report?: { totalInput?: number; totalOutput?: number; totalCacheRead?: number; totalCacheWrite?: number };
  error?: unknown;
  pending?: unknown;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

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
  const notices: UsageSeriesNotice[] = [];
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
    const hasTokens = num(raw.report?.totalInput) + num(raw.report?.totalOutput) + num(raw.report?.totalCacheRead) + num(raw.report?.totalCacheWrite) > 0;
    if (!totals || Object.keys(totals).length === 0) {
      if (hasTokens) notices.push({ kind: "no-day-split", source: "host", provider, identity: name, message: "no per-day split for this source; its usage is not in the day series" });
      continue;
    }
    const pool = pools.id(poolOf(input.pools, provider, name));
    const providerId = providers.id(provider);
    const identityId = identities.id(name);
    const gatewayDays = gwRows.get(keyOf(provider, name));
    for (const [day, v] of Object.entries(totals)) {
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
        }
        out.push(...merged.values());
      } else {
        out.push({
          day, provider: providerId, identity: identityId, pool, app: -1, consumer: -1, model: -1, source: hostId, costKind: estimate,
          input: num(v[0]), output: num(v[1]), cacheRead: num(v[2]), cacheWrite: num(v[3]), reasoning: 0, messages: num(v[4]), cost: num(v[5]),
        });
      }
    }
  }

  // Zero rows carry nothing: drop them (the gateway writes rows for refusals and probes with no usage).
  const rows = out.filter((r) => r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning + r.messages + r.cost !== 0);
  rows.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.provider - b.provider || a.identity - b.identity || a.app - b.app || a.model - b.model));

  const maxRows = input.maxRows ?? MAX_SERIES_ROWS;
  const first = rows[0]?.day;
  const last = rows[rows.length - 1]?.day;
  let finalRows = rows;
  let segments: UsageSeriesSegment[] = first && last ? [{ from: first, to: last, grain: "day" }] : [];
  if (rows.length > maxRows && first && last) {
    const cutoff = addDays(now.toISOString().slice(0, 10), -(input.weekAfterDays ?? WEEK_AFTER_DAYS));
    const merged = new Map<string, Row>();
    const kept: Row[] = [];
    for (const r of rows) {
      if (r.day >= cutoff) { kept.push(r); continue; }
      const start = weekStart(r.day);
      const key = `${start}|${r.provider}|${r.identity}|${r.pool}|${r.app}|${r.consumer}|${r.model}|${r.source}|${r.costKind}`;
      const have = merged.get(key);
      if (!have) { merged.set(key, { ...r, day: start, week: true }); continue; }
      have.input += r.input; have.output += r.output; have.cacheRead += r.cacheRead; have.cacheWrite += r.cacheWrite;
      have.reasoning += r.reasoning; have.messages += r.messages; have.cost += r.cost;
    }
    const weekly = [...merged.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.provider - b.provider || a.identity - b.identity || a.app - b.app || a.model - b.model));
    if (weekly.length > 0) {
      finalRows = [...weekly, ...kept];
      const dayFrom = kept[0]?.day;
      segments = [{ from: weekly[0]!.day, to: weekly[weekly.length - 1]!.day, grain: "week" }, ...(dayFrom ? [{ from: dayFrom, to: last, grain: "day" as const }] : [])];
    }
  }

  return {
    generatedAt: now.toISOString(),
    zone: input.zone,
    gatewayAppGrain: appGrain,
    dict: { provider: providers.list, identity: identities.list, pool: pools.list, app: apps.list, consumer: consumers.list, model: models.list, source: sources.list, costKind: costKinds.list },
    rows: finalRows,
    errors,
    notices,
    segments,
  };
}

/** True when a week-grain row (start day) overlaps the range, or a day row lies in it. */
function inRange(day: string, grain: SeriesGrain, from?: string, to?: string): boolean {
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
    let d = dayIndex.get(r.day);
    if (d === undefined) { d = days.length; days.push(r.day); dayIndex.set(r.day, d); }
    columns.day.push(d);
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
    dayRule: `A day is a calendar day (YYYY-MM-DD) in the zone ${cube.zone}, the zone the host usage view and the gateway day rows both use. A week-grain row carries the Monday of its week.`,
    from: first,
    to: last,
    noModelLabel: NO_MODEL_LABEL,
    modelRule: "A row with model null comes from a source with no per-day model split (host transcripts). The noModelLabel row is usage whose source named no real model. Clients keep it out of model filters.",
    appRule: "A row with app null has no app: host rows, and gateway rows when the admin does not answer a per-app day read (gatewayAppGrain is false).",
    costRule: "cost is an ESTIMATE (costKind estimate). Provider-reported real spend never enters this cube; read realCost from /api/usage.",
    gatewayAppGrain: cube.gatewayAppGrain,
    segments: cube.segments,
    rows: picked.length,
    dict: { day: days, ...cube.dict },
    columns,
    errors: cube.errors,
    notices: cube.notices,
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
