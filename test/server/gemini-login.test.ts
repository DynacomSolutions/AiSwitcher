import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFreshGeminiGrant, geminiFingerprint, readGeminiBlocked, readGeminiGrant, readGeminiRevoked, writeGeminiGrant, writeGeminiRevoked } from "../../src/identities/gemini-grant.ts";
import { ANTIGRAVITY_REDIRECT_URI, type GeminiClient } from "../../src/identities/gemini-oauth.ts";
import { createApp } from "../../src/server/app.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import { replacedMarkerPath } from "../../src/gateway/login-replaced.ts";
import { HttpError } from "../../src/server/types.ts";

const CLIENT: GeminiClient = { clientId: "client-id-SYNTHETIC_FIXTURE", clientSecret: "client-secret-SYNTHETIC_FIXTURE" };
const SECRETS = [CLIENT.clientSecret, "access-SYNTHETIC_FIXTURE", "refresh-SYNTHETIC_FIXTURE", "code-SYNTHETIC_FIXTURE"];
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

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

function manager(over: Partial<ConstructorParameters<typeof GeminiLoginManager>[0]> = {}, pushes: string[] = []): GeminiLoginManager {
  return new GeminiLoginManager({
    now: () => now,
    fetchImpl,
    loadClient: async () => CLIENT,
    excluded: async () => false,
    root,
    resolveIdentity: async (name) => {
      if (name !== "psychozone") throw new HttpError(404, `identity "${name}" is not in any registry`);
      return name;
    },
    persist: async (identity) => {
      pushes.push(identity);
      return { ok: true, note: "pushed 1 file" };
    },
    ...over,
  });
}

const stateOf = (authUrl: string): string => new URL(authUrl).searchParams.get("state")!;
const redirect = (state: string, code = "code-SYNTHETIC_FIXTURE"): string => `${ANTIGRAVITY_REDIRECT_URI}?state=${state}&code=${code}&scope=x`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-gemini-login-"));
  now = 2_000_000_000_000;
  calls = [];
  tokenAnswer = () => json(200, { access_token: "access-SYNTHETIC_FIXTURE", refresh_token: "refresh-SYNTHETIC_FIXTURE", expires_in: 3600 });
  codeAssistAnswer = () => json(200, { cloudaicompanionProject: { id: "project-SYNTHETIC_FIXTURE" }, paidTier: { id: "ultra-tier", name: "Google One AI Ultra" } });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("GeminiLoginManager", () => {
  test("a full sign-in: start, paste the address, the grant is stored and pushed, nothing secret is in the flow", async () => {
    const pushes: string[] = [];
    const m = manager({}, pushes);
    const started = await m.start("psychozone");
    expect(started).toMatchObject({ toolName: "gemini", identity: "psychozone", status: "waiting", mode: "oauth", acceptsPaste: true });
    expect(started.authUrl).toContain("code_challenge_method=S256");
    expect(started.authUrl).not.toContain(CLIENT.clientSecret);

    const done = await m.submit(started.flowId, redirect(stateOf(started.authUrl!)));
    expect(done.status).toBe("completed");
    expect(done.endedAt).toBeDefined();
    expect(done.gateway?.outcome).toBe("adopted");
    expect(pushes).toEqual(["psychozone"]);

    const grant = await readGeminiGrant("psychozone", root);
    expect(grant).toMatchObject({ accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", projectId: "project-SYNTHETIC_FIXTURE", tier: { id: "ultra-tier", name: "Google One AI Ultra" }, email: "user@example.com", mintedAt: now, expiresAt: now + 3_600_000 });
    // The exchange used the verifier of this flow (PKCE) and the paste's code.
    const exchange = new URLSearchParams(calls.find((c) => c.url.includes("oauth2.googleapis.com"))!.body);
    expect(exchange.get("code")).toBe("code-SYNTHETIC_FIXTURE");
    expect(exchange.get("code_verifier")?.length).toBeGreaterThanOrEqual(43);
    expect(calls.find((c) => c.url.includes("loadCodeAssist"))!.body).toBe(JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }));

    // The flow DTO, the list and the log lines hold no token, code, verifier or client secret.
    const everything = JSON.stringify([done, m.list(), m.get(started.flowId), await m.authEntries()]);
    for (const secret of [...SECRETS, exchange.get("code_verifier")!]) expect(everything).not.toContain(secret);
    expect(everything).toContain(geminiFingerprint("refresh-SYNTHETIC_FIXTURE"));
  });

  test("a bare code works", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    expect((await m.submit(f.flowId, "  code-SYNTHETIC_FIXTURE ")).status).toBe("completed");
  });

  test("a wrong state is a 400, leaves the flow open, and the right paste then works", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    const err = await m.submit(f.flowId, redirect("other-state")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect((err as Error).message).toContain("state mismatch");
    expect(m.get(f.flowId).status).toBe("waiting");
    expect(calls).toHaveLength(0);
    expect((await m.submit(f.flowId, redirect(stateOf(f.authUrl!)))).status).toBe("completed");
  });

  test("a flow is single use: a second paste is refused, even while the first exchange runs", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url.includes("oauth2.googleapis.com")) await gate;
      return fetchImpl(url, init);
    };
    const m = manager({ fetchImpl: slow });
    const f = await m.start("psychozone");
    const first = m.submit(f.flowId, redirect(stateOf(f.authUrl!)));
    const second = await m.submit(f.flowId, redirect(stateOf(f.authUrl!))).catch((e: unknown) => e);
    expect((second as HttpError).status).toBe(409);
    release();
    expect((await first).status).toBe("completed");
    expect(calls.filter((c) => c.url.includes("oauth2.googleapis.com"))).toHaveLength(1);
    const after = await m.submit(f.flowId, redirect(stateOf(f.authUrl!))).catch((e: unknown) => e);
    expect((after as HttpError).status).toBe(409);
  });

  test("the flow times out after 15 minutes and a late paste cannot sign in", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    now += 15 * 60_000 + 1;
    expect(m.get(f.flowId)).toMatchObject({ status: "failed", errorCode: "expired_flow", acceptsPaste: false });
    expect((await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE").catch((e: unknown) => e)) as HttpError).toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(0);
    expect(await readGeminiGrant("psychozone", root)).toBeUndefined();
  });

  test("an expired or used code is a failed flow with the code expired_code and nothing stored", async () => {
    tokenAnswer = () => json(400, { error: "invalid_grant" });
    const m = manager();
    const f = await m.start("psychozone");
    const done = await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect(done).toMatchObject({ status: "failed", errorCode: "expired_code" });
    expect(done.error).toContain("start again");
    expect(await readGeminiGrant("psychozone", root)).toBeUndefined();
  });

  test("TOS_VIOLATION and 412 at loadCodeAssist fail the flow with their code and store nothing", async () => {
    codeAssistAnswer = () => json(403, { error: { details: [{ reason: "TOS_VIOLATION" }] } });
    let m = manager();
    let f = await m.start("psychozone");
    expect(await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE")).toMatchObject({ status: "failed", errorCode: "tos_violation" });
    codeAssistAnswer = () => json(412, { error: { message: "Google has suspended Antigravity access" } });
    m = manager();
    f = await m.start("psychozone");
    const done = await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect(done).toMatchObject({ status: "failed", errorCode: "precondition_failed" });
    expect(done.error).toContain("suspended");
    expect(await readGeminiGrant("psychozone", root)).toBeUndefined();
  });

  test("a response without a refresh token fails with a clear reason", async () => {
    tokenAnswer = () => json(200, { access_token: "access-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const m = manager();
    const f = await m.start("psychozone");
    expect(await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE")).toMatchObject({ status: "failed", errorCode: "no_refresh_token" });
  });

  test("a store that refuses the login is shown as an error on a completed sign-in, never silent", async () => {
    const m = manager({ persist: async () => ({ ok: false, note: "no store config in this process" }) });
    const f = await m.start("psychozone");
    const done = await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect(done.status).toBe("completed");
    expect(done.gateway?.outcome).toBe("error");
    expect(done.note).toContain("no store config");
  });

  test("start refuses an unknown identity, a second running flow, and a missing client (503)", async () => {
    const m = manager();
    expect(((await m.start("ghost").catch((e: unknown) => e)) as HttpError).status).toBe(404);
    await m.start("psychozone");
    expect(((await m.start("psychozone").catch((e: unknown) => e)) as HttpError).status).toBe(409);
    const unconfigured = manager({ loadClient: async () => { throw new (await import("../../src/identities/gemini-oauth.ts")).GeminiLoginError("client_unconfigured", "the Google One AI OAuth client is not configured"); } });
    expect(((await unconfigured.start("psychozone").catch((e: unknown) => e)) as HttpError).status).toBe(503);
  });

  test("cancel ends a waiting flow and frees the identity", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    expect(m.cancel(f.flowId).status).toBe("cancelled");
    expect((await m.start("psychozone")).status).toBe("waiting");
  });

  test("a dead login shows on the Auth list as expired with a sign-in action", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect((await m.authEntries())[0]).toMatchObject({ toolName: "gemini", identity: "psychozone", state: "ok", fixable: ["login"] });
    await writeGeminiRevoked("psychozone", "refresh-SYNTHETIC_FIXTURE", "invalid_grant", () => new Date(now), root);
    const [entry] = await m.authEntries();
    expect(entry).toMatchObject({ state: "expired", fixable: ["login"] });
    expect(entry!.detail).toContain("sign in again");
    // A new sign-in clears the marker.
    const again = await m.start("psychozone");
    tokenAnswer = () => json(200, { access_token: "access-SYNTHETIC_FIXTURE", refresh_token: "refresh2-SYNTHETIC_FIXTURE", expires_in: 3600 });
    await m.submit(again.flowId, "code-SYNTHETIC_FIXTURE");
    expect(await readGeminiRevoked("psychozone", root)).toBeUndefined();
    expect((await m.authEntries())[0]!.state).toBe("ok");
  });

  test("a past-expiry access token shows as expired with the keep-alive reason and the sign-in action", async () => {
    const m = manager();
    const f = await m.start("psychozone");
    await m.submit(f.flowId, "code-SYNTHETIC_FIXTURE");
    expect((await m.authEntries())[0]!.state).toBe("ok");
    now += 3_600_000 + 1000; // the gateway did not renew the token
    const [entry] = await m.authEntries();
    expect(entry).toMatchObject({ toolName: "gemini", identity: "psychozone", state: "expired", fixable: ["login"] });
    expect(entry!.detail).toContain("access token expired");
    expect(entry!.detail).toContain("keep-alive is not renewing");
    expect(entry!.detail).toContain("AIS_GEMINI_OAUTH_CLIENT_ID/AIS_GEMINI_OAUTH_CLIENT_SECRET");
    expect(entry!.detail).toContain("gateway pods");
    expect(entry!.detail).toContain("store sync");
  });

  test("retired identities and pools are not listed, a login or a block", async () => {
    await writeGeminiGrant("retired-one", { accessToken: "a-SYNTHETIC_FIXTURE", refreshToken: "r-SYNTHETIC_FIXTURE", expiresAt: now + 1_000_000, projectId: "p-SYNTHETIC_FIXTURE", mintedAt: now }, root);
    await writeGeminiGrant("live-one", { accessToken: "a-SYNTHETIC_FIXTURE", refreshToken: "r2-SYNTHETIC_FIXTURE", expiresAt: now + 1_000_000, projectId: "p-SYNTHETIC_FIXTURE", mintedAt: now }, root);
    const m = manager({ excluded: async (i) => i === "retired-one" });
    expect((await m.authEntries()).map((e) => e.identity)).toEqual(["live-one"]);
  });

  test("a sign-in over another account records the old refresh token as replaced and pushes the marker before the login", async () => {
    const pushed: string[] = [];
    const persist = async (_identity: string, path: string, kind: "login" | "marker") => {
      pushed.push(`${kind}:${path.split("/").pop()}`);
      return { ok: true, note: "pushed" };
    };
    const first = manager({ persist });
    await first.submit((await first.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(pushed).toEqual(["login:antigravity.json"]); // a first sign-in replaces nothing
    pushed.length = 0;
    tokenAnswer = () => json(200, { access_token: "access2-SYNTHETIC_FIXTURE", refresh_token: "refresh2-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const second = manager({ persist });
    await second.submit((await second.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(pushed).toEqual(["marker:login-replaced.json", "login:antigravity.json"]);
    const marker = JSON.parse(await Bun.file(replacedMarkerPath("gemini", "psychozone", root)).text()) as { fingerprints: string[] };
    expect(marker.fingerprints).toHaveLength(1);
    expect(JSON.stringify(marker)).not.toContain("SYNTHETIC_FIXTURE");
    // refreshFingerprints hashes the token with the shared grant fingerprint, the same value the store guard compares.
    const { refreshFingerprints } = await import("../../src/gateway/home-mirror.ts");
    expect(marker.fingerprints).toEqual(refreshFingerprints(JSON.stringify({ refreshToken: "refresh-SYNTHETIC_FIXTURE" })));
    // The same refresh token again replaces nothing.
    pushed.length = 0;
    const third = manager({ persist });
    await third.submit((await third.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(pushed).toEqual(["login:antigravity.json"]);
  });

  test("the store guard rejects the old grant file after a replacement (the reconcile check reads the marker row)", async () => {
    const first = manager();
    await first.submit((await first.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    const oldText = await Bun.file(join(root, "gemini", "psychozone", "antigravity.json")).text();
    tokenAnswer = () => json(200, { access_token: "access2-SYNTHETIC_FIXTURE", refresh_token: "refresh2-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const second = manager();
    await second.submit((await second.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    const markerText = await Bun.file(replacedMarkerPath("gemini", "psychozone", root)).text();
    const { isReplacedLogin } = await import("../../src/gateway/home-mirror.ts");
    const rel = ".ais/gateway-members/gemini/psychozone/antigravity.json";
    const store = { get: async () => [{ content: Buffer.from(markerText) }] } as never;
    expect(await isReplacedLogin(store, rel, oldText)).toBe(true);
    expect(await isReplacedLogin(store, rel, await Bun.file(join(root, "gemini", "psychozone", "antigravity.json")).text())).toBe(false);
  });

  test("when the replaced marker cannot be pushed the new login is held back and the flow says so", async () => {
    const first = manager();
    await first.submit((await first.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    tokenAnswer = () => json(200, { access_token: "access2-SYNTHETIC_FIXTURE", refresh_token: "refresh2-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const pushed: string[] = [];
    const second = manager({
      persist: async (_i, path, kind) => {
        pushed.push(kind);
        return kind === "marker" ? { ok: false, note: "store down" } : { ok: true, note: "" };
      },
    });
    const done = await second.submit((await second.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(done.status).toBe("completed");
    expect(done.gateway?.outcome).toBe("error");
    expect(done.gateway?.message).toContain("held back");
    expect(pushed).toEqual(["marker"]);
  });

  test("TOS_VIOLATION at sign-in writes a blocked marker, pushes it, and the console shows it even with no login stored", async () => {
    codeAssistAnswer = () => json(403, { error: { message: "TOS_VIOLATION: Google has suspended Antigravity access" } });
    const pushed: string[] = [];
    const m = manager({ persist: async (_i, path, kind) => (pushed.push(`${kind}:${path.split("/").pop()}`), { ok: true, note: "" }) });
    const done = await m.submit((await m.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(done).toMatchObject({ status: "failed", errorCode: "tos_violation" });
    expect(pushed).toEqual(["marker:login-blocked.json"]);
    expect(await readGeminiGrant("psychozone", root)).toBeUndefined();
    const [entry] = await m.authEntries();
    expect(entry).toMatchObject({ toolName: "gemini", identity: "psychozone", state: "expired", fixable: ["login"] });
    expect(entry!.detail).toContain("blocked by Google (suspended)");
    expect(entry!.detail).toContain(new Date(now).toISOString());
    for (const secret of SECRETS) expect(JSON.stringify([done, entry])).not.toContain(secret);

    // A later successful sign-in clears the block.
    now += 1000;
    codeAssistAnswer = () => json(200, { cloudaicompanionProject: { id: "project-SYNTHETIC_FIXTURE" } });
    await m.submit((await m.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    expect(await readGeminiBlocked("psychozone", root)).toBeUndefined();
    expect((await m.authEntries())[0]).toMatchObject({ state: "ok" });
  });

  test("412 at sign-in writes a blocked marker beside an older login and the entry reads blocked, not ok", async () => {
    const ok = manager();
    await ok.submit((await ok.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    now += 1000;
    codeAssistAnswer = () => json(412, { error: { message: "FAILED_PRECONDITION" } });
    const m = manager();
    await m.submit((await m.start("psychozone")).flowId, "code-SYNTHETIC_FIXTURE");
    const [entry] = await m.authEntries();
    expect(entry!.state).toBe("expired");
    expect(entry!.detail).toContain("blocked by Google (account refused, HTTP 412)");
  });

  test("start generates an authorise URL with all 7 agy OAuth scopes", async () => {
    const m = manager();
    const started = await m.start("psychozone");
    const url = new URL(started.authUrl!);
    expect(url.searchParams.get("scope")?.split(" ")).toEqual([
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/cclog",
      "https://www.googleapis.com/auth/experimentsandconfigs",
      "openid",
      "https://www.googleapis.com/auth/aicode",
    ]);
  });

  test("an existing 5-scope stored grant loads and refreshes without requesting new scopes", async () => {
    await writeGeminiGrant(
      "psychozone",
      {
        accessToken: "legacy-access-SYNTHETIC_FIXTURE",
        refreshToken: "legacy-refresh-SYNTHETIC_FIXTURE",
        expiresAt: now + 3_600_000,
        projectId: "project-SYNTHETIC_FIXTURE",
        email: "user@example.com",
        mintedAt: now - 10_000,
      },
      root,
    );
    const m = manager();
    const [entry] = await m.authEntries();
    expect(entry).toMatchObject({ toolName: "gemini", identity: "psychozone", state: "ok" });

    tokenAnswer = () => json(200, { access_token: "renewed-access-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const refreshed = await ensureFreshGeminiGrant("psychozone", {
      root,
      now: () => now + 3_500_000,
      fetchImpl,
      client: CLIENT,
    });
    expect(refreshed.accessToken).toBe("renewed-access-SYNTHETIC_FIXTURE");
    expect(refreshed.refreshToken).toBe("legacy-refresh-SYNTHETIC_FIXTURE");
    const body = new URLSearchParams(calls.find((c) => c.url.includes("oauth2.googleapis.com"))!.body);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("legacy-refresh-SYNTHETIC_FIXTURE");
    expect(body.get("scope")).toBeNull();
  });

  test("no log line carries a secret during a whole sign-in", async () => {
    const lines: string[] = [];
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of Object.keys(saved) as Array<keyof typeof saved>) console[k] = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
    try {
      const m = manager();
      const f = await m.start("psychozone");
      await m.submit(f.flowId, redirect("bad")).catch(() => undefined);
      await m.submit(f.flowId, redirect(stateOf(f.authUrl!)));
    } finally {
      Object.assign(console, saved);
    }
    for (const secret of SECRETS) expect(lines.join("\n")).not.toContain(secret);
  });
});

describe("routes", () => {
  const headers = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };
  const app = (m: GeminiLoginManager) => createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), geminiLogins: m });

  test("login, flow read, submit, list and cancel run through the shared auth routes", async () => {
    const a = app(manager());
    const started = await a.request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ tool: "gemini", identity: "psychozone" }) });
    expect(started.status).toBe(200);
    const { kind, flow } = (await started.json()) as { kind: string; flow: { flowId: string; authUrl: string; toolName: string } };
    expect(kind).toBe("managed");
    expect(flow.toolName).toBe("gemini");
    expect(((await (await a.request(`/api/auth/flows/${flow.flowId}`, { headers })).json()) as { status: string }).status).toBe("waiting");
    expect(((await (await a.request("/api/auth/flows", { headers })).json()) as { flows: unknown[] }).flows).toHaveLength(1);

    const bad = await a.request(`/api/auth/flows/${flow.flowId}/submit`, { method: "POST", headers, body: JSON.stringify({ code: redirect("wrong") }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("state mismatch");

    const ok = await a.request(`/api/auth/flows/${flow.flowId}/submit`, { method: "POST", headers, body: JSON.stringify({ code: redirect(stateOf(flow.authUrl)) }) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { status: string }).status).toBe("completed");

    const second = await a.request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ tool: "gemini", identity: "psychozone" }) });
    const secondFlow = ((await second.json()) as { flow: { flowId: string } }).flow;
    const cancelled = await a.request(`/api/auth/flows/${secondFlow.flowId}/cancel`, { method: "POST", headers, body: "{}" });
    expect(((await cancelled.json()) as { status: string }).status).toBe("cancelled");
  });

  test("without the CSRF header the login route is refused", async () => {
    const res = await app(manager()).request("/api/auth/login", { method: "POST", headers: { Host: "127.0.0.1:47129", "content-type": "application/json" }, body: JSON.stringify({ tool: "gemini", identity: "psychozone" }) });
    expect(res.status).toBe(403);
  });

  test("an app without the manager answers 503 for gemini", async () => {
    const bare = createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() });
    expect((await bare.request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ tool: "gemini", identity: "psychozone" }) })).status).toBe(503);
  });
});
