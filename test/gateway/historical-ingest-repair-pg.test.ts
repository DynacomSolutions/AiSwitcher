import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import {
  ARCHIVED_PROJECT_METADATA_VERSION,
  backfillTranscriptDetectedProjects,
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
  type HistoricalIngestOptions,
} from "../../src/gateway/historical-ingest-pg.ts";
import { PROJECT_RECOVERY_VERSION, recoverHistoricalProjects } from "../../src/gateway/project-recovery-pg.ts";
import { readProjectsDiagnostics } from "../../src/gateway/projects-diagnostics-pg.ts";
import { sealPart } from "../../src/gateway/transcripts/seal.ts";
import { TRANSCRIPT_METADATA_VERSION } from "../../src/gateway/transcripts/shipper.ts";
import { FakeObjects, makeKeys, sha } from "./sessions-enrich-kit.ts";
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

  // Keep the reconcile and archive candidate scans isolated from other database tests.
  async function withIngestTables(runTest: (db: SQL) => Promise<void>): Promise<void> {
    await migrate(url!);
    const db = new SQL(url!, { max: 1 });
    try {
      for (const table of [
        "gateway_apps", "gateway_usage", "gateway_usage_history", "gateway_usage_projects_state", "gateway_usage_projects_daily",
        "gateway_usage_historical_history_state", "gateway_usage_historical_file_state", "gateway_usage_historical_session_state",
        "ais_transcript_file", "ais_transcript_part", "ais_session_file", "ais_session_part", "ais_session_path",
        "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows",
        "gateway_usage_project_recovery_days", "gateway_usage_project_recovery_stats",
      ]) {
        await db.unsafe(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
      }
      await runTest(db);
    } finally {
      await db.close();
    }
  }

  test("reconcile version 11 replaces wrongly attributed Bedrock slices and preserves the ledger totals", async () => {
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
          provider: "bedrock" as const, identity, inputTokens: 100, outputTokens: 0, estCostUsd: 5,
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
        FROM gateway_usage GROUP BY provider, identity ORDER BY provider, identity`;
      const before = await totals();
      const unrelated = await db`SELECT * FROM gateway_usage WHERE provider <> 'bedrock' ORDER BY historical_key`;
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(2);
      expect(await totals()).toEqual(before);
      const assigned = await db`SELECT identity, project FROM gateway_usage WHERE provider = 'bedrock' ORDER BY identity`;
      expect(assigned).toEqual([
        { identity: identities[0], project }, { identity: identities[1], project: null },
      ]);
      expect(await db`SELECT * FROM gateway_usage WHERE provider <> 'bedrock' ORDER BY historical_key`).toEqual(unrelated);
      expect((await db`SELECT reconcile_version FROM gateway_usage_historical_history_state`) as unknown).toEqual([
        { reconcile_version: HISTORICAL_HISTORY_RECONCILE_VERSION },
      ]);
      expect((await db`SELECT rolled_through::text, complete FROM gateway_usage_projects_state`) as unknown).toEqual([
        { rolled_through: "2026-10-09", complete: false },
      ]);
      expect((await ingestHistoricalUsageBatch(db)).historyEventsInserted).toBe(0);
    });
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
        await tx`SELECT set_config('ais.history_writer', ${String(HISTORICAL_HISTORY_RECONCILE_VERSION)}, true)`;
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
        await db.begin((tx) => insertEventsInTx(tx, [
          { ...event(ts, key(0), null, 100 + i, 0.125), identity: fixture, sessionKey: session },
          { ...event(ts, key(1), manual, 200 + i, 0.25), identity: fixture, sessionKey: session },
        ]));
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
