import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authStatus } from "../../src/server/auth.ts";
import { createApp } from "../../src/server/app.ts";
import { LoginFlowManager } from "../../src/server/login-flows.ts";
import { memberDir } from "../../src/identities/gateway-members.ts";
import type { HomeFileMeta, HomeStoreClient } from "../../src/gateway/home-store.ts";
import type { GatewayRegistryDeps } from "../../src/server/gateway-registry.ts";
import type { GatewayRenewalLoginDto, GatewayRenewalView } from "../../src/server/gateway-renewal.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

/** The gateway's renewal row decides a claude or codex login; stale host copies must not say "expired". */

let root: string;
let saved: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-auth-renewal-"));
  saved = process.env.AIS_GATEWAY_MEMBERS_DIR;
  process.env.AIS_GATEWAY_MEMBERS_DIR = join(root, "members");
});
afterEach(async () => {
  if (saved === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  else process.env.AIS_GATEWAY_MEMBERS_DIR = saved;
  await rm(root, { recursive: true, force: true });
});

const claudeEntry = JSON.stringify({ claudeAiOauth: { accessToken: "aisg_SYNTHETIC_FIXTURE_key", scopes: [] } });
/** A login that expired in 1970, like the stale copies seen live. */
const staleClaude = JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-SYNTHETIC_FIXTURE", refreshToken: "", expiresAt: 1 } });

function cfg(): ToolConfig {
  return {
    toolName: "claude",
    realBinaryName: "claude",
    envVarName: "CLAUDE_CONFIG_DIR",
    globalMemoryProjection: "claude-append-file",
    identitiesJsonPath: join(root, "claude", "identities.json"),
    identitiesRootDir: join(root, "claude", "identities"),
  };
}

async function seed(folderFile: string, opts: { store?: string; aliases?: string[] } = {}): Promise<void> {
  const folder = join(root, "claude", "identities", "member-a");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, ".credentials.json"), folderFile);
  await writeFile(cfg().identitiesJsonPath, JSON.stringify({ version: 1, identities: [{ name: "member-a", label: "Member A", configDir: folder, ...(opts.aliases ? { aliases: opts.aliases } : {}) }] }));
  if (opts.store !== undefined) {
    const dir = memberDir("claude", "member-a");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".credentials.json"), opts.store);
  }
}

const row = (over: Partial<GatewayRenewalLoginDto> = {}): GatewayRenewalLoginDto => ({
  provider: "claude",
  identity: "member-a",
  lastRefreshAt: "2026-11-23T12:00:00Z",
  lastRefreshReplica: "gw-0",
  lastError: null,
  expiresAt: "2026-11-23T18:23:00Z",
  nextRefreshAt: "2026-11-23T17:00:00Z",
  revoked: false,
  ...over,
});
const view = (...logins: GatewayRenewalLoginDto[]): GatewayRenewalView => ({ state: "ok", logins });
const status = async (v: GatewayRenewalView | (() => Promise<GatewayRenewalView>), gatewayRegistry?: GatewayRegistryDeps) =>
  (await authStatus([cfg()], [], typeof v === "function" ? v : async () => v, gatewayRegistry)).entries[0]!;

function makeMemStore(seedRows: Record<string, { content: string; kind: HomeFileMeta["kind"]; account?: string | null }> = {}) {
  const rows = new Map<string, { content: Buffer; version: number; kind: HomeFileMeta["kind"]; account: string | null }>();
  let v = 1;
  for (const [path, r] of Object.entries(seedRows)) {
    rows.set(path, { content: Buffer.from(r.content), version: v++, kind: r.kind, account: r.account ?? null });
  }
  const store: Pick<HomeStoreClient, "list" | "get" | "put" | "close"> = {
    list: async () =>
      [...rows.entries()].map(([path, r]) => ({
        path,
        version: r.version,
        sha256: "",
        account: r.account,
        kind: r.kind,
        updatedAt: new Date().toISOString(),
        deleted: false,
      })),
    get: async (paths) =>
      paths.flatMap((path) => {
        const r = rows.get(path);
        return r
          ? [{ path, version: r.version, sha256: "", account: r.account, kind: r.kind, updatedAt: new Date().toISOString(), deleted: false, content: r.content }]
          : [];
      }),
    put: async (path, content, meta) => {
      const current = rows.get(path);
      if (meta.expectedVersion !== undefined) {
        const actual = current?.version ?? null;
        if (actual !== meta.expectedVersion) return { ok: false as const, version: actual ?? 0 };
      }
      const nextVersion = (current?.version ?? 0) + 1;
      rows.set(path, { content: Buffer.from(content), version: nextVersion, kind: meta.kind, account: meta.account });
      return { ok: true as const, version: nextVersion };
    },
    close: async () => {},
  };
  return { store, rows };
}

describe("auth status from the gateway renewal row", () => {
  test("a stale folder and member copy is ok when the gateway row is healthy", async () => {
    await seed(staleClaude, { store: staleClaude });
    const e = await status(view(row()));
    expect(e.state).toBe("ok");
    expect(e.expiresAt).toBe("2026-11-23T18:23:00Z");
    expect(e.detail).toContain("via gateway: renewed 2026-11-23T12:00:00Z");
    expect(e.detail).toContain("next renewal 2026-11-23T17:00:00Z");
  });

  test("a stale folder that holds the gateway entry is ok when the gateway row is healthy", async () => {
    await seed(claudeEntry);
    expect((await status(view(row()))).state).toBe("ok");
  });

  test("an alias in the registry matches the gateway row", async () => {
    await seed(staleClaude, { aliases: ["member-a-alias"] });
    const e = await status(view(row({ identity: "member-a-alias" })));
    expect(e.state).toBe("ok");
    expect(e.detail).toContain("via gateway");
  });

  test("a revoked row needs a re-login", async () => {
    await seed(staleClaude);
    const e = await status(view(row({ revoked: true })));
    expect(e.state).toBe("expired");
    expect(e.detail).toBe("refresh token revoked at the gateway: re-login required");
    expect(e.fixable).toEqual(["login"]);
  });

  test("a row with a renewal error warns with the short error", async () => {
    await seed(staleClaude);
    const long = "upstream said no ".repeat(30);
    const e = await status(view(row({ lastError: { at: "2026-11-23T12:30:00Z", code: "http_500", detail: long } })));
    expect(e.state).toBe("expiring");
    expect(e.detail).toContain("http_500");
    expect(e.detail!.length).toBeLessThan(220);
  });

  test("a row with no expiry and no refresh is missing, not ok", async () => {
    await seed(staleClaude);
    const e = await status(view(row({ expiresAt: null, lastRefreshAt: null, lastRefreshReplica: null, nextRefreshAt: null })));
    expect(e.state).toBe("missing");
    expect(e.detail).toBe("via gateway: no login yet: log in");
    expect(e.fixable).toEqual(["login"]);
  });

  test("a row with a refresh time but no expiry stays ok", async () => {
    await seed(staleClaude);
    expect((await status(view(row({ expiresAt: null })))).state).toBe("ok");
  });

  test("a revoked row with no login still reports expired", async () => {
    await seed(staleClaude);
    expect((await status(view(row({ expiresAt: null, lastRefreshAt: null, revoked: true })))).state).toBe("expired");
  });

  test("an identity with no row keeps the host probe", async () => {
    await seed(staleClaude);
    const e = await status(view(row({ identity: "someone-else" })));
    expect(e.state).toBe("expired");
    expect(e.detail).toContain("token expired");
  });

  test("an unreachable gateway admin never marks a gateway-entry folder expired", async () => {
    await seed(claudeEntry, { store: staleClaude });
    const e = await status({ state: "unavailable", logins: [], error: "gateway admin unreachable" });
    expect(e.state).toBe("unknown");
    expect(e.detail).toBe("gateway admin unreachable");
  });

  test("a thrown admin read behaves as unreachable", async () => {
    await seed(claudeEntry, { store: staleClaude });
    const e = await status(async () => {
      throw new Error("boom");
    });
    expect(e.state).toBe("unknown");
  });

  test("an unreachable admin keeps the host probe for a plain login folder", async () => {
    await seed(staleClaude);
    const e = await status({ state: "unavailable", logins: [], error: "gateway admin unreachable" });
    expect(e.state).toBe("expired");
  });

  test("no gateway configured keeps the host probe", async () => {
    await seed(staleClaude);
    const e = await status({ state: "unconfigured", logins: [] });
    expect(e.state).toBe("expired");
  });

  test("prefers live gateway renewal row.scopes over stale local pod disk memberDir copy", async () => {
    const staleDiskWithoutVoice = JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_stale_disk",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_stale_disk",
        expiresAt: 1,
        scopes: ["user:profile", "user:inference"],
      },
    });
    await seed(claudeEntry, { store: staleDiskWithoutVoice });
    const e = await status(view(row({ scopes: ["user:profile", "user:inference", "user:voice"] })));
    expect(e.state).toBe("ok");
    expect(e.grantedScopes).toEqual(["user:profile", "user:inference", "user:voice"]);
    expect(e.missingScopes).toBeUndefined();
    expect(e.needsReauthReason).toBeUndefined();
  });

  test("falls back to PostgreSQL gateway store (ignoring stale local disk) when row.scopes is absent and gateway mode is active", async () => {
    const staleDiskWithoutVoice = JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_stale_disk2",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_stale_disk2",
        expiresAt: 1,
        scopes: ["user:profile", "user:inference"],
      },
    });
    await seed(claudeEntry, { store: staleDiskWithoutVoice });
    const mem = makeMemStore({
      ".ais/gateway-members/claude/member-a/.credentials.json": {
        kind: "login",
        account: "claude/member-a",
        content: JSON.stringify({
          claudeAiOauth: {
            accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_pg_live",
            refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_pg_live",
            expiresAt: Date.now() + 3_600_000,
            scopes: ["user:profile", "user:inference", "user:voice"],
          },
        }),
      },
    });
    const e = await status(view(row()), { store: mem.store });
    expect(e.state).toBe("ok");
    expect(e.grantedScopes).toEqual(["user:profile", "user:inference", "user:voice"]);
    expect(e.missingScopes).toBeUndefined();
    expect(e.needsReauthReason).toBeUndefined();
  });

  test("never falls back to stale local pod disk when gateway mode is active and store has no claude credentials row", async () => {
    const staleDiskWithoutVoice = JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_stale_disk3",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_stale_disk3",
        expiresAt: 1,
        scopes: ["user:profile", "user:inference"],
      },
    });
    await seed(claudeEntry, { store: staleDiskWithoutVoice });
    const mem = makeMemStore();
    const e = await status(view(row()), { store: mem.store });
    expect(e.state).toBe("ok");
    expect(e.grantedScopes).toBeUndefined();
    expect(e.missingScopes).toBeUndefined();
    expect(e.needsReauthReason).toBeUndefined();
  });

  test("full round-trip: Claude PKCE login -> gatewayAdoptLoginContent -> non-HA GET /api/auth ignores stale disk and returns user:voice with no token leaks", async () => {
    const staleDiskWithoutVoice = JSON.stringify({
      claudeAiOauth: {
        accessToken: "sk-ant-oat01-SYNTHETIC_FIXTURE_roundtrip_stale",
        refreshToken: "sk-ant-ort01-SYNTHETIC_FIXTURE_roundtrip_stale",
        expiresAt: 1,
        scopes: ["user:profile", "user:inference"],
      },
    });
    await seed(claudeEntry, { store: staleDiskWithoutVoice });

    const newAccessToken = "sk-ant-oat01-SYNTHETIC_FIXTURE_roundtrip_live_secret";
    const newRefreshToken = "sk-ant-ort01-SYNTHETIC_FIXTURE_roundtrip_refresh_secret";
    const folder = join(root, "claude", "identities", "member-a");
    const mem = makeMemStore({
      ".claude/identities.json": {
        kind: "registry",
        content: JSON.stringify({
          version: 1,
          identities: [{ name: "member-a", label: "Member A", configDir: folder }],
        }),
      },
    });

    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      const mgr = new LoginFlowManager({
        gatewayStore: { store: mem.store },
        now: () => 1_789_200_000_000,
        resolveBin: () => undefined,
        ensureDir: async () => {
          throw new Error("should not create directory in gateway mode");
        },
        oauthFetch: (async () =>
          Response.json({
            access_token: newAccessToken,
            refresh_token: newRefreshToken,
            expires_in: 28800,
            scope: "user:profile user:inference user:voice",
            account: { uuid: "acct-SYNTHETIC_FIXTURE_RT", email_address: "roundtrip@example.com" },
          })) as unknown as typeof fetch,
      });

      const flow = await mgr.start("claude", "member-a");
      const state = new URL(flow.authUrl!).searchParams.get("state")!;
      const done = await mgr.submit(flow.flowId, `code-SYNTHETIC_FIXTURE_RT#${state}`);
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }

    // Now simulate non-HA console GET /api/auth with gatewayRegistry: { store } while stale local memberDir still lacks user:voice,
    // and gateway renewal row does NOT yet carry scopes (tests PostgreSQL store read) AND when it does carry scopes.
    const app = createApp({
      token: "t-SYNTHETIC_FIXTURE",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      authConfigs: [cfg()],
      gatewayRegistry: { store: mem.store },
      gatewayRenewal: async () => view(row()),
      subqAuthEntries: async () => [],
      bedrockAuthEntries: async () => [],
      grokbuildAuthEntries: async () => [],
    });

    const res = await app.request("/api/auth", { headers: { Host: "127.0.0.1:47129" } });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain(newAccessToken);
    expect(raw).not.toContain(newRefreshToken);
    expect(raw).not.toContain("SYNTHETIC_FIXTURE_roundtrip_stale");
    const body = JSON.parse(raw) as {
      entries: Array<{
        toolName: string;
        identity: string;
        state: string;
        grantedScopes?: string[];
        missingScopes?: string[];
        needsReauthReason?: string;
      }>;
    };
    const entry = body.entries.find((e) => e.toolName === "claude" && e.identity === "member-a");
    expect(entry).toBeDefined();
    expect(entry?.state).toBe("ok");
    expect(entry?.grantedScopes).toEqual(["user:profile", "user:inference", "user:voice"]);
    expect(entry?.missingScopes).toBeUndefined();
    expect(entry?.needsReauthReason).toBeUndefined();
  });
});
