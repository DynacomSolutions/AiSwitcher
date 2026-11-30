import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_TOKEN_FILE_ENV, IDENTITY_TOKEN_FILE, KIMI_TOKEN_ENV } from "../browser/clients.ts";

/**
 * Env for a Kimi launch outside the ACP relay. The `ais-browser` entry in `mcp.json` names the env var `AIS_BROWSER_AGENT_TOKEN`
 * (`bearerTokenEnvVar`): Kimi cannot read a token from a file. The value comes from the token file of the identity folder the launch
 * uses, else from the pod token file. A value inherited from a parent is never passed on: the key is always set, to the token or to
 * `undefined` (unset), so a Kimi session never carries another identity's token. The token never goes to argv.
 */
export async function kimiBrowserEnv(configDir: string, env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string | undefined>> {
  for (const file of [join(configDir, IDENTITY_TOKEN_FILE), env[BROWSER_TOKEN_FILE_ENV]]) {
    if (!file) continue;
    const token = (await readFile(file, "utf8").catch(() => "")).trim();
    if (token) return { [KIMI_TOKEN_ENV]: token };
  }
  return { [KIMI_TOKEN_ENV]: undefined };
}
