/**
 * Rejects Kimi file uploads that the provider stored with `status: "error"`.
 *
 * Kimi answers some uploads `200` with `"status":"error"` (for example `"image moderation unavailable"`).
 * Returning an error lets the client avoid keeping a broken file id. Chat request bodies are never rewritten;
 * upstream 4xx responses pass through to the client unchanged.
 */
import type { GatewayProvider } from "./types.ts";

const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const FILES_PATH = /^(?:\/v1)?\/files\/?$/;

export const mediaAware = (provider: GatewayProvider): boolean => provider === "kimi";
export const isUploadRequest = (method: string, rest: string): boolean => method.toUpperCase() === "POST" && FILES_PATH.test(rest);

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

function parse(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * The provider's own failure note when an upload answer (a 2xx JSON file object) says the file failed, with the file id.
 * Undefined for a usable file or any other body.
 */
export function rejectedUpload(bytes: Uint8Array): { id?: string; details: string } | undefined {
  const file = obj(parse(bytes));
  if (!file || file.status !== "error") return undefined;
  const details = typeof file.status_details === "string" && file.status_details.trim() !== "" ? file.status_details : "file processing failed";
  return { ...(typeof file.id === "string" && FILE_ID.test(file.id) ? { id: file.id } : {}), details };
}
