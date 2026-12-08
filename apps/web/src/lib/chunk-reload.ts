export const CHUNK_RELOAD_STORAGE_KEY = "ais:chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /\bchunkloaderror\b/i,
  /loading (?:css )?chunk \S+ failed/i,
];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ServiceWorkerRegistrationLike {
  update(): Promise<unknown>;
}

interface ServiceWorkerContainerLike {
  getRegistrations(): Promise<readonly ServiceWorkerRegistrationLike[]>;
}

interface BrowserWindowLike {
  sessionStorage?: StorageLike;
  location?: { reload(): void };
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

export interface ChunkReloadDeps {
  now?: () => number;
  storage?: StorageLike | null;
  reload?: () => void;
  updateServiceWorker?: () => Promise<unknown> | void;
  cooldownMs?: number;
}

function getBrowserWindow(): BrowserWindowLike | undefined {
  return (globalThis as { window?: BrowserWindowLike }).window;
}

function getServiceWorkerContainer(): ServiceWorkerContainerLike | undefined {
  const nav = (globalThis as { navigator?: { serviceWorker?: ServiceWorkerContainerLike } }).navigator;
  return nav?.serviceWorker;
}

/** Return true when `error` looks like a stale/failed lazy ES module or chunk load. */
export function isChunkLoadError(error: unknown, depth = 0): boolean {
  if (error == null || depth > 2) return false;

  if (typeof error === "string") {
    return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(error));
  }

  if (typeof error !== "object") return false;

  const record = error as { name?: unknown; message?: unknown; cause?: unknown };
  if (typeof record.name === "string" && record.name === "ChunkLoadError") {
    return true;
  }
  if (typeof record.message === "string" && CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(record.message as string))) {
    return true;
  }
  if ("cause" in record && record.cause !== undefined && record.cause !== error) {
    return isChunkLoadError(record.cause, depth + 1);
  }
  return false;
}

/** Best-effort trigger for any registered service worker to check for a newer release. */
export function updateRegisteredServiceWorkers(): void {
  const sw = getServiceWorkerContainer();
  if (!sw || typeof sw.getRegistrations !== "function") return;
  try {
    void sw
      .getRegistrations()
      .then((registrations) => Promise.all(registrations.map((registration) => registration.update().catch(() => {}))))
      .catch(() => {});
  } catch {
    // Ignore restricted environments where serviceWorker access throws.
  }
}

function getDefaultStorage(): StorageLike | null {
  const win = getBrowserWindow();
  if (!win) return null;
  try {
    return win.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function defaultReload(): void {
  getBrowserWindow()?.location?.reload();
}

/** Update any registered service worker (best-effort) and reload the current page. */
export function reloadPageWithServiceWorkerUpdate(
  deps: Pick<ChunkReloadDeps, "reload" | "updateServiceWorker"> = {},
): void {
  const updateSw = deps.updateServiceWorker ?? updateRegisteredServiceWorkers;
  const reload = deps.reload ?? defaultReload;
  try {
    const result = updateSw();
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      void (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Never block reload if service worker update throws synchronously.
  }
  reload();
}

/**
 * Attempt a single self-update reload after a stale chunk error.
 * Returns true if a reload was triggered, or false if suppressed by the cooldown
 * window or because sessionStorage cannot safely persist the loop guard.
 */
export function tryReloadForChunkError(deps: ChunkReloadDeps = {}): boolean {
  const now = deps.now ?? Date.now;
  const cooldownMs = deps.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;
  const storage = "storage" in deps ? deps.storage : getDefaultStorage();
  if (!storage) return false;

  const currentNow = now();
  let lastRaw: string | null;
  try {
    lastRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
  } catch {
    return false;
  }

  if (lastRaw !== null && lastRaw !== "") {
    const lastAt = Number(lastRaw);
    if (Number.isFinite(lastAt) && currentNow - lastAt >= 0 && currentNow - lastAt < cooldownMs) {
      return false;
    }
  }

  try {
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(currentNow));
  } catch {
    return false;
  }

  reloadPageWithServiceWorkerUpdate(deps);
  return true;
}

/**
 * Listen for Vite's `vite:preloadError` event and trigger a guarded reload.
 * Calls `event.preventDefault()` only when a reload is triggered so that a
 * cooldown-suppressed error still reaches the React error boundary.
 */
export function installChunkReloadListener(
  target: Pick<EventTarget, "addEventListener" | "removeEventListener"> | undefined = getBrowserWindow(),
  deps?: ChunkReloadDeps,
): () => void {
  if (!target) return () => {};
  const onPreloadError = (event: Event) => {
    if (tryReloadForChunkError(deps)) {
      event.preventDefault();
    }
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}

/**
 * Wrap a dynamic import promise factory so a stale chunk error triggers one
 * guarded reload and keeps the promise pending until navigation completes.
 */
export function withChunkReload<T>(
  importer: () => Promise<T>,
  deps?: ChunkReloadDeps,
): Promise<T> {
  return importer().catch((error: unknown) => {
    if (isChunkLoadError(error) && tryReloadForChunkError(deps)) {
      return new Promise<never>(() => {});
    }
    throw error;
  });
}
