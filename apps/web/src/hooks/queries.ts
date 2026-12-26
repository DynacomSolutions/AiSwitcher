import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "@/lib/api";
import type { AccountTree } from "@/lib/account-tree";
import { adjustRefreshCounts, applyRefreshedLimits, isIdentityRefreshing, limitsRefetchInterval, POLL, reconcileLimits } from "@/lib/limits-reconciliation";
import { keepNewerByTimestamp, type TimestampValue } from "@/lib/monotonic";
import { resetLogPollMs, resetLogRequest, type ResetLogFilters } from "@/lib/reset-log";
import { MODELS_POLL_MS } from "@/lib/models-check";
import type { ConcurrencyGranularity, ConcurrencyRange, LimitsResponse, LoginFlowStatus, ResetLogQuery, ResetLogResponse } from "@/types/api";

export { POLL, reconcileLimits, limitsRefetchInterval } from "@/lib/limits-reconciliation";
export { keepNewerByTimestamp } from "@/lib/monotonic";

function monotonicQueryFn<T>(
  client: QueryClient,
  queryKey: QueryKey,
  fetcher: (signal: AbortSignal) => Promise<T>,
  getTimestamp: (value: NoInfer<T>) => TimestampValue,
): (context: { signal: AbortSignal }) => Promise<T> {
  return async ({ signal }) => {
    const incoming = await fetcher(signal);
    return keepNewerByTimestamp(client.getQueryData<T>(queryKey), incoming, getTimestamp);
  };
}

export const qk = {
  status: ["status"] as const,
  processes: ["processes"] as const,
  peakConcurrency: (range: ConcurrencyRange, granularity: ConcurrencyGranularity, provider?: string) =>
    ["peak-concurrency", range, granularity, provider ?? ""] as const,
  identities: ["identities"] as const,
  permissions: ["permissions"] as const,
  limits: ["limits"] as const,
  autoReset: ["auto-reset"] as const,
  usage: ["usage"] as const,
  usageSeries: ["usage-series"] as const,
  poolsUsage: ["pools-usage"] as const,
  browsers: ["browsers"] as const,
  gatewayUsage: (days: number) => ["gateway-usage", days] as const,
  gatewayApps: ["gateway-apps"] as const,
  breakdownSeries: ["breakdown-series"] as const,
  breakdownSeriesFor: (params: Record<string, string>) => ["breakdown-series", params] as const,
  usageProjects: ["usage", "projects"] as const,
  resetLog: (query: ResetLogQuery) => ["reset-log", query] as const,
  modelsIndex: ["models-index"] as const,
  modelsDetail: (id: string) => ["models-detail", id] as const,
  pricing: ["pricing"] as const,
  sessionTree: (tool: string, identity: string, days: number, active: boolean) =>
    ["sessions", "tree", tool, identity, days, active] as const,
  sessionTranscript: (tool: string, identity: string, id: string, tail: number) =>
    ["sessions", "transcript", tool, identity, id, tail] as const,
  archiveSessions: (tool: string, identity: string, days: number) => ["sessions", "archive", tool, identity, days] as const,
  archiveTranscript: (key: string, tail: number) => ["sessions", "archive-transcript", key, tail] as const,
  auth: ["auth"] as const,
  authRefresh: ["auth", "refresh"] as const,
  spendGuard: ["spend-guard"] as const,
  loginFlows: ["auth", "flows"] as const,
  loginFlow: (flowId: string) => ["auth", "flows", flowId] as const,
  fileRoots: ["files", "roots"] as const,
  fileTree: (root: string, path: string) => ["files", "tree", root, path] as const,
  fileContent: (root: string, path: string) => ["files", "file", root, path] as const,
};

/** A flow consumes attention while it can still move on its own. */
export function flowIsLive(status: LoginFlowStatus | undefined): boolean {
  return status === "starting" || status === "waiting" || status === "callback";
}

export function useStatusQuery() {
  return useQuery({
    queryKey: qk.status,
    queryFn: api.getStatus,
    refetchInterval: POLL.live,
  });
}

export function useProcessesQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.processes,
    queryFn: monotonicQueryFn(client, qk.processes, () => api.getProcesses(), (data) => data.gateway.asOf),
    refetchInterval: POLL.live,
  });
}

export function usePeakConcurrencyQuery(
  range: ConcurrencyRange,
  granularity: ConcurrencyGranularity,
  enabled = true,
  provider?: string,
) {
  return useQuery({
    queryKey: qk.peakConcurrency(range, granularity, provider),
    queryFn: ({ signal }) => api.getPeakConcurrency({ range, granularity, provider }, signal),
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval: POLL.slow,
  });
}

export function useSpendGuardQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.spendGuard,
    queryFn: monotonicQueryFn(client, qk.spendGuard, () => api.getSpendGuard(), (data) => data.lastCycleAt),
    refetchInterval: POLL.slow,
  });
}

export function useIdentitiesQuery() {
  return useQuery({
    queryKey: qk.identities,
    queryFn: api.getIdentities,
    refetchInterval: POLL.registry,
  });
}

export function usePermissionsQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.permissions,
    queryFn: monotonicQueryFn(client, qk.permissions, () => api.getPermissions(), (data) => data.generatedAt),
    refetchInterval: POLL.slow,
  });
}

export function useAutoResetQuery() {
  return useQuery({ queryKey: qk.autoReset, queryFn: ({ signal }) => api.getAutoReset(signal), staleTime: POLL.slow });
}

export function useLimitsQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.limits,
    queryFn: async ({ signal }) => {
      const current = client.getQueryData<LimitsResponse>(qk.limits);
      const pending = current?.results.find((row) => row.toolName === "codex" && row.resetPendingUntil && row.resetPendingUntil > Date.now());
      if (pending) {
        const scoped = await api.getLimits(pending.identity.name, signal);
        const authoritative = scoped.results.find((row) => row.toolName === "codex" && row.identity.name === pending.identity.name && row.gatewayManaged);
        const latest = client.getQueryData<LimitsResponse>(qk.limits) ?? current;
        if (!latest) return api.getLimits(undefined, signal);
        if (!authoritative) return latest;
        const results = latest.results.map((row) => row.toolName === "codex" && row.identity.name === pending.identity.name
          ? { ...authoritative, identity: row.identity } : row);
        return reconcileLimits(latest, { ...latest, results, fetchedAt: scoped.fetchedAt });
      }
      // A second 45-second cache can outlive the allowance. Keep gateway deduplication and avoid forcing a provider read.
      const managedGemini = current?.results.some(row => row.toolName === "gemini" && row.gatewayManaged);
      const incoming = await api.getLimits(undefined, signal, managedGemini ? 5 : 45);
      return reconcileLimits(client.getQueryData<LimitsResponse>(qk.limits), incoming);
    },
    refetchInterval: (query) => limitsRefetchInterval(query.state.data),
    staleTime: POLL.slow,
  });
}

export interface LimitsRefreshTarget {
  tool: string;
  /** Absent: every identity of the tool. */
  identity?: string;
}

export interface LimitsRefreshFailure {
  target: LimitsRefreshTarget;
  message: string;
}

/**
 * Manual refresh of limits. Each target reads the provider again on the server, past its 45 second caches. A target that fails
 * does not stop the others: `refresh` answers with the failures, and the rows that did read replace the rows on screen.
 *
 * Each call keeps its own state. Calls may overlap: a card spins until every call that covers it has ended, and each call
 * answers with its own failures (a shared mutation would lose them).
 */
export function useRefreshLimits() {
  const client = useQueryClient();
  const [pending, setPending] = useState<ReadonlyMap<string, number>>(() => new Map());
  const change = (targets: LimitsRefreshTarget[], delta: 1 | -1): void => setPending((current) => adjustRefreshCounts(current, targets, delta));
  const refresh = async (targets: LimitsRefreshTarget[]): Promise<{ failures: LimitsRefreshFailure[] }> => {
    change(targets, 1);
    try {
      const settled = await Promise.allSettled(targets.map((target) => api.refreshLimits(target.tool, target.identity)));
      const responses = settled.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
      const failures = settled.flatMap((entry, index) => (entry.status === "rejected"
        ? [{ target: targets[index]!, message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason) }]
        : []));
      // Drop older poll work first, so it cannot overwrite the fresh rows.
      await client.cancelQueries({ queryKey: qk.limits });
      client.setQueryData<LimitsResponse>(qk.limits, (current) => applyRefreshedLimits(current, responses));
      return { failures };
    } finally {
      change(targets, -1);
    }
  };
  /** True while a call that covers this identity runs: its own target, or a target for the whole tool. */
  const isRefreshing = (tool: string, identity: string): boolean => isIdentityRefreshing(pending, tool, identity);
  return { refresh, isRefreshing, anyRefreshing: pending.size > 0 };
}

/** `enabled: false` skips the read (the scan is heavy on the server). */
export function useUsageQuery(enabled = true) {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.usage,
    queryFn: monotonicQueryFn(client, qk.usage, (signal) => api.getUsage(signal), (data) => data.generatedAt),
    enabled,
    staleTime: POLL.slow,
  });
}

/** The usage day cube. Pages filter and bucket it themselves, so a filter change makes no request. */
export function useUsageSeriesQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.usageSeries,
    queryFn: monotonicQueryFn(client, qk.usageSeries, (signal) => api.getUsageSeries(signal), (data) => data.generatedAt),
    staleTime: POLL.slow,
  });
}

export function usePoolsUsageQuery() {
  return useQuery({ queryKey: qk.poolsUsage, queryFn: ({ signal }) => api.getPoolsUsage(signal), staleTime: POLL.slow });
}

export function useBrowsersQuery() {
  return useQuery({ queryKey: qk.browsers, queryFn: api.getBrowsers, refetchInterval: POLL.registry });
}

export function useGatewayAppsQuery() {
  return useQuery({ queryKey: qk.gatewayApps, queryFn: api.getGatewayApps, refetchInterval: POLL.slow });
}

export function useGatewayUsageQuery(days: number) {
  return useQuery({
    queryKey: qk.gatewayUsage(days),
    queryFn: ({ signal }) => api.getGatewayUsage(days, signal),
    refetchInterval: days === 7 ? false : POLL.slow,
    staleTime: POLL.slow,
  });
}

/**
 * One read of the breakdown rollup per server filter set (identity set, pool set, tool, range). The server reads rollup
 * files only, so there is no polling: the `usage-breakdown` event revalidates it. The previous answer stays on screen
 * while the next one loads. `enabled: false` skips the read (an empty selection, or the tree is not known yet).
 */
export function useBreakdownSeriesQuery(params: Record<string, string>, enabled: boolean) {
  const client = useQueryClient();
  const queryKey = qk.breakdownSeriesFor(params);
  return useQuery({
    queryKey,
    queryFn: monotonicQueryFn(client, queryKey, (signal) => api.getBreakdownSeries(params, signal), (data) => data.generatedAt),
    enabled,
    staleTime: POLL.slow,
    placeholderData: keepPreviousData,
  });
}

/** The server reads the host collector's aggregate. The page filters by provider, identity and period. */
export function useUsageProjectsQuery(enabled: boolean) {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.usageProjects,
    queryFn: monotonicQueryFn(client, qk.usageProjects, (signal) => api.getUsageProjects(signal), (data) => data.generatedAt),
    enabled,
    staleTime: POLL.slow,
    placeholderData: keepPreviousData,
  });
}

/** The what-spawned-what tree. Polls lightly while the page is open so new
 * roots appear on their own; the server caches for 15s. */
export function useSessionTreeQuery(tool: string, identity: string, days: number, active: boolean, enabled = true) {
  const client = useQueryClient();
  const queryKey = qk.sessionTree(tool, identity, days, active);
  return useQuery({
    enabled,
    queryKey,
    queryFn: monotonicQueryFn(
      client,
      queryKey,
      () =>
        api.getSessionTree(
          tool.length > 0 ? tool : undefined,
          identity.length > 0 ? identity : undefined,
          days,
          active,
        ),
      (data) => data.generatedAt,
    ),
    refetchInterval: POLL.tree,
    placeholderData: keepPreviousData,
  });
}

/** Agent sessions of every node from the gateway ledger (active and finished). The server reads the ledger at most every 10 seconds for each day range. `provider` and `identity` are comma lists. */
export function useGatewaySessionsQuery(provider: string, identity: string, days: number, active: boolean, enabled = true) {
  const client = useQueryClient();
  const queryKey = ["gateway-sessions", provider, identity, days, active] as const;
  return useQuery({
    enabled,
    queryKey,
    queryFn: monotonicQueryFn(
      client,
      queryKey,
      () =>
        api.getGatewaySessions(
          provider.length > 0 ? provider : undefined,
          identity.length > 0 ? identity : undefined,
          days,
          active,
        ),
      (data) => data.asOf,
    ),
    refetchInterval: POLL.tree,
    placeholderData: keepPreviousData,
  });
}

/** One session's chat. Polls every 3s ONLY while the session is in progress
 * (the server caches 4s, so appended lines appear within one interval);
 * finished sessions stop polling entirely. */
export function useSessionTranscriptQuery(
  tool: string,
  identity: string,
  id: string,
  tail: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: qk.sessionTranscript(tool, identity, id, tail),
    queryFn: () => api.getSessionTranscript(tool, identity, id, tail),
    enabled: enabled && tool !== "" && identity !== "" && id !== "",
    refetchInterval: (query) => (query.state.data?.transcript.inProgress ? POLL.transcript : false),
    placeholderData: keepPreviousData,
    // A mid-flight tail change races the refetchInterval probe; ignore it.
    retry: 1,
  });
}

/** The transcript archive: sessions of every node from the index and object store, with import progress per node. */
export function useArchiveSessionsQuery(tool: string, identity: string, days: number) {
  const client = useQueryClient();
  const queryKey = qk.archiveSessions(tool, identity, days);
  return useQuery({
    queryKey,
    queryFn: monotonicQueryFn(client, queryKey, () => api.getArchiveSessions(tool || undefined, identity || undefined, days), (data) => data.generatedAt),
    refetchInterval: POLL.tree,
    placeholderData: keepPreviousData,
  });
}

export function useArchiveTranscriptQuery(session: Parameters<typeof api.getArchiveTranscript>[0] | null, tail: number) {
  return useQuery({
    queryKey: qk.archiveTranscript(session ? JSON.stringify(session) : "", tail),
    queryFn: () => api.getArchiveTranscript(session!, tail),
    enabled: session !== null,
    placeholderData: keepPreviousData,
    retry: 1,
  });
}

export function useAuthQuery() {
  return useQuery({
    queryKey: qk.auth,
    queryFn: api.getAuth,
    refetchInterval: POLL.registry,
  });
}

export function useAuthRefreshQuery() {
  return useQuery({
    queryKey: qk.authRefresh,
    queryFn: api.getAuthRefresh,
    refetchInterval: POLL.registry,
  });
}

/** Every login flow the console knows. An active one (no `endedAt`) survives a page refresh and must be resumable. */
export function useLoginFlowsQuery() {
  return useQuery({ queryKey: qk.loginFlows, queryFn: api.getLoginFlows });
}

export function useLoginFlowQuery(flowId: string | null) {
  const client = useQueryClient();
  const queryKey = qk.loginFlow(flowId ?? "");
  const queryFn = monotonicQueryFn(client, queryKey, () => api.getLoginFlow(flowId as string), (data) => data.updatedAt);
  return useQuery({
    queryKey,
    queryFn,
    enabled: flowId !== null,
    refetchInterval: (query) => (flowIsLive(query.state.data?.status) ? POLL.flow : false),
  });
}

export function useFileRootsQuery() {
  return useQuery({
    queryKey: qk.fileRoots,
    queryFn: api.getFileRoots,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function useFileTreeQuery(root: string, path: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.fileTree(root, path),
    queryFn: () => api.getFileTree(root, path),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: keepPreviousData,
  });
}

export function useFileContentQuery(root: string, path: string | null) {
  return useQuery({
    queryKey: qk.fileContent(root, path ?? ""),
    queryFn: () => api.getFileContent(root, path as string),
    enabled: root !== "" && path !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/** The reset log, one page at a time: each page asks for the rows older than the cursor of the page before. */
export function useResetLogQuery(filters: ResetLogFilters, tree: AccountTree | undefined, enabled = true) {
  const first = resetLogRequest(filters, tree);
  return useInfiniteQuery({
    queryKey: qk.resetLog(first),
    enabled,
    queryFn: ({ pageParam, signal }) => api.getResetLog(resetLogRequest(filters, tree, pageParam), signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ResetLogResponse) => last.nextBefore ?? undefined,
    // A log must not show an old copy: ask again on mount. The poll refreshes the first page only: a refetch of an
    // infinite query asks for every loaded page, one after the other, so the poll stops once "Load more" opened an older page.
    staleTime: 0,
    refetchInterval: (query) => resetLogPollMs(query.state.data?.pages.length ?? 0, POLL.slow),
    placeholderData: keepPreviousData,
  });
}

/** The model list check of every identity and pool: counts only. */
export function useModelsIndexQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.modelsIndex,
    queryFn: monotonicQueryFn(client, qk.modelsIndex, (signal) => api.getModelsIndex(signal), (data) => data.generatedAt),
    staleTime: 0,
    refetchInterval: MODELS_POLL_MS,
    placeholderData: keepPreviousData,
  });
}

/** The model list check of one identity or pool, with the stages of every list. */
export function useModelsDetailQuery(id: string) {
  const client = useQueryClient();
  const queryKey = qk.modelsDetail(id);
  return useQuery({
    queryKey,
    queryFn: monotonicQueryFn(client, queryKey, (signal) => api.getModelsDetail(id, signal), (data) => data.generatedAt),
    staleTime: 0,
    refetchInterval: MODELS_POLL_MS,
  });
}

/** Resolved token pricing reference table across all known providers and models. */
export function usePricingQuery() {
  const client = useQueryClient();
  return useQuery({
    queryKey: qk.pricing,
    queryFn: monotonicQueryFn(client, qk.pricing, (signal) => api.getPricing(signal), (data) => data.fetchedAt),
    refetchInterval: 300_000,
    staleTime: 300_000,
    placeholderData: keepPreviousData,
  });
}
