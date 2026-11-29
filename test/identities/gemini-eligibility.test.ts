import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyGeminiIdentity, isGeminiIdentityExcluded } from "../../src/identities/gemini-eligibility.ts";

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

  test("the keep-alive exclusion covers retired names and pools, never live or unknown ones", async () => {
    const ex = (n: string) => isGeminiIdentityExcluded(n, [regA, regB]);
    expect(await ex("gone")).toBe(true);
    expect(await ex("pool1")).toBe(true);
    expect(await ex("work")).toBe(false);
    expect(await ex("live1")).toBe(false);
    expect(await ex("nobody")).toBe(false);
  });
});
