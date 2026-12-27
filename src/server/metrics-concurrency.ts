import { AGENT_POD_GROUP_ENV } from "./agent-pods.ts";
import type { ConcurrencyGranularity, ConcurrencyRange } from "../gateway/concurrency.ts";

export const METRICS_QUERY_URL_ENV = "AIS_METRICS_QUERY_URL";

const REQUEST_TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 60_000;

export interface MetricsPodFloorParams {
  range: ConcurrencyRange;
  granularity: ConcurrencyGranularity;
  since: Date;
  until: Date;
  bucketMs: number;
  provider?: string;
}

export interface MetricsPodFloorDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

const cache = new Map<string, { expiresAt: number; peaks: Map<number, number> | null }>();

/** Clears the in-memory pod-floor query cache (used by tests). */
export function clearMetricsPodFloorCache(): void {
  cache.clear();
}

/**
 * Queries an optional Prometheus/VictoriaMetrics-compatible endpoint (`AIS_METRICS_QUERY_URL`)
 * for the historical peak count of Running pods in the `agents` namespace per bucket.
 *
 * Only runs when:
 * - `AIS_METRICS_QUERY_URL` is configured (non-empty)
 * - `AIS_AGENT_PODS_GROUP` is configured (cluster pod counting is enabled)
 * - `provider === undefined` (all-providers view)
 *
 * Returns a map of bucket start epoch ms -> integer peak pod count, or `null` on any error,
 * timeout, or malformed response. Never throws and never breaks `/api/dashboard/concurrency`.
 */
export async function loadHistoricalPodFloor(
  params: MetricsPodFloorParams,
  deps: MetricsPodFloorDeps = {},
): Promise<Map<number, number> | null> {
  const env = deps.env ?? process.env;
  const baseUrl = env[METRICS_QUERY_URL_ENV]?.trim();
  const podGroup = env[AGENT_POD_GROUP_ENV]?.trim();
  if (!baseUrl || !podGroup || params.provider !== undefined) return null;
  if (!Number.isFinite(params.bucketMs) || params.bucketMs <= 0) return null;

  let normalizedBase: string;
  try {
    if (baseUrl.includes("?") || baseUrl.includes("#")) return null;
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.search || parsed.hash) return null;
    normalizedBase = baseUrl.replace(/\/+$/, "");
  } catch {
    return null;
  }

  const nowMs = (deps.now ?? Date.now)();
  const bucketSec = Math.max(1, Math.round(params.bucketMs / 1000));
  const bucketEpoch = Math.floor(nowMs / params.bucketMs);
  const cacheKey = `${normalizedBase}\u0000${params.range}\u0000${params.granularity}\u0000${bucketEpoch}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) {
    return cached.peaks;
  }
  if (cache.size > 32) {
    for (const [k, v] of cache) {
      if (v.expiresAt <= nowMs) cache.delete(k);
    }
  }

  const startSec = Math.floor(params.since.getTime() / 1000);
  const untilSec = Math.floor(params.until.getTime() / 1000);
  const innerStepSec = Math.min(bucketSec <= 900 ? 30 : 60, Math.max(1, Math.floor(bucketSec / 2)));
  // PromQL subqueries `[D:S]` evaluated at `E` cover the closed interval `[E - D, E]`.
  // Evaluate each half-open bucket `[t, t + bucketSec)` at `E = t + bucketSec - innerStepSec`
  // with `D = bucketSec - innerStepSec` so `[E - D, E] = [t, t + bucketSec - innerStepSec]`
  // never pulls a peak at the next bucket's exact boundary `t + bucketSec` into bucket `t`.
  const subqueryRangeSec = bucketSec - innerStepSec;
  const queryStartSec = startSec + subqueryRangeSec;
  const queryEndSec = untilSec - innerStepSec;
  if (queryEndSec < queryStartSec) return null;

  const sanitizedGroup = podGroup.replace(/[^a-zA-Z0-9_]/g, "_");
  const promql =
    `max_over_time(count(((kube_pod_status_phase{namespace="agents",phase="Running"}==1)` +
    ` * on(namespace, pod) group_left()` +
    ` (kube_pod_labels{namespace="agents",label_app_kubernetes_io_name="agent",label_app_kubernetes_io_managed_by="agent-runtime",label_${sanitizedGroup}_provider!="exec"}==1))` +
    ` unless on(namespace, pod) (kube_pod_deletion_timestamp{namespace="agents"}>0))[${subqueryRangeSec}s:${innerStepSec}s])`;
  const queryUrl = `${normalizedBase}/api/v1/query_range?query=${encodeURIComponent(promql)}&start=${queryStartSec}&end=${queryEndSec}&step=${bucketSec}`;

  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(queryUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      cache.set(cacheKey, { expiresAt: nowMs + CACHE_TTL_MS, peaks: null });
      return null;
    }
    const json = (await res.json()) as {
      status?: unknown;
      data?: { result?: Array<{ values?: unknown }> };
    } | null;
    if (!json || json.status !== "success" || !Array.isArray(json.data?.result)) {
      cache.set(cacheKey, { expiresAt: nowMs + CACHE_TTL_MS, peaks: null });
      return null;
    }
    const peaks = new Map<number, number>();
    for (const series of json.data.result) {
      if (!Array.isArray(series?.values)) continue;
      for (const pair of series.values) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const tsSec = Number(pair[0]);
        const val = Number(pair[1]);
        if (!Number.isFinite(tsSec) || !Number.isFinite(val) || val < 0) continue;
        // Map subquery evaluation timestamp `t + subqueryRangeSec` back to bucket start epoch ms `t`.
        const bucketStartMs = Math.round((tsSec - subqueryRangeSec) * 1000);
        const count = Math.round(val);
        const prev = peaks.get(bucketStartMs);
        if (prev === undefined || count > prev) {
          peaks.set(bucketStartMs, count);
        }
      }
    }
    cache.set(cacheKey, { expiresAt: nowMs + CACHE_TTL_MS, peaks });
    return peaks;
  } catch {
    cache.set(cacheKey, { expiresAt: nowMs + CACHE_TTL_MS, peaks: null });
    return null;
  }
}
