import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { aisConfigDir } from "../shared/ais-home.ts";

/** One upstream MCP server the gateway starts as a child process. `env` names the variables passed through (values never live here). */
export interface StdioUpstream {
  name: string;
  kind: "stdio";
  command: string;
  args: string[];
  env: string[];
  timeoutMs?: number;
}

/** One upstream MCP server the gateway reaches over Streamable HTTP. The bearer token is read from `tokenFile` at connect time. */
export interface HttpUpstream {
  name: string;
  kind: "http";
  url: string;
  tokenFile?: string;
  timeoutMs?: number;
}

export type Upstream = StdioUpstream | HttpUpstream;

export interface GatewayConfig {
  upstreams: Upstream[];
  /** One line per refused entry. A refused entry never stops the others. */
  errors: string[];
}

/** A server name is part of every full tool name (`<server>__<tool>`), so it may not hold `__`. */
const SERVER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const MAX_TIMEOUT_MS = 600_000;

export const DEFAULT_CONFIG_PATH = (): string => process.env.AIS_MCP_GATEWAY_CONFIG?.trim() || join(aisConfigDir(), "mcp-gateway.json");

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function timeoutOf(v: unknown): number | undefined | false {
  if (v === undefined) return undefined;
  return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= MAX_TIMEOUT_MS ? v : false;
}

/** Reads the `{ "servers": { "<name>": { ... } } }` document. Each bad entry is refused alone, with a reason that names no value. */
export function parseGatewayConfig(raw: unknown): GatewayConfig {
  const errors: string[] = [];
  const upstreams: Upstream[] = [];
  const servers = (raw as { servers?: unknown } | null)?.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return { upstreams, errors: ["the config has no \"servers\" object"] };
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    const refuse = (why: string): void => void errors.push(`server "${name}": ${why}`);
    if (!SERVER_NAME.test(name) || name.includes("--")) {
      refuse("the name must be lower case letters, digits and single hyphens");
      continue;
    }
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e !== "object") {
      refuse("the entry is not an object");
      continue;
    }
    const timeoutMs = timeoutOf(e.timeoutMs);
    if (timeoutMs === false) {
      refuse(`timeoutMs must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
      continue;
    }
    if (e.type === "stdio") {
      const args = e.args ?? [];
      const env = e.env ?? [];
      if (typeof e.command !== "string" || e.command.trim() === "") refuse("command is missing");
      else if (!isStringArray(args)) refuse("args must be a list of strings");
      else if (!isStringArray(env) || !env.every((n) => ENV_NAME.test(n))) refuse("env must be a list of variable names (values never go in this file)");
      else upstreams.push({ name, kind: "stdio", command: e.command, args, env, ...(timeoutMs ? { timeoutMs } : {}) });
    } else if (e.type === "http") {
      let url: URL | undefined;
      try {
        url = typeof e.url === "string" ? new URL(e.url) : undefined;
      } catch {
        url = undefined;
      }
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) refuse("url must be an http or https URL");
      else if (url.username || url.password) refuse("url must not hold credentials (use tokenFile)");
      else if (e.tokenFile !== undefined && (typeof e.tokenFile !== "string" || e.tokenFile.trim() === "")) refuse("tokenFile must be a path");
      else upstreams.push({ name, kind: "http", url: url.toString(), ...(typeof e.tokenFile === "string" ? { tokenFile: e.tokenFile } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
    } else {
      refuse("type must be \"stdio\" or \"http\"");
    }
  }
  return { upstreams, errors };
}

/** Loads the config file. A missing or unreadable file is an empty gateway with one error, never a crash: the client still starts. */
export async function loadGatewayConfig(path: string = DEFAULT_CONFIG_PATH()): Promise<GatewayConfig> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    return { upstreams: [], errors: [`cannot read the config file (${(err as NodeJS.ErrnoException).code ?? "error"})`] };
  }
  try {
    return parseGatewayConfig(JSON.parse(text));
  } catch {
    return { upstreams: [], errors: ["the config file is not valid JSON"] };
  }
}
