import { Plus } from "lucide-react";
import { useRef, useState } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router-dom";

import { FilterBar, MultiSelect, ViewSwitch, type MultiOption } from "@/components/data";
import { useIsNarrow } from "@/components/data/picker-shell";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { ResetPushToggle } from "@/components/reset-push-toggle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { GlobalUsageCards } from "@/components/usage-counter";
import { BackToIdentities, AccountDetail, DetailMissing, DetailSkeleton, PoolDetail } from "@/features/accounts/detail";
import { CreateIdentityDialog, AddGatewayIdentityDialog } from "@/features/accounts/dialogs/identity-dialogs";
import { DetailSheet } from "@/features/accounts/detail-sheet";
import { OpenCodeUsagePanel } from "@/features/accounts/opencode-usage-panel";
import { IDENTITIES_PATH, parseAccountRoute, toolForProvider, viewBehindDetail } from "@/features/accounts/paths";
import { RefreshProvider } from "@/features/accounts/refresh-context";
import { useAccounts } from "@/features/accounts/use-accounts";
import {
  ACCOUNT_SORT_LABELS, ACCOUNT_SORTS, ACCOUNT_STATUS_LABELS, ACCOUNT_STATUSES, ACCOUNT_VIEW_LABELS, ACCOUNT_VIEWS, accountsSchema,
  type AccountSort, type AccountView,
} from "@/features/accounts/url";
import { activeFilterCount, effectiveProviders } from "@/features/accounts/view";
import { IdentityView, PoolsView, ProviderView, ViewSkeleton, type ViewProps } from "@/features/accounts/views";
import { canAddGatewayIdentity } from "@/lib/gateway-identity";
import { usePageFilters } from "@/lib/filter-preferences";
import { writeUrlState } from "@/lib/url-state";
import type { GatewayOnlyTool, ToolName } from "@/types/api";

/** Keys that stay out of the saved preferences (a search text). */
const IDENTITIES_NO_SAVE = ["q"] as const;

const VIEW_OPTIONS = ACCOUNT_VIEWS.map((value) => ({ value, label: ACCOUNT_VIEW_LABELS[value] }));
const STATUS_OPTIONS: MultiOption[] = ACCOUNT_STATUSES.map((value) => ({ value, label: ACCOUNT_STATUS_LABELS[value] }));

/**
 * Identities, limits and login state in one page. Per provider, per identity or per pool (`?view=`). The header, the view
 * switch and the filter bar always render, so nothing moves when the data arrives. A detail opens by route:
 * `/identities/<provider>/<identity>` and `/identities/pools/<provider>/<pool>`, a side sheet on a wide screen and a page on a phone.
 */
export function IdentitiesPage() {
  const route = parseAccountRoute(useParams()["*"]);
  const location = useLocation();
  // The reset review of a pool opens with `?reset=1`. It belongs to that pool, so links to other pages leave it out.
  const kept = new URLSearchParams(location.search);
  kept.delete("reset");
  // A pool address always belongs to the Pools view, whatever `?view=` says, and so does the list it closes to.
  if (route.kind === "pool") kept.set("view", "pools");
  const search = kept.size > 0 ? `?${kept.toString()}` : "";
  const navigate = useNavigate();
  const narrow = useIsNarrow();
  const [state, setState] = usePageFilters("identities", accountsSchema, { canonical: true, exclude: IDENTITIES_NO_SAVE });
  const data = useAccounts();
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const backRef = useRef<HTMLAnchorElement>(null);

  const { model } = data;
  const loading = !data.ready;
  const providerOptions: MultiOption[] = model.providers.map((value) => ({ value, label: value }));
  const wanted = [...new Set(state.provider.map(toolForProvider))];
  const filters = { provider: effectiveProviders(wanted, model.providers), status: state.status, q: state.q, sort: state.sort };
  const activeCount = activeFilterCount(filters);
  const wrappedTools = data.registries.filter((r) => r.readOnly !== true).map((r) => r.toolName as ToolName);
  // The Gemini registry is read-only for the wrapper actions, but the console adds Gemini accounts to its own registry.
  const gatewayRegistries = data.registries.filter((r) => canAddGatewayIdentity(r.toolName));
  const firstWrapped = (filters.provider.find((p) => wrappedTools.includes(p as ToolName)) ?? wrappedTools[0] ?? "claude") as ToolName;
  const firstGateway = (filters.provider.find((p) => gatewayRegistries.some((r) => r.toolName === p)) ?? gatewayRegistries[0]?.toolName ?? "claude") as ToolName | GatewayOnlyTool;

  // An unknown provider in the address (an old link, a hand edit) reads as "all providers". Once every read has answered,
  // the address is corrected with history replace. Until then a provider that only a slow read names stays in it.
  const unknownProvider = data.settled && wanted.length > 0 && filters.provider.length !== wanted.length;
  const correctedSearch = unknownProvider ? writeUrlState(accountsSchema, { ...state, provider: filters.provider }, new URLSearchParams(location.search)).toString() : "";

  const sections = { login: data.login, limits: data.limits };
  const view: ViewProps = { model, filters, sections, poolState: data.pool, autoReset: data.autoReset, autoResetPending: data.autoResetPending, search };
  // Closing a pool replaces its entry, so Back from the Pools list returns to the page that linked it (a Gateway app).
  const closeDetail = () => navigate({ pathname: IDENTITIES_PATH, search }, { replace: route.kind === "pool" });
  const pageView = viewBehindDetail(route, state.view);

  const account = route.kind === "account" ? model.accounts.find((a) => a.provider === route.provider && a.name === route.name) : undefined;
  const pool = route.kind === "pool" ? model.pools.find((p) => p.provider === route.provider && p.name === route.pool) : undefined;
  const detailTitle = route.kind === "account" ? route.name : route.kind === "pool" ? route.pool : "";
  const detailBody =
    route.kind === "list" ? null
    : loading ? <DetailSkeleton />
    : route.kind === "account" ? (account ? <AccountDetail account={account} sections={sections} search={search} /> : <DetailMissing what="Identity" search={search} />)
    : pool ? <PoolDetail pool={pool} sections={sections} poolState={data.pool} search={search} backRef={backRef} /> : <DetailMissing what="Pool" search={search} />;

  const empty = model.accounts.length === 0 && model.pools.length === 0;
  const body = loading ? (
    <ViewSkeleton />
  ) : empty ? (
    data.identitiesError ? null : <EmptyState title="No identities" description="Create an identity first; its login and limits appear here." />
  ) : pageView === "identity" ? (
    <IdentityView {...view} />
  ) : pageView === "pools" ? (
    <div className="space-y-page">
      <ResetPushToggle />
      <GlobalUsageCards title="Global usage" />
      <PoolsView {...view} />
    </div>
  ) : (
    <div className="space-y-page">
      <ResetPushToggle />
      <ProviderView {...view} />
    </div>
  );

  // A phone shows the detail as a page of its own, from the same route.
  if (route.kind !== "list" && narrow) {
    return (
      <RefreshProvider>
        {() => (
          <div className="space-y-5">
            <BackToIdentities search={search} linkRef={backRef} />
            <PageHeader title={detailTitle} description={route.kind === "pool" ? "Pool usage and reset review" : "Login, limits and registry details"} updatedAt={data.updatedAt} />
            {detailBody}
          </div>
        )}
      </RefreshProvider>
    );
  }

  return (
    <RefreshProvider>
      {(refresh) => (
        <div className="space-y-5" aria-busy={refresh.anyRefreshing}>
          <p role="status" className="sr-only">{refresh.anyRefreshing ? "Refreshing limits" : ""}</p>
          {unknownProvider ? <Navigate to={{ pathname: location.pathname, search: correctedSearch ? `?${correctedSearch}` : "" }} replace /> : null}
          <PageHeader
            title="Identities"
            reserveUpdated
            description="Login, limits and renewal of every identity, per provider, per identity or per pool. The server caches upstream fetches for 45 seconds. Refresh reads the provider again."
            updatedAt={data.updatedAt}
            actions={
              <div className="flex items-center gap-2">
                {/* The button comes with the registry read. Its arrival wrapped the header row and moved the filter bar 24 px on a phone, and its
                    absence (a console with no gateway tool) did the same the other way round. So the place is always held: by the button when there is
                    a gateway registry, else by an invisible copy of the same size. The copy is `invisible` (visibility: hidden), `aria-hidden` and not
                    focusable, so neither a reader nor a screen reader can reach it. */}
                {gatewayRegistries.length > 0 ? (
                  <Button size="sm" onClick={() => setAdding(true)}>
                    <Plus aria-hidden />
                    Add identity
                  </Button>
                ) : (
                  <span aria-hidden data-slot="add-identity-spacer" className="invisible pointer-events-none">
                    <Button size="sm" tabIndex={-1} disabled>
                      <Plus aria-hidden />
                      Add identity
                    </Button>
                  </span>
                )}
                <Button
                  size="sm"
                  variant={gatewayRegistries.length > 0 ? "outline" : "default"}
                  disabled={wrappedTools.length === 0}
                  onClick={() => setCreating(true)}
                >
                  <Plus aria-hidden />
                  New identity
                </Button>
              </div>
            }
          />

          <ViewSwitch<AccountView> label="View" options={VIEW_OPTIONS} value={pageView} onChange={(view) => setState({ view })} />

          <FilterBar
            activeCount={activeCount}
            onClear={() => setState({ provider: [], status: [], q: "" })}
          >
            <Input
              value={state.q}
              onChange={(e) => setState({ q: e.target.value })}
              placeholder="Filter by name, account or error"
              aria-label="Filter identities"
              className="h-10 w-full min-w-48 max-w-xs text-meta md:h-8"
            />
            <MultiSelect label="Provider" options={providerOptions} selected={filters.provider} onChange={(provider) => setState({ provider })} disabled={loading} allLabel="All providers" />
            <MultiSelect label="Status" options={STATUS_OPTIONS} selected={state.status} onChange={(status) => setState({ status })} disabled={loading} allLabel="All states" />
            <Select value={state.sort} onValueChange={(sort) => setState({ sort: sort as AccountSort })} disabled={loading}>
              <SelectTrigger className="h-10 w-48 text-meta md:h-8" aria-label="Sort by">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCOUNT_SORTS.map((key) => (
                  <SelectItem key={key} value={key} className="text-meta">
                    {ACCOUNT_SORT_LABELS[key]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FilterBar>

          {/* Only a failed read takes room here. An empty reserved line left a blank band under the filters. */}
          {data.identitiesError && !loading ? (
            <p role="status" className="truncate text-caption text-destructive" title={data.identitiesError}>
              {`The identity registries could not be read. ${data.identitiesError}`}
            </p>
          ) : null}
          {data.authError && !loading ? (
            <ErrorBanner message={`Login status could not be read: ${data.authError}`} />
          ) : null}
          {data.autoResetError && !loading ? (
            <ErrorBanner message={`Automatic reset settings could not be read: ${data.autoResetError}`} />
          ) : null}
          <OpenCodeUsagePanel />
          {body}

          {route.kind !== "list" ? (
            <DetailSheet
              title={detailTitle}
              description={route.kind === "pool" ? "Pool usage and reset review" : "Login, limits and registry details"}
              onClose={closeDetail}
            >
              {detailBody}
            </DetailSheet>
          ) : null}
          {adding ? <AddGatewayIdentityDialog registries={gatewayRegistries} initialTool={firstGateway} onClose={() => setAdding(false)} /> : null}
          {creating ? <CreateIdentityDialog tools={wrappedTools} initialTool={firstWrapped} onClose={() => setCreating(false)} /> : null}
        </div>
      )}
    </RefreshProvider>
  );
}

export default IdentitiesPage;
