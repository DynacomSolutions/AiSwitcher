import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SQL } from "bun";
import { classifyStatement } from "../../src/gateway/pg-statement-class.ts";
import { HYPERTABLE_SCAN_GUARDS_SQL } from "../../src/gateway/hypertable-guards-pg.ts";
import { collectExplicitProjectLabels } from "../../src/gateway/pg-store.ts";
import { loadProjectKnowledge, resetProjectKnowledgeCache } from "../../src/gateway/project-knowledge-pg.ts";
import { isStatementTimeout, projectLabelFromSession, PROJECTS_ROLLUP_INSERT_SQL, PROJECTS_ROLLUP_WIDE_TRAIL_DAYS, readProjectSessions, rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";
import { runToolsRollupPasses } from "../../src/gateway/serve.ts";
import { rollupIncompleteProjectZone } from "../../src/server/historical-ingest.ts";

/**
 * A fake SQL client for a first backfill of a busy ledger: a chunk longer than `limitDays` ends with a statement timeout (SQLSTATE 57014).
 * It records the length of every chunk that was written.
 */
function fakeSql(limitDays: number): { sql: SQL; written: number[]; tried: number[] } {
  const written: number[] = [];
  const tried: number[] = [];
  const days = (a: unknown, b: unknown): number => Math.round((Date.parse(String(b)) - Date.parse(String(a))) / 86_400_000);
  const run = (text: string): unknown[] => {
    if (text.includes("pg_try_advisory_xact_lock")) return [{ got: true }];
    if (text.includes("SELECT to_char(rolled_through") || text.includes("INSERT INTO gateway_usage_projects_state")) {
      return [{ rolled_through: "2026-01-01", revision: "1" }];
    }
    if (text.includes("RETURNING xmin::text AS revision")) return [{ revision: "1" }];
    if (text.includes("SET complete = true")) return [{ zone: "UTC" }];
    return [];
  };
  const tag = (strings: TemplateStringsArray): Promise<unknown[]> => Promise.resolve(run(strings.join("?")));
  const tx = Object.assign(tag, {
    unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
      if (text.includes("INSERT INTO gateway_usage_projects_daily")) {
        const n = days(vals[1], vals[2]);
        tried.push(n);
        if (n > limitDays) return Promise.reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
        written.push(n);
      }
      return Promise.resolve([]);
    },
  });
  const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) });
  return { sql: sql as unknown as SQL, written, tried };
}

const NOW = new Date("2026-01-10T05:00:00.000Z");

test("a chunk that hits the statement timeout is halved and the rollup goes on", async () => {
  const f = fakeSql(2);
  const r = await rollupProjectsDaily(f.sql, { zone: "UTC", now: NOW, chunkDays: 7, maxChunks: 20 });
  expect(r).toMatchObject({ behind: false, skipped: false, rolledThrough: "2026-01-11" });
  expect(f.tried.slice(0, 3)).toEqual([7, 3, 1]);
  expect(f.written.reduce((a, b) => a + b, 0)).toBe(10);
});

test("a one day chunk that still times out is an error, not a loop", async () => {
  await expect(rollupProjectsDaily(fakeSql(0).sql, { zone: "UTC", now: NOW, chunkDays: 7, maxChunks: 20 })).rejects.toThrow(/statement timeout/u);
});

test("isStatementTimeout reads the SQLSTATE and the message", () => {
  expect(isStatementTimeout(Object.assign(new Error("x"), { code: "57014" }))).toBe(true);
  expect(isStatementTimeout(new Error("canceling statement due to statement timeout"))).toBe(true);
  expect(isStatementTimeout(new Error("deadlock"))).toBe(false);
});

describe("session-based project attribution helpers", () => {
  test("projectLabelFromSession normalises stored project or cwd to lower-case org/repo", () => {
    expect(projectLabelFromSession("Acme/Widget", null)).toBe("acme/widget");
    expect(projectLabelFromSession("Acme/.Dotfiles", null)).toBe("acme/.dotfiles");
    expect(projectLabelFromSession("  Group/Sub/Widget  ", "/srv/repositories/other/repo")).toBe("group/sub/widget");
    expect(projectLabelFromSession(null, "/srv/repositories/.worktrees/Org-A/task-1/Repo-X/src")).toBe("org-a/repo-x");
    expect(projectLabelFromSession(null, "/srv/repositories/.worktrees/Org-A/task-1/.dotfiles/src")).toBe("org-a/.dotfiles");
    expect(projectLabelFromSession("", "/srv/repositories/.worktrees/Org-A/.base/Repo-X")).toBe("org-a/repo-x");
    expect(projectLabelFromSession(undefined, "/srv/repositories/Org-A/Repo-X")).toBe("org-a/repo-x");
    expect(projectLabelFromSession(undefined, "/srv/repositories/Org-A/.ais")).toBe("org-a/.ais");
    expect(projectLabelFromSession(undefined, "/srv/Projects/repositories/Org-A/Repo-X/src")).toBe("org-a/repo-x");
  });

  test("projectLabelFromSession rejects invalid project shapes and non-repository folders", () => {
    expect(projectLabelFromSession("single-segment", null)).toBeUndefined();
    expect(projectLabelFromSession(".hidden/repo", null)).toBeUndefined();
    expect(projectLabelFromSession("../etc/passwd", null)).toBeUndefined();
    expect(projectLabelFromSession("a/b/c/d", null)).toBeUndefined();
    expect(projectLabelFromSession(null, "/srv/repositories/org-a/.git")).toBeUndefined();
    expect(projectLabelFromSession(null, "/srv/repositories/.data/org-a/repo-x")).toBeUndefined();
    expect(projectLabelFromSession(null, "/srv/repositories/.worktrees/org-a/task-1")).toBeUndefined();
    expect(projectLabelFromSession(null, "/workspace/Org-A/Repo-X/src")).toBeUndefined();
    expect(projectLabelFromSession(null, "/srv/projects/Org-A/Repo-X")).toBeUndefined();
    expect(projectLabelFromSession(null, "/var/work/scratch")).toBeUndefined();
    expect(projectLabelFromSession(null, null)).toBeUndefined();
  });

  test("the rollup SQL uses UTC evidence bounds, account-scoped sessions and UTC hour keys", () => {
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("g.provider = k.provider AND g.identity = k.identity AND g.session_key = k.session_key");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("g.ts >= (k.evidence_day - 7)::timestamp AT TIME ZONE 'UTC'");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("g.ts < (k.evidence_day + 2)::timestamp AT TIME ZONE 'UTC'");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("CASE WHEN NOT COALESCE(ap.ambiguous, false) AND ls.project_count = 1 THEN ls.project END");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("ap.identity = r.identity AND ap.session_key = r.session_key");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("lower(trim(ga.default_project))");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("app_identity_day_projects AS (");
    expect(PROJECTS_ROLLUP_INSERT_SQL).not.toContain("app_day_projects AS (");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("date_trunc('hour', r.ts, 'UTC') AND wp.keyed = (r.session_key IS NOT NULL)");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("'\\1', 'i'");
  });

  test("UTC hour labels distinguish keyed usage from keyless pool usage", async () => {
    let capturedByHour: unknown = [];
    const tag = (strings: TemplateStringsArray): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve([{ rolled_through: "2026-12-03", revision: "1" }]);
      if (text.includes("RETURNING xmin::text AS revision")) return Promise.resolve([{ revision: "1" }]);
      if (text.includes("FROM ais_session_file f")) {
        return Promise.resolve([{
          provider: "gemini", identity: "agy-host", pool: null, project_key: "/srv/repositories/Acme/IstRepo",
          start_ts: "2026-12-03T18:00:00.000Z", end_ts: "2026-12-03T18:55:00.000Z", weight: 10_000,
        }]);
      }
      return Promise.resolve([]);
    };
    const bucket = "2026-12-03T18:00:00.000Z";
    const day = "2026-12-03";
    const tx = Object.assign(tag, {
      unsafe: async (text: string, vals: unknown[] = []): Promise<unknown[]> => {
        if (text.includes("SELECT DISTINCT provider, identity, date_trunc")) {
          return [false, true].map((keyed) => ({ provider: "gemini", identity: "gem-1", day, bucket, keyed }));
        }
        if (text.includes("INSERT INTO gateway_usage_projects_daily")) capturedByHour = JSON.parse(String(vals[4]));
        return [];
      },
    });
    const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
    await rollupProjectsDaily(sql, { zone: "Asia/Kolkata", now: new Date("2026-12-04T06:00:00.000Z"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(capturedByHour).toEqual([{ provider: "gemini", identity: "gem-1", bucket, keyed: false, project: "acme/istrepo" }]);
  });

  test("wide trail covers 14 days and migration 0054 indexes window lookups and rewinds full history", () => {
    expect(PROJECTS_ROLLUP_WIDE_TRAIL_DAYS).toBe(14);
    const m52 = readFileSync(new URL("../../src/gateway/migrations/0052_usage_projects_rebackfill_14d.sql", import.meta.url), "utf8");
    expect(m52).toContain("UPDATE gateway_usage_projects_state");
    const m53 = readFileSync(new URL("../../src/gateway/migrations/0053_usage_projects_attribution_99pct.sql", import.meta.url), "utf8");
    expect(m53).toContain("ALTER TABLE ais_transcript_file ADD COLUMN IF NOT EXISTS detected_project text");
    expect(m53).toContain("UPDATE gateway_usage_projects_state");
    expect(m53).toContain("- 14");
    expect(m53).toContain("complete = false");
    const m54 = readFileSync(new URL("../../src/gateway/migrations/0054_usage_projects_all_history_backfill.sql", import.meta.url), "utf8");
    expect(m54).toContain("ais_transcript_file_tool_window");
    expect(m54).toContain("ais_session_file_kind_window");
    expect(m54).toContain("UPDATE gateway_usage_projects_state");
    expect(m54).toContain("min(ts) AT TIME ZONE s.zone");
    expect(m54).not.toContain("- 14");
    expect(m54).toContain("complete = false");
    const serve = readFileSync(new URL("../../src/gateway/serve.ts", import.meta.url), "utf8");
    expect(serve).toContain("rollupProjectsDaily(toolsZone, wide ? { trailDays: PROJECTS_ROLLUP_WIDE_TRAIL_DAYS } : {})");
  });

  test("multi-month full-history backfill advances across 90 days in bounded chunks without stalling", async () => {
    const writtenRanges: Array<[string, string]> = [];
    let rolledThrough: string | null = "2026-09-01";
    let completed = false;
    const tag = (strings: TemplateStringsArray, ...vals: unknown[]): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve(rolledThrough ? [{ rolled_through: rolledThrough, revision: "1" }] : []);
      if (text.includes("SET rolled_through = greatest")) {
        rolledThrough = String(vals[0]);
        return Promise.resolve([{ revision: "1" }]);
      }
      if (text.includes("SET complete = true")) {
        completed = true;
        return Promise.resolve([{ zone: "UTC" }]);
      }
      return Promise.resolve([]);
    };
    const tx = Object.assign(tag, {
      unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
        if (text.includes("INSERT INTO gateway_usage_projects_daily")) {
          writtenRanges.push([String(vals[1]), String(vals[2])]);
        }
        return Promise.resolve([]);
      },
    });
    const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
    const now = new Date("2026-12-08T07:00:00.000Z");
    let ticks = 0;
    let res = await rollupProjectsDaily(sql, { zone: "UTC", now, chunkDays: 7, maxChunks: 2 });
    while (res.behind && ticks < 20) {
      ticks += 1;
      res = await rollupProjectsDaily(sql, { zone: "UTC", now, chunkDays: 7, maxChunks: 2 });
    }
    expect(res.behind).toBe(false);
    expect(res.skipped).toBe(false);
    expect(res.rolledThrough).toBe("2026-12-09");
    expect(completed).toBe(true);
    expect(writtenRanges[0]).toEqual(["2026-09-01", "2026-09-08"]);
    expect(writtenRanges.at(-1)?.[1]).toBe("2026-12-09");
    expect(writtenRanges.length).toBeGreaterThanOrEqual(14);
  });

  test("automatically rewinds rolled_through when newly enriched transcript metadata lands after updated_at", async () => {
    const writtenRanges: Array<[string, string]> = [];
    let rolledThrough = "2026-12-09";
    const rewound: string[] = [];
    const tag = (strings: TemplateStringsArray, ...vals: unknown[]): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) {
        return Promise.resolve([{ rolled_through: rolledThrough, updated_at: "2026-12-08T08:00:00.000Z", revision: "1" }]);
      }
      if (text.includes("metadata_updated_at >")) return Promise.resolve([{ day: "2026-11-20" }]);
      if (text.includes("min(ts)")) return Promise.resolve([{ day: "2026-11-02" }]);
      if (text.includes("SET rolled_through = LEAST")) {
        rewound.push(String(vals[0]));
        rolledThrough = String(vals[0]);
        return Promise.resolve([{ revision: "1" }]);
      }
      if (text.includes("SET rolled_through = greatest")) {
        rolledThrough = String(vals[0]);
        return Promise.resolve([{ revision: "1" }]);
      }
      return Promise.resolve([]);
    };
    const tx = Object.assign(tag, {
      unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
        if (text.includes("INSERT INTO gateway_usage_projects_daily")) {
          writtenRanges.push([String(vals[1]), String(vals[2])]);
        }
        return Promise.resolve([]);
      },
    });
    const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
    const res = await rollupProjectsDaily(sql, { zone: "UTC", now: new Date("2026-12-08T09:00:00.000Z"), chunkDays: 7, maxChunks: 1 });
    expect(rewound).toEqual(["2026-11-20"]);
    expect(writtenRanges).toEqual([["2026-11-20", "2026-11-27"]]);
    expect(res.behind).toBe(true);
    expect(res.rolledThrough).toBe("2026-11-27");
  });

  test("repo-scoped and ambiguous session evidence blocks weaker fallbacks", () => {
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("(ap.session_key IS NOT NULL OR COALESCE(ls.project_count > 1, false)) AS is_known_session");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("CASE WHEN ap.session_key IS NULL AND COALESCE(ls.project_count, 0) < 2");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("CASE WHEN rp.session_key IS NULL THEN aidp.project END");
  });

  test("archiveProjects marks unresolved repo-scoped archive sessions with project null while leaving org roots open for fallback", async () => {
    let capturedBySession: Array<{ provider: string; identity: string; session_key: string; project: string | null; ambiguous?: boolean }> = [];
    const tag = (strings: TemplateStringsArray): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve([{ rolled_through: "2026-12-03", revision: "1" }]);
      if (text.includes("RETURNING xmin::text AS revision")) return Promise.resolve([{ revision: "1" }]);
      // Explicit evidence only: the labels of live request headers. The rolled-up table is never read back.
      if (text.includes("COALESCE(app, '') <> 'historical-ingest'")) {
        return Promise.resolve([{ project: "acme/widget" }, { project: "acme/app" }]);
      }
      return Promise.resolve([]);
    };
    const tx = Object.assign(tag, {
      unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
        if (text.includes("JOIN ais_session_path p")) {
          expect(text.match(/FROM gateway_usage\b/g)).toHaveLength(1);
          expect(text.match(/FROM missing k/g)).toHaveLength(3);
          const copy = { source: "copy", provider: "claude", identity: "fixture-account", session_key: "copy", root: "archive",
            file_identity: "fixture-account", copy_root: "archive",
            copy_path: "claude/fixture-account/projects/%2Fsrv%2Frepositories%2Facme%2Fwidget/copy.jsonl", copy_pool: null };
          const copies = [copy, { ...copy, identity: "other" }, { ...copy, session_key: "other" },
            { ...copy, file_identity: "other", session_key: "foreign", copy_path: copy.copy_path.replace("copy.jsonl", "foreign.jsonl") }];
          const file = { source: "file",
            provider: "claude", identity: "fixture-account", file_identity: "fixture-account", root: "fixture-root",
            rel_path: "claude/fixture-account/projects/%2Fsrv%2Frepositories%2Facme%2Fwidget/session.jsonl",
            project: null, cwd: null, pool: null,
          };
          const files = [
            { ...file, session_key: "session" },
            { ...file, session_key: "session" },
            { ...file, session_key: "foreign-session" },
            { ...file, session_key: "session", file_identity: "foreign-account", project: "acme/app" },
            { ...file, session_key: "conflict", rel_path: file.rel_path.replace("session.jsonl", "conflict.jsonl") },
          ];
          const transcripts = [
            { provider: "claude", identity: "fixture-account", session_key: "conflict", project_key: "_", detected_project: "acme/app" },
            { provider: "claude", identity: "fixture-account", session_key: "sess-known", project_key: "-srv-repositories--worktrees-Acme-task-9-Widget" },
            { provider: "claude", identity: "fixture-account", session_key: "sess-unknown-repo", project_key: "-srv-repositories--worktrees-Acme-task-9-my-repo" },
            { provider: "claude", identity: "fixture-account", session_key: "sess-prefix", project_key: "-srv-repositories-acme-app-server" },
            { provider: "claude", identity: "fixture-account", session_key: "sess-org-root", project_key: "-srv-repositories-acme" },
            { provider: "claude", identity: "fixture-account", session_key: "sess-home", project_key: "-home-user" },
          ];
          return Promise.resolve([...files, ...copies, ...transcripts.map(row => ({ ...row, source: "transcript" }))]);
        }
        if (text.includes("INSERT INTO gateway_usage_projects_daily")) {
          capturedBySession = JSON.parse(String(vals[3])) as typeof capturedBySession;
        }
        return Promise.resolve([]);
      },
    });
    const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
    await rollupProjectsDaily(sql, { zone: "UTC", now: new Date("2026-12-04T06:00:00.000Z"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(capturedBySession).toEqual([
      { provider: "claude", identity: "fixture-account", session_key: "session", project: "acme/widget" },
      { provider: "claude", identity: "fixture-account", session_key: "conflict", project: null, ambiguous: true },
      { provider: "claude", identity: "fixture-account", session_key: "copy", project: "acme/widget" },
      { provider: "claude", identity: "fixture-account", session_key: "sess-known", project: "acme/widget" },
      { provider: "claude", identity: "fixture-account", session_key: "sess-unknown-repo", project: null },
      { provider: "claude", identity: "fixture-account", session_key: "sess-prefix", project: null },
    ]);
  });

  test("hypertable scan guards are tx-pooler safe and run before hypertable CTE and project-knowledge scans", async () => {
    expect(classifyStatement(HYPERTABLE_SCAN_GUARDS_SQL)).toBe("other");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'jit'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'max_parallel_workers_per_gather'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_chunk_append'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_parallel_chunk_append'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_constraint_aware_append'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_vectorized_aggregation'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_columnar_scan_filter_pushdown'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).toContain("'timescaledb.enable_bulk_decompression'");
    expect(HYPERTABLE_SCAN_GUARDS_SQL).not.toContain("enable_columnarscan");

    const seenWrite: string[] = [];
    const writeTag = (strings: TemplateStringsArray): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve([{ rolled_through: "2026-12-03", revision: "1" }]);
      if (text.includes("RETURNING xmin::text AS revision")) return Promise.resolve([{ revision: "1" }]);
      if (text.includes("SET complete = true")) return Promise.resolve([{ zone: "UTC" }]);
      return Promise.resolve([]);
    };
    const writeTx = Object.assign(writeTag, {
      unsafe: (text: string): Promise<unknown[]> => {
        seenWrite.push(text);
        return Promise.resolve([]);
      },
    });
    const writeSql = Object.assign(writeTag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(writeTx) }) as unknown as SQL;
    await rollupProjectsDaily(writeSql, { zone: "UTC", now: new Date("2026-12-04T06:00:00.000Z"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    const guardIdx = seenWrite.indexOf(HYPERTABLE_SCAN_GUARDS_SQL);
    const insertIdx = seenWrite.findIndex((s) => s.includes("INSERT INTO gateway_usage_projects_daily"));
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(insertIdx).toBeGreaterThan(guardIdx);

    const seenRead: string[] = [];
    const readTag = (strings: TemplateStringsArray): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("FROM gateway_usage_projects_state")) {
        return Promise.resolve([{ zone: "UTC", rolled_through: "2026-12-04", project_data_from: "2026-12-01", complete: true, updated_at: "2026-12-04T00:00:00Z" }]);
      }
      return Promise.resolve([]);
    };
    const readTx = Object.assign(readTag, {
      unsafe: (text: string): Promise<unknown[]> => {
        seenRead.push(text);
        if (text.includes("jsonb_object_agg")) return Promise.resolve([{ slices: [], totals: {} }]);
        return Promise.resolve([]);
      },
    });
    const readSql = Object.assign(readTag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(readTx) }) as unknown as SQL;
    await readProjectSessions(readSql, { zone: "UTC", project: "acme/widget", from: "2026-12-03", to: "2026-12-04", offset: 0 }, "UTC");
    const readGuardIdx = seenRead.indexOf(HYPERTABLE_SCAN_GUARDS_SQL);
    const sessionsIdx = seenRead.findIndex((s) => s.includes("jsonb_object_agg"));
    expect(readGuardIdx).toBeGreaterThanOrEqual(0);
    expect(sessionsIdx).toBeGreaterThan(readGuardIdx);

    // Standalone pool caller of loadProjectKnowledge (e.g. historical-ingest-pg.ts) wraps the 90d scan in a guarded transaction,
    // uses a concrete timestamptz parameter (no `now() -` runtime exclusion), splits the `UNION` into separate queries, and deduplicates.
    const pkLog: string[] = [];
    const pkSqlSeen: Array<{ text: string; vals: unknown[] }> = [];
    const pkTxTag = (strings: TemplateStringsArray, ...vals: unknown[]): Promise<unknown[]> => {
      const text = strings.join("?");
      pkSqlSeen.push({ text, vals });
      if (text.includes("FROM gateway_explicit_project_labels")) {
        pkLog.push("explicit");
        return Promise.resolve([{ project: "acme/explicit-only" }]);
      }
      if (text.includes("to_regclass('timescaledb_information.chunks')")) {
        pkLog.push("chunks-check");
        return Promise.resolve([{ ok: false }]);
      }
      if (text.includes("COALESCE(app, '') <> 'historical-ingest'")) {
        pkLog.push("scan");
        return Promise.resolve([{ project: "acme/widget" }]);
      }
      if (text.includes("FROM gateway_apps")) {
        pkLog.push("apps");
        return Promise.resolve([{ project: "acme/widget" }, { project: "acme/app-only" }]);
      }
      return Promise.resolve([]);
    };
    const pkTx = Object.assign(pkTxTag, {
      begin: () => {
        throw new Error("ERR_POSTGRES_INVALID_TRANSACTION_STATE: cannot call begin inside a transaction use savepoint() instead");
      },
      savepoint: (cb: (q: unknown) => Promise<unknown>) => cb(pkTx),
      unsafe: (text: string): Promise<unknown[]> => {
        if (text === HYPERTABLE_SCAN_GUARDS_SQL) pkLog.push("guards");
        return Promise.resolve([]);
      },
    });
    const pkSql = Object.assign(pkTxTag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(pkTx) }) as unknown as SQL;
    resetProjectKnowledgeCache(pkSql);
    const loadedFromPool = await loadProjectKnowledge(pkSql);
    expect(pkLog).toEqual(["guards", "explicit", "chunks-check", "scan", "apps"]);
    expect(loadedFromPool.known).toEqual(["acme/explicit-only", "acme/widget", "acme/app-only"]);
    const usageScanSql = pkSqlSeen.find((s) => s.text.includes("COALESCE(app, '') <> 'historical-ingest'"))!.text;
    expect(usageScanSql).toContain("ts >= ?::timestamptz");
    expect(usageScanSql).not.toContain("now() -");
    expect(usageScanSql).not.toContain("UNION");

    // Cold-cache TransactionSQL caller (like Bun's tx, which has a throwing .begin and a .savepoint):
    // must NOT call .begin() and must still apply HYPERTABLE_SCAN_GUARDS_SQL before the scan.
    pkLog.length = 0;
    resetProjectKnowledgeCache(pkTx);
    const loadedFromTx = await loadProjectKnowledge(pkTx as unknown as SQL);
    expect(pkLog).toEqual(["guards", "explicit", "chunks-check", "scan", "apps"]);
    expect(loadedFromTx.known).toEqual(["acme/explicit-only", "acme/widget", "acme/app-only"]);
  });

  test("loadProjectKnowledge clamps gateway_usage scan past max compressed chunk end and degrades cleanly without TimescaleDB", async () => {
    const now = Date.parse("2026-12-31T10:00:00.000Z");
    const ninetyDaysAgo = new Date(now - 90 * 86_400_000).toISOString();
    const midWindow = "2026-12-15T00:00:00.000Z";
    const futureChunk = "2027-01-01T00:00:00.000Z";

    const runScenario = async (opts: {
      chunkPresent: boolean;
      chunkThrow?: boolean;
      explicitThrow?: boolean;
      maxCompressedEnd: string | Date | null;
      explicitRows?: Array<{ project: string }>;
      usageRows?: Array<{ project: string }>;
    }) => {
      const seen: Array<{ text: string; vals: unknown[] }> = [];
      const tag = (strings: TemplateStringsArray, ...vals: unknown[]): Promise<unknown[]> => {
        const text = strings.join("?");
        seen.push({ text, vals });
        if (text.includes("FROM gateway_explicit_project_labels")) {
          if (opts.explicitThrow) return Promise.reject(new Error("relation \"gateway_explicit_project_labels\" does not exist"));
          return Promise.resolve(opts.explicitRows ?? []);
        }
        if (text.includes("to_regclass('timescaledb_information.chunks')")) {
          if (opts.chunkThrow) return Promise.reject(new Error("schema \"timescaledb_information\" does not exist"));
          return Promise.resolve([{ ok: opts.chunkPresent }]);
        }
        if (text.includes("max(c.range_end)")) {
          return Promise.resolve([{ max_compressed_end: opts.maxCompressedEnd }]);
        }
        if (text.includes("COALESCE(app, '') <> 'historical-ingest'")) {
          return Promise.resolve(opts.usageRows ?? []);
        }
        return Promise.resolve([]);
      };
      const tx = Object.assign(tag, {
        savepoint: (cb: (q: unknown) => Promise<unknown>) => cb(tx),
        unsafe: () => Promise.resolve([]),
      });
      const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
      resetProjectKnowledgeCache(sql);
      const res = await loadProjectKnowledge(sql, { now });
      const usageCall = seen.find((s) => s.text.includes("COALESCE(app, '') <> 'historical-ingest'"));
      return { res, usageCall };
    };

    // 1. Compressed chunk inside 90d window clamps lower bound to max_compressed_end.
    const clamped = await runScenario({
      chunkPresent: true,
      maxCompressedEnd: midWindow,
      explicitRows: [{ project: "acme/live-table" }],
      usageRows: [{ project: "acme/uncompressed" }],
    });
    expect(clamped.res.known).toEqual(["acme/live-table", "acme/uncompressed"]);
    expect(clamped.usageCall?.vals[0]).toBe(midWindow);

    // 2. Compressed chunk covering through now skips gateway_usage scan completely.
    const skipped = await runScenario({
      chunkPresent: true,
      maxCompressedEnd: futureChunk,
      explicitRows: [{ project: "acme/live-table" }],
      usageRows: [{ project: "acme/should-not-scan" }],
    });
    expect(skipped.res.known).toEqual(["acme/live-table"]);
    expect(skipped.usageCall).toBeUndefined();

    // 3. No compressed chunks (null) scans full 90d window.
    const fullNull = await runScenario({
      chunkPresent: true,
      maxCompressedEnd: null,
      usageRows: [{ project: "acme/full" }],
    });
    expect(fullNull.res.known).toEqual(["acme/full"]);
    expect(fullNull.usageCall?.vals[0]).toBe(ninetyDaysAgo);

    // 4. Plain PostgreSQL (to_regclass('timescaledb_information.chunks') returns false) scans full 90d window.
    const plainPg = await runScenario({
      chunkPresent: false,
      explicitThrow: true,
      maxCompressedEnd: null,
      usageRows: [{ project: "acme/plain" }],
    });
    expect(plainPg.res.known).toEqual(["acme/plain"]);
    expect(plainPg.usageCall?.vals[0]).toBe(ninetyDaysAgo);

    // 5. Unexpected error in compressed-chunk lookup fails closed (skips gateway_usage scan to avoid SIGSEGV).
    const lookupFailed = await runScenario({
      chunkPresent: true,
      chunkThrow: true,
      maxCompressedEnd: null,
      explicitRows: [{ project: "acme/live-table" }],
      usageRows: [{ project: "acme/must-not-scan" }],
    });
    expect(lookupFailed.res.known).toEqual(["acme/live-table"]);
    expect(lookupFailed.usageCall).toBeUndefined();
  });

  test("collectExplicitProjectLabels keeps max ts per live explicit label and ignores historical/blank rows", () => {
    const base = {
      app: "claude-app",
      provider: "claude" as const,
      identity: "acct-1",
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      status: "ok",
      httpStatus: 200,
      latencyMs: 10,
      streamed: false,
    };
    const rows = [
      { ...base, ts: "2026-12-30T10:00:00.000Z", project: "Acme/Widget" },
      { ...base, ts: "2026-12-31T12:00:00.000Z", project: " acme/widget " },
      { ...base, ts: "2026-12-31T08:00:00.000Z", project: "acme/widget" },
      { ...base, ts: "2026-12-31T12:00:00.000Z", app: "historical-ingest", project: "acme/hist" },
      { ...base, ts: "2026-12-31T12:00:00.000Z", project: "acme/hist-key", historicalKey: "tr:claude:acct-1:s1:1" },
      { ...base, ts: "2026-12-31T12:00:00.000Z", project: "   " },
      { ...base, ts: "2026-12-31T12:00:00.000Z", project: undefined },
      { ...base, ts: "2026-12-31T09:00:00.000Z", project: "acme/second" },
    ];
    expect(collectExplicitProjectLabels(rows)).toEqual([
      { project: "acme/second", last_seen_at: "2026-12-31T09:00:00.000Z" },
      { project: "acme/widget", last_seen_at: "2026-12-31T12:00:00.000Z" },
    ]);
  });

  test("runToolsRollupPasses allows omitting rollupProjectsDaily for emergency pause", async () => {
    const behind = await runToolsRollupPasses({
      backfillCosts: async () => ({ behind: false, updated: 0, repriced: 0, stillUnpriced: [] }),
      rollupToolsDaily: async () => ({ behind: false }),
    });
    expect(behind).toBe(false);

    let queried = false;
    const fakeConsoleSql = (() => {
      queried = true;
      return Promise.resolve([]);
    }) as unknown as SQL;
    const skipped = await rollupIncompleteProjectZone(fakeConsoleSql, { AIS_GATEWAY_DISABLE_PROJECTS_ROLLUP: "1" });
    expect(skipped).toBeUndefined();
    expect(queried).toBe(false);
  });
});
