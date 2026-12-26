import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateChatModelTokenCost, normaliseChatModelId, setFetchedChatPriceLookup } from "../../src/identities/model-pricing.ts";
import {
  ModelPriceSource,
  mergeDynamicPrices,
  parseLitellmBedrockPrices,
  parseLitellmPrices,
  parseModelsDevPrices,
  parseOpencodeGoPrices,
  REFRESH_INTERVAL_MS,
} from "../../src/identities/model-price-source.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import type { UsageRow } from "../../src/gateway/types.ts";
import { estimateCostWarn } from "../../src/gateway/usage.ts";

const FIXTURE = {
  sample_spec: { mode: "chat" },
  "claude-opus-5-5": { input_cost_per_token: 4e-6, output_cost_per_token: 2e-5, cache_read_input_token_cost: 2e-7, cache_creation_input_token_cost: 5e-6, litellm_provider: "anthropic", mode: "chat" },
  "claude-opus-5-5-20261101": { input_cost_per_token: 9e-6, output_cost_per_token: 9e-5, litellm_provider: "anthropic", mode: "chat" },
  "vertex_ai/claude-sonnet-5-5": { input_cost_per_token: 9, output_cost_per_token: 9, mode: "chat" },
  "anthropic/claude-haiku-5-5": { input_cost_per_token: 1e-7, output_cost_per_token: 5e-7, cache_read_input_token_cost: 1e-8, litellm_provider: "anthropic", mode: "chat" },
  "text-embedding-3": { input_cost_per_token: 1e-7, mode: "embedding" },
};

const dir = (): string => mkdtempSync(join(tmpdir(), "ais-prices-"));
const okFetch = (doc: unknown, calls?: { n: number }): typeof fetch =>
  (async () => {
    if (calls) calls.n += 1;
    return new Response(JSON.stringify(doc), { status: 200 });
  }) as unknown as typeof fetch;

afterEach(() => setFetchedChatPriceLookup(undefined));

describe("parseLitellmPrices", () => {
  test("keeps first-party chat entries per million and drops other providers and modes", () => {
    const p = parseLitellmPrices(FIXTURE);
    expect(p["claude-opus-5-5"]).toEqual([4, 20, 0.2, 5]);
    expect(p["claude-haiku-5-5"]).toEqual([0.1, 0.5, 0.01, 0.1]);
    expect(p["claude-sonnet-5-5"]).toBeUndefined();
    expect(p["text-embedding-3"]).toBeUndefined();
  });

  test("strips gemini/ prefix and lets bare keys win over prefixed keys", () => {
    const p = parseLitellmPrices({
      "gemini/gemini-2.5-pro": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 2e-7, mode: "chat" },
      "gemini-2.5-pro": { input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-7, mode: "chat" },
      "gemini/gemini-2.5-flash": { input_cost_per_token: 3e-7, output_cost_per_token: 2.5e-6, cache_read_input_token_cost: 3e-8, mode: "chat" },
      "vertex_ai/gemini-2.5-flash-lite": { input_cost_per_token: 1e-7, output_cost_per_token: 4e-7, mode: "chat" },
    });
    expect(p["gemini-2.5-pro"]).toEqual([1.25, 10, 0.125, 1.25]);
    expect(p["gemini-2.5-flash"]).toEqual([0.3, 2.5, 0.03, 0.3]);
    expect(p["gemini-2.5-flash-lite"]).toBeUndefined();
  });

  test("follows LiteLLM alias_of chains, guards cycles, and accepts first-party vendor prefixes", () => {
    const p = parseLitellmPrices({
      "gemini/gemini-4-helium": { alias_of: "gemini/gemini-helium" },
      "gemini/gemini-helium": { input_cost_per_token: 1.5e-6, output_cost_per_token: 7.5e-6, cache_read_input_token_cost: 7.5e-8, mode: "chat" },
      "gemini/loop-a": { alias_of: "gemini/loop-b" },
      "gemini/loop-b": { alias_of: "gemini/loop-a" },
      "xai/grok-4.7": { input_cost_per_token: 2e-6, output_cost_per_token: 6e-6, cache_read_input_token_cost: 5e-7, mode: "chat" },
      "moonshot/kimi-k2.7-code": { input_cost_per_token: 9.5e-7, output_cost_per_token: 4e-6, cache_read_input_token_cost: 1.9e-7, mode: "chat" },
      "zai/glm-5.4": { input_cost_per_token: 1.4e-6, output_cost_per_token: 4.4e-6, cache_read_input_token_cost: 2.6e-7, cache_creation_input_token_cost: 0, mode: "chat" },
      "dashscope/qwen4-max": { input_cost_per_token: 1.5e-6, output_cost_per_token: 4.5e-6, cache_read_input_token_cost: 7.5e-8, cache_creation_input_token_cost: 1.875e-6, mode: "chat" },
      "deepseek/deepseek-v4-flash": { input_cost_per_token: 3e-7, output_cost_per_token: 1.2e-6, cache_read_input_token_cost: 6e-9, mode: "chat" },
      "reseller/grok-4.7": { input_cost_per_token: 99e-6, output_cost_per_token: 99e-6, mode: "chat" },
      "gpt-image-2": { mode: "image_generation", input_cost_per_token: 5e-6, input_cost_per_image_token: 8e-6, output_cost_per_image_token: 3e-5, cache_read_input_token_cost: 2e-6 },
    });
    expect(p["gemini-4-helium"]).toEqual([1.5, 7.5, 0.075, 1.5]);
    expect(p["gemini-helium"]).toEqual([1.5, 7.5, 0.075, 1.5]);
    expect(p["loop-a"]).toBeUndefined();
    expect(p["grok-4.7"]).toEqual([2, 6, 0.5, 2]);
    expect(p["kimi-k2.7-code"]).toEqual([0.95, 4, 0.19, 0.95]);
    expect(p["glm-5.4"]).toEqual([1.4, 4.4, 0.26, 1.4]);
    expect(p["qwen4-max"]).toEqual([1.5, 4.5, 0.075, 1.875]);
    expect(p["deepseek-v4-flash"]).toEqual([0.3, 1.2, 0.006, 0.3]);
    expect(p["gpt-image-2"]).toEqual([8, 30, 2, 8]);
  });

  test("extracts Bedrock regional entries preserving region prefixes", () => {
    const b = parseLitellmBedrockPrices({
      "global.amazon.ergo-1.0": { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6, cache_read_input_token_cost: 3e-8, cache_creation_input_token_cost: 1.25e-6, mode: "chat" },
      "us.amazon.ergo-1.0": { input_cost_per_token: 1.1e-6, output_cost_per_token: 3.3e-6, cache_read_input_token_cost: 3.3e-8, cache_creation_input_token_cost: 1.375e-6, mode: "chat" },
      "bedrock/openai.gpt-6-astra": { input_cost_per_token: 1.1e-5, output_cost_per_token: 5.5e-5, mode: "chat" },
      "openai/gpt-6-astra": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5, mode: "chat" },
    });
    expect(b["global.amazon.ergo-1.0"]).toEqual([1, 3, 0.03, 1.25]);
    expect(b["us.amazon.ergo-1.0"]).toEqual([1.1, 3.3, 0.033, 1.375]);
    expect(b["openai.gpt-6-astra"]).toEqual([11, 55, 11, 11]);
    expect(b["gpt-6-astra"]).toBeUndefined();
  });
});

describe("dynamic multi-source parsers and merge priority", () => {
  test("parses models.dev first-party, bedrock, and opencode-go catalogs", () => {
    const parsed = parseModelsDevPrices({
      anthropic: { models: { "claude-opus-5-6": { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } } } },
      moonshotai: { models: { "kimi-k2.7-code": { cost: { input: 0.95, output: 4, cache_read: 0.19 } } } },
      "amazon-bedrock": { models: { "us.amazon.nova-lite-v1:0": { cost: { input: 0.06, output: 0.24, cache_read: 0.015, cache_write: 0 } } } },
      "opencode-go": { models: { "minimax-m4": { cost: { input: 0.8, output: 3.1, cache_read: 0.05 } } } },
      "noisy-reseller": { models: { "claude-opus-5-6": { cost: { input: 99, output: 99 } } } },
    });
    expect(parsed.chat["claude-opus-5-6"]).toEqual([4, 20, 0.2, 5]);
    expect(parsed.chat["kimi-k2.7-code"]).toEqual([0.95, 4, 0.19, 0.95]);
    expect(parsed.bedrock["us.amazon.nova-lite-v1:0"]).toEqual([0.06, 0.24, 0.015, 0.06]);
    expect(parsed.opencode["minimax-m4"]).toEqual([0.8, 3.1, 0.05, 0.8]);
  });

  test("parses OpenCode Go live model list including nested cache.write tiers", () => {
    const parsed = parseOpencodeGoPrices({
      data: [
        { id: "kimi-k3.2-flash", type: "chat", cost: { text: { input: { price: 0.3, cache: { read: 0.006, write: 0.3 } }, output: { price: 1.2 } } } },
        { id: "qwen4-max", type: "chat", cost: { text: { input: { price: 1.5, cache: { read: 0.075, write: { "5m": 1.875, "1h": 3 } } }, output: { price: 4.5 } } } },
        { id: "text-embedding-3-small", type: "embedding", cost: { text: { input: { price: 0.02 }, output: { price: 0 } } } },
      ],
    });
    expect(parsed["kimi-k3.2-flash"]).toEqual([0.3, 1.2, 0.006, 0.3]);
    expect(parsed["qwen4-max"]).toEqual([1.5, 4.5, 0.075, 1.875]);
    expect(parsed["text-embedding-3-small"]).toBeUndefined();
  });

  test("merges with priority litellm > models-dev > opencode-go and lets non-zero beat $0 placeholders", () => {
    const merged = mergeDynamicPrices({
      litellm: {
        "shared-model": [1, 2, 0.1, 1],
        "zero-placeholder": [0, 0, 0, 0],
      },
      modelsDev: {
        chat: {
          "shared-model": [9, 9, 9, 9],
          "modelsdev-only": [2, 8, 0.2, 2],
        },
        bedrock: {},
        opencode: {},
      },
      opencodeGo: {
        "zero-placeholder": [0.3, 1.2, 0.006, 0.3],
        "go-only": [0.1, 0.5, 0.01, 0.1],
      },
    });
    expect(merged.prices["shared-model"]).toEqual([1, 2, 0.1, 1]);
    expect(merged.sources["shared-model"]).toBe("litellm");
    expect(merged.prices["modelsdev-only"]).toEqual([2, 8, 0.2, 2]);
    expect(merged.sources["modelsdev-only"]).toBe("models-dev");
    expect(merged.prices["zero-placeholder"]).toEqual([0.3, 1.2, 0.006, 0.3]);
    expect(merged.sources["zero-placeholder"]).toBe("opencode-go");
    expect(merged.prices["go-only"]).toEqual([0.1, 0.5, 0.01, 0.1]);
    expect(merged.sources["go-only"]).toBe("opencode-go");
  });

  test("normalises chained Gemini tier/thinking/control suffixes when base exists", () => {
    setFetchedChatPriceLookup((id) =>
      id === "gemini-helium"
        ? { usdPer1mInput: 1.5, usdPer1mOutput: 7.5, usdPer1mCacheRead: 0.075, usdPer1mCacheWrite: 1.5 }
        : undefined
    );
    expect(normaliseChatModelId("gemini-helium-tiered-high")).toBe("gemini-helium");
    expect(normaliseChatModelId("gemini-4-neon-control")).toBe("gemini-4-neon");
    expect(normaliseChatModelId("gemini-4-hydrogen-tiered-high")).toBe("gemini-4-hydrogen");
  });
});

describe("Gemini model normalisation and fallback pricing", () => {
  test("normalises Code Assist, Antigravity and effort-suffixed Gemini model ids", () => {
    expect(normaliseChatModelId("gemini-4-hydrogen-sonar")).toBe("gemini-4-hydrogen");
    expect(normaliseChatModelId("gemini-pro-orchestrator-neon")).toBe("gemini-4-neon");
    expect(normaliseChatModelId("gemini-4-neon-medium")).toBe("gemini-4-neon");
    expect(normaliseChatModelId("gemini/gemini-4-argon-high")).toBe("gemini-4-argon");
    expect(normaliseChatModelId("gemini-4-hydrogen-sonar-low")).toBe("gemini-4-hydrogen");
    expect(normaliseChatModelId("gemini-unknown-medium")).toBe("gemini-unknown-medium");
  });

  test("strips Gemini effort suffixes when the unsuffixed model exists in fetched prices", () => {
    setFetchedChatPriceLookup((id) => (id === "gemini-2.5-pro" ? { usdPer1mInput: 1.25, usdPer1mOutput: 10, usdPer1mCacheRead: 0.125, usdPer1mCacheWrite: 1.25 } : undefined));
    expect(normaliseChatModelId("gemini-2.5-pro-high")).toBe("gemini-2.5-pro");
    expect(estimateChatModelTokenCost("gemini-2.5-pro-high", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(11.375, 6);
  });

  test("prices Gemini fallback models and variants at expected list rates", () => {
    expect(estimateChatModelTokenCost("gemini-4-neon", 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBeCloseTo(21.15, 6);
    expect(estimateChatModelTokenCost("gemini-pro-orchestrator-neon", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(18.15, 6);
    expect(estimateChatModelTokenCost("gemini-4-neon-medium", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(18.15, 6);
    expect(estimateChatModelTokenCost("gemini-4-hydrogen-sonar", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(9.075, 6);
    expect(estimateChatModelTokenCost("gemini-4-argon", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(24.2, 6);
    expect(estimateChatModelTokenCost("gemini-4-carbon", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(24.2, 6);
    expect(estimateChatModelTokenCost("gemini-3.8-flash", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(4.575, 6);
  });
});

describe("ModelPriceSource", () => {
  test("fetched price wins over the hand table, and falls back when absent", async () => {
    const src = new ModelPriceSource({ fetch: okFetch(FIXTURE), cachePath: join(dir(), "p.json"), now: () => 1_700_000_000_000 });
    expect(src.lookup("claude-opus-5-5")).toBeUndefined(); // never blocks: list not loaded yet
    await src.idle();
    setFetchedChatPriceLookup((id) => src.lookup(id));
    // dated snapshot maps to base; fixture says 4/20, not the dated 9/90 entry
    expect(estimateChatModelTokenCost("claude-opus-5-5-20261101", 1_000_000, 1_000_000, 0, 0)).toBeCloseTo(24, 6);
    // not in fetched list: hand table
    expect(estimateChatModelTokenCost("claude-sonnet-4-6", 1_000_000, 0, 0, 0)).toBeCloseTo(3, 6);
    expect(estimateChatModelTokenCost("claude-nope-9", 1, 1, 0, 0)).toBeUndefined();
  });

  test("keeps the stale cache when a refresh fails", async () => {
    const path = join(dir(), "p.json");
    const logs: string[] = [];
    let t = 1_700_000_000_000;
    const first = new ModelPriceSource({ fetch: okFetch(FIXTURE), cachePath: path, now: () => t });
    first.lookup("x");
    await first.idle();
    expect(existsSync(path)).toBe(true);
    t += REFRESH_INTERVAL_MS + 1;
    const failing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const second = new ModelPriceSource({ fetch: failing, cachePath: path, now: () => t, log: (l) => logs.push(l) });
    expect(second.lookup("claude-opus-5-5")?.usdPer1mInput).toBe(4); // cache served at once
    await second.idle();
    expect(second.lookup("claude-opus-5-5")?.usdPer1mOutput).toBe(20);
    expect(logs.join("")).toContain("model_prices_refresh_failed");
    expect(JSON.parse(readFileSync(path, "utf8")).prices["claude-opus-5-5"]).toBeDefined();
  });

  test("refreshes at most once a day", async () => {
    const calls = { n: 0 };
    const path = join(dir(), "p.json");
    let t = 1_700_000_000_000;
    const a = new ModelPriceSource({ fetch: okFetch(FIXTURE, calls), cachePath: path, now: () => t });
    a.lookup("x");
    await a.idle();
    expect(calls.n).toBe(3);
    t += 3_600_000;
    a.lookup("x");
    const b = new ModelPriceSource({ fetch: okFetch(FIXTURE, calls), cachePath: path, now: () => t });
    b.lookup("x");
    await Promise.all([a.idle(), b.idle()]);
    expect(calls.n).toBe(3);
    t += REFRESH_INTERVAL_MS;
    a.lookup("x");
    await a.idle();
    expect(calls.n).toBe(6);
  });

  test("a corrupt cache and a failing fetch leave lookups empty without throwing", async () => {
    const path = join(dir(), "p.json");
    writeFileSync(path, "{nope");
    const failing = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const src = new ModelPriceSource({ fetch: failing, cachePath: path, log: () => {} });
    expect(src.lookup("claude-opus-5-5")).toBeUndefined();
    await src.idle();
  });
});

describe("background flag", () => {
  test("preload reads the cache with no fetch; refresh starts only once enabled", async () => {
    const path = join(dir(), "p.json");
    const seed = new ModelPriceSource({ fetch: okFetch(FIXTURE), cachePath: path, now: () => 1_700_000_000_000 });
    seed.lookup("x");
    await seed.idle();
    const calls = { n: 0 };
    const cli = new ModelPriceSource({ fetch: okFetch(FIXTURE, calls), cachePath: path, now: () => 1_700_000_000_000 + 3 * REFRESH_INTERVAL_MS, background: false });
    cli.preload();
    expect(cli.lookup("claude-opus-5-5")?.usdPer1mOutput).toBe(20);
    await cli.idle();
    expect(calls.n).toBe(0);
    cli.enableBackgroundRefresh();
    await cli.idle();
    expect(calls.n).toBe(3);
  });
});

describe("read-time pricing and warnings", () => {
  test("NULL-cost rows are priced from tokens and model at read time", async () => {
    setFetchedChatPriceLookup((id) => (id === "claude-opus-5-5" ? { usdPer1mInput: 4, usdPer1mOutput: 20, usdPer1mCacheRead: 0.2, usdPer1mCacheWrite: 5 } : undefined));
    const s = new MemoryGatewayStore();
    const rows: UsageRow[] = [];
    const base = { ts: "2026-11-02T01:00:00.000Z", app: "a", provider: "claude" as const, identity: "i", cacheReadTokens: 0, cacheWriteTokens: 0, status: "ok", httpStatus: 200, latencyMs: 1, streamed: false };
    rows.push({ ...base, model: "claude-opus-5-5", inputTokens: 1_000_000, outputTokens: 1_000_000 });
    rows.push({ ...base, model: "claude-opus-4-7", inputTokens: 1_000_000, outputTokens: 0, estCostUsd: 5 });
    rows.push({ ...base, model: "mystery-1", inputTokens: 10, outputTokens: 0 });
    await s.appendUsage(rows);
    const [row] = await s.usageByIdentity(new Date("2026-11-01T00:00:00.000Z"));
    expect(row!.estCostUsd).toBeCloseTo(29, 6);
    expect(row!.unpricedRequests).toBe(1);
  });

  test("unknown model warns once per model", () => {
    const lines: string[] = [];
    const c = { model: "never-heard-of-it", inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(estimateCostWarn("claude", c, (l) => lines.push(l))).toBeUndefined();
    estimateCostWarn("claude", c, (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "unpriced_model", provider: "claude", model: "never-heard-of-it" });
    const other = { ...c, model: "other-unknown" };
    estimateCostWarn("claude", other, (l) => lines.push(l));
    expect(lines).toHaveLength(2);
  });
});
