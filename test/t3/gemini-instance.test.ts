import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { agySettingsText } from "../../src/t3/instances/agy.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROOT = "https://gw.example/gateway";
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", style: "anthropic", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
let home: string;
let store: string;
const settings = async () => JSON.parse(await readFile(join(home, ".t3", "userdata", "settings.json"), "utf8"));
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: store, gatewayRoot: ROOT, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-"));
  store = join(home, "keys");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\n`);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(join(home, ".t3", "userdata", "settings.json"), "{}\n", { mode: 0o600 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("gemini plan", () => {
  test("a pool app and a pin app give ACP ids", () => {
    expect(planT3Instances([POOL, PIN]).map((p) => [p.id, p.kind])).toEqual([
      ["t3-gemini-org-acp", "acp-gemini"],
      ["t3-gemini-pool-acp", "acp-gemini"],
    ]);
    expect(instanceIdsFor("gemini", "pool")).toEqual(["t3-gemini-pool-acp"]);
    expect(instanceIdsForApp(PIN)).toEqual(["t3-gemini-org-acp"]);
    expect(parseInstanceId("t3-gemini-org-acp")).toEqual({ provider: "gemini", who: "org" });
  });
  test("only the -acp id is managed", () => {
    expect(isManagedInstanceId("t3-gemini-pool-acp")).toBe(true);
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

describe("gemini sync (agy acp)", () => {
  const folderOf = (id: string) => join(home, ".t3", "gateway", id);
  const envOf = (entry: { environment: Array<{ name: string; value: string; sensitive: boolean }> }) => Object.fromEntries(entry.environment.map((e) => [e.name, e]));

  test("a host writes a local agy command, the four environment variables and the settings file", async () => {
    const items = await run([POOL]);
    expect(items).toEqual([{ id: "t3-gemini-pool-acp", status: "created" }]);
    const entry = (await settings()).providerInstances["t3-gemini-pool-acp"];
    const folder = folderOf("t3-gemini-pool-acp");
    expect(entry.driver).toBe("acpRegistry");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: ["acp"] });
    const env = envOf(entry);
    expect(env.GEMINI_HOME).toMatchObject({ value: folder, sensitive: false });
    expect(env.AGY_LLM_GATEWAY_URL).toMatchObject({ value: `${ROOT}/agents-gemini`, sensitive: false });
    expect(env.AGY_ACP_FORCE_FILE_STORAGE).toMatchObject({ value: "1", sensitive: false });
    expect(env.AGY_LLM_GATEWAY_API_KEY).toMatchObject({ value: APP_KEY, sensitive: true });
    // No Gemini CLI variable, no vendor key and no Google login.
    expect(Object.keys(env).sort()).toEqual(["AGY_ACP_FORCE_FILE_STORAGE", "AGY_LLM_GATEWAY_API_KEY", "AGY_LLM_GATEWAY_URL", "GEMINI_HOME"]);
    const gs = JSON.parse(await readFile(join(folder, "antigravity-acp", "settings.json"), "utf8"));
    expect(gs).toEqual({ auth: { type: "gateway" } });
    expect((await stat(join(folder, "antigravity-acp", "settings.json"))).mode & 0o777).toBe(0o600);
    await expect(readFile(join(folder, ".gemini", ".env"), "utf8")).rejects.toThrow();
  });
  test("the settings file keeps unknown keys and a second run changes nothing", async () => {
    await run([POOL]);
    const file = join(folderOf("t3-gemini-pool-acp"), "antigravity-acp", "settings.json");
    await writeFile(file, JSON.stringify({ auth: { type: "oauth-personal", extra: 1 }, ui: { theme: "x" } }), { mode: 0o600 });
    const items = await run([POOL]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ auth: { type: "gateway", extra: 1 }, ui: { theme: "x" } });
    expect(items[0]!.status).toBe("updated");
    expect((await run([POOL]))[0]!.status).toBe("current");
  });
  test("a text that is not a JSON object is replaced", () => {
    expect(JSON.parse(agySettingsText("not json"))).toEqual({ auth: { type: "gateway" } });
    expect(JSON.parse(agySettingsText("[1]"))).toEqual({ auth: { type: "gateway" } });
    expect(JSON.parse(agySettingsText(undefined))).toEqual({ auth: { type: "gateway" } });
  });
  test("no model is written", async () => {
    await run([POOL]);
    const raw = await readFile(join(folderOf("t3-gemini-pool-acp"), "antigravity-acp", "settings.json"), "utf8");
    expect(raw).not.toContain("model");
  });
  test("a stale .gemini/.env of an earlier sync (plaintext token) is removed on a host and on a pod", async () => {
    for (const pod of [false, true]) {
      const folder = folderOf("t3-gemini-org-acp");
      const envFile = join(folder, ".gemini", ".env");
      await mkdir(join(folder, ".gemini"), { recursive: true });
      await writeFile(envFile, `GEMINI_API_KEY=${APP_KEY}\n`, { mode: 0o600 });
      const extra = pod ? { flavour: "pod" as const, binaryDir: "/opt/synthetic" } : {};
      const check = await run([PIN], { ...extra, check: true });
      expect(check[0]!.status).not.toBe("current");
      expect(await readFile(envFile, "utf8")).toContain(APP_KEY);
      await run([PIN], extra);
      await expect(readFile(envFile, "utf8")).rejects.toThrow();
      await rm(folder, { recursive: true, force: true });
      await rm(join(home, ".t3", "userdata", "settings.json"));
      await writeFile(join(home, ".t3", "userdata", "settings.json"), "{}\n", { mode: 0o600 });
    }
  });
  test("a pod uses the pod binary and puts no key in the instance environment", async () => {
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic" });
    const entry = (await settings()).providerInstances["t3-gemini-org-acp"];
    expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: ["acp"] });
    expect(entry.environment.some((e: { name: string }) => e.name === "AGY_LLM_GATEWAY_API_KEY")).toBe(false);
  });
  test("an entry of the Gemini CLI loses its registry agent id", async () => {
    const s = await settings();
    s.providerInstances = { "t3-gemini-pool-acp": { driver: "acpRegistry", displayName: "Mine", enabled: true, config: { source: "registry", agentId: "gemini", commandPath: "/old/launcher" }, environment: [] } };
    await writeFile(join(home, ".t3", "userdata", "settings.json"), JSON.stringify(s));
    const items = await run([POOL]);
    expect(items[0]!.status).toBe("updated");
    const entry = (await settings()).providerInstances["t3-gemini-pool-acp"];
    expect(entry.displayName).toBe("Mine");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: ["acp"] });
  });
  test("a pod instance yields the key in the launched process (adapter contract), never in settings or argv", async () => {
    // Model of the .cluster t3-agent-adapter for an ACP tool: the gateway app is the last path segment of the instance URL variable
    // (AGY_LLM_GATEWAY_URL for gemini), the token is the mounted file of that app, and agent-run puts it in the agent pod as
    // AGY_LLM_GATEWAY_API_KEY.
    const tokens = join(home, "mounted-tokens");
    await mkdir(tokens, { recursive: true });
    await writeFile(join(tokens, "t3-gemini-org"), `${APP_KEY}\n`, { mode: 0o600 });
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic", tokenDir: tokens });
    const raw = await readFile(join(home, ".t3", "userdata", "settings.json"), "utf8");
    expect(raw).not.toContain(APP_KEY);
    const entry = JSON.parse(raw).providerInstances["t3-gemini-org-acp"];
    const env: Record<string, string> = Object.fromEntries(entry.environment.map((e: { name: string; value: string }) => [e.name, e.value]));
    expect(env.AGY_LLM_GATEWAY_URL).toBe(`${ROOT}/t3-gemini-org`);
    const appOf = env.AGY_LLM_GATEWAY_URL!.replace(/\/+$/, "").split("/").pop()!;
    expect((await readFile(join(tokens, appOf), "utf8")).trim()).toBe(APP_KEY);
    expect(JSON.stringify(entry.config)).not.toContain(APP_KEY);
  });
  test("an app with no key is skipped", async () => {
    await writeFile(store, "");
    expect(await run([POOL])).toEqual([{ id: "t3-gemini-pool-acp", status: "skipped", detail: "no gateway token for app agents-gemini" }]);
  });
  test("the model sync leaves a Gemini folder alone (agy lists the models itself)", async () => {
    await run([POOL]);
    const seen: string[] = [];
    const results = await syncT3GatewayModels({ home, env: {}, fetch: (async (url: string) => { seen.push(url); return Response.json({}); }) as unknown as typeof fetch });
    expect(results).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("T3 instance audit", () => {
  test("passes for gateway instances and prints no key", async () => {
    await run([POOL, PIN]);
    const rows = await auditT3Instances({ apps: [POOL, PIN], gatewayRoot: ROOT, home, env: {} });
    expect(rows.map((r) => [r.id, r.verdict, r.host, r.tokenSource])).toEqual([
      ["t3-gemini-org-acp", "pass", "gw.example", "gateway app t3-gemini-org"],
      ["t3-gemini-pool-acp", "pass", "gw.example", "gateway app agents-gemini"],
    ]);
    const text = rows.map(auditLine).join("\n");
    expect(text).not.toContain(APP_KEY);
    expect(text).toContain("driver=acpRegistry");
  });
  test("fails for a direct instance (another host, a vendor key)", async () => {
    await run([POOL]);
    const s = await settings();
    s.providerInstances["t3-gemini-pool-acp"].environment = [
      { name: "AGY_LLM_GATEWAY_URL", value: "https://vendor.example/v1beta", sensitive: false },
      { name: "AGY_LLM_GATEWAY_API_KEY", value: "SYNTHETIC_FIXTURE_vendor_key", sensitive: true },
    ];
    await writeFile(join(home, ".t3", "userdata", "settings.json"), JSON.stringify(s));
    await rm(join(home, ".t3", "gateway"), { recursive: true, force: true });
    const [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("not the gateway host");
    expect(row!.reason).toContain("without the gateway prefix");
    expect(row!.tokenSource).toBe("none");
  });
  test("fails when the settings select another auth type, or a Google login file exists", async () => {
    await run([POOL]);
    const root = join(home, ".t3", "gateway", "t3-gemini-pool-acp");
    const folder = join(root, "antigravity-acp");
    const file = join(folder, "settings.json");
    const audit = async () => (await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} }))[0]!;
    const good = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...good, auth: { type: "oauth-personal" } }));
    let row = await audit();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("auth type is not gateway (oauth-personal)");
    await writeFile(file, JSON.stringify(good));
    expect((await audit()).verdict).toBe("pass");
    // A login file in the agy folder, the agy CLI folder or the legacy Gemini CLI folder fails the audit.
    for (const login of [join(folder, "oauth_creds.json"), join(folder, "credentials.json"), join(root, "antigravity-cli", "oauth-token.json"), join(root, ".gemini", "oauth_creds.json")]) {
      await mkdir(join(login, ".."), { recursive: true });
      await writeFile(login, "{}");
      row = await audit();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("Google login file");
      await rm(login);
    }
    expect((await audit()).verdict).toBe("pass");
    await rm(file);
    expect((await audit()).reason).toContain("no settings.json");
  });
  test("a settings file with no auth type fails", async () => {
    await run([POOL]);
    await writeFile(join(home, ".t3", "gateway", "t3-gemini-pool-acp", "antigravity-acp", "settings.json"), "{}");
    const [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row).toMatchObject({ verdict: "fail" });
    expect(row!.reason).toContain("auth type is not gateway (unset)");
  });
  test("fails for an instance that is missing", async () => {
    const [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row).toMatchObject({ verdict: "fail", reason: "instance is not in settings.json" });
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
