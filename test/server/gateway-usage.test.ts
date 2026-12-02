import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Identity } from "../../src/identities/types.ts";
import type { ModelDailyUsageRow, ModelUsageRow } from "../../src/gateway/types.ts";
import type { GatewayModelUsageView } from "../../src/gateway/usage-view.ts";
import { GATEWAY_NO_ACCOUNT_NAME, GATEWAY_USAGE_WINDOW_DAYS, gatewayUsageResults, mergeGatewayUsage, combineHostRows } from "../../src/server/gateway-usage.ts";

const FIRST = "2026-11-19T07:00:00.000Z";
const LAST = "2026-11-19T10:00:00.000Z";
const STAMP = "2026-11-19T08:00:00.000Z";

const identity = (name: string): Identity => ({ name, label: `Label ${name}`, configDir: `/profiles/${name}` });

const modelRow = (provider: string, name: string, app: string, model: string | null, over: Partial<ModelUsageRow> = {}): ModelUsageRow => ({
  provider,
  identity: name,
  app,
  model,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estCostUsd: 0,
  unpricedRequests: 0,
  requests: 0,
  ...over,
});

const view = (rows: ModelUsageRow[], over: Partial<GatewayModelUsageView> = {}): GatewayModelUsageView => ({ configured: true, rows, ...over });

/** A host usage row as the snapshot serves it: canonical provider, full registry entry, entries without client. */
const hostRow = (provider: string, name: string, over: Record<string, unknown> = {}) => ({
  provider,
  identity: identity(name),
  report: {
    entries: [{ model: "host-model", provider, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost: 0.01 }],
    totalInput: 1, totalOutput: 1, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 1, totalCost: 0.01,
  },
  dailyTotals: { "2026-11-19": [1, 1, 0, 0, 1, 0.01] },
  dailyUsage: { "2026-11-19": 2 },
  ...over,
});
const payload = (results: unknown[]) => ({ results, generatedAt: STAMP, stale: false, pending: false });
const noRegistries = async () => [];
const noManaged = async () => [];

describe("gatewayUsageResults", () => {
  const rows = [
    modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, estCostUsd: 0.5, requests: 2, firstTs: "2026-11-19T08:00:00.000Z", lastTs: "2026-11-19T09:00:00.000Z" }),
    modelRow("claude", "m1", "cli", "sonnet", { inputTokens: 1, outputTokens: 1, estCostUsd: 0.1, requests: 1, firstTs: FIRST, lastTs: FIRST }),
    modelRow("claude", "m1", "web", null, { inputTokens: 2, outputTokens: 2, requests: 1, firstTs: LAST, lastTs: LAST }),
    modelRow("codex", "c1", "web", "gpt", { inputTokens: 3, outputTokens: 3, estCostUsd: 1, requests: 1, firstTs: FIRST, lastTs: LAST }),
  ];

  test("junk model ids fold under one label and every total stays equal", () => {
    const junkRows = [
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, outputTokens: 5, estCostUsd: 0.5, requests: 2 }),
      modelRow("claude", "m1", "web", "<synthetic>", { inputTokens: 2, outputTokens: 2, requests: 1 }),
      modelRow("claude", "m1", "web", "unknown", { inputTokens: 1, outputTokens: 1, requests: 1 }),
      modelRow("claude", "m1", "web", "", { inputTokens: 1, outputTokens: 1, estCostUsd: 0.1, requests: 1 }),
    ];
    const [m1] = gatewayUsageResults(view(junkRows));
    const models = m1!.report!.entries.map((e) => e.model);
    expect(models).toEqual(["sonnet", "(no model reported)"]);
    expect(m1!.report!.totalInput).toBe(14);
    expect(m1!.report!.totalOutput).toBe(9);
    expect(m1!.report!.totalMessages).toBe(5);
    expect(m1!.report!.totalCost).toBeCloseTo(0.6);
  });

  test("sums each model across apps, maps the provider, keeps a null model and spans the dates", () => {
    const results = gatewayUsageResults(view(rows));
    expect(results.map((r) => `${r.provider}/${r.identity.name}`)).toEqual(["anthropic/m1", "openai/c1"]);
    const m1 = results[0]!;
    expect(m1.report!.entries.map((e) => e.model)).toEqual(["sonnet", "(no model reported)"]);
    expect(m1.report!.entries[0]).toMatchObject({ provider: "anthropic", input: 11, output: 6, cacheRead: 100, cacheWrite: 0, reasoning: 0, messageCount: 3, cost: 0.6 });
    expect(m1.report!.entries[1]).toMatchObject({ input: 2, output: 2, messageCount: 1, cost: 0 });
    expect(m1.report).toMatchObject({ totalInput: 13, totalOutput: 8, totalCacheRead: 100, totalCacheWrite: 0, totalMessages: 4, totalCost: 0.6 });
    expect(m1.dateSpan).toEqual({ firstMs: Date.parse(FIRST), lastMs: Date.parse(LAST) });
    expect(m1.identity).toEqual({ name: "m1", label: "m1", configDir: "" });
  });

  test("the tool and identity filters select gateway rows", () => {
    expect(gatewayUsageResults(view(rows), { tool: "claude" }).map((r) => r.identity.name)).toEqual(["m1"]);
    expect(gatewayUsageResults(view(rows), { identity: "c1" }).map((r) => r.provider)).toEqual(["openai"]);
    expect(gatewayUsageResults(view(rows), { tool: "codex", identity: "m1" })).toEqual([]);
  });

  test("unconfigured or errored reads build nothing", () => {
    expect(gatewayUsageResults({ configured: false, rows })).toEqual([]);
    expect(gatewayUsageResults(view(rows, { error: "admin unreachable" }))).toEqual([]);
  });

  test("the window matches the admin API bound", () => {
    expect(GATEWAY_USAGE_WINDOW_DAYS).toBe(90);
  });
});

describe("gateway rows without an account", () => {
  test("identity '-' folds into one labelled row per provider and keeps its counts", () => {
    const rows = [
      modelRow("claude", "-", "web", null, { requests: 74836, inputTokens: 2, estCostUsd: 0 }),
      modelRow("claude", "-", "cli", null, { requests: 4, outputTokens: 1 }),
      modelRow("codex", "-", "web", null, { requests: 7 }),
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, requests: 1 }),
    ];
    const results = gatewayUsageResults(view(rows));
    expect(results.filter((r) => r.identity.name === "-")).toHaveLength(0);
    const none = results.filter((r) => r.identity.name === GATEWAY_NO_ACCOUNT_NAME);
    // The codex "-" row holds no tokens and no model: it is no usage, so it builds no row.
    expect(none.map((r) => r.provider)).toEqual(["anthropic"]);
    const anthropic = none[0]!;
    expect(anthropic.report?.totalMessages).toBe(74840);
    expect(anthropic.report?.totalInput).toBe(2);
    expect(anthropic.report?.totalOutput).toBe(1);
    expect(results.find((r) => r.identity.name === "m1")?.report?.totalInput).toBe(10);
  });
});

describe("ledger rows that report no usage", () => {
  test("a no-account row with no model and no tokens builds no usage row", () => {
    const rows = [
      modelRow("kimi", "-", "web", null, { requests: 13 }),
      modelRow("kimi", "-", "web", "SYNTHETIC_FIXTURE-model", { requests: 3 }),
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, requests: 1 }),
    ];
    const results = gatewayUsageResults(view(rows));
    expect(results.map((r) => `${r.provider}/${r.identity.name}`)).toEqual(["anthropic/m1"]);
  });

  test("a probe row and a model id that only failed requests named are dropped, a model with tokens stays", () => {
    const rows = [
      modelRow("claude", "m1", "web", null, { requests: 40 }),
      modelRow("claude", "m1", "web", "SYNTHETIC_FIXTURE-no-such-model", { requests: 7 }),
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 5, requests: 2 }),
    ];
    const [r] = gatewayUsageResults(view(rows));
    expect(r!.report!.entries.map((e) => e.model)).toEqual(["sonnet"]);
    expect(r!.report!.totalMessages).toBe(2);
    expect(r!.report!.totalInput).toBe(5);
  });

  test("an identity with only probe rows has no row at all", () => {
    expect(gatewayUsageResults(view([modelRow("claude", "m1", "web", null, { requests: 40 })]))).toEqual([]);
  });

  test("the per-day rows follow the same rule, so the days still add up to the report", () => {
    const daily: ModelDailyUsageRow[] = [
      { day: "2026-11-19", provider: "kimi", identity: "-", model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 9 },
      { day: "2026-11-19", provider: "claude", identity: "m1", model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 9 },
      { day: "2026-11-19", provider: "claude", identity: "m1", model: "sonnet", inputTokens: 4, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.2, unpricedRequests: 0, requests: 1 },
    ];
    const results = gatewayUsageResults(view([modelRow("claude", "m1", "web", "sonnet", { inputTokens: 4, outputTokens: 1, estCostUsd: 0.2, requests: 1 })], { daily }));
    expect(results).toHaveLength(1);
    expect(results[0]!.dailyUsage).toEqual({ "2026-11-19": 5 });
    expect(results[0]!.dailyTotals).toEqual({ "2026-11-19": [4, 1, 0, 0, 1, 0.2] });
  });
});

describe("report total and per-day sum stay equal", () => {
  const day = (d: string, model: string | null, over: Partial<ModelDailyUsageRow>): ModelDailyUsageRow => ({ day: d, provider: "claude", identity: "m1", model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0, ...over });
  const perDayMessages = (r: { dailyTotals?: Record<string, number[]> }) => Object.values(r.dailyTotals ?? {}).reduce((t, d) => t + d[4]!, 0);

  test("case A: a bucket with no tokens on one day and tokens on another keeps both days", () => {
    const rows = [modelRow("claude", "m1", "web", null, { inputTokens: 10, requests: 6 })];
    const daily = [day("2026-11-19", null, { requests: 5 }), day("2026-11-20", null, { inputTokens: 10, requests: 1 })];
    const [r] = gatewayUsageResults(view(rows, { daily }));
    expect(r!.report!.totalMessages).toBe(6);
    expect(perDayMessages(r!)).toBe(6);
  });

  test("case B: a bucket with no tokens on one app and tokens on another keeps both apps", () => {
    const rows = [modelRow("claude", "m1", "web", null, { requests: 5 }), modelRow("claude", "m1", "cli", null, { inputTokens: 10, requests: 1 })];
    const daily = [day("2026-11-19", null, { inputTokens: 10, requests: 6 })];
    const [r] = gatewayUsageResults(view(rows, { daily }));
    expect(r!.report!.totalMessages).toBe(6);
    expect(perDayMessages(r!)).toBe(6);
  });

  test("a bucket with no usage on any app or day drops from the report and the days together", () => {
    const rows = [modelRow("claude", "m1", "web", null, { requests: 3 }), modelRow("claude", "m1", "cli", null, { requests: 2 }), modelRow("claude", "m1", "web", "sonnet", { inputTokens: 4, requests: 1 })];
    const daily = [day("2026-11-19", null, { requests: 3 }), day("2026-11-20", null, { requests: 2 }), day("2026-11-20", "sonnet", { inputTokens: 4, requests: 1 })];
    const [r] = gatewayUsageResults(view(rows, { daily }));
    expect(r!.report!.totalMessages).toBe(1);
    expect(perDayMessages(r!)).toBe(1);
  });
});

describe("a removed provider", () => {
  test("alibaba stays visible: only the retired ali tool name is hidden", () => {
    const rows = [modelRow("alibaba", "m1", "web", "SYNTHETIC_FIXTURE-qwen", { inputTokens: 10, requests: 1 })];
    expect(gatewayUsageResults(view(rows)).map((r) => r.provider)).toEqual(["alibaba"]);
  });

  test("ledger rows of ali build no usage row, other providers stay", () => {
    const rows = [
      modelRow("ali", "m1", "web", "SYNTHETIC_FIXTURE-qwen", { inputTokens: 10, outputTokens: 5, estCostUsd: 1, requests: 4 }),
      modelRow("ali", "-", "web", null, { requests: 13 }),
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 1, requests: 1 }),
    ];
    const daily: ModelDailyUsageRow[] = [
      { day: "2026-11-19", provider: "ali", identity: "m1", model: "SYNTHETIC_FIXTURE-qwen", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 1, unpricedRequests: 0, requests: 4 },
    ];
    const results = gatewayUsageResults(view(rows, { daily }));
    expect(results.map((r) => r.provider)).toEqual(["anthropic"]);
  });
});

describe("mergeGatewayUsage", () => {
  const gatewayRows = [
    modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, outputTokens: 5, estCostUsd: 0.5, requests: 2, firstTs: FIRST, lastTs: LAST }),
    modelRow("codex", "c1", "web", "gpt", { inputTokens: 3, outputTokens: 3, estCostUsd: 1, requests: 1, firstTs: FIRST, lastTs: LAST }),
  ];

  test("a host row labelled 'ais-gateway, openai' merges into one gateway row", async () => {
    const host = payload([hostRow("ais-gateway, openai", "c1"), hostRow("openai", "c1"), hostRow("anthropic", "pool")]);
    const merged = (await mergeGatewayUsage(host, view(gatewayRows), {}, noRegistries, noManaged)) as typeof host;
    const rows = merged.results as Array<Record<string, any>>;
    const c1 = rows.filter((r) => r.identity.name === "c1");
    expect(c1).toHaveLength(1);
    expect(c1[0]!.provider).toBe("openai");
    expect(c1[0]!.report.totalInput).toBe(3);
    expect(rows.find((r) => r.identity.name === "pool")).toEqual(host.results[2] as Record<string, any>); // non-gateway host row stays
  });

  test("a combined host label of a managed identity keeps its host history when the ledger has no rows", async () => {
    const host = payload([hostRow("ais-gateway, openai", "c1")]);
    const merged = (await mergeGatewayUsage(host, view([]), {}, noRegistries, async () => [{ provider: "openai", name: "c1" }])) as typeof host;
    expect(merged.results).toHaveLength(1);
    const row = merged.results[0] as Record<string, any>;
    expect(row.provider).toBe("openai");
    expect(row.report.totalInput).toBe(1);
  });

  test("two host rows of one managed key are summed, not dropped, then spliced", async () => {
    const a = hostRow("openai", "c1", {
      dailyTotals: { "2026-10-01": [10, 10, 0, 0, 1, 1] },
      dailyUsage: { "2026-10-01": 20 },
      dateSpan: { firstMs: Date.parse("2026-10-01T00:00:00Z"), lastMs: Date.parse("2026-10-01T12:00:00Z") },
      report: { entries: [{ model: "m", provider: "openai", input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost: 1 }], totalInput: 10, totalOutput: 10, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 1, totalCost: 1 },
    });
    const b = hostRow("ais-gateway, openai", "c1", {
      dailyTotals: { "2026-10-01": [5, 5, 0, 0, 1, 2], "2026-09-30": [1, 1, 0, 0, 1, 1] },
      dailyUsage: { "2026-10-01": 10, "2026-09-30": 2 },
      dateSpan: { firstMs: Date.parse("2026-09-30T00:00:00Z"), lastMs: Date.parse("2026-10-02T00:00:00Z") },
      report: { entries: [{ model: "m", provider: "openai", input: 6, output: 6, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 3 }], totalInput: 6, totalOutput: 6, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 2, totalCost: 3 },
    });
    const gw = [modelRow("codex", "c1", "web", "gpt", { inputTokens: 3, outputTokens: 3, estCostUsd: 1, requests: 1, firstTs: "2026-11-03T01:00:00.000Z", lastTs: "2026-11-03T02:00:00.000Z" })];
    const merged = (await mergeGatewayUsage(payload([a, b]), view(gw, { dailyZone: "UTC" }), {}, noRegistries, noManaged)) as any;
    expect(merged.results).toHaveLength(1);
    const r = merged.results[0];
    expect(r.provider).toBe("openai");
    expect(r.dailyTotals["2026-10-01"]).toEqual([15, 15, 0, 0, 2, 3]);
    expect(r.dailyTotals["2026-09-30"]).toEqual([1, 1, 0, 0, 1, 1]);
    expect(r.dailyUsage["2026-10-01"]).toBe(30);
    expect(r.dateSpan.firstMs).toBe(Date.parse("2026-09-30T00:00:00Z"));
    expect(r.report.totalCost).toBeCloseTo(4 + 1); // combined host history 4, gateway 1
    expect(r.report.totalInput).toBe(16 + 3);
  });

  test("combining host rows sums entries by model and recomputes totals", () => {
    const a = hostRow("openai", "c1") as any;
    const b = hostRow("ais-gateway, openai", "c1") as any;
    const c = combineHostRows([a, b]) as any;
    expect(c.report.entries).toHaveLength(1);
    expect(c.report.entries[0]).toMatchObject({ input: 2, output: 2, messageCount: 2, cost: 0.02 });
    expect(c.report).toMatchObject({ totalInput: 2, totalOutput: 2, totalMessages: 2 });
    expect(c.report.totalCost).toBeCloseTo(0.02);
    expect(c.dailyTotals["2026-11-19"]).toEqual([2, 2, 0, 0, 2, 0.02]);
    expect(c.dailyUsage).toEqual({ "2026-11-19": 4 });
    expect(a.report.totalInput).toBe(1); // inputs are not mutated
  });

  test("a combined host label of a non-gateway pair stays as it is", async () => {
    const host = payload([hostRow("anthropic, openai", "x")]);
    const merged = (await mergeGatewayUsage(host, view(gatewayRows), {}, noRegistries, noManaged)) as typeof host;
    expect(merged.results[0]).toEqual(host.results[0]);
  });

  test("gateway rows replace the host report and date span, keeping the host identity and overage", async () => {
    const extraCost = { active: true, label: "using extra usage" };
    const host = payload([
      hostRow("anthropic", "m1", { extraCost, error: "host scan partial" }),
      hostRow("anthropic", "pool"),
      hostRow("openai", "c1"),
    ]);
    const merged = (await mergeGatewayUsage(host, view(gatewayRows), {}, noRegistries, noManaged)) as typeof host;
    expect(merged.generatedAt).toBe(STAMP);
    expect(merged.results).toHaveLength(3);
    const m1 = merged.results[0] as Record<string, any>;
    expect(m1).toMatchObject({ provider: "anthropic", identity: identity("m1"), extraCost });
    expect(m1.report.totalInput).toBe(10);
    expect(m1.report.entries[0].model).toBe("sonnet");
    expect(m1.report.entries[0].client).toBeUndefined();
    expect(m1.dateSpan).toEqual({ firstMs: Date.parse(FIRST), lastMs: Date.parse(LAST) });
    // The view has no per-day rows here, so the host day splits and stale error are dropped, never faked.
    expect(m1.dailyTotals).toBeUndefined();
    expect(m1.dailyUsage).toBeUndefined();
    expect(m1.error).toBeUndefined();
    expect(merged.results[1]).toEqual(host.results[1]); // the pool is not a managed member row
    const c1 = merged.results[2] as Record<string, any>;
    expect(c1.report.totalInput).toBe(3);
    expect(c1.identity).toEqual(identity("c1"));
  });

  test("gateway rows with no host row are added with their registry entry when one exists", async () => {
    const host = payload([hostRow("anthropic", "m1")]);
    const registries = async () => [{ cfg: { toolName: "claude" } as never, file: { identities: [identity("m9")] } as never }];
    const rows = [
      modelRow("claude", "m9", "web", "sonnet", { inputTokens: 4, outputTokens: 4, estCostUsd: 0.2, requests: 1 }),
      modelRow("codex", "c9", "web", "gpt", { inputTokens: 5, outputTokens: 5, estCostUsd: 0.3, requests: 1 }),
    ];
    const merged = (await mergeGatewayUsage(host, view(rows), {}, registries)) as typeof host;
    expect(merged.results.map((r: any) => `${r.provider}/${r.identity.name}`)).toEqual(["anthropic/m1", "anthropic/m9", "openai/c9"]);
    expect((merged.results[1] as any).identity).toEqual(identity("m9"));
    expect((merged.results[2] as any).identity).toEqual({ name: "c9", label: "c9", configDir: "" });
    expect((merged.results[1] as any).report.entries[0].client).toBeUndefined();
  });

  test("an unconfigured gateway read leaves the host payload unchanged", async () => {
    const host = payload([hostRow("anthropic", "m1")]);
    expect(await mergeGatewayUsage(host, { configured: false, rows: [] }, {}, noRegistries, noManaged)).toBe(host);
    expect(await mergeGatewayUsage({ generatedAt: STAMP }, view(gatewayRows), {}, noRegistries, noManaged)).toEqual({ generatedAt: STAMP });
  });

  test("a failed gateway read keeps host numbers, adds an error and keeps other host rows", async () => {
    const host = payload([hostRow("anthropic", "m1", { extraCost: { active: false, label: "x" } }), hostRow("anthropic", "pool"), hostRow("openai", "c1")]);
    const managed = async () => [{ provider: "anthropic", name: "m1" }, { provider: "openai", name: "c1" }];
    const merged = (await mergeGatewayUsage(host, view([], { error: "admin unreachable" }), {}, noRegistries, managed)) as typeof host;
    const m1 = merged.results[0] as Record<string, any>;
    expect(m1.error).toBe("gateway usage unavailable: admin unreachable");
    expect(m1.report.totalInput).toBe(1);
    expect(m1.dailyTotals).toEqual({ "2026-11-19": [1, 1, 0, 0, 1, 0.01] });
    expect(m1.dailyUsage).toEqual({ "2026-11-19": 2 });
    expect(m1.extraCost).toEqual({ active: false, label: "x" });
    expect(m1.identity).toEqual(identity("m1"));
    expect(merged.results[1]).toEqual(host.results[1]); // not managed by the gateway: host numbers stay
    expect((merged.results[2] as any).error).toContain("gateway usage unavailable");
  });

  test("a failed gateway read combines duplicate managed host rows and keeps their numbers", async () => {
    const host = payload([hostRow("openai", "c1"), hostRow("ais-gateway, openai", "c1")]);
    const merged = (await mergeGatewayUsage(host, view([], { error: "boom" }), {}, noRegistries, async () => [{ provider: "openai", name: "c1" }])) as any;
    expect(merged.results).toHaveLength(1);
    expect(merged.results[0].report.totalInput).toBe(2);
    expect(merged.results[0].error).toBe("gateway usage unavailable: boom");
  });

  test("a managed identity with no ledger rows keeps its host history", async () => {
    const host = payload([hostRow("anthropic", "m1"), hostRow("anthropic", "pool")]);
    const managed = async () => [{ provider: "anthropic", name: "m1" }];
    const merged = (await mergeGatewayUsage(host, view([modelRow("codex", "c1", "web", "gpt", { inputTokens: 1 })]), {}, noRegistries, managed)) as typeof host;
    const m1 = merged.results[0] as Record<string, any>;
    expect(m1.report).toMatchObject({ totalInput: 1, totalOutput: 1, totalMessages: 1, totalCost: 0.01 });
    expect(m1.dailyTotals).toEqual({ "2026-11-19": [1, 1, 0, 0, 1, 0.01] });
    expect(m1.error).toBeUndefined();
    expect(merged.results[1]).toEqual(host.results[1]);
  });

  test("per-day rows fill dailyUsage and dailyTotals in the host shape, summed across models", async () => {
    const day = (d: string, model: string | null, over: Partial<ModelDailyUsageRow> = {}): ModelDailyUsageRow => ({
      day: d, provider: "claude", identity: "m1", model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0, ...over,
    });
    const daily = [
      day("2026-11-19", "sonnet", { inputTokens: 6, outputTokens: 3, cacheReadTokens: 50, estCostUsd: 0.3, requests: 1 }),
      day("2026-11-19", null, { inputTokens: 1, outputTokens: 1, requests: 1 }),
      day("2026-11-18", "sonnet", { inputTokens: 4, outputTokens: 2, cacheWriteTokens: 7, estCostUsd: 0.2, requests: 1 }),
      { ...day("2026-11-19", "gpt", { inputTokens: 3, outputTokens: 3, estCostUsd: 1, requests: 1 }), provider: "codex", identity: "c1" },
    ];
    const host = payload([hostRow("anthropic", "m1"), hostRow("openai", "c1")]);
    const merged = (await mergeGatewayUsage(host, view(gatewayRows, { daily, dailyZone: "UTC" }), {}, noRegistries, noManaged)) as typeof host;
    const m1 = merged.results[0] as Record<string, any>;
    expect(m1.dailyUsage).toEqual({ "2026-11-19": 11, "2026-11-18": 13 });
    expect(m1.dailyTotals).toEqual({
      "2026-11-19": [7, 4, 50, 0, 2, 0.3],
      "2026-11-18": [4, 2, 0, 7, 1, 0.2],
    });
    expect((merged.results[1] as any).dailyTotals).toEqual({ "2026-11-19": [3, 3, 0, 0, 1, 1] });
  });

  test("the daily filters follow the tool and identity filters", () => {
    const daily: ModelDailyUsageRow[] = [
      { day: "2026-11-19", provider: "claude", identity: "m1", model: "s", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 1 },
      { day: "2026-11-19", provider: "codex", identity: "c1", model: "g", inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 1 },
    ];
    const rows = [modelRow("claude", "m1", "web", "s", { inputTokens: 1, outputTokens: 1, requests: 1 }), modelRow("codex", "c1", "web", "g", { inputTokens: 2, outputTokens: 2, requests: 1 })];
    const results = gatewayUsageResults(view(rows, { daily }), { tool: "codex" });
    expect(results.map((r) => r.identity.name)).toEqual(["c1"]);
    expect(results[0]!.dailyUsage).toEqual({ "2026-11-19": 4 });
  });

  test("the tool and identity filters apply to the gateway rows too", async () => {
    const host = payload([hostRow("anthropic", "m1"), hostRow("openai", "c1")]);
    const rows = [
      modelRow("claude", "m1", "web", "sonnet", { inputTokens: 10, outputTokens: 5, estCostUsd: 0.5, requests: 2 }),
      modelRow("claude", "m9", "web", "sonnet", { inputTokens: 4, outputTokens: 4, estCostUsd: 0.2, requests: 1 }),
      modelRow("codex", "c9", "web", "gpt", { inputTokens: 5, outputTokens: 5, estCostUsd: 0.3, requests: 1 }),
    ];
    const byTool = (await mergeGatewayUsage(host, view(rows), { tool: "claude" }, noRegistries, noManaged)) as typeof host;
    expect(byTool.results.map((r: any) => `${r.provider}/${r.identity.name}`)).toEqual(["anthropic/m1", "openai/c1", "anthropic/m9"]);
    const byIdentity = (await mergeGatewayUsage(host, view(rows), { identity: "m1" }, noRegistries, noManaged)) as typeof host;
    expect(byIdentity.results.map((r: any) => r.identity.name)).toEqual(["m1", "c1"]);
    expect((byIdentity.results[0] as any).report.totalInput).toBe(10);
  });
});

describe("host history before gateway coverage", () => {
  const day = (d: string, over: Partial<ModelDailyUsageRow> = {}): ModelDailyUsageRow => ({
    day: d, provider: "claude", identity: "m1", model: "sonnet", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 0, ...over,
  });
  const gwRows = [modelRow("claude", "m1", "web", "sonnet", { inputTokens: 30, outputTokens: 10, estCostUsd: 3, requests: 4, firstTs: "2026-11-03T01:00:00.000Z", lastTs: "2026-11-04T01:00:00.000Z" })];
  const gwDaily = [
    day("2026-11-03", { inputTokens: 10, outputTokens: 5, estCostUsd: 1, requests: 2 }),
    day("2026-11-04", { inputTokens: 20, outputTokens: 5, estCostUsd: 2, requests: 2 }),
  ];
  const host = (over: Record<string, unknown> = {}) => hostRow("anthropic", "m1", {
    report: {
      entries: [
        { model: "sonnet", provider: "anthropic", input: 100, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 10, cost: 10 },
        { model: "opus", provider: "anthropic", input: 100, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 10, cost: 30 },
      ],
      totalInput: 200, totalOutput: 200, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 20, totalCost: 40,
    },
    // Two days before coverage (half of everything) and one overlap day (the other half).
    dailyTotals: { "2026-10-01": [50, 50, 0, 0, 5, 10], "2026-10-02": [50, 50, 0, 0, 5, 10], "2026-11-03": [100, 100, 0, 0, 10, 20] },
    dailyUsage: { "2026-10-01": 100, "2026-10-02": 100, "2026-11-03": 200 },
    dateSpan: { firstMs: Date.parse("2026-10-01T00:00:00Z"), lastMs: Date.parse("2026-11-03T12:00:00Z") },
    ...over,
  });
  const run = async (h: unknown) => ((await mergeGatewayUsage(payload([h]), view(gwRows, { daily: gwDaily, dailyZone: "UTC" }), {}, noRegistries, noManaged)) as any).results[0];

  test("host days before coverage stay, overlap days come only from the gateway", async () => {
    const r = await run(host());
    expect(Object.keys(r.dailyTotals).sort()).toEqual(["2026-10-01", "2026-10-02", "2026-11-03", "2026-11-04"]);
    expect(r.dailyTotals["2026-10-01"]).toEqual([50, 50, 0, 0, 5, 10]);
    expect(r.dailyTotals["2026-11-03"]).toEqual([10, 5, 0, 0, 2, 1]); // the host figure for that day is dropped
    expect(r.dailyUsage).toEqual({ "2026-10-01": 100, "2026-10-02": 100, "2026-11-03": 15, "2026-11-04": 25 });
    expect(r.dateSpan.firstMs).toBe(Date.parse("2026-10-01T00:00:00Z"));
    expect(r.dateSpan.lastMs).toBe(Date.parse("2026-11-04T01:00:00.000Z"));
  });

  test("report totals equal the sum of the days and never double count", async () => {
    const r = await run(host());
    const sum = (i: number) => Object.values(r.dailyTotals as Record<string, number[]>).reduce((x, v) => x + v[i]!, 0);
    expect(r.report.totalInput).toBeCloseTo(sum(0));
    expect(r.report.totalOutput).toBeCloseTo(sum(1));
    expect(r.report.totalMessages).toBeCloseTo(sum(4));
    expect(r.report.totalCost).toBeCloseTo(sum(5));
    expect(r.report.totalCost).toBeCloseTo(10 + 10 + 1 + 2); // pre-coverage host cost 20, gateway 3
    expect(r.report.totalCost).toBeCloseTo(23);
    const models = Object.fromEntries(r.report.entries.map((e: any) => [e.model, e]));
    expect(models.opus.cost).toBeCloseTo(15); // half of the host opus cost, no gateway opus
    expect(models.sonnet.cost).toBeCloseTo(5 + 3); // half of the host sonnet cost plus the gateway
    expect(models.sonnet.input).toBeCloseTo(50 + 30);
  });

  test("an identity with only gateway data keeps the gateway result", async () => {
    const r = await run(host({ dailyTotals: { "2026-11-03": [1, 1, 0, 0, 1, 0.1] }, dailyUsage: { "2026-11-03": 2 } }));
    expect(r.report.totalCost).toBeCloseTo(3);
    expect(r.dailyTotals).toEqual({ "2026-11-03": [10, 5, 0, 0, 2, 1], "2026-11-04": [20, 5, 0, 0, 2, 2] });
    const added = ((await mergeGatewayUsage(payload([]), view(gwRows, { daily: gwDaily }), {}, noRegistries, noManaged)) as any).results[0];
    expect(added.report.totalCost).toBeCloseTo(3);
  });
});

// The splice buckets days in the machine's zone. The expected figures here assume UTC, so the file pins the zone and
// does not depend on where the test runs (a machine in Bangkok moved the coverage start by seven hours).
const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "UTC";
});
afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe("host rows with no daily cost split", () => {
  const entry = (cost: number, input = 100) => ({ model: "gpt", provider: "openai", input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 10, cost });
  const rep = (cost: number, input = 100) => ({ entries: [entry(cost, input)], totalInput: input, totalOutput: 0, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 10, totalCost: cost });
  const gwRows = [modelRow("codex", "team-a", "web", "gpt", { inputTokens: 30, outputTokens: 10, estCostUsd: 3, requests: 4, firstTs: "2026-11-02T01:00:00.000Z", lastTs: "2026-11-04T01:00:00.000Z" })];
  const gwDaily = [
    { day: "2026-11-02", provider: "codex", identity: "team-a", model: "gpt", inputTokens: 30, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 3, unpricedRequests: 0, requests: 4 } as ModelDailyUsageRow,
  ];
  const run = async (hosts: unknown[]) => ((await mergeGatewayUsage(payload(hosts), view(gwRows, { daily: gwDaily, dailyZone: "UTC" }), {}, noRegistries, noManaged)) as any).results;
  const bare = (provider: string, over: Record<string, unknown>) => ({ provider, identity: identity("team-a"), ...over });

  test("a row whose daily totals carry no cost and ends before coverage stays whole", async () => {
    const host = bare("openai", {
      report: rep(21983),
      dateSpan: { firstMs: Date.parse("2026-04-24T01:00:00Z"), lastMs: Date.parse("2026-04-24T23:00:00Z") },
      dailyUsage: { "2026-04-24": 100 },
      dailyTotals: { "2026-04-24": [100, 0, 0, 0, 10, 0] },
    });
    const rows = await run([host]);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r.report.totalCost).toBeCloseTo(21983 + 3);
    expect(r.report.totalInput).toBe(130);
    expect(r.dailyUsage["2026-04-24"]).toBe(100);
    expect(r.dailyTotals["2026-11-02"]).toEqual([30, 10, 0, 0, 4, 3]);
    expect(r.dateSpan.firstMs).toBe(Date.parse("2026-04-24T01:00:00Z"));
    expect(r.dateSpan.lastMs).toBe(Date.parse("2026-11-04T01:00:00.000Z"));
  });

  test("rows with no dateSpan and no daily data stay whole, one row per key", async () => {
    const rows = await run([bare("openai", { report: rep(1522) }), bare("openai", { report: rep(324) })]);
    expect(rows).toHaveLength(1);
    expect(rows[0].report.totalCost).toBeCloseTo(1522 + 324 + 3);
    expect(rows[0].report.entries).toHaveLength(1);
  });

  test("a row without a cost split that overlaps coverage keeps the share by time", async () => {
    const host = bare("openai", {
      report: rep(100),
      dateSpan: { firstMs: Date.parse("2026-10-23T00:00:00Z"), lastMs: Date.parse("2026-11-12T00:00:00Z") },
    });
    const r = (await run([host]))[0];
    // (Nov 2 - Oct 23) / (Nov 12 - Oct 23) = 10 / 20 = 0.5
    expect(r.report.totalCost).toBeCloseTo(50 + 3);
    expect(r.report.totalInput).toBeCloseTo(50 + 30);
    expect(r.report.totalMessages).toBeCloseTo(5 + 4);
    expect(r.dateSpan.firstMs).toBe(Date.parse("2026-10-23T00:00:00Z"));
  });

  test("a row with a cost split is still spliced by day", async () => {
    const host = bare("openai", {
      report: rep(20),
      dateSpan: { firstMs: Date.parse("2026-10-01T00:00:00Z"), lastMs: Date.parse("2026-11-02T12:00:00Z") },
      dailyUsage: { "2026-10-01": 50, "2026-11-02": 50 },
      dailyTotals: { "2026-10-01": [50, 0, 0, 0, 5, 10], "2026-11-02": [50, 0, 0, 0, 5, 10] },
    });
    const r = (await run([host]))[0];
    expect(r.report.totalCost).toBeCloseTo(10 + 3);
    expect(Object.keys(r.dailyTotals).sort()).toEqual(["2026-10-01", "2026-11-02"]);
  });

  test("labelled gateway rows without day data are dropped, labelled rows with day data keep days before coverage", async () => {
    const noDays = bare("ais-gateway, openai", { report: rep(848) });
    const withDays = bare("ais-gateway, openai", {
      report: rep(10),
      dateSpan: { firstMs: Date.parse("2026-10-01T00:00:00Z"), lastMs: Date.parse("2026-11-03T00:00:00Z") },
      dailyUsage: { "2026-10-01": 50, "2026-11-03": 50 },
      dailyTotals: { "2026-10-01": [50, 0, 0, 0, 5, 5], "2026-11-03": [50, 0, 0, 0, 5, 5] },
    });
    const dropped = (await run([noDays]))[0];
    expect(dropped.report.totalCost).toBeCloseTo(3);
    const kept = (await run([noDays, withDays]))[0];
    expect(kept.report.totalCost).toBeCloseTo(5 + 3);
    expect(kept.dailyTotals["2026-10-01"]).toEqual([50, 0, 0, 0, 5, 5]);
    expect(kept.dailyTotals["2026-11-03"]).toBeUndefined();
  });

  test("the real mix gives one row whose totals are the sum of its entries", async () => {
    const rows = await run([
      bare("openai", { report: rep(21983), dateSpan: { firstMs: Date.parse("2026-04-24T01:00:00Z"), lastMs: Date.parse("2026-04-24T23:00:00Z") }, dailyUsage: { "2026-04-24": 100 }, dailyTotals: { "2026-04-24": [100, 0, 0, 0, 10, 0] } }),
      bare("ais-gateway, openai", { report: rep(848) }),
    ]);
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r.report.totalCost).toBeCloseTo(r.report.entries.reduce((x: number, e: any) => x + e.cost, 0));
    expect(r.report.totalCost).toBeCloseTo(21983 + 3);
  });
});
