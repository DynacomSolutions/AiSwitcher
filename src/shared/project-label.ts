import { remoteOfFolder } from "./git-remote.ts";

/**
 * The project label a launch reports to the AI Gateway: the repository's `org/repo` from the git remote of the working folder, nothing else.
 * No host, no path, no home folder. The gateway applies the same check, so free text never reaches the ledger.
 */

/** Request header the wrappers send. */
export const PROJECT_HEADER = "X-AIS-Project";
/** Environment variable that carries the label to the real tool. A parent (an agent pod) may set it too. */
export const PROJECT_ENV = "AIS_PROJECT_LABEL";

const SEGMENT = "(?!\\.)[A-Za-z0-9._-]{1,100}";
const SHAPE = new RegExp(`^${SEGMENT}(?:/${SEGMENT}){1,3}$`);

/** The label when `value` has the shape `org/repo` (2 to 4 segments), else undefined. */
export function validProjectLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length <= 410 && SHAPE.test(text) && !text.split("/").some((part) => part === "..") ? text : undefined;
}

/** The label of a launch: a valid inherited `AIS_PROJECT_LABEL`, else the git remote of `cwd`, else undefined. Never throws. */
export function projectLabelForLaunch(cwd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const inherited = validProjectLabel(env[PROJECT_ENV]);
  if (inherited) return inherited;
  try {
    return validProjectLabel(remoteOfFolder(cwd)?.repo);
  } catch {
    return undefined;
  }
}

/** Claude Code reads extra request headers from `ANTHROPIC_CUSTOM_HEADERS` (one `Name: value` per line). Keeps the caller's own lines. */
export function claudeProjectHeaders(label: string, existing: string | undefined): string {
  const own = `${PROJECT_HEADER.toLowerCase()}:`;
  const kept = (existing ?? "").split(/\r?\n/).filter((line) => line.trim() !== "" && !line.trim().toLowerCase().startsWith(own));
  return [...kept, `${PROJECT_HEADER}: ${label}`].join("\n");
}

/** `-c` arguments that make Codex send the header from `AIS_PROJECT_LABEL`. Only for a folder whose config already has the gateway provider. */
export function codexProjectArgs(configText: string | undefined, provider = "ais-gateway"): string[] {
  if (configText === undefined) return [];
  const table = new RegExp(`^\\s*\\[\\s*model_providers\\.${provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\]`, "m");
  if (!table.test(configText) || /^\s*env_http_headers\s*=/m.test(configText)) return [];
  return ["-c", `model_providers.${provider}.env_http_headers={"${PROJECT_HEADER}"="${PROJECT_ENV}"}`];
}

/**
 * What a launch adds so gateway traffic carries the label. The label goes to the gateway only, never to a provider directly:
 * Claude needs a gateway-routed folder, Codex needs the gateway provider in the folder's `config.toml`. Other tools add nothing.
 */
export function projectLaunchAdditions(input: {
  tool: string;
  label: string | undefined;
  /** Claude: the folder sends its traffic to the AIS gateway. */
  claudeRouted?: boolean;
  /** Codex: the text of the folder's `config.toml`, when it could be read. */
  codexConfig?: string | undefined;
  env?: Record<string, string | undefined>;
}): { env: Record<string, string>; args: string[] } {
  const none = { env: {}, args: [] as string[] };
  if (input.label === undefined) return none;
  if (input.tool === "claude" && input.claudeRouted === true) {
    return { env: { ANTHROPIC_CUSTOM_HEADERS: claudeProjectHeaders(input.label, (input.env ?? process.env).ANTHROPIC_CUSTOM_HEADERS) }, args: [] };
  }
  if (input.tool === "codex") {
    const args = codexProjectArgs(input.codexConfig);
    return args.length > 0 ? { env: { [PROJECT_ENV]: input.label }, args } : none;
  }
  return none;
}
