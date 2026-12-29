import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { aisMcpGatewaySpillDir } from "../shared/ais-home.ts";
import { safeReason } from "./upstreams.ts";

export const MCP_GATEWAY_SPILL_DIR_ENV = "AIS_MCP_GATEWAY_SPILL_DIR";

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

/** Resolves the spill directory for oversized MCP content parts. */
export function resolveSpillDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const explicit = env[MCP_GATEWAY_SPILL_DIR_ENV]?.trim();
  if (explicit) return expandHome(explicit, home);
  return aisMcpGatewaySpillDir(home);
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
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      cleaned = parsed.toString();
    }
  } catch {
    // Not a standard URL; fall through to token redaction.
  }
  return safeReason(cleaned).slice(0, 160);
}

async function ensureSafeSpillDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("spill directory must be a real directory, not a symlink");
  }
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
  await ensureSafeSpillDir(opts.spillDir);
  const prefix = sanitizeSpillPrefix(opts.label);
  const ext = extensionForMimeType(opts.mimeType, opts.fallbackExt);
  const fileName = `${prefix}-${Date.now()}-${randomBytes(8).toString("hex")}.${ext}`;
  const filePath = join(opts.spillDir, fileName);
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
  const spillDir = opts.spillDir ?? resolveSpillDir(opts.env, opts.home);
  const kept: CallToolResult["content"] = [];
  let used = 0;
  let dropped = 0;
  let spillFailure: string | undefined;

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
    const mimeLabel = params.mimeType ? params.mimeType.split(";", 1)[0]?.trim() || "application/octet-stream" : "application/octet-stream";
    const uriSuffix = params.uri ? `, uri: ${safeResourceUri(params.uri)}` : "";
    const noteItem = {
      type: "text" as const,
      text: `[ais mcp gateway: saved oversized ${params.kind} (${mimeLabel}, ${params.bytes.length} bytes${uriSuffix}) to ${filePath} — inspect it with read_file]`,
    };
    const noteSize = Buffer.byteLength(JSON.stringify(noteItem));
    if (used + noteSize > maxBytes) {
      await rm(filePath, { force: true }).catch(() => undefined);
      return false;
    }
    kept.push(noteItem);
    used += noteSize;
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
    const size = Buffer.byteLength(JSON.stringify(item));
    if (used + size <= maxBytes) {
      kept.push(item);
      used += size;
      continue;
    }
    if (item.type === "image" && typeof item.data === "string") {
      const ok = await trySpill({
        kind: "image",
        bytes: Buffer.from(item.data, "base64"),
        mimeType: item.mimeType,
        fallbackExt: "bin",
      });
      if (!ok) dropped++;
      continue;
    }
    if (item.type === "audio" && typeof item.data === "string") {
      const ok = await trySpill({
        kind: "audio",
        bytes: Buffer.from(item.data, "base64"),
        mimeType: item.mimeType,
        fallbackExt: "bin",
      });
      if (!ok) dropped++;
      continue;
    }
    if (item.type === "resource" && item.resource && typeof item.resource === "object") {
      const res = item.resource as { uri?: string; mimeType?: string; blob?: string; text?: string };
      if (typeof res.blob === "string") {
        const ok = await trySpill({
          kind: "resource",
          bytes: Buffer.from(res.blob, "base64"),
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
    const reserve = laterSpillable > 0 ? Math.min(Math.floor(maxBytes / 2), laterSpillable * 384) : 64;
    if (item.type === "text" && used + reserve < maxBytes) {
      const room = Math.max(0, maxBytes - used - reserve);
      const cutItem = { type: "text" as const, text: Buffer.from(item.text).subarray(0, room).toString("utf8") };
      kept.push(cutItem);
      used += Buffer.byteLength(JSON.stringify(cutItem));
      dropped++;
    } else {
      dropped++;
    }
  }

  let keptStructured: Record<string, unknown> | undefined;
  if (result.structuredContent !== undefined) {
    const structuredJson = JSON.stringify(result.structuredContent);
    const structuredSize = Buffer.byteLength(structuredJson);
    if (used + structuredSize <= maxBytes) {
      keptStructured = result.structuredContent;
      used += structuredSize;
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
