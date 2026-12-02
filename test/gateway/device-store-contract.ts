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
    expect(await s.countDevicePairings()).toBe(2);
    expect(await s.deleteExpiredDevicePairings(after)).toEqual([]);
    expect(await s.countDevicePairings()).toBe(1);
    expect(await s.getDevicePairing(pairing.id)).toBeUndefined();
    expect(await s.getDevicePairing("live-session-0123456789")).toBeDefined();
    await s.deleteDevicePairing("live-session-0123456789");
    expect(await s.getDevicePairing("live-session-0123456789")).toBeUndefined();
  });

  test("the sweep names the bindings of expired approvals, and only those", async () => {
    const s = await make();
    await s.putDevicePairing(pairing);
    await s.approveDevicePairing(pairing.id, binding.name, '{"v":1}', before);
    await s.putDevicePairing({ ...pairing, id: "plain-expired-0123456789" });
    await s.putDevicePairing({ ...pairing, id: "live-approved-0123456789", expiresAt: "2026-12-02T12:00:00.000Z" });
    await s.approveDevicePairing("live-approved-0123456789", "live-device", '{"v":1}', before);
    expect(await s.deleteExpiredDevicePairings(after)).toEqual([binding.name]);
    expect(await s.countDevicePairings()).toBe(1);
  });

  const tokenOf = (app: string, prefix: string, over: { device?: string; expiresAt?: string } = {}) => ({ app, prefix, hash: prefix.charCodeAt(0).toString(16).padStart(2, "0").repeat(32), createdAt: "2026-12-02T10:00:00.000Z", ...over });
  const appRecord = (name: string) => ({ name, owner: "o", namespace: "ns", provider: "claude" as const, style: "anthropic" as const, target: { kind: "pin" as const, identity: "id1" }, state: "active" as const, createdAt: "2026-12-02T10:00:00.000Z" });

  test("device tokens keep their device, and the cap and the prune touch device tokens only", async () => {
    const s = await make();
    await s.putApp(appRecord("app-a"));
    await s.putApp(appRecord("app-b"));
    const later = "2026-12-03T10:00:00.000Z";
    await s.addToken(tokenOf("app-a", "yown00001"));
    // An ordinary token whose prefix starts with y is not a device token.
    await s.addToken(tokenOf("app-a", "ydev00001", { device: "dev-1", expiresAt: later }));
    await s.addToken(tokenOf("app-a", "bdev00002", { device: "dev-2", expiresAt: later }));
    await s.addToken(tokenOf("app-b", "cdev00003", { device: "dev-1", expiresAt: later }));
    const records = await s.tokensFor("app-a");
    expect(records.find((r) => r.prefix === "yown00001")?.device).toBeUndefined();
    expect(records.find((r) => r.prefix === "ydev00001")?.device).toBe("dev-1");
    const cap = "2026-12-02T11:00:00.000Z";
    await s.capDeviceTokens({ device: "dev-1" }, cap);
    expect((await s.tokensFor("app-a")).map((r) => [r.prefix, r.expiresAt])).toEqual([["yown00001", undefined], ["ydev00001", cap], ["bdev00002", later]]);
    expect((await s.tokensFor("app-b"))[0]!.expiresAt).toBe(cap);
    await s.capDeviceTokens({ app: "app-a" }, cap);
    expect((await s.tokensFor("app-a")).map((r) => r.expiresAt)).toEqual([undefined, cap, cap]);
    expect((await s.tokensFor("app-b"))[0]!.expiresAt).toBe(cap);
    // Prune deletes expired device tokens only, never an ordinary token (expired or not).
    await s.addToken(tokenOf("app-a", "yold00004", { expiresAt: "2026-12-01T10:00:00.000Z" }));
    await s.pruneDeviceTokens("app-a", "2026-12-02T12:00:00.000Z");
    expect((await s.tokensFor("app-a")).map((r) => r.prefix)).toEqual(["yown00001", "yold00004"]);
    expect(await s.tokensFor("app-b")).toHaveLength(1);
  });
}
