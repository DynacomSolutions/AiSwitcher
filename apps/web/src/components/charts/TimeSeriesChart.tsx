import { Bar, type BarDatum, type BarItemProps } from "@nivo/bar";
import { Minus, Plus } from "lucide-react";
import type * as React from "react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  BAR_PADDING, bucketLabel, clampStep, estimateLabelWidth, formatBarAriaLabel, isDefaultView, MAX_ZOOM_STEP, MIN_BAR_DESKTOP, MIN_BAR_TOUCH, niceScale, pinchStep,
  plotWidth, rangeIndexes, scrollForCentre, slotWidth, stepToFit, stepZoom, thinLabels, visibleIndexes, type ChartGranularity,
} from "@/lib/chart-geometry";
import { placeTooltip, TOOLTIP_MARGIN } from "@/lib/tooltip-position";
import { cn } from "@/lib/utils";

/** The plot height in px. The skeleton uses the same number. */
export const CHART_HEIGHT = 288;
const MARGIN = { top: 8, right: 8, bottom: 28, left: 4 };
const AXIS_WIDTH = 52;
const LABEL_FONT_PX = 12;
/** The legend line keeps its height whether it holds series or not. */
const LEGEND_HEIGHT = 24;

export interface TimeSeriesBucket {
  /** The bucket start: a day key, or the first of the month. It sorts as text. */
  key: string;
  /** Value per series key. A missing key counts as zero. */
  values: Record<string, number>;
  /** The bucket is a whole week that the source could not split by day. */
  coarse?: boolean;
}

export interface VisibleRange {
  from: string;
  to: string;
}

export interface TimeSeriesChartProps {
  buckets: readonly TimeSeriesBucket[];
  /** Stack order from the bottom. */
  series: readonly string[];
  colourOf: (series: string) => string;
  granularity: ChartGranularity;
  formatValue: (value: number) => string;
  /** The compact text of a y axis tick. Defaults to `formatValue`. */
  formatAxis?: (value: number) => string;
  /** The tooltip total line, for example "tokens" or "est.". */
  totalSuffix?: string;
  ariaLabel: string;
  /** The visible bucket range kept in the URL. Null is the default view: narrowest zoom at the newest bucket. */
  range: VisibleRange | null;
  onRangeChange: (range: VisibleRange | null) => void;
  /** Optional formatter for legend labels (defaults to the raw series id). */
  formatSeriesLabel?: (series: string) => string;
  /** The note for a bucket that holds a whole week. */
  coarseNote?: string;
}

/** Theme-aware chart colours. nivo draws axis text as SVG text, which is painted with `fill`. */
const CHART_THEME = {
  text: { fill: "var(--muted-foreground)", fontSize: LABEL_FONT_PX },
  axis: { ticks: { line: { stroke: "var(--border)" }, text: { fill: "var(--muted-foreground)", fontSize: LABEL_FONT_PX } } },
  grid: { line: { stroke: "var(--border)", strokeWidth: 1 } },
};

function useIsTouch(): boolean {
  const [touch] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
  return touch;
}

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(Math.round(el.clientWidth));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Same box as the loaded chart, so the page does not move when data arrives. */
export function ChartSkeleton({ className }: { className?: string }) {
  return (
    <div data-slot="chart-skeleton" aria-hidden className={cn("flex flex-col gap-2", className)}>
      <div className="flex items-center justify-end" style={{ height: LEGEND_HEIGHT }}>
        <div className="h-8 w-24 animate-pulse rounded-md bg-muted" />
      </div>
      <div className="flex" style={{ height: CHART_HEIGHT }}>
        <div className="shrink-0" style={{ width: AXIS_WIDTH }} />
        <div className="min-w-0 flex-1 animate-pulse rounded-md bg-muted" />
      </div>
    </div>
  );
}

interface Hover {
  x: number;
  y: number;
  index: number;
  pinned: boolean;
}

interface ChartBarContextValue {
  buckets: readonly TimeSeriesBucket[];
  totals: readonly number[];
  granularity: ChartGranularity;
  formatValue: (value: number) => string;
  totalSuffix: string;
  pinnedIndex: number | null;
  onFocusBar: (index: number, el: SVGRectElement) => void;
  onBlurBar: () => void;
  onTogglePin: (index: number, el: SVGRectElement) => void;
  onDismiss: () => void;
}

const ChartBarContext = createContext<ChartBarContextValue | null>(null);

/** Keyboard-focusable bar item for `@nivo/bar`. Supports Tab focus, Enter/Space pin toggle, and Escape dismiss. */
function FocusableBarItem({ bar, borderRadius, isInteractive, onMouseEnter, onMouseLeave, onClick }: BarItemProps<BarDatum>) {
  const ctx = useContext(ChartBarContext);
  const width = Math.max(bar.width, 0);
  const height = Math.max(bar.height, 0);
  const focusable = isInteractive && width > 0 && height > 0;
  const bucket = ctx?.buckets[bar.data.index];
  const total = ctx?.totals[bar.data.index] ?? bar.data.value;
  const label =
    ctx && bucket
      ? formatBarAriaLabel(bucket.key, String(bar.data.id), bar.data.value, total, ctx.granularity, ctx.formatValue, ctx.totalSuffix)
      : undefined;
  const isPinned = ctx?.pinnedIndex === bar.data.index;

  const handleKeyDown = (event: React.KeyboardEvent<SVGRectElement>) => {
    if (!ctx) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      ctx.onTogglePin(bar.data.index, event.currentTarget);
    } else if (event.key === "Escape") {
      event.preventDefault();
      ctx.onDismiss();
    }
  };

  return (
    <g transform={`translate(${bar.x}, ${bar.y})`}>
      <rect
        width={width}
        height={height}
        rx={borderRadius}
        ry={borderRadius}
        fill={bar.data.fill ?? bar.color}
        tabIndex={focusable ? 0 : undefined}
        role={focusable ? "button" : undefined}
        aria-label={focusable ? label : undefined}
        aria-pressed={focusable ? isPinned : undefined}
        className={focusable ? "cursor-pointer focus:outline-none focus-visible:stroke-foreground focus-visible:stroke-2" : undefined}
        onMouseEnter={isInteractive ? (event) => onMouseEnter?.(bar.data, event) : undefined}
        onMouseLeave={isInteractive ? (event) => onMouseLeave?.(bar.data, event) : undefined}
        onClick={isInteractive ? (event) => onClick?.({ color: bar.color, ...bar.data }, event) : undefined}
        onFocus={focusable ? (event) => ctx?.onFocusBar(bar.data.index, event.currentTarget) : undefined}
        onBlur={focusable ? () => ctx?.onBlurBar() : undefined}
        onKeyDown={focusable ? handleKeyDown : undefined}
      />
    </g>
  );
}

/** A tooltip that stays inside the viewport. It is fixed, measured, then clamped or flipped before the browser paints it. */
function Tooltip({ x, y, children }: { x: number; y: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    el.style.maxWidth = `${Math.max(0, viewportWidth - TOOLTIP_MARGIN * 2)}px`;
    const { width, height } = el.getBoundingClientRect();
    const { left, top } = placeTooltip({ x, y }, { width, height }, { width: viewportWidth, height: viewportHeight });
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.visibility = "visible";
  });
  return (
    <div
      ref={ref}
      role="tooltip"
      style={{ left: 0, top: 0, visibility: "hidden" }}
      className="pointer-events-none fixed z-50 w-max max-w-[calc(100%-1rem)] rounded-lg border bg-popover px-3 py-2 text-meta text-popover-foreground shadow-md"
    >
      {children}
    </div>
  );
}

/**
 * A stacked bar chart over time that scrolls sideways. Each bar has a minimum width, the y axis is a fixed column
 * outside the scroller, and the chart opens at the newest bucket. Zoom changes the bar width in steps: pinch, ctrl and
 * wheel, or the "+" and "-" buttons. A tap pins the tooltip on touch. The visible range goes to the URL through
 * `onRangeChange`. The props are generic, so other pages can reuse it.
 */
export function TimeSeriesChart({
  buckets, series, colourOf, granularity, formatValue, formatAxis, formatSeriesLabel, totalSuffix = "", ariaLabel, range, onRangeChange, coarseNote = "Whole week",
}: TimeSeriesChartProps) {
  const touch = useIsTouch();
  const minBar = touch ? MIN_BAR_TOUCH : MIN_BAR_DESKTOP;
  const scroller = useRef<HTMLDivElement>(null);
  const width = useWidth(scroller);
  const keys = useMemo(() => buckets.map((b) => b.key), [buckets]);
  const count = keys.length;

  // The step is derived: the one the URL range implies, until the user zooms.
  const [chosen, setChosen] = useState<number | null>(null);
  const fromUrl = useMemo(() => {
    const idx = range ? rangeIndexes(keys, range.from, range.to) : null;
    return idx ? { ...idx, step: stepToFit(idx.last - idx.first + 1, width, minBar) } : null;
  }, [range, keys, width, minBar]);
  const step = clampStep(chosen ?? fromUrl?.step ?? 0);
  const slot = slotWidth(minBar, step);
  const plot = plotWidth(count, slot, width);

  const bucketTotals = useMemo(
    () => buckets.map((b) => series.reduce((sum, s) => sum + (b.values[s] ?? 0), 0)),
    [buckets, series],
  );
  const scale = useMemo(() => niceScale(Math.max(0, ...bucketTotals)), [bucketTotals]);
  const labelWidth = useMemo(() => {
    const widest = keys.reduce((w, k) => Math.max(w, estimateLabelWidth(bucketLabel(k, granularity, count > 400), LABEL_FONT_PX)), 0);
    return widest;
  }, [keys, granularity, count]);
  const tickValues = useMemo(() => thinLabels(keys, slot, labelWidth), [keys, slot, labelWidth]);
  const data = useMemo<BarDatum[]>(() => buckets.map((b) => ({ ...b.values, __key: b.key })), [buckets]);

  // Where to put the scroll after a layout change. A zoom sets an anchor; otherwise the view opens at the range or the newest bucket.
  const anchor = useRef<number | null>(null);
  const placed = useRef<{ keys: readonly string[]; width: number } | null>(null);
  const rangeNow = useRef(fromUrl);
  rangeNow.current = fromUrl;
  // The view follows the newest bucket until the user scrolls or zooms. Late data, a late width or a refetch keep it at the end.
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || width === 0) return;
    if (anchor.current === null && following.current && !rangeNow.current) {
      placed.current = { keys, width };
      el.scrollLeft = plot;
      const frame = window.requestAnimationFrame(() => {
        if (following.current && !rangeNow.current) el.scrollLeft = plot;
      });
      return () => window.cancelAnimationFrame(frame);
    }
    if (anchor.current !== null) {
      el.scrollLeft = scrollForCentre(anchor.current, slot, width, plot);
      anchor.current = null;
      return;
    }
    if (placed.current?.keys === keys && placed.current.width === width) return;
    placed.current = { keys, width };
    const target = rangeNow.current;
    el.scrollLeft = target ? Math.max(0, Math.min(plot - width, target.first * slot)) : plot;
  }, [keys, width, slot, plot]);

  // Report the visible range once scrolling and zooming settle.
  const report = useRef<number | undefined>(undefined);
  const settle = useCallback(() => {
    window.clearTimeout(report.current);
    report.current = window.setTimeout(() => {
      const el = scroller.current;
      if (!el || count === 0) return;
      // A scroll the page made itself (opening at the newest bucket) is not a view the user chose.
      if (following.current && !rangeNow.current) return;
      // From now on the step is the user's, so a range the URL implies cannot change it.
      setChosen((c) => c ?? step);
      if (isDefaultView(step, el.scrollLeft, el.clientWidth, plot)) return onRangeChange(null);
      const { first, last } = visibleIndexes(el.scrollLeft, el.clientWidth, slot, count);
      onRangeChange({ from: keys[first]!, to: keys[last]! });
    }, 300);
  }, [count, keys, onRangeChange, plot, slot, step]);
  useEffect(() => () => window.clearTimeout(report.current), []);

  const zoomTo = useCallback((next: number) => {
    const el = scroller.current;
    if (!el || next === step) return;
    anchor.current = (el.scrollLeft + el.clientWidth / 2) / slot;
    following.current = false;
    setChosen(next);
  }, [slot, step]);
  const zoomRef = useRef({ step, zoomTo });
  zoomRef.current = { step, zoomTo };

  // ctrl and wheel zoom needs a non-passive listener, because the browser page zoom must not run.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      following.current = false;
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomRef.current.zoomTo(stepZoom(zoomRef.current.step, e.deltaY < 0 ? "in" : "out"));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Pinch: two pointers change the bar width.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; step: number } | null>(null);
  const distance = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  const onPointerDown = (e: React.PointerEvent) => {
    following.current = false;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) pinch.current = { distance: distance(), step };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinch.current) zoomTo(pinchStep(pinch.current.step, pinch.current.distance, distance()));
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };

  // Tooltip. A mouse shows it on hover, keyboard focus shows it on focus, and a tap or Enter/Space pins it.
  const [hover, setHover] = useState<Hover | null>(null);
  const [hoverData, setHoverData] = useState(buckets);
  if (hoverData !== buckets) {
    setHoverData(buckets);
    setHover(null);
  }
  const pinned = hover?.pinned === true;
  const focusReveal = useRef<SVGRectElement | null>(null);
  const onFocusBar = useCallback((index: number, el: SVGRectElement) => {
    focusReveal.current = el;
    window.requestAnimationFrame(() => {
      if (focusReveal.current === el) focusReveal.current = null;
    });
    const rect = el.getBoundingClientRect();
    setHover({ x: rect.left + rect.width / 2, y: rect.top, index, pinned: false });
  }, []);
  const onBlurBar = useCallback(() => {
    setHover((cur) => (cur?.pinned ? cur : null));
  }, []);
  const onTogglePin = useCallback((index: number, el: SVGRectElement) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top;
    setHover((cur) =>
      cur && cur.index === index && cur.pinned
        ? { x, y, index, pinned: false }
        : { x, y, index, pinned: true },
    );
  }, []);
  const onDismiss = useCallback(() => setHover(null), []);
  const barContext = useMemo<ChartBarContextValue>(
    () => ({
      buckets,
      totals: bucketTotals,
      granularity,
      formatValue,
      totalSuffix,
      pinnedIndex: hover?.pinned ? hover.index : null,
      onFocusBar,
      onBlurBar,
      onTogglePin,
      onDismiss,
    }),
    [buckets, bucketTotals, granularity, formatValue, totalSuffix, hover?.pinned, hover?.index, onFocusBar, onBlurBar, onTogglePin, onDismiss],
  );
  useEffect(() => {
    if (!hover) return;
    const hide = () => setHover(null);
    const onScroll = (e: Event) => {
      if (e.target === scroller.current && focusReveal.current && document.activeElement === focusReveal.current) {
        const rect = focusReveal.current.getBoundingClientRect();
        focusReveal.current = null;
        setHover((cur) => (cur ? { ...cur, x: rect.left + rect.width / 2, y: rect.top } : null));
        return;
      }
      if (e.target === document || e.target === document.documentElement || e.target === scroller.current) {
        hide();
      }
    };
    const press = (e: Event) => {
      if (pinned && !(e.target instanceof Element && e.target.closest("[data-slot=time-series-plot] rect"))) hide();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("keydown", key);
    };
  }, [hover, pinned]);

  const bucket = hover ? buckets[hover.index] : undefined;
  const rows = bucket ? series.map((s) => ({ key: s, value: bucket.values[s] ?? 0 })).filter((r) => r.value > 0) : [];
  const total = rows.reduce((sum, r) => sum + r.value, 0);
  const plotHeight = CHART_HEIGHT - MARGIN.top - MARGIN.bottom;
  const axis = formatAxis ?? formatValue;
  const atMin = step === 0;
  const atMax = step >= MAX_ZOOM_STEP;

  return (
    <div data-slot="time-series-chart" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3" style={{ height: LEGEND_HEIGHT }}>
        <ul className="flex min-w-0 flex-1 items-center gap-x-4 overflow-x-auto whitespace-nowrap text-caption text-muted-foreground [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" aria-label="Series">
          {series.map((s) => (
            <li key={s} className="flex shrink-0 items-center gap-1.5">
              <span className="size-2 rounded-full" style={{ background: colourOf(s) }} aria-hidden />
              {formatSeriesLabel ? formatSeriesLabel(s) : s}
            </li>
          ))}
        </ul>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Zoom">
          <Button type="button" variant="ghost" size="icon" className="size-8" aria-label="Zoom out" disabled={atMin} onClick={() => zoomTo(stepZoom(step, "out"))}>
            <Minus className="size-4" aria-hidden />
          </Button>
          <Button type="button" variant="ghost" size="icon" className="size-8" aria-label="Zoom in" disabled={atMax} onClick={() => zoomTo(stepZoom(step, "in"))}>
            <Plus className="size-4" aria-hidden />
          </Button>
        </div>
      </div>
      <div className="flex" style={{ height: CHART_HEIGHT }}>
        <div className="relative shrink-0" style={{ width: AXIS_WIDTH }} aria-hidden>
          {scale.ticks.map((v) => (
            <span
              key={v}
              className="absolute right-1 -translate-y-1/2 text-caption tabular-nums text-muted-foreground"
              style={{ top: MARGIN.top + (1 - v / scale.max) * plotHeight }}
            >
              {axis(v)}
            </span>
          ))}
        </div>
        <div
          ref={scroller}
          data-slot="time-series-scroller"
          role="region"
          aria-label={ariaLabel}
          className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden overscroll-x-contain"
          style={{ touchAction: "pan-x pan-y" }}
          onScroll={settle}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
        >
          <div
            data-slot="time-series-plot"
            style={{ width: plot, height: CHART_HEIGHT }}
            onMouseMove={(event) =>
              setHover((cur) => (cur && !cur.pinned ? { ...cur, x: event.clientX, y: event.clientY } : cur))
            }
          >
            {width > 0 && count > 0 ? (
              <ChartBarContext.Provider value={barContext}>
                <Bar
                  data={data}
                  keys={[...series]}
                  indexBy="__key"
                  width={plot}
                  height={CHART_HEIGHT}
                  margin={MARGIN}
                  padding={BAR_PADDING}
                  valueScale={{ type: "linear", min: 0, max: scale.max }}
                  colors={({ id }) => colourOf(String(id))}
                  borderRadius={2}
                  animate={false}
                  axisTop={null}
                  axisRight={null}
                  axisLeft={null}
                  axisBottom={{ tickSize: 4, tickPadding: 6, tickRotation: 0, tickValues, format: (value: string) => bucketLabel(value, granularity, count > 400) }}
                  enableGridY
                  gridYValues={scale.ticks}
                  enableLabel={false}
                  theme={CHART_THEME}
                  isInteractive
                  barComponent={FocusableBarItem}
                  tooltip={() => null}
                  onMouseEnter={(datum, event) => setHover((cur) => (cur?.pinned ? cur : { x: event.clientX, y: event.clientY, index: datum.index, pinned: false }))}
                  onMouseLeave={() => setHover((cur) => (cur?.pinned ? cur : null))}
                  onClick={(datum, event) => setHover({ x: event.clientX, y: event.clientY, index: datum.index, pinned: true })}
                />
              </ChartBarContext.Provider>
            ) : null}
          </div>
        </div>
      </div>
      {hover && bucket ? (
        <Tooltip x={hover.x} y={hover.y}>
          <p className="whitespace-nowrap font-mono font-medium">
            {granularity === "week" ? `Week of ${bucket.key}` : bucket.key}
          </p>
          {bucket.coarse ? <p className="text-caption text-muted-foreground">{coarseNote}</p> : null}
          <ul className="mt-1.5 space-y-0.5">
            {rows.map((r) => (
              <li key={r.key} className="flex min-w-0 items-center gap-2 text-muted-foreground">
                <span className="size-2.5 shrink-0 rounded-sm" style={{ background: colourOf(r.key) }} />
                <span className="min-w-0 truncate">{r.key}</span>
                <span className="ml-auto shrink-0 whitespace-nowrap pl-4 tabular-nums">{formatValue(r.value)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-1.5 flex items-center gap-2 whitespace-nowrap border-t pt-1.5 font-bold">
            <span>Total</span>
            <span className="ml-auto pl-4 tabular-nums">{`${formatValue(total)}${totalSuffix ? ` ${totalSuffix}` : ""}`}</span>
          </div>
        </Tooltip>
      ) : null}
    </div>
  );
}
