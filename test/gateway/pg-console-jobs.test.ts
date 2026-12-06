import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { migrate } from "../../src/gateway/pg-store.ts";
import { PgConsoleJobStore } from "../../src/gateway/console-jobs.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("pg console jobs tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  test.skip("pg console jobs tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const sql = new SQL(url);
  afterAll(async () => { await sql.close(); });

  describe("PgConsoleJobStore", () => {
    test("lease, rival refusal, takeover after expiry, fencing and report on one database clock", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      const a = await store.lease("spend-guard", "pod-a", 30_000);
      expect(a).toMatchObject({ granted: true, holder: "pod-a", generation: 1 });
      expect(await store.lease("spend-guard", "pod-a", 30_000, 1)).toMatchObject({ granted: true, generation: 1, active: true });
      expect(await store.lease("spend-guard", "pod-b", 30_000)).toMatchObject({ granted: false, holder: "pod-a", generation: 1 });
      expect(await store.report("spend-guard", "pod-a", 1, { status: "error", error: "word ".repeat(100) })).toBe(true);
      await sql`UPDATE gateway_console_jobs SET lease_expires_at = now() - interval '1 second' WHERE job = 'spend-guard'`;
      expect(await store.lease("spend-guard", "pod-b", 30_000)).toMatchObject({ granted: true, holder: "pod-b", generation: 2 });
      expect(await store.report("spend-guard", "pod-a", 1, { status: "ok" })).toBe(false);
      expect(await store.release("spend-guard", "pod-a", 1)).toBe(false);
      const rows = await store.list();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ job: "spend-guard", holder: "pod-b", generation: 2, active: true, lastStatus: "error" });
      expect(rows[0]?.lastError).toHaveLength(200);
      expect(await store.release("spend-guard", "pod-b", 2)).toBe(true);
    });

    test("two replicas racing for a free lease: exactly one wins", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.lease("pool-swap", `pod-${i}`, 30_000)));
      expect(results.filter((r) => r.granted)).toHaveLength(1);
    });

    test("two pods racing to take over an EXPIRED row: exactly one wins and the generation grows once", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      await store.lease("pool-swap", "pod-old", 30_000);
      await sql`UPDATE gateway_console_jobs SET lease_expires_at = now() - interval '1 second' WHERE job = 'pool-swap'`;
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.lease("pool-swap", `pod-${i}`, 30_000)));
      const won = results.filter((r) => r.granted);
      expect(won).toHaveLength(1);
      expect(won[0]?.generation).toBe(2);
      for (const r of results.filter((x) => !x.granted)) expect(r).toMatchObject({ holder: won[0]?.holder, generation: 2, active: true });
    });

    test("a crashed holder: the lease frees at its expiry only, then the fence refuses the old holder", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      await store.lease("auth-refresh", "pod-a", 5_000);
      const waiting = await store.lease("auth-refresh", "pod-b", 5_000);
      expect(waiting).toMatchObject({ granted: false, active: true });
      expect(waiting.remainingMs).toBeGreaterThan(0);
      expect(waiting.remainingMs).toBeLessThanOrEqual(5_000);
      await sql`UPDATE gateway_console_jobs SET lease_expires_at = now() - interval '1 millisecond' WHERE job = 'auth-refresh'`;
      expect(await store.lease("auth-refresh", "pod-b", 5_000)).toMatchObject({ granted: true, holder: "pod-b", generation: 2 });
      expect(await store.report("auth-refresh", "pod-a", 1, { status: "ok" })).toBe(false);
    });

    test("a duplicate holder name is refused while the lease is live, and may renew with its generation", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      expect(await store.lease("gateway-apps", "pod-a", 30_000)).toMatchObject({ granted: true, generation: 1 });
      expect(await store.lease("gateway-apps", "pod-a", 30_000)).toMatchObject({ granted: false, holder: "pod-a" });
      expect(await store.lease("gateway-apps", "pod-a", 30_000, 7)).toMatchObject({ granted: false });
      expect(await store.lease("gateway-apps", "pod-a", 30_000, 1)).toMatchObject({ granted: true, generation: 1 });
    });

    test("a renewal never takes a lease: stale generation after a rival, and a heartbeat after release", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      const a = await store.lease("auth-refresh", "pod-a", 30_000);
      await sql`UPDATE gateway_console_jobs SET lease_expires_at = now() - interval '1 millisecond' WHERE job = 'auth-refresh'`;
      expect(await store.lease("auth-refresh", "pod-a", 30_000, a.generation)).toMatchObject({ granted: false, active: false });
      const b = await store.lease("auth-refresh", "pod-b", 30_000);
      expect(b).toMatchObject({ granted: true, generation: 2 });
      await store.release("auth-refresh", "pod-b", b.generation);
      expect(await store.lease("auth-refresh", "pod-a", 30_000, a.generation)).toMatchObject({ granted: false });
      expect(await store.lease("auth-refresh", "pod-b", 30_000, b.generation)).toMatchObject({ granted: false });
      expect(await store.lease("auth-refresh", "pod-c", 30_000)).toMatchObject({ granted: true, generation: 3 });
    });

    test("the answer carries database time: remainingMs is computed in SQL; mode survives a takeover; setMode never turns a job off", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_console_jobs`;
      const store = new PgConsoleJobStore(sql);
      expect(await store.setMode("usage-caches", "observe")).toBe("observe");
      const a = await store.lease("usage-caches", "pod-a", 30_000);
      expect(a).toMatchObject({ granted: true, generation: 1, mode: "observe", active: true, remainingMs: 30_000 });
      const b = await store.lease("usage-caches", "pod-b", 30_000);
      expect(b.remainingMs).toBeGreaterThan(0);
      expect(b.remainingMs).toBeLessThanOrEqual(30_000);
      await expect(sql`UPDATE gateway_console_jobs SET mode = 'off' WHERE job = 'usage-caches'`).rejects.toThrow();
    });
  });
}
