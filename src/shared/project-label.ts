import { originUrlOfFolder } from "./git-remote.ts";
import { openCodeProjectConfig, type GatewayUrlTest } from "./project-headers.ts";

/**
 * The project label a launch reports to the AI Gateway: the repository's `org/repo` from the git remote of the working folder, nothing else.
 * No host, no path, no home folder. The gateway applies the same check, so free text never reaches the ledger.
 *
 * What is allowed: 2 to 3 segments of `[A-Za-z0-9._-]` (3 so a GitLab subgroup `group/sub/repo` still works). The label is lower case, so one
 * repository gives one row whatever the case of its remote. The launch is stricter than the gateway about where a label comes from, because a
 * remote can be a filesystem path (`host:/home/user/x.git`) and a path must never become a label: see `labelFromRemoteUrl`.
 */

/** Request header the wrappers send. */
export const PROJECT_HEADER = "X-AIS-Project";
/** Pod override: a parent (an agent pod) may set the label itself. The launch reads it and nothing else sets it. */
export const PROJECT_ENV = "AIS_PROJECT_LABEL";
/** Carries the label to Codex's `env_http_headers`. Its own name, so a nested launch never reads it as the pod override. */
export const PROJECT_SENT_ENV = "AIS_PROJECT_HEADER_VALUE";

const ORG_SEGMENT = "(?!\\.)[A-Za-z0-9._-]{1,100}";
const REPO_SEGMENT = "(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}|\\.[A-Za-z0-9_-][A-Za-z0-9._-]{0,98})";
const SHAPE = new RegExp(`^${ORG_SEGMENT}(?:/${ORG_SEGMENT})?/${REPO_SEGMENT}$`);
const GARBAGE_REPO_SUFFIX = /\.(?:md|txt|patch|tf)$/u;
// A documentation path segment (`.../creating-and-managing-repositories/<page>`) is never an owner or a repository.
const DOC_SEGMENT = "creating-and-managing-repositories";
// A tooling folder, never a repository: `node_modules` and its copies (`node_modules.new`), and a `.gitignore` file.
const isToolingSegment = (part: string): boolean => part === "node_modules" || part.startsWith("node_modules.") || part === ".gitignore" || part === DOC_SEGMENT;
const INTERNAL_DOT_REPOS = new Set([".git", ".data", ".claude", ".agents", ".base", ".worktrees", "node_modules"]);
// A host or registry name (`registry.example.invalid/image`) is not an owner: owners hold no dot.
const HOST_LIKE_ORG = /\./u;

/**
 * The lower-case label when `value` has the shape `org/repo` (2 to 3 segments), else undefined. With `knowledge`, a label of an
 * inferred source must also be plausible (`isPlausibleLabel`); a header or git-remote label is checked without it.
 */
export function validProjectLabel(value: unknown, knowledge?: ProjectKnowledge): string | undefined {
  if (typeof value !== "string") return undefined;
  // Lower-case first, so `Org/Repo.GIT` strips the suffix like `org/repo.git` does.
  let text = value.trim().toLowerCase();
  // A remote-style name keeps one label per repository: `org/repo.git` is `org/repo` (a bare `.git` folder stays rejected below).
  if (text.length > 4 && text.endsWith(".git") && !text.endsWith("/.git")) text = text.slice(0, -4);
  if (text.length > 310 || !SHAPE.test(text)) return undefined;
  const parts = text.split("/");
  const repo = parts[parts.length - 1]!.toLowerCase();
  if (
    parts.some((part) => part === ".." || isToolingSegment(part.toLowerCase())) ||
    HOST_LIKE_ORG.test(parts[0]!) ||
    repo.endsWith("-") ||
    GARBAGE_REPO_SUFFIX.test(repo) ||
    INTERNAL_DOT_REPOS.has(repo)
  ) {
    return undefined;
  }
  const label = text.toLowerCase();
  return isPlausibleLabel(label, knowledge) ? label : undefined;
}

/**
 * The label of a git remote url, or undefined when the remote is not a hosted repository. Never a filesystem path:
 *  - a `file:` url, a url with a backslash, and a single-letter host (a Windows drive such as `C:/work/x`) give none;
 *  - an scp-like remote whose path starts with `/` or `~` (`user@host:/home/user/x.git`) gives none;
 *  - `ssh://` and scp-like remotes give a label only for exactly `org/repo` (a deeper path is a folder, not a group);
 *  - `https://`, `http://` and `git://` allow one subgroup (`group/sub/repo`).
 */
export function labelFromRemoteUrl(raw: string): string | undefined {
  const url = raw.trim();
  if (url === "" || url.includes("\\")) return undefined;
  let scheme: string;
  let host: string;
  let path: string;
  const schemed = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]*)(?::\d+)?\/(.+)$/i.exec(url);
  if (schemed) {
    scheme = schemed[1]!.toLowerCase();
    host = schemed[2]!;
    path = schemed[3]!;
  } else {
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(url);
    if (!scp) return undefined;
    scheme = "scp";
    host = scp[1]!;
    path = scp[2]!;
    if (path.startsWith("/") || path.startsWith("~")) return undefined;
  }
  if (scheme === "file" || host.length < 2) return undefined;
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((part) => part.length > 0);
  const max = scheme === "https" || scheme === "http" || scheme === "git" ? 3 : 2;
  if (segments.length < 2 || segments.length > max || segments.some((part) => part.startsWith("~") || part === "." || part === "..")) return undefined;
  return validProjectLabel(segments.join("/"));
}

/** The label of a launch: a valid `AIS_PROJECT_LABEL` (the pod override), else the git remote of `cwd`, else undefined. Never throws. */
export function projectLabelForLaunch(cwd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const inherited = validProjectLabel(env[PROJECT_ENV]);
  if (inherited) return inherited;
  try {
    const url = originUrlOfFolder(cwd);
    return url ? labelFromRemoteUrl(url) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Claude Code reads extra request headers from `ANTHROPIC_CUSTOM_HEADERS` (one `Name: value` per line). Returns the value with the wrapper's own
 * line replaced: removed first, then added when `label` is given. The caller's other lines stay as they are. Undefined when nothing is left.
 */
export function claudeProjectHeaders(label: string | undefined, existing: string | undefined): string | undefined {
  const own = PROJECT_HEADER.toLowerCase();
  // The name is the text before the first colon, trimmed and lower-cased, so a hand-written `x-ais-PROJECT : a/b` is also removed.
  const isOwn = (line: string): boolean => line.slice(0, Math.max(0, line.indexOf(":"))).trim().toLowerCase() === own;
  const kept = (existing ?? "").split(/\r?\n/).filter((line) => line.trim() !== "" && !isOwn(line));
  const lines = label === undefined ? kept : [...kept, `${PROJECT_HEADER}: ${label}`];
  return lines.length === 0 ? undefined : lines.join("\n");
}

/**
 * `-c` arguments that make Codex send the header from `PROJECT_SENT_ENV`. Only for a folder whose config already has the gateway provider,
 * and not when the config sets its own `env_http_headers` (inline or as a sub-table): the user's headers are never replaced.
 */
export function codexProjectArgs(configText: string | undefined, provider = "ais-gateway"): string[] {
  if (configText === undefined) return [];
  const name = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const table = new RegExp(`^\\s*\\[\\s*model_providers\\.${name}\\s*\\]`, "m");
  const headersTable = new RegExp(`^\\s*\\[\\s*model_providers\\.${name}\\.env_http_headers\\s*\\]`, "m");
  if (!table.test(configText) || headersTable.test(configText) || /^\s*env_http_headers\s*=/m.test(configText)) return [];
  return ["-c", `model_providers.${provider}.env_http_headers={"${PROJECT_HEADER}"="${PROJECT_SENT_ENV}"}`];
}

/**
 * What a launch adds so gateway traffic carries the label, and removes so a provider never sees it. The label goes to the gateway only:
 * Claude needs a gateway-routed folder, Codex needs the gateway provider in the folder's `config.toml`. On EVERY Claude launch the wrapper's own
 * header line is first removed from the inherited `ANTHROPIC_CUSTOM_HEADERS` (a parent's label never leaks to a provider or to another
 * repository), then added again only for a routed launch with a label. An env value of undefined unsets the variable.
 */
export function projectLaunchAdditions(input: {
  tool: string;
  label: string | undefined;
  /** Claude: the folder sends its traffic to the AIS gateway. */
  claudeRouted?: boolean;
  /** Codex: the text of the folder's `config.toml`, when it could be read. */
  codexConfig?: string | undefined;
  /** OpenCode: the parsed `opencode.json` of the folder (its provider list), when it could be read. */
  opencodeConfig?: Record<string, unknown> | undefined;
  /** OpenCode: tells the gateway base URL from a provider URL. Without it no OpenCode header is added. */
  isGatewayUrl?: GatewayUrlTest;
  env?: Record<string, string | undefined>;
}): { env: Record<string, string | undefined>; args: string[] } {
  if (input.tool === "claude") {
    const inherited = (input.env ?? process.env).ANTHROPIC_CUSTOM_HEADERS;
    const merged = claudeProjectHeaders(input.claudeRouted === true ? input.label : undefined, inherited);
    return { env: merged === inherited ? {} : { ANTHROPIC_CUSTOM_HEADERS: merged }, args: [] };
  }
  // Every other tool: a Claude parent left its label in the inherited value, and the pi bundle (an Anthropic SDK client) sends each line of
  // it as a request header, to a provider when the login is direct. So the wrapper's own line is removed here too, and the variable is
  // unset when no line remains. The caller's other lines stay.
  const env = input.env ?? process.env;
  const out: Record<string, string | undefined> = {};
  const headers = env.ANTHROPIC_CUSTOM_HEADERS;
  const cleaned = claudeProjectHeaders(undefined, headers);
  if (cleaned !== headers) out.ANTHROPIC_CUSTOM_HEADERS = cleaned;
  // The Codex header variable of a parent is never passed on: only a Codex launch that sets the `-c` override gets one, with its own label.
  const args = input.tool === "codex" && input.label !== undefined ? codexProjectArgs(input.codexConfig) : [];
  if (args.length > 0) out[PROJECT_SENT_ENV] = input.label;
  else if (env[PROJECT_SENT_ENV] !== undefined) out[PROJECT_SENT_ENV] = undefined;
  // OpenCode reads provider headers from its config: the inline config (`OPENCODE_CONFIG_CONTENT`) carries the label on gateway providers only.
  if (input.tool === "opencode" && input.isGatewayUrl !== undefined) {
    let inline: Record<string, unknown> | undefined = {};
    const inherited = env.OPENCODE_CONFIG_CONTENT;
    if (inherited?.trim()) {
      try {
        const parsed: unknown = JSON.parse(inherited);
        inline = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
      } catch {
        inline = undefined; // Not JSON: the memory projection reports it; the label never rewrites it.
      }
    }
    if (inline !== undefined) {
      const next = openCodeProjectConfig(input.opencodeConfig, inline, input.label, input.isGatewayUrl);
      if (next.changed) out.OPENCODE_CONFIG_CONTENT = JSON.stringify(next.config);
    }
  }
  return { env: out, args };
}

/**
 * What the gateway knows for sure about owners and repositories, from explicit evidence only: the `X-AIS-Project` header of live
 * requests, git remotes, app default projects and canonical `repositories/<org>/<repo>` paths. Never from rolled-up or inferred labels.
 */
export interface ProjectKnowledge {
  /** Lower-case owners seen in explicit labels. */
  knownOrgs?: ReadonlySet<string>;
  /** Lower-case `org/repo` labels reported explicitly (header or git remote). They are never judged by shape. */
  explicitLabels?: ReadonlySet<string>;
}

// Folders that name a part of a repository (or of a container image), never a repository, unless the owner is a known one.
const GENERIC_FOLDERS = new Set([
  "apps", "app", "packages", "services", "src", "lib", "libs", "docs", "doc", "test", "tests", "scripts", "tools", "examples", "web", "api",
  "server", "client", "internal", "cmd", "pkg", "build", "dist", "public", "assets", "config", "configs", "bin", "vendor", "modules",
  "plugins", "crates", "infra", "deploy", "charts", "images",
]);
// Owners that are container or package registry prefixes (`library/nginx`), never an account of this project.
const REGISTRY_ORGS = new Set(["library", "docker", "ghcr", "quay", "gcr", "mcr", "registry", "registry-1", "dockerhub"]);
const FILE_LIKE_REPO = /\.(?:ya?ml|json|jsonc|lock|lockb|toml|npmrc|env|log|md|txt)$/u;
const FILE_REPO_NAMES = new Set(["bun.lock", "bun.lockb", ".npmrc", ".env", ".gitignore", "package.json", "tsconfig.json"]);

/**
 * True when `org` can own a repository. A known owner always can. Otherwise a digit-only name, a dot-prefixed name and a registry prefix
 * (`library`, `ghcr`, ...) cannot: they come from folder names and image names, not from accounts.
 */
export function isPlausibleOrg(org: string, knownOrgs?: ReadonlySet<string>): boolean {
  const name = org.trim().toLowerCase();
  if (name === "") return false;
  if (knownOrgs?.has(name) === true) return true;
  return !/^\d+$/u.test(name) && !name.startsWith(".") && !REGISTRY_ORGS.has(name);
}

/**
 * Judges a normalised label by the junk shapes of folder names. Without `knowledge` nothing is judged (a header label is always accepted).
 * An explicit label always passes. Otherwise the owner must be plausible, the repo must not be a dot-prefixed tooling folder (`.next`,
 * `.codex`) or a file name (`bun.lock`, `ci.yaml`), and a generic folder (`apps`, `packages`) is a repo only under a known owner.
 */
export function isPlausibleLabel(label: string, knowledge?: ProjectKnowledge): boolean {
  if (knowledge === undefined) return true;
  if (knowledge.explicitLabels?.has(label) === true) return true;
  const parts = label.split("/");
  const org = parts[0] ?? "";
  const repo = parts[parts.length - 1] ?? "";
  if (!isPlausibleOrg(org, knowledge.knownOrgs)) return false;
  if (repo.startsWith(".") || FILE_LIKE_REPO.test(repo) || FILE_REPO_NAMES.has(repo)) return false;
  if (GENERIC_FOLDERS.has(repo) && knowledge.knownOrgs?.has(org) !== true) return false;
  return true;
}
