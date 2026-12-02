import { expect, test } from "bun:test";
import { runWrapper } from "../../src/shared/run-wrapper.ts";

// Keeps run-wrapper.ts inside the CI dependency graph, so a change to it selects tests
// instead of failing open to a full run. The launch path itself runs in the shim tests.
test("run-wrapper exports the launch entry point", () => {
  expect(typeof runWrapper).toBe("function");
});
