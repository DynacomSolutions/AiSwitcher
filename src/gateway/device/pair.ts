import { Hono } from "hono";
import { BodyTooLarge, clientIp, PairRateLimiter, readJson } from "../pair-common.ts";
import { validDevicePub } from "../../pair/crypto.ts";
import { fromBase64Url, KEY_TEXT_LENGTH, NONCE_TEXT_LENGTH } from "../../pair/payload.ts";
import { hashSecret, sameHash } from "../tokens.ts";
import type { GatewayMetrics } from "../metrics.ts";
import type { GatewayStore } from "../store.ts";
import { revokeDevice, sweepExpiredPairings } from "./revoke.ts";
import { DEVICE_PAIRING_TTL_MS, type DevicePairing } from "./types.ts";

export interface DevicePairDeps {
  store: GatewayStore;
  now(): Date;
  metrics?: Pick<GatewayMetrics, "devicePair">;
}

const MAX_LABEL = 80;
export const START_LIMIT = 10;
export const POLL_LIMIT = 60;
/** The most pairings (pending or approved and not yet collected) the gateway holds at once. More starts get 429, whoever asks. */
export const MAX_PENDING_PAIRINGS = 200;

const randomText = (bytes: number): string => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

/**
 * Public routes of the remote pairing, mounted at /api:
 * - POST /pair/start: the device sends its label, X25519 public key and a nonce; it gets a session id and a poll secret.
 * - POST /pair/poll: the device polls with the poll secret until a console user approved the session; the answer then holds the
 *   grant sealed to the device key (src/pair/crypto.ts), once. The gateway never returns a plain token here.
 * Rate limits: 10 starts and 60 polls per minute per client. A wrong secret looks the same as an unknown session.
 */
export function createDevicePairRoutes(deps: DevicePairDeps): Hono {
  const hono = new Hono();
  const startLimiter = new PairRateLimiter(() => deps.now().getTime(), START_LIMIT);
  const pollLimiter = new PairRateLimiter(() => deps.now().getTime(), POLL_LIMIT);
  const tooLarge = (c: { json: (b: unknown, s: 413) => Response }): Response => c.json({ error: "request body too large" }, 413);

  hono.post("/pair/start", async (c) => {
    if (!startLimiter.allow(clientIp(c.req.raw, c.env))) {
      deps.metrics?.devicePair?.("start", "rate_limited");
      return c.json({ error: "too many pairing requests" }, 429);
    }
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJson(c.req.raw);
    } catch (e) {
      if (e instanceof BodyTooLarge) return tooLarge(c);
      throw e;
    }
    const label = body?.label;
    const pub = body?.pub;
    const nonce = body?.nonce;
    const bad = (message: string): Response => {
      deps.metrics?.devicePair?.("start", "bad_request");
      return c.json({ error: message }, 400);
    };
    if (typeof label !== "string" || label.trim() === "" || label.length > MAX_LABEL) return bad(`label is required (1 to ${MAX_LABEL} characters)`);
    if (typeof pub !== "string" || pub.length !== KEY_TEXT_LENGTH || fromBase64Url(pub)?.length !== 32) return bad("pub must be a 32-byte key in base64url");
    if (!validDevicePub(pub)) return bad("pub must be a usable X25519 public key (not a low-order point)");
    if (typeof nonce !== "string" || nonce.length !== NONCE_TEXT_LENGTH || fromBase64Url(nonce)?.length !== 16) return bad("nonce must be 16 bytes in base64url");
    await sweepExpiredPairings(deps.store, deps.now());
    // A global cap: the per-client limit above keys on a header that a client may forge, so it cannot bound the table alone.
    if ((await deps.store.countDevicePairings()) >= MAX_PENDING_PAIRINGS) {
      deps.metrics?.devicePair?.("start", "rate_limited");
      return c.json({ error: "too many pairings are waiting; try again in a few minutes" }, 429, { "retry-after": "60" });
    }
    const now = deps.now();
    const id = randomText(24);
    const pollSecret = randomText(32);
    const pairing: DevicePairing = {
      id,
      label: label.trim(),
      devicePub: pub,
      nonce,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + DEVICE_PAIRING_TTL_MS).toISOString(),
      pollSecretHash: hashSecret(pollSecret),
    };
    await deps.store.putDevicePairing(pairing);
    deps.metrics?.devicePair?.("start", "ok");
    return c.json({ id, pollSecret, expiresAt: pairing.expiresAt });
  });

  hono.post("/pair/poll", async (c) => {
    if (!pollLimiter.allow(clientIp(c.req.raw, c.env))) {
      deps.metrics?.devicePair?.("claim", "rate_limited");
      return c.json({ error: "too many poll requests" }, 429);
    }
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJson(c.req.raw);
    } catch (e) {
      if (e instanceof BodyTooLarge) return tooLarge(c);
      throw e;
    }
    const id = body?.id;
    const secret = body?.pollSecret;
    if (typeof id !== "string" || typeof secret !== "string") {
      deps.metrics?.devicePair?.("claim", "bad_request");
      return c.json({ error: "id and pollSecret are required" }, 400);
    }
    const pairing = await deps.store.getDevicePairing(id);
    if (!pairing || !sameHash(pairing.pollSecretHash, secret)) {
      deps.metrics?.devicePair?.("claim", "not_found");
      return c.json({ error: "no such pairing" }, 404);
    }
    if (Date.parse(pairing.expiresAt) <= deps.now().getTime()) {
      await deps.store.deleteDevicePairing(id);
      // An approved grant that was never collected leaves an active binding behind: end it.
      if (pairing.approvedBinding !== undefined) await revokeDevice(deps.store, pairing.approvedBinding, deps.now());
      deps.metrics?.devicePair?.("claim", "expired");
      return c.json({ error: "pairing expired" }, 410);
    }
    if (pairing.sealed === undefined) return c.json({ pending: true }, 202);
    // The device may have been revoked between approval and claim: no grant for a revoked device.
    const binding = pairing.approvedBinding === undefined ? undefined : await deps.store.getDeviceBinding(pairing.approvedBinding);
    if (!binding || binding.state !== "active") {
      await deps.store.deleteDevicePairing(id);
      deps.metrics?.devicePair?.("claim", "revoked");
      return c.json({ error: "device revoked" }, 410);
    }
    // Atomic claim: of concurrent polls, exactly one gets the grant.
    const claimed = await deps.store.claimDevicePairing(id, deps.now());
    if (!claimed || claimed.sealed === undefined) {
      deps.metrics?.devicePair?.("claim", "not_found");
      return c.json({ error: "no such pairing" }, 404);
    }
    deps.metrics?.devicePair?.("claim", "ok");
    return c.json({ device: binding.name, sealed: JSON.parse(claimed.sealed) as unknown });
  });

  return hono;
}
