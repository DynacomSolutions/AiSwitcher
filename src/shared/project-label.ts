import { originUrlOfFolder } from "./git-remote.ts";

/**
 * The project label a launch reports to the AI Gateway: the repository's `org/repo` from the git remote of the working folder, nothing else.
 * No host, no path, no home folder. The gateway applies the same check, so free text never reaches the ledger.
 *
 * What is allowed: 2 to 3 segments of `[A-Za-z0-9._-]` (3 so a GitLab subgroup `group/sub/repo` still works). The label is lower case, so one
 * repository gives one row whatever the case of its remote. The launch is stricter than the gateway about where a label comes from, because a
 * remote can be a filesystem path (`host:/home/user/x.git`) and a path must never become a label: see `labelFromRemoteUrl`.
 */

/** Request header the wrappers send. */
export const PROJECT_HEADER = "X-AIS-Project";
/** Pod override: a parent (an agent pod) may set the label itself. The launch reads it and nothing else sets it. */
export const PROJECT_ENV = "AIS_PROJECT_LABEL";
/** Carries the label to Codex's `env_http_headers`. Its own name, so a nested launch never reads it as the pod override. */
export const PROJECT_SENT_ENV = "AIS_PROJECT_HEADER_VALUE";

const SEGMENT = "(?!\\.)[A-Za-z0-9._-]{1,100}";
const SHAPE = new RegExp(`^${SEGMENT}(?:/${SEGMENT}){1,2}$`);

/** The lower-case label when `value` has the shape `org/repo` (2 to 3 segments), else undefined. */
export function validProjectLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length <= 310 && SHAPE.test(text) && !text.split("/").some((part) => part === "..") ? text.toLowerCase() : undefined;
}

/**
 * The label of a git remote url, or undefined when the remote is not a hosted repository. Never a filesystem path:
 *  - a `file:` url, a url with a backslash, and a single-letter host (a Windows drive such as `C:/work/x`) give none;
 *  - an scp-like remote whose path starts with `/` or `~` (`user@host:/home/user/x.git`) gives none;
 *  - `ssh://` and scp-like remotes give a label only for exactly `org/repo` (a deeper path is a folder, not a group);
 *  - `https://`, `http://` and `git://` allow one subgroup (`group/sub/repo`).
 */
export function labelFromRemoteUrl(raw: string): string | undefined {
  const url = raw.trim();
  if (url === "" || url.includes("\\")) return undefined;
  let scheme: string;
  let host: string;
  let path: string;
  const schemed = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]*)(?::\d+)?\/(.+)$/i.exec(url);
  if (schemed) {
    scheme = schemed[1]!.toLowerCase();
    host = schemed[2]!;
    path = schemed[3]!;
  } else {
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(url);
    if (!scp) return undefined;
    scheme = "scp";
    host = scp[1]!;
    path = scp[2]!;
    if (path.startsWith("/") || path.startsWith("~")) return undefined;
  }
  if (scheme === "file" || host.length < 2) return undefined;
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((part) => part.length > 0);
  const max = scheme === "https" || scheme === "http" || scheme === "git" ? 3 : 2;
  if (segments.length < 2 || segments.length > max || segments.some((part) => part.startsWith("~") || part === "." || part === "..")) return undefined;
  return validProjectLabel(segments.join("/"));
}

/** The label of a launch: a valid `AIS_PROJECT_LABEL` (the pod override), else the git remote of `cwd`, else undefined. Never throws. */
export function projectLabelForLaunch(cwd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const inherited = validProjectLabel(env[PROJECT_ENV]);
  if (inherited) return inherited;
  try {
    const url = originUrlOfFolder(cwd);
    return url ? labelFromRemoteUrl(url) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Claude Code reads extra request headers from `ANTHROPIC_CUSTOM_HEADERS` (one `Name: value` per line). Returns the value with the wrapper's own
 * line replaced: removed first, then added when `label` is given. The caller's other lines stay as they are. Undefined when nothing is left.
 */
export function claudeProjectHeaders(label: string | undefined, existing: string | undefined): string | undefined {
  const own = PROJECT_HEADER.toLowerCase();
  // The name is the text before the first colon, trimmed and lower-cased, so a hand-written `x-ais-PROJECT : a/b` is also removed.
  const isOwn = (line: string): boolean => line.slice(0, Math.max(0, line.indexOf(":"))).trim().toLowerCase() === own;
  const kept = (existing ?? "").split(/\r?\n/).filter((line) => line.trim() !== "" && !isOwn(line));
  const lines = label === undefined ? kept : [...kept, `${PROJECT_HEADER}: ${label}`];
  return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * `-c` arguments that make Codex send the header from `PROJECT_SENT_ENV`. Only for a folder whose config already has the gateway provider,
 * and not when the config sets its own `env_http_headers` (inline or as a sub-table): the user's headers are never replaced.
 */
export function codexProjectArgs(configText: string | undefined, provider = "ais-gateway"): string[] {
  if (configText === undefined) return [];
  const name = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const table = new RegExp(`^\\s*\\[\\s*model_providers\\.${name}\\s*\\]`, "m");
  const headersTable = new RegExp(`^\\s*\\[\\s*model_providers\\.${name}\\.env_http_headers\\s*\\]`, "m");
  if (!table.test(configText) || headersTable.test(configText) || /^\s*env_http_headers\s*=/m.test(configText)) return [];
  return ["-c", `model_providers.${provider}.env_http_headers={"${PROJECT_HEADER}"="${PROJECT_SENT_ENV}"}`];
}

/** Tools whose SDKs read `ANTHROPIC_CUSTOM_HEADERS` when routed through the AIS gateway. */
const ANTHROPIC_HEADER_TOOLS = new Set(["claude", "pi", "opencode", "kimi", "zai"]);
/** Non-Claude/Codex wrapped CLIs that carry `AIS_PROJECT_HEADER_VALUE` when routed through the AIS gateway. */
const GATEWAY_HEADER_ENV_TOOLS = new Set(["grok", "kimi", "zai", "opencode", "pi"]);

/**
 * What a launch adds so gateway traffic carries the label, and removes so a provider never sees it. The label goes to the gateway only:
 * Claude needs a gateway-routed folder (`claudeRouted` or `gatewayRouted`), Codex needs the gateway provider in the folder's `config.toml`,
 * and other wrapped CLIs (`grok`, `kimi`, `zai`, `opencode`, `pi`) need `gatewayRouted`. On EVERY launch the wrapper's own header line is
 * first removed from the inherited `ANTHROPIC_CUSTOM_HEADERS` (a parent's label never leaks to a provider or to another repository), then
 * added again only for a gateway-routed launch with a label. An env value of undefined unsets the variable.
 */
export function projectLaunchAdditions(input: {
  tool: string;
  label: string | undefined;
  /** Claude: the folder sends its traffic to the AIS gateway. */
  claudeRouted?: boolean;
  /** Non-Claude/Codex wrapped CLIs (`grok`, `kimi`, `zai`, `opencode`, `pi`): the folder sends its traffic to the AIS gateway. */
  gatewayRouted?: boolean;
  /** Codex: the text of the folder's `config.toml`, when it could be read. */
  codexConfig?: string | undefined;
  env?: Record<string, string | undefined>;
}): { env: Record<string, string | undefined>; args: string[] } {
  const env = input.env ?? process.env;
  if (input.tool === "claude") {
    const inherited = env.ANTHROPIC_CUSTOM_HEADERS;
    const routed = input.claudeRouted === true || input.gatewayRouted === true;
    const merged = claudeProjectHeaders(routed ? input.label : undefined, inherited);
    return { env: merged === inherited ? {} : { ANTHROPIC_CUSTOM_HEADERS: merged }, args: [] };
  }
  const out: Record<string, string | undefined> = {};
  const headers = env.ANTHROPIC_CUSTOM_HEADERS;
  if (input.tool === "codex") {
    const cleaned = claudeProjectHeaders(undefined, headers);
    if (cleaned !== headers) out.ANTHROPIC_CUSTOM_HEADERS = cleaned;
    // The Codex header variable of a parent is never passed on: only a Codex launch that sets the `-c` override gets one, with its own label.
    const args = input.label !== undefined ? codexProjectArgs(input.codexConfig) : [];
    if (args.length > 0) out[PROJECT_SENT_ENV] = input.label;
    else if (env[PROJECT_SENT_ENV] !== undefined) out[PROJECT_SENT_ENV] = undefined;
    return { env: out, args };
  }
  const routed = input.gatewayRouted === true && input.label !== undefined;
  const nextHeaders = routed && ANTHROPIC_HEADER_TOOLS.has(input.tool)
    ? claudeProjectHeaders(input.label, headers)
    : claudeProjectHeaders(undefined, headers);
  if (nextHeaders !== headers) out.ANTHROPIC_CUSTOM_HEADERS = nextHeaders;
  if (routed && GATEWAY_HEADER_ENV_TOOLS.has(input.tool)) out[PROJECT_SENT_ENV] = input.label;
  else if (env[PROJECT_SENT_ENV] !== undefined) out[PROJECT_SENT_ENV] = undefined;
  return { env: out, args: [] };
}
