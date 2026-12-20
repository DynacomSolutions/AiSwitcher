// The AIS web search plugin of every OpenCode T3 instance (mo-kfir16). The plugin source is one file,
// `opencode-websearch-plugin.js`. It is embedded here as raw text (Bun `type: "text"` import), so a compiled `ais` carries it, and
// every T3 instance sync writes it into `<instance folder>/plugins/`. OpenCode loads that folder on start. The same sync runs on
// hosts and in agent pods, so this one writer serves both and no second copy exists.
import { readFileSync } from "node:fs";
import { chmod, mkdir, readFile, stat } from "node:fs/promises";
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
