import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatewayEntryText, isGatewayBaseUrl, isGatewayRoutedDir } from "../../src/identities/claude-gateway-entry.ts";
import { performSwap, readSwapEvents } from "../../src/identities/claude-swap.ts";
import { convergeClaudePoolStores, effectiveGrantPaths, poolStoreDirsFor, readEffectiveGrant } from "../../src/identities/oauth-refresh.ts";
import { claudeAdapter } from "../../src/identities/pool/claude-adapter.ts";
import { readProviderGrantCopy } from "../../src/identities/oauth-reconcile.ts";
import type { IdentitiesFile } from "../../src/identities/types.ts";

// All tokens are short synthetic strings built for this test only.
const GW = "aisg_SYNTHETIC_FIXTURE_gateway_token_0001";
const NOW_S = 1_800_000_000;
const dirs: string[] = [];
let root = "";
let registry = "";
let ledger = "";
let origSecrets: string | undefined;

const cred = (access: string, refresh: string, expiresAtS: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: expiresAtS * 1000, scopes: ["x"] } });
const claudeJson = (uuid: string) => JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: `${uuid}@example.com` }, theme: "dark" });
const read = async (p: string) => JSON.parse(await readFile(p, "utf8"));
const poolDir = () => join(root, "pool");

async function seed(name: string, access: string, refresh: string, exp: number) {
  const d = join(root, name);
  await mkdir(d, { recursive: true });
  await writeFile(join(d, ".credentials.json"), cred(access, refresh, exp));
  await writeFile(join(d, ".claude.json"), claudeJson(`uuid-${name}`));
}

async function writeRegistry() {
  const file: IdentitiesFile = {
    version: 1,
    identities: [
      { name: "a", label: "a", configDir: join(root, "a") },
      { name: "b", label: "b", configDir: join(root, "b") },
      { name: "pool", label: "pool", configDir: poolDir(), swapPool: { accounts: ["a", "b"], active: "a" } },
    ],
  };
  await writeFile(registry, JSON.stringify(file));
}

const routeThroughProxy = () => writeFile(join(poolDir(), "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47140/claude" }, model: "opus" }));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-gw-entry-"));
  dirs.push(root);
  registry = join(root, "identities.json");
  ledger = join(root, "ledger.jsonl");
  origSecrets = process.env.AIS_SECRETS_FILE;
  process.env.AIS_SECRETS_FILE = join(root, "secrets");
  await writeFile(join(root, "secrets"), `AIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN=${GW}\n`, { mode: 0o600 });
  await seed("a", "at-a1", "rt-a1", NOW_S + 1000);
  await seed("b", "at-b1", "rt-b1", NOW_S + 2000);
  await mkdir(poolDir(), { recursive: true });
  await writeFile(join(poolDir(), ".credentials.json"), cred("at-a1", "rt-a1", NOW_S + 1000));
  await writeFile(join(poolDir(), ".claude.json"), claudeJson("uuid-a"));
  await writeRegistry();
});
afterEach(async () => {
  if (origSecrets === undefined) delete process.env.AIS_SECRETS_FILE;
  else process.env.AIS_SECRETS_FILE = origSecrets;
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("gateway routing detection", () => {
  test("local proxy and cluster gateway origins are gateway base URLs; others are not", () => {
    expect(isGatewayBaseUrl("http://127.0.0.1:47140/claude")).toBe(true);
    expect(isGatewayBaseUrl("http://localhost:47140")).toBe(true);
    expect(isGatewayBaseUrl("http://127.0.0.1:9999/claude")).toBe(false);
    expect(isGatewayBaseUrl("https://api.example.com")).toBe(false);
    expect(isGatewayBaseUrl("https://gw.example.net/agents-claude", { remoteBase: "https://gw.example.net" })).toBe(true);
    expect(isGatewayBaseUrl("not a url")).toBe(false);
    expect(isGatewayBaseUrl(undefined)).toBe(false);
  });

  test("a pool folder is routed by its settings or by holding the gateway entry", async () => {
    expect(await isGatewayRoutedDir(poolDir())).toBe(false);
    await routeThroughProxy();
    expect(await isGatewayRoutedDir(poolDir())).toBe(true);
    await rm(join(poolDir(), "settings.json"));
    await writeFile(join(poolDir(), ".credentials.json"), gatewayEntryText(GW));
    expect(await isGatewayRoutedDir(poolDir())).toBe(true);
  });
});

describe("swap into a gateway-routed pool", () => {
  test("writes the gateway entry (0600, no refresh token) and never a member login", async () => {
    await routeThroughProxy();
    const r = await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect(r.to).toBe("b");
    const file = join(poolDir(), ".credentials.json");
    expect(await read(file)).toEqual({
      claudeAiOauth: { accessToken: GW, refreshToken: null, expiresAt: 4_102_444_800_000, scopes: ["user:inference", "user:profile", "user:voice"], subscriptionType: "max" },
    });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // member stores are untouched
    expect((await read(join(root, "b", ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-b1");
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-a1");
    // registry records the active member as usual
    expect((await read(registry)).identities.find((i: { name: string }) => i.name === "pool").swapPool.active).toBe("b");
  });

  test("a login found in the gateway folder is backed up, never written back to a member", async () => {
    await routeThroughProxy();
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-a2", "rt-a2", NOW_S + 5000)); // refreshed inside the pool
    const r = await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect(r.writeBack).not.toBe("written");
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-a1");
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe(GW);
    expect((await readdir(poolDir())).some((n) => /^\.credentials\.json\.pre-swap\..+\.bak$/.test(n))).toBe(true);
  });

  test("a pool that is not gateway-routed still gets the member's real login", async () => {
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-b1");
  });

  test("an already-correct entry with the same active member is a no-op", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    const again = await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect(again.noop).toBe(true);
  });

  const routeWithUsageProxy = () =>
    writeFile(join(poolDir(), "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47140/claude", HTTPS_PROXY: "http://proxy.example.test:47132", NO_PROXY: "127.0.0.1,localhost,::1" } }));

  test("with the usage proxy, the written entry keeps user:profile (limits stay visible)", async () => {
    await routeWithUsageProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.scopes).toEqual(["user:inference", "user:profile", "user:voice"]);
  });

  test("with the usage proxy, an entry that lost user:profile is repaired, not kept", async () => {
    await routeWithUsageProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    await writeFile(join(poolDir(), ".credentials.json"), gatewayEntryText(GW));
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.scopes).toEqual(["user:inference", "user:profile", "user:voice"]);
  });

  test("no gateway token in ~/.secrets: the swap refuses and leaves the pool alone", async () => {
    await routeThroughProxy();
    await writeFile(join(root, "secrets"), "OTHER=1\n");
    await expect(performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" })).rejects.toThrow(/AGENTS_CLAUDE_TOKEN/);
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-a1");
  });

  test("the token never lands in settings.json, the ledger or the swap result", async () => {
    await routeThroughProxy();
    const r = await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect(JSON.stringify(r)).not.toContain(GW);
    expect(await readFile(join(poolDir(), "settings.json"), "utf8")).not.toContain(GW);
    expect(JSON.stringify(await readSwapEvents(ledger))).not.toContain(GW);
    expect(await readFile(registry, "utf8")).not.toContain(GW);
  });
});

describe("heal restores the gateway entry after a /login", () => {
  const heal = async () => {
    const file = (await read(registry)) as IdentitiesFile;
    const pool = file.identities.find((i) => i.name === "pool")!;
    const members = file.identities.filter((i) => i.name === "a" || i.name === "b");
    return claudeAdapter.heal!(pool as never, members);
  };

  test("a real login of a known member is kept in a backup, not written to the member, then the entry is restored", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    // the user runs /login inside the identity and signs in as member b
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-b9", "rt-b9", NOW_S + 9000));
    await writeFile(join(poolDir(), ".claude.json"), claudeJson("uuid-b"));
    await writeFile(join(poolDir(), "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47140/claude" } }));
    const notes = await heal();
    expect(notes.join(" ")).toContain("restored");
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe(GW);
    expect((await read(join(root, "b", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-b1");
    expect((await readdir(poolDir())).some((n) => /^\.credentials\.json\.pre-swap\..+\.bak$/.test(n))).toBe(true);
    expect(JSON.stringify(notes)).not.toContain(GW);
  });

  test("a login that matches no member is kept in a 0600 backup, then the entry is restored", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-x1", "rt-x1", NOW_S + 7000));
    await writeFile(join(poolDir(), ".claude.json"), claudeJson("uuid-stranger"));
    const notes = await heal();
    expect(notes.join(" ")).toContain("backup");
    const all = (await readdir(poolDir())).filter((n) => n.endsWith(".bak"));
    const backups: string[] = [];
    for (const n of all) if (JSON.stringify(await read(join(poolDir(), n))).includes("rt-x1")) backups.push(n);
    expect(backups.length).toBe(1);
    expect((await stat(join(poolDir(), backups[0] as string))).mode & 0o777).toBe(0o600);
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe(GW);
    // neither member was overwritten with the stranger's login
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-a1");
    expect((await read(join(root, "b", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-b1");
  });

  test("a correct entry is left alone and reports nothing", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    expect(await heal()).toEqual([]);
  });

  test("apiKeyHelper is removed from a gateway pool's settings by swap and by heal; other settings stay", async () => {
    const f = join(poolDir(), "settings.json");
    const withHelper = () => writeFile(f, JSON.stringify({ apiKeyHelper: "/x/ais-gateway-key", env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47140/claude" }, model: "opus" }));
    await withHelper();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "b", reason: "manual" });
    expect(await read(f)).toEqual({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:47140/claude" }, model: "opus" });
    await withHelper();
    expect((await heal()).length).toBe(1);
    expect((await read(f)).apiKeyHelper).toBeUndefined();
    expect(await heal()).toEqual([]);
  });

  test("a pool that is not gateway-routed is not touched by the gateway heal", async () => {
    expect(await heal()).toEqual([]);
    expect((await read(join(poolDir(), ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-a1");
  });
});

describe("member credential convergence ignores a gateway pool folder", () => {
  test("the gateway entry is never converged into a member store and is not seen as a grant", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    const file = (await read(registry)) as IdentitiesFile;
    const a = file.identities.find((i) => i.name === "a")!;
    expect(await poolStoreDirsFor(a, registry)).toEqual([]);
    const out = await convergeClaudePoolStores(a, registry);
    expect(out.written).toEqual([]);
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-a1");
    expect(await readProviderGrantCopy("claude", poolDir())).toBeUndefined();
  });

  test("the gateway and the local proxy's direct mode read the member's own login, never the pool folder's copy", async () => {
    await routeThroughProxy();
    await performSwap({ registryPath: registry, ledgerPath: ledger, pool: "pool", target: "a", reason: "manual" });
    const file = (await read(registry)) as IdentitiesFile;
    const a = file.identities.find((i) => i.name === "a")!;
    const found = await readEffectiveGrant("claude", a, { claudeRegistryPath: registry });
    expect(found?.grant.access_token).toBe("at-a1");
    expect(found?.source).not.toContain(poolDir());
    const paths = await effectiveGrantPaths("claude", a, { claudeRegistryPath: registry });
    expect(paths.some((p) => p.startsWith(poolDir()))).toBe(false);
  });
});

describe("a gateway token that leaked into a member store (older build converged it)", () => {
  test("the member's refresh token survives as an expired grant that loses every freshest comparison, and is never written onward", async () => {
    // Damaged member store: gateway token + far-future expiry beside the member's real refresh token.
    await writeFile(join(root, "a", ".credentials.json"), cred(GW, "rt-a1", 4_102_444_800));
    const copy = await readProviderGrantCopy("claude", join(root, "a"));
    expect(copy?.grant.refresh_token).toBe("rt-a1");
    expect(copy?.grant.expires_at).toBe(0);
    // A pure entry (no refresh token) is still not a grant.
    await writeFile(join(root, "b", ".credentials.json"), gatewayEntryText(GW));
    expect(await readProviderGrantCopy("claude", join(root, "b"))).toBeUndefined();
    // Converging a real grant over the damaged store heals it; the gateway token is never copied out.
    await routeThroughProxy();
    const a = ((await read(registry)) as IdentitiesFile).identities.find((i) => i.name === "a")!;
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-a2", "rt-a1", NOW_S + 3000));
    await rm(join(poolDir(), "settings.json"));
    // Convergence is the gateway process's work: a host process never writes a gateway-managed login.
    const savedRole = process.env.AIS_GATEWAY_OWNER;
    process.env.AIS_GATEWAY_OWNER = "1";
    try { await convergeClaudePoolStores(a, registry); } finally { if (savedRole === undefined) delete process.env.AIS_GATEWAY_OWNER; else process.env.AIS_GATEWAY_OWNER = savedRole; }
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.accessToken).toBe("at-a2");
  });

  test("a hybrid pool folder (gateway token plus a refresh token) is rewritten to the pure entry by heal", async () => {
    await routeThroughProxy();
    await writeFile(join(poolDir(), ".credentials.json"), cred(GW, "rt-a1", 4_102_444_800));
    const file = (await read(registry)) as IdentitiesFile;
    const pool = file.identities.find((i) => i.name === "pool")!;
    await claudeAdapter.heal!(pool as never, file.identities.filter((i) => i.name === "a" || i.name === "b"));
    const o = (await read(join(poolDir(), ".credentials.json"))).claudeAiOauth;
    expect(o.accessToken).toBe(GW);
    expect(o.refreshToken).toBeNull();
  });
});

describe("the cluster gateway owns gateway-managed logins; nothing local touches them", () => {
  const heal = async () => {
    const file = (await read(registry)) as IdentitiesFile;
    const pool = file.identities.find((i) => i.name === "pool")!;
    return claudeAdapter.heal!(pool as never, file.identities.filter((i) => i.name === "a" || i.name === "b"));
  };
  const withRole = async (role: string | undefined, fn: () => Promise<void>) => {
    const saved = process.env.AIS_GATEWAY_OWNER;
    if (role === undefined) delete process.env.AIS_GATEWAY_OWNER;
    else process.env.AIS_GATEWAY_OWNER = role;
    try { await fn(); } finally { if (saved === undefined) delete process.env.AIS_GATEWAY_OWNER; else process.env.AIS_GATEWAY_OWNER = saved; }
  };
  const piSetup = async () => {
    const pi = join(root, "pi-a");
    await mkdir(pi, { recursive: true });
    await writeFile(join(root, "a", ".credentials.json"), cred(GW, "rt-new", 4_102_444_800)); // damaged member store
    await writeFile(join(pi, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "at-old", refresh: "rt-old", expires: 1_700_000_000_000 } }));
    await writeFile(join(root, "pi.json"), JSON.stringify({ version: 1, identities: [{ name: "a", label: "a", configDir: pi }] }));
    await routeThroughProxy();
    return pi;
  };
  const member = () => ({ name: "a", label: "a", configDir: join(root, "a") });

  test("pi reconcile does not touch either copy of a gateway-managed member", async () => {
    const { reconcileNativeProviderStores } = await import("../../src/identities/oauth-reconcile.ts");
    const pi = await piSetup();
    await withRole("0", async () => {
      await reconcileNativeProviderStores("claude", member(), { write: true, registryPaths: { pi: join(root, "pi.json"), claude: registry } });
    });
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-new");
    expect((await read(join(pi, "auth.json"))).anthropic.refresh).toBe("rt-old");
  });

  test("owner: a hybrid member store wins over a stale pi copy and its refresh token (not rt-old) is what is POSTed", async () => {
    await piSetup();
    const { refreshIdentityOAuthGrant, readEffectiveGrant: eff } = await import("../../src/identities/oauth-refresh.ts");
    const { PI_CONFIG } = await import("../../src/identities/tool-configs.ts");
    const saved = PI_CONFIG.identitiesJsonPath;
    (PI_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = join(root, "pi.json");
    const bodies: string[] = [];
    const fetchImpl = (async (_u: unknown, init: { body?: unknown }) => { bodies.push(String(init?.body)); return new Response(JSON.stringify({ access_token: "at-fresh", refresh_token: "rt-fresh", expires_in: 3600 }), { status: 200 }); }) as unknown as typeof fetch;
    try {
      await withRole("1", async () => {
        expect((await eff("claude", member(), { claudeRegistryPath: registry }))?.grant.refresh_token).toBe("rt-new");
        await refreshIdentityOAuthGrant("claude", member(), { force: true, claudeRegistryPath: registry, fetchImpl });
      });
    } finally {
      (PI_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = saved;
    }
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toContain("rt-new");
    expect(bodies[0]).not.toContain("rt-old");
    expect(bodies[0]).not.toContain(GW);
  });

  test("owner: pi that rotated after the damaged store was written wins; the member store is healed and no dead rt is POSTed", async () => {
    const pi = await piSetup();
    // pi holds a later, still valid rotation; the damaged file is older than that mint (expiry far in the future)
    await writeFile(join(pi, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "at-2", refresh: "rt-2", expires: 4_000_000_000_000 } }));
    const { refreshIdentityOAuthGrant } = await import("../../src/identities/oauth-refresh.ts");
    const { PI_CONFIG } = await import("../../src/identities/tool-configs.ts");
    const saved = PI_CONFIG.identitiesJsonPath;
    (PI_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = join(root, "pi.json");
    const bodies: string[] = [];
    const fetchImpl = (async (_u: unknown, init: { body?: unknown }) => { bodies.push(String(init?.body)); return new Response(JSON.stringify({ access_token: "at-3", refresh_token: "rt-3", expires_in: 3600 }), { status: 200 }); }) as unknown as typeof fetch;
    try {
      await withRole("1", async () => {
        await refreshIdentityOAuthGrant("claude", member(), { claudeRegistryPath: registry, fetchImpl });
        const healed = (await read(join(root, "a", ".credentials.json"))).claudeAiOauth;
        expect(healed.accessToken).toBe("at-2");
        expect(healed.refreshToken).toBe("rt-2");
        // The repair overwrote the store's refresh token: the old file is kept in a unique timestamped 0600 backup.
        const backups = (await readdir(join(root, "a"))).filter((f) => f.startsWith(".credentials.json.pre-heal.") && f.endsWith(".bak"));
        expect(backups).toHaveLength(1);
        expect((await stat(join(root, "a", backups[0] as string))).mode & 0o777).toBe(0o600);
        expect(await readFile(join(root, "a", backups[0] as string), "utf8")).toContain("rt-new");
        expect(bodies.length).toBe(0); // at-2 is valid: no POST
        await refreshIdentityOAuthGrant("claude", member(), { force: true, claudeRegistryPath: registry, fetchImpl });
      });
    } finally {
      (PI_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = saved;
    }
    expect(bodies.length).toBe(1);
    expect(bodies[0]).toContain("rt-2");
    expect(bodies[0]).not.toContain("rt-new");
  });

  test("owner: pi reconcile leaves a hybrid member store and a stale pi copy alone", async () => {
    const { reconcileNativeProviderStores } = await import("../../src/identities/oauth-reconcile.ts");
    const pi = await piSetup();
    await withRole("1", async () => {
      await reconcileNativeProviderStores("claude", member(), { write: true, registryPaths: { pi: join(root, "pi.json"), claude: registry } });
    });
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-new");
    expect((await read(join(pi, "auth.json"))).anthropic.refresh).toBe("rt-old");
  });

  test("the role is set in code by the gateway server, not by the environment of the pod", async () => {
    // Use a fresh copy of the module. An earlier test file in the same process may
    // have started the gateway server, which sets the module-level owner flag.
    // The query suffix gives a separate instance; a variable keeps tsc from resolving it.
    const freshModule = "../../src/identities/gateway-managed.ts?role-test";
    const m = (await import(freshModule)) as typeof import("../../src/identities/gateway-managed.ts");
    const savedOwner = process.env.AIS_GATEWAY_OWNER;
    const savedHost = process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.AIS_GATEWAY_OWNER;
    process.env.KUBERNETES_SERVICE_HOST = "kubernetes.default.svc";
    try {
      expect(m.isGatewayOwnerProcess()).toBe(false); // the console pod is not an owner
      m.markGatewayOwnerProcess();
      expect(m.isGatewayOwnerProcess()).toBe(true);
    } finally {
      if (savedHost === undefined) delete process.env.KUBERNETES_SERVICE_HOST; else process.env.KUBERNETES_SERVICE_HOST = savedHost;
      if (savedOwner === undefined) delete process.env.AIS_GATEWAY_OWNER; else process.env.AIS_GATEWAY_OWNER = savedOwner;
    }
  });

  test("heal twice keeps the first backup: a rotated gateway token never overwrites a live login's backup", async () => {
    await routeThroughProxy();
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-a2", "rt-a2-LIVE", NOW_S + 5000));
    await heal();
    await writeFile(join(root, "secrets"), "AIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN=aisg_SYNTHETIC_FIXTURE_gateway_token_0002\n", { mode: 0o600 });
    await heal();
    const baks = (await readdir(poolDir())).filter((n) => n.endsWith(".bak"));
    expect(baks.length).toBe(1);
    expect((await read(join(poolDir(), baks[0] as string))).claudeAiOauth.refreshToken).toBe("rt-a2-LIVE");
    // a second real login gets its own backup
    await writeFile(join(poolDir(), ".credentials.json"), cred("at-a3", "rt-a3-LIVE", NOW_S + 6000));
    await heal();
    expect((await readdir(poolDir())).filter((n) => n.endsWith(".bak")).length).toBe(2);
  });

  test("refresh and convergence are skipped locally, but run in the gateway's own process", async () => {
    await piSetup();
    let posts = 0;
    const fetchImpl = (async () => { posts++; return new Response(JSON.stringify({ access_token: "at-fresh", refresh_token: "rt-fresh", expires_in: 3600 }), { status: 200 }); }) as unknown as typeof fetch;
    const { refreshIdentityOAuthGrant } = await import("../../src/identities/oauth-refresh.ts");
    await withRole("0", async () => {
      const r = await refreshIdentityOAuthGrant("claude", member(), { force: true, claudeRegistryPath: registry, fetchImpl });
      expect(r.outcome).toBe("skipped-fresh");
      expect((await convergeClaudePoolStores(member(), registry)).written).toEqual([]);
    });
    expect(posts).toBe(0);
    await withRole("1", async () => {
      const r = await refreshIdentityOAuthGrant("claude", member(), { force: true, claudeRegistryPath: registry, fetchImpl });
      expect(r.outcome).not.toBe("skipped-fresh");
    });
    expect(posts).toBe(1);
  });

  test("every live claude identity is the gateway's, in a routed pool or not; an unknown name is not", async () => {
    const { isGatewayManagedHere } = await import("../../src/identities/gateway-managed.ts");
    await withRole("0", async () => {
      expect(await isGatewayManagedHere("claude", "a", registry)).toBe(true); // pool folder not routed
      await routeThroughProxy();
      expect(await isGatewayManagedHere("claude", "a", registry)).toBe(true);
      expect(await isGatewayManagedHere("claude", "unknown", registry)).toBe(false);
    });
  });

  test("heal of a hybrid pool backs it up, writes nothing to the member, and leaves the pure entry", async () => {
    await routeThroughProxy();
    await writeFile(join(poolDir(), ".credentials.json"), cred(GW, "rt-a2", 4_102_444_800));
    const file = (await read(registry)) as IdentitiesFile;
    const pool = file.identities.find((i) => i.name === "pool")!;
    await claudeAdapter.heal!(pool as never, file.identities.filter((i) => i.name === "a" || i.name === "b"));
    expect((await read(join(root, "a", ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-a1");
    const o = (await read(join(poolDir(), ".credentials.json"))).claudeAiOauth;
    expect(o.accessToken).toBe(GW);
    expect(o.refreshToken).toBeNull();
    expect((await readdir(poolDir())).some((n) => /^\.credentials\.json\.pre-swap\..+\.bak$/.test(n))).toBe(true);
  });
});
