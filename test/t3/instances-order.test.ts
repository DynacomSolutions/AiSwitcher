import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPoolInstanceId, orderInstanceIds, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// Pools first: T3 Code lists provider instances in the key order of providerInstances (docs/agents/gateway.md, "Order in T3 Code").
const TOKEN = "aisg_SYNTHETIC_FIXTURE_order";
const app = (name: string, provider: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider, target, state: "active" });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const APPS: GatewayApp[] = [
  app("t3-grok-alpha", "grok", pin("alpha")),
  app("t3-codex-alpha", "codex", pin("alpha")),
  app("t3-opencode-pool", "opencode", pool),
  app("agents-codex", "codex", pool),
  app("t3-grok-pool", "grok", pool),
  app("t3-kimi-pool", "kimi", pool),
];
const POOLS = ["codex-pool", "t3-opencode-pool", "t3-grok-pool", "t3-grok-pool-acp", "t3-kimi-pool-acp"];
const PINS = ["t3-codex-alpha", "t3-grok-alpha", "t3-grok-alpha-acp"];
const OWN = { "my-own": { driver: "codex", enabled: false, displayName: "Mine", accentColor: "#123456", config: { homePath: "/synthetic/own" } } };

let home: string;
let appKeys: string;
let settingsPath: string;
let clock = 1_700_000_000_000;
const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps: APPS, home, env: {}, secretsPath: appKeys, gatewayRoot: "https://gw.example/gateway", now: () => (clock += 5000), ...extra });
const read = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const keys = async () => Object.keys((await read()).providerInstances);
const backups = async () => (await readdir(join(home, ".t3", "backups")).catch(() => [])).length;
const seed = (providerInstances: Record<string, unknown>) => writeFile(settingsPath, JSON.stringify({ theme: "dark", providerInstances }, null, 2) + "\n", { mode: 0o600 });
const reversed = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).reverse());

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-order-"));
  appKeys = join(home, "app-keys");
  const names = ["T3_GROK_ALPHA", "T3_CODEX_ALPHA", "T3_OPENCODE_POOL", "AGENTS_CODEX", "T3_GROK_POOL", "T3_KIMI_POOL"];
  await writeFile(appKeys, names.map((n) => `AIS_GATEWAY_APP_${n}_TOKEN=${TOKEN}\n`).join(""));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await seed(OWN);
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("orderInstanceIds", () => {
  test("pools lead in provider order, then everything else keeps its place", () => {
    const ids = ["t3-grok-beta", "my-own", "t3-kimi-pool-acp", "t3-zcode-x-acp", "claude", "t3-opencode-pool", "t3-opencode-pool-usage", "codex-pool", "claude-pool", "t3-grok-pool-acp", "t3-grok-pool"];
    expect(orderInstanceIds(ids)).toEqual(["claude-pool", "codex-pool", "t3-opencode-pool", "t3-grok-pool", "t3-grok-pool-acp", "t3-kimi-pool-acp", "t3-grok-beta", "my-own", "t3-zcode-x-acp", "claude", "t3-opencode-pool-usage"]);
  });

  test("is idempotent and total", () => {
    const once = orderInstanceIds(["t3-zai-pool-acp", "t3-grok-x", "claude-pool", "t3-gemini-pool-acp"]);
    expect(orderInstanceIds(once)).toEqual(once);
    expect(once).toEqual(["claude-pool", "t3-zai-pool-acp", "t3-gemini-pool-acp", "t3-grok-x"]);
  });

  test("only a managed pool id is a pool: user, usage and ZCode ids are not", () => {
    expect(["claude-pool", "t3-grok-pool-acp", "t3-opencode-pool"].map(isPoolInstanceId)).toEqual([true, true, true]);
    expect(["my-pool", "t3-grok-x", "t3-opencode-pool-usage", "t3-zcode-pool-acp", "t3-kimi-pool"].map(isPoolInstanceId)).toEqual([false, false, false, false, false]);
  });
});

describe("syncT3Instances order", () => {
  test("a fresh sync writes every pool before every pin, and the user's instance stays untouched", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    const s = await read();
    const order = Object.keys(s.providerInstances);
    expect(order.slice(0, POOLS.length)).toEqual(POOLS);
    for (const id of PINS) expect(order.indexOf(id)).toBeGreaterThanOrEqual(POOLS.length);
    expect(s.providerInstances["my-own"]).toEqual(OWN["my-own"]);
    expect(s.theme).toBe("dark");
  });

  test("existing settings with pins first are reordered and no field changes", async () => {
    await run();
    const before = await read();
    const scrambled = reversed(before.providerInstances);
    await seed(scrambled);
    expect((await keys())[0]).not.toBe("codex-pool");
    const items = await run();
    expect(items.find((i) => i.id === "instance-order")).toEqual({ id: "instance-order", status: "updated", detail: "pools first" });
    const after = await read();
    expect(Object.keys(after.providerInstances).slice(0, POOLS.length)).toEqual(POOLS);
    // Same entries, only in another order (credential fields included).
    for (const [id, entry] of Object.entries(before.providerInstances)) expect(after.providerInstances[id]).toEqual(entry);
    expect(Object.keys(after.providerInstances).sort()).toEqual(Object.keys(before.providerInstances).sort());
    // Pins and user instances keep their relative order from the scrambled file.
    const rest = (o: object) => Object.keys(o).filter((id) => !isPoolInstanceId(id));
    expect(rest(after.providerInstances)).toEqual(rest(scrambled));
  });

  test("a second run changes nothing: no backup, no extra item", async () => {
    await run();
    const count = await backups();
    const text = await readFile(settingsPath, "utf8");
    const items = await run();
    expect(items.map((i) => i.id)).not.toContain("instance-order");
    expect(await readFile(settingsPath, "utf8")).toBe(text);
    expect(await backups()).toBe(count);
  });

  test("a run where only the order differs writes once, with one backup", async () => {
    await run();
    await seed(reversed((await read()).providerInstances));
    const count = await backups();
    await run();
    expect(await backups()).toBe(count + 1);
    expect((await keys()).slice(0, POOLS.length)).toEqual(POOLS);
  });

  test("a check run reports the order change and writes nothing", async () => {
    await run();
    await seed(reversed((await read()).providerInstances));
    const text = await readFile(settingsPath, "utf8");
    const items = await run({ check: true });
    expect(items.find((i) => i.id === "instance-order")?.status).toBe("updated");
    expect(await readFile(settingsPath, "utf8")).toBe(text);
  });

  test("unmanaged instances keep their relative order and are never changed", async () => {
    await seed({ "z-own": { driver: "codex" }, "a-own": { driver: "claudeAgent", enabled: true }, "t3-zcode-org-acp": { driver: "acpRegistry" }, "t3-grok-alpha": { driver: "grok" } });
    await run();
    const s = await read();
    const others = Object.keys(s.providerInstances).filter((id) => ["z-own", "a-own", "t3-zcode-org-acp"].includes(id));
    expect(others).toEqual(["z-own", "a-own", "t3-zcode-org-acp"]);
    expect(s.providerInstances["z-own"]).toEqual({ driver: "codex" });
    expect(s.providerInstances["a-own"]).toEqual({ driver: "claudeAgent", enabled: true });
    expect(s.providerInstances["t3-zcode-org-acp"]).toEqual({ driver: "acpRegistry" });
  });

  test("a pod that keeps seeded entries (onlyMissing) is reordered and no seeded entry changes", async () => {
    const seeded = { "t3-grok-alpha": { driver: "grok", displayName: "Seeded" }, "my-own": OWN["my-own"], "codex-pool": { driver: "codex", enabled: false } };
    await seed(seeded);
    const items = await run({ onlyMissing: true });
    expect(items.find((i) => i.id === "instance-order")?.status).toBe("updated");
    const s = await read();
    expect(Object.keys(s.providerInstances).filter(isPoolInstanceId)).toEqual(Object.keys(s.providerInstances).slice(0, POOLS.length));
    expect(Object.keys(s.providerInstances).indexOf("codex-pool")).toBeLessThan(Object.keys(s.providerInstances).indexOf("t3-grok-alpha"));
    for (const [id, entry] of Object.entries(seeded)) expect(s.providerInstances[id]).toEqual(entry);
  });

  test("an integer-like user instance id never makes the order look unsettled", async () => {
    // JS puts "7" first in every object, so the file keeps it before the pools. That is the settled order.
    await seed({ "t3-grok-alpha": { driver: "grok" }, "7": { driver: "codex", enabled: true }, "my-own": { driver: "codex" } });
    await run();
    const count = await backups();
    const text = await readFile(settingsPath, "utf8");
    expect(await keys()).toContain("7");
    const second = await run();
    expect(second.map((i) => i.id)).not.toContain("instance-order");
    const check = await run({ check: true });
    expect(check.filter((i) => i.status !== "current" && i.status !== "skipped")).toEqual([]);
    expect(await readFile(settingsPath, "utf8")).toBe(text);
    expect(await backups()).toBe(count);
  });
});
