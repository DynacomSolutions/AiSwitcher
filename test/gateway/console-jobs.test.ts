import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { CachedGatewayStore } from "../../src/gateway/cache-store.ts";
import { CONSOLE_JOBS, MemoryConsoleJobStore } from "../../src/gateway/console-jobs.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { CLIENT_JOBS, ConsoleJobsClient, type ConsoleJobsClientDeps } from "../../src/server/console-jobs-client.ts";
import { failsClosed, LEASE_DEFAULT_MS } from "../../src/gateway/console-jobs.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const T0 = Date.parse("2026-12-07T00:00:00.000Z");

/** The text between the braces of the named function, found by brace matching (comments removed first). */
function functionBody(src: string, signature: string): string {
  const text = src.replace(/\/\/.*$/gm, "");
  const from = text.indexOf(signature);
  if (from < 0) throw new Error(`function not found: ${signature}`);
  const open = text.indexOf("{\n", from);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error(`unbalanced braces: ${signature}`);
}

/** Every timer starter in a body: any `<receiver>.start(` call, `new Cls().start(`, and `startFoo(` / `warmFoo(` calls. */
function startersIn(body: string): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(/\bnew\s+(\w+)\([^)]*\)\??\.start\(|\b(\w+)\??\.start\(|(?<![.\w])((?:start|warm)[A-Z]\w*)\(/g)) {
    const name = m[1] ?? m[2] ?? m[3]!;
    if (name !== "startManaged") found.add(name);
  }
  return [...found];
}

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
    expect(a).toEqual({ granted: true, job: "spend-guard", holder: "pod-a", generation: 1, leaseExpiresAt: "2026-12-07T00:00:30.000Z", active: true, remainingMs: 30_000, mode: "on" });
    tick(10_000);
    const renew = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-a", ttlMs: 30_000, generation: 1 })).json();
    expect(renew).toMatchObject({ granted: true, generation: 1, leaseExpiresAt: "2026-12-07T00:00:40.000Z" });
    const rival = await (await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-b", ttlMs: 30_000 })).json();
    expect(rival).toEqual({ granted: false, job: "spend-guard", holder: "pod-a", generation: 1, leaseExpiresAt: "2026-12-07T00:00:40.000Z", active: true, remainingMs: 30_000, mode: "on" });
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
    const rep = await call("POST", "/console-jobs/auth-refresh/report", { holder: "pod-a", generation: 1, status: "error", error: "word ".repeat(100) });
    expect(await rep.json()).toEqual({ recorded: true });
    const list = await (await call("GET", "/console-jobs")).json() as { jobs: Array<Record<string, unknown>>; known: string[] };
    expect(list.jobs[0]?.lastError).toHaveLength(200);
    list.jobs[0]!.lastError = "<cut>";
    expect(list).toEqual({
      jobs: [{ job: "auth-refresh", holder: "pod-a", generation: 1, acquiredAt: "2026-12-07T00:00:00.000Z", heartbeatAt: "2026-12-07T00:00:00.000Z", leaseExpiresAt: "2026-12-07T00:01:00.000Z", active: true, mode: "on", lastStatus: "error", lastRunAt: "2026-12-07T00:00:01.000Z", lastError: "<cut>" }],
      known: ["auth-refresh", "spend-guard", "pool-swap", "reset-expiry-push", "gateway-apps", "model-price-refresh", "usage-caches", "gemini-registry"],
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
    expect((await call("POST", "/console-jobs/spend-guard/lease", { holder: "a", ttlMs: 600_000 })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/report", { holder: "a", generation: 0, status: "ok" })).status).toBe(400);
    expect((await call("POST", "/console-jobs/spend-guard/report", { holder: "a", generation: 1, status: "weird" })).status).toBe(400);
  });
});


describe("console job lease routes: duplicate holders, tokens, modes, errors", () => {
  test("a live lease is refused to a second process that reuses the holder name", async () => {
    const { call } = setup();
    expect(await (await call("POST", "/console-jobs/pool-swap/lease", { holder: "pod-a", ttlMs: 30_000 })).json()).toMatchObject({ granted: true, generation: 1 });
    expect(await (await call("POST", "/console-jobs/pool-swap/lease", { holder: "pod-a", ttlMs: 30_000 })).json()).toMatchObject({ granted: false, holder: "pod-a", active: true });
    expect(await (await call("POST", "/console-jobs/pool-swap/lease", { holder: "pod-a", ttlMs: 30_000, generation: 1 })).json()).toMatchObject({ granted: true, generation: 1 });
  });

  test("lastError is redacted before it is stored", async () => {
    const { call } = setup();
    await call("POST", "/console-jobs/spend-guard/lease", { holder: "pod-a", ttlMs: 30_000 });
    const leaked = "upstream said Bearer SYNTHETIC_FIXTUREabcdef0123456789 and key sk-SYNTHETIC_FIXTUREabcdefghij and ghp_SYNTHETIC_FIXTUREabcdefghij0123";
    await call("POST", "/console-jobs/spend-guard/report", { holder: "pod-a", generation: 1, status: "error", error: leaked });
    const list = await (await call("GET", "/console-jobs")).json() as { jobs: Array<{ lastError?: string }> };
    expect(list.jobs[0]?.lastError).toContain("[redacted]");
    expect(list.jobs[0]?.lastError).not.toMatch(/abcdef0123|abcdefghij/);
  });

  test("mode: observe and on only, never off; the mode comes back in the lease answer", async () => {
    const { call } = setup();
    expect(await (await call("PUT", "/console-jobs/gateway-apps/mode", { mode: "observe" })).json()).toEqual({ job: "gateway-apps", mode: "observe" });
    expect((await call("PUT", "/console-jobs/gateway-apps/mode", { mode: "off" })).status).toBe(400);
    expect((await call("PUT", "/console-jobs/gateway-apps/mode", { mode: "on", enabled: false })).status).toBe(400);
    expect(await (await call("POST", "/console-jobs/gateway-apps/lease", { holder: "pod-a", ttlMs: 30_000 })).json()).toMatchObject({ granted: true, mode: "observe" });
  });

  test("PUT mode without a token or with a wrong token is 401 and the mode does not change", async () => {
    const { call, jobs } = setup();
    expect((await call("PUT", "/console-jobs/pool-swap/mode", { mode: "observe" }, null)).status).toBe(401);
    expect((await call("PUT", "/console-jobs/pool-swap/mode", { mode: "observe" }, "wrong-SYNTHETIC_FIXTURE-token")).status).toBe(401);
    expect(await jobs.list()).toEqual([]);
    expect(await jobs.getMode("pool-swap")).toBe("on");
  });

  test("a store failure answers 503, is logged and counted", async () => {
    const lines: string[] = [];
    const orig = console.error;
    console.error = (l: unknown) => { lines.push(String(l)); };
    let errors = 0;
    try {
      const broken = { list: async () => { throw new Error("relation missing"); } } as unknown as MemoryConsoleJobStore;
      const app = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date(), consoleJobs: broken, metrics: { consoleJobError: () => { errors++; } } });
      const res = await app.request("http://admin.test/console-jobs", { headers: { authorization: `Bearer ${ADMIN}` } });
      expect(res.status).toBe(503);
    } finally {
      console.error = orig;
    }
    expect(errors).toBe(1);
    expect(lines.join("\n")).toContain("admin_error");
  });

  test("every starter in startLocalConsoleJobs maps to one job of the table", async () => {
    const src = await Bun.file(new URL("../../src/server/serve.ts", import.meta.url)).text();
    const body = functionBody(src, "async function startLocalConsoleJobs(");
    const found = new Set(startersIn(body));
    const jobOf: Record<string, string> = {
      scheduler: "auth-refresh", spendGuard: "spend-guard", claudeSwap: "pool-swap", resetExpiryPush: "reset-expiry-push",
      gatewayEnsure: "gateway-apps", startModelPriceRefresh: "model-price-refresh", warmUsageCaches: "usage-caches",
    };
    // A starter with no row here fails the first check; a row with no starter fails the second.
    expect([...found].filter((n) => !(n in jobOf))).toEqual([]);
    expect(Object.keys(jobOf).filter((n) => !found.has(n))).toEqual([]);
    // The client table is exactly the mapped jobs plus the Gemini registry join (a one-shot call, no start call).
    expect([...(CLIENT_JOBS as readonly string[])].sort()).toEqual([...new Set([...Object.values(jobOf), "gemini-registry"])].sort());
    expect(body).toContain("migrateGeminiRegistry()");
  });

  test("the starter scan reads the whole body and catches any shape of start call", () => {
    const wrap = (inner: string, after = "") => `async function startLocalConsoleJobs() {\n${inner}\n  return { stop(managed: boolean) { if (managed) { x.stop(); } ${after} } };\n}\nfunction other() { late.start(); }\n`;
    const scan = (src: string) => startersIn(functionBody(src, "async function startLocalConsoleJobs(")).sort();
    expect(scan(wrap("scheduler.start();\n  warmUsageCaches();"))).toEqual(["scheduler", "warmUsageCaches"]);
    // Added: a new timer, in front of or after the stop method, and with an optional chain, an argument or a constructor receiver.
    expect(scan(wrap("scheduler.start();", "late.start();"))).toEqual(["late", "scheduler"]);
    expect(scan(wrap("fooTimer.start();"))).toContain("fooTimer");
    expect(scan(wrap("barLoop?.start();"))).toContain("barLoop");
    expect(scan(wrap("x.start(arg);"))).toContain("x");
    expect(scan(wrap("new Fresh().start();"))).toContain("Fresh");
    expect(scan(wrap("startModelPriceRefresh();"))).toEqual(["startModelPriceRefresh"]);
    // Removed: the starter vanishes from the result, so the mapping check fails on the row with no starter.
    expect(scan(wrap(""))).toEqual([]);
    // A call in a comment, in another function, or the `startManaged` method itself is not a starter.
    expect(scan(wrap("// scheduler.start();\n  startManaged() { }"))).toEqual([]);
  });

  test("the job table lists every console starter with an explicit policy", () => {
    expect([...CONSOLE_JOBS].sort()).toEqual(["auth-refresh", "gateway-apps", "gemini-registry", "model-price-refresh", "pool-swap", "reset-expiry-push", "spend-guard", "usage-caches"]);
    expect(CONSOLE_JOBS.filter(failsClosed).sort()).toEqual(["auth-refresh", "pool-swap", "reset-expiry-push"]);
  });
});

describe("console jobs client: host files, failure policy, database clock, holder", () => {
  const admin = { url: "http://gw.test", token: ADMIN };
  const client = (fetchFn: typeof fetch, log: string[] = [], over: Partial<ConsoleJobsClientDeps> = {}) => new ConsoleJobsClient({ admin, fetch: fetchFn, timeoutMs: 100, log: (l) => log.push(l), ...over });
  const json = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const failures = (): Array<typeof fetch> => [
    (async () => { throw new Error("down"); }) as unknown as typeof fetch,
    ((_u: unknown, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("slow"))))) as unknown as typeof fetch,
    json(503, { error: "x" }), json(500, {}), json(404, { error: "x" }),
    (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch,
  ];

  test("ignores a planted AIS_SECRETS_FILE and reads no host path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-console-jobs-"));
    const planted = join(dir, "secrets");
    writeFileSync(planted, "AIS_GATEWAY_ADMIN_URL=http://planted.test\nAIS_GATEWAY_ADMIN_TOKEN=planted-SYNTHETIC_FIXTURE-value\n");
    const before = process.env.AIS_SECRETS_FILE;
    process.env.AIS_SECRETS_FILE = planted;
    const seen: string[] = [];
    try {
      const c = client((async (u: string | URL | Request, init?: RequestInit) => {
        seen.push(`${String(u)} ${(init?.headers as Record<string, string>).authorization}`);
        return Response.json({ granted: true, generation: 1, active: true, remainingMs: 1, mode: "on" });
      }) as unknown as typeof fetch);
      await c.acquire("spend-guard");
      const none = client(failures()[0]!, [], { admin: undefined });
      expect(await none.acquire("spend-guard")).toMatchObject({ allow: true, degraded: "no gateway admin" });
    } finally {
      if (before === undefined) delete process.env.AIS_SECRETS_FILE;
      else process.env.AIS_SECRETS_FILE = before;
      rmSync(dir, { recursive: true });
    }
    expect(seen).toEqual([`http://gw.test/console-jobs/spend-guard/lease Bearer ${ADMIN}`]);
    // The client module imports no file reader and no secrets helper.
    const src = readFileSync(join(import.meta.dir, "../../src/server/console-jobs-client.ts"), "utf8");
    expect(src).not.toMatch(/gateway-apps|secrets-file|readFile|homedir|node:fs|Bun\.file/);
  });

  test("an unconfirmed lease: idempotent jobs run (degraded, logged), token-forking jobs do not run", async () => {
    for (const f of failures()) {
      const log: string[] = [];
      const c = client(f, log);
      for (const job of CONSOLE_JOBS) {
        const gate = await c.acquire(job);
        if (failsClosed(job)) expect(gate).toMatchObject({ allow: false }), expect("degraded" in gate).toBe(true);
        else expect(gate).toMatchObject({ allow: true, mode: "on" }), expect("degraded" in gate).toBe(true);
      }
      expect(log).toHaveLength(CONSOLE_JOBS.length);
      expect(log.filter((l) => l.includes("NOT running"))).toHaveLength(3);
    }
    const none = client(failures()[0]!, [], { admin: undefined });
    expect(await none.acquire("auth-refresh")).toEqual({ allow: false, degraded: "no gateway admin" });
    expect(await none.acquire("spend-guard")).toEqual({ allow: true, degraded: "no gateway admin", mode: "on" });
  });

  test("a failed report, a refused report and a failed release are logged", async () => {
    const log: string[] = [];
    expect(await client(failures()[0]!, log).report("spend-guard", 1, { status: "ok" })).toBe(false);
    expect(await client(json(409, { recorded: false }), log).report("spend-guard", 1, { status: "ok" })).toBe(false);
    expect(await client(failures()[0]!, log).release("spend-guard", 1)).toBe(false);
    expect(await client(json(409, { released: false }), log).release("spend-guard", 1)).toBe(false);
    expect(log).toHaveLength(4);
  });

  test("the log is mandatory: the default is the console", async () => {
    const lines: string[] = [];
    const orig = console.warn;
    console.warn = (l: unknown) => { lines.push(String(l)); };
    try {
      await new ConsoleJobsClient({ admin: undefined }).acquire("pool-swap");
    } finally {
      console.warn = orig;
    }
    expect(lines.join("")).toContain("NOT running");
  });

  test("the decision follows the database clock: a skewed client clock changes nothing", async () => {
    const realNow = Date.now;
    try {
      for (const skew of [-3_600_000, 3_600_000]) {
        Date.now = () => realNow() + skew;
        const live = json(200, { granted: false, holder: "pod-b", generation: 4, leaseExpiresAt: new Date(realNow() - 1000).toISOString(), active: true, remainingMs: 25_000, mode: "on" });
        expect(await client(live).acquire("pool-swap")).toEqual({ allow: false, holder: "pod-b" });
        const dead = json(200, { granted: false, holder: "pod-b", generation: 4, leaseExpiresAt: new Date(realNow() + 3_600_000).toISOString(), active: false, remainingMs: 0, mode: "on" });
        expect(await client(dead).acquire("spend-guard")).toMatchObject({ allow: true, degraded: "stale lease answer" });
        expect(await client(dead).acquire("pool-swap")).toMatchObject({ allow: false, degraded: "stale lease answer" });
      }
    } finally {
      Date.now = realNow;
    }
  });

  test("the holder is hostname:pid:random and differs per client", () => {
    const a = new ConsoleJobsClient({ admin, hostname: "console-0", pid: 42 });
    const b = new ConsoleJobsClient({ admin, hostname: "console-0", pid: 42 });
    expect(a.holder).toMatch(/^console-0:42:[A-Za-z0-9-]{8}$/);
    expect(a.holder).not.toBe(b.holder);
  });

  test("round trip against the admin app: deny while held, renew with generation, takeover after release", async () => {
    const jobs = new MemoryConsoleJobStore();
    const app = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date(), consoleJobs: jobs });
    const viaApp = ((u: string, init?: RequestInit) => app.request(u, init)) as unknown as typeof fetch;
    const a = client(viaApp);
    const b = client(viaApp);
    expect(await a.acquire("gateway-apps")).toMatchObject({ allow: true, generation: 1, mode: "on" });
    expect(await a.acquire("gateway-apps")).toMatchObject({ allow: true, generation: 1, mode: "on" });
    expect(await b.acquire("gateway-apps")).toEqual({ allow: false, holder: a.holder });
    expect(await a.report("gateway-apps", 1, { status: "ok" })).toBe(true);
    expect(await a.release("gateway-apps", 1)).toBe(true);
    expect(await b.acquire("gateway-apps")).toMatchObject({ allow: true, generation: 2, mode: "on" });
  });

  test("observe is a gateway-runner shadow mode: the console client always receives on, with the database remainingMs and a local deadline", async () => {
    const jobs = new MemoryConsoleJobStore();
    await jobs.setMode("auth-refresh", "observe");
    const app = createAdminApp({ store: new CachedGatewayStore(new MemoryGatewayStore()), adminToken: ADMIN, now: () => new Date(), consoleJobs: jobs });
    const viaApp = ((u: string, init?: RequestInit) => app.request(u, init)) as unknown as typeof fetch;
    const before = performance.now();
    const g = await client(viaApp).acquire("auth-refresh", 30_000);
    expect(g).toMatchObject({ allow: true, mode: "on", remainingMs: 30_000 });
    if (!("generation" in g)) throw new Error("expected a lease");
    expect(g.deadline).toBeGreaterThanOrEqual(before + 30_000);
    expect(g.deadline).toBeLessThan(performance.now() + 30_000 + 1);
  });

  test("a renewal that comes back with another generation, or refused, is a lost lease", async () => {
    let answer: Record<string, unknown> = { granted: true, job: "pool-swap", holder: "h", generation: 3, leaseExpiresAt: "2026-12-07T00:00:00.000Z", active: true, remainingMs: 60_000, mode: "on" };
    const c = client((async () => Response.json(answer)) as unknown as typeof fetch);
    expect(await c.acquire("pool-swap")).toMatchObject({ allow: true, generation: 3 });
    answer = { ...answer, generation: 4 };
    expect(await c.acquire("pool-swap")).toEqual({ allow: false, lost: true });
    // The held generation is dropped: the next call is a fresh acquire, not a renewal.
    expect(await c.acquire("pool-swap")).toMatchObject({ allow: true, generation: 4 });
    answer = { ...answer, granted: false, active: false, remainingMs: 0 };
    expect(await c.acquire("pool-swap")).toEqual({ allow: false, lost: true });
  });

  test("a renewal never takes a lease: not after expiry, not after release, not after a rival ran", async () => {
    let clock = T0;
    const jobs = new MemoryConsoleJobStore(() => clock);
    // Stale generation after a rival held and released the lease.
    const a = await jobs.lease("auth-refresh", "pod-a", LEASE_DEFAULT_MS);
    clock += LEASE_DEFAULT_MS + 1_000;
    const b = await jobs.lease("auth-refresh", "pod-b", LEASE_DEFAULT_MS);
    expect(b).toMatchObject({ granted: true, generation: 2 });
    await jobs.release("auth-refresh", "pod-b", b.generation);
    expect(await jobs.lease("auth-refresh", "pod-a", LEASE_DEFAULT_MS, a.generation)).toMatchObject({ granted: false, active: false });
    // A heartbeat after the release leaves no orphan lease: a rival takes the job at once.
    const c = await jobs.lease("pool-swap", "pod-a", LEASE_DEFAULT_MS);
    await jobs.release("pool-swap", "pod-a", c.generation);
    expect(await jobs.lease("pool-swap", "pod-a", LEASE_DEFAULT_MS, c.generation)).toMatchObject({ granted: false });
    expect(await jobs.lease("pool-swap", "pod-b", LEASE_DEFAULT_MS)).toMatchObject({ granted: true, generation: c.generation + 1 });
    // A renewal with no row at all is refused too.
    expect(await new MemoryConsoleJobStore(() => clock).lease("spend-guard", "pod-a", LEASE_DEFAULT_MS, 1)).toMatchObject({ granted: false });
  });

  test("a crashed holder: the next pod waits for the TTL, then takes over and fences the old one", async () => {
    let clock = T0;
    const jobs = new MemoryConsoleJobStore(() => clock);
    const dead = await jobs.lease("pool-swap", "pod-a", LEASE_DEFAULT_MS);
    expect(await jobs.lease("pool-swap", "pod-b", LEASE_DEFAULT_MS)).toMatchObject({ granted: false, remainingMs: LEASE_DEFAULT_MS });
    clock += LEASE_DEFAULT_MS - 1;
    expect(await jobs.lease("pool-swap", "pod-b", LEASE_DEFAULT_MS)).toMatchObject({ granted: false });
    clock += 1;
    expect(await jobs.lease("pool-swap", "pod-b", LEASE_DEFAULT_MS)).toMatchObject({ granted: true, generation: dead.generation + 1 });
    expect(await jobs.report("pool-swap", "pod-a", dead.generation, { status: "ok" })).toBe(false);
  });
});
