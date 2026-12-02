import { cn } from "@/lib/utils";

/** A thin bar for a share of a whole (0 to 1), with its percentage. */
export function ShareBar({ share, className, barClassName }: { share: number; className?: string; barClassName?: string }) {
  const clamped = Number.isFinite(share) ? Math.min(1, Math.max(0, share)) : 0;
  const pct = Math.round(clamped * 100);
  return (
    <span className={cn("flex items-center gap-2", className)}>
      <span className="h-1.5 w-24 overflow-hidden rounded-full bg-muted" role="presentation">
        <span className={cn("block h-full rounded-full bg-violet-500", barClassName)} style={{ width: `${pct}%` }} />
      </span>
      <span className="w-10 text-right text-caption tabular-nums text-muted-foreground">{pct}%</span>
    </span>
  );
}
