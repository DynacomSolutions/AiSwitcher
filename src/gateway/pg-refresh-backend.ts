import { SQL } from "bun";
import { SwapLockError } from "../identities/claude-swap-lock.ts";
import { type DatabaseMetrics, databaseMetrics } from "./pg-db-metrics.ts";
import { pgPoolOptions } from "./pg-pool.ts";
import { bounded, BACKEND_CALL_TIMEOUT_MS, EVIDENCE_RETENTION_FACTOR, JOURNAL_KEEP_PER_ACCOUNT, type JournalEntry, type JournalOutcome, type RefreshAccount, type RefreshGuardBackend, type RefreshLockHandle, type RefreshSummaryRow } from "./refresh-guard.ts";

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
  ...(r.new_fp !== null ? { newFp: r.new_fp } : {}),
  ...(r.outcome !== null ? { outcome: r.outcome as JournalOutcome } : {}),
  ...(r.code !== null && r.code !== undefined ? { code: r.code as string } : {}),
});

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
  private readonly waiters: Array<{ grant: () => void; account: RefreshAccount }> = [];
  /** Who holds a slot now and since when. Names only: it feeds the "no free guard connection" error and log line. */
  private readonly held = new Set<{ account: RefreshAccount; since: number }>();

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

  /** One line that names the holders and the waiters (provider/identity, never a token), for the "no free guard connection" error. */
  private slotReport(): string {
    const now = Date.now();
    const names = (list: string[]): string => (list.length <= 6 ? list.join(", ") : `${list.slice(0, 6).join(", ")}, +${list.length - 6} more`);
    const heldBy = [...this.held].map((h) => `${h.account.provider}/${h.account.identity} ${Math.round((now - h.since) / 1000)}s`);
    const waiting = this.waiters.map((w) => `${w.account.provider}/${w.account.identity}`);
    return `max ${this.maxHolders}; held by ${heldBy.length ? names(heldBy) : "none"}; ${waiting.length} waiting${waiting.length ? `: ${names(waiting)}` : ""}`;
  }

  private async takeSlot(deadline: number, account: RefreshAccount): Promise<{ account: RefreshAccount; since: number }> {
    const own = (): { account: RefreshAccount; since: number } => {
      const rec = { account, since: Date.now() };
      this.held.add(rec);
      return rec;
    };
    if (this.holders < this.maxHolders) {
      this.holders += 1;
      return own();
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const report = this.slotReport();
        const i = this.waiters.findIndex((w) => w.grant === grant);
        if (i >= 0) this.waiters.splice(i, 1);
        console.warn(JSON.stringify({ event: "refresh_lock_no_slot", provider: account.provider, identity: account.identity, replica: process.env.HOSTNAME ?? "gateway", code: "guard_slots_full", maxHolders: this.maxHolders, report }));
        reject(new SwapLockError(`refresh lock for ${account.provider}/${account.identity}: no free guard connection (${report})`, lockName(account), true));
      }, Math.max(0, deadline - Date.now()));
      const grant = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push({ grant, account });
    });
    // The releasing holder handed its slot over: holders is unchanged.
    return own();
  }

  private freeSlot(rec: { account: RefreshAccount; since: number }): void {
    this.held.delete(rec);
    const next = this.waiters.shift();
    if (next) next.grant();
    else this.holders -= 1;
  }

  async acquire(account: RefreshAccount, timeoutMs: number): Promise<RefreshLockHandle> {
    const name = lockName(account);
    const started = Date.now();
    const deadline = started + timeoutMs;
    const slot = await this.takeSlot(deadline, account);
    let conn: Awaited<ReturnType<SQL["reserve"]>> | undefined;
    let contended = this.holders >= this.maxHolders && Date.now() - started > 0;
    let busyCounted = false;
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
      this.freeSlot(slot);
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
          this.freeSlot(slot);
        }
      },
      findByOldFp: async (fp) => {
        const rows = await c`
          SELECT id, ts, provider, identity, holder, old_fp, new_fp, outcome, code
          FROM gateway_refresh_journal
          WHERE provider = ${account.provider} AND identity = ${account.identity} AND old_fp = ${fp}
          ORDER BY id DESC`;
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
      claim: async (oldFp, holder) => {
        const rows = await c`
          INSERT INTO gateway_refresh_journal (provider, identity, holder, old_fp)
          VALUES (${account.provider}, ${account.identity}, ${holder}, ${oldFp})
          RETURNING id`;
        return Number(rows[0].id);
      },
      resolve: async (id, outcome, newFp, code) => {
        await c`
          UPDATE gateway_refresh_journal
          SET outcome = ${outcome}, new_fp = COALESCE(${newFp ?? null}, new_fp), code = COALESCE(${code ?? null}, code), resolved_at = now()
          WHERE id = ${id}`;
      },
      // The lock's own connection may be the broken one: retries go through the pool (two connections are kept free for this).
      resolveFresh: async (id, outcome, newFp, code) => {
        await this.txSql`
          UPDATE gateway_refresh_journal
          SET outcome = ${outcome}, new_fp = COALESCE(${newFp ?? null}, new_fp), code = COALESCE(${code ?? null}, code), resolved_at = now()
          WHERE id = ${id}`;
      },
    };
  }

  /** Newest `refreshed` row and newest `failed` or `dead` row per account (index scan per account, no lock). */
  async summary(): Promise<RefreshSummaryRow[]> {
    const refreshed = await bounded(
      this.txSql`
        SELECT DISTINCT ON (provider, identity) provider, identity, id, ts, holder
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
    const rows = new Map<string, RefreshSummaryRow>();
    const row = (provider: string, identity: string): RefreshSummaryRow => {
      const key = `${provider}\u0000${identity}`;
      const found = rows.get(key) ?? { provider, identity };
      rows.set(key, found);
      return found;
    };
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    for (const r of refreshed as any[]) row(r.provider, r.identity).refreshed = { id: Number(r.id), ts: iso(r.ts), holder: r.holder };
    // biome-ignore lint/suspicious/noExplicitAny: driver rows are untyped
    for (const r of errors as any[]) row(r.provider, r.identity).error = { id: Number(r.id), ts: iso(r.ts), holder: r.holder, outcome: r.outcome as "failed" | "dead", oldFp: r.old_fp, ...(r.code !== null && r.code !== undefined ? { code: r.code as string } : {}) };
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
    return rows.length;
  }
}
