import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindConsoleArchiveRegistry, resolveConsoleArchiveMode, rollupIncompleteProjectZone } from "../../src/server/historical-ingest.ts";
import {
  buildClaudeConfigDirRegistry,
  conflictedClaudeSessions,
  readClaudeConfigDirRegistry,
  resolveClaudeRegistry,
} from "../../src/gateway/historical-claude-registry.ts";
import { sessionFileMatchesIdentity, verifiedSessionFolder } from "../../src/gateway/historical-ingest.ts";
import { nativeSessionVerdict } from "../../src/gateway/historical-ingest-pg.ts";
import { recoverHistoricalProjects } from "../../src/gateway/project-recovery-pg.ts";
import type { HomeFileRow, HomeStoreClient } from "../../src/gateway/home-store.ts";
import type { Identity } from "../../src/identities/types.ts";

const root = (dir: string) => `/srv/fixture/.claude/identities/${dir}`;
const entry = (name: string, dir: string, extra: Partial<Identity> = {}): Identity =>
  ({ name, label: "Fixture", configDir: root(dir), ...extra }) as Identity;
const REL = "projects/-srv-repositories-acme-widget/abcd1234.jsonl";

function store(identities: Identity[] | "dup" | "bad" | undefined): Pick<HomeStoreClient, "list" | "get"> {
  const row = (path: string, content: string): HomeFileRow => ({ path, account: null, kind: "registry", sha256: "", version: 1, content: Buffer.from(content) });
  const rows = identities === undefined ? [] : identities === "bad" ? [row("fixture/.claude/identities.json", "{")]
    : [row("fixture/.claude/identities.json", JSON.stringify({ version: 1, identities: identities === "dup" ? [] : identities })),
       ...(identities === "dup" ? [row("other/.claude/identities.json", "{}")] : [])];
  return { list: async () => rows.map(({ content: _c, ...m }) => m), get: async (paths) => rows.filter((r) => paths.includes(r.path)) };
}

describe("native Claude registry map", () => {
  test("keeps a live entry whose directory name differs from its account", () => {
    const { registry } = buildClaudeConfigDirRegistry([entry("alpha", "folder-one")]);
    expect(registry.get(root("folder-one"))).toBe("alpha");
    expect(registry.get(root("alpha"))).toBeUndefined();
  });
  test("drops retired, pooled, relative, non-native and contested claims", () => {
    const { registry, excluded } = buildClaudeConfigDirRegistry([
      entry("retired-one", "d1", { retired: true }),
      entry("pool-one", "d2", { swapPool: {} as never }),
      { ...entry("rel", "d3"), configDir: "~/.claude/identities/d3" },
      { ...entry("elsewhere", "d4"), configDir: "/srv/fixture/profiles/d4" },
      entry("first", "d5"), entry("second", "d5"),
      entry("twin", "d6", { aliases: ["shared"] }), entry("twin-two", "d7", { aliases: ["shared"] }),
      entry("good", "d8"),
    ]);
    expect([...registry.keys()]).toEqual([root("d8")]);
    expect(excluded).toBe(7);
  });
  test("fingerprint changes with ownership and holds no path", () => {
    const a = buildClaudeConfigDirRegistry([entry("alpha", "d1")]);
    const b = buildClaudeConfigDirRegistry([entry("beta", "d1")]);
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("registry read and state", () => {
  test("reads the stored registry", async () => {
    expect((await readClaudeConfigDirRegistry(store([entry("alpha", "d1")]))).registry.get(root("d1"))).toBe("alpha");
  });
  test("missing, duplicate and invalid registries are unavailable, never empty", async () => {
    for (const bad of [undefined, "dup", "bad"] as const) {
      await expect(readClaudeConfigDirRegistry(store(bad))).rejects.toThrow();
      expect(await resolveClaudeRegistry({}, () => readClaudeConfigDirRegistry(store(bad)))).toEqual({ kind: "unavailable" });
    }
  });
  test("no loader means path-only evidence", async () => {
    expect(await resolveClaudeRegistry({})).toEqual({ kind: "none" });
  });
  test("recovery writes nothing when the registry is unavailable", async () => {
    const sql = (() => { throw new Error("database must not be used"); }) as unknown as SQL;
    const out = await recoverHistoricalProjects(sql, { claudeRegistry: async () => { throw new Error("down"); } });
    expect(out).toMatchObject({ skipped: true, behind: true, rowsRecovered: 0, rowsRevised: 0 });
  });
});

describe("console archive registry", () => {
  test("the console pool reads fresh registry evidence and keeps it separate from local mode", async () => {
    const sql = (() => { throw new Error("unexpected database operation"); }) as unknown as SQL;
    const local = (() => []) as unknown as SQL;
    let account = "alpha";
    const client = {
      ...store([entry(account, "d1")]),
      get: async (paths: string[]) => store([entry(account, "d1")]).get(paths),
      put: async () => { throw new Error("registry must be read only"); },
      close: async () => {},
    };
    expect(await bindConsoleArchiveRegistry(sql, { store: client })).toBe(true);
    expect(await bindConsoleArchiveRegistry(local, { enabled: false })).toBe(false);
    for (const owner of ["alpha", "beta"]) {
      account = owner;
      const state = await resolveClaudeRegistry(sql);
      expect(state.kind === "available" && state.registry.get(root("d1"))).toBe(owner);
    }
    expect(await resolveClaudeRegistry(local)).toEqual({ kind: "none" });
  });

  test("an unavailable HA store blocks recovery and the incomplete zone refresh", async () => {
    const sql = ((query: TemplateStringsArray) => {
      if (!query.join("").includes("WHERE NOT complete")) throw new Error("unexpected write or cursor advance");
      return [{ zone: "UTC" }];
    }) as unknown as SQL;
    expect(await bindConsoleArchiveRegistry(sql, { storeSettings: () => { throw new Error("offline"); } })).toBe(true);
    expect(await recoverHistoricalProjects(sql)).toMatchObject({ skipped: true, behind: true });
    expect(await rollupIncompleteProjectZone(sql)).toEqual({ zone: "UTC", skipped: true, behind: true, chunks: 0 });
  });

  describe("first non-HA settings read", () => {
    const names = ["AIS_GATEWAY_ADMIN_URL", "AIS_GATEWAY_ADMIN_TOKEN", "AIS_GATEWAY_STORE_KEY", "AIS_GATEWAY_STORE_KEY_FILE", "AIS_GATEWAY_STORE_DATABASE_URL", "AIS_GATEWAY_STORE_DIRECT"];
    const saved = new Map<string, string | undefined>();
    let dir = "";
    beforeEach(async () => {
      for (const n of names) { saved.set(n, process.env[n]); delete process.env[n]; }
      dir = await mkdtemp(join(tmpdir(), "ais-console-mode-"));
    });
    afterEach(async () => {
      for (const [n, v] of saved) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
      await rm(dir, { recursive: true, force: true });
    });

    test("a transient read error fails closed, then a retry restores standalone mode and the gateway mode", async () => {
      const sql = (() => { throw new Error("unexpected database operation"); }) as unknown as SQL;
      // A directory in place of the settings file stands for a read error that is not "missing" (EISDIR, like EACCES or EIO).
      const unreadable = join(dir, "unreadable");
      await mkdir(unreadable);
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: unreadable })).toBe("unknown");
      expect(await bindConsoleArchiveRegistry(sql, { secretsPath: unreadable })).toBe(false);
      // Never path-only evidence: the native Claude registry is unavailable until a read succeeds.
      expect(await resolveClaudeRegistry(sql)).toEqual({ kind: "unavailable" });

      // The retry sees a console with no settings at all: true standalone mode, path-only evidence again.
      const missing = join(dir, "missing");
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: missing })).toBe("standalone");
      expect(await resolveClaudeRegistry(sql)).toEqual({ kind: "none" });

      // The retry sees full settings: gateway mode, registry read from the store (never read in this test).
      const settings = join(dir, "settings");
      await writeFile(settings, [
        "AIS_GATEWAY_ADMIN_URL=https://gateway.example.test",
        "AIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE-admin-token",
        `AIS_GATEWAY_STORE_KEY=${Buffer.alloc(32, 7).toString("base64")}`,
      ].join("\n"));
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: settings })).toBe("gateway");
      expect((await resolveClaudeRegistry(sql)).kind).not.toBe("none");
    });

    test("complete environment settings survive an unreadable file, incomplete settings still defer", async () => {
      const sql = (() => { throw new Error("unexpected database operation"); }) as unknown as SQL;
      process.env.AIS_GATEWAY_ADMIN_URL = "https://gateway.example.test";
      process.env.AIS_GATEWAY_ADMIN_TOKEN = "SYNTHETIC_FIXTURE-admin-token";
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: dir })).toBe("unknown");
      process.env.AIS_GATEWAY_STORE_KEY = Buffer.alloc(32, 7).toString("base64");
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: dir })).toBe("gateway");
    });

    test("a half-written key fails closed and a read error never counts as standalone", async () => {
      const sql = (() => { throw new Error("unexpected database operation"); }) as unknown as SQL;
      const broken = join(dir, "broken");
      await writeFile(broken, ["AIS_GATEWAY_ADMIN_URL=https://gateway.example.test", "AIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE-admin-token", "AIS_GATEWAY_STORE_KEY=SYNTHETIC_FIXTURE-short"].join("\n"));
      expect(await resolveConsoleArchiveMode(sql, { secretsPath: broken })).toBe("unknown");
      expect(await resolveClaudeRegistry(sql)).toEqual({ kind: "unavailable" });
    });
  });
});

describe("conflicts and exact corroboration", () => {
  const reg = new Map([[root("d1"), "alpha"]]);
  const place = { kind: "claude", root: root("d1"), relPath: REL };
  test("present ownership does not settle stored conflicting history", () => {
    const conflicted = conflictedClaudeSessions(
      [{ session: "abcd1234", identity: "beta" }],
      [{ session: "abcd1234", place: { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null } }],
      reg,
    );
    expect(conflicted.has("abcd1234")).toBe(true);
  });
  test("a session with one account is not conflicted", () => {
    expect(conflictedClaudeSessions([{ session: "s1", identity: "alpha" }],
      [{ session: "s1", place: { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null } }], reg).size).toBe(0);
  });
  test("a pool claim on the same session conflicts", () => {
    expect(conflictedClaudeSessions([], [
      { session: "s1", place: { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null } },
      { session: "s1", place: { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: "pool-x" } },
    ], reg).has("s1")).toBe(true);
  });
  test("a different directory with the same basename gets no proof", () => {
    const other = { kind: "claude", root: "/srv/other/.claude/identities/d1", relPath: REL };
    expect(sessionFileMatchesIdentity(other, "alpha", reg)).toBe(false);
    expect(verifiedSessionFolder(other, "alpha", "abcd1234", false, reg)).toBe("_");
  });
  test("native folder evidence needs the same owner and direct session at every root boundary", () => {
    const key = "-srv-repositories-acme-widget";
    const dir = root("d1");
    for (const prefix of ["", "/projects", "/projects/" + key]) {
      const folder = (tail: string, session: string, registry?: Map<string, string>) =>
        verifiedSessionFolder({
          kind: "claude", identity: "alpha", root: dir + prefix,
          relPath: ("/projects/" + key + "/" + tail).slice(prefix.length + 1),
        }, "alpha", session, false, registry);
      expect(folder("abcd1234.jsonl", "abcd1234")).toBe("_");
      expect(folder("abcd1234.jsonl", "abcd1234", reg)).toBe(key);
      expect(folder("abcd1234/subagents/agent-x.jsonl", "abcd1234/x", reg)).toBe(key);
      expect(folder("abcd1234/subagents/nested/agent-x.jsonl", "abcd1234/x", reg)).toBe("_");
    }
  });
  test("exact native session and registry account give the folder", () => {
    expect(verifiedSessionFolder({ ...place }, "alpha", "abcd1234", false, reg)).toBe("-srv-repositories-acme-widget");
    expect(verifiedSessionFolder({ ...place }, "alpha", "other-session", false, reg)).toBe("_");
  });
});

describe("native session import guard", () => {
  const reg = new Map([[root("d1"), "alpha"], [root("d2"), "d2"]]);
  const available = { kind: "available", registry: reg, fingerprint: "f" } as const;
  const file = (over: Record<string, unknown> = {}) => ({
    id: "1", kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null, session_ref: "abcd1234",
    generation: 1, committed_bytes: 1, cwd: "/srv/repositories/acme/widget", project: null, started_at: null, checkpoint_identity: null, ...over,
  }) as never;
  test("a custom directory needs the exact registered project path and session, even with an explicit cwd", () => {
    expect(nativeSessionVerdict(file(), available, new Set())).toBe("ok");
    for (const change of [
      { rel_path: "abcd1234.jsonl" }, { rel_path: "projects/unknown/abcd1234.jsonl" },
      { rel_path: REL.replace("abcd1234", "wrong") }, { rel_path: REL.replace("abcd1234", "../abcd1234") },
      { root: root("d1") + "/sessions" }, { pool: "other" }, { identity: "other" },
      { checkpoint_identity: "d1" },
    ]) expect(nativeSessionVerdict(file(change), available, new Set())).toBe("block");
    expect(nativeSessionVerdict(file(), available, new Set(["abcd1234"]))).toBe("block");
  });
  test("a native project root still requires the registry and the exact session", () => {
    const key = "-srv-repositories-acme-widget";
    const projectRoot = root("d1") + "/projects/" + key;
    const split = { root: projectRoot, rel_path: "abcd1234.jsonl" };
    expect(nativeSessionVerdict(file(split), { kind: "unavailable" }, new Set())).toBe("defer");
    expect(nativeSessionVerdict(file(split), available, new Set())).toBe("ok");
    for (const change of [{ checkpoint_identity: "other" }, { identity: "other" }, { session_ref: "wrong" },
      { rel_path: "nested/abcd1234.jsonl" }, { root: projectRoot + "/extra" }, { root: root("d1") + "/projects/unknown" }]) {
      expect(nativeSessionVerdict(file({ ...split, ...change }), available, new Set())).toBe("block");
    }
    const place = { kind: "claude", root: projectRoot, relPath: split.rel_path };
    expect(verifiedSessionFolder(place, "alpha", "abcd1234", false, reg)).toBe(key);
    expect(verifiedSessionFolder({ ...place, identity: "alpha" }, "alpha", "abcd1234")).toBe("_");
    expect(verifiedSessionFolder(place, "alpha", "wrong", false, reg)).toBe("_");
    expect(verifiedSessionFolder({ ...place, relPath: "abcd1234/subagents/agent-x.jsonl" }, "alpha", "abcd1234/x", false, reg)).toBe(key);
    expect(verifiedSessionFolder({ ...place, relPath: "abcd1234/subagents/nested/agent-x.jsonl" }, "alpha", "abcd1234/x", false, reg)).toBe("_");
  });
  test("a matching registry account passes", () => {
    expect(nativeSessionVerdict(file({ root: root("d2") }), available, new Set())).toBe("ok");
  });
  test("unavailable registry defers, none keeps local mode", () => {
    expect(nativeSessionVerdict(file({ root: root("d2") }), { kind: "unavailable" }, new Set())).toBe("defer");
    expect(nativeSessionVerdict(file(), { kind: "none" }, new Set())).toBe("ok");
  });
  test("conflicting stored history blocks even a registry hit", () => {
    expect(nativeSessionVerdict(file({ root: root("d2") }), available, new Set(["abcd1234"]))).toBe("block");
  });
  test("an unmapped native directory is blocked", () => {
    expect(nativeSessionVerdict(file({ root: root("zz"), identity: "alpha" }), available, new Set())).toBe("block");
    expect(nativeSessionVerdict(file({ root: root("zz") }), available, new Set())).toBe("block");
  });
  test("an earlier import keeps its checkpoint key and still needs the registry to agree", () => {
    expect(nativeSessionVerdict(file({ checkpoint_identity: "alpha" }), available, new Set())).toBe("ok");
    expect(nativeSessionVerdict(file({ checkpoint_identity: "other", identity: "alpha" }), available, new Set())).toBe("block");
    expect(nativeSessionVerdict(file({ checkpoint_identity: "other" }), available, new Set())).toBe("block");
  });
  test("a non-native root is untouched", () => {
    expect(nativeSessionVerdict(file({ root: "/srv/fixture/claude/alpha/projects" }), available, new Set())).toBe("ok");
  });
});

describe("conflict voices", () => {
  const reg = new Map([[root("d1"), "alpha"]]);
  test("an explicit stored identity cannot be masked by the registry account", () => {
    const hit = conflictedClaudeSessions([], [
      { session: "s", place: { kind: "claude", identity: "beta", root: root("d1"), rel_path: REL, pool: null } },
    ], reg);
    expect(hit.has("s")).toBe(true);
  });
  test("a registry hit cannot mask a conflicting account in a copy path", () => {
    const place = { kind: "claude", identity: null, root: root("d1"), rel_path: "claude/beta/" + REL, pool: null };
    expect(conflictedClaudeSessions([], [{ session: "s", place }], reg).has("s")).toBe(true);
  });
  test("a generic storage directory does not contradict verified ownership", () => {
    const place = { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null };
    expect(conflictedClaudeSessions([], [
      { session: "s", place },
      { session: "s", place: { ...place, root: "/srv/fixture/archive" } },
    ], reg).has("s")).toBe(false);
  });
  test("a previous import checkpoint can contradict the current registry", () => {
    const place = { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null, checkpoint_identity: "beta" };
    expect(conflictedClaudeSessions([], [{ session: "s", place }], reg).has("s")).toBe(true);
  });
  test("a previous generation naming another account conflicts", () => {
    const hit = conflictedClaudeSessions([], [
      { session: "s", place: { kind: "claude", identity: null, root: root("d1"), rel_path: REL, pool: null } },
      { session: "s", place: { kind: "claude", identity: null, root: "/srv/fixture/claude/beta/projects", rel_path: REL, pool: null } },
    ], reg);
    expect(hit.has("s")).toBe(true);
  });
});
