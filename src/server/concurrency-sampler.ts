import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import { postGatewayConcurrencySample } from "../gateway/usage-view.ts";
import type { GatewayAgentsDto } from "./types.ts";

const KNOWN_GATEWAY_PROVIDERS = new Set<string>(GATEWAY_PROVIDERS);

/** Default sampling cadence (30 s, matching `CONCURRENCY_SAMPLE_STEP_MS`). */
export const CONCURRENCY_SAMPLER_INTERVAL_MS = 30_000;

/** Minimum interval between warning logs when posting concurrency samples fails (5 min). */
const WARN_THROTTLE_MS = 5 * 60_000;

export interface ConcurrencySamplerHandle {
  stop: () => void;
  /** Runs one sample immediately (exported for tests). */
  tick: () => Promise<void>;
}

export interface StartConcurrencySamplerDeps {
  readAgents: () => Promise<GatewayAgentsDto | null>;
  postSample?: (sample: { sampledAt?: string; total: number; byProvider?: Record<string, number> }) => Promise<{ ok: boolean; error?: string; configured: boolean }>;
  intervalMs?: number;
  now?: () => Date;
  warn?: (message: string) => void;
}

export interface ConcurrencySamplePayload {
  sampledAt: string;
  total: number;
  byProvider?: Record<string, number>;
}

/**
 * Extracts a per-provider running agent count map from `agents.groups`.
 * Only valid non-negative finite integers for known `GATEWAY_PROVIDERS` are emitted.
 */
export function providerCountsFromAgents(agents: Pick<GatewayAgentsDto, "groups">): Record<string, number> {
  const byProvider: Record<string, number> = {};
  if (!Array.isArray(agents.groups)) return byProvider;
  for (const g of agents.groups) {
    if (!g || typeof g.provider !== "string" || !KNOWN_GATEWAY_PROVIDERS.has(g.provider)) continue;
    if (typeof g.sessions !== "number" || !Number.isFinite(g.sessions) || g.sessions < 0) continue;
    byProvider[g.provider] = (byProvider[g.provider] ?? 0) + Math.trunc(g.sessions);
  }
  return byProvider;
}

/**
 * Builds a validated concurrency sample payload from a live `GatewayAgentsDto` snapshot,
 * or returns `null` when the snapshot is errored, truncated, or lacks a valid total.
 */
export function buildConcurrencySample(
  agents: GatewayAgentsDto | null | undefined,
  fallbackNow: () => Date = () => new Date(),
): ConcurrencySamplePayload | null {
  if (!agents || agents.total === null || agents.error || agents.truncated) return null;
  if (typeof agents.total !== "number" || !Number.isFinite(agents.total) || agents.total < 0) return null;
  const byProvider = providerCountsFromAgents(agents);
  const sampledAt = typeof agents.asOf === "string" && Number.isFinite(Date.parse(agents.asOf))
    ? agents.asOf
    : fallbackNow().toISOString();
  return {
    sampledAt,
    total: Math.trunc(agents.total),
    ...(Object.keys(byProvider).length > 0 ? { byProvider } : {}),
  };
}

/**
 * Starts a periodic best-effort sampler that reads live `readAgents()` and posts the exact
 * running-agent count (including idle running K8s agent pods + host agents) to gateway admin
 * `POST /usage/concurrency/sample`. Never throws and never leaks timers once `stop()` is called.
 */
export function startConcurrencySampler(deps: StartConcurrencySamplerDeps): ConcurrencySamplerHandle {
  const postSample = deps.postSample ?? ((sample) => postGatewayConcurrencySample(sample));
  const intervalMs = deps.intervalMs ?? CONCURRENCY_SAMPLER_INTERVAL_MS;
  const now = deps.now ?? (() => new Date());
  const warn = deps.warn ?? ((msg) => console.warn(msg));
  let stopped = false;
  let running = false;
  let lastWarnMs = 0;

  const logRateLimited = (reason: string): void => {
    const ms = now().getTime();
    if (ms - lastWarnMs >= WARN_THROTTLE_MS) {
      lastWarnMs = ms;
      warn(`[ais] concurrency sampler: ${reason}`);
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      const agents = await deps.readAgents();
      if (stopped) return;
      const sample = buildConcurrencySample(agents, now);
      if (!sample) return;
      const res = await postSample(sample);
      if (!res.ok && res.configured) {
        logRateLimited(res.error ?? "failed to record sample");
      }
    } catch (err) {
      logRateLimited(err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    tick,
  };
}
