import type { PricingModelRow, PricingSource } from "../types/api";
import { sortedListField } from "./url-state-core";

/** Pure model for the Pricing page: URL query state, filtering, sorting, and rate formatting. */

export type PricingSortKey =
  | "provider"
  | "model"
  | "inputPer1M"
  | "outputPer1M"
  | "cacheReadPer1M"
  | "cacheWritePer1M"
  | "source";

export type PricingSortDir = "asc" | "desc";

export interface PricingQueryState {
  /** Several providers can be on at once, in one sorted comma list in the URL. Empty means all. */
  provider: string[];
  q: string;
  unpriced: boolean;
  /** "Used models only": absent from the URL means on, `?used=0` means off. */
  usedOnly: boolean;
  sort: PricingSortKey;
  dir: PricingSortDir;
}

const VALID_SORT_KEYS: readonly PricingSortKey[] = [
  "provider",
  "model",
  "inputPer1M",
  "outputPer1M",
  "cacheReadPer1M",
  "cacheWritePer1M",
  "source",
];

export const DEFAULT_PRICING_QUERY: PricingQueryState = {
  provider: [],
  q: "",
  unpriced: false,
  usedOnly: true,
  sort: "provider",
  dir: "asc",
};

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  subq: "SubQ",
  grok: "Grok",
  kimi: "Kimi",
  zai: "Z.AI",
  opencode: "OpenCode",
  bedrock: "Bedrock",
  localllm: "Local LLM",
  basalt: "Basalt",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  mistral: "Mistral",
  minimax: "MiniMax",
  meta: "Meta",
  cohere: "Cohere",
  perplexity: "Perplexity",
  other: "Other",
};

export const SOURCE_LABELS: Record<PricingSource, string> = {
  litellm: "LiteLLM",
  "models-dev": "models.dev",
  "opencode-go": "OpenCode Go",
  fallback: "Fallback",
  alias: "Alias",
  unpriced: "Unpriced",
};

const SOURCE_ORDER: Record<PricingSource, number> = {
  unpriced: 0,
  litellm: 1,
  "models-dev": 2,
  "opencode-go": 3,
  fallback: 4,
  alias: 5,
};

export function providerDisplayLabel(provider: string): string {
  const key = provider.trim().toLowerCase();
  if (key in PROVIDER_LABELS) return PROVIDER_LABELS[key]!;
  return key.length > 0 ? key.charAt(0).toUpperCase() + key.slice(1) : "Other";
}

/** The shared list field: trimmed, no repeat, sorted. */
const PROVIDER_LIST = sortedListField();

/** A comma list of providers: trimmed, lower case, with no repeat, sorted. */
function readProviderList(raw: string | null): string[] {
  return PROVIDER_LIST.parse((raw ?? "").toLowerCase()) ?? [];
}

export function readPricingQuery(params: URLSearchParams): PricingQueryState {
  const rawSort = params.get("sort") ?? "";
  const sort: PricingSortKey = (VALID_SORT_KEYS as readonly string[]).includes(rawSort)
    ? (rawSort as PricingSortKey)
    : DEFAULT_PRICING_QUERY.sort;
  const dir: PricingSortDir = params.get("dir") === "desc" ? "desc" : "asc";
  return {
    provider: readProviderList(params.get("provider")),
    q: params.get("q") ?? "",
    unpriced: params.get("unpriced") === "1",
    usedOnly: params.get("used") !== "0",
    sort,
    dir,
  };
}

export function buildPricingSearch(state: PricingQueryState): URLSearchParams {
  const out = new URLSearchParams();
  if (state.provider.length > 0) out.set("provider", PROVIDER_LIST.format(state.provider));
  if (state.q.trim()) out.set("q", state.q);
  if (state.unpriced) out.set("unpriced", "1");
  if (!state.usedOnly) out.set("used", "0");
  if (state.sort !== DEFAULT_PRICING_QUERY.sort) out.set("sort", state.sort);
  if (state.dir !== DEFAULT_PRICING_QUERY.dir) out.set("dir", state.dir);
  return out;
}

export function withPricingQuery(params: URLSearchParams, patch: Partial<PricingQueryState>): URLSearchParams {
  return buildPricingSearch({ ...readPricingQuery(params), ...patch });
}

export function hasPricingFilters(state: PricingQueryState): boolean {
  return state.provider.length > 0 || state.q.trim() !== "" || state.unpriced;
}

export function nextSortState(current: PricingQueryState, column: PricingSortKey): Pick<PricingQueryState, "sort" | "dir"> {
  if (current.sort === column) {
    return { sort: column, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  const numeric = column === "inputPer1M" || column === "outputPer1M" || column === "cacheReadPer1M" || column === "cacheWritePer1M";
  return { sort: column, dir: numeric ? "desc" : "asc" };
}

/** Format a USD per 1M token rate, keeping small fractional rates exact. */
export function formatTokenRate(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "-";
  if (value === 0) return "$0.00";
  if (value >= 0.01) {
    const fixed = value.toFixed(4).replace(/(\.\d{2,}?)0+$/, "$1");
    return `$${fixed}`;
  }
  const small = value.toFixed(6).replace(/0+$/, "");
  return `$${small}`;
}

function compareNullableNumber(a: number | null, b: number | null, dir: PricingSortDir): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === "asc" ? a - b : b - a;
}

/** Whether the "Used models only" filter applies. It cannot apply without usage data: every row then shows. */
export function effectiveUsedOnly(query: Pick<PricingQueryState, "usedOnly">, usageAvailable: boolean): boolean {
  return query.usedOnly && usageAvailable;
}

/** The rows that pass the "Used models only" filter. Counts and the table both start from these. */
export function applyUsedFilter(rows: readonly PricingModelRow[], usedOnly: boolean): PricingModelRow[] {
  return usedOnly ? rows.filter((row) => row.used) : [...rows];
}

/** The chip numbers of the provider bar: the "All" count and one count per provider, over the rows of the current view ("Used models only" applies). */
export function providerChipCounts(rows: readonly PricingModelRow[], usedOnly: boolean): { all: number; byProvider: Map<string, number> } {
  const view = applyUsedFilter(rows, usedOnly);
  const byProvider = new Map<string, number>();
  for (const row of view) byProvider.set(row.provider, (byProvider.get(row.provider) ?? 0) + 1);
  return { all: view.length, byProvider };
}

export function filterAndSortPricingRows(rows: readonly PricingModelRow[], query: PricingQueryState): PricingModelRow[] {
  const needle = query.q.trim().toLowerCase();
  const filtered = rows.filter((row) => {
    if (query.usedOnly && !row.used) return false;
    if (query.provider.length > 0 && !query.provider.includes(row.provider)) return false;
    if (query.unpriced && row.source !== "unpriced") return false;
    if (needle) {
      const hit =
        row.model.toLowerCase().includes(needle) ||
        row.provider.toLowerCase().includes(needle) ||
        providerDisplayLabel(row.provider).toLowerCase().includes(needle) ||
        (row.resolvedTo?.toLowerCase().includes(needle) ?? false) ||
        row.source.toLowerCase().includes(needle);
      if (!hit) return false;
    }
    return true;
  });

  const sign = query.dir === "asc" ? 1 : -1;
  return [...filtered].sort((a, b) => {
    let cmp = 0;
    switch (query.sort) {
      case "provider":
        cmp = a.provider.localeCompare(b.provider) * sign;
        break;
      case "model":
        cmp = a.model.localeCompare(b.model) * sign;
        break;
      case "inputPer1M":
        cmp = compareNullableNumber(a.inputPer1M, b.inputPer1M, query.dir);
        break;
      case "outputPer1M":
        cmp = compareNullableNumber(a.outputPer1M, b.outputPer1M, query.dir);
        break;
      case "cacheReadPer1M":
        cmp = compareNullableNumber(a.cacheReadPer1M, b.cacheReadPer1M, query.dir);
        break;
      case "cacheWritePer1M":
        cmp = compareNullableNumber(a.cacheWritePer1M, b.cacheWritePer1M, query.dir);
        break;
      case "source":
        cmp = (SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source]) * sign;
        break;
    }
    if (cmp !== 0) return cmp;
    return a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
  });
}
