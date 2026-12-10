import type * as React from "react";
import { useEffect, useMemo, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";

import { TimeSeriesChart, ChartSkeleton, CHART_HEIGHT } from "@/components/charts/TimeSeriesChart";
import { FilterBar } from "@/components/data/filter-bar";
import { IdentityTreeSelect } from "@/components/data/identity-tree-select";
import { MultiSelect } from "@/components/data/multi-select";
import { PeriodSelect } from "@/components/data/period-select";
import { SegmentBar } from "@/components/data/segment-bar";
import { ShareBar } from "@/components/data/share-bar";
import { StatCard } from "@/components/data/stat-card";
import { useAccountTree } from "@/components/data/use-account-tree";
import { PageTabRedirect, PageTabs, usePageTab, type PageTab } from "@/components/page-tabs";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useBreakdownSeriesQuery } from "@/hooks/queries";
import {
  BREAKDOWN_METRICS, BREAKDOWN_SCHEMA, breakdownFilterCount, breakdownParams, breakdownQuery, breakdownToolOptions, breakdownTree,
  buildBreakdownChart, decodeBreakdownSeries, effectiveGranularity, filterRows, isBuilding, KIND_ORDER, kindLabel, labelChart,
  mapLegacyBreakdownParams, metricValue, sourceNotes, orderKinds, rankConsumers, seriesStatus, statusText, totalsByKind, totalsOfRows,
  type BreakdownMetric, type BreakdownState,
} from "@/lib/breakdown-view";
import { formatCount, formatDateTime, formatMoney, formatTokens } from "@/lib/format";
import { periodLabel } from "@/lib/usage-period";
import type { BucketGranularity } from "@/lib/usage-cube";
import { chartColour, dayInZone } from "@/lib/usage-view";
import { usePageFilters } from "@/lib/filter-preferences";

/** Keys that stay out of the saved preferences (a chart range). */
const BREAKDOWN_NO_SAVE = ["from", "to"] as const;

const BASE = "/breakdown";
const TABS: PageTab[] = [
  { segment: "overview", label: "Overview" },
  { segment: "consumers", label: "Top consumers" },
];

const GRANULARITIES: { value: BucketGranularity; label: string }[] = [
  { value: "day", label: "Daily" },
  { value: "week", label: "Weekly" },
  { value: "month", label: "Monthly" },
];
const GRANULARITY_RANK = { day: 0, week: 1, month: 2 } as const;

const METRICS: { value: BreakdownMetric; label: string }[] = [
  { value: "cost", label: "Est. cost" },
  { value: "tokens", label: "Tokens" },
  { value: "calls", label: "Calls" },
];

const AXIS_MONEY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 2 });
const KIND_OPTIONS = KIND_ORDER.filter((k) => k !== "other").map((k) => ({ value: k, label: kindLabel(k) }));
/** The table shows this many rows initially and expands up to MAX_CONSUMER_ROWS on click. */
const INITIAL_CONSUMER_ROWS = 25;
const MAX_CONSUMER_ROWS = 100;
const CONSUMER_SKELETON_ROWS_DEFAULT = 8;
const CONSUMER_ROWS_KEY = "ais.breakdown.consumers.rows";
const CONSUMER_ROW_CLASS = "h-11";
/** Column widths in px (name, calls, input, output, cache read, cache write, cost, share). Fixed layout: the skeleton rows and the
 * loaded rows share the same columns, so the header cells keep their place from the first frame. */
const CONSUMER_COLUMNS = [256, 88, 96, 96, 112, 112, 104, 176] as const;

function readConsumerRows(): number {
  try {
    const n = Number(window.sessionStorage.getItem(CONSUMER_ROWS_KEY));
    return Number.isInteger(n) && n >= 1 ? Math.min(n, INITIAL_CONSUMER_ROWS) : CONSUMER_SKELETON_ROWS_DEFAULT;
  } catch {
    return CONSUMER_SKELETON_ROWS_DEFAULT;
  }
}

function writeConsumerRows(count: number): void {
  try {
    if (count >= 1) window.sessionStorage.setItem(CONSUMER_ROWS_KEY, String(Math.min(count, INITIAL_CONSUMER_ROWS)));
  } catch {
    // A browser without storage keeps the default.
  }
}
const DASH = "-";

const browserToday = (): string => dayInZone(Date.now(), Intl.DateTimeFormat().resolvedOptions().timeZone);
const kindColour = (kind: string): string => chartColour(orderKinds([...KIND_ORDER, kind]).indexOf(kind));

const metricFormat = (metric: BreakdownMetric): ((v: number) => string) => (metric === "cost" ? formatMoney : metric === "tokens" ? formatTokens : formatCount);
const metricTitle = (metric: BreakdownMetric): string => (metric === "cost" ? "Est. cost" : metric === "tokens" ? "Tokens" : "Tool calls");

/** A box with the height of the chart, for the states with no chart. */
function ChartBox({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-center rounded-md border border-dashed px-4 text-center text-meta text-muted-foreground" style={{ height: CHART_HEIGHT + 32 }}>
      {children}
    </div>
  );
}

interface Figures {
  /** Days with dated usage in the view. */
  days: number;
  totals: ReturnType<typeof totalsOfRows>;
  byKind: ReturnType<typeof totalsByKind>;
}

function SummaryCards({ figures, metric, period, ledger }: { figures: Figures | undefined; metric: BreakdownMetric; period: string; ledger: boolean }) {
  const format = metricFormat(metric);
  const t = figures?.totals;
  const show = (v: number | undefined, f: (n: number) => string): string => (v === undefined ? DASH : f(v));
  const segments = (figures?.byKind ?? [])
    .filter((k) => metricValue(k.totals, metric) > 0)
    .map((k) => ({ key: k.kind, label: kindLabel(k.kind), value: metricValue(k.totals, metric), colour: kindColour(k.kind), display: format(metricValue(k.totals, metric)) }));
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <StatCard
        label={`${metricTitle(metric)} (${period})`}
        value={t ? format(metricValue(t, metric)) : DASH}
        sub={`estimate from ${ledger ? "the gateway ledger" : "local logs"}, share by kind`}
        className="col-span-2 min-h-36 lg:col-span-4"
      >
        <SegmentBar segments={segments} />
      </StatCard>
      <StatCard label="Tool calls" value={show(t?.calls, formatCount)} sub="estimate: output split per call" />
      <StatCard label="Output tokens" value={show(t?.output, formatTokens)} sub="estimate" />
      <StatCard label="Prompt tokens" value={show(t?.prompt, formatTokens)} sub="estimate: input and cache, always on chat" />
      <StatCard label="Days with usage" value={show(figures?.days, formatCount)} sub={`dated days, ${period}`} />
    </div>
  );
}

function SummarySkeleton() {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-hidden>
      <StatCard.Skeleton className="col-span-2 min-h-36 lg:col-span-4" />
      {Array.from({ length: 4 }, (_, i) => (
        <StatCard.Skeleton key={i} />
      ))}
    </div>
  );
}

function ChartCard({ ledger, chart, loading, empty, failed, metric, granularity, minGranularity, range, onMetric, onGranularity, onRange }: {
  /** The source is the gateway ledger, not local logs. */
  ledger: boolean;
  chart: ReturnType<typeof labelChart> | undefined;
  loading: boolean;
  /** The text of the box that replaces the chart (no data to draw), or null. */
  empty: string | null;
  failed: boolean;
  metric: BreakdownMetric;
  granularity: BucketGranularity;
  minGranularity: BucketGranularity;
  range: { from: string; to: string } | null;
  onMetric: (metric: BreakdownMetric) => void;
  onGranularity: (granularity: BucketGranularity) => void;
  onRange: (range: { from: string; to: string } | null) => void;
}) {
  const format = metricFormat(metric);
  const title = `${metricTitle(metric)} over time`;
  return (
    <Card className="gap-3">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div className="space-y-1">
          <CardTitle className="text-section">{title}</CardTitle>
          <CardDescription>
            Estimates from {ledger ? "the gateway ledger" : "local session logs"}, stacked by kind. Not real spend. Scroll sideways, zoom with the buttons, pinch or ctrl and wheel.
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
              <Button
                key={g.value}
                variant={granularity === g.value ? "secondary" : "ghost"}
                size="sm"
                className="h-10 md:h-8"
                aria-pressed={granularity === g.value}
                disabled={GRANULARITY_RANK[g.value] < GRANULARITY_RANK[minGranularity]}
                onClick={() => onGranularity(g.value)}
              >
                {g.label}
              </Button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {empty !== null ? (
          <ChartBox>{empty}</ChartBox>
        ) : failed ? (
          <ChartBox>The chart could not load.</ChartBox>
        ) : loading || chart === undefined ? (
          <ChartSkeleton />
        ) : (
          <TimeSeriesChart
            buckets={chart.buckets}
            series={chart.series}
            colourOf={(label) => kindColour(KIND_ORDER.find((k) => kindLabel(k) === label) ?? label)}
            granularity={granularity}
            formatValue={format}
            formatAxis={metric === "cost" ? (v) => AXIS_MONEY.format(v) : formatTokens}
            totalSuffix={metric === "cost" ? "est." : metric === "tokens" ? "tokens" : "calls"}
            ariaLabel={`${title}, stacked by kind. Estimates.`}
            range={range}
            onRangeChange={onRange}
          />
        )}
      </CardContent>
    </Card>
  );
}

function ConsumersTab({ rows, metric, loading, emptyText, failed }: {
  rows: ReturnType<typeof rankConsumers>;
  metric: BreakdownMetric;
  loading: boolean;
  emptyText: string | null;
  failed: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const [skeletonRows] = useState(readConsumerRows);
  const capped = rows.slice(0, MAX_CONSUMER_ROWS);
  const shown = showAll ? capped : capped.slice(0, INITIAL_CONSUMER_ROWS);
  const columns = 8;

  useEffect(() => {
    if (loading || failed || capped.length === 0) return;
    writeConsumerRows(capped.length);
  }, [loading, failed, capped.length]);

  return (
    <Card className="gap-3">
      <CardHeader>
        <CardTitle className="text-section">Top consumers</CardTitle>
        <CardDescription>
          Ranked by {metricTitle(metric).toLowerCase()}. ESTIMATES: per-call attribution is a heuristic (prompt tokens on chat, output split over the calls of a turn), never real billed spend.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        <Table className="table-fixed">
          <colgroup>
            {CONSUMER_COLUMNS.map((w, i) => (
              <col key={i} style={{ width: w }} />
            ))}
          </colgroup>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Name</TableHead>
              <TableHead className="text-right">Calls</TableHead>
              <TableHead className="text-right">Input</TableHead>
              <TableHead className="text-right">Output</TableHead>
              <TableHead className="text-right">Cache read</TableHead>
              <TableHead className="text-right">Cache write</TableHead>
              <TableHead className="text-right">Est. cost</TableHead>
              <TableHead>Share</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading
              ? Array.from({ length: skeletonRows }, (_, i) => (
                  <TableRow key={i} className={`${CONSUMER_ROW_CLASS} hover:bg-transparent`} aria-hidden>
                    {Array.from({ length: columns }, (__, c) => (
                      <TableCell key={c}>
                        <Skeleton className="h-5 w-full" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              : shown.length === 0
                ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={columns} className="h-24 text-center text-meta text-muted-foreground">
                      {failed ? "The table could not load." : (emptyText ?? "No usage for these filters.")}
                    </TableCell>
                  </TableRow>
                )
                : shown.map((row) => (
                    <TableRow key={`${row.kind}/${row.name}`} className={CONSUMER_ROW_CLASS}>
                      <TableCell className="max-w-72">
                        <span className="flex items-center gap-2">
                          <Badge variant="muted">{kindLabel(row.kind)}</Badge>
                          <span className="truncate font-mono text-xs">{row.name}</span>
                        </span>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatCount(row.totals.calls)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatTokens(row.totals.input)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatTokens(row.totals.output)}</TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">{formatTokens(row.totals.cacheRead)}</TableCell>
                      <TableCell className="text-right tabular-nums text-muted-foreground">{formatTokens(row.totals.cacheWrite)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatMoney(row.totals.cost)}</TableCell>
                      <TableCell>
                        <ShareBar share={row.share} />
                      </TableCell>
                    </TableRow>
                  ))}
          </TableBody>
        </Table>
        {!loading && capped.length > INITIAL_CONSUMER_ROWS ? (
          <div className="flex flex-wrap items-center gap-3 px-6 pt-2">
            <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `Show top ${INITIAL_CONSUMER_ROWS}` : `Show top ${capped.length}`}
            </Button>
            {showAll && rows.length > MAX_CONSUMER_ROWS ? (
              <p className="text-meta text-muted-foreground">Showing the top {MAX_CONSUMER_ROWS} of {formatCount(rows.length)} consumers.</p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function BreakdownPage() {
  const [state, update] = usePageFilters("breakdown", BREAKDOWN_SCHEMA, { exclude: BREAKDOWN_NO_SAVE });
  const [params, setParams] = useSearchParams();
  const { search } = useLocation();
  const { tree: fullTree } = useAccountTree();
  const tree = useMemo(() => (fullTree ? breakdownTree(fullTree) : undefined), [fullTree]);

  // Old links (`?identity=<name>`, `?days=N`) become the new keys once, with history replace.
  useEffect(() => {
    const mapped = mapLegacyBreakdownParams(params, tree);
    if (mapped) setParams(mapped, { replace: true });
  }, [params, setParams, tree]);

  const needsTree = state.identity.length + state.pool.length > 0 && tree === undefined;
  const asked = useMemo(() => breakdownQuery(state, browserToday()), [state]);
  const wire = useMemo(() => breakdownParams(asked), [asked]);
  const series = useBreakdownSeriesQuery(wire, !asked.empty && !needsTree);
  // A disabled query would keep the previous answer: an empty selection must show nothing.
  const data = asked.empty ? undefined : series.data;

  const decoded = useMemo(() => (data ? decodeBreakdownSeries(data) : undefined), [data]);
  const toolOptions = useMemo(() => breakdownToolOptions(decoded?.identities), [decoded?.identities]);
  const today = useMemo(() => dayInZone(Date.now(), decoded?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone), [decoded]);
  const rows = useMemo(() => (decoded ? filterRows(decoded.rows, state, today) : []), [decoded, state, today]);
  const status = useMemo(() => seriesStatus(decoded?.identities ?? []), [decoded]);
  const hasRows = (decoded?.rows.length ?? 0) > 0;
  const building = decoded !== undefined && isBuilding(status, hasRows);
  const granularity = decoded ? effectiveGranularity(state.g, decoded.grain) : state.g;
  const chart = useMemo(
    () => (decoded ? labelChart(buildBreakdownChart(rows, decoded.kinds, granularity, state.metric)) : undefined),
    [decoded, rows, granularity, state.metric],
  );
  const figures = useMemo<Figures | undefined>(
    () => (decoded && !building ? { days: new Set(rows.map((r) => r.day).filter(Boolean)).size, totals: totalsOfRows(rows), byKind: totalsByKind(rows, decoded.kinds) } : undefined),
    [decoded, rows, building],
  );
  const ledger = decoded?.source === "gateway-ledger";
  const consumers = useMemo(() => rankConsumers(rows, state.metric), [rows, state.metric]);

  const { active, invalid } = usePageTab(TABS);
  if (invalid) return <PageTabRedirect to={`${BASE}${search}`} />;

  const failed = series.isError && !series.data;
  const loading = !asked.empty && !failed && (decoded === undefined || needsTree);
  // The text that replaces a chart or table with no figures. Building is never shown as "no usage".
  const emptyText = asked.empty
    ? "No accounts match the tool and identity filters."
    : building
      ? "Building the first rollup. Figures appear when it is ready."
      : decoded && rows.length === 0
        ? "No usage for these filters."
        : null;
  const chartEmpty = emptyText ?? (chart && chart.buckets.length === 0 ? "No dated figures for these filters." : null);

  const period = periodLabel(state.since);
  const change = (patch: Partial<BreakdownState>) => update({ ...patch, from: "", to: "" });
  const onRange = (range: { from: string; to: string } | null) => {
    const next = range ?? { from: "", to: "" };
    if (next.from !== state.from || next.to !== state.to) update(next);
  };
  const statusLine = decoded ? statusText(status, hasRows, (iso) => formatDateTime(iso)) : "";
  const note = [
    decoded ? sourceNotes(decoded) : "",
    statusLine,
    decoded && decoded.grain !== "day" ? `The answer is large, so the server groups it by ${decoded.grain}.` : "",
    decoded?.truncated ? "The answer was cut to the most expensive rows. Totals still cover everything." : "",
    chart && chart.undated > 0 ? `${formatCount(chart.undated)} ${state.metric === "cost" ? "USD (est.)" : state.metric} have no date. They count in the cards and the table, not in the chart.` : "",
    // In ledger mode the server notes repeat what sourceNotes says (catching up, lower bound); keep the others.
    (decoded?.notes ?? []).filter((n) => decoded?.source !== "gateway-ledger" || !(n.startsWith("The gateway rollup is still catching up") || n.startsWith("Days before the first day with tool data"))).join(" "),
  ].filter(Boolean).join(" ");

  return (
    <div className="space-y-5">
      <PageHeader
        title="Breakdown"
        description="What used the most tokens and estimated cost: tool calls, MCP servers, code edits. Estimates, not real spend. The cards and the chart name the source."
        updatedAt={series.dataUpdatedAt}
        reserveUpdated
      />

      <FilterBar
        activeCount={breakdownFilterCount(state)}
        onClear={() => update({ tool: [], kind: [], identity: [], pool: [], since: 0, from: "", to: "" })}
      >
        <MultiSelect label="Tool" options={toolOptions} selected={state.tool} onChange={(tool) => change({ tool })} />
        <IdentityTreeSelect tree={tree} selection={{ identity: state.identity, pool: state.pool }} onChange={(s) => change({ identity: s.identity, pool: s.pool })} />
        <MultiSelect label="Kind" options={KIND_OPTIONS} selected={state.kind} onChange={(kind) => change({ kind })} />
        <PeriodSelect value={state.since} onChange={(since) => change({ since })} />
      </FilterBar>

      <PageTabs tabs={TABS} active={active} base={BASE} search={search} />

      {active === "overview" ? (
        <>
          {loading ? <SummarySkeleton /> : <SummaryCards figures={figures} metric={state.metric} period={period} ledger={ledger} />}
          <p className="min-h-24 text-meta text-muted-foreground md:min-h-16" aria-live="polite" aria-label="Data source and status">
            {note}
          </p>
          <ChartCard
            ledger={ledger}
            chart={chart}
            loading={loading}
            empty={loading ? null : chartEmpty}
            failed={failed}
            metric={state.metric}
            granularity={granularity}
            minGranularity={decoded?.grain ?? "day"}
            range={state.from && state.to ? { from: state.from, to: state.to } : null}
            onMetric={(metric) => update({ metric })}
            onGranularity={(g) => change({ g })}
            onRange={onRange}
          />
        </>
      ) : (
        <>
          <p className="min-h-24 text-meta text-muted-foreground md:min-h-16" aria-live="polite" aria-label="Data source and status">
            {note}
          </p>
          <div className="flex gap-1" role="group" aria-label="Rank by">
            {BREAKDOWN_METRICS.map((m) => (
              <Button key={m} variant={state.metric === m ? "secondary" : "ghost"} size="sm" className="h-10 md:h-8" aria-pressed={state.metric === m} onClick={() => update({ metric: m })}>
                {METRICS.find((x) => x.value === m)!.label}
              </Button>
            ))}
          </div>
          <ConsumersTab rows={consumers} metric={state.metric} loading={loading} emptyText={emptyText} failed={failed} />
        </>
      )}
    </div>
  );
}

export default BreakdownPage;
