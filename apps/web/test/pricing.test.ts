import { describe, expect, test } from "bun:test";
import {
  applyUsedFilter,
  buildPricingSearch,
  DEFAULT_PRICING_QUERY,
  effectiveUsedOnly,
  filterAndSortPricingRows,
  formatTokenRate,
  hasPricingFilters,
  nextSortState,
  providerChipCounts,
  providerDisplayLabel,
  readPricingQuery,
  withPricingQuery,
} from "../src/lib/pricing";
import type { PricingModelRow } from "../src/types/api";

const SAMPLE_ROWS: PricingModelRow[] = [
  {
    model: "claude-opus-5",
    provider: "anthropic",
    inputPer1M: 5,
    outputPer1M: 25,
    cacheReadPer1M: 0.5,
    cacheWritePer1M: 6.25,
    source: "litellm",
    used: true,
  },
  {
    model: "gpt-5.6-luna",
    provider: "openai",
    inputPer1M: 0.2,
    outputPer1M: 1.2,
    cacheReadPer1M: 0.02,
    cacheWritePer1M: 0.25,
    source: "fallback",
    used: false,
  },
  {
    model: "gemini-pro-orchestrator-neon",
    provider: "gemini",
    inputPer1M: 3,
    outputPer1M: 15,
    cacheReadPer1M: 0.15,
    cacheWritePer1M: 3,
    source: "alias",
    used: true,
    resolvedTo: "gemini-4-neon",
  },
  {
    model: "kimi-k9-unpriced",
    provider: "kimi",
    inputPer1M: null,
    outputPer1M: null,
    cacheReadPer1M: null,
    cacheWritePer1M: null,
    source: "unpriced",
    used: false,
  },
];

describe("pricing URL query state", () => {
  test("reads defaults and ignores invalid sort keys", () => {
    const q = readPricingQuery(new URLSearchParams("sort=bogus&dir=sideways"));
    expect(q).toEqual({
      provider: [],
      q: "",
      unpriced: false,
      usedOnly: true,
      sort: "provider",
      dir: "asc",
    });
    expect(hasPricingFilters(q)).toBe(false);
  });

  test("round-trips filters and sort through query params", () => {
    const next = withPricingQuery(new URLSearchParams(), {
      provider: ["anthropic"],
      q: "opus",
      unpriced: true,
      usedOnly: false,
      sort: "outputPer1M",
      dir: "desc",
    });
    expect(next.toString()).toBe("provider=anthropic&q=opus&unpriced=1&used=0&sort=outputPer1M&dir=desc");
    expect(readPricingQuery(next)).toEqual({
      provider: ["anthropic"],
      q: "opus",
      unpriced: true,
      usedOnly: false,
      sort: "outputPer1M",
      dir: "desc",
    });
  });

  test("providers are a sorted comma list: one value, several, an empty item and the old single form", () => {
    expect(readPricingQuery(new URLSearchParams("provider=openai")).provider).toEqual(["openai"]);
    expect(readPricingQuery(new URLSearchParams("provider=openai%2CAnthropic%2Copenai%2C")).provider).toEqual(["anthropic", "openai"]);
    expect(readPricingQuery(new URLSearchParams("provider=")).provider).toEqual([]);
    expect(buildPricingSearch({ ...DEFAULT_PRICING_QUERY, provider: ["openai", "anthropic"] }).toString()).toBe("provider=anthropic%2Copenai");
    expect(buildPricingSearch({ ...DEFAULT_PRICING_QUERY, provider: [] }).toString()).toBe("");
  });

  test("omits default values when building query string", () => {
    expect(buildPricingSearch({ provider: [], q: "", unpriced: false, usedOnly: true, sort: "provider", dir: "asc" }).toString()).toBe("");
  });

  test("used models only is on when absent and off only for used=0", () => {
    expect(readPricingQuery(new URLSearchParams("")).usedOnly).toBe(true);
    expect(readPricingQuery(new URLSearchParams("used=1")).usedOnly).toBe(true);
    expect(readPricingQuery(new URLSearchParams("used=0")).usedOnly).toBe(false);
    expect(withPricingQuery(new URLSearchParams(), { usedOnly: false }).toString()).toBe("used=0");
    expect(withPricingQuery(new URLSearchParams("used=0"), { usedOnly: true }).toString()).toBe("");
  });
});

describe("pricing formatting and sorting", () => {
  test("formats token rates cleanly without losing small decimal precision", () => {
    expect(formatTokenRate(null)).toBe("-");
    expect(formatTokenRate(0)).toBe("$0.00");
    expect(formatTokenRate(5)).toBe("$5.00");
    expect(formatTokenRate(0.075)).toBe("$0.075");
    expect(formatTokenRate(0.0028)).toBe("$0.0028");
    expect(formatTokenRate(0.003625)).toBe("$0.003625");
  });

  test("filters by provider, search query, resolved alias target, and unpriced flag", () => {
    expect(
      filterAndSortPricingRows(SAMPLE_ROWS, { provider: ["gemini", "openai"], q: "", unpriced: false, usedOnly: false, sort: "model", dir: "asc" }).map((r) => r.provider).sort(),
    ).toEqual(["gemini", "openai"]);
    expect(
      filterAndSortPricingRows(SAMPLE_ROWS, { provider: ["openai"], q: "", unpriced: false, usedOnly: false, sort: "model", dir: "asc" }).map((r) => r.model),
    ).toEqual(["gpt-5.6-luna"]);

    expect(
      filterAndSortPricingRows(SAMPLE_ROWS, { provider: [], q: "gemini-4-neon", unpriced: false, usedOnly: false, sort: "model", dir: "asc" }).map((r) => r.model),
    ).toEqual(["gemini-pro-orchestrator-neon"]);

    expect(
      filterAndSortPricingRows(SAMPLE_ROWS, { provider: [], q: "", unpriced: true, usedOnly: false, sort: "model", dir: "asc" }).map((r) => r.model),
    ).toEqual(["kimi-k9-unpriced"]);
  });

  test("sorts numeric columns with null rates always last", () => {
    const desc = filterAndSortPricingRows(SAMPLE_ROWS, { provider: [], q: "", unpriced: false, usedOnly: false, sort: "inputPer1M", dir: "desc" });
    expect(desc.map((r) => r.model)).toEqual(["claude-opus-5", "gemini-pro-orchestrator-neon", "gpt-5.6-luna", "kimi-k9-unpriced"]);

    const asc = filterAndSortPricingRows(SAMPLE_ROWS, { provider: [], q: "", unpriced: false, usedOnly: false, sort: "inputPer1M", dir: "asc" });
    expect(asc.map((r) => r.model)).toEqual(["gpt-5.6-luna", "gemini-pro-orchestrator-neon", "claude-opus-5", "kimi-k9-unpriced"]);
  });

  test("toggles sort direction and defaults numeric columns to descending", () => {
    const base = readPricingQuery(new URLSearchParams());
    expect(nextSortState(base, "inputPer1M")).toEqual({ sort: "inputPer1M", dir: "desc" });
    expect(nextSortState({ ...base, sort: "inputPer1M", dir: "desc" }, "inputPer1M")).toEqual({ sort: "inputPer1M", dir: "asc" });
    expect(nextSortState(base, "provider")).toEqual({ sort: "provider", dir: "desc" });
  });

  test("formats provider display labels", () => {
    expect(providerDisplayLabel("anthropic")).toBe("Anthropic");
    expect(providerDisplayLabel("zai")).toBe("Z.AI");
    expect(providerDisplayLabel("custom")).toBe("Custom");
  });
});

describe("pricing used models filter", () => {
  const base = { provider: [], q: "", unpriced: false, sort: "model", dir: "asc" } as const;

  test("keeps only used rows when on", () => {
    expect(filterAndSortPricingRows(SAMPLE_ROWS, { ...base, usedOnly: true }).map((r) => r.model)).toEqual([
      "claude-opus-5",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(filterAndSortPricingRows(SAMPLE_ROWS, { ...base, usedOnly: false })).toHaveLength(4);
  });

  test("counts follow the filter and it does not apply without usage data", () => {
    expect(applyUsedFilter(SAMPLE_ROWS, true)).toHaveLength(2);
    expect(applyUsedFilter(SAMPLE_ROWS, false)).toHaveLength(4);
    expect(effectiveUsedOnly({ usedOnly: true }, false)).toBe(false);
    expect(effectiveUsedOnly({ usedOnly: true }, true)).toBe(true);
    expect(effectiveUsedOnly({ usedOnly: false }, true)).toBe(false);
  });

  test("chip counts follow the used-only view: All equals the rows the table shows and the provider chips sum to it", () => {
    for (const usedOnly of [true, false]) {
      const { all, byProvider } = providerChipCounts(SAMPLE_ROWS, usedOnly);
      expect(all).toBe(applyUsedFilter(SAMPLE_ROWS, usedOnly).length);
      expect([...byProvider.values()].reduce((n, c) => n + c, 0)).toBe(all);
    }
    expect(providerChipCounts(SAMPLE_ROWS, true).all).toBeLessThan(providerChipCounts(SAMPLE_ROWS, false).all);
  });
});
