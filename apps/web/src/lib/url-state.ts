import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";

import { parseUrlState, writeUrlState, type UrlSchema, type UrlState } from "./url-state-core";

export * from "./url-state-core";

export type UrlStatePatch<S extends UrlSchema> = Partial<UrlState<S>> | ((current: UrlState<S>) => Partial<UrlState<S>>);

/**
 * The address with its list keys in canonical form (sorted, no repeats, no unknown items). Every other key stays as the user
 * or a redirect wrote it, also when it equals its default: a value that is still valid is not this hook's to remove.
 */
function canonicalLists<S extends UrlSchema>(schema: S, state: UrlState<S>, params: URLSearchParams): URLSearchParams {
  const written = writeUrlState(schema, state, params);
  const out = new URLSearchParams(params);
  for (const [key, field] of Object.entries(schema)) {
    if (!Array.isArray(field.default)) continue;
    const value = written.get(key);
    if (value === null) out.delete(key);
    else out.set(key, value);
  }
  return out;
}

/**
 * The state of a schema in the query string. `schema` must be a module constant.
 * `onChange` gets the keys of each patch after the address is written (saved preferences use it).
 * With `canonical`, an address whose list keys are not canonical (an unknown list item, another order, a repeat) is rewritten
 * once with history replace. Other keys stay as written.
 */
export function useUrlState<S extends UrlSchema>(schema: S, options: { canonical?: boolean; writeSchema?: S; onChange?: (touched: Partial<UrlState<S>>) => void } = {}): [UrlState<S>, (patch: UrlStatePatch<S>) => void] {
  const canonical = options.canonical === true;
  // Writes compare with these defaults. A caller that reads with saved defaults passes the page defaults here.
  const writeSchema = options.writeSchema ?? schema;
  // The latest change listener, so an inline callback does not change `update` on each render.
  const onChange = useRef(options.onChange);
  onChange.current = options.onChange;
  const [params, setParams] = useSearchParams();
  const text = params.toString();
  // Parse only when the query string changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const state = useMemo(() => parseUrlState(schema, new URLSearchParams(text)), [schema, text]);
  // The latest query string, also between two renders. A callback that an old render made (a chart timer, two quick
  // clicks) must not write over a newer query with its own stale copy of it.
  const latest = useRef(text);
  latest.current = text;
  useEffect(() => {
    if (!canonical) return;
    // Compare with the page defaults, never the saved ones: a key in the address that equals the saved value is still the user's key.
    const current = new URLSearchParams(text);
    const written = canonicalLists(writeSchema, writeSchema === schema ? state : parseUrlState(writeSchema, current), current).toString();
    if (written !== text) setParams(new URLSearchParams(written), { replace: true });
  }, [canonical, schema, writeSchema, state, text, setParams]);
  const update = useCallback(
    (patch: UrlStatePatch<S>) => {
      const previous = new URLSearchParams(latest.current);
      const current = parseUrlState(schema, previous);
      const touched = typeof patch === "function" ? patch(current) : patch;
      const next = { ...current, ...touched };
      const written = writeUrlState(writeSchema, next, previous);
      latest.current = written.toString();
      setParams(written, { replace: true });
      onChange.current?.(touched);
    },
    [schema, writeSchema, setParams],
  );
  return [state, update];
}
