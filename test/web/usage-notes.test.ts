import { expect, test } from "bun:test";
import { failedSourcesText, noDaySplitText, noticeNames } from "../../apps/web/src/lib/usage-notes.ts";

test("a read failure keeps its wording", () => {
  expect(failedSourcesText(0)).toBe("");
  expect(failedSourcesText(1)).toBe("1 usage source could not be read, so totals may be partial.");
  expect(failedSourcesText(4)).toBe("4 usage sources could not be read, so totals may be partial.");
});

test("a source with no per-day split is a design limit, never a failure", () => {
  expect(noDaySplitText(0)).toBe("");
  expect(noDaySplitText(4)).toBe("4 sources have no per-day split, so they are not in these charts.");
  expect(noDaySplitText(1)).toBe("1 source has no per-day split, so it is not in these charts.");
  expect(noDaySplitText(4)).not.toContain("could not be read");
});

test("the names list provider and identity, sorted, once each", () => {
  expect(noticeNames([
    { provider: "openai", identity: "b1" }, { provider: "aws-bedrock", identity: "a1" }, { provider: "openai", identity: "b1" },
  ])).toEqual(["aws-bedrock / a1", "openai / b1"]);
});
