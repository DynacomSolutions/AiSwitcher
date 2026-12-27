import * as React from "react";
import { AlertCircle, Activity } from "lucide-react";
import { ErrorBanner } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { usePeakConcurrencyQuery } from "@/hooks/queries";
import { cn } from "@/lib/utils";
import {
  computeBucketXPositions,
  computePeakConcurrencyPaths,
  computePeakConcurrencyXTicks,
  formatPeakConcurrencySummary,
  PEAK_CONCURRENCY_PAD_LEFT,
  selectCurrentRunning,
} from "@/lib/peak-concurrency-chart-ticks";
import type { ConcurrencyGranularity, ConcurrencyRange, PeakConcurrencyBucket } from "@/types/api";

const RANGE_OPTIONS: ReadonlyArray<{ value: ConcurrencyRange; label: string; defaultGranularity: ConcurrencyGranularity; allowed: readonly ConcurrencyGranularity[] }> = [
  { value: "24h", label: "24h", defaultGranularity: "1h", allowed: ["15m", "1h", "6h"] },
  { value: "7d", label: "7d", defaultGranularity: "1h", allowed: ["1h", "6h", "1d"] },
  { value: "30d", label: "30d", defaultGranularity: "1d", allowed: ["6h", "1d"] },
];

const GRANULARITY_LABELS: Readonly<Record<ConcurrencyGranularity, string>> = {
  "15m": "15m",
  "1h": "Per hour",
  "6h": "6h",
  "1d": "Per day",
};

const CHART_HEIGHT = 240;
const PAD_TOP = 16;
const PAD_RIGHT = 20;
const PAD_BOTTOM = 30;
const PAD_LEFT = PEAK_CONCURRENCY_PAD_LEFT;

function useContainerWidth(el: HTMLElement | null): number {
  const [width, setWidth] = React.useState(0);
  React.useLayoutEffect(() => {
    if (!el) return;
    const read = () => setWidth(Math.max(0, Math.round(el.clientWidth)));
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return width;
}

function niceYMax(rawMax: number): { max: number; ticks: number[] } {
  if (rawMax <= 0) return { max: 4, ticks: [0, 1, 2, 3, 4] };
  if (rawMax <= 4) {
    const max = Math.ceil(rawMax);
    return { max, ticks: Array.from({ length: max + 1 }, (_, i) => i) };
  }
  const roughStep = rawMax / 4;
  const pow = 10 ** Math.floor(Math.log10(roughStep));
  const scaled = roughStep / pow;
  const step = scaled <= 1 ? pow : scaled <= 2 ? 2 * pow : scaled <= 5 ? 5 * pow : 10 * pow;
  const niceStep = Math.max(1, Math.round(step));
  const max = Math.ceil(rawMax / niceStep) * niceStep;
  const ticks: number[] = [];
  for (let v = 0; v <= max; v += niceStep) ticks.push(v);
  return { max, ticks };
}

function formatTooltipRange(bucket: PeakConcurrencyBucket, granularity: ConcurrencyGranularity): string {
  const start = new Date(bucket.ts);
  const end = new Date(bucket.endTs);
  if (Number.isNaN(start.getTime())) return bucket.ts;
  if (granularity === "1d") {
    return start.toLocaleDateString("en-GB", { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
  }
  const datePart = start.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
  const startTime = start.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  const endTime = Number.isNaN(end.getTime()) ? "" : end.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  return endTime ? `${datePart}, ${startTime}–${endTime}` : `${datePart}, ${startTime}`;
}

function formatPeakTimestamp(iso: string | null, granularity: ConcurrencyGranularity): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  if (granularity === "1d") {
    return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
  }
  return d.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}

export interface PeakConcurrencyChartProps {
  /** Live current running count from the 3s `/api/processes` query. */
  liveCurrentRunning?: number | null;
  /** Timestamp (`asOf`) of the live `/api/processes` snapshot. */
  liveAsOf?: string | null;
  /** Whether the most recent live `/api/processes` refresh failed. */
  liveError?: boolean;
  /** Provider scope represented by `liveCurrentRunning` (omit/null for all providers). */
  liveProvider?: string | null;
  /** Optional provider filter for the concurrency history query (omit for all providers). */
  provider?: string;
  /** Optional fallback current running count from `/api/processes` (legacy prop alias). */
  currentRunningFallback?: number | null;
  className?: string;
}

/**
 * Responsive SVG line graph showing peak concurrent running agents over time.
 * Strictly a line graph (never a bar chart), with range/granularity selectors, KPI summary cards,
 * interactive tooltip, and honest loading/error/unsupported states.
 */
export function PeakConcurrencyChart({
  liveCurrentRunning,
  liveAsOf = null,
  liveError = false,
  liveProvider = null,
  provider,
  currentRunningFallback = null,
  className,
}: PeakConcurrencyChartProps) {
  const [range, setRange] = React.useState<ConcurrencyRange>("24h");
  const [granularity, setGranularity] = React.useState<ConcurrencyGranularity>("1h");
  const [hoverIdx, setHoverIdx] = React.useState<number | null>(null);
  const [containerEl, setContainerEl] = React.useState<HTMLDivElement | null>(null);
  const width = useContainerWidth(containerEl);
  const gradientId = `peak-area-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const rangeSpec = RANGE_OPTIONS.find((r) => r.value === range) ?? RANGE_OPTIONS[0]!;
  const query = usePeakConcurrencyQuery(range, granularity, true, provider);
  const data = query.data;

  const handleRangeChange = (next: ConcurrencyRange) => {
    setRange(next);
    setHoverIdx(null);
    const spec = RANGE_OPTIONS.find((r) => r.value === next)!;
    if (!spec.allowed.includes(granularity)) {
      setGranularity(spec.defaultGranularity);
    }
  };

  const handleGranularityChange = (next: ConcurrencyGranularity) => {
    setGranularity(next);
    setHoverIdx(null);
  };

  const coveredFromMs = React.useMemo(() => {
    if (!data?.truncated || !data.coveredFrom) return null;
    const ms = Date.parse(data.coveredFrom);
    return Number.isFinite(ms) ? ms : null;
  }, [data?.coveredFrom, data?.truncated]);

  // Exclude uncovered / partially uncovered buckets from the rendered line graph so false zeros are never plotted,
  // while preserving buckets backed by persisted live-parity snapshots (`b.sampled === true`).
  const buckets = React.useMemo(() => {
    const raw = data?.buckets ?? [];
    if (coveredFromMs === null) return raw;
    return raw.filter((b) => b.sampled === true || Date.parse(b.ts) >= coveredFromMs);
  }, [coveredFromMs, data?.buckets]);
  const rawMax = React.useMemo(() => buckets.reduce((m, b) => Math.max(m, b.peak), 0), [buckets]);
  const yScale = React.useMemo(() => niceYMax(rawMax), [rawMax]);

  const svgWidth = Math.max(300, width || 680);
  const plotW = Math.max(100, svgWidth - PAD_LEFT - PAD_RIGHT);
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

  const bucketXs = React.useMemo(
    () => computeBucketXPositions(buckets, plotW, PAD_LEFT),
    [buckets, plotW],
  );

  const xOf = React.useCallback(
    (index: number) => bucketXs[index] ?? PAD_LEFT + plotW / 2,
    [bucketXs, plotW],
  );

  const yOf = React.useCallback(
    (value: number) => PAD_TOP + plotH - (Math.min(value, yScale.max) / yScale.max) * plotH,
    [plotH, yScale.max],
  );

  const { linePath, areaPath, isolatedIndices } = React.useMemo(
    () =>
      computePeakConcurrencyPaths({
        buckets,
        xs: bucketXs,
        yOf,
        baselineY: PAD_TOP + plotH,
        bucketMs: data?.bucketMs ?? null,
      }),
    [bucketXs, buckets, data?.bucketMs, plotH, yOf],
  );

  const xTicks = React.useMemo(
    () => computePeakConcurrencyXTicks(buckets, granularity, range, plotW, PAD_LEFT),
    [buckets, granularity, plotW, range],
  );

  const coveredFromLabel = formatPeakTimestamp(data?.truncated ? data.coveredFrom : null, granularity);
  const summaryLabels = formatPeakConcurrencySummary({
    rangePeak: data?.rangePeak ?? null,
    averagePeak: data?.averagePeak ?? null,
    truncated: data?.truncated === true,
    coveredFromLabel,
  });

  const hoveredBucket = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < buckets.length ? buckets[hoverIdx] : null;
  const currentRunningSelection = selectCurrentRunning({
    provider,
    live: {
      value: liveCurrentRunning !== undefined ? liveCurrentRunning : currentRunningFallback,
      asOf: liveAsOf,
      provider: liveProvider,
    },
    liveIsError: liveError,
    history: data
      ? {
          value: data.currentRunning,
          asOf: data.currentRunningAsOf ?? null,
          provider: provider ?? null,
        }
      : null,
    historyIsError: query.isError,
  });
  const peakAtLabel = formatPeakTimestamp(data?.rangePeakAt ?? null, granularity);

  const handlePointerMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (buckets.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const scaledX = (relX / Math.max(1, rect.width)) * svgWidth;
    const clamped = Math.max(PAD_LEFT, Math.min(PAD_LEFT + plotW, scaledX));
    let nearestIdx = 0;
    let nearestDist = Infinity;
    for (let i = 0; i < bucketXs.length; i++) {
      const dist = Math.abs(bucketXs[i]! - clamped);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIdx = i;
      }
    }
    setHoverIdx(nearestIdx);
  };

  const tooltipLeftPct =
    hoverIdx !== null && buckets.length > 0 ? Math.min(82, Math.max(18, (xOf(hoverIdx) / svgWidth) * 100)) : 50;

  return (
    <Card className={cn("min-w-0 gap-4 overflow-x-clip", className)} data-slot="peak-concurrency-card">
      <CardHeader className="min-w-0 gap-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <CardTitle className="flex items-center gap-2 text-base">
              <Activity className="size-4 text-primary" aria-hidden />
              Peak concurrent agents
            </CardTitle>
            <CardDescription>
              Highest number of simultaneously running agents in each time bucket, combining persisted live snapshots (including idle agent pods) with gateway request history (10 min active window per request, idle gaps split).
            </CardDescription>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div
              className="inline-flex items-center rounded-md border bg-muted/40 p-0.5"
              role="group"
              aria-label="Time range"
              data-slot="peak-concurrency-range"
            >
              {RANGE_OPTIONS.map((opt) => (
                <Button
                  key={opt.value}
                  type="button"
                  size="sm"
                  variant={range === opt.value ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={range === opt.value}
                  onClick={() => handleRangeChange(opt.value)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
            <div
              className="inline-flex items-center rounded-md border bg-muted/40 p-0.5"
              role="group"
              aria-label="Granularity"
              data-slot="peak-concurrency-granularity"
            >
              {rangeSpec.allowed.map((g) => (
                <Button
                  key={g}
                  type="button"
                  size="sm"
                  variant={granularity === g ? "secondary" : "ghost"}
                  className="h-7 px-2.5 text-xs"
                  aria-pressed={granularity === g}
                  onClick={() => handleGranularityChange(g)}
                >
                  {GRANULARITY_LABELS[g]}
                </Button>
              ))}
            </div>
          </div>
        </div>

        {/* Summary KPIs */}
        <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-3" data-slot="peak-concurrency-kpis">
          <div className="min-w-0 rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Range peak</div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-xl font-semibold tabular-nums" data-slot="peak-concurrency-range-peak">
                {summaryLabels.rangePeak}
              </span>
              {peakAtLabel ? <span className="truncate text-xs text-muted-foreground">{peakAtLabel}</span> : null}
            </div>
          </div>
          <div className="min-w-0 rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Average peak</div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-xl font-semibold tabular-nums" data-slot="peak-concurrency-avg-peak">
                {summaryLabels.averagePeak}
              </span>
              <span className="truncate text-xs text-muted-foreground">per bucket</span>
            </div>
          </div>
          <div className="min-w-0 rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Current running</div>
            <div className="mt-0.5 flex items-baseline gap-2">
              <span className="text-xl font-semibold tabular-nums" data-slot="peak-concurrency-current">
                {currentRunningSelection.value !== null ? currentRunningSelection.value : "—"}
              </span>
              <span className="truncate text-xs text-muted-foreground">
                {currentRunningSelection.stale
                  ? "stale"
                  : currentRunningSelection.source === "live"
                    ? "live"
                    : currentRunningSelection.source === "history"
                      ? "history"
                      : "unavailable"}
              </span>
            </div>
          </div>
        </div>
      </CardHeader>

      <CardContent className="min-w-0 overflow-x-clip">
        {query.isLoading ? (
          <div
            className="h-[240px] w-full animate-pulse rounded-md bg-muted"
            aria-label="Loading peak concurrency chart"
            data-slot="peak-concurrency-loading"
          />
        ) : query.isError ? (
          <ErrorBanner message="Could not load peak concurrency history from the console API." />
        ) : data?.unsupported ? (
          <div
            className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200"
            data-slot="peak-concurrency-unsupported"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p className="min-w-0 break-words">
              {data.error ?? "Peak concurrency history is unavailable on this gateway version."}
            </p>
          </div>
        ) : data?.error ? (
          <ErrorBanner message={`Peak concurrency unavailable: ${data.error}`} />
        ) : buckets.length === 0 ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {summaryLabels.emptyMessage}
          </p>
        ) : (
          <div className="min-w-0 space-y-2 overflow-x-clip">
            <div
              ref={setContainerEl}
              className="relative w-full min-w-0 select-none overflow-x-clip"
              onMouseLeave={() => setHoverIdx(null)}
            >
              {hoveredBucket && hoverIdx !== null ? (
                <div
                  role="tooltip"
                  data-slot="peak-concurrency-tooltip"
                  style={{ left: `${tooltipLeftPct}%`, transform: "translateX(-50%)" }}
                  className="pointer-events-none absolute top-1 z-20 max-w-[min(240px,90%)] rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
                >
                  <div className="font-medium text-muted-foreground">
                    {formatTooltipRange(hoveredBucket, granularity)}
                  </div>
                  <div className="mt-0.5 flex items-baseline gap-2 tabular-nums">
                    <span className="font-semibold text-foreground">
                      {hoveredBucket.peak} peak {hoveredBucket.peak === 1 ? "agent" : "agents"}
                    </span>
                    <span className="text-muted-foreground">
                      ({hoveredBucket.sessions} {hoveredBucket.sessions === 1 ? "session" : "sessions"})
                    </span>
                  </div>
                </div>
              ) : null}

              <svg
                role="img"
                aria-label={`Line graph of peak concurrent running agents over ${range} (${GRANULARITY_LABELS[granularity]}). Range peak ${data?.rangePeak ?? "—"}, average peak ${data?.averagePeak !== null && data?.averagePeak !== undefined ? data.averagePeak.toFixed(1) : "—"}.`}
                viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
                className="block h-[240px] w-full max-w-full touch-pan-y overflow-visible"
                data-slot="peak-concurrency-svg"
                onMouseMove={handlePointerMove}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--primary)" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="var(--primary)" stopOpacity="0.01" />
                  </linearGradient>
                </defs>

                {/* Horizontal grid lines + Y-axis labels */}
                {yScale.ticks.map((tick) => {
                  const y = yOf(tick);
                  return (
                    <g key={tick}>
                      <line
                        x1={PAD_LEFT}
                        x2={PAD_LEFT + plotW}
                        y1={y}
                        y2={y}
                        stroke="var(--border)"
                        strokeWidth={1}
                        strokeDasharray={tick === 0 ? undefined : "3 3"}
                      />
                      <text
                        x={PAD_LEFT - 8}
                        y={y}
                        textAnchor="end"
                        dominantBaseline="central"
                        fontSize={11}
                        fill="var(--muted-foreground)"
                      >
                        {tick}
                      </text>
                    </g>
                  );
                })}

                {/* X-axis tick labels */}
                {xTicks.map((t) => (
                  <text
                    key={t.idx}
                    x={xOf(t.idx)}
                    y={CHART_HEIGHT - 10}
                    textAnchor={t.anchor}
                    fontSize={11}
                    fill="var(--muted-foreground)"
                  >
                    {t.label}
                  </text>
                ))}

                {/* Subtle area fill underneath the line */}
                {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} data-slot="peak-concurrency-area" /> : null}

                {/* Primary line path (strictly a line graph, broken across missing-bucket gaps) */}
                {linePath ? (
                  <path
                    d={linePath}
                    fill="none"
                    stroke="var(--primary)"
                    strokeWidth={2.25}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    data-slot="peak-concurrency-line"
                  />
                ) : null}

                {/* Isolated single-bucket points separated by missing-bucket gaps */}
                {isolatedIndices.map((idx) => (
                  <circle
                    key={`iso-${buckets[idx]!.ts}`}
                    cx={xOf(idx)}
                    cy={yOf(buckets[idx]!.peak)}
                    r={3.5}
                    fill="var(--primary)"
                    data-slot="peak-concurrency-isolated-point"
                  />
                ))}

                {/* Hover vertical guide line */}
                {hoverIdx !== null ? (
                  <line
                    x1={xOf(hoverIdx)}
                    x2={xOf(hoverIdx)}
                    y1={PAD_TOP}
                    y2={PAD_TOP + plotH}
                    stroke="var(--muted-foreground)"
                    strokeWidth={1}
                    strokeDasharray="3 3"
                    opacity={0.7}
                  />
                ) : null}

                {/* Data point dots (shown always for sparse series, and emphasized on hover) */}
                {buckets.map((b, i) => {
                  const isHovered = hoverIdx === i;
                  const showAlways = buckets.length <= 36;
                  if (!showAlways && !isHovered) return null;
                  return (
                    <circle
                      key={b.ts}
                      cx={xOf(i)}
                      cy={yOf(b.peak)}
                      r={isHovered ? 5 : 2.75}
                      fill={isHovered ? "var(--primary)" : "var(--background)"}
                      stroke="var(--primary)"
                      strokeWidth={2}
                      data-slot="peak-concurrency-dot"
                    />
                  );
                })}
              </svg>
            </div>

            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {data?.totalSessions ?? 0} distinct {data?.totalSessions === 1 ? "session" : "sessions"} in window
                {data?.truncated ? (
                  <>
                    {" "}
                    <Badge variant="warning" className="ml-1">
                      {coveredFromLabel ? `truncated (complete from ${coveredFromLabel})` : "truncated"}
                    </Badge>
                  </>
                ) : null}
              </span>
              {query.isFetching && !query.isLoading ? <span>Refreshing...</span> : null}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
