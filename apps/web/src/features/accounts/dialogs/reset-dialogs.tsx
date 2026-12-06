import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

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
import { qk } from "@/hooks/queries";
import { api } from "@/lib/api";
import { spendCreditSentence } from "@/lib/codex-reset";
import { createResetSubmit } from "@/lib/reset-submit";
import type { LimitFetchStatus, LimitsResponse, LimitWindow, ResetGrant, ToolLimitResult, UseCodexResetResult, UseResetResult } from "@/types/api";

export const GRANT_KIND: Record<ResetGrant["kind"], string> = { full: "Full", fable: "Fable only", other: "Other" };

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

export function UseResetDialog({ identity, grant, onClose }: { identity: string; grant: ResetGrant; onClose: () => void }) {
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

export function UseCodexResetDialog({ identity, availableCount, lastKnown, readAt, onClose }: { identity: string; availableCount: number; lastKnown: boolean; readAt?: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [submit] = useState(() => createResetSubmit());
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
      // The error text says to press the button again: free it, and keep the request ID so the retry cannot spend a second credit.
      submit.fail();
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
            disabled={mutation.isPending}
            onClick={(event) => {
              event.preventDefault();
              if (mutation.isPending) return;
              const id = submit.begin();
              if (id) mutation.mutate(id);
            }}
          >
            {mutation.isPending ? "Using reset…" : "Confirm use reset"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
