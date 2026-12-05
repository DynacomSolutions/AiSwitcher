import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { DatabaseMetrics } from "../../src/gateway/pg-db-metrics.ts";
import { pgPoolOptions, sessionPgPoolMax } from "../../src/gateway/pg-pool.ts";
import { createNotifyHeartbeat } from "../../src/gateway/pg-heartbeat.ts";
import { applicationName, closeDbRoutes, dbFeaturesFromEnv, GATEWAY_SESSION_URL_ENV, getGatewayDbRoutes, openDbRoutes, preparedStatementsFromEnv, releaseGatewayDbRoutes, routePoolOptions, sessionUrlFromEnv, workloadFromEnv, type PgOptions } from "../../src/gateway/pg-routes.ts";

/** A fake `new SQL`: it records the URL and options, and counts closes. */
function opener() {
  const made: Array<{ url: string; options: PgOptions; closed: number; sql: SQL }> = [];
  const open = (url: string, options: PgOptions): SQL => {
    const sql = (() => undefined) as unknown as Record<string, unknown>;
    const rec = { url, options, closed: 0, sql: sql as never as SQL };
    made.push(rec);
    sql.close = async () => void (rec.closed += 1);
    return sql as never;
  };
  return { open, made };
}

describe("route settings from the environment", () => {
  test("the entry points pass the session routes and workload names to their consumers", async () => {
    expect(GATEWAY_SESSION_URL_ENV).toBe("AIS_GATEWAY_SESSION_DATABASE_URL");
    const [dispatch, gateway, shipper, consoleRoutes] = await Promise.all([
      "src/cli/gateway/dispatch.ts",
      "src/gateway/serve.ts",
      "src/cli/gateway/transcript-ship.ts",
      "src/server/transcripts/routes.ts",
    ].map((path) => Bun.file(new URL(`../../${path}`, import.meta.url)).text()));
    expect(dispatch).toContain("sessionUrlFromEnv(process.env, GATEWAY_SESSION_URL_ENV)");
    expect(dispatch).toContain("...(sessionDatabaseUrl ? { sessionDatabaseUrl } : {})");
    expect(gateway).toContain('const dbWorkload = workloadFromEnv(process.env, "gateway-node")');
    expect(gateway).toContain('getGatewayDbRoutes({ txUrl: opts.databaseUrl, sessionUrl: opts.sessionDatabaseUrl, workload: dbWorkload, metricsApp: "gateway-node" })');
    expect(gateway).toMatch(/getGatewayListener\(dbRoutes\.sessionUrl,\s*\{\s*workload: dbWorkload/);
    expect(gateway).toMatch(/new PgLeader\(dbRoutes\.sessionUrl,[^\n]*workload: dbWorkload/);
    expect(gateway).toMatch(/new PgRefreshBackend\(dbRoutes\.sessionUrl,\s*undefined,\s*dbRoutes\.session,[^\n]*holders: sessionPgPoolMax\(process\.env\)/);
    expect(shipper).toContain('sessionUrl: cfg.sessionDatabaseUrl, workload: workloadFromEnv(process.env, "transcript-ship")');
    expect(shipper).toContain("getGatewayDbRoutes(dbRoute).tx");
    expect(consoleRoutes).toContain('const workload = workloadFromEnv(env, "console")');
    expect(consoleRoutes).toContain('applicationName(workload, "tx")');
  });

  test("the session URL is read from its own variable and a blank value counts as unset", () => {
    expect(sessionUrlFromEnv({ A: " postgres://x/y " }, "A")).toBe("postgres://x/y");
    expect(sessionUrlFromEnv({ A: "  " }, "A")).toBeUndefined();
    expect(sessionUrlFromEnv({}, "A")).toBeUndefined();
  });

  test("the workload name is cleaned and falls back to the default", () => {
    expect(workloadFromEnv({}, "gateway-node")).toBe("gateway-node");
    expect(workloadFromEnv({ AIS_DATABASE_WORKLOAD: "My Gateway/1" }, "x")).toBe("my-gateway-1");
    expect(workloadFromEnv({ AIS_DATABASE_WORKLOAD: "  " }, "x")).toBe("x");
    expect(workloadFromEnv({ AIS_DATABASE_WORKLOAD: "a".repeat(80) }, "x")).toHaveLength(40);
  });

  test("prepared statements are on by default and off only on an explicit off value", () => {
    expect(preparedStatementsFromEnv({})).toBe(true);
    for (const v of ["1", "true", "on", "yes", "anything"]) expect(preparedStatementsFromEnv({ AIS_GATEWAY_PG_PREPARE: v })).toBe(true);
    for (const v of ["0", "false", "off", "no", " OFF "]) expect(preparedStatementsFromEnv({ AIS_GATEWAY_PG_PREPARE: v })).toBe(false);
  });

  test("application names follow <workload>-session and <workload>-tx; the unsplit pool is the plain workload", () => {
    expect(applicationName("gateway-node", "session")).toBe("gateway-node-session");
    expect(applicationName("gateway-node", "tx")).toBe("gateway-node-tx");
    expect(applicationName("gateway-node", "single")).toBe("gateway-node");
  });

  test("the unsplit and transaction pools keep the existing size; the session pool has its own size (default 2)", () => {
    for (const route of ["tx", "single"] as const) {
      const o = routePoolOptions("w", route, {});
      expect(o.max).toBe(pgPoolOptions({}, {}).max);
      expect(o.idleTimeout).toBe(pgPoolOptions({}, {}).idleTimeout);
      expect("prepare" in o).toBe(false);
    }
    expect(routePoolOptions("w", "session", {})).toMatchObject({ max: 2, idleTimeout: pgPoolOptions({}, {}).idleTimeout });
    expect(sessionPgPoolMax({})).toBe(2);
    expect(sessionPgPoolMax({ AIS_GATEWAY_SESSION_PG_POOL_MAX: "5" })).toBe(5);
    expect(sessionPgPoolMax({ AIS_GATEWAY_SESSION_PG_POOL_MAX: "0" })).toBe(2);
    expect(routePoolOptions("w", "session", { AIS_GATEWAY_SESSION_PG_POOL_MAX: "4", AIS_GATEWAY_PG_POOL_MAX: "9" })).toMatchObject({ max: 4 });
    expect(routePoolOptions("w", "tx", { AIS_GATEWAY_SESSION_PG_POOL_MAX: "4", AIS_GATEWAY_PG_POOL_MAX: "9" })).toMatchObject({ max: 9 });
  });

  test("application_name is sent only when split, or when its variable asks for it", () => {
    expect(dbFeaturesFromEnv({}, false).named).toBe(false);
    expect(dbFeaturesFromEnv({}, true).named).toBe(true);
    expect(dbFeaturesFromEnv({ AIS_GATEWAY_PG_APPLICATION_NAME: "1" }, false).named).toBe(true);
    expect(dbFeaturesFromEnv({ AIS_GATEWAY_PG_APPLICATION_NAME: "off" }, true).named).toBe(false);
    expect(dbFeaturesFromEnv({ AIS_GATEWAY_PG_APPLICATION_NAME: "" }, false).named).toBe(false);
    expect("connection" in (routePoolOptions("w", "single", {}) as object)).toBe(false);
    expect(routePoolOptions("w", "tx", {})).toMatchObject({ connection: { application_name: "w-tx" } });
    expect(routePoolOptions("w", "session", {})).toMatchObject({ connection: { application_name: "w-session" } });
    expect(routePoolOptions("w", "single", { AIS_GATEWAY_PG_APPLICATION_NAME: "yes" })).toMatchObject({ connection: { application_name: "w" } });
  });

  test("the wrapper and the heartbeat follow the split, or their own variables", () => {
    expect(dbFeaturesFromEnv({}, false)).toEqual({ split: false, named: false, instrument: false, heartbeat: false });
    expect(dbFeaturesFromEnv({}, true)).toEqual({ split: true, named: true, instrument: true, heartbeat: true });
    expect(dbFeaturesFromEnv({ AIS_DATABASE_METRICS: "1" }, false)).toMatchObject({ instrument: true, heartbeat: false });
    expect(dbFeaturesFromEnv({ AIS_DATABASE_HEARTBEAT: "1" }, false)).toMatchObject({ instrument: false, heartbeat: true });
    expect(dbFeaturesFromEnv({ AIS_DATABASE_METRICS: "0", AIS_DATABASE_HEARTBEAT: "no" }, false)).toMatchObject({ instrument: false, heartbeat: false });
  });

  test("prepare off reaches the transaction route and the unsplit pool, never the session route; application_name can be turned off", () => {
    const env = { AIS_GATEWAY_PG_PREPARE: "off" };
    expect(routePoolOptions("w", "tx", env)).toMatchObject({ prepare: false });
    expect(routePoolOptions("w", "single", env)).toMatchObject({ prepare: false });
    expect("prepare" in (routePoolOptions("w", "session", env) as object)).toBe(false);
    expect("connection" in (routePoolOptions("w", "tx", { AIS_GATEWAY_PG_APPLICATION_NAME: "off" }) as object)).toBe(false);
  });
});

describe("openDbRoutes", () => {
  test("with the env unset: one pool, the plain options, no application_name, no proxy, no heartbeat", async () => {
    const { open, made } = opener();
    const metrics = new DatabaseMetrics();
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", workload: "gateway-node", env: {}, open, metrics });
    expect(routes.split).toBe(false);
    expect(routes.session).toBe(routes.tx);
    expect(routes.sessionUrl).toBe("postgres://pooler/db");
    expect(made).toHaveLength(1);
    expect(made[0]!.url).toBe("postgres://pooler/db");
    // Exactly the options of before the split: the pool size and the idle timeout, and nothing else.
    expect(made[0]!.options).toEqual(pgPoolOptions({}, {}));
    expect("connection" in made[0]!.options).toBe(false);
    // No proxy: the caller gets the object the driver made, so no statement is wrapped, counted or timed.
    expect(routes.tx).toBe(made[0]!.sql);
    expect(routes.features).toEqual({ split: false, named: false, instrument: false, heartbeat: false });
    // No heartbeat: nothing is created, so no timer exists.
    const beat = createNotifyHeartbeat(routes.features, { listener: { listen: async () => async () => undefined }, notify: async () => undefined, workload: "w", sender: "s", metrics });
    expect(beat).toBeUndefined();
    await closeDbRoutes(routes);
    expect(made[0]!.closed).toBe(1);
  });

  test("the env unset: nothing is counted when the pool runs a statement", async () => {
    const metrics = new DatabaseMetrics();
    const seen: string[] = [];
    const open = (): SQL => ((strings: TemplateStringsArray) => (seen.push(strings.join("?")), Promise.resolve([]))) as never;
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", workload: "w", env: {}, open, metrics });
    await (routes.tx as unknown as (s: TemplateStringsArray) => Promise<unknown>)`LISTEN x`;
    expect(seen).toEqual(["LISTEN x"]);
    expect(metrics.render().join("\n")).not.toContain("ais_database_statements_total{");
  });

  test("the unsplit pool is wrapped, and named, only when its own variables ask for it", () => {
    const { open, made } = opener();
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", workload: "w", env: { AIS_DATABASE_METRICS: "1", AIS_GATEWAY_PG_APPLICATION_NAME: "1" }, open, metrics: new DatabaseMetrics() });
    expect(routes.tx).not.toBe(made[0]!.sql);
    expect(made[0]!.options).toMatchObject({ connection: { application_name: "w" } });
  });

  test("with a session URL two pools open, each with its own name; both may use the same URL", async () => {
    const { open, made } = opener();
    const metrics = new DatabaseMetrics();
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", sessionUrl: "postgres://pooler/db", workload: "gateway-node", metricsApp: "gateway-node", env: {}, open, metrics });
    expect(routes.split).toBe(true);
    expect(routes.session).not.toBe(routes.tx);
    expect(routes.features).toEqual({ split: true, named: true, instrument: true, heartbeat: true });
    expect(made.map((m) => (m.options as { max: number }).max)).toEqual([pgPoolOptions({}, {}).max, 2]);
    expect(made.map((m) => [m.url, (m.options as { connection: { application_name: string } }).connection.application_name])).toEqual([
      ["postgres://pooler/db", "gateway-node-tx"],
      ["postgres://pooler/db", "gateway-node-session"],
    ]);
    expect(metrics.renderPgPools()).toContain('ais_pg_pool_max{app="gateway-node"} 6');
    expect(metrics.renderPgPools()).toContain('ais_pg_pool_max{app="gateway-node-session"} 2');
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight{app="gateway-node"} 0');
    expect(metrics.renderPgPools().some((line) => line.startsWith('ais_pg_operations_inflight{app="gateway-node-session"}'))).toBe(false);
    await closeDbRoutes(routes);
    expect(made.map((m) => m.closed)).toEqual([1, 1]);
  });

  test("a session pool takes the short lifetime a test gives it, and the transaction pool does not", () => {
    const { open, made } = opener();
    openDbRoutes({ txUrl: "postgres://a/db", sessionUrl: "postgres://b/db", workload: "w", env: {}, open, poolExtra: { session: { maxLifetimeS: 1 } }, metrics: new DatabaseMetrics() });
    expect((made[0]!.options as { maxLifetime?: number }).maxLifetime).toBeUndefined();
    expect((made[1]!.options as { maxLifetime?: number }).maxLifetime).toBe(1);
  });

  test("adds capacity for pools with the same app and removes it when each closes", async () => {
    const { open } = opener();
    const metrics = new DatabaseMetrics();
    const a = openDbRoutes({ txUrl: "postgres://a/db", workload: "w", metricsApp: "gateway-node", env: { AIS_GATEWAY_PG_POOL_MAX: "3" }, open, metrics });
    const b = openDbRoutes({ txUrl: "postgres://b/db", workload: "w", metricsApp: "gateway-node", env: { AIS_GATEWAY_PG_POOL_MAX: "4" }, open, metrics });
    expect(metrics.renderPgPools()).toContain('ais_pg_pool_max{app="gateway-node"} 7');
    await closeDbRoutes(a);
    expect(metrics.renderPgPools()).toContain('ais_pg_pool_max{app="gateway-node"} 4');
    await closeDbRoutes(b);
    expect(metrics.renderPgPools().join("\n")).not.toContain('ais_pg_pool_max{app="gateway-node"}');
  });

  test("the shared routes are one object per key and close when the last user releases them", async () => {
    const { open, made } = opener();
    const init = { txUrl: "postgres://a/shared", sessionUrl: "postgres://b/shared", workload: "w-shared", env: {}, open, metrics: new DatabaseMetrics() };
    const a = getGatewayDbRoutes(init);
    const b = getGatewayDbRoutes(init);
    expect(b).toBe(a);
    expect(made).toHaveLength(2);
    await releaseGatewayDbRoutes(init);
    expect(made.map((m) => m.closed)).toEqual([0, 0]);
    await releaseGatewayDbRoutes(init);
    expect(made.map((m) => m.closed)).toEqual([1, 1]);
    await releaseGatewayDbRoutes(init);
    expect(getGatewayDbRoutes(init)).not.toBe(a);
    await releaseGatewayDbRoutes(init);
  });
});
