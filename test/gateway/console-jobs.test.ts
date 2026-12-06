import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { MemoryConsoleJobStore } from "../../src/gateway/console-jobs.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { ConsoleJobsClient } from "../../src/server/console-jobs-client.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const T0 = Date.parse("2026-12-07T00:00:00.000Z");

function setup() {
  let clock = T0;
  const jobs = new MemoryConsoleJobStore(() => clock);
  const app = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date(clock), consoleJobs: jobs });
  const call = (method: string, path: string, body?: unknown, token: string | null = ADMIN) =>
    app.request(`http://admin.test${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { app, call, jobs, tick: (ms: number) => { clock += ms; } };
}

describe("console job lease routes", () => {
  test("need the admin token and answer 404 without a store", async () => {
    const { call } = setup();
    expect((await call("GET", "/console-jobs", undefined, null)).status).toBe(401);
    const bare = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date() });
    const res = await bare.request("http://admin.test/console-jobs", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(res.status).toBe(404);
  });

  test("lease, renewal, rival refusal, expiry takeover and fencing (API body snapshot)", async () => {
    const { call, tick } = setup();
    const a = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-a", ttlMs: 30_000 })).json();
    expect(a).toEqual({ granted: true, job: "spend-guard", holder: "pod-a", generation: 1, leaseExpiresAt: "2026-12-07T00:00:30.000Z" });
    tick(10_000);
    const renew = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-a", ttlMs: 30_000 })).json();
    expect(renew).toMatchObject({ granted: true, generation: 1, leaseExpiresAt: "2026-12-07T00:00:40.000Z" });
    const rival = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-b", ttlMs: 30_000 })).json();
    expect(rival).toEqual({ granted: false, job: "spend-guard", holder: "pod-a", generation: 1, leaseExpiresAt: "2026-12-07T00:00:40.000Z" });
    tick(31_000);
    const taken = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-b", ttlMs: 30_000 })).json();
    expect(taken).toMatchObject({ granted: true, holder: "pod-b", generation: 2 });
    // The old holder is fenced out of report and release.
    expect((await call("POST", "/console-jobs/spend-guard/report", { holder: "pod-a", generation: 1, status: "ok" })).status).toBe(409);
    expect((await call("POST", "/console-jobs/spend-guard/release", { holder: "pod-a", generation: 1 })).status).toBe(409);
  });

  test("report and list (API body snapshot), error text is cut", async () => {
    const { call, tick } = setup();
    await call("POST", "/console-jobs/auth-refresh/lease", { holder: "pod-a", ttlMs: 60_000 });
    tick(1000);
    const rep = await call("POST", "/console-jobs/auth-refresh/report", { holder: "pod-a", generation: 1, status: "error", error: "x".repeat(500) });
    expect(await rep.json()).toEqual({ recorded: true });
    const list = await (await call("GET", "/console-jobs")).json() as { jobs: Array<Record<string, unknown>>; known: string[] };
    expect(list.jobs[0]?.lastError).toHaveLength(200);
    list.jobs[0]!.lastError = "<cut>";
    expect(list).toEqual({
      jobs: [{ job: "auth-refresh", holder: "pod-a", generation: 1, acquiredAt: "2026-12-07T00:00:00.000Z", heartbeatAt: "2026-12-07T00:00:00.000Z", leaseExpiresAt: "2026-12-07T00:01:00.000Z", active: true, lastStatus: "error", lastRunAt: "2026-12-07T00:00:01.000Z", lastError: "<cut>" }],
      known: ["auth-refresh", "spend-guard", "pool-swap", "reset-expiry-push", "gateway-apps"],
    });
    const rel = await call("POST", "/console-jobs/auth-refresh/release", { holder: "pod-a", generation: 1 });
    expect(await rel.json()).toEqual({ released: true });
    const after = await (await call("GET", "/console-jobs")).json() as { jobs: Array<{ active: boolean }> };
    expect(after.jobs[0]?.active).toBe(false);
  });

  test("validate job, holder, ttl, generation and status", async () => {
    const { call } = setup();
    expect((await call("POST", "/console-jobs/nope/lease", { holder: "a", ttlMs: 30_000 })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/lease", { holder: "bad holder!", ttlMs: 30_000 })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/lease", { holder: "a", ttlMs: 10 })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/lease", { holder: "a", ttlMs: 9_999_999 })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/report", { holder: "a", generation: 0, status: "ok" })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/report", { holder: "a", generation: 1, status: "weird" })).status).toBe(400);
  });
});

describe("console jobs client fails open", () => {
  const cfg = async () => ({ url: "http://gw.test", token: ADMIN });
  const client = (fetchFn: typeof fetch, log: string[] = []) => new ConsoleJobsClient("pod-a", { adminConfig: cfg, fetch: fetchFn, timeoutMs: 100, log: (l) => log.push(l) });
  const json = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

  test("allows on unreachable, slow, 5xx, 404, bad body and no admin; logs degraded", async () => {
    const log: string[] = [];
    const cases: Array<typeof fetch> = [
      (async () => { throw new Error("down"); }) as unknown as typeof fetch,
      ((_u: unknown, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("slow"))))) as unknown as typeof fetch,
      json(503, { error: "x" }), json(500, {}), json(404, { error: "x" }),
      (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch,
    ];
    for (const f of cases) expect((await client(f, log).acquire("spend-guard", 30_000)).allow).toBe(true);
    const none = new ConsoleJobsClient("pod-a", { adminConfig: async () => undefined, log: (l) => log.push(l) });
    expect(await none.acquire("spend-guard", 30_000)).toEqual({ allow: true, degraded: "no gateway admin" });
    expect(log.length).toBe(7);
    expect(await client(cases[0]!).report("spend-guard", 1, { status: "ok" })).toBe(false);
  });

  test("denies only when another holder has a live lease; stale holder answer allows", async () => {
    const live = new Date(Date.now() + 60_000).toISOString();
    expect(await client(json(200, { granted: false, holder: "pod-b", generation: 4, leaseExpiresAt: live })).acquire("pool-swap", 30_000)).toEqual({ allow: false, holder: "pod-b" });
    const old = new Date(Date.now() - 60_000).toISOString();
    expect((await client(json(200, { granted: false, holder: "pod-b", generation: 4, leaseExpiresAt: old })).acquire("pool-swap", 30_000)).allow).toBe(true);
    expect(await client(json(200, { granted: true, generation: 7 })).acquire("pool-swap", 30_000)).toEqual({ allow: true, generation: 7 });
  });

  test("round trip against the admin app: the second pod is denied while the first holds the lease", async () => {
    const jobs = new MemoryConsoleJobStore();
    const app = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date(), consoleJobs: jobs });
    const viaApp = ((u: string, init?: RequestInit) => app.request(u, init)) as unknown as typeof fetch;
    const a = new ConsoleJobsClient("pod-a", { adminConfig: cfg, fetch: viaApp });
    const b = new ConsoleJobsClient("pod-b", { adminConfig: cfg, fetch: viaApp });
    expect(await a.acquire("gateway-apps", 30_000)).toEqual({ allow: true, generation: 1 });
    expect(await b.acquire("gateway-apps", 30_000)).toEqual({ allow: false, holder: "pod-a" });
    expect(await a.report("gateway-apps", 1, { status: "ok" })).toBe(true);
    expect(await a.release("gateway-apps", 1)).toBe(true);
    expect(await b.acquire("gateway-apps", 30_000)).toEqual({ allow: true, generation: 2 });
  });
});
