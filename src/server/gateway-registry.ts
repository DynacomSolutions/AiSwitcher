import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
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
} from "../cli/identities/actions.ts";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { HttpHomeStore, StoreApiError } from "../gateway/home-store-http.ts";
import type { HomeFileMeta, HomeStoreClient } from "../gateway/home-store.ts";
import { hostStoreConfig } from "../gateway/host-sync.ts";
import { InvalidIdentitiesFileError } from "../identities/errors.ts";
import { isMemberStoreTool, memberDir } from "../identities/gateway-members.ts";
import { GEMINI_BLOCKED_FILE, GEMINI_GRANT_FILE, GEMINI_REVOKED_FILE, isGeminiIdentityName, parseGeminiBlocked, parseGeminiGrant, parseGeminiRevoked } from "../identities/gemini-grant.ts";
import { GEMINI_POOL_NAME, geminiPoolIdentity } from "../identities/pool/gemini-pool.ts";
import { expandPath, translateHostPath } from "../identities/match.ts";
import { isRetired } from "../identities/retired.ts";
import { findIdentityByNameOrAlias, parseIdentitiesFile } from "../identities/store.ts";
import { parseTombstones, tombstoneCovers } from "../identities/tombstones.ts";
import { PI_PROVIDER_FOR_TOOL } from "../identities/retire-credentials.ts";
import { isRefreshableLogin, REPLACED_MARKER_FILE, refreshFingerprints } from "../gateway/home-mirror.ts";
import type { IdentitiesFile, Identity, ToolConfig } from "../identities/types.ts";
import { parseZaiApiKey, zaiAuthContent } from "../identities/zai-auth.ts";
import { isUsableOAuthGrant, parseNativeGrokGrant, parseNativeKimiGrant } from "../identities/oauth-reconcile.ts";
import { CliUsageError } from "../cli/errors.ts";
import { BEDROCK_KEY_FILE, BEDROCK_PROVIDER, bedrockFingerprint, bedrockKeyContent, isBedrockApiKey, isBedrockIdentityName, isBedrockRegion, parseBedrockKey } from "../identities/bedrock-key.ts";
import { GROKBUILD_KEY_FILE, GROKBUILD_PROVIDER, grokbuildFingerprint, grokbuildKeyContent, isGrokbuildApiKey, isGrokbuildIdentityName, isGrokbuildKeyExpired, parseGrokbuildKey } from "../identities/grokbuild-key.ts";
import { aisBedrockRegistryPath, aisGeminiRegistryPath, aisGrokbuildRegistryPath, aisSubqRegistryPath } from "../shared/ais-home.ts";
import { parseSubqKey, subqKeyContent, subqKeyFingerprint, subqKeyRowPath, SUBQ_PROVIDER } from "../identities/subq-key.ts";
import { gatewayAdminConfig, type GatewayAppsDeps } from "./gateway-apps.ts";
import { loadGatewayOnlyPoolRefs, poolRefsFromFile, type PoolRef } from "./pools-usage.ts";
import { checkUpdateBody, GATEWAY_ONLY_READERS, listRegistries, registryDtoOf, updateInputOf, type CreateBody, type UpdateBody } from "./registries.ts";
import { HttpError, type AuthEntryDto, type RegistriesDto, type RegistryDto } from "./types.ts";

/**
 * Gateway mode: PostgreSQL (`HomeStore`, the gateway credential store) is the only source of truth for identity registries,
 * pools and credentials. The console runs as a pod there, and a pod keeps nothing: a registry or login written to its disk is
 * lost on the next restart and never reaches the gateway replicas. So in gateway mode every identity, pool and credential
 * mutation reads the row from the store, edits it, and writes it back by compare-and-swap (`expectedVersion`). It never calls
 * `saveIdentitiesFile` and never writes a file.
 *
 * Gateway mode is on when the console has the three store settings (AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN and
 * AIS_GATEWAY_STORE_KEY, from the environment or the secrets file), or when a store is injected (tests). Without them (a plain
 * `ais web` on a workstation) the local files stay the source and nothing here runs.
 *
 * Host sync (src/gateway/host-sync.ts, home-mirror.ts) leaves a registry row that a console wrote alone: a host that did not
 * move since it was last in step takes the row (`reconcileRegistry`); the row is never pushed over by a stale host file, and a
 * row never waits for a host heartbeat. A host that did change merges per identity name, so neither side loses an identity.
 */

/**
 * Every wrapped tool: each has a tool registry row (kind `registry`) in the store that the console edits in gateway mode. This is the
 * list the Identities page reads from the store (`listGatewayRegistries`).
 */
export const GATEWAY_REGISTRY_TOOLS = ["claude", "codex", "grok", "kimi", "zai", "pi", "opencode"] as const;
export type GatewayRegistryTool = (typeof GATEWAY_REGISTRY_TOOLS)[number];

/**
 * Every tool whose registry row the console may edit: the wrapped tools, and the gateway-only providers (Gemini, SubQ and Bedrock). Gemini has no wrapped tool, so it keeps its own
 * small account registry (`aisGeminiRegistryPath`, src/identities/gemini-registry.ts) as a `derived` store row: the console writes it
 * with compare-and-swap and a host mirror never does. Its read-only listing also includes the derived pool.
 * SubQ and Bedrock (API-key providers with no CLI) are the same: their account registries are `derived` rows at `aisSubqRegistryPath` and
 * `aisBedrockRegistryPath`, and their keys are login rows under `<member store>/<provider>/<identity>/api-key.json`. The Bedrock row also
 * holds the AWS region of the key (src/identities/bedrock-key.ts).
 */
export const GATEWAY_EDITABLE_TOOLS = [...GATEWAY_REGISTRY_TOOLS, "gemini", "subq", "bedrock", "grokbuild"] as const;
export type GatewayEditableTool = (typeof GATEWAY_EDITABLE_TOOLS)[number];

export const isGatewayRegistryTool = (tool: string): tool is GatewayRegistryTool => (GATEWAY_REGISTRY_TOOLS as readonly string[]).includes(tool);
export const isGatewayEditableTool = (tool: string): tool is GatewayEditableTool => (GATEWAY_EDITABLE_TOOLS as readonly string[]).includes(tool);

export interface GatewayRegistryDeps extends Pick<GatewayAppsDeps, "admin" | "secretsPath" | "fetch"> {
  strictReads?: boolean;
  /** HA settings are explicit and checked every time a store opens. */
  storeSettings?: () => StoreConfig;
  /** Tests: a store client instead of the one made from the admin address and the store key. An injected store means gateway mode. */
  store?: Pick<HomeStoreClient, "list" | "get" | "put" | "close">;
  /** False forces local-file mode, whatever the environment holds (tests that must never reach a gateway). */
  enabled?: boolean;
}

type Store = NonNullable<GatewayRegistryDeps["store"]>;

interface StoreConfig {
  url: string;
  token: string;
  key: Buffer;
}

/** The store settings of this console, or undefined when it has none (local mode). Never throws. */
async function storeConfig(deps: GatewayRegistryDeps): Promise<StoreConfig | undefined> {
  if (deps.storeSettings) return deps.storeSettings();
  const admin = await gatewayAdminConfig(deps).catch(() => undefined);
  if (!admin) return undefined;
  let key: Buffer | undefined;
  try {
    key = (await hostStoreConfig(process.env, deps.secretsPath))?.key;
  } catch {
    key = undefined;
  }
  return key ? { url: admin.url, token: admin.token, key } : undefined;
}

/** True when this console is in gateway mode (see the module comment). */
export async function gatewayModeActive(deps: GatewayRegistryDeps = {}): Promise<boolean> {
  if (deps.enabled === false) return false;
  if (deps.store) return true;
  return (await storeConfig(deps)) !== undefined;
}

/** Opens the store of gateway mode. 503 when it is not configured: a caller that checked the mode first never sees that. */
async function openStore(deps: GatewayRegistryDeps): Promise<{ store: Store; own: boolean }> {
  if (deps.store) return { store: deps.store, own: false };
  const cfg = await storeConfig(deps);
  if (!cfg) throw new HttpError(503, "the gateway store is not configured on this console (admin address, admin token and store key), so nothing can be saved");
  return { store: new HttpHomeStore({ url: cfg.url, token: cfg.token, key: cfg.key, ...(deps.fetch ? { fetch: deps.fetch } : {}), warn: () => {}, strictReads: deps.strictReads }), own: true };
}

/** Runs `fn` with an open store and closes the store it opened itself. */
export async function withGatewayStore<T>(deps: GatewayRegistryDeps, fn: (store: Store) => Promise<T>): Promise<T> {
  const { store, own } = await openStore(deps);
  try {
    return await fn(store);
  } finally {
    if (own) await store.close().catch(() => undefined);
  }
}

/** Maps a store failure to a console error without leaking the address or a token. */
export function storeFailure(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof StoreApiError) return new HttpError(502, `gateway store answered ${e.status}`);
  const message = e instanceof Error ? e.message : String(e);
  return new HttpError(502, message.includes("unreachable") ? "gateway admin unreachable" : "gateway store failed");
}

/** The home-relative store path of a tool's registry, as the host mirror writes it (`.claude/identities.json`). Gemini: `.ais/gemini/identities.json`. */
export function registryStorePath(tool: GatewayEditableTool): string {
  // Gemini's path is home-relative as the import keys the row (an empty home gives `.ais/gemini/identities.json`).
  if (tool === "gemini") return aisGeminiRegistryPath("");
  if (tool === "subq") return aisSubqRegistryPath("");
  if (tool === "bedrock") return aisBedrockRegistryPath("");
  if (tool === "grokbuild") return aisGrokbuildRegistryPath("");
  // Every other registry sits directly under HOME in its tool's dot folder.
  return `${basename(dirname(TOOL_CONFIGS[tool].identitiesJsonPath))}/identities.json`;
}

const escapeRegExp = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A matcher for the row of a tool's registry among the store rows (the host home prefix may differ between writers). */
const registryRowPattern = (tool: GatewayEditableTool): RegExp => new RegExp(`(^|/)${escapeRegExp(registryStorePath(tool))}$`);

/** The row kind of a tool's registry: Gemini's is `derived` (a host mirror never writes it), every other is `registry`. */
const registryKind = (tool: GatewayEditableTool): "registry" | "derived" => (tool === "gemini" || tool === "subq" || tool === "bedrock" || tool === "grokbuild" ? "derived" : "registry");

function findRegistryRow(files: readonly HomeFileMeta[], tool: GatewayEditableTool): HomeFileMeta | undefined {
  const pattern = registryRowPattern(tool);
  const matches = files.filter((row) => row.kind === registryKind(tool) && pattern.test(row.path));
  if (matches.length > 1) throw new HttpError(409, `ambiguous ${tool} registry`);
  return matches[0];
}

/** The default folder of an identity that has no sample to copy: where the tool keeps its identities on a host. */
export function defaultIdentityFolder(tool: GatewayEditableTool, name: string): string {
  // A folder name only: Gemini keeps its grant in the member store, and the console reads that folder, never this value.
  if (tool === "gemini" || tool === "subq" || tool === "bedrock" || tool === "grokbuild") return `~/.ais/gateway-members/${tool}/${name}`;
  return join(dirname(TOOL_CONFIGS[tool].identitiesJsonPath), "identities", name);
}

/** Replaces the last path segment equal to `from` with `to`; undefined when no segment matches. */
function deriveConfigDir(configDir: string, from: string, to: string): string | undefined {
  const parts = configDir.split("/");
  const at = parts.lastIndexOf(from);
  if (at < 0) return undefined;
  parts[at] = to;
  return parts.join("/");
}

interface RegistryRead {
  path: string;
  storeFiles: readonly HomeFileMeta[];
  /** Null: the store holds no row yet (the write creates it, only while it is still absent). */
  version: number | null;
  account: string | null;
  file: IdentitiesFile & Record<string, unknown>;
}

/** Reads the tool's registry row. A missing row is an empty registry when `create` is set, else 404. */
async function readRegistry(store: Store, tool: GatewayEditableTool, create: boolean): Promise<RegistryRead> {
  let storeFiles: HomeFileMeta[];
  let row: Awaited<ReturnType<Store["get"]>>[number] | undefined;
  try {
    storeFiles = await store.list(0);
    const meta = findRegistryRow(storeFiles, tool);
    if (meta) {
      row = (await store.get([meta.path]))[0];
      if (!row) throw new HttpError(502, `the gateway store could not read the ${tool} registry`);
    }
  } catch (e) {
    throw storeFailure(e);
  }
  if (!row) {
    if (!create) throw new HttpError(404, `the gateway store holds no ${tool} registry`);
    return { path: registryStorePath(tool), storeFiles, version: null, account: null, file: { version: 1, identities: [] } };
  }
  let file: IdentitiesFile & Record<string, unknown>;
  try {
    const raw = JSON.parse(row.content.toString("utf8")) as Record<string, unknown>;
    parseIdentitiesFile(raw);
    file = raw as IdentitiesFile & Record<string, unknown>;
  } catch {
    throw new HttpError(502, `the ${tool} registry in the gateway store is not valid`);
  }
  return { path: row.path, storeFiles, version: row.version, account: row.account ?? null, file };
}

/** A usage error of an action (bad name, unknown identity) as the HTTP status the console answers. */
function actionFailure(e: unknown): unknown {
  if (!(e instanceof CliUsageError)) return e;
  if (/^No identity named/.test(e.message)) return new HttpError(404, e.message);
  if (/already an identity name or alias/.test(e.message)) return new HttpError(409, e.message);
  return new HttpError(400, e.message);
}

export interface RegistryEdit<R> {
  result: R;
  file: IdentitiesFile;
  path: string;
  /** The row version after the call (unchanged when the edit changed nothing). */
  version: number;
  changed: boolean;
}

/**
 * The one write path of gateway mode: reads the tool's registry row, runs `mutate` on it, validates the result and writes it back
 * by compare-and-swap on the version just read (`expectedVersion: null` creates the row of a tool the store has none for). An edit
 * that changes nothing writes nothing. A write that lost the race is a 409 ("try again"); a store failure is a 502. Nothing is
 * written to a file.
 */
export async function editGatewayRegistry<R>(tool: GatewayEditableTool, deps: GatewayRegistryDeps, mutate: (file: IdentitiesFile, read: RegistryRead) => R, opts: { create?: boolean } = {}): Promise<RegistryEdit<R>> {
  return withGatewayStore(deps, async (store) => {
    const read = await readRegistry(store, tool, opts.create ?? false);
    const before = JSON.stringify(read.file);
    let result: R;
    try {
      result = mutate(read.file, read);
      parseIdentitiesFile(read.file);
    } catch (e) {
      if (e instanceof InvalidIdentitiesFileError) throw new HttpError(400, e.message);
      throw actionFailure(e);
    }
    if (read.version !== null && JSON.stringify(read.file) === before) return { result, file: read.file, path: read.path, version: read.version, changed: false };
    let put: Awaited<ReturnType<Store["put"]>>;
    try {
      put = await store.put(read.path, Buffer.from(`${JSON.stringify(read.file, null, 2)}\n`), { account: read.account, kind: registryKind(tool), expectedVersion: read.version });
    } catch (e) {
      throw storeFailure(e);
    }
    if (!put.ok) throw new HttpError(409, "the registry changed during the write; try again");
    return { result, file: read.file, path: read.path, version: put.version, changed: true };
  });
}

const dtoOf = (tool: GatewayEditableTool, edit: RegistryEdit<unknown>): RegistryDto => {
  const dto = registryDtoOf(tool, edit.path, edit.file);
  // A folder on another machine: this console cannot check it, and a false "missing" would only mislead.
  for (const identity of dto.identities) identity.configDirExists = true;
  return dto;
};

function requireTool(tool: string): GatewayEditableTool {
  if (!isGatewayEditableTool(tool)) throw new HttpError(404, `unknown tool "${tool}"`);
  return tool;
}

/** A configDir as typed by the owner: absolute, or `~/...` (expanded). A relative path would depend on this process's cwd. */
function absoluteConfigDir(raw: string): string {
  if (raw.startsWith("~")) return expandPath(raw);
  if (!raw.startsWith("/")) throw new HttpError(400, `"configDir" must be an absolute path or start with ~/`);
  return raw;
}

/** The identity a login or key write is for: found in the store registry, not retired, not a pool. 404 / 409 as the local path says. */
export async function gatewayRegistryIdentity(toolRaw: string, identityName: string, deps: GatewayRegistryDeps): Promise<{ tool: GatewayEditableTool; identity: Identity }> {
  const tool = requireTool(toolRaw);
  return withGatewayStore(deps, async (store) => {
    const { file } = await readRegistry(store, tool, false);
    const identity = findIdentityByNameOrAlias(file.identities, identityName);
    if (!identity || (tool === "gemini" && parseTombstones(file.deleted).some((row) => row.name === identity.name && tombstoneCovers(row, identity)))) {
      throw new HttpError(404, `identity "${identityName}" not found in ${tool}'s registry`);
    }
    if (isRetired(identity)) throw new HttpError(409, `identity "${identityName}" is retired; unretire it first`);
    if (identity.swapPool) throw new HttpError(409, `"${identity.name}" is a gateway pool and has no account login; log in to a member account instead`);
    return { tool, identity };
  });
}

/* ------------------------------ identity CRUD ----------------------------- */

export async function gatewayCreateIdentity(toolRaw: string, body: CreateBody, deps: GatewayRegistryDeps = {}): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  const edit = await editGatewayRegistry(
    tool,
    deps,
    (file) => {
      if (typeof body.name !== "string" || typeof body.label !== "string") throw new HttpError(400, `"name" and "label" are required`);
      // The folder: as typed, else copied from the first active identity's pattern, else where the tool keeps its identities.
      const sample = file.identities.find((i) => !i.swapPool && !isRetired(i));
      const configDir = body.configDir
        ? absoluteConfigDir(body.configDir)
        : (sample ? deriveConfigDir(sample.configDir, sample.name, body.name) : undefined) ?? defaultIdentityFolder(tool, body.name);
      return createIdentity(file, {
        name: body.name,
        label: body.label,
        ...(body.description !== undefined ? { description: body.description } : {}),
        configDir,
        ...(body.directories?.length ? { directories: body.directories } : {}),
        ...(body.aliases?.length ? { aliases: body.aliases } : {}),
      });
    },
    { create: true },
  );
  // The key goes into the credential store after the registry row, like the local path (a failed key never rolls the identity back),
  // but a failure is an error the owner sees, never a silent miss.
  if (body.apiKey && tool === "zai") {
    const created = edit.result;
    try {
      await gatewayWriteZaiKey(created.name, body.apiKey, deps);
    } catch (e) {
      const why = e instanceof HttpError ? e.message : "store failed";
      throw new HttpError(e instanceof HttpError && e.status < 500 ? e.status : 502, `identity "${created.name}" was created, but its key was not saved to the gateway store (${why}); set the key again`);
    }
  }
  return dtoOf(tool, edit);
}

export async function gatewayUpdateIdentity(toolRaw: string, name: string, body: UpdateBody, deps: GatewayRegistryDeps = {}): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  checkUpdateBody(tool, body);
  return dtoOf(tool, await editGatewayRegistry(tool, deps, (file) => updateIdentity(file, name, updateInputOf(body, absoluteConfigDir))));
}

export async function gatewayDeleteIdentity(toolRaw: string, name: string, deps: GatewayRegistryDeps = {}): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  const edit = await editGatewayRegistry(tool, deps, (file) => deleteIdentity(file, name));
  // Like a retirement: the stored credentials go too, so a later identity of the same name never inherits the old key.
  if (!edit.result.swapPool) await purgeGatewayCredentials(tool, edit.result, deps, new Date());
  return dtoOf(tool, edit);
}

/** What a retirement removed from the store and what it could not. Row paths and tool names only, never values. */
export interface GatewayPurgeReport {
  removed: string[];
  warnings: string[];
}

/** The content a credential row keeps after a retirement: no token, no key, nothing a gateway or a replica could use. */
const REVOKED_ROW = "{}\n";

/**
 * Writes one row by compare-and-swap, re-reading the version when another writer won the race. `next` gets the current row (or
 * undefined) and returns what to write, or undefined to leave the row as it is. True when a row was written.
 */
async function casRow(
  store: Store,
  path: string,
  account: string,
  next: (row: Awaited<ReturnType<Store["get"]>>[number] | undefined) => { content: string; kind: "login" | "hostfile" | "marker" } | undefined,
): Promise<boolean> {
  for (let i = 0; i < ATTEMPTS; i++) {
    const row = (await store.get([path]))[0];
    const out = next(row);
    if (!out) return false;
    const put = await store.put(path, Buffer.from(out.content), { account, kind: out.kind, expectedVersion: row ? row.version : null });
    if (put.ok) return true;
  }
  throw new HttpError(409, "a credential row changed during the retirement; try again");
}

/** `providers.<provider>.api_key` removed from a crush.json text; undefined when the text holds no such key (or is not JSON). */
function stripApiKey(text: string, provider: string): string | undefined {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const providers = json.providers as Record<string, unknown> | undefined;
    const entry = providers?.[provider];
    if (!entry || typeof entry !== "object" || !("api_key" in entry)) return undefined;
    const { api_key: _removed, ...rest } = entry as Record<string, unknown>;
    return `${JSON.stringify({ ...json, providers: { ...providers, [provider]: rest } }, null, 2)}\n`;
  } catch {
    return undefined;
  }
}

/** `provider` removed from a pi auth.json text; undefined when the text holds no such entry (or is not JSON). */
function stripPiProvider(text: string, provider: string): string | undefined {
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    if (!json || typeof json !== "object" || !(provider in json)) return undefined;
    const { [provider]: _removed, ...rest } = json;
    return `${JSON.stringify(rest, null, 2)}\n`;
  } catch {
    return undefined;
  }
}

/** Adds `fingerprints` to the `login-replaced.json` marker row beside `loginPath`, keeping the ones already recorded. */
async function recordReplacedFingerprints(store: Store, loginPath: string, account: string, fingerprints: string[], now: Date): Promise<void> {
  const markerPath = `${loginPath.slice(0, loginPath.lastIndexOf("/") + 1)}${REPLACED_MARKER_FILE}`;
  await casRow(store, markerPath, account, (row) => {
    let earlier: string[] = [];
    try {
      const parsed = row ? (JSON.parse(row.content.toString("utf8")) as { fingerprints?: unknown }) : undefined;
      if (Array.isArray(parsed?.fingerprints)) earlier = parsed.fingerprints.filter((f): f is string => typeof f === "string");
    } catch {
      // An unreadable marker is replaced.
    }
    return { content: `${JSON.stringify({ at: now.toISOString(), fingerprints: [...new Set([...earlier, ...fingerprints])] })}\n`, kind: "marker" };
  });
}

/**
 * Removes the credentials of a retired identity from the store (hard rule: a retired identity loses its credentials, and `unretire`
 * never restores them). The store client has no delete, and the gateway refuses to blank a `login` row, so each login row of the
 * account (`<tool>/<identity>`) is overwritten with an empty tombstone and its kind becomes `marker`: no token stays in the database,
 * the row no longer counts as a login of the account, and a later `unretire` finds nothing to bring back. A zai key and the copy a
 * same-named pi identity holds are stripped entry by entry, as the local purge does. A `login-revoked.json` marker row records it.
 */
async function purgeGatewayCredentials(tool: GatewayEditableTool, identity: Identity, deps: GatewayRegistryDeps, now: Date): Promise<GatewayPurgeReport> {
  const report: GatewayPurgeReport = { removed: [], warnings: [] };
  const account = `${tool}/${identity.name}`;
  await withGatewayStore(deps, async (store) => {
    try {
      const metas = (await store.list(0)).filter((m) => (m.kind === "login" || m.kind === "hostfile") && m.account === account);
      for (const meta of metas) {
        const crush = tool === "zai" && basename(meta.path) === "crush.json";
        const hostfile = meta.kind === "hostfile";
        // The refresh tokens of the row go to `login-replaced.json` first, so an offline host that still holds the retired token
        // can never upload it over the tombstone. A fresh sign-in after `unretire` has another fingerprint and passes the guard.
        const current = (await store.get([meta.path]))[0];
        if (current && (current.kind === "login" || current.kind === "hostfile")) {
          const fps = refreshFingerprints(current.content.toString("utf8"));
          if (fps.length > 0) await recordReplacedFingerprints(store, meta.path, account, fps, now);
        }
        const done = await casRow(store, meta.path, account, (row) => {
          // A row that is gone, or no longer a login or host file, has nothing left to remove.
          if (!row || (row.kind !== "login" && row.kind !== "hostfile")) return undefined;
          if (crush) {
            // Only the key goes; the rest of the file holds no secret.
            const next = stripApiKey(row.content.toString("utf8"), "zai");
            if (next !== undefined) return { content: next, kind: hostfile ? "hostfile" : "login" };
            if (hostfile) return undefined;
          }
          return { content: REVOKED_ROW, kind: "marker" };
        });
        if (done) report.removed.push(meta.path);
      }
      const piProvider = PI_PROVIDER_FOR_TOOL[tool as ToolConfig["toolName"]];
      if (piProvider && tool !== "pi") {
        try {
          const pi = await readRegistry(store, "pi", false);
          const twin = findIdentityByNameOrAlias(pi.file.identities, identity.name);
          if (twin) {
            const path = credentialRowPath(twin.configDir, "auth.json");
            const piAccount = `pi/${twin.name}`;
            const done = await casRow(store, path, piAccount, (row) => {
              const text = row?.content.toString("utf8");
              const next = text === undefined ? undefined : stripPiProvider(text, piProvider);
              if (!row || text === undefined || next === undefined) return undefined;
              // The gateway refuses a login write that stops being refreshable: the last refreshable entry goes as a tombstone row.
              const stays = !isRefreshableLogin(text) || isRefreshableLogin(next);
              return stays ? { content: next, kind: "login" } : { content: REVOKED_ROW, kind: "marker" };
            });
            if (done) report.removed.push(`${path} (${piProvider})`);
          }
        } catch (e) {
          if (e instanceof HttpError && e.status === 409) throw e;
          report.warnings.push(`The copy of the ${tool} login in a same-named pi identity could not be checked in the store; remove it there if it exists.`);
        }
      }
      try {
        // Where the gateway keeps the account's files: the member store for claude and codex, the identity folder for the rest.
        const path = isMemberStoreTool(tool) ? credentialRowPath(memberDir(tool, identity.name), "login-revoked.json") : credentialRowPath(identity.configDir, "login-revoked.json");
        await casRow(store, path, account, () => ({ content: `${JSON.stringify({ at: now.toISOString(), code: "retired", fingerprint: "" })}\n`, kind: "marker" }));
      } catch (e) {
        if (e instanceof HttpError && e.status === 409) throw e;
        report.warnings.push("The retirement marker row could not be written to the store; the credentials are removed all the same.");
      }
    } catch (e) {
      const why = e instanceof HttpError ? e.message : storeFailure(e).message;
      throw new HttpError(e instanceof HttpError && e.status < 500 ? e.status : 502, `identity "${identity.name}" is retired, but its credentials could not all be removed from the gateway store (${why}); retire it again to finish`);
    }
  });
  return report;
}

/**
 * Retires an identity in the store registry and removes its credentials from the store. A retired identity keeps its entry (name and
 * aliases stay taken) and is excluded from every selection and live-probe path. Its login rows are tombstoned (see
 * `purgeGatewayCredentials`), so `unretire` never restores a usable credential. Retiring an identity that is already retired runs the
 * purge again: that finishes a retirement whose first purge failed. Nothing is purged from this pod's disk, because nothing was stored there.
 */
export async function gatewayRetireIdentity(toolRaw: string, name: string, deps: GatewayRegistryDeps = {}, now: () => Date = () => new Date()): Promise<RegistryDto & { purge: GatewayPurgeReport }> {
  const tool = requireTool(toolRaw);
  const edit = await editGatewayRegistry(tool, deps, (file) => {
    if (!findIdentityByNameOrAlias(file.identities, name)) throw new HttpError(404, `no identity named "${name}"`);
    return retireIdentity(file, name, now());
  });
  const purge = edit.result.swapPool ? { removed: [], warnings: [] } : await purgeGatewayCredentials(tool, edit.result, deps, now());
  return { ...dtoOf(tool, edit), purge };
}

export async function gatewayUnretireIdentity(toolRaw: string, name: string, deps: GatewayRegistryDeps = {}, now: () => Date = () => new Date()): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  return dtoOf(
    tool,
    await editGatewayRegistry(tool, deps, (file) => {
      const found = findIdentityByNameOrAlias(file.identities, name);
      if (!found) throw new HttpError(404, `no identity named "${name}"`);
      if (!isRetired(found)) throw new HttpError(409, `"${name}" is not retired`);
      return unretireIdentity(file, name, now());
    }),
  );
}

export async function gatewayMutateDirectory(toolRaw: string, name: string, pattern: string, add: boolean, deps: GatewayRegistryDeps = {}): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  return dtoOf(tool, await editGatewayRegistry(tool, deps, (file) => (add ? addDirectory(file, name, pattern) : removeDirectory(file, name, pattern))));
}

export async function gatewayMutateAlias(toolRaw: string, name: string, alias: string, add: boolean, deps: GatewayRegistryDeps = {}): Promise<RegistryDto> {
  const tool = requireTool(toolRaw);
  return dtoOf(tool, await editGatewayRegistry(tool, deps, (file) => (add ? addAlias(file, name, alias) : removeAlias(file, name, alias))));
}

/* --------------------------------- reading -------------------------------- */

/** Read every registry from one store listing and one batch. */
export async function readGatewayRegistries(deps: GatewayRegistryDeps) {
  return withGatewayStore(deps, async (store) => {
    const files = await store.list(0);
    const wanted = GATEWAY_EDITABLE_TOOLS.map((tool) => ({ tool, path: findRegistryRow(files, tool)?.path }));
    const rows = new Map((await store.get(wanted.flatMap(({ path }) => path ? [path] : []))).map((row) => [row.path, row]));
    const registries = wanted.map(({ tool, path }) => {
      const row = path ? rows.get(path) : undefined;
      if (path && !row) throw new Error("registry row was not read");
      const file = row ? parseIdentitiesFile(JSON.parse(row.content.toString("utf8"))) : { version: 1 as const, identities: [] };
      return { tool, path, file };
    });
    return { files, registries };
  });
}

/** Reads the registered accounts and their saved sign-in state without waiting for the local mirror. */
export async function readGatewayGeminiAccounts(deps: GatewayRegistryDeps, snapshot?: { file: IdentitiesFile; files: readonly HomeFileMeta[] }) {
  return withGatewayStore(deps, async (store) => {
    try {
      const { file, storeFiles } = snapshot
        ? { file: snapshot.file, storeFiles: snapshot.files }
        : await readRegistry(store, "gemini", true);
      const deleted = parseTombstones(file.deleted);
      const identities = file.identities.filter((identity) => !deleted.some((row) => row.name === identity.name && tombstoneCovers(row, identity)));
      const metasByName = new Map<string, Map<string, HomeFileMeta>>();
      for (const meta of storeFiles) {
        if (!meta.account?.startsWith("gemini/")) continue;
        const name = meta.account.slice("gemini/".length);
        const base = basename(meta.path);
        const suffix = `gemini/${name}/${base}`;
        if (!isGeminiIdentityName(name) || (meta.path !== suffix && !meta.path.endsWith(`/${suffix}`))) continue;
        const accepted = base === GEMINI_GRANT_FILE ? meta.kind === "login"
          : (base === GEMINI_BLOCKED_FILE || base === GEMINI_REVOKED_FILE) && meta.kind === "marker";
        if (!accepted) continue;
        const byFile = metasByName.get(name) ?? new Map<string, HomeFileMeta>();
        if ((byFile.get(base)?.version ?? -1) < meta.version) byFile.set(base, meta);
        metasByName.set(name, byFile);
      }
      const paths = [...metasByName.values()].flatMap((rows) => [...rows.values()].map((row) => row.path));
      const stored = new Map((paths.length ? await store.get(paths) : []).map((row) => [row.path, row]));
      const logins = new Map([...metasByName].sort(([a], [b]) => a.localeCompare(b)).map(([name, metas]) => {
        const content = (base: string) => {
          const meta = metas.get(base);
          if (!meta) return undefined;
          const row = stored.get(meta.path);
          if (!row) throw new HttpError(502, "the gateway store could not read a Gemini sign-in row");
          return row.kind === meta.kind && row.account === meta.account ? row.content.toString("utf8") : undefined;
        };
        const grant = parseGeminiGrant(content(GEMINI_GRANT_FILE) ?? "");
        return [name, { grant, blocked: parseGeminiBlocked(content(GEMINI_BLOCKED_FILE), grant), revoked: parseGeminiRevoked(content(GEMINI_REVOKED_FILE), grant) }] as const;
      }));
      const live = new Set(identities.filter((identity) => !isRetired(identity) && !identity.swapPool).map((identity) => identity.name));
      const members = [...logins].filter(([name, login]) => live.has(name) && login.grant && !login.blocked && !login.revoked).map(([name]) => name);
      return { identities, logins, members };
    } catch (e) {
      throw storeFailure(e);
    }
  });
}

/**
 * Gateway-only providers whose account registries are `derived` rows in the PostgreSQL store (never on a pod's local disk).
 * `listGatewayRegistries` reads these directly from the store alongside the wrapped tools instead of the disk `GATEWAY_ONLY_READERS`.
 */
const GATEWAY_STORE_ONLY_TOOLS = ["gemini", "subq", "bedrock", "grokbuild"] as const;
const isGatewayStoreOnlyTool = (tool: string): boolean => (GATEWAY_STORE_ONLY_TOOLS as readonly string[]).includes(tool);

/**
 * GET /api/identities in gateway mode. The wrapped and editable gateway-only registries come from the store.
 */
export async function listGatewayRegistries(deps: GatewayRegistryDeps = {}): Promise<RegistriesDto> {
  const snapshot = await readGatewayRegistries(deps).catch((e) => { throw storeFailure(e); });
  const gemini = snapshot.registries.find(({ tool }) => tool === "gemini")!;
  const { identities, logins, members } = await readGatewayGeminiAccounts(deps, { file: gemini.file, files: snapshot.files });
  const names = new Set(identities.map((identity) => identity.name));
  const orphaned = [...logins].flatMap(([name, { grant, blocked }]) => !names.has(name) && (grant || blocked)
    ? [{ name, label: name, configDir: defaultIdentityFolder("gemini", name) }]
    : []);
  const registries = snapshot.registries.map(({ tool, path, file }) => {
    const dto = registryDtoOf(tool, path ?? registryStorePath(tool), tool === "gemini" ? { ...file, identities: [...identities, ...orphaned] } : file);
    if (isGatewayStoreOnlyTool(tool)) dto.readOnly = true;
    if (tool !== "gemini") return dto;
    for (const [index, entry] of dto.identities.entries()) {
      if (entry.retired) entry.excluded = "retired";
      else if (index >= identities.length) entry.excluded = "unknown";
      else if (identities[index]?.swapPool) entry.excluded = "pool";
    }
    if (members.length) {
      const pool = geminiPoolIdentity(members);
      dto.identities.push({ ...registryDtoOf(tool, "", { version: 1, identities: [pool] }).identities[0]!, configDirExists: false, swapPool: pool.swapPool });
    }
    return dto;
  });
  const emptyReader = async () => ({ path: "", file: { version: 1 as const, identities: [] } });
  const gatewayOnly = (await listRegistries([], { gatewayOnly: { ...GATEWAY_ONLY_READERS, gemini: emptyReader, subq: emptyReader, bedrock: emptyReader, grokbuild: emptyReader } })).registries.filter(
    (r) => !isGatewayStoreOnlyTool(r.toolName),
  );
  const wrapped = registries.filter((r) => !isGatewayStoreOnlyTool(r.toolName));
  const storeOnly = registries.filter((r) => isGatewayStoreOnlyTool(r.toolName));
  return { registries: [...wrapped, ...gatewayOnly, ...storeOnly] };
}

/**
 * Pool refs across every provider in gateway mode: reads each tool's registry row directly from the PostgreSQL store (never from
 * local disk registry files), then appends derived gateway-only pools such as Gemini's `agent-pool`.
 */
export async function loadGatewayPoolRefs(
  deps: GatewayRegistryDeps = {},
  gatewayOnlyPools: () => Promise<PoolRef[]> = () => loadGatewayOnlyPoolRefs(async () => (await readGatewayGeminiAccounts(deps)).members),
): Promise<PoolRef[]> {
  const storePools = await withGatewayStore(deps, async (store) => {
    try {
      const metas = (await store.list(0)).filter((m) => m.kind === "registry" || m.kind === "derived");
      const wanted = GATEWAY_EDITABLE_TOOLS.map((tool) => ({
        tool,
        meta: metas.find((m) => m.kind === registryKind(tool) && registryRowPattern(tool).test(m.path)),
      }));
      const rows = await store.get(wanted.flatMap((w) => (w.meta ? [w.meta.path] : [])));
      const out: PoolRef[] = [];
      for (const { tool, meta } of wanted) {
        if (!meta) continue;
        const row = rows.find((r) => r.path === meta.path);
        if (!row) throw new HttpError(502, `the gateway store could not read the ${tool} registry`);
        const file = parseIdentitiesFile(JSON.parse(row.content.toString("utf8")));
        out.push(...poolRefsFromFile(tool, file));
      }
      return out;
    } catch (e) {
      throw storeFailure(e);
    }
  });
  const seen = new Set(storePools.map((p) => `${p.tool}/${p.name}`));
  const derived = (await gatewayOnlyPools()).filter((p) => !seen.has(`${p.tool}/${p.name}`));
  return [...storePools, ...derived];
}

/* ------------------------------- credentials ------------------------------ */

const ATTEMPTS = 3;

/** The home-relative store path of a file inside an identity folder. The folder is a host path; it is translated to this process's home first. */
export function credentialRowPath(configDir: string, file: string): string {
  const abs = join(translateHostPath(expandPath(configDir)), file);
  const rel = relative(homedir(), abs);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) throw new HttpError(500, "the identity folder is outside this console's home, so its store row path cannot be formed");
  return rel.split(sep).join("/");
}

/**
 * Writes one credential file as a store row (kind login, account `<tool>/<identity>`), by compare-and-swap, and fails loudly when the
 * store did not take it: the caller must never report success for a credential that only an ephemeral disk would hold. `next` gets the
 * current content (or undefined for a new row) and returns the new text.
 */
export async function putGatewayCredential(tool: string, identity: string, path: string, deps: GatewayRegistryDeps, next: (current: string | undefined) => string, kind: "login" | "marker" = "login"): Promise<void> {
  await withGatewayStore(deps, async (store) => {
    for (let i = 0; i < ATTEMPTS; i++) {
      let row: Awaited<ReturnType<Store["get"]>>[number] | undefined;
      let put: Awaited<ReturnType<Store["put"]>>;
      try {
        row = (await store.get([path]))[0];
        put = await store.put(path, Buffer.from(next(row?.content.toString("utf8"))), { account: `${tool}/${identity}`, kind, expectedVersion: row ? row.version : null });
      } catch (e) {
        throw storeFailure(e);
      }
      if (put.ok) return;
    }
    throw new HttpError(409, "the credential row changed during the write; try again");
  });
}

/** The text of one store row, or undefined when the store has none. A store failure is a 502. */
export async function readGatewayRow(path: string, deps: GatewayRegistryDeps): Promise<string | undefined> {
  return withGatewayStore(deps, async (store) => {
    try {
      return (await store.get([path]))[0]?.content.toString("utf8");
    } catch (e) {
      throw storeFailure(e);
    }
  });
}

/**
 * POST /api/auth/bedrock-key in gateway mode: the API key and region go into the bedrock identity's member-store row
 * (`.ais/gateway-members/bedrock/<identity>/api-key.json`, kind login, account `bedrock/<identity>`) by compare-and-swap. Nothing is written
 * to disk, the key is never echoed or logged, and a retired or unknown identity is refused. The region must be a strict AWS region id, because
 * the gateway builds the upstream host from it.
 */
export async function gatewayWriteBedrockKey(identityName: string, apiKey: unknown, region: unknown, deps: GatewayRegistryDeps = {}): Promise<{ ok: true; fingerprint: string; region: string }> {
  if (!isBedrockApiKey(apiKey)) throw new HttpError(400, "apiKey must be one token of printable characters without spaces (at most 4096)");
  if (!isBedrockRegion(region)) throw new HttpError(400, `region must be an AWS region id such as us-east-1 (letters, digits and hyphens only)`);
  const { identity } = await gatewayRegistryIdentity("bedrock", identityName, deps);
  if (!isBedrockIdentityName(identity.name)) throw new HttpError(400, "the identity name is not valid");
  // The row path is the member store's: the same file a replica reads from its home.
  const path = credentialRowPath(join(memberDir("bedrock", identity.name)), BEDROCK_KEY_FILE);
  await putGatewayCredential("bedrock", identity.name, path, deps, () => bedrockKeyContent({ apiKey, region }));
  return { ok: true, fingerprint: bedrockFingerprint(apiKey), region };
}

/**
 * Reads the Bedrock registry row and each live identity's key row (`api-key.json`) from the PostgreSQL gateway store.
 * Used by both `gatewayBedrockAuthEntries` (GET /api/auth) and `bedrockCandidates` (ensureGatewayApps) in gateway mode.
 */
export async function readGatewayBedrockState(deps: GatewayRegistryDeps = {}): Promise<{ file: IdentitiesFile; keys: Map<string, ReturnType<typeof parseBedrockKey>> }> {
  return withGatewayStore(deps, async (store) => {
    const read = await readRegistry(store, BEDROCK_PROVIDER, true);
    const names = read.file.identities.filter((i) => !isRetired(i) && !i.swapPool).map((i) => i.name);
    const metas = (await store.list(0)).filter((m) => m.kind === "login" && m.path.endsWith(`/${BEDROCK_KEY_FILE}`) && names.some((n) => m.account === `${BEDROCK_PROVIDER}/${n}`));
    const rows = metas.length > 0 ? await store.get(metas.map((m) => m.path)) : [];
    const keys = new Map<string, ReturnType<typeof parseBedrockKey>>();
    for (const row of rows) {
      const prefix = `${BEDROCK_PROVIDER}/`;
      if (!row.account?.startsWith(prefix)) continue;
      const parsed = parseBedrockKey(row.content.toString("utf8"));
      if (parsed) keys.set(row.account.slice(prefix.length), parsed);
    }
    return { file: read.file, keys };
  });
}

/**
 * The Auth page rows of the Bedrock accounts, from the store: one row per registry account that is not retired. `ok` when its key row holds a
 * usable key and region (the detail names the region and the key fingerprint, never the key), `missing` when the account has no key yet.
 * A store that cannot be read gives no rows (the page must still load).
 */
export async function gatewayBedrockAuthEntries(deps: GatewayRegistryDeps = {}): Promise<AuthEntryDto[]> {
  try {
    const { file, keys } = await readGatewayBedrockState(deps);
    const names = file.identities.filter((i) => !isRetired(i) && !i.swapPool).map((i) => i.name);
    return names.map((identity): AuthEntryDto => {
      const key = keys.get(identity);
      return key
        ? { toolName: BEDROCK_PROVIDER, identity, kind: "apikey", state: "ok", detail: `Bedrock API key ${bedrockFingerprint(key.apiKey)}, region ${key.region}`, fixable: ["bedrock-key"] }
        : { toolName: BEDROCK_PROVIDER, identity, kind: "apikey", state: "missing", detail: "no Bedrock API key yet: set the key and the AWS region", fixable: ["bedrock-key"] };
    });
  } catch {
    return [];
  }
}

/**
 * POST /api/auth/grokbuild-key in gateway mode: stores a Cursor User API key in the grokbuild identity's member-store row
 * (`.ais/gateway-members/grokbuild/<identity>/api-key.json`, kind login, account `grokbuild/<identity>`) by compare-and-swap.
 * Nothing is written to disk and the key is never echoed or logged.
 */
export async function gatewayWriteGrokbuildKey(
  identityName: string,
  apiKey: unknown,
  opts: { email?: unknown; apiKeyExpiresAtMs?: unknown } = {},
  deps: GatewayRegistryDeps = {},
): Promise<{ ok: true; fingerprint: string }> {
  if (!isGrokbuildApiKey(apiKey)) throw new HttpError(400, "apiKey must be one token of printable characters without spaces (at most 4096)");
  const email = typeof opts.email === "string" && opts.email.trim().length > 0 ? opts.email.trim() : undefined;
  const apiKeyExpiresAtMs = typeof opts.apiKeyExpiresAtMs === "number" && Number.isFinite(opts.apiKeyExpiresAtMs) ? opts.apiKeyExpiresAtMs : undefined;
  const { identity } = await gatewayRegistryIdentity("grokbuild", identityName, deps);
  if (!isGrokbuildIdentityName(identity.name)) throw new HttpError(400, "the identity name is not valid");
  const path = credentialRowPath(join(memberDir("grokbuild", identity.name)), GROKBUILD_KEY_FILE);
  await putGatewayCredential("grokbuild", identity.name, path, deps, () =>
    grokbuildKeyContent({
      apiKey,
      ...(email !== undefined ? { email } : {}),
      ...(apiKeyExpiresAtMs !== undefined ? { apiKeyExpiresAtMs } : {}),
    }),
  );
  return { ok: true, fingerprint: grokbuildFingerprint(apiKey) };
}

/**
 * Reads the Grok Build registry row and each live identity's key row (`api-key.json`) from the PostgreSQL gateway store.
 * Used by both `gatewayGrokbuildAuthEntries` (GET /api/auth) and `grokbuildCandidates` (ensureGatewayApps) in gateway mode.
 */
export async function readGatewayGrokbuildState(deps: GatewayRegistryDeps = {}): Promise<{ file: IdentitiesFile; keys: Map<string, ReturnType<typeof parseGrokbuildKey>> }> {
  return withGatewayStore(deps, async (store) => {
    const read = await readRegistry(store, GROKBUILD_PROVIDER, true);
    const names = read.file.identities.filter((i) => !isRetired(i) && !i.swapPool).map((i) => i.name);
    const metas = (await store.list(0)).filter((m) => m.kind === "login" && m.path.endsWith(`/${GROKBUILD_KEY_FILE}`) && names.some((n) => m.account === `${GROKBUILD_PROVIDER}/${n}`));
    const rows = metas.length > 0 ? await store.get(metas.map((m) => m.path)) : [];
    const keys = new Map<string, ReturnType<typeof parseGrokbuildKey>>();
    for (const row of rows) {
      const prefix = `${GROKBUILD_PROVIDER}/`;
      if (!row.account?.startsWith(prefix)) continue;
      const parsed = parseGrokbuildKey(row.content.toString("utf8"));
      if (parsed) keys.set(row.account.slice(prefix.length), parsed);
    }
    return { file: read.file, keys };
  });
}

/**
 * The Auth page rows of the Grok Build accounts, from the gateway store: one row per non-retired registry account.
 * Reports only the key fingerprint (never the key value).
 */
export async function gatewayGrokbuildAuthEntries(deps: GatewayRegistryDeps = {}): Promise<AuthEntryDto[]> {
  try {
    const { file, keys } = await readGatewayGrokbuildState(deps);
    const names = file.identities.filter((i) => !isRetired(i) && !i.swapPool).map((i) => i.name);
    const nowMs = Date.now();
    return names.map((identity): AuthEntryDto => {
      const key = keys.get(identity);
      if (!key) {
        return { toolName: GROKBUILD_PROVIDER, identity, kind: "apikey", state: "missing", detail: "no Grok Build API key yet: set the key", fixable: ["grokbuild-key"] };
      }
      if (isGrokbuildKeyExpired(key, nowMs)) {
        return { toolName: GROKBUILD_PROVIDER, identity, kind: "apikey", state: "expired", detail: `Grok Build API key ${grokbuildFingerprint(key.apiKey)} expired`, fixable: ["grokbuild-key"] };
      }
      return { toolName: GROKBUILD_PROVIDER, identity, kind: "apikey", state: "ok", detail: `Grok Build API key ${grokbuildFingerprint(key.apiKey)}`, fixable: ["grokbuild-key"] };
    });
  } catch {
    return [];
  }
}

/** POST /api/auth/zai-key in gateway mode: the key goes into the zai identity's `crush.json` row. Nothing is written to disk. */
export async function gatewayWriteZaiKey(identityName: string, apiKey: string, deps: GatewayRegistryDeps = {}): Promise<{ ok: true }> {
  if (!apiKey) throw new HttpError(400, "apiKey must not be empty");
  const { identity } = await gatewayRegistryIdentity("zai", identityName, deps);
  const path = credentialRowPath(identity.configDir, "crush.json");
  await putGatewayCredential("zai", identity.name, path, deps, (current) => {
    let existing: Record<string, unknown> = {};
    try {
      existing = current ? (JSON.parse(current) as Record<string, unknown>) : {};
    } catch {
      // An unreadable row is replaced: the key being saved is the one that counts.
    }
    return zaiAuthContent(existing, apiKey);
  });
  return { ok: true };
}

/**
 * Reads the SubQ registry row and each live identity's key row (`subqKeyRowPath`) from the PostgreSQL gateway store.
 * Used by both `gatewaySubqAuthEntries` (GET /api/auth) and `subqCandidates` (ensureGatewayApps) in gateway mode.
 */
export async function readGatewaySubqState(deps: GatewayRegistryDeps = {}): Promise<{ file: IdentitiesFile; keys: Map<string, string> }> {
  return withGatewayStore(deps, async (store) => {
    const read = await readRegistry(store, SUBQ_PROVIDER, true);
    const live = read.file.identities.filter((i) => !isRetired(i) && !i.swapPool);
    const paths = live.map((i) => subqKeyRowPath(i.name));
    const rows = paths.length > 0 ? await store.get(paths) : [];
    const byPath = new Map(rows.map((r) => [r.path, r] as const));
    const keys = new Map<string, string>();
    for (const identity of live) {
      const row = byPath.get(subqKeyRowPath(identity.name));
      if (!row || row.kind !== "login") continue;
      const key = parseSubqKey(row.content.toString("utf8"));
      if (key !== undefined) keys.set(identity.name, key);
    }
    return { file: read.file, keys };
  });
}

/**
 * The Auth page rows of the SubQ accounts, from the store: one row per registry account that is not retired. `ok` when its key row
 * holds a non-empty API key (the detail names the key by fingerprint only), `missing` when the account has no key yet.
 * A store that cannot be read gives no rows (the page must still load).
 */
export async function gatewaySubqAuthEntries(deps: GatewayRegistryDeps = {}): Promise<AuthEntryDto[]> {
  try {
    const { file, keys } = await readGatewaySubqState(deps);
    const names = file.identities
      .filter((i) => !isRetired(i) && !i.swapPool)
      .map((i) => i.name)
      .sort((a, b) => a.localeCompare(b));
    return names.map((identity): AuthEntryDto => {
      const key = keys.get(identity);
      return key
        ? { toolName: SUBQ_PROVIDER, identity, kind: "apikey", state: "ok", detail: `SubQ API key stored (${subqKeyFingerprint(key)})`, fixable: ["subq-key"] }
        : { toolName: SUBQ_PROVIDER, identity, kind: "apikey", state: "missing", detail: "no SubQ API key yet: set it to let the gateway use this account", fixable: ["subq-key"] };
    });
  } catch {
    return [];
  }
}

/**
 * POST /api/auth/subq-key in gateway mode: the key goes into the SubQ identity's `api-key.json` row (account `subq/<identity>`, kind
 * login). Nothing is written to disk and the key is never echoed. The identity must be in the SubQ registry and not retired.
 */
export async function gatewayWriteSubqKey(identityName: string, apiKey: string, deps: GatewayRegistryDeps = {}): Promise<{ ok: true }> {
  if (typeof apiKey !== "string" || apiKey.trim() === "") throw new HttpError(400, "apiKey must not be empty");
  if (apiKey.length > 4096) throw new HttpError(400, "apiKey is too long (4096 characters at most)");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(apiKey.trim())) throw new HttpError(400, "apiKey must not contain control characters or line breaks");
  const { identity } = await gatewayRegistryIdentity(SUBQ_PROVIDER, identityName, deps);
  await putGatewayCredential(SUBQ_PROVIDER, identity.name, subqKeyRowPath(identity.name), deps, () => subqKeyContent(apiKey));
  return { ok: true };
}

/**
 * Reads the registry row and per-identity credential rows for `zai`, `kimi`, `grok` or `opencode` directly from the
 * PostgreSQL gateway store (gateway mode). Returns the registry file and the set of live, non-pool identities that hold
 * a usable credential row in the store.
 */
export async function readGatewayToolCredentials(
  tool: "zai" | "kimi" | "grok" | "opencode",
  deps: GatewayRegistryDeps = {},
  nowMs: number = Date.now(),
): Promise<{ file: IdentitiesFile; eligible: Set<string> }> {
  return withGatewayStore(deps, async (store) => {
    const read = await readRegistry(store, tool, true);
    const live = read.file.identities.filter((i) => !isRetired(i) && !i.swapPool);
    const pathsFor = (identity: Identity): string[] => {
      switch (tool) {
        case "zai":
          return [credentialRowPath(identity.configDir, "crush.json")];
        case "kimi":
          return [credentialRowPath(identity.configDir, join("credentials", "kimi-code.json"))];
        case "grok":
          return [credentialRowPath(identity.configDir, "auth.json")];
        case "opencode":
          return [
            credentialRowPath(identity.configDir, join("data", "opencode", "ais-gateway-key.json")),
            credentialRowPath(identity.configDir, join("data", "opencode", "auth.json")),
          ];
      }
    };
    const allPaths = [...new Set(live.flatMap(pathsFor))];
    const rows = allPaths.length > 0 ? await store.get(allPaths) : [];
    const byPath = new Map(rows.filter((r) => r.kind === "login" || r.kind === "hostfile" || r.kind === "derived").map((r) => [r.path, r.content.toString("utf8")] as const));
    const eligible = new Set<string>();
    const parseJsonObj = (text: string | undefined): Record<string, unknown> | undefined => {
      if (!text) return undefined;
      try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
      } catch {
        return undefined;
      }
    };
    for (const identity of live) {
      const [p0, p1] = pathsFor(identity);
      let ok = false;
      if (tool === "zai") {
        const text = p0 ? byPath.get(p0) : undefined;
        ok = text !== undefined && parseZaiApiKey(text) !== undefined;
      } else if (tool === "kimi") {
        const raw = parseJsonObj(p0 ? byPath.get(p0) : undefined);
        const grant = raw ? parseNativeKimiGrant(raw) : undefined;
        ok = grant !== undefined && isUsableOAuthGrant(grant, nowMs);
      } else if (tool === "grok") {
        const raw = parseJsonObj(p0 ? byPath.get(p0) : undefined);
        const grant = raw ? parseNativeGrokGrant(raw)?.grant : undefined;
        ok = grant !== undefined && isUsableOAuthGrant(grant, nowMs);
      } else {
        const derived = parseJsonObj(p0 ? byPath.get(p0) : undefined)?.["opencode-go"] as { key?: unknown } | undefined;
        const legacy = parseJsonObj(p1 ? byPath.get(p1) : undefined)?.["opencode-go"] as { key?: unknown } | undefined;
        const key = typeof derived?.key === "string" && derived.key.trim().length > 0 ? derived.key : typeof legacy?.key === "string" && legacy.key.trim().length > 0 ? legacy.key : undefined;
        ok = key !== undefined;
      }
      if (ok) eligible.add(identity.name);
    }
    return { file: read.file, eligible };
  });
}

/** The tools whose logins the gateway renews itself. A console in gateway mode never refreshes them: a second refresher would fork the rotating refresh token. */
export const GATEWAY_RENEWED_TOOLS: ReadonlySet<string> = new Set(["claude", "codex", "grok", "kimi"]);

/** Throws the 409 that a manual refresh gets in gateway mode. The text says whether the gateway renews this tool's login. Nothing was written. */
export function refuseConsoleRefresh(tool: string, identity: string): never {
  if (GATEWAY_RENEWED_TOOLS.has(tool)) {
    throw new HttpError(409, `${tool} identity "${identity}": the gateway renews this login from the credential store. The console does not refresh it, so no second copy of the refresh token is written to this pod. Check the renewal state on the Identities page.`);
  }
  throw new HttpError(409, `${tool} identity "${identity}": the gateway does not renew a ${tool} login, and the console writes nothing to this pod's disk in gateway mode, so it does not refresh one either. Sign in again to replace the login in the credential store.`);
}
