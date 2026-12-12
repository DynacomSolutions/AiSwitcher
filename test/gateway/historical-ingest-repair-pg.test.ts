import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import {
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
  type HistoricalIngestOptions,
} from "../../src/gateway/historical-ingest-pg.ts";
import { PROJECTS_ROLLUP_INSERT_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import { classifyTranscript } from "../../src/gateway/transcripts/classify.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { sealPart } from "../../src/gateway/transcripts/seal.ts";
import { TRANSCRIPT_METADATA_VERSION } from "../../src/gateway/transcripts/shipper.ts";
import { FakeObjects, makeKeys, sha } from "./sessions-enrich-kit.ts";
import { rollbackHistoricalRepair } from "../../src/gateway/historical-ledger-pg.ts";
import { type UsageHistoryRow } from "../../src/gateway/types.ts";
import { migrate, PgGatewayStore } from "../../src/gateway/pg-store.ts";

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
  async function withIngestTables(runTest: (db: SQL) => Promise<void>): Promise<void> {
    await migrate(url!);
    const db = new SQL(url!, { max: 1 });
    try {
      const tables = [
        "gateway_apps", "gateway_usage", "gateway_usage_history", "gateway_usage_projects_state", "gateway_usage_projects_daily",
        "gateway_usage_historical_history_state", "gateway_usage_historical_file_state", "gateway_usage_historical_session_state",
        "gateway_usage_history_repairs", "gateway_usage_history_repair_control", "gateway_usage_historical_audit",
        "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows",
        "ais_transcript_file", "ais_transcript_part", "ais_session_file", "ais_session_part",
      ];
      const triggers = (await db`
        SELECT c.relname AS table_name, pg_get_triggerdef(t.oid) AS ddl
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${tables}::text[]) AND NOT t.tgisinternal
          AND t.tgname LIKE 'gateway_usage_%'`) as Array<{ table_name: string; ddl: string }>;
      for (const table of tables) await db.unsafe(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
      for (const t of triggers) {
        await db.unsafe(t.ddl.replace(new RegExp(` ON (?:public\\.)?${t.table_name} `, "u"), ` ON pg_temp.${t.table_name} `));
      }
      await db`SET TIME ZONE 'UTC'`;
      await db`INSERT INTO gateway_usage_history_repair_control (id) VALUES (1)`;
      await runTest(db);
    } finally {
      await db.close();
    }
  }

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
      await db.begin((tx) => insertEventsInTx(tx as unknown as SQL, [
        ...identities.map((identity) => ({
          ...event(ts, `hh:bedrock:${identity}:2026-10-09:p:${project}`, project),
          provider: "bedrock" as const, identity, inputTokens: 100, outputTokens: 0, estCostUsd: 5, sessionKey: null,
        })),
        {
          ...event(ts, "tr:codex:bedrock-evidence", project),
          provider: "codex", identity: identities[0]!, inputTokens: 100, outputTokens: 0, estCostUsd: 0,
        },
        { ...event(ts, "tr:unrelated", null), identity: "unrelated-fixture" },
      ]));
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
      await db.unsafe(PROJECTS_ROLLUP_INSERT_SQL, ["UTC", "2026-10-09", "2026-10-10", 200, "[]", "[]"]);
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
      await db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, reasoning_tokens, est_cost_usd, status, http_status, latency_ms, streamed,
          client, route_kind, requested_model)
        VALUES ('2026-10-09T12:00:00Z', 'historical-ingest', 'bedrock', 'synthetic-ledger', ${key},
          100, 20, 30, 40, 9007199254740993, NULL, 'ok', 200, 0, false, 'host-history', 'model', 'synthetic-model')`;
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

      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "2" });
      expect<unknown>(await db`SELECT est_cost_usd FROM gateway_usage WHERE historical_active`).toEqual([{ est_cost_usd: 1.125 }]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
      expect(await rollbackHistoricalRepair(db)).toMatchObject({ revision: "1" });
      expect<unknown>(await db`SELECT to_jsonb(g)::text AS row FROM gateway_usage g`).toEqual([{ row: initial }]);
      expect(await store.usageHistory({ generation: raw.generation })).toMatchObject([corrected]);
    });
  });

  test("empty, partial and failed repairs preserve earlier projections and operator edits", async () => {
    await withIngestTables(async (db) => {
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot();
      const otherDay = { ...raw, day: "2026-10-10" };
      const latest = { ...raw, generation: "2026-10-13T00:00:00.000Z", estCostUsd: 7 };
      const readActive = () => db`SELECT historical_key, project, est_cost_usd FROM gateway_usage WHERE historical_active ORDER BY ts`;

      await db`INSERT INTO gateway_usage (ts, app, provider, identity, historical_key, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status, latency_ms, streamed, client, route_kind)
        VALUES ('2026-10-10T12:00:00Z', 'historical-ingest', 'bedrock', 'synthetic-ledger', 'hh:daily:bedrock:synthetic-ledger:2026-10-10:',
          120, 31, 24, 17, 1.125, 'ok', 200, 0, false, 'host-history', 'model')`;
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

  test("both archive paths normalise one Codex session to identical ledger keys and deduct it once", async () => {
    await withIngestTables(async (db) => {
      const { identity: ageIdentity, recipient } = await makeKeys();
      const objects = new FakeObjects();
      const identity = "synthetic-codex";
      const relative = `codex/${identity}/archived_sessions/rollout-synthetic.jsonl`;
      const ref = classifyTranscript(relative)!;
      expect(ref).toMatchObject({ identity, sessionId: "rollout-synthetic", projectKey: "_" });
      const count = (timestamp: string | number) => ({
        timestamp, type: "event_msg",
        payload: { type: "token_count", info: {
          last_token_usage: { input_tokens: 130, cached_input_tokens: 20, cache_write_input_tokens: 10, output_tokens: 20 },
          total_token_usage: { input_tokens: 130, cached_input_tokens: 20, output_tokens: 20 },
        } },
      });
      const plain = Buffer.from([
        { type: "session_meta", payload: { cwd: "/srv/repositories/.worktrees/Acme-Org/task/Acme-App/src" } },
        { type: "turn_context", payload: { model: "gpt-5.2-codex" } },
        count("2026-10-09T23:00:00+07:00"),
        count(Date.parse("2026-10-09T16:00:00Z") / 1000),
      ].map((line) => JSON.stringify(line)).join("\n"));
      const { stored, storedSha256 } = await sealPart(plain, recipient);
      const checksum = sha(plain);
      objects.objects.set("synthetic-shared-part", stored);

      const [transcript] = await db`INSERT INTO ais_transcript_file
        (node, tool, identity, project_key, session_id, rel_path, shipped_bytes, metadata_version)
        VALUES ('fixture-node', 'codex', ${identity}, '_', ${ref.sessionId}, ${relative}, ${plain.length}, ${TRANSCRIPT_METADATA_VERSION})
        RETURNING id`;
      const [session] = await db`INSERT INTO ais_session_file
        (node, root, rel_path, kind, origin, session_ref, committed_bytes, head_sha256)
        VALUES ('fixture-node', 'fixture-root', ${relative}, 'codex', 'fixture', ${ref.sessionId}, ${plain.length}, ${checksum})
        RETURNING id`;
      await db`INSERT INTO ais_transcript_part
        (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, sha256, tail_sha256, tail_len, object_key, encrypted, stored_sha256)
        VALUES (${transcript!.id}, 0, ${plain.length}, ${plain.length}, ${stored.length}, 4, ${checksum}, ${checksum},
          ${plain.length}, 'synthetic-shared-part', true, ${storedSha256})`;
      await db`INSERT INTO ais_session_part
        (file_id, start_offset, end_offset, plain_bytes, object_bytes, lines, plain_sha256, object_key)
        VALUES (${session!.id}, 0, ${plain.length}, ${plain.length}, ${stored.length}, 4, ${checksum}, 'synthetic-shared-part')`;

      expect((await ingestHistoricalUsageBatch(db, { sessionsArchive: { ageIdentity, parts: objects } })).eventsInserted).toBe(1);
      const read = () => db`SELECT ts, historical_key, provider, identity, session_key, model, project,
        input_tokens::int, output_tokens::int, cache_read_tokens::int, cache_write_tokens::int, est_cost_usd
        FROM gateway_usage WHERE historical_key LIKE 'tr:%'`;
      const first = await read();
      expect(first).toHaveLength(1);
      expect(new Date(first[0]!.ts).toISOString()).toBe("2026-10-09T16:00:00.000Z");
      expect(first[0]).toMatchObject({
        historical_key: `tr:codex:${identity}:${ref.sessionId}:0`,
        provider: "codex", identity, session_key: ref.sessionId, model: "gpt-5.2-codex", project: "acme-org/acme-app",
        input_tokens: 100, output_tokens: 20, cache_read_tokens: 20, cache_write_tokens: 10, est_cost_usd: 0.000476,
      });
      const store = new PgGatewayStore(url!, { sql: db });
      const raw = snapshot({ provider: "openai", identity, inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 20, cacheWriteTokens: 10, estCostUsd: first[0]!.est_cost_usd });
      await store.upsertUsageHistory([raw, { ...raw, provider: "codex" }]);
      expect((await ingestHistoricalUsageBatch(db, { archive: { ageIdentity, objects: { get: (key) => objects.read(key) } } })))
        .toMatchObject({ eventsInserted: 0, historyEventsInserted: 0 });
      expect(JSON.stringify(await read())).toBe(JSON.stringify(first));
      expect(objects.reads).toEqual(["synthetic-shared-part", "synthetic-shared-part"]);
      expect<unknown>(await db`SELECT count(*)::int AS n FROM gateway_usage WHERE historical_active`).toEqual([{ n: 1 }]);
      expect(await store.usageHistory()).toHaveLength(2);
    });
  });

  for (const [archiveKind, legacy] of [["transcript", false], ["session", false], ["transcript", true], ["session", true]] as const) {
    test(`${archiveKind} archive counts oversized UTF-8 records and retries exactly once${legacy ? " (legacy done row, limit 0)" : ""}`, async () => {
      await withIngestTables(async (db) => {
        const { identity: ageIdentity, recipient } = await makeKeys();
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
              VALUES ('fixture-node', 'codex', 'fixtures-account', '_', ${session}, 'session.jsonl', ${total.length}, ${TRANSCRIPT_METADATA_VERSION})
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
        await db.begin((tx) => insertEventsInTx(tx as unknown as SQL, [{
          ...event("2026-10-09T12:00:01.000Z", `tr:codex:fixtures-account:${session}:0`, null),
          provider: "codex", identity: "fixtures-account", inputTokens: 100, model: "gpt-5.2-codex",
          outputTokens: 0, sessionKey: session, client: "codex",
        }]));
        const exactCap = Buffer.byteLength(oversized);
        expect(await runBatch(exactCap)).toMatchObject({ filesProcessed: 1, eventsInserted: 3, behind: false });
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
      const opts = { loadBedrockIdentities: async () => { loads += 1; return registry as never; } };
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
}
