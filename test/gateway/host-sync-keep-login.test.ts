import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hostSyncOnce } from "../../src/gateway/host-sync.ts";
import { HomeMirror, refreshFingerprints } from "../../src/gateway/home-mirror.ts";
import type { JournalEntry, RefreshGuardBackend } from "../../src/gateway/refresh-guard.ts";
import { sha256Hex, type HomeFileKind, type HomeFileMeta, type HomeFileRow, type HomeStoreClient, type PutResult } from "../../src/gateway/home-store.ts";

// Host sync (fileStore) and a login that is not fresher than its row: the host file is never written over, because it can be
// the only copy of an adopted account whose push failed. Every value is synthetic.

const grant = (refresh: string, expiresAtMs: number): string => JSON.stringify({ claudeAiOauth: { accessToken: `SYNTHETIC_FIXTURE-a-${refresh}`, refreshToken: `SYNTHETIC_FIXTURE-${refresh}`, expiresAt: expiresAtMs } });
const OLD = grant("old", 2_000_000_000_000);
const NEWER = grant("newer", 2_100_000_000_000);
const SOONER = grant("account2", 1_950_000_000_000);
const LOGIN = ".ais/gateway-members/claude/alpha/.credentials.json";
const PI = ".pi/agent/auth.json";

class FakeStore {
  rows = new Map<string, HomeFileRow>();
  puts: string[] = [];
  private version = 0;
  async list(): Promise<HomeFileMeta[]> {
    return [...this.rows.values()].map(({ content: _c, ...meta }) => meta);
  }
  async get(paths: string[]): Promise<HomeFileRow[]> {
    return paths.flatMap((p) => (this.rows.has(p) ? [this.rows.get(p)!] : []));
  }
  async listen(): Promise<() => Promise<void>> {
    return async () => undefined;
  }
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind; expectedVersion?: number | null }): Promise<PutResult> {
    this.puts.push(path);
    const cur = this.rows.get(path);
    if ((opts.expectedVersion === null && cur) || (typeof opts.expectedVersion === "number" && cur?.version !== opts.expectedVersion)) return { ok: false };
    this.seed(path, content.toString("utf8"), opts.account, opts.kind);
    return { ok: true, version: this.version };
  }
  seed(path: string, text: string, account: string | null = "claude/alpha", kind: HomeFileKind = "login"): void {
    this.version += 1;
    this.rows.set(path, { path, account, kind, sha256: sha256Hex(text), version: this.version, content: Buffer.from(text) });
  }
  text(path: string): string | undefined {
    return this.rows.get(path)?.content.toString("utf8");
  }
}
const asStore = (s: FakeStore): HomeStoreClient => s as unknown as HomeStoreClient;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const scratch = async (): Promise<string> => {
  const d = await mkdtemp(join(tmpdir(), "ais-keep-login-"));
  dirs.push(d);
  return d;
};
const put = async (home: string, rel: string, text: string): Promise<void> => {
  await mkdir(dirname(join(home, rel)), { recursive: true });
  await writeFile(join(home, rel), text);
};

describe("host sync keeps a login that is not fresher than its row", () => {
  test("an adopted account that expires sooner is kept, never replaced by the row, and never pushed", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    const warnings: string[] = [];
    const m = new HomeMirror(asStore(store), { home, fileStore: true, warn: (w) => void warnings.push(w) });
    await m.pullAll();
    await put(home, LOGIN, SOONER);
    await m.pushDirty();
    await m.pushDirty();
    await m.stop();
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(SOONER);
    expect(store.text(LOGIN)).toBe(OLD);
    expect(store.puts).toEqual([]);
    // One warning per file content, names only.
    expect(warnings.filter((w) => w.includes(LOGIN)).length).toBe(1);
    expect(warnings.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("a fresher host grant is still pushed", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    await put(home, LOGIN, NEWER);
    await m.pushDirty();
    await m.stop();
    expect(store.text(LOGIN)).toBe(NEWER);
  });
});

const RENEWED = grant("renewed", 2_200_000_000_000);
const journalLock = (rotatedOut: string[]): RefreshGuardBackend =>
  ({
    acquire: async (account: { provider: string; identity: string }) => ({
      waitedMs: 0,
      contended: false,
      release: async () => undefined,
      findByOldFp: async (fp: string): Promise<JournalEntry[]> => (rotatedOut.includes(fp) ? [{ id: 1, ts: "", provider: account.provider, identity: account.identity, holder: "t", oldFp: fp, newFp: "next", outcome: "refreshed" }] : []),
    }),
  }) as unknown as RefreshGuardBackend;

describe("the keep rule holds on every branch", () => {
  test("the row moved since the last pass: the adopted file is kept", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    const warnings: string[] = [];
    const m = new HomeMirror(asStore(store), { home, fileStore: true, warn: (w) => void warnings.push(w) });
    await m.pullAll();
    await put(home, LOGIN, SOONER);
    store.seed(LOGIN, RENEWED);
    await m.pullAll();
    await m.stop();
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(SOONER);
    expect(store.text(LOGIN)).toBe(RENEWED);
    expect(warnings.filter((w) => w.includes(LOGIN)).length).toBe(1);
    expect(warnings.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("first pass of a new process (no in-memory state): the adopted file is kept", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    await put(home, LOGIN, SOONER);
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    await m.stop();
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(SOONER);
    expect(store.puts).toEqual([]);
  });

  test("store sync --once keeps the adopted file", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    await put(home, LOGIN, SOONER);
    const r = await hostSyncOnce(undefined, { home, store: asStore(store), lock: journalLock([]), warn: () => undefined });
    expect(r.wrote).toBe(0);
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(SOONER);
  });

  test("the journal proves an older token of the same account: the row is written over the file", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    const stale = grant("stale", 1_900_000_000_000);
    await put(home, LOGIN, stale);
    const r = await hostSyncOnce(undefined, { home, store: asStore(store), lock: journalLock(refreshFingerprints(stale)), warn: () => undefined });
    expect(r.wrote).toBe(1);
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(OLD);
  });

  test("a placeholder file is still replaced by the row on a first pass", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    await put(home, LOGIN, JSON.stringify({ claudeAiOauth: { accessToken: "ais-gw-SYNTHETIC_FIXTURE", refreshToken: "none", expiresAt: 4_000_000_000_000 } }));
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    await m.stop();
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(OLD);
  });

  test("a shared refresh token never drops another entry of the file", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(LOGIN, OLD);
    const withMcp = JSON.stringify({ ...JSON.parse(OLD), claudeAiOauth: { ...JSON.parse(OLD).claudeAiOauth, expiresAt: 1_700_000_000_000 }, mcpOAuth: { srv: { accessToken: "SYNTHETIC_FIXTURE-m", refreshToken: "SYNTHETIC_FIXTURE-mcp", expiresAt: 1_700_000_000_000 } } });
    await put(home, LOGIN, withMcp);
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    await m.stop();
    expect(JSON.parse(store.text(LOGIN)!).mcpOAuth.srv.refreshToken).toBe("SYNTHETIC_FIXTURE-mcp");
    expect(JSON.parse(await readFile(join(home, LOGIN), "utf8")).mcpOAuth.srv.refreshToken).toBe("SYNTHETIC_FIXTURE-mcp");
    expect(JSON.parse(store.text(LOGIN)!).claudeAiOauth.refreshToken).toBe("SYNTHETIC_FIXTURE-old");
  });
});

describe("pi auth.json under host sync merges per entry", () => {
  const pi = (expires: number, tag: string): string => JSON.stringify({ "kimi-coding": { type: "oauth", access: `SYNTHETIC_FIXTURE-${tag}`, refresh: `SYNTHETIC_FIXTURE-r-${tag}`, expires } });
  test("an older host entry never overwrites a fresher row entry", async () => {
    const home = await scratch();
    const store = new FakeStore();
    const fresh = pi(2_000_000_000_000, "fresh");
    store.seed(PI, fresh, "pi/agent");
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    await put(home, PI, pi(1_900_000_000_000, "old"));
    await m.pushDirty();
    await m.stop();
    expect(JSON.parse(store.text(PI)!)["kimi-coding"].refresh).toBe("SYNTHETIC_FIXTURE-r-fresh");
    expect(JSON.parse(await readFile(join(home, PI), "utf8"))["kimi-coding"].refresh).toBe("SYNTHETIC_FIXTURE-r-fresh");
  });

  test("a fresher host entry and a new provider still reach the row", async () => {
    const home = await scratch();
    const store = new FakeStore();
    store.seed(PI, pi(1_900_000_000_000, "old"), "pi/agent");
    const m = new HomeMirror(asStore(store), { home, fileStore: true });
    await m.pullAll();
    const local = { ...JSON.parse(pi(2_000_000_000_000, "fresh")), other: { type: "oauth", access: "SYNTHETIC_FIXTURE-o", refresh: "SYNTHETIC_FIXTURE-r-o", expires: 2_000_000_000_000 } };
    await put(home, PI, JSON.stringify(local));
    await m.pushDirty();
    await m.stop();
    const row = JSON.parse(store.text(PI)!);
    expect(row["kimi-coding"].refresh).toBe("SYNTHETIC_FIXTURE-r-fresh");
    expect(row.other).toBeDefined();
  });
});
