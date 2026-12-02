import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import { instanceIdsFor, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// Owner decision 2 Dec 2026: Gemini has exactly one T3 instance form, the `-acp` registry entry behind the AIS relay. The native
// `antigravity` form is gone: the sync never writes it and removes the entry that an earlier release wrote.
const APP_KEY = "aisg_SYNTHETIC_FIXTURE_one_form";
const ROOT = "https://gw.example/gateway";
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", style: "anthropic", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const KIMI: GatewayApp = { name: "t3-kimi-org", provider: "kimi", style: "anthropic", target: { kind: "pin", identity: "org" }, state: "active" };
const POOL_ID = "t3-gemini-pool-acp";
const PIN_ID = "t3-gemini-org-acp";
const NATIVE_POOL = "t3-gemini-pool";
const NATIVE_PIN = "t3-gemini-org";
/** The entry of the retired native form, as the earlier sync wrote it. */
const nativeEntry = (appName: string) => ({
  driver: "antigravity", displayName: "Native", enabled: true,
  config: { authMethod: "oauth-personal", binaryPath: "/opt/t3-agents/antigravity/agy" },
  environment: [{ name: "AIS_GATEWAY_AGY_APP", value: appName, sensitive: false }],
});

let home: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const seed = async (instances: Record<string, unknown>, extra: Record<string, unknown> = {}) => writeFile(settingsPath, JSON.stringify({ providerInstances: instances, ...extra }));
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ flavour: "pod", apps, home, secretsPath: join(home, "keys"), gatewayRoot: ROOT, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" }, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-one-form-"));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, "{}\n", { mode: 0o600 });
  await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_KIMI_ORG_TOKEN=${APP_KEY}\n`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("one Gemini form: the plan", () => {
  test("a Gemini app plans one `-acp` registry instance and nothing else", () => {
    expect(planT3Instances([POOL, PIN, KIMI]).map((p) => [p.id, p.kind, p.app])).toEqual([
      [PIN_ID, "acp-gemini", "t3-gemini-org"],
      [POOL_ID, "acp-gemini", "agents-gemini"],
      ["t3-kimi-org-acp", "acp-kimi", "t3-kimi-org"],
    ]);
    // A lookup also accepts the retired native id, so a favourite that names it still resolves.
    expect(instanceIdsFor("gemini", "pool")).toEqual([POOL_ID, NATIVE_POOL]);
  });

  test("the retired native id is owned only by its shape, and still parses to its instance", () => {
    expect(isManagedInstanceId(NATIVE_POOL)).toBe(false);
    expect(isManagedInstanceId(NATIVE_POOL, { entry: nativeEntry("agents-gemini") })).toBe(true);
    expect(isManagedInstanceId("t3-gemini-mine", { entry: { driver: "antigravity" } })).toBe(false);
    expect(isManagedInstanceId("t3-gemini-mine", { entry: { driver: "codex", environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "x" }] } })).toBe(false);
    expect(parseInstanceId(NATIVE_POOL)).toEqual({ provider: "gemini", who: "pool" });
    expect(parseInstanceId(PIN_ID)).toEqual({ provider: "gemini", who: "org" });
  });
});

describe("one Gemini form: the sync", () => {
  test("writes the registry entries, no antigravity entry and no top-level key", async () => {
    const items = await run([POOL, PIN]);
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual([PIN_ID, POOL_ID]);
    for (const id of [PIN_ID, POOL_ID]) {
      expect(s.providerInstances[id].driver).toBe("acpRegistry");
      expect(s.providerInstances[id].enabled).toBe(true);
    }
    expect(s.enableProviderUpdateChecks).toBeUndefined();
  });

  test("the removed switch AIS_GATEWAY_AGY_NATIVE_BIN has no effect, also with a valid or a relative value", async () => {
    for (const value of ["/opt/t3-agents/antigravity/agy", "relative/agy", ""]) {
      await seed({});
      const items = await run([POOL], { env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0", AIS_GATEWAY_AGY_NATIVE_BIN: value } });
      expect(items.map((i) => i.id)).not.toContain("AIS_GATEWAY_AGY_NATIVE_BIN");
      expect(Object.keys((await settings()).providerInstances)).toEqual([POOL_ID]);
    }
  });

  test("the native entries of an earlier release are removed once their `-acp` entry exists, other entries stay", async () => {
    await seed({
      [NATIVE_POOL]: nativeEntry("agents-gemini"), [NATIVE_PIN]: nativeEntry("t3-gemini-org"),
      "t3-gemini-mine": { driver: "codex", displayName: "Mine", enabled: true },
      "t3-gemini-bare": { driver: "antigravity", config: { binaryPath: "/x" } },
    }, { enableProviderUpdateChecks: false, theme: "dark" });
    const items = await run([POOL, PIN]);
    expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual([NATIVE_PIN, NATIVE_POOL]);
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual(["t3-gemini-bare", "t3-gemini-mine", PIN_ID, POOL_ID]);
    expect(s.providerInstances["t3-gemini-mine"].driver).toBe("codex");
    expect(s.theme).toBe("dark");
    // A second run changes nothing.
    const again = await run([POOL, PIN]);
    expect(again.filter((i) => i.status !== "current")).toEqual([]);
  });

  test("a native entry stays while its `-acp` entry failed, and the run says so", async () => {
    await seed({ [NATIVE_POOL]: nativeEntry("agents-gemini") });
    const items = await run([POOL], { tokenFor: async () => { throw new Error("synthetic gateway error"); } });
    expect(items.find((i) => i.id === POOL_ID)?.status).toBe("failed");
    expect(items.some((i) => i.id === NATIVE_POOL && i.status === "removed")).toBe(false);
    expect(Object.keys((await settings()).providerInstances)).toEqual([NATIVE_POOL]);
  });

  test("a check run writes nothing but reports the removal", async () => {
    await seed({ [NATIVE_POOL]: nativeEntry("agents-gemini") });
    const before = await readFile(settingsPath, "utf8");
    const items = await run([POOL], { check: true });
    expect(items.find((i) => i.id === NATIVE_POOL)?.status).toBe("removed");
    expect(await readFile(settingsPath, "utf8")).toBe(before);
  });

  test("a native entry whose app is gone is removed as stale", async () => {
    await run([POOL]);
    await seed({ ...(await settings()).providerInstances, [NATIVE_PIN]: nativeEntry("t3-gemini-org") });
    const items = await run([POOL]);
    expect(items.find((i) => i.id === NATIVE_PIN)?.status).toBe("removed");
    expect(Object.keys((await settings()).providerInstances)).toEqual([POOL_ID]);
  });
});

describe("one Gemini form: the audit", () => {
  const audit = (apps: GatewayApp[]) => auditT3Instances({ apps, gatewayRoot: ROOT, home, secretsPath: join(home, "keys"), flavour: "pod", env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" } });

  test("the registry entries pass", async () => {
    await run([POOL, PIN]);
    const rows = await audit([POOL, PIN]);
    expect(rows.map((r) => [r.id, r.verdict])).toEqual([[PIN_ID, "pass"], [POOL_ID, "pass"]]);
  });

  test("a leftover native entry fails as outside the plan", async () => {
    await run([POOL]);
    await seed({ ...(await settings()).providerInstances, [NATIVE_POOL]: nativeEntry("agents-gemini") });
    const rows = await audit([POOL]);
    expect(rows.find((r) => r.id === NATIVE_POOL)).toMatchObject({ verdict: "fail", driver: "antigravity" });
  });
});
