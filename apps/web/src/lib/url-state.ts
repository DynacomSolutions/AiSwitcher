import { useCallback, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";

import { parseUrlState, writeUrlState, type UrlSchema, type UrlState } from "./url-state-core";

export * from "./url-state-core";

export type UrlStatePatch<S extends UrlSchema> = Partial<UrlState<S>> | ((current: UrlState<S>) => Partial<UrlState<S>>);

/** The state of a schema in the query string. `schema` must be a module constant. */
export function useUrlState<S extends UrlSchema>(schema: S): [UrlState<S>, (patch: UrlStatePatch<S>) => void] {
  const [params, setParams] = useSearchParams();
  const text = params.toString();
  // Parse only when the query string changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const state = useMemo(() => parseUrlState(schema, new URLSearchParams(text)), [schema, text]);
  // The latest query string, also between two renders. A callback that an old render made (a chart timer, two quick
  // clicks) must not write over a newer query with its own stale copy of it.
  const latest = useRef(text);
  latest.current = text;
  const update = useCallback(
    (patch: UrlStatePatch<S>) => {
      const previous = new URLSearchParams(latest.current);
      const current = parseUrlState(schema, previous);
      const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
      const written = writeUrlState(schema, next, previous);
      latest.current = written.toString();
      setParams(written, { replace: true });
    },
    [schema, setParams],
  );
  return [state, update];
}
