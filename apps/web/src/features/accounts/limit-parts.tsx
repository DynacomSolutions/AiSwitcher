import { CreditCard, Info, RefreshCw } from "lucide-react";

import { ResetCountdown } from "@/components/reset-countdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { useTicker } from "@/hooks/use-ticker";
import { clampPercent, formatCount, formatMoney, formatTokens } from "@/lib/format";
import { formatResetTimes } from "@/lib/reset-time";
import { cn } from "@/lib/utils";
import type { LimitFetchStatus, LimitHold, LimitLedger, LimitWindow, OverageInfo, ToolLimitResult } from "@/types/api";

export function StatusBadge({ status, quotaUnknown = false }: { status: LimitFetchStatus; quotaUnknown?: boolean }) {
  if (quotaUnknown && status === "unavailable") return <Badge variant="muted" title="The gateway could not verify the allowance">Quota unknown</Badge>;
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

export function WindowRow({ window, showPrecision = false }: { window: LimitWindow; showPrecision?: boolean }) {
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

/** One limit window of a compact card: the label, the percentage and the countdown on one line, then the bar. */
export function CompactWindow({ window }: { window: LimitWindow }) {
  const pct = clampPercent(window.usedPercent);
  return (
    <div data-slot="compact-window" className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-meta">
        <span className="min-w-0 truncate" title={window.label}>{window.label}</span>
        <span className="flex shrink-0 items-baseline gap-2 whitespace-nowrap tabular-nums">
          <span className="font-medium">{`${pct.toFixed(0)}%`}</span>
          {window.resetsAtMs !== undefined ? (
            <span className="text-caption text-muted-foreground" data-slot="reset-times">resets <ResetCountdown ms={window.resetsAtMs} /></span>
          ) : window.resetsAt ? (
            <span className="text-caption text-muted-foreground" data-slot="reset-times">{window.resetsAt}</span>
          ) : null}
        </span>
      </div>
      <Progress value={pct} aria-label={window.label} className="h-1.5" indicatorClassName={windowTone(pct)} />
    </div>
  );
}

const GEMINI_WINDOWS = [
  { category: "session", label: "Antigravity usage (5 hours)" },
  { category: "week", label: "Antigravity weekly limit" },
] as const;

export function GeminiWindows({ windows }: { windows: LimitWindow[] }) {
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

export function GeminiUltraAllowance({ usage }: { usage: NonNullable<ToolLimitResult["geminiUltra"]> }) {
  const now = useTicker();
  const { capturedAt, remainingPercent, resetAt, modelShares } = usage;
  if (now >= Math.min(capturedAt + 60_000, resetAt ?? Infinity)) {
    return <p role="status" className="text-xs text-muted-foreground">Usage reading expired</p>;
  }
  const used = Math.round((100 - remainingPercent) * 100) / 100;
  return (
    <div data-slot="gemini-ultra-allowance" className="space-y-1.5">
      <div className="flex flex-wrap justify-between gap-x-3 text-sm">
        <span>Monthly allowance</span>
        <span className="font-medium tabular-nums">{used}% used · {remainingPercent}% remaining</span>
      </div>
      <Progress value={used} aria-label="Monthly allowance used" indicatorClassName={windowTone(used)} />
      <p className="text-xs text-muted-foreground" data-slot="reset-times">
        {resetAt === undefined ? "Reset time unknown" : <>Resets {formatResetTimes(resetAt)} · <ResetCountdown ms={resetAt} /></>}
      </p>
      <p className="text-xs text-muted-foreground">Checked {formatResetTimes(capturedAt, { roundUp: false })}</p>
      <div className="text-xs text-muted-foreground">
        {modelShares ? (
          <>
            <p>Share of usage by model</p>
            <ul className="mt-1 grid gap-1">
              {modelShares.map(({ model, percent }) => (
                <li key={model} className="flex justify-between gap-3">
                  <span className="min-w-0 break-all">{model}</span>
                  <span className="shrink-0 tabular-nums">{percent}%</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The limit of a Google AI Ultra login: AIS cannot read the quota, so the sentence says it is unknown. It shows no bar and no percentage. */
export function QuotaUnknownRow({ reason }: { reason?: string }) {
  return (
    <div data-slot="quota-unknown" className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span>Quota</span>
        <span className="text-xs text-muted-foreground">Unknown</span>
      </div>
      {reason ? <p className="text-xs text-muted-foreground">{reason}</p> : null}
    </div>
  );
}

/** The span of a ledger, for example "last 7 days". */
const ledgerSpan = (ledger: LimitLedger): string => `last ${ledger.days} day${ledger.days === 1 ? "" : "s"}`;

/**
 * This login's own traffic through the gateway. It is usage that the gateway served, not a quota and not a bill.
 * A window with no request says so in words. A ledger that could not be read says so, and shows no count.
 */
export function LedgerBlock({ ledger }: { ledger: LimitLedger }) {
  return (
    <div data-slot="gateway-usage" data-status={ledger.status} className="space-y-0.5 text-xs text-muted-foreground">
      <div className="text-sm text-foreground">Gateway usage, {ledgerSpan(ledger)}</div>
      {ledger.status === "error" ? (
        <p>{ledger.error ?? "The gateway ledger could not be read."}</p>
      ) : ledger.status === "no-activity" ? (
        <p>No request through the gateway in this period.</p>
      ) : (
        <p>
          {formatCount(ledger.requests ?? 0)} request{ledger.requests === 1 ? "" : "s"}
          {ledger.inputTokens !== undefined ? `, ${formatTokens(ledger.inputTokens)} input` : ""}
          {ledger.outputTokens !== undefined ? `, ${formatTokens(ledger.outputTokens)} output` : ""}
          {ledger.cacheReadTokens ? `, ${formatTokens(ledger.cacheReadTokens)} cache read` : ""}
        </p>
      )}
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

export function OverageBlock({ overage }: { overage: OverageInfo }) {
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

function holdText(h: LimitHold): string {
  const what = h.kind === "model_capacity" ? `Model ${h.model ?? "(unknown)"} has no capacity at Google` : h.kind === "quota" ? `Held${h.family ? ` for ${h.family} models` : ""}: Google refused for quota` : "Held: Google rate limit";
  // A hold lives in the memory of one gateway replica: say which, so a reader knows other replicas may not show it.
  return `${what} (${h.reason})${h.replica ? `; seen by gateway replica ${h.replica} only` : ""}`;
}

/** The holds the gateway set: a member that rests after a refusal, or a model with no capacity. Each says when it serves again. */
export function HoldList({ holds }: { holds: LimitHold[] }) {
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

export function RefreshButton({ label, onClick, busy, disabled, text }: { label: string; onClick: () => void; busy: boolean; disabled?: boolean; text?: string }) {
  return (
    <Button variant="outline" size="sm" className={cn("shrink-0", text ? "h-8" : "size-7 p-0")} aria-label={label} aria-busy={busy} title={label} disabled={busy || disabled} onClick={onClick}>
      <RefreshCw aria-hidden className={cn("size-3.5", busy && "animate-spin")} />
      {text ? <span>{text}</span> : null}
    </Button>
  );
}
