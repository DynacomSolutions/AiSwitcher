import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { aisHome } from "../shared/ais-home.ts";
import {
  type ListModelPrice,
  normaliseBedrockModelId,
  normaliseChatModelId,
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
  opencodePrices?: Readonly<Record<string, readonly [number, number, number, number]>>;
}

interface CacheFile {
  fetchedAt: number;
  prices: Record<string, PriceTuple>;
  sources?: Record<string, DynamicPricingSource>;
  bedrockPrices?: Record<string, PriceTuple>;
  opencodePrices?: Record<string, PriceTuple>;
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

function roundRate(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function isPositiveTuple(t: PriceTuple | undefined): boolean {
  return t !== undefined && (t[0] > 0 || t[1] > 0);
}

function shouldReplaceTuple(existing: PriceTuple | undefined, next: PriceTuple, higherPriority: boolean): boolean {
  if (!existing) return true;
  const existingPos = isPositiveTuple(existing);
  const nextPos = isPositiveTuple(next);
  if (nextPos && !existingPos) return true;
  if (!nextPos && existingPos) return false;
  return higherPriority;
}

/** Follows LiteLLM `alias_of` chains safely (cycle-protected, bounded depth). */
function resolveLitellmEntry(doc: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  let cur = key;
  const seen = new Set<string>();
  for (let depth = 0; depth < 10; depth++) {
    if (seen.has(cur)) return undefined;
    seen.add(cur);
    const raw = doc[cur];
    if (!raw || typeof raw !== "object") return undefined;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.alias_of === "string" && entry.alias_of in doc) {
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
  const cr = typeof e.cache_read_input_token_cost === "number" && Number.isFinite(e.cache_read_input_token_cost) && e.cache_read_input_token_cost >= 0
    ? e.cache_read_input_token_cost
    : inp;
  const cw = typeof e.cache_creation_input_token_cost === "number" && Number.isFinite(e.cache_creation_input_token_cost) && e.cache_creation_input_token_cost > 0
    ? e.cache_creation_input_token_cost
    : inp;
  return [roundRate(inp * 1e6), roundRate(outp * 1e6), roundRate(cr * 1e6), roundRate(cw * 1e6)];
}

/** Reduces the LiteLLM document to per-million prices keyed by normalised id.
 * Follows `alias_of` links and accepts bare ids plus first-party vendor
 * prefixes (`anthropic/`, `openai/`, `gemini/`, `xai/`, `moonshot/`, `zai/`,
 * `zhipu/`, `zhipuai/`, `dashscope/`, `deepseek/`, `minimax/`, `mistral/`,
 * `cohere/`). Bare ids win over prefixed ids, and non-zero prices beat `$0`
 * placeholders. */
export function parseLitellmPrices(doc: unknown): Record<string, PriceTuple> {
  const out: Record<string, PriceTuple> = {};
  const fromBare = new Set<string>();
  if (!doc || typeof doc !== "object") return out;
  const record = doc as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const slash = key.indexOf("/");
    const isBare = slash === -1;
    if (!isBare && !LITELLM_VENDOR_PREFIX_RE.test(key)) continue;
    const e = resolveLitellmEntry(record, key);
    if (!e) continue;
    const tuple = litellmEntryToTuple(e);
    if (!tuple) continue;
    const id = normaliseChatModelId(key);
    const existing = out[id];
    const higher = isBare && !fromBare.has(id);
    if (!shouldReplaceTuple(existing, tuple, higher)) continue;
    out[id] = tuple;
    if (isBare) fromBare.add(id);
  }
  return out;
}

/** Extracts Bedrock-specific regional/inference-profile entries from LiteLLM,
 * preserving full lowercased ids such as `us.amazon.ergo-1.0`. */
export function parseLitellmBedrockPrices(doc: unknown): Record<string, PriceTuple> {
  const out: Record<string, PriceTuple> = {};
  if (!doc || typeof doc !== "object") return out;
  const record = doc as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!BEDROCK_KEY_RE.test(key)) continue;
    const e = resolveLitellmEntry(record, key);
    if (!e) continue;
    const tuple = litellmEntryToTuple(e);
    if (!tuple) continue;
    const id = key.replace(/^bedrock\//i, "").trim().toLowerCase();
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
 * `amazon-bedrock` regional prices, and `opencode-go` prices (USD / 1M). */
export function parseModelsDevPrices(doc: unknown): ParsedModelsDevCatalog {
  const chat: Record<string, PriceTuple> = {};
  const bedrock: Record<string, PriceTuple> = {};
  const opencode: Record<string, PriceTuple> = {};
  if (!doc || typeof doc !== "object") return { chat, bedrock, opencode };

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

      if (isBedrock) {
        const id = modelKey.trim().toLowerCase();
        if (shouldReplaceTuple(bedrock[id], tuple, false)) bedrock[id] = tuple;
      } else if (isOpencode) {
        const id = normaliseChatModelId(modelKey);
        if (shouldReplaceTuple(opencode[id], tuple, false)) opencode[id] = tuple;
      } else {
        const id = normaliseChatModelId(modelKey);
        if (shouldReplaceTuple(chat[id], tuple, false)) chat[id] = tuple;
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

/** Parses `https://opencode.ai/inference/go/v1/models` into USD / 1M tuples. */
export function parseOpencodeGoPrices(doc: unknown): Record<string, PriceTuple> {
  const out: Record<string, PriceTuple> = {};
  if (!doc || typeof doc !== "object") return out;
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
    const id = normaliseChatModelId(item.id);
    if (shouldReplaceTuple(out[id], tuple, false)) out[id] = tuple;
  }
  return out;
}

export interface MergedDynamicPrices {
  prices: Record<string, PriceTuple>;
  sources: Record<string, DynamicPricingSource>;
  bedrockPrices: Record<string, PriceTuple>;
  opencodePrices: Record<string, PriceTuple>;
}

/** Merges LiteLLM, models.dev, and OpenCode Go catalogs with deterministic
 * first-party priority: LiteLLM > models.dev first-party > OpenCode Go >
 * models.dev opencode-go. A non-zero price always beats a `$0` placeholder. */
export function mergeDynamicPrices(input: {
  litellm?: Record<string, PriceTuple>;
  litellmBedrock?: Record<string, PriceTuple>;
  modelsDev?: ParsedModelsDevCatalog;
  opencodeGo?: Record<string, PriceTuple>;
}): MergedDynamicPrices {
  const prices: Record<string, PriceTuple> = {};
  const sources: Record<string, DynamicPricingSource> = {};
  const bedrockPrices: Record<string, PriceTuple> = {};
  const opencodePrices: Record<string, PriceTuple> = {};

  const applyChat = (table: Record<string, PriceTuple> | undefined, source: DynamicPricingSource) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (!shouldReplaceTuple(prices[id], tuple, false)) continue;
      prices[id] = tuple;
      sources[id] = source;
    }
  };

  applyChat(input.litellm, "litellm");
  applyChat(input.modelsDev?.chat, "models-dev");
  applyChat(input.opencodeGo, "opencode-go");
  applyChat(input.modelsDev?.opencode, "models-dev");

  const applyBedrock = (table: Record<string, PriceTuple> | undefined) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (shouldReplaceTuple(bedrockPrices[id], tuple, false)) bedrockPrices[id] = tuple;
    }
  };
  applyBedrock(input.litellmBedrock);
  applyBedrock(input.modelsDev?.bedrock);

  const applyOpencode = (table: Record<string, PriceTuple> | undefined) => {
    if (!table) return;
    for (const [id, tuple] of Object.entries(table)) {
      if (shouldReplaceTuple(opencodePrices[id], tuple, false)) opencodePrices[id] = tuple;
    }
  };
  applyOpencode(input.opencodeGo);
  applyOpencode(input.modelsDev?.opencode);

  return { prices, sources, bedrockPrices, opencodePrices };
}

export interface FetchDynamicPricesUrls {
  litellmUrl?: string;
  modelsDevUrl?: string;
  opencodeGoUrl?: string;
}

/** Fetches all configured dynamic pricing sources in parallel and merges them.
 * Succeeds if at least one source yields valid rates. */
export async function fetchMergedDynamicPrices(
  doFetch: typeof fetch,
  urls: FetchDynamicPricesUrls = {},
  init?: RequestInit,
): Promise<{ merged: MergedDynamicPrices; errors: string[] }> {
  const litellmUrl = urls.litellmUrl ?? MODEL_PRICES_URL;
  const modelsDevUrl = urls.modelsDevUrl ?? MODELS_DEV_URL;
  const opencodeGoUrl = urls.opencodeGoUrl ?? OPENCODE_GO_MODELS_URL;

  const fetchJson = async (url: string): Promise<unknown> => {
    const res = await doFetch(url, init);
    if (!res.ok) throw new Error(`http ${res.status}`);
    return res.json();
  };

  const [litellmRes, modelsDevRes, opencodeRes] = await Promise.allSettled([
    fetchJson(litellmUrl),
    modelsDevUrl ? fetchJson(modelsDevUrl) : Promise.resolve(undefined),
    opencodeGoUrl ? fetchJson(opencodeGoUrl) : Promise.resolve(undefined),
  ]);

  const errors: string[] = [];
  let litellm: Record<string, PriceTuple> | undefined;
  let litellmBedrock: Record<string, PriceTuple> | undefined;
  let modelsDev: ParsedModelsDevCatalog | undefined;
  let opencodeGo: Record<string, PriceTuple> | undefined;

  if (litellmRes.status === "fulfilled" && litellmRes.value !== undefined) {
    litellm = parseLitellmPrices(litellmRes.value);
    litellmBedrock = parseLitellmBedrockPrices(litellmRes.value);
  } else if (litellmRes.status === "rejected") {
    errors.push(`litellm: ${litellmRes.reason instanceof Error ? litellmRes.reason.message : "error"}`);
  }

  if (modelsDevRes.status === "fulfilled" && modelsDevRes.value !== undefined) {
    modelsDev = parseModelsDevPrices(modelsDevRes.value);
  } else if (modelsDevRes.status === "rejected") {
    errors.push(`models-dev: ${modelsDevRes.reason instanceof Error ? modelsDevRes.reason.message : "error"}`);
  }

  if (opencodeRes.status === "fulfilled" && opencodeRes.value !== undefined) {
    opencodeGo = parseOpencodeGoPrices(opencodeRes.value);
  } else if (opencodeRes.status === "rejected") {
    errors.push(`opencode-go: ${opencodeRes.reason instanceof Error ? opencodeRes.reason.message : "error"}`);
  }

  const merged = mergeDynamicPrices({ litellm, litellmBedrock, modelsDev, opencodeGo });
  if (Object.keys(merged.prices).length === 0) {
    throw new Error(errors.length > 0 ? errors.join("; ") : "empty price list");
  }
  return { merged, errors };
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
  private prices: Record<string, PriceTuple> = {};
  private sources: Record<string, DynamicPricingSource> = {};
  private bedrockPrices: Record<string, PriceTuple> = {};
  private opencodePrices: Record<string, PriceTuple> = {};
  private fetchedAt = 0;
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
        this.prices = c.prices;
        this.sources = c.sources && typeof c.sources === "object" ? c.sources : {};
        this.bedrockPrices = c.bedrockPrices && typeof c.bedrockPrices === "object" ? c.bedrockPrices : {};
        this.opencodePrices = c.opencodePrices && typeof c.opencodePrices === "object" ? c.opencodePrices : {};
        this.fetchedAt = c.fetchedAt;
      }
    } catch {
      // No or unreadable cache: start empty; the hand table covers lookups.
    }
  }

  private toPrice(p: PriceTuple | undefined): ListModelPrice | undefined {
    return p ? { usdPer1mInput: p[0], usdPer1mOutput: p[1], usdPer1mCacheRead: p[2], usdPer1mCacheWrite: p[3] } : undefined;
  }

  /** Synchronous, network-free lookup by normalised id. Schedules a background refresh when the list is stale. */
  lookup(normalisedId: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    return this.toPrice(this.prices[normalisedId]);
  }

  /** Synchronous lookup returning both the rate and the dynamic source that supplied it. */
  lookupWithSource(normalisedId: string): { price: ListModelPrice; source: DynamicPricingSource } | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    const price = this.toPrice(this.prices[normalisedId]);
    if (!price) return undefined;
    return { price, source: this.sources[normalisedId] ?? "litellm" };
  }

  /** Synchronous lookup for AWS Bedrock regional/inference-profile model ids. */
  lookupBedrock(model: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    const full = model.trim().toLowerCase();
    const strippedRegion = normaliseBedrockModelId(model);
    const strippedVendor = strippedRegion.replace(/^(openai|anthropic|meta|amazon)\./, "");
    return this.toPrice(
      this.bedrockPrices[full] ??
      this.bedrockPrices[strippedRegion] ??
      this.bedrockPrices[strippedVendor],
    );
  }

  /** Synchronous lookup for OpenCode Go live catalog rates. */
  lookupOpencode(normalisedId: string): ListModelPrice | undefined {
    this.load();
    if (this.background) this.refreshIfStale();
    return this.toPrice(this.opencodePrices[normalisedId]);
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
      opencodePrices: this.opencodePrices,
    };
  }

  /** Starts a background refresh when the list is older than a day (and no recent attempt failed). Never throws. */
  refreshIfStale(): void {
    this.load();
    const t = this.now();
    if (this.inflight || t - this.fetchedAt < REFRESH_INTERVAL_MS || t - this.lastAttempt < RETRY_INTERVAL_MS) return;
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
      const { merged, errors } = await fetchMergedDynamicPrices(
        this.doFetch,
        { litellmUrl: this.url, modelsDevUrl: this.modelsDevUrl, opencodeGoUrl: this.opencodeGoUrl },
        { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      );
      if (errors.length > 0) {
        this.log(JSON.stringify({ event: "model_prices_partial_refresh", errors }));
      }
      this.prices = merged.prices;
      this.sources = merged.sources;
      this.bedrockPrices = merged.bedrockPrices;
      this.opencodePrices = merged.opencodePrices;
      this.fetchedAt = this.now();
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
        prices: this.prices,
        sources: this.sources,
        bedrockPrices: this.bedrockPrices,
        opencodePrices: this.opencodePrices,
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

if (modelPriceSource) {
  setFetchedChatPriceLookup((id) => modelPriceSource.lookup(id));
  setFetchedBedrockPriceLookup((model) => modelPriceSource.lookupBedrock(model));
  setFetchedOpencodePriceLookup((id) => modelPriceSource.lookupOpencode(id));
  if (process.env.AIS_CONSOLE_HA !== "1") modelPriceSource.preload();
}

/** Enables the once-a-day background refresh (gateway, usage collector). */
export function startModelPriceRefresh(): void {
  modelPriceSource?.enableBackgroundRefresh();
}
