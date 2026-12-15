import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import type { ModelDailyUsageRow, ModelUsageRow, UsageHistoryRow } from "../../src/gateway/types.ts";
import type { GatewayModelUsageView, GatewayUsageHistoryView } from "../../src/gateway/usage-view.ts";
import { createApp } from "../../src/server/app.ts";
import { mergeGatewayUsageWithHistory, usageBucketZone } from "../../src/server/gateway-usage.ts";
import { buildUsageSeries, encodeUsageSeries, etagMatches, selectUncoveredHostDays, sliceUsageSeries, weekStart } from "../../src/server/usage-series.ts";
import { NO_MODEL_LABEL } from "../../src/shared/model-id.ts";
import { bucketCube, decodeUsageSeries, filterCube, identityKey, modelOptions, totalsOf } from "../../apps/web/src/lib/usage-cube.ts";
import { filterCounterEvidence, USAGE_SCHEMA, type UsageState } from "../../apps/web/src/lib/usage-view.ts";
import { parseUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import { groupProjects, projectTotals } from "../../apps/web/src/lib/usage-projects.ts";
import type { UsageProjectsResponse, UsageSeriesResponse } from "../../apps/web/src/types/api.ts";

/** Synthetic fixtures only. Providers are gateway tool names, as the admin sends them. */
const zero = { cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 1 };
const day = (d: string, provider: string, identity: string, model: string | null, input: number, output: number, over: Partial<ModelDailyUsageRow> = {}): ModelDailyUsageRow => (
  { day: d, provider, identity, model, inputTokens: input, outputTokens: output, ...zero, estCostUsd: (input + output) / 1000, ...over }
);
const total = (rows: ModelDailyUsageRow[]): ModelUsageRow[] => {
  const by = new Map<string, ModelUsageRow>();
  for (const r of rows) {
    const key = `${r.provider}|${r.identity}|${r.app ?? ""}|${r.model ?? ""}`;
    const t = by.get(key) ?? { provider: r.provider, identity: r.identity, app: r.app ?? "", model: r.model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0 };
    t.inputTokens += r.inputTokens; t.outputTokens += r.outputTokens; t.cacheReadTokens += r.cacheReadTokens; t.cacheWriteTokens += r.cacheWriteTokens; t.estCostUsd += r.estCostUsd; t.requests += r.requests;
    by.set(key, t);
  }
  return [...by.values()];
};

const gatewayDaily: ModelDailyUsageRow[] = [
  day("2026-11-18", "claude", "m1", "sonnet-x", 40, 20, { app: "agents-claude", consumer: "agents", cacheReadTokens: 5 }),
  day("2026-11-18", "claude", "m1", "opus-x", 10, 5, { app: "t3-claude-m1", consumer: "t3" }),
  day("2026-11-19", "claude", "m1", "sonnet-x", 6, 3, { app: "t3-claude-m1", consumer: "t3" }),
  day("2026-11-19", "claude", "m1", "<synthetic>", 7, 1, { app: "t3-claude-m1", consumer: "t3" }),
  day("2026-11-19", "claude", "m1", null, 2, 2, { app: "t3-claude-m1", consumer: "t3" }),
  day("2026-11-19", "codex", "c1", "gpt-x", 30, 10, { app: "agents-codex", consumer: "agents" }),
  // A refusal row: no tokens, no cost, no model. It builds nothing.
  day("2026-11-19", "codex", "c1", null, 0, 0, { app: "agents-codex", consumer: "agents", estCostUsd: 0 }),
  // The gateway answered without picking an account.
  day("2026-11-19", "claude", "-", "sonnet-x", 3, 1, { app: "agents-claude", consumer: "agents" }),
];
const view: GatewayModelUsageView = { configured: true, rows: total(gatewayDaily), daily: gatewayDaily, dailyZone: "UTC" };

const hist = (src: string, d: string | null, model: string | null, input: number, output: number): UsageHistoryRow => ({
  source: src, generation: "2026-11-01T00:00:00.000Z", provider: "claude", identity: "m1", day: d, model,
  inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 2, estCostUsd: (input + output) / 1000,
  firstDay: "2026-11-10", lastDay: "2026-11-18", zone: "UTC",
});
const history: GatewayUsageHistoryView = {
  configured: true,
  rows: [
    hist("host-snapshot-models", null, "old-model", 1100, 550),
    hist("host-snapshot-daily", "2026-11-10", null, 100, 50),
    hist("host-snapshot-daily", "2026-11-17", null, 100, 50),
    // The host also saw the first gateway day. The splice must drop it: the ledger owns that day.
    hist("host-snapshot-daily", "2026-11-18", null, 900, 450),
  ],
};

const pools = new Map([["claude", [{ name: "agent-pool", members: ["m1"] }]]]);
const NOW = new Date("2026-12-02T08:00:00.000Z");

async function build(maxRows?: number) {
  const merged = (await mergeGatewayUsageWithHistory(view, history)) as { results: Array<{ provider: string; identity: { name: string }; dailyTotals?: Record<string, number[]>; report?: { totalInput: number } }> };
  return { merged, cube: buildUsageSeries({ payload: merged, gateway: view, pools, zone: "UTC", now: NOW, ...(maxRows ? { maxRows } : {}) }) };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

test("the cube sums to the /api/usage totals per provider and identity", async () => {
  const { merged, cube } = await build();
  const res = sliceUsageSeries(cube);
  const rows = decodeUsageSeries(res).rows;
  expect(merged.results.length).toBeGreaterThanOrEqual(3);
  for (const r of merged.results) {
    const mine = rows.filter((x) => x.provider === r.provider && x.identity === r.identity.name);
    const days = Object.values(r.dailyTotals ?? {});
    const t = totalsOf(mine);
    expect([t.input, t.output, t.cacheRead, t.cacheWrite, t.messages]).toEqual([0, 1, 2, 3, 4].map((i) => sum(days.map((d) => d[i]!))));
    expect(t.costEstimate).toBeCloseTo(sum(days.map((d) => d[5]!)), 9);
    expect(t.costReal).toBe(0);
  }
  // The same figures as the report of /api/usage, not only its day split.
  const m1 = merged.results.find((r) => r.provider === "anthropic" && r.identity.name === "m1")!;
  expect(totalsOf(rows.filter((x) => x.provider === "anthropic" && x.identity === "m1")).input).toBe(m1.report!.totalInput);
});

test("filtering by one model gives exactly that model's tokens, with the exact totals and chart buckets", async () => {
  const { cube } = await build();
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows;
  const sonnet = filterCube(rows, { models: new Set(["sonnet-x"]) });
  // Hand sums: 11-18 (40+20, 5 cache read), 11-19 (6+3) and the no-account row (3+1).
  expect(totalsOf(sonnet)).toMatchObject({ input: 49, output: 24, cacheRead: 5, tokens: 78 });
  expect(bucketCube(sonnet, "day").map((b) => [b.key, b.tokens])).toEqual([["2026-11-18", 65], ["2026-11-19", 13]]);
  // Another model of the same day is not in it.
  expect(totalsOf(filterCube(rows, { models: new Set(["opus-x"]) })).tokens).toBe(15);
  // Every row of this filter is a gateway row: the only host model, old-model, is not sonnet-x.
  expect(sonnet.every((r) => r.source === "gateway")).toBe(true);
  // App and consumer filters are exact too.
  expect(totalsOf(filterCube(rows, { apps: new Set(["t3-claude-m1"]), models: new Set(["sonnet-x"]) })).tokens).toBe(9);
  expect(totalsOf(filterCube(rows, { consumers: new Set(["agents"]), providers: new Set(["anthropic"]) })).tokens).toBe(65 + 4);
});

test("no junk model id is in the model dictionary except the marked label, and its tokens stay in the totals", async () => {
  const { cube } = await build();
  const res = sliceUsageSeries(cube);
  expect(res.noModelLabel).toBe(NO_MODEL_LABEL);
  expect(res.dict.model.filter((m) => m.startsWith("<") || m === "unknown" || m === "").length).toBe(0);
  expect(res.dict.model.filter((m) => m === NO_MODEL_LABEL).length).toBe(1);
  expect(res.dict.model).toContain("sonnet-x");
  const rows = decodeUsageSeries(res).rows;
  expect(modelOptions(rows)).toEqual(["gpt-x", "old-model", "opus-x", "sonnet-x"]);
  // `<synthetic>` (7+1) and the null model (2+2) fold into the label row of 11-19: 12 tokens in total.
  expect(totalsOf(rows.filter((r) => r.model === NO_MODEL_LABEL && r.identity === "m1")).tokens).toBe(12);
});

test("no usage counts twice across the gateway and the host", async () => {
  const { cube } = await build();
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows.filter((r) => r.provider === "anthropic" && r.identity === "m1");
  // The host history day that the ledger also covers (11-18) is not a host row.
  expect(rows.filter((r) => r.source === "host").map((r) => r.day).sort()).toEqual(["2026-11-10", "2026-11-17"]);
  expect(totalsOf(rows.filter((r) => r.day === "2026-11-18")).input).toBe(50);
  expect(rows.filter((r) => r.source === "gateway").every((r) => r.day !== null && r.day >= "2026-11-18")).toBe(true);
  // Host rows have no app. They take the model of the host report, never the no-model row.
  for (const r of rows.filter((x) => x.source === "host")) expect([r.model, r.app, r.consumer]).toEqual(["old-model", null, null]);
  // No (day, identity, app, model, source) key repeats.
  const keys = rows.map((r) => [r.day, r.app, r.model, r.source].join("|"));
  expect(new Set(keys).size).toBe(keys.length);
  // The no-usage refusal row built nothing, and the no-account row has its clear label.
  const all = decodeUsageSeries(sliceUsageSeries(cube)).rows;
  expect(all.filter((r) => r.provider === "openai").length).toBe(1);
  expect(all.some((r) => r.identity === "Gateway (no account)")).toBe(true);
});

test("rows carry the pool, the app and the consumer, and the app grain is marked", async () => {
  const { cube } = await build();
  const res = sliceUsageSeries(cube);
  expect(res.gatewayAppGrain).toBe(true);
  const rows = decodeUsageSeries(res).rows;
  expect(modelsOf(rows.filter((r) => r.pool === "agent-pool"))).toContain("sonnet-x");
  expect(rows.find((r) => r.identity === "c1")!.pool).toBeNull();
  expect(rows.filter((r) => r.app === "agents-claude").every((r) => r.consumer === "agents")).toBe(true);
  expect(totalsOf(filterCube(rows, { pools: new Set([identityKey("anthropic", "agent-pool")]) })).tokens).toBe(totalsOf(filterCube(rows, { identities: new Set([identityKey("anthropic", "m1")]) })).tokens);
});
const modelsOf = (rows: Array<{ model: string | null }>) => rows.flatMap((r) => (r.model === null ? [] : [r.model]));

test("an admin without per-app day rows leaves app null and says so", async () => {
  const noApp = gatewayDaily.map(({ app: _a, consumer: _c, ...rest }) => rest);
  const v: GatewayModelUsageView = { configured: true, rows: total(noApp), daily: noApp, dailyZone: "UTC" };
  const merged = await mergeGatewayUsageWithHistory(v, history);
  const res = sliceUsageSeries(buildUsageSeries({ payload: merged, gateway: v, zone: "UTC", now: NOW }));
  expect(res.gatewayAppGrain).toBe(false);
  expect(res.dict.app).toEqual([]);
  expect(decodeUsageSeries(res).rows.every((r) => r.app === null && r.consumer === null)).toBe(true);
});

test("failures are error rows, never zeros, while undated reports stay in the series", () => {
  const payload = { results: [
    { provider: "openai", identity: { name: "x1" }, error: "tokscale exited with code 2" },
    { provider: "kimi", identity: { name: "k1" }, pending: true },
    { provider: "xai", identity: { name: "g1" }, report: { totalInput: 10, totalOutput: 5, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 3, totalCost: 0.25 } },
    { provider: "zai", identity: { name: "z1" }, dailyTotals: { "2026-11-02": [1, 2, 3, 4, 1, 0.5] } },
  ] };
  const res = sliceUsageSeries(buildUsageSeries({ payload, gateway: { configured: true, rows: [], daily: [], dailyError: "admin answered 500" }, zone: "UTC", now: NOW }));
  expect(res.errors.map((e) => `${e.source}:${e.provider ?? ""}:${e.message.slice(0, 24)}`)).toEqual([
    "gateway::gateway per-day usage un",
    "host:openai:tokscale exited with cod",
    "host:kimi:usage scan pending",
  ]);
  expect(res.rows).toBe(2);
  expect(res.dict.day).toEqual(["2026-11-02"]);
  const decoded = decodeUsageSeries(res).rows;
  expect(decoded.find((r) => r.provider === "xai")).toMatchObject({ day: null, provider: "xai", identity: "g1", model: null, source: "host", input: 10, output: 5, messages: 3, cost: 0.25 });
  expect(decoded.find((r) => r.provider === "zai")).toMatchObject({ day: "2026-11-02", provider: "zai", model: null, source: "host", input: 1, cacheWrite: 4, messages: 1, cost: 0.5 });
});

test("legacy host snapshots without dailyTotals match /api/usage with zero double-counting", async () => {
  const legacyHistory: GatewayUsageHistoryView = {
    configured: true,
    rows: [
      ...history.rows,
      // Legacy host-snapshot-models only (no host-snapshot-daily): retired/older identity with no gateway rows.
      {
        source: "host-snapshot-models", generation: "2026-10-01T00:00:00.000Z", provider: "claude", identity: "legacy-1",
        day: null, model: "claude-legacy-a", inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 250,
        messages: 40, estCostUsd: 12000, firstDay: "2026-06-01", lastDay: "2026-09-30", zone: "UTC",
      },
      {
        source: "host-snapshot-models", generation: "2026-10-01T00:00:00.000Z", provider: "claude", identity: "legacy-1",
        day: null, model: "claude-legacy-b", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0,
        messages: 15, estCostUsd: 8000, firstDay: "2026-06-01", lastDay: "2026-09-30", zone: "UTC",
      },
      // Legacy host-snapshot-models only for an identity that ALSO has gateway daily rows (c1 on codex).
      {
        source: "host-snapshot-models", generation: "2026-10-01T00:00:00.000Z", provider: "codex", identity: "c1",
        day: null, model: "gpt-legacy", inputTokens: 5000, outputTokens: 2000, cacheReadTokens: 100, cacheWriteTokens: 50,
        messages: 90, estCostUsd: 7500, firstDay: "2026-06-01", lastDay: "2026-10-31", zone: "UTC",
      },
      {
        source: "host-snapshot-models", generation: "2026-10-01T00:00:00.000Z", provider: "codex", identity: "c1",
        day: null, model: "gpt-x", inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0,
        messages: 10, estCostUsd: 500, firstDay: "2026-06-01", lastDay: "2026-10-31", zone: "UTC",
      },
    ],
  };

  const merged = (await mergeGatewayUsageWithHistory(view, legacyHistory)) as {
    results: Array<{
      provider: string;
      identity: { name: string };
      report?: { totalInput: number; totalOutput: number; totalCacheRead: number; totalCacheWrite: number; totalMessages: number; totalCost: number };
    }>;
  };
  const cube = buildUsageSeries({ payload: merged, gateway: view, pools, zone: "UTC", now: NOW });
  const res = sliceUsageSeries(cube);
  expect(res.errors).toEqual([]);
  const rows = decodeUsageSeries(res).rows;

  // Every provider+identity in /api/usage matches the all-time cube totals (zero dropped, zero double-counted).
  for (const r of merged.results) {
    if (!r.report) continue;
    const mine = rows.filter((x) => x.provider === r.provider && x.identity === r.identity.name);
    const t = totalsOf(mine);
    expect(t.input).toBe(r.report.totalInput);
    expect(t.output).toBe(r.report.totalOutput);
    expect(t.cacheRead).toBe(r.report.totalCacheRead);
    expect(t.cacheWrite).toBe(r.report.totalCacheWrite);
    if (r.identity.name !== "m1") expect(t.messages).toBe(r.report.totalMessages);
    expect(t.costEstimate).toBeCloseTo(r.report.totalCost, 9);
  }

  // legacy-1 has per-model undated rows and no dated rows.
  const legacyRows = rows.filter((r) => r.identity === "legacy-1");
  expect(legacyRows).toHaveLength(2);
  expect(legacyRows.every((r) => r.day === null && r.source === "host")).toBe(true);
  expect(legacyRows.map((r) => [r.model, r.cost]).sort()).toEqual([["claude-legacy-a", 12000], ["claude-legacy-b", 8000]]);

  // c1 has its gateway dated row (gpt-x on 2026-11-19) PLUS its two undated legacy host rows (gpt-legacy and gpt-x).
  const c1Rows = rows.filter((r) => r.identity === "c1");
  expect(c1Rows.filter((r) => r.day !== null)).toHaveLength(1);
  expect(c1Rows.filter((r) => r.day === null)).toHaveLength(2);
  expect(totalsOf(c1Rows).costEstimate).toBeCloseTo(7500 + 500 + 0.04, 9);

  // m1 already had host-snapshot-daily matching host-snapshot-models, so it gets NO undated rows.
  expect(rows.filter((r) => r.identity === "m1" && r.day === null)).toHaveLength(0);

  // Bounded date slices exclude undated rows cleanly and keep valid from/to bounds.
  const bounded = sliceUsageSeries(cube, { from: "2026-11-18", to: "2026-11-19" });
  expect(decodeUsageSeries(bounded).rows.every((r) => r.day !== null)).toBe(true);
  expect(bounded.from).toBe("2026-11-18");
  expect(bounded.to).toBe("2026-11-19");
});

test("over the row limit, days older than 180 days go out at week grain and the segments say so", async () => {
  const old = Array.from({ length: 14 }, (_, i) => `2026-04-${String(6 + i).padStart(2, "0")}`); // Mon 6 Apr .. Sun 19 Apr
  const dailyTotals = Object.fromEntries([...old, "2026-11-20", "2026-11-21"].map((d, i) => [d, [i + 1, 1, 0, 0, 1, 0.01]]));
  const payload = { results: [{ provider: "openai", identity: { name: "h1" }, dailyTotals }] };
  const cube = buildUsageSeries({ payload, zone: "UTC", now: NOW, maxRows: 5 });
  const res = sliceUsageSeries(cube);
  expect(res.segments).toEqual([{ from: "2026-04-06", to: "2026-04-13", grain: "week" }, { from: "2026-11-20", to: "2026-11-21", grain: "day" }]);
  expect(res.rows).toBe(4);
  const rows = decodeUsageSeries(res).rows;
  expect(rows.map((r) => [r.day, r.grain])).toEqual([["2026-04-06", "week"], ["2026-04-13", "week"], ["2026-11-20", "day"], ["2026-11-21", "day"]]);
  // Folding to weeks keeps every figure.
  expect(totalsOf(rows).input).toBe(sum(Object.values(dailyTotals).map((v) => v[0]!)));
  expect(bucketCube(rows, "day").some((b) => b.coarse)).toBe(true);
  expect(bucketCube(rows, "week").some((b) => b.coarse)).toBe(false);
  // A range inside one week keeps the week row that overlaps it.
  expect(sliceUsageSeries(cube, { from: "2026-04-15", to: "2026-04-16" }).rows).toBe(1);
  // Under the limit there is one day segment.
  expect(sliceUsageSeries(buildUsageSeries({ payload, zone: "UTC", now: NOW })).segments).toEqual([{ from: "2026-04-06", to: "2026-11-21", grain: "day" }]);
  expect(weekStart("2026-04-19")).toBe("2026-04-13");
});

test("from and to cut the days, and the ETag follows the data and not the clock", async () => {
  const { cube } = await build();
  const cut = sliceUsageSeries(cube, { from: "2026-11-18", to: "2026-11-18" });
  expect(cut.dict.day).toEqual(["2026-11-18"]);
  expect(cut.from).toBe("2026-11-18");
  const a = encodeUsageSeries(cube);
  const later = { ...cube, generatedAt: "2026-12-02T09:00:00.000Z" };
  expect(encodeUsageSeries(later).etag).toBe(a.etag);
  expect(encodeUsageSeries(cube, { from: "2026-11-18" }).etag).not.toBe(a.etag);
  expect(JSON.parse(new TextDecoder().decode(a.body)).generatedAt).toBe(cube.generatedAt);
  expect(etagMatches(`W/${a.etag}, "other"`, a.etag)).toBe(true);
  expect(etagMatches('"other"', a.etag)).toBe(false);
});

const seriesHeaders = { Host: "localhost", Authorization: "Bearer SYNTHETIC_FIXTURE_console_token" };

test("GET /api/usage/series serves gzip, an ETag and 304, from the shared cache", async () => {
  let reads = 0;
  const app = createApp({
    token: "SYNTHETIC_FIXTURE_console_token", port: 47129, startedAt: 0, requireBearerToken: true,
    gatewayModelUsage: async () => { reads += 1; return view; },
    gatewayUsageHistory: async () => history,
    usagePools: async () => pools,
  });
  const headers = seriesHeaders;
  const first = await app.request("/api/usage/series", { headers: { ...headers, "Accept-Encoding": "gzip" } });
  expect(first.status).toBe(200);
  expect(first.headers.get("content-encoding")).toBe("gzip");
  expect(first.headers.get("vary")).toBe("Accept-Encoding");
  const etag = first.headers.get("etag")!;
  expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
  const body = JSON.parse(new TextDecoder().decode(gunzipSync(new Uint8Array(await first.arrayBuffer())))) as UsageSeriesResponse;
  expect(body.rows).toBe(body.columns.input.length);
  expect(body.zone).toBeTruthy();
  const plain = await app.request("/api/usage/series", { headers });
  expect(plain.headers.get("content-encoding")).toBeNull();
  expect((await plain.json() as UsageSeriesResponse).rows).toBe(body.rows);
  const notModified = await app.request("/api/usage/series", { headers: { ...headers, "If-None-Match": etag } });
  expect(notModified.status).toBe(304);
  expect(notModified.headers.get("etag")).toBe(etag);
  expect(await notModified.text()).toBe("");
  // One ledger read served all three requests: the route reads the cache and never scans per request.
  expect(reads).toBe(1);
  expect((await app.request("/api/usage/series?from=2026-13-40", { headers })).status).toBe(400);
  expect((await app.request("/api/usage/series?from=2026-11-19&to=2026-11-18", { headers })).status).toBe(400);
  const cut = (await (await app.request("/api/usage/series?from=2026-11-19", { headers })).json()) as UsageSeriesResponse;
  expect(cut.dict.day).toEqual(["2026-11-19"]);
  expect(reads).toBe(1);
});

test("SubQ counter evidence is dated metadata and leaves overlapping ledger totals intact", async () => {
  const daily = ["2026-12-03", "2026-12-04"].map((d) => (
    day(d, "subq", "synthetic-account", "subq-savant-1.4", 100, 10, { requests: 2, estCostUsd: 0.25 })
  ));
  const app = createApp({
    token: "SYNTHETIC_FIXTURE_console_token", port: 47129, startedAt: 0, requireBearerToken: true,
    gatewayModelUsage: async () => ({ configured: true, rows: total(daily), daily, dailyZone: usageBucketZone() }),
    gatewayUsageHistory: async () => ({ configured: true, rows: [] }),
    usagePools: async () => new Map(),
    gatewayProjectsDaily: async () => ({ configured: true, view: {
      zone: "Asia/Bangkok", rolledThrough: "2026-12-06", updatedAt: "2026-12-06T00:00:00Z",
      backfilled: true, projectDataFrom: null, truncated: false, truncatedBefore: null,
      rows: daily.map((r) => ({ ...r, client: "", project: "", lastTs: null })),
    } }),
  });
  const headers = seriesHeaders;
  const read = (range: string) => app.request(`/api/usage/series${range}`, { headers });
  const response = await read("?from=2026-12-02&to=2026-12-05");
  expect(response.status).toBe(200);
  const body = await response.json() as UsageSeriesResponse;
  expect(body.rows).toBe(2);
  expect(totalsOf(decodeUsageSeries(body).rows)).toMatchObject({ input: 200, tokens: 220, messages: 4, costEstimate: 0.5 });
  const projects = await (await app.request("/api/usage/projects", { headers })).json() as UsageProjectsResponse;
  for (const grouping of ["project", "repo", "org"] as const) {
    expect(projectTotals(groupProjects(projects.rows, grouping))).toEqual({ tokens: 220, count: 4, cost: 0.5 });
  }
  const evidence = body.counterEvidence!;
  expect(evidence.map((r) => [r.day, r.state, r.observedUncachedInput])).toEqual([
    ["2026-12-02", "no-series", null],
    ["2026-12-03", "observed", 677_937],
    ["2026-12-04", "observed", 161_321],
    ["2026-12-05", "no-usable-input", null],
  ]);
  expect(evidence.map((r) => "observedInputEstimateUsd" in r)).toEqual([false, true, true, false]);
  expect(evidence[1]).toMatchObject({ zone: "Asia/Bangkok", provider: "subq", observedModel: "subq-savant-1.4", observedInputEstimateUsd: 0.0677937 });
  expect(evidence[2]).toMatchObject({ observedInputEstimateUsd: 0.0161321 });
  for (const record of evidence) {
    expect(record).toMatchObject({ source: "victoriametrics", sourceLabel: "daily metric counters", observedOn: "2026-12-06" });
  }
  expect(evidence[3]).toMatchObject({ note: expect.stringContaining("745 outcomes with missing usage") });

  const single = await read("?from=2026-12-05&to=2026-12-05");
  const outside = await read("?from=2026-12-06");
  const singleBody = await single.json() as UsageSeriesResponse;
  const outsideBody = await outside.json() as UsageSeriesResponse;
  expect(singleBody.rows).toBe(0);
  const { counterEvidence: singleEvidence, ...emptyCube } = singleBody;
  expect(singleEvidence).toEqual(evidence.slice(-1));
  expect(outsideBody).toStrictEqual(emptyCube);
  expect(single.headers.get("etag")).not.toBe(outside.headers.get("etag"));
  const conditional = await app.request("/api/usage/series?from=2026-12-05&to=2026-12-05", {
    headers: { ...headers, "If-None-Match": single.headers.get("etag")! },
  });
  expect(conditional.status).toBe(304);

  const filter = (query: string, now: string) => filterCounterEvidence(
    evidence, parseUrlState(USAGE_SCHEMA, new URLSearchParams(query)) as UsageState, Date.parse(now),
  );
  const before = "2026-12-08T16:59:59Z";
  expect(filter("provider=openai,subq&since=7", before)).toEqual(evidence);
  expect(filter("provider=subq&since=7", "2026-12-08T17:00:00Z")).toEqual(evidence.slice(1));
  for (const query of ["provider=openai", "identity=subq.synthetic-account", "pool=subq.synthetic-pool", "model=subq-savant-1.4", "app=synthetic-app"]) {
    expect(filter(query, before)).toEqual([]);
  }
});

test("host rows keep the real model of the report, with dated and undated rows, and the totals do not change", async () => {
  const mk = (model: string | null, d: string | null, input: number, output: number, cost: number): UsageHistoryRow => ({
    source: d === null ? "host-snapshot-models" : "host-snapshot-daily", generation: "2026-11-01T00:00:00.000Z", provider: "kimi", identity: "k1", day: d, model,
    inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, messages: 4, estCostUsd: cost, firstDay: "2026-04-24", lastDay: "2026-10-28", zone: "UTC",
  });
  const h: GatewayUsageHistoryView = {
    configured: true,
    rows: [
      mk("kimi-a", null, 700, 300, 7), mk("kimi-b", null, 300, 100, 3),
      mk(null, "2026-05-01", 301, 101, 4), mk(null, "2026-05-02", 99, 49, 2),
    ],
  };
  const payload = (await mergeGatewayUsageWithHistory(view, h)) as { results: Array<{ provider: string; identity: { name: string }; report?: { totalInput: number; totalOutput: number; totalCost: number } }> };
  const cube = buildUsageSeries({ payload, gateway: view, pools, zone: "UTC", now: NOW });
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows.filter((r) => r.identity === "k1");
  const rep = payload.results.find((r) => r.identity.name === "k1")!.report!;
  // No row falls under the no-model label or null: every host row names a model.
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter((r) => r.model === null || r.model === NO_MODEL_LABEL)).toEqual([]);
  expect(new Set(rows.map((r) => r.model))).toEqual(new Set(["kimi-a", "kimi-b"]));
  // Totals per identity equal the report, and per model equal the report entries.
  const t = totalsOf(rows);
  expect([t.input, t.output]).toEqual([rep.totalInput, rep.totalOutput]);
  expect(t.costEstimate).toBeCloseTo(rep.totalCost, 9);
  expect(totalsOf(rows.filter((r) => r.model === "kimi-a")).input).toBe(700);
  expect(totalsOf(rows.filter((r) => r.model === "kimi-b")).input).toBe(300);
  // Dated rows stay dated and undated rows stay undated.
  expect(rows.some((r) => r.day === "2026-05-01")).toBe(true);
});

// Direct payloads: the merged shape of /api/usage, with report entries, dated host days and optional spans.
type Entry = { model: string; input: number; output: number; cacheRead?: number; cacheWrite?: number; messageCount?: number; cost: number; firstDay?: string; lastDay?: string };
const emptyView: GatewayModelUsageView = { configured: true, rows: [], daily: [], dailyZone: "UTC" };
function hostResult(provider: string, name: string, entries: Entry[], days: Record<string, number[]>) {
  const sumOf = (f: (e: Entry) => number) => entries.reduce((a, e) => a + f(e), 0);
  return {
    provider, identity: { name },
    dailyTotals: days,
    report: {
      entries: entries.map((e) => ({ cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, ...e })),
      totalInput: sumOf((e) => e.input), totalOutput: sumOf((e) => e.output), totalCacheRead: 0, totalCacheWrite: 0, totalReasoning: 0,
      totalMessages: sumOf((e) => e.messageCount ?? 1), totalCost: sumOf((e) => e.cost),
    },
  };
}
const cubeOf = (results: unknown[], gateway: GatewayModelUsageView = emptyView, maxRows?: number) =>
  buildUsageSeries({ payload: { results }, gateway, zone: "UTC", now: NOW, ...(maxRows ? { maxRows } : {}) });
const hostRowsOf = (cube: ReturnType<typeof buildUsageSeries>, identity: string) =>
  decodeUsageSeries(sliceUsageSeries(cube)).rows.filter((r) => r.identity === identity && r.source === "host");

test("a model shows only on days inside its own span, and the model totals still match the report", () => {
  const days: Record<string, number[]> = {};
  for (const d of ["2025-01-15", "2025-05-01", "2026-09-10", "2026-11-01"]) days[d] = [100, 50, 0, 0, 2, 1];
  const cube = cubeOf([hostResult("anthropic", "sp", [
    { model: "old-2025", input: 200, output: 100, cost: 2, firstDay: "2025-01-01", lastDay: "2025-06-30" },
    { model: "new-2026", input: 200, output: 100, cost: 2, firstDay: "2026-09-01", lastDay: "2026-12-01" },
  ], days)]);
  const rows = hostRowsOf(cube, "sp");
  expect(rows.filter((r) => r.model === "new-2026" && r.day !== null && r.day < "2026-09-01")).toEqual([]);
  expect(rows.filter((r) => r.model === "old-2025" && r.day !== null && r.day > "2025-06-30")).toEqual([]);
  expect(totalsOf(rows.filter((r) => r.model === "old-2025")).input).toBe(200);
  expect(totalsOf(rows.filter((r) => r.model === "new-2026")).input).toBe(200);
  expect(totalsOf(rows).tokens).toBe(4 * 150);
});

test("a gateway-only model with float cost noise makes no phantom host row", () => {
  const g = (d: string, cost: number): ModelDailyUsageRow => day(d, "claude", "fz", "gw-only", 10, 5, { estCostUsd: cost, app: "a", consumer: "c" });
  const daily = [g("2026-11-20", 0.7), g("2026-11-21", 0.1)];
  const gw: GatewayModelUsageView = { configured: true, rows: total(daily), daily, dailyZone: "UTC" };
  const days: Record<string, number[]> = { "2026-11-01": [100, 50, 0, 0, 2, 1], "2026-11-20": [10, 5, 0, 0, 1, 0.7], "2026-11-21": [10, 5, 0, 0, 1, 0.1] };
  const cube = cubeOf([hostResult("anthropic", "fz", [
    { model: "gw-only", input: 20, output: 10, messageCount: 2, cost: 0.8 },
    { model: "host-only", input: 100, output: 50, cost: 1 },
  ], days)], gw);
  const rows = hostRowsOf(cube, "fz");
  expect(rows.filter((r) => r.model === "gw-only")).toEqual([]);
  expect(rows.filter((r) => totalsOf([r]).tokens === 0 && r.cost !== 0).length).toBe(0);
  expect(totalsOf(rows.filter((r) => r.model === "host-only")).tokens).toBe(150);
});

test("non-whole values never give a negative part, and the row stays whole", () => {
  const cube = cubeOf([hostResult("anthropic", "nw", [
    { model: "a", input: 1000.7, output: 0, cost: 1 },
    { model: "z", input: 0.01, output: 0, cost: 0.001 },
  ], { "2026-11-01": [10, 0, 0, 0, 1, 1] })]);
  const rows = hostRowsOf(cube, "nw");
  for (const r of rows) expect(Math.min(r.input, r.output, r.cacheRead, r.cacheWrite, r.messages, r.cost)).toBeGreaterThanOrEqual(0);
  expect(totalsOf(rows).input).toBeCloseTo(10 + (1000.7 + 0.01 - 10), 6);
});

test("cost follows each model's own cost weight when prices differ", () => {
  const cube = cubeOf([hostResult("anthropic", "pr", [
    { model: "cheap", input: 1000, output: 0, cost: 1 },
    { model: "dear", input: 1000, output: 0, cost: 9 },
  ], { "2026-11-01": [2000, 0, 0, 0, 2, 10] })]);
  const rows = hostRowsOf(cube, "pr");
  expect(totalsOf(rows.filter((r) => r.model === "cheap")).costEstimate).toBeCloseTo(1, 6);
  expect(totalsOf(rows.filter((r) => r.model === "dear")).costEstimate).toBeCloseTo(9, 6);
});

test("when the host days and the model totals differ, the identity total stays exact and the shares follow the weights", () => {
  const cube = cubeOf([hostResult("anthropic", "df", [
    { model: "a", input: 60, output: 0, cost: 0 }, { model: "b", input: 40, output: 0, cost: 0 },
  ], { "2026-11-01": [150, 0, 0, 0, 1, 0] })]);
  const rows = hostRowsOf(cube, "df");
  expect(totalsOf(rows.filter((r) => r.model === "a")).input).toBe(90);
  expect(totalsOf(rows.filter((r) => r.model === "b")).input).toBe(60);
});

const history1871 = (n: number, entries: () => Entry[]) => {
  const results = [];
  const start = Date.parse("2021-10-01T00:00:00Z");
  for (let i = 0; i < n; i++) {
    const days: Record<string, number[]> = {};
    for (let d = 0; d < 1871; d++) days[new Date(start + d * 86_400_000).toISOString().slice(0, 10)] = [1000, 500, 0, 0, 3, 1.5];
    results.push(hostResult("anthropic", `big-${i}`, entries(), days));
  }
  return results;
};

test("a large host history keeps a bounded row count and every model, within a time budget", () => {
  // Two big models and eighteen whose share is far below one token a day: they appear, but not on every day.
  const results = history1871(7, () => {
    const e: Entry[] = [{ model: "big-a", input: 1_000_000, output: 500_000, cost: 1000 }, { model: "big-b", input: 1_000_000, output: 500_000, cost: 1000 }];
    for (let m = 0; m < 18; m++) e.push({ model: `tiny-${m}`, input: 900, output: 450, messageCount: 10, cost: 0.5 });
    return e;
  });
  const t0 = performance.now();
  const cube = cubeOf(results);
  const ms = performance.now() - t0;
  const res = sliceUsageSeries(cube);
  const rows = decodeUsageSeries(res).rows;
  expect(res.rows).toBeLessThan(200_000);
  // The oldest weeks may fold to fit the cap, never the newest 180 days, and no model is lost.
  expect(res.segments[res.segments.length - 1]!.grain).toBe("day");
  for (let i = 0; i < 7; i++) {
    const mine = rows.filter((r) => r.identity === `big-${i}`);
    expect(new Set(mine.map((r) => r.model)).size).toBe(20);
    expect(totalsOf(mine.filter((r) => r.model === "tiny-3")).input).toBeGreaterThanOrEqual(899);
    expect(totalsOf(mine.filter((r) => r.model === "tiny-3")).messages).toBeGreaterThanOrEqual(9);
  }
  expect(ms).toBeLessThan(2000);
});

test("twenty equal models without spans over seven identities: totals exact, no model lost, the fold only as far as the cap needs", () => {
  const results = history1871(7, () => Array.from({ length: 20 }, (_, m) => ({ model: `eq-${m}`, input: 100_000, output: 50_000, cost: 100 })));
  const cube = cubeOf(results);
  const res = sliceUsageSeries(cube);
  const rows = decodeUsageSeries(res).rows;
  expect(res.rows).toBeLessThanOrEqual(200_000);
  for (let i = 0; i < 7; i++) {
    const mine = rows.filter((r) => r.identity === `big-${i}`);
    expect(new Set(mine.map((r) => r.model)).size).toBe(20);
    // The report total (2,000,000) is the identity total: the host days hold 1,871,000 and the rest is an undated row.
    expect(totalsOf(mine).input).toBe(2_000_000);
    expect(totalsOf(mine.filter((r) => r.model === "eq-7")).input).toBeGreaterThan(1871 * 1000 / 20 - 20);
  }
  // The newest 180 days stay at day grain.
  expect(res.segments[res.segments.length - 1]!.grain).toBe("day");
});

test("a small model carries its rounding across the rows: every model appears and each lands on its target", () => {
  const days: Record<string, number[]> = {};
  const start = Date.parse("2021-10-01T00:00:00Z");
  for (let d = 0; d < 1871; d++) days[new Date(start + d * 86_400_000).toISOString().slice(0, 10)] = [10, 0, 0, 0, 3, 0];
  const mk = (name: string, input: number, msg: number): Entry => ({ model: name, input, output: 0, messageCount: msg, cost: 0 });
  const cube = cubeOf([hostResult("anthropic", "sm", [mk("big", 18_000, 3000), mk("tiny", 900, 10)], days)]);
  const rows = hostRowsOf(cube, "sm");
  const tiny = totalsOf(rows.filter((r) => r.model === "tiny"));
  expect(tiny.messages).toBeGreaterThanOrEqual(1);
  // The report holds 18,900 tokens (the host days 18,710, the rest is undated): tiny lands on 900.
  expect(Math.abs(tiny.input - 900)).toBeLessThanOrEqual(0.5);
  expect(totalsOf(rows).input).toBe(18_900);
  // Three messages a day over five equal models: about 1122.6 each (whole units: 1122 or 1123), never 1871, 0, 1871, 0, 1871.
  const eq = Array.from({ length: 5 }, (_, j) => mk(`e${j}`, 1000, 100));
  const days3: Record<string, number[]> = {};
  for (let d = 0; d < 1871; d++) days3[new Date(start + d * 86_400_000).toISOString().slice(0, 10)] = [5, 0, 0, 0, 3, 0];
  const rows3 = hostRowsOf(cubeOf([hostResult("anthropic", "e3", eq, days3)]), "e3");
  for (let j = 0; j < 5; j++) expect(Math.abs(totalsOf(rows3.filter((r) => r.model === `e${j}`)).messages - 1122.6)).toBeLessThan(1);
  expect(totalsOf(rows3).messages).toBe(1871 * 3);
});

test("models with overlapping spans land exactly on their totals when an exact split exists", () => {
  const days: Record<string, number[]> = {};
  const list = Array.from({ length: 20 }, (_, i) => dayOf(i));
  for (const d of list) days[d] = [100_000, 0, 0, 0, 1, 0];
  const cube = cubeOf([hostResult("anthropic", "ov", [
    { model: "opus", input: 1_000_000, output: 0, cost: 0, firstDay: list[0]!, lastDay: list[19]! },
    { model: "sonnet", input: 1_000_000, output: 0, cost: 0, firstDay: list[10]!, lastDay: list[19]! },
  ], days)]);
  const rows = hostRowsOf(cube, "ov");
  expect(totalsOf(rows.filter((r) => r.model === "opus")).input).toBe(1_000_000);
  expect(totalsOf(rows.filter((r) => r.model === "sonnet")).input).toBe(1_000_000);
  expect(rows.filter((r) => r.model === "sonnet" && r.day! < list[10]!)).toEqual([]);
});
function dayOf(i: number): string { return new Date(Date.parse("2026-10-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10); }

test("the host history merge widens the span of a model that appears in several host rows", async () => {
  const { combineHostRows } = await import("../../src/server/gateway-usage.ts");
  const e = (first: string, last: string) => ({ provider: "anthropic", identity: { name: "sp2" }, report: { entries: [{ client: "host", model: "m", provider: "anthropic", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost: 0, firstDay: first, lastDay: last }], totalInput: 1, totalOutput: 1, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 1, totalCost: 0 } });
  const merged = combineHostRows([e("2026-02-01", "2026-03-01"), e("2026-01-01", "2026-02-15")] as never) as { report: { entries: Array<{ firstDay?: string; lastDay?: string; input: number }> } };
  expect(merged.report.entries[0]).toMatchObject({ firstDay: "2026-01-01", lastDay: "2026-03-01", input: 2 });
});

test("spans never invent usage: the day and identity totals stay equal to the host totals", () => {
  const days: Record<string, number[]> = { "2026-01-01": [60, 0, 0, 0, 1, 0], "2026-01-02": [240, 0, 0, 0, 1, 0], "2026-01-03": [80, 0, 0, 0, 1, 0] };
  const cube = cubeOf([hostResult("anthropic", "h1", [
    { model: "m0", input: 90, output: 0, cost: 0, firstDay: "2026-01-01", lastDay: "2026-01-03" },
    { model: "m1", input: 120, output: 0, cost: 0, firstDay: "2026-01-01", lastDay: "2026-01-02" },
    { model: "m2", input: 170, output: 0, cost: 0, firstDay: "2026-01-02", lastDay: "2026-01-02" },
  ], days)]);
  const rows = hostRowsOf(cube, "h1");
  expect(totalsOf(rows).input).toBe(380);
  for (const [d, v] of Object.entries(days)) expect(totalsOf(rows.filter((r) => r.day === d)).input).toBe(v[0]!);
  for (const [m, v] of [["m0", 90], ["m1", 120], ["m2", 170]] as const) expect(totalsOf(rows.filter((r) => r.model === m)).input).toBe(v);
});

test("seeded fuzz: feasible span splits keep day and identity totals exact and model totals within one unit", () => {
  let seed = 4242;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  let checked = 0;
  for (let c = 0; c < 300; c++) {
    const nd = 3 + Math.floor(rnd() * 6);
    const nm = 2 + Math.floor(rnd() * 4);
    const dl = Array.from({ length: nd }, (_, i) => dayOf(i));
    // Build a feasible truth: each model gets whole units on days inside its span.
    const spans = Array.from({ length: nm }, () => { const a = Math.floor(rnd() * nd); const b = a + Math.floor(rnd() * (nd - a)); return [a, b] as const; });
    const dayTot = new Array<number>(nd).fill(0);
    const modTot = new Array<number>(nm).fill(0);
    for (let j = 0; j < nm; j++) for (let d = spans[j]![0]; d <= spans[j]![1]; d++) { const x = Math.floor(rnd() * 300); dayTot[d] += x; modTot[j] += x; }
    if (dayTot.some((x) => x === 0) || modTot.some((x) => x === 0)) continue;
    const days: Record<string, number[]> = {};
    dl.forEach((d, i) => { days[d] = [dayTot[i]!, 0, 0, 0, 1, 0]; });
    const entries: Entry[] = modTot.map((t, j) => ({ model: `f${j}`, input: t, output: 0, cost: 0, firstDay: dl[spans[j]![0]]!, lastDay: dl[spans[j]![1]]! }));
    const rows = hostRowsOf(cubeOf([hostResult("anthropic", `fz${c}`, entries, days)]), `fz${c}`);
    checked += 1;
    expect(rows.every((r) => Number.isFinite(r.input) && r.input >= 0)).toBe(true);
    expect(totalsOf(rows).input).toBe(dayTot.reduce((a, b) => a + b, 0));
    dl.forEach((d, i) => expect(totalsOf(rows.filter((r) => r.day === d)).input).toBe(dayTot[i]!));
    modTot.forEach((t, j) => expect(Math.abs(totalsOf(rows.filter((r) => r.model === `f${j}`)).input - t)).toBeLessThanOrEqual(1));
  }
  expect(checked).toBeGreaterThan(100);
});

test("the split time does not grow with the token size", () => {
  const results = [];
  for (let i = 0; i < 7; i++) {
    const days: Record<string, number[]> = {};
    for (let d = 0; d < 284; d++) days[dayOf(d)] = [3_500_000_00 + d, 100_000_000, 0, 0, 5, 3];
    const entries: Entry[] = Array.from({ length: 11 }, (_, m) => ({ model: `p${m}`, input: 9e9 + m * 7919, output: 1e9, cost: 100 + m }));
    results.push(hostResult("anthropic", `pf${i}`, entries, days));
  }
  const t0 = performance.now();
  cubeOf(results);
  expect(performance.now() - t0).toBeLessThan(200);
});

test("distributes dailyUsage (host-snapshot-daily-tokens) into real dated points with zero undated rows", () => {
  const payload = {
    results: [
      {
        provider: "aws-bedrock",
        identity: { name: "aws-main" },
        dailyUsage: {
          "2026-08-01": 1000,
          "2026-08-02": 3000,
          "2026-08-03": 6000,
        },
        report: {
          entries: [
            { model: "claude-sonnet-4-5", input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 20, cost: 100 },
          ],
          totalInput: 10_000,
          totalOutput: 2_000,
          totalCacheRead: 0,
          totalCacheWrite: 0,
          totalReasoning: 0,
          totalMessages: 20,
          totalCost: 100,
        },
      },
    ],
  };
  const cube = buildUsageSeries({ payload, zone: "Asia/Bangkok", now: new Date("2026-12-01T00:00:00Z") });
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows;
  expect(rows.filter((r) => r.day === null)).toEqual([]);
  expect(rows.map((r) => r.day).sort()).toEqual(["2026-08-01", "2026-08-02", "2026-08-03"]);
  expect(totalsOf(rows).input).toBe(10_000);
  expect(totalsOf(rows).output).toBe(2_000);
  expect(totalsOf(rows).costEstimate).toBeCloseTo(100, 6);
  expect(rows.find((r) => r.day === "2026-08-01")!.cost).toBeCloseTo(10, 6);
  expect(rows.find((r) => r.day === "2026-08-02")!.cost).toBeCloseTo(30, 6);
  expect(rows.find((r) => r.day === "2026-08-03")!.cost).toBeCloseTo(60, 6);
});

test("distributes dailyUsage with reasoning > 0 without double-counting reasoning or emitting a spurious day: null row", () => {
  const payload = {
    results: [
      {
        provider: "openai",
        identity: { name: "reason-main" },
        dailyUsage: {
          "2026-08-01": 1000,
          "2026-08-02": 2000,
          "2026-08-03": 4000,
        },
        report: {
          entries: [
            { model: "gpt-5", input: 7_000, output: 1_400, cacheRead: 0, cacheWrite: 0, reasoning: 3_500, messageCount: 14, cost: 100.1234567 },
          ],
          totalInput: 7_000,
          totalOutput: 1_400,
          totalCacheRead: 0,
          totalCacheWrite: 0,
          totalReasoning: 3_500,
          totalMessages: 14,
          totalCost: 100.1234567,
        },
      },
    ],
  };
  const cube = buildUsageSeries({ payload, zone: "Asia/Bangkok", now: new Date("2026-12-01T00:00:00Z") });
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows;
  expect(rows.filter((r) => r.day === null)).toEqual([]);
  expect(rows.map((r) => r.day).sort()).toEqual(["2026-08-01", "2026-08-02", "2026-08-03"]);
  expect(totalsOf(rows).reasoning).toBe(3_500);
  expect(totalsOf(rows).input).toBe(7_000);
  expect(totalsOf(rows).output).toBe(1_400);
  expect(totalsOf(rows).costEstimate).toBeCloseTo(100.1234567, 5);
});

test("selectUncoveredHostDays preserves post-cutoff outage/gap days without double counting gateway days (H5)", () => {
  const gwDays = new Set(["2026-11-18", "2026-11-20"]);
  const hostDays = ["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "not-a-day"];
  expect(selectUncoveredHostDays(hostDays, gwDays)).toEqual(["2026-11-17", "2026-11-19", "2026-11-21"]);
});

test("buildUsageSeries recovers valid post-cutoff host usage on outage/gap days from hostHistory (H5)", async () => {
  const gwDaily: ModelDailyUsageRow[] = [
    day("2026-11-18", "claude", "m1", "sonnet-x", 40, 20, { app: "agents-claude", consumer: "agents" }),
    // 2026-11-19 is a gateway outage/gap day (no gateway rows).
    day("2026-11-20", "claude", "m1", "sonnet-x", 30, 10, { app: "agents-claude", consumer: "agents" }),
  ];
  const gwView: GatewayModelUsageView = { configured: true, rows: total(gwDaily), daily: gwDaily, dailyZone: "UTC" };
  const gapHistory: GatewayUsageHistoryView = {
    configured: true,
    rows: [
      hist("host-snapshot-models", null, "old-model", 1000, 500),
      hist("host-snapshot-daily", "2026-11-17", null, 100, 50),
      hist("host-snapshot-daily", "2026-11-18", null, 999, 999), // overlap: gateway wins
      hist("host-snapshot-daily", "2026-11-19", null, 200, 100), // post-cutoff gap day: must stay
      hist("host-snapshot-daily", "2026-11-20", null, 888, 888), // overlap: gateway wins
    ],
  };
  const merged = await mergeGatewayUsageWithHistory(gwView, gapHistory);
  const cube = buildUsageSeries({ payload: merged, gateway: gwView, hostHistory: gapHistory, pools, zone: "UTC", now: NOW });
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows.filter((r) => r.provider === "anthropic" && r.identity === "m1");
  expect(rows.filter((r) => r.source === "host").map((r) => r.day).sort()).toEqual(["2026-11-17", "2026-11-19"]);
  expect(totalsOf(rows.filter((r) => r.day === "2026-11-19")).input).toBe(200);
  expect(totalsOf(rows.filter((r) => r.day === "2026-11-18")).input).toBe(40);
  expect(totalsOf(rows.filter((r) => r.day === "2026-11-20")).input).toBe(30);
});

test("buildUsageSeries distributes remaining host residual onto post-cutoff dailyUsage gap days even when pre-cutoff host days exist (H5)", () => {
  const gwDaily: ModelDailyUsageRow[] = [
    day("2026-11-18", "claude", "gap-id", "sonnet-x", 40, 20, { app: "agents-claude", consumer: "agents" }),
    day("2026-11-20", "claude", "gap-id", "sonnet-x", 30, 10, { app: "agents-claude", consumer: "agents" }),
  ];
  const gwView: GatewayModelUsageView = { configured: true, rows: total(gwDaily), daily: gwDaily, dailyZone: "UTC" };
  const payload = {
    results: [
      {
        provider: "anthropic",
        identity: { name: "gap-id" },
        dailyTotals: {
          "2026-11-17": [100, 50, 0, 0, 2, 0.15],
          "2026-11-18": [40, 20, 0, 0, 1, 0.06],
          "2026-11-20": [30, 10, 0, 0, 1, 0.04],
        },
        // 2026-11-19 is a post-cutoff gap day present in dailyUsage (not covered by gateway or dailyTotals).
        dailyUsage: { "2026-11-17": 150, "2026-11-19": 300 },
        report: {
          entries: [
            { model: "sonnet-x", input: 370, output: 180, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 6, cost: 0.55 },
          ],
          totalInput: 370, totalOutput: 180, totalCacheRead: 0, totalCacheWrite: 0, totalReasoning: 0, totalMessages: 6, totalCost: 0.55,
        },
      },
    ],
  };
  const cube = buildUsageSeries({ payload, gateway: gwView, zone: "UTC", now: NOW });
  const rows = decodeUsageSeries(sliceUsageSeries(cube)).rows;
  expect(rows.filter((r) => r.day === null)).toEqual([]);
  const gapRow = rows.find((r) => r.day === "2026-11-19");
  expect(gapRow).toBeDefined();
  expect(gapRow!.source).toBe("host");
  expect(gapRow!.input).toBe(200);
  expect(gapRow!.output).toBe(100);
});
