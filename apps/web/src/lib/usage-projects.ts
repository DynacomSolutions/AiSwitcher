import { withinRange, type UsageDayRange } from "./usage-period";
import type { UsageProjectRow } from "../types/api";

export type ProjectGrouping = "project" | "repo" | "org";

/** The label of requests that reported no project (old rows, tools that send none). Honest, never a made-up project. */
export const NO_PROJECT_LABEL = "(no project reported)";
/** The label of exact non-repo folder paths when grouped by org. */
export const FOLDERS_GROUP_LABEL = "Folders";

/** True when a project label is an exact absolute folder path rather than an `org/repo` slug. */
export function isFolderProject(label: string | undefined): boolean {
  return typeof label === "string" && label.startsWith("/");
}

export interface ProjectFilters {
  provider: string;
  identity: string;
}

const PROJECT_PROVIDER_ALIASES: Record<string, string> = {
  anthropic: "claude",
  claude: "claude",
  openai: "codex",
  codex: "codex",
  "aws-bedrock": "bedrock",
  aws_bedrock: "bedrock",
  bedrock: "bedrock",
  google: "gemini",
  gemini: "gemini",
  xai: "grok",
  grok: "grok",
  "opencode-go": "opencode",
  opencode_go: "opencode",
  opencode: "opencode",
  moonshot: "kimi",
  kimi: "kimi",
  "z-ai": "zai",
  "z.ai": "zai",
  zai: "zai",
};

/** Normalises Usage UI and gateway provider names so filters match across aliases. */
export function normalizeProjectProvider(provider: string): string {
  const key = provider.trim().toLowerCase();
  return PROJECT_PROVIDER_ALIASES[key] ?? key;
}

/** Filter the rows by provider, identity and the inclusive usage range. */
export function filterProjectRows(rows: UsageProjectRow[], filters: ProjectFilters, range: UsageDayRange): UsageProjectRow[] {
  const targetProvider = filters.provider === "all" ? "all" : normalizeProjectProvider(filters.provider);
  return rows.filter((row) =>
    (targetProvider === "all" || normalizeProjectProvider(row.provider) === targetProvider) &&
    (filters.identity === "all" || row.identity === filters.identity) &&
    withinRange(row.date, range));
}

export interface GroupRow {
  key: string;
  label: string;
  /** Muted second line (full path, host or repo count). */
  sub?: string;
  title?: string;
  noRemote: boolean;
  /** Every underlying directory is gone from this host. */
  missing: boolean;
  turns: number;
  input: number;
  output: number;
  cache: number;
  cost: number;
  lastUsedAt: string | null;
}

function lastSegment(path: string, name?: string): string {
  if (name && path.startsWith("-")) return name; // an undecodable Claude key is not a readable path
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Aggregate rows into the chosen grouping, biggest cost first. */
export function groupProjects(rows: UsageProjectRow[], grouping: ProjectGrouping): GroupRow[] {
  const ledgerGroups = new Set<string>();
  const groups = new Map<string, GroupRow & { paths: Set<string>; repos: Set<string>; folders: Set<string>; present: number; rows: number; lastMs: number }>();
  for (const p of rows) {
    let key: string;
    let label: string;
    let sub: string | undefined;
    let title: string | undefined;
    let noRemote = false;
    if (p.source === "ledger") {
      // A ledger row holds either a repository label (`org/repo`) or an exact absolute folder path (`/path`).
      const projectLabel = p.project ?? p.repo ?? "";
      const folder = isFolderProject(projectLabel);
      const org = folder ? "" : (p.org ?? "");
      if (grouping === "org") {
        if (folder) {
          key = "folders";
          label = FOLDERS_GROUP_LABEL;
          noRemote = true;
        } else {
          key = org !== "" ? `org:${org}` : "none";
          label = org !== "" ? org : NO_PROJECT_LABEL;
        }
      } else {
        key = `ledger:${projectLabel}`;
        label = projectLabel !== "" ? projectLabel : NO_PROJECT_LABEL;
        noRemote = folder;
      }
    } else if (grouping === "project") {
      key = p.path;
      label = p.path === "" ? "(no working directory)" : lastSegment(p.path, p.name);
      sub = p.path === "" ? undefined : p.repo ? `${p.repo}${p.inferred ? " (inferred from folder name)" : ""} · ${p.path}` : p.path;
      title = p.path || undefined;
    } else if (grouping === "repo") {
      if (p.repo) {
        key = `repo:${p.host ?? ""}/${p.repo}`;
        label = p.repo;
        sub = p.host;
        title = p.host ? `${p.host}/${p.repo}` : p.repo;
      } else {
        key = `path:${p.path}`;
        label = p.path === "" ? "(no working directory)" : lastSegment(p.path, p.name);
        sub = p.path || undefined;
        title = p.path || undefined;
        noRemote = true;
      }
    } else {
      key = p["org"] ? `org:${p["org"]}` : "none";
      label = p["org"] ?? "(no git remote)";
      noRemote = !p["org"];
    }
    let row = groups.get(key);
    if (!row) {
      row = {
        key, label, sub, title, noRemote, missing: false,
        turns: 0, input: 0, output: 0, cache: 0, cost: 0, lastUsedAt: null,
        paths: new Set(), repos: new Set(), folders: new Set(), present: 0, rows: 0, lastMs: 0,
      };
      groups.set(key, row);
    }
    row.turns += p.messages;
    row.input += p.input;
    row.output += p.output;
    row.cache += p.cacheRead + p.cacheWrite;
    row.cost += p.cost;
    row.lastMs = Math.max(row.lastMs, p.lastMs);
    row.paths.add(p.path);
    const ledgerProject = p.source === "ledger" ? (p.project ?? p.repo ?? "") : "";
    if (isFolderProject(ledgerProject)) row.folders.add(ledgerProject);
    else if (p.repo) row.repos.add(p.repo);
    if (p.source === "ledger") ledgerGroups.add(key);
    row.rows += 1;
    if (p.source !== "missing") row.present += 1;
  }
  const out = [...groups.values()].map((g) => {
    if (ledgerGroups.has(g.key)) {
      if (grouping === "org") {
        g.sub = g.repos.size > 0
          ? `${g.repos.size} ${g.repos.size === 1 ? "repository" : "repositories"}`
          : g.folders.size > 0
            ? `${g.folders.size} ${g.folders.size === 1 ? "folder" : "folders"}`
            : undefined;
      } else {
        g.sub = undefined;
      }
    } else if (grouping === "org" && g.rows > 0) {
      const n = g.repos.size;
      g.sub = n > 0 ? `${n} ${n === 1 ? "repository" : "repositories"}` : `${g.paths.size} ${g.paths.size === 1 ? "directory" : "directories"}`;
    } else if (grouping === "repo" && g.paths.size > 1) {
      g.sub = `${g.sub ? `${g.sub} · ` : ""}${g.paths.size} directories`;
    }
    g.missing = g.present === 0;
    g.lastUsedAt = g.lastMs > 0 ? new Date(g.lastMs).toISOString() : null;
    return g;
  });
  return out.sort((a, b) => b.cost - a.cost || b.turns - a.turns || a.label.localeCompare(b.label));
}

export function projectTotals(rows: readonly GroupRow[]): { tokens: number; count: number; cost: number } {
  return rows.reduce((total, row) => ({
    tokens: total.tokens + row.input + row.output + row.cache,
    count: total.count + row.turns,
    cost: total.cost + row.cost,
  }), { tokens: 0, count: 0, cost: 0 });
}

/** The notes under a ledger answer: where project data starts, a rollup that is still catching up, older days left out, unpriced requests. */
export function ledgerNotes(
  data: { projectDataFrom?: string | null; complete?: boolean; truncatedBefore?: string },
  unpriced: number,
  /** Models in use that the price table cannot price (provider/model). The note names them. */
  unpricedModels: readonly string[] = [],
): string[] {
  const notes: string[] = [
    data.projectDataFrom
      ? `Project data starts on ${data.projectDataFrom}. Earlier requests, and tools that do not report a project, show as ${NO_PROJECT_LABEL}.`
      : `No project reported yet. Requests show as ${NO_PROJECT_LABEL} until agents start through an updated wrapper.`,
  ];
  if (data.complete === false) notes.push("The rollup is still catching up.");
  if (data.truncatedBefore) notes.push(`Days before ${data.truncatedBefore} are left out because the answer is too large.`);
  if (unpriced > 0) {
    const named = unpricedModels.length > 0
      ? ` Models with no price: ${unpricedModels.join(", ")}.`
      : " The gateway prices stored requests in the background, so this number falls as that work runs.";
    notes.push(`${unpriced.toLocaleString("en-GB")} requests have no price, so their cost is not in the totals.${named}`);
  }
  return notes;
}
