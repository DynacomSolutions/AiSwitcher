// The AIS web search plugin of every OpenCode T3 instance (mo-kfir16). The plugin source is one file,
// `opencode-websearch-plugin.js`. It is embedded here as raw text (Bun `type: "text"` import), so a compiled `ais` carries it, and
// every T3 instance sync writes it into `<instance folder>/plugins/`. OpenCode loads that folder on start. Cluster pods do not use
// the sync folder: their OpenCode runs with an identity folder from agent-runtime, so the ACP relay installs the same file there
// (`installOpencodeWebsearchPluginForRelay`). One writer serves both paths and no second copy of the file exists.
import { readFileSync } from "node:fs";
import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../identities/pool/fs.ts";
// eslint-disable-next-line
import pluginSourceModule from "./opencode-websearch-plugin.js" with { type: "text" };

// Bun returns the module namespace, not the text, when the same file is also imported as a module in the process (as the tests do).
const resolveSource = (): string => (typeof pluginSourceModule === "string" ? pluginSourceModule : readFileSync(join(import.meta.dir, "opencode-websearch-plugin.js"), "utf8"));

/** The plugin text this build ships. */
export const OPENCODE_WEBSEARCH_PLUGIN_SOURCE: string = resolveSource();
export const OPENCODE_WEBSEARCH_PLUGIN_FILE = "ais-websearch.js";

export const opencodeWebsearchPluginPath = (instanceFolder: string): string => join(instanceFolder, "plugins", OPENCODE_WEBSEARCH_PLUGIN_FILE);

/** Writes the plugin when it is missing or different. Returns true when the file changed (or would change under `check`). */
export async function installOpencodeWebsearchPlugin(instanceFolder: string, check: boolean): Promise<boolean> {
  const path = opencodeWebsearchPluginPath(instanceFolder);
  let have: string | undefined;
  try {
    have = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (have === OPENCODE_WEBSEARCH_PLUGIN_SOURCE && ((await stat(path)).mode & 0o777) === 0o644) return false;
  if (!check) {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, OPENCODE_WEBSEARCH_PLUGIN_SOURCE);
    await chmod(path, 0o644);
  }
  return true;
}

/** The folder OpenCode reads its config and plugins from, by its own rules: `OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. */
export function opencodeConfigDir(env: Readonly<Record<string, string | undefined>>): string {
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR;
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "opencode");
}

/**
 * The relay step for agent `opencode` (pods and hosts): installs the plugin into the folder this OpenCode will load, when missing or
 * different. A failure is logged and never stops the agent. Returns true when the file changed.
 */
export async function installOpencodeWebsearchPluginForRelay(env: Readonly<Record<string, string | undefined>>, log: (line: string) => void = (l) => process.stderr.write(`${l}\n`)): Promise<boolean> {
  try {
    return await installOpencodeWebsearchPlugin(opencodeConfigDir(env), false);
  } catch (e) {
    log(`ais __acp_relay: could not install the OpenCode web search plugin: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
