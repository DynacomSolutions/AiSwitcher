/**
 * The browser MCP server that the relay adds to ACP session requests for Kimi Code, ZCode and glm-acp-agent
 * (`RelayOptions.browserEntry`). The token is the agent identity's own: from the file named by `AIS_BROWSER_AGENT_TOKEN_FILE`
 * (a pod), else from the token file of the agent's own folder (`KIMI_CODE_HOME`, or the folder above `ZCODE_HOME`).
 * The token file is read again at each session setup, so a new token needs no restart. The token never goes to argv or to a log.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { resolveRootThread } from "../browser/t3-root-thread.ts";
import { BROWSER_TOKEN_FILE_ENV, IDENTITY_TOKEN_FILE, RELAY_BROWSER_AGENTS, relayBrowserEntry } from "../browser/clients.ts";
import { fallbackLabel } from "../browser/session-label.ts";
import { t3ThreadTitle } from "../browser/t3-thread-title.ts";
import type { RelayOptions } from "./relay.ts";

const TOOL_OF_AGENT: Record<string, string> = { "kimi-code": "kimi", zcode: "zai", "glm-acp-agent": "zai" };

/** The files that may hold the token of this agent's own identity, in order. */
export function relayTokenFiles(agentId: string, env: NodeJS.ProcessEnv): string[] {
  const files: string[] = [];
  if (env[BROWSER_TOKEN_FILE_ENV]) files.push(env[BROWSER_TOKEN_FILE_ENV]!);
  if (agentId === "kimi-code" && env.KIMI_CODE_HOME) files.push(join(env.KIMI_CODE_HOME, IDENTITY_TOKEN_FILE));
  if (agentId === "zcode" && env.ZCODE_HOME) files.push(join(dirname(env.ZCODE_HOME), IDENTITY_TOKEN_FILE));
  return files;
}

const readToken = (files: string[]): string | undefined => {
  for (const f of files) {
    try {
      const t = readFileSync(f, "utf8").trim();
      if (t) return t;
    } catch {
      // try the next file
    }
  }
  return undefined;
};

export interface BrowserEntryDeps {
  gateway?: () => Promise<string | undefined>;
  title?: (env: NodeJS.ProcessEnv) => string | undefined;
}

/** The `browserEntry` option for an agent, or undefined when the agent is not one of the three or no gateway URL is known. */
export async function browserEntryFor(agentId: string, env: NodeJS.ProcessEnv, deps: BrowserEntryDeps = {}): Promise<RelayOptions["browserEntry"] | undefined> {
  // When the MCP gateway is active, `ais mcp gateway` serves `ais-browser` instead.
  if (env.AIS_MCP_GATEWAY_ENABLED === "1") return undefined;
  if (!(RELAY_BROWSER_AGENTS as readonly string[]).includes(agentId)) return undefined;
  const files = relayTokenFiles(agentId, env);
  if (files.length === 0) return undefined;
  const gateway = env.AIS_GATEWAY_PROXY_URL || (await (deps.gateway ?? (() => readSecretsKey("AIS_GATEWAY_PROXY_URL")))().catch(() => undefined));
  if (!gateway) return undefined;
  const tool = TOOL_OF_AGENT[agentId];
  // Resolved once at setup (the pod route is a network call); the entry builder itself stays sync.
  const resolved = env.T3CODE_THREAD_ID ? await resolveRootThread(env).catch(() => undefined) : undefined;
  return ({ cwd }) => {
    const token = readToken(files);
    if (!token) return undefined;
    const root = resolved;
    const label = root?.title || (deps.title ?? t3ThreadTitle)(env) || fallbackLabel(tool, cwd, env.T3CODE_THREAD_ID, env);
    return relayBrowserEntry({ gateway, token, label, chatId: env.T3CODE_THREAD_ID, rootChatId: root?.chatId });
  };
}
