/**
 * Pure geometry of the scrolling time series chart: bar widths, zoom steps, label thinning, the visible range and
 * a nice y scale. No React and no DOM, so unit tests run in plain bun.
 */

/** Share of a slot left empty between two bars (nivo `padding`). */
export const BAR_PADDING = 0.2;
/** Smallest bar width in px: 14 on a touch screen, 8 with a mouse. */
export const MIN_BAR_TOUCH = 14;
export const MIN_BAR_DESKTOP = 8;
/** Each zoom step makes a slot this much wider. */
export const ZOOM_RATIO = 1.5;
export const MAX_ZOOM_STEP = 6;

export type ChartGranularity = "day" | "week" | "month";

/** The narrowest slot (bar plus its gap) that still gives bars of `minBar` px. */
export function minSlot(minBar: number): number {
  return Math.ceil(minBar / (1 - BAR_PADDING));
}

export function clampStep(step: number): number {
  return Math.max(0, Math.min(MAX_ZOOM_STEP, Math.round(step)));
}

/** Slot width in px at a zoom step. Step 0 is the narrowest. */
export function slotWidth(minBar: number, step: number): number {
  return minSlot(minBar) * ZOOM_RATIO ** clampStep(step);
}

/** One button press or wheel notch. `in` makes bars wider. */
export function stepZoom(step: number, direction: "in" | "out"): number {
  return clampStep(step + (direction === "in" ? 1 : -1));
}

/** The step a pinch gives: the finger distance ratio, in zoom steps. A zero start distance changes nothing. */
export function pinchStep(startStep: number, startDistance: number, distance: number): number {
  if (!(startDistance > 0) || !(distance > 0)) return clampStep(startStep);
  return clampStep(startStep + Math.log(distance / startDistance) / Math.log(ZOOM_RATIO));
}

/** Width of the plot in px. It fills the container when the buckets are few. */
export function plotWidth(count: number, slot: number, container: number): number {
  return Math.max(count * slot, container);
}

/**
 * Which labels to draw. A label needs `labelWidth` plus `gap`, so every k-th bucket gets one. The count runs back from
 * the newest bucket, so the newest always has a label.
 */
export function thinLabels(keys: readonly string[], slot: number, labelWidth: number, gap = 12): string[] {
  if (keys.length === 0 || !(slot > 0)) return [];
  const every = Math.max(1, Math.ceil((labelWidth + gap) / slot));
  const last = keys.length - 1;
  return keys.filter((_, i) => (last - i) % every === 0);
}

/** A rough label width in px. The component measures the real width when it can and falls back to this. */
export function estimateLabelWidth(text: string, fontPx: number): number {
  return Math.ceil(text.length * fontPx * 0.62);
}

/** The tick text of a bucket key: `MM-DD` for a day or a week, `YYYY-MM` for a month. `years` adds the year for long ranges. */
export function bucketLabel(key: string, by: ChartGranularity, years = false): string {
  if (by === "month") return key.slice(0, 7);
  return years ? key.slice(2) : key.slice(5);
}

/** First and last bucket index in view for a scroll position. Both are clamped to the buckets. */
export function visibleIndexes(scrollLeft: number, viewWidth: number, slot: number, count: number): { first: number; last: number } {
  if (count === 0 || !(slot > 0)) return { first: 0, last: -1 };
  const first = Math.max(0, Math.min(count - 1, Math.floor(scrollLeft / slot)));
  const last = Math.max(first, Math.min(count - 1, Math.ceil((scrollLeft + viewWidth) / slot) - 1));
  return { first, last };
}

/** Lowest index whose key is at or after `key`, or `keys.length` when none is. Keys sort as text. */
export function lowerBound(keys: readonly string[], key: string): number {
  let lo = 0;
  let hi = keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid]! < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Indexes of a `from` and `to` bucket key. The range is clamped to the buckets. Null when it holds no bucket. */
export function rangeIndexes(keys: readonly string[], from: string, to: string): { first: number; last: number } | null {
  if (keys.length === 0 || from === "" || to === "" || from > to) return null;
  const first = lowerBound(keys, from);
  const last = Math.min(keys.length - 1, lowerBound(keys, `${to}\u0000`) - 1);
  return first > last ? null : { first, last };
}

/** The largest zoom step at which `count` buckets still fit in `container` px. Step 0 when none fits. */
export function stepToFit(count: number, container: number, minBar: number): number {
  let best = 0;
  for (let s = 0; s <= MAX_ZOOM_STEP; s++) if (count * slotWidth(minBar, s) <= container) best = s;
  return best;
}

/** The scroll position that puts bucket `index` at the left edge, clamped to the plot. */
export function scrollForIndex(index: number, slot: number, viewWidth: number, plot: number): number {
  return Math.max(0, Math.min(plot - viewWidth, index * slot));
}

/** The scroll position that keeps bucket centre `centre` (fractional index) in the middle of the view. */
export function scrollForCentre(centre: number, slot: number, viewWidth: number, plot: number): number {
  return Math.max(0, Math.min(Math.max(0, plot - viewWidth), centre * slot - viewWidth / 2));
}

/** True when the view is the default: the narrowest zoom, scrolled to the newest bucket. Nothing then goes into the URL. */
export function isDefaultView(step: number, scrollLeft: number, viewWidth: number, plot: number): boolean {
  return clampStep(step) === 0 && scrollLeft >= plot - viewWidth - 1;
}

export interface NiceScale {
  max: number;
  ticks: number[];
}

/** A y scale with round tick values (1, 2, 2.5 or 5 times a power of ten). A zero or bad maximum gives 0 to 1. */
export function niceScale(maximum: number, wanted = 4): NiceScale {
  if (!Number.isFinite(maximum) || maximum <= 0) return { max: 1, ticks: [0, 1] };
  const raw = maximum / Math.max(1, wanted);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const unit = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((u) => u >= raw) ?? 10 * magnitude;
  const top = Math.ceil(maximum / unit - 1e-9) * unit;
  const ticks: number[] = [];
  for (let v = 0; v <= top + unit / 2; v += unit) ticks.push(Number(v.toPrecision(12)));
  return { max: ticks[ticks.length - 1]!, ticks };
}

/** Accessible label for one stacked bar segment: bucket date, series value, and bucket total. */
export function formatBarAriaLabel(
  bucketKey: string,
  seriesKey: string,
  seriesValue: number,
  total: number,
  granularity: ChartGranularity,
  formatValue: (value: number) => string,
  totalSuffix = "",
): string {
  const dateLabel = granularity === "week" ? `Week of ${bucketKey}` : bucketKey;
  const suffix = totalSuffix ? ` ${totalSuffix}` : "";
  return `${dateLabel}, ${seriesKey}: ${formatValue(seriesValue)}, total ${formatValue(total)}${suffix}`;
}
