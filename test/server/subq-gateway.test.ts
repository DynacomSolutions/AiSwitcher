import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeFileKind, HomeFileMeta, HomeFileRow, PutResult } from "../../src/gateway/home-store.ts";
import { parseSubqKey, subqKeyFingerprint, subqKeyRowPath } from "../../src/identities/subq-key.ts";
import { createApp } from "../../src/server/app.ts";
import { GatewayAppsEnsurer, defaultCandidates, subqCandidates } from "../../src/server/gateway-ensure.ts";
import { GATEWAY_EDITABLE_TOOLS, gatewaySubqAuthEntries, listGatewayRegistries, registryStorePath, type GatewayRegistryDeps } from "../../src/server/gateway-registry.ts";
import { GATEWAY_IDENTITY_TOOLS } from "../../src/server/gateway-identities.ts";
import { subqAuthEntries } from "../../src/server/subq-auth.ts";

/**
 * SubQ in gateway mode: DB-first create, set key, retire, unretire and delete over an in-memory store with the real compare-and-swap rule.
 * A key is write-only: it is never echoed, never written to a file, and a retirement removes it from the store. Every key-shaped value is synthetic.
 */

const KEY = "SYNTHETIC_FIXTURE-subq-key-console-0001";
const ROW = ".ais/subq/identities.json";
const KEY_ROW = subqKeyRowPath("sq-a");

interface Row {
  content: Buffer;
  account: string | null;
  kind: HomeFileKind;
  version: number;
}
interface PutLog {
  path: string;
  account: string | null;
  kind: HomeFileKind;
  expectedVersion: number | null | undefined;
  ok: boolean;
}

function memStore() {
  const rows = new Map<string, Row>();
  let counter = 0;
  const puts: PutLog[] = [];
  let fail: (() => never) | undefined;
  const meta = (path: string, r: Row): HomeFileMeta => ({ path, account: r.account, kind: r.kind, sha256: createHash("sha256").update(r.content).digest("hex"), version: r.version });
  const store: NonNullable<GatewayRegistryDeps["store"]> = {
    list: async () => [...rows].map(([p, r]) => meta(p, r)),
    get: async (paths) => paths.flatMap((p): HomeFileRow[] => (rows.has(p) ? [{ ...meta(p, rows.get(p)!), content: rows.get(p)!.content }] : [])),
    put: async (path, content, opts): Promise<PutResult> => {
      if (fail) fail();
      const cur = rows.get(path);
      const exp = opts.expectedVersion;
      const ok = exp === undefined || (exp === null ? cur === undefined : cur?.version === exp);
      puts.push({ path, account: opts.account, kind: opts.kind, expectedVersion: exp, ok });
      if (!ok) return { ok: false, ...(cur ? { current: meta(path, cur) } : {}) };
      rows.set(path, { content, account: opts.account, kind: opts.kind, version: ++counter });
      return { ok: true, version: counter };
    },
    close: async () => undefined,
  };
  return {
    store,
    rows,
    puts,
    text: (path: string) => rows.get(path)?.content.toString("utf8"),
    json: (path: string) => JSON.parse(rows.get(path)!.content.toString("utf8")) as { identities: Array<Record<string, unknown>> },
    failNextPuts: (fn: () => never) => {
      fail = fn;
    },
    allText: () => [...rows.values()].map((r) => r.content.toString("utf8")).join("\n"),
  };
}

const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const mutating = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };
const call = (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: mutating, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

let membersDir: string;
let previousMembers: string | undefined;
beforeAll(async () => {
  membersDir = await mkdtemp(join(tmpdir(), "ais-subq-members-"));
  previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
  process.env.AIS_GATEWAY_MEMBERS_DIR = membersDir;
});
afterAll(async () => {
  if (previousMembers === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  else process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
  await rm(membersDir, { recursive: true, force: true });
});

describe("subq registry in gateway mode", () => {
  test("subq is an editable and an addable gateway tool, kept in a derived store row", () => {
    expect([...GATEWAY_EDITABLE_TOOLS]).toContain("subq");
    expect([...GATEWAY_IDENTITY_TOOLS]).toContain("subq");
    expect(registryStorePath("subq")).toBe(ROW);
  });

  test("add, update, retire, unretire and delete write the derived row by compare-and-swap, and nothing is written to disk", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A", description: "first key" });
    expect(res.status).toBe(201);
    const added = (await res.json()) as { tool: string; identity: { name: string; configDir: string } };
    expect(added).toMatchObject({ tool: "subq", identity: { name: "sq-a", configDir: "~/.ais/gateway-members/subq/sq-a" } });
    expect(m.puts.at(-1)).toMatchObject({ path: ROW, kind: "derived", expectedVersion: null, ok: true });
    expect(m.json(ROW).identities[0]).toMatchObject({ name: "sq-a", label: "SQ A", description: "first key" });
    // A taken name, a pool and a bad name are refused.
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "again" })).status).toBe(409);
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-b", label: "x", pool: "some-pool" })).status).toBe(400);
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "Bad Name", label: "x" })).status).toBe(400);

    expect((await call(app, "PATCH", "/api/identities/subq/sq-a", { label: "SQ A2" })).status).toBe(200);
    expect(m.json(ROW).identities[0]).toMatchObject({ label: "SQ A2" });
    expect((await call(app, "POST", "/api/identities/subq/sq-a/retire")).status).toBe(200);
    expect(m.json(ROW).identities[0]).toMatchObject({ retired: true });
    expect((await call(app, "POST", "/api/identities/subq/sq-a/unretire")).status).toBe(200);
    expect(m.json(ROW).identities[0]).not.toHaveProperty("retired");
    expect((await call(app, "DELETE", "/api/identities/subq/sq-a")).status).toBe(200);
    expect(m.json(ROW).identities).toEqual([]);
    for (const p of m.puts) if (p.path === ROW) expect(p.kind).toBe("derived");
    expect(existsSync(join(homedir(), ".ais", "subq"))).toBe(false);
  });
});

describe("POST /api/auth/subq-key", () => {
  const withIdentity = async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" })).status).toBe(201);
    return { m, app };
  };

  test("stores the key as an encrypted-store login row of the account, by compare-and-swap, and never echoes it", async () => {
    const { m, app } = await withIdentity();
    const res = await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: `  ${KEY}  ` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(text).not.toContain(KEY);
    expect(m.puts.at(-1)).toMatchObject({ path: KEY_ROW, account: "subq/sq-a", kind: "login", expectedVersion: null, ok: true });
    expect(KEY_ROW).toBe(".ais/gateway-members/subq/sq-a/api-key.json");
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBe(KEY);
    // A rotation is a version-checked overwrite of the same row.
    const before = m.rows.get(KEY_ROW)!.version;
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: `${KEY}-2` })).status).toBe(200);
    expect(m.puts.at(-1)).toMatchObject({ path: KEY_ROW, expectedVersion: before, ok: true });
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBe(`${KEY}-2`);
    // No file on this disk.
    expect(existsSync(join(homedir(), ".ais", "gateway-members", "subq"))).toBe(false);
    expect(existsSync(join(membersDir, "subq"))).toBe(false);
  });

  test("refuses an empty key, an unknown identity, a retired identity and a console with no gateway store", async () => {
    const { m, app } = await withIdentity();
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: "" })).status).toBe(400);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: "   " })).status).toBe(400);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a" })).status).toBe(400);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "ghost", apiKey: KEY })).status).toBe(404);
    expect((await call(app, "POST", "/api/auth/subq-key", { apiKey: KEY })).status).toBe(400);
    await call(app, "POST", "/api/identities/subq/sq-a/retire");
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY })).status).toBe(409);
    expect(m.rows.has(KEY_ROW)).toBe(false);
    const local = createApp({ ...base, gatewayRegistry: { enabled: false } });
    expect((await call(local, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY })).status).toBe(409);
  });

  test("refuses an over-long key, control characters and malformed JSON with 400", async () => {
    const { m, app } = await withIdentity();
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: "x".repeat(4097) })).status).toBe(400);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: `${KEY}\nINJECTED` })).status).toBe(400);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: `${KEY}\r\n` })).status).toBe(200);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: `${KEY}\u0000` })).status).toBe(400);
    const bad = await app.request("/api/auth/subq-key", { method: "POST", headers: mutating, body: "{not json" });
    expect(bad.status).toBe(400);
    const arr = await app.request("/api/auth/subq-key", { method: "POST", headers: mutating, body: "null" });
    expect(arr.status).toBe(400);
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBe(KEY);
  });

  test("it needs the console header and the loopback guard like every write", async () => {
    const { app } = await withIdentity();
    const noHeader = await app.request("/api/auth/subq-key", { method: "POST", headers: { Host: "127.0.0.1:47129", "content-type": "application/json" }, body: JSON.stringify({ identity: "sq-a", apiKey: KEY }) });
    expect(noHeader.status).toBeGreaterThanOrEqual(400);
    const { m } = await withIdentity();
    const remote = createApp({ ...base, peerAddress: "203.0.113.9", gatewayRegistry: { store: m.store } });
    expect((await remote.request("/api/auth/subq-key", { method: "POST", headers: mutating, body: JSON.stringify({ identity: "sq-a", apiKey: KEY }) })).status).toBe(401);
  });

  test("a store that fails the write fails the request loudly and never echoes the key", async () => {
    const { m, app } = await withIdentity();
    m.failNextPuts(() => {
      throw new Error("gateway store API unreachable (TimeoutError)");
    });
    const res = await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain(KEY);
  });
});

describe("retiring a subq identity purges its key", () => {
  test("the key row becomes an empty marker, a retirement marker is written, and no key text stays in the store", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" });
    await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY });
    expect(m.allText()).toContain(KEY);
    const res = await call(app, "POST", "/api/identities/subq/sq-a/retire");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { purge: { removed: string[]; warnings: string[] } };
    expect(body.purge.removed).toContain(KEY_ROW);
    expect(m.allText()).not.toContain(KEY);
    expect(m.rows.get(KEY_ROW)).toMatchObject({ kind: "marker" });
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBeUndefined();
    expect(m.text(".ais/gateway-members/subq/sq-a/login-revoked.json")).toContain('"retired"');
    // Retiring again finishes nothing new, and unretire never brings the key back.
    expect((await call(app, "POST", "/api/identities/subq/sq-a/retire")).status).toBe(200);
    expect((await call(app, "POST", "/api/identities/subq/sq-a/unretire")).status).toBe(200);
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBeUndefined();
    expect(m.allText()).not.toContain(KEY);
  });

  test("a retirement whose purge fails says so and finishes on the next retire", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" });
    await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY });
    const real = m.store.put;
    m.store.put = async (path, content, opts) => {
      if (path === KEY_ROW) throw new Error("gateway store API unreachable (TimeoutError)");
      return real(path, content, opts);
    };
    const res = await call(app, "POST", "/api/identities/subq/sq-a/retire");
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(((await res.json()) as { error: string }).error).toContain("credentials could not all be removed");
    m.store.put = real;
    expect((await call(app, "POST", "/api/identities/subq/sq-a/retire")).status).toBe(200);
    expect(m.allText()).not.toContain(KEY);
  });
});

describe("subqAuthEntries (the Auth page rows)", () => {
  test("one row per live identity: missing without a key, ok with a fingerprint and never the key; retired identities are not listed", async () => {
    const { writeSubqKey } = await import("../../src/identities/subq-key.ts");
    const { writeFile, mkdir } = await import("node:fs/promises");
    const root = await mkdtemp(join(tmpdir(), "ais-subq-auth-"));
    try {
      const registry = join(root, "identities.json");
      await mkdir(root, { recursive: true });
      await writeFile(registry, JSON.stringify({ version: 1, identities: [{ name: "b-live", label: "B", configDir: "~/x/b-live" }, { name: "a-keyless", label: "A", configDir: "~/x/a-keyless" }, { name: "c-old", label: "C", configDir: "~/x/c-old", retired: true }] }));
      await writeSubqKey("b-live", KEY, root);
      const entries = await subqAuthEntries(root, registry);
      expect(entries.map((e) => [e.identity, e.state, e.kind, e.toolName])).toEqual([
        ["a-keyless", "missing", "apikey", "subq"],
        ["b-live", "ok", "apikey", "subq"],
      ]);
      expect(entries.every((e) => e.fixable.includes("subq-key"))).toBe(true);
      expect(JSON.stringify(entries)).not.toContain(KEY);
      expect(entries[1]!.detail).toMatch(/\([0-9a-f]{12}\)/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("deleting a subq identity purges its key", () => {
  test("the key row is tombstoned, so a re-added identity of the same name never inherits the old key", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" });
    await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY });
    expect(m.allText()).toContain(KEY);
    expect((await call(app, "DELETE", "/api/identities/subq/sq-a")).status).toBe(200);
    expect(m.allText()).not.toContain(KEY);
    expect(m.rows.get(KEY_ROW)).toMatchObject({ kind: "marker" });
    expect(parseSubqKey(m.text(KEY_ROW)!)).toBeUndefined();
  });
});

describe("DB-first reads in gateway mode (empty local disk)", () => {
  test("listGatewayRegistries and GET /api/identities return stored subq identities with no duplicate and no disk file", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A", description: "from store" })).status).toBe(201);

    const listed = await listGatewayRegistries({ store: m.store });
    const subqRegs = listed.registries.filter((r) => r.toolName === "subq");
    expect(subqRegs).toHaveLength(1);
    expect(subqRegs[0]).toMatchObject({
      toolName: "subq",
      readOnly: true,
      path: ROW,
      identities: [{ name: "sq-a", label: "SQ A", description: "from store", configDirExists: true }],
    });

    const res = await app.request("/api/identities", { headers: { Host: "127.0.0.1:47129" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { registries: Array<{ toolName: string; readOnly?: true; identities: Array<{ name: string; configDirExists: boolean }> }> };
    const apiSubq = body.registries.filter((r) => r.toolName === "subq");
    expect(apiSubq).toHaveLength(1);
    expect(apiSubq[0]!.readOnly).toBe(true);
    expect(apiSubq[0]!.identities).toMatchObject([{ name: "sq-a", configDirExists: true }]);
    expect(existsSync(join(membersDir, "subq"))).toBe(false);
  });

  test("gatewaySubqAuthEntries and GET /api/auth read SubQ auth status from the store (missing, ok with fingerprint, missing after purge)", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" })).status).toBe(201);
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-b", label: "SQ B" })).status).toBe(201);

    // Before key is set: both missing.
    expect(await gatewaySubqAuthEntries({ store: m.store })).toEqual([
      { toolName: "subq", identity: "sq-a", kind: "apikey", state: "missing", detail: "no SubQ API key yet: set it to let the gateway use this account", fixable: ["subq-key"] },
      { toolName: "subq", identity: "sq-b", kind: "apikey", state: "missing", detail: "no SubQ API key yet: set it to let the gateway use this account", fixable: ["subq-key"] },
    ]);

    // After key is set for sq-a: ok with fingerprint, never echoing the key.
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY })).status).toBe(200);
    const entries = await gatewaySubqAuthEntries({ store: m.store });
    expect(entries).toEqual([
      { toolName: "subq", identity: "sq-a", kind: "apikey", state: "ok", detail: `SubQ API key stored (${subqKeyFingerprint(KEY)})`, fixable: ["subq-key"] },
      { toolName: "subq", identity: "sq-b", kind: "apikey", state: "missing", detail: "no SubQ API key yet: set it to let the gateway use this account", fixable: ["subq-key"] },
    ]);
    expect(JSON.stringify(entries)).not.toContain(KEY);

    // GET /api/auth includes the store-backed SubQ rows.
    const res = await app.request("/api/auth", { headers: { Host: "127.0.0.1:47129" } });
    expect(res.status).toBe(200);
    const authBody = (await res.json()) as { entries: Array<{ toolName: string; identity: string; state: string; detail: string }> };
    const subqRows = authBody.entries.filter((e) => e.toolName === "subq");
    expect(subqRows).toMatchObject([
      { toolName: "subq", identity: "sq-a", state: "ok", detail: `SubQ API key stored (${subqKeyFingerprint(KEY)})` },
      { toolName: "subq", identity: "sq-b", state: "missing" },
    ]);
    expect(JSON.stringify(authBody)).not.toContain(KEY);

    // Retire + unretire purges the key row to a marker: state returns to missing.
    expect((await call(app, "POST", "/api/identities/subq/sq-a/retire")).status).toBe(200);
    expect((await gatewaySubqAuthEntries({ store: m.store })).map((e) => e.identity)).toEqual(["sq-b"]);
    expect((await call(app, "POST", "/api/identities/subq/sq-a/unretire")).status).toBe(200);
    expect(await gatewaySubqAuthEntries({ store: m.store })).toMatchObject([
      { identity: "sq-a", state: "missing" },
      { identity: "sq-b", state: "missing" },
    ]);
  });

  test("subqCandidates and GatewayAppsEnsurer discover stored SubQ accounts and create t3-subq-<identity> and agents-subq with an empty local disk", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-a", label: "SQ A" })).status).toBe(201);
    expect((await call(app, "POST", "/api/gateway/identities/subq", { name: "sq-keyless", label: "SQ Keyless" })).status).toBe(201);
    expect((await call(app, "POST", "/api/auth/subq-key", { identity: "sq-a", apiKey: KEY })).status).toBe(200);

    const cand = await subqCandidates(undefined, undefined, { store: m.store });
    expect(cand).toMatchObject({ pins: ["sq-a"], pool: true });
    expect(await defaultCandidates("subq", { gatewayRegistry: { store: m.store } })).toMatchObject({ pins: ["sq-a"], pool: true });

    // Point AIS_GATEWAY_MEMBERS_DIR at a non-existent folder to prove ensureGatewayApps needs no local member store for SubQ.
    const prev = process.env.AIS_GATEWAY_MEMBERS_DIR;
    const prevNs = process.env.AIS_GATEWAY_APPS_NAMESPACE;
    const prevProxyUrl = process.env.AIS_GATEWAY_PROXY_URL;
    process.env.AIS_GATEWAY_MEMBERS_DIR = join(membersDir, "does-not-exist");
    process.env.AIS_GATEWAY_APPS_NAMESPACE = "agents";
    process.env.AIS_GATEWAY_PROXY_URL = "https://proxy.example.test";
    const apps = new Map<string, Record<string, unknown>>();
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const pathname = new URL(url).pathname;
      if (method === "GET" && pathname === "/apps") return Response.json({ apps: [...apps.values()] });
      const mPut = /^\/apps\/([^/]+)$/.exec(pathname);
      if (method === "PUT" && mPut) {
        const name = mPut[1]!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        apps.set(name, { name, state: "active", tokens: [], ...body });
        return Response.json({ app: apps.get(name) }, { status: 201 });
      }
      const mGet = /^\/apps\/([^/]+)$/.exec(pathname);
      if (method === "GET" && mGet) {
        const found = apps.get(mGet[1]!);
        return found ? Response.json(found) : new Response("not found", { status: 404 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    try {
      const ensurer = new GatewayAppsEnsurer({
        admin: { url: "https://gateway.example.test", token: "SYNTHETIC_FIXTURE-admin" },
        secretsPath: join(membersDir, "no-secrets"),
        fetch: fakeFetch,
        kubectl: async () => ({ code: 1, stderr: "forbidden" }),
        env: { KUBERNETES_SERVICE_HOST: "kubernetes.default.svc.invalid" },
        gatewayRegistry: { store: m.store },
        log: () => {},
      });
      const result = await ensurer.run({ provider: "subq", identity: "sq-a" });
      expect(result.failed).toEqual([]);
      expect(result.created.map((c) => c.name).sort()).toEqual(["agents-subq", "t3-subq-sq-a"]);
    } finally {
      if (prev === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
      else process.env.AIS_GATEWAY_MEMBERS_DIR = prev;
      if (prevNs === undefined) delete process.env.AIS_GATEWAY_APPS_NAMESPACE;
      else process.env.AIS_GATEWAY_APPS_NAMESPACE = prevNs;
      if (prevProxyUrl === undefined) delete process.env.AIS_GATEWAY_PROXY_URL;
      else process.env.AIS_GATEWAY_PROXY_URL = prevProxyUrl;
    }
  });
});
