/**
 * Reference prices used for the local, token-count-based COST estimate in
 * `ais usage`. They intentionally value included subscription usage too:
 * `EXTRA COST` is the separate column for money actually charged beyond a
 * plan's allowance.
 *
 * Z.ai prices are USD per million tokens from
 * https://docs.z.ai/guides/overview/pricing (checked 8 August 2026; glm-5.4 and glm-5.3-flash re-read 5 December 2026).
 */
export interface ModelTokenPrice {
  cost_per_1m_in: number;
  cost_per_1m_out: number;
  cost_per_1m_in_cached: number;
  cost_per_1m_out_cached: number;
}

export const ZAI_MODEL_PRICES: Record<string, ModelTokenPrice> = {
  // Z.ai pricing page, read 2026-12-05: GLM-5.4 and GLM-5.3 1.4 / 0.26 / 4.4, GLM-5.3-Flash 0.15 / 0.03 / 0.50.
  "glm-5.4": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5.3-flash": { cost_per_1m_in: 0.15, cost_per_1m_out: 0.5, cost_per_1m_in_cached: 0.03, cost_per_1m_out_cached: 0 },
  "glm-5.3": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5.2": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5.1": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5-turbo": { cost_per_1m_in: 1.2, cost_per_1m_out: 4, cost_per_1m_in_cached: 0.24, cost_per_1m_out_cached: 0 },
  "glm-5": { cost_per_1m_in: 1, cost_per_1m_out: 3.2, cost_per_1m_in_cached: 0.2, cost_per_1m_out_cached: 0 },
  "glm-4.7": { cost_per_1m_in: 0.6, cost_per_1m_out: 2.2, cost_per_1m_in_cached: 0.11, cost_per_1m_out_cached: 0 },
  "glm-4.7-flash": { cost_per_1m_in: 0.07, cost_per_1m_out: 0.4, cost_per_1m_in_cached: 0.01, cost_per_1m_out_cached: 0 },
  "glm-4.6": { cost_per_1m_in: 0.6, cost_per_1m_out: 2.2, cost_per_1m_in_cached: 0.11, cost_per_1m_out_cached: 0 },
  "glm-4.6v": { cost_per_1m_in: 0.3, cost_per_1m_out: 0.9, cost_per_1m_in_cached: 0.05, cost_per_1m_out_cached: 0 },
  "glm-4.5": { cost_per_1m_in: 0.6, cost_per_1m_out: 2.2, cost_per_1m_in_cached: 0.11, cost_per_1m_out_cached: 0 },
  "glm-4.5-air": { cost_per_1m_in: 0.2, cost_per_1m_out: 1.1, cost_per_1m_in_cached: 0.03, cost_per_1m_out_cached: 0 },
  "glm-4.5v": { cost_per_1m_in: 0.6, cost_per_1m_out: 1.8, cost_per_1m_in_cached: 0.11, cost_per_1m_out_cached: 0 },
};

/** OpenCode Go plan models — USD per million tokens from the Go plan's own
 * published price table (https://opencode.ai/docs/go, cross-checked against
 * the models.dev opencode-go catalog; checked 3 September 2026). These
 * value usage AGAINST the plan's dollar-denominated windows ($12/5h,
 * $30/week, $60/month) — the plan bills in dollars, so this estimate is how
 * much of those windows the tokens consumed. The project uses the input
 * rate for cache writes when OpenCode Go lists no cache-write rate. */
export const OPENCODE_GO_MODEL_PRICES: Record<string, ModelTokenPrice> = {
  "grok-4.6": { cost_per_1m_in: 2, cost_per_1m_out: 6, cost_per_1m_in_cached: 0.5, cost_per_1m_out_cached: 0 },
  "grok-4.5": { cost_per_1m_in: 2, cost_per_1m_out: 6, cost_per_1m_in_cached: 0.3, cost_per_1m_out_cached: 0 },
  "gpt-5.6-luna": { cost_per_1m_in: 0.2, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.02, cost_per_1m_out_cached: 0.25 },
  // OpenCode Go publishes both 5.3 rates at https://opencode.ai/inference/go/v1/models (checked 6 December 2026 ICT).
  // Its archived Go pricing table lists the 5.2 rate (see docs/agents/gateway.md).
  "glm-5.3-flash": { cost_per_1m_in: 0.15, cost_per_1m_out: 0.5, cost_per_1m_in_cached: 0.03, cost_per_1m_out_cached: 0 },
  "glm-5.3": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5.2": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5.1": { cost_per_1m_in: 1.4, cost_per_1m_out: 4.4, cost_per_1m_in_cached: 0.26, cost_per_1m_out_cached: 0 },
  "glm-5": { cost_per_1m_in: 1, cost_per_1m_out: 3.2, cost_per_1m_in_cached: 0.2, cost_per_1m_out_cached: 0 },
  "kimi-k3": { cost_per_1m_in: 3, cost_per_1m_out: 15, cost_per_1m_in_cached: 0.3, cost_per_1m_out_cached: 0 },
  "kimi-k2.7-code": { cost_per_1m_in: 0.95, cost_per_1m_out: 4, cost_per_1m_in_cached: 0.19, cost_per_1m_out_cached: 0 },
  "kimi-k2.6": { cost_per_1m_in: 0.95, cost_per_1m_out: 4, cost_per_1m_in_cached: 0.16, cost_per_1m_out_cached: 0 },
  "kimi-k2.5": { cost_per_1m_in: 0.6, cost_per_1m_out: 3, cost_per_1m_in_cached: 0.1, cost_per_1m_out_cached: 0 },
  "longcat-2.0": { cost_per_1m_in: 0.3, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.006, cost_per_1m_out_cached: 0 },
  "mimo-v2.5": { cost_per_1m_in: 0.14, cost_per_1m_out: 0.28, cost_per_1m_in_cached: 0.0028, cost_per_1m_out_cached: 0 },
  "mimo-v2.5-pro": { cost_per_1m_in: 0.435, cost_per_1m_out: 0.87, cost_per_1m_in_cached: 0.003625, cost_per_1m_out_cached: 0 },
  "mimo-v2-pro": { cost_per_1m_in: 1, cost_per_1m_out: 3, cost_per_1m_in_cached: 0.2, cost_per_1m_out_cached: 0 },
  "mimo-v2-omni": { cost_per_1m_in: 0.4, cost_per_1m_out: 2, cost_per_1m_in_cached: 0.08, cost_per_1m_out_cached: 0 },
  "minimax-m3": { cost_per_1m_in: 0.3, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.06, cost_per_1m_out_cached: 0 },
  "minimax-m2.7": { cost_per_1m_in: 0.3, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.06, cost_per_1m_out_cached: 0.375 },
  "minimax-m2.5": { cost_per_1m_in: 0.3, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.03, cost_per_1m_out_cached: 0.375 },
  "muse-spark-1.3-contributor": { cost_per_1m_in: 0.1, cost_per_1m_out: 0.2, cost_per_1m_in_cached: 0.002, cost_per_1m_out_cached: 0 },
  "muse-spark-1.2-contributor": { cost_per_1m_in: 0.1, cost_per_1m_out: 0.2, cost_per_1m_in_cached: 0.002, cost_per_1m_out_cached: 0 },
  "qwen3.8-max": { cost_per_1m_in: 2, cost_per_1m_out: 6, cost_per_1m_in_cached: 0.25, cost_per_1m_out_cached: 2.5 },
  "qwen3.8-flash": { cost_per_1m_in: 0.15, cost_per_1m_out: 0.47, cost_per_1m_in_cached: 0.016, cost_per_1m_out_cached: 0.2 },
  "qwen3.7-max": { cost_per_1m_in: 2.5, cost_per_1m_out: 7.5, cost_per_1m_in_cached: 0.5, cost_per_1m_out_cached: 3.125 },
  "qwen3.7-plus": { cost_per_1m_in: 0.4, cost_per_1m_out: 1.6, cost_per_1m_in_cached: 0.04, cost_per_1m_out_cached: 0.5 },
  "qwen3.6-plus": { cost_per_1m_in: 0.5, cost_per_1m_out: 3, cost_per_1m_in_cached: 0.05, cost_per_1m_out_cached: 0.625 },
  "qwen3.5-plus": { cost_per_1m_in: 0.2, cost_per_1m_out: 1.2, cost_per_1m_in_cached: 0.02, cost_per_1m_out_cached: 0.25 },
  "deepseek-v4-pro": { cost_per_1m_in: 0.66, cost_per_1m_out: 1.98, cost_per_1m_in_cached: 0.022, cost_per_1m_out_cached: 0 },
  "deepseek-v4-flash": { cost_per_1m_in: 0.22, cost_per_1m_out: 0.66, cost_per_1m_in_cached: 0.007, cost_per_1m_out_cached: 0 },
  "deepseek-v4-flash-vision-exp": { cost_per_1m_in: 0.22, cost_per_1m_out: 0.66, cost_per_1m_in_cached: 0.007, cost_per_1m_out_cached: 0 },
  "hy4-preview": { cost_per_1m_in: 0.834, cost_per_1m_out: 2.501, cost_per_1m_in_cached: 0.042, cost_per_1m_out_cached: 0 },
  "hy3": { cost_per_1m_in: 0.14, cost_per_1m_out: 0.58, cost_per_1m_in_cached: 0.035, cost_per_1m_out_cached: 0 },
};

/** Stealth codenames OpenCode serves its Go models under, mapped back to
 * their real models — taken verbatim from opencode's own stats
 * normalization (packages/stats/core/src/domain/model-normalization.ts,
 * MODEL_NAME_ALIASES, dev branch). "ox-alpha-free" is GLM-5.3-Flash under
 * an alias: pricing it at models.dev's placeholder $0 valued the user's
 * entire Go-plan history at $1.44 while the plan itself billed ~$30 for
 * the same window (observed + corrected 2026-09-03). */
export const OPENCODE_GO_MODEL_ALIASES: Record<string, string> = {
  "ox-alpha": "glm-5.3-flash",
  "ox-alpha-free": "glm-5.3-flash",
  "x-preview-f": "glm-5.3-flash",
  "x-preview-f-free": "glm-5.3-flash",
};

/** Resolve an opencode-go model id to its priced entry: alias the stealth
 * codenames, then strip the "-free"/":free"/":global" suffixes opencode's
 * own normalizer strips (same rule, same source). */
export function normaliseOpencodeGoModelId(model: string): string {
  const base = normaliseModelId(model).replace(/(-free|:free|:global)+$/, "");
  return hasOwn(OPENCODE_GO_MODEL_ALIASES, base) ?? base;
}

const PROVIDER_PRICES = {
  zai: ZAI_MODEL_PRICES,
  opencode: OPENCODE_GO_MODEL_PRICES,
  "opencode-go": OPENCODE_GO_MODEL_PRICES,
};

function normaliseModelId(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  return (slash === -1 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
}

/** Returns an estimate for full, uncached input plus output tokens. Crush
 * persists session-level totals only, not the cached-token split, so applying
 * the discounted cached-input rate here would falsely imply that split. */
export function estimateModelTokenCost(provider: "zai", model: string, inputTokens: number, outputTokens: number): number | undefined {
  const prices = ZAI_MODEL_PRICES;
  const price = hasOwn(prices, normaliseModelId(model));
  if (!price) return undefined;
  return (inputTokens * price.cost_per_1m_in + outputTokens * price.cost_per_1m_out) / 1_000_000;
}

/**
 * AWS Bedrock on-demand prices, USD per million tokens, for the models this
 * machine's Bedrock-backed identities actually run. Source: models.dev's
 * `amazon-bedrock` catalog (checked 10 September 2026). These differ from
 * the vanilla OpenAI list prices by Bedrock's regional mark-up, and cache
 * WRITES bill above the input rate (1.25x) while reads discount heavily —
 * so this provider needs its own four-rate shape, unlike the subscription
 * estimates above. Values serve the spend guard's LOCAL estimate
 * (shared/local-spend.ts): an estimate, never real billing: real pricing
 * may differ (request mode, caching behaviour, tiered >200k-context rates
 * are not modelled here, which under-counts very long contexts slightly).
 */
export interface BedrockModelPrice {
  usdPer1mInput: number;
  usdPer1mOutput: number;
  usdPer1mCacheRead: number;
  usdPer1mCacheWrite: number;
}

export const AWS_BEDROCK_MODEL_PRICES: Record<string, BedrockModelPrice> = {
  "openai.gpt-6-astra": { usdPer1mInput: 11, usdPer1mOutput: 55, usdPer1mCacheRead: 1.1, usdPer1mCacheWrite: 13.75 },
  "openai.gpt-5.6-luna": { usdPer1mInput: 0.22, usdPer1mOutput: 1.32, usdPer1mCacheRead: 0.022, usdPer1mCacheWrite: 0.275 },
  // Amazon Ergo (Amazon's own model, not "Ergon"). The base id and the global inference profile are priced at the base rate. The `us.`
  // profile has its own row: it costs 10% more, so it must be looked up by its full id before the region prefix is stripped.
  "amazon.ergo-1.0": { usdPer1mInput: 1, usdPer1mOutput: 3, usdPer1mCacheRead: 0.03, usdPer1mCacheWrite: 1.25 },
  "global.amazon.ergo-1.0": { usdPer1mInput: 1, usdPer1mOutput: 3, usdPer1mCacheRead: 0.03, usdPer1mCacheWrite: 1.25 },
  "us.amazon.ergo-1.0": { usdPer1mInput: 1.1, usdPer1mOutput: 3.3, usdPer1mCacheRead: 0.033, usdPer1mCacheWrite: 1.375 },
};

/** Resolve a Z.ai model id against the authoritative ZAI_MODEL_PRICES table
 * (stripping provider prefix, then date and `-free`/`:free`/`:global` suffixes). */
export function lookupZaiModelPrice(model: string): { target: string; price: ModelTokenPrice } | undefined {
  const modelId = normaliseModelId(model);
  const exact = hasOwn(ZAI_MODEL_PRICES, modelId);
  if (exact) return { target: modelId, price: exact };
  const stripped = modelId.replace(/(?:-\d{8}|@\d{8})$/, "").replace(/(-free|:free|:global)+$/, "");
  const fallback = hasOwn(ZAI_MODEL_PRICES, stripped);
  if (fallback) return { target: stripped, price: fallback };
  return undefined;
}

/** Shared OpenCode vendor-lookup candidate order: raw model first, then its
 * OPENCODE_GO_MODEL_ALIASES / suffix-normalised target if different. */
export function resolveOpencodeVendorCandidates(model: string): string[] {
  const target = normaliseOpencodeGoModelId(model);
  return target !== normaliseModelId(model) ? [model, target] : [model];
}

/** Bedrock model ids arrive with inference-profile region prefixes
 * (`us.`, `eu.`, `apac.`, `global.`, `ca.`); strip one so
 * `us.openai.gpt-6-astra` prices like its base entry. */
export function normaliseBedrockModelId(model: string): string {
  const lowered = model.trim().toLowerCase();
  return lowered.replace(/^(us|eu|apac|global|ca)\./, "");
}

/** Shared Bedrock candidate order: exact full id, region-stripped id, then vendor-stripped id. */
export function bedrockModelCandidates(model: string): string[] {
  const full = model.trim().toLowerCase();
  const strippedRegion = normaliseBedrockModelId(model);
  const strippedVendor = strippedRegion.replace(/^(openai|anthropic|meta|amazon)\./, "");
  return [...new Set([full, strippedRegion, strippedVendor])];
}

/** Resolve a Bedrock model price checking the dynamic catalog then the static
 * table per candidate, so an exact regional static rate (e.g. `us.amazon.ergo-1.0`
 * at +10%) is never shadowed by a region-stripped dynamic base rate (`amazon.ergo-1.0`). */
export function resolveBedrockPrice(
  model: string,
  lookupDynamic: (candidate: string) => BedrockModelPrice | undefined,
): { target: string; price: BedrockModelPrice; dynamic: boolean } | undefined {
  for (const candidate of bedrockModelCandidates(model)) {
    const dynamic = lookupDynamic(candidate);
    if (dynamic) return { target: candidate, price: dynamic, dynamic: true };
    const fallback = hasOwn(AWS_BEDROCK_MODEL_PRICES, candidate);
    if (fallback) return { target: candidate, price: fallback, dynamic: false };
  }
  return undefined;
}

/** Values one usage record at Bedrock on-demand rates. Returns undefined for
 * models with no table entry — the caller decides the fallback (the spend
 * guard deliberately over-counts unknown models rather than letting them
 * ride free). */
export function estimateBedrockTokenCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | undefined {
  const resolved = resolveBedrockPrice(model, (candidate) => fetchedBedrockPriceLookup?.(candidate));
  if (!resolved) return undefined;
  const { price } = resolved;
  return (
    inputTokens * price.usdPer1mInput +
    outputTokens * price.usdPer1mOutput +
    cacheReadTokens * price.usdPer1mCacheRead +
    cacheWriteTokens * price.usdPer1mCacheWrite
  ) / 1_000_000;
}

/** Conservative fallback for models missing from the price table:
 * element-wise MAX across the table, so an unknown model is never valued at
 * zero (a guard that under-counts silently defeats itself). Over-counts
 * cheap models; that is the safe direction for enforcement, and Cost
 * Explorer's real spend corrects the blend within hours. */
export function unknownBedrockModelFallbackPrice(): BedrockModelPrice {
  const entries = Object.values(AWS_BEDROCK_MODEL_PRICES);
  return {
    usdPer1mInput: Math.max(...entries.map((p) => p.usdPer1mInput)),
    usdPer1mOutput: Math.max(...entries.map((p) => p.usdPer1mOutput)),
    usdPer1mCacheRead: Math.max(...entries.map((p) => p.usdPer1mCacheRead)),
    usdPer1mCacheWrite: Math.max(...entries.map((p) => p.usdPer1mCacheWrite)),
  };
}

/**
 * List prices for the chat models the wrapped CLIs actually run against,
 * used by usage/breakdown.ts to value per-tool-call token attribution.
 * USD per million tokens from https://models.dev/api.json (checked
 * 10 September 2026), the same catalogue source cited for the Bedrock table
 * above. These value plan-included usage too: an estimate of what the tokens
 * would cost at list rates, never real billed spend. Models absent from the
 * table price at nothing and are reported as unpriced by the caller; only
 * models seen in this machine's logs (plus their immediate neighbours) are
 * listed. Publishes no cache-write rate (OpenAI) -> writes are new input at
 * the ordinary input rate, matching estimateDetailedModelTokenCost's
 * convention.
 */
export interface ListModelPrice {
  usdPer1mInput: number;
  usdPer1mOutput: number;
  usdPer1mCacheRead: number;
  usdPer1mCacheWrite: number;
}

function listPrice(input: number, output: number, cacheRead: number, cacheWrite = input): ListModelPrice {
  return { usdPer1mInput: input, usdPer1mOutput: output, usdPer1mCacheRead: cacheRead, usdPer1mCacheWrite: cacheWrite };
}

/**
 * OWNER RULE (5 December 2026): every model is priced by the VENDOR that owns it, at that vendor's own API per-token list price,
 * whatever route or plan served the request (OpenCode Go, Kimi for Coding, the Z.ai coding plan and so on). Costs are ESTIMATES at API
 * list price, never real spend. Each row below names the vendor, the source and the date it was read.
 * Source "litellm <key>" means the vendor-prefixed entry of
 * https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json (the generic fetch skips vendor-prefixed keys).
 */
export interface ModelPriceSource {
  model: string;
  vendor: string;
  source: string;
  checked: string;
}

export interface ModelPriceAlias {
  alias: string;
  target: string;
  vendor: string;
  /** Why the vendor price of the target is the right one for the alias. The owner confirms each alias. */
  reason: string;
  checked: string;
}

const CHECKED = "2026-12-05";
const XAI_PAGE = "https://docs.grok.com/docs/models";

/** [input, output, cache read, cache write] USD per 1M tokens. A cache write that the vendor does not publish bills as input. */
type RateTuple = readonly [number, number, number, number];
const VENDOR_PRICE_ROWS: ReadonlyArray<Omit<ModelPriceSource, "checked"> & { rates: RateTuple; checked?: string }> = [
  { model: "claude-opus-5-6", vendor: "Anthropic", rates: [4, 20, 0.4, 5], source: "https://www.anthropic.com/pricing", checked: "2026-12-22" },
  { model: "claude-sonnet-5-6", vendor: "Anthropic", rates: [2, 10, 0.2, 2.5], source: "https://www.anthropic.com/pricing", checked: "2026-12-22" },
  { model: "glm-5.4", vendor: "Z.ai", rates: [1.4, 4.4, 0.26, 1.4], source: "https://docs.z.ai/guides/overview/pricing" },
  { model: "glm-5.3", vendor: "Z.ai", rates: [1.4, 4.4, 0.26, 1.4], source: "https://docs.z.ai/guides/overview/pricing" },
  { model: "qwen4-max", vendor: "Alibaba (Qwen)", rates: [1.5, 4.5, 0.075, 1.875], source: "litellm dashscope/qwen4-max" },
  { model: "kimi-k3.1-pro", vendor: "Moonshot (Kimi)", rates: [2, 10, 0.2, 2], source: "https://platform.kimi.ai/docs/pricing/chat#k3-series-models", checked: "2026-12-06" },
  { model: "kimi-k3.1-pro-highspeed", vendor: "Moonshot (Kimi)", rates: [4, 20, 0.2, 4], source: "https://platform.kimi.ai/docs/pricing/chat#k3-series-models", checked: "2026-12-16" },
  { model: "kimi-k3", vendor: "Moonshot (Kimi)", rates: [3, 15, 0.3, 3], source: "litellm moonshot/kimi-k3" },
  { model: "grok-4.7", vendor: "xAI", rates: [2, 6, 0.5, 2], source: XAI_PAGE },
  { model: "grok-4.6", vendor: "xAI", rates: [2, 6, 0.5, 2], source: "litellm xai/grok-4.6" },
  { model: "grok-4.5", vendor: "xAI", rates: [2, 6, 0.3, 2], source: "litellm xai/grok-4.5" },
  { model: "grok-4.3", vendor: "xAI", rates: [1.25, 2.5, 0.2, 1.25], source: XAI_PAGE },
  { model: "grok-build-latest", vendor: "xAI", rates: [2, 6, 0.3, 2], source: "litellm xai/grok-build-latest" },
  { model: "grok-build-0.1", vendor: "xAI", rates: [1, 2, 0.2, 1], source: "litellm xai/grok-build-0.1" },
  { model: "deepseek-v4.1-flash", vendor: "DeepSeek", rates: [0.3, 1.2, 0.006, 0.3], source: "litellm deepseek/deepseek-v4-flash (same rate as litellm opencode_go/deepseek-v4.1-flash)" },
  // Image models bill mostly image tokens and the ledger does not split tokens by modality, so the IMAGE rates apply: output image token 60 (text output is 3).
  { model: "gemini-3.1-flash-image", vendor: "Google", rates: [0.5, 60, 0.05, 0.5], source: "litellm gemini/gemini-3.1-flash-image (input 0.5, image output 60; litellm cites the Google Cloud pricing page)" },
  // Image input token 8 (text input is 5), cached image input 2, image output 30.
  { model: "gpt-image-2", vendor: "OpenAI", rates: [8, 30, 2, 8], source: "litellm gpt-image-2 (image input 8, cached image input 2, image output 30; litellm cites the OpenAI pricing page)" },
  // Realtime voice models bill primarily audio tokens and the ledger stores aggregate tokens, so audio rates apply.
  { model: "gpt-realtime-1.5", vendor: "OpenAI", rates: [32, 64, 0.4, 32], source: "https://openai.com/api/pricing/ (audio input 32, audio output 64, cached audio input 0.40)", checked: "2026-12-08" },
  { model: "gpt-realtime", vendor: "OpenAI", rates: [32, 64, 0.4, 32], source: "https://openai.com/api/pricing/ (audio input 32, audio output 64, cached audio input 0.40)", checked: "2026-12-08" },
  { model: "gpt-4o-realtime-preview", vendor: "OpenAI", rates: [40, 80, 2.5, 40], source: "https://openai.com/api/pricing/ (audio input 40, audio output 80, cached audio input 2.50)", checked: "2026-12-08" },
  { model: "gpt-4o-mini-realtime-preview", vendor: "OpenAI", rates: [10, 20, 0.3, 10], source: "https://openai.com/api/pricing/ (audio input 10, audio output 20, cached audio input 0.30)", checked: "2026-12-08" },
  // Audio transcription models: OpenAI publishes per-token audio input / text output rates for gpt-4o-transcribe families and $0.006/min (~$6/1M audio tokens) for whisper-1.
  { model: "gpt-4o-transcribe", vendor: "OpenAI", rates: [6, 10, 6, 6], source: "https://openai.com/api/pricing/ (audio input 6, text output 10)", checked: "2026-12-08" },
  { model: "gpt-4o-mini-transcribe", vendor: "OpenAI", rates: [3, 5, 3, 3], source: "https://openai.com/api/pricing/ (audio input 3, text output 5)", checked: "2026-12-08" },
  { model: "whisper-1", vendor: "OpenAI", rates: [6, 0, 6, 6], source: "https://openai.com/api/pricing/ ($0.006/min audio input equivalent, 6/1M input)", checked: "2026-12-08" },
];

/** Names that clients send but the vendor does not list. Each prices as the target; the owner confirms every one. */
export const MODEL_PRICE_ALIASES: readonly ModelPriceAlias[] = [
  { alias: "k3", target: "kimi-k3", vendor: "Moonshot (Kimi)", checked: "2026-12-16", reason: "Short Kimi K3 model ID. Priced at the Moonshot kimi-k3 list rate." },
  { alias: "k3-256k", target: "kimi-k3", vendor: "Moonshot (Kimi)", checked: "2026-12-16", reason: "Context-window alias for Kimi K3. Priced at the Moonshot kimi-k3 list rate." },
  { alias: "k3-high", target: "kimi-k3", vendor: "Moonshot (Kimi)", checked: "2026-12-16", reason: "Effort alias for Kimi K3. Priced at the Moonshot kimi-k3 list rate." },
  { alias: "k3-low", target: "kimi-k3", vendor: "Moonshot (Kimi)", checked: "2026-12-16", reason: "Effort alias for Kimi K3. Priced at the Moonshot kimi-k3 list rate." },
  { alias: "k3.1-pro", target: "kimi-k3.1-pro", vendor: "Moonshot (Kimi)", checked: "2026-12-06", reason: "The Kimi Code model list identifies this ID as K3.1 Pro. The estimate uses the API list price for that model." },
  { alias: "k3.1-pro-highspeed", target: "kimi-k3.1-pro-highspeed", vendor: "Moonshot (Kimi)", checked: "2026-12-16", reason: "The Kimi Code model list identifies this ID as K3.1 Pro Highspeed. The estimate uses the Moonshot Highspeed API list price." },
  { alias: "glm-5.3-highspeed", target: "glm-5.3", vendor: "Z.ai", checked: "2026-12-16", reason: "No separate published tariff for the GLM-5.3 highspeed variant. Priced at the Z.ai glm-5.3 list rate." },
  { alias: "grok-4.7-build", target: "grok-4.7", vendor: "xAI", checked: "2026-12-16", reason: "The Grok Build 4.7 model card identifies grok-4.7 as the underlying model." },
  { alias: "grok-4.7-build-fast", target: "grok-4.7", vendor: "xAI", checked: "2026-12-16", reason: "Grok 4.7 Fast is the same Grok 4.7 model served on Grok Build; the public API lists the standard grok-4.7 rate." },
  { alias: "grok-4.6-build", target: "grok-4.6", vendor: "xAI", checked: "2026-12-16", reason: "The Grok Build 4.6 model card identifies grok-4.6 as the underlying model." },
  { alias: "grok-4.5-build", target: "grok-4.5", vendor: "xAI", checked: "2026-12-16", reason: "The Grok Build 4.5 model card identifies grok-4.5 as the underlying model." },
  { alias: "kimi-for-coding", target: "kimi-k3.1-pro", vendor: "Moonshot (Kimi)", checked: CHECKED, reason: "Kimi for Coding is the Moonshot coding endpoint. It serves the current Kimi flagship, kimi-k3.1-pro. Moonshot lists no price for kimi-latest; the Fireworks kimi-latest router uses the same 2 / 10 rate." },
  { alias: "gemini-3.8-flash-tiered", target: "gemini-3.8-flash", vendor: "Google", checked: CHECKED, reason: "Google lists no tiered variant. The base gemini-3.8-flash price applies (0.75 / 3.75 / 0.075)." },
  { alias: "gemini-flash-worker-agy", target: "gemini-3.8-flash", vendor: "Google", checked: CHECKED, reason: "A worker name of the Antigravity CLI for the current Gemini Flash model. Priced as gemini-3.8-flash." },
  { alias: "gpt-reserve", target: "gpt-5.6-sol", vendor: "OpenAI", checked: CHECKED, reason: "A hidden reserve slug of the Codex model list. OpenAI lists no price for it. It prices as gpt-5.6-sol, the Codex standard tier." },
];

export const MODEL_PRICE_SOURCES: readonly ModelPriceSource[] = VENDOR_PRICE_ROWS.map(({ rates, checked = CHECKED, ...source }) => ({ ...source, checked }));

const VENDOR_CHAT_PRICES: Record<string, ListModelPrice> = Object.fromEntries(
  VENDOR_PRICE_ROWS.map((r) => [r.model, listPrice(r.rates[0], r.rates[1], r.rates[2], r.rates[3])]),
);

/**
 * The model a SUBSCRIPTION ROUTE really serves when a client sends a Claude name. The name is what the client sent, not what ran, so it
 * never prices as Anthropic.
 * - Z.ai: the gateway forwards the body unchanged to the Z.ai Anthropic endpoint (src/gateway/providers/zai.ts) and Z.ai maps the Claude
 *   name to a GLM model on its side. docs.z.ai/devpack/tool/claude (read 2026-12-05) names GLM-5.3-Flash as the default for the opus, sonnet
 *   and haiku names. The same page sample sets sonnet and opus to glm-5.4 (about 9 times dearer than GLM-5.3-Flash), so the real model of a past
 *   request is NOT proven by our logs and these costs are a LOWER BOUND.
 * - Kimi: the Kimi coding endpoint serves one model, "kimi-for-coding", whatever name arrives.
 */
export const ROUTE_MODEL_ALIASES: Record<string, { claude: string }> = {
  zai: { claude: "glm-5.3-flash" },
  kimi: { claude: "kimi-for-coding" },
};

/** True when a model id is a Claude label (`claude-*` or a bare `opus`/`sonnet`/`haiku` alias). */
export function isClaudeModelLabel(model: string): boolean {
  const id = normaliseModelId(model);
  return /^(?:claude-|(?:opus|sonnet|haiku)(?:-|$))/.test(id);
}

/** The upstream model of a Claude-named request on a route that remaps it; every other model returns unchanged. */
export function routeUpstreamModel(provider: string, model: string): string {
  const target = hasOwn(ROUTE_MODEL_ALIASES, provider)?.claude;
  if (!target) return model;
  return isClaudeModelLabel(model) ? target : model;
}

export const CHAT_MODEL_PRICES: Record<string, ListModelPrice> = {
  "claude-fable-5": listPrice(10, 50, 1, 12.5),
  "claude-fable-5-1": listPrice(10, 50, 0.25, 12.5),
  "claude-opus-4-5": listPrice(5, 25, 0.5, 6.25),
  "claude-opus-4-6": listPrice(5, 25, 0.5, 6.25),
  "claude-opus-4-7": listPrice(5, 25, 0.5, 6.25),
  "claude-opus-4-8": listPrice(5, 25, 0.5, 6.25),
  "claude-opus-5": listPrice(5, 25, 0.5, 6.25),
  "claude-sonnet-4-5": listPrice(3, 15, 0.3, 3.75),
  "claude-sonnet-4-6": listPrice(3, 15, 0.3, 3.75),
  "claude-sonnet-5": listPrice(2, 10, 0.2, 2.5),
  "claude-haiku-4-5": listPrice(1, 5, 0.1, 1.25),
  "claude-haiku-5-5": listPrice(0.1, 0.5, 0.01, 0.125),
  "gpt-5": listPrice(1.25, 10, 0.125),
  "gpt-5.1": listPrice(1.25, 10, 0.125),
  "gpt-5.2": listPrice(1.75, 14, 0.175),
  "gpt-5.2-codex": listPrice(1.75, 14, 0.175),
  "gpt-5.3-codex": listPrice(1.75, 14, 0.175),
  "gpt-5.1-codex-mini": listPrice(0.25, 2, 0.025),
  "gpt-5.4": listPrice(2.5, 15, 0.25),
  "gpt-5.4-mini": listPrice(0.75, 4.5, 0.075),
  "gpt-5.4-nano": listPrice(0.2, 1.25, 0.02),
  "gpt-5.5": listPrice(5, 30, 0.5),
  "gpt-5.6": listPrice(4, 20, 0.4, 5),
  "gpt-5.6-luna": listPrice(0.2, 1.2, 0.02, 0.25),
  "gpt-5.6-sol": listPrice(4, 20, 0.4, 5),
  "gpt-5.6-terra": listPrice(2, 12, 0.2, 2.5),
  "gpt-6-astra": listPrice(10, 50, 1, 12.5),
  "gpt-4o": listPrice(2.5, 10, 1.25),
  "gemini-4-neon": listPrice(3, 15, 0.15),
  "gemini-4-hydrogen": listPrice(1.5, 7.5, 0.075),
  "gemini-4-argon": listPrice(4, 20, 0.2),
  "gemini-4-carbon": listPrice(4, 20, 0.2),
  "gemini-3.8-flash": listPrice(0.75, 3.75, 0.075),
  // SubQ list prices (SubQ API docs, 3 Dec 2026). Savant reads cached input at $0.01. Snap publishes no cache rate, so cache reads bill at its input rate.
  "subq-savant-1.4": listPrice(0.1, 0.5, 0.01),
  "subq-snap-1.2": listPrice(0.04, 0, 0.04),
  // Cluster-local LLM runs on local hardware at $0 per token.
  "qwen3-14b-abliterated": listPrice(0, 0, 0, 0),
  "qwen3.5-9b-abliterated": listPrice(0, 0, 0, 0),
  "qwen4-35b-a3b-uncensored": listPrice(0, 0, 0, 0),
  "qwen4-35b-a3b-abliterated": listPrice(0, 0, 0, 0),
  ...VENDOR_CHAT_PRICES,
};

export const CHAT_MODEL_ALIASES: Record<string, string> = {
  "gemini-4-hydrogen-sonar": "gemini-4-hydrogen",
  "gemini-pro-orchestrator-neon": "gemini-4-neon",
  "subq-savant-latest": "subq-savant-1.4",
  "subq-snap-latest": "subq-snap-1.2",
  ...Object.fromEntries(MODEL_PRICE_ALIASES.map((a) => [a.alias, a.target])),
};

function hasOwn<T>(obj: Record<string, T> | Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function hasChatModelPrice(id: string): boolean {
  return (fetchedChatPriceLookup?.(id) ?? hasOwn(CHAT_MODEL_PRICES, id)) !== undefined;
}

/** Exact model ids are ALWAYS checked before stripping date snapshots
 * (`-YYYYMMDD` / `@YYYYMMDD`), effort, tier, thinking, control, or variant
 * suffixes (`-low`, `-medium`, `-high`, `-xhigh`, `-tiered-high`, `-thinking`,
 * `-control`, `-free`, `:free`, `:global`, etc.); provider path prefixes
 * (`openai/`, `anthropic/`, `gemini/`) are dropped first. */
export function normaliseChatModelId(model: string): string {
  const exact = normaliseModelId(model);
  const exactAliased = hasOwn(CHAT_MODEL_ALIASES, exact) ?? exact;
  if (hasChatModelPrice(exactAliased)) return exactAliased;
  const base = exact.replace(/(?:-\d{8}|@\d{8})$/, "");
  const aliased = hasOwn(CHAT_MODEL_ALIASES, base) ?? base;
  if (hasChatModelPrice(aliased)) return aliased;
  if (aliased.startsWith("gemini-")) {
    const unsuffixed = aliased.replace(/(?:-(?:minimal|low|medium|high|xhigh|max|thinking|tiered|control))+$/, "");
    if (unsuffixed !== aliased) {
      const target = hasOwn(CHAT_MODEL_ALIASES, unsuffixed) ?? unsuffixed;
      if (hasChatModelPrice(target)) return target;
    }
  }
  const stripped = aliased.replace(/(?:\[1m\]|-latest|-free|:free|:global)+$/, "");
  if (stripped !== aliased) {
    const target = hasOwn(CHAT_MODEL_ALIASES, stripped) ?? stripped;
    if (hasChatModelPrice(target)) return target;
  }
  return aliased;
}

let fetchedChatPriceLookup: ((normalisedId: string) => ListModelPrice | undefined) | undefined;
let fetchedBedrockPriceLookup: ((model: string) => BedrockModelPrice | undefined) | undefined;
let fetchedOpencodePriceLookup: ((normalisedId: string) => ListModelPrice | undefined) | undefined;

/** Installs the fetched price list (see model-price-source.ts) as the first
 * lookup for chat models; CHAT_MODEL_PRICES stays the offline fallback. */
export function setFetchedChatPriceLookup(fn: ((normalisedId: string) => ListModelPrice | undefined) | undefined): void {
  fetchedChatPriceLookup = fn;
}

/** Installs the fetched Bedrock price table (see model-price-source.ts) as the
 * first lookup for Bedrock regional/inference-profile ids. */
export function setFetchedBedrockPriceLookup(fn: ((model: string) => BedrockModelPrice | undefined) | undefined): void {
  fetchedBedrockPriceLookup = fn;
}

/** Installs the fetched OpenCode Go live catalog (see model-price-source.ts)
 * as the first lookup for OpenCode Go models. */
export function setFetchedOpencodePriceLookup(fn: ((normalisedId: string) => ListModelPrice | undefined) | undefined): void {
  fetchedOpencodePriceLookup = fn;
}

const OPENAI_LONG_CONTEXT_MODELS = new Set([
  "gpt-5.4",
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
]);

const GROK_LONG_CONTEXT_MODELS = new Set([
  "grok-4.3",
  "grok-4.5",
  "grok-4.6",
  "grok-4.7",
  "grok-build-latest",
  "grok-4.20-multi-agent-0309",
  "grok-4.20-0309-reasoning",
  "grok-4.20-0309-non-reasoning",
]);

/** Values one token tally at chat list rates (see CHAT_MODEL_PRICES).
 * Applies vendor long-context prompt tiers when a single request's prompt
 * (`inputTokens + cacheReadTokens + cacheWriteTokens`) crosses the model's
 * threshold, and prices Anthropic 1-hour ephemeral cache writes (`cacheWrite1hTokens`,
 * clamped to `cacheWriteTokens`) at 2x the input rate.
 * Returns undefined for models with no entry: reporting callers surface
 * that honestly rather than inventing a price. */
export function estimateChatModelTokenCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
  cacheWrite1hTokens?: number,
): number | undefined {
  const id = normaliseChatModelId(model);
  const price = fetchedChatPriceLookup?.(id) ?? hasOwn(CHAT_MODEL_PRICES, id);
  if (!price) return undefined;

  let usdPer1mInput = price.usdPer1mInput;
  let usdPer1mOutput = price.usdPer1mOutput;
  let usdPer1mCacheRead = price.usdPer1mCacheRead;
  let usdPer1mCacheWrite = price.usdPer1mCacheWrite;

  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  if (OPENAI_LONG_CONTEXT_MODELS.has(id) && promptTokens > 272_000) {
    usdPer1mInput *= 2;
    usdPer1mOutput *= 1.5;
    usdPer1mCacheRead *= 2;
    usdPer1mCacheWrite *= 2;
  } else if (id === "claude-haiku-5-5" && promptTokens > 100_000) {
    usdPer1mInput = 0.5;
    usdPer1mOutput = 2.5;
    usdPer1mCacheRead = 0.05;
    usdPer1mCacheWrite = 0.625;
  } else if (GROK_LONG_CONTEXT_MODELS.has(id) && promptTokens >= 200_000) {
    usdPer1mInput *= 2;
    usdPer1mOutput *= 2;
    usdPer1mCacheRead *= 2;
    usdPer1mCacheWrite *= 2;
  }

  const isAnthropic = id.startsWith("claude-") || id.startsWith("anthropic/");
  const w1 = isAnthropic && cacheWrite1hTokens !== undefined && cacheWrite1hTokens > 0
    ? Math.min(cacheWrite1hTokens, Math.max(0, cacheWriteTokens))
    : 0;
  const w5 = cacheWriteTokens - w1;

  return (
    inputTokens * usdPer1mInput +
    outputTokens * usdPer1mOutput +
    cacheReadTokens * usdPer1mCacheRead +
    w5 * usdPer1mCacheWrite +
    w1 * (2 * usdPer1mInput)
  ) / 1_000_000;
}

/** Estimate usage with separate input, output, cache read and cache write
 * counts. Use the input rate for cache writes and the cached-input rate for
 * cache reads. */
export function estimateDetailedModelTokenCost(
  provider: keyof typeof PROVIDER_PRICES,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | undefined {
  const prices = PROVIDER_PRICES[provider];
  const modelId = provider === "opencode-go" ? normaliseOpencodeGoModelId(model) : normaliseModelId(model);
  // Owner rule (5 Dec 2026): price OpenCode and OpenCode Go requests at the
  // vendor's API list price (including long-context tiers) first; OpenCode Go
  // live catalog / offline table is fallback only when no vendor price exists.
  if (provider === "opencode-go" || provider === "opencode") {
    const target = normaliseOpencodeGoModelId(model);
    for (const candidate of resolveOpencodeVendorCandidates(model)) {
      const vendorCost = estimateChatModelTokenCost(candidate, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens);
      if (vendorCost !== undefined) return vendorCost;
    }
    const dynamic = fetchedOpencodePriceLookup?.(target);
    if (dynamic) {
      return (
        inputTokens * dynamic.usdPer1mInput +
        cacheWriteTokens * dynamic.usdPer1mCacheWrite +
        outputTokens * dynamic.usdPer1mOutput +
        cacheReadTokens * dynamic.usdPer1mCacheRead
      ) / 1_000_000;
    }
    const useTable = provider !== "opencode" || target.startsWith("glm-");
    const price = useTable && Object.hasOwn(prices, target) ? prices[target] : undefined;
    if (price) {
      return (
        (inputTokens + cacheWriteTokens) * price.cost_per_1m_in +
        outputTokens * price.cost_per_1m_out +
        cacheReadTokens * price.cost_per_1m_in_cached
      ) / 1_000_000;
    }
    return undefined;
  }
  const zaiMatch = provider === "zai" ? lookupZaiModelPrice(model) : undefined;
  const price = zaiMatch ? zaiMatch.price : (Object.hasOwn(prices, modelId) ? prices[modelId] : undefined);
  if (price) {
    return (
      (inputTokens + cacheWriteTokens) * price.cost_per_1m_in +
      outputTokens * price.cost_per_1m_out +
      cacheReadTokens * price.cost_per_1m_in_cached
    ) / 1_000_000;
  }
  return undefined;
}
