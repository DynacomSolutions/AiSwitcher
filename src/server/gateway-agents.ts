import { loadGatewayRecentUsage, loadGatewaySessions, type GatewayRecentUsageView, type GatewaySessionsView } from "../gateway/usage-view.ts";
import type { GatewayAgentGroupDto, GatewayAgentSessionDto, GatewayAgentsDto } from "./types.ts";

/**
 * The one definition of "an agent is running". The console (`/api/processes`) and the widget panel "agents" both count
 * from this module, so they cannot disagree.
 *
 * Source: the gateway ledgers. Agent sessions run in many pods, so the console pod's own process table (`processes.ts`)
 * cannot count them. Two reads are taken together:
 *   1. The session ledger (admin `GET /usage/sessions`). It holds only requests that carry a session id. The gateway reads
 *      an id from Claude Code, Codex and OpenCode requests (`gateway/session-key.ts`). Other tools send none it can read.
 *      A session is running when the gateway served a request of it in the last `AGENT_ACTIVE_WINDOW_MS`.
 *   2. The request ledger (admin `GET /usage/models`: one row per provider, account, app and model, each with the time of
 *      its newest request). It holds every request, with or without a session id. Requests of a group (app, provider,
 *      account) that no listed session explains come from clients with no session id. The gateway cannot tell several
 *      such agents of one app and account apart, so the group counts as AT LEAST ONE agent. It is a floor, and the
 *      payload labels it `noSessionId`.
 *
 * Why 10 minutes: the ledger writes a row when a request ENDS, so a request that is still in flight is not in it yet, and the
 * gateway admin API exposes no in-flight count (the `ais_gateway_inflight_requests` gauge is on the proxy listener, per
 * replica). A working agent sends a request at every turn and every tool result. A long tool run (a test suite, a build) can
 * leave a gap of several minutes. The prompt cache of the clients lasts 5 minutes, and a session that is idle for longer
 * than twice that has stopped. 10 minutes keeps a busy agent counted through a long tool run and drops a stopped one soon.
 */
export const AGENT_ACTIVE_WINDOW_MS = 10 * 60_000;

/** The rule for a list of gateway sessions (the sessions page): sessions with an id only. */
export const AGENT_ACTIVE_SESSION_RULE = `gateway sessions active in the last ${AGENT_ACTIVE_WINDOW_MS / 60_000} min`;

/** The rule of the agent count as text, for the console page and the widget summary. */
export const AGENT_ACTIVE_RULE = `${AGENT_ACTIVE_SESSION_RULE}, plus one per app and account with requests but no session id`;

/** The ledger read is shared by every caller inside this time (the console and the widget). */
export const SOURCE_CACHE_MS = 10_000;

/** A short reason for a view that cannot give a count. Never carries a token or an address. */
function failureReason(view: GatewaySessionsView): string | undefined {
  if (!view.configured) return "gateway admin is not configured";
  return view.error;
}

/** The same for the request ledger. Without it the agents with no session id are unknown, so the count is an error, not a smaller number. */
function requestFailureReason(view: GatewayRecentUsageView): string | undefined {
  if (!view.configured) return "gateway admin is not configured";
  return view.error === undefined ? undefined : `request ledger: ${view.error}`;
}

const groupKey = (app: string, provider: string, identity: string): string => `${app}\u0000${provider}\u0000${identity}`;

/**
 * Counts the running agents of one gateway read (sessions plus requests). A session counts when its newest request is inside
 * the window (checked again here, so an admin that returns older sessions cannot inflate the count). A group of requests
 * (app, provider, account) that the listed sessions do not explain counts once, as an agent with no session id. Groups are
 * per app and provider, each with the split over the account that served the latest request. A view that failed gives
 * `total: null` and an `error`, never 0.
 */
export function summariseGatewayAgents(view: GatewaySessionsView, now: Date, requests: GatewayRecentUsageView): GatewayAgentsDto {
  const base = { source: "gateway-sessions" as const, rule: AGENT_ACTIVE_RULE, windowMinutes: AGENT_ACTIVE_WINDOW_MS / 60_000, asOf: now.toISOString() };
  const reason = failureReason(view) ?? requestFailureReason(requests);
  if (reason !== undefined) return { ...base, total: null, noSessionId: 0, groups: [], sessions: [], truncated: false, error: reason };

  const since = now.getTime() - AGENT_ACTIVE_WINDOW_MS;
  const byGroup = new Map<string, { app: string; provider: string; sessions: number; noSessionId: number; lastAt: number; identities: Map<string, number> }>();
  const add = (app: string, provider: string, identity: string, at: number, noSessionId: boolean): void => {
    const key = `${app}\u0000${provider}`;
    let g = byGroup.get(key);
    if (!g) {
      g = { app, provider, sessions: 0, noSessionId: 0, lastAt: at, identities: new Map() };
      byGroup.set(key, g);
    }
    g.sessions += 1;
    if (noSessionId) g.noSessionId += 1;
    g.lastAt = Math.max(g.lastAt, at);
    g.identities.set(identity, (g.identities.get(identity) ?? 0) + 1);
  };

  let counted = 0;
  const sessions: GatewayAgentSessionDto[] = [];
  // Requests the listed sessions explain, per (app, provider, account): the served turns plus the failed requests of each account entry.
  const explained = new Map<string, number>();
  for (const s of view.sessions) {
    const at = Date.parse(s.lastTs);
    if (!Number.isFinite(at) || at < since) continue;
    counted += 1;
    sessions.push({ sessionId: s.sessionKey, app: s.app, provider: s.provider, identity: s.activeIdentity, startedAt: s.firstTs, lastRequestAt: s.lastTs, requests: s.turns });
    add(s.app, s.provider, s.activeIdentity, at, false);
    for (const i of s.identities) {
      const k = groupKey(s.app, s.provider, i.identity);
      explained.set(k, (explained.get(k) ?? 0) + i.turns + i.failedRequests);
    }
  }

  // The request ledger, folded over models to one entry per (app, provider, account). A row with account "-" (refused before an
  // account was chosen) is left out, as the session ledger leaves it out.
  const folded = new Map<string, { app: string; provider: string; identity: string; requests: number; firstAt: number; firstTs: string; lastAt: number; lastTs: string }>();
  for (const r of requests.rows) {
    if (r.identity === "" || r.identity === "-" || !(r.requests > 0)) continue;
    const last = Date.parse(r.lastTs ?? "");
    if (!Number.isFinite(last) || last < since) continue;
    const first = Date.parse(r.firstTs ?? "");
    const hasFirst = Number.isFinite(first);
    const k = groupKey(r.app, r.provider, r.identity);
    const f = folded.get(k);
    if (!f) {
      folded.set(k, { app: r.app, provider: r.provider, identity: r.identity, requests: r.requests, firstAt: hasFirst ? first : last, firstTs: hasFirst ? r.firstTs! : r.lastTs!, lastAt: last, lastTs: r.lastTs! });
      continue;
    }
    f.requests += r.requests;
    if (hasFirst && first < f.firstAt) {
      f.firstAt = first;
      f.firstTs = r.firstTs!;
    }
    if (last > f.lastAt) {
      f.lastAt = last;
      f.lastTs = r.lastTs!;
    }
  }

  // An admin that cut its session list explains less than the request ledger holds. Then a group counts as sessionless only when
  // no listed session names it.
  const truncated = view.truncated === true;
  const named = new Set<string>(explained.keys());
  let noSessionId = 0;
  for (const [k, f] of folded) {
    const left = truncated ? (named.has(k) ? 0 : f.requests) : f.requests - (explained.get(k) ?? 0);
    if (left <= 0) continue;
    noSessionId += 1;
    counted += 1;
    sessions.push({ sessionId: null, noSessionId: true, app: f.app, provider: f.provider, identity: f.identity, startedAt: f.firstTs, lastRequestAt: f.lastTs, requests: left });
    add(f.app, f.provider, f.identity, f.lastAt, true);
  }

  const groups: GatewayAgentGroupDto[] = [...byGroup.values()]
    .map((g) => ({
      app: g.app,
      provider: g.provider,
      sessions: g.sessions,
      noSessionId: g.noSessionId,
      identities: [...g.identities.entries()].map(([identity, sessions]) => ({ identity, sessions })).sort((a, b) => b.sessions - a.sessions || a.identity.localeCompare(b.identity)),
      lastSeen: new Date(g.lastAt).toISOString(),
    }))
    .sort((a, b) => b.sessions - a.sessions || a.app.localeCompare(b.app) || a.provider.localeCompare(b.provider));

  // The admin cuts a very long list. Then the groups cover the newest sessions only, and the total comes from the admin totals.
  const total = truncated && view.totalSessions !== undefined ? Math.max(view.totalSessions + noSessionId, counted) : counted;
  sessions.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || (a.sessionId ?? "").localeCompare(b.sessionId ?? "") || a.app.localeCompare(b.app) || a.identity.localeCompare(b.identity));
  return { ...base, total, noSessionId, groups, sessions, truncated, error: null };
}

export interface GatewayAgentsSourceDeps {
  /** The gateway session read. Default: the admin API through `loadGatewaySessions`. */
  sessions?: (since: Date) => Promise<GatewaySessionsView>;
  /** The gateway request read (every request, with or without a session id). Default: the admin API through `loadGatewayRecentUsage`. */
  requests?: (since: Date) => Promise<GatewayRecentUsageView>;
  now?: () => Date;
}

/** A shared reader of the running agents. One gateway read serves every caller inside `SOURCE_CACHE_MS`; a failed read is cached for that time too. */
export function createGatewayAgentsSource(deps: GatewayAgentsSourceDeps = {}): () => Promise<GatewayAgentsDto> {
  const now = deps.now ?? (() => new Date());
  const readSessions = deps.sessions ?? ((since: Date) => loadGatewaySessions(since));
  const readRequests = deps.requests ?? ((since: Date) => loadGatewayRecentUsage(since));
  let cache: { at: number; value: Promise<GatewayAgentsDto> } | undefined;
  return () => {
    const t = now().getTime();
    if (!cache || t - cache.at > SOURCE_CACHE_MS) {
      const since = new Date(t - AGENT_ACTIVE_WINDOW_MS);
      // Both reads start together, so the two ledgers describe the same window.
      const value = Promise.all([
        readSessions(since).catch((): GatewaySessionsView => ({ configured: true, sessions: [], error: "admin unreachable" })),
        readRequests(since).catch((): GatewayRecentUsageView => ({ configured: true, rows: [], error: "admin unreachable" })),
      ]).then(([sessions, requests]) => summariseGatewayAgents(sessions, new Date(t), requests));
      cache = { at: t, value };
    }
    return cache.value;
  };
}
