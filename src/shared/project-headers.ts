import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PROJECT_HEADER } from "./project-label.ts";

/**
 * The project header for the two tools that read provider headers from a config file, not from an environment variable:
 * Crush (`zai`) and OpenCode. The label rides on gateway traffic only (see `project-label.ts`): a provider entry gets the header
 * ONLY when its base URL is the gateway, and every launch first removes its own header line from every provider, so a label of
 * another repository (a parent launch, or the previous launch of the same identity) never stays behind or reaches a provider.
 */

/** Decides whether a base URL is the AI gateway (the local proxy or the cluster gateway). The caller passes `isGatewayBaseUrl`. */
export type GatewayUrlTest = (url: unknown) => boolean;

// Read at call time: `project-label.ts` imports this module, so no top-level use of its constants.
const own = (): string => PROJECT_HEADER.toLowerCase();

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `headers` without the wrapper's own line (matched case-insensitively), plus the label when `label` is given. Other headers stay. */
function withProjectHeader(headers: unknown, label: string | undefined): Record<string, unknown> | undefined {
  const kept: Record<string, unknown> = {};
  if (isRecord(headers)) for (const [name, value] of Object.entries(headers)) if (name.trim().toLowerCase() !== own()) kept[name] = value;
  if (label !== undefined) kept[PROJECT_HEADER] = label;
  return Object.keys(kept).length === 0 ? undefined : kept;
}

/**
 * Crush: sets `providers.<id>.extra_headers["X-AIS-Project"]` on every provider whose `base_url` is the gateway (and only there), after
 * removing the header from every provider. Pure: returns a new config and whether it differs from `config`.
 */
export function crushProjectHeaderConfig(
  config: Record<string, unknown>,
  label: string | undefined,
  isGateway: GatewayUrlTest,
): { config: Record<string, unknown>; changed: boolean } {
  if (!isRecord(config.providers)) return { config, changed: false };
  const providers: Record<string, unknown> = {};
  let changed = false;
  for (const [id, entry] of Object.entries(config.providers)) {
    if (!isRecord(entry)) {
      providers[id] = entry;
      continue;
    }
    const headers = withProjectHeader(entry.extra_headers, isGateway(entry.base_url) ? label : undefined);
    const { extra_headers: before, ...rest } = entry;
    const next = headers === undefined ? rest : { ...rest, extra_headers: headers };
    if (JSON.stringify(before ?? null) !== JSON.stringify(headers ?? null)) changed = true;
    providers[id] = next;
  }
  return changed ? { config: { ...config, providers }, changed } : { config, changed };
}

/**
 * OpenCode: the inline config (`OPENCODE_CONFIG_CONTENT`) with `provider.<id>.options.headers["X-AIS-Project"]` on every provider whose
 * `options.baseURL` is the gateway. The provider list comes from the identity's own `opencode.json` and from the inline config itself;
 * the inline config merges over the file, so only the header is added. The header is removed from every inline provider first.
 * Pure: returns the new inline config and whether it differs from `inline`.
 */
export function openCodeProjectConfig(
  fileConfig: Record<string, unknown> | undefined,
  inline: Record<string, unknown>,
  label: string | undefined,
  isGateway: GatewayUrlTest,
): { config: Record<string, unknown>; changed: boolean } {
  const fileProviders = isRecord(fileConfig?.provider) ? fileConfig.provider : {};
  const inlineProviders = isRecord(inline.provider) ? inline.provider : {};
  const providers: Record<string, unknown> = { ...inlineProviders };
  let changed = false;
  for (const id of new Set([...Object.keys(fileProviders), ...Object.keys(inlineProviders)])) {
    const fromFile = isRecord(fileProviders[id]) ? fileProviders[id] : {};
    const fromInline = isRecord(inlineProviders[id]) ? inlineProviders[id] : {};
    const fileOptions = isRecord(fromFile.options) ? fromFile.options : {};
    const inlineOptions = isRecord(fromInline.options) ? fromInline.options : {};
    const toGateway = isGateway(inlineOptions.baseURL ?? fileOptions.baseURL);
    // OpenCode merges the header maps of the file and the inline config, so the inline map holds only what this launch adds.
    const headers = withProjectHeader(inlineOptions.headers, toGateway ? label : undefined);
    if (JSON.stringify(inlineOptions.headers ?? null) === JSON.stringify(headers ?? null)) continue;
    const { headers: _before, ...restOptions } = inlineOptions;
    providers[id] = { ...fromInline, options: headers === undefined ? restOptions : { ...restOptions, headers } };
    changed = true;
  }
  return changed ? { config: { ...inline, provider: providers }, changed } : { config: inline, changed };
}

/** Reads and parses a JSON object file, or undefined when it is missing or not an object. */
async function readJsonObject(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The identity's own OpenCode config file (`opencode.json`), for the provider list. Undefined when there is none. */
export async function readOpenCodeFileConfig(configDir: string): Promise<Record<string, unknown> | undefined> {
  return (await readJsonObject(join(configDir, "opencode.json"))) ?? (await readJsonObject(join(configDir, "opencode.jsonc")));
}

/**
 * Crush launch: writes the header into the identity's `crush.json` (the folder `CRUSH_GLOBAL_CONFIG` names) only when the file changes,
 * atomically and with the file's own mode (the file holds a key). A missing or unreadable file is left alone: the launch never fails for
 * a label. Several launches of one identity share the file, so the newest launch sets the label; a launch with no label removes it.
 */
export async function applyCrushProjectHeader(configDir: string, label: string | undefined, isGateway: GatewayUrlTest): Promise<boolean> {
  const path = join(configDir, "crush.json");
  const existing = await readJsonObject(path);
  if (existing === undefined) return false;
  const next = crushProjectHeaderConfig(existing, label, isGateway);
  if (!next.changed) return false;
  try {
    const mode = (await stat(path)).mode & 0o777;
    const temporary = join(dirname(path), `.crush.json.tmp-${process.pid}-${crypto.randomUUID()}`);
    await writeFile(temporary, `${JSON.stringify(next.config, null, 2)}\n`, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
    return true;
  } catch {
    return false;
  }
}
