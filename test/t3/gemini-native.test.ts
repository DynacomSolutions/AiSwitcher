import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { agyNativeBin } from "../../src/t3/instances/agy.ts";
import { instanceIdsFor, isManagedInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_native";
const ROOT = "https://gw.example/gateway";
const BIN = "/opt/synthetic/agy-adapter";
const SWITCH = "AIS_GATEWAY_AGY_NATIVE_BIN";
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const KIMI: GatewayApp = { name: "t3-kimi-org", provider: "kimi", target: { kind: "pin", identity: "org" }, state: "active" };
const POOL_ID = "t3-gemini-pool";
const PIN_ID = "t3-gemini-org";
const OLD_POOL = "t3-gemini-pool-acp";
const OLD_PIN = "t3-gemini-org-acp";

let home: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const entryOf = async (id: string) => (await settings()).providerInstances[id];
const nativeEnv = { [SWITCH]: BIN };
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: join(home, "keys"), gatewayRoot: ROOT, connectProxyUrl: "http://gw.example:47132", ...extra });
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => auditT3Instances({ apps, gatewayRoot: ROOT, home, env: nativeEnv, ...extra });
const profileDir = (id: string) => join(home, ".t3", "userdata", "providers", "antigravity", createHash("sha256").update(id).digest("hex"), "antigravity-acp");
const folderOf = (id: string) => join(home, ".t3", "gateway", id);
let saved: string | undefined;

beforeEach(async () => {
  saved = process.env[SWITCH];
  delete process.env[SWITCH];
  home = await mkdtemp(join(tmpdir(), "t3-gemini-native-"));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, "{}\n", { mode: 0o600 });
  await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_KIMI_ORG_TOKEN=${APP_KEY}\n`);
});
afterEach(async () => {
  if (saved === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = saved;
  await rm(home, { recursive: true, force: true });
});

describe("native gemini plan", () => {
  test("switch off: the plan is the ACP kind", () => {
    expect(planT3Instances([POOL, PIN]).map((p) => [p.id, p.kind])).toEqual([[OLD_PIN, "acp-gemini"], [OLD_POOL, "acp-gemini"]]);
    expect(isManagedInstanceId(POOL_ID)).toBe(false);
  });
  test("switch on: one native kind with no suffix, other tools unchanged", () => {
    expect(planT3Instances([POOL, PIN, KIMI], { geminiNative: true }).map((p) => [p.id, p.kind, p.app])).toEqual([
      [PIN_ID, "antigravity", "t3-gemini-org"],
      [POOL_ID, "antigravity", "agents-gemini"],
      ["t3-kimi-org-acp", "acp-kimi", "t3-kimi-org"],
    ]);
    expect(isManagedInstanceId(POOL_ID, { geminiNative: true })).toBe(true);
    expect(isManagedInstanceId(OLD_POOL, { geminiNative: true })).toBe(true);
    expect(isManagedInstanceId("t3-gemini-pool-usage", { geminiNative: true })).toBe(false);
    expect(instanceIdsFor("gemini", "pool")).toEqual([OLD_POOL, POOL_ID]);
  });
});

describe("agyNativeBin", () => {
  test("not set or empty gives undefined, an absolute path is kept, a relative path throws", () => {
    expect(agyNativeBin(undefined)).toBeUndefined();
    expect(agyNativeBin("  ")).toBeUndefined();
    expect(agyNativeBin(BIN)).toBe(BIN);
    expect(() => agyNativeBin("bin/adapter")).toThrow(/absolute path/);
  });
});

describe("native gemini sync", () => {
  test("switch off: ACP entries, no antigravity entry, no top-level key", async () => {
    await run([POOL]);
    const s = await settings();
    expect(Object.keys(s.providerInstances)).toEqual([OLD_POOL]);
    expect(s.providerInstances[OLD_POOL].driver).toBe("acpRegistry");
    expect(s.enableProviderUpdateChecks).toBeUndefined();
  });

  test("switch on: the exact entry shape, update checks off, nothing written in the instance folder", async () => {
    const items = await run([POOL, PIN], { env: nativeEnv });
    expect(items.map((i) => [i.id, i.status])).toEqual([[PIN_ID, "created"], [POOL_ID, "created"], ["enableProviderUpdateChecks", "updated"]]);
    const s = await settings();
    expect(s.enableProviderUpdateChecks).toBe(false);
    expect(Object.keys(s.providerInstances).sort()).toEqual([PIN_ID, POOL_ID]);
    const pin = s.providerInstances[PIN_ID];
    expect(pin).toEqual({
      driver: "antigravity",
      displayName: "Org (Gemini)",
      enabled: true,
      config: { authMethod: "oauth-personal", binaryPath: BIN },
      environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "t3-gemini-org", sensitive: false }],
    });
    expect(s.providerInstances[POOL_ID].environment).toEqual([{ name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }]);
    expect(s.providerInstances[POOL_ID].config).toEqual({ authMethod: "oauth-personal", binaryPath: BIN });
    // No instance folder, no login file, no token in the file.
    expect(await readdir(join(home, ".t3")).then((n) => n.includes("gateway"))).toBe(false);
    expect(JSON.stringify(s)).not.toContain(APP_KEY);
  });

  test("the switch is read from the process environment when the option holds none", async () => {
    process.env[SWITCH] = BIN;
    await run([POOL]);
    expect((await entryOf(POOL_ID)).driver).toBe("antigravity");
  });

  test("the old -acp Gemini entries are removed, the instance folder stays, other entries stay", async () => {
    await run([POOL, PIN, KIMI]);
    expect(Object.keys((await settings()).providerInstances).sort()).toEqual([OLD_PIN, OLD_POOL, "t3-kimi-org-acp"]);
    const s = await settings();
    s.providerInstances["my-own"] = { driver: "codex", enabled: true };
    s.providerInstances["t3-zcode-x"] = { driver: "acpRegistry", enabled: true };
    s.theme = "dark";
    await writeFile(settingsPath, JSON.stringify(s));
    const folderBefore = await readdir(folderOf(OLD_POOL), { recursive: true });
    const kimiBefore = JSON.stringify((await settings()).providerInstances["t3-kimi-org-acp"]);
    const items = await run([POOL, PIN, KIMI], { env: nativeEnv });
    expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual([OLD_PIN, OLD_POOL]);
    const after = await settings();
    expect(Object.keys(after.providerInstances).sort()).toEqual(["my-own", PIN_ID, POOL_ID, "t3-kimi-org-acp", "t3-zcode-x"]);
    expect(JSON.stringify(after.providerInstances["t3-kimi-org-acp"])).toBe(kimiBefore);
    expect(after.theme).toBe("dark");
    expect(await readdir(folderOf(OLD_POOL), { recursive: true })).toEqual(folderBefore);
  });

  test("a skipped native twin keeps the old -acp entry", async () => {
    await run([POOL]);
    await writeFile(join(home, "keys"), "");
    const items = await run([POOL], { env: nativeEnv });
    expect(items.find((i) => i.id === POOL_ID)?.status).toBe("skipped");
    expect(Object.keys((await settings()).providerInstances)).toEqual([OLD_POOL]);
  });

  test("an existing native entry keeps the user's keys and loses the login and model keys", async () => {
    await run([POOL], { env: nativeEnv });
    const s = await settings();
    s.providerInstances[POOL_ID] = {
      ...s.providerInstances[POOL_ID],
      displayName: "Mine",
      accentColor: "#123456",
      commandPath: "/x",
      config: { authMethod: "gemini-api-key", binaryPath: "/old", apiKey: "SYNTHETIC_FIXTURE_k", gcpProject: "p", gcpLocation: "l", customModels: ["m"], source: "local", commandArgs: ["acp"], agentId: "agy", keep: 1 },
      environment: [{ name: "HTTPS_PROXY", value: "http://p", sensitive: false }],
    };
    await writeFile(settingsPath, JSON.stringify(s));
    await run([POOL], { env: nativeEnv });
    expect(await entryOf(POOL_ID)).toEqual({
      driver: "antigravity",
      displayName: "Mine",
      accentColor: "#123456",
      enabled: true,
      config: { authMethod: "oauth-personal", binaryPath: BIN, keep: 1 },
      environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }],
    });
  });

  test("a second run changes nothing", async () => {
    await run([POOL, PIN], { env: nativeEnv });
    const first = await readFile(settingsPath, "utf8");
    const backups = await readdir(join(home, ".t3", "backups")).catch(() => [] as string[]);
    const items = await run([POOL, PIN], { env: nativeEnv });
    expect(items.map((i) => i.status)).toEqual(["current", "current", "current"]);
    expect(await readFile(settingsPath, "utf8")).toBe(first);
    expect(await readdir(join(home, ".t3", "backups")).catch(() => [] as string[])).toEqual(backups);
  });

  test("a check run writes nothing", async () => {
    const items = await run([POOL], { env: nativeEnv, check: true });
    expect(items.map((i) => i.status)).toEqual(["created", "updated"]);
    expect(await readFile(settingsPath, "utf8")).toBe("{}\n");
  });

  test("a relative switch value fails with a clear message and writes nothing", async () => {
    await expect(run([POOL], { env: { [SWITCH]: "adapter/agy" } })).rejects.toThrow(/AIS_GATEWAY_AGY_NATIVE_BIN must be an absolute path/);
    expect(await readFile(settingsPath, "utf8")).toBe("{}\n");
    await expect(audit([POOL], { env: { [SWITCH]: "adapter/agy" } })).rejects.toThrow(/absolute path/);
  });

  test("an empty switch value changes nothing", async () => {
    await run([POOL], { env: { [SWITCH]: "" } });
    expect(Object.keys((await settings()).providerInstances)).toEqual([OLD_POOL]);
  });

  test("other top-level keys stay when the update checks key is set", async () => {
    await writeFile(settingsPath, JSON.stringify({ theme: "dark", enableProviderUpdateChecks: true }));
    await run([POOL], { env: nativeEnv });
    const s = await settings();
    expect(s.theme).toBe("dark");
    expect(s.enableProviderUpdateChecks).toBe(false);
  });
});

describe("native gemini audit", () => {
  const one = async (extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => (await audit([POOL], extra))[0]!;
  const change = async (fn: (e: Record<string, any>) => void): Promise<void> => {
    const s = await settings();
    fn(s.providerInstances[POOL_ID]);
    await writeFile(settingsPath, JSON.stringify(s));
  };
  beforeEach(async () => {
    await run([POOL], { env: nativeEnv });
  });

  test("a clean native entry passes, and the row prints no token", async () => {
    const row = await one();
    expect(row).toMatchObject({ id: POOL_ID, driver: "antigravity", verdict: "pass" });
    expect(auditLine(row)).not.toContain(APP_KEY);
  });
  test("a missing entry fails", async () => {
    await rm(settingsPath);
    expect((await one()).verdict).toBe("fail");
  });
  test("a wrong driver, auth method or binary path fails", async () => {
    await change((e) => { e.driver = "acpRegistry"; });
    expect((await one()).reason).toContain("not antigravity");
    await run([POOL], { env: nativeEnv });
    await change((e) => { e.config.authMethod = "gemini-api-key"; });
    expect((await one()).reason).toContain("authMethod");
    await run([POOL], { env: nativeEnv });
    await change((e) => { e.config.binaryPath = "relative/agy"; });
    expect((await one()).reason).toContain("absolute");
    await change((e) => { e.config.binaryPath = "/opt/other/agy"; });
    expect((await one()).reason).toContain(SWITCH);
  });
  for (const name of ["AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "HTTPS_PROXY", "https_proxy"]) {
    test(`${name} in the entry fails`, async () => {
      await change((e) => { e.environment.push({ name, value: "SYNTHETIC_FIXTURE_v", sensitive: false }); });
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(name);
      expect(row.reason).not.toContain("SYNTHETIC_FIXTURE_v");
    });
  }
  test("config.apiKey fails", async () => {
    await change((e) => { e.config.apiKey = "SYNTHETIC_FIXTURE_key"; });
    const row = await one();
    expect(row.reason).toContain("config.apiKey");
    expect(row.reason).not.toContain("SYNTHETIC_FIXTURE_key");
  });
  test("a missing, empty, repeated or wrong app variable fails", async () => {
    await change((e) => { e.environment = []; });
    expect((await one()).reason).toContain("exactly once");
    await change((e) => { e.environment = [{ name: "AIS_GATEWAY_AGY_APP", value: "", sensitive: false }]; });
    expect((await one()).reason).toContain("no value");
    await change((e) => { e.environment = [{ name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }, { name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }]; });
    expect((await one()).reason).toContain("exactly once");
    await change((e) => { e.environment = [{ name: "AIS_GATEWAY_AGY_APP", value: "other", sensitive: false }]; });
    expect((await one()).reason).toContain("planned app");
  });
  test("another variable fails", async () => {
    await change((e) => { e.environment.push({ name: "FOO", value: "x", sensitive: false }); });
    expect((await one()).reason).toContain("other variables");
  });
  test("acp_token.json in the T3 profile folder fails, and its content is never printed", async () => {
    await mkdir(profileDir(POOL_ID), { recursive: true });
    await writeFile(join(profileDir(POOL_ID), "acp_token.json"), JSON.stringify({ client_id: "SYNTHETIC_FIXTURE_id", client_secret: "SYNTHETIC_FIXTURE_secret", refresh_token: "SYNTHETIC_FIXTURE_refresh" }));
    const row = await one();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain(join(profileDir(POOL_ID), "acp_token.json"));
    expect(row.reason).not.toContain("SYNTHETIC_FIXTURE");
  });
  test("another login-named file in the T3 profile folder fails", async () => {
    await mkdir(profileDir(POOL_ID), { recursive: true });
    await writeFile(join(profileDir(POOL_ID), "oauth_creds.json"), "{}");
    expect((await one()).verdict).toBe("fail");
  });
  test("settings.json in the T3 profile folder alone passes", async () => {
    await mkdir(profileDir(POOL_ID), { recursive: true });
    await writeFile(join(profileDir(POOL_ID), "settings.json"), "{}");
    expect((await one()).verdict).toBe("pass");
  });
  test("a login file of another instance does not fail this one", async () => {
    await mkdir(profileDir("t3-gemini-other"), { recursive: true });
    await writeFile(join(profileDir("t3-gemini-other"), "acp_token.json"), "{}");
    expect((await one()).verdict).toBe("pass");
  });
  test("the sync writes nothing in the T3 profile folder", async () => {
    expect(await stat(profileDir(POOL_ID)).then(() => true, () => false)).toBe(false);
  });
});
