import { classifyToolCall } from "../cli/usage/breakdown.ts";
import type { GatewayProvider, ToolsDailyRow } from "./types.ts";
import { estimateCost, priceNullCostGroup } from "./usage.ts";

/**
 * Attribution of the ledger to tools, per day. The ledger holds ONE row per request, with `tool_calls` and the DISTINCT
 * `tool_names` of the answer (at most 32). It holds no per-call counts. So the fixed breakdown rule (prompt tokens on the
 * conversation, output split evenly over the calls of a turn) is applied as far as the ledger allows:
 *  - a request with no tool call is `conversation`, in full;
 *  - a request with tool calls keeps its prompt tokens (input, cache read, cache write) on `conversation`, and its output
 *    is split evenly over its distinct names (the remainder goes to the earlier names, in name order);
 *  - a request with calls but no stored name puts its output on `(unnamed)`;
 *  - calls beyond the distinct names, and tool errors, sit on `(unattributed)` with no tokens.
 * Per-name call counts are therefore a LOWER BOUND. The total over all rows equals the exact ledger `tool_calls`.
 * Requests with the same shape (day, key, model, call count, names) are split together, so the remainder
 * tokens fall on the group, not on each request. The sums stay exact. Every figure is an ESTIMATE.
 */

export const UNNAMED_TOOL = "(unnamed)";
export const UNATTRIBUTED_TOOL = "(unattributed)";

/** Requests of one day, key and model that share a call count and a name list, summed. */
export interface ToolShape {
  day: string;
  app: string;
  provider: GatewayProvider;
  identity: string;
  model: string | null;
  /** The ledger `tool_calls` of each request in the group. Null (before migration 0023) counts as no call. */
  toolCalls: number | null;
  toolNames: string[];
  toolErrors: number;
  /** Requests with status `ok`; a shape of failed requests has `ok` false and counts none. */
  requests: number;
  /** False for failed requests (status not `ok`). They keep their tokens and cost on `conversation`, and count no request, call or error. */
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum of the stored cost of the requests that have one. */
  costKnown: number;
  /** Tokens of the requests stored without a cost, priced at read. */
  nullInput: number;
  nullOutput: number;
  nullCacheRead: number;
  nullCacheWrite: number;
  nullRequests: number;
}

/** Parses the ledger `tool_names` text (a JSON array). Anything else is an empty list. */
export function parseToolNames(text: unknown): string[] {
  if (typeof text !== "string" || text === "") return [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((n): n is string => typeof n === "string" && n !== ""))].sort();
  } catch {
    return [];
  }
}

/** Splits `total` over `parts` shares; the remainder goes to the earlier shares. */
export function splitEvenly(total: number, parts: number): number[] {
  const base = Math.floor(total / parts);
  const rest = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < rest ? 1 : 0));
}

const keyOf = (r: Pick<ToolsDailyRow, "day" | "app" | "provider" | "identity" | "model" | "kind" | "name">): string =>
  [r.day, r.app, r.provider, r.identity, r.model ?? "\u0001", r.kind, r.name].join("\u0000");

/** Adds `n` days to a "YYYY-MM-DD" day. */
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The "YYYY-MM-DD" day of an instant in an IANA zone. */
export function dayInZone(at: Date, zone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Most rows one read returns. */
export const TOOLS_DAILY_MAX_ROWS = 200_000;

/**
 * Keeps the NEWEST days when more than `max` rows match. `rows` must be sorted by day, newest first.
 * The oldest day that fits only in part is dropped whole, so a kept day is never partial. Returns the rows (still newest first)
 * and `truncatedBefore`, the oldest kept day, or null when nothing was cut. One day over the cap is kept whole: a day is never split.
 */
export function capNewestDays<T extends { day: string }>(rows: T[], max: number): { rows: T[]; truncatedBefore: string | null } {
  if (max <= 0) return { rows: [], truncatedBefore: null };
  if (rows.length <= max) return { rows, truncatedBefore: null };
  const cut = rows.slice(0, max);
  const edge = cut[cut.length - 1]!.day;
  if (rows[max]!.day !== edge) return { rows: cut, truncatedBefore: edge };
  const kept = cut.filter((r) => r.day !== edge);
  if (kept.length === 0) return { rows: rows.filter((r) => r.day === edge), truncatedBefore: edge };
  return { rows: kept, truncatedBefore: kept[kept.length - 1]!.day };
}

/** Sums the rows that differ only by app. Used for reads that do not ask for apps. The row keeps the first app seen, so callers drop it. */
export function foldApps(rows: ToolsDailyRow[]): ToolsDailyRow[] {
  const by = new Map<string, ToolsDailyRow>();
  for (const r of rows) {
    const key = [r.day, r.provider, r.identity, r.model ?? "\u0001", r.kind, r.name].join("\u0000");
    const at = by.get(key);
    if (!at) by.set(key, { ...r, app: "" });
    else {
      at.requests += r.requests; at.toolCalls += r.toolCalls; at.toolErrors += r.toolErrors; at.inputTokens += r.inputTokens; at.outputTokens += r.outputTokens;
      at.cacheReadTokens += r.cacheReadTokens; at.cacheWriteTokens += r.cacheWriteTokens; at.estCostUsd += r.estCostUsd;
    }
  }
  return [...by.values()];
}

/** Turns shapes into daily rows, merged by key and sorted. */
export function attributeShapes(shapes: ToolShape[]): ToolsDailyRow[] {
  const out = new Map<string, ToolsDailyRow>();
  const add = (s: ToolShape, kind: string, name: string, part: Partial<ToolsDailyRow>): ToolsDailyRow => {
    const probe = { day: s.day, app: s.app, provider: s.provider, identity: s.identity, model: s.model, kind, name };
    const key = keyOf(probe);
    let r = out.get(key);
    if (!r) {
      r = { ...probe, requests: 0, toolCalls: 0, toolErrors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0 };
      out.set(key, r);
    }
    for (const [k, v] of Object.entries(part)) (r as unknown as Record<string, number>)[k]! += v as number;
    return r;
  };
  for (const s of shapes) {
    // A failed request counts no request, call or error (the rule of usageBySession). Its tokens and cost stay on `conversation`,
    // as in the existing usage rollup, so day totals equal GET /usage/models/daily.
    const requests = s.ok ? s.requests : 0;
    const calls = s.ok ? s.toolCalls ?? 0 : 0;
    const names = calls > 0 ? s.toolNames : [];
    const groupCost = s.costKnown + priceNullCostGroup({
      provider: s.provider, identity: s.identity, app: s.app, model: s.model, inputTokens: s.nullInput, outputTokens: s.nullOutput,
      cacheReadTokens: s.nullCacheRead, cacheWriteTokens: s.nullCacheWrite, requests: s.nullRequests,
    }).cost;
    const toolOutputCost = (output: number): number => (s.model ? estimateCost(s.provider, { model: s.model, inputTokens: 0, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 }) ?? 0 : 0);
    // The tool rows of this shape: [kind, name, calls, output tokens].
    const parts: Array<[string, string, number, number]> = [];
    if (calls > 0) {
      if (names.length > 0) {
        const shares = splitEvenly(s.outputTokens, names.length);
        names.forEach((name, i) => parts.push([classifyToolCall(name).kind, name, requests, shares[i]!]));
      } else {
        parts.push(["tool", UNNAMED_TOOL, requests * calls, s.outputTokens]);
      }
    }
    const listCost = parts.map(([, , , out]) => toolOutputCost(out));
    const listTotal = listCost.reduce((n, c) => n + c, 0);
    // The list price of the moved output can pass the stored group cost (a discount, a cached price). Scale the tool shares down,
    // so the cost over all rows of the shape equals the ledger cost.
    const scale = listTotal > groupCost && listTotal > 0 ? groupCost / listTotal : 1;
    let movedCost = 0;
    parts.forEach(([kind, name, callCount, out], i) => {
      const cost = listCost[i]! * scale;
      movedCost += cost;
      add(s, kind, name, { requests, toolCalls: callCount, outputTokens: out, estCostUsd: cost });
    });
    if (calls > 0 && names.length > 0) {
      const extra = requests * (calls - names.length);
      if (extra > 0) add(s, "tool", UNATTRIBUTED_TOOL, { toolCalls: extra });
    }
    if (s.ok && s.toolErrors > 0) add(s, "tool", UNATTRIBUTED_TOOL, { toolErrors: s.toolErrors });
    add(s, "conversation", "", {
      requests,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens - (parts.length > 0 ? s.outputTokens : 0),
      cacheReadTokens: s.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens,
      estCostUsd: Math.max(0, groupCost - movedCost),
    });
  }
  return [...out.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

/** The IANA zone of the daily tool rollup: `AIS_USAGE_DAY_ZONE`, else UTC. An unknown zone falls back to UTC. */
export function usageDayZoneFromEnv(env: Record<string, string | undefined>): string {
  const zone = env.AIS_USAGE_DAY_ZONE?.trim();
  if (!zone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return zone;
  } catch {
    console.warn("gateway: AIS_USAGE_DAY_ZONE is not an IANA zone, using UTC");
    return "UTC";
  }
}
