import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { credentialStoreFromEnv } from "../../src/cli/gateway/dispatch.ts";
import { HomeMirror } from "../../src/gateway/home-mirror.ts";
import { sha256Hex, type HomeFileKind, type HomeFileMeta, type HomeFileRow, type HomeStoreClient, type PutResult } from "../../src/gateway/home-store.ts";
import { hostSyncOnce } from "../../src/gateway/host-sync.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";

// Owner rule: the accounts are only logged into the gateway, in the database, never with host files.
// A fake in-memory store stands in for the database. Every credential value is synthetic.

class FakeStore {
  rows = new Map<string, HomeFileRow>();
  puts: string[] = [];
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
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind }): Promise<PutResult> {
    this.puts.push(path);
    this.seed(path, content.toString(), opts.account, opts.kind);
    return { ok: true, version: this.version };
  }
  async close(): Promise<void> {}
}
const asStore = (s: FakeStore): HomeStoreClient => s as unknown as HomeStoreClient;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const tmp = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), "ais-db-first-"));
  dirs.push(d);
  return d;
};
const put = async (home: string, rel: string, text: string): Promise<void> => {
  await mkdir(dirname(join(home, rel)), { recursive: true });
  await writeFile(join(home, rel), text);
};
const grant = (tag: string, expiresAt: number): string =>
  JSON.stringify({ claudeAiOauth: { accessToken: `at-SYNTHETIC_FIXTURE-${tag}`, refreshToken: `rt-SYNTHETIC_FIXTURE-${tag}`, expiresAt } });

const LOGIN = ".ais/gateway-members/claude/dbonly/.credentials.json";
const MARKER = ".ais/gateway-members/claude/dbonly/login-revoked.json";
const sync = (home: string, store: FakeStore) => hostSyncOnce(undefined, { home, store: asStore(store), lock: new MemoryRefreshBackend(), warn: () => undefined });

describe("the database is the only source of a login", () => {
  test("a host file fresher than the DB grant is ignored: never pushed, and the row overwrites it", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(LOGIN, grant("db-live", 1_900_000_000_000), "claude/dbonly", "login");
    await put(home, LOGIN, grant("host-fresher", 2_100_000_000_000));
    const r = await sync(home, store);
    expect(store.puts).toEqual([]);
    expect(r.pushed).toBe(0);
    expect(store.rows.get(LOGIN)?.content.toString()).toContain("db-live");
    expect(await readFile(join(home, LOGIN), "utf8")).toContain("db-live");
  });

  test("a host login file with no row is never copied into the DB (no import on the sync)", async () => {
    const home = await tmp();
    const store = new FakeStore();
    await put(home, ".claude/identities.json", JSON.stringify({ version: 1, identities: [{ name: "hostonly", label: "h", configDir: join(home, ".claude/identities/hostonly") }] }));
    await put(home, ".claude/identities/hostonly/.credentials.json", grant("host-only", 2_100_000_000_000));
    const r = await sync(home, store);
    expect(r.imported.added).toEqual([]);
    expect([...store.rows.keys()].some((k) => k.endsWith(".credentials.json"))).toBe(false);
  });

  test("a dead host token is never resent: not pushed to the DB, and replaced when the row moves", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(LOGIN, grant("live", 2_000_000_000_000), "claude/dbonly", "login");
    const mirror = new HomeMirror(asStore(store), { home, fileStore: true, dbAuthoritative: true, warn: () => undefined });
    await mirror.pullAll();
    // A stale host tool writes a dead token back with a later expiry; the freshest-wins rule used to push it.
    await put(home, LOGIN, grant("dead", 2_300_000_000_000));
    await mirror.pushDirty();
    await mirror.pullAll();
    expect(store.puts).toEqual([]);
    expect(store.rows.get(LOGIN)?.content.toString()).not.toContain("dead");
    // The gateway refreshes: the row moves and replaces the host file.
    store.seed(LOGIN, grant("live2", 2_400_000_000_000), "claude/dbonly", "login");
    await mirror.pullAll();
    expect(await readFile(join(home, LOGIN), "utf8")).toContain("live2");
  });

  test("a host revoked-marker file never reaches the DB", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(MARKER, "{}", "claude/dbonly", "marker");
    const mirror = new HomeMirror(asStore(store), { home, fileStore: true, dbAuthoritative: true, warn: () => undefined });
    await mirror.pullAll();
    await put(home, MARKER, '{"code":"invalid_grant"}');
    await mirror.pushDirty();
    expect(store.puts).toEqual([]);
  });

  test("a DB-only login works: the row lands in an empty home and nothing is pushed", async () => {
    const home = await tmp();
    const store = new FakeStore();
    store.seed(LOGIN, grant("db-only", 2_000_000_000_000), "claude/dbonly", "login");
    const r = await sync(home, store);
    expect(r.wrote).toBe(1);
    expect(store.puts).toEqual([]);
  });

  test("the old host-file env switches are ignored and named; the store config holds only the key", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    const s = credentialStoreFromEnv({ AIS_GATEWAY_CREDENTIAL_STORE: "pg", AIS_GATEWAY_STORE_KEY: key, AIS_GATEWAY_FILE_STORE: "1", AIS_GATEWAY_STORE_IMPORT: "1" });
    expect(s?.ignoredHostFileEnv).toEqual(["AIS_GATEWAY_FILE_STORE", "AIS_GATEWAY_STORE_IMPORT"]);
    expect(Object.keys(s ?? {}).sort()).toEqual(["ignoredHostFileEnv", "key"]);
  });
});
