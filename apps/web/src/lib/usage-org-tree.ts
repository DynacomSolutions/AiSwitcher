import { groupProjects, isFolderProject, type GroupRow } from "./usage-projects";
import type { UsageProjectRow } from "../types/api";

/** The owner part of a repository label (`org/repo`), or "" when there is none (including exact folder paths). */
function ownerOf(p: UsageProjectRow): string {
  const repo = p.project ?? p.repo ?? "";
  if (isFolderProject(repo)) return "";
  if (p.org && !isFolderProject(p.org)) return p.org;
  const slash = repo.indexOf("/");
  return slash > 0 ? repo.slice(0, slash) : "";
}

/** One org of the Repos tree. Its totals are the sums of its repos. */
export interface OrgNode {
  key: string;
  org: string;
  /** The repos of this org, biggest cost first. */
  repos: GroupRow[];
  turns: number;
  input: number;
  output: number;
  cache: number;
  cost: number;
  lastUsedAt: string | null;
}

export interface OrgTree {
  /** Orgs with a known owner, biggest cost first. */
  orgs: OrgNode[];
  /** Rows with no owner (no project reported, no git remote). They get no avatar and no parent, and show after the orgs. */
  unattributed: GroupRow[];
}

/** Group repository rows under their org. Org totals are exact sums of the child rows, so the tree adds up to the flat list. */
export function buildOrgTree(rows: UsageProjectRow[]): OrgTree {
  const byOrg = new Map<string, UsageProjectRow[]>();
  const loose: UsageProjectRow[] = [];
  for (const p of rows) {
    const owner = ownerOf(p);
    if (owner === "") {
      loose.push(p);
      continue;
    }
    const list = byOrg.get(owner);
    if (list) list.push(p);
    else byOrg.set(owner, [p]);
  }
  const orgs = [...byOrg.entries()].map(([org, list]): OrgNode => {
    const repos = groupProjects(list, "repo");
    let lastMs = 0;
    for (const r of repos) if (r.lastUsedAt) lastMs = Math.max(lastMs, Date.parse(r.lastUsedAt));
    return {
      key: `org:${org}`,
      org,
      repos,
      turns: repos.reduce((s, r) => s + r.turns, 0),
      input: repos.reduce((s, r) => s + r.input, 0),
      output: repos.reduce((s, r) => s + r.output, 0),
      cache: repos.reduce((s, r) => s + r.cache, 0),
      cost: repos.reduce((s, r) => s + r.cost, 0),
      lastUsedAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
    };
  });
  orgs.sort((a, b) => b.cost - a.cost || b.turns - a.turns || a.org.localeCompare(b.org));
  return { orgs, unattributed: groupProjects(loose, "repo") };
}

/** True for a name GitHub can serve an avatar for. */
export function isGithubSlug(org: string): boolean {
  return /^[a-zA-Z0-9-]+$/.test(org);
}

/** The avatar URL of a GitHub org, or null when the name is not a GitHub slug. */
export function githubAvatarUrl(org: string): string | null {
  return isGithubSlug(org) ? `https://github.com/${encodeURIComponent(org)}.png?size=64` : null;
}

/** The letters of the fallback badge. */
export function orgInitials(org: string): string {
  const letters = org.replace(/[^a-zA-Z0-9]/g, "");
  return (letters.slice(0, 2) || "?").toUpperCase();
}

/** Toggle one org. `collapsed` holds the collapsed keys, so the default (an empty set) is every org expanded. */
export function toggleCollapsed(collapsed: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(collapsed);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function collapseAll(tree: OrgTree): Set<string> {
  return new Set(tree.orgs.map((o) => o.key));
}

/** The old Orgs tab was folded into Repos. Returns the segment that replaces a legacy one, else null. */
export function legacyUsageTab(tab: string | undefined): string | null {
  return tab === "orgs" ? "repos" : null;
}

/** What the avatar shows: the GitHub image, or the monogram when the name is no GitHub slug or the image failed to load. */
export function avatarView(org: string, failed: boolean): { kind: "image"; url: string } | { kind: "monogram"; text: string } {
  const url = githubAvatarUrl(org);
  return url && !failed ? { kind: "image", url } : { kind: "monogram", text: orgInitials(org) };
}
