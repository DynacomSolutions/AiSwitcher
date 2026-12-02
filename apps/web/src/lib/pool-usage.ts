import type { AccountInfo, ExtraUsageInfo, GatewayPeriod, LimitCategory, LimitWindow, PoolRef, PoolsUsageResponse, ToolLimitResult, UsageResult } from "../types/api";

/** The usage provider each pool tool's native figures are filed under. */
const USAGE_PROVIDER: Record<string, string> = { claude: "anthropic", codex: "openai", kimi: "kimi" };
/** The provider name the gateway ledger uses for the same tool. */
const GATEWAY_PROVIDER: Record<string, string> = { claude: "claude", codex: "codex", kimi: "kimi" };

/** Claude agent traffic: the CLI writes transcripts into the pool folder and the native scan attributes them to the
 * members, so counting the ledger rows again would double the figure. Codex pool sessions are not attributed natively
 * (live check: native codex 0 against billions of ledger tokens), so codex ledger rows must be counted. */
export function isNativeCoveredApp(app: string, provider: string): boolean {
  return provider === "claude" && app.startsWith("agents-");
}

export type PeriodName = "today" | "week";

export interface Figure {
  tokens: number;
  costUsd: number;
}

export interface MemberPeriod {
  /** Known native figure, or the reason it is missing. */
  native: Figure | { missing: string };
  /** Known gateway ledger figure (a member absent from a reachable ledger is a real zero), or the reason it is missing. */
  gateway: (Figure & { unpricedRequests: number; coveredByNative: number }) | { missing: string };
}

export interface MemberUsage {
  name: string;
  allowed: boolean;
  account?: AccountInfo;
  today: MemberPeriod;
  week: MemberPeriod;
  /** Worst window utilisation over the member's limit windows, or why there is none. */
  worstPercent?: number;
  worstLabel?: string;
  /** Reset time (epoch ms) of the worst window, when the reading carries one. */
  worstResetsAtMs?: number;
  /** Codex credits of the member, when its reading carries them. */
  extraUsage?: ExtraUsageInfo;
  limitMissing?: string;
  /** The provider says this member has no 5-hour session limit on its plan. */
  noSessionLimit?: true;
}

export interface PeriodTotal {
  tokens: number;
  costUsd: number;
  nativeTokens: number;
  gatewayTokens: number;
  /** Ledger tokens of agent apps, already inside the native figure and so not added again. */
  gatewayCoveredByNative: number;
  /** Gateway requests whose model has no price: the cost is a floor when above zero. */
  unpricedRequests: number;
  /** Members whose every source is known. */
  covered: number;
  total: number;
  missing: Array<{ member: string; reason: string }>;
}

export interface PoolWindow {
  label: string;
  category: LimitCategory;
  worstPercent: number;
  meanPercent: number;
  reporting: number;
  total: number;
}

export interface PoolSummary {
  key: string;
  tool: string;
  name: string;
  active?: string;
  members: MemberUsage[];
  today: PeriodTotal;
  week: PeriodTotal;
  windows: PoolWindow[];
  /** Members whose plan has no session limit. */
  noSessionLimit: number;
}

const isMissing = (v: object): v is { missing: string } => "missing" in v;

function dayFigure(result: UsageResult | undefined, from: string, to: string): Figure | { missing: string } {
  if (!result) return { missing: "no native usage record" };
  if (result.pending) return { missing: "native usage still scanning" };
  if (result.error) return { missing: "native usage failed" };
  if (!result.report) return { missing: "no native usage report" };
  if (!result.dailyTotals) return { missing: "native usage has no per-day figures" };
  let tokens = 0;
  let costUsd = 0;
  for (const [day, v] of Object.entries(result.dailyTotals)) {
    if (day < from || day > to) continue;
    tokens += v[0] + v[1] + v[2] + v[3];
    costUsd += v[5];
  }
  return { tokens, costUsd };
}

function gatewayFigure(period: GatewayPeriod, provider: string, member: string, gatewayOnly: boolean): MemberPeriod["gateway"] {
  if (!period.configured) return { missing: "gateway ledger not configured" };
  if (period.error) return { missing: `gateway ledger unavailable (${period.error})` };
  let tokens = 0;
  let costUsd = 0;
  let unpricedRequests = 0;
  let coveredByNative = 0;
  for (const r of period.rows) {
    if (r.identity !== member || r.provider !== provider) continue;
    if (!gatewayOnly && isNativeCoveredApp(r.app, r.provider)) {
      coveredByNative += r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
      continue;
    }
    tokens += r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    costUsd += r.estCostUsd;
    unpricedRequests += r.unpricedRequests;
  }
  return { tokens, costUsd, unpricedRequests, coveredByNative };
}

function total(members: MemberUsage[], period: PeriodName): PeriodTotal {
  const t: PeriodTotal = { tokens: 0, costUsd: 0, nativeTokens: 0, gatewayTokens: 0, gatewayCoveredByNative: 0, unpricedRequests: 0, covered: 0, total: members.length, missing: [] };
  for (const m of members) {
    const p = m[period];
    const reasons: string[] = [];
    if (isMissing(p.native)) reasons.push(p.native.missing);
    else {
      t.nativeTokens += p.native.tokens;
      t.tokens += p.native.tokens;
      t.costUsd += p.native.costUsd;
    }
    if (isMissing(p.gateway)) reasons.push(p.gateway.missing);
    else {
      t.gatewayTokens += p.gateway.tokens;
      t.gatewayCoveredByNative += p.gateway.coveredByNative;
      t.tokens += p.gateway.tokens;
      t.costUsd += p.gateway.costUsd;
      t.unpricedRequests += p.gateway.unpricedRequests;
    }
    if (reasons.length === 0) t.covered += 1;
    else t.missing.push({ member: m.name, reason: reasons.join("; ") });
  }
  return t;
}

function limitsFor(tool: string, member: string, limits: ToolLimitResult[]): { windows: LimitWindow[]; extraUsage?: ExtraUsageInfo } | { missing: string } {
  const r = limits.find((l) => l.toolName === tool && l.identity.name === member);
  if (!r) return { missing: "no limits record" };
  if (r.status === "pending") return { missing: "limits still loading" };
  if (r.windows.length === 0) return { missing: r.status === "unavailable" ? "limits unavailable" : "no limit windows reported" };
  return { windows: r.windows, ...(r.extraUsage ? { extraUsage: r.extraUsage } : {}) };
}

/** Sums each pool's members: native usage (daily figures), gateway ledger usage attributed by identity, and limit windows.
 * A member with a missing figure is listed with its reason and lowers `covered`; it never counts as zero. */
export function summarisePools(pools: PoolRef[], usage: UsageResult[], limits: ToolLimitResult[], resp: Pick<PoolsUsageResponse, "todayKey" | "weekStartKey" | "gateway"> & { gatewayOnly?: boolean }): PoolSummary[] {
  return pools.map((pool) => {
    // No native scan exists for this pool: the console runs gateway-only, or the tool (grok, opencode, gemini) has no native provider.
    const gatewayOnly = resp.gatewayOnly === true || !(pool.tool in USAGE_PROVIDER);
    const usageProvider = USAGE_PROVIDER[pool.tool] ?? pool.tool;
    const gwProvider = GATEWAY_PROVIDER[pool.tool] ?? pool.tool;
    const perWindow = new Map<string, number[]>();
    const categories = new Map<string, LimitCategory>();
    const members: MemberUsage[] = pool.members.map((m) => {
      const result = usage.find((u) => u.provider === usageProvider && u.identity.name === m.name);
      const period = (name: PeriodName): MemberPeriod => ({
        native: gatewayOnly ? { tokens: 0, costUsd: 0 } : dayFigure(result, name === "today" ? resp.todayKey : resp.weekStartKey, resp.todayKey),
        gateway: gatewayFigure(resp.gateway[name], gwProvider, m.name, gatewayOnly),
      });
      const out: MemberUsage = { name: m.name, allowed: m.allowed, ...(m.account ? { account: m.account } : {}), today: period("today"), week: period("week") };
      const lim = limitsFor(pool.tool, m.name, limits);
      if (hasNoSessionLimit(limits.find((l) => l.toolName === pool.tool && l.identity.name === m.name))) out.noSessionLimit = true;
      if ("missing" in lim) out.limitMissing = lim.missing;
      else {
        let worst = lim.windows[0]!;
        for (const w of lim.windows) {
          if (w.usedPercent > worst.usedPercent) worst = w;
          if (!categories.has(w.label)) categories.set(w.label, w.category);
          perWindow.set(w.label, [...(perWindow.get(w.label) ?? []), w.usedPercent]);
        }
        out.worstPercent = worst.usedPercent;
        out.worstLabel = worst.label;
        if (worst.resetsAtMs !== undefined) out.worstResetsAtMs = worst.resetsAtMs;
        if (pool.tool === "codex" && lim.extraUsage) out.extraUsage = lim.extraUsage;
      }
      return out;
    });
    const windows: PoolWindow[] = [...perWindow.entries()].map(([label, values]) => ({
      label,
      category: categories.get(label) ?? "other",
      worstPercent: Math.max(...values),
      meanPercent: values.reduce((a, b) => a + b, 0) / values.length,
      reporting: values.length,
      total: members.length,
    }));
    return {
      key: `${pool.tool}/${pool.name}`,
      tool: pool.tool,
      name: pool.name,
      ...(pool.active ? { active: pool.active } : {}),
      members,
      today: total(members, "today"),
      week: total(members, "week"),
      windows,
      noSessionLimit: members.filter((m) => m.noSessionLimit).length,
    };
  });
}

/** True for a member whose gateway row flags no session limit and carries no session window to contradict it. */
function hasNoSessionLimit(r: ToolLimitResult | undefined): boolean {
  return r?.noSessionLimit === true && !r.windows.some((w) => w.category === "session");
}

/** The session line of a pool card, or undefined when every member has a session limit.
 * `standalone` is true when the pool has no session window, so the sentence needs its own row. */
export function sessionLimitNote(pool: Pick<PoolSummary, "windows" | "members" | "noSessionLimit">): { text: string; standalone: boolean } | undefined {
  const without = pool.noSessionLimit;
  if (without === 0) return undefined;
  const total = pool.members.length;
  const session = pool.windows.find((w) => w.category === "session");
  if (!session) return { text: `No session limit on this plan (${without} of ${total} ${total === 1 ? "member" : "members"})`, standalone: true };
  return { text: `${session.reporting} of ${total} ${session.reporting === 1 ? "has" : "have"} a session limit; ${without} ${without === 1 ? "has" : "have"} no session limit on this plan`, standalone: false };
}

/** "partial (n of m members)" text for an incomplete total, or undefined when every member is covered. */
export function partialLabel(t: PeriodTotal): string | undefined {
  return t.covered === t.total ? undefined : `partial (${t.covered} of ${t.total} members)`;
}
