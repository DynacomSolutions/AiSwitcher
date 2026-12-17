import {
  createDefaultAgents,
  defaultPaletteForProvider,
  normalizeVoiceForProvider,
  type MicMode,
  type VoiceAgentSlot,
} from "./model";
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

export type VoiceDrawerTab = "voice" | "t3" | "debug";

export interface VoicePanelPreferences {
  voicePanelOpen: boolean;
  t3PanelOpen: boolean;
  voicePanelWidth: number;
  t3PanelWidth: number;
  drawerTab: VoiceDrawerTab;
  selectedEnvId: string;
  selectedThreadId: string;
  micMode: MicMode;
  /** Live Voice Debug Drawer visibility (desktop footer toggle and mobile drawer tab). */
  debugOpen: boolean;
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
  debugOpen: false,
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
  return value === "voice" || value === "t3" || value === "debug" ? value : fallback;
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
    debugOpen: typeof input.debugOpen === "boolean" ? input.debugOpen : fallback.debugOpen,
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

export const VOICE_SAVED_AGENTS_STORAGE_KEY = "ais.voice.savedAgents";
export const VOICE_SAVED_AGENTS_VERSION = 1;

function isVoiceProviderId(value: unknown): value is VoiceAgentSlot["provider"] {
  return value === "grok" || value === "gemini" || value === "codex" || value === "claude" || value === "personaplex";
}

export function sanitizeSavedVoiceAgents(raw: unknown): VoiceAgentSlot[] | null {
  if (!Array.isArray(raw)) return null;
  const out: VoiceAgentSlot[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!id || !name || seenIds.has(id) || !isVoiceProviderId(rec.provider)) continue;
    const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : "";
    if (!model) continue;
    const voice = normalizeVoiceForProvider(
      rec.provider,
      typeof rec.voice === "string" ? rec.voice : undefined,
    );
    const paletteId =
      typeof rec.paletteId === "string" && rec.paletteId.trim()
        ? rec.paletteId.trim()
        : defaultPaletteForProvider(rec.provider);
    const app = typeof rec.app === "string" && rec.app.trim() ? rec.app.trim() : undefined;
    const customPrompt =
      typeof rec.customPrompt === "string" && rec.customPrompt.trim()
        ? rec.customPrompt.trim()
        : undefined;
    seenIds.add(id);
    out.push({
      id,
      name,
      provider: rec.provider,
      model,
      voice,
      paletteId,
      ...(app ? { app } : {}),
      ...(customPrompt ? { customPrompt } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

export function loadSavedVoiceAgents(
  storage?: Pick<StorageLike, "getItem"> | null,
): VoiceAgentSlot[] {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return createDefaultAgents();
  try {
    const raw = target.getItem(VOICE_SAVED_AGENTS_STORAGE_KEY);
    if (!raw) return createDefaultAgents();
    const parsed: unknown = JSON.parse(raw);
    const list =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { agents?: unknown }).agents
        : parsed;
    return sanitizeSavedVoiceAgents(list) ?? createDefaultAgents();
  } catch {
    return createDefaultAgents();
  }
}

export function saveVoiceAgents(
  agents: readonly VoiceAgentSlot[],
  storage?: Pick<StorageLike, "setItem"> | null,
): void {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return;
  const sanitized = sanitizeSavedVoiceAgents(agents);
  if (!sanitized) return;
  try {
    target.setItem(
      VOICE_SAVED_AGENTS_STORAGE_KEY,
      JSON.stringify({ version: VOICE_SAVED_AGENTS_VERSION, agents: sanitized }),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
