import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { migrate } from "../../src/gateway/pg-store.ts";
import { PROJECT_RECOVERY_VERSION, readProjectRecoveryDiagnostics, recoverHistoricalProjects } from "../../src/gateway/project-recovery-pg.ts";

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

  let db: SQL | undefined;
  const open = async (): Promise<SQL> => {
    if (db) return db;
    await migrate(url);
    db = new SQL(url, { max: 1 });
    for (const table of [
      "gateway_apps", "gateway_usage", "gateway_usage_projects_state", "gateway_usage_projects_daily", "ais_transcript_file", "ais_session_file",
      "ais_session_path", "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_stats",
    ]) {
      await db.unsafe(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
    return db;
  };
  afterAll(async () => {
    await db?.close();
  });

  let seq = 0;
  const addRow = async (d: SQL, o: { ts: string; key?: string | null; session: string | null; project?: string | null; tokens?: number; cost?: number | null; app?: string }) => {
    seq += 1;
    await d`
      INSERT INTO gateway_usage (ts, app, provider, identity, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, status, http_status,
                                 latency_ms, streamed, session_key, project, historical_key)
      VALUES (${o.ts}, ${o.app ?? "historical-ingest"}, 'claude', 'recovery-fixture', 'model-a', ${o.tokens ?? 10}, ${o.tokens ?? 10}, 1, 2,
              ${o.cost === undefined ? 0.5 : o.cost}, 'ok', 200, 0, false, ${o.session}, ${o.project ?? null}, ${o.key === undefined ? `tr:fixture-${seq}` : o.key})`;
  };
  const addSession = async (d: SQL, o: { ref: string; cwd?: string | null; project?: string | null; generation?: number; parent?: string | null }) => {
    await d`
      INSERT INTO ais_session_file (node, root, rel_path, generation, kind, origin, session_ref, parent_ref, cwd, project, head_sha256)
      VALUES ('node-a', '/srv/fixture-root', ${`rel/${o.ref}-${o.generation ?? 0}.jsonl`}, ${o.generation ?? 0}, 'claude', 'fixture',
              ${o.ref}, ${o.parent ?? null}, ${o.cwd ?? null}, ${o.project ?? null}, 'fixture-head')`;
  };
  const totals = async (d: SQL) =>
    (await d`SELECT count(*)::int AS n, COALESCE(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0)::bigint AS tokens, COALESCE(sum(est_cost_usd), 0) AS cost FROM gateway_usage`)[0] as {
      n: number; tokens: number | string; cost: number | string;
    };
  const projectOf = async (d: SQL, session: string) =>
    ((await d`SELECT DISTINCT project FROM gateway_usage WHERE session_key = ${session} AND historical_key LIKE 'tr:%'`) as Array<{ project: string | null }>).map((r) => r.project);
  const reset = async (d: SQL) => {
    for (const table of ["gateway_usage", "ais_session_file", "ais_session_path", "ais_transcript_file", "gateway_usage_project_recovery_state", "gateway_usage_project_recovery_stats", "gateway_usage_projects_state"]) {
      await d.unsafe(`DELETE FROM ${table}`);
    }
    await d`INSERT INTO gateway_usage_projects_state (zone, rolled_through, complete) VALUES ('UTC', '2026-06-30', true)`;
  };

  describe("historical project recovery (database)", () => {
    test("recovers proven matches, keeps ambiguities and host-only days blank, conserves totals and is idempotent", async () => {
      const d = await open();
      await reset(d);
      // Explicit evidence: a canonical repository folder.
      await addSession(d, { ref: "known-1", cwd: `/srv/repositories/${ORG}/${REPO}` });
      // A canonical task worktree folder.
      await addSession(d, { ref: "s-canonical", cwd: `/srv/repositories/.worktrees/${ORG}/task-a/${REPO}/src` });
      // A newer copy has no folder, an older copy has one: every copy counts.
      await addSession(d, { ref: "s-generations", generation: 0, cwd: `/srv/repositories/${ORG}/${REPO}` });
      await addSession(d, { ref: "s-generations", generation: 1 });
      // Two copies name two different repositories: ambiguous.
      await addSession(d, { ref: "s-ambiguous", generation: 0, cwd: `/srv/repositories/${ORG}/${REPO}` });
      await addSession(d, { ref: "s-ambiguous", generation: 1, cwd: `/srv/repositories/${ORG}/other-app` });
      // A home folder: a record exists but no repository can be read.
      await addSession(d, { ref: "s-home", cwd: "/home/fixture-user" });
      // A session record with no folder at all.
      await addSession(d, { ref: "s-nofolder" });
      // Parent evidence.
      await addSession(d, { ref: "s-parent", cwd: `/srv/repositories/${ORG}/${REPO}` });
      await addSession(d, { ref: "s-child", parent: "s-parent" });

      const days = ["2026-06-01T10:00:00Z", "2026-06-02T10:00:00Z"];
      for (const ts of days) {
        for (const s of ["s-canonical", "s-generations", "s-ambiguous", "s-home", "s-nofolder", "s-child", "s-unknown"]) await addRow(d, { ts, session: s });
      }
      await addRow(d, { ts: days[0]!, session: null }); // no session key
      await addRow(d, { ts: days[0]!, session: null, key: "hh:claude:host-only", cost: 7 }); // host-only day
      await addRow(d, { ts: days[0]!, session: "s-kept", project: `${ORG}/kept-label` }); // a non-blank label stays
      await addRow(d, { ts: days[0]!, session: "s-canonical", app: "live-fixture", key: null }); // a live row is never touched
      await addRow(d, { ts: days[1]!, session: "s-canonical", cost: null }); // an unpriced row stays unpriced

      const before = await totals(d);
      const first = await recoverHistoricalProjects(d, { now: NOW });
      expect(first.skipped).toBe(false);
      expect(first.rowsRecovered).toBeGreaterThan(0);
      const after = await totals(d);
      expect(after.n).toBe(before.n);
      expect(Number(after.tokens)).toBe(Number(before.tokens));
      expect(Number(after.cost)).toBeCloseTo(Number(before.cost), 9);

      expect(await projectOf(d, "s-canonical")).toContain(`${ORG}/${REPO}`);
      expect(await projectOf(d, "s-generations")).toEqual([`${ORG}/${REPO}`]);
      expect(await projectOf(d, "s-child")).toEqual([`${ORG}/${REPO}`]);
      expect(await projectOf(d, "s-ambiguous")).toEqual([null]);
      expect(await projectOf(d, "s-home")).toEqual([null]);
      expect(await projectOf(d, "s-nofolder")).toEqual([null]);
      expect(await projectOf(d, "s-unknown")).toEqual([null]);
      const live = (await d`SELECT project FROM gateway_usage WHERE app = 'live-fixture'`) as Array<{ project: string | null }>;
      expect(live.map((r) => r.project)).toEqual([null]);
      const kept = (await d`SELECT count(*)::int AS n FROM gateway_usage WHERE project = ${`${ORG}/kept-label`}`)[0] as { n: number };
      expect(kept.n).toBe(1);
      const unpriced = (await d`SELECT project FROM gateway_usage WHERE est_cost_usd IS NULL`) as Array<{ project: string | null }>;
      expect(unpriced.map((r) => r.project)).toEqual([`${ORG}/${REPO}`]);
      expect(((await d`SELECT project FROM gateway_usage WHERE historical_key LIKE 'hh:%'`)[0] as { project: string | null }).project).toBeNull();
      expect(((await d`SELECT project FROM gateway_usage WHERE session_key IS NULL AND historical_key LIKE 'tr:%'`)[0] as { project: string | null }).project).toBeNull();

      // The roll-up restarts at the earliest recovered day.
      const state = (await d`SELECT to_char(rolled_through, 'YYYY-MM-DD') AS d, complete FROM gateway_usage_projects_state`)[0] as { d: string; complete: boolean };
      expect(state.complete).toBe(false);
      expect(state.d <= "2026-06-01").toBe(true);

      const diag = await readProjectRecoveryDiagnostics(d);
      const cats = new Map<string, number>();
      for (const r of diag.byMonthProviderCategory) cats.set(r.category, (cats.get(r.category) ?? 0) + r.rows);
      expect(cats.get("ambiguous_evidence")).toBe(2);
      expect(cats.get("host_history_only")).toBe(1);
      expect(cats.get("no_session_key")).toBe(1);
      expect(cats.get("no_session_record")).toBe(2);
      expect(cats.get("folder_not_attributable")).toBe(2);
      expect(cats.get("no_folder_evidence")).toBe(2);
      expect(cats.get("recovered")).toBe(first.rowsRecovered);
      // No raw identifier, folder or label in the diagnostics.
      const text = JSON.stringify(diag);
      for (const raw of ["s-canonical", "s-ambiguous", "fixture-user", "/srv/", ORG, REPO, "recovery-fixture"]) expect(text).not.toContain(raw);

      // A second full read finds nothing to change: no new rows, same totals, same statistics.
      await d`UPDATE gateway_usage_project_recovery_state SET done_through = NULL`;
      const second = await recoverHistoricalProjects(d, { now: NOW });
      expect(second.rowsRecovered).toBe(0);
      expect(await totals(d)).toEqual(after);
      const diag2 = await readProjectRecoveryDiagnostics(d);
      expect(diag2.byMonthProviderCategory).toEqual(diag.byMonthProviderCategory);
      expect(diag2.stateVersion).toBe(PROJECT_RECOVERY_VERSION);
    });

    test("ledger siblings and a window larger than the session bound", async () => {
      const d = await open();
      await reset(d);
      await addSession(d, { ref: "known-2", cwd: `/srv/repositories/${ORG}/${REPO}` });
      // A live header names the project of the session: its blank historical rows follow it.
      await addRow(d, { ts: "2026-06-03T10:00:00Z", session: "s-sibling", project: `${ORG}/${REPO}`, key: null, app: "live-fixture" });
      await addRow(d, { ts: "2026-06-03T11:00:00Z", session: "s-sibling" });
      // Two siblings that disagree: ambiguous.
      await addRow(d, { ts: "2026-06-03T10:00:00Z", session: "s-split-a", project: `${ORG}/${REPO}`, key: null, app: "live-fixture" });
      await addRow(d, { ts: "2026-06-03T10:05:00Z", session: "s-split-a", project: `${ORG}/other-app`, key: null, app: "live-fixture" });
      await addRow(d, { ts: "2026-06-03T11:00:00Z", session: "s-split-a" });
      // Two sessions on two days with a bound of one session per pass: the window is halved.
      await addSession(d, { ref: "s-day1", cwd: `/srv/repositories/${ORG}/${REPO}` });
      await addSession(d, { ref: "s-day2", cwd: `/srv/repositories/${ORG}/${REPO}` });
      await addRow(d, { ts: "2026-06-04T10:00:00Z", session: "s-day1" });
      await addRow(d, { ts: "2026-06-05T10:00:00Z", session: "s-day2" });

      const run1 = await recoverHistoricalProjects(d, { now: NOW, windowDays: 8, maxSessions: 1 });
      expect(run1.skipped).toBe(false);
      expect(run1.behind).toBe(true);
      for (let i = 0; i < 12; i += 1) await recoverHistoricalProjects(d, { now: NOW, windowDays: 8, maxSessions: 1 });
      expect(await projectOf(d, "s-sibling")).toEqual([`${ORG}/${REPO}`]);
      expect(await projectOf(d, "s-split-a")).toEqual([null]);
      expect(await projectOf(d, "s-day1")).toEqual([`${ORG}/${REPO}`]);
      expect(await projectOf(d, "s-day2")).toEqual([`${ORG}/${REPO}`]);
    });
  });
}
