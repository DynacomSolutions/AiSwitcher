import type { SQL } from "bun";
import { disableUnsafeHypertableOptimisations } from "./hypertable-guards-pg.ts";
import { HISTORICAL_INGEST_APP } from "./historical-ingest.ts";
import type { GatewayProvider, ToolsDailyFilter, ToolsDailyRow, ToolsDailyView, ToolsRevision } from "./types.ts";
import { addDays, attributeShapes, capNewestDays, dayInZone, parseToolNames, TOOLS_DAILY_MAX_ROWS, type ToolShape } from "./tools-rollup.ts";

export { dayInZone, TOOLS_DAILY_MAX_ROWS };

/**
 * The pod-side daily tool rollup. The gateway leader calls `rollupToolsDaily` on a timer (serve.ts); the function is
 * idempotent and safe on every replica. It recomputes whole days from the raw ledger and replaces their rows in one
 * transaction, so a re-run, a second replica or a catch-up after downtime gives the same rows.
 *  - Rows and state are keyed by ZONE. A new day zone is built next to the old one. Reads serve the configured zone once it is
 *    complete, else the newest complete zone, so history never looks empty. When the new zone is complete the other zones go.
 *  - First run for a zone: starts at the first ledger day. Later runs start at the stored `rolled_through`, or `trailDays` before
 *    today when that is earlier (default 1: today and yesterday; the hourly pass uses 3 for late rows).
 *  - Catch-up: at most `maxChunks` chunks (default 2) of `chunkDays` days per call; the next call continues from `rolled_through`.
 *    Two chunks of 7 days per call, and a new call 30 s later while behind: about 28 days of history a minute, so 365 days take
 *    about 13 minutes and 90 days about 3.
 *  - Every chunk sets `statement_timeout` and `lock_timeout`, so a slow ledger read or a lock wait ends the call and the next tick retries.
 * A late row older than the trailing window is not seen until that day is recomputed (`rollupToolsDaily` with `from`).
 */

export const TOOLS_ROLLUP_TRAIL_DAYS = 1;
export const TOOLS_ROLLUP_WIDE_TRAIL_DAYS = 3;
export const TOOLS_ROLLUP_CHUNK_DAYS = 7;
export const TOOLS_ROLLUP_MAX_CHUNKS = 2;
export const TOOLS_ROLLUP_STATEMENT_TIMEOUT_MS = 60_000;
export const TOOLS_ROLLUP_LOCK_TIMEOUT_MS = 5_000;
/** Arbitrary constant key that serialises rollup runs across replicas. */
export const TOOLS_ROLLUP_LOCK_KEY = 7_410_131;

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

export interface RollupToolsOptions {
  zone: string;
  now?: Date;
  chunkDays?: number;
  maxChunks?: number;
  trailDays?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Recompute from this day (inclusive), whatever the stored position is. Repairs a late row older than the trailing window. */
  from?: string;
}

export type RollupToolsArgs = Omit<RollupToolsOptions, "zone">;

export interface RollupToolsResult {
  /** Chunks written by this call. */
  chunks: number;
  /** First day not yet rolled up after this call. */
  rolledThrough: string | null;
  /** True when the call stopped at `maxChunks` before reaching today. */
  behind: boolean;
  /** True when another replica held the rollup lock and this call did nothing. */
  skipped: boolean;
}

const num = (v: unknown): number => Number(v ?? 0);

/** Shapes of the ledger rows in [fromDay, toDay) in the zone, grouped so the names are expanded once per shape. */
async function readShapes(tx: SQL, zone: string, fromDay: string, toDay: string): Promise<{ shapes: ToolShape[]; toolDay: string | null }> {
  const rows = (await tx.unsafe(
    `SELECT to_char(ts AT TIME ZONE $1::text, 'YYYY-MM-DD') AS day, (status = 'ok') AS ok, app, provider, identity, model, tool_calls, tool_names,
       COUNT(*) AS requests,
       COALESCE(SUM(tool_errors), 0) AS tool_errors,
       COALESCE(SUM(input_tokens), 0) AS input_tokens,
       COALESCE(SUM(output_tokens), 0) AS output_tokens,
       COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
       COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
       COALESCE(SUM(est_cost_usd), 0) AS cost_known,
       COALESCE(SUM(input_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_input,
       COALESCE(SUM(output_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_output,
       COALESCE(SUM(cache_read_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_read,
       COALESCE(SUM(cache_write_tokens) FILTER (WHERE est_cost_usd IS NULL), 0) AS n_cache_write,
       COUNT(*) FILTER (WHERE est_cost_usd IS NULL) AS n_requests,
       to_char(MIN(ts) FILTER (WHERE tool_calls IS NOT NULL) AT TIME ZONE $1::text, 'YYYY-MM-DD') AS tool_day
     FROM gateway_usage
     WHERE ts >= ($2::date)::timestamp AT TIME ZONE $1::text AND ts < ($3::date)::timestamp AT TIME ZONE $1::text
       AND app <> '${HISTORICAL_INGEST_APP}'
     GROUP BY 1, (status = 'ok'), app, provider, identity, model, tool_calls, tool_names`,
    [zone, fromDay, toDay],
  )) as Record<string, unknown>[];
  let toolDay: string | null = null;
  const shapes = rows.map((r): ToolShape => {
    const td = r.tool_day === null || r.tool_day === undefined ? null : String(r.tool_day);
    if (td !== null && (toolDay === null || td < toolDay)) toolDay = td;
    return {
      day: String(r.day),
      app: String(r.app),
      provider: String(r.provider) as GatewayProvider,
      identity: String(r.identity),
      model: r.model === null || r.model === undefined ? null : String(r.model),
      toolCalls: r.tool_calls === null || r.tool_calls === undefined ? null : num(r.tool_calls),
      toolNames: parseToolNames(r.tool_names),
      toolErrors: num(r.tool_errors),
      requests: num(r.requests),
      ok: r.ok === true,
      inputTokens: num(r.input_tokens),
      outputTokens: num(r.output_tokens),
      cacheReadTokens: num(r.cache_read_tokens),
      cacheWriteTokens: num(r.cache_write_tokens),
      costKnown: num(r.cost_known),
      nullInput: num(r.n_input),
      nullOutput: num(r.n_output),
      nullCacheRead: num(r.n_cache_read),
      nullCacheWrite: num(r.n_cache_write),
      nullRequests: num(r.n_requests),
    };
  });
  return { shapes, toolDay };
}

/** Writes the rows of the chunk [fromDay, toDay) for one zone and moves its position, in one transaction. False when another replica holds the lock. */
async function writeChunk(sql: SQL, zone: string, fromDay: string, toDay: string, statementMs: number, lockMs: number): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    // Disable PostgreSQL LLVM JIT and TimescaleDB vectorized/pushdown compressed-chunk scans (PG17 SIGSEGV guard).
    await disableUnsafeHypertableOptimisations(tx as unknown as SQL);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${TOOLS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return false;
    // The row of THIS zone only: another zone's rows and state are never touched, so two runners of different zones cannot overwrite each other.
    await tx`SELECT zone FROM gateway_usage_tools_state WHERE zone = ${zone} FOR UPDATE`;
    const { shapes, toolDay } = await readShapes(tx as unknown as SQL, zone, fromDay, toDay);
    const rows = attributeShapes(shapes);
    await tx`DELETE FROM gateway_usage_tools_daily WHERE zone = ${zone} AND day >= ${fromDay}::date AND day < ${toDay}::date`;
    for (let i = 0; i < rows.length; i += 500) {
      const values = rows.slice(i, i + 500).map((r) => ({
        zone, day: r.day, app: r.app, provider: r.provider, identity: r.identity, model: r.model ?? "", kind: r.kind, name: r.name,
        requests: r.requests, tool_calls: r.toolCalls, tool_errors: r.toolErrors, input_tokens: r.inputTokens, output_tokens: r.outputTokens,
        cache_read_tokens: r.cacheReadTokens, cache_write_tokens: r.cacheWriteTokens, est_cost_usd: r.estCostUsd,
      }));
      await tx`INSERT INTO gateway_usage_tools_daily ${tx(values)}`;
    }
    await tx`
      INSERT INTO gateway_usage_tools_state (zone, rolled_through, tool_data_from)
      VALUES (${zone}, ${toDay}::date, ${toolDay}::date)
      ON CONFLICT (zone) DO UPDATE SET
        rolled_through = greatest(gateway_usage_tools_state.rolled_through, EXCLUDED.rolled_through),
        tool_data_from = CASE
          WHEN gateway_usage_tools_state.tool_data_from IS NULL THEN EXCLUDED.tool_data_from
          WHEN EXCLUDED.tool_data_from IS NULL THEN gateway_usage_tools_state.tool_data_from
          ELSE least(gateway_usage_tools_state.tool_data_from, EXCLUDED.tool_data_from) END,
        updated_at = now()`;
    return true;
  });
}

/**
 * Marks the zone complete and removes the zones nobody writes any more. Until it runs, the old zone stays served.
 * False when another replica held the rollup lock: the zone is then NOT complete and the caller must say so, so it tries again.
 */
async function completeZone(sql: SQL, zone: string, statementMs: number, lockMs: number): Promise<boolean> {
  return await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    const got = await tx`SELECT pg_try_advisory_xact_lock(${TOOLS_ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return false;
    await tx`UPDATE gateway_usage_tools_state SET complete = true WHERE zone = ${zone}`;
    // Another zone goes only when nobody has written it for an hour. A replica of the old zone (a rolling deploy) keeps its rows
    // until it stops, so two replicas with different zones never delete each other's rows in a loop.
    await tx`DELETE FROM gateway_usage_tools_daily d WHERE d.zone <> ${zone} AND NOT EXISTS (SELECT 1 FROM gateway_usage_tools_state s WHERE s.zone = d.zone AND s.updated_at > now() - interval '1 hour')`;
    await tx`DELETE FROM gateway_usage_tools_state WHERE zone <> ${zone} AND updated_at <= now() - interval '1 hour'`;
    return true;
  });
}

/** One rollup pass. See the module comment. Throws on a database error; the caller logs it and tries again on its next tick. */
export async function rollupToolsDaily(sql: SQL, opts: RollupToolsOptions): Promise<RollupToolsResult> {
  const { zone } = opts;
  const now = opts.now ?? new Date();
  const chunkDays = Math.max(1, opts.chunkDays ?? TOOLS_ROLLUP_CHUNK_DAYS);
  const maxChunks = Math.max(1, opts.maxChunks ?? TOOLS_ROLLUP_MAX_CHUNKS);
  const trail = Math.max(0, opts.trailDays ?? TOOLS_ROLLUP_TRAIL_DAYS);
  const statementMs = opts.statementTimeoutMs ?? TOOLS_ROLLUP_STATEMENT_TIMEOUT_MS;
  const lockMs = opts.lockTimeoutMs ?? TOOLS_ROLLUP_LOCK_TIMEOUT_MS;
  if (opts.from !== undefined && !DAY.test(opts.from)) throw new Error("from must be YYYY-MM-DD");
  const today = dayInZone(now, zone);
  const end = addDays(today, 1);

  const state = (await sql`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through FROM gateway_usage_tools_state WHERE zone = ${zone}`)[0] as { rolled_through: string } | undefined;
  let start: string;
  if (state === undefined) {
    const first = (await sql`SELECT to_char(min(ts) AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day FROM gateway_usage`)[0] as { day: string | null } | undefined;
    if (!first?.day) return { chunks: 0, rolledThrough: null, behind: false, skipped: false };
    start = first.day;
  } else {
    const trailing = addDays(today, -trail);
    start = state.rolled_through < trailing ? state.rolled_through : trailing;
  }
  if (opts.from !== undefined && opts.from < start) start = opts.from;

  let chunks = 0;
  let cursor = start;
  while (cursor < end) {
    if (chunks >= maxChunks) return { chunks, rolledThrough: cursor, behind: true, skipped: false };
    const next = addDays(cursor, chunkDays) < end ? addDays(cursor, chunkDays) : end;
    const written = await writeChunk(sql, zone, cursor, next, statementMs, lockMs);
    if (!written) return { chunks, rolledThrough: cursor, behind: false, skipped: true };
    chunks += 1;
    cursor = next;
  }
  // A lock held by another replica leaves the zone incomplete. Report it as skipped, never as finished.
  if (!(await completeZone(sql, zone, statementMs, lockMs))) return { chunks, rolledThrough: end, behind: false, skipped: true };
  return { chunks, rolledThrough: end, behind: false, skipped: false };
}

interface ServedState { zone: string; rolled_through: string; tool_data_from: string | null; complete: boolean; updated_at: unknown }

/** The state row to serve: the configured zone when complete, else the newest complete zone, else the configured zone, else any. */
async function servedState(sql: SQL, zone: string): Promise<ServedState | undefined> {
  return (await sql`
    SELECT zone, to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through, to_char(tool_data_from, 'YYYY-MM-DD') AS tool_data_from, complete, updated_at
    FROM gateway_usage_tools_state
    ORDER BY (complete AND zone = ${zone}) DESC, complete DESC, (zone = ${zone}) DESC, updated_at DESC
    LIMIT 1`)[0] as ServedState | undefined;
}

const revisionOf = (st: ServedState): ToolsRevision => ({
  zone: st.zone,
  rolledThrough: st.rolled_through,
  toolDataFrom: st.tool_data_from,
  backfilled: st.complete === true,
  updatedAt: st.updated_at instanceof Date ? st.updated_at.toISOString() : new Date(String(st.updated_at)).toISOString(),
});

/** One row read: the revision of the served rollup. Undefined when the rollup has never run. */
export async function readToolsRevision(sql: SQL, zone: string): Promise<ToolsRevision | undefined> {
  const st = await servedState(sql, zone);
  return st ? revisionOf(st) : undefined;
}

/**
 * Reads the rollup rows of the served zone. Apps are summed unless `filter.byApp`. At most `maxRows` rows: the NEWEST days are kept
 * (`truncatedBefore` names the oldest kept day), and rows come back oldest day first. Undefined when the rollup has never run.
 */
export async function readToolsDaily(sql: SQL, filter: ToolsDailyFilter, zone: string, maxRows = TOOLS_DAILY_MAX_ROWS): Promise<ToolsDailyView | undefined> {
  const st = await servedState(sql, zone);
  if (!st) return undefined;
  const byApp = filter.byApp === true;
  const appCol = byApp ? "t.app" : "''::text";
  const groupApp = byApp ? "t.app, " : "";
  const orderApp = byApp ? "t.app, " : "";
  const found = (await sql.unsafe(
    `SELECT to_char(t.day, 'YYYY-MM-DD') AS day, ${appCol} AS app, t.provider, t.identity, t.model, t.kind, t.name,
       SUM(t.requests) AS requests, SUM(t.tool_calls) AS tool_calls, SUM(t.tool_errors) AS tool_errors,
       SUM(t.input_tokens) AS input_tokens, SUM(t.output_tokens) AS output_tokens, SUM(t.cache_read_tokens) AS cache_read_tokens,
       SUM(t.cache_write_tokens) AS cache_write_tokens, SUM(t.est_cost_usd) AS est_cost_usd
     FROM gateway_usage_tools_daily t
     WHERE t.zone = $1::text AND ($2::date IS NULL OR t.day >= $2::date) AND ($3::date IS NULL OR t.day <= $3::date)
       AND ($4::text IS NULL OR t.app = $4::text) AND ($5::text IS NULL OR t.provider = $5::text) AND ($6::text IS NULL OR t.identity = $6::text)
     GROUP BY t.day, ${groupApp}t.provider, t.identity, t.model, t.kind, t.name
     ORDER BY t.day DESC, t.provider, t.identity, ${orderApp}t.model, t.kind, t.name
     LIMIT ${maxRows + 1}`,
    [st.zone, filter.from ?? null, filter.to ?? null, filter.app ?? null, filter.provider ?? null, filter.identity ?? null],
  )) as Record<string, unknown>[];
  const capped = capNewestDays(found as Array<Record<string, unknown> & { day: string }>, maxRows);
  return {
    ...revisionOf(st),
    truncated: capped.truncatedBefore !== null,
    truncatedBefore: capped.truncatedBefore,
    rows: capped.rows.reverse().map((r): ToolsDailyRow => ({
      day: String(r.day), app: String(r.app), provider: String(r.provider), identity: String(r.identity),
      model: r.model === "" || r.model === null ? null : String(r.model), kind: String(r.kind), name: String(r.name),
      requests: num(r.requests), toolCalls: num(r.tool_calls), toolErrors: num(r.tool_errors),
      inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens), cacheReadTokens: num(r.cache_read_tokens),
      cacheWriteTokens: num(r.cache_write_tokens), estCostUsd: num(r.est_cost_usd),
    })),
  };
}
