import { describe, expect, test } from "bun:test";
import { buildRunningAgentsByProject, NOT_LISTED_BY_GATEWAY_LABEL } from "../../apps/web/src/lib/running-agents-projects.ts";
import { NO_PROJECT_LABEL } from "../../apps/web/src/lib/usage-projects.ts";
import type { GatewayAgents } from "../../apps/web/src/types/api.ts";

const base = (overrides: Partial<GatewayAgents>): GatewayAgents => ({
  source: "gateway-sessions",
  rule: "gateway sessions active in the last 10 min",
  windowMinutes: 10,
  total: 0,
  noSessionId: 0,
  groups: [],
  sessions: [],
  unlisted: [],
  truncated: false,
  idle: [],
  notes: [],
  error: null,
  asOf: "2026-12-27T00:00:00.000Z",
  ...overrides,
});

describe("buildRunningAgentsByProject", () => {
  test("handles undefined, error (null total), and zero running agents honestly", () => {
    expect(buildRunningAgentsByProject(undefined)).toMatchObject({ total: null, rows: [], sumOfRows: 0 });
    expect(buildRunningAgentsByProject(base({ total: null, error: "admin unreachable" }))).toEqual({
      total: null,
      rows: [],
      sumOfRows: 0,
      error: "admin unreachable",
    });
    expect(buildRunningAgentsByProject(base({ total: 0 }))).toEqual({
      total: 0,
      rows: [],
      sumOfRows: 0,
      error: null,
    });
  });

  test("lists many projects individually with NO Other bucket and sums exactly to total", () => {
    const projects: Array<{ project: string | null; total: number; working: number; waiting: number; idle: number }> = Array.from({ length: 24 }, (_, i) => ({
      project: `example-org/service-${String(i + 1).padStart(2, "0")}`,
      total: i === 0 ? 4 : i === 1 ? 2 : 1,
      working: i === 0 ? 3 : 1,
      waiting: i === 0 ? 1 : i === 1 ? 1 : 0,
      idle: 0,
    }));
    projects.push({ project: null, total: 3, working: 1, waiting: 1, idle: 1 });
    const total = projects.reduce((s, p) => s + p.total, 0);

    const model = buildRunningAgentsByProject(base({ total, projects }));
    expect(model.error).toBeNull();
    expect(model.total).toBe(total);
    expect(model.sumOfRows).toBe(total);
    expect(model.rows.reduce((s, r) => s + r.total, 0)).toBe(total);
    expect(model.rows).toHaveLength(25);
    expect(model.rows.some((r) => r.label.toLowerCase() === "other")).toBe(false);

    // Highest count first, org extracted for avatar lookup.
    expect(model.rows[0]).toMatchObject({
      project: "example-org/service-01",
      label: "example-org/service-01",
      org: "example-org",
      total: 4,
      working: 3,
      waiting: 1,
      idle: 0,
      isUnattributed: false,
    });

    // Unattributed row sorts last with the repo's standard label.
    expect(model.rows[model.rows.length - 1]).toMatchObject({
      project: null,
      label: NO_PROJECT_LABEL,
      org: null,
      total: 3,
      working: 1,
      waiting: 1,
      idle: 1,
      isUnattributed: true,
    });
  });

  test("falls back to sessions + idle when server omits projects (older API), preserving exact sum", () => {
    const model = buildRunningAgentsByProject(base({
      total: 6,
      sessions: [
        { sessionId: "s1", app: "a", provider: "claude", identity: "i1", startedAt: "", lastRequestAt: "", requests: 1, state: "working", project: "example-org/alpha", route: "pool", pool: "p", accounts: [] },
        { sessionId: "s2", app: "a", provider: "claude", identity: "i1", startedAt: "", lastRequestAt: "", requests: 1, state: "waiting", project: "example-org/alpha", route: "pool", pool: "p", accounts: [] },
        { sessionId: "s3", app: "a", provider: "codex", identity: "i2", startedAt: "", lastRequestAt: "", requests: 1, state: "waiting", project: "example-org/beta", route: "pool", pool: "p", accounts: [] },
        { sessionId: "s4", app: "a", provider: "codex", identity: "i2", startedAt: "", lastRequestAt: "", requests: 1, state: "waiting", project: null, route: "pool", pool: "p", accounts: [] },
      ],
      idle: [
        { app: "a", provider: "claude", identity: "i1", route: "pool", pool: "p", startedAt: "", state: "idle", project: null },
      ],
    }));

    // 4 sessions + 1 idle + 1 unaccounted remainder = 6.
    expect(model.sumOfRows).toBe(6);
    expect(model.total).toBe(6);
    expect(model.rows.map((r) => [r.label, r.total, r.working, r.waiting, r.idle])).toEqual([
      ["example-org/alpha", 2, 1, 1, 0],
      ["example-org/beta", 1, 0, 1, 0],
      [NO_PROJECT_LABEL, 3, 0, 2, 1],
    ]);
  });

  test("adds truncated remainder honestly under a separate not-listed-by-gateway row so sum always matches total", () => {
    const model = buildRunningAgentsByProject(base({
      total: 12,
      truncated: true,
      projects: [
        { project: "example-org/one", total: 3, working: 2, waiting: 1, idle: 0 },
        { project: "example-org/two", total: 2, working: 0, waiting: 2, idle: 0 },
        { project: null, total: 1, working: 0, waiting: 1, idle: 0 },
      ],
    }));
    expect(model.sumOfRows).toBe(12);
    expect(model.rows[model.rows.length - 2]).toMatchObject({
      project: null,
      label: NO_PROJECT_LABEL,
      total: 1,
      waiting: 1,
      isUnattributed: true,
      isUnlisted: false,
    });
    expect(model.rows[model.rows.length - 1]).toMatchObject({
      project: null,
      label: NOT_LISTED_BY_GATEWAY_LABEL,
      total: 6,
      working: 0,
      waiting: 0,
      idle: 0,
      isUnattributed: false,
      isUnlisted: true,
    });

    // Server-provided unlisted entry is preserved directly and sorted last.
    const fromServer = buildRunningAgentsByProject(base({
      total: 10,
      truncated: true,
      projects: [
        { project: "example-org/one", total: 3, working: 2, waiting: 1, idle: 0 },
        { project: null, total: 2, working: 1, waiting: 1, idle: 0 },
        { project: null, unlisted: true, total: 5, working: 0, waiting: 0, idle: 0 },
      ],
    }));
    expect(fromServer.sumOfRows).toBe(10);
    expect(fromServer.rows.map((r) => [r.label, r.total, r.isUnattributed, r.isUnlisted])).toEqual([
      ["example-org/one", 3, false, false],
      [NO_PROJECT_LABEL, 2, true, false],
      [NOT_LISTED_BY_GATEWAY_LABEL, 5, false, true],
    ]);
  });
});
