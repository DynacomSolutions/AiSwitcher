import { expect, test } from "bun:test";
import type { AccountTree } from "../../apps/web/src/lib/account-tree.ts";
import {
  BREAKDOWN_SCHEMA, BREAKDOWN_TOOLS, breakdownFilterCount, breakdownParams, breakdownQuery, breakdownToolOptions, breakdownTree,
  buildBreakdownChart, decodeBreakdownSeries, effectiveGranularity, filterRows, isBuilding, labelChart, mapLegacyBreakdownParams,
  metricValue, rankConsumers, seriesStatus, statusText, sourceLabel, sourceNotes, totalsByKind, totalsOfRows, type BreakdownState,
} from "../../apps/web/src/lib/breakdown-view.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import type { BreakdownSeriesIdentity, BreakdownSeriesResponse } from "../../apps/web/src/types/api.ts";

/** A dotted tool token, built so the source holds no dotted literal. */
const tok = (tool: string, name: string): string => [tool, name].join(".");

interface R { day: string | null; kind: string; name: string; calls: number; input: number; output: number; cacheRead?: number; cacheWrite?: number; cost: number }

function answer(rows: R[], identities: BreakdownSeriesIdentity[] = [], extra: Partial<BreakdownSeriesResponse> = {}): BreakdownSeriesResponse {
  const days = [...new Set(rows.flatMap((r) => (r.day === null ? [] : [r.day])))].sort();
  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  const names = [...new Set(rows.map((r) => r.name))];
  return {
    estimate: true, label: "ESTIMATES", attribution: "rule", range: { from: null, to: null }, identities, days, kinds, names, models: [],
    columns: {
      day: rows.map((r) => (r.day === null ? -1 : days.indexOf(r.day))),
      kind: rows.map((r) => kinds.indexOf(r.kind)),
      name: rows.map((r) => names.indexOf(r.name)),
      calls: rows.map((r) => r.calls), input: rows.map((r) => r.input), output: rows.map((r) => r.output),
      cacheRead: rows.map((r) => r.cacheRead ?? 0), cacheWrite: rows.map((r) => r.cacheWrite ?? 0), costUsd: rows.map((r) => r.cost),
    },
    rows: rows.length,
    totals: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    grain: "day", truncated: false, complete: true, notes: [],
    ...extra,
  };
}

const ROWS: R[] = [
  { day: "2026-11-02", kind: "conversation", name: "conversation", calls: 3, input: 100, output: 10, cacheRead: 50, cost: 1 },
  { day: "2026-11-02", kind: "tool", name: "Bash", calls: 2, input: 0, output: 20, cost: 0.5 },
  { day: "2026-11-03", kind: "tool", name: "Bash", calls: 1, input: 0, output: 5, cost: 0.25 },
  { day: "2026-11-03", kind: "mcp", name: "mcp:chrome", calls: 4, input: 0, output: 40, cacheWrite: 8, cost: 2 },
  { day: "2026-11-09", kind: "conversation", name: "conversation", calls: 1, input: 10, output: 1, cost: 0.1 },
  { day: null, kind: "edit", name: "Edit", calls: 2, input: 0, output: 6, cost: 0.4 },
];

const STATE: BreakdownState = { tool: [], kind: [], identity: [], pool: [], since: 0, g: "day", metric: "cost", from: "", to: "" };

test("decode gives one row per column index, day -1 is undated", () => {
  const d = decodeBreakdownSeries(answer(ROWS));
  expect(d.rows).toHaveLength(6);
  expect(d.rows[5]).toMatchObject({ day: "", kind: "edit", name: "Edit", calls: 2, output: 6, cost: 0.4 });
  expect(d.rows[3]).toMatchObject({ day: "2026-11-03", kind: "mcp", name: "mcp:chrome", cacheWrite: 8 });
  expect(d.kinds).toEqual(["conversation", "mcp", "edit", "tool"]);
});

test("totals equal the hand sums", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const t = totalsOfRows(rows);
  expect(t.calls).toBe(13);
  expect(t.input).toBe(110);
  expect(t.output).toBe(82);
  expect(t.cacheRead).toBe(50);
  expect(t.cacheWrite).toBe(8);
  expect(t.tokens).toBe(250);
  expect(t.prompt).toBe(168);
  expect(t.cost).toBeCloseTo(4.25, 10);
  expect(metricValue(t, "calls")).toBe(13);
  expect(metricValue(t, "tokens")).toBe(250);
  const byKind = totalsByKind(rows, []);
  expect(byKind.map((k) => k.kind)).toEqual(["conversation", "mcp", "edit", "tool"]);
  expect(byKind.map((k) => k.totals.calls)).toEqual([4, 4, 2, 3]);
  expect(byKind.reduce((s, k) => s + k.totals.cost, 0)).toBeCloseTo(t.cost, 10);
});

test("kind filter keeps only the chosen kinds", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const kept = filterRows(rows, { kind: ["tool", "mcp"], since: 0 }, "2026-11-10");
  expect(kept).toHaveLength(3);
  expect(totalsOfRows(kept).calls).toBe(7);
});

test("a period drops older and undated rows", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  // Last 7 days ending 2026-11-09 starts on 2026-11-03.
  const kept = filterRows(rows, { kind: [], since: 7 }, "2026-11-09");
  expect(kept.map((r) => r.day)).toEqual(["2026-11-03", "2026-11-03", "2026-11-09"]);
});

test("daily chart: dense buckets, zero for a quiet day, undated apart", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const c = buildBreakdownChart(rows, ["conversation", "mcp", "edit", "tool"], "day", "cost");
  expect(c.series).toEqual(["conversation", "mcp", "tool"]);
  expect(c.buckets[0]!.key).toBe("2026-11-02");
  expect(c.buckets).toHaveLength(8);
  expect(c.buckets[0]!.values).toEqual({ conversation: 1, mcp: 0, tool: 0.5 });
  expect(c.buckets[1]!.values).toEqual({ conversation: 0, mcp: 2, tool: 0.25 });
  expect(c.buckets[2]!.values).toEqual({ conversation: 0, mcp: 0, tool: 0 });
  expect(c.buckets[7]!.values.conversation).toBeCloseTo(0.1, 10);
  expect(c.undated).toBeCloseTo(0.4, 10);
});

test("weekly chart starts on Monday and sums the days; calls metric", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const c = buildBreakdownChart(rows, ["conversation", "mcp", "tool"], "week", "calls");
  expect(c.buckets.map((b) => b.key)).toEqual(["2026-11-02", "2026-11-09"]);
  expect(c.buckets[0]!.values).toEqual({ conversation: 3, mcp: 4, tool: 3 });
  expect(c.buckets[1]!.values).toEqual({ conversation: 1, mcp: 0, tool: 0 });
  expect(c.undated).toBe(2);
});

test("monthly tokens chart sums all token types", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const c = buildBreakdownChart(rows, [], "month", "tokens");
  expect(c.buckets).toHaveLength(1);
  expect(c.buckets[0]!.key).toBe("2026-11-01");
  expect(c.buckets[0]!.values).toEqual({ conversation: 100 + 10 + 50 + 10 + 1, mcp: 48, tool: 25 });
  expect(c.undated).toBe(6);
});

test("no rows gives no buckets, never a zero bucket", () => {
  expect(buildBreakdownChart([], [], "day", "cost")).toEqual({ buckets: [], series: [], undated: 0 });
});

test("labelChart renames conversation to chat and keeps the values", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const c = labelChart(buildBreakdownChart(rows, [], "week", "calls"));
  expect(c.series).toEqual(["chat", "mcp", "tool"]);
  expect(c.buckets[0]!.values.chat).toBe(3);
});

test("a granularity finer than the answer grain is raised", () => {
  expect(effectiveGranularity("day", "week")).toBe("week");
  expect(effectiveGranularity("week", "month")).toBe("month");
  expect(effectiveGranularity("month", "week")).toBe("month");
  expect(effectiveGranularity("day", "day")).toBe("day");
});

test("top consumers rank by the metric with shares that add up to 1", () => {
  const rows = decodeBreakdownSeries(answer(ROWS)).rows;
  const byCost = rankConsumers(rows, "cost");
  expect(byCost.map((r) => `${r.kind}/${r.name}`)).toEqual(["mcp/mcp:chrome", "conversation/conversation", "tool/Bash", "edit/Edit"]);
  expect(byCost[0]!.totals.cost).toBe(2);
  expect(byCost[1]!.totals.cost).toBeCloseTo(1.1, 10);
  expect(byCost[2]!.totals.calls).toBe(3);
  expect(byCost.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1, 10);
  expect(byCost[0]!.share).toBeCloseTo(2 / 4.25, 10);
  const byCalls = rankConsumers(rows, "calls");
  expect(byCalls.map((r) => r.name)).toEqual(["conversation", "mcp:chrome", "Bash", "Edit"]);
  expect(rankConsumers([], "cost")).toEqual([]);
});

test("the server query: nothing selected means all, a tool filter drops other tools", () => {
  const all = breakdownQuery(STATE, "2026-11-10");
  expect(all).toEqual({ empty: false, identity: [], pool: [], tool: "", from: "" });
  expect(breakdownParams(all)).toEqual({ group: "name" });

  const q = breakdownQuery({ ...STATE, tool: ["claude"], identity: [tok("codex", "x"), tok("claude", "b"), tok("claude", "a")], pool: [tok("claude", "p")], since: 30 }, "2026-11-30");
  expect(q).toEqual({ empty: false, identity: [tok("claude", "a"), tok("claude", "b")], pool: [tok("claude", "p")], tool: "claude", from: "2026-11-01" });
  expect(breakdownParams(q)).toEqual({ group: "name", identity: `${tok("claude", "a")},${tok("claude", "b")}`, pool: tok("claude", "p"), tool: "claude", from: "2026-11-01" });

  // Two tools request identity grouping so the client can filter by tool. A selection that the tool excludes matches nothing.
  const multi = breakdownQuery({ ...STATE, tool: ["claude", "codex"] }, "2026-11-10");
  expect(multi.tool).toBe("");
  expect(multi.includeIdentity).toBe(true);
  expect(breakdownParams(multi)).toEqual({ group: "identity,name" });
  expect(breakdownQuery({ ...STATE, tool: ["codex"], identity: [tok("claude", "a")] }, "2026-11-10").empty).toBe(true);
  expect(breakdownQuery({ ...STATE, tool: ["claude", "codex"], identity: [tok("gemini", "g")] }, "2026-11-10").empty).toBe(true);
});

test("multi-tool filter keeps only rows belonging to the selected tools", () => {
  const identities: BreakdownSeriesIdentity[] = [
    { id: tok("claude", "a"), tool: "claude", identity: "a", kind: "identity", state: "ready" },
    { id: tok("codex", "b"), tool: "codex", identity: "b", kind: "identity", state: "ready" },
    { id: tok("localllm", "c"), tool: "localllm", identity: "c", kind: "identity", state: "ready" },
  ];
  const base = answer(
    [
      { day: "2026-11-02", kind: "conversation", name: "conversation", calls: 1, input: 100, output: 10, cost: 1 },
      { day: "2026-11-02", kind: "tool", name: "Bash", calls: 2, input: 0, output: 20, cost: 0.5 },
      { day: "2026-11-02", kind: "conversation", name: "conversation", calls: 3, input: 300, output: 30, cost: 0 },
    ],
    identities,
  );
  base.columns.identity = [0, 1, 2];
  const decoded = decodeBreakdownSeries(base);
  expect(decoded.rows.map((r) => r.tool)).toEqual(["claude", "codex", "localllm"]);
  const kept = filterRows(decoded.rows, { tool: ["claude", "localllm"], kind: [], since: 0 }, "2026-11-10");
  expect(kept.map((r) => r.tool)).toEqual(["claude", "localllm"]);
  expect(totalsOfRows(kept).input).toBe(400);
});

test("kind, bucketing and ranking never change the server query", () => {
  const base = breakdownParams(breakdownQuery(STATE, "2026-11-10"));
  expect(breakdownParams(breakdownQuery({ ...STATE, kind: ["mcp"], g: "week", metric: "calls", from: "2026-11-01", to: "2026-11-05" }, "2026-11-10"))).toEqual(base);
});

test("series status reports building, stale, failed and retained", () => {
  const ids: BreakdownSeriesIdentity[] = [
    { id: tok("claude", "a"), tool: "claude", identity: "a", kind: "identity", state: "ready", filesRetained: 2 },
    { id: tok("claude", "b"), tool: "claude", identity: "b", kind: "identity", state: "stale", filesBehind: 3, filesRetained: 1 },
    { id: tok("codex", "c"), tool: "codex", identity: "c", kind: "identity", state: "building" },
    { id: tok("codex", "d"), tool: "codex", identity: "d", kind: "identity", state: "missing", failedSince: "2026-11-02T00:00:00Z" },
    { id: tok("codex", "e"), tool: "codex", identity: "e", kind: "identity", state: "missing", failedSince: "2026-11-01T00:00:00Z" },
  ];
  const s = seriesStatus(ids);
  expect(s).toMatchObject({ total: 5, ready: 2, filesBehind: 3, filesRetained: 3, failedSince: "2026-11-01T00:00:00Z" });
  expect(s.building).toEqual([tok("codex", "c")]);
  const text = statusText(s, true);
  expect(text).toContain("Building the first rollup for 1 of 5 accounts. Figures cover the other 2 only.");
  expect(text).toContain("1 account may lag by 3 files.");
  expect(text).toContain("failed since 2026-11-01T00:00:00Z for 2 accounts");
  expect(text).toContain("3 source files are gone but still count.");
  expect(statusText(seriesStatus([]), false)).toBe("");
});

test("a first build with no rows is building, never an empty result", () => {
  const s = seriesStatus([{ id: tok("claude", "a"), tool: "claude", identity: "a", kind: "identity", state: "building" }]);
  expect(isBuilding(s, false)).toBe(true);
  expect(isBuilding(s, true)).toBe(false);
  expect(statusText(s, false)).toBe("Building the first rollup for this account. Figures appear when it is ready.");
});

test("URL schema round trip, defaults removed, keys sorted", () => {
  expect(writeUrlState(BREAKDOWN_SCHEMA, parseUrlState(BREAKDOWN_SCHEMA, new URLSearchParams())).toString()).toBe("");
  const state: BreakdownState = { tool: ["claude", "codex"], kind: ["mcp", "tool"], identity: [tok("claude", "a")], pool: [tok("claude", "p")], since: 30, g: "week", metric: "calls", from: "2026-11-02", to: "2026-11-09" };
  const written = writeUrlState(BREAKDOWN_SCHEMA, state);
  expect([...written.keys()]).toEqual([...written.keys()].sort());
  expect(parseUrlState(BREAKDOWN_SCHEMA, new URLSearchParams(written.toString()))).toEqual(state);
  // Invalid values fall back to the defaults.
  const bad = parseUrlState(BREAKDOWN_SCHEMA, new URLSearchParams("tool=bad%20tool&since=5&g=year&metric=x&from=2026-13-40"));
  expect(bad).toEqual({ ...STATE });
  // All catalog providers and dynamic provider slugs round-trip cleanly.
  expect(parseUrlState(BREAKDOWN_SCHEMA, new URLSearchParams("tool=grok,gemini,localllm,basalt,bedrock,custom-provider")).tool).toEqual([
    "basalt",
    "bedrock",
    "custom-provider",
    "gemini",
    "grok",
    "localllm",
  ]);
});

const TREE: AccountTree = {
  providers: [
    { provider: "claude", pools: [], direct: [{ provider: "claude", name: "alpha", label: "alpha", retired: false }], retired: [] },
    { provider: "codex", pools: [], direct: [{ provider: "codex", name: "alpha", label: "alpha", retired: false }], retired: [] },
    { provider: "gemini", pools: [], direct: [{ provider: "gemini", name: "g", label: "g", retired: false }], retired: [] },
  ],
};

test("the breakdown tree and tool options include the full provider catalog plus dynamic series providers", () => {
  expect(breakdownTree(TREE).providers.map((p) => p.provider)).toEqual(["claude", "codex", "gemini"]);
  expect([...BREAKDOWN_TOOLS]).toEqual([
    "claude",
    "codex",
    "gemini",
    "grok",
    "kimi",
    "opencode",
    "zai",
    "subq",
    "localllm",
    "basalt",
    "bedrock",
  ]);
  const opts = breakdownToolOptions([
    { id: tok("custom", "acct"), tool: "custom", identity: "acct", kind: "identity", state: "ready" },
  ]).map((o) => o.value);
  expect(opts).toContain("basalt");
  expect(opts).toContain("localllm");
  expect(opts).toContain("bedrock");
  expect(opts).toContain("custom");
});

test("old links: days maps to the period, a bare name to every tool that has it", () => {
  const mapped = (q: string, tree?: AccountTree) => mapLegacyBreakdownParams(new URLSearchParams(q), tree)?.toString() ?? null;
  expect(mapped("days=30")).toBe("since=30");
  expect(mapped("days=365")).toBe("");
  expect(mapped("days=7&since=90")).toBe("since=90");
  expect(mapped("identity=alpha", TREE)).toBe(`identity=${encodeURIComponent(tok("claude", "alpha"))}%2C${encodeURIComponent(tok("codex", "alpha"))}`);
  expect(mapped("identity=codex:alpha&days=90", TREE)).toBe(`identity=${encodeURIComponent(tok("codex", "alpha"))}&since=90`);
  expect(mapped("identity=nobody", TREE)).toBe("");
  // A bare name waits for the tree. A new-style link needs no change.
  expect(mapped("identity=alpha")).toBeNull();
  expect(mapped(`identity=${tok("claude", "alpha")}&since=7`, TREE)).toBeNull();
  expect(mapped("tool=claude&kind=mcp")).toBeNull();
});

test("filter count: identity and pool are one group, the default period is not a filter", () => {
  expect(breakdownFilterCount(STATE)).toBe(0);
  expect(breakdownFilterCount({ ...STATE, tool: ["claude"], identity: ["a"], pool: ["b"], kind: ["mcp"], since: 7 })).toBe(4);
});

test("source notes: ledger names the source, catching up, tool data day and the lower bound", () => {
  expect(sourceLabel("gateway-ledger")).toBe("Gateway ledger");
  expect(sourceLabel("transcripts")).toBe("Transcripts");
  expect(sourceNotes({ source: "transcripts", complete: true, toolDataFrom: null })).toBe("Source: Transcripts (estimates).");
  const done = sourceNotes({ source: "gateway-ledger", complete: true, toolDataFrom: "2026-11-20" });
  expect(done).toContain("Source: Gateway ledger (estimates).");
  expect(done).toContain("Tool data starts on 2026-11-20. Earlier days count as chat.");
  expect(done).toContain("Per-tool call counts are a lower bound.");
  expect(done).not.toContain("catching up");
  const behind = sourceNotes({ source: "gateway-ledger", complete: false, toolDataFrom: null });
  expect(behind).toContain("Rollup is catching up. Totals are partial.");
  expect(behind).toContain("No tool data yet");
});

test("decode reads source and toolDataFrom, defaulting to transcripts", () => {
  expect(decodeBreakdownSeries(answer(ROWS)).source).toBe("transcripts");
  const d = decodeBreakdownSeries(answer(ROWS, [], { source: "gateway-ledger", toolDataFrom: "2026-11-02" }));
  expect([d.source, d.toolDataFrom]).toEqual(["gateway-ledger", "2026-11-02"]);
});
