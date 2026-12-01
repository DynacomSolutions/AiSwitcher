import { access, chmod, constants, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BROWSER_REGISTRIES } from "../../browser/clients.ts";
import { GATEWAY_PROVIDERS } from "../../gateway/types.ts";
import { isRetired } from "../../identities/retired.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../../identities/store.ts";
import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { connect, table, type GatewayCliDeps } from "../gateway/apps.ts";
import { appendSecretsFile, removeSecretsKey } from "../gateway/secrets-file.ts";


export const BROWSER_TOKEN_FILE = "ais-browser-token";

/** One registry entry that matched the identity name or alias the user typed. */
export interface IdentityMatch {
  /** The provider whose registry holds the entry. */
  provider: string;
  dir: string;
  /** The canonical name of the identity in that registry. */
  name: string;
  retired?: boolean;
}

export interface LocalIdentity {
  name: string;
  /** Every match, retired ones too. A token is per (provider, identity): only the matches of one provider with the canonical name the gateway returns are written or cleared. */
  matches: IdentityMatch[];
  /** The identity is a login of a provider with no registry folder (gemini): it has no folder to write. */
  gatewayOnly?: boolean;
  /** The canonical name of every identity in every registry, not only the matches of the typed name. Used to spot a key that two names share. */
  canonicalNames?: string[];
}

export interface BrowserCliDeps extends GatewayCliDeps {
  /**
   * The registry matches of an identity name across the providers (claude, codex, kimi, grok, zai, opencode), or in one provider with `tool`.
   * `gatewayOnly`: the identity is a login of a provider with no registry folder (gemini). Defaults to the local registries.
   */
  identityDirs?(identity: string, tool?: string): Promise<LocalIdentity>;
  /** Writes a warning line to stderr. Defaults to `console.error`. */
  err?(line: string): void;
}

/** Where `localIdentityDirs` reads from. Tests point it at synthetic folders; the default is the real registries and member store. */
export interface IdentitySources {
  registries?: Record<string, { identitiesJsonPath: string }>;
  /** The gemini member store root and the registry files its eligibility check reads. */
  geminiRoot?: string;
  geminiRegistryPaths?: readonly string[];
}

export async function localIdentityDirs(identity: string, tool?: string, sources: IdentitySources = {}): Promise<LocalIdentity> {
  const matches: IdentityMatch[] = [];
  const canonicalNames = new Set<string>();
  for (const [provider, cfg] of Object.entries(sources.registries ?? BROWSER_REGISTRIES)) {
    const file = await loadIdentitiesFile(cfg.identitiesJsonPath).catch(() => undefined);
    for (const i of file?.identities ?? []) canonicalNames.add(i.name);
    if (tool !== undefined && tool !== provider) continue;
    const found = file ? findIdentityByNameOrAlias(file.identities, identity) : undefined;
    if (!found) continue;
    matches.push({ provider, dir: found.configDir, name: found.name, ...(isRetired(found) ? { retired: true } : {}) });
  }
  // Gemini has no registry file: its identities are the folders of the member store. They are always read, because their names fold into
  // the same ~/.secrets keys as every other identity's, so a clash check that missed them could remove a gemini token.
  const { loadRegistryFor } = await import("../../gateway/credentials.ts");
  const gemini = (await loadRegistryFor("gemini", sources.geminiRoot, sources.geminiRegistryPaths).catch(() => ({ identities: [] }))).identities;
  for (const i of gemini) canonicalNames.add(i.name);
  if (matches.length === 0 && (tool === undefined || tool === "gemini")) {
    const found = findIdentityByNameOrAlias(gemini, identity);
    if (found) return { name: found.name, matches: [], gatewayOnly: true, canonicalNames: [...canonicalNames] };
  }
  const live = matches.filter((m) => !m.retired);
  return { name: (live[0] ?? matches[0])?.name ?? identity, matches, canonicalNames: [...canonicalNames] };
}

/**
 * The folders of one provider to write (mint) or clear (revoke) once the gateway has named the identity. An alias can match a
 * different identity in another registry: only a match whose canonical name equals `identity` counts, and a retired identity is never
 * written. A provider is never mixed with another: a token is per (provider, identity).
 */
function foldersFor(local: LocalIdentity, provider: string, identity: string, revoke: boolean): string[] {
  return local.matches.filter((m) => m.provider === provider && m.name === identity && (revoke || !m.retired)).map((m) => m.dir);
}

/**
 * The identity a mint or revoke applies to. The gateway names it in its answer. An older gateway does not: then only the exact
 * name the user typed counts, and only when it is the canonical name of a registry match. An alias may match a different identity
 * in each registry, so a guess from the first match could write the token of one identity into the folder of another.
 * `undefined` means no folder is written or cleared.
 */
function namedIdentity(json: Record<string, unknown>, local: LocalIdentity, given: string): string | undefined {
  if (typeof json.identity === "string") return json.identity;
  return local.matches.some((m) => m.name === given) ? given : undefined;
}

/** What a `--tool` mint or revoke says about the shared token from before providers: it stays valid and keeps its reach. */
const oldTokenNote = (given: string): string => `A token from before providers, if one exists, is still valid and serves every provider. To revoke it, run: ais browser agent-token ${given} --revoke-old`;

const upper = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/**
 * AIS_BROWSER_AGENT_<PROVIDER>__<IDENTITY_UPPER_SNAKE>_TOKEN: one key per (provider, identity). The double underscore ends the provider.
 * A provider name has no underscore, and `upper` turns every run of other characters into one underscore, so no identity name makes
 * this key equal to `legacyAgentTokenKey` of another identity (the key of `claude-work` is not the key of `work` under claude).
 */
export const agentTokenKey = (provider: string, identity: string): string => `AIS_BROWSER_AGENT_${upper(provider)}__${upper(identity)}_TOKEN`;

/** The key before tokens were per provider: AIS_BROWSER_AGENT_<IDENTITY_UPPER_SNAKE>_TOKEN. It holds the old shared token (no provider on the gateway). */
export const legacyAgentTokenKey = (identity: string): string => `AIS_BROWSER_AGENT_${upper(identity)}_TOKEN`;

async function writeTokenFile(dir: string, token: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, BROWSER_TOKEN_FILE);
  const tmp = `${path}.tmp.${process.pid}`;
  try {
    const fh = await open(tmp, "w", 0o600);
    try {
      await fh.writeFile(`${token}\n`);
      await fh.chmod(0o600);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "-");

function targetText(t: unknown): string {
  if (typeof t !== "object" || t === null) return "-";
  const r = t as Record<string, unknown>;
  const what = r.kind === "pool" ? `pool:${str(r.pool)}` : `identity:${str(r.identity)}`;
  // A binding from before providers has none: it serves every provider's token of the name.
  return `${what} (${typeof r.provider === "string" ? r.provider : "any provider"})`;
}

const PROVIDERS = GATEWAY_PROVIDERS.join("|");
function providerFlag(flags: ParsedArgs["flags"], name: string): string | undefined {
  const v = stringFlag(flags, name);
  if (v !== undefined && !(GATEWAY_PROVIDERS as readonly string[]).includes(v)) throw new CliUsageError(`Invalid --${name}="${v}": must be one of ${PROVIDERS}`);
  return v;
}

export async function runBrowserAdmin(sub: string | undefined, rest: string[], flags: ParsedArgs["flags"], deps: BrowserCliDeps): Promise<void> {
  switch (sub) {
    case "approve": {
      const code = rest[0]?.trim().toUpperCase();
      if (!code) throw new CliUsageError("Usage: ais browser approve <code> (--identity=<id> | --pool=<pool>) [--provider=<provider>] [--name=<n>]");
      const identity = stringFlag(flags, "identity");
      const pool = stringFlag(flags, "pool");
      if (identity !== undefined && (pool !== undefined || flags.pool !== undefined)) throw new CliUsageError("Use either --identity=<id> or --pool=<pool>, not both");
      if (identity === undefined && pool === undefined) throw new CliUsageError("Choose a target: --identity=<id> or --pool=<pool>");
      const provider = providerFlag(flags, "provider");
      const target = { ...(identity !== undefined ? { kind: "identity", identity } : { kind: "pool", pool }), ...(provider !== undefined ? { provider } : {}) };
      const name = stringFlag(flags, "name");
      const { admin } = await connect(deps);
      const { json } = await admin.call("POST", `/browser/pairings/${encodeURIComponent(code)}/approve`, { target, ...(name !== undefined ? { name } : {}) });
      const b = (json.binding ?? {}) as Record<string, unknown>;
      deps.out(`approved: binding ${str(b.name)} -> ${targetText(b.target)}`);
      if (provider === undefined) deps.out("No --provider: this binding serves the agent token of every provider that has that name. Approve with --provider=<provider> to serve one provider only.");
      return;
    }
    case "list": {
      const { admin } = await connect(deps);
      const { json } = await admin.call("GET", "/browser/bindings");
      const bindings = Array.isArray(json.bindings) ? (json.bindings as Record<string, unknown>[]) : [];
      if (boolFlag(flags, "json")) return deps.out(JSON.stringify(json, null, 2));
      if (bindings.length === 0) return deps.out("no browser bindings");
      deps.out(table(["NAME", "TARGET", "PROFILE", "STATE", "VERSION", "LAST SEEN"], bindings.map((b) => [str(b.name), targetText(b.target), str(b.profileLabel), str(b.state), str(b.extensionVersion) || "unknown", str(b.lastSeenAt) || "never"])));
      return;
    }
    case "revoke": {
      const name = rest[0];
      if (!name) throw new CliUsageError("Usage: ais browser revoke <name>");
      const { admin } = await connect(deps);
      await admin.call("DELETE", `/browser/bindings/${encodeURIComponent(name)}`);
      deps.out(`revoked: binding ${name}`);
      return;
    }
    case "agent-token": {
      const given = rest[0];
      if (!given) throw new CliUsageError(`Usage: ais browser agent-token <identity> [--tool=<provider>] [--revoke | --revoke-old]`);
      const tool = providerFlag(flags, "tool");
      const { admin, secretsPath } = await connect(deps);
      const local = await (deps.identityDirs ?? localIdentityDirs)(given, tool);
      if (boolFlag(flags, "revoke-old")) {
        // The one shared token from before providers, and its key in ~/.secrets. The per-provider tokens stay.
        const { json } = await admin.call("DELETE", `/browser/agents/${encodeURIComponent(given)}/tokens/unscoped`);
        const named = namedIdentity(json, local, given);
        if (named !== undefined) await removeSecretsKey(legacyAgentTokenKey(named), secretsPath);
        deps.out(`revoked: the agent token of ${named ?? `"${given}"`} from before providers${named === undefined ? ". The gateway did not name the identity, so no ~/.secrets entry was cleared" : ""}`);
        return;
      }
      if (boolFlag(flags, "revoke")) {
        // With --tool: that provider's token only. Without: the identity's token under every provider.
        const { json } = await admin.call("DELETE", `/browser/agents/${encodeURIComponent(given)}/tokens${tool ? `?provider=${tool}` : ""}`);
        const named = namedIdentity(json, local, given);
        if (named === undefined) {
          // A mint that the gateway did not name wrote its keys under the name typed, so those keys go. No folder is cleared: an alias can match another identity.
          // The key is built by `upper`, which ignores case and treats `-`, `.` and `_` alike. When another identity's canonical name builds the
          // same key, the key may hold that identity's token, which stays valid: nothing is removed, and the user is told.
          const clash = local.canonicalNames?.find((n) => n !== given && upper(n) === upper(given));
          if (clash !== undefined) {
            (deps.err ?? console.error)(`warning: the ~/.secrets key for "${given}" is also the key of the identity "${clash}", so no ~/.secrets entry was removed. Run it again with the canonical name.`);
            deps.out(`revoked on the gateway: agent token for "${given}". The gateway did not name the identity and "${given}" is no canonical name, so no folder was cleared and no ~/.secrets entry was removed.`);
            return;
          }
          for (const provider of tool ? [tool] : GATEWAY_PROVIDERS) await removeSecretsKey(agentTokenKey(provider, given), secretsPath);
          if (tool === undefined) await removeSecretsKey(legacyAgentTokenKey(given), secretsPath);
          deps.out(`revoked on the gateway: agent token for "${given}". The gateway did not name the identity and "${given}" is no canonical name, so no folder was cleared. The ~/.secrets entries under "${given}" were removed. Run it again with the canonical name to clear the folders.`);
          return;
        }
        for (const m of local.matches) {
          if (m.name === named && (tool === undefined || m.provider === tool)) await rm(join(m.dir, BROWSER_TOKEN_FILE), { force: true });
        }
        for (const provider of tool ? [tool] : GATEWAY_PROVIDERS) await removeSecretsKey(agentTokenKey(provider, named), secretsPath);
        // The key from before providers holds the old shared token. Only a revoke of every provider revokes that token.
        if (tool === undefined) await removeSecretsKey(legacyAgentTokenKey(named), secretsPath);
        deps.out(`revoked: agent token for ${tool ? `${tool}/` : ""}${named}`);
        // A gateway that scopes tokens by provider names the provider in its answer. It keeps the old shared token, so say so.
        if (tool !== undefined && json.provider === tool) deps.out(oldTokenNote(given));
        return;
      }
      const providers = local.gatewayOnly ? ["gemini"] : [...new Set(local.matches.filter((m) => !m.retired).map((m) => m.provider))];
      if (providers.length === 0) throw new CliUsageError(`identity "${given}" not found in any provider registry${tool ? ` (--tool=${tool})` : ""}`);
      // Fail before a POST rotates a server token if any target is unwritable.
      for (const m of local.matches) {
        if (m.retired) continue;
        await mkdir(m.dir, { recursive: true });
        await access(m.dir, constants.W_OK);
      }
      // A full mint (no --tool) replaces the one shared token from before providers in every folder, so that token is revoked at the end,
      // and only when every provider's token was written. `complete` turns false when a mint could not be written to a folder.
      const revokeOld = `ais browser agent-token ${given} --revoke-old`;
      let complete = true;
      const namedAll = new Set<string>();
      let oldGatewayMint = false;
      for (const provider of providers) {
        let json: Record<string, unknown>;
        try {
          ({ json } = await admin.call("POST", `/browser/agents/${encodeURIComponent(given)}/tokens`, { provider }));
        } catch (e) {
          // A failed mint leaves the old token from before providers valid, and earlier providers of this run may hold new tokens already.
          if (tool === undefined) deps.out(`The mint for ${provider} failed. The old token from before providers was not revoked. After a full mint, run: ${revokeOld}`);
          throw e;
        }
        const token = json.token;
        if (typeof token !== "string" || !token) throw new Error("gateway admin returned no token");
        const named = namedIdentity(json, local, given);
        const identity = named ?? given;
        if (named === undefined) complete = false;
        else namedAll.add(named);
        // An older gateway does not know providers: it answers without one and holds one token for the identity. A second mint would revoke the first.
        // Write that one token everywhere the identity has a folder, under the key from before providers, and stop.
        const oldGateway = json.provider !== provider;
        const targets = named === undefined ? [] : oldGateway ? local.matches.filter((m) => !m.retired && m.name === named).map((m) => m.dir) : foldersFor(local, provider, named, false);
        const key = oldGateway ? legacyAgentTokenKey(identity) : agentTokenKey(provider, identity);
        if (named === undefined) deps.out(`The gateway did not name the identity and "${given}" is no canonical name, so no folder was written. The token is in ~/.secrets only: run ais browser agent-token again with the canonical name.`);
        try {
          for (const dir of targets) await writeTokenFile(dir, token);
          await appendSecretsFile(key, token, secretsPath);
        } catch (e) {
          deps.out(`token write failed after the server token was rotated; re-run ais browser agent-token ${given} to mint again (provider ${provider})`);
          if (tool === undefined) deps.out(`The old token from before providers was not revoked. After a full mint, run: ${revokeOld}`);
          throw e;
        }
        deps.out(`agent token for ${oldGateway ? "" : `${provider}/`}${identity} written to ${[...targets.map((d) => join(d, BROWSER_TOKEN_FILE)), "~/.secrets"].join(", ")} (${key})`);
        if (oldGateway) {
          deps.out("This gateway is older than this AIS: it holds one token per identity, not per provider. The token is shared by every provider. Upgrade the gateway and mint again.");
          oldGatewayMint = true;
          break;
        }
        const other = local.matches.filter((m) => m.provider === provider && m.name !== named && !m.retired).length;
        if (named !== undefined && other > 0) deps.out(`${other} ${provider} folder(s) matched "${given}" but belong to another identity; they were left alone`);
      }
      // An older gateway replaced the shared token with its one mint, so there is nothing left to revoke.
      // A mint with --tool leaves it alone: the old shared token stays valid until the user revokes it.
      if (tool !== undefined && !oldGatewayMint) deps.out(oldTokenNote(given));
      if (tool === undefined && !oldGatewayMint) {
        if (complete) {
          await admin.call("DELETE", `/browser/agents/${encodeURIComponent(given)}/tokens/unscoped`);
          for (const n of namedAll) await removeSecretsKey(legacyAgentTokenKey(n), secretsPath);
          deps.out(`revoked: the agent token of ${given} from before providers (every folder now holds a token of its own provider)`);
        } else {
          deps.out(`The old token from before providers was not revoked, because a token was not written to a folder. After the mint is complete, run: ${revokeOld}`);
        }
      }
      deps.out("Mint once per identity, not per host: ais sync distributes the token file to your other hosts.");
      return;
    }
    default:
      throw new CliUsageError("Usage: ais browser approve|list|revoke|agent-token ...  (ais browser --help)");
  }
}
