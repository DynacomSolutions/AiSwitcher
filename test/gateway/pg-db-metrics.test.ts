import { describe, expect, test } from "bun:test";
import { DatabaseMetrics, DB_METRIC_NAMES } from "../../src/gateway/pg-db-metrics.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { pgPoolOptions, sessionPgPoolMax } from "../../src/gateway/pg-pool.ts";

describe("DatabaseMetrics", () => {
  test("every provisional metric is exposed under the one place that names it", () => {
    const m = new DatabaseMetrics();
    m.setLeader("gateway-node", "gateway", true);
    m.setNotifyAgeSource("gateway-node", () => 4.5);
    m.refreshLockBusyInc("gateway-node");
    m.operation("gateway-node", "tx", 0.02);
    m.operation("gateway-node", "session", 0.3);
    m.statement("gateway-node", "tx", "other");
    const text = m.render().join("\n");
    expect(DB_METRIC_NAMES.leader).toBe("ais_database_leader");
    expect(DB_METRIC_NAMES.notifyAge).toBe("ais_database_notify_age_seconds");
    expect(DB_METRIC_NAMES.refreshLockBusy).toBe("ais_database_refresh_lock_busy_total");
    expect(DB_METRIC_NAMES.operationSeconds).toBe("ais_database_operation_seconds");
    expect(text).toContain('ais_database_leader{workload="gateway-node",role="gateway"} 1');
    expect(text).toContain('ais_database_notify_age_seconds{workload="gateway-node"} 4.5');
    expect(text).toContain('ais_database_refresh_lock_busy_total{workload="gateway-node"} 1');
    expect(text).toContain('ais_database_operation_seconds_bucket{workload="gateway-node",route="tx",le="0.025"} 1');
    expect(text).toContain('ais_database_operation_seconds_bucket{workload="gateway-node",route="session",le="0.25"} 0');
    expect(text).toContain('ais_database_operation_seconds_count{workload="gateway-node",route="session"} 1');
    expect(text.match(/# TYPE ais_database_operation_seconds histogram/g)).toHaveLength(1);
  });

  test("an empty registry still renders valid headers, and the leader gauge flips to 0", () => {
    const m = new DatabaseMetrics();
    expect(m.render().join("\n")).toContain("# TYPE ais_database_operation_seconds histogram");
    m.setLeader("w", "gateway", true);
    m.setLeader("w", "gateway", false);
    expect(m.leaderValue("w", "gateway")).toBe(0);
  });

  test("the gateway metrics endpoint carries the section", async () => {
    const prom = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const m = new DatabaseMetrics();
    m.refreshLockBusyInc("w");
    prom.sections.push(() => m.render());
    expect(await Promise.resolve(prom.render())).toContain('ais_database_refresh_lock_busy_total{workload="w"} 1');
  });

  test("the database go-live checklist gives the pool defaults and exact metric labels", async () => {
    const doc = await Bun.file(new URL("../../docs/agents/gateway.md", import.meta.url)).text();
    const checklist = doc.split("### Go-live checklist (cluster team)")[1] ?? "";
    expect(checklist).toContain(`\`AIS_GATEWAY_PG_POOL_MAX\` (default ${pgPoolOptions({}, {}).max})`);
    expect(checklist).toContain(`\`AIS_GATEWAY_SESSION_PG_POOL_MAX\` (default ${sessionPgPoolMax({})})`);

    const m = new DatabaseMetrics();
    m.sessionStatementOnTx("gateway-node", "set");
    m.setNotifyAgeSource("gateway-node", () => 4.5);
    const samples = m.render().filter((line) => !line.startsWith("#"));
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      const selector = sample.split(" ")[0]!.replace(/="[^"]*"/g, "");
      expect(checklist).toContain(`\`${selector}\``);
    }
  });
});
