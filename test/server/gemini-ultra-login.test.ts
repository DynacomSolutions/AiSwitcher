import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GEMINI_TOKEN_URL,
  GEMINI_ULTRA_REDIRECT_URI,
  GEMINI_ULTRA_REQUIRED_SCOPE,
  generateDpopKey,
  type FetchLike,
} from "../../src/identities/gemini-oauth.ts";
import { readGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import { createApp } from "../../src/server/app.ts";

function fakeIdToken(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("GeminiLoginManager google-ai-plan flow and API routes", () => {
  test("start + submit completes Google AI Ultra flow, skips loadCodeAssist, persists dpopKey + dpopNonce, and labels route in authEntries", async () => {
    const root = await mkdtemp(join(tmpdir(), "ais-ultra-login-"));
    try {
      const nowMs = 1_700_000_000_000;
      const dpopKey = await generateDpopKey();
      const urlsCalled: string[] = [];

      const fetchImpl: FetchLike = async (url, init) => {
        urlsCalled.push(url);
        expect(url).toBe(GEMINI_TOKEN_URL);
        expect(new Headers(init?.headers).get("DPoP")).toBeTruthy();
        const form = new URLSearchParams(init?.body as URLSearchParams);
        if (form.get("grant_type") === "authorization_code") {
          return new Response(JSON.stringify({
            access_token: "init-at",
            refresh_token: "ultra-rt-1",
            expires_in: 3600,
            scope: `openid email profile ${GEMINI_ULTRA_REQUIRED_SCOPE}`,
            id_token: fakeIdToken({
              iss: "https://accounts.google.com",
              aud: "ultra-client-id",
              nonce: "fixed-nonce",
              exp: Math.floor(nowMs / 1000) + 3600,
              email: "ultra-user@example.com",
              sub: "sub-ultra-1",
            }),
          }), { status: 200, headers: { "dpop-nonce": "nonce-init" } });
        }
        return new Response(JSON.stringify({
          access_token: "SYNTHETIC_FIXTURE_fresh_ultra_at",
          expires_in: 3600,
        }), { status: 200, headers: { "dpop-nonce": "nonce-refreshed" } });
      };

      const mgr = new GeminiLoginManager({
        root,
        now: () => nowMs,
        resolveIdentity: async (name) => name,
        excluded: async () => false,
        registered: async () => [],
        loadUltraClient: async () => ({ clientId: "ultra-client-id", clientSecret: "SYNTHETIC_FIXTURE_ultra_secret" }),
        generateDpopKey: async () => dpopKey,
        nonce: () => "fixed-nonce",
        fetchImpl,
        persist: async () => ({ ok: true, note: "stored" }),
      });

      const flow = await mgr.start("ultra-acct", { route: "google-ai-plan" });
      expect(flow.status).toBe("waiting");
      const authUrl = new URL(flow.authUrl!);
      expect(authUrl.searchParams.get("client_id")).toBe("ultra-client-id");
      expect(authUrl.searchParams.get("redirect_uri")).toBe(GEMINI_ULTRA_REDIRECT_URI);
      expect(authUrl.searchParams.get("nonce")).toBe("fixed-nonce");
      expect(authUrl.searchParams.get("scope")).toContain(GEMINI_ULTRA_REQUIRED_SCOPE);

      const state = authUrl.searchParams.get("state")!;
      const done = await mgr.submit(flow.flowId, `${GEMINI_ULTRA_REDIRECT_URI}?code=test-code&state=${state}`);
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
      expect(urlsCalled).toEqual([GEMINI_TOKEN_URL, GEMINI_TOKEN_URL]);

      const grant = await readGeminiGrant("ultra-acct", root);
      expect(grant?.route).toBe("google-ai-plan");
      expect(grant?.accessToken).toBe("SYNTHETIC_FIXTURE_fresh_ultra_at");
      expect(grant?.refreshToken).toBe("ultra-rt-1");
      expect(grant?.dpopKey).toEqual(dpopKey);
      expect(grant?.dpopNonce).toBe("nonce-refreshed");
      expect(grant?.email).toBe("ultra-user@example.com");
      expect(grant?.sub).toBe("sub-ultra-1");
      expect(grant?.tier).toEqual({ id: "google-ai-ultra", name: "Google AI Ultra" });
      expect(grant?.projectId).toBeUndefined();

      const entries = await mgr.authEntries();
      expect(entries.length).toBe(1);
      expect(entries[0]!.route).toBe("google-ai-plan");
      expect(entries[0]!.detail).toContain("Google AI Ultra");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("POST /api/auth/login forwards route=google-ai-plan and rejects invalid route", async () => {
    const seen: Array<{ identity: string; route?: string }> = [];
    const headers = { Host: "127.0.0.1:47129", "content-type": "application/json", "X-AIS-Console": "1" };
    const app = createApp({
      token: "t",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: {
        has: () => false,
        list: () => [],
        get: () => { throw new Error("unused"); },
        start: async (identity, opts) => {
          seen.push({ identity, ...(opts?.route ? { route: opts.route } : {}) });
          return {
            flowId: "f1",
            toolName: "gemini",
            identity,
            status: "waiting",
            mode: "oauth",
            authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
            acceptsPaste: true,
            startedAt: "2026-12-12T00:00:00Z",
            updatedAt: "2026-12-12T00:00:00Z",
          };
        },
        submit: async () => { throw new Error("unused"); },
        cancel: () => { throw new Error("unused"); },
        authEntries: async () => [],
      },
    });

    const ok = await app.request("/api/auth/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "gemini", identity: "ultra-acct", route: "google-ai-plan" }),
    });
    expect(ok.status).toBe(200);
    expect(seen).toEqual([{ identity: "ultra-acct", route: "google-ai-plan" }]);

    const bad = await app.request("/api/auth/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ tool: "gemini", identity: "ultra-acct", route: "bogus" }),
    });
    expect(bad.status).toBe(400);
  });
});
