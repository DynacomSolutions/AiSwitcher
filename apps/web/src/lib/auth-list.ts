import type { AuthEntry, AuthKind, AuthState, RenewalRow } from "../types/api";
import { relTime, relUntil } from "./format";
import { renewalView, type RenewalView } from "./renewal-view";

/** Pure model of the login part of an account: one row per identity and tool, joined from the auth probe and the renewal report. */

export interface AuthListRow {
  key: string;
  tool: string;
  identity: string;
  entry: AuthEntry | null;
  renewal: RenewalRow | null;
  state: AuthState;
  /** How the identity signs in (oauth, apikey, cookie, none), or null when only the renewal report names it. */
  kind: AuthKind | null;
  /** The renewal status of the row (label and tone), or null when no renewal row exists. */
  status: RenewalView["status"] | null;
  /** The auth probe detail. Retired rows show none. */
  detail: string | null;
  retired: boolean;
  /** True when something needs a person: the auth state is not healthy, or the renewal shows an error or a sign-in need. */
  attention: boolean;
  expires: string;
  lastRenewal: string;
  nextRenewal: string;
  renewedBy: string;
  error: string | null;
  expiresMs: number | null;
  nextMs: number | null;
  canRefreshHere: boolean;
  /** Non-secret OAuth scopes granted on the stored credential, when exposed. */
  grantedScopes: string[];
  /** Required OAuth scopes missing from the stored credential. */
  missingScopes: string[];
  /** Plain-language reason why reauthentication is recommended. */
  needsReauthReason: string | null;
}

const DASH = "-";
const HEALTHY: ReadonlySet<AuthState> = new Set<AuthState>(["ok", "gateway", "retired"]);

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
};

/** The short "renewed by" text of the list: "Renewed by the gateway" reads "Gateway". */
function renewedByLabel(text: string): string {
  const who = text.replace(/^Renewed by (the )?/, "");
  return who === text ? text : who.charAt(0).toUpperCase() + who.slice(1);
}

/** Joins the auth probe with the renewal report by tool and identity. A key present in only one source still shows. */
export function combineAuthRows(entries: readonly AuthEntry[], renewals: readonly RenewalRow[], nowMs: number = Date.now()): AuthListRow[] {
  const renewalByKey = new Map(renewals.map((r) => [`${r.tool}/${r.identity}`, r]));
  const out: AuthListRow[] = [];
  const seen = new Set<string>();
  const push = (tool: string, identity: string, entry: AuthEntry | null, renewal: RenewalRow | null) => {
    const key = `${tool}/${identity}`;
    seen.add(key);
    const view = renewal ? renewalView(renewal, nowMs) : null;
    const gateway = renewal?.gateway ?? null;
    const expiresIso = gateway?.expiresAt ?? entry?.expiresAt ?? null;
    const state: AuthState = entry?.state ?? "unknown";
    const error = view?.error ?? entry?.refreshError ?? null;
    const grantedScopes = state === "retired" ? [] : (entry?.grantedScopes ?? []);
    const missingScopes = state === "retired" ? [] : (entry?.missingScopes ?? []);
    const needsReauthReason = state === "retired" ? null : (entry?.needsReauthReason ?? null);
    out.push({
      key,
      tool,
      identity,
      entry,
      renewal,
      state,
      kind: entry?.kind ?? null,
      status: view?.status ?? null,
      detail: state === "retired" ? null : entry?.detail ?? null,
      retired: state === "retired",
      attention:
        (!HEALTHY.has(state) ||
          view?.status.tone === "destructive" ||
          view?.status.tone === "warning" ||
          error !== null ||
          missingScopes.length > 0 ||
          needsReauthReason !== null) &&
        state !== "retired",
      expires: view && view.expires !== DASH ? view.expires : expiresIso ? relUntil(expiresIso, nowMs) : DASH,
      lastRenewal: view && view.lastRefresh !== DASH ? view.lastRefresh : entry?.lastRefreshAt ? relTime(entry.lastRefreshAt, nowMs) : DASH,
      nextRenewal: view?.nextRefresh ?? DASH,
      renewedBy: view ? renewedByLabel(view.renewedBy) : DASH,
      error,
      expiresMs: ms(expiresIso),
      nextMs: ms(gateway?.nextRefreshAt),
      canRefreshHere: view?.canRefreshHere ?? false,
      grantedScopes,
      missingScopes,
      needsReauthReason,
    });
  };
  for (const entry of entries) {
    const key = `${entry.toolName}/${entry.identity}`;
    if (entry.state === "retired") {
      seen.add(key);
      continue;
    }
    push(entry.toolName, entry.identity, entry, renewalByKey.get(key) ?? null);
  }
  for (const renewal of renewals) if (!seen.has(`${renewal.tool}/${renewal.identity}`)) push(renewal.tool, renewal.identity, null, renewal);
  return out;
}

/**
 * "Refresh token" only reads the quota and renews an expired token. A login that this host renews has the real
 * OAuth refresh, "Run host renewal", so the weaker button hides there.
 */
export function showTokenRefresh(row: Pick<AuthListRow, "canRefreshHere">): boolean {
  return !row.canRefreshHere;
}
