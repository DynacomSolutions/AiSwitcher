import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { GROK_BLOCKING_ENV, syncT3UsageCredentials } from "../../src/identities/t3-usage-credentials.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// Grok 1.0.79 talks to two upstream hosts. The native entry holds the xAI base URL (ending in /v1, because grok never adds the
// version itself). The chat-proxy base URL must stay OUT of the entry: with it, or any name of GROK_BLOCKING_ENV, T3 shows no Grok
// limits. The launcher derives it (host), agent-run sets it (pod). See docs/agents/tools-grok-kimi.md. T3 runs Grok on its native driver only: an ACP twin of an
// earlier release is removed by the sync.
const TOKEN = ["aisg", "SYNTHETIC_FIXTURE", "token1"].join("_");
const ROOT = "https://gw.example/gateway";
const PROXY = "GROK_CLI_CHAT_PROXY_BASE_URL";
const XAI = "GROK_XAI_API_BASE_URL";
const GROK_KEY = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828";

let home: string;
let secrets: string;
let settingsPath: string;
const app = (name: string, provider: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider, style: "anthropic", target, state: "active" });
const pool = { kind: "pool" } as const;
const APPS: GatewayApp[] = [app("t3-grok-pool", "grok", pool), app("t3-grok-org", "grok", { kind: "pin", identity: "org" })];
/** Every native instance with the app its URL names. */
const NATIVE: Array<[string, string]> = [["t3-grok-pool", "t3-grok-pool"], ["t3-grok-org", "t3-grok-org"]];
type Env = { name: string; value: string; sensitive: boolean };
type Settings = { providerInstances: Record<string, { driver: string; enabled?: boolean; environment?: Env[]; config?: { binaryPath?: string; agentId?: string; source?: string; commandPath?: string } }> };

const run = (extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) => syncT3Instances({ apps: APPS, home, env: {}, secretsPath: secrets, gatewayRoot: ROOT, now: () => 1_700_000_000_000, ...extra });
const settings = async (): Promise<Settings> => JSON.parse(await readFile(settingsPath, "utf8"));
const envOf = (s: Settings, id: string, name: string): Env | undefined => s.providerInstances[id]?.environment?.find((e) => e.name === name);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-sync-grok-"));
  secrets = join(home, "secrets");
  await writeFile(secrets, ["AIS_GATEWAY_APP_T3_GROK_POOL_TOKEN", "AIS_GATEWAY_APP_T3_GROK_ORG_TOKEN"].map((n) => `${n}=${TOKEN}\n`).join(""));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {} }) + "\n", { mode: 0o600 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

const names = (s: Settings, id: string): string[] | undefined => s.providerInstances[id]?.environment?.map((e) => e.name);

test("each native instance holds the xAI base URL and never the chat-proxy URL", async () => {
  const items = await run();
  expect(items.filter((i) => i.status === "failed")).toEqual([]);
  const s = await settings();
  for (const [id, name] of NATIVE) {
    expect(s.providerInstances[id]).toMatchObject({ driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "grok-build" } });
    expect(envOf(s, id, XAI)).toEqual({ name: XAI, value: `${ROOT}/${name}/xai/v1`, sensitive: false });
    // No vendor token and no key: the launcher reads the gateway token from the folder.
    expect(names(s, id)).toEqual(["GROK_HOME", "GROK_AUTH_PATH", XAI]);
  }
  // No ACP twin is made.
  expect(Object.keys(s.providerInstances).filter((id) => id.endsWith("-acp"))).toEqual([]);
});

test("no name of GROK_BLOCKING_ENV is ever in a native grok instance (T3 would show no Grok limits)", async () => {
  expect(GROK_BLOCKING_ENV).toContain("GROK_CLI_CHAT_PROXY_BASE_URL");
  expect(GROK_BLOCKING_ENV).toContain("XAI_API_KEY");
  for (const flavour of ["host", "pod"] as const) {
    await writeFile(settingsPath, JSON.stringify({ providerInstances: {} }) + "\n", { mode: 0o600 });
    await run({ flavour, binaryDir: "/opt/agents", gatewayDir: join(home, `gw-${flavour}`) });
    const s = await settings();
    for (const [id] of NATIVE) for (const name of names(s, id) ?? []) expect(GROK_BLOCKING_ENV, `${flavour} ${id} ${name}`).not.toContain(name);
    // The usage reader finds no problem in them either.
    const usage = await syncT3UsageCredentials({ home, env: {}, secretsPath: secrets, ...(flavour === "pod" ? { agentPod: true } : {}) });
    expect(usage.filter((u) => u.status === "problem" || u.status === "failed")).toEqual([]);
  }
});

test("the pod flavour names the agent-run shim, writes no launcher or token, and has no secret in the entry", async () => {
  await run({ flavour: "pod", binaryDir: "/opt/agents", gatewayDir: join(home, "gw") });
  const s = await settings();
  for (const [id, name] of NATIVE) {
    expect(envOf(s, id, XAI)?.value).toBe(`${ROOT}/${name}/xai/v1`);
    expect(names(s, id)).toEqual(["GROK_HOME", XAI]);
    expect(s.providerInstances[id]).toMatchObject({ driver: "acpRegistry", config: { agentId: "grok-build", commandPath: "/opt/agents/grok" } });
    expect(s.providerInstances[id]!.environment!.every((e) => e.sensitive === false)).toBe(true);
    // No AiSwitcher launcher and no token file: agent-run sets the gateway login in the agent pod.
    await expect(stat(join(home, ".ais", "t3", "grok", id))).rejects.toThrow();
    await expect(stat(join(home, "gw", id, "token"))).rejects.toThrow();
  }
  expect(JSON.stringify(s)).not.toContain(TOKEN);
});

test("the pod flavour writes the usage login from its own token source (tokenFor or tokenDir), not the secrets file", async () => {
  const POD_TOKEN = ["aisg", "SYNTHETIC_FIXTURE", "pod"].join("_");
  const auth = async (gw: string, id: string) => JSON.parse(await readFile(join(home, gw, id, "auth.json"), "utf8"));
  // No secrets file at all: the pod has none.
  const none = join(home, "none");
  await run({ flavour: "pod", binaryDir: "/opt/agents", gatewayDir: join(home, "gw1"), secretsPath: none, tokenFor: async (app) => `${POD_TOKEN}_live_${app}` });
  expect((await auth("gw1", "t3-grok-pool"))[GROK_KEY]).toMatchObject({ key: `${POD_TOKEN}_live_t3-grok-pool`, auth_mode: "oidc" });
  expect((await auth("gw1", "t3-grok-org"))[GROK_KEY]).toMatchObject({ key: `${POD_TOKEN}_live_t3-grok-org` });
  // Token files, as a pod has them.
  await writeFile(settingsPath, JSON.stringify({ providerInstances: {} }) + "\n", { mode: 0o600 });
  const tokenDir = join(home, "tokens");
  await mkdir(tokenDir, { recursive: true });
  for (const [, name] of NATIVE) await writeFile(join(tokenDir, name), `${POD_TOKEN}_dir_${name}\n`);
  await run({ flavour: "pod", binaryDir: "/opt/agents", gatewayDir: join(home, "gw2"), secretsPath: none, tokenDir });
  expect((await auth("gw2", "t3-grok-pool"))[GROK_KEY]).toMatchObject({ key: `${POD_TOKEN}_dir_t3-grok-pool` });
});

test("a config.toml in GROK_HOME that sets auth, grok_com_config or endpoints is reported as a problem", async () => {
  await run();
  await writeFile(join(home, ".t3", "gateway", "t3-grok-pool", "config.toml"), 'model = "x"\n[endpoints]\nfoo = "bar"\n');
  const usage = await syncT3UsageCredentials({ home, env: {}, secretsPath: secrets });
  const bad = usage.filter((u) => u.status === "problem");
  expect(bad.map((u) => u.id)).toEqual(["t3-grok-pool"]);
  expect(bad[0]!.detail).toContain("endpoints");
});

test("the host flavour names the launcher and keeps the token file", async () => {
  await run();
  const s = await settings();
  for (const [id] of NATIVE) {
    expect(s.providerInstances[id]).toMatchObject({ config: { commandPath: join(home, ".ais", "t3", "grok", id) } });
    expect((await readFile(join(home, ".t3", "gateway", id, "token"), "utf8")).trim()).toBe(TOKEN);
    expect(await readFile(join(home, ".t3", "gateway", id, "auth.json"), "utf8")).toContain(TOKEN);
  }
});

test("an instance with the bare values is updated, then a second run changes nothing", async () => {
  await run();
  const s = await settings();
  // An entry of an earlier release: bare xAI URL, and the chat-proxy URL that hides T3's Grok limits.
  s.providerInstances["t3-grok-pool"]!.environment = s.providerInstances["t3-grok-pool"]!.environment!.map((e) => (e.name === XAI ? { ...e, value: `${ROOT}/t3-grok-pool` } : e)).concat([{ name: PROXY, value: `${ROOT}/t3-grok-pool/cli-chat-proxy/v1`, sensitive: false }]);
  await writeFile(settingsPath, JSON.stringify(s));
  const items = await run();
  expect(items.find((i) => i.id === "t3-grok-pool")).toMatchObject({ status: "updated" });
  expect(envOf(await settings(), "t3-grok-pool", XAI)?.value).toBe(`${ROOT}/t3-grok-pool/xai/v1`);
  expect(envOf(await settings(), "t3-grok-pool", PROXY)).toBeUndefined();
  expect((await run()).every((i) => i.status === "current")).toBe(true);
});

test("check reports the difference and writes nothing", async () => {
  const items = await run({ check: true });
  expect(items.find((i) => i.id === "t3-grok-pool")).toMatchObject({ status: "created" });
  expect(await readFile(settingsPath, "utf8")).toContain('"providerInstances":{}');
});

/** A settings.json of an earlier release: disabled native entries with the bare URL, and the ACP twins. */
async function seedOld(enabled: Record<string, boolean>): Promise<void> {
  const providerInstances: Record<string, unknown> = {};
  for (const [id, name] of NATIVE) {
    providerInstances[id] = { driver: "grok", enabled: false, environment: [{ name: "GROK_XAI_API_BASE_URL", value: `${ROOT}/${name}`, sensitive: false }] };
    providerInstances[`${id}-acp`] = { driver: "acpRegistry", enabled: enabled[id] ?? false, config: { source: "registry", agentId: "grok-build" } };
  }
  providerInstances["t3-user-own"] = { driver: "claudeAgent", enabled: true };
  await writeFile(settingsPath, JSON.stringify({ providerInstances }) + "\n", { mode: 0o600 });
}

test("an ACP twin is removed, and its native instance becomes enabled when the twin was enabled", async () => {
  await seedOld({ "t3-grok-pool": true, "t3-grok-org": false });
  const items = await run();
  expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual(["t3-grok-org-acp", "t3-grok-pool-acp"]);
  const s = await settings();
  expect(Object.keys(s.providerInstances).sort()).toEqual(["t3-grok-org", "t3-grok-pool", "t3-user-own"]);
  // The twin was enabled: the native instance is enabled. The other twin was disabled: its native instance keeps its flag.
  expect(s.providerInstances["t3-grok-pool"]!.enabled).toBe(true);
  expect(s.providerInstances["t3-grok-org"]!.enabled).toBe(false);
  expect(envOf(s, "t3-grok-pool", PROXY)).toBeUndefined();
  // A second run changes nothing, and the user's flag now stays.
  s.providerInstances["t3-grok-pool"]!.enabled = false;
  await writeFile(settingsPath, JSON.stringify(s));
  expect((await run()).every((i) => i.status === "current")).toBe(true);
  expect((await settings()).providerInstances["t3-grok-pool"]!.enabled).toBe(false);
});

test("check reports the twin as removed and writes nothing", async () => {
  await seedOld({ "t3-grok-pool": true });
  const before = await readFile(settingsPath, "utf8");
  const items = await run({ check: true });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "removed" });
  expect(await readFile(settingsPath, "utf8")).toBe(before);
});

test("a twin whose native instance is not planned is a stale id: the size guard refuses to remove it (the app list may be short)", async () => {
  await seedOld({ "t3-grok-pool": true });
  // Only the org app is live: the pool twin has no native instance in the plan, so the size guard decides, not the twin rule.
  const items = await run({ apps: [APPS[1]!] });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "skipped" });
  expect(items.find((i) => i.id === "t3-grok-org-acp")).toMatchObject({ status: "removed" });
  expect(Object.keys((await settings()).providerInstances)).toContain("t3-grok-pool-acp");
});

/** Seeds disabled natives with enabled twins, then runs with one app whose native is not ready. */
async function notReady(tokenFor: (app: string) => Promise<string | undefined>, extra: Partial<Parameters<typeof run>[0]> = {}) {
  await seedOld({ "t3-grok-pool": true, "t3-grok-org": true });
  const items = await run({ tokenFor, ...extra });
  return { items, s: await settings() };
}

test("a twin stays, enabled, when its planned native instance is skipped (no token)", async () => {
  const { items, s } = await notReady(async (app) => (app === "t3-grok-pool" ? undefined : TOKEN));
  expect(items.find((i) => i.id === "t3-grok-pool")).toMatchObject({ status: "skipped" });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "skipped", detail: expect.stringContaining("kept") });
  expect(s.providerInstances["t3-grok-pool-acp"]!.enabled).toBe(true);
  // The ready pair is replaced, and its native instance is enabled.
  expect(s.providerInstances["t3-grok-org-acp"]).toBeUndefined();
  expect(s.providerInstances["t3-grok-org"]!.enabled).toBe(true);
});

test("a twin stays, enabled, when its planned native instance failed", async () => {
  const { items, s } = await notReady(async (app) => {
    if (app === "t3-grok-pool") throw new Error("token source down");
    return TOKEN;
  });
  expect(items.find((i) => i.id === "t3-grok-pool")).toMatchObject({ status: "failed" });
  expect(s.providerInstances["t3-grok-pool-acp"]!.enabled).toBe(true);
  expect(s.providerInstances["t3-grok-pool"]!.enabled).toBe(false);
});

test("only-missing leaves an existing acpRegistry grok entry as it is, so its twin stays", async () => {
  await seedOld({ "t3-grok-pool": true });
  const s0 = await settings();
  s0.providerInstances["t3-grok-pool"] = { driver: "acpRegistry", enabled: false, config: { source: "registry", agentId: "grok-build" }, environment: [{ name: XAI, value: `${ROOT}/t3-grok-pool`, sensitive: false }] };
  await writeFile(settingsPath, JSON.stringify(s0) + "\n");
  const items = await run({ onlyMissing: true });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "skipped", detail: expect.stringContaining("kept") });
  const s = await settings();
  expect(s.providerInstances["t3-grok-pool-acp"]).toBeDefined();
  // The entry keeps its bare URL and its disabled flag: it was not repaired and it was not enabled.
  expect(s.providerInstances["t3-grok-pool"]!.enabled).toBe(false);
  expect(envOf(s, "t3-grok-pool", XAI)?.value).toBe(`${ROOT}/t3-grok-pool`);
});

test("only-missing still migrates a native grok entry of T3 before 0.1.14 to the acpRegistry shape", async () => {
  await seedOld({});
  await run({ onlyMissing: true });
  const s = await settings();
  expect(s.providerInstances["t3-grok-pool"]).toMatchObject({ driver: "acpRegistry", config: { source: "registry", agentId: "grok-build" } });
  expect(s.providerInstances["t3-grok-pool"]!.config).not.toHaveProperty("binaryPath");
});

test("end to end: registry apps in, grok-build entries out, no native grok entry left", async () => {
  await writeFile(settingsPath, JSON.stringify({ providerInstances: { "t3-grok-pool": { driver: "grok", enabled: true, config: { binaryPath: "/old/launcher", customModels: ["keep"] } }, "t3-grok-org": { driver: "grok", enabled: true } } }) + "\n");
  const items = await run();
  expect(items.filter((i) => i.status === "failed")).toEqual([]);
  const s = await settings();
  const entries = Object.entries(s.providerInstances);
  expect(entries.filter(([, e]) => e.driver === "grok")).toEqual([]);
  expect(entries.map(([id]) => id).sort()).toEqual(["t3-grok-org", "t3-grok-pool"]);
  for (const [id, name] of NATIVE) {
    expect(s.providerInstances[id]).toMatchObject({ driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "grok-build", commandPath: join(home, ".ais", "t3", "grok", id) } });
    expect(s.providerInstances[id]!.config).not.toHaveProperty("binaryPath");
    expect(envOf(s, id, XAI)?.value).toBe(`${ROOT}/${name}/xai/v1`);
  }
});

test("the generated entry has exactly the proven keys and no token or key variable (pod and host)", async () => {
  for (const flavour of ["pod", "host"] as const) {
    await writeFile(settingsPath, JSON.stringify({ providerInstances: {} }) + "\n", { mode: 0o600 });
    await run({ flavour, binaryDir: "/opt/agents", gatewayDir: join(home, `gw-${flavour}`) });
    const s = await settings();
    for (const [id, name] of NATIVE) {
      const entry = s.providerInstances[id]!;
      expect(Object.keys(entry).filter((k) => k !== "accentColor").sort(), `${flavour} ${id}`).toEqual(["config", "displayName", "driver", "enabled", "environment"]);
      expect(entry.driver).toBe("acpRegistry");
      expect(Object.keys(entry.config as object).sort()).toEqual(["agentId", "commandPath", "source"]);
      expect(entry.config).toMatchObject({ source: "registry", agentId: "grok-build" });
      expect(envOf(s, id, XAI)).toEqual({ name: XAI, value: `${ROOT}/${name}/xai/v1`, sensitive: false });
      expect(names(s, id)).not.toContain(["XAI", "API", "KEY"].join("_"));
      expect(entry.environment!.every((e) => e.sensitive === false)).toBe(true);
      // The adapter supplies the key itself: no token value anywhere in the entry.
      expect(JSON.stringify(entry)).not.toContain(TOKEN);
      expect(JSON.stringify(entry)).not.toContain("aisg_");
      if (flavour === "pod") expect(names(s, id)).toEqual(["GROK_HOME", XAI]);
    }
  }
});

test("the usage login still reads an acpRegistry grok-build instance", async () => {
  await run();
  const results = await syncT3UsageCredentials({ home, env: {}, secretsPath: secrets, check: true });
  expect(results.map((r) => r.id).sort()).toEqual(expect.arrayContaining(["t3-grok-org", "t3-grok-pool"]));
});

test("an entry named *-acp that is a real native grok entry is not a twin and is not removed as one", async () => {
  await writeFile(settingsPath, JSON.stringify({ providerInstances: { "t3-grok-pool": { driver: "grok", enabled: false }, "t3-grok-pool-acp": { driver: "grok", enabled: true } } }) + "\n");
  const items = await run();
  expect(items.find((i) => i.id === "t3-grok-pool-acp")?.status).not.toBe("removed");
  expect((await settings()).providerInstances["t3-grok-pool-acp"]).toMatchObject({ driver: "grok", enabled: true });
  expect((await settings()).providerInstances["t3-grok-pool"]!.enabled).toBe(false);
});

// `planT3Instances` refuses a pin named `*-acp`, so this input is out of contract (the reviewer probe used target kind "identity").
// The test pins the sync guard itself: a planned id is never removed as a legacy twin.
test("a planned id shaped like a legacy twin stays next to its stem instance across runs", async () => {
  await writeFile(secrets, ["AIS_GATEWAY_APP_T3_GROK_POOL_TOKEN", "AIS_GATEWAY_APP_T3_GROK_ORG_TOKEN", "AIS_GATEWAY_APP_T3_GROK_ORG_ACP_TOKEN"].map((n) => `${n}=${TOKEN}\n`).join(""));
  const odd = { name: "t3-grok-org-acp", provider: "grok", style: "anthropic", state: "active", target: { kind: "identity", identity: "org-acp" } } as unknown as GatewayApp;
  const apps = [...APPS, odd];
  const first = await run({ apps });
  expect(first.find((i) => i.id === "t3-grok-org-acp")?.status).toBe("created");
  const second = await run({ apps });
  expect(second.filter((i) => i.status === "removed")).toEqual([]);
  const s = await settings();
  expect(s.providerInstances["t3-grok-org"]).toMatchObject({ driver: "acpRegistry" });
  expect(s.providerInstances["t3-grok-org-acp"]).toMatchObject({ driver: "acpRegistry" });
});

test("twins go when other stale instances are refused by the size guard", async () => {
  await seedOld({ "t3-grok-pool": true });
  const s0 = await settings();
  for (const id of ["t3-kimi-a-acp", "t3-kimi-b-acp", "t3-kimi-c-acp"]) s0.providerInstances[id] = { driver: "acpRegistry", enabled: true, config: { agentId: "kimi-code" } };
  await writeFile(settingsPath, JSON.stringify(s0));
  const items = await run();
  expect(items.filter((i) => i.status === "removed").map((i) => i.id).sort()).toEqual(["t3-grok-org-acp", "t3-grok-pool-acp"]);
  expect(items.filter((i) => i.status === "skipped" && /refused/.test(i.detail ?? "")).length).toBe(3);
  expect((await settings()).providerInstances["t3-grok-pool"]!.enabled).toBe(true);
});

test("the enabled carry-over works in the pod flavour too", async () => {
  await seedOld({ "t3-grok-pool": true });
  await run({ flavour: "pod", binaryDir: "/opt/agents", gatewayDir: join(home, "gw") });
  const s = await settings();
  expect(s.providerInstances["t3-grok-pool-acp"]).toBeUndefined();
  expect(s.providerInstances["t3-grok-pool"]).toMatchObject({ enabled: true, config: { commandPath: "/opt/agents/grok" } });
  expect(s.providerInstances["t3-grok-org"]!.enabled).toBe(false);
});

test("check mode reports the carry-over and changes nothing, native enabled flag included", async () => {
  await seedOld({ "t3-grok-pool": true });
  const before = await readFile(settingsPath, "utf8");
  const items = await run({ check: true });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "removed", detail: expect.stringContaining("t3-grok-pool becomes enabled") });
  expect(items.find((i) => i.id === "t3-grok-org-acp")).toMatchObject({ status: "removed" });
  expect(items.find((i) => i.id === "t3-grok-org-acp")?.detail).toBeUndefined();
  expect(await readFile(settingsPath, "utf8")).toBe(before);
});

test("an old folder token in a pod is removed, and auth.json gets the live token", async () => {
  const OLD = ["aisg", "SYNTHETIC_FIXTURE", "stale"].join("_");
  const LIVE = ["aisg", "SYNTHETIC_FIXTURE", "live"].join("_");
  const gw = join(home, "gw");
  await mkdir(join(gw, "t3-grok-pool"), { recursive: true });
  await writeFile(join(gw, "t3-grok-pool", "token"), `${OLD}\n`);
  const podRun = (extra: Partial<Parameters<typeof run>[0]> = {}) => run({ flavour: "pod", binaryDir: "/opt/agents", gatewayDir: gw, tokenFor: async () => LIVE, ...extra });
  // A dry run of the usage login reports the old token as a change and writes nothing.
  await podRun();
  await writeFile(join(gw, "t3-grok-pool", "token"), `${OLD}\n`);
  const dry = await syncT3UsageCredentials({ home, env: {}, secretsPath: join(home, "none"), agentPod: true, tokenFor: async () => LIVE, check: true });
  expect(dry.find((r) => r.file === join(gw, "t3-grok-pool", "token"))).toMatchObject({ status: "updated" });
  expect(await readFile(join(gw, "t3-grok-pool", "token"), "utf8")).toContain(OLD);
  await podRun();
  await expect(stat(join(gw, "t3-grok-pool", "token"))).rejects.toThrow();
  expect(JSON.parse(await readFile(join(gw, "t3-grok-pool", "auth.json"), "utf8"))[GROK_KEY].key).toBe(LIVE);
});
