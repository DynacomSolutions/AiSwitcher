import { isValidIdentityKey } from "../identities/match.ts";
import { markAdded } from "../identities/tombstones.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { isBedrockIdentity } from "../identities/aws-profile.ts";
import type { Identity } from "../identities/types.ts";
import { defaultIdentityFolder, editGatewayRegistry, GATEWAY_REGISTRY_TOOLS, isGatewayRegistryTool, type GatewayRegistryDeps, type GatewayRegistryTool } from "./gateway-registry.ts";
import { HttpError } from "./types.ts";

/**
 * Adds a login slot (an identity) through the gateway credential store. The console never writes a host identity file or
 * a host login file: it reads the tool's registry row from the store over the gateway admin API, adds the entry, and
 * writes the row back with the version check (compare-and-swap). The gateway replicas, and the console pod, pick the new
 * entry up from the store on their own. The user then signs the identity in with the Login button on the Auth page.
 */

/**
 * Every wrapped tool: adding a login slot writes the tool's registry row in the store (the row is created when the store has none
 * for the tool yet, so the first identity of a tool in a fresh database needs no host). Gemini is deliberately absent: it has no
 * registry. Its login belongs to an account name that another registry holds, and the Auth page signs it in (POST /api/auth/login
 * with tool "gemini"), which writes its login row to the store. The Identities page lists gemini as a read-only registry
 * (src/server/registries.ts `GATEWAY_ONLY_READERS`).
 */
export const GATEWAY_IDENTITY_TOOLS = GATEWAY_REGISTRY_TOOLS;
export type GatewayIdentityTool = GatewayRegistryTool;

export interface GatewayIdentityInput {
  name: string;
  label: string;
  description?: string;
  /** Name of an existing swap pool of the tool; the new identity joins its members. */
  pool?: string;
}

export interface GatewayIdentityAddResult {
  tool: GatewayIdentityTool;
  identity: Identity;
  /** The pool the identity joined, when one was asked for. */
  pool?: string;
  /** Row version after the write. */
  registryVersion: number;
}

export type GatewayIdentitiesDeps = GatewayRegistryDeps;

const LABEL_MAX = 80;
const DESCRIPTION_MAX = 200;

const isTool = isGatewayRegistryTool;

/** Validates the request body. Throws HttpError 400 with a short reason. */
export function parseGatewayIdentityInput(raw: unknown): GatewayIdentityInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new HttpError(400, "body must be a JSON object");
  const r = raw as Record<string, unknown>;
  const text = (field: string, max: number, required: boolean): string | undefined => {
    const v = r[field];
    if (v === undefined || v === null || v === "") {
      if (required) throw new HttpError(400, `"${field}" must not be empty`);
      return undefined;
    }
    if (typeof v !== "string") throw new HttpError(400, `"${field}" must be a string`);
    const t = v.trim();
    if (t === "") {
      if (required) throw new HttpError(400, `"${field}" must not be empty`);
      return undefined;
    }
    if (t.length > max) throw new HttpError(400, `"${field}" must be at most ${max} characters`);
    return t;
  };
  const name = text("name", 64, true)!;
  if (!isValidIdentityKey(name)) throw new HttpError(400, `Invalid name "${name}": use lowercase letters, digits and single hyphens only (e.g. identity-a)`);
  const label = text("label", LABEL_MAX, true)!;
  const description = text("description", DESCRIPTION_MAX, false);
  const pool = text("pool", 64, false);
  return { name, label, ...(description ? { description } : {}), ...(pool ? { pool } : {}) };
}

/** Replaces the last path segment equal to `from` with `to`; undefined when no segment matches. */
function deriveConfigDir(configDir: string, from: string, to: string): string | undefined {
  const parts = configDir.split("/");
  const at = parts.lastIndexOf(from);
  if (at < 0) return undefined;
  parts[at] = to;
  return parts.join("/");
}

export async function addGatewayPoolMember(tool: string, poolName: string, identityName: string, deps: GatewayIdentitiesDeps = {}) {
  if (!isTool(tool) || !isValidIdentityKey(poolName) || !isValidIdentityKey(identityName)) throw new HttpError(400, "invalid tool, pool or identity");
  const edit = await editGatewayRegistry(tool, deps, (file) => {
    const identities = file.identities as Identity[];
    const pool = identities.find((entry) => entry.name === poolName);
    const member = identities.find((entry) => entry.name === identityName);
    if (!pool || !isSwapPool(pool) || !member) throw new HttpError(404, "pool or identity not found");
    if (isRetired(pool) || isRetired(member) || isSwapPool(member) || isBedrockIdentity(member)) throw new HttpError(409, "identity or pool is ineligible");
    if (pool.swapPool.disallowed?.includes(identityName)) throw new HttpError(409, "member is explicitly disallowed");
    const changed = !pool.swapPool.accounts.includes(identityName);
    if (changed) pool.swapPool.accounts.push(identityName);
    return { tool, pool: poolName, member: identityName, changed };
  });
  return { ...edit.result, registryVersion: edit.version };
}

/**
 * Adds an identity to the gateway store's registry of `tool`. With `pool` it copies the shape of that pool's existing
 * members (config folder pattern, Codex sign-in method) and joins the pool's member list; without it, it copies the
 * first other identity of the tool. A tool the store holds no registry row for yet gets one (compare-and-swap with
 * `expectedVersion: null`): the first identity has no donor, so its folder is the tool's default identity folder.
 * Errors: 400 bad input, 404 no such pool, 409 name taken or the row changed under the write (retry), 502 gateway store
 * failed, 503 the console has no gateway admin or store key.
 */
export async function addGatewayIdentity(toolRaw: string, raw: unknown, deps: GatewayIdentitiesDeps = {}): Promise<GatewayIdentityAddResult> {
  if (!isTool(toolRaw)) throw new HttpError(400, `identities can be added for ${GATEWAY_IDENTITY_TOOLS.join(", ")} only`);
  const tool = toolRaw;
  const input = parseGatewayIdentityInput(raw);
  const edit = await editGatewayRegistry(
    tool,
    deps,
    (file, read) => {
      const identities = file.identities as Identity[];
      if (findIdentityByNameOrAlias(identities, input.name)) throw new HttpError(409, `"${input.name}" is already an identity name or alias`);

      let pool: Identity | undefined;
      if (input.pool) {
        pool = identities.find((i) => i.name === input.pool);
        if (!pool || !isSwapPool(pool)) throw new HttpError(404, `no pool named "${input.pool}"`);
      }
      // The shape donor: a pool member that still exists, else any other active identity of the tool.
      const members = pool ? new Set(pool.swapPool!.accounts) : undefined;
      const donors = identities.filter((i) => !isSwapPool(i) && !isRetired(i) && (!members || members.has(i.name)));
      const fallback = pool ? undefined : identities.filter((i) => !isSwapPool(i) && !isRetired(i));
      const sample = (members ? donors : fallback)?.[0];
      // A registry the store does not hold yet has no donor: its first identity takes the tool's default folder.
      if (!sample && read.version !== null) throw new HttpError(400, pool ? `pool "${pool.name}" has no member to copy the settings from` : `the ${tool} registry has no identity to copy the settings from`);
      const configDir = sample ? deriveConfigDir(sample.configDir, sample.name, input.name) : defaultIdentityFolder(tool, input.name);
      if (!configDir) throw new HttpError(400, `cannot derive a config folder from "${sample!.name}"`);

      const entry: Identity = {
        name: input.name,
        label: input.label,
        ...(input.description ? { description: input.description } : {}),
        configDir,
        ...(tool === "codex" && sample?.codexLoginMethod ? { codexLoginMethod: sample.codexLoginMethod } : {}),
      };
      markAdded(file as { deleted?: Array<{ name: string; at: number }> }, entry);
      identities.push(entry);
      if (pool && !pool.swapPool!.accounts.includes(input.name)) pool.swapPool!.accounts.push(input.name);
      return { tool, identity: entry, ...(pool ? { pool: pool.name } : {}) };
    },
    { create: true },
  );
  return { ...edit.result, registryVersion: edit.version };
}
