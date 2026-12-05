import { SQL } from "bun";
import { type DatabaseMetrics, databaseMetrics } from "./pg-db-metrics.ts";
import { instrumentSql } from "./pg-instrument.ts";
import { applicationName, type PgOptions } from "./pg-routes.ts";
import { bounded } from "./refresh-guard.ts";

const LEADER_LOCK = "ais-gateway-leader";

/** The role label of the leader gauge. One role exists today. */
export const GATEWAY_LEADER_ROLE = "gateway";

export interface PgLeaderOptions {
  /** Workload label of the leader gauge and the connection's application_name (`<workload>-session`). */
  workload?: string;
  role?: string;
  metrics?: DatabaseMetrics;
  /** A ready SQL object (a test fake). The leader then never closes it. Without it the leader opens its own one-connection pool on `url`. */
  sql?: SQL;
  /** Count statements (the session route counters). Default false: the plain one-connection pool of before the split. */
  instrumented?: boolean;
  /** Send `application_name` (`<workload>-session`). Default false. */
  named?: boolean;
  /** Test seam: replaces `new SQL`. Receives the options, including the `onclose` hook. */
  open?: (url: string, options: PgOptions) => SQL;
}

/** Options of the leader's own pool: one connection, a close hook, and (only when asked) `application_name`. */
export function leaderSqlOptions(workload: string, named: boolean, onclose: () => void): PgOptions {
  return { max: 1, ...(named ? { connection: { application_name: applicationName(workload, "session") } } : {}), onclose };
}

/**
 * One leader among the gateway replicas: a session-level advisory lock on a reserved connection. The leader runs the idle
 * keep-alive pass and writes the ownership heartbeat; every replica serves and refreshes on demand (the refresh guard keeps
 * those safe). A leader that dies loses its session, so the database frees the lock and another replica takes it on its
 * next try. A connection error drops leadership at once.
 *
 * This is SESSION-route work: `url` must be a direct or session-mode URL, never a transaction pooler. The lock lives as long
 * as the one reserved connection, which the leader keeps open for its whole life (a pinned session; it has no lifetime limit).
 */
export class PgLeader {
  private readonly sql: SQL;
  private readonly ownsSql: boolean;
  private conn: Awaited<ReturnType<SQL["reserve"]>> | undefined;
  private leader = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private stopping = false;
  private readonly workload: string;
  private readonly role: string;
  private readonly metrics: DatabaseMetrics;

  constructor(url: string, private readonly tryMs = 10_000, private readonly callMs = 5_000, opts: PgLeaderOptions = {}) {
    this.workload = opts.workload ?? "gateway";
    this.role = opts.role ?? GATEWAY_LEADER_ROLE;
    this.metrics = opts.metrics ?? databaseMetrics;
    this.ownsSql = !opts.sql;
    if (opts.sql) this.sql = opts.sql;
    else {
      // The close hook drops leadership at once when the session is lost, instead of at the next tick (up to `tryMs` later).
      const open = opts.open ?? ((u: string, o: PgOptions) => new SQL(u, o));
      const raw = open(url, leaderSqlOptions(this.workload, opts.named === true, () => this.connectionLost()));
      // Counted on the session route (only when instrumented), so the dashboard shows it next to the lock holders.
      this.sql = opts.instrumented ? instrumentSql(raw, { workload: this.workload, route: "session", metrics: this.metrics }) : raw;
    }
    this.metrics.setLeader(this.workload, this.role, false);
  }

  isLeader(): boolean {
    return this.leader;
  }

  /** The server closed the leader's session: the advisory lock is gone, so this replica is no longer the leader. */
  private connectionLost(): void {
    if (this.stopping) return;
    const c = this.conn;
    this.conn = undefined;
    this.setLeader(false);
    // Best effort: free the dead handle. The next tick reserves a new connection.
    if (c) void Promise.resolve(c.close()).catch(() => undefined);
  }

  private setLeader(value: boolean): void {
    this.leader = value;
    this.metrics.setLeader(this.workload, this.role, value);
  }

  /** One attempt (also checks that a held lock's connection still answers). */
  async tick(): Promise<boolean> {
    if (this.busy) return this.leader;
    this.busy = true;
    try {
      this.conn ??= await bounded(this.sql.reserve(), this.callMs, "leader connection");
      const c = this.conn;
      if (this.leader) {
        await bounded(c`SELECT 1`, this.callMs, "leader ping");
        return true;
      }
      const rows = await bounded(c`SELECT pg_try_advisory_lock(hashtextextended(${LEADER_LOCK}, 0)) AS got`, this.callMs, "leader lock");
      this.setLeader(rows[0]?.got === true);
    } catch {
      this.setLeader(false);
      const c = this.conn;
      this.conn = undefined;
      if (c) await Promise.race([c.close().catch(() => undefined), new Promise((r) => setTimeout(r, this.callMs))]);
    } finally {
      this.busy = false;
    }
    return this.leader;
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.tryMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    const held = this.leader;
    this.setLeader(false);
    const c = this.conn;
    this.conn = undefined;
    // Free the lock at once. Closing the connection frees it too, but only after the server ends the session.
    if (c && held) await bounded(c`SELECT pg_advisory_unlock(hashtextextended(${LEADER_LOCK}, 0))`, this.callMs, "leader unlock").catch(() => undefined);
    if (c) await Promise.race([c.close().catch(() => undefined), new Promise((r) => setTimeout(r, this.callMs))]);
    if (this.ownsSql) await this.sql.close().catch(() => undefined);
  }
}
