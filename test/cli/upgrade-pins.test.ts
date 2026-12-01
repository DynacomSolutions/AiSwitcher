import { describe, expect, test } from "bun:test";
import { buildPins } from "../../src/cli/provider-clis.ts";
import { pinsWithInstalled } from "../../src/cli/upgrade-pins.ts";

describe("ais upgrade --pins", () => {
  test("a latest CLI carries the installed version, a source pin carries none", async () => {
    const probed: string[] = [];
    const file = await pinsWithInstalled(async (binary) => {
      probed.push(binary);
      return binary === "claude" ? "1.2.3" : null;
    });
    expect(file.providers.claude![0]!.installed).toBe("1.2.3");
    expect(file.providers.codex![0]!.installed).toBeNull();
    const zcode = file.providers.zai!.find((c) => c.binary === "zcode")!;
    expect(zcode.installed).toBeUndefined();
    expect(zcode.pin).toMatchObject({ kind: "source", version: "3.18.2", probeVersion: "0.17.1" });
    expect(probed).not.toContain("zcode");
    expect(probed).not.toContain("agy");
  });

  test("the output is JSON that round-trips and carries every provider", async () => {
    const file = await pinsWithInstalled(async () => null);
    expect(JSON.parse(JSON.stringify(file))).toEqual(file);
    expect(Object.keys(file.providers).sort()).toEqual(Object.keys(buildPins().providers).sort());
  });
});
