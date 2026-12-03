import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { SUBQ_MODELS, subqOpencodeText } from "../../src/t3/instances/subq.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = "openai"): GatewayApp => ({ name, provider, target, state, style });
const pool = { kind: "pool" } as const;
const pin = (identity: string) => ({ kind: "pin", identity }) as const;
const SUBQ_APPS: GatewayApp[] = [app("agents-subq", "subq", pool), app("t3-subq-dynacom", "subq", pin("dynacom"))];
const ROOT = "https://gw.example.test/gateway";
const TOKEN = ["aisg", "subqtoken1"].join("_");

describe("plan: SubQ", () => {
  test("a pin app gives t3-subq-<identity> and a pool app gives t3-subq-pool, both on the opencode-subq kind", () => {
    const plan = planT3Instances(SUBQ_APPS);
    expect(plan.map((p) => [p.id, p.kind, p.app, p.who])).toEqual([
      ["t3-subq-dynacom", "opencode-subq", "t3-subq-dynacom", "dynacom"],
      ["t3-subq-pool", "opencode-subq", "agents-subq", "pool"],
    ]);
  });
  test("ids map both ways and the ids are managed", () => {
    expect(instanceIdsFor("subq", "dynacom")).toEqual(["t3-subq-dynacom"]);
    expect(instanceIdsFor("subq", "pool")).toEqual(["t3-subq-pool"]);
    expect(instanceIdsForApp(SUBQ_APPS[0]!)).toEqual(["t3-subq-pool"]);
    expect(parseInstanceId("t3-subq-dynacom")).toEqual({ provider: "subq", who: "dynacom" });
    expect(parseInstanceId("t3-subq-pool")).toEqual({ provider: "subq", who: "pool" });
    expect(isManagedInstanceId("t3-subq-dynacom")).toBe(true);
    expect(isManagedInstanceId("t3-subq-dynacom-usage")).toBe(false);
  });
  test("a revoked app, a foreign pool name and a pin named pool give no instance", () => {
    expect(planT3Instances([app("t3-subq-gone", "subq", pin("gone"), "revoked"), app("service-subq", "subq", pool), app("t3-subq-pool-pin", "subq", pin("pool"))])).toEqual([]);
  });
});

describe("sync: SubQ", () => {
  let home: string;
  let tokenFile: string;
  const settingsPath = () => join(home, ".t3", "userdata", "settings.json");
  const settings = async () => JSON.parse(await readFile(settingsPath(), "utf8"));
  const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) => syncT3Instances({ apps: SUBQ_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT, now: () => 1_700_000_000_000, ...extra });
  const folder = (id: string) => join(home, ".t3", "gateway", id);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "t3-subq-"));
    tokenFile = join(home, "app-tokens");
    await writeFile(tokenFile, `AIS_GATEWAY_APP_AGENTS_SUBQ_TOKEN=${TOKEN}\nAIS_GATEWAY_APP_T3_SUBQ_DYNACOM_TOKEN=${TOKEN}\n`);
    await mkdir(join(home, ".t3", "userdata"), { recursive: true });
    await writeFile(settingsPath(), `${JSON.stringify({ providerInstances: { "my-own": { driver: "codex", enabled: true } } })}\n`, { mode: 0o600 });
  });
  afterEach(() => rm(home, { recursive: true, force: true }));

  test("host: the instance is a local OpenCode ACP entry without agentId, named <Identity> (SubQ) and the pool starred", async () => {
    const items = await run();
    expect(items.filter((i) => i.status === "failed" || i.status === "skipped")).toEqual([]);
    const s = await settings();
    expect(s.providerInstances["my-own"]).toBeDefined();
    const dynacom = s.providerInstances["t3-subq-dynacom"];
    expect(dynacom).toMatchObject({ driver: "acpRegistry", displayName: "Dynacom (SubQ)", enabled: true, config: { source: "local", commandPath: join(home, ".local", "bin", "opencode"), commandArgs: ["acp"] } });
    expect(dynacom.config.agentId).toBeUndefined();
    expect(dynacom.environment).toEqual([
      { name: "OPENCODE_CONFIG_DIR", value: folder("t3-subq-dynacom"), sensitive: false },
      { name: "XDG_DATA_HOME", value: join(folder("t3-subq-dynacom"), "data"), sensitive: false },
    ]);
    expect(s.providerInstances["t3-subq-pool"].displayName).toBe("★ Pool (SubQ)");
    expect(s.providerInstances["t3-subq-pool"].config.agentId).toBeUndefined();
    // No usage twin and no OpenCode Go login: SubQ publishes no limits.
    expect(s.providerInstances["t3-subq-dynacom-usage"]).toBeUndefined();
    // The settings file never holds the token.
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });

  test("the folder opencode.json targets the gateway app URL, lists the SubQ models and never sets a temperature", async () => {
    await run();
    const text = await readFile(join(folder("t3-subq-dynacom"), "opencode.json"), "utf8");
    expect(text).not.toContain(TOKEN);
    const cfg = JSON.parse(text);
    const p = cfg.provider.subq;
    expect(p.npm).toBe("@ai-sdk/openai-compatible");
    expect(p.options.baseURL).toBe(`${ROOT}/t3-subq-dynacom`);
    expect(p.options.apiKey).toBe("{file:token}");
    expect(Object.keys(p.models)).toEqual(["subq-savant-1.4", "subq-savant-latest", "subq-snap-1.2", "subq-snap-latest"]);
    for (const m of SUBQ_MODELS) expect(p.models[m.id]).toEqual({ name: m.name, temperature: false });
    expect(cfg.model).toBe("subq/subq-savant-latest");
    expect(cfg.enabled_providers).toEqual(["subq"]);
    const pool = JSON.parse(await readFile(join(folder("t3-subq-pool"), "opencode.json"), "utf8"));
    expect(pool.provider.subq.options.baseURL).toBe(`${ROOT}/agents-subq`);
    expect(pool.enabled_providers).toEqual(["subq"]);
    // The token sits in a 0600 file of the instance folder, read through {file:token}.
    expect((await readFile(join(folder("t3-subq-dynacom"), "token"), "utf8")).trim()).toBe(TOKEN);
    expect((await stat(join(folder("t3-subq-dynacom"), "token"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(folder("t3-subq-dynacom"), "opencode.json"))).mode & 0o777).toBe(0o600);
  });

  test("pod: the same entry with pod binaries, a token from the instance-token route, and nothing in settings", async () => {
    const asked: string[] = [];
    const tokenFor = async (name: string) => (asked.push(name), TOKEN);
    const items = await run({ flavour: "pod", binaryDir: "/opt/agents", tokenFor });
    expect(items.filter((i) => i.status === "failed" || i.status === "skipped")).toEqual([]);
    expect(asked.sort()).toEqual(["agents-subq", "t3-subq-dynacom"]);
    const s = await settings();
    expect(s.providerInstances["t3-subq-pool"]).toMatchObject({ driver: "acpRegistry", displayName: "★ Pool (SubQ)", config: { source: "local", commandPath: "/opt/agents/opencode", commandArgs: ["acp"] } });
    expect(s.providerInstances["t3-subq-pool"].config.agentId).toBeUndefined();
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(JSON.parse(await readFile(join(folder("t3-subq-pool"), "opencode.json"), "utf8")).provider.subq.options.baseURL).toBe(`${ROOT}/agents-subq`);
    // No usage twin in a pod either.
    expect(Object.keys(s.providerInstances).filter((id) => id.endsWith("-usage"))).toEqual([]);
  });

  test("a second run changes nothing, and a user key of opencode.json stays", async () => {
    await run();
    const path = join(folder("t3-subq-dynacom"), "opencode.json");
    const cfg = JSON.parse(await readFile(path, "utf8"));
    cfg.theme = "mine";
    await writeFile(path, `${JSON.stringify(cfg)}\n`);
    expect((await run()).filter((i) => i.id.startsWith("t3-subq-") && i.status !== "current").map((i) => i.id)).toEqual(["t3-subq-dynacom"]);
    expect(JSON.parse(await readFile(path, "utf8")).theme).toBe("mine");
    expect((await run()).every((i) => i.status === "current")).toBe(true);
  });

  test("upgrades an existing v0.5.181 opencode.json without enabled_providers on disk", async () => {
    await run();
    const path = join(folder("t3-subq-pool"), "opencode.json");
    const cfg = JSON.parse(await readFile(path, "utf8"));
    delete cfg.enabled_providers;
    cfg.theme = "legacy";
    await writeFile(path, `${JSON.stringify(cfg, null, 2)}\n`);
    const items = await run();
    expect(items.find((i) => i.id === "t3-subq-pool")?.status).toBe("updated");
    const updated = JSON.parse(await readFile(path, "utf8"));
    expect(updated.enabled_providers).toEqual(["subq"]);
    expect(updated.theme).toBe("legacy");
  });

  test("a rotated token is written again and a missing token skips the instance", async () => {
    await run();
    const rotated = ["aisg", "subqrotated"].join("_");
    await writeFile(tokenFile, `AIS_GATEWAY_APP_AGENTS_SUBQ_TOKEN=${rotated}\n`);
    const items = await run();
    expect(items.find((i) => i.id === "t3-subq-pool")?.status).toBe("updated");
    expect((await readFile(join(folder("t3-subq-pool"), "token"), "utf8")).trim()).toBe(rotated);
    expect(items.find((i) => i.id === "t3-subq-dynacom")).toMatchObject({ status: "skipped", detail: "no gateway token for app t3-subq-dynacom" });
  });

  test("a removed app removes its instance, and an invalid opencode.json fails only that instance", async () => {
    await run();
    const items = await run({ apps: [app("agents-subq", "subq", pool)] });
    expect(items.find((i) => i.id === "t3-subq-dynacom")?.status).toBe("removed");
    expect((await settings()).providerInstances["t3-subq-dynacom"]).toBeUndefined();
    await writeFile(join(folder("t3-subq-pool"), "opencode.json"), "{not json");
    const failed = await run({ apps: [app("agents-subq", "subq", pool)] });
    expect(failed.find((i) => i.id === "t3-subq-pool")).toMatchObject({ status: "failed" });
    expect(await readFile(join(folder("t3-subq-pool"), "opencode.json"), "utf8")).toBe("{not json");
  });

  test("check writes nothing", async () => {
    const items = await run({ check: true });
    expect(items.filter((i) => i.id.startsWith("t3-subq-")).every((i) => i.status === "created")).toBe(true);
    await expect(stat(folder("t3-subq-pool"))).rejects.toThrow();
  });

  test("upgrades an existing registry SubQ entry to source local and drops agentId (including under onlyMissing)", async () => {
    for (const extra of [{}, { onlyMissing: true }]) {
      const legacy = {
        providerInstances: {
          "t3-subq-pool": {
            driver: "acpRegistry",
            displayName: "★ Pool (SubQ)",
            enabled: true,
            config: { source: "registry", agentId: "opencode", commandPath: "/old/opencode", keepMe: true },
            environment: [],
          },
          "t3-opencode-pool": {
            driver: "acpRegistry",
            displayName: "★ Pool (OpenCode Go) chat",
            enabled: true,
            config: { source: "registry", agentId: "opencode", commandPath: "/opt/agents/opencode" },
            environment: [],
          },
        },
      };
      await writeFile(settingsPath(), `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
      const items = await run({ apps: [app("agents-subq", "subq", pool)], flavour: "pod", binaryDir: "/opt/agents", tokenFor: async () => TOKEN, ...extra });
      expect(items.find((i) => i.id === "t3-subq-pool")?.status).toBe("updated");
      const s = await settings();
      const subq = s.providerInstances["t3-subq-pool"];
      expect(subq.config).toEqual({ source: "local", commandPath: "/opt/agents/opencode", commandArgs: ["acp"], keepMe: true });
      expect(subq.config.agentId).toBeUndefined();
    }
  });

  test("the audit passes a synced instance and fails a vendor host or legacy registry agentId", async () => {
    await run();
    const rows = await auditT3Instances({ apps: SUBQ_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(rows.map((r) => [r.id, r.verdict])).toEqual([["t3-subq-dynacom", "pass"], ["t3-subq-pool", "pass"]]);
    const s = await settings();
    s.providerInstances["t3-subq-dynacom"].config = { source: "registry", agentId: "opencode", commandPath: join(home, ".local", "bin", "opencode") };
    await writeFile(settingsPath(), `${JSON.stringify(s)}\n`, { mode: 0o600 });
    const legacy = await auditT3Instances({ apps: SUBQ_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(legacy.find((r) => r.id === "t3-subq-dynacom")?.verdict).toBe("fail");
    expect(legacy.find((r) => r.id === "t3-subq-dynacom")?.reason).toContain("config.source must be local");
    expect(legacy.find((r) => r.id === "t3-subq-dynacom")?.reason).toContain("config.agentId must be absent");
    const path = join(folder("t3-subq-pool"), "opencode.json");
    await writeFile(path, (await readFile(path, "utf8")).replace(`${ROOT}/agents-subq`, "https://vendor.example.invalid/v1"));
    const bad = await auditT3Instances({ apps: SUBQ_APPS, home, env: {}, secretsPath: tokenFile, gatewayRoot: ROOT });
    expect(bad.find((r) => r.id === "t3-subq-pool")?.verdict).toBe("fail");
  });
});

describe("subqOpencodeText", () => {
  test("fresh opencode.json restricts enabled_providers to subq only", () => {
    const cfg = JSON.parse(subqOpencodeText(undefined, `${ROOT}/a`));
    expect(cfg.enabled_providers).toEqual(["subq"]);
    expect(cfg.model).toBe("subq/subq-savant-latest");
    expect(cfg.provider.subq.options.baseURL).toBe(`${ROOT}/a`);
  });

  test("upgrades an existing v0.5.181 opencode.json without enabled_providers and keeps user keys", () => {
    const v05181 = JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      permission: { "*": "allow", external_directory: "allow" },
      theme: "mine",
      provider: {
        subq: {
          npm: "@ai-sdk/openai-compatible",
          name: "SubQ (gateway)",
          options: { baseURL: `${ROOT}/agents-subq`, apiKey: "{file:token}" },
          models: { "subq-savant-latest": { name: "SubQ Savant (latest)", temperature: false } },
        },
      },
      model: "subq/subq-savant-latest",
    });
    const cfg = JSON.parse(subqOpencodeText(v05181, `${ROOT}/agents-subq`));
    expect(cfg.enabled_providers).toEqual(["subq"]);
    expect(cfg.theme).toBe("mine");
    expect(cfg.model).toBe("subq/subq-savant-latest");
    expect(cfg.provider.subq.options.baseURL).toBe(`${ROOT}/agents-subq`);
  });

  test("keeps another provider and a chosen model, restricts enabled_providers, and refuses a non-object file", () => {
    const text = subqOpencodeText(JSON.stringify({ model: "other/x", enabled_providers: ["opencode", "subq"], provider: { other: { name: "O" } } }), `${ROOT}/a`);
    const cfg = JSON.parse(text);
    expect(cfg.model).toBe("other/x");
    expect(cfg.enabled_providers).toEqual(["subq"]);
    expect(cfg.provider.other).toEqual({ name: "O" });
    expect(cfg.provider.subq.options.baseURL).toBe(`${ROOT}/a`);
    expect(() => subqOpencodeText("[]", ROOT)).toThrow(/not a JSON object/);
  });
});
