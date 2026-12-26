import type { SessionIdentityUsageRow, SessionUsage, SessionUsageTotal, SessionUsageTotals } from "./types.ts";

/** A session id or prefix is valid when it has at most 128 characters and no control character (C0 range and DEL). */
export const validSessionText = (v: string): boolean => v.length <= 128 && !/[\u0000-\u001f\u007f]/.test(v);

/**
 * Folds the per-account rows of the store into one record per (provider, sessionKey): the account that served the latest
 * request is the active identity, and every account keeps its own turns and tokens, so the split of a session over
 * accounts is exact. Multi-provider clients can share a session id across providers, so keying by provider and session id
 * keeps each provider's spend distinct. Sessions come out newest first.
 */
export function foldSessionUsage(rows: SessionIdentityUsageRow[]): SessionUsage[] {
  const by = new Map<string, SessionUsage>();
  const projectAt = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.provider}\u0000${r.sessionKey}`;
    let s = by.get(key);
    if (!s) {
      s = { sessionKey: r.sessionKey, provider: r.provider, app: r.app, client: r.client, activeIdentity: r.identity, identities: [], turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, failedRequests: 0, toolCalls: 0, toolErrors: 0, models: [], firstTs: r.firstTs, lastTs: r.lastTs };
      by.set(key, s);
    }
    const rowProject = typeof r.project === "string" && r.project.trim() !== "" ? r.project.trim() : undefined;
    const rowLastMs = Date.parse(r.lastTs);
    if (rowProject && rowLastMs >= (projectAt.get(key) ?? -Infinity)) {
      s.project = rowProject;
      projectAt.set(key, rowLastMs);
    }
    s.identities.push({ identity: r.identity, turns: r.turns, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cacheReadTokens: r.cacheReadTokens, cacheWriteTokens: r.cacheWriteTokens, estCostUsd: r.estCostUsd, unpricedRequests: r.unpricedRequests, failedRequests: r.failedRequests, toolCalls: r.toolCalls, toolErrors: r.toolErrors, models: r.models, firstTs: r.firstTs, lastTs: r.lastTs });
    s.turns += r.turns;
    s.inputTokens += r.inputTokens;
    s.outputTokens += r.outputTokens;
    s.cacheReadTokens += r.cacheReadTokens;
    s.cacheWriteTokens += r.cacheWriteTokens;
    s.estCostUsd += r.estCostUsd;
    s.unpricedRequests += r.unpricedRequests;
    s.failedRequests += r.failedRequests;
    s.toolCalls += r.toolCalls;
    s.toolErrors += r.toolErrors;
    for (const m of r.models) if (!s.models.includes(m)) s.models.push(m);
    if (!s.client && r.client) s.client = r.client;
    if (Date.parse(r.firstTs) < Date.parse(s.firstTs)) s.firstTs = r.firstTs;
    if (Date.parse(r.lastTs) > Date.parse(s.lastTs)) {
      s.lastTs = r.lastTs;
      s.app = r.app;
    }
  }
  for (const s of by.values()) {
    s.models.sort();
    // Newest use first; a tie (two accounts in the same instant) falls to the name so the answer is stable.
    s.identities.sort((a, b) => Date.parse(b.lastTs) - Date.parse(a.lastTs) || a.identity.localeCompare(b.identity));
    s.activeIdentity = s.identities[0]!.identity;
  }
  return [...by.values()].sort((a, b) => Date.parse(b.lastTs) - Date.parse(a.lastTs) || a.sessionKey.localeCompare(b.sessionKey));
}

/** Totals over a set of sessions. `estCostUsd` is an ESTIMATE; `unpricedRequests` above zero makes it a floor. */
export function sessionUsageTotal(sessions: SessionUsage[]): SessionUsageTotal {
  const distinctSessions = new Set(sessions.map((s) => s.sessionKey)).size;
  const t: SessionUsageTotal = { sessions: distinctSessions, requests: 0, failedRequests: 0, tokens: 0, estCostUsd: 0, unpricedRequests: 0, toolCalls: 0, toolErrors: 0 };
  for (const s of sessions) {
    t.requests += s.turns;
    t.failedRequests += s.failedRequests;
    t.tokens += s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheWriteTokens;
    t.estCostUsd += s.estCostUsd;
    t.unpricedRequests += s.unpricedRequests;
    t.toolCalls += s.toolCalls;
    t.toolErrors += s.toolErrors;
  }
  return t;
}

export interface ProviderSessionSummary {
  provider: string;
  app: string;
  activeIdentity: string;
  turns: number;
  tokens: number;
  /** ESTIMATE from the ledger, never a provider bill. */
  estCostUsd: number;
  firstTs: string;
  lastTs: string;
}

export interface AggregatedSessionProviders extends ProviderSessionSummary {
  /** Per-provider spend breakdown for sessions that spanned multiple providers, primary first. */
  providers: ProviderSessionSummary[];
}

/**
 * Aggregates per-provider ledger summaries for one session id without discarding secondary providers.
 * Top-level turns, tokens and estCostUsd are the full sum across all providers; `providers` preserves each
 * provider's own breakdown. Primary provider metadata (provider, app, activeIdentity) comes from the provider
 * with the most turns (tie-broken by latest timestamp, then provider name).
 */
export function aggregateSessionProviders(entries: readonly ProviderSessionSummary[]): AggregatedSessionProviders | null {
  if (entries.length === 0) return null;
  const sorted = [...entries].sort(
    (a, b) => b.turns - a.turns || Date.parse(b.lastTs) - Date.parse(a.lastTs) || a.provider.localeCompare(b.provider),
  );
  const primary = sorted[0]!;
  let turns = 0;
  let tokens = 0;
  let estCostUsd = 0;
  let firstTs = primary.firstTs;
  let lastTs = primary.lastTs;
  for (const e of sorted) {
    turns += e.turns;
    tokens += e.tokens;
    estCostUsd += e.estCostUsd;
    if (Date.parse(e.firstTs) < Date.parse(firstTs)) firstTs = e.firstTs;
    if (Date.parse(e.lastTs) > Date.parse(lastTs)) lastTs = e.lastTs;
  }
  return {
    provider: primary.provider,
    app: primary.app,
    activeIdentity: primary.activeIdentity,
    turns,
    tokens,
    estCostUsd,
    firstTs,
    lastTs,
    providers: sorted.map((e) => ({
      provider: e.provider,
      app: e.app,
      activeIdentity: e.activeIdentity,
      turns: e.turns,
      tokens: e.tokens,
      estCostUsd: e.estCostUsd,
      firstTs: e.firstTs,
      lastTs: e.lastTs,
    })),
  };
}

/** One total for each provider (in provider order) and one over all sessions, for the whole window, whatever the row cap hides. */
export function sessionUsageTotals(sessions: SessionUsage[]): SessionUsageTotals {
  const providers = [...new Set(sessions.map((s) => s.provider))].sort();
  return {
    byProvider: providers.map((provider) => ({ provider, ...sessionUsageTotal(sessions.filter((s) => s.provider === provider)) })),
    all: sessionUsageTotal(sessions),
  };
}
