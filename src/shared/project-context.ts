import { validProjectLabel, type ProjectKnowledge } from "./project-label.ts";

/**
 * Evidence that turns a working folder into an `org/repo` label when its path alone does not say so. Every source is explicit
 * (a header label, a git remote, an app default project or a canonical `repositories/<org>/<repo>` path); nothing here is learned
 * from a rolled-up or guessed label, so a wrong label can never feed itself.
 *
 *  - `repoOwners`: repository name -> owner, only when exactly ONE known owner has that repository. A repo-local worktree
 *    (`<repo>/.worktrees/<task>/...`) names its repository by the folder before `.worktrees`, so it resolves only through this map.
 *  - `cwdIndex`: a learned working folder -> label lookup (`buildCwdPrefixIndex`).
 */
export interface ProjectContext extends ProjectKnowledge {
  readonly knownOrgs: ReadonlySet<string>;
  readonly explicitLabels: ReadonlySet<string>;
  readonly repoOwners: ReadonlyMap<string, string>;
  readonly cwdIndex?: CwdPrefixIndex;
}

/** A working-folder lookup learned from explicit sessions. */
export interface CwdPrefixIndex {
  /** Number of folders the index may answer for. */
  readonly size: number;
  /** The label of `cwd` (or of the nearest learned folder above it), else undefined. Never a guess. */
  lookup(cwd: string): string | undefined;
}

/** A folder that is a login or a root, never a project: `/`, `/home/<user>`, `/Users/<user>`, `/root`, or one or two segments. */
const MIN_DEPTH = 3;
const HOME_SHAPE = /^\/(?:Users|home)\/[^/]+$/u;

const segmentsOf = (cwd: string): string[] | undefined => {
  const trimmed = cwd.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const parts = trimmed.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) return undefined;
  return parts;
};

const prefixOf = (parts: readonly string[], depth: number): string => `/${parts.slice(0, depth).join("/")}`;

const usableRoot = (parts: readonly string[]): boolean => parts.length >= MIN_DEPTH && !HOME_SHAPE.test(prefixOf(parts, parts.length));

/**
 * Builds the lookup from sessions that carry an explicit label. A folder is answered only when:
 *  - an explicit session ran in exactly that folder, and
 *  - EVERY explicit session in or below it agrees on one label (a folder shared by two labels is ambiguous: no answer), and
 *  - it is not a home folder or a root (fewer than three segments).
 * A lookup walks up from the asked folder and answers with the nearest such folder.
 */
export function buildCwdPrefixIndex(entries: Iterable<{ cwd: string; label: string }>): CwdPrefixIndex {
  const labelsBelow = new Map<string, Set<string>>();
  const roots = new Set<string>();
  for (const entry of entries) {
    const label = validProjectLabel(entry.label);
    const parts = segmentsOf(entry.cwd);
    if (label === undefined || parts === undefined || parts.length === 0) continue;
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const prefix = prefixOf(parts, depth);
      let set = labelsBelow.get(prefix);
      if (set === undefined) {
        set = new Set<string>();
        labelsBelow.set(prefix, set);
      }
      set.add(label);
    }
    if (usableRoot(parts)) roots.add(prefixOf(parts, parts.length));
  }
  const answers = new Map<string, string>();
  for (const root of roots) {
    const labels = labelsBelow.get(root);
    if (labels?.size === 1) answers.set(root, [...labels][0]!);
  }
  return {
    size: answers.size,
    lookup(cwd: string): string | undefined {
      if (answers.size === 0) return undefined;
      const parts = segmentsOf(cwd);
      if (parts === undefined) return undefined;
      for (let depth = parts.length; depth >= MIN_DEPTH; depth -= 1) {
        const hit = answers.get(prefixOf(parts, depth));
        if (hit !== undefined) return hit;
      }
      return undefined;
    },
  };
}

/** Builds the context from explicit labels (and, optionally, explicit sessions' folders). */
export function buildProjectContext(input: { explicitLabels: Iterable<string>; cwdEntries?: Iterable<{ cwd: string; label: string }> }): ProjectContext {
  const explicitLabels = new Set<string>();
  const knownOrgs = new Set<string>();
  const ownersByRepo = new Map<string, Set<string>>();
  for (const raw of input.explicitLabels) {
    const label = validProjectLabel(raw);
    if (label === undefined) continue;
    explicitLabels.add(label);
    const parts = label.split("/");
    const org = parts[0]!;
    const repo = parts[parts.length - 1]!;
    knownOrgs.add(org);
    let owners = ownersByRepo.get(repo);
    if (owners === undefined) {
      owners = new Set<string>();
      ownersByRepo.set(repo, owners);
    }
    owners.add(org);
  }
  const repoOwners = new Map<string, string>();
  for (const [repo, owners] of ownersByRepo) if (owners.size === 1) repoOwners.set(repo, [...owners][0]!);
  const knowledge: ProjectKnowledge = { knownOrgs, explicitLabels };
  const plausible = [...(input.cwdEntries ?? [])].filter((entry) => validProjectLabel(entry.label, knowledge) !== undefined);
  const cwdIndex = plausible.length > 0 ? buildCwdPrefixIndex(plausible) : undefined;
  return { knownOrgs, explicitLabels, repoOwners, ...(cwdIndex === undefined ? {} : { cwdIndex }) };
}

const CONTEXT = Symbol.for("ais.projectContext");

/** Attaches the context to a known-label list, so every function that takes `known` can read it with `contextOfKnown`. */
export function attachProjectContext<T extends object>(known: T, context: ProjectContext): T {
  Object.defineProperty(known, CONTEXT, { value: context, enumerable: false, configurable: true });
  return known;
}

/** The context attached to a known-label list or index, else undefined. */
export function contextOfKnown(known: unknown): ProjectContext | undefined {
  return known !== null && typeof known === "object" ? ((known as Record<symbol, unknown>)[CONTEXT] as ProjectContext | undefined) : undefined;
}

/** Folder names that are never a repository name, whatever the owner map says. */
const GENERIC_FOLDERS = new Set([
  "apps", "app", "packages", "src", "lib", "libs", "web", "api", "docs", "doc", "test", "tests", "tmp", "temp", "home", "users", "user",
  "projects", "project", "code", "work", "repos", "repositories", "scripts", "build", "dist", "data", "config", "server", "client",
  "frontend", "backend", "core", "common", "utils", "shared", "tools", "mods", "image", "images", "infra", "bin", "opt", "srv", "var",
  "mnt", "media", "storage", "desktop", "documents", "downloads", "workspace", "workspaces", "worktrees", "main", "master",
]);
const MIN_UNIQUE_OWNER_NAME = 4;

/**
 * The lowest-confidence folder evidence, used ONLY by the recovery pass and reported under its own category: a working folder that holds
 * one segment equal to a repository name that exactly ONE known owner has (`ProjectContext.repoOwners`, built from explicit sources).
 * It never answers for a root or home folder, a short or generic segment, or a folder with two different matching repositories.
 */
export function labelFromUniqueOwnerFolder(cwd: string, context: ProjectContext | undefined): string | undefined {
  if (context === undefined || context.repoOwners.size === 0) return undefined;
  const parts = segmentsOf(cwd);
  if (parts === undefined || !usableRoot(parts)) return undefined;
  const labels = new Set<string>();
  for (const raw of parts) {
    const segment = raw.toLowerCase();
    if (segment.length < MIN_UNIQUE_OWNER_NAME || GENERIC_FOLDERS.has(segment)) continue;
    const owner = context.repoOwners.get(segment);
    if (owner !== undefined) labels.add(`${owner}/${segment}`);
  }
  if (labels.size !== 1) return undefined;
  return validProjectLabel([...labels][0], context);
}
