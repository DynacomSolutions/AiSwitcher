import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CreditCard, Info, RefreshCw, RotateCcw } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { ToolBadge } from "@/components/badges";
import { ProviderIcon, ProviderLabel } from "@/components/provider-icon";
import { AutoResetMemberClaim, AutoResetUnsupported } from "@/components/auto-reset-control";
import { PoolUsageCards } from "@/components/pool-usage-cards";
import { ResetLogLink } from "@/components/reset-log-link";
import { ResetPushToggle } from "@/components/reset-push-toggle";
import { ResetCountdown } from "@/components/reset-countdown";
import { GlobalUsageCards } from "@/components/usage-counter";
import { PageTabRedirect, PageTabs, usePageTab, type PageTab } from "@/components/page-tabs";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { autoResetProviderFor, memberClaimFor } from "@/lib/auto-reset";
import { qk, useAutoResetQuery, useLimitsQuery, usePoolsUsageQuery, useRefreshLimits, type LimitsRefreshTarget } from "@/hooks/queries";
import { api } from "@/lib/api";
import { creditsNote } from "@/lib/credits-note";
import { clampPercent, formatMoney, relTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { canSpendCodexReset, creditReadAt, creditsAreLastKnown, spendCreditSentence } from "@/lib/codex-reset";
import { formatResetTimes } from "@/lib/reset-time";
import { AccountWarnings } from "@/components/account-line";
import type { AutoResetLastClaim, LimitFetchStatus, LimitHold, LimitsResponse, LimitWindow, ManualResetInfo, OverageInfo, ResetGrant, ToolLimitResult, UseCodexResetResult, UseResetResult } from "@/types/api";

function StatusBadge({ status }: { status: LimitFetchStatus }) {
  switch (status) {
    case "live":
      return <Badge variant="success">Live</Badge>;
    case "cached":
      return <Badge variant="warning">Cached</Badge>;
    default:
      return <Badge variant="muted">{status === "pending" ? "Pending" : "Unavailable"}</Badge>;
  }
}

function windowTone(percent: number): string | undefined {
  if (percent >= 90) return "bg-red-500";
  if (percent >= 70) return "bg-amber-500";
  return undefined;
}

function WindowRow({ window, showPrecision = false }: { window: LimitWindow; showPrecision?: boolean }) {
  const pct = clampPercent(window.usedPercent);
  const percentLabel = `${pct.toFixed(showPrecision ? 0 : 1)}%`;
  return (
    <div className="space-y-1.5">
      <div className={cn("flex justify-between gap-3 text-sm", showPrecision ? "items-center" : "items-baseline")}>
        <span className="min-w-0 truncate" title={window.label}>
          {window.label}
        </span>
        {showPrecision ? (
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="tabular-nums"
                aria-label={`${window.label}: ${percentLabel} used. Show precise usage`}
              >
                {percentLabel}
                <Info aria-hidden className="size-3.5 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-auto px-3 py-2 text-sm" aria-label={`${window.label} details`}>
              <p className="font-medium">{window.label}</p>
              <p className="tabular-nums text-muted-foreground">{pct.toFixed(2)}% used</p>
            </PopoverContent>
          </Popover>
        ) : (
          <span className="shrink-0 font-medium tabular-nums">{percentLabel}</span>
        )}
      </div>
      <Progress value={pct} aria-label={window.label} indicatorClassName={windowTone(pct)} />
      {/* The times wrap inside the card. The separator stays on the times. The countdown is one piece that wraps alone. */}
      {(window.resetsAt || window.resetsAtMs !== undefined || window.note) && (
        <div
          data-slot="reset-line"
          className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-muted-foreground"
        >
          <span
            data-slot="reset-times"
            className="min-w-0 break-words"
            title={window.resetsAtMs !== undefined ? formatResetTimes(window.resetsAtMs) : undefined}
          >
            {window.resetsAtMs !== undefined ? (
              <>
                {formatResetTimes(window.resetsAtMs)}
                {/* A non-breaking space binds the separator to the times, so a wrapped line never starts with it. */}
                {"\u00a0· "}
                <ResetCountdown ms={window.resetsAtMs} />
              </>
            ) : (window.resetsAt ?? "")}
          </span>
          {window.note ? (
            <span data-slot="window-note" className="ml-auto min-w-0 break-words text-amber-600 dark:text-amber-400">
              {window.note}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

const GEMINI_WINDOWS = [
  { category: "session", label: "Current usage (5 hours)" },
  { category: "week", label: "Weekly limit" },
] as const;

function GeminiWindows({ windows }: { windows: LimitWindow[] }) {
  return (
    <div className="space-y-4">
      {GEMINI_WINDOWS.map(({ category, label }) => {
        const candidates = windows.filter((w) => w.category === category && w.usedPercent >= 0 && w.usedPercent <= 100);
        const window = candidates.find((w) => w.model === "Gemini") ?? candidates.find((w) => w.model === undefined);
        return window ? (
          <WindowRow key={category} window={{ ...window, label }} showPrecision />
        ) : (
          <div key={category} className="flex items-baseline justify-between gap-3 text-sm">
            <span>{label}</span>
            <span className="text-xs text-muted-foreground">Unavailable</span>
          </div>
        );
      })}
    </div>
  );
}

/** The session row of a member whose plan has no 5-hour limit: the label and a plain sentence, no percentage and no bar. */
export function NoSessionLimitRow() {
  return (
    <div data-slot="no-session-limit" className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate">session (5h)</span>
        <span className="shrink-0 text-xs text-muted-foreground">No session limit on this plan</span>
      </div>
    </div>
  );
}

function OverageBlock({ overage }: { overage: OverageInfo }) {
  const amounts =
    overage.spentUsd !== undefined
      ? overage.limitUsd !== undefined
        ? ` (${formatMoney(overage.spentUsd)} of ${formatMoney(overage.limitUsd)})`
        : ` (${formatMoney(overage.spentUsd)} spent)`
      : "";
  return (
    <>
      <Separator />
      <div
        className={
          overage.active
            ? "flex items-start gap-2 text-xs text-amber-600 dark:text-amber-400"
            : "flex items-start gap-2 text-xs text-muted-foreground"
        }
      >
        <CreditCard aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>
          Overage: {overage.label}
          {amounts}
        </span>
      </div>
    </>
  );
}

const GRANT_KIND: Record<ResetGrant["kind"], string> = { full: "Full", fable: "Fable only", other: "Other" };

function ResetCreditsHeading({ count, capturedAt, stale }: { count: number; capturedAt?: string; stale?: boolean }) {
  return (
    <div className="flex items-center gap-2 font-medium">
      <RotateCcw aria-hidden className="size-3.5 shrink-0" />
      Reset credits ({count})
      {capturedAt ? (
        <span className={stale ? "font-normal text-amber-600 dark:text-amber-400" : "font-normal text-muted-foreground"}>
          {stale ? "last seen " : "seen "}{relTime(capturedAt)}
        </span>
      ) : null}
    </div>
  );
}

function ResetKindBadge({ kind }: { kind: ResetGrant["kind"] }) {
  const variant = kind === "full" ? "success" : kind === "fable" ? "warning" : "muted";
  return <Badge variant={variant}>{GRANT_KIND[kind]}</Badge>;
}

function ResetCreditAction({ ariaLabel, onClick }: { ariaLabel?: string; onClick: () => void }) {
  return <Button variant="outline" size="sm" className="h-7 shrink-0 text-xs" aria-label={ariaLabel} onClick={onClick}>Use reset</Button>;
}

function formatCreditExpiry(endsAt: string): string {
  const state = Date.parse(endsAt) > Date.now() ? "expires" : "expired";
  const date = new Date(endsAt).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  return `${state} ${date}`;
}

function grantState(grant: ResetGrant, cooldown: boolean): string {
  if (grant.resetsLeft <= 0) return "used up";
  if (grant.paused) return "paused";
  if (cooldown) return "cooling down";
  return grant.usableNow ? "usable now" : "not usable now";
}

/** Mirrors clearSpentWindows in src/cli/limits/claude-limits.ts: the cleared windows at 0%, by `cleared` kind, else grant kind. */
function clearSpentWindows(windows: LimitWindow[], cleared: string[], grantKind: ResetGrant["kind"] | undefined): LimitWindow[] {
  const kinds = cleared.map((c) => c.toLowerCase());
  const matches = (w: LimitWindow): boolean =>
    kinds.some((k) =>
      k.includes("session") || k.includes("five_hour")
        ? w.category === "session"
        : k === "weekly_all" || k === "seven_day" || k === "weekly"
          ? w.label === "week (all)"
          : k.includes("scoped")
            ? w.model !== undefined
            : w.model !== undefined && k.includes(w.model.toLowerCase()),
    );
  const clears = windows.some(matches)
    ? matches
    : grantKind === "full"
      ? () => true
      : grantKind === "fable"
        ? (w: LimitWindow) => /fable/i.test(w.model ?? w.label)
        : () => false;
  if (!windows.some(clears)) return windows;
  return windows.map((w) => {
    if (!clears(w)) return w;
    const { resetsAt: _r, resetsAtMs: _m, ...rest } = w;
    return { ...rest, usedPercent: 0 };
  });
}

/** The row with the spent grant applied, as the server records it, until the next read arrives. */
function spendGrant(row: ToolLimitResult, spent: UseResetResult): ToolLimitResult {
  if (row.toolName !== "claude" || row.identity.name !== spent.identity) return row;
  const kind = row.manualReset?.grants?.find((g) => g.id === spent.grantId)?.kind;
  row = { ...row, windows: clearSpentWindows(row.windows, spent.cleared, kind) };
  const reset = row.manualReset;
  if (!reset?.grants) return row;
  const grants = reset.grants.map((g) =>
    g.id !== spent.grantId ? g : { ...g, ...(spent.resetsLeft !== undefined ? { resetsLeft: spent.resetsLeft, usableNow: g.usableNow && spent.resetsLeft > 0 } : { usableNow: false }) },
  );
  const availableCount = grants.filter((g) => g.usableNow).reduce((n, g) => n + g.resetsLeft, 0);
  return { ...row, manualReset: { ...reset, grants, availableCount, ...(spent.cooldownUntil ? { cooldownUntil: spent.cooldownUntil } : {}) } };
}

function UseResetDialog({ identity, grant, onClose }: { identity: string; grant: ResetGrant; onClose: () => void }) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => api.useClaudeReset(identity, grant.id),
    onSuccess: (r) => {
      // Show the spent credit now; the refetch then brings the cleared windows from Anthropic.
      qc.setQueryData<LimitsResponse>(qk.limits, (prev) => prev && { ...prev, results: prev.results.map((row) => spendGrant(row, r)) });
      void qc.invalidateQueries({ queryKey: qk.limits });
      const left = r.resetsLeft !== undefined ? `, ${r.resetsLeft} left` : "";
      toast.success(`Reset ${r.result}`, { description: `${identity}: ${grant.label ?? grant.id}${left}${r.cleared.length ? `; cleared ${r.cleared.join(", ")}` : ""}` });
      onClose();
    },
    onError: (error) => toast.error("Reset failed", { description: error.message }),
  });
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Use a reset on {identity}?</AlertDialogTitle>
          <AlertDialogDescription>
            Spends one of {grant.resetsLeft} left on “{grant.label ?? grant.id}” ({GRANT_KIND[grant.kind]}). Anthropic clears the matching usage
            limits now; a spent reset cannot be given back.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={mutation.isPending}
            onClick={(e) => {
              e.preventDefault();
              mutation.mutate();
            }}
          >
            {mutation.isPending ? "Resetting..." : "Use reset"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function UseCodexResetDialog({ identity, availableCount, lastKnown, readAt, onClose }: { identity: string; availableCount: number; lastKnown: boolean; readAt?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const submitted = useRef(false);
  const requestId = useRef<string | null>(null);
  const mutation = useMutation({
    mutationFn: (redeemRequestId: string) => api.useCodexReset(identity, redeemRequestId),
    retry: false,
    onSuccess: async (result: UseCodexResetResult) => {
      // Discard older GET /api/limits work before applying the account-scoped reading from this consume.
      await qc.cancelQueries({ queryKey: qk.limits });
      qc.setQueryData<LimitsResponse>(qk.limits, (prev) => prev && ({
        ...prev,
        results: prev.results.map((row) => {
          if (row.toolName !== "codex" || row.identity.name !== result.identity) return row;
          const reset = row.manualReset;
          const spent = result.result === "reset" || result.result === "already_redeemed";
          const manualReset = reset && spent ? { ...reset, stale: true, spentAt: Date.now() } : reset;
          const usage = result.reconciliation?.status === "confirmed" ? result.reconciliation.usage : undefined;
          const pending = result.reconciliation?.status === "pending";
          return {
            ...row,
            ...(usage ? { ...usage, identity: row.identity } : pending ? { status: "cached" as LimitFetchStatus, error: "OpenAI usage refresh is pending. Showing last-known data.", resetPendingUntil: Date.now() + 30_000 } : {}),
            ...(manualReset ? { manualReset } : {}),
          };
        }),
      }));
      void qc.invalidateQueries({ queryKey: qk.poolsUsage });
      if (result.result === "reset" || result.result === "already_redeemed") void qc.invalidateQueries({ queryKey: qk.limits });
      if (result.result === "reset") {
        if (result.reconciliation?.status === "confirmed") {
          toast.success("Reset used", { description: `OpenAI confirmed the reset for ${result.identity}. Fresh usage read for this account.` });
        } else {
          toast.info("Reset used, usage pending", { description: `OpenAI confirmed reset for ${result.identity}. Limits keeps the last-known reading.` });
        }
      } else if (result.result === "already_redeemed") {
        toast.info("Reset already redeemed", { description: result.reconciliation?.status === "confirmed" ? `Request processed for ${result.identity}. Fresh usage read for this account.` : `Request processed for ${result.identity}. Limits keeps the last-known reading.` });
      } else if (result.result === "nothing_to_reset") {
        toast.info("No windows reset", { description: `${result.identity} had no eligible limit windows.` });
      } else {
        toast.error("No reset credit", { description: `${result.identity} has no available reset credit.` });
      }
      onClose();
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.limits });
      void qc.invalidateQueries({ queryKey: qk.poolsUsage });
    },
  });
  return (
    <AlertDialog open onOpenChange={(open) => !open && !mutation.isPending && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Use a reset on {identity}?</AlertDialogTitle>
          <AlertDialogDescription>
            {spendCreditSentence(availableCount, lastKnown, readAt)} The reset cannot be returned.
            After OpenAI accepts the request, Console checks usage for this account. If OpenAI is slow, Limits keeps the last-known reading and reports pending.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {mutation.error ? <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p> : null}
        {mutation.isPending ? <p role="status" className="text-sm text-muted-foreground">Sending reset request…</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={mutation.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={mutation.isPending || submitted.current}
            onClick={(event) => {
              event.preventDefault();
              if (submitted.current || mutation.isPending) return;
              submitted.current = true;
              requestId.current ??= crypto.randomUUID();
              mutation.mutate(requestId.current);
            }}
          >
            {mutation.isPending ? "Using reset…" : "Confirm use reset"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function ManualResetBlock({ reset, result }: { reset: ManualResetInfo; result: ToolLimitResult }) {
  const [using, setUsing] = useState<ResetGrant | null>(null);
  const [usingCodex, setUsingCodex] = useState(false);
  if (!reset.grants) {
    // Codex has account-level credits, so it has one action and one summary row.
    const available = reset.availableCount > 0;
    const canSpendCodex = canSpendCodexReset(result);
    const expiries = reset.creditExpiries ?? [];
    const kind = /\bfull\b/i.test(reset.label ?? "") ? "full" : /\bfable\b/i.test(reset.label ?? "") ? "fable" : undefined;
    return (
      <>
        <Separator />
        <div className="space-y-2 text-xs">
          <ResetCreditsHeading count={reset.availableCount} />
          {reset.stale ? <p className="text-muted-foreground">Reset status may be out of date.</p> : null}
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              {available && reset.label ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {kind ? <ResetKindBadge kind={kind} /> : null}
                  <span className="min-w-0 break-words">{reset.label}</span>
                </div>
              ) : null}
              <div className="text-muted-foreground">
                {available ? `${reset.availableCount} available` : "No reset credits available"}
              </div>
              {expiries.length === 0 && reset.expiresAt ? <div className="text-muted-foreground">expires {reset.expiresAt}</div> : null}
              {expiries.map((credit) => (
                <div key={credit.id} className="break-words text-muted-foreground">
                  {credit.label ?? credit.id}: {formatCreditExpiry(credit.endsAt)}
                </div>
              ))}
            </div>
            {canSpendCodex ? <ResetCreditAction ariaLabel={`Use reset on ${result.identity.name}`} onClick={() => setUsingCodex(true)} /> : null}
          </div>
        </div>
        {usingCodex ? <UseCodexResetDialog identity={result.identity.name} availableCount={reset.availableCount} lastKnown={creditsAreLastKnown(result)} {...(creditReadAt(result) ? { readAt: creditReadAt(result)! } : {})} onClose={() => setUsingCodex(false)} /> : null}
      </>
    );
  }
  const cooldown = reset.cooldownUntil !== undefined && Date.parse(reset.cooldownUntil) > Date.now();
  // A spend is offered only on a live list for a real claude identity (a pool row mirrors a member's login).
  const canSpend = result.toolName === "claude" && !reset.stale && !cooldown;
  return (
    <>
      <Separator />
      <div className="space-y-2 text-xs">
        <ResetCreditsHeading count={reset.grants.length} capturedAt={reset.grantsCapturedAt} stale={reset.stale} />
        {reset.stale ? (
          <p className="text-muted-foreground">Anthropic lists reset credits only near a limit; this is the last list it sent.</p>
        ) : null}
        {cooldown ? <p className="text-amber-600 dark:text-amber-400">Cooling down until {new Date(reset.cooldownUntil!).toLocaleString()}.</p> : null}
        {reset.grants.length === 0 ? <p className="text-muted-foreground">No reset credits.</p> : null}
        <ul className="space-y-2">
          {reset.grants.map((g) => (
            <li key={g.id} className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <ResetKindBadge kind={g.kind} />
                  <span className="min-w-0 break-words" title={g.id}>
                    {g.label ?? g.id}
                  </span>
                </div>
                <div className="text-muted-foreground">
                  {g.resetsLeft} left · {grantState(g, cooldown)}
                  {g.endsAt ? ` · ${formatCreditExpiry(g.endsAt)}` : ""}
                </div>
              </div>
              {canSpend && g.usableNow && g.resetsLeft > 0 ? (
                <ResetCreditAction onClick={() => setUsing(g)} />
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      {using ? <UseResetDialog identity={result.identity.name} grant={using} onClose={() => setUsing(null)} /> : null}
    </>
  );
}

function holdText(h: LimitHold): string {
  const what = h.kind === "model_capacity" ? `Model ${h.model ?? "(unknown)"} has no capacity at Google` : h.kind === "quota" ? `Held${h.family ? ` for ${h.family} models` : ""}: Google refused for quota` : "Held: Google rate limit";
  // A hold lives in the memory of one gateway replica: say which, so a reader knows other replicas may not show it.
  return `${what} (${h.reason})${h.replica ? `; seen by gateway replica ${h.replica} only` : ""}`;
}

/** The holds the gateway set: a member that rests after a refusal, or a model with no capacity. Each says when it serves again. */
function HoldList({ holds }: { holds: LimitHold[] }) {
  return (
    <ul className="space-y-1 text-xs text-amber-600 dark:text-amber-400" data-slot="limit-holds">
      {holds.map((h) => (
        <li key={`${h.kind}/${h.family ?? ""}/${h.model ?? ""}`} className="break-words">
          {holdText(h)}, serves again {formatResetTimes(Date.parse(h.until))}
        </li>
      ))}
    </ul>
  );
}

function RefreshButton({ label, onClick, busy, disabled, text }: { label: string; onClick: () => void; busy: boolean; disabled?: boolean; text?: string }) {
  return (
    <Button variant="outline" size="sm" className={cn("shrink-0", text ? "h-8" : "size-7 p-0")} aria-label={label} aria-busy={busy} title={label} disabled={busy || disabled} onClick={onClick}>
      <RefreshCw aria-hidden className={cn("size-3.5", busy && "animate-spin")} />
      {text ? <span>{text}</span> : null}
    </Button>
  );
}

/** `claim` is set only for a provider with automatic reset. A member has no setting: its pool owns it. */
function LimitCard({ result, supported, claim, onRefresh, refreshing }: { result: ToolLimitResult; supported: boolean; claim?: AutoResetLastClaim; onRefresh: (target: LimitsRefreshTarget) => void; refreshing: boolean }) {
  const unavailable = result.status === "unavailable" || result.status === "pending";
  const gemini = result.toolName === "gemini";
  return (
    <Card className="gap-4">
      <CardHeader className="space-y-0">
        {/* A plan badge that leaves less than 4rem for the name goes onto a second line, under the name. */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 grow flex-wrap items-center gap-2">
            <div className="flex min-w-0 grow items-center gap-2">
              <span className={cn("min-w-16 grow font-medium", supported ? "w-0 break-words" : "w-0 truncate")} title={result.identity.name}>
                {result.identity.name}
              </span>
              <ToolBadge tool={result.toolName} />
            </div>
            {result.plan ? (
              <Badge variant="secondary" title="Account plan">
                {result.plan}
              </Badge>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <StatusBadge status={result.status} />
            <ResetLogLink identity={result.identity.name} />
            <RefreshButton
              label={`Refresh ${result.identity.name}`}
              busy={refreshing}
              onClick={() => onRefresh({ tool: result.toolName, identity: result.identity.name })}
            />
          </div>
        </div>
        {result.account ? (
          <div className="space-y-0.5 text-xs">
            <div className="break-all text-muted-foreground" title={result.account.email ?? result.account.label}>
              {result.account.email ?? result.account.label ?? result.account.accountId}
            </div>
            <AccountWarnings account={result.account} />
          </div>
        ) : null}
        <CardDescription>
          {result.capturedAt ? `Captured ${relTime(result.capturedAt)}` : "No capture timestamp"}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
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
          <p className="text-sm text-muted-foreground">
            {result.error ?? "Quota information is not available for this identity."}
          </p>
        ) : null}
        {result.status === "cached" && result.error ? <p className="text-sm text-muted-foreground">{result.error}</p> : null}
        {result.note && !unavailable ? (
          <p data-slot="limits-note" className="text-sm text-amber-600 dark:text-amber-400">
            {result.note}
          </p>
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
        {supported ? <><Separator /><AutoResetMemberClaim claim={claim} /></> : null}
      </CardContent>
    </Card>
  );
}

/** The provider group that a member card without a limits row joins. */
const AUTO_RESET_PROVIDER_NAME = { codex: "openai", claude: "anthropic" } as const;

export function LimitsPage() {
  const query = useLimitsQuery();
  const poolsQuery = usePoolsUsageQuery();
  const settings = useAutoResetQuery();
  const autoReset = settings.data?.configured ? settings.data : undefined;
  const { refresh, isRefreshing, anyRefreshing } = useRefreshLimits();
  // Each call has its own state: a card spins until every call that covers it ends, and each call reports its own failures.
  const runRefresh = (targets: LimitsRefreshTarget[]) => {
    refresh(targets).then(
      ({ failures }) => {
        if (failures.length > 0) toast.error("Refresh failed", { description: failures.map((f) => `${f.target.identity ?? f.target.tool}: ${f.message}`).join("; ") });
      },
      (error: unknown) => toast.error("Refresh failed", { description: error instanceof Error ? error.message : String(error) }),
    );
  };
  // A pool mirrors its active member's token, so its own limits row only ever
  // says "not fetched"; the pool cards above carry the real figures instead.
  const poolKeys = useMemo(() => new Set((poolsQuery.data?.pools ?? []).map((p) => `${p.tool}/${p.name}`)), [poolsQuery.data]);
  const results = useMemo(() => {
    const rows = (query.data?.results ?? []).filter((r) => !poolKeys.has(`${r.toolName}/${r.identity.name}`));
    // A pool member with no limits row of its own still gets a card, so its last automatic reset shows.
    for (const row of autoReset?.providers ?? []) {
      if (!row.supported) continue;
      const known = new Set(rows.filter((r) => r.toolName === row.provider).map((r) => r.identity.name));
      const provider = AUTO_RESET_PROVIDER_NAME[row.provider];
      for (const name of new Set(row.pools.flatMap((pool) => pool.members))) {
        if (!known.has(name) && !poolKeys.has(`${row.provider}/${name}`)) {
          rows.push({ identity: { name, label: name, configDir: "" }, provider, toolName: row.provider, status: "unavailable", windows: [] });
        }
      }
    }
    return rows;
  }, [query.data, poolKeys, autoReset]);

  // Provider-first grouping, mirroring the CLI report: provider is the
  // grouping key, the wrapper tool is secondary info on each identity row.
  const providerGroups = useMemo(() => {
    const map = new Map<string, ToolLimitResult[]>();
    for (const result of results) {
      const key = result.provider || "unattributed";
      const bucket = map.get(key);
      if (bucket) bucket.push(result);
      else map.set(key, [result]);
    }
    for (const bucket of map.values()) bucket.sort((a, b) => a.identity.name.localeCompare(b.identity.name));
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [results]);

  const tabs = useMemo<PageTab[]>(
    () => [
      { segment: "overview", label: "Overview" },
      ...providerGroups.map(([provider]) => ({
        segment: provider,
        label: (
          <>
            <ProviderIcon provider={provider} size={13} />
            {provider}
          </>
        ),
      })),
    ],
    [providerGroups],
  );
  const { active, invalid } = usePageTab(tabs);
  // A provider tab is unknown until the limits have loaded: only redirect once they have.
  if (invalid && query.data && !settings.isPending) return <PageTabRedirect to="/limits" />;
  const activeGroup = providerGroups.find(([provider]) => provider === active);

  return (
    <div className="space-y-5" aria-busy={anyRefreshing}>
      <p role="status" className="sr-only">{anyRefreshing ? "Refreshing limits" : ""}</p>
      <PageHeader
        title="Limits"
        description="Live provider quota per identity. The server caches upstream fetches for 45 seconds. Refresh reads the provider again."
        updatedAt={query.dataUpdatedAt}
      />

      <PageTabs tabs={tabs} active={active} base="/limits" />
      {settings.isError ? <ErrorBanner message={`Automatic reset settings could not be loaded. ${settings.error.message}`} /> : null}
      {query.isError && !query.data && active !== "overview" ? <ErrorBanner message={query.error.message} /> : null}

      {active === "overview" ? (
        <>
          <ResetPushToggle />

          <GlobalUsageCards title="Global usage" />

          <PoolUsageCards autoReset={autoReset?.providers} />
        </>
      ) : null}

      {active === "overview" ? null : query.isLoading && !activeGroup ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-52 animate-pulse rounded-xl bg-muted" />
          ))}
        </div>
      ) : query.isError && !query.data && !activeGroup ? null : results.length === 0 ? (
        <EmptyState
          title="No limit data"
          description="Add identities with configured credentials; quotas appear once the server can fetch them."
        />
      ) : (
        (activeGroup ? [activeGroup] : []).map(([provider, group]) => (
          <section key={provider} className="space-y-3">
            <div className="flex items-center gap-2">
              <ProviderLabel provider={provider} size={16} className="text-base font-semibold" />
              <Badge variant="muted">{group.length}</Badge>
              <div className="ml-auto">
                <RefreshButton
                  label={`Refresh all ${provider} limits`}
                  text="Refresh all"
                  busy={group.some((r) => isRefreshing(r.toolName, r.identity.name))}
                  onClick={() => runRefresh([...new Set(group.map((r) => r.toolName))].map((tool) => ({ tool })))}
                />
              </div>
            </div>
            {[...new Set(group.map((r) => r.toolName))].map((tool) => {
              const row = autoResetProviderFor(settings.data, tool);
              return row && !row.supported ? <AutoResetUnsupported key={tool} provider={row.provider} reason={row.reason} /> : null;
            })}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {group.map((r) => (
                <LimitCard
                  key={`${r.provider}/${r.toolName}/${r.identity.name}`}
                  result={r}
                  supported={autoResetProviderFor(settings.data, r.toolName)?.supported === true}
                  claim={memberClaimFor(settings.data, r.toolName, r.identity.name)}
                  onRefresh={(target) => runRefresh([target])}
                  refreshing={isRefreshing(r.toolName, r.identity.name)}
                />
              ))}
            </div>
          </section>
        ))
      )}
    </div>
  );
}

export default LimitsPage;
