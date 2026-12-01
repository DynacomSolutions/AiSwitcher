import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3InstancesLive, syncT3InstancesLive } from "../../src/t3/instances/live.ts";

let home: string;
let secrets: string;
let calls: { method: string; path: string; auth: string }[];
const SCOPE = "scope-token-value";
const list = { apps: [{ name: "t3-kimi-pool", provider: "kimi", style: "anthropic", state: "active", target: { kind: "pool" } }, { name: "t3-zai-pool", provider: "zai", style: "anthropic", state: "active", target: { kind: "pool" } }] };
const fetchStub = (async (url: string, init: RequestInit) => {
  const path = new URL(url).pathname;
  calls.push({ method: String(init.method), path, auth: String((init.headers as Record<string, string>).authorization) });
  if (path === "/apps") return new Response(JSON.stringify(list), { status: 200 });
  if (path === "/apps/t3-kimi-pool/instance-token") return new Response(JSON.stringify({ app: "t3-kimi-pool", token: "aisg_fromgw" }), { status: 201 });
  return new Response(JSON.stringify({ error: "no such app" }), { status: 404 });
}) as unknown as typeof fetch;
const deps = () => ({ fetch: fetchStub, kubectl: (() => Promise.reject(new Error("no"))) as never, secretsPath: secrets, out: () => {}, now: () => 0 });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-live-"));
  secrets = join(home, "secrets");
  calls = [];
  await writeFile(secrets, `AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_INSTANCES_TOKEN=${SCOPE}\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\n`);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(join(home, ".t3", "userdata", "settings.json"), "{}\n");
});
afterEach(() => rm(home, { recursive: true, force: true }));

test("with the scoped token the sync reads the list and each app token from the gateway and writes token files", async () => {
  const tokenDir = join(home, "run");
  const items = await syncT3InstancesLive(deps(), { home, env: {}, tokenDir, flavour: "pod", binaryDir: "/opt/agents" });
  expect(calls.every((c) => c.auth === `Bearer ${SCOPE}`)).toBe(true);
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /apps", "POST /apps/t3-kimi-pool/instance-token", "POST /apps/t3-zai-pool/instance-token"]);
  expect(items.find((i) => i.id === "t3-kimi-pool-acp")?.status).toBe("created");
  expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("skipped");
  expect((await readFile(join(tokenDir, "t3-kimi-pool"), "utf8")).trim()).toBe("aisg_fromgw");
  expect((await stat(join(tokenDir, "t3-kimi-pool"))).mode & 0o777).toBe(0o600);
  await expect(stat(join(tokenDir, "t3-zai-pool"))).rejects.toThrow();
});

test("check writes no token file", async () => {
  const tokenDir = join(home, "run");
  await syncT3InstancesLive(deps(), { home, env: {}, tokenDir, check: true });
  await expect(stat(join(tokenDir, "t3-kimi-pool"))).rejects.toThrow();
});

test("the admin token wins when both are set (a host keeps both in ~/.secrets), and the admin token alone makes no token reads", async () => {
  await writeFile(secrets, `AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_ADMIN_TOKEN=adm\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\nAIS_GATEWAY_APP_T3_KIMI_POOL_TOKEN=aisg_local1\n`);
  await syncT3InstancesLive(deps(), { home, env: {} });
  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /apps"]);
  expect(calls[0]!.auth).toBe("Bearer adm");
});

test("a host with both tokens uses the admin path only", async () => {
  await writeFile(secrets, `AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_ADMIN_TOKEN=adm\nAIS_GATEWAY_INSTANCES_TOKEN=${SCOPE}\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\nAIS_GATEWAY_APP_T3_KIMI_POOL_TOKEN=aisg_local1\n`);
  await syncT3InstancesLive(deps(), { home, env: {} });
  expect(calls.map((c) => `${c.method} ${c.path} ${c.auth}`)).toEqual(["GET /apps Bearer adm"]);
});

test("an incomplete fetch keeps all existing files and does not stop unrelated healthy updates", async () => {
  const tokenDir = join(home, "run");
  await mkdir(tokenDir, { recursive: true });
  await writeFile(join(tokenDir, "gone-app"), "aisg_old\n");
  await writeFile(join(tokenDir, "t3-zai-pool"), "aisg_zai_old\n");
  const flaky = (async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === "/apps/t3-zai-pool/instance-token") return new Response("boom", { status: 502 });
    return fetchStub(url, init);
  }) as unknown as typeof fetch;
  const items = await syncT3InstancesLive({ ...deps(), fetch: flaky }, { home, env: {}, tokenDir, flavour: "pod", binaryDir: "/opt/agents" });
  expect((await readFile(join(tokenDir, "gone-app"), "utf8")).trim()).toBe("aisg_old");
  expect((await readFile(join(tokenDir, "t3-zai-pool"), "utf8")).trim()).toBe("aisg_zai_old");
  expect((await readFile(join(tokenDir, "t3-kimi-pool"), "utf8")).trim()).toBe("aisg_fromgw");
  expect(items.some((i) => i.id === "t3-zai-pool" && i.status === "failed")).toBe(true);
});

test("one secrets file serves the sync and the audit: opts.secretsPath wins over deps.secretsPath", async () => {
  const chosen = join(home, "chosen-secrets");
  await writeFile(chosen, `AIS_GATEWAY_ADMIN_URL=https://admin.example\nAIS_GATEWAY_ADMIN_TOKEN=adm\nAIS_GATEWAY_PROXY_URL=https://gw.example/gateway\nAIS_GATEWAY_APP_T3_KIMI_POOL_TOKEN=aisg_SYNTHETIC_FIXTURE_chosen\n`);
  await writeFile(secrets, "");
  const rows: { id: string; tokenSource: string }[] = [];
  const items = await syncT3InstancesLive(deps(), { home, env: {}, secretsPath: chosen, onAudit: (r) => rows.push(...r) });
  expect(items.find((i) => i.id === "t3-kimi-pool-acp")?.status).toBe("created");
  expect(rows.find((r) => r.id === "t3-kimi-pool-acp")?.tokenSource).toBe("gateway app t3-kimi-pool");
});

test("a relative native switch fails before any token file is written", async () => {
  const tokenDir = join(home, "run");
  await expect(syncT3InstancesLive(deps(), { home, env: { AIS_GATEWAY_AGY_NATIVE_BIN: "adapter/agy" }, tokenDir })).rejects.toThrow(/absolute path/);
  expect(calls).toEqual([]);
  await expect(stat(tokenDir)).rejects.toThrow();
});

test("a competing live sync cannot publish a profile staged by another sync", async () => {
  const apps = [
    { name: "agents-gemini", provider: "gemini", state: "active", target: { kind: "pool" } },
    list.apps[1]!,
  ];
  const reachedModels = Promise.withResolvers<void>();
  const continueSync = Promise.withResolvers<void>();
  let pause = true;
  const fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/apps") return Response.json({ apps });
    if (path.endsWith("/instance-token")) return Response.json({ token: "aisg_SYNTHETIC_FIXTURE_concurrent" });
    if (pause) {
      pause = false;
      reachedModels.resolve();
      await continueSync.promise;
    }
    return Response.json({ data: [{ id: "SYNTHETIC_FIXTURE_model" }] });
  }) as unknown as typeof globalThis.fetch;
  const gatewayDir = join(home, ".t3", "gateway");
  const options = { home, gatewayDir, tokenDir: join(home, "run"), flavour: "pod" as const, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" } };
  const run = (opts = options) => syncT3InstancesLive({ ...deps(), fetch }, opts);
  const profile = join(gatewayDir, "t3-gemini-pool-acp", "antigravity-acp", "settings.json");
  const first = run();
  try {
    await Promise.race([first, reachedModels.promise]);
    expect(JSON.parse(await readFile(profile, "utf8"))).toEqual({ auth: { type: "gateway" } });
    await expect(run()).rejects.toThrow("another T3 instance sync is in progress");
    await expect(run({ ...options, home: join(home, "other-home"), tokenDir: join(home, "other-tokens") }))
      .rejects.toThrow("another T3 instance sync is in progress");
  } finally {
    continueSync.resolve();
    await first;
  }
  const audit = await auditT3InstancesLive({ ...deps(), fetch }, options);
  expect(audit.find((row) => row.id === "t3-gemini-pool-acp")?.verdict).toBe("pass");
  expect((await run()).find((item) => item.id === "t3-gemini-pool-acp")?.status).toBe("current");
});

test("scoped Gemini failures preserve the mounted token and settings until a healthy retry", async () => {
  const name = "agents-gemini";
  const tokenDir = join(home, "run");
  const tokenPath = join(tokenDir, name);
  const settingsPath = join(home, ".t3", "userdata", "settings.json");
  const bin = join(home, "adapter", "agy");
  await mkdir(join(bin, ".."), { recursive: true });
  for (const path of [bin, join(bin, "..", "localharness_external")]) {
    await writeFile(path, "#!/bin/sh\n");
    await chmod(path, 0o700);
  }
  const app = { name, provider: "gemini", state: "active", target: { kind: "pool" } };
  const kimi = { name: "t3-kimi-pool", provider: "kimi", state: "active", target: { kind: "pool" } };
  let apps = [app, kimi];
  const priorToken = "aisg_SYNTHETIC_FIXTURE_prior";
  const nextToken = "aisg_SYNTHETIC_FIXTURE_next";
  let reply: unknown = { token: priorToken };
  const fetch = (async (url: string) => Response.json(new URL(url).pathname === "/apps" ? { apps } : reply)) as unknown as typeof globalThis.fetch;
  const options = { home, tokenDir, flavour: "pod" as const, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" } };
  const run = (opts: Parameters<typeof syncT3InstancesLive>[1] = options) => syncT3InstancesLive({ ...deps(), fetch }, opts);
  await run({ ...options, env: { ...options.env, AIS_GATEWAY_AGY_NATIVE_BIN: bin } });
  const previous = await readFile(settingsPath, "utf8");
  const kimiProfile = join(home, ".t3", "gateway", "t3-kimi-pool-acp", "config.toml");
  const kimiMount = join(tokenDir, kimi.name);
  const previousKimi = await readFile(kimiProfile, "utf8");
  expect(previousKimi).toContain(priorToken);
  const stale = join(tokenDir, "stale-app");
  await writeFile(stale, "aisg_SYNTHETIC_FIXTURE_stale\n");
  const manual = join(tokenDir, "operator-notes");
  await writeFile(manual, "keep this\n");
  const assertPreserved = async () => {
    expect(await readFile(settingsPath, "utf8")).toBe(previous);
    expect(await readFile(tokenPath, "utf8")).toBe(`${priorToken}\n`);
    expect(await readFile(kimiProfile, "utf8")).toBe(previousKimi);
    expect(await readFile(kimiMount, "utf8")).toBe(`${priorToken}\n`);
    expect(await readFile(stale, "utf8")).toBe("aisg_SYNTHETIC_FIXTURE_stale\n");
  };

  for (const malformed of [null, {}, { token: "aisg_SYNTHETIC_FIXTURE_bad suffix" }, { token: nextToken, app: "other-app" }]) {
    reply = malformed;
    await expect(run()).rejects.toThrow("malformed instance token");
    await assertPreserved();
  }
  reply = { token: nextToken };
  apps = [];
  await expect(run()).rejects.toThrow("no gateway apps");
  await assertPreserved();

  apps = [app, kimi];
  const backups = join(home, ".t3", "backups");
  await rm(backups, { recursive: true });
  await writeFile(backups, "synthetic obstruction");
  const profile = join(home, ".t3", "gateway", "t3-gemini-pool-acp", "antigravity-acp", "settings.json");
  await expect(run()).rejects.toThrow();
  await expect(stat(profile)).rejects.toThrow();
  await assertPreserved();

  await rm(backups);
  const result = await run();
  expect(result.find((item) => item.id === "t3-gemini-pool")?.status).toBe("removed");
  expect(await readFile(tokenPath, "utf8")).toBe(`${nextToken}\n`);
  expect(await readFile(kimiProfile, "utf8")).toContain(nextToken);
  expect(await readFile(kimiMount, "utf8")).toBe(`${nextToken}\n`);
  await expect(stat(stale)).rejects.toThrow();
  expect(await readFile(manual, "utf8")).toBe("keep this\n");
  expect(JSON.parse(await readFile(profile, "utf8"))).toEqual({ auth: { type: "gateway" } });
  expect((await run()).every((item) => item.status === "current")).toBe(true);

  await rm(tokenPath);
  const check = await run({ ...options, check: true });
  const audit = await auditT3InstancesLive({ ...deps(), fetch }, options);
  expect(check.find((item) => item.id === "t3-gemini-pool-acp")).toMatchObject({ status: "failed", detail: expect.stringContaining("no gateway token") });
  expect(audit.find((row) => row.id === "t3-gemini-pool-acp")).toMatchObject({ verdict: "fail", reason: expect.stringContaining("no gateway token") });
  await expect(stat(tokenPath)).rejects.toThrow();
  await run();
  expect((await run({ ...options, check: true })).every((item) => item.status === "current")).toBe(true);

  reply = { token: priorToken };
  await run({ ...options, onlyMissing: true });
  expect(await readFile(kimiProfile, "utf8")).toContain(nextToken);
  expect(await readFile(kimiMount, "utf8")).toBe(`${nextToken}\n`);
  expect(await readFile(tokenPath, "utf8")).toBe(`${priorToken}\n`);
});

test("a token file is written for every app with a fetched token, also when its instance is skipped", async () => {
  const tokenDir = join(home, "run");
  const zai = { apps: [{ name: "t3-zai-pool", provider: "zai", state: "active", target: { kind: "pool" } }] };
  const token = "aisg_SYNTHETIC_FIXTURE_zai";
  const fetch = (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/apps") return Response.json(zai);
    if (path === "/apps/t3-zai-pool/instance-token") return Response.json({ app: "t3-zai-pool", token });
    return Response.json({ error: "no model list" }, { status: 500 });
  }) as unknown as typeof globalThis.fetch;
  const items = await syncT3InstancesLive({ ...deps(), fetch }, { home, env: {}, tokenDir, flavour: "pod", binaryDir: "/opt/agents" });
  // No model list: the Z.AI instance is skipped, and its token file is still written (as before the Gemini change).
  expect(items.find((i) => i.id === "t3-zai-pool-acp")?.status).toBe("skipped");
  expect(await readFile(join(tokenDir, "t3-zai-pool"), "utf8")).toBe(`${token}\n`);
});

test("a Gemini entry that the user disabled is skipped in a live run, not failed", async () => {
  const tokenDir = join(home, "run");
  const app = { name: "agents-gemini", provider: "gemini", state: "active", target: { kind: "pool" } };
  const token = "aisg_SYNTHETIC_FIXTURE_gemini_live";
  const fetch = (async (url: string) => Response.json(new URL(url).pathname === "/apps" ? { apps: [app] } : { app: app.name, token })) as unknown as typeof globalThis.fetch;
  const options = { home, tokenDir, flavour: "pod" as const, env: {} };
  const run = (extra: Partial<Parameters<typeof syncT3InstancesLive>[1]> = {}) => syncT3InstancesLive({ ...deps(), fetch }, { ...options, ...extra });
  expect((await run()).find((i) => i.id === "t3-gemini-pool-acp")?.status).toBe("created");
  const settingsPath = join(home, ".t3", "userdata", "settings.json");
  const mount = join(tokenDir, app.name);
  expect(await readFile(mount, "utf8")).toBe(`${token}\n`);
  await rm(mount);
  const state = JSON.parse(await readFile(settingsPath, "utf8"));
  state.providerInstances["t3-gemini-pool-acp"].enabled = false;
  state.providerInstances["t3-gemini-pool-acp"].environment.push({ name: "HTTPS_PROXY", value: "http://proxy.example", sensitive: false });
  await writeFile(settingsPath, JSON.stringify(state));
  for (const extra of [{}, {}]) {
    const items = await run(extra);
    expect(items.find((i) => i.id === "t3-gemini-pool-acp")).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
    expect(items.some((i) => i.status === "failed")).toBe(false);
    // A disabled entry is never launched: its token file is not staged.
    await expect(stat(mount)).rejects.toThrow();
  }
  // A dry run reads the mount, so it needs the file that an earlier run left.
  await writeFile(mount, `${token}\n`, { mode: 0o600 });
  const dry = await run({ check: true });
  expect(dry.find((i) => i.id === "t3-gemini-pool-acp")).toMatchObject({ status: "skipped", detail: expect.stringContaining("disabled in T3") });
  expect(dry.some((i) => i.status === "failed")).toBe(false);
  const entry = JSON.parse(await readFile(settingsPath, "utf8")).providerInstances["t3-gemini-pool-acp"];
  expect(entry.enabled).toBe(false);
  expect(JSON.stringify(entry)).not.toContain("PROXY");
});
