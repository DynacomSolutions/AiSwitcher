import { SQL } from "bun";
import { type DatabaseMetrics, type DbRouteLabel, type PgPoolApp, databaseMetrics } from "./pg-db-metrics.ts";
import { createRouteGuard, instrumentSql, type RouteGuardOptions } from "./pg-instrument.ts";
import { pgPoolOptions, sessionPgPoolMax } from "./pg-pool.ts";

/**
 * Two database routes.
 *
 * A transaction-mode pooler (PgBouncer, pgpool) gives a different server connection to each transaction. So work that
 * needs ONE connection cannot use it: LISTEN, session advisory locks (the refresh locks and the leader lock), a SET that
 * must persist, temp tables, `sql.reserve()`. That work uses the SESSION route (a direct or session-mode URL). All other
 * reads and writes use the TRANSACTION route. Transaction-local state (`SET LOCAL`, `pg_advisory_xact_lock`) stays inside an
 * explicit transaction.
 *
 * The session URL comes from its own variable. When it is unset the gateway behaves as before: ONE pool on the single URL
 * serves both kinds of work (route label `single`), nothing is split, and nothing else changes: no `application_name`, no
 * statement classification, no synthetic NOTIFY. (The LISTEN connection reports its close, so missed
 * notices are replayed. See `pg-listen.ts`.) When the session URL is set, two pools open (lazily: Bun connects on the
 * first statement), each with its own `application_name`, and the statement counters, guard and heartbeat run.
 *
 * Variables (the transaction URL is the existing one of each workload):
 *   AIS_GATEWAY_SESSION_DATABASE_URL     session route of `ais gateway serve` (transaction route: AIS_GATEWAY_DATABASE_URL)
 *   AIS_TRANSCRIPT_SESSION_DATABASE_URL  session route of `ais gateway transcript-ship` (transaction route: AIS_GATEWAY_DATABASE_URL)
 *   AIS_DATABASE_WORKLOAD                workload name for application_name and metric labels (default per entry point)
 *   AIS_GATEWAY_SESSION_PG_POOL_MAX      size of the session pool when split (default 2; the transaction pool keeps AIS_GATEWAY_PG_POOL_MAX)
 *   AIS_GATEWAY_PG_PREPARE               `0`, `false` or `off` turns prepared statements off on the transaction route (default: on, as Bun)
 *   AIS_GATEWAY_PG_APPLICATION_NAME      application_name switch. Default: sent only when split. A value other than `0`, `false`,
 *                                        `off` or `no` sends it on an unsplit pool too; an off value stops it on a split pool.
 *   AIS_DATABASE_METRICS                 `1` turns on the statement counters and timing wrapper on an unsplit pool (default: off)
 *   AIS_DATABASE_HEARTBEAT               `1` turns on the synthetic NOTIFY on an unsplit setup (default: off)
 */
export const GATEWAY_SESSION_URL_ENV = "AIS_GATEWAY_SESSION_DATABASE_URL";
export const TRANSCRIPT_SESSION_URL_ENV = "AIS_TRANSCRIPT_SESSION_DATABASE_URL";
export const WORKLOAD_ENV = "AIS_DATABASE_WORKLOAD";
export const PREPARE_ENV = "AIS_GATEWAY_PG_PREPARE";
export const APPLICATION_NAME_ENV = "AIS_GATEWAY_PG_APPLICATION_NAME";
export const METRICS_ENV = "AIS_DATABASE_METRICS";
export const HEARTBEAT_ENV = "AIS_DATABASE_HEARTBEAT";

type Env = Record<string, string | undefined>;

/** Bun SQL options of a Postgres pool. */
export type PgOptions = SQL.PostgresOrMySQLOptions;

const OFF = /^\s*(?:0|false|off|no)\s*$/i;
const ON = /^\s*(?:1|true|on|yes)\s*$/i;

/**
 * What runs beyond the plain pools. With the session URL unset every part is OFF unless its own variable asks for it, so
 * the default gateway sends the same startup parameters, runs the same statements and sets the same timers as before.
 */
export interface DbFeatures {
  /** Session URL set: two pools. */
  split: boolean;
  /** Send `application_name` on the connections. */
  named: boolean;
  /** Wrap the clients to count and time statements (and run the guard on the transaction route). */
  instrument: boolean;
  /** Run the synthetic NOTIFY heartbeat. */
  heartbeat: boolean;
}

export function dbFeaturesFromEnv(env: Env, split: boolean): DbFeatures {
  const nameVar = env[APPLICATION_NAME_ENV];
  const named = nameVar === undefined || nameVar.trim() === "" ? split : !OFF.test(nameVar);
  return {
    split,
    named,
    instrument: split || ON.test(env[METRICS_ENV] ?? ""),
    heartbeat: split || ON.test(env[HEARTBEAT_ENV] ?? ""),
  };
}

/** The session URL from `key`, or undefined when unset or blank (then the session route falls back to the transaction URL). */
export function sessionUrlFromEnv(env: Env, key: string): string | undefined {
  const v = env[key]?.trim();
  return v ? v : undefined;
}

/** Workload name for application_name and labels: the override, else `fallback`. Only `[a-z0-9._-]` survives, at most 40 characters. */
export function workloadFromEnv(env: Env, fallback: string): string {
  const raw = env[WORKLOAD_ENV]?.trim() || fallback;
  const clean = raw.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40);
  return clean || fallback;
}

/** Prepared statements on the transaction route. Default true (the Bun default, unchanged). Only an explicit off value turns them off. */
export function preparedStatementsFromEnv(env: Env): boolean {
  const raw = env[PREPARE_ENV];
  return raw === undefined ? true : !OFF.test(raw);
}

/** application_name of one route. Always `<workload>-session` or `<workload>-tx`; the unsplit pool is the plain workload name. */
export const applicationName = (workload: string, route: DbRouteLabel): string => (route === "single" ? workload : `${workload}-${route}`);

export interface RoutePoolExtra {
  /** Seconds. Tests give a short value to prove that a pinned session connection outlives a backend lifetime. Production leaves it out. */
  maxLifetimeS?: number;
}

/**
 * Bun SQL options of one route. The unsplit pool and the transaction pool keep the existing size. The session pool has its
 * own size. `application_name` is added only when `named` (see `dbFeaturesFromEnv`; the default for an unsplit pool is off).
 */
export function routePoolOptions(workload: string, route: DbRouteLabel, env: Env = process.env, extra: RoutePoolExtra = {}, named: boolean = dbFeaturesFromEnv(env, route !== "single").named): PgOptions & { max: number } {
  return {
    ...pgPoolOptions({}, env),
    ...(route === "session" ? { max: sessionPgPoolMax(env) } : {}),
    ...(named ? { connection: { application_name: applicationName(workload, route) } } : {}),
    // Only the route that serves ordinary statements can use prepared statements through a transaction pooler.
    ...(route !== "session" && !preparedStatementsFromEnv(env) ? { prepare: false } : {}),
    ...(extra.maxLifetimeS !== undefined ? { maxLifetime: extra.maxLifetimeS } : {}),
  };
}

export interface DbRoutes {
  close(): Promise<void>;
  /** Pool for every ordinary statement. On the unsplit setup this is also the session pool. */
  readonly tx: SQL;
  /** Pool for work that holds a connection (`reserve`): the refresh lock holders. */
  readonly session: SQL;
  /** True when a session URL was given, so the two pools are different objects. */
  readonly split: boolean;
  readonly txUrl: string;
  /** URL for dedicated session connections (the LISTEN connection and the leader lock). The transaction URL when unsplit. */
  readonly sessionUrl: string;
  readonly workload: string;
  /** What runs beyond the plain pools (all off on the default, unsplit setup). */
  readonly features: DbFeatures;
}

export interface DbRoutesInit {
  txUrl: string;
  sessionUrl?: string | undefined;
  workload: string;
  env?: Env;
  metrics?: DatabaseMetrics;
  metricsApp?: Extract<PgPoolApp, "gateway-node" | "transcript-ship">;
  guard?: RouteGuardOptions;
  poolExtra?: { session?: RoutePoolExtra; tx?: RoutePoolExtra };
  /** Test seam: replaces `new SQL`. */
  open?: (url: string, options: PgOptions) => SQL;
}

/** Opens the routes. The caller closes them with `closeDbRoutes`. */
export function openDbRoutes(init: DbRoutesInit): DbRoutes {
  const env = init.env ?? process.env;
  const metrics = init.metrics ?? databaseMetrics;
  const open = init.open ?? ((url: string, options: PgOptions) => new SQL(url, options));
  const split = init.sessionUrl !== undefined && init.sessionUrl !== "";
  const features = dbFeaturesFromEnv(env, split);
  const guard = createRouteGuard(metrics, init.guard);
  const pool = (url: string, route: DbRouteLabel, extra?: RoutePoolExtra) => {
    const options = routePoolOptions(init.workload, route, env, extra, features.named);
    const raw = open(url, options);
    const app = route === "session" ? (init.metricsApp === "gateway-node" ? "gateway-node-session" : undefined) : init.metricsApp;
    const registration = app ? metrics.registerPool(app, options.max, route !== "session") : undefined;
    const startOperation = registration?.startOperation;
    const sql = features.instrument || startOperation ? instrumentSql(raw, {
      workload: init.workload,
      route,
      metrics,
      statements: features.instrument,
      ...(route === "tx" ? { guard } : {}),
      startOperation,
    }) : raw;
    const close = async (): Promise<void> => {
      await raw.close().catch(() => undefined);
      registration?.unregister();
    };
    return { sql, close };
  };
  if (!split) {
    const { sql, close } = pool(init.txUrl, "single", init.poolExtra?.tx);
    return { close, tx: sql, session: sql, split: false, txUrl: init.txUrl, sessionUrl: init.txUrl, workload: init.workload, features };
  }
  const tx = pool(init.txUrl, "tx", init.poolExtra?.tx);
  const session = pool(init.sessionUrl!, "session", init.poolExtra?.session);
  const close = async (): Promise<void> => { await Promise.all([tx.close(), session.close()]); };
  return { close, tx: tx.sql, session: session.sql, split: true, txUrl: init.txUrl, sessionUrl: init.sessionUrl!, workload: init.workload, features };
}

export async function closeDbRoutes(routes: DbRoutes): Promise<void> {
  await routes.close();
}

const shared = new Map<string, { routes: DbRoutes; users: number }>();
const keyOf = (i: Pick<DbRoutesInit, "txUrl" | "sessionUrl" | "workload">): string => `${i.workload}\u0000${i.txUrl}\u0000${i.sessionUrl ?? ""}`;

/**
 * The process-wide routes for one workload and URL pair, created on first use. Each caller counts as one user and calls
 * `releaseGatewayDbRoutes` once. The last release closes both pools (the same contract as `getGatewaySql`).
 */
export function getGatewayDbRoutes(init: DbRoutesInit): DbRoutes {
  const key = keyOf(init);
  let entry = shared.get(key);
  if (!entry) {
    entry = { routes: openDbRoutes(init), users: 0 };
    shared.set(key, entry);
  }
  entry.users += 1;
  return entry.routes;
}

export async function releaseGatewayDbRoutes(init: Pick<DbRoutesInit, "txUrl" | "sessionUrl" | "workload">): Promise<void> {
  const key = keyOf(init);
  const entry = shared.get(key);
  if (!entry) return;
  entry.users -= 1;
  if (entry.users > 0) return;
  shared.delete(key);
  await closeDbRoutes(entry.routes);
}
