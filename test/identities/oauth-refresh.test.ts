import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTHROPIC_TOKEN_URL,
  CLAUDE_EXPIRY_WINDOW_HOURS,
  CLAUDE_OAUTH_SCOPES,
  CLAUDE_VOICE_SCOPE,
  DEFAULT_EXPIRY_WINDOW_HOURS,
  OPENAI_CODEX_CLIENT_ID,
  OPENAI_CODEX_TOKEN_URL,
  OAuthRefreshError,
  grantFromTokenResponse,
  missingClaudeScopes,
  postRefreshTokenGrant,
  refreshIdentityOAuthGrant,
  shouldAttemptOAuthRefresh,
} from "../../src/identities/oauth-refresh.ts";
import { oauthRefreshLockPath, withOauthRefreshLock } from "../../src/identities/claude-swap-lock.ts";
import { grantFingerprint } from "../../src/identities/oauth-reconcile.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, PI_CONFIG } from "../../src/identities/tool-configs.ts";
import type { Identity, ToolConfig } from "../../src/identities/types.ts";

// The refreshers resolve every registry by same-named identity, so the
// tests build real temp registries and repoint each tool's
// identitiesJsonPath for the duration of every test. The real ~/.claude,
// ~/.codex, ~/.grok, ~/.kimi-code and ~/.pi registries are never touched;
// afterEach restores the original paths. All fixture token values are
// short synthetic strings (<12 chars) and any JWT is built at runtime —
// no credential-shaped literal ever appears in this file.
const tempDirs: string[] = [];
const savedPaths: Record<string, string> = {};

let dirs: Record<"claude" | "codex" | "grok" | "kimi" | "pi", string> = {} as never;

const ACME = "acme";

const CLAUDE_FILE = () => join(dirs.claude, ".credentials.json");
const CODEX_FILE = () => join(dirs.codex, "auth.json");
const GROK_FILE = () => join(dirs.grok, "auth.json");
const KIMI_FILE = () => join(dirs.kimi, "credentials", "kimi-code.json");
const PI_AUTH = () => join(dirs.pi, "auth.json");

/**
 * The gateway manages every live claude login, so a host process never refreshes one. These tests exercise the refresh
 * machinery itself, which only the gateway (the owner process) runs.
 */
const ownerRole = {
  saved: undefined as string | undefined,
  on(): void {
    this.saved = process.env.AIS_GATEWAY_OWNER;
    process.env.AIS_GATEWAY_OWNER = "1";
  },
  off(): void {
    if (this.saved === undefined) delete process.env.AIS_GATEWAY_OWNER;
    else process.env.AIS_GATEWAY_OWNER = this.saved;
  },
};

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "ais-oauth-refresh-"));
  tempDirs.push(root);
  dirs = {
    claude: join(root, "claude-identities", ACME),
    codex: join(root, "codex-identities", ACME),
    grok: join(root, "grok-identities", ACME),
    kimi: join(root, "kimi-identities", ACME),
    pi: join(root, "pi-identities", ACME),
  };
  for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
  for (const [tool, path] of [
    ["claude", CLAUDE_CONFIG],
    ["codex", CODEX_CONFIG],
    ["grok", GROK_CONFIG],
    ["kimi", KIMI_CONFIG],
    ["pi", PI_CONFIG],
  ] as const) {
    savedPaths[tool] = path.identitiesJsonPath;
    (path as { identitiesJsonPath: string }).identitiesJsonPath = join(root, `${tool}-identities.json`);
    await writeFile(
      path.identitiesJsonPath,
      JSON.stringify({ version: 1, identities: [{ name: ACME, label: "Acme", configDir: dirs[tool] }] }),
    );
  }
});

afterEach(async () => {
  for (const [tool, path] of [
    ["claude", CLAUDE_CONFIG],
    ["codex", CODEX_CONFIG],
    ["grok", GROK_CONFIG],
    ["kimi", KIMI_CONFIG],
    ["pi", PI_CONFIG],
  ] as const) {
    if (savedPaths[tool]) (path as { identitiesJsonPath: string }).identitiesJsonPath = savedPaths[tool];
  }
  const roots = tempDirs.splice(0);
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A runtime-built JWT-looking token (never a literal in this file): the
 * codex/xai readers decode iat/exp claims from it. */
function fakeJwt(claims: { iat?: number; exp?: number }): string {
  const enc = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(claims)}.syn`;
}

async function json(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2));
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

const NOW = 1_789_200_000; // fixed epoch seconds; fixtures pin times around it

function identityIn(dir: string): Identity {
  return { name: ACME, label: "Acme", configDir: dir };
}

interface RecordedRequest {
  url: string;
  init: RequestInit;
}

/** A fetch stub that answers OIDC discovery then a token exchange, and
 * records every call for request-shape assertions. */
function stubFetch(responseBodies: unknown[], statusCodes: number[] = []): {
  calls: RecordedRequest[];
  fetchImpl: typeof fetch;
} {
  const calls: RecordedRequest[] = [];
  let index = 0;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    const status = statusCodes[index] ?? 200;
    const body = responseBodies[Math.min(index, responseBodies.length - 1)];
    index += 1;
    return new Response(body === undefined ? "{}" : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function tokenResponse(overrides: Record<string, unknown> = {}): unknown {
  return {
    access_token: fakeJwt({ iat: NOW, exp: NOW + 3600 }),
    expires_in: 3600,
    ...overrides,
  };
}

/* ----------------------------- pure pieces ----------------------------- */

describe("grantFromTokenResponse", () => {
  test("mints now, honours expires_in, and adopts a rotated refresh token", () => {
    const grant = grantFromTokenResponse(
      { access_token: "old", refresh_token: "rt-old-1" },
      { access_token: fakeJwt({ exp: NOW + 60 }), refresh_token: "rt-new-1", expires_in: 1800 },
      NOW,
    );
    expect(grant.access_token).toContain("syn");
    expect(grant.refresh_token).toBe("rt-new-1");
    expect(grant.expires_at).toBe(NOW + 1800);
    expect(grant.minted_at).toBe(NOW);
  });

  test("keeps the previous refresh token when the provider did not rotate", () => {
    const grant = grantFromTokenResponse(
      { access_token: "old", refresh_token: "rt-keep-1" },
      { access_token: fakeJwt({ exp: NOW + 60 }) },
      NOW,
    );
    expect(grant.refresh_token).toBe("rt-keep-1");
    // No expires_in: the access token's JWT exp is the fallback.
    expect(grant.expires_at).toBe(NOW + 60);
  });

  test("rejects a response without an access token", () => {
    expect(() => grantFromTokenResponse({ access_token: "old" }, {}, NOW)).toThrow(OAuthRefreshError);
  });

  test("preserves previous.scopes when response.scope is omitted or empty", () => {
    const kept = grantFromTokenResponse(
      { access_token: "old", refresh_token: "rt-1", scopes: ["user:profile", "user:inference", "user:voice"] },
      { access_token: fakeJwt({ exp: NOW + 3600 }), expires_in: 3600 },
      NOW,
    );
    expect(kept.scopes).toEqual(["user:profile", "user:inference", "user:voice"]);

    const keptEmpty = grantFromTokenResponse(
      { access_token: "old", refresh_token: "rt-1", scopes: ["user:profile", "user:voice"] },
      { access_token: fakeJwt({ exp: NOW + 3600 }), scope: "   " },
      NOW,
    );
    expect(keptEmpty.scopes).toEqual(["user:profile", "user:voice"]);

    const replaced = grantFromTokenResponse(
      { access_token: "old", refresh_token: "rt-1", scopes: ["user:profile"] },
      { access_token: fakeJwt({ exp: NOW + 3600 }), scope: "user:profile user:inference user:voice" },
      NOW,
    );
    expect(replaced.scopes).toEqual(["user:profile", "user:inference", "user:voice"]);
  });
});

describe("missingClaudeScopes", () => {
  test("treats undefined or empty scopes as missing user:voice", () => {
    expect(missingClaudeScopes(undefined)).toEqual([CLAUDE_VOICE_SCOPE]);
    expect(missingClaudeScopes([])).toEqual([CLAUDE_VOICE_SCOPE]);
  });

  test("reports missing user:voice and core scopes accurately", () => {
    expect(missingClaudeScopes(["user:profile", "user:inference"])).toEqual([CLAUDE_VOICE_SCOPE]);
    expect(missingClaudeScopes(["user:profile"])).toEqual(["user:inference", CLAUDE_VOICE_SCOPE]);
    expect(missingClaudeScopes(CLAUDE_OAUTH_SCOPES)).toEqual([]);
  });
});

describe("shouldAttemptOAuthRefresh (scheduler cadence)", () => {
  test("refreshes when the access token is inside the expiry window", () => {
    const decision = shouldAttemptOAuthRefresh(
      { access_token: "x", expires_at: NOW + 3600 },
      { expiryWindowHours: 24, lastSuccessAt: new Date((NOW - 60) * 1000).toISOString(), nowSeconds: NOW },
    );
    expect(decision.attempt).toBe(true);
    expect(decision.reason).toContain("expires in 1.0h");
  });

  test("refreshes an already-expired token regardless of recency", () => {
    const decision = shouldAttemptOAuthRefresh(
      { access_token: "x", expires_at: NOW - 7200 },
      { expiryWindowHours: 24, lastSuccessAt: new Date((NOW - 60) * 1000).toISOString(), nowSeconds: NOW },
    );
    expect(decision.attempt).toBe(true);
    expect(decision.reason).toContain("expired 2.0h ago");
  });

  test("skips a fresh token refreshed recently", () => {
    const decision = shouldAttemptOAuthRefresh(
      { access_token: "x", expires_at: NOW + 10 * 86_400 },
      { expiryWindowHours: 24, lastSuccessAt: new Date((NOW - 3 * 3600) * 1000).toISOString(), nowSeconds: NOW },
    );
    expect(decision.attempt).toBe(false);
  });

  test("the daily keep-alive floor refreshes a fresh token last refreshed over 24h ago", () => {
    const decision = shouldAttemptOAuthRefresh(
      { access_token: "x", expires_at: NOW + 10 * 86_400 },
      { expiryWindowHours: 24, lastSuccessAt: new Date((NOW - 30 * 3600) * 1000).toISOString(), nowSeconds: NOW },
    );
    expect(decision.attempt).toBe(true);
    expect(decision.reason).toContain("daily keep-alive");
  });

  test("a token with no known expiry is refreshed by the daily floor alone", () => {
    expect(
      shouldAttemptOAuthRefresh({ access_token: "x" }, { lastSuccessAt: null, nowSeconds: NOW }).attempt,
    ).toBe(true);
  });

  test("force overrides every skip", () => {
    const decision = shouldAttemptOAuthRefresh(
      { access_token: "x", expires_at: NOW + 10 * 86_400 },
      { force: true, lastSuccessAt: new Date((NOW - 60) * 1000).toISOString(), nowSeconds: NOW },
    );
    expect(decision.attempt).toBe(true);
    expect(decision.reason).toContain("manual");
  });

  test("default window is 24 hours", () => {
    expect(DEFAULT_EXPIRY_WINDOW_HOURS).toBe(24);
  });

  describe("claude (~8h access token)", () => {
    const recent = new Date((NOW - 60) * 1000).toISOString();
    const claude = (secondsLeft: number, lastSuccessAt: string | null = recent) =>
      shouldAttemptOAuthRefresh(
        { access_token: "x", expires_at: NOW + secondsLeft },
        { tool: "claude", expiryWindowHours: 24, lastSuccessAt, nowSeconds: NOW },
      );

    test("window is one hour", () => {
      expect(CLAUDE_EXPIRY_WINDOW_HOURS).toBe(1);
    });

    test("7h left is not refreshed, even with the default 24h window", () => {
      expect(claude(7 * 3600).attempt).toBe(false);
    });

    test("30 minutes left is refreshed", () => {
      expect(claude(1800).attempt).toBe(true);
    });

    test("an expired token is refreshed", () => {
      expect(claude(-7200).attempt).toBe(true);
    });

    test("no daily keep-alive while the token is still valid", () => {
      expect(claude(7 * 3600, null).attempt).toBe(false);
      expect(claude(7 * 3600, new Date((NOW - 30 * 3600) * 1000).toISOString()).attempt).toBe(false);
    });

    test("grok and kimi use short windows and no daily keep-alive", () => {
      const at = (tool: "grok" | "kimi", secondsLeft: number, lastSuccessAt: string | null = null) =>
        shouldAttemptOAuthRefresh({ access_token: "x", expires_at: NOW + secondsLeft }, { tool, expiryWindowHours: 24, lastSuccessAt, nowSeconds: NOW }).attempt;
      expect(at("grok", 5.9 * 3600)).toBe(false);
      expect(at("grok", 5.9 * 3600, new Date((NOW - 30 * 3600) * 1000).toISOString())).toBe(false);
      expect(at("grok", 1800)).toBe(true);
    });

    test("kimi is keep-alive only: no expiry window", () => {
      const recent = new Date((NOW - 3600) * 1000).toISOString();
      const old = new Date((NOW - 30 * 3600) * 1000).toISOString();
      const kimi = (secondsLeft: number, lastSuccessAt: string | null) =>
        shouldAttemptOAuthRefresh({ access_token: "x", expires_at: NOW + secondsLeft }, { tool: "kimi", expiryWindowHours: 24, lastSuccessAt, nowSeconds: NOW });
      expect(kimi(60, recent).attempt).toBe(false);
      expect(kimi(-600, recent).attempt).toBe(false);
      expect(kimi(60, old).attempt).toBe(true);
      expect(kimi(60, old).reason).toContain("daily keep-alive");
      // An expiry-based safety net, bounded: expired with a success 3h ago refreshes; with one 1h ago it does not.
      const threeHours = new Date((NOW - 3 * 3600) * 1000).toISOString();
      expect(kimi(-600, threeHours).attempt).toBe(true);
      expect(kimi(-600, threeHours).reason).toContain("expired");
      expect(kimi(60, threeHours).attempt).toBe(false); // not expired: only the daily keep-alive applies
      // A grant 5 days from expiry refreshes once 24h have passed.
      expect(kimi(5 * 86_400, old).attempt).toBe(true);
      expect(kimi(5 * 86_400, recent).attempt).toBe(false);
      expect(shouldAttemptOAuthRefresh({ access_token: "x", expires_at: NOW + 60 }, { tool: "kimi", force: true, lastSuccessAt: recent, nowSeconds: NOW }).attempt).toBe(true);
    });

    test("codex keeps the 24h window and the daily keep-alive", () => {
      const grant = { access_token: "x", expires_at: NOW + 7 * 3600 };
      expect(shouldAttemptOAuthRefresh(grant, { tool: "codex", expiryWindowHours: 24, lastSuccessAt: null, nowSeconds: NOW }).attempt).toBe(true);
      expect(
        shouldAttemptOAuthRefresh(
          { access_token: "x", expires_at: NOW + 10 * 86_400 },
          { tool: "codex", lastSuccessAt: new Date((NOW - 30 * 3600) * 1000).toISOString(), nowSeconds: NOW },
        ).reason,
      ).toContain("daily keep-alive");
    });
  });
});

describe("postRefreshTokenGrant", () => {
  test("sends the RFC 6749 refresh grant as a form POST", async () => {
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    const response = await postRefreshTokenGrant(OPENAI_CODEX_TOKEN_URL, { client_id: OPENAI_CODEX_CLIENT_ID, grant_type: "refresh_token", refresh_token: "rt-syn-1" }, { fetchImpl });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(OPENAI_CODEX_TOKEN_URL);
    expect(calls[0]!.init.method).toBe("POST");
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-syn-1");
    expect(body.get("client_id")).toBe(OPENAI_CODEX_CLIENT_ID);
    expect(response.access_token).toBeDefined();
  });

  test("a 400 invalid_grant is classified revoked", async () => {
    const { fetchImpl } = stubFetch([{ error: "invalid_grant" }], [400]);
    try {
      await postRefreshTokenGrant(OPENAI_CODEX_TOKEN_URL, { refresh_token: "rt-dead-1" }, { fetchImpl });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).revoked).toBe(true);
    }
  });

  test("the object error shape { error: { code } } yields the OAuth code, string shape too", async () => {
    for (const [wire, expected] of [[{ error: { code: "refresh_token_expired", message: "x" } }, "refresh_token_expired"], [{ error: "invalid_grant" }, "invalid_grant"], [{ error: { message: "no code" } }, undefined]] as const) {
      const { fetchImpl } = stubFetch([wire], [400]);
      const err = (await postRefreshTokenGrant(OPENAI_CODEX_TOKEN_URL, { refresh_token: "rt-dead-1" }, { fetchImpl }).catch((e: unknown) => e)) as OAuthRefreshError;
      expect(err.oauthCode).toBe(expected);
    }
  });

  test("revoked stays true for invalid_client in the string shape, but the object shape marks only the dead codes", async () => {
    const cases: Array<[unknown, boolean]> = [
      [{ error: "invalid_client" }, true], // AIS's own refresher keeps its old behaviour
      [{ error: { code: "invalid_client" } }, false],
      [{ error: { code: "refresh_token_reused" } }, true],
      [{ error: { code: "invalid_grant" } }, true],
    ];
    for (const [wire, revoked] of cases) {
      const { fetchImpl } = stubFetch([wire], [403]);
      const err = (await postRefreshTokenGrant(OPENAI_CODEX_TOKEN_URL, { refresh_token: "rt-x-1" }, { fetchImpl }).catch((e: unknown) => e)) as OAuthRefreshError;
      expect(err.revoked).toBe(revoked);
    }
  });

  test("an unreadable or torn store is a read error, not a logged-out identity (real refreshIdentityOAuthGrant)", async () => {
    await json(CODEX_FILE(), { tokens: { access_token: "at-old-1", refresh_token: "rt-old-1" } });
    const { fetchImpl } = stubFetch([tokenResponse({})]);
    // Absent store: plainly logged out, no read error.
    await rm(CODEX_FILE());
    const absent = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });
    expect(absent.outcome).toBe("no-grant");
    expect(absent.readError).toBeUndefined();
    // Torn JSON.
    await writeFile(CODEX_FILE(), '{"tokens": {"access_tok');
    const torn = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });
    expect(torn.outcome).toBe("no-grant");
    expect(torn.readError).toBe(true);
    // chmod 000 (skipped when running as root, which ignores modes).
    if (process.getuid?.() !== 0) {
      await json(CODEX_FILE(), { tokens: { access_token: "at-old-1", refresh_token: "rt-old-1" } });
      await chmod(CODEX_FILE(), 0o000);
      try {
        const denied = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });
        expect(denied.outcome).toBe("no-grant");
        expect(denied.readError).toBe(true);
      } finally {
        await chmod(CODEX_FILE(), 0o600);
      }
    }
  });

  test("a 5xx is transient, not revoked", async () => {
    const { fetchImpl } = stubFetch([{ error: "server_error" }], [503]);
    try {
      await postRefreshTokenGrant(OPENAI_CODEX_TOKEN_URL, { refresh_token: "rt-syn-1" }, { fetchImpl });
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as OAuthRefreshError).revoked).toBe(false);
    }
  });
});

/* --------------------------- provider refreshes ------------------------ */

describe("refreshIdentityOAuthGrant: openai-codex", () => {
  test("two concurrent non-claude refreshes POST the rotating token only once", async () => {
    await json(CODEX_FILE(), {
      OPENAI_API_KEY: null,
      tokens: { access_token: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh_token: "rt-old-1" },
      last_refresh: new Date((NOW - 7200) * 1000).toISOString(),
    });
    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    const run = () => refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { expiryWindowHours: 0.5, lastSuccessAt: new Date(NOW * 1000).toISOString(), fetchImpl, now: () => NOW * 1000 });
    const results = await Promise.all([run(), run()]);
    expect(calls).toHaveLength(1);
    expect(results.map((r) => r.outcome).sort()).toEqual(["refreshed", "skipped-fresh"]);
  });

  test("exchanges at the codex token endpoint and writes both stores in each store's shape", async () => {
    await json(CODEX_FILE(), {
      OPENAI_API_KEY: null,
      tokens: { access_token: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh_token: "rt-old-1" },
      last_refresh: new Date((NOW - 7200) * 1000).toISOString(),
    });
    await json(PI_AUTH(), {
      "openai-codex": { type: "oauth", access: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh: "rt-old-1", expires: (NOW - 3600) * 1000 },
    });

    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });

    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(OPENAI_CODEX_TOKEN_URL);
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("client_id")).toBe(OPENAI_CODEX_CLIENT_ID);
    expect(body.get("refresh_token")).toBe("rt-old-1");

    // Native store, codex's own shape: tokens updated, last_refresh truthful.
    const native = await readJson<{ tokens: { access_token: string; refresh_token: string }; last_refresh: string }>(CODEX_FILE());
    expect(native.tokens.refresh_token).toBe("rt-new-1");
    expect(native.tokens.access_token).not.toContain("rt-");
    expect(new Date(native.last_refresh).getTime() / 1000).toBe(NOW);

    // pi's projected copy, pi's own shape (expires in ms).
    const pi = await readJson<Record<string, { access: string; refresh: string; expires: number }>>(PI_AUTH());
    expect(pi["openai-codex"]!.refresh).toBe("rt-new-1");
    expect(pi["openai-codex"]!.expires).toBe((NOW + 3600) * 1000);

    // The refreshed grant is a different credential from the one that went in.
    expect(result.beforeFingerprint).toBeDefined();
    expect(result.afterFingerprint).not.toBe(result.beforeFingerprint);
    expect(result.expiresAt).toBe(NOW + 3600);
    expect(result.written).toHaveLength(2);

    // Credentials files stay 0600.
    expect((await stat(CODEX_FILE())).mode & 0o777).toBe(0o600);
    expect((await stat(PI_AUTH())).mode & 0o777).toBe(0o600);
  });

  test("a pi-side fresher copy is the one refreshed (and lands back in the native store too)", async () => {
    // Native copy is 10 days staler than pi's.
    await json(CODEX_FILE(), {
      tokens: { access_token: fakeJwt({ iat: NOW - 10 * 86_400, exp: NOW - 9 * 86_400 }), refresh_token: "rt-old-1" },
      last_refresh: new Date((NOW - 10 * 86_400) * 1000).toISOString(),
    });
    await json(PI_AUTH(), {
      "openai-codex": { type: "oauth", access: fakeJwt({ iat: NOW - 60, exp: NOW + 3000 }), refresh: "rt-pi-1", expires: (NOW + 3000) * 1000 },
    });

    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });

    expect(result.outcome).toBe("refreshed");
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("refresh_token")).toBe("rt-pi-1");
    const native = await readJson<{ tokens: { refresh_token: string } }>(CODEX_FILE());
    expect(native.tokens.refresh_token).toBe("rt-new-1");
  });

  test("a revoked grant throws the re-login error pinned to the grant's fingerprint", async () => {
    await json(CODEX_FILE(), {
      tokens: { access_token: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh_token: "rt-dead-1" },
    });
    const { fetchImpl } = stubFetch([{ error: "invalid_grant" }], [400]);
    try {
      await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl, now: () => NOW * 1000 });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).revoked).toBe(true);
      expect((err as OAuthRefreshError).message).toContain("re-login required");
      expect((err as OAuthRefreshError).refreshFingerprint).toBe(grantFingerprint({ access_token: "x", refresh_token: "rt-dead-1" }));
    }
  });

  test("an identity without a refreshable grant is an honest no-grant skip", async () => {
    await json(CODEX_FILE(), { OPENAI_API_KEY: "sk-synthetic" });
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), { force: true, fetchImpl: stubFetch([]).fetchImpl });
    expect(result.outcome).toBe("no-grant");
    expect(result.detail).toContain("no refreshable OAuth grant");
  });
});

describe("refreshIdentityOAuthGrant: anthropic", () => {
  beforeEach(() => ownerRole.on());
  afterEach(() => ownerRole.off());
  test("exchanges at the platform token endpoint and preserves unknown credential keys", async () => {
    await json(CLAUDE_FILE(), {
      claudeAiOauth: {
        accessToken: "at-syn-cla",
        refreshToken: "rt-old-1",
        expiresAt: (NOW - 3600) * 1000,
        scopes: ["user:inference"],
        subscriptionType: "max",
      },
    });
    await json(PI_AUTH(), {
      anthropic: { type: "oauth", access: "at-syn-cla", refresh: "rt-old-1", expires: (NOW - 3600) * 1000 },
    });

    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), { force: true, fetchImpl, now: () => NOW * 1000 });

    expect(result.outcome).toBe("refreshed");
    expect(calls[0]!.url).toBe(ANTHROPIC_TOKEN_URL);
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("grant_type")).toBe("refresh_token");

    const native = await readJson<{ claudeAiOauth: Record<string, unknown> }>(CLAUDE_FILE());
    expect(native.claudeAiOauth.refreshToken).toBe("rt-new-1");
    expect(native.claudeAiOauth.scopes).toEqual(["user:inference"]);
    expect(native.claudeAiOauth.subscriptionType).toBe("max");
    expect(native.claudeAiOauth.expiresAt).toBe((NOW + 3600) * 1000);

    const pi = await readJson<Record<string, { refresh: string }>>(PI_AUTH());
    expect(pi.anthropic!.refresh).toBe("rt-new-1");
  });

  test("requests user:voice scope expansion when missing and saves returned scopes", async () => {
    await json(CLAUDE_FILE(), {
      claudeAiOauth: {
        accessToken: "at-syn-cla",
        refreshToken: "rt-old-1",
        expiresAt: (NOW - 3600) * 1000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    });
    const { calls, fetchImpl } = stubFetch([
      tokenResponse({ refresh_token: "rt-v-1", scope: "user:inference user:profile user:voice" }),
    ]);
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), { force: true, fetchImpl, now: () => NOW * 1000 });
    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(1);
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("scope")).toBe("user:inference user:profile user:voice");

    const native = await readJson<{ claudeAiOauth: Record<string, unknown> }>(CLAUDE_FILE());
    expect(native.claudeAiOauth.refreshToken).toBe("rt-v-1");
    expect(native.claudeAiOauth.scopes).toEqual(["user:inference", "user:profile", "user:voice"]);
  });

  test("falls back cleanly to unscoped refresh when scope expansion fails with 400 invalid_scope", async () => {
    await json(CLAUDE_FILE(), {
      claudeAiOauth: {
        accessToken: "at-syn-cla",
        refreshToken: "rt-old-1",
        expiresAt: (NOW - 3600) * 1000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "max",
      },
    });
    const { calls, fetchImpl } = stubFetch(
      [{ error: "invalid_scope" }, tokenResponse({ refresh_token: "rt-fb-1" })],
      [400, 200],
    );
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), { force: true, fetchImpl, now: () => NOW * 1000 });
    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(2);
    const firstBody = new URLSearchParams(String(calls[0]!.init.body));
    const secondBody = new URLSearchParams(String(calls[1]!.init.body));
    expect(firstBody.get("scope")).toBe("user:inference user:profile user:voice");
    expect(secondBody.has("scope")).toBe(false);

    const native = await readJson<{ claudeAiOauth: Record<string, unknown> }>(CLAUDE_FILE());
    expect(native.claudeAiOauth.refreshToken).toBe("rt-fb-1");
    expect(native.claudeAiOauth.scopes).toEqual(["user:inference", "user:profile"]);
  });

  test("does not retry scoped refresh on 5xx or 400 invalid_grant", async () => {
    for (const [status, wire, expectRevoked] of [
      [503, { error: "server_error" }, false],
      [400, { error: "invalid_grant" }, true],
    ] as const) {
      await json(CLAUDE_FILE(), {
        claudeAiOauth: {
          accessToken: "at-syn-cla",
          refreshToken: "rt-old-1",
          expiresAt: (NOW - 3600) * 1000,
          scopes: ["user:inference"],
        },
      });
      const { calls, fetchImpl } = stubFetch([wire, tokenResponse({ refresh_token: "rt-no-1" })], [status, 200]);
      const err = (await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), { force: true, fetchImpl, now: () => NOW * 1000 }).catch((e: unknown) => e)) as OAuthRefreshError;
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect(err.revoked).toBe(expectRevoked);
      expect(calls).toHaveLength(1);
    }
  });

  test("skips scope parameter when user:voice is already present", async () => {
    await json(CLAUDE_FILE(), {
      claudeAiOauth: {
        accessToken: "at-syn-cla",
        refreshToken: "rt-old-1",
        expiresAt: (NOW - 3600) * 1000,
        scopes: ["user:inference", "user:profile", "user:voice"],
      },
    });
    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-2" })]);
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), { force: true, fetchImpl, now: () => NOW * 1000 });
    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(1);
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.has("scope")).toBe(false);
  });
});

describe("refreshIdentityOAuthGrant: anthropic swap pool locking", () => {
  let poolDir: string;
  let registry: string;
  const claudeCreds = (dir: string, refresh: string, expiresAtSeconds: number) =>
    json(join(dir, ".credentials.json"), {
      claudeAiOauth: { accessToken: "at-syn-cla", refreshToken: refresh, expiresAt: expiresAtSeconds * 1000 },
    });

  beforeEach(() => ownerRole.on());
  afterEach(() => ownerRole.off());
  beforeEach(async () => {
    poolDir = join(dirs.claude, "..", "pool");
    await mkdir(poolDir, { recursive: true });
    registry = join(dirs.claude, "..", "pool-registry.json");
    await json(registry, {
      version: 1,
      identities: [
        { name: ACME, label: "Acme", configDir: dirs.claude },
        { name: "pool", label: "Pool", configDir: poolDir, swapPool: { accounts: [ACME], active: ACME } },
      ],
    });
  });

  test("holds the member and pool locks across the POST and writes through to both", async () => {
    await claudeCreds(dirs.claude, "rt-old-1", NOW + 600);
    await claudeCreds(poolDir, "rt-old-1", NOW + 600);
    const held: boolean[] = [];
    const fetchImpl = (async () => {
      held.push(existsSync(oauthRefreshLockPath(dirs.claude)), existsSync(oauthRefreshLockPath(poolDir)));
      return new Response(JSON.stringify({ access_token: "at-new", refresh_token: "rt-new-1", expires_in: 28_800 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), {
      claudeRegistryPath: registry,
      fetchImpl,
      now: () => NOW * 1000,
    });

    expect(result.outcome).toBe("refreshed");
    expect(held).toEqual([true, true]);
    for (const dir of [dirs.claude, poolDir]) {
      expect((await readJson<{ claudeAiOauth: { refreshToken: string } }>(join(dir, ".credentials.json"))).claudeAiOauth.refreshToken).toBe("rt-new-1");
      expect(existsSync(oauthRefreshLockPath(dir))).toBe(false);
    }
  });

  test("skips the POST when a fresher copy appears while waiting for the locks", async () => {
    await claudeCreds(dirs.claude, "rt-old-1", NOW + 600);
    await claudeCreds(poolDir, "rt-old-1", NOW + 600);
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);

    let pending: Promise<unknown> | undefined;
    await withOauthRefreshLock(poolDir, async () => {
      pending = refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), {
        claudeRegistryPath: registry,
        fetchImpl,
        now: () => NOW * 1000,
      });
      await new Promise((resolve) => setTimeout(resolve, 150)); // refresh is now blocked on the pool lock
      await claudeCreds(poolDir, "rt-other-2", NOW + 8 * 3600); // Claude Code refreshed in the pool
    });
    const result = (await pending) as { outcome: string };

    expect(result.outcome).toBe("skipped-fresh");
    expect(calls).toHaveLength(0);
    const member = await readJson<{ claudeAiOauth: { refreshToken: string } }>(join(dirs.claude, ".credentials.json"));
    expect(member.claudeAiOauth.refreshToken).toBe("rt-other-2"); // converged
  });
});

describe("refreshIdentityOAuthGrant: anthropic swap pool review fixes", () => {
  let poolDir: string;
  let registry: string;
  const creds = (dir: string, refresh: string, expiresAtSeconds: number) =>
    json(join(dir, ".credentials.json"), {
      claudeAiOauth: { accessToken: "at-syn-cla", refreshToken: refresh, expiresAt: expiresAtSeconds * 1000 },
    });
  const refreshRefreshToken = async (dir: string) =>
    (await readJson<{ claudeAiOauth: { refreshToken: string } }>(join(dir, ".credentials.json"))).claudeAiOauth.refreshToken;
  const opts = (extra: Record<string, unknown> = {}) => ({ claudeRegistryPath: registry, now: () => NOW * 1000, ...extra });

  beforeEach(() => ownerRole.on());
  afterEach(() => ownerRole.off());
  beforeEach(async () => {
    poolDir = join(dirs.claude, "..", "pool");
    await mkdir(poolDir, { recursive: true });
    registry = join(dirs.claude, "..", "pool-registry.json");
    await json(registry, {
      version: 1,
      identities: [
        { name: ACME, label: "Acme", configDir: dirs.claude },
        { name: "pool", label: "Pool", configDir: poolDir, swapPool: { accounts: [ACME], active: ACME } },
      ],
    });
  });

  test("an idle tick still converges diverged member and pool stores", async () => {
    await creds(dirs.claude, "rt-old-1", NOW + 6 * 3600);
    await creds(poolDir, "rt-newer-2", NOW + 7 * 3600);
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), opts({ fetchImpl }));
    expect(result.outcome).toBe("skipped-fresh");
    expect(calls).toHaveLength(0);
    expect(await refreshRefreshToken(dirs.claude)).toBe("rt-newer-2");
    expect(await refreshRefreshToken(poolDir)).toBe("rt-newer-2");
  });

  test("a pool listed after the locks were taken is never written without its lock", async () => {
    const lateDir = join(dirs.claude, "..", "late");
    await mkdir(lateDir, { recursive: true });
    await creds(dirs.claude, "rt-old-1", NOW + 600);
    await creds(poolDir, "rt-old-1", NOW + 600);
    const fetchImpl = (async () => {
      await json(registry, {
        version: 1,
        identities: [
          { name: ACME, label: "Acme", configDir: dirs.claude },
          { name: "pool", label: "Pool", configDir: poolDir, swapPool: { accounts: [ACME], active: ACME } },
          { name: "late", label: "Late", configDir: lateDir, swapPool: { accounts: [ACME], active: ACME } },
        ],
      });
      return new Response(JSON.stringify({ access_token: "at-new", refresh_token: "rt-new-1", expires_in: 28_800 }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), opts({ fetchImpl }));
    expect(result.outcome).toBe("refreshed");
    expect(existsSync(join(lateDir, ".credentials.json"))).toBe(false);
  });

  test("takes pool locks before the member lock, so a concurrent swap cannot invert", async () => {
    await creds(dirs.claude, "rt-old-1", NOW + 600);
    await creds(poolDir, "rt-old-1", NOW + 600);
    const { fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    let pending: Promise<unknown> | undefined;
    // Swap order: pool lock, then the member (owner) lock.
    await withOauthRefreshLock(poolDir, async () => {
      pending = refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), opts({ fetchImpl }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      await withOauthRefreshLock(dirs.claude, async () => undefined, { timeoutMs: 1000 });
    });
    expect(((await pending) as { outcome: string }).outcome).toBe("refreshed");
  });

  test("a busy lock is a skip, not a failure (unless forced)", async () => {
    await creds(dirs.claude, "rt-old-1", NOW + 600);
    await creds(poolDir, "rt-old-1", NOW + 600);
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    let result: { outcome: string; detail: string } | undefined;
    await withOauthRefreshLock(poolDir, async () => {
      result = await refreshIdentityOAuthGrant("claude", identityIn(dirs.claude), opts({ fetchImpl }));
    });
    expect(result!.outcome).toBe("skipped-fresh");
    expect(result!.detail).toContain("lock busy");
    expect(calls).toHaveLength(0);
  }, 15_000);

  test("no refresh token and not forced: no-grant without creating the config dir", async () => {
    const gone = join(dirs.claude, "..", "gone");
    const result = await refreshIdentityOAuthGrant("claude", { name: ACME, label: "Acme", configDir: gone }, opts());
    expect(result.outcome).toBe("no-grant");
    expect(existsSync(gone)).toBe(false);
  });
});

describe("refreshIdentityOAuthGrant: xai (grok)", () => {
  test("discovers the token endpoint from the account entry and rewrites the right entry, siblings untouched", async () => {
    const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
    await json(GROK_FILE(), {
      "https://auth.x.ai::acc-syn-1": {
        key: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }),
        auth_mode: "oauth2",
        refresh_token: "rt-old-1",
        expires_at: iso(NOW - 3600),
        oidc_issuer: "https://auth.x.ai",
        oidc_client_id: "syn-client-1",
        email: "acme@example.invalid",
      },
      "https://auth.x.ai::acc-syn-2": {
        key: fakeJwt({ iat: NOW - 60, exp: NOW + 3000 }),
        auth_mode: "oauth2",
        refresh_token: "rt-sib-1",
        expires_at: iso(NOW + 3000),
        oidc_issuer: "https://auth.x.ai",
        oidc_client_id: "syn-client-1",
      },
    });
    // pi holds a copy of account 1 (same refresh token): its fingerprint is
    // how the multi-account store picks the RIGHT entry to refresh.
    await json(PI_AUTH(), {
      xai: { type: "oauth", access: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh: "rt-old-1", expires: (NOW - 3600) * 1000 },
    });

    const { calls, fetchImpl } = stubFetch([
      { token_endpoint: "https://auth.x.ai/oauth2/token" },
      tokenResponse({ refresh_token: "rt-new-1" }),
    ]);
    const result = await refreshIdentityOAuthGrant("grok", identityIn(dirs.grok), { force: true, fetchImpl, now: () => NOW * 1000 });

    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://auth.x.ai/.well-known/openid-configuration");
    expect(calls[1]!.url).toBe("https://auth.x.ai/oauth2/token");
    const body = new URLSearchParams(String(calls[1]!.init.body));
    expect(body.get("client_id")).toBe("syn-client-1");
    expect(body.get("refresh_token")).toBe("rt-old-1");

    const store = await readJson<Record<string, { refresh_token?: string; key?: string; expires_at?: string }>>(GROK_FILE());
    // The matching entry was rewritten; the healthy sibling is untouched.
    expect(store["https://auth.x.ai::acc-syn-1"]!.refresh_token).toBe("rt-new-1");
    expect(store["https://auth.x.ai::acc-syn-1"]!.expires_at).toBe(iso(NOW + 3600));
    expect(store["https://auth.x.ai::acc-syn-2"]!.refresh_token).toBe("rt-sib-1");
    // The rotated grant landed in pi's projected copy too.
    const pi = await readJson<Record<string, { refresh: string }>>(PI_AUTH());
    expect(pi.xai!.refresh).toBe("rt-new-1");
  });

  test("an OAuth entry without OIDC metadata throws the honest cannot-refresh error", async () => {
    await json(GROK_FILE(), {
      "https://auth.x.ai::acc-syn-1": {
        key: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }),
        auth_mode: "oauth2",
        refresh_token: "rt-old-1",
      },
    });
    try {
      await refreshIdentityOAuthGrant("grok", identityIn(dirs.grok), { force: true, fetchImpl: stubFetch([]).fetchImpl });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).message).toContain("oidc_issuer");
      expect((err as OAuthRefreshError).revoked).toBe(false);
    }
  });
});

describe("refreshIdentityOAuthGrant: kimi (existing machinery)", () => {
  test("reuses the kimi token endpoint and the kimi-store write-through", async () => {
    await mkdir(join(dirs.kimi, "credentials"), { recursive: true });
    await json(KIMI_FILE(), { access_token: "at-syn-kim", refresh_token: "rt-old-1", expires_at: NOW - 3600 });
    await json(PI_AUTH(), {
      "kimi-coding": { type: "oauth", access: "at-syn-kim", refresh: "rt-old-1", expires: (NOW - 3600) * 1000 },
    });

    const { calls, fetchImpl } = stubFetch([
      { access_token: "at-syn-new", refresh_token: "rt-new-1", expires_in: 3600 },
    ]);
    const result = await refreshIdentityOAuthGrant("kimi", identityIn(dirs.kimi), { force: true, fetchImpl, now: () => NOW * 1000 });

    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://auth.kimi.com/api/oauth/token");
    const body = new URLSearchParams(String(calls[0]!.init.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-old-1");

    const native = await readJson<{ access_token: string; refresh_token: string; expires_at: number }>(KIMI_FILE());
    expect(native.refresh_token).toBe("rt-new-1");
    expect(native.access_token).toBe("at-syn-new");
    // kimi's own machinery stamps expires_at from the real clock.
    expect(Math.abs(native.expires_at - 3600 - Date.now() / 1000)).toBeLessThan(30);
    const pi = await readJson<Record<string, { refresh: string }>>(PI_AUTH());
    expect(pi["kimi-coding"]!.refresh).toBe("rt-new-1");
  });
});

describe("cross-process serialisation", () => {
  test("concurrent fetchKimiLimits and refreshIdentityOAuthGrant(kimi) POST the rotating token once", async () => {
    await mkdir(join(dirs.kimi, "credentials"), { recursive: true });
    await json(KIMI_FILE(), { access_token: "at-syn-kim", refresh_token: "rt-old-1", expires_at: Math.floor(Date.now() / 1000) - 3600 });
    const urls: string[] = [];
    const mock = (async (url: string | URL | Request) => {
      urls.push(String(url));
      const body = String(url).includes("oauth/token")
        ? { access_token: "at-syn-new", refresh_token: "rt-new-1", expires_in: 3600 }
        : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const realFetch = globalThis.fetch;
    // This is a host process. An earlier test file in the same run may have started the gateway server, which sets the
    // module-level owner flag for the whole process. The owner never refreshes from a usage read, so no POST would happen.
    // AIS_GATEWAY_OWNER=0 beats that flag. The gateway state files also point at empty paths in this test's own folder.
    const envKeys = ["AIS_GATEWAY_OWNER", "AIS_GATEWAY_HEARTBEAT", "AIS_GATEWAY_OWNED", "AIS_GATEWAY_MEMBERS_DIR"] as const;
    const savedEnv = envKeys.map((k) => process.env[k]);
    const state = join(dirs.kimi, "..", "gateway-state");
    process.env.AIS_GATEWAY_OWNER = "0";
    process.env.AIS_GATEWAY_HEARTBEAT = join(state, "heartbeat.json");
    process.env.AIS_GATEWAY_OWNED = join(state, "owned.json");
    process.env.AIS_GATEWAY_MEMBERS_DIR = join(state, "members");
    globalThis.fetch = mock;
    try {
      const { fetchKimiLimits } = await import("../../src/cli/limits/kimi-limits.ts");
      await Promise.all([
        fetchKimiLimits(identityIn(dirs.kimi)),
        refreshIdentityOAuthGrant("kimi", identityIn(dirs.kimi), { fetchImpl: mock, expiryWindowHours: 0.5, lastSuccessAt: new Date().toISOString() }),
      ]);
    } finally {
      globalThis.fetch = realFetch;
      envKeys.forEach((k, i) => {
        if (savedEnv[i] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[i];
      });
    }
    expect(urls.filter((u) => u.includes("oauth/token"))).toHaveLength(1);
  });

  test("concurrent pi writes for different providers both survive", async () => {
    const { writePiEntry } = await import("../../src/identities/oauth-reconcile.ts");
    const grant = (n: string) => ({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_at: NOW + 3600 });
    const path = PI_AUTH();
    await Promise.all(
      ["openai-codex", "xai", "kimi-coding", "anthropic"].map((p) => writePiEntry(path, p, grant(p.slice(0, 3)), new Set())),
    );
    const pi = await readJson<Record<string, { refresh: string }>>(path);
    expect(Object.keys(pi).sort()).toEqual(["anthropic", "kimi-coding", "openai-codex", "xai"]);
  });

  test("a never-logged-in identity (no configDir) is no-grant and the dir is not created", async () => {
    const missing = join(dirs.codex, "..", "never-logged-in");
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    const result = await refreshIdentityOAuthGrant("codex", identityIn(missing), { fetchImpl });
    expect(result.outcome).toBe("no-grant");
    expect(calls).toHaveLength(0);
    expect(existsSync(missing)).toBe(false);
  });
});

describe("revoked grants are skipped, never retried", () => {
  test("a matching revokedFingerprint short-circuits before any endpoint call", async () => {
    await json(CODEX_FILE(), {
      tokens: { access_token: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh_token: "rt-dead-1" },
    });
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    const fingerprint = grantFingerprint({ access_token: "x", refresh_token: "rt-dead-1" });
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), {
      force: true,
      fetchImpl,
      revokedFingerprint: fingerprint,
    });
    expect(result.outcome).toBe("skipped-revoked");
    expect(result.detail).toContain("re-login required");
    expect(calls).toHaveLength(0);
  });

  test("a re-login (different refresh token) resumes refreshing", async () => {
    await json(CODEX_FILE(), {
      tokens: { access_token: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh_token: "rt-relog-1" },
    });
    const { calls, fetchImpl } = stubFetch([tokenResponse({ refresh_token: "rt-new-1" })]);
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), {
      force: true,
      fetchImpl,
      revokedFingerprint: grantFingerprint({ access_token: "x", refresh_token: "rt-dead-1" }),
    });
    expect(result.outcome).toBe("refreshed");
    expect(calls).toHaveLength(1);
  });
});

describe("cadence inside refreshIdentityOAuthGrant", () => {
  test("a fresh token with a recent refresh is skipped", async () => {
    await json(CODEX_FILE(), {
      tokens: { access_token: fakeJwt({ iat: NOW - 60, exp: NOW + 10 * 86_400 }), refresh_token: "rt-fresh-1" },
      last_refresh: new Date((NOW - 60) * 1000).toISOString(),
    });
    const { calls, fetchImpl } = stubFetch([tokenResponse()]);
    const result = await refreshIdentityOAuthGrant("codex", identityIn(dirs.codex), {
      expiryWindowHours: 24,
      lastSuccessAt: new Date((NOW - 3600) * 1000).toISOString(),
      fetchImpl,
      now: () => NOW * 1000,
    });
    expect(result.outcome).toBe("skipped-fresh");
    expect(calls).toHaveLength(0);
  });
});

describe("write failures are reported, never thrown", () => {
  test("a pi-only xai copy without a native entry cannot refresh and says why", async () => {
    // No native grok store: the xai path needs the native entry for its
    // OIDC metadata, so the refresh throws the honest cannot-refresh error.
    await json(PI_AUTH(), {
      xai: { type: "oauth", access: fakeJwt({ iat: NOW - 7200, exp: NOW - 3600 }), refresh: "rt-old-1", expires: (NOW - 3600) * 1000 },
    });
    try {
      await refreshIdentityOAuthGrant("grok", identityIn(dirs.grok), { force: true, fetchImpl: stubFetch([]).fetchImpl });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect((err as OAuthRefreshError).message).toContain("oidc_issuer");
    }
  });
});

/** Config-shaped guard: the refreshable tool set stays in sync with the
 * registries these tests repoint. */
describe("registry wiring", () => {
  test("every refreshable tool's config resolves through TOOL_CONFIGS-shaped registries", async () => {
    for (const config of [CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, PI_CONFIG] as ToolConfig[]) {
      const file = JSON.parse(await readFile(config.identitiesJsonPath, "utf8")) as { identities: Identity[] };
      expect(file.identities.map((identity) => identity.name)).toContain(ACME);
    }
  });
});

describe("gateway keep-alive cadence with the real refresh", () => {
  const withOwner = async (fn: () => Promise<void>): Promise<void> => {
    const saved = process.env.AIS_GATEWAY_OWNER;
    process.env.AIS_GATEWAY_OWNER = "1";
    try { await fn(); } finally { if (saved === undefined) delete process.env.AIS_GATEWAY_OWNER; else process.env.AIS_GATEWAY_OWNER = saved; }
  };
  const nowS = (): number => Math.floor(Date.now() / 1000);

  test("two passes on a fresh codex grant POST at most once", async () => {
    await json(CODEX_FILE(), {
      OPENAI_API_KEY: null,
      tokens: { access_token: fakeJwt({ iat: nowS() - 3600, exp: nowS() + 9 * 86_400 }), refresh_token: "rt-old-1" },
      last_refresh: new Date((nowS() - 3600) * 1000).toISOString(),
    });
    const { calls, fetchImpl } = stubFetch([{ access_token: fakeJwt({ iat: nowS(), exp: nowS() + 10 * 86_400 }), refresh_token: "rt-new-1", expires_in: 864_000 }]);
    const { keepAliveOnce } = await import("../../src/gateway/serve.ts");
    const lastSuccess = new Map<string, string>();
    await withOwner(async () => {
      const deps = { refresh: ((t: never, i: never, o: never) => refreshIdentityOAuthGrant(t, i, { ...(o as object), fetchImpl })) as never, accounts: async () => [identityIn(dirs.codex)], tools: ["codex"], metrics: { keepAlive: () => {} }, lastSuccess, onPass: undefined };
      await keepAliveOnce(deps);
      await keepAliveOnce(deps);
      await keepAliveOnce(deps);
    });
    expect(calls).toHaveLength(1);
  });

  test("two passes on a kimi grant POST at most once", async () => {
    await mkdir(join(dirs.kimi, "credentials"), { recursive: true });
    await json(KIMI_FILE(), { access_token: "at-syn-kim", refresh_token: "rt-old-1", expires_at: nowS() - 60 });
    const { calls, fetchImpl } = stubFetch([{ access_token: "at-syn-new", refresh_token: "rt-new-1", expires_in: 900 }]);
    const { keepAliveOnce } = await import("../../src/gateway/serve.ts");
    const lastSuccess = new Map<string, string>();
    await withOwner(async () => {
      const deps = { refresh: ((t: never, i: never, o: never) => refreshIdentityOAuthGrant(t, i, { ...(o as object), fetchImpl })) as never, accounts: async () => [identityIn(dirs.kimi)], tools: ["kimi"], metrics: { keepAlive: () => {} }, lastSuccess };
      await keepAliveOnce(deps);
      await keepAliveOnce(deps);
    });
    expect(calls).toHaveLength(1);
    expect(lastSuccess.get(`kimi/${ACME}`)).toBeDefined();
  });

  test("a codex grant minted an hour ago is not refreshed on a cold first pass", async () => {
    await json(CODEX_FILE(), {
      OPENAI_API_KEY: null,
      tokens: { access_token: fakeJwt({ iat: nowS() - 3600, exp: nowS() + 9 * 86_400 }), refresh_token: "rt-old-1" },
      last_refresh: new Date((nowS() - 3600) * 1000).toISOString(),
    });
    const { calls, fetchImpl } = stubFetch([{ access_token: fakeJwt({ iat: nowS(), exp: nowS() + 864_000 }), refresh_token: "rt-new-1", expires_in: 900 }]);
    const { keepAliveOnce, grantMintedAt } = await import("../../src/gateway/serve.ts");
    await withOwner(async () => {
      await keepAliveOnce({ refresh: ((t: never, i: never, o: never) => refreshIdentityOAuthGrant(t, i, { ...(o as object), fetchImpl })) as never, accounts: async () => [identityIn(dirs.codex)], tools: ["codex"], mintedAt: grantMintedAt, metrics: { keepAlive: () => {} } });
    });
    expect(calls).toHaveLength(0);
  });

  test("a kimi token past the renew line is renewed on the first pass, once; the next tick finds it fresh", async () => {
    await mkdir(join(dirs.kimi, "credentials"), { recursive: true });
    await json(KIMI_FILE(), { access_token: "at-syn-kim", refresh_token: "rt-old-1", expires_at: nowS() - 2700 }); // 15 min token, minted an hour ago
    const { calls, fetchImpl } = stubFetch([{ access_token: "at-syn-new", refresh_token: "rt-new-1", expires_in: 900 }]);
    const { keepAliveOnce, grantMintedAt } = await import("../../src/gateway/serve.ts");
    await withOwner(async () => {
      const deps = { refresh: ((t: never, i: never, o: never) => refreshIdentityOAuthGrant(t, i, { ...(o as object), fetchImpl })) as never, accounts: async () => [identityIn(dirs.kimi)], tools: ["kimi"], mintedAt: grantMintedAt, metrics: { keepAlive: () => {} } };
      await keepAliveOnce(deps);
      await keepAliveOnce(deps);
    });
    expect(calls).toHaveLength(1);
  });

  test("a 401-driven refresh stamps the login so the next keep-alive pass makes no second POST", async () => {
    const old = fakeJwt({ iat: nowS() - 86_400, exp: nowS() - 3600 });
    await json(CODEX_FILE(), { OPENAI_API_KEY: null, tokens: { access_token: old, refresh_token: "rt-old-1" }, last_refresh: new Date((nowS() - 86_400) * 1000).toISOString() });
    const { calls, fetchImpl } = stubFetch([{ access_token: fakeJwt({ iat: nowS(), exp: nowS() + 10 * 86_400 }), refresh_token: "rt-new-1", expires_in: 864_000 }]);
    const { keepAliveOnce, stampRefreshSuccess } = await import("../../src/gateway/serve.ts");
    const lastSuccess = new Map<string, string>();
    const real = ((t: never, i: never, o: never) => refreshIdentityOAuthGrant(t, i, { ...(o as object), fetchImpl })) as never;
    const stamped = stampRefreshSuccess(real, lastSuccess, () => new Date());
    await withOwner(async () => {
      const first = await stamped("codex", identityIn(dirs.codex), { force: true, expectedAccessToken: old });
      expect(first.outcome).toBe("refreshed");
      expect(lastSuccess.has(`codex/${ACME}`)).toBe(true);
      await keepAliveOnce({ refresh: real, accounts: async () => [identityIn(dirs.codex)], tools: ["codex"], lastSuccess, metrics: { keepAlive: () => {} } });
    });
    expect(calls).toHaveLength(1);
  });
});
