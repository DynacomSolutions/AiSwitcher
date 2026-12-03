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

function remember(key: string, px: number): void {
  try {
    window.sessionStorage.setItem(key, String(Math.round(px)));
  } catch {
    // A browser without storage keeps the default.
  }
}

/** How long a changing height waits before it is written. A resize drag changes it on every frame; storage is written once per window. */
const WRITE_DELAY_MS = 250;

/**
 * A ref for the loaded element. Its height is stored for the next visit, but only while `settled` is true: the caller says that
 * every read of the part has answered, that the part shows its normal content (no error line, no partial answer) and that it is not
 * opened up (an expanded card). A height of any other state would make the next skeleton the wrong size.
 * Writes are batched (`WRITE_DELAY_MS`) and a pending write is flushed when the element goes away, so a quick change of page loses nothing.
 */
export function useRememberHeight(name: string, settled: boolean): (el: HTMLElement | null) => void {
  const observer = useRef<ResizeObserver | null>(null);
  const node = useRef<HTMLElement | null>(null);
  const live = useRef({ name, settled });
  live.current = { name, settled };
  const pending = useRef<{ key: string; px: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const flush = useCallback(() => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = undefined;
    const p = pending.current;
    pending.current = null;
    if (p) remember(p.key, p.px);
  }, []);

  const read = useCallback(() => {
    const el = node.current;
    if (!el || !live.current.settled) return;
    const px = el.getBoundingClientRect().height;
    if (!(px > 0)) return;
    pending.current = { key: storageKey(live.current.name), px };
    if (timer.current === undefined) timer.current = window.setTimeout(flush, WRITE_DELAY_MS);
  }, [flush]);

  useEffect(() => {
    if (settled) read();
    else {
      // The part left its settled state: a height read in it is not kept.
      pending.current = null;
      if (timer.current !== undefined) window.clearTimeout(timer.current);
      timer.current = undefined;
    }
  }, [settled, name, read]);
  useEffect(() => () => {
    observer.current?.disconnect();
    flush();
  }, [flush]);

  return useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    node.current = el;
    if (!el) return;
    read();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(read);
    observer.current.observe(el);
  }, [read]);
}
