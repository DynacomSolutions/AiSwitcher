import { describe, expect, test } from "bun:test";
import { DatabaseMetrics } from "../../src/gateway/pg-db-metrics.ts";
import { createRouteGuard, GUARD_LOG_WINDOW_MS, instrumentSql, SessionStatementOnTxRoute } from "../../src/gateway/pg-instrument.ts";

type FakeSql = ((s: TemplateStringsArray, ...v: unknown[]) => PromiseLike<unknown[]>) & {
  unsafe(text: string): PromiseLike<unknown[]>;
  begin<T>(fn: (tx: FakeSql) => Promise<T>): Promise<T>;
  reserve(): Promise<FakeSql>;
  release(): void;
};

/** A fake driver with the shape of Bun's SQL: a tag function with unsafe, begin, reserve, listen and close. Queries are lazy thenables. */
function fakeSql() {
  const seen: string[] = [];
  const query = (value: unknown) => {
    const q = {
      started: 0,
      then(ok?: (v: unknown) => unknown, err?: (e: unknown) => unknown) {
        q.started += 1;
        return Promise.resolve(value).then(ok, err);
      },
      values() {
        return q;
      },
    };
    return q;
  };
  const handle = (): never => {
    const h = ((strings: TemplateStringsArray, ..._v: unknown[]) => {
      seen.push(strings.join("?"));
      return query([{ x: 1 }]);
    }) as unknown as Record<string, unknown>;
    h.unsafe = (text: string) => {
      seen.push(text);
      return query([]);
    };
    h.savepoint = async (fn: (sp: never) => unknown) => fn(handle());
    h.release = () => seen.push("<release>");
    h.close = async () => void seen.push("<close>");
    return h as never;
  };
  const sql = handle() as unknown as Record<string, unknown>;
  sql.begin = async (fn: (tx: never) => unknown) => fn(handle());
  sql.reserve = async () => handle();
  sql.listen = async (_ch: string) => ({ unlisten() {} });
  sql.options = { max: 3 };
  return { sql: sql as never as FakeSql, seen };
}

const stmts = (m: DatabaseMetrics): string => m.render().filter((l) => l.startsWith("ais_database_statements_total")).join("\n");

describe("instrumentSql", () => {
  test("counts each unsettled top-level operation once, including work above the configured maximum", async () => {
    const metrics = new DatabaseMetrics();
    const { startOperation, unregister } = metrics.registerPool("gateway-node", 1, true);
    const { sql } = fakeSql();
    const query = Promise.withResolvers<unknown[]>();
    sql.unsafe = () => query.promise;
    const txEntered = Promise.withResolvers<void>();
    const txWork = Promise.withResolvers<void>();
    const view = instrumentSql(sql, { workload: "w", route: "single", metrics, statements: false, startOperation });
    const rendered = () => metrics.renderPgPools().join("\n");
    const pending = view.unsafe("SELECT 1");
    expect(rendered()).toContain('ais_pg_operations_inflight{app="gateway-node"} 0');
    const first = pending.then((rows) => rows);
    const second = pending.then((rows) => rows);
    const tx = view.begin(async (conn) => {
      await conn`SELECT 2`;
      txEntered.resolve();
      await txWork.promise;
    });
    await txEntered.promise;
    expect(rendered()).toContain('ais_pg_pool_max{app="gateway-node"} 1');
    expect(rendered()).toContain('ais_pg_operations_inflight{app="gateway-node"} 2');
    expect(rendered()).toContain('ais_pg_operations_inflight_peak{app="gateway-node"} 2');
    query.resolve([{ x: 1 }]);
    expect(await first).toEqual([{ x: 1 }]);
    expect(await second).toEqual([{ x: 1 }]);
    expect(rendered()).toContain('ais_pg_operations_inflight{app="gateway-node"} 1');
    txWork.reject(new Error("rollback"));
    await expect(tx).rejects.toThrow("rollback");
    expect(rendered()).toContain('ais_pg_operations_inflight{app="gateway-node"} 0');
    unregister();
    metrics.registerPool("gateway-node", 3, true);
    expect(rendered()).toContain('ais_pg_operations_inflight_peak{app="gateway-node"} 2');
    expect(stmts(metrics)).toBe("");
  });

  test("clears a rejected query and keeps its peak", async () => {
    const metrics = new DatabaseMetrics();
    const { startOperation } = metrics.registerPool("console", 2, true);
    const { sql } = fakeSql();
    sql.unsafe = () => Promise.reject(new Error("query failed"));
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, startOperation });
    await expect(Promise.resolve(view.unsafe("SELECT 1"))).rejects.toThrow("query failed");
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight{app="console"} 0');
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight_peak{app="console"} 1');
  });

  test("rejects with the original error when the driver throws synchronously from begin", async () => {
    const metrics = new DatabaseMetrics();
    const { startOperation } = metrics.registerPool("console", 2, true);
    const { sql } = fakeSql();
    const error = new Error("begin failed");
    sql.begin = () => { throw error; };
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, startOperation });
    await expect(view.begin(async () => undefined)).rejects.toBe(error);
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight{app="console"} 0');
  });

  test("classifies nested statements without counting more main-pool operations", async () => {
    const metrics = new DatabaseMetrics();
    const { startOperation } = metrics.registerPool("gateway-node", 2, true);
    const { sql } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "single", metrics, statements: true, startOperation });
    const reserved = await view.reserve();
    try {
      await reserved`SELECT 2`;
    } finally {
      reserved.release();
    }
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight_peak{app="gateway-node"} 0');
    await view.begin(async (tx) => await tx`SELECT 1`);
    expect(stmts(metrics)).toContain('ais_database_statements_total{workload="w",route="single",class="other"} 2');
    expect(metrics.renderPgPools()).toContain('ais_pg_operations_inflight_peak{app="gateway-node"} 1');
  });

  test("counts template and unsafe statements per route and class, and passes results through", async () => {
    const metrics = new DatabaseMetrics();
    const { sql, seen } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "session", metrics });
    const rows = (await view`SELECT pg_try_advisory_lock(${1})`) as unknown[];
    expect(rows).toEqual([{ x: 1 }]);
    await view.unsafe("SELECT 1");
    await view`SELECT 2`;
    const text = stmts(metrics);
    expect(text).toContain('ais_database_statements_total{workload="w",route="session",class="advisory_lock"} 1');
    expect(text).toContain('ais_database_statements_total{workload="w",route="session",class="other"} 2');
    expect(seen).toHaveLength(3);
  });

  test("other properties reach the real object, and chained query calls stay timed", async () => {
    const metrics = new DatabaseMetrics();
    const { sql } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, guard: createRouteGuard(metrics, { throws: false, log: () => undefined }) });
    expect((view as unknown as { options: { max: number } }).options.max).toBe(3);
    await (view`SELECT 1` as unknown as { values(): PromiseLike<unknown> }).values();
    await view`SELECT 1`;
    await Promise.resolve(view`SELECT 3`).catch(() => undefined);
    const text = metrics.render().join("\n");
    expect(text).toContain('ais_database_operation_seconds_count{workload="w",route="tx"} 3');
  });

  test("a transaction handle is wrapped and counted on the same route", async () => {
    const metrics = new DatabaseMetrics();
    const { sql } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, guard: createRouteGuard(metrics, { throws: false, log: () => undefined }) });
    const out = await view.begin(async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = 5000");
      await tx`SELECT pg_try_advisory_xact_lock(${1})`;
      return "done";
    });
    expect(out).toBe("done");
    const text = stmts(metrics);
    expect(text).toContain('route="tx",class="other"} 2');
    expect(metrics.render().join("\n")).not.toContain("ais_database_session_statement_on_tx_total{");
  });

  test("on the transaction route every session-only class is counted and, in tests, thrown", async () => {
    const metrics = new DatabaseMetrics();
    const { sql } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, guard: createRouteGuard(metrics, { throws: true, log: () => undefined }) }) as FakeSql & { listen(c: string): Promise<unknown> };
    expect(() => view`SELECT pg_advisory_lock(${1})`).toThrow(SessionStatementOnTxRoute);
    expect(() => view.unsafe("SET statement_timeout = 1")).toThrow(SessionStatementOnTxRoute);
    expect(() => view.unsafe("LISTEN x")).toThrow(SessionStatementOnTxRoute);
    expect(() => view.unsafe("CREATE TEMP TABLE t (a int)")).toThrow(SessionStatementOnTxRoute);
    expect(() => view.reserve()).toThrow(SessionStatementOnTxRoute);
    expect(() => view.listen("c")).toThrow(SessionStatementOnTxRoute);
    const text = metrics.render().join("\n");
    for (const c of ["advisory_lock", "set", "listen", "temp_table", "reserve"]) expect(text).toContain(`ais_database_session_statement_on_tx_total{workload="w",class="${c}"}`);
  });

  test("in production mode the statement still runs, is counted, and is logged once per minute", async () => {
    const metrics = new DatabaseMetrics();
    const { sql, seen } = fakeSql();
    let t = 1_000;
    const logs: string[] = [];
    const guard = createRouteGuard(metrics, { throws: false, log: (m) => logs.push(m), now: () => t });
    const view = instrumentSql(sql, { workload: "w", route: "tx", metrics, guard });
    await view.unsafe("SET statement_timeout = 1");
    await view.unsafe("SET statement_timeout = 2");
    t += GUARD_LOG_WINDOW_MS - 1;
    await view.unsafe("LISTEN x");
    expect(logs).toHaveLength(1);
    expect(seen).toHaveLength(3);
    t += 1;
    await view.unsafe("LISTEN y");
    expect(logs).toHaveLength(2);
    expect(logs[1]).toContain("listen x2");
    expect(metrics.render().join("\n")).toContain('ais_database_session_statement_on_tx_total{workload="w",class="set"} 2');
  });

  test("the session route and the single route never reach the guard", async () => {
    const metrics = new DatabaseMetrics();
    const { sql } = fakeSql();
    const view = instrumentSql(sql, { workload: "w", route: "session", metrics });
    await view.unsafe("LISTEN x");
    await view`SELECT pg_try_advisory_lock(${1})`;
    const reserved = await view.reserve();
    await reserved`SELECT 1`;
    const text = stmts(metrics);
    expect(text).toContain('route="session",class="reserve"} 1');
    expect(text).toContain('route="session",class="listen"} 1');
    expect(text).toContain('route="session",class="other"} 1');
  });
});
