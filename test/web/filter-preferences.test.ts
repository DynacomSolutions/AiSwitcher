import { describe, expect, test } from "bun:test";
import { changedKeys, cleanPages, mergeServerPages, overlayParams, prefsFromPatch, withSavedDefaults } from "../../apps/web/src/lib/filter-preferences-core.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import { USAGE_SCHEMA } from "../../apps/web/src/lib/usage-view.ts";

describe("saved filter preferences", () => {
  test("Usage defaults to monthly and cost when nothing is saved", () => {
    const state = parseUrlState(withSavedDefaults(USAGE_SCHEMA, {}), new URLSearchParams());
    expect([state.g, state.metric]).toEqual(["month", "cost"]);
  });

  test("a saved value beats the default, an URL value beats a saved value", () => {
    const schema = withSavedDefaults(USAGE_SCHEMA, { g: "week", metric: "tokens", since: "30", provider: "anthropic,openai" });
    const empty = parseUrlState(schema, new URLSearchParams());
    expect([empty.g, empty.metric, empty.since, empty.provider]).toEqual(["week", "tokens", 30, ["anthropic", "openai"]]);
    const url = parseUrlState(schema, new URLSearchParams("g=day&provider=google"));
    expect([url.g, url.metric, url.provider]).toEqual(["day", "tokens", ["google"]]);
  });

  test("an invalid saved value falls back to the page default", () => {
    const state = parseUrlState(withSavedDefaults(USAGE_SCHEMA, { g: "hour", since: "5", metric: 3 }), new URLSearchParams());
    expect([state.g, state.metric, state.since]).toEqual(["month", "cost", 0]);
  });

  test("a saved empty list clears a filter, excluded keys never apply", () => {
    const schema = withSavedDefaults(USAGE_SCHEMA, { provider: "", from: "2026-11-01" }, ["from"]);
    const state = parseUrlState(schema, new URLSearchParams());
    expect([state.provider, state.from]).toEqual([[], ""]);
  });

  test("a value equal to the saved default leaves the URL, another value is written", () => {
    const schema = withSavedDefaults(USAGE_SCHEMA, { g: "week" });
    expect(writeUrlState(schema, { ...parseUrlState(schema, new URLSearchParams()) }).toString()).toBe("");
    expect(writeUrlState(schema, { ...parseUrlState(schema, new URLSearchParams()), g: "day" }).toString()).toBe("g=day");
  });

  test("prefsFromPatch formats the touched keys only and skips excluded and unknown keys", () => {
    expect(prefsFromPatch(USAGE_SCHEMA, { g: "week", provider: ["b", "a"], from: "2026-11-01", nope: 1 }, ["from"])).toEqual({ g: "week", provider: "a,b" });
    expect(changedKeys({ g: "week" }, { g: "week", metric: "cost" })).toEqual({ metric: "cost" });
  });

  test("overlayParams adds saved keys that the URL lacks and keeps the URL ones", () => {
    const out = overlayParams(new URLSearchParams("sort=name"), { sort: "x", used: "0", provider: "" }, ["sort", "used", "provider"]);
    expect(out.toString()).toBe("sort=name&used=0");
    const same = new URLSearchParams("a=1");
    expect(overlayParams(same, {}, ["a"])).toBe(same);
  });

  test("mergeServerPages protects in-flight keys too", () => {
    expect(mergeServerPages({ usage: { g: "month" } }, { usage: { g: "day" } }, {}, { usage: { g: "day" } })).toEqual({ usage: { g: "day" } });
  });

  test("cleanPages drops bad pages and values, mergeServerPages keeps unsent local keys", () => {
    expect(cleanPages({ pages: { usage: { g: "month", bad: { x: 1 } }, "Bad Page": { g: 1 }, list: [1] } })).toEqual({ usage: { g: "month" } });
    expect(cleanPages(null)).toEqual({});
    expect(mergeServerPages({ usage: { g: "month", metric: "cost" } }, { usage: { g: "day" }, logs: { a: "1" } }, { usage: { g: "day" } })).toEqual({ usage: { g: "day", metric: "cost" }, logs: { a: "1" } });
  });
});
