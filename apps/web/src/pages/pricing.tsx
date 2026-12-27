import { ArrowDown, ArrowUp, ArrowUpDown, Search, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo } from "react";

import { useSavedSearchParams } from "@/lib/filter-preferences";
import { FilterBar } from "@/components/data";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { ProviderIcon } from "@/components/provider-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePricingQuery } from "@/hooks/queries";
import { useTicker } from "@/hooks/use-ticker";
import { relSeconds, relTime } from "@/lib/format";
import {
  applyUsedFilter,
  providerChipCounts,
  DEFAULT_PRICING_QUERY,
  effectiveUsedOnly,
  filterAndSortPricingRows,
  formatTokenRate,
  hasPricingFilters,
  nextSortState,
  providerDisplayLabel,
  readPricingQuery,
  SOURCE_LABELS,
  withPricingQuery,
  type PricingQueryState,
  type PricingSortKey,
} from "@/lib/pricing";
import { cn } from "@/lib/utils";
import type { PricingModelRow, PricingSource } from "@/types/api";

const SORT_OPTIONS: ReadonlyArray<{ key: PricingSortKey; label: string }> = [
  { key: "provider", label: "Provider" },
  { key: "model", label: "Model" },
  { key: "inputPer1M", label: "Input ($/1M)" },
  { key: "outputPer1M", label: "Output ($/1M)" },
  { key: "cacheReadPer1M", label: "Cache Read ($/1M)" },
  { key: "cacheWritePer1M", label: "Cache Write ($/1M)" },
  { key: "source", label: "Source" },
];

function SourceBadge({ row }: { row: PricingModelRow }) {
  switch (row.source) {
    case "litellm":
      return <Badge variant="success">{SOURCE_LABELS.litellm}</Badge>;
    case "models-dev":
      return <Badge variant="success">{SOURCE_LABELS["models-dev"]}</Badge>;
    case "opencode-go":
      return <Badge variant="success">{SOURCE_LABELS["opencode-go"]}</Badge>;
    case "fallback":
      return <Badge variant="secondary">{SOURCE_LABELS.fallback}</Badge>;
    case "alias":
      return (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">{SOURCE_LABELS.alias}</Badge>
          {row.resolvedTo ? (
            <span className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
              -&gt; {row.resolvedTo}
            </span>
          ) : null}
        </span>
      );
    case "unpriced":
      return (
        <Badge variant="warning" className="gap-1">
          <TriangleAlert className="size-3" aria-hidden />
          {SOURCE_LABELS.unpriced}
        </Badge>
      );
  }
}

function SortableHead({
  label,
  column,
  query,
  onSort,
  align = "left",
}: {
  label: string;
  column: PricingSortKey;
  query: PricingQueryState;
  onSort: (column: PricingSortKey) => void;
  align?: "left" | "right";
}) {
  const active = query.sort === column;
  const Icon = active ? (query.dir === "asc" ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <TableHead
      className={cn(align === "right" && "text-right")}
      aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        onClick={() => onSort(column)}
        className={cn(
          "inline-flex items-center gap-1 font-medium text-muted-foreground transition-colors hover:text-foreground",
          align === "right" && "ml-auto flex-row-reverse",
          active && "text-foreground",
        )}
      >
        <span>{label}</span>
        <Icon className="size-3.5 shrink-0" aria-hidden />
      </button>
    </TableHead>
  );
}

function MobilePricingCard({ row }: { row: PricingModelRow }) {
  return (
    <div
      className={cn(
        "space-y-2.5 rounded-lg border p-3",
        row.source === "unpriced" && "border-amber-500/40 bg-amber-500/5",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <ProviderIcon provider={row.provider} size={13} />
            <span>{providerDisplayLabel(row.provider)}</span>
          </div>
          <p className="font-mono text-sm font-medium [overflow-wrap:anywhere]">{row.model}</p>
        </div>
        <SourceBadge row={row} />
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
        <div className="flex items-baseline justify-between gap-2 rounded bg-muted/40 px-2 py-1">
          <dt className="text-muted-foreground">Input</dt>
          <dd className="font-mono tabular-nums">{formatTokenRate(row.inputPer1M)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-2 rounded bg-muted/40 px-2 py-1">
          <dt className="text-muted-foreground">Output</dt>
          <dd className="font-mono tabular-nums">{formatTokenRate(row.outputPer1M)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-2 rounded bg-muted/40 px-2 py-1">
          <dt className="text-muted-foreground">Cache read</dt>
          <dd className="font-mono tabular-nums">{formatTokenRate(row.cacheReadPer1M)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-2 rounded bg-muted/40 px-2 py-1">
          <dt className="text-muted-foreground">Cache write</dt>
          <dd className="font-mono tabular-nums">{formatTokenRate(row.cacheWritePer1M)}</dd>
        </div>
      </dl>
    </div>
  );
}

const SHAPE_KEY = "ais.pricing.shape";
type Shape = { chips: number; note: boolean };

function readShape(): Shape {
  try {
    const raw = JSON.parse(sessionStorage.getItem(SHAPE_KEY) ?? "null") as Partial<Shape> | null;
    if (raw && typeof raw.chips === "number" && raw.chips >= 0 && raw.chips < 60) return { chips: raw.chips, note: raw.note === true };
  } catch {
    // Storage blocked or bad JSON: use the default.
  }
  return { chips: 8, note: false };
}

function writeShape(shape: Shape) {
  try {
    sessionStorage.setItem(SHAPE_KEY, JSON.stringify(shape));
  } catch {
    // Storage blocked: the next visit uses the default.
  }
}

/** Same frame as the provider chips, the count line and the note line, before the data arrives. */
function PricingChipsSkeleton({ shape }: { shape: Shape }) {
  return (
    <div className="space-y-3" aria-hidden data-slot="pricing-chips">
      <div className="flex flex-wrap items-center gap-1.5">
        {Array.from({ length: shape.chips + 1 }, (_, i) => (
          <span key={i} className={cn("h-7 animate-pulse rounded-md bg-muted", i === 0 ? "w-14" : "w-[5.5rem]")} />
        ))}
      </div>
      <p className="text-meta text-transparent tabular-nums">
        <span className="animate-pulse rounded bg-muted">Showing 000 of 000</span>
      </p>
      {shape.note ? <p className="text-xs text-transparent">No recent usage data is available, so every model shows.</p> : null}
    </div>
  );
}

/** The real table head (so the first row starts where it will), with pulsing rows. A phone gets cards. */
function PricingTableSkeleton({ query, onSort }: { query: PricingQueryState; onSort: (column: PricingSortKey) => void }) {
  return (
    <div aria-busy="true" aria-label="Loading pricing table">
      <div className="hidden overflow-x-auto rounded-lg border md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHead label="Provider" column="provider" query={query} onSort={onSort} />
              <SortableHead label="Model" column="model" query={query} onSort={onSort} />
              <SortableHead label="Input ($/1M)" column="inputPer1M" query={query} onSort={onSort} align="right" />
              <SortableHead label="Output ($/1M)" column="outputPer1M" query={query} onSort={onSort} align="right" />
              <SortableHead label="Cache Read ($/1M)" column="cacheReadPer1M" query={query} onSort={onSort} align="right" />
              <SortableHead label="Cache Write ($/1M)" column="cacheWritePer1M" query={query} onSort={onSort} align="right" />
              <SortableHead label="Source" column="source" query={query} onSort={onSort} />
            </TableRow>
          </TableHeader>
          <TableBody>
            {Array.from({ length: 10 }, (_, i) => (
              <TableRow key={i}>
                {Array.from({ length: 7 }, (_, c) => (
                  <TableCell key={c}>
                    <span className="inline-block h-4 w-full max-w-24 animate-pulse rounded bg-muted" />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="space-y-2 md:hidden">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="h-[132px] animate-pulse rounded-lg border bg-muted/40" />
        ))}
      </div>
    </div>
  );
}

function StaleCatalogueAge({ updatedAt, notice = false }: { updatedAt: number; notice?: boolean }) {
  const seconds = Math.max(0, Math.round((useTicker(1000) - updatedAt) / 1000));
  const elapsed = seconds < 3 ? `${seconds}s ago` : relSeconds(seconds);
  return notice
    ? <>The price catalogue is stale. Last refreshed {elapsed}.</>
    : <span className="inline-block min-h-4 min-w-[8rem] whitespace-nowrap text-xs text-muted-foreground tabular-nums">Updated {elapsed}</span>;
}

/** The pricing keys that stick between visits. The search text stays out. */
const PRICING_SAVED_KEYS = ["provider", "unpriced", "used", "sort", "dir"] as const;

/** `/pricing` displays reference USD per 1M token rates for every known provider and model. */
export function PricingPage() {
  const pricingQuery = usePricingQuery();
  const [params, setParams] = useSavedSearchParams("pricing", PRICING_SAVED_KEYS);
  const urlQuery = readPricingQuery(params);
  const data = pricingQuery.data;
  // Without usage data the filter cannot apply: show every row and say so.
  const usageAvailable = data?.usageAvailable ?? true;
  const query: PricingQueryState = { ...urlQuery, usedOnly: effectiveUsedOnly(urlQuery, usageAvailable) };

  const updateQuery = (patch: Partial<PricingQueryState>) => {
    setParams(withPricingQuery(params, patch));
  };

  const clearFilters = () => {
    setParams(
      withPricingQuery(params, {
        provider: DEFAULT_PRICING_QUERY.provider,
        q: DEFAULT_PRICING_QUERY.q,
        unpriced: DEFAULT_PRICING_QUERY.unpriced,
      }),
    );
  };

  const handleSort = (column: PricingSortKey) => {
    updateQuery(nextSortState(query, column));
  };

  // Rows that pass "Used models only". Header counts and provider chips follow them.
  const baseRows = useMemo(() => (data ? applyUsedFilter(data.models, query.usedOnly) : []), [data, query.usedOnly]);
  const baseCounts = useMemo(() => {
    const priced: Record<PricingSource, number> = {
      litellm: 0,
      "models-dev": 0,
      "opencode-go": 0,
      fallback: 0,
      alias: 0,
      unpriced: 0,
    };
    for (const row of baseRows) priced[row.source] += 1;
    return priced;
  }, [baseRows]);
  const baseProviders = useMemo(() => (data ? data.providers.filter((p) => baseRows.some((r) => r.provider === p)) : []), [data, baseRows]);

  const chipCounts = useMemo(() => providerChipCounts(data?.models ?? [], query.usedOnly), [data, query.usedOnly]);
  const providerCounts = chipCounts.byProvider;

  const rows = useMemo(
    () => (data ? filterAndSortPricingRows(data.models, query) : []),
    [data, query.provider.join(","), query.q, query.unpriced, query.usedOnly, query.sort, query.dir],
  );

  // The loaded blocks below the filter row leave a mark, so the next visit reserves the same chip count and note line.
  const lastShape = useMemo(readShape, []);
  const hasNote = !usageAvailable || data?.stale === true;
  useEffect(() => {
    if (data) writeShape({ chips: baseProviders.length, note: hasNote });
  }, [data, baseProviders.length, hasNote]);

  const fetchedLabel = data?.fetchedAt ? `LiteLLM cache updated ${relTime(data.fetchedAt)}` : "Using built-in fallback rates";
  const catalogueTime = Date.parse(data?.catalogueRevision ?? "") || pricingQuery.dataUpdatedAt;

  return (
    <div className="min-w-0 space-y-4">
      <PageHeader
        title="Pricing"
        description="Reference token rates (USD per 1M tokens) used to estimate usage cost across providers."
        updatedAt={data?.stale ? undefined : catalogueTime || undefined}
        reserveUpdated={!data?.stale}
        actions={data?.stale ? <StaleCatalogueAge updatedAt={catalogueTime} /> : undefined}
      />

      {pricingQuery.error ? (
        <ErrorBanner message={pricingQuery.error instanceof Error ? pricingQuery.error.message : "Failed to load pricing."} />
      ) : null}

      {/* Every item is one line of 22 px, so the unpriced button (taller than text) never changes the strip height. */}
      {data ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground [&>*]:inline-flex [&>*]:h-[22px] [&>*]:items-center" data-slot="pricing-strip">
          <span>{fetchedLabel}</span>
          <span className="tabular-nums">{baseRows.length} models</span>
          <span className="tabular-nums">{baseCounts.litellm} LiteLLM</span>
          {baseCounts["models-dev"] > 0 ? <span className="tabular-nums">{baseCounts["models-dev"]} models.dev</span> : null}
          {baseCounts["opencode-go"] > 0 ? <span className="tabular-nums">{baseCounts["opencode-go"]} OpenCode Go</span> : null}
          <span className="tabular-nums">{baseCounts.fallback} fallback</span>
          <span className="tabular-nums">{baseCounts.alias} aliases</span>
          {baseCounts.unpriced > 0 ? (
            <button
              type="button"
              onClick={() => updateQuery({ unpriced: !query.unpriced })}
              className={cn(
                "gap-1 rounded-md border px-2 font-medium transition-colors",
                query.unpriced
                  ? "border-amber-500 bg-amber-500/20 text-amber-700 dark:text-amber-300"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300",
              )}
            >
              <TriangleAlert className="size-3" aria-hidden />
              <span className="tabular-nums">{baseCounts.unpriced} unpriced</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div
          aria-hidden
          className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-transparent select-none [&>*]:inline-flex [&>*]:h-[22px] [&>*]:items-center"
          data-slot="pricing-strip"
        >
          {["LiteLLM cache updated 5 minutes ago", "000 models", "000 LiteLLM", "00 fallback", "00 aliases"].map((t) => (
            <span key={t}>
              <span className="animate-pulse rounded bg-muted">{t}</span>
            </span>
          ))}
        </div>
      )}

      <FilterBar activeCount={(query.provider.length > 0 ? 1 : 0) + (query.q.trim() !== "" ? 1 : 0) + (query.unpriced ? 1 : 0)} onClear={clearFilters}>
        <div className="relative w-full min-w-48 max-w-xs shrink-0 sm:w-72">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            value={query.q}
            onChange={(e) => updateQuery({ q: e.target.value })}
            placeholder="Search models, providers, aliases"
            aria-label="Search models"
            disabled={!data}
            className="h-10 pr-8 pl-8 text-meta md:h-8"
          />
          {query.q ? (
            <button
              type="button"
              onClick={() => updateQuery({ q: "" })}
              aria-label="Clear search"
              className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
        <Select value={query.sort} onValueChange={(v) => updateQuery({ sort: v as PricingSortKey })} disabled={!data}>
          <SelectTrigger className="h-10 w-36 shrink-0 text-meta md:hidden" aria-label="Sort by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((opt) => (
              <SelectItem key={opt.key} value={opt.key}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-10 shrink-0 px-2 md:hidden"
          disabled={!data}
          aria-label={query.dir === "asc" ? "Sort descending" : "Sort ascending"}
          onClick={() => updateQuery({ dir: query.dir === "asc" ? "desc" : "asc" })}
        >
          {query.dir === "asc" ? <ArrowUp className="size-3.5" aria-hidden /> : <ArrowDown className="size-3.5" aria-hidden />}
        </Button>
        <label className="inline-flex h-10 shrink-0 items-center gap-1.5 text-xs md:h-8">
          <input
            type="checkbox"
            checked={query.usedOnly}
            disabled={!data || !usageAvailable}
            onChange={(e) => updateQuery({ usedOnly: e.target.checked })}
            className="size-3.5 accent-primary"
          />
          Used models only
        </label>
      </FilterBar>

      {data ? (
        <div className="space-y-3" data-slot="pricing-chips">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by provider">
            <Button
              type="button"
              size="sm"
              variant={query.provider.length === 0 && !query.unpriced ? "default" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => updateQuery({ provider: [], unpriced: false })}
            >
              All
              <span className="ml-1 opacity-70 tabular-nums">{chipCounts.all}</span>
            </Button>
            {baseProviders.map((provider) => {
              const active = query.provider.includes(provider);
              return (
                <Button
                  key={provider}
                  type="button"
                  size="sm"
                  variant={active ? "default" : "outline"}
                  aria-pressed={active}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  onClick={() => updateQuery({ provider: active ? query.provider.filter((p) => p !== provider) : [...query.provider, provider] })}
                >
                  <ProviderIcon provider={provider} size={12} />
                  <span>{providerDisplayLabel(provider)}</span>
                  <span className="opacity-70 tabular-nums">{providerCounts.get(provider) ?? 0}</span>
                </Button>
              );
            })}
          </div>

          <p className="text-meta text-muted-foreground tabular-nums">
            Showing {rows.length} of {baseRows.length}
          </p>
          {hasNote ? (
            <p className="text-xs text-muted-foreground">
              {data.stale ? <StaleCatalogueAge updatedAt={catalogueTime} notice /> : null}
              {data.stale && !usageAvailable ? " " : null}
              {!usageAvailable ? "No recent usage data is available, so every model shows." : null}
            </p>
          ) : null}
        </div>
      ) : (
        <PricingChipsSkeleton shape={lastShape} />
      )}

      {pricingQuery.isPending ? (
        <PricingTableSkeleton query={query} onSort={handleSort} />
      ) : !data ? null : rows.length === 0 ? (
        <EmptyState
          title="No matching models"
          description={hasPricingFilters(query) ? "No models match the active provider or search filter." : "No pricing entries are available."}
        />
      ) : (
        <>
          <div className="hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead label="Provider" column="provider" query={query} onSort={handleSort} />
                  <SortableHead label="Model" column="model" query={query} onSort={handleSort} />
                  <SortableHead label="Input ($/1M)" column="inputPer1M" query={query} onSort={handleSort} align="right" />
                  <SortableHead label="Output ($/1M)" column="outputPer1M" query={query} onSort={handleSort} align="right" />
                  <SortableHead label="Cache Read ($/1M)" column="cacheReadPer1M" query={query} onSort={handleSort} align="right" />
                  <SortableHead label="Cache Write ($/1M)" column="cacheWritePer1M" query={query} onSort={handleSort} align="right" />
                  <SortableHead label="Source" column="source" query={query} onSort={handleSort} />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow
                    key={`${row.provider}:${row.model}`}
                    className={cn(row.source === "unpriced" && "bg-amber-500/5 hover:bg-amber-500/10")}
                  >
                    <TableCell>
                      <span className="inline-flex items-center gap-1.5 text-sm">
                        <ProviderIcon provider={row.provider} size={14} />
                        <span>{providerDisplayLabel(row.provider)}</span>
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{row.model}</TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">{formatTokenRate(row.inputPer1M)}</TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">{formatTokenRate(row.outputPer1M)}</TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">{formatTokenRate(row.cacheReadPer1M)}</TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums">{formatTokenRate(row.cacheWritePer1M)}</TableCell>
                    <TableCell>
                      <SourceBadge row={row} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-2 md:hidden">
            {rows.map((row) => (
              <MobilePricingCard key={`${row.provider}:${row.model}`} row={row} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
