import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import { insertEventsInTx } from "../../src/gateway/historical-ingest-pg.ts";
import { migrate } from "../../src/gateway/pg-store.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";
const IDENTITY = "repair-pg-test";

if (!url && process.env.CI && !optOut) {
  test("historical repair database tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  test.skip("historical repair database tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const sql = new SQL(url);
  afterAll(async () => {
    await sql`DELETE FROM gateway_usage WHERE identity = ${IDENTITY}`;
    await sql.close();
  });

  const event = (ts: string, key: string, project: string | null, tokens = 10, cost = 0.5): HistoricalUsageEvent => ({
    ts, provider: "claude", identity: IDENTITY, model: "claude-sonnet-4-5-20250929", inputTokens: tokens, outputTokens: tokens,
    cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: cost, sessionKey: "sess-synthetic-repair", client: "claude", project, historicalKey: key,
  });
  const run = (events: HistoricalUsageEvent[], repairBlankProject: boolean) =>
    sql.begin((tx) => insertEventsInTx(tx as unknown as SQL, events, { repairBlankProject }));
  const read = async () =>
    (await sql`SELECT historical_key, project, input_tokens, output_tokens, est_cost_usd FROM gateway_usage WHERE identity = ${IDENTITY} ORDER BY historical_key`) as Array<{
      historical_key: string; project: string | null; input_tokens: number | string; output_tokens: number | string; est_cost_usd: number | string | null;
    }>;

  describe("insertEventsInTx repairBlankProject (database)", () => {
    test("updates only blank projects, leaves tokens, cost and non-blank projects, and counts inserts and updates", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_usage WHERE identity = ${IDENTITY}`;
      const t = (m: number) => `2026-05-02T08:0${m}:00.000Z`;
      const first = await run([event(t(1), "tr:blank-null", null), event(t(2), "tr:blank-empty", ""), event(t(3), "tr:kept", "acme-org/kept")], false);
      expect(first).toMatchObject({ inserted: 3, updated: 0 });

      const second = await run([
        event(t(1), "tr:blank-null", "acme-org/acme-app", 999, 9.99),
        event(t(2), "tr:blank-empty", "acme-org/acme-app", 999, 9.99),
        event(t(3), "tr:kept", "acme-org/other", 999, 9.99),
        event(t(4), "tr:new", "acme-org/acme-app"),
        event(t(5), "tr:still-blank", null),
      ], true);
      expect(second).toMatchObject({ inserted: 2, updated: 2 });

      const rows = await read();
      const byKey = new Map(rows.map((r) => [r.historical_key, r]));
      expect(byKey.get("tr:blank-null")?.project).toBe("acme-org/acme-app");
      expect(byKey.get("tr:blank-empty")?.project).toBe("acme-org/acme-app");
      expect(byKey.get("tr:kept")?.project).toBe("acme-org/kept");
      for (const key of ["tr:blank-null", "tr:blank-empty", "tr:kept"]) {
        expect(Number(byKey.get(key)?.input_tokens)).toBe(10);
        expect(Number(byKey.get(key)?.output_tokens)).toBe(10);
        expect(Number(byKey.get(key)?.est_cost_usd)).toBeCloseTo(0.5, 6);
      }
      expect(rows).toHaveLength(5);
    });

    test("a chunk with a repeated (ts, historical_key) never raises Postgres error 21000", async () => {
      await migrate(url);
      await sql`DELETE FROM gateway_usage WHERE identity = ${IDENTITY}`;
      const ts = "2026-05-03T08:00:00.000Z";
      await run([event(ts, "tr:dup", null)], false);
      const res = await run([event(ts, "tr:dup", "acme-org/acme-app"), event(ts, "tr:dup", "acme-org/second")], true);
      expect(res).toMatchObject({ inserted: 0, updated: 1 });
      expect((await read()).find((r) => r.historical_key === "tr:dup")?.project).toBe("acme-org/acme-app");
    });
  });
}
