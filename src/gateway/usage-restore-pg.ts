import type { SQL } from "bun";
import { estimateCostWarn, type UsageCounts } from "./usage.ts";
import { explainKimiStep, MAX_KIMI_STEP_MS, type KimiStep, type KimiStepMiss } from "./transcripts/kimi-usage.ts";
import type { ArchiveMiss, ArchiveRead } from "./transcripts/kimi-usage-pg.ts";
import { ObjectStoreError } from "./transcripts/object-store.ts";
import { SealError } from "./transcripts/seal.ts";

const START = Date.parse("2026-12-02T00:00:00+07:00");
const END = Date.parse("2026-12-07T00:00:00+07:00");
const DAY = 86_400_000;
const SLICE = 900_000;
const ROW_LIMIT = 4_096;
const MAX_FAILURES = 5;
const FIRST_RETRY_MS = 2_000;
const MAX_RETRY_MS = 300_000;
const UNKNOWN_FAILURE_SPAN_MS = 600_000;

/**
 * One restore pass. `20261206` is the first pass (route kind `model` only). `20261207` is the second pass: it also takes rows whose
 * route kind is NULL (written before migration 0038) and retries every row that is still zero, for example when a transcript arrived late.
 * Each pass has its own lease, checkpoint, backup and quarantine tables and log events.
 */
export interface RestorePass { suffix: "20261206" | "20261207"; lease: number; nullRoute: boolean }
export const FIRST_PASS: RestorePass = { suffix: "20261206", lease: 7_410_156, nullRoute: false };
export const SECOND_PASS: RestorePass = { suffix: "20261207", lease: 7_410_157, nullRoute: true };

export function usageRestoreMode(value: string | undefined): "apply" | "dry-run" | undefined {
  return value === "apply" || value === "dry-run" ? value : undefined;
}

interface Row {
  candidate: boolean;
  ts: string;
  app: string;
  session_key: string | null;
  client: string | null;
  model: string | null;
  status: string;
  route_kind: string | null;
  latency_ms: number;
  input_tokens: number | bigint;
  output_tokens: number | bigint;
  cache_read_tokens: number | bigint;
  cache_write_tokens: number | bigint;
  reasoning_tokens: number | bigint | null;
}

type Counters = Required<Pick<UsageCounts, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens">>;
const zero = (): Counters => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
const fromRow = (r: Row): Counters => ({ inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cacheReadTokens: Number(r.cache_read_tokens), cacheWriteTokens: Number(r.cache_write_tokens), reasoningTokens: Number(r.reasoning_tokens ?? 0) });
function add(target: Counters, counts: Counters): void {
  for (const key of Object.keys(target) as Array<keyof Counters>) target[key] += counts[key];
}

/** Kimi rows in the window that never become candidates. Each row counts once, by the first rule that excludes it. */
const EXCLUDED = ["routeNull", "routeOther", "hasTokens"] as const;
type Excluded = Record<(typeof EXCLUDED)[number], number>;
/** Why a candidate stays unmatched. Each unmatched candidate counts once. */
const REASONS = ["no_session", "wrong_client", "status", "no_model", "no_archive", "cap_exceeded", "gap", "diverged", "bad_line", "no_step", "ambiguous_steps", "step_no_usage", "error_step"] as const;
type Reason = (typeof REASONS)[number];
type Reasons = Record<Reason, number>;
// Compile-time check: every archive and step miss is a reason.
const _missesAreReasons: ArchiveMiss | KimiStepMiss extends Reason ? true : never = true;
void _missesAreReasons;
const zeroed = <K extends string>(keys: readonly K[]): Record<K, number> => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

interface Summary { matched: number; unmatched: number; before: Counters; after: Counters; excluded: Excluded; reasons: Reasons }
type Totals = { kimi: Summary };
const emptySummary = (): Summary => ({ matched: 0, unmatched: 0, before: zero(), after: zero(), excluded: zeroed(EXCLUDED), reasons: zeroed(REASONS) });
/** A checkpoint from before the counters existed lacks them. */
const withCounters = (totals: Totals): Totals => ({ kimi: { ...emptySummary(), ...totals.kimi, excluded: { ...zeroed(EXCLUDED), ...totals.kimi?.excluded }, reasons: { ...zeroed(REASONS), ...totals.kimi?.reasons } } });
const empty = (): Totals => ({ kimi: emptySummary() });
interface State { cursor: number; totals: Totals }
interface Change { ts: string; app: string; provider: "kimi"; session_key: string; counts: UsageCounts; cost: number | null }
interface Window { from: number; until: number }
interface Failure { errorClass: string; message: string }
interface ClassifiedFailure extends Failure { policy: "deterministic" | "transient" | "unknown" }
interface Backoff { failures: number; at: number }
interface Retry {
  bounds: Window;
  until: number;
  backoff: Backoff;
  streak: { errorClass: string; failures: number; firstAt: number };
  quarantine?: Failure;
}

class DuplicateLedgerKey extends Error {}
class RowLimitExceeded extends Error {}
class LedgerRowsChanged extends Error {}
class CheckpointUnavailable extends Error {}

function describeFailure(error: unknown, stage: string): ClassifiedFailure {
  // Driver messages can include row values, object names or connection details.
  if (error instanceof DuplicateLedgerKey) return { policy: "deterministic", errorClass: "DuplicateLedgerKey", message: "More than one ledger row has the candidate key." };
  if (error instanceof RowLimitExceeded) return { policy: "deterministic", errorClass: "RowLimitExceeded", message: "The minimum window exceeds the ledger row limit." };
  if (error instanceof LedgerRowsChanged) return { policy: "deterministic", errorClass: "LedgerRowsChanged", message: "Ledger rows changed during the match." };
  if (error instanceof CheckpointUnavailable) return { policy: "transient", errorClass: "CheckpointUnavailable", message: "The restore could not claim the checkpoint." };
  if (error instanceof ObjectStoreError) return { policy: "transient", errorClass: "ObjectStoreError", message: "The archive object read failed." };
  if (error instanceof SealError) return { policy: "transient", errorClass: "SealError", message: "The archive part could not be decrypted." };
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { policy: "transient", errorClass: error.name, message: "The restore operation timed out or was cancelled." };
  }
  const dbError = error as { code?: unknown; errno?: unknown } | null | undefined;
  const sqlState = dbError?.errno ?? dbError?.code;
  if (sqlState === "23505") return { policy: "transient", errorClass: "UniqueViolation", message: "A restore key violates a uniqueness constraint." };
  if (sqlState === "57014") return { policy: "transient", errorClass: "QueryCancelled", message: "PostgreSQL cancelled the restore statement." };
  if (sqlState === "55P03") return { policy: "transient", errorClass: "LockUnavailable", message: "The restore statement could not acquire a lock." };
  if (sqlState === "57P01" || sqlState === "ERR_POSTGRES_CONNECTION_CLOSED") {
    return { policy: "transient", errorClass: "DatabaseConnectionClosed", message: "The restore database connection closed." };
  }
  if (typeof sqlState === "string" && /^(?:[0-9A-Z]{5}$|ERR_POSTGRES_)/.test(sqlState)) {
    return { policy: "transient", errorClass: "DatabaseError", message: `The database rejected the restore ${stage}.` };
  }
  if (sqlState === "ETIMEDOUT" || sqlState === "ECONNRESET" || sqlState === "ECONNREFUSED") {
    return { policy: "transient", errorClass: "ConnectionError", message: "The restore network operation failed." };
  }
  const errorClass = error instanceof TypeError ? "TypeError" : error instanceof RangeError ? "RangeError" : "RestoreError";
  return { policy: "unknown", errorClass, message: `The restore ${stage} failed.` };
}

/** Keep the gateway interval alive if a tick throws outside its window and checkpoint handlers. */
export async function runUsageRestoreTick(tick: () => Promise<boolean>, log: (line: string) => void, suffix: RestorePass["suffix"] = FIRST_PASS.suffix): Promise<boolean> {
  try {
    return await tick();
  } catch (error) {
    const { errorClass, message } = describeFailure(error, "tick");
    log(JSON.stringify({ event: `usage_restore_${suffix}_failed`, errorClass, message }));
    return true;
  }
}

const iso = (ms: number): string => new Date(ms).toISOString();
const at = (row: Row): number => Date.parse(row.ts);
const request = (row: Row) => ({ end: at(row), latency: row.latency_ms });

export class UsageRestore {
  private preview: State = { cursor: START, totals: empty() };
  private reportedThrough = START;
  private retry?: Retry;
  private checkpointRetry?: Backoff;
  private readonly cache = new Map<string, { read: ArchiveRead; expiresAt: number }>();

  constructor(
    private readonly sql: SQL,
    private readonly archive: { steps(session: string): Promise<KimiStep[] | undefined>; read?(session: string): Promise<ArchiveRead> },
    private readonly dryRun: boolean,
    private readonly log: (line: string) => void,
    private readonly clock = performance.now.bind(performance),
    private readonly pass: RestorePass = FIRST_PASS,
  ) {}

  private table(kind: "backup" | "state" | "quarantine") {
    return this.sql(`gateway_usage_restore_${kind}_${this.pass.suffix}`);
  }

  private async steps(session: string): Promise<ArchiveRead> {
    const cached = this.cache.get(session);
    if (cached && cached.expiresAt > Date.now()) return cached.read;
    // Cache only the counters, times and reasons. A transient object-store error leaves the cursor unchanged.
    const read = this.archive.read
      ? await this.archive.read(session)
      : await this.archive.steps(session).then((steps): ArchiveRead => steps ? { steps } : { miss: "no_archive" });
    if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(session, { read, expiresAt: Date.now() + 60_000 });
    return read;
  }

  /** Process at most one short window. The caller runs this on the gateway leader, away from the request path. */
  async tick(now: Date, canWrite = () => true): Promise<boolean> {
    if (!canWrite() || this.clock() < Math.max(this.retry?.backoff.at ?? 0, this.checkpointRetry?.at ?? 0)) return true;
    let state: State;
    try {
      state = this.dryRun ? this.preview : await this.readState();
      this.checkpointRetry = undefined;
    } catch (error) {
      this.checkpointRetry = this.recordFailure(this.checkpointRetry, describeFailure(error, "checkpoint read"));
      return true;
    }
    const { cursor } = state;
    if (cursor >= END) return false;
    const dayStart = START + Math.floor((cursor - START) / DAY) * DAY;
    const bounds = { from: cursor, until: Math.min(cursor + SLICE, dayStart + DAY) };
    if (this.retry?.bounds.from !== bounds.from || this.retry.bounds.until !== bounds.until) this.retry = undefined;
    const window = { from: bounds.from, until: this.retry?.until ?? bounds.until };
    // Leave time for the gateway buffer and the transcript shipper to commit their last records.
    if (window.until > now.getTime() - SLICE) {
      if (cursor > Math.max(dayStart, this.reportedThrough)) {
        this.logDay(dayStart, state.totals, true);
        this.reportedThrough = cursor;
      }
      return true;
    }
    if (this.retry?.quarantine) return this.quarantine(state, dayStart, window, this.retry.quarantine, canWrite);
    try {
      const pending = await this.restoreWindow(state, dayStart, window, canWrite);
      if (pending === undefined) return true;
      this.retry = undefined;
      return pending;
    } catch (error) {
      const { policy, ...failure } = describeFailure(error, "window");
      const backoff = this.recordFailure(this.retry?.backoff, failure, window);
      const previous = this.retry?.streak;
      const failedAt = this.clock();
      const streak = previous?.errorClass === failure.errorClass
        ? { ...previous, failures: previous.failures + 1 }
        : { errorClass: failure.errorClass, failures: 1, firstAt: failedAt };
      this.retry = { bounds, until: window.until, backoff, streak };
      const canQuarantine = policy === "deterministic" || (policy === "unknown" && failedAt - streak.firstAt >= UNKNOWN_FAILURE_SPAN_MS);
      if (streak.failures >= MAX_FAILURES && canQuarantine) {
        this.retry.quarantine = failure;
        return this.quarantine(state, dayStart, window, failure, canWrite);
      }
      return true;
    }
  }

  private recordFailure(previous: Backoff | undefined, failure: Failure, window?: Window): Backoff {
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
    const { errorClass, message } = failure;
    this.log(JSON.stringify({ event: `usage_restore_${this.pass.suffix}_retry`, ...this.logWindow(window), failures, retryInMs: delay, errorClass, message }));
    return { failures, at: this.clock() + delay };
  }

  private logWindow(window?: Window): object {
    return window ? { from: iso(window.from), until: iso(window.until) } : {};
  }

  private async quarantine(state: State, dayStart: number, window: Window, failure: Failure, canWrite: () => boolean): Promise<boolean> {
    const retry = this.retry!;
    const { from, until } = window;
    const dayEnds = (until - START) % DAY === 0;
    const next = { cursor: until, totals: dayEnds ? empty() : state.totals };
    if (!canWrite()) return true;
    try {
      if (this.dryRun) this.preview = next;
      else if (!await this.write(from, next, [], failure)) throw new CheckpointUnavailable();
    } catch (error) {
      retry.backoff = this.recordFailure(retry.backoff, describeFailure(error, "quarantine write"), window);
      return true;
    }
    this.log(JSON.stringify({ event: `usage_restore_${this.pass.suffix}_quarantined`, dryRun: this.dryRun, ...this.logWindow(window), ...failure }));
    this.retry = undefined;
    if (dayEnds) this.logDay(dayStart, state.totals, false);
    return until < END;
  }

  private async restoreWindow(state: State, dayStart: number, window: Window, canWrite: () => boolean): Promise<boolean | undefined> {
    let { rows, excluded } = await this.rows(window.from, window.until);
    while (rows.length > ROW_LIMIT) {
      if (window.until - window.from <= 1_000) throw new RowLimitExceeded();
      window.until = window.from + Math.floor((window.until - window.from) / 2);
      ({ rows, excluded } = await this.rows(window.from, window.until));
    }
    const { from, until } = window;
    const totals = structuredClone(state.totals);
    const sessions = new Map<string, Row[]>();
    for (const row of rows) {
      if (!row.session_key) continue;
      const list = sessions.get(row.session_key) ?? [];
      list.push(row);
      sessions.set(row.session_key, list);
    }
    const changes: Change[] = [];
    for (const key of EXCLUDED) totals.kimi.excluded[key] += excluded[key];
    for (const row of rows) {
      if (!canWrite()) return undefined;
      if (!row.candidate) continue;
      const before = fromRow(row);
      const summary = totals.kimi;
      add(summary.before, before);
      const result = await this.match(row, sessions);
      if (!("counts" in result) || !row.session_key) {
        summary.unmatched += 1;
        summary.reasons["miss" in result ? result.miss : "no_session"] += 1;
        add(summary.after, before);
        continue;
      }
      const { counts } = result;
      summary.matched += 1;
      add(summary.after, { ...counts, reasoningTokens: counts.reasoningTokens ?? 0 });
      const cost = this.dryRun ? null : estimateCostWarn("kimi", { ...counts, ...(row.model ? { model: row.model } : {}) }, this.log) ?? null;
      changes.push({ ts: row.ts, app: row.app, provider: "kimi", session_key: row.session_key, counts, cost });
    }
    const dayEnds = (until - START) % DAY === 0;
    const next = { cursor: until, totals: dayEnds ? empty() : totals };
    if (!canWrite()) return undefined;
    if (this.dryRun) this.preview = next;
    else if (!await this.write(from, next, changes)) return undefined;
    if (dayEnds) this.logDay(dayStart, totals, false);
    return until < END;
  }

  private logDay(start: number, totals: Totals, partial: boolean): void {
    const day = iso(start + 25_200_000).slice(0, 10);
    this.log(JSON.stringify({ event: `usage_restore_${this.pass.suffix}`, provider: "kimi", day, dryRun: this.dryRun, partial, ...totals.kimi }));
  }

  private async match(row: Row, sessions: Map<string, Row[]>): Promise<{ counts: UsageCounts } | { miss: Reason }> {
    if (!row.session_key) return { miss: "no_session" };
    const peers = sessions.get(row.session_key)!;
    if (peers.filter((peer) => peer.ts === row.ts && peer.app === row.app).length !== 1) throw new DuplicateLedgerKey();
    // File uploads and failed calls have no proved step.
    if (row.client !== "openai" && row.client !== "kimi-code-cli") return { miss: "wrong_client" };
    if (row.status !== "ok") return { miss: "status" };
    if (!(row.route_kind === "model" || (this.pass.nullRoute && row.route_kind === null)) || !row.model) return { miss: "no_model" };
    const read = await this.steps(row.session_key);
    if (!("steps" in read)) return read;
    return explainKimiStep(request(row), read.steps, peers.filter((peer) => peer.route_kind === "model" || peer.route_kind === null).map(request));
  }

  private async readState(): Promise<State> {
    const [row] = await this.sql<{ cursor_at: Date; totals: Totals }[]>`SELECT cursor_at, totals FROM ${this.table("state")}`;
    return row ? { cursor: new Date(row.cursor_at).getTime(), totals: withCounters(row.totals) } : { cursor: START, totals: empty() };
  }

  private async rows(from: number, until: number): Promise<{ rows: Row[]; excluded: Excluded }> {
    const margin = MAX_KIMI_STEP_MS + 1_000;
    const nullRoute = this.pass.nullRoute;
    return await this.sql.begin(async (tx) => {
      await tx`SET TRANSACTION READ ONLY`;
      await tx`SET LOCAL statement_timeout = '2s'`;
      const rows = await tx<Row[]>`
        WITH batch AS MATERIALIZED (
          SELECT *, true AS candidate FROM gateway_usage
          WHERE ts >= ${iso(from)}::timestamptz AND ts < ${iso(until)}::timestamptz
            AND provider = 'kimi' AND (route_kind = 'model' OR (${nullRoute}::boolean AND route_kind IS NULL AND model IS NOT NULL)) AND input_tokens = 0
            AND output_tokens = 0 AND cache_read_tokens = 0 AND cache_write_tokens = 0 AND coalesce(reasoning_tokens, 0) = 0
          LIMIT ${ROW_LIMIT + 1}
        ), peers AS (
          SELECT g.*, false AS candidate FROM gateway_usage g
          WHERE g.ts >= ${iso(from - margin)}::timestamptz AND g.ts < ${iso(until + margin)}::timestamptz
            AND g.provider = 'kimi'
            AND (g.ts >= ${iso(from)}::timestamptz AND g.ts < ${iso(until)}::timestamptz AND (g.route_kind = 'model' OR (${nullRoute}::boolean AND g.route_kind IS NULL AND g.model IS NOT NULL))
                 AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
                 AND coalesce(g.reasoning_tokens, 0) = 0) IS NOT TRUE
            AND g.session_key IN (SELECT session_key FROM batch)
          LIMIT ${ROW_LIMIT + 1}
        )
        SELECT candidate, ts::text, app, session_key, client, model, status, route_kind, latency_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
        FROM (SELECT * FROM batch UNION ALL SELECT * FROM peers) AS rows
        LIMIT ${ROW_LIMIT + 1}`;
      if (rows.length > ROW_LIMIT) return { rows, excluded: zeroed(EXCLUDED) };
      // One counting pass per final window, over the same provider and time range. It reads no values.
      const [counted] = await tx<{ route_null: number; route_other: number; has_tokens: number }[]>`
        SELECT count(*) FILTER (WHERE route_kind IS NULL AND (NOT ${nullRoute}::boolean OR (model IS NULL AND input_tokens = 0 AND output_tokens = 0
            AND cache_read_tokens = 0 AND cache_write_tokens = 0 AND coalesce(reasoning_tokens, 0) = 0)))::int AS route_null,
          count(*) FILTER (WHERE route_kind <> 'model')::int AS route_other,
          count(*) FILTER (WHERE (route_kind = 'model' OR (${nullRoute}::boolean AND route_kind IS NULL)) AND NOT (input_tokens = 0 AND output_tokens = 0
            AND cache_read_tokens = 0 AND cache_write_tokens = 0 AND coalesce(reasoning_tokens, 0) = 0))::int AS has_tokens
        FROM gateway_usage
        WHERE ts >= ${iso(from)}::timestamptz AND ts < ${iso(until)}::timestamptz AND provider = 'kimi'`;
      return { rows, excluded: { routeNull: counted?.route_null ?? 0, routeOther: counted?.route_other ?? 0, hasTokens: counted?.has_tokens ?? 0 } };
    });
  }

  private async write(expected: number, next: State, changes: Change[], quarantine?: Failure): Promise<boolean> {
    return await this.sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '2s'`;
      await tx`SET LOCAL lock_timeout = '250ms'`;
      const [lease] = await tx`SELECT pg_try_advisory_xact_lock(${this.pass.lease}::bigint) AS got`;
      if (!lease?.got) return false;
      const [state] = await tx`SELECT cursor_at FROM ${this.table("state")}`;
      if ((state ? new Date(state.cursor_at).getTime() : START) !== expected) return false;
      if (quarantine) {
        await tx`INSERT INTO ${this.table("quarantine")} (from_at, until_at, error_class)
          VALUES (${iso(expected)}::timestamptz, ${iso(next.cursor)}::timestamptz, ${quarantine.errorClass})`;
      }
      if (changes.length > 0) {
        const nullRoute = this.pass.nullRoute;
        const values = changes.map(({ counts, ...change }) => ({ ...change, ...counts }));
        const changed = await tx`
          WITH plan AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(values)}::text::jsonb) AS p(
              ts timestamptz, app text, provider text, session_key text, cost double precision,
              "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheWriteTokens" bigint, "reasoningTokens" bigint)
          ), backup AS (
            INSERT INTO ${this.table("backup")}
            SELECT g.ts, g.provider, g.app, g.session_key, g.input_tokens, g.output_tokens,
              g.cache_read_tokens, g.cache_write_tokens, g.reasoning_tokens, g.est_cost_usd
            FROM gateway_usage g JOIN plan p USING (ts, provider, app, session_key)
            WHERE g.ts >= ${iso(expected)}::timestamptz AND g.ts < ${iso(next.cursor)}::timestamptz
              AND (g.route_kind = 'model' OR (${nullRoute}::boolean AND g.route_kind IS NULL AND g.model IS NOT NULL))
              AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
              AND coalesce(g.reasoning_tokens, 0) = 0
            RETURNING ts, provider, app, session_key
          )
          UPDATE gateway_usage g SET input_tokens = p."inputTokens", output_tokens = p."outputTokens",
            cache_read_tokens = p."cacheReadTokens", cache_write_tokens = p."cacheWriteTokens",
            reasoning_tokens = p."reasoningTokens", est_cost_usd = p.cost
          FROM plan p JOIN backup b USING (ts, provider, app, session_key)
          WHERE g.ts = p.ts AND g.provider = p.provider AND g.app = p.app AND g.session_key = p.session_key
            AND g.ts >= ${iso(expected)}::timestamptz AND g.ts < ${iso(next.cursor)}::timestamptz
            AND (g.route_kind = 'model' OR (${nullRoute}::boolean AND g.route_kind IS NULL AND g.model IS NOT NULL))
            AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
            AND coalesce(g.reasoning_tokens, 0) = 0
          RETURNING 1`;
        if (changed.length !== changes.length) throw new LedgerRowsChanged();
        const oldest = iso(Math.min(...changes.map((row) => Date.parse(row.ts))));
        await tx`UPDATE gateway_usage_projects_state SET rolled_through = LEAST(rolled_through, (${oldest}::timestamptz AT TIME ZONE zone)::date - 1), complete = false`;
        await tx`UPDATE gateway_usage_tools_state SET rolled_through = LEAST(rolled_through, (${oldest}::timestamptz AT TIME ZONE zone)::date - 1), complete = false`;
      }
      await tx`INSERT INTO ${this.table("state")} (cursor_at, totals) VALUES (${iso(next.cursor)}::timestamptz, ${JSON.stringify(next.totals)}::text::jsonb)
        ON CONFLICT (singleton) DO UPDATE SET cursor_at = EXCLUDED.cursor_at, totals = EXCLUDED.totals`;
      return true;
    });
  }
}
