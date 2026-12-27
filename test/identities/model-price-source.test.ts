import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  estimateBedrockTokenCost,
  estimateChatModelTokenCost,
  estimateDetailedModelTokenCost,
  normaliseChatModelId,
  setFetchedBedrockPriceLookup,
  setFetchedChatPriceLookup,
  setFetchedOpencodePriceLookup,
} from "../../src/identities/model-pricing.ts";
import {
  ModelPriceSource,
  fetchMergedDynamicPrices,
  mergeDynamicPrices,
  parseLitellmBedrockPrices,
  parseLitellmPrices,
  parseModelsDevPrices,
  parseOpencodeGoPrices,
  REFRESH_INTERVAL_MS,
  RETRY_INTERVAL_MS,
} from "../../src/identities/model-price-source.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import type { UsageRow } from "../../src/gateway/types.ts";
import { estimateCost, estimateCostWarn } from "../../src/gateway/usage.ts";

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

afterEach(() => {
  setFetchedChatPriceLookup(undefined);
  setFetchedBedrockPriceLookup(undefined);
  setFetchedOpencodePriceLookup(undefined);
});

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
    expect(merged.prices["zero-placeholder"]).toBeUndefined();
    expect(merged.opencodePrices["zero-placeholder"]).toEqual([0.3, 1.2, 0.006, 0.3]);
    expect(merged.opencodeSources["zero-placeholder"]).toBe("opencode-go");
    expect(merged.prices["go-only"]).toBeUndefined();
    expect(merged.opencodePrices["go-only"]).toEqual([0.1, 0.5, 0.01, 0.1]);
    expect(merged.opencodeSources["go-only"]).toBe("opencode-go");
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
    // exact dated snapshot matches its own entry (9/90); undated snapshot maps to base (4/20)
    expect(estimateChatModelTokenCost("claude-opus-5-5-20261101", 1_000_000, 1_000_000, 0, 0)).toBeCloseTo(99, 6);
    expect(estimateChatModelTokenCost("claude-opus-5-5-20261201", 1_000_000, 1_000_000, 0, 0)).toBeCloseTo(24, 6);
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
    const allOk = (async (input: Parameters<typeof fetch>[0]) => {
      calls.n += 1;
      const url = String(input);
      if (url.includes("models.dev")) {
        return Response.json({ openai: { models: { "md-ok": { cost: { input: 2, output: 8 } } } } });
      }
      if (url.includes("opencode")) {
        return Response.json({ data: [{ id: "go-ok", type: "chat", cost: { text: { input: { price: 0.4 }, output: { price: 1.6 } } } }] });
      }
      return Response.json(FIXTURE);
    }) as typeof fetch;
    const a = new ModelPriceSource({ fetch: allOk, cachePath: path, now: () => t });
    a.lookup("x");
    await a.idle();
    expect(calls.n).toBe(3);
    t += 3_600_000;
    a.lookup("x");
    const b = new ModelPriceSource({ fetch: allOk, cachePath: path, now: () => t });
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

describe("security review #1 fixes (mo-wmra4j)", () => {
  test("OpenCode uses vendor list price and long-context tiers before OpenCode Go rates", () => {
    // OpenCode Go returns cheaper/different rates than vendor list price.
    setFetchedOpencodePriceLookup((id) => {
      if (id === "deepseek-v4.1-flash") return { usdPer1mInput: 0.05, usdPer1mOutput: 0.1, usdPer1mCacheRead: 0.001, usdPer1mCacheWrite: 0.05 };
      if (id === "gpt-5.6-luna") return { usdPer1mInput: 0.01, usdPer1mOutput: 0.02, usdPer1mCacheRead: 0.001, usdPer1mCacheWrite: 0.01 };
      if (id === "synth-go-only") return { usdPer1mInput: 0.12, usdPer1mOutput: 0.48, usdPer1mCacheRead: 0.01, usdPer1mCacheWrite: 0.12 };
      return undefined;
    });
    // deepseek-v4.1-flash is in VENDOR_CHAT_PRICES: 0.3 / 1.2 / 0.006 / 0.3.
    const ds = estimateCost("opencode", { model: "deepseek-v4.1-flash", inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(ds).toBeCloseTo(1.5, 6);
    // gpt-5.6-luna at 300k prompt crosses 272k OpenAI long-context tier (2x input, 1.5x output).
    const lunaLong = estimateCost("opencode", { model: "gpt-5.6-luna", inputTokens: 300_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(lunaLong).toBeCloseTo((300_000 * 0.4 + 100_000 * 1.8) / 1_000_000, 6);
    // Go-only model still falls back to OpenCode Go live catalog.
    const goOnly = estimateCost("opencode", { model: "synth-go-only", inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(goOnly).toBeCloseTo(0.6, 6);
    // Direct opencode-go call returns vendor list price first (never undefined/$0 or Go plan price).
    expect(estimateDetailedModelTokenCost("opencode-go", "deepseek-v4.1-flash", 1_000_000, 0, 0, 0)).toBeCloseTo(0.3, 6);
    expect(estimateDetailedModelTokenCost("opencode-go", "gpt-5.6-luna", 300_000, 100_000, 0, 0))
      .toBeCloseTo((300_000 * 0.4 + 100_000 * 1.8) / 1_000_000, 6);
    // Offline Go-only models (e.g. mimo-v2-pro / mimo-v2-omni) price identically on opencode-go.
    expect(estimateDetailedModelTokenCost("opencode-go", "mimo-v2-pro", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(4.2, 6);
    expect(estimateDetailedModelTokenCost("opencode-go", "mimo-v2-omni", 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(2.48, 6);
    // Gateway `opencode` ledger keeps non-glm offline Go rows undefined when absent from vendor & live Go catalogs.
    expect(estimateDetailedModelTokenCost("opencode", "mimo-v2-pro", 1_000_000, 1_000_000, 1_000_000, 0)).toBeUndefined();
  });

  test("drops $0 placeholder tuples from models.dev, opencode-go, litellm, and bedrock", () => {
    const md = parseModelsDevPrices({
      openai: { models: { "iceman-contributor-free": { cost: { input: 0, output: 0 } }, "beam-contributor": { cost: { input: 0, output: 0 } } } },
      "opencode-go": { models: { "crouton-alpha-free": { cost: { input: 0, output: 0 } }, "cat-jam-free": { cost: { input: 0, output: 0 } } } },
      "amazon-bedrock": { models: { "us.amazon.free-placeholder": { cost: { input: 0, output: 0 } } } },
    });
    expect(md.chat["iceman-contributor-free"]).toBeUndefined();
    expect(md.chat["beam-contributor"]).toBeUndefined();
    expect(md.opencode["crouton-alpha-free"]).toBeUndefined();
    expect(md.opencode["cat-jam-free"]).toBeUndefined();
    expect(md.bedrock["us.amazon.free-placeholder"]).toBeUndefined();

    const go = parseOpencodeGoPrices({
      data: [{ id: "longcat-2.5-free", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }],
    });
    expect(go["longcat-2.5-free"]).toBeUndefined();

    const ll = parseLitellmPrices({
      "free-placeholder": { input_cost_per_token: 0, output_cost_per_token: 0, mode: "chat" },
    });
    expect(ll["free-placeholder"]).toBeUndefined();

    const merged = mergeDynamicPrices({
      litellm: { "zero-only": [0, 0, 0, 0] },
      litellmBedrock: { "us.amazon.zero": [0, 0, 0, 0] },
      opencodeGo: { "zero-go": [0, 0, 0, 0] },
    });
    expect(merged.prices["zero-only"]).toBeUndefined();
    expect(merged.bedrockPrices["us.amazon.zero"]).toBeUndefined();
    expect(merged.opencodePrices["zero-go"]).toBeUndefined();
    expect(merged.bedrockSources).toEqual({});
    expect(merged.opencodeSources).toEqual({});

    // Bedrock lookup must return undefined (never 0) for unknown/zero models.
    expect(estimateBedrockTokenCost("us.amazon.free-placeholder", 1000, 1000, 0, 0)).toBeUndefined();
  });

  test("preserves previous good prices for failed source and retries in 1 hour on partial failure", async () => {
    const path = join(dir(), "p.json");
    const logs: string[] = [];
    let t = 1_700_000_000_000;
    let litellmUp = true;
    const doFetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes("litellm")) {
        if (!litellmUp) return new Response("", { status: 503 });
        return Response.json({ "ll-only-model": { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, mode: "chat" } });
      }
      if (url.includes("models.dev")) {
        return Response.json({
          openai: { models: { "md-only-model": { cost: { input: 3, output: 12 } } } },
        });
      }
      return Response.json({
        data: [{ id: "go-only-model", type: "chat", cost: { text: { input: { price: 0.5 }, output: { price: 2 } } } }],
      });
    }) as typeof fetch;

    let calls = 0;
    const countingFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls += 1;
      return doFetch(input, init);
    }) as typeof fetch;

    const first = new ModelPriceSource({
      fetch: countingFetch,
      cachePath: path,
      url: "https://example.invalid/litellm.json",
      modelsDevUrl: "https://example.invalid/models.dev.json",
      opencodeGoUrl: "https://example.invalid/opencode.json",
      now: () => t,
      log: (l) => logs.push(l),
    });
    first.lookup("x");
    await first.idle();
    expect(calls).toBe(3);
    expect(first.lookup("ll-only-model")?.usdPer1mInput).toBe(2);

    // 24h later: litellm fails, models.dev & opencode succeed.
    t += REFRESH_INTERVAL_MS + 1;
    litellmUp = false;
    first.lookup("x");
    await first.idle();
    expect(calls).toBe(6);
    // Preserved previous good litellm entry!
    expect(first.lookup("ll-only-model")?.usdPer1mInput).toBe(2);
    expect(first.lookup("md-only-model")?.usdPer1mInput).toBe(3);
    expect(logs.join("")).toContain("model_prices_partial_refresh");
    expect(logs.join("")).toContain("litellm");

    // 30m later: still within 1-hour backoff.
    t += RETRY_INTERVAL_MS / 2;
    first.lookup("x");
    await first.idle();
    expect(calls).toBe(6);

    // 1h later: retries (does NOT wait 24h!).
    t += RETRY_INTERVAL_MS / 2 + 1;
    litellmUp = true;
    first.lookup("x");
    await first.idle();
    expect(calls).toBe(9);
  });

  test("isolates parse errors per source and guards against prototype keys like constructor", async () => {
    // Direct lookup & normalisation with prototype keys must never throw or read Object.prototype.
    expect(normaliseChatModelId("constructor")).toBe("constructor");
    expect(normaliseChatModelId("__proto__")).toBe("__proto__");
    expect(normaliseChatModelId("toString")).toBe("tostring");
    expect(estimateChatModelTokenCost("constructor", 1000, 1000, 0, 0)).toBeUndefined();
    expect(estimateDetailedModelTokenCost("opencode", "constructor", 1000, 1000, 0, 0)).toBeUndefined();
    expect(estimateBedrockTokenCost("constructor", 1000, 1000, 0, 0)).toBeUndefined();

    // Prototype keys in catalogue JSON are ignored cleanly.
    const parsed = parseLitellmPrices({
      constructor: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, mode: "chat" },
      toString: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, mode: "chat" },
      "safe-model": { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, mode: "chat" },
    });
    expect(parsed["safe-model"]).toEqual([1, 2, 1, 1]);
    expect(Object.hasOwn(parsed, "constructor")).toBe(false);
    expect(Object.hasOwn(parsed, "toString")).toBe(false);

    // Malformed source (throwing getter during parse) does not discard healthy sources.
    const badDoc = Object.defineProperty({}, "constructor", {
      enumerable: true,
      get() { throw new TypeError("boom"); },
    });
    const { merged, errors, failedSources } = await fetchMergedDynamicPrices(
      (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes("litellm")) {
          return { ok: true, json: async () => badDoc } as unknown as Response;
        }
        if (url.includes("models.dev")) {
          return Response.json({ openai: { models: { "healthy-md": { cost: { input: 2, output: 6 } } } } });
        }
        return Response.json({ data: [{ id: "healthy-go", type: "chat", cost: { text: { input: { price: 0.4 }, output: { price: 1.6 } } } }] });
      }) as typeof fetch,
      {
        litellmUrl: "https://example.invalid/litellm.json",
        modelsDevUrl: "https://example.invalid/models.dev.json",
        opencodeGoUrl: "https://example.invalid/opencode.json",
      },
    );
    expect(failedSources).toEqual(["litellm"]);
    expect(errors[0]).toContain("litellm");
    expect(merged.prices["healthy-md"]).toEqual([2, 6, 2, 2]);
    expect(merged.prices["healthy-go"]).toBeUndefined();
    expect(merged.opencodePrices["healthy-go"]).toEqual([0.4, 1.6, 0.4, 0.4]);
  });

  test("preserves exact model ids at parse time and checks exact id before suffix stripping", () => {
    const parsed = parseLitellmPrices({
      "gemini/gemini-synth": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, mode: "chat" },
      "gemini/gemini-synth-thinking": { input_cost_per_token: 5e-6, output_cost_per_token: 5e-6, mode: "chat" },
    });
    expect(parsed["gemini-synth"]).toEqual([1, 1, 1, 1]);
    expect(parsed["gemini-synth-thinking"]).toEqual([5, 5, 5, 5]);

    setFetchedChatPriceLookup((id) => {
      if (id === "gemini-synth") return { usdPer1mInput: 1, usdPer1mOutput: 1, usdPer1mCacheRead: 1, usdPer1mCacheWrite: 1 };
      if (id === "gemini-synth-thinking") return { usdPer1mInput: 5, usdPer1mOutput: 5, usdPer1mCacheRead: 5, usdPer1mCacheWrite: 5 };
      return undefined;
    });
    expect(normaliseChatModelId("gemini-synth-thinking")).toBe("gemini-synth-thinking");
    expect(estimateChatModelTokenCost("gemini-synth-thinking", 1_000_000, 0, 0, 0)).toBeCloseTo(5, 6);
    expect(estimateChatModelTokenCost("gemini-synth", 1_000_000, 0, 0, 0)).toBeCloseTo(1, 6);
    // Suffixed model with no exact entry still falls back to its base.
    expect(normaliseChatModelId("gemini-synth-high")).toBe("gemini-synth");
    expect(estimateChatModelTokenCost("gemini-synth-high", 1_000_000, 0, 0, 0)).toBeCloseTo(1, 6);
  });
});

describe("security review #2 fixes (mo-wmra4j)", () => {
  test("HTTP 200 empty catalogue is treated as failed, preserves previous prices, and retries in 1 hour", async () => {
    const path = join(dir(), "empty-cat.json");
    const logs: string[] = [];
    let t = 1_700_000_000_000;
    let litellmEmpty = false;
    let calls = 0;
    const doFetch = (async (input: Parameters<typeof fetch>[0]) => {
      calls += 1;
      const url = String(input);
      if (url.includes("litellm")) {
        if (litellmEmpty) return Response.json({ error: "rate limited" });
        return Response.json({ "ll-kept-model": { input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, mode: "chat" } });
      }
      if (url.includes("models.dev")) {
        return Response.json({ openai: { models: { "md-ok-model": { cost: { input: 3, output: 12 } } } } });
      }
      return Response.json({ data: [{ id: "go-ok-model", type: "chat", cost: { text: { input: { price: 0.5 }, output: { price: 2 } } } }] });
    }) as typeof fetch;

    const src = new ModelPriceSource({
      fetch: doFetch,
      cachePath: path,
      url: "https://example.invalid/litellm.json",
      modelsDevUrl: "https://example.invalid/models.dev.json",
      opencodeGoUrl: "https://example.invalid/opencode.json",
      now: () => t,
      log: (l) => logs.push(l),
    });
    src.lookup("x");
    await src.idle();
    expect(src.lookup("ll-kept-model")?.usdPer1mInput).toBe(2);

    t += REFRESH_INTERVAL_MS + 1;
    litellmEmpty = true;
    src.lookup("x");
    await src.idle();
    expect(src.lookup("ll-kept-model")?.usdPer1mInput).toBe(2);
    expect(src.lookup("md-ok-model")?.usdPer1mInput).toBe(3);
    expect(logs.join("")).toContain("model_prices_partial_refresh");
    expect(logs.join("")).toContain("litellm");
    expect(logs.join("")).toContain("empty catalog");
    const callsAfterEmpty = calls;

    t += RETRY_INTERVAL_MS / 2;
    src.lookup("x");
    await src.idle();
    expect(calls).toBe(callsAfterEmpty);

    t += RETRY_INTERVAL_MS / 2 + 1;
    litellmEmpty = false;
    src.lookup("x");
    await src.idle();
    expect(calls).toBe(callsAfterEmpty + 3);
  });

  test("checks full dated model ID before stripping -YYYYMMDD / @YYYYMMDD", () => {
    setFetchedChatPriceLookup((id) => {
      if (id === "synth-new-20270101") return { usdPer1mInput: 4, usdPer1mOutput: 16, usdPer1mCacheRead: 0.4, usdPer1mCacheWrite: 5 };
      if (id === "anthropic.claude-haiku-4-5@20251001") return { usdPer1mInput: 1.2, usdPer1mOutput: 6, usdPer1mCacheRead: 0.12, usdPer1mCacheWrite: 1.5 };
      return undefined;
    });
    expect(normaliseChatModelId("synth-new-20270101")).toBe("synth-new-20270101");
    expect(estimateChatModelTokenCost("synth-new-20270101", 1_000_000, 0, 0, 0)).toBeCloseTo(4, 6);
    expect(normaliseChatModelId("anthropic.claude-haiku-4-5@20251001")).toBe("anthropic.claude-haiku-4-5@20251001");
    expect(estimateChatModelTokenCost("anthropic.claude-haiku-4-5@20251001", 1_000_000, 0, 0, 0)).toBeCloseTo(1.2, 6);
  });

  test("cold start with only OpenCode Go loaded does not override built-in vendor rates", () => {
    const merged = mergeDynamicPrices({
      opencodeGo: { "gpt-5.6-luna": [0.01, 0.02, 0.001, 0.01] },
      modelsDev: { chat: {}, bedrock: {}, opencode: { "deepseek-v4.1-flash": [0.05, 0.1, 0.001, 0.05] } },
    });
    expect(merged.prices["gpt-5.6-luna"]).toBeUndefined();
    expect(merged.prices["deepseek-v4.1-flash"]).toBeUndefined();
    expect(merged.opencodePrices["gpt-5.6-luna"]).toEqual([0.01, 0.02, 0.001, 0.01]);
    expect(merged.opencodePrices["deepseek-v4.1-flash"]).toEqual([0.05, 0.1, 0.001, 0.05]);
  });

  test("image models use cache_read_input_image_token_cost instead of text cache rate", () => {
    const parsed = parseLitellmPrices({
      "gpt-image-2": {
        mode: "image_generation",
        input_cost_per_image_token: 8e-6,
        output_cost_per_image_token: 32e-6,
        cache_read_input_image_token_cost: 2e-6,
        cache_read_input_token_cost: 1.25e-6,
      },
    });
    expect(parsed["gpt-image-2"]).toEqual([8, 32, 2, 8]);
  });
});

describe("security review #4 fixes (mo-wmra4j)", () => {
  test("cold refresh succeeds with Bedrock-only rates (2 Bedrock, 0 chat, 0 Go)", async () => {
    const { merged, failedSources } = await fetchMergedDynamicPrices(
      (async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.includes("litellm")) return new Response("unavailable", { status: 503 });
        if (url.includes("opencode")) return new Response("unavailable", { status: 503 });
        return Response.json({
          "amazon-bedrock": {
            models: {
              "us.amazon.ergo-1.0": { cost: { input: 1.1, output: 3.3, cache_read: 0.033, cache_write: 1.375 } },
              "amazon.ergo-1.0": { cost: { input: 1, output: 3, cache_read: 0.03, cache_write: 1.25 } },
            },
          },
        });
      }) as typeof fetch,
      {
        litellmUrl: "https://example.invalid/litellm.json",
        modelsDevUrl: "https://example.invalid/models.dev.json",
        opencodeGoUrl: "https://example.invalid/opencode.json",
      },
    );
    expect(failedSources).toEqual(["litellm", "opencode-go"]);
    expect(Object.keys(merged.prices)).toHaveLength(0);
    expect(Object.keys(merged.opencodePrices)).toHaveLength(0);
    expect(Object.keys(merged.bedrockPrices)).toHaveLength(2);
    expect(merged.bedrockPrices["us.amazon.ergo-1.0"]).toEqual([1.1, 3.3, 0.033, 1.375]);
    expect(merged.bedrockPrices["amazon.ergo-1.0"]).toEqual([1, 3, 0.03, 1.25]);
  });

  test("dynamic base Bedrock rate does not shadow exact static regional rate us.amazon.ergo-1.0", () => {
    setFetchedBedrockPriceLookup((id) =>
      id === "amazon.ergo-1.0"
        ? { usdPer1mInput: 1, usdPer1mOutput: 3, usdPer1mCacheRead: 0.03, usdPer1mCacheWrite: 1.25 }
        : undefined
    );
    expect(estimateBedrockTokenCost("us.amazon.ergo-1.0", 1_000_000, 1_000_000, 0, 0)).toBeCloseTo(4.4, 6);
    expect(estimateBedrockTokenCost("amazon.ergo-1.0", 1_000_000, 1_000_000, 0, 0)).toBeCloseTo(4.0, 6);
  });
});
