import type { Hono } from "hono";
import { lanSasCode, sasCode, sasMatches, sealGrant, validDevicePub, type SealedGrant } from "../../pair/crypto.ts";
import { pushToDevice } from "../../pair/lan-push.ts";
import { checkLanTarget, lanPolicyFromEnv, type LanPolicy } from "../../pair/lan-target.ts";
import { decodePayload, payloadLive, validGatewayUrl } from "../../pair/payload.ts";
import { BodyTooLarge, PairRateLimiter, readJson } from "../pair-common.ts";
import { generateToken } from "../tokens.ts";
import type { GatewayMetrics } from "../metrics.ts";
import type { GatewayStore } from "../store.ts";
import { revokeDevice, sweepExpiredPairings } from "./revoke.ts";
import type { DeviceBinding } from "./types.ts";

export interface DeviceAdminDeps {
  store: GatewayStore;
  now(): Date;
  metrics?: Pick<GatewayMetrics, "devicePair">;
  /** The base URL a device should use for the gateway proxy; goes into the sealed grant. A request may name another one. */
  proxyUrl?: string;
  /** The LAN target policy. Read at each push when absent (AIS_GATEWAY_PAIR_DENY_ADDRESSES, AIS_GATEWAY_PAIR_ALLOW_CGNAT). */
  lanPolicy?: () => LanPolicy;
  /** Test hook: the transport of the LAN push. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

const MAX_APPS = 16;
const APP_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** A LAN QR may live this long at most, whatever its own expiry says. */
const MAX_QR_LIFE_MS = 10 * 60_000;
/** The device clock may run ahead of the gateway clock by this much before a QR at the longest life counts as too long-lived. */
export const QR_CLOCK_SKEW_MS = 60_000;
export const PUSH_LIMIT = 5;

const err = (status: 400 | 403 | 404 | 409 | 410 | 413 | 429 | 502, message: string): Response => Response.json({ error: message }, { status, ...(status === 429 ? { headers: { "retry-after": "12" } } : {}) });

function slug(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return s || "device";
}

/** The binding view for listings: never a hash. */
const view = (b: DeviceBinding) => ({ name: b.name, label: b.label, apps: b.apps, state: b.state, createdAt: b.createdAt, ...(b.lastSeenAt !== undefined ? { lastSeenAt: b.lastSeenAt } : {}) });

/** Admin routes of device pairing. Mount behind the admin bearer check. */
export function registerDeviceAdmin(hono: Hono, deps: DeviceAdminDeps): void {
  const { store } = deps;
  const pushLimiter = new PairRateLimiter(() => deps.now().getTime(), PUSH_LIMIT);

  const body = async (req: Request): Promise<Record<string, unknown> | Response> => {
    try {
      return (await readJson(req)) ?? err(400, "body must be a JSON object");
    } catch (e) {
      if (e instanceof BodyTooLarge) return err(413, "request body too large");
      throw e;
    }
  };

  /** Validates the app list: 1 to 16 names of existing, active apps. Returns a message when not. */
  const parseApps = async (raw: unknown): Promise<string[] | string> => {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_APPS || !raw.every((a) => typeof a === "string" && APP_NAME.test(a))) return `apps must hold 1 to ${MAX_APPS} app names`;
    const apps = [...new Set(raw as string[])];
    for (const a of apps) {
      const rec = await store.getApp(a);
      if (!rec || rec.state !== "active") return `app "${a}" is not an active app`;
    }
    return apps;
  };

  const proxyUrlOf = (raw: unknown): string | undefined => {
    const url = typeof raw === "string" && raw !== "" ? raw : deps.proxyUrl;
    return url !== undefined && validGatewayUrl(url) ? url.replace(/\/+$/, "") : undefined;
  };

  /** Makes one binding with a fresh device token. The token is returned once and stored only as a hash. */
  const mint = async (label: string, apps: string[]): Promise<{ binding: DeviceBinding; token: string }> => {
    let t = generateToken();
    // The prefix finds the row, so it must be unique among devices (a clash has odds of about one in 10^12).
    while (await store.deviceBindingByPrefix(t.prefix)) t = generateToken();
    let name = "";
    for (let i = 0; i < 5 && name === ""; i++) {
      const candidate = `${slug(label)}-${Buffer.from(crypto.getRandomValues(new Uint8Array(3))).toString("hex")}`;
      if (!(await store.getDeviceBinding(candidate))) name = candidate;
    }
    // Never reuse a taken name: the store inserts plainly and a clash must never overwrite another device.
    if (name === "") throw new Error("could not find a free device name");
    const binding: DeviceBinding = { name, label, tokenPrefix: t.prefix, tokenHash: t.hash, apps, state: "active", createdAt: deps.now().toISOString() };
    await store.putDeviceBinding(binding);
    return { binding, token: t.token };
  };

  const grantBytes = (proxyUrl: string, token: string, device: string): Uint8Array => new TextEncoder().encode(JSON.stringify({ v: 1, gateway: proxyUrl, token, device }));

  hono.post("/pair/sessions/:id/approve", async (c) => {
    const id = c.req.param("id");
    const b = await body(c.req.raw);
    if (b instanceof Response) return b;
    const pairing = await store.getDevicePairing(id);
    if (!pairing) return err(404, "no such pairing");
    if (Date.parse(pairing.expiresAt) <= deps.now().getTime()) {
      await store.deleteDevicePairing(id);
      if (pairing.approvedBinding !== undefined) await revokeDevice(store, pairing.approvedBinding, deps.now());
      deps.metrics?.devicePair?.("approval", "expired");
      return err(410, "pairing expired");
    }
    if (pairing.sealed !== undefined) {
      deps.metrics?.devicePair?.("approval", "conflict");
      return err(409, "pairing already approved");
    }
    // The code the device shows. One wrong code ends the session, so it cannot be guessed by repeats.
    if (typeof b.sas !== "string" || !sasMatches(sasCode("remote", pairing.devicePub, `${pairing.id}|${pairing.nonce}`), b.sas)) {
      await store.deleteDevicePairing(id);
      deps.metrics?.devicePair?.("approval", "sas_mismatch");
      return err(403, "verification code does not match; the pairing was ended, start again on the device");
    }
    const apps = await parseApps(b.apps);
    if (typeof apps === "string") {
      deps.metrics?.devicePair?.("approval", "bad_request");
      return err(400, apps);
    }
    const proxyUrl = proxyUrlOf(b.gateway);
    if (!proxyUrl) {
      deps.metrics?.devicePair?.("approval", "bad_request");
      return err(400, "no gateway URL is set: send gateway or set the gateway pairing URL");
    }
    // Checked before the binding exists: a key that cannot seal must not leave an active binding behind.
    if (!validDevicePub(pairing.devicePub)) {
      await store.deleteDevicePairing(id);
      deps.metrics?.devicePair?.("approval", "bad_request");
      return err(400, "the device key is not usable; start again on the device");
    }
    const { binding, token } = await mint(pairing.label, apps);
    const { sealed } = sealGrant({ mode: "remote", nonce: pairing.nonce, devicePub: pairing.devicePub, plaintext: grantBytes(proxyUrl, token, binding.name) });
    if (!(await store.approveDevicePairing(id, binding.name, JSON.stringify(sealed), deps.now()))) {
      // Lost a race (another approval or the expiry): the binding made for this call must not stay.
      await revokeDevice(store, binding.name, deps.now());
      deps.metrics?.devicePair?.("approval", "conflict");
      return err(409, "pairing already approved or expired");
    }
    deps.metrics?.devicePair?.("approval", "ok");
    return c.json({ device: binding.name, apps });
  });

  /** What a console shows before it pushes: whether the target would be accepted. */
  hono.post("/pair/lan/preview", async (c) => {
    const b = await body(c.req.raw);
    if (b instanceof Response) return b;
    const decoded = typeof b.qr === "string" ? decodePayload(b.qr) : ({ ok: false, error: "qr is required" } as const);
    if (!decoded.ok) return err(400, decoded.error);
    const p = decoded.payload;
    if (p.m !== "lan") return err(400, "not a LAN pairing QR");
    if (!payloadLive(p, deps.now().getTime())) return err(410, "pairing QR expired");
    // No code here: the LAN code binds the sender key of the grant, which exists only at the push.
    return c.json({ accepted: checkLanTarget(p.ips, p.port, (deps.lanPolicy ?? lanPolicyFromEnv)()).ok });
  });

  hono.post("/pair/lan/push", async (c) => {
    if (!pushLimiter.allow("admin")) {
      deps.metrics?.devicePair?.("lan_push", "rate_limited");
      return err(429, "too many LAN pushes");
    }
    const b = await body(c.req.raw);
    if (b instanceof Response) return b;
    const decoded = typeof b.qr === "string" ? decodePayload(b.qr) : ({ ok: false, error: "qr is required" } as const);
    if (!decoded.ok) {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, decoded.error);
    }
    const p = decoded.payload;
    if (p.m !== "lan") {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, "not a LAN pairing QR");
    }
    const nowMs = deps.now().getTime();
    if (!payloadLive(p, nowMs) || p.exp * 1000 - nowMs > MAX_QR_LIFE_MS + QR_CLOCK_SKEW_MS) {
      deps.metrics?.devicePair?.("lan_push", "expired");
      return err(410, "pairing QR expired or too long-lived");
    }
    // The code binds the sender key made during this push, so it cannot be known before it. A client that still sends one is refused.
    if (b.sas !== undefined) {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, "sas is not accepted: the code is returned after the push, compare it with the device then");
    }
    const policy = (deps.lanPolicy ?? lanPolicyFromEnv)();
    // The reason stays out of the answer: it could say which ranges the operator denies.
    if (!checkLanTarget(p.ips, p.port, policy).ok) {
      deps.metrics?.devicePair?.("lan_push", "refused");
      return err(400, "the device address is not allowed as a pairing target");
    }
    const apps = await parseApps(b.apps);
    if (typeof apps === "string") {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, apps);
    }
    const proxyUrl = proxyUrlOf(b.gateway);
    if (!proxyUrl) {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, "no gateway URL is set: send gateway or set the gateway pairing URL");
    }
    if (!validDevicePub(p.pub)) {
      deps.metrics?.devicePair?.("lan_push", "bad_request");
      return err(400, "the device key is not usable");
    }
    const label = typeof b.label === "string" && b.label.trim() !== "" && b.label.length <= 80 ? b.label.trim() : "lan-device";
    const { binding, token } = await mint(label, apps);
    const { sealed, expectedAck } = sealGrant({ mode: "lan", nonce: p.nonce, devicePub: p.pub, plaintext: grantBytes(proxyUrl, token, binding.name) });
    const outcome = await pushToDevice({ ips: p.ips, port: p.port, policy, nonce: p.nonce, sealed: sealed as SealedGrant, expectedAck, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
    if (outcome !== "ok") {
      // The device did not confirm: the binding made for it must not stay usable.
      await revokeDevice(store, binding.name, deps.now());
      deps.metrics?.devicePair?.("lan_push", "unreachable");
      return err(502, "device unreachable");
    }
    deps.metrics?.devicePair?.("lan_push", "ok");
    // The code to compare with the one the device shows after it opened the grant. A mismatch means: revoke this device.
    return c.json({ device: binding.name, apps, sas: lanSasCode(p.pub, p.nonce, sealed.epk) });
  });

  hono.get("/devices", async (c) => {
    // Approvals that nobody collected are revoked here too, so the list never shows one as active after its pairing expired.
    await sweepExpiredPairings(store, deps.now());
    return c.json({ devices: (await store.listDeviceBindings()).map(view) });
  });

  hono.post("/devices/:name/revoke", async (c) => {
    const name = c.req.param("name");
    const binding = await store.getDeviceBinding(name);
    if (!binding) return err(404, "no such device");
    await revokeDevice(store, name, deps.now());
    deps.metrics?.devicePair?.("revocation", "ok");
    return c.json({ device: name, state: "revoked" });
  });
}

