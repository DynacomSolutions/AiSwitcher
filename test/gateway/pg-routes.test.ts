import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { DatabaseMetrics } from "../../src/gateway/pg-db-metrics.ts";
import { pgPoolOptions } from "../../src/gateway/pg-pool.ts";
import { applicationName, closeDbRoutes, getGatewayDbRoutes, openDbRoutes, preparedStatementsFromEnv, releaseGatewayDbRoutes, routePoolOptions, sessionUrlFromEnv, workloadFromEnv, type PgOptions } from "../../src/gateway/pg-routes.ts";

/** A fake `new SQL`: it records the URL and options, and counts closes. */
function opener() {
  const made: Array<{ url: string; options: PgOptions; closed: number }> = [];
  const open = (url: string, options: PgOptions): SQL => {
    const rec = { url, options, closed: 0 };
    made.push(rec);
    const sql = (() => undefined) as unknown as Record<string, unknown>;
    sql.close = async () => void (rec.closed += 1);
    return sql as never;
  };
  return { open, made };
}

describe("route settings from the environment", () => {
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

  test("pool sizes are the existing ones on every route, and the default adds no prepare key", () => {
    for (const route of ["tx", "session", "single"] as const) {
      const o = routePoolOptions("w", route, {}) as Record<string, unknown>;
      expect(o.max).toBe(pgPoolOptions({}, {}).max);
      expect(o.idleTimeout).toBe(pgPoolOptions({}, {}).idleTimeout);
      expect("prepare" in o).toBe(false);
      expect(o.connection).toEqual({ application_name: applicationName("w", route) });
    }
    expect(routePoolOptions("w", "tx", { AIS_GATEWAY_PG_POOL_MAX: "9" })).toMatchObject({ max: 9 });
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
  test("with no session URL one pool serves both routes, on the existing URL", async () => {
    const { open, made } = opener();
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", workload: "gateway-node", env: {}, open, metrics: new DatabaseMetrics() });
    expect(routes.split).toBe(false);
    expect(routes.session).toBe(routes.tx);
    expect(routes.sessionUrl).toBe("postgres://pooler/db");
    expect(made).toHaveLength(1);
    expect(made[0]!.url).toBe("postgres://pooler/db");
    // Same options as before the split, plus the connection name only.
    expect(made[0]!.options).toEqual({ ...pgPoolOptions({}, {}), connection: { application_name: "gateway-node" } });
    await closeDbRoutes(routes);
    expect(made[0]!.closed).toBe(1);
  });

  test("with a session URL two pools open, each with its own name; both may use the same URL", async () => {
    const { open, made } = opener();
    const routes = openDbRoutes({ txUrl: "postgres://pooler/db", sessionUrl: "postgres://pooler/db", workload: "gateway-node", env: {}, open, metrics: new DatabaseMetrics() });
    expect(routes.split).toBe(true);
    expect(routes.session).not.toBe(routes.tx);
    expect(made.map((m) => [m.url, (m.options as { connection: { application_name: string } }).connection.application_name])).toEqual([
      ["postgres://pooler/db", "gateway-node-tx"],
      ["postgres://pooler/db", "gateway-node-session"],
    ]);
    await closeDbRoutes(routes);
    expect(made.map((m) => m.closed)).toEqual([1, 1]);
  });

  test("a session pool takes the short lifetime a test gives it, and the transaction pool does not", () => {
    const { open, made } = opener();
    openDbRoutes({ txUrl: "postgres://a/db", sessionUrl: "postgres://b/db", workload: "w", env: {}, open, poolExtra: { session: { maxLifetimeS: 1 } }, metrics: new DatabaseMetrics() });
    expect((made[0]!.options as { maxLifetime?: number }).maxLifetime).toBeUndefined();
    expect((made[1]!.options as { maxLifetime?: number }).maxLifetime).toBe(1);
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
