import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { chooseGeminiDefault, geminiSettingsText, parseGeminiModelList, syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROOT = "https://gw.example/gateway";
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", target, state: "active" });
const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
let home: string;
let store: string;
const settings = async () => JSON.parse(await readFile(join(home, ".t3", "userdata", "settings.json"), "utf8"));
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: store, gatewayRoot: ROOT, geminiModels: async () => ["gemini-synthetic-pro", "gemini-synthetic-flash"], ...extra });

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

describe("gemini sync", () => {
  test("writes the ACP entry, the home folder and the API-key settings", async () => {
    const items = await run([POOL]);
    expect(items).toEqual([{ id: "t3-gemini-pool-acp", status: "created" }]);
    const entry = (await settings()).providerInstances["t3-gemini-pool-acp"];
    const folder = join(home, ".t3", "gateway", "t3-gemini-pool-acp");
    expect(entry).toMatchObject({ driver: "acpRegistry", config: { source: "registry", agentId: "gemini", commandPath: join(home, ".ais", "t3", "acp", "gemini") } });
    const env = Object.fromEntries(entry.environment.map((e: { name: string; value: string; sensitive: boolean }) => [e.name, e]));
    expect(env.GEMINI_CLI_HOME).toMatchObject({ value: folder, sensitive: false });
    expect(env.GOOGLE_GEMINI_BASE_URL.value).toBe(`${ROOT}/agents-gemini`);
    expect(env.GOOGLE_GENAI_USE_VERTEXAI.value).toBe("false");
    expect(env.GEMINI_API_KEY).toMatchObject({ value: APP_KEY, sensitive: true });
    // No vendor key and no Google login.
    expect(Object.keys(env).filter((k) => /^(GOOGLE_API_KEY|ANTHROPIC_.*|OPENAI_.*|XAI_.*|.*OAUTH.*)$/.test(k))).toEqual([]);
    const gs = JSON.parse(await readFile(join(folder, ".gemini", "settings.json"), "utf8"));
    expect(gs).toEqual({ security: { auth: { selectedType: "gateway", enforcedType: "gateway" } }, privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false }, model: { name: "gemini-synthetic-pro" } });
    expect(await readFile(join(folder, ".gemini", ".env"), "utf8")).toBe(`GOOGLE_GEMINI_BASE_URL=${ROOT}/agents-gemini\nGEMINI_API_KEY=${APP_KEY}\nGOOGLE_GENAI_USE_VERTEXAI=false\n`);
    await expect(readFile(join(folder, ".gemini", "oauth_creds.json"), "utf8")).rejects.toThrow();
  });
  test("a pod writes no .gemini/.env and removes a stale one, a host keeps it", async () => {
    const folder = join(home, ".t3", "gateway", "t3-gemini-org-acp");
    const envFile = join(folder, ".gemini", ".env");
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic" });
    await expect(readFile(envFile, "utf8")).rejects.toThrow();
    // A stale file of an earlier sync (plaintext token) goes away on the next pod sync.
    await mkdir(join(folder, ".gemini"), { recursive: true });
    await writeFile(envFile, `GEMINI_API_KEY=${APP_KEY}\n`, { mode: 0o600 });
    const check = await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic", check: true });
    expect(check[0]!.status).toBe("updated");
    expect(await readFile(envFile, "utf8")).toContain(APP_KEY);
    const items = await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic" });
    expect(items[0]!.status).toBe("updated");
    await expect(readFile(envFile, "utf8")).rejects.toThrow();
    expect((await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic" }))[0]!.status).toBe("current");
    await run([PIN]);
    expect(await readFile(envFile, "utf8")).toContain(`GEMINI_API_KEY=${APP_KEY}`);
  });
  test("a pod gets no key in the instance environment and uses the pod binary", async () => {
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic" });
    const entry = (await settings()).providerInstances["t3-gemini-org-acp"];
    expect(entry.config.commandPath).toBe("/opt/synthetic/gemini");
    expect(entry.environment.some((e: { name: string }) => e.name === "GEMINI_API_KEY")).toBe(false);
  });
  test("a pod moves off a model the gateway stops serving on every sync, and keeps one it serves", async () => {
    const file = join(home, ".t3", "gateway", "t3-gemini-org-acp", ".gemini", "settings.json");
    const pod = { flavour: "pod" as const, binaryDir: "/opt/synthetic" };
    await run([PIN], pod);
    await writeFile(file, JSON.stringify({ model: { name: "gemini-synthetic-retired" } }), { mode: 0o600 });
    await run([PIN], pod);
    expect(JSON.parse(await readFile(file, "utf8")).model.name).toBe("gemini-synthetic-pro");
    // A served model stays, even when it is not the first.
    await writeFile(file, JSON.stringify({ model: { name: "gemini-synthetic-flash" } }), { mode: 0o600 });
    await run([PIN], pod);
    expect(JSON.parse(await readFile(file, "utf8")).model.name).toBe("gemini-synthetic-flash");
    // A failed model read keeps the current model.
    await run([PIN], { ...pod, geminiModels: async () => { throw new Error("offline"); } });
    expect(JSON.parse(await readFile(file, "utf8")).model.name).toBe("gemini-synthetic-flash");
    // A host leaves a set model to the model sync.
    await writeFile(file, JSON.stringify({ model: { name: "gemini-synthetic-retired" } }), { mode: 0o600 });
    await run([PIN]);
    expect(JSON.parse(await readFile(file, "utf8")).model.name).toBe("gemini-synthetic-retired");
  });
  test("a pod instance yields GEMINI_API_KEY in the launched process (adapter contract), never in settings or argv", async () => {
    // Model of the .cluster t3-agent-adapter for an ACP tool (`instance_app` + `_token_of`): the gateway app is the last path segment of the
    // instance URL variable (GOOGLE_GEMINI_BASE_URL for gemini), the token is the mounted file of that app, and agent-run puts it in the
    // agent pod as GEMINI_API_KEY (provider tokenEnv). A workspace that is not trusted never reads the folder .env, so this is the key path.
    const tokens = join(home, "mounted-tokens");
    await mkdir(tokens, { recursive: true });
    await writeFile(join(tokens, "t3-gemini-org"), `${APP_KEY}\n`, { mode: 0o600 });
    await run([PIN], { flavour: "pod", binaryDir: "/opt/synthetic", tokenDir: tokens });
    const raw = await readFile(join(home, ".t3", "userdata", "settings.json"), "utf8");
    expect(raw).not.toContain(APP_KEY);
    const entry = JSON.parse(raw).providerInstances["t3-gemini-org-acp"];
    const env: Record<string, string> = Object.fromEntries(entry.environment.map((e: { name: string; value: string }) => [e.name, e.value]));
    const urlVar = env.GOOGLE_GEMINI_BASE_URL;
    expect(urlVar).toBe(`${ROOT}/t3-gemini-org`);
    const appOf = urlVar!.replace(/\/v1$/, "").replace(/\/+$/, "").split("/").pop()!;
    const launched = { GEMINI_API_KEY: (await readFile(join(tokens, appOf), "utf8")).trim() };
    expect(launched.GEMINI_API_KEY).toBe(APP_KEY);
    // The folder never turns folder trust off and never trusts a workspace.
    expect(Object.keys(env)).not.toContain("GEMINI_CLI_TRUST_WORKSPACE");
    await expect(readFile(join(home, ".t3", "gateway", "t3-gemini-org-acp", ".gemini", "trustedFolders.json"), "utf8")).rejects.toThrow();
  });
  test("a model the user set stays, and a second run changes nothing", async () => {
    await run([POOL]);
    const file = join(home, ".t3", "gateway", "t3-gemini-pool-acp", ".gemini", "settings.json");
    await writeFile(file, JSON.stringify({ model: { name: "gemini-user-choice" }, ui: { theme: "x" } }), { mode: 0o600 });
    const items = await run([POOL]);
    const gs = JSON.parse(await readFile(file, "utf8"));
    expect(gs.model.name).toBe("gemini-user-choice");
    expect(gs.ui).toEqual({ theme: "x" });
    expect(gs.security.auth.selectedType).toBe("gateway");
    expect(gs.security.auth.enforcedType).toBe("gateway");
    expect(gs.privacy.usageStatisticsEnabled).toBe(false);
    expect(gs.telemetry.enabled).toBe(false);
    expect(items[0]!.status).toBe("updated");
    expect((await run([POOL]))[0]!.status).toBe("current");
  });
  test("privacy: usage statistics and telemetry stay off, and a user value cannot turn them on", () => {
    const gs = JSON.parse(geminiSettingsText(JSON.stringify({ privacy: { usageStatisticsEnabled: true, other: 1 }, telemetry: { enabled: true, target: "gcp" } }), undefined));
    expect(gs.privacy).toEqual({ usageStatisticsEnabled: false, other: 1 });
    expect(gs.telemetry).toEqual({ enabled: false, target: "gcp" });
    expect(gs.security.auth.enforcedType).toBe("gateway");
  });
  test("a gateway without a model list still gives an instance", async () => {
    await run([POOL], {
      geminiModels: async () => {
        throw new Error("offline");
      },
    });
    const gs = JSON.parse(await readFile(join(home, ".t3", "gateway", "t3-gemini-pool-acp", ".gemini", "settings.json"), "utf8"));
    expect(gs).toEqual({ security: { auth: { selectedType: "gateway", enforcedType: "gateway" } }, privacy: { usageStatisticsEnabled: false }, telemetry: { enabled: false } });
  });
  test("an app with no key is skipped", async () => {
    await writeFile(store, "");
    expect(await run([POOL])).toEqual([{ id: "t3-gemini-pool-acp", status: "skipped", detail: "no gateway token for app agents-gemini" }]);
  });
});

describe("gemini models", () => {
  test("parses the Gemini list shape", () => {
    expect(parseGeminiModelList({ models: [{ name: "models/a", supportedGenerationMethods: ["generateContent"] }, { name: "models/embed", supportedGenerationMethods: ["embedContent"] }, { name: "b" }] })).toEqual(["a", "b"]);
    expect(() => parseGeminiModelList({ data: [] })).toThrow();
  });
  test("default keeps a served model, else the first", () => {
    expect(chooseGeminiDefault(["a", "b"], "b")).toBe("b");
    expect(chooseGeminiDefault(["a", "b"], "gone")).toBe("a");
    expect(geminiSettingsText(JSON.stringify({ x: 1 }), undefined)).toContain('"selectedType": "gateway"');
  });
  test("the model sync moves a retired default model and sends the key in x-goog-api-key", async () => {
    await run([POOL], { geminiModels: async () => undefined });
    const file = join(home, ".t3", "gateway", "t3-gemini-pool-acp", ".gemini", "settings.json");
    await writeFile(file, JSON.stringify({ model: { name: "gemini-retired" } }), { mode: 0o600 });
    const seen: Array<[string, string | null]> = [];
    const results = await syncT3GatewayModels({
      home,
      env: {},
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push([url, new Headers(init?.headers).get("x-goog-api-key")]);
        return Response.json({ models: [{ name: "models/gemini-synthetic-flash" }] });
      }) as unknown as typeof fetch,
    });
    expect(results.map((r) => [r.provider, r.status])).toEqual([["gemini", "updated"]]);
    expect(seen).toEqual([[`${ROOT}/agents-gemini/v1beta/models`, APP_KEY]]);
    expect(JSON.parse(await readFile(file, "utf8")).model.name).toBe("gemini-synthetic-flash");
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
      { name: "GOOGLE_GEMINI_BASE_URL", value: "https://vendor.example/v1beta", sensitive: false },
      { name: "GEMINI_API_KEY", value: "SYNTHETIC_FIXTURE_vendor_key", sensitive: true },
    ];
    await writeFile(join(home, ".t3", "userdata", "settings.json"), JSON.stringify(s));
    await rm(join(home, ".t3", "gateway"), { recursive: true, force: true });
    const [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("not the gateway host");
    expect(row!.reason).toContain("without the gateway prefix");
    expect(row!.tokenSource).toBe("none");
  });
  test("fails when the settings select another auth type, or an OAuth login file exists", async () => {
    await run([POOL]);
    const folder = join(home, ".t3", "gateway", "t3-gemini-pool-acp", ".gemini");
    const file = join(folder, "settings.json");
    const good = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...good, security: { auth: { selectedType: "oauth-personal", enforcedType: "gateway" } } }));
    let [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row).toMatchObject({ verdict: "fail" });
    expect(row!.reason).toContain("auth type is not gateway (oauth-personal)");
    await writeFile(file, JSON.stringify(good));
    expect((await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} }))[0]!.verdict).toBe("pass");
    await writeFile(join(folder, "oauth_creds.json"), "{}");
    [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row).toMatchObject({ verdict: "fail" });
    expect(row!.reason).toContain("oauth_creds.json");
    await rm(join(folder, "oauth_creds.json"));
    await rm(file);
    expect((await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} }))[0]!.reason).toContain("no settings.json");
  });
  test("fails for an instance that is missing", async () => {
    const [row] = await auditT3Instances({ apps: [POOL], gatewayRoot: ROOT, home, env: {} });
    expect(row).toMatchObject({ verdict: "fail", reason: "instance is not in settings.json" });
  });
});

describe("gemini CLI upgrade", () => {
  test("UPGRADE_SPECS has the npm CLI with no script package", () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "gemini");
    expect(spec).toMatchObject({ npmPackage: "@google/gemini-cli", installer: "npm", cfg: { realBinaryName: "gemini" } });
    expect(spec?.allowedScriptPackages).toBeUndefined();
  });
  test("it is planned with a gemini T3 instance and skipped without one", async () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "gemini")!;
    const none = await planUpgrades([spec], async () => false);
    expect(none.planned).toEqual([]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(false);
    await run([POOL]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    const plan = await planUpgrades([{ ...spec, presence: () => hasGeminiT3Instance({ home, env: {} }) }], async () => false);
    expect(plan.planned.map((p) => p.spec.cfg.toolName)).toEqual(["gemini"]);
  });
});
