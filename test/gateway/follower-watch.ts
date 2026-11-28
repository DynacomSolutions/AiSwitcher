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
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((...[fn, delay, ...args]: Parameters<typeof original>) => {
    if (delay === FULL_POOL_PROBE_IN_FLIGHT_MS) {
      waiting++;
      for (const w of wake.filter((x) => x.n <= waiting)) w.resolve();
    }
    return original(fn, delay, ...args);
  }) as typeof setTimeout);
  return {
    until: (n: number) => waiting >= n ? Promise.resolve() : new Promise<void>((resolve) => { wake.push({ n, resolve }); }),
    restore: () => spy.mockRestore(),
  };
}
