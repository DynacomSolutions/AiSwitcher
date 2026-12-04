import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { NavLink, Navigate, useParams } from "react-router-dom";

import { cn } from "@/lib/utils";

/** One tab of a page. `segment` is the URL path segment; the first tab of a
 * page is the bare page path, so its segment is never used in a link. */
export interface PageTab {
  segment: string;
  label: React.ReactNode;
}

/** Where a tab's link points. The first tab is the page's own path (`base`);
 * the others hang off `prefix` (defaults to `base`). */
function tabHref(tabs: PageTab[], index: number, base: string, prefix: string, search: string): string {
  return `${index === 0 ? base : `${prefix}/${tabs[index]!.segment}`}${search}`;
}

/** Resolve the `:tab` route param against the page's tabs. `active` is the
 * segment to render (the first tab when the param is absent); `invalid` is
 * true for an unknown segment, in which case render `<PageTabRedirect>`. */
export function usePageTab(tabs: PageTab[]): { active: string; invalid: boolean } {
  const { tab } = useParams<{ tab?: string }>();
  const first = tabs[0]?.segment ?? "";
  if (tab === undefined || tab === "") return { active: first, invalid: false };
  const known = tabs.some((t, i) => i > 0 && t.segment === tab);
  return known ? { active: tab, invalid: false } : { active: first, invalid: true };
}

export function PageTabRedirect({ to }: { to: string }) {
  return <Navigate to={to} replace />;
}

/** Horizontal route tabs: real links, so each tab is a shareable URL and the
 * browser back button works. On a narrow screen the row scrolls sideways with
 * scroll snapping; the scrollbar is hidden on coarse pointers and stays
 * available on fine pointers. A fade at each edge that still hides tabs shows
 * that more tabs wait there, and the active tab scrolls into view. */
export function PageTabs({
  tabs,
  active,
  base,
  prefix = base,
  search = "",
  className,
}: {
  tabs: PageTab[];
  active: string;
  base: string;
  prefix?: string;
  /** A query string (with its `?`) that every tab link keeps, so filters survive a tab change. */
  search?: string;
  className?: string;
}) {
  const scroller = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  // Track what is hidden on each side. The scroll position lives in the DOM, so this syncs with it.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const update = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [tabs.length]);

  // Bring the active tab into view inside the row. It never scrolls the page itself.
  useEffect(() => {
    const el = scroller.current;
    const current = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!el || !current) return;
    const left = current.offsetLeft - (el.clientWidth - current.offsetWidth) / 2;
    el.scrollTo({ left: Math.max(0, left), behavior: "auto" });
  }, [active, tabs.length]);

  return (
    <div className={cn("relative max-w-full", className)}>
      <nav
        ref={scroller}
        aria-label="Page sections"
        className="relative snap-x snap-proximity scroll-px-10 overflow-x-auto rounded-lg pointer-coarse:[scrollbar-width:none] pointer-coarse:[&::-webkit-scrollbar]:hidden pointer-fine:[scrollbar-width:thin]"
      >
        <div
          data-slot="tabs-list"
          className="bg-muted text-muted-foreground inline-flex h-9 w-fit items-center justify-center rounded-lg p-[3px]"
        >
          {tabs.map((tab, index) => {
            const isActive = tab.segment === active;
            return (
              <NavLink
                key={tab.segment || "index"}
                to={tabHref(tabs, index, base, prefix, search)}
                end
                data-slot="tabs-trigger"
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "inline-flex h-full shrink-0 snap-center items-center justify-center gap-1.5 rounded-md border border-transparent px-2.5 py-1 text-sm font-medium whitespace-nowrap transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none",
                  isActive && "bg-background text-foreground shadow-sm",
                )}
              >
                {tab.label}
              </NavLink>
            );
          })}
        </div>
      </nav>
      <span
        aria-hidden
        data-slot="tabs-fade-start"
        className={cn(
          "pointer-events-none absolute top-0 left-0 h-9 w-10 rounded-l-lg bg-gradient-to-r from-muted via-muted/70 to-transparent transition-opacity",
          edges.start ? "opacity-100" : "opacity-0",
        )}
      />
      <span
        aria-hidden
        data-slot="tabs-fade-end"
        className={cn(
          "pointer-events-none absolute top-0 right-0 h-9 w-10 rounded-r-lg bg-gradient-to-l from-muted via-muted/70 to-transparent transition-opacity",
          edges.end ? "opacity-100" : "opacity-0",
        )}
      />
    </div>
  );
}
