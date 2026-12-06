import { describe, expect, test } from "bun:test";
import { MemoryConsoleJobStore, type ConsoleJobStore } from "../../../src/gateway/console-jobs.ts";
import { LeaderJobRunner, type JobDef, type JobOutcome } from "../../../src/gateway/jobs/runner.ts";

const T0 = Date.parse("2026-12-07T00:00:00.000Z");

function setup(over: { leader?: () => boolean; draining?: () => boolean; store?: ConsoleJobStore; job?: Partial<JobDef> } = {}) {
  let clock = T0;
  const store = over.store ?? new MemoryConsoleJobStore(() => clock);
  const outcomes: Array<[string, string]> = [];
  const logs: string[] = [];
  const runs: string[] = [];
  const job: JobDef = { name: "spend-guard", intervalMs: 1_000, timeoutMs: 5_000, run: async () => { runs.push("ran"); }, ...over.job };
  const runner = new LeaderJobRunner({
    store, jobs: [job], isLeader: over.leader ?? (() => true), isDraining: over.draining ?? (() => false), holder: "pod-a:1:aaaaaaaa",
    metrics: { jobRun: (j, o: JobOutcome) => outcomes.push([j, o]) }, log: (l) => logs.push(l), now: () => clock, random: () => 0, heartbeatMs: 10,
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
    const down = { lease: async () => { throw new Error("db down"); }, report: async () => { throw new Error("db down"); }, release: async () => { throw new Error("db down"); } } as unknown as ConsoleJobStore;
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
});
