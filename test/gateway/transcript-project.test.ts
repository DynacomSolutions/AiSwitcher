import { describe, expect, test } from "bun:test";
import { ARCHIVE_PROJECT_TOOLS, decodeClaudeProjectKey, decodeProjectKey, uniqueProject } from "../../src/gateway/transcript-project.ts";

// Synthetic names only.
const WT = "-srv-repositories--worktrees-Acme-task-9-Widget";
const WT_HYPHEN = "-srv-repositories--worktrees-Acme-task-9-Big-Widget";

describe("decodeProjectKey / decodeClaudeProjectKey", () => {
  test("worktree and plain layouts match a known label", () => {
    expect(decodeClaudeProjectKey(WT, ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey("-srv-repositories-Acme-Widget", ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey(WT_HYPHEN, ["acme/big-widget"])).toBe("acme/big-widget");
  });

  test("unambiguous paths decode even when the repo is missing from known", () => {
    expect(decodeProjectKey("-srv-repositories-Acme-Widget")).toBe("acme/widget");
    expect(decodeProjectKey("-workspace-Acme-Widget")).toBe("acme/widget");
    expect(decodeProjectKey("-srv-projects-Acme-Widget")).toBe("acme/widget");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme--base-my-repo")).toBe("acme/my-repo");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-h-c85424e64164-my-repo")).toBe("acme/my-repo");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-task1-Widget")).toBe("acme/widget");
    expect(decodeProjectKey("--srv-repositories-Acme-Widget--")).toBe("acme/widget");
    expect(decodeProjectKey("Acme/Widget")).toBe("acme/widget");
    expect(decodeProjectKey("%2Fsrv%2Frepositories%2F.worktrees%2FAcme%2Ftask-9%2Fmy-repo")).toBe("acme/my-repo");
    expect(decodeProjectKey("/workspace/Acme/My-Repo/src")).toBe("acme/my-repo");
  });

  test("ambiguous hyphenated worktrees are never guessed", () => {
    expect(decodeClaudeProjectKey(WT)).toBeUndefined();
    // Repro 1: acme/my-repo is not known, so the key must not become acme/repo.
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", [])).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", ["acme/widget"])).toBeUndefined();
  });

  test("a known label never matches a prefix; unique known org derives the real repo", () => {
    // Repro 2: acme/app is known and acme/app-server is not: must not become acme/app.
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app-server", ["acme/app"])).toBe("acme/app-server");
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app", ["acme/app"])).toBe("acme/app");
    // Colliding orgs stay ambiguous.
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app-server", ["acme/app", "acme-app/other"])).toBeUndefined();
  });

  test("two different known labels that fit the key leave it unattributed", () => {
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-acme-co-task-1-app", ["acme/app", "acme-co/app"])).toBeUndefined();
  });

  test("a folder that is not under a repository or workspace layout stays unattributed", () => {
    expect(decodeClaudeProjectKey("-srv-scratch-thing", ["acme/thing"])).toBeUndefined();
    expect(decodeProjectKey("_")).toBeUndefined();
  });

  test("ARCHIVE_PROJECT_TOOLS covers all gateway providers", () => {
    for (const provider of ["claude", "codex", "gemini", "kimi", "grok", "zai", "opencode", "subq"]) {
      expect(ARCHIVE_PROJECT_TOOLS).toContain(provider);
    }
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
