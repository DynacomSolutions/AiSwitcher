import { loadGatewaySessions, type GatewaySessionsView } from "../gateway/usage-view.ts";
import { AGENT_ACTIVE_SESSION_RULE, AGENT_ACTIVE_WINDOW_MS, SOURCE_CACHE_MS } from "./gateway-agents.ts";
import type { GatewaySessionRowDto, GatewaySessionsDto } from "./types.ts";

/**
 * What a row says about its transcript. The transcript is a file on the node of the agent pod and this release does not
 * serve it. The text is fixed; the node comes from the ledger, and is "unknown node" when the ledger names none.
 */
export function transcriptNote(node: string | undefined): GatewaySessionRowDto["transcript"] {
  return { status: "not-served", node: node ?? null, note: `transcript on node ${node ?? "unknown node"}: not served yet` };
}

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
  /** Several providers: a session matches when its provider is in the list. An empty list filters nothing. */
  providers?: string[];
  /**
   * Several accounts. An entry is a bare account name or a tree token `<provider>.<name>`. A session matches when the
   * account that served its latest request, or any account that served it, is in the list.
   */
  identities?: string[];
}

/** Reads a comma list from a query value: trimmed, no empty entry, no repeat. */
export function parseQueryList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return [...new Set(raw.split(",").map((v) => v.trim()).filter((v) => v !== ""))];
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
): GatewaySessionsDto {
  const days = clampSessionDays(query.days);
  const base = { days, rule: AGENT_ACTIVE_SESSION_RULE, asOf: now.toISOString() };
  const reason = !view.configured ? "gateway admin is not configured" : view.error;
  if (reason !== undefined) return { ...base, sessions: [], total: null, activeCount: null, truncated: false, error: reason };

  const since = now.getTime() - days * 86_400_000;
  const activeSince = now.getTime() - AGENT_ACTIVE_WINDOW_MS;
  const providers = new Set([...(query.provider ? [query.provider] : []), ...(query.providers ?? [])]);
  const accounts = new Set([...(query.identity ? [query.identity] : []), ...(query.identities ?? [])]);
  const servedBy = (provider: string, latest: string, all: string[]): boolean =>
    [latest, ...all].some((name) => accounts.has(name) || accounts.has(`${provider}.${name}`));
  const rows: GatewaySessionRowDto[] = [];
  for (const s of view.sessions) {
    const last = Date.parse(s.lastTs);
    if (!Number.isFinite(last) || last < since) continue;
    if (providers.size > 0 && !providers.has(s.provider)) continue;
    if (accounts.size > 0 && !servedBy(s.provider, s.activeIdentity, s.identities.map((i) => i.identity))) continue;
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
      transcript: transcriptNote(s.node),
    });
  }
  rows.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || a.sessionId.localeCompare(b.sessionId));
  const activeCount = rows.filter((r) => r.active).length;
  // An admin that cut its list only knows the newest sessions (a prefix by last request). The cut hides nothing of THIS view when
  // the oldest kept session is already older than the view's own start: the window, or the last 10 minutes of "Active only".
  // Only then is "or more" wrong. Otherwise the flag stays, so a cut list is never shown as complete.
  const oldestKept = view.sessions.reduce((m, s) => Math.min(m, Date.parse(s.lastTs)), Number.POSITIVE_INFINITY);
  const viewStart = query.active ? Math.max(since, activeSince) : since;
  const truncated = view.truncated === true && !(Number.isFinite(oldestKept) && oldestKept < viewStart);
  return { ...base, sessions: rows, total: rows.length, activeCount, truncated, error: null };
}

export interface GatewaySessionsSourceDeps {
  sessions?: (since: Date) => Promise<GatewaySessionsView>;
  now?: () => Date;
}

/**
 * The loader behind `GET /api/sessions/gateway`. Never throws. One ledger read per `days` value serves every caller inside
 * `SOURCE_CACHE_MS`, and callers that arrive while a read runs share it. The `provider`, `identity` and `active` filters apply
 * after the cached read, so a filter change never reads the ledger again. `days` is clamped to 1..30, so the map stays small.
 */
export function createGatewaySessionsSource(deps: GatewaySessionsSourceDeps = {}): (query: GatewaySessionsQuery) => Promise<GatewaySessionsDto> {
  const now = deps.now ?? (() => new Date());
  const read = deps.sessions ?? ((since: Date) => loadGatewaySessions(since));
  const cache = new Map<number, { at: number; value: Promise<GatewaySessionsView> }>();
  return async (query) => {
    const at = now();
    const t = at.getTime();
    const days = clampSessionDays(query.days);
    for (const [key, entry] of cache) if (t - entry.at > SOURCE_CACHE_MS) cache.delete(key);
    let entry = cache.get(days);
    if (!entry) {
      const value = read(new Date(t - days * 86_400_000)).catch((): GatewaySessionsView => ({ configured: true, sessions: [], error: "admin unreachable" }));
      entry = { at: t, value };
      cache.set(days, entry);
    }
    return summariseGatewaySessions(await entry.value, at, query);
  };
}
