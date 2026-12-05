import { addDays, dayInZone } from "../gateway/tools-rollup.ts";
import { zoneDayStartMs } from "./gateway-usage.ts";
import { TOOL_CONFIGS, loadAll, type LoadedFile } from "../cli/identities/resolve-tool.ts";
import { poolsOf } from "../identities/pool/swap-pool.ts";
import { findIdentityByNameOrAlias } from "../identities/store.ts";
import { isRetired } from "../identities/retired.ts";
import type { IdentitiesFile } from "../identities/types.ts";
import { GEMINI_POOL_NAME } from "../identities/pool/gemini-pool.ts";
import { geminiPoolMemberNames } from "../gateway/credentials.ts";
import { loadGatewayIdentityUsage, type GatewayIdentityUsageView, type PoolMembership } from "../gateway/usage-view.ts";
import { accountKey, collectAccounts, type AccountWithShared } from "../identities/account-info.ts";
import type { IdentityUsageRow } from "../gateway/types.ts";

export interface PoolRef {
  tool: string;
  name: string;
  active?: string;
  members: Array<{ name: string; allowed: boolean; account?: AccountWithShared }>;
}

export interface GatewayPeriod {
  configured: boolean;
  error?: string;
  rows: IdentityUsageRow[];
}

export interface PoolsUsageResponse {
  /** Local calendar day the server treats as today (the key native daily usage uses). */
  todayKey: string;
  /** First calendar day of the 7-day window (inclusive). */
  weekStartKey: string;
  pools: PoolRef[];
  gateway: { today: GatewayPeriod; week: GatewayPeriod };
  /** True when no native (tokscale) usage scan exists: the gateway ledger is the only source and is never combined with native figures. */
  gatewayOnly?: boolean;
}

/** Gateway-only console: in a cluster pod (even with `AIS_USAGE_COLLECTOR_MODE=external`, which only stops the in-process collector), or `AIS_USAGE_COLLECTOR_MODE=gateway`. */
export function isGatewayOnlyConsole(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AIS_USAGE_COLLECTOR_MODE === "gateway" || (env.KUBERNETES_SERVICE_HOST ?? "") !== "";
}

const key = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export interface PoolsUsageDeps {
  zone?: string;
  pools?: () => Promise<PoolRef[]>;
  gateway?: (since: Date) => Promise<GatewayIdentityUsageView>;
  now?: () => Date;
  /** Test seam: environment read for the gateway-only check. */
  env?: NodeJS.ProcessEnv;
  /** Test seam: accounts keyed `tool/identity`; defaults to reading the registries and the member store. */
  accounts?: () => Promise<Map<string, AccountWithShared>>;
}

/**
 * Pool refs of the gateway-only providers. Gemini keeps no registry: its `agent-pool` is the set of eligible logins in the member
 * store, the same list the gateway pool app offers (gemini-pool.ts). A store that cannot be read gives no pool, never an error.
 */
export async function loadGatewayOnlyPoolRefs(members: () => Promise<string[]> = () => geminiPoolMemberNames()): Promise<PoolRef[]> {
  const names = await members().catch(() => [] as string[]);
  return names.length > 0 ? [{ tool: "gemini", name: GEMINI_POOL_NAME, members: names.map((name) => ({ name, allowed: true })) }] : [];
}

/** A pool ref with the members that count: allowed (`allowed`) and not retired (`retired` false or absent). */
export interface PoolRefWithRetired extends Omit<PoolRef, "members"> {
  members: Array<{ name: string; allowed: boolean; retired?: boolean }>;
}

/**
 * The live pools of each provider, for the pool name of a pool app. A gateway app target holds no pool name (`{ kind: "pool" }`): the
 * app follows the live pools of its provider (`appPoolMemberNames`). A pool is live when it has an allowed member that is not retired.
 * A provider with no live pool lists all its pools, so a name is still shown. Each entry holds the allowed, not retired members, to pick
 * the pool of the account that served a row. A provider with no pool ref is left out.
 */
export function poolsByProvider(refs: readonly PoolRefWithRetired[]): Map<string, PoolMembership[]> {
  const byTool = new Map<string, PoolRefWithRetired[]>();
  for (const ref of refs) byTool.set(ref.tool, [...(byTool.get(ref.tool) ?? []), ref]);
  const out = new Map<string, PoolMembership[]>();
  for (const [tool, list] of byTool) {
    const counts = (m: { allowed: boolean; retired?: boolean }): boolean => m.allowed && m.retired !== true;
    const live = list.filter((p) => p.members.some(counts));
    out.set(tool, (live.length > 0 ? live : list).map((p) => ({ name: p.name, members: p.members.filter(counts).map((m) => m.name) })));
  }
  return out;
}

/**
 * Pool refs of the loaded registries, with each member resolved to its canonical name (aliases follow `findIdentityByNameOrAlias`).
 * A member counts as retired when its identity is retired or is not in the registry any more (a deleted identity), like the gateway,
 * which lists real identities only (`appPoolMemberNames`). The `disallowed` match uses the raw name, like `isAllowed`.
 */
export function poolRefsWithRetired(files: readonly LoadedFile[]): PoolRefWithRetired[] {
  const refs: PoolRefWithRetired[] = [];
  for (const f of files) {
    for (const p of poolsOf(f.file)) {
      const off = new Set(p.swapPool.disallowed ?? []);
      refs.push({
        tool: f.cfg.toolName,
        name: p.name,
        members: p.swapPool.accounts.map((name) => {
          const found = findIdentityByNameOrAlias(f.file.identities, name);
          return { name: found?.name ?? name, allowed: !off.has(name), retired: found === undefined || isRetired(found) };
        }),
      });
    }
  }
  return refs;
}

/** `poolsByProvider` over the registries of this host and the derived Gemini pool. */
export async function loadPoolsByProvider(files: () => Promise<LoadedFile[]> = () => loadAll(Object.values(TOOL_CONFIGS))): Promise<Map<string, PoolMembership[]>> {
  return poolsByProvider([...poolRefsWithRetired(await files()), ...(await loadGatewayOnlyPoolRefs())]);
}

/**
 * Active pool refs of one registry file: retired pools are skipped, each member is resolved through
 * `findIdentityByNameOrAlias`, and retired or deleted members are excluded. `active` is omitted when
 * it points at a retired or deleted identity.
 */
export function poolRefsFromFile(tool: string, file: IdentitiesFile): PoolRef[] {
  const out: PoolRef[] = [];
  for (const p of poolsOf(file)) {
    if (isRetired(p)) continue;
    const off = new Set(p.swapPool.disallowed ?? []);
    const members: PoolRef["members"] = [];
    for (const name of p.swapPool.accounts) {
      const found = findIdentityByNameOrAlias(file.identities, name);
      if (!found || isRetired(found)) continue;
      members.push({ name: found.name, allowed: !off.has(name) });
    }
    const activeFound = p.swapPool.active ? findIdentityByNameOrAlias(file.identities, p.swapPool.active) : undefined;
    const active = activeFound && !isRetired(activeFound) ? activeFound.name : undefined;
    out.push({
      tool,
      name: p.name,
      ...(active ? { active } : {}),
      members,
    });
  }
  return out;
}

export async function loadPoolRefs(
  files: () => Promise<LoadedFile[]> = () => loadAll(Object.values(TOOL_CONFIGS)),
  gatewayOnlyPools: () => Promise<PoolRef[]> = loadGatewayOnlyPoolRefs,
): Promise<PoolRef[]> {
  const loaded = await files();
  const out: PoolRef[] = [];
  for (const f of loaded) out.push(...poolRefsFromFile(f.cfg.toolName, f.file));
  return [...out, ...(await gatewayOnlyPools())];
}

/** Pool membership plus the gateway ledger by identity for today and the last 7 calendar days (server local time). */
export async function poolsUsage(deps: PoolsUsageDeps = {}): Promise<PoolsUsageResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const todayKey = deps.zone ? dayInZone(now, deps.zone) : key(now);
  const localWeekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  const weekStartKey = deps.zone ? addDays(todayKey, -6) : key(localWeekStart);
  const dayStart = deps.zone ? new Date(zoneDayStartMs(todayKey, deps.zone)) : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = deps.zone ? new Date(zoneDayStartMs(weekStartKey, deps.zone)) : localWeekStart;
  const load = deps.gateway ?? ((since: Date) => loadGatewayIdentityUsage(since));
  const [pools, today, week] = await Promise.all([(deps.pools ?? loadPoolRefs)(), load(dayStart), load(weekStart)]);
  const withAccounts = await addMemberAccounts(pools, deps.accounts ?? (async () => collectAccounts(await loadAll(Object.values(TOOL_CONFIGS)))));
  const period = (v: GatewayIdentityUsageView): GatewayPeriod => ({ configured: v.configured, rows: v.rows, ...(v.error ? { error: v.error } : {}) });
  return { todayKey, weekStartKey, pools: withAccounts, gateway: { today: period(today), week: period(week) }, ...(deps.zone || isGatewayOnlyConsole(deps.env) ? { gatewayOnly: true } : {}) };
}

/** Adds each member's account (same keys as the Auth page). A failed read leaves the pools unchanged. */
async function addMemberAccounts(pools: PoolRef[], load: () => Promise<Map<string, AccountWithShared>>): Promise<PoolRef[]> {
  try {
    const accounts = await load();
    return pools.map((p) => ({
      ...p,
      members: p.members.map((m) => {
        const account = accounts.get(accountKey(p.tool, m.name));
        return account ? { ...m, account } : m;
      }),
    }));
  } catch {
    return pools;
  }
}
