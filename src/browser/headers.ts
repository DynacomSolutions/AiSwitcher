import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { expandPath } from "../identities/match.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import type { IdentitiesFile } from "../identities/types.ts";
import { identityForConfigDir } from "../shared/browser-wiring.ts";
import { parseInstanceId } from "../t3/instances/plan.ts";
import { BROWSER_REGISTRIES, BROWSER_TOKEN_FILE_ENV, type BrowserTool } from "./clients.ts";
import { launchHeaders } from "./mcp-launch.ts";
import { stableChatId } from "./chat-id.ts";
import { readTokenFile, resolvePoolAuth } from "./mcp-shim.ts";
import { claudeSessionTitle } from "../cli/sessions/claude.ts";
import { codexSessionTitle } from "../cli/sessions/codex.ts";
import { agentSessionId, launchSessionLabel, cleanLabel } from "./session-label.ts";
import { t3ThreadTitle } from "./t3-thread-title.ts";
import { resolveRootThread, type T3Root } from "./t3-root-thread.ts";

export type { BrowserTool };
export { BROWSER_TOKEN_FILE_ENV };

/** The tool whose folder variable is set in `env`, Claude first, then Codex, then the others. */
function toolFromEnv(env: NodeJS.ProcessEnv): { tool: BrowserTool; dir: string } | undefined {
  for (const tool of ["claude", "codex", "kimi", "grok", "opencode", "zai"] as const) {
    const dir = env[BROWSER_REGISTRIES[tool].envVarName];
    if (dir) return { tool, dir };
  }
  return undefined;
}

export interface HeadersInput {
  env: NodeJS.ProcessEnv;
  /** The agent's folder for the `<Tool> in <folder>` label, or undefined to look it up (never the helper's own folder when that is a plugin folder). */
  cwd?: string | undefined;
  /** Tool override (`--tool`). A tool reads only its own folder variable and its own registry. Default: the first folder variable that is set (Claude, Codex, Kimi, Grok, OpenCode, Z.ai). */
  tool?: BrowserTool | undefined;
  /** Folder override (`--config-dir`). Codex runs the helper without CODEX_HOME, so its config entry names the folder. */
  configDir?: string | undefined;
  /** Loads the registry of `tool`. Called only with the tool the helper runs for. */
  loadFile?: (tool: BrowserTool) => Promise<IdentitiesFile>;
  readToken?: (dir: string) => Promise<string | undefined>;
  poolAuth?: typeof resolvePoolAuth;
  label?: typeof launchSessionLabel;
  /** Resolves the root T3 thread. Default: `resolveRootThread` (env, pod route, host database). Tests only. */
  root?: (env: NodeJS.ProcessEnv) => T3Root | undefined | Promise<T3Root | undefined>;
  t3Gateway?: string;
  real?: (p: string) => string;
  /** Reads the file named by `AIS_BROWSER_AGENT_TOKEN_FILE`. Default: the file, trimmed. */
  readTokenPath?: (path: string) => Promise<string | undefined>;
  /** True when the file named by `AIS_BROWSER_AGENT_TOKEN_FILE` does not exist (ENOENT). Default: `stat`. Tests only. */
  tokenFileMissing?: (path: string) => Promise<boolean>;
  /** Receives the one-line note (a path, never a token) when the per-provider pod file is used. Default: stderr. */
  note?: (line: string) => void;
}

/** The token in the file, trimmed. `undefined` for a missing, unreadable or empty file, and for a directory. */
export const readTrimmed = async (path: string): Promise<string | undefined> => {
  try {
    return (await readFile(path, "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
};

/** True only for ENOENT. An unreadable or empty file is not missing. */
const pathIsMissing = async (path: string): Promise<boolean> => {
  try {
    await stat(path);
    return false;
  } catch (e) {
    return isMissingFile(e);
  }
};

const isMissingFile = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * The HTTP headers for the gateway browser MCP endpoint, for the session that calls this (Claude `headersHelper`,
 * Codex `http_headers_helper`). Returns `{}` for a folder that maps to no identity, for a T3 folder of another provider,
 * or for an identity without a token: the endpoint then refuses the call. Never throws, never logs.
 */
export async function browserHeaders(i: HeadersInput): Promise<Record<string, string>> {
  try {
    const fromEnv = i.tool === undefined ? toolFromEnv(i.env) : undefined;
    const tool: BrowserTool | undefined = i.tool ?? fromEnv?.tool;
    const folderVar = tool === undefined ? undefined : BROWSER_REGISTRIES[tool]?.envVarName;
    const configDir = i.configDir ?? (i.tool === undefined ? fromEnv?.dir : folderVar === undefined ? undefined : i.env[folderVar]);
    if (!tool || !configDir) return {};
    // A T3 folder of another provider never gets this tool's token (no cross-provider read).
    const owner = parseInstanceId(basename(resolve(expandPath(configDir))))?.provider;
    if (owner !== undefined && owner !== tool) return {};
    // Only a registry file that does not exist (a pod has none) lets the token file apply. Any other registry error
    // (unreadable, not JSON, wrong shape) must not turn into a token from the pod file: it ends in `{}`.
    const fromRegistry = await registryAuth(i, tool, configDir).catch((e: unknown) => {
      if (isMissingFile(e)) return undefined;
      throw e;
    });
    let token = fromRegistry?.token;
    const pool = fromRegistry?.pool;
    const envFile = i.env[BROWSER_TOKEN_FILE_ENV];
    if (!fromRegistry && envFile) {
      const read = i.readTokenPath ?? readTrimmed;
      token = await read(envFile);
      // A pod that mounts one file per (provider, identity) has no file at the variable's path. Only a missing file
      // falls through to `<folder>/<provider>-<identity>`; an unreadable or empty file keeps ending in `{}`.
      if (!token && (await (i.tokenFileMissing ?? pathIsMissing)(envFile))) {
        const fallback = join(dirname(envFile), `${tool}-${podIdentity(tool, configDir)}`);
        token = await read(fallback);
        if (token) (i.note ?? ((l: string) => void process.stderr.write(`${l}\n`)))(`ais browser headers: ${envFile} is missing, using ${fallback}`);
      }
    }
    if (!token) return {};
    const chatId = stableChatId(i.env);
    const root = chatId === undefined ? undefined : await (i.root ?? resolveRootThread)(i.env);
    // A thread of a T3 tree names its group after the ROOT thread's title, never the `<Tool> in <folder>` label. With no root title the own label stays (fallback).
    const label = root?.title ?? (await (i.label ?? launchSessionLabel)(i.env, tool, i.cwd, headerTitle(tool, configDir)).catch(() => ""));
    return { Authorization: `Bearer ${token}`, ...launchHeaders({ label, pool, chatId, rootChatId: root?.chatId }) };
  } catch {
    return {};
  }
}

/** The identity name in the pod file `<provider>-<identity>`: the T3 instance identity, else the folder name. */
function podIdentity(tool: BrowserTool, configDir: string): string {
  const name = basename(resolve(expandPath(configDir)));
  const parsed = parseInstanceId(name);
  return parsed && parsed.provider === tool ? parsed.who : name;
}

/**
 * The chat title for the headers helper: the T3 title, else the transcript title of the session the agent names in its env
 * (`CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID` or `CODEX_SESSION_ID`), else for Claude the id on the agent's command line. Never the T3 thread id.
 */
function headerTitle(tool: BrowserTool, configDir: string): (env: NodeJS.ProcessEnv) => Promise<string | undefined> {
  return async (env) => {
    const t3 = t3ThreadTitle(env);
    if (t3) return t3;
    if (tool !== "claude" && tool !== "codex") return undefined;
    const id = tool === "codex" ? env.CODEX_SESSION_ID : env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || (env === process.env ? agentSessionId() : undefined);
    if (!id) return undefined;
    const dir = resolve(expandPath(configDir));
    return cleanLabel(tool === "codex" ? await codexSessionTitle(dir, id) : await claudeSessionTitle(dir, id)) || undefined;
  };
}

/**
 * Token (and pool) from the identity registry. `undefined`: the folder maps to no identity (the pod fallback may then
 * apply). `{}`: it maps to an identity that must get no headers (another provider, or no token).
 */
async function registryAuth(i: HeadersInput, tool: BrowserTool, configDir: string): Promise<{ token?: string; pool?: string } | undefined> {
  const path = BROWSER_REGISTRIES[tool]?.identitiesJsonPath;
  // No registry for this tool (Gemini): the pod token file applies.
  if (!i.loadFile && path === undefined) return undefined;
  const file = await (i.loadFile ?? (() => loadIdentitiesFile(path!)))(tool);
  const identity = identityForConfigDir(file, configDir, i.real, i.t3Gateway);
  if (!identity) return undefined;
  if (isSwapPool(identity)) {
    const auth = await (i.poolAuth ?? resolvePoolAuth)(identity.name, tool);
    return auth.error || !auth.token ? {} : { token: auth.token, pool: identity.name };
  }
  const token = await (i.readToken ?? readTokenFile)(expandPath(identity.configDir));
  return token ? { token } : {};
}

/** Header names whose value is a secret. Compared in lower case. */
const SECRET_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-api-key"]);

const maskValue = (v: string): string => {
  const m = /^(Bearer\s+)(.*)$/i.exec(v);
  const scheme = m?.[1] ?? "";
  const secret = m?.[2] ?? v;
  return `${scheme}${secret.slice(0, 4)}\u2026`;
};

/** A copy of `headers` with every secret value cut to its first 4 characters and an ellipsis. Other headers stay as they are. */
export function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, SECRET_HEADERS.has(k.toLowerCase()) ? maskValue(v) : v]));
}
