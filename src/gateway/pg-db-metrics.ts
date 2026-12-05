import { Counter, Gauge, Histogram } from "./metrics.ts";
import type { StatementClass } from "./pg-statement-class.ts";

/**
 * Database route metrics. The names are provisional and live HERE ONLY, so a rename is one edit.
 * Components call the methods of `DatabaseMetrics`; none of them writes a metric name.
 */
export const DB_METRIC_NAMES = {
  /** Gauge per leader role: 1 when this replica leads. */
  leader: "ais_database_leader",
  /** Gauge: seconds since the last NOTIFY this process received. A synthetic event every 5 s keeps it low on a healthy listener. */
  notifyAge: "ais_database_notify_age_seconds",
  /** Counter: refresh lock attempts that found the lock held by another holder. */
  refreshLockBusy: "ais_database_refresh_lock_busy_total",
  /** Histogram (workload and route labels): seconds one database statement took. */
  operationSeconds: "ais_database_operation_seconds",
  /** Counter per workload, route and statement class. */
  statements: "ais_database_statements_total",
  /** Counter: session-only statements seen on the transaction route. The goal is that this stays at zero. */
  sessionOnTx: "ais_database_session_statement_on_tx_total",
  poolMax: "ais_pg_pool_max",
  operationsInflight: "ais_pg_operations_inflight",
  operationsInflightPeak: "ais_pg_operations_inflight_peak",
  dedicatedConnectionUp: "ais_pg_dedicated_connection_up",
} as const;

/** Route label values. `single` is the unsplit setup (no session URL set): one pool serves both kinds of work. */
export type DbRouteLabel = "session" | "tx" | "single";
export type PgPoolApp = "gateway-node" | "gateway-node-session" | "console" | "transcript-ship";
type DedicatedConnections = { listen: boolean; leader?: boolean };

interface PoolRegistration {
  startOperation?: () => () => void;
  unregister(): void;
}

interface PoolCapacity {
  max: number;
  trackOperations: boolean;
}

/** Seconds buckets for one statement: from a warm index read to a slow rollup chunk. */
export const OPERATION_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;

/** Interval of the synthetic NOTIFY that drives the notify age gauge. */
export const NOTIFY_HEARTBEAT_MS = 5_000;

export class DatabaseMetrics {
  private readonly leader = new Gauge(DB_METRIC_NAMES.leader, "1 when this replica holds the leader role.");
  private readonly refreshBusy = new Counter(DB_METRIC_NAMES.refreshLockBusy, "Refresh lock attempts that found the lock held by another holder.");
  private readonly statements = new Counter(DB_METRIC_NAMES.statements, "Statements run, by workload, database route and statement class.");
  private readonly sessionOnTx = new Counter(DB_METRIC_NAMES.sessionOnTx, "Session-only statements attempted on the transaction route (must stay at zero).");
  private readonly operations = new Map<string, Histogram>();
  private readonly notifyAges = new Map<string, () => number>();
  private readonly pools = new Map<PgPoolApp, { active: Set<PoolCapacity>; inflight: number; peak: number }>();

  registerPool(app: PgPoolApp, max: number, trackOperations: boolean): PoolRegistration {
    const state = this.pools.get(app) ?? { active: new Set<PoolCapacity>(), inflight: 0, peak: 0 };
    const pool = { max, trackOperations };
    state.active.add(pool);
    this.pools.set(app, state);
    const registration: PoolRegistration = { unregister: () => { state.active.delete(pool); } };
    if (trackOperations) {
      registration.startOperation = () => {
        state.inflight += 1;
        state.peak = Math.max(state.peak, state.inflight);
        return () => { state.inflight -= 1; };
      };
    }
    return registration;
  }

  renderPgPools(): string[] {
    const max = new Gauge(DB_METRIC_NAMES.poolMax, "Configured maximum connections for the PostgreSQL pool.");
    const inflight = new Gauge(DB_METRIC_NAMES.operationsInflight, "Unsettled operations on the main PostgreSQL pool, including driver queue time.");
    const peak = new Gauge(DB_METRIC_NAMES.operationsInflightPeak, "Highest number of unsettled main-pool operations since process start.");
    for (const [app, state] of this.pools) {
      const active = [...state.active];
      if (active.length > 0) max.set({ app }, active.reduce((sum, pool) => sum + pool.max, 0));
      if (active.some((pool) => pool.trackOperations)) {
        inflight.set({ app }, state.inflight);
        peak.set({ app }, state.peak);
      }
    }
    return [...max.render(), ...inflight.render(), ...peak.render()];
  }

  /** 1 when this replica leads `role`, else 0. */
  setLeader(workload: string, role: string, leads: boolean): void {
    this.leader.set({ workload, role }, leads ? 1 : 0);
  }

  /** Current value of the leader gauge, or undefined before the first set (tests). */
  leaderValue(workload: string, role: string): number | undefined {
    return this.leader.get({ workload, role });
  }

  refreshLockBusyInc(workload: string): void {
    this.refreshBusy.inc({ workload });
  }

  statement(workload: string, route: DbRouteLabel, cls: StatementClass): void {
    this.statements.inc({ workload, route, class: cls });
  }

  sessionStatementOnTx(workload: string, cls: StatementClass): void {
    this.sessionOnTx.inc({ workload, class: cls });
  }

  operation(workload: string, route: DbRouteLabel, seconds: number): void {
    const key = `${workload}\u0000${route}`;
    let h = this.operations.get(key);
    if (!h) {
      h = new Histogram(DB_METRIC_NAMES.operationSeconds, "Seconds one database statement took.", OPERATION_BUCKETS, { workload, route });
      this.operations.set(key, h);
    }
    h.observe(seconds);
  }

  /** `read` returns the seconds since the last NOTIFY of this process. It runs at render time. */
  setNotifyAgeSource(workload: string, read: () => number): () => void {
    this.notifyAges.set(workload, read);
    return () => void this.notifyAges.delete(workload);
  }

  /** Exposition lines. A section of `PrometheusMetrics` (`metrics.sections.push(() => dbMetrics.render())`). */
  render(dedicated?: DedicatedConnections): string[] {
    const age = new Gauge(DB_METRIC_NAMES.notifyAge, "Seconds since this process last received a NOTIFY.");
    for (const [workload, read] of this.notifyAges) age.set({ workload }, read());
    const out = [...this.leader.render(), ...age.render(), ...this.refreshBusy.render(), ...this.statements.render(), ...this.sessionOnTx.render()];
    let first = true;
    for (const h of this.operations.values()) {
      out.push(...h.render(first));
      first = false;
    }
    if (first) out.push(`# HELP ${DB_METRIC_NAMES.operationSeconds} Seconds one database statement took.`, `# TYPE ${DB_METRIC_NAMES.operationSeconds} histogram`);
    out.push(...this.renderPgPools());
    if (dedicated) {
      const up = new Gauge(DB_METRIC_NAMES.dedicatedConnectionUp, "1 while the gateway holds the dedicated PostgreSQL connection.");
      for (const [kind, held] of Object.entries(dedicated)) up.set({ app: "gateway-node", kind }, held ? 1 : 0);
      out.push(...up.render());
    }
    return out;
  }
}

/** The process-wide instance. The gateway registers its `render` on its metrics endpoint. */
export const databaseMetrics = new DatabaseMetrics();
