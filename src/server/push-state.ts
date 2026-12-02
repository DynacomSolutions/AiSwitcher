import type { HomeStoreClient } from "../gateway/home-store.ts";

/**
 * Where the console keeps its Web Push state (VAPID key pair, subscriptions, reset-expiry and pool-threshold sent
 * stages). In gateway mode (a pod with the gateway admin address, admin token and store key in its environment) the
 * state lives in the PostgreSQL credential store, encrypted, as `derived` rows that host mirrors never pull, and
 * nothing is written to the pod or host disk. Plain local `ais web` keeps the JSON files (web-push.ts).
 */

export type PushStateStore = Pick<HomeStoreClient, "get" | "put">;

const PREFIX = "console/push/";
const MAX_ATTEMPTS = 8;

/** undefined = decide from the environment; null = force file mode (tests). */
let injected: PushStateStore | null | undefined;
let fromEnv: { fingerprint: string; store: PushStateStore } | undefined;

/** Tests: an injected store (gateway mode), null (file mode whatever the environment says), undefined (reset). */
export function setPushStateStore(store: PushStateStore | null | undefined): void {
  injected = store;
  fromEnv = undefined;
}

/** The store for gateway mode, or undefined for file mode. Built from the environment only, never from ~/.secrets. */
export async function pushStateStore(env: NodeJS.ProcessEnv = process.env): Promise<PushStateStore | undefined> {
  if (injected !== undefined) return injected ?? undefined;
  const url = env.AIS_GATEWAY_ADMIN_URL?.trim();
  const adminToken = env.AIS_GATEWAY_ADMIN_TOKEN?.trim();
  const rawKey = env.AIS_GATEWAY_STORE_KEY?.trim();
  if (!url || !adminToken || !rawKey) return undefined;
  const fingerprint = `${url}\0${adminToken}\0${rawKey}`;
  if (fromEnv?.fingerprint === fingerprint) return fromEnv.store;
  const [{ HttpHomeStore }, { parseStoreKey }] = await Promise.all([import("../gateway/home-store-http.ts"), import("../gateway/home-store.ts")]);
  const store = new HttpHomeStore({ url: url.replace(/\/+$/, ""), token: adminToken, key: parseStoreKey(rawKey) });
  fromEnv = { fingerprint, store };
  return store;
}

async function readDoc(store: PushStateStore, name: string): Promise<{ text: string | undefined; version: number | null }> {
  const row = (await store.get([`${PREFIX}${name}`]))[0];
  return row ? { text: row.content.toString("utf8"), version: row.version } : { text: undefined, version: null };
}

export async function readPushDoc(store: PushStateStore, name: string): Promise<string | undefined> {
  return (await readDoc(store, name)).text;
}

/**
 * Read-modify-write with compare-and-swap, retried when another replica wrote in between. `update` gets the current
 * text and returns the new text (undefined = no write) and a result. It may run more than once.
 */
export async function updatePushDoc<T>(store: PushStateStore, name: string, update: (current: string | undefined) => { next?: string; result: T }): Promise<T> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { text, version } = await readDoc(store, name);
    const { next, result } = update(text);
    if (next === undefined) return result;
    const put = await store.put(`${PREFIX}${name}`, Buffer.from(next, "utf8"), { account: null, kind: "derived", expectedVersion: version });
    if (put.ok) return result;
  }
  throw new Error("Timed out waiting for push state: too many concurrent writes.");
}
