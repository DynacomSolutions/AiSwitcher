import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { t3ThreadTitle } from "./t3-thread-title.ts";

const MAX_LABEL = 60;

/** Random UUIDs keep 6 chars; human-chosen ids show up to 12. */
export function shortSessionId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 6) : id.slice(0, 12);
}

/** Collapses whitespace and caps the length. */
export function cleanLabel(s: string | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
}

/** Folders of an installed plugin: the MCP server or the headers helper may start there, and it is never the agent's project. */
const INSTALLED_PLUGIN = /\/(\.claude\/plugins|plugins\/(cache|marketplaces))(\/|$)/;
const PLUGIN_SOURCE = /\/skills-shared(\/|$)/;

/** True for a folder inside the plugin (`CLAUDE_PLUGIN_ROOT`, the Claude plugin folders and, with `byName`, any `skills-shared` folder). */
export function isPluginPath(path: string, env: NodeJS.ProcessEnv = process.env, byName = true): boolean {
  const root = env.CLAUDE_PLUGIN_ROOT?.replace(/\/+$/, "");
  return (!!root && (path === root || path.startsWith(`${root}/`))) || INSTALLED_PLUGIN.test(path) || (byName && PLUGIN_SOURCE.test(path));
}

/** Folder of process `pid` and its parent, from /proc (Linux only). Undefined elsewhere or on any failure. */
function procInfo(pid: number): { cwd: string; ppid: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 4 is the parent pid; the command name (field 2) may hold spaces and brackets, so count from the last `)`.
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) ? { cwd: readlinkSync(`/proc/${pid}/cwd`), ppid } : undefined;
  } catch {
    return undefined;
  }
}

const MAX_ANCESTORS = 8;

/** The `--session-id=<uuid>` (or `--resume=<uuid>`) argument of one process, from /proc (Linux only). */
function cmdlineSessionId(pid: number): string | undefined {
  try {
    for (const arg of readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")) {
      const m = /^--(?:session-id|resume)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(arg);
      if (m) return m[1];
    }
  } catch { /* not Linux, or the process is gone */ }
  return undefined;
}

/**
 * The Claude session id of the agent, when its env does not carry one: the plugin MCP server and the headers helper get no `CLAUDE_CODE_SESSION_ID`,
 * but the agent process holds `--session-id=<uuid>` in its command line. Looks at the parent and a few ancestors. Undefined elsewhere. Never throws.
 * `read` is injectable for tests.
 */
export function agentSessionId(ppid: number = process.ppid, read: (pid: number) => { id?: string; ppid?: number } = (pid) => ({ id: cmdlineSessionId(pid), ppid: procInfo(pid)?.ppid })): string | undefined {
  let pid = ppid;
  for (let i = 0; i < MAX_ANCESTORS && pid > 1; i++) {
    const p = read(pid);
    if (p.id) return p.id;
    if (!p.ppid) break;
    pid = p.ppid;
  }
  return undefined;
}

/**
 * The working folder of the AGENT, not of the MCP server or helper that asks. The MCP server of a plugin starts in the plugin folder, so
 * `process.cwd()` is wrong for it. Order: `CLAUDE_PROJECT_DIR`; else the first ancestor process whose folder is not a plugin folder (Linux, /proc);
 * else `cwd` when it is not a plugin folder. Undefined when none is safe. The process walk applies only to the real process env. `info` is injectable for tests. Never throws.
 */
export function agentProjectDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd(), ppid: number = process.ppid, info: (pid: number) => { cwd: string; ppid: number } | undefined = env === process.env ? procInfo : () => undefined): string | undefined {
  // The agent sets CLAUDE_PROJECT_DIR itself, so trust it unless it points into an installed plugin.
  const fromEnv = env.CLAUDE_PROJECT_DIR?.trim();
  if (fromEnv && !isPluginPath(fromEnv, env, false)) return fromEnv;
  let pid = ppid;
  for (let i = 0; i < MAX_ANCESTORS && pid > 1; i++) {
    const p = info(pid);
    if (!p) break;
    // A wrapper between the agent and this process may sit in the plugin folder: skip it, also by name.
    if (p.cwd && p.cwd !== "/" && !isPluginPath(p.cwd, env)) return p.cwd;
    pid = p.ppid;
  }
  return cwd && cwd !== "/" && !isPluginPath(cwd, env) ? cwd : undefined;
}

/**
 * A readable label that is never a bare id: `<Tool> in <folder> (<short session id>)`. The short id keeps two sessions in one folder apart.
 * `cwd` is the agent's folder; without it (or when it is a plugin folder) the agent folder is looked up. With no safe folder the label is `<Tool> (<id>)`.
 */
export function fallbackLabel(tool: "claude" | "codex" | undefined, cwd?: string, sessionId?: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = tool === "claude" ? "Claude" : tool === "codex" ? "Codex" : "Agent";
  const dir = basename(cwd && !isPluginPath(cwd, env) ? cwd : agentProjectDir(env) ?? "");
  const suffix = sessionId ? ` (${shortSessionId(sessionId)})` : "";
  const head = dir ? `${name} in ${dir}` : name;
  return cleanLabel(head.slice(0, Math.max(1, MAX_LABEL - suffix.length)) + suffix);
}

/** The session id for the label: the agent's env, else the T3 thread id, else the id on the agent's command line. Each is unique per agent session. */
export function envSessionId(env: NodeJS.ProcessEnv): string | undefined {
  return env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || env.CODEX_SESSION_ID || env.T3CODE_THREAD_ID || (env === process.env ? agentSessionId() : undefined) || undefined;
}

/**
 * The name an agent session shows in its tab group and on the page pill. Order: T3 Code thread title, then the name the launcher passes in
 * AIS_SESSION_NAME, then `<Tool> in <agent folder> (<short id>)`. The shim adds the transcript chat title between the first two. Never an id alone, never the identity.
 */
export function sessionName(env: NodeJS.ProcessEnv = process.env, tool?: "claude" | "codex", cwd?: string, sessionId?: string): string {
  return t3ThreadTitle(env) || cleanLabel(env.AIS_SESSION_NAME) || fallbackLabel(tool, cwd, sessionId ?? envSessionId(env), env);
}

/** Wait limit for the T3 thread title at launch. The lookup is synchronous, so this is a guard only: the real bound is the 150 ms SQLite busy timeout plus the time to open the file. */
export const LAUNCH_LABEL_WAIT_MS = 200;

/**
 * The session name a launch sends to the gateway: T3 thread title (and, from `lookup`, the transcript chat title), else AIS_SESSION_NAME, else `<Tool> in <agent folder> (<short id>)`.
 * Never throws. The lookup is synchronous and cannot be cut short: a locked database costs at most the 150 ms busy timeout plus the open time. `lookup` is injectable for tests.
 */
export async function launchSessionLabel(env: NodeJS.ProcessEnv, tool: "claude" | "codex", cwd: string | undefined, lookup: (env: NodeJS.ProcessEnv) => string | undefined | Promise<string | undefined> = t3ThreadTitle, waitMs = LAUNCH_LABEL_WAIT_MS): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); timer.unref?.(); });
  try {
    const title = await Promise.race([Promise.resolve().then(() => lookup(env)).catch(() => undefined), slow]);
    return cleanLabel(title) || cleanLabel(env.AIS_SESSION_NAME) || fallbackLabel(tool, cwd, envSessionId(env), env);
  } finally {
    clearTimeout(timer);
  }
}
