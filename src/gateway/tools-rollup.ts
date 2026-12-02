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
  requests: number;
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
    const calls = s.toolCalls ?? 0;
    const names = calls > 0 ? s.toolNames : [];
    const groupCost = s.costKnown + priceNullCostGroup({
      provider: s.provider, identity: s.identity, app: s.app, model: s.model, inputTokens: s.nullInput, outputTokens: s.nullOutput,
      cacheReadTokens: s.nullCacheRead, cacheWriteTokens: s.nullCacheWrite, requests: s.nullRequests,
    }).cost;
    const toolOutputCost = (output: number): number => (s.model ? estimateCost(s.provider, { model: s.model, inputTokens: 0, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 }) ?? 0 : 0);
    let movedOutput = 0;
    let movedCost = 0;
    if (calls > 0) {
      if (names.length > 0) {
        const shares = splitEvenly(s.outputTokens, names.length);
        names.forEach((name, i) => {
          const cost = toolOutputCost(shares[i]!);
          add(s, classifyToolCall(name).kind, name, { requests: s.requests, toolCalls: s.requests, outputTokens: shares[i]!, estCostUsd: cost });
          movedCost += cost;
        });
        movedOutput = s.outputTokens;
        const extra = s.requests * (calls - names.length);
        if (extra > 0) add(s, "tool", UNATTRIBUTED_TOOL, { toolCalls: extra });
      } else {
        const cost = toolOutputCost(s.outputTokens);
        add(s, "tool", UNNAMED_TOOL, { requests: s.requests, toolCalls: s.requests * calls, outputTokens: s.outputTokens, estCostUsd: cost });
        movedOutput = s.outputTokens;
        movedCost = cost;
      }
    }
    if (s.toolErrors > 0) add(s, "tool", UNATTRIBUTED_TOOL, { toolErrors: s.toolErrors });
    add(s, "conversation", "", {
      requests: s.requests,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens - movedOutput,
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
