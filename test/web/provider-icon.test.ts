import { describe, expect, test } from "bun:test";
import { PROVIDER_MONOGRAMS, resolveProviderEntry } from "../../apps/web/src/lib/provider-icon.ts";

describe("provider icon lookup", () => {
  test("registers aws-bedrock alongside bedrock with the same monogram and colour", () => {
    const bedrock = resolveProviderEntry("bedrock", PROVIDER_MONOGRAMS);
    const awsBedrock = resolveProviderEntry("aws-bedrock", PROVIDER_MONOGRAMS);
    expect(bedrock.entry).toEqual({ monogram: "B", color: "#ff9900" });
    expect(awsBedrock.entry).toEqual({ monogram: "B", color: "#ff9900" });
  });

  test("maps tool names to their provider keys", () => {
    expect(resolveProviderEntry("grok", PROVIDER_MONOGRAMS)).toEqual({ key: "xai", entry: { monogram: "X", color: "#e4e4e7" } });
    expect(resolveProviderEntry("opencode-go", PROVIDER_MONOGRAMS)).toEqual({ key: "opencode-go", entry: { monogram: "O", color: "#2dd4bf" } });
  });
});
