import { describe, expect, test } from "bun:test";
import { boolField, enumField, listField, sortedListField, numberEnumField, parseUrlState, textField, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";

const schema = {
  provider: listField(),
  since: numberEnumField([7, 30, 90, 0] as const, 30),
  q: textField(),
  metric: enumField(["cost", "tokens"] as const, "cost"),
  used: boolField(true),
};

describe("url state", () => {
  test("defaults for an empty query", () => {
    expect(parseUrlState(schema, new URLSearchParams())).toEqual({ provider: [], since: 30, q: "", metric: "cost", used: true });
  });

  test("invalid values fall back to the default", () => {
    const state = parseUrlState(schema, new URLSearchParams("since=5&metric=x&used=maybe"));
    expect(state).toEqual({ provider: [], since: 30, q: "", metric: "cost", used: true });
  });

  test("round trip", () => {
    const state = { provider: ["claude", "codex"], since: 0 as const, q: "a b", metric: "tokens" as const, used: false };
    const text = writeUrlState(schema, state).toString();
    expect(parseUrlState(schema, new URLSearchParams(text))).toEqual(state);
  });

  test("defaults are removed and keys are sorted", () => {
    const base = new URLSearchParams("zeta=1&since=7");
    const out = writeUrlState(schema, { provider: ["codex"], since: 30, q: "", metric: "tokens", used: true }, base);
    expect(out.toString()).toBe("metric=tokens&provider=codex&zeta=1");
  });

  test("lists use one comma-separated key", () => {
    const out = writeUrlState(schema, { provider: ["a", "b"], since: 30, q: "", metric: "cost", used: true });
    expect(out.getAll("provider")).toEqual(["a,b"]);
  });

  test("a list with an allowed set drops unknown items", () => {
    const only = { kind: listField(["chat", "mcp"]) };
    expect(parseUrlState(only, new URLSearchParams("kind=mcp,zzz,chat,mcp")).kind).toEqual(["mcp", "chat"]);
  });

  test("a default of true that is turned off writes 0", () => {
    const out = writeUrlState(schema, { provider: [], since: 30, q: "", metric: "cost", used: false });
    expect(out.toString()).toBe("used=0");
  });

  test("a sorted list: one value, several, repeats, unknown items, the old single form and an empty list", () => {
    const schema = { provider: sortedListField(), status: sortedListField(["ok", "expired"]) };
    const read = (query: string) => parseUrlState(schema, new URLSearchParams(query));
    expect(read("provider=b")).toEqual({ provider: ["b"], status: [] });
    expect(read("provider=c%2Ca%2Cb%2Ca").provider).toEqual(["a", "b", "c"]);
    expect(read("status=ok%2Cnope%2Cexpired").status).toEqual(["expired", "ok"]);
    expect(read("provider=").provider).toEqual([]);
    // The address is one stable form whatever the click order, and an empty list removes the key.
    expect(writeUrlState(schema, { provider: ["b", "a", "b"], status: ["ok"] }).toString()).toBe("provider=a%2Cb&status=ok");
    expect(writeUrlState(schema, { provider: [], status: [] }, new URLSearchParams("provider=a&keep=1")).toString()).toBe("keep=1");
  });
});
