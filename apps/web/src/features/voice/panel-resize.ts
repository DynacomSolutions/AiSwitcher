export const VOICE_PANEL_WIDTH_STORAGE_KEY = "ais.voice.panelWidth";
export const DEFAULT_PANEL_WIDTH = 384;
export const MIN_PANEL_WIDTH = 320;
export const MIN_STAGE_WIDTH = 360;
export const KEYBOARD_RESIZE_STEP = 24;
export const KEYBOARD_RESIZE_SHIFT_STEP = 64;

export interface PanelWidthBounds {
  min: number;
  max: number;
}

export function getPanelWidthBounds(containerWidth: number): PanelWidthBounds {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      min: MIN_PANEL_WIDTH,
      max: Math.max(MIN_PANEL_WIDTH, DEFAULT_PANEL_WIDTH),
    };
  }
  const available = Math.floor(containerWidth);
  const min = Math.min(MIN_PANEL_WIDTH, available);
  const max = Math.max(min, Math.floor(available - MIN_STAGE_WIDTH));
  return { min, max };
}

export function clampPanelWidth(width: number, containerWidth: number): number {
  const { min, max } = getPanelWidthBounds(containerWidth);
  const candidate = Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
  return Math.round(Math.min(max, Math.max(min, candidate)));
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

export function loadSavedPanelWidth(
  storage?: Pick<StorageLike, "getItem"> | null,
): number {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return DEFAULT_PANEL_WIDTH;
  try {
    const raw = target.getItem(VOICE_PANEL_WIDTH_STORAGE_KEY);
    if (raw === null) return DEFAULT_PANEL_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < MIN_PANEL_WIDTH) {
      return DEFAULT_PANEL_WIDTH;
    }
    return Math.round(parsed);
  } catch {
    return DEFAULT_PANEL_WIDTH;
  }
}

export function savePanelWidth(
  width: number,
  storage?: Pick<StorageLike, "setItem"> | null,
): void {
  if (!Number.isFinite(width)) return;
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(VOICE_PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function nextPanelWidthForKey(
  key: string,
  currentWidth: number,
  containerWidth: number,
  shiftKey = false,
): number | null {
  const step = shiftKey ? KEYBOARD_RESIZE_SHIFT_STEP : KEYBOARD_RESIZE_STEP;
  if (key === "ArrowLeft") {
    return clampPanelWidth(currentWidth + step, containerWidth);
  }
  if (key === "ArrowRight") {
    return clampPanelWidth(currentWidth - step, containerWidth);
  }
  return null;
}
