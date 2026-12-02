import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { rollupToolsDaily } from "../../src/gateway/tools-rollup-pg.ts";

/**
 * A fake SQL client that answers only what one rollup pass of an existing zone asks. The advisory lock is granted to the chunk
 * write and refused to the completion step, as when another replica starts its own chunk between the two.
 */
function fakeSql(grants: boolean[]): { sql: SQL; marked: string[] } {
  const marked: string[] = [];
  let lockCalls = 0;
  const run = (text: string, vals: unknown[]): unknown[] => {
    if (text.includes("pg_try_advisory_xact_lock")) return [{ got: grants[lockCalls++] ?? false }];
    if (text.includes("SELECT to_char(rolled_through")) return [{ rolled_through: "2026-01-01" }];
    if (text.includes("UPDATE gateway_usage_tools_state SET complete")) marked.push(String(vals[0]));
    return [];
  };
  const tag = (strings: TemplateStringsArray, ...vals: unknown[]): Promise<unknown[]> => Promise.resolve(run(strings.join("?"), vals));
  const tx = Object.assign(tag, { unsafe: (): Promise<unknown[]> => Promise.resolve([]) });
  const sql = Object.assign(tag, { begin: (cb: (t: unknown) => Promise<unknown>) => cb(tx) });
  return { sql: sql as unknown as SQL, marked };
}

const NOW = new Date("2026-01-02T05:00:00.000Z");

test("a pass whose completion step lost the rollup lock reports skipped and does not mark the zone complete", async () => {
  const f = fakeSql([true, false]);
  const r = await rollupToolsDaily(f.sql, { zone: "UTC", now: NOW, maxChunks: 20 });
  expect(r.skipped).toBe(true);
  expect(r.behind).toBe(false);
  expect(f.marked).toEqual([]);
});

test("a pass that holds the lock for the completion step marks the zone complete and is not skipped", async () => {
  const f = fakeSql([true, true]);
  const r = await rollupToolsDaily(f.sql, { zone: "UTC", now: NOW, maxChunks: 20 });
  expect(r.skipped).toBe(false);
  expect(f.marked).toEqual(["UTC"]);
});
