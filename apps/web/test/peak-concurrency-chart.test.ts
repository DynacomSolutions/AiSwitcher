import { describe, expect, test } from "bun:test";
import { formatPeakConcurrencySummary, selectCurrentRunning } from "../src/lib/peak-concurrency-chart-ticks.ts";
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
      currentRunningAsOf: "2026-12-27T06:34:00.000Z",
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

describe("selectCurrentRunning", () => {
  test("prefers fresher live Processes count over stale 60s history count", () => {
    const selected = selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z" },
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z" },
    });
    expect(selected).toEqual({ value: 7, source: "live", stale: false });
  });

  test("prefers live on equal or missing timestamps", () => {
    expect(selectCurrentRunning({
      live: { value: 5, asOf: "2026-12-27T06:35:00.000Z" },
      history: { value: 3, asOf: "2026-12-27T06:35:00.000Z" },
    })).toEqual({ value: 5, source: "live", stale: false });

    expect(selectCurrentRunning({
      live: { value: 4, asOf: null },
      history: { value: 2, asOf: "2026-12-27T06:35:00.000Z" },
    })).toEqual({ value: 4, source: "live", stale: false });
  });

  test("uses history when its timestamp is strictly newer than live", () => {
    const selected = selectCurrentRunning({
      live: { value: 4, asOf: "2026-12-27T06:34:50.000Z" },
      history: { value: 6, asOf: "2026-12-27T06:35:00.000Z" },
    });
    expect(selected).toEqual({ value: 6, source: "history", stale: false });
  });

  test("keeps fresh live count when history refresh fails, and marks history fallback stale", () => {
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z" },
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z" },
      historyIsError: true,
    })).toEqual({ value: 7, source: "live", stale: false });

    expect(selectCurrentRunning({
      live: { value: null, asOf: null },
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z" },
      historyIsError: true,
    })).toEqual({ value: 2, source: "history", stale: true });
  });

  test("never leaks unscoped live count into a provider-filtered chart", () => {
    expect(selectCurrentRunning({
      provider: "codex",
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z", provider: null },
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z", provider: "codex" },
    })).toEqual({ value: 2, source: "history", stale: false });

    expect(selectCurrentRunning({
      provider: "codex",
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z", provider: null },
      history: null,
    })).toEqual({ value: null, source: "none", stale: false });

    expect(selectCurrentRunning({
      provider: "codex",
      live: { value: 3, asOf: "2026-12-27T06:35:03.000Z", provider: "codex" },
      history: { value: 1, asOf: "2026-12-27T06:34:00.000Z", provider: "codex" },
    })).toEqual({ value: 3, source: "live", stale: false });
  });

  test("compares live timestamp against currentRunningAsOf rather than series asOf", () => {
    const dto: PeakConcurrencyResponse = {
      range: "24h",
      granularity: "1h",
      since: "2026-12-26T07:00:00.000Z",
      until: "2026-12-27T07:00:00.000Z",
      bucketMs: 3600_000,
      rangePeak: 5,
      rangePeakAt: "2026-12-27T06:00:00.000Z",
      averagePeak: 2.0,
      currentRunning: 2,
      currentRunningAsOf: "2026-12-27T06:34:00.000Z",
      totalSessions: 5,
      truncated: false,
      coveredFrom: null,
      buckets: [],
      // Series asOf is newer than live, but currentRunningAsOf is older than live.
      asOf: "2026-12-27T06:35:30.000Z",
      error: null,
    };
    const selected = selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:00.000Z" },
      history: { value: dto.currentRunning, asOf: dto.currentRunningAsOf },
    });
    expect(selected).toEqual({ value: 7, source: "live", stale: false });
  });

  test("marks retained live count stale when liveIsError is true and prefers fresher non-errored history", () => {
    // Only retained live data (no history) with liveIsError: true -> stale, never live.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z" },
      liveIsError: true,
      history: null,
    })).toEqual({ value: 7, source: "live", stale: true });

    // Both queries errored -> retained live count is stale, never live.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z" },
      liveIsError: true,
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z" },
      historyIsError: true,
    })).toEqual({ value: 7, source: "live", stale: true });

    // Both queries errored, history is strictly fresher -> history is stale, never live.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:34:00.000Z" },
      liveIsError: true,
      history: { value: 2, asOf: "2026-12-27T06:35:03.000Z" },
      historyIsError: true,
    })).toEqual({ value: 2, source: "history", stale: true });

    // liveIsError: true, history non-errored but older -> retained live is stale, never live.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:35:03.000Z" },
      liveIsError: true,
      history: { value: 2, asOf: "2026-12-27T06:34:00.000Z" },
      historyIsError: false,
    })).toEqual({ value: 7, source: "live", stale: true });

    // liveIsError: true, history strictly fresher and non-errored -> prefers fresher history.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:34:00.000Z" },
      liveIsError: true,
      history: { value: 4, asOf: "2026-12-27T06:35:03.000Z" },
      historyIsError: false,
    })).toEqual({ value: 4, source: "history", stale: false });

    // Healthy live count is never overridden by an errored history snapshot even if its timestamp is newer.
    expect(selectCurrentRunning({
      live: { value: 7, asOf: "2026-12-27T06:34:00.000Z" },
      liveIsError: false,
      history: { value: 4, asOf: "2026-12-27T06:35:03.000Z" },
      historyIsError: true,
    })).toEqual({ value: 7, source: "live", stale: false });
  });
});
