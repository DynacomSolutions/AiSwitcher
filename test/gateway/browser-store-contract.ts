import { expect, test } from "bun:test";
import type { AgentTokenRecord, BrowserBinding, BrowserPairing } from "../../src/browser/types.ts";
import type { GatewayStore } from "../../src/gateway/store.ts";

const binding: BrowserBinding = {
  name: "work-laptop",
  target: { kind: "pool", pool: "main" },
  profileLabel: "Work",
  state: "active",
  createdAt: "2026-11-04T00:00:00.000Z",
};

const pairing: BrowserPairing = {
  code: "ABCD-1234",
  profileLabel: "Work",
  createdAt: "2026-11-04T00:00:00.000Z",
  expiresAt: "2020-01-01T00:00:00.000Z",
  pollSecretHash: "ab".repeat(32),
};

export function browserStoreContract(make: () => Promise<GatewayStore>): void {
  test("binding round-trips and lists", async () => {
    const s = await make();
    expect(await s.getBrowserBinding("work-laptop")).toBeUndefined();
    await s.putBrowserBinding(binding);
    expect(await s.getBrowserBinding("work-laptop")).toEqual(binding);
    const withSeen: BrowserBinding = {
      ...binding,
      name: "home",
      target: { kind: "identity", identity: "id1" },
      lastSeenAt: "2026-11-04T01:00:00.000Z",
    };
    await s.putBrowserBinding(withSeen);
    expect(await s.getBrowserBinding("home")).toEqual(withSeen);
    expect((await s.listBrowserBindings()).map((b) => b.name).sort()).toEqual(["home", "work-laptop"]);
  });

  test("revokeBrowserBinding sets state revoked", async () => {
    const s = await make();
    await s.putBrowserBinding(binding);
    await s.revokeBrowserBinding("work-laptop");
    expect((await s.getBrowserBinding("work-laptop"))?.state).toBe("revoked");
  });

  test("touchBrowserBinding sets lastSeenAt and nothing else", async () => {
    const s = await make();
    await s.putBrowserBinding(binding);
    await s.revokeBrowserBinding("work-laptop");
    await s.touchBrowserBinding("work-laptop", "2026-11-04T02:00:00.000Z");
    expect(await s.getBrowserBinding("work-laptop")).toEqual({ ...binding, state: "revoked", lastSeenAt: "2026-11-04T02:00:00.000Z" });
    await s.touchBrowserBinding("ghost", "2026-11-04T02:00:00.000Z");
    expect(await s.getBrowserBinding("ghost")).toBeUndefined();
  });

  test("deleteExpiredPairings removes only expired pairings", async () => {
    const s = await make();
    const fresh: BrowserPairing = { ...pairing, code: "FRSH-0001", expiresAt: "2026-11-04T12:00:00.000Z" };
    await s.putPairing(pairing);
    await s.putPairing(fresh);
    await s.deleteExpiredPairings(new Date("2026-11-04T10:00:00.000Z"));
    expect(await s.getPairing(pairing.code)).toBeUndefined();
    expect(await s.getPairing(fresh.code)).toEqual(fresh);
  });

  test("claimPairing returns the pairing once", async () => {
    const s = await make();
    await s.putPairing(pairing);
    expect(await s.claimPairing(pairing.code)).toEqual(pairing);
    expect(await s.claimPairing(pairing.code)).toBeUndefined();
    expect(await s.getPairing(pairing.code)).toBeUndefined();
  });

  test("browser token is found by prefix", async () => {
    const s = await make();
    await s.putBrowserBinding(binding);
    await s.addBrowserToken("work-laptop", "abcdefgh", "ff".repeat(32));
    expect(await s.browserTokenByPrefix("abcdefgh")).toMatchObject({ app: "work-laptop", prefix: "abcdefgh", hash: "ff".repeat(32) });
    expect(await s.browserTokenByPrefix("zzzzzzzz")).toBeUndefined();
  });

  test("pairing round-trips, expired is still readable, delete removes", async () => {
    const s = await make();
    await s.putPairing(pairing);
    expect(await s.getPairing("ABCD-1234")).toEqual(pairing);
    const approved: BrowserPairing = { ...pairing, approvedBinding: "work-laptop" };
    await s.putPairing(approved);
    expect(await s.getPairing("ABCD-1234")).toEqual(approved);
    await s.deletePairing("ABCD-1234");
    expect(await s.getPairing("ABCD-1234")).toBeUndefined();
  });

  test("agent token lookup by prefix, gone after revoke", async () => {
    const s = await make();
    const rec: AgentTokenRecord = { provider: "claude", identity: "id1", prefix: "agp1", hash: "h", createdAt: "2026-11-04T00:00:00.000Z" };
    await s.addAgentToken(rec);
    await s.addAgentToken({ ...rec, identity: "id2", prefix: "agp2" });
    expect(await s.agentTokenByPrefix("agp1")).toEqual(rec);
    await s.revokeAgentTokens("id1");
    expect(await s.agentTokenByPrefix("agp1")).toBeUndefined();
    expect((await s.agentTokenByPrefix("agp2"))?.identity).toBe("id2");
  });

  test("a token with no provider comes back with none, and only a revoke with no provider removes it", async () => {
    const s = await make();
    await s.addAgentToken({ identity: "dyn", prefix: "agn1", hash: "h", createdAt: "2026-11-04T00:00:00.000Z" });
    const back = await s.agentTokenByPrefix("agn1");
    expect(back).toEqual({ identity: "dyn", prefix: "agn1", hash: "h", createdAt: "2026-11-04T00:00:00.000Z" });
    expect(back).not.toHaveProperty("provider");
    await s.revokeAgentTokens("dyn", "claude");
    expect(await s.agentTokenByPrefix("agn1")).toBeDefined();
    await s.revokeAgentTokens("dyn");
    expect(await s.agentTokenByPrefix("agn1")).toBeUndefined();
  });

  test("revokeUnscopedAgentTokens ends the tokens with no provider of that identity only", async () => {
    const s = await make();
    const base = { hash: "h", createdAt: "2026-11-04T00:00:00.000Z" };
    await s.addAgentToken({ ...base, identity: "dyn", prefix: "agu1" });
    await s.addAgentToken({ ...base, identity: "dyn", provider: "codex", prefix: "agu2" });
    await s.addAgentToken({ ...base, identity: "other", prefix: "agu3" });
    await s.revokeUnscopedAgentTokens("dyn");
    expect(await s.agentTokenByPrefix("agu1")).toBeUndefined();
    expect((await s.agentTokenByPrefix("agu2"))?.provider).toBe("codex");
    expect(await s.agentTokenByPrefix("agu3")).toBeDefined();
  });

  test("agent tokens are per (provider, identity): the same name under two providers stays apart", async () => {
    const s = await make();
    const base = { identity: "dyn", hash: "h", createdAt: "2026-11-04T00:00:00.000Z" };
    await s.addAgentToken({ ...base, provider: "codex", prefix: "agc1" });
    await s.addAgentToken({ ...base, provider: "kimi", prefix: "agk1" });
    expect((await s.agentTokenByPrefix("agc1"))?.provider).toBe("codex");
    expect((await s.agentTokenByPrefix("agk1"))?.provider).toBe("kimi");
    await s.revokeAgentTokens("dyn", "codex");
    expect(await s.agentTokenByPrefix("agc1")).toBeUndefined();
    expect((await s.agentTokenByPrefix("agk1"))?.identity).toBe("dyn");
    // No provider: every provider's token of the identity goes.
    await s.addAgentToken({ ...base, provider: "codex", prefix: "agc2" });
    await s.revokeAgentTokens("dyn");
    expect(await s.agentTokenByPrefix("agc2")).toBeUndefined();
    expect(await s.agentTokenByPrefix("agk1")).toBeUndefined();
  });
}
