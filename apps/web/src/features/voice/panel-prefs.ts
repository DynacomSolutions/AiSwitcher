import type { MicMode } from "./model";
import {
  DEFAULT_PANEL_WIDTH,
  loadSavedPanelWidth,
  MIN_PANEL_WIDTH,
  savePanelWidth,
  T3_PANEL_WIDTH_STORAGE_KEY,
  VOICE_PANEL_WIDTH_STORAGE_KEY,
  type StorageLike,
} from "./panel-resize";

export const VOICE_PANEL_PREFS_STORAGE_KEY = "ais.voice.panelPrefs";
export const VOICE_PANEL_PREFS_VERSION = 1;
export const MAX_SAVED_PANEL_WIDTH = 1600;

export type VoiceDrawerTab = "voice" | "t3";

export interface VoicePanelPreferences {
  voicePanelOpen: boolean;
  t3PanelOpen: boolean;
  voicePanelWidth: number;
  t3PanelWidth: number;
  drawerTab: VoiceDrawerTab;
  selectedEnvId: string;
  selectedThreadId: string;
  micMode: MicMode;
}

interface StoredVoicePanelPreferencesV1 extends VoicePanelPreferences {
  version: typeof VOICE_PANEL_PREFS_VERSION;
}

export const DEFAULT_VOICE_PANEL_PREFS: Readonly<VoicePanelPreferences> = Object.freeze({
  voicePanelOpen: true,
  t3PanelOpen: false,
  voicePanelWidth: DEFAULT_PANEL_WIDTH,
  t3PanelWidth: DEFAULT_PANEL_WIDTH,
  drawerTab: "voice",
  selectedEnvId: "",
  selectedThreadId: "",
  micMode: "open",
});

function defaultStorage(): StorageLike | null {
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

export function clampSavedPanelWidth(value: unknown, fallback: number = DEFAULT_PANEL_WIDTH): number {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return fallback;
  }
  return Math.round(Math.min(MAX_SAVED_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, numeric)));
}

function normalizeDrawerTab(value: unknown, fallback: VoiceDrawerTab = DEFAULT_VOICE_PANEL_PREFS.drawerTab): VoiceDrawerTab {
  return value === "voice" || value === "t3" ? value : fallback;
}

function normalizeMicMode(value: unknown, fallback: MicMode = DEFAULT_VOICE_PANEL_PREFS.micMode): MicMode {
  return value === "ptt" || value === "open" ? value : fallback;
}

function normalizeSelectionId(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

export function sanitizeVoicePanelPreferences(
  input: Partial<Record<keyof VoicePanelPreferences, unknown>> | null | undefined,
  fallback: VoicePanelPreferences = DEFAULT_VOICE_PANEL_PREFS,
): VoicePanelPreferences {
  if (!input || typeof input !== "object") {
    return { ...fallback };
  }
  return {
    voicePanelOpen: typeof input.voicePanelOpen === "boolean" ? input.voicePanelOpen : fallback.voicePanelOpen,
    t3PanelOpen: typeof input.t3PanelOpen === "boolean" ? input.t3PanelOpen : fallback.t3PanelOpen,
    voicePanelWidth:
      input.voicePanelWidth === undefined
        ? fallback.voicePanelWidth
        : clampSavedPanelWidth(input.voicePanelWidth, fallback.voicePanelWidth),
    t3PanelWidth:
      input.t3PanelWidth === undefined
        ? fallback.t3PanelWidth
        : clampSavedPanelWidth(input.t3PanelWidth, fallback.t3PanelWidth),
    drawerTab: normalizeDrawerTab(input.drawerTab, fallback.drawerTab),
    selectedEnvId: input.selectedEnvId === undefined ? fallback.selectedEnvId : normalizeSelectionId(input.selectedEnvId),
    selectedThreadId:
      input.selectedThreadId === undefined ? fallback.selectedThreadId : normalizeSelectionId(input.selectedThreadId),
    micMode: normalizeMicMode(input.micMode, fallback.micMode),
  };
}

function readLegacyWidths(storage: Pick<StorageLike, "getItem">): {
  hasLegacy: boolean;
  voicePanelWidth: number;
  t3PanelWidth: number;
} {
  let hasLegacy = false;
  try {
    hasLegacy =
      storage.getItem(VOICE_PANEL_WIDTH_STORAGE_KEY) !== null ||
      storage.getItem(T3_PANEL_WIDTH_STORAGE_KEY) !== null;
  } catch {
    return {
      hasLegacy: false,
      voicePanelWidth: DEFAULT_PANEL_WIDTH,
      t3PanelWidth: DEFAULT_PANEL_WIDTH,
    };
  }
  const voiceRaw = loadSavedPanelWidth(storage, VOICE_PANEL_WIDTH_STORAGE_KEY);
  const t3Raw = loadSavedPanelWidth(storage, T3_PANEL_WIDTH_STORAGE_KEY);
  return {
    hasLegacy,
    voicePanelWidth: clampSavedPanelWidth(voiceRaw, DEFAULT_PANEL_WIDTH),
    t3PanelWidth: clampSavedPanelWidth(t3Raw, DEFAULT_PANEL_WIDTH),
  };
}

export function loadVoicePanelPreferences(
  storage?: Pick<StorageLike, "getItem"> & Partial<Pick<StorageLike, "setItem">> | null,
): VoicePanelPreferences {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) {
    return { ...DEFAULT_VOICE_PANEL_PREFS };
  }

  const legacy = readLegacyWidths(target);
  const fallbackWithLegacy: VoicePanelPreferences = {
    ...DEFAULT_VOICE_PANEL_PREFS,
    voicePanelWidth: legacy.voicePanelWidth,
    t3PanelWidth: legacy.t3PanelWidth,
  };

  let raw: string | null = null;
  try {
    raw = target.getItem(VOICE_PANEL_PREFS_STORAGE_KEY);
  } catch {
    return fallbackWithLegacy;
  }

  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return sanitizeVoicePanelPreferences(
          parsed as Partial<Record<keyof VoicePanelPreferences, unknown>>,
          fallbackWithLegacy,
        );
      }
    } catch {
      // Fall through to legacy/defaults on corrupt JSON.
    }
  }

  if (legacy.hasLegacy && typeof target.setItem === "function") {
    saveVoicePanelPreferences(fallbackWithLegacy, target as Pick<StorageLike, "setItem">);
  }

  return fallbackWithLegacy;
}

export function saveVoicePanelPreferences(
  prefs: VoicePanelPreferences,
  storage?: Pick<StorageLike, "setItem"> | null,
): void {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return;
  const sanitized = sanitizeVoicePanelPreferences(prefs);
  const payload: StoredVoicePanelPreferencesV1 = {
    version: VOICE_PANEL_PREFS_VERSION,
    ...sanitized,
  };
  try {
    target.setItem(VOICE_PANEL_PREFS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  savePanelWidth(sanitized.voicePanelWidth, target, VOICE_PANEL_WIDTH_STORAGE_KEY);
  savePanelWidth(sanitized.t3PanelWidth, target, T3_PANEL_WIDTH_STORAGE_KEY);
}
