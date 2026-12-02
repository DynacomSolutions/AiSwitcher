import type { GatewayStore } from "../store.ts";

/**
 * Revokes one device and cuts every app token it minted, at once (no new token, and the 24 hour tokens it already holds end now).
 * Safe to repeat. The order matters for a racing mint: the state flips first, and a mint re-reads it after it stored its token.
 */
export async function revokeDevice(store: GatewayStore, name: string, now: Date): Promise<void> {
  await store.revokeDeviceBinding(name);
  await store.capDeviceTokens({ device: name }, now.toISOString());
}

/**
 * Deletes the expired pairings and revokes the devices that their approved grants named. A grant that nobody collected within its
 * five minutes leaves an active binding whose token the device never received, so it must not stay usable.
 */
export async function sweepExpiredPairings(store: GatewayStore, now: Date): Promise<void> {
  for (const name of await store.deleteExpiredDevicePairings(now)) await revokeDevice(store, name, now);
}
