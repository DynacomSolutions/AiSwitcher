import { describe, expect, test } from "bun:test";
import { filterProjectRows, groupProjects } from "../../apps/web/src/lib/usage-projects.ts";
import { periodRange } from "../../apps/web/src/lib/usage-period.ts";
import { dayInZone } from "../../apps/web/src/lib/usage-view.ts";
import type { UsageProjectRow } from "../../apps/web/src/types/api.ts";

const NOW = new Date(2026, 10, 12, 12, 0, 0).getTime();
const day = (offset: number) => {
  const d = new Date(NOW - offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const row = (over: Partial<UsageProjectRow>): UsageProjectRow => ({
  path: "/work/acme/widget", repo: "acme/widget", org: "acme", host: "example.com", source: "git",
  provider: "anthropic", identity: "alice", tool: "claude", date: day(0),
  cost: 1, input: 10, output: 5, cacheRead: 100, cacheWrite: 20, messages: 2, lastMs: 1000, ...over,
});

describe("filterProjectRows", () => {
  const rows = [row({}), row({ provider: "openai", identity: "bob" }), row({ date: day(40) }), row({ date: day(7) }), row({ date: day(6) })];
  test("All time keeps every day; provider and identity narrow", () => {
    expect(filterProjectRows(rows, { provider: "all", identity: "all" }, {})).toHaveLength(5);
    expect(filterProjectRows(rows, { provider: "openai", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(rows, { provider: "all", identity: "alice" }, {})).toHaveLength(4);
  });
  test("periods include today and the cutoff day", () => {
    const filters = { provider: "all", identity: "all" };
    expect(filterProjectRows(rows, filters, periodRange(7, day(0)))).toEqual([rows[0]!, rows[1]!, rows[4]!]);
    expect(filterProjectRows(rows, filters, periodRange(30, day(0)))).toHaveLength(4);
    expect(filterProjectRows(rows, filters, periodRange(90, day(0)))).toHaveLength(5);
  });

  test("Bangkok midnight changes both bounds while UTC is still on the same day", () => {
    const filters = { provider: "all", identity: "all" };
    const rows = ["2026-11-29", "2026-11-30", "2026-12-05", "2026-12-06", "2026-12-07"].map((date) => row({ date }));
    const before = Date.parse("2026-12-05T16:59:59Z");
    const after = Date.parse("2026-12-05T17:00:00Z");
    expect(dayInZone(before, "UTC")).toBe(dayInZone(after, "UTC"));
    expect(filterProjectRows(rows, filters, periodRange(7, dayInZone(before, "Asia/Bangkok")))).toEqual(rows.slice(0, 3));
    expect(filterProjectRows(rows, filters, periodRange(7, dayInZone(after, "Asia/Bangkok")))).toEqual(rows.slice(1, 4));
  });

  test("normalises provider aliases in both directions across Usage UI and gateway projects", () => {
    const aliasRows = [
      row({ provider: "claude" }),
      row({ provider: "codex" }),
      row({ provider: "bedrock" }),
      row({ provider: "gemini" }),
      row({ provider: "grok" }),
      row({ provider: "opencode" }),
    ];
    expect(filterProjectRows(aliasRows, { provider: "anthropic", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(aliasRows, { provider: "openai", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(aliasRows, { provider: "aws-bedrock", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(aliasRows, { provider: "google", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(aliasRows, { provider: "xai", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(aliasRows, { provider: "opencode-go", identity: "all" }, {})).toHaveLength(1);

    const uiRows = [
      row({ provider: "anthropic" }),
      row({ provider: "openai" }),
      row({ provider: "aws-bedrock" }),
      row({ provider: "google" }),
      row({ provider: "xai" }),
      row({ provider: "opencode-go" }),
    ];
    expect(filterProjectRows(uiRows, { provider: "claude", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(uiRows, { provider: "codex", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(uiRows, { provider: "bedrock", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(uiRows, { provider: "gemini", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(uiRows, { provider: "grok", identity: "all" }, {})).toHaveLength(1);
    expect(filterProjectRows(uiRows, { provider: "opencode", identity: "all" }, {})).toHaveLength(1);
  });
});

describe("groupProjects", () => {
  const rows = [
    row({ cost: 5 }),
    row({ cost: 1, path: "/work/acme/widget-wt", source: "missing", inferred: true, lastMs: 9000 }),
    row({ cost: 2, path: "/work/solo", repo: undefined, org: undefined, host: undefined, source: "plain" }),
  ];
  test("projects, repos and orgs sum to the same total, biggest first", () => {
    for (const grouping of ["project", "repo", "org"] as const) {
      const groups = groupProjects(rows, grouping);
      expect(groups.reduce((s, g) => s + g.cost, 0)).toBe(8);
      expect(groups[0]!.cost).toBeGreaterThanOrEqual(groups[groups.length - 1]!.cost);
    }
    const repos = groupProjects(rows, "repo");
    expect(repos[0]).toMatchObject({ label: "acme/widget", cost: 6, turns: 4, cache: 240 });
    expect(repos.find((g) => g.noRemote)?.label).toBe("solo");
    expect(groupProjects(rows, "org").find((g) => g.noRemote)?.label).toBe("(no git remote)");
  });
});
