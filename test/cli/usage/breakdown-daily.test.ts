import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectIdentityBreakdown, type BreakdownCategory, type BreakdownDeps } from "../../../src/cli/usage/breakdown.ts";
import { dayKeyFormatter, refreshBreakdownRollups, refreshIdentityRollup, type RollupCollectorTarget } from "../../../src/cli/usage/breakdown-daily.ts";
import { breakdownRollupKey, clearBreakdownRollupRequest, readBreakdownRollupRequests, requestBreakdownRollupFromPartition } from "../../../src/cli/usage/breakdown-rollup-requests.ts";
import {
  acquireRollupLock,
  breakdownRollupAttemptPath,
  breakdownRollupLockPath,
  rollupTestHooks,
  writeRollupAttempt,
  breakdownRollupPath,
  breakdownRollupShardDir,
  clearBreakdownRollupCache,
  readBreakdownRollup,
  readRollupProgress,
  readRollupStatus,
  removeStaleRollupTemporaries,
  resetRollupWriteStats,
  rollupWriteStats,
  writeRollupProgress,
} from "../../../src/cli/usage/breakdown-rollup-store.ts";
import type { Identity } from "../../../src/identities/types.ts";

/** Synthetic in-memory source tree: nothing here touches a real identity folder. */
interface FakeFile { mtimeMs: number; lines: string[]; fingerprint: string }
const NOW_MS = Date.parse("2026-09-10T12:00:00.000Z");
/** Enough files to spread over many shards, few enough to build in well under a second on a slow runner. */
const BIG_FILES = 100;
const CONFIG = "/synthetic/SYNTHETIC_FIXTURE/config";
const dirs: string[] = [];
afterEach(() => { clearBreakdownRollupCache(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "ais-breakdown-daily-"));
  dirs.push(dir);
  return dir;
}

const at = (daysAgo: number, hour = 12) => new Date(NOW_MS - daysAgo * 86_400_000 - (12 - hour) * 3_600_000).toISOString();

function identity(name = "fixture", configDir = CONFIG, extra: Partial<Identity> = {}): Identity {
  return { name, label: name, configDir, ...extra };
}

interface Counters { source: string[]; cache: string[] }

function sourceDeps(files: Record<string, FakeFile>, count: Counters, cacheDir: string): BreakdownDeps {
  return {
    readdir: (path) => {
      const prefix = `${path}/`;
      const kids = new Set<string>();
      for (const p of Object.keys(files)) if (p.startsWith(prefix)) kids.add(p.slice(prefix.length).split("/")[0]!);
      return [...kids];
    },
    isDirectory: (path) => Object.keys(files).some((p) => p.startsWith(`${path}/`)),
    mtimeMs: (path) => files[path]?.mtimeMs ?? NOW_MS,
    readLines: async function* (path: string) { for (const line of files[path]?.lines ?? []) yield line; },
    sourceFingerprint: (path) => { if (!files[path]) throw Object.assign(new Error("gone"), { code: "ENOENT" }); return files[path]!.fingerprint; },
    onSourceFileRead: (path) => count.source.push(path),
    onProjectionCacheRead: (path) => count.cache.push(path),
    projectionCacheDir: join(cacheDir, "source"),
    resolveProject: (cwd) => ({ path: cwd, source: "missing" }),
    now: () => new Date(NOW_MS),
  };
}

const fresh = (): Counters => ({ source: [], cache: [] });

function claudeLine(opts: { at: string; model?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tools?: string[]; id?: string }): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: opts.at,
    message: {
      id: opts.id, role: "assistant", model: opts.model ?? "claude-sonnet-5",
      usage: { input_tokens: opts.input ?? 0, output_tokens: opts.output ?? 0, cache_read_input_tokens: opts.cacheRead ?? 0, cache_creation_input_tokens: opts.cacheWrite ?? 0 },
      content: (opts.tools ?? []).map((name) => ({ type: "tool_use", id: "t", name, input: {} })),
    },
  });
}

function codexLines(opts: { model: string; turn: string; calls?: Array<{ name: string; at: string }>; deltas: Array<{ at: string; input: number; cached: number; output: number }> }): string[] {
  return [
    JSON.stringify({ timestamp: opts.deltas[0]!.at, type: "turn_context", payload: { turn_id: opts.turn, model: opts.model } }),
    ...(opts.calls ?? []).map((call) => JSON.stringify({ timestamp: call.at, type: "response_item", payload: { type: "function_call", name: call.name, call_id: "c" } })),
    ...opts.deltas.map((d) => JSON.stringify({
      timestamp: d.at, type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: d.input, cached_input_tokens: d.cached, cache_write_input_tokens: 0, output_tokens: d.output } } },
    })),
  ];
}

const FILE_A = `${CONFIG}/projects/p/a.jsonl`;
const FILE_B = `${CONFIG}/projects/p/b.jsonl`;

const claudeFiles = (): Record<string, FakeFile> => ({
  [FILE_A]: {
    mtimeMs: NOW_MS, fingerprint: "a1",
    lines: [
      claudeLine({ at: at(3), input: 100, output: 40, cacheRead: 500, cacheWrite: 20, tools: ["Bash", "Edit"], id: "m1" }),
      claudeLine({ at: at(3, 14), input: 10, output: 7, tools: ["mcp__fixture-server__lookup"], id: "m2" }),
      claudeLine({ at: at(1), input: 200, output: 60, tools: [], id: "m3" }),
    ],
  },
  [FILE_B]: {
    mtimeMs: NOW_MS, fingerprint: "b1",
    lines: [
      claudeLine({ at: at(1, 9), model: "<synthetic>", input: 5, output: 5, tools: ["WebFetch"], id: "m4" }),
      claudeLine({ at: at(40), input: 1_000, output: 300, tools: ["Bash"], id: "m5" }),
    ],
  },
});

const codexFiles = (): Record<string, FakeFile> => ({
  [`${CONFIG}/sessions/2026/09/07/r1.jsonl`]: {
    mtimeMs: NOW_MS, fingerprint: "r1",
    lines: codexLines({
      model: "gpt-5", turn: "t1",
      calls: [{ name: "shell", at: at(2) }, { name: "apply_patch", at: at(2) }],
      deltas: [{ at: at(2), input: 1_000, cached: 400, output: 101 }],
    }),
  },
  [`${CONFIG}/sessions/2026/09/09/r2.jsonl`]: {
    mtimeMs: NOW_MS, fingerprint: "r2",
    lines: codexLines({ model: "gpt-5", turn: "t2", deltas: [{ at: at(0, 8), input: 300, cached: 0, output: 50 }] }),
  },
});

function flatCategories(categories: BreakdownCategory[]): Map<string, BreakdownCategory> {
  const out = new Map<string, BreakdownCategory>();
  for (const category of categories) {
    if (category.kind === "mcp" && category.tools) for (const tool of category.tools) out.set(`${tool.kind}/${tool.name}`, tool);
    else out.set(`${category.kind}/${category.name}`, category);
  }
  return out;
}

function rollupCells(root: string, tool: string, id: Identity) {
  const rollup = readBreakdownRollup(breakdownRollupPath(root, tool, id.name, id.configDir))!.rollup;
  const out = new Map<string, { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number }>();
  for (let i = 0; i < rollup.cols.day.length; i++) {
    const key = `${rollup.dict.kinds[rollup.cols.kind[i]!]}/${rollup.dict.names[rollup.cols.name[i]!]}`;
    const cell = out.get(key) ?? { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    cell.calls += rollup.cols.calls[i]!; cell.input += rollup.cols.input[i]!; cell.output += rollup.cols.output[i]!;
    cell.cacheRead += rollup.cols.cacheRead[i]!; cell.cacheWrite += rollup.cols.cacheWrite[i]!; cell.cost += rollup.cols.cost[i]!;
    out.set(key, cell);
  }
  return { rollup, out };
}

describe("daily rollup equals a full rescan", () => {
  for (const [tool, files] of [["claude", claudeFiles], ["codex", codexFiles]] as const) {
    test(`${tool}: the per-category sums match the query path`, async () => {
      const dir = scratch();
      const id = identity();
      const deps = { ...sourceDeps(files(), fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
      expect((await refreshIdentityRollup(tool, id, deps)).outcome).toBe("updated");
      const scan = await collectIdentityBreakdown(tool, id, 365, { ...sourceDeps(files(), fresh(), scratch()) });
      const expected = flatCategories(scan.categories);
      const { out } = rollupCells(join(dir, "rollup"), tool, id);
      expect([...out.keys()].sort()).toEqual([...expected.keys()].sort());
      for (const [key, category] of expected) {
        const cell = out.get(key)!;
        expect(cell.calls).toBe(category.callCount);
        expect(cell.input).toBe(category.inputTokens);
        expect(cell.output).toBe(category.outputTokens);
        expect(cell.cacheRead).toBe(category.cacheReadTokens);
        expect(cell.cacheWrite).toBe(category.cacheWriteTokens);
        expect(cell.cost).toBeCloseTo(category.estCostUsd, 9);
      }
    });
  }

  test("day keys follow the pinned zone", async () => {
    const dir = scratch();
    const files = { [FILE_A]: { mtimeMs: NOW_MS, fingerprint: "z1", lines: [claudeLine({ at: "2026-09-01T23:30:00.000Z", input: 10, output: 0, id: "z" })] } };
    const id = identity();
    await refreshIdentityRollup("claude", id, { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "utc"), zone: "UTC" });
    await refreshIdentityRollup("claude", id, { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "bkk"), zone: "Asia/Bangkok" });
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "utc"), "claude", "fixture", CONFIG))!.rollup.dict.days).toEqual(["2026-09-01"]);
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "bkk"), "claude", "fixture", CONFIG))!.rollup.dict.days).toEqual(["2026-09-02"]);
    expect(dayKeyFormatter("UTC")(Date.parse("2026-09-01T23:59:59Z"))).toBe("2026-09-01");
  });
});

describe("an update costs only the files that changed", () => {
  test("an unchanged tick reads no source file and no projection cache", async () => {
    const dir = scratch();
    const count = fresh();
    const deps = { ...sourceDeps(claudeFiles(), count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    expect(count.source.length).toBe(2);
    count.source.length = 0; count.cache.length = 0;
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("unchanged");
    expect(count.source).toEqual([]);
    expect(count.cache).toEqual([]);
  });

  test("a one-file change reads that one source file and that one projection cache, nothing else", async () => {
    const dir = scratch();
    const files = claudeFiles();
    for (let i = 0; i < 50; i++) {
      files[`${CONFIG}/projects/p/extra${i}.jsonl`] = { mtimeMs: NOW_MS, fingerprint: `e${i}`, lines: [claudeLine({ at: at(2), input: 1, output: 1, id: `x${i}` })] };
    }
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    count.source.length = 0; count.cache.length = 0;

    files[FILE_A] = { ...files[FILE_A]!, fingerprint: "a2", lines: [...files[FILE_A]!.lines, claudeLine({ at: at(0, 10), input: 7, output: 3, id: "m9" })] };
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source).toEqual([FILE_A]);
    expect(count.cache).toEqual([FILE_A]);
    const { out } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000 + 7 + 50);
  });

  test("a new file is parsed alone", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    count.source.length = 0; count.cache.length = 0;
    const added = `${CONFIG}/projects/p/c.jsonl`;
    files[added] = { mtimeMs: NOW_MS, fingerprint: "c1", lines: [claudeLine({ at: at(0, 9), input: 4, output: 0, id: "c1" })] };
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source).toEqual([added]);
    expect(count.cache).toEqual([added]);
  });

  test("a deleted source file keeps its contribution and is never re-read; a replaced one updates", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const before = rollupCells(join(dir, "rollup"), "claude", identity()).out;
    delete files[FILE_B];
    count.source.length = 0; count.cache.length = 0;
    // Nothing else changed: the removal alone is not work.
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("unchanged");
    expect(count.source).toEqual([]);
    expect(count.cache).toEqual([]);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out).toEqual(before);

    // The next real change rebuilds the served rollup and still holds the removed file's cells.
    files[FILE_A] = { ...files[FILE_A]!, fingerprint: "a2", lines: [...files[FILE_A]!.lines, claudeLine({ at: at(0, 10), input: 7, output: 3, id: "m9" })] };
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source).toEqual([FILE_A]);
    const { rollup, out } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(rollup.filesRead).toBe(1);
    expect(rollup.filesRetained).toBe(1);
    expect(out.get("web/WebFetch")!.calls).toBe(1);
    expect(out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000 + 7);

    // A replaced source (same path, new content) replaces its own cells only.
    files[FILE_A] = { ...files[FILE_A]!, fingerprint: "a3", lines: [claudeLine({ at: at(3), input: 1, output: 0, id: "n1" })] };
    await refreshIdentityRollup("claude", identity(), deps);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(1 + 5 + 1_000);
  });

  test("a zone change rebuilds the day keys from the projection cache without reading a source file", async () => {
    const dir = scratch();
    const count = fresh();
    const deps = { ...sourceDeps(claudeFiles(), count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    count.source.length = 0;
    expect((await refreshIdentityRollup("claude", identity(), { ...deps, zone: "Pacific/Kiritimati" })).outcome).toBe("updated");
    expect(count.source).toEqual([]);
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG))!.rollup.zone).toBe("Pacific/Kiritimati");
  });

  test("a damaged shard or a subtotal that the rollup does not hold is healed by a rebuild from the other subtotals", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const shardDir = breakdownRollupShardDir(join(dir, "rollup"), "claude", "fixture", CONFIG);
    // Remove a subtotal so the revision the rollup holds is gone, then change a file of that shard.
    const shardId = readdirSync(shardDir).find((name) => /^[a-f0-9]{2}\.json$/u.test(name))!.slice(0, 2);
    writeFileSync(join(shardDir, `${shardId}.sub.json`), "{ not json");
    // An unchanged tick does not need any shard.
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("unchanged");
    for (const path of [FILE_A, FILE_B]) files[path]!.fingerprint = `${files[path]!.fingerprint}x`;
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000);
  });

  test("a subtotal write that fails once leaves no wrong sum: the next run sums the shard again and equals a full rescan", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);

    files[FILE_A] = { ...files[FILE_A]!, fingerprint: "a2", lines: [...files[FILE_A]!.lines, claudeLine({ at: at(0, 10), input: 7, output: 3, id: "m9" })] };
    let thrown = 0;
    rollupTestHooks.beforeWrite = (path) => { if (path.endsWith(".sub.json") && thrown === 0) { thrown++; throw new Error("synthetic ENOSPC"); } };
    try {
      expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("failed");
    } finally {
      rollupTestHooks.beforeWrite = undefined;
    }
    expect(thrown).toBe(1);
    // The shard on disk is new, its subtotal is old, the rollup still holds the old subtotal. The retry must not trust the subtotal.
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    const incremental = rollupCells(join(dir, "rollup"), "claude", identity()).out;
    expect(incremental.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000 + 7);

    const fresh2 = scratch();
    await refreshIdentityRollup("claude", identity(), { ...sourceDeps(files, fresh(), fresh2), rollupRoot: join(fresh2, "rollup"), zone: "UTC" });
    expect(incremental).toEqual(rollupCells(join(fresh2, "rollup"), "claude", identity()).out);
  });

  test("a shard hash mismatch is found even when no source file of that shard changed again", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const shardDir = breakdownRollupShardDir(join(dir, "rollup"), "claude", "fixture", CONFIG);
    const subName = readdirSync(shardDir).find((name) => name.endsWith(".sub.json"))!;
    const subPath = join(shardDir, subName);
    const sub = JSON.parse(readFileSync(subPath, "utf8")) as { h: string };
    writeFileSync(subPath, JSON.stringify({ ...sub, h: "stale-hash" }));
    // Same fingerprints, a manifest that is behind: the shard is visited, its hash disagrees with the subtotal, and it is summed again.
    rmSync(join(dir, "rollup", readdirSync(join(dir, "rollup")).find((name) => name.endsWith(".manifest.json"))!));
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(JSON.parse(readFileSync(subPath, "utf8")).h).not.toBe("stale-hash");
  });

  test("a subtotal write that fails for a new shard leaves no missing shard: the next run with no source change sums it and equals a full rescan", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const shardDir = breakdownRollupShardDir(join(dir, "rollup"), "claude", "fixture", CONFIG);
    const used = new Set(readdirSync(shardDir).map((name) => name.slice(0, 2)));
    // A new file whose key falls in a shard that does not exist yet: its first write has no earlier subtotal and no revision.
    let extra = "";
    for (let i = 0; !extra; i++) {
      const candidate = `${CONFIG}/projects/p/n${i}.jsonl`;
      if (!used.has(createHash("sha256").update(candidate).digest("hex").slice(0, 2))) extra = candidate;
    }
    files[extra] = { mtimeMs: NOW_MS, fingerprint: "n1", lines: [claudeLine({ at: at(0, 10), input: 7, output: 3, id: "n1" })] };
    let thrown = 0;
    rollupTestHooks.beforeWrite = (path) => { if (path.endsWith(".sub.json") && thrown === 0) { thrown++; throw new Error("synthetic ENOSPC"); } };
    try {
      expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("failed");
    } finally {
      rollupTestHooks.beforeWrite = undefined;
    }
    expect(thrown).toBe(1);
    // No source file changed. The shard text is on disk, its subtotal never was.
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    const healed = rollupCells(join(dir, "rollup"), "claude", identity()).out;
    expect(healed.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000 + 7);

    const fresh2 = scratch();
    await refreshIdentityRollup("claude", identity(), { ...sourceDeps(files, fresh(), fresh2), rollupRoot: join(fresh2, "rollup"), zone: "UTC" });
    expect(healed).toEqual(rollupCells(join(fresh2, "rollup"), "claude", identity()).out);
  });

  test("a deleted or damaged subtotal is healed: an unchanged tick restores a deleted one, and a rebuild sums a damaged one from its shard", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const expected = rollupCells(join(dir, "rollup"), "claude", identity()).out;
    const shardDir = breakdownRollupShardDir(join(dir, "rollup"), "claude", "fixture", CONFIG);
    const subs = readdirSync(shardDir).filter((name) => name.endsWith(".sub.json"));
    expect(subs.length).toBeGreaterThan(0);

    // Deleted: no source file changed, the shard is not otherwise visited, the tick still notices and writes it again.
    unlinkSync(join(shardDir, subs[0]!));
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(existsSync(join(shardDir, subs[0]!))).toBe(true);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out).toEqual(expected);

    // Damaged, then the rollup file is lost: the rebuild must not skip the shard.
    writeFileSync(join(shardDir, subs[0]!), "{ not json");
    rmSync(breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG));
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out).toEqual(expected);
    expect(() => JSON.parse(readFileSync(join(shardDir, subs[0]!), "utf8"))).not.toThrow();
  });

  test("a one-file change on a big identity rewrites one shard, its subtotal, the rollup and the manifest, not the other shards", async () => {
    const dir = scratch();
    const files: Record<string, FakeFile> = {};
    for (let i = 0; i < BIG_FILES; i++) {
      files[`${CONFIG}/projects/p/f${i}.jsonl`] = { mtimeMs: NOW_MS, fingerprint: `f${i}`, lines: [claudeLine({ at: at(i % 20), input: 10, output: 5, tools: ["Bash"], id: `m${i}` })] };
    }
    const reads = fresh();
    const deps = { ...sourceDeps(files, reads, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    resetRollupWriteStats();
    await refreshIdentityRollup("claude", identity(), deps);
    expect(reads.source.length).toBe(BIG_FILES);
    reads.source.length = 0;
    const coldFiles = rollupWriteStats.files;
    expect(coldFiles).toBeGreaterThan(50); // many shards on the first build

    const one = `${CONFIG}/projects/p/f7.jsonl`;
    files[one] = { ...files[one]!, fingerprint: "f7-new", lines: [...files[one]!.lines, claudeLine({ at: at(1), input: 3, output: 0, id: "extra" })] };
    resetRollupWriteStats();
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    const names = rollupWriteStats.paths.map((path) => path.slice(path.lastIndexOf("/") + 1));
    // The work done, not the time: one source file read and four files written.
    expect(reads.source).toEqual([one]);
    expect(rollupWriteStats.files).toBe(4);
    expect(names.filter((name) => /^[a-f0-9]{2}\.json$/u.test(name)).length).toBe(1);
    expect(names.filter((name) => /^[a-f0-9]{2}\.sub\.json$/u.test(name)).length).toBe(1);
    expect(names.some((name) => name.endsWith(".manifest.json"))).toBe(true);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(BIG_FILES * 10 + 3);

    // The incremental rollup equals a full rebuild from every subtotal.
    const incremental = rollupCells(join(dir, "rollup"), "claude", identity()).out;
    rmSync(breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG));
    await refreshIdentityRollup("claude", identity(), deps);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out).toEqual(incremental);
  });

  test("a deadline in the past still makes progress and resumes without redoing it", async () => {
    const dir = scratch();
    const count = fresh();
    const deps = { ...sourceDeps(claudeFiles(), count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    const first = await refreshIdentityRollup("claude", identity(), { ...deps, deadline: 0 });
    expect(first.outcome).toBe("partial");
    expect(count.source.length).toBe(1);
    expect(existsSync(breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG))).toBe(false);
    count.source.length = 0;
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source.length).toBe(1);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000);
  });
});

describe("a live file never fails the identity", () => {
  test("a file that changes on every read still builds the rollup and counts as behind", async () => {
    const dir = scratch();
    const files = claudeFiles();
    let tick = 0;
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    deps.sourceFingerprint = (path) => (path === FILE_A ? `live-${tick++}` : files[path]!.fingerprint);
    const first = await refreshIdentityRollup("claude", identity(), deps);
    expect(first).toEqual({ outcome: "updated", behind: 1 });
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000);

    // Next tick: still moving, so it is parsed again and still behind. The stable file is not touched.
    const count = fresh();
    deps.onSourceFileRead = (path) => count.source.push(path);
    const second = await refreshIdentityRollup("claude", identity(), deps);
    expect(second.behind).toBe(1);
    expect(count.source.every((path) => path === FILE_A)).toBe(true);

    // Once it stops moving it is clean.
    deps.sourceFingerprint = (path) => (path === FILE_A ? "settled" : files[path]!.fingerprint);
    expect(await refreshIdentityRollup("claude", identity(), deps)).toEqual({ outcome: "updated", behind: 0 });
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("unchanged");
  });

  test("an unreadable file keeps its last cells and counts as behind", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    files[FILE_A]!.fingerprint = "a3";
    deps.readLines = async function* () { throw new Error("synthetic read failure"); };
    expect(await refreshIdentityRollup("claude", identity(), deps)).toEqual({ outcome: "updated", behind: 1 });
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000);
  });

  test("a failed listing keeps the last good rollup", async () => {
    const dir = scratch();
    const deps = { ...sourceDeps(claudeFiles(), fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const path = breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG);
    const before = statSync(path).mtimeMs;
    const failing = { ...deps, readdir: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } };
    expect((await refreshIdentityRollup("claude", identity(), failing)).outcome).toBe("failed");
    expect(statSync(path).mtimeMs).toBe(before);
  });

  test("junk model ids fold under one label and keep their tokens", async () => {
    const dir = scratch();
    await refreshIdentityRollup("claude", identity(), { ...sourceDeps(claudeFiles(), fresh(), dir), rollupRoot: join(dir, "rollup"), zone: "UTC" });
    const { rollup } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(rollup.dict.models).toContain("(no model reported)");
    expect(rollup.dict.models).not.toContain("<synthetic>");
  });
});

describe("collector", () => {
  const target = (name: string, extra: Partial<Identity> = {}): RollupCollectorTarget => ({ toolName: "claude", identity: identity(name, `${CONFIG}-${name}`, extra) });
  const treeFor = (names: string[]): Record<string, FakeFile> => Object.fromEntries(names.map((name) => [
    `${CONFIG}-${name}/projects/p/f.jsonl`,
    { mtimeMs: NOW_MS, fingerprint: `${name}1`, lines: [claudeLine({ at: at(2), input: 10, output: 5, id: name })] },
  ]));

  test("builds every target in a budget, several at once never overlap, and defers the rest", async () => {
    const dir = scratch();
    const names = ["a", "b", "c", "d"];
    let now = 1_000_000;
    // Each source listing advances the fake clock by 40 ms; the budget of 50 ms stops the run after a few targets.
    const base = sourceDeps(treeFor(names), fresh(), dir);
    const deps = {
      ...base,
      readdir: (path: string) => { now += 10; return base.readdir!(path); },
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      budgetMs: 50,
      clock: () => now,
      targets: async () => names.map((name) => target(name)),
    };
    const first = await refreshBreakdownRollups(deps);
    expect(first.updated + first.unchanged + first.failed).toBeGreaterThan(0);
    expect(first.deferred).toBeGreaterThan(0);
    expect(first.updated + first.deferred).toBe(names.length);
    // The next calls pick up the deferred targets first (least recently checked) until all are built.
    let guard = 0;
    while (readdirSync(join(dir, "rollup")).filter((n) => /^[a-f0-9]{64}\.json$/u.test(n)).length < names.length && guard++ < 10) {
      await refreshBreakdownRollups(deps);
    }
    expect(readdirSync(join(dir, "rollup")).filter((n) => /^[a-f0-9]{64}\.json$/u.test(n)).length).toBe(names.length);
  });

  test("the collector holds one target at a time: a second collector on the same home skips a target that the first is working on", async () => {
    const dir = scratch();
    const names = ["a", "b", "c"];
    const root = join(dir, "rollup");
    const base = sourceDeps(treeFor(names), fresh(), dir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let blockedOnce = false;
    const slow = {
      ...base,
      readLines: async function* (path: string) {
        if (!blockedOnce && path.includes("config-b/")) { blockedOnce = true; entered(); await gate; }
        yield* base.readLines!(path);
      },
      rollupRoot: root,
      zone: "UTC",
      targets: async () => names.map((name) => target(name)),
    };
    const first = refreshBreakdownRollups(slow);
    await inside;
    // The first collector is inside target b (a is done, c is waiting). A second collector may take c but must skip b.
    const bAttempt = breakdownRollupAttemptPath(root, "claude", "b", `${CONFIG}-b`);
    expect(existsSync(bAttempt)).toBe(true);
    const secondReads: string[] = [];
    const second = await refreshBreakdownRollups({ ...slow, readLines: base.readLines, onSourceFileRead: (path: string) => secondReads.push(path) });
    // The second collector must not read target b at all, must not give it a strike, and must leave the first collector's mark alone.
    expect(secondReads.some((path) => path.includes("config-b/"))).toBe(false);
    expect(second.deferred).toBeGreaterThanOrEqual(1);
    expect(readRollupProgress(root).strikes).toEqual({});
    expect(readRollupProgress(root).holdUntil).toEqual({});
    expect(existsSync(bAttempt)).toBe(true);
    release();
    const done = await first;
    expect(done.updated + done.unchanged).toBeGreaterThanOrEqual(2);
    expect(existsSync(bAttempt)).toBe(false);
    const third = await refreshBreakdownRollups({ ...slow, readLines: base.readLines });
    expect(third.failed).toBe(0);
    expect(readdirSync(root).filter((n) => /^[a-f0-9]{64}\.json$/u.test(n)).length).toBe(names.length);
  });

  test("a child killed mid-target leaves an attempt mark: the target gets a strike and is held back while the others run", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files = treeFor(["a", "b", "poison"]);
    const poisonTarget = target("poison");
    const poisonKey = breakdownRollupKey("claude", "poison", poisonTarget.identity.configDir);
    // What a SIGKILLed child leaves: the attempt mark, written before the work started.
    mkdirSync(root, { recursive: true });
    writeRollupAttempt(breakdownRollupAttemptPath(root, "claude", "poison", poisonTarget.identity.configDir));
    const order: string[] = [];
    const base = sourceDeps(files, fresh(), dir);
    const deps = {
      ...base,
      onSourceFileRead: (path: string) => { const m = /config-(a|b|poison)\//u.exec(path); if (m && !order.includes(m[1]!)) order.push(m[1]!); },
      rollupRoot: root,
      zone: "UTC",
      targets: async () => [poisonTarget, target("a"), target("b")],
    };
    const summary = await refreshBreakdownRollups(deps);
    expect(order.sort()).toEqual(["a", "b"]);
    expect(summary.updated).toBe(2);
    expect(summary.deferred).toBe(1);
    const progress = readRollupProgress(root);
    expect(existsSync(breakdownRollupAttemptPath(root, "claude", "poison", poisonTarget.identity.configDir))).toBe(false);
    expect(progress.strikes[poisonKey]).toBe(1);
    expect(progress.holdUntil[poisonKey]).toBeGreaterThan(Date.now());
    expect(readRollupStatus(root).entries[poisonKey]!.failedSince).toBeDefined();
    // Held, not forgotten: a later tick past the hold tries it again and a success clears the strike.
    const later = await refreshBreakdownRollups({ ...deps, clock: () => progress.holdUntil[poisonKey]! + 1 });
    expect(later.updated).toBe(1);
    expect(readRollupProgress(root).strikes[poisonKey]).toBeUndefined();
    expect(readRollupStatus(root).entries[poisonKey]).toBeUndefined();
  });

  test("a real child killed with SIGKILL in the middle of a target does not block the next collector run", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const config = join(dir, "kill-config");
    mkdirSync(join(config, "projects", "p"), { recursive: true });
    writeFileSync(join(config, "projects", "p", "a.jsonl"), `${claudeLine({ at: at(2), input: 5, output: 0, id: "k1" })}\n`);
    const child = Bun.spawn(["bun", "run", join(import.meta.dir, "../../support/rollup-child.ts"), root, config, join(dir, "cache")], { stdout: "pipe", stderr: "pipe" });
    const started = Date.now();
    const attemptFile = breakdownRollupAttemptPath(root, "claude", "killed", config);
    while (!existsSync(attemptFile) && Date.now() - started < 20_000) await Bun.sleep(50);
    expect(existsSync(attemptFile)).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    const killedKey = breakdownRollupKey("claude", "killed", config);
    expect(existsSync(attemptFile)).toBe(true);
    // The next run strikes it, holds it back and still builds the healthy target.
    const healthy = join(dir, "healthy-config");
    mkdirSync(join(healthy, "projects", "p"), { recursive: true });
    writeFileSync(join(healthy, "projects", "p", "h.jsonl"), `${claudeLine({ at: at(2), input: 6, output: 0, id: "h1" })}\n`);
    const summary = await refreshBreakdownRollups({
      rollupRoot: root, zone: "UTC", projectionCacheDir: join(dir, "cache2"),
      targets: async () => [
        { toolName: "claude", identity: identity("killed", config) },
        { toolName: "claude", identity: identity("healthy", healthy) },
      ],
    });
    expect(summary.updated).toBe(1);
    expect(readRollupProgress(root).strikes[killedKey]).toBe(1);
    // The dead child's lock is stale (its pid is gone), so it never blocks a later run.
    expect(acquireRollupLock(breakdownRollupLockPath(root, "claude", "killed", config))).toBeDefined();
  });

  test("a child stopped with SIGTERM clears its attempt mark and lock: no strike and no failedSince on the next run", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const config = join(dir, "term-config");
    mkdirSync(join(config, "projects", "p"), { recursive: true });
    writeFileSync(join(config, "projects", "p", "a.jsonl"), `${claudeLine({ at: at(2), input: 5, output: 0, id: "t1" })}\n`);
    const child = Bun.spawn(["bun", "run", join(import.meta.dir, "../../support/rollup-child.ts"), root, config, join(dir, "cache")], { stdout: "pipe", stderr: "pipe" });
    const attemptFile = breakdownRollupAttemptPath(root, "claude", "killed", config);
    const started = Date.now();
    while (!existsSync(attemptFile) && Date.now() - started < 20_000) await Bun.sleep(50);
    expect(existsSync(attemptFile)).toBe(true);
    child.kill("SIGTERM");
    await child.exited;
    expect(existsSync(attemptFile)).toBe(false);
    expect(existsSync(breakdownRollupLockPath(root, "claude", "killed", config))).toBe(false);
    const killedKey = breakdownRollupKey("claude", "killed", config);
    await refreshBreakdownRollups({
      rollupRoot: root, zone: "UTC", projectionCacheDir: join(dir, "cache2"),
      targets: async () => [{ toolName: "claude", identity: identity("killed", config) }],
    });
    expect(readRollupProgress(root).strikes[killedKey]).toBeUndefined();
    expect(readRollupStatus(root).entries[killedKey]).toBeUndefined();
  });

  test("a partial run is progress: it clears an earlier strike and hold", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files: Record<string, FakeFile> = {};
    for (let i = 0; i < 4; i++) files[`${CONFIG}-a/projects/p/f${i}.jsonl`] = { mtimeMs: NOW_MS, fingerprint: `f${i}`, lines: [claudeLine({ at: at(2), input: 1, output: 0, id: `m${i}` })] };
    const aTarget = target("a");
    const key = breakdownRollupKey("claude", "a", aTarget.identity.configDir);
    mkdirSync(root, { recursive: true });
    writeRollupProgress(root, { checked: {}, strikes: { [key]: 2 }, holdUntil: { [key]: 1 } });
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: root, zone: "UTC", rss: () => 10_000, maxRssBytes: 1, targets: async () => [aTarget] };
    await refreshBreakdownRollups(deps);
    const progress = readRollupProgress(root);
    expect(progress.strikes[key]).toBeUndefined();
    expect(progress.holdUntil[key]).toBeUndefined();
  });

  test("the child stops cleanly between files above the memory ceiling and resumes on the next call", async () => {
    const dir = scratch();
    const files: Record<string, FakeFile> = {};
    for (let i = 0; i < 6; i++) files[`${CONFIG}/projects/p/f${i}.jsonl`] = { mtimeMs: NOW_MS, fingerprint: `f${i}`, lines: [claudeLine({ at: at(2), input: 10, output: 0, id: `m${i}` })] };
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    const first = await refreshIdentityRollup("claude", identity(), { ...deps, rss: () => 10_000, maxRssBytes: 1 });
    expect(first.outcome).toBe("partial");
    expect(count.source.length).toBe(1);
    const second = await refreshIdentityRollup("claude", identity(), deps);
    expect(second.outcome).toBe("updated");
    expect(count.source.length).toBe(6);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(60);
  });

  test("a retired target that a series request asked for does not build before active targets", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files = treeFor(["a", "old", "b"]);
    const old = target("old", { retired: true });
    const order: string[] = [];
    const base = sourceDeps(files, fresh(), dir);
    requestBreakdownRollupFromPartition("target:claude:old", root);
    requestBreakdownRollupFromPartition("target:claude:b", root);
    const deps = {
      ...base,
      onSourceFileRead: (path: string) => { const m = /config-(a|old|b)\//u.exec(path); if (m && !order.includes(m[1]!)) order.push(m[1]!); },
      rollupRoot: root,
      zone: "UTC",
      targets: async () => [old, target("a"), target("b")],
    };
    await refreshBreakdownRollups(deps);
    expect(order).toEqual(["b", "a", "old"]);
  });

  test("a request marker is deleted only when its target finished", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files = treeFor(["a", "b"]);
    requestBreakdownRollupFromPartition("target:claude:a", root);
    requestBreakdownRollupFromPartition("target:claude:b", root);
    const base = sourceDeps(files, fresh(), dir);
    // The first target finishes, then the time budget ends: the second marker must stay.
    let now = 1_000;
    const deps = { ...base, readdir: (path: string) => { now += 100; return base.readdir!(path); }, rollupRoot: root, zone: "UTC", budgetMs: 150, clock: () => now, targets: async () => [target("a"), target("b")] };
    const summary = await refreshBreakdownRollups(deps);
    expect(summary.updated).toBe(1);
    expect(readBreakdownRollupRequests(root).length).toBe(1);
    await refreshBreakdownRollups({ ...deps, budgetMs: 100_000 });
    expect(readBreakdownRollupRequests(root)).toEqual([]);
  });

  test("a session that moves from one target to another is counted once, not on both", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files: Record<string, FakeFile> = {
      [`${CONFIG}-a/projects/p/sess-1.jsonl`]: { mtimeMs: NOW_MS, fingerprint: "s1", lines: [claudeLine({ at: at(2), input: 40, output: 0, id: "s1" })] },
      [`${CONFIG}-b/projects/p/other.jsonl`]: { mtimeMs: NOW_MS, fingerprint: "o1", lines: [claudeLine({ at: at(2), input: 5, output: 0, id: "o1" })] },
    };
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: root, zone: "UTC", targets: async () => [target("a"), target("b")] };
    await refreshBreakdownRollups(deps);
    const total = () => ["a", "b"].reduce((sum, name) => sum + (rollupCells(root, "claude", identity(name, `${CONFIG}-${name}`)).out.get("conversation/conversation")?.input ?? 0), 0);
    expect(total()).toBe(45);

    // The session file moves to target b (same name, same content).
    delete files[`${CONFIG}-a/projects/p/sess-1.jsonl`];
    files[`${CONFIG}-b/projects/p/sess-1.jsonl`] = { mtimeMs: NOW_MS, fingerprint: "s1b", lines: [claudeLine({ at: at(2), input: 40, output: 0, id: "s1" })] };
    await refreshBreakdownRollups(deps);
    // Target a keeps nothing for it any more: the session is a current file of target b.
    expect(total()).toBe(45);
    expect(rollupCells(root, "claude", identity("a", `${CONFIG}-a`)).out.get("conversation/conversation")).toBeUndefined();
  });

  test("a session archived to another folder of the same target (a deduped copy) is counted once", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files: Record<string, FakeFile> = {
      [`${CONFIG}-a/projects/p/sess-2.jsonl`]: { mtimeMs: NOW_MS, fingerprint: "s2", lines: [claudeLine({ at: at(2), input: 40, output: 0, id: "s2" })] },
    };
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: root, zone: "UTC", targets: async () => [target("a")] };
    await refreshBreakdownRollups(deps);
    delete files[`${CONFIG}-a/projects/p/sess-2.jsonl`];
    files[`${CONFIG}-a/projects/archive/sess-2.jsonl`] = { mtimeMs: NOW_MS, fingerprint: "s2-copy", lines: [claudeLine({ at: at(2), input: 40, output: 0, id: "s2" })] };
    await refreshBreakdownRollups(deps);
    expect(rollupCells(root, "claude", identity("a", `${CONFIG}-a`)).out.get("conversation/conversation")!.input).toBe(40);
  });

  test("a deleted session that no current file replaces is still kept", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files: Record<string, FakeFile> = {
      [`${CONFIG}-a/projects/p/gone.jsonl`]: { mtimeMs: NOW_MS, fingerprint: "g1", lines: [claudeLine({ at: at(2), input: 40, output: 0, id: "g" })] },
      [`${CONFIG}-a/projects/p/live.jsonl`]: { mtimeMs: NOW_MS, fingerprint: "l1", lines: [claudeLine({ at: at(2), input: 2, output: 0, id: "l" })] },
    };
    const deps = { ...sourceDeps(files, fresh(), dir), rollupRoot: root, zone: "UTC", targets: async () => [target("a")] };
    await refreshBreakdownRollups(deps);
    delete files[`${CONFIG}-a/projects/p/gone.jsonl`];
    files[`${CONFIG}-a/projects/p/live.jsonl`]!.fingerprint = "l2";
    await refreshBreakdownRollups(deps);
    expect(rollupCells(root, "claude", identity("a", `${CONFIG}-a`)).out.get("conversation/conversation")!.input).toBe(42);
  });

  test("a pool folder is its own target, a retired identity is built once at the lowest priority", async () => {
    const dir = scratch();
    const pool = target("team", { swapPool: { accounts: ["a"] } });
    const old = target("old", { retired: true });
    const files = treeFor(["a", "team", "old"]);
    const order: string[] = [];
    const base = sourceDeps(files, fresh(), dir);
    const deps = {
      ...base,
      onSourceFileRead: (path: string) => { const m = /config-(a|team|old)\//u.exec(path); if (m && !order.includes(m[1]!)) order.push(m[1]!); },
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      targets: async () => [old, pool, target("a")],
    };
    await refreshBreakdownRollups(deps);
    // Active targets first (the pool folder is one of them), the retired one last.
    expect(order.slice(0, 2).sort()).toEqual(["a", "team"]);
    expect(order[2]).toBe("old");
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "rollup"), "claude", "team", pool.identity.configDir))!.rollup.kind).toBe("pool");
    const retired = readBreakdownRollup(breakdownRollupPath(join(dir, "rollup"), "claude", "old", old.identity.configDir))!.rollup;
    expect(retired.retired).toBe(true);
    // A second run does not check the retired target again within the hour.
    const retiredKey = breakdownRollupKey("claude", "old", old.identity.configDir);
    const checkedBefore = readRollupProgress(join(dir, "rollup")).checked[retiredKey];
    expect(checkedBefore).toBeDefined();
    await refreshBreakdownRollups(deps);
    expect(readRollupProgress(join(dir, "rollup")).checked[retiredKey]).toBe(checkedBefore);
  });

  test("a source-dirty marker moves its identity to the front", async () => {
    const dir = scratch();
    const files = treeFor(["a", "b"]);
    const order: string[] = [];
    const base = sourceDeps(files, fresh(), dir);
    const deps = {
      ...base,
      onSourceFileRead: (path: string) => { const m = /config-(a|b)\//u.exec(path); if (m) order.push(m[1]!); },
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      targets: async () => [target("a"), target("b")],
    };
    await refreshBreakdownRollups(deps);
    order.length = 0;
    for (const name of ["a", "b"]) files[`${CONFIG}-${name}/projects/p/f.jsonl`]!.fingerprint = `${name}2`;
    requestBreakdownRollupFromPartition("target:claude:b", join(dir, "rollup"));
    await refreshBreakdownRollups(deps);
    expect(order[0]).toBe("b");
  });

  test("failures and lagging files go to the status file, and clear when the target recovers", async () => {
    const dir = scratch();
    const files = treeFor(["a"]);
    const fileOfA = `${CONFIG}-a/projects/p/f.jsonl`;
    const base = sourceDeps(files, fresh(), dir);
    let tick = 0;
    const deps = {
      ...base,
      sourceFingerprint: (path: string) => (path === fileOfA ? `live-${tick++}` : files[path]!.fingerprint),
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      targets: async () => [target("a")],
    };
    await refreshBreakdownRollups(deps);
    const key = Object.keys(readRollupStatus(join(dir, "rollup")).entries)[0]!;
    expect(readRollupStatus(join(dir, "rollup")).entries[key]!.behind).toBe(1);
    deps.sourceFingerprint = (path: string) => files[path]!.fingerprint;
    await refreshBreakdownRollups(deps);
    expect(readRollupStatus(join(dir, "rollup")).entries).toEqual({});
  });

  test("a source-dirty partition leaves one coalesced marker that names its identity", () => {
    const root = scratch();
    expect(requestBreakdownRollupFromPartition("target:claude:alice", root)).toBe(true);
    expect(requestBreakdownRollupFromPartition("target:claude:alice", root)).toBe(false);
    expect(requestBreakdownRollupFromPartition("special:opencode-default", root)).toBe(false);
    expect(readBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alice" }]);
    expect(readBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alice" }]);
    clearBreakdownRollupRequest("claude", "alice", root);
    expect(readBreakdownRollupRequests(root)).toEqual([]);
  });

  test("temporary files left by an interrupted write go after an hour, and only the ones this code names", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    mkdirSync(root, { recursive: true });
    const key = "a".repeat(64);
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const mine = join(root, `${key}.json.4242.${uuid}.tmp`);
    mkdirSync(join(root, `${key}.d`), { recursive: true });
    const young = join(root, `${key}.d`, `ab.sub.json.4242.${uuid}.tmp`);
    const foreign = join(root, "unrelated.tmp");
    for (const path of [mine, young, foreign]) writeFileSync(path, "x");
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(mine, old, old);
    utimesSync(foreign, old, old);
    expect(removeStaleRollupTemporaries(root)).toBe(1);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
    // The collector tick runs the same cleanup.
    utimesSync(young, old, old);
    await refreshBreakdownRollups({ rollupRoot: root, targets: async () => [], zone: "UTC" });
    expect(existsSync(young)).toBe(false);
  });
});

describe("real stat fingerprints", () => {
  function realTree() {
    const dir = scratch();
    const config = join(dir, "config");
    const file = join(config, "projects", "p", "a.jsonl");
    mkdirSync(join(config, "projects", "p"), { recursive: true });
    writeFileSync(file, `${claudeLine({ at: at(2), input: 111, output: 0, id: "r1" })}\n`);
    // A whole second, so a rewrite can restore the very same mtime.
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const id = identity("real", config);
    const count = fresh();
    const deps: Parameters<typeof refreshIdentityRollup>[2] = {
      onSourceFileRead: (path) => count.source.push(path),
      projectionCacheDir: join(dir, "source"),
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      now: () => new Date(NOW_MS),
    };
    const input = () => rollupCells(join(dir, "rollup"), "claude", id).out.get("conversation/conversation")?.input ?? 0;
    return { dir, config, file, id, deps, count, input };
  }

  test("same size and same mtime with new content is still seen", async () => {
    const t = realTree();
    await refreshIdentityRollup("claude", t.id, t.deps);
    expect(t.input()).toBe(111);
    const before = statSync(t.file);
    writeFileSync(t.file, `${claudeLine({ at: at(2), input: 222, output: 0, id: "r1" })}\n`);
    utimesSync(t.file, 1_700_000_000, 1_700_000_000);
    expect(statSync(t.file).size).toBe(before.size);
    expect(statSync(t.file).mtimeMs).toBe(before.mtimeMs);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("updated");
    expect(t.input()).toBe(222);
  });

  test("a truncated file is re-read", async () => {
    const t = realTree();
    appendFileSync(t.file, `${claudeLine({ at: at(1), input: 5, output: 0, id: "r2" })}\n`);
    await refreshIdentityRollup("claude", t.id, t.deps);
    expect(t.input()).toBe(116);
    truncateSync(t.file, 0);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("updated");
    expect(t.input()).toBe(0);
  });

  test("a moved file (same inode, size and mtime) replaces its retained entry and is not counted twice", async () => {
    const t = realTree();
    await refreshIdentityRollup("claude", t.id, t.deps);
    t.count.source.length = 0;
    const moved = join(t.config, "projects", "p", "b.jsonl");
    renameSync(t.file, moved);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("updated");
    expect(t.count.source).toEqual([moved]);
    expect(t.input()).toBe(111);
    expect(readBreakdownRollup(breakdownRollupPath(t.deps.rollupRoot!, "claude", t.id.name, t.id.configDir))!.rollup.filesRetained).toBeUndefined();
  });

  test("two refreshes at once leave one valid rollup equal to a full rescan", async () => {
    const t = realTree();
    for (let i = 0; i < 5; i++) appendFileSync(t.file, `${claudeLine({ at: at(1), input: 1, output: 1, id: `c${i}` })}\n`);
    const results = await Promise.all([refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps)]);
    // One collector works; the others see the lock and leave the target alone.
    expect(results.map((result) => result.outcome).sort()).toEqual(["locked", "locked", "updated"]);
    expect(t.input()).toBe(116);
    appendFileSync(t.file, `${claudeLine({ at: at(0, 9), input: 4, output: 0, id: "c9" })}\n`);
    const again = await Promise.all([refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps)]);
    expect(again.map((result) => result.outcome).sort()).toEqual(["locked", "updated"]);
    expect(t.input()).toBe(120);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("unchanged");
  });
});

describe("per-target lock", () => {
  test("a live owner that touches its lock keeps it; a lock with a dead owner or past the stale time is replaced; the owner is never signalled", () => {
    const dir = scratch();
    const path = join(dir, "t.lock");
    const first = acquireRollupLock(path)!;
    expect(first).toBeDefined();
    expect(acquireRollupLock(path)).toBeUndefined();
    first.release();
    expect(existsSync(path)).toBe(false);

    // Dead owner (a pid that cannot exist).
    writeFileSync(path, "4194999:abc");
    const takenOver = acquireRollupLock(path);
    expect(takenOver).toBeDefined();
    takenOver!.release();

    // Live owner (this process) that stopped touching it long ago.
    writeFileSync(path, `${process.pid}:old`);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(path, old, old);
    expect(acquireRollupLock(path, { staleMs: 15 * 60_000 })).toBeDefined();
    // Our own process is still running: nothing was signalled.
    expect(process.kill(process.pid, 0)).toBe(true);
  });

  test("a lock from another host, boot or pid namespace counts as live until the timeout, even when its pid does not exist here", () => {
    const dir = scratch();
    const path = join(dir, "env.lock");
    const mine = { host: "host-one", boot: "boot-one", ns: "pid:[1]" };
    const deadPid = 4_194_999;
    for (const other of [{ ...mine, host: "host-two" }, { ...mine, boot: "boot-two" }, { ...mine, ns: "pid:[2]" }]) {
      writeFileSync(path, JSON.stringify({ pid: deadPid, id: "x", env: other }));
      expect(acquireRollupLock(path, { env: mine })).toBeUndefined();
      expect(existsSync(path)).toBe(true);
      // Past the timeout it is replaced.
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(path, old, old);
      const taken = acquireRollupLock(path, { env: mine });
      expect(taken).toBeDefined();
      taken!.release();
    }
    // The same host, boot and namespace with a dead pid is replaced at once.
    writeFileSync(path, JSON.stringify({ pid: deadPid, id: "x", env: mine }));
    expect(acquireRollupLock(path, { env: mine })).toBeDefined();
  });

  test("the lock file records pid, host, boot id and pid namespace", () => {
    const dir = scratch();
    const path = join(dir, "rec.lock");
    const lock = acquireRollupLock(path, { env: { host: "h", boot: "b", ns: "n" } })!;
    const record = JSON.parse(readFileSync(path, "utf8")) as { pid: number; env: { host: string; boot: string; ns: string } };
    expect(record.pid).toBe(process.pid);
    expect(record.env).toEqual({ host: "h", boot: "b", ns: "n" });
    lock.release();
  });

  test("a stale takeover that claims a lock another collector just replaced puts it back and fails", () => {
    const dir = scratch();
    const path = join(dir, "race.lock");
    const env = { host: "h", boot: "b", ns: "n" };
    writeFileSync(path, JSON.stringify({ pid: 4_194_999, id: "dead", env }));
    const fresh = JSON.stringify({ pid: process.pid, id: "winner", env });
    const result = acquireRollupLock(path, {
      env,
      // After this collector judged the lock stale and before it claims it, another collector replaces it with a live one.
      beforeClaim: () => { unlinkSync(path); writeFileSync(path, fresh); },
    });
    expect(result).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(fresh);
    expect(readdirSync(dir).filter((name) => name.endsWith(".stale"))).toEqual([]);
  });

  test("two lock attempts at once give the lock to exactly one", () => {
    const dir = scratch();
    const path = join(dir, "race.lock");
    const results = [acquireRollupLock(path), acquireRollupLock(path), acquireRollupLock(path)];
    expect(results.filter((lock) => lock !== undefined).length).toBe(1);
  });
});
