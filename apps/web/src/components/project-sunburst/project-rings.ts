/** Pure 2-ring Org -> Repo sunburst model, layout, and colour assignment. No React imports. */
import {
  buildRunningAgentsByProject,
  NOT_LISTED_BY_GATEWAY_LABEL,
  type RunningAgentsProjectRow,
} from "../../lib/running-agents-projects.ts";
import { NO_PROJECT_LABEL } from "../../lib/usage-projects.ts";
import type { GatewayAgents } from "../../types/api.ts";
import { inkOn, mixColour } from "../agents-sunburst/contrast.ts";
import {
  CENTRE,
  MIN_NODE_ANGLE,
  percent,
  RADIUS,
  RING_GAP,
  TAU,
} from "../agents-sunburst/geometry.ts";
import { colourAt, type SunburstMode } from "../agents-sunburst/palette.ts";

/** Inner org ring outer boundary as a fraction of `RADIUS` (outer repo ring runs to `1.0`). */
export const PROJECT_ORG_RING_END = 0.73;

/** Minimum angle of an outer repo arc inside its parent org span (radians, ~3.4 deg). */
export const MIN_REPO_ANGLE = 0.06;

/** Per-repo angular budget used when computing minimum org spans (radians). */
const MIN_ORG_REPO_FLOOR = 0.025;

/** Default stroke width between sunburst arcs in viewBox units. */
export const MAX_PROJECT_ARC_STROKE = 0.9;

/** Control-character prefixed keys so real orgs with matching labels never collide. */
export const UNATTRIBUTED_ORG_KEY = "\u0001unattributed";
export const UNLISTED_ORG_KEY = "\u0001unlisted";

export type ProjectOrgKind = "org" | "single" | "unattributed" | "unlisted";
export type ProjectArcKind = "org" | "repo";

export interface ProjectRepoSlice {
  /** Unique key within the parent org (full project string or special key). */
  key: string;
  /** Short repo label for the outer arc (e.g. `AiSwitcher`), or full label for single/special entries. */
  label: string;
  /** Full display label (e.g. `DynacomSolutions/AiSwitcher`, `(no project reported)`). */
  fullLabel: string;
  total: number;
  working: number;
  waiting: number;
  idle: number;
  share: number;
  isUnattributed: boolean;
  isUnlisted: boolean;
}

export interface ProjectOrgSlice {
  key: string;
  /** Display label for the inner org arc. */
  label: string;
  /** GitHub org string for `OrgAvatar`, or `null` for non-org entries. */
  avatarOrg: string | null;
  kind: ProjectOrgKind;
  total: number;
  working: number;
  waiting: number;
  idle: number;
  share: number;
  repos: ProjectRepoSlice[];
}

export interface ProjectSunburstModel {
  total: number | null;
  orgs: ProjectOrgSlice[];
  /** Exact sum of `orgs.map((o) => o.total)`. Always equals `total` when `total !== null`. */
  sumOfOrgs: number;
  /** Exact sum of all outer repo slices across all orgs. Always equals `total` when `total !== null`. */
  sumOfRepos: number;
  /** Count of named org/single slices (excludes unattributed & unlisted). */
  orgCount: number;
  /** Count of distinct outer repo slices across all orgs. */
  repoCount: number;
  /** True when the gateway reported truncation and some agents are omitted. */
  hasUnlisted: boolean;
  error: string | null;
}

export interface ProjectArcShape {
  kind: ProjectArcKind;
  key: string;
  orgKey: string;
  orgLabel: string;
  avatarOrg: string | null;
  orgKind: ProjectOrgKind;
  label: string;
  fullLabel: string;
  total: number;
  working: number;
  waiting: number;
  idle: number;
  repoCount: number;
  isUnattributed: boolean;
  isUnlisted: boolean;
  /** Radians from 12 o'clock, clockwise. */
  start: number;
  end: number;
  inner: number;
  outer: number;
}

export interface ProjectArcRef {
  kind: ProjectArcKind;
  orgKey: string;
  key: string;
}

export interface ProjectArcPaint {
  fill: string;
  ink: string;
}

const NEUTRAL_PALETTE = {
  dark: { unattributed: "#6E747D", unlisted: "#4F5660" },
  light: { unattributed: "#9AA1AC", unlisted: "#C7CDD6" },
} as const satisfies Record<SunburstMode, { unattributed: string; unlisted: string }>;

const KIND_ORDER: Record<ProjectOrgKind, number> = {
  org: 0,
  single: 1,
  unattributed: 2,
  unlisted: 3,
};

function classifyProjectRow(row: RunningAgentsProjectRow): {
  orgKey: string;
  orgLabel: string;
  avatarOrg: string | null;
  orgKind: ProjectOrgKind;
  repoKey: string;
  repoLabel: string;
  fullLabel: string;
} {
  if (row.isUnlisted) {
    return {
      orgKey: UNLISTED_ORG_KEY,
      orgLabel: NOT_LISTED_BY_GATEWAY_LABEL,
      avatarOrg: null,
      orgKind: "unlisted",
      repoKey: UNLISTED_ORG_KEY,
      repoLabel: NOT_LISTED_BY_GATEWAY_LABEL,
      fullLabel: NOT_LISTED_BY_GATEWAY_LABEL,
    };
  }
  if (row.isUnattributed || !row.project) {
    return {
      orgKey: UNATTRIBUTED_ORG_KEY,
      orgLabel: NO_PROJECT_LABEL,
      avatarOrg: null,
      orgKind: "unattributed",
      repoKey: UNATTRIBUTED_ORG_KEY,
      repoLabel: NO_PROJECT_LABEL,
      fullLabel: NO_PROJECT_LABEL,
    };
  }
  const project = row.project.trim();
  // Leading "/" (folder path) or no "/" (single-segment project name):
  // use the project string itself as both inner org label and outer repo label.
  if (project.startsWith("/") || !project.includes("/")) {
    return {
      orgKey: `single:${project}`,
      orgLabel: project,
      avatarOrg: null,
      orgKind: "single",
      repoKey: project,
      repoLabel: project,
      fullLabel: project,
    };
  }
  const slash = project.indexOf("/");
  const org = project.slice(0, slash).trim();
  const repo = project.slice(slash + 1).trim();
  if (!org) {
    return {
      orgKey: `single:${project}`,
      orgLabel: project,
      avatarOrg: null,
      orgKind: "single",
      repoKey: project,
      repoLabel: project,
      fullLabel: project,
    };
  }
  return {
    orgKey: `org:${org}`,
    orgLabel: org,
    avatarOrg: org,
    orgKind: "org",
    repoKey: project,
    repoLabel: repo || project,
    fullLabel: project,
  };
}

/**
 * Pure 2-ring (`Org -> Repo`) sunburst model built from `GET /api/processes`'s `gateway` payload.
 *
 * Strict invariants:
 * - Every distinct org and every distinct repo gets its own slice (never grouped into "Other"/"Misc").
 * - `sumOfOrgs === total` and `sumOfRepos === total` whenever `total !== null`.
 * - Unattributed agents (`project === null`) are kept in `(no project reported)`.
 * - Truncated remainder agents are kept separately in `(not listed by gateway)`.
 * - Single-segment project names without `/` use the project string as both org and repo label.
 */
export function buildProjectSunburstModel(gateway: GatewayAgents | undefined): ProjectSunburstModel {
  const flat = buildRunningAgentsByProject(gateway);
  if (flat.total === null) {
    return {
      total: null,
      orgs: [],
      sumOfOrgs: 0,
      sumOfRepos: 0,
      orgCount: 0,
      repoCount: 0,
      hasUnlisted: false,
      error: flat.error,
    };
  }
  const total = flat.total;
  if (total === 0) {
    return {
      total: 0,
      orgs: [],
      sumOfOrgs: 0,
      sumOfRepos: 0,
      orgCount: 0,
      repoCount: 0,
      hasUnlisted: false,
      error: null,
    };
  }

  interface OrgAcc {
    key: string;
    label: string;
    avatarOrg: string | null;
    kind: ProjectOrgKind;
    total: number;
    working: number;
    waiting: number;
    idle: number;
    repos: Map<string, ProjectRepoSlice>;
  }

  const orgMap = new Map<string, OrgAcc>();

  for (const row of flat.rows) {
    const info = classifyProjectRow(row);
    let orgAcc = orgMap.get(info.orgKey);
    if (!orgAcc) {
      orgAcc = {
        key: info.orgKey,
        label: info.orgLabel,
        avatarOrg: info.avatarOrg,
        kind: info.orgKind,
        total: 0,
        working: 0,
        waiting: 0,
        idle: 0,
        repos: new Map(),
      };
      orgMap.set(info.orgKey, orgAcc);
    }
    orgAcc.total += row.total;
    orgAcc.working += row.working;
    orgAcc.waiting += row.waiting;
    orgAcc.idle += row.idle;

    const existingRepo = orgAcc.repos.get(info.repoKey);
    if (existingRepo) {
      existingRepo.total += row.total;
      existingRepo.working += row.working;
      existingRepo.waiting += row.waiting;
      existingRepo.idle += row.idle;
      existingRepo.share = total > 0 ? existingRepo.total / total : 0;
    } else {
      orgAcc.repos.set(info.repoKey, {
        key: info.repoKey,
        label: info.repoLabel,
        fullLabel: info.fullLabel,
        total: row.total,
        working: row.working,
        waiting: row.waiting,
        idle: row.idle,
        share: total > 0 ? row.total / total : 0,
        isUnattributed: row.isUnattributed,
        isUnlisted: row.isUnlisted,
      });
    }
  }

  const orgs: ProjectOrgSlice[] = [...orgMap.values()]
    .sort((a, b) => {
      if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) {
        return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      }
      return b.total - a.total || b.working - a.working || a.label.localeCompare(b.label);
    })
    .map((o) => {
      const repos = [...o.repos.values()].sort(
        (a, b) => b.total - a.total || b.working - a.working || a.label.localeCompare(b.label),
      );
      return {
        key: o.key,
        label: o.label,
        avatarOrg: o.avatarOrg,
        kind: o.kind,
        total: o.total,
        working: o.working,
        waiting: o.waiting,
        idle: o.idle,
        share: total > 0 ? o.total / total : 0,
        repos,
      };
    });

  let sumOfOrgs = 0;
  let sumOfRepos = 0;
  let orgCount = 0;
  let repoCount = 0;
  let hasUnlisted = false;
  for (const org of orgs) {
    sumOfOrgs += org.total;
    if (org.kind === "org" || org.kind === "single") orgCount += 1;
    if (org.kind === "unlisted") hasUnlisted = true;
    for (const repo of org.repos) {
      sumOfRepos += repo.total;
      if (!repo.isUnattributed && !repo.isUnlisted) repoCount += 1;
    }
  }

  return {
    total,
    orgs,
    sumOfOrgs,
    sumOfRepos,
    orgCount,
    repoCount,
    hasUnlisted,
    error: null,
  };
}

/**
 * Allocate angles summing strictly to `totalAngle`, lifting small items to their minimum
 * floors (scaled down proportionally if floors exceed half of `totalAngle`) while scaling
 * larger items proportionally to make room.
 */
export function allocateBoundedAngles(
  spans: ReadonlyArray<number>,
  totalAngle: number,
  minAngles: number | ReadonlyArray<number>,
): number[] {
  const positive = spans.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = positive.reduce((s, v) => s + v, 0);
  if (positive.length === 0 || total <= 0 || totalAngle <= 0) {
    return positive.map(() => 0);
  }
  const rawFloors = positive.map((_, i) => {
    const f = typeof minAngles === "number" ? minAngles : (minAngles[i] ?? 0);
    return Number.isFinite(f) && f > 0 ? f : 0;
  });
  const floorSum = rawFloors.reduce((s, f) => s + f, 0);
  const maxFloorTotal = totalAngle / 2;
  const floorScale = floorSum > maxFloorTotal && floorSum > 0 ? maxFloorTotal / floorSum : 1;
  const floors = rawFloors.map((f) => f * floorScale);

  const small = new Set<number>();
  let angles = positive.map((v) => (v / total) * totalAngle);
  for (let pass = 0; pass <= positive.length; pass++) {
    let smallSum = 0;
    let big = 0;
    for (let i = 0; i < positive.length; i++) {
      if (small.has(i)) smallSum += floors[i]!;
      else big += positive[i]!;
    }
    const room = totalAngle - smallSum;
    angles = positive.map((v, i) =>
      small.has(i) ? floors[i]! : big > 0 ? (v / big) * room : 0,
    );
    const next = angles.findIndex((a, i) => !small.has(i) && a < floors[i]!);
    if (next < 0) break;
    small.add(next);
  }
  return angles;
}

/**
 * Keep divider strokes from swallowing narrow outer wedges while leaving normal slices
 * at the full `maxStroke` width.
 */
export function projectArcStrokeWidth(
  arc: Pick<ProjectArcShape, "start" | "end" | "outer">,
  maxStroke = MAX_PROJECT_ARC_STROKE,
): number {
  const outerArcLen = Math.max(0, arc.end - arc.start) * arc.outer;
  return Math.min(maxStroke, Math.max(0.15, outerArcLen * 0.25));
}

/**
 * Compute 2-ring arc shapes (`org` inner ring, `repo` outer ring).
 * - Inner org angles sum strictly to `TAU`, using bounded minimum-angle allocation
 *   (including per-repo floor weighting for multi-repo orgs) so small orgs and dense
 *   repo clusters stay clickable.
 * - Outer repo arcs use bounded minimum-angle allocation inside their parent org's
 *   `[start, end]` span and sum exactly to `org.end - org.start`.
 */
export function layoutProjectArcs(
  orgs: ReadonlyArray<ProjectOrgSlice>,
  radius = RADIUS,
): ProjectArcShape[] {
  const validOrgs = orgs.filter((o) => Number.isFinite(o.total) && o.total > 0);
  if (validOrgs.length === 0) return [];

  const baseOrgFloor = Math.min(MIN_NODE_ANGLE, TAU / (2 * validOrgs.length));
  const orgFloors = validOrgs.map((o) => {
    const repoCount = o.repos.filter((r) => Number.isFinite(r.total) && r.total > 0).length;
    return Math.max(baseOrgFloor, repoCount * MIN_ORG_REPO_FLOOR);
  });
  const angles = allocateBoundedAngles(
    validOrgs.map((o) => o.total),
    TAU,
    orgFloors,
  );
  const centre = radius * CENTRE;
  const orgEndRadius = radius * PROJECT_ORG_RING_END;
  const innerOuter = orgEndRadius - RING_GAP / 2;
  const outerInner = orgEndRadius + RING_GAP / 2;

  const arcs: ProjectArcShape[] = [];
  let at = 0;
  for (const [oi, org] of validOrgs.entries()) {
    const isLastOrg = oi === validOrgs.length - 1;
    const span = isLastOrg ? TAU - at : angles[oi]!;
    const start = at;
    const end = isLastOrg ? TAU : start + span;

    arcs.push({
      kind: "org",
      key: org.key,
      orgKey: org.key,
      orgLabel: org.label,
      avatarOrg: org.avatarOrg,
      orgKind: org.kind,
      label: org.label,
      fullLabel: org.label,
      total: org.total,
      working: org.working,
      waiting: org.waiting,
      idle: org.idle,
      repoCount: org.repos.length,
      isUnattributed: org.kind === "unattributed",
      isUnlisted: org.kind === "unlisted",
      start,
      end,
      inner: centre,
      outer: innerOuter,
    });

    const validRepos = org.repos.filter((r) => Number.isFinite(r.total) && r.total > 0);
    if (validRepos.length > 0) {
      const repoAngles = allocateBoundedAngles(
        validRepos.map((r) => r.total),
        end - start,
        MIN_REPO_ANGLE,
      );
      let rat = start;
      for (const [ri, repo] of validRepos.entries()) {
        const isLastRepo = ri === validRepos.length - 1;
        const rSpan = isLastRepo ? end - rat : repoAngles[ri]!;
        const rEnd = isLastRepo ? end : rat + rSpan;
        arcs.push({
          kind: "repo",
          key: repo.key,
          orgKey: org.key,
          orgLabel: org.label,
          avatarOrg: org.avatarOrg,
          orgKind: org.kind,
          label: repo.label,
          fullLabel: repo.fullLabel,
          total: repo.total,
          working: repo.working,
          waiting: repo.waiting,
          idle: repo.idle,
          repoCount: org.repos.length,
          isUnattributed: repo.isUnattributed,
          isUnlisted: repo.isUnlisted,
          start: rat,
          end: rEnd,
          inner: outerInner,
          outer: radius,
        });
        rat = rEnd;
      }
    }

    at = end;
  }

  return arcs;
}

/** Deterministic colour lookup for org and repo arcs in light or dark mode. */
export function projectPaint(
  orgs: ReadonlyArray<ProjectOrgSlice>,
  mode: SunburstMode,
): (arc: ProjectArcRef) => ProjectArcPaint {
  const neutral = NEUTRAL_PALETTE[mode];
  const sortedNamedKeys = orgs
    .filter((o) => o.kind === "org" || o.kind === "single")
    .map((o) => o.key)
    .sort((a, b) => a.localeCompare(b));

  const orgBaseColor = (orgKey: string): string => {
    if (orgKey === UNATTRIBUTED_ORG_KEY) return neutral.unattributed;
    if (orgKey === UNLISTED_ORG_KEY) return neutral.unlisted;
    const idx = sortedNamedKeys.indexOf(orgKey);
    return colourAt(idx >= 0 ? idx : 0, mode);
  };

  const repoIndexMap = new Map<string, { index: number; count: number }>();
  for (const org of orgs) {
    org.repos.forEach((repo, index) => {
      repoIndexMap.set(`${org.key}\u0000${repo.key}`, { index, count: org.repos.length });
    });
  }

  return (arc) => {
    const base = orgBaseColor(arc.orgKey);
    if (arc.kind === "org") {
      return { fill: base, ink: inkOn(base) };
    }
    // Outer ring uses clean tonal steps of the parent org's hue so both rings read clearly.
    const towards = mode === "dark" ? "#000000" : "#ffffff";
    const away = mode === "dark" ? "#ffffff" : "#000000";
    if (arc.orgKey === UNATTRIBUTED_ORG_KEY || arc.orgKey === UNLISTED_ORG_KEY) {
      const fill = mixColour(base, towards, 18);
      return { fill, ink: inkOn(fill) };
    }
    const meta = repoIndexMap.get(`${arc.orgKey}\u0000${arc.key}`);
    const index = meta?.index ?? 0;
    const count = meta?.count ?? 1;
    if (count === 1) {
      const fill = mixColour(base, away, 16);
      return { fill, ink: inkOn(fill) };
    }
    const step = Math.floor(index / 2) % 3;
    const fill =
      index % 2 === 0
        ? mixColour(base, away, [18, 34, 48][step]!)
        : mixColour(base, towards, [20, 34, 46][step]!);
    return { fill, ink: inkOn(fill) };
  };
}

export const projectArcId = (arc: Pick<ProjectArcRef, "kind" | "orgKey" | "key">): string =>
  `${arc.kind}\u0000${arc.orgKey}\u0000${arc.key}`;

export const projectOrgArcId = (orgKey: string): string =>
  projectArcId({ kind: "org", orgKey, key: orgKey });

export const projectOrgKeyOfArcId = (id: string): string => {
  const parts = id.split("\u0000");
  return parts[1] ?? "";
};

export function projectArcStateSummary(
  arc: Pick<ProjectArcShape, "working" | "waiting" | "idle" | "isUnlisted">,
): string {
  if (arc.isUnlisted) return "state unknown";
  const parts: string[] = [];
  if (arc.working > 0) parts.push(`${arc.working} working`);
  if (arc.waiting > 0) parts.push(`${arc.waiting} waiting`);
  if (arc.idle > 0) parts.push(`${arc.idle} idle`);
  return parts.join(" · ");
}

export function projectArcText(
  arc: Pick<
    ProjectArcShape,
    "kind" | "orgLabel" | "label" | "fullLabel" | "total" | "working" | "waiting" | "idle" | "isUnlisted"
  >,
  total: number,
): { title: string; figure: string; state: string; text: string } {
  const share = total > 0 ? arc.total / total : 0;
  const unit = arc.total === 1 ? "agent" : "agents";
  const title = arc.kind === "org" ? arc.orgLabel : arc.fullLabel;
  const figure = `${arc.total} ${unit} (${percent(share)})`;
  const state = projectArcStateSummary(arc);
  const text = `${title}: ${figure}${state ? `, ${state}` : ""}`;
  return { title, figure, state, text };
}

/**
 * Resolve active hover/pick against the current arcs using exact arc IDs so a stale
 * selection removed by a live poll clears cleanly instead of falling back to its parent
 * org or auto-repinning when it later returns.
 */
export function resolveProjectSelection(
  arcs: ReadonlyArray<ProjectArcShape>,
  picked: string | null,
  hovered: string | null,
): {
  activePicked: string | null;
  activeId: string | null;
  shownArc: ProjectArcShape | undefined;
} {
  const findExact = (id: string | null): ProjectArcShape | undefined =>
    id ? arcs.find((a) => projectArcId(a) === id) : undefined;
  const activePicked = picked && findExact(picked) ? picked : null;
  const hoveredArc = findExact(hovered);
  const shownArc = hoveredArc ?? findExact(activePicked);
  const activeId = hoveredArc ? hovered : activePicked;
  return {
    activePicked,
    activeId,
    shownArc,
  };
}
