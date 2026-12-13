import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { extractHistoricalTranscriptEvents } from "../../src/gateway/historical-ingest.ts";
import { classifyTranscript } from "../../src/gateway/transcripts/classify.ts";
import { loadProjectKnowledge } from "../../src/gateway/project-knowledge-pg.ts";
import { readProjectsDaily, rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";
import { migrate } from "../../src/gateway/pg-store.ts";
import {
  PROJECT_RECOVERY_VERSION, previewNestedClaude, readClaudeFolderDiagnostics, readProjectRecoveryDiagnostics, recoverHistoricalProjects, rollbackRecoveredProjects,
} from "../../src/gateway/project-recovery-pg.ts";
import ownershipMigration from "../../src/gateway/migrations/0076_project_recovery_ownership.sql" with { type: "text" };
import protocolMigration from "../../src/gateway/migrations/0078_project_recovery_protocol.sql" with { type: "text" };
import spendRewindMigration from "../../src/gateway/migrations/0079_project_recovery_spend_rewind.sql" with { type: "text" };
import { legacyApply, legacyCleanup, legacyRevise, legacyRollback } from "./fixtures/project-recovery-v2.ts";

/** All data is synthetic. The tables are shadowed by temp tables, so the shared test database is never touched. */
const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("project recovery database tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  test.skip("project recovery database tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const NOW = new Date("2026-06-20T12:00:00Z");
  const ORG = "acme-org";
  const REPO = "acme-app";
  const OTHER = "other-app";
  const ACCT = "acct-alpha";
  const LABEL = `${ORG}/${REPO}`;

  let db: SQL | undefined;
  const TABLES = [
    "gateway_apps", "gateway_usage", "gateway_usage_historical_session_state", "gateway_usage_projects_state", "gateway_usage_projects_daily", "ais_transcript_file", "ais_session_file", "ais_session_path",
    "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows", "gateway_usage_project_recovery_days", "gateway_usage_project_recovery_stats",
    "gateway_usage_historical_history_state", "gateway_usage_project_recovery_row_history", "gateway_usage_history_repair_control",
  ];
  const open = async (): Promise<SQL> => {
    if (db) return db;
    await migrate(url);
    db = new SQL(url, { max: 1 });
    for (const table of TABLES) await db.unsafe(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    await db`INSERT INTO gateway_usage_history_repair_control (id) VALUES (1)`;
    await db`CREATE TRIGGER archive_project_recovery_provenance AFTER UPDATE ON gateway_usage_project_recovery_rows
             FOR EACH ROW EXECUTE FUNCTION archive_project_recovery_provenance()`;
    return db;
  };
  afterAll(async () => {
    await db?.close();
  });

  let seq = 0;
  type ProjectFields = { project: string | null; session_key: string | null };
  interface RowOpts { ts: string; session: string | null; identity?: string; provider?: string; project?: string | null; tokens?: number; cost?: number | null; app?: string; status?: string; key?: string | null; keyless?: boolean }
  /** A historical `tr:` row in the real key shape: `tr:<provider>:<identity>:<session>:<n>`. `keyless` stores no session_key (the key still names it). */
  const addRow = async (d: SQL, o: RowOpts) => {
    seq += 1;
    const provider = o.provider ?? "claude";
    const identity = o.identity ?? ACCT;
    const historical = o.app === undefined || o.app === "historical-ingest";
    const key = o.key !== undefined ? o.key : historical ? `tr:${provider}:${identity}:${o.session ?? ""}:${seq}` : null;
    const stored = o.keyless ? null : o.session;
    const tokens = o.tokens ?? 10;
    await d`
      INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status,
                                 latency_ms, streamed, session_key, project, historical_key)
      VALUES (${o.ts}, ${o.app ?? "historical-ingest"}, ${provider}, ${identity}, 'model-a', ${tokens}, ${tokens}, ${tokens > 0 ? 1 : 0}, ${tokens > 0 ? 2 : 0},
              ${o.cost === undefined ? 0.5 : o.cost}, ${o.status ?? "ok"}, 200, 0, false, ${stored}, ${o.project ?? null}, ${key})`;
  };
  const addSession = async (d: SQL, o: { ref: string; kind?: string; identity?: string; cwd?: string | null; project?: string | null; generation?: number; parent?: string | null }) => {
    await d`
      INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, identity, session_ref, parent_ref, cwd, project, head_sha256)
      VALUES ('node-a', '/srv/fixture-root', ${`rel/${o.kind ?? "claude"}/${o.identity ?? ACCT}/${o.ref}-${o.generation ?? 0}.jsonl`}, ${o.generation ?? 0}, ${o.kind ?? "claude"}, 'fixture',
              ${o.identity ?? ACCT}, ${o.ref}, ${o.parent ?? null}, ${o.cwd ?? null}, ${o.project ?? null}, 'fixture-head')`;
  };
  const repo = (name: string = REPO): string => `/srv/repositories/${ORG}/${name}`;
  const totals = async (d: SQL) =>
    (await d`SELECT count(*)::int AS n, COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0)::bigint AS tokens, COALESCE(sum(est_cost_usd), 0) AS cost FROM gateway_usage`)[0] as {
      n: number; tokens: number | string; cost: number | string;
    };
  const projectOf = async (d: SQL, session: string, identity: string = ACCT, provider = "claude") =>
    ((await d`SELECT DISTINCT project FROM gateway_usage WHERE historical_key LIKE ${`tr:${provider}:${identity}:${session}:%`}`) as Array<{ project: string | null }>).map((r) => r.project);
  const reset = async (d: SQL) => {
    for (const table of ["gateway_usage", "ais_session_file", "ais_session_path", "ais_transcript_file", "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows", "gateway_usage_project_recovery_days", "gateway_usage_project_recovery_stats", "gateway_usage_projects_state", "gateway_usage_historical_history_state", "gateway_usage_project_recovery_row_history"]) {
      await d.unsafe(`DELETE FROM ${table}`);
    }
    await d`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC', '2026-06-30', true)`;
  };
  const seedHistoryState = async (d: SQL) => {
    await d`INSERT INTO gateway_usage_historical_history_state
              (source, generation, reconcile_version, bedrock_registry_fingerprint, events_ingested, updated_at)
            VALUES ('host-snapshot-daily', '2026-06-01', 12, ${`v2:Bedrock:${"a".repeat(64)}`}, 17, '2026-06-02')
            ON CONFLICT (source) DO UPDATE SET reconcile_version = EXCLUDED.reconcile_version`;
    return await readHistoryState(d);
  };
  const readHistoryState = async (d: SQL) =>
    [...await d`SELECT * FROM gateway_usage_historical_history_state ORDER BY source`];

  const rereadAll = async (d: SQL) => {
    await d`UPDATE gateway_usage_project_recovery_state SET done_through = NULL, resume_provider = NULL, resume_identity = NULL, resume_session = NULL`;
  };
  const catchUp = async (d: SQL, opts: Parameters<typeof recoverHistoricalProjects>[1] = {}) => {
    let last = await recoverHistoricalProjects(d, { now: NOW, ...opts });
    const sum = { rowsRecovered: last.rowsRecovered, rowsRevised: last.rowsRevised, passes: 1 };
    for (let i = 0; i < 40 && last.behind; i += 1) {
      last = await recoverHistoricalProjects(d, { now: NOW, ...opts });
      sum.rowsRecovered += last.rowsRecovered;
      sum.rowsRevised += last.rowsRevised;
      sum.passes += 1;
    }
    expect(last.behind).toBe(false);
    return { ...last, ...sum };
  };
  const categories = async (d: SQL) => {
    const diag = await readProjectRecoveryDiagnostics(d);
    const cats = new Map<string, { rows: number; unpriced: number; tokens: number; cost: number; sessionDays: number }>();
    for (const r of diag.byMonthProviderCategory) {
      const c = cats.get(r.category) ?? { rows: 0, unpriced: 0, tokens: 0, cost: 0, sessionDays: 0 };
      c.rows += r.rows; c.unpriced += r.unpricedRows; c.tokens += r.tokens; c.cost += r.estCostUsd; c.sessionDays += r.sessionDays;
      cats.set(r.category, c);
    }
    return { diag, cats };
  };

  describe("historical project recovery (database)", () => {
    test("Claude folder diagnostics isolate accounts, collapse copies and preserve every decision", async () => {
      const d = await open();
      await reset(d);
      const dir = "/srv/fixture/.claude/identities/custom";
      const key = "-srv-unmapped";
      await addSession(d, { ref: "folder-fixture" });
      await d`UPDATE ais_session_file SET identity = NULL, root = ${dir}, rel_path = ${"projects/" + key + "/folder-fixture.jsonl"}`;
      await d`INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
        SELECT id, 'node-fixture', ${dir + "/projects/" + key}, 'folder-fixture.jsonl', 'fixture' FROM ais_session_file`;
      await d`INSERT INTO gateway_usage_project_recovery_days (day, provider, identity, session_key, category, version)
        VALUES ('2026-06-01', 'claude', ${ACCT}, 'folder-fixture', 'folder_not_attributable', 8),
               ('2026-06-02', 'claude', ${ACCT}, 'folder-fixture', 'folder_not_attributable', 8),
               ('2026-06-02', 'claude', 'acct-beta', 'folder-fixture', 'folder_not_attributable', 8)`;
      const decisions = () => d`SELECT * FROM gateway_usage_project_recovery_days ORDER BY day, identity`;
      const before = [...await decisions()];
      const result = await d.begin("READ ONLY", tx => readClaudeFolderDiagnostics(tx, new Map([[dir, ACCT]])));
      expect(result).toEqual({
        scannedSessionDays: 3, truncated: false, noVerifiedKey: 1, undecodable: 2, decodable: 0,
        noKeySources: { cwd: 0, project: 0, parent: 0, transcript: 0, none: 1 },
        formats: { dash: 2, absolute: 0, other: 0 }, nativeRoots: { config: 2, projects: 0, encoded: 2 },
      });
      expect([...await decisions()]).toEqual(before);
    });

    test("Claude diagnostics count non-key sources once per day and exclude other accounts", async () => {
      const d = await open();
      await reset(d);
      const ref = "opaque-fixture";
      await addSession(d, { ref: "parent-fixture", cwd: "/opaque" });
      for (const generation of [0, 1]) {
        await addSession(d, { ref, generation, parent: "parent-fixture", cwd: "/opaque", project: "unknown" });
      }
      await addSession(d, { ref, generation: 2, identity: "acct-beta", cwd: "  " });
      await d`INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path, detected_project)
        VALUES ('node-fixture', 'claude', ${ACCT}, '_', ${ref}, 'opaque-fixture.jsonl', 'unknown')`;
      await d`INSERT INTO gateway_usage_project_recovery_days (day, provider, identity, session_key, category, version)
        VALUES ('2026-06-01', 'claude', ${ACCT}, ${ref}, 'folder_not_attributable', 8),
               ('2026-06-02', 'claude', ${ACCT}, ${ref}, 'folder_not_attributable', 8),
               ('2026-06-02', 'claude', 'acct-beta', ${ref}, 'folder_not_attributable', 8)`;
      const result = await d.begin("READ ONLY", tx => readClaudeFolderDiagnostics(tx, new Map()));
      expect(result).toMatchObject({
        scannedSessionDays: 3, noVerifiedKey: 3,
        noKeySources: { cwd: 2, project: 2, parent: 2, transcript: 2, none: 1 },
      });
    });

    test("Claude daily attribution respects parent conflicts without borrowing a parent label", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      for (const [parent, owner, child] of [
        ["parent-conflict", ACCT, true], ["parent-other", "acct-beta", true], ["parent-alone", ACCT, false],
      ] as const) {
        const session = parent + "/a1";
        await addSession(d, { ref: parent, identity: owner, cwd: repo(OTHER) });
        await addSession(d, { ref: session, parent });
        if (child) await d`UPDATE ais_session_file SET root = ${"claude/" + ACCT + ".projects/" + encodeURIComponent(repo())},
          rel_path = ${parent + "/subagents/agent-a1.jsonl"} WHERE session_ref = ${session}`;
        await addRow(d, { ts, session, cost: child ? 3 : 7, tokens: 40 });
      }
      const before = await totals(d);
      const archive = () => d`SELECT * FROM ais_session_file ORDER BY id`;
      const original = await archive();
      await rollupProjectsDaily(d, { zone: "UTC", now: NOW, from: "2026-06-02", maxChunks: 20 });
      const report = await readProjectsDaily(d, {}, "UTC");
      expect(report?.rows.find(row => row.project === "")).toMatchObject({ requests: 2, inputTokens: 80, outputTokens: 80, cacheReadTokens: 2, cacheWriteTokens: 4, estCostUsd: 10 });
      expect(report?.rows.find(row => row.project === LABEL)).toMatchObject({ requests: 1, inputTokens: 40, outputTokens: 40, cacheReadTokens: 1, cacheWriteTokens: 2, estCostUsd: 3 });
      expect(report?.rows).toHaveLength(2);
      expect(await totals(d)).toEqual(before);
      expect(await archive()).toEqual(original);
    });

    test("the nested Claude preview conserves both accounts and leaves original decisions unchanged", async () => {
      const d = await open();
      await reset(d);
      const session = "parent-fixture/a1";
      const ts = "2026-06-02T10:00:00Z";
      await addSession(d, { ref: session });
      const root = `claude/${ACCT}.projects/${encodeURIComponent(repo())}`;
      await d`UPDATE ais_session_file SET root = ${root}, rel_path = 'parent-fixture/subagents/deep/agent-a1.jsonl'`;
      await addRow(d, { ts, session, cost: 12, tokens: 40 });
      await addRow(d, { ts, session, identity: "acct-beta", cost: 25, tokens: 70 });
      await addRow(d, { ts, session, project: LABEL, cost: 4, tokens: 5 });
      await catchUp(d);
      const before = await totals(d);
      const decisions = [...await d`SELECT * FROM gateway_usage_project_recovery_days ORDER BY identity`];
      for (let pass = 0; pass < 2; pass++) {
        expect(await d.begin("READ ONLY", tx => previewNestedClaude(tx))).toEqual({
          scannedSessionDays: 1, truncated: false, newlyResolvedSessionDays: 1, conflicts: 0, rows: 1, tokens: 83, estCostUsd: 12,
        });
        expect(await totals(d)).toEqual(before);
        expect([...await d`SELECT * FROM gateway_usage_project_recovery_days ORDER BY identity`]).toEqual(decisions);
        expect(await projectOf(d, session)).toContain(null);
        expect(await projectOf(d, session, "acct-beta")).toEqual([null]);
      }
    });

    test("the nested Claude preview checks the native parent only for its registered account", async () => {
      const d = await open();
      await reset(d);
      const session = "parent-fixture/a1";
      const root = "/srv/fixture/.claude/identities/parent-dir";
      await addSession(d, { ref: session, parent: "parent-fixture" });
      await d`UPDATE ais_session_file SET root = ${"claude/" + ACCT + ".projects/" + encodeURIComponent(repo())},
        rel_path = 'parent-fixture/subagents/deep/agent-a1.jsonl'`;
      await addSession(d, { ref: "parent-fixture", cwd: repo("other-repo") });
      await d`UPDATE ais_session_file SET identity = NULL, root = ${root}, rel_path = 'projects/key/parent-fixture.jsonl'
        WHERE session_ref = 'parent-fixture'`;
      await addRow(d, { ts: "2026-06-02T10:00:00Z", session, cost: 12, tokens: 40 });
      await catchUp(d);
      const before = await totals(d);
      const preview = (owner: string) => d.begin("READ ONLY", tx => previewNestedClaude(tx, new Map([[root, owner]])));
      expect(await preview("acct-beta")).toMatchObject({ newlyResolvedSessionDays: 1, conflicts: 0, rows: 1, tokens: 83, estCostUsd: 12 });
      expect(await preview(ACCT)).toMatchObject({ newlyResolvedSessionDays: 0, conflicts: 1, rows: 0, tokens: 0, estCostUsd: 0 });
      expect(await totals(d)).toEqual(before);
      expect(await projectOf(d, session)).toEqual([null]);
    });

    test("synthetic Claude paths under an account named subagents prove only the matching parent", async () => {
      const d = await open();
      await reset(d);
      const identity = "subagents";
      const ts = "2026-06-02T10:00:00Z";
      const path = `claude/subagents/projects/${encodeURIComponent(repo())}/parent-fixture/subagents/agent-a1.jsonl`;
      for (const session of ["parent-fixture/a1", "claude/a1"]) {
        await addSession(d, { ref: session, identity });
        await addRow(d, { ts, session, identity, cost: 7, tokens: 31 });
        await d`INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
          SELECT id, 'node-fixture', ${session.startsWith("claude/") ? "/archive/b" : "/archive/a"}, ${path}, 'fixture'
          FROM ais_session_file WHERE session_ref = ${session}`;
      }
      const copies = () => d`SELECT * FROM ais_session_path ORDER BY file_id`;
      const before = [...await copies()];
      const amounts = await totals(d);
      expect((await catchUp(d)).rowsRecovered).toBe(1);
      expect(await projectOf(d, "parent-fixture/a1", identity)).toEqual([LABEL]);
      expect(await projectOf(d, "claude/a1", identity)).toEqual([null]);
      expect(await totals(d)).toEqual(amounts);
      expect([...await copies()]).toEqual(before);
    });

    test("recovers a Claude subagent from its primary archive path with an alternate path present", async () => {
      const d = await open();
      await reset(d);
      const session = "parent-fixture/agent-fixture";
      const ts = "2026-06-02T10:00:00Z";
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      await addSession(d, { ref: session, parent: "parent-fixture" });
      await d`
        UPDATE ais_session_file SET rel_path = ${`claude/${ACCT}/projects/-srv-repositories-${ORG}-${REPO}/parent-fixture/subagents/agent-agent-fixture.jsonl`}
        WHERE session_ref = ${session}`;
      await d`
        INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
        SELECT id, 'node-fixture', '/srv/fixture-root',
          ${`claude/other-fixture/projects/-srv-repositories-${ORG}-${OTHER}/parent-fixture/subagents/agent-agent-fixture.jsonl`}, 'fixture'
        FROM ais_session_file WHERE session_ref = ${session}`;
      await addSession(d, { ref: "other-known-fixture", cwd: repo(OTHER) });
      await addRow(d, { ts, session, keyless: true });
      await addRow(d, { ts, session, identity: "other-fixture" });
      await addRow(d, { ts, session: "mismatched-fixture", key: `tr:claude:${ACCT}:${session}:mismatch` });
      const before = await totals(d);
      const result = await catchUp(d);
      expect(result.rowsRecovered).toBe(1);
      expect(await totals(d)).toEqual(before);
      const attributed = (await d`SELECT project, session_key FROM gateway_usage WHERE project IS NOT NULL`) as Array<{ project: string; session_key: string }>;
      expect(attributed).toEqual([
        { project: LABEL, session_key: session },
      ]);
    });

    test("rejects a conflicting Claude primary path and accepts an alternate for the same account", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const conflict = "primary-conflict";
      const alternate = "same-account-alt";
      const foreign = "acct-beta";
      const path = (account: string, session: string) =>
        ["claude", account, "projects", "-srv-repositories-" + ORG + "-" + REPO, session + ".jsonl"].join("/");
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      await addSession(d, { ref: conflict, cwd: repo(), project: LABEL });
      await addSession(d, { ref: alternate });
      await d`UPDATE ais_session_file SET rel_path = ${path(foreign, conflict)} WHERE session_ref = ${conflict}`;
      for (const session of [conflict, alternate]) {
        await d`
          INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
          SELECT id, 'node-fixture', '/srv/fixture-root', ${path(ACCT, session)}, 'fixture'
          FROM ais_session_file WHERE session_ref = ${session}`;
        await addRow(d, { ts, session, keyless: true });
        await addRow(d, { ts, session, identity: foreign });
      }
      const before = await totals(d);
      expect((await catchUp(d)).rowsRecovered).toBe(1);
      expect(await totals(d)).toEqual(before);
      expect(await projectOf(d, conflict)).toEqual([null]);
      expect(await projectOf(d, conflict, foreign)).toEqual([null]);
      expect(await projectOf(d, alternate, foreign)).toEqual([null]);
      expect(await projectOf(d, alternate)).toEqual([LABEL]);
    });

    test("native Claude recovery requires unique ownership across generations and keeps the archive intact", async () => {
      const d = await open();
      await reset(d);
      const root = "/srv/fixture/.claude/identities/custom-dir";
      const claudeRegistry = async () => ({ registry: new Map([[root, ACCT]]), fingerprint: "fixture", excluded: 0 });
      for (const ref of ["native-own", "native-conflict", "native-checkpoint"]) {
        await addSession(d, { ref, cwd: repo() });
        await d`UPDATE ais_session_file SET identity = NULL, root = ${root}, rel_path = ${"projects/key/" + ref + ".jsonl"}
          WHERE session_ref = ${ref}`;
        await addRow(d, { session: ref, ts: "2026-06-02T10:00:00Z" });
      }
      await addSession(d, { ref: "native-split" });
      await d`UPDATE ais_session_file SET identity = NULL, root = ${root + "/projects/" + encodeURIComponent(repo())},
        rel_path = 'native-split.jsonl' WHERE session_ref = 'native-split'`;
      await addRow(d, { session: "native-split", ts: "2026-06-02T10:00:00Z" });
      await addSession(d, { ref: "native-conflict", generation: 1, identity: "acct-beta", cwd: repo() });
      await d`INSERT INTO gateway_usage_historical_session_state
        (file_id, tool, identity, session_key, generation, committed_bytes)
        SELECT id, kind, 'acct-beta', session_ref, generation, committed_bytes
        FROM ais_session_file WHERE session_ref = 'native-checkpoint'`;
      const checkpoints = async () => [...await d`SELECT to_jsonb(s)::text AS image FROM gateway_usage_historical_session_state s ORDER BY file_id`];
      const original = await checkpoints();
      expect(original).toHaveLength(1);
      const archive = async () => [...await d`SELECT to_jsonb(f)::text AS image FROM ais_session_file f ORDER BY id`];
      const before = await archive();
      const amounts = await totals(d);
      expect((await catchUp(d, { claudeRegistry })).rowsRecovered).toBe(2);
      expect(await projectOf(d, "native-split")).toEqual([LABEL]);
      expect(await projectOf(d, "native-own")).toEqual([LABEL]);
      expect(await projectOf(d, "native-conflict")).toEqual([null]);
      expect(await projectOf(d, "native-checkpoint")).toEqual([null]);
      expect(await checkpoints()).toEqual(original);
      expect(await totals(d)).toEqual(amounts);
      expect(await archive()).toEqual(before);
    });

    test("a second Claude project path supplies no evidence and preserves archive and ledger totals", async () => {
      const d = await open();
      await reset(d);
      const session = "conflicting-folders";
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      await addSession(d, { ref: session });
      const root = `claude/${ACCT}.projects/${encodeURIComponent(repo("other-app"))}`;
      const path = `projects/${encodeURIComponent(repo())}/${session}.jsonl`;
      await d`UPDATE ais_session_file SET root = ${root}, rel_path = ${path} WHERE session_ref = ${session}`;
      await addRow(d, { ts: "2026-06-02T10:00:00Z", session, cost: 12, tokens: 40 });
      const archive = async () => [...await d`SELECT * FROM ais_session_file ORDER BY id`];
      const before = await archive();
      const amounts = await totals(d);
      expect((await catchUp(d)).rowsRecovered).toBe(0);
      expect(await projectOf(d, session)).toEqual([null]);
      expect(await totals(d)).toEqual(amounts);
      expect(await archive()).toEqual(before);
    });

    test("alternate Claude folders must match both the native reference and the pool", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      for (const ref of ["matched-copy", "split-copy", "wrong-file", "wrong-pool"]) {
        await addSession(d, { ref });
        const name = ref === "wrong-file" ? "another-session" : ref;
        const path = `claude/${ACCT}.projects/${encodeURIComponent(repo())}/${name}.jsonl`;
        await d`INSERT INTO ais_session_path (file_id, node, root, rel_path, origin, pool)
          SELECT id, 'node-fixture', ${ref === "split-copy" ? "/srv/fixture-root/claude" : "/srv/fixture-root"},
            ${ref === "split-copy" ? path.slice("claude/".length) : path}, 'fixture', ${ref === "wrong-pool" ? "other-pool" : null}
          FROM ais_session_file WHERE session_ref = ${ref}`;
        await addRow(d, { ts, session: ref, keyless: true });
      }
      const before = await totals(d);
      expect((await catchUp(d)).rowsRecovered).toBe(2);
      expect(await projectOf(d, "split-copy")).toEqual([LABEL]);
      expect(await projectOf(d, "matched-copy")).toEqual([LABEL]);
      expect(await projectOf(d, "wrong-file")).toEqual([null]);
      expect(await projectOf(d, "wrong-pool")).toEqual([null]);
      expect(await totals(d)).toEqual(before);
    });

    test("compares Claude root and relative-path accounts even when the stored account is absent", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      const ts = "2026-06-02T10:00:00Z";
      const foreign = "acct-beta";
      const path = (account: string, session: string) => `claude/${account}/projects/-srv-repositories-${ORG}-${REPO}/${session}.jsonl`;
      const cases = [
        { ref: "stored-rel-root-conflict", stored: ACCT, root: `/srv/claude/${foreign}`, relative: ACCT, recovered: false },
        { ref: "unstored-rel-root-conflict", stored: null, root: `/srv/claude/${foreign}`, relative: ACCT, recovered: false },
        { ref: "stored-root-conflict", stored: ACCT, root: `/srv/claude/${foreign}`, relative: null, recovered: false },
        { ref: "matching-root", stored: null, root: `/srv/claude/${ACCT}`, relative: null, recovered: true },
        { ref: "neutral-root", stored: null, root: "/srv/claude", relative: ACCT, recovered: true },
        { ref: "neutral-without-account", stored: null, root: `/srv/${ACCT}`, relative: null, recovered: false },
      ];
      for (const { ref, stored, root, relative } of cases) {
        await addSession(d, { ref, project: LABEL, cwd: repo() });
        await d`UPDATE ais_session_file SET identity = ${stored}, root = ${root}, rel_path = ${relative ? path(relative, ref) : `fixture/${ref}.jsonl`}
                WHERE session_ref = ${ref}`;
        await addRow(d, { ts, session: ref, keyless: true });
        await addRow(d, { ts, session: ref, identity: foreign });
      }
      const alternate = "conflicting-alternate";
      await addSession(d, { ref: alternate });
      await d`
        INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
        SELECT id, 'node-fixture', ${`/srv/claude/${foreign}`}, ${path(ACCT, alternate)}, 'fixture'
        FROM ais_session_file WHERE session_ref = ${alternate}`;
      await addRow(d, { ts, session: alternate, keyless: true });
      const before = await totals(d);
      expect((await catchUp(d)).rowsRecovered).toBe(2);
      expect(await projectOf(d, alternate)).toEqual([null]);
      for (const { ref, recovered } of cases) {
        expect(await projectOf(d, ref)).toEqual([recovered ? LABEL : null]);
        expect(await projectOf(d, ref, foreign)).toEqual([null]);
      }
      expect(await totals(d)).toEqual(before);
    });

    test("treats a Claude default root as explicit account evidence in files, alternate paths and parents", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const root = "/srv/.claude/projects";
      const path = (session: string) => `claude/${ACCT}/projects/-srv-repositories-${ORG}-${REPO}/${session}.jsonl`;
      const cases = [
        { ref: "default-only", stored: null, pool: null, relative: false, recovered: "default" },
        { ref: "default-stored-conflict", stored: ACCT, pool: null, relative: false, recovered: null },
        { ref: "default-relative-conflict", stored: null, pool: null, relative: true, recovered: null },
        { ref: "default-pool-conflict", stored: null, pool: ACCT, relative: false, recovered: null },
      ];
      for (const { ref, stored, pool, relative } of cases) {
        await addSession(d, { ref, cwd: repo() });
        await d`UPDATE ais_session_file SET identity = ${stored}, pool = ${pool}, root = ${root},
                  rel_path = ${relative ? path(ref) : `fixture/${ref}.jsonl`} WHERE session_ref = ${ref}`;
        for (const identity of ["default", ACCT]) await addRow(d, { ts, session: ref, identity, keyless: true });
      }
      const alternate = "default-alternate-conflict";
      await addSession(d, { ref: alternate });
      await d`INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
              SELECT id, 'node-fixture', ${root}, ${path(alternate)}, 'fixture' FROM ais_session_file WHERE session_ref = ${alternate}`;
      await addRow(d, { ts, session: alternate, keyless: true });

      for (const conflict of [true, false]) {
        const parent = `default-parent-${conflict}`;
        const child = `default-child-${conflict}`;
        await addSession(d, { ref: parent, cwd: repo(OTHER) });
        await d`UPDATE ais_session_file SET root = ${conflict ? root : "/srv/claude"} WHERE session_ref = ${parent}`;
        await addSession(d, { ref: child, parent, cwd: repo() });
        await addRow(d, { ts, session: child, keyless: true });
      }

      expect((await catchUp(d)).rowsRecovered).toBe(2);
      for (const { ref, recovered } of cases) {
        for (const identity of ["default", ACCT]) {
          expect(await projectOf(d, ref, identity)).toEqual([recovered === identity ? LABEL : null]);
        }
      }
      expect(await projectOf(d, alternate)).toEqual([null]);
      expect(await projectOf(d, "default-child-true")).toEqual([LABEL]);
      expect(await projectOf(d, "default-child-false")).toEqual([null]);
    });

    test("recovers an extractor key for a1 and rejects malformed or foreign references", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const uuid = "11111111-1111-4111-8111-111111111111";
      const relPath = `claude/${ACCT}/projects/-srv-repositories-${ORG}-${REPO}/${uuid}/subagents/deep/agent-a1.jsonl`;
      const ref = classifyTranscript(relPath)!;
      expect(ref.sessionId).toBe(`${uuid}/a1`);
      const events = extractHistoricalTranscriptEvents({
        ...ref, text: JSON.stringify({ timestamp: ts, message: { id: "fixture-message", model: "claude-sonnet-4-6", usage: { input_tokens: 2, output_tokens: 1 } } }),
      });
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.sessionKey).toBe(ref.sessionId);
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      await d`
        INSERT INTO ais_transcript_file (node, tool, identity, project_key, session_id, rel_path)
        VALUES ('node-fixture', ${ref.tool}, ${ref.identity}, ${ref.projectKey}, ${ref.sessionId}, ${relPath})`;
      await addRow(d, { ts, session: ref.sessionId, key: event.historicalKey, keyless: true });
      await addRow(d, { ts: "2026-06-02T11:00:00Z", session: ref.sessionId, identity: "acct-beta", key: event.historicalKey });
      await addRow(d, { ts, session: ref.sessionId, identity: "acct-beta" });
      await addRow(d, { ts, session: ref.sessionId, provider: "codex" });
      for (const session of ["a1", `${uuid}/`, `${uuid}/../a1`, `${uuid}/_a1`, `${uuid}/a1/nested`]) {
        await addRow(d, { ts, session });
      }
      expect((await catchUp(d)).rowsRecovered).toBe(1);
      expect(await d`SELECT project, session_key, historical_key FROM gateway_usage WHERE project IS NOT NULL` as Array<ProjectFields & { historical_key: string }>).toEqual([
        { project: LABEL, session_key: ref.sessionId, historical_key: event.historicalKey },
      ]);
      expect((await categories(d)).cats.get("unsupported_key")?.rows).toBe(7);
    });

    test("recovers proven matches, keeps everything else blank, conserves totals, reconciles and is idempotent", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "known-1", cwd: repo() });
      await addSession(d, { ref: "s-canonical", cwd: `/srv/repositories/.worktrees/${ORG}/task-a/${REPO}/src` });
      await addSession(d, { ref: "s-subfolder", cwd: `${repo()}/packages/deep/dir` });
      await addSession(d, { ref: "s-generations", generation: 0, cwd: repo() });
      await addSession(d, { ref: "s-generations", generation: 1 });
      await addSession(d, { ref: "s-ambiguous", generation: 0, cwd: repo() });
      await addSession(d, { ref: "s-ambiguous", generation: 1, cwd: repo(OTHER) });
      await addSession(d, { ref: "s-home", cwd: "/home/fixture-user" });
      await addSession(d, { ref: "s-nofolder" });
      // A fork: its own subfolder and its parent agree.
      await addSession(d, { ref: "s-parent", cwd: repo() });
      await addSession(d, { ref: "s-fork", cwd: `${repo()}/src`, parent: "s-parent" });
      // A conflicting parent.
      await addSession(d, { ref: "s-parent-b", cwd: repo(OTHER) });
      await addSession(d, { ref: "s-conflict", cwd: repo(), parent: "s-parent-b" });
      // A child that has a parent only: nothing is given.
      await addSession(d, { ref: "s-childonly", parent: "s-parent" });

      const days = ["2026-06-01T10:00:00Z", "2026-06-02T10:00:00Z"];
      const sessions = ["s-canonical", "s-subfolder", "s-generations", "s-ambiguous", "s-home", "s-nofolder", "s-fork", "s-conflict", "s-childonly", "s-unknown"];
      for (const ts of days) for (const s of sessions) await addRow(d, { ts, session: s });
      await addRow(d, { ts: days[0]!, session: null, key: `tr:claude:${ACCT}::1` }); // a key with no session
      await addRow(d, { ts: days[0]!, session: "s-canonical", keyless: true }); // keyless but the key proves an archived session
      await addRow(d, { ts: days[0]!, session: "s-unknown", keyless: true }); // keyless and not archived: no proof
      await addRow(d, { ts: days[0]!, session: null, key: "hh:claude:host-only", cost: 7 }); // host-only day
      await addRow(d, { ts: days[0]!, session: "s-kept", project: `${ORG}/kept-label` }); // a non-blank label stays
      await addRow(d, { ts: days[0]!, session: "s-canonical", app: "live-fixture" }); // a live row is never touched
      await addRow(d, { ts: days[1]!, session: "s-canonical", cost: null }); // an unpriced row stays unpriced
      await addRow(d, { ts: days[1]!, session: "s-canonical", status: "error", tokens: 0, cost: 0 }); // a non-billable row is counted, not changed
      await addRow(d, { ts: days[1]!, session: "s-canonical", provider: "anthropic", key: `tr:pi:anthropic:${ACCT}:msg-1` }); // Pi: skipped

      const before = await totals(d);
      const first = await catchUp(d);
      expect(first.rowsRecovered + 0).toBeGreaterThanOrEqual(0);
      const after = await totals(d);
      expect(after.n).toBe(before.n);
      expect(Number(after.tokens)).toBe(Number(before.tokens));
      expect(Number(after.cost)).toBeCloseTo(Number(before.cost), 9);

      for (const s of ["s-subfolder", "s-generations", "s-fork"]) expect(await projectOf(d, s)).toEqual([LABEL]);
      // s-canonical also holds the non-billable row, which stays blank.
      expect((await projectOf(d, "s-canonical")).sort()).toEqual([LABEL, null]);
      for (const s of ["s-ambiguous", "s-home", "s-nofolder", "s-conflict", "s-childonly", "s-unknown"]) expect(await projectOf(d, s)).toEqual([null]);
      // The keyless row of an archived session got its session key and label; the unarchived one got neither.
      const keyless = (await d`SELECT historical_key, session_key, project FROM gateway_usage WHERE historical_key LIKE ${`tr:claude:${ACCT}:s-canonical:%`} AND est_cost_usd = 0.5 ORDER BY ts, historical_key`) as Array<{ session_key: string | null; project: string | null }>;
      expect(keyless.every((r) => r.session_key === "s-canonical" && r.project === LABEL)).toBe(true);
      const unproven = (await d`SELECT session_key, project FROM gateway_usage WHERE historical_key LIKE ${`tr:claude:${ACCT}:s-unknown:%`} AND session_key IS NULL`) as Array<{ session_key: string | null; project: string | null }>;
      expect(unproven.length).toBe(1);
      expect(unproven[0]!.project).toBeNull();
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE historical_key = ${`tr:claude:${ACCT}::1`} AND project IS NOT NULL`)[0] as { n: number }).n).toBe(0);
      expect(((await d`SELECT project FROM gateway_usage WHERE app = 'live-fixture'`) as Array<{ project: string | null }>).map((r) => r.project)).toEqual([null]);
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${`${ORG}/kept-label`}`)[0] as { n: number }).n).toBe(1);
      expect(((await d`SELECT project FROM gateway_usage WHERE est_cost_usd IS NULL`) as Array<{ project: string | null }>).map((r) => r.project)).toEqual([LABEL]);
      expect(((await d`SELECT project FROM gateway_usage WHERE status = 'error'`) as Array<{ project: string | null }>).map((r) => r.project)).toEqual([null]);
      expect(((await d`SELECT project FROM gateway_usage WHERE historical_key LIKE 'tr:pi:%'`) as Array<{ project: string | null }>).map((r) => r.project)).toEqual([null]);
      expect(((await d`SELECT project FROM gateway_usage WHERE historical_key LIKE 'hh:%'`)[0] as { project: string | null }).project).toBeNull();

      // Provenance names every written row, and only those.
      const written = ((await d`SELECT count(*)::int AS n FROM gateway_usage_project_recovery_rows`)[0] as { n: number }).n;
      const labelled = ((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${LABEL}`)[0] as { n: number }).n;
      expect(written).toBe(labelled);
      expect(written).toBeGreaterThan(0);

      // The roll-up restarts at the earliest recovered day.
      const state = (await d`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS d, complete FROM gateway_usage_project_recovery_state, gateway_usage_projects_state`)[0] as { d: string; complete: boolean };
      expect(state.complete).toBe(false);
      expect(state.d <= "2026-06-01").toBe(true);

      // Diagnostics: the categories add up to every blank or recovered historical row; the amounts reconcile with the ledger.
      const { diag, cats } = await categories(d);
      const inScope = (await d`
        SELECT count(*)::int AS n, sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)::bigint AS tokens, sum(est_cost_usd) AS cost
        FROM gateway_usage WHERE app = 'historical-ingest' AND (project IS NULL OR project = ${LABEL})`)[0] as { n: number; tokens: number | string; cost: number | string };
      let rows = 0; let tokens = 0; let cost = 0;
      for (const c of cats.values()) { rows += c.rows; tokens += c.tokens; cost += c.cost; }
      expect(rows).toBe(inScope.n);
      expect(tokens).toBe(Number(inScope.tokens));
      expect(cost).toBeCloseTo(Number(inScope.cost), 9);
      expect(cats.get("recovered")!.rows).toBe(written);
      expect(cats.get("recovered")!.unpriced).toBe(1);
      expect(cats.get("nonbillable")!.rows).toBe(1);
      expect(cats.get("host_history_only")!.rows).toBe(1);
      expect(cats.get("unsupported_key")!.rows).toBe(1);
      expect(cats.get("no_session_key")!.rows).toBe(2);
      expect(cats.get("ambiguous_evidence")!.rows).toBe(4);
      expect(cats.get("parent_uncorroborated")!.rows).toBe(2);
      expect(cats.get("pending")).toBeUndefined();
      expect(cats.get("recovered")!.sessionDays).toBeGreaterThanOrEqual(4);
      for (const r of diag.reconciliation ?? []) {
        expect(r.statsRows).toBe(r.ledgerRows);
        expect(r.statsTokens).toBe(r.ledgerTokens);
        expect(r.statsCostUsd).toBeCloseTo(r.ledgerCostUsd, 9);
      }
      expect((diag.reconciliation ?? []).length).toBeGreaterThan(0);
      // No raw identifier, identity, folder or label in the diagnostics.
      const text = JSON.stringify(diag);
      for (const raw of ["s-canonical", "s-ambiguous", "fixture-user", "/srv/", ORG, REPO, ACCT]) expect(text).not.toContain(raw);

      // A second full read finds nothing to change: same ledger, same provenance, same statistics.
      const ledger = JSON.stringify(await d`SELECT historical_key, project, session_key FROM gateway_usage ORDER BY historical_key, ts`);
      const prov = JSON.stringify(await d`SELECT historical_key, label FROM gateway_usage_project_recovery_rows ORDER BY historical_key, ts`);
      await rereadAll(d);
      const second = await catchUp(d);
      expect(second.rowsRecovered).toBe(0);
      expect(second.rowsRevised).toBe(0);
      expect(JSON.stringify(await d`SELECT historical_key, project, session_key FROM gateway_usage ORDER BY historical_key, ts`)).toBe(ledger);
      expect(JSON.stringify(await d`SELECT historical_key, label FROM gateway_usage_project_recovery_rows ORDER BY historical_key, ts`)).toBe(prov);
      expect(await totals(d)).toEqual(after);
      const diag2 = await readProjectRecoveryDiagnostics(d);
      expect(diag2.byMonthProviderCategory).toEqual(diag.byMonthProviderCategory);
      expect(diag2.stateVersion).toBe(PROJECT_RECOVERY_VERSION);
    });

    test("accounts and tools that reuse one session id never share evidence", async () => {
      const d = await open();
      await reset(d);
      const A = "acct-alpha";
      const B = "acct-beta";
      const C = "acct-gamma";
      const shared = "shared-session-0001";
      await addSession(d, { ref: shared, identity: A, cwd: repo() });
      // The session table keys a session by kind, id and generation, so the second account holds generation 1.
      await addSession(d, { ref: shared, identity: B, generation: 1, cwd: repo(OTHER) });
      await addSession(d, { ref: shared, kind: "codex", identity: A, cwd: repo("third-app") });
      // A live row of account A names a label for the shared id: it is evidence for A only.
      await addRow(d, { ts: "2026-06-03T09:00:00Z", session: shared, identity: A, project: LABEL, app: "live-fixture" });
      const ts = "2026-06-03T10:00:00Z";
      await addRow(d, { ts, session: shared, identity: A });
      await addRow(d, { ts, session: shared, identity: B });
      await addRow(d, { ts, session: shared, identity: C });
      await addRow(d, { ts, session: shared, identity: A, provider: "codex" });
      await addRow(d, { ts, session: shared, identity: C, keyless: true }); // keyless, no record for account C: no proof
      await addRow(d, { ts, session: shared, identity: B, keyless: true }); // keyless, archived for B only

      await catchUp(d);
      expect(await projectOf(d, shared, A)).toEqual([LABEL]);
      expect(await projectOf(d, shared, B)).toEqual([`${ORG}/${OTHER}`]);
      expect(await projectOf(d, shared, C)).toEqual([null]);
      expect(await projectOf(d, shared, A, "codex")).toEqual([`${ORG}/third-app`]);
      const keyless = (await d`SELECT identity, session_key, project FROM gateway_usage WHERE session_key IS NULL OR (identity = ${B} AND project IS NOT NULL) ORDER BY identity`) as Array<{ identity: string; session_key: string | null; project: string | null }>;
      expect(keyless.find((r) => r.identity === C)).toMatchObject({ session_key: null, project: null });
      // Provenance isolates the same way.
      const prov = (await d`SELECT identity, provider, label, count(*)::int AS n FROM gateway_usage_project_recovery_rows GROUP BY 1, 2, 3 ORDER BY 1, 2`) as Array<{ identity: string; provider: string; label: string }>;
      expect(prov.map((r) => `${r.identity}|${r.provider}|${r.label}`)).toEqual([
        `${A}|claude|${LABEL}`, `${A}|codex|${ORG}/third-app`, `${B}|claude|${ORG}/${OTHER}`,
      ]);
    });

    test("a live sibling of another account is no evidence, and recovered or historical rows are never evidence", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "s-circular", cwd: null });
      await addRow(d, { ts: "2026-06-03T09:00:00Z", session: "s-circular", identity: "acct-beta", project: LABEL, app: "live-fixture" });
      // A historical row of the same session that the ingest already labelled is not evidence either.
      await addRow(d, { ts: "2026-06-03T09:30:00Z", session: "s-circular", project: `${ORG}/${OTHER}` });
      await addRow(d, { ts: "2026-06-03T10:00:00Z", session: "s-circular" });
      await catchUp(d);
      expect(await projectOf(d, "s-circular")).toEqual([null, `${ORG}/${OTHER}`].sort());
      const { cats } = await categories(d);
      expect(cats.get("recovered")).toBeUndefined();
    });

    test("an inactive or historical-key row under a live app is no evidence, and no row or provenance is lost", async () => {
      const d = await open();
      await reset(d);
      // The archive names OTHER. Inactive and historical-key rows of a live app name LABEL: they would contradict the archive if they counted.
      await addSession(d, { ref: "s-stored-live", cwd: repo(OTHER) });
      await addRow(d, { ts: "2026-06-03T09:00:00Z", session: "s-stored-live", project: LABEL, app: "live-fixture" });
      await d`UPDATE gateway_usage SET historical_active = false WHERE session_key = 's-stored-live'`;
      await addRow(d, { ts: "2026-06-03T09:10:00Z", session: "s-stored-live", project: LABEL, app: "live-fixture", key: "tr:claude:acct-alpha:s-stored-live:x" });
      // Control: an active live row of the own account still counts, and a live row of a foreign account never does.
      await addRow(d, { ts: "2026-06-03T09:00:00Z", session: "s-active-live", project: LABEL, app: "live-fixture" });
      await addRow(d, { ts: "2026-06-03T09:05:00Z", session: "s-active-live", project: `${ORG}/${OTHER}`, app: "live-fixture", identity: "acct-beta" });
      for (const s of ["s-stored-live", "s-active-live"]) await addRow(d, { ts: "2026-06-03T10:00:00Z", session: s });
      const before = JSON.stringify(await d`SELECT historical_key, ts, project, session_key, historical_active, app FROM gateway_usage WHERE app = 'live-fixture' ORDER BY ts, session_key, identity`);
      const rows = await totals(d);
      // Version 7 finished this day. Suppress the idle sweep so only a rule change can revisit it.
      await d`INSERT INTO gateway_usage_project_recovery_state (id, version, done_through, sweep_at)
              VALUES (1, 7, '2026-06-21', ${NOW})`;
      expect((await catchUp(d)).rowsRecovered).toBe(2);
      expect((await d`SELECT version FROM gateway_usage_project_recovery_state WHERE id = 1`)[0].version).toBe(PROJECT_RECOVERY_VERSION);
      const recovered = await d`SELECT project FROM gateway_usage WHERE app = 'historical-ingest' AND session_key = 's-stored-live'`;
      expect([...recovered]).toEqual([{ project: `${ORG}/${OTHER}` }]);
      expect(await projectOf(d, "s-active-live")).toEqual([LABEL]);
      // Every original row is still present and unchanged: the live rows and the historical rows keep their totals.
      expect(JSON.stringify(await d`SELECT historical_key, ts, project, session_key, historical_active, app FROM gateway_usage WHERE app = 'live-fixture' ORDER BY ts, session_key, identity`)).toBe(before);
      expect(await totals(d)).toEqual(rows);
      expect((await d`SELECT count(*)::int AS n FROM gateway_usage_project_recovery_rows`)[0].n).toBe(2);
    });

    test("only active live headers can establish a known project from usage", async () => {
      const d = await open();
      await reset(d);
      const ts = new Date().toISOString();
      await addRow(d, { ts, session: "header-active", app: "live-fixture", project: LABEL });
      await addRow(d, { ts, session: "header-inactive", app: "live-fixture", project: "fixture-org/inactive" });
      await addRow(d, { ts, session: "header-import", app: "live-fixture", project: "fixture-org/imported", key: "tr:claude:acct-alpha:header-import:1" });
      await d`UPDATE gateway_usage SET historical_active = false WHERE session_key = 'header-inactive'`;
      const { known } = await loadProjectKnowledge(d, { cacheKey: {} });
      expect(known).toContain(LABEL);
      expect(known).not.toContain("fixture-org/inactive");
      expect(known).not.toContain("fixture-org/imported");
    });

    test("late evidence: moves or gives back only the pass's own rows and never touches a label that changed independently", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "s-late-one", cwd: repo() });
      await addSession(d, { ref: "s-late-two", cwd: repo() });
      for (const s of ["s-late-one", "s-late-two"]) for (let i = 0; i < 3; i += 1) await addRow(d, { ts: `2026-06-0${i + 1}T10:00:00Z`, session: s });
      await catchUp(d);
      expect(await projectOf(d, "s-late-one")).toEqual([LABEL]);
      // A person changes one row of session one. Then another account of the archive names a second repository for both sessions.
      await d`UPDATE gateway_usage SET project = ${`${ORG}/manual`} WHERE historical_key = (SELECT historical_key FROM gateway_usage WHERE historical_key LIKE ${"tr:claude:acct-alpha:s-late-one:%"} ORDER BY ts LIMIT 1)`;
      await addSession(d, { ref: "s-late-one", generation: 1, cwd: repo(OTHER) });
      await addSession(d, { ref: "s-late-two", generation: 1, cwd: repo(OTHER) });
      await rereadAll(d);
      const revised = await catchUp(d);
      expect(revised.rowsRevised).toBe(5);
      // Session one: the manual label stays, the other own rows are given back (blank). Session two: all three given back.
      expect((await projectOf(d, "s-late-one")).sort()).toEqual([`${ORG}/manual`, null].sort());
      expect(await projectOf(d, "s-late-two")).toEqual([null]);
      const left = (await d`SELECT count(*)::int AS n FROM gateway_usage_project_recovery_rows`)[0] as { n: number };
      expect(left.n).toBe(6);
      const { cats } = await categories(d);
      expect(cats.get("ambiguous_evidence")!.rows).toBe(5);
      expect(cats.get("recovered")).toBeUndefined();
    });

    test("v2 replay restores unsupported labels and retains independent edits and supported evidence", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const alternate = "lost-alternate";
      const changed = "changed-evidence";
      const stable = "stable-evidence";
      const codex = "lost-codex-evidence";
      const manualProject = "manual-project";
      const manualKey = "manual-key";
      await addSession(d, { ref: "known-fixture", cwd: repo() });
      await addSession(d, { ref: alternate });
      await d`
        INSERT INTO ais_session_path (file_id, node, root, rel_path, origin)
        SELECT id, 'node-fixture', '/srv/fixture-root',
          ${`claude/acct-beta/projects/-srv-repositories-${ORG}-${REPO}/${alternate}.jsonl`}, 'fixture'
        FROM ais_session_file WHERE session_ref = ${alternate}`;
      await addSession(d, { ref: changed, cwd: repo(OTHER) });
      await addSession(d, { ref: stable, cwd: repo() });
      await addSession(d, { ref: manualKey });
      for (const session of [alternate, changed, stable, manualProject, manualKey]) await addRow(d, { ts, session, project: LABEL });
      await addRow(d, { ts, session: codex, provider: "codex", project: LABEL, cost: null });
      await d`
        INSERT INTO gateway_usage_project_recovery_rows (historical_key, ts, provider, identity, session_key, label, previous_project, key_recovered, version)
        SELECT historical_key, ts, provider, identity, session_key, project,
          CASE WHEN session_key = ${alternate} THEN '  ' END, session_key IN (${alternate}, ${changed}, ${manualKey}), 2
        FROM gateway_usage`;
      await d`UPDATE gateway_usage SET project = ${`${ORG}/manual`} WHERE session_key = ${manualProject}`;
      await d`UPDATE gateway_usage SET session_key = 'independent-key' WHERE session_key = ${manualKey}`;
      await d`INSERT INTO gateway_usage_project_recovery_state (id, version, done_through) VALUES (1, 2, '2026-06-21')`;
      const historyState = await seedHistoryState(d);

      const before = await totals(d);
      const ledger = () => d`SELECT historical_key, project, session_key FROM gateway_usage ORDER BY historical_key`;
      const provenance = async () => await d`SELECT * FROM gateway_usage_project_recovery_rows ORDER BY historical_key` as Array<{ session_key: string; label: string; version: number; disposition: string; previous_key_known: boolean }>;
      const ledgerBefore = [...await ledger()];
      const provenanceBefore = [...await provenance()];
      let batch = 0;
      const failed = recoverHistoricalProjects(d, {
        now: NOW,
        testHook: async (tx) => {
          batch += 1;
          // The Claude batch already wrote. Make the following Codex evidence read fail.
          if (batch === 2) await tx`ALTER TABLE ais_transcript_file RENAME COLUMN session_id TO unavailable_session_id`;
        },
      });
      await expect(failed).rejects.toThrow("session_id");
      expect([...await ledger()]).toEqual(ledgerBefore);
      expect([...await provenance()]).toEqual(provenanceBefore);
      expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_row_history`).toHaveLength(0);

      expect(await catchUp(d)).toMatchObject({ rowsRevised: 4, rowsRecovered: 0 });
      expect(await totals(d)).toEqual(before);
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE historical_key LIKE ${`tr:claude:${ACCT}:${alternate}:%`}` as ProjectFields[]).toEqual([
        { project: "  ", session_key: alternate },
      ]);
      expect(await projectOf(d, changed)).toEqual([`${ORG}/${OTHER}`]);
      expect(await projectOf(d, stable)).toEqual([LABEL]);
      expect(await projectOf(d, manualProject)).toEqual([`${ORG}/manual`]);
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE session_key = 'independent-key'` as ProjectFields[]).toEqual([
        { project: null, session_key: "independent-key" },
      ]);
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE provider = 'codex'` as ProjectFields[]).toEqual([
        { project: null, session_key: codex },
      ]);
      expect((await provenance()).filter((r) => r.disposition === "active").map((r) => [r.session_key, r.label, r.version, r.previous_key_known])).toEqual([
        [changed, `${ORG}/${OTHER}`, PROJECT_RECOVERY_VERSION, false], [stable, LABEL, 2, false],
      ]);
      expect(await provenance()).toHaveLength(6);
      expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_row_history`).toHaveLength(5);
      expect(await readHistoryState(d)).toEqual([{ ...historyState[0], reconcile_version: 0 }]);
      expect(await d`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS day, complete FROM gateway_usage_projects_state` as Array<{ day: string; complete: boolean }>).toEqual([
        { day: "2026-06-02", complete: false },
      ]);
      const ledgerAfter = [...await ledger()];
      const provenanceAfter = [...await provenance()];
      const firstCategories = (await categories(d)).cats;
      await rereadAll(d);
      expect(await catchUp(d)).toMatchObject({ rowsRevised: 0, rowsRecovered: 0 });
      expect([...await ledger()]).toEqual(ledgerAfter);
      expect([...await provenance()]).toEqual(provenanceAfter);
      expect((await categories(d)).cats).toEqual(firstCategories);
    });

    test("restores the exact prior key when archive proof disappears", async () => {
      const d = await open();
      await reset(d);
      const session = "lost-archive";
      const ts = "2026-06-02T10:00:00Z";
      await addSession(d, { ref: session, cwd: repo() });
      await addRow(d, { ts, session });
      await d`UPDATE gateway_usage SET session_key = '  '`;
      await addRow(d, { ts, session, app: "live-fixture", project: LABEL });
      expect((await catchUp(d)).rowsRecovered).toBe(1);
      await d`DELETE FROM ais_session_file WHERE session_ref = ${session}`;
      await rereadAll(d);
      expect(await catchUp(d)).toMatchObject({ rowsRevised: 1, rowsRecovered: 0 });
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE app = 'historical-ingest'` as ProjectFields[]).toEqual([
        { project: null, session_key: "  " },
      ]);
      expect(await d`SELECT disposition, previous_session_key FROM gateway_usage_project_recovery_rows` as Array<{ disposition: string; previous_session_key: string | null }>).toEqual([
        { disposition: "retracted", previous_session_key: "  " },
      ]);
    });

    for (const first of ["replay", "rollback"] as const) {
      test(`keeps manual clears and independent project edits after ${first}, reruns and sweeps`, async () => {
        const d = await open();
        await reset(d);
        const ts = "2026-06-02T10:00:00Z";
        const session = "manual-edits";
        await addSession(d, { ref: session, cwd: repo() });
        const cases = [
          { tag: "key-null", key: null },
          { tag: "key-empty", key: "" },
          { tag: "key-whitespace", key: " \t " },
          { tag: "project-null", key: session, project: null },
          { tag: "project-empty", key: session, project: "" },
          { tag: "project-whitespace", key: "", project: "  " },
          { tag: "project-renamed", key: null, project: `${ORG}/manual` },
        ];
        const rowKey = (tag: string) => `tr:claude:${ACCT}:${session}:${tag}`;
        for (const { tag } of cases) await addRow(d, { ts, session, key: rowKey(tag), keyless: true });
        const before = await totals(d);
        expect((await catchUp(d)).rowsRecovered).toBe(cases.length);
        for (const { tag, key, project } of cases) {
          await d`UPDATE gateway_usage SET session_key = ${key}, project = ${project === undefined ? LABEL : project}
                  WHERE historical_key = ${rowKey(tag)}`;
        }
        if (first === "rollback") {
          expect(await rollbackRecoveredProjects(d)).toMatchObject({ reverted: 3, skippedChanged: 4, more: false });
        } else {
          await rereadAll(d);
          expect(await catchUp(d)).toMatchObject({ rowsRevised: 3, rowsRecovered: 0 });
        }

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await rereadAll(d);
          expect(await catchUp(d)).toMatchObject({ rowsRevised: 0, rowsRecovered: 0 });
          const now = new Date(NOW.getTime() + (attempt + 1) * 10 * 60_000);
          expect(await recoverHistoricalProjects(d, { now })).toMatchObject({ rowsRevised: 0, rowsRecovered: 0 });
          expect(await d`SELECT sweep_at FROM gateway_usage_project_recovery_state` as Array<{ sweep_at: Date }>).toEqual([{ sweep_at: now }]);
          expect(await rollbackRecoveredProjects(d)).toMatchObject({ reverted: 0, skippedChanged: 0, more: false });
        }
        for (const { tag, key, project } of cases) {
          expect(await d`SELECT project, session_key FROM gateway_usage WHERE historical_key = ${rowKey(tag)}` as ProjectFields[]).toEqual([
            { project: project ?? null, session_key: key },
          ]);
        }
        expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_rows WHERE disposition = 'manual_override'`).toHaveLength(cases.length);
        expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_row_history`).toHaveLength(cases.length);
        expect((await categories(d)).cats.get("manual_override")?.rows).toBe(cases.length);
        expect(await totals(d)).toEqual(before);
      });
    }

    test("rollback preserves an unknown legacy key and restores exact known NULL, empty and whitespace keys", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const legacy = "legacy-key-unknown";
      const originals = [
        { session: "original-null", key: null },
        { session: "original-empty", key: "" },
        { session: "original-whitespace", key: " \t " },
      ];
      await addSession(d, { ref: legacy, cwd: repo(OTHER) });
      await addRow(d, { ts, session: legacy, project: LABEL });
      await d`
        INSERT INTO gateway_usage_project_recovery_rows
          (historical_key, ts, provider, identity, session_key, label, previous_project, key_recovered, version)
        SELECT historical_key, ts, provider, identity, session_key, project, ' ', true, 2 FROM gateway_usage`;
      for (const { session, key } of originals) {
        await addSession(d, { ref: session, cwd: repo() });
        await addRow(d, { ts, session });
        await d`UPDATE gateway_usage SET session_key = ${key} WHERE session_key = ${session}`;
      }
      const before = await totals(d);
      expect(await catchUp(d)).toMatchObject({ rowsRecovered: originals.length, rowsRevised: 1 });
      expect(await d`SELECT version, previous_key_known FROM gateway_usage_project_recovery_rows WHERE session_key = ${legacy}` as Array<{ version: number; previous_key_known: boolean }>).toEqual([
        { version: PROJECT_RECOVERY_VERSION, previous_key_known: false },
      ]);
      expect(await d`SELECT session_key, previous_session_key FROM gateway_usage_project_recovery_rows WHERE previous_key_known ORDER BY session_key` as Array<{ session_key: string; previous_session_key: string | null }>).toEqual(
        [...originals].sort((a, b) => a.session.localeCompare(b.session)).map(({ session, key }) => ({ session_key: session, previous_session_key: key })),
      );
      expect(await rollbackRecoveredProjects(d, { limit: 2 })).toMatchObject({ reverted: 2, more: true });
      expect(await rollbackRecoveredProjects(d, { limit: 3 })).toMatchObject({ reverted: 2, more: false });
      expect(await rollbackRecoveredProjects(d)).toMatchObject({ reverted: 0, more: false });
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE session_key = ${legacy}` as ProjectFields[]).toEqual([
        { project: " ", session_key: legacy },
      ]);
      for (const { session, key } of originals) {
        expect(await d`SELECT project, session_key FROM gateway_usage WHERE historical_key LIKE ${`tr:claude:${ACCT}:${session}:%`}` as ProjectFields[]).toEqual([
          { project: null, session_key: key },
        ]);
      }
      expect(await d`
        SELECT provenance->>'version' AS version, provenance->>'previous_key_known' AS known
        FROM gateway_usage_project_recovery_row_history WHERE provenance->>'session_key' = ${legacy} ORDER BY archived_at
      ` as Array<{ version: string; known: string }>).toEqual([
        { version: "2", known: "false" }, { version: String(PROJECT_RECOVERY_VERSION), known: "false" },
      ]);
      expect((await categories(d)).cats.get("previous_key_unknown")?.rows).toBe(1);
      await d`DELETE FROM ais_session_file WHERE session_ref = ${legacy}`;
      await rereadAll(d);
      expect(await catchUp(d)).toMatchObject({ rowsRecovered: originals.length, rowsRevised: 0 });
      expect(await projectOf(d, legacy)).toEqual([" "]);
      await addSession(d, { ref: legacy, cwd: repo(OTHER) });
      await rereadAll(d);
      expect(await catchUp(d)).toMatchObject({ rowsRecovered: 1, rowsRevised: 0 });
      expect(await d`SELECT previous_key_known FROM gateway_usage_project_recovery_rows WHERE session_key = ${legacy}` as Array<{ previous_key_known: boolean }>).toEqual([
        { previous_key_known: false },
      ]);
      expect(await rollbackRecoveredProjects(d, { limit: 10 })).toMatchObject({ reverted: 4, more: false });
      expect(await d`SELECT project, session_key FROM gateway_usage WHERE session_key = ${legacy}` as ProjectFields[]).toEqual([
        { project: " ", session_key: legacy },
      ]);
      expect(await totals(d)).toEqual(before);
    });

    test("retains independent edits to the exact project and key left by retraction across sweeps", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const cases = [
        { session: "retracted-key-empty", before: " ", after: "" },
        { session: "retracted-key-null", before: "", after: null },
        { session: "retracted-key-whitespace", before: null, after: " \t " },
        { session: "retracted-project-edited", before: null, after: null },
        { session: "retracted-unchanged", before: " ", after: " " },
      ];
      for (const { session, before } of cases) {
        await addSession(d, { ref: session, cwd: repo() });
        await addRow(d, { ts, session });
        await d`UPDATE gateway_usage SET session_key = ${before} WHERE session_key = ${session}`;
      }
      expect((await catchUp(d)).rowsRecovered).toBe(cases.length);
      expect(await rollbackRecoveredProjects(d)).toMatchObject({ reverted: cases.length });
      const expected = await d`SELECT session_key AS session, expected_session_key AS key, expected_key_known AS known
                              FROM gateway_usage_project_recovery_rows ORDER BY session_key`;
      expect([...expected]).toEqual(cases.map(({ session, before }) => ({ session, key: before, known: true })));
      for (const { session, after } of cases) {
        await d`UPDATE gateway_usage SET session_key = ${after}, project = ${session.endsWith("edited") ? `${ORG}/manual` : null}
                WHERE historical_key LIKE ${`tr:claude:${ACCT}:${session}:%`}`;
      }

      expect(await recoverHistoricalProjects(d, { now: NOW })).toMatchObject({ rowsRecovered: 1, rowsRevised: 0 });
      await d`UPDATE gateway_usage SET project = '' WHERE historical_key LIKE 'tr:%:retracted-project-edited:%'`;
      const next = new Date(NOW.getTime() + 10 * 60_000);
      expect(await recoverHistoricalProjects(d, { now: next })).toMatchObject({ rowsRecovered: 0, rowsRevised: 0 });
      await rereadAll(d);
      expect(await catchUp(d)).toMatchObject({ rowsRecovered: 0, rowsRevised: 0 });
      for (const { session, after } of cases) {
        const unchanged = session.endsWith("unchanged");
        expect(await d`SELECT project, session_key FROM gateway_usage
                       WHERE historical_key LIKE ${`tr:claude:${ACCT}:${session}:%`}` as ProjectFields[]).toEqual([
          { project: unchanged ? LABEL : session.endsWith("edited") ? "" : null, session_key: unchanged ? session : after },
        ]);
      }
      expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_rows WHERE disposition = 'manual_override'`).toHaveLength(4);
    });

    for (const operation of ["recovery", "rollback"] as const) {
      test(`an independent Codex project edit alone invalidates spend evidence during ${operation} once`, async () => {
        const d = await open();
        await reset(d);
        const firstTs = "2026-06-02T11:00:00Z";
        for (const [session, ts] of [["codex-edited-first", firstTs], ["codex-edited-second", "2026-06-03T10:00:00Z"]] as const) {
          await addSession(d, { ref: session, kind: "codex", cwd: repo() });
          await addRow(d, { ts, session, provider: "codex", cost: null });
        }
        expect((await catchUp(d)).rowsRecovered).toBe(2);
        await d`UPDATE gateway_usage SET project = CASE WHEN session_key = 'codex-edited-first' THEN NULL ELSE 'acme-org/manual' END`;
        const setFreshState = async () => {
          await d`UPDATE gateway_usage_projects_state SET rolled_through = '2026-06-30', complete = true`;
          return await seedHistoryState(d);
        };
        const rollupState = () => d`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS day, complete FROM gateway_usage_projects_state`;
        const run = async () => {
          if (operation === "rollback") return await rollbackRecoveredProjects(d);
          await rereadAll(d);
          return await recoverHistoricalProjects(d, { now: NOW });
        };
        const historyState = await setFreshState();
        await d`CREATE OR REPLACE FUNCTION pg_temp.reject_history_invalidation() RETURNS trigger
                LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupt history invalidation'; END; $$`;
        await d`CREATE TRIGGER reject_history_invalidation BEFORE UPDATE OF reconcile_version ON gateway_usage_historical_history_state
                FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.reject_history_invalidation()`;
        try {
          await expect(run()).rejects.toThrow("interrupt history invalidation");
          expect([...await rollupState()]).toEqual([{ day: "2026-06-30", complete: true }]);
          expect(await readHistoryState(d)).toEqual(historyState);
          expect(await d`SELECT historical_key FROM gateway_usage_project_recovery_rows WHERE disposition = 'manual_override'`).toHaveLength(0);
        } finally {
          await d`DROP TRIGGER reject_history_invalidation ON gateway_usage_historical_history_state`;
        }
        expect(await run()).toMatchObject({ minTs: new Date(firstTs).toISOString(),
          ...(operation === "rollback" ? { reverted: 0, skippedChanged: 2 } : { rowsRecovered: 0, rowsRevised: 0 }) });
        expect([...await rollupState()]).toEqual([{ day: "2026-06-02", complete: false }]);
        expect(await readHistoryState(d)).toEqual([{ ...historyState[0], reconcile_version: 0 }]);
        await setFreshState();
        expect(await run()).toMatchObject({ minTs: null });
        expect([...await rollupState()]).toEqual([{ day: "2026-06-30", complete: true }]);
        expect(await readHistoryState(d)).toEqual(historyState);
        expect(await projectOf(d, "codex-edited-first", ACCT, "codex")).toEqual([null]);
        expect(await projectOf(d, "codex-edited-second", ACCT, "codex")).toEqual([`${ORG}/manual`]);
      });
    }

    test("Codex recovery and rollback invalidate history while preserving registry evidence", async () => {
      const d = await open();
      await reset(d);
      const session = "codex-recovered";
      await addSession(d, { ref: session, kind: "codex", cwd: repo() });
      await addRow(d, { ts: "2026-06-02T10:00:00Z", session, provider: "codex", cost: null });
      const historyState = await seedHistoryState(d);
      expect((await catchUp(d)).rowsRecovered).toBe(1);
      expect(await readHistoryState(d)).toEqual([{ ...historyState[0], reconcile_version: 0 }]);

      await seedHistoryState(d);
      expect((await rollbackRecoveredProjects(d)).reverted).toBe(1);
      expect(await readHistoryState(d)).toEqual([{ ...historyState[0], reconcile_version: 0 }]);

      await seedHistoryState(d);
      expect((await rollbackRecoveredProjects(d)).reverted).toBe(0);
      expect(await readHistoryState(d)).toEqual(historyState);
    });

    test("upgrade rewinds old Codex overrides without altering ledger rows or provenance", async () => {
      const d = await open();
      await reset(d);
      const historyState = await seedHistoryState(d);
      const snapshot = async () => ({
        ledger: [...await d`SELECT * FROM gateway_usage ORDER BY ts`],
        provenance: [...await d`SELECT * FROM gateway_usage_project_recovery_rows ORDER BY ts`],
        history: [...await d`SELECT * FROM gateway_usage_project_recovery_row_history ORDER BY ts`],
      });
      const cursor = async () => [...await d`SELECT zone, to_char(rolled_through, 'YYYY-MM-DD') AS day, complete
                                           FROM gateway_usage_projects_state ORDER BY zone`];
      for (const [provider, session, ts] of [
        ["codex", "recent-override", "2026-06-01T00:00:00Z"],
        ["claude", "unrelated-override", "2026-06-01T01:00:00Z"],
        ["codex", "older-override", "2026-06-03T01:00:00Z"],
        ["codex", "second-override", "2026-06-04T01:00:00Z"],
      ] as const) {
        await addRow(d, { ts, session, provider, project: "acme-org/manual", cost: null });
      }
      await d`INSERT INTO gateway_usage_project_recovery_rows
                (historical_key, ts, provider, identity, session_key, label, previous_project, version)
              SELECT historical_key, ts, provider, identity, session_key, ${LABEL}, ' ',
                     CASE session_key WHEN 'recent-override' THEN 5 WHEN 'older-override' THEN 2 ELSE 4 END
              FROM gateway_usage`;
      await d`UPDATE gateway_usage_project_recovery_rows SET disposition = 'manual_override'
              WHERE session_key IN ('recent-override', 'unrelated-override')`;
      await d.begin(async (tx) => { await tx.unsafe(spendRewindMigration); });
      expect(await readHistoryState(d)).toEqual(historyState);
      expect(await cursor()).toEqual([{ zone: "UTC", day: "2026-06-30", complete: true }]);

      await d`UPDATE gateway_usage_project_recovery_rows SET disposition = 'manual_override'
              WHERE session_key IN ('older-override', 'second-override')`;
      await d`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete)
              VALUES ('America/Los_Angeles', '2026-06-30', true), ('Etc/UTC', '2026-06-01', false)`;
      const before = await snapshot();
      await d.begin(async (tx) => { await tx.unsafe(spendRewindMigration); });
      expect(await readHistoryState(d)).toEqual([{ ...historyState[0], reconcile_version: 0 }]);
      expect(await cursor()).toEqual([
        { zone: "America/Los_Angeles", day: "2026-06-02", complete: false },
        { zone: "Etc/UTC", day: "2026-06-01", complete: false },
        { zone: "UTC", day: "2026-06-03", complete: false },
      ]);
      expect(await snapshot()).toEqual(before);
    });

    test("replays ownership and protocol migrations over existing columns, triggers and history", async () => {
      const d = await open();
      await d.begin(async (tx) => {
        await tx`CREATE SCHEMA project_recovery_migration_fixture`;
        await tx`SET LOCAL search_path = project_recovery_migration_fixture, public`;
        // Start with the ownership columns from a previously migrated database.
        await tx`CREATE TABLE project_recovery_migration_fixture.gateway_usage_project_recovery_rows
                 (LIKE public.gateway_usage_project_recovery_rows INCLUDING ALL)`;
        await tx`CREATE TABLE project_recovery_migration_fixture.gateway_usage_project_recovery_state
                 (LIKE public.gateway_usage_project_recovery_state INCLUDING ALL)`;
        await tx`ALTER TABLE project_recovery_migration_fixture.gateway_usage_project_recovery_rows
                 DROP COLUMN expected_key_known, DROP COLUMN expected_session_key`;
        // The connection's other tests use temp tables. Resolve the recovery tables in this schema first.
        await tx`SET LOCAL search_path = project_recovery_migration_fixture, pg_temp, public`;
        await tx.unsafe(ownershipMigration);
        await tx`INSERT INTO gateway_usage_project_recovery_rows
                 (historical_key, ts, provider, identity, session_key, label, key_recovered, previous_session_key, disposition, version)
                 VALUES ('tr:claude:acct-alpha:legacy-fixture:1', '2026-06-02T10:00:00Z', 'claude', 'acct-alpha',
                         'legacy-fixture', 'acme-org/acme-app', true, ' ', 'retracted', 4)`;
        await tx.unsafe(protocolMigration);
        const snapshot = async () => ({
          provenance: [...await tx`SELECT expected_session_key, expected_key_known, previous_key_known
                                    FROM gateway_usage_project_recovery_rows`],
          history: [...await tx`SELECT provenance FROM gateway_usage_project_recovery_row_history`],
        });
        const first = await snapshot();
        expect(first.provenance).toEqual([{ expected_session_key: "legacy-fixture", expected_key_known: true, previous_key_known: false }]);
        expect(first.history).toHaveLength(1);
        await tx.unsafe(ownershipMigration);
        await tx.unsafe(protocolMigration);
        expect(await snapshot()).toEqual(first);
        await tx`DROP SCHEMA project_recovery_migration_fixture CASCADE`;
      });
    });

    test("fences base-version cleanup, reassignment, revision and rollback between new passes", async () => {
      const d = await open();
      await reset(d);
      const ts = "2026-06-02T10:00:00Z";
      const session = "mixed-worker";
      const bounds = ["2026-06-02T00:00:00Z", "2026-06-03T00:00:00Z"];
      const applyParams = [...bounds, ["claude"], [ACCT], [session], [LABEL], [true], 2];
      await addSession(d, { ref: session, cwd: repo() });
      await addRow(d, { ts, session, keyless: true });
      const seeded = await d.unsafe(legacyApply, applyParams) as Array<{ changed: number }>;
      expect(seeded[0]?.changed).toBe(1);
      const tasks = ["gateway_usage_project_recovery_state", "gateway_usage_project_recovery_rows"];
      for (const table of tasks) {
        const triggers = await d`SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger
                                 WHERE tgname = 'require_project_recovery_protocol' AND tgrelid = ${`public.${table}`}::regclass` as Array<{ definition: string }>;
        expect(triggers).toHaveLength(1);
        await d.unsafe(triggers[0]!.definition.replace(`ON public.${table} `, `ON pg_temp.${table} `));
      }
      try {
        expect((await catchUp(d)).rowsRecovered).toBe(0);
        const snapshot = async () => ({
          ledger: [...await d`SELECT * FROM gateway_usage ORDER BY ts, historical_key`],
          provenance: [...await d`SELECT * FROM gateway_usage_project_recovery_rows ORDER BY ts, historical_key`],
          history: [...await d`SELECT * FROM gateway_usage_project_recovery_row_history ORDER BY archived_at`],
          cursor: [...await d`SELECT * FROM gateway_usage_project_recovery_state`],
        });
        const attemptLegacyWrites = async () => {
          const error = "historical project recovery requires write protocol 2";
          const before = await snapshot();
          await expect(d`INSERT INTO gateway_usage_project_recovery_state (id, version, done_through)
                         VALUES (1, 2, NULL) ON CONFLICT (id) DO NOTHING`).rejects.toThrow(error);
          await expect(d.unsafe(legacyCleanup, bounds)).rejects.toThrow(error);
          await expect(d.unsafe(legacyApply, applyParams)).rejects.toThrow(error);
          await expect(d.unsafe(legacyRevise, [...bounds, ["claude"], [ACCT], [session], [""], 2])).rejects.toThrow(error);
          await expect(d.unsafe(legacyRollback, [...bounds, 10])).rejects.toThrow(error);
          expect(await snapshot()).toEqual(before);
        };

        await attemptLegacyWrites();
        await d`UPDATE gateway_usage SET project = '', session_key = '' WHERE app = 'historical-ingest'`;
        await attemptLegacyWrites();
        // An older worker can still ingest a new row without a recovery protocol marker.
        await addRow(d, { ts, session: "mixed-new-ingest", project: LABEL });
        expect(await recoverHistoricalProjects(d, { now: NOW })).toMatchObject({ rowsRecovered: 0, rowsRevised: 0 });
        const after = await snapshot();
        expect(after.provenance).toHaveLength(1);
        expect(after.provenance[0]).toMatchObject({ disposition: "manual_override", version: 2 });
        expect(after.history).toHaveLength(1);
        expect(after.history[0]).toMatchObject({ provenance: { disposition: "active", version: 2, previous_key_known: false } });
        await attemptLegacyWrites();
        expect(await rollbackRecoveredProjects(d)).toMatchObject({ reverted: 0, skippedChanged: 0 });
        expect(await d`SELECT project, session_key FROM gateway_usage WHERE historical_key LIKE 'tr:%:mixed-worker:%'` as ProjectFields[]).toEqual([
          { project: "", session_key: "" },
        ]);
      } finally {
        for (const table of tasks) await d.unsafe(`DROP TRIGGER require_project_recovery_protocol ON ${table}`);
      }
    });

    test("late evidence for blank rows of an old day is found by the sweep", async () => {
      const d = await open();
      await reset(d);
      await addRow(d, { ts: "2026-06-01T10:00:00Z", session: "s-sweep-1" });
      await addRow(d, { ts: "2026-06-19T10:00:00Z", session: "s-sweep-2" });
      await catchUp(d);
      expect(await projectOf(d, "s-sweep-1")).toEqual([null]);
      await addSession(d, { ref: "s-sweep-1", cwd: repo() });
      // Caught up: the trailing days do not reach 1 June, the sweep does.
      const later = new Date(NOW.getTime() + 10 * 60_000);
      let recovered = 0;
      for (let i = 0; i < 3; i += 1) recovered += (await recoverHistoricalProjects(d, { now: new Date(later.getTime() + i * 10 * 60_000) })).rowsRecovered;
      expect(recovered).toBe(1);
      expect(await projectOf(d, "s-sweep-1")).toEqual([LABEL]);
    });

    test("roll back gives back only the pass's own writes", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "s-roll-one", cwd: repo() });
      for (let i = 0; i < 3; i += 1) await addRow(d, { ts: `2026-06-0${i + 1}T10:00:00Z`, session: "s-roll-one" });
      await addRow(d, { ts: "2026-06-04T10:00:00Z", session: "s-roll-one", keyless: true });
      await catchUp(d);
      const labelled = ((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${LABEL}`)[0] as { n: number }).n;
      expect(labelled).toBe(4);
      await d`UPDATE gateway_usage SET project = ${`${ORG}/manual`} WHERE historical_key = (SELECT historical_key FROM gateway_usage ORDER BY ts LIMIT 1)`;
      const before = await totals(d);
      const out = await rollbackRecoveredProjects(d);
      expect(out.reverted).toBe(3);
      expect(out.skippedChanged).toBe(1);
      expect(out.more).toBe(false);
      expect(await totals(d)).toEqual(before);
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${LABEL}`)[0] as { n: number }).n).toBe(0);
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${`${ORG}/manual`}`)[0] as { n: number }).n).toBe(1);
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE session_key IS NULL`)[0] as { n: number }).n).toBe(1);
      expect(await d`SELECT disposition FROM gateway_usage_project_recovery_rows ORDER BY ts` as Array<{ disposition: string }>).toEqual([
        { disposition: "manual_override" }, { disposition: "retracted" }, { disposition: "retracted" }, { disposition: "retracted" },
      ]);
    });

    test("a dense day continues from a keyset and always makes progress", async () => {
      const d = await open();
      await reset(d);
      // Two ambiguous sessions sort first and stay blank: a budget of two never gets stuck on them.
      for (const s of ["aaa-ambig-1", "aaa-ambig-2"]) {
        await addSession(d, { ref: s, generation: 0, cwd: repo() });
        await addSession(d, { ref: s, generation: 1, cwd: repo(OTHER) });
        await addRow(d, { ts: "2026-06-04T10:00:00Z", session: s });
      }
      for (const s of ["zzz-good-1", "zzz-good-2", "zzz-good-3"]) {
        await addSession(d, { ref: s, cwd: repo() });
        await addRow(d, { ts: "2026-06-04T10:00:00Z", session: s });
      }
      let passes = 0;
      let last = await recoverHistoricalProjects(d, { now: NOW, maxSessions: 2 });
      while (last.behind && passes < 30) { passes += 1; last = await recoverHistoricalProjects(d, { now: NOW, maxSessions: 2 }); }
      expect(last.behind).toBe(false);
      expect(passes).toBeGreaterThan(1);
      for (const s of ["zzz-good-1", "zzz-good-2", "zzz-good-3"]) expect(await projectOf(d, s)).toEqual([LABEL]);
      for (const s of ["aaa-ambig-1", "aaa-ambig-2"]) expect(await projectOf(d, s)).toEqual([null]);
      const { cats } = await categories(d);
      expect(cats.get("pending")).toBeUndefined();
      expect(cats.get("ambiguous_evidence")!.rows).toBe(2);
    });

    test("a statement timeout halves the work and the pass still progresses", async () => {
      const d = await open();
      await reset(d);
      for (const s of ["s-time-1", "s-time-2", "s-time-3", "s-time-4"]) {
        await addSession(d, { ref: s, cwd: repo() });
        await addRow(d, { ts: "2026-06-05T10:00:00Z", session: s });
      }
      // The hook is slow only while the session budget is above one: the budget 4 and 2 time out, 1 succeeds.
      const testHook = async (tx: SQL, info: { budget: number }) => {
        if (info.budget > 1) await tx.unsafe("SELECT pg_sleep(1)");
      };
      const opts = { now: NOW, maxSessions: 4, statementTimeoutMs: 250, testHook };
      // One attempt: rolled back, work halved, flagged.
      const one = await recoverHistoricalProjects(d, { ...opts, attempts: 1 });
      expect(one.timedOut).toBe(true);
      expect(one.behind).toBe(true);
      expect(((await d`SELECT work_budget FROM gateway_usage_project_recovery_state`)[0] as { work_budget: number }).work_budget).toBe(2);
      expect(((await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project IS NOT NULL`)[0] as { n: number }).n).toBe(0);
      // Retries inside one call reach a budget of one and finish it.
      let last = await recoverHistoricalProjects(d, { ...opts, attempts: 3 });
      expect(last.timedOut).toBeUndefined();
      for (let i = 0; i < 10 && last.behind; i += 1) last = await recoverHistoricalProjects(d, { ...opts, attempts: 3 });
      expect(last.behind).toBe(false);
      for (const s of ["s-time-1", "s-time-2", "s-time-3", "s-time-4"]) expect(await projectOf(d, s)).toEqual([LABEL]);
    });

    test("ledger totals, tokens and cost never change, and the statistics are recomputed, never accumulated", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "s-conserve", cwd: repo() });
      for (let i = 0; i < 5; i += 1) await addRow(d, { ts: `2026-06-0${i + 1}T10:00:00Z`, session: "s-conserve", tokens: 7 + i, cost: i === 2 ? null : 0.25 * (i + 1) });
      const before = await totals(d);
      await catchUp(d);
      const { diag } = await categories(d);
      const snapshot = JSON.stringify(diag.byMonthProviderCategory);
      for (let i = 0; i < 3; i += 1) {
        await rereadAll(d);
        await catchUp(d);
      }
      expect(await totals(d)).toEqual(before);
      expect(JSON.stringify((await readProjectRecoveryDiagnostics(d)).byMonthProviderCategory)).toBe(snapshot);
    });
  });

  describe("compressed chunk handling (fake TimescaleDB catalogue)", () => {
    test("a compressed day is read and counted but never changed, whatever the extension", async () => {
      const d = await open();
      if (((await d`SELECT to_regclass('timescaledb_information.chunks') IS NOT NULL AS ok`)[0] as { ok: boolean }).ok) {
        console.warn("fake-catalogue test skipped: the real TimescaleDB catalogue is present (the hypertable test below covers it)");
        return;
      }
      await reset(d);
      await d.unsafe(`CREATE SCHEMA timescaledb_information`);
      try {
        await d.unsafe(`CREATE TABLE timescaledb_information.chunks (hypertable_schema text, hypertable_name text, range_start timestamptz, range_end timestamptz, is_compressed boolean)`);
        const ns = (await d`SELECT n.nspname AS s FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('gateway_usage')`)[0] as { s: string };
        await d.unsafe(`INSERT INTO timescaledb_information.chunks VALUES ('${ns.s}', 'gateway_usage', '2026-06-01T00:00:00Z', '2026-06-03T00:00:00Z', true), ('${ns.s}', 'gateway_usage', '2026-06-03T00:00:00Z', '2026-06-10T00:00:00Z', false)`);
        await addSession(d, { ref: "s-compressed", cwd: repo() });
        await addRow(d, { ts: "2026-06-01T10:00:00Z", session: "s-compressed" });
        await addRow(d, { ts: "2026-06-02T10:00:00Z", session: "s-compressed" });
        await addRow(d, { ts: "2026-06-04T10:00:00Z", session: "s-compressed" });
        await catchUp(d);
        const rows = (await d`SELECT to_char(ts, 'YYYY-MM-DD') AS day, project FROM gateway_usage ORDER BY ts`) as Array<{ day: string; project: string | null }>;
        expect(rows.map((r) => `${r.day}:${r.project}`)).toEqual(["2026-06-01:null", "2026-06-02:null", `2026-06-04:${LABEL}`]);
        const { diag, cats } = await categories(d);
        expect(cats.get("compressed_chunk")!.rows).toBe(2);
        expect(cats.get("recovered")!.rows).toBe(1);
        expect(diag.compression).toEqual({ compressedChunks: 1, policy: false });
        // The chunk is decompressed: the sweep finds the days and recovers them.
        await d`UPDATE timescaledb_information.chunks SET is_compressed = false`;
        let recovered = 0;
        for (let i = 0; i < 4; i += 1) recovered += (await recoverHistoricalProjects(d, { now: new Date(NOW.getTime() + (i + 1) * 10 * 60_000) })).rowsRecovered;
        expect(recovered).toBe(2);
        expect(await projectOf(d, "s-compressed")).toEqual([LABEL]);
      } finally {
        await d.unsafe(`DROP SCHEMA timescaledb_information CASCADE`);
      }
    });
  });

  // The hypertable path: the production ledger is a TimescaleDB hypertable that may be compressed. The CI database image has the extension.
  // The temp tables above are plain tables, so this test builds the whole schema in its own schema with the migrator.
  const hasTimescale = async (): Promise<boolean> => {
    const probe = new SQL(url, { max: 1 });
    try {
      return ((await probe`SELECT count(*)::int AS n FROM pg_available_extensions WHERE name = 'timescaledb'`)[0] as { n: number }).n > 0;
    } finally {
      await probe.close();
    }
  };
  describe("historical project recovery on a TimescaleDB hypertable", () => {
    test("reads a compressed day without changing it and recovers an uncompressed one", async () => {
      if (!(await hasTimescale())) {
        console.warn("project-recovery hypertable test skipped: the timescaledb extension is not available in this database");
        return;
      }
      const schema = `project_recovery_synthetic_fixture_${process.pid}`;
      const s = new SQL(url, { max: 1 });
      try {
        await migrate(url);
        await s.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await s.unsafe(`CREATE SCHEMA ${schema}`);
        // The other tables are temp tables; the ledger is a real hypertable in its own schema, which comes first in the search path.
        for (const table of TABLES.filter((t) => t !== "gateway_usage")) await s.unsafe(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
        await s.unsafe(`SET search_path = ${schema}, public`);
        await s.unsafe(`CREATE TABLE gateway_usage (LIKE public.gateway_usage INCLUDING ALL)`);
        await s.unsafe(`SELECT create_hypertable('gateway_usage', 'ts')`);
        await s`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC', '2026-06-30', true)`;
        await s`INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, identity, session_ref, cwd, head_sha256)
                VALUES ('node-a', '/srv/fixture-root', 'rel/claude/acct-alpha/s-hyper-1.jsonl', 0, 'claude', 'fixture', 'acct-alpha', 's-hyper-1', ${repo()}, 'fixture-head')`;
        const insert = async (ts: string, key: string) => s`
          INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status,
                                     latency_ms, streamed, session_key, historical_key)
          VALUES (${ts}, 'historical-ingest', 'claude', 'acct-alpha', 'model-a', 5, 5, 1, 1, 0.1, 'ok', 200, 0, false, 's-hyper-1', ${key})`;
        await insert("2026-03-02T10:00:00Z", "tr:claude:acct-alpha:s-hyper-1:1");
        await insert("2026-06-10T10:00:00Z", "tr:claude:acct-alpha:s-hyper-1:2");
        // Compress the old chunk, as a production policy does.
        let compressed = false;
        let failure = "";
        // The ledger has a unique index on (historical_key, ts): try the segment settings that such an index allows.
        for (const settings of ["timescaledb.compress", "timescaledb.compress, timescaledb.compress_segmentby = 'historical_key'"]) {
          try {
            await s.unsafe(`ALTER TABLE gateway_usage SET (${settings})`);
            await s.unsafe(`SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks('gateway_usage', older_than => '2026-05-01'::timestamptz) c`);
            compressed = true;
            break;
          } catch (err) {
            failure = (err as Error).message;
          }
        }
        if (!compressed) {
          // Compression is not available on this build of the extension (for example the community licence is missing): nothing to prove here.
          console.warn(`project-recovery hypertable test skipped: could not compress a chunk (${failure})`);
          return;
        }
        let last = await recoverHistoricalProjects(s, { now: NOW });
        for (let i = 0; i < 40 && last.behind; i += 1) last = await recoverHistoricalProjects(s, { now: NOW });
        expect(last.behind).toBe(false);
        const rows = (await s`SELECT project FROM gateway_usage ORDER BY ts`) as Array<{ project: string | null }>;
        expect(rows.map((r) => r.project)).toEqual([null, LABEL]);
        const diag = await s.begin(async (tx) => readProjectRecoveryDiagnostics(tx));
        expect(diag.compression?.compressedChunks).toBeGreaterThanOrEqual(1);
        const cats = new Set(diag.byMonthProviderCategory.map((r) => r.category));
        expect(cats.has("compressed_chunk")).toBe(true);
        expect(cats.has("recovered")).toBe(true);
      } finally {
        await s.unsafe(`SET search_path = public`).catch(() => {});
        await s.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        await s.close();
      }
    });
  });
}
