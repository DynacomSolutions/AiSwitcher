import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_USER_AGENT,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  GeminiLoginError,
  generatePkce,
  loadCodeAssist,
  loadGeminiClient,
  parseLoadCodeAssist,
  parsePastedCode,
  refreshAccessToken,
  type GeminiClient,
} from "../../src/identities/gemini-oauth.ts";

const CLIENT: GeminiClient = { clientId: "client-id-SYNTHETIC_FIXTURE", clientSecret: "client-secret-SYNTHETIC_FIXTURE" };
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const code = async (fn: () => unknown): Promise<string | undefined> => {
  try {
    await fn();
    return undefined;
  } catch (err) {
    return err instanceof GeminiLoginError ? err.code : "other";
  }
};

describe("PKCE and the authorise URL", () => {
  test("the challenge is the S256 of the verifier and the URL carries every field", () => {
    const pkce = generatePkce();
    expect(pkce.challenge).toBe(createHash("sha256").update(pkce.verifier).digest("base64url"));
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
    const url = new URL(buildAuthorizeUrl(CLIENT.clientId, pkce));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = url.searchParams;
    expect(q.get("client_id")).toBe(CLIENT.clientId);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(q.get("code_challenge")).toBe(pkce.challenge);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("state")).toBe(pkce.state);
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    expect(q.get("scope")?.split(" ")).toEqual([
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/cclog",
      "https://www.googleapis.com/auth/experimentsandconfigs",
      "openid",
      "https://www.googleapis.com/auth/aicode",
    ]);
    expect(url.toString()).not.toContain(pkce.verifier);
    expect(url.toString()).not.toContain("client_secret");
  });

  test("two flows never share a state or verifier", () => {
    const a = generatePkce();
    const b = generatePkce();
    expect(a.state).not.toBe(b.state);
    expect(a.verifier).not.toBe(b.verifier);
  });
});

describe("paste-back parsing", () => {
  const state = "state-SYNTHETIC_FIXTURE";
  test("the full redirect address gives its code", () => {
    expect(parsePastedCode(`${ANTIGRAVITY_REDIRECT_URI}?state=${state}&code=4%2Fcode-SYNTHETIC_FIXTURE&scope=x`, state)).toBe("4/code-SYNTHETIC_FIXTURE");
    expect(parsePastedCode(`  ${ANTIGRAVITY_REDIRECT_URI}?code=abc&state=${state}  `, state)).toBe("abc");
  });
  test("a bare code is accepted", () => {
    expect(parsePastedCode("  4-code-SYNTHETIC_FIXTURE_abc  ", state)).toBe("4-code-SYNTHETIC_FIXTURE_abc");
  });
  test("a wrong state is refused and the message does not echo the paste", async () => {
    const pasted = `${ANTIGRAVITY_REDIRECT_URI}?state=other&code=secret-code-SYNTHETIC_FIXTURE`;
    expect(await code(() => parsePastedCode(pasted, state))).toBe("state_mismatch");
    try {
      parsePastedCode(pasted, state);
    } catch (err) {
      expect((err as Error).message).not.toContain("secret-code");
    }
  });
  test("a missing state, a duplicate state, a missing code and a refused sign-in are refused", async () => {
    expect(await code(() => parsePastedCode(`${ANTIGRAVITY_REDIRECT_URI}?code=abc`, state))).toBe("state_mismatch");
    expect(await code(() => parsePastedCode(`${ANTIGRAVITY_REDIRECT_URI}?state=${state}&state=${state}&code=abc`, state))).toBe("state_mismatch");
    expect(await code(() => parsePastedCode(`${ANTIGRAVITY_REDIRECT_URI}?state=${state}`, state))).toBe("missing_code");
    expect(await code(() => parsePastedCode(`${ANTIGRAVITY_REDIRECT_URI}?state=${state}&error=access_denied`, state))).toBe("denied");
  });
  test("a foreign address, an empty paste and a mangled code are refused", async () => {
    expect(await code(() => parsePastedCode(`https://example.com/oauth-callback?state=${state}&code=abc`, state))).toBe("invalid_paste");
    expect(await code(() => parsePastedCode("http://localhost:51121/other?state=x&code=abc", state))).toBe("invalid_paste");
    expect(await code(() => parsePastedCode("   ", state))).toBe("invalid_paste");
    expect(await code(() => parsePastedCode("abc def", state))).toBe("invalid_paste");
    expect(await code(() => parsePastedCode("//evil/abc", state))).toBe("invalid_paste");
  });
});

describe("token endpoint", () => {
  test("the code exchange sends the verifier, redirect and client, and returns the token set", async () => {
    let seen: URLSearchParams | undefined;
    let url = "";
    const fetchImpl = async (u: string, init?: RequestInit): Promise<Response> => {
      url = u;
      seen = new URLSearchParams(String(init?.body));
      return json(200, { access_token: "access-SYNTHETIC_FIXTURE", refresh_token: "refresh-SYNTHETIC_FIXTURE", expires_in: 3599 });
    };
    const out = await exchangeAuthorizationCode(CLIENT, "code-SYNTHETIC_FIXTURE", "verifier-SYNTHETIC_FIXTURE", { fetchImpl, now: () => 1_000 });
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(seen!)).toEqual({
      grant_type: "authorization_code",
      client_id: CLIENT.clientId,
      client_secret: CLIENT.clientSecret,
      code: "code-SYNTHETIC_FIXTURE",
      code_verifier: "verifier-SYNTHETIC_FIXTURE",
      redirect_uri: ANTIGRAVITY_REDIRECT_URI,
    });
    expect(out).toEqual({ accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", expiresAt: 1_000 + 3_599_000 });
  });

  test("invalid_grant on the exchange reads as an expired or used code, and no message holds a secret", async () => {
    const fetchImpl = async () => json(400, { error: "invalid_grant", error_description: "Bad Request" });
    try {
      await exchangeAuthorizationCode(CLIENT, "code-SYNTHETIC_FIXTURE", "verifier-SYNTHETIC_FIXTURE", { fetchImpl });
      throw new Error("expected a rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(GeminiLoginError);
      expect((err as GeminiLoginError).code).toBe("expired_code");
      for (const secret of [CLIENT.clientSecret, "code-SYNTHETIC_FIXTURE", "verifier-SYNTHETIC_FIXTURE"]) expect((err as Error).message).not.toContain(secret);
    }
  });

  test("another failure is exchange_failed with the status; a network error is unreachable", async () => {
    expect(await code(() => exchangeAuthorizationCode(CLIENT, "c", "v", { fetchImpl: async () => json(401, { error: "invalid_client" }) }))).toBe("exchange_failed");
    expect(await code(() => exchangeAuthorizationCode(CLIENT, "c", "v", { fetchImpl: async () => { throw new Error("boom"); } }))).toBe("unreachable");
    expect(await code(() => exchangeAuthorizationCode(CLIENT, "c", "v", { fetchImpl: async () => json(200, { expires_in: 5 }) }))).toBe("exchange_failed");
  });

  test("a refresh keeps the old refresh token when Google sends none, and takes a new one when it does", async () => {
    let body: URLSearchParams | undefined;
    const fetchImpl = async (_u: string, init?: RequestInit) => {
      body = new URLSearchParams(String(init?.body));
      return json(200, { access_token: "access2-SYNTHETIC_FIXTURE", expires_in: 3600 });
    };
    const out = await refreshAccessToken(CLIENT, "refresh-SYNTHETIC_FIXTURE", { fetchImpl, now: () => 5 });
    expect(Object.fromEntries(body!)).toEqual({ grant_type: "refresh_token", client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret, refresh_token: "refresh-SYNTHETIC_FIXTURE" });
    expect(out.refreshToken).toBeUndefined();
    expect(out.expiresAt).toBe(5 + 3_600_000);
    const rotated = await refreshAccessToken(CLIENT, "r", { fetchImpl: async () => json(200, { access_token: "a-SYNTHETIC_FIXTURE", refresh_token: "r2-SYNTHETIC_FIXTURE", expires_in: 10 }) });
    expect(rotated.refreshToken).toBe("r2-SYNTHETIC_FIXTURE");
  });

  test("invalid_grant on a refresh is the dead-login code", async () => {
    expect(await code(() => refreshAccessToken(CLIENT, "r", { fetchImpl: async () => json(400, { error: "invalid_grant" }) }))).toBe("invalid_grant");
  });
});

describe("loadCodeAssist", () => {
  test("the project is read as a string or as { id }, with the paid tier before the current one", () => {
    expect(parseLoadCodeAssist({ cloudaicompanionProject: "proj-a" })).toEqual({ projectId: "proj-a" });
    expect(parseLoadCodeAssist({ cloudaicompanionProject: { id: "proj-b" }, currentTier: { id: "free-tier" }, paidTier: { id: "g1-ultra-tier", name: "Google One AI Ultra" } })).toEqual({
      projectId: "proj-b",
      tier: { id: "g1-ultra-tier", name: "Google One AI Ultra" },
    });
    expect(parseLoadCodeAssist({ cloudaicompanionProject: { id: "proj-c" }, currentTier: { id: "standard-tier" } })?.tier).toEqual({ id: "standard-tier" });
    expect(parseLoadCodeAssist({ cloudaicompanionProject: "" })).toBeUndefined();
    expect(parseLoadCodeAssist({ cloudaicompanionProject: {} })).toBeUndefined();
    expect(parseLoadCodeAssist(null)).toBeUndefined();
  });

  test("the request is the ANTIGRAVITY metadata call on the daily host first", async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null; agent: string | null }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      calls.push({ url, body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization"), agent: new Headers(init?.headers).get("user-agent") });
      return json(200, { cloudaicompanionProject: { id: "proj-d" } });
    };
    expect(await loadCodeAssist("access-SYNTHETIC_FIXTURE", { fetchImpl })).toEqual({ projectId: "proj-d" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
    expect(calls[0]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    expect(calls[0]!.auth).toBe("Bearer access-SYNTHETIC_FIXTURE");
    expect(calls[0]!.agent).toBe(ANTIGRAVITY_USER_AGENT); // the one proved User-Agent, "antigravity/1.0"
  });

  test("the next host is tried after a server error; the answer of the second host counts", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      urls.push(url);
      return urls.length === 1 ? json(503, { error: "unavailable" }) : json(200, { cloudaicompanionProject: "proj-e" });
    };
    expect((await loadCodeAssist("a", { fetchImpl })).projectId).toBe("proj-e");
    expect(urls.map((u) => new URL(u).host)).toEqual(["daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"]);
  });

  test("403 TOS_VIOLATION and 412 are hard stops: no second host, a plain message", async () => {
    let calls = 0;
    const tos = async () => {
      calls++;
      return json(403, { error: { status: "PERMISSION_DENIED", details: [{ reason: "TOS_VIOLATION" }] } });
    };
    expect(await code(() => loadCodeAssist("a", { fetchImpl: tos }))).toBe("tos_violation");
    expect(calls).toBe(1);
    calls = 0;
    const suspended = async () => {
      calls++;
      return json(412, { error: { status: "FAILED_PRECONDITION", message: "Google has suspended Antigravity access" } });
    };
    try {
      await loadCodeAssist("a", { fetchImpl: suspended });
      throw new Error("expected a rejection");
    } catch (err) {
      expect((err as GeminiLoginError).code).toBe("precondition_failed");
      expect((err as Error).message).toContain("suspended");
    }
    expect(calls).toBe(1);
  });

  test("a plain 403 without TOS_VIOLATION is not a ban; no project is project_missing", async () => {
    expect(await code(() => loadCodeAssist("a", { fetchImpl: async () => json(403, { error: "nope" }), hosts: ["https://one.example.com"] }))).toBe("exchange_failed");
    expect(await code(() => loadCodeAssist("a", { fetchImpl: async () => json(200, {}), hosts: ["https://one.example.com"] }))).toBe("project_missing");
  });
});

describe("OAuth client configuration", () => {
  test("the environment wins, then the config file; neither gives client_unconfigured without a value in the message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-gemini-client-"));
    try {
      const file = join(dir, "gemini-oauth.json");
      expect(await loadGeminiClient({ AIS_GEMINI_OAUTH_CLIENT_ID: "id-env", AIS_GEMINI_OAUTH_CLIENT_SECRET: "secret-env-SYNTHETIC_FIXTURE" }, file)).toEqual({ clientId: "id-env", clientSecret: "secret-env-SYNTHETIC_FIXTURE" });
      await writeFile(file, JSON.stringify({ clientId: "id-file", clientSecret: "secret-file-SYNTHETIC_FIXTURE" }));
      expect(await loadGeminiClient({}, file)).toEqual({ clientId: "id-file", clientSecret: "secret-file-SYNTHETIC_FIXTURE" });
      await rm(file);
      const failure = await loadGeminiClient({ AIS_GEMINI_OAUTH_CLIENT_ID: "id-only-SYNTHETIC_FIXTURE" }, file).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(GeminiLoginError);
      expect((failure as GeminiLoginError).code).toBe("client_unconfigured");
      expect((failure as Error).message).not.toContain("id-only");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
