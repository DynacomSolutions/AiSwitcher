import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// Grok 1.0.79 talks to two upstream hosts. The ACP twin gets one base URL per host. Each value ends in /v1, because grok
// never adds the version itself (docs/agents/tools-grok-kimi.md).
const TOKEN = ["aisg", "SYNTHETIC_FIXTURE", "token1"].join("_");
const ROOT = "https://gw.example/gateway";
const PROXY = "GROK_CLI_CHAT_PROXY_BASE_URL";
const XAI = "GROK_XAI_API_BASE_URL";

let home: string;
let secrets: string;
let settingsPath: string;
const app = (name: string, provider: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider, style: "anthropic", target, state: "active" });
const pool = { kind: "pool" } as const;
const APPS: GatewayApp[] = [app("t3-grok-pool", "grok", pool), app("t3-grok-org", "grok", { kind: "pin", identity: "org" })];
/** Every ACP twin with the app its URL names. */
const TWINS: Array<[string, string]> = [["t3-grok-pool-acp", "t3-grok-pool"], ["t3-grok-org-acp", "t3-grok-org"]];
type Env = { name: string; value: string; sensitive: boolean };
type Settings = { providerInstances: Record<string, { driver: string; environment?: Env[] }> };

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

test("each ACP twin gets one base URL per upstream host, and the two values differ in path", async () => {
  const items = await run();
  expect(items.filter((i) => i.status === "failed")).toEqual([]);
  const s = await settings();
  for (const [id, name] of TWINS) {
    expect(s.providerInstances[id]).toMatchObject({ driver: "acpRegistry", enabled: true, config: { agentId: "grok-build" } });
    const proxy = envOf(s, id, PROXY);
    const xai = envOf(s, id, XAI);
    expect(proxy).toEqual({ name: PROXY, value: `${ROOT}/${name}/cli-chat-proxy/v1`, sensitive: false });
    expect(xai).toEqual({ name: XAI, value: `${ROOT}/${name}/xai/v1`, sensitive: false });
    // The host flavour adds the app key as a sensitive value. The two base URLs are plain values.
    expect(s.providerInstances[id]!.environment?.map((e) => [e.name, e.sensitive])).toEqual([["GROK_HOME", false], [PROXY, false], [XAI, false], ["XAI_API_KEY", true]]);
  }
});

test("the pod flavour writes the same two values", async () => {
  await run({ flavour: "pod", binaryDir: "/opt/agents" });
  const s = await settings();
  for (const [id, name] of TWINS) {
    expect([envOf(s, id, PROXY)?.value, envOf(s, id, XAI)?.value]).toEqual([`${ROOT}/${name}/cli-chat-proxy/v1`, `${ROOT}/${name}/xai/v1`]);
    // No key is in the environment of a pod instance.
    expect(s.providerInstances[id]?.environment?.map((e) => e.name)).toEqual(["GROK_HOME", PROXY, XAI]);
  }
});

test("the built-in grok instances keep the bare app URL", async () => {
  await run();
  const s = await settings();
  for (const id of ["t3-grok-pool", "t3-grok-org"]) {
    expect(s.providerInstances[id]?.driver).toBe("grok");
    expect(envOf(s, id, XAI)?.value).toBe(`${ROOT}/${id}`);
    expect(envOf(s, id, PROXY)).toBeUndefined();
  }
});

test("an instance with the bare values is updated, then a second run changes nothing", async () => {
  await run();
  const s = await settings();
  s.providerInstances["t3-grok-pool-acp"]!.environment = s.providerInstances["t3-grok-pool-acp"]!.environment!.map((e) => (e.name === PROXY || e.name === XAI ? { ...e, value: `${ROOT}/t3-grok-pool` } : e));
  await writeFile(settingsPath, JSON.stringify(s));
  const items = await run();
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "updated" });
  expect(envOf(await settings(), "t3-grok-pool-acp", XAI)?.value).toBe(`${ROOT}/t3-grok-pool/xai/v1`);
  expect((await run()).every((i) => i.status === "current")).toBe(true);
});

test("check reports the difference and writes nothing", async () => {
  const items = await run({ check: true });
  expect(items.find((i) => i.id === "t3-grok-pool-acp")).toMatchObject({ status: "created" });
  expect(await readFile(settingsPath, "utf8")).toContain('"providerInstances":{}');
});
