// Pure grouping, filtering and sorting for the Gateway page. No react import: root tests load this file.
import { enumField, sortedListField, textField } from "../../lib/url-state-core";
import { relTime, relUntil } from "../../lib/format";
import { accountPath, poolPath } from "../accounts/paths";
import type { GatewayAppDto, GatewayConsumerDto } from "../../types/api";

/** The console page. It must not sit under `/gateway`: the LLM gateway proxy owns that prefix on the production host. */
export const GATEWAY_PATH = "/gateway-apps";

export const GATEWAY_SORTS = ["usage7d", "usage1d", "name", "last-used", "keys"] as const;
export type GatewaySort = (typeof GATEWAY_SORTS)[number];

export const GATEWAY_SORT_LABELS: Record<GatewaySort, string> = {
  usage7d: "7 day tokens",
  usage1d: "1 day tokens",
  name: "Name",
  "last-used": "Last use",
  keys: "Key count",
};

export const GATEWAY_STATES = ["active", "revoked"] as const;
export type GatewayState = (typeof GATEWAY_STATES)[number];

/** The URL state of the page. An empty `state` list means active keys only. */
export const gatewaySchema = {
  provider: sortedListField(),
  state: sortedListField(GATEWAY_STATES),
  q: textField(),
  sort: enumField(GATEWAY_SORTS, "usage7d"),
};

export interface GatewayFilters {
  provider: readonly string[];
  state: readonly string[];
  q: string;
}

export interface AppRow {
  name: string;
  keys: GatewayAppDto[];
  providers: string[];
  usage1d: number | null;
  usage7d: number | null;
  lastUsedAt?: string;
}

/** The states that show. No selection means active keys only. */
export function effectiveStates(state: readonly string[]): readonly string[] {
  return state.length === 0 ? ["active"] : state;
}

/** The sum of the known figures. Null only when every figure is null. */
export function sumKnown(values: readonly (number | null)[]): number | null {
  let total: number | null = null;
  for (const v of values) if (v !== null) total = (total ?? 0) + v;
  return total;
}

function newest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

export function targetLabel(app: GatewayAppDto): string {
  return app.target.kind === "pin" ? app.target.identity : `pool of ${app.provider}`;
}

export function keyMatches(app: GatewayAppDto, filters: GatewayFilters): boolean {
  if (filters.provider.length > 0 && !filters.provider.includes(app.provider)) return false;
  if (!effectiveStates(filters.state).includes(app.state)) return false;
  const needle = filters.q.trim().toLowerCase();
  if (needle === "") return true;
  return [app.name, app.consumer, app.owner, app.namespace, app.provider, targetLabel(app)].some((t) => t.toLowerCase().includes(needle));
}

/**
 * One row per app (consumer). Membership and order of keys come from the server `consumers` array.
 * A key the array does not list still shows, under its own `consumer` field, so no key can vanish.
 * Figures sum the visible keys.
 */
export function groupApps(apps: readonly GatewayAppDto[], consumers: readonly GatewayConsumerDto[], filters: GatewayFilters): AppRow[] {
  const byName = new Map(apps.map((a) => [a.name, a]));
  const placed = new Set<string>();
  const groups = new Map<string, GatewayAppDto[]>();
  for (const c of consumers) {
    const list = groups.get(c.name) ?? [];
    for (const key of c.keys) {
      const app = byName.get(key);
      if (app && !placed.has(key)) {
        placed.add(key);
        list.push(app);
      }
    }
    groups.set(c.name, list);
  }
  for (const app of apps) {
    if (placed.has(app.name)) continue;
    const list = groups.get(app.consumer) ?? [];
    list.push(app);
    groups.set(app.consumer, list);
  }
  const rows: AppRow[] = [];
  for (const [name, all] of groups) {
    const keys = all.filter((k) => keyMatches(k, filters)).sort((a, b) => a.name.localeCompare(b.name));
    if (keys.length === 0) continue;
    rows.push({
      name,
      keys,
      providers: [...new Set(keys.map((k) => k.provider))].sort(),
      usage1d: sumKnown(keys.map((k) => k.usage1d)),
      usage7d: sumKnown(keys.map((k) => k.usage7d)),
      lastUsedAt: keys.reduce<string | undefined>((acc, k) => newest(acc, k.lastUsedAt), undefined),
    });
  }
  return rows;
}

function compareNullableDesc(a: number | null, b: number | null): number {
  return (b ?? -1) - (a ?? -1);
}

export function sortRows(rows: readonly AppRow[], sort: GatewaySort): AppRow[] {
  const time = (r: AppRow) => (r.lastUsedAt === undefined ? -1 : Date.parse(r.lastUsedAt));
  const cmp: Record<GatewaySort, (a: AppRow, b: AppRow) => number> = {
    usage7d: (a, b) => compareNullableDesc(a.usage7d, b.usage7d),
    usage1d: (a, b) => compareNullableDesc(a.usage1d, b.usage1d),
    name: () => 0,
    "last-used": (a, b) => time(b) - time(a),
    keys: (a, b) => b.keys.length - a.keys.length,
  };
  return [...rows].sort((a, b) => cmp[sort](a, b) || a.name.localeCompare(b.name));
}

export function providerOptions(apps: readonly GatewayAppDto[]): { value: string; label: string }[] {
  return [...new Set(apps.map((a) => a.provider))].sort().map((p) => ({ value: p, label: p }));
}

/** The Identities page link of a key target: a pinned key opens its account, a pool key opens its pool. Without a known pool it links to the provider filter. */
export function targetHref(app: GatewayAppDto): string {
  if (app.target.kind === "pin") return accountPath(app.provider, app.target.identity);
  return app.pool ? poolPath(app.provider, app.pool) : `/identities?provider=${encodeURIComponent(app.provider)}`;
}

export const CONSUMER_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The app name to send, or an error. Empty keeps the current app. */
export function parseConsumerInput(raw: string, current: string): { value?: string; error?: string } {
  const text = raw.trim();
  if (text === "" || text === current) return {};
  if (text.length > 64 || !CONSUMER_PATTERN.test(text)) return { error: "Use 1 to 64 characters: lower-case letters, digits and hyphens, starting with a letter or digit." };
  return { value: text };
}

/**
 * The expiry text of a key: "expires in 3d" for a future time, "expired 2h ago" for a past one, nothing without an expiry
 * (or with a date that does not parse). Pure.
 */
export function keyExpiryText(expiresAt: string | undefined, nowMs: number = Date.now()): string | null {
  if (!expiresAt) return null;
  const then = Date.parse(expiresAt);
  if (Number.isNaN(then)) return null;
  if (then <= nowMs) return `expired ${relTime(expiresAt, nowMs)}`;
  const text = relUntil(expiresAt, nowMs);
  return text === "now" ? "expires in under a minute" : `expires ${text}`;
}
