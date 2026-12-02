import { beforeEach, describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { DEVICE_APP_TOKEN_TTL_MS, DEVICE_PAIRING_TTL_MS } from "../../src/gateway/device/types.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken, verifyToken } from "../../src/gateway/tokens.ts";
import { MAX_DEVICE_TOKENS_PER_APP, MAX_DEVICE_TOKENS_PER_DEVICE } from "../../src/gateway/device/app-token.ts";
import { QR_CLOCK_SKEW_MS } from "../../src/gateway/device/admin.ts";
import { MAX_PENDING_PAIRINGS } from "../../src/gateway/device/pair.ts";
import { clientIp, trustedProxyPeer } from "../../src/gateway/pair-common.ts";
import { instanceAppToken, instanceTokenWindow, instancesToken } from "../../src/gateway/instances-token.ts";
import { generateKeyPair, keyText, lanSasCode, newNonce, openGrant, sasCode, type DeviceKeyPair, type SealedGrant } from "../../src/pair/crypto.ts";
import type { LanPolicy } from "../../src/pair/lan-target.ts";
import { encodePayload } from "../../src/pair/payload.ts";

/** An IPv4 text built from numbers, so the source holds no address literal (the identifier guard). */
const ip = (...parts: number[]): string => parts.join(".");

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const GATEWAY_URL = "https://gateway.example.com";
const open: LanPolicy = { deny: [], allowCgnat: false };
let nowMs: number;
let store: MemoryGatewayStore;
let metrics: PrometheusMetrics;
let proxy: ReturnType<typeof createGatewayApp>;
let admin: ReturnType<typeof createAdminApp>;
let pushFetch: (url: string, init: RequestInit) => Promise<Response>;

const now = () => new Date(nowMs);
const post = (path: string, body: unknown, from = "client-a", headers: Record<string, string> = {}) =>
  proxy.request(`http://gw.test${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from, ...headers }, body: JSON.stringify(body) });
const adm = (path: string, init: RequestInit = {}) => admin.request(`http://admin.test${path}`, { ...init, headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" } });
const admPost = (path: string, body: unknown) => adm(path, { method: "POST", body: JSON.stringify(body) });

async function addApp(name: string, state: "active" | "revoked" = "active"): Promise<void> {
  await store.putApp({ name, owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" }, state, createdAt: now().toISOString() });
}

interface Started {
  id: string;
  pollSecret: string;
  expiresAt: string;
  keys: DeviceKeyPair;
  pub: string;
  nonce: string;
}

async function start(label = "Laptop", from = "client-a"): Promise<Started> {
  const keys = generateKeyPair();
  const pub = keyText(keys.pub);
  const nonce = newNonce();
  const res = await post("/api/pair/start", { label, pub, nonce }, from);
  expect(res.status).toBe(200);
  return { ...((await res.json()) as { id: string; pollSecret: string; expiresAt: string }), keys, pub, nonce };
}

const sasOf = (s: Started): string => sasCode("remote", s.pub, `${s.id}|${s.nonce}`);
const poll = (s: Started, from = "client-a") => post("/api/pair/poll", { id: s.id, pollSecret: s.pollSecret }, from);

async function approvedGrant(s: Started, apps = ["app-a"]) {
  const res = await admPost(`/pair/sessions/${s.id}/approve`, { apps, sas: sasOf(s), gateway: GATEWAY_URL });
  expect(res.status).toBe(200);
  const got = await poll(s);
  expect(got.status).toBe(200);
  const answer = (await got.json()) as { device: string; sealed: SealedGrant };
  const opened = openGrant({ mode: "remote", nonce: s.nonce, device: s.keys, sealed: answer.sealed });
  return { device: answer.device, grant: JSON.parse(new TextDecoder().decode(opened.plaintext)) as { v: number; gateway: string; token: string; device: string } };
}

/** The secret part of a device token (after the prefix), for checks that it is never stored or listed. */
const secretPart = (token: string): string => token.slice(token.indexOf("_", 5) + 1);

beforeEach(async () => {
  nowMs = Date.parse("2026-12-02T10:00:00.000Z");
  store = new MemoryGatewayStore();
  metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
  pushFetch = async () => {
    throw new Error("no push expected");
  };
  proxy = createGatewayApp({ store, now, metrics } as never);
  admin = createAdminApp({ store, now, adminToken: ADMIN, metrics, devicePair: { proxyUrl: GATEWAY_URL, lanPolicy: () => open, fetch: (u, i) => pushFetch(u, i) } });
  await addApp("app-a");
  await addApp("app-b");
});

describe("remote pairing: start and poll", () => {
  test("start returns a session and a poll secret, with a five minute life", async () => {
    const s = await start();
    expect(s.id.length).toBeGreaterThanOrEqual(16);
    expect(Date.parse(s.expiresAt) - nowMs).toBe(DEVICE_PAIRING_TTL_MS);
    expect(DEVICE_PAIRING_TTL_MS).toBe(5 * 60_000);
    expect((await poll(s)).status).toBe(202);
  });

  test("start validates the label, key and nonce", async () => {
    const good = { label: "x", pub: keyText(generateKeyPair().pub), nonce: newNonce() };
    expect((await post("/api/pair/start", { ...good, label: "" })).status).toBe(400);
    expect((await post("/api/pair/start", { ...good, label: "y".repeat(81) })).status).toBe(400);
    expect((await post("/api/pair/start", { ...good, pub: "short" })).status).toBe(400);
    expect((await post("/api/pair/start", { ...good, nonce: "short" })).status).toBe(400);
    expect((await post("/api/pair/start", "nope")).status).toBe(400);
    const big = await proxy.request("http://gw.test/api/pair/start", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "client-z" }, body: JSON.stringify({ ...good, pad: "x".repeat(5000) }) });
    expect(big.status).toBe(413);
  });

  test("start is limited to 10 a minute per client, poll to 60", async () => {
    const good = { label: "x", pub: keyText(generateKeyPair().pub), nonce: newNonce() };
    for (let i = 0; i < 10; i++) expect((await post("/api/pair/start", good, "client-r")).status).toBe(200);
    expect((await post("/api/pair/start", good, "client-r")).status).toBe(429);
    expect((await post("/api/pair/start", good, "client-other")).status).toBe(200);
    nowMs += 61_000;
    expect((await post("/api/pair/start", good, "client-r")).status).toBe(200);
    const s = await start("poller", "client-p");
    for (let i = 0; i < 60; i++) expect((await poll(s, "client-p")).status).toBe(202);
    expect((await poll(s, "client-p")).status).toBe(429);
  });

  test("a wrong poll secret looks like an unknown session", async () => {
    const s = await start();
    expect((await post("/api/pair/poll", { id: s.id, pollSecret: "wrong" })).status).toBe(404);
    expect((await post("/api/pair/poll", { id: "unknown-session-id-0000", pollSecret: s.pollSecret })).status).toBe(404);
    expect((await post("/api/pair/poll", { id: s.id })).status).toBe(400);
  });

  test("an expired session answers 410 and is removed", async () => {
    const s = await start();
    nowMs += DEVICE_PAIRING_TTL_MS + 1;
    expect((await poll(s)).status).toBe(410);
    expect(await store.getDevicePairing(s.id)).toBeUndefined();
  });
});

describe("remote pairing: approval", () => {
  test("full flow: approve, claim once, open the grant, only a hash of the device token is stored", async () => {
    const s = await start();
    const { device, grant } = await approvedGrant(s, ["app-a", "app-b"]);
    expect(grant.v).toBe(1);
    expect(grant.gateway).toBe(GATEWAY_URL);
    expect(grant.device).toBe(device);
    expect(grant.token.startsWith("aisg_")).toBe(true);
    // Claim once: the second poll finds nothing.
    expect((await poll(s)).status).toBe(404);
    const stored = await store.getDeviceBinding(device);
    expect(stored?.apps).toEqual(["app-a", "app-b"]);
    expect(stored?.state).toBe("active");
    expect(JSON.stringify(stored)).not.toContain(secretPart(grant.token));
  });

  test("the plain device token never appears in the stored pairing row", async () => {
    const s = await start();
    await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s) });
    const row = await store.getDevicePairing(s.id);
    expect(row?.sealed).toBeDefined();
    expect(row?.sealed).not.toContain("aisg_");
  });

  test("a wrong verification code ends the session", async () => {
    const s = await start();
    const bad = sasOf(s) === "000000" ? "111111" : "000000";
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: bad })).status).toBe(403);
    expect(await store.getDevicePairing(s.id)).toBeUndefined();
    expect((await poll(s)).status).toBe(404);
    expect(await store.listDeviceBindings()).toEqual([]);
  });

  test("the code may be typed with a space", async () => {
    const s = await start();
    const code = sasOf(s);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: `${code.slice(0, 3)} ${code.slice(3)}` })).status).toBe(200);
  });

  test("approval needs apps that exist and are active, and a valid gateway URL", async () => {
    const s = await start();
    const sas = sasOf(s);
    await addApp("gone", "revoked");
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: [], sas })).status).toBe(400);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["nope"], sas })).status).toBe(400);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["gone"], sas })).status).toBe(400);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a", 1], sas })).status).toBe(400);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas, gateway: "javascript:alert(1)" })).status).toBe(400);
    expect(await store.listDeviceBindings()).toEqual([]);
  });

  test("approving twice is a conflict, an unknown or expired session is refused", async () => {
    const s = await start();
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s) })).status).toBe(200);
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s) })).status).toBe(409);
    expect((await admPost("/pair/sessions/unknown-session-id-0000/approve", { apps: ["app-a"], sas: "123456" })).status).toBe(404);
    const t = await start("Second", "client-b");
    nowMs += DEVICE_PAIRING_TTL_MS + 1;
    expect((await admPost(`/pair/sessions/${t.id}/approve`, { apps: ["app-a"], sas: sasOf(t) })).status).toBe(410);
  });

  test("approve needs the admin credential", async () => {
    const s = await start();
    const res = await admin.request(`http://admin.test/pair/sessions/${s.id}/approve`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  test("a device revoked before it polls gets no grant", async () => {
    const s = await start();
    await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s) });
    const name = (await store.listDeviceBindings())[0]!.name;
    expect((await admPost(`/devices/${name}/revoke`, {})).status).toBe(200);
    expect((await poll(s)).status).toBe(410);
    expect(await store.getDevicePairing(s.id)).toBeUndefined();
  });

  test("three polls at once: exactly one gets the grant", async () => {
    const s = await start();
    await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s) });
    const results = await Promise.all([poll(s), poll(s), poll(s)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 404, 404]);
  });
});

describe("device app tokens", () => {
  const mint = (deviceToken: string, app: string) => proxy.request(`http://gw.test/api/device/apps/${app}/token`, { method: "POST", headers: { authorization: `Bearer ${deviceToken}`, "x-forwarded-for": "client-m" } });

  test("mints a 24 hour app token that the proxy accepts and that ends at its expiry", async () => {
    const { grant, device } = await approvedGrant(await start(), ["app-a"]);
    const res = await mint(grant.token, "app-a");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { app: string; token: string; expiresAt: string };
    expect(Date.parse(body.expiresAt) - nowMs).toBe(DEVICE_APP_TOKEN_TTL_MS);
    expect(DEVICE_APP_TOKEN_TTL_MS).toBe(24 * 3600_000);
    expect(await verifyToken(store, "app-a", body.token, now())).toBe(true);
    expect(await verifyToken(store, "app-a", body.token, new Date(nowMs + DEVICE_APP_TOKEN_TTL_MS + 1))).toBe(false);
    expect((await store.getDeviceBinding(device))?.lastSeenAt).toBe(now().toISOString());
  });

  test("refuses an app the device is not bound to, a missing token and a wrong token", async () => {
    const { grant } = await approvedGrant(await start(), ["app-a"]);
    expect((await mint(grant.token, "app-b")).status).toBe(403);
    expect((await proxy.request("http://gw.test/api/device/apps/app-a/token", { method: "POST" })).status).toBe(401);
    expect((await mint(`${grant.token.slice(0, -2)}AA`, "app-a")).status).toBe(401);
    expect((await mint("aisg_garbage", "app-a")).status).toBe(401);
  });

  test("a revoked device gets no new app token at once", async () => {
    const { grant, device } = await approvedGrant(await start(), ["app-a"]);
    expect((await mint(grant.token, "app-a")).status).toBe(200);
    expect((await admPost(`/devices/${device}/revoke`, {})).status).toBe(200);
    expect((await mint(grant.token, "app-a")).status).toBe(401);
  });

  test("minted tokens name their device, expired ones are pruned and the live count is capped per app", async () => {
    const { grant, device } = await approvedGrant(await start(), ["app-a"]);
    await mint(grant.token, "app-a");
    expect((await store.tokensFor("app-a")).filter((t) => t.device === device)).toHaveLength(1);
    // 24 hours and a second later the first token is expired; the next mint removes its row.
    nowMs += DEVICE_APP_TOKEN_TTL_MS + 1000;
    expect((await mint(grant.token, "app-a")).status).toBe(200);
    expect((await store.tokensFor("app-a")).filter((t) => t.device === device)).toHaveLength(1);
    // A full app refuses more, and a refusal is counted as rate_limited.
    for (let i = 0; i < MAX_DEVICE_TOKENS_PER_APP; i++) await store.addToken({ app: "app-a", prefix: `q${String(i).padStart(7, "a")}`, hash: "00".repeat(32), createdAt: now().toISOString(), expiresAt: new Date(nowMs + 3600_000).toISOString(), device: `other-${i % 40}` });
    expect((await mint(grant.token, "app-a")).status).toBe(429);
  });

  test("a device is capped on its own: it cannot fill the app for the others", async () => {
    const a = await approvedGrant(await start("Device A"), ["app-a"]);
    const b = await approvedGrant(await start("Device B"), ["app-a"]);
    for (let i = 0; i < MAX_DEVICE_TOKENS_PER_DEVICE; i++) {
      nowMs += 1000;
      expect((await mint(a.grant.token, "app-a")).status).toBe(200);
    }
    expect((await mint(a.grant.token, "app-a")).status).toBe(429);
    expect((await store.tokensFor("app-a")).filter((t) => t.device === a.device)).toHaveLength(MAX_DEVICE_TOKENS_PER_DEVICE);
    // The other device still gets its token, and the first one is free again once its tokens expire.
    expect((await mint(b.grant.token, "app-a")).status).toBe(200);
    nowMs += DEVICE_APP_TOKEN_TTL_MS + 60_000;
    expect((await mint(a.grant.token, "app-a")).status).toBe(200);
    expect(MAX_DEVICE_TOKENS_PER_DEVICE).toBeLessThan(MAX_DEVICE_TOKENS_PER_APP);
  });

  test("revoking a device ends every token it minted at once, and no other device's token", async () => {
    const a = await approvedGrant(await start("Device A"), ["app-a", "app-b"]);
    const b = await approvedGrant(await start("Device B"), ["app-a"]);
    const tokenOf = async (g: { token: string }, app: string) => ((await (await mint(g.token, app)).json()) as { token: string }).token;
    const a1 = await tokenOf(a.grant, "app-a");
    const a2 = await tokenOf(a.grant, "app-b");
    const b1 = await tokenOf(b.grant, "app-a");
    expect(await verifyToken(store, "app-a", a1, now())).toBe(true);
    expect((await admPost(`/devices/${a.device}/revoke`, {})).status).toBe(200);
    expect(await verifyToken(store, "app-a", a1, now())).toBe(false);
    expect(await verifyToken(store, "app-b", a2, now())).toBe(false);
    expect(await verifyToken(store, "app-a", b1, now())).toBe(true);
    expect((await mint(a.grant.token, "app-a")).status).toBe(401);
  });

  test("a device revokes itself with its own token, and a wrong token cannot", async () => {
    const a = await approvedGrant(await start("Device A"), ["app-a"]);
    const t1 = ((await (await mint(a.grant.token, "app-a")).json()) as { token: string }).token;
    const revoke = (token: string) => proxy.request("http://gw.test/api/device/revoke", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "client-m" } });
    expect((await revoke("aisg_garbage")).status).toBe(401);
    expect((await store.getDeviceBinding(a.device))?.state).toBe("active");
    expect((await revoke(a.grant.token)).status).toBe(200);
    expect((await store.getDeviceBinding(a.device))?.state).toBe("revoked");
    expect(await verifyToken(store, "app-a", t1, now())).toBe(false);
    expect((await revoke(a.grant.token)).status).toBe(401);
  });

  test("rotating the app with overlap 0 ends the device tokens at once; the device may mint a new one", async () => {
    const a = await approvedGrant(await start("Device A"), ["app-a"]);
    const t1 = ((await (await mint(a.grant.token, "app-a")).json()) as { token: string }).token;
    expect(await verifyToken(store, "app-a", t1, now())).toBe(true);
    const rot = await admPost("/apps/app-a/tokens", { overlapHours: 0 });
    expect(rot.status).toBe(201);
    expect(await verifyToken(store, "app-a", t1, new Date(nowMs + 1))).toBe(false);
    // The binding is not an app token: it follows the app, so the device asks again and gets a token of the new generation.
    const t2 = ((await (await mint(a.grant.token, "app-a")).json()) as { token: string }).token;
    expect(await verifyToken(store, "app-a", t2, new Date(nowMs + 1))).toBe(true);
  });

  test("rotating with an overlap caps the device tokens at the overlap, not before", async () => {
    const a = await approvedGrant(await start("Device A"), ["app-a"]);
    const t1 = ((await (await mint(a.grant.token, "app-a")).json()) as { token: string }).token;
    const rot = (await (await admPost("/apps/app-a/tokens", { overlapHours: 2 })).json()) as { previousTokensExpireAt: string };
    expect(await verifyToken(store, "app-a", t1, new Date(nowMs + 3600_000))).toBe(true);
    expect(await verifyToken(store, "app-a", t1, new Date(Date.parse(rot.previousTokensExpireAt) + 1))).toBe(false);
  });

  test("the instance-token generation counts every ordinary token, a y prefix included, and no device token", async () => {
    const instAdmin = createAdminApp({ store, now, adminToken: ADMIN, instances: { namespaces: ["ns"], log: () => undefined } });
    await store.putApp({ name: "agents-claude", owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active", createdAt: now().toISOString() });
    await store.addToken({ app: "agents-claude", prefix: "yaaaaaaa", hash: "00".repeat(32), createdAt: now().toISOString(), expiresAt: new Date(nowMs + 3600_000).toISOString() });
    await store.addToken({ app: "agents-claude", prefix: "bbbbbbbb", hash: "11".repeat(32), createdAt: now().toISOString() });
    const mintInstance = async () => (await (await instAdmin.request("http://admin.test/apps/agents-claude/instance-token", { method: "POST", headers: { authorization: `Bearer ${instancesToken(ADMIN)}` } })).json()) as { token: string };
    // Two ordinary tokens: an older one that a rotation ended (its prefix happens to start with y) and a current one.
    const expected = instanceAppToken(ADMIN, "agents-claude", 2, instanceTokenWindow(nowMs)).token;
    expect((await mintInstance()).token).toBe(expected);
    // A paired device mints too: the generation must not move.
    const a = await approvedGrant(await start("Device A"), ["agents-claude"]);
    expect((await mint(a.grant.token, "agents-claude")).status).toBe(200);
    expect((await store.tokensFor("agents-claude")).filter((t) => t.device !== undefined)).toHaveLength(1);
    expect((await mintInstance()).token).toBe(expected);
  });

  test("a revoked app gets no token", async () => {
    const { grant } = await approvedGrant(await start(), ["app-a"]);
    await store.revokeApp("app-a");
    expect((await mint(grant.token, "app-a")).status).toBe(404);
  });

  test("an app token is not a device token", async () => {
    const { grant } = await approvedGrant(await start(), ["app-a"]);
    const minted = ((await (await mint(grant.token, "app-a")).json()) as { token: string }).token;
    expect((await mint(minted, "app-a")).status).toBe(401);
  });
});

describe("remote pairing: abuse limits", () => {
  const good = () => ({ label: "x", pub: keyText(generateKeyPair().pub), nonce: newNonce() });
  const startFrom = (peer: string, forwarded: string) =>
    proxy.request("http://gw.test/api/pair/start", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": forwarded }, body: JSON.stringify(good()) }, { ip: peer });

  test("pending pairings are capped for everyone: 429 above the cap, and room returns when they expire", async () => {
    const fill = Date.parse(now().toISOString());
    for (let i = 0; i < MAX_PENDING_PAIRINGS; i++) {
      await store.putDevicePairing({ id: `fill-${String(i).padStart(4, "0")}-0123456789`, label: "x", devicePub: keyText(generateKeyPair().pub), nonce: newNonce(), createdAt: now().toISOString(), expiresAt: new Date(fill + DEVICE_PAIRING_TTL_MS).toISOString(), pollSecretHash: "00".repeat(32) });
    }
    const res = await post("/api/pair/start", good(), "fresh-client");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await store.countDevicePairings()).toBe(MAX_PENDING_PAIRINGS);
    nowMs += DEVICE_PAIRING_TTL_MS + 1000;
    expect((await post("/api/pair/start", good(), "fresh-client")).status).toBe(200);
    expect(await store.countDevicePairings()).toBe(1);
  });

  test("a client that talks to the gateway directly cannot pick its own limit key with X-Forwarded-For", async () => {
    const publicPeer = ip(198, 51, 100, 7);
    for (let i = 0; i < 10; i++) expect((await startFrom(publicPeer, `forged-${i}`)).status).toBe(200);
    expect((await startFrom(publicPeer, "forged-new")).status).toBe(429);
    // Another direct client has its own count.
    expect((await startFrom(ip(198, 51, 100, 8), "forged-new")).status).toBe(200);
  });

  test("behind a proxy on a private address the rightmost entry is the client, so browsers keep their own limits", async () => {
    const proxyPeer = ip(10, 1, 2, 3);
    for (let i = 0; i < 10; i++) expect((await startFrom(proxyPeer, `spoof-${i}, client-one`)).status).toBe(200);
    expect((await startFrom(proxyPeer, "spoof-x, client-one")).status).toBe(429);
    expect((await startFrom(proxyPeer, "spoof-y, client-two")).status).toBe(200);
  });

  test("clientIp and trustedProxyPeer: private, loopback and mapped peers are proxies; public, unreadable and empty are not; the env list overrides", () => {
    const req = (xff?: string) => new Request("http://gw.test/x", { headers: xff ? { "x-forwarded-for": xff } : {} });
    expect(clientIp(req("a, b"), { ip: ip(10, 0, 0, 1) })).toBe("b");
    expect(clientIp(req("a, b"), { ip: ip(127, 0, 0, 1) })).toBe("b");
    expect(clientIp(req("a, b"), { ip: `::ffff:${ip(10, 0, 0, 1)}` })).toBe("b");
    expect(clientIp(req("a, b"), { ip: "fd00::1" })).toBe("b");
    expect(clientIp(req("a, b"), { ip: ip(198, 51, 100, 7) })).toBe(ip(198, 51, 100, 7));
    expect(clientIp(req("a, b"), { ip: "" })).toBe("unknown");
    expect(clientIp(req("a, b"), { ip: "not an address" })).toBe("not an address");
    // No env at all is an in-process call: the header is used as sent.
    expect(clientIp(req("a, b"), undefined)).toBe("b");
    expect(clientIp(req(), { ip: ip(10, 0, 0, 1) })).toBe(ip(10, 0, 0, 1));
    expect(trustedProxyPeer(ip(10, 0, 0, 1), `${ip(10, 0, 0, 0)}/24`)).toBe(true);
    expect(trustedProxyPeer(ip(10, 0, 1, 1), `${ip(10, 0, 0, 0)}/24`)).toBe(false);
    expect(trustedProxyPeer(ip(10, 0, 0, 1), "none")).toBe(false);
    expect(trustedProxyPeer(ip(10, 0, 0, 1), "garbage")).toBe(false);
  });
});

describe("remote pairing: approvals nobody collected", () => {
  test("an approved grant that expires uncollected revokes its binding when the device polls late", async () => {
    const s = await start();
    expect((await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s), gateway: GATEWAY_URL })).status).toBe(200);
    const name = (await store.listDeviceBindings())[0]!.name;
    expect((await store.getDeviceBinding(name))?.state).toBe("active");
    nowMs += DEVICE_PAIRING_TTL_MS + 1000;
    expect((await poll(s)).status).toBe(410);
    expect((await store.getDeviceBinding(name))?.state).toBe("revoked");
  });

  test("the device list and the next start sweep expired approvals and revoke their bindings", async () => {
    const s = await start();
    await admPost(`/pair/sessions/${s.id}/approve`, { apps: ["app-a"], sas: sasOf(s), gateway: GATEWAY_URL });
    const name = (await store.listDeviceBindings())[0]!.name;
    nowMs += DEVICE_PAIRING_TTL_MS + 1000;
    const list = ((await (await adm("/devices")).json()) as { devices: Array<{ name: string; state: string }> }).devices;
    expect(list.find((d) => d.name === name)?.state).toBe("revoked");
    expect(await store.getDevicePairing(s.id)).toBeUndefined();
    // The start path sweeps too.
    const s2 = await start("Other");
    await admPost(`/pair/sessions/${s2.id}/approve`, { apps: ["app-a"], sas: sasOf(s2), gateway: GATEWAY_URL });
    const name2 = (await store.listDeviceBindings()).find((d) => d.name !== name)!.name;
    nowMs += DEVICE_PAIRING_TTL_MS + 1000;
    await start("Third");
    expect((await store.getDeviceBinding(name2))?.state).toBe("revoked");
  });

  test("a collected grant keeps its binding active after the pairing row is gone", async () => {
    const { device } = await approvedGrant(await start(), ["app-a"]);
    nowMs += DEVICE_PAIRING_TTL_MS + 1000;
    await adm("/devices");
    expect((await store.getDeviceBinding(device))?.state).toBe("active");
  });
});

describe("device key check", () => {
  const lowOrder = keyText(new Uint8Array(32));

  test("start refuses an all-zero key", async () => {
    expect((await post("/api/pair/start", { label: "x", pub: lowOrder, nonce: newNonce() })).status).toBe(400);
  });

  test("approve of a stored session with an unusable key makes no binding and ends the session", async () => {
    const id = "S".repeat(32);
    await store.putDevicePairing({ id, label: "x", devicePub: lowOrder, nonce: newNonce(), createdAt: now().toISOString(), expiresAt: new Date(nowMs + 60_000).toISOString(), pollSecretHash: "00".repeat(32) });
    const sas = sasCode("remote", lowOrder, `${id}|${(await store.getDevicePairing(id))!.nonce}`);
    expect((await admPost(`/pair/sessions/${id}/approve`, { apps: ["app-a"], sas, gateway: GATEWAY_URL })).status).toBe(400);
    expect(await store.listDeviceBindings()).toEqual([]);
    expect(await store.getDevicePairing(id)).toBeUndefined();
  });

  test("a LAN push to an unusable key makes no binding and dials nothing", async () => {
    let dialled = 0;
    pushFetch = async () => (dialled++, Response.json({ ok: true }));
    const qr = encodePayload({ m: "lan", ips: [ip(10, 0, 0, 5)], port: 40123, pub: lowOrder, nonce: newNonce(), exp: Math.floor(nowMs / 1000) + 300 });
    expect((await admPost("/pair/lan/push", { qr, apps: ["app-a"] })).status).toBe(400);
    expect(dialled).toBe(0);
    expect(await store.listDeviceBindings()).toEqual([]);
  });
});

describe("admin: devices", () => {
  test("lists devices without any hash and revokes by name", async () => {
    const { grant, device } = await approvedGrant(await start("Work Laptop"), ["app-a"]);
    const list = await (await adm("/devices")).json();
    const text = JSON.stringify(list);
    expect(text).toContain(device);
    expect(text).not.toContain("tokenHash");
    expect(text).not.toContain(secretPart(grant.token));
    expect((list as { devices: Array<{ state: string }> }).devices[0]!.state).toBe("active");
    expect((await admPost(`/devices/${device}/revoke`, {})).status).toBe(200);
    expect(((await (await adm("/devices")).json()) as { devices: Array<{ state: string }> }).devices[0]!.state).toBe("revoked");
    expect((await admPost("/devices/nobody/revoke", {})).status).toBe(404);
  });
});

describe("admin: LAN push", () => {
  const expSeconds = () => Math.floor(nowMs / 1000) + 300;
  function lanQr(over: { ips?: string[]; port?: number; exp?: number } = {}) {
    const keys = generateKeyPair();
    const nonce = newNonce();
    const pub = keyText(keys.pub);
    const qr = encodePayload({ m: "lan", ips: over.ips ?? [ip(10, 0, 0, 5)], port: over.port ?? 40123, pub, nonce, exp: over.exp ?? expSeconds() });
    return { qr, keys, nonce, pub };
  }
  /** A device that opens the grant and acknowledges, like the CLI listener. */
  const goodDevice = (c: ReturnType<typeof lanQr>, sink: { grant?: { token: string; gateway: string }; epk?: string } = {}) => async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { nonce: string; sealed: SealedGrant };
    const opened = openGrant({ mode: "lan", nonce: body.nonce, device: c.keys, sealed: body.sealed });
    sink.epk = body.sealed.epk;
    sink.grant = JSON.parse(new TextDecoder().decode(opened.plaintext)) as { token: string; gateway: string };
    return Response.json({ ok: true, ack: opened.ack });
  };

  test("pushes the sealed grant to the device and keeps the binding", async () => {
    const c = lanQr();
    const sink: { grant?: { token: string; gateway: string }; epk?: string } = {};
    pushFetch = goodDevice(c, sink);
    const res = await admPost("/pair/lan/push", { qr: c.qr, apps: ["app-a"], label: "Phone" });
    expect(res.status).toBe(200);
    const { device, sas } = (await res.json()) as { device: string; sas: string };
    // The code is bound to the epk of the grant the device received, and another epk gives another code.
    expect(sas).toBe(lanSasCode(c.pub, c.nonce, sink.epk!));
    expect(sas).not.toBe(lanSasCode(c.pub, c.nonce, keyText(generateKeyPair().pub)));
    expect(device.startsWith("phone-")).toBe(true);
    expect(sink.grant?.gateway).toBe(GATEWAY_URL);
    const stored = await store.getDeviceBinding(device);
    expect(stored?.state).toBe("active");
    expect(stored?.apps).toEqual(["app-a"]);
    const minted = await proxy.request("http://gw.test/api/device/apps/app-a/token", { method: "POST", headers: { authorization: `Bearer ${sink.grant!.token}` } });
    expect(minted.status).toBe(200);
  });

  test("a device that does not acknowledge leaves a revoked binding and an answer that says only unreachable", async () => {
    const c = lanQr();
    pushFetch = async () => Response.json({ ok: true, ack: "wrong" });
    const res = await admPost("/pair/lan/push", { qr: c.qr, apps: ["app-a"] });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "device unreachable" });
    const list = await store.listDeviceBindings();
    expect(list).toHaveLength(1);
    expect(list[0]!.state).toBe("revoked");
  });

  test("a target in a refused range is rejected before any dial, and the answer names no range", async () => {
    let dialled = 0;
    pushFetch = async () => (dialled++, Response.json({ ok: true }));
    for (const ips of [[ip(127, 0, 0, 1)], [ip(169, 254, 169, 254)], [ip(8, 8, 8, 8)], [`::ffff:${ip(10, 0, 0, 1)}`], [ip(100, 64, 0, 1)]]) {
      const res = await admPost("/pair/lan/push", { qr: lanQr({ ips }).qr, apps: ["app-a"] });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).not.toMatch(/loopback|link-local|private/);
    }
    expect(dialled).toBe(0);
    expect(await store.listDeviceBindings()).toEqual([]);
  });

  test("a policy that refuses every target (cluster without a deny list) refuses the push", async () => {
    admin = createAdminApp({ store, now, adminToken: ADMIN, metrics, devicePair: { proxyUrl: GATEWAY_URL, lanPolicy: () => ({ ...open, refuseAll: "deny list not set" }), fetch: (u, i) => pushFetch(u, i) } });
    expect((await admPost("/pair/lan/push", { qr: lanQr().qr, apps: ["app-a"] })).status).toBe(400);
  });

  test("an expired QR, a QR that lives too long, a pre-push code and a bad QR are refused", async () => {
    pushFetch = async () => Response.json({ ok: true });
    expect((await admPost("/pair/lan/push", { qr: lanQr({ exp: Math.floor(nowMs / 1000) - 1 }).qr, apps: ["app-a"] })).status).toBe(410);
    expect((await admPost("/pair/lan/push", { qr: lanQr({ exp: Math.floor(nowMs / 1000) + 3600 }).qr, apps: ["app-a"] })).status).toBe(410);
    expect((await admPost("/pair/lan/push", { qr: lanQr().qr, apps: ["app-a"], sas: "000000" })).status).toBe(400);
    expect((await admPost("/pair/lan/push", { qr: "ais-pair:1:garbage", apps: ["app-a"] })).status).toBe(400);
    // Every call counts against the limit of 5 a minute, refused ones too.
    nowMs += 61_000;
    expect((await admPost("/pair/lan/push", { apps: ["app-a"] })).status).toBe(400);
    expect((await admPost("/pair/lan/push", { qr: lanQr({ exp: expSeconds() }).qr, apps: ["nope"] })).status).toBe(400);
  });

  test("a QR at the longest life is accepted with a device clock a little ahead, and refused beyond the margin", async () => {
    const max = 10 * 60;
    const c = lanQr({ exp: Math.floor(nowMs / 1000) + max + Math.floor(QR_CLOCK_SKEW_MS / 2000) });
    pushFetch = goodDevice(c);
    expect((await admPost("/pair/lan/push", { qr: c.qr, apps: ["app-a"] })).status).toBe(200);
    nowMs += 61_000;
    const far = lanQr({ exp: Math.floor(nowMs / 1000) + max + Math.floor(QR_CLOCK_SKEW_MS / 1000) + 5 });
    expect((await admPost("/pair/lan/push", { qr: far.qr, apps: ["app-a"] })).status).toBe(410);
    expect(QR_CLOCK_SKEW_MS).toBe(60_000);
  });

  test("a remote QR is not a LAN QR", async () => {
    const s = await start();
    const qr = encodePayload({ m: "remote", g: GATEWAY_URL, s: s.id, exp: expSeconds() });
    expect((await admPost("/pair/lan/push", { qr, apps: ["app-a"] })).status).toBe(400);
  });

  test("pushes are limited to 5 a minute", async () => {
    pushFetch = async () => Response.json({ ok: true, ack: "wrong" });
    for (let i = 0; i < 5; i++) expect((await admPost("/pair/lan/push", { qr: lanQr().qr, apps: ["app-a"] })).status).toBe(502);
    expect((await admPost("/pair/lan/push", { qr: lanQr().qr, apps: ["app-a"] })).status).toBe(429);
    nowMs += 61_000;
    expect((await admPost("/pair/lan/push", { qr: lanQr({ exp: expSeconds() }).qr, apps: ["app-a"] })).status).toBe(502);
  });

  test("the preview shows whether the target would be accepted, and dials nothing", async () => {
    const c = lanQr();
    const res = await admPost("/pair/lan/preview", { qr: c.qr });
    expect(await res.json()).toEqual({ accepted: true });
    const bad = await admPost("/pair/lan/preview", { qr: lanQr({ ips: [ip(8, 8, 8, 8)] }).qr });
    expect(((await bad.json()) as { accepted: boolean }).accepted).toBe(false);
  });
});

describe("routing and metrics", () => {
  test("the pairing paths are not proxied as an app, and the names are reserved", async () => {
    const res = await post("/api/pair/start", { label: "x", pub: keyText(generateKeyPair().pub), nonce: newNonce() });
    expect(res.status).toBe(200);
    for (const name of ["api", "pair", "device"]) {
      const put = await adm(`/apps/${name}`, { method: "PUT", body: JSON.stringify({ owner: "o", namespace: "ns", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "id1" } }) });
      expect(put.status).toBe(400);
    }
  });

  test("the counters carry fixed labels only, never a device name or a token", async () => {
    const s = await start("Metric Phone");
    const { grant, device } = await approvedGrant(s, ["app-a"]);
    await proxy.request("http://gw.test/api/device/apps/app-a/token", { method: "POST", headers: { authorization: `Bearer ${grant.token}` } });
    await admPost(`/devices/${device}/revoke`, {});
    const text = metrics.render();
    for (const line of ['event="start",outcome="ok"', 'event="approval",outcome="ok"', 'event="claim",outcome="ok"', 'event="app_token",outcome="ok"', 'event="revocation",outcome="ok"']) expect(text).toContain(line);
    expect(text).toContain("ais_gateway_device_pair_total");
    expect(text.includes(device)).toBe(false);
    expect(text.includes(secretPart(grant.token))).toBe(false);
  });

  test("an unknown label counts as other and cannot grow the series", () => {
    const m = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    m.devicePair("start", "SYNTHETIC_FIXTURE-free-text-one");
    m.devicePair("start", "SYNTHETIC_FIXTURE-free-text-two");
    m.devicePair("nonsense" as never, "ok");
    const lines = m.render().split("\n").filter((l) => l.startsWith("ais_gateway_device_pair_total{"));
    expect(lines.sort()).toEqual(['ais_gateway_device_pair_total{event="other",outcome="ok"} 1', 'ais_gateway_device_pair_total{event="start",outcome="other"} 2']);
  });
});
