import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";

/** How far the row of controls can still scroll to each side. A small slack absorbs sub-pixel rounding. */
export function useScrollEdges() {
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

/** The mask that fades each edge that still has content past it. The fade is the sign that the row scrolls. */
export function scrollFadeStyle(edges: { start: boolean; end: boolean }): CSSProperties | undefined {
  if (!edges.start && !edges.end) return undefined;
  const mask = `linear-gradient(to right, ${edges.start ? "transparent" : "black"}, black ${edges.start ? FADE : "0"}, black calc(100% - ${edges.end ? FADE : "0px"}), ${edges.end ? "transparent" : "black"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

