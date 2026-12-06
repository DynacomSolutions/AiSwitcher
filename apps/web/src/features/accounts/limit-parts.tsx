import { CreditCard, Info, RefreshCw } from "lucide-react";

import { ResetCountdown } from "@/components/reset-countdown";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { clampPercent, formatMoney } from "@/lib/format";
import { formatResetTimes } from "@/lib/reset-time";
import { cn } from "@/lib/utils";
import type { LimitFetchStatus, LimitHold, LimitWindow, OverageInfo } from "@/types/api";

export function StatusBadge({ status }: { status: LimitFetchStatus }) {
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

/** One Gemini (Antigravity) model row: the model, its used percent and reset, and the hold that stands on it now (snoozed or held until). */
export interface GeminiModelRow {
  model: string;
  window: LimitWindow;
  /** The hold on this model alone, or the member-wide hold, whichever lasts longer. Absent when none stands at `nowMs`. */
  hold?: { until: number; kind: LimitHold["kind"]; scope: "model" | "member" };
}

/**
 * The rows of a Gemini login: the Antigravity per-model quota that the gateway serves and holds. Only windows that name a model are rows
 * (the aggregate Gemini web windows never reach this list). A hold counts for its model, or for every model when it names none and no family.
 */
export function geminiModelRows(windows: readonly LimitWindow[], holds: readonly LimitHold[] | undefined, nowMs: number): GeminiModelRow[] {
  const standing = (holds ?? []).filter((h) => Date.parse(h.until) > nowMs);
  return windows
    .filter((w) => w.model !== undefined && Number.isFinite(w.usedPercent))
    .map((w) => {
      const own = standing.filter((h) => h.model === w.model).map((h) => ({ until: Date.parse(h.until), kind: h.kind, scope: "model" as const }));
      const member = standing.filter((h) => h.model === undefined && h.family === undefined).map((h) => ({ until: Date.parse(h.until), kind: h.kind, scope: "member" as const }));
      const hold = [...own, ...member].sort((x, y) => y.until - x.until)[0];
      return { model: w.model!, window: { ...w, label: w.model! }, ...(hold ? { hold } : {}) };
    });
}

export function GeminiWindows({ windows, holds, nowMs = Date.now() }: { windows: LimitWindow[]; holds?: LimitHold[]; nowMs?: number }) {
  const rows = geminiModelRows(windows, holds, nowMs);
  if (rows.length === 0) {
    return <p data-slot="gemini-no-models" className="text-sm text-muted-foreground">No per-model Antigravity quota reported for this login.</p>;
  }
  return (
    <div className="space-y-4" data-slot="gemini-models">
      {rows.map(({ model, window, hold }) => (
        <div key={model} data-slot="gemini-model" data-model={model} className="space-y-1">
          <WindowRow window={window} showPrecision />
          {hold ? (
            <p data-slot="model-hold" className="text-xs text-amber-600 dark:text-amber-400">
              {hold.scope === "model" ? "Held" : "Login held"} until {formatResetTimes(hold.until)}
            </p>
          ) : null}
        </div>
      ))}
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
