import { loadGatewaySessions, type GatewaySessionsView } from "../gateway/usage-view.ts";
import type { GatewayAgentGroupDto, GatewayAgentSessionDto, GatewayAgentsDto } from "./types.ts";

/**
 * The one definition of "an agent is running". The console (`/api/processes`) and the widget panel "agents" both count
 * from this module, so they cannot disagree.
 *
 * Source: the gateway session ledger (admin `GET /usage/sessions`). Agent sessions run in many pods, so the console pod's
 * own process table (`processes.ts`) cannot count them. A session is running when the gateway served a request of it in the
 * last `AGENT_ACTIVE_WINDOW_MS`.
 *
 * Why 10 minutes: the ledger writes a row when a request ENDS, so a request that is still in flight is not in it yet, and the
 * gateway admin API exposes no in-flight count (the `ais_gateway_inflight_requests` gauge is on the proxy listener, per
 * replica). A working agent sends a request at every turn and every tool result. A long tool run (a test suite, a build) can
 * leave a gap of several minutes. The prompt cache of the clients lasts 5 minutes, and a session that is idle for longer
 * than twice that has stopped. 10 minutes keeps a busy agent counted through a long tool run and drops a stopped one soon.
 */
export const AGENT_ACTIVE_WINDOW_MS = 10 * 60_000;

/** The rule as text, for the console page and the widget summary. */
export const AGENT_ACTIVE_RULE = `gateway sessions active in the last ${AGENT_ACTIVE_WINDOW_MS / 60_000} min`;

/** The ledger read is shared by every caller inside this time (the console and the widget). */
export const SOURCE_CACHE_MS = 10_000;

/** A short reason for a view that cannot give a count. Never carries a token or an address. */
function failureReason(view: GatewaySessionsView): string | undefined {
  if (!view.configured) return "gateway admin is not configured";
  return view.error;
}

/**
 * Counts the running agents of one gateway session read. A session counts when its newest request is inside the window
 * (checked again here, so an admin that returns older sessions cannot inflate the count). Groups are per app and provider,
 * each with the split over the account that served the session's latest request. A view that failed gives `total: null`
 * and an `error`, never 0.
 */
export function summariseGatewayAgents(view: GatewaySessionsView, now: Date): GatewayAgentsDto {
  const base = { source: "gateway-sessions" as const, rule: AGENT_ACTIVE_RULE, windowMinutes: AGENT_ACTIVE_WINDOW_MS / 60_000, asOf: now.toISOString() };
  const reason = failureReason(view);
  if (reason !== undefined) return { ...base, total: null, groups: [], sessions: [], truncated: false, error: reason };

  const since = now.getTime() - AGENT_ACTIVE_WINDOW_MS;
  const byGroup = new Map<string, { app: string; provider: string; sessions: number; lastAt: number; identities: Map<string, number> }>();
  let counted = 0;
  const sessions: GatewayAgentSessionDto[] = [];
  for (const s of view.sessions) {
    const at = Date.parse(s.lastTs);
    if (!Number.isFinite(at) || at < since) continue;
    counted += 1;
    sessions.push({ sessionId: s.sessionKey, app: s.app, provider: s.provider, identity: s.activeIdentity, startedAt: s.firstTs, lastRequestAt: s.lastTs, requests: s.turns });
    const key = `${s.app}\u0000${s.provider}`;
    let g = byGroup.get(key);
    if (!g) {
      g = { app: s.app, provider: s.provider, sessions: 0, lastAt: at, identities: new Map() };
      byGroup.set(key, g);
    }
    g.sessions += 1;
    g.lastAt = Math.max(g.lastAt, at);
    g.identities.set(s.activeIdentity, (g.identities.get(s.activeIdentity) ?? 0) + 1);
  }
  const groups: GatewayAgentGroupDto[] = [...byGroup.values()]
    .map((g) => ({
      app: g.app,
      provider: g.provider,
      sessions: g.sessions,
      identities: [...g.identities.entries()].map(([identity, sessions]) => ({ identity, sessions })).sort((a, b) => b.sessions - a.sessions || a.identity.localeCompare(b.identity)),
      lastSeen: new Date(g.lastAt).toISOString(),
    }))
    .sort((a, b) => b.sessions - a.sessions || a.app.localeCompare(b.app) || a.provider.localeCompare(b.provider));

  // The admin cuts a very long list. Then the groups cover the newest sessions only, and the total comes from the admin totals.
  const truncated = view.truncated === true;
  const total = truncated && view.totalSessions !== undefined ? Math.max(view.totalSessions, counted) : counted;
  sessions.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || a.sessionId.localeCompare(b.sessionId));
  return { ...base, total, groups, sessions, truncated, error: null };
}

export interface GatewayAgentsSourceDeps {
  /** The gateway session read. Default: the admin API through `loadGatewaySessions`. */
  sessions?: (since: Date) => Promise<GatewaySessionsView>;
  now?: () => Date;
}

/** A shared reader of the running agents. One gateway read serves every caller inside `SOURCE_CACHE_MS`; a failed read is cached for that time too. */
export function createGatewayAgentsSource(deps: GatewayAgentsSourceDeps = {}): () => Promise<GatewayAgentsDto> {
  const now = deps.now ?? (() => new Date());
  const read = deps.sessions ?? ((since: Date) => loadGatewaySessions(since));
  let cache: { at: number; value: Promise<GatewayAgentsDto> } | undefined;
  return () => {
    const t = now().getTime();
    if (!cache || t - cache.at > SOURCE_CACHE_MS) {
      const value = read(new Date(t - AGENT_ACTIVE_WINDOW_MS))
        .catch((): GatewaySessionsView => ({ configured: true, sessions: [], error: "admin unreachable" }))
        .then((view) => summariseGatewayAgents(view, new Date(t)));
      cache = { at: t, value };
    }
    return cache.value;
  };
}
