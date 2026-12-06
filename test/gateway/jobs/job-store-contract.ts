import { expect, test } from "bun:test";
import type { JobStore } from "../../../src/gateway/jobs/store.ts";

/** `advance(ms)` moves the store clock (memory) or sleeps (Postgres, whose clock is the database). */
export function jobStoreContract(make: () => Promise<{ store: JobStore; advance(ms: number): Promise<void> }>): void {
  test("a job with no row is claimed with the defaults (enabled, on)", async () => {
    const { store } = await make();
    const row = await store.claim("alpha", "r1", 60_000);
    expect(row).toMatchObject({ job: "alpha", enabled: true, mode: "on", lastOkAt: null });
    expect(row?.lastStartAt).toBeTruthy();
  });

  test("a live claim blocks a second holder, and the claim ends with finish", async () => {
    const { store } = await make();
    expect(await store.claim("alpha", "r1", 60_000)).toBeDefined();
    expect(await store.claim("alpha", "r2", 60_000)).toBeUndefined();
    expect(await store.finish("alpha", "r1", { ok: true })).toBe(true);
    expect(await store.claim("alpha", "r2", 60_000)).toBeDefined();
  });

  test("an expired claim is taken by the next holder, and the old holder cannot finish (nothing is written)", async () => {
    const { store, advance } = await make();
    await store.claim("alpha", "r1", 40);
    await advance(120);
    expect(await store.claim("alpha", "r2", 60_000)).toBeDefined();
    expect(await store.finish("alpha", "r1", { ok: true, state: { late: true } })).toBe(false);
    const row = (await store.list()).find((r) => r.job === "alpha");
    expect(row?.lastOkAt).toBeNull();
    expect(row?.state).toEqual({});
  });

  test("finish records success, the error text (cut) and the state", async () => {
    const { store } = await make();
    await store.claim("alpha", "r1", 60_000);
    await store.finish("alpha", "r1", { ok: true, state: { cursor: 7 } });
    let row = (await store.list())[0];
    expect(row).toMatchObject({ lastError: null, state: { cursor: 7 }, claimUntil: null });
    expect(row?.lastOkAt).toBeTruthy();
    const okAt = row?.lastOkAt;
    await store.claim("alpha", "r1", 60_000);
    await store.finish("alpha", "r1", { ok: false, error: "x".repeat(500) });
    row = (await store.list())[0];
    expect(row?.lastError).toHaveLength(200);
    expect(row?.lastOkAt).toBe(okAt ?? null);
    expect(row?.state).toEqual({ cursor: 7 });
  });

  test("configure creates the row, changes only the given fields, and a disabled or off job is never claimed", async () => {
    const { store } = await make();
    expect(await store.configure("alpha", { enabled: false })).toMatchObject({ enabled: false, mode: "on" });
    expect(await store.claim("alpha", "r1", 60_000)).toBeUndefined();
    expect(await store.configure("alpha", { enabled: true, mode: "off" })).toMatchObject({ enabled: true, mode: "off" });
    expect(await store.claim("alpha", "r1", 60_000)).toBeUndefined();
    expect(await store.configure("alpha", { mode: "observe" })).toMatchObject({ enabled: true, mode: "observe" });
    expect(await store.claim("alpha", "r1", 60_000)).toMatchObject({ mode: "observe" });
  });

  test("list is sorted by job name", async () => {
    const { store } = await make();
    await store.configure("zeta", {});
    await store.configure("alpha", {});
    expect((await store.list()).map((r) => r.job)).toEqual(["alpha", "zeta"]);
  });
}
