import { HttpHomeStore } from "../gateway/home-store-http.ts";
import { parseStoreKey, type HomeStoreClient } from "../gateway/home-store.ts";
import { loadGatewayModelUsage } from "../gateway/usage-view.ts";
import { MODEL_PRICES_URL, parseLitellmPrices, REFRESH_INTERVAL_MS, RETRY_INTERVAL_MS } from "../identities/model-price-source.ts";
import { createGatewayModelsReader, type GatewayModelsDeps } from "./gateway-models.ts";
import { GATEWAY_USAGE_WINDOW_DAYS, gatewayUsageAnswered } from "./gateway-usage.ts";
import {
  buildPricingResponse,
  extractCatalogueObservedModels,
  extractUsageObservedModels,
  type ObservedModel,
  type PricingResponse,
} from "./pricing.ts";
import { HttpError } from "./types.ts";

const PATH = "console/pricing/snapshot-v1.json";
const SNAPSHOT_TTL_MS = 60_000;
const LEASE_MS = 90_000;
const FIRST_READ_WAIT_MS = 5_000;

interface PricingSnapshot {
  prices: Parameters<typeof buildPricingResponse>[0];
  pricesRefreshAfter: number;
  catalogue: { revision: string; models: ObservedModel[] };
  usage: { revision: string; zone: string; models: ObservedModel[] };
}

interface SnapshotRow {
  snapshot?: PricingSnapshot;
  refreshing?: true;
  /** Earliest time another replica can claim the refresh. */
  refreshAfter: number;
}

interface SharedPricingDeps {
  adminConfig: NonNullable<GatewayModelsDeps["adminConfig"]>;
  storeKey?: string;
  store?: Pick<HomeStoreClient, "get" | "put">;
  fetch?: typeof fetch;
  zone: string;
}

async function readPrices(doFetch: typeof fetch): Promise<PricingSnapshot["prices"]> {
  const response = await doFetch(MODEL_PRICES_URL, { signal: AbortSignal.timeout(20_000), redirect: "error" });
  if (!response.ok) throw new Error("Price list request failed");
  const prices = Object.fromEntries(Object.entries(parseLitellmPrices(await response.json()))
    .filter(([, rates]) => rates.every((rate) => Number.isFinite(rate) && rate >= 0)));
  if (Object.keys(prices).length === 0) throw new Error("Price list has no valid rates");
  return { fetchedAt: Date.now(), prices };
}

async function refreshPrices(doFetch: typeof fetch, snapshot: PricingSnapshot | undefined, now: number) {
  if (snapshot && now < snapshot.pricesRefreshAfter) {
    return { prices: snapshot.prices, pricesRefreshAfter: snapshot.pricesRefreshAfter };
  }
  try {
    const prices = await readPrices(doFetch);
    return { prices, pricesRefreshAfter: prices.fetchedAt + REFRESH_INTERVAL_MS };
  } catch (error) {
    if (!snapshot) throw error;
    return { prices: snapshot.prices, pricesRefreshAfter: now + RETRY_INTERVAL_MS };
  }
}

/** Read and refresh one shared generation. The store version fences an expired refresh owner. */
export function createSharedPricingReader(deps: SharedPricingDeps): () => Promise<PricingResponse> {
  let pending: Promise<PricingResponse> | undefined;

  async function read(): Promise<PricingResponse> {
    const admin = await deps.adminConfig({});
    if (!admin) throw new HttpError(503, "Pricing needs gateway admin settings");
    const doFetch = deps.fetch ?? fetch;
    const store = deps.store ?? new HttpHomeStore({
      ...admin,
      key: parseStoreKey(deps.storeKey),
      fetch: doFetch,
      timeoutMs: 5_000,
    });
    const write = (row: SnapshotRow, expectedVersion: number | null) =>
      store.put(PATH, Buffer.from(JSON.stringify(row)), { kind: "derived", account: null, expectedVersion });
    const deadline = performance.now() + FIRST_READ_WAIT_MS;
    // Only cold readers wait for a refresh on another replica. Other readers can use the last published generation.
    do {
      const [stored] = await store.get([PATH]);
      const row = stored ? JSON.parse(stored.content.toString("utf8")) as SnapshotRow : { refreshAfter: 0 };
      const snapshot = row.snapshot;
      const now = Date.now();
      if (row.refreshAfter > now) {
        if (snapshot) return pricingResponse(snapshot);
        if (!row.refreshing) break;
        await Bun.sleep(250);
        continue;
      }
      const lease = await write({ snapshot, refreshing: true, refreshAfter: now + LEASE_MS }, stored?.version ?? null);
      if (!lease.ok) {
        await Bun.sleep(250);
        continue;
      }

      let next: PricingSnapshot;
      try {
        const until = new Date(now);
        const askCatalogue = createGatewayModelsReader({ adminConfig: async () => admin, fetch: doFetch });
        const [catalogue, usage, prices] = await Promise.all([
          askCatalogue(),
          loadGatewayModelUsage(GATEWAY_USAGE_WINDOW_DAYS, { admin, zone: deps.zone, until, fetch: doFetch, timeoutMs: 5_000 }),
          refreshPrices(doFetch, snapshot, now),
        ]);
        if (!catalogue || !gatewayUsageAnswered(usage)) throw new Error("Pricing inputs are unavailable");
        next = {
          catalogue: { revision: catalogue.generatedAt, models: extractCatalogueObservedModels(catalogue) },
          usage: { revision: until.toISOString(), zone: deps.zone, models: extractUsageObservedModels(usage) },
          ...prices,
        };
      } catch {
        const kept = await write({ snapshot, refreshAfter: Date.now() + SNAPSHOT_TTL_MS }, lease.version);
        if (!kept.ok) continue;
        if (snapshot) return pricingResponse(snapshot);
        throw new HttpError(503, "Pricing snapshot sources are unavailable");
      }
      const published = await write({ snapshot: next, refreshAfter: Date.now() + SNAPSHOT_TTL_MS }, lease.version);
      if (published.ok) return pricingResponse(next);
    } while (performance.now() < deadline);
    throw new HttpError(503, "Pricing snapshot is not available yet");
  }

  return () => {
    pending ??= read().catch((error: unknown) => {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Pricing snapshot store is unavailable");
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function pricingResponse(snapshot: PricingSnapshot): PricingResponse {
  return buildPricingResponse(snapshot.prices, [...snapshot.usage.models, ...snapshot.catalogue.models], snapshot.usage.models);
}
