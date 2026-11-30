import { readFileSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { t3ThreadTitle } from "./t3-thread-title.ts";

const MAX_LABEL = 60;

/** Random UUIDs keep 6 chars; human-chosen ids show up to 12. */
export function shortSessionId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 6) : id.slice(0, 12);
}

/** Collapses whitespace, drops control and unpaired surrogate characters, and caps the length at 60 code points (never inside a surrogate pair). */
export function cleanLabel(s: string | undefined): string {
  const clean = (s ?? "").replace(/\s+/g, " ").replace(/\p{C}/gu, "").trim();
  return Array.from(clean).slice(0, MAX_LABEL).join("").trim();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A short id for a LABEL. A T3 thread id is `thread:<uuid>` or a long delegated id (`delegated-task:...`, often URL-encoded), so its first
 * characters are the same for every child. The leading `thread:` and `delegated-task:` prefixes go; a bare UUID gives its first 6 characters; any other
 * id with a prefix or encoding gives the first 6 hex characters of its sha256 (stable and different per id). A plain session id keeps `shortSessionId`.
 */
export function labelSessionId(id: string): string {
  let raw = id.trim();
  try { raw = decodeURIComponent(raw); } catch { /* not encoded */ }
  const stripped = raw.replace(/^(thread|delegated-task):/i, "");
  if (UUID.test(stripped)) return stripped.slice(0, 6);
  if (stripped !== raw || /[:%]/.test(stripped) || stripped.length > 24) return createHash("sha256").update(id).digest("hex").slice(0, 6);
  return shortSessionId(stripped);
}

/** Folders of an installed plugin: the MCP server or the headers helper may start there, and it is never the agent's project. */
const INSTALLED_PLUGIN = /\/(\.claude\/plugins|plugins\/(cache|marketplaces)|\.ais\/skills-shared)(\/|$)/;
const PLUGIN_SOURCE = /\/skills-shared(\/|$)/;

/**
 * True for a folder inside an installed plugin: `CLAUDE_PLUGIN_ROOT`, `.claude/plugins/...`, `plugins/cache|marketplaces/...` and the shared-skills install dir
 * (`.ais/skills-shared`). A bare `skills-shared` folder name counts only with `byName`, which callers set for the process's OWN cwd, never for an agent folder.
 */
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
    if (!Number.isInteger(ppid)) return undefined;
    // An unreadable cwd (another user, a gone folder) must not stop the walk: give an empty folder and keep the parent.
    let cwd = "";
    try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch { /* keep walking */ }
    return { cwd, ppid };
  } catch {
    return undefined;
  }
}

const MAX_ANCESTORS = 8;

/** Launchers that sit between the agent and an MCP server or helper. The walk passes them and stops at any other process. */
const WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "env", "node", "bun", "ais", "python3", "npx"]);

/** The `--session-id=<uuid>` (or `--resume=<uuid>`) argument and the program name of one process, from /proc (Linux only; no /proc on macOS). */
function cmdlineInfo(pid: number): { id?: string; name?: string } {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    for (const arg of args) {
      const m = /^--(?:session-id|resume)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(arg);
      if (m) return { id: m[1]!, name: basename(args[0] ?? "") };
    }
    return { name: basename(args[0] ?? "") };
  } catch { /* not Linux, or the process is gone */ }
  return {};
}

/**
 * The Claude session id of the agent, when its env does not carry one (call it for a Claude session only): the plugin MCP server and the headers helper get no `CLAUDE_CODE_SESSION_ID`,
 * but the agent process holds `--session-id=<uuid>` in its command line. Looks at the parent and a few ancestors. Undefined elsewhere. Never throws.
 * `read` is injectable for tests.
 */
export function agentSessionId(ppid: number = process.ppid, read: (pid: number) => { id?: string; name?: string; ppid?: number } = (pid) => ({ ...cmdlineInfo(pid), ppid: procInfo(pid)?.ppid })): string | undefined {
  let pid = ppid;
  for (let i = 0; i < MAX_ANCESTORS && pid > 1; i++) {
    const p = read(pid);
    if (p.id) return p.id;
    // Stop at the first process that is neither Claude nor a launcher: a Codex or other agent must not borrow an id from further up.
    if (!p.name || !WRAPPERS.has(p.name) || !p.ppid) break;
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
    // A wrapper between the agent and this process may sit in an installed-plugin folder: skip it. The name `skills-shared` alone is not enough: it may be the agent's own checkout.
    if (p.cwd && p.cwd !== "/" && !isPluginPath(p.cwd, env, false)) return p.cwd;
    pid = p.ppid;
  }
  // The process's own cwd is the plugin folder for a plugin MCP server, so here the name counts too.
  return cwd && cwd !== "/" && !isPluginPath(cwd, env, true) ? cwd : undefined;
}

/** The name a label shows for each agent tool. */
const TOOL_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", zai: "Z.ai", grok: "Grok", opencode: "OpenCode", gemini: "Gemini" };

/**
 * A readable label that is never a bare id: `<Tool> in <folder> (<short session id>)`. The short id keeps two sessions in one folder apart.
 * `cwd` is the agent's folder; without it (or when it is a plugin folder) the agent folder is looked up. With no safe folder the label is `<Tool> (<id>)`.
 */
export function fallbackLabel(tool: string | undefined, cwd?: string, sessionId?: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = (tool !== undefined ? TOOL_LABELS[tool] : undefined) ?? "Agent";
  const dir = basename(cwd && !isPluginPath(cwd, env, false) ? cwd : agentProjectDir(env) ?? "");
  const suffix = sessionId ? ` (${labelSessionId(sessionId)})` : "";
  const head = dir ? `${name} in ${dir}` : name;
  return cleanLabel(Array.from(cleanLabel(head)).slice(0, Math.max(1, MAX_LABEL - suffix.length)).join("") + suffix);
}

/** The session id for the label: the agent's env, else the T3 thread id, else the id on the agent's command line. Each is unique per agent session. */
export function envSessionId(env: NodeJS.ProcessEnv, tool?: string): string | undefined {
  return env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || env.CODEX_SESSION_ID || env.T3CODE_THREAD_ID || (env === process.env && tool === "claude" ? agentSessionId() : undefined) || undefined;
}

/**
 * The name an agent session shows in its tab group and on the page pill. Order: T3 Code thread title, then the name the launcher passes in
 * AIS_SESSION_NAME, then `<Tool> in <agent folder> (<short id>)`. The shim adds the transcript chat title between the first two. Never an id alone, never the identity.
 */
export function sessionName(env: NodeJS.ProcessEnv = process.env, tool?: string, cwd?: string, sessionId?: string): string {
  return t3ThreadTitle(env) || cleanLabel(env.AIS_SESSION_NAME) || fallbackLabel(tool, cwd, sessionId ?? envSessionId(env, tool), env);
}

/** Wait limit for the T3 thread title at launch. The lookup is synchronous, so this is a guard only: the real bound is the 150 ms SQLite busy timeout plus the time to open the file. */
export const LAUNCH_LABEL_WAIT_MS = 200;

/**
 * The session name a launch sends to the gateway: T3 thread title (and, from `lookup`, the transcript chat title), else AIS_SESSION_NAME, else `<Tool> in <agent folder> (<short id>)`.
 * Never throws. The lookup is synchronous and cannot be cut short: a locked database costs at most the 150 ms busy timeout plus the open time. `lookup` is injectable for tests.
 */
export async function launchSessionLabel(env: NodeJS.ProcessEnv, tool: string, cwd: string | undefined, lookup: (env: NodeJS.ProcessEnv) => string | undefined | Promise<string | undefined> = t3ThreadTitle, waitMs = LAUNCH_LABEL_WAIT_MS): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), waitMs); timer.unref?.(); });
  try {
    const title = await Promise.race([Promise.resolve().then(() => lookup(env)).catch(() => undefined), slow]);
    return cleanLabel(title) || cleanLabel(env.AIS_SESSION_NAME) || fallbackLabel(tool, cwd, envSessionId(env, tool), env);
  } finally {
    clearTimeout(timer);
  }
}
