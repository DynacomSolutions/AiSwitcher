#!/usr/bin/env bun
/**
 * Benchmark of the daily breakdown rollup against the per-query scan, on a generated synthetic tree.
 *
 *   bun run scripts/bench-breakdown-rollup.ts --dir=<scratch dir> [--files=500] [--identities=20] [--months=12] [--lines=600] [--file-days=0] [--old=1] [--keep]
 *
 * The tree (Claude JSONL, synthetic data only) goes under --dir and is deleted at the end unless --keep is given.
 * It is not part of `bun test`: it writes hundreds of files. Targets: warm all-identity all-time series read under
 * 1 s, one-file update under 2 s. The old path runs on the same tree for comparison (--old=0 skips it for huge trees).
 * The old path's real latency is higher: a cold key also waits for the next collector tick (2 minutes) before its scan
 * starts. Peak RSS is the process high-water mark (`process.resourceUsage().maxRSS`).
 * Big case: --files=10000 --identities=1 --lines=100 --old=0. By default every file spans the whole range (the worst
 * case for day cells); --file-days=3 makes each file cover 3 days like a real session.
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectBreakdownResults } from "../src/cli/usage/breakdown.ts";
import { refreshIdentityRollup } from "../src/cli/usage/breakdown-daily.ts";
import { clearBreakdownRollupCache } from "../src/cli/usage/breakdown-rollup-store.ts";
import { clearBreakdownSeriesCache, readBreakdownSeries } from "../src/cli/usage/breakdown-series.ts";
import type { Identity } from "../src/identities/types.ts";

function flag(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? fallback;
}

const dirArg = flag("dir");
if (!dirArg) throw new Error("--dir=<scratch dir> is required (a directory under the project scratch area, never /tmp)");
const files = Number(flag("files", "500"));
const identityCount = Number(flag("identities", "20"));
const months = Number(flag("months", "12"));
const lines = Number(flag("lines", "600"));
const runOld = flag("old", "1") !== "0";
const fileDays = Number(flag("file-days", "0"));
const keep = process.argv.includes("--keep");
const root = resolve(dirArg, `bench-${process.pid}`);
const NOW = Date.now();
const TOOLS = ["Bash", "Edit", "Read", "Grep", "WebFetch", "mcp__fixture-server__lookup", "mcp__fixture-server__write", "Write", "Agent"];
const MODELS = ["claude-sonnet-5", "claude-opus-5", "claude-haiku-5"];

function ms(start: number): string {
  return `${(performance.now() - start).toFixed(0)} ms`;
}

function fileLines(seed: number, lineCount: number, spanMs: number): string[] {
  const lines: string[] = [];
  let state = seed * 2654435761 % 4294967296;
  const next = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  const window = fileDays > 0 ? fileDays * 86_400_000 : spanMs;
  const start = NOW - next() * Math.max(0, spanMs - window);
  for (let i = 0; i < lineCount; i++) {
    const at = new Date(start - next() * window).toISOString();
    const tools = Array.from({ length: Math.floor(next() * 4) }, () => TOOLS[Math.floor(next() * TOOLS.length)]!);
    lines.push(JSON.stringify({
      type: "assistant", timestamp: at, cwd: "/synthetic/SYNTHETIC_FIXTURE/work",
      message: {
        id: `m${seed}-${i}`, role: "assistant", model: MODELS[Math.floor(next() * MODELS.length)],
        usage: { input_tokens: Math.floor(next() * 3000), output_tokens: Math.floor(next() * 900), cache_read_input_tokens: Math.floor(next() * 40000), cache_creation_input_tokens: Math.floor(next() * 2000) },
        content: tools.map((name) => ({ type: "tool_use", id: "t", name, input: {} })),
      },
      requestId: `r${seed}-${i}`,
    }));
  }
  return lines;
}

const identities: Identity[] = Array.from({ length: identityCount }, (_, i) => ({ name: `bench${String(i).padStart(2, "0")}`, label: `Bench ${i}`, configDir: join(root, "identities", `bench${String(i).padStart(2, "0")}`) }));
const perIdentity = Math.ceil(files / identityCount);
let written = 0;
const firstFile = join(identities[0]!.configDir, "projects", "p0", "f0.jsonl");
const spanMs = months * 30 * 86_400_000;
const generating = performance.now();
for (const [index, identity] of identities.entries()) {
  for (let f = 0; f < perIdentity && written < files; f++, written++) {
    const dir = join(identity.configDir, "projects", `p${f % 5}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${f}.jsonl`), `${fileLines(index * 100_000 + f + 1, lines, spanMs).join("\n")}\n`);
  }
}
console.log(`tree: ${written} files, ${identityCount} identities, ${months} months, ${lines} lines per file, ${fileDays > 0 ? `${fileDays} days per file` : "whole range per file"} (generated in ${ms(generating)})`);
const rss = (): string => `${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MiB`;

try {
  const rollupRoot = join(root, "rollup");
  const rollupCache = join(root, "cache-rollup");
  const oldCache = join(root, "cache-old");
  const deps = { rollupRoot, projectionCacheDir: rollupCache, zone: "UTC" };
  const registries = async () => [{ tool: "claude" as const, identities }];

  let t = performance.now();
  for (const identity of identities) await refreshIdentityRollup("claude", identity, deps);
  console.log(`rollup build, cold (parse every file once): ${ms(t)}  [peak RSS ${rss()}]`);

  t = performance.now();
  for (const identity of identities) await refreshIdentityRollup("claude", identity, deps);
  console.log(`rollup refresh, nothing changed (stat every file, read the manifest): ${ms(t)}  [peak RSS ${rss()}]`);

  clearBreakdownRollupCache(); clearBreakdownSeriesCache();
  t = performance.now();
  const first = await readBreakdownSeries({}, { root: rollupRoot, registries });
  console.log(`series, all identities, all time, rollups read from disk: ${ms(t)} (${first.body!.rows} rows, grain ${first.body!.grain}, ${first.body!.identities.length} identities)`);
  clearBreakdownSeriesCache();
  t = performance.now();
  await readBreakdownSeries({}, { root: rollupRoot, registries });
  console.log(`series, all identities, all time, rollups in memory (build the answer): ${ms(t)}`);
  t = performance.now();
  const same = await readBreakdownSeries({}, { root: rollupRoot, registries }, first.etag);
  console.log(`series, If-None-Match hit: ${ms(t)} (${same.body ? "unexpected body" : "304"})`);

  appendFileSync(firstFile, `${fileLines(99999, 20, 86_400_000).join("\n")}\n`);
  t = performance.now();
  const outcome = await refreshIdentityRollup("claude", identities[0]!, deps);
  const update = ms(t);
  t = performance.now();
  await readBreakdownSeries({}, { root: rollupRoot, registries }, first.etag);
  console.log(`one-file update (${outcome.outcome}): ${update}, then the new series answer: ${ms(t)}  [peak RSS ${rss()}]`);

  if (runOld) {
    const targets = identities.map((identity) => ({ toolName: "claude" as const, identity }));
    t = performance.now();
    await collectBreakdownResults(targets, 365, undefined, { projectionCacheDir: oldCache });
    console.log(`OLD path, 365 days, all identities, cold projection cache: ${ms(t)}`);
    t = performance.now();
    await collectBreakdownResults(targets, 365, undefined, { projectionCacheDir: oldCache });
    console.log(`OLD path, 365 days, all identities, warm projection cache: ${ms(t)}  [peak RSS ${rss()}]`);
  }
} finally {
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.log(`kept: ${root}`);
}
