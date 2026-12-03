import { describe, expect, test } from "bun:test";
import { loadPoolRefs, poolRefsFromFile, poolsUsage } from "../../src/server/pools-usage.ts";
import type { LoadedFile } from "../../src/cli/identities/resolve-tool.ts";
import type { IdentitiesFile } from "../../src/identities/types.ts";

const period = { configured: true, rows: [] };
const base = {
  pools: async () => [{ tool: "claude", name: "pool", members: [{ name: "alpha", allowed: true }, { name: "beta", allowed: true }, { name: "gamma", allowed: true }] }],
  gateway: async () => period,
};

describe("poolsUsage member accounts", () => {
  test("adds the account and the shared-account list per member", async () => {
    const res = await poolsUsage({
      ...base,
      accounts: async () =>
        new Map([
          ["claude/alpha", { source: "gateway-member" as const, email: "alice@example.test", sharedWith: ["beta"] }],
          ["claude/beta", { source: "folder" as const, email: "alice@example.test", sharedWith: ["alpha"] }],
        ]),
    });
    const members = res.pools[0]!.members;
    expect(members[0]!.account?.email).toBe("alice@example.test");
    expect(members[0]!.account?.sharedWith).toEqual(["beta"]);
    expect(members[1]!.account?.sharedWith).toEqual(["alpha"]);
    expect(members[2]!.account).toBeUndefined();
  });

  test("a failed account read leaves the pools unchanged", async () => {
    const res = await poolsUsage({
      ...base,
      accounts: async () => {
        throw new Error("boom");
      },
    });
    expect(res.pools[0]!.members[0]).toEqual({ name: "alpha", allowed: true });
  });
});

describe("poolRefsFromFile and loadPoolRefs", () => {
  test("excludes retired pools, retired members and deleted members and omits stale active", async () => {
    const file: IdentitiesFile = {
      version: 1,
      identities: [
        { name: "work", label: "Work", configDir: "~/.kimi-work" },
        { name: "personal", label: "Personal", configDir: "~/.kimi-personal", retired: true },
        {
          name: "kimi-pool",
          label: "Kimi pool",
          configDir: "~/.kimi-pool",
          swapPool: { accounts: ["work", "personal", "removed-id"], active: "personal" },
        },
        {
          name: "retired-pool",
          label: "Retired pool",
          configDir: "~/.kimi-retired-pool",
          retired: true,
          swapPool: { accounts: ["work"], active: "work" },
        },
      ],
    };

    expect(poolRefsFromFile("kimi", file)).toEqual([
      { tool: "kimi", name: "kimi-pool", members: [{ name: "work", allowed: true }] },
    ]);

    const loaded = await loadPoolRefs(
      async () => [{ cfg: { toolName: "kimi" }, file } as unknown as LoadedFile],
      async () => [],
    );
    expect(loaded).toEqual([
      { tool: "kimi", name: "kimi-pool", members: [{ name: "work", allowed: true }] },
    ]);
    expect(loaded[0]!.active).toBeUndefined();
  });

  test("omits active when it points at a deleted identity and keeps active when live", () => {
    const file: IdentitiesFile = {
      version: 1,
      identities: [
        { name: "live", label: "Live", configDir: "~/.kimi-live" },
        { name: "pool-a", label: "Pool A", configDir: "~/.kimi-a", swapPool: { accounts: ["live", "gone"], active: "gone" } },
        { name: "pool-b", label: "Pool B", configDir: "~/.kimi-b", swapPool: { accounts: ["live"], active: "live" } },
      ],
    };
    expect(poolRefsFromFile("kimi", file)).toEqual([
      { tool: "kimi", name: "pool-a", members: [{ name: "live", allowed: true }] },
      { tool: "kimi", name: "pool-b", active: "live", members: [{ name: "live", allowed: true }] },
    ]);
  });
});
