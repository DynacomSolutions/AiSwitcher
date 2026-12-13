import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SQL } from "bun";
import { isStatementTimeout, projectLabelFromSession, PROJECTS_ROLLUP_INSERT_SQL, PROJECTS_ROLLUP_WIDE_TRAIL_DAYS, rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";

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

  test("session rewrites preserve conflicting evidence and isolate accounts", async () => {
    let captured: Array<{ provider: string; identity: string; session_key: string; project: string | null; ambiguous?: boolean }> = [];
    const tag = (strings: TemplateStringsArray): Promise<unknown[]> => {
      const text = strings.join("?");
      if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
      if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve([{ rolled_through: "2026-12-03", revision: "1" }]);
      if (text.includes("RETURNING xmin::text AS revision")) return Promise.resolve([{ revision: "1" }]);
      if (text.includes("COALESCE(app, '') <> 'historical-ingest'")) return Promise.resolve([{ project: "acme/widget" }, { project: "acme/app" }]);
      return Promise.resolve([]);
    };
    const file = (session_key: string, generation: number, over: Record<string, unknown>) => ({
      source: "file", provider: "claude", identity: "fixture-account", session_key, generation, file_identity: "fixture-account",
      root: "archive", rel_path: "claude/fixture-account/projects/" + session_key + ".jsonl", project: null, cwd: null, pool: null, ...over,
    });
    const rows = [
      // Neither generation identifies which requests belong to which repository.
      file("rewritten", 1, { cwd: "/srv/repositories/acme/app" }), file("rewritten", 2, { cwd: "/srv/repositories/acme/widget" }),
      // The newest generation holds no project or cwd: the older row still gives the label.
      file("retained", 1, { project: "acme/widget" }), file("retained", 2, {}),
      // A foreign account row with a newer generation never replaces or contradicts this account.
      file("isolated", 1, { cwd: "/srv/repositories/acme/widget" }),
      file("isolated", 2, { file_identity: "other", cwd: "/srv/repositories/acme/app", rel_path: "claude/other/projects/isolated.jsonl" }),
      // A conflicting copy remains evidence even after a rewrite.
      file("old-copy", 2, { cwd: "/srv/repositories/acme/widget" }),
      { source: "copy", provider: "claude", identity: "fixture-account", session_key: "old-copy", generation: 1, file_identity: "fixture-account",
        root: "archive", rel_path: "claude/fixture-account/projects/old-copy.jsonl", pool: null, copy_root: "archive", copy_pool: null,
        copy_path: "claude/fixture-account/projects/%2Fsrv%2Frepositories%2Facme%2Fapp/old-copy.jsonl" },
      // Same generation, two different labels: ambiguous.
      file("same-gen", 3, { cwd: "/srv/repositories/acme/widget" }),
      { source: "copy", provider: "claude", identity: "fixture-account", session_key: "same-gen", generation: 3, file_identity: "fixture-account",
        root: "archive", rel_path: "claude/fixture-account/projects/same-gen.jsonl", pool: null, copy_root: "archive", copy_pool: null,
        copy_path: "claude/fixture-account/projects/%2Fsrv%2Frepositories%2Facme%2Fapp/same-gen.jsonl" },
    ];
    const tx = Object.assign(tag, {
      unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
        if (text.includes("JOIN ais_session_path p")) return Promise.resolve(rows);
        if (text.includes("INSERT INTO gateway_usage_projects_daily")) captured = JSON.parse(String(vals[3])) as typeof captured;
        return Promise.resolve([]);
      },
    });
    const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
    await rollupProjectsDaily(sql, { zone: "UTC", now: new Date("2026-12-04T06:00:00.000Z"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    const by = new Map(captured.map(r => [r.session_key, r]));
    expect(by.get("rewritten")).toMatchObject({ project: null, ambiguous: true });
    expect(by.get("retained")).toMatchObject({ project: "acme/widget" });
    expect(by.get("isolated")).toMatchObject({ identity: "fixture-account", project: "acme/widget" });
    expect(by.get("old-copy")).toMatchObject({ project: null, ambiguous: true });
    expect(by.get("same-gen")).toMatchObject({ project: null, ambiguous: true });
    expect(captured.every(r => r.identity === "fixture-account")).toBe(true);
  });
});
