import { describe, expect, test } from "bun:test";
import { isRemovedProvider, REMOVED_PROVIDERS } from "../../src/shared/removed-providers.ts";

describe("removed providers", () => {
  test("ali is removed, matched without case or padding", () => {
    expect(REMOVED_PROVIDERS.has("ali")).toBe(true);
    expect(isRemovedProvider(" ALI ")).toBe(true);
  });
  test("live providers and look-alikes are not removed", () => {
    expect(isRemovedProvider("zai")).toBe(false);
    expect(isRemovedProvider("alibaba")).toBe(false);
    expect(isRemovedProvider("")).toBe(false);
  });
});
