import { describe, expect, test } from "bun:test";
import { deriveSessionIdentity, sessionFileMatchesIdentity, verifiedSessionFolder } from "../../src/gateway/historical-ingest.ts";

const root = "/srv/fixture/.claude/identities/alpha";
const relPath = "projects/-srv-repositories-acme-widget/abcd1234.jsonl";
const place = { kind: "claude", root, relPath };
const registry = new Map([[root, "alpha"]]);

describe("native Claude identity layout needs registry corroboration", () => {
  test("path alone never proves ownership", () => {
    expect(deriveSessionIdentity(place)).toBe("alpha");
    expect(sessionFileMatchesIdentity(place, "alpha")).toBe(false);
    expect(verifiedSessionFolder(place, "alpha", "abcd1234")).toBe("_");
  });
  test("registry entry for the exact directory proves it", () => {
    expect(sessionFileMatchesIdentity(place, "alpha", registry)).toBe(true);
    expect(verifiedSessionFolder(place, "alpha", "abcd1234", false, registry)).toBe("-srv-repositories-acme-widget");
  });
  test("a basename that differs from the registry account does not match", () => {
    const other = new Map([[root, "beta"]]);
    expect(sessionFileMatchesIdentity(place, "alpha", other)).toBe(false);
    expect(sessionFileMatchesIdentity(place, "beta", other)).toBe(true);
  });
  test("a registry without this directory gives no proof", () => {
    expect(sessionFileMatchesIdentity(place, "alpha", new Map([["/srv/fixture/.claude/identities/gamma", "alpha"]]))).toBe(false);
  });
  test("conflicting claims fail", () => {
    expect(sessionFileMatchesIdentity({ ...place, pool: "pool-x" }, "alpha", registry)).toBe(false);
    expect(sessionFileMatchesIdentity({ ...place, identity: "beta" }, "alpha", registry)).toBe(false);
    expect(sessionFileMatchesIdentity({ ...place, identity: "beta" }, "beta", registry)).toBe(false);
  });
  test("wrong session still yields no folder", () => {
    expect(verifiedSessionFolder(place, "alpha", "zzzz", false, registry)).toBe("_");
  });
});
