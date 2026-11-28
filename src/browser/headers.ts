import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { expandPath } from "../identities/match.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG } from "../identities/tool-configs.ts";
import type { IdentitiesFile } from "../identities/types.ts";
import { identityForConfigDir } from "../shared/browser-wiring.ts";
import { launchHeaders } from "./mcp-launch.ts";
import { stableChatId } from "./chat-id.ts";
import { readTokenFile, resolvePoolAuth } from "./mcp-shim.ts";
import { claudeSessionTitle } from "../cli/sessions/claude.ts";
import { codexSessionTitle } from "../cli/sessions/codex.ts";
import { agentSessionId, launchSessionLabel, cleanLabel } from "./session-label.ts";
import { t3ThreadTitle } from "./t3-thread-title.ts";

export type BrowserTool = "claude" | "codex";

export interface HeadersInput {
  env: NodeJS.ProcessEnv;
  /** The agent's folder for the `<Tool> in <folder>` label, or undefined to look it up (never the helper's own folder when that is a plugin folder). */
  cwd?: string | undefined;
  /** Tool override (`--tool`). `claude` never reads CODEX_HOME and `codex` never reads CLAUDE_CONFIG_DIR. Default: Claude when CLAUDE_CONFIG_DIR is set, else Codex when CODEX_HOME is set. */
  tool?: BrowserTool | undefined;
  /** Folder override (`--config-dir`). Codex runs the helper without CODEX_HOME, so its config entry names the folder. */
  configDir?: string | undefined;
  loadFile?: (tool: BrowserTool) => Promise<IdentitiesFile>;
  readToken?: (dir: string) => Promise<string | undefined>;
  poolAuth?: typeof resolvePoolAuth;
  label?: typeof launchSessionLabel;
  t3Gateway?: string;
  real?: (p: string) => string;
  /** Reads the file named by `AIS_BROWSER_AGENT_TOKEN_FILE`. Default: the file, trimmed. */
  readTokenPath?: (path: string) => Promise<string | undefined>;
}

/**
 * Agent pods (in the cluster) have no identity registry and no token in the identity folder. The pod mounts its
 * identity's agent token from a Secret and names the file here. Used only when the registry maps the folder to no identity.
 */
export const BROWSER_TOKEN_FILE_ENV = "AIS_BROWSER_AGENT_TOKEN_FILE";

/** The token in the file, trimmed. `undefined` for a missing, unreadable or empty file, and for a directory. */
export const readTrimmed = async (path: string): Promise<string | undefined> => {
  try {
    return (await readFile(path, "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
};

const isMissingFile = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** A folder or identity that talks to another model provider (Kimi, Z.ai). Page content must never go there. */
const OTHER_PROVIDER = /(^|[-_.])(kimi|zai|z-ai)([-_.]|$)/i;

export const isOtherProviderName = (name: string): boolean => OTHER_PROVIDER.test(name);

/**
 * The HTTP headers for the gateway browser MCP endpoint, for the session that calls this (Claude `headersHelper`,
 * Codex `http_headers_helper`). Returns `{}` for a folder that maps to no identity, to a Kimi or Z.ai folder,
 * or to an identity without a token: the endpoint then refuses the call. Never throws, never logs.
 */
export async function browserHeaders(i: HeadersInput): Promise<Record<string, string>> {
  try {
    const tool: BrowserTool | undefined = i.tool ?? (i.env.CLAUDE_CONFIG_DIR ? "claude" : i.env.CODEX_HOME ? "codex" : undefined);
    const configDir = i.configDir ?? (tool === "codex" ? i.env.CODEX_HOME : i.env.CLAUDE_CONFIG_DIR);
    if (!tool || !configDir) return {};
    if (isOtherProviderName(basename(resolve(expandPath(configDir))))) return {};
    // Only a registry file that does not exist (a pod has none) lets the token file apply. Any other registry error
    // (unreadable, not JSON, wrong shape) must not turn into a token from the pod file: it ends in `{}`.
    const fromRegistry = await registryAuth(i, tool, configDir).catch((e: unknown) => {
      if (isMissingFile(e)) return undefined;
      throw e;
    });
    let token = fromRegistry?.token;
    const pool = fromRegistry?.pool;
    if (!fromRegistry && i.env[BROWSER_TOKEN_FILE_ENV]) token = await (i.readTokenPath ?? readTrimmed)(i.env[BROWSER_TOKEN_FILE_ENV]!);
    if (!token) return {};
    const label = await (i.label ?? launchSessionLabel)(i.env, tool, i.cwd, headerTitle(tool, configDir)).catch(() => "");
    return { Authorization: `Bearer ${token}`, ...launchHeaders({ label, pool, chatId: stableChatId(i.env) }) };
  } catch {
    return {};
  }
}

/**
 * The chat title for the headers helper: the T3 title, else the transcript title of the session the agent names in its env
 * (`CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID` or `CODEX_SESSION_ID`), else for Claude the id on the agent's command line. Never the T3 thread id.
 */
function headerTitle(tool: BrowserTool, configDir: string): (env: NodeJS.ProcessEnv) => Promise<string | undefined> {
  return async (env) => {
    const t3 = t3ThreadTitle(env);
    if (t3) return t3;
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
  const file = await (i.loadFile ?? ((t) => loadIdentitiesFile((t === "claude" ? CLAUDE_CONFIG : CODEX_CONFIG).identitiesJsonPath)))(tool);
  const identity = identityForConfigDir(file, configDir, i.real, i.t3Gateway);
  if (!identity) return undefined;
  if (isOtherProviderName(identity.name)) return {};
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
