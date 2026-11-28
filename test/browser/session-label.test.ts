import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchSessionLabel, agentProjectDir, agentSessionId, cleanLabel, fallbackLabel, isPluginPath, labelSessionId, sessionName } from "../../src/browser/session-label.ts";
import { contextFromEnv } from "../../src/browser/mcp-shim.ts";
import { t3ThreadTitle } from "../../src/browser/t3-thread-title.ts";

const startCwd = process.cwd();
let root: string;
let plugin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ais-label-"));
  plugin = join(root, "skills-shared");
  mkdirSync(plugin);
  // The MCP server of a plugin starts in the plugin folder.
  process.chdir(plugin);
});
afterEach(() => {
  process.chdir(startCwd);
  rmSync(root, { recursive: true });
});

const A = "1a2b3c4d-1111-4222-8333-444455556666";
const B = "9f8e7d6c-1111-4222-8333-444455556666";
const env = (extra: Record<string, string>) => ({ ...extra }) as NodeJS.ProcessEnv;

test("two sessions in different projects get different labels, neither names the plugin folder", () => {
  const a = contextFromEnv(env({ CLAUDE_CODE_SESSION_ID: A, CLAUDE_PROJECT_DIR: "/work/AiSwitcher" }), {}).session.label;
  const b = contextFromEnv(env({ CLAUDE_CODE_SESSION_ID: B, CLAUDE_PROJECT_DIR: "/work/Cloudwarden" }), {}).session.label;
  expect(a).toBe("Claude in AiSwitcher (1a2b3c)");
  expect(b).toBe("Claude in Cloudwarden (9f8e7d)");
  expect(a).not.toContain("skills-shared");
  expect(b).not.toContain("skills-shared");
});

test("two sessions in the same project differ by session id", () => {
  const a = contextFromEnv(env({ CLAUDE_CODE_SESSION_ID: A, CLAUDE_PROJECT_DIR: "/work/AiSwitcher" }), {}).session.label;
  const b = contextFromEnv(env({ CLAUDE_CODE_SESSION_ID: B, CLAUDE_PROJECT_DIR: "/work/AiSwitcher" }), {}).session.label;
  expect(a).not.toBe(b);
});

test("a plugin cwd is never the project folder", () => {
  expect(isPluginPath("/home/user/.claude/plugins/cache/x/skills-shared/1.0")).toBe(true);
  expect(isPluginPath("/opt/p/sub", { CLAUDE_PLUGIN_ROOT: "/opt/p" })).toBe(true);
  expect(isPluginPath("/work/AiSwitcher")).toBe(false);
  expect(isPluginPath("/home/user/.ais/skills-shared/mcp")).toBe(true);
  // A bare folder name counts only for the process's own cwd.
  expect(isPluginPath("/work/skills-shared", {}, false)).toBe(false);
  expect(isPluginPath("/work/skills-shared", {}, true)).toBe(true);
  // With no safe folder the label has no folder part.
  expect(fallbackLabel("claude", undefined, A, {})).not.toContain("skills-shared");
  expect(agentProjectDir({}, plugin, 0)).toBeUndefined();
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/home/user/.claude/plugins/cache/x" }, plugin, 0)).toBeUndefined();
});

test("the project folder comes from the parent process when CLAUDE_PROJECT_DIR is unset", () => {
  const procs: Record<number, { cwd: string; ppid: number }> = {
    10: { cwd: "/home/user/.ais/skills-shared", ppid: 20 },
    20: { cwd: "/work/Playarr", ppid: 1 },
  };
  expect(agentProjectDir({}, plugin, 10, (pid) => procs[pid])).toBe("/work/Playarr");
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/work/Env" }, plugin, 10, (pid) => procs[pid])).toBe("/work/Env");
  expect(agentProjectDir({}, plugin, 99, () => undefined)).toBeUndefined();
  // CLAUDE_PROJECT_DIR is trusted by name: a repo that is itself named skills-shared keeps its label.
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/work/skills-shared" }, plugin, 0)).toBe("/work/skills-shared");
});

test("the agent session id comes from an ancestor command line", () => {
  const procs: Record<number, { id?: string; name?: string; ppid?: number }> = { 10: { name: "bun", ppid: 20 }, 20: { id: A, ppid: 1 } };
  expect(agentSessionId(10, (pid) => procs[pid] ?? {})).toBe(A);
  expect(agentSessionId(10, () => ({}))).toBeUndefined();
});

test("a pod T3 title from T3CODE_THREAD_TITLE wins over every fallback", () => {
  const e = env({ T3CODE_THREAD_ID: "thread:x", T3CODE_THREAD_TITLE: "  Fix the\n label ", AIS_SESSION_NAME: "Launcher", CLAUDE_CODE_SESSION_ID: A, CLAUDE_PROJECT_DIR: "/work/AiSwitcher", T3CODE_HOME: join(root, "none") });
  expect(t3ThreadTitle(e)).toBe("Fix the label");
  expect(sessionName(e, "claude")).toBe("Fix the label");
  expect(contextFromEnv(e, {}).session.label).toBe("Fix the label");
});

test("the launch label uses the pod title, else the agent folder with the id", async () => {
  const e = env({ T3CODE_THREAD_ID: "thread:x", T3CODE_HOME: join(root, "none"), CLAUDE_PROJECT_DIR: "/work/AiSwitcher", CLAUDE_CODE_SESSION_ID: A });
  expect(await launchSessionLabel(e, "claude", undefined)).toBe("Claude in AiSwitcher (1a2b3c)");
  expect(await launchSessionLabel({ ...e, T3CODE_THREAD_TITLE: "Pod title" }, "claude", undefined)).toBe("Pod title");
  expect(await launchSessionLabel(e, "claude", undefined, () => "Transcript title")).toBe("Transcript title");
});

test("a real project checkout named skills-shared is kept as the agent folder", () => {
  const info = () => ({ cwd: "/work/skills-shared", ppid: 1 });
  expect(agentProjectDir({}, plugin, 10, info)).toBe("/work/skills-shared");
  expect(fallbackLabel("claude", "/work/skills-shared", A, {})).toBe("Claude in skills-shared (1a2b3c)");
});

test("a wrapper in an installed plugin folder is skipped on the walk", () => {
  const procs: Record<number, { cwd: string; ppid: number }> = {
    10: { cwd: "/home/user/.claude/plugins/cache/x/1.0", ppid: 20 },
    20: { cwd: "/work/Playarr", ppid: 1 },
  };
  expect(agentProjectDir({}, plugin, 10, (pid) => procs[pid])).toBe("/work/Playarr");
});

test("an unreadable cwd of an ancestor does not stop the walk", () => {
  const procs: Record<number, { cwd: string; ppid: number }> = { 10: { cwd: "", ppid: 20 }, 20: { cwd: "/work/Playarr", ppid: 1 } };
  expect(agentProjectDir({}, plugin, 10, (pid) => procs[pid])).toBe("/work/Playarr");
});

const THREAD = "0a1b2c3d-1111-2222-3333-444455556666";
// A delegated child id is long and URL-encoded; children of one parent share its first characters.
const DELEG_1 = "delegated-task%3Athread%3A0a1b2c3d-1111-2222-3333-444455556666%3Achild-0001";
const DELEG_2 = "delegated-task%3Athread%3A0a1b2c3d-1111-2222-3333-444455556666%3Achild-0002";

test("short label ids: thread:<uuid> gives the uuid prefix, delegated ids give a hash", () => {
  expect(labelSessionId(`thread:${THREAD}`)).toBe("0a1b2c");
  expect(labelSessionId(THREAD)).toBe("0a1b2c");
  expect(labelSessionId("sess-123456")).toBe("sess-123456");
  const h1 = labelSessionId(DELEG_1);
  const h2 = labelSessionId(DELEG_2);
  expect(h1).toMatch(/^[0-9a-f]{6}$/);
  expect(h1).not.toBe(h2);
  expect(h1).not.toContain("thread");
  expect(labelSessionId(DELEG_1)).toBe(h1);
});

test("two delegated threads in one folder get different labels", () => {
  const base = { CLAUDE_PROJECT_DIR: "/work/AiSwitcher" };
  const a = contextFromEnv(env({ ...base, T3CODE_THREAD_ID: DELEG_1 }), { tool: "claude" }).session.label;
  const b = contextFromEnv(env({ ...base, T3CODE_THREAD_ID: DELEG_2 }), { tool: "claude" }).session.label;
  expect(a).not.toBe(b);
  expect(a).toStartWith("Claude in AiSwitcher (");
  expect(a).not.toContain("delegated");
  expect(contextFromEnv(env({ ...base, T3CODE_THREAD_ID: `thread:${THREAD}` }), { tool: "claude" }).session.label).toBe("Claude in AiSwitcher (0a1b2c)");
});

test("Codex under a Claude ancestor keeps tool codex and takes no Claude id", () => {
  const ctx = contextFromEnv(env({ CODEX_SESSION_ID: "cx-1" }), { tool: "codex" });
  expect(ctx.session.id).toBe("cx-1");
  expect(ctx.session.label).toStartWith("Codex");
  // The walk stops at a process that is not Claude or a launcher, and never starts for another tool.
  const procs: Record<number, { id?: string; name?: string; ppid?: number }> = {
    10: { name: "sh", ppid: 20 },
    20: { name: "codex", ppid: 30 },
    30: { name: "claude", id: A, ppid: 1 },
  };
  expect(agentSessionId(10, (pid) => procs[pid] ?? {})).toBeUndefined();
  const claudeProcs = { 10: { name: "sh", ppid: 20 }, 20: { name: "claude", id: A, ppid: 1 } } as Record<number, { id?: string; name?: string; ppid?: number }>;
  expect(agentSessionId(10, (pid) => claudeProcs[pid] ?? {})).toBe(A);
});

test("cleanLabel never splits a surrogate pair and drops control characters", () => {
  const c = cleanLabel("x".repeat(59) + "😀" + "tail");
  expect(c).toBe("x".repeat(59) + "😀");
  expect(() => encodeURIComponent(c)).not.toThrow();
  const ctl = cleanLabel("a\u001b[31mb\u0000c\u0007");
  expect(ctl).toBe("a[31mbc");
  expect(() => encodeURIComponent(cleanLabel("x".repeat(58) + "😀😀"))).not.toThrow();
  expect(() => encodeURIComponent(fallbackLabel("claude", "/work/" + "y".repeat(80), A, {}))).not.toThrow();
});
