import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isRetired } from "../../identities/retired.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG } from "../../identities/tool-configs.ts";
import { loadAll } from "../identities/resolve-tool.ts";
import { classifyToolCall } from "./breakdown.ts";
import {
  breakdownRollupPath,
  breakdownRollupRev,
  hasRollupReader,
  readBreakdownRollup,
  type BreakdownRollup,
  type RollupTool,
} from "./breakdown-daily.ts";
import { breakdownRollupRoot, requestBreakdownRollup } from "./breakdown-rollup-requests.ts";

/**
 * Reader of the daily breakdown rollups. A request reads rollup files only: it never scans transcripts, never
 * parses one. A missing rollup answers `building` and leaves one coalesced marker for the collector.
 * Every figure is an ESTIMATE (see `breakdown.ts`: per-call attribution is heuristic, priced at chat list rates).
 */

export class BreakdownSeriesError extends Error {
  constructor(readonly status: 400, message: string) {
    super(message);
  }
}

export const BREAKDOWN_SERIES_LABEL =
  "ESTIMATES from local session logs. Per-call attribution is heuristic and cost is priced at chat list rates. Never real billed spend.";
export const BREAKDOWN_SERIES_ATTRIBUTION =
  "Prompt-side tokens (input, cache read, cache write) go to the conversation row. Output tokens split evenly across the tool calls of the same model turn.";

export type SeriesState = "ready" | "building" | "missing";
export type SeriesDimension = "identity" | "name" | "model";
const DIMENSIONS: readonly SeriesDimension[] = ["identity", "name", "model"];

export interface BreakdownSeriesQuery {
  /** `<tool-or-provider>.<name>` or a bare name. Repeated or comma separated at the route. */
  identity: string[];
  /** `<tool-or-provider>.<name>` or a bare name of a swap pool. A pool selects all its members. */
  pool: string[];
  tool?: string;
  /** Inclusive `YYYY-MM-DD`. Absent means no bound. */
  from?: string;
  to?: string;
  /** Show MCP tool rows instead of one row per MCP server. */
  detail?: boolean;
  /** Dimensions to keep besides day and kind. Default: all three. */
  group?: SeriesDimension[];
}

export interface BreakdownSeriesIdentity {
  /** `<tool>.<name>` */
  id: string;
  tool: string;
  identity: string;
  state: SeriesState;
  generatedAt?: string;
  filesRead?: number;
  retired?: true;
  /** Models with tokens and no list price; their tokens are excluded from the cost. */
  unpricedModels?: string[];
}

export interface BreakdownSeriesTotals {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** ESTIMATED USD at chat list rates. */
  costUsd: number;
}

export interface BreakdownSeriesColumns {
  /** Index into `days`; -1 is an undated event (all-time answers only). */
  day: number[];
  kind: number[];
  /** Present when `group` keeps `identity`: index into `identities`. */
  identity?: number[];
  /** Present when `group` keeps `name`: index into `names`. */
  name?: number[];
  /** Present when `group` keeps `model`: index into `models`. */
  model?: number[];
  calls: number[];
  input: number[];
  output: number[];
  cacheRead: number[];
  cacheWrite: number[];
  costUsd: number[];
}

export interface BreakdownSeriesResponse {
  /** Always true: every figure is an estimate. */
  estimate: true;
  label: string;
  attribution: string;
  generatedAt?: string;
  /** The IANA zone the day keys were cut in. */
  zone?: string;
  range: { from: string | null; to: string | null };
  identities: BreakdownSeriesIdentity[];
  days: string[];
  kinds: string[];
  names: string[];
  models: string[];
  columns: BreakdownSeriesColumns;
  rows: number;
  totals: BreakdownSeriesTotals;
  /** True when every listed identity is `ready`. */
  complete: boolean;
}

export interface BreakdownSeriesDeps {
  /** Rollup directory; defaults to `~/.ais/cache/usage/breakdown-daily`. */
  root?: string;
  /** Test seam: the registries of the tools that have a reader. */
  registries?: () => Promise<Array<{ tool: ToolConfig["toolName"]; identities: Identity[] }>>;
  /** Called once per identity whose rollup is missing. Defaults to writing the collector marker. */
  requestBuild?: (tool: string, identity: string) => void;
}

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/u;
const TOOL_BY_PROVIDER: Record<string, RollupTool> = { anthropic: "claude", openai: "codex" };

function toolOf(prefix: string): RollupTool | undefined {
  const lower = prefix.toLowerCase();
  if (hasRollupReader(lower)) return lower;
  return TOOL_BY_PROVIDER[lower];
}

/** `claude.alice` -> {tool, name}; a bare `alice` -> {name}. A dotted bare name still works when its prefix names no tool. */
function parseToken(token: string, field: string): { tool?: RollupTool; name: string } {
  const value = token.normalize("NFC").trim();
  if (!value || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) throw new BreakdownSeriesError(400, `invalid ${field}`);
  const dot = value.indexOf(".");
  if (dot > 0) {
    const tool = toolOf(value.slice(0, dot));
    if (tool) {
      const name = value.slice(dot + 1);
      if (!name) throw new BreakdownSeriesError(400, `invalid ${field}`);
      return { tool, name };
    }
  }
  return { name: value };
}

/** Validates and normalises the query. Throws a 400 error for a malformed field. */
export function normalizeBreakdownSeriesQuery(input: Partial<BreakdownSeriesQuery>): BreakdownSeriesQuery {
  const tool = input.tool?.normalize("NFC").trim().toLowerCase();
  if (tool !== undefined && tool !== "" && !hasRollupReader(tool)) throw new BreakdownSeriesError(400, `invalid tool: ${tool}`);
  for (const [field, value] of [["from", input.from], ["to", input.to]] as const) {
    if (value !== undefined && (!DAY_KEY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)))) {
      throw new BreakdownSeriesError(400, `${field} must be YYYY-MM-DD`);
    }
  }
  if (input.from && input.to && input.from > input.to) throw new BreakdownSeriesError(400, "from is after to");
  const group = input.group ?? [...DIMENSIONS];
  if (!group.every((dimension) => DIMENSIONS.includes(dimension))) throw new BreakdownSeriesError(400, "invalid group");
  return {
    identity: [...new Set((input.identity ?? []).map((value) => value.trim()).filter(Boolean))].sort(),
    pool: [...new Set((input.pool ?? []).map((value) => value.trim()).filter(Boolean))].sort(),
    ...(tool ? { tool } : {}),
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
    ...(input.detail ? { detail: true } : {}),
    group: DIMENSIONS.filter((dimension) => group.includes(dimension)),
  };
}

/* ------------------------------ selection -------------------------------- */

interface Selected {
  tool: RollupTool;
  identity: Identity;
  /** Picked by the "every identity" default, not by name: a retired one only counts when it has a rollup. */
  implicit?: true;
}

async function defaultRegistries(): Promise<Array<{ tool: ToolConfig["toolName"]; identities: Identity[] }>> {
  const loaded = await loadAll([CLAUDE_CONFIG, CODEX_CONFIG]);
  return loaded.map(({ cfg, file }) => ({ tool: cfg.toolName, identities: file.identities }));
}

const matches = (identity: Identity, name: string): boolean => identity.name === name || (identity.aliases ?? []).includes(name);

async function select(query: BreakdownSeriesQuery, deps: BreakdownSeriesDeps): Promise<Selected[]> {
  const registries = (await (deps.registries ?? defaultRegistries)())
    .filter((registry): registry is { tool: RollupTool; identities: Identity[] } => hasRollupReader(registry.tool))
    .filter((registry) => !query.tool || registry.tool === query.tool);
  const accounts = (registry: { identities: Identity[] }) => registry.identities.filter((identity) => !identity.swapPool);
  const chosen = new Map<string, Selected>();
  const add = (tool: RollupTool, identity: Identity) => { chosen.set(`${tool}\u0000${identity.name}`, { tool, identity }); };

  if (query.identity.length === 0 && query.pool.length === 0) {
    for (const registry of registries) for (const identity of accounts(registry)) chosen.set(`${registry.tool}\u0000${identity.name}`, { tool: registry.tool, identity, implicit: true });
  }
  for (const token of query.identity) {
    const parsed = parseToken(token, "identity");
    const found = registries.filter((registry) => !parsed.tool || registry.tool === parsed.tool)
      .flatMap((registry) => accounts(registry).filter((identity) => matches(identity, parsed.name)).map((identity) => ({ tool: registry.tool, identity })));
    if (found.length === 0) throw new BreakdownSeriesError(400, `unknown identity: ${token}`);
    for (const item of found) add(item.tool, item.identity);
  }
  for (const token of query.pool) {
    const parsed = parseToken(token, "pool");
    const pools = registries.filter((registry) => !parsed.tool || registry.tool === parsed.tool)
      .flatMap((registry) => registry.identities.filter((identity) => identity.swapPool && matches(identity, parsed.name)).map((pool) => ({ registry, pool })));
    if (pools.length === 0) throw new BreakdownSeriesError(400, `unknown pool: ${token}`);
    for (const { registry, pool } of pools) {
      for (const member of pool.swapPool!.accounts) {
        const identity = accounts(registry).find((candidate) => candidate.name === member);
        if (identity) add(registry.tool, identity);
      }
    }
  }
  return [...chosen.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.identity.name.localeCompare(b.identity.name));
}

/* ------------------------------- the read -------------------------------- */

interface Resolved {
  selected: Selected;
  id: string;
  path: string;
  rev: string | undefined;
}

function resolve(selected: Selected, root: string): Resolved {
  const path = breakdownRollupPath(root, selected.tool, selected.identity.name, selected.identity.configDir);
  return { selected, id: `${selected.tool}.${selected.identity.name}`, path, rev: breakdownRollupRev(path) };
}

function etagOf(root: string, query: BreakdownSeriesQuery, resolved: Resolved[]): string {
  const hash = createHash("sha256").update(JSON.stringify([root, query]));
  for (const item of resolved) hash.update(`\0${item.id}\0${item.rev ?? "none"}\0${isRetired(item.selected.identity) ? "r" : "a"}`);
  return `"${hash.digest("hex").slice(0, 32)}"`;
}

export interface BreakdownSeriesRead {
  etag: string;
  /** Undefined when `ifNoneMatch` equals `etag`: the caller answers 304. */
  body?: BreakdownSeriesResponse;
}

let lastBuilt: { etag: string; body: BreakdownSeriesResponse } | undefined;

/** Reads the rollups of the selected identities. `ifNoneMatch` skips the build when nothing changed. */
export async function readBreakdownSeries(
  input: Partial<BreakdownSeriesQuery>,
  deps: BreakdownSeriesDeps = {},
  ifNoneMatch?: string,
): Promise<BreakdownSeriesRead> {
  const query = normalizeBreakdownSeriesQuery(input);
  const root = deps.root ?? breakdownRollupRoot();
  const selected = await select(query, deps);
  const resolved = selected.map((item) => resolve(item, root)).filter((item) => !(item.selected.implicit && isRetired(item.selected.identity) && item.rev === undefined));
  const etag = etagOf(root, query, resolved);
  if (ifNoneMatch !== undefined && ifNoneMatch.split(",").some((candidate) => candidate.trim().replace(/^W\//u, "") === etag)) return { etag };
  if (lastBuilt?.etag === etag) return { etag, body: lastBuilt.body };
  const body = build(query, resolved, deps);
  lastBuilt = { etag, body };
  return { etag, body };
}

/** For tests. */
export function clearBreakdownSeriesCache(): void {
  lastBuilt = undefined;
}

function build(query: BreakdownSeriesQuery, resolved: Resolved[], deps: BreakdownSeriesDeps): BreakdownSeriesResponse {
  const requestBuild = deps.requestBuild ?? ((tool: string, identity: string) => { try { requestBreakdownRollup(tool, identity, deps.root); } catch { /* the collector refreshes every identity on its tick anyway */ } });
  const identities: BreakdownSeriesIdentity[] = [];
  const loaded: Array<{ index: number; rollup: BreakdownRollup }> = [];
  for (const item of resolved) {
    const base = { id: item.id, tool: item.selected.tool, identity: item.selected.identity.name };
    const read = item.rev === undefined ? undefined : readBreakdownRollup(item.path);
    if (!read) {
      const retired = isRetired(item.selected.identity);
      // A retired identity has no collector refresh: without a rollup it can never become ready.
      if (!retired) requestBuild(item.selected.tool, item.selected.identity.name);
      identities.push({ ...base, state: retired ? "missing" : "building", ...(retired ? { retired: true as const } : {}) });
      continue;
    }
    const { rollup } = read;
    identities.push({
      ...base,
      state: "ready",
      generatedAt: rollup.generatedAt,
      filesRead: rollup.filesRead,
      ...(isRetired(item.selected.identity) ? { retired: true as const } : {}),
      ...(rollup.unpricedModels.length > 0 ? { unpricedModels: rollup.unpricedModels } : {}),
    });
    loaded.push({ index: identities.length - 1, rollup });
  }

  const group = new Set(query.group ?? DIMENSIONS);
  const bounded = query.from !== undefined || query.to !== undefined;
  const inRange = (day: string): boolean => (query.from === undefined || day >= query.from) && (query.to === undefined || day <= query.to);

  // Global dictionaries over the rows that survive the range.
  const dayList = new Set<string>();
  const kindList = new Set<string>();
  const nameList = new Set<string>();
  const modelList = new Set<string>();
  const foldName = (kind: string, name: string): string => (kind === "mcp" && !query.detail ? classifyToolCall(name).name : name);
  for (const { rollup } of loaded) {
    for (const day of rollup.dict.days) if (inRange(day)) dayList.add(day);
    rollup.dict.kinds.forEach((kind) => kindList.add(kind));
    rollup.dict.names.forEach((name) => nameList.add(name));
    rollup.dict.models.forEach((model) => modelList.add(model));
  }
  const days = [...dayList].sort();
  const kinds = [...kindList].sort();
  // Folding happens per (kind, name) pair, so the name dictionary is built from the folded pairs seen in the rows below.
  const models = [...modelList].sort();
  const dayAt = new Map(days.map((day, i) => [day, i]));
  const kindAt = new Map(kinds.map((kind, i) => [kind, i]));
  const modelAt = new Map(models.map((model, i) => [model, i]));
  const names: string[] = [];
  const nameAt = new Map<string, number>();
  const nameIndex = (name: string): number => {
    let at = nameAt.get(name);
    if (at === undefined) { at = names.length; names.push(name); nameAt.set(name, at); }
    return at;
  };

  const rowAt = new Map<number, number>();
  const col: Required<BreakdownSeriesColumns> = {
    day: [], kind: [], identity: [], name: [], model: [], calls: [], input: [], output: [], cacheRead: [], cacheWrite: [], costUsd: [],
  };
  const totals: BreakdownSeriesTotals = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const idCount = identities.length;
  const kindCount = kinds.length;
  const modelCount = models.length;
  // Stride for names is the largest possible folded dictionary: names seen so far can grow, so the key uses a wide fixed stride.
  const NAME_STRIDE = 1 << 20;

  for (const { index, rollup } of loaded) {
    const dayMap = rollup.dict.days.map((day) => (inRange(day) ? dayAt.get(day)! : -2));
    const kindMap = rollup.dict.kinds.map((kind) => kindAt.get(kind)!);
    const modelMap = rollup.dict.models.map((model) => modelAt.get(model)!);
    const c = rollup.cols;
    for (let i = 0; i < c.day.length; i++) {
      const sourceDay = c.day[i]!;
      if (sourceDay === -1 ? bounded : dayMap[sourceDay] === -2) continue;
      const day = sourceDay === -1 ? -1 : dayMap[sourceDay]!;
      const kind = kindMap[c.kind[i]!]!;
      const rawName = rollup.dict.names[c.name[i]!]!;
      const name = group.has("name") ? nameIndex(foldName(rollup.dict.kinds[c.kind[i]!]!, rawName)) : 0;
      const model = group.has("model") ? modelMap[c.model[i]!]! : 0;
      const identity = group.has("identity") ? index : 0;
      const key = ((((day + 1) * idCount + identity) * kindCount + kind) * NAME_STRIDE + name) * modelCount + model;
      const calls = c.calls[i]!, input = c.input[i]!, output = c.output[i]!, cacheRead = c.cacheRead[i]!, cacheWrite = c.cacheWrite[i]!, cost = c.cost[i]!;
      totals.calls += calls; totals.input += input; totals.output += output;
      totals.cacheRead += cacheRead; totals.cacheWrite += cacheWrite; totals.costUsd += cost;
      const at = rowAt.get(key);
      if (at === undefined) {
        rowAt.set(key, col.day.length);
        col.day.push(day); col.kind.push(kind); col.identity.push(identity); col.name.push(name); col.model.push(model);
        col.calls.push(calls); col.input.push(input); col.output.push(output);
        col.cacheRead.push(cacheRead); col.cacheWrite.push(cacheWrite); col.costUsd.push(cost);
      } else {
        col.calls[at]! += calls; col.input[at]! += input; col.output[at]! += output;
        col.cacheRead[at]! += cacheRead; col.cacheWrite[at]! += cacheWrite; col.costUsd[at]! += cost;
      }
    }
  }

  const columns: BreakdownSeriesColumns = {
    day: col.day,
    kind: col.kind,
    ...(group.has("identity") ? { identity: col.identity } : {}),
    ...(group.has("name") ? { name: col.name } : {}),
    ...(group.has("model") ? { model: col.model } : {}),
    calls: col.calls, input: col.input, output: col.output, cacheRead: col.cacheRead, cacheWrite: col.cacheWrite, costUsd: col.costUsd,
  };
  const newest = loaded.map(({ rollup }) => rollup.generatedAt).sort().at(-1);
  const zones = [...new Set(loaded.map(({ rollup }) => rollup.zone))];
  return {
    estimate: true,
    label: BREAKDOWN_SERIES_LABEL,
    attribution: BREAKDOWN_SERIES_ATTRIBUTION,
    ...(newest ? { generatedAt: newest } : {}),
    ...(zones.length === 1 ? { zone: zones[0]! } : {}),
    range: { from: query.from ?? null, to: query.to ?? null },
    identities,
    days,
    kinds,
    names: group.has("name") ? names : [],
    models: group.has("model") ? models : [],
    columns,
    rows: col.day.length,
    totals,
    complete: identities.every((item) => item.state === "ready"),
  };
}

/* ---------------------------- change revision ---------------------------- */

/** A cheap fingerprint of every rollup file (names, sizes, times) for the console event topic. */
export function breakdownSeriesRevision(root: string = breakdownRollupRoot()): { revision: string; files: number } {
  let names: string[] = [];
  try { names = readdirSync(root).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)).sort(); } catch { /* no rollups yet */ }
  const hash = createHash("sha256");
  for (const name of names) hash.update(`${name}\0${breakdownRollupRev(join(root, name)) ?? "gone"}\n`);
  return { revision: hash.digest("hex"), files: names.length };
}
