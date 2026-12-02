import type { SQL } from "bun";
import type { GatewayProvider, ToolsDailyFilter, ToolsDailyRow, ToolsDailyView } from "./types.ts";
import { attributeShapes, parseToolNames, type ToolShape } from "./tools-rollup.ts";

/**
 * The pod-side daily tool rollup. The gateway leader calls `rollupToolsDaily` on a timer (serve.ts); the function is
 * idempotent and safe on every replica. It recomputes whole days from the raw ledger and replaces their rows in one
 * transaction, so a re-run, a second replica or a catch-up after downtime gives the same rows.
 *  - First run: starts at the first ledger day. Later runs start at the stored `rolled_through`, or `TRAIL_DAYS` before today when
 *    that is later, so a late row (a replayed ledger batch) in the last days is picked up.
 *  - Catch-up: at most `maxChunks` chunks of `chunkDays` days per call; the next call continues from `rolled_through`.
 *  - A changed zone clears the rollup and rebuilds it.
 * A late row older than the trailing window is not seen until that day is recomputed (`rollupToolsDaily` with `from`).
 */

export const TOOLS_ROLLUP_TRAIL_DAYS = 3;
export const TOOLS_ROLLUP_CHUNK_DAYS = 7;
export const TOOLS_ROLLUP_MAX_CHUNKS = 20;
/** Most rows one read returns. */
export const TOOLS_DAILY_MAX_ROWS = 200_000;
/** Arbitrary constant key that serialises rollup runs across replicas. */
const ROLLUP_LOCK_KEY = 7_410_131;

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

/** The "YYYY-MM-DD" day of an instant in an IANA zone. */
export function dayInZone(at: Date, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface RollupToolsOptions {
  zone: string;
  now?: Date;
  chunkDays?: number;
  maxChunks?: number;
  trailDays?: number;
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
    `SELECT to_char(ts AT TIME ZONE $1::text, 'YYYY-MM-DD') AS day, app, provider, identity, model, tool_calls, tool_names,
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
     GROUP BY 1, app, provider, identity, model, tool_calls, tool_names`,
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

/** Writes the rows of the chunk [fromDay, toDay) and moves the position, in one transaction. */
async function writeChunk(sql: SQL, zone: string, fromDay: string, toDay: string): Promise<boolean> {
  return await sql.begin(async (tx) => {
    const got = await tx`SELECT pg_try_advisory_xact_lock(${ROLLUP_LOCK_KEY}) AS got`;
    if (got[0]?.got !== true) return false;
    const { shapes, toolDay } = await readShapes(tx as unknown as SQL, zone, fromDay, toDay);
    const rows = attributeShapes(shapes);
    await tx`DELETE FROM gateway_usage_tools_daily WHERE day >= ${fromDay}::date AND day < ${toDay}::date`;
    for (let i = 0; i < rows.length; i += 500) {
      const values = rows.slice(i, i + 500).map((r) => ({
        day: r.day, app: r.app, provider: r.provider, identity: r.identity, model: r.model ?? "", kind: r.kind, name: r.name,
        requests: r.requests, tool_calls: r.toolCalls, tool_errors: r.toolErrors, input_tokens: r.inputTokens, output_tokens: r.outputTokens,
        cache_read_tokens: r.cacheReadTokens, cache_write_tokens: r.cacheWriteTokens, est_cost_usd: r.estCostUsd,
      }));
      await tx`INSERT INTO gateway_usage_tools_daily ${tx(values)}`;
    }
    await tx`
      INSERT INTO gateway_usage_tools_state (id, zone, rolled_through, tool_data_from)
      VALUES (1, ${zone}, ${toDay}::date, ${toolDay}::date)
      ON CONFLICT (id) DO UPDATE SET
        zone = EXCLUDED.zone,
        rolled_through = greatest(gateway_usage_tools_state.rolled_through, EXCLUDED.rolled_through),
        tool_data_from = CASE
          WHEN gateway_usage_tools_state.tool_data_from IS NULL THEN EXCLUDED.tool_data_from
          WHEN EXCLUDED.tool_data_from IS NULL THEN gateway_usage_tools_state.tool_data_from
          ELSE least(gateway_usage_tools_state.tool_data_from, EXCLUDED.tool_data_from) END,
        updated_at = now()`;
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
  if (opts.from !== undefined && !DAY.test(opts.from)) throw new Error("from must be YYYY-MM-DD");
  const today = dayInZone(now, zone);
  const end = addDays(today, 1);

  const state = (await sql`SELECT zone, to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through FROM gateway_usage_tools_state WHERE id = 1`)[0] as { zone: string; rolled_through: string } | undefined;
  let position: string | undefined = state && state.zone === zone ? state.rolled_through : undefined;
  if (state && state.zone !== zone) {
    // A changed zone cuts every day differently: clear and rebuild. Under the lock, so a concurrent run never sees half of it.
    const cleared = await sql.begin(async (tx) => {
      const got = await tx`SELECT pg_try_advisory_xact_lock(${ROLLUP_LOCK_KEY}) AS got`;
      if (got[0]?.got !== true) return false;
      await tx`DELETE FROM gateway_usage_tools_daily`;
      await tx`DELETE FROM gateway_usage_tools_state`;
      return true;
    });
    if (!cleared) return { chunks: 0, rolledThrough: null, behind: false, skipped: true };
    position = undefined;
  }
  let start: string;
  if (position === undefined) {
    const first = (await sql`SELECT to_char(min(ts) AT TIME ZONE ${zone}::text, 'YYYY-MM-DD') AS day FROM gateway_usage`)[0] as { day: string | null } | undefined;
    if (!first?.day) return { chunks: 0, rolledThrough: null, behind: false, skipped: false };
    start = first.day;
  } else {
    const trailing = addDays(today, -trail);
    start = position < trailing ? position : trailing;
  }
  if (opts.from !== undefined && opts.from < start) start = opts.from;

  let chunks = 0;
  let cursor = start;
  while (cursor < end) {
    if (chunks >= maxChunks) return { chunks, rolledThrough: cursor, behind: true, skipped: false };
    const next = addDays(cursor, chunkDays) < end ? addDays(cursor, chunkDays) : end;
    const written = await writeChunk(sql, zone, cursor, next);
    if (!written) return { chunks, rolledThrough: cursor, behind: false, skipped: true };
    chunks += 1;
    cursor = next;
  }
  return { chunks, rolledThrough: end, behind: false, skipped: false };
}

/** Reads the rollup rows. Returns undefined when the rollup has never run (no state row). */
export async function readToolsDaily(sql: SQL, filter: ToolsDailyFilter): Promise<ToolsDailyView | undefined> {
  const state = (await sql`SELECT zone, to_char(rolled_through, 'YYYY-MM-DD') AS rolled_through, to_char(tool_data_from, 'YYYY-MM-DD') AS tool_data_from FROM gateway_usage_tools_state WHERE id = 1`)[0] as
    | { zone: string; rolled_through: string; tool_data_from: string | null }
    | undefined;
  if (!state) return undefined;
  const rows = (await sql.unsafe(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, app, provider, identity, model, kind, name, requests, tool_calls, tool_errors,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd
     FROM gateway_usage_tools_daily
     WHERE ($1::date IS NULL OR day >= $1::date) AND ($2::date IS NULL OR day <= $2::date)
       AND ($3::text IS NULL OR app = $3::text) AND ($4::text IS NULL OR provider = $4::text) AND ($5::text IS NULL OR identity = $5::text)
     ORDER BY day, provider, identity, app, model, kind, name
     LIMIT ${TOOLS_DAILY_MAX_ROWS + 1}`,
    [filter.from ?? null, filter.to ?? null, filter.app ?? null, filter.provider ?? null, filter.identity ?? null],
  )) as Record<string, unknown>[];
  const truncated = rows.length > TOOLS_DAILY_MAX_ROWS;
  return {
    zone: state.zone,
    rolledThrough: state.rolled_through,
    toolDataFrom: state.tool_data_from,
    truncated,
    rows: rows.slice(0, TOOLS_DAILY_MAX_ROWS).map((r): ToolsDailyRow => ({
      day: String(r.day), app: String(r.app), provider: String(r.provider), identity: String(r.identity),
      model: r.model === "" || r.model === null ? null : String(r.model), kind: String(r.kind), name: String(r.name),
      requests: num(r.requests), toolCalls: num(r.tool_calls), toolErrors: num(r.tool_errors),
      inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens), cacheReadTokens: num(r.cache_read_tokens),
      cacheWriteTokens: num(r.cache_write_tokens), estCostUsd: num(r.est_cost_usd),
    })),
  };
}
