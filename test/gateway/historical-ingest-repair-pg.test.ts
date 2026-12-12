import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import {
  bedrockRegistryFingerprint,
  HISTORICAL_HISTORY_RECONCILE_VERSION,
  ingestHistoricalUsageBatch,
  insertEventsInTx,
  readHistoricalBedrockIdentities,
  type HistoricalIngestOptions,
} from "../../src/gateway/historical-ingest-pg.ts";
import type { HomeFileRow } from "../../src/gateway/home-store.ts";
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
  async function withIngestTables(runTest: (db: SQL, other: SQL) => Promise<void>): Promise<void> {
    await migrate(url!);
    const schema = `historical_repair_${crypto.randomUUID().replaceAll("-", "")}`;
    const db = new SQL(url!, { max: 1 });
    const other = new SQL(url!, { max: 1 });
    try {
      await db`CREATE SCHEMA ${db(schema)}`;
      await db`SET search_path = ${db(schema)}, public`;
      await other`SET search_path = ${other(schema)}, public`;
      for (const table of [
        "gateway_apps", "gateway_usage", "gateway_usage_history", "gateway_usage_projects_state", "gateway_usage_projects_daily",
        "gateway_usage_historical_history_state", "gateway_usage_historical_file_state", "gateway_usage_historical_session_state",
        "ais_transcript_file", "ais_transcript_part", "ais_session_file", "ais_session_part",
      ]) {
        await db`CREATE TABLE ${db(table)} (LIKE public.${db(table)} INCLUDING ALL)`;
      }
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

  const bedrockDay = "2026-10-09";
  const historyIdentity = "legacy-fixture";
  const archiveAlias = "archive-fixture";
  const archiveProject = "fixture-org/fixture-repo";
  const addBedrockSnapshot = (db: SQL, generation: string) => db`
    INSERT INTO gateway_usage_history (source, generation, provider, identity, day, input_tokens, est_cost_usd, zone)
    VALUES ('host-snapshot-daily', ${generation}, ' AWS-BEDROCK ', ${historyIdentity}, ${bedrockDay}, 100, 5, 'UTC')`;
  const addCodexAliasEvidence = (db: SQL) => db.begin((tx) => insertEventsInTx(tx as unknown as SQL, [{
    ...event(`${bedrockDay}T08:00:00.000Z`, "tr:codex:archive-fixture:fixture-session:0", archiveProject, 100, 0),
    provider: "codex", identity: archiveAlias, outputTokens: 0, client: "codex",
  }]));
  const bedrockRows = (db: SQL) => db`
    SELECT historical_key, project, input_tokens, est_cost_usd FROM gateway_usage
    WHERE provider = 'bedrock' ORDER BY historical_key`;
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
    await withIngestTables(async (db) => {
      await addBedrockSnapshot(db, "2026-10-12T00:00:00.000Z");
      await addCodexAliasEvidence(db);

      const bedrock = registryFile("Bedrock", "other-bedrock-fixture", [archiveAlias]);
      const codex = registryFile("Codex", historyIdentity, [archiveAlias]);
      const runWorker = (listed: HomeFileRow[], readable = listed) => ingestHistoricalUsageBatch(db, {
        loadBedrockIdentities: () => readTestRegistries(listed, readable),
      });
      expect((await runWorker([])).historyEventsInserted).toBe(1);
      expect((await runWorker([])).historyEventsInserted).toBe(0);
      // Without both registries, any change to the v1 effective aliases is ambiguous.
      expect((await runWorker([bedrock])).historyEventsInserted).toBe(1);
      await db`UPDATE gateway_usage_historical_history_state
        SET bedrock_registry_fingerprint = ${bedrockRegistryFingerprint([{ name: "other-bedrock-fixture", aliases: [archiveAlias] }])}`;
      const legacyWatermark = await watermark(db);
      await expect(runWorker([codex])).rejects.toThrow("could not verify the legacy Bedrock alias evidence");
      expect(await watermark(db)).toEqual(legacyWatermark);

      // The collision blocks the legacy alias, so the effective set is empty even with both registries present.
      expect((await runWorker([bedrock, codex])).historyEventsInserted).toBe(1);
      const publishedRows = await bedrockRows(db);
      await db`UPDATE gateway_usage_historical_history_state SET bedrock_registry_fingerprint = ${bedrockRegistryFingerprint([])}`;
      const legacyConflictState = await watermark(db);
      await expect(runWorker([codex])).rejects.toThrow("could not verify the legacy Bedrock alias evidence");
      expect(await bedrockRows(db)).toEqual(publishedRows);
      expect(await watermark(db)).toEqual(legacyConflictState);
      expect((await runWorker([bedrock, codex])).historyEventsInserted).toBe(1);
      const publishedWatermark = await watermark(db);
      expect(publishedRows).toHaveLength(1);
      expect(publishedRows[0]?.project).toBeNull();
      expect(publishedWatermark[0]?.bedrock_registry_fingerprint).toBe(bedrockRegistryFingerprint([], ["Bedrock", "Codex"]));
      await expect(runWorker([codex])).rejects.toThrow("previously seen Bedrock");
      await addBedrockSnapshot(db, "2026-10-13T00:00:00.000Z");
      await expect(runWorker([bedrock])).rejects.toThrow("previously seen Codex");
      await expect(runWorker([bedrock, codex], [codex])).rejects.toThrow("could not read the Bedrock");
      await expect(runWorker([{ ...bedrock, content: Buffer.from("{") }, codex])).rejects.toThrow("Bedrock identity registry is invalid");
      expect(await bedrockRows(db)).toEqual(publishedRows);
      expect(await watermark(db)).toEqual(publishedWatermark);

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
        expect((await runWorker(codexOnly)).historyEventsInserted).toBe(1);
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

  test("a paused worker retries after another worker publishes conflicting aliases from the same registries", async () => {
    await withIngestTables(async (db, other) => {
      await addBedrockSnapshot(db, "2026-10-12T00:00:00.000Z");
      await addCodexAliasEvidence(db);
      const registries = ["Bedrock", "Codex"] as const;
      const codex = registryFile("Codex", historyIdentity, [archiveAlias]);
      const clean = () => readTestRegistries([registryFile("Bedrock"), codex]);
      const conflict = () => readTestRegistries([registryFile("Bedrock", "other-bedrock-fixture", [archiveAlias]), codex]);
      const initial = () => readTestRegistries([registryFile("Bedrock"),
        registryFile("Codex", historyIdentity, [archiveAlias, "extra-fixture"])]);
      expect((await ingestHistoricalUsageBatch(db, { loadBedrockIdentities: initial })).historyEventsInserted).toBe(1);
      expect((await bedrockRows(db))[0]?.project).toBe(archiveProject);

      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const stale = ingestHistoricalUsageBatch(db, {
        loadBedrockIdentities: async () => {
          entered.resolve();
          await resume.promise;
          return clean();
        },
      });
      try {
        await Promise.race([entered.promise, stale.then(() => { throw new Error("worker did not prepare alias evidence"); })]);
        expect((await ingestHistoricalUsageBatch(other, { loadBedrockIdentities: conflict })).historyEventsInserted).toBe(1);
        const conflictState = await watermark(other);
        const conflictRows = await bedrockRows(other);
        expect(conflictState[0]?.bedrock_registry_fingerprint).toBe(bedrockRegistryFingerprint([], registries));
        expect(conflictRows[0]?.project).toBeNull();

        resume.resolve();
        expect(await stale).toMatchObject({ skipped: true, behind: true, historyEventsInserted: 0 });
        expect(await watermark(db)).toEqual(conflictState);
        expect(await bedrockRows(db)).toEqual(conflictRows);
        expect(await ingestHistoricalUsageBatch(db, { loadBedrockIdentities: conflict }))
          .toMatchObject({ skipped: false, behind: false, historyEventsInserted: 0 });
      } finally {
        resume.resolve();
        await stale;
      }
    });
  });

}
