import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { rollupProjectsDaily } from "../../src/gateway/projects-rollup-pg.ts";

const now = new Date("2026-12-04T06:00:00.000Z");

function fixtureSql(chunks: Array<[string, string]>): SQL {
  const tag = (strings: TemplateStringsArray): Promise<unknown[]> => {
    const text = strings.join("?");
    if (text.includes("AS first_claude_day")) return Promise.resolve([{ first_claude_day: "2026-09-09" }]);
    if (text.includes("pg_try_advisory_xact_lock")) return Promise.resolve([{ got: true }]);
    if (text.includes("SELECT to_char(rolled_through")) return Promise.resolve([{ rolled_through: "2026-12-03", revision: "1", updated_at: null }]);
    if (text.includes("RETURNING xmin::text AS revision")) return Promise.resolve([{ revision: "1" }]);
    if (text.includes("RETURNING zone")) return Promise.resolve([{ zone: "UTC" }]);
    return Promise.resolve([]);
  };
  const tx = Object.assign(tag, {
    unsafe: (text: string, vals: unknown[] = []): Promise<unknown[]> => {
      if (text.includes("INSERT INTO gateway_usage_projects_daily")) chunks.push([String(vals[1]), String(vals[2])]);
      return Promise.resolve([]);
    },
  });
  return Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) }) as unknown as SQL;
}

const registry = (fingerprint: string) => async () => ({ registry: new Map<string, string>(), fingerprint, excluded: 0 });

describe("project rollup and the Claude registry", () => {
  test("an unavailable registry writes nothing and keeps the cursor", async () => {
    const chunks: Array<[string, string]> = [];
    const out = await rollupProjectsDaily(fixtureSql(chunks), {
      zone: "UTC", now, claudeRegistry: async () => { throw new Error("down"); },
    });
    expect(out).toMatchObject({ chunks: 0, skipped: true, behind: true, rolledThrough: null });
    expect(chunks).toEqual([]);
  });
  test("local mode (no loader) never refreshes old days", async () => {
    const chunks: Array<[string, string]> = [];
    await rollupProjectsDaily(fixtureSql(chunks), { zone: "UTC", now, trailDays: 1 });
    expect(chunks[0]![0]).toBe("2026-12-03");
  });
  test("a new registry fingerprint refreshes a bounded window and resumes until done", async () => {
    const chunks: Array<[string, string]> = [];
    const sql = fixtureSql(chunks);
    const first = await rollupProjectsDaily(sql, { zone: "UTC", now, claudeRegistry: registry("f1"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(first.behind).toBe(true);
    expect(chunks[0]![0]).toBe("2026-09-09");
    const second = await rollupProjectsDaily(sql, { zone: "UTC", now, claudeRegistry: registry("f1"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(chunks[2]![0]).toBe(chunks[1]![1]);
    expect(second.behind).toBe(true);
    for (let i = 0; i < 6; i += 1) await rollupProjectsDaily(sql, { zone: "UTC", now, claudeRegistry: registry("f1"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    const before = chunks.length;
    await rollupProjectsDaily(sql, { zone: "UTC", now, claudeRegistry: registry("f1"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(chunks.slice(before).every(([from]) => from >= "2026-12-03")).toBe(true);
    const mark = chunks.length;
    await rollupProjectsDaily(sql, { zone: "UTC", now, claudeRegistry: registry("f2"), chunkDays: 7, maxChunks: 2, trailDays: 1 });
    expect(chunks[mark]![0]).toBe("2026-09-09");
  });
});
