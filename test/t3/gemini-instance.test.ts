import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { AGY_PROXY_USER as GATEWAY_AGY_PROXY_USER } from "../../src/gateway/usage-proxy.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { AGY_PLACEHOLDER_REFRESH, AGY_PROXY_USER, agyPlaceholderLoginText } from "../../src/t3/instances/agy.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROTATED_KEY = "aisg_SYNTHETIC_FIXTURE_rotated";
const ROOT = "https://gw.example/gateway";
const PROXY = "http://gw.example:47132";
const PROXY_VALUE = "http://agy@gw.example:47132";
const ENV_NAMES = ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME", "HTTPS_PROXY", "NO_PROXY"];
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const POOL_ID = "t3-gemini-pool-acp";
const PIN_ID = "t3-gemini-org-acp";
type EnvVar = { name: string; value: string; sensitive: boolean; valueRedacted?: boolean };
type Entry = { driver: string; displayName?: string; config: Record<string, unknown>; environment: EnvVar[] };
let home: string;
let store: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const entryOf = async (id: string): Promise<Entry> => (await settings()).providerInstances[id] as Entry;
const resetSettings = async (): Promise<void> => {
  await rm(join(home, ".t3"), { recursive: true, force: true });
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, "{}\n", { mode: 0o600 });
};
const folderOf = (id: string) => join(home, ".t3", "gateway", id);
const loginFileOf = (id: string) => join(folderOf(id), "antigravity-cli", "antigravity-oauth-token");
const loginOf = async (id: string) => JSON.parse(await readFile(loginFileOf(id), "utf8"));
const argsOf = (app: string, folder: string): string[] => ["acp", "--disable-telemetry", `--cloud_code_endpoint=${ROOT}/${app}`, `--gemini-dir=${folder}`];
const envOf = (entry: Entry): Record<string, EnvVar> => Object.fromEntries(entry.environment.map((e) => [e.name, e]));
const podTokens = async (): Promise<string> => {
  const tokens = join(home, "mounted-tokens");
  await mkdir(tokens, { recursive: true });
  await writeFile(join(tokens, "t3-gemini-org"), `${APP_KEY}\n`, { mode: 0o600 });
  return tokens;
};
// Every run names the connect proxy, so the environment of the test machine changes nothing.
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: store, gatewayRoot: ROOT, connectProxyUrl: PROXY, ...extra });
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) =>
  auditT3Instances({ apps, gatewayRoot: ROOT, home, env: {}, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-"));
  store = join(home, "keys");
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\n`);
  await resetSettings();
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("gemini plan", () => {
  test("a pool app and a pin app give ACP ids", () => {
    expect(planT3Instances([POOL, PIN]).map((p) => [p.id, p.kind])).toEqual([
      [PIN_ID, "acp-gemini"],
      [POOL_ID, "acp-gemini"],
    ]);
    expect(instanceIdsFor("gemini", "pool")).toEqual([POOL_ID]);
    expect(instanceIdsForApp(PIN)).toEqual([PIN_ID]);
    expect(parseInstanceId(PIN_ID)).toEqual({ provider: "gemini", who: "org" });
  });
  test("only the -acp id is managed", () => {
    expect(isManagedInstanceId(POOL_ID)).toBe(true);
    expect(isManagedInstanceId("t3-gemini-pool")).toBe(false);
    expect(parseInstanceId("t3-gemini-pool")).toBeUndefined();
  });
  test("a revoked app makes no instance", () => {
    expect(planT3Instances([{ ...POOL, state: "revoked" }])).toEqual([]);
  });
  test("the relay knows the gemini agent", () => {
    expect(isRelayAgent("gemini")).toBe(true);
  });
});

describe("agy login file", () => {
  test("the text is JSON: the app token is the access token, the marker is the refresh token, the expiry is far away", () => {
    expect(JSON.parse(agyPlaceholderLoginText(APP_KEY))).toEqual({
      token: { access_token: APP_KEY, token_type: "Bearer", refresh_token: AGY_PLACEHOLDER_REFRESH, expiry: "2099-12-31T23:59:59Z", expires_in: 2280000000 },
      auth_method: "consumer",
      id_token_email: "agy@ais-gateway.invalid",
    });
    expect(agyPlaceholderLoginText(APP_KEY).endsWith("\n")).toBe(true);
  });
});

describe("agy proxy user", () => {
  test("the gateway CONNECT proxy blocks the Google hosts only for this user, so both values are equal", () => {
    expect(AGY_PROXY_USER).toBe(GATEWAY_AGY_PROXY_USER);
    expect(AGY_PROXY_USER).toBe("agy");
  });
});

describe("gemini sync (agy acp)", () => {
  test("a host writes a local agy command with four arguments, four environment variables and the placeholder login file", async () => {
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "created" }]);
    const entry = await entryOf(POOL_ID);
    const folder = folderOf(POOL_ID);
    expect(entry.driver).toBe("acpRegistry");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: argsOf("agents-gemini", folder) });
    const env = envOf(entry);
    expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toEqual({ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false });
    expect(env.HTTPS_PROXY).toEqual({ name: "HTTPS_PROXY", value: PROXY_VALUE, sensitive: false });
    expect(env.NO_PROXY).toEqual({ name: "NO_PROXY", value: "gw.example", sensitive: false });
    // No gateway variable of agy (agy then uses its gateway mode), no Gemini CLI variable, no vendor key.
    expect(Object.keys(env).sort()).toEqual(ENV_NAMES);
    expect(await readFile(loginFileOf(POOL_ID), "utf8")).toBe(agyPlaceholderLoginText(APP_KEY));
    expect((await stat(loginFileOf(POOL_ID))).mode & 0o777).toBe(0o600);
    // agy needs no settings file in Google mode.
    await expect(readFile(join(folder, "antigravity-acp", "settings.json"), "utf8")).rejects.toThrow();
    await expect(readFile(join(home, ".gemini"), "utf8")).rejects.toThrow();
  });

  test("a second run changes nothing; a changed app token or mode rewrites the login file", async () => {
    await run([POOL]);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current" }]);
    const file = loginFileOf(POOL_ID);
    const before = await readFile(file, "utf8");
    await chmod(file, 0o644);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated" }]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).toBe(before);
    await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${ROTATED_KEY}\n`);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated" }]);
    expect((await loginOf(POOL_ID)).token.access_token).toBe(ROTATED_KEY);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current" }]);
  });

  test("HTTPS_PROXY is the connect proxy URL with the user agy; the option wins over the variable, the variable over the gateway base", async () => {
    await run([POOL], { connectProxyUrl: "http://user:pass@proxy.example:47132/" });
    expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@proxy.example:47132");
    const saved = process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
    try {
      await resetSettings();
      process.env.AIS_GATEWAY_CONNECT_PROXY_URL = "http://env.example:47132";
      await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: ROOT });
      expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@env.example:47132");
      await resetSettings();
      await syncT3Instances({ apps: [POOL], home, env: { AIS_GATEWAY_CONNECT_PROXY_URL: "http://map.example:47132" }, secretsPath: store, gatewayRoot: ROOT });
      expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@map.example:47132");
      await resetSettings();
      delete process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
      // No option and no variable: the gateway base on the CONNECT port.
      await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: ROOT });
      const derived = envOf(await entryOf(POOL_ID));
      expect(derived.HTTPS_PROXY!.value).toBe(PROXY_VALUE);
      expect(derived.NO_PROXY!.value).toBe("gw.example");
      await resetSettings();
      // A gateway base that is no URL gives no proxy URL: no HTTPS_PROXY, and the item says why.
      const [item] = await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: "not a url" });
      expect(item!.status).toBe("created");
      expect(item!.detail).toContain("no connect proxy URL known");
      expect(Object.keys(envOf(await entryOf(POOL_ID))).sort()).toEqual(["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME"]);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
      else process.env.AIS_GATEWAY_CONNECT_PROXY_URL = saved;
    }
  });

  test("a pod uses the pod binary, the same argument list and environment names, and writes no login file and no key", async () => {
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic", tokenDir: await podTokens() });
    const entry = await entryOf(PIN_ID);
    expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: argsOf("t3-gemini-org", folderOf(PIN_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
    expect(envOf(entry).HTTPS_PROXY!.value).toBe(PROXY_VALUE);
    await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    expect(JSON.stringify(entry)).not.toContain(APP_KEY);
    expect(await readFile(settingsPath, "utf8")).not.toContain(APP_KEY);
  });

  test("a pod entry names the app in its endpoint argument and its folder in GEMINI_HOME (adapter contract); settings and argv hold no key", async () => {
    // Model of the .cluster t3-agent-adapter: the app is the last path segment of the endpoint argument, the token is the mounted
    // file of that app, and GEMINI_HOME is the folder where the pod shim writes the placeholder login file.
    const tokens = await podTokens();
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic", tokenDir: tokens });
    const entry = await entryOf(PIN_ID);
    const endpoint = (entry.config.commandArgs as string[]).find((a) => a.startsWith("--cloud_code_endpoint="))!;
    expect(endpoint.replace(/\/+$/, "").split("/").pop()).toBe("t3-gemini-org");
    expect((await readFile(join(tokens, "t3-gemini-org"), "utf8")).trim()).toBe(APP_KEY);
    expect(envOf(entry).GEMINI_HOME!.value).toBe(folderOf(PIN_ID));
    expect(JSON.stringify(entry.config)).not.toContain(APP_KEY);
  });

  test("a stale .gemini/.env and the settings file of an earlier sync are removed on a host and on a pod; another settings file stays", async () => {
    for (const pod of [false, true]) {
      const folder = folderOf(PIN_ID);
      const envFile = join(folder, ".gemini", ".env");
      const old = join(folder, "antigravity-acp", "settings.json");
      await mkdir(join(folder, ".gemini"), { recursive: true });
      await mkdir(join(folder, "antigravity-acp"), { recursive: true });
      await writeFile(envFile, `GEMINI_API_KEY=${APP_KEY}\n`, { mode: 0o600 });
      await writeFile(old, JSON.stringify({ auth: { type: "gateway" }, ui: { theme: "x" } }), { mode: 0o600 });
      const extra = pod ? { flavour: "pod" as const, binaryDir: "/opt/synthetic" } : {};
      const check = await run([PIN], { ...extra, check: true });
      expect(check[0]!.status).not.toBe("current");
      expect(await readFile(envFile, "utf8")).toContain(APP_KEY);
      expect(JSON.parse(await readFile(old, "utf8")).auth.type).toBe("gateway");
      await run([PIN], extra);
      await expect(readFile(envFile, "utf8")).rejects.toThrow();
      await expect(readFile(old, "utf8")).rejects.toThrow();
      // Only the file of the earlier sync goes: a settings file with another auth type is not ours.
      await writeFile(old, JSON.stringify({ auth: { type: "oauth-personal" } }), { mode: 0o600 });
      await run([PIN], extra);
      expect(JSON.parse(await readFile(old, "utf8")).auth.type).toBe("oauth-personal");
      await rm(folder, { recursive: true, force: true });
      await resetSettings();
    }
  });

  test("an entry of the Gemini CLI loses its registry agent id and its gateway variables", async () => {
    const s = await settings();
    s.providerInstances = {
      [POOL_ID]: { driver: "acpRegistry", displayName: "Mine", enabled: true, config: { source: "registry", agentId: "gemini", commandPath: "/old/launcher" }, environment: [{ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false }, { name: "AGY_LLM_GATEWAY_API_KEY", value: "", sensitive: true, valueRedacted: true }] },
    };
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run([POOL]))[0]!.status).toBe("updated");
    const entry = await entryOf(POOL_ID);
    expect(entry.displayName).toBe("Mine");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: argsOf("agents-gemini", folderOf(POOL_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
  });

  test("an app with no key is skipped", async () => {
    await writeFile(store, "");
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "skipped", detail: "no gateway token for app agents-gemini" }]);
  });

  test("the model sync leaves a Gemini folder alone (agy lists the models itself)", async () => {
    await run([POOL]);
    const seen: string[] = [];
    const results = await syncT3GatewayModels({ home, env: {}, fetch: (async (url: string) => { seen.push(url); return Response.json({}); }) as unknown as typeof fetch });
    expect(results).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("T3 instance audit, gemini", () => {
  const one = async (extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => (await audit([POOL], extra))[0]!;
  /** Changes the entry, audits it, then lets the sync write it again. */
  const withEntry = async (change: (entry: Entry, s: { providerInstances: Record<string, Entry> }) => void): Promise<Awaited<ReturnType<typeof one>>> => {
    const s = await settings();
    change(s.providerInstances[POOL_ID]!, s);
    await writeFile(settingsPath, JSON.stringify(s));
    const row = await one();
    await run([POOL]);
    return row;
  };
  const writeLogin = (value: unknown): Promise<void> => writeFile(loginFileOf(POOL_ID), JSON.stringify(value));

  test("passes for a pool instance and a pin instance on a host, and prints no key", async () => {
    await run([POOL, PIN]);
    const rows = await audit([POOL, PIN]);
    expect(rows.map((r) => [r.id, r.verdict, r.host, r.tokenSource])).toEqual([
      [PIN_ID, "pass", "gw.example", "gateway app t3-gemini-org"],
      [POOL_ID, "pass", "gw.example", "gateway app agents-gemini"],
    ]);
    expect(rows.find((r) => r.id === POOL_ID)!.fingerprint).toHaveLength(6);
    const text = rows.map(auditLine).join("\n");
    expect(text).not.toContain(APP_KEY);
    expect(text).toContain("driver=acpRegistry");
  });

  test("the placeholder alone is the token evidence of a host instance", async () => {
    await run([POOL]);
    expect(await one()).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-gemini" });
    await rm(loginFileOf(POOL_ID));
    const row = await one();
    expect(row).toMatchObject({ verdict: "fail", tokenSource: "none" });
    expect(row.reason).toContain("no gateway token");
  });

  test("a pod instance without a placeholder takes its token evidence from the token folder", async () => {
    const tokens = await podTokens();
    await writeFile(join(tokens, "agents-gemini"), `${APP_KEY}\n`, { mode: 0o600 });
    await run([POOL], { flavour: "pod", binaryDir: "/opt/synthetic", tokenDir: tokens });
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-gemini" });
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails for a Google-shaped token in the login file", async () => {
    await run([POOL]);
    const good = await loginOf(POOL_ID);
    for (const token of [{ ...good.token, access_token: "ya29.SYNTHETIC_FIXTURE_access" }, { ...good.token, refresh_token: "1//SYNTHETIC_FIXTURE_refresh" }]) {
      await writeLogin({ ...good, token });
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("the login file holds a Google token");
      expect(row.reason).not.toContain("SYNTHETIC_FIXTURE");
    }
  });

  test("fails when the login file is not the gateway placeholder", async () => {
    await run([POOL]);
    const good = await loginOf(POOL_ID);
    await writeLogin({ ...good, token: { ...good.token, refresh_token: "SYNTHETIC_FIXTURE_other_refresh" } });
    expect((await one()).reason).toContain("the login file is not the gateway placeholder");
    await writeLogin({ ...good, token: { ...good.token, access_token: "SYNTHETIC_FIXTURE_vendor_key" } });
    const row = await one();
    expect(row.reason).toContain("a key without the gateway prefix");
    expect(row.reason).toContain("the login file is not the gateway placeholder");
    expect(row.tokenSource).toBe("none");
  });

  test("fails for another login file in an agy folder or the legacy Gemini CLI folder", async () => {
    await run([POOL]);
    const root = folderOf(POOL_ID);
    for (const other of [join(root, "antigravity-cli", "oauth_creds.json"), join(root, "antigravity-acp", "credentials.json"), join(root, ".gemini", "oauth_creds.json")]) {
      await mkdir(join(other, ".."), { recursive: true });
      await writeFile(other, "{}");
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("another Google login file");
      await rm(other);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails while the settings file of an earlier sync selects the gateway auth type", async () => {
    await run([POOL]);
    const file = join(folderOf(POOL_ID), "antigravity-acp", "settings.json");
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ auth: { type: "gateway" } }));
    const row = await one();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("antigravity-acp/settings.json selects the gateway auth type");
    await writeFile(file, JSON.stringify({ auth: { type: "oauth-personal" } }));
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for wrong arguments", async () => {
    await run([POOL]);
    const folder = folderOf(POOL_ID);
    const expected = "acp --disable-telemetry --cloud_code_endpoint=<URL> --gemini-dir=<instance folder>";
    for (const commandArgs of [["acp"], argsOf("agents-gemini", folder).slice(0, 3), ["acp", "--cloud_code_endpoint=" + ROOT + "/agents-gemini", "--disable-telemetry", `--gemini-dir=${folder}`], argsOf("agents-gemini", join(home, "elsewhere"))]) {
      const row = await withEntry((entry) => {
        entry.config = { ...entry.config, commandArgs };
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`commandArgs is not ${expected}`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for a missing file-storage variable, a gateway variable, or a proxy URL without the user agy", async () => {
    await run([POOL]);
    const without = (name: string) => async (entry: Entry): Promise<void> => {
      entry.environment = entry.environment.filter((e) => e.name !== name);
    };
    let row = await withEntry(without("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"));
    expect(row.reason).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE is not set");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false });
    });
    expect(row.reason).toContain("the entry holds AGY_LLM_GATEWAY_URL (agy then uses its gateway mode)");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_API_KEY", value: "", sensitive: true, valueRedacted: true });
    });
    expect(row.reason).toContain("the entry holds AGY_LLM_GATEWAY_API_KEY (agy then uses its gateway mode)");
    row = await withEntry((entry) => {
      entry.environment = entry.environment.map((e) => (e.name === "HTTPS_PROXY" ? { ...e, value: PROXY } : e));
    });
    expect(row.reason).toContain("HTTPS_PROXY has no user agy");
    // The variables agy does not read are not needed.
    row = await withEntry(without("NO_PROXY"));
    expect(row.verdict).toBe("pass");
  });

  test("fails for a direct instance: another host in the endpoint argument and a vendor key in the login file", async () => {
    await run([POOL]);
    const entry = await entryOf(POOL_ID);
    const s = await settings();
    s.providerInstances[POOL_ID] = { ...entry, config: { ...entry.config, commandArgs: ["acp", "--disable-telemetry", "--cloud_code_endpoint=https://vendor.example/v1beta", `--gemini-dir=${folderOf(POOL_ID)}`] } };
    await writeFile(settingsPath, JSON.stringify(s));
    await writeLogin({ token: { access_token: "SYNTHETIC_FIXTURE_vendor_key", refresh_token: AGY_PLACEHOLDER_REFRESH }, auth_method: "consumer" });
    const row = await one();
    expect(row).toMatchObject({ verdict: "fail", host: "vendor.example", tokenSource: "none" });
    expect(row.reason).toContain("base URL host is not the gateway host (vendor.example)");
    expect(row.reason).toContain("a key without the gateway prefix");
  });

  test("fails when the endpoint argument names another app of the gateway", async () => {
    await run([POOL]);
    const row = await withEntry((entry) => {
      entry.config = { ...entry.config, commandArgs: argsOf("another-app", folderOf(POOL_ID)) };
    });
    expect(row.reason).toContain("base URL does not name app agents-gemini");
  });

  test("fails for an instance that is missing", async () => {
    expect(await one()).toMatchObject({ verdict: "fail", reason: "instance is not in settings.json" });
  });
});

describe("agy upgrade", () => {
  test("UPGRADE_SPECS has the pinned agy tarball and no npm package", () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "agy");
    expect(spec).toMatchObject({ installer: "agy-tarball", cfg: { realBinaryName: "agy" } });
    expect(spec?.npmPackage).toBeUndefined();
    expect(UPGRADE_SPECS.some((s) => s.npmPackage === "@google/gemini-cli")).toBe(false);
  });
  test("it is planned with a gemini T3 instance and skipped without one", async () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "agy")!;
    const none = await planUpgrades([spec], async () => false);
    expect(none.planned).toEqual([]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(false);
    await run([POOL]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    const plan = await planUpgrades([{ ...spec, presence: () => hasGeminiT3Instance({ home, env: {} }) }], async () => false);
    expect(plan.planned.map((p) => p.spec.cfg.toolName)).toEqual(["agy"]);
  });
});
