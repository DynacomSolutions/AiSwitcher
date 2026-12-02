import { describe, expect, test } from "bun:test";

import { parseUrlState, sortedListField, writeUrlState } from "../src/lib/url-state-core.ts";

const schema = { provider: sortedListField(["claude", "codex", "grok"]) } as const;
const read = (q: string) => parseUrlState(schema, new URLSearchParams(q)).provider;
const write = (value: string[]) => writeUrlState(schema, { provider: value }, new URLSearchParams()).toString();

describe("sorted list field", () => {
  test("one value (the old single form)", () => expect(read("provider=codex")).toEqual(["codex"]));
  test("several values come back sorted", () => expect(read("provider=grok,claude")).toEqual(["claude", "grok"]));
  test("unknown values are dropped", () => expect(read("provider=nope,codex")).toEqual(["codex"]));
  test("a missing or empty key is an empty selection", () => {
    expect(read("")).toEqual([]);
    expect(read("provider=")).toEqual([]);
  });
  test("write gives one sorted comma list, no repeats, and no key when empty", () => {
    expect(write(["grok", "claude", "grok"])).toBe("provider=claude%2Cgrok");
    expect(write([])).toBe("");
  });
});
