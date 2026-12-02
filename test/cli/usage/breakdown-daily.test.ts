import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectIdentityBreakdown, type BreakdownCategory, type BreakdownDeps } from "../../../src/cli/usage/breakdown.ts";
import {
  breakdownRollupPath,
  clearBreakdownRollupCache,
  dayKeyFormatter,
  readBreakdownRollup,
  refreshBreakdownRollups,
  refreshIdentityRollup,
} from "../../../src/cli/usage/breakdown-daily.ts";
import { requestBreakdownRollupFromPartition, takeBreakdownRollupRequests } from "../../../src/cli/usage/breakdown-rollup-requests.ts";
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

function identity(name = "fixture", configDir = CONFIG): Identity {
  return { name, label: name, configDir };
}

function sourceDeps(files: Record<string, FakeFile>, reads: string[], cacheDir: string): BreakdownDeps {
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
    sourceFingerprint: (path) => files[path]!.fingerprint,
    onSourceFileRead: (path) => reads.push(path),
    projectionCacheDir: join(cacheDir, "source"),
    resolveProject: (cwd) => ({ path: cwd, source: "missing" }),
    now: () => new Date(NOW_MS),
  };
}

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

const claudeFiles = (): Record<string, FakeFile> => ({
  [`${CONFIG}/projects/p/a.jsonl`]: {
    mtimeMs: NOW_MS, fingerprint: "a1",
    lines: [
      claudeLine({ at: at(3), input: 100, output: 40, cacheRead: 500, cacheWrite: 20, tools: ["Bash", "Edit"], id: "m1" }),
      claudeLine({ at: at(3, 14), input: 10, output: 7, tools: ["mcp__fixture-server__lookup"], id: "m2" }),
      claudeLine({ at: at(1), input: 200, output: 60, tools: [], id: "m3" }),
    ],
  },
  [`${CONFIG}/projects/p/b.jsonl`]: {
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

/** Flattens the query path's categories (mcp detail rows replace their server row) to name -> cell. */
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
      const reads: string[] = [];
      const id = identity();
      const deps = { ...sourceDeps(files(), reads, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
      expect(await refreshIdentityRollup(tool, id, deps)).toBe("updated");
      const scan = await collectIdentityBreakdown(tool, id, 365, { ...sourceDeps(files(), [], scratch()), readLines: sourceDeps(files(), [], dir).readLines });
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
    const file = `${CONFIG}/projects/p/z.jsonl`;
    const files = { [file]: { mtimeMs: NOW_MS, fingerprint: "z1", lines: [claudeLine({ at: "2026-09-01T23:30:00.000Z", input: 10, output: 0, id: "z" })] } };
    const utc = { ...sourceDeps(files, [], dir), rollupRoot: join(dir, "utc"), zone: "UTC" };
    const bangkok = { ...sourceDeps(files, [], dir), rollupRoot: join(dir, "bkk"), zone: "Asia/Bangkok" };
    await refreshIdentityRollup("claude", identity(), utc);
    await refreshIdentityRollup("claude", identity(), bangkok);
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "utc"), "claude", "fixture", CONFIG))!.rollup.dict.days).toEqual(["2026-09-01"]);
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "bkk"), "claude", "fixture", CONFIG))!.rollup.dict.days).toEqual(["2026-09-02"]);
    expect(dayKeyFormatter("UTC")(Date.parse("2026-09-01T23:59:59Z"))).toBe("2026-09-01");
  });
});

describe("rollup upkeep", () => {
  test("a change in one source file re-reads only that file", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const reads: string[] = [];
    const deps = { ...sourceDeps(files, reads, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    expect(reads.length).toBe(2);
    reads.length = 0;

    expect(await refreshIdentityRollup("claude", identity(), deps)).toBe("unchanged");
    expect(reads).toEqual([]);

    const changed = `${CONFIG}/projects/p/a.jsonl`;
    files[changed] = { ...files[changed]!, fingerprint: "a2", lines: [...files[changed]!.lines, claudeLine({ at: at(0, 10), input: 7, output: 3, id: "m9" })] };
    expect(await refreshIdentityRollup("claude", identity(), deps)).toBe("updated");
    expect(reads).toEqual([changed]);
    const { out } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(out.get("conversation/conversation")!.input).toBe(100 + 10 + 200 + 5 + 1_000 + 7);
  });

  test("a deleted source file leaves the rollup", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, [], dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    delete files[`${CONFIG}/projects/p/b.jsonl`];
    const reads: string[] = [];
    deps.onSourceFileRead = (path) => reads.push(path);
    expect(await refreshIdentityRollup("claude", identity(), deps)).toBe("updated");
    expect(reads).toEqual([]);
    const { rollup, out } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(rollup.filesRead).toBe(1);
    expect(out.has("web/WebFetch")).toBe(false);
    expect(out.get("conversation/conversation")!.input).toBe(100 + 10 + 200);
  });

  test("a zone change rebuilds the day keys from cached events without reading a source file", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const reads: string[] = [];
    const deps = { ...sourceDeps(files, reads, dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    reads.length = 0;
    expect(await refreshIdentityRollup("claude", identity(), { ...deps, zone: "Pacific/Kiritimati" })).toBe("updated");
    expect(reads).toEqual([]);
    expect(readBreakdownRollup(breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG))!.rollup.zone).toBe("Pacific/Kiritimati");
  });

  test("a failing source keeps the last good rollup", async () => {
    const dir = scratch();
    const files = claudeFiles();
    const deps = { ...sourceDeps(files, [], dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const path = breakdownRollupPath(join(dir, "rollup"), "claude", "fixture", CONFIG);
    const before = statSync(path).mtimeMs;
    files[`${CONFIG}/projects/p/a.jsonl`]!.fingerprint = "a3";
    deps.readLines = async function* () { throw new Error("synthetic read failure"); };
    expect(await refreshIdentityRollup("claude", identity(), deps)).toBe("failed");
    expect(statSync(path).mtimeMs).toBe(before);
  });

  test("junk model ids fold under one label and keep their tokens", async () => {
    const dir = scratch();
    const deps = { ...sourceDeps(claudeFiles(), [], dir), rollupRoot: join(dir, "rollup"), zone: "UTC" };
    await refreshIdentityRollup("claude", identity(), deps);
    const { rollup } = rollupCells(join(dir, "rollup"), "claude", identity());
    expect(rollup.dict.models).toContain("(no model reported)");
    expect(rollup.dict.models).not.toContain("<synthetic>");
  });
});

describe("collector", () => {
  test("refreshes every active identity, skips retired ones and runs through the given limiter", async () => {
    const dir = scratch();
    const root = join(dir, "rollup");
    const files = claudeFiles();
    const retired: Identity = { ...identity("old", `${CONFIG}-old`), retired: true };
    let running = 0;
    let peak = 0;
    const summary = await refreshBreakdownRollups(async (job) => {
      running++; peak = Math.max(peak, running);
      try { return await job(); } finally { running--; }
    }, {
      ...sourceDeps(files, [], dir),
      rollupRoot: root,
      zone: "UTC",
      targets: async () => [
        { toolName: "claude", identity: identity("a") },
        { toolName: "claude", identity: retired },
        { toolName: "grok", identity: identity("g") },
      ],
    });
    expect(summary).toEqual({ updated: 1, unchanged: 0, failed: 0 });
    expect(peak).toBe(1);
    expect(readdirSync(root).filter((name) => name.endsWith(".json")).length).toBe(1);
  });

  test("a source-dirty partition leaves one coalesced marker that names its identity", () => {
    const root = scratch();
    expect(requestBreakdownRollupFromPartition("target:claude:alice", root)).toBe(true);
    expect(requestBreakdownRollupFromPartition("target:claude:alice", root)).toBe(false);
    expect(requestBreakdownRollupFromPartition("special:opencode-default", root)).toBe(false);
    expect(takeBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alice" }]);
    expect(takeBreakdownRollupRequests(root)).toEqual([]);
    mkdirSync(join(root, "requests"), { recursive: true });
  });
});
