import { describe, expect, test } from "bun:test";
import { filterProjectRows, groupProjects, ledgerNotes, NO_PROJECT_LABEL, projectCoverage } from "../src/lib/usage-projects";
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

  test("the provider, identity and period filters apply and coverage sums the cost", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    expect(filterProjectRows(rows, { provider: "codex", identity: "all", since: 0 }, now)).toEqual([]);
    const old = row({ date: "2026-10-01" });
    expect(filterProjectRows([...rows, old], { provider: "all", identity: "alice", since: 7 }, now)).toHaveLength(rows.length);
    expect(filterProjectRows([...rows, old], { provider: "all", identity: "alice", since: 0 }, now)).toHaveLength(rows.length + 1);
    expect(projectCoverage(rows, 20)).toEqual({ projectsCost: 10, usageCost: 20, remainder: 10 });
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
