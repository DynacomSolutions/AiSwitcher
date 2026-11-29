import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setLocalWriteHook } from "../../src/identities/gateway-members.ts";
import {
  clearGeminiRevoked,
  ensureFreshGeminiGrant,
  geminiFingerprint,
  geminiGrantPath,
  geminiLoginStatus,
  geminiRevokedPath,
  listGeminiIdentities,
  parseGeminiGrant,
  readGeminiGrant,
  readGeminiRevoked,
  writeGeminiGrant,
  type GeminiGrant,
} from "../../src/identities/gemini-grant.ts";
import { GeminiLoginError, type GeminiClient } from "../../src/identities/gemini-oauth.ts";

const CLIENT: GeminiClient = { clientId: "client-id-SYNTHETIC_FIXTURE", clientSecret: "client-secret-SYNTHETIC_FIXTURE" };
const NOW = 2_000_000_000_000;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

let root: string;
const grant = (over: Partial<GeminiGrant> = {}): GeminiGrant => ({
  accessToken: "access-old-SYNTHETIC_FIXTURE",
  refreshToken: "refresh-one-SYNTHETIC_FIXTURE",
  expiresAt: NOW + 3_600_000,
  projectId: "project-SYNTHETIC_FIXTURE",
  mintedAt: NOW - 1000,
  ...over,
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-gemini-grant-"));
});
afterEach(async () => {
  setLocalWriteHook(undefined);
  await rm(root, { recursive: true, force: true });
});

describe("the stored grant", () => {
  test("is written 0600 under gemini/<identity>, read back, listed, and shows its status without a token", async () => {
    const written: Array<[string, string, string | null]> = [];
    setLocalWriteHook(async (path, kind, account) => void written.push([path, kind, account]));
    const g = grant({ tier: { id: "tier-id", name: "Google One AI Ultra" }, email: "user@example.com" });
    const path = await writeGeminiGrant("psychozone", g, root);
    expect(path).toBe(join(root, "gemini", "psychozone", "antigravity.json"));
    expect(path).toBe(geminiGrantPath("psychozone", root));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(written).toEqual([[path, "login", "gemini/psychozone"]]);
    expect(await readGeminiGrant("psychozone", root)).toEqual(g);
    expect(await listGeminiIdentities(root)).toEqual(["psychozone"]);
    const status = await geminiLoginStatus("psychozone", root, NOW);
    expect(status).toMatchObject({ identity: "psychozone", state: "ok", fingerprint: geminiFingerprint(g.refreshToken), projectId: g.projectId });
    expect(JSON.stringify(status)).not.toContain("SYNTHETIC_FIXTURE-");
    expect(JSON.stringify(status)).not.toContain(g.accessToken);
    expect(JSON.stringify(status)).not.toContain(g.refreshToken);
    expect(await geminiLoginStatus("nobody", root)).toBeUndefined();
  });

  test("has the shared fields and rejects a file that lacks one; names that could leave the folder are refused", async () => {
    expect(parseGeminiGrant(JSON.stringify(grant()))).toBeDefined();
    for (const drop of ["accessToken", "refreshToken", "expiresAt", "projectId"] as const) {
      const bad: Record<string, unknown> = { ...grant() };
      delete bad[drop];
      expect(parseGeminiGrant(JSON.stringify(bad))).toBeUndefined();
    }
    expect(parseGeminiGrant("not json")).toBeUndefined();
    await expect(writeGeminiGrant("../escape", grant(), root)).rejects.toBeInstanceOf(GeminiLoginError);
  });
});

describe("refresh", () => {
  test("a token with time left needs no network and no lock file", async () => {
    await writeGeminiGrant("a", grant(), root);
    const fetchImpl = async (): Promise<Response> => {
      throw new Error("no network expected");
    };
    expect((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT })).accessToken).toBe("access-old-SYNTHETIC_FIXTURE");
  });

  test("a token close to expiry is refreshed, written back with the project kept, and the store hook sees it", async () => {
    await writeGeminiGrant("a", grant({ expiresAt: NOW + 60_000, projectId: "project-keep-SYNTHETIC_FIXTURE" }), root);
    const hooked: string[] = [];
    setLocalWriteHook(async (_p, kind) => void hooked.push(kind));
    const fetchImpl = async () => json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
    const out = await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT });
    expect(out).toMatchObject({ accessToken: "access-new-SYNTHETIC_FIXTURE", refreshToken: "refresh-one-SYNTHETIC_FIXTURE", projectId: "project-keep-SYNTHETIC_FIXTURE", expiresAt: NOW + 3_600_000, refreshedAt: NOW });
    expect(await readGeminiGrant("a", root)).toEqual(out);
    expect(hooked).toEqual(["login"]);
  });

  test("a rotated refresh token replaces the old one", async () => {
    await writeGeminiGrant("a", grant({ expiresAt: NOW }), root);
    const fetchImpl = async () => json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", refresh_token: "refresh-two-SYNTHETIC_FIXTURE", expires_in: 3600 });
    expect((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT })).refreshToken).toBe("refresh-two-SYNTHETIC_FIXTURE");
  });

  test("the refresh lock makes concurrent callers (a pool, a 401 and the keep-alive) send one refresh", async () => {
    await writeGeminiGrant("a", grant({ expiresAt: NOW }), root);
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
    };
    const results = await Promise.all(Array.from({ length: 6 }, () => ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT })));
    expect(calls).toBe(1);
    expect(new Set(results.map((r) => r.accessToken))).toEqual(new Set(["access-new-SYNTHETIC_FIXTURE"]));
  });

  test("a 401 on the stored token refreshes it once; a 401 on a token another caller already replaced sends nothing", async () => {
    await writeGeminiGrant("a", grant(), root); // fresh by expiry, yet rejected by the API
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
    };
    const first = await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT, rejectedAccessToken: "access-old-SYNTHETIC_FIXTURE" });
    expect(first.accessToken).toBe("access-new-SYNTHETIC_FIXTURE");
    const again = await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT, rejectedAccessToken: "access-old-SYNTHETIC_FIXTURE" });
    expect(again.accessToken).toBe("access-new-SYNTHETIC_FIXTURE");
    expect(calls).toBe(1);
  });

  test("force refreshes whatever the expiry says", async () => {
    await writeGeminiGrant("a", grant(), root);
    let calls = 0;
    const fetchImpl = async () => json(200, { access_token: `access-${++calls}-SYNTHETIC_FIXTURE`, expires_in: 3600 });
    expect((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl, client: CLIENT, force: true })).accessToken).toBe("access-1-SYNTHETIC_FIXTURE");
  });

  test("invalid_grant marks the login dead once; later calls refuse without any request; a new sign-in ends it", async () => {
    await writeGeminiGrant("a", grant({ expiresAt: NOW }), root);
    const markers: string[] = [];
    setLocalWriteHook(async (_p, kind) => void markers.push(kind));
    let calls = 0;
    const dead = async () => {
      calls++;
      return json(400, { error: "invalid_grant" });
    };
    const err = await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: dead, client: CLIENT }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GeminiLoginError);
    expect((err as GeminiLoginError).code).toBe("invalid_grant");
    expect((err as Error).message).toContain(geminiFingerprint("refresh-one-SYNTHETIC_FIXTURE"));
    expect((err as Error).message).not.toContain("refresh-one-SYNTHETIC_FIXTURE");
    expect(markers).toEqual(["marker"]);
    expect(await readGeminiRevoked("a", root)).toMatchObject({ code: "invalid_grant", fingerprint: geminiFingerprint("refresh-one-SYNTHETIC_FIXTURE") });
    expect((await geminiLoginStatus("a", root, NOW))?.state).toBe("needs_signin");

    for (let i = 0; i < 3; i++) {
      const later = await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: dead, client: CLIENT }).catch((e: unknown) => e);
      expect((later as GeminiLoginError).code).toBe("login_dead");
    }
    // Even a still-fresh access token is refused: the login is dead and the caller must say so.
    await writeFile(geminiGrantPath("a", root), JSON.stringify(grant()), "utf8");
    expect(((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: dead, client: CLIENT }).catch((e: unknown) => e)) as GeminiLoginError).code).toBe("login_dead");
    expect(calls).toBe(1);

    // A new sign-in has another refresh token: the old marker no longer applies.
    await writeGeminiGrant("a", grant({ refreshToken: "refresh-new-SYNTHETIC_FIXTURE" }), root);
    expect(await readGeminiRevoked("a", root)).toBeUndefined();
    expect((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: dead, client: CLIENT })).refreshToken).toBe("refresh-new-SYNTHETIC_FIXTURE");
    await clearGeminiRevoked("a", root);
    await expect(readFile(geminiRevokedPath("a", root))).rejects.toThrow();
  });

  test("a network error or a server error marks nothing and is retried later", async () => {
    await writeGeminiGrant("a", grant({ expiresAt: NOW }), root);
    const down = async (): Promise<Response> => {
      throw new Error("offline");
    };
    expect(((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: down, client: CLIENT }).catch((e: unknown) => e)) as GeminiLoginError).code).toBe("unreachable");
    const five = async () => json(500, {});
    expect(((await ensureFreshGeminiGrant("a", { root, now: () => NOW, fetchImpl: five, client: CLIENT }).catch((e: unknown) => e)) as GeminiLoginError).code).toBe("exchange_failed");
    expect(await readGeminiRevoked("a", root)).toBeUndefined();
  });

  test("no stored login is no_login", async () => {
    expect(((await ensureFreshGeminiGrant("none", { root, now: () => NOW, client: CLIENT }).catch((e: unknown) => e)) as GeminiLoginError).code).toBe("no_login");
  });
});
