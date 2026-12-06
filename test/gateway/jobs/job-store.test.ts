import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { MemoryJobStore, PgJobStore } from "../../../src/gateway/jobs/store.ts";
import { migrate } from "../../../src/gateway/pg-store.ts";
import { jobStoreContract } from "./job-store-contract.ts";

describe("MemoryJobStore contract", () => {
  jobStoreContract(async () => {
    let t = 1_800_000_000_000;
    return { store: new MemoryJobStore(() => t), advance: async (ms) => { t += ms; } };
  });
});

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("pg job store tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  console.warn("SKIP pg job store tests: AIS_GATEWAY_TEST_DATABASE_URL is not set");
  test.skip("pg job store tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const sql = new SQL(url);
  afterAll(async () => { await sql.close(); });
  describe("PgJobStore contract", () => {
    jobStoreContract(async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_job_state`;
      return { store: new PgJobStore(sql), advance: (ms) => new Promise((r) => setTimeout(r, ms)) };
    });
    test("the migration is additive: the table and the read view exist, and a second migrate changes nothing", async () => {
      await migrate(url);
      const cols = (await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'gateway_job_state_v' ORDER BY ordinal_position`) as { column_name: string }[];
      expect(cols.map((c) => c.column_name)).toEqual(["job", "enabled", "mode", "last_start_at", "last_ok_at", "last_error", "claim_until", "updated_at"]);
    });
    test("two replicas that claim at once: exactly one wins", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_job_state`;
      const a = new PgJobStore(sql);
      const wins = (await Promise.all(["r1", "r2", "r3", "r4"].map((h) => a.claim("race", h, 60_000)))).filter(Boolean);
      expect(wins).toHaveLength(1);
    });
  });
}
