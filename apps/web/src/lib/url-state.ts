import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";

/**
 * Typed URL state for filters and view options. Filters live in the query
 * string and are written with history replace, so Back is not polluted and the
 * URL alone reproduces the view. Content identity belongs in path segments.
 */

/** One query key: how to read it, how to write it, and its default. */
export interface UrlField<T> {
  default: T;
  /** Read a present, non-empty raw value. Return undefined for an invalid value: the default applies. */
  parse: (raw: string) => T | undefined;
  /** Write a value. An empty string removes the key. */
  format: (value: T) => string;
}

export type UrlSchema = Record<string, UrlField<any>>;

export type UrlState<S extends UrlSchema> = { [K in keyof S]: S[K] extends UrlField<infer T> ? T : never };

/** Free text. */
export function textField(defaultValue = ""): UrlField<string> {
  return { default: defaultValue, parse: (raw) => raw, format: (value) => value };
}

/** One of a fixed set of strings. */
export function enumField<const V extends string>(values: readonly V[], defaultValue: V): UrlField<V> {
  return { default: defaultValue, parse: (raw) => values.find((v) => v === raw), format: (value) => value };
}

/** A finite number. */
export function numberField(defaultValue: number): UrlField<number> {
  return {
    default: defaultValue,
    parse: (raw) => {
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    },
    format: (value) => String(value),
  };
}

/** A number from a fixed set, such as period days. */
export function numberEnumField<const V extends number>(values: readonly V[], defaultValue: V): UrlField<V> {
  return { default: defaultValue, parse: (raw) => values.find((v) => String(v) === raw), format: (value) => String(value) };
}

/** A flag. Written as `1` when it differs from the default, `0` for a true default turned off. */
export function boolField(defaultValue: boolean): UrlField<boolean> {
  return {
    default: defaultValue,
    parse: (raw) => (raw === "1" ? true : raw === "0" ? false : undefined),
    format: (value) => (value ? "1" : "0"),
  };
}

/** A list in one comma-separated key. When `allowed` is set, unknown items are dropped. Commas inside items are not supported. */
export function listField(allowed?: readonly string[], defaultValue: readonly string[] = []): UrlField<string[]> {
  return {
    default: [...defaultValue],
    parse: (raw) => {
      const items = [...new Set(raw.split(",").map((s) => s.trim()).filter((s) => s !== ""))];
      return allowed ? items.filter((s) => allowed.includes(s)) : items;
    },
    format: (value) => value.join(","),
  };
}

/** Read the state of a schema from search params. A missing or invalid key gives its default. */
export function parseUrlState<S extends UrlSchema>(schema: S, params: URLSearchParams): UrlState<S> {
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(schema)) {
    const raw = params.get(key);
    const parsed = raw === null || raw === "" ? undefined : field.parse(raw);
    out[key] = parsed === undefined ? field.default : parsed;
  }
  return out as UrlState<S>;
}

/**
 * Write state onto search params. Keys of the schema that equal their default
 * are removed. Keys outside the schema are kept. All keys come out sorted, so
 * one view has one link.
 */
export function writeUrlState<S extends UrlSchema>(schema: S, state: UrlState<S>, base: URLSearchParams = new URLSearchParams()): URLSearchParams {
  const entries = new Map<string, string>();
  for (const [key, value] of base.entries()) if (!(key in schema)) entries.set(key, value);
  for (const [key, field] of Object.entries(schema)) {
    const text = field.format((state as Record<string, unknown>)[key]);
    if (text !== "" && text !== field.format(field.default)) entries.set(key, text);
  }
  const out = new URLSearchParams();
  for (const key of [...entries.keys()].sort()) out.set(key, entries.get(key) as string);
  return out;
}

export type UrlStatePatch<S extends UrlSchema> = Partial<UrlState<S>> | ((current: UrlState<S>) => Partial<UrlState<S>>);

/** The state of a schema in the query string. `schema` must be a module constant. */
export function useUrlState<S extends UrlSchema>(schema: S): [UrlState<S>, (patch: UrlStatePatch<S>) => void] {
  const [params, setParams] = useSearchParams();
  const text = params.toString();
  // Parse only when the query string changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const state = useMemo(() => parseUrlState(schema, new URLSearchParams(text)), [schema, text]);
  const update = useCallback(
    (patch: UrlStatePatch<S>) => {
      setParams(
        (previous) => {
          const current = parseUrlState(schema, previous);
          const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
          return writeUrlState(schema, next, previous);
        },
        { replace: true },
      );
    },
    [schema, setParams],
  );
  return [state, update];
}
