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
      expect(await store.lease("spend-guard", "pod-a", 30_000)).toMatchObject({ granted: true, generation: 1 });
      expect(await store.lease("spend-guard", "pod-b", 30_000)).toMatchObject({ granted: false, holder: "pod-a", generation: 1 });
      expect(await store.report("spend-guard", "pod-a", 1, { status: "error", error: "x".repeat(500) })).toBe(true);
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
  });
}
