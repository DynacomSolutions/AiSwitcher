import { describe, expect, test } from "bun:test";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  installChunkReloadListener,
  isChunkLoadError,
  tryReloadForChunkError,
  withChunkReload,
} from "../../apps/web/src/lib/chunk-reload.ts";

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

describe("isChunkLoadError", () => {
  test("recognises Chrome, Safari, Firefox and ChunkLoadError dynamic import failures", () => {
    expect(
      isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://example.invalid/assets/usage-1234.js")),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new TypeError("error loading dynamically imported module: https://example.invalid/assets/models-5678.js"))).toBe(
      true,
    );

    const chunkErr = new Error("Loading chunk 42 failed.");
    chunkErr.name = "ChunkLoadError";
    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(isChunkLoadError(new Error("ChunkLoadError: Loading chunk usage failed"))).toBe(true);
    expect(isChunkLoadError(new Error("Wrapper error", { cause: new TypeError("Failed to fetch dynamically imported module: /assets/a.js") }))).toBe(
      true,
    );
  });

  test("ignores unrelated runtime errors", () => {
    expect(isChunkLoadError(new SyntaxError("Unexpected token '<'"))).toBe(false);
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isChunkLoadError(new ReferenceError("foo is not defined"))).toBe(false);
    expect(isChunkLoadError(new Error("Network request failed"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(42)).toBe(false);
  });
});

describe("tryReloadForChunkError", () => {
  test("reloads once on first chunk error and prevents reload loops within the cooldown window", () => {
    const storage = makeMemoryStorage();
    let now = 1_000_000;
    let reloads = 0;
    let swUpdates = 0;

    const first = tryReloadForChunkError({
      now: () => now,
      storage,
      reload: () => {
        reloads += 1;
      },
      updateServiceWorker: () => {
        swUpdates += 1;
      },
    });
    expect(first).toBe(true);
    expect(reloads).toBe(1);
    expect(swUpdates).toBe(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(now));

    // A second failure within the cooldown window must not trigger another reload.
    now += CHUNK_RELOAD_COOLDOWN_MS - 1;
    const second = tryReloadForChunkError({
      now: () => now,
      storage,
      reload: () => {
        reloads += 1;
      },
      updateServiceWorker: () => {
        swUpdates += 1;
      },
    });
    expect(second).toBe(false);
    expect(reloads).toBe(1);
    expect(swUpdates).toBe(1);
  });

  test("allows another reload after the cooldown expires", () => {
    const storage = makeMemoryStorage();
    let now = 2_000_000;
    let reloads = 0;

    expect(
      tryReloadForChunkError({
        now: () => now,
        storage,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).toBe(true);
    expect(reloads).toBe(1);

    now += CHUNK_RELOAD_COOLDOWN_MS;
    expect(
      tryReloadForChunkError({
        now: () => now,
        storage,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).toBe(true);
    expect(reloads).toBe(2);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(now));
  });

  test("behaves safely without throwing or looping when sessionStorage throws", () => {
    let reloads = 0;

    const throwingGet = {
      getItem(): string | null {
        throw new DOMException("Storage disabled", "SecurityError");
      },
      setItem(): void {},
    };
    expect(
      tryReloadForChunkError({
        storage: throwingGet,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).toBe(false);
    expect(reloads).toBe(0);

    const throwingSet = {
      getItem(): string | null {
        return null;
      },
      setItem(): void {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
    };
    expect(
      tryReloadForChunkError({
        storage: throwingSet,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).toBe(false);
    expect(reloads).toBe(0);

    expect(
      tryReloadForChunkError({
        storage: null,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).toBe(false);
    expect(reloads).toBe(0);
  });
});

describe("installChunkReloadListener", () => {
  test("prevents default and reloads once on vite:preloadError, then lets cooldown-suppressed errors propagate", () => {
    const target = new EventTarget();
    const storage = makeMemoryStorage();
    let now = 5_000_000;
    let reloads = 0;

    const uninstall = installChunkReloadListener(target, {
      now: () => now,
      storage,
      reload: () => {
        reloads += 1;
      },
      updateServiceWorker: () => {},
    });

    const firstEvent = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(firstEvent);
    expect(firstEvent.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);

    now += 1_000;
    const secondEvent = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(secondEvent);
    expect(secondEvent.defaultPrevented).toBe(false);
    expect(reloads).toBe(1);

    uninstall();
  });
});

describe("withChunkReload", () => {
  test("rethrows unrelated errors without reloading and rethrows chunk errors within cooldown", async () => {
    const storage = makeMemoryStorage();
    let reloads = 0;

    const syntaxErr = new SyntaxError("Unexpected token");
    await expect(
      withChunkReload(() => Promise.reject(syntaxErr), {
        storage,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).rejects.toThrow(syntaxErr);
    expect(reloads).toBe(0);

    // Seed storage with a recent reload timestamp so cooldown suppresses another reload.
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, "1000");
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: /assets/usage-1234.js");
    await expect(
      withChunkReload(() => Promise.reject(chunkErr), {
        now: () => 5000,
        storage,
        reload: () => {
          reloads += 1;
        },
        updateServiceWorker: () => {},
      }),
    ).rejects.toThrow(chunkErr);
    expect(reloads).toBe(0);
  });
});
