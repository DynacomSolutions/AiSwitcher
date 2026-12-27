import { HttpHomeStore } from "../gateway/home-store-http.ts";
import { parseStoreKey } from "../gateway/home-store.ts";
import { loadGatewayModelUsage } from "../gateway/usage-view.ts";
import { fetchMergedDynamicPrices, REFRESH_INTERVAL_MS, RETRY_INTERVAL_MS } from "../identities/model-price-source.ts";
import { HttpError } from "./types.ts";
import { createGatewayModelsReader, type GatewayModelsDeps } from "./gateway-models.ts";
import { GATEWAY_USAGE_WINDOW_DAYS, gatewayUsageAnswered } from "./gateway-usage.ts";
import {
  buildPricingResponse,
  extractCatalogueObservedModels,
  extractUsageObservedModels,
  PRICING_RETRY_SECONDS,
  PricingUnavailable,
  type ObservedModel,
  type PricingResponse,
} from "./pricing.ts";

const PATH = "console/pricing/snapshot-v1.json";
const SNAPSHOT_TTL_MS = 60_000;
const LEASE_MS = 25_000;
const SOURCE_TIMEOUT_MS = 8_000;
const PRICE_SOURCE_TIMEOUT_MS = 4_000;
const REQUEST_TIMEOUT_MS = 10_000;

interface PricingSnapshot {
  prices: Parameters<typeof buildPricingResponse>[0];
  pricesRefreshAfter: number;
  catalogue: { revision: string; models: ObservedModel[] };
  usage: { revision: string; zone: string; models: ObservedModel[] };
}

interface SnapshotRow {
  snapshot?: PricingSnapshot;
  refreshing?: true;
  stale?: true;
  /** Earliest time another replica can claim the refresh. */
  refreshAfter: number;
}

interface SharedPricingDeps {
  adminConfig: NonNullable<GatewayModelsDeps["adminConfig"]>;
  storeKey?: string;
  store?: Pick<HttpHomeStore, "get" | "put">;
  fetch?: typeof fetch;
  zone: string;
  now?: () => number;
  timeout?: (ms: number) => AbortSignal;
}

class IncompleteCatalogueError extends Error {}

function logFailure(event: string, error: unknown, extra?: Record<string, unknown>): void {
  console.warn(JSON.stringify({
    event,
    errorClass: error instanceof Error ? error.constructor.name : "Unknown",
    ...extra,
  }));
}

function validModels(source: PricingSnapshot["catalogue"]): boolean {
  return Number.isFinite(Date.parse(source.revision)) && Array.isArray(source.models) &&
    source.models.every((model) => typeof model?.provider === "string" && typeof model.model === "string");
}

function validRateTable(table: unknown): boolean {
  return !!table && typeof table === "object" && !Array.isArray(table) &&
    Object.values(table as Record<string, unknown>).every((rates) =>
      Array.isArray(rates) && rates.length === 4 && rates.every((rate) => Number.isFinite(rate) && rate >= 0));
}

function validSnapshot(snapshot: PricingSnapshot): boolean {
  const { fetchedAt, prices, sources, bedrockPrices, bedrockSources, opencodePrices, opencodeSources } = snapshot.prices;
  return validModels(snapshot.catalogue) && validModels(snapshot.usage) &&
    typeof snapshot.usage.zone === "string" && Number.isFinite(snapshot.pricesRefreshAfter) &&
    typeof fetchedAt === "number" && Number.isFinite(new Date(fetchedAt).getTime()) &&
    validRateTable(prices) &&
    (sources === undefined || (!!sources && typeof sources === "object" && !Array.isArray(sources))) &&
    (bedrockPrices === undefined || validRateTable(bedrockPrices)) &&
    (bedrockSources === undefined || (!!bedrockSources && typeof bedrockSources === "object" && !Array.isArray(bedrockSources))) &&
    (opencodePrices === undefined || validRateTable(opencodePrices)) &&
    (opencodeSources === undefined || (!!opencodeSources && typeof opencodeSources === "object" && !Array.isArray(opencodeSources)));
}

function readRow(content: Buffer | undefined): SnapshotRow {
  if (content) {
    try {
      const row = JSON.parse(content.toString("utf8")) as SnapshotRow;
      if (!Number.isFinite(row.refreshAfter) ||
        (row.refreshing !== undefined && row.refreshing !== true) ||
        (row.stale !== undefined && row.stale !== true) ||
        (row.snapshot !== undefined && !validSnapshot(row.snapshot))) {
        throw new TypeError("Invalid pricing snapshot");
      }
      return row;
    } catch (error) {
      logFailure("pricing_snapshot_corrupt", error);
    }
  }
  return { refreshAfter: 0 };
}

/** Read rates for usage evidence without acquiring the pricing refresh lease. */
export async function readSharedInputRate(store: Pick<HttpHomeStore, "get">, provider: string, model: string): Promise<number | undefined> {
  const [stored] = await store.get([PATH], AbortSignal.timeout(5_000));
  if (!stored) return undefined;
  const row = readRow(stored.content);
  if (row.refreshAfter === 0 && !row.snapshot) throw new HttpError(503, "the shared pricing snapshot is unreadable");
  if (!row.snapshot) return undefined;
  return buildPricingResponse(row.snapshot.prices, [{ provider, model }]).models
    .find((entry) => entry.provider === provider && entry.model === model)?.inputPer1M ?? undefined;
}

async function readPrices(
  doFetch: typeof fetch,
  now: () => number,
  options: {
    previous?: PricingSnapshot["prices"];
    perSourceSignal?: () => AbortSignal;
  } = {},
): Promise<{ prices: PricingSnapshot["prices"]; partial: boolean }> {
  const { merged, errors, failedSources } = await fetchMergedDynamicPrices(
    doFetch,
    undefined,
    { redirect: "error" },
    { previous: options.previous, perSourceSignal: options.perSourceSignal },
  );
  if (errors.length > 0) {
    logFailure("pricing_partial_refresh", new Error(errors.join("; ")), {
      failedSources,
      errors,
    });
  }
  const cleanTable = (table: Record<string, [number, number, number, number]>) =>
    Object.fromEntries(
      Object.entries(table).filter(([, rates]) =>
        rates.every((rate) => Number.isFinite(rate) && rate >= 0) && (rates[0] > 0 || rates[1] > 0)),
    );
  const prices = cleanTable(merged.prices);
  const bedrockPrices = cleanTable(merged.bedrockPrices);
  const opencodePrices = cleanTable(merged.opencodePrices);
  if (
    Object.keys(prices).length === 0 &&
    Object.keys(bedrockPrices).length === 0 &&
    Object.keys(opencodePrices).length === 0
  ) {
    throw new Error("Price list has no valid rates");
  }
  return {
    prices: {
      fetchedAt: now(),
      prices,
      sources: merged.sources,
      bedrockPrices,
      bedrockSources: merged.bedrockSources,
      opencodePrices,
      opencodeSources: merged.opencodeSources,
    },
    partial: errors.length > 0,
  };
}

async function refreshPrices(
  doFetch: typeof fetch,
  snapshot: PricingSnapshot | undefined,
  now: () => number,
  perSourceSignal?: () => AbortSignal,
) {
  if (snapshot && now() < snapshot.pricesRefreshAfter) {
    return { prices: snapshot.prices, pricesRefreshAfter: snapshot.pricesRefreshAfter };
  }
  try {
    const { prices, partial } = await readPrices(doFetch, now, {
      previous: snapshot?.prices,
      perSourceSignal,
    });
    return { prices, pricesRefreshAfter: prices.fetchedAt + (partial ? RETRY_INTERVAL_MS : REFRESH_INTERVAL_MS) };
  } catch (error) {
    const meta = error as { failedSources?: unknown; errors?: unknown };
    const extra: Record<string, unknown> = {};
    if (Array.isArray(meta.failedSources)) extra.failedSources = meta.failedSources;
    if (Array.isArray(meta.errors)) extra.errors = meta.errors;
    logFailure("pricing_price_refresh_failed", error, extra);
    if (!snapshot) throw error;
    return { prices: snapshot.prices, pricesRefreshAfter: now() + RETRY_INTERVAL_MS };
  }
}

async function beforeDeadline<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const expired = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([expired, work()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Read and refresh one shared generation. The store version fences an expired refresh owner. */
export function createSharedPricingReader(deps: SharedPricingDeps): () => Promise<PricingResponse> {
  let pending: Promise<PricingResponse> | undefined;
  let background: Promise<void> | undefined;
  let latest: PricingSnapshot | undefined;
  const now = deps.now ?? Date.now;
  const timeout = deps.timeout ?? AbortSignal.timeout;
  const doFetch = deps.fetch ?? fetch;

  type Admin = NonNullable<Awaited<ReturnType<SharedPricingDeps["adminConfig"]>>>;
  type Store = NonNullable<SharedPricingDeps["store"]>;

  async function refresh(admin: Admin, store: Store, row: SnapshotRow, version: number | null, signal: AbortSignal) {
    const write = (value: SnapshotRow, expectedVersion: number | null) =>
      beforeDeadline(signal, () => store.put(PATH, Buffer.from(JSON.stringify(value)), { kind: "derived", account: null, expectedVersion }, signal));
    const { snapshot, stale } = row;
    const lease = await write({ snapshot, stale: snapshot ? true : stale, refreshing: true, refreshAfter: now() + LEASE_MS }, version);
    if (!lease.ok) return undefined;

    let next: PricingSnapshot;
    try {
      const sourceSignal = AbortSignal.any([signal, timeout(SOURCE_TIMEOUT_MS)]);
      const sourceFetch = ((input, init) => doFetch(input, {
        ...init, signal: init?.signal ? AbortSignal.any([sourceSignal, init.signal]) : sourceSignal,
      })) as typeof fetch;
      const perPriceSourceSignal = () => AbortSignal.any([sourceSignal, timeout(PRICE_SOURCE_TIMEOUT_MS)]);
      const until = new Date(now());
      const askCatalogue = createGatewayModelsReader({ adminConfig: async () => admin, fetch: sourceFetch });
      const [catalogue, usage, prices] = await beforeDeadline(sourceSignal, () => Promise.all([
        askCatalogue(),
        loadGatewayModelUsage(GATEWAY_USAGE_WINDOW_DAYS, { admin, zone: deps.zone, until, fetch: sourceFetch, timeoutMs: 5_000 }),
        refreshPrices(sourceFetch, snapshot, now, perPriceSourceSignal),
      ]));
      if (!catalogue?.entries.length || !Number.isFinite(Date.parse(catalogue.generatedAt)) ||
        catalogue.entries.some(({ upstream, apps }) => !upstream.ok || upstream.stages.some((stage) => !stage.ok) ||
          apps.some((app) => app.state === "active" && (!app.list.ok || app.list.stages.some((stage) => !stage.ok))))) {
        throw new IncompleteCatalogueError();
      }
      if (!gatewayUsageAnswered(usage)) throw new Error("Pricing usage is unavailable");
      next = {
        catalogue: { revision: catalogue.generatedAt, models: extractCatalogueObservedModels(catalogue) },
        usage: { revision: until.toISOString(), zone: deps.zone, models: extractUsageObservedModels(usage) },
        ...prices,
      };
    } catch (error) {
      logFailure("pricing_snapshot_refresh_failed", error);
      const kept = await write({ snapshot, stale: true, refreshAfter: now() + PRICING_RETRY_SECONDS * 1_000 }, lease.version);
      return kept.ok ? null : undefined;
    }
    const published = await write({ snapshot: next, refreshAfter: now() + SNAPSHOT_TTL_MS }, lease.version);
    if (published.ok) return (latest = next);
    return undefined;
  }

  async function read(signal: AbortSignal): Promise<PricingResponse> {
    const admin = await beforeDeadline(signal, () => deps.adminConfig({}));
    if (!admin) throw new Error("Missing pricing admin settings");
    const store = deps.store ?? new HttpHomeStore({
      ...admin,
      key: parseStoreKey(deps.storeKey),
      fetch: doFetch,
      timeoutMs: 5_000,
    });
    for (;;) {
      const [stored] = await beforeDeadline(signal, () => store.get([PATH], signal));
      const row = readRow(stored?.content);
      if (row.snapshot) latest = row.snapshot;
      const due = row.refreshAfter <= now();
      const version = stored?.version ?? null;
      if (latest) {
        if (due && !background) {
          background = refresh(admin, store, row, version, timeout(REQUEST_TIMEOUT_MS))
            .then(() => {})
            .catch((error: unknown) => logFailure("pricing_snapshot_background_failed", error))
            .finally(() => { background = undefined; });
        }
        return pricingResponse(latest, now(), !!row.stale || due || !row.snapshot);
      }
      if (due) {
        const next = await refresh(admin, store, row, version, signal);
        if (next) return pricingResponse(next, now());
        if (next === null) throw new PricingUnavailable();
      } else if (!row.refreshing) {
        throw new PricingUnavailable();
      }
      await beforeDeadline(signal, () => Bun.sleep(250));
    }
  }

  return () => {
    pending ??= read(timeout(REQUEST_TIMEOUT_MS)).catch((error: unknown) => {
      if (!(error instanceof PricingUnavailable)) logFailure("pricing_snapshot_read_failed", error);
      if (latest) return pricingResponse(latest, now(), true);
      throw new PricingUnavailable();
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function pricingResponse(snapshot: PricingSnapshot, now: number, stale = false): PricingResponse {
  const response = buildPricingResponse(snapshot.prices, [...snapshot.usage.models, ...snapshot.catalogue.models], snapshot.usage.models);
  const age = Math.max(0, now - Date.parse(snapshot.catalogue.revision));
  return {
    ...response,
    ...(stale || age >= SNAPSHOT_TTL_MS ? { stale: true } : {}),
    catalogueRevision: snapshot.catalogue.revision,
    usageRevision: snapshot.usage.revision,
    snapshotAgeSeconds: Math.floor(age / 1_000),
  };
}
