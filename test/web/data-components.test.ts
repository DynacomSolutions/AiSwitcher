import { describe, expect, test } from "bun:test";
import { boundaryState, segmentPercents, selectionSummary } from "../../apps/web/src/lib/data-parts.ts";

describe("data components, pure parts", () => {
  test("segment percentages add up to 100", () => {
    expect(segmentPercents([1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(100);
    expect(segmentPercents([50, 30, 20])).toEqual([50, 30, 20]);
    expect(segmentPercents([0, 0])).toEqual([0, 0]);
    expect(segmentPercents([5, -3, Number.NaN])).toEqual([100, 0, 0]);
  });

  test("boundary states", () => {
    const base = { data: undefined, isPending: true, isFetching: true, isError: false };
    expect(boundaryState(base)).toBe("skeleton");
    expect(boundaryState({ ...base, isPending: false, isFetching: false, isError: true })).toBe("error");
    expect(boundaryState({ data: 1, isPending: false, isFetching: false, isError: false })).toBe("data");
    expect(boundaryState({ data: 1, isPending: false, isFetching: true, isError: false })).toBe("updating");
    expect(boundaryState({ data: 1, isPending: false, isFetching: false, isError: true })).toBe("error");
  });

  test("selection summary", () => {
    const options = [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }];
    expect(selectionSummary(options, [])).toBe("All");
    expect(selectionSummary(options, ["b"])).toBe("Beta");
    expect(selectionSummary(options, ["a", "b"])).toBe("2 selected");
  });
});
