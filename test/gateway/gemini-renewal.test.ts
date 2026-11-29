import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geminiKeepAliveOnce } from "../../src/gateway/gemini-renewal.ts";
import { readGeminiBlocked, readGeminiRevoked, writeGeminiBlocked, writeGeminiGrant, type GeminiGrant } from "../../src/identities/gemini-grant.ts";
import { GeminiLoginError, loadGeminiClient } from "../../src/identities/gemini-oauth.ts";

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

test("a retired identity or a pool is never renewed and is not counted", async () => {
  await writeGeminiGrant("retired-one", grant("retired-one", NOW + 1000), root);
  await writeGeminiGrant("pool-one", grant("pool-one", NOW + 1000), root);
  await writeGeminiGrant("live-one", grant("live-one", NOW + 1000), root);
  const requests: string[] = [];
  const counts: string[] = [];
  const fetchImpl = async (_u: string, init?: RequestInit): Promise<Response> => {
    requests.push(new URLSearchParams(String(init?.body)).get("refresh_token")!);
    return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  };
  const out = await geminiKeepAliveOnce({
    root,
    fetchImpl,
    excluded: async (i) => i === "retired-one" || i === "pool-one",
    metrics: { keepAlive: (_p: string, o: string) => void counts.push(o) },
  });
  expect(out).toEqual({ "live-one": "renewed" });
  expect(requests).toEqual(["refresh-live-one-SYNTHETIC_FIXTURE"]);
  expect(counts).toEqual(["renewed"]);
});

test("an eligibility error skips the identity: no renewal, no counter", async () => {
  await writeGeminiGrant("live-one", grant("live-one", NOW + 1000), root);
  let requests = 0;
  const counts: string[] = [];
  const fetchImpl = async (): Promise<Response> => {
    requests++;
    return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  };
  const out = await geminiKeepAliveOnce({
    root,
    fetchImpl,
    excluded: async () => {
      throw new Error("registry unreadable");
    },
    metrics: { keepAlive: (_p: string, o: string) => void counts.push(o) },
  });
  expect(out).toEqual({});
  expect(requests).toBe(0);
  expect(counts).toEqual([]);
});

test("an identity Google blocked is skipped with no call; a later sign-in ends the block", async () => {
  await writeGeminiGrant("blocked", { ...grant("blocked", NOW + 1000), mintedAt: NOW - 5_000 }, root);
  await writeGeminiBlocked("blocked", new GeminiLoginError("tos_violation", "Google blocked the account (TOS_VIOLATION)", 403), () => new Date(NOW - 1_000), root);
  let calls = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls++;
    return json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  };
  expect(await geminiKeepAliveOnce({ root, fetchImpl, excluded: async () => false })).toEqual({ blocked: "blocked" });
  expect(calls).toBe(0);
  // A sign-in after the marker ends it with no deletion.
  await writeGeminiGrant("blocked", { ...grant("blocked", NOW + 1000), mintedAt: NOW }, root);
  expect(await readGeminiBlocked("blocked", root)).toBeUndefined();
  expect(await geminiKeepAliveOnce({ root, fetchImpl, excluded: async () => false })).toEqual({ blocked: "renewed" });
});

test("a refresh answered with 403 TOS_VIOLATION or 412 marks the identity blocked and is not retried on the next pass", async () => {
  await writeGeminiGrant("a", grant("a", NOW + 1000), root);
  await writeGeminiGrant("b", grant("b", NOW + 1000), root);
  let calls = 0;
  const fetchImpl = async (_u: string, init?: RequestInit): Promise<Response> => {
    calls++;
    return String(init?.body).includes("refresh-a-") ? json(403, { error: "access_denied", error_description: "TOS_VIOLATION: account suspended" }) : json(412, { error: "failed_precondition" });
  };
  const deps = { root, fetchImpl, excluded: async () => false };
  expect(await geminiKeepAliveOnce(deps)).toEqual({ a: "blocked", b: "blocked" });
  expect(await readGeminiBlocked("a", root)).toMatchObject({ code: "tos_violation", suspended: true, httpStatus: 403 });
  expect(await readGeminiBlocked("b", root)).toMatchObject({ code: "precondition_failed", httpStatus: 412 });
  expect(calls).toBe(2);
  expect(await geminiKeepAliveOnce(deps)).toEqual({ a: "blocked", b: "blocked" });
  expect(calls).toBe(2);
});

test("the pass uses the injected clock to decide what was renewed", async () => {
  const fixed = 3_000_000_000_000;
  await writeGeminiGrant("clock", { ...grant("clock", fixed + 1000), mintedAt: fixed }, root);
  const fetchImpl = async (): Promise<Response> => json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  expect(await geminiKeepAliveOnce({ root, fetchImpl, now: () => fixed, excluded: async () => false })).toEqual({ clock: "renewed" });
});

test("a pass stops between identities when told to (a lost leader or a drain)", async () => {
  await writeGeminiGrant("a", grant("a", NOW + 1000), root);
  await writeGeminiGrant("b", grant("b", NOW + 1000), root);
  let checks = 0;
  const fetchImpl = async (): Promise<Response> => json(200, { access_token: "access-new-SYNTHETIC_FIXTURE", expires_in: 3600 });
  const out = await geminiKeepAliveOnce({ root, fetchImpl, excluded: async () => false, shouldStop: () => ++checks > 1 });
  expect(out).toEqual({ a: "renewed" });
});
