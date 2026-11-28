import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchSessionLabel, agentProjectDir, agentSessionId, fallbackLabel, isPluginPath, sessionName } from "../../src/browser/session-label.ts";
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
  // With no safe folder the label has no folder part.
  expect(fallbackLabel("claude", plugin, A, {})).not.toContain("skills-shared");
  expect(agentProjectDir({}, plugin, 0)).toBeUndefined();
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/home/user/.claude/plugins/cache/x" }, plugin, 0)).toBeUndefined();
});

test("the project folder comes from the parent process when CLAUDE_PROJECT_DIR is unset", () => {
  const procs: Record<number, { cwd: string; ppid: number }> = {
    10: { cwd: plugin, ppid: 20 },
    20: { cwd: "/work/Playarr", ppid: 1 },
  };
  expect(agentProjectDir({}, plugin, 10, (pid) => procs[pid])).toBe("/work/Playarr");
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/work/Env" }, plugin, 10, (pid) => procs[pid])).toBe("/work/Env");
  expect(agentProjectDir({}, plugin, 99, () => undefined)).toBeUndefined();
  // CLAUDE_PROJECT_DIR is trusted by name: a repo that is itself named skills-shared keeps its label.
  expect(agentProjectDir({ CLAUDE_PROJECT_DIR: "/work/skills-shared" }, plugin, 0)).toBe("/work/skills-shared");
});

test("the agent session id comes from an ancestor command line", () => {
  const procs: Record<number, { id?: string; ppid?: number }> = { 10: { ppid: 20 }, 20: { id: A, ppid: 1 } };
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
