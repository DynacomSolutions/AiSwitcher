import { chmod, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { localWritten, memberDir, memberStoreRoot } from "./gateway-members.ts";
import { writeFileAtomic } from "./pool/fs.ts";

/**
 * The stored SubQ API key of one identity, for the gateway provider "subq".
 *
 * SubQ has no CLI and no OAuth: a static API key sent as `Authorization: Bearer <key>`. One credential per (identity, provider):
 * `<member store>/subq/<identity>/api-key.json` (`{"apiKey": "..."}`), written 0600 and mirrored through the PostgreSQL credential
 * store (account `subq/<identity>`, kind login). In gateway mode the console writes the row straight to the store and nothing
 * touches a host disk. There is nothing to refresh, so no renewal runs for it.
 */

export const SUBQ_PROVIDER = "subq";
export const SUBQ_KEY_FILE = "api-key.json";

/** The folder of an identity's key: `<root>/subq/<identity>`. */
export const subqDir = (identity: string, root: string = memberStoreRoot()): string => memberDir(SUBQ_PROVIDER, identity, root);
export const subqKeyPath = (identity: string, root: string = memberStoreRoot()): string => join(subqDir(identity, root), SUBQ_KEY_FILE);

/** The home-relative store row of an identity's key, as the gateway replicas materialise it: `.ais/gateway-members/subq/<identity>/api-key.json`. */
export const subqKeyRowPath = (identity: string): string => `.ais/gateway-members/${SUBQ_PROVIDER}/${identity}/${SUBQ_KEY_FILE}`;

/** The text of a key file. The key is trimmed; an empty key is a caller error. */
export function subqKeyContent(apiKey: string): string {
  const key = apiKey.trim();
  if (!key) throw new Error("apiKey must not be empty");
  return `${JSON.stringify({ apiKey: key }, null, 2)}\n`;
}

/** The key in a file's text, or undefined when the text holds none (not JSON, wrong shape, a retirement tombstone). */
export function parseSubqKey(text: string): string | undefined {
  try {
    const v = (JSON.parse(text) as { apiKey?: unknown } | null)?.apiKey;
    return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function readSubqKey(identity: string, root: string = memberStoreRoot()): Promise<string | undefined> {
  const text = await readFile(subqKeyPath(identity, root), "utf8").catch(() => undefined);
  return text === undefined ? undefined : parseSubqKey(text);
}

/** A short fingerprint for logs and the console: never the key. */
export const subqKeyFingerprint = (apiKey: string): string => createHash("sha256").update(apiKey).digest("hex").slice(0, 12);

/** Atomic 0600 write, then the store hook (a no-op outside a gateway process with the PostgreSQL store). */
export async function writeSubqKey(identity: string, apiKey: string, root: string = memberStoreRoot()): Promise<string> {
  const path = subqKeyPath(identity, root);
  await mkdir(subqDir(identity, root), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, subqKeyContent(apiKey));
  await chmod(path, 0o600);
  await localWritten(path, "login", `${SUBQ_PROVIDER}/${identity}`);
  return path;
}
