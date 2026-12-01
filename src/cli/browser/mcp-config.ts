import { chmod, lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { BROWSER_CLIENTS, BROWSER_REGISTRIES, BROWSER_TOKEN_FILE_ENV, IDENTITY_TOKEN_FILE, fileClients, type BrowserTool, type FileClient, type FileEntry } from "../../browser/clients.ts";
import { CODEX_MARKERS, applyBlock, applyJsonEntry, hasForeignEntry } from "../../browser/entry-file.ts";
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
  /** The config folders of the identities in a provider's registry. A named folder belongs to a provider when it is one of these. */
  registryDirs: (provider: BrowserTool) => Promise<string[]>;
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

async function registryDirs(provider: BrowserTool): Promise<string[]> {
  const cfg = BROWSER_REGISTRIES[provider];
  if (!cfg) return [];
  try {
    return (await loadIdentitiesFile(cfg.identitiesJsonPath)).identities.map((i) => expandPath(i.configDir));
  } catch {
    return [];
  }
}

const norm = (dir: string): string => resolve(expandPath(dir)).replace(/\/+$/, "") || "/";

const defaults = (): McpConfigDeps => ({
  gatewayUrl: async () => process.env.AIS_GATEWAY_PROXY_URL || (await readSecretsKey("AIS_GATEWAY_PROXY_URL")),
  aisBinary: resolveInstalledAisBinary,
  defaultDirs,
  registryDirs,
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
 * A named folder must belong to the tool: a T3 instance folder of that provider, or a config folder in its identity registry (in a pod with one
 * `--tool`, any folder that is no T3 folder of another provider). Otherwise the command stops with a usage error before it writes anything.
 * With `--tool=all`, each client applies only to the folders of its own provider. Returns false when `--check` finds a file that is not set up, or a file is skipped.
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
  // A named folder belongs to a provider when it is a T3 instance id of that provider, or a config folder in that provider's registry.
  // In a pod with one --tool there is no registry: the caller named the tool, so a folder that is no T3 id of another provider is trusted.
  const registries = new Map<BrowserTool, string[]>();
  const owns = async (dir: string, provider: BrowserTool): Promise<boolean> => {
    const t3 = parseInstanceId(basename(norm(dir)))?.provider;
    if (t3 !== undefined) return t3 === provider;
    if (pod && tools.length === 1) return true;
    if (!registries.has(provider)) registries.set(provider, (await d.registryDirs(provider)).map(norm));
    return registries.get(provider)!.includes(norm(dir));
  };
  const named = foldersArg.map(expandPath);
  if (named.length > 0 && pod && tools.length > 1) throw new CliUsageError("--pod needs one --tool=<provider>, not all");
  // Check every named folder before anything is written: a wrong folder stops the whole command.
  const owners = new Map<string, BrowserTool[]>();
  for (const dir of named) {
    const mine: BrowserTool[] = [];
    for (const t of tools) if (await owns(dir, t)) mine.push(t);
    if (mine.length === 0) {
      throw new CliUsageError(`The folder ${dir} does not belong to ${toolFlag === "all" ? "any provider" : `--tool=${toolFlag}`}: it is not a T3 instance folder of ${toolFlag === "all" ? "a provider" : "that provider"} and not a config folder in ${toolFlag === "all" ? "a" : "its"} identity registry`);
    }
    owners.set(dir, mine);
  }
  let ok = true;
  let any = false;
  for (const client of clients) {
    const dirs = named.length > 0 ? named.filter((dir) => owners.get(dir)!.includes(client.provider)) : await d.defaultDirs(client);
    for (const dir of dirs) {
      any = true;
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
      // A client that loads the token file with its config (OpenCode) can fail to start on a missing file. No file, no entry: a warning, and an
      // entry of ours from an earlier run is removed, because it would point at the missing file. `--check` only reports.
      let removing = remove;
      if (client.tokenFileLoadedAtConfig && !remove && !(await readTokenText(tokenFile))) {
        d.out(`${dir}  warning: no token file at ${tokenFile}, so no ais-browser entry for ${client.id}${check ? "" : " (an earlier entry of ours is removed)"}`);
        ok = false;
        if (check) continue;
        removing = true;
      }
      const entry = removing ? undefined : client.render({ gateway: gateway ?? "", ais, dir, tokenFile, tokenFileExplicit: explicitToken !== undefined, ...(token ? { token } : {}) });
      for (const target of client.targets(dir, d.home(), pod)) {
        if (!(await writeTarget(target, entry, client, { check, remove: removing }, d.out))) ok = false;
      }
    }
  }
  if (!any && named.length > 0) d.out("nothing to write for the named folders: their providers need no config file");
  if (!any && named.length === 0) throw new CliUsageError(`No folders found for ${toolFlag}. Pass the folders: ais browser mcp-config --tool=${toolFlag} <folder>...`);
  return ok;
}

/** The new text of one config file, or a reason to leave it alone. */
function nextText(text: string, entry: FileEntry | undefined, client: FileClient): { text: string } | { skip: string } {
  if (client.format === "toml") {
    const markers = client.markers ?? CODEX_MARKERS;
    // Removing touches only this client's own block, so another entry in the file is no reason to skip.
    if (entry !== undefined && hasForeignEntry(text, markers)) return { skip: "file has its own ais-browser entry" };
    return { text: applyBlock(text, entry?.format === "toml" ? entry.block : undefined, markers) };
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
