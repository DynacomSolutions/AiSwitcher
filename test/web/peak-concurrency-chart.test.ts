import { describe, expect, test } from "bun:test";
import {
  computeBucketXPositions,
  computePeakConcurrencyPaths,
  computePeakConcurrencyXTicks,
  estimateTickLabelWidthPx,
  PEAK_CONCURRENCY_MIN_TICK_GAP_PX,
  PEAK_CONCURRENCY_PAD_LEFT,
} from "../../apps/web/src/lib/peak-concurrency-chart-ticks.ts";
import type { ConcurrencyGranularity, ConcurrencyRange } from "../../apps/web/src/types/api.ts";

const PAD_LEFT = PEAK_CONCURRENCY_PAD_LEFT;
const PAD_RIGHT = 20;

function makeBuckets(count: number, stepMs: number, startIso = "2026-12-20T00:00:00.000Z") {
  const start = Date.parse(startIso);
  return Array.from({ length: count }, (_, i) => ({
    ts: new Date(start + i * stepMs).toISOString(),
  }));
}

function tickBounds(x: number, width: number, anchor: "start" | "middle" | "end"): [number, number] {
  if (anchor === "start") return [x, x + width];
  if (anchor === "end") return [x - width, x];
  return [x - width / 2, x + width / 2];
}

describe("computePeakConcurrencyXTicks", () => {
  const widths = [300, 356, 390, 700, 944, 1440];
  const combos: Array<{ range: ConcurrencyRange; granularity: ConcurrencyGranularity; count: number; stepMs: number }> = [
    { range: "24h", granularity: "1h", count: 24, stepMs: 3600_000 },
    { range: "7d", granularity: "1h", count: 168, stepMs: 3600_000 },
    { range: "7d", granularity: "6h", count: 28, stepMs: 6 * 3600_000 },
    { range: "30d", granularity: "1d", count: 30, stepMs: 24 * 3600_000 },
  ];

  for (const combo of combos) {
    test(`never overlaps labels for ${combo.range}/${combo.granularity} across responsive widths`, () => {
      const buckets = makeBuckets(combo.count, combo.stepMs);
      const lastIdx = buckets.length - 1;
      for (const svgWidth of widths) {
        const plotW = Math.max(100, svgWidth - PAD_LEFT - PAD_RIGHT);
        const ticks = computePeakConcurrencyXTicks(buckets, combo.granularity, combo.range, plotW, PAD_LEFT);
        expect(ticks.length).toBeGreaterThanOrEqual(1);
        for (let i = 1; i < ticks.length; i++) {
          const prev = ticks[i - 1]!;
          const curr = ticks[i]!;
          const prevX = PAD_LEFT + (prev.idx / lastIdx) * plotW;
          const currX = PAD_LEFT + (curr.idx / lastIdx) * plotW;
          const [, prevRight] = tickBounds(prevX, estimateTickLabelWidthPx(prev.label), prev.anchor);
          const [currLeft] = tickBounds(currX, estimateTickLabelWidthPx(curr.label), curr.anchor);
          expect(currLeft - prevRight).toBeGreaterThanOrEqual(PEAK_CONCURRENCY_MIN_TICK_GAP_PX);
        }
      }
    });
  }
});

describe("computeBucketXPositions & computePeakConcurrencyPaths", () => {
  test("positions truncated/gapped buckets proportionally by timestamp and breaks line/area across missing buckets", () => {
    const HOUR_MS = 3600_000;
    const buckets = [
      { ts: "2026-12-26T00:00:00.000Z", endTs: "2026-12-26T01:00:00.000Z", peak: 205 },
      { ts: "2026-12-26T19:00:00.000Z", endTs: "2026-12-26T20:00:00.000Z", peak: 120 },
      { ts: "2026-12-26T20:00:00.000Z", endTs: "2026-12-26T21:00:00.000Z", peak: 140 },
    ];
    const plotW = 618; // 680 - 42 - 20
    const xs = computeBucketXPositions(buckets, plotW, PAD_LEFT);
    expect(xs[0]).toBeCloseTo(42, 3);
    // 19h / 20h of plotW = 42 + 0.95 * 618 = 629.1 (not uniform midpoint 351).
    expect(xs[1]).toBeCloseTo(42 + (19 / 20) * plotW, 3);
    expect(xs[2]).toBeCloseTo(660, 3);

    const { linePath, areaPath, isolatedIndices } = computePeakConcurrencyPaths({
      buckets,
      xs,
      yOf: (v) => 200 - v,
      baselineY: 210,
      bucketMs: HOUR_MS,
    });
    // Isolated 00:00 bucket must NOT be connected across the 19h gap to 19:00.
    expect(isolatedIndices).toEqual([0]);
    expect(linePath).toBe("M629.1,80.0 L660.0,60.0");
    expect(areaPath).toBe("M629.1,80.0 L660.0,60.0 L660.0,210.0 L629.1,210.0 Z");
  });
});
