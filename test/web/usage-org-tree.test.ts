import { describe, expect, test } from "bun:test";
import {
  avatarView, buildOrgTree, collapseAll, githubAvatarUrl, legacyUsageTab, orgInitials, toggleCollapsed,
} from "../../apps/web/src/lib/usage-org-tree.ts";
import { NO_PROJECT_LABEL } from "../../apps/web/src/lib/usage-projects.ts";
import type { UsageProjectRow } from "../../apps/web/src/types/api.ts";

const row = (over: Partial<UsageProjectRow>): UsageProjectRow => ({
  path: "", repo: "acme/widget", org: "acme", project: "acme/widget", host: "example.com", source: "ledger",
  provider: "anthropic", identity: "alice", tool: "claude", date: "2026-12-01",
  cost: 1, input: 10, output: 5, cacheRead: 100, cacheWrite: 20, messages: 2, lastMs: 1000, ...over,
});

const rows = [
  row({ cost: 5, messages: 3 }),
  row({ repo: "acme/gadget", project: "acme/gadget", cost: 2, messages: 1, lastMs: 5000 }),
  row({ repo: "zeta/tool", project: "zeta/tool", org: "zeta", cost: 9, messages: 4 }),
  row({ repo: undefined, project: undefined, org: undefined, cost: 3, messages: 2 }),
];

describe("buildOrgTree", () => {
  const tree = buildOrgTree(rows);
  test("orgs sort by cost, repos sort by cost inside an org", () => {
    expect(tree.orgs.map((o) => o.org)).toEqual(["zeta", "acme"]);
    expect(tree.orgs[1]!.repos.map((r) => r.label)).toEqual(["acme/widget", "acme/gadget"]);
  });
  test("org totals are the sums of the repos and the tree adds up to the flat total", () => {
    const acme = tree.orgs[1]!;
    expect(acme).toMatchObject({ cost: 7, turns: 4, input: 20, output: 10, cache: 240 });
    expect(acme.lastUsedAt).toBe(new Date(5000).toISOString());
    const all = tree.orgs.reduce((s, o) => s + o.cost, 0) + tree.unattributed.reduce((s, r) => s + r.cost, 0);
    expect(all).toBe(19);
  });
  test("unattributed rows stay apart with no org parent", () => {
    expect(tree.unattributed.map((r) => r.label)).toEqual([NO_PROJECT_LABEL]);
    expect(tree.orgs.some((o) => o.org === "")).toBe(false);
  });
  test("the owner comes from the repo label when org is missing", () => {
    expect(buildOrgTree([row({ org: undefined })]).orgs[0]!.org).toBe("acme");
  });
  test("exact folder paths never create a fake GitHub org and stay distinct from unattributed rows", () => {
    const folderRows = [
      ...rows,
      row({ project: "/app", repo: undefined, org: undefined, cost: 4, messages: 2 }),
      row({ project: "/srv/work/demo", repo: undefined, org: "/srv/work", cost: 6, messages: 3 }),
    ];
    const folderTree = buildOrgTree(folderRows);
    expect(folderTree.orgs.map((o) => o.org)).toEqual(["zeta", "acme"]);
    expect(folderTree.unattributed.map((r) => [r.label, r.noRemote, r.cost])).toEqual([
      ["/srv/work/demo", true, 6],
      ["/app", true, 4],
      [NO_PROJECT_LABEL, false, 3],
    ]);
    const total = folderTree.orgs.reduce((s, o) => s + o.cost, 0) + folderTree.unattributed.reduce((s, r) => s + r.cost, 0);
    expect(total).toBe(29);
  });
});

describe("collapse state", () => {
  const tree = buildOrgTree(rows);
  test("the default empty set means every org is expanded", () => {
    const collapsed = new Set<string>();
    expect(tree.orgs.every((o) => !collapsed.has(o.key))).toBe(true);
  });
  test("toggle collapses and expands one org; collapse all covers every org", () => {
    const one = toggleCollapsed(new Set(), "org:acme");
    expect(one.has("org:acme")).toBe(true);
    expect(toggleCollapsed(one, "org:acme").size).toBe(0);
    expect(collapseAll(tree).size).toBe(2);
  });
});

describe("GitHub avatar", () => {
  test("url for a valid slug, none for others", () => {
    expect(githubAvatarUrl("acme-corp")).toBe("https://github.com/acme-corp.png?size=64");
    expect(githubAvatarUrl(NO_PROJECT_LABEL)).toBeNull();
    expect(githubAvatarUrl("a/b")).toBeNull();
    expect(orgInitials("acme-corp")).toBe("AC");
    expect(orgInitials("(x)")).toBe("X");
  });
  test("an image error falls back to the monogram", () => {
    expect(avatarView("acme", false).kind).toBe("image");
    expect(avatarView("acme", true)).toEqual({ kind: "monogram", text: "AC" });
  });
});

describe("legacy Orgs tab", () => {
  test("orgs maps to repos, other tabs are untouched", () => {
    expect(legacyUsageTab("orgs")).toBe("repos");
    expect(legacyUsageTab("repos")).toBeNull();
    expect(legacyUsageTab(undefined)).toBeNull();
  });
});
