import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { planRelease, type ReleasePlanInput } from "../../scripts/ci/release-plan.ts";

const push: ReleasePlanInput = {
  event: "push",
  inputTag: "",
  inputDraft: false,
  inputPrerelease: false,
  version: "0.5.168",
  previousVersion: "0.5.167",
  tagExists: false,
  releaseExists: false,
  onMain: true,
};
const plan = (over: Partial<ReleasePlanInput>) => planRelease({ ...push, ...over });

describe("release plan", () => {
  test("a new stable version on main releases, never as a draft or prerelease", () => {
    expect(plan({})).toMatchObject({ release: true, tag: "v0.5.168", draft: false, prerelease: false });
  });
  test("a manual run passes the tag and flags through unchanged", () => {
    const input = { event: "workflow_dispatch", inputTag: "v0.5.167", inputDraft: true, inputPrerelease: true };
    expect(plan(input)).toMatchObject({ release: true, tag: "v0.5.167", draft: true, prerelease: true });
    expect(plan({ event: "workflow_dispatch", inputTag: "v0.5.167" })).toMatchObject({ release: true, draft: false, prerelease: false });
  });
  test("a manual run without a tag fails", () => {
    expect(() => plan({ event: "workflow_dispatch" })).toThrow();
  });
  test("an unsupported event fails", () => {
    expect(() => plan({ event: "schedule" })).toThrow();
  });
  test("a prerelease or build-metadata version never releases", () => {
    expect(plan({ version: "0.6.0-rc.1" }).release).toBe(false);
    expect(plan({ version: "0.6.0+build.5" }).release).toBe(false);
    expect(plan({ version: "" }).release).toBe(false);
  });
  test("an unchanged version never releases", () => {
    expect(plan({ version: "0.5.167" }).release).toBe(false);
  });
  test("a version that went down never releases", () => {
    expect(plan({ version: "0.5.166" }).release).toBe(false);
    expect(plan({ version: "0.4.999" }).release).toBe(false);
    expect(plan({ version: "0.5.9", previousVersion: "0.5.10" }).release).toBe(false);
  });
  test("a stable version after a prerelease of the same numbers releases", () => {
    expect(plan({ version: "0.6.0", previousVersion: "0.6.0-rc.1" })).toMatchObject({ release: true, tag: "v0.6.0" });
  });
  test("an unreadable previous version never releases", () => {
    expect(plan({ previousVersion: "" }).release).toBe(false);
    expect(plan({ previousVersion: "not-a-version" }).release).toBe(false);
  });
  test("an existing tag or release never releases twice", () => {
    expect(plan({ tagExists: true }).release).toBe(false);
    expect(plan({ releaseExists: true }).release).toBe(false);
  });
  test("a commit that is not on main never releases", () => {
    expect(plan({ onMain: false }).release).toBe(false);
  });
});

describe("release workflow wiring", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
  test("it starts on a push to main that changes package.json, and by hand, never on a schedule", () => {
    expect(workflow).toMatch(/push:\n\s+branches: \[main\]\n\s+paths: \[package\.json\]/);
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).not.toContain("schedule:");
  });
  test("every other job waits for the plan and the release reads the plan outputs", () => {
    for (const job of ["test", "build-tui", "build-extension"]) {
      expect(workflow).toMatch(new RegExp(`\\n  ${job}:\\n(?:    #[^\\n]*\\n)*    needs: plan\\n    if: needs\\.plan\\.outputs\\.release == 'true'`));
    }
    expect(workflow).toContain("needs: [plan, build, build-tui, build-extension]");
    expect(workflow).toContain("RELEASE_TAG: ${{ needs.plan.outputs.tag }}");
    expect(workflow).not.toContain("inputs.tag }}\n          RELEASE");
  });
});
