import { NO_PROJECT_LABEL } from "./usage-projects";
import type { GatewayAgentProject, GatewayAgents } from "../types/api";

export const NOT_LISTED_BY_GATEWAY_LABEL = "(not listed by gateway)";

export interface RunningAgentsProjectRow {
  /** Normalized project label (`org/repo`), or null for unattributed / unlisted running agents. */
  project: string | null;
  /** Display label: the project string, `NO_PROJECT_LABEL` when unattributed, or `NOT_LISTED_BY_GATEWAY_LABEL` when omitted due to truncation. */
  label: string;
  /** GitHub owner/org extracted from `org/repo` for icon lookup, or null. */
  org: string | null;
  /** Total running agents attributed to this project (`working + waiting + idle`, or unknown state when `isUnlisted` is true). */
  total: number;
  working: number;
  waiting: number;
  idle: number;
  /** Share of all running agents in `[0, 1]`. */
  share: number;
  isUnattributed: boolean;
  isUnlisted: boolean;
}

export interface RunningAgentsByProjectModel {
  total: number | null;
  rows: RunningAgentsProjectRow[];
  /** Exact sum of `rows.map((r) => r.total)`. Always equals `total` when `total !== null`. */
  sumOfRows: number;
  error: string | null;
}

function normalizeProject(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function orgOfProject(project: string | null): string | null {
  if (!project || project.startsWith("/")) return null;
  const slash = project.indexOf("/");
  if (slash <= 0) return null;
  const owner = project.slice(0, slash).trim();
  return owner === "" ? null : owner;
}

function mergeBucket(
  buckets: Map<string, GatewayAgentProject>,
  rawProject: string | null | undefined,
  total: number,
  working: number,
  waiting: number,
  idle: number,
  unlisted = false,
): void {
  const project = unlisted ? null : normalizeProject(rawProject);
  const key = unlisted ? "__unlisted__" : (project ?? "");
  const existing = buckets.get(key);
  if (existing) {
    existing.total += total;
    existing.working += working;
    existing.waiting += waiting;
    existing.idle += idle;
  } else {
    buckets.set(key, unlisted ? { project: null, unlisted: true, total, working, waiting, idle } : { project, total, working, waiting, idle });
  }
}

/**
 * Pure aggregation of live running agents by project.
 *
 * Strict invariants:
 * - Every distinct project is listed individually (NEVER grouped into an "Other" bucket).
 * - Unattributed agents are counted honestly under `NO_PROJECT_LABEL` (`"(no project reported)"`).
 * - Agents omitted when the gateway truncated its session list (`truncated`) have unknown
 *   project and state and are counted separately under `NOT_LISTED_BY_GATEWAY_LABEL`
 *   (`"(not listed by gateway)"`).
 * - Whenever `gateway.total !== null`, `sumOfRows === gateway.total`.
 */
export function buildRunningAgentsByProject(
  gateway: GatewayAgents | undefined,
): RunningAgentsByProjectModel {
  if (!gateway) {
    return { total: null, rows: [], sumOfRows: 0, error: "The console API did not answer." };
  }
  if (gateway.total === null) {
    return {
      total: null,
      rows: [],
      sumOfRows: 0,
      error: gateway.error ?? "the gateway sessions cannot be read",
    };
  }
  const total = Math.max(0, gateway.total);
  if (total === 0) {
    return { total: 0, rows: [], sumOfRows: 0, error: null };
  }

  const buckets = new Map<string, GatewayAgentProject>();
  if (Array.isArray(gateway.projects) && gateway.projects.length > 0) {
    for (const entry of gateway.projects) {
      const count = Number.isFinite(entry.total) && entry.total > 0 ? Math.trunc(entry.total) : 0;
      if (count <= 0) continue;
      const working = Number.isFinite(entry.working) && entry.working > 0 ? Math.trunc(entry.working) : 0;
      const waiting = Number.isFinite(entry.waiting) && entry.waiting > 0 ? Math.trunc(entry.waiting) : 0;
      const idle = Number.isFinite(entry.idle) && entry.idle > 0 ? Math.trunc(entry.idle) : 0;
      mergeBucket(buckets, entry.project, count, working, waiting, idle, entry.unlisted === true);
    }
  } else {
    for (const s of gateway.sessions ?? []) {
      const working = s.state === "working" ? 1 : 0;
      const waiting = working === 1 ? 0 : 1;
      mergeBucket(buckets, s.project, 1, working, waiting, 0);
    }
    for (const p of gateway.idle ?? []) {
      mergeBucket(buckets, p.project, 1, 0, 0, 1);
    }
  }

  let sum = 0;
  for (const b of buckets.values()) sum += b.total;
  const remainder = total - sum;
  if (remainder > 0) {
    if (gateway.truncated) {
      mergeBucket(buckets, null, remainder, 0, 0, 0, true);
    } else {
      mergeBucket(buckets, null, remainder, 0, remainder, 0);
    }
    sum += remainder;
  }

  const rows: RunningAgentsProjectRow[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.unlisted && !b.unlisted) return 1;
      if (!a.unlisted && b.unlisted) return -1;
      if (a.project === null && b.project !== null) return 1;
      if (a.project !== null && b.project === null) return -1;
      return b.total - a.total || b.working - a.working || (a.project ?? "").localeCompare(b.project ?? "");
    })
    .map((b) => {
      const isUnlisted = b.unlisted === true;
      const isUnattributed = !isUnlisted && b.project === null;
      return {
        project: b.project,
        label: isUnlisted ? NOT_LISTED_BY_GATEWAY_LABEL : (b.project ?? NO_PROJECT_LABEL),
        org: orgOfProject(b.project),
        total: b.total,
        working: b.working,
        waiting: b.waiting,
        idle: b.idle,
        share: total > 0 ? b.total / total : 0,
        isUnattributed,
        isUnlisted,
      };
    });

  return { total, rows, sumOfRows: sum, error: null };
}
