import { expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { createApp } from "../../src/server/app.ts";
import { consoleHaConfig, consoleHostReceiver } from "../../src/server/console-ha.ts";
import { startConsoleServer } from "../../src/server/serve.ts";
import { decryptFile, encryptFile, type HomeFileMeta } from "../../src/gateway/home-store.ts";
import { registryStorePath } from "../../src/server/gateway-registry.ts";
import { WidgetService, widgetsListenerFetch } from "../../src/server/widgets.ts";

import { AuthRefreshScheduler } from "../../src/server/auth-refresh.ts";
import { SpendGuardScheduler } from "../../src/server/spend-guard.ts";
import { PoolSwapScheduler } from "../../src/identities/pool/scheduler.ts";
import { ResetExpiryNotifier } from "../../src/server/reset-expiry-push.ts";
import * as geminiMigration from "../../src/server/gemini-registry-migrate.ts";
import * as priceSource from "../../src/identities/model-price-source.ts";
import * as workers from "../../src/server/workers.ts";
import { GatewayAppsEnsurer } from "../../src/server/gateway-ensure.ts";

const consoleToken = "SYNTHETIC_FIXTURE-console-token".padEnd(32, "_");
const previousToken = "SYNTHETIC_FIXTURE-previous-token";
const adminToken = "SYNTHETIC_FIXTURE-admin-token".padEnd(32, "_");
const hostToken = "SYNTHETIC_FIXTURE-host-token";
const storeKey = Buffer.from("SYNTHETIC_FIXTURE".padEnd(32, "_"));
const loopback = "127.0.0.1";
const allowedHost = "console.example.test";
const hostHeader = { host: allowedHost };
const bearerHeader = { ...hostHeader, authorization: `Bearer ${consoleToken}` };
const mutationHeaders = { ...bearerHeader, "x-ais-console": "1", "content-type": "application/json" };

function settings(url = "https://gateway.example.test/"): NodeJS.ProcessEnv {
  return {
    AIS_CONSOLE_HA: "1",
    AIS_CONSOLE_TOKEN: consoleToken,
    AIS_CONSOLE_PREVIOUS_TOKEN: previousToken,
    AIS_GATEWAY_ADMIN_URL: url,
    AIS_GATEWAY_ADMIN_TOKEN: adminToken,
    AIS_GATEWAY_STORE_KEY: storeKey.toString("base64"),
  };
}

function appWith(env: NodeJS.ProcessEnv, extras: Partial<Parameters<typeof createApp>[0]> = {}) {
  const ha = consoleHaConfig(env);
  return createApp({
    token: consoleToken,
    port: 47129,
    startedAt: Date.now(),
    allowedHosts: new Set([allowedHost]),
    ...(ha ? { ha } : {}),
    ...extras,
  });
}

function applyEnv(env: NodeJS.ProcessEnv): () => void {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function fakeGateway(tool: "claude" | "gemini" = "claude") {
  const registryPath = registryStorePath(tool);
  let rowExists = true;
  let geminiLoginExists = false;
  let beforeRead: (() => Promise<void>) | undefined;
  let responseStatus = 200;
  let badCipher = false;
  let writes = 0;
  let version = 1;
  const identities = tool === "gemini" ? [
    { name: "legacy-member", label: "Legacy fixture", configDir: "~/.ais/gateway-members/gemini/legacy-member" },
  ] : [];
  let content: Buffer = Buffer.from(JSON.stringify({ version: 1, identities }));
  const gateway = Bun.serve({
    hostname: loopback,
    port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${adminToken}`) return new Response(null, { status: 401 });
      if (responseStatus !== 200) return new Response(null, { status: responseStatus });
      const path = new URL(req.url).pathname;
      const meta: Omit<HomeFileMeta, "sha256"> = { path: registryPath, kind: tool === "gemini" ? "derived" : "registry", account: null, version };
      if (path === "/store/files" && req.method === "GET") {
        const files = rowExists ? [meta] : [];
        if (geminiLoginExists) files.push({
          path: ".ais/gateway-members/gemini/legacy-member/antigravity.json",
          kind: "login", account: "gemini/legacy-member", version: 1,
        });
        return Response.json({ files });
      }
      if (path === "/store/files/read") {
        const { paths } = await req.json() as { paths: string[] };
        await beforeRead?.();
        const cipher = badCipher ? "SYNTHETIC_FIXTURE-invalid-cipher" : encryptFile(storeKey, registryPath, content).toString("base64");
        return Response.json({ files: rowExists && paths.includes(registryPath) ? [{ ...meta, cipher }] : [] });
      }
      if (path === "/store/files" && req.method === "PUT") {
        const row = await req.json() as { path: string; cipher: string; expectedVersion: number };
        if (row.path !== registryPath || row.expectedVersion !== (rowExists ? version : null)) return Response.json({ current: meta }, { status: 409 });
        content = decryptFile(storeKey, row.path, Buffer.from(row.cipher, "base64"));
        writes += 1;
        rowExists = true;
        return Response.json({ version: ++version });
      }
      return new Response(null, { status: 404 });
    },
  });
  return {
    gateway,
    get writes() { return writes; },
    get registry() { return rowExists ? JSON.parse(content.toString("utf8")) : undefined; },
    set responseStatus(status: number) { responseStatus = status; },
    set badCipher(value: boolean) { badCipher = value; },
    set rowExists(value: boolean) { rowExists = value; },
    set geminiLoginExists(value: boolean) { geminiLoginExists = value; },
    set beforeRead(value: (() => Promise<void>) | undefined) { beforeRead = value; },
  };
}

test("HA is off by default and requires explicit store settings before boot", async () => {
  expect(consoleHaConfig({})).toBeUndefined();
  expect(consoleHaConfig({ AIS_CONSOLE_HA: "0" })).toBeUndefined();
  expect(() => consoleHaConfig({ ...settings(), AIS_GATEWAY_STORE_KEY: "" })).toThrow("AIS_GATEWAY_STORE_KEY");
  expect(() => consoleHaConfig({ ...settings(), AIS_GATEWAY_STORE_KEY: "SYNTHETIC_FIXTURE-invalid-key" })).toThrow("32 bytes");
  expect(() => consoleHaConfig({ ...settings(), AIS_CONSOLE_TOKEN: "" })).toThrow("AIS_CONSOLE_TOKEN");
  expect(() => consoleHaConfig({ ...settings(), AIS_CONSOLE_PREVIOUS_TOKEN: "SYNTHETIC_FIXTURE" }))
    .toThrow(/^AIS_CONSOLE_PREVIOUS_TOKEN must have at least 32 characters$/);
  expect(() => consoleHaConfig({ ...settings(), AIS_GATEWAY_ADMIN_URL: "SYNTHETIC_FIXTURE-invalid-url" })).toThrow("HTTP base URL");
  expect(() => consoleHaConfig({ ...settings(), AIS_CONSOLE_TOKEN: adminToken })).toThrow("must be distinct");
  expect(() => consoleHaConfig({ ...settings(), AIS_CONSOLE_HOST_DISPATCH: "1" })).toThrow("AIS_CONSOLE_HOST_URL");
  const routeToken = "SYNTHETIC_FIXTURE-product-route-token".padEnd(40, "_");
  expect(consoleHaConfig({ ...settings(), AIS_CONSOLE_PRODUCT_APPS_TOKEN: routeToken })).toBeDefined();
  for (const reused of [consoleToken, previousToken, adminToken]) {
    expect(() => consoleHaConfig({ ...settings(), AIS_CONSOLE_PRODUCT_APPS_TOKEN: reused })).toThrow("must be distinct");
  }
  // An invalid (too short or empty) dedicated token is no credential, so it takes no part in the check.
  expect(consoleHaConfig({ ...settings(), AIS_CONSOLE_PRODUCT_APPS_TOKEN: "" })).toBeDefined();

  const saved = process.env.AIS_CONSOLE_HA;
  try {
    process.env.AIS_CONSOLE_HA = "1";
    await expect(startConsoleServer({ port: 0, managed: false })).rejects.toThrow("AIS_GATEWAY_ADMIN_URL");
  } finally {
    if (saved === undefined) delete process.env.AIS_CONSOLE_HA;
    else process.env.AIS_CONSOLE_HA = saved;
  }
});

test("HA rejects a short token at startup without exposing it", async () => {
  const fake = fakeGateway();
  using gateway = fake.gateway;
  const shortToken = "SYNTHETIC_FIXTURE";
  const restore = applyEnv({ ...settings(gateway.url.href), AIS_CONSOLE_TOKEN: shortToken, AIS_WIDGETS_PORT: undefined, AIS_WEB_DIST: undefined });
  try {
    await expect(startConsoleServer({ port: 0, managed: false })).rejects.toThrow(/^AIS_CONSOLE_TOKEN must have at least 32 characters$/);
    expect(consoleToken).toHaveLength(32);
    process.env.AIS_CONSOLE_TOKEN = consoleToken;
    const console = await startConsoleServer({ port: 0, host: loopback, managed: false });
    try {
      expect(console.token).toBe(consoleToken);
    } finally {
      console.stop();
    }
  } finally {
    restore();
  }
});

test.each([
  { state: "a fresh store", rowExists: false, geminiLoginExists: false, status: 201 },
  { state: "a legacy login and no registry", rowExists: false, geminiLoginExists: true, status: 503 },
  { state: "a legacy login and a registry", rowExists: true, geminiLoginExists: true, status: 201 },
])("HA Gemini add with $state", async ({ rowExists, geminiLoginExists, status }) => {
  const fake = fakeGateway("gemini");
  using gateway = fake.gateway;
  fake.rowExists = rowExists;
  fake.geminiLoginExists = geminiLoginExists;
  const app = appWith(settings(gateway.url.href));
  const response = await app.request("/api/gateway/identities/gemini", {
    method: "POST",
    headers: mutationHeaders,
    body: JSON.stringify({ name: "fixture-member", label: "Fixture" }),
  });
  expect(response.status).toBe(status);
  if (status === 503) {
    expect(await response.json()).toMatchObject({ code: "registry_migration_pending" });
    expect(fake.writes).toBe(0);
    expect(fake.registry).toBeUndefined();
  } else {
    expect(await response.json()).toMatchObject({ tool: "gemini", identity: { name: "fixture-member" } });
    expect(fake.writes).toBe(1);
    expect(fake.registry.identities.map((entry: { name: string }) => entry.name))
      .toEqual(rowExists ? ["legacy-member", "fixture-member"] : ["fixture-member"]);
  }
});

test("managed HA starts no local jobs and drains accepted requests on SIGTERM", async () => {
  const fake = fakeGateway();
  using gateway = fake.gateway;
  const restore = applyEnv({
    ...settings(gateway.url.href),
    AIS_WIDGETS_PORT: undefined,
    AIS_WEB_DIST: undefined,
    AIS_WEB_ALLOWED_HOSTS: allowedHost,
    AIS_SPEND_GUARD: "1",
    AIS_CLAUDE_SWAP: "1",
    AIS_RESET_PUSH: "1",
  });
  const starters = [
    spyOn(AuthRefreshScheduler.prototype, "start"),
    spyOn(SpendGuardScheduler.prototype, "start"),
    spyOn(PoolSwapScheduler.prototype, "start"),
    spyOn(ResetExpiryNotifier.prototype, "start"),
    spyOn(geminiMigration, "migrateGeminiRegistry"),
    spyOn(priceSource, "startModelPriceRefresh"),
    spyOn(workers, "warmUsageCaches"),
    spyOn(GatewayAppsEnsurer.prototype, "start"),
  ];
  const signals = new Map<string, () => void>();
  const on = process.on.bind(process);
  const onSpy = spyOn(process, "on").mockImplementation((event: string | symbol, listener: () => void) => {
    if (event === "SIGHUP" || event === "SIGTERM" || event === "SIGINT") {
      signals.set(event, listener);
      return process;
    }
    return on(event, listener);
  });
  const oldExitCode = process.exitCode;
  const accepted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let replica: Awaited<ReturnType<typeof startConsoleServer>> | undefined;
  let inFlight: Promise<Response> | undefined;
  try {
    process.exitCode = undefined;
    replica = await startConsoleServer({ port: 0, host: loopback, managed: true });
    const base = `http://${loopback}:${replica.port}`;
    const ready = await fetch(`${base}/api/ready`);
    expect(ready.status).toBe(200);
    await ready.arrayBuffer();
    for (const starter of starters) expect(starter).not.toHaveBeenCalled();

    fake.beforeRead = () => {
      accepted.resolve();
      return resume.promise;
    };
    inFlight = fetch(`${base}/api/status`, { headers: bearerHeader, signal: AbortSignal.timeout(2_000) });
    await Promise.race([accepted.promise, inFlight.then(() => { throw new Error("request did not wait for the store"); })]);
    const terminate = signals.get("SIGTERM");
    expect(terminate).toBeDefined();
    terminate!();

    const draining = await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(2_000) });
    expect(draining.status).toBe(503);
    expect(await draining.json()).toEqual({ ok: false, draining: true });
    resume.resolve();
    const response = await inFlight;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    const deadline = Date.now() + 1_000;
    while (process.exitCode === undefined && Date.now() < deadline) await Bun.sleep(5);
    expect(Number(process.exitCode)).toBe(0);
  } finally {
    resume.resolve();
    replica?.stop();
    await inFlight?.catch(() => undefined);
    process.exitCode = oldExitCode;
    onSpy.mockRestore();
    for (const starter of starters) starter.mockRestore();
    restore();
  }
});

test("HA requires a bearer on APIs and retains Host and mutation checks", async () => {
  const fake = fakeGateway();
  using gateway = fake.gateway;
  const app = appWith(settings(gateway.url.href), { peerAddress: loopback, peerPort: 50001, peerUid: () => process.getuid?.() });
  expect((await app.request("/api/status", { headers: hostHeader })).status).toBe(401);
  for (const wrong of [`${consoleToken.slice(0, -1)}x`, `${previousToken.slice(0, -1)}x`, "SYNTHETIC_FIXTURE-wrong", ""]) {
    const response = await app.request("/api/status", { headers: { ...hostHeader, authorization: `Bearer ${wrong}` } });
    expect(response.status).toBe(401);
  }
  expect((await app.request("/api/status", { headers: { ...bearerHeader, host: "wrong.example.test" } })).status).toBe(403);
  expect((await app.request("/api/status", { headers: { ...hostHeader, authorization: `Bearer ${previousToken}` } })).status).toBe(200);
  expect((await app.request("/api/identities/claude", { method: "POST", headers: bearerHeader })).status).toBe(403);
  expect((await app.request("/api/health")).status).toBe(200);
  expect((await app.request("/api/status", { headers: bearerHeader })).status).toBe(200);
  expect((await app.request("/api/limits", { headers: bearerHeader })).status).toBe(503);
  expect((await app.request("/api/files/file", { method: "PUT", headers: mutationHeaders })).status).toBe(503);
  expect((await app.request("/browser/authorize", { headers: hostHeader })).status).toBe(401);
  expect((await app.request("/browser/authorize", { headers: bearerHeader })).status).toBe(503);
});

test("replicas use the live shared store for readiness and fail closed when settings disappear", async () => {
  const fake = fakeGateway();
  using gateway = fake.gateway;
  const env = settings(gateway.url.href);
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const replicas: Awaited<ReturnType<typeof startConsoleServer>>[] = [];
  try {
    for (let i = 0; i < 3; i++) replicas.push(await startConsoleServer({ port: 0, host: loopback, managed: false }));
    const probe = (path: string) => Promise.all(replicas.map(async ({ port }) => {
      const response = await fetch(`http://${loopback}:${port}${path}`);
      await response.arrayBuffer();
      return response.status;
    }));
    expect(await probe("/api/ready")).toEqual([200, 200, 200]);
    fake.badCipher = true;
    expect(await probe("/api/ready")).toEqual([503, 503, 503]);
    fake.badCipher = false;
    fake.responseStatus = 503;
    expect(await probe("/api/ready")).toEqual([503, 503, 503]);
    expect(await probe("/api/health")).toEqual([200, 200, 200]);
    fake.responseStatus = 200;
    expect(await probe("/api/ready")).toEqual([200, 200, 200]);

    const app = appWith(process.env);
    const post = () => app.request("/api/identities/claude", {
      method: "POST", headers: mutationHeaders,
      body: JSON.stringify({ name: "fixture-member", label: "Fixture", configDir: "/profiles/fixture-member" }),
    });
    expect((await post()).status).toBe(200);
    expect(fake.writes).toBe(1);
    delete process.env.AIS_GATEWAY_STORE_KEY;
    expect(await probe("/api/ready")).toEqual([503, 503, 503]);
    expect((await post()).status).toBe(503);
    expect(fake.writes).toBe(1);
  } finally {
    for (const replica of replicas) replica.stop();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("interim dispatch defaults off and forwards only the five authorised routes", async () => {
  const calls: { method: string; path: string; body: string; headers: Headers }[] = [];
  let drain = false;
  let disconnect = false;
  using host = Bun.serve({
    hostname: loopback,
    port: 0,
    async fetch(req, server) {
      const path = new URL(req.url).pathname;
      calls.push({ method: req.method, path, body: await req.text(), headers: req.headers });
      if (disconnect) void server.stop(true);
      return Response.json(drain ? { ok: false, draining: true } : { path }, {
        status: drain ? 503 : 200,
        headers: { "set-cookie": "SYNTHETIC_FIXTURE=host-cookie" },
      });
    },
  });
  const env = { ...settings(), AIS_CONSOLE_HOST_URL: host.url.href, AIS_CONSOLE_HOST_TOKEN: hostToken };
  const routes = [
    ["PUT", "/api/gateway/pools/claude/fixture-pool/members/fixture-member"],
    ["GET", "/api/gateway/apps"],
    ["POST", "/api/auth/subq-key"],
    ["GET", "/api/push"],
    ["POST", "/api/push/reset-expiry/check"],
  ] as const;
  const send = (app: ReturnType<typeof appWith>, method: string, path: string) => app.request(path, {
    method,
    headers: { ...mutationHeaders, cookie: "SYNTHETIC_FIXTURE=caller-cookie", "x-forwarded-host": allowedHost },
    ...(method === "GET" ? {} : { body: JSON.stringify({ text: "SYNTHETIC_FIXTURE-body" }) }),
  });
  const off = appWith(env);
  for (const [method, path] of routes) {
    const response = await send(off, method, path);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "host_unavailable" });
  }
  expect(calls).toHaveLength(0);

  const on = appWith({ ...env, AIS_CONSOLE_HOST_DISPATCH: "1" });
  for (const [method, path] of routes) {
    const response = await send(on, method, path);
    expect(response.status).toBe(200);
    expect(response.headers.has("set-cookie")).toBeFalse();
    expect(await response.json()).toEqual({ path });
    const call = calls.at(-1)!;
    expect(call.headers.get("authorization")).toBe(`Bearer ${hostToken}`);
    expect(call.headers.has("cookie")).toBeFalse();
    expect(call.headers.has("x-forwarded-host")).toBeFalse();
    expect(call.headers.get("x-ais-console")).toBe(method === "GET" ? null : "1");
    if (method !== "GET") expect(JSON.parse(call.body)).toEqual({ text: "SYNTHETIC_FIXTURE-body" });
  }
  expect(calls).toHaveLength(5);
  expect((await send(on, "POST", "/api/gateway/apps")).status).toBe(503);
  expect(calls).toHaveLength(5);

  drain = true;
  const draining = await send(on, "POST", "/api/auth/subq-key");
  expect(draining.status).toBe(503);
  expect(await draining.json()).toEqual({ ok: false, draining: true });
  expect(calls).toHaveLength(6);

  disconnect = true;
  const unknown = await send(on, "POST", "/api/auth/subq-key");
  expect(unknown.status).toBe(504);
  expect(await unknown.json()).toMatchObject({ code: "outcome_unknown" });
  expect(calls).toHaveLength(7);
  const unavailable = await send(on, "GET", "/api/gateway/apps");
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({ code: "host_unavailable" });
});

test("host guard limits the service bearer and checks provisioning ownership before dispatch", async () => {
  let poolWrites = 0;
  const service = "console-host.example.test";
  const host = appWith({}, {
    hostReceiver: consoleHostReceiver({ AIS_CONSOLE_HOST_URL: `http://${service}`, AIS_CONSOLE_HOST_TOKEN: hostToken }),
    gatewayApps: { list: async () => ({ configured: true, apps: [], consumers: [], defaultReservePercent: 0 }) },
    gatewayPoolMemberAdd: async () => {
      poolWrites += 1;
      return { tool: "claude", pool: "fixture-pool", member: "fixture-member", changed: true, registryVersion: 1 };
    },
  });
  const headers = { host: service, authorization: `Bearer ${hostToken}` };
  const pool = "/api/gateway/pools/claude/fixture-pool/members/fixture-member";
  expect((await host.request("/api/gateway/apps", { headers })).status).toBe(200);
  expect((await host.request("/api/gateway/apps", { headers: { host: service } })).status).toBe(401);
  expect((await host.request("/api/gateway/apps", { headers: { ...headers, ...hostHeader } })).status).toBe(403);
  expect((await host.request("/api/status", { headers })).status).toBe(403);
  expect((await host.request(pool, { method: "PUT", headers })).status).toBe(403);
  expect((await host.request(pool, { method: "PUT", headers: { ...headers, "x-ais-console": "1" } })).status).toBe(503);
  expect(poolWrites).toBe(0);
});

test("the portable widgets listener keeps its host and method guards without building panels", async () => {
  const widgets = new WidgetService({} as ConstructorParameters<typeof WidgetService>[0]);
  const request = (path: string, method = "GET") => new Request(`https://${allowedHost}${path}`, { method, headers: hostHeader });
  const allowed = new Set([allowedHost]);
  expect((await widgetsListenerFetch(widgets, request("/api/widgets-health"), allowed, true)).status).toBe(200);
  expect((await widgetsListenerFetch(widgets, request("/api/widgets/limits"), allowed, true)).status).toBe(503);
  expect((await widgetsListenerFetch(widgets, request("/api/widgets/limits", "POST"), allowed, true)).status).toBe(405);
  expect((await widgetsListenerFetch(widgets, request("/api/widgets/limits"), new Set(), true)).status).toBe(403);
});

test("a new boot call outside the local jobs gate requires a review", async () => {
  const source = await readFile(new URL("../../src/server/serve.ts", import.meta.url), "utf8");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const startup = js.slice(js.indexOf("async function startConsoleServer("), js.indexOf("async function startLocalConsoleJobs("));
  expect(startup).toContain("const local = ha ? undefined : await startLocalConsoleJobs();");
  expect(startup).toMatch(/if \(local\) \{\s+local\.startManaged\(\);/);
  const hostJobs = js.slice(js.indexOf("async function startLocalConsoleJobs("), js.indexOf("function startWidgetsListener("));
  for (const job of [
    "new AuthRefreshScheduler", "new SpendGuardScheduler", "new PoolSwapScheduler", "new ResetExpiryNotifier",
    "migrateGeminiRegistry()", "startModelPriceRefresh()", "warmUsageCaches()", "gatewayEnsure.start()",
  ]) {
    expect(hostJobs).toContain(job);
    expect(startup).not.toContain(job);
  }

  // Include all call sites here, even plain functions. A new starter might
  // have neither a constructor nor a name ending in "start".
  // Historical ingest is safe across HA replicas because ingestHistoricalUsageBatch
  // coordinates with pg_try_advisory_xact_lock. The concurrency sampler only posts
  // GREATEST-coalesced 30s snapshots to POST /usage/concurrency/sample.
  expect([...startup.matchAll(/\bnew ([\w.]+)\b/g)].map((match) => match[1]))
    .toEqual(["AbortController", "ServerLifecycle", "Error", "URL", "Date"]);
  const callees = [...startup.matchAll(/\b([\w]+(?:\?\.|\.)?[\w.]*)\(/g)].map((match) => match[1]);
  expect(callees.join(" ")).toBe(
    "startConsoleServer assertConsoleUserAllowed consoleHaConfig consoleHostReceiver ensureUsableCwd Number.parseInt startLocalConsoleJobs browserAuthFromEnv ha?.storeSettings newConsoleToken isIP Date.now parseAllowedHosts parseWidgetsLinkBase console.error createWidgetService createApp Date.now " +
    "app.fetch createConsoleWarmRequest Error validateWarmHtml warmResponse.text warmResponse.headers.get warmResponse.arrayBuffer import then m.announceSessionsSource catch app.fetch createConsoleWarmRequest response.arrayBuffer lifecycle.markReady " +
    "Bun.serve Math.min fetch Date.now lifecycle.beginRequest Response.json bunServer.requestIP URL trackResponseBody Response.json checkReady then trackResponseBody Response.json finishRequest Promise.resolve then app.fetch then trackResponseBody finishRequest " +
    "startWidgetsListener checkReady catch warmLimitsThenReady catch console.error String lifecycle.markReady startConsoleHistoricalIngestFromEnv startConcurrencySampler app.fetch createConsoleWarmRequest res.json ha?.storeSettings postGatewayConcurrencySample local.startManaged writeServerState Date toISOString process.on lifecycle.waitForDrain historicalIngest?.stop stopScanWorkers clearServerState lifecycle.beginDrain consoleEvents.abort " +
    "concurrencySampler?.stop historicalIngest?.stop local?.stop widgetsServer?.stop lifecycle.waitForDrain then server.stop stopServerAfterDrain stopped.then process.on process.on setInterval isIdleTooLong Date.now clearInterval shutdown idleCheckIntervalMs unref?. consoleEvents.abort concurrencySampler?.stop historicalIngest?.stop local?.stop widgetsServer?.stop server.stop",
  );
});
