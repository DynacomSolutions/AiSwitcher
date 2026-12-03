import { Link } from "react-router-dom";

import { AccountWarnings } from "@/components/account-line";
import { AutoResetControl } from "@/components/auto-reset-control";
import { ResetCountdown } from "@/components/reset-countdown";
import { ResetLogLink } from "@/components/reset-log-link";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { rememberedHeight, useRememberHeight } from "@/lib/remembered-height";
import { Skeleton } from "@/components/ui/skeleton";
import { accountPath, poolPath } from "@/features/accounts/paths";
import type { PoolModel, SectionState } from "@/features/accounts/model";
import { hasResetLog, poolMemberExtraNote } from "@/lib/credits-note";
import { clampPercent, formatMoney, formatTokens } from "@/lib/format";
import { partialLabel, sessionLimitNote, type MemberPeriod, type PeriodTotal } from "@/lib/pool-usage";
import { formatResetTimes } from "@/lib/reset-time";

function tone(percent: number): string | undefined {
  if (percent >= 90) return "bg-red-500";
  if (percent >= 70) return "bg-amber-500";
  return undefined;
}

function TotalBlock({ title, total }: { title: string; total: PeriodTotal }) {
  const partial = partialLabel(total);
  return (
    <div className="space-y-1">
      <div className="text-caption uppercase tracking-wide text-muted-foreground">{title}</div>
      <div className="text-lg font-semibold tabular-nums">{formatTokens(total.tokens)} tokens</div>
      <div className="text-meta tabular-nums text-muted-foreground">
        {total.unpricedRequests > 0 ? "at least " : "about "}
        {formatMoney(total.costUsd)}
      </div>
      <div className="text-caption text-muted-foreground">
        native {formatTokens(total.nativeTokens)}{total.gatewayCoveredByNative > 0 ? ` (includes ${formatTokens(total.gatewayCoveredByNative)} via agent gateway)` : ""}, gateway {formatTokens(total.gatewayTokens)}
      </div>
      {partial ? (
        <div className="space-y-0.5">
          <Badge variant="warning" className="max-w-full whitespace-normal">{partial}</Badge>
          {total.missing.map((m) => (
            <div key={m.member} className="text-caption text-amber-600 dark:text-amber-400">
              {m.member}: {m.reason}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The frame of a pooled figure while the usage read is pending: the same four lines as `TotalBlock`, so the figures arrive in place. */
function TotalBlockSkeleton() {
  return (
    <div className="space-y-1" aria-hidden>
      <Skeleton className="h-4 w-16" />
      <Skeleton className="h-7 w-32" />
      <Skeleton className="h-5 w-20" />
      <Skeleton className="h-4 w-44 max-w-full" />
    </div>
  );
}

/** The usage grid height of a pool with no partial warning: caption, figure, cost and source line of `TotalBlock`, with their gaps. */
const USAGE_GRID_DEFAULT_PX = 90;
/** The pooled limit windows of a typical pool: a caption and two windows. */
const POOL_SUMMARY_DEFAULT_PX = USAGE_GRID_DEFAULT_PX + 16 + 96;

function memberTokens(p: MemberPeriod): string {
  if ("missing" in p.native || "missing" in p.gateway) {
    const known = ("missing" in p.native ? 0 : p.native.tokens) + ("missing" in p.gateway ? 0 : p.gateway.tokens);
    return `${formatTokens(known)}+`;
  }
  return formatTokens(p.native.tokens + p.gateway.tokens);
}

/**
 * Where a pool block is drawn. Each place has its own width, so its own text wraps and its own height: the stored heights never share a key.
 * `group` is the pool box of the Provider view, `card` the card of the Pools view and `detail` the pool page.
 */
export type PoolPlace = "group" | "card" | "detail";

/** The control for a pool of a provider with a reset API, or nothing for a provider without one (no reset line for a type the provider lacks). */
export function PoolAutoReset({ pool, place, pending = false }: { pool: PoolModel; place: PoolPlace; pending?: boolean }) {
  const view = pool.autoResetView;
  const key = `auto-reset:${place}:${pool.key}`;
  const remember = useRememberHeight(key, !pending && Boolean(view?.supported && pool.autoReset));
  if (pending && !view) {
    // The setting has not answered. A visit that saw the control before holds its height, so the answer moves nothing below it.
    const px = rememberedHeight(key, 0);
    return px > 0 ? <div data-slot="auto-reset-pending" aria-hidden style={{ height: px }} /> : null;
  }
  if (!view) return null;
  if (!view.supported) return null;
  return pool.autoReset ? <div ref={remember}><AutoResetControl provider={view.provider} setting={pool.autoReset} /></div> : null;
}

/** The title row of a pool: a link to its detail, the provider, the member count and the active member. */
export function PoolTitle({ pool, search, link = true }: { pool: PoolModel; search?: string; link?: boolean }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <div className="flex flex-wrap items-center gap-2">
        {link ? (
          <Link className="min-w-0 break-words font-medium underline-offset-4 hover:underline" to={{ pathname: poolPath(pool.provider, pool.name), search }}>{pool.name}</Link>
        ) : <span className="min-w-0 break-words font-medium">{pool.name}</span>}
        <Badge variant="muted">{pool.members.length} members</Badge>
      </div>
      <p className="text-meta text-muted-foreground">{pool.active ? `Active member: ${pool.active}` : "No active member"}</p>
    </div>
  );
}

/** Pooled usage (today, 7 days) and pooled limit windows. Its own loading state: the figures need the usage and limits reads. */
export function PoolSummaryBlock({ pool, state, place }: { pool: PoolModel; state: SectionState; place: PoolPlace }) {
  const summary = pool.summary;
  const summaryKey = `pool-summary:${place}:${pool.key}`;
  const usageKey = `pool-usage:${place}:${pool.key}`;
  // Only the loaded block is kept: the usage figures and the limits have both answered and no error line replaces a part.
  const settled = Boolean(summary) && pool.usageReady && state === "ready";
  const rememberSummary = useRememberHeight(summaryKey, settled);
  const rememberUsage = useRememberHeight(usageKey, settled);
  const usageHeight = rememberedHeight(usageKey, USAGE_GRID_DEFAULT_PX);
  if (!summary) {
    if (state === "error") return <p className="text-meta text-muted-foreground">Pool usage could not be loaded.</p>;
    // The reads have answered and the pool has no usage row (a pool that only the automatic reset setting names).
    if (state === "ready") return <p className="text-meta text-muted-foreground" data-slot="pool-summary-none">No usage figures for this pool.</p>;
    // The frame has the height of the loaded block (the last visit's reading, else a pool with two windows and no partial warning).
    // Both frames clip: whatever height a stored reading or the default gives, the skeleton cannot paint over what is below it.
    return (
      <div className="flex flex-col gap-4 overflow-hidden" aria-busy="true" data-slot="pool-summary-loading" style={{ height: rememberedHeight(summaryKey, POOL_SUMMARY_DEFAULT_PX) }}>
        <div className="grid shrink-0 grid-cols-2 gap-4 overflow-hidden" style={{ height: usageHeight }}>
          <TotalBlockSkeleton />
          <TotalBlockSkeleton />
        </div>
        <Skeleton className="min-h-0 grow" />
      </div>
    );
  }
  const sessionNote = sessionLimitNote(summary);
  return (
    <div className="space-y-4" data-slot="pool-summary" ref={rememberSummary}>
      {pool.usageReady ? (
        <div className="grid grid-cols-2 gap-4" ref={rememberUsage}>
          <TotalBlock title="Today" total={summary.today} />
          <TotalBlock title="Last 7 days" total={summary.week} />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 overflow-hidden" aria-busy="true" data-slot="pool-usage-loading" style={{ height: usageHeight }}>
          <TotalBlockSkeleton />
          <TotalBlockSkeleton />
        </div>
      )}
      {summary.windows.length > 0 || sessionNote ? (
        <div className="space-y-2">
          <div className="text-caption uppercase tracking-wide text-muted-foreground">Pool limit windows (average, worst)</div>
          {sessionNote?.standalone ? (
            <div data-slot="pool-no-session-limit" className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
              <span className="truncate">session (5h)</span>
              <span className="text-xs text-muted-foreground">{sessionNote.text}</span>
            </div>
          ) : null}
          {summary.windows.map((w) => (
            <div key={w.label} className="space-y-1">
              <div className="flex justify-between gap-3 text-sm">
                <span className="truncate">{w.label}</span>
                <span className="shrink-0 tabular-nums">
                  {clampPercent(w.meanPercent).toFixed(0)}% avg, {clampPercent(w.worstPercent).toFixed(0)}% worst
                  {w.reporting < w.total ? ` (${w.reporting} of ${w.total})` : ""}
                </span>
              </div>
              <Progress value={clampPercent(w.meanPercent)} indicatorClassName={tone(w.meanPercent)} />
              {w.category === "session" && sessionNote && !sessionNote.standalone ? (
                <div data-slot="pool-no-session-limit" className="text-xs text-muted-foreground">{sessionNote.text}</div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Compact member rows of the Pools view: 7-day tokens, worst window, its reset and the account. */
export function PoolMemberRows({ pool, state }: { pool: PoolModel; state: SectionState }) {
  const summary = pool.summary;
  if (!summary) {
    return (
      <div className="space-y-1.5" data-slot="pool-members-loading">
        {pool.members.map((m) => (
          <div key={m.key} className="flex items-center justify-between gap-3 text-sm">
            <Link className="min-w-0 truncate underline-offset-4 hover:underline" to={accountPath(m.provider, m.name)} title={m.name}>{m.name}</Link>
            {state === "loading" ? <Skeleton className="h-4 w-24" /> : null}
          </div>
        ))}
      </div>
    );
  }
  const shown = new Set(pool.members.map((m) => m.name));
  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 text-caption uppercase tracking-wide text-muted-foreground">
        <span>Member</span>
        <span>7d tokens</span>
        <span>Worst window</span>
      </div>
      {summary.members.filter((m) => shown.has(m.name)).map((m) => {
        const extraNote = poolMemberExtraNote(pool.provider, m.extraUsage);
        return (
          <div key={m.name} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 text-sm">
            <span className="flex min-w-0 items-center gap-1.5">
              <Link className="truncate underline-offset-4 hover:underline" to={accountPath(pool.provider, m.name)} title={m.name}>
                {m.name}
                {m.name === summary.active ? " (active)" : ""}
                {m.allowed ? "" : " (excluded)"}
              </Link>
              {hasResetLog(pool.provider) ? <ResetLogLink identity={m.name} className="size-6" /> : null}
            </span>
            <span className="tabular-nums">{pool.usageReady ? memberTokens(m.week) : "…"}</span>
            <span className="tabular-nums" title={m.worstLabel ?? m.limitMissing}>
              {m.worstPercent !== undefined ? `${clampPercent(m.worstPercent).toFixed(0)}%` : `n/a: ${m.limitMissing}`}
            </span>
            {m.noSessionLimit ? (
              <div data-slot="member-no-session-limit" className="col-span-3 text-xs text-muted-foreground">No session limit on this plan</div>
            ) : null}
            {m.worstResetsAtMs !== undefined || extraNote ? (
              <div className="col-span-3 space-y-0.5 text-xs text-muted-foreground">
                {m.worstResetsAtMs !== undefined ? (
                  <div>
                    {/* A non-breaking space binds the separator to the times, so a wrapped line never starts with it. */}
                    Resets {formatResetTimes(m.worstResetsAtMs)}
                    {" · "}
                    <ResetCountdown ms={m.worstResetsAtMs} />
                  </div>
                ) : null}
                {extraNote ? <div>{extraNote}</div> : null}
              </div>
            ) : null}
            {m.account ? (
              <div className="col-span-3 space-y-0.5 text-xs">
                <div className="break-all text-muted-foreground">{m.account.email ?? m.account.label ?? m.account.accountId}</div>
                <AccountWarnings account={m.account} />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
