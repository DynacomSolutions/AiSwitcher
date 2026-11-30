import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// T3 Code 0.1.7 sorts each driver's provider list by display name (docs/agents/gateway.md, "Order in T3 Code").
// A pool carries a leading star so that it sorts before every identity entry.
const TOKEN = "aisg_SYNTHETIC_FIXTURE_names";
const app = (name: string, provider: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider, target, state: "active" });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const APPS: GatewayApp[] = [
  app("agents-claude", "claude", pool),
  app("t3-claude-alpha", "claude", pin("alpha")),
  app("t3-claude-zulu", "claude", pin("zulu")),
  app("agents-codex", "codex", pool),
  app("t3-codex-alpha", "codex", pin("alpha")),
  app("t3-grok-pool", "grok", pool),
  app("t3-grok-alpha", "grok", pin("alpha")),
  app("t3-kimi-pool", "kimi", pool),
  app("t3-kimi-alpha", "kimi", pin("alpha")),
  app("t3-opencode-pool", "opencode", pool),
  app("t3-opencode-alpha", "opencode", pin("alpha")),
];
const POOL_NAMES: Record<string, string> = {
  "claude-pool": "★ Pool (Claude)",
  "codex-pool": "★ Pool (Codex)",
  "t3-grok-pool": "★ Pool (Grok)",
  "t3-kimi-pool-acp": "★ Pool (Kimi)",
  "t3-opencode-pool": "★ Pool (OpenCode Go)",
};
/** A pod runs OpenCode over ACP (a "chat" entry) and adds a usage entry. */
const POD_OPENCODE: Record<string, string> = { "t3-opencode-pool": "★ Pool (OpenCode Go) chat", "t3-opencode-pool-usage": "★ Pool (OpenCode Go)" };

let home: string;
let appKeys: string;
let settingsPath: string;
let clock = 1_700_000_000_000;
const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps: APPS, home, env: {}, secretsPath: appKeys, gatewayRoot: "https://gw.example/gateway", now: () => (clock += 5000), ...extra });
const read = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const names = async (): Promise<Record<string, string>> => Object.fromEntries(Object.entries((await read()).providerInstances as Record<string, { displayName: string }>).map(([id, e]) => [id, e.displayName]));
const seed = (providerInstances: Record<string, unknown>) => writeFile(settingsPath, JSON.stringify({ theme: "dark", providerInstances }, null, 2) + "\n", { mode: 0o600 });

/** The picker order of T3 Code 0.1.7 (`orderProviderSnapshots`): driver first, then `displayName.localeCompare`, then the instance id. */
function pickerOrder(instances: Record<string, { driver: string; displayName: string }>): string[] {
  return Object.entries(instances)
    .sort(([ia, a], [ib, b]) => a.driver.localeCompare(b.driver) || a.displayName.localeCompare(b.displayName) || ia.localeCompare(ib))
    .map(([id]) => id);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-names-"));
  appKeys = join(home, "app-keys");
  const keys = APPS.map((a) => a.name.toUpperCase().replace(/-/g, "_"));
  await writeFile(appKeys, keys.map((n) => `AIS_GATEWAY_APP_${n}_TOKEN=${TOKEN}\n`).join(""));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await seed({});
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("pool display names", () => {
  test("a new pool instance gets a leading star, a pin does not", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    const got = await names();
    for (const [id, name] of Object.entries(POOL_NAMES)) expect(got[id]).toBe(name);
    expect(got["t3-claude-alpha"]).toBe("Alpha (Claude)");
    expect(got["t3-codex-alpha"]).toBe("Alpha (Codex)");
    expect(got["t3-grok-alpha"]).toBe("Alpha (Grok)");
    expect(got["t3-kimi-alpha-acp"]).toBe("Alpha (Kimi)");
  });

  test("the sync writes no instance-order item and keeps the key order it finds", async () => {
    const items = await run();
    expect(items.map((i) => i.id)).not.toContain("instance-order");
  });

  test("an existing pool entry with the old generated name is renamed, and nothing else in it changes", async () => {
    await run();
    const fresh = (await read()).providerInstances as Record<string, Record<string, unknown>>;
    const old: Record<string, Record<string, unknown>> = JSON.parse(JSON.stringify(fresh));
    old["claude-pool"]!.displayName = "Pool (Claude)";
    old["codex-pool"]!.displayName = "Pool (Codex)";
    old["t3-grok-pool"]!.displayName = "Pool (Grok)";
    old["t3-kimi-pool-acp"]!.displayName = "Pool (Kimi)";
    old["t3-opencode-pool"]!.displayName = "Pool (OpenCode Go)";
    await seed(old);
    await run();
    const after = (await read()).providerInstances as Record<string, Record<string, unknown>>;
    for (const [id, name] of Object.entries(POOL_NAMES)) expect(after[id]!.displayName).toBe(name);
    for (const id of Object.keys(fresh)) expect({ ...after[id], displayName: 0 }).toEqual({ ...fresh[id], displayName: 0 });
  });

  test("a pod renames the old OpenCode chat and usage names", async () => {
    const pod = { flavour: "pod", binaryDir: "/opt/agents" } as const;
    await run(pod);
    const fresh = (await names());
    for (const [id, name] of Object.entries(POD_OPENCODE)) expect(fresh[id]).toBe(name);
    const s = (await read()).providerInstances as Record<string, Record<string, unknown>>;
    s["t3-opencode-pool"]!.displayName = "Pool (OpenCode Go) chat";
    s["t3-opencode-pool-usage"]!.displayName = "Pool (OpenCode Go)";
    await seed(s);
    await run(pod);
    const after = await names();
    for (const [id, name] of Object.entries(POD_OPENCODE)) expect(after[id]).toBe(name);
  });

  test("a name the user changed stays, also when it looks like a pool name", async () => {
    await run();
    const s = (await read()).providerInstances as Record<string, Record<string, unknown>>;
    s["claude-pool"]!.displayName = "My claude pool";
    s["codex-pool"]!.displayName = "Pool (Codex) mine";
    s["t3-grok-pool"]!.displayName = "pool (grok)";
    s["t3-claude-alpha"]!.displayName = "Pool (Claude)";
    await seed(s);
    await run();
    const got = await names();
    expect(got["claude-pool"]).toBe("My claude pool");
    expect(got["codex-pool"]).toBe("Pool (Codex) mine");
    expect(got["t3-grok-pool"]).toBe("pool (grok)");
    // A pin is never renamed, even when its name equals the old pool name.
    expect(got["t3-claude-alpha"]).toBe("Pool (Claude)");
  });

  test("a second run changes nothing", async () => {
    await run();
    const text = await readFile(settingsPath, "utf8");
    const items = await run();
    expect(items.filter((i) => i.status === "updated" || i.status === "created")).toEqual([]);
    expect(await readFile(settingsPath, "utf8")).toBe(text);
  });

  test("a check run reports the rename and writes nothing", async () => {
    await run();
    const s = (await read()).providerInstances as Record<string, Record<string, unknown>>;
    s["claude-pool"]!.displayName = "Pool (Claude)";
    await seed(s);
    const text = await readFile(settingsPath, "utf8");
    const items = await run({ check: true });
    expect(items.find((i) => i.id === "claude-pool")?.status).toBe("updated");
    expect(await readFile(settingsPath, "utf8")).toBe(text);
  });
});

describe("picker order as T3 Code 0.1.7 sorts it", () => {
  test("in every driver the pool is first, whatever the key order of settings.json", async () => {
    await run();
    const instances = (await read()).providerInstances as Record<string, { driver: string; displayName: string }>;
    // The T3 defaults and the user's own entries sit in the same lists.
    const mixed: Record<string, { driver: string; displayName: string }> = { ...instances, "t3-claude-aaa": { driver: "claudeAgent", displayName: "Aaa" }, "t3-claude-dynacom": { driver: "claudeAgent", displayName: "Dynacom" }, "t3-codex-dynacom": { driver: "codex", displayName: "Dynacom" } };
    for (const shuffled of [mixed, Object.fromEntries(Object.entries(mixed).reverse())]) {
      const order = pickerOrder(shuffled);
      const driversInOrder = [...new Set(order.map((id) => shuffled[id]!.driver))];
      for (const driver of driversInOrder) {
        const ids = order.filter((id) => shuffled[id]!.driver === driver);
        const pools = ids.filter((id) => shuffled[id]!.displayName.startsWith("★ "));
        const rest = ids.filter((id) => !pools.includes(id));
        // Every pool of the driver comes before every other entry of the driver.
        expect(ids).toEqual([...pools, ...rest]);
        expect(pools.length).toBeGreaterThan(0);
      }
      // Both Claude and Codex pools lead their own driver.
      expect(order.filter((id) => shuffled[id]!.driver === "claudeAgent")[0]).toBe("claude-pool");
      expect(order.filter((id) => shuffled[id]!.driver === "codex")[0]).toBe("codex-pool");
    }
  });

  test("the star sorts before letters with the T3 comparison", () => {
    for (const name of ["Claude", "Dynacom", "Pool", "Alpha (Claude)", "0 Test"]) expect("★ Pool (Claude)".localeCompare(name)).toBeLessThan(0);
    expect("★ Pool (Claude)".localeCompare("★ Pool (Codex)")).toBeLessThan(0);
  });
});
