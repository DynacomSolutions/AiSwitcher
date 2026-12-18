import { SQL } from "bun";
import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { type DatabaseMetrics, databaseMetrics } from "./pg-db-metrics.ts";
import { pgPoolOptions } from "./pg-pool.ts";
import { bounded, BACKEND_CALL_TIMEOUT_MS, EVIDENCE_RETENTION_FACTOR, fpPrefix8, JOURNAL_KEEP_PER_ACCOUNT, type JournalEntry, type JournalOrigin, type JournalOutcome, type AttemptRecord, type RefreshAccount, type RefreshAttemptDto, type RefreshAttemptQuery, type RefreshGuardBackend, type RefreshLockHandle, type RefreshSummaryRow } from "./refresh-guard.ts";

const POLL_MS = 100;
/** Pause before the next attempt on a fresh connection after a slow or failed lock call. */
const RETRY_PAUSE_MS = 250;
/**
 * Size of the backend's own pool, used only when no shared pool is given (the short-lived CLI commands). The size is 10
 * so that up to 8 refresh locks can be held at once. The idle timeout closes connections that no lock holder uses.
 */
const OWN_POOL_MAX = 10;
const OWN_POOL = { ...pgPoolOptions(), max: OWN_POOL_MAX };
/** Free connections kept in the pool for retention and for any queries that need the pool. */
const FREE_CONNECTIONS = 2;

/** Concurrent lock holders for a pool of `poolMax` connections: each pins one reserved connection, and two stay free. */
export const maxHoldersFor = (poolMax: number): number => Math.max(1, poolMax - FREE_CONNECTIONS);

const lockName = (a: RefreshAccount): string => `ais-gateway-refresh:${a.provider}/${a.identity}`;
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(v as string).toISOString());

// biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
const toEntry = (r: any): JournalEntry => ({
  id: Number(r.id),
  ts: iso(r.ts),
  provider: r.provider,
  identity: r.identity,
  holder: r.holder,
  oldFp: r.old_fp,
  ...(r.attempt_id ? { attemptId: r.attempt_id as string } : {}),
  ...(r.replica ? { replica: r.replica as string } : {}),
  ...(r.pod_started_at ? { podStartedAt: iso(r.pod_started_at) } : {}),
  ...(r.seq !== null && r.seq !== undefined ? { seq: Number(r.seq) } : {}),
  ...(r.resolved_replica ? { resolvedReplica: r.resolved_replica as string } : {}),
  ...(r.resolved_seq !== null && r.resolved_seq !== undefined ? { resolvedSeq: Number(r.resolved_seq) } : {}),
  ...(r.new_fp !== null ? { newFp: r.new_fp } : {}),
  ...(r.outcome !== null ? { outcome: r.outcome as JournalOutcome } : {}),
  ...(r.code !== null && r.code !== undefined ? { code: r.code as string } : {}),
});

export interface PoolState {
  inUse: number;
  max: number;
  waiting: number;
  holders: Array<{ account: string; heldMs: number }>;
}

export interface PgRefreshBackendOptions {
  /**
   * Pool for the queries that need no pinned connection (`resolveFresh`, `summary`, `prune`): the TRANSACTION route.
   * Without it they use `sql`, as before the split. The lock itself always uses `sql`: a session advisory lock needs one
   * connection for its whole life, so `sql` must be the SESSION route.
   */
  txSql?: SQL;
  /**
   * Lock holders allowed at once. Set when the routes are split: the session pool then serves ONLY lock holders, so every
   * connection can be one (no free connections are kept back). Without it: pool size minus two, as before the split.
   */
  holders?: number;
  /** Workload label of the busy counter. */
  workload?: string;
  metrics?: DatabaseMetrics;
}

/**
 * Refresh lock and journal in the gateway's PostgreSQL. The lock is a session-level advisory lock on a reserved
 * connection (SESSION route): it is exclusive across every replica and process, and the database drops it if the holder dies.
 * The journal queries run on that same reserved connection, so a holder never needs a second pool connection (no
 * pool deadlock), and at most `maxHolders` locks are held at once. Every call is bounded in time on the client; no startup
 * parameter is sent (a connection pooler such as PgBouncer rejects unknown ones, which left every refresh unguarded), and the
 * server-side statement_timeout is only set best-effort with SET on the reserved connection.
 */
export class PgRefreshBackend implements RefreshGuardBackend {
  private readonly sql: SQL;
  /** Pool of the statements that need no pinned connection. Equals `sql` unless the routes are split. */
  private readonly txSql: SQL;
  private readonly ownsSql: boolean;
  private readonly maxHolders: number;
  private readonly workload: string;
  private readonly metrics: DatabaseMetrics;
  private holders = 0;
  private readonly waiters: Array<() => void> = [];
  /** Accounts whose lock a holder of THIS process works on now (account key to the holder's start time): one slot per account, never one per waiter. */
  private readonly active = new Map<string, number>();
  /** Per-account queues of this process: a second refresh of one login waits here, without a slot or a connection. */
  private readonly accountTails = new Map<string, Promise<void>>();
  /** Test and log seam: the pool state when a slot could not be had. */
  onPoolExhausted?: (state: PoolState) => void;

  /** Slots in use, waiters and the account of each holder (names only, no token). Exposed as gauges and in the `refresh_guard_pool` log line. */
  poolState(): PoolState {
    const now = Date.now();
    return { inUse: this.holders, max: this.maxHolders, waiting: this.waiters.length, holders: [...this.active.entries()].map(([account, since]) => ({ account, heldMs: now - since })) };
  }

  /**
   * `sql` is the process-wide pool. The backend then never closes it, and `poolMax` (its size, default from the
   * environment) sets how many locks can be held at once. Without `sql` the backend opens and owns its own pool.
   */
  constructor(url: string, private readonly callMs = BACKEND_CALL_TIMEOUT_MS, sql?: SQL, poolMax: number = pgPoolOptions().max, opts: PgRefreshBackendOptions = {}) {
    this.ownsSql = !sql;
    this.sql = sql ?? new SQL(url, OWN_POOL);
    this.txSql = opts.txSql ?? this.sql;
    this.workload = opts.workload ?? "gateway";
    this.metrics = opts.metrics ?? databaseMetrics;
    this.maxHolders = opts.holders !== undefined ? Math.max(1, opts.holders) : maxHoldersFor(sql ? poolMax : OWN_POOL_MAX);
  }

  /** Closes the backend's own pool. A shared pool stays open. */
  async close(): Promise<void> {
    if (this.ownsSql) await this.sql.close();
  }

  /** Names the holders and the waiters for the "no free guard connection" error (provider/identity and seconds, never a token). */
  private slotReport(): string {
    const st = this.poolState();
    const held = st.holders.map((h) => `${h.account} ${Math.round(h.heldMs / 1000)}s`);
    const shown = held.length <= 6 ? held.join(", ") : `${held.slice(0, 6).join(", ")}, +${held.length - 6} more`;
    return `max ${st.max}; held by ${held.length ? shown : "none"}; ${st.waiting} waiting`;
  }

  private async takeSlot(deadline: number, account: RefreshAccount): Promise<void> {
    if (this.holders < this.maxHolders) {
      this.holders += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        try {
          this.onPoolExhausted?.(this.poolState());
        } catch {
          // a logger that throws never changes the error
        }
        reject(new SwapLockError(`refresh lock for ${account.provider}/${account.identity}: no free guard connection (${this.slotReport()})`, lockName(account), true));
      }, Math.max(0, deadline - Date.now()));
      const grant = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(grant);
    });
    // The releasing holder handed its slot over: holders is unchanged.
  }

  private freeSlot(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.holders -= 1;
  }

  /**
   * One account is worked on by one holder at a time in this process: later callers queue here, holding neither a slot nor a
   * connection, so a login that is busy never uses up the guard connections that the other logins need.
   */
  async acquire(account: RefreshAccount, timeoutMs: number): Promise<RefreshLockHandle> {
    const key = `${account.provider}/${account.identity}`;
    const queuedAt = Date.now();
    const behindHolder = this.accountTails.has(key);
    // Waiting behind another holder of the same login in this process counts as a busy lock, as polling the database lock does.
    if (behindHolder) this.metrics.refreshLockBusyInc(this.workload);
    const prev = this.accountTails.get(key) ?? Promise.resolve();
    let open!: () => void;
    const mine = new Promise<void>((r) => (open = r));
    const tail = prev.then(() => mine);
    this.accountTails.set(key, tail);
    void tail.then(() => {
      if (this.accountTails.get(key) === tail) this.accountTails.delete(key);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const turn = await Promise.race([
      prev.then(() => "turn" as const),
      new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), timeoutMs))),
    ]);
    clearTimeout(timer);
    if (turn === "timeout") {
      // Our place in the queue is passed on once the holders before us are done; we never held anything.
      void prev.then(open);
      throw new SwapLockError(`refresh lock for ${account.provider}/${account.identity} busy for ${timeoutMs} ms`, lockName(account), true);
    }
    try {
      const handle = await this.acquireSlot(account, Math.max(1, timeoutMs - (Date.now() - queuedAt)), queuedAt, behindHolder);
      this.active.set(key, Date.now());
      let freed = false;
      const free = (): void => {
        if (freed) return;
        freed = true;
        this.active.delete(key);
        open();
      };
      return {
        ...handle,
        contended: handle.contended || behindHolder,
        release: async () => {
          try {
            await handle.release();
          } finally {
            free();
          }
        },
      };
    } catch (err) {
      open();
      throw err;
    }
  }

  private async acquireSlot(account: RefreshAccount, timeoutMs: number, queuedAt: number, alreadyCounted: boolean): Promise<RefreshLockHandle> {
    const name = lockName(account);
    const started = queuedAt;
    const deadline = Date.now() + timeoutMs;
    await this.takeSlot(deadline, account);
    let conn: Awaited<ReturnType<SQL["reserve"]>> | undefined;
    let contended = this.holders >= this.maxHolders && Date.now() - started > 0;
    // The busy counter counts once per acquire: a wait behind a holder in this process was counted already.
    let busyCounted = alreadyCounted;
    const countBusy = (): void => {
      if (busyCounted) return;
      busyCounted = true;
      this.metrics.refreshLockBusyInc(this.workload);
    };
    if (contended) countBusy();
    const timedOut = (): SwapLockError => new SwapLockError(`refresh lock for ${account.provider}/${account.identity} busy for ${timeoutMs} ms`, name, true);
    /** Ends a connection that may still hold the lock (or hang): it is never returned to the pool. */
    const endConn = async (dead: typeof conn): Promise<void> => {
      if (dead) await Promise.race([dead.close().catch(() => undefined), new Promise((r) => setTimeout(r, this.callMs))]);
    };
    try {
      if (Date.now() >= deadline) throw timedOut();
      // A slow or failed call (a database restart, a failover) is retried on a fresh connection while the lock deadline lasts,
      // never on the same one: a lock query that arrives late could still take the lock on the old session.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const reserving = this.sql.reserve();
          try {
            conn = await bounded(reserving, Math.min(this.callMs, Math.max(1, deadline - Date.now())), "guard connection");
          } catch (err) {
            // A connection that arrives after we gave up goes back to the pool instead of leaking.
            reserving.then((late) => late.release(), () => undefined);
            throw err;
          }
          const c = conn;
          // Server-side bound too, where the server allows a SET (never a startup parameter); the client timeout is what is relied on.
          await bounded(c.unsafe(`SET statement_timeout = ${Math.trunc(this.callMs)}`), this.callMs, "guard setup").catch(() => undefined);
          for (;;) {
            if (Date.now() >= deadline) throw timedOut();
            const rows = await bounded(c`SELECT pg_try_advisory_lock(hashtextextended(${name}, 0)) AS got`, this.callMs, "guard lock");
            if (rows[0]?.got === true) break;
            contended = true;
            countBusy();
            if (Date.now() >= deadline) throw timedOut();
            await new Promise((r) => setTimeout(r, POLL_MS));
          }
          break;
        } catch (err) {
          await endConn(conn);
          conn = undefined;
          if (err instanceof SwapLockError || Date.now() + RETRY_PAUSE_MS >= deadline) throw err;
          await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS * Math.min(attempt + 1, 4)));
        }
      }
    } catch (err) {
      this.freeSlot();
      throw err;
    }
    const c = conn;
    let released = false;
    return {
      waitedMs: Date.now() - started,
      contended,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await bounded(c`SELECT pg_advisory_unlock(hashtextextended(${name}, 0))`, this.callMs, "guard unlock");
          // A connection whose RESET failed or timed out may still carry the bound: end it rather than return it to the pool.
          const reset = await bounded(c.unsafe("RESET statement_timeout"), this.callMs, "guard reset").then(() => true, () => false);
          if (reset) c.release();
          else await Promise.race([c.close().catch(() => undefined), new Promise((r) => setTimeout(r, this.callMs))]);
        } catch (err) {
          // An unlock that failed would leave the lock on a pooled connection: end the session, which frees it.
          await Promise.race([c.close().catch(() => undefined), new Promise((r) => setTimeout(r, this.callMs))]);
          throw err;
        } finally {
          this.freeSlot();
        }
      },
      findByOldFp: async (fp) => {
        const rows = await c`
          SELECT id, ts, provider, identity, holder, old_fp, new_fp, outcome, code, replica, pod_started_at, seq, resolved_replica, resolved_seq, attempt_id
          FROM gateway_refresh_journal
          WHERE provider = ${account.provider} AND identity = ${account.identity} AND old_fp = ${fp}
          ORDER BY id DESC`;
        return rows.map(toEntry);
      },
      attemptOutcome: async (attemptId) => {
        const rows = await this.txSql`SELECT outcome FROM gateway_refresh_attempts WHERE attempt_id = ${attemptId}::uuid`;
        return rows[0]?.outcome ?? undefined;
      },
      recentByFp: async (fp, limit) => {
        const rows = await c`
          SELECT id, ts, provider, identity, holder, old_fp, new_fp, outcome, code, replica, pod_started_at, seq, resolved_replica, resolved_seq, attempt_id
          FROM gateway_refresh_journal
          WHERE provider = ${account.provider} AND identity = ${account.identity} AND (old_fp = ${fp} OR new_fp = ${fp})
          ORDER BY id DESC LIMIT ${limit}`;
        return rows.map(toEntry);
      },
      closeStale: async (currentFp) => {
        const rows = await c`
          UPDATE gateway_refresh_journal
          SET outcome = 'recovered', new_fp = ${currentFp}, resolved_at = now()
          WHERE provider = ${account.provider} AND identity = ${account.identity} AND outcome IS NULL AND old_fp <> ${currentFp}
          RETURNING id`;
        return rows.length;
      },
      claim: async (oldFp, holder, origin?: JournalOrigin, attemptId?: string) => {
        const rows = await c`
          INSERT INTO gateway_refresh_journal (provider, identity, holder, old_fp, replica, pod_started_at, seq, attempt_id)
          VALUES (${account.provider}, ${account.identity}, ${holder}, ${oldFp}, ${origin?.replica ?? null}, ${origin?.podStartedAt ?? null}, ${origin?.seq ?? null}, ${attemptId ?? null})
          RETURNING id`;
        return Number(rows[0].id);
      },
      resolve: async (id, outcome, newFp, code, origin) => {
        await c`
          UPDATE gateway_refresh_journal
          SET outcome = ${outcome}, new_fp = COALESCE(${newFp ?? null}, new_fp), code = COALESCE(${code ?? null}, code), resolved_at = now(),
              resolved_replica = ${origin?.replica ?? null}, resolved_seq = ${origin?.seq ?? null}
          WHERE id = ${id}`;
      },
      // The lock's own connection may be the broken one: retries go through the pool (two connections are kept free for this).
      resolveFresh: async (id, outcome, newFp, code, origin) => {
        await this.txSql`
          UPDATE gateway_refresh_journal
          SET outcome = ${outcome}, new_fp = COALESCE(${newFp ?? null}, new_fp), code = COALESCE(${code ?? null}, code), resolved_at = now(),
              resolved_replica = ${origin?.replica ?? null}, resolved_seq = ${origin?.seq ?? null}
          WHERE id = ${id}`;
      },
    };
  }

  /** Upserts one attempt row on the transaction route (never on a lock connection). Later calls fill in more columns. */
  async recordAttempt(r: AttemptRecord): Promise<void> {
    await this.txSql`
      INSERT INTO gateway_refresh_attempts (attempt_id, provider, identity, replica, pod_started_at, claim_ts, send_ts, response_ts, status, code, outcome, reason, old_fp, new_fp, duration_ms)
      VALUES (${r.attemptId}, ${r.provider}, ${r.identity}, ${r.replica}, ${r.podStartedAt}, ${r.claimTs ?? null}, ${r.sendTs ?? null}, ${r.responseTs ?? null}, ${r.status ?? null}, ${r.code ?? null}, ${r.outcome ?? null}, ${r.reason?.slice(0, 200) ?? null}, ${r.oldFp ?? null}, ${r.newFp ?? null}, ${r.durationMs ?? null})
      ON CONFLICT (attempt_id) DO UPDATE SET
        claim_ts = COALESCE(EXCLUDED.claim_ts, gateway_refresh_attempts.claim_ts),
        send_ts = COALESCE(EXCLUDED.send_ts, gateway_refresh_attempts.send_ts),
        response_ts = COALESCE(EXCLUDED.response_ts, gateway_refresh_attempts.response_ts),
        status = COALESCE(EXCLUDED.status, gateway_refresh_attempts.status),
        code = COALESCE(EXCLUDED.code, gateway_refresh_attempts.code),
        outcome = COALESCE(EXCLUDED.outcome, gateway_refresh_attempts.outcome),
        reason = COALESCE(EXCLUDED.reason, gateway_refresh_attempts.reason),
        old_fp = COALESCE(EXCLUDED.old_fp, gateway_refresh_attempts.old_fp),
        new_fp = COALESCE(EXCLUDED.new_fp, gateway_refresh_attempts.new_fp),
        duration_ms = COALESCE(EXCLUDED.duration_ms, gateway_refresh_attempts.duration_ms),
        updated_at = now()`;
  }

  /** Lock-free read of journal entries for one account and refresh-token fingerprint (transaction route, no lock). */
  async findByOldFp(account: RefreshAccount, fp: string): Promise<JournalEntry[]> {
    const rows = await bounded(
      this.txSql`
        SELECT id, ts, provider, identity, holder, old_fp, new_fp, outcome, code, replica, pod_started_at, seq, resolved_replica, resolved_seq, attempt_id
        FROM gateway_refresh_journal
        WHERE provider = ${account.provider} AND identity = ${account.identity} AND old_fp = ${fp}
        ORDER BY id DESC`,
      this.callMs,
      "journal read",
    );
    return rows.map(toEntry);
  }

  /** Read-only recent refresh attempts (transaction route, no lock). Never returns raw tokens or full fingerprints. */
  async recentAttempts(query: RefreshAttemptQuery = {}): Promise<RefreshAttemptDto[]> {
    const limit = Math.max(1, Math.min(200, Math.trunc(query.limit ?? 50)));
    const provider = query.provider?.trim() || null;
    const identity = query.identity?.trim() || null;
    const rows = await bounded(
      this.txSql`
        SELECT provider, identity, replica, claim_ts, outcome, status, code, reason, old_fp, new_fp, duration_ms
        FROM gateway_refresh_attempts
        WHERE (${provider}::text IS NULL OR provider = ${provider})
          AND (${identity}::text IS NULL OR identity = ${identity})
        ORDER BY COALESCE(response_ts, claim_ts, updated_at) DESC
        LIMIT ${limit}`,
      10_000,
      "refresh attempts read",
    );
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    return (rows as any[]).map((r) => ({
      provider: String(r.provider),
      identity: String(r.identity),
      replica: String(r.replica),
      claimTs: r.claim_ts ? iso(r.claim_ts) : null,
      outcome: typeof r.outcome === "string" ? r.outcome : null,
      status: r.status !== null && r.status !== undefined ? Number(r.status) : null,
      code: typeof r.code === "string" ? r.code : null,
      reason: typeof r.reason === "string" ? r.reason.slice(0, 120) : null,
      oldFpPrefix: fpPrefix8(typeof r.old_fp === "string" ? r.old_fp : null),
      newFpPrefix: fpPrefix8(typeof r.new_fp === "string" ? r.new_fp : null),
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
    }));
  }

  /** Newest `refreshed` row and newest `failed` or `dead` row per account (index scan per account, no lock). */
  async summary(): Promise<RefreshSummaryRow[]> {
    const refreshed = await bounded(
      this.txSql`
        SELECT DISTINCT ON (provider, identity) provider, identity, id, ts, holder, new_fp
        FROM gateway_refresh_journal WHERE outcome = 'refreshed'
        ORDER BY provider, identity, id DESC`,
      10_000,
      "journal summary",
    );
    const errors = await bounded(
      this.txSql`
        SELECT DISTINCT ON (provider, identity) provider, identity, id, ts, holder, outcome, code, old_fp
        FROM gateway_refresh_journal WHERE outcome IN ('failed', 'dead')
        ORDER BY provider, identity, id DESC`,
      10_000,
      "journal summary",
    );
    const interrupted = await bounded(
      this.txSql`
        SELECT DISTINCT ON (provider, identity) provider, identity, id, ts, holder, old_fp
        FROM gateway_refresh_journal WHERE outcome = 'interrupted'
        ORDER BY provider, identity, id DESC`,
      10_000,
      "journal summary",
    );
    const rows = new Map<string, RefreshSummaryRow>();
    const row = (provider: string, identity: string): RefreshSummaryRow => {
      const key = `${provider}\u0000${identity}`;
      const found = rows.get(key) ?? { provider, identity };
      rows.set(key, found);
      return found;
    };
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    for (const r of refreshed as any[]) row(r.provider, r.identity).refreshed = { id: Number(r.id), ts: iso(r.ts), holder: r.holder, ...(r.new_fp !== null && r.new_fp !== undefined ? { newFp: r.new_fp as string } : {}) };
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    for (const r of errors as any[]) row(r.provider, r.identity).error = { id: Number(r.id), ts: iso(r.ts), holder: r.holder, outcome: r.outcome as "failed" | "dead", oldFp: r.old_fp, ...(r.code !== null && r.code !== undefined ? { code: r.code as string } : {}) };
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    for (const r of interrupted as any[]) {
      const found = row(r.provider, r.identity);
      // Only while no later refresh succeeded: a `refreshed` row after it means the login moved on.
      if (!found.refreshed || Number(r.id) > found.refreshed.id) found.atRisk = { id: Number(r.id), ts: iso(r.ts), holder: r.holder, oldFp: r.old_fp };
    }
    return [...rows.values()];
  }

  /**
   * Deletes resolved rows past the retention, beyond the newest JOURNAL_KEEP_PER_ACCOUNT per account. Open claims stay;
   * rotated-out evidence (refreshed, lost, interrupted) stays EVIDENCE_RETENTION_FACTOR times as long.
   */
  async prune(retentionMs: number): Promise<number> {
    const rows = await bounded(
      this.txSql`
        DELETE FROM gateway_refresh_journal WHERE id IN (
          SELECT id FROM (
            SELECT id, ts, outcome, row_number() OVER (PARTITION BY provider, identity ORDER BY id DESC) AS rn
            FROM gateway_refresh_journal
          ) t
          WHERE t.rn > ${JOURNAL_KEEP_PER_ACCOUNT}
            AND t.outcome IS NOT NULL
            AND t.ts < now() - make_interval(secs => ${retentionMs / 1000} * CASE WHEN t.outcome IN ('refreshed', 'lost', 'interrupted', 'dead') THEN ${EVIDENCE_RETENTION_FACTOR} ELSE 1 END)
        ) RETURNING id`,
      30_000,
      "journal retention",
    );
    // Attempt rows follow the evidence retention of the journal (a year by default).
    await bounded(this.txSql`DELETE FROM gateway_refresh_attempts WHERE updated_at < now() - make_interval(secs => ${(retentionMs * EVIDENCE_RETENTION_FACTOR) / 1000})`, 30_000, "journal retention").catch(() => undefined);
    return rows.length;
  }
}
