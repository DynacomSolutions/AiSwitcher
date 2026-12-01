import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserHeaders, maskHeaders, readTrimmed } from "../../src/browser/headers.ts";

const TOKEN = "aisg_SYNTHETIC_FIXTURE_tok_abc";
const id = (name: string, extra: object = {}) => ({ name, label: name, configDir: `/ids/${name}`, ...extra });
const file: any = {
  version: 1,
  identities: [id("alpha"), id("beta", { retired: true }), id("team-pool", { configDir: "/ids/pool", swapPool: { accounts: ["alpha"], active: "alpha" } })],
};
const real = (p: string): string => {
  if (p.endsWith("/projects") || p.endsWith("/sessions")) throw new Error("ENOENT");
  return p;
};
const base = {
  cwd: "/w/proj",
  loadFile: async () => file,
  real,
  t3Gateway: "/t3/gateway",
  readToken: async (dir: string) => (dir === "/ids/alpha" ? TOKEN : undefined),
  poolAuth: async () => ({ identity: "alpha", token: TOKEN }),
  label: async () => "Fix the login page",
};

test("claude identity: bearer token, encoded label, never a session id, no pool", async () => {
  const h = await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/ids/alpha", CLAUDE_CODE_SESSION_ID: "0b3b1a52-3c1e-4f7e-9d54-3a0f6d2a9c11" } });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(h["X-AIS-Session-Id"]).toBeUndefined();
  expect(decodeURIComponent(h["X-AIS-Session-Label"]!)).toBe("Fix the login page");
  expect(h["X-AIS-Pool"]).toBeUndefined();
});

test("pool folder: active member token and pool header", async () => {
  const h = await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/ids/pool" } });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(h["X-AIS-Pool"]).toBe("team-pool");
  expect(h["X-AIS-Session-Id"]).toBeUndefined();
});

test("T3 gateway folder maps by name", async () => {
  const h = await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/t3/gateway/t3-claude-alpha" } });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
});

test("codex: --tool and --config-dir, no session id header", async () => {
  const h = await browserHeaders({ ...base, env: { CLAUDE_CODE_SESSION_ID: "x" }, tool: "codex", configDir: "/ids/alpha" });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(h["X-AIS-Session-Id"]).toBeUndefined();
});

test("prints nothing for no identity, retired identity, no token, pool error, no folder", async () => {
  expect(await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/elsewhere" } })).toEqual({});
  expect(await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/ids/beta" } })).toEqual({});
  expect(await browserHeaders({ ...base, readToken: async () => undefined, env: { CLAUDE_CONFIG_DIR: "/ids/alpha" } })).toEqual({});
  expect(await browserHeaders({ ...base, poolAuth: async () => ({ error: "no token" }), env: { CLAUDE_CONFIG_DIR: "/ids/pool" } })).toEqual({});
  expect(await browserHeaders({ ...base, env: {} })).toEqual({});
  expect(await browserHeaders({ ...base, loadFile: async () => { throw new Error("x"); }, env: { CLAUDE_CONFIG_DIR: "/ids/alpha" } })).toEqual({});
});

test("--tool=claude never reads CODEX_HOME", async () => {
  expect(await browserHeaders({ ...base, tool: "claude", env: { CODEX_HOME: "/ids/alpha" } })).toEqual({});
});

test("agent pod: no registry match, token from AIS_BROWSER_AGENT_TOKEN_FILE, no pool header", async () => {
  const readTokenPath = async (p: string) => (p === "/run/ais-browser/token" ? TOKEN : undefined);
  const env = { CLAUDE_CONFIG_DIR: "/home/user/.claude/identities/swap", AIS_BROWSER_AGENT_TOKEN_FILE: "/run/ais-browser/token" };
  const h = await browserHeaders({ ...base, readTokenPath, env });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(h["X-AIS-Pool"]).toBeUndefined();
  expect(h["X-AIS-Session-Id"]).toBeUndefined();
  // A pod has no registry file at all: loading it fails, the token file still applies.
  const noRegistry = await browserHeaders({ ...base, readTokenPath, loadFile: async () => { throw Object.assign(new Error("no such file"), { code: "ENOENT" }); }, env });
  expect(noRegistry.Authorization).toBe(`Bearer ${TOKEN}`);
  // Missing or empty token file: nothing.
  expect(await browserHeaders({ ...base, readTokenPath: async () => undefined, env })).toEqual({});
});

test("pod token file never overrides the registry", async () => {
  const readTokenPath = async () => "aisg_SYNTHETIC_FIXTURE_other";
  const file = "/run/ais-browser/token";
  // A registered identity without a token stays without headers.
  expect(await browserHeaders({ ...base, readToken: async () => undefined, readTokenPath, env: { CLAUDE_CONFIG_DIR: "/ids/alpha", AIS_BROWSER_AGENT_TOKEN_FILE: file } })).toEqual({});
  // A registered identity with a token uses its own token.
  const own = await browserHeaders({ ...base, readTokenPath, env: { CLAUDE_CONFIG_DIR: "/ids/alpha", AIS_BROWSER_AGENT_TOKEN_FILE: file } });
  expect(own.Authorization).toBe(`Bearer ${TOKEN}`);
});

test("a registry error other than a missing file never falls back to the pod token file", async () => {
  const readTokenPath = async () => TOKEN;
  const env = { CLAUDE_CONFIG_DIR: "/home/user/.claude/identities/swap", AIS_BROWSER_AGENT_TOKEN_FILE: "/run/ais-browser/token" };
  const errors = [
    Object.assign(new Error("denied"), { code: "EACCES" }),
    Object.assign(new Error("is a directory"), { code: "EISDIR" }),
    new SyntaxError("Unexpected token in JSON"),
    new Error("ENOENT in the message only"),
  ];
  for (const e of errors) {
    expect(await browserHeaders({ ...base, readTokenPath, loadFile: async () => { throw e; }, env })).toEqual({});
  }
  // A registry that loads but holds no entry for the folder (the normal pod case) still falls back.
  expect((await browserHeaders({ ...base, readTokenPath, loadFile: async () => ({ version: 1, identities: [] }) as any, env })).Authorization).toBe(`Bearer ${TOKEN}`);
});

test("token file reader: trims whitespace, refuses empty, missing and directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ais-token-file-"));
  try {
    const put = (name: string, text: string) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      return path;
    };
    expect(await readTrimmed(put("plain", TOKEN))).toBe(TOKEN);
    expect(await readTrimmed(put("padded", `  \n\t${TOKEN}\r\n\n`))).toBe(TOKEN);
    expect(await readTrimmed(put("empty", ""))).toBeUndefined();
    expect(await readTrimmed(put("blank", " \n\t\r\n "))).toBeUndefined();
    expect(await readTrimmed(join(dir, "missing"))).toBeUndefined();
    mkdirSync(join(dir, "folder"));
    expect(await readTrimmed(join(dir, "folder"))).toBeUndefined();
    // End to end with the default reader: the padded file gives the header, the directory gives none.
    const env = (f: string) => ({ CLAUDE_CONFIG_DIR: "/home/user/.claude/identities/swap", AIS_BROWSER_AGENT_TOKEN_FILE: f });
    const noRegistry = { ...base, loadFile: async () => ({ version: 1, identities: [] }) as any };
    expect((await browserHeaders({ ...noRegistry, env: env(join(dir, "padded")) })).Authorization).toBe(`Bearer ${TOKEN}`);
    for (const f of ["empty", "blank", "missing", "folder"]) expect(await browserHeaders({ ...noRegistry, env: env(join(dir, f)) })).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("maskHeaders: bearer token cut to 4 characters, other headers readable", async () => {
  const h = await browserHeaders({ ...base, env: { CLAUDE_CONFIG_DIR: "/ids/pool", T3CODE_THREAD_ID: "thread-abc" } });
  const m = maskHeaders(h);
  expect(m.Authorization).toBe("Bearer aisg\u2026");
  expect(JSON.stringify(m)).not.toContain(TOKEN);
  expect(m["X-AIS-Chat-Id"]).toBe("thread-abc");
  expect(m["X-AIS-Pool"]).toBe("team-pool");
  expect(m["X-AIS-Session-Label"]).toBe(h["X-AIS-Session-Label"]);
  expect(maskHeaders({ Cookie: "sessionsecret" }).Cookie).toBe("sess\u2026");
});

test("ais browser headers: plain masks, --tool and --reveal print the token", async () => {
  const { runBrowserCommand } = await import("../../src/cli/browser/dispatch.ts");
  const dir = mkdtempSync(join(tmpdir(), "ais-hdr-"));
  const tokenFile = join(dir, "tok");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const saved = { ...process.env };
  process.env.CLAUDE_CONFIG_DIR = join(dir, "no-such-identity");
  process.env.AIS_BROWSER_AGENT_TOKEN_FILE = tokenFile;
  process.env.T3CODE_THREAD_ID = "thread-xyz";
  try {
    const run = async (flags: Record<string, string | true>) => {
      const lines: string[] = [];
      await runBrowserCommand(["headers"], { ...flags }, { out: (l: string) => lines.push(l) });
      return lines.join("\n");
    };
    const masked = await run({});
    expect(masked).not.toContain(TOKEN);
    expect(masked).toContain("Bearer aisg");
    expect(masked).toContain("thread-xyz");
    expect(JSON.parse(await run({ reveal: true })).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(await run({ tool: "claude" })).Authorization).toBe(`Bearer ${TOKEN}`);
  } finally {
    for (const k of ["CLAUDE_CONFIG_DIR", "AIS_BROWSER_AGENT_TOKEN_FILE", "T3CODE_THREAD_ID"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every provider: the helper reads the registry of its own tool and nothing else.
const PROVIDER_ENV: Array<[tool: any, envVar: string]> = [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"], ["kimi", "KIMI_CODE_HOME"], ["grok", "GROK_HOME"], ["opencode", "OPENCODE_CONFIG_DIR"], ["zai", "CRUSH_GLOBAL_CONFIG"]];

for (const [tool, envVar] of PROVIDER_ENV) {
  test(`${tool}: a registered identity with a token gives a Bearer, without one gives {}`, async () => {
    const loaded: string[] = [];
    const loadFile = async (t: string) => (loaded.push(t), file);
    const h = await browserHeaders({ ...base, loadFile, env: { [envVar]: "/ids/alpha" } });
    expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(loaded).toEqual([tool]);
    expect(await browserHeaders({ ...base, loadFile, readToken: async () => undefined, env: { [envVar]: "/ids/alpha" } })).toEqual({});
  });
}

test("a Kimi folder never reads a Claude token", async () => {
  const claudeFile: any = { version: 1, identities: [id("alpha")] };
  const kimiFile: any = { version: 1, identities: [id("alpha", { configDir: "/kimi/alpha" })] };
  const loaded: string[] = [];
  const loadFile = async (t: string) => (loaded.push(t), t === "claude" ? claudeFile : kimiFile);
  // The Kimi helper loads only the Kimi registry, and reads the token of the Kimi identity folder.
  const reads: string[] = [];
  const readToken = async (dir: string) => (reads.push(dir), dir === "/ids/alpha" ? TOKEN : undefined);
  expect(await browserHeaders({ ...base, loadFile, readToken, tool: "kimi", env: { KIMI_CODE_HOME: "/ids/alpha" } })).toEqual({});
  expect(loaded).toEqual(["kimi"]);
  const own = await browserHeaders({ ...base, loadFile, readToken: async (d) => (d === "/kimi/alpha" ? "aisg_SYNTHETIC_FIXTURE_kimi" : undefined), tool: "kimi", env: { KIMI_CODE_HOME: "/kimi/alpha" } });
  expect(own.Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_kimi");
  expect(loaded.every((t) => t === "kimi")).toBe(true);
  // A T3 Kimi folder asked as a Claude helper is refused before any registry or pod file is read.
  const loadedClaude: string[] = [];
  expect(await browserHeaders({ ...base, loadFile: async (t) => (loadedClaude.push(t), claudeFile), tool: "claude", env: { AIS_BROWSER_AGENT_TOKEN_FILE: "/run/t" }, configDir: "/t3/gateway/t3-kimi-alpha-acp", readTokenPath: async () => TOKEN })).toEqual({});
  expect(loadedClaude).toEqual([]);
});

test("a T3 folder maps by its provider: t3-<provider>-<x>[-acp]", async () => {
  const f: any = { version: 1, identities: [id("alpha", { configDir: "/kimi/alpha" })] };
  const tokenOf = async (d: string) => (d === "/kimi/alpha" ? "aisg_SYNTHETIC_FIXTURE_kimi" : undefined);
  const h = await browserHeaders({ ...base, loadFile: async () => f, readToken: tokenOf, tool: "kimi", configDir: "/t3/gateway/t3-kimi-alpha-acp", env: {} });
  expect(h.Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_kimi");
  const z = await browserHeaders({ ...base, loadFile: async () => f, readToken: tokenOf, tool: "zai", configDir: "/t3/gateway/t3-zai-alpha-acp", env: {} });
  expect(z.Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_kimi");
  // A grok-twin or codex folder asked as Kimi is refused.
  for (const d of ["/t3/gateway/t3-codex-alpha", "/t3/gateway/t3-grok-alpha", "/t3/gateway/t3-zai-alpha-acp"]) {
    expect(await browserHeaders({ ...base, loadFile: async () => f, readToken: tokenOf, tool: "kimi", configDir: d, env: {} })).toEqual({});
  }
});

test("gemini has no registry: the pod token file gives the header, nothing else does", async () => {
  const readTokenPath = async (p: string) => (p === "/run/ais-browser/token" ? TOKEN : undefined);
  const env = { AIS_BROWSER_AGENT_TOKEN_FILE: "/run/ais-browser/token" };
  const loaded: string[] = [];
  const h = await browserHeaders({ ...base, loadFile: undefined, readTokenPath, tool: "gemini", configDir: "/t3/gateway/t3-gemini-alpha-acp", env });
  expect(h.Authorization).toBe(`Bearer ${TOKEN}`);
  expect(loaded).toEqual([]);
  expect(await browserHeaders({ ...base, loadFile: undefined, readTokenPath, tool: "gemini", configDir: "/t3/gateway/t3-gemini-alpha-acp", env: {} })).toEqual({});
});

test("a pod Kimi session uses the pod token file of its own identity, with a Kimi label", async () => {
  const readTokenPath = async () => "aisg_SYNTHETIC_FIXTURE_kimi";
  const h = await browserHeaders({ ...base, label: undefined, loadFile: async () => { throw Object.assign(new Error("none"), { code: "ENOENT" }); }, readTokenPath, tool: "kimi", cwd: "/w/proj", env: { KIMI_CODE_HOME: "/ids/kimi-x", AIS_BROWSER_AGENT_TOKEN_FILE: "/run/t" } });
  expect(h.Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_kimi");
  expect(decodeURIComponent(h["X-AIS-Session-Label"]!)).toStartWith("Kimi in proj");
});

test("pod: a missing AIS_BROWSER_AGENT_TOKEN_FILE falls back to the per-provider pod file, the existing file wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ais-pod-files-"));
  try {
    const noRegistry = { ...base, loadFile: async () => ({ version: 1, identities: [] }) as any };
    const POD = "aisg_SYNTHETIC_FIXTURE_pod_file";
    const env = (f: string, cfg = "/home/user/.claude/identities/swap") => ({ CLAUDE_CONFIG_DIR: cfg, AIS_BROWSER_AGENT_TOKEN_FILE: f });
    const notes: string[] = [];
    const note = (l: string) => notes.push(l);
    // Neither file present: the existing result.
    expect(await browserHeaders({ ...noRegistry, note, env: env(join(dir, "token")) })).toEqual({});
    expect(notes).toEqual([]);
    // The variable's file is missing and the per-provider file exists: Authorization, one note with the path only.
    writeFileSync(join(dir, "claude-swap"), `${POD}\n`);
    const h = await browserHeaders({ ...noRegistry, note, env: env(join(dir, "token")) });
    expect(h.Authorization).toBe(`Bearer ${POD}`);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(join(dir, "claude-swap"));
    expect(notes[0]).not.toContain(POD);
    // A T3 gateway folder maps to the identity inside its name.
    writeFileSync(join(dir, "claude-alpha"), "aisg_SYNTHETIC_FIXTURE_alpha");
    expect((await browserHeaders({ ...noRegistry, note, env: env(join(dir, "token"), "/t3/gateway/t3-claude-alpha") })).Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_alpha");
    // The provider is the tool's own: a Codex helper never reads the Claude file.
    expect(await browserHeaders({ ...noRegistry, note, tool: "codex", configDir: "/home/user/.codex/identities/swap", env: { AIS_BROWSER_AGENT_TOKEN_FILE: join(dir, "token") } })).toEqual({});
    // The variable's file exists: it wins, with no note.
    writeFileSync(join(dir, "token"), "aisg_SYNTHETIC_FIXTURE_env_file");
    notes.length = 0;
    expect((await browserHeaders({ ...noRegistry, note, env: env(join(dir, "token")) })).Authorization).toBe("Bearer aisg_SYNTHETIC_FIXTURE_env_file");
    expect(notes).toEqual([]);
    // The variable's file exists but is empty: no fallback, the existing result.
    writeFileSync(join(dir, "token"), "");
    expect(await browserHeaders({ ...noRegistry, note, env: env(join(dir, "token")) })).toEqual({});
    // The variable names a directory (EISDIR, not ENOENT): no fallback.
    mkdirSync(join(dir, "folder"));
    expect(await browserHeaders({ ...noRegistry, note, env: env(join(dir, "folder")) })).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
