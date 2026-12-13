import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import {
  ARCHIVED_PROJECT_METADATA_VERSION,
  backfillTranscriptDetectedProjects,
  bedrockRegistryFingerprint,
  HISTORICAL_HISTORY_RECONCILE_VERSION, HISTORICAL_INGEST_LOCK_KEY,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
  loadUnpricedProjectDays,
  refreshArchiveProof,
  readHistoricalBedrockIdentities,
  type HistoricalIngestOptions,
} from "../../src/gateway/historical-ingest-pg.ts";
import { PROJECTS_ROLLUP_INSERT_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import { PgTranscriptIndex } from "../../src/gateway/transcripts/index-store.ts";
import { advanceSessionIndex } from "../../src/cli/sessions/indexer.ts";
import { classifyTranscript } from "../../src/gateway/transcripts/classify.ts";
import type { HomeFileRow } from "../../src/gateway/home-store.ts";
import { registerBedrockPreviewLoader, compareRetainedProjects, readRetainedSessionPreview, readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { sealPart } from "../../src/gateway/transcripts/seal.ts";
import { TRANSCRIPT_METADATA_VERSION } from "../../src/gateway/transcripts/shipper.ts";
import { FakeObjects, makeKeys, sha } from "./sessions-enrich-kit.ts";
import { authoriseHistoricalWriter, inspectSnapshotCoverage, rollbackHistoricalRepair } from "../../src/gateway/historical-ledger-pg.ts";
import { type GatewayProvider, type UsageHistoryRow } from "../../src/gateway/types.ts";
import { PROJECT_RECOVERY_VERSION, recoverHistoricalProjects, rollbackRecoveredProjects } from "../../src/gateway/project-recovery-pg.ts";
import { SAFE_SESSION_SQL, sessionFromHistoricalKey } from "../../src/gateway/project-recovery.ts";
import { migrate, PgGatewayStore } from "../../src/gateway/pg-store.ts";
import { backfillNullCosts, ratesFor, rewindRollups } from "../../src/gateway/cost-backfill-pg.ts";
import { setFetchedChatPriceLookup } from "../../src/identities/model-pricing.ts";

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

  // Keep the reconcile and archive candidate scans isolated from other database tests.
  async function withIngestTables(runTest: (db: SQL, other: SQL) => Promise<void>, hypertable = false): Promise<void> {
    await migrate(url!);
    const schema = `historical_repair_${crypto.randomUUID().replaceAll("-", "")}`;
    const db = new SQL(url!, { max: 1 });
    const other = new SQL(url!, { max: 1 });
    try {
      await db`CREATE SCHEMA ${db(schema)}`;
      await db`SET search_path = ${db(schema)}, public`;
      await other`SET search_path = ${other(schema)}, public`;
      const tables = [
        "gateway_apps", "gateway_usage", "gateway_usage_history", "gateway_usage_tools_state", "gateway_usage_projects_state", "gateway_usage_projects_daily", "gateway_usage_projects_history",
        "gateway_usage_historical_history_state", "gateway_usage_historical_file_state", "gateway_usage_historical_session_state",
        "gateway_usage_history_repairs", "gateway_usage_history_repair_control", "gateway_usage_historical_audit",
        "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows",
        "gateway_usage_project_recovery_row_history", "gateway_usage_project_recovery_days", "gateway_usage_project_recovery_stats",
        "ais_transcript_file", "ais_transcript_part", "ais_session_file", "ais_session_part", "ais_session_path",
        "gateway_usage_archive_proof", "gateway_usage_archive_proof_seed", "gateway_usage_archive_proof_publication",
      ];
      const triggers = (await db`
        SELECT c.relname AS table_name, pg_get_triggerdef(t.oid) AS ddl
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables}::text[]) AND NOT t.tgisinternal
          AND t.tgname NOT LIKE 'ts_%'`) as Array<{ table_name: string; ddl: string }>;
      for (const table of tables) {
        await db`CREATE TABLE ${db(table)} (LIKE public.${db(table)} INCLUDING ALL)`;
      }
      if (hypertable && (await db`SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'`).length > 0) {
        await db`SELECT create_hypertable('gateway_usage', 'ts')`;
      }
      for (const t of triggers) {
        await db.unsafe(t.ddl.replace(new RegExp(` ON (?:public\\.)?${t.table_name} `, "u"), ` ON ${schema}.${t.table_name} `));
      }
      await db`SET TIME ZONE 'UTC'`;
      await db`INSERT INTO gateway_usage_history_repair_control (id) VALUES (1)`;
      await runTest(db, other);
    } finally {
      await other.close();
      try {
        await db`DROP SCHEMA IF EXISTS ${db(schema)} CASCADE`;
      } finally {
        await db.close();
      }
    }
  }

  test("retained comparison isolates accounts, versions, token columns and zones without rewriting history", async () => {
    await withIngestTables(async db => {
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, project, requests, input_tokens, est_cost_usd)
        VALUES ('UTC', '2026-09-10', 'claude', 'fixture-a', 'fixture/first', 1, 10, 5),
               ('UTC', '2026-09-10', 'claude', 'fixture-b', 'fixture/first', 1, 10, 5),
               ('UTC', '2026-09-10', 'claude', 'fixture-c', 'fixture/first', 1, 10, 5),
               ('Asia/Bangkok', '2026-09-10', 'claude', 'fixture-a', 'fixture/first', 1, 10, 5)`);
      await db`UPDATE gateway_usage_projects_daily SET project = ''`;
      await db`UPDATE gateway_usage_projects_daily SET project = 'fixture/second' WHERE identity = 'fixture-a'`;
      await db`UPDATE gateway_usage_projects_daily SET project = '' WHERE identity = 'fixture-a'`;
      await db`UPDATE gateway_usage_projects_daily SET input_tokens = 9, output_tokens = 1 WHERE identity = 'fixture-b'`;
      await db`UPDATE gateway_usage_projects_daily SET identity = 'fixture-d' WHERE identity = 'fixture-c'`;
      const history = () => db`SELECT revision, prior_row FROM gateway_usage_projects_history ORDER BY revision`;
      const before = await history();
      expect(before.length).toBeGreaterThan(4);
      for (let pass = 0; pass < 2; pass++) {
        expect(await compareRetainedProjects(db, "UTC")).toEqual([
          { provider: "claude", comparison: "balanced", groups: 1, previousBlankUsd: 0, currentBlankUsd: 5,
            increasesUsd: 5, decreasesUsd: 0, singleProjectLoss: { groups: 1, requests: 1, tokens: 10, estCostUsd: 5 } },
          { provider: "claude", comparison: "current_only", groups: 1, previousBlankUsd: null, currentBlankUsd: 5 },
          { provider: "claude", comparison: "different", groups: 1, previousBlankUsd: 0, currentBlankUsd: 5 },
          { provider: "claude", comparison: "retained_only", groups: 1, previousBlankUsd: 0, currentBlankUsd: null },
        ]);
      }
      expect(await history()).toEqual(before);
    });
  });

  test("separates exact project losses from gains, multiple labels and mixed token movements", async () => {
    await withIngestTables(async db => {
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, project, requests, input_tokens, output_tokens, est_cost_usd)
        VALUES ('UTC','2026-09-10','claude','a','fixture/one',3,20,10,7),
               ('UTC','2026-09-10','claude','a','',1,5,1,1),
               ('UTC','2026-09-10','claude','b','',1,2,1,2),
               ('UTC','2026-09-10','claude','c','fixture/one',1,2,1,3),
               ('UTC','2026-09-10','claude','c','fixture/two',1,2,1,4),
               ('UTC','2026-09-10','claude','d','fixture/one',2,3,2,5),
               ('UTC','2026-09-10','claude','d','',1,2,4,1)`);
      await db.begin(async tx => {
        await tx`DELETE FROM gateway_usage_projects_daily WHERE zone = 'UTC'`;
        await tx.unsafe(`
          INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, project, requests, input_tokens, output_tokens, est_cost_usd)
          VALUES ('UTC','2026-09-10','claude','a','fixture/one',1,4,2,2),
                 ('UTC','2026-09-10','claude','a','',3,21,9,6),
                 ('UTC','2026-09-10','claude','b','fixture/two',1,2,1,2),
                 ('UTC','2026-09-10','claude','c','',2,4,2,7),
                 ('UTC','2026-09-10','claude','d','fixture/one',1,1,3,1),
                 ('UTC','2026-09-10','claude','d','',2,4,3,5)`);
      });
      const result = await db.begin("READ ONLY", tx => compareRetainedProjects(tx, "UTC"));
      expect(result).toEqual([{ provider: "claude", comparison: "balanced", groups: 4, previousBlankUsd: 4, currentBlankUsd: 18,
        increasesUsd: 16, decreasesUsd: 2, singleProjectLoss: { groups: 1, requests: 2, tokens: 24, estCostUsd: 5 } }]);
    });
  });

  test("does not infer a single loss from unknown identities, missing priced requests or rounded costs", async () => {
    await withIngestTables(async db => {
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, project, requests, input_tokens, est_cost_usd, unpriced_requests)
        VALUES ('UTC','2026-09-10','claude','-','fixture/one',1,2,1,0),
               ('UTC','2026-09-10','claude','b','fixture/one',2,5,3,1),
               ('UTC','2026-09-10','claude','c','fixture/one',1,2,1,0)`);
      await db.begin(async tx => {
        await tx`UPDATE gateway_usage_projects_daily SET project = '', est_cost_usd =
          CASE identity WHEN 'c' THEN 1.0000001 WHEN 'b' THEN 1 ELSE est_cost_usd END, requests = 1, input_tokens = 2`;
        await tx`INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, project, requests, input_tokens, est_cost_usd)
          VALUES ('UTC','2026-09-10','claude','b','fixture/one',1,3,2)`;
      });
      const rows = await compareRetainedProjects(db, "UTC");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.groups).toBe(3);
      expect(rows[0]?.singleProjectLoss).toEqual({ groups: 0, requests: 0, tokens: 0, estCostUsd: 0 });
      await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC','2026-09-11',true)`;
      expect(await readRetainedSessionPreview(db)).toEqual({ zone: "UTC", rows: [] });
    });
  });

  test("retained session preview requires exact counters and independent account-scoped evidence", async () => {
    await withIngestTables(async db => {
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, requests, input_tokens, est_cost_usd)
        VALUES ('Asia/Bangkok','2026-09-10','claude','a','cli','fixture/one',5,40,10),
               ('Asia/Bangkok','2026-09-10','claude','b','cli','fixture/one',1,10,5),
               ('Asia/Bangkok','2026-09-10','claude','c','cli','fixture/one',1,10,6),
               ('Asia/Bangkok','2026-09-10','claude','d','cli','fixture/one',1,10,7),
               ('Asia/Bangkok','2026-09-10','claude','e','cli','fixture/one',2,10,8),
               ('Asia/Bangkok','2026-09-10','claude','k','cli','fixture/one',1,10,15),
               ('Asia/Bangkok','2026-09-10','claude','l','cli','fixture/one',1,10,16),
               ('Asia/Bangkok','2026-09-10','claude','m','cli','fixture/one',2,10,17),
               ('Asia/Bangkok','2026-09-10','claude','f','cli','fixture/one',1,10,9),
               ('Asia/Bangkok','2026-09-10','claude','f','cli','',1,10,2),
               ('Asia/Bangkok','2026-09-10','claude','j','cli','fixture/one',1,10,0.000001),
               ('Asia/Bangkok','2026-09-10','claude','j','cli','',1,10,0),
               ('Asia/Bangkok','2026-09-10','claude','g','cli','fixture/one',1,10,11),
               ('Asia/Bangkok','2026-09-10','claude','h','cli','fixture/one',1,10,12),
               ('Asia/Bangkok','2026-09-10','claude','i','cli','fixture/one',1,10,14)`);
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, requests, input_tokens, est_cost_usd, model)
        VALUES ('Asia/Bangkok','2026-09-10','claude','g','cli','fixture/one',1,20,13,'other'),
               ('Asia/Bangkok','2026-09-10','claude','i','cli','fixture/one',1,20,15,'other'),
               ('Asia/Bangkok','2026-09-10','claude','m','cli','fixture/one',1,20,18,'other')`);
      await db.unsafe(`
        INSERT INTO gateway_usage (ts, provider, identity, client, app, session_key, project, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed)
        SELECT ts::timestamptz, 'claude', account, 'cli', app, session, project, inp, 0, 0, 0, cost, 'ok', 200, 1, false
        FROM (VALUES
          ('2026-09-09T16:59:59.999Z','a','fixture','before',NULL,10,50),
          ('2026-09-09T17:00Z','a','fixture','direct',NULL,6,0.25),
          ('2026-09-10T16:59:59.999Z','a','fixture','direct',NULL,4,0.75),
          ('2026-09-10T17:00Z','a','fixture','after',NULL,10,50),
          ('2026-09-10T00:00Z','a','fixture','foreign',NULL,10,2),
          ('2026-09-10T01:00Z','a','fixture','mixed',NULL,10,3),
          ('2026-09-10T02:00Z','a','fixture',NULL,'fixture/.git',10,4),
          ('2026-09-10T02:00Z','a','unrelated','different',NULL,10,1),
          ('2026-09-10T02:00Z','g','fixture','first',NULL,20,11),
          ('2026-09-10T02:00Z','g','fixture','second',NULL,10,13),
          ('2026-09-10T02:00Z','h','fixture','wrong-app',NULL,10,12),
          ('2026-09-10T02:00Z','i','fixture','partial',NULL,10,14),
          ('2026-09-08T00:00Z','i','fixture','partial','fixture/one',1,1),
          ('2026-09-10T02:00Z','b','fixture','foreign',NULL,9,5),
          ('2026-09-10T02:00Z','c','fixture','foreign',NULL,10,5),
          ('2026-09-10T02:00Z','e','fixture','foreign',NULL,10,8),
          ('2026-09-10T02:00Z','k','fixture','extra',NULL,5,7),
          ('2026-09-10T03:00Z','k','fixture','extra',NULL,5,8),
          ('2026-09-10T02:00Z','l','fixture','unpriced',NULL,10,NULL),
          ('2026-09-10T02:00Z','m','fixture','first',NULL,10,17),
          ('2026-09-10T02:00Z','m','fixture','second',NULL,10,9),
          ('2026-09-10T03:00Z','m','fixture','second',NULL,10,9),
          ('2026-09-01T00:00Z','a','fixture','direct','fixture/one.git',1,1),
          ('2026-09-01T00:00Z','b','fixture','foreign','fixture/one',1,1),
          ('2026-09-01T00:00Z','a','fixture','mixed','fixture/one',1,1),
          ('2026-09-02T00:00Z','a','other','mixed',NULL,1,1)
        ) AS events(ts,account,app,session,project,inp,cost)`);
      // The totals for g match, but its model token counts are reversed. An unrelated app must not mask a's evidence.
      await db`UPDATE gateway_usage SET model = 'other' WHERE session_key = 'second'`;
      await db`UPDATE gateway_usage_projects_daily SET project = '', app = CASE
        WHEN project = '' THEN 'previous' WHEN identity = 'h' OR (identity = 'i' AND model = 'other') THEN 'historical-ingest' ELSE 'fixture' END`;
      expect(await readRetainedSessionPreview(db)).toBeUndefined();
      await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('Asia/Bangkok','2026-09-11',true)`;
      for (let pass = 0; pass < 2; pass++) {
        const preview = await readRetainedSessionPreview(db);
        expect(preview?.zone).toBe("Asia/Bangkok");
        expect(preview?.rows).toEqual([
          { provider: "claude", reason: "conflict", requests: 1, tokens: 10, estCostUsd: 3 },
          { provider: "claude", reason: "no_session", requests: 1, tokens: 10, estCostUsd: 4 },
          { provider: "claude", reason: "same_session", requests: 2, tokens: 10, estCostUsd: 1 },
          { provider: "claude", reason: "unconfirmed", requests: 1, tokens: 10, estCostUsd: 2 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "cost", requests: 1, tokens: 10, estCostUsd: 6,
            costDifference: { disputedKeys: 1, signedUsd: "-1", absoluteUsd: "1", maxAbsoluteUsd: "1" } },
          { provider: "claude", reason: "unmatched_balance", mismatch: "extra_live_requests", requests: 1, tokens: 10, estCostUsd: 15 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "fewer_live_requests", requests: 2, tokens: 10, estCostUsd: 8 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "historical_import", requests: 1, tokens: 10, estCostUsd: 12 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "mixed_request_counts", requests: 3, tokens: 30, estCostUsd: 35 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "mixed_sources", requests: 2, tokens: 30, estCostUsd: 29 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "no_live_candidates", requests: 1, tokens: 10, estCostUsd: 7 },
          // A zero-cost previous blank is still a prior row. Keep the fractional movement.
          { provider: "claude", reason: "unmatched_balance", mismatch: "prior_blank", requests: 2, tokens: 20, estCostUsd: 9.000001 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "token_counts", requests: 3, tokens: 40, estCostUsd: 29 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "unpriced_counts", requests: 1, tokens: 10, estCostUsd: 16 },
        ]);
      }
      // Without any usable session keys the dated scan alone must account for every movement.
      const before = (await readRetainedSessionPreview(db))!.rows;
      await db`UPDATE gateway_usage SET session_key = ' ' WHERE project IS NULL`;
      const after = (await readRetainedSessionPreview(db))!.rows;
      expect(after).toEqual([
        { provider: "claude", reason: "no_session", requests: 5, tokens: 40, estCostUsd: 10 },
        ...before.filter(row => row.reason === "unmatched_balance"),
      ]);
    });
  });

  test("retained preview separates excess blank requests offset by named daily growth from unexplained ones", async () => {
    await withIngestTables(async db => {
      // p: balanced. q: raw excess exceeds the named growth. r: balanced after subtracting a stored label.
      // s: the first model balances. A cost difference on the equal-count model rejects the group.
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, app, requests, input_tokens, est_cost_usd)
        VALUES ('UTC','2026-09-10','claude','p','cli','fixture/one','fixture',3,30,9),
               ('UTC','2026-09-10','claude','q','cli','fixture/one','fixture',3,33,9),
               ('UTC','2026-09-10','claude','r','cli','fixture/one','fixture',4,48,12),
               ('UTC','2026-09-10','claude','s','cli','fixture/one','fixture',3,39,9)`);
      await db`INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, app, model, requests, input_tokens, est_cost_usd)
        VALUES ('UTC','2026-09-10','claude','s','cli','fixture/one','fixture','other',1,13,3)`;
      await db.begin(async tx => {
        await tx`UPDATE gateway_usage_projects_daily SET project = '',
          requests = 1, input_tokens = CASE identity WHEN 'p' THEN 10 WHEN 'q' THEN 11 WHEN 'r' THEN 12 ELSE 13 END, est_cost_usd = 3`;
        await tx`INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, app, requests, input_tokens, est_cost_usd)
          VALUES ('UTC','2026-09-10','claude','p','cli','fixture/one','fixture',2,20,6),
                 ('UTC','2026-09-10','claude','q','cli','fixture/one','fixture',2,22,6),
                 ('UTC','2026-09-10','claude','r','cli','fixture/one','fixture',3,36,9),
                 ('UTC','2026-09-10','claude','s','cli','fixture/one','fixture',2,26,6)`;
      });
      await db.unsafe(`
        INSERT INTO gateway_usage (ts, provider, identity, client, app, project, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed)
        SELECT ts::timestamptz, 'claude', account, 'cli', 'fixture', project,
          CASE account WHEN 'p' THEN 10 WHEN 'q' THEN 11 WHEN 'r' THEN 12 ELSE 13 END, 0, 0, 0, cost, 'ok', 200, 1, false
        FROM (VALUES
          ('2026-09-10T01:00Z','p',NULL,3),('2026-09-10T02:00Z','p',NULL,3),('2026-09-10T03:00Z','p',NULL,3),
          ('2026-09-10T01:00Z','q',NULL,3),('2026-09-10T02:00Z','q',NULL,3),('2026-09-10T03:00Z','q',NULL,3),
          ('2026-09-10T04:00Z','q',NULL,3),
          ('2026-09-10T01:00Z','r',NULL,3),('2026-09-10T02:00Z','r',NULL,3),('2026-09-10T03:00Z','r',NULL,3),
          ('2026-09-10T04:00Z','r','fixture/one',3),
          ('2026-09-10T01:00Z','s',NULL,3),('2026-09-10T02:00Z','s',NULL,3),('2026-09-10T03:00Z','s',NULL,3)
        ) AS events(ts,account,project,cost)`);
      await db`INSERT INTO gateway_usage (ts, provider, identity, client, app, model, input_tokens, output_tokens,
        cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed)
        VALUES ('2026-09-10T04:00Z','claude','s','cli','fixture','other',13,0,0,0,4,'ok',200,1,false)`;
      await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC','2026-09-11',true)`;
      for (let pass = 0; pass < 2; pass++) {
        const preview = await readRetainedSessionPreview(db);
        expect(preview?.rows).toEqual([
          { provider: "claude", reason: "unmatched_balance", mismatch: "extra_live_requests", requests: 3, tokens: 37, estCostUsd: 9 },
          { provider: "claude", reason: "unmatched_balance", mismatch: "extra_live_requests_offset", requests: 2, tokens: 22, estCostUsd: 6 },
        ]);
      }
    });
  });

  test("retained preview splits cost mismatches that match a flat float8 sum", async () => {
    await withIngestTables(async db => {
      // u: two sessions and two models; the daily float8 equals a flat float8 SUM, but the numeric sum of
      // per-session subtotals differs. v: the daily cost really differs. w: one model replays, one does not.
      // x: two models differ by +1 and -1 in opposite directions, so the signed sum cancels and the absolute sum must not.
      await db.unsafe(`
        INSERT INTO gateway_usage_projects_daily (zone, day, provider, identity, client, project, app, model, requests, input_tokens, est_cost_usd)
        VALUES ('UTC','2026-09-10','claude','u','cli','fixture/one','fixture','',2,20,(1.0::float8 + 1e-16::float8)),
               ('UTC','2026-09-10','claude','u','cli','fixture/one','fixture','other',1,10,0.3),
               ('UTC','2026-09-10','claude','v','cli','fixture/one','fixture','',2,20,5),
               ('UTC','2026-09-10','claude','w','cli','fixture/one','fixture','',2,20,(1.0::float8 + 1e-16::float8)),
               ('UTC','2026-09-10','claude','w','cli','fixture/one','fixture','other',1,10,7),
               ('UTC','2026-09-10','claude','x','cli','fixture/one','fixture','',2,20,2),
               ('UTC','2026-09-10','claude','x','cli','fixture/one','fixture','other',1,10,2)`);
      await db`UPDATE gateway_usage_projects_daily SET project = ''`;
      await db.unsafe(`
        INSERT INTO gateway_usage (ts, provider, identity, client, app, model, session_key, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed)
        SELECT ts::timestamptz, 'claude', account, 'cli', 'fixture', model, session, 10, 0, 0, 0, cost, 'ok', 200, 1, false
        FROM (VALUES
          ('2026-09-10T01:00Z','u','','s1',1.0::float8),('2026-09-10T02:00Z','u','','s2',1e-16::float8),
          ('2026-09-10T03:00Z','u','other','s2',0.3::float8),
          ('2026-09-10T01:00Z','v','','s1',2.0::float8),('2026-09-10T02:00Z','v','','s2',2.5::float8),
          ('2026-09-10T01:00Z','w','','s1',1.0::float8),('2026-09-10T03:00Z','w','','s3',1e-16::float8),
          ('2026-09-10T02:00Z','w','other','s1',6.0::float8),
          ('2026-09-10T01:00Z','x','','s1',1.5::float8),('2026-09-10T02:00Z','x','','s2',1.5::float8),
          ('2026-09-10T03:00Z','x','other','s1',1.0::float8)
        ) AS events(ts,account,model,session,cost)`);
      await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC','2026-09-11',true)`;
      const before = await db`SELECT * FROM gateway_usage ORDER BY ts, identity, model`;
      const rows = (await readRetainedSessionPreview(db))!.rows;
      expect(rows).toEqual([
        { provider: "claude", reason: "unmatched_balance", mismatch: "cost", requests: 8, tokens: 80, estCostUsd: 17,
          // v: -0.5. w: +1e-16 and -1. x: +1 and -1. Matched raw numeric minus daily numeric, per key.
          costDifference: { disputedKeys: 5, signedUsd: "-1.4999999999999999", absoluteUsd: "3.5000000000000001", maxAbsoluteUsd: "1" } },
        // u: one tiny genuine numeric difference that an epsilon or a float round trip would hide.
        { provider: "claude", reason: "unmatched_balance", mismatch: "cost_float_replay", requests: 3, tokens: 30, estCostUsd: 1.3,
          costDifference: { disputedKeys: 1, signedUsd: "0.0000000000000001", absoluteUsd: "0.0000000000000001", maxAbsoluteUsd: "0.0000000000000001" } },
      ]);
      // Conservation: the split rows still add up to the retained movement of all four groups.
      expect(rows.reduce((n, r) => n + r.requests, 0)).toBe(11);
      expect(rows.reduce((n, r) => n + r.estCostUsd, 0)).toBeCloseTo(18.3, 9);
      expect(await db`SELECT * FROM gateway_usage ORDER BY ts, identity, model`).toEqual(before);
    });
  });

  const bedrockDay = "2026-10-09";
  const historyIdentity = "legacy-fixture";
  const archiveAlias = "archive-fixture";
  const archiveProject = "fixture-org/fixture-repo";
  const addBedrockSnapshot = (db: SQL, generation: string) => db`
    INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
    VALUES ('host-snapshot-daily', ${generation}, ' AWS-BEDROCK ', ${historyIdentity}, ${bedrockDay}, 100, 5, 'UTC')`;
  const codexAliasEvidence = (inputTokens = 100, project: string | null = archiveProject, index = 0): HistoricalUsageEvent => ({
    ...event(`${bedrockDay}T08:00:00.000Z`, `tr:codex:${archiveAlias}:fixture-session:${index}`, project, inputTokens, 0),
    provider: "codex", identity: archiveAlias, outputTokens: 0, sessionKey: "fixture-session", client: "codex",
  });
  const addCodexAliasEvidence = (db: SQL) => db.begin(async (tx) => {
    await authoriseHistoricalWriter(tx);
    return insertEventsInTx(tx, [codexAliasEvidence()]);
  });
  const bedrockRows = (db: SQL) => db`
    SELECT historical_key, project, input_tokens, est_cost_usd FROM gateway_usage
    WHERE provider = 'bedrock' AND historical_active ORDER BY historical_key`;
  const watermark = (db: SQL) => db`SELECT * FROM gateway_usage_historical_history_state ORDER BY source`;
  const registryFile = (tool: "Bedrock" | "Codex", name?: string, aliases: string[] = []): HomeFileRow => ({
    path: tool === "Bedrock" ? ".ais/bedrock/identities.json" : ".codex/identities.json",
    kind: tool === "Bedrock" ? "derived" : "registry",
    account: null, sha256: "", version: 1,
    content: Buffer.from(JSON.stringify({ version: 1, identities: name
      ? [{ name, aliases, retired: tool === "Codex", label: "Fixture account", configDir: "~/fixture-profile" }]
      : [] })),
  });
  const readTestRegistries = (listed: HomeFileRow[], readable = listed) => readHistoricalBedrockIdentities({
    list: async () => listed.map(({ content: _content, ...meta }) => meta),
    get: async (paths) => readable.filter(({ path }) => paths.includes(path)),
  });

  for (const [zone, ts] of [
    ["Asia/Bangkok", "2026-10-08T17:01:00Z"],
    ["America/Los_Angeles", "2026-10-10T06:59:00Z"],
  ] as const) {
    test(`Bedrock evidence uses the stored account day in ${zone}`, async () => {
      await withIngestTables(async (db) => {
        await db`
          INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
          VALUES ('host-snapshot-daily', '2026-10-12', 'bedrock', ${archiveAlias}, ${bedrockDay}, 100, 5, ${zone})`;
        await db.begin(async tx => {
          await authoriseHistoricalWriter(tx);
          return insertEventsInTx(tx, [{ ...codexAliasEvidence(), ts }]);
        });
        expect((await readProjectsDiagnostics(db)).historyPublication).toMatchObject({ paused: false, staleSources: 1 });
        await ingestHistoricalUsageBatch(db);
        expect(await bedrockRows(db)).toEqual([{
          historical_key: `hh:daily:bedrock:${archiveAlias}:${bedrockDay}::p:${archiveProject}`,
          project: archiveProject, est_cost_usd: 5, input_tokens: "100",
        }]);
        expect((await readProjectsDiagnostics(db)).historyPublication).toMatchObject({ staleSources: 0, blockedAccounts: 0 });
        expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
        const [balance] = await db`SELECT sum(input_tokens)::int AS tokens, sum(est_cost_usd) AS cost
          FROM gateway_usage WHERE historical_active AND provider = 'bedrock'`;
        expect(balance).toEqual({ tokens: 100, cost: 5 });
      });
    });
  }

  test("paused Bedrock alias preview preserves blank shares and rejects conflicting or unavailable registries", async () => {
    await withIngestTables(async db => {
      await addBedrockSnapshot(db, "2026-10-12T00:00:00Z");
      await db.begin(async tx => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [codexAliasEvidence(60), { ...codexAliasEvidence(40, archiveProject, 1), sessionKey: null }]);
      });
      const ledger = () => db`SELECT * FROM gateway_usage ORDER BY historical_key`;
      const snapshots = () => db`SELECT * FROM gateway_usage_history ORDER BY identity`;
      const before = await ledger();
      const source = await snapshots();
      const codex = registryFile("Codex", historyIdentity, [archiveAlias]);
      let reads = 0;
      registerBedrockPreviewLoader(db, () => {
        reads++;
        return readTestRegistries([registryFile("Bedrock"), codex]);
      });
      const coverage = async () => (await readProjectsDiagnostics(db)).historyPublication?.coverage;
      expect(await coverage()).toBeUndefined();
      expect(reads).toBe(0);
      await db`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
      const preview = await coverage();
      expect(preview?.bedrockEvidence?.previewCostUsd).toMatchObject({ total: 5, attributed: 0, unmatched: { noCodexTokens: 5 } });
      expect(preview?.bedrockAliasPreview).toEqual([{ month: "2026-10", total: 5, direct: 0, attributed: 3, blank: 2 }]);
      registerBedrockPreviewLoader(db, () => readTestRegistries([registryFile("Bedrock", "other-owner", [archiveAlias]), codex]));
      expect((await coverage())?.bedrockAliasPreview).toEqual([{ month: "2026-10", total: 5, direct: 0, attributed: 0, blank: 5 }]);
      registerBedrockPreviewLoader(db, () => readTestRegistries([codex]));
      expect((await coverage())?.bedrockAliasPreview).toBeNull();
      registerBedrockPreviewLoader(db, () => readTestRegistries([codex], []));
      const unavailable = await coverage();
      expect(unavailable?.bedrockAliasPreview).toBeUndefined();
      expect(unavailable?.bedrockEvidence).toEqual(preview?.bedrockEvidence);
      expect(await ledger()).toEqual(before);
      expect(await snapshots()).toEqual(source);
      expect(await watermark(db)).toHaveLength(0);
    });
  });

  test("the paused Bedrock cost preview conserves partial and unrelated shares without publishing", async () => {
    await withIngestTables(async db => {
      const generation = "2026-10-12T00:00:00Z";
      await addBedrockSnapshot(db, generation);
      await db`INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
        VALUES ('host-snapshot-daily', ${generation}, 'bedrock', ${archiveAlias}, ${bedrockDay}, 100, 10, 'UTC')`;
      await db.begin(async tx => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [codexAliasEvidence(60), codexAliasEvidence(40, null, 1)]);
      });
      await db`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
      const ledger = async () => [...await db`SELECT * FROM gateway_usage ORDER BY historical_key`];
      const snapshots = async () => [...await db`SELECT * FROM gateway_usage_history ORDER BY identity`];
      const before = await ledger();
      const source = await snapshots();
      // Two host spellings on one day cannot both claim the same transcript.
      registerBedrockPreviewLoader(db, () => readTestRegistries([
        registryFile("Bedrock"), registryFile("Codex", historyIdentity, [archiveAlias]),
      ]));
      const coverage = (await readProjectsDiagnostics(db)).historyPublication?.coverage;
      expect(coverage?.bedrockAliasPreview).toEqual([{ month: "2026-10", total: 15, direct: 6, attributed: 6, blank: 9 }]);
      const preview = coverage?.bedrockEvidence;
      expect(preview).toMatchObject({
        pricedAccountDays: 2, matchedAccountDays: 1, partiallyMatchedAccountDays: 1,
        previewCostUsd: { total: 15, attributed: 6, partialBlank: 4, unmatched: { noCodexTokens: 5 } },
      });
      expect(await ledger()).toEqual(before);
      expect(await snapshots()).toEqual(source);
      expect(await watermark(db)).toHaveLength(0);
    });
  });

  test("Bedrock shares require archive proof for missing Codex references and conserve the blank balance", async () => {
    await withIngestTables(async db => {
      const wrong = "fixture-org/foreign";
      const events = ["own-session", "foreign-session", "other-tool", "absent-session"].map((ref, i) => ({
        ...codexAliasEvidence(10, i === 0 ? archiveProject : wrong, i + 1),
        historicalKey: `tr:codex:${archiveAlias}:${ref}:${i + 1}`, sessionKey: i % 2 ? null : " ",
      }));
      await db.begin(async tx => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [codexAliasEvidence(60), ...events]);
      });
      for (const [kind, identity, ref] of [
        ["codex", archiveAlias, "own-session"], ["codex", "other-account", "foreign-session"],
        ["claude", archiveAlias, "other-tool"],
      ] as const) {
        await db`INSERT INTO ais_session_file (node, root, rel_path, kind, origin, identity, session_ref, head_sha256)
          VALUES ('fixture-node', 'fixture-root', ${ref + ".jsonl"}, ${kind}, 'fixture', ${identity}, ${ref}, 'fixture-head')`;
      }
      const ledger = () => db`SELECT * FROM gateway_usage ORDER BY historical_key`;
      const before = [...await ledger()];
      const shares = await db.begin("READ ONLY", tx => loadUnpricedProjectDays(tx, "UTC", [archiveAlias]));
      expect(shares.sort((a, b) => a.project.localeCompare(b.project))).toEqual([
        { identity: archiveAlias, day: bedrockDay, project: "", tokens: 30 },
        { identity: archiveAlias, day: bedrockDay, project: archiveProject, tokens: 70 },
      ]);
      expect([...await ledger()]).toEqual(before);
    });
  });

  // Bedrock archive proof: stored dependency rows, targeted markers and the published digest.
  const proofSession = "fixture-session";
  const archiveFile = (db: SQL, kind: string, identity: string | null, ref: string, root = "fixture-root") => db`
    INSERT INTO ais_session_file (node, root, rel_path, kind, origin, identity, session_ref, head_sha256)
    VALUES ('fixture-node', ${root}, ${ref + ".jsonl"}, ${kind}, 'fixture', ${identity}, ${ref}, 'fixture-head')`;
  const archiveTranscript = (db: SQL, identity: string, ref: string) => db`
    INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path)
    VALUES ('fixture-node', 'codex', ${identity}, '_', ${ref}, ${ref + ".jsonl"})`;
  const proofRows = (db: SQL) => db`
    SELECT identity, session, archived, dirty, ledger_dirty FROM gateway_usage_archive_proof ORDER BY identity, session` as Promise<Array<{
    identity: string; session: string; archived: boolean | null; dirty: boolean; ledger_dirty: boolean }>>;
  const published = async (db: SQL) => (await db`SELECT names, digest FROM gateway_usage_archive_proof_publication WHERE id = 1`)[0] as
    { names: string[]; digest: string } | undefined;
  const staleSources = async (db: SQL) => (await readProjectsDiagnostics(db)).historyPublication?.staleSources;
  /** The stored watermark of the snapshot inputs, computed the way the legacy reconciler did. It never carries a proof suffix. */
  const legacyWatermarks = async (db: SQL) => (await db`
    WITH latest AS (SELECT source, max(generation) AS generation FROM gateway_usage_history
      WHERE source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models') GROUP BY source)
    SELECT l.source, md5(string_agg(extract(epoch FROM h.imported_at)::text, ',' ORDER BY h.provider, h.identity, h.day, h.model)) AS watermark
    FROM latest l JOIN gateway_usage_history h USING (source, generation) GROUP BY l.source ORDER BY l.source`) as Array<{ source: string; watermark: string }>;
  const storedWatermarks = async (db: SQL) => (await db`
    SELECT source, input_watermark AS watermark FROM gateway_usage_historical_history_state ORDER BY source`) as Array<{ source: string; watermark: string }>;
  const addPendingSession = async (db: SQL, identity = archiveAlias, ref = proofSession) => db.begin(async tx => {
    await authoriseHistoricalWriter(tx);
    return insertEventsInTx(tx, [{ ...codexAliasEvidence(), identity, historicalKey: `tr:codex:${identity}:${ref}:0`, sessionKey: null }]);
  });
  test("archive dependencies follow provider and app changes even when the key stays fixed", async () => {
    await withIngestTables(async db => {
      await addPendingSession(db);
      await db`INSERT INTO gateway_usage_archive_proof_publication (id, names) VALUES (1, ARRAY[${archiveAlias}]::text[])`;
      await refreshArchiveProof(db);
      const before = await db`SELECT historical_key, input_tokens, est_cost_usd FROM gateway_usage`;
      for (const column of ["provider", "app"]) {
        const original = column === "provider" ? "codex" : "historical-ingest";
        await db`UPDATE gateway_usage SET ${db(column)} = 'claude'`;
        expect((await proofRows(db))[0]?.ledger_dirty).toBe(true);
        expect((await refreshArchiveProof(db)).dropped).toBe(1);
        await db`UPDATE gateway_usage SET ${db(column)} = ${original}`;
        expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, dirty: true, ledger_dirty: false, archived: null }]);
        expect((await refreshArchiveProof(db)).rechecked).toBe(1);
      }
      expect(await db`SELECT historical_key, input_tokens, est_cost_usd FROM gateway_usage`).toEqual(before);
    });
  });

  const addBedrockHistory = (db: SQL, identity = archiveAlias) => db`
    INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
    VALUES ('host-snapshot-daily', '2026-10-12', 'bedrock', ${identity}, ${bedrockDay}, 100, 5, 'UTC')`;
  const blankShare = { historical_key: `hh:daily:bedrock:${archiveAlias}:${bedrockDay}:`, project: null, input_tokens: "100", est_cost_usd: 5 };
  const namedShare = { ...blankShare, historical_key: `hh:daily:bedrock:${archiveAlias}:${bedrockDay}::p:${archiveProject}`, project: archiveProject };
  /** Record every statement. `after` runs once, right after the first statement that contains the given text. */
  const recorded = (db: SQL, log: string[], after?: { text: string; run: () => Promise<unknown> }): SQL => {
    let pending = after;
    const note = (text: string, run: () => Promise<unknown>): Promise<unknown> => {
      log.push(text);
      const result = run();
      if (pending && text.includes(pending.text)) {
        const hook = pending;
        pending = undefined;
        return result.then(async value => { await hook.run(); return value; });
      }
      return result;
    };
    const wrap = (target: any): any => new Proxy(target, {
      apply: (fn, self, args) => Array.isArray(args[0]) && "raw" in args[0]
        ? note((args[0] as string[]).join("?"), () => Reflect.apply(fn, self, args))
        : Reflect.apply(fn, self, args),
      get: (fn, prop) => {
        if (prop === "begin") return (...args: any[]) => fn.begin(...args.slice(0, -1), (tx: any) => args.at(-1)(wrap(tx)));
        if (prop === "unsafe") return (text: string, ...rest: unknown[]) => note(text, () => fn.unsafe(text, ...rest));
        const value = fn[prop];
        return typeof value === "function" ? value.bind(fn) : value;
      },
    });
    return wrap(db) as SQL;
  };
  const archiveReads = (log: string[]) => log.filter(text => /session_ref = ANY|session_id = ANY/.test(text));
  const ledgerScans = (log: string[]) => log.filter(text => /SELECT DISTINCT identity, /.test(text));

  test("archive proof arrival and withdrawal make the publication stale and reconcile idempotently", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      const ledgerBalance = async () => (await db`
        SELECT sum(input_tokens)::int AS tokens, sum(est_cost_usd)::float8 AS cost
        FROM gateway_usage WHERE historical_active AND provider = 'bedrock'`)[0];
      const ledger = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE app = 'historical-ingest' AND historical_key LIKE 'tr:%'`;

      // The insert trigger records the pending pair at once. Nothing is checked yet.
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: null, dirty: true, ledger_dirty: false }]);
      // Without proof the pending session keeps the blank share. The first pass records that state as current.
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([blankShare]);
      expect(await staleSources(db)).toBe(0);
      const settled = await published(db);
      expect(settled).toMatchObject({ names: [archiveAlias] });
      // The legacy watermark of every source is exactly the snapshot watermark: no proof suffix, no new byte.
      expect(await storedWatermarks(db)).toEqual(await legacyWatermarks(db));
      const settledState = await watermark(db);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await watermark(db)).toEqual(settledState);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: false, dirty: false, ledger_dirty: false }]);

      // Archive rows for another account, another tool or another session mark nothing and cannot change the proof.
      await archiveFile(db, "codex", "other-account", proofSession);
      await archiveFile(db, "claude", archiveAlias, proofSession);
      await archiveFile(db, "codex", archiveAlias, "unrelated-session");
      await archiveTranscript(db, "other-account", proofSession);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: false, dirty: false, ledger_dirty: false }]);
      expect(await staleSources(db)).toBe(0);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);

      // Proof arrives with no ledger or snapshot change: the archive record of this session now belongs to this account.
      await db`UPDATE ais_session_file SET identity = ${archiveAlias} WHERE kind = 'codex' AND session_ref = ${proofSession}`;
      expect((await proofRows(db))[0]).toMatchObject({ dirty: true });
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      expect(await staleSources(db)).toBe(0);
      expect(await ledgerBalance()).toEqual({ tokens: 100, cost: 5 });
      const proven = await published(db);
      expect(proven?.digest).not.toEqual(settled?.digest);
      expect(await storedWatermarks(db)).toEqual(await legacyWatermarks(db));
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await published(db)).toEqual(proven);

      // Proof is withdrawn: the share returns to blank, the digest returns to its first value and the originals stay intact.
      await db`DELETE FROM ais_session_file WHERE kind = 'codex' AND identity = ${archiveAlias} AND session_ref = ${proofSession}`;
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([blankShare]);
      expect(await staleSources(db)).toBe(0);
      expect(await published(db)).toEqual(settled);
      expect(await storedWatermarks(db)).toEqual(await legacyWatermarks(db));
      expect(await ledgerBalance()).toEqual({ tokens: 100, cost: 5 });
      expect(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE app = 'historical-ingest' AND historical_key LIKE 'tr:%'`).toEqual(ledger);
      expect(await db`SELECT count(*)::int AS n FROM gateway_usage WHERE provider = 'bedrock' AND NOT historical_active`).not.toEqual([{ n: 0 }]);
    });
  });

  test("an idle publication tick reads no archive row and scans no ledger row", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await archiveFile(db, "codex", archiveAlias, proofSession);
      await ingestHistoricalUsageBatch(db);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);

      const idle: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, idle))).historyEventsInserted).toBe(0);
      expect(idle.length).toBeGreaterThan(0);
      expect(archiveReads(idle)).toEqual([]);
      expect(ledgerScans(idle)).toEqual([]);
      const diagnostics: string[] = [];
      expect((await readProjectsDiagnostics(recorded(db, diagnostics))).historyPublication?.staleSources).toBe(0);
      expect(archiveReads(diagnostics)).toEqual([]);
      expect(ledgerScans(diagnostics)).toEqual([]);

      // Evidence that no dependency names marks nothing, so a tick after it is still idle.
      await archiveFile(db, "codex", archiveAlias, "unrelated-session");
      await archiveTranscript(db, "other-account", proofSession);
      await archiveTranscript(db, archiveAlias, "another-session");
      const afterUnrelated: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, afterUnrelated))).historyEventsInserted).toBe(0);
      expect(archiveReads(afterUnrelated)).toEqual([]);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: true, dirty: false, ledger_dirty: false }]);
      expect(await ingestHistoricalUsageBatch(db)).toMatchObject({ historyEventsInserted: 0 });

      // A path row never changes the proof of a session, so it marks nothing either.
      await db`INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
        SELECT id, 'fixture-node', 'second-root', 'copy.jsonl', 'fixture' FROM ais_session_file WHERE session_ref = ${proofSession} AND identity = ${archiveAlias}`;
      expect((await proofRows(db))[0]).toMatchObject({ dirty: false });
    });
  });

  test("only a marked pair is read again, and unrelated evidence of the same session republishes nothing", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await addPendingSession(db, archiveAlias, "fixture-second-session");
      await ingestHistoricalUsageBatch(db);
      const settled = await published(db);
      const state = await watermark(db);

      // A file with no account of its own could belong to any account, so it marks the pairs of its session only.
      await archiveFile(db, "codex", null, proofSession, "fixture-root/other-account");
      expect((await proofRows(db)).map(row => [row.session, row.dirty])).toEqual([["fixture-second-session", false], [proofSession, true]]);
      const log: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, log))).historyEventsInserted).toBe(0);
      // One batched archive read (session files, then transcripts), for the one marked pair. The file belongs to another account,
      // so the digest stays and nothing publishes.
      expect(archiveReads(log)).toHaveLength(2);
      expect(log.filter(text => /UPDATE gateway_usage_archive_proof /.test(text))).toHaveLength(1);
      expect(await published(db)).toEqual(settled);
      expect(await watermark(db)).toEqual(state);
      expect(await proofRows(db)).toEqual([
        { identity: archiveAlias, session: "fixture-second-session", archived: false, dirty: false, ledger_dirty: false },
        { identity: archiveAlias, session: proofSession, archived: false, dirty: false, ledger_dirty: false },
      ]);
    });
  });

  test("the account trim upgrade invalidates stale proof and fences an earlier refresh", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      // Simulate a withdrawal that the old trigger missed.
      const [old] = await db`UPDATE gateway_usage_archive_proof SET archived = true, dirty = false
        WHERE identity = ${archiveAlias} AND session = ${proofSession} RETURNING version::text`;
      const ledger = async () => [...await db`SELECT * FROM gateway_usage ORDER BY historical_key`];
      const before = await ledger();
      const publication = await published(db);
      const migration = await Bun.file(new URL("../../src/gateway/migrations/0085_archive_proof_identity.sql", import.meta.url)).text();
      await db.unsafe(migration).simple();
      expect(await db`UPDATE gateway_usage_archive_proof SET dirty = false WHERE version = ${old.version}::bigint RETURNING 1`).toHaveLength(0);
      expect(await proofRows(db)).toEqual([
        { identity: archiveAlias, session: proofSession, archived: true, dirty: true, ledger_dirty: false },
      ]);
      expect(await published(db)).toEqual(publication);
      expect(await ledger()).toEqual(before);
      await ingestHistoricalUsageBatch(db);
      expect(await proofRows(db)).toEqual([
        { identity: archiveAlias, session: proofSession, archived: false, dirty: false, ledger_dirty: false },
      ]);
      expect(await ledger()).toEqual(before);
    });
  });

  test("Bedrock proof follows trimmed Codex identities and whitespace-only path fallback", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      const settled = await published(db);
      const original = () => db`SELECT * FROM gateway_usage WHERE provider = 'codex' ORDER BY historical_key`;
      const before = [...await original()];
      await archiveFile(db, "codex", `\t${archiveAlias}\u00a0`, proofSession);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      await db`UPDATE ais_session_file SET identity = 'other-account' WHERE session_ref = ${proofSession}`;
      expect(await staleSources(db)).toBe(1);
      await ingestHistoryAndExpect(db, blankShare, settled);

      await db`UPDATE ais_session_file SET identity = ${"\t\ufeff"}, root = ${"fixture-root/" + archiveAlias}
               WHERE session_ref = ${proofSession}`;
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      await db`UPDATE ais_session_file SET root = 'fixture-root/other-account' WHERE session_ref = ${proofSession}`;
      await ingestHistoryAndExpect(db, blankShare, settled);
      expect([...await original()]).toEqual(before);
    });
  });

  test("an archive record derived from its path, and a transcript, prove the session and can be withdrawn", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([blankShare]);
      const settled = await published(db);

      // The column is empty in production: the account comes from the place of the file.
      await archiveFile(db, "codex", null, proofSession, `fixture-root/${archiveAlias}`);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      // Moving the file to another account's place withdraws the proof, with no change to the account column.
      await db`UPDATE ais_session_file SET root = 'fixture-root/other-account' WHERE session_ref = ${proofSession}`;
      expect(await staleSources(db)).toBe(1);
      await ingestHistoryAndExpect(db, blankShare, settled);

      await archiveTranscript(db, archiveAlias, proofSession);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      await db`DELETE FROM ais_transcript_file WHERE tool = 'codex' AND session_id = ${proofSession}`;
      expect(await staleSources(db)).toBe(1);
      await ingestHistoryAndExpect(db, blankShare, settled);
    });
  });
  const ingestHistoryAndExpect = async (db: SQL, share: typeof blankShare, digest: { names: string[]; digest: string } | undefined) => {
    await ingestHistoricalUsageBatch(db);
    expect(await bedrockRows(db)).toEqual([share]);
    expect(await published(db)).toEqual(digest);
    expect(await staleSources(db)).toBe(0);
  };

  test("the proof follows the aliases of the publication and ignores accounts that are not Bedrock names", async () => {
    await withIngestTables(async db => {
      await db`INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
        VALUES ('host-snapshot-daily', '2026-10-12', 'bedrock', ${historyIdentity}, ${bedrockDay}, 100, 5, 'UTC')`;
      await addPendingSession(db);
      await addPendingSession(db, "unrelated-account");
      const opts = { loadBedrockIdentities: () => readTestRegistries([registryFile("Bedrock", historyIdentity, [archiveAlias]), registryFile("Codex")]) };
      await ingestHistoricalUsageBatch(db, opts);
      // The alias is a Bedrock name of this publication. The other Codex account is not, and its pair is neither read nor published.
      expect(await published(db)).toMatchObject({ names: [archiveAlias, historyIdentity].sort() });
      expect(await proofRows(db)).toEqual([
        { identity: archiveAlias, session: proofSession, archived: false, dirty: false, ledger_dirty: false },
        { identity: "unrelated-account", session: proofSession, archived: null, dirty: true, ledger_dirty: false },
      ]);
      const settled = await published(db);

      await archiveTranscript(db, "unrelated-account", proofSession);
      const quiet: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, quiet), opts)).historyEventsInserted).toBe(0);
      expect(archiveReads(quiet)).toEqual([]);
      expect(await published(db)).toEqual(settled);

      // Proof for the alias changes the publication even though the diagnostics never read a registry.
      await archiveFile(db, "codex", archiveAlias, proofSession);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db, opts);
      expect(await staleSources(db)).toBe(0);
      expect((await ingestHistoricalUsageBatch(db, opts)).historyEventsInserted).toBe(0);
      expect((await published(db))?.digest).not.toEqual(settled?.digest);
    });
  });

  test("a ledger that has no stored rows yet reads its pending pairs once, then keeps them", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      // A ledger from before the migration has no rows and no seed.
      await db`DELETE FROM gateway_usage_archive_proof`;
      await db`DELETE FROM gateway_usage_archive_proof_seed`;
      const settled = await published(db);

      // Without rows the marker has nothing to mark. The unseeded account is read from the ledger, so the change is still found.
      await archiveFile(db, "codex", archiveAlias, proofSession);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: true, dirty: false, ledger_dirty: false }]);
      expect<unknown>(await db`SELECT identity FROM gateway_usage_archive_proof_seed`).toEqual([{ identity: archiveAlias }]);
      expect((await published(db))?.digest).not.toEqual(settled?.digest);
      const idle: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, idle))).historyEventsInserted).toBe(0);
      expect(archiveReads(idle)).toEqual([]);

      // A pair the rows lack is read from the ledger, published, and the account is seeded again.
      await db`DELETE FROM gateway_usage_archive_proof`;
      await archiveFile(db, "codex", archiveAlias, "second-fixture-session");
      await db.begin(async tx => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [{ ...codexAliasEvidence(), historicalKey: `tr:codex:${archiveAlias}:second-fixture-session:0`, sessionKey: null }]);
      });
      await db`DELETE FROM gateway_usage_archive_proof`;
      await db`UPDATE ais_session_file SET root = 'moved-root' WHERE session_ref = ${proofSession}`;
      await ingestHistoricalUsageBatch(db);
      expect(await staleSources(db)).toBe(0);
      expect<unknown>(await db`SELECT identity FROM gateway_usage_archive_proof_seed`).toEqual([{ identity: archiveAlias }]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect((await proofRows(db)).map(row => row.session)).toEqual(["fixture-session", "second-fixture-session"]);
      expect(await staleSources(db)).toBe(0);
    });
  });

  test("a session resolved during the initial ledger scan leaves no stale dependency", async () => {
    await withIngestTables(async (db, other) => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      // Simulate a pre-migration ledger with no dependency cache.
      await db`DELETE FROM gateway_usage_archive_proof`;
      await db`INSERT INTO gateway_usage_archive_proof_publication (id, names) VALUES (1, ARRAY[${archiveAlias}]::text[])`;
      const result = await refreshArchiveProof(recorded(db, [], {
        text: "SELECT DISTINCT identity, ",
        run: async () => {
          await other`UPDATE gateway_usage SET session_key = ${proofSession} WHERE historical_key LIKE 'tr:codex:%'`;
        },
      }));
      expect(result.seeded).toBe(1);
      expect(await proofRows(db)).toEqual([]);
      const idle: string[] = [];
      await refreshArchiveProof(recorded(db, idle));
      expect(ledgerScans(idle)).toEqual([]);
      expect(archiveReads(idle)).toEqual([]);
    });
  });

  test("a pair that is no longer pending leaves the proof once", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      const settled = await published(db);
      // Another process gives the row its own session reference.
      await db`UPDATE gateway_usage SET session_key = ${proofSession} WHERE historical_key LIKE 'tr:codex:%'`;
      expect((await proofRows(db))[0]).toMatchObject({ ledger_dirty: true });
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await proofRows(db)).toEqual([]);
      expect(await staleSources(db)).toBe(0);
      expect((await published(db))?.digest).not.toEqual(settled?.digest);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
    });
  });

  test("a change that arrives while a pair is read keeps the pair marked", async () => {
    await withIngestTables(async (db, other) => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      await archiveFile(db, "codex", archiveAlias, "unrelated-session");
      await db`UPDATE gateway_usage_archive_proof SET dirty = true`;
      // The proof arrives on another connection after the refresh read the archive and before it stored the result.
      const result = await refreshArchiveProof(recorded(db, [], {
        text: "FROM ais_session_file f WHERE f.kind", run: () => archiveFile(other, "codex", archiveAlias, proofSession),
      }));
      expect(result.rechecked).toBe(0);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: false, dirty: true, ledger_dirty: false }]);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: true, dirty: false, ledger_dirty: false }]);
    });
  });

  // A pair that is dropped and added again is a new pair. A refresh that read the old one must not store or drop anything for it.
  const replacePair = async (db: SQL, other: SQL, between?: () => Promise<unknown>) => {
    await other`UPDATE gateway_usage SET session_key = ${proofSession} WHERE historical_key LIKE 'tr:codex:%'`;
    expect(await refreshArchiveProof(other)).toMatchObject({ dropped: 1 });
    expect(await proofRows(db)).toEqual([]);
    await between?.();
    await other`UPDATE gateway_usage SET session_key = NULL WHERE historical_key LIKE 'tr:codex:%'`;
  };

  test("a delayed refresh does not overwrite the proof of a pair that was dropped and added again", async () => {
    await withIngestTables(async (db, other) => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      await db`UPDATE gateway_usage_archive_proof SET dirty = true`;
      // The refresh reads the pair, then the pair is dropped, the archive proves the session while it is absent, and the pair returns.
      const result = await refreshArchiveProof(recorded(db, [], {
        text: "FROM ais_session_file f WHERE f.kind",
        run: () => replacePair(db, other, () => archiveFile(other, "codex", archiveAlias, proofSession)),
      }));
      expect(result.rechecked).toBe(0);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: null, dirty: true, ledger_dirty: false }]);
      expect(await staleSources(db)).toBe(1);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: true, dirty: false, ledger_dirty: false }]);
    });
  });

  test("a delayed refresh does not drop a pair that was added again and marked", async () => {
    await withIngestTables(async (db, other) => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      // The ledger row leaves the pending state, and the refresh reads its pair as no longer pending.
      await db`UPDATE gateway_usage SET session_key = ${proofSession} WHERE historical_key LIKE 'tr:codex:%'`;
      const result = await refreshArchiveProof(recorded(db, [], {
        text: "SELECT DISTINCT identity, ",
        run: async () => {
          expect(await refreshArchiveProof(other)).toMatchObject({ dropped: 1 });
          await other`UPDATE gateway_usage SET session_key = NULL WHERE historical_key LIKE 'tr:codex:%'`;
          await archiveFile(other, "codex", archiveAlias, proofSession);
        },
      }));
      expect(result.dropped).toBe(0);
      expect(await proofRows(db)).toEqual([{ identity: archiveAlias, session: proofSession, archived: null, dirty: true, ledger_dirty: false }]);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([namedShare]);
    });
  });

  test("a paused publication changes no state and a blocked one keeps the last complete proof", async () => {
    await withIngestTables(async db => {
      await addBedrockHistory(db);
      await addPendingSession(db);
      await ingestHistoricalUsageBatch(db);
      const settled = await published(db);
      const state = await watermark(db);
      await db`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
      await archiveFile(db, "codex", archiveAlias, proofSession);
      const log: string[] = [];
      expect((await ingestHistoricalUsageBatch(recorded(db, log))).historyEventsInserted).toBe(0);
      // A paused publication neither refreshes the stored rows nor publishes.
      expect(log.filter(text => /gateway_usage_archive_proof/.test(text))).toEqual([]);
      expect(await watermark(db)).toEqual(state);
      expect(await published(db)).toEqual(settled);
      expect((await proofRows(db))[0]).toMatchObject({ dirty: true });
      expect(await readProjectsDiagnostics(db)).toMatchObject({ historyPublication: { paused: true, staleSources: 1 } });
      await db`UPDATE gateway_usage_history_repair_control SET paused = false WHERE id = 1`;

      // A hand edit of the published share blocks the account. The publication fails and the stored proof stays on its last digest.
      await db`UPDATE gateway_usage SET project = 'fixture-org/manual-host' WHERE provider = 'bedrock' AND historical_active`;
      await ingestHistoricalUsageBatch(db);
      expect((await db`SELECT blocked_accounts FROM gateway_usage_historical_history_state`)[0]?.blocked_accounts).toBeGreaterThan(0);
      expect(await published(db)).toEqual(settled);
      expect(await staleSources(db)).toBe(1);
      expect((await db`SELECT project FROM gateway_usage WHERE provider = 'bedrock' AND historical_active`)[0]?.project).toBe("fixture-org/manual-host");
    });
  });

  test("the SQL pending-session rule equals the TypeScript key proof", async () => {
    await withIngestTables(async db => {
      const cases: Array<[string, string, string | null, string | null, boolean]> = [
        ["codex:acct:session-000001:1", "acct", null, "fixture-org/repo", true],
        ["codex:acct:session-000001:1", "acct", "  ", "fixture-org/repo", true],
        ["codex:acct:session-000001:1", "acct", "session-000001", "fixture-org/repo", false],
        ["codex:acct:session-000001:1", "acct", null, "  ", false],
        ["codex:acct:session-000001:1", "acct", null, null, false],
        ["codex:acct:short:1", "acct", null, "fixture-org/repo", false],
        ["codex:acct:session-000001", "acct", null, "fixture-org/repo", false],
        ["codex:other:session-000001:1", "acct", null, "fixture-org/repo", false],
        ["codex:acct:-bad-session:1", "acct", null, "fixture-org/repo", false],
      ];
      for (const [key, identity, sessionKey, project, pending] of cases) {
        const expected = pending ? sessionFromHistoricalKey("codex", identity, `tr:${key}`) : null;
        const [row] = await db`SELECT gateway_usage_archive_proof_session(true, ${identity}, ${"tr:" + key}, ${sessionKey}, ${project}, 0) AS session`;
        expect(row?.session ?? null).toBe(expected);
        if (pending) expect(expected).not.toBeNull();
      }
      expect((await db`SELECT gateway_usage_archive_proof_session(false, 'acct', 'tr:codex:acct:session-000001:1', null, 'x/y', 0) AS session`)[0]?.session).toBeNull();
      expect((await db`SELECT gateway_usage_archive_proof_session(true, 'acct', 'tr:codex:acct:session-000001:1', null, 'x/y', 0.5) AS session`)[0]?.session).toBeNull();
      expect(await Bun.file(new URL("../../src/gateway/migrations/0083_historical_archive_proof.sql", import.meta.url)).text()).toContain(SAFE_SESSION_SQL);
    });
  });

  test("conflicting Codex keys retain their blank Bedrock share and leave the ledger intact", async () => {
    await withIngestTables(async (db) => {
      await db`INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
        VALUES ('host-snapshot-daily', '2026-10-12', 'bedrock', ${archiveAlias}, ${bedrockDay}, 100, 5, 'UTC')`;
      const other = "fixture-org/other-repo";
      await db.begin(async tx => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [
          codexAliasEvidence(60),
          { ...codexAliasEvidence(10, other, 1), historicalKey: "tr:codex:foreign-account:fixture-session:1" },
          { ...codexAliasEvidence(10, other, 2), historicalKey: `tr:claude:${archiveAlias}:fixture-session:2` },
          { ...codexAliasEvidence(10, other, 3), sessionKey: "other-session" },
          codexAliasEvidence(10, null, 4),
        ]);
      });
      const evidence = () => db`SELECT * FROM gateway_usage WHERE provider = 'codex' ORDER BY historical_key`;
      const before = await evidence();
      expect(before).toHaveLength(5);
      const shares = await loadUnpricedProjectDays(db, "UTC", [archiveAlias]);
      expect(shares.sort((a, b) => a.project.localeCompare(b.project))).toEqual([
        { identity: archiveAlias, day: bedrockDay, project: "", tokens: 40 },
        { identity: archiveAlias, day: bedrockDay, project: archiveProject, tokens: 60 },
      ]);
      await ingestHistoricalUsageBatch(db);
      expect(await bedrockRows(db)).toEqual([
        { historical_key: `hh:daily:bedrock:${archiveAlias}:${bedrockDay}:`, project: null, input_tokens: "40", est_cost_usd: 2 },
        { historical_key: `hh:daily:bedrock:${archiveAlias}:${bedrockDay}::p:${archiveProject}`, project: archiveProject, input_tokens: "60", est_cost_usd: 3 },
      ]);
      expect(await evidence()).toEqual(before);
    });
  });

  test("reconcile retires wrongly attributed Bedrock slices and preserves active totals", async () => {
    await withIngestTables(async (db) => {
      const ts = "2026-10-09T12:00:00.000Z";
      const generation = "2026-10-12T00:00:00.000Z";
      const source = "host-snapshot-daily";
      const project = "acme-org/acme-app";
      const identities = ["first-bedrock", "second-bedrock"];
      for (const identity of identities) {
        await db`
          INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
          VALUES (${source}, ${generation}, 'bedrock', ${identity}, '2026-10-09', 100, 5, 'UTC')`;
      }
      await db.begin(async (tx) => {
        await authoriseHistoricalWriter(tx);
        return insertEventsInTx(tx, [
          ...identities.map((identity) => ({
            ...event(ts, `hh:bedrock:${identity}:2026-10-09:p:${project}`, project),
            provider: "bedrock" as const, identity, inputTokens: 100, outputTokens: 0, estCostUsd: 5, sessionKey: null,
          })),
          {
            ...event(ts, `tr:codex:${identities[0]}:sess-synthetic-repair:0`, project),
            provider: "codex", identity: identities[0]!, inputTokens: 100, outputTokens: 0, estCostUsd: 0,
          },
          { ...event(ts, "tr:unrelated", null), identity: "unrelated-fixture" },
        ]);
      });
      await db`UPDATE gateway_usage SET app = 'fixture-live', historical_key = NULL WHERE historical_key = 'tr:unrelated'`;
      await db`
        INSERT INTO gateway_usage_historical_history_state (source, generation, reconcile_version)
        VALUES (${source}, ${generation}, 10)`;
      await db`
        INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete)
        VALUES ('UTC', '2026-10-20', true)`;

      const totals = () => db`
        SELECT provider, identity, sum(input_tokens) AS tokens, sum(est_cost_usd) AS cost
        FROM gateway_usage WHERE historical_active GROUP BY provider, identity ORDER BY provider, identity`;
      const before = await totals();
      const unrelated = await db`SELECT * FROM gateway_usage WHERE provider <> 'bedrock' ORDER BY historical_key`;
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(2);
      expect(await totals()).toEqual(before);
      await db.unsafe(PROJECTS_ROLLUP_INSERT_SQL, ["UTC", "2026-10-09", "2026-10-10", "[]", "[]"]);
      expect<unknown>(await db`SELECT sum(input_tokens)::int AS tokens, sum(est_cost_usd) AS cost
        FROM gateway_usage_projects_daily WHERE provider = 'bedrock'`).toEqual([{ tokens: 200, cost: 10 }]);
      expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage WHERE provider = 'bedrock' AND NOT historical_active`).toEqual([{ n: 2 }]);
      const assigned = await db`SELECT identity, project FROM gateway_usage WHERE provider = 'bedrock' AND historical_active ORDER BY identity`;
      expect(assigned).toEqual([
        { identity: identities[0], project }, { identity: identities[1], project: null },
      ]);
      expect<unknown>(await db`SELECT * FROM gateway_usage WHERE provider <> 'bedrock' ORDER BY historical_key`).toEqual(unrelated);
      expect((await db`SELECT reconcile_version FROM gateway_usage_historical_history_state`) as unknown).toEqual([
        { reconcile_version: HISTORICAL_HISTORY_RECONCILE_VERSION },
      ]);
      expect((await db`SELECT rolled_through::text, complete FROM gateway_usage_projects_state`) as unknown).toEqual([
        { rolled_through: "2026-10-09", complete: false },
      ]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      const originals = await db`SELECT historical_key FROM gateway_usage WHERE provider = 'bedrock' AND NOT historical_active ORDER BY historical_key`;
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "1" });
      expect<unknown>(await db`SELECT historical_key FROM gateway_usage WHERE provider = 'bedrock' AND historical_active ORDER BY historical_key`).toEqual(originals);
      expect(await totals()).toEqual(before);
    });
  });

  const snapshot = (overrides: Partial<UsageHistoryRow> = {}): UsageHistoryRow => ({
    source: "host-snapshot-daily", generation: "2026-10-12T00:00:00.000Z", provider: "aws-bedrock",
    identity: "synthetic-ledger", day: "2026-10-09", model: null, inputTokens: 120, outputTokens: 31,
    cacheReadTokens: 24, cacheWriteTokens: 17, messages: 4, estCostUsd: 1.125, firstDay: "2026-10-09",
    lastDay: "2026-10-10", zone: "UTC", ...overrides,
  });

  test("repairs missing cost reversibly and journals exact prior ledger and snapshot values on Postgres", async () => {
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot();
      const key = "hh:daily:bedrock:synthetic-ledger:2026-10-09:";
      await db`SET ais.history_writer = '14'`;
      await db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, reasoning_tokens, est_cost_usd, status, http_status, latency_ms, streamed,
          client, route_kind, requested_model)
        VALUES ('2026-10-09T12:00:00Z', 'historical-ingest', 'bedrock', 'synthetic-ledger', ${key},
          100, 20, 20, 10, 9007199254740993, NULL, 'ok', 200, 0, false, 'host-history', 'model', 'synthetic-model')`;
      await db`RESET ais.history_writer`;
      const initial = (await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g`)[0]!.row;
      await store.upsertUsageHistory([raw]);
      const rawInitial = (await db`SELECT to_jsonb(h)::text AS row FROM gateway_usage_history h`)[0]!.row;
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
      expect<unknown>(await db`SELECT input_tokens::int, output_tokens::int, cache_read_tokens::int, cache_write_tokens::int,
        reasoning_tokens::text, est_cost_usd, requested_model FROM gateway_usage WHERE historical_active`).toEqual([{
        input_tokens: 120, output_tokens: 31, cache_read_tokens: 24, cache_write_tokens: 17,
        reasoning_tokens: "9007199254740993", est_cost_usd: 1.125, requested_model: "synthetic-model",
      }]);
      expect<unknown>(await db`SELECT old_row::text AS row FROM gateway_usage_historical_audit WHERE repair_id IS NOT NULL`)
        .toEqual([{ row: initial }]);

      await store.upsertUsageHistory([raw]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage_history_repairs`).toEqual([{ n: 1 }]);
      const corrected = { ...raw, estCostUsd: 2.75, messages: 6, inputTokens: 121 };
      await store.upsertUsageHistory([corrected]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
      expect<unknown>(await db`SELECT old_row::text AS row FROM gateway_usage_historical_audit WHERE table_name = 'gateway_usage_history'`)
        .toEqual([{ row: rawInitial }]);
      expect(await store.usageHistory({ generation: raw.generation })).toMatchObject([corrected]);

      await db`UPDATE gateway_usage_historical_history_state SET bedrock_registry_fingerprint = 'fixture-registry'`;
      const state = () => db`SELECT bedrock_registry_fingerprint, input_watermark FROM gateway_usage_historical_history_state`;
      const publishedState = await state();
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "2" });
      expect(await state()).toEqual(publishedState);
      expect<unknown>(await db`SELECT paused FROM gateway_usage_history_repair_control`).toEqual([{ paused: true }]);
      expect((await readProjectsDiagnostics(db)).historyPublication).toMatchObject({
        paused: true, staleSources: 1, coverage: { activeRows: 1, uncoveredRows: 0, uncoveredAccounts: 0, snapshotZones: 1 },
      });
      expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_active`).toEqual([{ est_cost_usd: 1.125 }]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "1" });
      expect<unknown>(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g`).toEqual([{ row: initial }]);
      expect(await store.usageHistory({ generation: raw.generation })).toMatchObject([corrected]);
    });
  });

  test("completed version 14 inputs recheck once after unpause, pause keeps rows, version 15 never replays", async () => {
    expect(HISTORICAL_HISTORY_RECONCILE_VERSION).toBe(15);
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      await store.upsertUsageHistory([snapshot()]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
      const ledger = () => db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY ts, historical_key`;
      const history = () => db`SELECT to_jsonb(h)::text AS row FROM gateway_usage_history h ORDER BY day`;
      const version = () => db`SELECT reconcile_version::int AS v FROM gateway_usage_historical_history_state`;
      const stamp = async () => (await db`SELECT updated_at::text AS t FROM gateway_usage_historical_history_state`)[0]!.t as string;
      const ledgerBefore = await ledger();
      const historyBefore = await history();
      expect(await version()).toEqual([{ v: HISTORICAL_HISTORY_RECONCILE_VERSION }]);

      // A completed version 14 input is current for its watermark but predates the span allocation change.
      await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 14, updated_at = '2026-10-01T00:00:00Z'`;
      await db`UPDATE gateway_usage_history_repair_control SET paused = true`;
      await ingestHistoricalUsageBatch(db);
      expect(await version()).toEqual([{ v: 14 }]);
      expect(await ledger()).toEqual(ledgerBefore);
      expect(await history()).toEqual(historyBefore);

      await db`UPDATE gateway_usage_history_repair_control SET paused = false`;
      await ingestHistoricalUsageBatch(db);
      expect(await version()).toEqual([{ v: 15 }]);
      expect(await ledger()).toEqual(ledgerBefore);
      expect(await history()).toEqual(historyBefore);

      const settled = await stamp();
      await ingestHistoricalUsageBatch(db);
      expect(await version()).toEqual([{ v: 15 }]);
      expect(await stamp()).toBe(settled);
    });
  });

  test("empty, partial and failed repairs preserve earlier projections and operator edits", async () => {
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot();
      const otherDay = { ...raw, day: "2026-10-10" };
      const latest = { ...raw, generation: "2026-10-13T00:00:00.000Z", estCostUsd: 7 };
      const readActive = () => db`SELECT historical_key, project, est_cost_usd FROM gateway_usage WHERE historical_active ORDER BY ts`;

      await db`SET ais.history_writer = '14'`;
      await db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, client, route_kind)
        VALUES ('2026-10-10T12:00:00Z', 'historical-ingest', 'bedrock', 'synthetic-ledger', 'hh:daily:bedrock:synthetic-ledger:2026-10-10:',
          120, 31, 24, 17, 1.125, 'ok', 200, 0, false, 'host-history', 'model')`;
      await db`RESET ais.history_writer`;
      const before = await readActive();
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await readActive()).toEqual(before);

      await store.upsertUsageHistory([raw, otherDay]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
      const complete = await readActive();
      await store.upsertUsageHistory([latest]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await readActive()).toEqual(complete);
      expect<unknown>(await db`SELECT blocked_accounts FROM gateway_usage_historical_history_state`).toEqual([{ blocked_accounts: 1 }]);
      expect(await store.usageHistory({ generation: raw.generation })).toHaveLength(2);

      await store.upsertUsageHistory([{ ...otherDay, generation: latest.generation, estCostUsd: 8 }]);
      await db`ALTER TABLE gateway_usage ADD CHECK (est_cost_usd IS NULL OR est_cost_usd < 8)`;
      await expect(ingestHistoricalUsageBatch(db)).rejects.toThrow();
      expect(await readActive()).toEqual(complete);
      expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage_history_repairs`).toEqual([{ n: 1 }]);
      await db`ALTER TABLE gateway_usage DROP CONSTRAINT gateway_usage_est_cost_usd_check`;
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(2);

      await db`UPDATE gateway_usage SET project = 'acme-org/manual-project'
        WHERE historical_key = 'hh:daily:bedrock:synthetic-ledger:2026-10-10:'`;
      const edited = await readActive();
      await expect(rollbackHistoricalRepair(db)).rejects.toThrow("conflicts with a later ledger edit");
      expect(await readActive()).toEqual(edited);
      await store.upsertUsageHistory([{ ...latest, estCostUsd: 6 }]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await readActive()).toEqual(edited);
      expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage_history_repairs`).toEqual([{ n: 2 }]);
      await expect(db`DELETE FROM gateway_usage WHERE historical_key LIKE 'hh:%'`).rejects.toThrow("must be retained");
      expect(await readActive()).toEqual(edited);
    });
  });

  test("a custom Claude config directory and transcript archive count the same event once", async () => {
    await withIngestTables(async (db) => {
      const { identity: ageIdentity, recipient } = await makeKeys();
      const objects = new FakeObjects();
      const dir = "/srv/fixture/.claude/identities/custom-dir";
      const identity = "fixture-account";
      const session = "fixture-session";
      const relative = `projects/-srv-repositories-acme-widget/${session}.jsonl`;
      const path = `claude/${identity}/${relative}`;
      const plain = Buffer.from(JSON.stringify({
        type: "assistant", timestamp: "2026-09-09T09:00:00Z", cwd: "/srv/repositories/acme/widget",
        requestId: "fixture-request", message: { id: "fixture-message", model: "claude-sonnet-4-5-20250929",
          usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } },
      }) + "\n");
      const { stored, storedSha256 } = await sealPart(plain, recipient);
      const checksum = sha(plain);
      const key = "fixture-claude-part";
      objects.objects.set(key, stored);
      const index = new PgTranscriptIndex(db);
      const transcript = await index.openFile("fixture-node", classifyTranscript(path)!, 0, path);
      expect(await index.commitPart(transcript.id, {
        startOffset: 0, endOffset: plain.length, plainBytes: plain.length, objectBytes: stored.length, lines: 1,
        sha256: checksum, tailSha256: checksum, tailLen: plain.length, objectKey: key, encrypted: true, storedSha256,
        firstEventAtMs: null, lastEventAtMs: null, metadataVersion: TRANSCRIPT_METADATA_VERSION,
      }, { sha256: checksum, len: plain.length })).toBe(true);
      const [file] = await db`INSERT INTO ais_session_file
        (node, root, rel_path, kind, origin, session_ref, committed_bytes, head_sha256)
        VALUES ('fixture-node', ${dir}, ${relative}, 'claude', 'fixture', ${session}, ${plain.length}, ${checksum}) RETURNING id`;
      await db`INSERT INTO ais_session_part
        (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, plain_sha256, object_key)
        VALUES (${file!.id}, 0, ${plain.length}, ${plain.length}, ${stored.length}, 1, ${checksum}, ${key})`;
      const source = () => db`SELECT s.root, s.rel_path, s.session_ref, p.plain_sha256, t.rel_path AS transcript_path, q.sha256
        FROM ais_session_file s JOIN ais_session_part p ON p.file_id = s.id
        CROSS JOIN ais_transcript_file t JOIN ais_transcript_part q ON q.file_id = t.id`;
      const before = await source();
      expect(before).toHaveLength(1);
      const loadClaudeRegistry = async () => ({ registry: new Map([[dir, identity]]), fingerprint: "fixture", excluded: 0 });
      const sessionsArchive = { ageIdentity, parts: objects };
      const archive = { ageIdentity, objects: { get: (k: string) => objects.read(k) } };
      expect((await ingestHistoricalUsageBatch(db, { sessionsArchive, loadClaudeRegistry })).eventsInserted).toBe(1);
      const ledger = () => db`SELECT historical_key, identity, project, input_tokens::int, output_tokens::int,
        cache_read_tokens::int, cache_write_tokens::int, est_cost_usd FROM gateway_usage`;
      const first = await ledger();
      expect(first).toEqual([{
        historical_key: `tr:claude:${identity}:${session}:fixture-message:fixture-request`, identity, project: "acme/widget",
        input_tokens: 100, output_tokens: 20, cache_read_tokens: 30, cache_write_tokens: 40, est_cost_usd: expect.any(Number),
      }]);
      expect(first[0]!.est_cost_usd).toBeGreaterThan(0);
      expect((await ingestHistoricalUsageBatch(db, { archive, loadClaudeRegistry })).eventsInserted).toBe(0);
      expect(await ledger()).toEqual(first);
      expect(await source()).toEqual(before);
      expect(objects.objects.get(key)).toEqual(stored);
    });
  });

  const codexId = "synthetic-meta-id";

  async function setupCodexArchives(db: SQL, tokens: number, opts: {
    identity?: string;
    nativeRef?: string;
    splitSession?: boolean;
    projectMeta?: Record<string, unknown>;
  } = {}) {
    const { identity: ageIdentity, recipient } = await makeKeys();
    const objects = new FakeObjects();
    const identity = opts.identity ?? "synthetic-codex";
    const relative = `codex/${identity}/archived_sessions/rollout-renamed.jsonl`;
    const ref = classifyTranscript(relative)!;
    const plain = Buffer.from([
      { type: "session_meta", payload: {
        id: codexId, ...(opts.projectMeta ?? { cwd: "/srv/repositories/.worktrees/Acme-Org/task/Acme-App/src" }),
      } },
      { type: "turn_context", payload: { model: "gpt-5.2-codex" } },
      { timestamp: "2026-10-09T23:00:00+07:00", type: "event_msg", payload: { type: "token_count",
        info: { last_token_usage: { input_tokens: tokens } } } },
    ].map((line) => JSON.stringify(line) + "\n").join(""));
    const { stored, storedSha256 } = await sealPart(plain, recipient);
    const checksum = sha(plain);
    const key = "synthetic-shared-part";
    objects.objects.set(key, stored);
    const index = new PgTranscriptIndex(db);
    const transcript = await index.openFile("fixture-node", ref, 0, relative);
    expect(transcript.sessionId).toBe("rollout-renamed");
    expect(await index.commitPart(transcript.id, {
      startOffset: 0, endOffset: plain.length, plainBytes: plain.length, objectBytes: stored.length, lines: 3,
      sha256: checksum, tailSha256: checksum, tailLen: plain.length, objectKey: key, encrypted: true, storedSha256,
      firstEventAtMs: null, lastEventAtMs: null, metadataVersion: TRANSCRIPT_METADATA_VERSION,
    }, { sha256: checksum, len: plain.length })).toBe(true);
    const indexed = advanceSessionIndex("codex", null, {
      startOffset: 0, endOffset: plain.length, lines: plain.toString().trimEnd().split("\n"),
    }, relative);
    const [session] = await db`INSERT INTO ais_session_file
      (node, root, rel_path, kind, origin, session_ref, committed_bytes, head_sha256)
      VALUES ('fixture-node', 'fixture-root', ${relative}, 'codex', 'fixture', ${opts.nativeRef ?? indexed.fields.sessionRef}, ${plain.length}, ${checksum})
      RETURNING id`;
    const split = plain.indexOf(10) + 1;
    const ranges = opts.splitSession ? [[0, split], [split, plain.length]] as const : [[0, plain.length]] as const;
    for (const [start, end] of ranges) {
      const bytes = plain.subarray(start, end);
      const part = opts.splitSession ? (await sealPart(bytes, recipient)).stored : stored;
      const partKey = opts.splitSession ? `synthetic-session-part-${start}` : key;
      objects.objects.set(partKey, part);
      await db`INSERT INTO ais_session_part
        (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, plain_sha256, object_key)
        VALUES (${session!.id}, ${start}, ${end}, ${bytes.length}, ${part.length}, ${bytes.toString().split("\n").length - 1}, ${sha(bytes)}, ${partKey})`;
    }
    expect<unknown>(await db`SELECT session_ref FROM ais_session_file`).toEqual([{ session_ref: opts.nativeRef ?? codexId }]);
    const originals = () => db`
      SELECT t.session_id, t.rel_path, p.sha256, p.object_key, s.session_ref, q.plain_sha256
      FROM ais_transcript_file t JOIN ais_transcript_part p ON p.file_id = t.id
      JOIN ais_session_file s ON s.rel_path = t.rel_path JOIN ais_session_part q ON q.file_id = s.id ORDER BY p.start_offset, q.start_offset`;
    return {
      identity, originals, objects, stored, key, plain, recipient,
      transcript: { archive: { ageIdentity, objects: { get: (k: string) => objects.read(k) } } },
      session: { sessionsArchive: { ageIdentity, parts: objects } },
    };
  }

  for (const first of ["session", "transcript", "legacy"] as const) {
    test(`renamed Codex rollout keeps one event and both source archives (${first} first)`, async () => {
      await withIngestTables(async (db) => {
        const files = await setupCodexArchives(db, 30);
        const originals = await files.originals();
        const canonical = `tr:codex:${files.identity}:${codexId}:0`;
        const legacy = `tr:codex:${files.identity}:rollout-renamed:0`;
        if (first === "legacy") {
          await db.begin(async (tx) => {
            await authoriseHistoricalWriter(tx);
            return insertEventsInTx(tx, [{
              ...event("2026-10-09T16:00:00.000Z", legacy, null, 30, 0.0000525), outputTokens: 0,
              provider: "codex", identity: files.identity, sessionKey: "rollout-renamed", model: "gpt-5.2-codex", client: "codex",
            }]);
          });
          expect((await ingestHistoricalUsageBatch(db, files.session)).eventsInserted).toBe(0);
          expect((await ingestHistoricalUsageBatch(db, files.transcript)).eventsInserted).toBe(0);
        } else {
          const second = first === "session" ? "transcript" : "session";
          expect((await ingestHistoricalUsageBatch(db, files[first])).eventsInserted).toBe(1);
          expect((await ingestHistoricalUsageBatch(db, files[second])).eventsInserted).toBe(0);
        }
        expect((await ingestHistoricalUsageBatch(db, { ...files.transcript, ...files.session })).eventsInserted).toBe(0);
        expect<unknown>(await db`SELECT historical_key, session_key, input_tokens::int FROM gateway_usage`).toEqual([{
          historical_key: first === "legacy" ? legacy : canonical,
          session_key: first === "legacy" ? "rollout-renamed" : codexId, input_tokens: 30,
        }]);
        expect(await files.originals()).toEqual(originals);
        expect(files.objects.objects.get(files.key)).toEqual(files.stored);
      });
    });
  }

  test("a native Codex session ignores a mismatched metadata reference and remote", async () => {
    await withIngestTables(async (db) => {
      const nativeRef = "synthetic-native-id";
      const files = await setupCodexArchives(db, 30, {
        nativeRef,
        projectMeta: { git: { repository_url: "https://example.com/fixture-org/foreign-repo.git" } },
      });
      const originals = await files.originals();
      expect((await ingestHistoricalUsageBatch(db, files.session)).eventsInserted).toBe(1);
      expect<unknown>(await db`SELECT historical_key, session_key, project, input_tokens::int FROM gateway_usage`).toEqual([{
        historical_key: `tr:codex:${files.identity}:${nativeRef}:0`, session_key: nativeRef, project: null, input_tokens: 30,
      }]);
      expect(await files.originals()).toEqual(originals);
      expect(files.objects.objects.get(files.key)).toEqual(files.stored);
    });
  });

  for (const splitSession of [false, true]) for (const first of ["session", "transcript"] as const) {
    test(`identical Codex archive bytes count once despite a mismatched header (${first} first, split=${splitSession})`, async () => {
      await withIngestTables(async (db) => {
        const nativeRef = "synthetic-native-id";
        const files = await setupCodexArchives(db, 30, { nativeRef, splitSession });
        const originals = await files.originals();
        const second = first === "session" ? "transcript" : "session";
        expect((await ingestHistoricalUsageBatch(db, files[first])).eventsInserted).toBe(1);
        await db`UPDATE gateway_usage SET project = 'fixture-org/kept'`;
        const prior = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g`;
        expect((await ingestHistoricalUsageBatch(db, files[second])).eventsInserted).toBe(0);
        await db`UPDATE gateway_usage_historical_file_state SET shipped_bytes = 0`;
        await db`UPDATE gateway_usage_historical_session_state SET committed_bytes = 0`;
        expect(await ingestHistoricalUsageBatch(db, { ...files.transcript, ...files.session })).toMatchObject({
          filesProcessed: 2, eventsInserted: 0, skipped: false,
        });
        expect(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g`).toEqual(prior);
        expect<unknown>(await db`SELECT sum(input_tokens)::int AS tokens FROM gateway_usage WHERE historical_active`).toEqual([{ tokens: 30 }]);
        expect(await files.originals()).toEqual(originals);
        expect(files.objects.objects.get(files.key)).toEqual(files.stored);
      }, true);
    }, 30_000);
  }

  test("separate Codex sessions with equal usage and a mismatched header retain both events", async () => {
    await withIngestTables(async (db) => {
      const files = await setupCodexArchives(db, 30, { nativeRef: "synthetic-native-id" });
      const separate = Buffer.from(files.plain.toString().replace("23:00:00+07:00", "16:00:00+00:00"));
      expect(separate.length).toBe(files.plain.length);
      expect(sha(separate)).not.toBe(sha(files.plain));
      const { stored } = await sealPart(separate, files.recipient);
      const key = "synthetic-separate-part";
      files.objects.objects.set(key, stored);
      await db`UPDATE ais_session_file SET committed_bytes = ${separate.length}, head_sha256 = ${sha(separate)}`;
      await db`UPDATE ais_session_part SET end_offset = ${separate.length}, plain_bytes = ${separate.length},
        plain_sha256 = ${sha(separate)}, object_bytes = ${stored.length}, object_key = ${key}`;
      expect((await ingestHistoricalUsageBatch(db, files.session)).eventsInserted).toBe(1);
      expect((await ingestHistoricalUsageBatch(db, files.transcript)).eventsInserted).toBe(1);
      expect<unknown>(await db`SELECT session_key, input_tokens::int FROM gateway_usage WHERE historical_active ORDER BY session_key`).toEqual([
        { session_key: codexId, input_tokens: 30 }, { session_key: "synthetic-native-id", input_tokens: 30 },
      ]);
    }, true);
  }, 30_000);

  test("identical Codex bytes in different accounts retain both events", async () => {
    await withIngestTables(async (db) => {
      const files = await setupCodexArchives(db, 30, { nativeRef: "synthetic-native-id" });
      await db`UPDATE ais_session_file SET identity = 'other-fixture'`;
      expect((await ingestHistoricalUsageBatch(db, files.session)).eventsInserted).toBe(1);
      expect((await ingestHistoricalUsageBatch(db, files.transcript)).eventsInserted).toBe(1);
      expect<unknown>(await db`SELECT identity, input_tokens::int FROM gateway_usage WHERE historical_active ORDER BY identity`).toEqual([
        { identity: "other-fixture", input_tokens: 30 }, { identity: files.identity, input_tokens: 30 },
      ]);
    }, true);
  }, 30_000);

  for (const kind of ["transcript", "session"] as const) {
    test(`a stale ${kind} generation cannot publish after a newer worker commits`, async () => {
      await withIngestTables(async (db, other) => {
        const files = await setupCodexArchives(db, 30);
        const store = new PgGatewayStore(url!, { sql: db });
        await store.upsertUsageHistory([snapshot({
          provider: "codex", identity: files.identity, inputTokens: 100, outputTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.000175,
        })]);
        expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
        const newer = Buffer.from(files.plain.toString().replace("23:00:00", "23:01:00"));
        const { stored, storedSha256 } = await sealPart(newer, files.recipient);
        const digest = sha(newer);
        const key = "synthetic-newer-part";
        files.objects.objects.set(key, stored);

        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const originalRead = files.objects.read.bind(files.objects);
        files.objects.read = async (partKey) => {
          if (partKey === files.key) {
            entered.resolve();
            await resume.promise;
          }
          return originalRead(partKey);
        };
        const old = ingestHistoricalUsageBatch(db, files[kind]);
        try {
          await Promise.race([entered.promise, old.then(() => { throw new Error("the old worker did not read its archive"); })]);
          if (kind === "transcript") {
            await other.begin(async (tx) => {
              await tx`UPDATE ais_transcript_file SET diverged_at = now() WHERE generation = 0`;
              const [file] = await tx`INSERT INTO ais_transcript_file
                (node, tool, identity, project_key, session_id, generation, rel_path, shipped_bytes)
                SELECT node, tool, identity, project_key, session_id, 1, rel_path, ${newer.length}
                FROM ais_transcript_file WHERE generation = 0 RETURNING id`;
              await tx`INSERT INTO ais_transcript_part
                (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len,
                 object_key, encrypted, stored_sha256)
                VALUES (${file!.id}, 0, ${newer.length}, ${newer.length}, ${stored.length}, 3, ${digest}, ${digest}, ${newer.length},
                 ${key}, true, ${storedSha256})`;
            });
          } else {
            await other.begin(async (tx) => {
              const [file] = await tx`INSERT INTO ais_session_file
                (node, root, rel_path, kind, origin, session_ref, generation, committed_bytes, head_sha256)
                SELECT node, root, rel_path, kind, origin, session_ref, 1, ${newer.length}, ${digest}
                FROM ais_session_file WHERE generation = 0 RETURNING id`;
              await tx`INSERT INTO ais_session_part
                (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, plain_sha256, object_key)
                VALUES (${file!.id}, 0, ${newer.length}, ${newer.length}, ${stored.length}, 3, ${digest}, ${key})`;
            });
          }
          expect(await ingestHistoricalUsageBatch(other, files[kind])).toMatchObject({ eventsInserted: 1, skipped: false });
          const checkpoint = kind === "session" ? "gateway_usage_historical_session_state" : "gateway_usage_historical_file_state";
          const readCheckpoint = () => other`SELECT to_jsonb(s)::text AS row FROM ${other(checkpoint)} s`;
          const current = await readCheckpoint();
          const readLedger = () => other`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY historical_key, ts`;
          const readRepairs = () => other`SELECT to_jsonb(r)::text AS row FROM gateway_usage_history_repairs r ORDER BY id`;
          const readAudit = () => other`SELECT to_jsonb(a)::text AS row FROM gateway_usage_historical_audit a ORDER BY id`;
          const ledger = await readLedger();
          const repairs = await readRepairs();
          const audit = await readAudit();
          expect(current).toHaveLength(1);
          expect<unknown>(await other`SELECT ts, input_tokens::int FROM gateway_usage WHERE historical_key LIKE 'tr:%'`).toEqual([
            { ts: new Date("2026-10-09T16:01:00Z"), input_tokens: 30 },
          ]);
          expect<unknown>(await other`SELECT sum(input_tokens)::int AS tokens FROM gateway_usage WHERE historical_active`).toEqual([{ tokens: 100 }]);
          resume.resolve();
          expect(await old).toMatchObject({ eventsInserted: 0, historyEventsInserted: 0, skipped: true });
          expect(await readCheckpoint()).toEqual(current);
          expect(await readLedger()).toEqual(ledger);
          expect(await readRepairs()).toEqual(repairs);
          expect(await readAudit()).toEqual(audit);
          await other`UPDATE ${other(checkpoint)} SET generation = -1`;
          expect(await ingestHistoricalUsageBatch(db, files[kind])).toMatchObject({ filesProcessed: 1, eventsInserted: 0, skipped: false });
          expect<unknown>(await other`SELECT generation FROM ${other(checkpoint)}`).toEqual([{ generation: 1 }]);
          expect(await readLedger()).toEqual(ledger);
        } finally {
          resume.resolve();
          await old;
        }
      }, true);
    }, 30_000);
  }

  for (const kind of ["transcript", "session"] as const) {
    test(`Codex ${kind} archive ignores live cutoffs from other accounts and providers`, async () => {
      await withIngestTables(async (db) => {
        const files = await setupCodexArchives(db, 30);
        await db`
          INSERT INTO gateway_usage (ts, app, provider, identity, session_key, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, status, http_status, latency_ms, streamed)
          SELECT '2026-10-09T15:00:00Z', 'fixture-live', account.provider, account.identity, sid, 1, 0, 0, 0, 'ok', 200, 0, false
          FROM (VALUES ('codex', 'other-fixture'), ('claude', ${files.identity}::text)) AS account(provider, identity)
          CROSS JOIN unnest(ARRAY[${codexId}::text, 'rollout-renamed']) AS sid`;
        expect((await ingestHistoricalUsageBatch(db, files[kind])).eventsInserted).toBe(1);
        expect<unknown>(await db`SELECT historical_key, input_tokens::int FROM gateway_usage WHERE app = 'historical-ingest'`).toEqual([{
          historical_key: `tr:codex:${files.identity}:${codexId}:0`, input_tokens: 30,
        }]);
      });
    });
  }

  test("a partial import retains every field under the same snapshot key and journals the candidate", async () => {
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot({ inputTokens: 100, messages: 10 });
      await store.upsertUsageHistory([raw]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(1);
      const partials: Array<Partial<UsageHistoryRow>> = [
        { inputTokens: 10 }, { outputTokens: 0 }, { cacheReadTokens: 0 }, { cacheWriteTokens: 0 }, { messages: 1 },
        { estCostUsd: 0 }, { firstDay: null }, { firstDay: "2026-10-10" }, { lastDay: "2026-10-09" },
        { lastDay: null }, { zone: "Asia/Bangkok" },
      ];
      const old = await db`SELECT to_jsonb(h)::text AS row FROM gateway_usage_history h`;
      const visible = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE historical_active`;
      const watermark = await db`SELECT input_watermark FROM gateway_usage_historical_history_state`;
      for (const partial of partials) await store.upsertUsageHistory([{ ...raw, ...partial }]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect<unknown>(await db`SELECT to_jsonb(h)::text AS row FROM gateway_usage_history h`).toEqual(old);
      expect<unknown>(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE historical_active`).toEqual(visible);
      expect<unknown>(await db`SELECT input_watermark FROM gateway_usage_historical_history_state`).toEqual(watermark);
      const rejected = await db`SELECT old_row, new_row FROM gateway_usage_historical_audit WHERE operation = 'REJECTED_UPDATE' ORDER BY id`;
      expect(rejected).toHaveLength(partials.length);
      expect(rejected[0]).toMatchObject({ old_row: { input_tokens: 100 }, new_row: { input_tokens: 10 } });
      const fields = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "messages",
        "est_cost_usd", "first_day", "first_day", "last_day", "last_day", "zone"];
      for (const [i, field] of fields.entries()) {
        expect(rejected[i]!.new_row[field]).not.toEqual(rejected[i]!.old_row[field]);
      }
    });
  });

  test("a shared transcript cannot transfer a partial host snapshot between accounts", async () => {
    await withIngestTables(async (db) => {
      const files = await setupCodexArchives(db, 20, { identity: "shared" });
      const store = new PgGatewayStore(url!, { sql: db });
      const host = snapshot({ provider: "codex", inputTokens: 100, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.000175 });
      const a = { ...host, identity: "fixture-a" };
      const b = { ...host, identity: "fixture-b" };
      await store.upsertUsageHistory([a, b]);
      expect(await ingestHistoricalUsageBatch(db)).toMatchObject({ historyEventsInserted: 2 });
      const totals = async () => (await db`SELECT identity, input_tokens::int AS tokens, est_cost_usd AS cost
        FROM gateway_usage WHERE historical_active ORDER BY identity`) as Array<{ identity: string; tokens: number; cost: number }>;
      const checkpoints = () => db`SELECT file_id FROM gateway_usage_historical_file_state`;
      const repairs = () => db`SELECT id FROM gateway_usage_history_repairs ORDER BY id`;
      const state = () => db`SELECT generation, input_watermark FROM gateway_usage_historical_history_state`;
      const originals = await files.originals();
      const prior = await totals();
      const recordedRepairs = await repairs();
      const previousState = await state();
      expect(prior).toEqual([
        { identity: a.identity, tokens: 100, cost: 0.000175 },
        { identity: b.identity, tokens: 100, cost: 0.000175 },
      ]);
      const generation = "2026-10-13T00:00:00.000Z";
      await store.upsertUsageHistory([
        { ...a, generation, inputTokens: 50, estCostUsd: 0.0000875 },
        { ...b, generation, inputTokens: 150, estCostUsd: 0.0002625 },
      ]);
      expect(await ingestHistoricalUsageBatch(db, files.transcript)).toMatchObject({ skipped: true, eventsInserted: 0 });
      expect(await totals()).toEqual(prior);
      expect(await checkpoints()).toEqual([]);
      expect(await repairs()).toEqual(recordedRepairs);
      expect(await state()).toEqual(previousState);
      expect(await files.originals()).toEqual(originals);

      const complete = "2026-10-14T00:00:00.000Z";
      await store.upsertUsageHistory([{ ...a, generation: complete }, { ...b, generation: complete }]);
      expect(await ingestHistoricalUsageBatch(db, files.transcript)).toMatchObject({ eventsInserted: 1, historyEventsInserted: 2 });
      const rows = await totals();
      expect(rows.map(({ tokens }) => tokens)).toEqual([90, 90, 20]);
      expect(rows.reduce((sum, { cost }) => sum + cost, 0)).toBeCloseTo(0.00035, 10);
      expect(await checkpoints()).toHaveLength(1);
    }, true);
  });

  test("a complete snapshot can replace a legacy key ending at the day", async () => {
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot({ provider: "codex", identity: "fixture-a", inputTokens: 100, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.000175 });
      const key = `hh:codex:${raw.identity}:2026-10-09`;
      await db.begin(async (tx) => {
        await authoriseHistoricalWriter(tx);
        await insertEventsInTx(tx, [{
          ...event("2026-10-09T12:00:00.000Z", key, null, 100, 0.000175),
          provider: "codex", identity: raw.identity, model: null, client: "codex", outputTokens: 0, sessionKey: null,
        }]);
      });
      await store.upsertUsageHistory([raw]);
      expect(await ingestHistoricalUsageBatch(db)).toMatchObject({ historyEventsInserted: 1 });
      expect<unknown>(await db`SELECT historical_key, historical_active, input_tokens::int AS tokens, est_cost_usd AS cost
        FROM gateway_usage ORDER BY historical_active`).toEqual([
        { historical_key: key, historical_active: false, tokens: 100, cost: 0.000175 },
        { historical_key: "hh:daily:codex:fixture-a:2026-10-09:", historical_active: true, tokens: 100, cost: 0.000175 },
      ]);
      expect<unknown>(await db`SELECT blocked_accounts FROM gateway_usage_historical_history_state`).toEqual([{ blocked_accounts: 0 }]);
    }, true);
  });

  for (const kind of ["transcript", "session"] as const) {
    test(`overlapping ${kind} events wait for resume and complete coverage, then debit the host balance atomically`, async () => {
      await withIngestTables(async (db) => {
        const files = await setupCodexArchives(db, 30);
        const store = new PgGatewayStore(url!, { sql: db });
        const raw = snapshot({ provider: "codex", identity: files.identity, inputTokens: 100, outputTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.000175 });
        await store.upsertUsageHistory([raw]);
        await ingestHistoricalUsageBatch(db);
        const state = () => db`SELECT input_watermark FROM gateway_usage_historical_history_state`;
        const watermark = await state();
        const totals = () => db`SELECT left(historical_key, 2) AS kind, input_tokens::int AS tokens
          FROM gateway_usage WHERE historical_active ORDER BY kind`;
        const checkpoints = () => db`SELECT
          (SELECT count(*)::int FROM gateway_usage_historical_file_state) +
          (SELECT count(*)::int FROM gateway_usage_historical_session_state) AS n`;

        await db`UPDATE gateway_usage_history_repair_control SET paused = true`;
        expect(await ingestHistoricalUsageBatch(db, files[kind])).toMatchObject({ skipped: true, eventsInserted: 0 });
        expect(await totals()).toEqual([{ kind: "hh", tokens: 100 }]);
        expect(await checkpoints()).toEqual([{ n: 0 }]);
        expect(await state()).toEqual(watermark);
        await expect(db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, input_tokens, status, http_status, latency_ms, streamed)
          VALUES ('2026-10-09T16:00:00Z', 'historical-ingest', 'codex', ${files.identity}, 'tr:codex:old-writer:0', 30, 'ok', 200, 0, false)`)
          .rejects.toThrow("requires the current reconciler");

        await db`UPDATE gateway_usage_history_repair_control SET paused = false`;
        const incomplete = { ...raw, generation: "2026-10-13T00:00:00.000Z", inputTokens: 10 };
        await store.upsertUsageHistory([incomplete]);
        await ingestHistoricalUsageBatch(db);
        expect(await ingestHistoricalUsageBatch(db, files[kind])).toMatchObject({ skipped: true, eventsInserted: 0 });
        expect(await totals()).toEqual([{ kind: "hh", tokens: 100 }]);
        expect(await checkpoints()).toEqual([{ n: 0 }]);
        expect(await state()).toEqual(watermark);

        await store.upsertUsageHistory([{ ...raw, generation: incomplete.generation }]);
        expect(await ingestHistoricalUsageBatch(db, files[kind])).toMatchObject({ eventsInserted: 1, historyEventsInserted: 1 });
        expect(await totals()).toEqual([{ kind: "hh", tokens: 70 }, { kind: "tr", tokens: 30 }]);
        expect(await checkpoints()).toEqual([{ n: 1 }]);
        expect(await rollbackHistoricalRepair(db)).not.toBeNull();
        expect(await totals()).toEqual([{ kind: "hh", tokens: 100 }]);
        expect(await checkpoints()).toEqual([{ n: 1 }]);
        await db`UPDATE gateway_usage_history_repair_control SET paused = false`;
        await ingestHistoricalUsageBatch(db, files[kind]);
        expect(await totals()).toEqual([{ kind: "hh", tokens: 70 }, { kind: "tr", tokens: 30 }]);
        await rollbackHistoricalRepair(db);
        await store.upsertUsageHistory([{ ...raw, generation: incomplete.generation, inputTokens: 110 }]);
        await db`UPDATE gateway_usage_history_repair_control SET paused = false`;
        expect(await ingestHistoricalUsageBatch(db, files[kind])).toMatchObject({ skipped: true, eventsInserted: 0 });
        expect(await totals()).toEqual([{ kind: "hh", tokens: 110 }]);
        await ingestHistoricalUsageBatch(db, files[kind]);
        expect(await totals()).toEqual([{ kind: "hh", tokens: 80 }, { kind: "tr", tokens: 30 }]);
      });
    });
  }

  test("TimescaleDB chunks journal logical keys and block rollback after a later operator edit", async () => {
    await migrate(url);
    if (!(await sql`SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'`).length) {
      if (process.env["CI"]) throw new Error("the CI database must have TimescaleDB");
      console.warn("historical ledger hypertable test requires TimescaleDB");
      return;
    }
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      await store.upsertUsageHistory([snapshot({ inputTokens: 100 })]);
      await ingestHistoricalUsageBatch(db);
      const read = () => db`SELECT input_tokens::int, historical_active FROM gateway_usage`;
      expect<unknown>(await db`SELECT table_name, historical_key, ts IS NOT NULL AS has_ts, repair_id::text
        FROM gateway_usage_historical_audit WHERE repair_id IS NOT NULL`).toEqual([{
        table_name: "gateway_usage", historical_key: "hh:daily:bedrock:synthetic-ledger:2026-10-09:", has_ts: true, repair_id: "1",
      }]);
      expect<unknown>(await db`SELECT tableoid <> 'gateway_usage'::regclass AS chunk FROM gateway_usage`).toEqual([{ chunk: true }]);
      await store.upsertUsageHistory([snapshot({ inputTokens: 120 })]);
      await ingestHistoricalUsageBatch(db);
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "2" });
      expect(await read()).toEqual([{ input_tokens: 100, historical_active: true }]);
      await db`UPDATE gateway_usage SET input_tokens = 110`;
      await db`UPDATE gateway_usage SET input_tokens = 100`;
      await expect(rollbackHistoricalRepair(db)).rejects.toThrow("conflicts with a later ledger edit");
      await db`UPDATE gateway_usage_history_repair_control SET paused = false`;
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await read()).toEqual([{ input_tokens: 100, historical_active: true }]);
    }, true);
  });

  for (const [archiveKind, legacy] of [["transcript", false], ["session", false], ["transcript", true], ["session", true]] as const) {
    test(`${archiveKind} archive counts oversized UTF-8 records and retries exactly once${legacy ? " (legacy done row, limit 0)" : ""}`, async () => {
      await withIngestTables(async (db) => {
        const { identity: ageIdentity, recipient } = await makeKeys();
        const fingerprint = bedrockRegistryFingerprint([], ["Bedrock"]);
        await db`
          INSERT INTO gateway_usage_historical_history_state (source, generation, reconcile_version, bedrock_registry_fingerprint)
          VALUES ('host-snapshot-daily', '2026-10-12T00:00:00.000Z', ${HISTORICAL_HISTORY_RECONCILE_VERSION}, ${fingerprint})`;
        const objects = new FakeObjects();
        const session = "codex-synthetic-bounds";
        const line = (n: number, padding = "") => JSON.stringify({
          timestamp: `2026-10-09T12:00:0${n}.000Z`, type: "event_msg",
          payload: { type: "token_count", info: { last_token_usage: { input_tokens: n * 100 }, model: "gpt-5.2-codex" } },
          padding,
        });
        const prefix = line(1) + "\n";
        const oversized = line(2, "界".repeat(350));
        const total = new TextEncoder().encode([line(1), oversized, line(3), line(4, "界".repeat(350))].join("\n"));
        expect(oversized.length).toBeLessThan(1024);
        expect(Buffer.byteLength(oversized)).toBeGreaterThan(1024);
        // Split the first oversized record inside a UTF-8 character.
        const split = Buffer.byteLength(prefix + oversized.slice(0, oversized.indexOf("界"))) + 1;

        const [file] = archiveKind === "transcript"
          ? await db`
              INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes, metadata_version)
              VALUES ('fixture-node', 'codex', 'fixtures-account', '_', ${session}, 'session.jsonl', ${total.length}, ${ARCHIVED_PROJECT_METADATA_VERSION})
              RETURNING id`
          : await db`
              INSERT INTO ais_session_file (node, root, rel_path, kind, origin, identity, session_ref, committed_bytes, head_sha256)
              VALUES ('fixture-node', 'fixture-root', 'session.jsonl', 'codex', 'fixture', 'fixtures-account', ${session}, ${total.length}, ${sha(total)})
              RETURNING id`;
        for (const [start, end] of [[0, split], [split, total.length]] as const) {
          const plain = total.subarray(start, end);
          const { stored, storedSha256 } = await sealPart(plain, recipient);
          const key = `fixture-part/${start}`;
          objects.objects.set(key, stored);
          if (archiveKind === "transcript") {
            await db`
              INSERT INTO ais_transcript_part (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, encrypted, stored_sha256)
              VALUES (${file!.id}, ${start}, ${end}, ${plain.length}, ${stored.length}, 0, ${sha(plain)}, ${sha(plain)}, ${plain.length}, ${key}, true, ${storedSha256})`;
          } else {
            await db`
              INSERT INTO ais_session_part (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, plain_sha256, object_key)
              VALUES (${file!.id}, ${start}, ${end}, ${plain.length}, ${stored.length}, 0, ${sha(plain)}, ${key})`;
          }
        }
        if (legacy) {
          // A row finished before limits were recorded: one bounded recheck, never an unbounded loop.
          if (archiveKind === "transcript") {
            await db`
              INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, status)
              SELECT id, generation, shipped_bytes, 2, 'done' FROM ais_transcript_file WHERE id = ${file!.id}`;
          } else {
            await db`
              INSERT INTO gateway_usage_historical_session_state (file_id, tool, identity, session_key, generation, committed_bytes, events_ingested, status, attribution_version)
              SELECT id, kind, identity, session_ref, generation, committed_bytes, 2, 'done', 3 FROM ais_session_file WHERE id = ${file!.id}`;
          }
        }
        const options: HistoricalIngestOptions = archiveKind === "transcript"
          ? { archive: { ageIdentity, objects: { get: (key) => objects.read(key) } } }
          : { sessionsArchive: { ageIdentity, parts: objects } };
        const runBatch = (maxLineBytes: number) => ingestHistoricalUsageBatch(db, { ...options, maxLineBytes });
        expect(await runBatch(1024)).toMatchObject({
          filesProcessed: 1, partialFiles: 1, skippedRecords: 2, eventsInserted: 0, behind: false,
        });
        const diag = await readProjectsDiagnostics(db);
        const states = archiveKind === "transcript" ? diag.historicalFileStateStats : diag.historicalSessionStateStats;
        expect(states).toMatchObject([{ status: "partial", error: "oversized_record", files: 1, skippedRecords: 2 }]);
        expect(await runBatch(1024)).toMatchObject({ filesProcessed: 0, eventsInserted: 0, behind: false });
        expect(objects.reads).toHaveLength(2);

        // A previous complete prefix or the other archive can already supply this event.
        await db.begin(async (tx) => {
          await authoriseHistoricalWriter(tx);
          return insertEventsInTx(tx, [{
            ...event("2026-10-09T12:00:01.000Z", `tr:codex:fixtures-account:${session}:0`, null),
            provider: "codex", identity: "fixtures-account", inputTokens: 100, model: "gpt-5.2-codex",
            outputTokens: 0, sessionKey: session, client: "codex",
          }]);
        });
        const exactCap = Buffer.byteLength(oversized);
        expect(await runBatch(exactCap)).toMatchObject({ filesProcessed: 1, eventsInserted: 3, behind: false });
        const [invalidated] = await db`SELECT reconcile_version, bedrock_registry_fingerprint FROM gateway_usage_historical_history_state`;
        expect(invalidated).toEqual({ reconcile_version: 0, bedrock_registry_fingerprint: fingerprint });
        expect(await runBatch(exactCap)).toMatchObject({ filesProcessed: 0, eventsInserted: 0, behind: false });
        expect(objects.reads).toHaveLength(4);
        const rows = await db`SELECT historical_key, input_tokens::int FROM gateway_usage ORDER BY ts`;
        expect(rows).toEqual([100, 200, 300, 400].map((tokens, index) => ({
          historical_key: `tr:codex:fixtures-account:${session}:${index}`, input_tokens: tokens,
        })));
      });
    });
  }

  test("a changed or newly available Bedrock registry reconciles again, an unchanged or empty one does not", async () => {
    await withIngestTables(async (db) => {
      const generation = "2026-10-12T00:00:00.000Z";
      await db`
        INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
        VALUES ('host-snapshot-daily', ${generation}, 'bedrock', 'first-bedrock', '2026-10-09', 100, 5, 'UTC')`;
      let registry: Array<{ name: string; aliases?: string[] }> = [];
      let loads = 0;
      const opts: HistoricalIngestOptions = {
        loadBedrockIdentities: async () => {
          loads += 1;
          return { identities: registry, registries: ["Bedrock"] };
        },
      };
      expect((await ingestHistoricalUsageBatch(db, opts)).historyEventsInserted).toBe(1);
      // Empty registry: stored once, no reconcile on later ticks.
      expect((await ingestHistoricalUsageBatch(db, opts)).historyEventsInserted).toBe(0);
      expect((await ingestHistoricalUsageBatch(db, opts)).historyEventsInserted).toBe(0);
      const version = async () => (await db`SELECT bedrock_registry_fingerprint AS f FROM gateway_usage_historical_history_state`)[0]!.f as string;
      const empty = await version();
      registry = [{ name: "first-bedrock", aliases: ["alias-fixture"] }];
      await ingestHistoricalUsageBatch(db, opts);
      const withAlias = await version();
      expect(withAlias).not.toBe(empty);
      expect(await ingestHistoricalUsageBatch(db, opts)).toMatchObject({ historyEventsInserted: 0 });
      expect(await version()).toBe(withAlias);
      expect(loads).toBeGreaterThan(3);
      expect((await db`SELECT count(*)::int AS n FROM gateway_usage WHERE provider = 'bedrock'`)[0]!.n).toBe(1);
    });
  });

  test("a missing or unreadable registry preserves published Bedrock rows and their fingerprint across workers", async () => {
    await withIngestTables(async (db, restarted) => {
      await addBedrockSnapshot(db, "2026-10-12T00:00:00.000Z");
      await addCodexAliasEvidence(db);

      const bedrock = registryFile("Bedrock", "other-bedrock-fixture", [archiveAlias]);
      const codex = registryFile("Codex", historyIdentity, [archiveAlias]);
      const runWorker = (listed: HomeFileRow[], readable = listed, connection = db) => ingestHistoricalUsageBatch(connection, {
        loadBedrockIdentities: () => readTestRegistries(listed, readable),
      });
      expect((await runWorker([])).historyEventsInserted).toBe(1);
      expect((await runWorker([])).historyEventsInserted).toBe(0);
      // Without both registries, any change to the v1 effective aliases is ambiguous.
      expect((await runWorker([bedrock])).historyEventsInserted).toBe(0);
      await db`UPDATE gateway_usage_historical_history_state
        SET bedrock_registry_fingerprint = ${bedrockRegistryFingerprint([{ name: "other-bedrock-fixture", aliases: [archiveAlias] }])}`;
      const legacyWatermark = await watermark(db);
      await expect(runWorker([codex])).rejects.toThrow("could not verify the legacy Bedrock alias evidence");
      expect(await watermark(db)).toEqual(legacyWatermark);

      // The collision blocks the legacy alias, so the effective set is empty even with both registries present.
      expect((await runWorker([bedrock, codex])).historyEventsInserted).toBe(0);
      const publishedRows = await bedrockRows(db);
      await db`UPDATE gateway_usage_historical_history_state SET bedrock_registry_fingerprint = ${bedrockRegistryFingerprint([])}`;
      const legacyConflictState = await watermark(db);
      await expect(runWorker([codex])).rejects.toThrow("could not verify the legacy Bedrock alias evidence");
      expect(await bedrockRows(db)).toEqual(publishedRows);
      expect(await watermark(db)).toEqual(legacyConflictState);
      expect((await runWorker([bedrock, codex])).historyEventsInserted).toBe(0);
      const publishedWatermark = await watermark(db);
      expect(publishedRows).toHaveLength(1);
      expect(publishedRows[0]?.project).toBeNull();
      expect(publishedWatermark[0]?.bedrock_registry_fingerprint).toBe(bedrockRegistryFingerprint([], ["Bedrock", "Codex"]));
      await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
      const invalidated = await watermark(db);
      expect(invalidated).toEqual([{ ...publishedWatermark[0], reconcile_version: 0 }]);
      await expect(runWorker([codex], [codex], restarted)).rejects.toThrow("previously seen Bedrock");
      await addBedrockSnapshot(db, "2026-10-13T00:00:00.000Z");
      await expect(runWorker([bedrock])).rejects.toThrow("previously seen Codex");
      await expect(runWorker([bedrock, codex], [codex])).rejects.toThrow("could not read the Bedrock");
      await expect(runWorker([{ ...bedrock, content: Buffer.from("{") }, codex])).rejects.toThrow("Bedrock identity registry is invalid");
      expect(await bedrockRows(db)).toEqual(publishedRows);
      expect(await watermark(db)).toEqual(invalidated);

      const emptyBedrock = registryFile("Bedrock");
      expect((await runWorker([emptyBedrock, codex])).historyEventsInserted).toBe(1);
      const [reconciled] = await bedrockRows(db);
      expect(reconciled).toMatchObject({ project: archiveProject });
      expect(Number(reconciled?.input_tokens)).toBe(100);
      expect(Number(reconciled?.est_cost_usd)).toBe(5);
      expect((await runWorker([emptyBedrock, codex])).historyEventsInserted).toBe(0);
      await expect(runWorker([codex])).rejects.toThrow("previously seen Bedrock");
    });
  });
  for (const identities of [[], [{ name: historyIdentity, aliases: [archiveAlias] }]]) {
    test(`Codex-only v1 upgrade preserves ${identities.length ? "nonempty" : "empty"} evidence until both registries are readable`, async () => {
      await withIngestTables(async (db) => {
        await addBedrockSnapshot(db, "2026-10-12T00:00:00.000Z");
        await addCodexAliasEvidence(db);
        const codexOnly = { identities, registries: ["Codex"] as const };
        const v1 = bedrockRegistryFingerprint(identities);
        const runWorker = (snapshot: Awaited<ReturnType<typeof readHistoricalBedrockIdentities>>) =>
          ingestHistoricalUsageBatch(db, { loadBedrockIdentities: async () => snapshot });
        expect((await runWorker(codexOnly)).historyEventsInserted).toBe(1);
        await db`UPDATE gateway_usage_historical_history_state SET bedrock_registry_fingerprint = ${v1}`;
        const priorRows = await bedrockRows(db);
        const priorState = await watermark(db);
        expect(priorRows[0]?.project).toBe(identities.length ? archiveProject : null);
        expect(await runWorker(codexOnly)).toMatchObject({ historyEventsInserted: 0, skipped: false });
        expect(await watermark(db)).toEqual(priorState);

        await addBedrockSnapshot(db, "2026-10-13T00:00:00.000Z");
        expect((await runWorker(codexOnly)).historyEventsInserted).toBe(0);
        expect((await watermark(db))[0]?.bedrock_registry_fingerprint).toBe(v1);
        const refreshedState = await watermark(db);
        const changedIdentities = identities.length ? [] : [{ name: historyIdentity, aliases: [archiveAlias] }];
        const changed = { ...codexOnly, identities: changedIdentities };
        await expect(runWorker(changed)).rejects.toThrow("could not verify the legacy Bedrock alias evidence");
        expect(await bedrockRows(db)).toEqual(priorRows);
        expect(await watermark(db)).toEqual(refreshedState);

        const complete = { ...changed, registries: ["Bedrock", "Codex"] as const };
        expect((await runWorker(complete)).historyEventsInserted).toBe(1);
        expect((await watermark(db))[0]?.bedrock_registry_fingerprint).toBe(bedrockRegistryFingerprint(changedIdentities, complete.registries));
        expect((await bedrockRows(db))[0]?.project).toBe(changedIdentities.length ? archiveProject : null);
        await expect(runWorker(changed)).rejects.toThrow("previously seen Bedrock");
      });
    });
  }

  test("reconciliation waits for concurrent transcript evidence even when the source is already invalidated", async () => {
    await withIngestTables(async (db, other) => {
      const generation = "2026-10-12T00:00:00.000Z";
      await addBedrockSnapshot(db, generation);
      await db`
        INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
        VALUES ('host-snapshot-daily', ${generation}, 'bedrock', 'unrelated-fixture', ${bedrockDay}, 100, 10, 'UTC')`;
      const codex = registryFile("Codex", historyIdentity, [archiveAlias]);
      const opts = { loadBedrockIdentities: () => readTestRegistries([registryFile("Bedrock"), codex]) };
      await ingestHistoricalUsageBatch(db, opts);
      const published = await watermark(db);
      await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
      const invalidated = await watermark(db);
      expect(invalidated[0]).toMatchObject({
        reconcile_version: 0, bedrock_registry_fingerprint: published[0]?.bedrock_registry_fingerprint,
        input_watermark: published[0]?.input_watermark,
      });

      const inserted = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      const writer = other.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY})`;
        await authoriseHistoricalWriter(tx);
        await insertEventsInTx(tx, [codexAliasEvidence(97), codexAliasEvidence(3, null, 1)]);
        inserted.resolve();
        await commit.promise;
      });
      try {
        await Promise.race([inserted.promise, writer]);
        expect(await ingestHistoricalUsageBatch(db, opts)).toMatchObject({ skipped: true, historyEventsInserted: 0 });
        expect(await watermark(db)).toEqual(invalidated);
        expect(await db`SELECT 1 FROM gateway_usage WHERE provider = 'codex'`).toHaveLength(0);
      } finally {
        commit.resolve();
        await writer;
      }

      expect(await ingestHistoricalUsageBatch(db, opts)).toMatchObject({ skipped: false, historyEventsInserted: 2 });
      expect<unknown>(await db`
        SELECT provider, identity, project, input_tokens::int AS tokens, est_cost_usd AS cost
        FROM gateway_usage WHERE historical_active ORDER BY provider, identity, project NULLS LAST`).toEqual([
        { provider: "bedrock", identity: historyIdentity, project: archiveProject, tokens: 97, cost: 4.85 },
        { provider: "bedrock", identity: historyIdentity, project: null, tokens: 3, cost: 0.15 },
        { provider: "bedrock", identity: "unrelated-fixture", project: null, tokens: 100, cost: 10 },
        { provider: "codex", identity: archiveAlias, project: archiveProject, tokens: 97, cost: 0 },
        { provider: "codex", identity: archiveAlias, project: null, tokens: 3, cost: 0 },
      ]);
      expect(await ingestHistoricalUsageBatch(other, opts)).toMatchObject({ historyEventsInserted: 0 });
    }, true);
  });

  test("project recovery and revision rollback preserve ownership, operator edits and ledger rows", async () => {
    await withIngestTables(async (db) => {
      await addBedrockSnapshot(db, "2026-10-12T00:00:00.000Z");
      const session = "fixture-session";
      const key = codexAliasEvidence().historicalKey;
      await db.begin(async (tx) => {
        await authoriseHistoricalWriter(tx);
        await insertEventsInTx(tx, [codexAliasEvidence(100, null)]);
      });
      await db`
        INSERT INTO ais_session_file (node, root, rel_path, kind, origin, identity, session_ref, cwd, head_sha256)
        VALUES ('node-fixture', '/srv/fixture-root', 'fixture-session.jsonl', 'codex', 'fixture', ${archiveAlias}, ${session},
          '/srv/repositories/fixture-org/fixture-repo', 'fixture-head')`;
      const opts = {
        loadBedrockIdentities: () => readTestRegistries([registryFile("Bedrock", historyIdentity, [archiveAlias]), registryFile("Codex")]),
      };
      const recover = () => recoverHistoricalProjects(db, { now: new Date(`${bedrockDay}T12:00:00Z`) });
      const ledgerKeys = () => db`SELECT historical_key FROM gateway_usage ORDER BY historical_key`;
      await ingestHistoricalUsageBatch(db, opts);
      const initial = await bedrockRows(db);
      const published = (await watermark(db))[0];
      expect((await recover()).rowsRecovered).toBe(1);
      expect((await watermark(db))[0]).toMatchObject({
        reconcile_version: 0, bedrock_registry_fingerprint: published?.bedrock_registry_fingerprint, input_watermark: published?.input_watermark,
      });
      expect((await ingestHistoricalUsageBatch(db, opts)).historyEventsInserted).toBe(1);
      expect((await bedrockRows(db))[0]?.project).toBe(archiveProject);
      const allKeys = await ledgerKeys();
      expect(allKeys).toHaveLength(3);
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "2" });
      expect(await bedrockRows(db)).toEqual(initial);
      expect(await ledgerKeys()).toEqual(allKeys);

      await db`UPDATE gateway_usage SET project = 'fixture-org/manual-repo' WHERE historical_key = ${key}`;
      await db`UPDATE gateway_usage SET project = 'fixture-org/manual-host' WHERE provider = 'bedrock' AND historical_active`;
      await expect(rollbackHistoricalRepair(db)).rejects.toThrow("conflicts with a later ledger edit");
      expect((await rollbackRecoveredProjects(db)).reverted).toBe(0);
      expect<unknown>(await db`SELECT project FROM gateway_usage WHERE historical_key = ${key}`).toEqual([{ project: "fixture-org/manual-repo" }]);
      expect((await bedrockRows(db))[0]?.project).toBe("fixture-org/manual-host");
      expect<unknown>(await db`SELECT disposition FROM gateway_usage_project_recovery_rows`).toEqual([{ disposition: "manual_override" }]);
      expect(await db`SELECT 1 FROM gateway_usage_project_recovery_row_history`).toHaveLength(1);
      expect(await ledgerKeys()).toEqual(allKeys);
      expect(await db`SELECT 1 FROM gateway_usage_history`).toHaveLength(1);
      expect(await db`SELECT 1 FROM gateway_usage_historical_history_state`).toHaveLength(1);
    }, true);
  });
  test("completed transcript-only import recovers blank projects once from the archived Claude key", async () => {
    await withIngestTables(async (db) => {
      const ts = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const day = ts.slice(0, 10);
      const today = new Date().toISOString().slice(0, 10);
      const session = "fixture-claude-completed";
      const identity = "fixture-claude-account";
      const project = "fixture-org/fixture-repo";
      const manual = "fixture-org/manual";
      const key = (index: number) => `tr:claude:${identity}:${session}:${index}`;

      await db`
        INSERT INTO gateway_apps (name, owner, namespace, provider, style, target, state, created_at, default_project)
        VALUES ('fixture-app', 'fixture-owner', 'fixture', 'claude', 'anthropic', '{}'::jsonb, 'active', now(), ${project})`;
      const [file] = await db`
        INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes, first_event_at, metadata_version)
        VALUES ('fixture-node', 'claude', ${identity}, '-srv-repositories-fixture-org-fixture-repo', ${session}, 'fixture.jsonl', 128, ${ts}, ${TRANSCRIPT_METADATA_VERSION})
        RETURNING id`;
      await db`
        INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, status, line_limit_bytes)
        VALUES (${file!.id}, 0, 128, 2, 'done', 1024)`;
      await db.begin(async (tx) => {
        await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
        await tx`
          INSERT INTO gateway_usage_project_recovery_state (id, version, done_through, sweep_day, sweep_at)
          VALUES (1, ${PROJECT_RECOVERY_VERSION}, ${today}::date + 1, ${today}, now())`;
        await authoriseHistoricalWriter(tx);
        await insertEventsInTx(tx, [
          { ...event(ts, key(0), null), identity, sessionKey: session },
          { ...event(ts, key(1), manual, 25, 0.75), identity, sessionKey: session },
        ]);
      });
      await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC', ${today}, true)`;
      await db`
        INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes, detected_project, metadata_version)
        VALUES ('fixture-node', 'claude', ${identity}, '-srv-repositories-fixture-org-fixture-repo', 'fixture-other-session',
                'prior.jsonl', 128, ${manual}, ${ARCHIVED_PROJECT_METADATA_VERSION + 1})`;
      await db`
        INSERT INTO gateway_usage_historical_file_state (file_id, generation, shipped_bytes, events_ingested, status, line_limit_bytes)
        SELECT id, generation, shipped_bytes, 0, 'done', 1024 FROM ais_transcript_file WHERE rel_path = 'prior.jsonl'`;

      const readRows = () => db<Array<{
        historical_key: string; project: string | null; input_tokens: string; output_tokens: string;
        cache_read_tokens: string; cache_write_tokens: string; est_cost_usd: number | null;
      }>>`
        SELECT historical_key, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd
        FROM gateway_usage ORDER BY historical_key`;
      const before = await readRows();
      const { identity: ageIdentity } = await makeKeys();
      const objects = new FakeObjects();
      const options = { recoverProjects: true, archive: { ageIdentity, objects: { get: (name: string) => objects.read(name) } } };
      expect(await ingestHistoricalUsageBatch(db, options)).toMatchObject({
        filesProcessed: 0, eventsInserted: 0, detectedProjectsBackfilled: 1, projectRowsRecovered: 1, behind: false,
      });
      const after = before.map((row, i) => i === 0 ? { ...row, project } : row);
      expect(await readRows()).toEqual(after);
      expect(await db<Array<{ detected_project: string | null; metadata_version: number }>>`
        SELECT detected_project, metadata_version FROM ais_transcript_file ORDER BY rel_path`).toEqual([
        { detected_project: project, metadata_version: ARCHIVED_PROJECT_METADATA_VERSION },
        { detected_project: manual, metadata_version: ARCHIVED_PROJECT_METADATA_VERSION + 1 },
      ]);
      expect(await db<Array<{ historical_key: string; label: string; previous_project: string | null }>>`
        SELECT historical_key, label, previous_project FROM gateway_usage_project_recovery_rows`).toEqual([
        { historical_key: key(0), label: project, previous_project: null },
      ]);
      expect(await db<Array<{ rolled_through: string; complete: boolean }>>`
        SELECT rolled_through::text, complete FROM gateway_usage_projects_state`).toEqual([
        { rolled_through: day, complete: false },
      ]);

      const provenance = await db`SELECT * FROM gateway_usage_project_recovery_rows`;
      const importState = await db`SELECT * FROM gateway_usage_historical_file_state`;
      expect(await ingestHistoricalUsageBatch(db, options)).toMatchObject({
        filesProcessed: 0, eventsInserted: 0, projectRowsRecovered: 0, behind: false,
      });
      expect(await readRows()).toEqual(after);
      expect(await db`SELECT * FROM gateway_usage_project_recovery_rows`).toEqual(provenance);
      expect(await db`SELECT * FROM gateway_usage_historical_file_state`).toEqual(importState);
      expect(objects.reads).toEqual([]);
    });
  });

  test("incomplete Claude evidence retries without blocking a complete blank file", async () => {
    await withIngestTables(async (db) => {
      const { identity: ageIdentity, recipient } = await makeKeys();
      const session = "fixture-native-claude";
      const dated = new Date(Date.now() - 3 * 86_400_000);
      const projectFor = (identity: string) => `fixture-org/${identity}-repo`;
      const manual = "fixture-org/manual";
      const fixtures = ["missing", "gap", "oversized", "blank"] as const;
      const files = [];
      const objects = new Map<string, Uint8Array>();
      const reads: string[] = [];
      const archive = { ageIdentity, objects: { get: async (key: string) => {
        reads.push(key);
        return objects.get(key);
      } } };

      for (const [i, fixture] of fixtures.entries()) {
        const ts = new Date(dated.getTime() - i * 60_000).toISOString();
        const body = JSON.stringify({ type: "assistant", timestamp: ts, cwd: `/srv/repositories/${projectFor(fixture)}` });
        const prefix = fixture === "blank" ? "{}" : body;
        const suffix = fixture === "oversized" ? JSON.stringify({ padding: "界".repeat(400) }) : "{}";
        const buffers = [Buffer.from(prefix + "\n"), Buffer.from(suffix + "\n")];
        const [file] = await db`
          INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, shipped_bytes, first_event_at, metadata_version)
          VALUES ('fixture-node', 'claude', ${fixture}, '_', ${session}, ${fixture},
                  ${buffers[0]!.length + buffers[1]!.length}, ${ts}, 6)
          RETURNING id`;
        const key = (part: number) => `tr:claude:${fixture}:${session}:${part}`;
        await db.begin(async (tx) => {
          await authoriseHistoricalWriter(tx);
          return insertEventsInTx(tx, [
          { ...event(ts, key(0), null, 100 + i, 0.125), identity: fixture, sessionKey: session },
          { ...event(ts, key(1), manual, 200 + i, 0.25), identity: fixture, sessionKey: session },
          ]);
        });
        let restore = async () => {};
        for (const [part, plain] of buffers.entries()) {
          const start = part === 0 ? 0 : buffers[0]!.length;
          const name = `${fixture}/${part}`;
          const { stored, storedSha256 } = await sealPart(plain, recipient);
          const addPart = async () => {
            await db`
              INSERT INTO ais_transcript_part (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, encrypted, stored_sha256)
              VALUES (${file!.id}, ${start}, ${start + plain.length}, ${plain.length}, ${stored.length}, 1,
                      ${sha(plain)}, ${sha(plain)}, ${plain.length}, ${name}, true, ${storedSha256})`;
          };
          if (fixture === "gap" && part === 0) restore = addPart;
          else await addPart();
          if (fixture === "missing" && part === 1) restore = async () => { objects.set(name, stored); };
          else objects.set(name, stored);
        }
        files.push({ id: file!.id, restore });
      }

      const rows = () => db<Array<{ identity: string; project: string | null }>>`
        SELECT identity, historical_key, project, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd
        FROM gateway_usage ORDER BY historical_key`;
      const metadata = () => db`
        SELECT identity, detected_project, metadata_version FROM ais_transcript_file ORDER BY first_event_at DESC`;
      const before = await rows();
      const run = (maxLineBytes: number) => backfillTranscriptDetectedProjects(db, archive, { maxLineBytes, maxFiles: 1 });
      for (const [i, fixture] of fixtures.entries()) {
        expect(await run(1024)).toMatchObject({ filesScanned: 1, projectsBackfilled: 0, behind: i < 3 });
        expect((await metadata())[i]).toEqual({
          identity: fixture, detected_project: null, metadata_version: fixture === "blank" ? ARCHIVED_PROJECT_METADATA_VERSION : 6,
        });
      }
      expect(await run(1024)).toMatchObject({ filesScanned: 0, behind: false });
      expect(await rows()).toEqual(before);
      const beforeReads = [...reads];
      expect(await run(1024)).toMatchObject({ filesScanned: 0, behind: false });
      expect(reads).toEqual(beforeReads);

      for (const file of files.slice(0, 2)) {
        await file.restore();
        await db`UPDATE ais_transcript_file SET project_scan_retry_after = now() WHERE id = ${file.id}`;
        expect(await run(1024)).toMatchObject({ filesScanned: 1, projectsBackfilled: 1 });
      }
      expect(await run(2048)).toMatchObject({ filesScanned: 1, projectsBackfilled: 1, behind: false });
      expect(await run(2048)).toMatchObject({ filesScanned: 0, behind: false });
      expect(await metadata()).toEqual(fixtures.map((identity) => ({
        identity, metadata_version: ARCHIVED_PROJECT_METADATA_VERSION, detected_project: identity === "blank" ? null : projectFor(identity),
      })));

      // Backfill changes only archive evidence. Recovery applies it once, to the matching account.
      expect(await rows()).toEqual(before);
      const recovered = await recoverHistoricalProjects(db);
      expect(recovered.rowsRecovered).toBe(3);
      expect(await rows()).toEqual(before.map((r) =>
        r.identity !== "blank" && r.project === null ? { ...r, project: projectFor(r.identity) } : r));
      expect((await recoverHistoricalProjects(db)).rowsRecovered).toBe(0);
    });
  });

  describe("cost backfill on host-history projections", () => {
    const LATE_MODEL = "glm-synthetic-late-price";
    const lateShare = (provider: string, cost: number): UsageHistoryRow => ({
      source: "host-snapshot-models", generation: "2026-10-12T00:00:00.000Z", provider, identity: "synthetic-share", day: null, model: LATE_MODEL,
      inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 3, estCostUsd: cost,
      firstDay: "2026-10-09", lastDay: "2026-10-09", zone: "UTC",
    });
    // The price arrives after the share was published as unpriced: 1M input at 2 and 0.5M output at 8 USD per million = 6 USD.
    const lateLookup = (id: string) => id === LATE_MODEL
      ? { usdPer1mInput: 2, usdPer1mOutput: 8, usdPer1mCacheRead: 0.2, usdPer1mCacheWrite: 2 } : undefined;
    const window = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-20T00:00:00Z") };
    const SHARE_KEY = `hh:models:zai:synthetic-share:2026-10-09:${LATE_MODEL}`;

    async function publishMixedDay(db: SQL, store: PgGatewayStore) {
      await store.upsertUsageHistory([lateShare("zai", 42), lateShare("z-ai", 0)]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(2);
      expect<unknown>(await db`SELECT historical_key, est_cost_usd FROM gateway_usage WHERE historical_active ORDER BY historical_key`).toEqual([
        { historical_key: SHARE_KEY, est_cost_usd: 42 }, { historical_key: `${SHARE_KEY}:unpriced`, est_cost_usd: null },
      ]);
    }
    const manualEdits = (db: SQL) => db`SELECT count(*)::int AS n FROM gateway_usage_historical_audit
      WHERE table_name = 'gateway_usage' AND repair_id IS NULL`;
    const activeTotals = (db: SQL) => db`SELECT sum(input_tokens)::text AS input, sum(output_tokens)::text AS output,
      round(sum(coalesce(est_cost_usd, 0))::numeric, 6)::float8 AS cost FROM gateway_usage WHERE historical_active`;

    test("pricing an unpriced share is audited as a repair, keeps publication open and conserves usage", async () => {
      await withIngestTables(async (db) => {
        const store = new PgGatewayStore(url!, { sql: db });
        await publishMixedDay(db, store);
        const coverage = async () => inspectSnapshotCoverage(db, await store.usageHistory({ generation: "2026-10-12T00:00:00.000Z" }));
        expect(await coverage()).toMatchObject({ activeRows: 2, uncoveredRows: 0, gaps: [] });
        const [before] = await activeTotals(db);
        try {
          setFetchedChatPriceLookup(lateLookup);
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1, stillUnpriced: [] });
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
        expect<unknown>(await db`SELECT historical_key, est_cost_usd, input_tokens::text AS input, historical_active FROM gateway_usage ORDER BY historical_key`).toEqual([
          { historical_key: SHARE_KEY, est_cost_usd: 42, input: "1000000", historical_active: true },
          { historical_key: `${SHARE_KEY}:unpriced`, est_cost_usd: 6, input: "1000000", historical_active: true },
        ]);
        // The backfill is a recorded repair, not an operator edit.
        expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
        expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage_historical_audit a JOIN gateway_usage_history_repairs r ON r.id = a.repair_id
          WHERE a.table_name = 'gateway_usage' AND a.operation = 'UPDATE' AND a.historical_key = ${`${SHARE_KEY}:unpriced`} AND r.reverted_at IS NULL`).toEqual([{ n: 1 }]);
        // A priced share keeps its unpriced key: it is still a covered share, not a gap.
        expect(await coverage()).toMatchObject({ activeRows: 2, uncoveredRows: 0, uncoveredAccounts: 0, gaps: [] });
        const [after] = await activeTotals(db);
        expect(after).toEqual({ ...before, cost: 48 });

        // The next publication is not blocked: the priced input replaces both rows with one conserved row and keeps the old one.
        await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
        try {
          setFetchedChatPriceLookup(lateLookup);
          await ingestHistoricalUsageBatch(db);
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
        expect<unknown>(await db`SELECT blocked_accounts FROM gateway_usage_historical_history_state`).toEqual([{ blocked_accounts: 0 }]);
        expect<unknown>(await db`SELECT historical_key, historical_active, est_cost_usd FROM gateway_usage ORDER BY historical_key`).toEqual([
          { historical_key: SHARE_KEY, historical_active: true, est_cost_usd: 48 },
          { historical_key: `${SHARE_KEY}:unpriced`, historical_active: false, est_cost_usd: 6 },
        ]);
        expect(await activeTotals(db)).toEqual([{ ...before, cost: 48 }]);
      });
    });

    test("an operator cost edit on another host row still blocks that account only", async () => {
      await withIngestTables(async (db) => {
        const store = new PgGatewayStore(url!, { sql: db });
        await store.upsertUsageHistory([lateShare("zai", 42), lateShare("z-ai", 0), snapshot()]);
        expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(3);
        const other = "hh:daily:bedrock:synthetic-ledger:2026-10-09:";
        await db`UPDATE gateway_usage SET est_cost_usd = 99 WHERE historical_key = ${other}`;
        try {
          setFetchedChatPriceLookup(lateLookup);
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1 });
          // The backfill cannot hide or absorb the operator edit.
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 1 }]);
          await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
          await store.upsertUsageHistory([snapshot({ generation: "2026-10-13T00:00:00.000Z", estCostUsd: 5 })]);
          await ingestHistoricalUsageBatch(db);
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
        expect<unknown>(await db`SELECT max(blocked_accounts)::int AS blocked FROM gateway_usage_historical_history_state`).toEqual([{ blocked: 1 }]);
        expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_key = ${other}`).toEqual([{ est_cost_usd: 99 }]);
        expect<unknown>(await db`SELECT historical_key, historical_active FROM gateway_usage WHERE identity = 'synthetic-share' ORDER BY historical_key`).toEqual([
          { historical_key: SHARE_KEY, historical_active: true }, { historical_key: `${SHARE_KEY}:unpriced`, historical_active: false },
        ]);
      });
    });

    for (const editedAfter of [false, true]) test(editedAfter ? "rollback refuses a later operator edit" : "rollback restores the original null cost", async () => {
      await withIngestTables(async (db) => {
        const store = new PgGatewayStore(url!, { sql: db });
        await publishMixedDay(db, store);
        const ledger = () => db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY ts, historical_key`;
        const initial = await ledger();
        try {
          setFetchedChatPriceLookup(lateLookup);
          await backfillNullCosts(db, window);
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
        const priced = await ledger();
        expect(priced).not.toEqual(initial);

        if (editedAfter) {
          const key = `${SHARE_KEY}:unpriced`;
          await db`UPDATE gateway_usage SET est_cost_usd = 77 WHERE historical_key = ${key}`;
          const edited = await ledger();
          await expect(rollbackHistoricalRepair(db)).rejects.toThrow("conflicts with a later ledger edit");
          expect(await ledger()).toEqual(edited);
          return;
        }
        expect(await rollbackHistoricalRepair(db)).toMatchObject({ minTs: "2026-10-09T12:00:00.000Z" });
        expect(await ledger()).toEqual(initial);
      });
    });

    test("a pause and an operator-cleared price each prevent host backfill", async () => {
      await withIngestTables(async db => {
        await publishMixedDay(db, new PgGatewayStore(url!, { sql: db }));
        const key = `${SHARE_KEY}:unpriced`;
        await db`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
        try {
          setFetchedChatPriceLookup(lateLookup);
          expect((await backfillNullCosts(db, window)).updated).toBe(0);
          await db`UPDATE gateway_usage_history_repair_control SET paused = false WHERE id = 1`;
          await db`UPDATE gateway_usage SET est_cost_usd = 6 WHERE historical_key = ${key}`;
          await db`UPDATE gateway_usage SET est_cost_usd = NULL WHERE historical_key = ${key}`;
          expect((await backfillNullCosts(db, window)).updated).toBe(0);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 2 }]);
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
      });
    });

    // Synthetic ledger rows for the cost tests. A projection or a transcript row needs the publisher's writer mark to be inserted.
    interface CostRow { app?: string; key: string | null; provider: string; identity: string; model: string; input?: number; cost: number | null; ts?: string }
    const insertRow = (db: SQL, r: CostRow) => db.begin(async (tx) => {
      await authoriseHistoricalWriter(tx);
      await tx`INSERT INTO gateway_usage (ts, app, provider, identity, model, historical_key, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, client, route_kind)
        VALUES (${r.ts ?? "2026-10-09T12:00:00Z"}, ${r.app ?? "historical-ingest"}, ${r.provider}, ${r.identity}, ${r.model}, ${r.key},
          ${r.input ?? 1_000_000}, 0, 0, 0, ${r.cost}, 'ok', 200, 0, false, ${r.key ? "host-history" : "cli"}, 'model')`;
    });
    const costs = (db: SQL) => db`SELECT identity, est_cost_usd FROM gateway_usage ORDER BY identity, historical_key`;
    const repairCount = (db: SQL) => db`SELECT count(*)::int AS n FROM gateway_usage_history_repairs`;
    const ratePerMillion = (provider: GatewayProvider, model: string) => ratesFor(provider, model)![0] * 1_000_000;
    // Keeps `hold` running on another connection until `during` ends, like a publisher that holds the lock for a long time.
    async function whileHeld(other: SQL, hold: (tx: SQL) => Promise<void>, during: () => Promise<void>) {
      let release!: () => void;
      let ready!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { ready = resolve; });
      const held = other.begin(async (tx) => {
        await hold(tx);
        ready();
        await gate;
      });
      await started;
      try {
        await during();
      } finally {
        release();
        await held;
      }
    }
    const publicationLock = (tx: SQL) => tx`SELECT pg_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY})`.then(() => undefined);

    test("repricing never rewrites a snapshot projection cost, keeps operator edits and starts no revision", async () => {
      await withIngestTables(async (db) => {
        for (const id of ["acct-a", "acct-b"]) {
          await insertRow(db, { key: `hh:models:kimi:${id}:2026-10-09:claude-sonnet-4-5`, provider: "kimi", identity: id, model: "claude-sonnet-4-5", cost: 3 });
        }
        await db`UPDATE gateway_usage SET est_cost_usd = 9 WHERE identity = 'acct-b'`;
        await insertRow(db, { app: "synthetic-app", key: null, provider: "kimi", identity: "acct-live", model: "claude-sonnet-4-5", cost: 3 });
        const kimi = ratePerMillion("kimi", "kimi-for-coding");
        const result = await backfillNullCosts(db, { ...window, reprice: true });
        expect(result).toMatchObject({ repriced: 1, updated: 0, deferred: [], held: 0 });
        // The projection keeps the cost its snapshot published (3). An operator edit stays too (9). Only the live row moves.
        expect<unknown>(await costs(db)).toEqual([
          { identity: "acct-a", est_cost_usd: 3 }, { identity: "acct-b", est_cost_usd: 9 }, { identity: "acct-live", est_cost_usd: kimi },
        ]);
        expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
        expect<unknown>(await manualEdits(db)).toEqual([{ n: 1 }]);
        // A second pass changes nothing.
        expect(await backfillNullCosts(db, { ...window, reprice: true })).toMatchObject({ updated: 0, repriced: 0 });
        expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
      });
    });

    test("repeated backfill and snapshot republication keep Kimi and Z.ai totals and add no revision", async () => {
      await withIngestTables(async (db) => {
        const store = new PgGatewayStore(url!, { sql: db });
        const share = (provider: string, model: string, cost: number): UsageHistoryRow => ({ ...lateShare(provider, cost), model, identity: `synthetic-${provider}` });
        await store.upsertUsageHistory([share("kimi", "claude-sonnet-4-5", 3), share("zai", "glm-5.3-flash", 5)]);
        expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(2);
        // The same models in live traffic stay subject to repricing. The two projections must not.
        await insertRow(db, { app: "synthetic-app", key: null, provider: "kimi", identity: "live-kimi", model: "claude-sonnet-4-5", cost: 3 });
        await insertRow(db, { app: "synthetic-app", key: null, provider: "zai", identity: "live-zai", model: "glm-5.3-flash", cost: 5 });
        const projections = () => db`SELECT historical_key, est_cost_usd, historical_active FROM gateway_usage WHERE app = 'historical-ingest' ORDER BY historical_key`;
        const before = await projections();
        expect(before).toHaveLength(2);
        const revisions = (await repairCount(db))[0].n;

        const first = await backfillNullCosts(db, { ...window, reprice: true });
        expect(first).toMatchObject({ repriced: 2, deferred: [], held: 0 });
        expect<unknown>(await db`SELECT identity, est_cost_usd FROM gateway_usage WHERE app = 'synthetic-app' ORDER BY identity`).toEqual([
          { identity: "live-kimi", est_cost_usd: ratePerMillion("kimi", "kimi-for-coding") },
          { identity: "live-zai", est_cost_usd: ratePerMillion("zai", "glm-5.3-flash") },
        ]);
        for (let round = 0; round < 2; round += 1) {
          expect(await backfillNullCosts(db, { ...window, reprice: true })).toMatchObject({ updated: 0, repriced: 0 });
          expect(await projections()).toEqual(before);
          await db`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
          await ingestHistoricalUsageBatch(db);
          // The republication keeps the snapshot costs, and the next backfill does not write them again.
          expect(await projections()).toEqual(before);
        }
        expect<unknown>(await repairCount(db)).toEqual([{ n: revisions }]);
        expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
        expect<unknown>(await db`SELECT blocked_accounts FROM gateway_usage_historical_history_state`).toEqual([{ blocked_accounts: 0 }]);
      });
    });

    test("a busy publication defers historical rows without holding up live rows, and the retry prices them", async () => {
      await withIngestTables(async (db, other) => {
        const store = new PgGatewayStore(url!, { sql: db });
        await publishMixedDay(db, store);
        await insertRow(db, { app: "synthetic-app", key: null, provider: "claude", identity: "acct-live", model: "claude-sonnet-4-5", input: 1000, cost: null });
        const initial = (await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE app = 'historical-ingest' ORDER BY ts, historical_key`);
        const published = await repairCount(db);
        let deferred: Array<{ from: Date; to: Date; reason: string; rows: number | null }> = [];
        try {
          setFetchedChatPriceLookup(lateLookup);
          await whileHeld(other, publicationLock, async () => {
            const began = Date.now();
            const result = await backfillNullCosts(db, window);
            // The live row is priced at once, and the call never waited for the lock (its own lock timeout is 5 seconds).
            expect(Date.now() - began).toBeLessThan(3_000);
            expect(result).toMatchObject({ updated: 1, repriced: 0 });
            deferred = result.deferred;
            expect(deferred).toMatchObject([{ reason: "busy", rows: 1 }]);
          });
          expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE identity = 'acct-live'`).not.toEqual([{ est_cost_usd: null }]);
          // Nothing of the history changed: no row, no new revision, no audit entry.
          expect(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE app = 'historical-ingest' ORDER BY ts, historical_key`).toEqual(initial);
          expect(await repairCount(db)).toEqual(published);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);

          // The retry covers exactly the deferred window and needs no live pass.
          const retry = await backfillNullCosts(db, { from: deferred[0]!.from, to: deferred[0]!.to, only: "historical" });
          expect(retry).toMatchObject({ updated: 1, deferred: [] });
          expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_key = ${`${SHARE_KEY}:unpriced`}`).toEqual([{ est_cost_usd: 6 }]);
          expect<unknown>(await repairCount(db)).toEqual([{ n: published[0].n + 1 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          expect(await backfillNullCosts(db, { from: deferred[0]!.from, to: deferred[0]!.to, only: "historical" })).toMatchObject({ updated: 0, deferred: [] });
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
      });
    });

    describe("the rollup rewind is atomic with the price change", () => {
      // Both isolated cursor tables are fully rolled up to 15 October.
      async function seedCursors(db: SQL) {
        await db`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC', '2026-10-15', true)`;
        await db`INSERT INTO gateway_usage_tools_state (zone, rolled_through, complete) VALUES ('UTC', '2026-10-15', true)`;
      }
      const cursors = (db: SQL) => db`SELECT 'projects' AS state, rolled_through::text, complete FROM gateway_usage_projects_state
        UNION ALL SELECT 'tools', rolled_through::text, complete FROM gateway_usage_tools_state ORDER BY state`;
      const rewound = (day: string) => [
        { state: "projects", rolled_through: day, complete: false }, { state: "tools", rolled_through: day, complete: false },
      ];
      const untouched = rewound("2026-10-15").map((r) => ({ ...r, complete: true }));
      // A synthetic abort of a cursor update, like a rollup trigger that refuses.
      async function abortCursorUpdates(db: SQL, table: string, when = "") {
        await db.unsafe(`CREATE FUNCTION synthetic_rollup_abort() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic rollup abort'; END $$`);
        await db.unsafe(`CREATE TRIGGER synthetic_rollup_abort BEFORE UPDATE ON ${table} FOR EACH ROW ${when} EXECUTE FUNCTION synthetic_rollup_abort()`);
      }
      const liveBlank = (db: SQL) => db`SELECT est_cost_usd IS NULL AS blank FROM gateway_usage WHERE identity = 'acct-live'`;
      const transcriptBlank = (db: SQL) => db`SELECT est_cost_usd IS NULL AS blank FROM gateway_usage WHERE identity = 'acct-a'`;
      const live = (db: SQL, ts: string) =>
        insertRow(db, { app: "synthetic-app", key: null, provider: "claude", identity: "acct-live", model: "claude-sonnet-4-5", input: 1000, cost: null, ts });
      const transcript = (db: SQL) =>
        insertRow(db, { key: "tr:claude:acct-a:sess-1:0", provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });

      test("a failed rewind rolls the live prices back, so the retry still prices the rows and rewinds the cursors", async () => {
        await withIngestTables(async (db) => {
          await seedCursors(db);
          await live(db, "2026-10-02T12:00:00Z");
          // The project cursor is rewound first and the tools cursor aborts: both cursors and the price roll back together.
          await abortCursorUpdates(db, "gateway_usage_tools_state");
          await expect(backfillNullCosts(db, window)).rejects.toThrow(/synthetic rollup abort/);
          expect<unknown>(await liveBlank(db)).toEqual([{ blank: true }]);
          expect<unknown>(await cursors(db)).toEqual(untouched);
          await db`DROP TRIGGER synthetic_rollup_abort ON gateway_usage_tools_state`;
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1, oldest: "2026-10-02T12:00:00.000Z" });
          expect<unknown>(await liveBlank(db)).toEqual([{ blank: false }]);
          expect<unknown>(await cursors(db)).toEqual(rewound("2026-10-01"));
        });
      });

      test("a later window that fails keeps the cursor rewound by the live window that already committed", async () => {
        await withIngestTables(async (db) => {
          await seedCursors(db);
          await live(db, "2026-10-02T12:00:00Z");
          await transcript(db);
          // The first window leaves the cursor complete = true, so it passes. The second window then meets an incomplete cursor and aborts.
          await abortCursorUpdates(db, "gateway_usage_projects_state", "WHEN (OLD.complete = false)");
          await expect(backfillNullCosts(db, window)).rejects.toThrow(/synthetic rollup abort/);
          // The live prices committed, and their cursor rewind committed with them. The retry sees priced rows and could never rewind them again.
          expect<unknown>(await liveBlank(db)).toEqual([{ blank: false }]);
          expect<unknown>(await cursors(db)).toEqual(rewound("2026-10-01"));
          // The historical window rolled back whole: no price, no revision, no audit entry.
          expect<unknown>(await transcriptBlank(db)).toEqual([{ blank: true }]);
          expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          await db`DROP TRIGGER synthetic_rollup_abort ON gateway_usage_projects_state`;
          // The retry of the deferred-style range prices the row and rewinds the cursors in its own transaction.
          await db`UPDATE gateway_usage_projects_state SET rolled_through = '2026-10-15', complete = true`;
          await db`UPDATE gateway_usage_tools_state SET rolled_through = '2026-10-15', complete = true`;
          const retry = await backfillNullCosts(db, { from: new Date("2026-10-08T00:00:00Z"), to: new Date("2026-10-15T00:00:00Z"), only: "historical" });
          expect(retry).toMatchObject({ updated: 1, deferred: [], oldest: "2026-10-09T12:00:00.000Z" });
          expect<unknown>(await cursors(db)).toEqual(rewound("2026-10-08"));
          expect<unknown>(await repairCount(db)).toEqual([{ n: 1 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
        });
      });

      test("a failed rewind rolls the historical revision and its prices back, and the retry prices the row once", async () => {
        await withIngestTables(async (db) => {
          await seedCursors(db);
          await transcript(db);
          const initial = await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY historical_key`;
          await abortCursorUpdates(db, "gateway_usage_projects_state");
          await expect(backfillNullCosts(db, window)).rejects.toThrow(/synthetic rollup abort/);
          expect(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g ORDER BY historical_key`).toEqual(initial);
          expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await cursors(db)).toEqual(untouched);
          await db`DROP TRIGGER synthetic_rollup_abort ON gateway_usage_projects_state`;
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1, deferred: [] });
          expect<unknown>(await transcriptBlank(db)).toEqual([{ blank: false }]);
          expect<unknown>(await repairCount(db)).toEqual([{ n: 1 }]);
          expect<unknown>(await cursors(db)).toEqual(rewound("2026-10-08"));
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
        });
      });

      test("the exported rewind still rewinds both cursors on its own", async () => {
        await withIngestTables(async (db) => {
          await seedCursors(db);
          await rewindRollups(db, new Date("2026-10-05T03:00:00Z"));
          expect<unknown>(await cursors(db)).toEqual(rewound("2026-10-04"));
        });
      });
    });

    test("a publisher that holds its lock and a transcript row cannot deadlock a backfill", async () => {
      await withIngestTables(async (db, other) => {
        await insertRow(db, { key: "tr:claude:acct-a:sess-1:0", provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
        await insertRow(db, { app: "synthetic-app", key: null, provider: "claude", identity: "acct-live", model: "claude-sonnet-4-5", input: 1000, cost: null });
        let range: { from: Date; to: Date } | undefined;
        // The publisher order: the lock first, then the rows it republishes. The backfill holds no row lock while it waits, so none can cross.
        await whileHeld(other, async (tx) => {
          await publicationLock(tx);
          await tx`SELECT 1 FROM gateway_usage WHERE historical_key = 'tr:claude:acct-a:sess-1:0' FOR UPDATE`;
        }, async () => {
          const result = await backfillNullCosts(db, window);
          expect(result).toMatchObject({ updated: 1, deferred: [{ reason: "busy", rows: 1 }] });
          range = result.deferred[0];
        });
        expect<unknown>(await db`SELECT identity, est_cost_usd IS NULL AS blank FROM gateway_usage ORDER BY identity`).toEqual([
          { identity: "acct-a", blank: true }, { identity: "acct-live", blank: false },
        ]);
        expect(await backfillNullCosts(db, { from: range!.from, to: range!.to, only: "historical" })).toMatchObject({ updated: 1, deferred: [] });
        expect<unknown>(await db`SELECT est_cost_usd IS NULL AS blank FROM gateway_usage WHERE identity = 'acct-a'`).toEqual([{ blank: false }]);
      });
    });

    test("a row lock held on the repair control also defers the window", async () => {
      await withIngestTables(async (db, other) => {
        await insertRow(db, { key: "tr:claude:acct-a:sess-1:0", provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
        await whileHeld(other, async (tx) => { await tx`SELECT paused FROM gateway_usage_history_repair_control WHERE id = 1 FOR UPDATE`; }, async () => {
          const result = await backfillNullCosts(db, { ...window, lockTimeoutMs: 200 });
          expect(result).toMatchObject({ updated: 0, deferred: [{ reason: "busy", rows: 1 }] });
        });
        expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
        expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1, deferred: [] });
      });
    });

    test("a paused publication defers the window once, keeps it queued, and the store prices it after the pause", async () => {
      await withIngestTables(async (db) => {
        const store = new PgGatewayStore(url!, { sql: db });
        await publishMixedDay(db, store);
        const now = new Date("2026-10-12T00:00:00Z");
        const key = `${SHARE_KEY}:unpriced`;
        await db`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
        try {
          setFetchedChatPriceLookup(lateLookup);
          // The first call reports the deferral. A later call retries the queued range and does not repeat the report.
          expect(await store.backfillCosts({ now, ready: () => true })).toMatchObject({ updated: 0, deferred: 1, pending: 1, failed: false });
          expect(await store.backfillCosts({ now, ready: () => true })).toMatchObject({ updated: 0, deferred: 0, pending: 1, failed: false });
          // A deferred history window must not consume the periodic live scan.
          await insertRow(db, { app: "synthetic-app", key: null, provider: "claude", identity: "acct-live", model: "claude-sonnet-4-5", input: 1000, cost: null });
          expect(await store.backfillCosts({ now, wide: true, ready: () => true })).toMatchObject({ updated: 1, deferred: 0, pending: 1 });
          expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_key = ${key}`).toEqual([{ est_cost_usd: null }]);
          await db`UPDATE gateway_usage_history_repair_control SET paused = false WHERE id = 1`;
          expect(await store.backfillCosts({ now, ready: () => true })).toMatchObject({ updated: 1, deferred: 0, pending: 0, failed: false });
          expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_key = ${key}`).toEqual([{ est_cost_usd: 6 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          expect(await store.backfillCosts({ now, ready: () => true })).toMatchObject({ updated: 0, pending: 0 });
        } finally {
          setFetchedChatPriceLookup(undefined);
        }
      });
    });

    describe("transcript rows", () => {
      const trKey = (n: number, provider = "claude", identity = "acct-a") => `tr:${provider}:${identity}:sess-1:${n}`;
      const trRows = (db: SQL) => db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g WHERE historical_key LIKE 'tr:%' ORDER BY historical_key`;

      test("Bedrock holds matching Codex evidence and aliases without holding another account or a distant day", async () => {
        await withIngestTables(async db => {
          await insertRow(db, { key: "hh:daily:bedrock:fixture:2026-10-09:", provider: "bedrock", identity: "fixture", model: "fixture", cost: 5 });
          await db`INSERT INTO gateway_usage_archive_proof_publication (id, names) VALUES (1, ARRAY['fixture', 'alias'])`;
          for (const [i, identity] of ["fixture", "alias", "other", "alias"].entries()) {
            await insertRow(db, { key: trKey(i, "codex", identity), provider: "codex", identity, model: "gpt-5", cost: null,
              ts: i === 3 ? "2026-10-13T12:00:00Z" : undefined });
          }
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 2, held: 2 });
          expect<unknown>(await db`SELECT identity FROM gateway_usage WHERE est_cost_usd IS NULL ORDER BY identity`).toEqual([{ identity: "alias" }, { identity: "fixture" }]);
        });
      });

      test("a serialisation failure defers historical prices while later live windows advance", async () => {
        await withIngestTables(async db => {
          await insertRow(db, { key: trKey(0), provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", cost: null });
          await insertRow(db, { key: null, app: "fixture", provider: "claude", identity: "acct-b", model: "claude-sonnet-4-5", cost: null, ts: "2026-10-12T12:00:00Z" });
          await db.unsafe(`CREATE FUNCTION refuse_price() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'fixture retry' USING ERRCODE = '40001'; END; $$;
            CREATE TRIGGER refuse_price BEFORE UPDATE ON gateway_usage FOR EACH ROW
            WHEN (OLD.historical_key IS NOT NULL) EXECUTE FUNCTION refuse_price()`);
          const opts = { from: new Date("2026-10-09T00:00:00Z"), to: new Date("2026-10-15T00:00:00Z"), chunkDays: 3 };
          const result = await backfillNullCosts(db, opts);
          expect(result.updated).toBe(1);
          expect(result.deferred[0]).toMatchObject({ reason: "retryable", rows: 1 });
          expect(await repairCount(db)).toEqual([{ n: 0 }]);
          await db.unsafe("DROP TRIGGER refuse_price ON gateway_usage");
          expect(await backfillNullCosts(db, { ...opts, only: "historical" })).toMatchObject({ updated: 1, deferred: [] });
        });
      });

      for (const recoverFirst of [true, false]) test(`transcript cost rollback keeps the project recovered ${recoverFirst ? "before" : "after"} pricing`, async () => {
        await withIngestTables(async db => {
          const row = { ...codexAliasEvidence(100, null), model: "gpt-5", estCostUsd: null };
          await db.begin(async tx => {
            await authoriseHistoricalWriter(tx);
            await insertEventsInTx(tx, [row]);
          });
          await db`INSERT INTO ais_session_file (node, root, rel_path, kind, origin, identity, session_ref, cwd, head_sha256)
            VALUES ('node-fixture', '/srv/fixture-root', 'fixture-session.jsonl', 'codex', 'fixture', ${archiveAlias}, ${proofSession},
              '/srv/repositories/fixture-org/fixture-repo', 'fixture-head')`;
          const recover = async () => expect((await recoverHistoricalProjects(db, { now: new Date(`${bedrockDay}T12:00:00Z`) })).rowsRecovered).toBe(1);
          if (recoverFirst) await recover();
          expect(await backfillNullCosts(db, window)).toMatchObject({ updated: 1, held: 0 });
          if (!recoverFirst) await recover();
          const read = () => db`SELECT project, session_key, input_tokens::int AS tokens, est_cost_usd FROM gateway_usage`;
          const [priced] = await read();
          expect(priced.est_cost_usd).toBeGreaterThan(0);
          expect(priced).toMatchObject({ project: archiveProject, session_key: proofSession, tokens: 100 });
          expect(await rollbackHistoricalRepair(db)).not.toBeNull();
          expect(await read()).toEqual([{ ...priced, est_cost_usd: null }]);
          expect(await manualEdits(db)).toEqual([{ n: 1 }]);
        });
      });

      test("an uncovered row is priced in a recorded revision that a rollback reverses", async () => {
        await withIngestTables(async (db) => {
          await insertRow(db, { key: trKey(0), provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
          await insertRow(db, { key: trKey(1, "kimi"), provider: "kimi", identity: "acct-a", model: "claude-sonnet-4-5", cost: 3, ts: "2026-10-12T12:00:00Z" });
          const initial = await trRows(db);
          expect(await backfillNullCosts(db, { ...window, reprice: true })).toMatchObject({ updated: 1, repriced: 1, held: 0, deferred: [] });
          expect<unknown>(await db`SELECT est_cost_usd IS NULL AS blank FROM gateway_usage WHERE historical_key = ${trKey(0)}`).toEqual([{ blank: false }]);
          // A transcript cost change is a repair, never an operator edit that blocks a publication or poisons a rollback.
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage_historical_audit a JOIN gateway_usage_history_repairs r ON r.id = a.repair_id
            WHERE a.table_name = 'gateway_usage' AND a.operation = 'UPDATE' AND a.historical_key LIKE 'tr:%'`).toEqual([{ n: 2 }]);
          expect(await trRows(db)).not.toEqual(initial);
          expect(await rollbackHistoricalRepair(db)).not.toBeNull();
          expect(await trRows(db)).toEqual(initial);
        });
      });

      test("a row that an active projection of its provider covers keeps its cost, so the host cost is not counted twice", async () => {
        await withIngestTables(async (db) => {
          await insertRow(db, { key: "hh:models:kimi:acct-a:2026-10-09:kimi-for-coding", provider: "kimi", identity: "acct-a", model: "kimi-for-coding", cost: 7 });
          await insertRow(db, { key: trKey(0, "kimi"), provider: "kimi", identity: "acct-a", model: "kimi-for-coding", input: 1000, cost: null });
          // The pool identity of a provider is deducted from any projection of that provider.
          await insertRow(db, { key: trKey(1, "kimi", "swap"), provider: "kimi", identity: "swap", model: "claude-sonnet-4-5", cost: 3, ts: "2026-10-10T08:00:00Z" });
          const initial = await costs(db);
          const total = async () => (await db`SELECT sum(coalesce(est_cost_usd, 0))::float8 AS total FROM gateway_usage WHERE historical_active`)[0].total;
          const before = await total();
          const result = await backfillNullCosts(db, { ...window, reprice: true });
          expect(result).toMatchObject({ updated: 0, repriced: 0, held: 2, deferred: [] });
          expect<unknown>(await costs(db)).toEqual(initial);
          expect(await total()).toBe(before);
          expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          // Another provider's projection does not hold a row. A model projection of the same account holds it whatever the date
          // (its span can reach weeks from the stored day), so the row nine days later stays held too.
          await insertRow(db, { key: trKey(2), provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
          await insertRow(db, { key: trKey(3, "kimi"), provider: "kimi", identity: "acct-a", model: "kimi-for-coding", input: 1000, cost: null, ts: "2026-10-18T12:00:00Z" });
          expect(await backfillNullCosts(db, { from: window.from, to: window.to, chunkDays: 30, reprice: true }))
            .toMatchObject({ updated: 1, held: 3 });
        });
      });

      describe("what an active projection covers", () => {
        const wide = { from: window.from, to: window.to, chunkDays: 30, reprice: true };
        const hh = (kind: "daily" | "models", provider: GatewayProvider, identity: string, day: string, model: string) => ({
          key: `hh:${kind}:${provider}:${identity}:${day}:${model}`, provider, identity, model, cost: 7, ts: `${day}T12:00:00Z`,
        });
        const nullTr = (n: number, provider: GatewayProvider, identity: string, ts: string, model = "claude-sonnet-4-5") =>
          ({ key: trKey(n, provider, identity), provider, identity, model, input: 1000, cost: null as number | null, ts });
        const blank = async (db: SQL) =>
          (await db`SELECT historical_key FROM gateway_usage WHERE historical_key LIKE 'tr:%' AND est_cost_usd IS NULL ORDER BY historical_key`).map((r: { historical_key: string }) => r.historical_key);

        test("a model projection of the same account holds a row weeks away from its stored day, and the ledger stays unchanged", async () => {
          await withIngestTables(async (db) => {
            // The projection sits in August, outside the window. Its span, spread by the publisher, can still reach October.
            await insertRow(db, hh("models", "claude", "acct-a", "2026-08-01", "claude-sonnet-4-5"));
            await insertRow(db, nullTr(0, "claude", "acct-a", "2026-10-02T00:00:00Z"));
            await insertRow(db, nullTr(1, "claude", "acct-a", "2026-10-19T23:59:59Z"));
            const initial = await costs(db);
            expect(await backfillNullCosts(db, wide)).toMatchObject({ updated: 0, repriced: 0, held: 2, deferred: [] });
            expect<unknown>(await costs(db)).toEqual(initial);
            expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
            expect<unknown>(await manualEdits(db)).toEqual([{ n: 0 }]);
          });
        });

        test("another account of the same provider never holds a named account, and another provider never holds a row", async () => {
          await withIngestTables(async (db) => {
            await insertRow(db, hh("models", "claude", "acct-a", "2026-10-09", "claude-sonnet-4-5"));
            await insertRow(db, hh("daily", "claude", "acct-a", "2026-10-09", "claude-sonnet-4-5"));
            await insertRow(db, nullTr(0, "claude", "acct-b", "2026-10-09T12:00:00Z"));
            await insertRow(db, nullTr(1, "claude", "acct-b", "2026-10-09T12:30:00Z"));
            await insertRow(db, nullTr(2, "kimi", "acct-a", "2026-10-09T12:00:00Z", "kimi-for-coding"));
            // A name that merely contains a pool word is a named account, not a shared identity.
            await insertRow(db, nullTr(3, "claude", "pool-party", "2026-10-09T12:00:00Z"));
            expect(await backfillNullCosts(db, wide)).toMatchObject({ updated: 4, held: 0, deferred: [] });
            expect(await blank(db)).toEqual([]);
          });
        });

        test("a daily projection holds a row of its account within 26 hours, whatever the zone, and no row beyond that", async () => {
          await withIngestTables(async (db) => {
            // The projection of local day 10-10 is stamped 10-10 12:00 UTC. UTC+14 starts that day at 10-09 10:00 UTC, UTC-12 ends it at 10-11 12:00 UTC.
            await insertRow(db, hh("daily", "claude", "acct-a", "2026-10-10", "claude-sonnet-4-5"));
            await insertRow(db, nullTr(0, "claude", "acct-a", "2026-10-09T10:00:00Z"));
            await insertRow(db, nullTr(1, "claude", "acct-a", "2026-10-11T14:00:00Z"));
            await insertRow(db, nullTr(2, "claude", "acct-a", "2026-10-10T12:00:00Z"));
            await insertRow(db, nullTr(3, "claude", "acct-a", "2026-10-09T09:59:59Z"));
            await insertRow(db, nullTr(4, "claude", "acct-a", "2026-10-11T14:00:01Z"));
            await insertRow(db, nullTr(5, "claude", "acct-a", "2026-10-15T12:00:00Z"));
            const result = await backfillNullCosts(db, wide);
            expect(result).toMatchObject({ updated: 3, held: 3, deferred: [] });
            expect(await blank(db)).toEqual([trKey(0), trKey(1), trKey(2)]);
          });
        });

        test("a shared or pool identity is held by a projection of ANY account of its provider, in any spelling", async () => {
          await withIngestTables(async (db) => {
            await insertRow(db, hh("daily", "claude", "acct-b", "2026-10-10", "claude-sonnet-4-5"));
            await insertRow(db, hh("models", "kimi", "acct-b", "2026-08-01", "kimi-for-coding"));
            await insertRow(db, nullTr(0, "claude", "swap", "2026-10-10T20:00:00Z"));
            await insertRow(db, nullTr(1, "claude", "team-pool", "2026-10-09T10:00:00Z"));
            await insertRow(db, nullTr(2, "claude", " Default ", "2026-10-11T14:00:00Z"));
            await insertRow(db, nullTr(3, "claude", "SHARED", "2026-10-10T12:00:00Z"));
            // The model projection reaches any date of its provider, so a pool row of kimi is held weeks later.
            await insertRow(db, nullTr(4, "kimi", "pool", "2026-10-18T12:00:00Z", "kimi-for-coding"));
            // A pool row of claude outside every daily window, and a pool row of a provider with no projection, are free.
            await insertRow(db, nullTr(5, "claude", "swap", "2026-10-15T12:00:00Z"));
            await insertRow(db, nullTr(6, "codex", "swap", "2026-10-10T12:00:00Z", "gpt-5"));
            const result = await backfillNullCosts(db, wide);
            expect(result).toMatchObject({ updated: 2, held: 5, deferred: [] });
            expect(await blank(db)).toEqual([trKey(0, "claude", "swap"), trKey(1, "claude", "team-pool"), trKey(2, "claude", " Default "), trKey(3, "claude", "SHARED"), trKey(4, "kimi", "pool")].sort());
          });
        });

        test("a shared identity that has its own projection is held by it, and its rows never reprice another account", async () => {
          await withIngestTables(async (db) => {
            await insertRow(db, hh("models", "claude", "swap", "2026-08-01", "claude-sonnet-4-5"));
            await insertRow(db, nullTr(0, "claude", "swap", "2026-10-09T12:00:00Z"));
            await insertRow(db, nullTr(1, "claude", "acct-a", "2026-10-09T12:00:00Z"));
            expect(await backfillNullCosts(db, wide)).toMatchObject({ updated: 1, held: 1 });
            expect(await blank(db)).toEqual([trKey(0, "claude", "swap")]);
          });
        });
      });

      test("an operator-edited transcript row stays as it is", async () => {
        await withIngestTables(async (db) => {
          await insertRow(db, { key: trKey(0), provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
          await db`UPDATE gateway_usage SET est_cost_usd = 4 WHERE historical_key = ${trKey(0)}`;
          await db`UPDATE gateway_usage SET est_cost_usd = NULL WHERE historical_key = ${trKey(0)}`;
          expect(await backfillNullCosts(db, { ...window, reprice: true })).toMatchObject({ updated: 0, held: 1, deferred: [] });
          expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_key = ${trKey(0)}`).toEqual([{ est_cost_usd: null }]);
          expect<unknown>(await repairCount(db)).toEqual([{ n: 0 }]);
          expect<unknown>(await manualEdits(db)).toEqual([{ n: 2 }]);
        });
      });

      test("a later operator edit makes the rollback refuse and leaves the ledger as edited", async () => {
        await withIngestTables(async (db) => {
          await insertRow(db, { key: trKey(0), provider: "claude", identity: "acct-a", model: "claude-sonnet-4-5", input: 1000, cost: null });
          await backfillNullCosts(db, window);
          await db`UPDATE gateway_usage SET est_cost_usd = 77 WHERE historical_key = ${trKey(0)}`;
          const edited = await trRows(db);
          await expect(rollbackHistoricalRepair(db)).rejects.toThrow("conflicts with a later ledger edit");
          expect(await trRows(db)).toEqual(edited);
        });
      });
    });
  });

}
