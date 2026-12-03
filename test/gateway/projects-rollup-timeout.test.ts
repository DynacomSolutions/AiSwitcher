import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { isStatementTimeout, rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";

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
