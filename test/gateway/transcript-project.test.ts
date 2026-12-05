import { describe, expect, test } from "bun:test";
import { decodeClaudeProjectKey, uniqueProject } from "../../src/gateway/transcript-project.ts";

// Synthetic names only.
const WT = "-srv-repositories--worktrees-Acme-task-9-Widget";
const WT_HYPHEN = "-srv-repositories--worktrees-Acme-task-9-Big-Widget";

describe("decodeClaudeProjectKey: only a full match against labels already reported", () => {
  test("worktree and plain layouts match a known label", () => {
    expect(decodeClaudeProjectKey(WT, ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey("-srv-repositories-Acme-Widget", ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey(WT_HYPHEN, ["acme/big-widget"])).toBe("acme/big-widget");
  });
  test("an unknown label is never guessed from the key alone", () => {
    expect(decodeClaudeProjectKey(WT)).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories-Acme-Widget")).toBeUndefined();
    // Repro 1: acme/my-repo is not known, so the key must not become acme/repo.
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", [])).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", ["acme/widget"])).toBeUndefined();
  });
  test("a known label must match whole segments, never a prefix", () => {
    // Repro 2: acme/app is known, acme/app-server is not: the key must not become acme/app.
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app-server", ["acme/app"])).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app", ["acme/app"])).toBe("acme/app");
  });
  test("two different known labels that fit the key leave it unattributed", () => {
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-acme-co-task-1-app", ["acme/app", "acme-co/app"])).toBeUndefined();
  });
  test("a folder that is not under the two layouts stays unattributed", () => {
    expect(decodeClaudeProjectKey("-srv-scratch-thing", ["acme/thing"])).toBeUndefined();
  });
});

describe("uniqueProject (a request with no session id)", () => {
  test("one project in the hour is used; two are ambiguous and stay unattributed", () => {
    const known = ["acme/widget", "acme/other"];
    expect(uniqueProject([WT, WT], known)).toBe("acme/widget");
    expect(uniqueProject([WT, "-srv-repositories-Acme-Other"], known)).toBeUndefined();
    expect(uniqueProject([WT, "-srv-scratch"], known)).toBeUndefined();
    expect(uniqueProject([WT, WT])).toBeUndefined();
    expect(uniqueProject([])).toBeUndefined();
  });
});
