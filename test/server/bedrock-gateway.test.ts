import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HomeFileKind, HomeFileMeta, HomeFileRow, PutResult } from "../../src/gateway/home-store.ts";
import { parseBedrockKey } from "../../src/identities/bedrock-key.ts";
import { createApp } from "../../src/server/app.ts";
import { GATEWAY_IDENTITY_TOOLS } from "../../src/server/gateway-identities.ts";
import { GATEWAY_EDITABLE_TOOLS, gatewayBedrockAuthEntries, gatewayRetireIdentity, gatewayUnretireIdentity, gatewayWriteBedrockKey, listGatewayRegistries, type GatewayRegistryDeps } from "../../src/server/gateway-registry.ts";

/**
 * Gateway mode for the Bedrock provider: the identity registry, the API key and the region are rows of the PostgreSQL store, and nothing is
 * written to a file. Every test runs the real route over an in-memory store with the real compare-and-swap rule. Keys are synthetic.
 */

const KEY = "SYNTHETIC_FIXTURE-bedrock-key-route-0001";
const REGISTRY_ROW = ".ais/bedrock/identities.json";
const keyRow = (name: string): string => `.ais/gateway-members/bedrock/${name}/api-key.json`;

interface Row {
  content: Buffer;
  account: string | null;
  kind: HomeFileKind;
  version: number;
}

function memStore() {
  const rows = new Map<string, Row>();
  let counter = 0;
  const puts: Array<{ path: string; account: string | null; kind: HomeFileKind; expectedVersion: number | null | undefined }> = [];
  const meta = (path: string, r: Row): HomeFileMeta => ({ path, account: r.account, kind: r.kind, sha256: createHash("sha256").update(r.content).digest("hex"), version: r.version });
  const store: NonNullable<GatewayRegistryDeps["store"]> = {
    list: async () => [...rows].map(([p, r]) => meta(p, r)),
    get: async (paths) => paths.flatMap((p): HomeFileRow[] => (rows.has(p) ? [{ ...meta(p, rows.get(p)!), content: rows.get(p)!.content }] : [])),
    put: async (path, content, opts): Promise<PutResult> => {
      const cur = rows.get(path);
      const exp = opts.expectedVersion;
      const ok = exp === undefined || (exp === null ? cur === undefined : cur?.version === exp);
      puts.push({ path, account: opts.account, kind: opts.kind, expectedVersion: exp });
      if (!ok) return { ok: false, ...(cur ? { current: meta(path, cur) } : {}) };
      rows.set(path, { content, account: opts.account, kind: opts.kind, version: ++counter });
      return { ok: true, version: counter };
    },
    close: async () => undefined,
  };
  return { store, rows, puts, text: (path: string) => rows.get(path)?.content.toString("utf8") };
}

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const mutating = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };
const call = (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) => app.request(path, { method, headers: mutating, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

let membersDir: string | undefined;
let before: string[];
beforeAll(() => {
  // The row path is the member store path relative to HOME: the default root is what a replica reads.
  membersDir = process.env.AIS_GATEWAY_MEMBERS_DIR;
  delete process.env.AIS_GATEWAY_MEMBERS_DIR;
});
afterAll(() => {
  if (membersDir !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = membersDir;
});
const folder = join(homedir(), ".ais", "gateway-members", "bedrock");
const listing = (): string[] => (existsSync(folder) ? readdirSync(folder) : []);
beforeEach(() => {
  before = listing();
});
afterEach(() => {
  // Nothing was written to the member store folder of this host.
  expect(listing()).toEqual(before);
});

async function withIdentity(name = "acct-a") {
  const m = memStore();
  const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
  const res = await call(app, "POST", "/api/gateway/identities/bedrock", { name, label: "Account A" });
  expect(res.status).toBe(201);
  return { m, app };
}

describe("add a Bedrock account", () => {
  test("the registry row is a derived store row, holds no key, and the add needs no host", async () => {
    const { m } = await withIdentity();
    expect(m.puts).toEqual([{ path: REGISTRY_ROW, account: null, kind: "derived", expectedVersion: null }]);
    const file = JSON.parse(m.text(REGISTRY_ROW)!) as { identities: Array<{ name: string; configDir: string }> };
    expect(file.identities).toMatchObject([{ name: "acct-a", configDir: "~/.ais/gateway-members/bedrock/acct-a" }]);
    expect(m.text(REGISTRY_ROW)).not.toMatch(/key|token/i);
  });

  test("a taken name is a 409, a pool and a bad name are 400", async () => {
    const { m, app } = await withIdentity();
    m.puts.length = 0;
    expect((await call(app, "POST", "/api/gateway/identities/bedrock", { name: "acct-a", label: "Again" })).status).toBe(409);
    expect((await call(app, "POST", "/api/gateway/identities/bedrock", { name: "acct-b", label: "B", pool: "some-pool" })).status).toBe(400);
    expect((await call(app, "POST", "/api/gateway/identities/bedrock", { name: "Bad Name", label: "B" })).status).toBe(400);
    expect(m.puts).toHaveLength(0);
  });

  test("bedrock is an editable and an addable gateway tool, kept in a derived store row and read directly from the store by listGatewayRegistries", async () => {
    expect((GATEWAY_EDITABLE_TOOLS as readonly string[]).includes("bedrock")).toBe(true);
    expect((GATEWAY_IDENTITY_TOOLS as readonly string[]).includes("bedrock")).toBe(true);
    const { m } = await withIdentity();
    const listed = await listGatewayRegistries({ store: m.store });
    const bedrockRegs = listed.registries.filter((r) => r.toolName === "bedrock");
    expect(bedrockRegs).toHaveLength(1);
    expect(bedrockRegs[0]).toMatchObject({
      toolName: "bedrock",
      readOnly: true,
      path: REGISTRY_ROW,
      identities: [{ name: "acct-a", label: "Account A", configDirExists: true }],
    });
  });
});

describe("POST /api/auth/bedrock-key", () => {
  test("stores the key and region as one login row of the account, and never echoes the key", async () => {
    const { m, app } = await withIdentity();
    m.puts.length = 0;
    const res = await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "eu-west-1" });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text)).toMatchObject({ ok: true, region: "eu-west-1", fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(m.puts).toEqual([{ path: keyRow("acct-a"), account: "bedrock/acct-a", kind: "login", expectedVersion: null }]);
    expect(parseBedrockKey(m.text(keyRow("acct-a"))!)).toEqual({ apiKey: KEY, region: "eu-west-1" });
  });

  test("a second write replaces the key by compare-and-swap on the version it read", async () => {
    const { m, app } = await withIdentity();
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" });
    m.puts.length = 0;
    const versionRead = m.rows.get(keyRow("acct-a"))!.version;
    expect((await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: `${KEY}-2`, region: "us-west-2" })).status).toBe(200);
    expect(m.puts[0]).toMatchObject({ path: keyRow("acct-a"), expectedVersion: versionRead });
    expect(parseBedrockKey(m.text(keyRow("acct-a"))!)).toEqual({ apiKey: `${KEY}-2`, region: "us-west-2" });
  });

  test("an invalid region is a 400 and writes nothing (SSRF and host injection)", async () => {
    const { m, app } = await withIdentity();
    m.puts.length = 0;
    for (const region of ["evil.example", "us-east-1.evil.example", "us-east-1@evil.example", "us-east-1/x", "US-EAST-1", "", "us-east-12", 7, null, undefined]) {
      const res = await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region });
      expect([String(region), res.status]).toEqual([String(region), 400]);
      expect(await res.text()).not.toContain(KEY);
    }
    expect(m.puts).toHaveLength(0);
  });

  test("an empty, spaced or oversized key is a 400", async () => {
    const { m, app } = await withIdentity();
    m.puts.length = 0;
    for (const apiKey of ["", "two words", "line\nbreak", "x".repeat(5000), 1, null, undefined]) {
      expect([String(apiKey).slice(0, 8), (await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey, region: "us-east-1" })).status]).toEqual([String(apiKey).slice(0, 8), 400]);
    }
    expect(m.puts).toHaveLength(0);
  });

  test("an unknown identity is a 404, a retired one a 409", async () => {
    const { m, app } = await withIdentity();
    expect((await call(app, "POST", "/api/auth/bedrock-key", { identity: "nobody", apiKey: KEY, region: "us-east-1" })).status).toBe(404);
    await call(app, "POST", "/api/identities/bedrock/acct-a/retire");
    m.puts.length = 0;
    expect((await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" })).status).toBe(409);
    expect(m.puts).toHaveLength(0);
  });

  test("a console without the gateway store refuses, and keeps the key off its disk", async () => {
    const app = createApp({ ...base, gatewayRegistry: { enabled: false } });
    const res = await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(KEY);
  });

  test("a store that fails is an error, never a saved key", async () => {
    const { m } = await withIdentity();
    const failing: NonNullable<GatewayRegistryDeps["store"]> = { ...m.store, put: async () => { throw new Error("store down"); } };
    const err = await gatewayWriteBedrockKey("acct-a", KEY, "us-east-1", { store: failing }).then(() => undefined, (e: unknown) => e);
    expect((err as { status?: number }).status).toBe(502);
    expect(String((err as Error).message)).not.toContain(KEY);
  });

  test("needs the console header like every mutation", async () => {
    const { app } = await withIdentity();
    const res = await app.request("/api/auth/bedrock-key", { method: "POST", headers: { Host: "127.0.0.1:47129", "content-type": "application/json" }, body: JSON.stringify({ identity: "acct-a", apiKey: KEY, region: "us-east-1" }) });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("the Auth page rows", () => {
  test("missing before a key, ok after it, with the region and a fingerprint and never the key", async () => {
    const { m, app } = await withIdentity();
    const deps = { store: m.store };
    expect(await gatewayBedrockAuthEntries(deps)).toMatchObject([{ toolName: "bedrock", identity: "acct-a", kind: "apikey", state: "missing", fixable: ["bedrock-key"] }]);
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "ap-southeast-1" });
    const rows = await gatewayBedrockAuthEntries(deps);
    expect(rows).toMatchObject([{ toolName: "bedrock", identity: "acct-a", state: "ok", fixable: ["bedrock-key"] }]);
    expect(rows[0]!.detail).toContain("ap-southeast-1");
    expect(JSON.stringify(rows)).not.toContain(KEY);
  });

  test("a store with no Bedrock registry gives no rows and no row is written", async () => {
    const m = memStore();
    expect(await gatewayBedrockAuthEntries({ store: m.store })).toEqual([]);
    expect(m.puts).toHaveLength(0);
  });
});

describe("retire, unretire and delete", () => {
  test("retiring purges the key row, so no key stays in the store", async () => {
    const { m, app } = await withIdentity();
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" });
    expect(m.text(keyRow("acct-a"))).toContain(KEY);
    const res = await call(app, "POST", "/api/identities/bedrock/acct-a/retire");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { identities: Array<{ retired?: true }>; purge: { removed: string[]; warnings: string[] } };
    expect(body.identities[0]!.retired).toBe(true);
    expect(body.purge.removed).toContain(keyRow("acct-a"));
    // A tombstone: no key, no region, and no longer a login row of the account.
    expect(m.text(keyRow("acct-a"))).toBe("{}\n");
    expect(m.rows.get(keyRow("acct-a"))!.kind).toBe("marker");
    expect(parseBedrockKey(m.text(keyRow("acct-a"))!)).toBeUndefined();
    for (const row of m.rows.values()) expect(row.content.toString("utf8")).not.toContain(KEY);
    // The Auth page lists no row for a retired account.
    expect(await gatewayBedrockAuthEntries({ store: m.store })).toEqual([]);
  });

  test("unretire does not bring the key back", async () => {
    const { m } = await withIdentity();
    const deps = { store: m.store };
    await gatewayWriteBedrockKey("acct-a", KEY, "us-east-1", deps);
    await gatewayRetireIdentity("bedrock", "acct-a", deps);
    await gatewayUnretireIdentity("bedrock", "acct-a", deps);
    expect(parseBedrockKey(m.text(keyRow("acct-a"))!)).toBeUndefined();
    expect(await gatewayBedrockAuthEntries(deps)).toMatchObject([{ identity: "acct-a", state: "missing" }]);
  });

  test("retiring an account that never had a key succeeds, and retiring twice finishes the purge", async () => {
    const { m } = await withIdentity();
    const deps = { store: m.store };
    expect((await gatewayRetireIdentity("bedrock", "acct-a", deps)).purge.warnings).toEqual([]);
    expect((await gatewayRetireIdentity("bedrock", "acct-a", deps)).identities[0]!.retired).toBe(true);
  });

  test("one account's retirement leaves another account's key alone", async () => {
    const { m, app } = await withIdentity();
    await call(app, "POST", "/api/gateway/identities/bedrock", { name: "acct-b", label: "B" });
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" });
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-b", apiKey: `${KEY}-b`, region: "us-west-2" });
    await call(app, "POST", "/api/identities/bedrock/acct-a/retire");
    expect(parseBedrockKey(m.text(keyRow("acct-b"))!)).toEqual({ apiKey: `${KEY}-b`, region: "us-west-2" });
  });

  test("delete removes the registry entry in the store and writes no file", async () => {
    const { m, app } = await withIdentity();
    const res = await call(app, "DELETE", "/api/identities/bedrock/acct-a");
    expect(res.status).toBe(200);
    expect((JSON.parse(m.text(REGISTRY_ROW)!) as { identities: unknown[] }).identities).toEqual([]);
  });

  test("delete purges the key row, so a re-added account of the same name never inherits the old key", async () => {
    const { m, app } = await withIdentity();
    await call(app, "POST", "/api/auth/bedrock-key", { identity: "acct-a", apiKey: KEY, region: "us-east-1" });
    expect(m.text(keyRow("acct-a"))).toContain(KEY);
    expect((await call(app, "DELETE", "/api/identities/bedrock/acct-a")).status).toBe(200);
    // A tombstone: no key, no region, and no longer a login row of the account.
    expect(m.text(keyRow("acct-a"))).toBe("{}\n");
    expect(m.rows.get(keyRow("acct-a"))!.kind).toBe("marker");
    for (const row of m.rows.values()) expect(row.content.toString("utf8")).not.toContain(KEY);
    // The same name again starts with no key.
    expect((await call(app, "POST", "/api/gateway/identities/bedrock", { name: "acct-a", label: "Again" })).status).toBe(201);
    expect(parseBedrockKey(m.text(keyRow("acct-a"))!)).toBeUndefined();
    expect(await gatewayBedrockAuthEntries({ store: m.store })).toMatchObject([{ identity: "acct-a", state: "missing" }]);
  });
});
