import { createHash, timingSafeEqual } from "node:crypto";
import { mintedToken } from "../cli/gateway/apps.ts";
import { PRODUCT_APP_OWNER } from "../gateway/cli-guard.ts";
import { GATEWAY_PROVIDERS, isOAuthSubscriptionProvider, type GatewayProvider } from "../gateway/types.ts";
import { POOL_CONSUMER } from "../t3/instances/plan.ts";
import { EMPTY_APP_GRACE_MS, poolAppsNamespace } from "./gateway-ensure.ts";
import { adminError, adminFor, gatewayAdminConfig, type GatewayAppsDeps } from "./gateway-apps.ts";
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
 *  - Limits (models, dailyTokens, reservePercent) are copied from `agents-<provider>`: same pool, same limits, no broader access.
 *  - Ownership: an app made here carries the owner marker `PRODUCT_APP_OWNER` (no app name can produce it) and the namespace of
 *    `agents-<provider>` (or the pool namespace, so the ensurer's namespace move never orphans it). Only such an app is ever returned a token again. Any other same-named app answers 409 and stays unchanged.
 *  - An existing app mints nothing unless `rotate` is true. One exception: a marked app with no usable token (a mint that failed
 *    after the create) gets its first token once it is older than EMPTY_APP_GRACE_MS (a younger one answers 409, so parallel first calls mint one token).
 *    Two parallel recovery calls after a failed mint, or two parallel `rotate: true` calls, can still mint two tokens.
 *  - Only products named in AIS_CONSOLE_PRODUCT_APPS (comma list, deployment config) are allowed. Unset or empty refuses all (403).
 */

/** Stored as `owner` on every app this route creates. The automatic ensurer ignores apps that carry it. */
export { PRODUCT_APP_OWNER };

/** The permitted products from the deployment. Unset or empty: none. */
export function permittedProducts(env: Record<string, string | undefined> = process.env): Set<string> {
  return new Set((env.AIS_CONSOLE_PRODUCT_APPS ?? "").split(",").map((v) => v.trim()).filter((v) => PRODUCT_PATTERN.test(v)));
}

export const PRODUCT_APP_ROUTE = "/api/gateway/apps/product";
const MIN_ROUTE_TOKEN = 32;

/**
 * The credential that only this route accepts besides the console bearer: `AIS_CONSOLE_PRODUCT_APPS_TOKEN` when it is set and
 * long enough. The gateway admin token the console already holds is the credential only when the variable is truly unset.
 * A variable that is set but empty or too short gives NO route credential (fail closed): only the console bearer works
 * (see `productRouteTokenWarning`).
 */
export async function productRouteToken(env: Record<string, string | undefined> = process.env, admin?: () => Promise<string | undefined>): Promise<string | undefined> {
  const dedicated = env.AIS_CONSOLE_PRODUCT_APPS_TOKEN;
  if (dedicated !== undefined) return dedicated.length >= MIN_ROUTE_TOKEN ? dedicated : undefined;
  return admin ? admin() : (await gatewayAdminConfig({}).catch(() => undefined))?.token;
}

/** A startup warning (no value) when the dedicated token is set but empty or too short to use. */
export function productRouteTokenWarning(env: Record<string, string | undefined> = process.env): string | undefined {
  const v = env.AIS_CONSOLE_PRODUCT_APPS_TOKEN;
  if (v === undefined || v.length >= MIN_ROUTE_TOKEN) return undefined;
  return v === ""
    ? "AIS_CONSOLE_PRODUCT_APPS_TOKEN is empty: the product route accepts only the console bearer"
    : `AIS_CONSOLE_PRODUCT_APPS_TOKEN is shorter than ${MIN_ROUTE_TOKEN} characters: the product route accepts only the console bearer`;
}

/** Constant-time check of an Authorization header against one route credential. */
export function matchesRouteToken(auth: string | undefined, token: string | undefined): boolean {
  if (auth === undefined || !token) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(auth), digest(`Bearer ${token}`));
}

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
  /** "created": new app, new token. "existed": app was there, no token. "rotated": app was there, new token (rotate:true). "recovered": marked app with no token got its first one. */
  state: "created" | "existed" | "rotated" | "recovered";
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

/** True when the app lists no token that still works (none, or every one expired). An unknown list never counts as empty. */
function hasNoUsableToken(app: Record<string, unknown>, now: number): boolean {
  if (!Array.isArray(app.tokens)) return false;
  return !app.tokens.some((t) => {
    const e = (t as { expiresAt?: unknown } | null)?.expiresAt;
    return typeof e !== "string" || !(Date.parse(e) <= now);
  });
}

export async function ensureProductApp(req: ProductAppRequest, deps: ProductAppDeps = {}): Promise<ProductAppResult> {
  if ((GATEWAY_PROVIDERS as readonly string[]).includes(req.provider) && isOAuthSubscriptionProvider(req.provider as GatewayProvider)) {
    throw new HttpError(
      403,
      `provider "${req.provider}" uses OAuth subscription pools and is restricted to official CLI clients; product apps may only use API-key or self-hosted providers`,
      "oauth_pool_cli_only",
    );
  }
  const log = deps.log ?? ((line: string) => console.error(line));
  const admin = await adminFor(deps);
  const app = `${req.product}-${req.provider}`;
  const base = `${POOL_CONSUMER}-${req.provider}`;
  try {
    const baseApp = await admin.call("GET", `/apps/${base}`, undefined, [404]);
    if (baseApp.status === 404 || baseApp.json.state === "revoked") throw new HttpError(409, `the pool app ${base} is missing or revoked, so there is nothing to copy the wiring from`);
    const b = baseApp.json;
    if ((b.target as { kind?: unknown } | undefined)?.kind !== "pool") throw new HttpError(409, `the app ${base} is not a pool app`);
    const style = str(b.style);
    const namespace = str(b.namespace);
    const limits: Record<string, unknown> = {};
    for (const k of ["models", "dailyTokens", "reservePercent"] as const) if (b[k] !== undefined && b[k] !== null) limits[k] = b[k];
    const body = { owner: PRODUCT_APP_OWNER, namespace, provider: req.provider, style, target: { kind: "pool" as const }, consumer: req.product, ...limits };
    const result = (state: ProductAppResult["state"], extra: Partial<ProductAppResult> = {}): ProductAppResult => ({ app, product: req.product, provider: req.provider, style, target: { kind: "pool" }, consumer: req.product, state, ...extra });
    const mint = async () => {
      const minted = await admin.call("POST", `/apps/${app}/tokens`, {});
      const token = mintedToken(minted.json);
      const previous = str(minted.json.previousTokensExpireAt);
      return { token, ...(previous ? { previousTokensExpireAt: previous } : {}) };
    };
    const audit = (state: string) => log(`[ais] gateway product app: product=${req.product} provider=${req.provider} app=${app} result=${state}`);

    const put = await admin.call("PUT", `/apps/${app}`, body, [409], { "if-none-match": "*" });
    if (put.status === 201) {
      const minted = await mint();
      audit("created");
      return result("created", minted);
    }
    // The name exists. Touch it only when this route made it: the owner marker, a pool target, this provider and the pool namespace.
    const cur = (await admin.call("GET", `/apps/${app}`)).json;
    const ct = cur.target as { kind?: unknown } | undefined;
    if (cur.state === "revoked") throw new HttpError(409, `the app ${app} is revoked; a revoked app is final`);
    if (cur.owner !== PRODUCT_APP_OWNER || cur.provider !== req.provider || ct?.kind !== "pool" || ![namespace, poolAppsNamespace()].includes(str(cur.namespace))) throw new HttpError(409, `the app ${app} exists but was not made by this route; it is left unchanged`);
    const now = (deps.now ?? Date.now)();
    const recovering = !req.rotate && hasNoUsableToken(cur, now);
    if (recovering) {
      // A young empty app is most likely a create whose mint is still running in another call: wait, never mint a second token.
      const created = typeof cur.createdAt === "string" ? Date.parse(cur.createdAt) : NaN;
      if (!Number.isNaN(created) && now - created < EMPTY_APP_GRACE_MS) throw new HttpError(409, `the app ${app} was created a moment ago and its token is still being made; retry in a few minutes`);
    }
    if (req.rotate || recovering) {
      const minted = await mint();
      audit(recovering ? "recovered" : "rotated");
      return result(recovering ? "recovered" : "rotated", minted);
    }
    audit("existed");
    return result("existed");
  } catch (e) {
    throw adminError(e);
  }
}
