import { describe, expect, test } from "bun:test";
import {
  buildAccountTree, checkState, collapseSelection, expandSelection, poolTokens, splitToken, toggleTokens,
} from "../../apps/web/src/lib/account-tree.ts";
import type { PoolsUsageResponse, RegistryDto } from "../../apps/web/src/types/api.ts";

const id = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#000000", ...extra });
const registries = [
  { toolName: "claude", path: "p", identities: [id("alpha"), id("beta"), id("gamma"), id("old", { retired: true }), id("poolrow", { swapPool: { accounts: [] } })] },
  { toolName: "codex", path: "p", identities: [id("delta"), id("skipped", { excluded: "unknown" })] },
] as unknown as RegistryDto[];
const pools = [{ tool: "claude", name: "team", members: [{ name: "alpha", allowed: true }, { name: "beta", allowed: true }] }] as PoolsUsageResponse["pools"];
const tree = buildAccountTree(registries, pools);

describe("account tree", () => {
  test("groups pools, direct and retired, hides pool rows and excluded", () => {
    const claude = tree.providers.find((p) => p.provider === "claude")!;
    expect(claude.pools.map((p) => p.name)).toEqual(["team"]);
    expect(claude.direct.map((i) => i.name)).toEqual(["gamma"]);
    expect(claude.retired.map((i) => i.name)).toEqual(["old"]);
    expect(tree.providers.find((p) => p.provider === "codex")!.direct.map((i) => i.name)).toEqual(["delta"]);
  });

  test("tokens split at the first dot", () => {
    expect(splitToken("claude.a.b")).toEqual({ provider: "claude", name: "a.b" });
    expect(splitToken("nodot")).toBeNull();
  });

  test("a pool token expands to its members", () => {
    expect([...expandSelection(tree, { identity: [], pool: ["claude.team"] })].sort()).toEqual(["claude.alpha", "claude.beta"]);
  });

  test("a fully selected pool collapses to one pool token", () => {
    expect(collapseSelection(tree, new Set(["claude.alpha", "claude.beta", "claude.gamma"]))).toEqual({ identity: ["claude.gamma"], pool: ["claude.team"] });
  });

  test("a partly selected pool stays as identity tokens", () => {
    expect(collapseSelection(tree, new Set(["claude.alpha"]))).toEqual({ identity: ["claude.alpha"], pool: [] });
  });

  test("ticking a pool selects all members, ticking again clears", () => {
    const pool = tree.providers[0]!.pools[0]!;
    const on = toggleTokens(tree, { identity: ["claude.alpha"], pool: [] }, poolTokens(pool));
    expect(on).toEqual({ identity: [], pool: ["claude.team"] });
    expect(toggleTokens(tree, on, poolTokens(pool))).toEqual({ identity: [], pool: [] });
  });

  test("check state has three values", () => {
    const sel = new Set(["a"]);
    expect(checkState(["a", "b"], sel)).toBe("mixed");
    expect(checkState(["a"], sel)).toBe("checked");
    expect(checkState(["b"], sel)).toBe("unchecked");
    expect(checkState([], sel)).toBe("unchecked");
  });
});
