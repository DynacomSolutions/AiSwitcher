import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearBreakdownRollupCache, refreshIdentityRollup, type RollupDeps } from "../../src/cli/usage/breakdown-daily.ts";
import { clearBreakdownSeriesCache, readBreakdownSeries, breakdownSeriesRevision, type BreakdownSeriesDeps } from "../../src/cli/usage/breakdown-series.ts";
import { takeBreakdownRollupRequests } from "../../src/cli/usage/breakdown-rollup-requests.ts";
import { createApp } from "../../src/server/app.ts";
import type { Identity } from "../../src/identities/types.ts";

const NOW_MS = Date.parse("2026-09-10T12:00:00.000Z");
const dirs: string[] = [];
afterEach(() => { clearBreakdownRollupCache(); clearBreakdownSeriesCache(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "ais-breakdown-series-")); dirs.push(dir); return dir; };

const at = (daysAgo: number) => new Date(NOW_MS - daysAgo * 86_400_000).toISOString();
const line = (when: string, input: number, output: number, tools: string[], id: string, model = "claude-sonnet-5") => JSON.stringify({
  type: "assistant", timestamp: when,
  message: { id, role: "assistant", model, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    content: tools.map((name) => ({ type: "tool_use", id: "t", name, input: {} })) },
});

const cfg = (name: string) => `/synthetic/SYNTHETIC_FIXTURE/${name}`;
const alpha: Identity = { name: "alpha", label: "Alpha", configDir: cfg("alpha") };
const beta: Identity = { name: "beta", label: "Beta", configDir: cfg("beta") };
const gamma: Identity = { name: "gamma", label: "Gamma", configDir: cfg("gamma") };
const oldOne: Identity = { name: "old", label: "Old", configDir: cfg("old"), retired: true };
const pool: Identity = { name: "team", label: "Team", configDir: cfg("team"), swapPool: { accounts: ["alpha", "beta"] } };

const sources: Record<string, Array<{ fingerprint: string; lines: string[] }>> = {
  alpha: [{ fingerprint: "1", lines: [line(at(2), 100, 40, ["Bash", "Edit"], "a1"), line(at(1), 50, 10, [], "a2")] }],
  beta: [{ fingerprint: "1", lines: [line(at(400), 70, 30, ["WebFetch"], "b1"), line(at(1), 5, 5, ["mcp__fixture-server__lookup"], "b2", "<synthetic>")] }],
  gamma: [],
  old: [{ fingerprint: "1", lines: [line(at(5), 9, 9, [], "o1")] }],
};

function depsFor(root: string, cache: string): RollupDeps {
  const files: Record<string, { mtimeMs: number; lines: string[]; fingerprint: string }> = {};
  for (const [name, list] of Object.entries(sources)) list.forEach((file, i) => { files[`${cfg(name)}/projects/p/f${i}.jsonl`] = { mtimeMs: NOW_MS, ...file }; });
  return {
    readdir: (path) => {
      const prefix = `${path}/`;
      const kids = new Set<string>();
      for (const p of Object.keys(files)) if (p.startsWith(prefix)) kids.add(p.slice(prefix.length).split("/")[0]!);
      return [...kids];
    },
    isDirectory: (path) => Object.keys(files).some((p) => p.startsWith(`${path}/`)),
    mtimeMs: (path) => files[path]?.mtimeMs ?? NOW_MS,
    readLines: async function* (path: string) { for (const l of files[path]?.lines ?? []) yield l; },
    sourceFingerprint: (path) => files[path]!.fingerprint,
    projectionCacheDir: join(cache, "source"),
    now: () => new Date(NOW_MS),
    rollupRoot: root,
    zone: "UTC",
  };
}

async function buildAll(root: string, cache: string, which: Identity[] = [alpha, beta, gamma, oldOne]): Promise<void> {
  for (const identity of which) await refreshIdentityRollup("claude", identity, depsFor(root, cache));
}

const registries: BreakdownSeriesDeps["registries"] = async () => [
  { tool: "claude", identities: [alpha, beta, gamma, oldOne, pool] },
  { tool: "codex", identities: [] },
];

function sum(body: Awaited<ReturnType<typeof readBreakdownSeries>>["body"], key: "input" | "output" | "calls") {
  return body!.columns[key].reduce((a, b) => a + b, 0);
}

describe("breakdown series reader", () => {
  test("all identities, all time: no 365 day cap, retired history kept, junk model folded", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const { body } = await readBreakdownSeries({}, { root, registries });
    expect(body!.estimate).toBe(true);
    expect(body!.label).toContain("ESTIMATES");
    expect(body!.identities.map((i) => `${i.id}:${i.state}`)).toEqual(["claude.alpha:ready", "claude.beta:ready", "claude.gamma:ready", "claude.old:ready"]);
    // beta's 400 day old line is in the answer, and so is the retired identity's history.
    expect(body!.totals.input).toBe(100 + 50 + 70 + 5 + 9);
    expect(body!.totals.output).toBe(40 + 10 + 30 + 5 + 9);
    expect(body!.days.length).toBe(4);
    expect(body!.models).toContain("(no model reported)");
    expect(body!.models).not.toContain("<synthetic>");
    expect(body!.zone).toBe("UTC");
    expect(body!.complete).toBe(true);
    expect(sum(body, "input")).toBe(body!.totals.input);
  });

  test("a range filters rows and totals; an unbounded answer is the sum of every bounded slice", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const all = (await readBreakdownSeries({}, { root, registries })).body!;
    const recent = (await readBreakdownSeries({ from: "2026-09-08", to: "2026-09-09" }, { root, registries })).body!;
    const old = (await readBreakdownSeries({ to: "2026-01-01" }, { root, registries })).body!;
    const middle = (await readBreakdownSeries({ from: "2026-01-02", to: "2026-09-07" }, { root, registries })).body!;
    const late = (await readBreakdownSeries({ from: "2026-09-10" }, { root, registries })).body!;
    expect(recent.days.every((day) => day >= "2026-09-08" && day <= "2026-09-09")).toBe(true);
    expect(old.totals.input).toBe(70);
    expect(middle.totals.input).toBe(9);
    expect(recent.totals.input + old.totals.input + middle.totals.input + late.totals.input).toBe(all.totals.input);
  });

  test("a pool selects all its members; a named identity selects one", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const viaPool = (await readBreakdownSeries({ pool: ["claude.team"] }, { root, registries })).body!;
    expect(viaPool.identities.map((i) => i.id)).toEqual(["claude.alpha", "claude.beta"]);
    const direct = (await readBreakdownSeries({ identity: ["claude.alpha", "beta"] }, { root, registries })).body!;
    expect(direct.identities.map((i) => i.id)).toEqual(["claude.alpha", "claude.beta"]);
    expect(direct.totals).toEqual(viaPool.totals);
    const one = (await readBreakdownSeries({ identity: ["claude.alpha"] }, { root, registries })).body!;
    expect(one.totals.input).toBe(150);
    // Provider spelling and a bare pool name work too.
    expect((await readBreakdownSeries({ pool: ["team"], identity: [] }, { root, registries })).body!.identities.length).toBe(2);
    expect((await readBreakdownSeries({ identity: ["anthropic.alpha"] }, { root, registries })).body!.identities.length).toBe(1);
  });

  test("a retired identity is answered from its rollup when it is named", async () => {
    const root = scratch();
    await buildAll(root, scratch(), [oldOne]);
    const { body } = await readBreakdownSeries({ identity: ["old"] }, { root, registries });
    expect(body!.identities[0]).toMatchObject({ id: "claude.old", state: "ready", retired: true });
  });

  test("a missing rollup answers building and asks the collector once", async () => {
    const root = scratch();
    await buildAll(root, scratch(), [alpha]);
    const asked: string[] = [];
    const deps = { root, registries, requestBuild: (tool: string, name: string) => { asked.push(`${tool}.${name}`); } };
    const { body } = await readBreakdownSeries({ pool: ["team"] }, deps);
    expect(body!.identities.map((i) => `${i.id}:${i.state}`)).toEqual(["claude.alpha:ready", "claude.beta:building"]);
    expect(body!.complete).toBe(false);
    expect(asked).toEqual(["claude.beta"]);
    expect(body!.totals.input).toBe(150);
  });

  test("the default request marker is one coalesced file per identity", async () => {
    const root = scratch();
    await readBreakdownSeries({ identity: ["alpha"] }, { root, registries });
    await readBreakdownSeries({ identity: ["alpha"] }, { root, registries });
    expect(takeBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alpha" }]);
  });

  test("bad input is a 400 error", async () => {
    const root = scratch();
    for (const bad of [{ from: "2026-13-40" }, { from: "yesterday" }, { from: "2026-02-01", to: "2026-01-01" }, { tool: "grok" }, { identity: ["nobody"] }, { pool: ["alpha"] }, { identity: ["claude."] }]) {
      await expect(readBreakdownSeries(bad, { root, registries })).rejects.toMatchObject({ status: 400 });
    }
  });

  test("group keeps only the asked dimensions and the totals stay equal", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const full = (await readBreakdownSeries({}, { root, registries })).body!;
    const byKind = (await readBreakdownSeries({ group: [] }, { root, registries })).body!;
    expect(byKind.columns.name).toBeUndefined();
    expect(byKind.columns.model).toBeUndefined();
    expect(byKind.rows).toBeLessThan(full.rows);
    expect(byKind.totals).toEqual(full.totals);
    const byIdentity = (await readBreakdownSeries({ group: ["identity"] }, { root, registries })).body!;
    expect(byIdentity.columns.identity!.length).toBe(byIdentity.rows);
  });

  test("mcp rows fold to their server unless detail is asked", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    expect((await readBreakdownSeries({}, { root, registries })).body!.names).toContain("mcp:fixture-server");
    expect((await readBreakdownSeries({ detail: true }, { root, registries })).body!.names).toContain("mcp__fixture-server__lookup");
  });

  test("the ETag follows the rollup files and ifNoneMatch skips the build", async () => {
    const root = scratch();
    const cache = scratch();
    await buildAll(root, cache);
    const first = await readBreakdownSeries({}, { root, registries });
    const again = await readBreakdownSeries({}, { root, registries }, first.etag);
    expect(again.etag).toBe(first.etag);
    expect(again.body).toBeUndefined();
    expect((await readBreakdownSeries({}, { root, registries }, `W/${first.etag}, "other"`)).body).toBeUndefined();
    sources.alpha![0]!.fingerprint = "2";
    sources.alpha![0]!.lines.push(line(at(0), 1, 1, [], "a9"));
    try {
      await buildAll(root, cache, [alpha]);
      const changed = await readBreakdownSeries({}, { root, registries }, first.etag);
      expect(changed.etag).not.toBe(first.etag);
      expect(changed.body!.totals.input).toBe(first.body!.totals.input + 1);
    } finally {
      sources.alpha![0]!.fingerprint = "1";
      sources.alpha![0]!.lines.pop();
    }
  });

  test("the topic revision changes when a rollup is rewritten", async () => {
    const root = scratch();
    expect(breakdownSeriesRevision(root).files).toBe(0);
    await buildAll(root, scratch(), [alpha]);
    const one = breakdownSeriesRevision(root);
    expect(one.files).toBe(1);
    await buildAll(root, scratch(), [beta]);
    expect(breakdownSeriesRevision(root).revision).not.toBe(one.revision);
    expect(readdirSync(root).length).toBeGreaterThan(0);
    expect(statSync(root).isDirectory()).toBe(true);
  });
});

describe("GET /api/usage/breakdown/series", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129" };

  test("answers rows with an ETag and 304 on a match; keeps the console guard", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const app = createApp({ ...base, breakdownRollupRoot: root, breakdownSeries: { registries } });
    const res = await app.request("/api/usage/breakdown/series?pool=claude.team&from=2026-09-01", { headers });
    expect(res.status).toBe(200);
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    const body = await res.json() as { identities: unknown[]; totals: { input: number }; estimate: boolean };
    expect(body.estimate).toBe(true);
    expect(body.identities.length).toBe(2);
    expect(body.totals.input).toBe(150 + 5);

    const cached = await app.request("/api/usage/breakdown/series?pool=claude.team&from=2026-09-01", { headers: { ...headers, "If-None-Match": etag } });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
    expect(cached.headers.get("ETag")).toBe(etag);

    expect((await app.request("/api/usage/breakdown/series?identity=claude.alpha&identity=claude.beta", { headers })).status).toBe(200);
    expect((await app.request("/api/usage/breakdown/series?identity=claude.alpha,claude.beta", { headers })).status).toBe(200);
    expect((await app.request("/api/usage/breakdown/series?from=nope", { headers })).status).toBe(400);
    expect((await createApp({ ...base, peerAddress: "203.0.113.9" }).request("/api/usage/breakdown/series", { headers })).status).toBe(401);
  });

  test("never scans: a request with no rollup answers building", async () => {
    const root = scratch();
    const app = createApp({ ...base, breakdownRollupRoot: root, breakdownSeries: { registries, requestBuild: () => undefined } });
    const body = await (await app.request("/api/usage/breakdown/series", { headers })).json() as { identities: Array<{ state: string }>; rows: number; complete: boolean };
    expect(body.identities.map((i) => i.state)).toEqual(["building", "building", "building"]);
    expect(body.rows).toBe(0);
    expect(body.complete).toBe(false);
  });
});
