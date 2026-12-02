import { describe, expect, test } from "bun:test";
import { foldJunkModels, isReportableModel, NO_MODEL_LABEL, reportableModelOrLabel } from "../../src/shared/model-id.ts";

const entry = (model: string, over: Record<string, number | string> = {}) => ({
  client: "claude", model, provider: "anthropic", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 0, cost: 0, ...over,
});

describe("isReportableModel", () => {
  test("rejects empty, missing, unknown and angle-bracket ids", () => {
    for (const id of [undefined, null, "", "   ", "unknown", "UNKNOWN", "<synthetic>", "<none>", NO_MODEL_LABEL, 7]) expect(isReportableModel(id)).toBe(false);
    for (const id of ["claude-opus-5", "gpt-5.6", "a<b>", "<a>b"]) expect(isReportableModel(id)).toBe(true);
  });
  test("maps junk to the fixed label", () => {
    expect(reportableModelOrLabel("<synthetic>")).toBe(NO_MODEL_LABEL);
    expect(reportableModelOrLabel("claude-opus-5")).toBe("claude-opus-5");
  });
});

describe("foldJunkModels", () => {
  test("folds junk rows under one label, keeps every total and drops empty rows", () => {
    const rows = [
      entry("claude-opus-5", { input: 10, output: 5, cost: 1 }),
      entry("<synthetic>", { input: 3, output: 2, messageCount: 1 }),
      entry("", { input: 4, cost: 0.5 }),
      entry("unknown"),
    ];
    const folded = foldJunkModels(rows);
    expect(folded.map((e) => e.model)).toEqual(["claude-opus-5", NO_MODEL_LABEL]);
    const sum = (list: typeof rows, key: "input" | "output" | "cost" | "messageCount") => list.reduce((s, e) => s + e[key], 0);
    for (const key of ["input", "output", "cost", "messageCount"] as const) expect(sum(folded, key)).toBe(sum(rows, key));
    expect(folded[1]).toMatchObject({ input: 7, output: 2, cost: 0.5, messageCount: 1 });
  });
  test("a junk row with nothing in it goes away", () => {
    expect(foldJunkModels([entry("<synthetic>")])).toEqual([]);
  });
  test("returns the same list when every id is real", () => {
    const rows = [entry("claude-opus-5", { input: 1 })];
    expect(foldJunkModels(rows)).toBe(rows);
  });
});
