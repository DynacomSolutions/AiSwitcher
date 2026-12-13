import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { HOST_PROJECTION_EDITS_SQL, readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { authoriseHistoricalWriter } from "../../src/gateway/historical-ledger-pg.ts";
import { migrate } from "../../src/gateway/pg-store.ts";

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("host projection edit diagnostics need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  test.skip("host projection edit diagnostics need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const admin = new SQL(url, { max: 1 });
  afterAll(async () => { await admin.close(); });

  // A private schema holds copies of the ledger, the audit table and the control row, with their triggers and indexes.
  // Every other diagnostics table resolves to the shared schema and stays untouched.
  async function isolated(runTest: (db: SQL) => Promise<void>): Promise<void> {
    await migrate(url!);
    const schema = `host_edits_${crypto.randomUUID().replaceAll("-", "")}`;
    const db = new SQL(url!, { max: 1 });
    try {
      await db`CREATE SCHEMA ${db(schema)}`;
      await db`SET search_path = ${db(schema)}, public`;
      const tables = ["gateway_usage", "gateway_usage_historical_audit", "gateway_usage_history_repair_control"];
      const triggers = (await db`
        SELECT c.relname AS table_name, pg_get_triggerdef(t.oid) AS ddl
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables}::text[]) AND NOT t.tgisinternal
          AND t.tgname NOT LIKE 'ts_%'`) as Array<{ table_name: string; ddl: string }>;
      for (const table of tables) await db`CREATE TABLE ${db(table)} (LIKE public.${db(table)} INCLUDING ALL)`;
      for (const t of triggers) await db.unsafe(t.ddl.replace(new RegExp(` ON (?:public\\.)?${t.table_name} `, "u"), ` ON ${schema}.${t.table_name} `));
      await db`SET TIME ZONE 'UTC'`;
      await db`INSERT INTO gateway_usage_history_repair_control (id) VALUES (1)`;
      await runTest(db);
    } finally {
      try { await db`DROP SCHEMA IF EXISTS ${db(schema)} CASCADE`; } finally { await db.close(); }
    }
  }

  // The writer protocol lets the synthetic publisher insert `hh:` and `tr:` rows. An insert records no audit row.
  async function seed(db: SQL, ts: string, provider: string, identity: string, key: string, opts: { active?: boolean; cost?: number | null; app?: string } = {}): Promise<void> {
    await db`SET ais.history_writer = '14'`;
    await db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, historical_active, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, client, route_kind, project)
      VALUES (${ts}, ${opts.app ?? "historical-ingest"}, ${provider}, ${identity}, ${key}, ${opts.active ?? true}, 100, 20, 0, 0,
        ${opts.cost === undefined ? null : opts.cost}, 'ok', 200, 0, false, 'host-history', 'model', 'synthetic/origin')`;
    await db`RESET ais.history_writer`;
  }
  const edit = (db: SQL, ts: string, key: string, set: string) =>
    db.unsafe(`UPDATE gateway_usage SET ${set} WHERE ts = '${ts}' AND historical_key = '${key}'`);
  // A recorded revision or restore sets the repair id for its own transaction, so the audit row carries it.
  const recorded = (db: SQL, ts: string, key: string, set: string) => db.begin(async (tx) => {
    await tx`SELECT set_config('ais.history_repair_id', '9001', true)`;
    await tx.unsafe(`UPDATE gateway_usage SET ${set} WHERE ts = '${ts}' AND historical_key = '${key}'`);
  });
  const edits = async (db: SQL) => (await readProjectsDiagnostics(db, new Date("2026-12-13T00:00:00Z"))).unrecordedHostEdits;

  describe("host projection edits without a repair id (database)", () => {
    test("an empty ledger is a known zero, not unknown", async () => {
      await isolated(async (db) => {
        expect(await edits(db)).toEqual({ rows: { costOnly: 0, other: 0, unmatched: 0 }, accounts: { costOnly: 0, other: 0, mixed: 0 } });
      });
    });

    test("separates cost-only, other and mixed edits per distinct row and provider+identity account", async () => {
      await isolated(async (db) => {
        const t = (n: number) => `2026-10-0${n}T12:00:00Z`;
        // Identical account spelling under two providers: two accounts, never one.
        await seed(db, t(1), "claude", "synthetic-same", "hh:daily:claude:synthetic-same:a");
        await seed(db, t(1), "codex", "synthetic-same", "hh:daily:codex:synthetic-same:a");
        // Mixed account: one cost-only row and one manual project change.
        await seed(db, t(2), "claude", "synthetic-mixed", "hh:daily:claude:synthetic-mixed:a");
        await seed(db, t(2), "claude", "synthetic-mixed", "hh:daily:claude:synthetic-mixed:b");
        // One row with a cost-only edit and then a project change is `other`, not cost-only.
        await seed(db, t(3), "codex", "synthetic-both", "hh:daily:codex:synthetic-both:a");
        // Retained (inactive) row and a second ts under the same key stay distinct rows.
        await seed(db, t(4), "claude", "synthetic-kept", "hh:daily:claude:synthetic-kept:a", { active: false });
        await seed(db, t(5), "claude", "synthetic-kept", "hh:daily:claude:synthetic-kept:a");
        // Manual price changes and a cost edit with another column are other edits.
        await seed(db, t(6), "claude", "synthetic-price", "hh:daily:claude:synthetic-price:a", { cost: 1 });
        await seed(db, t(6), "claude", "synthetic-price", "hh:daily:claude:synthetic-price:b", { cost: 1 });
        await seed(db, t(6), "claude", "synthetic-price", "hh:daily:claude:synthetic-price:c");
        // Rows that must not count at all.
        await seed(db, t(7), "claude", "synthetic-quiet", "hh:daily:claude:synthetic-quiet:a");
        await seed(db, t(7), "codex", "synthetic-trace", "tr:codex:synthetic-trace:a");
        await seed(db, t(7), "claude", "synthetic-recorded", "hh:daily:claude:synthetic-recorded:a");

        await edit(db, t(1), "hh:daily:claude:synthetic-same:a", "est_cost_usd = 1.5");
        await edit(db, t(1), "hh:daily:codex:synthetic-same:a", "est_cost_usd = 2");
        await edit(db, t(2), "hh:daily:claude:synthetic-mixed:a", "est_cost_usd = 3");
        await edit(db, t(2), "hh:daily:claude:synthetic-mixed:b", "project = 'synthetic/changed'");
        await edit(db, t(3), "hh:daily:codex:synthetic-both:a", "est_cost_usd = 4");
        await edit(db, t(3), "hh:daily:codex:synthetic-both:a", "project = 'synthetic/changed'");
        await edit(db, t(4), "hh:daily:claude:synthetic-kept:a", "est_cost_usd = 5");
        await edit(db, t(5), "hh:daily:claude:synthetic-kept:a", "project = 'synthetic/changed'");
        await edit(db, t(6), "hh:daily:claude:synthetic-price:a", "est_cost_usd = 9");
        await edit(db, t(6), "hh:daily:claude:synthetic-price:b", "est_cost_usd = NULL");
        await edit(db, t(6), "hh:daily:claude:synthetic-price:c", "est_cost_usd = 6, input_tokens = 101");
        await edit(db, t(7), "tr:codex:synthetic-trace:a", "est_cost_usd = 7");
        // A recorded revision and its restore carry a repair id and never count.
        await recorded(db, t(7), "hh:daily:claude:synthetic-recorded:a", "est_cost_usd = 8");
        await recorded(db, t(7), "hh:daily:claude:synthetic-recorded:a", "est_cost_usd = NULL");

        const ledger = JSON.stringify(await db`SELECT to_jsonb(g) AS row FROM gateway_usage g ORDER BY ts, historical_key`);
        const audit = JSON.stringify(await db`SELECT to_jsonb(a) AS row FROM gateway_usage_historical_audit a ORDER BY id`);
        const out = await edits(db);
        // Cost-only rows: same:a (claude), same:a (codex), mixed:a, kept 4th. Other rows: mixed:b, both:a, kept 5th, price:a, price:b, price:c.
        expect(out).toEqual({
          rows: { costOnly: 4, other: 6, unmatched: 0 },
          // costOnly accounts: claude/same, codex/same. other accounts: codex/both, claude/price. mixed: claude/mixed, claude/kept.
          accounts: { costOnly: 2, other: 2, mixed: 2 },
        });
        // Aggregates only: no identity, key or label reaches the answer.
        expect(JSON.stringify(out)).not.toMatch(/synthetic|hh:|claude|codex/u);
        // Reading never writes.
        expect(JSON.stringify(await db`SELECT to_jsonb(g) AS row FROM gateway_usage g ORDER BY ts, historical_key`)).toBe(ledger);
        expect(JSON.stringify(await db`SELECT to_jsonb(a) AS row FROM gateway_usage_historical_audit a ORDER BY id`)).toBe(audit);
      });
    });

    test("an audit row without a ledger match stays counted as a row and joins no account", async () => {
      await isolated(async (db) => {
        await seed(db, "2026-10-01T12:00:00Z", "claude", "synthetic-gone", "hh:daily:claude:synthetic-gone:a");
        await edit(db, "2026-10-01T12:00:00Z", "hh:daily:claude:synthetic-gone:a", "est_cost_usd = 1");
        // The delete guard keeps host rows. Lift it in this private copy to simulate a ledger row that is gone.
        await db`ALTER TABLE gateway_usage DISABLE TRIGGER gateway_usage_keep_host_history`;
        await db`DELETE FROM gateway_usage`;
        // The row keeps its edit class but cannot name an account, so it counts in no account.
        expect(await edits(db)).toEqual({ rows: { costOnly: 1, other: 0, unmatched: 1 }, accounts: { costOnly: 0, other: 0, mixed: 0 } });
      });
    });

    test("a failed bounded read reports unknown and keeps every other diagnostics part", async () => {
      await isolated(async (db) => {
        await seed(db, "2026-10-01T12:00:00Z", "claude", "synthetic-a", "hh:daily:claude:synthetic-a:a");
        await edit(db, "2026-10-01T12:00:00Z", "hh:daily:claude:synthetic-a:a", "est_cost_usd = 1");
        expect((await edits(db))?.rows.costOnly).toBe(1);
        await db`ALTER TABLE gateway_usage_historical_audit RENAME COLUMN old_row TO old_row_gone`;
        const diag = await readProjectsDiagnostics(db, new Date("2026-12-13T00:00:00Z"));
        expect(diag.unrecordedHostEdits).toBeNull();
        expect(diag.historyPublication).not.toBeNull();
        expect(Array.isArray(diag.unattributedByMonthSource)).toBe(true);
        expect(diag.liveCutoffs).toBeDefined();
      });
    });

    test("the read runs in a read-only transaction and scans the partial audit index", async () => {
      await isolated(async (db) => {
        await seed(db, "2026-10-01T12:00:00Z", "claude", "synthetic-a", "hh:daily:claude:synthetic-a:a");
        await edit(db, "2026-10-01T12:00:00Z", "hh:daily:claude:synthetic-a:a", "est_cost_usd = 1");
        await db`ANALYZE gateway_usage_historical_audit`;
        const plan = await db.begin("READ ONLY", async (tx) => {
          await tx`SET LOCAL enable_seqscan = off`;
          return (await tx.unsafe(`EXPLAIN ${HOST_PROJECTION_EDITS_SQL}`, ["UPDATE"])).map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n");
        });
        expect(plan).toMatch(/Index.*gateway_usage_historical_audit.*ts_historical_key_idx|ts_historical_key_idx/u);
        await expect(db.begin("READ ONLY", async (tx) => {
          await tx.unsafe(HOST_PROJECTION_EDITS_SQL, ["UPDATE"]);
          await tx`UPDATE gateway_usage_historical_audit SET operation = operation WHERE false`;
        })).rejects.toMatchObject({ errno: "25006" });
        expect((await edits(db))?.rows.costOnly).toBe(1);
      });
    });
  });
}
