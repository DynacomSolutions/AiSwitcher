import { basename, dirname } from "node:path";
import { createHash } from "node:crypto";
import type { SQL } from "bun";
import { parseIdentitiesFile } from "../identities/store.ts";
import { CLAUDE_CONFIG } from "../identities/tool-configs.ts";
import type { Identity } from "../identities/types.ts";
import { deriveSessionIdentity, registryClaudeIdentity, type ClaudeConfigDirRegistry } from "./historical-ingest.ts";
import type { HomeFileRow, HomeStoreClient } from "./home-store.ts";

/**
 * Registry evidence for native Claude session roots (`<home>/.claude/identities/<dir>`).
 *
 * A folder name is not an account name: the registry owns `configDir` per entry. A path alone therefore never proves
 * ownership. This module builds the authoritative map of EXACT absolute native config directories to account names,
 * from the stored Claude identity registry only. It never infers a home, never matches a basename and never reads a
 * file from disk. Every doubtful claim is left out, so the helpers in `historical-ingest.ts` fail closed.
 */

const REGISTRY_PATH = `${basename(dirname(CLAUDE_CONFIG.identitiesJsonPath))}/identities.json`;
/** A native root: an absolute `.../.claude/identities/<dir>` with no further segment. */
const NATIVE_ROOT = /^\/(?:[^/]+\/)*\.claude\/identities\/[^/]+$/u;

export interface ClaudeRegistrySnapshot {
  /** Exact absolute native config directory to the one live account that owns it. */
  registry: ClaudeConfigDirRegistry;
  /** Stable digest of the mapping. It changes when any proof changes. Never contains a path or name. */
  fingerprint: string;
  /** Number of registry claims that were left out because they were retired, pooled, relative or contested. */
  excluded: number;
}

const normalise = (value: string): string => {
  const parts = value.replace(/\\/g, "/").split("/").filter((s) => s !== "");
  return "/" + parts.join("/");
};

const namesOf = (identity: Identity): string[] => [identity.name, ...(identity.aliases ?? [])];

/**
 * Builds the mapping from every entry of one registry. A directory is kept only when exactly one entry claims it, that
 * entry is live and not a pool, the path is absolute and native, and no other entry shares the account name or alias.
 * Pure: the same input always gives the same output.
 */
export function buildClaudeConfigDirRegistry(identities: readonly Identity[]): ClaudeRegistrySnapshot {
  const claimsByDir = new Map<string, Set<number>>();
  const holdersOfName = new Map<string, Set<number>>();
  let relative = 0;
  identities.forEach((identity, index) => {
    for (const name of namesOf(identity)) {
      const set = holdersOfName.get(name) ?? new Set<number>();
      set.add(index);
      holdersOfName.set(name, set);
    }
    if (typeof identity.configDir !== "string" || !/^[\\/]/.test(identity.configDir)) {
      relative += 1;
      return;
    }
    const dir = normalise(identity.configDir);
    const set = claimsByDir.get(dir) ?? new Set<number>();
    set.add(index);
    claimsByDir.set(dir, set);
  });
  const map = new Map<string, string>();
  let excluded = relative;
  for (const [dir, owners] of claimsByDir) {
    const only = owners.size === 1 ? identities[[...owners][0]!]! : undefined;
    const ambiguousName = only !== undefined && namesOf(only).some((name) => (holdersOfName.get(name)?.size ?? 0) > 1);
    if (!only || only.retired || only.swapPool || ambiguousName || !NATIVE_ROOT.test(dir)) {
      excluded += 1;
      continue;
    }
    map.set(dir, only.name);
  }
  const digest = createHash("sha256");
  for (const [dir, name] of [...map].sort(([a], [b]) => a.localeCompare(b))) digest.update(`${dir}\0${name}\0`);
  return { registry: map, fingerprint: digest.digest("hex").slice(0, 16), excluded };
}

/**
 * Reads the stored Claude registry. Throws when it is missing, ambiguous or invalid: the caller then treats the registry
 * as UNAVAILABLE and never as empty, so nothing is retracted for a read failure.
 */
export async function readClaudeConfigDirRegistry(store: Pick<HomeStoreClient, "list" | "get">): Promise<ClaudeRegistrySnapshot> {
  const files = await store.list();
  const matches = files.filter((row) => row.kind === "registry" && (row.path === REGISTRY_PATH || row.path.endsWith(`/${REGISTRY_PATH}`)));
  if (matches.length !== 1) throw new Error(matches.length > 1 ? "ambiguous Claude identity registry" : "could not read the Claude identity registry");
  const row: HomeFileRow | undefined = (await store.get([matches[0]!.path])).find((r) => r.path === matches[0]!.path);
  if (row?.kind !== "registry") throw new Error("could not read the Claude identity registry");
  try {
    return buildClaudeConfigDirRegistry(parseIdentitiesFile(JSON.parse(row.content.toString("utf8"))).identities);
  } catch {
    throw new Error("the Claude identity registry is invalid");
  }
}

/** A source of the current registry. It rejects when the registry is unavailable. */
export type ClaudeRegistryLoader = () => Promise<ClaudeRegistrySnapshot | undefined>;

export type ClaudeRegistryState =
  /** No loader is configured (local mode, tests): the path-only rule applies exactly as before. */
  | { kind: "none" }
  | { kind: "available"; registry: ClaudeConfigDirRegistry; fingerprint: string }
  /** A loader exists but could not give a registry. Callers fail closed and never write a retraction. */
  | { kind: "unavailable" };

const loaders = new WeakMap<object, ClaudeRegistryLoader>();

/** Binds a loader to one database handle. The gateway calls it once at start. */
export function registerClaudeRegistryLoader(sql: object, loader: ClaudeRegistryLoader | undefined): void {
  if (loader) loaders.set(sql, loader);
  else loaders.delete(sql);
}

/** Loads the registry fresh. Never cached: a stale mapping could keep a proof after a reassignment. */
export async function resolveClaudeRegistry(sql: object, explicit?: ClaudeRegistryLoader): Promise<ClaudeRegistryState> {
  const loader = explicit ?? loaders.get(sql);
  if (!loader) return { kind: "none" };
  try {
    const snapshot = await loader();
    return snapshot ? { kind: "available", registry: snapshot.registry, fingerprint: snapshot.fingerprint } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

export const stateRegistry = (state: ClaudeRegistryState): ClaudeConfigDirRegistry | undefined =>
  state.kind === "available" ? state.registry : undefined;

interface ConflictPlace {
  kind: string;
  identity: string | null;
  root: string | null;
  rel_path: string | null;
  pool: string | null;
}

/**
 * Sessions that the stored evidence ties to more than one account. The present registry cannot settle these: ownership
 * today says nothing about who ran the session. For these the registry proof is ignored.
 * Sources: transcript archive accounts, and the account that each session file or copy names by an explicit layout or by the
 * registry itself.
 */
export function conflictedClaudeSessions(
  transcripts: ReadonlyArray<{ session: string; identity: string | null }>,
  places: ReadonlyArray<{ session: string; place: ConflictPlace }>,
  registry?: ClaudeConfigDirRegistry,
): Set<string> {
  const accounts = new Map<string, Set<string>>();
  const note = (session: string, account: string | null | undefined): void => {
    const clean = account?.trim();
    if (!clean) return;
    const set = accounts.get(session) ?? new Set<string>();
    set.add(clean);
    accounts.set(session, set);
  };
  for (const t of transcripts) note(t.session, t.identity);
  for (const { session, place } of places) {
    const p = { kind: place.kind, identity: place.identity, root: place.root, relPath: place.rel_path, pool: place.pool };
    // Every independent claim is its own voice: a stored account, a pool, the registry account, and the layout of a non-native root.
    // None may mask another. On a native root the folder name is no voice: only the registry names the account there.
    note(session, place.identity);
    note(session, place.pool);
    const registryAccount = registryClaudeIdentity(place.root, registry);
    note(session, registryAccount);
    if (registryAccount === null) note(session, deriveSessionIdentity({ ...p, identity: null, pool: null }));
  }
  return new Set([...accounts].filter(([, set]) => set.size > 1).map(([session]) => session));
}

/** Reads the stored accounts of up to a bounded set of Claude sessions and returns the conflicted ones. */
export async function loadConflictedClaudeSessions(tx: SQL, sessions: readonly string[], registry?: ClaudeConfigDirRegistry): Promise<Set<string>> {
  const refs = [...new Set(sessions.filter((s) => s !== ""))];
  if (refs.length === 0 || !registry) return new Set();
  const transcripts = (await tx`
    SELECT session_id AS session, identity FROM ais_transcript_file
    WHERE tool = 'claude' AND session_id = ANY(${refs}::text[])`) as Array<{ session: string; identity: string | null }>;
  const files = (await tx`
    SELECT f.session_ref AS session, f.kind, f.identity, f.root, f.rel_path, f.pool FROM ais_session_file f
    WHERE f.kind = 'claude' AND f.session_ref = ANY(${refs}::text[])
    UNION ALL
    SELECT f.session_ref AS session, f.kind, f.identity, p.root, p.rel_path, p.pool FROM ais_session_file f
    JOIN ais_session_path p ON p.file_id = f.id
    WHERE f.kind = 'claude' AND f.session_ref = ANY(${refs}::text[])`) as Array<{ session: string } & ConflictPlace>;
  return conflictedClaudeSessions(transcripts, files.map(({ session, ...place }) => ({ session, place })), registry);
}
