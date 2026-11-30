import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { AGY_PLACEHOLDER_REFRESH, AGY_PROXY_FREE_GATE, agyPlaceholderLoginText } from "../../src/t3/instances/agy.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROTATED_KEY = "aisg_SYNTHETIC_FIXTURE_rotated";
const ROOT = "https://gw.example/gateway";
const PROXY_NAMES = [
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
  "NO_PROXY", "no_proxy", "SoCkS_PrOxY", "AIS_AGY_PROXY", "ais_agy_proxy",
  "AIS_GATEWAY_NO_PROXY_HOSTS", "AIS_GATEWAY_CONNECT_PROXY_URL",
];
const LEGACY_PROXY = "http://agy:SYNTHETIC_FIXTURE_password@gw.example:47132";
const ENV_NAMES = ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME"];
const GATEWAY_ENV_NAMES = ["AGY_ACP_FORCE_FILE_STORAGE", "AGY_LLM_GATEWAY_URL", "GEMINI_HOME"];
const GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";
const POD = { flavour: "pod" as const, binaryDir: "/opt/synthetic" };
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", target, state: "active" });
// The 14 forms of the delta review of PR 1038. Each one holds a synthetic password or token in a pasted list. The text of no refused entry reaches the output.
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
const settingsFileOf = (id: string) => join(folderOf(id), "antigravity-acp", "settings.json");
const loginFileOf = (id: string) => join(folderOf(id), "antigravity-cli", "antigravity-oauth-token");
const loginOf = async (id: string) => JSON.parse(await readFile(loginFileOf(id), "utf8"));
const argsOf = (app: string, folder: string): string[] => ["acp", "--disable-telemetry", `--cloud_code_endpoint=${ROOT}/${app}`, `--gemini-dir=${folder}`];
const envOf = (entry: Entry): Record<string, EnvVar> => Object.fromEntries(entry.environment.map((e) => [e.name, e]));
const podTokens = async (): Promise<string> => {
  const tokens = join(home, "mounted-tokens");
  await mkdir(tokens, { recursive: true });
  for (const name of ["agents-gemini", "t3-gemini-org"]) await writeFile(join(tokens, name), `${APP_KEY}\n`, { mode: 0o600 });
  return tokens;
};
/** Runs with no gate variable in the process environment, whatever the test machine holds. */
const withGate = async (fn: () => Promise<void>, value?: string): Promise<void> => {
  const saved = process.env[GATE];
  if (value === undefined) delete process.env[GATE];
  else process.env[GATE] = value;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env[GATE];
    else process.env[GATE] = saved;
  }
};
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, secretsPath: store, gatewayRoot: ROOT, ...extra, env: { [AGY_PROXY_FREE_GATE]: "1", ...extra.env } });
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) =>
  auditT3Instances({ apps, gatewayRoot: ROOT, home, env: {}, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-"));
  store = join(home, "keys");
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\n`);
  await resetSettings();
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("gemini plan", () => {
  test("a pool app and a pin app give ACP ids", () => {
    expect(planT3Instances([POOL, PIN]).map((p) => [p.id, p.kind])).toEqual([
      [PIN_ID, "acp-gemini"],
      [POOL_ID, "acp-gemini"],
    ]);
    // The lookup also lists the native id (no suffix): a node holds one of the two forms.
    expect(instanceIdsFor("gemini", "pool")).toEqual([POOL_ID, "t3-gemini-pool"]);
    expect(instanceIdsForApp(PIN)).toEqual([PIN_ID]);
    expect(parseInstanceId(PIN_ID)).toEqual({ provider: "gemini", who: "org" });
  });
  test("only the -acp id is managed (without the native switch), and both forms parse", () => {
    expect(isManagedInstanceId(POOL_ID)).toBe(true);
    expect(isManagedInstanceId("t3-gemini-pool")).toBe(false);
    expect(parseInstanceId("t3-gemini-pool")).toEqual({ provider: "gemini", who: "pool" });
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

describe("gemini sync, google form (a host, or a pod behind the gate)", () => {
  test("a host writes a local agy command with four arguments, two environment variables and the placeholder login file", async () => {
    // The pod form switch does not select the host form.
    await withGate(async () => {
      expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "created", detail: "agy form: google" }]);
    }, "0");
    const entry = await entryOf(POOL_ID);
    const folder = folderOf(POOL_ID);
    expect(entry.driver).toBe("acpRegistry");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: argsOf("agents-gemini", folder) });
    const env = envOf(entry);
    expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toEqual({ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false });
    expect(Object.keys(env).sort()).toEqual(ENV_NAMES);
    expect(await readFile(loginFileOf(POOL_ID), "utf8")).toBe(agyPlaceholderLoginText(APP_KEY));
    expect((await stat(loginFileOf(POOL_ID))).mode & 0o777).toBe(0o600);
    // agy needs no settings file in the google form.
    await expect(readFile(settingsFileOf(POOL_ID), "utf8")).rejects.toThrow();
    await expect(readFile(join(home, ".gemini"), "utf8")).rejects.toThrow();
  });

  test("a second run changes nothing; a changed app token or mode rewrites the login file", async () => {
    await run([POOL]);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current", detail: "agy form: google" }]);
    const file = loginFileOf(POOL_ID);
    const before = await readFile(file, "utf8");
    await chmod(file, 0o644);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated", detail: "agy form: google" }]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).toBe(before);
    await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${ROTATED_KEY}\n`);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated", detail: "agy form: google" }]);
    expect((await loginOf(POOL_ID)).token.access_token).toBe(ROTATED_KEY);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current", detail: "agy form: google" }]);
  });

  test("normal sync removes old proxy keys and preserves the app binding, user settings and history", async () => {
    await run([POOL]);
    const s = await settings();
    const entry = s.providerInstances[POOL_ID] as Entry;
    entry.displayName = "My Gemini";
    entry.config.keep = "user value";
    const keepEnv = { name: "LANG", value: "en_GB.UTF-8", sensitive: false };
    const desired = { ...entry, environment: [...entry.environment, keepEnv] };
    const oldEnv = PROXY_NAMES.map((name) => ({ name, value: LEGACY_PROXY, sensitive: false }));
    entry.environment.push(...oldEnv, keepEnv);
    const other = { driver: "codex", config: {}, environment: oldEnv };
    s.providerInstances.manual = other;
    s.theme = "dark";
    await writeFile(settingsPath, JSON.stringify(s));
    const history = join(folderOf(POOL_ID), "antigravity-cli", "history.json");
    await writeFile(history, "synthetic history");
    const login = await readFile(loginFileOf(POOL_ID), "utf8");
    const oldSettings = await readFile(settingsPath, "utf8");

    expect((await run([POOL], { env: { [AGY_PROXY_FREE_GATE]: "0" } }))[0]).toMatchObject({ status: "skipped" });
    expect(await readFile(settingsPath, "utf8")).toBe(oldSettings);
    expect((await run([POOL], { check: true }))[0]).toMatchObject({ status: "updated" });
    expect(await readFile(settingsPath, "utf8")).toBe(oldSettings);

    const items = await run([POOL], { env: Object.fromEntries(PROXY_NAMES.map((name) => [name, LEGACY_PROXY])) });
    expect(items[0]).toMatchObject({ id: POOL_ID, status: "updated" });
    expect(JSON.stringify(items)).not.toContain(LEGACY_PROXY);
    expect(await entryOf(POOL_ID)).toEqual(desired);
    expect(await entryOf("manual")).toEqual(other);
    expect((await settings()).theme).toBe("dark");
    expect(await readFile(history, "utf8")).toBe("synthetic history");
    expect(await readFile(loginFileOf(POOL_ID), "utf8")).toBe(login);
    expect((await run([POOL]))[0]).toMatchObject({ status: "current" });
  });

  test("an old pod keeps its working ACP entry until the local runtime gate opens", async () => {
    const tokens = await podTokens();
    const opts = { ...POD, tokenDir: tokens, env: { [GATE]: "1" } };
    await run([POOL], opts);
    const s = await settings();
    const legacy = { name: "HTTPS_PROXY", value: LEGACY_PROXY, sensitive: false };
    s.providerInstances[POOL_ID].environment.push(legacy);
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run([POOL], { ...opts, env: { [GATE]: "1", [AGY_PROXY_FREE_GATE]: "0" } }))[0]?.status).toBe("skipped");
    expect((await entryOf(POOL_ID)).environment).toContainEqual(legacy);
    expect((await run([POOL], opts))[0]?.status).toBe("updated");
    expect((await entryOf(POOL_ID)).environment).not.toContainEqual(legacy);
    expect((await run([POOL], opts))[0]?.status).toBe("current");
  });

  test("a pod behind the gate uses the pod binary, the same argument list and environment names, and writes no login file and no key", async () => {
    const tokens = await podTokens();
    expect(await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } })).toEqual([{ id: PIN_ID, status: "created", detail: "agy form: google" }]);
    const entry = await entryOf(PIN_ID);
    expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: argsOf("t3-gemini-org", folderOf(PIN_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
    await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    expect(JSON.stringify(entry)).not.toContain(APP_KEY);
    expect(await readFile(settingsPath, "utf8")).not.toContain(APP_KEY);
  });

  test("a pod entry names the app in its endpoint argument and its folder in GEMINI_HOME (adapter contract); settings and argv hold no key", async () => {
    // Model of the .cluster t3-agent-adapter: the app is the last path segment of the endpoint argument, the token is the mounted
    // file of that app, and GEMINI_HOME is the folder where the pod shim writes the placeholder login file.
    const tokens = await podTokens();
    await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
    const entry = await entryOf(PIN_ID);
    const endpoint = (entry.config.commandArgs as string[]).find((a) => a.startsWith("--cloud_code_endpoint="))!;
    expect(endpoint.replace(/\/+$/, "").split("/").pop()).toBe("t3-gemini-org");
    expect((await readFile(join(tokens, "t3-gemini-org"), "utf8")).trim()).toBe(APP_KEY);
    expect(envOf(entry).GEMINI_HOME!.value).toBe(folderOf(PIN_ID));
    expect(JSON.stringify(entry.config)).not.toContain(APP_KEY);
  });

  test("the endpoint argument is <gateway root>/<app>, with no trailing slash, for an http root and for an https root", async () => {
    for (const root of ["http://gateway.internal.example/gateway/", "https://gw.example/gateway"]) {
      await resetSettings();
      await rm(join(home, ".t3", "gateway"), { recursive: true, force: true });
      await syncT3Instances({ apps: [POOL], home, env: { [AGY_PROXY_FREE_GATE]: "1" }, secretsPath: store, gatewayRoot: root });
      const args = (await entryOf(POOL_ID)).config.commandArgs as string[];
      expect(args[2]).toBe(`--cloud_code_endpoint=${root.replace(/\/+$/, "")}/agents-gemini`);
    }
  });

  test("clears stale gateway auth and keeps unrelated settings on hosts and pods", async () => {
    for (const pod of [false, true]) {
      const folder = folderOf(PIN_ID);
      const envFile = join(folder, ".gemini", ".env");
      const old = settingsFileOf(PIN_ID);
      await mkdir(join(folder, ".gemini"), { recursive: true });
      await mkdir(join(folder, "antigravity-acp"), { recursive: true });
      await writeFile(envFile, `GEMINI_API_KEY=${APP_KEY}\n`, { mode: 0o600 });
      await writeFile(old, JSON.stringify({ auth: { type: "gateway" }, ui: { theme: "x" } }), { mode: 0o600 });
      const extra = pod ? { ...POD, tokenDir: await podTokens(), env: { [GATE]: "1" } } : {};
      const check = await run([PIN], { ...extra, check: true });
      expect(check[0]!.status).not.toBe("current");
      expect(await readFile(envFile, "utf8")).toContain(APP_KEY);
      expect(JSON.parse(await readFile(old, "utf8")).auth.type).toBe("gateway");
      await run([PIN], extra);
      await expect(readFile(envFile, "utf8")).rejects.toThrow();
      expect(JSON.parse(await readFile(old, "utf8"))).toEqual({ ui: { theme: "x" } });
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

describe("gemini sync, gateway form (a pod with no gate: v0.5.144)", () => {
  test("a pod without AIS_GATEWAY_AGY_PASSTHROUGH gets the gateway form: the acp argument, three environment variables, the settings file and no login file", async () => {
    await withGate(async () => {
      const tokens = await podTokens();
      expect(await run([PIN], { ...POD, tokenDir: tokens })).toEqual([{ id: PIN_ID, status: "created", detail: `agy form: gateway (${GATE} is not set)` }]);
      const entry = await entryOf(PIN_ID);
      const folder = folderOf(PIN_ID);
      expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: ["acp"] });
      const env = envOf(entry);
      expect(Object.keys(env).sort()).toEqual(GATEWAY_ENV_NAMES);
      expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
      expect(env.AGY_LLM_GATEWAY_URL).toEqual({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/t3-gemini-org`, sensitive: false });
      expect(env.AGY_ACP_FORCE_FILE_STORAGE).toEqual({ name: "AGY_ACP_FORCE_FILE_STORAGE", value: "1", sensitive: false });
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8"))).toEqual({ auth: { type: "gateway" } });
      expect((await stat(settingsFileOf(PIN_ID))).mode & 0o777).toBe(0o600);
      await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
      expect(JSON.stringify(entry)).not.toContain(APP_KEY);
      expect(await readFile(settingsPath, "utf8")).not.toContain(APP_KEY);
    });
  });

  test("the settings file of the gateway form keeps unknown keys, and a second run changes nothing", async () => {
    await withGate(async () => {
      await run([PIN], POD);
      await writeFile(settingsFileOf(PIN_ID), JSON.stringify({ auth: { type: "oauth-personal", extra: 1 }, ui: { theme: "x" } }), { mode: 0o600 });
      expect((await run([PIN], POD))[0]!.status).toBe("updated");
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8"))).toEqual({ auth: { type: "gateway", extra: 1 }, ui: { theme: "x" } });
      expect(await run([PIN], POD)).toEqual([{ id: PIN_ID, status: "current", detail: `agy form: gateway (${GATE} is not set)` }]);
    });
  });

  test("the gate reads the env map first, then the process environment; only the value 1 opens it", async () => {
    await withGate(async () => {
      const tokens = await podTokens();
      for (const value of ["true", "0", "yes"]) {
        await resetSettings();
        await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: value } });
        expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(["acp"]);
      }
      await resetSettings();
      await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
      expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
    });
    await withGate(async () => {
      await resetSettings();
      const tokens = await podTokens();
      const [item] = await run([PIN], { ...POD, tokenDir: tokens });
      expect(item!.detail).toBe("agy form: google");
      expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
    }, "1");
  });

  test("when the gate opens, a pod entry moves from the gateway form to the google form: arguments, environment and files", async () => {
    await withGate(async () => {
      await run([PIN], POD);
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8")).auth.type).toBe("gateway");
      const [item] = await run([PIN], { ...POD, env: { [GATE]: "1" } });
      expect(item!).toEqual({ id: PIN_ID, status: "updated", detail: "agy form: google" });
      const entry = await entryOf(PIN_ID);
      expect(entry.config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
      expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
      await expect(readFile(settingsFileOf(PIN_ID), "utf8")).rejects.toThrow();
      await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    });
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
  /** A pod in the gateway form, its token in the token folder. */
  const gatewayPod = async (): Promise<string> => {
    const tokens = await podTokens();
    await withGate(async () => {
      await run([POOL], { ...POD, tokenDir: tokens });
    });
    return tokens;
  };

  test("passes for a pool instance and a pin instance on a host (google form), and prints no key", async () => {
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
    await run([POOL], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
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

  test("fails while the settings file of the gateway form selects the gateway auth type", async () => {
    await run([POOL]);
    await mkdir(join(settingsFileOf(POOL_ID), ".."), { recursive: true });
    await writeFile(settingsFileOf(POOL_ID), JSON.stringify({ auth: { type: "gateway" } }));
    const row = await one();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("antigravity-acp/settings.json selects the gateway auth type");
    await writeFile(settingsFileOf(POOL_ID), JSON.stringify({ auth: { type: "oauth-personal" } }));
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for wrong arguments (a mix of the two forms fails here)", async () => {
    await run([POOL]);
    const folder = folderOf(POOL_ID);
    const expected = "acp --disable-telemetry --cloud_code_endpoint=<URL> --gemini-dir=<instance folder>";
    for (const commandArgs of [["acp", "--disable-telemetry"], argsOf("agents-gemini", folder).slice(0, 3), ["acp", "--cloud_code_endpoint=" + ROOT + "/agents-gemini", "--disable-telemetry", `--gemini-dir=${folder}`], argsOf("agents-gemini", join(home, "elsewhere"))]) {
      const row = await withEntry((entry) => {
        entry.config = { ...entry.config, commandArgs };
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`commandArgs is not ${expected}`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for a missing file-storage variable or a gateway variable", async () => {
    await run([POOL]);
    const without = (name: string) => (entry: Entry): void => {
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
  });

  test("fails on every prohibited proxy key regardless of its value", async () => {
    await run([POOL]);
    for (const name of PROXY_NAMES) {
      const row = await withEntry((entry) => {
        entry.environment.push(
          { name, value: "", sensitive: true, valueRedacted: true },
          { name, value: LEGACY_PROXY, sensitive: false },
        );
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`prohibited proxy variables (${name})`);
      expect(row.reason).not.toContain(LEGACY_PROXY);
    }
    expect((await one()).verdict).toBe("pass");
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

  test("passes the gateway form of a pod: the URL variable names the app, the settings select gateway, no login file", async () => {
    const tokens = await gatewayPod();
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass", host: "gw.example", tokenSource: "gateway app agents-gemini" });
    expect(await auditLine(await one({ tokenDir: tokens }))).not.toContain(APP_KEY);
    // Without the token folder the instance has no token evidence.
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails the gateway form without the gateway auth type, with a login file (the placeholder path included), with a variable of the google form, or with another app in its URL", async () => {
    const tokens = await gatewayPod();
    const again = () => run([POOL], { ...POD, tokenDir: tokens });
    const settingsFile = settingsFileOf(POOL_ID);
    await writeFile(settingsFile, JSON.stringify({ auth: { type: "oauth-personal" } }));
    let row = await one({ tokenDir: tokens });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("auth type is not gateway (oauth-personal)");
    await again();
    for (const login of [loginFileOf(POOL_ID), join(folderOf(POOL_ID), "antigravity-acp", "oauth_creds.json")]) {
      await mkdir(join(login, ".."), { recursive: true });
      await writeFile(login, agyPlaceholderLoginText(APP_KEY));
      row = await one({ tokenDir: tokens });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("a login file exists (the gateway form holds none)");
      expect(row.reason).not.toContain("another Google login file");
      await rm(login);
    }
    await again();
    const s = await settings();
    const entry = s.providerInstances[POOL_ID] as Entry;
    s.providerInstances[POOL_ID] = { ...entry, environment: [...entry.environment, { name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false }, { name: "HTTPS_PROXY", value: LEGACY_PROXY, sensitive: false }] };
    await writeFile(settingsPath, JSON.stringify(s));
    row = await one({ tokenDir: tokens });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("the gateway form holds a variable of the google form (AGY_CLI_FORCE_FILE_TOKEN_STORAGE)");
    expect(row.reason).toContain("prohibited proxy variables (HTTPS_PROXY)");
    await again();
    row = await withEntry((e) => {
      e.environment = e.environment.map((v) => (v.name === "AGY_LLM_GATEWAY_URL" ? { ...v, value: `${ROOT}/another-app` } : v));
    });
    expect(row.reason).toContain("base URL does not name app agents-gemini");
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass" });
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
  test("a host whose T3 settings hold a native gemini instance counts the same as one with an -acp instance", async () => {
    const w = async (ids: string[]) => writeFile(settingsPath, JSON.stringify({ providerInstances: Object.fromEntries(ids.map((id) => [id, { driver: "antigravity" }])) }));
    await w(["t3-gemini-pool"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    await w(["t3-gemini-org"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    await w(["t3-gemini-org-acp"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    // Not Gemini instances: a usage twin and other tools.
    await w(["t3-gemini-org-usage", "t3-kimi-org-acp", "t3-kimi-org"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(false);
  });
});
