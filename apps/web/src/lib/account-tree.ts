import type { PoolsUsageResponse, RegistryDto } from "../types/api";

/** One identity of one provider. */
export interface TreeIdentity {
  provider: string;
  name: string;
  label: string;
  retired: boolean;
}

export interface TreePool {
  provider: string;
  name: string;
  members: TreeIdentity[];
}

export interface TreeProvider {
  provider: string;
  pools: TreePool[];
  /** Active identities that no pool holds. */
  direct: TreeIdentity[];
  retired: TreeIdentity[];
}

export interface AccountTree {
  providers: TreeProvider[];
}

/** What a filter holds: identity tokens and pool tokens, both as `<provider>.<name>`. */
export interface TreeSelection {
  identity: string[];
  pool: string[];
}

export const identityToken = (provider: string, name: string): string => `${provider}.${name}`;
export const poolToken = identityToken;

/** Split `<provider>.<name>` at the first dot. Provider names hold no dot. */
export function splitToken(token: string): { provider: string; name: string } | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  return { provider: token.slice(0, dot), name: token.slice(dot + 1) };
}

/** Build the tree from the registries and the pool list. Pure. */
export function buildAccountTree(registries: readonly RegistryDto[], pools: PoolsUsageResponse["pools"]): AccountTree {
  const byProvider = new Map<string, TreeProvider>();
  const slot = (provider: string): TreeProvider => {
    let node = byProvider.get(provider);
    if (!node) {
      node = { provider, pools: [], direct: [], retired: [] };
      byProvider.set(provider, node);
    }
    return node;
  };
  const known = new Map<string, TreeIdentity>();
  for (const registry of registries) {
    const node = slot(registry.toolName);
    for (const identity of registry.identities) {
      // A pool row stands for its pool, not for an account.
      if (identity.swapPool) continue;
      const retired = identity.retired === true || identity.excluded === "retired";
      if (!retired && identity.excluded !== undefined) continue;
      const entry: TreeIdentity = { provider: registry.toolName, name: identity.name, label: identity.label || identity.name, retired };
      known.set(identityToken(entry.provider, entry.name), entry);
      (retired ? node.retired : node.direct).push(entry);
    }
  }
  for (const pool of pools) {
    const node = slot(pool.tool);
    const members: TreeIdentity[] = [];
    for (const member of pool.members) {
      const token = identityToken(pool.tool, member.name);
      const entry = known.get(token) ?? { provider: pool.tool, name: member.name, label: member.name, retired: false };
      members.push(entry);
    }
    node.pools.push({ provider: pool.tool, name: pool.name, members });
  }
  // An identity in a pool is not shown again as direct.
  for (const node of byProvider.values()) {
    const pooled = new Set(node.pools.flatMap((p) => p.members.map((m) => m.name)));
    node.direct = node.direct.filter((i) => !pooled.has(i.name));
  }
  const byName = <T extends { name: string }>(a: T, b: T): number => a.name.localeCompare(b.name);
  const providers = [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider));
  for (const node of providers) {
    node.pools.sort(byName);
    node.direct.sort(byName);
    node.retired.sort(byName);
  }
  return { providers: providers.filter((p) => p.pools.length + p.direct.length + p.retired.length > 0) };
}

/** Every pool of the tree. */
const allPools = (tree: AccountTree): TreePool[] => tree.providers.flatMap((p) => p.pools);

/** Identity tokens that a selection covers. A pool token covers all its members. Unknown pool tokens cover nothing. */
export function expandSelection(tree: AccountTree, selection: TreeSelection): Set<string> {
  const out = new Set(selection.identity);
  const pools = new Map(allPools(tree).map((p) => [poolToken(p.provider, p.name), p]));
  for (const token of selection.pool) {
    for (const member of pools.get(token)?.members ?? []) out.add(identityToken(member.provider, member.name));
  }
  return out;
}

/** The shortest selection for a set of identity tokens: a pool with every member selected is one pool token. */
export function collapseSelection(tree: AccountTree, identities: ReadonlySet<string>): TreeSelection {
  const covered = new Set<string>();
  const pool: string[] = [];
  for (const p of allPools(tree)) {
    const tokens = p.members.map((m) => identityToken(m.provider, m.name));
    if (tokens.length > 0 && tokens.every((t) => identities.has(t))) {
      pool.push(poolToken(p.provider, p.name));
      for (const t of tokens) covered.add(t);
    }
  }
  const identity = [...identities].filter((t) => !covered.has(t)).sort();
  return { identity, pool: pool.sort() };
}

export type CheckState = "checked" | "unchecked" | "mixed";

/** The state of a parent box over its identity tokens. An empty group is unchecked. */
export function checkState(tokens: readonly string[], selected: ReadonlySet<string>): CheckState {
  if (tokens.length === 0) return "unchecked";
  const count = tokens.filter((t) => selected.has(t)).length;
  return count === 0 ? "unchecked" : count === tokens.length ? "checked" : "mixed";
}

/** Tick a box: an unchecked or mixed group becomes fully selected, a checked one becomes empty. */
export function toggleTokens(tree: AccountTree, selection: TreeSelection, tokens: readonly string[]): TreeSelection {
  const current = expandSelection(tree, selection);
  const next = new Set(current);
  if (checkState(tokens, current) === "checked") for (const t of tokens) next.delete(t);
  else for (const t of tokens) next.add(t);
  return collapseSelection(tree, next);
}

/** The identity tokens below a node, for its box. */
export const providerTokens = (p: TreeProvider): string[] => [
  ...p.pools.flatMap(poolTokens),
  ...p.direct.map((i) => identityToken(i.provider, i.name)),
  ...p.retired.map((i) => identityToken(i.provider, i.name)),
];
export const poolTokens = (p: TreePool): string[] => p.members.map((m) => identityToken(m.provider, m.name));
export const identityTokens = (list: readonly TreeIdentity[]): string[] => list.map((i) => identityToken(i.provider, i.name));
