/** Filters and view options of the Identities page. They live in the query string (history replace). Pure. */
import { enumField, sortedListField, textField, type UrlState } from "../../lib/url-state-core";
import type { AuthState } from "../../types/api";

export const ACCOUNT_VIEWS = ["provider", "identity", "pools"] as const;
export type AccountView = (typeof ACCOUNT_VIEWS)[number];

export const ACCOUNT_VIEW_LABELS: Record<AccountView, string> = { provider: "Per provider", identity: "Per identity", pools: "Pools" };

export const ACCOUNT_SORTS = ["name", "attention", "usage", "expires", "reset"] as const;
export type AccountSort = (typeof ACCOUNT_SORTS)[number];

export const ACCOUNT_SORT_LABELS: Record<AccountSort, string> = {
  name: "Name",
  attention: "Needs attention first",
  usage: "Highest use first",
  expires: "Login expires soonest",
  reset: "Limit resets soonest",
};

/** The status filter: a login state, or "attention" for a login or renewal that needs a person. */
export const ACCOUNT_STATUSES = ["attention", "ok", "expiring", "expired", "missing", "gateway", "unknown", "retired"] as const satisfies readonly (AuthState | "attention")[];
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = {
  attention: "Needs attention",
  ok: "Logged in",
  expiring: "Expiring",
  expired: "Expired",
  missing: "Not logged in",
  gateway: "Via gateway",
  unknown: "Unknown",
  retired: "Retired",
};

export const accountsSchema = {
  view: enumField(ACCOUNT_VIEWS, "provider"),
  provider: sortedListField(),
  status: sortedListField(ACCOUNT_STATUSES),
  q: textField(),
  sort: enumField(ACCOUNT_SORTS, "name"),
} as const;

export type AccountsUrlState = UrlState<typeof accountsSchema>;
