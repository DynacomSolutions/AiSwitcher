import type * as React from "react";

import { cn } from "@/lib/utils";

export interface ViewOption<V extends string> {
  value: V;
  label: React.ReactNode;
}

/** A segmented control for a view option. It is a radio group, so arrow keys move the choice. */
export function ViewSwitch<V extends string>({ options, value, onChange, label, className }: {
  options: ReadonlyArray<ViewOption<V>>;
  value: V;
  onChange: (value: V) => void;
  label: string;
  className?: string;
}) {
  const move = (event: React.KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = options[(index + step + options.length) % options.length];
    if (!next) return;
    onChange(next.value);
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>("[role=radio]");
    buttons?.[(index + step + options.length) % options.length]?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} className={cn("inline-flex rounded-lg bg-muted p-0.5", className)}>
      {options.map((o, i) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => move(e, i)}
            className={cn(
              "min-h-10 rounded-md px-3 text-secondary font-medium transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none md:min-h-8",
              active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
