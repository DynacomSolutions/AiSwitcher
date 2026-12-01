import { TOOL_CONFIGS, loadAll } from "../cli/identities/resolve-tool.ts";
import { poolsOf } from "../identities/pool/swap-pool.ts";
import { GEMINI_POOL_NAME } from "../identities/pool/gemini-pool.ts";
import { geminiPoolMemberNames } from "../gateway/credentials.ts";
import { loadGatewayIdentityUsage, type GatewayIdentityUsageView } from "../gateway/usage-view.ts";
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
}

const key = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export interface PoolsUsageDeps {
  pools?: () => Promise<PoolRef[]>;
  gateway?: (since: Date) => Promise<GatewayIdentityUsageView>;
  now?: () => Date;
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

/**
 * The name of the pool that a pool app of each provider serves. A gateway app target holds no pool name (`{ kind: "pool" }`): the
 * app follows the live pool of its provider (`appPoolMemberNames`). So the name comes from the pool refs. The result maps a provider
 * (the tool name) to the sorted names of its pools that have an allowed member, joined with ", " (one name in the normal case). A
 * provider whose pools have no allowed member uses all its pool names. A provider with no pool ref is left out.
 */
export function poolNamesByProvider(refs: readonly PoolRef[]): Map<string, string> {
  const byTool = new Map<string, PoolRef[]>();
  for (const ref of refs) byTool.set(ref.tool, [...(byTool.get(ref.tool) ?? []), ref]);
  const out = new Map<string, string>();
  for (const [tool, list] of byTool) {
    const live = list.filter((p) => p.members.some((m) => m.allowed));
    const names = [...new Set((live.length > 0 ? live : list).map((p) => p.name))].sort((a, b) => a.localeCompare(b));
    out.set(tool, names.join(", "));
  }
  return out;
}

/** `poolNamesByProvider` over the registries of this host and the derived Gemini pool. */
export async function loadPoolNamesByProvider(): Promise<Map<string, string>> {
  return poolNamesByProvider(await loadPoolRefs());
}

export async function loadPoolRefs(): Promise<PoolRef[]> {
  const files = await loadAll(Object.values(TOOL_CONFIGS));
  const out: PoolRef[] = [];
  for (const f of files) {
    for (const p of poolsOf(f.file)) {
      const off = new Set(p.swapPool.disallowed ?? []);
      out.push({
        tool: f.cfg.toolName,
        name: p.name,
        ...(p.swapPool.active ? { active: p.swapPool.active } : {}),
        members: p.swapPool.accounts.map((name) => ({ name, allowed: !off.has(name) })),
      });
    }
  }
  return [...out, ...(await loadGatewayOnlyPoolRefs())];
}

/** Pool membership plus the gateway ledger by identity for today and the last 7 calendar days (server local time). */
export async function poolsUsage(deps: PoolsUsageDeps = {}): Promise<PoolsUsageResponse> {
  const now = (deps.now ?? (() => new Date()))();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
  const load = deps.gateway ?? ((since: Date) => loadGatewayIdentityUsage(since));
  const [pools, today, week] = await Promise.all([(deps.pools ?? loadPoolRefs)(), load(dayStart), load(weekStart)]);
  const withAccounts = await addMemberAccounts(pools, deps.accounts ?? (async () => collectAccounts(await loadAll(Object.values(TOOL_CONFIGS)))));
  const period = (v: GatewayIdentityUsageView): GatewayPeriod => ({ configured: v.configured, rows: v.rows, ...(v.error ? { error: v.error } : {}) });
  return { todayKey: key(now), weekStartKey: key(weekStart), pools: withAccounts, gateway: { today: period(today), week: period(week) } };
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
