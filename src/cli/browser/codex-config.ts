import { applyBlock, hasForeignEntry, stripBlock } from "../../browser/entry-file.ts";
import { codexBlock } from "../../browser/clients.ts";
import type { ParsedArgs } from "../args.ts";
import { runMcpConfig, type McpConfigDeps } from "./mcp-config.ts";

export { applyBlock, codexBlock, hasForeignEntry, stripBlock };

export interface CodexConfigDeps {
  gatewayUrl: McpConfigDeps["gatewayUrl"];
  aisBinary: McpConfigDeps["aisBinary"];
  /** Codex folders to manage when none are named. */
  defaultHomes: () => Promise<string[]>;
  out: McpConfigDeps["out"];
  registryDirs: McpConfigDeps["registryDirs"];
}

/**
 * `ais browser codex-config [<codex home>...] [--check] [--remove]`: the old name of `ais browser mcp-config --tool=codex`. It calls the
 * new command, so both write the same block.
 */
export async function runCodexConfig(homesArg: string[], flags: ParsedArgs["flags"], deps: Partial<CodexConfigDeps> = {}): Promise<boolean> {
  const { defaultHomes, ...rest } = deps;
  return runMcpConfig(homesArg, { ...flags, tool: "codex" }, { ...rest, ...(defaultHomes ? { defaultDirs: defaultHomes } : {}) });
}
