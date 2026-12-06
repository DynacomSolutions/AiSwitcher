import { describe, expect, test } from "bun:test";
import { LeaderJobRunner, type JobDef, type JobOutcome } from "../../../src/gateway/jobs/runner.ts";
import { MemoryJobStore, type JobStore } from "../../../src/gateway/jobs/store.ts";

function rig(over: { jobs?: JobDef[]; store?: JobStore } = {}) {
  let t = 1_800_000_000_000;
  const store = over.store ?? new MemoryJobStore(() => t);
  const outcomes: string[] = [];
  const logs: string[] = [];
  const make = (holder: string, flags: { leader: boolean; draining?: boolean }, jobs: JobDef[]) =>
    new LeaderJobRunner({
      store, jobs, holder, now: () => t, random: () => 0, log: (l) => logs.push(l),
      isLeader: () => flags.leader, isDraining: () => flags.draining === true,
      metrics: { jobRun: (job, o) => outcomes.push(`${job}:${o}`) },
    });
  return { store, make, outcomes, logs, advance: (ms: number) => { t += ms; } };
}
const job = (name: string, run: JobDef["run"], over: Partial<JobDef> = {}): JobDef => ({ name, intervalMs: 60_000, timeoutMs: 5_000, run, ...over });

describe("LeaderJobRunner", () => {
  test("a follower runs nothing; the leader runs the job", async () => {
    const r = rig();
    let runs = 0;
    const j = job("alpha", async () => { runs += 1; });
    await r.make("a", { leader: false }, [j]).tick();
    expect(runs).toBe(0);
    await r.make("b", { leader: true }, [j]).tick();
    expect(runs).toBe(1);
    expect((await r.store.list())[0]?.lastOkAt).toBeTruthy();
  });

  test("two leaders after a split run the job once per tick (the claim fences them)", async () => {
    const r = rig();
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const j = job("alpha", async () => { runs += 1; await gate; });
    const a = r.make("a", { leader: true }, [j]);
    const b = r.make("b", { leader: true }, [j]);
    const pa = a.tick();
    await new Promise((res) => setTimeout(res, 5));
    await b.tick();
    release();
    await pa;
    expect(runs).toBe(1);
    expect(r.outcomes).toContain("alpha:skipped");
  });

  test("leader loss in the middle of a run: the stale claim expires, the next leader finishes, the old run writes nothing", async () => {
    const r = rig();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const flags = { leader: true };
    const first = r.make("a", flags, [job("alpha", async () => { await gate; return { by: "a" }; })]);
    const p = first.tick();
    await new Promise((res) => setTimeout(res, 5));
    flags.leader = false;
    r.advance(5_000 + 15_000 + 1);
    const second = r.make("b", { leader: true }, [job("alpha", async () => ({ by: "b" }))]);
    await second.tick();
    release();
    await p;
    const row = (await r.store.list())[0];
    expect(row?.state).toEqual({ by: "b" });
    expect(r.outcomes).toContain("alpha:lost");
  });

  test("two ticks in a row run the job once; it runs again after its interval", async () => {
    const r = rig();
    let runs = 0;
    const run = r.make("a", { leader: true }, [job("alpha", async () => { runs += 1; })]);
    await run.tick();
    await run.tick();
    expect(runs).toBe(1);
    r.advance(60_001);
    await run.tick();
    expect(runs).toBe(2);
  });

  test("a disabled or off job runs nothing; observe passes the mode", async () => {
    const r = rig();
    const modes: string[] = [];
    const run = r.make("a", { leader: true }, [job("alpha", async (ctx) => { modes.push(ctx.mode); }, { intervalMs: 1_000 })]);
    await r.store.configure("alpha", { enabled: false });
    await run.tick();
    await r.store.configure("alpha", { enabled: true, mode: "off" });
    r.advance(2_000);
    await run.tick();
    expect(modes).toEqual([]);
    await r.store.configure("alpha", { mode: "observe" });
    r.advance(2_000);
    await run.tick();
    expect(modes).toEqual(["observe"]);
  });

  test("a throw is recorded as an error and does not stop the other job; a hung job times out", async () => {
    const r = rig();
    let beta = 0;
    const run = r.make("a", { leader: true }, [
      job("alpha", async () => { throw new Error("boom"); }),
      job("beta", async () => { beta += 1; }),
      job("gamma", () => new Promise(() => {}), { timeoutMs: 20 }),
    ]);
    await run.tick();
    expect(beta).toBe(1);
    const rows = Object.fromEntries((await r.store.list()).map((x) => [x.job, x]));
    expect(rows.alpha?.lastError).toBe("boom");
    expect(rows.gamma?.lastError).toContain("timed out");
    expect(r.outcomes).toEqual(expect.arrayContaining(["alpha:error", "beta:ok", "gamma:timeout"] as `${string}:${JobOutcome}`[]));
  });

  test("fail open: a store that cannot answer skips the tick, counts degraded and never throws", async () => {
    const broken: JobStore = {
      list: async () => { throw new Error("db down"); },
      configure: async () => { throw new Error("db down"); },
      claim: async () => { throw new Error("db down"); },
      finish: async () => { throw new Error("db down"); },
    };
    const r = rig({ store: broken });
    let runs = 0;
    await r.make("a", { leader: true }, [job("alpha", async () => { runs += 1; })]).tick();
    expect(runs).toBe(0);
    expect(r.outcomes).toEqual(["alpha:degraded"]);
    expect(r.logs[0]).toContain('"outcome":"degraded"');
  });

  test("a draining replica starts nothing; invalid or duplicate names are refused at build", async () => {
    const r = rig();
    let runs = 0;
    await r.make("a", { leader: true, draining: true }, [job("alpha", async () => { runs += 1; })]).tick();
    expect(runs).toBe(0);
    expect(() => r.make("a", { leader: true }, [job("Bad Name", async () => {})])).toThrow();
    expect(() => r.make("a", { leader: true }, [job("alpha", async () => {}), job("alpha", async () => {})])).toThrow();
  });
});
