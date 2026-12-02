import { Hono } from "hono";
import { clientIp, PairRateLimiter } from "../pair-common.ts";
import { DEVICE_PREFIX_MARK, generateToken, isDevicePrefix, parseToken, sameHash } from "../tokens.ts";
import type { GatewayMetrics } from "../metrics.ts";
import type { GatewayStore } from "../store.ts";
import { DEVICE_APP_TOKEN_TTL_MS, type DeviceBinding } from "./types.ts";

export interface DeviceTokenDeps {
  store: GatewayStore;
  now(): Date;
  metrics?: Pick<GatewayMetrics, "devicePair">;
}

export const APP_TOKEN_LIMIT = 60;
/** The most live device-minted tokens one app holds. More are refused, so the token scan of the proxy path stays bounded. */
export const MAX_DEVICE_TOKENS_PER_APP = 500;

/**
 * The active device behind a bearer device token, or undefined. Every failure looks the same: an unknown prefix, a wrong
 * secret and a revoked device. The state is read from the store on every call, so a revoke takes effect at once.
 */
export async function authDevice(store: GatewayStore, authorization: string | null): Promise<DeviceBinding | undefined> {
  const m = /^bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "");
  const parsed = m?.[1] ? parseToken(m[1]) : undefined;
  if (!parsed) return undefined;
  const binding = await store.deviceBindingByPrefix(parsed.prefix);
  if (!binding || !sameHash(binding.tokenHash, parsed.secret) || binding.state !== "active") return undefined;
  return binding;
}

/**
 * `POST /api/device/apps/:app/token`: with its device token a device gets a gateway app token that lasts 24 hours, for an app
 * that the device is bound to. The device token itself never reaches the proxy; only these short tokens do. Once the device is
 * revoked it gets none (a token it already holds ends at its own expiry, at most 24 hours later).
 */
export function createDeviceTokenRoutes(deps: DeviceTokenDeps): Hono {
  const hono = new Hono();
  const limiter = new PairRateLimiter(() => deps.now().getTime(), APP_TOKEN_LIMIT);

  hono.post("/device/apps/:app/token", async (c) => {
    if (!limiter.allow(clientIp(c.req.raw, c.env))) {
      deps.metrics?.devicePair?.("app_token", "rate_limited");
      return c.json({ error: "too many requests" }, 429);
    }
    const device = await authDevice(deps.store, c.req.header("authorization") ?? null);
    if (!device) {
      deps.metrics?.devicePair?.("app_token", "refused");
      return c.json({ error: "device token required" }, 401);
    }
    const name = c.req.param("app");
    if (!device.apps.includes(name)) {
      deps.metrics?.devicePair?.("app_token", "refused");
      return c.json({ error: "this device is not bound to that app" }, 403);
    }
    const app = await deps.store.getApp(name);
    if (!app || app.state !== "active") {
      deps.metrics?.devicePair?.("app_token", "not_found");
      return c.json({ error: "app is not active" }, 404);
    }
    const now = deps.now();
    // Expired device tokens go first, so rows do not pile up and the proxy token check never scans an unbounded list.
    await deps.store.pruneMarkedTokens(name, DEVICE_PREFIX_MARK, now.toISOString());
    const live = (await deps.store.tokensFor(name)).filter((r) => isDevicePrefix(r.prefix) && r.expiresAt !== undefined).length;
    if (live >= MAX_DEVICE_TOKENS_PER_APP) {
      deps.metrics?.devicePair?.("app_token", "rate_limited");
      return c.json({ error: "too many live device tokens for this app; try again later" }, 429, { "retry-after": "60" });
    }
    const t = generateToken(DEVICE_PREFIX_MARK);
    const expiresAt = new Date(now.getTime() + DEVICE_APP_TOKEN_TTL_MS).toISOString();
    await deps.store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: now.toISOString(), expiresAt });
    await deps.store.touchDeviceBinding(device.name, now.toISOString());
    deps.metrics?.devicePair?.("app_token", "ok");
    // The only time this token is returned.
    return c.json({ app: name, token: t.token, expiresAt });
  });

  return hono;
}
