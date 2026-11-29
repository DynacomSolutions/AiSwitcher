import { loadGatewaySessions, type GatewaySessionsView } from "../gateway/usage-view.ts";
import { AGENT_ACTIVE_RULE, AGENT_ACTIVE_WINDOW_MS } from "./gateway-agents.ts";
import { transcriptStatusFor, type TranscriptIndex } from "./agent-transcripts.ts";
import type { GatewaySessionRowDto, GatewaySessionsDto } from "./types.ts";

/** The lookback of the Sessions page list: default and largest. The ledger keeps history, the list is cut for the page. */
export const SESSION_LIST_DEFAULT_DAYS = 7;
export const SESSION_LIST_MAX_DAYS = 30;

export interface GatewaySessionsQuery {
  days?: number;
  /** Only sessions that are active now (a request in the agent window). */
  active?: boolean;
  provider?: string;
  /** Matches the account that served the latest request, or any account that served the session. */
  identity?: string;
}

export function clampSessionDays(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return SESSION_LIST_DEFAULT_DAYS;
  return Math.min(SESSION_LIST_MAX_DAYS, Math.max(1, Math.floor(raw)));
}

/**
 * Agent sessions from the gateway ledger, active and historical, from every node. Newest request first. A ledger that cannot be
 * read gives an `error` and no rows, never an empty list that looks like "no sessions".
 */
export function summariseGatewaySessions(
  view: GatewaySessionsView,
  now: Date,
  query: GatewaySessionsQuery,
  transcripts: { index: TranscriptIndex | undefined; rootsConfigured: boolean; roots: number },
): GatewaySessionsDto {
  const days = clampSessionDays(query.days);
  const base = { days, rule: AGENT_ACTIVE_RULE, transcriptRoots: transcripts.roots, asOf: now.toISOString() };
  const reason = !view.configured ? "gateway admin is not configured" : view.error;
  if (reason !== undefined) return { ...base, sessions: [], total: null, activeCount: null, truncated: false, error: reason };

  const since = now.getTime() - days * 86_400_000;
  const activeSince = now.getTime() - AGENT_ACTIVE_WINDOW_MS;
  const rows: GatewaySessionRowDto[] = [];
  for (const s of view.sessions) {
    const last = Date.parse(s.lastTs);
    if (!Number.isFinite(last) || last < since) continue;
    if (query.provider && s.provider !== query.provider) continue;
    if (query.identity && s.activeIdentity !== query.identity && !s.identities.some((i) => i.identity === query.identity)) continue;
    const active = last >= activeSince;
    if (query.active && !active) continue;
    rows.push({
      sessionId: s.sessionKey,
      app: s.app,
      provider: s.provider,
      identity: s.activeIdentity,
      identities: s.identities.map((i) => ({ identity: i.identity, requests: i.turns, firstSeen: i.firstTs, lastSeen: i.lastTs })),
      client: s.client,
      startedAt: s.firstTs,
      lastRequestAt: s.lastTs,
      requests: s.turns,
      failedRequests: s.failedRequests,
      active,
      transcript: transcriptStatusFor(s.provider, s.sessionKey, transcripts.index, transcripts.rootsConfigured),
    });
  }
  rows.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || a.sessionId.localeCompare(b.sessionId));
  const activeCount = rows.filter((r) => r.active).length;
  // An admin that cut its list only knows the newest sessions; the rows are then a prefix, and the flag says so.
  const truncated = view.truncated === true;
  return { ...base, sessions: rows, total: rows.length, activeCount, truncated, error: null };
}

export interface GatewaySessionsSourceDeps {
  sessions?: (since: Date) => Promise<GatewaySessionsView>;
  index?: () => Promise<TranscriptIndex>;
  now?: () => Date;
}

/** The loader behind `GET /api/sessions/gateway`. Never throws. */
export function createGatewaySessionsSource(deps: GatewaySessionsSourceDeps = {}): (query: GatewaySessionsQuery) => Promise<GatewaySessionsDto> {
  const now = deps.now ?? (() => new Date());
  const read = deps.sessions ?? ((since: Date) => loadGatewaySessions(since));
  return async (query) => {
    const at = now();
    const days = clampSessionDays(query.days);
    const view = await read(new Date(at.getTime() - days * 86_400_000)).catch((): GatewaySessionsView => ({ configured: true, sessions: [], error: "admin unreachable" }));
    const index = deps.index ? await deps.index().catch(() => undefined) : undefined;
    return summariseGatewaySessions(view, at, query, { index, rootsConfigured: (index?.roots ?? 0) > 0, roots: index?.roots ?? 0 });
  };
}
