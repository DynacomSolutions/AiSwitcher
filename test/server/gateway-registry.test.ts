import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_CONFIGS } from "../../src/cli/identities/resolve-tool.ts";
import { importHome } from "../../src/gateway/home-import.ts";
import type { HomeFileKind, HomeFileMeta, HomeFileRow, PgHomeStore, PutResult } from "../../src/gateway/home-store.ts";
import { gatewayAdoptLogin } from "../../src/server/gateway-login.ts";
import { defaultCandidates } from "../../src/server/gateway-ensure.ts";
import { GEMINI_PROVIDER, geminiGrantPath } from "../../src/identities/gemini-grant.ts";
import { GEMINI_ULTRA_REQUIRED_SCOPE } from "../../src/identities/gemini-oauth.ts";
import { GATEWAY_REGISTRY_TOOLS, gatewayModeActive, loadGatewayPoolRefs, registryStorePath, type GatewayRegistryDeps } from "../../src/server/gateway-registry.ts";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import { GeminiLoginManager } from "../../src/server/gemini-login.ts";
import type { AuthEntryDto, LoginFlowDto, RegistriesDto } from "../../src/server/types.ts";
import { LoginFlowManager } from "../../src/server/login-flows.ts";
import { createIdentityInRegistry, listRegistries } from "../../src/server/registries.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

/**
 * Gateway mode: the PostgreSQL store is the only place an identity, a pool or a credential is written. Each test runs the real route
 * over an in-memory store with the real compare-and-swap rule, and checks that no registry file on disk was created or changed.
 */

const SYNTHETIC_KEY = "SYNTHETIC_FIXTURE-zai-key-value";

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

/** An in-memory store with the PgHomeStore rules: version counter, `expectedVersion` undefined / null / number. */
function memStore(seed: Record<string, { content: unknown; kind?: HomeFileKind; account?: string | null }> = {}) {
  const rows = new Map<string, Row>();
  let counter = 0;
  const puts: PutLog[] = [];
  for (const [path, r] of Object.entries(seed)) rows.set(path, { content: Buffer.from(typeof r.content === "string" ? r.content : JSON.stringify(r.content)), account: r.account ?? null, kind: r.kind ?? "registry", version: ++counter });
  let failPut: (() => never) | undefined;
  const meta = (path: string, r: Row): HomeFileMeta => ({ path, account: r.account, kind: r.kind, sha256: createHash("sha256").update(r.content).digest("hex"), version: r.version });
  const store: NonNullable<GatewayRegistryDeps["store"]> = {
    list: async () => [...rows].map(([p, r]) => meta(p, r)),
    get: async (paths) => paths.flatMap((p): HomeFileRow[] => (rows.has(p) ? [{ ...meta(p, rows.get(p)!), content: rows.get(p)!.content }] : [])),
    put: async (path, content, opts): Promise<PutResult> => {
      if (failPut) failPut();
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
    json: (path: string) => JSON.parse(rows.get(path)!.content.toString("utf8")) as { identities: Array<Record<string, unknown>>; deleted?: Array<{ name: string }> },
    text: (path: string) => rows.get(path)?.content.toString("utf8"),
    failNextPuts: (fn: () => never) => {
      failPut = fn;
    },
  };
}

const registry = (identities: unknown[]) => ({ version: 1, identities });
const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
const mutating = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };

const call = (app: ReturnType<typeof createApp>, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: mutating, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** The registry files a local write would have changed, as a fingerprint (absent files count too). */
function diskFingerprint(): string {
  return Object.values(TOOL_CONFIGS)
    .map((cfg) => (existsSync(cfg.identitiesJsonPath) ? createHash("sha256").update(readFileSync(cfg.identitiesJsonPath)).digest("hex") : "absent"))
    .join(",");
}

let membersDir: string;
let previousMembers: string | undefined;
let disk: string;

beforeAll(async () => {
  membersDir = await mkdtemp(join(tmpdir(), "ais-gw-registry-members-"));
  previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
  process.env.AIS_GATEWAY_MEMBERS_DIR = membersDir;
});
afterAll(async () => {
  if (previousMembers === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  else process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
  await rm(membersDir, { recursive: true, force: true });
});
beforeEach(() => {
  disk = diskFingerprint();
});
afterEach(() => {
  // Nothing was written to a registry file, and nothing to the member store folder.
  expect(diskFingerprint()).toBe(disk);
  expect(readdirSync(membersDir)).toEqual([]);
});

const claudeRows = () =>
  registry([
    { name: "pool-a", label: "Pool", configDir: "/profiles/u/.claude/identities/pool-a", swapPool: { accounts: ["member-a"], active: "member-a" } },
    { name: "member-a", label: "Member A", configDir: "/profiles/u/.claude/identities/member-a" },
    { name: "solo", label: "Solo", configDir: "/profiles/u/.claude/identities/solo" },
  ]);

describe("gateway mode detection", () => {
  test("an injected store is gateway mode; enabled:false and an empty config are not", async () => {
    const { store } = memStore();
    expect(await gatewayModeActive({ store })).toBe(true);
    expect(await gatewayModeActive({ store, enabled: false })).toBe(false);
    const saved = [process.env.AIS_GATEWAY_ADMIN_URL, process.env.AIS_GATEWAY_ADMIN_TOKEN, process.env.AIS_GATEWAY_STORE_KEY, process.env.AIS_GATEWAY_STORE_KEY_FILE];
    for (const k of ["AIS_GATEWAY_ADMIN_URL", "AIS_GATEWAY_ADMIN_TOKEN", "AIS_GATEWAY_STORE_KEY", "AIS_GATEWAY_STORE_KEY_FILE"]) delete process.env[k];
    try {
      expect(await gatewayModeActive({ secretsPath: "/nonexistent/ais-secrets" })).toBe(false);
      // Admin address and token without the store key are not gateway mode: the store cannot be read or written.
      process.env.AIS_GATEWAY_ADMIN_URL = "https://gateway.example.test";
      process.env.AIS_GATEWAY_ADMIN_TOKEN = "SYNTHETIC_FIXTURE-admin-token";
      expect(await gatewayModeActive({ secretsPath: "/nonexistent/ais-secrets" })).toBe(false);
      process.env.AIS_GATEWAY_STORE_KEY = Buffer.alloc(32, 7).toString("base64");
      expect(await gatewayModeActive({ secretsPath: "/nonexistent/ais-secrets" })).toBe(true);
    } finally {
      const names = ["AIS_GATEWAY_ADMIN_URL", "AIS_GATEWAY_ADMIN_TOKEN", "AIS_GATEWAY_STORE_KEY", "AIS_GATEWAY_STORE_KEY_FILE"];
      names.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
  });

  test("the registry tools are the wrapped tools, and every store path sits in the tool's dot folder", () => {
    expect([...GATEWAY_REGISTRY_TOOLS].map(String).sort()).toEqual(Object.keys(TOOL_CONFIGS).sort());
    expect(registryStorePath("claude")).toBe(".claude/identities.json");
    expect(registryStorePath("kimi")).toBe(".kimi-code/identities.json");
    expect(registryStorePath("zai")).toBe(".zai/identities.json");
  });
});

describe("identity CRUD in gateway mode", () => {
  test("create, update, alias, directory, retire, unretire and delete write only the store row, each with a version check", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const path = ".claude/identities.json";

    let res = await call(app, "POST", "/api/identities/claude", { name: "fresh", label: "Fresh", configDir: "/profiles/u/.claude/identities/fresh" });
    expect(res.status).toBe(200);
    const dto = (await res.json()) as { toolName: string; path: string; identities: Array<{ name: string }> };
    expect(dto.toolName).toBe("claude");
    expect(dto.path).toBe(path);
    expect(dto.identities.map((i) => i.name)).toContain("fresh");
    expect(m.json(path).identities.find((i) => i.name === "fresh")).toMatchObject({ label: "Fresh", configDir: "/profiles/u/.claude/identities/fresh", addedAt: expect.any(Number) });

    expect((await call(app, "PATCH", "/api/identities/claude/fresh", { label: "Fresher", description: "d", colour: "#22c55e" })).status).toBe(200);
    expect(m.json(path).identities.find((i) => i.name === "fresh")).toMatchObject({ label: "Fresher", description: "d", colour: "#22c55e" });

    expect((await call(app, "POST", "/api/identities/claude/fresh/aliases", { alias: "fr" })).status).toBe(200);
    expect((await call(app, "POST", "/api/identities/claude/fresh/directories", { pattern: "/srv/work/*" })).status).toBe(200);
    expect(m.json(path).identities.find((i) => i.name === "fresh")).toMatchObject({ aliases: ["fr"], directories: ["/srv/work/*"] });
    expect((await call(app, "DELETE", "/api/identities/claude/fresh/aliases", { alias: "fr" })).status).toBe(200);
    expect((await call(app, "DELETE", "/api/identities/claude/fresh/directories", { pattern: "/srv/work/*" })).status).toBe(200);
    expect(m.json(path).identities.find((i) => i.name === "fresh")).not.toHaveProperty("aliases");

    res = await call(app, "POST", "/api/identities/claude/fresh/retire");
    expect(res.status).toBe(200);
    const retired = (await res.json()) as { identities: Array<{ name: string; retired?: boolean }>; purge: { removed: string[]; warnings: string[] } };
    expect(retired.identities.find((i) => i.name === "fresh")?.retired).toBe(true);
    // Nothing was purged from this pod's disk (nothing was ever stored there).
    expect(retired.purge.removed).toEqual([]);
    expect(m.json(path).identities.find((i) => i.name === "fresh")).toMatchObject({ retired: true });

    expect((await call(app, "POST", "/api/identities/claude/fresh/unretire")).status).toBe(200);
    expect(m.json(path).identities.find((i) => i.name === "fresh")).not.toHaveProperty("retired");
    expect((await call(app, "POST", "/api/identities/claude/fresh/unretire")).status).toBe(409);

    expect((await call(app, "DELETE", "/api/identities/claude/fresh")).status).toBe(200);
    expect(m.json(path).identities.map((i) => i.name)).toEqual(["pool-a", "member-a", "solo"]);
    expect(m.json(path).deleted?.map((t) => t.name)).toEqual(["fresh"]);

    // Every write named the registry row, kind registry, no account, and carried the version it read (compare-and-swap).
    expect(m.puts.length).toBeGreaterThan(8);
    for (const p of m.puts) expect(p).toMatchObject({ path, account: null, kind: "registry", ok: true });
    for (const p of m.puts) expect(typeof p.expectedVersion).toBe("number");
    // Versions chain: each write expects the version the one before it made.
    const expected = m.puts.map((p) => p.expectedVersion as number);
    for (let i = 1; i < expected.length; i++) expect(expected[i]!).toBeGreaterThan(expected[i - 1]!);
  });

  for (const tool of ["claude", "codex", "grok", "kimi", "zai", "pi", "opencode"] as const) {
    test(`${tool}: the first identity in a store with no ${tool} registry row creates the row (expectedVersion null)`, async () => {
      const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
      const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
      const row = registryStorePath(tool);
      const seeded = m.rows.has(row);
      const res = await call(app, "POST", `/api/identities/${tool}`, { name: "first", label: "First", configDir: `/profiles/u/.${tool}/identities/first` });
      expect(res.status).toBe(200);
      const last = m.puts.at(-1)!;
      expect(last).toMatchObject({ path: row, kind: "registry", ok: true });
      expect(last.expectedVersion).toBe(seeded ? m.rows.get(row)!.version - 1 : null);
      expect(m.json(row).identities.map((i) => i.name)).toContain("first");
      // The claude row the other tool's write left alone.
      if (tool !== "claude") expect(m.json(".claude/identities.json").identities).toHaveLength(3);
    });
  }

  test("a create with no folder copies the first identity's pattern, else the tool's default identity folder", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    await call(app, "POST", "/api/identities/claude", { name: "derived", label: "D" });
    expect(m.json(".claude/identities.json").identities.find((i) => i.name === "derived")?.configDir).toBe("/profiles/u/.claude/identities/derived");
    await call(app, "POST", "/api/identities/grok", { name: "first", label: "F" });
    expect(m.json(".grok/identities.json").identities[0]?.configDir).toBe(join(homedir(), ".grok", "identities", "first"));
    // A relative folder would depend on this process's working directory.
    expect((await call(app, "POST", "/api/identities/grok", { name: "rel", label: "R", configDir: "relative/dir" })).status).toBe(400);
  });

  test("a lost race is a 409, a refused store is a 502, and neither leaves the registry half changed", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const before = m.text(".claude/identities.json");
    // Another writer moves the row between this console's read and write.
    const realGet = m.store.get;
    m.store.get = async (paths) => {
      const rows = await realGet(paths);
      await m.store.put(".claude/identities.json", Buffer.from(JSON.stringify(registry([{ name: "other", label: "O", configDir: "/x/other" }]))), { account: null, kind: "registry", expectedVersion: undefined });
      return rows;
    };
    const lost = await call(app, "PATCH", "/api/identities/claude/solo", { label: "Changed" });
    expect(lost.status).toBe(409);
    expect(((await lost.json()) as { error: string }).error).toContain("try again");
    expect(m.text(".claude/identities.json")).not.toBe(before);
    expect(m.json(".claude/identities.json").identities.map((i) => i.name)).toEqual(["other"]);
    m.store.get = realGet;

    m.failNextPuts(() => {
      throw new Error("gateway store API unreachable (TimeoutError)");
    });
    const down = await call(app, "POST", "/api/identities/claude/other/aliases", { alias: "oth" });
    expect(down.status).toBe(502);
    expect(JSON.stringify(await down.json())).not.toContain("TimeoutError");
  });

  test("bad input and unknown names keep their status and write nothing", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/identities/claude", { name: "Bad Name", label: "x", configDir: "/a/b" })).status).toBe(400);
    expect((await call(app, "POST", "/api/identities/claude", { name: "solo", label: "x", configDir: "/a/b" })).status).toBe(409);
    expect((await call(app, "PATCH", "/api/identities/claude/ghost", { label: "x" })).status).toBe(404);
    expect((await call(app, "PATCH", "/api/identities/claude/solo", { colour: "red" })).status).toBe(400);
    expect((await call(app, "PATCH", "/api/identities/claude/solo", { codexLoginMethod: "browser" })).status).toBe(400);
    expect((await call(app, "DELETE", "/api/identities/claude/ghost")).status).toBe(404);
    expect((await call(app, "POST", "/api/identities/claude/ghost/retire")).status).toBe(404);
    expect((await call(app, "POST", "/api/identities/nope", { name: "a", label: "A", configDir: "/a" })).status).toBe(404);
    // A tool with no row cannot be edited, only created.
    expect((await call(app, "PATCH", "/api/identities/grok/x", { label: "x" })).status).toBe(404);
    expect(m.puts).toHaveLength(0);
  });

  test("an edit that changes nothing writes nothing", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/identities/claude/solo/directories", { pattern: "/srv/a" })).status).toBe(200);
    expect(m.puts).toHaveLength(1);
    expect((await call(app, "POST", "/api/identities/claude/solo/directories", { pattern: "/srv/a" })).status).toBe(200);
    expect(m.puts).toHaveLength(1);
  });

  test("GET /api/identities reads the store rows, not the pod's files", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await app.request("/api/identities", { headers: { Host: "127.0.0.1:47129" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { registries: Array<{ toolName: string; path: string; identities: Array<{ name: string }> }> };
    const claude = body.registries.find((r) => r.toolName === "claude")!;
    expect(claude.path).toBe(".claude/identities.json");
    expect(claude.identities.map((i) => i.name)).toEqual(["pool-a", "member-a", "solo"]);
    // Every wrapped tool is listed, empty where the store has no row.
    expect(body.registries.find((r) => r.toolName === "grok")?.identities).toEqual([]);
    expect(m.puts).toHaveLength(0);
  });
});

describe("pools in gateway mode", () => {
  test("a pool member is added and a replay writes nothing", async () => {
    const m = memStore({ [".claude/identities.json"]: { content: claudeRows() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await call(app, "PUT", "/api/gateway/pools/claude/pool-a/members/solo");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tool: "claude", pool: "pool-a", member: "solo", changed: true });
    expect(m.json(".claude/identities.json").identities[0]!.swapPool).toMatchObject({ accounts: ["member-a", "solo"] });
    expect(m.puts).toHaveLength(1);
    expect(m.puts[0]).toMatchObject({ kind: "registry", account: null, ok: true });
    expect(typeof m.puts[0]!.expectedVersion).toBe("number");
    expect(await (await call(app, "PUT", "/api/gateway/pools/claude/pool-a/members/solo")).json()).toMatchObject({ changed: false });
    expect(m.puts).toHaveLength(1);
  });

  test("works for a tool other than claude and codex", async () => {
    const zai = registry([
      { name: "zpool", label: "Z pool", configDir: "/p/.zai/identities/zpool", swapPool: { accounts: [] } },
      { name: "z1", label: "Z1", configDir: "/p/.zai/identities/z1" },
    ]);
    const m = memStore({ [".zai/identities.json"]: { content: zai } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "PUT", "/api/gateway/pools/zai/zpool/members/z1")).status).toBe(200);
    expect(m.json(".zai/identities.json").identities[0]!.swapPool).toMatchObject({ accounts: ["z1"] });
  });

  test("POST /api/gateway/identities/:tool creates the first grok row and joins no pool", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await call(app, "POST", "/api/gateway/identities/grok", { name: "g1", label: "G1" });
    expect(res.status).toBe(201);
    expect(m.puts).toEqual([{ path: ".grok/identities.json", account: null, kind: "registry", expectedVersion: null, ok: true }]);
  });
});

describe("retiring an identity removes its credentials from the store", () => {
  const MEMBER = ".ais/gateway-members/claude/c1";
  const loginText = JSON.stringify({ claudeAiOauth: { accessToken: "a-SYNTHETIC_FIXTURE", refreshToken: "r-SYNTHETIC_FIXTURE", expiresAt: 1 } });
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
  });
  afterEach(() => {
    if (saved !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = saved;
  });

  const seeded = () =>
    memStore({
      ".claude/identities.json": { content: registry([{ name: "c1", label: "C1", configDir: "/profiles/u/.claude/identities/c1" }, { name: "c2", label: "C2", configDir: "/profiles/u/.claude/identities/c2" }]) },
      [`${MEMBER}/.credentials.json`]: { content: loginText, kind: "login", account: "claude/c1" },
      [`${MEMBER}/.claude.json`]: { content: JSON.stringify({ oauthAccount: { emailAddress: "x" } }), kind: "login", account: "claude/c1" },
      ".ais/gateway-members/claude/c2/.credentials.json": { content: loginText, kind: "login", account: "claude/c2" },
    });
  const usableLogins = (m: ReturnType<typeof memStore>, account: string) => [...m.rows].filter(([, r]) => r.kind === "login" && r.account === account);

  test("retire tombstones every login row of the account; unretire restores the entry and never a credential", async () => {
    const m = seeded();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect(usableLogins(m, "claude/c1")).toHaveLength(2);

    const res = await call(app, "POST", "/api/identities/claude/c1/retire");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { purge: { removed: string[]; warnings: string[] } };
    expect(body.purge.removed.sort()).toEqual([`${MEMBER}/.claude.json`, `${MEMBER}/.credentials.json`]);
    // No usable login of c1 stays, and no token text stays in any row of c1.
    expect(usableLogins(m, "claude/c1")).toEqual([]);
    for (const path of [`${MEMBER}/.credentials.json`, `${MEMBER}/.claude.json`]) {
      expect(m.rows.get(path)!.kind).toBe("marker");
      expect(m.text(path)).not.toContain("SYNTHETIC_FIXTURE");
    }
    // The revoked marker row is written beside the account's files.
    expect(m.rows.get(`${MEMBER}/login-revoked.json`)).toMatchObject({ kind: "marker", account: "claude/c1" });
    // Another identity's login is untouched.
    expect(usableLogins(m, "claude/c2")).toHaveLength(1);
    expect(m.text(".ais/gateway-members/claude/c2/.credentials.json")).toBe(loginText);

    expect((await call(app, "POST", "/api/identities/claude/c1/unretire")).status).toBe(200);
    expect(m.json(".claude/identities.json").identities.find((i) => i.name === "c1")).not.toHaveProperty("retired");
    expect(usableLogins(m, "claude/c1")).toEqual([]);
    expect(m.text(`${MEMBER}/.credentials.json`)).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("a retire that lost a login row race to a rewrite still tombstones it, and a second retire finishes a failed purge", async () => {
    const m = seeded();
    const first = await createApp({ ...base, gatewayRegistry: { store: m.store } }).request("/api/identities/claude/c1/retire", { method: "POST", headers: mutating });
    expect(first.status).toBe(200);
    // A login row written back after the retirement (a stale replica) is removed by retiring again.
    m.rows.set(`${MEMBER}/.credentials.json`, { content: Buffer.from(loginText), account: "claude/c1", kind: "login", version: 99 });
    const again = await createApp({ ...base, gatewayRegistry: { store: m.store } }).request("/api/identities/claude/c1/retire", { method: "POST", headers: mutating });
    expect(again.status).toBe(200);
    expect(usableLogins(m, "claude/c1")).toEqual([]);
  });

  test("a zai key row loses its key on retire", async () => {
    const dir = join(homedir(), ".zai", "identities", "z1");
    const m = memStore({
      ".zai/identities.json": { content: registry([{ name: "z1", label: "Z1", configDir: dir }]) },
      ".zai/identities/z1/crush.json": { content: JSON.stringify({ providers: { zai: { api_key: SYNTHETIC_KEY, name: "z" } } }), kind: "login", account: "zai/z1" },
    });
    const res = await call(createApp({ ...base, gatewayRegistry: { store: m.store } }), "POST", "/api/identities/zai/z1/retire");
    expect(res.status).toBe(200);
    expect(m.text(".zai/identities/z1/crush.json")).not.toContain(SYNTHETIC_KEY);
  });

  test("an offline host with a stale registry cannot re-upload the retired token, and a fresh sign-in after unretire can", async () => {
    const m = seeded();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    expect((await call(app, "POST", "/api/identities/claude/c1/retire")).status).toBe(200);
    // The marker beside the login lists only fingerprints, never the token.
    const marker = JSON.parse(m.text(`${MEMBER}/login-replaced.json`)!) as { fingerprints: string[] };
    expect(marker.fingerprints).toHaveLength(1);
    expect(m.text(`${MEMBER}/login-replaced.json`)).not.toContain("SYNTHETIC_FIXTURE");
    expect(m.rows.get(`${MEMBER}/login-replaced.json`)!.kind).toBe("marker");

    const home = await mkdtemp(join(tmpdir(), "ais-gw-retire-import-"));
    try {
      const entry = (content: string) => ({ abs: join(home, MEMBER, ".credentials.json"), account: "claude/c1", kind: "login" as const, content: Buffer.from(content) });
      const stale = await importHome(m.store as unknown as PgHomeStore, { home, entries: [entry(loginText)] });
      expect(stale.skipped.some((x) => x.path === `${MEMBER}/.credentials.json` && x.why.includes("replaced"))).toBe(true);
      expect(usableLogins(m, "claude/c1")).toEqual([]);
      expect(m.text(`${MEMBER}/.credentials.json`)).not.toContain("SYNTHETIC_FIXTURE");

      // A fresh sign-in (another refresh token) is not blocked.
      expect((await call(app, "POST", "/api/identities/claude/c1/unretire")).status).toBe(200);
      const fresh = JSON.stringify({ claudeAiOauth: { accessToken: "a2-SYNTHETIC_FIXTURE", refreshToken: "r2-SYNTHETIC_FIXTURE", expiresAt: 2 } });
      await importHome(m.store as unknown as PgHomeStore, { home, entries: [entry(fresh)] });
      expect(m.text(`${MEMBER}/.credentials.json`)).toBe(fresh);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("hostfile rows of zai and opencode are purged on retire", async () => {
    const zdir = join(homedir(), ".zai", "identities", "z1");
    const zm = memStore({
      ".zai/identities.json": { content: registry([{ name: "z1", label: "Z1", configDir: zdir }]) },
      ".zai/identities/z1/crush.json": { content: JSON.stringify({ options: { keep: true }, providers: { zai: { api_key: SYNTHETIC_KEY, name: "z" } } }), kind: "hostfile", account: "zai/z1" },
    });
    expect((await call(createApp({ ...base, gatewayRegistry: { store: zm.store } }), "POST", "/api/identities/zai/z1/retire")).status).toBe(200);
    expect(zm.text(".zai/identities/z1/crush.json")).not.toContain(SYNTHETIC_KEY);
    expect(JSON.parse(zm.text(".zai/identities/z1/crush.json")!)).toMatchObject({ options: { keep: true }, providers: { zai: { name: "z" } } });
    expect(zm.rows.get(".zai/identities/z1/crush.json")!.kind).toBe("hostfile");

    const odir = join(homedir(), ".opencode", "identities", "o1");
    const auth = JSON.stringify({ anthropic: { type: "oauth", access: "a-SYNTHETIC_FIXTURE", refresh: "r-SYNTHETIC_FIXTURE", expires: 1 } });
    const om = memStore({
      ".opencode/identities.json": { content: registry([{ name: "o1", label: "O1", configDir: odir }]) },
      ".opencode/identities/o1/data/opencode/auth.json": { content: auth, kind: "hostfile", account: "opencode/o1" },
    });
    const res = await call(createApp({ ...base, gatewayRegistry: { store: om.store } }), "POST", "/api/identities/opencode/o1/retire");
    expect(res.status).toBe(200);
    const row = om.rows.get(".opencode/identities/o1/data/opencode/auth.json")!;
    expect(row.kind).toBe("marker");
    expect(row.content.toString("utf8")).toBe("{}\n");
    expect(om.text(".opencode/identities/o1/data/opencode/login-replaced.json")).toContain("fingerprints");
    expect(om.text(".opencode/identities/o1/data/opencode/login-replaced.json")).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("a store failure during the purge is an error, not a silent success", async () => {
    const m = seeded();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const real = m.store.put;
    m.store.put = async (path, content, opts) => {
      if (opts.kind === "marker" || path.endsWith(".credentials.json")) throw new Error("gateway store API unreachable (TimeoutError)");
      return real(path, content, opts);
    };
    const res = await call(app, "POST", "/api/identities/claude/c1/retire");
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(((await res.json()) as { error: string }).error).toContain("credentials could not all be removed");
  });
});

describe("Gemini accounts go through the same registry path", () => {
  const GEM = ".ais/gemini/identities.json";

  test("create, update, retire, unretire and delete write the derived Gemini row by compare-and-swap", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    let res = await call(app, "POST", "/api/identities/gemini", { name: "gem-a", label: "Gem A" });
    expect(res.status).toBe(200);
    expect(m.puts.at(-1)).toMatchObject({ path: GEM, kind: "derived", expectedVersion: null, ok: true });
    expect(m.json(GEM).identities.find((i) => i.name === "gem-a")).toMatchObject({ label: "Gem A", configDir: "~/.ais/gateway-members/gemini/gem-a" });
    expect((await call(app, "PATCH", "/api/identities/gemini/gem-a", { label: "Gem A2" })).status).toBe(200);
    expect(m.json(GEM).identities.find((i) => i.name === "gem-a")).toMatchObject({ label: "Gem A2" });
    expect((await call(app, "POST", "/api/identities/gemini/gem-a/retire")).status).toBe(200);
    expect(m.json(GEM).identities.find((i) => i.name === "gem-a")).toMatchObject({ retired: true });
    expect((await call(app, "POST", "/api/identities/gemini/gem-a/unretire")).status).toBe(200);
    expect(m.json(GEM).identities.find((i) => i.name === "gem-a")).not.toHaveProperty("retired");
    expect((await call(app, "DELETE", "/api/identities/gemini/gem-a")).status).toBe(200);
    expect(m.json(GEM).identities.map((i) => i.name)).toEqual([]);
    // The registry row is derived; the retirement also wrote its login-revoked marker row beside the account (a marker, never a login).
    for (const p of m.puts) expect(p.path === GEM ? p.kind : "derived").toBe("derived");
    expect(m.puts.filter((p) => p.path !== GEM).every((p) => p.kind === "marker")).toBe(true);
  });

  test("the gateway add route keeps gemini, and migrateGeminiRegistry still reaches the row through the shared path", async () => {
    const { GATEWAY_IDENTITY_TOOLS } = await import("../../src/server/gateway-identities.ts");
    expect([...GATEWAY_IDENTITY_TOOLS]).toContain("gemini");
    const { migrateGeminiRegistry } = await import("../../src/server/gemini-registry-migrate.ts");
    const m = memStore({ ["gemini/gem-m/oauth_creds.json"]: { content: "{}", kind: "login", account: "gemini/gem-m" } });
    const root = await mkdtemp(join(tmpdir(), "ais-gw-gem-"));
    try {
      const out = await migrateGeminiRegistry({ store: m.store, root, legacyPaths: [join(root, "absent.json")] });
      expect(out.added).toEqual(["gem-m"]);
      expect(m.json(GEM).identities.map((i) => i.name)).toEqual(["gem-m"]);
      expect(m.rows.get(GEM)!.kind).toBe("derived");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("credentials in gateway mode", () => {
  // Every test run has its own scratch home (test/setup-env.ts); the folders these tests make in it go again after each test.
  afterEach(async () => {
    for (const d of [".zai", ".grok", ".kimi-code", ".claude"]) await rm(join(homedir(), d), { recursive: true, force: true });
  });

  const zaiRegistry = () => registry([{ name: "z1", label: "Z1", configDir: join(homedir(), ".zai", "identities", "z1") }, { name: "zpool", label: "Pool", configDir: join(homedir(), ".zai", "identities", "zpool"), swapPool: { accounts: ["z1"] } }]);

  test("POST /api/auth/zai-key writes the key to the identity's crush.json row and no file", async () => {
    const m = memStore({ [".zai/identities.json"]: { content: zaiRegistry() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "z1", apiKey: SYNTHETIC_KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const put = m.puts.at(-1)!;
    expect(put).toMatchObject({ path: ".zai/identities/z1/crush.json", account: "zai/z1", kind: "login", expectedVersion: null, ok: true });
    expect(JSON.parse(m.text(".zai/identities/z1/crush.json")!).providers.zai.api_key).toBe(SYNTHETIC_KEY);
    expect(existsSync(join(homedir(), ".zai", "identities"))).toBe(false);

    // A rotation keeps other keys of the row and replaces the key with a version check.
    const row = JSON.parse(m.text(".zai/identities/z1/crush.json")!);
    row.keepMe = true;
    await m.store.put(".zai/identities/z1/crush.json", Buffer.from(JSON.stringify(row)), { account: "zai/z1", kind: "login" });
    const again = await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "z1", apiKey: `${SYNTHETIC_KEY}-2` });
    expect(again.status).toBe(200);
    expect(m.puts.at(-1)!.expectedVersion).toBe(m.rows.get(".zai/identities/z1/crush.json")!.version - 1);
    const stored = JSON.parse(m.text(".zai/identities/z1/crush.json")!);
    expect(stored.keepMe).toBe(true);
    expect(stored.providers.zai.api_key).toBe(`${SYNTHETIC_KEY}-2`);
  });

  test("a store that fails the key write fails the request loudly and never echoes the key", async () => {
    const m = memStore({ [".zai/identities.json"]: { content: zaiRegistry() } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    m.failNextPuts(() => {
      throw new Error("gateway store API unreachable (TimeoutError)");
    });
    const res = await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "z1", apiKey: SYNTHETIC_KEY });
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain(SYNTHETIC_KEY);
    expect(existsSync(join(homedir(), ".zai", "identities"))).toBe(false);
    // Retired, pool and unknown identities are refused like the local path does.
    expect((await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "ghost", apiKey: SYNTHETIC_KEY })).status).toBe(404);
    expect((await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "zpool", apiKey: SYNTHETIC_KEY })).status).toBe(409);
    expect((await call(app, "POST", "/api/auth/zai-key", { tool: "zai", identity: "z1", apiKey: "" })).status).toBe(400);
  });

  test("creating a zai identity with a key puts the key in the store; a failed key write is an error that names the created identity", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const dir = join(homedir(), ".zai", "identities", "zn");
    expect((await call(app, "POST", "/api/identities/zai", { name: "zn", label: "ZN", configDir: dir, apiKey: SYNTHETIC_KEY })).status).toBe(200);
    expect(JSON.parse(m.text(".zai/identities/zn/crush.json")!).providers.zai.api_key).toBe(SYNTHETIC_KEY);
    expect(existsSync(join(homedir(), ".zai", "identities"))).toBe(false);

    const m2 = memStore();
    const app2 = createApp({ ...base, gatewayRegistry: { store: m2.store } });
    const realPut = m2.store.put;
    m2.store.put = async (path, content, opts) => {
      if (opts.kind === "login") throw new Error("gateway store API unreachable (TimeoutError)");
      return realPut(path, content, opts);
    };
    const res = await call(app2, "POST", "/api/identities/zai", { name: "zm", label: "ZM", configDir: join(homedir(), ".zai", "identities", "zm"), apiKey: SYNTHETIC_KEY });
    expect(res.status).toBe(502);
    const text = JSON.stringify(await res.json());
    expect(text).toContain("zm");
    expect(text).not.toContain(SYNTHETIC_KEY);
  });

  test("a console refresh is refused in gateway mode: the gateway renews, nothing is written here", async () => {
    const m = memStore();
    let refreshed = 0;
    const app = createApp({
      ...base,
      gatewayRegistry: { store: m.store },
      authRefresh: { refreshNow: async () => (refreshed++, true), status: () => [] } as unknown as ConsoleAppDeps["authRefresh"],
    });
    const kimi = await call(app, "POST", "/api/auth/kimi-refresh", { identity: "k1" });
    expect(kimi.status).toBe(409);
    expect(((await kimi.json()) as { error: string }).error).toContain("gateway renews");
    expect((await call(app, "POST", "/api/auth/refresh", { tool: "claude", identity: "c1" })).status).toBe(409);
    expect(refreshed).toBe(0);
    expect(m.puts).toHaveLength(0);
  });

  test("a finished grok sign-in goes into the store row by row, then the scratch copy is removed", async () => {
    const m = memStore();
    const dir = join(homedir(), ".grok", "identities", "g1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "auth.json"), JSON.stringify({ access_token: "a-SYNTHETIC_FIXTURE", refresh_token: "r-SYNTHETIC_FIXTURE" }));
    const out = await gatewayAdoptLogin("grok", "g1", dir, { store: m.store });
    expect(out.outcome).toBe("adopted");
    expect(m.puts).toEqual([{ path: ".grok/identities/g1/auth.json", account: "grok/g1", kind: "login", expectedVersion: null, ok: true }]);
    expect(existsSync(join(dir, "auth.json"))).toBe(false);
  });

  test("a store that refuses the sign-in reports an error outcome and still clears the scratch files", async () => {
    const m = memStore();
    m.failNextPuts(() => {
      throw new Error("gateway store API unreachable (TimeoutError)");
    });
    const dir = join(homedir(), ".kimi-code", "identities", "k1");
    await mkdir(join(dir, "credentials"), { recursive: true });
    await writeFile(join(dir, "credentials", "kimi-code.json"), JSON.stringify({ access_token: "a-SYNTHETIC_FIXTURE" }));
    const out = await gatewayAdoptLogin("kimi", "k1", dir, { store: m.store });
    expect(out.outcome).toBe("error");
    expect(out.message).not.toContain("a-SYNTHETIC_FIXTURE");
    // A failed push never leaves a credential on the pod: the scratch folder is cleared in a finally block.
    expect(existsSync(join(dir, "credentials", "kimi-code.json"))).toBe(false);
    const none = await gatewayAdoptLogin("grok", "g2", join(homedir(), ".grok", "identities", "g2"), { store: memStore().store });
    expect(none.outcome).toBe("error");
  });

  test("a claude sign-in that replaces another account's login writes the replaced-login marker first", async () => {
    const m = memStore();
    const memberRel = `.ais/gateway-members/claude/c1`;
    const previousMembers = process.env.AIS_GATEWAY_MEMBERS_DIR;
    delete process.env.AIS_GATEWAY_MEMBERS_DIR;
    try {
      m.rows.set(`${memberRel}/.credentials.json`, { content: Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: "old-SYNTHETIC_FIXTURE", refreshToken: "old-refresh-SYNTHETIC_FIXTURE", expiresAt: 1 } })), account: "claude/c1", kind: "login", version: 1 });
      const dir = join(homedir(), ".claude", "identities", "c1");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "new-SYNTHETIC_FIXTURE", refreshToken: "new-refresh-SYNTHETIC_FIXTURE", expiresAt: 2 } }));
      const out = await gatewayAdoptLogin("claude", "c1", dir, { store: m.store });
      expect(out.outcome).toBe("adopted");
      expect(m.puts.map((p) => [p.path.split("/").at(-1), p.kind])).toEqual([
        ["login-replaced.json", "marker"],
        [".credentials.json", "login"],
      ]);
      const marker = JSON.parse(m.text(`${memberRel}/login-replaced.json`)!);
      expect(marker.fingerprints).toHaveLength(1);
      expect(m.text(`${memberRel}/login-replaced.json`)).not.toContain("old-refresh");
    } finally {
      if (previousMembers !== undefined) process.env.AIS_GATEWAY_MEMBERS_DIR = previousMembers;
    }
  });

  test("the login flow manager resolves the identity from the store registry and hands the login to the store", async () => {
    const m = memStore({ [".grok/identities.json"]: { content: registry([{ name: "g1", label: "G1", configDir: join(homedir(), ".grok", "identities", "g1") }]) } });
    let spawnedEnv: Record<string, string> | undefined;
    const manager = new LoginFlowManager({
      gatewayStore: { store: m.store },
      resolveBin: () => "/bin/true",
      scriptBin: "/bin/script",
      spawn: ((_cmd: string[], opts: { env: Record<string, string> }) => {
        spawnedEnv = opts.env;
        return { exited: new Promise<number>(() => undefined), stdout: undefined, stderr: undefined, kill: () => undefined, stdin: undefined };
      }) as never,
      credentialPaths: () => [],
    });
    const flow = await manager.start("grok", "g1");
    expect(flow.identity).toBe("g1");
    expect(JSON.stringify(spawnedEnv)).toContain(join(homedir(), ".grok", "identities", "g1"));
    // An unknown or retired identity is refused from the store registry, not from a local file.
    await expect(manager.start("grok", "ghost")).rejects.toMatchObject({ status: 404 });
  });
});

describe("gemini sign-in in gateway mode", () => {
  const NOW = 2_000_000_000_000;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url: string): Promise<Response> => {
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json(200, { access_token: "access-SYNTHETIC_FIXTURE", refresh_token: "refresh-SYNTHETIC_FIXTURE", expires_in: 3600 });
    if (url.includes("loadCodeAssist")) return json(200, { cloudaicompanionProject: { id: "project-SYNTHETIC_FIXTURE" }, paidTier: { id: "t", name: "Tier" } });
    if (url.includes("userinfo")) return json(200, { email: "user@example.com" });
    throw new Error("unexpected url");
  };
  const CLIENT = { clientId: "client-SYNTHETIC_FIXTURE", clientSecret: "secret-SYNTHETIC_FIXTURE" };

  test("a store-only Gemini account appears immediately and joins the pool after its first Ultra sign-in", async () => {
    const m = memStore();
    const mgr = new GeminiLoginManager({
      now: () => NOW,
      root: join(homedir(), ".ais", "gateway-members"),
      loadUltraClient: async () => CLIENT,
      nonce: () => "nonce-SYNTHETIC_FIXTURE",
      fetchImpl: async (_url, init) => {
        const params = new URLSearchParams(init?.body as URLSearchParams);
        if (params.get("grant_type") === "refresh_token") {
          return json(200, { access_token: "fresh-SYNTHETIC_FIXTURE", expires_in: 3600 });
        }
        const claims = Buffer.from(JSON.stringify({
          iss: "https://accounts.google.com", aud: CLIENT.clientId, nonce: "nonce-SYNTHETIC_FIXTURE",
          exp: NOW / 1000 + 3600, email: "ultra@example.com",
        })).toString("base64url");
        return json(200, {
          access_token: "access-SYNTHETIC_FIXTURE", refresh_token: "refresh-SYNTHETIC_FIXTURE", expires_in: 3600,
          scope: `openid email profile ${GEMINI_ULTRA_REQUIRED_SCOPE}`, id_token: `e30.${claims}.SYNTHETIC_FIXTURE`,
        });
      },
    });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store }, geminiLogins: mgr });
    const identities = async () => {
      const res = await call(app, "GET", "/api/identities");
      expect(res.status).toBe(200);
      return ((await res.json()) as RegistriesDto).registries.find((r) => r.toolName === "gemini")!.identities;
    };
    const login = (identity: string) => call(app, "POST", "/api/auth/login", { tool: "gemini", identity, route: "google-ai-plan" });
    const auth = async () => {
      const res = await call(app, "GET", "/api/auth");
      expect(res.status).toBe(200);
      return ((await res.json()) as { entries: AuthEntryDto[] }).entries.filter((entry) => entry.toolName === "gemini");
    };
    try {
      expect((await call(app, "POST", "/api/gateway/identities/gemini", { name: "ultra-new", label: "Ultra New" })).status).toBe(201);
      expect((await call(app, "POST", "/api/identities/gemini/ultra-new/aliases", { alias: "ultra-alias" })).status).toBe(200);
      expect(await identities()).toEqual([expect.objectContaining({ name: "ultra-new", label: "Ultra New" })]);
      expect(await auth()).toEqual([expect.objectContaining({ identity: "ultra-new", state: "missing" })]);
      expect((await login("unknown")).status).toBe(404);
      expect((await login("agent-pool")).status).toBe(400);

      const started = await login("ultra-alias");
      expect(started.status).toBe(200);
      const { flow } = (await started.json()) as { flow: LoginFlowDto };
      expect(flow.identity).toBe("ultra-new");
      const done = await call(app, "POST", `/api/auth/flows/${flow.flowId}/submit`, { code: "code-SYNTHETIC_FIXTURE" });
      expect(done.status).toBe(200);
      expect(((await done.json()) as LoginFlowDto).gateway?.outcome).toBe("adopted");
      expect(await identities()).toContainEqual(expect.objectContaining({ name: "agent-pool", swapPool: { accounts: ["ultra-new"] } }));
      expect(await loadGatewayPoolRefs({ store: m.store })).toContainEqual({ tool: "gemini", name: "agent-pool", members: [{ name: "ultra-new", allowed: true }] });
      expect(await defaultCandidates("gemini", { gatewayRegistry: { store: m.store } })).toMatchObject({ pins: ["ultra-new"], pool: true });
      expect(await auth()).toEqual([expect.objectContaining({ identity: "ultra-new", state: "ok", route: "google-ai-plan" })]);
      expect(existsSync(geminiGrantPath("ultra-new", join(homedir(), ".ais", "gateway-members")))).toBe(false);
      const waiting = await login("ultra-new");
      expect(waiting.status).toBe(200);
      const { flow: pending } = (await waiting.json()) as { flow: LoginFlowDto };
      expect((await call(app, "POST", "/api/identities/gemini/ultra-new/retire")).status).toBe(200);
      const afterRetire = await call(app, "POST", `/api/auth/flows/${pending.flowId}/submit`, { code: "code-SYNTHETIC_FIXTURE" });
      expect((await afterRetire.json())).toMatchObject({ status: "failed", errorCode: "store_failed" });
      expect(await identities()).toEqual([expect.objectContaining({ name: "ultra-new", retired: true, excluded: "retired" })]);
      expect(await auth()).toEqual([]);
      expect((await login("ultra-alias")).status).toBe(409);
    } finally {
      mgr.stop();
    }
  });

  test("stored Gemini grants respect exclusions and a newer sign-in clears an older block", async () => {
    const grant = {
      accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE",
      projectId: "project-SYNTHETIC_FIXTURE", expiresAt: NOW + 3600_000, mintedAt: NOW,
    };
    const account = (name: string) => ({ name, label: name, configDir: `~/.ais/gateway-members/gemini/${name}` });
    const loginRow = (name: string) => ({ kind: "login" as const, account: `gemini/${name}`, content: grant });
    const blockedRow = (name: string, at: number) => ({
      kind: "marker" as const, account: `gemini/${name}`, content: { at: new Date(at).toISOString(), code: "precondition_failed" },
    });
    const m = memStore({
      ".ais/gemini/identities.json": {
        kind: "derived",
        content: registry([account("current"), account("blocked"), { ...account("retired"), retired: true }]),
      },
      ".ais/gateway-members/gemini/current/antigravity.json": loginRow("current"),
      ".ais/gateway-members/gemini/current/login-blocked.json": blockedRow("current", NOW - 1000),
      ".ais/gateway-members/gemini/blocked/antigravity.json": loginRow("blocked"),
      ".ais/gateway-members/gemini/blocked/login-blocked.json": blockedRow("blocked", NOW + 1000),
      ".ais/gateway-members/gemini/retired/antigravity.json": loginRow("retired"),
      ".ais/gateway-members/gemini/orphan/antigravity.json": loginRow("orphan"),
    });
    const res = await call(createApp({ ...base, gatewayRegistry: { store: m.store } }), "GET", "/api/identities");
    expect(res.status).toBe(200);
    const gemini = ((await res.json()) as RegistriesDto).registries.find((r) => r.toolName === "gemini")!;
    expect(gemini.identities).toEqual([
      expect.objectContaining({ name: "current" }),
      expect.objectContaining({ name: "blocked" }),
      expect.objectContaining({ name: "retired", retired: true, excluded: "retired" }),
      expect.objectContaining({ name: "orphan", excluded: "unknown" }),
      expect.objectContaining({ name: "agent-pool", swapPool: { accounts: ["current"] } }),
    ]);
    expect(m.puts).toEqual([]);
  });
  afterEach(async () => {
    await rm(join(homedir(), ".ais", "gateway-members"), { recursive: true, force: true });
  });

  const flow = async (m: ReturnType<typeof memStore>, over: Partial<ConstructorParameters<typeof GeminiLoginManager>[0]> = {}) => {
    const mgr = new GeminiLoginManager({
      now: () => NOW,
      fetchImpl: fetchImpl as never,
      loadClient: async () => CLIENT,
      excluded: async () => false,
      root: join(homedir(), ".ais", "gateway-members"),
      resolveIdentity: async (n) => n,
      gatewayStore: { store: m.store },
      ...over,
    });
    const started = await mgr.start("gm1");
    const state = new URL(started.authUrl!).searchParams.get("state")!;
    const done = await mgr.submit(started.flowId, `http://localhost:51121/oauth-callback?state=${state}&code=code-SYNTHETIC_FIXTURE&scope=x`);
    return { done, mgr };
  };

  test("the grant is one store row and no file is written", async () => {
    const m = memStore();
    const { done } = await flow(m);
    expect(done.gateway?.outcome).toBe("adopted");
    const row = ".ais/gateway-members/gemini/gm1/antigravity.json";
    expect(m.puts).toEqual([{ path: row, account: `${GEMINI_PROVIDER}/gm1`, kind: "login", expectedVersion: null, ok: true }]);
    expect(JSON.parse(m.text(row)!).refreshToken).toBe("refresh-SYNTHETIC_FIXTURE");
    expect(existsSync(geminiGrantPath("gm1", join(homedir(), ".ais", "gateway-members")))).toBe(false);
  });

  test("a store that does not take the grant ends the flow with an error outcome", async () => {
    const m = memStore();
    m.failNextPuts(() => {
      throw new Error("gateway store API unreachable (TimeoutError)");
    });
    const { done } = await flow(m);
    expect(done.gateway?.outcome).toBe("error");
    expect(done.gateway?.message).toContain("Nothing was saved");
    expect(existsSync(join(homedir(), ".ais", "gateway-members"))).toBe(false);
  });
});

describe("local mode is unchanged", () => {
  test("with gateway mode off, the routes edit the local registry file and never the store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-local-mode-"));
    try {
      const m = memStore();
      const cfg: ToolConfig = { ...TOOL_CONFIGS.claude, identitiesJsonPath: join(dir, "identities.json"), identitiesRootDir: join(dir, "identities") };
      await createIdentityInRegistry("claude", { name: "loc", label: "Local", configDir: join(dir, "cfg") }, [cfg]);
      expect((await listRegistries([cfg])).registries[0]!.identities.map((i) => i.name)).toEqual(["loc"]);
      expect(JSON.parse(readFileSync(cfg.identitiesJsonPath, "utf8")).identities[0].name).toBe("loc");
      expect(m.puts).toHaveLength(0);
      // The app with the mode forced off never opens the store.
      const app = createApp({ ...base, gatewayRegistry: { store: m.store, enabled: false } });
        expect((await call(app, "POST", "/api/auth/kimi-refresh", { identity: "k1" })).status).not.toBe(409);
      expect(m.puts).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("gateway mode never signs in to this pod's disk", () => {
  test("POST /api/auth/login for a tool with no managed flow is refused, never a terminal login", async () => {
    const m = memStore({ ".opencode/identities.json": { content: registry([{ name: "o1", label: "O1", configDir: join(homedir(), ".opencode", "identities", "o1") }]) } });
    const app = createApp({ ...base, gatewayRegistry: { store: m.store } });
    const res = await call(app, "POST", "/api/auth/login", { tool: "opencode", identity: "o1" });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: string }).error).toContain("never signs in to a file on this pod");
    expect(m.puts).toHaveLength(0);
  });

  test("the refusal of a console refresh tells the truth for a tool the gateway does not renew", async () => {
    const m = memStore();
    const app = createApp({ ...base, gatewayRegistry: { store: m.store }, authRefresh: { refreshNow: async () => true, status: () => [] } as never });
    const renewed = await call(app, "POST", "/api/auth/refresh", { tool: "claude", identity: "c1" });
    expect(((await renewed.json()) as { error: string }).error).toContain("the gateway renews this login");
    const other = await call(app, "POST", "/api/auth/refresh", { tool: "pi", identity: "p1" });
    expect(other.status).toBe(409);
    const text = ((await other.json()) as { error: string }).error;
    expect(text).not.toContain("the gateway renews this login");
    expect(text).toContain("does not renew a pi login");
  });
});
