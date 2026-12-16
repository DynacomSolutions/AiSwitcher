import { describe, expect, test } from "bun:test";
import { filterProjectRows, FOLDERS_GROUP_LABEL, groupProjects, ledgerNotes, NO_PROJECT_LABEL, projectTotals } from "../src/lib/usage-projects";
import type { UsageProjectRow } from "../src/types/api";

const row = (extra: Partial<UsageProjectRow>): UsageProjectRow => ({
  path: "", source: "ledger", project: "", provider: "claude", identity: "alice", tool: "", date: "2026-12-02",
  cost: 1, input: 10, output: 5, cacheRead: 2, cacheWrite: 1, messages: 3, lastMs: Date.parse("2026-12-02T10:00:00Z"), ...extra,
});

const rows: UsageProjectRow[] = [
  row({ project: "acme/widget", repo: "acme/widget", org: "acme", cost: 3 }),
  row({ project: "acme/widget", repo: "acme/widget", org: "acme", cost: 2, date: "2026-12-03", lastMs: Date.parse("2026-12-03T10:00:00Z") }),
  row({ project: "acme/other", repo: "acme/other", org: "acme", cost: 1 }),
  row({ project: "", cost: 4 }),
];

describe("ledger rows in the Projects, Repos and Orgs tabs", () => {
  test("By project and By repository group on the label and name the honest empty bucket", () => {
    for (const grouping of ["project", "repo"] as const) {
      const out = groupProjects(rows, grouping);
      expect(out.map((g) => [g.label, g.cost, g.turns])).toEqual([[NO_PROJECT_LABEL, 4, 3], ["acme/widget", 5, 6], ["acme/other", 1, 3]].sort((a, b) => Number(b[1]) - Number(a[1])));
      expect(out.every((g) => !g.missing && !g.noRemote)).toBe(true);
      expect(out.find((g) => g.label === "acme/widget")!.lastUsedAt).toBe("2026-12-03T10:00:00.000Z");
    }
  });

  test("By org uses the owner part and counts repositories", () => {
    const out = groupProjects(rows, "org");
    expect(out.map((g) => g.label)).toEqual(["acme", NO_PROJECT_LABEL]);
    expect(out[0]).toMatchObject({ cost: 6, sub: "2 repositories" });
    expect(out[1]!.sub).toBeUndefined();
  });

  test("a ledger row never shows a folder path", () => {
    for (const grouping of ["project", "repo", "org"] as const) {
      for (const g of groupProjects(rows, grouping)) {
        expect(g.sub ?? "").not.toContain("/var");
        expect(g.title).toBeUndefined();
      }
    }
  });

  test("exact folder paths render cleanly in Projects, Repos, and Orgs without dropping into unattributed", () => {
    const mixed: UsageProjectRow[] = [
      ...rows,
      row({ project: "/app", cost: 2.5, messages: 2 }),
      row({ project: "/srv/work/demo", cost: 1.5, messages: 1 }),
    ];
    for (const grouping of ["project", "repo"] as const) {
      const out = groupProjects(mixed, grouping);
      expect(out.find((g) => g.label === "/app")).toMatchObject({ key: "ledger:/app", noRemote: true, cost: 2.5 });
      expect(out.find((g) => g.label === "/srv/work/demo")).toMatchObject({ key: "ledger:/srv/work/demo", noRemote: true, cost: 1.5 });
      expect(out.find((g) => g.label === NO_PROJECT_LABEL)).toMatchObject({ key: "ledger:", noRemote: false, cost: 4 });
      expect(projectTotals(out).cost).toBe(14);
    }
    const byOrg = groupProjects(mixed, "org");
    expect(byOrg.map((g) => [g.label, g.cost, g.noRemote, g.sub])).toEqual([
      ["acme", 6, false, "2 repositories"],
      [NO_PROJECT_LABEL, 4, false, undefined],
      [FOLDERS_GROUP_LABEL, 4, true, "2 folders"],
    ]);
    expect(projectTotals(byOrg).cost).toBe(14);
  });

  test("the provider, identity and period filters apply and the totals include unlabelled rows", () => {
    const range = { from: "2026-11-27", to: "2026-12-03" };
    expect(filterProjectRows(rows, { provider: "codex", identity: "all" }, {})).toEqual([]);
    const old = row({ date: "2026-10-01" });
    expect(filterProjectRows([...rows, old], { provider: "all", identity: "alice" }, range)).toHaveLength(rows.length);
    expect(filterProjectRows([...rows, old], { provider: "all", identity: "alice" }, {})).toHaveLength(rows.length + 1);
    expect(projectTotals(groupProjects(rows, "org"))).toEqual({ tokens: 72, count: 12, cost: 10 });
  });
});

describe("ledger notes", () => {
  test("say where project data starts, what is missing and what is left out", () => {
    expect(ledgerNotes({ projectDataFrom: "2026-12-02", complete: true }, 0)).toEqual([expect.stringContaining("Project data starts on 2026-12-02")]);
    expect(ledgerNotes({ projectDataFrom: null }, 0)[0]).toContain("No project reported yet");
    const all = ledgerNotes({ projectDataFrom: "2026-12-02", complete: false, truncatedBefore: "2026-06-01" }, 3);
    expect(all.join(" ")).toContain("still catching up");
    expect(all.join(" ")).toContain("Days before 2026-06-01 are left out");
    expect(all.join(" ")).toContain("3 requests have no price");
  });
});

describe("ledgerNotes unpriced models", () => {
  test("shows no price note when nothing is unpriced", () => {
    expect(ledgerNotes({ projectDataFrom: "2026-12-02", complete: true }, 0, []).join(" ")).not.toContain("no price");
  });
  test("names the models when requests have no price", () => {
    const text = ledgerNotes({ projectDataFrom: "2026-12-02", complete: true }, 12, ["zai/glm-9", "grok/grok-9"]).join(" ");
    expect(text).toContain("12 requests have no price");
    expect(text).toContain("zai/glm-9, grok/grok-9");
  });
  test("explains the count when the price table has no unpriced model", () => {
    expect(ledgerNotes({ projectDataFrom: "2026-12-02", complete: true }, 5, []).join(" ")).toContain("prices stored requests in the background");
  });
});

import { ledgerUsageView, type UsageState } from "../src/lib/usage-view";

describe("shared Overview and Projects gateway ledger", () => {
  const state: UsageState = { provider: [], identity: [], app: [], pool: [], model: [], since: 0, metric: "cost", g: "day", from: "", to: "" };
  const ledger = { rows: [...rows, row({ provider: "codex", cost: 9, unpriced: 2, model: "fixture-model", app: "fixture" }), row({ provider: "bedrock", cost: 0, unpriced: 1 })] };
  function read(filters: Partial<UsageState>) {
    return ledgerUsageView(ledger, { ...state, ...filters }, { providers: [] }, "2026-12-09");
  }
  test("all amounts and token types reconcile including unlabelled and unpriced usage", () => {
    const { view, selected, unpriced, unattributed } = read({});
    expect(projectTotals(groupProjects(selected, "project"))).toEqual({ tokens: 108, count: 18, cost: 19 });
    expect(view.totals).toMatchObject({ tokens: 108, messages: 18, costEstimate: 19, cacheWrite: 6, cacheRead: 12 });
    expect(view.chart.buckets.flatMap(b => Object.values(b.values)).reduce((a,b) => a+b, 0)).toBe(19);
    expect(unpriced).toBe(3);
    expect(unattributed).toBe(13);
  });
  test("account keys include the provider and the selected days are inclusive", () => {
    expect(read({ identity: ["codex.alice"] }).view.totals.costEstimate).toBe(9);
    expect(read({ provider: ["anthropic", "openai"], since: 7 }).view.totals.costEstimate).toBe(2);
    expect(read({ identity: ["bedrock.alice"] }).unpriced).toBe(1);
    expect(read({ pool: ["codex.absent"] }).selected).toEqual([]);
    expect(read({ app: ["fixture"], model: ["fixture-model"] }).view.totals.costEstimate).toBe(9);
  });
});
