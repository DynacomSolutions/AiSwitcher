import { describe, expect, test } from "bun:test";
import { groupApps, keyExpiryText, parseConsumerInput, sortRows, sumKnown, targetHref, gatewaySchema } from "../../apps/web/src/features/gateway/model.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import type { GatewayAppDto, GatewayConsumerDto } from "../../apps/web/src/types/api.ts";

const key = (name: string, over: Partial<GatewayAppDto> = {}): GatewayAppDto => ({
  name, owner: "team", namespace: "ns", provider: "anthropic", style: "x",
  target: { kind: "pool" }, effectiveReservePercent: 100, state: "active", consumer: name.split("-")[0] ?? name, defaultConsumer: name.split("-")[0] ?? name,
  tokens: [], usage1d: 1, usage7d: 10, ...over,
});
const apps = [
  key("agents-claude", { usage1d: 5, usage7d: 50, lastUsedAt: "2026-12-01T10:00:00Z" }),
  key("agents-codex", { provider: "openai", target: { kind: "pin", identity: "alpha" }, usage1d: 2, usage7d: 20, lastUsedAt: "2026-12-02T10:00:00Z" }),
  key("agents-old", { state: "revoked", usage7d: 100 }),
  key("solo", { usage1d: null, usage7d: null }),
];
const consumers: GatewayConsumerDto[] = [
  { name: "agents", keys: ["agents-claude", "agents-codex", "agents-old"], providers: ["anthropic", "openai"], usage1d: 8, usage7d: 170 },
  { name: "solo", keys: ["solo"], providers: ["anthropic"], usage1d: null, usage7d: null },
];
const none = { provider: [], state: [], q: "" };

describe("gateway grouping", () => {
  test("groups keys under their app and hides revoked by default", () => {
    const rows = groupApps(apps, consumers, none);
    expect(rows.map((r) => r.name)).toEqual(["agents", "solo"]);
    expect(rows[0]?.keys.map((k) => k.name)).toEqual(["agents-claude", "agents-codex"]);
    expect(rows[0]?.usage7d).toBe(70);
    expect(rows[0]?.providers).toEqual(["anthropic", "openai"]);
    expect(rows[0]?.lastUsedAt).toBe("2026-12-02T10:00:00Z");
    expect(rows[1]?.usage7d).toBeNull();
  });
  test("state, provider and text filters apply to keys", () => {
    expect(groupApps(apps, consumers, { ...none, state: ["revoked"] }).map((r) => r.keys.map((k) => k.name))).toEqual([["agents-old"]]);
    expect(groupApps(apps, consumers, { ...none, provider: ["openai"] })[0]?.keys.map((k) => k.name)).toEqual(["agents-codex"]);
    expect(groupApps(apps, consumers, { ...none, q: "ALPHA" }).map((r) => r.name)).toEqual(["agents"]);
    expect(groupApps(apps, consumers, { ...none, q: "nothing" })).toEqual([]);
  });
  test("a key missing from the consumers array still shows under its own app", () => {
    const rows = groupApps([...apps, key("extra-claude", { consumer: "extra" })], consumers, none);
    expect(rows.map((r) => r.name)).toContain("extra");
  });
  test("sorting", () => {
    const rows = groupApps(apps, consumers, none);
    expect(sortRows(rows, "usage7d").map((r) => r.name)).toEqual(["agents", "solo"]);
    expect(sortRows(rows, "name").map((r) => r.name)).toEqual(["agents", "solo"]);
    expect(sortRows(rows, "keys")[0]?.name).toBe("agents");
    expect(sortRows(rows, "last-used")[0]?.name).toBe("agents");
  });
  test("sums ignore unknown figures", () => {
    expect(sumKnown([null, 3, 4])).toBe(7);
    expect(sumKnown([null, null])).toBeNull();
  });
  test("target links", () => {
    expect(targetHref(apps[1]!)).toBe("/identities/openai/alpha");
    expect(targetHref(apps[0]!)).toBe("/identities?provider=anthropic");
  });
  test("app input", () => {
    expect(parseConsumerInput("", "agents")).toEqual({});
    expect(parseConsumerInput("agents", "agents")).toEqual({});
    expect(parseConsumerInput("new-app", "agents")).toEqual({ value: "new-app" });
    expect(parseConsumerInput("Bad Name", "agents").error).toBeDefined();
  });
  test("url state round trip", () => {
    const state = { provider: ["openai"], state: ["active", "revoked"], q: "alpha", sort: "name" as const };
    const params = writeUrlState(gatewaySchema, state, new URLSearchParams());
    expect(parseUrlState(gatewaySchema, params)).toEqual(state);
    expect(writeUrlState(gatewaySchema, parseUrlState(gatewaySchema, new URLSearchParams()), new URLSearchParams()).toString()).toBe("");
  });
});

describe("key expiry text", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  test("a future expiry reads as expires in, never as a past time", () => {
    expect(keyExpiryText("2026-12-09T12:00:00Z", now)).toBe("expires in 7d");
    expect(keyExpiryText("2026-12-02T15:30:00Z", now)).toBe("expires in 3h");
    expect(keyExpiryText("2026-12-02T12:00:20Z", now)).toBe("expires in under a minute");
  });
  test("a past expiry reads as expired", () => {
    expect(keyExpiryText("2026-12-02T10:00:00Z", now)).toBe("expired 2h ago");
    expect(keyExpiryText("2026-12-02T12:00:00Z", now)).toBe("expired just now");
  });
  test("no expiry or a bad date shows nothing", () => {
    expect(keyExpiryText(undefined, now)).toBeNull();
    expect(keyExpiryText("not a date", now)).toBeNull();
  });
});
