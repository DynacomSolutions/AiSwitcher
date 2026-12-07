import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CredentialCache, GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { CLAUDE_CONFIG } from "../../src/identities/tool-configs.ts";
import { startGateway } from "../../src/gateway/serve.ts";
import { credentialStoreFromEnv, runStoreImport } from "../../src/cli/gateway/dispatch.ts";
import { HomeMirror, isScratchHome } from "../../src/gateway/home-mirror.ts";
import { sha256Hex, type HomeFileKind, type HomeFileMeta, type HomeFileRow, type PgHomeStore, type PutResult } from "../../src/gateway/home-store.ts";
import { forwardAccount, newAccountState } from "../../src/gateway/account.ts";
import type { GatewayDeps } from "../../src/gateway/app.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";

/**
 * Owner rule: the accounts live only in the gateway database. The gateway side never reads or syncs host login files. Only
 * the explicit `ais gateway store import` reads them, and it writes through the database with a backup row.
 */

const grant = (refresh: string, expiresAtMs: number): string => JSON.stringify({ claudeAiOauth: { accessToken: `SYNTHETIC_FIXTURE-a-${refresh}`, refreshToken: `SYNTHETIC_FIXTURE-${refresh}`, expiresAt: expiresAtMs } });
const DB_GRANT = grant("db-token", 2_000_000_000_000);
const HOST_GRANT = grant("host-token", 2_100_000_000_000); // fresher than the database copy
const STALE_GRANT = grant("stale-token", 1_900_000_000_000); // older than the database copy: the row wins
const LOGIN = ".ais/gateway-members/claude/alpha/.credentials.json";

class FakeStore {
  rows = new Map<string, HomeFileRow>();
  puts: string[] = [];
  private version = 0;
  async list(): Promise<HomeFileMeta[]> {
    return [...this.rows.values()].map(({ content: _c, ...meta }) => meta);
  }
  getCalls: string[][] = [];
  async get(paths: string[]): Promise<HomeFileRow[]> {
    this.getCalls.push(paths);
    return paths.flatMap((p) => (this.rows.has(p) ? [this.rows.get(p)!] : []));
  }
  async getAccount(account: string): Promise<HomeFileRow[]> {
    return [...this.rows.values()].filter((r) => r.account === account);
  }
  async listen(): Promise<() => Promise<void>> {
    return async () => undefined;
  }
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind; expectedVersion?: number | null }): Promise<PutResult> {
    this.puts.push(path);
    const cur = this.rows.get(path);
    if ((opts.expectedVersion === null && cur) || (typeof opts.expectedVersion === "number" && cur?.version !== opts.expectedVersion)) return { ok: false };
    this.version += 1;
    this.rows.set(path, { path, account: opts.account, kind: opts.kind, sha256: sha256Hex(content), version: this.version, content });
    return { ok: true, version: this.version };
  }
  seed(path: string, text: string): void {
    this.version += 1;
    this.rows.set(path, { path, account: "claude/alpha", kind: "login", sha256: sha256Hex(text), version: this.version, content: Buffer.from(text) });
  }
  text(path: string): string | undefined {
    return this.rows.get(path)?.content.toString("utf8");
  }
}
const asStore = (s: FakeStore): PgHomeStore => s as unknown as PgHomeStore;

const dirs: string[] = [];
async function fakeHost(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "ais-no-host-login-"));
  dirs.push(home);
  await mkdir(dirname(join(home, LOGIN)), { recursive: true });
  await writeFile(join(home, LOGIN), HOST_GRANT);
  return home;
}
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("the gateway never reads host login files", () => {
  test("a gateway mirror replaces an older differing file with the database row", async () => {
    const home = await fakeHost();
    await writeFile(join(home, LOGIN), STALE_GRANT);
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    const logs: string[] = [];
    const spies = [spyOn(console, "warn").mockImplementation((...a) => void logs.push(a.join(" "))), spyOn(console, "info").mockImplementation((...a) => void logs.push(a.join(" "))), spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")))];
    try {
      const mirror = new HomeMirror(asStore(store), { home });
      await mirror.pullAll();
      await mirror.pushDirty();
      await mirror.stop();
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(store.puts).toEqual([]);
    expect(store.text(LOGIN)).toBe(DB_GRANT);
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(DB_GRANT);
    const all = logs.join("\n");
    for (const secret of ["SYNTHETIC_FIXTURE-stale-token", "SYNTHETIC_FIXTURE-db-token", "SYNTHETIC_FIXTURE-a-"]) expect(all).not.toContain(secret);
  });

  test("a fresher local grant is pushed again after a container restart (the emptyDir HOME survives, the bases do not)", async () => {
    const home = await fakeHost();
    await writeFile(join(home, LOGIN), HOST_GRANT);
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    // A new mirror has no in-memory base: the rotated token is the only copy and must reach the database.
    const mirror = new HomeMirror(asStore(store), { home });
    await mirror.pullAll();
    await mirror.stop();
    expect(store.puts).toEqual([LOGIN]);
    expect(store.text(LOGIN)).toBe(HOST_GRANT);
    expect(await readFile(join(home, LOGIN), "utf8")).toBe(HOST_GRANT);
  });

  test("a login file with no database row is never uploaded by the gateway mirror", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    const mirror = new HomeMirror(asStore(store), { home });
    await mirror.pullAll();
    await mirror.pushDirty();
    await mirror.stop();
    expect(store.puts).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  test("a login file with no database row is set aside at start, so no reader serves it, and nothing is deleted", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    const mirror = new HomeMirror(asStore(store), { home, scratchHome: true });
    await mirror.pullAll();
    expect(await mirror.setAsideUnlistedLogins()).toEqual([LOGIN]);
    expect(await readFile(join(home, LOGIN), "utf8").catch(() => undefined)).toBeUndefined();
    expect(await readFile(join(home, `${LOGIN}.unlisted`), "utf8")).toBe(HOST_GRANT);
    // A file with a row stays.
    store.seed(LOGIN, DB_GRANT);
    await mirror.pullAll();
    expect(await mirror.setAsideUnlistedLogins()).toEqual([]);
    expect(store.puts).toEqual([]);
  });

  test("every login file a reader reads is set aside when it has no row: Gemini grant and registry-folder logins too", async () => {
    const home = await fakeHost();
    const planted = [
      ".ais/gateway-members/gemini/g1/antigravity.json",
      ".kimi-code/identities/k1/credentials/kimi-code.json",
      ".grok/identities/gk/auth.json",
      ".zai/identities/z1/crush.json",
      ".opencode/identities/o1/data/opencode/auth.json",
      ".opencode/identities/o1/data/opencode/ais-gateway-key.json",
      ".pi/identities/p1/auth.json",
    ];
    for (const rel of planted) {
      await mkdir(dirname(join(home, rel)), { recursive: true });
      await writeFile(join(home, rel), `{"k":"SYNTHETIC_FIXTURE-${rel.length}"}`);
    }
    // A file that is not a login stays.
    await writeFile(join(home, ".kimi-code/identities/k1/notes.json"), "{}");
    const store = new FakeStore();
    store.seed(".grok/identities/gk/auth.json", DB_GRANT); // a row exists for this one: kept
    const mirror = new HomeMirror(asStore(store), { home, scratchHome: true, warn: () => undefined });
    const aside = await mirror.setAsideUnlistedLogins();
    expect(aside.sort()).toEqual([LOGIN, ...planted.filter((r) => r !== ".grok/identities/gk/auth.json")].sort());
    for (const rel of aside) expect(await readFile(join(home, `${rel}.unlisted`), "utf8")).toContain("SYNTHETIC_FIXTURE");
    expect(await readFile(join(home, ".kimi-code/identities/k1/notes.json"), "utf8")).toBe("{}");
    expect(await readFile(join(home, ".grok/identities/gk/auth.json"), "utf8")).toContain("SYNTHETIC_FIXTURE");
  });

  test("a host file store never pushes a login over a fresher row (a stale host token cannot roll the row back)", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    await writeFile(join(home, LOGIN), DB_GRANT);
    const mirror = new HomeMirror(asStore(store), { home, fileStore: true });
    await mirror.pullAll(); // host file equals the row: base recorded
    await writeFile(join(home, LOGIN), STALE_GRANT); // a host CLI writes back an older token it held in memory
    await mirror.pushDirty();
    expect(store.puts).toEqual([]);
    expect(store.rows.get(LOGIN)!.content.toString("utf8")).toBe(DB_GRANT);
    // A fresher host grant still reaches the row.
    await writeFile(join(home, LOGIN), HOST_GRANT);
    await mirror.pushDirty();
    await mirror.stop();
    expect(store.rows.get(LOGIN)!.content.toString("utf8")).toBe(HOST_GRANT);
  });

  test("a backup row is fetched once, not on every pull pass", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    store.rows.set(".ais/import-backups/run/x", { path: ".ais/import-backups/run/x", account: null, kind: "backup", sha256: sha256Hex("old"), version: 99, content: Buffer.from("old") });
    const mirror = new HomeMirror(asStore(store), { home });
    await mirror.pullAll();
    const gets = store.getCalls.filter((c) => c.includes(".ais/import-backups/run/x")).length;
    await mirror.pullAll();
    await mirror.pullAll();
    await mirror.stop();
    expect(store.getCalls.filter((c) => c.includes(".ais/import-backups/run/x")).length).toBe(gets);
    expect(gets).toBe(0);
  });

  test("a backup row is never written into HOME", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    store.rows.set(".ais/import-backups/run/x", { path: ".ais/import-backups/run/x", account: null, kind: "backup", sha256: sha256Hex("old"), version: 99, content: Buffer.from("old") });
    await new HomeMirror(asStore(store), { home }).pullAll();
    expect(await readFile(join(home, ".ais/import-backups/run/x")).catch(() => undefined)).toBeUndefined();
  });

  test("the gateway serve path has no import path left, and the host-file switches fail closed", async () => {
    const serve = await readFile(join(import.meta.dir, "../../src/gateway/serve.ts"), "utf8");
    expect(serve).not.toMatch(/importHome|importOnStart|importTimer|fileStore/);
    const env = { AIS_GATEWAY_CREDENTIAL_STORE: "pg", AIS_GATEWAY_STORE_KEY: Buffer.alloc(32, 7).toString("base64") };
    expect(() => credentialStoreFromEnv({ ...env, AIS_GATEWAY_FILE_STORE: "1" })).toThrow("was removed");
    expect(() => credentialStoreFromEnv({ ...env, AIS_GATEWAY_STORE_IMPORT: "1" })).toThrow("was removed");
    expect(() => credentialStoreFromEnv({ AIS_GATEWAY_CREDENTIAL_STORE: "files" })).toThrow("required");
  });
});

describe("the set-aside only runs on a declared scratch HOME", () => {
  const WORKSTATION_FILES = [".claude/.credentials.json", ".codex/auth.json", ".pi/agent/auth.json", ".grok/auth.json", ".opencode/data/opencode/auth.json"];
  test("a workstation HOME is untouched: nothing is renamed and the log says why", async () => {
    const home = await fakeHost();
    for (const rel of WORKSTATION_FILES) {
      await mkdir(dirname(join(home, rel)), { recursive: true });
      await writeFile(join(home, rel), HOST_GRANT);
    }
    const warnings: string[] = [];
    const mirror = new HomeMirror(asStore(new FakeStore()), { home, warn: (w) => void warnings.push(w) });
    expect(await mirror.setAsideUnlistedLogins()).toEqual([]);
    for (const rel of [LOGIN, ...WORKSTATION_FILES]) {
      expect(await readFile(join(home, rel), "utf8")).toBe(HOST_GRANT);
      expect(await readFile(join(home, `${rel}.unlisted`), "utf8").catch(() => undefined)).toBeUndefined();
    }
    expect(warnings.join("\n")).toContain("not a declared gateway scratch HOME");
  });

  test("isScratchHome: only AIS_GATEWAY_SCRATCH_HOME=1 counts, a pod alone never does, and a HOME that holds the host config never does", async () => {
    const home = await fakeHost();
    expect(isScratchHome(home, {})).toBe(false);
    expect(isScratchHome(home, { AIS_GATEWAY_SCRATCH_HOME: "1" })).toBe(true);
    expect(isScratchHome(home, { KUBERNETES_SERVICE_HOST: "x" })).toBe(false);
    expect(isScratchHome(home, { AIS_GATEWAY_SCRATCH_HOME: "0", KUBERNETES_SERVICE_HOST: "x" })).toBe(false);
    await mkdir(join(home, ".ais", "config"), { recursive: true });
    expect(isScratchHome(home, { AIS_GATEWAY_SCRATCH_HOME: "1", KUBERNETES_SERVICE_HOST: "x" })).toBe(false);
  });
});

describe("an empty database is an honest dead login", () => {
  test("no row and a planted login file: the credential cache answers a login error and never refreshes with the file", async () => {
    const home = await mkdtemp(join(tmpdir(), "ais-empty-db-"));
    dirs.push(home);
    const members = join(home, ".ais", "gateway-members");
    const registry = join(home, ".claude", "identities.json");
    const folder = join(home, ".claude", "identities", "m");
    await mkdir(join(members, "claude", "m"), { recursive: true });
    await mkdir(folder, { recursive: true });
    await writeFile(registry, JSON.stringify({ version: 1, identities: [{ name: "m", label: "m", configDir: folder }] }));
    await writeFile(join(members, "claude", "m", ".credentials.json"), HOST_GRANT);
    const saved = { reg: CLAUDE_CONFIG.identitiesJsonPath, dir: process.env.AIS_GATEWAY_MEMBERS_DIR, ms: process.env.AIS_GATEWAY_MEMBER_STORE, own: process.env.AIS_GATEWAY_OWNER };
    (CLAUDE_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = registry;
    process.env.AIS_GATEWAY_MEMBERS_DIR = members;
    process.env.AIS_GATEWAY_MEMBER_STORE = "1";
    process.env.AIS_GATEWAY_OWNER = "1";
    try {
      const mirror = new HomeMirror(asStore(new FakeStore()), { home, scratchHome: true });
      await mirror.pullAll();
      expect((await mirror.setAsideUnlistedLogins()).length).toBe(1);
      let refreshed = 0;
      const cache = new CredentialCache({ claudeRegistryPath: registry, refresh: (async () => void (refreshed += 1)) as never });
      const err = await cache.get("claude", "m").then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(GatewayCredentialError);
      expect(refreshed).toBe(0);
    } finally {
      (CLAUDE_CONFIG as { identitiesJsonPath: string }).identitiesJsonPath = saved.reg;
      for (const [k, v] of [["AIS_GATEWAY_MEMBERS_DIR", saved.dir], ["AIS_GATEWAY_MEMBER_STORE", saved.ms], ["AIS_GATEWAY_OWNER", saved.own]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("an empty database answers over HTTP", () => {
  test("a pinned app whose login has no row gets the provider-style 409 no_login, and the provider is never called", async () => {
    let upstream = 0;
    const deps = {
      creds: {
        get: async (provider: string, identity: string) => {
          throw new GatewayCredentialError("no-credential", provider as never, identity);
        },
        refreshAfter401: async () => {
          throw new Error("unused");
        },
      },
      fetch: (async () => {
        upstream += 1;
        return new Response("{}");
      }) as unknown as typeof fetch,
      log: () => {},
    } as unknown as GatewayDeps;
    const out = await forwardAccount({
      app: { name: "solo", owner: "o", namespace: "n", provider: "claude", style: "anthropic", target: { kind: "pin", identity: "m" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" },
      deps,
      state: newAccountState(),
      op: "forward",
      method: "GET",
      url: "https://provider.example.test/api/oauth/usage",
      search: "",
      headers: new Headers(),
      body: undefined,
      style: "anthropic",
      signal: new AbortController().signal,
    });
    expect(out.res.status).toBe(409);
    expect(JSON.stringify(await out.res.json())).toContain("credential unavailable (no-credential)");
    expect(upstream).toBe(0);
  });
});

describe("the gateway server needs the database", () => {
  test("startGateway rejects the old file mode (no credential store) whoever calls it", async () => {
    const err = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: "t".repeat(40) }, {}).then(() => undefined, (e: Error) => e.message);
    expect(err).toContain("credential store is required");
  });
});

describe("the explicit import (operator-triggered)", () => {
  test("writes through the database, keeps a backup row and answers with paths only", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    const lines: string[] = [];
    const r = await runStoreImport(store, new MemoryRefreshBackend(), { home, runId: "run-1", entries: [{ abs: join(home, LOGIN), account: "claude/alpha", kind: "login" }] }, { out: (l: string) => void lines.push(l) });
    expect(r.updated).toEqual([LOGIN]);
    expect(store.text(LOGIN)).toBe(HOST_GRANT);
    const backup = store.rows.get(`.ais/import-backups/run-1/${LOGIN}`);
    expect(backup?.kind).toBe("backup");
    expect(backup?.content.toString("utf8")).toBe(DB_GRANT);
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
    expect(lines).toMatchSnapshot();
  });

  test("a failed backup write aborts the replace and the path is not reported as backed up", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    const realPut = store.put.bind(store);
    store.put = async (path, content, opts) => {
      if (opts.kind === "backup") return { ok: false };
      return realPut(path, content, opts);
    };
    const r = await runStoreImport(store, undefined, { home, runId: "run-2", entries: [{ abs: join(home, LOGIN), account: "claude/alpha", kind: "login" }] }, { out: () => undefined });
    expect(r.updated).toEqual([]);
    expect(r.backedUp ?? []).toEqual([]);
    expect(r.skipped.map((s) => s.path)).toEqual([LOGIN]);
    expect(store.text(LOGIN)).toBe(DB_GRANT);
  });

  test("the backup row is written before the login row is replaced", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    await runStoreImport(store, undefined, { home, runId: "run-3", entries: [{ abs: join(home, LOGIN), account: "claude/alpha", kind: "login" }] }, { out: () => undefined });
    expect(store.puts).toEqual([`.ais/import-backups/run-3/${LOGIN}`, LOGIN]);
  });

  test("a dry run changes nothing", async () => {
    const home = await fakeHost();
    const store = new FakeStore();
    store.seed(LOGIN, DB_GRANT);
    await runStoreImport(store, undefined, { home, dryRun: true, entries: [{ abs: join(home, LOGIN), account: "claude/alpha", kind: "login" }] }, { out: () => undefined });
    expect(store.puts).toEqual([]);
    expect(store.text(LOGIN)).toBe(DB_GRANT);
  });
});
