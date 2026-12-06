import { SQL } from "bun";
import { type DatabaseMetrics, databaseMetrics } from "./pg-db-metrics.ts";
import { instrumentSql } from "./pg-instrument.ts";
import { applicationName, type PgOptions } from "./pg-routes.ts";
import { bounded } from "./refresh-guard.ts";

const LEADER_LOCK = "ais-gateway-leader";

/** The role label of the leader gauge. One role exists today. */
export const GATEWAY_LEADER_ROLE = "gateway";

export interface PgLeaderOptions {
  /** Called when this replica gains or loses the leader lock. */
  onChange?: (leader: boolean) => void;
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
  private readonly openSql: (generation: number) => SQL;
  private readonly ownsSql: boolean;
  private sql: SQL | undefined;
  private generation = 0;
  private conn: Awaited<ReturnType<SQL["reserve"]>> | undefined;
  private leader = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private stopping = false;
  private readonly workload: string;
  private readonly role: string;
  private readonly metrics: DatabaseMetrics;
  private readonly onChange: ((leader: boolean) => void) | undefined;

  constructor(url: string, private readonly tryMs = 10_000, private readonly callMs = 5_000, opts: PgLeaderOptions = {}) {
    this.onChange = opts.onChange;
    this.workload = opts.workload ?? "gateway";
    this.role = opts.role ?? GATEWAY_LEADER_ROLE;
    this.metrics = opts.metrics ?? databaseMetrics;
    this.ownsSql = !opts.sql;
    this.openSql = (generation) => {
      if (opts.sql) return opts.sql;
      const open = opts.open ?? ((u: string, o: PgOptions) => new SQL(u, o));
      // Bun reports a close on the pool, so give each session its own pool and close hook.
      const raw = open(url, leaderSqlOptions(this.workload, opts.named === true, () => {
        if (!this.stopping && generation === this.generation) void this.disconnect();
      }));
      // Counted on the session route (only when instrumented), so the dashboard shows it next to the lock holders.
      return opts.instrumented ? instrumentSql(raw, { workload: this.workload, route: "session", metrics: this.metrics }) : raw;
    };
    this.metrics.setLeader(this.workload, this.role, false);
  }

  isLeader(): boolean {
    return this.leader;
  }

  get connectionUp(): boolean {
    return this.conn !== undefined;
  }

  /** Clear this generation before closing it. No result or close from it can affect the next session. */
  private async disconnect(unlock = false): Promise<void> {
    const held = this.leader;
    const c = this.conn;
    const sql = this.sql;
    this.generation += 1;
    this.conn = undefined;
    this.sql = undefined;
    this.setLeader(false);
    if (c && held && unlock) await bounded(c`SELECT pg_advisory_unlock(hashtextextended(${LEADER_LOCK}, 0))`, this.callMs, "leader unlock").catch(() => undefined);
    const close = this.ownsSql ? sql?.close({ timeout: 0 }) : c?.close();
    if (close) await bounded(close, this.callMs, "leader close").catch(() => undefined);
  }

  private setLeader(value: boolean): void {
    const changed = this.leader !== value;
    this.leader = value;
    if (changed) {
      try {
        this.onChange?.(value);
      } catch {
        // a logger that throws never changes leadership
      }
    }
    this.metrics.setLeader(this.workload, this.role, value);
  }

  /** One attempt (also checks that a held lock's connection still answers). */
  async tick(): Promise<boolean> {
    if (this.busy || this.stopping) return this.leader;
    this.busy = true;
    const generation = this.generation;
    try {
      const sql = this.sql ??= this.openSql(generation);
      const c = this.conn ?? await bounded(sql.reserve(), this.callMs, "leader connection");
      if (generation !== this.generation) {
        if (!this.ownsSql) await bounded(c.close(), this.callMs, "leader close").catch(() => undefined);
        return false;
      }
      this.conn = c;
      if (this.leader) {
        await bounded(c`SELECT 1`, this.callMs, "leader ping");
        return this.leader;
      }
      const rows = await bounded(c`SELECT pg_try_advisory_lock(hashtextextended(${LEADER_LOCK}, 0)) AS got`, this.callMs, "leader lock");
      if (generation === this.generation) this.setLeader(rows[0]?.got === true);
    } catch {
      if (generation === this.generation) await this.disconnect();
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
    await this.disconnect(true);
  }
}
