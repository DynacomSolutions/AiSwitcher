import { expect, test } from "bun:test";
import { bucketCube, bucketStart, decodeUsageSeries, filterCube, identityKey, modelOptions, totalsByModel, totalsOf } from "../../apps/web/src/lib/usage-cube.ts";
import type { UsageSeriesResponse } from "../../apps/web/src/types/api.ts";

const LABEL = "(no model reported)";

/** Synthetic cube: 2 providers, one pool, two apps, a week-grain segment and a no-model label row. */
const res: UsageSeriesResponse = {
  generatedAt: "2026-12-02T08:00:00.000Z", zone: "UTC", dayRule: "", from: "2026-03-30", to: "2026-11-19", noModelLabel: LABEL,
  modelRule: "", appRule: "", costRule: "", gatewayAppGrain: true,
  segments: [{ from: "2026-03-30", to: "2026-03-30", grain: "week" }, { from: "2026-11-18", to: "2026-11-19", grain: "day" }],
  rows: 6,
  dict: {
    day: ["2026-03-30", "2026-11-18", "2026-11-19"],
    provider: ["anthropic", "openai"],
    identity: ["m1", "c1"],
    pool: ["agent-pool"],
    app: ["t3-claude-m1", "agents-codex"],
    consumer: ["t3", "agents"],
    model: ["sonnet-x", LABEL, "gpt-x"],
    source: ["gateway", "host"],
    costKind: ["estimate", "real"],
  },
  columns: {
    day:       [0, 1, 1, 2, 2, 2],
    provider:  [0, 0, 0, 0, 1, 0],
    identity:  [0, 0, 0, 0, 1, 0],
    pool:      [0, 0, 0, 0, -1, 0],
    app:       [-1, 0, 0, 0, 1, -1],
    consumer:  [-1, 0, 0, 0, 1, -1],
    model:     [-1, 0, 1, 0, 2, -1],
    source:    [1, 0, 0, 0, 0, 1],
    costKind:  [0, 0, 0, 0, 0, 1],
    input:     [100, 40, 7, 6, 30, 9],
    output:    [50, 20, 1, 3, 10, 1],
    cacheRead: [0, 5, 0, 0, 0, 0],
    cacheWrite:[0, 0, 0, 0, 0, 0],
    reasoning: [0, 0, 0, 0, 2, 0],
    messages:  [3, 2, 1, 1, 1, 1],
    cost:      [0.15, 0.06, 0.008, 0.009, 0.04, 2],
  },
  errors: [],
};

test("decode maps indexes to names, null for -1, and marks the week-grain row", () => {
  const cube = decodeUsageSeries(res);
  expect(cube.rows).toHaveLength(6);
  expect(cube.rows[0]).toMatchObject({ day: "2026-03-30", grain: "week", provider: "anthropic", identity: "m1", app: null, model: null, source: "host" });
  expect(cube.rows[1]).toMatchObject({ grain: "day", app: "t3-claude-m1", consumer: "t3", model: "sonnet-x", pool: "agent-pool", source: "gateway" });
  expect(cube.rows[4]).toMatchObject({ provider: "openai", pool: null, model: "gpt-x" });
});

test("a short column decodes to zeros and an unknown index drops the row, never a throw", () => {
  const broken = { ...res, columns: { ...res.columns, input: [100], day: [0, 1, 9, 2, 2, 2] } };
  const rows = decodeUsageSeries(broken).rows;
  expect(rows).toHaveLength(5);
  expect(rows.find((r) => r.day === "2026-11-18" && r.model === "sonnet-x")!.input).toBe(0);
});

test("filters by provider, identity, pool, model and app are exact and combine with AND", () => {
  const { rows } = decodeUsageSeries(res);
  expect(totalsOf(filterCube(rows, { providers: new Set(["openai"]) })).tokens).toBe(40);
  expect(totalsOf(filterCube(rows, { identities: new Set([identityKey("anthropic", "m1")]) })).input).toBe(100 + 40 + 7 + 6 + 9);
  expect(totalsOf(filterCube(rows, { pools: new Set([identityKey("anthropic", "agent-pool")]) })).input).toBe(100 + 40 + 7 + 6 + 9);
  const sonnet = filterCube(rows, { models: new Set(["sonnet-x"]) });
  expect(totalsOf(sonnet)).toMatchObject({ input: 46, output: 23, cacheRead: 5, tokens: 74 });
  expect(totalsOf(filterCube(rows, { models: new Set(["sonnet-x"]), apps: new Set(["agents-codex"]) })).tokens).toBe(0);
  expect(totalsOf(filterCube(rows, { apps: new Set(["agents-codex"]) })).tokens).toBe(40);
  expect(totalsOf(filterCube(rows, { consumers: new Set(["t3"]) })).input).toBe(53);
  // An empty set is not a filter.
  expect(filterCube(rows, { providers: new Set(), models: new Set() })).toHaveLength(6);
});

test("the day range keeps a week row whose week overlaps it", () => {
  const { rows } = decodeUsageSeries(res);
  // The week of Monday 30 March ends on Sunday 5 April.
  expect(filterCube(rows, { from: "2026-04-05", to: "2026-11-18" }).map((r) => r.day)).toEqual(["2026-03-30", "2026-11-18", "2026-11-18"]);
  expect(filterCube(rows, { from: "2026-04-06" }).some((r) => r.grain === "week")).toBe(false);
  expect(filterCube(rows, { from: "2026-04-05" }).some((r) => r.grain === "week")).toBe(true);
  expect(filterCube(rows, { to: "2026-03-29" })).toHaveLength(0);
});

test("buckets by day, week (Monday) and month, oldest first, and the totals add up", () => {
  const { rows } = decodeUsageSeries(res);
  expect(bucketStart("2026-11-19", "week")).toBe("2026-11-16");
  expect(bucketStart("2026-11-22", "week")).toBe("2026-11-16");
  expect(bucketStart("2026-11-19", "month")).toBe("2026-11-01");
  expect(bucketCube(rows, "day").map((b) => b.key)).toEqual(["2026-03-30", "2026-11-18", "2026-11-19"]);
  expect(bucketCube(rows, "week").map((b) => b.key)).toEqual(["2026-03-30", "2026-11-16"]);
  expect(bucketCube(rows, "month").map((b) => [b.key, b.input])).toEqual([["2026-03-01", 100], ["2026-11-01", 92]]);
  for (const by of ["day", "week", "month"] as const) expect(bucketCube(rows, by).reduce((n, b) => n + b.tokens, 0)).toBe(totalsOf(rows).tokens);
  expect(bucketCube(rows, "day")[0]!.coarse).toBe(true);
  expect(bucketCube(rows, "day")[1]!.coarse).toBe(false);
});

test("estimate and real cost never share a total, and reasoning is not added to tokens", () => {
  const { rows } = decodeUsageSeries(res);
  const t = totalsOf(rows);
  expect(t.costReal).toBe(2);
  expect(t.costEstimate).toBeCloseTo(0.15 + 0.06 + 0.008 + 0.009 + 0.04, 9);
  expect(t.reasoning).toBe(2);
  expect(t.tokens).toBe(t.input + t.output + t.cacheRead + t.cacheWrite);
});

test("model options never offer the no-model label, and the by-model table puts it last", () => {
  const { rows } = decodeUsageSeries(res);
  expect(modelOptions(rows)).toEqual(["gpt-x", "sonnet-x"]);
  const by = totalsByModel(rows, LABEL);
  expect(by.map((m) => m.label)).toEqual(["sonnet-x", "gpt-x", LABEL]);
  expect(by[2]!.model).toBeNull();
  expect(by.reduce((n, m) => n + m.totals.tokens, 0)).toBe(totalsOf(rows).tokens);
});

test("undated rows (day -1) stay in all-time totals and models, skip chart buckets, and drop on date ranges", () => {
  const withUndated: UsageSeriesResponse = {
    ...res,
    rows: res.rows + 1,
    columns: {
      day: [...res.columns.day, -1],
      provider: [...res.columns.provider, 0],
      identity: [...res.columns.identity, 0],
      pool: [...res.columns.pool, 0],
      app: [...res.columns.app, -1],
      consumer: [...res.columns.consumer, -1],
      model: [...res.columns.model, 0],
      source: [...res.columns.source, 1],
      costKind: [...res.columns.costKind, 0],
      input: [...res.columns.input, 500],
      output: [...res.columns.output, 200],
      cacheRead: [...res.columns.cacheRead, 0],
      cacheWrite: [...res.columns.cacheWrite, 0],
      reasoning: [...res.columns.reasoning, 0],
      messages: [...res.columns.messages, 10],
      cost: [...res.columns.cost, 25],
    },
  };
  const { rows } = decodeUsageSeries(withUndated);
  expect(rows).toHaveLength(res.rows + 1);
  expect(rows[rows.length - 1]).toMatchObject({ day: null, provider: "anthropic", identity: "m1", model: "sonnet-x", input: 500, output: 200, cost: 25 });
  // All-time totals and by-model include the undated row.
  expect(totalsOf(rows).tokens).toBe(totalsOf(decodeUsageSeries(res).rows).tokens + 700);
  expect(totalsByModel(rows, LABEL).find((m) => m.model === "sonnet-x")!.totals.tokens).toBe(74 + 700);
  // Bucketing skips undated rows so no invalid bucket key appears.
  expect(bucketCube(rows, "day").map((b) => b.key)).toEqual(["2026-03-30", "2026-11-18", "2026-11-19"]);
  // Date-range filters exclude undated rows cleanly.
  expect(filterCube(rows, { from: "2026-01-01" }).some((r) => r.day === null)).toBe(false);
  expect(filterCube(rows, { to: "2026-12-31" }).some((r) => r.day === null)).toBe(false);
});
