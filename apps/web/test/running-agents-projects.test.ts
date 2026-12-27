import { describe, expect, test } from "bun:test";
import {
  buildRunningAgentsByProject,
  NOT_LISTED_BY_GATEWAY_LABEL,
} from "../src/lib/running-agents-projects.ts";
import { NO_PROJECT_LABEL } from "../src/lib/usage-projects.ts";
import type { GatewayAgents } from "../src/types/api.ts";

function gateway(overrides: Partial<GatewayAgents> = {}): GatewayAgents {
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

describe("buildRunningAgentsByProject", () => {
  test("never drops unattributed agents and keeps sumOfRows === total", () => {
    const model = buildRunningAgentsByProject(
      gateway({
        total: 8,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 3, working: 2, waiting: 1, idle: 0 },
          { project: "PsychoZone/Site", total: 2, working: 1, waiting: 0, idle: 1 },
          { project: null, total: 1, working: 0, waiting: 1, idle: 0 },
        ],
      }),
    );

    expect(model.total).toBe(8);
    expect(model.sumOfRows).toBe(8);
    const unattr = model.rows.find((r) => r.isUnattributed)!;
    expect(unattr.label).toBe(NO_PROJECT_LABEL);
    expect(unattr.total).toBe(3);
  });

  test("marks truncated remainder separately as (not listed by gateway)", () => {
    const model = buildRunningAgentsByProject(
      gateway({
        total: 6,
        truncated: true,
        projects: [
          { project: "DynacomSolutions/AiSwitcher", total: 4, working: 3, waiting: 1, idle: 0 },
        ],
      }),
    );

    expect(model.sumOfRows).toBe(6);
    const unlisted = model.rows.find((r) => r.isUnlisted)!;
    expect(unlisted.label).toBe(NOT_LISTED_BY_GATEWAY_LABEL);
    expect(unlisted.total).toBe(2);
    expect(unlisted.working).toBe(0);
    expect(unlisted.waiting).toBe(0);
    expect(unlisted.idle).toBe(0);
  });
});
