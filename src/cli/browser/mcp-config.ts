import { chmod, lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { BROWSER_CLIENTS, BROWSER_REGISTRIES, BROWSER_TOKEN_FILE_ENV, IDENTITY_TOKEN_FILE, fileClients, type BrowserTool, type FileClient, type FileEntry } from "../../browser/clients.ts";
import { applyBlock, applyJsonEntry, hasForeignEntry } from "../../browser/entry-file.ts";
import { GATEWAY_PROVIDERS } from "../../gateway/types.ts";
import { expandPath } from "../../identities/match.ts";
import { loadIdentitiesFile } from "../../identities/store.ts";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { resolveInstalledAisBinary } from "../../sync/background.ts";
import { parseInstanceId } from "../../t3/instances/plan.ts";
import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { readSecretsKey } from "../gateway/secrets-file.ts";

export interface McpConfigDeps {
  gatewayUrl: () => Promise<string | undefined>;
  aisBinary: () => string | undefined;
  /** Folders to manage for a client when none are named. */
  defaultDirs: (client: FileClient) => Promise<string[]>;
  out: (line: string) => void;
  /** The user's home (the second agy path in a pod). */
  home: () => string;
  env: NodeJS.ProcessEnv;
}

/** A Codex folder exists and holds a Codex file or folder. Never create config.toml elsewhere. */
async function isCodexFolder(home: string): Promise<boolean> {
  for (const f of ["config.toml", "auth.json", "sessions"]) if (await stat(join(home, f)).then(() => true, () => false)) return true;
  return false;
}

const isDir = (dir: string): Promise<boolean> => stat(dir).then((s) => s.isDirectory(), () => false);

async function defaultDirs(client: FileClient): Promise<string[]> {
  const dirs: string[] = [];
  const cfg = BROWSER_REGISTRIES[client.provider];
  if (cfg) {
    try {
      for (const i of (await loadIdentitiesFile(cfg.identitiesJsonPath)).identities) if (!i.retired) dirs.push(expandPath(i.configDir));
    } catch { /* no registry */ }
  }
  if (client.t3Prefix) {
    try {
      const dir = join(t3Paths().t3Home, "gateway");
      for (const name of await readdir(dir)) if (name.startsWith(client.t3Prefix) && parseInstanceId(name)?.provider === client.provider) dirs.push(join(dir, name));
    } catch { /* no T3 */ }
  }
  return [...new Set(dirs)];
}

const defaults = (): McpConfigDeps => ({
  gatewayUrl: async () => process.env.AIS_GATEWAY_PROXY_URL || (await readSecretsKey("AIS_GATEWAY_PROXY_URL")),
  aisBinary: resolveInstalledAisBinary,
  defaultDirs,
  out: (l) => console.info(l),
  home: homedir,
  env: process.env,
});

const readTokenText = async (file: string): Promise<string | undefined> => (await readFile(file, "utf8").catch(() => "")).trim() || undefined;

/**
 * `ais browser mcp-config --tool=<provider>|all [<folder>...] [--check] [--remove] [--pod] [--token-file=<path>] [--gateway=<url>]`: writes (or
 * removes) the `ais-browser` MCP server in the config files of agent folders, in the shape each client reads (src/browser/clients.ts).
 * It writes no token, except for a client that cannot read a file or env var (agy): that file is mode 0600.
 * Without folders it manages the folders of the tool's identity registry and the T3 gateway folders of the tool.
 * `--pod`: the folders are named and are created when missing, and the token file defaults to `AIS_BROWSER_AGENT_TOKEN_FILE`.
 * A folder of another provider is skipped. Returns false when `--check` finds a file that is not set up, or a file is skipped.
 */
export async function runMcpConfig(foldersArg: string[], flags: ParsedArgs["flags"], deps: Partial<McpConfigDeps> = {}): Promise<boolean> {
  const d = { ...defaults(), ...deps };
  const check = boolFlag(flags, "check");
  const remove = boolFlag(flags, "remove");
  const pod = boolFlag(flags, "pod");
  const toolFlag = stringFlag(flags, "tool") ?? "codex";
  const tools: BrowserTool[] = toolFlag === "all" ? [...GATEWAY_PROVIDERS] : (GATEWAY_PROVIDERS as readonly string[]).includes(toolFlag) ? [toolFlag as BrowserTool] : [];
  if (tools.length === 0) throw new CliUsageError(`Invalid --tool="${toolFlag}": use one of ${GATEWAY_PROVIDERS.join("|")}|all`);
  const clients = tools.flatMap(fileClients);
  if (clients.length === 0) {
    d.out(`nothing to write for ${toolFlag}: ${tools.flatMap((t) => BROWSER_CLIENTS[t].map((c) => `${c.id} (${c.kind})`)).join(", ")} need no config file`);
    return true;
  }
  const gateway = remove ? "" : (stringFlag(flags, "gateway") ?? (await d.gatewayUrl()));
  if (!remove && !gateway) throw new CliUsageError("AIS_GATEWAY_PROXY_URL is not set (env or ~/.secrets), and no --gateway=<url> was given");
  const explicitToken = stringFlag(flags, "token-file") ?? (pod ? d.env[BROWSER_TOKEN_FILE_ENV] : undefined);
  const ais = d.aisBinary() ?? "ais";
  let ok = true;
  let any = false;
  for (const client of clients) {
    const named = foldersArg.map(expandPath);
    const dirs = named.length > 0 ? named : await d.defaultDirs(client);
    for (const dir of dirs) {
      any = true;
      const folderOwner = parseInstanceId(basename(dir.replace(/\/+$/, "")))?.provider;
      if (folderOwner !== undefined && folderOwner !== client.provider) {
        d.out(`${dir}  skipped for ${client.id}: the folder belongs to ${folderOwner}`);
        ok = false;
        continue;
      }
      if (!pod && !(await (client.id === "codex" ? isCodexFolder(dir) : isDir(dir)))) {
        d.out(`${dir}  skipped for ${client.id}: ${client.id === "codex" ? "not a Codex folder (missing, or no config.toml, auth.json or sessions)" : "the folder does not exist"}`);
        ok = false;
        continue;
      }
      const tokenFile = explicitToken ? expandPath(explicitToken) : join(dir, IDENTITY_TOKEN_FILE);
      let token: string | undefined;
      if (client.needsToken && !remove) {
        token = await readTokenText(tokenFile);
        if (!token) {
          d.out(`${dir}  skipped for ${client.id}: no token file at ${tokenFile}`);
          ok = false;
          continue;
        }
      }
      const entry = remove ? undefined : client.render({ gateway: gateway ?? "", ais, dir, tokenFile, tokenFileExplicit: explicitToken !== undefined, ...(token ? { token } : {}) });
      for (const target of client.targets(dir, d.home(), pod)) {
        if (!(await writeTarget(target, entry, client, { check, remove }, d.out))) ok = false;
      }
    }
  }
  if (!any) throw new CliUsageError(`No folders found for ${toolFlag}. Pass the folders: ais browser mcp-config --tool=${toolFlag} <folder>...`);
  return ok;
}

/** The new text of one config file, or a reason to leave it alone. */
function nextText(text: string, entry: FileEntry | undefined, client: FileClient): { text: string } | { skip: string } {
  if (client.format === "toml") {
    if (hasForeignEntry(text)) return { skip: "file has its own ais-browser entry" };
    return { text: applyBlock(text, entry?.format === "toml" ? entry.block : undefined) };
  }
  try {
    const edit = applyJsonEntry(text, client.jsonPath!, entry?.format === "json" ? entry.value : undefined);
    return edit.foreign ? { skip: "file has its own ais-browser entry" } : { text: edit.text };
  } catch {
    return { skip: "the file is not JSON the command can edit" };
  }
}

async function writeTarget(path: string, entry: FileEntry | undefined, client: FileClient, o: { check: boolean; remove: boolean }, out: (l: string) => void): Promise<boolean> {
  let text = "";
  let mode = 0o600;
  // A symlinked config file (a dotfiles setup) is never replaced by a plain file.
  if (await lstat(path).then((l) => l.isSymbolicLink(), () => false)) {
    out(`${path}  skipped: the file is a symlink`);
    return false;
  }
  try {
    text = await readFile(path, "utf8");
    mode = (await stat(path)).mode & 0o777;
    // A file that holds a token is never wider than 0600.
    if (client.needsToken) mode &= 0o600;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      out(`${path}  skipped: cannot read the file`);
      return false;
    }
  }
  const next = nextText(text, entry, client);
  if ("skip" in next) {
    out(`${path}  skipped: ${next.skip}`);
    return false;
  }
  const same = next.text === text;
  if (o.check || same) {
    out(`${path}  ${o.remove ? (same ? "not set up" : "set up") : same ? "set up" : "NOT set up"}`);
    return !(o.check && !same);
  }
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp.${process.pid}`;
    await writeFile(tmp, next.text, { mode });
    await chmod(tmp, mode);
    await rename(tmp, path);
    out(`${path}  ${o.remove ? "removed" : "written"}`);
    return true;
  } catch {
    out(`${path}  skipped: cannot write the file`);
    return false;
  }
}
