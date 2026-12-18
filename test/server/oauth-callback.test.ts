import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { ANTIGRAVITY_REDIRECT_URI, type GeminiClient } from "../../src/identities/gemini-oauth.ts";
import type { ToolConfig } from "../../src/identities/types.ts";
import { createApp } from "../../src/server/app.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import { LoginFlowManager, type SpawnedChild } from "../../src/server/login-flows.ts";
import { consoleLoopbackCallbackUrl } from "../../src/server/oauth-callback.ts";
import { HttpError } from "../../src/server/types.ts";

const CLIENT: GeminiClient = {
  clientId: "client-id-SYNTHETIC_FIXTURE",
  clientSecret: "client-secret-SYNTHETIC_FIXTURE",
};
const SECRETS = [
  CLIENT.clientSecret,
  "access-SYNTHETIC_FIXTURE",
  "refresh-SYNTHETIC_FIXTURE",
  "code-SYNTHETIC_FIXTURE",
  "codex-code-SYNTHETIC_FIXTURE",
  "claude-code-SYNTHETIC_FIXTURE",
];
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

class FakeChild {
  readonly writes: string[] = [];
  exited: Promise<number | null | undefined>;
  private resolveExit: (code: number | null | undefined) => void = () => {};
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly stream: ReadableStream<Uint8Array>;
  private readonly encoder = new TextEncoder();

  constructor() {
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
  }

  get stdout(): AsyncIterable<Uint8Array> {
    return this.stream as unknown as AsyncIterable<Uint8Array>;
  }

  get stderr(): AsyncIterable<Uint8Array> {
    return this.stream as unknown as AsyncIterable<Uint8Array>;
  }

  get stdin() {
    return {
      write: (data: string | Uint8Array): number => {
        this.writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
        return data.length;
      },
      end: () => {},
    };
  }

  push(text: string): void {
    this.controller.enqueue(this.encoder.encode(text));
  }

  kill(): void {
    try {
      this.controller.close();
    } catch {
      // Already closed.
    }
    this.resolveExit(null);
  }
}

let root: string;
let now: number;
let calls: Array<{ url: string; body?: string }>;
let tokenAnswer: () => Response;
let codeAssistAnswer: () => Response;

const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
  calls.push({ url, ...(typeof init?.body === "string" ? { body: init.body } : init?.body ? { body: String(init.body) } : {}) });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return tokenAnswer();
  if (url.includes("loadCodeAssist")) return codeAssistAnswer();
  if (url.includes("userinfo")) return json(200, { email: "user@example.com" });
  throw new Error(`unexpected url ${new URL(url).host}`);
};

function makeGeminiManager(): GeminiLoginManager {
  return new GeminiLoginManager({
    now: () => now,
    fetchImpl,
    loadClient: async () => CLIENT,
    excluded: async () => false,
    root,
    resolveIdentity: async (name) => {
      if (name !== "work") throw new HttpError(404, `identity "${name}" is not in any registry`);
      return name;
    },
    persist: async () => ({ ok: true, note: "pushed 1 file" }),
  });
}

function makeToolConfig(toolName: ToolConfig["toolName"]): ToolConfig {
  return {
    toolName,
    realBinaryName: toolName === "zai" ? "crush" : (toolName as ToolConfig["realBinaryName"]),
    envVarName: toolName === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME",
    globalMemoryProjection: toolName === "claude" ? "claude-append-file" : "codex-developer-instructions",
    identitiesJsonPath: join(root, "identities.json"),
    identitiesRootDir: root,
  };
}

async function waitFor(predicate: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const PORT = 47129;
const API_HEADERS = {
  Host: `127.0.0.1:${PORT}`,
  "X-AIS-Console": "1",
  "content-type": "application/json",
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-oauth-callback-"));
  now = 2_000_000_000_000;
  calls = [];
  tokenAnswer = () =>
    json(200, {
      access_token: "access-SYNTHETIC_FIXTURE",
      refresh_token: "refresh-SYNTHETIC_FIXTURE",
      expires_in: 3600,
    });
  codeAssistAnswer = () =>
    json(200, {
      cloudaicompanionProject: { id: "project-SYNTHETIC_FIXTURE" },
      paidTier: { id: "ultra-tier", name: "Google One AI Ultra" },
    });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("consoleLoopbackCallbackUrl", () => {
  test("builds loopback callback URLs and rejects non-loopback or mismatched ports", () => {
    expect(consoleLoopbackCallbackUrl("localhost:47129", 47129)).toBe("http://localhost:47129/auth/callback");
    expect(consoleLoopbackCallbackUrl("127.0.0.1:47129", 47129)).toBe("http://127.0.0.1:47129/auth/callback");
    expect(consoleLoopbackCallbackUrl("[::1]:47129", 47129)).toBe("http://[::1]:47129/auth/callback");
    expect(consoleLoopbackCallbackUrl("localhost", 47129)).toBe("http://localhost:47129/auth/callback");
    expect(consoleLoopbackCallbackUrl("localhost:9999", 47129)).toBeUndefined();
    expect(consoleLoopbackCallbackUrl("console.example.test:47129", 47129)).toBeUndefined();
    expect(consoleLoopbackCallbackUrl(undefined, 47129)).toBeUndefined();
  });
});

describe("GET /auth/callback", () => {
  test("completes a Gemini flow automatically on loopback without manual paste or bearer token", async () => {
    const gemini = makeGeminiManager();
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: gemini,
    });

    const startedRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({ tool: "gemini", identity: "work", redirectToConsole: true }),
    });
    expect(startedRes.status).toBe(200);
    const { flow } = (await startedRes.json()) as { flow: { flowId: string; authUrl: string; directCallback?: boolean; acceptsPaste: boolean } };
    expect(flow.directCallback).toBe(true);
    expect(flow.acceptsPaste).toBe(true);

    const authUrl = new URL(flow.authUrl);
    const state = authUrl.searchParams.get("state")!;
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${PORT}/auth/callback`);

    // Provider redirects the browser directly to /auth/callback (no Authorization or X-AIS-Console header).
    const cbRes = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(cbRes.status).toBe(200);
    expect(cbRes.headers.get("Cache-Control")).toBe("no-store");
    expect(cbRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(cbRes.headers.get("X-Frame-Options")).toBe("DENY");

    const html = await cbRes.text();
    expect(html).toContain("Sign-in complete");
    expect(html).toContain("ais-oauth-callback");
    expect(html).toContain('href="/auth"');
    expect(html).toContain("history.replaceState");
    for (const secret of [...SECRETS, state]) expect(html).not.toContain(secret);

    const exchange = new URLSearchParams(calls.find((c) => c.url.includes("oauth2.googleapis.com"))!.body);
    expect(exchange.get("redirect_uri")).toBe(`http://127.0.0.1:${PORT}/auth/callback`);
    expect(exchange.get("code")).toBe("code-SYNTHETIC_FIXTURE");

    expect(gemini.get(flow.flowId).status).toBe("completed");
    expect((await readGeminiGrant("work", root))?.refreshToken).toBe("refresh-SYNTHETIC_FIXTURE");

    // Replaying the same callback is rejected (single-use state).
    const replay = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(replay.status).toBe(409);
  });

  test("rejects missing, duplicate, unknown, denied, expired and disallowed-host callbacks", async () => {
    const gemini = makeGeminiManager();
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: gemini,
    });

    // Disallowed Host header is rejected with 403 (DNS-rebinding guard).
    const badHost = await app.request("/auth/callback?state=abc&code=code-SYNTHETIC_FIXTURE", {
      headers: { Host: `evil.example.com:${PORT}` },
    });
    expect(badHost.status).toBe(403);

    // Missing state -> 400.
    const noState = await app.request("/auth/callback?code=code-SYNTHETIC_FIXTURE", {
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    expect(noState.status).toBe(400);

    // Unknown state -> 400.
    const unknown = await app.request("/auth/callback?state=unknown-state&code=code-SYNTHETIC_FIXTURE", {
      headers: { Host: `127.0.0.1:${PORT}` },
    });
    expect(unknown.status).toBe(400);
    expect(await unknown.text()).toContain("Unknown or expired sign-in");

    // Start a flow and test duplicate state, error=access_denied, and missing code.
    const started = await gemini.start("work", { redirectUri: `http://127.0.0.1:${PORT}/auth/callback` });
    const state = new URL(started.authUrl!).searchParams.get("state")!;

    const dupState = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&state=other&code=code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(dupState.status).toBe(400);

    const denied = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&error=access_denied`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(denied.status).toBe(400);
    expect(gemini.get(started.flowId).status).toBe("waiting");

    const missingCode = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(missingCode.status).toBe(400);
    expect(gemini.get(started.flowId).status).toBe("waiting");

    // Expired flow -> 400 and nothing stored.
    now += 15 * 60_000 + 1;
    const expired = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(expired.status).toBe(400);
    expect(await readGeminiGrant("work", root)).toBeUndefined();
  });

  test("falls back to ANTIGRAVITY_REDIRECT_URI on non-loopback allowed vhost and keeps manual paste working", async () => {
    const gemini = makeGeminiManager();
    const app = createApp({
      token: "t",
      port: PORT,
      allowedHosts: new Set(["console.example.test"]),
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: gemini,
    });

    const startedRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: { Host: `console.example.test:${PORT}`, "X-AIS-Console": "1", "content-type": "application/json" },
      body: JSON.stringify({ tool: "gemini", identity: "work", redirectToConsole: true }),
    });
    expect(startedRes.status).toBe(200);
    const { flow } = (await startedRes.json()) as { flow: { flowId: string; authUrl: string; directCallback?: boolean; acceptsPaste: boolean } };
    expect(flow.directCallback).toBeUndefined();
    expect(flow.acceptsPaste).toBe(true);
    const authUrl = new URL(flow.authUrl);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(ANTIGRAVITY_REDIRECT_URI);

    const state = authUrl.searchParams.get("state")!;
    const submitRes = await app.request(`/api/auth/flows/${flow.flowId}/submit`, {
      method: "POST",
      headers: { Host: `console.example.test:${PORT}`, "X-AIS-Console": "1", "content-type": "application/json" },
      body: JSON.stringify({ code: `${ANTIGRAVITY_REDIRECT_URI}?state=${state}&code=code-SYNTHETIC_FIXTURE` }),
    });
    expect(submitRes.status).toBe(200);
    expect(((await submitRes.json()) as { status: string }).status).toBe("completed");
  });

  test("manual paste fallback still works when a Gemini flow uses direct Console callback", async () => {
    const gemini = makeGeminiManager();
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: gemini,
    });

    const startedRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({ tool: "gemini", identity: "work", redirectToConsole: true }),
    });
    const { flow } = (await startedRes.json()) as { flow: { flowId: string; authUrl: string } };
    const state = new URL(flow.authUrl).searchParams.get("state")!;

    const submitRes = await app.request(`/api/auth/flows/${flow.flowId}/submit`, {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({ code: `http://127.0.0.1:${PORT}/auth/callback?state=${state}&code=code-SYNTHETIC_FIXTURE` }),
    });
    expect(submitRes.status).toBe(200);
    expect(((await submitRes.json()) as { status: string }).status).toBe("completed");
  });

  test("surfaces token-exchange failure cleanly on /auth/callback without leaking secrets", async () => {
    tokenAnswer = () => json(400, { error: "invalid_grant" });
    const gemini = makeGeminiManager();
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      geminiLogins: gemini,
    });

    const started = await gemini.start("work", { redirectUri: `http://127.0.0.1:${PORT}/auth/callback` });
    const state = new URL(started.authUrl!).searchParams.get("state")!;

    const cbRes = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(cbRes.status).toBe(400);
    const html = await cbRes.text();
    expect(html).toContain("Sign-in failed");
    expect(html).toContain("ais-oauth-callback");
    for (const secret of [...SECRETS, state]) expect(html).not.toContain(secret);
    expect(gemini.get(started.flowId).status).toBe("failed");
  });

  test("completes an active Codex browser flow matched by state via /auth/callback", async () => {
    const exchanged: Array<{ url: string; body: string }> = [];
    const loginFlows = new LoginFlowManager({
      pollIntervalMs: 5,
      resolveIdentity: async () => ({
        cfg: makeToolConfig("codex"),
        configDir: root,
        identityName: "work",
        codexLoginMethod: "browser",
      }),
      fingerprint: async () => undefined,
      oauthFetch: (async (url: string, init?: RequestInit) => {
        exchanged.push({ url, body: String(init?.body ?? "") });
        return Response.json({
          id_token: "id-SYNTHETIC_FIXTURE",
          access_token: "at-SYNTHETIC_FIXTURE-codex",
          refresh_token: "rt-SYNTHETIC_FIXTURE-codex",
        });
      }) as unknown as typeof fetch,
      adoptLogin: async () => undefined,
    });
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      loginFlows,
    });

    const started = await loginFlows.start("codex", "work");
    const state = new URL(started.authUrl!).searchParams.get("state")!;

    const cbRes = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=codex-code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(cbRes.status).toBe(200);
    expect(exchanged).toHaveLength(1);
    expect(exchanged[0]!.url).toBe("https://auth.openai.com/oauth/token");
    const params = new URLSearchParams(exchanged[0]!.body);
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code")).toBe("codex-code-SYNTHETIC_FIXTURE");
    expect(params.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(loginFlows.get(started.flowId).status).toBe("completed");

    // Duplicate callback is rejected.
    const dup = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=codex-code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(dup.status).toBe(409);

    loginFlows.stop();
  });

  test("completes an active Claude flow matched by state via /auth/callback", async () => {
    const receivedCodes: string[] = [];
    const loginFlows = new LoginFlowManager({
      pollIntervalMs: 5,
      resolveIdentity: async () => ({
        cfg: makeToolConfig("claude"),
        configDir: root,
        identityName: "work",
      }),
      fingerprint: async () => undefined,
      oauthFetch: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
        if (body.code) receivedCodes.push(body.code);
        return Response.json({
          access_token: "at-SYNTHETIC_FIXTURE-cb",
          refresh_token: "rt-SYNTHETIC_FIXTURE-cb",
          expires_in: 3600,
          scope: "user:profile user:inference user:voice",
        });
      }) as unknown as typeof fetch,
      adoptLogin: async () => undefined,
    });
    const app = createApp({
      token: "t",
      port: PORT,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      loginFlows,
    });

    const started = await loginFlows.start("claude", "work");
    const state = new URL(started.authUrl!).searchParams.get("state")!;

    const cbRes = await app.request(
      `/auth/callback?state=${encodeURIComponent(state)}&code=claude-code-SYNTHETIC_FIXTURE`,
      { headers: { Host: `127.0.0.1:${PORT}` } },
    );
    expect(cbRes.status).toBe(200);
    expect(receivedCodes).toEqual(["claude-code-SYNTHETIC_FIXTURE"]);
    expect(loginFlows.get(started.flowId).status).toBe("completed");

    loginFlows.stop();
  });
});
