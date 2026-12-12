import { expect, test } from "bun:test";
import type { AccountTree } from "../../apps/web/src/lib/account-tree.ts";
import { identityToken } from "../../apps/web/src/lib/account-tree.ts";
import { decodeUsageSeries, identityKey } from "../../apps/web/src/lib/usage-cube.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import {
  activeFilterCount, buildChartData, buildUsageView, cubeToken, dayInZone, filterSources, gatewayUsageDays, periodRange, tokenSegments, usageOptions, USAGE_SCHEMA,
  type UsageState,
} from "../../apps/web/src/lib/usage-view.ts";
import type { UsageSeriesResponse } from "../../apps/web/src/types/api.ts";

const LABEL = "(no model reported)";

interface R {
  day: string | null; provider: string; identity: string; pool?: string; app?: string; model?: string;
  source: "gateway" | "host"; kind?: "estimate" | "real";
  input: number; output: number; cacheRead?: number; cacheWrite?: number; messages?: number; cost?: number;
}

/** Builds a columnar answer from readable rows. */
function cube(rows: R[]): UsageSeriesResponse {
  const dict = { day: [] as string[], provider: [] as string[], identity: [] as string[], pool: [] as string[], app: [] as string[], consumer: [] as string[], model: [] as string[], source: ["gateway", "host"] as Array<"gateway" | "host">, costKind: ["estimate", "real"] as Array<"estimate" | "real"> };
  const id = (list: string[], v: string | undefined): number => {
    if (v === undefined) return -1;
    const i = list.indexOf(v);
    if (i >= 0) return i;
    list.push(v);
    return list.length - 1;
  };
  const columns = { day: [] as number[], provider: [] as number[], identity: [] as number[], pool: [] as number[], app: [] as number[], consumer: [] as number[], model: [] as number[], source: [] as number[], costKind: [] as number[], input: [] as number[], output: [] as number[], cacheRead: [] as number[], cacheWrite: [] as number[], reasoning: [] as number[], messages: [] as number[], cost: [] as number[] };
  for (const r of rows) {
    columns.day.push(r.day === null ? -1 : id(dict.day, r.day));
    columns.provider.push(id(dict.provider, r.provider));
    columns.identity.push(id(dict.identity, r.identity));
    columns.pool.push(id(dict.pool, r.pool));
    columns.app.push(id(dict.app, r.app));
    columns.consumer.push(-1);
    columns.model.push(id(dict.model, r.model));
    columns.source.push(r.source === "gateway" ? 0 : 1);
    columns.costKind.push(r.kind === "real" ? 1 : 0);
    columns.input.push(r.input);
    columns.output.push(r.output);
    columns.cacheRead.push(r.cacheRead ?? 0);
    columns.cacheWrite.push(r.cacheWrite ?? 0);
    columns.reasoning.push(0);
    columns.messages.push(r.messages ?? 1);
    columns.cost.push(r.cost ?? 0);
  }
  return {
    generatedAt: "2026-11-19T08:00:00.000Z", zone: "UTC", dayRule: "", from: null, to: null, noModelLabel: LABEL, modelRule: "", appRule: "", costRule: "",
    gatewayAppGrain: true, segments: [], rows: rows.length, dict, columns, errors: [],
  };
}

const ROWS: R[] = [
  { day: "2026-10-01", provider: "anthropic", identity: "m1", source: "host", input: 1000, output: 0, cost: 1 },
  { day: "2026-11-18", provider: "anthropic", identity: "m1", pool: "agent-pool", app: "app-one", model: "sonnet-x", source: "gateway", input: 40, output: 20, cacheRead: 5, messages: 2, cost: 0.06 },
  { day: "2026-11-18", provider: "anthropic", identity: "m2", pool: "agent-pool", app: "app-two", model: "opus-x", source: "gateway", input: 10, output: 10, cost: 0.5 },
  { day: "2026-11-18", provider: "anthropic", identity: "m1", source: "host", input: 100, output: 50, cost: 0.15 },
  { day: "2026-11-19", provider: "openai", identity: "c1", app: "app-three", model: "gpt-x", source: "gateway", input: 30, output: 10, cost: 0.04 },
  { day: "2026-11-19", provider: "anthropic", identity: "m3", app: "app-one", model: "sonnet-x", source: "gateway", input: 7, output: 1, cost: 0.01 },
  { day: "2026-11-19", provider: "anthropic", identity: "m1", source: "host", input: 0, output: 0, kind: "real", cost: 2 },
];

const TREE: AccountTree = {
  providers: [
    {
      provider: "claude",
      pools: [{ provider: "claude", name: "agent-pool", members: ["m1", "m2"].map((name) => ({ provider: "claude", name, label: name, retired: false })) }],
      direct: [{ provider: "claude", name: "m3", label: "m3", retired: false }],
      retired: [],
    },
    { provider: "codex", pools: [], direct: [{ provider: "codex", name: "c1", label: "c1", retired: false }], retired: [] },
  ],
};

const DEFAULTS = parseUrlState(USAGE_SCHEMA, new URLSearchParams()) as UsageState;
// The tests below were written for the day and tokens view. The page default is month and cost.
const state = (patch: Partial<UsageState>): UsageState => ({ ...DEFAULTS, g: "day", metric: "tokens", ...patch });
const decoded = decodeUsageSeries(cube(ROWS));
const TODAY = "2026-11-19";
const view = (patch: Partial<UsageState>) => buildUsageView(decoded, state(patch), TREE, TODAY);

test("with no filter, the total card is the sum of its four segments and of the chart", () => {
  const v = view({});
  // Hand sum: 1000 + 65 + 20 + 150 + 40 + 8 = 1283 tokens.
  expect(v.totals.tokens).toBe(1283);
  const segments = tokenSegments(v.totals);
  expect(segments.map((s) => s.key)).toEqual(["input", "cacheWrite", "output", "cacheRead"]);
  expect(segments.reduce((n, s) => n + s.value, 0)).toBe(v.totals.tokens);
  expect(v.chart.buckets.reduce((n, b) => n + Object.values(b.values).reduce((a, c) => a + c, 0), 0)).toBe(v.totals.tokens);
  expect(v.modelLeftOut).toBeNull();
});

test("the model filter changes the total, the chart and the model table, and counts what it leaves out", () => {
  const v = view({ model: ["sonnet-x"] });
  // Hand sum: 40+20+5 + 7+1 = 73 tokens.
  expect(v.totals.tokens).toBe(73);
  expect(v.totals.messages).toBe(3);
  expect(v.chart.buckets.map((b) => b.key)).toEqual(["2026-11-18", "2026-11-19"]);
  expect(v.chart.buckets.map((b) => b.values["anthropic"])).toEqual([65, 8]);
  expect(v.chart.series).toEqual(["anthropic"]);
  expect(v.models.map((m) => [m.label, m.totals.tokens])).toEqual([["sonnet-x", 73]]);
  // Host rows have no model: 1000 + 150 tokens are left out, the real-cost row holds none.
  expect(v.modelLeftOut).toBe(1150);
});

test("two models add up, and the other models leave the chart", () => {
  const v = view({ model: ["sonnet-x", "gpt-x"] });
  expect(v.totals.tokens).toBe(73 + 40);
  expect(v.chart.series).toEqual(["anthropic", "openai"]);
});

test("a pool tick selects all its members, and the pool and identity forms agree", () => {
  const pool = view({ pool: [identityToken("claude", "agent-pool")] });
  const members = view({ identity: [identityToken("claude", "m1"), identityToken("claude", "m2")] });
  // m1 and m2 hold 1000 + 65 + 20 + 150 tokens.
  expect(pool.totals.tokens).toBe(1235);
  expect(members.totals.tokens).toBe(pool.totals.tokens);
  expect(cubeToken(identityToken("claude", "m1"))).toBe(identityKey("anthropic", "m1"));
  expect(cubeToken(identityToken("codex", "c1"))).toBe(identityKey("openai", "c1"));
});

test("a selection the tree does not know matches nothing", () => {
  expect(view({ identity: [identityToken("claude", "gone")] }).totals.tokens).toBe(0);
});

test("the app filter leaves out host rows and says how many tokens", () => {
  const v = view({ app: ["app-one"] });
  expect(v.totals.tokens).toBe(65 + 8);
  expect(v.appLeftOut).toBe(1000 + 150);
});

test("the period cuts days and ends today", () => {
  expect(periodRange(30, TODAY)).toEqual({ from: "2026-10-21", to: "2026-11-19" });
  expect(periodRange(0, TODAY)).toEqual({});
  expect(view({ since: 30 }).totals.tokens).toBe(283);
  expect(view({ since: 7, model: ["sonnet-x"] }).totals.tokens).toBe(73);
  expect(dayInZone(Date.parse("2026-11-19T20:00:00Z"), "Asia/Bangkok")).toBe("2026-11-20");
  expect(dayInZone(Date.parse("2026-11-19T20:00:00Z"), "No/Such_Zone")).toBe("2026-11-19");
});

test("estimate and real cost stay apart in the totals and the cost chart", () => {
  const v = view({ metric: "cost" });
  expect(v.totals.costReal).toBe(2);
  expect(v.totals.costEstimate).toBeCloseTo(1 + 0.06 + 0.5 + 0.15 + 0.04 + 0.01, 9);
  const plotted = v.chart.buckets.reduce((n, b) => n + Object.values(b.values).reduce((a, c) => a + c, 0), 0);
  expect(plotted).toBeCloseTo(v.totals.costEstimate, 9);
});

test("the chart pads empty days between the first and last bucket and orders series by size", () => {
  const data = buildChartData(decoded.rows, "day", "tokens");
  expect(data.buckets[0]!.key).toBe("2026-10-01");
  expect(data.buckets[data.buckets.length - 1]!.key).toBe("2026-11-19");
  expect(data.buckets).toHaveLength(50);
  expect(data.buckets.find((b) => b.key === "2026-10-02")!.values["anthropic"]).toBe(0);
  expect(data.series).toEqual(["anthropic", "openai"]);
  const months = buildChartData(decoded.rows, "month", "tokens");
  expect(months.buckets.map((b) => b.key)).toEqual(["2026-10-01", "2026-11-01"]);
});

test("model options never hold a junk id or the no-model label", () => {
  const junk = decodeUsageSeries(cube([
    ...ROWS,
    { day: "2026-11-19", provider: "anthropic", identity: "m1", model: "<synthetic>", source: "gateway", input: 1, output: 1 },
    { day: "2026-11-19", provider: "anthropic", identity: "m1", model: LABEL, source: "gateway", input: 1, output: 1 },
  ]));
  expect(usageOptions(junk.rows).models).toEqual(["gpt-x", "opus-x", "sonnet-x"]);
  expect(usageOptions(junk.rows).providers).toEqual(["anthropic", "openai"]);
  expect(usageOptions(junk.rows).apps).toEqual(["app-one", "app-three", "app-two"]);
  // A junk id typed into the URL filters nothing.
  expect(buildUsageView(junk, state({ model: ["<synthetic>"] }), TREE, TODAY).totals.tokens).toBe(buildUsageView(junk, state({}), TREE, TODAY).totals.tokens);
});

test("the sources table follows the provider, identity and model filters", () => {
  const rows = [
    { provider: "anthropic", identity: { name: "m1" }, report: { entries: [{ model: "sonnet-x" }] } },
    { provider: "anthropic", identity: { name: "m2" }, report: { entries: [{ model: "opus-x" }] } },
    { provider: "openai", identity: { name: "c1" }, report: undefined },
  ];
  expect(filterSources(rows, state({}), TREE)).toHaveLength(3);
  expect(filterSources(rows, state({ provider: ["openai"] }), TREE)).toHaveLength(1);
  expect(filterSources(rows, state({ pool: [identityToken("claude", "agent-pool")] }), TREE)).toHaveLength(2);
  expect(filterSources(rows, state({ model: ["opus-x"] }), TREE).map((r) => r.identity.name)).toEqual(["m2"]);
  expect(filterSources(rows, state({ since: 7, model: ["opus-x"] }), TREE)).toEqual([rows[1]]);
});

test("the URL schema round trips every filter, and defaults leave the URL", () => {
  const full: UsageState = {
    provider: ["anthropic", "openai"], identity: [identityToken("claude", "m3")], pool: [identityToken("claude", "agent-pool")], model: ["sonnet-x"], app: ["app-one"],
    since: 30, g: "week", metric: "tokens", from: "2026-11-01", to: "2026-11-19",
  };
  const text = writeUrlState(USAGE_SCHEMA, full).toString();
  expect(parseUrlState(USAGE_SCHEMA, new URLSearchParams(text))).toEqual(full);
  expect(writeUrlState(USAGE_SCHEMA, DEFAULTS).toString()).toBe("");
  expect(parseUrlState(USAGE_SCHEMA, new URLSearchParams())).toEqual(DEFAULTS);
  // Keys come out sorted, so one view has one link.
  expect([...writeUrlState(USAGE_SCHEMA, full).keys()]).toEqual(["app", "from", "g", "identity", "metric", "model", "pool", "provider", "since", "to"]);
});

test("a bad value in the URL falls back to the default", () => {
  const s = parseUrlState(USAGE_SCHEMA, new URLSearchParams("since=5&g=hour&metric=x&from=2026-13-40&to=soon"));
  expect(s).toEqual(DEFAULTS);
});

test("the active filter count groups identity and pool and counts the period", () => {
  expect(activeFilterCount(DEFAULTS)).toBe(0);
  expect(activeFilterCount(state({ identity: ["a.b"], pool: ["a.c"], since: 7 }))).toBe(2);
  expect(activeFilterCount(state({ provider: ["x"], model: ["y"], app: ["z"] }))).toBe(3);
});

test("UsageView includes undated legacy rows in all-time KPIs and breakdowns, omits them from the chart, and excludes them on date filters", () => {
  const withLegacy = decodeUsageSeries(cube([
    ...ROWS,
    { day: null, provider: "anthropic", identity: "m1", pool: "agent-pool", model: "legacy-sonnet", source: "host", input: 10000, output: 5000, cacheRead: 2000, cacheWrite: 500, messages: 120, cost: 25000 },
    { day: null, provider: "openai", identity: "c1", source: "host", input: 4000, output: 1000, messages: 30, cost: 5000 },
  ]));

  // All-time: KPIs and breakdown tables include both undated rows; chart buckets exclude them.
  const allTime = buildUsageView(withLegacy, state({}), TREE, TODAY);
  expect(allTime.totals.tokens).toBe(1283 + 17500 + 5000);
  expect(allTime.totals.input).toBe(1000 + 40 + 10 + 100 + 30 + 7 + 10000 + 4000);
  expect(allTime.totals.output).toBe(20 + 10 + 50 + 10 + 1 + 5000 + 1000);
  expect(allTime.totals.cacheRead).toBe(5 + 2000);
  expect(allTime.totals.cacheWrite).toBe(500);
  expect(allTime.totals.messages).toBe(8 + 120 + 30);
  expect(allTime.totals.costEstimate).toBeCloseTo(1 + 0.06 + 0.5 + 0.15 + 0.04 + 0.01 + 25000 + 5000, 9);
  expect(allTime.undatedLeftOut).toBe(17500 + 5000);
  // Model table shows legacy-sonnet and puts the model-less openai undated row into the no-model row.
  expect(allTime.models.find((m) => m.model === "legacy-sonnet")?.totals.tokens).toBe(17500);
  expect(allTime.models.find((m) => m.model === null)?.totals.tokens).toBe(1150 + 5000);
  // Chart buckets only hold dated rows (no empty/null bucket).
  const plottedTokens = allTime.chart.buckets.reduce((n, b) => n + Object.values(b.values).reduce((a, c) => a + c, 0), 0);
  expect(plottedTokens).toBe(1283);
  expect(allTime.chart.buckets.every((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.key))).toBe(true);

  // Filters in all-time mode (provider, pool, model) apply to undated rows cleanly.
  expect(buildUsageView(withLegacy, state({ provider: ["anthropic"] }), TREE, TODAY).totals.costEstimate).toBeCloseTo(1 + 0.06 + 0.5 + 0.15 + 0.01 + 25000, 9);
  expect(buildUsageView(withLegacy, state({ pool: [identityToken("claude", "agent-pool")] }), TREE, TODAY).totals.costEstimate).toBeCloseTo(1 + 0.06 + 0.5 + 0.15 + 25000, 9);
  expect(buildUsageView(withLegacy, state({ model: ["legacy-sonnet"] }), TREE, TODAY).totals.costEstimate).toBeCloseTo(25000, 9);

  // Bounded date-range filter (e.g. 30d) excludes undated rows and reports undatedLeftOut.
  const last30 = buildUsageView(withLegacy, state({ since: 30 }), TREE, TODAY);
  expect(last30.totals.tokens).toBe(283);
  expect(last30.undatedLeftOut).toBe(17500 + 5000);
  // When another filter leaves no undated rows, undatedLeftOut is null.
  expect(buildUsageView(withLegacy, state({ since: 30, model: ["sonnet-x"] }), TREE, TODAY).undatedLeftOut).toBeNull();
});

test("cost chart keeps $0 active local providers visible and flags them in zeroCostSeries", () => {
  const localCube = decodeUsageSeries(cube([
    { day: "2026-11-18", provider: "anthropic", identity: "a", model: "sonnet-x", source: "gateway", input: 1000, output: 200, cost: 2.5 },
    { day: "2026-11-18", provider: "localllm", identity: "local", model: "qwen-32b", source: "gateway", input: 50_000, output: 5_000, cost: 0 },
    { day: "2026-11-18", provider: "basalt", identity: "local", model: "gemma-4", source: "gateway", input: 20_000, output: 1_000, cost: 0 },
  ]));
  const chart = buildChartData(localCube.rows, "day", "cost");
  expect(chart.series).toEqual(["anthropic", "localllm", "basalt"]);
  expect(chart.zeroCostSeries).toEqual(["localllm", "basalt"]);
  expect(chart.buckets).toHaveLength(1);
  expect(chart.buckets[0]!.values).toEqual({ anthropic: 2.5, localllm: 0, basalt: 0 });
});

test("gatewayUsageDays maps the active Usage period to a valid gateway admin window", () => {
  expect(gatewayUsageDays(7)).toBe(7);
  expect(gatewayUsageDays(30)).toBe(30);
  expect(gatewayUsageDays(90)).toBe(90);
  expect(gatewayUsageDays(0)).toBe(90);
});

test("cubeToken maps Gemini, Grok, OpenCode, SubQ and Bedrock tool tokens to their upstream cube keys", () => {
  expect(cubeToken(identityToken("claude", "a"))).toBe(identityKey("anthropic", "a"));
  expect(cubeToken(identityToken("codex", "a"))).toBe(identityKey("openai", "a"));
  expect(cubeToken(identityToken("gemini", "g1"))).toBe(identityKey("google", "g1"));
  expect(cubeToken(identityToken("grok", "x1"))).toBe(identityKey("xai", "x1"));
  expect(cubeToken(identityToken("opencode", "oc1"))).toBe(identityKey("opencode-go", "oc1"));
  expect(cubeToken(identityToken("subq", "s1"))).toBe(identityKey("subq", "s1"));
  expect(cubeToken(identityToken("bedrock", "b1"))).toBe(identityKey("bedrock", "b1"));

  const multiTree: AccountTree = {
    providers: [
      {
        provider: "gemini",
        pools: [{ provider: "gemini", name: "agent-pool", members: [{ provider: "gemini", name: "g1", label: "g1", retired: false }] }],
        direct: [],
        retired: [],
      },
      { provider: "grok", pools: [], direct: [{ provider: "grok", name: "x1", label: "x1", retired: false }], retired: [] },
      { provider: "opencode", pools: [], direct: [{ provider: "opencode", name: "oc1", label: "oc1", retired: false }], retired: [] },
      { provider: "subq", pools: [], direct: [{ provider: "subq", name: "s1", label: "s1", retired: false }], retired: [] },
      { provider: "bedrock", pools: [], direct: [{ provider: "bedrock", name: "b1", label: "b1", retired: false }], retired: [] },
    ],
  };
  const multiCube = decodeUsageSeries(cube([
    { day: "2026-11-19", provider: "google", identity: "g1", pool: "agent-pool", model: "gemini-2.5-pro", source: "gateway", input: 100, output: 50, cost: 0.2 },
    { day: "2026-11-19", provider: "xai", identity: "x1", model: "grok-4", source: "gateway", input: 60, output: 40, cost: 0.1 },
    { day: "2026-11-19", provider: "opencode-go", identity: "oc1", model: "go-1", source: "gateway", input: 30, output: 20, cost: 0.05 },
    { day: "2026-11-19", provider: "subq", identity: "s1", model: "subq-1", source: "gateway", input: 15, output: 5, cost: 0.02 },
    { day: "2026-11-19", provider: "bedrock", identity: "b1", model: "claude-bedrock", source: "gateway", input: 8, output: 2, cost: 0.01 },
  ]));
  const sources = [
    { provider: "google", identity: { name: "g1" } },
    { provider: "xai", identity: { name: "x1" } },
    { provider: "opencode-go", identity: { name: "oc1" } },
    { provider: "subq", identity: { name: "s1" } },
    { provider: "bedrock", identity: { name: "b1" } },
  ];

  expect(buildUsageView(multiCube, state({ pool: [identityToken("gemini", "agent-pool")] }), multiTree, TODAY).totals.tokens).toBe(150);
  expect(filterSources(sources, state({ pool: [identityToken("gemini", "agent-pool")] }), multiTree).map((r) => r.identity.name)).toEqual(["g1"]);
  expect(buildUsageView(multiCube, state({ identity: [identityToken("grok", "x1")] }), multiTree, TODAY).totals.tokens).toBe(100);
  expect(filterSources(sources, state({ identity: [identityToken("grok", "x1")] }), multiTree).map((r) => r.identity.name)).toEqual(["x1"]);
  expect(buildUsageView(multiCube, state({ identity: [identityToken("opencode", "oc1")] }), multiTree, TODAY).totals.tokens).toBe(50);
  expect(filterSources(sources, state({ identity: [identityToken("opencode", "oc1")] }), multiTree).map((r) => r.identity.name)).toEqual(["oc1"]);
  expect(buildUsageView(multiCube, state({ identity: [identityToken("subq", "s1")] }), multiTree, TODAY).totals.tokens).toBe(20);
  const bedrock = state({ provider: ["aws-bedrock"], identity: [identityToken("bedrock", "b1")] });
  expect(buildUsageView(multiCube, bedrock, multiTree, TODAY).totals.tokens).toBe(10);
  const variants = ["bedrock", "aws-bedrock", "aws_bedrock"].map(provider => ({ provider, identity: { name: "b1" } }));
  expect(filterSources([...variants, { provider: "bedrock", identity: { name: "b2" } },
    { provider: "openai", identity: { name: "b1" } }], bedrock, multiTree)).toEqual(variants);
});
