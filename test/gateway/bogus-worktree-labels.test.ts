import { describe, expect, test } from "bun:test";
import { projectFromCwd } from "../../src/cli/sessions/indexer-shared.ts";
import { decodeProjectKey, isRepoScopedProjectKey } from "../../src/gateway/transcript-project.ts";
import { PROJECTS_ROLLUP_INSERT_SQL } from "../../src/gateway/projects-rollup-pg.ts";
import { validProjectLabel } from "../../src/shared/project-label.ts";

describe("projectFromCwd names the repository, not a worktree subfolder", () => {
  test("repo-local worktree subfolders", () => {
    for (const sub of ["packages", "app", "schema", "node_modules"]) {
      expect(projectFromCwd(`/srv/repositories/acme/service-bff/.worktrees/feature-branch/${sub}`)).toBe("acme/service-bff");
    }
  });
  test("canonical layouts still work", () => {
    expect(projectFromCwd("/srv/repositories/.worktrees/acme/.base/service-bff")).toBe("acme/service-bff");
    expect(projectFromCwd("/srv/repositories/.worktrees/acme/task/service-bff/src")).toBe("acme/service-bff");
    expect(projectFromCwd("/srv/repositories/acme/service-bff")).toBe("acme/service-bff");
  });
  test("worktree folders without a repo are rejected", () => {
    expect(projectFromCwd("/srv/repositories/.worktrees/acme/task/node_modules")).toBeNull();
    expect(projectFromCwd("/srv/repositories/.worktrees/acme/task")).toBeNull();
  });
});

describe("validProjectLabel rejects bogus labels", () => {
  test("rejected", () => {
    for (const bad of ["service-bff/.base", "feature/node_modules", "registry.example.invalid/app", "acme/.worktrees", "feature-branch/packages/node_modules"]) {
      expect(validProjectLabel(bad)).toBeUndefined();
    }
  });
  test("accepted", () => {
    expect(validProjectLabel("acme/service-bff")).toBe("acme/service-bff");
  });
});

describe("lossy project keys", () => {
  const known = ["acme/service-bff"];
  test("repo-local worktree key gives the repository", () => {
    const key = "-srv-repositories-acme-service-bff--worktrees-feature-branch-packages";
    expect(decodeProjectKey(key, known)).toBe("acme/service-bff");
    expect(isRepoScopedProjectKey(key, known)).toBe(true);
  });
  test("canonical worktree key still works", () => {
    expect(decodeProjectKey("-srv-repositories--worktrees-acme-task-service-bff", known)).toBe("acme/service-bff");
  });
});

describe("rollup SQL", () => {
  test("filters bogus labels", () => {
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("node_modules");
    expect(PROJECTS_ROLLUP_INSERT_SQL).toContain("(\\.base|\\.worktrees|node_modules");
  });
});

describe("repositories branch and migration 0068", () => {
  test("dotted orgs and tooling repos are rejected on the repositories branch", () => {
    expect(projectFromCwd("/srv/repositories/registry.example.test/pkg")).toBeNull();
    expect(projectFromCwd("/srv/repositories/acme/node_modules")).toBeNull();
    expect(projectFromCwd("/srv/repositories/acme/.worktrees")).toBeNull();
  });
  test("0068 is registered and rewinds the roll-up state", async () => {
    const src = await Bun.file(new URL("../../src/gateway/pg-store.ts", import.meta.url)).text();
    expect(src).toContain("0068_usage_projects_bogus_label_rewind");
    const sql = await Bun.file(new URL("../../src/gateway/migrations/0068_usage_projects_bogus_label_rewind.sql", import.meta.url)).text();
    expect(sql).toContain("UPDATE gateway_usage_projects_state");
    expect(sql).toContain("complete = false");
  });
});
