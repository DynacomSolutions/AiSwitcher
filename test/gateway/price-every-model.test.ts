import { describe, expect, test } from "bun:test";
import { estimateCost, estimateCostWarn, priceNullCostGroup } from "../../src/gateway/usage.ts";
import type { GatewayProvider } from "../../src/gateway/types.ts";
import { buildPricingResponse, type ObservedModel } from "../../src/server/pricing.ts";
import { estimateChatModelTokenCost, MODEL_PRICE_SOURCES, ROUTE_MODEL_ALIASES } from "../../src/identities/model-pricing.ts";

/** Synthetic list of (gateway provider, model) pairs that real usage reported. Every pair must have a price. */
const SEEN: ReadonlyArray<readonly [GatewayProvider, string]> = [
  ["zai", "glm-5.4"],
  ["zai", "claude-sonnet-5"],
  ["zai", "claude-sonnet-5-5"],
  ["zai", "claude-haiku-5-5"],
  ["opencode", "qwen4-max"],
  ["opencode", "kimi-k3.1-pro"],
  ["opencode", "glm-5.2"],
  ["opencode", "glm-5.3"],
  ["opencode", "glm-5.3-flash"],
  ["opencode", "grok-4.7"],
  ["opencode", "deepseek-v4.1-flash"],
  ["grok", "grok-4.7-build"],
  ["grok", "grok-4.7-build-fast"],
  ["grok", "grok-4.3"],
  ["grok", "grok-build-0.1"],
  ["grok", "grok-4.5-build"],
  ["grok", "grok-4.6-build"],
  ["kimi", "kimi-for-coding"],
  ["kimi", "k3.1-pro"],
  ["kimi", "claude-sonnet-5-5"],
  ["gemini", "gemini-flash-worker-agy"],
  ["gemini", "gemini-3.1-flash-image"],
  ["gemini", "gemini-3.8-flash-tiered"],
  ["codex", "gpt-reserve"],
  ["codex", "gpt-image-2"],
];

const ONE_MILLION = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe("every model that usage reports has a price", () => {
  for (const [provider, model] of SEEN) {
    test(`${provider} ${model}`, () => {
      const cost = estimateCost(provider, { model, ...ONE_MILLION });
      expect(cost).toBeGreaterThan(0);
    });
  }

  test("the pricing table has no unpriced row for the seen models", () => {
    const observed: ObservedModel[] = SEEN.map(([provider, model]) => ({ provider, model }));
    const view = buildPricingResponse({ fetchedAt: 0, prices: {} }, observed, observed);
    const unpriced = view.models.filter((m) => m.source === "unpriced").map((m) => `${m.provider}/${m.model}`);
    expect(unpriced).toEqual([]);
    expect(view.unpricedCount).toBe(0);
  });

  test("cube provider names (xai, opencode-go, google) price like the gateway names", () => {
    const observed: ObservedModel[] = [
      { provider: "xai", model: "grok-4.7-build" },
      { provider: "opencode-go", model: "qwen4-max" },
      { provider: "google", model: "gemini-3.8-flash-tiered" },
    ];
    const view = buildPricingResponse({ fetchedAt: 0, prices: {} }, observed, observed);
    expect(view.models.filter((m) => m.source === "unpriced")).toEqual([]);
  });
});

describe("the vendor price rules", () => {
  const per = (provider: GatewayProvider, model: string, field: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens") => {
    const cost = estimateCost(provider, { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, [field]: 1_000 });
    return cost === undefined ? undefined : cost * 1_000;
  };

  test("glm-5.4 uses the Z.ai list price", () => {
    expect(per("zai", "glm-5.4", "inputTokens")).toBeCloseTo(1.4, 6);
    expect(per("zai", "glm-5.4", "outputTokens")).toBeCloseTo(4.4, 6);
    expect(per("zai", "glm-5.4", "cacheReadTokens")).toBeCloseTo(0.26, 6);
  });

  test.each(["glm-5.2", "glm-5.3"])("%s retains the Z.ai list price", (model) => {
    expect(per("zai", model, "inputTokens")).toBeCloseTo(1.4, 6);
    expect(per("zai", model, "outputTokens")).toBeCloseTo(4.4, 6);
    expect(per("zai", model, "cacheReadTokens")).toBeCloseTo(0.26, 6);
    expect(per("zai", model, "cacheWriteTokens")).toBeCloseTo(1.4, 6);
  });

  test.each(["glm-5.1", "glm-5"])("%s uses the same rates on Go and Z.ai", (model) => {
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
      const vendorRate = per("zai", model, field);
      expect(vendorRate).toBeGreaterThan(0);
      expect(per("opencode", model, field)).toBe(vendorRate);
    }
  });

  test("a Claude name sent to Z.ai is priced as the GLM model the route serves, never as Anthropic", () => {
    const target = ROUTE_MODEL_ALIASES.zai?.claude;
    expect(target).toBe("glm-5.3-flash");
    expect(per("zai", "claude-sonnet-5-5", "inputTokens")).toBeCloseTo(0.15, 6);
    expect(per("zai", "claude-haiku-5-5", "outputTokens")).toBeCloseTo(0.5, 6);
  });

  test.each([
    "claude-3-5-haiku-20241022",
    "claude-3-7-sonnet-20250219",
    "claude-3-opus-20240229",
    "claude-sonnet-4-5-latest",
    "claude-3-5-haiku-latest",
    "claude-opus-4-5@20251101",
    "claude-sonnet-4.5",
    "claude-opus-4-6-thinking",
    "claude-sonnet-4-5[1m]",
    "claude-fable-5",
    "sonnet",
    "opus",
    "haiku",
  ])("Z.ai Claude alias %s prices as the served GLM model, never unpriced or Anthropic", (model) => {
    expect(per("zai", model, "inputTokens")).toBeCloseTo(0.15, 6);
    expect(per("zai", model, "outputTokens")).toBeCloseTo(0.5, 6);
    const observed = [{ provider: "zai", model }];
    const view = buildPricingResponse({ fetchedAt: 0, prices: {} }, observed, observed);
    expect(view.models).toContainEqual(expect.objectContaining({ provider: "zai", model, source: "alias", resolvedTo: "glm-5.3-flash", used: true }));
    expect(view.unpricedCount).toBe(0);
  });

  test.each(["sonnet", "opus", "haiku", "claude-3-7-sonnet-20250219"])("Kimi Claude alias %s prices as kimi-for-coding (kimi-k3.1-pro)", (model) => {
    expect(per("kimi", model, "inputTokens")).toBeCloseTo(2, 6);
    expect(per("kimi", model, "outputTokens")).toBeCloseTo(10, 6);
  });

  test("genuinely unknown model stays unpriced and surfaces zero-token diagnostic counter and warning", async () => {
    const { mapGatewayIdentityUsage, mapGatewayModelUsage, mapGatewayModelDaily, mapGatewaySessions } = await import("../../src/gateway/usage-view.ts");
    const unknown = "zai-synthetic-unknown-99";
    expect(per("zai", unknown, "inputTokens")).toBeUndefined();
    const warnings: string[] = [];
    expect(estimateCostWarn("zai", { model: unknown, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, (l) => warnings.push(l))).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(warnings[0]!)).toEqual({ event: "unpriced_model", provider: "zai", model: unknown, zeroTokens: true });
    expect(priceNullCostGroup({ provider: "zai", identity: "test", app: "test", model: unknown, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requests: 2 }))
      .toEqual({ cost: 0, unpriced: 0, unpricedZeroToken: 2 });

    expect(mapGatewayIdentityUsage({ identities: [{ provider: "zai", identity: "m1", app: "a", unpricedZeroTokenRequests: 2, requests: 2 }] })[0]?.unpricedZeroTokenRequests).toBe(2);
    expect(mapGatewayModelUsage({ models: [{ provider: "zai", identity: "m1", app: "a", model: unknown, unpricedZeroTokenRequests: 2, requests: 2 }] })[0]?.unpricedZeroTokenRequests).toBe(2);
    expect(mapGatewayModelDaily({ days: [{ day: "2026-12-15", provider: "zai", identity: "m1", model: unknown, unpricedZeroTokenRequests: 2, requests: 2 }] })[0]?.unpricedZeroTokenRequests).toBe(2);
    const sessions = mapGatewaySessions({
      sessions: [{
        sessionKey: "s1",
        provider: "zai",
        app: "a",
        identities: [{ identity: "m1", turns: 1, unpricedZeroTokenRequests: 2, firstTs: "2026-12-15T00:00:00.000Z", lastTs: "2026-12-15T00:00:00.000Z" }],
      }],
    });
    expect(sessions[0]?.unpricedZeroTokenRequests).toBe(2);
    expect(sessions[0]?.identities[0]?.unpricedZeroTokenRequests).toBe(2);
  });

  test("a Kimi model served by OpenCode Go uses the Moonshot price", () => {
    expect(per("opencode", "kimi-k3.1-pro", "inputTokens")).toBeCloseTo(2, 6);
    expect(per("opencode", "kimi-k3.1-pro", "outputTokens")).toBeCloseTo(10, 6);
  });

  test("the Kimi Code ID uses Moonshot's standard K3.1 Pro rates", () => {
    expect(per("kimi", "k3.1-pro", "inputTokens")).toBe(2);
    expect(per("kimi", "k3.1-pro", "outputTokens")).toBe(10);
    expect(per("kimi", "k3.1-pro", "cacheReadTokens")).toBe(0.2);
    expect(per("kimi", "k3.1-pro", "cacheWriteTokens")).toBe(2);
  });

  test("Kimi Code prices synthetic mixed usage at Moonshot's list rates", () => {
    // The synthetic tally has 100,000 input, 20,000 output, 500,000 cache-read and 10,000 cache-write tokens.
    // (100,000 × 2 + 20,000 × 10 + 500,000 × 0.2 + 10,000 × 2) / 1,000,000 = $0.52.
    expect(estimateCost("kimi", {
      model: "k3.1-pro",
      inputTokens: 100_000,
      outputTokens: 20_000,
      cacheReadTokens: 500_000,
      cacheWriteTokens: 10_000,
    })).toBeCloseTo(0.52, 10);
  });

  test.each([
    "kimi-k3",
    "kimi-k2.6",
    "qwen3.8-max",
    "deepseek-v4-pro",
    "grok-4.6",
    "gpt-5.6-luna",
    "longcat-2.0",
    "minimax-m3",
  ])("the OpenCode gateway uses vendor rates for %s", (model) => {
    const scale = (v: number | undefined) => (v === undefined ? undefined : v * 1_000);
    expect(per("opencode", model, "inputTokens")).toBe(scale(estimateChatModelTokenCost(model, 1_000, 0, 0, 0)));
    expect(per("opencode", model, "outputTokens")).toBe(scale(estimateChatModelTokenCost(model, 0, 1_000, 0, 0)));
    expect(per("opencode", model, "cacheReadTokens")).toBe(scale(estimateChatModelTokenCost(model, 0, 0, 1_000, 0)));
    expect(per("opencode", model, "cacheWriteTokens")).toBe(scale(estimateChatModelTokenCost(model, 0, 0, 0, 1_000)));
  });

  test.each([
    ["glm-5.2", 1.4, 4.4, 0.26],
    ["glm-5.3", 1.4, 4.4, 0.26],
    ["opencode-go/glm-5.2", 1.4, 4.4, 0.26],
    ["opencode-go/glm-5.3", 1.4, 4.4, 0.26],
    ["opencode-go/glm-5.3-flash", 0.15, 0.5, 0.03],
  ] as const)("OpenCode Go uses its published rates for %s", (model, input, output, cacheRead) => {
    expect(per("opencode", model, "inputTokens")).toBeCloseTo(input, 6);
    expect(per("opencode", model, "outputTokens")).toBeCloseTo(output, 6);
    expect(per("opencode", model, "cacheReadTokens")).toBeCloseTo(cacheRead, 6);
    expect(per("opencode", model, "cacheWriteTokens")).toBeCloseTo(input, 6);

    const warnings: string[] = [];
    const counts = { model, ...ONE_MILLION };
    expect(estimateCostWarn("opencode", counts, (line) => warnings.push(line))).toBeCloseTo(input, 6);
    expect(warnings).toEqual([]);
    expect(priceNullCostGroup({ ...counts, provider: "opencode", identity: "test", app: "test", requests: 1 }))
      .toEqual({ cost: input, unpriced: 0 });
  });

  test("free variants and stealth names retain their gateway prices", () => {
    expect(per("opencode", "opencode-go/glm-5.3-free", "inputTokens")).toBeCloseTo(1.4, 6);
    expect(per("opencode", "opencode-go/ox-alpha-free", "inputTokens")).toBeCloseTo(0.15, 6);
    const model = "opencode-go/longcat-2.0-free";
    const expected = estimateChatModelTokenCost(model, 1_000, 0, 0, 0);
    expect(per("opencode", model, "inputTokens")).toBe(expected === undefined ? undefined : expected * 1_000);
  });

  test("Qwen uses the Alibaba price and Grok uses the xAI price on any route", () => {
    expect(per("opencode", "qwen4-max", "inputTokens")).toBeCloseTo(1.5, 6);
    expect(per("opencode", "grok-4.7", "outputTokens")).toBeCloseTo(6, 6);
    expect(per("grok", "grok-4.3", "inputTokens")).toBeCloseTo(1.25, 6);
  });

  test("image models use the vendor image rates", () => {
    expect(per("gemini", "gemini-3.1-flash-image", "outputTokens")).toBeCloseTo(60, 6);
    expect(per("codex", "gpt-image-2", "inputTokens")).toBeCloseTo(8, 6);
    expect(per("codex", "gpt-image-2", "cacheReadTokens")).toBeCloseTo(2, 6);
    expect(per("codex", "gpt-image-2", "outputTokens")).toBeCloseTo(30, 6);
  });

  test.each([
    ["gpt-realtime-1.5", 32, 64, 0.4],
    ["gpt-realtime", 32, 64, 0.4],
    ["gpt-4o-realtime-preview", 40, 80, 2.5],
    ["gpt-4o-mini-realtime-preview", 10, 20, 0.3],
    ["gpt-4o-transcribe", 6, 10, 6],
    ["gpt-4o-mini-transcribe", 3, 5, 3],
    ["whisper-1", 6, 0, 6],
  ] as const)("OpenAI realtime and transcription model %s uses vendor list prices", (model, input, output, cacheRead) => {
    expect(per("codex", model, "inputTokens")).toBeCloseTo(input, 6);
    expect(per("codex", model, "outputTokens")).toBeCloseTo(output, 6);
    expect(per("codex", model, "cacheReadTokens")).toBeCloseTo(cacheRead, 6);
    const warnings: string[] = [];
    const counts = { model, ...ONE_MILLION };
    expect(estimateCostWarn("codex", counts, (line) => warnings.push(line))).toBeCloseTo(input, 6);
    expect(warnings).toEqual([]);
  });

  test("every vendor price row names its vendor, source and date", () => {
    expect(MODEL_PRICE_SOURCES.length).toBeGreaterThan(10);
    for (const row of MODEL_PRICE_SOURCES) {
      expect(row.vendor).not.toBe("");
      expect(row.source).not.toBe("");
      expect(row.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

describe("stored rows get the vendor price", () => {
  test("ratesFor returns the four rates of a priced model and nothing for an unknown model", async () => {
    const { ratesFor } = await import("../../src/gateway/cost-backfill-pg.ts");
    expect(ratesFor("grok", "grok-4.3")).toEqual([1.25 / 1e6, 2.5 / 1e6, 0.2 / 1e6, 1.25 / 1e6]);
    expect(ratesFor("grok", "grok-no-such-model")).toBeUndefined();
  });
});
