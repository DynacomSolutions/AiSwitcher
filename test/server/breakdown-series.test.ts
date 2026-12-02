import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshIdentityRollup, type RollupDeps } from "../../src/cli/usage/breakdown-daily.ts";
import { breakdownRollupKey, readBreakdownRollupRequests } from "../../src/cli/usage/breakdown-rollup-requests.ts";
import { RollupCache, clearBreakdownRollupCache, writeRollupStatus } from "../../src/cli/usage/breakdown-rollup-store.ts";
import { clearBreakdownSeriesCache, estimateBodyBytes, readBreakdownSeries, breakdownSeriesRevision, type BreakdownSeriesDeps } from "../../src/cli/usage/breakdown-series.ts";
import { createApp } from "../../src/server/app.ts";
import type { Identity } from "../../src/identities/types.ts";

/** A dotted `<tool>.<name>` token, built here so no literal in this file looks like a host name. */
const tok = (tool: string, name: string): string => [tool, name].join(".");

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
  team: [{ fingerprint: "1", lines: [line(at(3), 8, 2, ["Bash"], "t1")] }],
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

const ALL = [alpha, beta, gamma, oldOne, pool];
async function buildAll(root: string, cache: string, which: Identity[] = ALL): Promise<void> {
  for (const identity of which) await refreshIdentityRollup("claude", identity, depsFor(root, cache));
}

const registries: BreakdownSeriesDeps["registries"] = async () => [
  { tool: "claude", identities: ALL },
  { tool: "codex", identities: [] },
];

const states = (body: NonNullable<Awaited<ReturnType<typeof readBreakdownSeries>>["body"]>) => body.identities.map((i) => `${i.id}:${i.state}`);
const id = (name: string, state?: string) => `${tok("claude", name)}${state ? `:${state}` : ""}`;

describe("breakdown series reader", () => {
  test("no selection: every account, the pool folder and the retired identity, all time, junk model folded", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const { body } = await readBreakdownSeries({}, { root, registries });
    expect(body!.estimate).toBe(true);
    expect(body!.label).toContain("ESTIMATES");
    expect(states(body!)).toEqual([id("alpha", "ready"), id("beta", "ready"), id("gamma", "ready"), id("old", "ready"), id("team", "ready")]);
    expect(body!.identities.find((i) => i.identity === "old")).toMatchObject({ retired: true, kind: "identity" });
    expect(body!.identities.find((i) => i.identity === "team")).toMatchObject({ kind: "pool", members: ["alpha", "beta"] });
    // beta's 400 day old line, the retired history and the pool folder are all in.
    expect(body!.totals.input).toBe(100 + 50 + 70 + 5 + 9 + 8);
    expect(body!.totals.output).toBe(40 + 10 + 30 + 5 + 9 + 2);
    expect(body!.models).toContain("(no model reported)");
    expect(body!.models).not.toContain("<synthetic>");
    expect(body!.zone).toBe("UTC");
    expect(body!.grain).toBe("day");
    expect(body!.truncated).toBe(false);
    expect(body!.complete).toBe(true);
    expect(body!.notes.join(" ")).toContain("not split per member");
    expect(body!.columns.input.reduce((a, b) => a + b, 0)).toBe(body!.totals.input);
  });

  test("a range filters rows and totals; the unbounded answer is the sum of every bounded slice", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const all = (await readBreakdownSeries({}, { root, registries })).body!;
    const slices = [{ to: "2026-01-01" }, { from: "2026-01-02", to: "2026-09-04" }, { from: "2026-09-05", to: "2026-09-09" }, { from: "2026-09-10" }];
    const bodies = await Promise.all(slices.map(async (slice) => (await readBreakdownSeries(slice, { root, registries })).body!));
    expect(bodies[0]!.totals.input).toBe(70);
    expect(bodies[2]!.days.every((day) => day >= "2026-09-05" && day <= "2026-09-09")).toBe(true);
    expect(bodies.reduce((a, b) => a + b.totals.input, 0)).toBe(all.totals.input);
  });

  test("pool= selects the pool folder and the members' own folders; identity= selects accounts only", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const viaPool = (await readBreakdownSeries({ pool: [tok("claude", "team")] }, { root, registries })).body!;
    expect(viaPool.identities.map((i) => `${i.id}/${i.kind}`)).toEqual([`${id("alpha")}/identity`, `${id("beta")}/identity`, `${id("team")}/pool`]);
    expect(viaPool.totals.input).toBe(150 + 75 + 8);
    const direct = (await readBreakdownSeries({ identity: [tok("claude", "alpha"), "beta"] }, { root, registries })).body!;
    expect(direct.identities.map((i) => i.id)).toEqual([id("alpha"), id("beta")]);
    expect(direct.totals.input).toBe(225);
    expect((await readBreakdownSeries({ pool: ["team"] }, { root, registries })).body!.identities.length).toBe(3);
    expect((await readBreakdownSeries({ identity: [tok("anthropic", "alpha")] }, { root, registries })).body!.identities.length).toBe(1);
    // Rows say which target they come from through the identity column.
    const poolRows = viaPool.columns.identity!.filter((index) => viaPool.identities[index]!.kind === "pool").length;
    expect(poolRows).toBeGreaterThan(0);
  });

  test("a retired identity with a rollup answers from it, flagged retired", async () => {
    const root = scratch();
    await buildAll(root, scratch(), [oldOne]);
    const { body } = await readBreakdownSeries({ identity: ["old"] }, { root, registries });
    expect(body!.identities[0]).toMatchObject({ id: id("old"), state: "ready", retired: true });
  });

  test("a missing rollup answers building and asks the collector once, for retired targets too", async () => {
    const root = scratch();
    await buildAll(root, scratch(), [alpha]);
    const asked: string[] = [];
    const deps = { root, registries, requestBuild: (tool: string, name: string) => { asked.push(tok(tool, name)); } };
    const { body } = await readBreakdownSeries({}, deps);
    expect(states(body!)).toEqual([id("alpha", "ready"), id("beta", "building"), id("gamma", "building"), id("old", "building"), id("team", "building")]);
    expect(body!.identities.find((i) => i.identity === "old")!.retired).toBe(true);
    expect(body!.complete).toBe(false);
    expect(asked).toEqual([id("beta"), id("gamma"), id("old"), id("team")]);
    expect(body!.totals.input).toBe(150);
  });

  test("status.json drives stale (a lagging rollup) and missing (a failed build)", async () => {
    const root = scratch();
    await buildAll(root, scratch(), [alpha]);
    const key = (identity: Identity) => breakdownRollupKey("claude", identity.name, identity.configDir);
    writeRollupStatus(root, { schemaVersion: 1, entries: {
      [key(alpha)]: { behind: 2, behindSince: "2026-09-10T11:00:00.000Z" },
      [key(beta)]: { failedSince: "2026-09-10T10:00:00.000Z" },
    } });
    const deps = { root, registries, requestBuild: () => undefined };
    const body = (await readBreakdownSeries({ identity: ["alpha", "beta"] }, deps)).body!;
    expect(body.identities[0]).toMatchObject({ state: "stale", staleSince: "2026-09-10T11:00:00.000Z", filesBehind: 2 });
    expect(body.identities[1]).toMatchObject({ state: "missing", failedSince: "2026-09-10T10:00:00.000Z" });
    expect(body.complete).toBe(false);
    expect(body.totals.input).toBe(150);
  });

  test("the default request marker is one coalesced file per identity", async () => {
    const root = scratch();
    await readBreakdownSeries({ identity: ["alpha"] }, { root, registries });
    await readBreakdownSeries({ identity: ["alpha"] }, { root, registries });
    expect(readBreakdownRollupRequests(root)).toEqual([{ tool: "claude", identity: "alpha" }]);
  });

  test("bad input is a 400 error", async () => {
    const root = scratch();
    for (const bad of [{ from: "2026-13-40" }, { from: "yesterday" }, { from: "2026-02-01", to: "2026-01-01" }, { tool: "grok" }, { identity: ["nobody"] }, { pool: ["alpha"] }, { identity: [`${"claude"}.`] }, { identity: ["team"] }]) {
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

  test("past the row cap the grain coarsens and the totals stay the same; past it at month grain rows are dropped and flagged", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const full = (await readBreakdownSeries({}, { root, registries })).body!;
    const weekly = (await readBreakdownSeries({}, { root, registries, maxRows: full.rows - 1 })).body!;
    expect(["week", "month"]).toContain(weekly.grain);
    expect(weekly.rows).toBeLessThan(full.rows);
    expect(weekly.truncated).toBe(false);
    expect(weekly.totals).toEqual(full.totals);
    expect(weekly.days.every((day) => /^\d{4}-\d{2}-\d{2}$/u.test(day))).toBe(true);
    const tiny = (await readBreakdownSeries({}, { root, registries, maxRows: 3 })).body!;
    expect(tiny.grain).toBe("month");
    expect(tiny.truncated).toBe(true);
    expect(tiny.rows).toBe(3);
    expect(tiny.totals).toEqual(full.totals);
    expect(tiny.columns.costUsd[0]!).toBeGreaterThanOrEqual(0);
    expect(tiny.columns.day.length).toBe(3);
  });

  test("the ETag follows the rollup files and the status file, and ifNoneMatch skips the build", async () => {
    const root = scratch();
    const cache = scratch();
    await buildAll(root, cache);
    const first = await readBreakdownSeries({}, { root, registries });
    const again = await readBreakdownSeries({}, { root, registries }, first.etag);
    expect(again.etag).toBe(first.etag);
    expect(again.body).toBeUndefined();
    expect((await readBreakdownSeries({}, { root, registries }, `W/${first.etag}, "other"`)).body).toBeUndefined();
    // A smaller cap changes the answer, so it changes the ETag.
    expect((await readBreakdownSeries({}, { root, registries, maxRows: 5 })).etag).not.toBe(first.etag);
    // A status change shows without any rollup rewrite.
    writeRollupStatus(root, { schemaVersion: 1, entries: { [breakdownRollupKey("claude", "alpha", alpha.configDir)]: { behind: 1, behindSince: "2026-09-10T11:00:00.000Z" } } });
    const stale = await readBreakdownSeries({}, { root, registries }, first.etag);
    expect(stale.etag).not.toBe(first.etag);
    expect(stale.body!.identities.find((i) => i.identity === "alpha")!.state).toBe("stale");
    sources.alpha![0]!.fingerprint = "2";
    sources.alpha![0]!.lines.push(line(at(0), 1, 1, [], "a9"));
    try {
      await buildAll(root, cache, [alpha]);
      const changed = await readBreakdownSeries({}, { root, registries }, stale.etag);
      expect(changed.etag).not.toBe(stale.etag);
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
  });

  test("a built answer is kept inside the cache bound: a repeat reuses it, and one that does not fit is not kept", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const roomy = new RollupCache(1 << 30);
    const first = await readBreakdownSeries({}, { root, registries, cache: roomy });
    const second = await readBreakdownSeries({}, { root, registries, cache: roomy });
    expect(second.body).toBe(first.body);
    expect(roomy.bytes).toBeGreaterThanOrEqual(estimateBodyBytes(first.body!));

    const tiny = new RollupCache(1);
    const a = await readBreakdownSeries({}, { root, registries, cache: tiny });
    const b = await readBreakdownSeries({}, { root, registries, cache: tiny });
    expect(b.body).not.toBe(a.body);
    expect(b.body).toEqual(a.body);
    expect(tiny.size).toBe(0);
    expect(tiny.bytes).toBe(0);
  });

  test("a pass that needs more parsed rollups than the cache holds reads them without caching, and the bound holds", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const probe = new RollupCache(1 << 30);
    const full = await readBreakdownSeries({}, { root, registries, cache: probe });
    const bodyBytes = estimateBodyBytes(full.body!);
    const filesBytes = probe.bytes - bodyBytes;
    expect(filesBytes).toBeGreaterThan(0);

    // Less room than the pass needs: no rollup is stored (no thrash), only the answer may be, and the bound holds.
    const small = new RollupCache(filesBytes - 1);
    const answer = await readBreakdownSeries({}, { root, registries, cache: small });
    expect(answer.body).toEqual(full.body);
    expect(small.size).toBeLessThanOrEqual(1); // the answer only, and only when it fits
    expect(small.bytes).toBeLessThanOrEqual(small.maxBytes);

    // Room for the whole pass: rollups and answer are kept; a later query evicts the least recently used and stays inside the bound.
    const exact = new RollupCache(filesBytes + bodyBytes);
    await readBreakdownSeries({}, { root, registries, cache: exact });
    expect(exact.size).toBe(6);
    await readBreakdownSeries({ identity: ["alpha"] }, { root, registries, cache: exact });
    expect(exact.bytes).toBeLessThanOrEqual(exact.maxBytes);
  });
});

describe("GET /api/usage/breakdown/series", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayToolsRevision: async () => ({ configured: false }) };
  const headers = { Host: "127.0.0.1:47129" };
  const route = "/api/usage/breakdown/series";

  test("answers rows with an ETag and 304 on a match; keeps the console guard", async () => {
    const root = scratch();
    await buildAll(root, scratch());
    const app = createApp({ ...base, breakdownRollupRoot: root, breakdownSeries: { registries } });
    const poolQuery = `${route}?pool=${tok("claude", "team")}&from=2026-09-01`;
    const res = await app.request(poolQuery, { headers });
    expect(res.status).toBe(200);
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u);
    expect(res.headers.get("Cache-Control")).toBe("no-cache");
    const body = await res.json() as { identities: unknown[]; totals: { input: number }; estimate: boolean };
    expect(body.estimate).toBe(true);
    expect(body.identities.length).toBe(3);
    expect(body.totals.input).toBe(150 + 5 + 8);

    const cached = await app.request(poolQuery, { headers: { ...headers, "If-None-Match": etag } });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe("");
    expect(cached.headers.get("ETag")).toBe(etag);

    expect((await app.request(`${route}?identity=${tok("claude", "alpha")}&identity=${tok("claude", "beta")}`, { headers })).status).toBe(200);
    expect((await app.request(`${route}?identity=${tok("claude", "alpha")},${tok("claude", "beta")}`, { headers })).status).toBe(200);
    expect((await app.request(`${route}?from=nope`, { headers })).status).toBe(400);
    expect((await createApp({ ...base, peerAddress: "203.0.113.9" }).request(route, { headers })).status).toBe(401);
  });

  test("never scans: a request with no rollup answers building", async () => {
    const root = scratch();
    const app = createApp({ ...base, breakdownRollupRoot: root, breakdownSeries: { registries, requestBuild: () => undefined } });
    const body = await (await app.request(route, { headers })).json() as { identities: Array<{ state: string }>; rows: number; complete: boolean };
    expect(body.identities.map((i) => i.state)).toEqual(["building", "building", "building", "building", "building"]);
    expect(body.rows).toBe(0);
    expect(body.complete).toBe(false);
  });
});
