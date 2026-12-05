import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { encryptFile, type HomeFileKind } from "../../src/gateway/home-store.ts";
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
import type { TranscriptArchive } from "../../src/server/transcripts/archive.ts";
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
const revision = { zone: "Asia/Bangkok", rolledThrough: stamp, updatedAt: stamp, toolDataFrom: day, projectDataFrom: day, backfilled: false };
const fixtureSecret = "SYNTHETIC_FIXTURE-must-not-leak";
const pricingPath = "console/pricing/snapshot-v1.json";

function app(extras: Partial<ConsoleAppDeps> = {}) {
  return createApp({ token, port: 47129, startedAt: Date.now(), env: {}, allowedHosts: new Set([headers.host]), ...extras });
}

function wireRow(path: string, kind: HomeFileKind, account: string | null, json: unknown) {
  const cipher = encryptFile(storeKey, path, Buffer.from(JSON.stringify(json))).toString("base64");
  return { path, kind, account, version: 1, cipher };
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
    "/models-check": { generatedAt: stamp, entries: [] },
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
    "/usage/sessions": { sessions: [] },
  };
  const calls: Array<{ url: URL; method: string }> = [];
  const outages = new Set<string>();
  const fetchAdmin = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    expect(url.origin).toBe(new URL(admin.url).origin);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${adminToken}`);
    const path = url.pathname.replace(/^\/admin/, "");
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
      return Response.json({ files: files.filter((entry) => body.paths.includes(entry.path)) });
    }
    expect(method).toBe("GET");
    return path in payload ? Response.json(payload[path]) : new Response(null, { status: 404 });
  }) as typeof fetch;
  return { files, payload, calls, outages, gatewayRegistry: { fetch: fetchAdmin } };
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
    if (admitted) expect(consoleHaRoute("PUT", concrete)).toBe(false);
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

test("HA usage carries gateway costs, uses one zone and resolves series selectors", async () => {
  const fake = fixture();
  const server = app({ ha: shared, gatewayRegistry: fake.gatewayRegistry, env: { AIS_CONSOLE_USAGE_ZONE: revision.zone } });
  const usage = await getJson(server, "/api/usage");
  expect(usage.results[0]).toMatchObject({ identity: { label: member.label }, report: { totalCost: row.estCostUsd } });
  fake.files.push(wireRow(pricingPath, "derived", null, {
    refreshAfter: 1,
    snapshot: {
      prices: { fetchedAt: 1, prices: { "subq-savant-1.4": [8, 20, 1, 2] } },
      pricesRefreshAfter: 2,
      catalogue: { revision: stamp, models: [] },
      usage: { revision: stamp, zone: revision.zone, models: [] },
    },
  }));
  const series = await server.request("/api/usage/series", { headers });
  expect(series.status).toBe(200);
  expect(await series.json()).toMatchObject({
    zone: revision.zone,
    counterEvidence: expect.arrayContaining([expect.objectContaining({ observedInputEstimateUsd: 677_937 * 8 / 1_000_000 })]),
  });
  const again = await server.request("/api/usage/series", { headers: { ...headers, "if-none-match": series.headers.get("etag")! } });
  expect(again.status).toBe(304);
  const breakdown = await getJson(server, "/api/usage/breakdown/series?identity=claude.sample-alias&pool=claude.sample-pool");
  expect(breakdown.totals.costUsd).toBe(row.estCostUsd);
  expect((await getJson(server, "/api/usage/projects")).source).toBe("gateway-ledger");
  expect(fake.calls.filter(({ url }) => url.pathname.endsWith("/usage/models/daily"))
    .every(({ url }) => url.searchParams.get("tz") === revision.zone)).toBe(true);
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
  ["/api/usage", "/usage/history"],
  ["/api/usage/series", "/usage/models/daily"],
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
  ["/api/sessions/gateway", "/usage/sessions"],
  ["/api/widgets/limits", "/limits"],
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
  fake.payload["/usage/models"] = { unrelated: [] };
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
