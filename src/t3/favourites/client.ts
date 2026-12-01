// The gateway side of the favourites sync: GET and POST /favourites on the admin API, with the admin bearer token.
import { FAV_PROVIDERS, parseFavSnapshot, type FavChange, type FavKey, type FavRefusal } from "../../browser/chat-protocol.ts";
import { StoreApi } from "../../gateway/home-store-http.ts";

/** `epoch` names the gateway store. It is absent on a gateway from before the epoch. */
export interface FavList {
  seq: number;
  epoch?: string;
  items: FavKey[];
  changed?: boolean;
  /** True when the gateway confirms that it includes all favourite providers. */
  allProviders?: boolean;
  /** Set by a POST: the changes the gateway did not apply, each with its reason (`cap`: the list was full, `stale`: a newer change of the same model won). */
  refused?: FavRefusal[];
}

export interface FavouritesApi {
  /** The list. With `since` the gateway waits up to `waitMs` for a list version other than `since`. */
  get(since?: number, waitMs?: number, signal?: AbortSignal): Promise<FavList>;
  post(origin: string, changes: FavChange[]): Promise<FavList>;
}

const REQUEST_MS = 15_000;

function parse(status: number, json: Record<string, unknown>, what: string): FavList {
  if (status !== 200) throw new Error(`gateway favourites ${what} answered ${status}`);
  const snapshot = parseFavSnapshot(json, FAV_PROVIDERS);
  if (!snapshot) throw new Error(`gateway favourites ${what} answered with a list that is not valid`);
  return { ...snapshot, allProviders: json.scope === "all", ...(typeof json.changed === "boolean" ? { changed: json.changed } : {}) };
}

export function createFavouritesClient(opts: { url: string; token: string; fetch?: typeof fetch }): FavouritesApi {
  const api = new StoreApi({ url: opts.url, token: opts.token, ...(opts.fetch ? { fetch: opts.fetch } : {}), timeoutMs: REQUEST_MS });
  return {
    async get(since, waitMs = 0, signal) {
      const wait = since === undefined ? "" : `&since=${since}&ms=${waitMs}`;
      const r = await api.call("GET", `/favourites?scope=all${wait}`, undefined, signal, REQUEST_MS + waitMs);
      return parse(r.status, r.json, "GET");
    },
    async post(origin, changes) {
      const r = await api.call("POST", "/favourites?scope=all", { origin, changes });
      return parse(r.status, r.json, "POST");
    },
  };
}
