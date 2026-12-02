import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runT3InstancesCommand } from "../../src/cli/gateway/t3-instances.ts";
import { createT3InstancesTicker } from "../../src/sync/t3-instances-ticker.ts";
import { syncT3InstancesLive } from "../../src/t3/instances/live.ts";

let home: string;
let secrets: string;
const apps = { apps: [{ name: "t3-grok-pool", provider: "grok", state: "active", target: { kind: "pool" } }] };
const deps = (list: unknown, lines: string[]) => ({
  fetch: (async () => new Response(JSON.stringify(list), { status: 200 })) as unknown as typeof fetch,
  kubectl: (() => Promise.reject(new Error("no"))) as never,
  secretsPath: secrets,
  out: (l: string) => void lines.push(l),
  now: () => 0,
});

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-inst-cli-"));
  secrets = join(home, "secrets");
  await writeFile(secrets, "AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_ADMIN_TOKEN=x\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\nAIS_GATEWAY_APP_T3_GROK_POOL_TOKEN=aisg_tok\n");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(join(home, ".t3", "userdata", "settings.json"), "{}\n");
});
afterEach(() => rm(home, { recursive: true, force: true }));

test("sync reads the live app list and writes the instances; --check then passes", async () => {
  const lines: string[] = [];
  await runT3InstancesCommand(["sync"], {}, deps(apps, lines), { home, env: {} });
  expect(lines.join("\n")).toContain("t3-grok-pool created");
  expect(Object.keys(JSON.parse(await readFile(join(home, ".t3", "userdata", "settings.json"), "utf8")).providerInstances)).toContain("t3-grok-pool");
  await runT3InstancesCommand(["sync"], { check: true }, deps(apps, []), { home, env: {} });
});

test("--check fails when the settings differ from the app list", async () => {
  await expect(runT3InstancesCommand(["sync"], { check: true }, deps(apps, []), { home, env: {} })).rejects.toThrow(/differ/);
});

test("the ticker asks again each run and logs a change once", async () => {
  const log: string[] = [];
  let t = 0;
  let calls = 0;
  const tk = createT3InstancesTicker({ run: async () => (calls++, [{ id: "t3-grok-pool", status: "created" as const }]), now: () => t, log: (m) => void log.push(m), intervalMs: 10 });
  await tk.tick();
  await tk.idle();
  t = 20;
  await tk.tick();
  await tk.idle();
  expect(calls).toBe(2);
  expect(log).toHaveLength(1);
});

test("Gemini CLI sync and audit share the chosen runtime and the ticker reports audit failures", async () => {
  const gemini = { apps: [{ name: "agents-gemini", provider: "gemini", state: "active", target: { kind: "pool" } }] };
  const token = "aisg_SYNTHETIC_FIXTURE_gemini_cli";
  const tokens = join(home, "tokens");
  await mkdir(tokens);
  await writeFile(join(tokens, "agents-gemini"), token);
  const opts = { home, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "1" } };
  const flags = { flavour: "pod", "binary-dir": "/opt/synthetic", "token-dir": tokens };
  const fake = deps(gemini, []);
  await expect(runT3InstancesCommand(["sync"], {}, fake, opts)).rejects.toThrow("instance(s) failed");
  await expect(runT3InstancesCommand(["sync"], { ...flags, check: true }, fake, opts)).rejects.toThrow("differ");
  await runT3InstancesCommand(["sync"], flags, fake, opts);
  await runT3InstancesCommand(["sync"], { ...flags, check: true }, fake, opts);
  await runT3InstancesCommand([], { ...flags, audit: true }, fake, opts);

  const file = join(home, ".t3", "userdata", "settings.json");
  const settings = JSON.parse(await readFile(file, "utf8"));
  const instance = settings.providerInstances["t3-gemini-pool-acp"];
  instance.displayName = "My Gemini";
  instance.environment.push({ name: "aLl_pRoXy", value: "", sensitive: true, valueRedacted: true });
  const stale = JSON.stringify(settings);
  await writeFile(file, stale);
  await expect(runT3InstancesCommand([], { ...flags, audit: true }, fake, opts)).rejects.toThrow("audit did not pass");
  await expect(runT3InstancesCommand(["sync"], { ...flags, check: true }, fake, opts)).rejects.toThrow("differ");
  expect(await readFile(file, "utf8")).toBe(stale);
  await runT3InstancesCommand(["sync"], { ...flags, "only-missing": true }, fake, opts);
  expect(JSON.parse(await readFile(file, "utf8")).providerInstances["t3-gemini-pool-acp"].displayName).toBe("My Gemini");
  await runT3InstancesCommand([], { ...flags, audit: true }, fake, opts);

  const folder = join(home, ".t3", "gateway", "t3-gemini-pool-acp", "antigravity-cli");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "other-oauth-token"), "SYNTHETIC_FIXTURE_login");
  const log: string[] = [];
  const ticker = createT3InstancesTicker({
    run: () => syncT3InstancesLive(fake, { ...opts, flavour: "pod", binaryDir: flags["binary-dir"], tokenDir: tokens }),
    log: (line) => log.push(line),
  });
  await ticker.tick();
  await ticker.idle();
  expect(log[0]).toContain("t3-gemini-pool-acp failed");
  expect(log[0]).toContain("a login file exists");
  expect(log[0]).not.toContain(token);
});

test("a scoped pod without a token mount keeps the last working native entry of an earlier release", async () => {
  const token = "aisg_SYNTHETIC_FIXTURE_mounted_gemini";
  const gemini = { apps: [{ name: "agents-gemini", provider: "gemini", state: "active", target: { kind: "pool" } }] };
  const tokens = join(home, "tokens");
  await writeFile(secrets, "AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_INSTANCES_TOKEN=SYNTHETIC_FIXTURE_scope\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\n");
  const fake = {
    ...deps(gemini, []),
    fetch: (async (req: string | URL | Request) => new Response(JSON.stringify(String(req).endsWith("/instance-token") ? { token } : gemini))) as typeof fetch,
  };
  const file = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(file, ".."), { recursive: true });
  // The retired native entry that an earlier release wrote.
  await writeFile(file, JSON.stringify({ providerInstances: { "t3-gemini-pool": {
    driver: "antigravity", enabled: true, config: { authMethod: "oauth-personal", binaryPath: "/opt/t3-agents/antigravity/agy" },
    environment: [{ name: "AIS_GATEWAY_AGY_APP", value: "agents-gemini", sensitive: false }],
  } } }));
  const before = await readFile(file, "utf8");
  const run = { home, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" } };
  // No token mount: the `-acp` entry cannot be made, so the old entry stays and nothing is written.
  for (const check of [true, false]) {
    await expect(runT3InstancesCommand(["sync"], { flavour: "pod", ...(check ? { check: true as const } : {}) }, fake, run)).rejects.toThrow("instance(s) failed");
    expect(await readFile(file, "utf8")).toBe(before);
  }
  // With the mount: the `-acp` entry is made and the old entry goes.
  await runT3InstancesCommand(["sync"], { flavour: "pod", "token-dir": tokens }, fake, run);
  const entries = JSON.parse(await readFile(file, "utf8")).providerInstances;
  expect(entries["t3-gemini-pool"]).toBeUndefined();
  expect(entries["t3-gemini-pool-acp"].enabled).toBe(true);
  expect(entries["t3-gemini-pool-acp"].driver).toBe("acpRegistry");
});

test("instances-token prints the derived scope token and refuses extra words", async () => {
  const { runInstancesTokenCommand } = await import("../../src/cli/gateway/instances-token.ts");
  const { instancesToken } = await import("../../src/gateway/instances-token.ts");
  const lines: string[] = [];
  await runInstancesTokenCommand([], { ...deps(apps, lines) }, { AIS_GATEWAY_ADMIN_TOKEN: "admin-secret-value" });
  expect(lines).toEqual([instancesToken("admin-secret-value")]);
  await expect(runInstancesTokenCommand(["x"], deps(apps, []), {})).rejects.toThrow(/Usage/);
});

test("the gateway namespaces come from the environment: default dev, empty turns the scope off", async () => {
  const { instancesFromEnv } = await import("../../src/cli/gateway/dispatch.ts");
  expect(instancesFromEnv({})).toEqual({ namespaces: ["dev"] });
  expect(instancesFromEnv({ AIS_GATEWAY_INSTANCES_NAMESPACES: "dev, stage" })).toEqual({ namespaces: ["dev", "stage"] });
  expect(instancesFromEnv({ AIS_GATEWAY_INSTANCES_NAMESPACES: "" })).toBeUndefined();
});
