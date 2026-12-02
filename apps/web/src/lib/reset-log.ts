import { expandSelection, identityToken, splitToken, type AccountTree } from "./account-tree";
import type { ResetLogOutcome, ResetLogProvider, ResetLogQuery, ResetLogTrigger, ResetLogWindow } from "../types/api";

/** Pure model of the Reset log page: the filters in the URL, the request they make and the text of a row. */

export const RESET_LOG_PATH = "/logs/resets";
export const RESET_LOG_PAGE_SIZE = 50;

/** Each filter but the dates is a list: nothing selected means "all". Lists are sorted, with no repeat. */
export interface ResetLogFilters {
  /** Identity tokens `<provider>.<name>`. An old address can hold a bare name: the page maps it once the tree is known. */
  identity: string[];
  /** Pool tokens `<provider>.<pool>`. */
  pool: string[];
  provider: ResetLogProvider[];
  trigger: ResetLogTrigger[];
  outcome: ResetLogOutcome[];
  /** YYYY-MM-DD or "". */
  from: string;
  /** YYYY-MM-DD or "". */
  to: string;
}

export type ResetLogFilterKey = keyof ResetLogFilters;

/** The order of the keys in the address. The URL of a view is always written in this order. */
export const RESET_LOG_FILTER_KEYS: readonly ResetLogFilterKey[] = ["identity", "pool", "provider", "trigger", "outcome", "from", "to"];

export const RESET_LOG_PROVIDERS: readonly ResetLogProvider[] = ["claude", "codex"];
export const RESET_LOG_TRIGGERS: readonly ResetLogTrigger[] = ["manual", "auto"];
export const RESET_LOG_OUTCOMES: readonly ResetLogOutcome[] = ["reset", "no_credit", "already_redeemed", "rejected", "error"];

export const RESET_LOG_PROVIDER_LABELS: Record<ResetLogProvider, string> = { claude: "Claude", codex: "Codex" };
export const RESET_LOG_TRIGGER_LABELS: Record<ResetLogTrigger, string> = { manual: "Manual", auto: "Automatic" };
export const RESET_LOG_OUTCOME_LABELS: Record<ResetLogOutcome, string> = {
  reset: "Reset",
  no_credit: "No credit",
  already_redeemed: "Already redeemed",
  rejected: "Rejected",
  error: "Error",
};

export const EMPTY_RESET_LOG_FILTERS: ResetLogFilters = { identity: [], pool: [], provider: [], trigger: [], outcome: [], from: "", to: "" };

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/**
 * A date that a person has finished typing. A date field reports "0002-11-28" while the year "2026" is half typed,
 * so a year below 1000 is still being typed.
 */
export const isCompleteDate = (value: string): boolean => isIsoDate(value) && value >= "1000-01-01";

/** A comma list: trimmed, with no repeat, sorted. With `allowed`, unknown items are dropped. */
function readList<T extends string>(raw: string | null, allowed?: readonly T[]): T[] {
  const items = [...new Set((raw ?? "").split(",").map((item) => item.trim()).filter((item) => item !== ""))].sort() as T[];
  return allowed ? items.filter((item) => (allowed as readonly string[]).includes(item)) : items;
}

/**
 * Reads the filters from the URL. A value that is not valid reads as "no filter".
 * An identity is any non-empty name: the link from the Limits page must work for an identity with no log row yet.
 */
export function readResetLogFilters(params: URLSearchParams): ResetLogFilters {
  const date = (key: "from" | "to"): string => {
    const value = params.get(key) ?? "";
    return isIsoDate(value) ? value : "";
  };
  return {
    identity: readList(params.get("identity")),
    pool: readList(params.get("pool")),
    provider: readList(params.get("provider"), RESET_LOG_PROVIDERS),
    trigger: readList(params.get("trigger"), RESET_LOG_TRIGGERS),
    outcome: readList(params.get("outcome"), RESET_LOG_OUTCOMES),
    from: date("from"),
    to: date("to"),
  };
}

/** The query string of a set of filters: valid values only, fixed key order, no key for "no filter". */
export function resetLogSearch(filters: ResetLogFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of RESET_LOG_FILTER_KEYS) {
    const value = filters[key];
    const text = Array.isArray(value) ? value.join(",") : value;
    if (text !== "") params.set(key, text);
  }
  return params;
}

/** The URL after one filter changed. An empty value removes the key. Unknown keys and invalid values are dropped. */
export function withResetLogFilter(params: URLSearchParams, key: ResetLogFilterKey, value: string | readonly string[]): URLSearchParams {
  const text = typeof value === "string" ? value : value.join(",");
  return resetLogSearch(readResetLogFilters(withKey(params, key, text)));
}

/** The URL after several filters changed at once, such as the identity and pool lists of the tree selector. */
export function withResetLogFilters(params: URLSearchParams, patch: Partial<Record<ResetLogFilterKey, string | readonly string[]>>): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const [key, value] of Object.entries(patch)) {
    const text = typeof value === "string" ? value : (value ?? []).join(",");
    if (text === "") next.delete(key);
    else next.set(key, text);
  }
  return resetLogSearch(readResetLogFilters(next));
}

function withKey(params: URLSearchParams, key: string, value: string): URLSearchParams {
  const next = new URLSearchParams(params);
  if (value === "") next.delete(key);
  else next.set(key, value);
  return next;
}

/**
 * Old links hold `?identity=<name>`: a bare name with no provider. With the tree known, each bare name becomes the tokens of
 * every identity that has this name, and a name that no identity has is dropped. Returns null when nothing changes.
 */
export function mapLegacyResetLogIdentities(params: URLSearchParams, tree: AccountTree | undefined): URLSearchParams | null {
  const filters = readResetLogFilters(params);
  const legacy = filters.identity.filter((item) => !isToken(item, tree));
  if (legacy.length === 0 || !tree) return null;
  const known = tree.providers.flatMap((p) => [...p.direct, ...p.retired, ...p.pools.flatMap((x) => x.members)]);
  const next = new Set(filters.identity.filter((item) => isToken(item, tree)));
  for (const name of legacy) for (const entry of known) if (entry.name === name) next.add(identityToken(entry.provider, entry.name));
  return withResetLogFilter(params, "identity", [...next].sort());
}

/** True while an old bare identity name waits for the tree to become tokens. */
export const hasLegacyIdentity = (filters: ResetLogFilters, tree: AccountTree | undefined): boolean => filters.identity.some((item) => !isToken(item, tree));

/** A token names a provider of the tree before its first dot. Without a tree, only the shape is checked. */
const isToken = (item: string, tree: AccountTree | undefined): boolean => {
  const parts = splitToken(item);
  if (!parts) return false;
  return tree ? tree.providers.some((p) => p.provider === parts.provider) : true;
};

/** True when the address holds anything but the canonical form of its own filters (an invalid value, an unknown key, another order). */
export function needsCanonicalSearch(params: URLSearchParams): boolean {
  return resetLogSearch(readResetLogFilters(params)).toString() !== params.toString();
}

export function hasResetLogFilters(filters: ResetLogFilters): boolean {
  return RESET_LOG_FILTER_KEYS.some((key) => (Array.isArray(filters[key]) ? (filters[key] as string[]).length > 0 : filters[key] !== ""));
}

/** Bangkok time (ICT) is UTC+07:00. The date filters are ICT days, as the page shows every time in ICT first. */
const ICT_OFFSET = "+07:00";

/** The first instant of an ICT day. */
export const ictDayStart = (date: string): string => `${date}T00:00:00${ICT_OFFSET}`;

/** The last millisecond of an ICT day. The gateway reads an inclusive date-time end. */
export const ictDayEnd = (date: string): string => `${date}T23:59:59.999${ICT_OFFSET}`;

/** The accounts that identity and pool filters name. `empty` is true when they are set but name no account: nothing can match. */
export interface ResetLogScope {
  empty: boolean;
  /** `<provider>.<identity>` tokens, sorted. */
  account: string[];
}

export function resetLogScope(filters: ResetLogFilters, tree: AccountTree | undefined): ResetLogScope {
  const asked = filters.identity.length + filters.pool.length > 0;
  if (!asked) return { empty: false, account: [] };
  const identity = filters.identity.filter((item) => isToken(item, tree));
  const account = tree ? [...expandSelection(tree, { identity, pool: filters.pool })].sort() : identity;
  return { empty: account.length === 0, account };
}

/** The request of one page of the log. `before` is the opaque cursor of the page. */
export function resetLogRequest(filters: ResetLogFilters, tree?: AccountTree, before?: string, limit: number = RESET_LOG_PAGE_SIZE): ResetLogQuery {
  const query: ResetLogQuery = { limit };
  const scope = resetLogScope(filters, tree);
  if (scope.account.length > 0) query.account = scope.account.join(",");
  if (filters.provider.length > 0) query.provider = filters.provider.join(",");
  if (filters.trigger.length > 0) query.trigger = filters.trigger.join(",");
  if (filters.outcome.length > 0) query.outcome = filters.outcome.join(",");
  if (filters.from) query.from = ictDayStart(filters.from);
  if (filters.to) query.to = ictDayEnd(filters.to);
  if (before) query.before = before;
  return query;
}

/** The poll interval of the log: the first page only. A refetch asks for every loaded page, so the poll stops once an older page is open. */
export const resetLogPollMs = (loadedPages: number, interval: number): number | false => (loadedPages > 1 ? false : interval);

/** The link of the Limits page to the log of one identity. */
export function resetLogPath(identity?: string): string {
  const search = resetLogSearch({ ...EMPTY_RESET_LOG_FILTERS, identity: identity ? [identity] : [] }).toString();
  return search ? `${RESET_LOG_PATH}?${search}` : RESET_LOG_PATH;
}

const WINDOW_NAMES: Record<string, string> = {
  five_hour: "5-hour",
  weekly: "Weekly",
  weekly_opus: "Weekly Opus",
  weekly_sonnet: "Weekly Sonnet",
};

/** The name of a window: its own label, else a readable form of its key ("weekly_opus" reads "Weekly Opus"). */
export function windowName(window: Pick<ResetLogWindow, "key" | "label">): string {
  if (window.label) return window.label;
  const known = WINDOW_NAMES[window.key];
  if (known) return known;
  const words = window.key.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Window";
}

/** A percentage with at most one decimal place: 62 reads "62%", 62.46 reads "62.5%". The value is not clamped. */
export function percentText(percent: number): string {
  return Number.isFinite(percent) ? `${Number(percent.toFixed(1))}%` : "unknown";
}

/** The epoch-milliseconds of an ISO time, or null when it is missing or not a date. */
export function isoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** How a row shows its "after" reading: the windows, or the reason there are none. */
export type AfterView = { kind: "windows"; windows: ResetLogWindow[]; at: string | null } | { kind: "waiting" } | { kind: "none" };

/**
 * A reset that worked waits for the next reading. A refused or failed reset has no "after" and expects none,
 * so it never claims to wait.
 */
export function afterView(row: { outcome: string; after: ResetLogWindow[] | null; afterAt: string | null }): AfterView {
  if (row.after !== null) return { kind: "windows", windows: row.after, at: row.afterAt };
  return row.outcome === "reset" ? { kind: "waiting" } : { kind: "none" };
}
