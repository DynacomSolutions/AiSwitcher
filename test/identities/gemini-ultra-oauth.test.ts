import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildUltraAuthorizeUrl,
  exchangeUltraAuthorizationCode,
  GEMINI_TOKEN_URL,
  GEMINI_ULTRA_CLIENT_ID_ENV,
  GEMINI_ULTRA_CLIENT_SECRET_ENV,
  GEMINI_ULTRA_REDIRECT_URI,
  GEMINI_ULTRA_REQUIRED_SCOPE,
  GEMINI_ULTRA_SCOPES,
  generateDpopKey,
  generateNonce,
  generatePkce,
  GeminiLoginError,
  loadGeminiUltraClient,
  refreshUltraAccessToken,
  signDpopProof,
  type FetchLike,
} from "../../src/identities/gemini-oauth.ts";
import {
  ensureFreshGeminiGrant,
  geminiLoginStatus,
  parseGeminiGrant,
  readGeminiGrant,
  writeGeminiGrant,
  type GeminiGrant,
} from "../../src/identities/gemini-grant.ts";

function fakeIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function decodeJwtParts(jwt: string): { header: Record<string, unknown>; payload: Record<string, unknown>; sig: Buffer; signingInput: string } {
  const parts = jwt.split(".");
  expect(parts.length).toBe(3);
  return {
    header: JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>,
    payload: JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>,
    sig: Buffer.from(parts[2]!, "base64url"),
    signingInput: `${parts[0]}.${parts[1]}`,
  };
}

describe("Google AI Ultra OAuth + ES256 DPoP", () => {
  test("loadGeminiUltraClient reads env vars first, then config file, and never leaks values on error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-ultra-client-"));
    try {
      const cfgPath = join(dir, "gemini-ultra-oauth.json");
      await writeFile(cfgPath, JSON.stringify({ clientId: "file-id", clientSecret: "file-secret" }));

      const fromEnv = await loadGeminiUltraClient(
        { [GEMINI_ULTRA_CLIENT_ID_ENV]: "env-id", [GEMINI_ULTRA_CLIENT_SECRET_ENV]: "env-secret" },
        cfgPath,
      );
      expect(fromEnv).toEqual({ clientId: "env-id", clientSecret: "env-secret" });

      const fromFile = await loadGeminiUltraClient({}, cfgPath);
      expect(fromFile).toEqual({ clientId: "file-id", clientSecret: "file-secret" });

      await expect(loadGeminiUltraClient({}, join(dir, "missing.json"))).rejects.toThrow(GeminiLoginError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("buildUltraAuthorizeUrl includes PKCE S256, nonce, peruserquota scope, offline access and consent", () => {
    const pkce = generatePkce();
    const nonce = generateNonce();
    const url = new URL(buildUltraAuthorizeUrl("ultra-client-id", pkce, nonce));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("ultra-client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(GEMINI_ULTRA_REDIRECT_URI);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(GEMINI_ULTRA_SCOPES.join(" "));
    expect(url.searchParams.get("code_challenge")).toBe(pkce.challenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(pkce.state);
    expect(url.searchParams.get("nonce")).toBe(nonce);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  test("signDpopProof creates a valid ES256 P-256 JWT without private key d or ath claim", async () => {
    const key = await generateDpopKey();
    const jwt = await signDpopProof({
      key,
      url: GEMINI_TOKEN_URL,
      jti: "jti-123",
      iat: 1_700_000_000,
      nonce: "server-nonce-1",
    });
    const { header, payload, sig, signingInput } = decodeJwtParts(jwt);
    expect(header.typ).toBe("dpop+jwt");
    expect(header.alg).toBe("ES256");
    expect(header.jwk).toEqual({ kty: "EC", crv: "P-256", x: key.x, y: key.y });
    expect((header.jwk as Record<string, unknown>).d).toBeUndefined();
    expect(payload).toEqual({
      jti: "jti-123",
      htm: "POST",
      htu: GEMINI_TOKEN_URL,
      iat: 1_700_000_000,
      nonce: "server-nonce-1",
    });
    expect(payload.ath).toBeUndefined();

    const pubKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: key.x, y: key.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      new Uint8Array(sig),
      new TextEncoder().encode(signingInput),
    );
    expect(verified).toBe(true);
  });

  test("refreshUltraAccessToken retries use_dpop_nonce and invalid_dpop_proof (Date clock skew) and captures latest nonce", async () => {
    const key = await generateDpopKey();
    const proofs: Array<{ jti: unknown; iat: unknown; nonce: unknown }> = [];
    let call = 0;
    const serverTimeMs = 1_800_000_000_000;
    const fetchImpl: FetchLike = async (url, init) => {
      expect(url).toBe(GEMINI_TOKEN_URL);
      const dpop = new Headers(init?.headers).get("DPoP");
      expect(dpop).toBeTruthy();
      const { payload } = decodeJwtParts(dpop!);
      proofs.push({ jti: payload.jti, iat: payload.iat, nonce: payload.nonce });
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "dpop-nonce": "nonce-step-1" },
        });
      }
      if (call === 2) {
        return new Response(JSON.stringify({ error: "invalid_dpop_proof" }), {
          status: 400,
          headers: { Date: new Date(serverTimeMs).toUTCString() },
        });
      }
      return new Response(JSON.stringify({ access_token: "ultra-at-2", expires_in: 3600 }), {
        status: 200,
        headers: { "dpop-nonce": "nonce-step-2" },
      });
    };

    const tokens = await refreshUltraAccessToken(
      { clientId: "cid", clientSecret: "csec" },
      "rt-1",
      key,
      undefined,
      { fetchImpl, now: () => 1_700_000_000_000 },
    );

    expect(call).toBe(3);
    expect(proofs[0]!.nonce).toBeUndefined();
    expect(proofs[1]!.nonce).toBe("nonce-step-1");
    expect(proofs[1]!.jti).not.toBe(proofs[0]!.jti);
    expect(proofs[2]!.iat).toBe(Math.floor(serverTimeMs / 1000));
    expect(proofs[2]!.nonce).toBe("nonce-step-1");
    expect(tokens.accessToken).toBe("ultra-at-2");
    expect(tokens.dpopNonce).toBe("nonce-step-2");
  });

  test("exchangeUltraAuthorizationCode binds jti=sha256(code), validates scope + id_token, and runs post-exchange refresh handshake", async () => {
    const key = await generateDpopKey();
    const nowMs = 1_700_000_000_000;
    const expectedNonce = "nonce-xyz";
    const code = "auth-code-999";
    const expectedCodeJti = createHash("sha256").update(code).digest("base64url");
    const calls: Array<{ grantType: string | null; jti: unknown; nonce: unknown }> = [];

    const fetchImpl: FetchLike = async (_url, init) => {
      const form = new URLSearchParams(init?.body as URLSearchParams);
      const grantType = form.get("grant_type");
      const { payload } = decodeJwtParts(new Headers(init?.headers).get("DPoP")!);
      calls.push({ grantType, jti: payload.jti, nonce: payload.nonce });

      if (grantType === "authorization_code") {
        return new Response(JSON.stringify({
          access_token: "initial-at",
          refresh_token: "ultra-rt-1",
          expires_in: 3600,
          scope: `openid email profile ${GEMINI_ULTRA_REQUIRED_SCOPE}`,
          id_token: fakeIdToken({
            iss: "https://accounts.google.com",
            aud: "ultra-cid",
            nonce: expectedNonce,
            exp: Math.floor(nowMs / 1000) + 3600,
            email: "ultra@example.com",
            sub: "sub-12345",
          }),
        }), { status: 200, headers: { "dpop-nonce": "nonce-from-exchange" } });
      }
      return new Response(JSON.stringify({
        access_token: "SYNTHETIC_FIXTURE_refreshed_at",
        expires_in: 3600,
      }), { status: 200, headers: { "dpop-nonce": "nonce-from-refresh" } });
    };

    const result = await exchangeUltraAuthorizationCode(
      { clientId: "ultra-cid", clientSecret: "ultra-csec" },
      code,
      "verifier-1",
      GEMINI_ULTRA_REDIRECT_URI,
      key,
      expectedNonce,
      { fetchImpl, now: () => nowMs },
    );

    expect(calls.length).toBe(2);
    expect(calls[0]).toEqual({ grantType: "authorization_code", jti: expectedCodeJti, nonce: undefined });
    expect(calls[1]!.grantType).toBe("refresh_token");
    expect(calls[1]!.nonce).toBe("nonce-from-exchange");
    expect(result.accessToken).toBe("SYNTHETIC_FIXTURE_refreshed_at");
    expect(result.refreshToken).toBe("ultra-rt-1");
    expect(result.dpopNonce).toBe("nonce-from-refresh");
    expect(result.email).toBe("ultra@example.com");
    expect(result.sub).toBe("sub-12345");
  });

  test("exchangeUltraAuthorizationCode rejects missing peruserquota scope or mismatched id_token nonce", async () => {
    const key = await generateDpopKey();
    const nowMs = 1_700_000_000_000;

    const missingScopeFetch: FetchLike = async () => new Response(JSON.stringify({
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
      scope: "openid email profile",
      id_token: fakeIdToken({ iss: "https://accounts.google.com", aud: "cid", nonce: "n1", exp: Math.floor(nowMs / 1000) + 600 }),
    }), { status: 200 });

    await expect(
      exchangeUltraAuthorizationCode({ clientId: "cid", clientSecret: "sec" }, "code", "v", GEMINI_ULTRA_REDIRECT_URI, key, "n1", { fetchImpl: missingScopeFetch, now: () => nowMs }),
    ).rejects.toThrow("peruserquota");

    const badNonceFetch: FetchLike = async () => new Response(JSON.stringify({
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
      scope: `openid ${GEMINI_ULTRA_REQUIRED_SCOPE}`,
      id_token: fakeIdToken({ iss: "https://accounts.google.com", aud: "cid", nonce: "wrong", exp: Math.floor(nowMs / 1000) + 600 }),
    }), { status: 200 });

    await expect(
      exchangeUltraAuthorizationCode({ clientId: "cid", clientSecret: "sec" }, "code", "v", GEMINI_ULTRA_REDIRECT_URI, key, "n1", { fetchImpl: badNonceFetch, now: () => nowMs }),
    ).rejects.toThrow("nonce");
  });

  test("GeminiGrant supports google-ai-plan without projectId and persists updated dpopNonce on refresh", async () => {
    const root = await mkdtemp(join(tmpdir(), "ais-ultra-grant-"));
    try {
      const key = await generateDpopKey();
      const nowMs = 1_700_000_000_000;
      const grant: GeminiGrant = {
        route: "google-ai-plan",
        accessToken: "old-at",
        refreshToken: "ultra-rt",
        expiresAt: nowMs + 60_000,
        dpopKey: key,
        dpopNonce: "nonce-1",
        sub: "sub-1",
        email: "ultra@example.com",
        tier: { id: "google-ai-ultra", name: "Google AI Ultra" },
        mintedAt: nowMs - 3_600_000,
      };
      await writeGeminiGrant("ultra-acct", grant, root);

      const loaded = await readGeminiGrant("ultra-acct", root);
      expect(loaded?.route).toBe("google-ai-plan");
      expect(loaded?.projectId).toBeUndefined();
      expect(loaded?.dpopNonce).toBe("nonce-1");

      // Missing dpopKey is rejected for google-ai-plan.
      expect(parseGeminiGrant(JSON.stringify({ ...grant, dpopKey: undefined }))).toBeUndefined();

      const status = await geminiLoginStatus("ultra-acct", root, nowMs);
      expect(status?.route).toBe("google-ai-plan");
      expect(status?.state).toBe("ok");

      const refreshed = await ensureFreshGeminiGrant("ultra-acct", {
        root,
        now: () => nowMs,
        client: { clientId: "cid", clientSecret: "csec" },
        fetchImpl: async (_url, init) => {
          const dpop = new Headers(init?.headers).get("DPoP");
          expect(dpop).toBeTruthy();
          const { payload } = decodeJwtParts(dpop!);
          expect(payload.nonce).toBe("nonce-1");
          return new Response(JSON.stringify({ access_token: "SYNTHETIC_FIXTURE_new_ultra_at", expires_in: 3600 }), {
            status: 200,
            headers: { "dpop-nonce": "nonce-2" },
          });
        },
      });
      expect(refreshed.accessToken).toBe("SYNTHETIC_FIXTURE_new_ultra_at");
      expect(refreshed.dpopNonce).toBe("nonce-2");
      const persisted = await readGeminiGrant("ultra-acct", root);
      expect(persisted?.dpopNonce).toBe("nonce-2");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
