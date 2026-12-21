import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { estimateCost } from "../../src/gateway/usage.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import {
  MODEL_PRICE_SOURCES,
  estimateChatModelTokenCost,
  normaliseChatModelId,
  setFetchedChatPriceLookup,
} from "../../src/identities/model-pricing.ts";

describe("Anthropic 1-hour ephemeral cache write pricing", () => {
  test("prices 5m-only, 1h-only, mixed, and clamped 1h cache writes", () => {
    // claude-opus-4-6: in 5, out 25, cr 0.5, cw5m 6.25, cw1h 10 (2 * 5).
    expect(estimateChatModelTokenCost("claude-opus-4-6", 0, 0, 0, 100_000)).toBeCloseTo(0.625, 10);
    expect(estimateChatModelTokenCost("claude-opus-4-6", 0, 0, 0, 100_000, 0)).toBeCloseTo(0.625, 10);
    expect(estimateChatModelTokenCost("claude-opus-4-6", 0, 0, 0, 100_000, 100_000)).toBeCloseTo(1.0, 10);
    // Mixed: 60k at 5m (6.25) + 40k at 1h (10) = 0.375 + 0.4 = 0.775.
    expect(estimateChatModelTokenCost("claude-opus-4-6", 0, 0, 0, 100_000, 40_000)).toBeCloseTo(0.775, 10);
    // Clamped when cacheWrite1hTokens > cacheWriteTokens.
    expect(estimateChatModelTokenCost("claude-opus-4-6", 0, 0, 0, 100_000, 250_000)).toBeCloseTo(1.0, 10);
  });

  test("ignores cacheWrite1hTokens on non-Anthropic models", () => {
    expect(estimateChatModelTokenCost("gpt-5.4", 0, 0, 0, 100_000, 100_000)).toBeCloseTo(0.25, 10);
    expect(estimateChatModelTokenCost("kimi-k3.1-pro", 0, 0, 0, 100_000, 100_000)).toBeCloseTo(0.2, 10);
  });
});

describe("OpenAI long-context (>272k) prompt tier pricing", () => {
  afterEach(() => {
    setFetchedChatPriceLookup(undefined);
  });

  test("applies standard rates at 272,000 prompt tokens and long-context multipliers at 272,001", () => {
    // gpt-5.4 base: [2.5, 15, 0.25, 2.5].
    // At exactly 272,000 prompt tokens (100k in + 172k cacheRead): standard tier.
    const atLimit = estimateChatModelTokenCost("gpt-5.4", 100_000, 10_000, 172_000, 0);
    expect(atLimit).toBeCloseTo((100_000 * 2.5 + 10_000 * 15 + 172_000 * 0.25) / 1e6, 10);

    // At 272,001 prompt tokens: [in*2, out*1.5, cr*2, cw*2] = [5, 22.5, 0.5, 5].
    const overLimit = estimateChatModelTokenCost("gpt-5.4", 100_001, 10_000, 172_000, 0);
    expect(overLimit).toBeCloseTo((100_001 * 5 + 10_000 * 22.5 + 172_000 * 0.5) / 1e6, 10);
  });

  test("applies >272k tier to fetched GPT-6 long-context models and gpt-reserve alias", () => {
    setFetchedChatPriceLookup((id) => {
      if (id === "gpt-6.2-sol") return { usdPer1mInput: 4, usdPer1mOutput: 20, usdPer1mCacheRead: 0.4, usdPer1mCacheWrite: 4 };
      if (id === "gpt-6.3-astra") return { usdPer1mInput: 10, usdPer1mOutput: 50, usdPer1mCacheRead: 1, usdPer1mCacheWrite: 10 };
      return undefined;
    });
    expect(estimateChatModelTokenCost("gpt-6.2-sol", 300_000, 10_000, 0, 0)).toBeCloseTo((300_000 * 8 + 10_000 * 30) / 1e6, 10);
    expect(estimateChatModelTokenCost("gpt-6.3-astra", 200_000, 5_000, 100_000, 0)).toBeCloseTo((200_000 * 20 + 5_000 * 75 + 100_000 * 2) / 1e6, 10);
    // gpt-reserve -> gpt-5.6-sol ([4, 20, 0.4, 5]), over 272k -> [8, 30, 0.8, 10].
    expect(estimateChatModelTokenCost("gpt-reserve", 280_000, 1_000, 0, 0)).toBeCloseTo((280_000 * 8 + 1_000 * 30) / 1e6, 10);
  });

  test("does not apply >272k tier to non-listed OpenAI models such as gpt-5.4-mini", () => {
    // gpt-5.4-mini base: [0.75, 4.5, 0.075, 0.75].
    expect(estimateChatModelTokenCost("gpt-5.4-mini", 300_000, 10_000, 0, 0)).toBeCloseTo((300_000 * 0.75 + 10_000 * 4.5) / 1e6, 10);
  });
});

describe("claude-haiku-5-5 long-context (>100k) tier pricing", () => {
  test("switches to [0.5, 2.5, 0.05, 0.625] above 100,000 prompt tokens and scales 1h cache writes", () => {
    // At exactly 100,000 prompt tokens: base [0.1, 0.5, 0.01, 0.125].
    expect(estimateChatModelTokenCost("claude-haiku-5-5", 100_000, 10_000, 0, 0)).toBeCloseTo((100_000 * 0.1 + 10_000 * 0.5) / 1e6, 10);
    // At 100,001 prompt tokens: [0.5, 2.5, 0.05, 0.625].
    expect(estimateChatModelTokenCost("claude-haiku-5-5", 50_001, 10_000, 30_000, 20_000)).toBeCloseTo(
      (50_001 * 0.5 + 10_000 * 2.5 + 30_000 * 0.05 + 20_000 * 0.625) / 1e6,
      10,
    );
    // With 1h cache writes above 100k: 1h rate is 2 * 0.5 = 1.0.
    expect(estimateChatModelTokenCost("claude-haiku-5-5", 50_001, 0, 30_000, 20_000, 20_000)).toBeCloseTo(
      (50_001 * 0.5 + 30_000 * 0.05 + 20_000 * 1.0) / 1e6,
      10,
    );
  });
});

describe("xAI Grok long-context (>=200k) prompt tier pricing", () => {
  test.each([
    ["grok-4.3", 1.25, 2.5, 0.2],
    ["grok-4.5", 2, 6, 0.3],
    ["grok-4.6", 2, 6, 0.5],
    ["grok-4.7", 2, 6, 0.5],
    ["grok-4.5-build", 2, 6, 0.3],
    ["grok-4.6-build", 2, 6, 0.5],
    ["grok-4.7-build", 2, 6, 0.5],
    ["grok-4.7-build-fast", 2, 6, 0.5],
    ["grok-build-latest", 2, 6, 0.3],
  ] as const)("%s doubles all token rates at >= 200,000 prompt tokens (including cached input)", (model, inp, out, cr) => {
    // 199,999 prompt tokens (100k uncached + 99,999 cached): standard tier.
    expect(estimateChatModelTokenCost(model, 100_000, 10_000, 99_999, 0)).toBeCloseTo(
      (100_000 * inp + 10_000 * out + 99_999 * cr) / 1e6,
      10,
    );
    // 200,000 prompt tokens (100k uncached + 100k cached): 2x tier.
    expect(estimateChatModelTokenCost(model, 100_000, 10_000, 100_000, 0)).toBeCloseTo(
      (100_000 * (inp * 2) + 10_000 * (out * 2) + 100_000 * (cr * 2)) / 1e6,
      10,
    );
  });
});

describe("Kimi Highspeed and verified vendor aliases", () => {
  test("prices kimi-k3.1-pro-highspeed and k3.1-pro-highspeed at [4, 20, 0.2, 4]", () => {
    for (const id of ["kimi-k3.1-pro-highspeed", "k3.1-pro-highspeed"]) {
      expect(estimateCost("kimi", {
        model: id,
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 10_000,
      })).toBeCloseTo((100_000 * 4 + 20_000 * 20 + 500_000 * 0.2 + 10_000 * 4) / 1e6, 10);
    }
  });

  test.each(["k3", "k3-256k", "k3-high", "k3-low"])("aliases %s to kimi-k3", (alias) => {
    expect(normaliseChatModelId(alias)).toBe("kimi-k3");
    expect(estimateCost("kimi", { model: alias, inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 }))
      .toBeCloseTo((100_000 * 3 + 10_000 * 15) / 1e6, 10);
  });

  test("aliases glm-5.3-highspeed to glm-5.3", () => {
    expect(normaliseChatModelId("glm-5.3-highspeed")).toBe("glm-5.3");
    expect(estimateCost("zai", { model: "glm-5.3-highspeed", inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 }))
      .toBeCloseTo((100_000 * 1.4 + 10_000 * 4.4) / 1e6, 10);
  });

  test("strips -xhigh suffix on gemini-4-* models", () => {
    expect(normaliseChatModelId("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
    expect(normaliseChatModelId("gemini-4-argon-xhigh")).toBe("gemini-4-argon");
    expect(estimateCost("gemini", { model: "gemini-4-neon-xhigh", inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }))
      .toBeCloseTo(0.3, 10);
  });
});

describe("gateway usage persistence for cache_write_1h_tokens", () => {
  test("MemoryGatewayStore preserves cacheWrite1hTokens and uses it when pricing null-cost rows", async () => {
    const store = new MemoryGatewayStore();
    await store.appendUsage([{
      ts: "2026-12-16T00:00:00.000Z",
      app: "test-claude",
      provider: "claude",
      identity: "acct-1",
      model: "claude-opus-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 100_000,
      cacheWrite1hTokens: 100_000,
      status: "ok",
      httpStatus: 200,
      latencyMs: 50,
      streamed: true,
    }]);
    const rows = await store.usageByIdentity(new Date("2026-12-15T00:00:00.000Z"));
    expect(rows).toHaveLength(1);
    // 100k 1h cache write on claude-opus-4-6 = $1.00 (2 * $5/1M), not $0.625.
    expect(rows[0]!.estCostUsd).toBeCloseTo(1.0, 10);
  });

  test("migration 0084 adds cache_write_1h_tokens column with BIGINT NOT NULL DEFAULT 0", () => {
    const sql = readFileSync(new URL("../../src/gateway/migrations/0084_usage_cache_write_1h.sql", import.meta.url), "utf8");
    expect(sql).toContain("ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS cache_write_1h_tokens BIGINT NOT NULL DEFAULT 0;");
  });
});

describe("Claude 5.6 pricing and source attribution", () => {
  test("prices claude-opus-5-6 and claude-sonnet-5-6 accurately and lists Anthropic as vendor", () => {
    expect(estimateChatModelTokenCost("claude-opus-5-6", 100_000, 10_000, 50_000, 20_000)).toBeCloseTo(
      (100_000 * 4 + 10_000 * 20 + 50_000 * 0.4 + 20_000 * 5) / 1e6,
      10,
    );
    expect(estimateChatModelTokenCost("claude-sonnet-5-6", 100_000, 10_000, 50_000, 20_000)).toBeCloseTo(
      (100_000 * 2 + 10_000 * 10 + 50_000 * 0.2 + 20_000 * 2.5) / 1e6,
      10,
    );
    const opusSource = MODEL_PRICE_SOURCES.find((s) => s.model === "claude-opus-5-6");
    const sonnetSource = MODEL_PRICE_SOURCES.find((s) => s.model === "claude-sonnet-5-6");
    expect(opusSource).toEqual({ model: "claude-opus-5-6", vendor: "Anthropic", source: "https://www.anthropic.com/pricing", checked: "2026-12-22" });
    expect(sonnetSource).toEqual({ model: "claude-sonnet-5-6", vendor: "Anthropic", source: "https://www.anthropic.com/pricing", checked: "2026-12-22" });
  });
});
