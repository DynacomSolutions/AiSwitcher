import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { geminiPoolMemberNames, loadRegistryFor } from "../../src/gateway/credentials.ts";
import { HomeMirror } from "../../src/gateway/home-mirror.ts";
import { sha256Hex, type HomeFileKind, type HomeFileMeta, type HomeFileRow, type HomeStoreClient, type PutResult } from "../../src/gateway/home-store.ts";
import { classifyGeminiIdentity, defaultGeminiRegistryPaths, effectiveGeminiRegistryPaths, isGeminiIdentityExcluded, legacyGeminiRegistryPaths } from "../../src/identities/gemini-eligibility.ts";
import { writeGeminiGrant } from "../../src/identities/gemini-grant.ts";
import { listGeminiRegistered } from "../../src/identities/gemini-registry.ts";
import { createApp } from "../../src/server/app.ts";
import { addGatewayIdentity, addGatewayPoolMember, type GatewayIdentitiesDeps } from "../../src/server/gateway-identities.ts";
import { migrateGeminiRegistry } from "../../src/server/gemini-registry-migrate.ts";
import { GeminiLoginManager, resolveGeminiIdentity } from "../../src/server/gemini-login.ts";
import { GATEWAY_ONLY_READERS } from "../../src/server/registries.ts";
import { aisGeminiRegistryPath } from "../../src/shared/ais-home.ts";
import { HttpError } from "../../src/server/types.ts";

// The Gemini account registry: the accounts that the Console adds for Google One AI. Every name is synthetic.

const ROW = ".ais/gemini/identities.json";
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), "ais-gemini-registry-"));
  dirs.push(d);
  return d;
};

/** A store with one registry row per path. `put` follows the compare-and-swap rule of the real store. */
class FakeStore {
  rows = new Map<string, HomeFileRow>();
  puts: Array<{ path: string; expectedVersion: number | null | undefined; kind: string }> = [];
  private version = 0;
  seed(path: string, text: string, account: string | null, kind: HomeFileKind): void {
    const content = Buffer.from(text);
    this.rows.set(path, { path, account, kind, sha256: sha256Hex(content), version: ++this.version, content });
  }
  async list(): Promise<HomeFileMeta[]> {
    return [...this.rows.values()].map(({ content: _c, ...meta }) => meta);
  }
  async get(paths: string[]): Promise<HomeFileRow[]> {
    return paths.flatMap((p) => (this.rows.has(p) ? [this.rows.get(p)!] : []));
  }
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind; expectedVersion?: number | null }): Promise<PutResult> {
    this.puts.push({ path, expectedVersion: opts.expectedVersion, kind: opts.kind });
    const current = this.rows.get(path);
    if (opts.expectedVersion === null && current) return { ok: false };
    if (typeof opts.expectedVersion === "number" && current?.version !== opts.expectedVersion) return { ok: false };
    this.seed(path, content.toString(), opts.account, opts.kind);
    return { ok: true, version: this.version };
  }
  async close(): Promise<void> {}
  asDeps(): GatewayIdentitiesDeps {
    return { store: this as unknown as NonNullable<GatewayIdentitiesDeps["store"]> };
  }
  json(path: string): { identities: Array<{ name: string; label: string; description?: string; configDir: string; addedAt?: number }> } {
    return JSON.parse(this.rows.get(path)!.content.toString("utf8"));
  }
}

const failure = async (p: Promise<unknown>): Promise<HttpError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(HttpError);
    return e as HttpError;
  }
  throw new Error("expected a rejection");
};

describe("add a Gemini account", () => {
  test("the first add makes the registry row, only while none exists, and holds no credential", async () => {
    const store = new FakeStore();
    store.seed(".claude/identities.json", JSON.stringify({ version: 1, identities: [] }), null, "registry");
    const added = await addGatewayIdentity("gemini", { name: "acct-a", label: "Account A", description: "synthetic" }, store.asDeps());
    expect(added).toMatchObject({ tool: "gemini", identity: { name: "acct-a", label: "Account A", description: "synthetic" } });
    // A derived row: a host mirror never writes it, only scratch replicas do.
    expect(store.puts).toEqual([{ path: ROW, expectedVersion: null, kind: "derived" }]);
    const file = store.json(ROW);
    expect(file).toMatchObject({ version: 1, identities: [{ name: "acct-a", label: "Account A", configDir: "~/.ais/gateway-members/gemini/acct-a" }] });
    expect(typeof file.identities[0]!.addedAt).toBe("number");
    // The claude registry is untouched.
    expect(store.puts.some((p) => p.path === ".claude/identities.json")).toBe(false);
    expect(JSON.stringify(file)).not.toMatch(/token|secret|password/i);
  });

  test("a second account joins the row with a version check", async () => {
    const store = new FakeStore();
    await addGatewayIdentity("gemini", { name: "acct-a", label: "A" }, store.asDeps());
    const second = await addGatewayIdentity("gemini", { name: "acct-b", label: "B" }, store.asDeps());
    expect(second.registryVersion).toBeGreaterThan(0);
    expect(store.puts[1]).toMatchObject({ path: ROW, expectedVersion: 1 });
    expect(store.json(ROW).identities.map((i) => i.name)).toEqual(["acct-a", "acct-b"]);
  });

  test("a taken name is a 409 and writes nothing", async () => {
    const store = new FakeStore();
    await addGatewayIdentity("gemini", { name: "acct-a", label: "A" }, store.asDeps());
    store.puts.length = 0;
    const err = await failure(addGatewayIdentity("gemini", { name: "acct-a", label: "Again" }, store.asDeps()));
    expect(err.status).toBe(409);
    expect(store.puts).toHaveLength(0);
  });

  test("an alias in the registry also counts as taken", async () => {
    const store = new FakeStore();
    store.seed(ROW, JSON.stringify({ version: 1, identities: [{ name: "acct-a", label: "A", configDir: "/x/a", aliases: ["short-a"] }] }), null, "derived");
    expect((await failure(addGatewayIdentity("gemini", { name: "short-a", label: "S" }, store.asDeps()))).status).toBe(409);
  });

  test("agent-pool is refused, so are a pool name and a bad name", async () => {
    const store = new FakeStore();
    expect((await failure(addGatewayIdentity("gemini", { name: "agent-pool", label: "Pool" }, store.asDeps()))).status).toBe(400);
    expect((await failure(addGatewayIdentity("gemini", { name: "acct-a", label: "A", pool: "agent-pool" }, store.asDeps()))).status).toBe(400);
    expect((await failure(addGatewayIdentity("gemini", { name: "Bad Name", label: "A" }, store.asDeps()))).status).toBe(400);
    expect(store.puts).toHaveLength(0);
  });

  test("a concurrent change is a 409, and no pool member can be added to Gemini", async () => {
    const store = new FakeStore();
    store.seed(ROW, JSON.stringify({ version: 1, identities: [] }), null, "derived");
    const race = store.put.bind(store);
    store.put = async (...args) => {
      store.seed(ROW, JSON.stringify({ version: 1, identities: [] }), null, "derived");
      return race(...args);
    };
    expect((await failure(addGatewayIdentity("gemini", { name: "acct-a", label: "A" }, store.asDeps()))).status).toBe(409);
    expect((await failure(addGatewayPoolMember("gemini", "agent-pool", "acct-a", store.asDeps()))).status).toBe(400);
  });
});

describe("eligibility and the pool", () => {
  // The test preload gives every run its own scratch home (test/setup-env.ts), so the default registry path is safe to write.
  let members: string;
  beforeEach(async () => {
    members = join(await tmp(), "gateway-members");
    await rm(dirname(aisGeminiRegistryPath()), { recursive: true, force: true });
  });
  afterEach(async () => {
    await rm(dirname(aisGeminiRegistryPath()), { recursive: true, force: true });
  });
  const writeRegistry = async (identities: unknown[]): Promise<void> => {
    await mkdir(dirname(aisGeminiRegistryPath()), { recursive: true });
    await writeFile(aisGeminiRegistryPath(), JSON.stringify({ version: 1, identities }));
  };
  const entry = (name: string, extra: Record<string, unknown> = {}) => ({ name, label: name, configDir: `~/.ais/gateway-members/gemini/${name}`, ...extra });
  const grant = { accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", expiresAt: Date.now() + 3_600_000, projectId: "project-SYNTHETIC_FIXTURE", mintedAt: Date.now() };

  test("the Gemini registry is the only default source, and its path sits under the AIS home", () => {
    expect(aisGeminiRegistryPath()).toBe(join(homedir(), ".ais", "gemini", "identities.json"));
    expect(defaultGeminiRegistryPaths()).toEqual([aisGeminiRegistryPath()]);
    expect(legacyGeminiRegistryPaths()).not.toContain(aisGeminiRegistryPath());
    expect(aisGeminiRegistryPath("")).toBe(ROW);
  });

  test("a name held only by a claude registry is not a Gemini account", async () => {
    const claude = join(await tmp(), "identities.json");
    await writeFile(claude, JSON.stringify({ version: 1, identities: [entry("acct-a")] }));
    await writeRegistry([entry("acct-b")]);
    expect(await classifyGeminiIdentity("acct-a")).toEqual({ verdict: "unknown" });
    expect(await classifyGeminiIdentity("acct-a", [claude])).toEqual({ verdict: "live", name: "acct-a" });
    expect(await classifyGeminiIdentity("acct-b")).toEqual({ verdict: "live", name: "acct-b" });
  });

  test("a live entry makes the name eligible; retire excludes it; a removed entry is unknown again", async () => {
    await writeRegistry([entry("acct-a")]);
    expect(await classifyGeminiIdentity("acct-a")).toEqual({ verdict: "live", name: "acct-a" });
    expect(await isGeminiIdentityExcluded("acct-a")).toBe(false);
    await writeRegistry([entry("acct-a", { retired: true })]);
    expect(await classifyGeminiIdentity("acct-a")).toEqual({ verdict: "retired" });
    expect(await isGeminiIdentityExcluded("acct-a")).toBe(true);
    await writeRegistry([]);
    expect(await classifyGeminiIdentity("acct-a")).toEqual({ verdict: "unknown" });
    expect(await isGeminiIdentityExcluded("acct-a")).toBe(true);
  });

  test("before the Gemini registry file exists the legacy registries judge, after it only that file does", async () => {
    // The scratch home is private to this run, so the claude registry path is safe to write.
    const legacy = legacyGeminiRegistryPaths()[0]!;
    const hadLegacy = existsSync(legacy);
    expect(hadLegacy).toBe(false);
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, JSON.stringify({ version: 1, identities: [entry("acct-r", { retired: true }), entry("acct-l")] }));
    try {
      expect(existsSync(aisGeminiRegistryPath())).toBe(false);
      expect(await effectiveGeminiRegistryPaths()).toEqual(legacyGeminiRegistryPaths());
      expect(await isGeminiIdentityExcluded("acct-r")).toBe(true);
      expect(await isGeminiIdentityExcluded("acct-l")).toBe(false);
      // Once the Gemini registry file exists, only it governs: the legacy retired name is now unknown there, the legacy live one too.
      await writeRegistry([entry("acct-g")]);
      expect(await effectiveGeminiRegistryPaths()).toEqual([aisGeminiRegistryPath()]);
      expect(await classifyGeminiIdentity("acct-l")).toEqual({ verdict: "unknown" });
      expect(await classifyGeminiIdentity("acct-g")).toEqual({ verdict: "live", name: "acct-g" });
    } finally {
      await rm(legacy, { force: true });
    }
  });

  test("the sign-in accepts a registered name and still refuses an unknown one and agent-pool", async () => {
    await writeRegistry([entry("acct-a")]);
    expect(await resolveGeminiIdentity("acct-a")).toBe("acct-a");
    expect((await failure(resolveGeminiIdentity("acct-zz"))).status).toBe(404);
    expect((await failure(resolveGeminiIdentity("agent-pool"))).status).toBe(400);
  });

  test("the account is a pool member only after its sign-in", async () => {
    await writeRegistry([entry("acct-a")]);
    expect(await geminiPoolMemberNames(members)).toEqual([]);
    await writeGeminiGrant("acct-a", grant, members);
    expect(await geminiPoolMemberNames(members)).toEqual(["acct-a"]);
    // Retire in the Gemini registry takes it out of the pool again.
    await writeRegistry([entry("acct-a", { retired: true })]);
    expect(await geminiPoolMemberNames(members, defaultGeminiRegistryPaths())).toEqual([]);
    expect((await loadRegistryFor("gemini", members, defaultGeminiRegistryPaths())).identities.find((i) => i.name === "acct-a")?.retired).toBe(true);
  });

  test("the Console registry reader lists the account before its sign-in, then the pool with it", async () => {
    const saved = process.env.AIS_GATEWAY_MEMBERS_DIR;
    process.env.AIS_GATEWAY_MEMBERS_DIR = members;
    try {
      await writeRegistry([entry("acct-a", { label: "Account A", description: "synthetic" })]);
      const before = await GATEWAY_ONLY_READERS.gemini();
      expect(before.file.identities.map((i) => [i.name, i.label])).toEqual([["acct-a", "Account A"]]);
      expect(before.poolMembers).toEqual([]);
      await writeGeminiGrant("acct-a", grant, members);
      const after = await GATEWAY_ONLY_READERS.gemini();
      expect(after.file.identities.map((i) => [i.name, i.label, i.retired])).toEqual([["acct-a", "Account A", undefined]]);
      expect(after.poolMembers).toEqual(["acct-a"]);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_MEMBERS_DIR;
      else process.env.AIS_GATEWAY_MEMBERS_DIR = saved;
    }
  });

  test("the Auth page lists a registered account as missing with a sign-in, then as signed in, never twice", async () => {
    const manager = new GeminiLoginManager({ root: members, now: () => Date.now(), excluded: async () => false, registered: () => listGeminiRegistered() });
    await writeRegistry([entry("acct-a")]);
    expect(await manager.authEntries()).toEqual([expect.objectContaining({ toolName: "gemini", identity: "acct-a", state: "missing", fixable: ["login"] })]);
    await writeGeminiGrant("acct-a", grant, members);
    const signedIn = await manager.authEntries();
    expect(signedIn.map((e) => [e.identity, e.state])).toEqual([["acct-a", "ok"]]);
    // A retired account has no row.
    await writeRegistry([entry("acct-a", { retired: true })]);
    expect(await new GeminiLoginManager({ root: await tmp(), excluded: async () => false, registered: () => listGeminiRegistered() }).authEntries()).toEqual([]);
  });
});

describe("migration of the accounts that already hold a login", () => {
  const grant = { accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", expiresAt: Date.now() + 3_600_000, projectId: "project-SYNTHETIC_FIXTURE", mintedAt: Date.now() };
  const legacy = async (identities: unknown[]): Promise<string[]> => {
    const path = join(await tmp(), "identities.json");
    await writeFile(path, JSON.stringify({ version: 1, identities }));
    return [path];
  };

  test("current members join the row, an old-rule exclusion joins as retired, and a second run writes nothing", async () => {
    const root = await tmp();
    for (const n of ["live-a", "retired-b", "unknown-c"]) await writeGeminiGrant(n, grant, root);
    const paths = await legacy([
      { name: "live-a", label: "a", configDir: "/x/a" },
      { name: "retired-b", label: "b", configDir: "/x/b", retired: true },
    ]);
    const store = new FakeStore();
    const first = await migrateGeminiRegistry({ ...store.asDeps(), root, legacyPaths: paths });
    expect(first).toEqual({ added: ["live-a"], retired: ["retired-b", "unknown-c"] });
    const file = store.json(ROW) as unknown as { identities: Array<{ name: string; retired?: boolean }> };
    expect(file.identities.map((i) => [i.name, i.retired === true])).toEqual([["live-a", false], ["retired-b", true], ["unknown-c", true]]);
    expect(store.puts).toHaveLength(1);
    expect(await migrateGeminiRegistry({ ...store.asDeps(), root, legacyPaths: paths })).toEqual({ added: [], retired: [] });
    expect(store.puts).toHaveLength(1);
  });

  test("with no legacy registry file at all every login stays live, so no pool member drops out", async () => {
    const root = await tmp();
    await writeGeminiGrant("acct-a", grant, root);
    const store = new FakeStore();
    expect(await migrateGeminiRegistry({ ...store.asDeps(), root, legacyPaths: [join(root, "absent.json")] })).toEqual({ added: ["acct-a"], retired: [] });
  });

  test("an entry the owner added or deleted is never changed by the migration", async () => {
    const root = await tmp();
    for (const n of ["acct-a", "acct-b"]) await writeGeminiGrant(n, grant, root);
    const store = new FakeStore();
    store.seed(ROW, JSON.stringify({ version: 1, identities: [{ name: "acct-a", label: "Mine", configDir: "/x", retired: true }], deleted: [{ name: "acct-b", at: Date.now() }] }), null, "derived");
    expect(await migrateGeminiRegistry({ ...store.asDeps(), root, legacyPaths: [join(root, "absent.json")] })).toEqual({ added: [], retired: [] });
    expect(store.puts).toHaveLength(0);
  });

  test("no stored login anywhere means no write", async () => {
    const store = new FakeStore();
    expect(await migrateGeminiRegistry({ ...store.asDeps(), root: await tmp() })).toEqual({ added: [], retired: [] });
    expect(store.puts).toHaveLength(0);
  });

  test("logins held only in the store join the row, even with an empty local member folder", async () => {
    const store = new FakeStore();
    store.seed("gemini/psychozone/antigravity.json", "{}", "gemini/psychozone", "login");
    store.seed("claude/other/.credentials.json", "{}", "claude/other", "login");
    const out = await migrateGeminiRegistry({ ...store.asDeps(), root: await tmp(), legacyPaths: [join(await tmp(), "absent.json")] });
    expect(out).toEqual({ added: ["psychozone"], retired: [] });
    expect(store.json(ROW).identities.map((i) => i.name)).toEqual(["psychozone"]);
  });

  test("an add with an empty local folder keeps the members that only the store holds", async () => {
    const store = new FakeStore();
    store.seed("gemini/psychozone/antigravity.json", "{}", "gemini/psychozone", "login");
    const deps = { ...store.asDeps(), root: await tmp(), legacyPaths: [join(await tmp(), "absent.json")] };
    await addGatewayIdentity("gemini", { name: "acct-new", label: "New" }, deps);
    expect(store.json(ROW).identities.map((i) => i.name)).toEqual(["psychozone", "acct-new"]);
  });

  test("a failed migration refuses the add and writes nothing", async () => {
    const store = new FakeStore();
    store.list = async () => {
      throw new Error("store down");
    };
    const err = await failure(addGatewayIdentity("gemini", { name: "acct-new", label: "New" }, store.asDeps()));
    expect(err.status).toBe(502);
    expect(store.puts).toHaveLength(0);
  });

  test("an add runs the migration first, so the new row keeps every current member", async () => {
    const root = await tmp();
    await writeGeminiGrant("acct-old", grant, root);
    const store = new FakeStore();
    const deps = { ...store.asDeps(), root, legacyPaths: [join(root, "absent.json")] };
    await addGatewayIdentity("gemini", { name: "acct-new", label: "New" }, deps);
    expect(store.json(ROW).identities.map((i) => i.name)).toEqual(["acct-old", "acct-new"]);
  });
});

describe("the row stays off the hosts and reaches every replica", () => {
  const rowText = JSON.stringify({ version: 1, identities: [{ name: "acct-a", label: "A", configDir: "~/.ais/gateway-members/gemini/acct-a" }] });

  /** Lists the import entries in a child process whose HOME is the fixture (tool configs read HOME when they load). */
  function importEntries(home: string): Array<{ kind: string; rel: string }> {
    const code = `import { collectImportEntries } from ${JSON.stringify(join(process.cwd(), "src/gateway/home-import.ts"))}; console.log(JSON.stringify((await collectImportEntries(process.env.HOME)).map((e) => ({ kind: e.kind, rel: e.abs.slice(process.env.HOME.length + 1) }))));`;
    const out = Bun.spawnSync(["bun", "-e", code], { env: { ...process.env, HOME: home, AIS_HOME: "" }, stdout: "pipe", stderr: "pipe" });
    expect(out.exitCode, out.stderr.toString()).toBe(0);
    return JSON.parse(out.stdout.toString().trim().split("\n").pop()!) as Array<{ kind: string; rel: string }>;
  }

  test("a scratch replica writes the row into its home, so its eligibility agrees with the Console", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(ROW, rowText, null, "derived");
    await new HomeMirror(store as unknown as HomeStoreClient, { home }).pullAll();
    expect(await readFile(join(home, ROW), "utf8")).toContain("acct-a");
    expect(await classifyGeminiIdentity("acct-a", [join(home, ROW)])).toEqual({ verdict: "live", name: "acct-a" });
    expect(await listGeminiRegistered(join(home, ROW))).toEqual([{ name: "acct-a", label: "A" }]);
  });

  test("a host mirror (file store) never writes the row, and the host import never carries one", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(ROW, rowText, null, "derived");
    await new HomeMirror(store as unknown as HomeStoreClient, { home, fileStore: true }).pullAll();
    expect(existsSync(join(home, ROW))).toBe(false);
    // Even a stray file at that path is not an import entry.
    await mkdir(join(home, ".ais", "gemini"), { recursive: true });
    await writeFile(join(home, ROW), rowText);
    expect(importEntries(home).some((e) => e.rel === ROW)).toBe(false);
  });
});

describe("console route", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() };
  const headers = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };

  test("the add reaches the store for gemini, refuses agent-pool and needs the console header", async () => {
    const store = new FakeStore();
    const deps = { ...store.asDeps(), root: await tmp() };
    const app = createApp({ ...base, gatewayIdentityAdd: (tool, body) => addGatewayIdentity(tool, body, deps) });
    const post = (body: unknown, h: Record<string, string> = headers) => app.request("/api/gateway/identities/gemini", { method: "POST", headers: h, body: JSON.stringify(body) });
    expect((await post({ name: "acct-a", label: "A" })).status).toBe(201);
    expect((await post({ name: "agent-pool", label: "P" })).status).toBe(400);
    expect((await post({ name: "acct-b", label: "B" }, { Host: headers.Host })).status).toBe(403);
    expect(store.json(ROW).identities.map((i) => i.name)).toEqual(["acct-a"]);
  });
});
