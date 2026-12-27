/**
 * Sweep-line peak concurrent running agents computation over real gateway session intervals.
 *
 * Pure module shared by the gateway admin API (`GET /usage/concurrency`), the console API
 * (`GET /api/dashboard/concurrency`), and unit tests.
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

/**
 * Bounded lookback cap for request latency (`ts - latency_ms`) when reconstructing each request's
 * active window `[ts - latency_ms, ts + SESSION_INTERVAL_IDLE_CAP_MS]`.
 */
export const SESSION_INTERVAL_MAX_LATENCY_MS = 15 * 60_000;

/** Total store read lookback before `since` so sessions active across `since` are included. */
export const SESSION_INTERVAL_LOOKBACK_MS = SESSION_INTERVAL_IDLE_CAP_MS + SESSION_INTERVAL_MAX_LATENCY_MS;

/** A single real session activity interval in epoch milliseconds (`[startMs, endMs]`). */
export interface SessionActivityInterval {
  /** Session identifier (for distinct-session counting; overlapping intervals are merged by the store). */
  sessionKey: string;
  /** Interval start timestamp (ms). */
  startMs: number;
  /** Interval end timestamp (ms). */
  endMs: number;
}

/** Result returned by `GatewayStore.sessionActivityIntervals`. */
export interface SessionActivityIntervalsResult {
  intervals: SessionActivityInterval[];
  /** True when the underlying DB scan hit its row cap (newest intervals are preserved). */
  truncated: boolean;
  /**
   * When `truncated` is true, the ISO UTC timestamp from which the result is guaranteed complete
   * (earliest `endMs` among kept intervals, clamped to `since`). Null when not truncated.
   */
  coveredFrom: string | null;
}

/** One raw gateway usage request used by `mergeSessionRequestIntervals`. */
export interface SessionRequestSample {
  sessionKey: string;
  tsMs: number;
  latencyMs?: number;
}

/** Exact live-parity running-agent count snapshot stored in `gateway_agent_concurrency_samples`. */
export interface ConcurrencySampleInput {
  sampledAt: Date;
  total: number;
  byProvider?: Record<string, number>;
}

/** Resolution of stored live concurrency snapshots (30 s). HA replicas coalesce onto the same slot. */
export const CONCURRENCY_SAMPLE_STEP_MS = 30_000;

/** Retention window for `gateway_agent_concurrency_samples` (35 days, covers the 30d chart + margin). */
export const CONCURRENCY_SAMPLE_RETENTION_MS = 35 * 24 * 3600_000;

/** Minimum interval between automatic retention prune passes on each writer process (1 hour). */
export const CONCURRENCY_SAMPLE_PRUNE_INTERVAL_MS = 3600_000;

/** Truncates a timestamp to the 30-second boundary so HA replicas coalesce onto one row. */
export function truncateConcurrencySampleTime(date: Date): Date {
  const ms = date.getTime();
  return new Date(Math.floor(ms / CONCURRENCY_SAMPLE_STEP_MS) * CONCURRENCY_SAMPLE_STEP_MS);
}

/**
 * Deterministic synthetic session key for model requests that carry no `session_key`.
 * Groups by `(app, identity)` (alongside `provider` in the caller's partition key) so
 * no-session-id clients count as 1 active agent per `(app, provider, identity)`, matching
 * live `summariseGatewayAgents`. Uses ASCII unit separator (`\u001f` / Postgres `chr(31)`)
 * because Postgres `text` forbids NUL (`\u0000`) bytes.
 */
export function noSessionIntervalKey(app: string, identity: string): string {
  return `no-session:\u001f${app}\u001f${identity}`;
}

/**
 * Converts raw gateway requests into merged active session intervals using the live running rule:
 * each request keeps its session active over `[ts - clampedLatencyMs, min(clipEndMs, ts + idleCapMs)]`.
 * Overlapping or touching intervals for the same session are merged; idle gaps split them into
 * separate intervals. Results are sorted newest first (`endMs DESC, startMs DESC`) so truncation
 * always preserves the most recent buckets.
 */
export function mergeSessionRequestIntervals(
  samples: readonly SessionRequestSample[],
  opts: {
    sinceMs: number;
    untilMs: number;
    clipEndMs?: number;
    idleCapMs?: number;
    maxLatencyMs?: number;
    maxRows?: number;
  },
): SessionActivityIntervalsResult {
  const idleCapMs = opts.idleCapMs ?? SESSION_INTERVAL_IDLE_CAP_MS;
  const maxLatencyMs = opts.maxLatencyMs ?? SESSION_INTERVAL_MAX_LATENCY_MS;
  const clipEndMs = opts.clipEndMs ?? opts.untilMs;
  const maxRows = Math.max(1, Math.min(Math.trunc(opts.maxRows ?? 50_000), 100_000));

  const bySession = new Map<string, Array<{ startMs: number; endMs: number }>>();
  for (const s of samples) {
    if (!Number.isFinite(s.tsMs)) continue;
    const rawLatency = typeof s.latencyMs === "number" && Number.isFinite(s.latencyMs) ? s.latencyMs : 0;
    const clampedLatency = Math.max(0, Math.min(rawLatency, maxLatencyMs));
    const startMs = s.tsMs - clampedLatency;
    const endMs = Math.min(clipEndMs, s.tsMs + idleCapMs);
    if (endMs < startMs) continue;
    let list = bySession.get(s.sessionKey);
    if (!list) {
      list = [];
      bySession.set(s.sessionKey, list);
    }
    list.push({ startMs, endMs });
  }

  const merged: SessionActivityInterval[] = [];
  for (const [sessionKey, list] of bySession) {
    list.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    let curStart = list[0]!.startMs;
    let curEnd = list[0]!.endMs;
    for (let i = 1; i < list.length; i++) {
      const next = list[i]!;
      if (next.startMs <= curEnd) {
        if (next.endMs > curEnd) curEnd = next.endMs;
      } else {
        if (curEnd > opts.sinceMs && curStart < opts.untilMs) {
          merged.push({ sessionKey, startMs: curStart, endMs: curEnd });
        }
        curStart = next.startMs;
        curEnd = next.endMs;
      }
    }
    if (curEnd > opts.sinceMs && curStart < opts.untilMs) {
      merged.push({ sessionKey, startMs: curStart, endMs: curEnd });
    }
  }

  // Newest intervals first so truncation always preserves recent buckets.
  merged.sort((a, b) => b.endMs - a.endMs || b.startMs - a.startMs);
  const truncated = merged.length > maxRows;
  const kept = truncated ? merged.slice(0, maxRows) : merged;
  let coveredFrom: string | null = null;
  if (truncated && kept.length > 0) {
    const oldestKeptEnd = kept[kept.length - 1]!.endMs;
    coveredFrom = new Date(Math.max(opts.sinceMs, oldestKeptEnd)).toISOString();
  }
  return { intervals: kept, truncated, coveredFrom };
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
  /** True when backed by a persisted live-parity concurrency snapshot (preserved even if ledger history was truncated). */
  sampled?: boolean;
}

export interface ConcurrencySeriesResult {
  range: ConcurrencyRange;
  granularity: ConcurrencyGranularity;
  since: string;
  until: string;
  bucketMs: number;
  /** Peak concurrent running agents across all buckets in the range, or null when truncated with no complete buckets. */
  rangePeak: number | null;
  /** ISO timestamp of the first bucket achieving `rangePeak`, or null when all buckets are 0 or unavailable. */
  rangePeakAt: string | null;
  /** Average of bucket peaks across the range (rounded to 1 decimal place), or null when truncated with no complete buckets. */
  averagePeak: number | null;
  /** Total distinct session intervals contributing to the range. */
  totalSessions: number;
  /** True when the underlying DB scan hit its row cap (newest intervals preserved). */
  truncated: boolean;
  /** When `truncated` is true, ISO UTC timestamp from which the series is guaranteed complete. Null when complete. */
  coveredFrom: string | null;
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
    /** Optional persisted sample peaks keyed by bucket start epoch ms. */
    samplePeaks?: ReadonlyMap<number, number>;
    truncated?: boolean;
    coveredFrom?: string | null;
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
  // Distinct session keys are tracked for `sessions`/`totalSessions`.
  // Overlapping intervals for the same session are already merged by the store (never merged here).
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

  // Merge persisted sample peaks before truncation filtering so valid stored samples
  // in buckets earlier than `coveredFrom` are preserved honestly.
  const samplePeaks = opts.samplePeaks;
  if (samplePeaks && samplePeaks.size > 0) {
    for (const b of buckets) {
      const samplePeak = samplePeaks.get(Date.parse(b.ts));
      if (samplePeak !== undefined) {
        b.sampled = true;
        if (samplePeak > b.peak) {
          b.peak = samplePeak;
        }
      }
    }
  }

  // When truncated, exclude uncovered and partially uncovered buckets (ts < coveredFrom)
  // unless a persisted live-parity sample exists for that bucket, so summaries and rendered
  // lines never include false zeros for dropped intervals while preserving real snapshots.
  const isTruncated = opts.truncated === true;
  const coveredFrom = isTruncated ? (opts.coveredFrom ?? null) : null;
  const coveredFromMs = coveredFrom ? Date.parse(coveredFrom) : NaN;
  const coveredBuckets = Number.isFinite(coveredFromMs)
    ? buckets.filter((b) => {
        const bMs = Date.parse(b.ts);
        return bMs >= coveredFromMs || (samplePeaks?.has(bMs) === true);
      })
    : buckets;

  let rangePeak: number | null = null;
  let rangePeakAt: string | null = null;
  let averagePeak: number | null = null;
  if (coveredBuckets.length > 0) {
    let peak = 0;
    let sumPeak = 0;
    for (const b of coveredBuckets) {
      sumPeak += b.peak;
      if (b.peak > peak) {
        peak = b.peak;
        rangePeakAt = b.ts;
      }
    }
    rangePeak = peak;
    averagePeak = Math.round((sumPeak / coveredBuckets.length) * 10) / 10;
  } else if (!isTruncated) {
    rangePeak = 0;
    averagePeak = 0;
  }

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
    truncated: isTruncated,
    coveredFrom,
    buckets: coveredBuckets,
  };
}
