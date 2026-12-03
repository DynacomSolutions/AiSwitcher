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

describe("filter pages share the sorted list field", () => {
  test("Models provider and app, and Sessions provider, identity, pool and flip, write one sorted list", async () => {
    const { MODELS_SCHEMA } = await import("../src/lib/models-check.ts");
    const { SESSIONS_SCHEMA } = await import("../src/lib/sessions-view.ts");
    const models = writeUrlState(MODELS_SCHEMA, { provider: ["kimi", "claude"], diff: false, app: ["b", "a"] }, new URLSearchParams()).toString();
    expect(models).toBe("app=a%2Cb&provider=claude%2Ckimi");
    expect(parseUrlState(MODELS_SCHEMA, new URLSearchParams("provider=kimi,claude")).provider).toEqual(["claude", "kimi"]);
    const sessions = writeUrlState(SESSIONS_SCHEMA, { ...parseUrlState(SESSIONS_SCHEMA, new URLSearchParams()), provider: ["kimi", "claude"], identity: ["codex.b", "claude.a"], pool: ["z", "y"], flip: ["s2", "s1"] }, new URLSearchParams()).toString();
    expect(sessions).toBe("flip=s1%2Cs2&identity=claude.a%2Ccodex.b&pool=y%2Cz&provider=claude%2Ckimi");
    expect(parseUrlState(SESSIONS_SCHEMA, new URLSearchParams("provider=kimi,claude")).provider).toEqual(["claude", "kimi"]);
  });
  test("no page keeps its own list reader: only the shared field splits a comma list", async () => {
    const { readFileSync } = await import("node:fs");
    const pricing = readFileSync(new URL("../src/lib/pricing.ts", import.meta.url), "utf8");
    expect(pricing).not.toContain('.split(",")');
    expect(pricing).toContain("sortedListField");
  });
});
