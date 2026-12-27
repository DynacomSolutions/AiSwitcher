import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PeakConcurrencyChart } from "@/components/peak-concurrency-chart";
import type { PeakConcurrencyDto } from "@/types/api";

describe("PeakConcurrencyChart truncated empty summaries", () => {
  test("renders dashes instead of 0 / 0.0 when truncated with no complete buckets", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const dto: PeakConcurrencyDto = {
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
    queryClient.setQueryData(["peak-concurrency", "24h", "1h", ""], dto);
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: queryClient }, createElement(PeakConcurrencyChart)),
    );
    expect(html).toMatch(/data-slot="peak-concurrency-range-peak">[^<]*—[^<]*</);
    expect(html).toMatch(/data-slot="peak-concurrency-avg-peak">[^<]*—[^<]*</);
    expect(html).not.toMatch(/data-slot="peak-concurrency-range-peak">[^<]*\b0\b/);
    expect(html).not.toMatch(/data-slot="peak-concurrency-avg-peak">[^<]*0\.0/);
    expect(html).toContain("No complete buckets remain in this window after truncation");
  });
});
