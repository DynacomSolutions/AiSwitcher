import type { ConcurrencyGranularity, ConcurrencyRange } from "../types/api.ts";

export const PEAK_CONCURRENCY_PAD_LEFT = 42;

export interface PeakConcurrencyXTick {
  idx: number;
  label: string;
  anchor: "start" | "middle" | "end";
}

export function formatPeakConcurrencyAxisTick(
  iso: string,
  granularity: ConcurrencyGranularity,
  range: ConcurrencyRange,
): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (granularity === "1d") {
    return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short" });
  }
  if (granularity === "6h" || range !== "24h") {
    return d.toLocaleString("en-GB", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

/**
 * Conservative rendered pixel width estimate for an 11px sans-serif axis tick label
 * (sized for wide glyphs such as DejaVu Sans `"26 Dec, 18:00"`).
 */
export function estimateTickLabelWidthPx(label: string): number {
  return Math.ceil(label.length * 7.8) + 8;
}

export const PEAK_CONCURRENCY_MIN_TICK_GAP_PX = 14;

function tickSpan(x: number, width: number, anchor: "start" | "middle" | "end"): [number, number] {
  if (anchor === "start") return [x, x + width];
  if (anchor === "end") return [x - width, x];
  return [x - width / 2, x + width / 2];
}

/**
 * Computes non-overlapping x-axis ticks for the peak concurrency line chart using
 * actual formatted label bounding boxes. Guarantees zero overlap at any plot width
 * while keeping the first and last buckets labelled whenever space permits.
 */
export function computePeakConcurrencyXTicks(
  buckets: ReadonlyArray<{ ts: string }>,
  granularity: ConcurrencyGranularity,
  range: ConcurrencyRange,
  plotW: number,
  padLeft = PEAK_CONCURRENCY_PAD_LEFT,
): PeakConcurrencyXTick[] {
  if (buckets.length === 0) return [];
  const labels = buckets.map((b) => formatPeakConcurrencyAxisTick(b.ts, granularity, range));
  const lastIdx = buckets.length - 1;
  if (buckets.length === 1) {
    return [{ idx: 0, label: labels[0]!, anchor: "middle" }];
  }

  const xAt = (idx: number) => padLeft + (idx / lastIdx) * plotW;
  const minGapPx = PEAK_CONCURRENCY_MIN_TICK_GAP_PX;
  const firstTick: PeakConcurrencyXTick = { idx: 0, label: labels[0]!, anchor: "start" };
  const lastTick: PeakConcurrencyXTick = { idx: lastIdx, label: labels[lastIdx]!, anchor: "end" };
  const [, firstRight] = tickSpan(xAt(0), estimateTickLabelWidthPx(labels[0]!), "start");
  const [lastLeft] = tickSpan(xAt(lastIdx), estimateTickLabelWidthPx(labels[lastIdx]!), "end");

  if (lastLeft - firstRight < minGapPx) {
    return [firstTick];
  }

  const maxLabelChars = labels.reduce((m, l) => Math.max(m, l.length), 0);
  const minTickSpacingPx = Math.ceil(maxLabelChars * 7.8) + 8 + minGapPx;
  const maxInteriorCount = Math.max(0, Math.min(6, Math.floor(plotW / minTickSpacingPx) - 1));

  const interior: PeakConcurrencyXTick[] = [];
  if (maxInteriorCount > 0 && buckets.length > 2) {
    const candidateStep = Math.max(1, Math.ceil(lastIdx / (maxInteriorCount + 1)));
    let prevRight = firstRight;
    for (let i = candidateStep; i < lastIdx; i += candidateStep) {
      const label = labels[i]!;
      const [left, right] = tickSpan(xAt(i), estimateTickLabelWidthPx(label), "middle");
      if (left - prevRight >= minGapPx && lastLeft - right >= minGapPx) {
        interior.push({ idx: i, label, anchor: "middle" });
        prevRight = right;
      }
    }
  }

  return [firstTick, ...interior, lastTick];
}

export interface PeakConcurrencySummaryLabels {
  rangePeak: string;
  averagePeak: string;
  emptyMessage: string;
}

/** Pure summary/empty-state formatter for the peak concurrency chart (never fabricates 0 / 0.0 for null summaries). */
export function formatPeakConcurrencySummary(data: {
  rangePeak: number | null;
  averagePeak: number | null;
  truncated: boolean;
  coveredFromLabel?: string | null;
}): PeakConcurrencySummaryLabels {
  return {
    rangePeak: data.rangePeak !== null ? String(data.rangePeak) : "—",
    averagePeak: data.averagePeak !== null ? data.averagePeak.toFixed(1) : "—",
    emptyMessage: data.truncated
      ? `No complete buckets remain in this window after truncation${data.coveredFromLabel ? ` (complete from ${data.coveredFromLabel})` : ""}.`
      : "No session buckets returned for this window.",
  };
}

export interface CurrentRunningCandidate {
  value: number | null | undefined;
  asOf?: string | null;
  /** Optional provider scope represented by this candidate (undefined/null/"" means all providers). */
  provider?: string | null;
}

export interface SelectCurrentRunningInput {
  /** Selected provider filter for the chart (undefined/null/"" means all providers). */
  provider?: string | null;
  /** Live 3s Processes snapshot (from `/api/processes`). */
  live: CurrentRunningCandidate | null | undefined;
  /** Whether the most recent live Processes refresh failed. */
  liveIsError?: boolean;
  /** History 60s snapshot (from `/api/dashboard/concurrency`). */
  history: CurrentRunningCandidate | null | undefined;
  /** Whether the most recent history refresh failed. */
  historyIsError?: boolean;
}

export interface CurrentRunningSelection {
  value: number | null;
  source: "live" | "history" | "none";
  stale: boolean;
}

function normalizeProviderScope(provider: string | null | undefined): string | null {
  if (typeof provider !== "string") return null;
  const trimmed = provider.trim();
  return trimmed === "" ? null : trimmed;
}

function isValidRunningCount(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseSnapshotMs(asOf: string | null | undefined): number | null {
  if (typeof asOf !== "string" || asOf.trim() === "") return null;
  const ms = Date.parse(asOf);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Selects the freshest valid current running agent count for the active provider scope.
 * Prioritises the live snapshot when both are valid and timestamps tie or are missing,
 * marks retained counts as stale when their source query errored, and falls back honestly
 * to history or null (`—`) when scoped live data is unavailable.
 */
export function selectCurrentRunning(input: SelectCurrentRunningInput): CurrentRunningSelection {
  const scope = normalizeProviderScope(input.provider);
  const liveScope = normalizeProviderScope(input.live?.provider);
  const historyScope = normalizeProviderScope(input.history?.provider);

  const liveMatchesScope = liveScope === scope;
  const historyMatchesScope = historyScope === scope;

  const liveValid = liveMatchesScope && isValidRunningCount(input.live?.value);
  const historyValid = historyMatchesScope && isValidRunningCount(input.history?.value);
  const liveIsError = input.liveIsError === true;
  const historyIsError = input.historyIsError === true;

  if (liveValid && !historyValid) {
    return { value: input.live!.value as number, source: "live", stale: liveIsError };
  }
  if (!liveValid && historyValid) {
    return {
      value: input.history!.value as number,
      source: "history",
      stale: historyIsError,
    };
  }
  if (!liveValid && !historyValid) {
    return { value: null, source: "none", stale: false };
  }

  const liveMs = parseSnapshotMs(input.live?.asOf);
  const historyMs = parseSnapshotMs(input.history?.asOf);
  const historyIsNewer = liveMs !== null && historyMs !== null && historyMs > liveMs;
  if (historyIsNewer && (!historyIsError || liveIsError)) {
    return {
      value: input.history!.value as number,
      source: "history",
      stale: historyIsError,
    };
  }
  return { value: input.live!.value as number, source: "live", stale: liveIsError };
}
