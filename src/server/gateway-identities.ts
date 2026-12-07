import { isValidIdentityKey } from "../identities/match.ts";
import { GEMINI_POOL_NAME } from "../identities/pool/gemini-pool.ts";
import { markAdded } from "../identities/tombstones.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { isSwapPool } from "../identities/pool/swap-pool.ts";
import { isBedrockIdentity } from "../identities/aws-profile.ts";
import type { Identity } from "../identities/types.ts";
import { defaultIdentityFolder, editGatewayRegistry, GATEWAY_EDITABLE_TOOLS, isGatewayEditableTool, storeFailure, type GatewayEditableTool, type GatewayRegistryDeps, type GatewayRegistryTool } from "./gateway-registry.ts";
import { geminiStoreLoginNames, migrateGeminiRegistry } from "./gemini-registry-migrate.ts";
import { HttpError } from "./types.ts";

/**
 * Adds a login slot (an identity) through the gateway credential store. The console never writes a host identity file or
 * a host login file: it reads the tool's registry row from the store over the gateway admin API, adds the entry, and
 * writes the row back with the version check (compare-and-swap). The gateway replicas, and the console pod, pick the new
 * entry up from the store on their own. The user then signs the identity in with the Login button on the Auth page.
 */

/**
 * Every tool the console adds a login slot for: adding writes the tool's registry row in the store (the row is created when the store
 * has none for the tool yet, so the first identity of a tool in a fresh database needs no host). Claude, codex and the other wrapped
 * tools have a tool registry. Gemini has no wrapped tool, so it has its own small account registry (`aisGeminiRegistryPath`,
 * src/identities/gemini-registry.ts), a `derived` store row that the same compare-and-swap path edits. An added Gemini name is then
 * eligible, and the Auth page signs it in (POST /api/auth/login with tool "gemini"), which stores the grant and makes the account a
 * member of the derived `agent-pool`. The Identities page lists gemini as a read-only registry (src/server/registries.ts
 * `GATEWAY_ONLY_READERS`).
 */
export const GATEWAY_IDENTITY_TOOLS = GATEWAY_EDITABLE_TOOLS;
export type GatewayIdentityTool = GatewayEditableTool;
type WrappedGatewayTool = GatewayRegistryTool;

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

const isTool = isGatewayEditableTool;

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
  // Gemini has one derived pool (`agent-pool`) that no registry stores: a member joins it by signing in.
  if (!isTool(tool) || tool === "gemini" || tool === "subq" || tool === "bedrock" || tool === "grokbuild" || !isValidIdentityKey(poolName) || !isValidIdentityKey(identityName)) throw new HttpError(400, "invalid tool, pool or identity");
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
  const input = parseGatewayIdentityInput(raw);
  if (toolRaw === "gemini") return addGeminiAccount(input, deps);
  if (toolRaw === "subq") return addKeyAccount("subq", "SubQ", input, deps);
  if (toolRaw === "bedrock") return addKeyAccount("bedrock", "Bedrock", input, deps);
  if (toolRaw === "grokbuild") return addKeyAccount("grokbuild", "Grok Build", input, deps);
  const tool: WrappedGatewayTool = toolRaw;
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

/**
 * Adds a Gemini (Google One AI) account to the Gemini account registry. The account joins the derived `agent-pool` after its first
 * sign-in, so a pool name is refused, and so are `agent-pool` itself and any taken name or alias. The entry holds no credential.
 */
async function addGeminiAccount(input: GatewayIdentityInput, deps: GatewayIdentitiesDeps): Promise<GatewayIdentityAddResult> {
  // The check order is cheap first: a refused name never touches the store.
  if (input.pool) throw new HttpError(400, `Gemini has one pool, "${GEMINI_POOL_NAME}": an account joins it when it signs in, so no pool can be named`);
  if (input.name === GEMINI_POOL_NAME) throw new HttpError(400, `"${GEMINI_POOL_NAME}" is the name of the Gemini pool; an account cannot use it`);
  // Accounts that already hold a login join the registry first, so the new row never hides a current pool member.
  // A failed migration refuses the add: the new row must never replace or drop an existing member.
  if (!deps.storeSettings) {
    try {
      await migrateGeminiRegistry(deps);
    } catch (e) {
      throw storeFailure(e);
    }
  }
  const edit = await editGatewayRegistry(
    "gemini",
    deps,
    (file, read) => {
      if (deps.storeSettings && read.version === null && geminiStoreLoginNames(read.storeFiles).length > 0) {
        throw new HttpError(503, "the Gemini registry migration must finish before adding accounts", "registry_migration_pending");
      }
      const identities = file.identities as Identity[];
      if (findIdentityByNameOrAlias(identities, input.name)) throw new HttpError(409, `"${input.name}" is already a Gemini account name or alias`);
      const entry: Identity = {
        name: input.name,
        label: input.label,
        ...(input.description ? { description: input.description } : {}),
        configDir: defaultIdentityFolder("gemini", input.name),
      };
      markAdded(file as { deleted?: Array<{ name: string; at: number }> }, entry);
      identities.push(entry);
      return { tool: "gemini" as const, identity: entry };
    },
    { create: true },
  );
  return { ...edit.result, registryVersion: edit.version };
}

/**
 * Adds an account to the account registry of an API-key provider (SubQ or Bedrock: a `derived` store row, edited with compare-and-swap).
 * Neither has swap pools, so a pool name is refused. The entry holds no credential: the owner sets the key afterwards
 * (`POST /api/auth/subq-key`, `POST /api/auth/bedrock-key`), which stores it as an encrypted row under the member store folder of the
 * identity. Only an identity that this registry lists is ever a member of the gateway pool of the provider.
 */
async function addKeyAccount(tool: "subq" | "bedrock" | "grokbuild", label: string, input: GatewayIdentityInput, deps: GatewayIdentitiesDeps): Promise<GatewayIdentityAddResult> {
  if (input.pool) throw new HttpError(400, `${label} has no swap pools: an account is a plain API key`);
  const edit = await editGatewayRegistry(
    tool,
    deps,
    (file) => {
      const identities = file.identities as Identity[];
      if (findIdentityByNameOrAlias(identities, input.name)) throw new HttpError(409, `"${input.name}" is already a ${label} account name or alias`);
      const entry: Identity = {
        name: input.name,
        label: input.label,
        ...(input.description ? { description: input.description } : {}),
        configDir: defaultIdentityFolder(tool, input.name),
      };
      markAdded(file as { deleted?: Array<{ name: string; at: number }> }, entry);
      identities.push(entry);
      return { tool, identity: entry };
    },
    { create: true },
  );
  return { ...edit.result, registryVersion: edit.version };
}
