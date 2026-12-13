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
 * The work is cut into windows of days. Each window is two short transactions with `SET LOCAL statement_timeout` and `lock_timeout` (the database
 * pooler refuses startup parameters), and every statement carries the window bounds, so TimescaleDB excludes the other chunks. The caller
 * caps the windows per call and continues on the next tick. Every transaction that changed rows rewinds the tool and project rollups to the day
 * before its oldest changed row as its last statement, so the prices and the rewind commit together or not at all. A later failure (the next
 * window, a lock timeout) can never leave priced rows behind a stale cursor, and the Tools and Projects tabs agree.
 *
 * Live rows (any app but `historical-ingest`) are priced first, with no revision and no publication lock. The publisher never writes them.
 *
 * Historical rows (`app = 'historical-ingest'`) are guarded ledger rows. An UPDATE with no revision is journalled with `repair_id` NULL, and
 * the publisher reads that as an operator edit and blocks the account for good. So a window prices them inside ONE recorded revision
 * (`gateway_usage_history_repairs`) in its own transaction. That transaction TRIES the publication lock as its first statement, before it
 * touches any row, and never updates a live row (the publisher's lock order, so the two cannot deadlock). The cost is journalled as a
 * repair, stays reversible with `rollbackHistoricalRepair` (which refuses once an operator edited the row since) and never blocks a
 * publication. A window that changes nothing starts no revision (an empty one would make the next rollback refuse).
 *  - Host projections (`hh:`) get a cost only when they have none. A positive projection cost is the snapshot's own (`itemCost` in
 *    historical-ingest.ts) and the next publication writes it back, so the repricing step never touches a projection.
 *  - Transcript rows (`tr:`) change only when no active projection can have them deducted (`HOST_COVERED`: same account for any model
 *    projection, same account within 26 hours for a daily projection, any account of the provider for a shared or pool identity). The
 *    publisher deducts the priced tokens and cost of transcript rows from such a projection, and nothing republishes after a cost
 *    change, so a covered row would count twice. Those rows stay as they are and the call counts them as `held`. Another account of
 *    the same provider never holds a named account's row.
 *  - An operator edit (a journalled change with no revision, a cleared price included) is never overwritten. Old audit entries are not
 *    changed. Transcript updates limited to project and session fields do not affect prices.
 *  - A busy or paused publication DEFERS the window. The result lists it, the live rows are never held up, and the store retries it on
 *    subsequent calls. A restart starts a new full pass.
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
  /** Retry of deferred windows: the live rows of these windows are done already. */
  only?: "historical";
}

/** Why the publication lock or the revision was not available. */
export type CostDeferralReason = "busy" | "paused" | "retryable";

/** A window whose historical rows are still unpriced. It is safe to call `backfillNullCosts` again on exactly this range. */
export interface CostDeferral {
  from: Date;
  to: Date;
  reason: CostDeferralReason;
  /** Null when the planning query failed before it could count the rows. */
  rows: number | null;
}

export interface CostBackfillResult {
  /** Rows that received a cost. */
  updated: number;
  /** Rows of the repricing step that changed. */
  repriced: number;
  /** Models that still have no price (provider, model, rows). */
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
  /** Historical rows left as they are on purpose (operator edits, transcript rows an active projection covers). */
  held: number;
  /** Windows whose historical rows wait for a free publication, oldest first. */
  deferred: CostDeferral[];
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
  /** Historical rows this call could not price because the publication was busy or paused. The store retries them. */
  deferred: number;
  /** Deferred ranges still waiting for a retry. */
  pending: number;
  /** Historical rows left as they are on purpose. */
  held: number;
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
  /** Historical rows the window left unpriced on purpose (no safe automatic change). */
  held: number;
  oldest: Date | undefined;
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
  deferred: CostDeferral[];
}

type Limits = Required<Pick<CostBackfillOptions, "statementTimeoutMs" | "lockTimeoutMs">> & { reprice: boolean; only?: "historical" };

const HIST = "app = 'historical-ingest'";
const NOT_HIST = "app IS DISTINCT FROM 'historical-ingest'";
const HOST_ROW = `${HIST} AND COALESCE(historical_key LIKE 'hh:%', false)`;
const TRANSCRIPT_ROW = `${HIST} AND COALESCE(historical_key LIKE 'tr:%', false)`;
/** A transcript attribution change leaves all pricing inputs intact. Protect every other edit outside a revision. */
const OPERATOR_EDIT = `EXISTS (SELECT 1 FROM gateway_usage_historical_audit a WHERE a.table_name = 'gateway_usage' AND a.repair_id IS NULL
  AND a.ts = gateway_usage.ts AND a.historical_key = gateway_usage.historical_key
  AND NOT (a.historical_key LIKE 'tr:%' AND a.operation = 'UPDATE'
    AND a.old_row IS NOT NULL AND a.new_row IS NOT NULL
    AND a.old_row - 'project' - 'session_key' = a.new_row - 'project' - 'session_key'))`;
/**
 * The publisher's `isSharedTranscriptIdentity`: a pool or shared identity (`swap`, `pool`, `*-pool`, `shared`, `default`), compared
 * after a trim and a lower-case, as the publisher does. A shared identity has no account of its own: its transcript totals come off
 * the projections of EVERY identity of its provider.
 */
const sharedIdentity = (col: string) => {
  const name = `lower(regexp_replace(${col}, '^[\\s\\u00a0\\ufeff]+|[\\s\\u00a0\\ufeff]+$', '', 'g'))`;
  return `(${name} IN ('swap', 'pool', 'shared', 'default') OR ${name} LIKE '%-pool')`;
};
/**
 * A `hh:daily:` projection carries a local day (`hh:daily:<provider>:<identity>:<day>:<model>`, stamped at 12:00 UTC of that day). The
 * publisher deducts the transcript totals of the SAME local day. The zone is not on the ledger row, so the match fails closed for
 * every zone: a local day D spans UTC D-1 10:00 (UTC+14) to D+1 12:00 (UTC-12), so a projection within 26 hours of a transcript row may
 * be the one that row comes off. Nothing outside that distance can match, whatever the zone is.
 */
export const DAILY_COVER_HOURS = 26;
/**
 * A transcript row is covered by the host history when the publisher can deduct it from an active projection (`hh:`). The publisher
 * deducts the priced tokens and cost of transcript rows, and nothing republishes after a cost change, so a covered row would count
 * twice. The three deduction paths of `extractHistoricalHistoryEvents` decide the rule:
 *  - Daily projections (`hh:daily:`) lose the transcript totals of the same account and the same local day, and the pool or shared
 *    totals of the same provider and day (any identity): a projection within `DAILY_COVER_HOURS` of the row, same account (or any
 *    account for a shared identity).
 *  - Model projections (`hh:models:`, and any other `hh:` key, fail closed) spread a span of days that can reach weeks from the stored
 *    date. They lose ALL pre-cutoff transcript totals of the same account, and the pool or shared leftover of any day their span
 *    covers. The ledger row does not keep the span, so the match has NO time bound: any such projection of the same account (or of the
 *    provider, for a shared identity) holds the row. The publisher skips a transcript row after the live cutoff of its account, but the
 *    cutoff is not read here, so those rows stay held too (the conservative side).
 * Another account of the same provider never covers a named account. Identities match the way the publisher keys them: exact.
 * The probe uses `gateway_usage_host_projection_idx` (provider, identity, ts).
 */
const HOST_COVERED = `EXISTS (SELECT 1 FROM gateway_usage h WHERE h.app = 'historical-ingest' AND h.historical_key LIKE 'hh:%' AND h.historical_active
  AND h.provider = gateway_usage.provider
  AND (h.identity = gateway_usage.identity OR ${sharedIdentity("gateway_usage.identity")})
  AND (h.historical_key NOT LIKE 'hh:daily:%'
    OR (h.ts >= gateway_usage.ts - interval '${DAILY_COVER_HOURS} hours' AND h.ts <= gateway_usage.ts + interval '${DAILY_COVER_HOURS} hours')))`;
// A Codex transcript can supply the tokens for a Bedrock share. The publication retains the accepted
// account names, including aliases. Hold potential matches without assigning any account or project.
const BEDROCK_EVIDENCE = `(gateway_usage.provider = 'codex' AND gateway_usage.est_cost_usd IS NULL AND EXISTS (
  SELECT 1 FROM gateway_usage h WHERE h.app = 'historical-ingest' AND h.historical_active
    AND h.historical_key LIKE 'hh:%' AND h.provider = 'bedrock'
    AND h.ts BETWEEN gateway_usage.ts - interval '${DAILY_COVER_HOURS} hours' AND gateway_usage.ts + interval '${DAILY_COVER_HOURS} hours'
    AND (h.identity = gateway_usage.identity OR EXISTS (
      SELECT 1 FROM gateway_usage_archive_proof_publication p WHERE p.id = 1 AND gateway_usage.identity = ANY(p.names)
    ))))`;
const WINDOW = "historical_active AND ts >= $1::timestamptz AND ts < $2::timestamptz";

/**
 * Which historical rows a step may change. Both kinds skip an operator edit (a deliberately cleared price included).
 *  - `fill` (no cost yet): host projections and transcript rows that no projection covers.
 *  - `reprice` (cost above zero): transcript rows that no projection covers only. A projection keeps the cost its snapshot published
 *    (`itemCost` in historical-ingest.ts), so the next publication would write it back and the two would flip for ever.
 */
const eligibleRow = (kind: "fill" | "reprice") =>
  `NOT ${OPERATOR_EDIT} AND ((${TRANSCRIPT_ROW} AND NOT ${HOST_COVERED} AND NOT ${BEDROCK_EVIDENCE})${kind === "fill" ? ` OR (${HOST_ROW})` : ""})`;
const knownRow = (kind: "fill" | "reprice") => (kind === "fill" ? HIST : `${HIST} AND NOT (${HOST_ROW})`);

const REPRICE_STEPS: Array<{ provider: GatewayProvider; where: string; price: string }> = [
  { provider: "kimi", where: "(lower(model) LIKE 'claude-%' OR lower(model) LIKE '%/claude-%')", price: "kimi-for-coding" },
  { provider: "zai", where: "lower(model) = 'glm-5.3-flash'", price: "glm-5.3-flash" },
];
const REPRICE_WHERE = (provider: string, extra: string, cost: string) =>
  `${WINDOW} AND provider = ${provider} AND status = 'ok' AND ${extra} AND est_cost_usd > 0 AND ${TOKENS} > 0 AND abs(est_cost_usd - ${cost}) > 1e-9`;

interface Plan {
  kind: "fill" | "reprice";
  where: string;
  params: unknown[];
  cost: string;
}

const begin = async <T>(sql: SQL, limits: Limits, work: (tx: SQL) => Promise<T>): Promise<T> =>
  sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(limits.statementTimeoutMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(limits.lockTimeoutMs)}`);
    return work(tx);
  }) as Promise<T>;

type Group = { provider: string; model: string; requests: unknown };

const toDate = (ts: unknown): Date | undefined => {
  const d = ts instanceof Date ? ts : new Date(String(ts));
  return Number.isNaN(d.getTime()) ? undefined : d;
};
/** The oldest valid `ts` of the changed rows, or undefined when there is none. */
const oldestOf = (rows: Array<{ ts: unknown }>): Date | undefined => {
  let oldest: Date | undefined;
  for (const r of rows) {
    const d = toDate(r.ts);
    if (d && (!oldest || d < oldest)) oldest = d;
  }
  return oldest;
};

/**
 * Live rows: no revision and no publication lock. The publisher never writes them, so these statements cannot wait on it.
 * The rollup rewind runs as the LAST statement of this same transaction, so the price change and the rewind commit together or not
 * at all. A failed rewind rolls the prices back, and the retry still sees the unpriced rows and rewinds again.
 * The outcome counters change only after the commit, so a rolled-back window never reports rows.
 */
async function liveWindow(sql: SQL, lo: string, hi: string, limits: Limits, out: ChunkOutcome, touch: (ts: unknown) => void): Promise<void> {
  const unpriced: ChunkOutcome["stillUnpriced"] = [];
  const changed: Array<{ ts: unknown }> = [];
  let updated = 0;
  let repriced = 0;
  await begin(sql, limits, async (tx) => {
    unpriced.length = 0;
    changed.length = 0;
    updated = 0;
    repriced = 0;
    const groups = (await tx.unsafe(
      `SELECT provider, model, COUNT(*) AS requests FROM gateway_usage
       WHERE ${WINDOW} AND est_cost_usd IS NULL AND status = 'ok' AND model IS NOT NULL AND model <> '' AND ${TOKENS} > 0
       GROUP BY provider, model`,
      [lo, hi],
    )) as Group[];
    for (const g of groups) {
      const provider = String(g.provider) as GatewayProvider;
      const model = String(g.model);
      const rates = ratesFor(provider, model);
      if (!rates) {
        unpriced.push({ provider, model, requests: Number(g.requests) });
        continue;
      }
      // RETURNING gives the changed rows themselves, so the count never depends on a driver field.
      const done = (await tx.unsafe(
        `UPDATE gateway_usage SET est_cost_usd = ${costOf(rates)}
         WHERE ${WINDOW} AND est_cost_usd IS NULL AND status = 'ok' AND provider = $3 AND model = $4 AND ${TOKENS} > 0 AND ${NOT_HIST} RETURNING ts`,
        [lo, hi, provider, model],
      )) as Array<{ ts: unknown }>;
      updated += done.length;
      changed.push(...done);
    }
    if (limits.reprice) {
      for (const step of REPRICE_STEPS) {
        const rates = ratesFor(step.provider, step.price);
        if (!rates) continue;
        const done = (await tx.unsafe(
          `UPDATE gateway_usage SET est_cost_usd = ${costOf(rates)} WHERE ${REPRICE_WHERE("$3", step.where, costOf(rates))} AND ${NOT_HIST} RETURNING ts`,
          [lo, hi, step.provider],
        )) as Array<{ ts: unknown }>;
        repriced += done.length;
        changed.push(...done);
      }
    }
    const oldest = oldestOf(changed);
    if (oldest) await rewindRollupsIn(tx, oldest);
  });
  out.stillUnpriced.push(...unpriced);
  out.updated += updated;
  out.repriced += repriced;
  for (const r of changed) touch(r.ts);
}

/** Reads the historical rows a window could change, without any lock. Rows no step may change are counted as held. */
async function planHistorical(sql: SQL, lo: string, hi: string, limits: Limits): Promise<{ plans: Plan[]; held: number; eligible: number }> {
  return begin(sql, limits, async (tx) => {
    const candidates: Plan[] = [];
    const groups = (await tx.unsafe(
      `SELECT provider, model FROM gateway_usage
       WHERE ${WINDOW} AND est_cost_usd IS NULL AND status = 'ok' AND model IS NOT NULL AND model <> '' AND ${TOKENS} > 0 AND ${HIST}
       GROUP BY provider, model`,
      [lo, hi],
    )) as Group[];
    for (const g of groups) {
      const provider = String(g.provider) as GatewayProvider;
      const model = String(g.model);
      const rates = ratesFor(provider, model);
      if (!rates) continue; // The live pass reports it as still unpriced.
      candidates.push({
        kind: "fill", cost: costOf(rates), params: [lo, hi, provider, model],
        where: `${WINDOW} AND est_cost_usd IS NULL AND status = 'ok' AND provider = $3 AND model = $4 AND ${TOKENS} > 0`,
      });
    }
    if (limits.reprice) {
      for (const step of REPRICE_STEPS) {
        const rates = ratesFor(step.provider, step.price);
        if (!rates) continue;
        const cost = costOf(rates);
        candidates.push({ kind: "reprice", cost, params: [lo, hi, step.provider], where: REPRICE_WHERE("$3", step.where, cost) });
      }
    }
    const plans: Plan[] = [];
    let held = 0;
    let eligible = 0;
    for (const plan of candidates) {
      const [n] = (await tx.unsafe(
        `SELECT count(*)::int AS total, (count(*) FILTER (WHERE ${eligibleRow(plan.kind)}))::int AS eligible
         FROM gateway_usage WHERE ${plan.where} AND ${knownRow(plan.kind)}`,
        plan.params,
      )) as Array<{ total: number; eligible: number }>;
      const total = Number(n?.total ?? 0);
      const ok = Number(n?.eligible ?? 0);
      held += total - ok;
      if (ok > 0) {
        plans.push(plan);
        eligible += ok;
      }
    }
    return { plans, held, eligible };
  });
}

/** Rolls a window back without an error: every candidate vanished, so an empty revision must not stay. */
class NothingToPrice extends Error {}

function retryableHistoryError(err: unknown): boolean {
  const e = err as { code?: string; errno?: string } | null;
  return ["57014", "40001", "40P01", "55P03"].some(code => e?.errno === code || e?.code === code);
}

/** The database refused a row or lock inside `lock_timeout` (SQLSTATE 55P03). */
const lockNotAvailable = (err: unknown) => {
  const e = err as { code?: unknown; errno?: unknown } | null;
  return e?.code === "55P03" || e?.errno === "55P03";
};

/**
 * Historical rows. A projection or transcript row is guarded ledger data: an UPDATE with no revision is journalled with `repair_id` NULL, and
 * the publisher reads that as an operator edit and blocks the account for good. So the window prices them inside ONE recorded revision
 * (`gateway_usage_history_repairs`), reversible with `rollbackHistoricalRepair`.
 *
 * Lock order is the publisher's: the publication lock is the FIRST statement of the transaction, before any row is touched, and no
 * live row is ever updated in it (a live update followed by this lock would invert the order and could deadlock a publication). The
 * lock is only tried: a busy publisher defers the window and the live rows are never held up. A paused publication defers it too.
 * The caller queues deferred windows for retry in this process.
 */
async function historicalWindow(sql: SQL, from: Date, to: Date, lo: string, hi: string, limits: Limits, out: ChunkOutcome, touch: (ts: unknown) => void): Promise<void> {
  const { plans, held, eligible } = await planHistorical(sql, lo, hi, limits);
  out.held += held;
  if (eligible === 0) return;
  let deferred: CostDeferralReason | undefined;
  const done = { updated: 0, repriced: 0, touched: [] as unknown[] };
  try {
    await begin(sql, limits, async (tx) => {
      const [lock] = await tx`SELECT pg_try_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY}) AS acquired`;
      if (lock?.acquired !== true) {
        deferred = "busy";
        return;
      }
      const [control] = await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1 FOR UPDATE`;
      if (control?.paused !== false) {
        deferred = "paused";
        return;
      }
      // A repeatable-read snapshot that began before our commit must see this revision.
      await fenceHistoricalPublication(tx);
      await startHistoricalRepair(tx, [], HISTORICAL_HISTORY_RECONCILE_VERSION);
      for (const plan of plans) {
        const rows = (await tx.unsafe(
          `UPDATE gateway_usage SET est_cost_usd = ${plan.cost} WHERE ${plan.where} AND ${eligibleRow(plan.kind)} RETURNING ts`,
          plan.params,
        )) as Array<{ ts: unknown }>;
        if (plan.kind === "fill") done.updated += rows.length;
        else done.repriced += rows.length;
        for (const r of rows) done.touched.push(r.ts);
      }
      if (done.touched.length === 0) throw new NothingToPrice();
      // Same transaction as the prices and the revision: a failed rewind rolls all three back and the window is retried whole.
      await rewindRollupsIn(tx, oldestOf(done.touched.map((ts) => ({ ts })))!);
    });
  } catch (err) {
    if (err instanceof NothingToPrice) return;
    if (lockNotAvailable(err)) deferred = "busy";
    else if (retryableHistoryError(err)) deferred = "retryable";
    else throw err;
  }
  if (deferred) {
    out.deferred.push({ from, to, reason: deferred, rows: eligible });
    return;
  }
  out.updated += done.updated;
  out.repriced += done.repriced;
  for (const ts of done.touched) touch(ts);
}

async function runChunk(sql: SQL, from: Date, to: Date, limits: Limits): Promise<ChunkOutcome> {
  const out: ChunkOutcome = { updated: 0, repriced: 0, held: 0, oldest: undefined, stillUnpriced: [], deferred: [] };
  const lo = from.toISOString();
  const hi = to.toISOString();
  const touch = (ts: unknown) => {
    const d = ts instanceof Date ? ts : new Date(String(ts));
    if (!Number.isNaN(d.getTime()) && (!out.oldest || d < out.oldest)) out.oldest = d;
  };
  if (limits.only !== "historical") await liveWindow(sql, lo, hi, limits, out, touch);
  try {
    await historicalWindow(sql, from, to, lo, hi, limits, out, touch);
  } catch (err) {
    // A timeout can occur during planning, before the number of eligible rows is known.
    if (!retryableHistoryError(err)) throw err;
    out.deferred.push({ from, to, reason: "retryable", rows: null });
  }
  return out;
}

/** The rewind statements. Run them inside the transaction that changed the prices (or alone, via `rewindRollups`). */
async function rewindRollupsIn(tx: SQL, oldest: Date): Promise<void> {
  const at = oldest.toISOString();
  await tx`UPDATE gateway_usage_projects_state SET rolled_through = LEAST(rolled_through, ((${at}::timestamptz AT TIME ZONE zone)::date - 1)), complete = false`;
  await tx`UPDATE gateway_usage_tools_state SET rolled_through = LEAST(rolled_through, ((${at}::timestamptz AT TIME ZONE zone)::date - 1)), complete = false`;
}

/**
 * Rewinds both daily rollups to the day before `oldest`, so the next rollup passes replace the days whose cost changed.
 * `backfillNullCosts` no longer calls this after its windows: each pricing transaction rewinds atomically (`rewindRollupsIn`). It stays
 * exported for an operator or a test that must rewind on its own.
 */
export async function rewindRollups(sql: SQL, oldest: Date, statementMs = BACKFILL_STATEMENT_TIMEOUT_MS, lockMs = BACKFILL_LOCK_TIMEOUT_MS): Promise<void> {
  await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${Math.trunc(statementMs)}`);
    await tx.unsafe(`SET LOCAL lock_timeout = ${Math.trunc(lockMs)}`);
    await rewindRollupsIn(tx, oldest);
  });
}

/** One bounded call: at most `maxChunks` windows from `from`. Throws on a database error; the caller logs it and retries on its next tick. */
export async function backfillNullCosts(sql: SQL, opts: CostBackfillOptions): Promise<CostBackfillResult> {
  const chunkMs = Math.max(1, opts.chunkDays ?? BACKFILL_CHUNK_DAYS) * DAY_MS;
  const maxChunks = Math.max(1, opts.maxChunks ?? BACKFILL_MAX_CHUNKS);
  const limits = { statementTimeoutMs: opts.statementTimeoutMs ?? BACKFILL_STATEMENT_TIMEOUT_MS, lockTimeoutMs: opts.lockTimeoutMs ?? BACKFILL_LOCK_TIMEOUT_MS, reprice: opts.reprice === true, ...(opts.only ? { only: opts.only } : {}) };
  const result: CostBackfillResult = { updated: 0, repriced: 0, stillUnpriced: [], held: 0, deferred: [], oldest: null, cursor: opts.from, behind: false };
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
    result.held += c.held;
    result.deferred.push(...c.deferred);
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
  // Each window already rewound the rollups in its own transaction, so a retry after a failure never meets priced rows with a stale cursor.
  if (oldest) result.oldest = oldest.toISOString();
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
