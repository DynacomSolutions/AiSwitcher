import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { acpRelayPaths, zcodeLauncherPath, zcodeLauncherSource } from "../../src/identities/t3-acp-relay.ts";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";
import { ZCODE_API_TYPE, ZCODE_PROVIDER_ID, zcodeProviderFileIssues, zcodeProviderFileText } from "../../src/t3/instances/zcode.ts";

const ROOT = "https://gw.example/gateway";
const TOKEN = "aisg_SYNTHETIC_FIXTURE_zcode";
const ROTATED = "aisg_SYNTHETIC_FIXTURE_zcode_rotated";
const ID = "t3-zai-pool-acp";
const ZAI: GatewayApp = { name: "t3-zai-pool", provider: "zai", style: "anthropic", target: { kind: "pool" }, state: "active" };
const URL = `${ROOT}/t3-zai-pool`;
let home: string;
let ACP: string;
let secrets: string;
let settingsPath: string;
let clock = 1_700_000_000_000;

const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const folder = () => join(home, ".t3", "gateway", ID);
const providerFile = () => join(folder(), ".zcode", "v2", "provider_config.json");
const readProvider = async () => JSON.parse(await readFile(providerFile(), "utf8"));
/** The rows of the Z.AI instance (a run also reports the key order of the instances). */
const NO_FETCH = undefined as unknown as typeof fetch;
/** A manual model rule in the CLI's own encoding (schema `u8`): the key order is the CLI's. */
const MANUAL_CONFIG = {
  enabled: true,
  properties: { contextWindow: 128000, supportsJsonSchemaOutput: true, supportsNativeWebSearch: false, supportsMidConversationSystem: true, inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: false } },
  optionSpecs: { reasoningLevel: { values: ["low", "high"], map: "{}" }, maxOutputTokens: { max: 8192 } },
};
const run = async (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  (await syncT3Instances({ apps: [ZAI], home, env: {}, secretsPath: secrets, gatewayRoot: ROOT, now: () => (clock += 5000), fetch: gateway(MODELS).fetchImpl, ...extra })).filter((i) => i.id === ID);
/** The keys of an object in file order. */
const keys = (o: unknown): string[] => Object.keys(o as object);
const rule = (cfg: any) => cfg.config.providerConfigRules.providerRules.find((r: any) => r.providerId === ZCODE_PROVIDER_ID);

/** A gateway model list in the shape of `GET <app>/models`, with the fetch calls it saw. */
function gateway(models: unknown, status = 200) {
  const calls: { url: string; auth: string | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    return status === 200 ? Response.json(models) : new Response("{}", { status });
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const MODELS = { data: [{ id: "model-a", context_length: 200000, limit: { output: 8192 } }, { id: "model-b" }] };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-zcode-"));
  ACP = join(home, ".ais", "npm", "bin", "zcode-acp");
  secrets = join(home, "secrets");
  await writeFile(secrets, `AIS_GATEWAY_APP_T3_ZAI_POOL_TOKEN=${TOKEN}\n`);
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await mkdir(join(home, ".ais", "npm", "bin"), { recursive: true });
  await writeFile(ACP, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(settingsPath, JSON.stringify({ providerInstances: { "t3-zcode-org-acp": { driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: "/x/own-launcher" } } } }, null, 2) + "\n", { mode: 0o600 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("Z.AI runs the real ZCode CLI through the gateway", () => {
  test("host entry: a local command, ZCODE_HOME named .zcode, no secret in settings.json, no glm-acp-agent", async () => {
    const items = await run();
    expect(items).toEqual([{ id: ID, status: "created" }]);
    const entry = (await settings()).providerInstances[ID];
    expect(entry).toMatchObject({ driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: join(folder(), "zcode-launch"), commandArgs: [] } });
    expect(entry.config.agentId).toBeUndefined();
    expect(entry.environment).toEqual([
      { name: "ZCODE_HOME", value: join(folder(), ".zcode"), sensitive: false },
      { name: "ZCODE_GATEWAY_URL", value: URL, sensitive: false },
      { name: "ZCODE_ENDPOINT_ORIGIN", value: URL, sensitive: false },
      { name: "ZCODE_PROVIDER", value: "ais-gateway", sensitive: false },
    ]);
    expect(basename(entry.environment[0].value)).toBe(".zcode");
    const text = JSON.stringify(await settings());
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/glm-acp-agent|ACP_GLM|Z_AI_API_KEY/);
  });

  test("the provider file: the gateway app, the app token, the anthropic-messages style, mode 0600", async () => {
    await run();
    const cfg = await readProvider();
    expect(cfg.schemaVersion).toBe(1);
    expect(rule(cfg).config).toMatchObject({ group: "standard-personal", access: { type: "api-key", apiKey: TOKEN }, api: { type: ZCODE_API_TYPE, baseUrl: URL }, personalModelIds: ["model-a", "model-b"] });
    expect(ZCODE_API_TYPE).toBe("anthropic-messages");
    expect((await stat(providerFile())).mode & 0o777).toBe(0o600);
  });

  test("the file passes the strict schema of the ZCode CLI: both rule lists, no unknown key (ZCode 3.18.2 rejects a file with only providerModelRules)", async () => {
    await run();
    const cfg = await readProvider();
    expect(zcodeProviderFileIssues(cfg)).toEqual([]);
    expect(cfg.config.modelConfigRules.manualProviderModelRules).toEqual([]);
    expect(keys(cfg.config.modelConfigRules)).toEqual(["providerModelRules", "manualProviderModelRules"]);
    // The check itself sees what the CLI rejects.
    const noManual = JSON.parse(JSON.stringify(cfg));
    delete noManual.config.modelConfigRules.manualProviderModelRules;
    expect(zcodeProviderFileIssues(noManual).join("\n")).toContain("manualProviderModelRules is required");
    expect(zcodeProviderFileIssues({ ...cfg, extra: 1 }).join("\n")).toContain('unknown key "extra"');
    const noModelRules = JSON.parse(JSON.stringify(cfg));
    delete noModelRules.config.modelConfigRules;
    expect(zcodeProviderFileIssues(noModelRules).join("\n")).toContain("modelConfigRules is required");
    const badRule = JSON.parse(JSON.stringify(cfg));
    rule(badRule).config.builtinModelIds = ["x"];
    expect(zcodeProviderFileIssues(badRule).join("\n")).toContain('unknown key "builtinModelIds"');
  });

  test("the file is written in the key order of the CLI's own encoding, so the CLI does not rewrite it", async () => {
    await run();
    const cfg = await readProvider();
    expect(keys(cfg)).toEqual(["schemaVersion", "config"]);
    expect(keys(cfg.config)).toEqual(["providerConfigRules", "modelConfigRules", "defaultModelSelection"]);
    const r = rule(cfg);
    expect(keys(r)).toEqual(["providerId", "providerName", "config"]);
    expect(keys(r.config)).toEqual(["group", "access", "api", "personalModelIds", "modelOrder"]);
    expect(keys(r.config.access)).toEqual(["type", "apiKey"]);
    expect(keys(r.config.api)).toEqual(["type", "baseUrl"]);
    expect(keys(cfg.config.modelConfigRules.providerModelRules[0])).toEqual(["modelId", "config", "providerId"]);
    // A file in another order, or without the manual list, is brought to this form, and a second run leaves it.
    const messy = { config: { modelConfigRules: { providerModelRules: [] }, providerConfigRules: cfg.config.providerConfigRules }, schemaVersion: 1 };
    await writeFile(providerFile(), JSON.stringify(messy), { mode: 0o600 });
    await run();
    const fixed = await readFile(providerFile(), "utf8");
    expect(keys(JSON.parse(fixed).config)).toEqual(["providerConfigRules", "modelConfigRules", "defaultModelSelection"]);
    expect(zcodeProviderFileIssues(JSON.parse(fixed))).toEqual([]);
    await run();
    expect(await readFile(providerFile(), "utf8")).toBe(fixed);
  });

  test("a manual rule in the CLI's own encoding round-trips byte for byte, and an incomplete manual rule is reported", async () => {
    await run();
    const cfg = await readProvider();
    cfg.config.modelConfigRules.manualProviderModelRules = [{ modelId: "mine", config: MANUAL_CONFIG, providerId: "other" }];
    const bytes = `${JSON.stringify(cfg, null, 2)}\n`;
    await writeFile(providerFile(), bytes, { mode: 0o600 });
    // The model sync (same gateway list) and the instance sync both leave the file as the CLI wrote it.
    await run();
    expect(await readFile(providerFile(), "utf8")).toBe(bytes);
    await syncT3GatewayModels({ home, env: {}, fetch: gateway(MODELS).fetchImpl });
    expect(await readFile(providerFile(), "utf8")).toBe(bytes);
    expect(zcodeProviderFileIssues(cfg)).toEqual([]);
    // The same rule written in another key order is brought to the CLI's order.
    const messy = JSON.parse(bytes);
    const rule0 = messy.config.modelConfigRules.manualProviderModelRules[0];
    rule0.config = { optionSpecs: MANUAL_CONFIG.optionSpecs, properties: { inputFormat: MANUAL_CONFIG.properties.inputFormat, contextWindow: 128000, supportsMidConversationSystem: true, supportsNativeWebSearch: false, supportsJsonSchemaOutput: true }, enabled: true };
    await writeFile(providerFile(), JSON.stringify(messy), { mode: 0o600 });
    await run();
    expect(await readFile(providerFile(), "utf8")).toBe(bytes);
    // An incomplete manual rule is a CLI schema error.
    for (const config of [{ enabled: true }, { ...MANUAL_CONFIG, properties: { contextWindow: 1 } }, { ...MANUAL_CONFIG, optionSpecs: { maxOutputTokens: { max: 5 } } }]) {
      const bad = JSON.parse(bytes);
      bad.config.modelConfigRules.manualProviderModelRules = [{ modelId: "mine", config, providerId: "other" }];
      expect(zcodeProviderFileIssues(bad).length).toBeGreaterThan(0);
    }
  });

  test("enabled of a manual rule is optional: absent and null are fine, a non-boolean is not", async () => {
    await run();
    const base = await readProvider();
    const issues = (config: unknown) => {
      const f = JSON.parse(JSON.stringify(base));
      f.config.modelConfigRules.manualProviderModelRules = [{ modelId: "mine", config, providerId: "other" }];
      return zcodeProviderFileIssues(f);
    };
    const { enabled: _enabled, ...withoutEnabled } = MANUAL_CONFIG;
    expect(issues(withoutEnabled)).toEqual([]);
    expect(issues({ ...MANUAL_CONFIG, enabled: null })).toEqual([]);
    expect(issues({ ...MANUAL_CONFIG, enabled: "yes" }).join("\n")).toContain("enabled must be a boolean or null");
  });

  test("each of these manual rules passes a loose check but the CLI rejects it, and each is reported", async () => {
    await run();
    const base = await readProvider();
    const issues = (config: unknown) => {
      const f = JSON.parse(JSON.stringify(base));
      f.config.modelConfigRules.manualProviderModelRules = [{ modelId: "mine", config, providerId: "other" }];
      return zcodeProviderFileIssues(f).join("\n");
    };
    const withSpecs = (specs: unknown) => ({ ...MANUAL_CONFIG, optionSpecs: specs });
    const level = (over: object) => withSpecs({ ...MANUAL_CONFIG.optionSpecs, reasoningLevel: { ...MANUAL_CONFIG.optionSpecs.reasoningLevel, ...over } });
    expect(issues(MANUAL_CONFIG)).toBe("");
    expect(issues(level({ map: "" }))).toContain("reasoningLevel.map is required");
    expect(issues(level({ map: "   " }))).toContain("reasoningLevel.map is required");
    expect(issues(level({ values: ["low", "low"] }))).toContain("must not repeat");
    expect(issues(level({ values: [] }))).toContain("non-empty list");
    expect(issues(level({ map: "42" }))).toContain("map must return a JSON object");
    expect(issues(level({ map: "value" }))).toContain("map must return a JSON object");
    expect(issues(level({ map: "level == 'high' ? {} : {}" }))).toBe("");
    expect(issues({ ...MANUAL_CONFIG, properties: { ...MANUAL_CONFIG.properties, outputFormat: { supportsText: true } } })).toContain('key "outputFormat" is not allowed');
    expect(issues({ ...MANUAL_CONFIG, properties: { ...MANUAL_CONFIG.properties, inputFormat: { ...MANUAL_CONFIG.properties.inputFormat, supportsText: true } } })).toContain('inputFormat: key "supportsText" is not allowed');
    expect(issues(withSpecs({ ...MANUAL_CONFIG.optionSpecs, maxOutputTokens: { max: 8192, map: "{}" } }))).toContain('maxOutputTokens: key "map" is not allowed');
    expect(issues({ ...MANUAL_CONFIG, properties: { ...MANUAL_CONFIG.properties, supportsToolCall: true } })).toContain('key "supportsToolCall" is not allowed');
  });

  test("a gateway model that the user moved to a manual ais-gateway rule gets no provider rule again (the CLI rejects both for one model)", async () => {
    await run();
    const cfg = await readProvider();
    // The user moved model-a to a manual rule of the gateway provider.
    cfg.config.modelConfigRules.providerModelRules = cfg.config.modelConfigRules.providerModelRules.filter((r: any) => r.modelId !== "model-a");
    cfg.config.modelConfigRules.manualProviderModelRules = [{ modelId: "model-a", config: MANUAL_CONFIG, providerId: ZCODE_PROVIDER_ID }];
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    // A sync of the instance and of the models, with a changed gateway list, never makes the duplicate.
    await run({ fetch: gateway({ data: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }] }).fetchImpl });
    await syncT3GatewayModels({ home, env: {}, fetch: gateway({ data: [{ id: "model-a", context_length: 1000 }, { id: "model-b" }, { id: "model-c" }] }).fetchImpl });
    const after = await readProvider();
    const ruleIds = after.config.modelConfigRules.providerModelRules.map((r: any) => r.modelId);
    expect(ruleIds).toEqual(["model-b", "model-c"]);
    expect(after.config.modelConfigRules.manualProviderModelRules).toHaveLength(1);
    expect(rule(after).config.personalModelIds).toEqual(["model-a", "model-b", "model-c"]);
    expect(zcodeProviderFileIssues(after)).toEqual([]);
    // A provider rule that an older sync left beside the manual rule is dropped.
    after.config.modelConfigRules.providerModelRules.push({ modelId: "model-a", config: {}, providerId: ZCODE_PROVIDER_ID });
    expect(zcodeProviderFileIssues(after).join("\n")).toContain("repeats a provider model rule");
    await writeFile(providerFile(), JSON.stringify(after), { mode: 0o600 });
    await syncT3GatewayModels({ home, env: {}, fetch: gateway({ data: [{ id: "model-a" }, { id: "model-b" }, { id: "model-c" }] }).fetchImpl });
    expect(zcodeProviderFileIssues(await readProvider())).toEqual([]);
  });

  test("ids in the file without a providerModelRules entry are not a model list: no entry is made while the gateway is down", async () => {
    await run();
    const cfg = await readProvider();
    cfg.config.modelConfigRules.providerModelRules = [];
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    const s = await settings();
    const old = { driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "glm-acp-agent", commandPath: "/x/zai" }, environment: [] };
    s.providerInstances[ID] = old;
    await writeFile(settingsPath, JSON.stringify(s));
    const items = await run({ fetch: gateway({}, 503).fetchImpl });
    expect(items[0]!.status).toBe("skipped");
    expect((await settings()).providerInstances[ID]).toEqual(old);
    // With a rule for the gateway provider the same file counts as a list.
    cfg.config.modelConfigRules.providerModelRules = [{ modelId: "model-a", config: {}, providerId: ZCODE_PROVIDER_ID }];
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    expect((await run({ fetch: gateway({}, 503).fetchImpl }))[0]!.status).toBe("updated");
  });

  test("an existing manualProviderModelRules stays", async () => {
    await run();
    const cfg = await readProvider();
    const manual = { modelId: "mine", config: MANUAL_CONFIG, providerId: "other" };
    cfg.config.modelConfigRules.manualProviderModelRules = [manual];
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    await run({ fetch: gateway({ data: [{ id: "model-a" }, { id: "model-c" }] }).fetchImpl });
    const after = await readProvider();
    expect(after.config.modelConfigRules.manualProviderModelRules).toEqual([manual]);
    expect(zcodeProviderFileIssues(after)).toEqual([]);
  });

  test("the legacy v2/config.json is never written: its key would go to a Z.AI quota host", async () => {
    await run({ fetch: gateway(MODELS).fetchImpl });
    const files: string[] = [];
    for (const e of await readdir(join(folder(), ".zcode"), { recursive: true, withFileTypes: true })) if (e.isFile()) files.push(join(e.parentPath, e.name).slice(folder().length + 1));
    expect(files).toEqual([join(".zcode", "v2", "provider_config.json")]);
    await expect(stat(join(folder(), ".zcode", "v2", "config.json"))).rejects.toThrow();
    // A pod does not write it either.
    await rm(folder(), { recursive: true, force: true });
    await run({ flavour: "pod", binaryDir: "/opt/agents" });
    await expect(stat(join(folder(), ".zcode", "v2", "config.json"))).rejects.toThrow();
  });

  test("the models are the gateway's list, in its order, with its limits; there is no built-in list", async () => {
    const gw = gateway(MODELS);
    await run({ fetch: gw.fetchImpl });
    expect(gw.calls).toEqual([{ url: `${URL}/models`, auth: `Bearer ${TOKEN}` }]);
    const cfg = await readProvider();
    expect(rule(cfg).config.personalModelIds).toEqual(["model-a", "model-b"]);
    expect(rule(cfg).config.modelOrder).toEqual(["model-a", "model-b"]);
    expect(cfg.config.modelConfigRules.providerModelRules).toEqual([
      { modelId: "model-a", config: { properties: { contextWindow: 200000 }, optionSpecs: { maxOutputTokens: { max: 8192 } } }, providerId: ZCODE_PROVIDER_ID },
      { modelId: "model-b", config: {}, providerId: ZCODE_PROVIDER_ID },
    ]);
    expect(cfg.config.defaultModelSelection).toEqual({ providerId: ZCODE_PROVIDER_ID, modelId: "model-a" });
  });

  test("a gateway that does not answer leaves a file that has models as it is and says so", async () => {
    await run({ fetch: gateway(MODELS).fetchImpl });
    const before = await readFile(providerFile(), "utf8");
    const items = await run({ fetch: gateway({}, 503).fetchImpl });
    expect(items[0]!.status).toBe("current");
    expect(items[0]!.detail).toContain("HTTP 503");
    expect(items[0]!.detail).not.toContain(TOKEN);
    expect(await readFile(providerFile(), "utf8")).toBe(before);
  });

  test("no model list and no models in the file: a new entry is not made, and nothing is written", async () => {
    for (const fetchImpl of [gateway({}, 503).fetchImpl, gateway({ data: [] }).fetchImpl, NO_FETCH]) {
      const items = await run({ fetch: fetchImpl });
      expect(items[0]!.status).toBe("skipped");
      expect(items[0]!.detail).toContain("no model list");
      expect(items[0]!.detail).not.toContain(TOKEN);
    }
    await expect(stat(folder())).rejects.toThrow();
    expect((await settings()).providerInstances[ID]).toBeUndefined();
  });

  test("the gateway is down: an entry of the earlier glm-acp-agent form stays as it is (the bridge would fall back to a vendor default model)", async () => {
    const s = await settings();
    const old = { driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "glm-acp-agent", commandPath: "/x/zai" }, environment: [{ name: "ACP_GLM_BASE_URL", value: URL, sensitive: false }] };
    s.providerInstances[ID] = old;
    await writeFile(settingsPath, JSON.stringify(s));
    for (const extra of [{}, { onlyMissing: true }]) {
      const items = await run({ fetch: gateway({}, 503).fetchImpl, ...extra });
      expect(items[0]!.status).toBe("skipped");
      expect((await settings()).providerInstances[ID]).toEqual(old);
    }
    await expect(stat(folder())).rejects.toThrow();
    // The gateway answers: the entry is moved.
    expect((await run()).map((i) => i.status)).toEqual(["updated"]);
    expect((await settings()).providerInstances[ID].config.agentId).toBeUndefined();
  });

  describe("the pool entry of the earlier glm-acp-agent form (live finding, 6 Dec 2026)", () => {
    const POOL_APP: GatewayApp = { name: "agents-zai", provider: "zai", style: "anthropic", target: { kind: "pool" }, state: "active" };
    const POOL_URL = `${ROOT}/agents-zai`;
    const legacy = () => ({
      driver: "acpRegistry",
      enabled: true,
      config: { source: "registry", agentId: "glm-acp-agent", commandPath: "/x/zai" },
      environment: [
        { name: "ACP_GLM_BASE_URL", value: POOL_URL, sensitive: false },
        { name: "ACP_GLM_MODEL", value: "model-a", sensitive: false },
      ],
    });
    const seed = async (entry: unknown) => {
      const s = await settings();
      s.providerInstances[ID] = entry;
      await writeFile(settingsPath, JSON.stringify(s));
    };
    const podRun = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) => run({ apps: [POOL_APP], flavour: "pod", binaryDir: "/opt/agents", tokenFor: async () => TOKEN, ...extra });
    const envOf = async () => Object.fromEntries(((await settings()).providerInstances[ID].environment as { name: string; value: string }[]).map((e) => [e.name, e.value]));

    test("is migrated: ACP_GLM_* and agentId go, the ZCode keys come, the URL keeps the app name as its last segment", async () => {
      await seed(legacy());
      expect((await podRun()).map((i) => i.status)).toEqual(["updated"]);
      const entry = (await settings()).providerInstances[ID];
      expect(entry.config.agentId).toBeUndefined();
      expect(entry.config.source).toBe("local");
      const env = await envOf();
      expect(Object.keys(env).sort()).toEqual(["ZCODE_ENDPOINT_ORIGIN", "ZCODE_GATEWAY_URL", "ZCODE_HOME", "ZCODE_PROVIDER"]);
      expect(env.ZCODE_GATEWAY_URL).toBe(POOL_URL);
      expect(rule(await readProvider()).config.api).toMatchObject({ type: ZCODE_API_TYPE, baseUrl: POOL_URL });
    });

    test("a modern entry is unchanged by a second run; a pinned entry of another account is not touched", async () => {
      const dyn: GatewayApp = { name: "t3-zai-dynacom-openai", provider: "zai", style: "openai", target: { kind: "pin", identity: "dynacom" }, state: "active" };
      const own = { driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: "/x/own" }, environment: [{ name: "ACP_GLM_BASE_URL", value: `${ROOT}/t3-zai-dynacom-openai`, sensitive: false }] };
      const s = await settings();
      s.providerInstances["t3-zai-dynacom-acp"] = own;
      await writeFile(settingsPath, JSON.stringify(s));
      await podRun({ apps: [POOL_APP, dyn] });
      const first = JSON.stringify((await settings()).providerInstances[ID]);
      const items = await podRun({ apps: [POOL_APP, dyn] });
      expect(items.map((i) => i.status)).toEqual(["current"]);
      expect(JSON.stringify((await settings()).providerInstances[ID])).toBe(first);
      expect((await settings()).providerInstances["t3-zai-dynacom-acp"]).toEqual(own);
    });

    test("the pool never gets ZCODE_GATEWAY_URL of an OpenAI-style app: the entry stays and the run fails loudly", async () => {
      await seed(legacy());
      const items = await podRun({ apps: [{ ...POOL_APP, style: "openai" }] });
      expect(items[0]!.status).toBe("failed");
      expect(items[0]!.detail).toContain("not migrated");
      expect((await settings()).providerInstances[ID]).toEqual(legacy());
    });

    test("no token: the legacy entry is a failure, not a silent skip", async () => {
      await seed(legacy());
      const items = await podRun({ tokenFor: async () => undefined });
      expect(items[0]!.status).toBe("failed");
      expect(items[0]!.detail).toContain("no gateway token");
      expect((await settings()).providerInstances[ID]).toEqual(legacy());
    });
  });

  test("a second run changes nothing; a rotated token changes the provider file only", async () => {
    const gw = gateway(MODELS);
    await run({ fetch: gw.fetchImpl });
    const entry = JSON.stringify((await settings()).providerInstances[ID]);
    expect((await run({ fetch: gw.fetchImpl })).map((i) => i.status)).toEqual(["current"]);
    await writeFile(secrets, `AIS_GATEWAY_APP_T3_ZAI_POOL_TOKEN=${ROTATED}\n`);
    expect((await run({ fetch: gw.fetchImpl })).map((i) => i.status)).toEqual(["updated"]);
    expect(rule(await readProvider()).config.access.apiKey).toBe(ROTATED);
    expect(JSON.stringify((await settings()).providerInstances[ID])).toBe(entry);
    expect((await stat(providerFile())).mode & 0o777).toBe(0o600);
  });

  test("a check run writes nothing", async () => {
    const items = await run({ check: true, fetch: gateway(MODELS).fetchImpl });
    expect(items[0]!.status).toBe("created");
    await expect(stat(folder())).rejects.toThrow();
    expect(Object.keys((await settings()).providerInstances)).toEqual(["t3-zcode-org-acp"]);
  });

  test("keys and rules of the file that AIS does not own stay", async () => {
    await run({ fetch: gateway(MODELS).fetchImpl });
    const cfg = await readProvider();
    cfg.config.providerConfigRules.providerRules.push({ providerId: "other", providerName: "Other", config: { group: "standard-personal", personalModelIds: ["x"] } });
    rule(cfg).config.api.headers = { "x-note": "kept" };
    cfg.extra = { kept: true };
    await writeFile(providerFile(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    await run({ fetch: gateway(MODELS).fetchImpl });
    const after = await readProvider();
    expect(after.extra).toEqual({ kept: true });
    expect(after.config.providerConfigRules.providerRules.find((r: any) => r.providerId === "other")).toBeDefined();
    expect(rule(after).config.api.headers).toEqual({ "x-note": "kept" });
  });

  test("a provider file that is not JSON is left as it is and the entry is not changed", async () => {
    await mkdir(join(folder(), ".zcode", "v2"), { recursive: true });
    await writeFile(providerFile(), "{ not json", { mode: 0o600 });
    const items = await run();
    expect(items[0]!.status).toBe("failed");
    expect(items[0]!.detail).toContain("not valid JSON");
    expect(await readFile(providerFile(), "utf8")).toBe("{ not json");
    expect((await settings()).providerInstances[ID]).toBeUndefined();
  });

  test("an own instance of the user (t3-zcode-*) is not touched", async () => {
    const before = JSON.stringify((await settings()).providerInstances["t3-zcode-org-acp"]);
    await run();
    expect(JSON.stringify((await settings()).providerInstances["t3-zcode-org-acp"])).toBe(before);
  });
});

describe("host launcher", () => {
  test("it names the provider file and starts the ZCode ACP server by its absolute path; mode 0755", async () => {
    await run();
    const path = join(folder(), "zcode-launch");
    const text = await readFile(path, "utf8");
    expect(text).toContain(`export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE='${providerFile()}'`);
    expect(text).toContain(`exec '${ACP}' server "$@"`);
    expect(text).not.toMatch(/exec zcode-acp/);
    expect(text).not.toContain(TOKEN);
    expect((await stat(path)).mode & 0o777).toBe(0o755);
  });

  test("it pins the provider, drops proxy variables and shortens a long TMPDIR (the ZCode backend socket path must stay under 62 characters)", async () => {
    await run();
    const path = join(folder(), "zcode-launch");
    const text = await readFile(path, "utf8");
    expect(text).toContain("export ZCODE_PROVIDER=ais-gateway");
    expect(text).toContain("unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy");
    // Run it with a stub server that prints what it sees.
    await writeFile(ACP, '#!/bin/sh\necho "$TMPDIR|$ZCODE_PROVIDER|${HTTPS_PROXY:-none}|$1"\n', { mode: 0o755 });
    const out = async (env: Record<string, string>) => {
      const p = Bun.spawn(["/bin/sh", path], { env: { PATH: "/usr/bin:/bin", ...env }, stdout: "pipe", stderr: "pipe" });
      return (await new Response(p.stdout).text()).trim();
    };
    const long = `/var/folders/${"x".repeat(60)}/T`;
    expect(await out({ TMPDIR: long, HTTPS_PROXY: "http://p.example:1" })).toBe("/tmp|ais-gateway|none|server");
    expect(await out({ TMPDIR: long, XDG_RUNTIME_DIR: "/tmp", HTTPS_PROXY: "http://p.example:1" })).toBe("/tmp|ais-gateway|none|server");
    expect(await out({ TMPDIR: "/tmp" })).toBe("/tmp|ais-gateway|none|server");
  });

  test("the managed zcode is named as ZCODE_BIN, so the ACP server finds it with the PATH that T3 gives", async () => {
    const zcode = join(home, ".ais", "npm", "bin", "zcode");
    await writeFile(zcode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await run({ env: { PATH: "/usr/bin:/bin" } });
    const text = await readFile(join(folder(), "zcode-launch"), "utf8");
    expect(text).toContain(`export ZCODE_BIN='${zcode}'`);
    expect(text.indexOf("export ZCODE_BIN")).toBeLessThan(text.indexOf("exec "));
    // Run it with a stub server: the server sees the variable.
    await writeFile(ACP, '#!/bin/sh\necho "$ZCODE_BIN"\n', { mode: 0o755 });
    const p = Bun.spawn(["/bin/sh", join(folder(), "zcode-launch")], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe(zcode);
  });

  test("the ZCODE_BIN path is quoted safely for the shell", async () => {
    const { zcodeLauncherText } = await import("../../src/t3/instances/zcode.ts");
    const text = zcodeLauncherText("/f", "/a/zcode-acp", "/odd dir/it's/zcode");
    expect(text).toContain(`export ZCODE_BIN='/odd dir/it'\\''s/zcode'`);
    expect(zcodeLauncherText("/f", "/a/zcode-acp")).not.toContain("ZCODE_BIN");
  });

  test("no zcode is found: the launcher has no ZCODE_BIN and the server keeps its own lookup", async () => {
    await run({ env: { PATH: "/usr/bin:/bin" } });
    expect(await readFile(join(folder(), "zcode-launch"), "utf8")).not.toContain("ZCODE_BIN");
  });

  test("zcode-acp is not installed: the migration is skipped with a reason, and a working entry stays", async () => {
    await rm(ACP);
    // PATH holds a folder with no zcode-acp.
    const items = await run({ env: { PATH: join(home, "nowhere") } });
    expect(items[0]!.status).toBe("skipped");
    expect(items[0]!.detail).toContain("zcode-acp is not installed");
    await expect(stat(folder())).rejects.toThrow();
    const s = await settings();
    const old = { driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "glm-acp-agent", commandPath: "/x/zai" }, environment: [] };
    s.providerInstances[ID] = old;
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run({ env: { PATH: join(home, "nowhere") } }))[0]!.status).toBe("skipped");
    expect((await settings()).providerInstances[ID]).toEqual(old);
  });

  test("zcode-acp is found on PATH when it is not in the managed npm folder", async () => {
    await rm(ACP);
    const bin = join(home, "pathbin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "zcode-acp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect((await run({ env: { PATH: `${join(home, "nowhere")}:${bin}` } }))[0]!.status).toBe("created");
    expect(await readFile(join(folder(), "zcode-launch"), "utf8")).toContain(`exec '${join(bin, "zcode-acp")}' server`);
  });

  test("the relay launcher of `ais gateway t3-acp` for it stays as commandPath; the relay launcher of another original does not", async () => {
    await run();
    const launcher = join(folder(), "zcode-launch");
    const { launchers } = acpRelayPaths({ home, env: {} });
    const relayed = zcodeLauncherPath(launchers, launcher);
    await mkdir(launchers, { recursive: true });
    await writeFile(relayed, zcodeLauncherSource(join(home, ".local", "bin", "ais"), launcher));
    await chmod(relayed, 0o755);
    const s = await settings();
    s.providerInstances[ID].config.commandPath = relayed;
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run()).map((i) => i.status)).toEqual(["current"]);
    expect((await settings()).providerInstances[ID].config.commandPath).toBe(relayed);
    // A relay launcher that records another original is replaced by the launcher of this folder.
    const other = zcodeLauncherPath(launchers, "/elsewhere/zcode-launch");
    await writeFile(other, zcodeLauncherSource(join(home, ".local", "bin", "ais"), "/elsewhere/zcode-launch"));
    s.providerInstances[ID].config.commandPath = other;
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run()).map((i) => i.status)).toEqual(["updated"]);
    expect((await settings()).providerInstances[ID].config.commandPath).toBe(launcher);
  });

  test("the relay reads the launcher: `ais gateway t3-acp` finds the provider file in it", async () => {
    await run();
    const { zcodeConfigPathFromCommand } = await import("../../src/identities/t3-gateway-models.ts");
    expect(await zcodeConfigPathFromCommand(join(folder(), "zcode-launch"), home)).toBe(providerFile());
  });
});

describe("pod", () => {
  test("commandPath is the agent shim `zcode`, no launcher file, no secret in the entry", async () => {
    await writeFile(join(home, ".ais", "npm", "bin", "zcode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await run({ flavour: "pod", binaryDir: "/opt/agents" });
    const entry = (await settings()).providerInstances[ID];
    expect(entry.config).toMatchObject({ source: "local", commandPath: "/opt/agents/zcode", commandArgs: [] });
    await expect(stat(join(folder(), "zcode-launch"))).rejects.toThrow();
    expect(JSON.stringify(entry)).not.toContain(TOKEN);
    // The pod keeps the `zcode` of its image: even with a managed zcode on the disk, no ZCODE_BIN and no other commandPath is written.
    expect(JSON.stringify(entry)).not.toContain("ZCODE_BIN");
    expect(rule(await readProvider()).config.api.type).toBe("anthropic-messages");
  });

  test("a pod instance of the earlier form (glm-acp-agent) is replaced, also with only-missing; a ZCode instance is not touched then", async () => {
    const s = await settings();
    s.providerInstances[ID] = { driver: "acpRegistry", displayName: "Mine", enabled: false, config: { source: "registry", agentId: "glm-acp-agent", commandPath: "/opt/agents/zai" }, environment: [{ name: "ACP_GLM_BASE_URL", value: URL, sensitive: false }, { name: "ACP_GLM_SESSION_DIR", value: "/x/sessions", sensitive: false }] };
    await writeFile(settingsPath, JSON.stringify(s));
    const items = await run({ flavour: "pod", binaryDir: "/opt/agents", onlyMissing: true });
    expect(items[0]!.status).toBe("updated");
    const entry = (await settings()).providerInstances[ID];
    expect(entry).toMatchObject({ displayName: "Mine", enabled: false, config: { source: "local", commandPath: "/opt/agents/zcode", commandArgs: [] } });
    expect(entry.config.agentId).toBeUndefined();
    expect(entry.environment.map((e: { name: string }) => e.name)).toEqual(["ZCODE_HOME", "ZCODE_GATEWAY_URL", "ZCODE_ENDPOINT_ORIGIN", "ZCODE_PROVIDER"]);
    // Now it is the new form: only-missing leaves it alone.
    const text = await readFile(settingsPath, "utf8");
    expect((await run({ flavour: "pod", binaryDir: "/opt/agents", onlyMissing: true })).map((i) => i.status)).toEqual(["current"]);
    expect(await readFile(settingsPath, "utf8")).toBe(text);
  });
});

describe("model list sync and audit", () => {
  test("`ais gateway t3-models` finds the provider file from ZCODE_HOME when the command is a shim that names no file", async () => {
    await run({ flavour: "pod", binaryDir: "/opt/agents", fetch: gateway({ data: [{ id: "model-a" }] }).fetchImpl });
    expect(rule(await readProvider()).config.personalModelIds).toEqual(["model-a"]);
    const results = await syncT3GatewayModels({ home, env: {}, fetch: gateway(MODELS).fetchImpl });
    expect(results.filter((r) => r.file === providerFile()).map((r) => r.status)).toEqual(["updated"]);
    expect(rule(await readProvider()).config.personalModelIds).toEqual(["model-a", "model-b"]);
    // The two writers agree: the next sync run leaves the file as the model sync wrote it.
    const text = await readFile(providerFile(), "utf8");
    expect((await run({ flavour: "pod", binaryDir: "/opt/agents", fetch: gateway(MODELS).fetchImpl })).map((i) => i.status)).toEqual(["current"]);
    expect(await readFile(providerFile(), "utf8")).toBe(text);
    expect(zcodeProviderFileIssues(JSON.parse(text))).toEqual([]);
  });

  test("a user-made instance (t3-zcode-own-acp) with a vendor rule is not called and not rewritten", async () => {
    const own = join(home, "own");
    await mkdir(join(own, "v2"), { recursive: true });
    const file = join(own, "v2", "provider_config.json");
    const vendor = JSON.stringify({ schemaVersion: 1, config: { providerConfigRules: { providerRules: [{ providerId: "vendor", config: { api: { type: "anthropic-messages", baseUrl: "https://vendor.example/api/anthropic" }, access: { type: "api-key", apiKey: "vendor-key-SYNTHETIC_FIXTURE" }, personalModelIds: ["old"] } }, { providerId: ZCODE_PROVIDER_ID, config: { api: { type: "anthropic-messages", baseUrl: "https://vendor.example/other" }, access: { type: "api-key", apiKey: "vendor-key-SYNTHETIC_FIXTURE" }, personalModelIds: ["old"] } }] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] } } }, null, 2) + "\n";
    await writeFile(file, vendor, { mode: 0o600 });
    const launcher = join(own, "launch");
    await writeFile(launcher, `#!/bin/sh\nexport ZCODE_PERSONAL_PROVIDER_CONFIG_FILE='${file}'\nexec zcode-acp server\n`, { mode: 0o755 });
    const s = await settings();
    s.providerInstances["t3-zcode-own-acp"] = { driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: launcher }, environment: [{ name: "ZCODE_HOME", value: join(own), sensitive: false }, { name: "ZCODE_GATEWAY_URL", value: URL, sensitive: false }] };
    await writeFile(settingsPath, JSON.stringify(s));
    const gw = gateway(MODELS);
    const results = await syncT3GatewayModels({ home, env: { AIS_GATEWAY_PROXY_URL: ROOT }, fetch: gw.fetchImpl });
    expect(results.filter((r) => r.file === file)).toEqual([]);
    expect(gw.calls.some((c) => c.url.includes("vendor.example"))).toBe(false);
    expect(await readFile(file, "utf8")).toBe(vendor);
  });

  test("a managed instance: only the rule ais-gateway on the gateway origin is called", async () => {
    await run();
    const cfg = await readProvider();
    cfg.config.providerConfigRules.providerRules.push({ providerId: "vendor", config: { api: { type: "anthropic-messages", baseUrl: "https://vendor.example/api" }, access: { type: "api-key", apiKey: "vendor-key-SYNTHETIC_FIXTURE" }, personalModelIds: ["keep"] } });
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    const gw = gateway({ data: [{ id: "model-z" }] });
    await syncT3GatewayModels({ home, env: {}, fetch: gw.fetchImpl });
    expect(gw.calls).toEqual([{ url: `${URL}/models`, auth: `Bearer ${TOKEN}` }]);
    const after = await readProvider();
    expect(rule(after).config.personalModelIds).toEqual(["model-z"]);
    expect(after.config.providerConfigRules.providerRules.find((r: any) => r.providerId === "vendor").config.personalModelIds).toEqual(["keep"]);
    // The base URL of the gateway rule moves to another host: nothing is called.
    rule(after).config.api.baseUrl = "https://vendor.example/api/anthropic";
    await writeFile(providerFile(), JSON.stringify(after), { mode: 0o600 });
    const gw2 = gateway(MODELS);
    await syncT3GatewayModels({ home, env: {}, fetch: gw2.fetchImpl });
    expect(gw2.calls).toEqual([]);
  });

  test("a launcher whose quoted provider file path has a space is read whole", async () => {
    const { zcodeConfigPathFromLauncher } = await import("../../src/identities/t3-gateway-models.ts");
    const spaced = "/home/example/my folder/o'brien/.zcode/v2/provider_config.json";
    const single = `export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE='${spaced.replace(/'/g, `'\\''`)}'\n`;
    expect(zcodeConfigPathFromLauncher(single, "/h")).toBe(spaced);
    expect(zcodeConfigPathFromLauncher('export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE="/home/example/my folder/p.json"\n', "/h")).toBe("/home/example/my folder/p.json");
    expect(zcodeConfigPathFromLauncher('export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE="$HOME/my folder/p.json"\n', "/h")).toBe("/h/my folder/p.json");
    expect(zcodeConfigPathFromLauncher("export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=/plain/p.json\n", "/h")).toBe("/plain/p.json");
  });

  test("the audit passes for the entry and fails when the provider file names another host or a foreign key", async () => {
    await run();
    const audit = () => auditT3Instances({ apps: [ZAI], gatewayRoot: ROOT, home, env: {}, secretsPath: secrets });
    expect((await audit())[0]).toMatchObject({ id: ID, verdict: "pass", host: "gw.example", tokenSource: "gateway app t3-zai-pool" });
    const cfg = await readProvider();
    rule(cfg).config.api.baseUrl = "https://vendor.example/api/anthropic";
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    const [bad] = await audit();
    expect(bad!.verdict).toBe("fail");
    expect(bad!.reason).toContain("vendor.example");
    rule(cfg).config.api.baseUrl = URL;
    rule(cfg).config.access.apiKey = "vendor-key-SYNTHETIC_FIXTURE";
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    expect((await audit())[0]!.reason).toContain("a key without the gateway prefix");
  });

  test("the audit fails when .zcode/v2/config.json exists, when ZCODE_ENDPOINT_ORIGIN is missing, and when the CLI would reject the file", async () => {
    await run();
    const audit = () => auditT3Instances({ apps: [ZAI], gatewayRoot: ROOT, home, env: {}, secretsPath: secrets });
    await writeFile(join(folder(), ".zcode", "v2", "config.json"), "{}", { mode: 0o600 });
    expect((await audit())[0]).toMatchObject({ verdict: "fail" });
    expect((await audit())[0]!.reason).toContain("v2/config.json");
    await rm(join(folder(), ".zcode", "v2", "config.json"));
    expect((await audit())[0]!.verdict).toBe("pass");
    const s = await settings();
    s.providerInstances[ID].environment = s.providerInstances[ID].environment.filter((e: { name: string }) => e.name !== "ZCODE_ENDPOINT_ORIGIN");
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await audit())[0]!.reason).toContain("ZCODE_ENDPOINT_ORIGIN is not set");
    await run();
    const cfg = await readProvider();
    delete cfg.config.modelConfigRules.manualProviderModelRules;
    await writeFile(providerFile(), JSON.stringify(cfg), { mode: 0o600 });
    const [row] = await audit();
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("rejected by the CLI");
  });
});

describe("zcodeProviderFileText", () => {
  test("is idempotent and keeps the lists of the file when no model list is given", () => {
    const first = zcodeProviderFileText(undefined, URL, TOKEN, [{ id: "model-a", input: [], reasoning: false, alwaysThinking: false, dynamicTools: false }]);
    expect(zcodeProviderFileText(first, URL, TOKEN, undefined)).toBe(first);
    expect(zcodeProviderFileText(first, URL, TOKEN, [{ id: "model-a", input: [], reasoning: false, alwaysThinking: false, dynamicTools: false }])).toBe(first);
  });
  test("a file that is not an object is refused", () => {
    expect(() => zcodeProviderFileText("[]", URL, TOKEN, undefined)).toThrow(/not a JSON object/);
  });
});
