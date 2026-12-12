import type * as React from "react";
import { Component, useMemo } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { legacyUsageTab } from "@/lib/usage-org-tree";

import { TimeSeriesChart, ChartSkeleton, CHART_HEIGHT } from "@/components/charts/TimeSeriesChart";
import { FilterBar } from "@/components/data/filter-bar";
import { IdentityTreeSelect } from "@/components/data/identity-tree-select";
import { MultiSelect } from "@/components/data/multi-select";
import { PeriodSelect } from "@/components/data/period-select";
import { QueryBoundary } from "@/components/data/query-boundary";
import { SegmentBar } from "@/components/data/segment-bar";
import { ShareBar } from "@/components/data/share-bar";
import { StatCard } from "@/components/data/stat-card";
import { useAccountTree } from "@/components/data/use-account-tree";
import { IdentityChip } from "@/components/badges";
import { ProviderIcon, ProviderLabel } from "@/components/provider-icon";
import { PageTabRedirect, PageTabs, usePageTab, type PageTab } from "@/components/page-tabs";
import { UsageProjects } from "@/components/usage-projects";
import { UsageDataStatus } from "@/components/usage-data-status";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useGatewayUsageQuery, useUsageProjectsQuery, useUsageQuery, useUsageSeriesQuery } from "@/hooks/queries";
import { usePageFilters } from "@/lib/filter-preferences";
import { expandSelection, type AccountTree } from "@/lib/account-tree";
import { formatCount, formatDateMs, formatMoney, formatTokens } from "@/lib/format";
import { applyPeriod, periodLabel, periodRange, type UsageDayRange } from "@/lib/usage-period";
import { decodeUsageSeries } from "@/lib/usage-cube";
import {
  activeFilterCount, ledgerUsageView, buildUsageView, chartColour, cubeToken, dayInZone, filterCounterEvidence, filterSources, gatewayUsageDays, tokenSegments, usageOptions, USAGE_SCHEMA,
  type UsageMetric, type UsagePeriod, type UsageState, type UsageView,
} from "@/lib/usage-view";
import { classifyUsageError, usageErrorLabel } from "@/lib/usage-summary";
import { exclusionBadge } from "@/lib/exclusion";
import type { BucketGranularity } from "@/lib/usage-cube";
import type { GatewayUsageResponse, RealCostInfo, UsageCounterEvidence, UsageResult } from "@/types/api";

/** Keys that stay out of the saved preferences (a chart range). */
const USAGE_NO_SAVE = ["from", "to"] as const;

const GRANULARITIES: { value: BucketGranularity; label: string }[] = [
  { value: "day", label: "Daily" },
  { value: "week", label: "Weekly" },
  { value: "month", label: "Monthly" },
];

const METRICS: { value: UsageMetric; label: string }[] = [
  { value: "tokens", label: "Tokens" },
  { value: "cost", label: "Cost" },
];

const SOURCES_FALLBACK_ZONE = "Asia/Bangkok";

/** Compact dollar ticks for the cost axis: $0.50, $12, $1.2K. */
const AXIS_MONEY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });

/** The four token types of the total card, with their colours. */
const SEGMENT_COLOURS = { input: "var(--chart-1)", cacheWrite: "var(--chart-4)", output: "var(--chart-3)", cacheRead: "var(--chart-2)" } as const;

/** Rows of the By model skeleton. */
const MODEL_SKELETON_ROWS = 6;

function spanText(result: UsageResult): string {
  if (!result.dateSpan) return "-";
  const { firstMs, lastMs } = result.dateSpan;
  const first = formatDateMs(firstMs || undefined, "Unavailable");
  const last = formatDateMs(lastMs || undefined, "Unavailable");
  return first === last ? first : `${first} to ${last}`;
}

class UsageTabBoundary extends Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("Usage tab failed to render", error, info.componentStack);
  }

  render() {
    return this.state.failed
      ? <ErrorBanner message="This Usage tab could not be displayed. Select another tab or reload the page." />
      : this.props.children;
  }
}

/** Upper bound for an in-cell error reason: a chatty Cost Explorer failure
 * must not stretch the Notes column just to carry a diagnostic. */
const MAX_REASON_CHARS = 60;

function shortReason(error: string): string {
  return error.length > MAX_REASON_CHARS ? `${error.slice(0, MAX_REASON_CHARS - 1)}…` : error;
}

/** The real-cost cell aligned under the Notes column (this table's real-spend
 * slot, the same place kimi's overage rides): REAL AWS-reported spend plus
 * the compact budget context, never in the Estimated cost column. An errored
 * query reads "unavailable": a missing real figure is not a zero. */
function realCostValue(real: RealCostInfo): string {
  if (real.monthToDateUsd === undefined) {
    return `real unavailable${real.error ? `: ${shortReason(real.error)}` : ""}`;
  }
  let text = `real ${formatMoney(real.monthToDateUsd)}`;
  if (real.windowUsd !== undefined && Math.abs(real.windowUsd - real.monthToDateUsd) > 0.005) {
    text += ` · trailing 3mo ${formatMoney(real.windowUsd)}`;
  }
  if (real.budgetLimitUsd !== undefined) {
    text +=
      real.budgetActualUsd !== undefined
        ? ` · budget ${formatMoney(real.budgetActualUsd)}/${formatMoney(real.budgetLimitUsd)}`
        : ` · budget ${formatMoney(real.budgetLimitUsd)}`;
  }
  if (real.note) text += ` (${real.note})`;
  return text;
}

/** The dimmed dashes filling a real-cost sub-row's numeric columns. */
function RealSubDashCells() {
  return (
    <>
      {Array.from({ length: 5 }, (_, i) => (
        <TableCell key={i} className="border-none py-1 text-center text-xs text-muted-foreground">
          ─
        </TableCell>
      ))}
    </>
  );
}

function NotesCell({ result }: { result: UsageResult }) {
  if (result.pending) return <Badge variant="muted">Collecting</Badge>;
  if (result.error)
    return (
      <span className="block max-w-64 truncate text-xs text-muted-foreground">
        {usageErrorLabel(classifyUsageError(result.error))}
      </span>
    );
  if (result.extraCost) {
    const amount =
      result.extraCost.spentUsd !== undefined
        ? ` (${formatMoney(result.extraCost.spentUsd)}${
            result.extraCost.limitUsd !== undefined ? ` of ${formatMoney(result.extraCost.limitUsd)}` : ""
          })`
        : "";
    return (
      <span className={result.extraCost.active ? "text-xs text-amber-600 dark:text-amber-400" : "text-xs text-muted-foreground"}>
        {result.extraCost.label}
        {amount}
      </span>
    );
  }
  return <span className="text-muted-foreground">-</span>;
}

/** Per-app gateway tokens from the admin API (only reachable when the console has gateway admin credentials). */
function GatewayAppsCard({ data, days }: { data: GatewayUsageResponse; days: number }) {
  const total = data.rows.reduce((sum, row) => sum + row.tokens, 0);
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-base">Gateway apps</CardTitle>
        <CardDescription>
          Tokens per gateway app over the last {days} days (input, output and cache writes). Manage apps on the{" "}
          <Link to="/gateway-apps" className="underline underline-offset-2">
            Gateway
          </Link>{" "}
          page.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        {data.error ? (
          <p className="px-6 text-xs text-muted-foreground">Gateway usage unavailable: {data.error}</p>
        ) : data.rows.length === 0 ? (
          <p className="px-6 text-xs text-muted-foreground">No gateway apps yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>App</TableHead>
                <TableHead>Provider</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="w-40">Share</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.rows.map((row) => (
                <TableRow key={row.app}>
                  <TableCell className="font-mono text-xs">{row.app}</TableCell>
                  <TableCell>
                    <ProviderLabel provider={row.provider} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatTokens(row.tokens)}</TableCell>
                  <TableCell>
                    <div className="h-1.5 w-full rounded-full bg-muted">
                      <div
                        className="h-1.5 rounded-full bg-primary"
                        style={{ width: `${total > 0 ? Math.round((row.tokens / total) * 100) : 0}%` }}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

const USAGE_BASE = "/usage";
const EMPTY_TREE: AccountTree = { providers: [] };

const TABS: PageTab[] = [
  { segment: "overview", label: "Overview" },
  { segment: "models", label: "Models" },
  { segment: "sources", label: "Sources" },
  { segment: "projects", label: "Projects" },
  { segment: "repos", label: "Repos" },
  { segment: "gateway", label: "Gateway apps" },
];

function sumReport(results: UsageResult[], pick: (report: NonNullable<UsageResult["report"]>) => number): number {
  let total = 0;
  for (const result of results) if (result.report) total += pick(result.report);
  return total;
}

/** The text of the reserved note slot. Empty when there is nothing to say. */
function noteText(view: UsageView, errorCount: number, since: UsagePeriod): string {
  const parts: string[] = [];
  if (view.modelLeftOut !== null && view.modelLeftOut > 0) {
    parts.push(`Model filter on: usage with no model reported is left out (${formatCount(view.modelLeftOut)} tokens).`);
  }
  if (view.hostModelEstimate !== null) {
    parts.push(`Model filter on: imported usage is included, and its per-day model values are estimates (${formatCount(view.hostModelEstimate)} tokens).`);
  }
  if (view.appLeftOut !== null) {
    parts.push(`App filter on: imported usage has no app and is left out (${formatCount(view.appLeftOut)} tokens).`);
  }
  if (view.undatedLeftOut !== null) {
    parts.push(
      since > 0
        ? `Period filter on: legacy source totals have no per-day split and are left out (${formatCount(view.undatedLeftOut)} tokens).`
        : `Undated source totals (${formatCount(view.undatedLeftOut)} tokens) count in the source estimate, not in the time-series chart.`,
    );
  }
  if (errorCount > 0) parts.push(`${errorCount} usage ${errorCount === 1 ? "source" : "sources"} could not be read, so totals may be partial.`);
  return parts.join(" ");
}

const COUNTER_STATUS = {
  observed: "Recorded traffic observed",
  "no-series": "No counter data",
  "no-usable-input": "No usable input data",
};
const COUNTER_DATE = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

function CounterEvidenceNote({ records }: { records: UsageCounterEvidence[] }) {
  const [first] = records;
  if (!first) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">SubQ daily counter evidence</CardTitle>
        <CardDescription>Estimated from daily counters, no per-request rows.</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 px-3 sm:px-5">
        <Table aria-label="SubQ daily counter evidence" className="min-w-96">
          <TableHeader>
            <TableRow>
              <TableHead scope="col" className="whitespace-normal">Day ({first.zone})</TableHead>
              <TableHead scope="col" className="whitespace-normal">Evidence status</TableHead>
              <TableHead scope="col">Model</TableHead>
              <TableHead scope="col" className="whitespace-normal text-right">Observed uncached input</TableHead>
              <TableHead scope="col" className="whitespace-normal text-right">Observed input estimate (USD)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {records.map((record) => (
              <TableRow key={record.day}>
                <TableCell>{record.day}</TableCell>
                <TableCell className="whitespace-normal">{COUNTER_STATUS[record.state]}</TableCell>
                <TableCell className="whitespace-normal">{record.observedModel ?? "-"}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {record.state === "observed" ? formatCount(record.observedUncachedInput) : "-"}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {record.state === "observed" ? record.observedInputEstimateUsd?.toFixed(7) ?? "-" : "-"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
      <CardFooter className="flex-col items-start gap-2 text-meta text-muted-foreground">
        {records.map((record) => record.state === "no-usable-input" ? <p key={record.day}>{record.note}</p> : null)}
        <p>Source: {first.sourceLabel}, read on {COUNTER_DATE.format(new Date(first.observedOn))}</p>
      </CardFooter>
    </Card>
  );
}

/** The cards row: the Total tokens card with its stacked bar, then the other figures. */
function SummaryCards({ view, period }: { view: UsageView; period: string }) {
  const { totals } = view;
  const segments = tokenSegments(totals).map((s) => ({ ...s, colour: SEGMENT_COLOURS[s.key], display: formatTokens(s.value) }));
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <StatCard label={`Total tokens (${period})`} value={formatCount(totals.tokens)} sub="input, cache write, output and cache read" className="col-span-2 min-h-36 lg:col-span-5">
        <SegmentBar segments={segments} />
      </StatCard>
      <StatCard label="Input tokens" value={formatCount(totals.input + totals.cacheWrite)} sub={`incl. cache writes, ${period}`} />
      <StatCard label="Output tokens" value={formatCount(totals.output)} sub={period} />
      <StatCard label="Cache read" value={formatCount(totals.cacheRead)} sub={period} />
      <StatCard label="Requests / messages" value={formatCount(totals.messages)} sub={period} />
      <StatCard label={`Estimated cost (${period})`} value={formatMoney(totals.costEstimate)} sub="Vendor list price" />
    </div>
  );
}

function SummarySkeleton() {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5" aria-hidden>
      <StatCard.Skeleton className="col-span-2 min-h-36 lg:col-span-5" />
      {Array.from({ length: 5 }, (_, i) => (
        <StatCard.Skeleton key={i} />
      ))}
    </div>
  );
}

/** A box with the height of the chart, for the states with no chart. */
function ChartBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center rounded-md border border-dashed text-meta text-muted-foreground" style={{ height: CHART_HEIGHT + 32 }}>
      {children}
    </div>
  );
}

function ChartCard({ view, failed, metric, granularity, range, onMetric, onGranularity, onRange }: {
  view: UsageView | undefined;
  failed: boolean;
  metric: UsageMetric;
  granularity: BucketGranularity;
  range: { from: string; to: string } | null;
  onMetric: (metric: UsageMetric) => void;
  onGranularity: (granularity: BucketGranularity) => void;
  onRange: (range: { from: string; to: string } | null) => void;
}) {
  const cost = metric === "cost";
  return (
    <Card className="gap-3">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-section">{cost ? "Estimated cost over time" : "Tokens over time"}</CardTitle>
          <CardDescription>
            {cost ? "Estimated USD, stacked by provider. Not real spend." : "All token types, stacked by provider."} Scroll sideways, zoom with the buttons, pinch or ctrl and wheel.
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-3">
          <div className="flex gap-1" role="group" aria-label="Chart metric">
            {METRICS.map((m) => (
              <Button key={m.value} variant={metric === m.value ? "secondary" : "ghost"} size="sm" className="h-10 md:h-8" aria-pressed={metric === m.value} onClick={() => onMetric(m.value)}>
                {m.label}
              </Button>
            ))}
          </div>
          <div className="flex gap-1" role="group" aria-label="Chart granularity">
            {GRANULARITIES.map((g) => (
              <Button key={g.value} variant={granularity === g.value ? "secondary" : "ghost"} size="sm" className="h-10 md:h-8" aria-pressed={granularity === g.value} onClick={() => onGranularity(g.value)}>
                {g.label}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {view === undefined ? (
          failed ? <ChartBox>The chart could not load.</ChartBox> : <ChartSkeleton />
        ) : view.chart.buckets.length === 0 ? (
          <ChartBox>No {cost ? "cost" : "token"} figures for these filters.</ChartBox>
        ) : (
          <TimeSeriesChart
            buckets={view.chart.buckets}
            series={view.chart.series}
            colourOf={(s) => chartColour(view.chart.series.indexOf(s))}
            formatSeriesLabel={cost ? (s) => ((s === "localllm" || s === "basalt") && view.chart.zeroCostSeries.includes(s) ? `${s} ($0.00 local)` : s) : undefined}
            granularity={granularity}
            formatValue={cost ? formatMoney : formatTokens}
            formatAxis={cost ? (v) => AXIS_MONEY.format(v) : formatTokens}
            totalSuffix={cost ? "estimated" : "tokens"}
            ariaLabel={cost ? "Estimated cost over time, stacked by provider" : "Tokens over time, stacked by provider"}
            range={range}
            onRangeChange={onRange}
          />
        )}
      </CardContent>
    </Card>
  );
}

function ModelsTab({ view, failed }: { view: UsageView | undefined; failed: boolean }) {
  const total = view?.totals.tokens ?? 0;
  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-section">By model</CardTitle>
        <CardDescription>
          Per-model totals for the selected filters and period. Host history has no per-day model data, so the per-day model values of imported usage are estimates. Gateway usage is exact.
        </CardDescription>
        <p className="min-h-5 text-sm tabular-nums">{view ? `${formatCount(total)} tokens · ${formatCount(view.totals.messages)} requests / messages · ${formatMoney(view.totals.costEstimate)} estimated` : null}</p>
      </CardHeader>
      <CardContent className="px-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Model</TableHead>
              <TableHead>Providers</TableHead>
              <TableHead className="text-right">Input</TableHead>
              <TableHead className="text-right">Output</TableHead>
              <TableHead className="text-right">Cache</TableHead>
              <TableHead className="text-right">Requests / messages</TableHead>
              <TableHead className="text-right">Estimated cost</TableHead>
              <TableHead className="w-40">Share</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {view === undefined
              ? Array.from({ length: MODEL_SKELETON_ROWS }, (_, i) => (
                  <TableRow key={i} className="hover:bg-transparent" aria-hidden>
                    {Array.from({ length: 8 }, (__, c) => (
                      <TableCell key={c}>
                        <Skeleton className="h-4 w-full" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              : view.models.map((row) => (
                  <TableRow key={row.model ?? "none"}>
                    <TableCell className={row.model === null ? "max-w-72 truncate text-meta italic text-muted-foreground" : "max-w-72 truncate font-mono text-meta"} title={row.label}>
                      {row.label}
                    </TableCell>
                    <TableCell>
                      <span className="flex flex-wrap items-center gap-2">
                        {row.providers.map((p) => (
                          <ProviderIcon key={p} provider={p} size={13} />
                        ))}
                      </span>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(row.totals.input)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(row.totals.output)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(row.totals.cacheRead + row.totals.cacheWrite)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatCount(row.totals.messages)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.totals.costEstimate === 0 && row.totals.tokens > 0 && row.providers.some((p) => p === "localllm" || p === "basalt")
                        ? "$0.00 (local)"
                        : formatMoney(row.totals.costEstimate)}
                    </TableCell>
                    <TableCell>
                      <ShareBar share={total > 0 ? row.totals.tokens / total : 0} />
                    </TableCell>
                  </TableRow>
                ))}
          </TableBody>
        </Table>
        {view !== undefined && view.models.length === 0 ? <p className="px-6 pt-3 text-meta text-muted-foreground">No usage for these filters.</p> : null}
        {failed ? <p className="px-6 pt-3 text-meta text-muted-foreground">Usage data could not be loaded.</p> : null}
      </CardContent>
    </Card>
  );
}

function SourcesTab({ state, tree, range }: { state: UsageState; tree: AccountTree; range: UsageDayRange | undefined }) {
  const query = useUsageQuery();
  const results = query.data?.results ?? [];
  const loading = query.isLoading || (query.data?.pending === true && results.length === 0);
  const filtered = useMemo(() => filterSources(results, state, tree), [results, state, tree]);
  const shown = useMemo(() => range ? applyPeriod(filtered, range).rows : [], [filtered, range]);
  const period = periodLabel(state.since);
  const totalCost = sumReport(shown, (r) => r.totalCost);
  const totalInput = sumReport(shown, (r) => r.totalInput);
  const totalOutput = sumReport(shown, (r) => r.totalOutput);
  const totalCacheRead = sumReport(shown, (r) => r.totalCacheRead);
  const totalCacheWrite = sumReport(shown, (r) => r.totalCacheWrite);
  const totalMessages = sumReport(shown, (r) => r.totalMessages);
  const hasAnyReport = shown.some((r) => r.report !== undefined);
  const hasPartialCoverage = useMemo(
    () => filterSources(results, { ...state, model: [] }, tree).some((r) => Boolean(r.error || r.pending)),
    [results, state, tree],
  );
  // Real AWS spend is summarised separately from the estimate total: only rows whose Cost Explorer query
  // actually answered contribute (an unavailable figure must not read as a confirmed zero).
  const realTotal = shown.reduce((sum, r) => (typeof r.realCost?.monthToDateUsd === "number" ? sum + r.realCost.monthToDateUsd : sum), 0);
  const hasRealTotal = shown.some((r) => typeof r.realCost?.monthToDateUsd === "number");

  if (query.isError && !query.data) return <ErrorBanner message="Usage data could not be loaded. Try again shortly." />;
  if (loading || !range) return <Skeleton className="h-64 w-full rounded-xl" />;
  if (results.length === 0) {
    return <EmptyState title="No usage recorded" description="Token usage appears once identities have local session history." />;
  }
  return (
    <>
      {state.app.length > 0 ? <p className="text-meta text-muted-foreground">The app filter does not apply here: a source row has no app.</p> : null}
      <div className="overflow-hidden rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Provider</TableHead>
              <TableHead>Identity</TableHead>
              <TableHead>Span</TableHead>
              <TableHead className="text-right">Input</TableHead>
              <TableHead className="text-right">Output</TableHead>
              <TableHead className="text-right">Cache read</TableHead>
              <TableHead className="text-right">Cache write</TableHead>
              <TableHead className="text-right">Messages</TableHead>
              <TableHead className="text-right">Estimated cost ({period})</TableHead>
              <TableHead>Notes</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.flatMap((r, index) => [
              <TableRow key={`${r.provider}/${r.identity.name}/${index}`}>
                <TableCell className="font-medium">
                  <ProviderLabel provider={r.provider} />
                </TableCell>
                <TableCell>
                  <span className="flex items-center gap-1.5">
                    <IdentityChip name={r.identity.name} />
                    {exclusionBadge(r.identity) ? <Badge variant="muted" title={exclusionBadge(r.identity)!.title}>{exclusionBadge(r.identity)!.label}</Badge> : null}
                  </span>
                </TableCell>
                <TableCell className="font-mono text-xs text-muted-foreground">{spanText(r)}</TableCell>
                <TableCell className="text-right tabular-nums">{r.report ? formatCount(r.report.totalInput) : "-"}</TableCell>
                <TableCell className="text-right tabular-nums">{r.report ? formatCount(r.report.totalOutput) : "-"}</TableCell>
                <TableCell className="text-right tabular-nums text-muted-foreground">{r.report ? formatCount(r.report.totalCacheRead) : "-"}</TableCell>
                <TableCell className="text-right tabular-nums text-muted-foreground">{r.report ? formatCount(r.report.totalCacheWrite) : "-"}</TableCell>
                <TableCell className="text-right tabular-nums">{r.report ? formatCount(r.report.totalMessages) : "-"}</TableCell>
                <TableCell className="text-right tabular-nums">{r.report ? formatMoney(r.report.totalCost) : "-"}</TableCell>
                <TableCell>
                  <NotesCell result={r} />
                </TableCell>
              </TableRow>,
              // Real-cost sub-row: a genuine row in the same column grid (label under Identity, dashes across the
              // numeric columns), with the real dollars ONLY in the Notes cell, so real AWS spend never sits in
              // the Estimated cost column.
              r.realCost ? (
                <TableRow key={`${r.provider}/${r.identity.name}/${index}/real`} className="hover:bg-transparent">
                  <TableCell className="border-none py-1" />
                  <TableCell className="border-none py-1 text-xs text-muted-foreground">└ {r.realCost.label}</TableCell>
                  <TableCell className="border-none py-1" />
                  <RealSubDashCells />
                  <TableCell className="border-none py-1" />
                  <TableCell className="border-none py-1 text-right font-mono text-xs tabular-nums text-muted-foreground">{realCostValue(r.realCost)}</TableCell>
                </TableRow>
              ) : null,
            ])}
            <TableRow className="border-t-2 hover:bg-transparent">
              <TableCell colSpan={3} className="font-semibold">
                {hasPartialCoverage ? `PARTIAL TOTAL (${period} estimate)` : `TOTAL (${period} estimate)`}
              </TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatCount(totalInput)}</TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatCount(totalOutput)}</TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatCount(totalCacheRead)}</TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatCount(totalCacheWrite)}</TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatCount(totalMessages)}</TableCell>
              <TableCell className="text-right font-semibold tabular-nums">{formatMoney(totalCost)}</TableCell>
              <TableCell />
            </TableRow>
            {hasRealTotal ? (
              <TableRow className="hover:bg-transparent">
                <TableCell className="border-none py-1" />
                <TableCell className="border-none py-1 text-xs text-muted-foreground">└ real AWS total</TableCell>
                <TableCell className="border-none py-1" />
                <RealSubDashCells />
                <TableCell className="border-none py-1" />
                <TableCell className="border-none py-1 text-right font-mono text-xs tabular-nums text-muted-foreground">real {formatMoney(realTotal)}</TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
      {!hasAnyReport ? <p className="text-xs text-muted-foreground">No provider returned a usage report for this filter; see the notes column for errors.</p> : null}
    </>
  );
}

/** The one provider and one identity name that a project tab can follow. With several selected it follows none. */
function singleScope(state: UsageState, tree: AccountTree): { provider: string; identity: string; widened: boolean } {
  const tokens = [...expandSelection(tree, { identity: state.identity, pool: state.pool })].map(cubeToken);
  const only = tokens.length === 1 ? tokens[0]! : undefined;
  return {
    provider: only ? only.slice(0, only.indexOf(".")) : state.provider.length === 1 ? state.provider[0]! : "all",
    identity: only ? only.slice(only.indexOf(".") + 1) : "all",
    widened: state.provider.length > 1 || tokens.length > 1,
  };
}

export function UsagePage() {
  const [state, update] = usePageFilters("usage", USAGE_SCHEMA, { canonical: true, exclude: USAGE_NO_SAVE });
  const series = useUsageSeriesQuery();
  const usage = useUsageQuery();
  const gatewayDays = gatewayUsageDays(state.since);
  const gateway = useGatewayUsageQuery(gatewayDays);
  const { tree } = useAccountTree();
  const { search } = useLocation();
  const { active, invalid } = usePageTab(TABS);
  const { tab: routeTab } = useParams<{ tab?: string }>();
  const legacyTab = legacyUsageTab(routeTab);

  const cube = useMemo(() => (series.data ? decodeUsageSeries(series.data) : undefined), [series.data]);
  const projects = useUsageProjectsQuery(active === "overview" || active === "projects" || active === "repos");
  const ledger = projects.data?.source === "gateway-ledger" ? projects.data : undefined;
  const fallbackZone = active === "sources" && series.isError && !cube ? SOURCES_FALLBACK_ZONE : undefined;
  const zone = ledger?.zone || cube?.zone || fallbackZone;
  const today = zone ? dayInZone(Date.now(), zone) : "";
  const range = useMemo(() => state.since === 0 || today ? periodRange(state.since, today) : undefined, [state.since, today]);
  const needsTree = state.pool.length + state.identity.length > 0 && tree === undefined;
  const view = useMemo(
    () => (cube && !needsTree ? buildUsageView(cube, state, tree ?? EMPTY_TREE, today) : undefined),
    [cube, needsTree, state, tree, today],
  );
  const shared = useMemo(
    () => ledger && range && !needsTree ? ledgerUsageView(ledger, state, tree ?? EMPTY_TREE, today) : undefined,
    [ledger, range, needsTree, state, tree, today],
  );
  const overview = ledger ? shared?.view : projects.isLoading ? undefined : view;
  const options = useMemo(() => (cube ? usageOptions(cube.rows) : undefined), [cube]);
  const counterEvidence = filterCounterEvidence(series.data?.counterEvidence, state, Date.now());
  const providers = [...new Set([...(options?.providers ?? []), ...(shared?.view.chart.series ?? []), ...(series.data?.counterEvidence ?? []).map((record) => record.provider)])].sort();
  const errorCount = series.data?.errors.length ?? 0;

  if (legacyTab) return <PageTabRedirect to={`${USAGE_BASE}/${legacyTab}${search}`} />;
  if (invalid) return <PageTabRedirect to={`${USAGE_BASE}${search}`} />;

  // A filter, the period or the granularity change what the buckets are, so the chart opens at the newest bucket again.
  const change = (patch: Partial<UsageState>) => update({ ...patch, from: "", to: "" });
  const onRange = (range: { from: string; to: string } | null) => {
    const next = range ?? { from: "", to: "" };
    if (next.from !== state.from || next.to !== state.to) update(next);
  };
  const period = periodLabel(state.since);
  const scope = tree
    ? singleScope(state, tree)
    : { provider: "all", identity: "all", widened: state.provider.length > 1 || state.identity.length + state.pool.length > 1 };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Usage"
        description="Token counts and estimated costs by provider."
        updatedAt={ledger ? projects.dataUpdatedAt : series.dataUpdatedAt}
        reserveUpdated
      />

      <FilterBar
        activeCount={activeFilterCount(state)}
        onClear={() => update({ provider: [], identity: [], pool: [], model: [], app: [], since: 0, from: "", to: "" })}
      >
        <MultiSelect label="Provider" options={providers.map((p) => ({ value: p, label: p }))} selected={state.provider} onChange={(provider) => change({ provider })} />
        <IdentityTreeSelect tree={tree} selection={{ identity: state.identity, pool: state.pool }} onChange={(s) => change({ identity: s.identity, pool: s.pool })} />
        <MultiSelect label="Model" options={(options?.models ?? []).map((m) => ({ value: m, label: m }))} selected={state.model} onChange={(model) => change({ model })} />
        <MultiSelect label="App" options={(options?.apps ?? []).map((a) => ({ value: a, label: a }))} selected={state.app} onChange={(app) => change({ app })} />
        <PeriodSelect value={state.since} onChange={(since) => change({ since })} disabled={zone === undefined} />
      </FilterBar>

      <PageTabs tabs={TABS} active={active} base={USAGE_BASE} search={search} />
      {state.since > 0 && active !== "gateway" ? (
        <p className="min-h-5 text-meta text-muted-foreground">
          {range?.from && zone ? <>{range.from} to {range.to} ({zone}{fallbackZone ? " fallback while Usage series is unavailable" : ""})</> : null}
        </p>
      ) : null}

      <UsageTabBoundary key={active}>
        {active === "overview" ? (
          <>
            {ledger ? (
              overview ? <SummaryCards view={overview} period={period} /> : <SummarySkeleton />
            ) : <QueryBoundary query={series} skeleton={<SummarySkeleton />} errorLabel="Usage data could not be loaded.">
              {() => (overview ? <SummaryCards view={overview} period={period} /> : <SummarySkeleton />)}
            </QueryBoundary>}
            {projects.isError ? <ErrorBanner message={ledger ? "Ledger refresh failed. Showing the last ledger snapshot." : "Project ledger unavailable."} /> : null}
            {shared && ledger ? (
              <div className="space-y-1 text-sm tabular-nums" data-testid="ledger-coverage">
                <p>Gateway ledger · {formatMoney(shared.unattributed)} unattributed · {formatCount(shared.unpriced)} {shared.unpriced === 1 ? "request" : "requests"} without a price.</p>
                {!ledger.complete || ledger.truncatedBefore ? <p>Partial report. {ledger.truncatedBefore ? 'Coverage starts on ' + ledger.truncatedBefore + '.' : 'The ledger is rebuilding.'}</p> : null}
              </div>
            ) : null}
            <p className="min-h-10 text-meta text-muted-foreground" aria-live="polite">
              {view ? noteText(view, errorCount, state.since) : ""}
            </p>
            <ChartCard
              view={overview}
              failed={!overview && series.isError && !series.data}
              metric={state.metric}
              granularity={state.g}
              range={state.from && state.to ? { from: state.from, to: state.to } : null}
              onMetric={(metric) => update({ metric })}
              onGranularity={(g) => change({ g })}
              onRange={onRange}
            />
            <CounterEvidenceNote records={counterEvidence} />
          </>
        ) : null}

        {active === "models" ? <ModelsTab view={view} failed={series.isError && !series.data} /> : null}

        {active === "sources" ? <SourcesTab state={state} tree={tree ?? EMPTY_TREE} range={range} /> : null}

        {active === "projects" || active === "repos" ? (
          <>
            {scope.widened && !ledger ? (
              <p className="text-meta text-muted-foreground">This tab follows one provider and one identity. With several selected it shows all of them.</p>
            ) : null}
            <UsageProjects
              grouping={active === "projects" ? "project" : "repo"}
              period={period}
              range={range}
              provider={scope.provider}
              identity={scope.identity}
              ledgerRows={shared?.selected}
              multiple={scope.widened || state.model.length + state.app.length > 0}
              usageSettled={view !== undefined || series.isError}
              after={(
                <>
                  <UsageDataStatus response={usage.data} refreshFailed={usage.isError} />
                  {counterEvidence.length > 0 ? (
                    <Link className="self-start text-meta text-muted-foreground underline" to={`${USAGE_BASE}${search}`}>
                      See SubQ daily counter evidence in Overview
                    </Link>
                  ) : null}
                </>
              )}
            />
          </>
        ) : null}

        {active === "gateway" ? (
          gateway.data?.configured ? (
            <GatewayAppsCard data={gateway.data} days={gatewayDays} />
          ) : gateway.data?.configured === false ? (
            <EmptyState title="Gateway not configured" description="This console has no gateway admin access, so per-app usage is not available." />
          ) : gateway.isError ? (
            <ErrorBanner message={`Gateway usage could not be loaded: ${gateway.error.message}`} />
          ) : (
            <Skeleton className="h-64 w-full rounded-xl" />
          )
        ) : null}

        {/* Last on the page: the usage answer is the slowest, and its box wraps to a height nobody knows before it arrives.
            Above the tabs it pushed the tab row down by its own height when it came in. */}
        {active === "projects" || active === "repos" ? null : <UsageDataStatus response={usage.data} refreshFailed={usage.isError} />}
      </UsageTabBoundary>
    </div>
  );
}

export default UsagePage;
