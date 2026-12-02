import { isRetired } from "../../identities/retired.ts";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import "../../identities/model-price-source.ts";
import { reportableModelOrLabel } from "../../shared/model-id.ts";
import { estimateChatModelTokenCost } from "../../identities/model-pricing.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";
import { listRecentFiles, type LocalEstimateDeps } from "../../shared/local-spend.ts";
import type { ParsedArgs } from "../args.ts";
import { bold, dim, yellow } from "../colors.ts";
import { runBatched } from "../limits/collect.ts";
import { borderRow, padRow } from "../table.ts";
import { formatCost, formatNumber } from "./report.ts";
import { collectTargets, type UsageTarget } from "./run.ts";
import {
  breakdownProjectionCachePath,
  readBreakdownProjectionCache,
  sourceFingerprint,
  writeBreakdownProjectionCache,
} from "./breakdown-projection-cache.ts";

/**
 * Per-identity breakdown of WHAT consumed tokens and estimated cost: built-in
 * tool calls, MCP servers (with per-tool detail), code edits, web tools, and
 * the model turns that carried no tool call at all, aggregated from the same
 * local session logs the usage pipeline reads.
 *
 * THE ATTRIBUTION RULE (one convention, applied to every supported tool):
 *
 *   1. Input, cache-read and cache-write tokens price the PROMPT CONTEXT of a
 *      model turn, not any specific tool, so they always land on the
 *      "conversation" row and never on tool rows.
 *   2. Output tokens are the turn's generation, so they are split EVENLY
 *      across the tool calls that same turn contains (remainder tokens go to
 *      the earlier calls): for Claude, across the message's tool_use blocks;
 *      for Codex, across the response items of the current turn. A turn with
 *      no tool calls keeps its output on the "conversation" row.
 *   3. callCount counts real tool_use blocks / call items only.
 *
 * This is inherently heuristic: the logs record usage per MODEL TURN and tool
 * calls per turn, never per call. Every number shown is an ESTIMATE priced at
 * chat list rates (identities/model-pricing.ts, models.dev catalogue), never
 * real billed spend, same hard convention as `ais usage`'s EST. COST.
 *
 * Only Claude and Codex have readers: their logs carry both per-turn token
 * usage and tool-call names. The other tools' local stores either have no
 * token data at all (grok) or only session/message totals with no per-call
 * signal (see UNAVAILABLE_REASONS): they degrade to an explicit
 * "unavailable" result, never fabricated rows.
 */

export type BreakdownKind = "tool" | "mcp" | "edit" | "web" | "conversation" | "other";

export interface BreakdownCategory {
  kind: BreakdownKind;
  name: string;
  /** MCP server name when kind is "mcp" (e.g. "chrome-devtools"). */
  server?: string;
  callCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  /** ISO timestamp of the most recent attributed event; null when never seen. */
  lastUsedAt: string | null;
  /** MCP only: per-tool rows inside the server, cost-desc. */
  tools?: BreakdownCategory[];
}

export interface BreakdownProject {
  /** Git working-tree root (dir holding .git) containing the session cwd; the raw cwd when no .git was found; "" when the session recorded no cwd. */
  path: string;
  /** "owner/name" parsed from the origin remote (any host; https, ssh scp-like git@host:owner/name(.git), ssh://). Absent when no parsable origin. */
  repo?: string;
  /** owner part of repo (org or user). */
  org?: string;
  /** remote host, e.g. example.com. */
  host?: string;
  /** "git" = .git found; "plain" = path exists, no .git; "missing" = path not on this host (sessions synced from another machine); "unknown" = session had no cwd. */
  source: "git" | "plain" | "missing" | "unknown";
  /** Set when repo/org were inferred for a missing folder from a uniquely
   * matching repo name seen in the same collection run. */
  inferred?: true;
  /** Usage events (model turns) attributed. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Priced per model like categories; unpriced models are excluded. */
  estCostUsd: number;
  lastUsedAt: string | null;
}

export type ResolvedProject = Pick<BreakdownProject, "path" | "repo" | "org" | "host" | "source">;

export interface BreakdownResult {
  identity: string;
  /** True for a retired identity: history is still reported, from local logs. */
  retired?: true;
  tool: ToolConfig["toolName"];
  windowDays: number;
  generatedAt: string;
  filesRead: number;
  /** Sorted estCostUsd-desc. Empty when the identity has no in-window logs. */
  categories: BreakdownCategory[];
  /** Per project/repo/org, estCostUsd-desc. Each usage event's FULL tokens go
   * to the project of the session's cwd (no tool split). Present for
   * claude/codex results, absent for unavailable tools. */
  projects?: BreakdownProject[];
  /** Set when the tool's local logs cannot support a per-call breakdown. */
  unavailable?: string;
  /** A source failed while streaming after discovery. Partial totals are not cacheable. */
  sourceError?: "source-error";
  /** Non-fatal notes (models with tokens but no list price, and so on). */
  notes?: string[];
}

export interface BreakdownDeps extends LocalEstimateDeps {
  /** Streams one file line by line. Defaults to streaming the real file;
   * injected by tests so collector suites never touch the real home. */
  readLines?: (path: string) => AsyncIterable<string>;
  /** Test seam for isolated persistent projection-cache fixtures. */
  projectionCacheDir?: string;
  /** Test seam for deterministic source fingerprints. */
  sourceFingerprint?: (path: string) => string;
  /** Counts actual transcript opens in cache regression tests. */
  onSourceFileRead?: (path: string) => void;
  now?: () => Date;
  /** Test seam: maps a session cwd to its project. Defaults to a pure
   * file-read resolver (no git subprocess), memoised per collection run. */
  resolveProject?: (cwd: string) => ResolvedProject;
}

export const DEFAULT_BREAKDOWN_DAYS = 30;
export const MIN_BREAKDOWN_DAYS = 1;
export const MAX_BREAKDOWN_DAYS = 365;

function isMissingPath(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

function listingDeps(deps: BreakdownDeps, sourceFailure: { value: boolean }, root: string): BreakdownDeps {
  return {
    ...deps,
    readdir(path) {
      try {
        return deps.readdir ? deps.readdir(path) : readdirSync(path, { encoding: "utf8" });
      } catch (error) {
        if (!isMissingPath(error) || path !== root) sourceFailure.value = true;
        throw error;
      }
    },
    isDirectory(path) {
      try {
        return deps.isDirectory ? deps.isDirectory(path) : statSync(path).isDirectory();
      } catch (error) {
        if (!isMissingPath(error) || path !== root) sourceFailure.value = true;
        throw error;
      }
    },
    mtimeMs(path) {
      try {
        return deps.mtimeMs ? deps.mtimeMs(path) : statSync(path).mtimeMs;
      } catch (error) {
        if (!isMissingPath(error) || path !== root) sourceFailure.value = true;
        throw error;
      }
    },
  };
}

export function clampBreakdownDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_BREAKDOWN_DAYS;
  const floored = Math.floor(days);
  // 0/negative means "no real window given": fall back to the default rather
  // than silently shrinking to a one-day lookback.
  if (floored < MIN_BREAKDOWN_DAYS) return DEFAULT_BREAKDOWN_DAYS;
  return Math.min(MAX_BREAKDOWN_DAYS, floored);
}

/* ------------------------------- naming ---------------------------------- */

/** Built-in tools that write or patch files: grouped as "code edits" in the
 * summary views while each still appears individually in detail lists.
 * Covers both Claude's and Codex's edit tool spellings. */
const EDIT_TOOL_NAMES = new Set([
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
  "ApplyPatch",
  "apply_patch",
  "str_replace_editor",
  "str_replace_based_edit_tool",
]);

const WEB_TOOL_NAMES = new Set(["WebFetch", "WebSearch", "web_search", "fetch", "url_fetch"]);

export interface ClassifiedCall {
  kind: Exclude<BreakdownKind, "other" | "conversation">;
  /** Rollup name: the call name itself, or "mcp:<server>" for MCP calls. */
  name: string;
  server?: string;
  /** Full original call name (=== name for non-MCP calls). */
  detail: string;
}

/** mcp__<server>__<tool> -> kind "mcp", server rollup "mcp:<server>", detail
 * keeps the full original name so per-tool rows stay greppable. */
export function classifyToolCall(rawName: string): ClassifiedCall {
  const parts = rawName.split("__");
  if (parts[0] === "mcp" && parts.length >= 3) {
    const server = parts[1]!;
    return { kind: "mcp", name: `mcp:${server}`, server, detail: rawName };
  }
  if (EDIT_TOOL_NAMES.has(rawName)) return { kind: "edit", name: rawName, detail: rawName };
  if (WEB_TOOL_NAMES.has(rawName)) return { kind: "web", name: rawName, detail: rawName };
  return { kind: "tool", name: rawName, detail: rawName };
}

/* ------------------------- project resolution ----------------------------- */

export interface ParsedRemote {
  host: string;
  repo: string;
  org: string;
}

/** Parses https://, ssh://, git:// and scp-like (user@host:owner/name) remotes. */
export function parseRemoteUrl(raw: string): ParsedRemote | undefined {
  const url = raw.trim();
  let host: string | undefined;
  let path: string | undefined;
  const schemed = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url);
  if (schemed) {
    host = schemed[1];
    path = schemed[2];
  } else {
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)\/?(.+)$/.exec(url);
    if (scp) {
      host = scp[1];
      path = scp[2];
    }
  }
  if (!host || !path) return undefined;
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((part) => part.length > 0);
  if (segments.length < 2) return undefined;
  const name = segments[segments.length - 1]!;
  const org = segments.slice(0, -1).join("/");
  return { host, repo: `${org}/${name}`, org };
}

/** First `[remote "origin"] url` of a git config file's text. */
export function originUrlFromConfig(text: string): string | undefined {
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]/.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/.exec(line);
    if (match) return match[1]!.trim();
  }
  return undefined;
}

function readTextOrUndefined(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** A real git dir holds HEAD and objects (or a commondir pointing at them);
 * a stray empty `.git` folder must not capture every directory below it. */
function isGitDir(dir: string): boolean {
  return isFile(join(dir, "HEAD")) && (isDirectory(join(dir, "objects")) || isFile(join(dir, "commondir")));
}

/** The git dir behind a working-tree root's `.git` entry: the folder itself,
 * or the target of a worktree's `gitdir:` file. Undefined when it is not a
 * real git dir. */
function gitDirOf(dotGit: string, root: string): string | undefined {
  if (isDirectory(dotGit)) return isGitDir(dotGit) ? dotGit : undefined;
  const match = /^gitdir:\s*(.+)$/m.exec(readTextOrUndefined(dotGit) ?? "");
  if (!match) return undefined;
  const target = match[1]!.trim();
  const gitDir = isAbsolute(target) ? target : resolvePath(root, target);
  return isGitDir(gitDir) ? gitDir : undefined;
}

/** The shared config of a git dir (a linked worktree's sits behind `commondir`). */
function gitConfigPath(gitDir: string): string {
  const common = readTextOrUndefined(join(gitDir, "commondir"))?.trim();
  const commonDir = common ? (isAbsolute(common) ? common : resolvePath(gitDir, common)) : gitDir;
  return join(commonDir, "config");
}

function gitProject(root: string, gitDir: string): ResolvedProject {
  const url = originUrlFromConfig(readTextOrUndefined(gitConfigPath(gitDir)) ?? "");
  const remote = url ? parseRemoteUrl(url) : undefined;
  return { path: root, source: "git", ...(remote ? { repo: remote.repo, org: remote.org, host: remote.host } : {}) };
}

/** Pure file-read cwd -> project resolution: no git subprocess. The nearest
 * real git dir wins: a working tree's `.git`, a linked worktree's `gitdir:`
 * file, or a bare repository (mirror) the session was started in. */
export function resolveProjectFromFs(cwd: string): ResolvedProject {
  if (cwd === "") return { path: "", source: "unknown" };
  if (!existsSync(cwd)) return { path: cwd, source: "missing" };
  let dir = cwd;
  for (;;) {
    const dotGit = join(dir, ".git");
    const gitDir = existsSync(dotGit) ? gitDirOf(dotGit, dir) : undefined;
    if (gitDir) return gitProject(dir, gitDir);
    if (isGitDir(dir) && isFile(join(dir, "config"))) return gitProject(dir, dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const org = orgFolderOwner(cwd);
  return { path: cwd, source: "plain", ...(org ? { org: org.org, ...(org.host ? { host: org.host } : {}) } : {}) };
}

/** Child folders read per directory when looking for an org folder. */
const ORG_FOLDER_SCAN_LIMIT = 500;
/** Parents of the session cwd checked for an org folder (`<org>/<sub>/<dir>`). */
const ORG_FOLDER_MAX_ASCENT = 2;

/** The owner of an org folder: a directory (not itself in a repository)
 * named after the owner of one of its child repositories, such as a local
 * `<org>/<repo>` layout where sessions are started in `<org>`. Names compare
 * without case or punctuation. A folder merely holding repositories (one
 * owner or several) is not an org folder. The session cwd and up to two
 * parents are checked, nearest first, never the home directory or the
 * filesystem root. */
export function orgFolderOwner(cwd: string, home: string = homedir()): { org: string; host?: string } | undefined {
  for (let dir = cwd, level = 0; level <= ORG_FOLDER_MAX_ASCENT; dir = dirname(dir), level++) {
    if (dir === home || dirname(dir) === dir) return undefined;
    const owner = childRepoOwner(dir);
    if (owner) return owner;
  }
  return undefined;
}

function childRepoOwner(dir: string): { org: string; host?: string } | undefined {
  let children: string[];
  try {
    children = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).slice(0, ORG_FOLDER_SCAN_LIMIT);
  } catch {
    return undefined;
  }
  const owners = new Map<string, { org: string; host?: string }>();
  for (const name of children) {
    const child = join(dir, name);
    const dotGit = join(child, ".git");
    const gitDir = existsSync(dotGit) ? gitDirOf(dotGit, child) : isGitDir(child) && isFile(join(child, "config")) ? child : undefined;
    if (!gitDir) continue;
    const project = gitProject(child, gitDir);
    if (project.org) owners.set(ownerKey(project.org), { org: project.org, ...(project.host ? { host: project.host } : {}) });
  }
  return owners.get(ownerKey(basename(dir)));
}

/** Owner names compared without case or punctuation: `AcmeGroup` = `acme-group`. */
function ownerKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function memoisedProjectResolver(base: (cwd: string) => ResolvedProject): (cwd: string) => ResolvedProject {
  const memo = new Map<string, ResolvedProject>();
  return (cwd) => {
    let hit = memo.get(cwd);
    if (!hit) memo.set(cwd, (hit = base(cwd)));
    return hit;
  };
}

/* ----------------------------- accumulator -------------------------------- */

interface ModelTally {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface Bucket {
  kind: BreakdownKind;
  name: string;
  server?: string;
  callCount: number;
  lastMs?: number;
  byModel: Map<string, ModelTally>;
}

function tallyOf(bucket: { byModel: Map<string, ModelTally> }, rawModel: string): ModelTally {
  // Junk ids (`<synthetic>`, `unknown`, empty) keep their tokens under one fixed label.
  const model = reportableModelOrLabel(rawModel);
  let tally = bucket.byModel.get(model);
  if (!tally) bucket.byModel.set(model, (tally = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }));
  return tally;
}

interface ProjectBucket {
  turns: number;
  lastMs?: number;
  byModel: Map<string, ModelTally>;
}

/** What the attribution walk writes to. The query accumulator and the daily
 * rollup accumulator both implement it, so the rule lives in one place. */
export interface AttributionSink {
  addProject(cwd: string | null, model: string, tokens: UsageLot, atMs: number | undefined): void;
  add(kind: BreakdownKind, name: string, model: string, tokens: UsageLot, atMs: number | undefined, server?: string): void;
  /** `model` is the model of the turn that made the call; the query accumulator ignores it. */
  countCall(kind: BreakdownKind, name: string, atMs: number | undefined, server?: string, model?: string): void;
}

class BreakdownAccumulator implements AttributionSink {
  private buckets = new Map<string, Bucket>();
  private projectBuckets = new Map<string, ProjectBucket>();

  /** One usage event's whole tokens go to its session cwd ("" = no cwd). */
  addProject(cwd: string | null, model: string, tokens: UsageLot, atMs: number | undefined): void {
    const key = cwd ?? "";
    let bucket = this.projectBuckets.get(key);
    if (!bucket) this.projectBuckets.set(key, (bucket = { turns: 0, byModel: new Map() }));
    bucket.turns += 1;
    const tally = tallyOf(bucket, model);
    tally.input += tokens.input;
    tally.output += tokens.output;
    tally.cacheRead += tokens.cacheRead;
    tally.cacheWrite += tokens.cacheWrite;
    if (atMs !== undefined && (bucket.lastMs === undefined || atMs > bucket.lastMs)) bucket.lastMs = atMs;
  }

  private finishProjects(resolve: (cwd: string) => ResolvedProject, unpriced: Set<string>): BreakdownProject[] {
    const merged = new Map<string, BreakdownProject>();
    for (const [cwd, bucket] of this.projectBuckets) {
      let info: ResolvedProject;
      try { info = resolve(cwd); } catch { info = cwd === "" ? { path: "", source: "unknown" } : { path: cwd, source: "missing" }; }
      const key = `${info.source}\u0000${info.path}`;
      let project = merged.get(key);
      if (!project) {
        project = {
          path: info.path,
          ...(info.repo ? { repo: info.repo } : {}),
          ...(info.org ? { org: info.org } : {}),
          ...(info.host ? { host: info.host } : {}),
          source: info.source,
          turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, lastUsedAt: null,
        };
        merged.set(key, project);
      }
      project.turns += bucket.turns;
      for (const [model, tally] of bucket.byModel) {
        project.inputTokens += tally.input;
        project.outputTokens += tally.output;
        project.cacheReadTokens += tally.cacheRead;
        project.cacheWriteTokens += tally.cacheWrite;
        if (tally.input + tally.output + tally.cacheRead + tally.cacheWrite === 0) continue;
        const cost = estimateChatModelTokenCost(model, tally.input, tally.output, tally.cacheRead, tally.cacheWrite);
        if (cost === undefined) unpriced.add(model);
        else project.estCostUsd += cost;
      }
      if (bucket.lastMs !== undefined) {
        const iso = new Date(bucket.lastMs).toISOString();
        if (!project.lastUsedAt || iso > project.lastUsedAt) project.lastUsedAt = iso;
      }
    }
    return [...merged.values()].sort((a, b) => b.estCostUsd - a.estCostUsd || a.path.localeCompare(b.path));
  }

  private bucket(kind: BreakdownKind, name: string, server?: string): Bucket {
    const key = `${kind}\u0000${name}`;
    let bucket = this.buckets.get(key);
    if (!bucket) this.buckets.set(key, (bucket = { kind, name, ...(server ? { server } : {}), callCount: 0, byModel: new Map() }));
    return bucket;
  }

  /** Attributes one lot of tokens. `output` must already be split per the
   * attribution rule; input/cache go through here too (callers route them to
   * the conversation bucket). */
  add(
    kind: BreakdownKind,
    name: string,
    model: string,
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
    atMs: number | undefined,
    server?: string,
  ): void {
    const bucket = this.bucket(kind, name, server);
    const tally = tallyOf(bucket, model);
    tally.input += tokens.input;
    tally.output += tokens.output;
    tally.cacheRead += tokens.cacheRead;
    tally.cacheWrite += tokens.cacheWrite;
    if (atMs !== undefined && (bucket.lastMs === undefined || atMs > bucket.lastMs)) bucket.lastMs = atMs;
  }

  countCall(kind: BreakdownKind, name: string, atMs: number | undefined, server?: string, _model?: string): void {
    const bucket = this.bucket(kind, name, server);
    bucket.callCount += 1;
    if (atMs !== undefined && (bucket.lastMs === undefined || atMs > bucket.lastMs)) bucket.lastMs = atMs;
  }

  /** Prices every bucket per model (splitting the pricing per model keeps the
   * maths linear and exact), folds MCP detail rows into their server row and
   * sorts cost-desc. */
  finish(resolve: (cwd: string) => ResolvedProject): { categories: BreakdownCategory[]; projects: BreakdownProject[]; unpricedModels: string[] } {
    const unpriced = new Set<string>();
    const priced = [...this.buckets.values()].map((bucket): BreakdownCategory => {
      let estCostUsd = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      for (const [model, tally] of bucket.byModel) {
        inputTokens += tally.input;
        outputTokens += tally.output;
        cacheReadTokens += tally.cacheRead;
        cacheWriteTokens += tally.cacheWrite;
        if (tally.input + tally.output + tally.cacheRead + tally.cacheWrite === 0) continue;
        const cost = estimateChatModelTokenCost(model, tally.input, tally.output, tally.cacheRead, tally.cacheWrite);
        if (cost === undefined) {
          unpriced.add(model);
          continue;
        }
        estCostUsd += cost;
      }
      return {
        kind: bucket.kind,
        name: bucket.name,
        ...(bucket.server ? { server: bucket.server } : {}),
        callCount: bucket.callCount,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        estCostUsd,
        lastUsedAt: bucket.lastMs !== undefined ? new Date(bucket.lastMs).toISOString() : null,
      };
    });

    const mcpGroups = new Map<string, { rollup: BreakdownCategory; tools: BreakdownCategory[] }>();
    const flat: BreakdownCategory[] = [];
    for (const category of priced) {
      // Detail rows are the per-tool MCP buckets (bucket name === the raw
      // call name); everything else, including conversation and non-MCP
      // calls, passes through flat and the rollups are summed below.
      const isDetail = category.kind === "mcp" && category.server !== undefined && category.name !== `mcp:${category.server}`;
      if (!isDetail) {
        flat.push(category);
        continue;
      }
      const server = category.server!;
      let group = mcpGroups.get(server);
      if (!group) {
        group = {
          rollup: {
            kind: "mcp",
            name: `mcp:${server}`,
            server,
            callCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            estCostUsd: 0,
            lastUsedAt: null,
          },
          tools: [],
        };
        mcpGroups.set(server, group);
      }
      group.tools.push(category);
      group.rollup.callCount += category.callCount;
      group.rollup.inputTokens += category.inputTokens;
      group.rollup.outputTokens += category.outputTokens;
      group.rollup.cacheReadTokens += category.cacheReadTokens;
      group.rollup.cacheWriteTokens += category.cacheWriteTokens;
      group.rollup.estCostUsd += category.estCostUsd;
      if (category.lastUsedAt && (!group.rollup.lastUsedAt || category.lastUsedAt > group.rollup.lastUsedAt)) {
        group.rollup.lastUsedAt = category.lastUsedAt;
      }
    }
    for (const group of mcpGroups.values()) {
      group.tools.sort((a, b) => b.estCostUsd - a.estCostUsd || a.name.localeCompare(b.name));
      group.rollup.tools = group.tools;
      flat.push(group.rollup);
    }
    flat.sort((a, b) => b.estCostUsd - a.estCostUsd);
    const projects = this.finishProjects(resolve, unpriced);
    return { categories: flat, projects, unpricedModels: [...unpriced].sort() };
  }
}

/** Splits `total` into `parts` near-equal integers (earlier parts absorb the
 * remainder) so attributed output always sums back to the real total. */
export function splitEvenly(total: number, parts: number): number[] {
  if (parts <= 0) return [];
  const base = Math.floor(total / parts);
  const remainder = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < remainder ? 1 : 0));
}

/* ------------------------------ streaming --------------------------------- */

export async function* streamLines(path: string): AsyncIterable<string> {
  const reader = Bun.file(path).stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineAt = buffer.indexOf("\n");
      while (newlineAt !== -1) {
        yield buffer.slice(0, newlineAt);
        buffer = buffer.slice(newlineAt + 1);
        newlineAt = buffer.indexOf("\n");
      }
    }
    // A final line without its newline can still be complete JSON; a torn
    // trailing line fails JSON.parse and is skipped by the callers.
    const tail = buffer + decoder.decode();
    if (tail.length > 0) yield tail;
  } finally {
    reader.releaseLock();
  }
}

export interface UsageLot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Daily aggregate stored next to a file's projection: the day-keyed cells the rollup sums. */
export interface DailyBlock {
  /** IANA zone the day keys were cut in. A zone change recomputes the block from the cached events. */
  zone: string;
  cells: unknown[][];
}

/** Asks projectedFileEvents for the daily block of a file. */
export interface DailyRequest {
  zone: string;
  compute: (events: unknown[][]) => unknown[][];
}

type ProjectedFile = { events: unknown[][]; sourceError: boolean; daily?: DailyBlock };

async function projectedFileEvents(
  tool: ToolConfig["toolName"],
  identity: Identity,
  file: string,
  deps: BreakdownDeps,
  project: (path: string, readLines: NonNullable<BreakdownDeps["readLines"]>) => Promise<unknown[][] | { events: unknown[][]; sourceError: boolean }>,
  daily?: DailyRequest,
): Promise<ProjectedFile> {
  const blockOf = (events: unknown[][]): DailyBlock | undefined =>
    daily ? { zone: daily.zone, cells: daily.compute(events) } : undefined;
  // Injected readers remain uncached unless a test explicitly supplies an
  // isolated cache. Production reads always use the durable machine cache.
  const enabled = !deps.readLines || deps.projectionCacheDir !== undefined;
  if (!enabled) {
    try {
      deps.onSourceFileRead?.(file);
      const result = await project(file, deps.readLines ?? streamLines);
      const parsed = Array.isArray(result) ? { events: result, sourceError: false } : result;
      const block = parsed.sourceError ? undefined : blockOf(parsed.events);
      return block ? { ...parsed, daily: block } : parsed;
    } catch {
      return { events: [], sourceError: true };
    }
  }

  const cachePath = breakdownProjectionCachePath(tool, identity.name, identity.configDir, file, { cacheDir: deps.projectionCacheDir });
  const fingerprint = deps.sourceFingerprint ?? sourceFingerprint;
  let before: string;
  try {
    before = fingerprint(file);
  } catch {
    return { events: [], sourceError: true };
  }
  const cached = readBreakdownProjectionCache(cachePath, tool === "claude" ? validClaudeProjection : validCodexProjection);
  if (cached?.fingerprint === before) {
    if (!daily || cached.daily?.zone === daily.zone) {
      return { events: cached.events, sourceError: false, ...(cached.daily && daily ? { daily: cached.daily } : {}) };
    }
    // Events are current; only the day keys are missing or cut in another zone.
    const block = blockOf(cached.events)!;
    try { writeBreakdownProjectionCache(cachePath, before, cached.events, block); } catch { /* advisory cache failure */ }
    return { events: cached.events, sourceError: false, daily: block };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let start: string;
    try {
      start = fingerprint(file);
      deps.onSourceFileRead?.(file);
      const result = await project(file, deps.readLines ?? streamLines);
      const end = fingerprint(file);
      if (start !== end) continue;
      const parsed = Array.isArray(result) ? { events: result, sourceError: false } : result;
      const block = parsed.sourceError ? undefined : blockOf(parsed.events);
      if (!parsed.sourceError) {
        try { writeBreakdownProjectionCache(cachePath, end, parsed.events, block); } catch { /* advisory cache failure */ }
      }
      return block ? { ...parsed, daily: block } : parsed;
    } catch {
      return { events: [], sourceError: true };
    }
  }
  return { events: [], sourceError: true };
}

function shouldIncludeEvent(atMs: number | null, windowStartMs: number): boolean {
  return atMs === null || atMs >= windowStartMs;
}

function finiteNumbers(values: unknown[]): boolean {
  return values.every((value) => typeof value === "number" && Number.isFinite(value));
}

function validClaudeProjection(events: unknown[]): events is unknown[][] {
  return events.every((value) => Array.isArray(value) && value.length === 8 &&
    (value[0] === null || (typeof value[0] === "number" && Number.isFinite(value[0]))) &&
    typeof value[1] === "string" && finiteNumbers(value.slice(2, 6)) &&
    Array.isArray(value[6]) && value[6].every((name) => typeof name === "string") &&
    (value[7] === null || typeof value[7] === "string"));
}

function validCodexProjection(events: unknown[]): events is unknown[][] {
  return events.every((value) => Array.isArray(value) && (
    (value[0] === "p" && value.length === 2 && typeof value[1] === "string") ||
    (value[0] === "c" && value.length === 3 && typeof value[1] === "string" && typeof value[2] === "string") ||
    (value[0] === "t" && value.length === 3 &&
      (value[1] === null || (typeof value[1] === "number" && Number.isFinite(value[1]))) && typeof value[2] === "string") ||
    (value[0] === "u" && value.length === 7 && typeof value[2] === "string" &&
      (value[1] === null || (typeof value[1] === "number" && Number.isFinite(value[1]))) && finiteNumbers(value.slice(3)))
  ));
}

/* ------------------------------- claude ----------------------------------- */

interface ClaudeLine {
  timestamp?: string;
  cwd?: unknown;
  requestId?: unknown;
  message?: {
    id?: unknown;
    model?: string;
    content?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
}

function toolUseNames(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const names: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "tool_use") {
      const name = (block as { name?: unknown }).name;
      if (typeof name === "string" && name.length > 0) names.push(name);
    }
  }
  return names;
}

/** One Claude transcript to projection events. */
export async function projectClaudeFile(path: string, readLines: NonNullable<BreakdownDeps["readLines"]>): Promise<{ events: unknown[][]; sourceError: boolean }> {
  const events: unknown[][] = [];
  // Claude writes one line per content block of a message, each repeating
  // the same usage under the same message.id and requestId. Count each
  // message once: the last line's usage wins and tool names are unioned.
  const byMessage = new Map<string, number>();
  let sourceError = false;
  try { for await (const line of readLines(path)) {
    if (!line.includes('"usage"')) continue;
    let parsed: ClaudeLine;
    try { parsed = JSON.parse(line) as ClaudeLine; } catch { continue; }
    const usage = parsed.message?.usage;
    if (!usage) continue;
    const messageId = typeof parsed.message?.id === "string" && parsed.message.id.length > 0 ? parsed.message.id : undefined;
    const dedupeKey = messageId === undefined ? undefined : `${messageId}:${typeof parsed.requestId === "string" ? parsed.requestId : ""}`;
    const names = toolUseNames(parsed.message?.content);
    const seenAt = dedupeKey === undefined ? undefined : byMessage.get(dedupeKey);
    if (seenAt !== undefined) {
      const earlier = events[seenAt]![6] as string[];
      events[seenAt] = [
        parseTimestampMs(parsed.timestamp) ?? null,
        parsed.message?.model ?? "unknown",
        usage.input_tokens ?? 0,
        usage.output_tokens ?? 0,
        usage.cache_read_input_tokens ?? 0,
        usage.cache_creation_input_tokens ?? 0,
        [...earlier, ...names.filter((name) => !earlier.includes(name))],
        typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? parsed.cwd : (events[seenAt]![7] as string | null),
      ];
      continue;
    }
    if (dedupeKey !== undefined) byMessage.set(dedupeKey, events.length);
    events.push([
      parseTimestampMs(parsed.timestamp) ?? null,
      parsed.message?.model ?? "unknown",
      usage.input_tokens ?? 0,
      usage.output_tokens ?? 0,
      usage.cache_read_input_tokens ?? 0,
      usage.cache_creation_input_tokens ?? 0,
      names,
      typeof parsed.cwd === "string" && parsed.cwd.length > 0 ? parsed.cwd : null,
    ]);
  } } catch { sourceError = true; }
  return { events, sourceError };
}

/** THE attribution rule for Claude projection events. `windowStartMs` is -Infinity for an all-time walk. */
export function attributeClaudeEvents(events: readonly unknown[][], windowStartMs: number, acc: AttributionSink): void {
  for (const event of events) {
    const [atValue, modelValue, input, output, cacheRead, cacheWrite, callNames, cwdValue] = event;
    const atMs = typeof atValue === "number" ? atValue : undefined;
    if (!shouldIncludeEvent(atValue === null ? null : atMs ?? null, windowStartMs)) continue;
    const model = typeof modelValue === "string" ? modelValue : "unknown";
    const names = Array.isArray(callNames) ? callNames.filter((name): name is string => typeof name === "string") : [];
    acc.addProject(typeof cwdValue === "string" ? cwdValue : null, model, { input: input as number, output: output as number, cacheRead: cacheRead as number, cacheWrite: cacheWrite as number }, atMs);
    acc.add("conversation", "conversation", model, { input: input as number, output: 0, cacheRead: cacheRead as number, cacheWrite: cacheWrite as number }, atMs);
    acc.countCall("conversation", "conversation", atMs, undefined, model);
    if (names.length === 0) {
      acc.add("conversation", "conversation", model, { input: 0, output: output as number, cacheRead: 0, cacheWrite: 0 }, atMs);
      continue;
    }
    const shares = splitEvenly(output as number, names.length);
    names.forEach((rawName, i) => {
      const classified = classifyToolCall(rawName);
      acc.add(classified.kind, classified.detail, model, { input: 0, output: shares[i] ?? 0, cacheRead: 0, cacheWrite: 0 }, atMs, classified.server);
      acc.countCall(classified.kind, classified.detail, atMs, classified.server, model);
    });
  }
}

/** The transcript files of one identity that a walk from `windowStart` reads, with the source-failure flag. */
export function listSourceFiles(
  tool: "claude" | "codex",
  identity: Identity,
  windowStart: Date,
  deps: BreakdownDeps,
): { files: string[]; unreadable: boolean; sourceFailure: boolean } {
  const sourceFailure = { value: false };
  const root = join(identity.configDir, tool === "claude" ? "projects" : "sessions");
  const { files, unreadable } = listRecentFiles(root, windowStart, listingDeps(deps, sourceFailure, root), tool === "codex");
  return { files, unreadable, sourceFailure: sourceFailure.value };
}

/** Projection events of one transcript, from the durable cache when its fingerprint still matches.
 * With `daily`, the file's day-keyed aggregate is returned too and stored in the same cache file. */
export function projectSourceFile(
  tool: "claude" | "codex",
  identity: Identity,
  file: string,
  deps: BreakdownDeps,
  daily?: DailyRequest,
): Promise<{ events: unknown[][]; sourceError: boolean; daily?: DailyBlock }> {
  return projectedFileEvents(tool, identity, file, deps, tool === "claude" ? projectClaudeFile : projectCodexFile, daily);
}

async function collectClaudeBreakdown(
  identity: Identity,
  windowStartMs: number,
  deps: BreakdownDeps,
): Promise<{ categories: BreakdownCategory[]; projects: BreakdownProject[]; unpricedModels: string[]; filesRead: number; unreadable: boolean; sourceError: boolean }> {
  const { files, unreadable, sourceFailure } = listSourceFiles("claude", identity, new Date(windowStartMs), deps);
  const acc = new BreakdownAccumulator();
  let sourceError = sourceFailure;
  for (const file of files) {
    const projected = await projectedFileEvents("claude", identity, file, deps, projectClaudeFile);
    sourceError ||= projected.sourceError;
    attributeClaudeEvents(projected.events, windowStartMs, acc);
  }
  const finished = acc.finish(deps.resolveProject ?? resolveProjectFromFs);
  return { ...finished, filesRead: files.length, unreadable, sourceError };
}

/* -------------------------------- codex ----------------------------------- */

interface CodexTokenCountLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    info?: {
      last_token_usage?: {
        input_tokens?: number;
        cached_input_tokens?: number;
        cache_write_input_tokens?: number;
        output_tokens?: number;
      };
    };
  };
}

interface CodexCallLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    name?: unknown;
    turn_id?: unknown;
    action?: { type?: unknown };
  };
}

/** One turn's buffered state: calls seen in the turn (in-window only) and the
 * output deltas waiting to be split across them. Input/cache sides of a delta
 * are applied immediately; only OUTPUT waits for the turn's full call set. */
interface CodexTurnState {
  key: string;
  calls: Array<{ classified: ClassifiedCall; atMs: number | undefined }>;
  pendingOutput: Array<{ model: string; output: number; atMs: number | undefined }>;
}

/** One Codex rollout to projection events. */
export async function projectCodexFile(path: string, readLines: NonNullable<BreakdownDeps["readLines"]>): Promise<{ events: unknown[][]; sourceError: boolean }> {
  const events: unknown[][] = [];
  let model = "unknown";
  let lastCwd: string | null = null;
  let sourceError = false;
  const noteCwd = (value: unknown): void => {
    if (typeof value !== "string" || value.length === 0 || value === lastCwd) return;
    lastCwd = value;
    events.push(["p", value]);
  };
  try { for await (const line of readLines(path)) {
    if (
      !line.includes("token_count") &&
      !line.includes("turn_context") &&
      !line.includes("session_meta") &&
      !line.includes("function_call") &&
      !line.includes("custom_tool_call") &&
      !line.includes("local_shell_call")
    ) continue;
    let parsed: (CodexTokenCountLine | CodexCallLine) & { type?: string };
    try { parsed = JSON.parse(line) as (CodexTokenCountLine | CodexCallLine) & { type?: string }; } catch { continue; }
    const atMs = parseTimestampMs(parsed.timestamp) ?? null;
    if (parsed.type === "session_meta") {
      noteCwd((parsed as { payload?: { cwd?: unknown } }).payload?.cwd);
      continue;
    }
    if (parsed.type === "turn_context") {
      const payload = (parsed as { payload?: { model?: unknown; turn_id?: unknown; cwd?: unknown } }).payload;
      if (!payload) continue;
      noteCwd(payload.cwd);
      const turnKey = typeof payload.turn_id === "string" ? payload.turn_id : String(parsed.timestamp ?? "");
      if (typeof payload.model === "string") model = payload.model;
      events.push(["c", turnKey, model]);
      continue;
    }
    if (parsed.type === "response_item") {
      const payload = (parsed as CodexCallLine).payload;
      if (!payload) continue;
      let rawName: string | undefined;
      if (payload.type === "function_call" || payload.type === "custom_tool_call") {
        rawName = typeof payload.name === "string" ? payload.name : undefined;
      } else if (payload.type === "local_shell_call") {
        rawName = typeof payload.action?.type === "string" ? payload.action.type : "exec";
      }
      if (rawName) events.push(["t", atMs, rawName]);
      continue;
    }
    if (parsed.type === "event_msg" && (parsed as CodexTokenCountLine).payload?.type === "token_count") {
      const usage = (parsed as CodexTokenCountLine).payload?.info?.last_token_usage;
      if (!usage) continue;
      const input = usage.input_tokens ?? 0;
      const cached = Math.min(usage.cached_input_tokens ?? 0, input);
      const cacheWrite = Math.min(usage.cache_write_input_tokens ?? 0, input - cached);
      events.push(["u", atMs, model, Math.max(0, input - cached - cacheWrite), cached, cacheWrite, usage.output_tokens ?? 0]);
    }
  } } catch { sourceError = true; }
  return { events, sourceError };
}

/** THE attribution rule for Codex projection events. `windowStartMs` is -Infinity for an all-time walk. */
export function attributeCodexEvents(events: readonly unknown[][], windowStartMs: number, acc: AttributionSink): void {
  let model = "unknown";
  let cwd: string | null = null;
  let turn: CodexTurnState | undefined;
  const flushTurn = (): void => {
    if (!turn) return;
    // Rule 2, codex flavour: each buffered output delta splits evenly
    // across the turn's observed calls; a call-less turn keeps its output.
    for (const delta of turn.pendingOutput) {
      if (turn.calls.length === 0) {
        acc.add("conversation", "conversation", delta.model, { input: 0, output: delta.output, cacheRead: 0, cacheWrite: 0 }, delta.atMs);
        continue;
      }
      const shares = splitEvenly(delta.output, turn.calls.length);
      turn.calls.forEach((call, i) => {
        acc.add(call.classified.kind, call.classified.detail, delta.model, { input: 0, output: shares[i] ?? 0, cacheRead: 0, cacheWrite: 0 }, delta.atMs, call.classified.server);
      });
    }
    turn = undefined;
  };

  for (const event of events) {
    if (event[0] === "p") {
      cwd = event[1] as string;
      continue;
    }
    if (event[0] === "c") {
      const turnKey = event[1] as string;
      if (!turn || turn.key !== turnKey) {
        flushTurn();
        turn = { key: turnKey, calls: [], pendingOutput: [] };
      }
      model = event[2] as string;
      continue;
    }
    const atValue = event[1];
    const atMs = typeof atValue === "number" ? atValue : undefined;
    if (event[0] === "t") {
      if (atMs !== undefined && atMs < windowStartMs) continue;
      turn ??= { key: "", calls: [], pendingOutput: [] };
      const classified = classifyToolCall(event[2] as string);
      turn.calls.push({ classified, atMs });
      acc.countCall(classified.kind, classified.detail, atMs, classified.server, model);
    } else if (event[0] === "u") {
      if (atMs !== undefined && atMs < windowStartMs) continue;
      model = event[2] as string;
      const input = event[3] as number;
      const cached = event[4] as number;
      const cacheWrite = event[5] as number;
      const output = event[6] as number;
      acc.addProject(cwd, model, { input, output, cacheRead: cached, cacheWrite }, atMs);
      // Rule 1: the prompt side is conversation, exactly like Claude.
      acc.add("conversation", "conversation", model, { input, output: 0, cacheRead: cached, cacheWrite }, atMs);
      acc.countCall("conversation", "conversation", atMs, undefined, model);
      turn ??= { key: "", calls: [], pendingOutput: [] };
      turn.pendingOutput.push({ model, output, atMs });
    }
  }
  flushTurn();
}

async function collectCodexBreakdown(
  identity: Identity,
  windowStartMs: number,
  deps: BreakdownDeps,
): Promise<{ categories: BreakdownCategory[]; projects: BreakdownProject[]; unpricedModels: string[]; filesRead: number; unreadable: boolean; sourceError: boolean }> {
  const { files, unreadable, sourceFailure } = listSourceFiles("codex", identity, new Date(windowStartMs), deps);
  const acc = new BreakdownAccumulator();
  let sourceError = sourceFailure;

  for (const file of files) {
    const projected = await projectedFileEvents("codex", identity, file, deps, projectCodexFile);
    sourceError ||= projected.sourceError;
    attributeCodexEvents(projected.events, windowStartMs, acc);
  }

  const finished = acc.finish(deps.resolveProject ?? resolveProjectFromFs);
  return { ...finished, filesRead: files.length, unreadable, sourceError };
}

/* ------------------------------ unavailable -------------------------------- */

/** Why each non-claude/codex tool cannot answer, verified against each
 * tool's real local store on this machine (2026-09-10): grok's
 * chat_history.jsonl names tool calls but carries zero usage fields; kimi's
 * user-history JSONL and Crush's crush.db (zai) hold session/message
 * totals with no per-call split; Pi's session JSONL and OpenCode's db record
 * per-message provider/token totals without per-tool attribution. */
const UNAVAILABLE_REASONS: Partial<Record<ToolConfig["toolName"], string>> = {
  grok: "local session history records tool names but no token usage, so tokens cannot be attributed per call",
  kimi: "local history stores message totals without per-call token usage",
  zai: "Crush stores session totals only, with no per-call token data",
  pi: "Pi's local logs carry per-message provider totals without per-tool attribution",
  opencode: "OpenCode's local store carries per-message provider totals without per-tool attribution",
};

/* --------------------------------- API ------------------------------------- */

function unpricedNote(models: string[]): string | undefined {
  if (models.length === 0) return undefined;
  return `no list price for: ${models.join(", ")}; their tokens are excluded from estCostUsd`;
}

/** Collects the breakdown for exactly one (tool, identity) pair. */
export async function collectIdentityBreakdown(
  toolName: ToolConfig["toolName"],
  identity: Identity,
  windowDays = DEFAULT_BREAKDOWN_DAYS,
  deps: BreakdownDeps = {},
): Promise<BreakdownResult> {
  const days = clampBreakdownDays(windowDays);
  const now = deps.now?.() ?? new Date();
  const windowStartMs = now.getTime() - days * 86_400_000;
  const meta = {
    identity: identity.name,
    ...(isRetired(identity) ? { retired: true as const } : {}),
    tool: toolName,
    windowDays: days,
    generatedAt: now.toISOString(),
  };

  const unavailable = UNAVAILABLE_REASONS[toolName];
  if (unavailable) return { ...meta, filesRead: 0, categories: [], unavailable };
  deps = { ...deps, resolveProject: deps.resolveProject ?? memoisedProjectResolver(resolveProjectFromFs) };

  const outcome =
    toolName === "claude"
      ? await collectClaudeBreakdown(identity, windowStartMs, deps)
      : toolName === "codex"
        ? await collectCodexBreakdown(identity, windowStartMs, deps)
        : undefined;
  if (!outcome) {
    // A tool added to the registry before this module learned about it.
    return { ...meta, filesRead: 0, categories: [], unavailable: `no breakdown reader for tool "${toolName}"` };
  }
  if (outcome.sourceError) {
    return { ...meta, filesRead: outcome.filesRead, categories: outcome.categories, projects: outcome.projects, sourceError: "source-error" };
  }
  if (outcome.unreadable) {
    return { ...meta, filesRead: 0, categories: [], unavailable: "no local session logs found for this identity" };
  }
  const note = unpricedNote(outcome.unpricedModels);
  return {
    ...meta,
    filesRead: outcome.filesRead,
    categories: outcome.categories,
    projects: outcome.projects,
    ...(outcome.sourceError ? { sourceError: "source-error" as const } : {}),
    ...(note ? { notes: [note] } : {}),
  };
}

/** CLI/server entry: breakdown for every target (already filtered by
 * --identity/--tool), bounded like the usage pipeline because the scans are
 * disk-bound JSONL streaming. */
export async function collectBreakdownResults(
  targets: UsageTarget[],
  windowDays = DEFAULT_BREAKDOWN_DAYS,
  onItemDone?: (index: number, result: BreakdownResult) => void,
  deps: BreakdownDeps = {},
): Promise<BreakdownResult[]> {
  // One memo for the whole run so identities sharing a cwd resolve it once.
  const shared: BreakdownDeps = { ...deps, resolveProject: deps.resolveProject ?? memoisedProjectResolver(resolveProjectFromFs) };
  const results = await runBatched(targets, 4, (target) => collectIdentityBreakdown(target.toolName, target.identity, windowDays, shared), onItemDone);
  inferMissingRepos(results);
  return results;
}

/** A session whose folder is gone from this host (a removed task worktree, a
 * folder synced from another machine) keeps its tokens on its own path. When
 * exactly one repo resolved in this run has the folder's name, the row gets
 * that repo and org, marked `inferred`; an ambiguous name stays unattributed. */
export function inferMissingRepos(results: BreakdownResult[]): void {
  const byName = new Map<string, Set<string>>();
  const remotes = new Map<string, { org: string; host?: string }>();
  for (const result of results) {
    for (const project of result.projects ?? []) {
      if (!project.repo || !project.org || project.inferred) continue;
      const name = project.repo.slice(project.repo.lastIndexOf("/") + 1);
      let repos = byName.get(name);
      if (!repos) byName.set(name, (repos = new Set()));
      repos.add(project.repo);
      remotes.set(project.repo, { org: project.org, ...(project.host ? { host: project.host } : {}) });
    }
  }
  for (const result of results) {
    for (const project of result.projects ?? []) {
      if (project.source !== "missing" || project.repo) continue;
      const name = project.path.replace(/\/+$/, "").split("/").pop() ?? "";
      const repos = byName.get(name);
      if (!repos || repos.size !== 1) continue;
      const repo = [...repos][0]!;
      Object.assign(project, { repo, ...remotes.get(repo), inferred: true as const });
    }
  }
}

/** Shared flag handling for the CLI command and the server endpoint. */
export interface BreakdownQuery {
  identity?: string;
  tool?: string;
  days: number;
}

export function breakdownQueryFromFlags(flags: ParsedArgs["flags"], positionalIdentity?: string): BreakdownQuery {
  const rawDays = flags.days;
  const parsedDays = typeof rawDays === "string" ? Number.parseInt(rawDays, 10) : NaN;
  return {
    ...(positionalIdentity ? { identity: positionalIdentity } : typeof flags.identity === "string" ? { identity: flags.identity } : {}),
    ...(typeof flags.tool === "string" ? { tool: flags.tool } : {}),
    days: clampBreakdownDays(Number.isFinite(parsedDays) ? parsedDays : DEFAULT_BREAKDOWN_DAYS),
  };
}

export async function runBreakdownQuery(query: BreakdownQuery, deps: BreakdownDeps = {}): Promise<BreakdownResult[]> {
  const flags: ParsedArgs["flags"] = {
    ...(query.identity ? { identity: query.identity } : {}),
    ...(query.tool ? { tool: query.tool } : {}),
  };
  const targets = await collectTargets(flags);
  return collectBreakdownResults(targets, query.days, undefined, deps);
}

/* ------------------------------- rendering --------------------------------- */

const KIND_LABELS: Record<BreakdownKind, string> = {
  conversation: "chat",
  mcp: "mcp",
  edit: "edit",
  web: "web",
  tool: "tool",
  other: "other",
};

function formatDateMs(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function lastUsedCell(category: BreakdownCategory): string {
  if (!category.lastUsedAt) return "-";
  const ms = Date.parse(category.lastUsedAt);
  return Number.isFinite(ms) ? formatDateMs(ms) : "-";
}

const CLI_ROW_LIMIT = 15;

/** Rows for one result: top-level categories cost-desc, MCP rows annotated
 * with their tool count. Detail stays one click away in the web UI. */
function resultRows(result: BreakdownResult): string[][] {
  const rows: string[][] = [];
  for (const category of result.categories.slice(0, CLI_ROW_LIMIT)) {
    rows.push([
      KIND_LABELS[category.kind],
      category.name,
      formatNumber(category.callCount),
      formatNumber(category.inputTokens),
      formatNumber(category.outputTokens),
      formatNumber(category.cacheReadTokens),
      formatCost(category.estCostUsd),
      lastUsedCell(category),
    ]);
  }
  if (result.categories.length > CLI_ROW_LIMIT) {
    rows.push(["", `${result.categories.length - CLI_ROW_LIMIT} more...`, "", "", "", "", "", ""]);
  }
  return rows;
}

const BREAKDOWN_HEADERS = ["KIND", "NAME", "CALLS", "INPUT", "OUTPUT", "CACHE READ", "EST. COST", "LAST USED"];

/** Plain-text render of one or more breakdown results, most expensive rows
 * first, following the usage report's table conventions. */
export function formatBreakdownReport(results: BreakdownResult[]): string {
  if (results.length === 0) return dim("No matching identities found.");

  const lines: string[] = [];
  lines.push(dim("Per-tool token & cost breakdown from local session logs (ESTIMATES: per-call attribution is heuristic, never real billed spend)."));
  lines.push("");

  const answerable = results.filter((r) => !r.unavailable);
  const unavailable = results.filter((r) => r.unavailable);

  const rows = answerable.flatMap((r) => resultRows(r));
  if (rows.length > 0) {
    const widths = BREAKDOWN_HEADERS.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
    const numeric = new Set([2, 3, 4, 5, 6]);
    lines.push(borderRow(widths, "┌", "┬", "┐"));
    lines.push(bold(padRow(BREAKDOWN_HEADERS, widths, numeric)));
    lines.push(borderRow(widths, "├", "┼", "┤"));
    for (const row of rows) lines.push(padRow(row, widths, numeric));
    lines.push(borderRow(widths, "└", "┴", "┘"));
  }

  if (unavailable.length > 0) {
    lines.push("");
    lines.push(bold("Unavailable:"));
    for (const r of unavailable) lines.push(`  ${yellow(`${r.tool}/${r.identity}${r.retired ? " (retired)" : ""}`)}: ${r.unavailable}`);
  }

  const notes = answerable.filter((r) => (r.notes?.length ?? 0) > 0);
  if (notes.length > 0) {
    lines.push("");
    lines.push(bold("Notes:"));
    for (const r of notes) for (const note of r.notes ?? []) lines.push(`  ${dim(`${r.tool}/${r.identity}${r.retired ? " (retired)" : ""}`)}: ${note}`);
  }

  return lines.join("\n");
}
