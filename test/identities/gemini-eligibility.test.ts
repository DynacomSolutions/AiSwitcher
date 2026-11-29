import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anyGeminiRegistryExists, classifyGeminiIdentity, isGeminiIdentityExcluded } from "../../src/identities/gemini-eligibility.ts";

let dir: string;
let regA: string;
let regB: string;
const id = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: join(dir, name), ...extra });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ais-gemini-elig-"));
  regA = join(dir, "a.json");
  regB = join(dir, "b.json");
  await writeFile(
    regA,
    JSON.stringify({
      version: 1,
      identities: [id("work", { retired: true }), id("gone", { retired: true, aliases: ["gone-alias"] }), id("live1"), id("pool1", { swapPool: { accounts: ["live1"] } })],
    }),
  );
  await writeFile(regB, JSON.stringify({ version: 1, identities: [id("work")] }));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("which names may hold a Google One AI login", () => {
  test("retirement is per registry: live in one registry is usable, retired in every holder is refused", async () => {
    expect(await classifyGeminiIdentity("work", [regA, regB])).toEqual({ verdict: "live", name: "work" });
    expect(await classifyGeminiIdentity("work", [regA])).toEqual({ verdict: "retired" });
    expect(await classifyGeminiIdentity("gone", [regA, regB])).toEqual({ verdict: "retired" });
    expect(await classifyGeminiIdentity("gone-alias", [regA, regB])).toEqual({ verdict: "retired" });
    expect(await classifyGeminiIdentity("live1", [regA, regB])).toEqual({ verdict: "live", name: "live1" });
  });

  test("a pool is refused, a name that no registry holds is unknown, and an unreadable registry is skipped", async () => {
    expect(await classifyGeminiIdentity("pool1", [regA, regB])).toEqual({ verdict: "pool" });
    expect(await classifyGeminiIdentity("nobody", [regA, regB])).toEqual({ verdict: "unknown" });
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{not json");
    expect(await classifyGeminiIdentity("live1", [broken, regA])).toEqual({ verdict: "live", name: "live1" });
  });

  test("the keep-alive exclusion covers retired names, pools and deleted names (in no registry), never live ones", async () => {
    const ex = (n: string) => isGeminiIdentityExcluded(n, [regA, regB]);
    expect(await ex("gone")).toBe(true);
    expect(await ex("pool1")).toBe(true);
    expect(await ex("work")).toBe(false);
    expect(await ex("live1")).toBe(false);
    // A name in no registry was deleted: every gateway replica imports all registries.
    expect(await ex("nobody")).toBe(true);
  });

  test("with no registry file at all nothing is excluded for being unknown; a retired name in a file that exists still is", async () => {
    const none = [join(dir, "absent-1.json"), join(dir, "absent-2.json")];
    expect(await anyGeminiRegistryExists(none)).toBe(false);
    expect(await anyGeminiRegistryExists([...none, regA])).toBe(true);
    expect(await isGeminiIdentityExcluded("nobody", none)).toBe(false);
    expect(await isGeminiIdentityExcluded("nobody", [...none, regA])).toBe(true);
    expect(await isGeminiIdentityExcluded("gone", [...none, regA])).toBe(true);
    // A registry file that exists but is empty or unreadable still counts as a registry: the name is unknown, so excluded.
    const empty = join(dir, "empty.json");
    await writeFile(empty, "");
    expect(await isGeminiIdentityExcluded("nobody", [...none, empty])).toBe(true);
  });
});
