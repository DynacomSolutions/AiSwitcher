import { RotateCcw } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GRANT_KIND, UseCodexResetDialog, UseResetDialog } from "@/features/accounts/dialogs/reset-dialogs";
import { visibleResetLines, type ResetCreditLine, type ResetLinesInput } from "@/features/accounts/reset-lines";
import { canSpendCodexReset, creditReadAt, creditsAreLastKnown } from "@/lib/codex-reset";
import { relTime } from "@/lib/format";
import type { ResetGrant } from "@/types/api";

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
  if (grant.paused) return "paused";
  if (cooldown) return "cooling down";
  return grant.usableNow ? "usable now" : "not usable now";
}

/**
 * The per-credit detail of one account, for the card and detail view. Every line comes from `visibleResetLines`:
 * a type the account does not have has no line, and no heading appears when no line does.
 */
export function ResetCreditsDetail({ account }: { account: ResetLinesInput }) {
  const [using, setUsing] = useState<{ grant: ResetGrant; identity: string } | null>(null);
  const [usingCodex, setUsingCodex] = useState<ResetCreditLine | null>(null);
  const lines = visibleResetLines(account);
  if (lines.credits.length === 0) return null;
  const cooldown = lines.cooldownUntil !== undefined;
  const hasGrants = lines.credits.some((c) => c.grant);
  return (
    <div data-slot="reset-credits" className="space-y-2 text-xs">
      <ResetCreditsHeading count={lines.credits.reduce((n, c) => n + c.left, 0)} {...(lines.capturedAt ? { capturedAt: lines.capturedAt } : {})} stale={lines.stale} />
      {lines.stale ? (
        <p className="text-muted-foreground">
          {hasGrants ? "Anthropic lists reset credits only near a limit; this is the last list it sent." : "Reset status may be out of date."}
        </p>
      ) : null}
      {cooldown ? <p className="text-amber-600 dark:text-amber-400">Cooling down until {new Date(lines.cooldownUntil!).toLocaleString()}.</p> : null}
      <ul className="space-y-2">
        {lines.credits.map((c) => {
          const canSpend = c.grant !== undefined && c.result.toolName === "claude" && !lines.stale && !cooldown && c.grant.usableNow && c.grant.resetsLeft > 0;
          const canSpendCodex = c.grant === undefined && canSpendCodexReset(c.result);
          return (
            <li key={`${c.result.identity.name}/${c.id}`} data-slot="reset-credit-line" data-kind={c.kind} className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {c.kind !== "credit" ? <ResetKindBadge kind={c.kind} /> : null}
                  <span className="min-w-0 break-words" title={c.id}>{c.label}</span>
                </div>
                <div className="text-muted-foreground">
                  {c.grant ? `${c.left} left · ${grantState(c.grant, cooldown)}` : `${c.left} available`}
                  {c.endsAt ? ` · ${formatCreditExpiry(c.endsAt)}` : ""}
                </div>
                {c.expiresText ? <div className="text-muted-foreground">expires {c.expiresText}</div> : null}
                {c.expiries?.map((credit) => (
                  <div key={credit.id} className="break-words text-muted-foreground">{credit.label ?? credit.id}: {formatCreditExpiry(credit.endsAt)}</div>
                ))}
              </div>
              {canSpend ? <ResetCreditAction onClick={() => setUsing({ grant: c.grant!, identity: c.result.identity.name })} /> : null}
              {canSpendCodex ? <ResetCreditAction ariaLabel={`Use reset on ${c.result.identity.name}`} onClick={() => setUsingCodex(c)} /> : null}
            </li>
          );
        })}
      </ul>
      {using ? <UseResetDialog identity={using.identity} grant={using.grant} onClose={() => setUsing(null)} /> : null}
      {usingCodex ? (
        <UseCodexResetDialog
          identity={usingCodex.result.identity.name}
          availableCount={usingCodex.result.manualReset?.availableCount ?? usingCodex.left}
          lastKnown={creditsAreLastKnown(usingCodex.result)}
          {...(creditReadAt(usingCodex.result) ? { readAt: creditReadAt(usingCodex.result)! } : {})}
          onClose={() => setUsingCodex(null)}
        />
      ) : null}
    </div>
  );
}
