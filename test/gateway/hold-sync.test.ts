import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  decodeHoldKey,
  encodeHoldKey,
  MemoryHoldShare,
  PgHoldShare,
  type HoldShare,
  type SharedHold,
} from "../../src/gateway/hold-share.ts";
import { HoldSync, HOLD_SYNC_TTL_MS, HOLD_SYNC_WAIT_MS } from "../../src/gateway/hold-sync.ts";

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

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
    await flush();
    await b.sync.pull();
    await flush();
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
    await flush();
    await b.sync.pull();
    await flush();
    clock.t += HOLD_SYNC_TTL_MS - 1;
    await b.sync.pull();
    await flush();
    expect(lists).toBe(1);
    clock.t += 2;
    await b.sync.pull();
    await flush();
    await Promise.resolve();
    expect(lists).toBe(2);
  });

  test("a hold that another replica ends (the member served again) is dropped, but a hold this replica set itself stays", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    const b = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 600_000);
    await flush();
    await b.sync.pull();
    await flush();
    a.sync.retract(KEY);
    await flush();
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await flush();
    expect(b.dropped).toEqual([KEY]);
    expect(b.exhausted.has(KEY)).toBe(false);
    // b sets a hold of its own at the same key. A later pull that finds no row keeps it.
    b.exhausted.set(KEY, clock.t + 600_000);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await flush();
    expect(b.exhausted.has(KEY)).toBe(true);
  });

  test("a hold that another replica shortens is shortened here too, and a longer one extends it", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    const b = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 3_600_000);
    await flush();
    await b.sync.pull();
    await flush();
    const shortUntil = clock.t + 60_000;
    a.sync.publish({ key: KEY, kind: "rate", reason: "false_429" }, shortUntil);
    await flush();
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await flush();
    expect(b.exhausted.get(KEY)).toBe(shortUntil);
    const longUntil = clock.t + 7_200_000;
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, longUntil);
    await flush();
    clock.t += HOLD_SYNC_TTL_MS + 1;
    await b.sync.pull();
    await flush();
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

  test("a table that never answers delays only the first request, by the wait limit at most; later requests never wait", async () => {
    const clock = { t: 1_000_000 };
    let lists = 0;
    const hung: HoldShare = { put: async () => {}, remove: async () => {}, list: () => { lists++; return new Promise<SharedHold[]>(() => {}); } };
    const errors: string[] = [];
    const b = replica(hung, clock, errors);
    const first = Date.now();
    await b.sync.pull();
    expect(Date.now() - first).toBeGreaterThanOrEqual(HOLD_SYNC_WAIT_MS - 100);
    expect(Date.now() - first).toBeLessThan(HOLD_SYNC_WAIT_MS + 500);
    const later = Date.now();
    for (let i = 0; i < 20; i++) {
      clock.t += 500; // 10 s in all
      await b.sync.pull();
    }
    expect(Date.now() - later).toBeLessThan(200);
    expect(lists).toBeGreaterThanOrEqual(1);
    expect(lists).toBeLessThanOrEqual(1 + 10 / (HOLD_SYNC_TTL_MS / 1000)); // one start per interval at most
  });

  test("a table that fails fast is asked once per interval, not once per request, and no request waits", async () => {
    const clock = { t: 1_000_000 };
    let lists = 0;
    const errors: string[] = [];
    const down: HoldShare = { put: async () => {}, remove: async () => {}, list: async () => { lists++; throw new Error("down"); } };
    const b = replica(down, clock, errors);
    const started = Date.now();
    for (let i = 0; i < 50; i++) await b.sync.pull(); // the clock does not move: one interval
    await new Promise((r) => setTimeout(r, 0));
    expect(lists).toBe(1);
    expect(errors).toEqual(["list"]);
    expect(Date.now() - started).toBeLessThan(500);
    clock.t += HOLD_SYNC_TTL_MS;
    await b.sync.pull();
    await new Promise((r) => setTimeout(r, 0));
    expect(lists).toBe(2);
  });

  test("after the first read a pull serves the local holds at once while a slow read runs in the background", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    let gate: (() => void) | undefined;
    const slow: HoldShare = { put: (p, h, t) => share.put(p, h, t), remove: (p, k) => share.remove(p, k), list: async (p) => { if (gate === undefined) return share.list(p); await new Promise<void>((r) => { gate = r; }); return share.list(p); } };
    const a = replica(share, clock);
    const b = replica(slow, clock);
    await b.sync.pull(); // first read: fast
    gate = () => {};
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 3_600_000);
    clock.t += HOLD_SYNC_TTL_MS + 1;
    const started = Date.now();
    await b.sync.pull();
    expect(Date.now() - started).toBeLessThan(200);
    expect(b.exhausted.has(KEY)).toBe(false); // not yet: the read is still running
    gate();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(b.exhausted.get(KEY)).toBe(clock.t + 3_600_000);
  });

  test("writes of one key run in order: a retract that follows a slow publish removes the row, it never comes back", async () => {
    const clock = { t: 1_000_000 };
    const mem = new MemoryHoldShare(() => clock.t);
    const slowPut: HoldShare = { put: async (p, h, t) => { await new Promise((r) => setTimeout(r, 30)); await mem.put(p, h, t); }, remove: (p, k) => mem.remove(p, k), list: (p) => mem.list(p) };
    const a = replica(slowPut, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 3_600_000);
    a.sync.retract(KEY);
    await new Promise((r) => setTimeout(r, 120));
    expect(await mem.list("gemini")).toEqual([]);
  });

  test("a local hold that the keep rule names is never replaced or dropped by a shared hold", async () => {
    const clock = { t: 1_000_000 };
    const share = new MemoryHoldShare(() => clock.t);
    const a = replica(share, clock);
    a.sync.publish({ key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, clock.t + 3_600_000);
    const b = replica(share, clock);
    const kept = new Set([KEY]);
    const sync = new HoldSync({ provider: "gemini", share, now: () => clock.t, exhausted: b.exhausted, keep: (k) => kept.has(k), apply: () => { throw new Error("must not apply"); }, drop: () => { throw new Error("must not drop"); } });
    b.exhausted.set(KEY, clock.t + 1_000);
    await sync.pull();
    expect(b.exhausted.get(KEY)).toBe(clock.t + 1_000);
  });
});

describe("hold share", () => {
  test("a rate hold never shortens a longer hold at the same key; a false 429 may; an ended hold is replaced", async () => {
    let t = 1_000_000;
    const share = new MemoryHoldShare(() => t);
    await share.put("gemini", { key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, 3_600_000);
    await share.put("gemini", { key: KEY, kind: "rate", reason: "RESOURCE_EXHAUSTED" }, 30_000);
    expect((await share.list("gemini"))[0]).toMatchObject({ kind: "quota", remainingMs: 3_600_000 });
    await share.put("gemini", { key: KEY, kind: "quota", reason: "QUOTA_EXHAUSTED" }, 7_200_000);
    expect((await share.list("gemini"))[0]!.remainingMs).toBe(7_200_000);
    await share.put("gemini", { key: KEY, kind: "rate", reason: "false_429" }, 60_000);
    expect((await share.list("gemini"))[0]).toMatchObject({ kind: "rate", reason: "false_429", remainingMs: 60_000 });
    t += 61_000;
    await share.put("gemini", { key: KEY, kind: "rate", reason: "RESOURCE_EXHAUSTED" }, 30_000);
    expect((await share.list("gemini"))[0]).toMatchObject({ reason: "RESOURCE_EXHAUSTED", remainingMs: 30_000 });
  });

  test("hold key encoding removes NUL bytes and round-trips keys with NUL and percent characters", () => {
    const samples = [
      KEY,
      "",
      "plain-key",
      "\u0000",
      "%",
      "%00",
      "%25",
      "%2500",
      "%\u0000%",
      "gemini\u0000member-a%25\u0000%00\u0000Gemini",
    ];
    for (const raw of samples) {
      const encoded = encodeHoldKey(raw);
      expect(encoded.includes("\u0000")).toBe(false);
      expect(decodeHoldKey(encoded)).toBe(raw);
    }
  });

  test("PgHoldShare encodes keys on write and delete and decodes them on list", async () => {
    const rawKey = "gemini\u0000member-a%25\u0000model\u0000Gemini";
    const stored = new Map<string, { key: string; kind: string; reason: string; family: string | null; remaining_ms: number }>();
    const fakeSql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join("?");
      if (query.startsWith("INSERT INTO provider_holds")) {
        const [, key, kind, reason, family] = values as [string, string, string, string, string | null];
        expect(key.includes("\u0000")).toBe(false);
        stored.set(key, { key, kind, reason, family, remaining_ms: 60_000 });
        return [];
      }
      if (query.startsWith("DELETE FROM provider_holds WHERE provider = ? AND key = ?")) {
        const [, key] = values as [string, string];
        expect(key.includes("\u0000")).toBe(false);
        stored.delete(key);
        return [];
      }
      if (query.startsWith("SELECT key, kind, reason, family")) {
        return [...stored.values()];
      }
      return [];
    }) as unknown as SQL;

    const share = new PgHoldShare(fakeSql);
    await share.put("gemini", { key: rawKey, kind: "quota", reason: "QUOTA_EXHAUSTED", family: "Gemini" }, 60_000);
    expect(await share.list("gemini")).toEqual([
      { key: rawKey, kind: "quota", reason: "QUOTA_EXHAUSTED", family: "Gemini", remainingMs: 60_000 },
    ]);
    await share.remove("gemini", rawKey);
    expect(await share.list("gemini")).toEqual([]);
  });
});
