import { describe, expect, test } from "bun:test";
import { ARCHIVE_PROJECT_TOOLS, decodeClaudeProjectKey, decodeProjectKey, dominantWeightedProject, isRepoScopedProjectKey, resolveWindowProjects, uniqueProject } from "../../src/gateway/transcript-project.ts";

// Synthetic names only.
const WT = "-srv-repositories--worktrees-Acme-task-9-Widget";
const WT_HYPHEN = "-srv-repositories--worktrees-Acme-task-9-Big-Widget";

describe("decodeProjectKey / decodeClaudeProjectKey", () => {
  test("worktree and plain layouts match a known label", () => {
    expect(decodeClaudeProjectKey(WT, ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey("-srv-repositories-Acme-Widget", ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey("--srv-repositories-Acme-Widget--", ["acme/widget"])).toBe("acme/widget");
    expect(decodeClaudeProjectKey(WT_HYPHEN, ["acme/big-widget"])).toBe("acme/big-widget");
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-co-t3-h-c85424e64164-my-repo", ["acme-co/my-repo"])).toBe("acme-co/my-repo");
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-co--base-my-repo", ["acme-co/my-repo"])).toBe("acme-co/my-repo");
  });

  test("direct labels, lossless paths, and unambiguous structural worktrees decode without known", () => {
    expect(decodeProjectKey("Acme/Widget")).toBe("acme/widget");
    expect(decodeProjectKey("%2Fsrv%2Frepositories%2F.worktrees%2FAcme%2Ftask-9%2Fmy-repo")).toBe("acme/my-repo");
    expect(decodeProjectKey("/srv/repositories/Acme/My-Repo/src")).toBe("acme/my-repo");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme--base-widget")).toBe("acme/widget");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-h-c85424e64164-widget")).toBe("acme/widget");
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-co-t3-h-c85424e64164-widget")).toBe("acme-co/widget");
  });

  test("regression: .../Projects/repositories/<org>/<repo> and false-positive heuristics", () => {
    // Priority: -repositories- must not be stolen by -projects- in .../Projects/repositories/...
    expect(decodeProjectKey("-home-storage-projects-repositories-acme-widget", ["acme/widget"])).toBe("acme/widget");
    expect(decodeProjectKey("-home-storage-projects-repositories-acme", ["acme/widget"])).toBeUndefined();
    expect(decodeProjectKey("-home-storage-projects-repositories-acme")).toBeUndefined();
    // Subdirectories under known repos must never fabricate a new repo name.
    expect(decodeProjectKey("-srv-repositories-acme-app-packages-web", ["acme/app"])).toBeUndefined();
    expect(decodeProjectKey("-srv-repositories-acme-app-packages-web")).toBeUndefined();
    // Generic workspace / projects folders must not be treated as <org>/<repo> roots.
    expect(decodeProjectKey("-home-user-workspace-my-app")).toBeUndefined();
    expect(decodeProjectKey("-home-user-workspace-my-app", ["my/app"])).toBeUndefined();
    expect(decodeProjectKey("/home/user/workspace/my-app")).toBeUndefined();
    expect(decodeProjectKey("/home/user/projects/foo/src")).toBeUndefined();
    // Task folders and plain hyphenated folders without known must not be guessed.
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1")).toBeUndefined();
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1", ["acme/widget"])).toBeUndefined();
    expect(decodeProjectKey("-srv-repositories-Acme-Widget")).toBeUndefined();
    // BASE_WORKTREE and T3_WORKTREE must not absorb subdirectories into the repo name.
    expect(decodeProjectKey("-srv-repositories--worktrees-acme--base-widget-src")).toBeUndefined();
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-t3-h-c85424e64164-widget-packages-web")).toBeUndefined();
  });

  test("ambiguous hyphenated worktrees are never guessed", () => {
    expect(decodeClaudeProjectKey(WT)).toBeUndefined();
    // Repro 1: acme/my-repo is not known, so the key must not become acme/repo.
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", [])).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", ["acme/widget"])).toBeUndefined();
  });

  test("a known label must match whole segments, never a prefix", () => {
    // Repro 2: acme/app is known and acme/app-server is not: must not become acme/app or fabricate acme/app-server.
    expect(decodeClaudeProjectKey("-srv-repositories-acme-app-server", ["acme/app"])).toBeUndefined();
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

describe("resolveWindowProjects and dominantWeightedProject", () => {
  const dayStartMs = Date.parse("2026-12-05T00:00:00.000Z");
  const dayEndMs = Date.parse("2026-12-06T00:00:00.000Z");

  test("picks the strictly heaviest project on multi-project overlap and rejects ties", () => {
    expect(dominantWeightedProject([{ project: "acme/a", weight: 0 }])).toBe("acme/a");
    expect(dominantWeightedProject([{ project: "acme/a", weight: 500 }, { project: "acme/b", weight: 100 }])).toBe("acme/a");
    expect(dominantWeightedProject([{ project: "acme/a", weight: 500 }, { project: "acme/b", weight: 500 }])).toBeUndefined();
    expect(dominantWeightedProject([{ project: "acme/a", weight: 0 }, { project: "acme/b", weight: 0 }])).toBeUndefined();
  });

  test("Claude hour evidence cannot cross accounts or override a native session", () => {
    const bucket = { provider: "claude", identity: "a", bucketMs: dayStartMs, bucketIso: new Date(dayStartMs).toISOString(), dayStartMs, dayEndMs };
    const activity = { provider: "claude", identity: "a", projectKey: "fixture/one", startMs: dayStartMs, endMs: dayStartMs + 1000, weight: 5 };
    const result = resolveWindowProjects([bucket, { ...bucket, identity: "b" }, { ...bucket, keyed: true }], [activity]);
    expect(result).toEqual([{ provider: "claude", identity: "a", bucket: bucket.bucketIso, project: "fixture/one" }]);
    expect(resolveWindowProjects([bucket], [activity, { ...activity, projectKey: "fixture/two", weight: 1 }])).toEqual([]);
  });

  test("attributes rotated Gemini pool identities from shipped transcripts across hour and day windows", () => {
    const hour1 = Date.parse("2026-12-05T10:00:00.000Z");
    const hour2 = Date.parse("2026-12-05T14:00:00.000Z");
    const res = resolveWindowProjects(
      [
        { provider: "gemini", identity: "gem-member-7", bucketMs: hour1, bucketIso: new Date(hour1).toISOString(), dayStartMs, dayEndMs },
        { provider: "gemini", identity: "gem-member-9", bucketMs: hour2, bucketIso: new Date(hour2).toISOString(), dayStartMs, dayEndMs },
      ],
      [
        {
          provider: "gemini",
          identity: "agy-host",
          projectKey: "acme/alpha",
          startMs: Date.parse("2026-12-05T10:05:00.000Z"),
          endMs: Date.parse("2026-12-05T10:45:00.000Z"),
          weight: 50_000,
        },
        {
          provider: "gemini",
          identity: "agy-host",
          projectKey: "acme/beta",
          startMs: Date.parse("2026-12-05T10:10:00.000Z"),
          endMs: Date.parse("2026-12-05T10:20:00.000Z"),
          weight: 4_000,
        },
      ],
      [],
      new Map([["gemini", new Set(["gem-member-7", "gem-member-9"])]]),
    );
    expect(res).toEqual([
      { provider: "gemini", identity: "gem-member-7", bucket: "2026-12-05T10:00:00.000Z", project: "acme/alpha" },
      { provider: "gemini", identity: "gem-member-9", bucket: "2026-12-05T14:00:00.000Z", project: "acme/alpha" },
    ]);
  });

  test("never fabricates a project when no transcripts exist on that day", () => {
    const hour1 = Date.parse("2026-12-05T10:00:00.000Z");
    const res = resolveWindowProjects(
      [{ provider: "gemini", identity: "gem-member-1", bucketMs: hour1, bucketIso: new Date(hour1).toISOString(), dayStartMs, dayEndMs }],
      [{
        provider: "gemini",
        identity: "agy-host",
        projectKey: "acme/alpha",
        startMs: Date.parse("2026-12-04T10:00:00.000Z"),
        endMs: Date.parse("2026-12-04T11:00:00.000Z"),
        weight: 50_000,
      }],
    );
    expect(res).toEqual([]);
  });

  test("decodeProjectKey handles t3-<hex> worktrees without host prefix and dot-prefixed repos while rejecting .git", () => {
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-dae8f36581b4-mc3")).toBe("acme/mc3");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-9ccfd3164195--cluster")).toBe("acme/.cluster");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-h-9ccfd3164195--ais")).toBe("acme/.ais");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme--base--cluster")).toBe("acme/.cluster");
    expect(decodeProjectKey("-srv-repositories--worktrees-Acme-t3-9ccfd3164195--git")).toBeUndefined();
  });

  test("decodeProjectKey picks the unique longest matching repo for same-org worktree suffix collisions", () => {
    const known = ["acme/service-bff", "acme/bff", "acme/app-one"];
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1-service-bff", known)).toBe("acme/service-bff");
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1-bff", known)).toBe("acme/bff");
    // Same-length collision in the same org (e.g. dot vs hyphen) stays ambiguous.
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1-foo-bar", ["acme/foo.bar", "acme/foo-bar"])).toBeUndefined();
    // Cross-org collision stays ambiguous.
    expect(decodeProjectKey("-srv-repositories--worktrees-a-b-task-c", ["a/c", "a-b/c"])).toBeUndefined();
    // A dotted owner is a host name, not an organisation: it never becomes a known label.
    expect(decodeProjectKey("-srv-repositories--worktrees-a-b-task-1-service-bff", ["a.b/service-bff", "a-b/bff"])).toBe("a-b/bff");
  });

  test("decodeProjectKey canonicalises a trailing .git", () => {
    expect(decodeProjectKey("acme/repo.git")).toBe("acme/repo");
    expect(decodeProjectKey("acme/.git")).toBeUndefined();
  });

  test("decodeProjectKey rejects garbage file-name and internal dot labels while keeping real dot-repos", () => {
    for (const garbage of [
      "acme/README.md",
      "acme/notes.txt",
      "acme/fix.patch",
      `${"acme/main"}.${"tf"}`,
      "acme/foo-",
      "acme/.data",
      "acme/.claude",
      "acme/.agents",
    ]) {
      expect(decodeProjectKey(garbage)).toBeUndefined();
      expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-1-foo", [garbage])).toBeUndefined();
    }
    expect(decodeProjectKey("acme/.cluster")).toBe("acme/.cluster");
    expect(decodeProjectKey("acme/.ais")).toBe("acme/.ais");
  });

  test("isRepoScopedProjectKey distinguishes repo-scoped archive keys from org roots and generic folders", () => {
    const known = ["acme/widget", "acme/app", "acme-co/portal"];
    // Repo-scoped paths (even when not in `known`) return true so they never inherit another session's window project.
    expect(isRepoScopedProjectKey("-srv-repositories--worktrees-Acme-task-9-my-repo", known)).toBe(true);
    expect(isRepoScopedProjectKey("-srv-repositories-acme-app-server", known)).toBe(true);
    expect(isRepoScopedProjectKey("--srv-repositories-acme-app-server--", known)).toBe(true);
    expect(isRepoScopedProjectKey("/srv/repositories/Acme/Widget", known)).toBe(true);
    expect(isRepoScopedProjectKey("acme/widget", known)).toBe(true);
    // Org roots, generic home/workspace dirs, and sentinel `_` return false so fallback remains allowed.
    expect(isRepoScopedProjectKey("-srv-repositories-acme", known)).toBe(false);
    expect(isRepoScopedProjectKey("-srv-repositories-acme-co", known)).toBe(false);
    expect(isRepoScopedProjectKey("-srv-repositories--worktrees-acme", known)).toBe(false);
    expect(isRepoScopedProjectKey("-srv-repositories--worktrees-acme-co", known)).toBe(false);
    expect(isRepoScopedProjectKey("/srv/repositories/Acme", known)).toBe(false);
    expect(isRepoScopedProjectKey("-home-user", known)).toBe(false);
    expect(isRepoScopedProjectKey("-tmp-scratch", known)).toBe(false);
    expect(isRepoScopedProjectKey("_", known)).toBe(false);
    expect(isRepoScopedProjectKey("", known)).toBe(false);
  });
});
