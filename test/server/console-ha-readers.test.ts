import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { Hono } from "hono";
import { encryptFile, type HomeFileKind } from "../../src/gateway/home-store.ts";
import { ObjectStoreError } from "../../src/gateway/transcripts/object-store.ts";
import { modelPriceSource } from "../../src/identities/model-price-source.ts";
import { createApp, createWidgetService, type ConsoleAppDeps } from "../../src/server/app.ts";
import { authStatus } from "../../src/server/auth.ts";
import { buildLedgerSeries, ledgerEtag } from "../../src/server/breakdown-ledger.ts";
import { mountBrowserAuthorize, type BrowserAuthConfig } from "../../src/server/browser-authorize.ts";
import { CONSOLE_HA_READ_ROUTES, consoleHaRoute, consoleHostRoute, type ConsoleHa } from "../../src/server/console-ha.ts";
import { ConsoleEvents } from "../../src/server/console-events.ts";
import { buildRenewalRows } from "../../src/server/gateway-renewal.ts";
import { buildLedgerProjects, mapGatewayProjectsDaily } from "../../src/server/gateway-projects.ts";
import { registerGatewayModels } from "../../src/server/gateway-models.ts";
import { registryStorePath } from "../../src/server/gateway-registry.ts";
import { mapGatewayToolsDaily } from "../../src/server/gateway-tools.ts";
import { storeTree } from "../../src/server/sessions-store.ts";
import { TranscriptArchive, type ArchiveReadStore, type ArchiveSessionRow } from "../../src/server/transcripts/archive.ts";
import type { GatewayAgentsDto } from "../../src/server/types.ts";
import { buildUsageSeries, encodeUsageSeries } from "../../src/server/usage-series.ts";
import { usageBucketZone } from "../../src/server/gateway-usage.ts";
import { WidgetService, widgetsListenerFetch } from "../../src/server/widgets.ts";
import * as workers from "../../src/server/workers.ts";

const token = "SYNTHETIC_FIXTURE-console-bearer";
const adminToken = "SYNTHETIC_FIXTURE-admin-bearer";
const storeKey = Buffer.from("SYNTHETIC_FIXTURE".padEnd(32, "_"));
const admin = { url: "https://gateway.example.test/admin", token: adminToken };
const headers = { host: "console.example.test", authorization: `Bearer ${token}` };
const shared: ConsoleHa = { token, storeSettings: () => ({ ...admin, key: storeKey }) };
const accountName = "sample-user";
const member = { name: accountName, label: "Sample member", aliases: ["sample-alias"], configDir: "/synthetic/profile" };
const retired = { name: "old-user", label: "Old member", configDir: "/synthetic/retired", retired: true };
const pool = { name: "sample-pool", label: "Sample pool", configDir: "/synthetic/pool", swapPool: { accounts: ["sample-alias", "old-user"] } };
const day = "2026-12-06";
const stamp = `${day}T18:00:00.000Z`;
const row = { provider: "claude", identity: accountName, app: "sample-app", model: "sample-model", inputTokens: 40, outputTokens: 10, requests: 2, estCostUsd: 1.25 };
const revision = { zone: "Asia/Bangkok", rolledThrough: day, updatedAt: stamp, toolDataFrom: day, projectDataFrom: day, backfilled: false };
const fixtureSecret = "SYNTHETIC_FIXTURE-must-not-leak";
const pricingPath = "console/pricing/snapshot-v1.json";
const modelEntryId = ["claude", accountName].join(".");
const hostPriceCache = "/synthetic/model-prices.json";

function app(extras: Partial<ConsoleAppDeps> = {}) {
  return createApp({ token, port: 47129, startedAt: Date.now(), env: {}, allowedHosts: new Set([headers.host]), ...extras });
}

function wireRow(path: string, kind: HomeFileKind, account: string | null, json: unknown) {
  const cipher = encryptFile(storeKey, path, Buffer.from(JSON.stringify(json))).toString("base64");
  return { path, kind, account, version: 1, cipher };
}

function pricingRow() {
  const now = Date.now();
  const snapshotRevision = new Date(now).toISOString();
  return wireRow(pricingPath, "derived", null, {
    refreshAfter: now + 60_000,
    snapshot: {
      prices: { fetchedAt: now, prices: { "subq-savant-1.4": [8, 20, 1, 2] } },
      pricesRefreshAfter: now + 60_000,
      catalogue: { revision: snapshotRevision, models: [] },
      usage: { revision: snapshotRevision, zone: revision.zone, models: [] },
    },
  });
}

function fixture() {
  const files = [
    wireRow(registryStorePath("claude"), "registry", null,
      { version: 1, identities: [{ ...member, env: { UNUSED: fixtureSecret } }, retired, pool] }),
    wireRow(registryStorePath("gemini"), "derived", null,
      { version: 1, identities: [member, retired] }),
    wireRow(".ais/gateway-members/gemini/sample-user/antigravity.json", "login", "gemini/sample-user", { accessToken: fixtureSecret }),
    wireRow(".ais/gateway-members/claude/sample-user/.claude.json", "login", "claude/sample-user",
      { oauthAccount: { emailAddress: "member@example.test", accountUuid: "sample-account" }, oauthToken: fixtureSecret }),
  ];
  const payload: Record<string, unknown> = {
    "/apps": { apps: [{ name: "sample-app", provider: "claude", target: { kind: "pool" } }] },
    "/limits": { limits: [{ provider: "claude", identity: accountName, status: "live", poolMember: true,
      windows: [{ label: "five-hour", utilization: 25 }], providerBody: { five_hour: { utilization: 25 } } }] },
    "/limits/auto-reset": { providers: [] },
    "/limits/claude/auto-reset": { pools: [] },
    "/limits/pools/claude/sample-pool": { status: "available" },
    "/reset-log": { rows: [], identities: [] },
    "/models-check": { generatedAt: stamp, entries: [{
      id: modelEntryId, provider: "claude", kind: "identity", name: accountName,
      upstream: { ok: true, models: [row.model], stages: [] }, apps: [], mismatches: 0,
    }] },
    "/logins/renewal": { logins: [{ provider: "claude", identity: accountName, expiresAt: stamp, renewedBy: "gateway" }] },
    "/browser/bindings": { bindings: [] },
    "/usage": { usage: [] },
    "/usage/models": { models: [row] },
    "/usage/models/daily": { days: [{ ...row, day }] },
    "/usage/history": { history: [] },
    "/usage/identities": { identities: [row] },
    "/usage/tools/revision": revision,
    "/usage/tools/daily": { ...revision, rows: [{ ...row, day, kind: "conversation", name: "conversation" }] },
    "/usage/projects/daily": { ...revision, rows: [{ ...row, day, project: "example/sample", client: "claude" }] },
    "/usage/projects/sessions": { slices: [], nextOffset: null },
    "/usage/sessions": { sessions: [] },
    "/usage/inflight": { inflight: [] },
  };
  const calls: Array<{ url: URL; method: string }> = [];
  const fileReads: string[][] = [];
  const outages = new Set<string>();
  const unreachableRows = new Set<string>();
  const fetchAdmin = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    expect(url.origin).toBe(new URL(admin.url).origin);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${adminToken}`);
    const path = url.pathname.replace(/^\/admin/, "");
    // The shared pricing reader uses the store client directly.
    if (path !== "/store/files/read") expect(init.redirect).toBe("error");
    const method = init.method ?? "GET";
    calls.push({ url, method });
    if (outages.has(path)) return Response.json({ error: fixtureSecret }, { status: 502 });
    if (path === "/store/files") {
      expect(method).toBe("GET");
      return Response.json({ files: files.map(({ cipher: _cipher, ...meta }) => meta) });
    }
    if (path === "/store/files/read") {
      expect(method).toBe("POST");
      const body = JSON.parse(String(init.body)) as { paths: string[] };
      fileReads.push(body.paths);
      if (body.paths.some((name) => unreachableRows.has(name))) throw new TypeError("Store connection refused");
      return Response.json({ files: files.filter((entry) => body.paths.includes(entry.path)) });
    }
    expect(method).toBe("GET");
    return path in payload ? Response.json(payload[path]) : new Response(null, { status: 404 });
  }) as typeof fetch;
  return { files, payload, calls, fileReads, outages, unreachableRows, gatewayRegistry: { fetch: fetchAdmin }, gatewayModels: { fetch: fetchAdmin } };
}

async function getJson(server: ReturnType<typeof app>, path: string) {
  const reply = await server.request(path, { headers });
  expect(reply.status).toBe(200);
  const body = await reply.text();
  expect(body).not.toContain(fixtureSecret);
  expect(body).not.toContain(adminToken);
  return JSON.parse(body);
}

test("the documented portable GET templates match the HA allowlist", async () => {
  const doc = await Bun.file(new URL("../../docs/agents/console-ha.md", import.meta.url)).text();
  const allow = doc.split("### Portable route allowlist")[1]!.split("The following routes")[0]!;
  const routes = [...allow.matchAll(/^\| `GET (\/[^\x60]+)` \|/gm)].map((match) => match[1]);
  expect(routes).toEqual([...CONSOLE_HA_READ_ROUTES]);
  const inventory = doc.split("### Host filesystem access")[0]!;
  for (const [, route] of inventory.matchAll(/^\| `GET (\/[^\x60]+)` \|/gm)) {
    const concrete = route!.replace(/:\w+/g, "sample");
    const admitted = routes.includes(route) || route === "/api/widgets/:id";
    expect(consoleHaRoute("GET", concrete)).toBe(admitted);
    expect(consoleHaRoute("HEAD", concrete)).toBe(admitted);
    if (admitted && route !== "/api/agents/:id") expect(consoleHaRoute("PUT", concrete)).toBe(false);
  }
  expect(consoleHostRoute("GET", "/api/widgets/claude-swap")).toBeDefined();
  expect(consoleHostRoute("GET", "/api/widgets/spend-guard")).toBeDefined();
  expect(consoleHostRoute("GET", "/api/widgets/agents")).toBeUndefined();
  const hostBound = doc.split("### Host-bound and process-bound API")[1]!.split("## Host filesystem access")[0]!;
  const denied = [...hostBound.matchAll(/^\| `(\w+) (\/[^\x60]+)` \|/gm)];
  expect(denied).toHaveLength(19);
  const server = app({ ha: shared });
  for (const [, method, route] of denied) {
    const path = route!.replace(/:\w+/g, "sample");
    expect(consoleHostRoute(method!, path)).toBeUndefined();
    const response = await server.request(path, {
      method,
      headers: { ...headers, "X-AIS-Console": "1" },
      ...(method === "POST" ? { body: JSON.stringify({ identity: accountName }) } : {}),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    if (path !== "/api/auth/refresh" && path !== "/api/auth/kimi-refresh") {
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "this route is unavailable on the portable console" });
    }
  }
});

test("HA identity, pool, limits and auth readers use shared rows and redact credentials", async () => {
  const fake = fixture();
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry, env: { AIS_CONSOLE_USAGE_ZONE: "Asia/Bangkok" } });
  const registry = await getJson(server, "/api/identities");
  const gemini = registry.registries.find((entry: { toolName: string }) => entry.toolName === "gemini");
  expect(gemini.identities.find((entry: { name: string }) => entry.name === "agent-pool").swapPool.accounts).toEqual([accountName]);
  const pools = await getJson(server, "/api/pools/usage");
  expect(pools.gatewayOnly).toBe(true);
  expect(pools.pools.find((entry: { tool: string }) => entry.tool === "claude").members).toEqual([
    { name: accountName, allowed: true, account: { source: "gateway-member", email: "member@example.test", accountId: "sample-account" } },
  ]);
  const limits = await getJson(server, "/api/limits?tool=claude&identity=sample-alias&raw=1&refresh=1");
  expect(limits.results[0]).toMatchObject({ identity: { name: accountName, label: member.label }, windows: [{ usedPercent: 25 }] });
  expect(limits.results[0].providerBody).toEqual({ five_hour: { utilization: 25 } });
  const limitQuery = fake.calls.find(({ url }) => url.pathname.endsWith("/limits"))!.url.searchParams;
  expect(Object.fromEntries(limitQuery)).toEqual({ provider: "claude", identity: accountName, fresh: "1", body: "1" });
  const auth = await getJson(server, "/api/auth");
  expect(auth.entries).toContainEqual(expect.objectContaining({ toolName: "claude", identity: accountName, state: "ok", expiresAt: stamp }));
  expect(auth.entries).toContainEqual(expect.objectContaining({ toolName: "claude", identity: "old-user", state: "retired" }));
  expect((await getJson(server, "/api/auth/refresh")).hostAvailable).toBe(false);
});

test("HA dashboard concurrency route returns 200 with shared gateway series", async () => {
  const fake = fixture();
  fake.payload["/usage/concurrency"] = {
    asOf: stamp,
    range: "24h",
    granularity: "1h",
    since: "2026-12-26T00:00:00.000Z",
    until: "2026-12-27T00:00:00.000Z",
    bucketMs: 3600_000,
    rangePeak: 2,
    rangePeakAt: "2026-12-26T23:00:00.000Z",
    averagePeak: 1.5,
    totalSessions: 2,
    truncated: false,
    coveredFrom: null,
    buckets: [
      { ts: "2026-12-26T22:00:00.000Z", endTs: "2026-12-26T23:00:00.000Z", peak: 1, sessions: 1 },
      { ts: "2026-12-26T23:00:00.000Z", endTs: "2026-12-27T00:00:00.000Z", peak: 2, sessions: 2 },
    ],
  };
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const body = await getJson(server, "/api/dashboard/concurrency?range=24h&granularity=1h");
  expect(body).toMatchObject({
    error: null,
    range: "24h",
    granularity: "1h",
    rangePeak: 2,
    averagePeak: 1.5,
    truncated: false,
  });
  expect(body.buckets).toHaveLength(2);
});

test("HA dashboard concurrency route returns 503 on upstream 502 and malformed gateway payload", async () => {
  const fakeOutage = fixture();
  fakeOutage.outages.add("/usage/concurrency");
  const serverOutage = app({ ha: shared, gatewayRegistry: fakeOutage.gatewayRegistry });
  const res502 = await serverOutage.request("/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
  expect(res502.status).toBe(503);

  const fakeBad = fixture();
  fakeBad.payload["/usage/concurrency"] = {
    asOf: stamp,
    range: "24h",
    granularity: "1h",
    since: "2026-12-26T00:00:00.000Z",
    until: "2026-12-27T00:00:00.000Z",
    bucketMs: 3600_000,
    rangePeak: 0,
    rangePeakAt: null,
    averagePeak: 0,
    totalSessions: 9,
    truncated: false,
    coveredFrom: null,
    buckets: [],
  };
  const serverBad = app({ ha: shared, gatewayRegistry: fakeBad.gatewayRegistry });
  const resBad = await serverBad.request("/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
  expect(resBad.status).toBe(503);

  const validBase = {
    asOf: stamp,
    range: "24h",
    granularity: "1h",
    since: "2026-12-26T00:00:00.000Z",
    until: "2026-12-27T00:00:00.000Z",
    bucketMs: 3600_000,
    rangePeak: 2,
    rangePeakAt: "2026-12-26T23:00:00.000Z",
    averagePeak: 1.5,
    totalSessions: 2,
    truncated: false,
    coveredFrom: null,
    buckets: [
      { ts: "2026-12-26T22:00:00.000Z", endTs: "2026-12-26T23:00:00.000Z", peak: 1, sessions: 1 },
      { ts: "2026-12-26T23:00:00.000Z", endTs: "2026-12-27T00:00:00.000Z", peak: 2, sessions: 2 },
    ],
  };
  for (const invalidPatch of [
    { truncated: true, coveredFrom: "0" },
    { truncated: true, coveredFrom: "2026-02-31T00:00:00Z" },
    { truncated: true, coveredFrom: "2026-12-25T23:59:59.000Z" },
    { truncated: true, coveredFrom: "2026-12-27T00:00:01.000Z" },
    { truncated: "true", coveredFrom: "2026-12-26T12:00:00.000Z" },
  ]) {
    const fakeInvalid = fixture();
    fakeInvalid.payload["/usage/concurrency"] = { ...validBase, ...invalidPatch };
    const serverInvalid = app({ ha: shared, gatewayRegistry: fakeInvalid.gatewayRegistry });
    const resInvalid = await serverInvalid.request("/api/dashboard/concurrency?range=24h&granularity=1h", { headers });
    expect(resInvalid.status).toBe(503);
  }
});

test("HA usage carries gateway costs, uses one zone and resolves series selectors", async () => {
  const fake = fixture();
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry, env: { AIS_CONSOLE_USAGE_ZONE: revision.zone } });
  fake.payload["/usage/models"] = { models: [{ ...row, estCostUsd: 99 }] };
  const usage = await getJson(server, "/api/usage");
  expect(usage.results[0]).toMatchObject({ identity: { label: member.label }, report: { totalCost: row.estCostUsd } });
  fake.files.push(pricingRow());
  const series = await server.request("/api/usage/series", { headers });
  expect(series.status).toBe(200);
  expect(await series.json()).toMatchObject({
    zone: revision.zone,
    columns: { cost: [1.25], messages: [2], input: [40], output: [10] },
    counterEvidence: expect.arrayContaining([expect.objectContaining({ observedInputEstimateUsd: 677_937 * 8 / 1_000_000 })]),
  });
  const again = await server.request("/api/usage/series", { headers: { ...headers, "if-none-match": series.headers.get("etag")! } });
  expect(again.status).toBe(304);
  const breakdown = await getJson(server, "/api/usage/breakdown/series?identity=claude.sample-alias&pool=claude.sample-pool");
  expect(breakdown.totals.costUsd).toBe(row.estCostUsd);
  expect(await getJson(server, "/api/usage/projects")).toMatchObject({ source: "gateway-ledger",
    rows: [{ cost: 1.25, messages: 2, input: 40, output: 10, model: row.model, app: row.app }] });
  expect(fake.calls.some(({ url }) => /usage\/(history|models)/.test(url.pathname))).toBe(false);
  expect(fake.calls.filter(({ url }) => url.pathname.endsWith("/usage/projects/daily"))).toHaveLength(1);
  expect(fake.calls.filter(({ url }) => url.pathname.endsWith("/usage/projects/daily"))
    .every(({ url }) => url.searchParams.get("by") === "detail")).toBe(true);
});

test("HA project session drilldown forwards the unattributed project and report filters", async () => {
  const fake = fixture();
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const result = await server.request("/api/usage/projects/sessions?project=&from=2026-12-01&to=2026-12-02&provider=claude&identity=fixture-account&zone=Asia%2FBangkok&offset=50", { headers });
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ slices: [], nextOffset: null });
  const call = fake.calls.find(({ url }) => url.pathname.endsWith("/usage/projects/sessions"));
  expect(Object.fromEntries(call!.url.searchParams)).toEqual({
    project: "", from: "2026-12-01", to: "2026-12-02", provider: "claude",
    identity: "fixture-account", zone: "Asia/Bangkok", offset: "50",
  });
});

// The fixture must not depend on the real clock: the ledger series compares `rolledThrough` (a day) with today.
afterEach(() => setSystemTime());
for (const [label, offsetDays] of [["fixture date", 0], ["+3 days", 3], ["+40 days", 40]] as const) {
  test(`HA breakdown series and usage answer 200 at a fake clock: ${label}`, async () => {
    setSystemTime(new Date(Date.parse(stamp) + offsetDays * 86_400_000));
    const fake = fixture();
    const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry, env: { AIS_CONSOLE_USAGE_ZONE: revision.zone } });
    expect((await getJson(server, "/api/usage")).results[0]).toMatchObject({ report: { totalCost: row.estCostUsd } });
    const breakdown = await getJson(server, "/api/usage/breakdown/series?identity=claude.sample-alias&pool=claude.sample-pool");
    expect(breakdown.totals.costUsd).toBe(row.estCostUsd);
    expect((await getJson(server, "/api/usage/breakdown/series")).source).toBe("gateway-ledger");
  });
}

test("HA pricing returns its retryable 503 when a cold snapshot store is unreachable", async () => {
  const fake = fixture();
  fake.unreachableRows.add(pricingPath);
  const server = app({ ha: shared, gatewayModels: fake.gatewayModels });
  const response = await server.request("/api/pricing", { headers });
  expect(fake.fileReads).toEqual([[pricingPath]]);
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("5");
  expect(await response.json()).toEqual({ error: "catalogue_unavailable" });
});

test("HA usage series returns 503 when a cold snapshot store is unreachable", async () => {
  const fake = fixture();
  fake.unreachableRows.add(pricingPath);
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const response = await server.request("/api/usage/series", { headers });
  expect(fake.fileReads).toContainEqual([pricingPath]);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "the console shared source is unavailable" });
});

test("HA pricing serves a warm snapshot marked stale when the store is unreachable", async () => {
  const fake = fixture();
  fake.files.push(pricingRow());
  const server = app({ ha: shared, gatewayModels: fake.gatewayModels });
  const fresh = await getJson(server, "/api/pricing");
  expect(fresh.stale).toBeUndefined();
  expect(fresh.models).toContainEqual(expect.objectContaining({ model: "subq-savant-1.4", inputPer1M: 8 }));

  fake.unreachableRows.add(pricingPath);
  const stale = await getJson(server, "/api/pricing");
  expect(fake.fileReads).toEqual([[pricingPath], [pricingPath]]);
  expect(stale).toMatchObject({
    stale: true, models: fresh.models, catalogueRevision: fresh.catalogueRevision, usageRevision: fresh.usageRevision,
  });
});

const hostPriceGuardTest = "HA usage routes do not call the host price source or read its cache";
test(hostPriceGuardTest, async () => {
  // Bun normally turns off the singleton for tests. Boot it in HA mode in a separate process.
  if (process.env.AIS_HA_PRICE_GUARD_CHILD !== "1") {
    const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", hostPriceGuardTest], {
      env: {
        ...process.env, NODE_ENV: "production", AIS_CONSOLE_HA: "1", AIS_MODEL_PRICES: "on",
        AIS_MODEL_PRICES_CACHE: hostPriceCache, AIS_HA_PRICE_GUARD_CHILD: "1",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(code, stdout + stderr).toBe(0);
    expect(stdout + stderr).toContain("1 pass");
    return;
  }
  const source = modelPriceSource;
  expect(source).toBeDefined();
  const lookup = spyOn(source!, "lookup");
  const snapshot = spyOn(source!, "snapshot");
  const preload = spyOn(source!, "preload");
  const refresh = spyOn(source!, "refreshIfStale");
  const readFile = spyOn(fs, "readFileSync");
  const cacheReads = () => readFile.mock.calls.filter(([path]) => String(path).endsWith("/model-prices.json"));
  try {
    const fake = fixture();
    fake.files.push(pricingRow());
    const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry, gatewayModels: fake.gatewayModels });
    for (const path of [
      "/api/usage", "/api/usage/series", "/api/usage/breakdown/series", "/api/usage/projects",
      "/api/gateway/usage", "/api/pools/usage", "/api/models", "/api/pricing", "/api/sessions/gateway",
    ]) {
      await getJson(server, path);
      for (const method of [lookup, snapshot, preload, refresh]) expect(method, path).not.toHaveBeenCalled();
      expect(cacheReads(), path).toEqual([]);
    }
    // Prove the filesystem spy observes reads from the real singleton.
    source!.preload();
    expect(cacheReads()).toHaveLength(1);
  } finally {
    for (const spy of [lookup, snapshot, preload, refresh, readFile]) spy.mockRestore();
  }
});

for (const [path, upstream] of [
  ["/api/identities", "/store/files"],
  ["/api/limits", "/store/files/read"],
  ["/api/limits", "/limits"],
  ["/api/auth", "/logins/renewal"],
  ["/api/auth/refresh", "/logins/renewal"],
  ["/api/processes", "/apps"],
  ["/api/processes", "/store/files"],
  ["/api/browsers", "/browser/bindings"],
  ["/api/usage", "/usage/projects/daily"],
  ["/api/usage/series", "/usage/projects/daily"],
  ["/api/usage/series", "/store/files/read"],
  ["/api/pools/usage", "/usage/identities"],
  ["/api/usage/breakdown/series", "/usage/tools/revision"],
  ["/api/usage/breakdown/series", "/usage/tools/daily"],
  ["/api/usage/projects", "/usage/projects/daily"],
  ["/api/gateway/usage", "/usage"],
  ["/api/limits/auto-reset", "/limits/auto-reset"],
  ["/api/limits/claude/auto-reset", "/limits/claude/auto-reset"],
  ["/api/limits/pools/claude/sample-pool", "/limits/pools/claude/sample-pool"],
  ["/api/logs/resets", "/reset-log"],
  ["/api/models", "/models-check"],
  [`/api/models/${modelEntryId}`, "/models-check"],
  ["/api/sessions/gateway", "/usage/sessions"],
  ["/api/widgets/limits", "/limits"],
  ["/api/widgets/identities", "/store/files"],
  ["/api/events", "/store/files/read"],
] as const) {
  test(`${path} returns 503 when ${upstream} fails`, async () => {
    const fake = fixture();
    fake.outages.add(upstream);
    const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
    const response = await server.request(path, { headers });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(fixtureSecret);
    expect(fake.calls.some(({ url }) => url.pathname.endsWith(upstream))).toBe(true);
  });
}

test("invalid store envelopes and unreadable registry rows return 503", async () => {
  const fake = fixture();
  fake.files[0]!.cipher = "SYNTHETIC_FIXTURE-broken-cipher";
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  expect((await server.request("/api/identities", { headers })).status).toBe(503);
  fake.payload["/usage/projects/daily"] = { unrelated: [] };
  expect((await server.request("/api/usage/series", { headers })).status).toBe(503);
});

test("archive routes use the archive in HA even without cluster detection", async () => {
  const archive = {
    sessions: async () => ({ sessions: [], nodes: [{}] }),
    transcriptByRef: async () => ({ transcript: { turns: [] } }),
  } as unknown as TranscriptArchive;
  const server = app({ ha: shared, sessionsEnv: {}, transcripts: { archive } });
  expect(await getJson(server, "/api/sessions/tree")).toMatchObject({ source: "store", available: true });
  expect(await getJson(server, "/api/sessions/transcript?tool=claude&identity=sample-user&id=sample"))
    .toEqual({ transcript: { turns: [] }, cached: false, source: "store" });
  const absent = app({ ha: shared, transcripts: { archive: null } });
  for (const path of ["/api/sessions/tree", "/api/sessions/transcript?tool=claude&identity=sample-user&id=sample", "/api/transcripts/status", "/api/transcripts/sessions", "/api/transcripts/transcript"]) {
    expect((await absent.request(path, { headers })).status).toBe(503);
  }
});

const archiveSession: ArchiveSessionRow = {
  fileId: 1, node: "sample-node", tool: "claude", identity: accountName, projectKey: "sample-project",
  sessionId: "sample-session", relPath: "sample.jsonl", generation: 1, shippedBytes: 1, parts: 1,
  firstEventAtMs: null, lastEventAtMs: null, lastShippedAtMs: null, divergedGenerations: 0,
};
const archiveQuery = new URLSearchParams({
  node: archiveSession.node, project: archiveSession.projectKey,
  tool: archiveSession.tool, identity: archiveSession.identity, id: archiveSession.sessionId,
});
const archiveRef = new URLSearchParams({ tool: archiveSession.tool, identity: archiveSession.identity, id: archiveSession.sessionId });

for (const [path, upstream] of [
  ["/api/transcripts/status", "node status index"],
  ["/api/transcripts/sessions", "session index"],
  [`/api/transcripts/transcript?${archiveQuery}`, "object store"],
  [`/api/sessions/transcript?${archiveRef}`, "object store"],
] as const) {
  test(`${path.split("?")[0]} returns 503 when the archive ${upstream} fails`, async () => {
    const calls: string[] = [];
    const fail = async (name: typeof upstream): Promise<never> => {
      calls.push(name);
      if (name === "object store") throw new ObjectStoreError("get", "Unavailable");
      throw new Error(fixtureSecret);
    };
    const index: ArchiveReadStore = {
      nodes: async () => upstream === "node status index" ? fail(upstream) : [],
      sessions: async () => upstream === "session index" ? fail(upstream) : [archiveSession],
      session: async () => archiveSession,
      sessionById: async () => archiveSession,
      partByObjectKey: async () => undefined,
      partByFileOffset: async () => undefined,
      find: async () => archiveSession,
      parts: async () => [{
        startOffset: 0, endOffset: 1, plainBytes: 1, objectBytes: 1, objectKey: "sample-part",
        sha256: "", storedSha256: null, encrypted: false,
      }],
      ledger: async () => [],
    };
    const archive = new TranscriptArchive(index, {
      get: () => fail("object store"),
      put: async () => { throw new Error("Unexpected archive write"); },
      exists: async () => false,
    });
    const response = await app({ ha: shared, transcripts: { archive } }).request(path, { headers });
    expect(calls).toEqual([upstream]);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "the console shared source is unavailable" });
  });
}

const extensionRedirect = "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/cb";
const browserPath = `/browser/authorize?${new URLSearchParams({ redirect_uri: extensionRedirect, state: "fixture-state" })}`;

test("browser pairing revalidates the form target against shared state on a second replica", async () => {
  const fake = fixture();
  const pairingCalls: string[] = [];
  const browserAuth: BrowserAuthConfig = {
    proxyUrl: "https://gateway.example.test",
    relayUrl: "wss://gateway.example.test",
    adminUrl: admin.url, adminToken,
    extensionIds: ["abcdefghijklmnopabcdefghijklmnop"],
    fetch: (async (input: string) => {
      const path = new URL(input).pathname;
      pairingCalls.push(path);
      if (path.endsWith("/pair")) return Response.json({ code: "SYNTHETIC_FIXTURE-code", pollSecret: "SYNTHETIC_FIXTURE-poll" });
      if (path.endsWith("/approve")) return Response.json({ ok: true });
      return Response.json({ token: "SYNTHETIC_FIXTURE-binding", binding: "sample", target: { kind: "pool", pool: "sample-pool" } });
    }) as typeof fetch,
  };
  const first = app({ ha: shared, browserAuth, gatewayRegistry: fake.gatewayRegistry });
  const second = app({ ha: shared, browserAuth, gatewayRegistry: fake.gatewayRegistry });
  expect((await first.request(browserPath, { headers: { host: headers.host } })).status).toBe(401);
  const page = await first.request(browserPath, { headers });
  expect(page.status).toBe(200);
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;
  expect(await page.text()).toContain("sample-pool");
  const post = (target: string, provider: string, field = csrf) => second.request("/browser/authorize", {
    method: "POST", headers: { ...headers, cookie },
    body: new URLSearchParams({ redirect_uri: extensionRedirect, state: "fixture-state", csrf: field, target, provider, action: "approve" }),
  });
  expect((await post("pool:sample-pool", "claude", "wrong")).status).toBe(403);
  expect((await post("pool:sample-pool", "codex")).status).toBe(400);
  expect((await post("identity:old-user", "any")).status).toBe(400);
  expect(pairingCalls).toEqual([]);
  fake.outages.add("/store/files");
  expect((await post("pool:sample-pool", "claude")).status).toBe(503);
  fake.outages.clear();
  expect((await post("pool:sample-pool", "claude")).status).toBe(302);
  expect(pairingCalls).toHaveLength(3);
});

test("local identity, agents, limits, auth and project responses match the original handlers", async () => {
  const registries = { registries: [{ toolName: "claude" as const, path: ".claude/identities.json", identities: [] }] };
  const gateway = { state: "ok" as const, logins: [] };
  const agents = { source: "gateway-sessions", total: 0, asOf: stamp } as GatewayAgentsDto;
  const limitPayload = { results: [], cached: false, fetchedAt: stamp };
  const scan = spyOn(workers, "runScanIsolated").mockResolvedValue({ ok: true, payload: limitPayload });
  try {
    const projects = mapGatewayProjectsDaily({ ...revision, rows: [] })!;
    const local = app({
      registries: async () => registries,
      gatewayAgents: async () => agents,
      gatewayRenewal: async () => gateway,
      poolKeys: async () => new Set(),
      gatewayLimits: async () => ({ configured: false, rows: [] }),
      gatewayProjectsDaily: async () => ({ configured: true, view: projects }),
      gatewayRegistry: { enabled: false },
    });
    const legacy = new Hono();
    legacy.get("/api/identities", (c) => c.json(registries));
    legacy.get("/api/processes", (c) => c.json({ gateway: agents }));
    legacy.get("/api/limits", (c) => c.json(limitPayload));
    legacy.get("/api/auth", async (c) => {
      const status = await authStatus([], [], async () => gateway);
      return c.json({ ...status, entries: [...status.entries] });
    });
    legacy.get("/api/auth/refresh", (c) => c.json({ results: [], gateway, rows: buildRenewalRows([], gateway, new Set()) }));
    legacy.get("/api/usage/projects", (c) => c.json(buildLedgerProjects(projects)));
    for (const route of legacy.routes) {
      expect(await (await local.request(route.path, { headers })).text()).toBe(await (await legacy.request(route.path)).text());
    }
  } finally {
    scan.mockRestore();
  }
});

test("local browser validation, models and session fallback keep their original response bodies", async () => {
  const config = { proxyUrl: "https://gateway.example.test", relayUrl: "wss://gateway.example.test", adminUrl: admin.url, adminToken, extensionIds: [] };
  const gatewayModels = { adminConfig: async () => admin, fetch: Object.assign(async () => Response.json({ generatedAt: stamp, entries: [] }), { preconnect: fetch.preconnect }) };
  const local = app({ browserAuth: config, gatewayModels, sessionsEnv: {}, sessionScan: async <T>() => ({ ok: true, payload: { tools: [] } as T }) });
  const legacy = new Hono();
  mountBrowserAuthorize(legacy, config);
  registerGatewayModels(legacy, gatewayModels);
  legacy.get("/api/sessions/tree", (c) => c.json({ tools: [] }));
  for (const path of ["/browser/authorize", "/api/models", "/api/sessions/tree"]) {
    const current = await local.request(path, { headers });
    const original = await legacy.request(path);
    expect(current.status).toBe(original.status);
    expect(await current.text()).toBe(await original.text());
  }
  expect((await storeTree({ archive: null }, { days: 3, active: false })).available).toBe(false);
});

test("local usage, usage series, breakdown and pool responses match the original handlers", async () => {
  const usage = { results: [], generatedAt: stamp, stale: false, pending: false };
  const pools = {
    todayKey: day, weekStartKey: day, pools: [],
    gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } },
  };
  const tools = mapGatewayToolsDaily({ ...revision, rows: [] })!;
  const scan = spyOn(workers, "runScanIsolated").mockResolvedValue({ ok: true, payload: usage });
  try {
    const local = app({
      gatewayModelUsage: async () => ({ configured: false, rows: [] }),
      gatewayToolsDaily: async () => ({ configured: true, view: tools }),
      gatewayToolsRevision: async () => ({ configured: true, revision }),
      poolsUsage: async () => pools,
      usagePools: async () => new Map(),
      usageZone: () => revision.zone,
    });
    const legacy = new Hono();
    legacy.get("/api/usage", (c) => c.json(usage));
    legacy.get("/api/usage/series", (c) => {
      const currentAt = new Date(c.req.header("X-Test-Series-Time")!);
      return new Response(encodeUsageSeries(buildUsageSeries({ payload: usage, zone: usageBucketZone(), now: currentAt })).body);
    });
    legacy.get("/api/usage/breakdown/series", (c) => {
      const query = { identity: [], pool: [] };
      c.header("ETag", ledgerEtag(revision, query, undefined, revision.zone));
      return c.json(buildLedgerSeries(query, tools, { consoleZone: revision.zone }));
    });
    legacy.get("/api/pools/usage", (c) => c.json(pools));
    for (const route of legacy.routes) {
      const current = await local.request(route.path, { headers });
      expect(current.status).toBe(200);
      const text = await current.text();
      const baseline = await legacy.request(route.path, {
        headers: route.path === "/api/usage/series" ? { "X-Test-Series-Time": JSON.parse(text).generatedAt } : {},
      });
      expect(text).toBe(await baseline.text());
      if (route.path.endsWith("/breakdown/series")) expect(current.headers.get("etag")).toBe(baseline.headers.get("etag"));
    }
  } finally {
    scan.mockRestore();
  }
});

test("local widgets and the first event frame match the original handlers", async () => {
  const widgets = new WidgetService({
    limits: async () => ({ results: [] }),
    auth: async () => ({ entries: [] }),
    gatewayAgents: async () => ({ source: "gateway-sessions", total: 0, asOf: stamp } as GatewayAgentsDto),
    gatewayUsage: async () => ({ configured: true, rows: [] }),
  }, () => new Date(stamp));
  const stop = new AbortController();
  const local = app({ widgets, consoleEventSignal: stop.signal });
  const legacy = new Hono();
  const empty = { load: async () => ({}), intervalMs: 60_000 };
  const events = new ConsoleEvents({
    limits: empty, usage: empty, "usage-series": empty, "pools-usage": empty,
    "gateway-usage": empty, "usage-projects": empty, "usage-breakdown": empty, "auto-reset": empty,
  }, stop.signal);
  legacy.get("/api/events", (c) => events.stream(c));
  legacy.get("/api/widgets", (c) => c.json(widgets.list()));
  legacy.get("/api/widgets/limits", async (c) => {
    const panel = await widgets.get("limits");
    return c.json(panel.body, panel.status);
  });
  try {
    for (const path of ["/api/widgets", "/api/widgets/limits"]) {
      expect(await (await local.request(path, { headers })).text()).toBe(await (await legacy.request(path)).text());
    }
    const current = await local.request("/api/events", { headers });
    const original = await legacy.request("/api/events");
    expect(current.headers.get("cache-control")).toBe(original.headers.get("cache-control"));
    expect(await current.body!.getReader().read()).toEqual(await original.body!.getReader().read());
  } finally {
    stop.abort();
  }
});

test("both HA widget listeners dispatch only the two host panels", async () => {
  const fake = fixture();
  const host = { url: "https://host.example.test", token: "SYNTHETIC_FIXTURE-host-bearer" };
  const deps = { token, port: 47129, startedAt: Date.now(), env: {}, allowedHosts: new Set([headers.host]),
    ha: { ...shared, host }, gatewayRegistry: fake.gatewayRegistry };
  const widgetService = createWidgetService(deps);
  const server = createApp({ ...deps, widgets: widgetService });
  const forwarded: string[] = [];
  const fetchHost = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(host.url);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${host.token}`);
    forwarded.push(url.pathname);
    return Response.json({ error: "host panel unavailable" }, { status: 503 });
  }, { preconnect: fetch.preconnect }));
  try {
    const readWidget = (path: string) => widgetsListenerFetch(widgetService, new Request(`https://${headers.host}${path}`, { headers }), deps.allowedHosts, true);
    for (const id of ["claude-swap", "spend-guard"]) {
      const path = `/api/widgets/${id}`;
      for (const response of [await server.request(path, { headers }), await readWidget(path)]) {
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "host panel unavailable" });
      }
    }
    expect((await server.request("/api/widgets/limits", { headers })).status).toBe(200);
    expect((await readWidget("/api/widgets/limits")).status).toBe(200);
    expect(forwarded).toEqual([
      "/api/widgets/claude-swap", "/api/widgets/claude-swap",
      "/api/widgets/spend-guard", "/api/widgets/spend-guard",
    ]);
  } finally {
    fetchHost.mockRestore();
  }
});

test("HA Console /api/auth reports expired grokbuild keys as expired, never ok", async () => {
  const fake = fixture();
  fake.files.push(
    wireRow(registryStorePath("grokbuild"), "derived", null, {
      version: 1,
      identities: [
        { name: "live-gb", label: "Live GB", configDir: "/synthetic/gb-live" },
        { name: "expired-gb", label: "Expired GB", configDir: "/synthetic/gb-expired" },
      ],
    }),
    wireRow(".ais/gateway-members/grokbuild/live-gb/api-key.json", "login", "grokbuild/live-gb", {
      apiKey: "cur_SYNTHETIC_FIXTURE_ha_live_key",
      apiKeyExpiresAtMs: Date.now() + 3_600_000,
    }),
    wireRow(".ais/gateway-members/grokbuild/expired-gb/api-key.json", "login", "grokbuild/expired-gb", {
      apiKey: "cur_SYNTHETIC_FIXTURE_ha_expired_key",
      apiKeyExpiresAtMs: 1_000,
    }),
  );
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const body = await getJson(server, "/api/auth") as { entries: Array<{ toolName: string; identity: string; state: string; detail: string }> };
  const live = body.entries.find((e) => e.toolName === "grokbuild" && e.identity === "live-gb");
  const expired = body.entries.find((e) => e.toolName === "grokbuild" && e.identity === "expired-gb");
  expect(live?.state).toBe("ok");
  expect(live?.detail).toContain("Grok Build API key");
  expect(expired?.state).toBe("expired");
  expect(expired?.detail).toContain("expired");
});

test("HA Console /api/auth reports Claude grantedScopes and missingScopes without leaking tokens", async () => {
  const fake = fixture();
  fake.files.push(
    wireRow(registryStorePath("claude"), "derived", null, {
      version: 1,
      identities: [
        { name: "old-scope", label: "Old Scope", configDir: "/synthetic/claude-old" },
        { name: "voice-ready", label: "Voice Ready", configDir: "/synthetic/claude-voice" },
      ],
    }),
    wireRow(".ais/gateway-members/claude/old-scope/.credentials.json", "login", "claude/old-scope", {
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_ha_old",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_ha_old",
        expiresAt: Date.now() + 3_600_000,
        scopes: ["user:profile", "user:inference"],
      },
    }),
    wireRow(".ais/gateway-members/claude/voice-ready/.credentials.json", "login", "claude/voice-ready", {
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_ha_voice",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_ha_voice",
        expiresAt: Date.now() + 3_600_000,
        scopes: ["user:profile", "user:inference", "user:voice"],
      },
    }),
  );
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const res = await server.request("/api/auth", { headers });
  expect(res.status).toBe(200);
  const raw = await res.text();
  expect(raw).not.toContain("SYNTHETIC_FIXTURE_ha_old");
  expect(raw).not.toContain("SYNTHETIC_FIXTURE_ha_voice");
  const body = JSON.parse(raw) as {
    entries: Array<{
      toolName: string;
      identity: string;
      grantedScopes?: string[];
      missingScopes?: string[];
      needsReauthReason?: string;
    }>;
  };
  const oldEntry = body.entries.find((e) => e.toolName === "claude" && e.identity === "old-scope");
  const voiceEntry = body.entries.find((e) => e.toolName === "claude" && e.identity === "voice-ready");
  expect(oldEntry?.grantedScopes).toEqual(["user:profile", "user:inference"]);
  expect(oldEntry?.missingScopes).toEqual(["user:voice"]);
  expect(oldEntry?.needsReauthReason).toContain("user:voice");
  expect(voiceEntry?.grantedScopes).toEqual(["user:profile", "user:inference", "user:voice"]);
  expect(voiceEntry?.missingScopes).toBeUndefined();
  expect(voiceEntry?.needsReauthReason).toBeUndefined();
});

test("HA Console /api/auth prefers live gateway renewal scopes when present", async () => {
  const fake = fixture();
  fake.files.push(
    wireRow(".ais/gateway-members/claude/sample-user/.credentials.json", "login", "claude/sample-user", {
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_ha_old2",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_ha_old2",
        expiresAt: Date.now() + 3_600_000,
        scopes: ["user:profile", "user:inference"],
      },
    }),
  );
  fake.payload["/logins/renewal"] = {
    logins: [
      {
        provider: "claude",
        identity: accountName,
        renewedBy: "gateway",
        lastRefreshAt: "2026-11-23T12:00:00Z",
        lastRefreshReplica: "gw-0",
        lastError: null,
        expiresAt: "2026-11-23T18:23:00Z",
        nextRefreshAt: "2026-11-23T17:00:00Z",
        revoked: false,
        scopes: ["user:profile", "user:inference", "user:voice"],
      },
    ],
  };
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry });
  const res = await server.request("/api/auth", { headers });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    entries: Array<{ toolName: string; identity: string; grantedScopes?: string[]; missingScopes?: string[]; needsReauthReason?: string }>;
  };
  const entry = body.entries.find((e) => e.toolName === "claude" && e.identity === accountName);
  expect(entry?.grantedScopes).toEqual(["user:profile", "user:inference", "user:voice"]);
  expect(entry?.missingScopes).toBeUndefined();
  expect(entry?.needsReauthReason).toBeUndefined();
});

test("HA Console admits voice read and write routes", async () => {
  for (const path of [
    "/api/voice/config",
    "/api/voice/codex/voices",
    "/api/voice/t3/environments",
    "/api/voice/t3/projects",
    "/api/voice/t3/threads/thr-1",
  ]) {
    expect(consoleHaRoute("GET", path)).toBe(true);
    expect(consoleHaRoute("POST", path)).toBe(false);
  }
  expect(consoleHaRoute("GET", "/api/voice/t3/threads")).toBe(true);
  expect(consoleHaRoute("POST", "/api/voice/t3/threads")).toBe(true);
  expect(consoleHaRoute("DELETE", "/api/voice/t3/threads")).toBe(false);
  for (const path of [
    "/api/voice/session",
    "/api/voice/codex/offer",
    "/api/voice/t3/threads/thr-1/send",
  ]) {
    expect(consoleHaRoute("POST", path)).toBe(true);
    expect(consoleHaRoute("GET", path)).toBe(false);
    expect(consoleHaRoute("DELETE", path)).toBe(false);
  }
  const server = app({
    ha: shared,
    voice: {
      adminConfig: async () => undefined,
      proxyUrl: async () => undefined,
      t3Config: async () => undefined,
    },
  });
  const cfg = await getJson(server, "/api/voice/config") as { providers: Array<{ id: string }>; gatewayConfigured: boolean };
  expect(cfg.gatewayConfigured).toBe(false);
  expect(cfg.providers.map((p) => p.id)).toEqual(["grok", "gemini", "codex", "claude", "personaplex"]);

  const sessionRes = await server.request("/api/voice/session", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "X-AIS-Console": "1" },
    body: JSON.stringify({ provider: "personaplex" }),
  });
  // Admitted by HA router; reaches the voice handler which reports 503 when unconfigured
  expect(sessionRes.status).toBe(503);
  expect(await sessionRes.json()).toEqual({ error: "gateway admin or proxy URL is not configured for voice sessions" });

  // OAuth-pool voice providers fail closed with 403 even before gateway config is checked
  const oauthSessionRes = await server.request("/api/voice/session", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "X-AIS-Console": "1" },
    body: JSON.stringify({ provider: "grok" }),
  });
  expect(oauthSessionRes.status).toBe(403);

  // When gateway is configured in HA mode, /api/voice/config only exposes dedicated ais-voice-<provider> apps.
  const configuredServer = app({
    ha: shared,
    voice: {
      adminConfig: async () => ({ url: "https://admin.example.com", token: "admin-SYNTHETIC_FIXTURE" }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      t3Config: async () => undefined,
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://admin.example.com/apps") {
          return Response.json({
            apps: [
              { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
              { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
              { name: "t3-claude-solo", provider: "claude", target: { kind: "pin", identity: "solo" }, state: "active" },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch,
    },
  });
  const haCfg = (await getJson(configuredServer, "/api/voice/config")) as {
    apps: Array<{ name: string; provider: string; target?: unknown; state?: string }>;
  };
  expect(haCfg.apps).toEqual([
    { name: "ais-voice-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
  ]);
});

test("HA Console admits /api/voice/agents CRUD routes and fails closed with 503 without Postgres URL", async () => {
  expect(consoleHaRoute("GET", "/api/voice/agents")).toBe(true);
  expect(consoleHaRoute("POST", "/api/voice/agents")).toBe(true);
  expect(consoleHaRoute("PUT", "/api/voice/agents/agent-1")).toBe(true);
  expect(consoleHaRoute("DELETE", "/api/voice/agents/agent-1")).toBe(true);
  expect(consoleHaRoute("PUT", "/api/voice/agents")).toBe(false);
  expect(consoleHaRoute("DELETE", "/api/voice/agents")).toBe(false);

  const server = app({
    ha: shared,
    env: { AIS_CONSOLE_HA: "1" },
  });

  const validBody = JSON.stringify({
    name: "HA Voice Agent",
    provider: "grok",
    model: "grok-voice-realtime",
    voice: "Eve",
  });

  const getRes = await server.request("/api/voice/agents", { headers });
  expect(getRes.status).toBe(503);
  expect(await getRes.json()).toEqual({ error: "the console shared source is unavailable" });

  const postRes = await server.request("/api/voice/agents", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "X-AIS-Console": "1" },
    body: validBody,
  });
  expect(postRes.status).toBe(503);
  expect(await postRes.json()).toEqual({ error: "voice agents database URL is required in console HA mode" });

  const putRes = await server.request("/api/voice/agents/agent-1", {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json", "X-AIS-Console": "1" },
    body: validBody,
  });
  expect(putRes.status).toBe(503);
  expect(await putRes.json()).toEqual({ error: "voice agents database URL is required in console HA mode" });

  const delRes = await server.request("/api/voice/agents/agent-1", {
    method: "DELETE",
    headers: { ...headers, "X-AIS-Console": "1" },
  });
  expect(delRes.status).toBe(503);
  expect(await delRes.json()).toEqual({ error: "voice agents database URL is required in console HA mode" });
});

test("HA mode allowlists POST /api/voice/web/search and POST /api/voice/web/fetch", () => {
  expect(consoleHaRoute("POST", "/api/voice/web/search")).toBe(true);
  expect(consoleHaRoute("POST", "/api/voice/web/fetch")).toBe(true);
  expect(consoleHaRoute("GET", "/api/voice/web/search")).toBe(false);
  expect(consoleHaRoute("GET", "/api/voice/web/fetch")).toBe(false);
});

test("HA Console admits /api/agents portable registry routes and fails closed with 503 without Postgres URL", async () => {
  expect(consoleHaRoute("GET", "/api/agents")).toBe(true);
  expect(consoleHaRoute("GET", "/api/agents/export")).toBe(true);
  expect(consoleHaRoute("GET", "/api/agents/Ara")).toBe(true);
  expect(consoleHaRoute("POST", "/api/agents")).toBe(true);
  expect(consoleHaRoute("PUT", "/api/agents/agent-1")).toBe(true);
  expect(consoleHaRoute("DELETE", "/api/agents/agent-1")).toBe(true);
  expect(consoleHaRoute("PUT", "/api/agents")).toBe(false);
  expect(consoleHaRoute("DELETE", "/api/agents")).toBe(false);

  const server = app({
    ha: shared,
    env: { AIS_CONSOLE_HA: "1" },
  });

  const getRes = await server.request("/api/agents", { headers });
  expect(getRes.status).toBe(503);
  const exportRes = await server.request("/api/agents/export", { headers });
  expect(exportRes.status).toBe(503);
});
