import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { aisHome } from "../shared/ais-home.ts";
import {
  bedrockModelCandidates,
  type ListModelPrice,
  normaliseBedrockModelId,
  setFetchedBedrockPriceLookup,
  setFetchedChatPriceLookup,
  setFetchedOpencodePriceLookup,
} from "./model-pricing.ts";

/**
 * Chat model prices fetched from LiteLLM's public price list, so new models
 * are priced with no code edit. Lookups read memory only and never touch the
 * network; a refresh runs in the background at most once a day and a failed
 * refresh keeps the last good cache. CHAT_MODEL_PRICES stays the fallback.
 */
export const MODEL_PRICES_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const MODELS_DEV_URL = "https://models.dev/api.json";
export const OPENCODE_GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";
export const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** After a failed refresh, wait this long before trying again. */
export const RETRY_INTERVAL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20_000;

export type DynamicPricingSource = "litellm" | "models-dev" | "opencode-go";
export type PriceTuple = [number, number, number, number];

export interface DynamicPriceSnapshot {
  fetchedAt: number;
  prices: Readonly<Record<string, readonly [number, number, number, number]>>;
  sources?: Readonly<Record<string, DynamicPricingSource>>;
  bedrockPrices?: Readonly<Record<string, readonly [number, number, number, number]>>;
  bedrockSources?: Readonly<Record<string, DynamicPricingSource>>;
  opencodePrices?: Readonly<Record<string, readonly [number, number, number, number]>>;
  opencodeSources?: Readonly<Record<string, DynamicPricingSource>>;
}

interface CacheFile {
  fetchedAt: number;
  nextRefreshAt?: number;
  prices: Record<string, PriceTuple>;
  sources?: Record<string, DynamicPricingSource>;
  bedrockPrices?: Record<string, PriceTuple>;
  bedrockSources?: Record<string, DynamicPricingSource>;
  opencodePrices?: Record<string, PriceTuple>;
  opencodeSources?: Record<string, DynamicPricingSource>;
}

const LITELLM_VENDOR_PREFIX_RE = /^(anthropic|openai|gemini|xai|moonshot|zai|zhipu|zhipuai|dashscope|deepseek|minimax|mistral|cohere)\//;
const MODELS_DEV_FIRST_PARTY_PROVIDERS: ReadonlySet<string> = new Set([
  "anthropic",
  "openai",
  "google",
  "xai",
  "moonshotai",
  "zai",
  "zhipuai",
  "alibaba",
  "deepseek",
  "minimax",
  "mistral",
  "meta",
]);
const ALLOWED_LITELLM_MODES = new Set(["chat", "responses", "completion", "image_generation"]);
const BEDROCK_KEY_RE = /^(?:bedrock\/)?(?:(?:us|eu|apac|global|ca)\.)?(?:openai|anthropic|meta|amazon|cohere|mistral|deepseek|qwen|zai|moonshotai)\./i;

function nullProto<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function toNullProto<T>(src: unknown): Record<string, T> {
  const out = nullProto<T>();
  if (!src || typeof src !== "object" || Array.isArray(src)) return out;
  for (const [k, v] of Object.entries(src as Record<string, T>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = v;
  }
  return out;
}

function normaliseCatalogKey(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.indexOf("/");
  return (slash === -1 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
}

function roundRate(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function isPositiveTuple(t: PriceTuple | undefined): boolean {
  return t !== undefined && (t[0] > 0 || t[1] > 0);
}

function shouldReplaceTuple(existing: PriceTuple | undefined, next: PriceTuple, higherPriority: boolean): boolean {
  if (!isPositiveTuple(next)) return false;
  if (!existing || !isPositiveTuple(existing)) return true;
  return higherPriority;
}

/** Follows LiteLLM `alias_of` chains safely (cycle-protected, bounded depth). */
function resolveLitellmEntry(doc: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  let cur = key;
  const seen = new Set<string>();
  for (let depth = 0; depth < 10; depth++) {
    if (seen.has(cur)) return undefined;
    seen.add(cur);
    if (!Object.hasOwn(doc, cur)) return undefined;
    const raw = doc[cur];
    if (!raw || typeof raw !== "object") return undefined;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.alias_of === "string" && Object.hasOwn(doc, entry.alias_of)) {
      cur = entry.alias_of;
      continue;
    }
    return entry;
  }
  return undefined;
}

function litellmEntryToTuple(e: Record<string, unknown>): PriceTuple | undefined {
  const mode = typeof e.mode === "string" ? e.mode : undefined;
  if (mode !== undefined && !ALLOWED_LITELLM_MODES.has(mode)) return undefined;
  const isImage = mode === "image_generation";
  const inp = isImage && typeof e.input_cost_per_image_token === "number"
    ? e.input_cost_per_image_token
    : e.input_cost_per_token;
  const outp = isImage && typeof e.output_cost_per_image_token === "number"
    ? e.output_cost_per_image_token
    : e.output_cost_per_token;
  if (typeof inp !== "number" || typeof outp !== "number" || !Number.isFinite(inp) || !Number.isFinite(outp) || inp < 0 || outp < 0) {
    return undefined;
  }
  const cr = isImage && typeof e.cache_read_input_image_token_cost === "number" && Number.isFinite(e.cache_read_input_image_token_cost) && e.cache_read_input_image_token_cost >= 0
    ? e.cache_read_input_image_token_cost
    : typeof e.cache_read_input_token_cost === "number" && Number.isFinite(e.cache_read_input_token_cost) && e.cache_read_input_token_cost >= 0
      ? e.cache_read_input_token_cost
      : inp;
  const cw = typeof e.cache_creation_input_token_cost === "number" && Number.isFinite(e.cache_creation_input_token_cost) && e.cache_creation_input_token_cost > 0
    ? e.cache_creation_input_token_cost
    : inp;
  return [roundRate(inp * 1e6), roundRate(outp * 1e6), roundRate(cr * 1e6), roundRate(cw * 1e6)];
}

/** Reduces the LiteLLM document to per-million prices keyed by exact
 * lowercased model id (vendor prefix stripped, no suffix stripping).
 * Follows `alias_of` links and accepts bare ids plus first-party vendor
 * prefixes (`anthropic/`, `openai/`, `gemini/`, `xai/`, `moonshot/`, `zai/`,
 * `zhipu/`, `zhipuai/`, `dashscope/`, `deepseek/`, `minimax/`, `mistral/`,
 * `cohere/`). Bare ids win over prefixed ids, and `$0` placeholder tuples are
 * dropped. */
export function parseLitellmPrices(doc: unknown): Record<string, PriceTuple> {
  const out = nullProto<PriceTuple>();
  const fromBare = new Set<string>();
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  const record = doc as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const slash = key.indexOf("/");
    const isBare = slash === -1;
    if (!isBare && !LITELLM_VENDOR_PREFIX_RE.test(key)) continue;
    const e = resolveLitellmEntry(record, key);
    if (!e) continue;
    const tuple = litellmEntryToTuple(e);
    if (!tuple || !isPositiveTuple(tuple)) continue;
    const id = normaliseCatalogKey(key);
    if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue;
    const existing = out[id];
    const higher = isBare && !fromBare.has(id);
    if (!shouldReplaceTuple(existing, tuple, higher)) continue;
    out[id] = tuple;
    if (isBare) fromBare.add(id);
  }
  return out;
}

/** Extracts Bedrock-specific regional/inference-profile entries from LiteLLM,
 * preserving full lowercased ids such as `us.amazon.ergo-1.0`. Drops `$0`
 * placeholder tuples. */
export function parseLitellmBedrockPrices(doc: unknown): Record<string, PriceTuple> {
  const out = nullProto<PriceTuple>();
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  const record = doc as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!BEDROCK_KEY_RE.test(key)) continue;
    const e = resolveLitellmEntry(record, key);
    if (!e) continue;
    const tuple = litellmEntryToTuple(e);
    if (!tuple || !isPositiveTuple(tuple)) continue;
    const id = key.replace(/^bedrock\//i, "").trim().toLowerCase();
    if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue;
    if (!shouldReplaceTuple(out[id], tuple, false)) continue;
    out[id] = tuple;
  }
  return out;
}

export interface ParsedModelsDevCatalog {
  chat: Record<string, PriceTuple>;
  bedrock: Record<string, PriceTuple>;
  opencode: Record<string, PriceTuple>;
}

/** Parses `https://models.dev/api.json` into first-party chat prices,
 * `amazon-bedrock` regional prices, and `opencode-go` prices (USD / 1M).
 * Keyed by exact lowercased model id; drops `$0` placeholder tuples. */
export function parseModelsDevPrices(doc: unknown): ParsedModelsDevCatalog {
  const chat = nullProto<PriceTuple>();
  const bedrock = nullProto<PriceTuple>();
  const opencode = nullProto<PriceTuple>();
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { chat, bedrock, opencode };

  for (const [providerId, rawProvider] of Object.entries(doc as Record<string, unknown>)) {
    const isChat = MODELS_DEV_FIRST_PARTY_PROVIDERS.has(providerId);
    const isBedrock = providerId === "amazon-bedrock";
    const isOpencode = providerId === "opencode-go";
    if (!isChat && !isBedrock && !isOpencode) continue;
    if (!rawProvider || typeof rawProvider !== "object") continue;
    const models = (rawProvider as Record<string, unknown>).models;
    if (!models || typeof models !== "object") continue;

    for (const [modelKey, rawModel] of Object.entries(models as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== "object") continue;
      const cost = (rawModel as Record<string, unknown>).cost;
      if (!cost || typeof cost !== "object") continue;
      const c = cost as Record<string, unknown>;
      const inp = c.input;
      const outp = c.output;
      if (typeof inp !== "number" || typeof outp !== "number" || !Number.isFinite(inp) || !Number.isFinite(outp) || inp < 0 || outp < 0) {
        continue;
      }
      const cr = typeof c.cache_read === "number" && Number.isFinite(c.cache_read) && c.cache_read >= 0 ? c.cache_read : inp;
      const cw = typeof c.cache_write === "number" && Number.isFinite(c.cache_write) && c.cache_write > 0 ? c.cache_write : inp;
      const tuple: PriceTuple = [roundRate(inp), roundRate(outp), roundRate(cr), roundRate(cw)];
      if (!isPositiveTuple(tuple)) continue;

      if (isBedrock) {
        const id = modelKey.trim().toLowerCase();
        if (id && id !== "__proto__" && id !== "constructor" && id !== "prototype" && shouldReplaceTuple(bedrock[id], tuple, false)) {
          bedrock[id] = tuple;
        }
      } else if (isOpencode) {
        const id = normaliseCatalogKey(modelKey);
        if (id && id !== "__proto__" && id !== "constructor" && id !== "prototype" && shouldReplaceTuple(opencode[id], tuple, false)) {
          opencode[id] = tuple;
        }
      } else {
        const id = normaliseCatalogKey(modelKey);
        if (id && id !== "__proto__" && id !== "constructor" && id !== "prototype" && shouldReplaceTuple(chat[id], tuple, false)) {
          chat[id] = tuple;
        }
      }
    }
  }
  return { chat, bedrock, opencode };
}

function parseOpencodeCacheWrite(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["5m", "30m", "1h", "12h"]) {
      const v = obj[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    }
    for (const v of Object.values(obj)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    }
  }
  return fallback;
}

/** Parses `https://opencode.ai/inference/go/v1/models` into USD / 1M tuples.
 * Keyed by exact lowercased model id; drops `$0` placeholder tuples. */
export function parseOpencodeGoPrices(doc: unknown): Record<string, PriceTuple> {
  const out = nullProto<PriceTuple>();
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  const record = doc as Record<string, unknown>;
  const list = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    if (item.type === "embedding") continue;
    const cost = item.cost;
    if (!cost || typeof cost !== "object") continue;
    const text = (cost as Record<string, unknown>).text;
    if (!text || typeof text !== "object") continue;
    const input = (text as Record<string, unknown>).input;
    const output = (text as Record<string, unknown>).output;
    if (!input || typeof input !== "object" || !output || typeof output !== "object") continue;
    const inp = (input as Record<string, unknown>).price;
    const outp = (output as Record<string, unknown>).price;
    if (typeof inp !== "number" || typeof outp !== "number" || !Number.isFinite(inp) || !Number.isFinite(outp) || inp < 0 || outp < 0) {
      continue;
    }
    const cache = (input as Record<string, unknown>).cache;
    const cr = cache && typeof cache === "object" && typeof (cache as Record<string, unknown>).read === "number" &&
      Number.isFinite((cache as Record<string, unknown>).read) && ((cache as Record<string, unknown>).read as number) >= 0
      ? ((cache as Record<string, unknown>).read as number)
      : inp;
    const cw = cache && typeof cache === "object"
      ? parseOpencodeCacheWrite((cache as Record<string, unknown>).write, inp)
      : inp;
    const tuple: PriceTuple = [roundRate(inp), roundRate(outp), roundRate(cr), roundRate(cw)];
    if (!isPositiveTuple(tuple)) continue;
    const id = normaliseCatalogKey(item.id);
    if (!id || id === "__proto__" || id === "constructor" || id === "prototype") continue;
    if (shouldReplaceTuple(out[id], tuple, false)) out[id] = tuple;
  }
  return out;
}

export interface MergedDynamicPrices {
  prices: Record<string, PriceTuple>;
  sources: Record<string, DynamicPricingSource>;
  bedrockPrices: Record<string, PriceTuple>;
  bedrockSources: Record<string, DynamicPricingSource>;
  opencodePrices: Record<string, PriceTuple>;
  opencodeSources: Record<string, DynamicPricingSource>;
}

/** Merges LiteLLM and models.dev first-party catalogs into the shared vendor
 * chat table (LiteLLM > models.dev first-party), Bedrock into bedrockPrices,
 * and OpenCode Go / models.dev opencode-go strictly into opencodePrices so
 * Go-plan rates never override built-in vendor rates on a cold start. Drops
 * `$0` placeholder tuples everywhere. */
export function mergeDynamicPrices(input: {
  litellm?: Record<string, PriceTuple>;
  litellmBedrock?: Record<string, PriceTuple>;
  modelsDev?: ParsedModelsDevCatalog;
  opencodeGo?: Record<string, PriceTuple>;
}): MergedDynamicPrices {
  const prices = nullProto<PriceTuple>();
  const sources = nullProto<DynamicPricingSource>();
  const bedrockPrices = nullProto<PriceTuple>();
  const bedrockSources = nullProto<DynamicPricingSource>();
  const opencodePrices = nullProto<PriceTuple>();
  const opencodeSources = nullProto<DynamicPricingSource>();

  const applyChat = (table: Record<string, PriceTuple> | undefined, source: DynamicPricingSource) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      if (!shouldReplaceTuple(prices[id], tuple, false)) continue;
      prices[id] = tuple;
      sources[id] = source;
    }
  };

  applyChat(input.litellm, "litellm");
  applyChat(input.modelsDev?.chat, "models-dev");

  const applyBedrock = (table: Record<string, PriceTuple> | undefined, source: DynamicPricingSource) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      if (!shouldReplaceTuple(bedrockPrices[id], tuple, false)) continue;
      bedrockPrices[id] = tuple;
      bedrockSources[id] = source;
    }
  };
  applyBedrock(input.litellmBedrock, "litellm");
  applyBedrock(input.modelsDev?.bedrock, "models-dev");

  const applyOpencode = (table: Record<string, PriceTuple> | undefined, source: DynamicPricingSource) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      if (!shouldReplaceTuple(opencodePrices[id], tuple, false)) continue;
      opencodePrices[id] = tuple;
      opencodeSources[id] = source;
    }
  };
  applyOpencode(input.opencodeGo, "opencode-go");
  applyOpencode(input.modelsDev?.opencode, "models-dev");

  return { prices, sources, bedrockPrices, bedrockSources, opencodePrices, opencodeSources };
}

/** Preserves previous good entries for any source that failed in a partial
 * refresh, without overriding newly-fetched entries from healthy sources. */
export function preserveFailedSourcePrices(
  previous: DynamicPriceSnapshot | undefined,
  failedSources: ReadonlySet<DynamicPricingSource>,
  fresh: {
    litellm?: Record<string, PriceTuple>;
    litellmBedrock?: Record<string, PriceTuple>;
    modelsDev?: ParsedModelsDevCatalog;
    opencodeGo?: Record<string, PriceTuple>;
  },
): MergedDynamicPrices {
  const prevChat = (source: DynamicPricingSource): Record<string, PriceTuple> => {
    const out = nullProto<PriceTuple>();
    if (!previous || !failedSources.has(source)) return out;
    for (const [id, tuple] of Object.entries(previous.prices)) {
      if ((previous.sources && Object.hasOwn(previous.sources, id) ? previous.sources[id] : "litellm") === source) {
        out[id] = [tuple[0], tuple[1], tuple[2], tuple[3]];
      }
    }
    return out;
  };
  const prevBedrock = (source: DynamicPricingSource): Record<string, PriceTuple> => {
    const out = nullProto<PriceTuple>();
    if (!previous?.bedrockPrices || !failedSources.has(source)) return out;
    for (const [id, tuple] of Object.entries(previous.bedrockPrices)) {
      const src = previous.bedrockSources && Object.hasOwn(previous.bedrockSources, id)
        ? previous.bedrockSources[id]
        : previous.sources && Object.hasOwn(previous.sources, id)
          ? previous.sources[id]
          : "litellm";
      if (src === source) out[id] = [tuple[0], tuple[1], tuple[2], tuple[3]];
    }
    return out;
  };
  const prevOpencode = (source: DynamicPricingSource): Record<string, PriceTuple> => {
    const out = nullProto<PriceTuple>();
    if (!previous?.opencodePrices || !failedSources.has(source)) return out;
    for (const [id, tuple] of Object.entries(previous.opencodePrices)) {
      const src = previous.opencodeSources && Object.hasOwn(previous.opencodeSources, id)
        ? previous.opencodeSources[id]
        : "opencode-go";
      if (src === source) out[id] = [tuple[0], tuple[1], tuple[2], tuple[3]];
    }
    return out;
  };

  return mergeDynamicPrices({
    litellm: failedSources.has("litellm") ? prevChat("litellm") : fresh.litellm,
    litellmBedrock: failedSources.has("litellm") ? prevBedrock("litellm") : fresh.litellmBedrock,
    modelsDev: failedSources.has("models-dev")
      ? {
          chat: prevChat("models-dev"),
          bedrock: prevBedrock("models-dev"),
          opencode: prevOpencode("models-dev"),
        }
      : fresh.modelsDev,
    opencodeGo: failedSources.has("opencode-go") ? prevOpencode("opencode-go") : fresh.opencodeGo,
  });
}

export interface FetchDynamicPricesUrls {
  litellmUrl?: string;
  modelsDevUrl?: string;
  opencodeGoUrl?: string;
}

export interface FetchDynamicPricesOptions {
  /** Previous snapshot whose per-source entries are preserved when that source fails. */
  previous?: DynamicPriceSnapshot;
  /** Builds an independent AbortSignal per source so one hung catalogue cannot cancel healthy sources. */
  perSourceSignal?: () => AbortSignal;
}

/** Fetches all configured dynamic pricing sources in parallel and merges them.
 * Isolates parse errors per source, preserves previous good prices for any
 * failed source, and succeeds if at least one source yields valid rates. */
export async function fetchMergedDynamicPrices(
  doFetch: typeof fetch,
  urls: FetchDynamicPricesUrls = {},
  init?: RequestInit,
  options?: FetchDynamicPricesOptions,
): Promise<{ merged: MergedDynamicPrices; errors: string[]; failedSources: DynamicPricingSource[] }> {
  const litellmUrl = urls.litellmUrl ?? MODEL_PRICES_URL;
  const modelsDevUrl = urls.modelsDevUrl ?? MODELS_DEV_URL;
  const opencodeGoUrl = urls.opencodeGoUrl ?? OPENCODE_GO_MODELS_URL;

  const fetchJson = async (url: string): Promise<unknown> => {
    const sourceSignal = options?.perSourceSignal?.();
    const signal = sourceSignal && init?.signal
      ? AbortSignal.any([init.signal, sourceSignal])
      : sourceSignal ?? init?.signal;
    const res = await doFetch(url, signal ? { ...init, signal } : init);
    if (!res.ok) throw new Error(`http ${res.status}`);
    return res.json();
  };

  const [litellmRes, modelsDevRes, opencodeRes] = await Promise.allSettled([
    fetchJson(litellmUrl),
    modelsDevUrl ? fetchJson(modelsDevUrl) : Promise.resolve(undefined),
    opencodeGoUrl ? fetchJson(opencodeGoUrl) : Promise.resolve(undefined),
  ]);

  const errors: string[] = [];
  const failedSources: DynamicPricingSource[] = [];
  let litellm: Record<string, PriceTuple> | undefined;
  let litellmBedrock: Record<string, PriceTuple> | undefined;
  let modelsDev: ParsedModelsDevCatalog | undefined;
  let opencodeGo: Record<string, PriceTuple> | undefined;

  if (litellmRes.status === "fulfilled" && litellmRes.value !== undefined) {
    try {
      litellm = parseLitellmPrices(litellmRes.value);
      litellmBedrock = parseLitellmBedrockPrices(litellmRes.value);
      if (Object.keys(litellm).length === 0 && Object.keys(litellmBedrock).length === 0) {
        litellm = undefined;
        litellmBedrock = undefined;
        failedSources.push("litellm");
        errors.push("litellm: empty catalog (0 valid rows)");
      }
    } catch (e) {
      litellm = undefined;
      litellmBedrock = undefined;
      failedSources.push("litellm");
      errors.push(`litellm: parse error: ${e instanceof Error ? e.message : "error"}`);
    }
  } else if (litellmRes.status === "rejected") {
    failedSources.push("litellm");
    errors.push(`litellm: ${litellmRes.reason instanceof Error ? litellmRes.reason.message : "error"}`);
  }

  if (modelsDevRes.status === "fulfilled" && modelsDevRes.value !== undefined) {
    try {
      modelsDev = parseModelsDevPrices(modelsDevRes.value);
      if (
        Object.keys(modelsDev.chat).length === 0 &&
        Object.keys(modelsDev.bedrock).length === 0 &&
        Object.keys(modelsDev.opencode).length === 0
      ) {
        modelsDev = undefined;
        failedSources.push("models-dev");
        errors.push("models-dev: empty catalog (0 valid rows)");
      }
    } catch (e) {
      modelsDev = undefined;
      failedSources.push("models-dev");
      errors.push(`models-dev: parse error: ${e instanceof Error ? e.message : "error"}`);
    }
  } else if (modelsDevRes.status === "rejected") {
    failedSources.push("models-dev");
    errors.push(`models-dev: ${modelsDevRes.reason instanceof Error ? modelsDevRes.reason.message : "error"}`);
  }

  if (opencodeRes.status === "fulfilled" && opencodeRes.value !== undefined) {
    try {
      opencodeGo = parseOpencodeGoPrices(opencodeRes.value);
      if (Object.keys(opencodeGo).length === 0) {
        opencodeGo = undefined;
        failedSources.push("opencode-go");
        errors.push("opencode-go: empty catalog (0 valid rows)");
      }
    } catch (e) {
      opencodeGo = undefined;
      failedSources.push("opencode-go");
      errors.push(`opencode-go: parse error: ${e instanceof Error ? e.message : "error"}`);
    }
  } else if (opencodeRes.status === "rejected") {
    failedSources.push("opencode-go");
    errors.push(`opencode-go: ${opencodeRes.reason instanceof Error ? opencodeRes.reason.message : "error"}`);
  }

  const configuredCount = 1 + (modelsDevUrl ? 1 : 0) + (opencodeGoUrl ? 1 : 0);
  if (failedSources.length >= configuredCount) {
    const err = new Error(errors.length > 0 ? errors.join("; ") : "all price sources failed") as Error & {
      failedSources?: DynamicPricingSource[];
      errors?: string[];
    };
    err.failedSources = failedSources;
    err.errors = errors;
    throw err;
  }

  const merged = failedSources.length > 0 && options?.previous
    ? preserveFailedSourcePrices(options.previous, new Set(failedSources), { litellm, litellmBedrock, modelsDev, opencodeGo })
    : mergeDynamicPrices({ litellm, litellmBedrock, modelsDev, opencodeGo });

  if (
    Object.keys(merged.prices).length === 0 &&
    Object.keys(merged.bedrockPrices).length === 0 &&
    Object.keys(merged.opencodePrices).length === 0
  ) {
    const err = new Error(errors.length > 0 ? errors.join("; ") : "empty price list") as Error & {
      failedSources?: DynamicPricingSource[];
      errors?: string[];
    };
    err.failedSources = failedSources;
    err.errors = errors;
    throw err;
  }
  return { merged, errors, failedSources };
}

export interface PriceSourceDeps {
  fetch?: typeof fetch;
  cachePath?: string;
  url?: string;
  modelsDevUrl?: string;
  opencodeGoUrl?: string;
  now?: () => number;
  /** Receives JSON log lines for refresh failures. */
  log?: (line: string) => void;
  /** Whether lookups may start a background refresh (default true). Short CLI commands turn it off. */
  background?: boolean;
}

export class ModelPriceSource {
  private prices: Record<string, PriceTuple> = nullProto<PriceTuple>();
  private sources: Record<string, DynamicPricingSource> = nullProto<DynamicPricingSource>();
  private bedrockPrices: Record<string, PriceTuple> = nullProto<PriceTuple>();
  private bedrockSources: Record<string, DynamicPricingSource> = nullProto<DynamicPricingSource>();
  private opencodePrices: Record<string, PriceTuple> = nullProto<PriceTuple>();
  private opencodeSources: Record<string, DynamicPricingSource> = nullProto<DynamicPricingSource>();
  private fetchedAt = 0;
  private nextRefreshAt = 0;
  private lastAttempt = 0;
  private inflight: Promise<void> | undefined;
  private loaded = false;
  private background: boolean;
  private readonly doFetch: typeof fetch;
  private readonly cachePath: string;
  private readonly url: string;
  private readonly modelsDevUrl: string;
  private readonly opencodeGoUrl: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(deps: PriceSourceDeps = {}) {
    this.background = deps.background ?? true;
    this.doFetch = deps.fetch ?? fetch;
    this.cachePath = deps.cachePath ?? process.env.AIS_MODEL_PRICES_CACHE ?? join(aisHome(), "cache", "model-prices.json");
    this.url = deps.url ?? process.env.AIS_MODEL_PRICES_URL ?? MODEL_PRICES_URL;
    this.modelsDevUrl = deps.modelsDevUrl ?? (deps.url ? "" : (process.env.AIS_MODELS_DEV_URL ?? MODELS_DEV_URL));
    this.opencodeGoUrl = deps.opencodeGoUrl ?? (deps.url ? "" : (process.env.AIS_OPENCODE_GO_MODELS_URL ?? OPENCODE_GO_MODELS_URL));
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((l) => console.warn(l));
  }

  /** Reads the cache file synchronously; idempotent. */
  preload(): void {
    this.load();
  }

  /** Lets lookups start the daily background refresh; for long-running processes only. */
  enableBackgroundRefresh(): void {
    this.background = true;
    this.refreshIfStale();
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const c = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<CacheFile>;
      if (c && typeof c.fetchedAt === "number" && c.prices && typeof c.prices === "object") {
        this.prices = toNullProto<PriceTuple>(c.prices);
        this.sources = toNullProto<DynamicPricingSource>(c.sources);
        this.bedrockPrices = toNullProto<PriceTuple>(c.bedrockPrices);
        this.bedrockSources = toNullProto<DynamicPricingSource>(c.bedrockSources);
        this.opencodePrices = toNullProto<PriceTuple>(c.opencodePrices);
        this.opencodeSources = toNullProto<DynamicPricingSource>(c.opencodeSources);
        this.fetchedAt = c.fetchedAt;
        this.nextRefreshAt = typeof c.nextRefreshAt === "number" && Number.isFinite(c.nextRefreshAt) ? c.nextRefreshAt : 0;
      }
    } catch {
      // No or unreadable cache: start empty; the hand table covers lookups.
    }
  }

  private toPrice(p: PriceTuple | undefined): ListModelPrice | undefined {
    return p && isPositiveTuple(p)
      ? { usdPer1mInput: p[0], usdPer1mOutput: p[1], usdPer1mCacheRead: p[2], usdPer1mCacheWrite: p[3] }
      : undefined;
  }

  /** Synchronous, network-free lookup by normalised id. Schedules a background refresh when the list is stale. */
  lookup(normalisedId: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    return this.toPrice(Object.hasOwn(this.prices, normalisedId) ? this.prices[normalisedId] : undefined);
  }

  /** Synchronous lookup returning both the rate and the dynamic source that supplied it. */
  lookupWithSource(normalisedId: string): { price: ListModelPrice; source: DynamicPricingSource } | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    const price = this.toPrice(Object.hasOwn(this.prices, normalisedId) ? this.prices[normalisedId] : undefined);
    if (!price) return undefined;
    const source = Object.hasOwn(this.sources, normalisedId) ? this.sources[normalisedId]! : "litellm";
    return { price, source };
  }

  /** Synchronous exact-id lookup for AWS Bedrock dynamic rates (used by resolveBedrockPrice). */
  lookupBedrockExact(model: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    const key = model.trim().toLowerCase();
    return this.toPrice(Object.hasOwn(this.bedrockPrices, key) ? this.bedrockPrices[key] : undefined);
  }

  /** Synchronous lookup for AWS Bedrock regional/inference-profile model ids. */
  lookupBedrock(model: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    for (const candidate of bedrockModelCandidates(model)) {
      const price = this.toPrice(Object.hasOwn(this.bedrockPrices, candidate) ? this.bedrockPrices[candidate] : undefined);
      if (price) return price;
    }
    return undefined;
  }

  /** Synchronous lookup for OpenCode Go live catalog rates. */
  lookupOpencode(normalisedId: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    return this.toPrice(Object.hasOwn(this.opencodePrices, normalisedId) ? this.opencodePrices[normalisedId] : undefined);
  }

  /** Read-only snapshot of the loaded dynamic price tables and fetch timestamp (0 when not fetched). */
  snapshot(): DynamicPriceSnapshot {
    this.load();
    if (this.background) this.refreshIfStale();
    return {
      fetchedAt: this.fetchedAt,
      prices: this.prices,
      sources: this.sources,
      bedrockPrices: this.bedrockPrices,
      bedrockSources: this.bedrockSources,
      opencodePrices: this.opencodePrices,
      opencodeSources: this.opencodeSources,
    };
  }

  /** Starts a background refresh when the list is older than a day (or 1 hour after a partial failure). Never throws. */
  refreshIfStale(): void {
    this.load();
    const t = this.now();
    const due = this.nextRefreshAt > 0 ? t >= this.nextRefreshAt : t - this.fetchedAt >= REFRESH_INTERVAL_MS;
    if (this.inflight || !due || t - this.lastAttempt < RETRY_INTERVAL_MS) return;
    this.lastAttempt = t;
    this.inflight = this.refresh().finally(() => {
      this.inflight = undefined;
    });
  }

  /** Resolves when any running refresh has finished (tests, shutdown). */
  idle(): Promise<void> {
    return this.inflight ?? Promise.resolve();
  }

  private async refresh(): Promise<void> {
    try {
      const hasPrevious = Object.keys(this.prices).length > 0 || Object.keys(this.bedrockPrices).length > 0 || Object.keys(this.opencodePrices).length > 0;
      const previous: DynamicPriceSnapshot | undefined = hasPrevious
        ? {
            fetchedAt: this.fetchedAt,
            prices: this.prices,
            sources: this.sources,
            bedrockPrices: this.bedrockPrices,
            bedrockSources: this.bedrockSources,
            opencodePrices: this.opencodePrices,
            opencodeSources: this.opencodeSources,
          }
        : undefined;
      const { merged, errors, failedSources } = await fetchMergedDynamicPrices(
        this.doFetch,
        { litellmUrl: this.url, modelsDevUrl: this.modelsDevUrl, opencodeGoUrl: this.opencodeGoUrl },
        undefined,
        { previous, perSourceSignal: () => AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      );
      if (errors.length > 0) {
        this.log(JSON.stringify({ event: "model_prices_partial_refresh", failedSources, errors }));
      }
      this.prices = merged.prices;
      this.sources = merged.sources;
      this.bedrockPrices = merged.bedrockPrices;
      this.bedrockSources = merged.bedrockSources;
      this.opencodePrices = merged.opencodePrices;
      this.opencodeSources = merged.opencodeSources;
      const t = this.now();
      this.fetchedAt = t;
      this.nextRefreshAt = t + (errors.length > 0 ? RETRY_INTERVAL_MS : REFRESH_INTERVAL_MS);
      this.persist();
    } catch (e) {
      this.log(JSON.stringify({ event: "model_prices_refresh_failed", reason: e instanceof Error ? e.message : "error" }));
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.${process.pid}.tmp`;
      const body: CacheFile = {
        fetchedAt: this.fetchedAt,
        nextRefreshAt: this.nextRefreshAt,
        prices: this.prices,
        sources: this.sources,
        bedrockPrices: this.bedrockPrices,
        bedrockSources: this.bedrockSources,
        opencodePrices: this.opencodePrices,
        opencodeSources: this.opencodeSources,
      };
      writeFileSync(tmp, JSON.stringify(body));
      renameSync(tmp, this.cachePath);
    } catch {
      // Read-only home (pod): the in-memory list still serves this process.
    }
  }
}

/** Process-wide source. Off under `bun test` and when AIS_MODEL_PRICES=off.
 * Importing this module loads the cache synchronously but never fetches;
 * long-running processes call startModelPriceRefresh(). */
export const modelPriceSource: ModelPriceSource | undefined =
  process.env.NODE_ENV === "test" || process.env.AIS_MODEL_PRICES === "off" ? undefined : new ModelPriceSource({ background: false });

if (modelPriceSource && process.env.AIS_CONSOLE_HA !== "1") {
  setFetchedChatPriceLookup((id) => modelPriceSource.lookup(id));
  setFetchedBedrockPriceLookup((model) => modelPriceSource.lookupBedrockExact(model));
  setFetchedOpencodePriceLookup((id) => modelPriceSource.lookupOpencode(id));
  modelPriceSource.preload();
}

/** Enables the once-a-day background refresh (gateway, usage collector). */
export function startModelPriceRefresh(): void {
  modelPriceSource?.enableBackgroundRefresh();
}
