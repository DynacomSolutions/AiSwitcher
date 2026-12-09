import { createHash } from "node:crypto";
import {
  BreakdownSeriesError,
  bucketOf,
  GRAINS,
  MAX_SERIES_ROWS,
  normalizeBreakdownSeriesQuery,
  type BreakdownSeriesColumns,
  type BreakdownSeriesIdentity,
  type BreakdownSeriesQuery,
  type BreakdownSeriesResponse,
  type BreakdownSeriesTotals,
  type SeriesGrain,
} from "../cli/usage/breakdown-series.ts";
import { classifyToolCall } from "../cli/usage/breakdown.ts";
import type { ToolsDailyRow, ToolsDailyView, ToolsRevision } from "../gateway/types.ts";
import { addDays, dayInZone } from "../gateway/tools-rollup.ts";
import type { PoolMembership } from "../gateway/usage-view.ts";
import { GATEWAY_NO_ACCOUNT_NAME, NO_ACCOUNT_LEDGER_IDENTITY, TOOL_BY_PROVIDER } from "./gateway-usage.ts";

/**
 * The breakdown series from the gateway ledger: the same response shape as the transcript path
 * (`src/cli/usage/breakdown-series.ts`), built from the daily tool rollup that the gateway pod keeps
 * (`src/gateway/tools-rollup-pg.ts`). No host collector and no files. Every identity is `ready`: there is no `building` state.
 * A failed admin read is an error of the route, never a partial answer.
 *
 * ATTRIBUTION (an ESTIMATE, as everywhere in the breakdown). The ledger keeps one row per request with the exact number of tool
 * calls and the DISTINCT tool names, not one entry per call. Prompt tokens (input, cache read, cache write) stay on `conversation`.
 * Output tokens of a request with tool calls are split evenly over its distinct names. So per-name call counts are a LOWER BOUND,
 * while the tool-call total over all names is exact.
 */

export const LEDGER_ATTRIBUTION =
  "Prompt-side tokens (input, cache read, cache write) go to the conversation row. Output tokens of a request with tool calls split evenly over its distinct tool names. "
  + "The ledger stores distinct names per request, not one entry per call, so per-name call counts are a lower bound. The total of tool calls is exact.";
export const LEDGER_LABEL =
  "ESTIMATES from the gateway ledger. Attribution to tools is heuristic and cost is priced at chat list rates. Never real billed spend.";

const ledgerKey = (provider: string): string => TOOL_BY_PROVIDER[provider] ?? provider;
const identityName = (name: string): string => (name === NO_ACCOUNT_LEDGER_IDENTITY ? GATEWAY_NO_ACCOUNT_NAME : name);

const KNOWN_LEDGER_TOOLS = new Set<string>([
  "claude",
  "codex",
  "grok",
  "opencode",
  "gemini",
  "subq",
  "localllm",
  "basalt",
  "bedrock",
  ...Object.keys(TOOL_BY_PROVIDER),
  ...Object.values(TOOL_BY_PROVIDER),
]);

function parseToken(token: string, field: string, knownTools: ReadonlySet<string>): { tool?: string; name: string } {
  const value = token.normalize("NFC").trim();
  if (!value || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) throw new BreakdownSeriesError(400, `invalid ${field}`);
  const dot = value.indexOf(".");
  if (dot > 0) {
    const tool = value.slice(0, dot).toLowerCase();
    if (knownTools.has(tool)) {
      const name = value.slice(dot + 1);
      if (!name) throw new BreakdownSeriesError(400, `invalid ${field}`);
      return { tool: ledgerKey(tool), name };
    }
  }
  return { name: value };
}

export interface LedgerAccount {
  tool: string;
  identity: string;
  aliases?: string[];
}

export interface LedgerSeriesDeps {
  accounts?: readonly LedgerAccount[];
  /** Live pools by tool, to resolve a `pool` filter into its members. */
  pools?: ReadonlyMap<string, readonly PoolMembership[]>;
  /** Row cap override. */
  maxRows?: number;
  /** The zone of the console's own usage views (`usageBucketZone()`). A different rollup zone adds a note. */
  consoleZone?: string;
  /** Test seam: the current instant. */
  now?: Date;
}

/** Fingerprint of the rollup revision: changes when the rollup is rewritten. For the console event topic and the ETag. No row is read. */
export function ledgerRevisionKey(rev: ToolsRevision): string {
  return createHash("sha256").update(JSON.stringify([rev.zone, rev.rolledThrough, rev.toolDataFrom, rev.backfilled, rev.updatedAt])).digest("hex");
}

/** ETag of one answer: the rollup revision, the whole input query, the console zone and the pool membership that a `pool` filter used. */
export function ledgerEtag(rev: ToolsRevision, input: Partial<BreakdownSeriesQuery>, pools?: ReadonlyMap<string, readonly PoolMembership[]>, consoleZone?: string, accounts?: readonly LedgerAccount[]): string {
  const members = pools ? [...pools.entries()].sort(([a], [b]) => a.localeCompare(b)) : null;
  const parts: unknown[] = [ledgerRevisionKey(rev), input, members, consoleZone ?? null];
  if (accounts) parts.push(accounts);
  return `"${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)}"`;
}

/** Builds the series answer from the rollup view. Throws a 400 `BreakdownSeriesError` for a bad query. */
export function buildLedgerSeries(input: Partial<BreakdownSeriesQuery>, view: ToolsDailyView, deps: LedgerSeriesDeps = {}): BreakdownSeriesResponse {
  const query = normalizeBreakdownSeriesQuery(input, { allowAnyTool: true });
  const tool = query.tool;
  const maxRows = deps.maxRows ?? MAX_SERIES_ROWS;
  const group = new Set(query.group ?? ["identity", "name", "model"]);
  const { from, to } = query;
  const inRange = (day: string): boolean => (from === undefined || day >= from) && (to === undefined || day <= to);

  // Every account of the ledger, and the live pools that contain them.
  const accounts = new Map<string, LedgerAccount>(deps.accounts?.map((account) => [`${account.tool}.${account.identity}`, account]));
  for (const r of view.rows) if (!accounts.has(`${ledgerKey(r.provider)}.${identityName(r.identity)}`)) accounts.set(`${ledgerKey(r.provider)}.${identityName(r.identity)}`, { tool: ledgerKey(r.provider), identity: identityName(r.identity) });
  const knownTools = new Set<string>(KNOWN_LEDGER_TOOLS);
  for (const account of accounts.values()) knownTools.add(account.tool.toLowerCase());
  for (const toolName of deps.pools?.keys() ?? []) knownTools.add(toolName.toLowerCase());
  const allowed = new Set<string>();
  const hasSelection = query.identity.length > 0 || query.pool.length > 0;
  for (const token of query.identity) {
    const parsed = parseToken(token, "identity", knownTools);
    const found = [...accounts.entries()].filter(([, a]) => (!parsed.tool || a.tool === parsed.tool) && (a.identity === parsed.name || a.aliases?.includes(parsed.name)));
    if (found.length === 0) throw new BreakdownSeriesError(400, `unknown identity: ${token}`);
    for (const [id] of found) allowed.add(id);
  }
  const poolsUsed: string[] = [];
  for (const token of query.pool) {
    const parsed = parseToken(token, "pool", knownTools);
    const matches = [...(deps.pools ?? new Map<string, readonly PoolMembership[]>()).entries()]
      .filter(([toolName]) => !parsed.tool || toolName === parsed.tool)
      .flatMap(([toolName, list]) => list.filter((p) => p.name === parsed.name).map((p) => ({ toolName, pool: p })));
    if (matches.length === 0) throw new BreakdownSeriesError(400, `unknown pool: ${token}`);
    for (const { toolName, pool } of matches) {
      poolsUsed.push(`${toolName}.${pool.name}`);
      for (const member of pool.members) allowed.add(`${toolName}.${member}`);
    }
  }

  const rows: Array<ToolsDailyRow & { id: string }> = [];
  for (const r of view.rows) {
    const id = `${ledgerKey(r.provider)}.${identityName(r.identity)}`;
    if (tool && ledgerKey(r.provider) !== ledgerKey(tool)) continue;
    if (hasSelection && !allowed.has(id)) continue;
    if (!inRange(r.day)) continue;
    rows.push({ ...r, id });
  }

  const identityIds = [...new Set(rows.map((r) => r.id))].sort();
  // With a filter, an account with no row in range still appears (ready, nothing to show).
  if (hasSelection) for (const id of allowed) if (accounts.has(id) && !identityIds.includes(id)) identityIds.push(id);
  identityIds.sort();
  const identities: BreakdownSeriesIdentity[] = identityIds.map((id) => {
    const a = accounts.get(id)!;
    return { id, tool: a.tool as BreakdownSeriesIdentity["tool"], identity: a.identity, kind: "identity", state: "ready" };
  });
  const identityAt = new Map(identityIds.map((id, i) => [id, i]));

  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  const kindAt = new Map(kinds.map((k, i) => [k, i]));
  const models = [...new Set(rows.map((r) => r.model ?? "unknown"))].sort();
  const modelAt = new Map(models.map((m, i) => [m, i]));
  const foldName = (r: ToolsDailyRow): string => (r.kind === "conversation" ? "conversation" : r.kind === "mcp" && !query.detail ? classifyToolCall(r.name).name : r.name);

  const assemble = (grain: SeriesGrain) => {
    const days = [...new Set(rows.map((r) => bucketOf(r.day, grain)))].sort();
    const dayAt = new Map(days.map((d, i) => [d, i]));
    const names: string[] = [];
    const nameAt = new Map<string, number>();
    const nameIndex = (name: string): number => {
      let at = nameAt.get(name);
      if (at === undefined) { at = names.length; names.push(name); nameAt.set(name, at); }
      return at;
    };
    const rowAt = new Map<string, number>();
    const col: Required<BreakdownSeriesColumns> = { day: [], kind: [], identity: [], name: [], model: [], calls: [], input: [], output: [], cacheRead: [], cacheWrite: [], costUsd: [] };
    const totals: BreakdownSeriesTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    for (const r of rows) {
      const day = dayAt.get(bucketOf(r.day, grain))!;
      const kind = kindAt.get(r.kind)!;
      const name = group.has("name") ? nameIndex(foldName(r)) : 0;
      const model = group.has("model") ? modelAt.get(r.model ?? "unknown")! : 0;
      const identity = group.has("identity") ? identityAt.get(r.id)! : 0;
      // Calls: tool rows carry their tool calls; the conversation row carries the requests (model turns), as the transcript path does.
      const calls = r.kind === "conversation" ? r.requests : r.toolCalls;
      totals.calls += calls; totals.input += r.inputTokens; totals.output += r.outputTokens;
      totals.cacheRead += r.cacheReadTokens; totals.cacheWrite += r.cacheWriteTokens; totals.costUsd += r.estCostUsd;
      const key = `${day},${identity},${kind},${name},${model}`;
      const at = rowAt.get(key);
      if (at === undefined) {
        rowAt.set(key, col.day.length);
        col.day.push(day); col.kind.push(kind); col.identity.push(identity); col.name.push(name); col.model.push(model);
        col.calls.push(calls); col.input.push(r.inputTokens); col.output.push(r.outputTokens);
        col.cacheRead.push(r.cacheReadTokens); col.cacheWrite.push(r.cacheWriteTokens); col.costUsd.push(r.estCostUsd);
      } else {
        col.calls[at]! += calls; col.input[at]! += r.inputTokens; col.output[at]! += r.outputTokens;
        col.cacheRead[at]! += r.cacheReadTokens; col.cacheWrite[at]! += r.cacheWriteTokens; col.costUsd[at]! += r.estCostUsd;
      }
    }
    return { days, names, col, totals };
  };

  let grain: SeriesGrain = "day";
  let built = assemble(grain);
  for (const next of GRAINS.slice(1)) {
    if (built.col.day.length <= maxRows) break;
    grain = next;
    built = assemble(grain);
  }
  let truncated = view.truncated;
  if (built.col.day.length > maxRows) {
    truncated = true;
    const c = built.col;
    const order = c.costUsd.map((_, i) => i).sort((a, b) => c.costUsd[b]! - c.costUsd[a]! || c.calls[b]! - c.calls[a]! || a - b).slice(0, maxRows).sort((a, b) => a - b);
    const pick = (column: number[]): number[] => order.map((i) => column[i]!);
    built = { ...built, col: { day: pick(c.day), kind: pick(c.kind), identity: pick(c.identity), name: pick(c.name), model: pick(c.model), calls: pick(c.calls), input: pick(c.input), output: pick(c.output), cacheRead: pick(c.cacheRead), cacheWrite: pick(c.cacheWrite), costUsd: pick(c.costUsd) } };
  }
  const { days, names, col, totals } = built;
  const columns: BreakdownSeriesColumns = {
    day: col.day,
    kind: col.kind,
    ...(group.has("identity") ? { identity: col.identity } : {}),
    ...(group.has("name") ? { name: col.name } : {}),
    ...(group.has("model") ? { model: col.model } : {}),
    calls: col.calls, input: col.input, output: col.output, cacheRead: col.cacheRead, cacheWrite: col.cacheWrite, costUsd: col.costUsd,
  };
  const today = dayInZone(deps.now ?? new Date(), view.zone);
  // `rolledThrough` is the first day not yet rolled up: the answer is complete once it passes today in the rollup zone.
  const complete = view.rolledThrough > today;
  const notes = [
    ...(complete ? [] : [`The gateway rollup is still catching up: it is rolled through ${addDays(view.rolledThrough, -1)}, so newer days are missing or partial.`]),
    ...(deps.consoleZone !== undefined && deps.consoleZone !== view.zone ? [`Gateway days are cut in ${view.zone}. They can differ by one day from the console zone (${deps.consoleZone}).`] : []),
    ...(view.truncatedBefore ? [`The rollup had more rows than one read returns: days before ${view.truncatedBefore} are missing. Narrow the range.`] : []),
    "Days before the first day with tool data count under kind conversation only. Per-name call counts are a lower bound.",
    ...(poolsUsed.length > 0 ? ["A pool filter selects the ledger rows of its member accounts."] : []),
  ];
  return {
    estimate: true,
    source: "gateway-ledger",
    toolDataFrom: view.toolDataFrom,
    label: LEDGER_LABEL,
    attribution: LEDGER_ATTRIBUTION,
    zone: view.zone,
    range: { from: from ?? null, to: to ?? null },
    identities,
    days,
    kinds,
    names: group.has("name") ? names : [],
    models: group.has("model") ? models : [],
    columns,
    rows: col.day.length,
    totals,
    grain,
    truncated,
    complete,
    notes,
  };
}
