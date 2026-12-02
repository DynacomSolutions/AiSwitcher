import { describe, expect, test } from "bun:test";
import { isReportableModel } from "../src/lib/model-id";
import { isReportableModel as serverCheck } from "../../../src/shared/model-id";

describe("web model id check", () => {
  const cases: Array<[unknown, boolean]> = [
    ["claude-opus-5", true],
    ["", false],
    ["  ", false],
    ["<synthetic>", false],
    ["<anything>", false],
    ["unknown", false],
    ["Unknown", false],
    ["(no model reported)", false],
    [undefined, false],
    [null, false],
  ];
  test("rejects junk ids and agrees with the server check", () => {
    for (const [id, expected] of cases) {
      expect(isReportableModel(id)).toBe(expected);
      expect(serverCheck(id)).toBe(expected);
    }
  });
});
