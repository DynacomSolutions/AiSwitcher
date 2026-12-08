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
    if (text.includes("SELECT to_char(rolled_through")) return [];
    if (text.includes("min(ts) AT TIME ZONE")) return [{ day: "2026-01-01" }];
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

  test("PROJECTS_ROLLUP_INSERT_SQL preserves regex escapes, supports dot-prefixed repos, and uses bounded cross-day session lookback", () => {
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("FROM ais_session_file f");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("f.kind = k.provider AND f.session_ref = k.session_key");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("'/\\.worktrees/[^./][^/]*/[^/]+/(\\.?[a-zA-Z0-9_-][^/]*)'");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("!~ '/\\.git$'");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("'\\1/\\2'");
    expect(PROJECTS_ROLLUP_INSERT_SQL).not.toContain("workspaces?");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("ledger_session_projects AS (");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("($2::date - 7)::timestamp AT TIME ZONE $1::text");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("($3::date + 1)::timestamp AT TIME ZONE $1::text");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("HAVING count(DISTINCT g.project) = 1");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("COALESCE(r.project, sp.project, ap.project, lsp.project, wp.project, '')");
  });

  test("wide trail covers 14 days and migrations 0052 and 0053 add detected_project and rewind project rollup state", () => {
    expect(PROJECTS_ROLLUP_WIDE_TRAIL_DAYS).toBe(14);
    const m52 = readFileSync(new URL("../../src/gateway/migrations/0052_usage_projects_rebackfill_14d.sql", import.meta.url), "utf8");
    expect(m52).toContain("UPDATE gateway_usage_projects_state");
    const m53 = readFileSync(new URL("../../src/gateway/migrations/0053_usage_projects_attribution_99pct.sql", import.meta.url), "utf8");
    expect(m53).toContain("ALTER TABLE ais_transcript_file ADD COLUMN IF NOT EXISTS detected_project text");
    expect(m53).toContain("UPDATE gateway_usage_projects_state");
    expect(m53).toContain("- 14");
    expect(m53).toContain("complete = false");
    const serve = readFileSync(new URL("../../src/gateway/serve.ts", import.meta.url), "utf8");
    expect(serve).toContain("rollupProjectsDaily(toolsZone, wide ? { trailDays: PROJECTS_ROLLUP_WIDE_TRAIL_DAYS } : {})");
  });
});
