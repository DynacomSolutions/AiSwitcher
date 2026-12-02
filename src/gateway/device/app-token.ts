import { Hono } from "hono";
import { clientIp, PairRateLimiter } from "../pair-common.ts";
import { generateToken, parseToken, sameHash } from "../tokens.ts";
import type { GatewayMetrics } from "../metrics.ts";
import type { GatewayStore } from "../store.ts";
import { revokeDevice } from "./revoke.ts";
import { DEVICE_APP_TOKEN_TTL_MS, type DeviceBinding } from "./types.ts";

export interface DeviceTokenDeps {
  store: GatewayStore;
  now(): Date;
  metrics?: Pick<GatewayMetrics, "devicePair">;
}

export const APP_TOKEN_LIMIT = 60;
/** The most live device-minted tokens one app holds. More are refused, so the token scan of the proxy path stays bounded. */
export const MAX_DEVICE_TOKENS_PER_APP = 500;
/** The most live tokens one device holds for one app, so one device (or a stolen device token) cannot fill the per-app cap for the others. */
export const MAX_DEVICE_TOKENS_PER_DEVICE = 20;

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
 * revoked it gets none, and every token it minted ends at the revoke (each token record names its device).
 * `POST /api/device/revoke`: a device revokes itself with its own token (a machine that pairs again gives up the old binding).
 */
export function createDeviceTokenRoutes(deps: DeviceTokenDeps): Hono {
  const hono = new Hono();
  const limiter = new PairRateLimiter(() => deps.now().getTime(), APP_TOKEN_LIMIT);

  hono.post("/device/revoke", async (c) => {
    if (!limiter.allow(clientIp(c.req.raw, c.env))) {
      deps.metrics?.devicePair?.("revocation", "rate_limited");
      return c.json({ error: "too many requests" }, 429);
    }
    const device = await authDevice(deps.store, c.req.header("authorization") ?? null);
    if (!device) {
      deps.metrics?.devicePair?.("revocation", "refused");
      return c.json({ error: "device token required" }, 401);
    }
    await revokeDevice(deps.store, device.name, deps.now());
    deps.metrics?.devicePair?.("revocation", "ok");
    return c.json({ device: device.name, state: "revoked" });
  });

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
    await deps.store.pruneDeviceTokens(name, now.toISOString());
    const nowMs = now.getTime();
    const live = (await deps.store.tokensFor(name)).filter((r) => r.device !== undefined && r.expiresAt !== undefined && Date.parse(r.expiresAt) > nowMs);
    // The device cap comes first: a device at its own cap is refused while the app still has room for the others.
    if (live.filter((r) => r.device === device.name).length >= MAX_DEVICE_TOKENS_PER_DEVICE || live.length >= MAX_DEVICE_TOKENS_PER_APP) {
      deps.metrics?.devicePair?.("app_token", "rate_limited");
      return c.json({ error: "too many live device tokens; try again later" }, 429, { "retry-after": "60" });
    }
    const t = generateToken();
    const expiresAt = new Date(nowMs + DEVICE_APP_TOKEN_TTL_MS).toISOString();
    await deps.store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: now.toISOString(), expiresAt, device: device.name });
    // A revoke that landed between the check and the insert must not leave this token alive.
    if ((await deps.store.getDeviceBinding(device.name))?.state !== "active") {
      await deps.store.capDeviceTokens({ device: device.name }, now.toISOString());
      deps.metrics?.devicePair?.("app_token", "refused");
      return c.json({ error: "device token required" }, 401);
    }
    await deps.store.touchDeviceBinding(device.name, now.toISOString());
    deps.metrics?.devicePair?.("app_token", "ok");
    // The only time this token is returned.
    return c.json({ app: name, token: t.token, expiresAt });
  });

  return hono;
}
