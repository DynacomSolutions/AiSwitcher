import { CreditCard } from "lucide-react";
import type * as React from "react";
import { Link } from "react-router-dom";

import { AccountLine } from "@/components/account-line";
import { AutoResetMemberClaim } from "@/components/auto-reset-control";
import { AuthStateBadge, ToolBadge } from "@/components/badges";
import { IdentityColourPicker } from "@/components/identity-colour-picker";
import { ResetLogLink } from "@/components/reset-log-link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountMenu, LoginActions } from "@/features/accounts/account-actions";
import { GeminiWindows, HoldList, NoSessionLimitRow, OverageBlock, RefreshButton, StatusBadge, WindowRow } from "@/features/accounts/limit-parts";
import type { Account, SectionState } from "@/features/accounts/model";
import { accountPath } from "@/features/accounts/paths";
import { useAccountRefresh } from "@/features/accounts/refresh-context";
import { ManualResetBlock } from "@/features/accounts/reset-credits";
import { creditsNote } from "@/lib/credits-note";
import { relTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ToolLimitResult, ToolName } from "@/types/api";

/** The loading state of each part of a card. A slow read holds only its own part. */
export interface AccountSections {
  login: SectionState;
  limits: SectionState;
}

/** Minimum heights of the two body parts: the skeleton and the loaded card use the same frame, so a read arriving moves nothing. */
const LOGIN_MIN = "min-h-[9.5rem]";
const LIMITS_MIN = "min-h-[8rem]";

const TONE_VARIANT = { ok: "success", warning: "warning", destructive: "destructive", muted: "secondary" } as const;

/** One label and value of the login part. The label is always visible. */
function Cell({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div data-slot="login-cell" className={cn("min-w-0 space-y-0.5", className)}>
      <span className="block text-caption font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
      <div className="min-w-0 space-y-1 text-meta">{children}</div>
    </div>
  );
}

function SubValue({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <span className="text-caption text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

const DASH = <span className="text-muted-foreground">-</span>;

/** Login state, expiry, renewal and the login actions of one account. */
function LoginSection({ account, state }: { account: Account; state: SectionState }) {
  if (state === "loading") return <LoginSkeleton />;
  const row = account.auth;
  if (state === "error" && !row) {
    return <p data-slot="login-section" className={cn("text-meta text-muted-foreground", LOGIN_MIN)}>The login state could not be loaded.</p>;
  }
  return (
    <div data-slot="login-section" className={cn("space-y-3", LOGIN_MIN)}>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Cell label="Auth state">
          <AuthStateBadge state={account.state} />
          <SubValue label="Kind">
            {row?.kind ? <Badge variant="outline" className="font-mono text-caption">{row.kind}</Badge> : DASH}
          </SubValue>
        </Cell>
        <Cell label="Expires">
          <span title={row?.entry?.expiresAt ? new Date(row.entry.expiresAt).toLocaleString() : undefined}>{row?.expires ?? "-"}</span>
        </Cell>
        <Cell label="Last renewal">{row?.lastRenewal ?? "-"}</Cell>
        <Cell label="Next renewal">{row?.nextRenewal ?? "-"}</Cell>
        <Cell label="Renewal status" className="col-span-2">
          {row?.status ? (
            <Badge variant={TONE_VARIANT[row.status.tone]} title={row.status.label} className="max-w-full shrink whitespace-normal break-words text-left">
              {row.status.label}
            </Badge>
          ) : DASH}
          <SubValue label="Renewed by">
            <span className="text-muted-foreground" title={row?.renewedBy}>{row?.renewedBy ?? "-"}</span>
          </SubValue>
        </Cell>
        <Cell label="Detail and last error" className="col-span-2">
          {row?.error ? <span className="block break-words text-destructive" title={row.error}>{row.error}</span> : row?.detail ? null : DASH}
          {row?.detail ? <span className="mt-0.5 block break-words text-muted-foreground">{row.detail}</span> : null}
        </Cell>
      </div>
      <LoginActions account={account} />
    </div>
  );
}

function LoginSkeleton() {
  return (
    <div data-slot="login-section" aria-busy="true" className={cn("space-y-3", LOGIN_MIN)}>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-1">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-5 w-24" />
          </div>
        ))}
        <div className="col-span-2 space-y-1">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-5 w-40" />
        </div>
      </div>
    </div>
  );
}

/** The body of one limits row: windows, notes, overage, credits, holds and reset credits. */
function LimitBlock({ result }: { result: ToolLimitResult }) {
  const unavailable = result.status === "unavailable" || result.status === "pending";
  const gemini = result.toolName === "gemini";
  return (
    <div className="space-y-4" data-slot="limit-block">
      {gemini && !result.identity.swapPool ? (
        <GeminiWindows windows={unavailable ? [] : result.windows} />
      ) : !unavailable && result.windows.length > 0 ? (
        <div className="space-y-4">
          {result.noSessionLimit && !result.windows.some((w) => w.category === "session") ? <NoSessionLimitRow /> : null}
          {result.windows.map((w) => (
            <WindowRow key={w.label} window={w} />
          ))}
        </div>
      ) : null}
      {unavailable ? (
        <p className="text-sm text-muted-foreground">{result.error ?? "Quota information is not available for this identity."}</p>
      ) : null}
      {result.status === "cached" && result.error ? <p className="text-sm text-muted-foreground">{result.error}</p> : null}
      {result.note && !unavailable ? (
        <p data-slot="limits-note" className="text-sm text-amber-600 dark:text-amber-400">{result.note}</p>
      ) : null}
      {!gemini && result.windows.length === 0 && !unavailable ? (
        <p className="text-sm text-muted-foreground">This tool reported no quota windows.</p>
      ) : null}
      {result.overage ? <OverageBlock overage={result.overage} /> : null}
      {result.toolName === "codex" && !unavailable && result.extraUsage ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{creditsNote(result.extraUsage)}</span>
        </div>
      ) : null}
      {gemini && !unavailable && result.extraUsage ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground" data-slot="gemini-credits">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{result.extraUsage.label}</span>
        </div>
      ) : null}
      {result.holds?.length ? <HoldList holds={result.holds} /> : null}
      {result.manualReset ? <ManualResetBlock reset={result.manualReset} result={result} /> : null}
    </div>
  );
}

/** Limit windows with bars and reset countdown, reset credits and the last automatic reset of one account. */
function LimitsSection({ account, state }: { account: Account; state: SectionState }) {
  if (state === "loading") return <LimitsSkeleton />;
  const rows = account.limits;
  return (
    <div data-slot="limits-section" className={cn("space-y-4", LIMITS_MIN)}>
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {state === "error" ? "Limits could not be loaded." : "No limit data. Quotas appear once the server can fetch them."}
        </p>
      ) : (
        rows.map((row, index) => (
          <div key={`${row.provider}/${index}`} className="space-y-3">
            {rows.length > 1 ? <p className="text-caption font-medium uppercase tracking-wide text-muted-foreground">{row.provider}</p> : null}
            <LimitBlock result={row} />
          </div>
        ))
      )}
      {account.autoResetSupported && !account.leftOut ? (
        <>
          <Separator />
          <AutoResetMemberClaim claim={account.claim} />
        </>
      ) : null}
    </div>
  );
}

function LimitsSkeleton() {
  return (
    <div data-slot="limits-section" aria-busy="true" className={cn("space-y-4", LIMITS_MIN)}>
      {[0, 1].map((i) => (
        <div key={i} className="space-y-1.5">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-2 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ))}
    </div>
  );
}

/** The colour marker: a picker for a registry account, a plain dot for the others. */
function ColourDot({ account }: { account: Account }) {
  if (account.identity && account.wrapped && !account.readOnly) {
    return (
      <IdentityColourPicker tool={account.provider as ToolName} identity={account.identity}>
        <button
          type="button"
          aria-label={`Change colour of ${account.name}`}
          title={`Session colour: ${account.identity.colour ?? "auto"} (effective ${account.colour}). Click to change.`}
          className="flex size-5 shrink-0 items-center justify-center rounded-full border border-border transition-transform hover:scale-110"
          style={{ backgroundColor: account.colour }}
        />
      </IdentityColourPicker>
    );
  }
  return (
    <span
      aria-label={`Colour of ${account.name}`}
      title={`Session colour: auto (effective ${account.colour})`}
      className="size-5 shrink-0 rounded-full border border-border"
      style={{ backgroundColor: account.colour }}
    />
  );
}

/**
 * One account for every view: name and colour, provider, login state, limit windows, reset credits and the actions.
 * `embedded` drops the card frame and the name, for a row inside an identity group.
 * `search` keeps the filters of the page on the link to the detail.
 */
export function AccountCard({ account, sections, search, embedded = false, nameLink = true }: {
  account: Account;
  sections: AccountSections;
  search?: string;
  embedded?: boolean;
  nameLink?: boolean;
}) {
  const refresh = useAccountRefresh();
  const result = account.primaryLimit;
  const supported = account.autoResetSupported;
  const frame = (children: React.ReactNode) => embedded ? (
    <div data-key={account.key} data-slot="account-row" className={cn("space-y-4 py-4 first:pt-0 last:pb-0", account.leftOut && "opacity-70")}>{children}</div>
  ) : (
    <Card data-key={account.key} className={cn("gap-4", account.leftOut && "opacity-70")}>{children}</Card>
  );
  return frame(<>
      <CardHeader className={cn("space-y-0", embedded && "px-0")}>
        {/* A plan badge that leaves less than 4rem for the name goes onto a second line, under the name. */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 grow flex-wrap items-center gap-2">
            <div className="flex min-w-0 grow items-center gap-2">
              {embedded ? null : <ColourDot account={account} />}
              {embedded ? (
                <ToolBadge tool={account.provider} />
              ) : (
                <>
                  {nameLink ? (
                    <Link
                      to={{ pathname: accountPath(account.provider, account.name), search }}
                      className={cn("min-w-16 grow font-medium underline-offset-4 hover:underline", supported ? "w-0 break-words" : "w-0 truncate")}
                      title={account.name}
                    >
                      {account.name}
                    </Link>
                  ) : (
                    <span className="w-0 min-w-16 grow break-words font-medium" title={account.name}>{account.name}</span>
                  )}
                  <ToolBadge tool={account.provider} />
                </>
              )}
            </div>
            {result?.plan ? (
              <Badge variant="secondary" title="Account plan">{result.plan}</Badge>
            ) : null}
            {result ? <StatusBadge status={result.status} /> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ResetLogLink identity={account.name} />
            <RefreshButton
              label={`Refresh ${account.name}`}
              busy={refresh.isRefreshing(account.provider, account.name)}
              onClick={() => refresh.run([{ tool: account.provider, identity: account.name }])}
            />
            <AccountMenu account={account} />
          </div>
        </div>
        <div className="mt-1 flex min-h-5 flex-wrap items-center gap-1.5">
          {account.exclusion ? <Badge variant="muted" title={account.exclusion.title}>{account.exclusion.label}</Badge> : null}
          {account.pools.length > 0 ? (
            <Badge variant="secondary" title={`Member of ${account.pools.join(", ")}`}>Pool member</Badge>
          ) : null}
          {embedded && account.label !== account.name ? <span className="text-caption text-muted-foreground">{account.label}</span> : null}
        </div>
        {account.accountInfo ? <div className="mt-1"><AccountLine account={account.accountInfo} /></div> : null}
        <CardDescription className="mt-1 text-meta">
          {result?.capturedAt ? `Captured ${relTime(result.capturedAt)}` : sections.limits === "loading" ? "Reading limits" : "No capture timestamp"}
        </CardDescription>
      </CardHeader>
      <CardContent className={cn("space-y-4", embedded && "px-0")}>
        <LoginSection account={account} state={sections.login} />
        <Separator />
        <LimitsSection account={account} state={sections.limits} />
      </CardContent>
  </>);
}

/** The loading frame of a card: the same header, login part and limits part, at the same sizes. */
function AccountCardSkeleton() {
  return (
    <Card data-slot="card" aria-busy="true" className="gap-4">
      <CardHeader className="space-y-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 grow items-center gap-2">
            <Skeleton className="size-5 rounded-full" />
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-6 w-16" />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Skeleton className="size-7" />
            <Skeleton className="size-7" />
            <Skeleton className="size-7" />
          </div>
        </div>
        <div className="mt-1 min-h-5" />
        <Skeleton className="mt-1 h-4 w-40" />
      </CardHeader>
      <CardContent className="space-y-4">
        <LoginSkeleton />
        <Separator />
        <LimitsSkeleton />
      </CardContent>
    </Card>
  );
}
AccountCard.Skeleton = AccountCardSkeleton;
