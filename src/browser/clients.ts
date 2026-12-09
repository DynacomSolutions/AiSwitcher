/**
 * The browser client registry: how each agent client reaches the gateway browser MCP endpoint (`POST <gateway>/browser/mcp`).
 * One list per provider. A new provider fails the compiler until it has a list, and `test/provider-contract.test.ts` (capability
 * `browser`) fails until each client renders. Facts per client are in docs/agents/browser.md ("Clients").
 *
 * Every client reads the token of its OWN provider identity. No client reads another provider's token.
 *
 * Three kinds of client:
 * - `file`: a config file of the agent folder holds the `ais-browser` entry. `ais browser mcp-config` writes it.
 * - `relay`: an ACP agent behind the AIS relay (src/acp/relay.ts). The relay adds the entry to `session/new`, `session/load`
 *   and `session/resume`. No file is written.
 * - `plugin`: the entry comes from outside this repository (the shared-skills plugin for Claude).
 *
 * Light imports only: the relay process and the headers helper load this file.
 */
import { join } from "node:path";
import type { GatewayProvider } from "../gateway/types.ts";
import { CLAUDE_CONFIG, CODEX_CONFIG, GROK_CONFIG, KIMI_CONFIG, OPENCODE_CONFIG, ZAI_CONFIG } from "../identities/tool-configs.ts";
import type { ToolConfig } from "../identities/types.ts";
import { CODEX_MARKERS, GROK_MARKERS, tomlBlock, tomlString, type Markers } from "./entry-file.ts";
import { launchHeaders } from "./mcp-launch.ts";

export type BrowserTool = GatewayProvider;

/**
 * The identity registry of each tool. A tool reads ONLY its own registry, so a Kimi folder never reads a Claude token.
 * Gemini has no registry: its token comes from the pod token file.
 */
export const BROWSER_REGISTRIES: Partial<Record<BrowserTool, ToolConfig>> & Record<"claude" | "codex" | "kimi" | "grok" | "opencode" | "zai", ToolConfig> = {
  claude: CLAUDE_CONFIG,
  codex: CODEX_CONFIG,
  kimi: KIMI_CONFIG,
  grok: GROK_CONFIG,
  zai: ZAI_CONFIG,
  opencode: OPENCODE_CONFIG,
};

/**
 * Agent pods (in the cluster) have no identity registry and no token in the identity folder. The pod mounts its
 * identity's agent token from a Secret and names the file in this variable.
 */
export const BROWSER_TOKEN_FILE_ENV = "AIS_BROWSER_AGENT_TOKEN_FILE";
/** The name of the token file in an identity folder. */
export const IDENTITY_TOKEN_FILE = "ais-browser-token";
/** Longest relay call (wait: 120 s) plus margin. */
export const TOOL_TIMEOUT_SEC = 135;
/** The server name in every client. */
export const SERVER_NAME = "ais-browser";
/** The env var of the Kimi `bearerTokenEnvVar` entry. The launcher of a Kimi pod exports it from the token file. */
export const KIMI_TOKEN_ENV = "AIS_BROWSER_AGENT_TOKEN";

export interface RenderInput {
  /** Gateway root, without the `/browser/mcp` path. */
  gateway: string;
  /** The `ais` executable (for a helper command). */
  ais: string;
  /** The agent folder the entry is written to. */
  dir: string;
  /** Absolute path of the token file the client reads. Never the token itself. */
  tokenFile: string;
  /** True when the token file was named by the caller (a pod): a helper command then carries it in its own env. */
  tokenFileExplicit: boolean;
  /** The token text. Set only for a client with `needsToken`: it cannot read a file or env var. */
  token?: string;
}

export type FileEntry =
  | { format: "toml"; block: string }
  | { format: "json"; path: string[]; value: Record<string, unknown> };

export interface FileClient {
  kind: "file";
  id: string;
  provider: BrowserTool;
  /** The file format. A JSON client has `jsonPath`, the key path of its entry. */
  format: "toml" | "json";
  jsonPath?: string[];
  /** TOML clients: the marker pair of the managed block. Each TOML client has its own. */
  markers?: Markers;
  /** The files of an agent folder that hold the entry. `home` is the user's home (the second agy path). */
  targets(dir: string, home: string, pod: boolean): string[];
  /** The client has no file or env source for a token: the entry holds the token text (a 0600 file, pod use). */
  needsToken?: true;
  /** The client loads the token file when it reads its config, so a missing file can stop the client (OpenCode `{file:...}`). The command then writes no entry. */
  tokenFileLoadedAtConfig?: true;
  /** Folder-name prefix inside the T3 gateway folder whose folders hold this client's files (`t3-codex-`). Undefined: none. */
  t3Prefix?: string;
  render(i: RenderInput): FileEntry;
}

export interface RelayClient {
  kind: "relay";
  id: string;
  provider: BrowserTool;
  /** The ids the relay runs the agent under (`ais __acp_relay <id>`). */
  agentIds: readonly string[];
}

export interface PluginClient {
  kind: "plugin";
  id: string;
  provider: BrowserTool;
}

export type BrowserClient = FileClient | RelayClient | PluginClient;

const gatewayUrl = (gateway: string): string => `${gateway.replace(/\/+$/, "")}/browser/mcp`;
/** POSIX shell quoting: Codex runs the helper through `sh -c`. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const bearerFile = (i: RenderInput): string => `Bearer {file:${i.tokenFile}}`;

/** The Codex block. The command carries the folder, because Codex starts the helper with a bare environment (no CODEX_HOME). */
export function codexBlock(gateway: string, ais: string, home: string, tokenFile?: string): string {
  const env = tokenFile ? `env ${BROWSER_TOKEN_FILE_ENV}=${shq(tokenFile)} ` : "";
  const command = `${env}${shq(ais)} browser headers --tool=codex --config-dir=${shq(home)}`;
  return tomlBlock([`[mcp_servers.${SERVER_NAME}]`, `url = ${tomlString(gatewayUrl(gateway))}`, `http_headers_helper = ${tomlString(command)}`, `tool_timeout_sec = ${TOOL_TIMEOUT_SEC}`]);
}

const codex: FileClient = {
  kind: "file",
  id: "codex",
  provider: "codex",
  format: "toml",
  markers: CODEX_MARKERS,
  t3Prefix: "t3-codex-",
  targets: (dir) => [join(dir, "config.toml")],
  render: (i) => ({ format: "toml", block: codexBlock(i.gateway, i.ais, i.dir, i.tokenFileExplicit ? i.tokenFile : undefined) }),
};

const grok: FileClient = {
  kind: "file",
  id: "grok",
  provider: "grok",
  format: "toml",
  markers: GROK_MARKERS,
  t3Prefix: "t3-grok-",
  targets: (dir) => [join(dir, "config.toml")],
  // `bearer_token_file` is read on every request, so a new token needs no restart. No `auth`, `grok_com_config` or `endpoints` key: they empty T3's Grok limit panel.
  render: (i) => ({ format: "toml", block: tomlBlock([`[mcp_servers.${SERVER_NAME}]`, `url = ${tomlString(gatewayUrl(i.gateway))}`, `bearer_token_file = ${tomlString(i.tokenFile)}`], GROK_MARKERS) }),
};

// OpenCode 2.x shape: `mcp.servers.<name>`. The 1.x shape (`mcp.<name>`) differs and is not written.
const opencode: FileClient = {
  kind: "file",
  id: "opencode",
  provider: "opencode",
  format: "json",
  jsonPath: ["mcp", "servers", SERVER_NAME],
  t3Prefix: "t3-opencode-",
  targets: (dir) => [join(dir, "opencode.json")],
  tokenFileLoadedAtConfig: true,
  render: (i) => ({ format: "json", path: opencode.jsonPath!, value: { type: "remote", url: gatewayUrl(i.gateway), headers: { Authorization: bearerFile(i) } } }),
};

// Non-ACP Kimi Code. `bearerTokenEnvVar` names an env var of the kimi process: Kimi cannot read a token from a file.
const kimi: FileClient = {
  kind: "file",
  id: "kimi",
  provider: "kimi",
  format: "json",
  jsonPath: ["mcpServers", SERVER_NAME],
  targets: (dir) => [join(dir, "mcp.json")],
  render: (i) => ({ format: "json", path: kimi.jsonPath!, value: { url: gatewayUrl(i.gateway), bearerTokenEnvVar: KIMI_TOKEN_ENV } }),
};

// Crush (the `zai` wrapper). Header values are shell-expanded once at load, so a new token needs a new session.
const crush: FileClient = {
  kind: "file",
  id: "crush",
  provider: "zai",
  format: "json",
  jsonPath: ["mcp", SERVER_NAME],
  targets: (dir) => [join(dir, "crush.json")],
  render: (i) => ({ format: "json", path: crush.jsonPath!, value: { type: "http", url: gatewayUrl(i.gateway), headers: { Authorization: `Bearer $(cat ${shq(i.tokenFile)})` } } }),
};

// Antigravity `agy`: static headers only, and no relay (its `initialize` reply has no mcpCapabilities). Which folder agy reads with
// `--gemini-dir` is not proved, so the file goes to both places in a pod (docs/agents/browser.md, "Open points").
const agy: FileClient = {
  kind: "file",
  id: "agy",
  provider: "gemini",
  format: "json",
  jsonPath: ["mcpServers", SERVER_NAME],
  t3Prefix: "t3-gemini-",
  needsToken: true,
  targets: (dir, home, pod) => [join(dir, "config", "mcp_config.json"), ...(pod ? [join(home, ".gemini", "config", "mcp_config.json")] : [])],
  render: (i) => ({ format: "json", path: agy.jsonPath!, value: { serverUrl: gatewayUrl(i.gateway), headers: { Authorization: `Bearer ${i.token ?? ""}` }, disabled: false } }),
};

/** ACP agents behind the relay: Kimi Code, ZCode and glm-acp-agent. */
export const RELAY_BROWSER_AGENTS = ["kimi-code", "zcode", "glm-acp-agent"] as const;

export const BROWSER_CLIENTS: Record<BrowserTool, BrowserClient[]> = {
  claude: [{ kind: "plugin", id: "claude-plugin", provider: "claude" }],
  codex: [codex],
  kimi: [kimi, { kind: "relay", id: "kimi-acp", provider: "kimi", agentIds: ["kimi-code"] }],
  grok: [grok],
  zai: [crush, { kind: "relay", id: "zcode", provider: "zai", agentIds: ["zcode"] }, { kind: "relay", id: "glm-acp-agent", provider: "zai", agentIds: ["glm-acp-agent"] }],
  opencode: [opencode],
  gemini: [agy],
  // SubQ has no browser client: it is an API-key provider with no CLI of its own.
  subq: [],
  // No client of its own: a Bedrock app serves the models of AWS. The browser MCP endpoint belongs to the coding agents above.
  bedrock: [],
  // Grok Build runs through T3's bundled Cursor SDK driver, with no standalone browser MCP client file of its own.
  grokbuild: [],
  // Local LLM has no browser client of its own (its CLI is OpenCode).
  localllm: [],
  // Basalt has no browser client of its own (its CLI is OpenCode).
  basalt: [],
};

export const fileClients = (tool: BrowserTool): FileClient[] => BROWSER_CLIENTS[tool].filter((c): c is FileClient => c.kind === "file");

export interface RelayEntryInput {
  gateway: string;
  token: string;
  /** Readable session name. */
  label?: string | undefined;
  /** T3 thread id. */
  chatId?: string | undefined;
  /** Chat id of the root T3 thread. */
  rootChatId?: string | undefined;
}

/** The `mcpServers` item the relay adds to a session setup request (ACP HTTP server shape). */
export function relayBrowserEntry(i: RelayEntryInput): Record<string, unknown> {
  const headers = { Authorization: `Bearer ${i.token}`, ...launchHeaders({ label: i.label, chatId: i.chatId, rootChatId: i.rootChatId }) };
  return { type: "http", name: SERVER_NAME, url: gatewayUrl(i.gateway), headers: Object.entries(headers).map(([name, value]) => ({ name, value })) };
}
