import { describe, expect, test } from "bun:test";
import { RADIUS, TAU } from "../src/components/agents-sunburst/geometry.ts";
import {
  buildProjectSunburstModel,
  layoutProjectArcs,
  MIN_REPO_ANGLE,
  projectArcId,
  projectArcStrokeWidth,
  projectArcText,
  projectOrgArcId,
  projectPaint,
  resolveProjectSelection,
  UNATTRIBUTED_ORG_KEY,
  UNLISTED_ORG_KEY,
} from "../src/components/project-sunburst/project-rings.ts";
import { NOT_LISTED_BY_GATEWAY_LABEL } from "../src/lib/running-agents-projects.ts";
import { NO_PROJECT_LABEL } from "../src/lib/usage-projects.ts";
import type { GatewayAgents } from "../src/types/api.ts";

function makeGateway(overrides: Partial<GatewayAgents> = {}): GatewayAgents {
  return {
    source: "gateway-sessions",
    total: 0,
    windowMinutes: 10,
    noSessionId: 0,
    truncated: false,
    rule: "active within 10m",
    asOf: "2026-12-27T08:00:00.000Z",
    groups: [],
    error: null,
    ...overrides,
  };
}

describe("buildProjectSunburstModel", () => {
  test("returns error state when gateway is missing or total is null", () => {
    expect(buildProjectSunburstModel(undefined).total).toBeNull();
    const errored = buildProjectSunburstModel(makeGateway({ total: null, error: "timeout" }));
    expect(errored.total).toBeNull();
    expect(errored.error).toBe("timeout");
    expect(errored.orgs).toEqual([]);
  });

  test("returns empty model when total is 0", () => {
    const model = buildProjectSunburstModel(makeGateway({ total: 0 }));
    expect(model.total).toBe(0);
    expect(model.orgs).toEqual([]);
    expect(model.sumOfOrgs).toBe(0);
    expect(model.sumOfRepos).toBe(0);
  });

  test("splits org/repo cleanly and keeps exact sum invariants with unattributed and unlisted", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 19,
        truncated: true,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 5, working: 3, waiting: 1, idle: 1 },
          { project: "DynacomSolutions/Momento", total: 3, working: 2, waiting: 1, idle: 0 },
          { project: "PsychoZone/Web", total: 4, working: 1, waiting: 2, idle: 1 },
          { project: "ergondev/agent-gateway", total: 2, working: 2, waiting: 0, idle: 0 },
          { project: null, total: 2, working: 1, waiting: 1, idle: 0 },
        ],
      }),
    );

    expect(model.total).toBe(19);
    expect(model.sumOfOrgs).toBe(19);
    expect(model.sumOfRepos).toBe(19);
    expect(model.orgCount).toBe(3);
    expect(model.repoCount).toBe(4);
    expect(model.hasUnlisted).toBe(true);

    const orgLabels = model.orgs.map((o) => o.label);
    expect(orgLabels).toEqual([
      "DynacomSolutions",
      "PsychoZone",
      "ergondev",
      NO_PROJECT_LABEL,
      NOT_LISTED_BY_GATEWAY_LABEL,
    ]);

    const dynacom = model.orgs.find((o) => o.label === "DynacomSolutions")!;
    expect(dynacom.total).toBe(8);
    expect(dynacom.working).toBe(5);
    expect(dynacom.waiting).toBe(2);
    expect(dynacom.idle).toBe(1);
    expect(dynacom.avatarOrg).toBe("DynacomSolutions");
    expect(dynacom.repos.map((r) => r.label)).toEqual(["AiSwitcher", "Momento"]);

    const unattributed = model.orgs.find((o) => o.key === UNATTRIBUTED_ORG_KEY)!;
    expect(unattributed.total).toBe(2);
    expect(unattributed.avatarOrg).toBeNull();
    expect(unattributed.repos[0]?.label).toBe(NO_PROJECT_LABEL);

    const unlisted = model.orgs.find((o) => o.key === UNLISTED_ORG_KEY)!;
    expect(unlisted.total).toBe(3);
    expect(unlisted.avatarOrg).toBeNull();
    expect(unlisted.repos[0]?.isUnlisted).toBe(true);
    expect(unlisted.repos[0]?.label).toBe(NOT_LISTED_BY_GATEWAY_LABEL);
  });

  test("handles single-segment project names without '/' using the project string for both rings", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 4,
        projects: [
          { project: "sandbox", total: 2, working: 1, waiting: 1, idle: 0 },
          { project: "local-notes", total: 2, working: 0, waiting: 2, idle: 0 },
        ],
      }),
    );

    expect(model.sumOfOrgs).toBe(4);
    expect(model.sumOfRepos).toBe(4);
    expect(model.orgCount).toBe(2);
    expect(model.repoCount).toBe(2);
    for (const org of model.orgs) {
      expect(org.kind).toBe("single");
      expect(org.avatarOrg).toBeNull();
      expect(org.repos.length).toBe(1);
      expect(org.repos[0]?.label).toBe(org.label);
      expect(org.repos[0]?.fullLabel).toBe(org.label);
    }
  });

  test("never buckets unrelated orgs or repos into Other/Misc even with 30 distinct entries", () => {
    const projects = Array.from({ length: 30 }, (_, i) => ({
      project: `org-${i}/repo-${i}`,
      total: 1,
      working: 1,
      waiting: 0,
      idle: 0,
    }));
    const model = buildProjectSunburstModel(makeGateway({ total: 30, projects }));

    expect(model.orgs.length).toBe(30);
    expect(model.orgCount).toBe(30);
    expect(model.repoCount).toBe(30);
    expect(model.sumOfOrgs).toBe(30);
    expect(model.sumOfRepos).toBe(30);
    expect(model.orgs.some((o) => /^(other|misc)$/i.test(o.label))).toBe(false);
  });
});

describe("layoutProjectArcs", () => {
  test("angles sum to TAU, arcs do not overlap, and outer repo arcs stay inside parent org", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 25,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 8, working: 5, waiting: 2, idle: 1 },
          { project: "DynacomSolutions/Momento", total: 6, working: 3, waiting: 3, idle: 0 },
          { project: "DynacomSolutions/Cluster", total: 4, working: 2, waiting: 1, idle: 1 },
          { project: "PsychoZone/App", total: 5, working: 2, waiting: 2, idle: 1 },
          { project: "ergondev/agent-gateway", total: 1, working: 1, waiting: 0, idle: 0 },
          { project: null, total: 1, working: 0, waiting: 1, idle: 0 },
        ],
      }),
    );

    const arcs = layoutProjectArcs(model.orgs, RADIUS);
    const orgArcs = arcs.filter((a) => a.kind === "org");
    const repoArcs = arcs.filter((a) => a.kind === "repo");

    expect(orgArcs.length).toBe(model.orgs.length);
    expect(repoArcs.length).toBe(6);

    const orgAngleSum = orgArcs.reduce((sum, a) => sum + (a.end - a.start), 0);
    expect(Math.abs(orgAngleSum - TAU)).toBeLessThan(1e-9);

    for (let i = 1; i < orgArcs.length; i++) {
      expect(orgArcs[i]!.start).toBeGreaterThanOrEqual(orgArcs[i - 1]!.end - 1e-9);
    }

    for (const org of orgArcs) {
      const children = repoArcs.filter((r) => r.orgKey === org.orgKey);
      expect(children.length).toBeGreaterThan(0);
      const childSpan = children.reduce((sum, r) => sum + (r.end - r.start), 0);
      expect(Math.abs(childSpan - (org.end - org.start))).toBeLessThan(1e-9);
      for (const child of children) {
        expect(child.start).toBeGreaterThanOrEqual(org.start - 1e-9);
        expect(child.end).toBeLessThanOrEqual(org.end + 1e-9);
        expect(child.inner).toBeGreaterThan(org.outer);
      }
      for (let i = 1; i < children.length; i++) {
        expect(children[i]!.start).toBeGreaterThanOrEqual(children[i - 1]!.end - 1e-9);
      }
    }
  });

  test("keeps skewed 500-agent outer repo arcs strictly nested with usable width and stroke", () => {
    const projects = [
      { project: "alpha/many", total: 440, working: 200, waiting: 140, idle: 100 },
      ...Array.from({ length: 30 }, (_, i) => ({
        project: `beta/repo-${i}`,
        total: 1,
        working: 1,
        waiting: 0,
        idle: 0,
      })),
      ...Array.from({ length: 30 }, (_, i) => ({
        project: `other-${i}/repo-${i}`,
        total: 1,
        working: 1,
        waiting: 0,
        idle: 0,
      })),
    ];

    const model = buildProjectSunburstModel(makeGateway({ total: 500, projects }));
    expect(model.sumOfOrgs).toBe(500);
    expect(model.sumOfRepos).toBe(500);
    expect(model.orgs.length).toBe(32);
    expect(model.repoCount).toBe(61);
    expect(model.orgs.some((o) => /^(other|misc)$/i.test(o.label))).toBe(false);

    const arcs = layoutProjectArcs(model.orgs, RADIUS);
    const orgArcs = arcs.filter((a) => a.kind === "org");
    const repoArcs = arcs.filter((a) => a.kind === "repo");

    const orgAngleSum = orgArcs.reduce((sum, a) => sum + (a.end - a.start), 0);
    expect(Math.abs(orgAngleSum - TAU)).toBeLessThan(1e-9);

    for (const org of orgArcs) {
      const children = repoArcs.filter((r) => r.orgKey === org.orgKey);
      const childSpan = children.reduce((sum, r) => sum + (r.end - r.start), 0);
      expect(Math.abs(childSpan - (org.end - org.start))).toBeLessThan(1e-9);
      for (const child of children) {
        expect(child.start).toBeGreaterThanOrEqual(org.start - 1e-9);
        expect(child.end).toBeLessThanOrEqual(org.end + 1e-9);
        const angle = child.end - child.start;
        expect(angle).toBeGreaterThan(0);
        const outerArcLen = angle * child.outer;
        expect(outerArcLen).toBeGreaterThan(projectArcStrokeWidth(child));
      }
    }

    const betaRepos = repoArcs.filter((r) => r.orgKey === "org:beta");
    expect(betaRepos.length).toBe(30);
    for (const repo of betaRepos) {
      const angle = repo.end - repo.start;
      expect(angle).toBeGreaterThan(0.015);
      expect(angle * repo.outer).toBeGreaterThan(projectArcStrokeWidth(repo) * 2);
    }
  });

  test("applies bounded minimum angle to skewed repos inside a single org", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 441,
        projects: [
          { project: "alpha/huge", total: 440, working: 440, waiting: 0, idle: 0 },
          { project: "alpha/tiny", total: 1, working: 1, waiting: 0, idle: 0 },
        ],
      }),
    );

    const arcs = layoutProjectArcs(model.orgs, RADIUS);
    const orgArc = arcs.find((a) => a.kind === "org")!;
    const tiny = arcs.find((a) => a.kind === "repo" && a.fullLabel === "alpha/tiny")!;
    const huge = arcs.find((a) => a.kind === "repo" && a.fullLabel === "alpha/huge")!;

    expect(tiny.end - tiny.start).toBeGreaterThanOrEqual(MIN_REPO_ANGLE - 1e-9);
    expect(Math.abs((huge.end - huge.start) + (tiny.end - tiny.start) - (orgArc.end - orgArc.start))).toBeLessThan(1e-9);
  });
});

describe("projectPaint, projectArcText, resolveProjectSelection", () => {
  test("assigns distinct colours to orgs and accessible ink in light and dark modes", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 10,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 4, working: 2, waiting: 1, idle: 1 },
          { project: "DynacomSolutions/Momento", total: 2, working: 2, waiting: 0, idle: 0 },
          { project: "PsychoZone/App", total: 3, working: 1, waiting: 2, idle: 0 },
          { project: null, total: 1, working: 0, waiting: 1, idle: 0 },
        ],
      }),
    );

    for (const mode of ["dark", "light"] as const) {
      const paint = projectPaint(model.orgs, mode);
      const orgFills = model.orgs.map((o) => paint({ kind: "org", orgKey: o.key, key: o.key }).fill);
      expect(new Set(orgFills).size).toBe(orgFills.length);
      const dynacom = model.orgs.find((o) => o.label === "DynacomSolutions")!;
      const r0 = paint({ kind: "repo", orgKey: dynacom.key, key: dynacom.repos[0]!.key });
      const r1 = paint({ kind: "repo", orgKey: dynacom.key, key: dynacom.repos[1]!.key });
      expect(r0.fill).not.toBe(r1.fill);
      expect(["#000000", "#ffffff"]).toContain(r0.ink);
      expect(["#000000", "#ffffff"]).toContain(r1.ink);
    }
  });

  test("formats tooltip text honestly for normal and unlisted arcs", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 5,
        truncated: true,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 3, working: 2, waiting: 1, idle: 0 },
        ],
      }),
    );
    const arcs = layoutProjectArcs(model.orgs, RADIUS);
    const repoArc = arcs.find((a) => a.kind === "repo" && a.fullLabel === "DynacomSolutions/AiSwitcher")!;
    const unlistedArc = arcs.find((a) => a.kind === "repo" && a.isUnlisted)!;

    expect(projectArcText(repoArc, 5)).toEqual({
      title: "DynacomSolutions/AiSwitcher",
      figure: "3 agents (60%)",
      state: "2 working · 1 waiting",
      text: "DynacomSolutions/AiSwitcher: 3 agents (60%), 2 working · 1 waiting",
    });
    expect(projectArcText(unlistedArc, 5).state).toBe("state unknown");
  });

  test("clears pinned repo when removed while sibling stays and does not re-pin when it returns", () => {
    const initial = layoutProjectArcs(
      buildProjectSunburstModel(
        makeGateway({
          total: 2,
          projects: [
            { project: "alpha/a", total: 1, working: 1, waiting: 0, idle: 0 },
            { project: "beta/c", total: 1, working: 1, waiting: 0, idle: 0 },
          ],
        }),
      ).orgs,
      RADIUS,
    );
    const alphaAId = projectArcId(initial.find((a) => a.kind === "repo" && a.fullLabel === "alpha/a")!);
    expect(resolveProjectSelection(initial, alphaAId, null).activePicked).toBe(alphaAId);

    const polledWithoutA = layoutProjectArcs(
      buildProjectSunburstModel(
        makeGateway({
          total: 2,
          projects: [
            { project: "alpha/b", total: 1, working: 1, waiting: 0, idle: 0 },
            { project: "beta/c", total: 1, working: 1, waiting: 0, idle: 0 },
          ],
        }),
      ).orgs,
      RADIUS,
    );
    const cleared = resolveProjectSelection(polledWithoutA, alphaAId, null);
    expect(cleared).toEqual({
      activePicked: null,
      activeId: null,
      shownArc: undefined,
    });

    // After cleanup stores activePicked (null), alpha/a returning must not auto-repin.
    const returned = resolveProjectSelection(initial, cleared.activePicked, null);
    expect(returned).toEqual({
      activePicked: null,
      activeId: null,
      shownArc: undefined,
    });
  });

  test("keeps pinned org while it exists and clears it when removed", () => {
    const initial = layoutProjectArcs(
      buildProjectSunburstModel(
        makeGateway({
          total: 2,
          projects: [
            { project: "alpha/a", total: 1, working: 1, waiting: 0, idle: 0 },
            { project: "beta/c", total: 1, working: 1, waiting: 0, idle: 0 },
          ],
        }),
      ).orgs,
      RADIUS,
    );
    const alphaOrgId = projectOrgArcId("org:alpha");
    expect(resolveProjectSelection(initial, alphaOrgId, null).activePicked).toBe(alphaOrgId);

    const siblingSwapped = layoutProjectArcs(
      buildProjectSunburstModel(
        makeGateway({
          total: 2,
          projects: [
            { project: "alpha/b", total: 1, working: 1, waiting: 0, idle: 0 },
            { project: "beta/c", total: 1, working: 1, waiting: 0, idle: 0 },
          ],
        }),
      ).orgs,
      RADIUS,
    );
    const kept = resolveProjectSelection(siblingSwapped, alphaOrgId, null);
    expect(kept.activePicked).toBe(alphaOrgId);
    expect(kept.activeId).toBe(alphaOrgId);
    expect(kept.shownArc?.orgKey).toBe("org:alpha");

    const alphaRemoved = layoutProjectArcs(
      buildProjectSunburstModel(
        makeGateway({
          total: 1,
          projects: [{ project: "beta/c", total: 1, working: 1, waiting: 0, idle: 0 }],
        }),
      ).orgs,
      RADIUS,
    );
    expect(resolveProjectSelection(alphaRemoved, alphaOrgId, null)).toEqual({
      activePicked: null,
      activeId: null,
      shownArc: undefined,
    });
  });

  test("clears stale picked selection when live poll removes an arc", () => {
    const model = buildProjectSunburstModel(
      makeGateway({
        total: 2,
        projects: [{ project: "DynacomSolutions/AiSwitcher", total: 2, working: 2, waiting: 0, idle: 0 }],
      }),
    );
    const arcs = layoutProjectArcs(model.orgs, RADIUS);
    const stale = projectOrgArcId("org:RemovedOrg");
    expect(resolveProjectSelection(arcs, stale, null)).toEqual({
      activePicked: null,
      activeId: null,
      shownArc: undefined,
    });

    const liveOrgId = projectArcId(arcs[0]!);
    expect(resolveProjectSelection(arcs, liveOrgId, null).activePicked).toBe(liveOrgId);
  });
});
