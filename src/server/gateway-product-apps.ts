import { mintedToken } from "../cli/gateway/apps.ts";
import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import { POOL_CONSUMER } from "../t3/instances/plan.ts";
import { adminFor, type GatewayAppsDeps } from "./gateway-apps.ts";
import { HttpError } from "./types.ts";

/**
 * Product pool apps (POST /api/gateway/apps/product): `<product>-<provider>`, wired like the pool app `agents-<provider>`
 * (same provider, style, namespace, owner and pool target) but with its own token and its own consumer (the product).
 *
 * Rules (docs/agents/console-web.md, "Product pool apps"):
 *  - The name is built here from a checked product and provider, never taken from the caller. The reserved products `agents`
 *    and `t3` are refused, so an `agents-*` or `t3-*` app is never created, rotated or read back by this route.
 *  - The token is returned once in the response. It is not written to a kube Secret, a secrets file or a log.
 *  - Create is create-only (`If-None-Match: *`). Only the caller whose PUT answers 201 mints the first token.
 *  - An existing app mints nothing unless `rotate` is true. Rotation needs the app to carry this product as its consumer.
 */

export const PRODUCT_PATTERN = /^[a-z0-9]{2,24}$/;
const RESERVED_PRODUCTS = new Set(["agents", "t3"]);

export interface ProductAppRequest {
  product: string;
  provider: string;
  rotate: boolean;
}

export interface ProductAppResult {
  app: string;
  product: string;
  provider: string;
  style: string;
  target: { kind: "pool" };
  consumer: string;
  /** "created": new app with a new token. "existed": app was there, no token. "rotated": app was there, new token. */
  state: "created" | "existed" | "rotated";
  /** Present only on created and rotated. Shown once; the gateway keeps only a prefix. */
  token?: string;
  previousTokensExpireAt?: string;
}

export function parseProductAppRequest(raw: unknown): ProductAppRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new HttpError(400, "body must be a JSON object");
  const r = raw as Record<string, unknown>;
  const unknown = Object.keys(r).filter((k) => !["product", "provider", "rotate"].includes(k));
  if (unknown.length > 0) throw new HttpError(400, `unknown field: ${unknown[0]}`);
  const { product, provider, rotate } = r;
  if (typeof product !== "string" || !PRODUCT_PATTERN.test(product)) throw new HttpError(400, "product must be 2 to 24 lowercase letters or digits");
  if (RESERVED_PRODUCTS.has(product)) throw new HttpError(400, `product "${product}" is reserved`);
  if (typeof provider !== "string" || !(GATEWAY_PROVIDERS as readonly string[]).includes(provider)) throw new HttpError(400, `provider must be one of: ${GATEWAY_PROVIDERS.join(", ")}`);
  if (rotate !== undefined && typeof rotate !== "boolean") throw new HttpError(400, "rotate must be true or false");
  return { product, provider, rotate: rotate === true };
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export interface ProductAppDeps extends GatewayAppsDeps {
  /** Audit log (default console.error). Never gets a token. */
  log?: (line: string) => void;
}

function adminFailure(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  const message = e instanceof Error ? e.message : String(e);
  return new HttpError(502, message.includes("unreachable") ? "gateway admin unreachable" : message.replace(/\s+/g, " ").slice(0, 200));
}

export async function ensureProductApp(req: ProductAppRequest, deps: ProductAppDeps = {}): Promise<ProductAppResult> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const admin = await adminFor(deps);
  const app = `${req.product}-${req.provider}`;
  const base = `${POOL_CONSUMER}-${req.provider}`;
  try {
    const read = async (name: string) => (await admin.call("GET", `/apps/${name}`, undefined, [404])).json;
    const baseApp = await admin.call("GET", `/apps/${base}`, undefined, [404]);
    if (baseApp.status === 404 || baseApp.json.state === "revoked") throw new HttpError(409, `the pool app ${base} is missing or revoked, so there is nothing to copy the wiring from`);
    const t = baseApp.json.target as { kind?: unknown } | undefined;
    if (t?.kind !== "pool") throw new HttpError(409, `the app ${base} is not a pool app`);
    const common = { provider: req.provider, style: str(baseApp.json.style), target: { kind: "pool" as const }, consumer: req.product };
    const result = (state: ProductAppResult["state"], extra: Partial<ProductAppResult> = {}): ProductAppResult => ({ app, product: req.product, provider: req.provider, style: common.style, target: { kind: "pool" }, consumer: req.product, state, ...extra });
    const mint = async () => {
      const minted = await admin.call("POST", `/apps/${app}/tokens`, {});
      const token = mintedToken(minted.json);
      const previous = str(minted.json.previousTokensExpireAt);
      return { token, ...(previous ? { previousTokensExpireAt: previous } : {}) };
    };

    const put = await admin.call("PUT", `/apps/${app}`, { owner: str(baseApp.json.owner), namespace: str(baseApp.json.namespace), ...common }, [409], { "if-none-match": "*" });
    if (put.status === 201) {
      const minted = await mint();
      log(`[ais] gateway product app: product=${req.product} provider=${req.provider} app=${app} result=created`);
      return result("created", minted);
    }
    // The name exists. Touch it only when this route's own wiring made it: a pool app of this provider with this product as consumer.
    const cur = await read(app);
    const ct = cur.target as { kind?: unknown } | undefined;
    if (cur.state === "revoked") throw new HttpError(409, `the app ${app} is revoked; a revoked app is final`);
    if (cur.provider !== req.provider || ct?.kind !== "pool" || cur.consumer !== req.product) throw new HttpError(409, `the app ${app} exists but was not made by this route; it is left unchanged`);
    if (!req.rotate) {
      log(`[ais] gateway product app: product=${req.product} provider=${req.provider} app=${app} result=existed`);
      return result("existed");
    }
    const minted = await mint();
    log(`[ais] gateway product app: product=${req.product} provider=${req.provider} app=${app} result=rotated`);
    return result("rotated", minted);
  } catch (e) {
    throw adminFailure(e);
  }
}
