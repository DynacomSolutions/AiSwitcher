import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { memberDir, memberStoreRoot } from "../identities/gateway-members.ts";
import type { GeminiGrant } from "./types.ts";

/**
 * Where the gateway keeps the logins of Gemini (Google One AI Ultra, Antigravity) members.
 *
 * Gemini is not a wrapped tool: no identity folder of a local CLI holds the login. Each member is a folder of the gateway's own
 * member store, `<members root>/gemini/<identity>/`, and the registry of the names is `<members root>/gemini/identities.json`
 * (the same shape as the registry of a wrapped tool). The console login writes the grant file; the gateway only reads it.
 */
export const GEMINI_GRANT_FILE = "gemini-oauth.json";

/** The registry file that lists the Gemini members. */
export const geminiRegistryPath = (root: string = memberStoreRoot()): string => join(root, "gemini", "identities.json");

/** The folder of one member: it holds the grant file. */
export const geminiMemberDir = (identity: string, root: string = memberStoreRoot()): string => memberDir("gemini", identity, root);

const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Reads and checks a grant file. Undefined when the file is missing, not JSON, or lacks a field: the member is then logged out. */
export async function readGeminiGrant(dir: string): Promise<GeminiGrant | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, GEMINI_GRANT_FILE), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const g = parsed as Record<string, unknown>;
    if (!text(g.accessToken) || !text(g.refreshToken) || !text(g.projectId)) return undefined;
    const expiresAt = typeof g.expiresAt === "number" && Number.isFinite(g.expiresAt) ? g.expiresAt : undefined;
    if (expiresAt === undefined) return undefined;
    return { accessToken: g.accessToken, refreshToken: g.refreshToken, expiresAt, projectId: g.projectId };
  } catch {
    return undefined;
  }
}
