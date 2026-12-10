import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useSearchParams } from "react-router-dom";

import { consoleHeaders } from "./api";
import {
  changedKeys, cleanPages, emptyPage, mergeServerPages, overlayParams, prefsFromPatch, withSavedDefaults,
  type PrefPage, type PrefPages, type PrefValue,
} from "./filter-preferences-core";
import { useUrlState, type UrlSchema, type UrlState, type UrlStatePatch } from "./url-state";

const STORAGE_KEY = "ais_console_filter_prefs_v1";
const ENDPOINT = "/api/preferences/filters";
export const PREFS_DEBOUNCE_MS = 600;

/**
 * The saved filters and chart controls of the console pages. One store for the whole app:
 * - starts from localStorage, read at once, so the first render already has the saved view (no flash);
 * - loads `GET /api/preferences/filters` once at boot and then takes the server copy, keeping only the local keys that are still unsent;
 * - on a change it saves to localStorage at once and sends `PATCH /api/preferences/filters` after a short quiet time.
 */
let pages: PrefPages = readCache();
let pending: Record<string, Record<string, PrefValue>> = {};
let inFlight: Record<string, Record<string, PrefValue>> = {};
let chain: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let loaded = false;
const listeners = new Set<() => void>();

function readCache(): PrefPages {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? cleanPages({ pages: JSON.parse(raw) }) : {};
  } catch {
    return {};
  }
}

function writeCache(): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(pages));
  } catch { /* a full or blocked storage only costs the zero-flash start */ }
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Sends the pending batch. Flushes run one after another, so two saves never reach the server out of order. */
function flush(): Promise<void> {
  timer = undefined;
  chain = chain.then(sendBatch, sendBatch);
  return chain;
}

async function sendBatch(): Promise<void> {
  const batch = pending;
  pending = {};
  inFlight = batch;
  for (const [page, filters] of Object.entries(batch)) {
    try {
      const headers = consoleHeaders();
      headers.set("Content-Type", "application/json");
      headers.set("X-AIS-Console", "1");
      const res = await fetch(ENDPOINT, { method: "PATCH", headers, body: JSON.stringify({ page, filters }) });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      // Keep the change for a later send. The local copy already holds it, so the page is right in this browser.
      pending[page] = { ...filters, ...(pending[page] ?? {}) };
      timer ??= setTimeout(() => void flush(), PREFS_DEBOUNCE_MS * 10);
    }
    delete inFlight[page];
  }
  inFlight = {};
}

/** Load the server copy once. Safe to call again: only the first call asks. */
export async function loadFilterPreferences(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const res = await fetch(ENDPOINT, { headers: consoleHeaders() });
    if (!res.ok) return;
    const server = cleanPages(await res.json());
    pages = mergeServerPages(server, pages, pending, inFlight);
    writeCache();
    emit();
  } catch { /* offline or no server: the local copy stands */ }
}

export function savedPage(page: string): PrefPage {
  return Object.hasOwn(pages, page) ? pages[page] : emptyPage();
}

/** Save the changed keys of one page: state and localStorage now, the server after the debounce. */
export function savePageFilters(page: string, values: Readonly<Record<string, PrefValue>>): void {
  const changed = changedKeys(savedPage(page), values);
  if (Object.keys(changed).length === 0) return;
  pages = { ...pages, [page]: { ...savedPage(page), ...changed } };
  writeCache();
  pending[page] = { ...(pending[page] ?? {}), ...changed };
  if (timer !== undefined) clearTimeout(timer);
  timer = setTimeout(() => void flush(), PREFS_DEBOUNCE_MS);
  emit();
}

export interface PageFilterOptions {
  canonical?: boolean;
  /** Keys that never stick: a search text, a chart range, a list of open rows. */
  exclude?: readonly string[];
}

/**
 * The filters of one page in the query string, with saved preferences behind them.
 * Precedence: a key in the URL, then the saved value, then the default of the schema. A URL is never rewritten on mount
 * because of a preference. A change writes the URL (history replace) and saves the keys it touched.
 */
export function usePageFilters<S extends UrlSchema>(page: string, schema: S, options: PageFilterOptions = {}): [UrlState<S>, (patch: UrlStatePatch<S>) => void] {
  const saved = useSyncExternalStore(subscribe, () => savedPage(page), () => emptyPage());
  const exclude = options.exclude;
  const effective = useMemo(() => withSavedDefaults(schema, saved, exclude), [schema, saved, exclude]);
  return useUrlState(effective, {
    writeSchema: schema,
    ...(options.canonical === undefined ? {} : { canonical: options.canonical }),
    onChange: (touched) => savePageFilters(page, prefsFromPatch(schema, touched, exclude)),
  });
}

/**
 * `useSearchParams` with saved preferences behind it, for a page that reads its own query string. The params it returns hold the
 * address, plus the saved value of each of `keys` that the address does not carry. A write saves those keys.
 * `current()` gives the same overlay on the live address, for a handler that must not use the render copy.
 */
export function useSavedSearchParams(page: string, keys: readonly string[]): [URLSearchParams, (next: URLSearchParams) => void, () => URLSearchParams] {
  const [raw, setRaw] = useSearchParams();
  const saved = useSyncExternalStore(subscribe, () => savedPage(page), () => emptyPage());
  const text = raw.toString();
  const params = useMemo(() => overlayParams(new URLSearchParams(text), saved, keys), [text, saved, keys]);
  const set = useCallback((next: URLSearchParams) => {
    setRaw(next, { replace: true });
    savePageFilters(page, Object.fromEntries(keys.map((key) => [key, next.get(key) ?? ""])));
  }, [page, keys, setRaw]);
  const current = useCallback(() => overlayParams(new URLSearchParams(window.location.search), savedPage(page), keys), [page, keys]);
  return [params, set, current];
}
