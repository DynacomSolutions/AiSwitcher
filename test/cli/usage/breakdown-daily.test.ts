import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectIdentityBreakdown, type BreakdownCategory, type BreakdownDeps } from "../../../src/cli/usage/breakdown.ts";
import { dayKeyFormatter, refreshBreakdownRollups, refreshIdentityRollup, type RollupCollectorTarget } from "../../../src/cli/usage/breakdown-daily.ts";
import { requestBreakdownRollupFromPartition, takeBreakdownRollupRequests } from "../../../src/cli/usage/breakdown-rollup-requests.ts";
import {
  breakdownRollupPartsPath,
  breakdownRollupPath,
  clearBreakdownRollupCache,
  readBreakdownRollup,
  readRollupStatus,
  removeStaleRollupTemporaries,
} from "../../../src/cli/usage/breakdown-rollup-store.ts";
import type { Identity } from "../../../src/identities/types.ts";

/** Synthetic in-memory source tree: nothing here touches a real identity folder. */
interface FakeFile { mtimeMs: number; lines: string[]; fingerprint: string }
const NOW_MS = Date.parse("2026-09-10T12:00:00.000Z");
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

  test("a deleted source file leaves the rollup with no read at all", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    delete files[FILE_B];
    count.source.length = 0; count.cache.length = 0;
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source).toEqual([]);
    expect(count.cache).toEqual([]);
    const { rollup, out } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(rollup.filesRead).toBe(1);
    expect(out.has("web/WebFetch")).toBe(false);
    expect(out.get("conversation/conversation")!.input).toBe(100 + 10 + 200);
    // The parts file does not keep the deleted file's strings.
    expect(readFileSync(breakdownRollupPartsPath(join(dir, "rollup"), "claude", "fixture", CONFIG), "utf8")).not.toContain("WebFetch");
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

  test("a damaged parts file is rebuilt from the projection cache, reading a source only for a changed file", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const count = fresh();
    const deps = { ...sourceDeps(files, count, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    writeFileSync(breakdownRollupPartsPath(join(dir, "rollup"), "claude", "fixture", CONFIG), "{ not json");
    // The manifest is healthy, so an unchanged tick does not need the parts file at all.
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("unchanged");
    files[FILE_B]!.fingerprint = "b2";
    count.source.length = 0; count.cache.length = 0;
    expect((await refreshIdentityRollup("claude", identity(), deps)).outcome).toBe("updated");
    expect(count.source).toEqual([FILE_B]);
    expect(count.cache.length).toBe(2);
    expect(rollupCells(join(dir, "rollup"), "claude", identity()).out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000);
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

  test("targets are refreshed one at a time, never overlapping, even when there are many", async () => {
    const dir = scratch();
    const names = ["a", "b", "c", "d", "e", "f"];
    const base = sourceDeps(treeFor(names), fresh(), dir);
    let inFlight = 0;
    let peak = 0;
    const deps = {
      ...base,
      readLines: async function* (path: string) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          await Bun.sleep(3);
          yield* base.readLines!(path);
        } finally {
          inFlight--;
        }
      },
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      targets: async () => names.map((name) => target(name)),
    };
    const summary = await refreshBreakdownRollups(deps);
    expect(summary.updated).toBe(names.length);
    expect(peak).toBe(1);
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
      readdir: (path: string) => { const m = /config-(a|team|old)\/projects$/u.exec(path); if (m && !order.includes(m[1]!)) order.push(m[1]!); return base.readdir!(path); },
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
    order.length = 0;
    await refreshBreakdownRollups(deps);
    expect(order.sort()).toEqual(["a", "team"]);
  });

  test("a source-dirty marker moves its identity to the front", async () => {
    const dir = scratch();
    const files = treeFor(["a", "b"]);
    const order: string[] = [];
    const base = sourceDeps(files, fresh(), dir);
    const deps = {
      ...base,
      readdir: (path: string) => { const m = /config-(a|b)\/projects$/u.exec(path); if (m) order.push(m[1]!); return base.readdir!(path); },
      rollupRoot: join(dir, "rollup"),
      zone: "UTC",
      targets: async () => [target("a"), target("b")],
    };
    await refreshBreakdownRollups(deps);
    order.length = 0;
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
    expect(takeBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alice" }]);
    expect(takeBreakdownRollupRequests(root)).toEqual([]);
  });

  test("temporary files left by an interrupted write go after an hour, and only the ones this code names", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    mkdirSync(root, { recursive: true });
    const key = "a".repeat(64);
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const mine = join(root, `${key}.json.4242.${uuid}.tmp`);
    const young = join(root, `${key}.parts.json.4242.${uuid}.tmp`);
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

  test("a renamed file is one removal and one addition", async () => {
    const t = realTree();
    await refreshIdentityRollup("claude", t.id, t.deps);
    t.count.source.length = 0;
    const moved = join(t.config, "projects", "p", "b.jsonl");
    renameSync(t.file, moved);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("updated");
    expect(t.count.source).toEqual([moved]);
    expect(t.input()).toBe(111);
  });

  test("two refreshes at once leave one valid rollup equal to a full rescan", async () => {
    const t = realTree();
    for (let i = 0; i < 5; i++) appendFileSync(t.file, `${claudeLine({ at: at(1), input: 1, output: 1, id: `c${i}` })}\n`);
    const results = await Promise.all([refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps)]);
    expect(results.every((result) => result.outcome !== "failed")).toBe(true);
    expect(t.input()).toBe(116);
    appendFileSync(t.file, `${claudeLine({ at: at(0, 9), input: 4, output: 0, id: "c9" })}\n`);
    await Promise.all([refreshIdentityRollup("claude", t.id, t.deps), refreshIdentityRollup("claude", t.id, t.deps)]);
    expect(t.input()).toBe(120);
    expect((await refreshIdentityRollup("claude", t.id, t.deps)).outcome).toBe("unchanged");
  });
});
