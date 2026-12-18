import { CreditCard } from "lucide-react";
import type * as React from "react";
import { Link } from "react-router-dom";

import { AccountLine, AccountWarnings } from "@/components/account-line";
import { AutoResetMemberClaim } from "@/components/auto-reset-control";
import { AuthStateBadge, ToolBadge } from "@/components/badges";
import { IdentityColourPicker } from "@/components/identity-colour-picker";
import { ResetLogLink } from "@/components/reset-log-link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountMenu, LoginActions } from "@/features/accounts/account-actions";
import { CompactWindow, GeminiUltraAllowance, GeminiWindows, HoldList, LedgerBlock, NoSessionLimitRow, OverageBlock, QuotaUnknownRow, RefreshButton, StatusBadge, WindowRow } from "@/features/accounts/limit-parts";
import type { Account, SectionState } from "@/features/accounts/model";
import { accountPath } from "@/features/accounts/paths";
import { useAccountRefresh } from "@/features/accounts/refresh-context";
import { ResetCreditsDetail } from "@/features/accounts/reset-credits";
import { visibleResetLines } from "@/features/accounts/reset-lines";
import { supportsFix } from "@/lib/api";
import { creditsNote, geminiCreditsLabel, visibleOverage } from "@/lib/credits-note";
import { relTime } from "@/lib/format";
import { rememberedHeight, useRememberHeight } from "@/lib/remembered-height";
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
/** Only the compact skeleton reserves room (two bars). The loaded card is as tall as its content, so a card with few rows has no empty area. */
const COMPACT_SKELETON_DEFAULT_PX = 64;

/** The places a compact card is drawn: the pool box of the Provider view, a direct card, a row of the Identity view and the pool page. */
export type CardPlace = "pool-group" | "direct" | "identity" | "pool-detail";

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
        {(row?.missingScopes.length ?? 0) > 0 || row?.needsReauthReason || (row?.grantedScopes.length ?? 0) > 0 ? (
          <Cell label="Permissions" className="col-span-2">
            {(row?.missingScopes.length ?? 0) > 0 || row?.needsReauthReason ? (
              <div className="min-w-0 space-y-1">
                <Badge
                  variant="warning"
                  data-slot="missing-scopes-badge"
                  className="max-w-full shrink whitespace-normal break-words text-left"
                >
                  {(row?.missingScopes.length ?? 0) > 0
                    ? `Missing permissions: ${row!.missingScopes.join(", ")}`
                    : "Reauthentication needed"}
                </Badge>
                {row?.needsReauthReason ? (
                  <span data-slot="reauth-reason" className="block min-w-0 break-words text-xs text-amber-600 dark:text-amber-400">
                    {row.needsReauthReason}
                  </span>
                ) : null}
              </div>
            ) : null}
            {(row?.grantedScopes.length ?? 0) > 0 ? (
              <span className="block min-w-0 break-words font-mono text-caption text-muted-foreground">
                Granted: {row!.grantedScopes.join(", ")}
              </span>
            ) : null}
          </Cell>
        ) : null}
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

/** The body of one limits row: windows, notes, overage, credits and holds. Reset credits are per account: see `ResetCreditsDetail`. */
function LimitBlock({ result }: { result: ToolLimitResult }) {
  const unavailable = result.status === "unavailable" || result.status === "pending";
  const gemini = result.toolName === "gemini";
  return (
    <div className="space-y-4" data-slot="limit-block">
      {result.geminiUltra ? (
        <GeminiUltraAllowance usage={result.geminiUltra} />
      ) : result.quotaUnknown ? (
        <QuotaUnknownRow reason={result.error} />
      ) : gemini && !result.identity.swapPool ? (
        <GeminiWindows windows={unavailable ? [] : result.windows} />
      ) : !unavailable && result.windows.length > 0 ? (
        <div className="space-y-4">
          {result.noSessionLimit && !result.windows.some((w) => w.category === "session") ? <NoSessionLimitRow /> : null}
          {result.windows.map((w) => (
            <WindowRow key={w.label} window={w} />
          ))}
        </div>
      ) : null}
      {unavailable && !result.quotaUnknown ? (
        <p className="text-sm text-muted-foreground">{result.error ?? "Quota information is not available for this identity."}</p>
      ) : null}
      {result.status === "cached" && result.error ? <p className="text-sm text-muted-foreground">{result.error}</p> : null}
      {result.note && !unavailable ? (
        <p data-slot="limits-note" className="text-sm text-amber-600 dark:text-amber-400">{result.note}</p>
      ) : null}
      {!gemini && result.windows.length === 0 && !unavailable ? (
        <p className="text-sm text-muted-foreground">This tool reported no quota windows.</p>
      ) : null}
      {visibleOverage(result.overage) ? <OverageBlock overage={result.overage!} /> : null}
      {result.toolName === "codex" && !unavailable && creditsNote(result.extraUsage) ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{creditsNote(result.extraUsage)}</span>
        </div>
      ) : null}
      {gemini && !unavailable && geminiCreditsLabel(result.extraUsage) ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground" data-slot="gemini-credits">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{geminiCreditsLabel(result.extraUsage)}</span>
        </div>
      ) : null}
      {result.holds?.length ? <HoldList holds={result.holds} /> : null}
      {result.ledger ? <LedgerBlock ledger={result.ledger} /> : null}
    </div>
  );
}

/** Limit windows with bars and reset countdown, reset credits and the last automatic reset of one account. */
function LimitsSection({ account, state }: { account: Account; state: SectionState }) {
  if (state === "loading") return <LimitsSkeleton />;
  const rows = account.limits;
  const resetLines = visibleResetLines(account);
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
      {resetLines.credits.length > 0 ? (
        <>
          <Separator />
          <ResetCreditsDetail account={account} />
        </>
      ) : null}
      {resetLines.lastClaim ? (
        <>
          <Separator />
          <AutoResetMemberClaim claim={resetLines.lastClaim} />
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

/** Active alerts and extra usage on one limit row of a compact card. Renders nothing when none are present. */
function CompactRowExtras({ result }: { result: ToolLimitResult }) {
  const unavailable = result.status === "unavailable" || result.status === "pending";
  const cachedError = result.status === "cached" && result.error ? result.error : null;
  const note = result.note && !unavailable ? result.note : null;
  const codexExtra = result.toolName === "codex" && !unavailable && creditsNote(result.extraUsage) ? result.extraUsage : null;
  const geminiExtra = result.toolName === "gemini" && !unavailable && geminiCreditsLabel(result.extraUsage) ? result.extraUsage : null;
  const overage = visibleOverage(result.overage) ?? null;
  const holds = result.holds?.length ? result.holds : null;
  const ledger = result.ledger ?? null;
  const quotaUnknown = result.quotaUnknown === true && result.windows.length === 0;
  if (!cachedError && !note && !overage && !codexExtra && !geminiExtra && !holds && !ledger && !quotaUnknown && !result.geminiUltra) return null;
  return (
    <>
      {result.geminiUltra ? <GeminiUltraAllowance usage={result.geminiUltra} /> : null}
      {quotaUnknown ? <QuotaUnknownRow reason={result.error} /> : null}
      {cachedError ? <p className="text-xs text-muted-foreground">{cachedError}</p> : null}
      {note ? <p data-slot="limits-note" className="text-xs text-amber-600 dark:text-amber-400">{note}</p> : null}
      {overage ? <OverageBlock overage={overage} /> : null}
      {codexExtra ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{creditsNote(codexExtra)}</span>
        </div>
      ) : null}
      {geminiExtra ? (
        <div className="flex items-start gap-2 text-xs text-muted-foreground" data-slot="gemini-credits">
          <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{geminiExtra.label}</span>
        </div>
      ) : null}
      {holds ? <HoldList holds={holds} /> : null}
      {ledger ? <LedgerBlock ledger={ledger} /> : null}
    </>
  );
}

/** The limit windows of a compact card: one bar each, plus active notes, overage, holds, reset credits and last claim when present. */
function CompactLimits({ account, state, place }: { account: Account; state: SectionState; place: CardPlace }) {
  const key = `limits:${place}:${account.key}`;
  // Remember any normal ready state (including zero-window accounts such as Bedrock without a budget), never error or transient unavailable/pending rows.
  const settled = state === "ready" && account.limits.every((r) => (r.status !== "unavailable" && r.status !== "pending") || r.quotaUnknown === true);
  const remember = useRememberHeight(key, settled);
  if (state === "loading") return <CompactSkeleton name={key} />;
  const lines = visibleResetLines(account);
  const windows = account.limits.flatMap((row) => {
    if (row.geminiUltra || row.status === "unavailable" || row.status === "pending") return [];
    if (row.toolName === "gemini" && !row.identity.swapPool) {
      return row.windows.filter((w) => w.usedPercent >= 0 && w.usedPercent <= 100 && (w.category === "session" || w.category === "week") && (w.model === "Gemini" || w.model === undefined));
    }
    return row.windows;
  });
  const noSession = account.limits.some((r) => r.noSessionLimit && !r.windows.some((w) => w.category === "session"));
  const unavailable = account.limits.find((r) => r.status === "unavailable" || r.status === "pending");
  return (
    <div data-slot="limits-section" className="space-y-2" ref={remember}>
      {windows.length > 0 ? (
        <div className="space-y-2">
          {noSession ? <p data-slot="no-session-limit" className="text-caption text-muted-foreground">No session limit on this plan</p> : null}
          {windows.map((w, i) => <CompactWindow key={`${w.label}/${i}`} window={w} />)}
        </div>
      ) : account.limits.length === 0 ? (
        <p className="text-meta text-muted-foreground">{state === "error" ? "Limits could not be loaded." : "No limit data."}</p>
      ) : (
        // A quota-unknown row draws its own line in CompactRowExtras, so it shows beside bars of other rows too.
        unavailable?.quotaUnknown || (!unavailable && account.limits.some((r) => r.geminiUltra)) ? null : <p className="text-meta text-muted-foreground">{unavailable?.error ?? "No quota windows reported."}</p>
      )}
      {account.limits.map((row, index) => <CompactRowExtras key={`${row.provider}/${index}`} result={row} />)}
      {lines.credits.length > 0 ? (
        <>
          <Separator />
          <ResetCreditsDetail account={account} />
        </>
      ) : null}
      {lines.lastClaim ? (
        <>
          <Separator />
          <AutoResetMemberClaim claim={lines.lastClaim} />
        </>
      ) : null}
    </div>
  );
}

/**
 * The frame of the limit bars. Each window has the lines of `CompactWindow` (its label line takes its height from the same text size),
 * and the whole has the height of the last visit's loaded bars, else two windows.
 */
function CompactSkeleton({ name }: { name?: string }) {
  const height = name ? rememberedHeight(name, COMPACT_SKELETON_DEFAULT_PX) : COMPACT_SKELETON_DEFAULT_PX;
  const singleLine = height < 40;
  return (
    <div data-slot="limits-section" aria-busy="true" className="space-y-2 overflow-hidden" style={{ height }}>
      {singleLine ? (
        <Skeleton className="h-4 w-32" />
      ) : (
        [0, 1].map((i) => (
          <div key={i} className="space-y-1">
            <div className="flex items-center gap-3 text-meta">
              <span aria-hidden className="invisible w-0">0</span>
              <Skeleton className="h-3.5 w-24" />
              <Skeleton className="ml-auto h-3.5 w-16" />
            </div>
            <Skeleton className="h-1.5 w-full" />
          </div>
        ))
      )}
    </div>
  );
}

/**
 * One account for every view: name and colour, provider, login state, limit windows, reset credits and the actions.
 * `variant="compact"` (the list views) shows the name, colour, provider, login state, one bar per window, the reset
 * credits detail when the account has credits, and the primary action with the menu. `variant="full"` (the detail)
 * adds auth and renewal, notes, overage, holds and the last claim.
 * `embedded` drops the card frame and the name, for a row inside an identity group.
 * `search` keeps the filters of the page on the link to the detail.
 */
export function AccountCard({ account, sections, search, embedded = false, nameLink = true, variant = "compact", place: where = "direct" }: {
  account: Account;
  sections: AccountSections;
  search?: string;
  embedded?: boolean;
  nameLink?: boolean;
  variant?: "compact" | "full";
  /** Where the card is drawn. Each place has its own width and so its own stored limit height. */
  place?: CardPlace;
}) {
  const refresh = useAccountRefresh();
  const place: CardPlace = embedded ? "identity" : where;
  const compact = variant === "compact";
  const result = account.primaryLimit;
  const authEntry = account.auth?.entry ?? null;
  const missingScopes = account.auth?.missingScopes ?? [];
  const needsReauthReason = account.auth?.needsReauthReason ?? null;
  const hasMissingScopes = missingScopes.length > 0 || needsReauthReason !== null;
  const hasApiKeyAction = authEntry !== null && (supportsFix(authEntry, "subq-key") || supportsFix(authEntry, "zai-key") || supportsFix(authEntry, "bedrock-key"));
  const hasAccountWarning = Boolean(account.accountInfo?.mismatch || (account.accountInfo?.sharedWith?.length ?? 0) > 0);
  // On narrow viewports (360/390 px), late badges (Cached/Unavailable) or login actions (Set API key / Log in) can wrap the header row.
  // Remember the settled header height per place and width so repeat visits hold the header height while auth and limits load.
  const headerKey = `card-header:${place}:${account.key}`;
  const headerSettled = compact && sections.login === "ready" && sections.limits === "ready" && !account.auth?.error;
  const rememberHeader = useRememberHeight(headerKey, headerSettled);
  const headerMinHeight = compact && (sections.login === "loading" || sections.limits === "loading") ? rememberedHeight(headerKey, 0) : 0;
  const frame = (children: React.ReactNode) => embedded ? (
    <div data-key={account.key} data-slot="account-row" className={cn(compact ? "space-y-3 py-3 first:pt-0 last:pb-0" : "space-y-4 py-4 first:pt-0 last:pb-0", account.leftOut && "opacity-70")}>{children}</div>
  ) : (
    <Card data-key={account.key} data-variant={variant} className={cn(compact ? "gap-3 py-4" : "gap-4", account.leftOut && "opacity-70")}>{children}</Card>
  );
  return frame(<>
      <CardHeader
        ref={compact ? rememberHeader : undefined}
        style={headerMinHeight > 0 ? { minHeight: headerMinHeight } : undefined}
        className={cn("space-y-0", embedded && "px-0")}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 grow items-center gap-2">
            {embedded ? null : <ColourDot account={account} />}
            {embedded ? (
              <ToolBadge tool={account.provider} />
            ) : nameLink ? (
              <Link
                to={{ pathname: accountPath(account.provider, account.name), search }}
                className="min-w-0 grow truncate font-medium underline-offset-4 hover:underline"
                title={account.name}
              >
                {account.name}
              </Link>
            ) : (
              <span className="min-w-0 grow truncate font-medium" title={account.name}>{account.name}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {account.provider === "claude" || account.provider === "codex" ? <ResetLogLink identity={account.name} /> : null}
            <RefreshButton
              label={`Refresh ${account.name}`}
              busy={refresh.isRefreshing(account.provider, account.name)}
              onClick={() => refresh.run([{ tool: account.provider, identity: account.name }])}
            />
            <AccountMenu account={account} />
          </div>
        </div>
        {/* The badges wrap under the name, so a long plan text never shares a line with the buttons. */}
        <div className="mt-1.5 flex min-h-6 flex-wrap items-center gap-1.5">
          {embedded ? null : <ToolBadge tool={account.provider} />}
          {account.provider === "gemini" && account.auth?.entry?.route ? (
            <Badge variant="outline" title="Gemini authentication route">
              {account.auth.entry.route === "google-ai-plan" ? "Google AI Ultra" : "Antigravity"}
            </Badge>
          ) : null}
          {compact ? (
            <>
              {sections.login === "loading" ? <Skeleton className="h-5 w-20" /> : <AuthStateBadge state={account.state} />}
              {sections.login !== "loading" && hasMissingScopes ? (
                <Badge
                  variant="warning"
                  data-slot="missing-scopes-badge"
                  title={needsReauthReason ?? undefined}
                  className="max-w-full shrink whitespace-normal break-words text-left"
                >
                  {missingScopes.length > 0 ? `Missing permissions: ${missingScopes.join(", ")}` : "Reauthentication needed"}
                </Badge>
              ) : null}
              {/* A live reading is the normal state and needs no badge. A cached or missing one tells the reader why a bar may be old. */}
              {result && result.status !== "live" ? <StatusBadge status={result.status} quotaUnknown={result.quotaUnknown === true} /> : null}
            </>
          ) : (
            <>
              {result?.plan ? <Badge variant="secondary" title="Account plan">{result.plan}</Badge> : null}
              {result ? <StatusBadge status={result.status} quotaUnknown={result.quotaUnknown === true} /> : null}
            </>
          )}
          {account.exclusion ? <Badge variant="muted" title={account.exclusion.title}>{account.exclusion.label}</Badge> : null}
          {account.pools.length > 0 ? (
            <Badge variant="secondary" title={`Member of ${account.pools.join(", ")}`}>Pool member</Badge>
          ) : null}
          {embedded && account.label !== account.name ? <span className="min-w-0 break-all text-caption text-muted-foreground">{account.label}</span> : null}
          {compact && (account.attention || hasApiKeyAction) && sections.login !== "loading" ? (
            <div className="ml-auto"><LoginActions account={account} align="end" /></div>
          ) : null}
        </div>
        {compact ? (
          <>
            {hasAccountWarning ? <div className="mt-1 space-y-0.5 text-xs"><AccountWarnings account={account.accountInfo} /></div> : null}
            {account.auth?.error ? (
              <p data-slot="auth-error" className="mt-1 break-words text-xs text-destructive" title={account.auth.error}>{account.auth.error}</p>
            ) : null}
            {needsReauthReason ? (
              <p data-slot="reauth-reason" className="mt-1 min-w-0 break-words text-xs text-amber-600 dark:text-amber-400">{needsReauthReason}</p>
            ) : null}
          </>
        ) : (
          <>
            {account.accountInfo ? <div className="mt-1"><AccountLine account={account.accountInfo} /></div> : null}
            <CardDescription className="mt-1 text-meta">
              {result?.capturedAt ? `Captured ${relTime(result.capturedAt)}` : sections.limits === "loading" ? "Reading limits" : "No capture timestamp"}
            </CardDescription>
          </>
        )}
      </CardHeader>
      <CardContent className={cn(compact ? "space-y-3" : "space-y-4", embedded && "px-0")}>
        {compact ? (
          <CompactLimits account={account} state={sections.limits} place={place} />
        ) : (
          <>
            <LoginSection account={account} state={sections.login} />
            <Separator />
            <LimitsSection account={account} state={sections.limits} />
          </>
        )}
      </CardContent>
  </>);
}

/** The loading frame of a compact card: the same header, badge row and bars, at the same sizes. */
function AccountCardSkeleton({ variant = "compact" }: { variant?: "compact" | "full" }) {
  const compact = variant === "compact";
  return (
    <Card data-slot="card" aria-busy="true" className={compact ? "gap-3 py-4" : "gap-4"}>
      <CardHeader className="space-y-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 grow items-center gap-2">
            <Skeleton className="size-5 rounded-full" />
            <Skeleton className="h-5 w-32" />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Skeleton className="size-7" />
            <Skeleton className="size-7" />
            <Skeleton className="size-7" />
          </div>
        </div>
        <div className="mt-1.5 min-h-6" />
        {compact ? null : <Skeleton className="mt-1 h-4 w-40" />}
      </CardHeader>
      <CardContent className={compact ? "space-y-3" : "space-y-4"}>
        {compact ? <CompactSkeleton /> : (
          <>
            <LoginSkeleton />
            <Separator />
            <LimitsSkeleton />
          </>
        )}
      </CardContent>
    </Card>
  );
}
AccountCard.Skeleton = AccountCardSkeleton;
