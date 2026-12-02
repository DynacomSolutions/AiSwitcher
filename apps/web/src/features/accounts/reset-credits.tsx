import { RotateCcw } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { GRANT_KIND, UseCodexResetDialog, UseResetDialog } from "@/features/accounts/dialogs/reset-dialogs";
import { canSpendCodexReset, creditReadAt, creditsAreLastKnown } from "@/lib/codex-reset";
import { relTime } from "@/lib/format";
import type { ManualResetInfo, ResetGrant, ToolLimitResult } from "@/types/api";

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

export function ManualResetBlock({ reset, result }: { reset: ManualResetInfo; result: ToolLimitResult }) {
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
