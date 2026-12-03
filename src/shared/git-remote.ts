import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

/**
 * Pure file reads that find the git remote of a folder: no git process, so a wrapper can call it at launch.
 * The nearest real git dir wins: a working tree's `.git`, a linked worktree's `gitdir:` file, or a bare repository.
 */

export interface ParsedRemote {
  host: string;
  repo: string;
  org: string;
}

/** Parses https://, ssh://, git:// and scp-like (user@host:owner/name) remotes. */
export function parseRemoteUrl(raw: string): ParsedRemote | undefined {
  const url = raw.trim();
  let host: string | undefined;
  let path: string | undefined;
  const schemed = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url);
  if (schemed) {
    host = schemed[1];
    path = schemed[2];
  } else {
    const scp = /^(?:[^@/\s]+@)?([^/:\s]+):(?!\/\/)\/?(.+)$/.exec(url);
    if (scp) {
      host = scp[1];
      path = scp[2];
    }
  }
  if (!host || !path) return undefined;
  const segments = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter((part) => part.length > 0);
  if (segments.length < 2) return undefined;
  const name = segments[segments.length - 1]!;
  const org = segments.slice(0, -1).join("/");
  return { host, repo: `${org}/${name}`, org };
}

/** First `[remote "origin"] url` of a git config file's text. */
export function originUrlFromConfig(text: string): string | undefined {
  let inOrigin = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]/.test(line);
      continue;
    }
    if (!inOrigin) continue;
    const match = /^url\s*=\s*(.+)$/.exec(line);
    if (match) return match[1]!.trim();
  }
  return undefined;
}

export function readTextOrUndefined(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

export function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** A real git dir holds HEAD and objects (or a commondir pointing at them);
 * a stray empty `.git` folder must not capture every directory below it. */
export function isGitDir(dir: string): boolean {
  return isFile(join(dir, "HEAD")) && (isDirectory(join(dir, "objects")) || isFile(join(dir, "commondir")));
}

/** The git dir behind a working-tree root's `.git` entry: the folder itself,
 * or the target of a worktree's `gitdir:` file. Undefined when it is not a
 * real git dir. */
export function gitDirOf(dotGit: string, root: string): string | undefined {
  if (isDirectory(dotGit)) return isGitDir(dotGit) ? dotGit : undefined;
  const match = /^gitdir:\s*(.+)$/m.exec(readTextOrUndefined(dotGit) ?? "");
  if (!match) return undefined;
  const target = match[1]!.trim();
  const gitDir = isAbsolute(target) ? target : resolvePath(root, target);
  return isGitDir(gitDir) ? gitDir : undefined;
}

/** The shared config of a git dir (a linked worktree's sits behind `commondir`). */
export function gitConfigPath(gitDir: string): string {
  const common = readTextOrUndefined(join(gitDir, "commondir"))?.trim();
  const commonDir = common ? (isAbsolute(common) ? common : resolvePath(gitDir, common)) : gitDir;
  return join(commonDir, "config");
}

/** The raw `origin` url of the nearest git dir at or above `cwd`, or undefined (no repository, no origin, or an unreadable path). */
export function originUrlOfFolder(cwd: string): string | undefined {
  if (cwd === "" || !isAbsolute(cwd)) return undefined;
  let dir = cwd;
  for (;;) {
    const dotGit = join(dir, ".git");
    const gitDir = isFile(dotGit) || isDirectory(dotGit) ? gitDirOf(dotGit, dir) : undefined;
    const found = gitDir ?? (isGitDir(dir) && isFile(join(dir, "config")) ? dir : undefined);
    if (found) return originUrlFromConfig(readTextOrUndefined(gitConfigPath(found)) ?? "");
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** The parsed `origin` remote of the folder (the loose parser of the usage reports). The project label uses its own strict parser. */
export function remoteOfFolder(cwd: string): ParsedRemote | undefined {
  const url = originUrlOfFolder(cwd);
  return url ? parseRemoteUrl(url) : undefined;
}
