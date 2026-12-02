import { Check } from "lucide-react";
import { useRef, useState } from "react";

import { navigateList, PickerSearch, PickerShell } from "@/components/data/picker-shell";
import { type MultiOption, selectionSummary } from "@/lib/data-parts";
import { cn } from "@/lib/utils";

export { type MultiOption, selectionSummary };



/** A multi-choice filter over a flat list. Empty selection means no filter. */
export function MultiSelect({ label, options, selected, onChange, disabled, allLabel = "All", className }: {
  label: string;
  options: readonly MultiOption[];
  selected: readonly string[];
  onChange: (selected: string[]) => void;
  disabled?: boolean;
  allLabel?: string;
  className?: string;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const shown = needle === "" ? options : options.filter((o) => o.label.toLowerCase().includes(needle));
  const picked = new Set(selected);
  const toggle = (value: string) => onChange(picked.has(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  return (
    <PickerShell
      label={label}
      title={label}
      summary={selectionSummary(options, selected, allLabel)}
      active={selected.length > 0}
      disabled={disabled || options.length === 0}
      className={className}
    >
      <PickerSearch value={query} onChange={setQuery} label={`Search ${label}`} onArrowDown={() => list.current?.querySelector<HTMLElement>("[data-nav]")?.focus()} />
      <div
        ref={list}
        role="listbox"
        aria-label={label}
        aria-multiselectable="true"
        className="flex min-h-0 flex-col overflow-y-auto"
        onKeyDown={(e) => {
          if (navigateList(e, list.current)) return;
          if (e.key.length === 1 && e.key !== " ") list.current?.parentElement?.querySelector<HTMLElement>("[data-picker-search]")?.focus();
        }}
      >
        {shown.length === 0 ? <p className="p-3 text-secondary text-muted-foreground">No match.</p> : null}
        {shown.map((o) => {
          const on = picked.has(o.value);
          return (
            <div
              key={o.value}
              role="option"
              aria-selected={on}
              data-nav
              tabIndex={-1}
              onClick={() => toggle(o.value)}
              onKeyDown={(e) => {
                if (e.key === " " || e.key === "Enter") {
                  e.preventDefault();
                  toggle(o.value);
                }
              }}
              className="flex min-h-10 cursor-pointer items-center gap-2 rounded-md px-2 text-body outline-none hover:bg-accent focus-visible:bg-accent md:min-h-8"
            >
              <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", on ? "border-primary bg-primary text-primary-foreground" : "border-input")} aria-hidden>
                {on ? <Check className="size-3" /> : null}
              </span>
              <span className="truncate">{o.label}</span>
            </div>
          );
        })}
      </div>
      {selected.length > 0 ? (
        <button type="button" onClick={() => onChange([])} className="min-h-10 self-start rounded-md px-2 text-secondary text-muted-foreground hover:text-foreground md:min-h-8">
          Clear selection
        </button>
      ) : null}
    </PickerShell>
  );
}
