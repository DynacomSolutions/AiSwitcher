import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { memberDir, memberStoreRoot } from "./gateway-members.ts";

/**
 * The stored AWS Bedrock login of one identity, for the gateway provider "bedrock".
 *
 * One credential per (identity, provider): `<member store>/bedrock/<identity>/api-key.json` holds `{ apiKey, region }`. The apiKey is
 * a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`, a static bearer token that never rotates) and the region is the AWS region its
 * calls go to. In gateway mode the file exists as one row of the PostgreSQL credential store (home-relative path
 * `.ais/gateway-members/bedrock/<identity>/api-key.json`, account `bedrock/<identity>`, kind `login`); a replica reads it from its home,
 * like any other member login. Nothing is written to a host file by the console. Logs and answers carry the fingerprint only.
 */

export const BEDROCK_PROVIDER = "bedrock";
export const BEDROCK_KEY_FILE = "api-key.json";

/**
 * A strict AWS region id: `us-east-1`, `eu-west-1`, `ap-southeast-1`, `us-gov-west-1`. Anchored, so a stored value can never hold a
 * dot, slash, colon, `@`, port or space: the upstream host is built from the region and nothing else (SSRF and host injection).
 */
export const BEDROCK_REGION = /^[a-z]{2}-[a-z0-9-]+-\d$/;

/** Longest region id the check accepts (the longest real ids are under 20 characters). */
const REGION_MAX = 32;

export const isBedrockRegion = (v: unknown): v is string => typeof v === "string" && v.length <= REGION_MAX && BEDROCK_REGION.test(v);

/** A login name is a safe folder name. */
const IDENTITY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const isBedrockIdentityName = (name: string): boolean => IDENTITY_NAME.test(name);

/** A Bedrock API key is one printable token: no whitespace or control characters, at most 4096 characters (keys are long base64 text). */
const KEY_MAX = 4096;
export const isBedrockApiKey = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= KEY_MAX && /^[\x21-\x7e]+$/.test(v);

export interface BedrockKey {
  apiKey: string;
  region: string;
}

/** First 16 hex digits of the key's sha256: the only way a key appears in logs, markers and the UI. */
export const bedrockFingerprint = (apiKey: string): string => createHash("sha256").update(apiKey).digest("hex").slice(0, 16);

export function bedrockKeyPath(identity: string, root: string = memberStoreRoot()): string {
  if (!isBedrockIdentityName(identity)) throw new Error("the identity name is not valid");
  return join(memberDir(BEDROCK_PROVIDER, identity, root), BEDROCK_KEY_FILE);
}

/** The key file's content for a key and a region (the row the store holds). */
export const bedrockKeyContent = (key: BedrockKey): string => `${JSON.stringify({ apiKey: key.apiKey, region: key.region }, null, 2)}\n`;

/** Parses a stored key file. A tombstone (`{}`), a key with no valid region, or anything malformed is no login (undefined). */
export function parseBedrockKey(text: string): BedrockKey | undefined {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return undefined;
  const r = o as Record<string, unknown>;
  return isBedrockApiKey(r.apiKey) && isBedrockRegion(r.region) ? { apiKey: r.apiKey, region: r.region } : undefined;
}

export async function readBedrockKey(identity: string, root: string = memberStoreRoot()): Promise<BedrockKey | undefined> {
  try {
    return parseBedrockKey(await readFile(bedrockKeyPath(identity, root), "utf8"));
  } catch {
    return undefined;
  }
}

/** The identities whose folder holds a usable key (a retired identity's tombstone does not count). */
export async function listBedrockIdentities(root: string = memberStoreRoot()): Promise<string[]> {
  const names = await readdir(join(root, BEDROCK_PROVIDER)).catch(() => [] as string[]);
  const out: string[] = [];
  for (const name of names) if (isBedrockIdentityName(name) && (await readBedrockKey(name, root))) out.push(name);
  return out.sort();
}
