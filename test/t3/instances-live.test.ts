import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncT3InstancesLive } from "../../src/t3/instances/live.ts";

let home: string;
let secrets: string;
let calls: { method: string; path: string; auth: string }[];
const SCOPE = "scope-token-value";
const list = { apps: [{ name: "t3-kimi-pool", provider: "kimi", state: "active", target: { kind: "pool" } }, { name: "t3-zai-pool", provider: "zai", state: "active", target: { kind: "pool" } }] };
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

test("a stale token file of a removed app is deleted, and a 5xx on one app keeps its file and does not stop the run", async () => {
  const tokenDir = join(home, "run");
  await mkdir(tokenDir, { recursive: true });
  await writeFile(join(tokenDir, "gone-app"), "aisg_old\n");
  await writeFile(join(tokenDir, "t3-zai-pool"), "aisg_zai_old\n");
  const flaky = (async (url: string, init: RequestInit) => {
    if (new URL(url).pathname === "/apps/t3-zai-pool/instance-token") return new Response("boom", { status: 502 });
    return fetchStub(url, init);
  }) as unknown as typeof fetch;
  const items = await syncT3InstancesLive({ ...deps(), fetch: flaky }, { home, env: {}, tokenDir, flavour: "pod", binaryDir: "/opt/agents" });
  await expect(stat(join(tokenDir, "gone-app"))).rejects.toThrow();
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
