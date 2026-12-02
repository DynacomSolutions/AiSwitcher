import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { SinceDays } from "@/lib/usage-period";

export const PERIOD_OPTIONS: ReadonlyArray<{ value: SinceDays; label: string }> = [
  { value: 7, label: "Last 7 days" },
  { value: 30, label: "Last 30 days" },
  { value: 90, label: "Last 90 days" },
  { value: 0, label: "All time" },
];

export function PeriodSelect({ value, onChange, disabled, className }: {
  value: SinceDays;
  onChange: (value: SinceDays) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Select value={String(value)} onValueChange={(v) => onChange(Number(v) as SinceDays)} disabled={disabled}>
      <SelectTrigger aria-label="Period" className={className ?? "h-10 w-40 md:h-9"}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {PERIOD_OPTIONS.map((o) => (
          <SelectItem key={o.value} value={String(o.value)}>{o.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
