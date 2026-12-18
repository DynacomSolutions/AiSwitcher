/** Filters, sort and grouping of the Identities page. Pure: the page passes the model and the URL state. */
import type { Account, AccountsModel, PoolModel } from "./model";
import type { AccountSort } from "./url";

export interface AccountFilters {
  provider: readonly string[];
  status: readonly string[];
  q: string;
  sort: AccountSort;
}

/** Lower is worse: the order of "needs attention first". */
const STATE_RANK: Record<string, number> = { expired: 0, missing: 1, expiring: 2, unknown: 3, gateway: 4, ok: 5, retired: 6 };

/**
 * The providers that filter. An unknown provider in the URL (an old link, a hand edit) is dropped; when none of the
 * named providers exists, the page shows every provider. `known` is empty while the data loads: the names stay.
 */
export function effectiveProviders(selected: readonly string[], known: readonly string[]): string[] {
  if (known.length === 0) return [...selected];
  const kept = selected.filter((p) => known.includes(p));
  return kept;
}

const needleOf = (q: string): string => q.trim().toLowerCase();

function haystack(account: Account): string {
  const info = account.accountInfo;
  return [
    account.provider, account.name, account.label, account.state, account.pools.join(" "), info?.email, info?.label, info?.organization,
    account.auth?.detail, account.auth?.error, account.auth?.kind, account.auth?.status?.label, account.auth?.renewedBy, account.auth?.missingScopes.join(" "), account.auth?.needsReauthReason, account.primaryLimit?.plan,
  ].filter(Boolean).join(" ").toLowerCase();
}

export function matchesStatus(account: Account, status: readonly string[]): boolean {
  if (status.length === 0) return true;
  return status.some((s) => (s === "attention" ? account.attention : account.state === s));
}

/** True when the account passes the filters. `skipText` is set for a member of a pool whose name matched the text. */
export function matchesAccount(account: Account, filters: Pick<AccountFilters, "status" | "q">, providers: readonly string[], skipText = false): boolean {
  if (account.retired) return false;
  if (providers.length > 0 && !providers.includes(account.provider)) return false;
  if (!matchesStatus(account, filters.status)) return false;
  const needle = needleOf(filters.q);
  return skipText || needle === "" || haystack(account).includes(needle);
}

const byNullable = (a: number | null, b: number | null, sign: 1 | -1): number => {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return sign * (a - b);
};

function compare(sort: AccountSort): (a: Account, b: Account) => number {
  const name = (a: Account, b: Account) => a.name.localeCompare(b.name) || a.provider.localeCompare(b.provider);
  switch (sort) {
    case "attention":
      return (a, b) => Number(b.attention) - Number(a.attention) || (STATE_RANK[a.state] ?? 3) - (STATE_RANK[b.state] ?? 3) || name(a, b);
    case "usage":
      return (a, b) => byNullable(a.worstPercent, b.worstPercent, -1) || name(a, b);
    case "expires":
      return (a, b) => byNullable(a.auth?.expiresMs ?? null, b.auth?.expiresMs ?? null, 1) || name(a, b);
    case "reset":
      return (a, b) => byNullable(a.worstResetsAtMs, b.worstResetsAtMs, 1) || name(a, b);
    default:
      return (a, b) => Number(a.retired) - Number(b.retired) || name(a, b);
  }
}

export const sortAccounts = (accounts: readonly Account[], sort: AccountSort): Account[] => [...accounts].sort(compare(sort));

export interface PoolSection {
  pool: PoolModel;
  /** The members that pass the filters, sorted. */
  members: Account[];
}

export interface ProviderSection {
  provider: string;
  pools: PoolSection[];
  /** Active accounts that no pool holds. */
  direct: Account[];
  /** Retired accounts that no pool holds. */
  retired: Account[];
  /** Accounts and pools shown in the section. */
  count: number;
}

export interface IdentityGroup {
  name: string;
  /** One account per provider login of this name. */
  accounts: Account[];
}

function poolSections(model: AccountsModel, filters: AccountFilters, providers: readonly string[]): PoolSection[] {
  const needle = needleOf(filters.q);
  const noFilter = filters.status.length === 0 && needle === "";
  const out: PoolSection[] = [];
  for (const pool of model.pools) {
    if (providers.length > 0 && !providers.includes(pool.provider)) continue;
    const nameMatch = needle !== "" && (pool.name.toLowerCase().includes(needle) || pool.provider.includes(needle));
    const members = sortAccounts(pool.members.filter((m) => matchesAccount(m, filters, [], nameMatch)), filters.sort);
    // A pool with no member that passes is hidden, unless nothing filters: an empty pool still shows its setting.
    if (members.length === 0 && !noFilter && !nameMatch) continue;
    out.push({ pool, members });
  }
  return out;
}

/** The provider view: a section per provider, each pool as a group with its members, then the direct and retired accounts. */
export function providerSections(model: AccountsModel, filters: AccountFilters): ProviderSection[] {
  const providers = effectiveProviders(filters.provider, model.providers);
  const pools = poolSections(model, filters, providers);
  const pooled = new Set(model.accounts.filter((a) => a.pools.length > 0).map((a) => a.key));
  const loose = model.accounts.filter((a) => !pooled.has(a.key) && matchesAccount(a, filters, providers));
  const sections: ProviderSection[] = [];
  for (const provider of model.providers) {
    if (providers.length > 0 && !providers.includes(provider)) continue;
    const mine = pools.filter((p) => p.pool.provider === provider);
    const accounts = sortAccounts(loose.filter((a) => a.provider === provider), filters.sort);
    const direct = accounts.filter((a) => !a.retired);
    const retired = accounts.filter((a) => a.retired);
    const count = mine.reduce((n, p) => n + p.members.length, 0) + direct.length + retired.length;
    if (mine.length + direct.length + retired.length === 0) continue;
    sections.push({ provider, pools: mine, direct, retired, count });
  }
  return sections;
}

/** The identity view: one group per identity name, with a row per provider login. */
export function identityGroups(model: AccountsModel, filters: AccountFilters): IdentityGroup[] {
  const providers = effectiveProviders(filters.provider, model.providers);
  const groups = new Map<string, Account[]>();
  for (const account of model.accounts) {
    if (!matchesAccount(account, filters, providers)) continue;
    groups.set(account.name, [...(groups.get(account.name) ?? []), account]);
  }
  const cmp = compare(filters.sort);
  const list = [...groups.entries()].map(([name, accounts]) => ({ name, accounts: [...accounts].sort(cmp) }));
  return list.sort((a, b) => cmp(a.accounts[0]!, b.accounts[0]!) || a.name.localeCompare(b.name));
}

/** The pools view: one entry per pool that passes the filters. */
export function poolSectionsFor(model: AccountsModel, filters: AccountFilters): PoolSection[] {
  return poolSections(model, filters, effectiveProviders(filters.provider, model.providers));
}

/** How many filters are active, for the filter bar. */
export function activeFilterCount(filters: Pick<AccountFilters, "provider" | "status" | "q">): number {
  return Number(filters.provider.length > 0) + Number(filters.status.length > 0) + Number(filters.q.trim() !== "");
}
