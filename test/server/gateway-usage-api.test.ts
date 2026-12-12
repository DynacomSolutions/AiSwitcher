import { describe, expect, spyOn, test } from "bun:test";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const headers = { Host: "127.0.0.1:47129" };
const appWith = (extra: Partial<ConsoleAppDeps>) => createApp({ ...base, ...extra });

describe("GET /api/gateway/usage", () => {
  test("returns the view and passes days through", async () => {
    let days = 0;
    const view = { configured: true, rows: [{ app: "e2e-claude", consumer: "e2e", provider: "claude", days: 3, tokens: 42 }] };
    const res = await appWith({ gatewayUsage: async (d) => ((days = d), view) }).request("/api/gateway/usage?days=3", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(view);
    expect(days).toBe(3);
  });
  test("defaults to 7 days and keeps the console guard", async () => {
    let days = 0;
    const app = appWith({ gatewayUsage: async (d) => ((days = d), { configured: false, rows: [] }) });
    expect((await app.request("/api/gateway/usage", { headers })).status).toBe(200);
    expect(days).toBe(7);
    expect((await appWith({ peerAddress: "203.0.113.9" }).request("/api/gateway/usage", { headers })).status).toBe(401);
  });
});

describe("GET /api/pools/usage", () => {
  test("returns the seam answer and keeps the console guard", async () => {
    const body = { todayKey: "2026-11-06", weekStartKey: "2026-10-31", pools: [], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } };
    const app = appWith({ poolsUsage: async () => body });
    const res = await app.request("/api/pools/usage", { headers });
    expect(await res.json()).toEqual(body);
    expect((await appWith({ peerAddress: "203.0.113.9" }).request("/api/pools/usage", { headers })).status).toBe(401);
  });
});

describe("poolsUsage", () => {
  test("asks the ledger from local midnight and from six days earlier", async () => {
    const { poolsUsage } = await import("../../src/server/pools-usage.ts");
    const since: Date[] = [];
    const out = await poolsUsage({
      now: () => new Date(2026, 10, 6, 15, 30),
      pools: async () => [{ tool: "claude", name: "p", members: [{ name: "m", allowed: true }] }],
      gateway: async (d) => (since.push(d), { configured: true, rows: [], ...(since.length === 2 ? { error: "admin unreachable" } : {}) }),
    });
    expect(out.todayKey).toBe("2026-11-06");
    expect(out.weekStartKey).toBe("2026-10-31");
    expect(since.map((d) => d.getTime()).sort()).toEqual([new Date(2026, 9, 31).getTime(), new Date(2026, 10, 6).getTime()]);
    expect(out.gateway.week.error).toBe("admin unreachable");
  });
});

describe("isGatewayOnlyConsole", () => {
  test("pod and explicit gateway mode are gateway-only; a plain host is not, even with an external collector", async () => {
    const { isGatewayOnlyConsole } = await import("../../src/server/pools-usage.ts");
    expect(isGatewayOnlyConsole({ KUBERNETES_SERVICE_HOST: "SYNTHETIC_FIXTURE_host" })).toBe(true);
    expect(isGatewayOnlyConsole({ AIS_USAGE_COLLECTOR_MODE: "gateway" })).toBe(true);
    expect(isGatewayOnlyConsole({})).toBe(false);
    expect(isGatewayOnlyConsole({ AIS_USAGE_COLLECTOR_MODE: "external", KUBERNETES_SERVICE_HOST: "SYNTHETIC_FIXTURE_host" })).toBe(true);
    expect(isGatewayOnlyConsole({ AIS_USAGE_COLLECTOR_MODE: "external" })).toBe(false);
  });
  test("poolsUsage reports gatewayOnly", async () => {
    const { poolsUsage } = await import("../../src/server/pools-usage.ts");
    const deps = { pools: async () => [], gateway: async () => ({ configured: true, rows: [] }) };
    expect((await poolsUsage({ ...deps, env: { AIS_USAGE_COLLECTOR_MODE: "gateway" } })).gatewayOnly).toBe(true);
    expect((await poolsUsage({ ...deps, env: {} })).gatewayOnly).toBeUndefined();
  });
});

describe("GET /api/usage/projects", () => {
  test("serves the collector's rows without scanning and keeps the console guard", async () => {
    const body = {
      generatedAt: "2026-11-12T03:00:00.000Z",
      rows: [{
        path: "/work/acme/widget", repo: "acme/widget", org: "acme", host: "example.com", source: "git" as const,
        workspace: "/work/acme/widget", provider: "anthropic", identity: "alice", tool: "claude", date: "2026-11-11",
        cost: 1, input: 2, output: 3, cacheRead: 4, cacheWrite: 5, messages: 6, lastMs: 7,
      }],
    };
    const app = appWith({ usageProjects: () => body });
    const res = await app.request("/api/usage/projects", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect((await appWith({ usageProjects: () => undefined }).request("/api/usage/projects", { headers })).json()).resolves.toEqual({ pending: true, rows: [] });
    expect((await appWith({ peerAddress: "203.0.113.9" }).request("/api/usage/projects", { headers })).status).toBe(401);
  });
});

describe("GET /api/usage/projects from the gateway ledger", () => {
  const view = {
    zone: "UTC", rolledThrough: "2026-12-04", projectDataFrom: "2026-12-02", backfilled: true, updatedAt: "2026-12-03T05:00:00.000Z", truncated: false, truncatedBefore: null,
    rows: [
      { day: "2026-12-01", provider: "claude", identity: "alice", client: "", project: "", requests: 4, inputTokens: 100, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1, estCostUsd: 0.5, unpricedRequests: 0, lastTs: "2026-12-01T10:00:00.000Z" },
      { day: "2026-12-02", provider: "claude", identity: "alice", client: "", project: "acme/widget", requests: 2, inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.25, unpricedRequests: 1, lastTs: "2026-12-02T10:00:00.000Z" },
    ],
  };
  const call = (extra: Partial<ConsoleAppDeps>) => appWith(extra).request("/api/usage/projects", { headers });

  test("staggered usage, chart and project reads change revision together", async () => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let reads = 0;
    const server = appWith({ usagePools: async () => new Map(), gatewayProjectsDaily: async () => {
      const factor = ++reads;
      return { configured: true, view: { ...view, rows: view.rows.map(row => ({ ...row, estCostUsd: row.estCostUsd * factor })) } };
    } });
    const read = async (suffix: string) => (await (await server.request("/api/usage" + suffix, { headers })).json()) as any;
    try {
      expect((await read("/projects")).rows[0].cost).toBe(0.5);
      now += 50_000;
      const total = (result: any) => result.results.reduce((n: number, r: any) => n + r.report.totalCost, 0);
      const chart = (result: any) => result.columns.cost.reduce((n: number, c: number) => n + c, 0);
      expect(total(await read(""))).toBe(0.75);
      expect(chart(await read("/series"))).toBe(0.75);
      expect(reads).toBe(1);
      now += 11_000;
      const [usage, series, projects] = await Promise.all(["", "/series", "/projects"].map(read));
      expect(total(usage)).toBe(1.5);
      expect(chart(series)).toBe(1.5);
      expect(projects.rows[0]).toMatchObject({ cost: 1, project: "" });
      expect(reads).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("a configured gateway answers from the ledger with source and complete, never from the host file", async () => {
    const res = await call({ gatewayProjectsDaily: async () => ({ configured: true, view }), env: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({ source: "gateway-ledger", complete: true, projectDataFrom: "2026-12-02", zone: "UTC" });
    expect(body.rows).toHaveLength(2);
    expect(body.rows[0]).toMatchObject({ path: "", project: "", source: "ledger", date: "2026-12-01", messages: 4, cost: 0.5 });
    expect(body.rows[0].repo).toBeUndefined();
    expect(body.rows[1]).toMatchObject({ project: "acme/widget", repo: "acme/widget", org: "acme", unpriced: 1, tool: "" });
    expect(body.rows[1].lastMs).toBe(Date.parse("2026-12-02T10:00:00.000Z"));
  });

  test("session-attributed rows expose project, repo and org labels for all three tabs", async () => {
    const withSubgroup = {
      ...view,
      rows: [
        { day: "2026-12-03", provider: "codex", identity: "bob", client: "", project: "group/sub/repo-x", requests: 3, inputTokens: 30, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0.3, unpricedRequests: 0, lastTs: "2026-12-03T12:00:00.000Z" },
      ],
    };
    const res = await call({ gatewayProjectsDaily: async () => ({ configured: true, view: withSubgroup }), env: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<Record<string, any>> };
    expect(body.rows).toEqual([
      expect.objectContaining({ project: "group/sub/repo-x", repo: "group/sub/repo-x", org: "group/sub", provider: "codex", identity: "bob", messages: 3 }),
    ]);
  });

  test("before the rollup has run once the answer is empty and honest, not the host file", async () => {
    const body = (await (await call({ gatewayProjectsDaily: async () => ({ configured: true, error: "the gateway project rollup has not run yet", notRun: true }), env: {} })).json()) as Record<string, any>;
    expect(body).toMatchObject({ source: "gateway-ledger", complete: false, projectDataFrom: null, rows: [] });
  });

  test("an old gateway or a failed read is an error, never the host file", async () => {
    expect((await call({ gatewayProjectsDaily: async () => ({ configured: true, error: "x", outdated: true }), env: {} })).status).toBe(503);
    expect((await call({ gatewayProjectsDaily: async () => ({ configured: true, error: "admin unreachable" }), env: {} })).status).toBe(502);
    // A 503 that is not the "not run yet" answer is an error row, never an empty answer served for two minutes.
    expect((await call({ gatewayProjectsDaily: async () => ({ configured: true, error: "admin answered 503" }), env: {} })).status).toBe(502);
  });

  test("a cluster console without a gateway admin says so; a host install keeps the file source", async () => {
    expect((await call({ gatewayProjectsDaily: async () => ({ configured: false }), env: { KUBERNETES_SERVICE_HOST: "SYNTHETIC_FIXTURE_host" } })).status).toBe(503);
    const host = (await (await call({ gatewayProjectsDaily: async () => ({ configured: false }), env: {} })).json()) as Record<string, any>;
    expect(host.source).toBe("file");
  });

  test("the mapper rejects partial results and the loader reads the admin route", async () => {
    const { mapGatewayProjectsDaily, loadGatewayProjectsDaily } = await import("../../src/server/gateway-projects.ts");
    expect(mapGatewayProjectsDaily({ ...view, rows: [null, { day: 3 }, view.rows[0]] })).toBeUndefined();
    expect(mapGatewayProjectsDaily(null)).toBeUndefined();
    const seen: string[] = [];
    const secrets = `${process.env.AIS_TEST_SCRATCH ?? "/dev/shm"}/projects-secrets-${process.pid}`;
    await Bun.write(secrets, "AIS_GATEWAY_ADMIN_URL=http://gateway.invalid\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_token\n");
    try {
      const ok = await loadGatewayProjectsDaily({ secretsPath: secrets, fetch: (async (u: string | URL | Request) => (seen.push(String(u)), new Response(JSON.stringify(view)))) as unknown as typeof fetch });
      expect(ok.view?.rows).toHaveLength(2);
      // All time includes every stored day.
      expect(seen).toEqual(["http://gateway.invalid/usage/projects/daily?by=detail"]);
      const mixed = await loadGatewayProjectsDaily({ secretsPath: secrets, fetch: (async (u: string | URL | Request) => {
        seen.push(String(u));
        return String(u).endsWith("?by=detail") ? new Response("by must be client", { status: 400 }) : Response.json(view);
      }) as unknown as typeof fetch });
      expect(seen.slice(1)).toEqual(["http://gateway.invalid/usage/projects/daily?by=detail", "http://gateway.invalid/usage/projects/daily"]);
      expect(mixed.view).toEqual(ok.view);
      const old = await loadGatewayProjectsDaily({ secretsPath: secrets, fetch: (async () => new Response("", { status: 404 })) as unknown as typeof fetch });
      expect(old.outdated).toBe(true);
      expect(old.error).toContain("project rollup");
      const early = await loadGatewayProjectsDaily({ secretsPath: secrets, fetch: (async () => Response.json({ code: "rollup_not_run" }, { status: 503 })) as unknown as typeof fetch });
      expect(early).toMatchObject({ notRun: true });
      expect(early.error).toContain("has not run yet");
      const plain = await loadGatewayProjectsDaily({ secretsPath: secrets, fetch: (async () => new Response("overloaded", { status: 503 })) as unknown as typeof fetch });
      expect(plain.notRun).toBeUndefined();
      expect(plain.error).toBe("admin answered 503");
    } finally {
      await Bun.file(secrets).delete();
    }
  });
});
