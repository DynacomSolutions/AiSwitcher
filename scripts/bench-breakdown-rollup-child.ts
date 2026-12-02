#!/usr/bin/env bun
/**
 * Benchmark of ONE big identity, with every rollup run in a REAL child process (a fresh `bun` per run, like the scan child), so peak
 * RSS is the child's own high-water mark and bytes written are measured from the files on disk, not from a counter.
 *
 *   bun run scripts/bench-breakdown-rollup-child.ts --dir=<scratch dir> [--files=10000] [--lines=100] [--months=12] [--file-days=3] [--budget-ms=45000] [--keep]
 *
 * Synthetic Claude JSONL under --dir (deleted at the end unless --keep). Steps: cold build (child runs repeat, each with the time budget
 * and the memory ceiling, until the rollup is complete), an unchanged run, a one-file update. --file-days=0 makes every file span the
 * whole range (the worst case for day cells). Not part of `bun test`.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { refreshIdentityRollup } from "../src/cli/usage/breakdown-daily.ts";

function flag(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? fallback;
}

const childOp = flag("child");
if (childOp) {
  // Child: one refresh of the identity, then a JSON line with the numbers of this process.
  const [config, rollupRoot, cache] = [flag("config")!, flag("root")!, flag("cache")!];
  const started = performance.now();
  const result = await refreshIdentityRollup("claude", { name: "big", label: "Big", configDir: config }, {
    rollupRoot, projectionCacheDir: cache, zone: "UTC", deadline: Date.now() + Number(flag("budget-ms", "45000")),
  });
  console.log(JSON.stringify({ op: childOp, outcome: result.outcome, ms: Math.round(performance.now() - started), maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
  process.exit(0);
}

const dirArg = flag("dir");
if (!dirArg) throw new Error("--dir=<scratch dir> is required (under the project scratch area, never /tmp)");
const files = Number(flag("files", "10000"));
const lines = Number(flag("lines", "100"));
const months = Number(flag("months", "12"));
const fileDays = Number(flag("file-days", "3"));
const budgetMs = flag("budget-ms", "45000")!;
const keep = process.argv.includes("--keep");
const root = resolve(dirArg, `bench-child-${process.pid}`);
const config = join(root, "config");
const rollupRoot = join(root, "rollup");
const cache = join(root, "cache");
const NOW = Date.now();
const TOOLS = ["Bash", "Edit", "Read", "Grep", "WebFetch", "mcp__fixture-server__lookup", "Write", "Agent"];
const MODELS = ["claude-sonnet-5", "claude-opus-5", "claude-haiku-5"];

function fileLines(seed: number, count: number): string[] {
  let state = (seed * 2654435761) % 4294967296;
  const next = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  const span = months * 30 * 86_400_000;
  const window = fileDays > 0 ? fileDays * 86_400_000 : span;
  const start = NOW - next() * Math.max(0, span - window);
  return Array.from({ length: count }, (_, i) => JSON.stringify({
    type: "assistant", timestamp: new Date(start - next() * window).toISOString(),
    message: {
      id: `m${seed}-${i}`, role: "assistant", model: MODELS[Math.floor(next() * MODELS.length)],
      usage: { input_tokens: Math.floor(next() * 3000), output_tokens: Math.floor(next() * 900), cache_read_input_tokens: Math.floor(next() * 40000), cache_creation_input_tokens: Math.floor(next() * 2000) },
      content: Array.from({ length: Math.floor(next() * 4) }, () => ({ type: "tool_use", id: "t", name: TOOLS[Math.floor(next() * TOOLS.length)], input: {} })),
    },
    requestId: `r${seed}-${i}`,
  }));
}

/** path -> "inode:size" of every file under the folders, to tell which files a run wrote. */
function snapshot(...folders: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      const info = statSync(path);
      if (info.isDirectory()) walk(path);
      else out.set(path, `${info.ino}:${info.size}:${info.mtimeMs}`);
    }
  };
  for (const folder of folders) walk(folder);
  return out;
}

function written(before: Map<string, string>, after: Map<string, string>): { files: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  for (const [path, value] of after) {
    if (before.get(path) === value) continue;
    count++;
    bytes += Number(value.split(":")[1]);
  }
  return { files: count, bytes };
}

function runChild(op: string): ChildRun {
  const result = Bun.spawnSync(["bun", "run", import.meta.path, `--child=${op}`, `--config=${config}`, `--root=${rollupRoot}`, `--cache=${cache}`, `--budget-ms=${budgetMs}`], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`child failed: ${result.stderr.toString().slice(0, 400)}`);
  return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as ChildRun;
}

type ChildRun = { outcome: string; ms: number; maxRssMiB: number };
/** One line of numbers for a child run. */
function describeRun({ outcome, ms, maxRssMiB }: ChildRun): string {
  return `${outcome}, ${ms} ms, peak RSS ${maxRssMiB} MiB`;
}

const mib = (bytes: number): string => `${(bytes / 1048576).toFixed(2)} MiB`;
try {
  const generating = performance.now();
  for (let f = 0; f < files; f++) {
    const dir = join(config, "projects", `p${f % 40}`);
    if (f < 40) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${f}.jsonl`), `${fileLines(f + 1, lines).join("\n")}\n`);
  }
  console.log(`tree: ${files} files, ${lines} lines each, ${fileDays > 0 ? `${fileDays} days per file` : "whole range per file"}, ${months} months (${(performance.now() - generating).toFixed(0)} ms)`);

  let before = snapshot(rollupRoot, cache);
  let runs = 0;
  let total = 0;
  let peak = 0;
  for (;;) {
    const r = runChild("cold");
    runs++; total += r["ms"]; peak = Math.max(peak, r["maxRssMiB"]);
    console.log(`  cold run ${runs}: ${describeRun(r)}`);
    if (r["outcome"] !== "partial") break;
  }
  let w = written(before, snapshot(rollupRoot, cache));
  console.log(`cold build: ${runs} child run(s), ${total} ms in all, worst peak RSS ${peak} MiB, wrote ${w.files} files / ${mib(w.bytes)} (shards, subtotals, rollup, manifest and projection caches)`);

  before = snapshot(rollupRoot, cache);
  let r = runChild("unchanged");
  w = written(before, snapshot(rollupRoot, cache));
  console.log(`unchanged run: ${describeRun(r)}, wrote ${w.files} files / ${mib(w.bytes)}`);

  appendFileSync(join(config, "projects", "p0", "f0.jsonl"), `${fileLines(999_999, 20).join("\n")}\n`);
  before = snapshot(rollupRoot, cache);
  r = runChild("one-file");
  w = written(before, snapshot(rollupRoot, cache));
  console.log(`one-file update: ${describeRun(r)}, wrote ${w.files} files / ${mib(w.bytes)}`);
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.log(`kept: ${root}`);
}
