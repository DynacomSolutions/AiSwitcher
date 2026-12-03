import { useEffect, useRef, useState } from "react";
import type * as React from "react";

import { cn } from "@/lib/utils";

/** How far the row of controls can still scroll to each side. A small slack absorbs sub-pixel rounding. */
function useScrollEdges() {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const start = el.scrollLeft > 2;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setEdges((old) => (old.start === start && old.end === end ? old : { start, end }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(read);
    observer?.observe(el);
    for (const child of Array.from(el.children)) observer?.observe(child);
    return () => {
      el.removeEventListener("scroll", read);
      observer?.disconnect();
    };
  }, []);
  return [ref, edges] as const;
}

const FADE = "1.75rem";

/**
 * The row of filters. It always renders, with its controls disabled while options load, so the page
 * does not move. On a narrow screen the controls scroll sideways in one row and the active count sits on its own line below them,
 * with reserved height, so it never covers a control. When more controls sit past an edge, that edge fades out: the fade is the
 * sign that the row scrolls. From `md` up the controls take the free width of one row (they wrap only when they must) and the count sits at the right end.
 */
export function FilterBar({
  children,
  activeCount = 0,
  onClear,
  className,
}: {
  children: React.ReactNode;
  activeCount?: number;
  onClear?: () => void;
  className?: string;
}) {
  const [rowRef, edges] = useScrollEdges();
  const mask = `linear-gradient(to right, ${edges.start ? "transparent" : "black"}, black ${edges.start ? FADE : "0"}, black calc(100% - ${edges.end ? FADE : "0px"}), ${edges.end ? "transparent" : "black"})`;
  return (
    <div role="group" aria-label="Filters" className={cn("flex min-h-10 flex-col gap-1 md:flex-row md:items-center md:gap-2", className)}>
      <div
        ref={rowRef}
        data-slot="filter-row"
        data-more-start={edges.start ? "true" : undefined}
        data-more-end={edges.end ? "true" : undefined}
        style={edges.start || edges.end ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
        className="flex w-full min-w-0 items-center gap-2 overflow-x-auto pb-1 [scrollbar-width:none] md:w-auto md:flex-1 md:flex-wrap md:overflow-visible md:pb-0 [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
      <div className="flex h-6 shrink-0 items-center gap-2 text-caption text-muted-foreground md:h-10">
        <span className="tabular-nums" aria-live="polite">{activeCount > 0 ? `${activeCount} active` : "No filters"}</span>
        {onClear && activeCount > 0 ? (
          <button type="button" onClick={onClear} className="min-h-10 rounded-md px-2 text-foreground underline-offset-2 hover:underline">
            Clear
          </button>
        ) : null}
      </div>
    </div>
  );
}
