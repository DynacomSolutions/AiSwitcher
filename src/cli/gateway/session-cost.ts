import type { SessionUsage, SessionUsageTotals } from "../../gateway/types.ts";
import { table } from "./apps.ts";

/**
 * Cost per session from the gateway ledger, for `ais gateway usage sessions`.
 *
 * The ledger keeps the client's own session id as `sessionKey` (Claude Code `x-claude-code-session-id`, Codex `session-id`).
 * It is a plain id, not a task or T3 thread id. A "task" is therefore a set of sessions: pick it with `--session=<id,id>` or
 * with `--prefix=<text>` (the sessions whose key starts with that text), and the output ends with one task total. The
 * ledger holds no prompt, answer, tool input or tool result: only counts, model names and ids.
 *
 * Cost is an ESTIMATE from tokens and the price table, never a bill, and never added to real spend figures.
 * A request with tokens but no price makes the figure a floor (marked `+`). Failed requests are counted, not priced.
 */

export interface SessionCostRow {
  provider: string;
  identity: string;
  sessionKey: string;
  models: string[];
  requests: number;
  failedRequests: number;
  tokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  toolCalls: number;
  toolErrors: number;
  firstTs: string;
  lastTs: string;
}

export interface CostTotal {
  sessions: number;
  requests: number;
  failedRequests: number;
  tokens: number;
  estCostUsd: number;
  unpricedRequests: number;
  toolCalls: number;
  toolErrors: number;
}

export interface SessionCostReport {
  rows: SessionCostRow[];
  /** One total for each provider, in provider order. Providers are never merged into one figure unless `all` is asked for. */
  byProvider: Array<{ provider: string } & CostTotal>;
  all: CostTotal;
}

const emptyTotal = (): CostTotal => ({ sessions: 0, requests: 0, failedRequests: 0, tokens: 0, estCostUsd: 0, unpricedRequests: 0, toolCalls: 0, toolErrors: 0 });

/** One row for each session, provider and account, newest session first inside a provider. A session on two accounts gives two rows. */
export function buildSessionCost(sessions: SessionUsage[], serverTotals?: SessionUsageTotals): SessionCostReport {
  const rows: SessionCostRow[] = [];
  for (const s of sessions) {
    for (const i of s.identities) {
      rows.push({
        provider: s.provider,
        identity: i.identity,
        sessionKey: s.sessionKey,
        models: i.models,
        requests: i.turns,
        failedRequests: i.failedRequests,
        tokens: i.inputTokens + i.outputTokens + i.cacheReadTokens + i.cacheWriteTokens,
        estCostUsd: i.estCostUsd,
        unpricedRequests: i.unpricedRequests,
        toolCalls: i.toolCalls,
        toolErrors: i.toolErrors,
        firstTs: i.firstTs,
        lastTs: i.lastTs,
      });
    }
  }
  rows.sort((a, b) => a.provider.localeCompare(b.provider) || Date.parse(b.lastTs) - Date.parse(a.lastTs) || a.sessionKey.localeCompare(b.sessionKey) || a.identity.localeCompare(b.identity));
  const add = (t: CostTotal, r: SessionCostRow): void => {
    t.requests += r.requests;
    t.failedRequests += r.failedRequests;
    t.tokens += r.tokens;
    t.estCostUsd += r.estCostUsd;
    t.unpricedRequests += r.unpricedRequests;
    t.toolCalls += r.toolCalls;
    t.toolErrors += r.toolErrors;
  };
  const by = new Map<string, CostTotal>();
  const all = emptyTotal();
  all.sessions = new Set(rows.map((r) => `${r.provider}\u0000${r.sessionKey}`)).size;
  for (const r of rows) {
    let t = by.get(r.provider);
    if (!t) {
      t = emptyTotal();
      by.set(r.provider, t);
    }
    add(t, r);
    add(all, r);
  }
  for (const [provider, t] of by) t.sessions = new Set(rows.filter((r) => r.provider === provider).map((r) => r.sessionKey)).size;
  // The gateway cut the list at its row cap: its totals cover every session, ours would cover only the rows we got.
  if (serverTotals) return { rows, byProvider: serverTotals.byProvider, all: serverTotals.all };
  return { rows, byProvider: [...by].map(([provider, t]) => ({ provider, ...t })), all };
}

/** Adds up the totals of several gateway answers. The answers hold different sessions (a session id is in one call only). */
export function mergeTotals(list: SessionUsageTotals[]): SessionUsageTotals {
  const by = new Map<string, CostTotal>();
  const all = emptyTotal();
  const plus = (t: CostTotal, o: CostTotal): void => {
    t.sessions += o.sessions;
    t.requests += o.requests;
    t.failedRequests += o.failedRequests;
    t.tokens += o.tokens;
    t.estCostUsd += o.estCostUsd;
    t.unpricedRequests += o.unpricedRequests;
    t.toolCalls += o.toolCalls;
    t.toolErrors += o.toolErrors;
  };
  for (const t of list) {
    plus(all, t.all);
    for (const p of t.byProvider) {
      let a = by.get(p.provider);
      if (!a) {
        a = emptyTotal();
        by.set(p.provider, a);
      }
      plus(a, p);
    }
  }
  return { byProvider: [...by].sort(([x], [y]) => x.localeCompare(y)).map(([provider, t]) => ({ provider, ...t })), all };
}

/** Reads the `totals` of a gateway answer, or undefined when an older gateway sent none or the shape is wrong. */
export function parseTotals(raw: unknown): SessionUsageTotals | undefined {
  const t = raw as { byProvider?: unknown; all?: unknown } | null | undefined;
  const one = (v: unknown): CostTotal | undefined => {
    const o = v as Record<string, unknown> | null | undefined;
    if (!o) return undefined;
    const keys = ["sessions", "requests", "failedRequests", "tokens", "estCostUsd", "unpricedRequests", "toolCalls", "toolErrors"] as const;
    if (!keys.every((k) => typeof o[k] === "number" && Number.isFinite(o[k] as number))) return undefined;
    return Object.fromEntries(keys.map((k) => [k, o[k] as number])) as unknown as CostTotal;
  };
  const all = one(t?.all);
  if (!all || !Array.isArray(t?.byProvider)) return undefined;
  const byProvider: SessionUsageTotals["byProvider"] = [];
  for (const p of t.byProvider as Array<{ provider?: unknown }>) {
    const row = one(p);
    if (!row || typeof p.provider !== "string") return undefined;
    byProvider.push({ provider: p.provider, ...row });
  }
  return { byProvider, all };
}

const num = (n: number): string => n.toLocaleString("en-GB");
/** Cost with four decimals; `+` marks a floor (some request had no price). */
export const cost = (usd: number, unpriced: number): string => `${usd.toFixed(4)}${unpriced > 0 ? "+" : ""}`;

const zoneParts = (ms: number, timeZone: string, zoneName: boolean): Record<string, string> => {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(zoneName ? { timeZoneName: "short" as const } : {}) });
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
};

/**
 * A time as Bangkok time (ICT, UTC+07:00) first, with the UK time alongside (Europe/London, labelled GMT or BST by date).
 * The UK date is added only when it differs from the ICT date.
 */
export function when(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const ict = zoneParts(ms, "Asia/Bangkok", false);
  const uk = zoneParts(ms, "Europe/London", true);
  const ictDate = `${ict.year}-${ict.month}-${ict.day}`;
  const ukDate = `${uk.year}-${uk.month}-${uk.day}`;
  const label = uk.timeZoneName === "BST" ? "BST" : "GMT";
  return `${ictDate} ${ict.hour}:${ict.minute} ICT (UK ${ukDate === ictDate ? "" : `${ukDate} `}${uk.hour}:${uk.minute} ${label})`;
}

/** The text report: one table, then a total for each provider, a task total when `task` is set, and the notes that keep it honest. */
export function formatSessionCost(report: SessionCostReport, opts: { limit: number; task: boolean; truncated?: boolean }): string {
  if (report.rows.length === 0) return "no sessions with a session id in this window";
  const shown = report.rows.slice(0, opts.limit);
  const lines = [
    table(
      ["PROVIDER", "IDENTITY", "SESSION", "MODELS", "REQ", "FAILED", "TOKENS", "EST COST USD", "TOOLS", "TOOL ERR", "FIRST", "LAST"],
      shown.map((r) => [r.provider, r.identity, r.sessionKey, r.models.join(",") || "-", num(r.requests), num(r.failedRequests), num(r.tokens), cost(r.estCostUsd, r.unpricedRequests), num(r.toolCalls), num(r.toolErrors), when(r.firstTs), when(r.lastTs)]),
    ),
  ];
  const sessionCount = new Set(report.rows.map((r) => `${r.provider}\u0000${r.sessionKey}`)).size;
  if (opts.truncated) lines.push(`the gateway lists only the newest ${sessionCount} session(s) of a larger result (its session cap); the totals below come from the gateway and cover every session. Narrow it with --prefix, --session, --provider, --app or --days.`);
  if (shown.length < report.rows.length) lines.push(`showing ${shown.length} of ${report.rows.length} rows (--limit=N); totals cover every row`);
  const totalLine = (label: string, t: CostTotal): string => `${label}: ${t.sessions} session(s), ${num(t.requests)} request(s), ${num(t.failedRequests)} failed, ${num(t.tokens)} tokens, est. cost USD ${cost(t.estCostUsd, t.unpricedRequests)}, ${num(t.toolCalls)} tool call(s), ${num(t.toolErrors)} tool error(s)`;
  lines.push("");
  for (const p of report.byProvider) lines.push(totalLine(`total ${p.provider}`, p));
  if (report.byProvider.length > 1 || opts.task) lines.push(totalLine(opts.task ? "task total" : "total all providers", report.all));
  lines.push("", "Cost is an ESTIMATE from tokens and the price table, not a bill. `+` marks a floor: a request with tokens had no price.", "Failed requests count in FAILED only: their tokens and cost are not in the figures.");
  return lines.join("\n");
}
