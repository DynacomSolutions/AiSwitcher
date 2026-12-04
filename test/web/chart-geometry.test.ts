import { expect, test } from "bun:test";
import {
  bucketLabel, clampStep, formatBarAriaLabel, isDefaultView, lowerBound, MAX_ZOOM_STEP, minSlot, niceScale, pinchStep, plotWidth, rangeIndexes, scrollForCentre,
  slotWidth, stepToFit, stepZoom, thinLabels, visibleIndexes,
} from "../../apps/web/src/lib/chart-geometry.ts";

const days = (n: number) => Array.from({ length: n }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);

test("a bar is never narrower than its minimum, and the slot grows by steps", () => {
  expect(minSlot(14)).toBe(18);
  expect(minSlot(8)).toBe(10);
  // The bar is 80% of the slot.
  expect(slotWidth(14, 0) * 0.8).toBeGreaterThanOrEqual(14);
  expect(slotWidth(8, 0) * 0.8).toBeGreaterThanOrEqual(8);
  expect(slotWidth(14, 1)).toBeCloseTo(27, 9);
  expect(slotWidth(14, 99)).toBe(slotWidth(14, MAX_ZOOM_STEP));
});

test("zoom steps clamp at both ends", () => {
  expect(stepZoom(0, "out")).toBe(0);
  expect(stepZoom(0, "in")).toBe(1);
  expect(stepZoom(MAX_ZOOM_STEP, "in")).toBe(MAX_ZOOM_STEP);
  expect(clampStep(-3)).toBe(0);
  expect(clampStep(2.4)).toBe(2);
});

test("a pinch maps the finger distance ratio to steps", () => {
  expect(pinchStep(2, 100, 100)).toBe(2);
  expect(pinchStep(2, 100, 150)).toBe(3);
  expect(pinchStep(2, 100, 66.7)).toBe(1);
  expect(pinchStep(2, 100, 10_000)).toBe(MAX_ZOOM_STEP);
  expect(pinchStep(2, 0, 100)).toBe(2);
});

test("the plot fills the container when buckets are few", () => {
  expect(plotWidth(10, 18, 300)).toBe(300);
  expect(plotWidth(100, 18, 300)).toBe(1800);
});

test("label thinning keeps the newest bucket and leaves room for each label", () => {
  const keys = days(30);
  const shown = thinLabels(keys, 18, 36);
  // 36 + 12 px per label over 18 px slots: every third bucket.
  expect(shown).toHaveLength(10);
  expect(shown[shown.length - 1]).toBe(keys[29]);
  for (let i = 1; i < shown.length; i++) expect(keys.indexOf(shown[i]!) - keys.indexOf(shown[i - 1]!)).toBe(3);
  expect(thinLabels(keys, 100, 36)).toHaveLength(30);
  expect(thinLabels([], 18, 36)).toEqual([]);
});

test("labels are short and never rotated text", () => {
  expect(bucketLabel("2026-11-19", "day")).toBe("11-19");
  expect(bucketLabel("2026-11-16", "week")).toBe("11-16");
  expect(bucketLabel("2026-11-01", "month")).toBe("2026-11");
  expect(bucketLabel("2026-11-19", "day", true)).toBe("26-11-19");
});

test("the visible indexes follow the scroll position", () => {
  expect(visibleIndexes(0, 100, 10, 50)).toEqual({ first: 0, last: 9 });
  expect(visibleIndexes(95, 100, 10, 50)).toEqual({ first: 9, last: 19 });
  expect(visibleIndexes(400, 100, 10, 50)).toEqual({ first: 40, last: 49 });
  expect(visibleIndexes(0, 100, 10, 0).last).toBe(-1);
});

test("a range in the URL maps to bucket indexes and clamps", () => {
  const keys = days(30);
  expect(lowerBound(keys, "2026-01-10")).toBe(9);
  expect(lowerBound(keys, "2025-01-01")).toBe(0);
  expect(lowerBound(keys, "2027-01-01")).toBe(30);
  expect(rangeIndexes(keys, "2026-01-05", "2026-01-12")).toEqual({ first: 4, last: 11 });
  expect(rangeIndexes(keys, "2025-12-01", "2026-03-01")).toEqual({ first: 0, last: 29 });
  expect(rangeIndexes(keys, "2026-02-01", "2026-03-01")).toBeNull();
  expect(rangeIndexes(keys, "2026-01-12", "2026-01-05")).toBeNull();
  expect(rangeIndexes(keys, "", "")).toBeNull();
});

test("the step that fits a range, and the default view that stays out of the URL", () => {
  expect(stepToFit(10, 1000, 14)).toBeGreaterThan(stepToFit(40, 1000, 14));
  expect(stepToFit(10_000, 300, 14)).toBe(0);
  expect(isDefaultView(0, 700, 300, 1000)).toBe(true);
  expect(isDefaultView(0, 100, 300, 1000)).toBe(false);
  expect(isDefaultView(2, 700, 300, 1000)).toBe(false);
  expect(isDefaultView(0, 0, 300, 300)).toBe(true);
});

test("zoom keeps the centre bucket in the middle and never scrolls past the plot", () => {
  expect(scrollForCentre(50, 20, 200, 2000)).toBe(900);
  expect(scrollForCentre(1, 20, 200, 2000)).toBe(0);
  expect(scrollForCentre(99, 20, 200, 2000)).toBe(1800);
  expect(scrollForCentre(5, 20, 200, 100)).toBe(0);
});

test("the y scale has round ticks and a maximum above the data", () => {
  expect(niceScale(0)).toEqual({ max: 1, ticks: [0, 1] });
  const s = niceScale(870, 4);
  expect(s.max).toBeGreaterThanOrEqual(870);
  expect(s.ticks[0]).toBe(0);
  expect(s.ticks[s.ticks.length - 1]).toBe(s.max);
  expect(niceScale(1_234_567).max).toBeGreaterThanOrEqual(1_234_567);
  expect(niceScale(Number.NaN).ticks).toEqual([0, 1]);
});

test("bar aria labels include date, series value, and bucket total", () => {
  const fmt = (v: number) => `${v}k`;
  expect(formatBarAriaLabel("2026-11-19", "anthropic", 120, 450, "day", fmt, "tokens")).toBe(
    "2026-11-19, anthropic: 120k, total 450k tokens",
  );
  expect(formatBarAriaLabel("2026-11-16", "openai", 30, 80, "week", fmt, "est.")).toBe(
    "Week of 2026-11-16, openai: 30k, total 80k est.",
  );
  expect(formatBarAriaLabel("2026-11-01", "gemini", 10, 10, "month", fmt)).toBe(
    "2026-11-01, gemini: 10k, total 10k",
  );
});
