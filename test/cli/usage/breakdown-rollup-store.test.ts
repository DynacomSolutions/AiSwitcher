import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RollupCache, fileRev, readRollupStatus, rollupStatusRev, writeRollupStatus, type RollupFile } from "../../../src/cli/usage/breakdown-rollup-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ais-rollup-store-")); dirs.push(dir); return dir; };
const file = (rev: string, bytes: number): RollupFile => ({ rev, bytes, rollup: {} as never });

describe("RollupCache", () => {
  test("keeps its total under the bound by dropping the least recently used entry", () => {
    const cache = new RollupCache(100);
    cache.set("a", file("1", 40));
    cache.set("b", file("1", 40));
    expect(cache.get("a", "1")).toBeDefined(); // a is now the most recent
    cache.set("c", file("1", 40));
    expect(cache.bytes).toBeLessThanOrEqual(100);
    expect(cache.get("b", "1")).toBeUndefined();
    expect(cache.get("a", "1")).toBeDefined();
    expect(cache.get("c", "1")).toBeDefined();
  });

  test("a file larger than the bound is never cached, and a changed rev is a miss", () => {
    const cache = new RollupCache(10);
    cache.set("big", file("1", 11));
    expect(cache.size).toBe(0);
    cache.set("small", file("1", 5));
    expect(cache.get("small", "2")).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  test("replacing an entry does not double count it", () => {
    const cache = new RollupCache(100);
    cache.set("a", file("1", 60));
    cache.set("a", file("2", 70));
    expect(cache.bytes).toBe(70);
    expect(cache.size).toBe(1);
  });
});

describe("status file", () => {
  test("is rewritten only when its content changes, so readers' ETags stay stable", () => {
    const root = scratch();
    expect(rollupStatusRev(root)).toBe("none");
    expect(writeRollupStatus(root, { schemaVersion: 1, entries: { k: { behind: 1, behindSince: "2026-09-10T11:00:00.000Z" } } })).toBe(true);
    const rev = rollupStatusRev(root);
    expect(writeRollupStatus(root, { schemaVersion: 1, entries: { k: { behind: 1, behindSince: "2026-09-10T11:00:00.000Z" } } })).toBe(false);
    expect(rollupStatusRev(root)).toBe(rev);
    expect(writeRollupStatus(root, { schemaVersion: 1, entries: { k: {} } })).toBe(true);
    expect(readRollupStatus(root).entries).toEqual({});
  });
});

describe("fileRev", () => {
  test("changes when another file takes the path with the same size and time", () => {
    const root = scratch();
    const path = join(root, "x.json");
    writeFileSync(path, "aaaa");
    const before = fileRev(path);
    writeFileSync(join(root, "y.json"), "bbbb");
    renameSync(join(root, "y.json"), path);
    expect(statSync(path).size).toBe(4);
    expect(fileRev(path)).not.toBe(before);
    expect(fileRev(join(root, "missing.json"))).toBeUndefined();
  });
});
