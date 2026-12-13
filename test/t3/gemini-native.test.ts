import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { AGY_PASSTHROUGH_GATE, agyNativeBin, agyPlaceholderLoginText } from "../../src/t3/instances/agy.ts";
import { instanceIdsFor, isManagedInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_native";
const ROOT = "https://gw.example/gateway";
/** A real adapter (an executable file with an executable `localharness_external` beside it), made in each test home. */
let BIN = "";
const SWITCH = "AIS_GATEWAY_AGY_NATIVE_BIN";
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", style: "anthropic", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const KIMI: GatewayApp = { name: "t3-kimi-org", provider: "kimi", style: "anthropic", target: { kind: "pin", identity: "org" }, state: "active" };
const POOL_ID = "t3-gemini-pool";
const PIN_ID = "t3-gemini-org";
const OLD_POOL = "t3-gemini-pool-acp";
const OLD_PIN = "t3-gemini-org-acp";

let home: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const entryOf = async (id: string) => (await settings()).providerInstances[id];
let nativeEnv: Record<string, string> = {};
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ flavour: "pod", apps, home, secretsPath: join(home, "keys"), gatewayRoot: ROOT, googleForm: extra.env?.[AGY_PASSTHROUGH_GATE] === "1", ...extra, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0", ...extra.env } });
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => auditT3Instances({ apps, gatewayRoot: ROOT, home, secretsPath: join(home, "keys"), env: nativeEnv, googleForm: extra.env?.[AGY_PASSTHROUGH_GATE] === "1", ...extra });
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
  BIN = join(home, "adapter", "agy-adapter");
  nativeEnv = { [SWITCH]: BIN };
  await mkdir(join(home, "adapter"));
  await writeFile(BIN, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(join(home, "adapter", "localharness_external"), "#!/bin/sh\n", { mode: 0o755 });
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
    // A native id is owned when it is planned or its entry has the native shape; the -acp id and the usage twin as before.
    expect(isManagedInstanceId(POOL_ID)).toBe(false);
    expect(isManagedInstanceId(POOL_ID, { planned: true })).toBe(true);
    expect(isManagedInstanceId(POOL_ID, { entry: { driver: "antigravity", environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "x" }] } })).toBe(true);
    expect(isManagedInstanceId("t3-gemini-mine", { entry: { driver: "codex", environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "x" }] } })).toBe(false);
    expect(isManagedInstanceId("t3-gemini-mine", { entry: { driver: "antigravity" } })).toBe(false);
    expect(isManagedInstanceId(OLD_POOL)).toBe(true);
    expect(isManagedInstanceId("t3-gemini-pool-usage", { planned: true })).toBe(false);
    expect(instanceIdsFor("gemini", "pool")).toEqual([OLD_POOL, "t3-gemini-pool-opencode", POOL_ID]);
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
    // The key order is not used: T3 Code sorts by display name (see test/t3/instances-names.test.ts).
    expect(Object.keys(s.providerInstances).sort()).toEqual([PIN_ID, POOL_ID].sort());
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
    const profiles = await readdir(join(home, ".t3", "gateway"));
    expect(profiles.filter((name) => !name.startsWith("."))).toEqual([]);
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
    expect((await readdir(folderOf(OLD_POOL), { recursive: true })).sort()).toEqual(folderBefore.sort());
  });

  test("gateway-form rollback keeps native until the candidate passes profile audit", async () => {
    const googleEnv = { [AGY_PASSTHROUGH_GATE]: "1" };
    await run([POOL], { env: googleEnv });
    const acpFolder = folderOf(OLD_POOL);
    const placeholder = join(acpFolder, "antigravity-cli", "antigravity-oauth-token");
    await mkdir(join(placeholder, ".."), { recursive: true });
    const originalLogin = agyPlaceholderLoginText(APP_KEY);
    await writeFile(placeholder, originalLogin);
    expect((await audit([POOL], { flavour: "pod", env: googleEnv }))[0]?.verdict).toBe("pass");

    await run([POOL], { env: nativeEnv });
    const native = await entryOf(POOL_ID);
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
    expect(await readFile(placeholder, "utf8")).toBe(originalLogin);
    const otherLogin = join(placeholder, "..", "oauth_creds.json");
    await writeFile(otherLogin, "{}");
    const gateway = { [AGY_PASSTHROUGH_GATE]: "0" };
    for (const check of [true, false]) {
      const items = await run([POOL], { env: gateway, check });
      expect(items.find((item) => item.id === OLD_POOL)?.status).toBe("failed");
      expect(await entryOf(POOL_ID)).toEqual(native);
      expect(await entryOf(OLD_POOL)).toBeUndefined();
      expect(await readFile(placeholder, "utf8")).toBe(originalLogin);
      expect((await audit([POOL]))[0]?.verdict).toBe("pass");
    }
    await rm(otherLogin);
    const check = await run([POOL], { env: gateway, check: true, onlyMissing: true });
    expect(check.find((item) => item.id === POOL_ID)?.status).toBe("removed");
    expect(await entryOf(POOL_ID)).toEqual(native);
    expect(await readFile(placeholder, "utf8")).toBe(originalLogin);
    const result = await run([POOL], { env: gateway, onlyMissing: true });
    expect(result.find((item) => item.id === POOL_ID)?.status).toBe("removed");
    expect(await entryOf(POOL_ID)).toBeUndefined();
    const acp = await entryOf(OLD_POOL);
    expect(acp.config).toMatchObject({ commandPath: "/opt/t3-agents/default/agy", commandArgs: ["acp"] });
    expect(acp.environment).toContainEqual({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false });
    expect((await audit([POOL], { flavour: "pod", env: gateway }))[0]?.verdict).toBe("pass");
    await expect(readFile(placeholder, "utf8")).rejects.toThrow();
  });

  for (const form of ["0", "1"]) {
    test(`ACP form ${form} cannot retire a native pin with a different app family`, async () => {
      const pin = app("t3-gemini-archive", { kind: "pin", identity: "org" });
      const tokenFor = async () => APP_KEY;
      await run([pin], { env: nativeEnv, tokenFor });
      const native = await entryOf(PIN_ID);
      const env = { AIS_GATEWAY_AGY_PASSTHROUGH: form };
      expect(native.enabled).toBe(true);
      expect(native.environment).toEqual([{ name: "AIS_GATEWAY_AGY_APP", value: pin.name, sensitive: false }]);
      for (const check of [true, false, false]) {
        const items = await run([pin], { env, tokenFor, check });
        expect(items.find((item) => item.id === OLD_PIN)).toMatchObject({ status: "failed", detail: expect.stringContaining("cannot bind app") });
        expect(await entryOf(PIN_ID)).toEqual(native);
        expect(await entryOf(OLD_PIN)).toBeUndefined();
      }
      const aligned = app("t3-gemini-org-openai", pin.target);
      expect((await run([aligned], { env, tokenFor })).find((item) => item.id === PIN_ID)?.status).toBe("removed");
      expect((await audit([aligned], { env, flavour: "pod", tokenFor })).find((row) => row.id === OLD_PIN)?.verdict).toBe("pass");
      expect((await audit([pin], { env, flavour: "pod", tokenFor })).find((row) => row.id === OLD_PIN))
        .toMatchObject({ verdict: "fail", reason: expect.stringContaining("cannot bind app") });
    });
  }

  for (const nested of [false, true]) {
    test(`a disabled ACP candidate cannot replace an enabled native twin (nested = ${nested})`, async () => {
      await run([POOL]);
      const original = await entryOf(OLD_POOL);
      await run([POOL], { env: nativeEnv });
      const state = await settings();
      state.providerInstances[OLD_POOL] = nested
        ? { ...original, enabled: true, config: { ...original.config, enabled: false } }
        : { ...original, enabled: false };
      await writeFile(settingsPath, JSON.stringify(state));
      const unchanged = await readFile(settingsPath, "utf8");
      expect((await run([POOL], { check: true })).find((item) => item.id === POOL_ID)?.detail).toContain("replacement is disabled");
      expect(await readFile(settingsPath, "utf8")).toBe(unchanged);
      expect((await run([POOL])).find((item) => item.id === POOL_ID)?.detail).toContain("replacement is disabled");
      expect((await entryOf(POOL_ID)).enabled).toBe(true);
      const row = (await audit([POOL], { flavour: "pod", env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" } })).find((r) => r.id === OLD_POOL);
      expect(row).toMatchObject({ verdict: "fail", reason: "Gemini instance is disabled in T3" });
      const enabled = await settings();
      enabled.providerInstances[OLD_POOL].enabled = true;
      delete enabled.providerInstances[OLD_POOL].config.enabled;
      await writeFile(settingsPath, JSON.stringify(enabled));
      expect((await run([POOL])).find((item) => item.id === POOL_ID)?.status).toBe("removed");
    });
  }

  test("a T3 edit to another provider's entry during the run does not fail the sync", async () => {
    await run([POOL], { env: nativeEnv });
    let edited = false;
    const items = await run([POOL, KIMI], {
      env: nativeEnv,
      tokenFor: async (name) => {
        if (name === KIMI.name && !edited) {
          edited = true;
          const state = await settings();
          state.providerInstances["t3-kimi-org-acp"] = { driver: "acpRegistry", displayName: "Created in T3", enabled: true };
          state.providerInstances.manual = { driver: "codex", enabled: false };
          await writeFile(settingsPath, JSON.stringify(state));
        }
        return APP_KEY;
      },
    });
    expect(edited).toBe(true);
    expect(items.some((item) => item.status === "failed")).toBe(false);
    expect(items.find((item) => item.id === "t3-kimi-org-acp")?.status).toMatch(/created|updated/);
    expect((await settings()).providerInstances.manual).toEqual({ driver: "codex", enabled: false });
    expect((await entryOf(POOL_ID)).driver).toBe("antigravity");
  });

  test("a native entry that fails validation loses every proxy variable", async () => {
    await run([POOL], { env: nativeEnv });
    const state = await settings();
    state.providerInstances[POOL_ID].environment.push(
      { name: "HTTPS_PROXY", value: "http://proxy.example", sensitive: false },
      { name: "no_proxy", value: "gw.example", sensitive: false },
      { name: "SSL_CERT_FILE", value: "/synthetic/ca.pem", sensitive: false },
    );
    await writeFile(settingsPath, JSON.stringify(state));
    const login = join(profileDir(POOL_ID), "acp_token.json");
    await mkdir(profileDir(POOL_ID), { recursive: true });
    await writeFile(login, "{}");
    const items = await run([POOL], { env: nativeEnv });
    expect(items.find((item) => item.id === POOL_ID)).toMatchObject({ status: "failed", detail: expect.stringContaining("Google login file") });
    expect((await entryOf(POOL_ID)).environment).toEqual([{ name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }]);
    // A native entry keeps its state on a failed path.
    expect((await entryOf(POOL_ID)).enabled).toBe(true);
    expect(await readFile(login, "utf8")).toBe("{}");
  });

  test("a native entry that the user disabled is skipped, not failed, stays disabled and loses its proxy variables", async () => {
    await run([POOL], { env: nativeEnv });
    const state = await settings();
    state.providerInstances[POOL_ID].enabled = false;
    state.providerInstances[POOL_ID].environment.push({ name: "HTTPS_PROXY", value: "http://proxy.example", sensitive: false });
    await writeFile(settingsPath, JSON.stringify(state));
    for (const check of [false, false, true]) {
      const items = await run([POOL], { env: nativeEnv, check });
      expect(items.find((item) => item.id === POOL_ID)).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
      expect(items.some((item) => item.status === "failed")).toBe(false);
    }
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    expect(JSON.stringify(await entryOf(POOL_ID))).not.toContain("PROXY");
  });

  test("concurrent deletion of an audited replacement leaves the native and other edits intact", async () => {
    await run([POOL]);
    const acp = await entryOf(OLD_POOL);
    await run([POOL], { env: nativeEnv });
    const state = await settings();
    state.providerInstances[OLD_POOL] = acp;
    await writeFile(settingsPath, JSON.stringify(state));
    let concurrent = "";
    let poolAudited = false;
    await expect(run([POOL, KIMI], {
      tokenFor: async (name) => {
        if (name === POOL.name) poolAudited = true;
        if (name === KIMI.name) {
          expect(poolAudited).toBe(true);
          const edited = await settings();
          delete edited.providerInstances[OLD_POOL];
          edited.providerInstances[POOL_ID].displayName = "Concurrent Gemini label";
          edited.providerInstances.manual = { driver: "codex", enabled: false };
          edited.theme = "dark";
          concurrent = JSON.stringify(edited);
          await writeFile(settingsPath, concurrent);
        }
        return APP_KEY;
      },
    })).rejects.toThrow("T3 settings changed during Gemini sync");
    expect(await readFile(settingsPath, "utf8")).toBe(concurrent);
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
    const retried = await run([POOL, KIMI]);
    expect(retried.find((item) => item.id === OLD_POOL)?.status).toBe("created");
    expect(retried.find((item) => item.id === POOL_ID)?.status).toBe("removed");
    expect((await settings()).providerInstances.manual).toEqual({ driver: "codex", enabled: false });
    expect((await settings()).theme).toBe("dark");
  });

  test("an unrelated concurrent save merges with a Gemini migration", async () => {
    await run([POOL], { env: nativeEnv });
    const result = await run([POOL], {
      tokenFor: async () => {
        const edited = await settings();
        edited.theme = "dark";
        edited.providerInstances.manual = { driver: "codex", enabled: false };
        await writeFile(settingsPath, JSON.stringify(edited));
        return APP_KEY;
      },
    });
    expect(result.find((item) => item.id === POOL_ID)?.status).toBe("removed");
    expect((await settings()).theme).toBe("dark");
    expect((await settings()).providerInstances.manual).toEqual({ driver: "codex", enabled: false });
  });

  test("only-missing removes a native proxy while preserving LANG", async () => {
    await run([POOL], { env: nativeEnv });
    const state = await settings();
    const locale = { name: "LANG", value: "C.UTF-8", sensitive: false };
    state.providerInstances[POOL_ID].environment.push(locale, { name: "hTtPs_PrOxY", value: "", sensitive: false });
    await writeFile(settingsPath, JSON.stringify(state));
    expect((await run([POOL], { env: nativeEnv, check: true, onlyMissing: true }))[0]?.status).toBe("updated");
    expect(await entryOf(POOL_ID)).toEqual(state.providerInstances[POOL_ID]);
    expect((await run([POOL], { env: nativeEnv, onlyMissing: true }))[0]?.status).toBe("updated");
    expect((await entryOf(POOL_ID)).environment).toEqual([{ name: "AIS_GATEWAY_AGY_APP", value: POOL.name, sensitive: false }, locale]);
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
  });

  test("a token with internal whitespace cannot authorise fallback", async () => {
    await run([POOL], { env: nativeEnv });
    const before = await readFile(settingsPath, "utf8");
    const invalid = "aisg_SYNTHETIC_FIXTURE_invalid suffix";
    await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${invalid}\n`);
    for (const check of [true, false]) {
      const items = await run([POOL], { check });
      expect(items.find((item) => item.id === OLD_POOL)?.status).toBe("failed");
      expect(JSON.stringify(items)).not.toContain(invalid);
      expect(await readFile(settingsPath, "utf8")).toBe(before);
    }
    expect((await audit([POOL]))[0]?.verdict).toBe("fail");
    await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}.valid-suffix_1\n`);
    expect((await run([POOL])).find((item) => item.id === POOL_ID)?.status).toBe("removed");
  });

  test("host direct ACP is disabled even when retired-profile cleanup fails", async () => {
    await run([POOL], { env: { [AGY_PASSTHROUGH_GATE]: "1" } });
    const legacy = join(folderOf(OLD_POOL), ".gemini", ".env");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "preserve"), "synthetic history");
    const s = await settings();
    const old = s.providerInstances[OLD_POOL];
    old.enabled = true;
    old.config.commandPath = "/old/direct/agy";
    old.environment.push({ name: "HTTPS_PROXY", value: "http://proxy.example", sensitive: false });
    await writeFile(settingsPath, JSON.stringify(s));
    const items = await run([POOL], { flavour: "host", env: nativeEnv });
    expect(items.find((item) => item.id === OLD_POOL)?.status).toBe("failed");
    expect((await entryOf(OLD_POOL)).enabled).toBe(false);
    expect((await entryOf(OLD_POOL)).config.commandPath).toBe("/old/direct/agy");
    expect(JSON.stringify((await entryOf(OLD_POOL)).environment)).not.toContain("HTTPS_PROXY");
    expect(await readFile(join(legacy, "preserve"), "utf8")).toBe("synthetic history");
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
  });

  test("a skipped native twin keeps the old -acp entry", async () => {
    await run([POOL]);
    await writeFile(join(home, "keys"), "");
    const items = await run([POOL], { env: nativeEnv });
    expect(items.find((i) => i.id === POOL_ID)?.status).toBe("failed");
    expect(Object.keys((await settings()).providerInstances)).toEqual([OLD_POOL]);
  });

  test("onlyMissing leaves an existing native entry as it is, so it does not replace its -acp twin", async () => {
    await run([POOL], { env: nativeEnv });
    const s = await settings();
    s.providerInstances[OLD_POOL] = { driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: "/x" } };
    // An unrepaired native entry (a user key) that onlyMissing must not touch.
    s.providerInstances[POOL_ID].displayName = "Seeded";
    await writeFile(settingsPath, JSON.stringify(s));
    const items = await run([POOL], { env: nativeEnv, onlyMissing: true });
    expect(items.find((i) => i.id === OLD_POOL)?.status).not.toBe("removed");
    expect(Object.keys((await settings()).providerInstances)).toContain(OLD_POOL);
    // Without onlyMissing the native entry is current, so the twin goes.
    const again = await run([POOL], { env: nativeEnv });
    expect(again.find((i) => i.id === OLD_POOL)?.status).toBe("removed");
  });

  test("reports proxy variables on a retained ACP twin during a staged rollout", async () => {
    await run([POOL]);
    const s = await settings();
    s.providerInstances[OLD_POOL].environment.push({ name: "ais_agy_proxy", sensitive: true, valueRedacted: true });
    s.providerInstances[OLD_POOL].environment.push({ name: "google_application_credentials", value: "synthetic", sensitive: false });
    await writeFile(settingsPath, JSON.stringify(s));
    const rows = await audit([POOL]);
    const retained = rows.find((row) => row.id === OLD_POOL);
    expect(retained?.verdict).toBe("fail");
    expect(retained?.reason).toContain("prohibited proxy variables (ais_agy_proxy)");
    expect(retained?.reason).toContain("google_application_credentials");
    const items = await run([POOL], { env: nativeEnv, tokenFor: async () => undefined });
    expect(items.find((item) => item.id === OLD_POOL)?.status).toBe("failed");
    expect(JSON.stringify((await entryOf(OLD_POOL)).environment)).not.toMatch(/ais_agy_proxy|google_application_credentials/);
  });

  test("keeps a native entry if its ACP fallback has no proxy-free runtime", async () => {
    await run([POOL], { env: nativeEnv });
    const before = await entryOf(POOL_ID);
    const items = await run([POOL], { flavour: "host" });
    expect(items.find((item) => item.id === OLD_POOL)?.status).toBe("failed");
    expect(await entryOf(POOL_ID)).toEqual(before);
    expect(await entryOf(OLD_POOL)).toBeUndefined();
  });

  test("an existing native entry keeps the user's keys and loses the login and model keys", async () => {
    await run([POOL], { env: nativeEnv });
    const s = await settings();
    s.providerInstances[POOL_ID] = {
      ...s.providerInstances[POOL_ID],
      displayName: "Mine",
      accentColor: "#123456",
      commandPath: "/x",
      config: { authMethod: "gemini-api-key", binaryPath: "/old", apiKey: "SYNTHETIC_FIXTURE_k", gcpProject: "p", gcpLocation: "l", customModels: ["m"], source: "local", commandArgs: ["acp"], agentId: "agy", authMethodId: "oauth", distribution: "npx", keep: 1 },
      environment: ["HTTPS_PROXY", "http_proxy", "All_Proxy", "no_proxy", "AIS_AGY_PROXY", "AIS_GATEWAY_NO_PROXY_HOSTS"]
        .map((name) => ({ name, value: "http://p", sensitive: false })),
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

describe("native gemini adapter check", () => {
  const settingsText = () => readFile(settingsPath, "utf8");
  const failedItem = (items: Awaited<ReturnType<typeof run>>) => items.find((i) => i.id === SWITCH);
  const expectIgnored = async (apps: GatewayApp[], reason: RegExp): Promise<void> => {
    const items = await run(apps, { env: nativeEnv });
    const failed = failedItem(items);
    expect(failed?.status).toBe("failed");
    expect(failed?.detail).toMatch(reason);
    expect(failed?.detail).toContain(BIN);
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual(apps.map((a) => (a.name === "agents-gemini" ? OLD_POOL : OLD_PIN)).sort());
    expect(s.enableProviderUpdateChecks).toBeUndefined();
  };

  test("a path that does not exist: the -acp entries are planned and kept, nothing native is written, one failed item says why", async () => {
    // The reviewer's probe: a node with a working -acp entry must not lose it.
    await run([POOL]);
    nativeEnv = { [SWITCH]: join(home, "adapter", "missing") };
    BIN = nativeEnv[SWITCH]!;
    const before = await settingsText();
    const items = await run([POOL], { env: nativeEnv });
    expect(items.map((i) => [i.id, i.status])).toEqual([[SWITCH, "failed"], [OLD_POOL, "current"]]);
    expect(failedItem(items)?.detail).toMatch(/does not resolve \(ENOENT\)/);
    expect(await settingsText()).toBe(before);
  });
  test("a fresh node with a bad adapter gets the -acp entry and no top-level key", async () => {
    BIN = join(home, "adapter", "missing");
    nativeEnv = { [SWITCH]: BIN };
    await expectIgnored([POOL, PIN], /does not resolve/);
  });
  test("the real file has no execute bit", async () => {
    await chmod(BIN, 0o644);
    await expectIgnored([POOL], /is not executable/);
  });
  test("the path is a folder", async () => {
    BIN = join(home, "adapter");
    nativeEnv = { [SWITCH]: BIN };
    await expectIgnored([POOL], /is not a file/);
  });
  test("localharness_external is missing", async () => {
    await rm(join(home, "adapter", "localharness_external"));
    await expectIgnored([POOL], /localharness_external in the folder of the real file is missing/);
  });
  test("localharness_external has no execute bit", async () => {
    await chmod(join(home, "adapter", "localharness_external"), 0o644);
    await expectIgnored([POOL], /localharness_external .* is not executable/);
  });
  test("a symlink to an adapter whose folder has no harness fails, a symlink beside a harness in the target folder passes", async () => {
    await mkdir(join(home, "links"));
    await mkdir(join(home, "bare"));
    await writeFile(join(home, "bare", "agy"), "#!/bin/sh\n", { mode: 0o755 });
    BIN = join(home, "links", "agy");
    nativeEnv = { [SWITCH]: BIN };
    await symlink(join(home, "bare", "agy"), BIN);
    await expectIgnored([POOL], /localharness_external/);
    await rm(BIN);
    await rm(join(home, ".t3"), { recursive: true });
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(settingsPath, "{}\n");
    await symlink(join(home, "adapter", "agy-adapter"), BIN);
    const items = await run([POOL], { env: nativeEnv });
    expect(failedItem(items)).toBeUndefined();
    expect((await entryOf(POOL_ID)).driver).toBe("antigravity");
  });
  test("the audit fails a native entry whose binaryPath does not pass", async () => {
    await run([POOL], { env: nativeEnv });
    expect((await audit([POOL]))[0]!.verdict).toBe("pass");
    await chmod(join(home, "adapter", "localharness_external"), 0o644);
    const row = (await audit([POOL]))[0]!;
    expect(row.verdict).toBe("fail");
    expect(row.reason).toMatch(/localharness_external/);
  });
});

describe("native gemini ownership and rollback", () => {
  const OWN = (entry: Record<string, unknown>) => async () => {
    const s = await settings();
    s.providerInstances = { ...s.providerInstances, ...entry };
    await writeFile(settingsPath, JSON.stringify(s));
  };
  const MINE = { driver: "codex", displayName: "Mine", enabled: true, config: { homePath: "/x" } };

  test("a hand-made t3-gemini-<x> entry with another driver is never removed or changed (switch on and off)", async () => {
    await run([POOL], { env: nativeEnv });
    await OWN({ "t3-gemini-mine": MINE, "t3-gemini-bare": { driver: "antigravity", config: { binaryPath: "/x" } }, "t3-gemini-wrongdriver": { driver: "codex", environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "x", sensitive: false }] } })();
    const before = JSON.stringify((await settings()).providerInstances);
    for (const env of [nativeEnv, {}, { [SWITCH]: join(home, "adapter", "missing") }]) {
      const items = await run([POOL], { env });
      // Only the planned native pool entry may go (the rollback runs); no hand-made entry is touched.
      expect(items.filter((i) => i.status !== "current" && i.id.startsWith("t3-gemini-") && !i.id.startsWith("t3-gemini-pool") && i.id !== OLD_POOL).map((i) => i.id)).toEqual([]);
      const s = await settings();
      for (const id of ["t3-gemini-mine", "t3-gemini-bare", "t3-gemini-wrongdriver"]) expect(JSON.stringify(s.providerInstances[id])).toBe(JSON.stringify(JSON.parse(before)[id]));
    }
  });

  test("a native-shaped entry whose app is gone is removed as stale", async () => {
    await run([POOL, PIN], { env: nativeEnv });
    const items = await run([POOL], { env: nativeEnv });
    expect(items.find((i) => i.id === PIN_ID)?.status).toBe("removed");
    expect(Object.keys((await settings()).providerInstances)).toEqual([POOL_ID]);
  });

  test("switch on, then off: only the -acp entries stay, and the update-checks key is left as it is", async () => {
    await run([POOL, PIN], { env: nativeEnv });
    expect((await settings()).enableProviderUpdateChecks).toBe(false);
    const items = await run([POOL, PIN], { env: {} });
    expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual([PIN_ID, POOL_ID]);
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual([OLD_PIN, OLD_POOL]);
    expect(s.providerInstances[OLD_POOL].driver).toBe("acpRegistry");
    expect(s.enableProviderUpdateChecks).toBe(false);
    // A failed adapter check rolls back the same way.
    await run([POOL, PIN], { env: nativeEnv });
    const again = await run([POOL, PIN], { env: { [SWITCH]: join(home, "adapter", "missing") } });
    expect(again.find((i) => i.id === SWITCH)?.status).toBe("failed");
    expect(Object.keys((await settings()).providerInstances).sort()).toEqual([OLD_PIN, OLD_POOL]);
  });

  test("switch off: a native-shaped entry whose app is gone is removed as stale under the guard; a short list still refuses", async () => {
    await run([POOL, PIN], { env: nativeEnv });
    const items = await run([POOL], { env: {} });
    expect(items.find((i) => i.id === PIN_ID)?.status).toBe("removed");
    expect(items.find((i) => i.id === POOL_ID)?.status).toBe("removed");
    expect(Object.keys((await settings()).providerInstances)).toEqual([OLD_POOL]);
    // Guard: three native entries whose apps are gone, plus one other managed entry, are more than half: refused.
    await writeFile(settingsPath, "{}\n");
    const apps = ["a", "b", "c"].map((x) => app(`t3-gemini-${x}`, { kind: "pin", identity: x }));
    await writeFile(join(home, "keys"), ["agents-gemini", "t3-gemini-a", "t3-gemini-b", "t3-gemini-c", "t3-kimi-org"].map((n) => `AIS_GATEWAY_APP_${n.toUpperCase().replace(/-/g, "_")}_TOKEN=${APP_KEY}`).join("\n") + "\n");
    await run([POOL, ...apps, KIMI], { env: nativeEnv });
    const short = await run([KIMI], { env: {} });
    expect(short.filter((i) => i.status === "skipped").map((i) => i.id).sort()).toEqual([PIN_ID.replace("org", "a"), PIN_ID.replace("org", "b"), PIN_ID.replace("org", "c"), POOL_ID].sort());
    expect(Object.keys((await settings()).providerInstances)).toContain(POOL_ID);
  });

  test("switch off after on with the -acp twin FAILED: the native entry stays", async () => {
    await run([POOL], { env: nativeEnv });
    const items = await run([POOL], { env: {}, tokenFor: async () => { throw new Error("synthetic gateway error"); } });
    expect(items.find((i) => i.id === OLD_POOL)?.status).toBe("failed");
    expect(items.some((i) => i.id === POOL_ID && i.status === "removed")).toBe(false);
    expect(Object.keys((await settings()).providerInstances)).toEqual([POOL_ID]);
  });

  test("rollback keeps the native entry when the -acp twin was skipped", async () => {
    await run([POOL], { env: nativeEnv });
    await writeFile(join(home, "keys"), "");
    const items = await run([POOL], { env: {} });
    expect(items.find((i) => i.id === OLD_POOL)?.status).toBe("failed");
    expect(Object.keys((await settings()).providerInstances)).toEqual([POOL_ID]);
  });

  test("the half-removal guard does not block the replacement (check run, two -acp entries and one other managed entry)", async () => {
    await run([POOL, PIN, KIMI]);
    const before = await readFile(settingsPath, "utf8");
    const items = await run([POOL, PIN, KIMI], { env: nativeEnv, check: true });
    expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual([OLD_PIN, OLD_POOL]);
    expect(items.some((i) => i.status === "skipped")).toBe(false);
    expect(await readFile(settingsPath, "utf8")).toBe(before);
  });

  test("the guard still protects other instances: more than half of the other managed entries stay when the list is short", async () => {
    const KIMI2: GatewayApp = { ...KIMI, name: "t3-kimi-two", target: { kind: "pin", identity: "two" } };
    const KIMI3: GatewayApp = { ...KIMI, name: "t3-kimi-three", target: { kind: "pin", identity: "three" } };
    await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_KIMI_ORG_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_KIMI_TWO_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_KIMI_THREE_TOKEN=${APP_KEY}\n`);
    await run([POOL, KIMI, KIMI2, KIMI3]);
    const items = await run([POOL], { env: nativeEnv });
    expect(items.filter((i) => i.status === "skipped").map((i) => i.id).sort()).toEqual(["t3-kimi-org-acp", "t3-kimi-three-acp", "t3-kimi-two-acp"]);
    expect(items.find((i) => i.id === OLD_POOL)?.status).toBe("removed");
  });

  test("a failed native twin keeps the -acp entry", async () => {
    await run([POOL]);
    const items = await run([POOL], { env: nativeEnv, tokenFor: async () => { throw new Error("synthetic gateway error"); } });
    expect(items.find((i) => i.id === POOL_ID)?.status).toBe("failed");
    expect(items.some((i) => i.id === OLD_POOL && i.status === "removed")).toBe(false);
    expect(Object.keys((await settings()).providerInstances)).toEqual([OLD_POOL]);
  });

  test("switching from -acp to native preserves the T3 Limits tab quota source", async () => {
    await run([POOL, PIN]);
    const quotaSource = { adminUrl: `${ROOT}/admin`, key: "SYNTHETIC_FIXTURE_quota_key" };
    const items = await run([POOL, PIN], { env: nativeEnv, quotaSource });
    expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual([OLD_PIN, OLD_POOL]);
    expect(items.find((i) => i.id === "ais-gateway-gemini")?.status).toBe("updated");
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual([PIN_ID, POOL_ID]);
    expect(s.providerInstances[POOL_ID].driver).toBe("antigravity");
    expect(s.providerInstances[PIN_ID].driver).toBe("antigravity");
    expect(s.usageLimitSources?.["ais-gateway-gemini"]?.url).toBe(`${ROOT}/admin/t3/quota?provider=gemini`);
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

  test("standalone native host audit requires the same app token as sync", async () => {
    expect((await one({ flavour: "host" })).verdict).toBe("pass");
    await writeFile(join(home, "keys"), "AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=SYNTHETIC_FIXTURE_invalid\n");
    for (const check of [true, false]) {
      const item = (await run([POOL], { flavour: "host", env: nativeEnv, check })).find((row) => row.id === POOL_ID);
      expect(item?.status).toBe("failed");
      expect(item?.detail).toContain("no gateway token for app agents-gemini");
    }
    const row = await one({ flavour: "host" });
    expect(row).toMatchObject({ verdict: "fail", reason: "no gateway token for app agents-gemini" });
    expect(auditLine(row)).not.toContain("SYNTHETIC_FIXTURE_invalid");
  });

  test("a profile folder that cannot be read fails the entry, naming the path only", async () => {
    if (process.getuid?.() === 0) return; // root reads a mode 000 folder
    const dir = profileDir(POOL_ID);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "acp_token.json"), "{}");
    await chmod(dir, 0o000);
    try {
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`cannot read the T3 profile folder ${dir}`);
    } finally {
      await chmod(dir, 0o700);
    }
  });
  test("a plain file at the profile path fails the entry (ENOTDIR, also as root)", async () => {
    const dir = profileDir(POOL_ID);
    await mkdir(join(dir, ".."), { recursive: true });
    await writeFile(dir, "not a folder");
    const row = await one();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain(`cannot read the T3 profile folder ${dir}`);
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
  for (const name of ["AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "HTTPS_PROXY", "https_proxy", "http_proxy", "All_Proxy", "no_proxy", "AIS_AGY_PROXY", "AIS_GATEWAY_NO_PROXY_HOSTS"]) {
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
