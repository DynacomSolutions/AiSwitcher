import { useCallback, useEffect, useRef } from "react";

/**
 * Heights that a skeleton borrows from the last visit.
 *
 * A part of the Identities page (the limit bars of a card, the usage figures of a pool, the reset setting of a pool) has a height
 * that only its data knows: a card with three windows is taller than one with two. The first visit cannot know it, so the skeleton
 * holds a typical default. Every later visit in the same tab holds the height that the loaded part had, so the data arriving moves
 * nothing below it. The key carries the window width, because text wraps differently at each width. Session storage only; a
 * browser without storage keeps the default.
 */
const PREFIX = "ais.skeleton-height.";
const MAX_PX = 2_000;

function storageKey(name: string): string {
  return `${PREFIX}${name}@${window.innerWidth}`;
}

/** The remembered height in px, or the fallback when this tab has no reading for this width. */
export function rememberedHeight(name: string, fallback: number): number {
  try {
    const n = Number(window.sessionStorage.getItem(storageKey(name)));
    return Number.isFinite(n) && n > 0 && n <= MAX_PX ? n : fallback;
  } catch {
    return fallback;
  }
}

function remember(name: string, px: number): void {
  try {
    window.sessionStorage.setItem(storageKey(name), String(Math.round(px)));
  } catch {
    // A browser without storage keeps the default.
  }
}

/** A ref for the loaded element. Its height is stored, and stored again when it changes (for example after a resize). */
export function useRememberHeight(name: string): (el: HTMLElement | null) => void {
  const observer = useRef<ResizeObserver | null>(null);
  const current = useRef(name);
  current.current = name;
  useEffect(() => () => observer.current?.disconnect(), []);
  return useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const read = () => {
      const px = el.getBoundingClientRect().height;
      if (px > 0) remember(current.current, px);
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(read);
    observer.current.observe(el);
  }, []);
}
