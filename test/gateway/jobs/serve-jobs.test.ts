import { afterEach, describe, expect, test } from "bun:test";
import { startGateway, type GatewayHooks } from "../../../src/gateway/serve.ts";
import { MemoryRefreshBackend } from "../../../src/gateway/refresh-guard.ts";
import { MemoryJobStore } from "../../../src/gateway/jobs/store.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const s of stops.splice(0)) await s(); });

async function boot(over: Partial<GatewayHooks>) {
  const g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals: false }, {
    host: "127.0.0.1", refreshBackend: new MemoryRefreshBackend(), migrate: async () => {}, openStore: () => new MemoryGatewayStore(), ping: async () => {},
    warmBackoff: { initialMs: 10, maxMs: 20 }, ledger: { max: 1000, flushMs: 3_600_000 }, refreshIntervalMs: 3_600_000, exit: () => {},
    drain: { settleQuietMs: 30, settleMaxMs: 300 }, noHeartbeat: true, keepAliveAccounts: async () => [], ...over,
  } as GatewayHooks);
  stops.push(() => g.stop());
  return g;
}
const admin = (g: { adminPort: number }, path: string, init: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${g.adminPort}${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
async function waitFor(fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("gateway leader jobs", () => {
  test("with no job registered GET /jobs lists nothing and PUT answers 404", async () => {
    const g = await boot({});
    expect(await (await admin(g, "/jobs")).json()).toEqual({ jobs: [] });
    expect((await admin(g, "/jobs/alpha", { method: "PUT", body: JSON.stringify({ enabled: false }) })).status).toBe(404);
  });

  test("a registered job runs on the leader, shows in GET /jobs and /metrics, and PUT enabled=false stops it", async () => {
    let runs = 0;
    const g = await boot({ jobsTickMs: 10, jobs: [{ name: "alpha", intervalMs: 20, timeoutMs: 1000, run: async () => { runs += 1; return { n: runs }; } }], jobStore: new MemoryJobStore() });
    await waitFor(() => runs >= 2);
    const list = (await (await admin(g, "/jobs")).json()) as { jobs: { job: string; lastOkAt: string | null; enabled: boolean }[] };
    expect(list.jobs[0]).toMatchObject({ job: "alpha", enabled: true });
    expect(list.jobs[0]?.lastOkAt).toBeTruthy();
    const metrics = await (await fetch(`http://127.0.0.1:${g.port}/metrics`)).text();
    expect(metrics).toContain('ais_gateway_job_runs_total{job="alpha",outcome="ok"}');
    expect(metrics).toContain('ais_gateway_job_last_success_timestamp_seconds{job="alpha"}');
    expect((await admin(g, "/jobs/alpha", { method: "PUT", body: JSON.stringify({ enabled: false }) })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    const frozen = runs;
    await new Promise((r) => setTimeout(r, 120));
    expect(runs).toBe(frozen);
  });
});
