/**
 * The Identities page model: one join of the reads that Identities, Limits and Auth used to show apart.
 * Pure. No React, no DOM, no `@/` alias, so a root test can import it.
 *
 * Provider here is the tool name (`claude`, `codex`, ...), the same word the account filters use
 * (`lib/account-tree.ts`). A row of one account never splits by upstream provider: a Pi login that answers for
 * two upstream providers keeps both limit rows on its one account.
 */
import type {
  AccountInfo, AuthEntry, AutoResetLastClaim, AutoResetPoolStatus, AutoResetProviderView, AutoResetResponse, AuthState, IdentityDto,
  Identity, PoolRef, PoolsUsageResponse, RegistryDto, RenewalRow, ToolLimitResult, UsageResult,
} from "../../types/api";
import { autoResetProviderFor, memberClaimFor } from "../../lib/auto-reset";
import { combineAuthRows, type AuthListRow } from "../../lib/auth-list";
import { autoIdentityColour } from "../../lib/colour";
import { exclusionBadge, isLeftOut, type ExclusionBadge } from "../../lib/exclusion";
import { summarisePools, type PoolSummary } from "../../lib/pool-usage";

export type SectionState = "loading" | "ready" | "error";

/** One account: a login of one provider under one identity name. */
export interface Account {
  /** `<provider>/<name>`. */
  key: string;
  provider: string;
  name: string;
  label: string;
  description?: string;
  /** The effective identity colour, `#rrggbb`. */
  colour: string;
  /** The registry row, when a registry holds the name. Edits, patterns and deletes need it. */
  identity: IdentityDto | null;
  /** A wrapped tool registry holds it, so wrapper actions apply. */
  wrapped: boolean;
  /** A gateway-only registry (gemini) holds it: no wrapper actions. */
  readOnly: boolean;
  retired: boolean;
  /** Retired or excluded for any reason. */
  leftOut: boolean;
  exclusion: ExclusionBadge | undefined;
  /** Names of the pools that hold this account, in pool order. */
  pools: string[];
  /** The auth row (probe joined with the renewal report), or null while neither names the account. */
  auth: AuthListRow | null;
  state: AuthState;
  /** Every limit row of the account (more than one for a multi-provider client or a Bedrock budget). */
  limits: ToolLimitResult[];
  /** The limit row that carries the header: the row of the account's own provider, else the first. */
  primaryLimit: ToolLimitResult | null;
  /** The account behind the login, from the limits row, the auth row or a pool member. */
  accountInfo: AccountInfo | undefined;
  /** Worst limit window use over every row, in percent, or null when no window reports. */
  worstPercent: number | null;
  /** Reset time (epoch ms) of the worst window, or null. */
  worstResetsAtMs: number | null;
  /** The provider has automatic reset. A member has no setting, only the last claim of its pool. */
  autoResetSupported: boolean;
  claim: AutoResetLastClaim | undefined;
  /** Something needs a person: the login is not healthy, or its renewal shows a failure. */
  attention: boolean;
}

/** A failed status read cannot change how an identity signs in. Cluster credentials have no per-account login. */
export function reauthenticationMethod(provider: string) {
  switch (provider) {
    case "claude":
    case "codex":
    case "grok":
    case "kimi":
    case "opencode":
    case "pi":
      return "login";
    case "gemini":
    case "bedrock":
    case "grokbuild":
    case "subq":
    case "zai":
      return provider;
    default:
      return null;
  }
}

/** One pool with its members and, once usage and limits have loaded, its summed figures. */
export interface PoolModel {
  /** `<provider>/<name>`. */
  key: string;
  provider: string;
  name: string;
  active: string | undefined;
  /** Member accounts, in pool order. A member nobody else names still has an account. */
  members: Account[];
  /** Summed usage and windows. Null until the limits and pool reads have arrived. */
  summary: PoolSummary | null;
  /** The native usage read has answered, so the token figures of the summary are final. The windows need only the limits. */
  usageReady: boolean;
  /** The automatic reset setting of this pool, or null when the provider has none or the gateway lists none. */
  autoReset: AutoResetPoolStatus | null;
  /** The automatic reset view of the provider: a `supported: false` view carries the reason. */
  autoResetView: AutoResetProviderView | undefined;
  attention: boolean;
  /** The registry row of the pool (a Claude swap pool or a derived pool), when a registry holds one. Edit and delete need it. */
  identity: IdentityDto | null;
  /** A wrapped registry holds the row, so wrapper actions apply. */
  wrapped: boolean;
}

export interface AccountsModel {
  accounts: Account[];
  pools: PoolModel[];
  /** Provider names in alphabetical order. */
  providers: string[];
}

/** Optional reads that add detail. A model without them still lists every account. */
export interface AccountsExtra {
  /** The renewal report (`GET /api/auth/refresh`). */
  renewals?: readonly RenewalRow[];
  /** The native usage reads, for the 7-day tokens of pool members. Undefined while the read is pending: the token figures then show as loading. */
  usage?: readonly UsageResult[];
  nowMs?: number;
}

const keyOf = (provider: string, name: string): string => `${provider}/${name}`;

interface Draft {
  provider: string;
  name: string;
  label: string | undefined;
  description: string | undefined;
  identity: IdentityDto | null;
  limitIdentity: Identity | undefined;
  wrapped: boolean;
  readOnly: boolean;
  poolAccount: AccountInfo | undefined;
}

/** The identity names that a pool row stands for: a pool is not an account. */
function poolKeys(registries: readonly RegistryDto[], pools: readonly PoolRef[], autoReset: AutoResetResponse | undefined): Set<string> {
  const keys = new Set<string>();
  for (const registry of registries) for (const identity of registry.identities) if (identity.swapPool) keys.add(keyOf(registry.toolName, identity.name));
  for (const pool of pools) keys.add(keyOf(pool.tool, pool.name));
  if (autoReset?.configured) {
    for (const view of autoReset.providers) if (view.supported) for (const pool of view.pools) keys.add(keyOf(view.provider, pool.name));
  }
  return keys;
}

/** The limit row that carries the header of an account. */
function primaryOf(rows: readonly ToolLimitResult[], canonical: string | undefined): ToolLimitResult | null {
  return rows.find((r) => canonical !== undefined && r.provider === canonical) ?? rows[0] ?? null;
}

const CANONICAL_PROVIDER: Record<string, string> = { claude: "anthropic", codex: "openai", grok: "xai", kimi: "kimi", zai: "zai", gemini: "google" };

function worstOf(rows: readonly ToolLimitResult[]): { percent: number | null; resetsAtMs: number | null } {
  let percent: number | null = null;
  let resetsAtMs: number | null = null;
  for (const row of rows) {
    if (row.status === "unavailable" || row.status === "pending") continue;
    for (const w of row.windows) {
      if (percent === null || w.usedPercent > percent) {
        percent = w.usedPercent;
        resetsAtMs = w.resetsAtMs ?? null;
      }
    }
  }
  return { percent, resetsAtMs };
}

/**
 * Joins the five reads of the page into accounts and pools. Every argument may be undefined while its read loads: the
 * accounts that the other reads name still show. `extra` adds the renewal report and the native usage of pool members.
 */
export function buildAccountsModel(
  identities: readonly RegistryDto[] | undefined,
  auth: readonly AuthEntry[] | undefined,
  limits: readonly ToolLimitResult[] | undefined,
  poolsUsage: PoolsUsageResponse | undefined,
  autoReset: AutoResetResponse | undefined,
  extra: AccountsExtra = {},
): AccountsModel {
  const registries = identities ?? [];
  const poolRefs = poolsUsage?.pools ?? [];
  const skip = poolKeys(registries, poolRefs, autoReset);
  const retiredKeys = new Set<string>();
  const registryLookup = new Map<string, Map<string, IdentityDto>>();
  const isIdentityRetired = (id: Pick<Identity, "retired" | "excluded">): boolean => id.retired === true || id.excluded === "retired";
  for (const registry of registries) {
    const byName = new Map<string, IdentityDto>();
    for (const identity of registry.identities) {
      byName.set(identity.name, identity);
      for (const alias of identity.aliases ?? []) byName.set(alias, identity);
      if (isIdentityRetired(identity)) retiredKeys.add(keyOf(registry.toolName, identity.name));
    }
    registryLookup.set(registry.toolName, byName);
  }
  for (const entry of auth ?? []) {
    if (entry.state === "retired") retiredKeys.add(keyOf(entry.toolName, entry.identity));
  }
  for (const row of limits ?? []) {
    if (isIdentityRetired(row.identity)) retiredKeys.add(keyOf(row.toolName, row.identity.name));
  }
  const drafts = new Map<string, Draft>();
  const poolRows = new Map<string, { identity: IdentityDto; wrapped: boolean }>();
  const touch = (provider: string, name: string): Draft | undefined => {
    const key = keyOf(provider, name);
    if (skip.has(key) || retiredKeys.has(key)) return undefined;
    let draft = drafts.get(key);
    if (!draft) {
      draft = { provider, name, label: undefined, description: undefined, identity: null, limitIdentity: undefined, wrapped: false, readOnly: false, poolAccount: undefined };
      drafts.set(key, draft);
    }
    return draft;
  };

  for (const registry of registries) {
    for (const identity of registry.identities) {
      if (identity.swapPool) {
        if (!isIdentityRetired(identity)) poolRows.set(keyOf(registry.toolName, identity.name), { identity, wrapped: registry.readOnly !== true });
        continue;
      }
      const draft = touch(registry.toolName, identity.name);
      if (!draft) continue;
      draft.identity = identity;
      draft.label = identity.label;
      draft.description = identity.description;
      draft.readOnly = registry.readOnly === true;
      draft.wrapped = registry.readOnly !== true;
    }
  }

  const authRows = combineAuthRows(auth ?? [], extra.renewals ?? [], extra.nowMs);
  const authByKey = new Map<string, AuthListRow>();
  for (const row of authRows) {
    if (touch(row.tool, row.identity)) authByKey.set(keyOf(row.tool, row.identity), row);
  }

  const limitsByKey = new Map<string, ToolLimitResult[]>();
  for (const row of limits ?? []) {
    const draft = touch(row.toolName, row.identity.name);
    if (!draft) continue;
    draft.limitIdentity ??= row.identity;
    const key = keyOf(row.toolName, row.identity.name);
    limitsByKey.set(key, [...(limitsByKey.get(key) ?? []), row]);
  }

  // A pool member that no other read names still gets an account, so the pool shows every member.
  for (const pool of poolRefs) {
    for (const member of pool.members) {
      const draft = touch(pool.tool, member.name);
      if (draft && member.account) draft.poolAccount = member.account;
    }
  }
  if (autoReset?.configured) {
    for (const view of autoReset.providers) {
      if (!view.supported) continue;
      for (const pool of view.pools) for (const member of pool.members) touch(view.provider, member);
    }
  }

  const poolNamesByAccount = new Map<string, string[]>();
  const memberNames = new Map<string, string[]>();
  const addMember = (provider: string, pool: string, member: string) => {
    const names = memberNames.get(keyOf(provider, pool)) ?? [];
    if (!names.includes(member)) memberNames.set(keyOf(provider, pool), [...names, member]);
    const held = poolNamesByAccount.get(keyOf(provider, member)) ?? [];
    if (!held.includes(pool)) poolNamesByAccount.set(keyOf(provider, member), [...held, pool]);
  };
  for (const pool of poolRefs) {
    if (retiredKeys.has(keyOf(pool.tool, pool.name))) continue;
    for (const member of pool.members) addMember(pool.tool, pool.name, member.name);
  }
  for (const [key, row] of poolRows) {
    const [provider, ...rest] = key.split("/");
    const lookup = registryLookup.get(provider!);
    for (const member of row.identity.swapPool?.accounts ?? []) {
      const found = lookup?.get(member);
      if (!found || isIdentityRetired(found)) continue;
      addMember(provider!, rest.join("/"), found.name);
      touch(provider!, found.name);
    }
  }
  if (autoReset?.configured) {
    for (const view of autoReset.providers) if (view.supported) for (const pool of view.pools) for (const member of pool.members) addMember(view.provider, pool.name, member);
  }

  const accounts: Account[] = [];
  const byKey = new Map<string, Account>();
  for (const [key, draft] of drafts) {
    const rows = limitsByKey.get(key) ?? [];
    const primaryLimit = primaryOf(rows, CANONICAL_PROVIDER[draft.provider]);
    const authRow = authByKey.get(key) ?? null;
    const source: Pick<Identity, "retired" | "excluded"> = draft.identity ?? draft.limitIdentity ?? {};
    const retired = source.retired === true || source.excluded === "retired" || authRow?.state === "retired";
    const view = autoResetProviderFor(autoReset, draft.provider);
    const worst = worstOf(rows);
    const name = draft.name;
    const description = draft.description ?? draft.limitIdentity?.description;
    const account: Account = {
      key,
      provider: draft.provider,
      name,
      label: draft.label ?? draft.limitIdentity?.label ?? name,
      ...(description !== undefined ? { description } : {}),
      colour: draft.identity?.effectiveColour ?? autoIdentityColour(draft.provider, name),
      identity: draft.identity,
      wrapped: draft.wrapped,
      readOnly: draft.readOnly,
      retired,
      leftOut: isLeftOut(source) || retired,
      exclusion: exclusionBadge(source) ?? (retired ? { label: "Retired", title: "Retired" } : undefined),
      pools: poolNamesByAccount.get(key) ?? [],
      auth: authRow,
      state: authRow?.state ?? (retired ? "retired" : "unknown"),
      limits: rows,
      primaryLimit,
      accountInfo: primaryLimit?.account ?? authRow?.entry?.account ?? draft.poolAccount,
      worstPercent: worst.percent,
      worstResetsAtMs: worst.resetsAtMs,
      autoResetSupported: view?.supported === true,
      claim: memberClaimFor(autoReset, draft.provider, name),
      attention: authRow?.attention ?? false,
    };
    accounts.push(account);
    byKey.set(key, account);
  }
  accounts.sort((a, b) => a.provider.localeCompare(b.provider) || Number(a.retired) - Number(b.retired) || a.name.localeCompare(b.name));

  const summaries = new Map<string, PoolSummary>();
  if (poolsUsage && limits) {
    for (const summary of summarisePools(poolsUsage.pools, [...(extra.usage ?? [])], [...limits], poolsUsage)) summaries.set(summary.key, summary);
  }

  const pools: PoolModel[] = [];
  const seenPools = new Set<string>();
  const addPool = (provider: string, name: string, active: string | undefined) => {
    const key = keyOf(provider, name);
    if (seenPools.has(key) || retiredKeys.has(key)) return;
    seenPools.add(key);
    const view = autoResetProviderFor(autoReset, provider);
    const setting = view?.supported ? view.pools.find((p) => p.name === name) ?? null : null;
    const members = (memberNames.get(key) ?? []).flatMap((member) => {
      const account = byKey.get(keyOf(provider, member));
      return account ? [account] : [];
    });
    const activeAccount = active && byKey.has(keyOf(provider, active)) ? active : undefined;
    pools.push({
      key,
      provider,
      name,
      active: activeAccount,
      members,
      summary: summaries.get(key) ?? null,
      usageReady: extra.usage !== undefined,
      autoReset: setting,
      autoResetView: view,
      attention: members.some((m) => m.attention),
      identity: poolRows.get(key)?.identity ?? null,
      wrapped: poolRows.get(key)?.wrapped ?? false,
    });
  };
  for (const pool of poolRefs) addPool(pool.tool, pool.name, pool.active);
  for (const [key, row] of poolRows) {
    const [provider, ...rest] = key.split("/");
    const lookup = registryLookup.get(provider!);
    const rawActive = row.identity.swapPool?.active;
    const activeFound = rawActive ? lookup?.get(rawActive) : undefined;
    const active = activeFound && !isIdentityRetired(activeFound) ? activeFound.name : undefined;
    addPool(provider!, rest.join("/"), active);
  }
  // A pool of a provider with a reset API shows even when its usage rows are missing, so its setting stays reachable.
  if (autoReset?.configured) {
    for (const view of autoReset.providers) if (view.supported) for (const pool of view.pools) addPool(view.provider, pool.name, undefined);
  }
  pools.sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));

  const providers = [...new Set([...accounts.map((a) => a.provider), ...pools.map((p) => p.provider)])].sort((a, b) => a.localeCompare(b));
  return { accounts, pools, providers };
}

/** `loading` while a read has no answer yet, `error` when it failed with nothing to show, else `ready`. */
export function sectionState(query: { isPending: boolean; isError: boolean; data: unknown }): SectionState {
  if (query.data !== undefined) return "ready";
  return query.isError ? "error" : query.isPending ? "loading" : "ready";
}
