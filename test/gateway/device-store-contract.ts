import { expect, test } from "bun:test";
import type { DeviceBinding, DevicePairing } from "../../src/gateway/device/types.ts";
import type { GatewayStore } from "../../src/gateway/store.ts";

const binding: DeviceBinding = {
  name: "laptop-0a1b2c",
  label: "Laptop",
  tokenPrefix: "abcdefgh",
  tokenHash: "ab".repeat(32),
  apps: ["app-a", "app-b"],
  state: "active",
  createdAt: "2026-12-02T10:00:00.000Z",
};

const pairing: DevicePairing = {
  id: "session-id-0123456789ab",
  label: "Laptop",
  devicePub: "P".repeat(43),
  nonce: "N".repeat(22),
  createdAt: "2026-12-02T10:00:00.000Z",
  expiresAt: "2026-12-02T10:05:00.000Z",
  pollSecretHash: "cd".repeat(32),
};

const before = new Date("2026-12-02T10:01:00.000Z");
const after = new Date("2026-12-02T10:06:00.000Z");

export function deviceStoreContract(make: () => Promise<GatewayStore>): void {
  test("device binding round-trips, is found by prefix, lists and keeps apps", async () => {
    const s = await make();
    expect(await s.getDeviceBinding(binding.name)).toBeUndefined();
    await s.putDeviceBinding(binding);
    expect(await s.getDeviceBinding(binding.name)).toEqual(binding);
    expect(await s.deviceBindingByPrefix("abcdefgh")).toEqual(binding);
    expect(await s.deviceBindingByPrefix("zzzzzzzz")).toBeUndefined();
    await s.putDeviceBinding({ ...binding, name: "another-ffffff", tokenPrefix: "ijklmnop", apps: [] });
    expect((await s.listDeviceBindings()).map((b) => b.name)).toEqual(["another-ffffff", "laptop-0a1b2c"]);
  });

  test("a second binding with the same name is refused and the first one stays whole", async () => {
    const s = await make();
    await s.putDeviceBinding(binding);
    await expect(s.putDeviceBinding({ ...binding, tokenPrefix: "ijklmnop", tokenHash: "ef".repeat(32), apps: ["other"] })).rejects.toThrow();
    expect(await s.getDeviceBinding(binding.name)).toEqual(binding);
    expect(await s.deviceBindingByPrefix("ijklmnop")).toBeUndefined();
  });

  test("touch records the last seen time and revoke is final for the state", async () => {
    const s = await make();
    await s.putDeviceBinding(binding);
    await s.touchDeviceBinding(binding.name, "2026-12-02T11:00:00.000Z");
    expect((await s.getDeviceBinding(binding.name))?.lastSeenAt).toBe("2026-12-02T11:00:00.000Z");
    await s.revokeDeviceBinding(binding.name);
    const revoked = await s.getDeviceBinding(binding.name);
    expect(revoked?.state).toBe("revoked");
    // A later touch does not undo the revoke.
    await s.touchDeviceBinding(binding.name, "2026-12-02T12:00:00.000Z");
    expect((await s.getDeviceBinding(binding.name))?.state).toBe("revoked");
    await s.revokeDeviceBinding("nobody");
  });

  test("a pairing round-trips and approval attaches the sealed grant once", async () => {
    const s = await make();
    await s.putDevicePairing(pairing);
    expect(await s.getDevicePairing(pairing.id)).toEqual(pairing);
    expect(await s.approveDevicePairing(pairing.id, binding.name, '{"v":1}', before)).toBe(true);
    expect(await s.approveDevicePairing(pairing.id, "other", '{"v":2}', before)).toBe(false);
    const got = await s.getDevicePairing(pairing.id);
    expect(got?.approvedBinding).toBe(binding.name);
    expect(got?.sealed).toBe('{"v":1}');
  });

  test("approval fails for an expired or unknown pairing", async () => {
    const s = await make();
    await s.putDevicePairing(pairing);
    expect(await s.approveDevicePairing(pairing.id, binding.name, "{}", after)).toBe(false);
    expect(await s.approveDevicePairing("unknown", binding.name, "{}", before)).toBe(false);
  });

  test("a claim needs an approved, live pairing and takes it exactly once", async () => {
    const s = await make();
    await s.putDevicePairing(pairing);
    expect(await s.claimDevicePairing(pairing.id, before)).toBeUndefined();
    await s.approveDevicePairing(pairing.id, binding.name, '{"v":1}', before);
    expect(await s.claimDevicePairing(pairing.id, after)).toBeUndefined();
    const claims = await Promise.all([s.claimDevicePairing(pairing.id, before), s.claimDevicePairing(pairing.id, before), s.claimDevicePairing(pairing.id, before)]);
    expect(claims.filter((c) => c !== undefined)).toHaveLength(1);
    expect(await s.getDevicePairing(pairing.id)).toBeUndefined();
  });

  test("delete and expiry sweep", async () => {
    const s = await make();
    await s.putDevicePairing(pairing);
    await s.putDevicePairing({ ...pairing, id: "live-session-0123456789", expiresAt: "2026-12-02T12:00:00.000Z" });
    await s.deleteExpiredDevicePairings(after);
    expect(await s.getDevicePairing(pairing.id)).toBeUndefined();
    expect(await s.getDevicePairing("live-session-0123456789")).toBeDefined();
    await s.deleteDevicePairing("live-session-0123456789");
    expect(await s.getDevicePairing("live-session-0123456789")).toBeUndefined();
  });
}
