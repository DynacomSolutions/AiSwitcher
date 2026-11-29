import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geminiKeepAliveOnce } from "../../src/gateway/gemini-renewal.ts";
import { readGeminiRevoked, writeGeminiGrant, type GeminiGrant } from "../../src/identities/gemini-grant.ts";
import { loadGeminiClient } from "../../src/identities/gemini-oauth.ts";

let root: string;
const NOW = Date.now();
const grant = (n: string, expiresAt: number): GeminiGrant => ({ accessToken: `access-${n}-SYNTHETIC_FIXTURE`, refreshToken: `refresh-${n}-SYNTHETIC_FIXTURE`, expiresAt, projectId: "project-SYNTHETIC_FIXTURE", mintedAt: NOW });
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ais-gemini-renewal-"));
  process.env.AIS_GEMINI_OAUTH_CLIENT_ID = "client-id-SYNTHETIC_FIXTURE";
  process.env.AIS_GEMINI_OAUTH_CLIENT_SECRET = "client-secret-SYNTHETIC_FIXTURE";
  await loadGeminiClient();
});
afterEach(async () => {
  delete process.env.AIS_GEMINI_OAUTH_CLIENT_ID;
  delete process.env.AIS_GEMINI_OAUTH_CLIENT_SECRET;
  await rm(root, { recursive: true, force: true });
});

test("a pass renews the login near expiry, leaves a fresh one, marks a dead one and skips it afterwards", async () => {
  await writeGeminiGrant("near", grant("near", NOW + 60_000), root);
  await writeGeminiGrant("fresh", grant("fresh", NOW + 3_000_000), root);
  await writeGeminiGrant("dead", grant("dead", NOW + 60_000), root);
  const counts: string[] = [];
  const requests: string[] = [];
  const fetchImpl = async (_u: string, init?: RequestInit): Promise<Response> => {
    const token = new URLSearchParams(String(init?.body)).get("refresh_token")!;
    requests.push(token);
    return token.includes("dead") ? json(400, { error: "invalid_grant" }) : json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  };
  const metrics = { keepAlive: (p: string, o: string) => void counts.push(`${p}:${o}`) };
  const first = await geminiKeepAliveOnce({ root, fetchImpl, metrics });
  expect(first).toEqual({ dead: "dead", fresh: "fresh", near: "renewed" });
  expect(requests.sort()).toEqual(["refresh-dead-SYNTHETIC_FIXTURE", "refresh-near-SYNTHETIC_FIXTURE"]);
  expect(await readGeminiRevoked("dead", root)).toBeDefined();
  requests.length = 0;
  const second = await geminiKeepAliveOnce({ root, fetchImpl, metrics });
  expect(second.dead).toBe("dead");
  expect(requests).toEqual([]);
  expect(counts.every((c) => c.startsWith("gemini:"))).toBe(true);
});

test("a network failure is failed, logged without a token, and does not stop the other logins", async () => {
  await writeGeminiGrant("a", grant("a", NOW + 1000), root);
  await writeGeminiGrant("b", grant("b", NOW + 1000), root);
  const logs: string[] = [];
  const fetchImpl = async (_u: string, init?: RequestInit): Promise<Response> => {
    if (String(init?.body).includes("refresh-a-")) throw new Error("offline");
    return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  };
  const out = await geminiKeepAliveOnce({ root, fetchImpl, log: (l) => void logs.push(l) });
  expect(out).toEqual({ a: "failed", b: "renewed" });
  expect(logs.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
});
