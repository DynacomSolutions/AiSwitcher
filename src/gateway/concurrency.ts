/**
 * Sweep-line peak concurrent running agents computation over real gateway session intervals.
 *
 * Pure module shared by the gateway admin API (`GET /usage/concurrency`), the console API
 * (`GET /api/agents/concurrency`), and unit tests.
 */

export const CONCURRENCY_RANGES = ["24h", "7d", "30d"] as const;
export type ConcurrencyRange = (typeof CONCURRENCY_RANGES)[number];

export const CONCURRENCY_GRANULARITIES = ["15m", "1h", "6h", "1d"] as const;
export type ConcurrencyGranularity = (typeof CONCURRENCY_GRANULARITIES)[number];

export interface ConcurrencyRangeSpec {
  range: ConcurrencyRange;
  durationMs: number;
  defaultGranularity: ConcurrencyGranularity;
  allowedGranularities: readonly ConcurrencyGranularity[];
}

export const CONCURRENCY_RANGE_SPECS: Readonly<Record<ConcurrencyRange, ConcurrencyRangeSpec>> = {
  "24h": {
    range: "24h",
    durationMs: 24 * 3600_000,
    defaultGranularity: "1h",
    allowedGranularities: ["15m", "1h", "6h"],
  },
  "7d": {
    range: "7d",
    durationMs: 7 * 24 * 3600_000,
    defaultGranularity: "1h",
    allowedGranularities: ["1h", "6h", "1d"],
  },
  "30d": {
    range: "30d",
    durationMs: 30 * 24 * 3600_000,
    defaultGranularity: "1d",
    allowedGranularities: ["6h", "1d"],
  },
};

export const CONCURRENCY_BUCKET_MS: Readonly<Record<ConcurrencyGranularity, number>> = {
  "15m": 15 * 60_000,
  "1h": 3600_000,
  "6h": 6 * 3600_000,
  "1d": 24 * 3600_000,
};

/** Hard cap on returned buckets to keep responses and SVG rendering bounded. */
export const MAX_CONCURRENCY_BUCKETS = 200;

/**
 * Maximum gap between two requests of a session before considering it an idle gap rather than
 * continuous active running time. Matches `AGENT_ACTIVE_WINDOW_MS` (10 minutes).
 */
export const SESSION_INTERVAL_IDLE_CAP_MS = 10 * 60_000;

/** A single real session activity interval in epoch milliseconds (`[startMs, endMs]`). */
export interface SessionActivityInterval {
  /** Session identifier (for optional deduplication). */
  sessionKey: string;
  /** First observed request timestamp in the window (ms). */
  startMs: number;
  /** Last observed request timestamp in the window (ms). */
  endMs: number;
}

/** One time bucket of peak concurrent running agents. */
export interface ConcurrencyBucket {
  /** ISO 8601 UTC start of the bucket. */
  ts: string;
  /** ISO 8601 UTC end of the bucket. */
  endTs: string;
  /** Peak number of simultaneously active agents at any instant in `[ts, endTs)`. */
  peak: number;
  /** Number of distinct sessions overlapping `[ts, endTs)`. */
  sessions: number;
}

export interface ConcurrencySeriesResult {
  range: ConcurrencyRange;
  granularity: ConcurrencyGranularity;
  since: string;
  until: string;
  bucketMs: number;
  /** Peak concurrent running agents across all buckets in the range. */
  rangePeak: number;
  /** ISO timestamp of the first bucket achieving `rangePeak`, or null when all buckets are 0. */
  rangePeakAt: string | null;
  /** Average of bucket peaks across the range (rounded to 1 decimal place). */
  averagePeak: number;
  /** Total distinct session intervals contributing to the range. */
  totalSessions: number;
  /** True when the underlying DB scan hit its row cap. */
  truncated: boolean;
  /** Ordered time buckets from `since` to `until`. */
  buckets: ConcurrencyBucket[];
}

export function isConcurrencyRange(value: string | undefined): value is ConcurrencyRange {
  return value === "24h" || value === "7d" || value === "30d";
}

export function isConcurrencyGranularity(value: string | undefined): value is ConcurrencyGranularity {
  return value === "15m" || value === "1h" || value === "6h" || value === "1d";
}

export interface ParsedConcurrencyParams {
  range: ConcurrencyRange;
  granularity: ConcurrencyGranularity;
  since: Date;
  until: Date;
  bucketMs: number;
}

/**
 * Validates `range` and `granularity` query parameters and aligns `[since, until)` to bucket boundaries.
 * Returns an error message string when invalid.
 */
export function parseConcurrencyParams(
  rangeRaw: string | undefined,
  granularityRaw: string | undefined,
  now: Date,
): ParsedConcurrencyParams | string {
  const range: ConcurrencyRange = rangeRaw === undefined || rangeRaw === "" ? "24h" : (rangeRaw as ConcurrencyRange);
  if (!isConcurrencyRange(range)) {
    return `range must be one of: ${CONCURRENCY_RANGES.join(", ")}`;
  }
  const spec = CONCURRENCY_RANGE_SPECS[range];
  const granularity: ConcurrencyGranularity =
    granularityRaw === undefined || granularityRaw === ""
      ? spec.defaultGranularity
      : (granularityRaw as ConcurrencyGranularity);
  if (!isConcurrencyGranularity(granularity)) {
    return `granularity must be one of: ${CONCURRENCY_GRANULARITIES.join(", ")}`;
  }
  if (!spec.allowedGranularities.includes(granularity)) {
    return `granularity "${granularity}" is not supported for range "${range}" (allowed: ${spec.allowedGranularities.join(", ")})`;
  }
  const bucketMs = CONCURRENCY_BUCKET_MS[granularity];
  const nowMs = now.getTime();
  // End of the current bucket (exclusive), aligned to UTC bucket boundary.
  const untilMs = Math.floor(nowMs / bucketMs) * bucketMs + bucketMs;
  const bucketCount = Math.min(MAX_CONCURRENCY_BUCKETS, Math.ceil(spec.durationMs / bucketMs));
  const sinceMs = untilMs - bucketCount * bucketMs;
  return {
    range,
    granularity,
    since: new Date(sinceMs),
    until: new Date(untilMs),
    bucketMs,
  };
}

/**
 * Computes exact peak concurrent running agents per time bucket using a sweep-line algorithm.
 *
 * Each interval `[startMs, endMs]` is treated as half-open `[startMs, endMs)` after enforcing
 * `endMs > startMs` (zero-length single-request intervals get a 1 ms span so they still count as
 * active at `startMs` without colliding with an ending event at the exact same instant).
 *
 * Tie-breaking: end events (`-1`) sort BEFORE start events (`+1`) at the same timestamp, so
 * back-to-back non-overlapping intervals `[a, b)` and `[b, c)` produce concurrency 1, not 2.
 */
export function computePeakConcurrencySeries(
  intervals: readonly SessionActivityInterval[],
  params: ParsedConcurrencyParams,
  opts: {
    /** Current live running count to fold into the latest bucket if higher than sweep-line peak. */
    currentLiveRunning?: number;
    truncated?: boolean;
  } = {},
): ConcurrencySeriesResult {
  const sinceMs = params.since.getTime();
  const untilMs = params.until.getTime();
  const bucketMs = params.bucketMs;
  const bucketCount = Math.max(1, Math.min(MAX_CONCURRENCY_BUCKETS, Math.round((untilMs - sinceMs) / bucketMs)));

  const buckets: ConcurrencyBucket[] = Array.from({ length: bucketCount }, (_, i) => {
    const start = sinceMs + i * bucketMs;
    return {
      ts: new Date(start).toISOString(),
      endTs: new Date(Math.min(untilMs, start + bucketMs)).toISOString(),
      peak: 0,
      sessions: 0,
    };
  });

  // Normalize and clamp intervals to [sinceMs, untilMs).
  // Merge identical sessionKeys only if caller passed duplicates by taking min start / max end.
  const clipped: Array<{ start: number; end: number }> = [];
  const distinctSessions = new Set<string>();
  const bucketSessions: Set<number>[] = Array.from({ length: bucketCount }, () => new Set<number>());

  let sessionIndex = 0;
  const keyToIdx = new Map<string, number>();

  for (const raw of intervals) {
    if (!Number.isFinite(raw.startMs) || !Number.isFinite(raw.endMs)) continue;
    const rawStart = Math.min(raw.startMs, raw.endMs);
    const rawEnd = Math.max(raw.startMs, raw.endMs);
    // Single-request interval: give it a minimal active duration of 1 ms so it registers in its bucket.
    const effectiveEnd = rawEnd === rawStart ? rawStart + 1 : rawEnd;
    if (effectiveEnd <= sinceMs || rawStart >= untilMs) continue;

    const start = Math.max(sinceMs, rawStart);
    const end = Math.min(untilMs, effectiveEnd);
    if (end <= start) continue;

    clipped.push({ start, end });

    const key = raw.sessionKey;
    let idx = keyToIdx.get(key);
    if (idx === undefined) {
      idx = sessionIndex++;
      keyToIdx.set(key, idx);
      distinctSessions.add(key);
    }

    const firstBucket = Math.max(0, Math.floor((start - sinceMs) / bucketMs));
    const lastBucket = Math.min(bucketCount - 1, Math.floor((end - 1 - sinceMs) / bucketMs));
    for (let b = firstBucket; b <= lastBucket; b++) {
      bucketSessions[b]!.add(idx);
    }
  }

  // Build sweep-line events: (time, delta) where delta = -1 (end) sorts before +1 (start).
  interface Event {
    t: number;
    delta: 1 | -1;
  }
  const events: Event[] = [];
  events.length = 0;
  for (const seg of clipped) {
    events.push({ t: seg.start, delta: 1 });
    events.push({ t: seg.end, delta: -1 });
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);

  // Sweep across bucket boundaries, updating the active count and each bucket's peak.
  let active = 0;
  let evIdx = 0;
  const totalEvents = events.length;

  for (let b = 0; b < bucketCount; b++) {
    const bStart = sinceMs + b * bucketMs;
    const bEnd = Math.min(untilMs, bStart + bucketMs);

    // Apply all events at or before bucket start (with -1 processed before +1 at bStart).
    while (evIdx < totalEvents && events[evIdx]!.t <= bStart) {
      active += events[evIdx]!.delta;
      evIdx++;
    }
    let bucketPeak = active;

    // Apply events strictly inside (bStart, bEnd).
    while (evIdx < totalEvents && events[evIdx]!.t < bEnd) {
      const t = events[evIdx]!.t;
      // Process all events at the exact same timestamp `t` before sampling peak
      // so end-before-start tie-breaking avoids phantom +1 spikes.
      while (evIdx < totalEvents && events[evIdx]!.t === t) {
        active += events[evIdx]!.delta;
        evIdx++;
      }
      if (active > bucketPeak) bucketPeak = active;
    }

    buckets[b]!.peak = Math.max(0, bucketPeak);
    buckets[b]!.sessions = bucketSessions[b]!.size;
  }

  // Fold live running count into the latest (current) bucket if higher.
  if (typeof opts.currentLiveRunning === "number" && Number.isFinite(opts.currentLiveRunning) && opts.currentLiveRunning > 0) {
    const last = buckets[buckets.length - 1]!;
    if (opts.currentLiveRunning > last.peak) {
      last.peak = Math.round(opts.currentLiveRunning);
    }
  }

  let rangePeak = 0;
  let rangePeakAt: string | null = null;
  let sumPeak = 0;
  for (const b of buckets) {
    sumPeak += b.peak;
    if (b.peak > rangePeak) {
      rangePeak = b.peak;
      rangePeakAt = b.ts;
    }
  }
  const averagePeak = buckets.length > 0 ? Math.round((sumPeak / buckets.length) * 10) / 10 : 0;

  return {
    range: params.range,
    granularity: params.granularity,
    since: params.since.toISOString(),
    until: params.until.toISOString(),
    bucketMs,
    rangePeak,
    rangePeakAt,
    averagePeak,
    totalSessions: distinctSessions.size,
    truncated: opts.truncated === true,
    buckets,
  };
}
