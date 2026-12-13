import type { SQL } from "bun";
import { HISTORICAL_HISTORY_RECONCILE_VERSION, HISTORICAL_INGEST_LOCK_KEY, fenceHistoricalPublication, startHistoricalRepair } from "./historical-ledger-pg.ts";
import type { GatewayProvider } from "./types.ts";
import { estimateCost } from "./usage.ts";

/**
 * Prices stored ledger rows from their tokens and the CURRENT price table (owner rule, 5 December 2026: every model is priced at the
 * vendor's API list price). The cost stays an ESTIMATE. Real spend is never stored in `est_cost_usd`.
 *
 * Two steps, both idempotent and both bounded in time:
 *  1. Rows with tokens and NO cost (`est_cost_usd IS NULL`) get one. A row that has a cost, zero included, is not touched here.
 *  2. A one-off repricing (only rows whose stored cost is above zero: a zero cost stays) of two groups that were stored at a wrong price: Kimi rows with a Claude name (stored at Anthropic prices) and
 *     Z.ai `glm-5.3-flash` rows (stored at the old Z.ai rate). It runs in the full pass only. Anthropic and Bedrock rows are never touched.
 *
 * The work is cut into windows of days. Each window is ONE transaction with `SET LOCAL statement_timeout` and `lock_timeout` (the database
 * pooler refuses startup parameters), and every statement carries the window bounds, so TimescaleDB excludes the other chunks. The caller
 * caps the windows per call and continues on the next tick. After a call changed rows, the tool and project rollups are rewound to the day
 * before the oldest changed row, so the Tools and Projects tabs agree.
 *
 * Host-history projections (`app = 'historical-ingest'`, key `hh:%`) are guarded ledger rows. An UPDATE with no revision is journalled
 * with `repair_id` NULL, and the publisher reads that as an operator edit and blocks the account for good. So a window prices them inside
 * ONE recorded revision (`gateway_usage_history_repairs`), under the publication lock. The cost is then journalled as a repair, stays
 * reversible with `rollbackHistoricalRepair` (which refuses once an operator edited the row since) and never blocks a publication.
 * A window that changes no projection starts no revision (an empty one would make the next rollback refuse). The repricing step never
 * overwrites a projection that an operator edited. Every other ledger row is priced exactly as before.
 */
export const BACKFILL_CHUNK_DAYS = 7;
export const BACKFILL_MAX_CHUNKS = 2;
export const BACKFILL_STATEMENT_TIMEOUT_MS = 60_000;
export const BACKFILL_LOCK_TIMEOUT_MS = 5_000;
/** The wide (hourly) pass looks back this many days: rows that old pods write during a rolling update. */
export const BACKFILL_WIDE_DAYS = 3;
const DAY_MS = 86_400_000;

export interface CostBackfillOptions {
  /** Start of the windows (inclusive). The full pass starts at the oldest ledger row. */
  from: Date;
  /** End of the windows (exclusive). */
  to: Date;
  chunkDays?: number;
  maxChunks?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Run the one-off repricing of the two wrongly stored groups (full pass only). */
  reprice?: boolean;
}

export interface CostBackfillResult {
  /** Rows that received a cost. */
  updated: number;
  /** Rows of the repricing step that changed. */
  repriced: number;
  /** Models that still have no price (provider, model, rows). */
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
  /** Oldest changed row, or null when nothing changed. */
  oldest: string | null;
  /** Where the next call must start; equals `to` when the pass is finished. */
  cursor: Date;
  /** True when the cap stopped the pass before `to`. */
  behind: boolean;
}

/** What a store call reports to the tick. */
export interface CostBackfillSummary {
  updated: number;
  repriced: number;
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
  /** True when the tick must call again soon (the cap stopped the pass, or the price table was not ready). */
  behind: boolean;
  skipped: boolean;
  failed: boolean;
}

const COMPONENTS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
type Rates = [number, number, number, number];

/** USD per token component for one model, found by pricing one million tokens of each component (the cost is linear). */
export function ratesFor(provider: GatewayProvider, model: string): Rates | undefined {
  const rates: number[] = [];
  for (const field of COMPONENTS) {
    const cost = estimateCost(provider, { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, [field]: 1_000_000 });
    if (cost === undefined) return undefined;
    rates.push(cost / 1_000_000);
  }
  return rates as Rates;
}

const TOKENS = "COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)";
const costOf = (r: Rates) =>
  `(COALESCE(input_tokens, 0) * ${r[0]}::float8 + COALESCE(output_tokens, 0) * ${r[1]}::float8 + COALESCE(cache_read_tokens, 0) * ${r[2]}::float8 + COALESCE(cache_write_tokens, 0) * ${r[3]}::float8)`;

interface ChunkOutcome {
  updated: number;
  repriced: number;
  oldest: Date | undefined;
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
}

const HOST_ROW = "app = 'historical-ingest' AND COALESCE(historical_key LIKE 'hh:%', false)";
/** The publisher's own definition of an operator edit: a journalled change that belongs to no revision. */
const OPERATOR_EDIT = `EXISTS (SELECT 1 FROM gateway_usage_historical_audit a WHERE a.table_name = 'gateway_usage' AND a.repair_id IS NULL
  AND a.ts = gateway_usage.ts AND a.historical_key = gateway_usage.historical_key)`;

/** The revision of one window transaction, started on the first projection that needs a cost. */
interface HostRevision {
  id?: string;
  changed: number;
}

/**
 * Sets the cost of the rows `where` selects (it names `gateway_usage` columns, `$1..` are `params`) and returns their `ts`. Projections
 * are updated apart, inside the window's revision. Operator edits include a deliberately cleared price.
 */
async function updateCosts(tx: SQL, revision: HostRevision, cost: string, where: string, params: unknown[]): Promise<Array<{ ts: unknown }>> {
  const live = (await tx.unsafe(`UPDATE gateway_usage SET est_cost_usd = ${cost} WHERE ${where} AND NOT (${HOST_ROW}) RETURNING ts`, params)) as Array<{ ts: unknown }>;
  const hostWhere = `${where} AND ${HOST_ROW} AND NOT ${OPERATOR_EDIT}`;
  if ((await tx.unsafe(`SELECT 1 FROM gateway_usage WHERE ${hostWhere} LIMIT 1`, params)).length === 0) return live;
  if (revision.id === undefined) {
    // Same order as a publisher: the lock first, then the fence for a repeatable-read snapshot that began before our commit.
    await tx`SELECT pg_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY})`;
    const [control] = await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1 FOR UPDATE`;
    if (control?.paused !== false) return live;
    await fenceHistoricalPublication(tx);
    revision.id = await startHistoricalRepair(tx, [], HISTORICAL_HISTORY_RECONCILE_VERSION);
  } else {
    await tx`SELECT set_config('ais.history_repair_id', ${revision.id}, true)`;
  }
  const host = (await tx.unsafe(`UPDATE gateway_usage SET est_cost_usd = ${cost} WHERE ${hostWhere} RETURNING ts`, params)) as Array<{ ts: unknown }>;
  // The revision covers the projections only: a later statement of this transaction is journalled as before.
  await tx`SELECT set_config('ais.history_repair_id', '', true), set_config('ais.history_writer', '', true)`;
  revision.changed += host.length;
  return [...live, ...host];
}

async function runChunk(sql: SQL, from: Date, to: Date, opts: Required<Pick<CostBackfillOptions, "statementTimeoutMs" | "lockTimeoutMs">> & { reprice: boolean }): Promise<ChunkOutcome> {
  const out: ChunkOutcome = { updated: 0, repriced: 0, oldest: undefined, stillUnpriced: [] };
  const lo = from.toISOString();
  const hi = to.toISOString();
  const touch = (ts: unknown) => {
    const d = ts instanceof Date ? ts : new Date(String(ts));
    if (!Number.isNaN(d.getTime()) && (!out.oldest || d < out.oldest)) out.oldest = d;
  };
  await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(opts.statementTimeoutMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(opts.lockTimeoutMs)}`);
    const revision: HostRevision = { changed: 0 };
    const groups = (await tx.unsafe(
      `SELECT provider, model, COUNT(*) AS requests FROM gateway_usage
       WHERE historical_active AND ts >= $1::timestamptz AND ts < $2::timestamptz AND est_cost_usd IS NULL AND status = 'ok' AND model IS NOT NULL AND model <> '' AND ${TOKENS} > 0
       GROUP BY provider, model`,
      [lo, hi],
    )) as Array<{ provider: string; model: string; requests: unknown }>;
    for (const g of groups) {
      const provider = String(g.provider) as GatewayProvider;
      const model = String(g.model);
      const rates = ratesFor(provider, model);
      if (!rates) {
        out.stillUnpriced.push({ provider, model, requests: Number(g.requests) });
        continue;
      }
      // RETURNING gives the changed rows themselves, so the count never depends on a driver field.
      const done = await updateCosts(
        tx, revision, costOf(rates),
        `historical_active AND ts >= $1::timestamptz AND ts < $2::timestamptz AND est_cost_usd IS NULL AND status = 'ok' AND provider = $3 AND model = $4 AND ${TOKENS} > 0`,
        [lo, hi, provider, model],
      );
      out.updated += done.length;
      for (const r of done) touch(r.ts);
    }
    if (opts.reprice) {
      const steps: Array<{ provider: GatewayProvider; where: string; price: string }> = [
        { provider: "kimi", where: "(lower(model) LIKE 'claude-%' OR lower(model) LIKE '%/claude-%')", price: "kimi-for-coding" },
        { provider: "zai", where: "lower(model) = 'glm-5.3-flash'", price: "glm-5.3-flash" },
      ];
      for (const step of steps) {
        const rates = ratesFor(step.provider, step.price);
        if (!rates) continue;
        const done = await updateCosts(
          tx, revision, costOf(rates),
          `historical_active AND ts >= $1::timestamptz AND ts < $2::timestamptz AND provider = $3 AND status = 'ok' AND ${step.where}
             AND est_cost_usd > 0 AND ${TOKENS} > 0 AND abs(est_cost_usd - ${costOf(rates)}) > 1e-9`,
          [lo, hi, step.provider],
        );
        out.repriced += done.length;
        for (const r of done) touch(r.ts);
      }
    }
    // A concurrent change removed every candidate. Abort the window rather than commit an empty revision.
    if (revision.id !== undefined && revision.changed === 0) {
      throw new Error("host cost candidates changed during backfill, retry the window");
    }
  });
  return out;
}

/** Rewinds both daily rollups to the day before `oldest`, so the next rollup passes replace the days whose cost changed. */
export async function rewindRollups(sql: SQL, oldest: Date, statementMs = BACKFILL_STATEMENT_TIMEOUT_MS, lockMs = BACKFILL_LOCK_TIMEOUT_MS): Promise<void> {
  const at = oldest.toISOString();
  await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    await tx`UPDATE gateway_usage_projects_state SET rolled_through = LEAST(rolled_through, ((${at}::timestamptz AT TIME ZONE zone)::date - 1)), complete = false`;
    await tx`UPDATE gateway_usage_tools_state SET rolled_through = LEAST(rolled_through, ((${at}::timestamptz AT TIME ZONE zone)::date - 1)), complete = false`;
  });
}

/** One bounded call: at most `maxChunks` windows from `from`. Throws on a database error; the caller logs it and retries on its next tick. */
export async function backfillNullCosts(sql: SQL, opts: CostBackfillOptions): Promise<CostBackfillResult> {
  const chunkMs = Math.max(1, opts.chunkDays ?? BACKFILL_CHUNK_DAYS) * DAY_MS;
  const maxChunks = Math.max(1, opts.maxChunks ?? BACKFILL_MAX_CHUNKS);
  const limits = { statementTimeoutMs: opts.statementTimeoutMs ?? BACKFILL_STATEMENT_TIMEOUT_MS, lockTimeoutMs: opts.lockTimeoutMs ?? BACKFILL_LOCK_TIMEOUT_MS, reprice: opts.reprice === true };
  const result: CostBackfillResult = { updated: 0, repriced: 0, stillUnpriced: [], oldest: null, cursor: opts.from, behind: false };
  let oldest: Date | undefined;
  let chunks = 0;
  const unpriced = new Map<string, { provider: string; model: string; requests: number }>();
  while (result.cursor < opts.to) {
    if (chunks >= maxChunks) {
      result.behind = true;
      break;
    }
    const next = new Date(Math.min(result.cursor.getTime() + chunkMs, opts.to.getTime()));
    const c = await runChunk(sql, result.cursor, next, limits);
    result.updated += c.updated;
    result.repriced += c.repriced;
    if (c.oldest && (!oldest || c.oldest < oldest)) oldest = c.oldest;
    for (const u of c.stillUnpriced) {
      const k = `${u.provider}\0${u.model}`;
      const prev = unpriced.get(k);
      unpriced.set(k, { ...u, requests: u.requests + (prev?.requests ?? 0) });
    }
    result.cursor = next;
    chunks += 1;
  }
  result.stillUnpriced = [...unpriced.values()];
  if (oldest) {
    result.oldest = oldest.toISOString();
    await rewindRollups(sql, oldest, limits.statementTimeoutMs, limits.lockTimeoutMs);
  }
  return result;
}

/**
 * Oldest ledger row. Runs in a bounded transaction (same limits as a window). Returns `{ skipped: true }` on any database error or timeout,
 * so the tick tries again next time and never hangs or throws. `ts` is undefined for an empty ledger.
 */
export async function oldestLedgerTs(sql: SQL, statementMs = BACKFILL_STATEMENT_TIMEOUT_MS, lockMs = BACKFILL_LOCK_TIMEOUT_MS): Promise<{ ts: Date | undefined; skipped: boolean }> {
  try {
    const row = (await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
      await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
      return (await tx`SELECT min(ts) AS ts FROM gateway_usage`)[0] as { ts: unknown } | undefined;
    })) as { ts: unknown } | undefined;
    if (!row?.ts) return { ts: undefined, skipped: false };
    const d = row.ts instanceof Date ? row.ts : new Date(String(row.ts));
    return Number.isNaN(d.getTime()) ? { ts: undefined, skipped: false } : { ts: d, skipped: false };
  } catch {
    return { ts: undefined, skipped: true };
  }
}
