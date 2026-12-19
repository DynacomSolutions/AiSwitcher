import type * as React from "react";
import { Link } from "react-router-dom";

import { ToolBadge } from "@/components/badges";
import { EmptyState } from "@/components/page-header";
import { ProviderLabel } from "@/components/provider-icon";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountCard, type AccountSections, type CardPlace } from "@/features/accounts/account-card";
import { RefreshButton } from "@/features/accounts/limit-parts";
import type { Account, AccountsModel, PoolModel, SectionState } from "@/features/accounts/model";
import { accountPath } from "@/features/accounts/paths";
import { PoolAutoReset, PoolMemberRows, PoolSummaryBlock, PoolTitle } from "@/features/accounts/pool-parts";
import { useAccountRefresh } from "@/features/accounts/refresh-context";
import { identityGroups, poolSectionsFor, providerSections, type AccountFilters, type PoolSection } from "@/features/accounts/view";
import type { AutoResetResponse } from "@/types/api";

/** One grid for every card list, so a skeleton and the loaded list have the same columns. */
/**
 * The card grid of a side panel. The columns follow the width of the panel, never the window: a card is never narrower than
 * 18rem, so a name, its icons and a window label always have room.
 */
export const PANEL_CARD_GRID = "grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-grid";

export const CARD_GRID = "grid grid-cols-1 gap-grid md:grid-cols-2 xl:grid-cols-3";

export interface ViewProps {
  model: AccountsModel;
  filters: AccountFilters;
  sections: AccountSections;
  /** State of the reads that pool figures need (usage and limits). */
  poolState: SectionState;
  autoReset: AutoResetResponse | undefined;
  /** The reset setting read is still pending (a pool then holds the frame of its control). */
  autoResetPending?: boolean;
  /** The query string of the page: detail links keep the filters. */
  search: string;
}

/** The loading frame of every view: a section title and a grid of card skeletons. */
export function ViewSkeleton({ cards = 6 }: { cards?: number }) {
  return (
    <div role="status" aria-label="Loading identities" className="space-y-3">
      <div className="flex min-h-8 items-center gap-2 border-b border-border/60 py-2">
        <Skeleton className="h-5 w-28" />
        <Skeleton className="h-5 w-8" />
        <Skeleton className="ml-auto h-8 w-24" />
      </div>
      <div className={CARD_GRID}>
        {Array.from({ length: cards }, (_, i) => (
          <AccountCard.Skeleton key={i} />
        ))}
      </div>
    </div>
  );
}

function AccountGrid({ accounts, sections, search, place }: { accounts: readonly Account[]; sections: AccountSections; search: string; place: CardPlace }) {
  return (
    <div className={CARD_GRID}>
      {accounts.map((account) => (
        <AccountCard key={account.key} account={account} sections={sections} search={search} place={place} />
      ))}
    </div>
  );
}

/**
 * A pool as a group: its title, setting and pooled figures, then each member as a card. A member is not shown outside it.
 * On a phone the group has no box (a divider only): a box would take 26 px from each card and wrap its reset times earlier.
 */
function PoolGroup({ section, sections, poolState, search, autoResetPending }: { section: PoolSection; sections: AccountSections; poolState: SectionState; search: string; autoResetPending: boolean }) {
  const { pool, members } = section;
  return (
    <section data-slot="pool-group" aria-label={`Pool ${pool.name}`} className="space-y-3 border-t pt-3 md:rounded-xl md:border md:bg-muted/20 md:p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PoolTitle pool={pool} search={search} />
        <ToolBadge tool={pool.provider} />
      </div>
      <PoolAutoReset pool={pool} place="group" pending={autoResetPending} />
      <PoolSummaryBlock pool={pool} place="group" state={poolState} />
      {members.length > 0 ? <AccountGrid accounts={members} sections={sections} search={search} place="pool-group" /> : null}
    </section>
  );
}

function SubHeading({ children }: { children: React.ReactNode }) {
  return <h3 className="text-meta font-medium uppercase tracking-wide text-muted-foreground">{children}</h3>;
}

/** Per provider: a section for each provider, with its pools as groups and its other accounts as cards. */
export function ProviderView({ model, filters, sections, poolState, search, autoResetPending = false }: ViewProps) {
  const refresh = useAccountRefresh();
  const list = providerSections(model, filters);
  if (list.length === 0) return <NoMatch />;
  return (
    <div className="space-y-page">
      {list.map((section) => {
        const members = [...section.pools.flatMap((p) => p.members), ...section.direct, ...section.retired];
        return (
          <section key={section.provider} data-slot="provider-section" aria-label={section.provider} className="space-y-3">
            <div
              data-slot="provider-section-header"
              className="sticky top-14 z-30 flex min-h-8 min-w-0 items-center gap-2 border-b border-border/60 bg-background/85 py-2 backdrop-blur"
            >
              <ProviderLabel provider={section.provider} size={16} className="min-w-0 text-section font-semibold" />
              <Badge variant="muted" className="shrink-0">{section.count}</Badge>
              <div className="ml-auto shrink-0">
                <RefreshButton
                  label={`Refresh all ${section.provider} limits`}
                  text="Refresh all"
                  busy={members.some((a) => refresh.isRefreshing(a.provider, a.name))}
                  onClick={() => refresh.run([{ tool: section.provider }])}
                />
              </div>
            </div>
            {section.pools.map((p) => (
              <PoolGroup key={p.pool.key} section={p} sections={sections} poolState={poolState} search={search} autoResetPending={autoResetPending} />
            ))}
            {section.direct.length > 0 ? (
              <div className="space-y-3">
                {section.pools.length > 0 ? <SubHeading>Direct</SubHeading> : null}
                <AccountGrid accounts={section.direct} sections={sections} search={search} place="direct" />
              </div>
            ) : null}
            {section.retired.length > 0 ? (
              <div className="space-y-3">
                <SubHeading>Retired</SubHeading>
                <AccountGrid accounts={section.retired} sections={sections} search={search} place="direct" />
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

/** Per identity: one card for each name, with a row for each provider login of that name. */
export function IdentityView({ model, filters, sections, search }: ViewProps) {
  const groups = identityGroups(model, filters);
  if (groups.length === 0) return <NoMatch />;
  return (
    <div className={CARD_GRID} data-slot="identity-groups">
      {groups.map((group) => (
        <Card key={group.name} data-key={group.name} className="gap-4">
          <CardHeader className="space-y-0">
            <div className="flex items-center gap-2">
              <span aria-hidden className="size-5 shrink-0 rounded-full border border-border" style={{ backgroundColor: group.accounts[0]!.colour }} />
              <Link
                to={{ pathname: accountPath(group.accounts[0]!.provider, group.name), search }}
                className="w-0 min-w-16 grow break-words font-medium underline-offset-4 hover:underline"
                title={group.name}
              >
                {group.name}
              </Link>
              <Badge variant="muted">{group.accounts.length}</Badge>
            </div>
          </CardHeader>
          <CardContent className="divide-y">
            {group.accounts.map((account) => (
              <AccountCard key={account.key} account={account} sections={sections} search={search} embedded />
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

/** One pool as a card: pooled usage, reset state, the automatic reset setting and its members as compact rows. */
export function PoolCard({ pool, poolState, search, autoResetPending = false }: { pool: PoolModel; poolState: SectionState; search: string; autoResetPending?: boolean }) {
  return (
    <Card data-key={pool.key} className="gap-4">
      <CardHeader className="space-y-0">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <PoolTitle pool={pool} search={search} />
          <ToolBadge tool={pool.provider} />
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <PoolAutoReset pool={pool} place="card" pending={autoResetPending} />
        <PoolSummaryBlock pool={pool} place="card" state={poolState} />
        <Separator />
        <PoolMemberRows pool={pool} state={poolState} />
      </CardContent>
    </Card>
  );
}

/** Pools: one card for each pool. */
export function PoolsView({ model, filters, poolState, search, autoResetPending = false }: ViewProps) {
  const list = poolSectionsFor(model, filters);
  if (list.length === 0) return <EmptyState title="No pools" description={model.pools.length === 0 ? "No identity pool exists yet." : "No pool matches these filters."} />;
  return (
    <section aria-label="Pools" className="space-y-3">
      <h2 className="text-section font-semibold">Pools</h2>
      <div className={CARD_GRID}>
        {list.map((p) => (
          <PoolCard key={p.pool.key} pool={{ ...p.pool, members: p.members }} poolState={poolState} search={search} autoResetPending={autoResetPending} />
        ))}
      </div>
    </section>
  );
}

function NoMatch() {
  return <EmptyState title="No matches" description="No identity matches these filters." />;
}
