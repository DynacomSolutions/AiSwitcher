export const VOICE_PANEL_WIDTH_STORAGE_KEY = "ais.voice.panelWidth";
export const T3_PANEL_WIDTH_STORAGE_KEY = "ais.voice.t3PanelWidth";
export const DEFAULT_PANEL_WIDTH = 384;
export const MIN_PANEL_WIDTH = 320;
export const MIN_STAGE_WIDTH = 360;
export const KEYBOARD_RESIZE_STEP = 24;
export const KEYBOARD_RESIZE_SHIFT_STEP = 64;

export type DesktopPanelId = "voice" | "t3";

export interface PanelWidthBounds {
  min: number;
  max: number;
}

export interface DesktopPanelLayoutInput {
  containerWidth: number;
  voiceOpen: boolean;
  t3Open: boolean;
  preferredVoiceWidth: number;
  preferredT3Width: number;
}

export interface DesktopPanelLayout {
  voiceWidth: number;
  t3Width: number;
  voiceBounds: PanelWidthBounds;
  t3Bounds: PanelWidthBounds;
  stageWidth: number;
}

export function storageKeyForPanel(panel: DesktopPanelId): string {
  return panel === "t3" ? T3_PANEL_WIDTH_STORAGE_KEY : VOICE_PANEL_WIDTH_STORAGE_KEY;
}

export function getPanelWidthBounds(containerWidth: number, otherPanelsWidth = 0): PanelWidthBounds {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return {
      min: MIN_PANEL_WIDTH,
      max: Math.max(MIN_PANEL_WIDTH, DEFAULT_PANEL_WIDTH),
    };
  }
  const reserved = Number.isFinite(otherPanelsWidth) && otherPanelsWidth > 0 ? Math.floor(otherPanelsWidth) : 0;
  const available = Math.max(0, Math.floor(containerWidth) - reserved);
  const min = Math.min(MIN_PANEL_WIDTH, available);
  const max = Math.max(min, Math.floor(available - MIN_STAGE_WIDTH));
  return { min, max };
}

export function clampWidthToBounds(width: number, bounds: PanelWidthBounds): number {
  const candidate = Number.isFinite(width) ? width : DEFAULT_PANEL_WIDTH;
  return Math.round(Math.min(bounds.max, Math.max(bounds.min, candidate)));
}

export function clampPanelWidth(width: number, containerWidth: number, otherPanelsWidth = 0): number {
  const bounds = getPanelWidthBounds(containerWidth, otherPanelsWidth);
  return clampWidthToBounds(width, bounds);
}

/**
 * Resolve effective desktop panel widths and drag bounds for 0, 1, or 2 open panels
 * while enforcing MIN_STAGE_WIDTH and MIN_PANEL_WIDTH without overflowing the container.
 */
export function resolveDesktopPanelWidths(input: DesktopPanelLayoutInput): DesktopPanelLayout {
  const { voiceOpen, t3Open, preferredVoiceWidth, preferredT3Width } = input;
  const validContainer = Number.isFinite(input.containerWidth) && input.containerWidth > 0;
  const available = validContainer ? Math.floor(input.containerWidth) : 1280;
  const fallbackBounds: PanelWidthBounds = {
    min: MIN_PANEL_WIDTH,
    max: Math.max(MIN_PANEL_WIDTH, DEFAULT_PANEL_WIDTH),
  };

  if (!voiceOpen && !t3Open) {
    return {
      voiceWidth: 0,
      t3Width: 0,
      voiceBounds: validContainer ? getPanelWidthBounds(available) : fallbackBounds,
      t3Bounds: validContainer ? getPanelWidthBounds(available) : fallbackBounds,
      stageWidth: available,
    };
  }

  if (voiceOpen && !t3Open) {
    const voiceBounds = validContainer ? getPanelWidthBounds(available) : fallbackBounds;
    const voiceWidth = clampWidthToBounds(preferredVoiceWidth, voiceBounds);
    return {
      voiceWidth,
      t3Width: 0,
      voiceBounds,
      t3Bounds: validContainer ? getPanelWidthBounds(available, voiceWidth) : fallbackBounds,
      stageWidth: Math.max(0, available - voiceWidth),
    };
  }

  if (!voiceOpen && t3Open) {
    const t3Bounds = validContainer ? getPanelWidthBounds(available) : fallbackBounds;
    const t3Width = clampWidthToBounds(preferredT3Width, t3Bounds);
    return {
      voiceWidth: 0,
      t3Width,
      voiceBounds: validContainer ? getPanelWidthBounds(available, t3Width) : fallbackBounds,
      t3Bounds,
      stageWidth: Math.max(0, available - t3Width),
    };
  }

  // Both panels open simultaneously on desktop.
  const totalBudget = Math.max(0, available - MIN_STAGE_WIDTH);
  const rawVoice = Number.isFinite(preferredVoiceWidth) ? Math.round(preferredVoiceWidth) : DEFAULT_PANEL_WIDTH;
  const rawT3 = Number.isFinite(preferredT3Width) ? Math.round(preferredT3Width) : DEFAULT_PANEL_WIDTH;

  if (totalBudget >= MIN_PANEL_WIDTH * 2) {
    let voiceWidth = Math.max(MIN_PANEL_WIDTH, rawVoice);
    let t3Width = Math.max(MIN_PANEL_WIDTH, rawT3);

    if (voiceWidth + t3Width > totalBudget) {
      const distributable = totalBudget - MIN_PANEL_WIDTH * 2;
      const slackVoice = Math.max(0, voiceWidth - MIN_PANEL_WIDTH);
      const slackT3 = Math.max(0, t3Width - MIN_PANEL_WIDTH);
      const totalSlack = slackVoice + slackT3;
      if (totalSlack > 0) {
        voiceWidth = MIN_PANEL_WIDTH + Math.floor((slackVoice / totalSlack) * distributable);
        t3Width = totalBudget - voiceWidth;
      } else {
        voiceWidth = MIN_PANEL_WIDTH;
        t3Width = MIN_PANEL_WIDTH;
      }
    }

    const voiceBounds: PanelWidthBounds = {
      min: MIN_PANEL_WIDTH,
      max: Math.max(MIN_PANEL_WIDTH, totalBudget - t3Width),
    };
    const t3Bounds: PanelWidthBounds = {
      min: MIN_PANEL_WIDTH,
      max: Math.max(MIN_PANEL_WIDTH, totalBudget - voiceWidth),
    };

    return {
      voiceWidth,
      t3Width,
      voiceBounds,
      t3Bounds,
      stageWidth: Math.max(0, available - voiceWidth - t3Width),
    };
  }

  // Narrow desktop window (< MIN_STAGE_WIDTH + 2 * MIN_PANEL_WIDTH):
  // Keep a visible stage and split remaining space cleanly with zero horizontal overflow.
  const minStage = Math.min(MIN_STAGE_WIDTH, Math.floor(available * 0.34));
  const panelPool = Math.max(0, available - minStage);
  const weightVoice = Math.max(1, rawVoice);
  const weightT3 = Math.max(1, rawT3);
  const voiceWidth = Math.floor((panelPool * weightVoice) / (weightVoice + weightT3));
  const t3Width = Math.max(0, panelPool - voiceWidth);

  return {
    voiceWidth,
    t3Width,
    voiceBounds: { min: voiceWidth, max: voiceWidth },
    t3Bounds: { min: t3Width, max: t3Width },
    stageWidth: Math.max(0, available - voiceWidth - t3Width),
  };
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
  storageKey: string = VOICE_PANEL_WIDTH_STORAGE_KEY,
): number {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return DEFAULT_PANEL_WIDTH;
  try {
    const raw = target.getItem(storageKey);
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
  storageKey: string = VOICE_PANEL_WIDTH_STORAGE_KEY,
): void {
  if (!Number.isFinite(width)) return;
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(storageKey, String(Math.round(width)));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function nextPanelWidthForKeyInBounds(
  key: string,
  currentWidth: number,
  bounds: PanelWidthBounds,
  shiftKey = false,
): number | null {
  const step = shiftKey ? KEYBOARD_RESIZE_SHIFT_STEP : KEYBOARD_RESIZE_STEP;
  if (key === "ArrowLeft") {
    return clampWidthToBounds(currentWidth + step, bounds);
  }
  if (key === "ArrowRight") {
    return clampWidthToBounds(currentWidth - step, bounds);
  }
  return null;
}

export function nextPanelWidthForKey(
  key: string,
  currentWidth: number,
  containerWidth: number,
  shiftKey = false,
  otherPanelsWidth = 0,
): number | null {
  const bounds = getPanelWidthBounds(containerWidth, otherPanelsWidth);
  return nextPanelWidthForKeyInBounds(key, currentWidth, bounds, shiftKey);
}
