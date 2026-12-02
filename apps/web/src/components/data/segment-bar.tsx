import { segmentPercents } from "@/lib/data-parts";
import { cn } from "@/lib/utils";

export { segmentPercents };

export interface Segment {
  key: string;
  label: string;
  value: number;
  /** A CSS colour, for example `var(--chart-1)`. */
  colour: string;
  /** The text shown in the legend for the value. */
  display?: string;
}


/** A stacked percentage bar with a legend. The bar keeps its height with no data. */
export function SegmentBar({ segments, className }: { segments: readonly Segment[]; className?: string }) {
  const total = segments.reduce((sum, s) => sum + (s.value > 0 ? s.value : 0), 0);
  const percents = segmentPercents(segments.map((s) => s.value));
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div
        className="flex h-2 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={segments.map((s, i) => `${s.label} ${percents[i]}%`).join(", ")}
      >
        {segments.map((s) =>
          total > 0 && s.value > 0 ? <span key={s.key} className="h-full" style={{ width: `${(s.value / total) * 100}%`, background: s.colour }} /> : null,
        )}
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
        {segments.map((s, i) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <span className="size-2 shrink-0 rounded-full" style={{ background: s.colour }} aria-hidden />
            <span>{s.label}</span>
            <span className="tabular-nums text-foreground">{s.display ?? `${percents[i]}%`}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
