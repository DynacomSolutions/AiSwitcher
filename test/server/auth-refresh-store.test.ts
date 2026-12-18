import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordOwned } from "../../src/identities/gateway-owned.ts";
import type { Identity } from "../../src/identities/types.ts";
import { AuthRefreshScheduler, storeOwnershipFromEnv, type StoreOwnership } from "../../src/server/auth-refresh.ts";
import { gatewayOwnership, type GatewayRenewalView } from "../../src/server/gateway-renewal.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function scheduler(owned: StoreOwnership): Promise<{ s: AuthRefreshScheduler; calls: string[] }> {
  const stateHome = await mkdtemp(join(tmpdir(), "ais-refresh-store-"));
  dirs.push(stateHome);
  const calls: string[] = [];
  const refresher = (tool: string) => async (identity: Identity) => {
    calls.push(`${tool}/${identity.name}`);
    return "refreshed";
  };
  const ids: Identity[] = [
    { name: "owned", label: "owned", configDir: "/tmp/ais-owned" },
    { name: "local", label: "local", configDir: "/tmp/ais-local" },
  ];
  const s = new AuthRefreshScheduler(0, { claude: refresher("claude"), kimi: refresher("kimi"), zai: refresher("zai") }, async () => ids, stateHome, 24, async () => undefined, owned);
  return { s, calls };
}

test("the console never refreshes a login the gateway's credential store owns, not even a manual run", async () => {
  const { s, calls } = await scheduler(async () => new Set(["claude/owned", "kimi/owned"]));
  await s.tick();
  expect(await s.refreshNow("claude", "owned")).toBe(true);
  expect(calls.sort()).toEqual(["claude/local", "kimi/local", "zai/local", "zai/owned"]);
  expect(s.status().find((e) => e.tool === "claude" && e.identity === "owned")?.lastDetail).toBe("renewed by the gateway (credential store)");
});

test("an unreachable store stands down for every gateway-refreshed tool (fail closed); zai is untouched", async () => {
  const { s, calls } = await scheduler(async () => undefined);
  await s.tick();
  expect(calls.sort()).toEqual(["zai/local", "zai/owned"]);
});

const login = (provider: string, identity: string) => ({ provider, identity, lastRefreshAt: null, lastRefreshReplica: null, lastError: null, expiresAt: null, nextRefreshAt: null, revoked: false });

test("ownership is the gateway's own renewal list: a login that only has store rows is still renewed by the console", async () => {
  // claude/local has a (stale) row in the credential store, but the gateway does not list it.
  const view: GatewayRenewalView = { state: "ok", logins: [login("claude", "owned"), login("kimi", "owned")] };
  const { s, calls } = await scheduler(gatewayOwnership(async () => view));
  await s.tick();
  expect(calls.sort()).toEqual(["claude/local", "kimi/local", "zai/local", "zai/owned"]);
});

test("an unreadable renewal list stands down for every gateway-refreshed tool, and a later good read is used", async () => {
  let view: GatewayRenewalView = { state: "unavailable", logins: [], error: "gateway admin unreachable" };
  let t = 0;
  const owned = gatewayOwnership(async () => view, 60_000, () => t);
  expect(await owned()).toBeUndefined();
  t += 1_000;
  view = { state: "ok", logins: [login("claude", "owned")] };
  expect(await owned()).toBeUndefined(); // a failed read is not retried for 15 s
  t += 20_000;
  expect([...(await owned())!]).toEqual(["claude/owned"]);
  view = { state: "ok", logins: [] };
  t += 30_000;
  expect([...(await owned())!]).toEqual(["claude/owned"]); // cached for 60 s
  t += 60_000;
  expect((await owned())!.size).toBe(0);
  const unconfigured = gatewayOwnership(async () => ({ state: "unconfigured", logins: [] }));
  expect(await unconfigured()).toBeUndefined();
  const throwing = gatewayOwnership(async () => Promise.reject(new Error("boom")));
  expect(await throwing()).toBeUndefined();
});

test("storeOwnershipFromEnv stands down via HTTP admin config even when AIS_GATEWAY_STORE_DATABASE_URL is unset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ais-store-env-"));
  dirs.push(dir);
  const secretsPath = join(dir, ".secrets");
  await writeFile(secretsPath, "AIS_GATEWAY_ADMIN_URL=http://gateway.invalid:47131\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_admin_token_1234567890\n");

  // With admin URL + token in secrets and no DB URL, storeOwnershipFromEnv queries /logins/renewal.
  const okOwned = storeOwnershipFromEnv({
    env: {},
    secretsPath,
    loadRenewal: async () => ({ state: "ok", logins: [login("codex", "alpha")] }),
  });
  expect([...(await okOwned())!]).toEqual(["codex/alpha"]);

  // When gateway admin is unreachable, it fails closed (undefined) instead of returning an empty Set.
  const downOwned = storeOwnershipFromEnv({
    env: {},
    secretsPath,
    loadRenewal: async () => ({ state: "unavailable", logins: [], error: "gateway admin unreachable" }),
  });
  expect(await downOwned()).toBeUndefined();

  // With AIS_GATEWAY_STORE_KEY alone (no DB URL), it also queries gateway ownership and fails closed when unreachable.
  const keyOnlyOwned = storeOwnershipFromEnv({
    env: { AIS_GATEWAY_STORE_KEY: "SYNTHETIC_FIXTURE_store_key" },
    secretsPath: join(dir, "missing-secrets"),
    loadRenewal: async () => ({ state: "unconfigured", logins: [] }),
  });
  expect(await keyOnlyOwned()).toBeUndefined();

  // With no gateway config at all, it returns an empty Set (plain standalone host).
  const standalone = storeOwnershipFromEnv({
    env: {},
    secretsPath: join(dir, "missing-secrets"),
  });
  expect((await standalone())!.size).toBe(0);
});

test("AuthRefreshScheduler stands down for sticky-owned or gateway-routed Codex identities even when storeOwned is empty", async () => {
  const stateHome = await mkdtemp(join(tmpdir(), "ais-refresh-sticky-"));
  dirs.push(stateHome);
  const savedOwner = process.env.AIS_GATEWAY_OWNER;
  const savedOwned = process.env.AIS_GATEWAY_OWNED;
  process.env.AIS_GATEWAY_OWNER = "0";
  process.env.AIS_GATEWAY_OWNED = join(stateHome, "gateway-owned.json");
  try {
    await recordOwned(["codex/sticky"], "2026-12-18T00:00:00.000Z", join(stateHome, "gateway-owned.json"));
    const routedDir = join(stateHome, "routed");
    const localDir = join(stateHome, "local");
    await mkdir(routedDir, { recursive: true });
    await mkdir(localDir, { recursive: true });
    await writeFile(join(routedDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "aisg_SYNTHETIC_FIXTURE_codex" }));
    await writeFile(join(localDir, "auth.json"), JSON.stringify({ tokens: { access_token: "SYNTHETIC_FIXTURE-a", refresh_token: "SYNTHETIC_FIXTURE-r" } }));

    const calls: string[] = [];
    const ids: Identity[] = [
      { name: "sticky", label: "sticky", configDir: join(stateHome, "sticky-dir") },
      { name: "routed", label: "routed", configDir: routedDir },
      { name: "local", label: "local", configDir: localDir },
    ];
    const s = new AuthRefreshScheduler(
      0,
      { codex: async (id) => { calls.push(id.name); return "refreshed"; } },
      async () => ids,
      stateHome,
      24,
      async () => undefined,
      async () => new Set(),
    );
    await s.tick();
    expect(calls).toEqual(["local"]);
    expect(s.status().find((e) => e.identity === "sticky")?.lastDetail).toContain("gateway");
    expect(s.status().find((e) => e.identity === "routed")?.lastDetail).toContain("gateway");
  } finally {
    if (savedOwner === undefined) delete process.env.AIS_GATEWAY_OWNER;
    else process.env.AIS_GATEWAY_OWNER = savedOwner;
    if (savedOwned === undefined) delete process.env.AIS_GATEWAY_OWNED;
    else process.env.AIS_GATEWAY_OWNED = savedOwned;
  }
});
