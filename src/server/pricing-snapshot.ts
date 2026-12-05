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
  PRICING_RETRY_SECONDS,
  PricingUnavailable,
  type ObservedModel,
  type PricingResponse,
} from "./pricing.ts";

const PATH = "console/pricing/snapshot-v1.json";
const SNAPSHOT_TTL_MS = 60_000;
const LEASE_MS = 25_000;
const SOURCE_TIMEOUT_MS = 8_000;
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
  stale?: true;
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

class IncompleteCatalogueError extends Error {}

function logFailure(event: string, error: unknown): void {
  console.warn(JSON.stringify({ event, errorClass: error instanceof Error ? error.constructor.name : "Unknown" }));
}

function validModels(source: PricingSnapshot["catalogue"]): boolean {
  return Number.isFinite(Date.parse(source.revision)) && Array.isArray(source.models) &&
    source.models.every((model) => typeof model?.provider === "string" && typeof model.model === "string");
}

function validSnapshot(snapshot: PricingSnapshot): boolean {
  const { fetchedAt, prices } = snapshot.prices;
  return validModels(snapshot.catalogue) && validModels(snapshot.usage) &&
    typeof snapshot.usage.zone === "string" && Number.isFinite(snapshot.pricesRefreshAfter) &&
    typeof fetchedAt === "number" && Number.isFinite(new Date(fetchedAt).getTime()) &&
    !!prices && typeof prices === "object" && !Array.isArray(prices) &&
    Object.values(prices).every((rates) =>
      Array.isArray(rates) && rates.length === 4 && rates.every((rate) => Number.isFinite(rate) && rate >= 0));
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

async function readPrices(doFetch: typeof fetch): Promise<PricingSnapshot["prices"]> {
  const response = await doFetch(MODEL_PRICES_URL, { signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS), redirect: "error" });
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
    logFailure("pricing_price_refresh_failed", error);
    return { prices: snapshot.prices, pricesRefreshAfter: now + RETRY_INTERVAL_MS };
  }
}

/** Read and refresh one shared generation. The store version fences an expired refresh owner. */
export function createSharedPricingReader(deps: SharedPricingDeps): () => Promise<PricingResponse> {
  let pending: Promise<PricingResponse> | undefined;

  async function read(): Promise<PricingResponse> {
    const admin = await deps.adminConfig({});
    if (!admin) throw new Error("Missing pricing admin settings");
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
      const row = readRow(stored?.content);
      const snapshot = row.snapshot;
      const now = Date.now();
      if (row.refreshAfter > now) {
        if (snapshot) return pricingResponse(snapshot, row.stale);
        if (!row.refreshing) break;
        await Bun.sleep(250);
        continue;
      }
      const lease = await write({ snapshot, stale: row.stale, refreshing: true, refreshAfter: now + LEASE_MS }, stored?.version ?? null);
      if (!lease.ok) {
        await Bun.sleep(250);
        continue;
      }

      let next: PricingSnapshot;
      try {
        const until = new Date(now);
        const askCatalogue = createGatewayModelsReader({ adminConfig: async () => admin, fetch: doFetch, timeoutMs: SOURCE_TIMEOUT_MS });
        const [catalogue, usage, prices] = await Promise.all([
          askCatalogue(),
          loadGatewayModelUsage(GATEWAY_USAGE_WINDOW_DAYS, { admin, zone: deps.zone, until, fetch: doFetch, timeoutMs: 5_000 }),
          refreshPrices(doFetch, snapshot, now),
        ]);
        if (!catalogue || !Number.isFinite(Date.parse(catalogue.generatedAt)) ||
          catalogue.entries.some(({ upstream }) => !upstream.ok || upstream.stages.some((stage) => !stage.ok))) {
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
        const kept = await write({ snapshot, stale: true, refreshAfter: Date.now() + PRICING_RETRY_SECONDS * 1_000 }, lease.version);
        if (!kept.ok) continue;
        if (snapshot) return pricingResponse(snapshot, true);
        throw new PricingUnavailable();
      }
      const published = await write({ snapshot: next, refreshAfter: Date.now() + SNAPSHOT_TTL_MS }, lease.version);
      if (published.ok) return pricingResponse(next);
    } while (performance.now() < deadline);
    throw new PricingUnavailable();
  }

  return () => {
    pending ??= read().catch((error: unknown) => {
      if (error instanceof PricingUnavailable) throw error;
      logFailure("pricing_snapshot_read_failed", error);
      throw new PricingUnavailable();
    }).finally(() => { pending = undefined; });
    return pending;
  };
}

function pricingResponse(snapshot: PricingSnapshot, stale?: true): PricingResponse {
  const response = buildPricingResponse(snapshot.prices, [...snapshot.usage.models, ...snapshot.catalogue.models], snapshot.usage.models);
  if (!stale) return response;
  return {
    ...response,
    stale,
    catalogueRevision: snapshot.catalogue.revision,
    usageRevision: snapshot.usage.revision,
    snapshotAgeSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.usage.revision)) / 1_000)),
  };
}
