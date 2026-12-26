import { loadGatewayAppRoutes, loadGatewayInflight, loadGatewayRecentUsage, loadGatewaySessions, type GatewayAppRoutesView, type GatewayInflightView, type GatewayRecentUsageView, type GatewaySessionsView, type PoolMembership } from "../gateway/usage-view.ts";
import type { InflightRequestRow, ModelUsageRow } from "../gateway/types.ts";
import type { GatewayAgentGroupDto, GatewayAgentIdleDto, GatewayAgentProjectDto, GatewayAgentSessionDto, GatewayAgentsDto, GatewayAgentUnlistedDto } from "./types.ts";
import type { AgentPodsView } from "./agent-pods.ts";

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
 *      its newest request). It holds every request, with or without a session id, and also the account, model list and probe
 *      calls (rows with no model and no tokens). Only the MODEL requests are read (`isModelRequestRow`). Requests of a group (app, provider,
 *      account) that no listed session explains come from clients with no session id. The gateway cannot tell several
 *      such agents of one app and account apart, so the group counts as AT LEAST ONE agent. It is a floor, and the
 *      payload labels it `noSessionId`.
 *   A session whose requests in the window all failed is not in the session list (no served request, no cost). The admin
 *   lists it apart (`failedOnly`), so its failed requests are explained by that session and are not read as a client with no id.
 *   Both reads cover the same instants: the same `since` and one shared `until` (`LEDGER_SETTLE_MS` before now).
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
export const AGENT_ACTIVE_RULE = `${AGENT_ACTIVE_SESSION_RULE}, plus one per app and account with model requests but no session id`;

/** The ledger read is shared by every caller inside this time (the console and the widget). */
export const SOURCE_CACHE_MS = 10_000;

/**
 * Both ledger reads stop this long before now (`until`). The gateway buffers a finished request and writes it to the ledger on a
 * timer (`LEDGER_FLUSH_MS` in `gateway/ledger-buffer.ts`, 2 s). Without a shared upper bound, a flush between the two reads would
 * put a request into the second read only, and the count would show a false agent with no session id (or hide a real one).
 * With the bound, a row that is older than it is in the ledger for both reads. The settle time is more than twice the flush time,
 * so one slow flush still fits.
 */
export const LEDGER_SETTLE_MS = 5_000;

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

/**
 * True when a ledger row of `/usage/models` holds model requests (a served or failed generation). The gateway records
 * `routeKind` on every ledger row (`"model"`, `"account"`, or `"side"`), and `/usage/models?by=route_kind` keeps them
 * separate. A `"model"` row always counts, even when a refusal happens before the body is parsed (no model and no
 * tokens, such as a `daily_cap` hit). An `"account"` or `"side"` row (usage, limits, billing, profile, model list,
 * served pool answer or dashboard probe) never counts. Legacy rows with `routeKind` null or absent fall back to the
 * model/token rule so historical probes are not counted.
 */
export function isModelRequestRow(r: Pick<ModelUsageRow, "model" | "routeKind" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">): boolean {
  if (r.routeKind === "model") return true;
  if (r.routeKind === "side" || r.routeKind === "account") return false;
  return r.model !== null || r.inputTokens > 0 || r.outputTokens > 0 || r.cacheReadTokens > 0 || r.cacheWriteTokens > 0;
}

/**
 * The route of one agent from the app list. The pool is the NAME OF THE AIS POOL that the app serves (owner rule, 1 Dec 2026: pools
 * group by their name, so the Claude and the Codex agent apps of one pool give one `pool` value), never the app name. The app name is
 * the separate `app` field. The provider can have several live pools. Then the pool is the one whose allowed members include `account`
 * (the account that served the row), when exactly one does. With no account, or an account in none or in several of them, the pool
 * is the names of the live pools joined with ", " (the fallback). The pool is null when the app is pinned, and also null when the app
 * serves a pool whose name is not known (`apps.poolNames` holds no entry): the route is still "pool". An app list that failed, or an
 * app that it does not hold, gives "unknown": the agent is then never read as direct.
 */
export function agentRoute(app: string, apps: GatewayAppRoutesView | undefined, account?: string): Pick<GatewayAgentSessionDto, "route" | "pool"> {
  const kind = apps && apps.configured && apps.error === undefined && app !== "" ? apps.routes.get(app) : undefined;
  if (kind === "pool") {
    const joined = apps?.poolNames?.get(app) ?? null;
    const named = account !== undefined && account !== "" && account !== "-" ? (apps?.appPools?.get(app) ?? []).filter((p) => p.members.includes(account)) : [];
    return { route: "pool", pool: named.length === 1 ? named[0]!.name : joined };
  }
  if (kind === "pin") return { route: "pin", pool: null };
  return { route: "unknown", pool: null };
}

const groupKey = (app: string, provider: string, identity: string): string => `${app}\u0000${provider}\u0000${identity}`;

/** Normalises an optional project label for agent attribution: trimmed non-empty string, else null. */
function normalizeAgentProject(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Aggregates running agents into a per-project breakdown with the strict invariant:
 *   sum(projects.map(p => p.total)) === total (when total !== null).
 *
 * Every distinct project is listed individually (never grouped into an "Other" bucket).
 * Unattributed agents are counted honestly under `project: null`. When the gateway truncated
 * its session list (`truncated`), agents not listed by the gateway have unknown project and
 * state and are placed in a separate `{ project: null, unlisted: true, working: 0, waiting: 0, idle: 0 }`
 * row rather than being mixed into unattributed waiting agents.
 * Named projects sort by count descending then alphabetically; `project: null` sorts next,
 * and `unlisted: true` sorts last.
 */
export function buildAgentProjectBreakdown(
  total: number | null,
  sessions: readonly Pick<GatewayAgentSessionDto, "project" | "state">[],
  idle: readonly Pick<GatewayAgentIdleDto, "project">[],
  truncated = false,
): GatewayAgentProjectDto[] {
  if (total === null || total <= 0) return [];
  const buckets = new Map<string, GatewayAgentProjectDto>();
  const add = (project: string | null, kind: "working" | "waiting" | "idle"): void => {
    const key = project ?? "";
    let entry = buckets.get(key);
    if (!entry) {
      entry = { project, total: 0, working: 0, waiting: 0, idle: 0 };
      buckets.set(key, entry);
    }
    entry.total += 1;
    entry[kind] += 1;
  };
  let accounted = 0;
  for (const s of sessions) {
    const kind = s.state === "working" ? "working" : "waiting";
    add(normalizeAgentProject(s.project), kind);
    accounted += 1;
  }
  for (const p of idle) {
    add(normalizeAgentProject(p.project), "idle");
    accounted += 1;
  }
  const unaccounted = total - accounted;
  if (unaccounted > 0) {
    if (truncated) {
      buckets.set("__unlisted__", { project: null, unlisted: true, total: unaccounted, working: 0, waiting: 0, idle: 0 });
    } else {
      let entry = buckets.get("");
      if (!entry) {
        entry = { project: null, total: 0, working: 0, waiting: 0, idle: 0 };
        buckets.set("", entry);
      }
      entry.total += unaccounted;
      entry.waiting += unaccounted;
    }
  }
  return [...buckets.values()].sort((a, b) => {
    if (a.unlisted && !b.unlisted) return 1;
    if (!a.unlisted && b.unlisted) return -1;
    if (a.project === null && b.project !== null) return 1;
    if (a.project !== null && b.project === null) return -1;
    return b.total - a.total || (a.project ?? "").localeCompare(b.project ?? "");
  });
}

/**
 * Counts the running agents of one gateway read (sessions, requests and live in-flight requests). A session counts when its newest
 * request is inside the window (checked again here, so an admin that returns older sessions cannot inflate the count) or when it has
 * a live in-flight model request right now. Concurrent in-flight requests without a session id each count individually as a working
 * agent rather than collapsing to a floor of 1. Remaining unexplained ledger requests of a group (app, provider, account) count once
 * as a waiting agent with no session id. Groups are per app and provider, each with the split over the account that served the latest
 * request. A view that failed gives `total: null` and an `error`, never 0.
 */
export function summariseGatewayAgents(view: GatewaySessionsView, now: Date, requests: GatewayRecentUsageView, apps?: GatewayAppRoutesView, inflight?: GatewayInflightView): GatewayAgentsDto {
  const base = { source: "gateway-sessions" as const, rule: AGENT_ACTIVE_RULE, windowMinutes: AGENT_ACTIVE_WINDOW_MS / 60_000, asOf: now.toISOString() };
  const reason = failureReason(view) ?? requestFailureReason(requests);
  if (reason !== undefined) return { ...base, total: null, noSessionId: 0, groups: [], sessions: [], unlisted: [], truncated: false, idle: [], projects: [], notes: [], error: reason };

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

  // Partition live in-flight model requests by whether they carry a sessionKey.
  const inflightBySession = new Map<string, InflightRequestRow[]>();
  const inflightNoSession: InflightRequestRow[] = [];
  const inflightNoSessionGroups = new Set<string>();
  for (const r of inflight?.inflight ?? []) {
    if (r.app === "" || r.provider === "" || r.identity === "" || r.identity === "-") continue;
    if (r.sessionKey !== null && r.sessionKey !== "") {
      const sk = `${r.provider}\u0000${r.sessionKey}`;
      const list = inflightBySession.get(sk);
      if (list) list.push(r);
      else inflightBySession.set(sk, [r]);
    } else {
      inflightNoSession.push(r);
      inflightNoSessionGroups.add(groupKey(r.app, r.provider, r.identity));
    }
  }

  let counted = 0;
  const sessions: GatewayAgentSessionDto[] = [];
  const matchedInflightSessions = new Set<string>();
  // Requests the listed sessions explain, per (app, provider, account): the served turns plus the failed requests of each account entry.
  const explained = new Map<string, number>();
  for (const s of view.sessions) {
    const sk = `${s.provider}\u0000${s.sessionKey}`;
    const live = inflightBySession.get(sk);
    const at = Date.parse(s.lastTs);
    if ((!Number.isFinite(at) || at < since) && (!live || live.length === 0)) continue;
    if (live && live.length > 0) matchedInflightSessions.add(sk);
    const liveCount = live?.length ?? 0;
    const latestLive = live && live.length > 0 ? live.reduce((best, cur) => (Date.parse(cur.startedAt) > Date.parse(best.startedAt) ? cur : best)) : undefined;
    const effectiveIdentity = latestLive ? latestLive.identity : s.activeIdentity;
    const effectiveLastAt = Math.max(Number.isFinite(at) ? at : 0, latestLive ? Date.parse(latestLive.startedAt) : 0);
    const effectiveLastTs = latestLive && Date.parse(latestLive.startedAt) > (Number.isFinite(at) ? at : 0) ? latestLive.startedAt : s.lastTs;
    const liveProject = latestLive ? normalizeAgentProject(latestLive.project) : null;
    const effectiveProject = liveProject ?? normalizeAgentProject(s.project);
    counted += 1;
    sessions.push({
      sessionId: s.sessionKey,
      app: s.app,
      provider: s.provider,
      identity: effectiveIdentity,
      startedAt: s.firstTs,
      lastRequestAt: effectiveLastTs,
      requests: s.turns + liveCount,
      state: liveCount > 0 ? "working" : "waiting",
      inFlight: liveCount,
      project: effectiveProject,
      ...agentRoute(s.app, apps, effectiveIdentity),
      accounts: s.identities.map((i) => ({ identity: i.identity, turns: i.turns, inputTokens: i.inputTokens, outputTokens: i.outputTokens, cacheReadTokens: i.cacheReadTokens, cacheWriteTokens: i.cacheWriteTokens, firstSeen: i.firstTs, lastSeen: i.lastTs })),
    });
    add(s.app, s.provider, effectiveIdentity, effectiveLastAt, false);
    for (const i of s.identities) {
      const k = groupKey(s.app, s.provider, i.identity);
      explained.set(k, (explained.get(k) ?? 0) + i.turns + i.failedRequests);
    }
  }

  // The request ledger, folded over models to one entry per (app, provider, account). A row with account "-" (refused before an
  // account was chosen) is left out, as the session ledger leaves it out.
  const folded = new Map<string, { app: string; provider: string; identity: string; requests: number; firstAt: number; firstTs: string; lastAt: number; lastTs: string }>();
  for (const r of requests.rows) {
    if (r.identity === "" || r.identity === "-" || !(r.requests > 0) || !isModelRequestRow(r)) continue;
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

  // A session whose requests all failed is no session of the admin list. Its failed requests still sit in the request ledger, so they
  // are explained by it, and it is a running agent with an id (a session on a second account of a listed session is not a new agent).
  const listed = new Set(view.sessions.map((s) => `${s.provider}\u0000${s.sessionKey}`));
  const failedSessions = new Map<string, { sessionKey: string; app: string; provider: string; identity: string; project: string | null; firstTs: string; lastTs: string; lastAt: number; requests: number }>();
  for (const g of view.failedOnly ?? []) {
    const at = Date.parse(g.lastTs);
    if (!Number.isFinite(at) || at < since) continue;
    const k = groupKey(g.app, g.provider, g.identity);
    explained.set(k, (explained.get(k) ?? 0) + g.failedRequests);
    const sk = `${g.provider}\u0000${g.sessionKey}`;
    if (listed.has(sk)) continue;
    const gProject = normalizeAgentProject(g.project);
    const f = failedSessions.get(sk);
    if (!f) {
      failedSessions.set(sk, { sessionKey: g.sessionKey, app: g.app, provider: g.provider, identity: g.identity, project: gProject, firstTs: g.firstTs, lastTs: g.lastTs, lastAt: at, requests: g.failedRequests });
      continue;
    }
    f.requests += g.failedRequests;
    if (Date.parse(g.firstTs) < Date.parse(f.firstTs)) f.firstTs = g.firstTs;
    if (at > f.lastAt) {
      f.lastAt = at;
      f.lastTs = g.lastTs;
      f.identity = g.identity;
      f.app = g.app;
      if (gProject) f.project = gProject;
    } else if (!f.project && gProject) {
      f.project = gProject;
    }
  }
  for (const [sk, f] of failedSessions) {
    const live = inflightBySession.get(sk);
    const liveCount = live?.length ?? 0;
    if (liveCount > 0) matchedInflightSessions.add(sk);
    const latestLive = live && live.length > 0 ? live.reduce((best, cur) => (Date.parse(cur.startedAt) > Date.parse(best.startedAt) ? cur : best)) : undefined;
    const effectiveIdentity = latestLive ? latestLive.identity : f.identity;
    const effectiveLastAt = Math.max(f.lastAt, latestLive ? Date.parse(latestLive.startedAt) : 0);
    const effectiveLastTs = latestLive && Date.parse(latestLive.startedAt) > f.lastAt ? latestLive.startedAt : f.lastTs;
    const effectiveProject = (latestLive ? normalizeAgentProject(latestLive.project) : null) ?? f.project;
    counted += 1;
    sessions.push({
      sessionId: f.sessionKey,
      app: f.app,
      provider: f.provider,
      identity: effectiveIdentity,
      startedAt: f.firstTs,
      lastRequestAt: effectiveLastTs,
      requests: f.requests + liveCount,
      state: liveCount > 0 ? "working" : "waiting",
      inFlight: liveCount,
      project: effectiveProject,
      ...agentRoute(f.app, apps, effectiveIdentity),
      accounts: [{ identity: f.identity, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, firstSeen: f.firstTs, lastSeen: f.lastTs }],
    });
    add(f.app, f.provider, effectiveIdentity, effectiveLastAt, false);
  }

  // Brand-new live in-flight sessions that have not completed a turn in the ledger yet.
  let newInflightSessionCount = 0;
  for (const [sk, live] of inflightBySession) {
    if (matchedInflightSessions.has(sk)) continue;
    const earliest = live.reduce((best, cur) => (Date.parse(cur.startedAt) < Date.parse(best.startedAt) ? cur : best));
    const latest = live.reduce((best, cur) => (Date.parse(cur.startedAt) > Date.parse(best.startedAt) ? cur : best));
    const at = Date.parse(latest.startedAt);
    counted += 1;
    newInflightSessionCount += 1;
    sessions.push({
      sessionId: latest.sessionKey!,
      app: latest.app,
      provider: latest.provider,
      identity: latest.identity,
      startedAt: earliest.startedAt,
      lastRequestAt: latest.startedAt,
      requests: live.length,
      state: "working",
      inFlight: live.length,
      project: normalizeAgentProject(latest.project),
      ...agentRoute(latest.app, apps, latest.identity),
      accounts: [],
    });
    add(latest.app, latest.provider, latest.identity, Number.isFinite(at) ? at : now.getTime(), false);
  }

  // Concurrent live in-flight requests WITHOUT a session key: each counts individually as a working agent.
  let noSessionId = 0;
  for (const r of inflightNoSession) {
    const at = Date.parse(r.startedAt);
    noSessionId += 1;
    counted += 1;
    sessions.push({
      sessionId: null,
      noSessionId: true,
      app: r.app,
      provider: r.provider,
      identity: r.identity,
      startedAt: r.startedAt,
      lastRequestAt: r.startedAt,
      requests: 1,
      state: "working",
      inFlight: 1,
      project: normalizeAgentProject(r.project),
      ...agentRoute(r.app, apps, r.identity),
      accounts: [],
    });
    add(r.app, r.provider, r.identity, Number.isFinite(at) ? at : now.getTime(), true);
  }

  // An admin that cut its session list explains less than the request ledger holds. Then a group that no listed session names is
  // not guessed to be a client with no id: it may be a session that the cut removed. It is reported apart (`unlisted`) and stays out of the total.
  const truncated = view.truncated === true;
  const named = new Set<string>(explained.keys());
  const unlisted: GatewayAgentUnlistedDto[] = [];
  for (const [k, f] of folded) {
    if (truncated && !named.has(k)) {
      if (inflightNoSessionGroups.has(k)) continue;
      unlisted.push({ app: f.app, provider: f.provider, identity: f.identity, requests: f.requests, lastRequestAt: f.lastTs });
      continue;
    }
    const left = truncated ? 0 : f.requests - (explained.get(k) ?? 0);
    if (left <= 0) continue;
    // Live no-session-id in-flight requests already explain this (app, provider, identity) group's active traffic.
    if (inflightNoSessionGroups.has(k)) continue;
    noSessionId += 1;
    counted += 1;
    sessions.push({
      sessionId: null,
      noSessionId: true,
      app: f.app,
      provider: f.provider,
      identity: f.identity,
      startedAt: f.firstTs,
      lastRequestAt: f.lastTs,
      requests: left,
      state: "waiting",
      inFlight: 0,
      project: null,
      ...agentRoute(f.app, apps, f.identity),
      accounts: [],
    });
    add(f.app, f.provider, f.identity, f.lastAt, true);
  }
  unlisted.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || a.app.localeCompare(b.app) || a.provider.localeCompare(b.provider) || a.identity.localeCompare(b.identity));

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
  const total = truncated && view.totalSessions !== undefined ? Math.max(view.totalSessions + failedSessions.size + newInflightSessionCount + noSessionId, counted) : counted;
  sessions.sort((a, b) => Date.parse(b.lastRequestAt) - Date.parse(a.lastRequestAt) || (a.sessionId ?? "").localeCompare(b.sessionId ?? "") || a.app.localeCompare(b.app) || a.identity.localeCompare(b.identity));
  // A failed app list leaves every pool unknown. The count stays right, but a reader must be told why no row names a pool.
  const notes: string[] = [];
  if (apps !== undefined && (!apps.configured || apps.error !== undefined)) notes.push(APPS_UNREADABLE_NOTE);
  if (inflight?.unsupported) notes.push(INFLIGHT_UNSUPPORTED_NOTE);
  else if (inflight?.error !== undefined) notes.push(`in-flight requests unreadable: ${inflight.error}`);
  const projects = buildAgentProjectBreakdown(total, sessions, [], truncated);
  return { ...base, total, noSessionId, groups, sessions, unlisted, truncated, idle: [], projects, notes, error: null };
}

/** The note for an older gateway admin that does not expose `GET /usage/inflight` yet. */
export const INFLIGHT_UNSUPPORTED_NOTE = "in-flight tracking unavailable (older gateway)";

/** The note for an app list that could not be read: the route of each agent is then "unknown". */
export const APPS_UNREADABLE_NOTE = "gateway app list unreadable, pools unknown";

/** The note for a pool registry that could not be read: a pool agent then has `pool` null. */
export const POOL_NAMES_UNREADABLE_NOTE = "pool names unreadable, pool agents have no pool name";

/**
 * Adds the pool name of each pool app. A pool app follows the live pools of its provider (`byProvider`: provider to its live pools).
 * Two apps of different providers that serve pools of one name give one name. An app of a provider with no live pool, or a pinned
 * app, gets none. With several live pools, `poolNames` holds their names joined with ", " and `appPools` lets `agentRoute` pick the
 * pool of the account that served a row.
 */
export function withAppPoolNames(apps: GatewayAppRoutesView, byProvider: ReadonlyMap<string, readonly PoolMembership[]>): GatewayAppRoutesView {
  const poolNames = new Map<string, string>();
  const appPools = new Map<string, readonly PoolMembership[]>();
  for (const [app, kind] of apps.routes) {
    if (kind !== "pool") continue;
    const pools = byProvider.get(apps.providers?.get(app) ?? "") ?? [];
    const names = [...new Set(pools.map((p) => p.name).filter((n) => n !== ""))].sort((x, y) => x.localeCompare(y));
    if (names.length === 0) continue;
    poolNames.set(app, names.join(", "));
    appPools.set(app, pools);
  }
  return { ...apps, poolNames, appPools };
}

/** The note for a pool app whose pool name is unknown, named per app. The route of its rows stays "pool". */
export const poolNameUnknownNote = (app: string): string => `pool name unknown for ${app}`;

/** One note per pool app that has a row and no pool name. Sorted by app name. */
function unnamedPoolNotes(dto: GatewayAgentsDto): string[] {
  const apps = new Set<string>();
  for (const r of [...dto.sessions, ...dto.idle]) if (r.route === "pool" && r.pool === null) apps.add(r.app);
  return [...apps].sort((x, y) => x.localeCompare(y)).map(poolNameUnknownNote);
}

/** The rule text after a successful pod read. */
export const AGENT_POD_RULE_SUFFIX = ", plus one per running agent pod with no recent request";

/**
 * Adds the running agent pods that the ledgers do not show. Every running pod is an agent, also one that waits and sent no request.
 *
 * Matching rule. A pod names its gateway app (annotation). A ledger agent (a session, or an agent with no session id) names its app
 * too. The ledger cannot name its pod: a session id is not a pod name. The match is by COUNT per gateway APP, never by provider: the
 * provider label of a pod can differ from the provider of the app in the ledger (a zcode pod on a Z.ai app, a pi pod on an app of
 * another provider). With P pods and L ledger agents of an app, the first min(P, L) pods (oldest first) are the ledger agents and the
 * other P - L pods are idle. The total grows by P - L when P is larger and by nothing otherwise, so nothing is counted twice. Ledger
 * agents of an app with fewer pods (agents on a host, which run in no pod) stay: they are never removed. Which pods of an app are
 * listed idle is arbitrary (the newest); the count is exact when each ledger agent runs in a pod. A host agent of the same app as
 * an idle pod can hide that pod (a floor, like the no-session-id count). A pod with no gateway-app annotation never matches: it is idle.
 *
 * An idle agent has the provider of its app from the app list (the provider that the ledger rows of the app carry). Only when the app
 * list does not hold the app does the pod label give the provider. An idle agent adds no identity to its group and no last-seen time:
 * the gateway served no request of it, and the identity of the pod is the one it started with, not an account that served a request.
 *
 * Not merged, with a note: a failed pod read (the count stays as the ledgers give it), and a cut session list (the listed sessions
 * are then only some of the ledger agents, so the match would count a pod twice). A console outside a cluster says nothing.
 */
export function mergeAgentPods(dto: GatewayAgentsDto, pods: AgentPodsView, apps?: GatewayAppRoutesView): GatewayAgentsDto {
  if (dto.total === null) return dto;
  if (!pods.configured) return pods.reason === "no-group" ? { ...dto, notes: [...dto.notes, "agent pods not read: no pod label group configured"] } : dto;
  if (pods.error !== undefined) return { ...dto, notes: [...dto.notes, `agent pods not read: ${pods.error}`] };
  const notes = [...dto.notes];
  if (dto.truncated) return { ...dto, notes: [...notes, "agent pods not matched: the gateway cut its session list"] };
  if (pods.cut) notes.push("agent pod list cut: some pods are not counted");

  const ledger = new Map<string, number>();
  for (const s of dto.sessions) ledger.set(s.app, (ledger.get(s.app) ?? 0) + 1);
  // Per app, match running pods against all ledger sessions (working and waiting) in the window so waiting pods
  // are not double-counted as both waiting and idle (mo-lea07g).
  const seen = new Map<string, number>();
  const idle: GatewayAgentIdleDto[] = [];
  for (const pod of pods.pods) {
    if (pod.app !== "") {
      const n = (seen.get(pod.app) ?? 0) + 1;
      seen.set(pod.app, n);
      if (n <= (ledger.get(pod.app) ?? 0)) continue;
    }
    const provider = apps?.providers?.get(pod.app) ?? pod.provider;
    idle.push({ app: pod.app, provider, identity: pod.identity, ...agentRoute(pod.app, apps), startedAt: pod.startedAt, state: "idle", inFlight: 0, project: null });
  }
  if (idle.length === 0) return { ...dto, rule: dto.rule + AGENT_POD_RULE_SUFFIX, notes };

  const groups = dto.groups.map((g) => ({ ...g, identities: g.identities.map((i) => ({ ...i })) }));
  for (const a of idle) {
    let g = groups.find((x) => x.app === a.app && x.provider === a.provider);
    if (!g) {
      g = { app: a.app, provider: a.provider, sessions: 0, noSessionId: 0, identities: [], lastSeen: null };
      groups.push(g);
    }
    g.sessions += 1;
  }
  groups.sort((a, b) => b.sessions - a.sessions || a.app.localeCompare(b.app) || a.provider.localeCompare(b.provider));
  const total = dto.total + idle.length;
  const projects = buildAgentProjectBreakdown(total, dto.sessions, idle, dto.truncated);
  return { ...dto, rule: dto.rule + AGENT_POD_RULE_SUFFIX, total, groups, idle, projects, notes };
}

export interface GatewayAgentsSourceDeps {
  strict?: boolean;
  /** The gateway session read for the window [since, until). Default: the admin API through `loadGatewaySessions`. */
  sessions?: (since: Date, until: Date) => Promise<GatewaySessionsView>;
  /** The gateway request read (every request, with or without a session id) for the same window. Default: the admin API through `loadGatewayRecentUsage`. */
  requests?: (since: Date, until: Date) => Promise<GatewayRecentUsageView>;
  /** Live in-flight model requests across gateway replicas. Default: the admin API through `loadGatewayInflight`. A 404 or error degrades gracefully with a note. */
  inflight?: () => Promise<GatewayInflightView>;
  /** How each gateway app routes (pool or pin), for the pool of each agent. Default: the admin API through `loadGatewayAppRoutes`. A failed read gives unknown routes, never a failed count. */
  apps?: () => Promise<GatewayAppRoutesView>;
  /**
   * The pool name of each provider (provider to its live AIS pools with their members), for the pool of each pool agent: a gateway app target holds
   * no pool name. Absent: pool agents have `pool` null. A failed read gives the same and adds a note, never a failed count.
   */
  poolNames?: () => Promise<ReadonlyMap<string, readonly PoolMembership[]>>;
  /**
   * The running agent pods (`createAgentPodsReader`). Absent: no pod is read and the count is the ledgers only. A failed read never
   * fails the count: it adds a note (`mergeAgentPods`).
   */
  pods?: () => Promise<AgentPodsView>;
  now?: () => Date;
}

/** A shared reader of the running agents. One gateway read serves every caller inside `SOURCE_CACHE_MS`; a failed read is cached for that time too. */
export function createGatewayAgentsSource(deps: GatewayAgentsSourceDeps = {}): () => Promise<GatewayAgentsDto> {
  const now = deps.now ?? (() => new Date());
  const readSessions = deps.sessions ?? ((since: Date, until: Date) => loadGatewaySessions(since, [], { until }));
  const readRequests = deps.requests ?? ((since: Date, until: Date) => loadGatewayRecentUsage(since, { until, byRouteKind: true }));
  const readInflight = deps.inflight ?? (deps.sessions || deps.requests ? undefined : () => loadGatewayInflight());
  const readApps = deps.apps ?? (() => loadGatewayAppRoutes());
  const readPods = deps.pods;
  const readPoolNames = deps.poolNames;
  let cache: { at: number; value: Promise<GatewayAgentsDto> } | undefined;
  return () => {
    const t = now().getTime();
    if (!cache || t - cache.at > SOURCE_CACHE_MS) {
      const since = new Date(t - AGENT_ACTIVE_WINDOW_MS);
      // Both reads cover the same instants: one `since` and one `until`, set before the flush time of the gateway buffer.
      const until = new Date(t - LEDGER_SETTLE_MS);
      const value = Promise.all([
        readSessions(since, until).catch((): GatewaySessionsView => ({ configured: true, sessions: [], error: "admin unreachable" })),
        readRequests(since, until).catch((): GatewayRecentUsageView => ({ configured: true, rows: [], error: "admin unreachable" })),
        readApps().catch((): GatewayAppRoutesView => ({ configured: true, routes: new Map(), error: "admin unreachable" })),
        readPods ? readPods().catch((): AgentPodsView => ({ configured: true, pods: [], cut: false, error: "unreachable" })) : Promise.resolve(undefined),
        readPoolNames ? readPoolNames().catch(() => null) : Promise.resolve(undefined),
        readInflight ? readInflight().catch((): GatewayInflightView => ({ configured: true, inflight: [], error: "admin unreachable" })) : Promise.resolve(undefined),
      ]).then(([sessions, requests, apps, pods, poolNames, inflight]) => {
        if (deps.strict && (!sessions.configured || sessions.error || !requests.configured || requests.error ||
          !apps.configured || apps.error || poolNames === null)) throw new Error("gateway agent sources unavailable");
        const named = poolNames ? withAppPoolNames(apps, poolNames) : apps;
        const dto = summariseGatewayAgents(sessions, new Date(t), requests, named, inflight);
        const merged = pods ? mergeAgentPods(dto, pods, named) : dto;
        if (poolNames === null) return { ...merged, notes: [...merged.notes, POOL_NAMES_UNREADABLE_NOTE] };
        // An app list that failed has no route, so no pool app: no note then.
        return poolNames === undefined ? merged : { ...merged, notes: [...merged.notes, ...unnamedPoolNotes(merged)] };
      });
      cache = { at: t, value };
    }
    return cache.value;
  };
}
