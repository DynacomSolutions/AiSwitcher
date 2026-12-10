import type { UrlField, UrlSchema } from "./url-state-core";

/** One saved value. The console stores each filter in its URL text form, so one parser reads both. */
export type PrefValue = string | number | boolean | null;
export type PrefPage = Readonly<Record<string, PrefValue>>;
export type PrefPages = Readonly<Record<string, PrefPage>>;

const EMPTY: PrefPage = Object.freeze({});

export const emptyPage = (): PrefPage => EMPTY;

/** Read a saved value with the parser of its field. An invalid or unusable value gives undefined: the page default applies. */
function savedValue<T>(field: UrlField<T>, saved: PrefValue | undefined): { value: T } | undefined {
  if (saved === undefined || saved === null) return undefined;
  const text = String(saved);
  // An empty text is a saved empty list or a saved empty text. Other fields have no empty form.
  if (text === "") {
    if (Array.isArray(field.default)) return { value: [] as unknown as T };
    if (typeof field.default === "string" && field.parse("") !== undefined) return { value: field.parse("") as T };
    return undefined;
  }
  const parsed = field.parse(text);
  return parsed === undefined ? undefined : { value: parsed };
}

/**
 * The schema with the saved value of each key as its default. Precedence follows: a key in the URL wins, then the saved
 * value, then the page default. Keys in `exclude` keep the page default (a search text or a chart range does not stick).
 */
export function withSavedDefaults<S extends UrlSchema>(schema: S, saved: PrefPage, exclude: readonly string[] = []): S {
  let changed = false;
  const out: Record<string, UrlField<unknown>> = {};
  for (const [key, field] of Object.entries(schema)) {
    const hit = exclude.includes(key) ? undefined : savedValue(field, saved[key]);
    if (hit) {
      out[key] = { ...field, default: hit.value };
      changed = true;
    } else out[key] = field;
  }
  return (changed ? out : schema) as S;
}

/** The text form of the keys of a patch. Keys outside the schema and excluded keys are left out. */
export function prefsFromPatch<S extends UrlSchema>(schema: S, patch: Record<string, unknown>, exclude: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(patch)) {
    const field = Object.hasOwn(schema, key) ? schema[key] : undefined;
    if (!field || exclude.includes(key)) continue;
    out[key] = field.format(value);
  }
  return out;
}

/** The keys of `next` whose value differs from `current`. */
export function changedKeys(current: PrefPage, next: Readonly<Record<string, PrefValue>>): Record<string, PrefValue> {
  const out: Record<string, PrefValue> = {};
  for (const [key, value] of Object.entries(next)) if (current[key] !== value) out[key] = value;
  return out;
}

/** Valid pages of an untrusted answer (the server, or the local cache). */
export function cleanPages(raw: unknown): PrefPages {
  if (typeof raw !== "object" || raw === null) return {};
  const pages = (raw as { pages?: unknown }).pages;
  if (typeof pages !== "object" || pages === null || Array.isArray(pages)) return {};
  const out: Record<string, PrefPage> = {};
  for (const [page, filters] of Object.entries(pages)) {
    if (!/^[a-z0-9_-]{1,40}$/.test(page) || page === "__proto__" || typeof filters !== "object" || filters === null || Array.isArray(filters)) continue;
    const keep: Record<string, PrefValue> = {};
    for (const [key, value] of Object.entries(filters)) {
      if (key === "__proto__") continue;
      if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) keep[key] = value;
    }
    out[page] = keep;
  }
  return out;
}

/** Server pages as the base, with the local keys that the server has not seen yet (`pending` and in flight) on top. */
export function mergeServerPages(server: PrefPages, local: PrefPages, pending: PrefPages, inFlight: PrefPages = {}): PrefPages {
  const out: Record<string, PrefPage> = {};
  for (const page of new Set([...Object.keys(server), ...Object.keys(local)])) {
    const base = Object.hasOwn(server, page) ? server[page] : local[page];
    out[page] = { ...base, ...(inFlight[page] ?? {}), ...(pending[page] ?? {}) };
  }
  return out;
}

export type { UrlSchema };

/** The params with the saved value of each of `keys` that they do not carry. An empty saved value adds nothing: it is the default. */
export function overlayParams(params: URLSearchParams, saved: PrefPage, keys: readonly string[]): URLSearchParams {
  let out: URLSearchParams | undefined;
  for (const key of keys) {
    const value = saved[key];
    if (params.has(key) || value === undefined || value === null || String(value) === "") continue;
    out ??= new URLSearchParams(params);
    out.set(key, String(value));
  }
  return out ?? params;
}
