import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  addAlias,
  addDirectory,
  createIdentity,
  deleteIdentity,
  removeAlias,
  removeDirectory,
  retireIdentity,
  unretireIdentity,
  updateIdentity,
  type CreateIdentityInput,
} from "../cli/identities/actions.ts";
import { loadAll, TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { expandPath } from "../identities/index.ts";
import { translateHostPath } from "../identities/match.ts";
import { isRetired } from "../identities/retired.ts";
import { purgeRetiredIdentityCredentials, type PurgeOptions, type PurgeReport } from "../identities/retire-credentials.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile, saveIdentitiesFile } from "../identities/store.ts";
import { effectiveIdentityColour, isValidIdentityColour, normaliseIdentityColour } from "../identities/colour.ts";
import { writeZaiAuthFile } from "../identities/zai-auth.ts";
import { isCodexLoginMethod, type ToolConfig } from "../identities/types.ts";
import { geminiPoolMemberNames, loadRegistryFor } from "../gateway/credentials.ts";
import { GEMINI_POOL_NAME, geminiPoolIdentity } from "../identities/pool/gemini-pool.ts";
import { GATEWAY_PROVIDERS } from "../gateway/types.ts";
import { classifyGeminiIdentity, type GeminiEligibility } from "../identities/gemini-eligibility.ts";
import { listGeminiRegistered } from "../identities/gemini-registry.ts";
import { memberDir, memberStoreRoot } from "../identities/gateway-members.ts";
import { BEDROCK_PROVIDER } from "../identities/bedrock-key.ts";
import { GROKBUILD_PROVIDER } from "../identities/grokbuild-key.ts";
import { SUBQ_PROVIDER } from "../identities/subq-key.ts";
import { LOCALLLM_PROVIDER } from "../gateway/providers/localllm.ts";
import { BASALT_PROVIDER } from "../gateway/providers/basalt.ts";
import type { IdentitiesFile } from "../identities/types.ts";
import { HttpError, type GatewayOnlyProvider, type IdentityDto, type IdentityExclusion, type RegistryDto, type RegistriesDto } from "./types.ts";

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function registryDto(cfg: ToolConfig, file: Awaited<ReturnType<typeof loadIdentitiesFile>>): RegistryDto {
  return registryDtoOf(cfg.toolName, cfg.identitiesJsonPath, file);
}

/**
 * The registry answer of one tool from a parsed file. `path` is the registry file on a host, or the store row path in gateway
 * mode (src/server/gateway-registry.ts). `configDirExists` starts true and the caller replaces it where a folder can be checked.
 */
export function registryDtoOf(toolName: RegistryDto["toolName"], path: string, file: Awaited<ReturnType<typeof loadIdentitiesFile>>): RegistryDto {
  const cfg = { toolName, identitiesJsonPath: path };
  return {
    toolName: cfg.toolName,
    path: cfg.identitiesJsonPath,
    identities: file.identities.map((identity) => ({
      name: identity.name,
      label: identity.label,
      ...(identity.description !== undefined ? { description: identity.description } : {}),
      configDir: identity.configDir,
      configDirExists: true, // replaced below
      ...(identity.colour !== undefined ? { colour: normaliseIdentityColour(identity.colour) } : {}),
      // Always present: explicit when set, stable auto palette pick otherwise
      // (identities/colour.ts). The WebUI renders this value directly.
      effectiveColour: effectiveIdentityColour(cfg.toolName, identity.name, identity.colour),
      ...(toolName === "codex" ? { codexLoginMethod: identity.codexLoginMethod ?? "device" } : {}),
      ...(identity.directories?.length ? { directories: identity.directories } : {}),
      ...(identity.aliases?.length ? { aliases: identity.aliases } : {}),
      ...(isRetired(identity) ? { retired: true as const } : {}),
      ...(identity.retiredAt !== undefined ? { retiredAt: identity.retiredAt } : {}),
    })),
    ...(file.chromeProfileOverrides?.length ? { chromeProfileOverrides: file.chromeProfileOverrides } : {}),
  };
}

/**
 * The identities of each gateway-only provider (a provider the gateway serves that has no tool config, so no registry file).
 * Typed over `GatewayOnlyProvider`, so a new gateway provider without a wrapper fails to compile until it has a reader here.
 * Gemini: the logins in the member store (src/gateway/credentials.ts `loadRegistryFor`), the same source the Auth page reads.
 */
export type GatewayOnlyReaders = Record<GatewayOnlyProvider, () => Promise<{ path: string; file: IdentitiesFile; /** The logins the provider's gateway pool offers. Present: the registry also lists the derived pool (gemini-pool.ts). */ poolMembers?: string[] }>>;

export const GATEWAY_ONLY_READERS: GatewayOnlyReaders = {
  gemini: async () => {
    const root = memberStoreRoot();
    const stored = await loadRegistryFor("gemini", root);
    // An account the Console added is listed before its first sign-in, so its card can offer the sign-in. A signed-in account takes the
    // label and description of its registry entry. Retired entries are not listed; a retired login stays listed as excluded.
    const registered = await listGeminiRegistered().catch(() => []);
    const byName = new Map(registered.map((r) => [r.name, r]));
    const identities = stored.identities.map((i) => {
      const r = byName.get(i.name);
      return r ? { ...i, label: r.label, ...(r.description !== undefined ? { description: r.description } : {}) } : i;
    });
    for (const r of registered) {
      if (!stored.identities.some((i) => i.name === r.name)) identities.push({ name: r.name, label: r.label, ...(r.description !== undefined ? { description: r.description } : {}), configDir: memberDir("gemini", r.name, root) });
    }
    return { path: join(root, "gemini"), file: { ...stored, identities }, poolMembers: await geminiPoolMemberNames(root).catch(() => undefined) };
  },
  // SubQ: the accounts of the SubQ registry (a store row, mirrored into this process's home), each with its key folder. A retired entry
  // stays listed as retired. There is no derived pool: SubQ has no swap pools.
  subq: async () => {
    const root = memberStoreRoot();
    return { path: join(root, SUBQ_PROVIDER), file: await loadRegistryFor(SUBQ_PROVIDER, root) };
  },
  // Bedrock: the accounts of the Bedrock registry (a store row, mirrored into this process's home), each with its key folder. Same rule as SubQ.
  bedrock: async () => {
    const root = memberStoreRoot();
    return { path: join(root, BEDROCK_PROVIDER), file: await loadRegistryFor(BEDROCK_PROVIDER, root) };
  },
  // Grok Build: the accounts of the Grok Build registry (a store row, mirrored into this process's home), each with its key folder.
  grokbuild: async () => {
    const root = memberStoreRoot();
    return { path: join(root, GROKBUILD_PROVIDER), file: await loadRegistryFor(GROKBUILD_PROVIDER, root) };
  },
  // Local LLM: env-configured cluster service; exposes a synthetic "cluster" identity when AIS_LOCAL_LLM_URL is set.
  localllm: async () => ({ path: "", file: await loadRegistryFor(LOCALLLM_PROVIDER) }),
  // Basalt: cluster-internal Basalt service; exposes a synthetic "cluster" identity while enabled.
  basalt: async () => ({ path: "", file: await loadRegistryFor(BASALT_PROVIDER) }),
};

/** The providers of the gateway list that have no tool config, in gateway order. */
export function gatewayOnlyProviders(): GatewayOnlyProvider[] {
  return GATEWAY_PROVIDERS.filter((p): p is GatewayOnlyProvider => !(p in TOOL_CONFIGS));
}

/** Why a gateway-only login is excluded. Asked only for a name that the reader marked excluded. */
export type ExclusionReader = (provider: GatewayOnlyProvider, name: string) => Promise<IdentityExclusion>;

/**
 * The reason for a Gemini exclusion, from the same registry rule the exclusion used. A read that fails, or an answer that now says
 * "live" (the exclusion came from an earlier failed read), is "unreadable": it must never show as a retirement.
 */
export const exclusionReaderOver = (classify: (name: string) => Promise<GeminiEligibility>): ExclusionReader => async (provider, name) => {
  // SubQ lists an entry as excluded only when the registry retired it.
  if (provider === SUBQ_PROVIDER) return "retired";
  try {
    const v = await classify(name);
    return v.verdict === "retired" ? "retired" : v.verdict === "pool" ? "pool" : v.verdict === "unknown" ? "unknown" : "unreadable";
  } catch {
    return "unreadable";
  }
};

export const defaultExclusionReader: ExclusionReader = exclusionReaderOver((name) => classifyGeminiIdentity(name));

async function gatewayOnlyRegistries(readers: GatewayOnlyReaders, providers: readonly GatewayOnlyProvider[], reason: ExclusionReader): Promise<RegistryDto[]> {
  return Promise.all(
    providers.map(async (toolName): Promise<RegistryDto> => {
      // A store that cannot be read is an empty row, never a missing provider: the page must still list it.
      const read = await readers[toolName]().catch(() => undefined);
      const identities = await Promise.all(
        (read?.file.identities ?? []).map(async (identity): Promise<IdentityDto> => {
          // The reader marks every excluded login `retired`; the DTO says why. Only a real retirement sets `retired`.
          const why: IdentityExclusion | undefined = isRetired(identity) ? await reason(toolName, identity.name).catch((): IdentityExclusion => "unreadable") : undefined;
          return {
            name: identity.name,
            label: identity.label,
            configDir: identity.configDir,
            configDirExists: await dirExists(identity.configDir),
            effectiveColour: effectiveIdentityColour(toolName, identity.name, identity.colour),
            ...(why === "retired" ? { retired: true as const } : {}),
            ...(why !== undefined ? { excluded: why } : {}),
          };
        }),
      );
      // The derived pool (gemini-pool.ts): listed after the logins, read-only, with the members the gateway pool app offers.
      const members = read?.poolMembers ?? [];
      if (toolName === "gemini" && members.length > 0) {
        const pool = geminiPoolIdentity(members);
        identities.push({
          name: GEMINI_POOL_NAME,
          label: pool.label,
          description: `Pool of the Google One AI logins: ${members.join(", ")}. The gateway app agents-gemini picks a member for each request.`,
          configDir: read?.path ?? "",
          configDirExists: await dirExists(read?.path ?? ""),
          effectiveColour: effectiveIdentityColour(toolName, GEMINI_POOL_NAME, undefined),
          swapPool: { accounts: members },
        });
      }
      return { toolName, readOnly: true, path: read?.path ?? "", identities };
    }),
  );
}

export interface ListRegistriesOptions {
  /** Readers for the gateway-only providers. Tests inject synthetic ones. */
  gatewayOnly?: GatewayOnlyReaders;
  /** Why a login of a gateway-only provider is excluded. With injected readers and no reason reader, every excluded login is "retired" (no live registry is read). */
  exclusionReason?: ExclusionReader;
}

/** `configs` follows the repo's test-injection convention (same as
 * collectLimitTargets): defaults to the real TOOL_CONFIGS, overridden by
 * tests with synthetic registries under a temp dir so mutations can never
 * touch the live home. The gateway-only providers (gemini) are read from the
 * member store only on the real path, or when a test passes `gatewayOnly`, so
 * an injected `configs` never reads a live home. */
export async function listRegistries(configs?: ToolConfig[], options: ListRegistriesOptions = {}): Promise<RegistriesDto> {
  const wrapped = configs ?? Object.values(TOOL_CONFIGS);
  const readers = options.gatewayOnly ?? (configs === undefined ? GATEWAY_ONLY_READERS : undefined);
  const loaded = await loadAll(wrapped);
  const registries = await Promise.all(
    loaded.map(async ({ cfg, file }) => {
      const dto = registryDto(cfg, file);
      await Promise.all(
        dto.identities.map(async (identity) => {
          identity.configDirExists = await dirExists(identity.configDir);
        }),
      );
      return dto;
    }),
  );
  const gatewayOnly = readers ? await gatewayOnlyRegistries(readers, gatewayOnlyProviders(), options.exclusionReason ?? (options.gatewayOnly ? async () => "retired" : defaultExclusionReader)) : [];
  return { registries: [...registries, ...gatewayOnly] };
}

export function requireTool(toolName: string, configs: ToolConfig[] = Object.values(TOOL_CONFIGS)): ToolConfig {
  const cfg = configs.find((candidate) => candidate.toolName === toolName);
  if (!cfg) throw new HttpError(404, `unknown tool "${toolName}"`);
  return cfg;
}

/** Loads the registry for mutation work, applies the caller's pure action,
 * persists atomically, and hands back the updated file (for echoing state).
 * All mutations share this one I/O shape so none can forget the save. */
async function withRegistry<T>(
  cfg: ToolConfig,
  mutate: (file: Awaited<ReturnType<typeof loadIdentitiesFile>>) => T,
): Promise<{ result: T; file: Awaited<ReturnType<typeof loadIdentitiesFile>> }> {
  const file = await loadIdentitiesFile(cfg.identitiesJsonPath);
  const result = mutate(file);
  await saveIdentitiesFile(cfg.identitiesJsonPath, file);
  return { result, file };
}

export interface CreateBody extends Omit<CreateIdentityInput, "configDir" | "directories"> {
  configDir?: string;
  directories?: string[];
  apiKey?: string;
}

export async function createIdentityInRegistry(toolName: string, body: CreateBody, configs: ToolConfig[] = Object.values(TOOL_CONFIGS)): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  if (!body.configDir) throw new HttpError(400, "configDir is required");
  const expandedDir = expandPath(body.configDir);
  const { file } = await withRegistry(cfg, (file) =>
    createIdentity(file, {
      name: body.name,
      label: body.label,
      ...(body.description !== undefined ? { description: body.description } : {}),
      configDir: expandedDir,
      ...(body.directories?.length ? { directories: body.directories } : {}),
      ...(body.aliases?.length ? { aliases: body.aliases } : {}),
    }),
  );
  // Auth seeding is best-effort and AFTER the registry save: a failed key
  // write must not roll back or block the identity itself (the user can
  // retry via the auth endpoints).
  if (body.apiKey) {
    if (cfg.toolName === "zai") await writeZaiAuthFile(translateHostPath(expandedDir), body.apiKey);
  }
  return registryFor(cfg, configs);
}

export async function updateIdentityInRegistry(
  toolName: string,
  name: string,
  body: UpdateBody,
  configs: ToolConfig[] = Object.values(TOOL_CONFIGS),
): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  checkUpdateBody(cfg.toolName, body);
  await withRegistry(cfg, (file) => updateIdentity(file, name, updateInputOf(body)));
  return registryFor(cfg, configs);
}

export interface UpdateBody {
  label?: string;
  description?: string;
  configDir?: string;
  colour?: string;
  codexLoginMethod?: string;
}

/** Validates the body of an identity update. Shared by the local-file and the gateway-store path. */
export function checkUpdateBody(toolName: string, body: UpdateBody): void {
  if (body.colour !== undefined && body.colour !== "" && !isValidIdentityColour(body.colour)) {
    throw new HttpError(400, `"colour" must be #rgb or #rrggbb (e.g. #22c55e)`);
  }
  if (body.codexLoginMethod !== undefined) {
    if (toolName !== "codex") throw new HttpError(400, `"codexLoginMethod" only applies to codex identities`);
    if (!isCodexLoginMethod(body.codexLoginMethod)) {
      throw new HttpError(400, `"codexLoginMethod" must be "device" or "browser"`);
    }
  }
}

/** The action input of an update body. `configDir` is expanded (a leading `~`) by `expand`. */
export function updateInputOf(body: UpdateBody, expand: (path: string) => string = expandPath): Parameters<typeof updateIdentity>[2] {
  return {
    ...(body.label !== undefined ? { label: body.label } : {}),
    description: body.description,
    ...(body.configDir !== undefined ? { configDir: expand(body.configDir) } : {}),
    ...(body.colour !== undefined ? { colour: body.colour } : {}),
    ...(body.codexLoginMethod !== undefined ? { codexLoginMethod: body.codexLoginMethod } : {}),
  };
}

export async function deleteIdentityFromRegistry(toolName: string, name: string, configs: ToolConfig[] = Object.values(TOOL_CONFIGS)): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  await withRegistry(cfg, (file) => deleteIdentity(file, name));
  return registryFor(cfg, configs);
}

/** Seams for tests; the defaults purge the real home. */
export interface RetireDeps {
  now?: () => Date;
  purge?: (opts: PurgeOptions) => Promise<PurgeReport>;
}

/** Retires an identity and deletes its stored credentials. The registry is
 * saved first; the purge report (paths and warnings, never values) rides back
 * beside the updated registry. */
export async function retireIdentityInRegistry(
  toolName: string,
  name: string,
  configs: ToolConfig[] = Object.values(TOOL_CONFIGS),
  deps: RetireDeps = {},
): Promise<RegistryDto & { purge: PurgeReport }> {
  const cfg = requireTool(toolName, configs);
  const { result: identity } = await withRegistry(cfg, (file) => {
    if (!findIdentityByNameOrAlias(file.identities, name)) throw new HttpError(404, `no identity named "${name}"`);
    return retireIdentity(file, name, (deps.now ?? (() => new Date()))());
  });
  const purge = await (deps.purge ?? purgeRetiredIdentityCredentials)({ toolName: cfg.toolName, identity });
  return { ...(await registryFor(cfg, configs)), purge };
}

/** Restores a retired identity. Credentials are not restored: the user logs in again. */
export async function unretireIdentityInRegistry(
  toolName: string,
  name: string,
  configs: ToolConfig[] = Object.values(TOOL_CONFIGS),
  deps: Pick<RetireDeps, "now"> = {},
): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  await withRegistry(cfg, (file) => {
    const found = findIdentityByNameOrAlias(file.identities, name);
    if (!found) throw new HttpError(404, `no identity named "${name}"`);
    if (!isRetired(found)) throw new HttpError(409, `"${name}" is not retired`);
    return unretireIdentity(file, name, (deps.now ?? (() => new Date()))());
  });
  return registryFor(cfg, configs);
}

export async function mutateDirectory(toolName: string, name: string, pattern: string, add: boolean, configs: ToolConfig[] = Object.values(TOOL_CONFIGS)): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  await withRegistry(cfg, (file) => (add ? addDirectory(file, name, pattern) : removeDirectory(file, name, pattern)));
  return registryFor(cfg, configs);
}

export async function mutateAlias(toolName: string, name: string, alias: string, add: boolean, configs: ToolConfig[] = Object.values(TOOL_CONFIGS)): Promise<RegistryDto> {
  const cfg = requireTool(toolName, configs);
  await withRegistry(cfg, (file) => (add ? addAlias(file, name, alias) : removeAlias(file, name, alias)));
  return registryFor(cfg, configs);
}

async function registryFor(cfg: ToolConfig, configs: ToolConfig[]): Promise<RegistryDto> {
  const all = await listRegistries(configs);
  const found = all.registries.find((r) => r.toolName === cfg.toolName);
  if (!found) throw new HttpError(500, "registry vanished mid-mutation");
  return found;
}
