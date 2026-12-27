import { assertSecureUrl } from "./secure-url";
import type {
  AutoResetProvider,
  AutoResetResponse,
  AuthEntry,
  AuthRefreshResponse,
  AuthResponse,
  BreakdownSeriesResponse,
  UsageProjectsResponse,
  ProjectSessionsFilter,
  ProjectSessionsView,
  AddGatewayIdentityBody,
  AddGatewayIdentityResponse,
  CreateIdentityBody,
  FileContentResponse,
  FileRoot,
  FileTreeResponse,
  LimitsResponse,
  LoginFlow,
  LoginFlowsResponse,
  LoginStartResult,
  PermissionsDto,
  PatchIdentityBody,
  ProcessesResponse,
  PeakConcurrencyResponse,
  ConcurrencyRange,
  ConcurrencyGranularity,
  RegistriesResponse,
  RegistryDto,
  RetireResultDto,
  SessionTreeResponse,
  GatewaySessionsResponse,
  SpendGuardResponse,
  StatusResponse,
  ToolName,
  TranscriptResponse,
  ArchiveSessionsResponse,
  ArchiveStatusResponse,
  ArchiveTranscriptResponse,
  GatewayUsageResponse,
  GeminiRoute,
  GatewayAppsResponse,
  GatewayAppDto,
  GatewayAppPatch,
  GatewayRotateResult,
  UseCodexResetResult,
  UseResetResult,
  BrowsersResponse,
  PushStatusResponse,
  PoolsUsageResponse,
  ResetLogQuery,
  ResetLogResponse,
  ModelsDetailResponse,
  ModelsIndexResponse,
  PoolResetConfirmation,
  PoolResetResult,
  PoolResetReview,
  PricingResponse,
  UsageResponse,
  UsageSeriesResponse,
  GatewayOnlyTool,
  VoiceAgentResponse,
  VoiceAgentsResponse,
  VoiceAgentUpsertBody,
  VoiceCodexOfferResponse,
  VoiceCodexVoicesResponse,
  VoiceConfigResponse,
  VoiceProviderId,
  VoiceRoomAppendTurnBody,
  VoiceRoomAppendTurnResponse,
  VoiceRoomArchiveDto,
  VoiceRoomArchiveMetaDto,
  VoiceRoomArchiveResponse,
  VoiceRoomResponse,
  VoiceSessionResponse,
  VoiceT3CreateThreadResponse,
  VoiceT3EnvironmentsResponse,
  VoiceT3ProjectsResponse,
  VoiceT3ThreadDetailResponse,
  VoiceT3ThreadsResponse,
  VoiceToolInvokeBody,
  VoiceToolInvokeResponse,
  VoiceWebFetchBody,
  VoiceWebFetchResponse,
  VoiceWebSearchBody,
  VoiceWebSearchResponse,
} from "../types/api";

const TOKEN_STORAGE_KEY = "ais_console_token";

/** Optional bearer token for advanced setups; the loopback Host guard makes
 * this unnecessary for normal local use. */
export function getStoredToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  readonly status: number;
  /** The id of the running flow, on a 409 of `POST /api/auth/login`. */
  readonly flowId?: string;

  constructor(status: number, message: string, flowId?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.flowId = flowId;
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export function consoleHeaders(): Headers {
  const headers = new Headers();
  const token = getStoredToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers = consoleHeaders();
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  // CSRF guard required by the server on every mutating request.
  if (method !== "GET" && method !== "HEAD") headers.set("X-AIS-Console", "1");

  const target = assertSecureUrl(path, "API request");
  const response = await fetch(target, {
    method,
    headers,
    signal: options.signal,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`.trim();
    let flowId: string | undefined;
    try {
      const data = (await response.json()) as { error?: unknown; flowId?: unknown };
      if (typeof data.error === "string" && data.error.length > 0) message = data.error;
      if (typeof data.flowId === "string" && data.flowId.length > 0) flowId = data.flowId;
    } catch {
      // Non-JSON body: keep the status-based message.
    }
    throw new ApiError(response.status, message, flowId);
  }

  return (await response.json()) as T;
}

function withParams(path: string, params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) search.set(key, value);
  }
  const query = search.toString();
  return query.length > 0 ? `${path}?${query}` : path;
}

/** The server route of one pool (reset review and confirmation). The page of a pool is `/identities/pools/<provider>/<pool>`. */
export function poolApiPath(tool: string, pool: string): string {
  return `/limits/pools/${encodeURIComponent(tool)}/${encodeURIComponent(pool)}`;
}

export const api = {
  getStatus: () => request<StatusResponse>("/api/status"),

  getProcesses: () => request<ProcessesResponse>("/api/processes"),

  getPeakConcurrency: (params: { range: ConcurrencyRange; granularity: ConcurrencyGranularity; provider?: string }, signal?: AbortSignal) =>
    request<PeakConcurrencyResponse>(
      withParams("/api/dashboard/concurrency", {
        range: params.range,
        granularity: params.granularity,
        provider: params.provider,
      }),
      { signal },
    ),

  getSpendGuard: () => request<SpendGuardResponse>("/api/spend-guard"),


  getPermissions: (refresh = false) => request<PermissionsDto>(refresh ? "/api/permissions?refresh=1" : "/api/permissions"),


  getPricing: (signal?: AbortSignal) => request<PricingResponse>("/api/pricing", { signal }),

  getIdentities: () => request<RegistriesResponse>("/api/identities"),
  createIdentity: (tool: ToolName, body: CreateIdentityBody) =>
    request<unknown>(`/api/identities/${tool}`, { method: "POST", body }),
  addGatewayIdentity: (tool: ToolName | GatewayOnlyTool, body: AddGatewayIdentityBody) =>
    request<AddGatewayIdentityResponse>(`/api/gateway/identities/${encodeURIComponent(tool)}`, { method: "POST", body }),
  patchIdentity: (tool: ToolName, name: string, body: PatchIdentityBody) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body,
    }),
  deleteIdentity: (tool: ToolName, name: string) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}`, {
      method: "DELETE",
    }),
  retireIdentity: (tool: ToolName, name: string) =>
    request<RetireResultDto>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/retire`, {
      method: "POST",
    }),
  unretireIdentity: (tool: ToolName, name: string) =>
    request<RegistryDto>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/unretire`, {
      method: "POST",
    }),
  addDirectoryPattern: (tool: ToolName, name: string, pattern: string) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/directories`, {
      method: "POST",
      body: { pattern },
    }),
  removeDirectoryPattern: (tool: ToolName, name: string, pattern: string) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/directories`, {
      method: "DELETE",
      body: { pattern },
    }),
  addAlias: (tool: ToolName, name: string, alias: string) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/aliases`, {
      method: "POST",
      body: { alias },
    }),
  removeAlias: (tool: ToolName, name: string, alias: string) =>
    request<unknown>(`/api/identities/${encodeURIComponent(tool)}/${encodeURIComponent(name)}/aliases`, {
      method: "DELETE",
      body: { alias },
    }),

  getPoolResetReview: (tool: string, pool: string) => request<PoolResetReview>(`/api${poolApiPath(tool, pool)}`),
  confirmPoolReset: (tool: string, pool: string, confirmation: PoolResetConfirmation) =>
    request<PoolResetResult>(`/api${poolApiPath(tool, pool)}`, { method: "POST", body: confirmation }),
  getAutoReset: (signal?: AbortSignal) => request<AutoResetResponse>("/api/limits/auto-reset", { signal }),
  setAutoReset: (provider: AutoResetProvider, pool: string, enabled: boolean) =>
    request<{ provider: string; name: string; enabled: boolean }>(`/api/limits/${provider}/auto-reset/pool`, { method: "PUT", body: { name: pool, enabled } }),

  getLimits: (freshCodexIdentity?: string, signal?: AbortSignal, maxAge = 45) => request<LimitsResponse>(`/api/limits?maxAge=${freshCodexIdentity ? 5 : maxAge}${freshCodexIdentity ? `&tool=codex&identity=${encodeURIComponent(freshCodexIdentity)}&freshCodex=${encodeURIComponent(freshCodexIdentity)}` : ""}`, { signal }),

  /** A manual refresh: the server reads the provider again for this tool (and identity), past its 45 second caches. */
  refreshLimits: (tool: string, identity?: string) =>
    request<LimitsResponse>(`/api/limits?refresh=1&tool=${encodeURIComponent(tool)}${identity ? `&identity=${encodeURIComponent(identity)}` : ""}`),

  getResetLog: (query: ResetLogQuery, signal?: AbortSignal) =>
    request<ResetLogResponse>(withParams("/api/logs/resets", {
      identity: query.identity,
      account: query.account,
      provider: query.provider,
      trigger: query.trigger,
      outcome: query.outcome,
      from: query.from,
      to: query.to,
      limit: query.limit !== undefined ? String(query.limit) : undefined,
      before: query.before,
    }), { signal }),

  getModelsIndex: (signal?: AbortSignal) => request<ModelsIndexResponse>("/api/models", { signal }),
  getModelsDetail: (id: string, signal?: AbortSignal) => request<ModelsDetailResponse>(`/api/models/${encodeURIComponent(id)}`, { signal }),

  getUsage: (signal?: AbortSignal) => request<UsageResponse>("/api/usage", { signal }),

  getUsageSeries: (signal?: AbortSignal) => request<UsageSeriesResponse>("/api/usage/series", { signal }),

  getPoolsUsage: (signal?: AbortSignal) => request<PoolsUsageResponse>("/api/pools/usage", { signal }),

  getGatewayUsage: (days: number, signal?: AbortSignal) => request<GatewayUsageResponse>(`/api/gateway/usage?days=${days}`, { signal }),

  getGatewayApps: () => request<GatewayAppsResponse>("/api/gateway/apps"),

  updateGatewayApp: (name: string, patch: GatewayAppPatch) =>
    request<GatewayAppDto>(`/api/gateway/apps/${encodeURIComponent(name)}`, { method: "PUT", body: patch }),

  rotateGatewayApp: (name: string) =>
    request<GatewayRotateResult>(`/api/gateway/apps/${encodeURIComponent(name)}/rotate`, { method: "POST" }),

  revokeGatewayApp: (name: string) =>
    request<{ app: string; state: "revoked" }>(`/api/gateway/apps/${encodeURIComponent(name)}/revoke`, { method: "POST" }),

  useClaudeReset: (identity: string, grantId: string) =>
    request<UseResetResult>(`/api/limits/claude/${encodeURIComponent(identity)}/resets/${encodeURIComponent(grantId)}`, { method: "POST" }),

  useCodexReset: (identity: string, redeemRequestId: string) =>
    request<UseCodexResetResult>(`/api/limits/codex/${encodeURIComponent(identity)}/resets/use`, { method: "POST", body: { redeemRequestId } }),

  getPush: () => request<PushStatusResponse>("/api/push"),
  subscribePush: (subscription: PushSubscriptionJSON) =>
    request<{ ok: true; subscriptions: number }>("/api/push/subscribe", { method: "POST", body: { subscription } }),
  unsubscribePush: (endpoint: string) =>
    request<{ ok: true; removed: boolean }>("/api/push/unsubscribe", { method: "POST", body: { endpoint } }),
  testPush: () => request<{ ok: true; sent: number; removed: number; failed: number }>("/api/push/test", { method: "POST" }),

  getBrowsers: () => request<BrowsersResponse>("/api/browsers"),

  revokeBrowser: (name: string) =>
    request<{ ok: true }>(`/api/browsers/${encodeURIComponent(name)}/revoke`, { method: "POST" }),

  getBreakdownSeries: (params: Record<string, string>, signal?: AbortSignal) =>
    request<BreakdownSeriesResponse>(withParams("/api/usage/breakdown/series", params), { signal }),

  getProjectSessions: ({ project, from, to, zone, provider, identity, offset }: ProjectSessionsFilter, signal?: AbortSignal) => {
    const params = new URLSearchParams({ project, from, to, zone, offset: String(offset) });
    if (provider) params.set("provider", provider);
    if (identity) params.set("identity", identity);
    return request<ProjectSessionsView>(`/api/usage/projects/sessions?${params}`, { signal });
  },
  getUsageProjects: (signal?: AbortSignal) => request<UsageProjectsResponse>("/api/usage/projects", { signal }),


  getSessionTree: (tool?: string, identity?: string, days?: number, active?: boolean) =>
    request<SessionTreeResponse>(withParams("/api/sessions/tree", {
      tool,
      identity,
      days: days !== undefined ? String(days) : undefined,
      active: active ? "1" : undefined,
    })),

  getGatewaySessions: (provider?: string, identity?: string, days?: number, active?: boolean) =>
    request<GatewaySessionsResponse>(withParams("/api/sessions/gateway", {
      provider,
      identity,
      days: days !== undefined ? String(days) : undefined,
      active: active ? "1" : undefined,
    })),

  getSessionTranscript: (tool: string, identity: string, id: string, tail?: number) =>
    request<TranscriptResponse>(withParams("/api/sessions/transcript", {
      tool,
      identity,
      id,
      tail: tail !== undefined ? String(tail) : undefined,
    })),

  getArchiveStatus: () => request<ArchiveStatusResponse>("/api/transcripts/status"),

  getArchiveSessions: (tool?: string, identity?: string, days?: number) =>
    request<ArchiveSessionsResponse>(withParams("/api/transcripts/sessions", {
      tool,
      identity,
      days: days !== undefined ? String(days) : undefined,
    })),

  getArchiveTranscript: (s: { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation: number }, tail?: number) =>
    request<ArchiveTranscriptResponse>(withParams("/api/transcripts/transcript", {
      node: s.node,
      tool: s.tool,
      identity: s.identity,
      project: s.projectKey,
      id: s.sessionId,
      generation: String(s.generation),
      tail: tail !== undefined ? String(tail) : undefined,
    })),

  getAuth: () => request<AuthResponse>("/api/auth"),
  getAuthRefresh: () => request<AuthRefreshResponse>("/api/auth/refresh"),
  refreshCredential: (tool: string, identity: string) =>
    request<{ ok: boolean }>("/api/auth/refresh", { method: "POST", body: { tool, identity } }),
  refreshKimiToken: (identity: string) =>
    request<unknown>("/api/auth/kimi-refresh", { method: "POST", body: { identity } }),
  startLogin: (tool: string, identity: string, route?: GeminiRoute) =>
    request<LoginStartResult>("/api/auth/login", { method: "POST", body: { tool, identity, redirectToConsole: true, ...(route ? { route } : {}) } }),
  getLoginFlows: () => request<LoginFlowsResponse>("/api/auth/flows"),
  getLoginFlow: (flowId: string) => request<LoginFlow>(`/api/auth/flows/${encodeURIComponent(flowId)}`),
  submitLoginFlow: (flowId: string, code: string) =>
    request<LoginFlow>(`/api/auth/flows/${encodeURIComponent(flowId)}/submit`, { method: "POST", body: { code } }),
  cancelLoginFlow: (flowId: string) =>
    request<LoginFlow>(`/api/auth/flows/${encodeURIComponent(flowId)}/cancel`, { method: "POST", body: {} }),
  /** Write-only: the key is never returned. The server checks the region (an AWS region id such as us-east-1). */
  setBedrockKey: (identity: string, apiKey: string, region: string) =>
    request<{ ok: true; fingerprint: string; region: string }>("/api/auth/bedrock-key", { method: "POST", body: { identity, apiKey, region } }),
  setZaiKey: (tool: "zai", identity: string, apiKey: string) =>
    request<unknown>("/api/auth/zai-key", { method: "POST", body: { tool, identity, apiKey } }),
  /** Write-only: the server stores the key encrypted in the gateway store and never returns it. */
  setSubqKey: (identity: string, apiKey: string) =>
    request<unknown>("/api/auth/subq-key", { method: "POST", body: { identity, apiKey } }),
  /** Write-only: stores a Grok Build (Cursor SDK) User API key in the gateway store and never returns it. */
  setGrokbuildKey: (identity: string, apiKey: string) =>
    request<{ ok: true; fingerprint: string }>("/api/auth/grokbuild-key", { method: "POST", body: { identity, apiKey } }),

  getFileRoots: () => request<{ roots: FileRoot[] }>("/api/files/roots"),
  getFileTree: (root: string, path?: string) =>
    request<FileTreeResponse>(withParams("/api/files/tree", { root, path })),
  getFileContent: (root: string, path: string) =>
    request<FileContentResponse>(withParams("/api/files/file", { root, path })),
  saveFile: (root: string, path: string, content: string) =>
    request<unknown>("/api/files/file", { method: "PUT", body: { root, path, content } }),
  runBackup: () => request<{ summary?: string }>("/api/files/backup", { method: "POST" }),

  getVoiceConfig: () => request<VoiceConfigResponse>("/api/voice/config"),
  getVoiceCodexVoices: (app?: string) =>
    request<VoiceCodexVoicesResponse>(withParams("/api/voice/codex/voices", { app })),
  getVoicePreview: async (
    params: { provider: VoiceProviderId; voice: string; identity?: string },
    signal?: AbortSignal,
  ): Promise<Blob> => {
    const path = withParams("/api/voice/preview", {
      provider: params.provider,
      voice: params.voice,
      identity: params.identity,
    });
    const target = assertSecureUrl(path, "API request");
    const response = await fetch(target, {
      method: "GET",
      headers: consoleHeaders(),
      signal,
    });
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`.trim();
      try {
        const data = (await response.json()) as { error?: unknown };
        if (typeof data.error === "string" && data.error.length > 0) message = data.error;
      } catch {
        // Non-JSON body: keep the status-based message.
      }
      throw new ApiError(response.status, message);
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json")) {
      let message = "Voice preview is not available for this provider.";
      try {
        const data = (await response.json()) as { message?: unknown; error?: unknown };
        if (typeof data.message === "string" && data.message.trim().length > 0) {
          message = data.message.trim();
        } else if (typeof data.error === "string" && data.error.trim().length > 0) {
          message = data.error.trim();
        }
      } catch {
        // Keep fallback message.
      }
      throw new ApiError(response.status, message);
    }
    return await response.blob();
  },
  getVoiceT3Environments: () => request<VoiceT3EnvironmentsResponse>("/api/voice/t3/environments"),
  getVoiceT3Projects: (params: { environmentId?: string } = {}) =>
    request<VoiceT3ProjectsResponse>(
      withParams("/api/voice/t3/projects", {
        environmentId: params.environmentId,
      }),
    ),
  getVoiceT3Threads: (params: { environmentId?: string; projectId?: string; q?: string; limit?: number } = {}) =>
    request<VoiceT3ThreadsResponse>(
      withParams("/api/voice/t3/threads", {
        environmentId: params.environmentId,
        projectId: params.projectId,
        q: params.q,
        limit: params.limit ? String(params.limit) : undefined,
      }),
    ),
  createVoiceT3Thread: (body: {
    projectId?: string;
    title: string;
    prompt?: string;
    environmentId?: string;
    agentName?: string;
  }) =>
    request<VoiceT3CreateThreadResponse>("/api/voice/t3/threads", {
      method: "POST",
      body,
    }),
  getVoiceT3Thread: (id: string, params: { environmentId?: string; after?: string; limit?: number } = {}) =>
    request<VoiceT3ThreadDetailResponse>(
      withParams(`/api/voice/t3/threads/${encodeURIComponent(id)}`, {
        environmentId: params.environmentId,
        after: params.after,
        limit: params.limit ? String(params.limit) : undefined,
      }),
    ),
  sendVoiceT3Message: (id: string, body: { text: string; environmentId?: string; agentName?: string }) =>
    request<{ ok: true; messageId?: string; sentAt: string }>(
      `/api/voice/t3/threads/${encodeURIComponent(id)}/send`,
      { method: "POST", body },
    ),
  createVoiceSession: (
    body: { provider: VoiceProviderId; model?: string; voice?: string; app?: string },
    signal?: AbortSignal,
  ) => request<VoiceSessionResponse>("/api/voice/session", { method: "POST", body, signal }),
  exchangeVoiceCodexOffer: (
    body: { sdp: string; model?: string; voice?: string; app?: string },
    signal?: AbortSignal,
  ) => request<VoiceCodexOfferResponse>("/api/voice/codex/offer", { method: "POST", body, signal }),
  getVoiceAgents: () => request<VoiceAgentsResponse>("/api/voice/agents"),
  createVoiceAgent: (body: VoiceAgentUpsertBody) =>
    request<VoiceAgentResponse>("/api/voice/agents", { method: "POST", body }),
  updateVoiceAgent: (id: string, body: VoiceAgentUpsertBody) =>
    request<VoiceAgentResponse>(`/api/voice/agents/${encodeURIComponent(id)}`, { method: "PUT", body }),
  deleteVoiceAgent: (id: string) =>
    request<{ ok: true; deleted?: boolean }>(`/api/voice/agents/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getVoiceRoom: (roomId: string, params: { afterSeq?: number; limit?: number } = {}) =>
    request<VoiceRoomResponse>(
      withParams(`/api/voice/rooms/${encodeURIComponent(roomId)}`, {
        afterSeq: params.afterSeq !== undefined ? String(params.afterSeq) : undefined,
        limit: params.limit !== undefined ? String(params.limit) : undefined,
      }),
    ),
  appendVoiceRoomTurn: (roomId: string, body: VoiceRoomAppendTurnBody) =>
    request<VoiceRoomAppendTurnResponse>(`/api/voice/rooms/${encodeURIComponent(roomId)}/turns`, {
      method: "POST",
      body,
    }),
  clearVoiceRoom: (roomId: string) =>
    request<{ ok: true; cleared?: boolean }>(`/api/voice/rooms/${encodeURIComponent(roomId)}`, {
      method: "DELETE",
    }),
  archiveVoiceRoom: (roomId: string, body: { title?: string } = {}) =>
    request<VoiceRoomArchiveResponse>(`/api/voice/rooms/${encodeURIComponent(roomId)}/archive`, {
      method: "POST",
      body,
    }),
  listVoiceRoomArchives: (roomId: string) =>
    request<{ archives: VoiceRoomArchiveMetaDto[] }>(`/api/voice/rooms/${encodeURIComponent(roomId)}/archives`),
  getVoiceRoomArchive: (roomId: string, archiveId: string) =>
    request<{ archive: VoiceRoomArchiveDto }>(
      `/api/voice/rooms/${encodeURIComponent(roomId)}/archives/${encodeURIComponent(archiveId)}`,
    ),
  renameVoiceRoomArchive: (roomId: string, archiveId: string, title: string) =>
    request<{ archive: VoiceRoomArchiveMetaDto }>(
      `/api/voice/rooms/${encodeURIComponent(roomId)}/archives/${encodeURIComponent(archiveId)}`,
      { method: "PATCH", body: { title } },
    ),
  deleteVoiceRoomArchive: (roomId: string, archiveId: string) =>
    request<{ ok: true; deleted: boolean }>(
      `/api/voice/rooms/${encodeURIComponent(roomId)}/archives/${encodeURIComponent(archiveId)}`,
      { method: "DELETE" },
    ),
  voiceWebSearch: (body: VoiceWebSearchBody) =>
    request<VoiceWebSearchResponse>("/api/voice/web/search", { method: "POST", body }),
  voiceWebFetch: (body: VoiceWebFetchBody) =>
    request<VoiceWebFetchResponse>("/api/voice/web/fetch", { method: "POST", body }),
  invokeVoiceTool: (body: VoiceToolInvokeBody) =>
    request<VoiceToolInvokeResponse>("/api/voice/tools/invoke", { method: "POST", body }),
};

/** Narrow helper for auth fix actions that only some entries support. */
export function supportsFix(entry: AuthEntry, fix: string): boolean {
  return entry.fixable.some((f) => f.toLowerCase() === fix);
}
