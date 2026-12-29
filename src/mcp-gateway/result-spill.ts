import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { aisMcpGatewaySpillDir } from "../shared/ais-home.ts";
import { safeReason } from "./upstreams.ts";

export const MCP_GATEWAY_SPILL_DIR_ENV = "AIS_MCP_GATEWAY_SPILL_DIR";

const DARWIN_OS_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "sig",
  "signature",
  "auth",
]);
const CUT_NOTICE_RESERVE_BYTES = 160;

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/avif": "avif",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
  "audio/webm": "webm",
  "audio/flac": "flac",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "application/pdf": "pdf",
  "application/json": "json",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "text/csv": "csv",
  "text/xml": "xml",
  "application/xml": "xml",
};

function expandHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}

/** Resolves the spill directory for oversized MCP content parts as a normalized absolute path. */
export function resolveSpillDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const explicit = env[MCP_GATEWAY_SPILL_DIR_ENV]?.trim();
  if (explicit) return resolve(expandHome(explicit, home));
  return resolve(aisMcpGatewaySpillDir(home));
}

/** Maps a MIME type (ignoring parameters) to a safe file extension from a fixed allowlist. */
export function extensionForMimeType(mimeType: string | undefined, fallback: "bin" | "txt"): string {
  if (!mimeType) return fallback;
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[base] ?? fallback;
}

/** Sanitizes a server/tool label into a safe filename prefix (no slashes or leading dots). */
export function sanitizeSpillPrefix(label?: string): string {
  const cleaned = (label ?? "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);
  return cleaned || "mcp";
}

function safeResourceUri(uri: string): string {
  let cleaned = uri;
  try {
    const parsed = new URL(uri);
    let mutated = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      mutated = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "REDACTED");
        mutated = true;
      }
    }
    if (mutated) cleaned = parsed.toString();
  } catch {
    // Not a standard URL; fall through to token redaction.
  }
  return safeReason(cleaned).slice(0, 160);
}

function safeMimeLabel(mimeType: string | undefined): string {
  const base = mimeType ? mimeType.split(";", 1)[0]?.trim() : "";
  const cleaned = (base || "application/octet-stream").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").slice(0, 64);
  return cleaned || "application/octet-stream";
}

function decodeBase64Strict(data: string): Buffer | null {
  const stripped = data.replace(/\s+/g, "");
  if (stripped.length === 0) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(stripped)) return null;
  const buf = Buffer.from(stripped, "base64");
  if (buf.length === 0) return null;
  return buf;
}

/**
 * Truncates `text` so that `JSON.stringify({ type: "text", text })` fits inside `maxJsonBytes` UTF-8 bytes,
 * accounting for JSON escaping (newlines, quotes, backslashes, control characters) without splitting UTF-16 surrogates.
 */
function truncateTextToJsonBudget(text: string, maxJsonBytes: number): { type: "text"; text: string } | null {
  const emptyBytes = Buffer.byteLength(JSON.stringify({ type: "text", text: "" }));
  if (maxJsonBytes < emptyBytes) return null;
  if (Buffer.byteLength(JSON.stringify({ type: "text", text })) <= maxJsonBytes) {
    return { type: "text", text };
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const size = Buffer.byteLength(JSON.stringify({ type: "text", text: text.slice(0, mid) }));
    if (size <= maxJsonBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return { type: "text", text: text.slice(0, lo) };
}

async function ensureSafeSpillDir(rawDir: string): Promise<string> {
  const dir = resolve(rawDir);
  // Check every existing ancestor component before mkdir so trailing slashes and symlinked parents cannot bypass the guard.
  const { root } = parse(dir);
  const rel = dir.slice(root.length);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = await lstat(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (process.platform === "darwin" && DARWIN_OS_ROOT_SYMLINKS.has(cur)) continue;
      throw new Error("spill directory must be a real directory, not a symlink");
    }
    if (!st.isDirectory()) {
      throw new Error("spill directory path component is not a directory");
    }
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("spill directory must be a real directory, not a symlink");
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("spill directory must be owned by the current user");
    }
    if ((stat.mode & 0o077) !== 0) {
      await chmod(dir, 0o700);
    }
  }
  return dir;
}

/**
 * Atomically writes oversized binary/text content to a new `0600` file inside `spillDir` without following symlinks.
 */
export async function spillContentToFile(opts: {
  bytes: Buffer;
  spillDir: string;
  label?: string;
  mimeType?: string;
  fallbackExt: "bin" | "txt";
}): Promise<string> {
  const safeDir = await ensureSafeSpillDir(opts.spillDir);
  const prefix = sanitizeSpillPrefix(opts.label);
  const ext = extensionForMimeType(opts.mimeType, opts.fallbackExt);
  const fileName = `${prefix}-${Date.now()}-${randomBytes(8).toString("hex")}.${ext}`;
  const filePath = join(safeDir, fileName);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(filePath, flags, 0o600);
  try {
    await handle.writeFile(opts.bytes);
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(filePath, { force: true }).catch(() => undefined);
    throw err;
  }
  await handle.close();
  return filePath;
}

export interface BoundAndSpillOptions {
  maxBytes: number;
  spillDir?: string;
  label?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Keeps a tool result inside `maxBytes`. Oversized `image`, `audio`, and embedded `resource` parts are decoded and
 * spilled to `0600` files in `spillDir` so agents can inspect full-resolution attachments via `read_file` instead of
 * losing them to truncation. Oversized `text` parts are truncated in place as before.
 */
export async function boundAndSpillResult(result: CallToolResult, opts: BoundAndSpillOptions): Promise<CallToolResult> {
  const { maxBytes } = opts;
  if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) return result;
  const spillDir = opts.spillDir ? resolve(opts.spillDir) : resolveSpillDir(opts.env, opts.home);
  const kept: CallToolResult["content"] = [];
  let used = Buffer.byteLength(JSON.stringify({ content: [], ...(result.isError ? { isError: true } : {}) }));
  let dropped = 0;
  let spillFailure: string | undefined;

  const itemAdditionBytes = (itemBytes: number): number => itemBytes + (kept.length > 0 ? 1 : 0);

  const trySpill = async (params: {
    kind: "image" | "audio" | "resource";
    bytes: Buffer;
    mimeType?: string;
    fallbackExt: "bin" | "txt";
    uri?: string;
  }): Promise<boolean> => {
    if (used + 160 > maxBytes) return false;
    let filePath: string;
    try {
      filePath = await spillContentToFile({
        bytes: params.bytes,
        spillDir,
        label: opts.label,
        mimeType: params.mimeType,
        fallbackExt: params.fallbackExt,
      });
    } catch (err) {
      spillFailure ??= safeReason(err);
      return false;
    }
    const mimeLabel = safeMimeLabel(params.mimeType);
    const uriSuffix = params.uri ? `, uri: ${safeResourceUri(params.uri)}` : "";
    const noteItem = {
      type: "text" as const,
      text: `[ais mcp gateway: saved oversized ${params.kind} (${mimeLabel}, ${params.bytes.length} bytes${uriSuffix}) to ${filePath} — inspect it with read_file]`,
    };
    const addBytes = itemAdditionBytes(Buffer.byteLength(JSON.stringify(noteItem)));
    if (used + addBytes > maxBytes) {
      await rm(filePath, { force: true }).catch(() => undefined);
      return false;
    }
    kept.push(noteItem);
    used += addBytes;
    return true;
  };

  const items = result.content ?? [];
  const countLaterSpillable = (afterIndex: number): number => {
    let count = result.structuredContent !== undefined ? 1 : 0;
    for (let i = afterIndex + 1; i < items.length; i++) {
      const t = items[i]?.type;
      if (t === "image" || t === "audio" || t === "resource") count++;
    }
    return count;
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const addBytes = itemAdditionBytes(Buffer.byteLength(JSON.stringify(item)));
    if (used + addBytes <= maxBytes) {
      kept.push(item);
      used += addBytes;
      continue;
    }
    if (item.type === "image" && typeof item.data === "string") {
      const decoded = decodeBase64Strict(item.data);
      if (!decoded) {
        spillFailure ??= "invalid base64 payload";
        dropped++;
        continue;
      }
      const ok = await trySpill({
        kind: "image",
        bytes: decoded,
        mimeType: item.mimeType,
        fallbackExt: "bin",
      });
      if (!ok) dropped++;
      continue;
    }
    if (item.type === "audio" && typeof item.data === "string") {
      const decoded = decodeBase64Strict(item.data);
      if (!decoded) {
        spillFailure ??= "invalid base64 payload";
        dropped++;
        continue;
      }
      const ok = await trySpill({
        kind: "audio",
        bytes: decoded,
        mimeType: item.mimeType,
        fallbackExt: "bin",
      });
      if (!ok) dropped++;
      continue;
    }
    if (item.type === "resource" && item.resource && typeof item.resource === "object") {
      const res = item.resource as { uri?: string; mimeType?: string; blob?: string; text?: string };
      if (typeof res.blob === "string") {
        const decoded = decodeBase64Strict(res.blob);
        if (!decoded) {
          spillFailure ??= "invalid base64 payload";
          dropped++;
          continue;
        }
        const ok = await trySpill({
          kind: "resource",
          bytes: decoded,
          mimeType: res.mimeType,
          fallbackExt: "bin",
          uri: typeof res.uri === "string" ? res.uri : undefined,
        });
        if (!ok) dropped++;
        continue;
      }
      if (typeof res.text === "string") {
        const ok = await trySpill({
          kind: "resource",
          bytes: Buffer.from(res.text, "utf8"),
          mimeType: res.mimeType ?? "text/plain",
          fallbackExt: "txt",
          uri: typeof res.uri === "string" ? res.uri : undefined,
        });
        if (!ok) dropped++;
        continue;
      }
    }
    const laterSpillable = countLaterSpillable(i);
    const spillReserve = laterSpillable > 0 ? Math.min(Math.floor(maxBytes / 2), laterSpillable * 384) : 0;
    const reserve = spillReserve + CUT_NOTICE_RESERVE_BYTES;
    const comma = kept.length > 0 ? 1 : 0;
    if (item.type === "text" && used + comma + reserve < maxBytes) {
      const room = maxBytes - used - comma - reserve;
      const cutItem = truncateTextToJsonBudget(item.text, room);
      if (cutItem && cutItem.text.length > 0) {
        const cutAdd = itemAdditionBytes(Buffer.byteLength(JSON.stringify(cutItem)));
        kept.push(cutItem);
        used += cutAdd;
      }
      dropped++;
    } else {
      dropped++;
    }
  }

  let keptStructured: Record<string, unknown> | undefined;
  if (result.structuredContent !== undefined) {
    const structuredJson = JSON.stringify(result.structuredContent);
    const structuredOverhead = Buffer.byteLength(',"structuredContent":') + Buffer.byteLength(structuredJson);
    if (used + structuredOverhead <= maxBytes) {
      keptStructured = result.structuredContent;
      used += structuredOverhead;
    } else {
      const ok = await trySpill({
        kind: "resource",
        bytes: Buffer.from(structuredJson, "utf8"),
        mimeType: "application/json",
        fallbackExt: "txt",
      });
      if (!ok) dropped++;
    }
  }

  if (dropped > 0) {
    const suffix = spillFailure ? ` (spill failed: ${spillFailure})` : "";
    kept.push({
      type: "text",
      text: `[ais mcp gateway: the result was larger than ${Math.round(maxBytes / 1024)} KiB, so ${dropped} part(s) were cut${suffix}]`,
    });
  }
  return {
    content: kept,
    ...(keptStructured !== undefined ? { structuredContent: keptStructured } : {}),
    ...(result.isError ? { isError: true } : {}),
  };
}
