import { spyOn } from "bun:test";
import { FULL_POOL_PROBE_IN_FLIGHT_MS } from "../../src/gateway/app.ts";

/**
 * Counts the requests that wait for a running renewal. Each one sets the timer that bounds its wait (`FULL_POOL_PROBE_IN_FLIGHT_MS`),
 * so a test needs no fixed sleep: `until(n)` resolves when `n` requests wait. Call `restore` when the test ends.
 */
export function watchFollowers() {
  const original = globalThis.setTimeout;
  let waiting = 0;
  const wake: Array<{ n: number; resolve: () => void }> = [];
  const handles = new Set<unknown>();
  let cleared = 0;
  const clearWake: Array<{ n: number; resolve: () => void }> = [];
  const originalClear = globalThis.clearTimeout;
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: Parameters<typeof originalClear>[0]) => {
    if (handles.delete(handle)) {
      cleared++;
      for (const w of clearWake.filter((x) => x.n <= cleared)) w.resolve();
    }
    return originalClear(handle);
  }) as typeof clearTimeout);
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((...[fn, delay, ...args]: Parameters<typeof original>) => {
    if (delay === FULL_POOL_PROBE_IN_FLIGHT_MS) {
      waiting++;
      for (const w of wake.filter((x) => x.n <= waiting)) w.resolve();
    }
    const handle = original(fn, delay, ...args);
    if (delay === FULL_POOL_PROBE_IN_FLIGHT_MS) handles.add(handle);
    return handle;
  }) as typeof setTimeout);
  return {
    until: (n: number) => waiting >= n ? Promise.resolve() : new Promise<void>((resolve) => { wake.push({ n, resolve }); }),
    /** Resolves when `n` waiting requests have stopped their wait timer: the server saw the client leave, or the renewal end. */
    untilLeft: (n: number) => cleared >= n ? Promise.resolve() : new Promise<void>((resolve) => { clearWake.push({ n, resolve }); }),
    restore: () => {
      spy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}
