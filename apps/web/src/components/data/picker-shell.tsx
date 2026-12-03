import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { useSyncExternalStore } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

const NARROW = "(max-width: 767px)";
const subscribe = (cb: () => void) => {
  const mq = window.matchMedia(NARROW);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

/** True below the `md` breakpoint. */
export function useIsNarrow(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(NARROW).matches, () => false);
}

/** Move focus along the `[data-nav]` items of a list with the arrow keys, Home and End. Returns true when it handled the key. */
export function navigateList(event: React.KeyboardEvent, root: HTMLElement | null): boolean {
  if (!root) return false;
  const items = [...root.querySelectorAll<HTMLElement>("[data-nav]")];
  if (items.length === 0) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next = -1;
  if (event.key === "ArrowDown") next = Math.min(items.length - 1, at + 1);
  else if (event.key === "ArrowUp") next = Math.max(0, at - 1);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = items.length - 1;
  if (next < 0) return false;
  event.preventDefault();
  items[next]?.focus();
  return true;
}

export function PickerSearch({ value, onChange, onArrowDown, label }: {
  value: string;
  onChange: (value: string) => void;
  onArrowDown: () => void;
  label: string;
}) {
  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <input
        data-picker-search
        type="search"
        value={value}
        aria-label={label}
        placeholder="Search"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            onArrowDown();
          }
        }}
        className="border-input h-10 w-full rounded-md border bg-transparent pr-3 pl-8 text-body outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 md:h-9"
      />
    </div>
  );
}

/**
 * Focus returns to the trigger when its list closes, unless the user already moved on. A list that closes with an exit animation
 * unmounts late. On a slow device the user can have opened the next list by then, and a late focus return would pull focus out
 * of it and close it.
 */
function keepFocusIfMoved(event: Event) {
  const active = document.activeElement;
  if (active && active !== document.body) event.preventDefault();
}

/** A popover on desktop and a bottom sheet on mobile, with one trigger button. */
export function PickerShell({ label, summary, active, disabled, title, children, className }: {
  label: string;
  summary: string;
  active: boolean;
  disabled?: boolean;
  title: string;
  children: React.ReactNode;
  className?: string;
}) {
  const narrow = useIsNarrow();
  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  // Focus goes back to the trigger in the same event that closes the list, not when the exit animation ends. A Tab that comes
  // at once then starts from the trigger. When the user clicked away, focus is already outside the list and stays where it is.
  const changeOpen = (next: boolean) => {
    if (!next && contentRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
    setOpen(next);
  };
  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      disabled={disabled}
      aria-label={`${label}: ${summary}`}
      aria-haspopup="dialog"
      className={cn(
        "border-input flex h-10 max-w-full shrink-0 items-center gap-2 rounded-md border px-3 text-meta whitespace-nowrap shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 md:h-9",
        active ? "bg-accent text-accent-foreground" : "bg-transparent",
        className,
      )}
    >
      <span className="text-muted-foreground">{label}</span>
      <span className="max-w-40 truncate font-medium">{summary}</span>
      <ChevronDown className="size-4 opacity-50" aria-hidden />
    </button>
  );
  if (narrow) {
    return (
      <DialogPrimitive.Root open={open} onOpenChange={changeOpen}>
        <DialogPrimitive.Trigger asChild>{trigger}</DialogPrimitive.Trigger>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/60 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
          <DialogPrimitive.Content
            ref={contentRef}
            aria-describedby={undefined}
            onCloseAutoFocus={(e) => { if (!e.currentTarget || !(e.currentTarget as HTMLElement).contains(document.activeElement)) keepFocusIfMoved(e); }}
            className="bg-popover text-popover-foreground fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col gap-3 rounded-t-xl border-t p-4 shadow-lg outline-none data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom"
          >
            <DialogPrimitive.Title className="text-section font-semibold">{title}</DialogPrimitive.Title>
            {children}
            <DialogPrimitive.Close className="bg-primary text-primary-foreground min-h-10 rounded-md px-4 text-meta font-medium">Done</DialogPrimitive.Close>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    );
  }
  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent ref={contentRef} align="start" aria-label={title} onCloseAutoFocus={(e) => keepFocusIfMoved(e)} className="flex max-h-96 w-80 flex-col gap-2 p-2">
        {children}
      </PopoverContent>
    </Popover>
  );
}
