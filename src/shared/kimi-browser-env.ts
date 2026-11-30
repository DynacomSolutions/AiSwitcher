import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_REGISTRIES, BROWSER_TOKEN_FILE_ENV, IDENTITY_TOKEN_FILE, KIMI_TOKEN_ENV } from "../browser/clients.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import type { IdentitiesFile } from "../identities/types.ts";
import { identityForConfigDir } from "./browser-wiring.ts";

const isMissingFile = (e: unknown): boolean => (e as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

export interface KimiBrowserEnvDeps {
  /** Loads the Kimi registry. Default: the registry file of the Kimi tool. */
  loadFile?: () => Promise<IdentitiesFile>;
}

/**
 * Env for a Kimi launch outside the ACP relay. The `ais-browser` entry in `mcp.json` names the env var `AIS_BROWSER_AGENT_TOKEN`
 * (`bearerTokenEnvVar`): Kimi cannot read a token from a file. The value comes from the token file of the identity folder the launch
 * uses. The pod token file applies only when the folder maps to no registry identity (the same rule as the headers helper): a
 * registered identity with no token of its own gets no token, never the pod token. A value inherited from a parent is never passed on:
 * the key is always set, to the token or to `undefined` (unset), so a Kimi session never carries another identity's token.
 * The token never goes to argv.
 */
export async function kimiBrowserEnv(configDir: string, env: NodeJS.ProcessEnv = process.env, deps: KimiBrowserEnvDeps = {}): Promise<Record<string, string | undefined>> {
  const own = (await readFile(join(configDir, IDENTITY_TOKEN_FILE), "utf8").catch(() => "")).trim();
  if (own) return { [KIMI_TOKEN_ENV]: own };
  const podFile = env[BROWSER_TOKEN_FILE_ENV];
  if (podFile && !(await mapsToIdentity(configDir, deps))) {
    const token = (await readFile(podFile, "utf8").catch(() => "")).trim();
    if (token) return { [KIMI_TOKEN_ENV]: token };
  }
  return { [KIMI_TOKEN_ENV]: undefined };
}

/** True when the folder maps to a registered Kimi identity, or the registry cannot be read for another reason than a missing file. */
async function mapsToIdentity(configDir: string, deps: KimiBrowserEnvDeps): Promise<boolean> {
  try {
    const file = await (deps.loadFile ?? (() => loadIdentitiesFile(BROWSER_REGISTRIES.kimi.identitiesJsonPath)))();
    return identityForConfigDir(file, configDir) !== undefined;
  } catch (e) {
    return !isMissingFile(e);
  }
}
