import { describe, expect, test } from "bun:test";
import { MemoryHoldShare, type HoldShare, type SharedHold } from "../../src/gateway/hold-share.ts";
import { HoldSync, HOLD_SYNC_TTL_MS, HOLD_SYNC_WAIT_MS } from "../../src/gateway/hold-sync.ts";

/** Synthetic keys only: a provider, a member and a model scope. */
const KEY = "gemini\u0000member-a\u0000model\u0000Gemini";

function replica(share: HoldShare, clock: { t: number }, errors: string[] = []) {
  const exhausted = new Map<string, number>();
  const applied: Array<[string, number]> = [];
  const dropped: string[] = [];
  const sync = new HoldSync({
    provider: "gemini",
    share,
    now: () => clock.t,
    exhausted,
    apply: (h, until) => { exhausted.set(h.key, until); applied.push([h.key, until]); },
    drop: (key) => { exhausted.delete(key); dropped.push(key); },
    onError: (op) => errors.push(op),
  });
  return { exhausted, applied, dropped, sync };
}

describe("hold sync", () => {
  test("a hold that one replica publishes is taken by another replica with the same end time", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    const b = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED", family: "Gemini" }, clock.t + 3_600_000);
    await b.sync.pull();
    expect(b.exhausted.get(KEY)).toBe(clock.t + 3_600_000);
    expect(b.applied).toHaveLength(1);
  });

  test("a pull inside the fresh window reads nothing again", async () => {
    const clock = { t: 1_000_000 };
    let lists = 0;
    const share = new MemoryHoldShare(() => clock.t);
    const counted: HoldShare = { put: (p, h, t) => share.put(p, h, t), remove: (p, k) => share.remove(p, k), list: (p) => { lists++; return share.list(p); } };
    const b = replica(counted, clock);
    await b.sync.pull();
    await b.sync.pull();
    clock.t += HOLD_SYNC_TTL_MS - 1;
    await b.sync.pull();
    expect(lists).toBe(1);
    clock.t += 2;
    await b.sync.pull();
    await Promise.resolve();
    expect(lists).toBe(2);
  });

  test("a hold that another replica ends (the member served again) is dropped, but a hold this replica set itself stays", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    const b = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 600_000);
    await b.sync.pull();
    a.sync.retract(KEY);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.dropped).toEqual([KEY]);
    expect(b.exhausted.has(KEY)).toBe(false);
    // b sets a hold of its own at the same key. A later pull that finds no row keeps it.
    b.exhausted.set(KEY, clock.t + 600_000);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.exhausted.has(KEY)).toBe(true);
  });

  test("a hold that another replica shortens is shortened here too, and a longer one extends it", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    const b = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 3_600_000);
    await b.sync.pull();
    const shortUntil = clock.t + 60_000;
    a.sync.publish({ key: KEY, kind: "rate", reason: "false_429" }, shortUntil);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.exhausted.get(KEY)).toBe(shortUntil);
    const longUntil = clock.t + 7_200_000;
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, longUntil);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await new Promise((r) => setTimeout(r, 0));
    expect(b.exhausted.get(KEY)).toBe(longUntil);
  });

  test("a table that fails keeps the local holds, counts the error and never throws", async () => {
    const clock = { t: 1_000_000 };
    const errors: string[] = [];
    const down: HoldShare = { put: async () => { throw new Error("down"); }, remove: async () => { throw new Error("down"); }, list: async () => { throw new Error("down"); } };
    const b = replica(down, clock, errors);
    b.exhausted.set(KEY, clock.t + 10_000);
    await b.sync.pull();
    b.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 10_000);
    b.sync.retract(KEY);
    await new Promise((r) => setTimeout(r, 0));
    expect(b.exhausted.get(KEY)).toBe(clock.t + 10_000);
    expect(errors.sort()).toEqual(["list", "put", "remove"]);
  });

  test("a table that never answers delays a request by the wait limit at most", async () => {
    const clock = { t: 1_000_000 };
    const hung: HoldShare = { put: async () => {}, remove: async () => {}, list: () => new Promise<SharedHold[]>(() => {}) };
    const b = replica(hung, clock);
    const started = Date.now();
    await b.sync.pull();
    expect(Date.now() - started).toBeLessThan(HOLD_SYNC_WAIT_MS + 500);
  });
});
