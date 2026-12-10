import type { Hono } from "hono";

/**
 * Admin routes of the console page preferences: the saved filters and chart controls of each console page.
 * They sit behind the admin bearer token (admin.ts). The data is one durable KV key (no expiry). When the KV is absent
 * or fails, the routes use an in-process map, so a preference still holds on one node and the routes never fail the page.
 *
 * - GET   /ui-preferences  -> `{ pages: { <page>: { <key>: string | number | boolean | null } } }`; `{ pages: {} }` when nothing is saved.
 * - PATCH /ui-preferences  `{ page, filters }` merges the keys of `filters` into the saved filters of `page` and answers with all pages.
 */

export const UI_PREFERENCES_KEY = "ui-prefs:v1:filters";
export const UI_PREFERENCES_PAGE = /^[a-z0-9_-]{1,40}$/;
const FILTER_KEY = /^[A-Za-z0-9_.-]{1,40}$/;
export const UI_PREFERENCES_MAX_KEYS = 32;
export const UI_PREFERENCES_MAX_VALUE = 1024;
export const UI_PREFERENCES_MAX_BYTES = 64 * 1024;
const MAX_PAGES = 64;

export type UiPreferenceValue = string | number | boolean | null;
export type UiPreferencePages = Record<string, Record<string, UiPreferenceValue>>;

export interface UiPreferencesKv {
  getJsonResult<T>(key: string): Promise<{ kind: "found"; value: T } | { kind: "missing" } | { kind: "error" }>;
  putJson(key: string, value: unknown, ttlSeconds?: number): Promise<boolean>;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The valid filters of one page, or a message that names the problem. */
export function parseUiFilters(raw: unknown): Record<string, UiPreferenceValue> | string {
  if (!isRec(raw)) return "filters must be an object";
  const entries = Object.entries(raw);
  if (entries.length > UI_PREFERENCES_MAX_KEYS) return `filters may hold at most ${UI_PREFERENCES_MAX_KEYS} keys`;
  const out: Record<string, UiPreferenceValue> = {};
  for (const [key, value] of entries) {
    if (!FILTER_KEY.test(key) || key === "__proto__") return `invalid filter key: ${key.slice(0, 40)}`;
    const ok = value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= UI_PREFERENCES_MAX_VALUE);
    if (!ok) return `invalid value for filter key ${key}`;
    out[key] = value as UiPreferenceValue;
  }
  return out;
}

/** Keeps only the pages and keys that pass the same checks as a PATCH. Anything else in a stored value is dropped. */
export function cleanUiPages(raw: unknown): UiPreferencePages {
  const out: UiPreferencePages = Object.create(null) as UiPreferencePages;
  if (!isRec(raw) || !isRec(raw.pages)) return {};
  for (const [page, filters] of Object.entries(raw.pages)) {
    if (!UI_PREFERENCES_PAGE.test(page) || page === "__proto__") continue;
    const parsed = parseUiFilters(filters);
    if (typeof parsed !== "string") out[page] = parsed;
  }
  return { ...out };
}

export function registerUiPreferencesAdmin(
  hono: Hono,
  kv: UiPreferencesKv | undefined,
  err: (status: 400 | 404 | 429 | 503, message: string) => Response,
): void {
  let memory: UiPreferencePages = {};
  /** `ok: false` means the KV could not answer: the in-process copy is returned and must never be written back to the KV. */
  const read = async (): Promise<{ pages: UiPreferencePages; ok: boolean }> => {
    if (kv) {
      try {
        const r = await kv.getJsonResult<unknown>(UI_PREFERENCES_KEY);
        if (r.kind === "found") return { pages: cleanUiPages(r.value), ok: true };
        if (r.kind === "missing") return { pages: {}, ok: true };
      } catch { /* fail open: the in-process copy answers */ }
      return { pages: memory, ok: false };
    }
    return { pages: memory, ok: true };
  };

  hono.get("/ui-preferences", async (c) => c.json({ pages: (await read()).pages }, 200, { "cache-control": "no-store" }));

  hono.patch("/ui-preferences", async (c) => {
    const text = await c.req.text();
    if (text.length > UI_PREFERENCES_MAX_BYTES) return err(400, "the body is too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { return err(400, "the body must be JSON"); }
    if (!isRec(body) || typeof body.page !== "string" || !UI_PREFERENCES_PAGE.test(body.page) || body.page === "__proto__") return err(400, "page must match [a-z0-9_-]{1,40}");
    const filters = parseUiFilters(body.filters);
    if (typeof filters === "string") return err(400, filters);
    const { pages: current, ok } = await read();
    if (!Object.hasOwn(current, body.page) && Object.keys(current).length >= MAX_PAGES) return err(400, "too many pages");
    const merged: UiPreferencePages = { ...current, [body.page]: { ...current[body.page], ...filters } };
    if (JSON.stringify({ pages: merged }).length > UI_PREFERENCES_MAX_BYTES) return err(400, "the saved preferences would be too large");
    if (Object.keys(merged[body.page] ?? {}).length > UI_PREFERENCES_MAX_KEYS) return err(400, `a page may hold at most ${UI_PREFERENCES_MAX_KEYS} keys`);
    memory = merged;
    // A failed KV read must never overwrite the stored pages with a partial in-process copy.
    if (kv && ok) {
      try { await kv.putJson(UI_PREFERENCES_KEY, { pages: merged }); } catch { /* fail open: the in-process copy holds it */ }
    }
    return c.json({ pages: merged }, 200, { "cache-control": "no-store" });
  });
}
