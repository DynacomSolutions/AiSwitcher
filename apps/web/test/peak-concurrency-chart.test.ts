import { describe, expect, test } from "bun:test";
import { formatPeakConcurrencySummary } from "../src/lib/peak-concurrency-chart-ticks.ts";
import type { PeakConcurrencyResponse } from "../src/types/api.ts";

describe("PeakConcurrencyChart truncated empty summaries", () => {
  test("formats dashes instead of 0 / 0.0 when truncated with no complete buckets", () => {
    const dto: PeakConcurrencyResponse = {
      range: "24h",
      granularity: "1h",
      since: "2026-12-26T07:00:00.000Z",
      until: "2026-12-27T07:00:00.000Z",
      bucketMs: 3600_000,
      rangePeak: null,
      rangePeakAt: null,
      averagePeak: null,
      currentRunning: 2,
      totalSessions: 5,
      truncated: true,
      coveredFrom: "2026-12-27T06:30:00.000Z",
      buckets: [],
      asOf: "2026-12-27T06:35:00.000Z",
      error: null,
    };
    const labels = formatPeakConcurrencySummary({
      rangePeak: dto.rangePeak,
      averagePeak: dto.averagePeak,
      truncated: dto.truncated,
      coveredFromLabel: "27 Dec, 06:30",
    });
    expect(labels.rangePeak).toBe("—");
    expect(labels.averagePeak).toBe("—");
    expect(labels.emptyMessage).toBe("No complete buckets remain in this window after truncation (complete from 27 Dec, 06:30).");
  });

  test("formats numeric summaries and non-truncated empty message honestly", () => {
    const labels = formatPeakConcurrencySummary({
      rangePeak: 4,
      averagePeak: 1.5,
      truncated: false,
    });
    expect(labels.rangePeak).toBe("4");
    expect(labels.averagePeak).toBe("1.5");
    expect(labels.emptyMessage).toBe("No session buckets returned for this window.");
  });
});
