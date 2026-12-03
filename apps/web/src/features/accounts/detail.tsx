import type * as React from "react";
import { useRef } from "react";
import { Link } from "react-router-dom";

import { ToolBadge } from "@/components/badges";
import { EmptyState } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountCard, type AccountSections } from "@/features/accounts/account-card";
import { AccountMenu } from "@/features/accounts/account-actions";
import type { Account, PoolModel, SectionState } from "@/features/accounts/model";
import { IDENTITIES_PATH } from "@/features/accounts/paths";
import { PoolAutoReset, PoolSummaryBlock } from "@/features/accounts/pool-parts";
import { PoolResetReviewSection } from "@/features/accounts/pool-reset-review";
import { PANEL_CARD_GRID } from "@/features/accounts/views";

export function BackToIdentities({ search, linkRef }: { search: string; linkRef?: React.Ref<HTMLAnchorElement> }) {
  return (
    <Button asChild variant="outline" size="sm" className="min-h-10 md:min-h-8">
      <Link ref={linkRef} to={{ pathname: IDENTITIES_PATH, search }}>Back to Identities</Link>
    </Button>
  );
}

/** What the registry holds about one account: label, description, config folder, aliases and directory patterns. */
function RegistryBlock({ account }: { account: Account }) {
  const identity = account.identity;
  if (!identity) {
    return <p className="text-meta text-muted-foreground">No registry holds this name. Its login or limits come from the gateway or the usage reads.</p>;
  }
  const aliases = identity.aliases ?? [];
  const directories = identity.directories ?? [];
  return (
    <dl className="grid grid-cols-1 gap-3 text-meta sm:grid-cols-2" data-slot="registry-block">
      <div className="min-w-0">
        <dt className="text-caption uppercase tracking-wide text-muted-foreground">Label</dt>
        <dd className="break-words" title={identity.description}>{identity.label}</dd>
      </div>
      <div className="min-w-0">
        <dt className="text-caption uppercase tracking-wide text-muted-foreground">Config folder</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant={identity.configDirExists ? "success" : "warning"}>{identity.configDirExists ? "Found" : "Missing"}</Badge>
          <span className="min-w-0 break-all font-mono text-caption text-muted-foreground" title={identity.configDir}>{identity.configDir}</span>
        </dd>
      </div>
      {identity.description ? (
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-caption uppercase tracking-wide text-muted-foreground">Description</dt>
          <dd className="break-words">{identity.description}</dd>
        </div>
      ) : null}
      <div className="min-w-0">
        <dt className="text-caption uppercase tracking-wide text-muted-foreground">Aliases</dt>
        <dd className="flex flex-wrap gap-1">
          {aliases.length === 0 ? <span className="text-muted-foreground">-</span> : aliases.map((alias) => (
            <Badge key={alias} variant="secondary" className="max-w-full break-all font-mono text-caption">{alias}</Badge>
          ))}
        </dd>
      </div>
      <div className="min-w-0">
        <dt className="text-caption uppercase tracking-wide text-muted-foreground">Directory patterns ({directories.length})</dt>
        <dd className="space-y-0.5">
          {directories.length === 0 ? <span className="text-muted-foreground">-</span> : directories.map((d) => (
            <div key={d} className="break-all font-mono text-caption">{d}</div>
          ))}
        </dd>
      </div>
    </dl>
  );
}

/** One account in full: the registry facts and the same card as the list. */
export function AccountDetail({ account, sections, search }: { account: Account; sections: AccountSections; search: string }) {
  return (
    <div className="space-y-4" data-slot="account-detail">
      <RegistryBlock account={account} />
      <AccountCard account={account} sections={sections} search={search} nameLink={false} variant="full" />
    </div>
  );
}

/** One pool in full: its setting, pooled figures, reset review and every member as a card. */
export function PoolDetail({ pool, sections, poolState, search, backRef }: {
  pool: PoolModel;
  sections: AccountSections;
  poolState: SectionState;
  search: string;
  backRef: React.RefObject<HTMLElement | null>;
}) {
  return (
    <div className="space-y-4" data-slot="pool-detail">
      <div className="flex flex-wrap items-center gap-2">
        <ToolBadge tool={pool.provider} />
        <Badge variant="muted">{pool.members.length} members</Badge>
        <p className="text-meta text-muted-foreground">{pool.active ? `Active member: ${pool.active}` : "No active member"}</p>
        {pool.identity ? <AccountMenu account={{ provider: pool.provider, name: pool.name, identity: pool.identity, wrapped: pool.wrapped, readOnly: !pool.wrapped }} /> : null}
      </div>
      <PoolAutoReset pool={pool} place="detail" />
      <PoolResetReviewSection tool={pool.provider} pool={pool.name} fallbackFocus={backRef} />
      <PoolSummaryBlock pool={pool} place="detail" state={poolState} />
      {pool.members.length > 0 ? (
        <div className={PANEL_CARD_GRID} data-slot="pool-member-grid">
          {pool.members.map((m) => (
            <AccountCard key={m.key} account={m} sections={sections} search={search} place="pool-detail" />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function DetailSkeleton() {
  return (
    <div role="status" aria-label="Loading details" className="space-y-4">
      <Skeleton className="h-16 w-full" />
      <AccountCard.Skeleton variant="full" />
    </div>
  );
}

export function DetailMissing({ what, search }: { what: string; search: string }) {
  return (
    <div className="space-y-3">
      <EmptyState title={`${what} not found`} description="No registry, login, pool or limit read names it." />
      <BackToIdentities search={search} />
    </div>
  );
}

export function useBackRef() {
  return useRef<HTMLAnchorElement>(null);
}
