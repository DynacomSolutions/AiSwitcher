import { absoluteProjectPath, projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { attachProjectContext, contextOfKnown } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project of a request from the transcript archive (`ais_transcript_file`), the stored data that does not depend on the session
 * enrichment loop. One clear merge rule, used by the pod rollup and by the memory store alike:
 *
 *  1. `X-AIS-Project` on the request (the ledger `project` column) wins.
 *  2. Else the session record (`ais_session_file` cwd or project), joined by (provider, session_key).
 *  3. Else the archive file of the same session: (tool = provider, session_id = session_key), newest generation. Its `project_key`
 *     may be a direct `org/repo` label, a raw or percent-encoded working folder (for example Grok), or an encoded working folder
 *     (for example Claude or Pi).
 *  4. Else, for a request with NO session id (every request before 22 Nov 2026): the archive files of the same tool and account whose
 *     event window covers the same hour. The hour counts only when exactly ONE project is left (`uniqueProject`); two or more is
 *     ambiguous and stays "(no project reported)". Never a guess.
 *  5. Else the empty project.
 *
 * The rules only choose the label of a request. They never add or drop a request, so the totals stay equal to the ledger.
 */

/** Prebuilt set of normalised known `org/repo` labels. Build once with `buildKnownProjectIndex`, reuse for every line. */
export type KnownProjectIndex = ReadonlySet<string>;
const builtIndexes = new WeakSet<object>();

export function buildKnownProjectIndex(known: Iterable<string> | undefined): KnownProjectIndex {
  if (known && builtIndexes.has(known as object)) return known as KnownProjectIndex;
  const context = contextOfKnown(known);
  const labels = new Set<string>();
  for (const raw of known ?? []) {
    const norm = validProjectLabel(raw, context);
    if (norm?.includes("/")) labels.add(norm);
  }
  builtIndexes.add(labels);
  // The explicit evidence (owners, repository owners, learned folders) travels with the labels.
  return context ? attachProjectContext(labels, context) : labels;
}

/**
 * The label of a working folder, from the strongest evidence to the weakest:
 *  1. the repository layout (`projectFromCwd`, which resolves a repo-local worktree through the one known owner of its repository),
 *  2. an exact consecutive `<org>/<repo>` pair of the path that matches one known label,
 *  3. the learned folder lookup (`CwdPrefixIndex`): a folder where every explicit session agrees on one label.
 * Junk shapes (`isPlausibleLabel`) never pass. Returns undefined when nothing matches, or more than one label does.
 */
export function labelFromCwd(cwd: string, known?: Iterable<string>, opts: { learned?: boolean } = {}): string | undefined {
  const path = absoluteProjectPath(cwd);
  if (!path) return undefined;
  const context = contextOfKnown(known);
  const direct = validProjectLabel(projectFromCwd(path, context), context);
  if (direct) return direct;
  const legacy = known ? matchProjectFromLegacyCwd(path, known) : undefined;
  if (legacy) return legacy;
  const learned = opts.learned === false ? undefined : context?.cwdIndex?.lookup(path);
  return learned === undefined ? undefined : validProjectLabel(learned, context);
}

/**
 * Matches a legacy working folder (one that `projectFromCwd` rejects) against the known `org/repo` labels.
 * Only an exact consecutive `<org>/<repo>` path segment pair counts. A lone `<repo>` segment never matches.
 * Returns undefined when nothing, or more than one label, matches. Never uses a hardcoded name.
 */
export function matchProjectFromLegacyCwd(cwd: string, known: Iterable<string>): string | undefined {
  const labels = buildKnownProjectIndex(known);
  if (labels.size === 0) return undefined;
  const path = absoluteProjectPath(cwd);
  if (!path) return undefined;
  const segments = path.toLowerCase().split("/").filter((seg) => seg !== "");
  const hits = new Set<string>();
  for (let i = 0; i + 1 < segments.length; i++) {
    const pair = `${segments[i]}/${segments[i + 1]}`;
    if (labels.has(pair)) hits.add(pair);
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/** Claude Code names a project folder after the working folder, with every character that is not a letter or digit written as `-`. */
const enc = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/gu, "-");

const BASE_WORKTREE = /^([a-z0-9][a-z0-9._-]*)--base-(-?[a-z0-9_]+)$/u;
const T3_WORKTREE = /^([a-z0-9][a-z0-9._-]*)-t3-(?:[a-z0-9]-)?[0-9a-f]{8,}-(-?[a-z0-9_]+)$/u;
const restoreDotPrefix = (repo: string): string => (repo.startsWith("-") ? `.${repo.slice(1)}` : repo);

/** Read an absolute path key, with at most one round of percent decoding. */
export function absolutePathFromProjectKey(key: string): string | undefined {
  // Only an encoded separator can turn a single project-folder name into a path.
  const raw = absoluteProjectPath(key);
  if (raw || !key.includes("%")) return raw;
  if (!/%(?:2f|5c)/i.test(key)) return undefined;
  try {
    const decoded = decodeURIComponent(key);
    return decoded.includes("%") ? undefined : absoluteProjectPath(decoded);
  } catch {
    return undefined;
  }
}

/**
 * Decodes an archive `project_key` to a lower-case `org/repo` label, or undefined.
 *
 * Handles:
 *  - Direct `org/repo` labels.
 *  - Raw or percent-encoded filesystem paths (lossless; does not require `known`), via `projectFromCwd`
 *    (strictly canonical `.worktrees/<org>/<task>/<repo>` and `repositories/<org>/<repo>` layouts).
 *  - Lossy `-`-encoded paths (Claude `-srv-...`, Pi `--srv-...--`):
 *    1. Matches a repo-local `-repositories-<org>-<repo>--worktrees-...` first, then `--worktrees-`, then `-repositories-`.
 *    2. Matches full segments against `known` labels first (returns undefined when two known labels collide).
 *    3. When no known label matches, falls back only to unambiguous structural worktree forms with a single-token
 *       repo name (`.base` worktrees `<org>--base-<repo>` and T3 worktrees `<org>-t3-<c>-<hex>-<repo>`), so
 *       subdirectories are never absorbed into the repo name. Ambiguous keys stay undefined.
 */
export function decodeProjectKey(projectKey: string, known: Iterable<string> = [], opts: { learned?: boolean } = {}): string | undefined {
  const trimmed = projectKey.trim();
  if (trimmed === "" || trimmed === "_") return undefined;

  // 1. Direct `org/repo` label (no leading `/` or `-`, not percent-encoded).
  if (!trimmed.startsWith("/") && !trimmed.startsWith("-") && !trimmed.includes("%")) {
    const direct = validProjectLabel(trimmed, contextOfKnown(known));
    if (direct) return direct;
  }

  // 2. Raw or percent-encoded filesystem path (e.g. Grok `%2Fsrv%2Frepositories%2F...`).
  const path = absolutePathFromProjectKey(trimmed);
  if (path) return labelFromCwd(path, known, opts);
  if (!/^-[a-z0-9._-]+$/iu.test(trimmed)) return undefined;

  // 3. Lossy `-`-encoded path (Claude `-srv-...`, Pi `--srv-...--`).
  let key = trimmed.toLowerCase();
  if (key.startsWith("--") && key.endsWith("--") && key.length > 4) {
    key = `-${key.slice(2, -2)}`;
  }

  let layout: "worktree" | "plain";
  let tail: string;
  // A repo-local worktree (`-repositories-<org>-<repo>--worktrees-<branch>-<subdir>`) names the repository before `--worktrees-`.
  const wt = /--worktrees-(.+)$/u.exec(key);
  const repoLocal = wt ? /-repositories-([^-].*)$/u.exec(key.slice(0, wt.index)) : null;
  if (repoLocal) {
    layout = "plain";
    tail = repoLocal[1]!;
  } else if (wt) {
    layout = "worktree";
    tail = wt[1]!;
  } else {
    const plain = /-repositories-([^-].*)$/u.exec(key);
    if (!plain) return undefined;
    layout = "plain";
    tail = plain[1]!;
  }

  const hits = new Map<string, { org: string; repo: string }>();
  for (const label of known) {
    const norm = validProjectLabel(label);
    if (!norm) continue;
    const slash = norm.indexOf("/");
    if (slash <= 0) continue;
    const org = enc(norm.slice(0, slash));
    const repo = enc(norm.slice(slash + 1));
    const hit = layout === "worktree"
      ? tail.startsWith(`${org}-`) && tail.endsWith(`-${repo}`) && tail.length > org.length + repo.length + 2
      : tail === `${org}-${repo}`;
    if (hit) hits.set(norm, { org, repo });
  }
  if (hits.size === 1) return [...hits.keys()][0];
  if (hits.size > 1) {
    if (layout === "worktree") {
      // When every hit shares the same org, pick the unique longest matching repo
      // (for example `acme/service-bff` beats `acme/bff` for a worktree ending in `-service-bff`).
      const orgs = new Set([...hits.keys()].map((label) => label.split("/")[0]));
      if (orgs.size === 1) {
        let bestLabel: string | undefined;
        let bestLen = -1;
        let tied = false;
        for (const [label, { repo }] of hits) {
          if (repo.length > bestLen) {
            bestLabel = label;
            bestLen = repo.length;
            tied = false;
          } else if (repo.length === bestLen) {
            tied = true;
          }
        }
        if (!tied && bestLabel) return bestLabel;
      }
    }
    return undefined;
  }

  // Unambiguous worktree fallbacks when the repo is not yet in `known`.
  if (layout === "worktree") {
    const base = BASE_WORKTREE.exec(tail);
    if (base) return validProjectLabel(`${base[1]}/${restoreDotPrefix(base[2]!)}`);
    const t3 = T3_WORKTREE.exec(tail);
    if (t3) return validProjectLabel(`${t3[1]}/${restoreDotPrefix(t3[2]!)}`);
  }

  return undefined;
}

/**
 * True when an archive `project_key` points to a specific repository folder rather than a generic
 * home/workspace directory or an org root. Used to stop unresolved repo-scoped sessions from
 * falling back to another concurrent session's window or app-day project.
 */
export function isRepoScopedProjectKey(projectKey: string, known: Iterable<string> = []): boolean {
  const trimmed = projectKey.trim();
  if (trimmed === "" || trimmed === "_") return false;

  // 1. Direct `org/repo` label.
  if (!trimmed.startsWith("-") && validProjectLabel(trimmed)) return true;

  // 2. Raw or percent-encoded filesystem path.
  const path = absolutePathFromProjectKey(trimmed);
  if (path) return validProjectLabel(projectFromCwd(path, contextOfKnown(known))) !== undefined;
  if (!/^-[a-z0-9._-]+$/iu.test(trimmed)) return false;

  // 3. Lossy `-`-encoded path (Claude `-srv-...`, Pi `--srv-...--`).
  let key = trimmed.toLowerCase();
  if (key.startsWith("--") && key.endsWith("--") && key.length > 4) {
    key = `-${key.slice(2, -2)}`;
  }

  let tail: string;
  const wt = /--worktrees-([^-].*)$/u.exec(key);
  const repoLocal = wt ? /-repositories-([^-].*)$/u.exec(key.slice(0, wt.index)) : null;
  if (repoLocal) {
    tail = repoLocal[1]!;
  } else if (wt) {
    tail = wt[1]!;
  } else {
    const plain = /-repositories-([^-].*)$/u.exec(key);
    if (!plain) return false;
    tail = plain[1]!;
  }
  if (!tail.includes("-")) return false;

  // An org root whose org name contains a hyphen (e.g. `acme-co`) is not a repository path.
  for (const label of known) {
    const norm = validProjectLabel(label);
    if (!norm) continue;
    const slash = norm.indexOf("/");
    if (slash <= 0) continue;
    if (tail === enc(norm.slice(0, slash))) return false;
  }
  return true;
}

/** Alias kept for existing callers and tests. */
export const decodeClaudeProjectKey = decodeProjectKey;

/** The only label when every key decodes to the same one, else undefined (nothing decoded, or two or more projects). */
export function uniqueProject(keys: Iterable<string>, known: Iterable<string> = []): string | undefined {
  const knownList = [...known];
  const context = contextOfKnown(known);
  if (context) attachProjectContext(knownList, context);
  let only: string | undefined;
  for (const k of keys) {
    const label = decodeProjectKey(k, knownList);
    if (label === undefined) return undefined;
    if (only === undefined) only = label;
    else if (only !== label) return undefined;
  }
  return only;
}

export interface WindowBucket {
  /** A known session key prevents borrowing another account's window. */
  keyed?: boolean;
  ownIdentities?: ReadonlySet<string>;
  provider: string;
  identity: string;
  bucketMs: number;
  bucketIso: string;
  day?: string;
  dayStartMs: number;
  dayEndMs: number;
}

export interface WindowActivity {
  provider: string;
  identity: string | null;
  pool?: string | null;
  projectKey: string;
  startMs: number;
  endMs: number;
  /** Transcript activity weight (committed_bytes or shipped_bytes). */
  weight: number;
}

export interface ResolvedWindowProject {
  keyed?: boolean;
  provider: string;
  identity: string;
  bucket: string;
  day?: string;
  project: string;
}

/**
 * Picks one deterministic project from weighted active transcripts:
 *  - One distinct project always wins (even when weight is 0).
 *  - Multiple projects pick the strict leader by summed weight; a tie stays undefined (ambiguous).
 */
export function dominantWeightedProject(entries: ReadonlyArray<{ project: string; weight: number }>): string | undefined {
  if (entries.length === 0) return undefined;
  const totals = new Map<string, number>();
  for (const e of entries) {
    totals.set(e.project, (totals.get(e.project) ?? 0) + Math.max(0, e.weight));
  }
  if (totals.size === 1) return totals.keys().next().value;
  let bestProj: string | undefined;
  let bestWeight = -1;
  let tied = false;
  for (const [proj, w] of totals) {
    if (w > bestWeight) {
      bestProj = proj;
      bestWeight = w;
      tied = false;
    } else if (w === bestWeight) {
      tied = true;
    }
  }
  return !tied && bestWeight > 0 ? bestProj : undefined;
}

/**
 * Resolves active-transcript window projects for unattributed `(provider, identity, hour)` buckets.
 *
 * Priority per bucket:
 *  1. Same `(provider, identity)` overlapping `[bucket, bucket + 1h)` (returns undefined on tied ambiguity).
 *  2. Same `(provider, identity)` overlapping `[dayStart, dayEnd)` when no transcript overlapped the hour.
 *  3. Pool / shared-identity transcripts for the same `provider` (all transcripts for `gemini`, or rows with
 *     `pool` set / null `identity` / an identity that does not belong to another account's own usage):
 *     first overlapping the hour, then overlapping the day.
 * Never fabricates a project when no matching transcript exists.
 */
export function resolveWindowProjects(
  buckets: ReadonlyArray<WindowBucket>,
  activities: ReadonlyArray<WindowActivity>,
  known: Iterable<string> = [],
  ownIdentitiesByProvider: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): ResolvedWindowProject[] {
  if (buckets.length === 0 || activities.length === 0) return [];
  const knownList = [...known];
  const knownContext = contextOfKnown(known);
  if (knownContext) attachProjectContext(knownList, knownContext);
  type Decoded = { identity: string | null; pool: string | null; project: string; startMs: number; endMs: number; weight: number };
  const byProvider = new Map<string, Decoded[]>();
  for (const a of activities) {
    if (!Number.isFinite(a.startMs) || !Number.isFinite(a.endMs)) continue;
    const project = decodeProjectKey(a.projectKey, knownList);
    if (!project) continue;
    let list = byProvider.get(a.provider);
    if (!list) {
      list = [];
      byProvider.set(a.provider, list);
    }
    const startMs = Math.min(a.startMs, a.endMs);
    const endMs = Math.max(a.startMs, a.endMs);
    list.push({ identity: a.identity, pool: a.pool ?? null, project, startMs, endMs, weight: Math.max(0, a.weight) });
  }
  const overlaps = (a: Decoded, lo: number, hi: number): boolean => a.startMs < hi && a.endMs >= lo;
  const out: ResolvedWindowProject[] = [];
  for (const b of buckets) {
    const list = byProvider.get(b.provider);
    if (!list || list.length === 0) continue;
    const hourEndMs = b.bucketMs + 3_600_000;
    // A Claude file under another account is never pool evidence. A native
    // session reference requires a direct match, even within the same hour.
    if (b.provider === "claude") {
      if (b.keyed || !b.identity || b.identity === "-") continue;
      const own = list.filter(a => a.identity === b.identity && overlaps(a, b.bucketMs, hourEndMs));
      const labels = new Set(own.map(a => a.project));
      if (labels.size === 1) out.push({
        provider: b.provider, identity: b.identity, bucket: b.bucketIso, project: own[0]!.project,
        ...(b.day === undefined ? {} : { day: b.day }), ...(b.keyed === undefined ? {} : { keyed: b.keyed }),
      });
      continue;
    }
    let resolved: string | undefined;

    const sameIdHour = list.filter((a) => a.identity === b.identity && overlaps(a, b.bucketMs, hourEndMs));
    if (sameIdHour.length > 0) {
      resolved = dominantWeightedProject(sameIdHour);
    } else {
      const sameIdDay = list.filter((a) => a.identity === b.identity && overlaps(a, b.dayStartMs, b.dayEndMs));
      if (sameIdDay.length > 0) {
        resolved = dominantWeightedProject(sameIdDay);
      } else if (!b.keyed) {
        const ownIds = b.ownIdentities ?? ownIdentitiesByProvider.get(b.provider);
        const poolEligible = (a: Decoded): boolean =>
          b.provider === "gemini" ||
          (a.pool !== null && a.pool !== "") ||
          a.identity === null ||
          a.identity === "" ||
          !(ownIds?.has(a.identity) ?? false);
        const poolHour = list.filter((a) => poolEligible(a) && overlaps(a, b.bucketMs, hourEndMs));
        if (poolHour.length > 0) {
          resolved = dominantWeightedProject(poolHour);
        } else {
          const poolDay = list.filter((a) => poolEligible(a) && overlaps(a, b.dayStartMs, b.dayEndMs));
          if (poolDay.length > 0) resolved = dominantWeightedProject(poolDay);
        }
      }
    }

    if (resolved) {
      out.push({
        provider: b.provider,
        identity: b.identity,
        bucket: b.bucketIso,
        ...(b.day !== undefined ? { day: b.day } : {}),
        ...(b.keyed !== undefined ? { keyed: b.keyed } : {}),
        project: resolved,
      });
    }
  }
  return out;
}

/** All providers whose transcript archive `project_key` (when not `_`) can carry a folder or project label. */
export const ARCHIVE_PROJECT_TOOLS: readonly string[] = [
  "claude",
  "codex",
  "gemini",
  "kimi",
  "grok",
  "zai",
  "opencode",
  "subq",
  "pi",
];
