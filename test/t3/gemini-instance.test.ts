import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { AGY_PLACEHOLDER_REFRESH, AGY_HOST_ACP_PROBLEM, agyPlaceholderLoginText } from "../../src/t3/instances/agy.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROOT = "https://gw.example/gateway";
const PROXY_NAMES = [
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy",
  "NO_PROXY", "no_proxy", "SoCkS_PrOxY", "AIS_AGY_PROXY", "ais_agy_proxy",
  "AIS_GATEWAY_NO_PROXY_HOSTS", "AIS_GATEWAY_CONNECT_PROXY_URL", "AgY_LlM_GaTeWaY_PrOxY_Url",
  // Proxy trust variables: a proxy CA bundle has no place in a Gemini entry either.
  "SSL_CERT_FILE", "node_extra_ca_certs", "REQUESTS_CA_BUNDLE", "Curl_Ca_Bundle",
];
const LEGACY_PROXY = "http://agy:SYNTHETIC_FIXTURE_password@gw.example:47132";
const ENV_NAMES = ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME"];
const GATEWAY_ENV_NAMES = ["AGY_LLM_GATEWAY_URL", "GEMINI_HOME"];
const GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";
const POD = { flavour: "pod" as const, binaryDir: "/opt/synthetic" };
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", style: "anthropic", target, state: "active" });
// The 14 forms of the delta review of PR 1038. Each one holds a synthetic password or token in a pasted list. The text of no refused entry reaches the output.
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const POOL_ID = "t3-gemini-pool-acp";
const PIN_ID = "t3-gemini-org-acp";
type EnvVar = { name: string; value: string; sensitive: boolean; valueRedacted?: boolean };
type Entry = { driver: string; displayName?: string; enabled?: boolean; config: Record<string, unknown>; environment: EnvVar[] };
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
const argsOf = (app: string, folder: string): string[] => ["acp", "--disable-telemetry", `--cloud_code_endpoint=${ROOT}/${app}`, `--gemini-dir=${folder}`];
const envOf = (entry: Entry): Record<string, EnvVar> => Object.fromEntries(entry.environment.map((e) => [e.name, e]));
const podTokens = async (): Promise<string> => {
  const tokens = join(home, "mounted-tokens");
  await mkdir(tokens, { recursive: true });
  for (const name of ["agents-gemini", "t3-gemini-org"]) await writeFile(join(tokens, name), `${APP_KEY}\n`, { mode: 0o600 });
  return tokens;
};
/** Runs with no gate variable in the process environment, whatever the test machine holds. */
const withGate = async (fn: () => Promise<void>, value = "0"): Promise<void> => {
  const saved = process.env[GATE];
  process.env[GATE] = value;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env[GATE];
    else process.env[GATE] = saved;
  }
};
// The environment gate no longer selects the Google form in a pod (see "the retired gate" tests). These tests exercise the Google-form
// profile and audit code through the test-only `googleForm` option, which they derive from the gate value as they always did.
const wantsGoogle = (env: Record<string, string | undefined> | undefined): boolean => (env?.[GATE] ?? process.env[GATE] ?? "1") === "1";
const run = async (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  (await syncT3Instances({ ...POD, apps, home, secretsPath: store, gatewayRoot: ROOT, googleForm: wantsGoogle(extra.env), ...extra, env: { [GATE]: process.env[GATE] ?? "1", ...extra.env } })).filter((item) => item.id !== GATE);
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) =>
  auditT3Instances({ ...POD, apps, gatewayRoot: ROOT, home, secretsPath: store, tokenDir: join(home, "mounted-tokens"), googleForm: wantsGoogle(extra.env), ...extra, env: { [GATE]: process.env[GATE] ?? "1", ...extra.env } });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-"));
  store = join(home, "keys");
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\n`);
  await resetSettings();
  await podTokens();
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
    // The lookup also lists the OpenCode id (Google AI Ultra) and the native id (no suffix).
    expect(instanceIdsFor("gemini", "pool")).toEqual([POOL_ID, "t3-gemini-pool-opencode", "t3-gemini-pool"]);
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

describe("gemini sync, Google form", () => {
  test("reports the direct host prerequisite and disables only the retained unsafe instance", async () => {
    const host = { flavour: "host" as const };
    expect((await run([POOL], host))[0]).toMatchObject({ status: "failed", detail: AGY_HOST_ACP_PROBLEM });
    expect((await settings()).providerInstances).toBeUndefined();

    await run([POOL]);
    const s = await settings();
    const old = s.providerInstances[POOL_ID];
    old.commandPath = "/old/agy";
    old.environment.push({ name: "https_proxy", value: LEGACY_PROXY, sensitive: false });
    await writeFile(settingsPath, JSON.stringify(s));
    const before = await readFile(settingsPath, "utf8");
    expect((await run([POOL], { ...host, check: true }))[0]).toMatchObject({ status: "failed", detail: AGY_HOST_ACP_PROBLEM });
    expect(await readFile(settingsPath, "utf8")).toBe(before);
    expect((await run([POOL], { ...host, onlyMissing: true }))[0]).toMatchObject({ status: "failed", detail: AGY_HOST_ACP_PROBLEM });
    expect(await entryOf(POOL_ID)).toEqual({ ...old, enabled: false, environment: old.environment.slice(0, -1) });
    expect((await audit([POOL], host))[0]?.reason).toContain(AGY_HOST_ACP_PROBLEM);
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
    await mkdir(join(history, ".."), { recursive: true });
    await writeFile(history, "synthetic history");
    await writeFile(loginFileOf(POOL_ID), agyPlaceholderLoginText(APP_KEY), { mode: 0o600 });
    const login = await readFile(loginFileOf(POOL_ID), "utf8");
    const oldSettings = await readFile(settingsPath, "utf8");

    expect((await run([POOL], { check: true }))[0]).toMatchObject({ status: "updated" });
    expect(await readFile(settingsPath, "utf8")).toBe(oldSettings);

    const items = await run([POOL], { onlyMissing: true, env: Object.fromEntries(PROXY_NAMES.map((name) => [name, LEGACY_PROXY])) });
    expect(items[0]).toMatchObject({ id: POOL_ID, status: "updated" });
    expect(JSON.stringify(items)).not.toContain(LEGACY_PROXY);
    expect(await entryOf(POOL_ID)).toEqual(desired);
    expect(await entryOf("manual")).toEqual(other);
    expect((await settings()).theme).toBe("dark");
    expect(await readFile(history, "utf8")).toBe("synthetic history");
    expect(await readFile(loginFileOf(POOL_ID), "utf8")).toBe(login);
    expect((await run([POOL]))[0]).toMatchObject({ status: "current" });
  });

  test("missing token fails without suppressing proxy cleanup or overwriting settings", async () => {
    await run([POOL]);
    const s = await settings();
    const old = s.providerInstances[POOL_ID];
    old.config.keep = "custom";
    old.environment.push({ name: "hTtP_pRoXy", value: LEGACY_PROXY, sensitive: false });
    await writeFile(settingsPath, JSON.stringify(s));
    const before = await readFile(settingsPath, "utf8");
    const noToken = { onlyMissing: true, tokenFor: async () => undefined };
    expect((await run([POOL], { ...noToken, check: true }))[0]).toMatchObject({ status: "failed", detail: "no gateway token for app agents-gemini" });
    expect(await readFile(settingsPath, "utf8")).toBe(before);
    expect((await run([POOL], noToken))[0]).toMatchObject({ status: "failed" });
    // A Google-form entry that fails stays without its proxy variables and is disabled.
    expect(await entryOf(POOL_ID)).toEqual({ ...old, enabled: false, environment: old.environment.slice(0, -1) });
    // The next healthy run enables it again (the failed run left a marker) and the one after changes nothing.
    expect((await run([POOL]))[0]?.status).toBe("updated");
    expect((await entryOf(POOL_ID)).enabled).toBe(true);
    expect((await run([POOL]))[0]?.status).toBe("current");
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
      await run([POOL], { gatewayRoot: root });
      const args = (await entryOf(POOL_ID)).config.commandArgs as string[];
      expect(args[2]).toBe(`--cloud_code_endpoint=${root.replace(/\/+$/, "")}/agents-gemini`);
    }
  });

  test("removes exact AIS-owned legacy assignments and preserves comments, user entries and gateway settings", async () => {
    const folder = folderOf(PIN_ID);
    const envFile = join(folder, ".gemini", ".env");
    const settingsFile = settingsFileOf(PIN_ID);
    await mkdir(join(envFile, ".."), { recursive: true });
    await mkdir(join(settingsFile, ".."), { recursive: true });
    const userEnv = '# comment\r\nLANG="en_GB.UTF-8"\r\nUSER_TEXT="line one\r\nline two"\r\nGOOGLE_GENAI_USE_VERTEXAI=false\r\nGEMINI_API_KEY="SYNTHETIC_FIXTURE_user" # keep';
    const legacy = `GOOGLE_GEMINI_BASE_URL=${ROOT}/t3-gemini-org\r\nGEMINI_API_KEY=${APP_KEY}\r\nGOOGLE_GENAI_USE_VERTEXAI=false\r\n${userEnv}`;
    const priorSettings = { auth: { type: "gateway", keep: 1 }, ui: { theme: "x" } };
    await writeFile(envFile, legacy, { mode: 0o600 });
    await writeFile(settingsFile, JSON.stringify(priorSettings), { mode: 0o600 });
    expect((await run([PIN], { check: true }))[0]?.status).toBe("created");
    expect(await readFile(envFile, "utf8")).toBe(legacy);
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual(priorSettings);
    await run([PIN]);
    expect(await readFile(envFile, "utf8")).toBe(userEnv);
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({ auth: { keep: 1 }, ui: { theme: "x" } });
    const ambiguous = `# Keep both lines\nGEMINI_API_KEY=${APP_KEY}\n`;
    await writeFile(envFile, ambiguous, { mode: 0o600 });
    for (const flags of [{}, { check: true }, { onlyMissing: true }]) {
      expect((await run([PIN], flags))[0]).toMatchObject({ status: "failed" });
    }
    const row = (await audit([PIN]))[0]!;
    expect(row.reason).toContain("migration is incomplete");
    expect(row.reason).not.toContain(APP_KEY);
    expect(await readFile(envFile, "utf8")).toBe(ambiguous);
  });

  test("failed profile write publishes no new or rewritten entry and retry converges", async () => {
    const path = settingsFileOf(PIN_ID);
    await mkdir(path, { recursive: true });
    const gateway = { env: { [GATE]: "0" } };
    expect((await run([PIN], gateway))[0]?.status).toBe("failed");
    expect((await settings()).providerInstances).toBeUndefined();
    await rm(path, { recursive: true });
    await run([PIN]);
    const before = await entryOf(PIN_ID);
    const history = join(folderOf(PIN_ID), "history.json");
    await writeFile(history, "synthetic history");
    await mkdir(path);
    expect((await run([PIN], gateway))[0]?.status).toBe("failed");
    // The entry of the earlier Google form is disabled, and nothing else of it changes.
    expect(await entryOf(PIN_ID)).toEqual({ ...before, enabled: false });
    expect(await readFile(history, "utf8")).toBe("synthetic history");
    await rm(path, { recursive: true });
    expect((await run([PIN], gateway))[0]?.status).toBe("updated");
    expect((await entryOf(PIN_ID)).enabled).toBe(true);
    expect((await run([PIN], gateway))[0]?.status).toBe("current");
  });

  test("legacy file obstruction leaves an active gateway profile intact and retry converges", async () => {
    const legacy = join(folderOf(PIN_ID), ".gemini", ".env");
    const gateway = { env: { [GATE]: "0" } };
    await run([PIN], gateway);
    const profile = settingsFileOf(PIN_ID);
    const before = await readFile(profile, "utf8");
    const original = await readFile(settingsPath, "utf8");
    await mkdir(legacy, { recursive: true });
    expect((await run([PIN]))[0]?.status).toBe("failed");
    expect(await readFile(profile, "utf8")).toBe(before);
    expect(await readFile(settingsPath, "utf8")).toBe(original);
    await rm(legacy, { recursive: true });
    await writeFile(legacy, "# preserve user settings\n");
    expect((await run([PIN]))[0]?.status).toBe("updated");
    await expect(readFile(profile, "utf8")).rejects.toThrow();
    expect(await readFile(legacy, "utf8")).toBe("# preserve user settings\n");
    expect((await run([PIN]))[0]?.status).toBe("current");
  });

  test("T3 settings write failure restores every staged profile file before retry", async () => {
    await run([PIN]);
    const original = await readFile(settingsPath, "utf8");
    const settingsFile = settingsFileOf(PIN_ID);
    const loginFile = loginFileOf(PIN_ID);
    const legacyFile = join(folderOf(PIN_ID), ".gemini", ".env");
    const oldSettings = '{"ui":{"theme":"keep"}}\n';
    const oldLogin = agyPlaceholderLoginText(APP_KEY);
    const oldEnv = `GOOGLE_GEMINI_BASE_URL=${ROOT}/t3-gemini-org\nGEMINI_API_KEY=${APP_KEY}\nGOOGLE_GENAI_USE_VERTEXAI=false\n# keep\n`;
    for (const [file, text] of [[settingsFile, oldSettings], [loginFile, oldLogin], [legacyFile, oldEnv]] as const) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, text, { mode: 0o600 });
    }
    const backupDir = join(home, ".t3", "backups");
    await rm(backupDir, { recursive: true });
    await writeFile(backupDir, "synthetic obstruction");
    const gateway = { env: { [GATE]: "0" } };
    await expect(run([PIN], gateway)).rejects.toThrow();
    expect(await readFile(settingsPath, "utf8")).toBe(original);
    expect(await readFile(settingsFile, "utf8")).toBe(oldSettings);
    expect(await readFile(loginFile, "utf8")).toBe(oldLogin);
    expect(await readFile(legacyFile, "utf8")).toBe(oldEnv);
    await rm(backupDir);
    expect((await run([PIN], gateway))[0]?.status).toBe("updated");
    expect(await readFile(legacyFile, "utf8")).toBe("# keep\n");
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({ ui: { theme: "keep" }, auth: { type: "gateway" } });
    await expect(readFile(loginFile, "utf8")).rejects.toThrow();
  });

  test("preserves a literal AIS block in dotted multiline USER.NOTES and ignores an inline comment backslash", async () => {
    await run([POOL]);
    const path = join(folderOf(POOL_ID), ".gemini", ".env");
    await mkdir(join(path, ".."), { recursive: true });
    const block = `GOOGLE_GEMINI_BASE_URL=${ROOT}/agents-gemini\r\nGEMINI_API_KEY=${APP_KEY}\r\nGOOGLE_GENAI_USE_VERTEXAI=false\r\n`;
    const user = `USER.NOTES="example\r\n${block}end"\r\nKEEP=yes # comment ${String.fromCharCode(92)}\r\n`;
    await writeFile(path, user + block);
    expect((await audit([POOL]))[0]?.verdict).toBe("fail");
    expect((await run([POOL], { onlyMissing: true }))[0]?.status).toBe("updated");
    expect(await readFile(path, "utf8")).toBe(user);
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
  });

  test("a missing login directory below an unwritable parent fails sync, check and audit", async () => {
    if (process.getuid?.() === 0) return;
    await run([POOL]);
    const parent = join(folderOf(POOL_ID), "..");
    await mkdir(parent, { recursive: true });
    await chmod(parent, 0o500);
    try {
      for (const check of [true, false]) {
        const item = (await run([POOL], { check }))[0]!;
        expect(item.status).toBe("failed");
        expect(item.detail).toContain("antigravity-cli cannot be created in its parent");
      }
      expect((await audit([POOL]))[0]?.reason).toContain("antigravity-cli cannot be created in its parent");
    } finally {
      await chmod(parent, 0o700);
    }
    // The folder was read-only, so no restore marker could be written: the entry stays disabled until someone enables it.
    expect((await run([POOL]))[0]).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
    const state = await settings();
    state.providerInstances[POOL_ID].enabled = true;
    await writeFile(settingsPath, JSON.stringify(state));
    expect((await run([POOL]))[0]?.status).toBe("current");
  });

  test("an obstructed Google-form login directory fails sync, check and audit", async () => {
    await run([POOL]);
    const dir = join(loginFileOf(POOL_ID), "..");
    await mkdir(join(dir, ".."), { recursive: true });
    await writeFile(dir, "synthetic obstruction");
    for (const flags of [{}, { check: true }, { onlyMissing: true }]) {
      const item = (await run([POOL], flags))[0]!;
      expect(item.status).toBe("failed");
      expect(item.detail).toBe("Gemini profile directory antigravity-cli is not usable");
    }
    expect((await audit([POOL]))[0]).toMatchObject({ verdict: "fail", reason: expect.stringContaining("Gemini profile directory antigravity-cli is not usable") });
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    expect(await readFile(dir, "utf8")).toBe("synthetic obstruction");
    await rm(dir);
    expect((await run([POOL]))[0]?.status).toBe("updated");
    expect((await run([POOL]))[0]?.status).toBe("current");
    expect((await audit([POOL]))[0]?.verdict).toBe("pass");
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
    expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: argsOf("agents-gemini", folderOf(POOL_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
  });

  test("an app with no key fails", async () => {
    await writeFile(store, "");
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "failed", detail: "no gateway token for app agents-gemini" }]);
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
  test("a pod without AIS_GATEWAY_AGY_PASSTHROUGH gets the gateway form: the acp argument, two environment variables, the settings file and no login file", async () => {
    await withGate(async () => {
      const tokens = await podTokens();
      expect(await run([PIN], { ...POD, tokenDir: tokens })).toEqual([{ id: PIN_ID, status: "created", detail: "agy form: gateway" }]);
      const entry = await entryOf(PIN_ID);
      const folder = folderOf(PIN_ID);
      expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: ["acp"] });
      const env = envOf(entry);
      expect(Object.keys(env).sort()).toEqual(GATEWAY_ENV_NAMES);
      expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
      expect(env.AGY_LLM_GATEWAY_URL).toEqual({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/t3-gemini-org`, sensitive: false });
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
      expect(await run([PIN], POD)).toEqual([{ id: PIN_ID, status: "current", detail: "agy form: gateway" }]);
    });
  });

  test("the retired gate: AIS_GATEWAY_AGY_PASSTHROUGH=1 in a pod is ignored, the gateway form is written, one warning names the variable", async () => {
    const tokens = await podTokens();
    const sync = (env: Record<string, string>) => syncT3Instances({ ...POD, apps: [PIN], home, secretsPath: store, gatewayRoot: ROOT, tokenDir: tokens, env });
    const items = await sync({ [GATE]: "1" });
    expect(items).toEqual([
      { id: PIN_ID, status: "created", detail: "agy form: gateway" },
      { id: GATE, status: "skipped", detail: expect.stringContaining(`${GATE}=1 is ignored`) },
    ]);
    expect(items.filter((item) => item.id === GATE)).toHaveLength(1);
    expect(JSON.stringify(items)).not.toMatch(/aisg_|https?:|@/);
    const entry = await entryOf(PIN_ID);
    // The gateway form: base-URL override to the gateway, no Google-form arguments, no proxy variable, no login file.
    expect(entry.config.commandArgs).toEqual(["acp"]);
    expect(JSON.stringify(entry)).not.toContain("cloud_code_endpoint");
    expect(Object.keys(envOf(entry)).sort()).toEqual(GATEWAY_ENV_NAMES);
    expect(entry.environment.filter((item) => /proxy|CERT|CA_/i.test(item.name))).toEqual([]);
    await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    const rows = await auditT3Instances({ ...POD, apps: [PIN], gatewayRoot: ROOT, home, secretsPath: store, tokenDir: tokens, env: { [GATE]: "1" } });
    expect(rows[0]?.verdict).toBe("pass");
    // Any other value gives the same entry and no warning.
    for (const value of ["true", "0", "yes", ""]) {
      expect((await sync({ [GATE]: value })).map((item) => item.id)).toEqual([PIN_ID]);
    }
  });

  test("the retired gate: an entry that an earlier run wrote in the Google form moves to the gateway form and loses its proxy variables", async () => {
    const tokens = await podTokens();
    await run([PIN], { ...POD, tokenDir: tokens });
    const state = await settings();
    state.providerInstances[PIN_ID].environment.push({ name: "HTTPS_PROXY", value: LEGACY_PROXY, sensitive: false }, { name: "NO_PROXY", value: "gw.example", sensitive: false });
    await writeFile(settingsPath, JSON.stringify(state));
    expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
    const items = await syncT3Instances({ ...POD, apps: [PIN], home, secretsPath: store, gatewayRoot: ROOT, tokenDir: tokens, env: { [GATE]: "1" } });
    expect(items[0]).toEqual({ id: PIN_ID, status: "updated", detail: "agy form: gateway" });
    const entry = await entryOf(PIN_ID);
    expect(entry.config.commandArgs).toEqual(["acp"]);
    expect(Object.keys(envOf(entry)).sort()).toEqual(GATEWAY_ENV_NAMES);
    expect(JSON.stringify(entry)).not.toMatch(/PROXY|cloud_code_endpoint/);
    await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
  });
});

describe("failed Gemini entries keep no proxy variable (review of PR 1086)", () => {
  const PROXY = [
    { name: "HTTPS_PROXY", value: LEGACY_PROXY, sensitive: false },
    { name: "NO_PROXY", value: "gw.example", sensitive: false },
    { name: "no_proxy", value: "gw.example", sensitive: false },
    { name: "SSL_CERT_FILE", value: "/synthetic/ca.pem", sensitive: false },
  ];
  /** Writes the proxy variables into the saved entry, so any early return of the sync would leave them. */
  const poison = async (id: string): Promise<void> => {
    const state = await settings();
    state.providerInstances[id].environment.push(...PROXY);
    await writeFile(settingsPath, JSON.stringify(state));
  };
  const noProxy = async (id: string): Promise<void> => {
    expect((await entryOf(id)).environment.filter((item) => /proxy|SSL_CERT_FILE/i.test(item.name))).toEqual([]);
  };

  test("a wrong app family fails the run and still removes every proxy variable", async () => {
    await run([PIN]);
    await poison(PIN_ID);
    const archive = app("t3-gemini-archive", { kind: "pin", identity: "org" });
    for (const flags of [{}, { onlyMissing: true }]) {
      const items = await run([archive], { ...flags, tokenFor: async () => APP_KEY });
      expect(items.find((item) => item.id === PIN_ID)).toMatchObject({ status: "failed", detail: expect.stringContaining("cannot bind app") });
      await noProxy(PIN_ID);
    }
    // The dry run changes nothing.
    await poison(PIN_ID);
    const before = await readFile(settingsPath, "utf8");
    expect((await run([archive], { check: true, tokenFor: async () => APP_KEY })).find((item) => item.id === PIN_ID)?.status).toBe("failed");
    expect(await readFile(settingsPath, "utf8")).toBe(before);
  });

  test("a Google-form entry of an earlier run is disabled and loses its proxy variables when its run fails", async () => {
    // Missing token.
    await run([POOL]);
    await poison(POOL_ID);
    expect((await entryOf(POOL_ID)).config.commandArgs).toEqual(argsOf("agents-gemini", folderOf(POOL_ID)));
    const missing = (await run([POOL], { tokenFor: async () => undefined })).find((item) => item.id === POOL_ID);
    expect(missing).toMatchObject({ status: "failed", detail: "no gateway token for app agents-gemini" });
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    await noProxy(POOL_ID);
    // Wrong app family.
    await run([PIN]);
    await poison(PIN_ID);
    const archive = app("t3-gemini-archive", { kind: "pin", identity: "org" });
    expect((await run([archive], { tokenFor: async () => APP_KEY })).find((item) => item.id === PIN_ID)?.status).toBe("failed");
    expect((await entryOf(PIN_ID)).enabled).toBe(false);
    await noProxy(PIN_ID);
  });

  test("a gateway-form entry on a failed path keeps its state: still enabled, no proxy variable, URL kept", async () => {
    const gateway = { env: { [GATE]: "0" } };
    await run([PIN], gateway);
    await poison(PIN_ID);
    expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(["acp"]);
    const archive = app("t3-gemini-archive", { kind: "pin", identity: "org" });
    for (const [apps, extra] of [[[PIN], { tokenFor: async () => undefined }], [[archive], { tokenFor: async () => APP_KEY }]] as const) {
      await poison(PIN_ID);
      expect((await run([...apps], { ...gateway, ...extra })).find((item) => item.id === PIN_ID)?.status).toBe("failed");
      const entry = await entryOf(PIN_ID);
      expect(entry.enabled).toBe(true);
      await noProxy(PIN_ID);
      expect(envOf(entry).AGY_LLM_GATEWAY_URL?.value).toBe(`${ROOT}/t3-gemini-org`);
    }
  });

  const markerOf = (id: string) => join(folderOf(id), ".ais-sync-disabled");
  const exists = (path: string) => stat(path).then(() => true, () => false);
  const stagedFor = (apps: string[][]) => ({ stageTokens: async (ready: ReadonlySet<string>) => { apps.push([...ready]); return undefined; } });

  test("a disable that a failed run made is undone by the next successful run: gateway form, enabled, token staged, marker gone", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    const failed = (await run([POOL], { tokenFor: async () => undefined })).find((item) => item.id === POOL_ID);
    expect(failed?.status).toBe("failed");
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    // The marker holds no secret and is private.
    expect((await stat(markerOf(POOL_ID))).mode & 0o777).toBe(0o600);
    expect(await readFile(markerOf(POOL_ID), "utf8")).not.toMatch(/aisg_|PROXY|http/);
    const staged: string[][] = [];
    const items = await run([POOL], { env: { [GATE]: "0" }, ...stagedFor(staged) });
    expect(items.find((item) => item.id === POOL_ID)).toEqual({ id: POOL_ID, status: "updated", detail: "agy form: gateway" });
    const entry = await entryOf(POOL_ID);
    expect(entry.enabled).toBe(true);
    expect(entry.config.commandArgs).toEqual(["acp"]);
    expect(JSON.stringify(entry)).not.toMatch(/PROXY|cloud_code_endpoint/);
    expect(staged.flat()).toContain("agents-gemini");
    expect(await exists(markerOf(POOL_ID))).toBe(false);
    expect((await run([POOL], { env: { [GATE]: "0" } }))[0]?.status).toBe("current");
  });

  test("a disable that the user made is never undone and never gets a marker", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    const state = await settings();
    state.providerInstances[POOL_ID].enabled = false;
    await writeFile(settingsPath, JSON.stringify(state));
    const staged: string[][] = [];
    expect((await run([POOL], { tokenFor: async () => undefined })).find((item) => item.id === POOL_ID)?.status).toBe("failed");
    expect(await exists(markerOf(POOL_ID))).toBe(false);
    const items = await run([POOL], stagedFor(staged));
    expect(items.find((item) => item.id === POOL_ID)).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    expect(staged.flat()).not.toContain("agents-gemini");
    expect(await exists(markerOf(POOL_ID))).toBe(false);
  });

  test("a dry run writes no marker and removes none", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    const saved = await readFile(settingsPath, "utf8");
    expect((await run([POOL], { check: true, tokenFor: async () => undefined }))[0]?.status).toBe("failed");
    expect(await exists(markerOf(POOL_ID))).toBe(false);
    expect(await readFile(settingsPath, "utf8")).toBe(saved);
    // A real failed run leaves the marker; dry runs (failed or healthy) leave it and the entry as they are.
    await run([POOL], { tokenFor: async () => undefined });
    const disabled = await readFile(settingsPath, "utf8");
    expect(await exists(markerOf(POOL_ID))).toBe(true);
    expect((await run([POOL], { check: true, tokenFor: async () => undefined }))[0]?.status).toBe("failed");
    const dry = await run([POOL], { check: true });
    expect(dry[0]).toMatchObject({ status: "updated" });
    expect(await exists(markerOf(POOL_ID))).toBe(true);
    expect(await readFile(settingsPath, "utf8")).toBe(disabled);
    expect((await run([POOL]))[0]?.status).toBe("updated");
    expect(await exists(markerOf(POOL_ID))).toBe(false);
  });

  test("a marker that cannot be written still disables the entry and says so", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    await mkdir(markerOf(POOL_ID), { recursive: true });
    const item = (await run([POOL], { tokenFor: async () => undefined })).find((i) => i.id === POOL_ID);
    expect(item).toMatchObject({ status: "failed", detail: expect.stringContaining("restore marker could not be written") });
    expect((await entryOf(POOL_ID)).enabled).toBe(false);
    await noProxy(POOL_ID);
  });

  test("an unknown login file fails the run and still removes every proxy variable", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    const other = join(folderOf(POOL_ID), "antigravity-cli", "oauth_creds.json");
    await mkdir(join(other, ".."), { recursive: true });
    await writeFile(other, "{}");
    const item = (await run([POOL])).find((i) => i.id === POOL_ID);
    expect(item).toMatchObject({ status: "failed", detail: expect.stringContaining("another Google login file") });
    await noProxy(POOL_ID);
    expect(await readFile(other, "utf8")).toBe("{}");
  });

  test("a run that throws still removes every proxy variable of a Gemini entry", async () => {
    await run([POOL]);
    await poison(POOL_ID);
    const dir = join(loginFileOf(POOL_ID), "..");
    await mkdir(join(dir, ".."), { recursive: true });
    await writeFile(dir, "synthetic obstruction");
    const item = (await run([POOL])).find((i) => i.id === POOL_ID);
    expect(item).toMatchObject({ status: "failed", detail: "Gemini profile directory antigravity-cli is not usable" });
    await noProxy(POOL_ID);
    expect(await readFile(dir, "utf8")).toBe("synthetic obstruction");
  });
});

describe("gemini entries that the user disabled", () => {
  test("are skipped, never failed; the run removes proxy variables and credentials and does not enable them", async () => {
    await run([POOL]);
    const state = await settings();
    const disabled = state.providerInstances[POOL_ID];
    disabled.enabled = false;
    disabled.config.apiKey = "SYNTHETIC_FIXTURE_vendor_key";
    disabled.environment.push({ name: "HTTPS_PROXY", value: LEGACY_PROXY, sensitive: false }, { name: "GEMINI_API_KEY", value: "SYNTHETIC_FIXTURE_vendor_key", sensitive: true });
    await writeFile(settingsPath, JSON.stringify(state));
    for (const flags of [{}, {}, { check: true }, { onlyMissing: true }]) {
      const items = await run([POOL], flags);
      expect(items.find((i) => i.id === POOL_ID)).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
      expect(items.some((i) => i.status === "failed")).toBe(false);
    }
    const entry = await entryOf(POOL_ID);
    expect(entry.enabled).toBe(false);
    expect(JSON.stringify(entry)).not.toMatch(/PROXY|GEMINI_API_KEY|SYNTHETIC_FIXTURE_vendor_key/);
    expect(entry.config.apiKey).toBeUndefined();
    // Enabled again: the same entry is current.
    const again = await settings();
    again.providerInstances[POOL_ID].enabled = true;
    await writeFile(settingsPath, JSON.stringify(again));
    expect((await run([POOL]))[0]?.status).toBe("current");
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
  const writeLogin = async (value: unknown): Promise<void> => {
    const path = loginFileOf(POOL_ID);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  };
  /** A pod in the gateway form, its token in the token folder. */
  const gatewayPod = async (): Promise<string> => {
    const tokens = await podTokens();
    await withGate(async () => {
      await run([POOL], { ...POD, tokenDir: tokens });
    });
    return tokens;
  };

  test("passes for a pool instance and a pin instance on a pod (Google form), and prints no key", async () => {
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

  test("a pod instance without a placeholder takes its token evidence from the token folder", async () => {
    const tokens = await podTokens();
    await run([POOL], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
    expect(await one({ tokenDir: tokens, env: { [GATE]: "1" } })).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-gemini" });
    await rm(join(tokens, "agents-gemini"));
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails for a Google-shaped token in the login file", async () => {
    await run([POOL]);
    const good = JSON.parse(agyPlaceholderLoginText(APP_KEY));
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
    const good = JSON.parse(agyPlaceholderLoginText(APP_KEY));
    await writeLogin({ ...good, token: { ...good.token, refresh_token: "SYNTHETIC_FIXTURE_other_refresh" } });
    expect((await one()).reason).toContain("the login file is not the gateway placeholder");
    await writeLogin({ ...good, token: { ...good.token, access_token: "SYNTHETIC_FIXTURE_vendor_key" } });
    const row = await one();
    expect(row.reason).toContain("the login file is not the gateway placeholder");
    expect(row.reason).not.toContain("SYNTHETIC_FIXTURE_vendor_key");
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
      expect(row.reason).toContain("commandArgs must match the selected google form and app endpoint");
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for a missing file-storage variable or a gateway variable", async () => {
    await run([POOL]);
    const without = (name: string) => (entry: Entry): void => {
      entry.environment = entry.environment.filter((e) => e.name !== name);
    };
    let row = await withEntry(without("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"));
    expect(row.reason).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE must name the configured value");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false });
    });
    expect(row.reason).toContain("prohibited Gemini overrides (AGY_LLM_GATEWAY_URL)");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_API_KEY", value: "", sensitive: true, valueRedacted: true });
    });
    expect(row.reason).toContain("prohibited Gemini overrides (AGY_LLM_GATEWAY_API_KEY)");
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
    expect(row).toMatchObject({ verdict: "fail", host: "vendor.example" });
    expect(row.reason).toContain("base URL host is not the gateway host (vendor.example)");
    expect(row.reason).toContain("the login file is not the gateway placeholder");
  });

  test("requires the selected driver, executable, exact endpoint and credential selectors", async () => {
    await run([POOL]);
    let row = await withEntry((entry) => {
      entry.driver = "codex";
      entry.config.commandPath = "/obsolete/agy";
      entry.environment.push({ name: "gOoGlE_aPpLiCaTiOn_CrEdEnTiAlS", value: "SYNTHETIC_FIXTURE_path", sensitive: false });
    });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("driver is not acpRegistry");
    expect(row.reason).toContain("commandPath");
    expect(row.reason).toContain("gOoGlE_aPpLiCaTiOn_CrEdEnTiAlS");
    expect(row.reason).not.toContain("SYNTHETIC_FIXTURE_path");

    const tokens = await gatewayPod();
    row = await one({ tokenDir: tokens });
    expect(row.reason).toContain("selected google form");
    const s = await settings();
    const entry = s.providerInstances[POOL_ID] as Entry;
    entry.environment = entry.environment.filter((env) => env.name !== "AGY_LLM_GATEWAY_URL");
    entry.environment.push({ name: "UNRELATED_BASE_URL", value: `${ROOT}/agents-gemini`, sensitive: false });
    await writeFile(settingsPath, JSON.stringify(s));
    row = await one({ tokenDir: tokens, env: { [GATE]: "0" } });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("AGY_LLM_GATEWAY_URL");
    expect(row.host).toBe("none");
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
    expect(await one({ tokenDir: tokens, env: { [GATE]: "0" } })).toMatchObject({ verdict: "pass", host: "gw.example", tokenSource: "gateway app agents-gemini" });
    expect(await auditLine(await one({ tokenDir: tokens, env: { [GATE]: "0" } }))).not.toContain(APP_KEY);
    // Without the token folder the instance has no token evidence.
    await rm(join(tokens, "agents-gemini"));
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails the gateway form without the gateway auth type, with a login file (the placeholder path included), with a variable of the google form, or with another app in its URL", async () => {
    const tokens = await gatewayPod();
    const again = () => run([POOL], { ...POD, tokenDir: tokens, env: { [GATE]: "0" } });
    const settingsFile = settingsFileOf(POOL_ID);
    await writeFile(settingsFile, JSON.stringify({ auth: { type: "oauth-personal" } }));
    let row = await one({ tokenDir: tokens, env: { [GATE]: "0" } });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("profile auth type must be gateway");
    await again();
    for (const login of [loginFileOf(POOL_ID), join(folderOf(POOL_ID), "antigravity-acp", "oauth_creds.json")]) {
      await mkdir(join(login, ".."), { recursive: true });
      await writeFile(login, agyPlaceholderLoginText(APP_KEY));
      row = await one({ tokenDir: tokens, env: { [GATE]: "0" } });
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
    row = await one({ tokenDir: tokens, env: { [GATE]: "0" } });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("the entry holds AGY_CLI_FORCE_FILE_TOKEN_STORAGE from the other form");
    expect(row.reason).toContain("prohibited proxy variables (HTTPS_PROXY)");
    await again();
    row = await withEntry((e) => {
      e.environment = e.environment.map((v) => (v.name === "AGY_LLM_GATEWAY_URL" ? { ...v, value: `${ROOT}/another-app` } : v));
    });
    expect(row.reason).toContain("base URL does not name app agents-gemini");
    await again();
    expect(await one({ tokenDir: tokens, env: { [GATE]: "0" } })).toMatchObject({ verdict: "pass" });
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
