import { useTicker } from "@/hooks/use-ticker";
import { relSeconds, relTime } from "@/lib/format";
import { cn } from "@/lib/utils";

/** "Updated 4s ago" label driven by react-query's dataUpdatedAt. */
export function UpdatedAgo({
  updatedAt,
  className,
  reserve = false,
}: {
  updatedAt?: number;
  className?: string;
  /** Hold the place of the label until the first answer, so its arrival never moves the page. */
  reserve?: boolean;
}) {
  const now = useTicker(1000);
  // Before the first answer the label holds its place (one line high, about as wide as "Updated 59s ago"), so it arriving
  // never wraps the header onto a new line and moves the page.
  if (!updatedAt) return reserve ? <span aria-hidden className={cn("inline-block min-h-4 min-w-[8rem]", className)} /> : null;
  const seconds = Math.max(0, Math.round((now - updatedAt) / 1000));
  return (
    <span className={cn("text-xs whitespace-nowrap text-muted-foreground tabular-nums", reserve && "inline-block min-h-4 min-w-[8rem]", className)}>
      Updated {relSeconds(seconds)}
    </span>
  );
}

/** Relative timestamp that keeps itself fresh. */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const now = useTicker(1000);
  return (
    <span className={className} title={iso}>
      {relTime(iso, now)}
    </span>
  );
}
