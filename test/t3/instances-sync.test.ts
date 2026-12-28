import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";

const POOL_CLAUDE = ["claude", "pool"].join("-");
let home: string;
let secrets: string;
let settingsPath: string;
const TOKEN = "aisg_testtoken123";
const ROTATED = ["aisg", "rotated"].join("_");
const LIVE = ["aisg", "live"].join("_");
const app = (name: string, provider: string, target: GatewayApp["target"], state = "active", style = "anthropic"): GatewayApp => ({ name, provider, target, state, style });
const pool = { kind: "pool" } as const;
const APPS: GatewayApp[] = [
  app("agents-claude", "claude", pool),
  app("agents-codex", "codex", pool),
  app("t3-grok-pool", "grok", pool),
  app("t3-kimi-pool", "kimi", pool),
  app("t3-opencode-pool", "opencode", pool),
  app("t3-zai-pool", "zai", pool, "active", "anthropic"),
];
let clock = 1_700_000_000_000;
// The Z.AI entry needs a model list from the gateway and, on a host, an installed zcode-acp (a fake file in the managed npm folder).
const modelList = (async () => Response.json({ data: [{ id: "model-a" }] })) as unknown as typeof fetch;
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: secrets, gatewayRoot: "https://gw.example/gateway", now: () => (clock += 5000), fetch: modelList, ...extra });
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const backups = async () => (await readdir(join(home, ".t3", "backups")).catch(() => [])).length;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-sync-"));
  secrets = join(home, "secrets");
  const names = ["AGENTS_CLAUDE", "AGENTS_CODEX", "T3_GROK_POOL", "T3_KIMI_POOL", "T3_OPENCODE_POOL", "T3_ZAI_POOL"];
  await writeFile(secrets, names.map((n) => `AIS_GATEWAY_APP_${n}_TOKEN=${TOKEN}\n`).join(""));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await mkdir(join(home, ".ais", "npm", "bin"), { recursive: true });
  await writeFile(join(home, ".ais", "npm", "bin", "zcode-acp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(settingsPath, JSON.stringify({ theme: "dark", providerInstances: { "my-own": { driver: "codex", enabled: true }, "t3-zcode-org-acp": { driver: "acpRegistry", enabled: true } } }, null, 2) + "\n", { mode: 0o600 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("syncT3Instances", () => {
  test("creates every instance from the live app list and keeps user instances", async () => {
    const items = await run(APPS);
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    const s = await settings();
    expect(Object.keys(s.providerInstances).sort()).toEqual([POOL_CLAUDE, "codex-pool", "my-own", "t3-grok-pool", "t3-kimi-pool-acp", "t3-opencode-pool", "t3-zai-pool-acp", "t3-zcode-org-acp"]);
    expect(s.theme).toBe("dark");
    expect(s.providerInstances[POOL_CLAUDE].driver).toBe("claudeAgent");
    expect(s.providerInstances["codex-pool"].driver).toBe("codex");
    expect(s.providerInstances["t3-grok-pool"]).toMatchObject({ driver: "acpRegistry", config: { source: "registry", agentId: "grok-build" } });
    expect(s.providerInstances["t3-opencode-pool"].driver).toBe("opencode");
    const kimi = s.providerInstances["t3-kimi-pool-acp"];
    expect(kimi).toMatchObject({ driver: "acpRegistry", enabled: true, config: { source: "registry", agentId: "kimi-code" } });
    expect(kimi.environment).toEqual([{ name: "KIMI_CODE_HOME", value: join(home, ".t3", "gateway", "t3-kimi-pool-acp"), sensitive: false }]);
    expect(await readFile(join(home, ".t3", "gateway", "t3-kimi-pool-acp", "config.toml"), "utf8")).toContain("https://gw.example/gateway/t3-kimi-pool/v1");
    const zai = s.providerInstances["t3-zai-pool-acp"];
    expect(zai.config).toMatchObject({ source: "local", commandArgs: [] });
    expect(zai.environment.find((e: { name: string }) => e.name === "ZCODE_GATEWAY_URL").value).toBe("https://gw.example/gateway/t3-zai-pool");
  });

  test("a second run changes nothing and keeps no new backup", async () => {
    await run(APPS);
    const before = await backups();
    const text = await readFile(settingsPath, "utf8");
    const items = await run(APPS);
    expect(items.every((i) => i.status === "current")).toBe(true);
    expect(await readFile(settingsPath, "utf8")).toBe(text);
    expect(await backups()).toBe(before);
  });

  test("check reports the difference and writes nothing", async () => {
    const text = await readFile(settingsPath, "utf8");
    const items = await run(APPS, { check: true });
    expect(items.some((i) => i.status === "created")).toBe(true);
    expect(await readFile(settingsPath, "utf8")).toBe(text);
  });

  test("a new app is picked up and a removed app is removed; user instances stay", async () => {
    await run(APPS);
    const next = [...APPS.filter((a) => a.name !== "t3-zai-pool"), app("t3-grok-org", "grok", { kind: "pin", identity: "org" })];
    await writeFile(secrets, (await readFile(secrets, "utf8")) + `AIS_GATEWAY_APP_T3_GROK_ORG_TOKEN=${TOKEN}\n`);
    const items = await run(next);
    expect(items.find((i) => i.id === "t3-grok-org")?.status).toBe("created");
    expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("removed");
    const ids = Object.keys((await settings()).providerInstances);
    expect(ids).toContain("t3-grok-org");
    expect(ids.filter((i) => i.startsWith("t3-grok-") && i.endsWith("-acp"))).toEqual([]);
    expect(ids).not.toContain("t3-zai-pool-acp");
    expect(ids).toContain("my-own");
    expect(ids).toContain("t3-zcode-org-acp");
  });

  test("retired Claude homes for Kimi and Z.ai are removed", async () => {
    const s = await settings();
    s.providerInstances["t3-claude-kimi-org"] = { driver: "claudeAgent", enabled: true };
    await writeFile(settingsPath, JSON.stringify(s));
    await run(APPS);
    expect(Object.keys((await settings()).providerInstances)).not.toContain("t3-claude-kimi-org");
  });

  test("an app with no token is skipped and its existing instance stays", async () => {
    await run(APPS);
    await writeFile(secrets, (await readFile(secrets, "utf8")).split("\n").filter((l) => !l.includes("T3_ZAI_POOL")).join("\n"));
    const items = await run(APPS);
    expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("skipped");
    expect(Object.keys((await settings()).providerInstances)).toContain("t3-zai-pool-acp");
  });

  test("an empty app list never removes anything", async () => {
    await run(APPS);
    await expect(run([])).rejects.toThrow(/no gateway apps/i);
    expect(Object.keys((await settings()).providerInstances)).toContain(POOL_CLAUDE);
  });

  test("the pod flavour uses the pod binaries, opencode over ACP with a usage instance, and no token in env", async () => {
    await run(APPS, { flavour: "pod", binaryDir: "/opt/agents" });
    const s = await settings();
    expect(s.providerInstances[POOL_CLAUDE].config.binaryPath).toBe("/opt/agents/claude");
    expect(s.providerInstances["t3-opencode-pool"]).toMatchObject({ driver: "acpRegistry", config: { agentId: "opencode", commandPath: "/opt/agents/opencode" } });
    expect(s.providerInstances["t3-opencode-pool-usage"].driver).toBe("opencode");
    expect(JSON.stringify(s)).not.toContain(TOKEN);
  });
});

test("only-missing keeps an existing instance and still adds and removes", async () => {
  const s = await settings();
  s.providerInstances["t3-opencode-pool"] = { driver: "acpRegistry", displayName: "seeded", enabled: true };
  s.providerInstances["t3-grok-old"] = { driver: "grok", enabled: true };
  await writeFile(settingsPath, JSON.stringify(s));
  await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", onlyMissing: true });
  const after = (await settings()).providerInstances;
  expect(after["t3-opencode-pool"].displayName).toBe("seeded");
  expect(after["t3-zai-pool-acp"]).toBeDefined();
  expect(after["t3-grok-old"]).toBeUndefined();
});

test("the Kimi config.toml follows a changed token and is left alone when the token is the same", async () => {
  await run(APPS);
  const cfg = join(home, ".t3", "gateway", "t3-kimi-pool-acp", "config.toml");
  expect(await readFile(cfg, "utf8")).toContain(TOKEN);
  await writeFile(secrets, (await readFile(secrets, "utf8")).replaceAll(TOKEN, ROTATED));
  const items = await run(APPS);
  expect(items.find((i) => i.id === "t3-kimi-pool-acp")?.status).toBe("updated");
  expect(await readFile(cfg, "utf8")).toContain(ROTATED);
  expect(await readFile(cfg, "utf8")).not.toContain(TOKEN);
  expect((await run(APPS)).find((i) => i.id === "t3-kimi-pool-acp")?.status).toBe("current");
});

test("tokenFor gives the app token live and wins over the token folder and the secrets file", async () => {
  const asked: string[] = [];
  const items = await run(APPS, { tokenFor: async (name) => (asked.push(name), name === "t3-zai-pool" ? undefined : LIVE) });
  expect([...new Set(asked)].sort()).toEqual(["agents-claude", "agents-codex", "t3-grok-pool", "t3-kimi-pool", "t3-opencode-pool", "t3-zai-pool"]);
  expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("skipped");
  expect(await readFile(join(home, ".t3", "gateway", "t3-kimi-pool-acp", "config.toml"), "utf8")).toContain(LIVE);
});

test("a rotated Kimi token keeps the model lines of the config.toml", async () => {
  await run(APPS);
  const cfg = join(home, ".t3", "gateway", "t3-kimi-pool-acp", "config.toml");
  await writeFile(cfg, `${await readFile(cfg, "utf8")}\n[models."gateway/x"]\nprovider = "gateway"\nmodel = "x"\n`, { mode: 0o600 });
  await writeFile(secrets, (await readFile(secrets, "utf8")).replaceAll(TOKEN, ROTATED));
  await run(APPS);
  const text = await readFile(cfg, "utf8");
  expect(text).toContain(`api_key = "${ROTATED}"`);
  expect(text).toContain('[models."gateway/x"]');
  expect(text.match(/api_key/g)).toHaveLength(1);
});

test("gatewayDir moves every instance folder and the default stays under the T3 home", async () => {
  const dir = join(home, "elsewhere");
  await run(APPS, { gatewayDir: dir });
  const s = await settings();
  expect(s.providerInstances["t3-kimi-pool-acp"].environment[0].value).toBe(join(dir, "t3-kimi-pool-acp"));
  expect(s.providerInstances["t3-grok-pool"].environment.find((e: { name: string }) => e.name === "GROK_HOME").value).toBe(join(dir, "t3-grok-pool"));
  expect(await readFile(join(dir, "t3-kimi-pool-acp", "config.toml"), "utf8")).toContain(TOKEN);
  expect(await readdir(join(home, ".t3", "gateway")).catch(() => [])).toEqual([]);
});

test("accent colour follows the provider and the pool, and a colour set by hand is kept", async () => {
  const pin = (name: string, provider: string, identity: string) => app(name, provider, { kind: "pin", identity });
  const tokenFor = async () => LIVE;
  const apps = [...APPS, pin("t3-claude-org", "claude", "org"), pin("t3-codex-org", "codex", "org")];
  await run(apps, { tokenFor });
  const s = await settings();
  expect(s.providerInstances[POOL_CLAUDE].accentColor).toBe("#c62d2d");
  expect(s.providerInstances["codex-pool"].accentColor).toBe("#c62d2d");
  expect(s.providerInstances["t3-kimi-pool-acp"].accentColor).toBe("#c62d2d");
  expect(s.providerInstances["t3-claude-org"].accentColor).toBe("#df25eb");
  expect(s.providerInstances["t3-codex-org"].accentColor).toBe("#c355c6");
  s.providerInstances["t3-codex-org"].accentColor = "#111111";
  await writeFile(settingsPath, JSON.stringify(s));
  await run(apps, { tokenFor });
  expect((await settings()).providerInstances["t3-codex-org"].accentColor).toBe("#111111");
  expect((await run(apps, { tokenFor })).every((i) => i.status === "current")).toBe(true);
});

describe("hardening", () => {
  const zai = [app("t3-zai-pool", "zai", pool, "active", "anthropic")];
  const redact = async () => {
    const s = await settings();
    for (const inst of Object.values(s.providerInstances) as { environment?: { sensitive?: boolean; value: string; valueRedacted?: boolean }[] }[])
      for (const e of inst.environment ?? []) if (e.sensitive) { e.value = ""; e.valueRedacted = true; }
    await writeFile(settingsPath, JSON.stringify(s, null, 2) + "\n");
  };

  test("an existing instance keeps its display name, enabled flag and colour", async () => {
    await run(APPS);
    const s = await settings();
    s.providerInstances["t3-kimi-pool-acp"].displayName = "Mine";
    s.providerInstances["t3-kimi-pool-acp"].enabled = false;
    s.providerInstances["t3-grok-pool"].enabled = false;
    delete s.providerInstances[POOL_CLAUDE].accentColor;
    await writeFile(settingsPath, JSON.stringify(s, null, 2) + "\n");
    const items = await run(APPS);
    expect(items.every((i) => i.status === "current")).toBe(true);
    const after = (await settings()).providerInstances;
    expect(after["t3-kimi-pool-acp"]).toMatchObject({ displayName: "Mine", enabled: false });
    expect(after["t3-grok-pool"].enabled).toBe(false);
    expect(after[POOL_CLAUDE].accentColor).toBeUndefined();
  });

  test("one run makes one backup and keeps what changed in the file meanwhile", async () => {
    const before = await backups();
    await run(APPS, {
      tokenFor: async (name) => {
        // T3 (or another tool) edits settings.json while the sync runs.
        const s = await settings();
        s.providerInstances["added-by-t3"] = { driver: "codex", enabled: true };
        await writeFile(settingsPath, JSON.stringify(s, null, 2) + "\n");
        return name ? LIVE : undefined;
      },
    });
    expect(await backups()).toBe(before + 1);
    const after = (await settings()).providerInstances;
    expect(after["added-by-t3"]).toBeDefined();
    expect(after["t3-kimi-pool-acp"]).toBeDefined();
  });

  test("only the newest 10 backups stay", async () => {
    for (let i = 0; i < 14; i++) {
      await writeFile(secrets, (await readFile(secrets, "utf8")).replaceAll(i === 0 ? TOKEN : `aisg_r${i - 1}`, `aisg_r${i}`));
      await run(zai);
    }
    expect(await backups()).toBeLessThanOrEqual(10);
  });

  test("no removal when the list holds no T3 app, and none when it would remove more than half", async () => {
    await run(APPS);
    const none = await run([app("other", "claude", { kind: "pin", identity: "x" }, "revoked")]);
    expect(none.filter((i) => i.status === "removed")).toEqual([]);
    expect(none.some((i) => /refused/.test(i.detail ?? ""))).toBe(true);
    const half = await run([app("agents-claude", "claude", pool)]);
    expect(half.filter((i) => i.status === "removed")).toEqual([]);
    expect(Object.keys((await settings()).providerInstances)).toContain("t3-kimi-pool-acp");
    expect((await run(APPS.slice(0, 5))).filter((i) => i.status === "removed").map((i) => i.id)).toEqual(["t3-zai-pool-acp"]);
  });

  test("check reports a codex login that differs from the token", async () => {
    await run(APPS);
    const auth = join(home, ".t3", "gateway", "codex-pool", "auth.json");
    await writeFile(auth, "{}\n");
    const items = await run(APPS, { check: true });
    expect(items.find((i) => i.id === "codex-pool")?.status).toBe("updated");
    expect(await readFile(auth, "utf8")).toBe("{}\n");
  });

  test("an existing Claude home path (a pool kept on an identity folder) is not moved back to the gateway folder and receives rotated credentials", async () => {
    await run(APPS);
    const keptHome = join(home, "identities", "pool");
    await mkdir(keptHome, { recursive: true });
    await writeFile(
      join(keptHome, ".credentials.json"),
      JSON.stringify({ mcpOAuth: { serverA: { accessToken: "mcp-SYNTHETIC_FIXTURE-tok" } } }, null, 2) + "\n",
    );
    const s = await settings();
    s.providerInstances[POOL_CLAUDE].config.homePath = keptHome;
    await writeFile(settingsPath, JSON.stringify(s, null, 2) + "\n");
    const items = await run(APPS);
    expect(items.find((i) => i.id === POOL_CLAUDE)?.status).toBe("updated");
    expect((await settings()).providerInstances[POOL_CLAUDE].config.homePath).toBe(keptHome);
    const afterFirst = JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8"));
    expect(afterFirst.claudeAiOauth.accessToken).toBe(TOKEN);
    expect(afterFirst.mcpOAuth).toEqual({ serverA: { accessToken: "mcp-SYNTHETIC_FIXTURE-tok" } });
    // Adding another mcpOAuth entry leaves the instance current without dropping mcpOAuth.
    afterFirst.mcpOAuth.serverB = { accessToken: "mcp-SYNTHETIC_FIXTURE-tok-b" };
    await writeFile(join(keptHome, ".credentials.json"), JSON.stringify(afterFirst, null, 2) + "\n");
    expect((await run(APPS)).find((i) => i.id === POOL_CLAUDE)?.status).toBe("current");
    expect(JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8")).mcpOAuth.serverB).toEqual({ accessToken: "mcp-SYNTHETIC_FIXTURE-tok-b" });
    const rotated = await run(APPS, { tokenFor: async () => ROTATED });
    expect(rotated.find((i) => i.id === POOL_CLAUDE)?.status).toBe("updated");
    const afterRotate = JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8"));
    expect(afterRotate.claudeAiOauth.accessToken).toBe(ROTATED);
    expect(afterRotate.mcpOAuth.serverB).toEqual({ accessToken: "mcp-SYNTHETIC_FIXTURE-tok-b" });

    // A kept home holding a real (non-gateway) login is never overwritten.
    const realLogin = { claudeAiOauth: { accessToken: "sk-ant-SYNTHETIC_FIXTURE_real", refreshToken: "sk-ant-rt-SYNTHETIC_FIXTURE_real" } };
    await writeFile(join(keptHome, ".credentials.json"), JSON.stringify(realLogin, null, 2) + "\n");
    await run(APPS);
    expect(JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8"))).toEqual(realLogin);
  });

  test("pod flavour refreshes claude-pool kept homePath credentials and opencode usage auth.json across token rotations", async () => {
    const keptHome = join(home, "identities", "swap");
    await mkdir(keptHome, { recursive: true });
    await writeFile(settingsPath, JSON.stringify({
      providerInstances: {
        [POOL_CLAUDE]: { driver: "claudeAgent", displayName: "★ Pool (Claude)", enabled: true, config: { binaryPath: "/opt/agents/claude", homePath: keptHome } },
      },
    }, null, 2) + "\n");
    const usageDir = join(home, ".t3", "gateway", "t3-opencode-pool-usage");
    await mkdir(usageDir, { recursive: true });
    await writeFile(join(usageDir, "token"), "aisg_SYNTHETIC_FIXTURE_expired\n");
    await writeFile(join(usageDir, "opencode.json"), JSON.stringify({ provider: { gateway: { options: { baseURL: "https://gw.example/gateway/t3-opencode-pool", apiKey: "{file:token}" } } } }) + "\n");

    let current = LIVE;
    const first = await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", tokenFor: async () => current });
    expect(first.filter((i) => i.status === "failed")).toEqual([]);
    expect(JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe(LIVE);
    expect(JSON.parse(await readFile(join(usageDir, "opencode", "auth.json"), "utf8"))["opencode-go"].key).toBe(LIVE);
    expect(JSON.parse(await readFile(join(usageDir, "opencode.json"), "utf8")).provider.gateway.options.apiKey).toBe("{env:AIS_GATEWAY_TOKEN}");
    await expect(stat(join(usageDir, "token"))).rejects.toThrow();

    // --check detects stale auth.json or stale folder token without writing.
    await writeFile(join(usageDir, "token"), "aisg_SYNTHETIC_FIXTURE_stale\n");
    current = ROTATED;
    const checked = await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", check: true, tokenFor: async () => current });
    expect(checked.find((i) => i.id === "t3-opencode-pool")?.status).toBe("updated");
    expect(JSON.parse(await readFile(join(usageDir, "opencode", "auth.json"), "utf8"))["opencode-go"].key).toBe(LIVE);
    expect(await readFile(join(usageDir, "token"), "utf8")).toBe("aisg_SYNTHETIC_FIXTURE_stale\n");

    const second = await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", tokenFor: async () => current });
    expect(second.filter((i) => i.status === "failed")).toEqual([]);
    expect(JSON.parse(await readFile(join(keptHome, ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe(ROTATED);
    expect(JSON.parse(await readFile(join(usageDir, "opencode", "auth.json"), "utf8"))["opencode-go"].key).toBe(ROTATED);
    await expect(stat(join(usageDir, "token"))).rejects.toThrow();

    // A pod OpenCode app with no token remains skipped (never failed).
    const noOpencodeToken = await run(APPS, {
      flavour: "pod",
      binaryDir: "/opt/agents",
      secretsPath: join(home, "no-secrets"),
      tokenFor: async (appName) => (appName === "t3-opencode-pool" ? undefined : current),
    });
    expect(noOpencodeToken.find((i) => i.id === "t3-opencode-pool")?.status).toBe("skipped");
    expect(noOpencodeToken.filter((i) => i.status === "failed")).toEqual([]);

    // --check with a missing usage opencode.json reports updated (not failed).
    await rm(join(usageDir, "opencode.json"));
    const checkMissingCfg = await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", check: true, tokenFor: async () => current });
    expect(checkMissingCfg.find((i) => i.id === "t3-opencode-pool")?.status).toBe("updated");
    expect(checkMissingCfg.filter((i) => i.status === "failed")).toEqual([]);

    // Restore opencode.json, then verify --check for a removed pod OpenCode app with no token reports removed (not failed).
    await run(APPS, { flavour: "pod", binaryDir: "/opt/agents", tokenFor: async () => current });
    const withoutOpencode = APPS.filter((a) => a.name !== "t3-opencode-pool");
    const checkRemovedNoToken = await run(withoutOpencode, {
      flavour: "pod",
      binaryDir: "/opt/agents",
      check: true,
      secretsPath: join(home, "no-secrets"),
      tokenFor: async (appName) => (appName === "t3-opencode-pool" ? undefined : current),
    });
    expect(checkRemovedNoToken.find((i) => i.id === "t3-opencode-pool")?.status).toBe("removed");
    expect(checkRemovedNoToken.filter((i) => i.status === "failed")).toEqual([]);
  });
});

describe("the zai ACP instance", () => {
  const OPENAI_STYLE = app("agents-zai", "zai", pool, "active", "openai");
  const withAgentsZai = async (): Promise<void> => {
    await writeFile(secrets, (await readFile(secrets, "utf8")) + `AIS_GATEWAY_APP_AGENTS_ZAI_TOKEN=${TOKEN}\n`);
  };
  const zcodeGatewayUrl = async (): Promise<unknown> => (await settings()).providerInstances["t3-zai-pool-acp"]?.environment.find((e: { name: string }) => e.name === "ZCODE_GATEWAY_URL")?.value;

  test("uses the anthropic-style app when the list holds both styles for the pool", async () => {
    await withAgentsZai();
    const items = await run([...APPS, OPENAI_STYLE]);
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    expect(await zcodeGatewayUrl()).toBe("https://gw.example/gateway/t3-zai-pool");
  });

  test("with only an OpenAI-style app the instance is unchanged and the item says why", async () => {
    await run(APPS);
    await withAgentsZai();
    const items = await run([...APPS.filter((a) => a.name !== "t3-zai-pool"), OPENAI_STYLE]);
    expect(items.find((i) => i.id === "t3-zai-pool-acp")).toEqual({ id: "t3-zai-pool-acp", status: "skipped", detail: "app agents-zai is openai style; the Z.AI ACP instance needs an anthropic-style app, so the instance is unchanged" });
    expect(await zcodeGatewayUrl()).toBe("https://gw.example/gateway/t3-zai-pool");
  });

  test("an OpenAI-style app alone makes no instance", async () => {
    await withAgentsZai();
    const items = await run([OPENAI_STYLE]);
    expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("skipped");
    expect((await settings()).providerInstances["t3-zai-pool-acp"]).toBeUndefined();
  });
});

describe("dynamic provider sync with models and deduplication", () => {
  test("deduplicates duplicate Grok and OpenCode pool apps and propagates app models", async () => {
    const apps: GatewayApp[] = [
      { ...app("agents-claude", "claude", pool), models: ["claude-sonnet-4-6", "claude-opus-4-6"] },
      { ...app("agents-codex", "codex", pool), models: ["gpt-5.4"] },
      { ...app("agents-grok", "grok", pool), models: ["grok-code-fast-1"] },
      app("t3-grok-pool", "grok", pool),
      { ...app("agents-opencode", "opencode", pool), models: ["opencode-a", "opencode-b"] },
      { ...app("t3-opencode-pool", "opencode", pool), models: ["opencode-other"] },
    ];
    await writeFile(secrets, (await readFile(secrets, "utf8")) + `AIS_GATEWAY_APP_AGENTS_GROK_TOKEN=${TOKEN}\nAIS_GATEWAY_APP_AGENTS_OPENCODE_TOKEN=${TOKEN}\n`);
    const items = await run(apps);
    expect(items.filter((i) => i.status === "failed")).toEqual([]);
    const instances = (await settings()).providerInstances as Record<string, { driver: string; config?: { customModels?: string[] } }>;
    const grokIds = Object.keys(instances).filter((id) => id.startsWith("t3-grok-"));
    const opencodeIds = Object.keys(instances).filter((id) => id.startsWith("t3-opencode-"));
    expect(grokIds).toEqual(["t3-grok-pool"]);
    expect(opencodeIds).toEqual(["t3-opencode-pool"]);
    expect(instances[POOL_CLAUDE]?.config?.customModels).toEqual(["claude-sonnet-4-6", "claude-opus-4-6"]);
    expect(instances["codex-pool"]?.config?.customModels).toEqual(["gpt-5.4"]);
    expect(instances["t3-grok-pool"]?.config?.customModels).toEqual(["grok-code-fast-1"]);
    const opencodeCfg = JSON.parse(await readFile(join(home, ".t3", "gateway", "t3-opencode-pool", "opencode.json"), "utf8")) as {
      provider?: { gateway?: { models?: Record<string, { name: string }> } };
    };
    expect(Object.keys(opencodeCfg.provider?.gateway?.models ?? {})).toEqual(["opencode-a", "opencode-b"]);
  });

  test("Codex gateway homes set and preserve model_auto_compact_token_limit = 200000", async () => {
    const pin = app("t3-codex-org", "codex", { kind: "pin", identity: "org" });
    const apps = [app("agents-codex", "codex", pool), pin];
    const tokenFor = async () => LIVE;
    await run(apps, { tokenFor });

    const pinCfgPath = join(home, ".t3", "gateway", "t3-codex-org", "config.toml");
    const poolCfgPath = join(home, ".t3", "gateway", "codex-pool", "config.toml");
    expect(await readFile(pinCfgPath, "utf8")).toContain("model_auto_compact_token_limit = 200000");
    expect(await readFile(poolCfgPath, "utf8")).toContain("model_auto_compact_token_limit = 200000");

    // Re-sync is idempotent and keeps the setting.
    expect((await run(apps, { tokenFor })).every((i) => i.status === "current")).toBe(true);
    expect(await readFile(pinCfgPath, "utf8")).toContain("model_auto_compact_token_limit = 200000");

    // A missing limit in an existing Codex config.toml is restored, and --check detects it.
    const stripped = (await readFile(pinCfgPath, "utf8")).replace(/^model_auto_compact_token_limit = .*\n/m, "");
    await writeFile(pinCfgPath, stripped, { mode: 0o600 });
    expect((await run(apps, { tokenFor, check: true })).find((i) => i.id === "t3-codex-org")?.status).toBe("updated");
    await run(apps, { tokenFor });
    expect(await readFile(pinCfgPath, "utf8")).toContain("model_auto_compact_token_limit = 200000");

    // A custom limit already set by the user is preserved.
    const custom = (await readFile(pinCfgPath, "utf8")).replace("model_auto_compact_token_limit = 200000", "model_auto_compact_token_limit = 180000");
    await writeFile(pinCfgPath, custom, { mode: 0o600 });
    expect((await run(apps, { tokenFor })).find((i) => i.id === "t3-codex-org")?.status).toBe("current");
    expect(await readFile(pinCfgPath, "utf8")).toContain("model_auto_compact_token_limit = 180000");
  });

  test("existing codex-pool and pinned homes migrate chatgpt_base_url to credential-free https:// while keeping in-cluster base_url and loopback homes intact (mo-f2u6pu)", async () => {
    const codexHome = join(home, "custom-codex-pool");
    const pinHome = join(home, "custom-codex-pin");
    await mkdir(codexHome, { recursive: true });
    await mkdir(pinHome, { recursive: true });
    const cfgPath = join(codexHome, "config.toml");
    const pinCfgPath = join(pinHome, "config.toml");
    const s = await settings();
    s.providerInstances["codex-pool"] = { driver: "codex", displayName: "Pool (Codex)", enabled: true, config: { homePath: codexHome } };
    s.providerInstances["t3-codex-org"] = { driver: "codex", displayName: "Org (Codex)", enabled: true, config: { homePath: pinHome } };
    await writeFile(settingsPath, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });

    const apps = [app("agents-codex", "codex", pool), app("t3-codex-org", "codex", { kind: "pin", identity: "org" })];
    const tokenFor = async () => LIVE;
    await writeFile(
      cfgPath,
      'chatgpt_base_url = "http://in-cluster.internal:47130/agents-codex/backend-api"\nmodel_provider = "ais-gateway"\nmodel_auto_compact_token_limit = 200000\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "http://in-cluster.internal:47130/agents-codex"\nwire_api = "responses"\nrequires_openai_auth = true\n',
      { mode: 0o600 },
    );
    await writeFile(
      pinCfgPath,
      'chatgpt_base_url = "http://in-cluster.internal:47130/t3-codex-org/backend-api"\nmodel_provider = "ais-gateway"\nmodel_auto_compact_token_limit = 200000\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "http://in-cluster.internal:47130/t3-codex-org"\nwire_api = "responses"\nrequires_openai_auth = true\n',
      { mode: 0o600 },
    );

    // --check reports drift before sync and writes nothing.
    expect((await run(apps, { tokenFor, check: true })).find((i) => i.id === "codex-pool")?.status).toBe("updated");
    expect(await readFile(cfgPath, "utf8")).toContain("http://in-cluster.internal:47130/agents-codex/backend-api");

    // Sync updates chatgpt_base_url to HTTPS while keeping in-cluster base_url intact.
    const first = await run(apps, { tokenFor });
    expect(first.find((i) => i.id === "codex-pool")?.status).toBe("updated");
    expect(first.find((i) => i.id === "t3-codex-org")?.status).toBe("updated");
    const afterHttps = await readFile(cfgPath, "utf8");
    expect(afterHttps).toContain('base_url = "http://in-cluster.internal:47130/agents-codex"');
    expect(afterHttps).toContain('chatgpt_base_url = "https://gw.example/gateway/agents-codex/backend-api"');
    const pinAfterHttps = await readFile(pinCfgPath, "utf8");
    expect(pinAfterHttps).toContain('base_url = "http://in-cluster.internal:47130/t3-codex-org"');
    expect(pinAfterHttps).toContain('chatgpt_base_url = "https://gw.example/gateway/t3-codex-org/backend-api"');

    // Second sync and --check are idempotent.
    expect((await run(apps, { tokenFor, check: true })).find((i) => i.id === "codex-pool")?.status).toBe("current");
    expect((await run(apps, { tokenFor })).find((i) => i.id === "codex-pool")?.status).toBe("current");

    // T3_CODEX_GATEWAY_URL with /gateway path, trailing slash, and embedded credentials appends /<app> per instance.
    for (const override of [
      "https://user:pass@gw.test/gateway",
      "https://user:pass@gw.test/gateway/",
    ]) {
      const envOverride = { T3_CODEX_GATEWAY_URL: override };
      await run(apps, { tokenFor, env: envOverride });
      const poolText = await readFile(cfgPath, "utf8");
      const pinText = await readFile(pinCfgPath, "utf8");
      expect(poolText).toContain('chatgpt_base_url = "https://gw.test/gateway/agents-codex/backend-api"');
      expect(pinText).toContain('chatgpt_base_url = "https://gw.test/gateway/t3-codex-org/backend-api"');
      expect(poolText).not.toContain("user:pass");
      expect(JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8")).tokens.account_id).toBe("ais-agents-codex");
      expect(JSON.parse(await readFile(join(pinHome, "auth.json"), "utf8")).tokens.account_id).toBe("ais-t3-codex-org");
      expect((await run(apps, { tokenFor, env: envOverride, check: true })).find((i) => i.id === "codex-pool")?.status).toBe("current");
    }

    // Origin-only T3_CODEX_GATEWAY_URL also appends /<app>.
    const originEnv = { T3_CODEX_GATEWAY_URL: "https://origin.test" };
    await run(apps, { tokenFor, env: originEnv });
    expect(await readFile(cfgPath, "utf8")).toContain('chatgpt_base_url = "https://origin.test/agents-codex/backend-api"');
    expect(await readFile(pinCfgPath, "utf8")).toContain('chatgpt_base_url = "https://origin.test/t3-codex-org/backend-api"');

    // Non-HTTPS, query/fragment, and invalid T3_CODEX_GATEWAY_URL fail before writing config.toml.
    const snapshot = await readFile(cfgPath, "utf8");
    for (const bad of ["http://gw.test/gateway", "https://gw.test/gateway?x=1", "https://gw.test/gateway#frag", "not a url"]) {
      const res = await run(apps, { tokenFor, env: { T3_CODEX_GATEWAY_URL: bad } });
      expect(res.find((i) => i.id === "codex-pool")?.status).toBe("failed");
      expect(await readFile(cfgPath, "utf8")).toBe(snapshot);
    }

    // Local loopback home is not redirected to the remote gateway.
    await writeFile(
      cfgPath,
      'model_provider = "ais-gateway"\nmodel_auto_compact_token_limit = 200000\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "http://127.0.0.1:47140/codex"\nwire_api = "responses"\nrequires_openai_auth = true\n',
      { mode: 0o600 },
    );
    await run(apps, { tokenFor });
    const localAfter = await readFile(cfgPath, "utf8");
    expect(localAfter).toContain('base_url = "https://localhost:47141/codex"');
    expect(localAfter).toContain('chatgpt_base_url = "https://localhost:47141/codex/backend-api"');
    expect(localAfter).not.toContain("gw.example");
  });
});
