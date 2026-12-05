import { constants } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { isGatewayAccessToken } from "../identities/claude-gateway-entry.ts";
import { openHomeDirectory, openParent } from "../live/safe-fs.ts";

const LOGIN_FILES = { claude: ".credentials.json", codex: "auth.json" } as const;
type Tool = keyof typeof LOGIN_FILES;

type LoginClass = "gateway-entry" | "vendor-refresh" | "no-oauth" | "unknown-oauth" | "placeholder" | "empty";
type FindingClass = LoginClass | "mcp-oauth-present" | "credential-variant" | "credential-file-symlink" |
  "tool-dir-symlink" | "identity-dir-symlink" | "unreadable";

export interface IdentityTreeFinding {
  tool: Tool;
  identity?: string;
  class: FindingClass;
  file?: string;
}

const MAX_FILE_BYTES = 1024 * 1024;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FAILING_CLASSES = new Set<FindingClass>([
  "vendor-refresh", "mcp-oauth-present", "credential-variant", "credential-file-symlink",
  "tool-dir-symlink", "identity-dir-symlink", "unreadable", "unknown-oauth",
]);

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function classifyLogin(tool: Tool, login: Record<string, unknown>): LoginClass {
  if (tool === "codex") {
    const refresh = asObject(login.tokens)?.refresh_token;
    if (refresh === "none") return "placeholder";
    return isNonEmptyString(refresh) ? "vendor-refresh" : "empty";
  }

  const oauth = asObject(login.claudeAiOauth);
  if (!oauth) return "no-oauth";
  if (isNonEmptyString(oauth.refreshToken)) return "vendor-refresh";
  if (oauth.refreshToken == null && isGatewayAccessToken(oauth.accessToken)) return "gateway-entry";
  return "unknown-oauth";
}

function isVariant(file: string, login: string): boolean {
  const name = file.startsWith(`.${login}.`) ? file.slice(1) : file;
  return name.startsWith(`${login}.`) &&
    (name.endsWith(".bak") || name.endsWith(".tmp") || name.startsWith(`${login}.pre-heal.`) || name.startsWith(`${login}.tmp-`));
}

async function inspectFile(tool: Tool, path: string, variant: boolean): Promise<FindingClass[]> {
  try {
    const listed = await lstat(path, { bigint: true });
    if (listed.isSymbolicLink()) return ["credential-file-symlink"];
    if (variant) return ["credential-variant"];
    if (!listed.isFile() || listed.size > MAX_FILE_BYTES) return ["unreadable"];

    const file = await open(path, FILE_FLAGS);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.dev !== listed.dev || before.ino !== listed.ino || before.size > MAX_FILE_BYTES) return ["unreadable"];

      const buffer = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) return ["unreadable"];
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return ["unreadable"];

      const login = asObject(JSON.parse(buffer.toString("utf8")));
      if (!login) return ["unreadable"];
      const classes: FindingClass[] = [classifyLogin(tool, login)];
      if (Object.hasOwn(login, "mcpOAuth")) classes.push("mcp-oauth-present");
      return classes;
    } finally {
      await file.close();
    }
  } catch (error) {
    return [(error as NodeJS.ErrnoException).code === "ELOOP" ? "credential-file-symlink" : "unreadable"];
  }
}

const directoryPath = (directory: FileHandle): string => `/proc/self/fd/${directory.fd}`;

async function openRoot(root: string): Promise<FileHandle> {
  const path = resolve(root);
  const base = await openHomeDirectory("/");
  if (path === "/") return base;
  try {
    const { dir, leaf } = await openParent(base, path.slice(1).split("/"), false);
    try {
      return await openHomeDirectory(`${directoryPath(dir)}/${leaf}`);
    } finally {
      if (dir !== base) await dir.close();
    }
  } finally {
    await base.close();
  }
}

async function* scanTool(tool: Tool, directory: FileHandle): AsyncGenerator<IdentityTreeFinding> {
  for (const identity of (await readdir(directoryPath(directory))).sort()) {
    const path = `${directoryPath(directory)}/${identity}`;
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      yield { tool, identity, class: "identity-dir-symlink" };
      continue;
    }
    if (!entry.isDirectory()) continue;
    const handle = await openHomeDirectory(path);
    try {
      const login = LOGIN_FILES[tool];
      for (const file of (await readdir(directoryPath(handle))).sort()) {
        const variant = isVariant(file, login);
        if (file !== login && !variant) continue;
        for (const classification of await inspectFile(tool, `${directoryPath(handle)}/${file}`, variant)) {
          yield { tool, identity, class: classification, ...(variant ? { file } : {}) };
        }
      }
    } finally {
      await handle.close();
    }
  }
}

/** Scan directory descriptors on Linux so an identity directory cannot redirect a login read. */
export async function checkIdentityTree(root: string): Promise<IdentityTreeFinding[]> {
  if (process.platform !== "linux") throw new Error("The identity tree check requires Linux");
  const directory = await openRoot(root);
  try {
    const findings: IdentityTreeFinding[] = [];
    const entries = await readdir(directoryPath(directory), { withFileTypes: true });
    let foundToolDirectory = false;
    for (const tool of Object.keys(LOGIN_FILES) as Tool[]) {
      if (!entries.some((entry) => entry.name === tool)) continue;
      const path = `${directoryPath(directory)}/${tool}`;
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) {
        findings.push({ tool, class: "tool-dir-symlink" });
        continue;
      }
      if (!entry.isDirectory()) continue;
      const handle = await openHomeDirectory(path);
      try {
        foundToolDirectory = true;
        for await (const finding of scanTool(tool, handle)) findings.push(finding);
      } finally {
        await handle.close();
      }
    }
    if (!foundToolDirectory && !findings.length) {
      throw Object.assign(new Error("The identity root has no Claude or Codex directory"), { code: "NO_TOOL_DIRECTORIES" });
    }
    return findings;
  } finally {
    await directory.close();
  }
}

export function identityTreeCheckExitCode(findings: readonly IdentityTreeFinding[]): number {
  return findings.some(({ class: classification }) => FAILING_CLASSES.has(classification)) ? 1 : 0;
}
