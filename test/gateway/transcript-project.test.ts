import { describe, expect, test } from "bun:test";
import { decodeClaudeProjectKey, uniqueProject } from "../../src/gateway/transcript-project.ts";

// Synthetic names only.
const WT = "-srv-repositories--worktrees-Acme-task-9-Widget";
const WT_HYPHEN = "-srv-repositories--worktrees-Acme-task-9-Big-Widget";

describe("decodeClaudeProjectKey", () => {
  test("worktree and plain layouts", () => {
    expect(decodeClaudeProjectKey(WT)).toBe("acme/widget");
    expect(decodeClaudeProjectKey("-srv-repositories-Acme-Widget")).toBe("acme/widget");
  });
  test("a hyphenated repository needs a known label, else it is not guessed from the key alone", () => {
    expect(decodeClaudeProjectKey(WT_HYPHEN, ["acme/big-widget"])).toBe("acme/big-widget");
    expect(decodeClaudeProjectKey(WT_HYPHEN)).toBe("acme/widget");
  });
  test("a folder that is not under the two layouts stays unattributed", () => {
    expect(decodeClaudeProjectKey("-srv-scratch-thing")).toBeUndefined();
    expect(decodeClaudeProjectKey("-srv-repositories--data-Acme-Widget")).toBeUndefined();
  });
});

describe("uniqueProject (a request with no session id)", () => {
  test("one project in the hour is used; two are ambiguous and stay unattributed", () => {
    expect(uniqueProject([WT, WT])).toBe("acme/widget");
    expect(uniqueProject([WT, "-srv-repositories-Acme-Other"])).toBeUndefined();
    expect(uniqueProject([WT, "-srv-scratch"])).toBeUndefined();
    expect(uniqueProject([])).toBeUndefined();
  });
});
