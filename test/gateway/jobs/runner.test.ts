import { describe, expect, test } from "bun:test";
import { MemoryConsoleJobStore, type ConsoleJob, type ConsoleJobStore } from "../../../src/gateway/console-jobs.ts";
import { LeaderJobRunner, type JobDef, type JobOutcome } from "../../../src/gateway/jobs/runner.ts";

const T0 = Date.parse("2026-12-07T00:00:00.000Z");

function setup(over: { leader?: () => boolean; draining?: () => boolean; store?: ConsoleJobStore; job?: Partial<JobDef>; heartbeatMs?: number } = {}) {
  let clock = T0;
  const store = over.store ?? new MemoryConsoleJobStore(() => clock);
  const outcomes: Array<[string, string]> = [];
  const logs: string[] = [];
  const runs: string[] = [];
  const job: JobDef = { name: "spend-guard", intervalMs: 1_000, timeoutMs: 5_000, run: async () => { runs.push("ran"); }, ...over.job };
  const runner = new LeaderJobRunner({
    store, jobs: [job], isLeader: over.leader ?? (() => true), isDraining: over.draining ?? (() => false), holder: "pod-a:1:aaaaaaaa",
    metrics: { jobRun: (j, o: JobOutcome) => outcomes.push([j, o]) }, log: (l) => logs.push(l), now: () => clock, random: () => 0, heartbeatMs: over.heartbeatMs ?? 10,
  });
  return { runner, store, outcomes, logs, runs, tick: (ms: number) => { clock += ms; } };
}

describe("LeaderJobRunner", () => {
  test("runs only on the leader, reports ok, releases the lease", async () => {
    const f = setup({ leader: () => false });
    await f.runner.tick();
    expect(f.runs).toEqual([]);
    const g = setup();
    await g.runner.tick();
    expect(g.runs).toEqual(["ran"]);
    expect(g.outcomes).toEqual([["spend-guard", "ok"]]);
    const [row] = await g.store.list();
    expect(row).toMatchObject({ lastStatus: "ok", active: false });
  });

  test("a rival lease skips the run", async () => {
    const f = setup();
    await f.store.lease("spend-guard", "pod-b:2:bbbbbbbb", 60_000);
    await f.runner.tick();
    expect(f.runs).toEqual([]);
    expect(f.outcomes).toEqual([["spend-guard", "skipped"]]);
  });

  test("timeout aborts the run and reports the timeout", async () => {
    let aborted = false;
    const f = setup({ job: { timeoutMs: 30, run: (ctx) => new Promise<void>((_r, rej) => ctx.signal.addEventListener("abort", () => { aborted = true; rej(new Error("stopped")); })) } });
    await f.runner.tick();
    expect(aborted).toBe(true);
    expect(f.outcomes).toEqual([["spend-guard", "timeout"]]);
    expect((await f.store.list())[0]).toMatchObject({ lastStatus: "error", active: false });
  });

  test("losing the lead aborts the run", async () => {
    let leader = true;
    let aborted = "";
    const f = setup({ leader: () => leader, job: { run: (ctx) => new Promise<void>((_r, rej) => { setTimeout(() => { leader = false; }, 5); ctx.signal.addEventListener("abort", () => { aborted = String((ctx.signal.reason as Error).message); rej(new Error("stopped")); }); }) } });
    await f.runner.tick();
    expect(aborted).toBe("leadership lost");
    expect(f.outcomes).toEqual([["spend-guard", "error"]]);
  });

  test("drain aborts the run and stop() waits for it", async () => {
    let draining = false;
    let finished = false;
    const f = setup({ draining: () => draining, job: { run: (ctx) => new Promise<void>((r) => ctx.signal.addEventListener("abort", () => setTimeout(() => { finished = true; r(); }, 20))) } });
    const t = f.runner.tick();
    await Bun.sleep(5);
    draining = true;
    await f.runner.stop();
    expect(finished).toBe(true);
    await t;
    expect(f.runner.isRunning("spend-guard")).toBe(false);
    await f.runner.tick();
    expect(f.outcomes).toHaveLength(1);
  });

  test("a lost lease (heartbeat refused) aborts the run and counts lost, with no report", async () => {
    const f = setup({ job: { timeoutMs: 2_000, run: (ctx) => new Promise<void>((_r, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("stopped")))) } });
    const t = f.runner.tick();
    await Bun.sleep(2);
    // The lease row is taken over by another pod (as after a TTL expiry the holder could not renew).
    f.tick(61_000);
    await f.store.lease("spend-guard", "pod-b:2:bbbbbbbb", 60_000);
    await t;
    expect(f.outcomes).toEqual([["spend-guard", "lost"]]);
    expect((await f.store.list())[0]).toMatchObject({ holder: "pod-b:2:bbbbbbbb" });
  });

  test("store down: idempotent job runs, token-forking job does not", async () => {
    const down = { getMode: async () => { throw new Error("db down"); }, lease: async () => { throw new Error("db down"); }, report: async () => { throw new Error("db down"); }, release: async () => { throw new Error("db down"); } } as unknown as ConsoleJobStore;
    const open = setup({ store: down });
    await open.runner.tick();
    expect(open.runs).toEqual(["ran"]);
    const closed = setup({ store: down, job: { name: "auth-refresh" } });
    await closed.runner.tick();
    expect(closed.runs).toEqual([]);
    expect(closed.outcomes).toEqual([["auth-refresh", "degraded"]]);
    expect(closed.logs.join("")).toContain('"failClosed":true');
  });

  test("observe mode reaches the job", async () => {
    let seen = "";
    const f = setup({ job: { run: async (ctx) => { seen = ctx.mode; } } });
    await f.store.setMode("spend-guard", "observe");
    await f.runner.tick();
    expect(seen).toBe("observe");
  });

  test("observe takes no lease: the console copy of the job is never refused while the shadow run goes on", async () => {
    let release!: () => void;
    let seen = "";
    const f = setup({ job: { run: (ctx) => { seen = ctx.mode; return new Promise<void>((r) => { release = r; }); } } });
    await f.store.setMode("spend-guard", "observe");
    const t = f.runner.tick();
    await Bun.sleep(30);
    expect(seen).toBe("observe");
    expect(f.runner.isRunning("spend-guard")).toBe(true);
    expect(await f.store.lease("spend-guard", "console:9:cccccccc", 60_000)).toMatchObject({ granted: true, mode: "observe" });
    release();
    await t;
    // The shadow run wrote no lease and no report; the console holder still owns the row.
    expect((await f.store.list())[0]).toMatchObject({ holder: "console:9:cccccccc", active: true });
    expect(f.outcomes).toEqual([["spend-guard", "ok"]]);
  });

  test("a lease shorter than two heartbeats shortens the heartbeat and logs it: the run is not aborted at once", async () => {
    const store = new MemoryConsoleJobStore();
    const logs: string[] = [];
    let aborted = true;
    const runner = new LeaderJobRunner({
      store, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), leaseMs: 5_000,
      jobs: [{ name: "gateway-apps", intervalMs: 60_000, timeoutMs: 2_000, run: async ({ signal }) => { await Bun.sleep(20); aborted = signal.aborted; } }],
    });
    await runner.tick();
    expect(aborted).toBe(false);
    expect(logs.join("")).toContain("heartbeat_clamped");
  });

  test("a heartbeat that never settles does not hold the run or stop() open", async () => {
    const inner = new MemoryConsoleJobStore();
    const logs: string[] = [];
    const hung = {
      list: () => inner.list(), getMode: inner.getMode.bind(inner), setMode: inner.setMode.bind(inner), release: inner.release.bind(inner), report: inner.report.bind(inner),
      lease: (j: ConsoleJob, h: string, ttl: number, g?: number) => (g === undefined ? inner.lease(j, h, ttl) : new Promise<never>(() => {})),
    } as unknown as ConsoleJobStore;
    const runner = new LeaderJobRunner({
      store: hung, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), leaseMs: 400, heartbeatMs: 40,
      jobs: [{ name: "gateway-apps", intervalMs: 60_000, timeoutMs: 1_000, run: async () => { await Bun.sleep(60); } }],
    });
    const res = await Promise.race([runner.tick().then(() => "done"), Bun.sleep(1_500).then(() => "hung")]);
    expect(res).toBe("done");
    expect(runner.isRunning("gateway-apps")).toBe(false);
    expect(await Promise.race([runner.stop().then(() => "stopped"), Bun.sleep(500).then(() => "stop-hung")])).toBe("stopped");
    expect(logs.join("")).toContain("heartbeat_abandoned");
  });

  test("a lease of exactly two heartbeats shortens the heartbeat: a long run is not aborted", async () => {
    const store = new MemoryConsoleJobStore();
    const logs: string[] = [];
    let aborted = true;
    const runner = new LeaderJobRunner({
      store, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), leaseMs: 200, heartbeatMs: 100,
      jobs: [{ name: "gateway-apps", intervalMs: 60_000, timeoutMs: 2_000, run: async ({ signal }) => { await Bun.sleep(300); aborted = signal.aborted; } }],
    });
    await runner.tick();
    expect(aborted).toBe(false);
    expect(logs.join("")).toContain("heartbeat_clamped");
  });

  test("the default 15 s heartbeat with a 30 s lease is shortened", () => {
    const logs: string[] = [];
    new LeaderJobRunner({ store: new MemoryConsoleJobStore(), holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), leaseMs: 30_000, jobs: [] });
    expect(logs.join("")).toContain("heartbeat_clamped");
  });

  test("a mode flipped to observe between the read and the lease runs as observe and holds no lease", async () => {
    const inner = new MemoryConsoleJobStore();
    const flipping = {
      list: () => inner.list(), setMode: inner.setMode.bind(inner), release: inner.release.bind(inner), report: inner.report.bind(inner), lease: inner.lease.bind(inner),
      getMode: async (j: ConsoleJob) => { const m = await inner.getMode(j); await inner.setMode(j, "observe"); return m; },
    } as unknown as ConsoleJobStore;
    let seen = "";
    let during: unknown;
    const runner = new LeaderJobRunner({
      store: flipping, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: () => {},
      jobs: [{ name: "auth-refresh", intervalMs: 60_000, timeoutMs: 5_000, run: async ({ mode }) => { seen = mode; during = (await inner.list())[0]; } }],
    });
    await runner.tick();
    expect(seen).toBe("observe");
    expect(during).toMatchObject({ active: false });
    expect((await inner.list())[0]).toMatchObject({ active: false });
  });

  test("a heartbeat with a stale generation aborts the run as lost (no takeover of an expired lease)", async () => {
    const f = setup({ job: { timeoutMs: 2_000, run: (ctx) => new Promise<void>((_r, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("stopped")))) } });
    const t = f.runner.tick();
    await Bun.sleep(2);
    // The lease expires, a rival runs and releases: the old holder's heartbeat must not become a new lease.
    f.tick(61_000);
    const b = await f.store.lease("spend-guard", "pod-b:2:bbbbbbbb", 60_000);
    await f.store.release("spend-guard", "pod-b:2:bbbbbbbb", b.generation);
    await t;
    expect(f.outcomes).toEqual([["spend-guard", "lost"]]);
    expect((await f.store.list())[0]).toMatchObject({ holder: "pod-b:2:bbbbbbbb", active: false });
  });

  test("a heartbeat in flight when the run ends leaves no orphan lease", async () => {
    const inner = new MemoryConsoleJobStore();
    let gate: (() => void) | undefined;
    const slow = {
      list: () => inner.list(), getMode: inner.getMode.bind(inner), setMode: inner.setMode.bind(inner), release: inner.release.bind(inner), report: inner.report.bind(inner),
      lease: async (job: ConsoleJob, h: string, ttl: number, g?: number) => {
        if (g === undefined) return inner.lease(job, h, ttl);
        await new Promise<void>((r) => { gate = r; });
        return inner.lease(job, h, ttl, g);
      },
    } as unknown as ConsoleJobStore;
    const f = setup({ store: slow, heartbeatMs: 200, job: { run: async () => { await Bun.sleep(260); } } });
    const t = f.runner.tick();
    await Bun.sleep(300);
    // The body has ended and the heartbeat is still waiting: the runner must wait for it before it releases.
    expect(f.outcomes).toEqual([]);
    gate?.();
    await t;
    expect(f.outcomes).toEqual([["spend-guard", "ok"]]);
    expect(await inner.lease("spend-guard", "pod-b:2:bbbbbbbb", 60_000)).toMatchObject({ granted: true });
  });

  test("the local deadline aborts the run when every heartbeat fails", async () => {
    const inner = new MemoryConsoleJobStore();
    const failing = {
      list: () => inner.list(), getMode: inner.getMode.bind(inner), setMode: inner.setMode.bind(inner), release: inner.release.bind(inner), report: inner.report.bind(inner),
      lease: async (job: ConsoleJob, h: string, ttl: number, g?: number) => {
        if (g !== undefined) throw new Error("db down");
        return inner.lease(job, h, ttl);
      },
    } as unknown as ConsoleJobStore;
    let reason = "";
    // leaseMs 100, heartbeat 20: the deadline is 80 ms after the send.
    const runner = new LeaderJobRunner({
      store: failing, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: () => {}, leaseMs: 100, heartbeatMs: 20,
      jobs: [{ name: "auth-refresh", intervalMs: 60_000, timeoutMs: 5_000, run: (ctx) => new Promise<void>((_r, rej) => ctx.signal.addEventListener("abort", () => { reason = String((ctx.signal.reason as Error).message); rej(new Error("stopped")); })) }],
    });
    const started = performance.now();
    await runner.tick();
    expect(reason).toBe("lease deadline passed");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("a heartbeat that throws synchronously is caught and the deadline still aborts", async () => {
    const inner = new MemoryConsoleJobStore();
    const throwing = {
      list: () => inner.list(), getMode: inner.getMode.bind(inner), setMode: inner.setMode.bind(inner), release: inner.release.bind(inner), report: inner.report.bind(inner),
      lease: (job: ConsoleJob, h: string, ttl: number, g?: number) => { if (g !== undefined) throw new Error("sync boom"); return inner.lease(job, h, ttl); },
    } as unknown as ConsoleJobStore;
    const logs: string[] = [];
    const outcomes: string[] = [];
    const runner = new LeaderJobRunner({
      store: throwing, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), metrics: { jobRun: (_j, o) => outcomes.push(o) }, leaseMs: 100, heartbeatMs: 20,
      jobs: [{ name: "pool-swap", intervalMs: 60_000, timeoutMs: 5_000, run: (ctx) => new Promise<void>((_r, rej) => ctx.signal.addEventListener("abort", () => rej(new Error("stopped")))) }],
    });
    await runner.tick();
    expect(outcomes).toEqual(["lost"]);
    const f = { logs };
    expect(f.logs.join("")).toContain("heartbeat_failed");
  });

  test("a timeout keeps the lease and the running flag until the body ends, and stop() waits for it", async () => {
    let bodyDone = false;
    const f = setup({ job: { name: "pool-swap", timeoutMs: 20, run: async () => { await Bun.sleep(150); bodyDone = true; } } });
    const t = f.runner.tick();
    await Bun.sleep(80);
    expect(bodyDone).toBe(false);
    expect(f.runner.isRunning("pool-swap")).toBe(true);
    expect(await f.store.lease("pool-swap", "pod-b:2:bbbbbbbb", 60_000)).toMatchObject({ granted: false });
    await f.runner.stop();
    expect(bodyDone).toBe(true);
    await t;
    expect(f.outcomes).toEqual([["pool-swap", "timeout"]]);
    expect(f.runner.isRunning("pool-swap")).toBe(false);
  });

  test("a body that never settles after its timeout is logged stuck, keeps the running flag and does not release the lease", async () => {
    let release: (() => void) | undefined;
    const store = new MemoryConsoleJobStore();
    const logs: string[] = [];
    const runner = new LeaderJobRunner({
      store, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: (l) => logs.push(l), heartbeatMs: 10, stuckGraceMs: 30,
      jobs: [{ name: "pool-swap", intervalMs: 60_000, timeoutMs: 20, run: () => new Promise<void>((r) => { release = r; }) }],
    });
    await runner.tick();
    expect(logs.join("")).toContain('"stuck":true');
    expect(runner.isRunning("pool-swap")).toBe(true);
    expect(await store.lease("pool-swap", "pod-b:2:bbbbbbbb", 60_000)).toMatchObject({ granted: false });
    release?.();
    await Bun.sleep(5);
    expect(runner.isRunning("pool-swap")).toBe(false);
  });

  test("stop() aborts a run at once, not at the next heartbeat", async () => {
    let abortedAt = 0;
    const store = new MemoryConsoleJobStore();
    const runner = new LeaderJobRunner({
      store, holder: "pod-a:1:aaaaaaaa", isLeader: () => true, isDraining: () => false, log: () => {}, heartbeatMs: 5_000,
      jobs: [{ name: "spend-guard", intervalMs: 60_000, timeoutMs: 10_000, run: (ctx) => new Promise<void>((r) => ctx.signal.addEventListener("abort", () => { abortedAt = performance.now(); r(); })) }],
    });
    void runner.tick();
    await Bun.sleep(10);
    const stopped = performance.now();
    await runner.stop();
    expect(abortedAt).toBeGreaterThan(0);
    expect(abortedAt - stopped).toBeLessThan(100);
  });

  test("runner log lines redact token-shaped text", async () => {
    const f = setup({ job: { run: async () => { throw new Error("upstream said Bearer SYNTHETIC_FIXTURE_abcdefghijklmnopqrstuvwxyz0123456789"); } } });
    await f.runner.tick();
    expect(f.logs.join("")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});
