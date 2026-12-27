import type { Hono } from "hono";
import { isReportableModel } from "../shared/model-id.ts";
import {
  AWS_BEDROCK_MODEL_PRICES,
  CHAT_MODEL_ALIASES,
  CHAT_MODEL_PRICES,
  OPENCODE_GO_MODEL_ALIASES,
  OPENCODE_GO_MODEL_PRICES,
  ZAI_MODEL_PRICES,
  isClaudeModelLabel,
  normaliseBedrockModelId,
  normaliseChatModelId,
  normaliseOpencodeGoModelId,
  routeUpstreamModel,
  MODEL_PRICE_ALIASES,
  MODEL_PRICE_SOURCES,
  ROUTE_MODEL_ALIASES,
  type ListModelPrice,
} from "../identities/model-pricing.ts";
import {
  MODEL_PRICES_URL,
  MODELS_DEV_URL,
  OPENCODE_GO_MODELS_URL,
  modelPriceSource,
  type DynamicPriceSnapshot,
  type DynamicPricingSource,
  type ModelPriceSource,
} from "../identities/model-price-source.ts";
import type { ModelsCheckReport } from "../gateway/models-check.ts";
import { isNoUsageRow } from "./gateway-usage.ts";
import type { GatewayModelUsageView } from "../gateway/usage-view.ts";

export type PricingSource = DynamicPricingSource | "fallback" | "alias" | "unpriced";

export interface PricingModelRow {
  model: string;
  provider: string;
  inputPer1M: number | null;
  outputPer1M: number | null;
  cacheReadPer1M: number | null;
  cacheWritePer1M: number | null;
  source: PricingSource;
  resolvedTo?: string;
  /** Vendor that owns the model and set the price (owner rule: priced by vendor at API list price, whatever route served it). */
  vendor?: string;
  /** Where the price was read and when, or why an alias uses its target. Set on rows of the vendor table, the aliases and the route aliases. */
  note?: string;
  /** True when this provider and model pair is in recent live usage. */
  used: boolean;
}

export interface PricingResponse {
  fetchedAt: string | null;
  litellmUrl: string;
  modelsDevUrl?: string;
  opencodeGoUrl?: string;
  litellmCount: number;
  modelsDevCount?: number;
  opencodeGoCount?: number;
  fallbackCount: number;
  aliasCount: number;
  unpricedCount: number;
  providers: string[];
  /** False when no live usage data was available (the read failed or held no models): `used` is then false on every row. */
  usageAvailable: boolean;
  models: PricingModelRow[];
  stale?: true;
  catalogueRevision?: string;
  usageRevision?: string;
  snapshotAgeSeconds?: number;
}

export const PRICING_RETRY_SECONDS = 5;
export class PricingUnavailable extends Error {}

export interface ObservedModel {
  provider: string;
  model: string;
}

export interface PricingRouteDeps {
  /** Shared snapshot reader for the portable console. */
  sharedSnapshot?: () => Promise<PricingResponse>;
  /** Override for tests; defaults to the process-wide LiteLLM price source. */
  priceSource?: Pick<ModelPriceSource, "snapshot">;
  /** Recent live usage models (provider + model); errors are caught so pricing always responds. */
  liveUsageModels?: () => Promise<readonly ObservedModel[]>;
  /** Models seen in the gateway models catalogue; errors are caught so pricing always responds. */
  liveCatalogueModels?: () => Promise<readonly ObservedModel[]>;
}

const CORE_PROVIDERS: readonly string[] = [
  "anthropic",
  "openai",
  "gemini",
  "grok",
  "kimi",
  "zai",
  "opencode",
  "subq",
  "bedrock",
  "localllm",
  "basalt",
];

const PROVIDER_ALIASES: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  xai: "grok",
  moonshot: "kimi",
  "opencode-go": "opencode",
  google: "gemini",
  "aws-bedrock": "bedrock",
};

function stripModelPrefix(model: string): string {
  const slash = model.indexOf("/");
  return (slash === -1 ? model : model.slice(slash + 1)).trim().toLowerCase();
}

/** Infer the canonical pricing provider name from a model identifier. */
export function inferPricingProvider(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  if (slash !== -1) {
    const prefix = trimmed.slice(0, slash);
    if (Object.hasOwn(PROVIDER_ALIASES, prefix)) return PROVIDER_ALIASES[prefix]!;
    if (CORE_PROVIDERS.includes(prefix)) return prefix;
  }
  const id = slash === -1 ? trimmed : trimmed.slice(slash + 1);
  if (id.startsWith("claude-")) return "anthropic";
  if (
    id.startsWith("gpt-") ||
    id.startsWith("chatgpt-") ||
    id.startsWith("codex-") ||
    /^o[134]($|[-_.])/.test(id) ||
    id.startsWith("text-embedding-") ||
    id.startsWith("davinci") ||
    id.startsWith("babbage") ||
    id.startsWith("whisper") ||
    id.startsWith("tts-") ||
    id.startsWith("dall-e")
  ) {
    return "openai";
  }
  if (
    id.startsWith("gemini-") ||
    id.startsWith("gemma-") ||
    id.startsWith("learnlm-") ||
    id.startsWith("imagen-") ||
    id.startsWith("veo-")
  ) {
    return "gemini";
  }
  if (id.startsWith("grok-")) return "grok";
  if (id.startsWith("kimi-") || id.startsWith("moonshot-")) return "kimi";
  if (id.startsWith("glm-")) return "zai";
  if (id.startsWith("subq-")) return "subq";
  if (id.startsWith("deepseek-")) return "deepseek";
  if (id.startsWith("qwen")) return "qwen";
  if (
    id.startsWith("mistral") ||
    id.startsWith("mixtral") ||
    id.startsWith("codestral") ||
    id.startsWith("pixtral") ||
    id.startsWith("ministral") ||
    id.startsWith("magistral")
  ) {
    return "mistral";
  }
  if (id.startsWith("minimax")) return "minimax";
  if (id.startsWith("llama") || id.startsWith("meta-llama")) return "meta";
  if (id.startsWith("command") || id.startsWith("c4ai-")) return "cohere";
  if (id.startsWith("sonar") || id.startsWith("pplx-")) return "perplexity";
  return "other";
}

/** Normalise a gateway or tool provider string to its canonical pricing provider name. */
export function normalisePricingProvider(rawProvider: string, model: string): string {
  const cleaned = rawProvider.trim().toLowerCase();
  if (!cleaned) return inferPricingProvider(model);
  return Object.hasOwn(PROVIDER_ALIASES, cleaned) ? PROVIDER_ALIASES[cleaned]! : cleaned;
}

function providerRank(provider: string): number {
  const idx = CORE_PROVIDERS.indexOf(provider);
  if (idx !== -1) return idx;
  if (provider === "other") return CORE_PROVIDERS.length + 1;
  return CORE_PROVIDERS.length;
}

function compareProviders(a: string, b: string): number {
  const diff = providerRank(a) - providerRank(b);
  return diff !== 0 ? diff : a.localeCompare(b);
}

/** Extract distinct (provider, model) pairs from a gateway model usage view. */
export function extractUsageObservedModels(view: GatewayModelUsageView | undefined): ObservedModel[] {
  if (!view || !view.configured || view.error) return [];
  const seen = new Set<string>();
  const out: ObservedModel[] = [];
  // A model counts as used only when its rows of one provider carry tokens or cost. A model id that every request failed
  // for (it does not exist) has requests and nothing else, and is not a used model.
  const used = new Set<string>();
  for (const row of view.rows) {
    if (isReportableModel(row.model) && !isNoUsageRow(row)) used.add(`${row.provider}\0${row.model.trim().toLowerCase()}`);
  }
  for (const row of view.rows) {
    if (!isReportableModel(row.model)) continue;
    const model = row.model.trim();
    const key = `${row.provider}\0${model.toLowerCase()}`;
    if (!used.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: row.provider, model });
  }
  return out;
}

/** Extract distinct (provider, model) pairs from a gateway models-check report. */
export function extractCatalogueObservedModels(report: ModelsCheckReport | undefined): ObservedModel[] {
  if (!report) return [];
  const seen = new Set<string>();
  const out: ObservedModel[] = [];
  const push = (provider: string, model: string) => {
    const trimmed = model.trim();
    if (!isReportableModel(trimmed)) return;
    const key = `${provider}\0${trimmed.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ provider, model: trimmed });
  };
  for (const entry of report.entries) {
    for (const model of entry.upstream.models) push(entry.provider, model);
    for (const app of entry.apps) {
      for (const model of app.list.models) push(entry.provider, model);
    }
  }
  return out;
}

function hasOwn<T>(obj: Record<string, T> | Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function lookupChatPrice(
  id: string,
  litellmPrices: Readonly<Record<string, readonly [number, number, number, number]>>,
  sources?: Readonly<Record<string, DynamicPricingSource>>,
): { price: ListModelPrice; source: DynamicPricingSource | "fallback" } | undefined {
  const fetched = hasOwn(litellmPrices, id);
  if (fetched && (fetched[0] > 0 || fetched[1] > 0)) {
    return {
      price: {
        usdPer1mInput: fetched[0],
        usdPer1mOutput: fetched[1],
        usdPer1mCacheRead: fetched[2],
        usdPer1mCacheWrite: fetched[3],
      },
      source: hasOwn(sources, id) ?? "litellm",
    };
  }
  const fallback = hasOwn(CHAT_MODEL_PRICES, id);
  if (fallback) return { price: fallback, source: "fallback" };
  return undefined;
}

function resolveChatModelTarget(
  rawModel: string,
  litellmPrices: Readonly<Record<string, readonly [number, number, number, number]>>,
  sources?: Readonly<Record<string, DynamicPricingSource>>,
): string {
  const exact = stripModelPrefix(rawModel);
  const exactAliased = hasOwn(CHAT_MODEL_ALIASES, exact) ?? exact;
  if (lookupChatPrice(exactAliased, litellmPrices, sources)) return exactAliased;
  const undated = exact.replace(/(?:-\d{8}|@\d{8})$/, "");
  if (undated !== exact) {
    const undatedAliased = hasOwn(CHAT_MODEL_ALIASES, undated) ?? undated;
    if (lookupChatPrice(undatedAliased, litellmPrices, sources)) return undatedAliased;
  }
  const normalised = normaliseChatModelId(rawModel);
  if (lookupChatPrice(normalised, litellmPrices, sources)) return normalised;
  if (normalised.startsWith("gemini-")) {
    const unsuffixed = normalised.replace(/(?:-(?:minimal|low|medium|high|xhigh|max|thinking|tiered|control))+$/, "");
    if (unsuffixed !== normalised) {
      const target = hasOwn(CHAT_MODEL_ALIASES, unsuffixed) ?? unsuffixed;
      if (lookupChatPrice(target, litellmPrices, sources)) return target;
    }
  }
  const stripped = normalised.replace(/(?:\[1m\]|-latest|-free|:free|:global)+$/, "");
  if (stripped !== normalised) {
    const target = hasOwn(CHAT_MODEL_ALIASES, stripped) ?? stripped;
    if (lookupChatPrice(target, litellmPrices, sources)) return target;
  }
  return normalised;
}

/** Build the resolved pricing table from dynamic catalogs (LiteLLM, models.dev, OpenCode Go), built-in fallbacks, aliases, and live observed models. */
export function buildPricingResponse(
  snapshot: DynamicPriceSnapshot,
  observedModels: readonly ObservedModel[] = [],
  usageModels: readonly ObservedModel[] = [],
): PricingResponse {
  const rows = new Map<string, PricingModelRow>();
  const setRow = (row: Omit<PricingModelRow, "used">) => {
    rows.set(`${row.provider}\0${row.model.toLowerCase()}`, { ...row, used: false });
  };
  const dynamicSources = snapshot.sources;
  const dynamicBedrockSources = snapshot.bedrockSources;
  const dynamicOpencodeSources = snapshot.opencodeSources;

  // 1. Live dynamic prices (LiteLLM > models.dev > OpenCode Go).
  for (const [model, tuple] of Object.entries(snapshot.prices)) {
    const provider = inferPricingProvider(model);
    setRow({
      model,
      provider,
      inputPer1M: tuple[0],
      outputPer1M: tuple[1],
      cacheReadPer1M: tuple[2],
      cacheWritePer1M: tuple[3],
      source: hasOwn(dynamicSources, model) ?? "litellm",
    });
  }

  // 2. Built-in chat fallback table (kept when dynamic sources have no entry).
  for (const [model, price] of Object.entries(CHAT_MODEL_PRICES)) {
    const provider = inferPricingProvider(model);
    const key = `${provider}\0${model.toLowerCase()}`;
    if (rows.has(key)) continue;
    setRow({
      model,
      provider,
      inputPer1M: price.usdPer1mInput,
      outputPer1M: price.usdPer1mOutput,
      cacheReadPer1M: price.usdPer1mCacheRead,
      cacheWritePer1M: price.usdPer1mCacheWrite,
      source: "fallback",
    });
  }

  // 3. Built-in chat model aliases.
  for (const [alias, target] of Object.entries(CHAT_MODEL_ALIASES)) {
    const provider = inferPricingProvider(alias);
    const resolved = lookupChatPrice(target, snapshot.prices, dynamicSources);
    setRow({
      model: alias,
      provider,
      inputPer1M: resolved ? resolved.price.usdPer1mInput : null,
      outputPer1M: resolved ? resolved.price.usdPer1mOutput : null,
      cacheReadPer1M: resolved ? resolved.price.usdPer1mCacheRead : null,
      cacheWritePer1M: resolved ? resolved.price.usdPer1mCacheWrite : null,
      source: resolved ? "alias" : "unpriced",
      resolvedTo: target,
    });
  }

  // 4. Z.AI authoritative table (matches gateway estimateCost: ZAI_MODEL_PRICES wins over dynamic chat prices).
  for (const [model, price] of Object.entries(ZAI_MODEL_PRICES)) {
    setRow({
      model,
      provider: "zai",
      inputPer1M: price.cost_per_1m_in,
      outputPer1M: price.cost_per_1m_out,
      cacheReadPer1M: price.cost_per_1m_in_cached,
      cacheWritePer1M: price.cost_per_1m_in,
      source: "fallback",
    });
  }

  // 5. OpenCode Go rows: vendor chat list price FIRST (owner rule, 5 Dec 2026),
  // OpenCode Go live catalog / offline table as fallback only.
  const lookupOpencodeVendor = (model: string) => {
    const vendorTarget = resolveChatModelTarget(model, snapshot.prices, dynamicSources);
    const vendor = lookupChatPrice(vendorTarget, snapshot.prices, dynamicSources);
    return vendor ? { target: vendorTarget, price: vendor.price, source: vendor.source } : undefined;
  };
  const dynamicOpencode = snapshot.opencodePrices ?? {};
  for (const [model, tuple] of Object.entries(dynamicOpencode)) {
    const vendor = lookupOpencodeVendor(model);
    if (vendor) {
      setRow({
        model,
        provider: "opencode",
        inputPer1M: vendor.price.usdPer1mInput,
        outputPer1M: vendor.price.usdPer1mOutput,
        cacheReadPer1M: vendor.price.usdPer1mCacheRead,
        cacheWritePer1M: vendor.price.usdPer1mCacheWrite,
        source: vendor.target !== model.toLowerCase() ? "alias" : vendor.source,
        ...(vendor.target !== model.toLowerCase() ? { resolvedTo: vendor.target } : {}),
      });
    } else if (tuple[0] > 0 || tuple[1] > 0) {
      setRow({
        model,
        provider: "opencode",
        inputPer1M: tuple[0],
        outputPer1M: tuple[1],
        cacheReadPer1M: tuple[2],
        cacheWritePer1M: tuple[3],
        source: hasOwn(dynamicOpencodeSources, model) ?? "opencode-go",
      });
    }
  }
  for (const [model, price] of Object.entries(OPENCODE_GO_MODEL_PRICES)) {
    const key = `opencode\0${model.toLowerCase()}`;
    if (rows.has(key)) continue;
    const vendor = lookupOpencodeVendor(model);
    if (vendor) {
      setRow({
        model,
        provider: "opencode",
        inputPer1M: vendor.price.usdPer1mInput,
        outputPer1M: vendor.price.usdPer1mOutput,
        cacheReadPer1M: vendor.price.usdPer1mCacheRead,
        cacheWritePer1M: vendor.price.usdPer1mCacheWrite,
        source: vendor.target !== model.toLowerCase() ? "alias" : vendor.source,
        ...(vendor.target !== model.toLowerCase() ? { resolvedTo: vendor.target } : {}),
      });
    } else if (model.toLowerCase().startsWith("glm-")) {
      setRow({
        model,
        provider: "opencode",
        inputPer1M: price.cost_per_1m_in,
        outputPer1M: price.cost_per_1m_out,
        cacheReadPer1M: price.cost_per_1m_in_cached,
        cacheWritePer1M: price.cost_per_1m_out_cached > 0 ? price.cost_per_1m_out_cached : price.cost_per_1m_in,
        source: "fallback",
      });
    }
  }
  for (const [alias, target] of Object.entries(OPENCODE_GO_MODEL_ALIASES)) {
    const vendor = lookupChatPrice(target, snapshot.prices, dynamicSources);
    const dynamic = hasOwn(dynamicOpencode, target);
    const price = hasOwn(OPENCODE_GO_MODEL_PRICES, target);
    setRow({
      model: alias,
      provider: "opencode",
      inputPer1M: vendor ? vendor.price.usdPer1mInput : (dynamic ? dynamic[0] : (price ? price.cost_per_1m_in : null)),
      outputPer1M: vendor ? vendor.price.usdPer1mOutput : (dynamic ? dynamic[1] : (price ? price.cost_per_1m_out : null)),
      cacheReadPer1M: vendor ? vendor.price.usdPer1mCacheRead : (dynamic ? dynamic[2] : (price ? price.cost_per_1m_in_cached : null)),
      cacheWritePer1M: vendor
        ? vendor.price.usdPer1mCacheWrite
        : (dynamic ? dynamic[3] : (price ? (price.cost_per_1m_out_cached > 0 ? price.cost_per_1m_out_cached : price.cost_per_1m_in) : null)),
      source: vendor || dynamic || price ? "alias" : "unpriced",
      resolvedTo: target,
    });
  }

  // 6. AWS Bedrock on-demand table (dynamic catalog first, offline fallback second).
  const dynamicBedrock = snapshot.bedrockPrices ?? {};
  for (const [model, tuple] of Object.entries(dynamicBedrock)) {
    if (!(tuple[0] > 0 || tuple[1] > 0)) continue;
    setRow({
      model,
      provider: "bedrock",
      inputPer1M: tuple[0],
      outputPer1M: tuple[1],
      cacheReadPer1M: tuple[2],
      cacheWritePer1M: tuple[3],
      source: hasOwn(dynamicBedrockSources, model) ?? hasOwn(dynamicSources, model) ?? "litellm",
    });
  }
  for (const [model, price] of Object.entries(AWS_BEDROCK_MODEL_PRICES)) {
    const key = `bedrock\0${model.toLowerCase()}`;
    if (rows.has(key)) continue;
    setRow({
      model,
      provider: "bedrock",
      inputPer1M: price.usdPer1mInput,
      outputPer1M: price.usdPer1mOutput,
      cacheReadPer1M: price.usdPer1mCacheRead,
      cacheWritePer1M: price.usdPer1mCacheWrite,
      source: "fallback",
    });
  }

  // 7. Models seen in recent live usage or the gateway models catalogue.
  for (const observed of observedModels) {
    if (!isReportableModel(observed.model)) continue;
    const model = observed.model.trim();
    if (!model) continue;
    const provider = normalisePricingProvider(observed.provider, model);
    const key = `${provider}\0${model.toLowerCase()}`;
    if (rows.has(key)) continue;

    // A Claude name sent to a Z.ai or Kimi route is what the client sent, not what ran: show the price of the model the route serves.
    const upstream = routeUpstreamModel(provider, model);
    if (upstream !== model) {
      const zaiPrice = provider === "zai" ? hasOwn(ZAI_MODEL_PRICES, upstream) : undefined;
      const chat = zaiPrice ? undefined : lookupChatPrice(resolveChatModelTarget(upstream, snapshot.prices, dynamicSources), snapshot.prices, dynamicSources);
      const price = zaiPrice
        ? { in: zaiPrice.cost_per_1m_in, out: zaiPrice.cost_per_1m_out, cr: zaiPrice.cost_per_1m_in_cached, cw: zaiPrice.cost_per_1m_in }
        : chat
          ? { in: chat.price.usdPer1mInput, out: chat.price.usdPer1mOutput, cr: chat.price.usdPer1mCacheRead, cw: chat.price.usdPer1mCacheWrite }
          : undefined;
      setRow({
        model,
        provider,
        inputPer1M: price?.in ?? null,
        outputPer1M: price?.out ?? null,
        cacheReadPer1M: price?.cr ?? null,
        cacheWritePer1M: price?.cw ?? null,
        source: price ? "alias" : "unpriced",
        resolvedTo: upstream,
      });
      continue;
    }

    if (provider === "zai") {
      const norm = stripModelPrefix(model);
      const stripped = norm.replace(/(?:-\d{8}|@\d{8})$/, "").replace(/(-free|:free|:global)+$/, "");
      const directPrice = hasOwn(ZAI_MODEL_PRICES, norm);
      const zaiTarget = directPrice ? norm : stripped;
      const zaiPrice = directPrice ?? hasOwn(ZAI_MODEL_PRICES, stripped);
      if (zaiPrice) {
        if (zaiTarget !== model.toLowerCase()) {
          setRow({
            model,
            provider,
            inputPer1M: zaiPrice.cost_per_1m_in,
            outputPer1M: zaiPrice.cost_per_1m_out,
            cacheReadPer1M: zaiPrice.cost_per_1m_in_cached,
            cacheWritePer1M: zaiPrice.cost_per_1m_in,
            source: "alias",
            resolvedTo: zaiTarget,
          });
        }
        continue;
      }
      // A Z.ai model that the Z.ai table lacks falls to the vendor chat list below, as the gateway cost does.
    }

    if (provider === "bedrock") {
      const full = model.trim().toLowerCase();
      const strippedRegion = normaliseBedrockModelId(model);
      const strippedVendor = strippedRegion.replace(/^(openai|anthropic|meta|amazon)\./, "");
      const candidates = [full, strippedRegion, strippedVendor];
      let matched = false;
      for (const candidate of candidates) {
        const dyn = hasOwn(dynamicBedrock, candidate);
        if (dyn && (dyn[0] > 0 || dyn[1] > 0)) {
          setRow({
            model,
            provider,
            inputPer1M: dyn[0],
            outputPer1M: dyn[1],
            cacheReadPer1M: dyn[2],
            cacheWritePer1M: dyn[3],
            source: candidate !== full ? "alias" : (hasOwn(dynamicBedrockSources, candidate) ?? hasOwn(dynamicSources, candidate) ?? "litellm"),
            ...(candidate !== full ? { resolvedTo: candidate } : {}),
          });
          matched = true;
          break;
        }
      }
      if (!matched) {
        for (const candidate of candidates) {
          const staticBedrock = hasOwn(AWS_BEDROCK_MODEL_PRICES, candidate);
          if (staticBedrock) {
            setRow({
              model,
              provider,
              inputPer1M: staticBedrock.usdPer1mInput,
              outputPer1M: staticBedrock.usdPer1mOutput,
              cacheReadPer1M: staticBedrock.usdPer1mCacheRead,
              cacheWritePer1M: staticBedrock.usdPer1mCacheWrite,
              source: candidate !== full ? "alias" : "fallback",
              ...(candidate !== full ? { resolvedTo: candidate } : {}),
            });
            matched = true;
            break;
          }
        }
      }
      if (matched) continue;
    }

    if (provider === "opencode") {
      // Vendor chat list price FIRST (owner rule, 5 Dec 2026); OpenCode Go is fallback only.
      const vendor = lookupOpencodeVendor(model);
      if (vendor) {
        const isAliased = vendor.target !== model.toLowerCase();
        setRow({
          model,
          provider,
          inputPer1M: vendor.price.usdPer1mInput,
          outputPer1M: vendor.price.usdPer1mOutput,
          cacheReadPer1M: vendor.price.usdPer1mCacheRead,
          cacheWritePer1M: vendor.price.usdPer1mCacheWrite,
          source: isAliased ? "alias" : vendor.source,
          ...(isAliased ? { resolvedTo: vendor.target } : {}),
        });
        continue;
      }
      const norm = normaliseOpencodeGoModelId(model);
      const dynGo = hasOwn(dynamicOpencode, norm);
      const goPrice = hasOwn(OPENCODE_GO_MODEL_PRICES, norm);
      if (dynGo && (dynGo[0] > 0 || dynGo[1] > 0)) {
        if (norm !== model.toLowerCase()) {
          setRow({
            model,
            provider,
            inputPer1M: dynGo[0],
            outputPer1M: dynGo[1],
            cacheReadPer1M: dynGo[2],
            cacheWritePer1M: dynGo[3],
            source: "alias",
            resolvedTo: norm,
          });
        } else {
          setRow({
            model,
            provider,
            inputPer1M: dynGo[0],
            outputPer1M: dynGo[1],
            cacheReadPer1M: dynGo[2],
            cacheWritePer1M: dynGo[3],
            source: hasOwn(dynamicOpencodeSources, norm) ?? "opencode-go",
          });
        }
        continue;
      }
      if (goPrice && norm.startsWith("glm-")) {
        if (norm !== model.toLowerCase()) {
          setRow({
            model,
            provider,
            inputPer1M: goPrice.cost_per_1m_in,
            outputPer1M: goPrice.cost_per_1m_out,
            cacheReadPer1M: goPrice.cost_per_1m_in_cached,
            cacheWritePer1M: goPrice.cost_per_1m_out_cached > 0 ? goPrice.cost_per_1m_out_cached : goPrice.cost_per_1m_in,
            source: "alias",
            resolvedTo: norm,
          });
        }
        continue;
      }
    }

    if (provider === "localllm" || provider === "basalt") {
      setRow({
        model,
        provider,
        inputPer1M: 0,
        outputPer1M: 0,
        cacheReadPer1M: 0,
        cacheWritePer1M: 0,
        source: "fallback",
        vendor: provider === "basalt" ? "Basalt" : "Local LLM",
        note: "Cluster-local model ($0 per token).",
      });
      continue;
    }

    const target = resolveChatModelTarget(model, snapshot.prices, dynamicSources);
    const resolved = lookupChatPrice(target, snapshot.prices, dynamicSources);
    if (resolved) {
      const isAliased = target !== model.toLowerCase();
      setRow({
        model,
        provider,
        inputPer1M: resolved.price.usdPer1mInput,
        outputPer1M: resolved.price.usdPer1mOutput,
        cacheReadPer1M: resolved.price.usdPer1mCacheRead,
        cacheWritePer1M: resolved.price.usdPer1mCacheWrite,
        source: isAliased ? "alias" : resolved.source,
        ...(isAliased ? { resolvedTo: target } : {}),
      });
    } else {
      setRow({
        model,
        provider,
        inputPer1M: null,
        outputPer1M: null,
        cacheReadPer1M: null,
        cacheWritePer1M: null,
        source: "unpriced",
      });
    }
  }

  // Vendor and source notes for the rows that the vendor table, the model aliases and the route aliases price.
  const sourceOf = new Map(MODEL_PRICE_SOURCES.map((r) => [r.model, r]));
  const aliasOf = new Map(MODEL_PRICE_ALIASES.map((a) => [a.alias, a]));
  for (const row of rows.values()) {
    const id = row.model.toLowerCase();
    const alias = aliasOf.get(id);
    const src = sourceOf.get(id);
    if (alias) {
      row.vendor = alias.vendor;
      row.note = `Alias of ${alias.target}. ${alias.reason} Read ${alias.checked}.`;
    } else if (src && row.source === "fallback") {
      row.vendor = src.vendor;
      row.note = `${src.source}, read ${src.checked}.`;
    } else if (row.resolvedTo && ROUTE_MODEL_ALIASES[row.provider] && isClaudeModelLabel(id)) {
      row.note = `Name sent by the client. The ${row.provider} route serves ${row.resolvedTo}, so it prices as that model.`;
    }
  }

  // Mark the pairs that recent live usage holds. Junk ids never match a row.
  let usageAvailable = false;
  for (const used of usageModels) {
    if (!isReportableModel(used.model)) continue;
    usageAvailable = true;
    const model = used.model.trim();
    const row = rows.get(`${normalisePricingProvider(used.provider, model)}\0${model.toLowerCase()}`)
      ?? rows.get(`${used.provider}\0${model.toLowerCase()}`);
    if (row) row.used = true;
  }

  const models = [...rows.values()].sort(
    (a, b) => compareProviders(a.provider, b.provider) || a.model.localeCompare(b.model),
  );
  const providers = [...new Set(models.map((m) => m.provider))].sort(compareProviders);

  let litellmCount = 0;
  let modelsDevCount = 0;
  let opencodeGoCount = 0;
  let fallbackCount = 0;
  let aliasCount = 0;
  let unpricedCount = 0;
  for (const m of models) {
    if (m.source === "litellm") litellmCount++;
    else if (m.source === "models-dev") modelsDevCount++;
    else if (m.source === "opencode-go") opencodeGoCount++;
    else if (m.source === "fallback") fallbackCount++;
    else if (m.source === "alias") aliasCount++;
    else unpricedCount++;
  }

  return {
    fetchedAt: snapshot.fetchedAt > 0 ? new Date(snapshot.fetchedAt).toISOString() : null,
    litellmUrl: MODEL_PRICES_URL,
    modelsDevUrl: MODELS_DEV_URL,
    opencodeGoUrl: OPENCODE_GO_MODELS_URL,
    litellmCount,
    modelsDevCount,
    opencodeGoCount,
    fallbackCount,
    aliasCount,
    unpricedCount,
    providers,
    usageAvailable,
    models,
  };
}

const LIVE_MODELS_CACHE_MS = 60_000;

/** Register read-only GET /api/pricing on the console Hono app. */
export function registerPricingRoutes(app: Hono, deps: PricingRouteDeps = {}): void {
  let cachedUsage: { at: number; models: readonly ObservedModel[] } | undefined;

  const readLiveUsage = async (): Promise<readonly ObservedModel[]> => {
    if (!deps.liveUsageModels) return [];
    const now = Date.now();
    if (cachedUsage && now - cachedUsage.at < LIVE_MODELS_CACHE_MS) return cachedUsage.models;
    const models = await deps.liveUsageModels().catch(() => []);
    cachedUsage = { at: now, models };
    return models;
  };

  app.get("/api/pricing", async (c) => {
    const headers = { "cache-control": "no-store" };
    if (deps.sharedSnapshot) {
      try {
        return c.json(await deps.sharedSnapshot(), 200, headers);
      } catch (error) {
        if (!(error instanceof PricingUnavailable)) throw error;
        return c.json({ error: "catalogue_unavailable" }, 503, { ...headers, "retry-after": String(PRICING_RETRY_SECONDS) });
      }
    }
    const source = deps.priceSource ?? modelPriceSource;
    const snapshot = source ? source.snapshot() : { fetchedAt: 0, prices: {} };
    const [usageModels, catalogueModels] = await Promise.all([
      readLiveUsage(),
      deps.liveCatalogueModels ? deps.liveCatalogueModels().catch(() => []) : Promise.resolve([]),
    ]);
    const payload = buildPricingResponse(snapshot, [...usageModels, ...catalogueModels], usageModels);
    return c.json(payload, 200, headers);
  });
}
