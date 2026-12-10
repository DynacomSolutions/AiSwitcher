import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  clampSavedPanelWidth,
  DEFAULT_VOICE_PANEL_PREFS,
  loadVoicePanelPreferences,
  MAX_SAVED_PANEL_WIDTH,
  sanitizeVoicePanelPreferences,
  saveVoicePanelPreferences,
  VOICE_PANEL_PREFS_STORAGE_KEY,
  VOICE_PANEL_PREFS_VERSION,
} from "../../apps/web/src/features/voice/panel-prefs";
import {
  DEFAULT_PANEL_WIDTH,
  MIN_PANEL_WIDTH,
  T3_PANEL_WIDTH_STORAGE_KEY,
  VOICE_PANEL_WIDTH_STORAGE_KEY,
} from "../../apps/web/src/features/voice/panel-resize";

const repoRoot = join(import.meta.dir, "../..");
const voicePagePath = join(repoRoot, "apps/web/src/pages/voice.tsx");

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("voice panel preferences store", () => {
  test("returns defaults when storage is empty, missing, or throws", () => {
    expect(loadVoicePanelPreferences(createMemoryStorage())).toEqual(DEFAULT_VOICE_PANEL_PREFS);
    expect(loadVoicePanelPreferences(null)).toEqual(DEFAULT_VOICE_PANEL_PREFS);

    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadVoicePanelPreferences(throwingStorage)).toEqual(DEFAULT_VOICE_PANEL_PREFS);
    expect(() => saveVoicePanelPreferences(DEFAULT_VOICE_PANEL_PREFS, null)).not.toThrow();
    expect(() => saveVoicePanelPreferences(DEFAULT_VOICE_PANEL_PREFS, throwingStorage)).not.toThrow();
  });

  test("writes and reads all panel layout preferences and mirrors legacy width keys", () => {
    const storage = createMemoryStorage();
    const prefs = {
      voicePanelOpen: false,
      t3PanelOpen: true,
      voicePanelWidth: 452.6,
      t3PanelWidth: 518.2,
      drawerTab: "t3" as const,
      selectedEnvId: "env-local",
      selectedThreadId: "thread-123",
      micMode: "ptt" as const,
      debugOpen: true,
    };

    saveVoicePanelPreferences(prefs, storage);

    const raw = storage.getItem(VOICE_PANEL_PREFS_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(parsed.version).toBe(VOICE_PANEL_PREFS_VERSION);
    expect(storage.getItem(VOICE_PANEL_WIDTH_STORAGE_KEY)).toBe("453");
    expect(storage.getItem(T3_PANEL_WIDTH_STORAGE_KEY)).toBe("518");

    expect(loadVoicePanelPreferences(storage)).toEqual({
      voicePanelOpen: false,
      t3PanelOpen: true,
      voicePanelWidth: 453,
      t3PanelWidth: 518,
      drawerTab: "t3",
      selectedEnvId: "env-local",
      selectedThreadId: "thread-123",
      micMode: "ptt",
      debugOpen: true,
    });
  });

  test("persists debugOpen, accepts the debug drawer tab and rejects malformed values", () => {
    expect(DEFAULT_VOICE_PANEL_PREFS.debugOpen).toBe(false);
    expect(sanitizeVoicePanelPreferences({ drawerTab: "debug" }).drawerTab).toBe("debug");
    expect(sanitizeVoicePanelPreferences({ debugOpen: "yes" as unknown as boolean }).debugOpen).toBe(false);
    expect(sanitizeVoicePanelPreferences({ debugOpen: true }).debugOpen).toBe(true);
    const storage = createMemoryStorage();
    saveVoicePanelPreferences({ ...DEFAULT_VOICE_PANEL_PREFS, drawerTab: "debug", debugOpen: true }, storage);
    const loaded = loadVoicePanelPreferences(storage);
    expect(loaded.drawerTab).toBe("debug");
    expect(loaded.debugOpen).toBe(true);
  });

  test("validates and clamps panel widths and rejects malformed field values", () => {
    expect(clampSavedPanelWidth(120)).toBe(MIN_PANEL_WIDTH);
    expect(clampSavedPanelWidth(MAX_SAVED_PANEL_WIDTH + 500)).toBe(MAX_SAVED_PANEL_WIDTH);
    expect(clampSavedPanelWidth(0)).toBe(DEFAULT_PANEL_WIDTH);
    expect(clampSavedPanelWidth(-200)).toBe(DEFAULT_PANEL_WIDTH);
    expect(clampSavedPanelWidth(Number.NaN)).toBe(DEFAULT_PANEL_WIDTH);
    expect(clampSavedPanelWidth("not-a-number")).toBe(DEFAULT_PANEL_WIDTH);
    expect(clampSavedPanelWidth("490.4")).toBe(490);

    const sanitized = sanitizeVoicePanelPreferences({
      voicePanelOpen: "yes" as unknown as boolean,
      t3PanelOpen: 1 as unknown as boolean,
      voicePanelWidth: 99,
      t3PanelWidth: 99999,
      drawerTab: "invalid" as unknown as "voice",
      selectedEnvId: "  env-a  ",
      selectedThreadId: 42 as unknown as string,
    });
    expect(sanitized).toEqual({
      voicePanelOpen: DEFAULT_VOICE_PANEL_PREFS.voicePanelOpen,
      t3PanelOpen: DEFAULT_VOICE_PANEL_PREFS.t3PanelOpen,
      voicePanelWidth: MIN_PANEL_WIDTH,
      t3PanelWidth: MAX_SAVED_PANEL_WIDTH,
      drawerTab: "voice",
      selectedEnvId: "env-a",
      selectedThreadId: "",
      micMode: DEFAULT_VOICE_PANEL_PREFS.micMode,
      debugOpen: DEFAULT_VOICE_PANEL_PREFS.debugOpen,
    });
  });

  test("migrates legacy width keys seamlessly when unified prefs key is missing", () => {
    const storage = createMemoryStorage({
      [VOICE_PANEL_WIDTH_STORAGE_KEY]: "460",
      [T3_PANEL_WIDTH_STORAGE_KEY]: "510",
    });

    const loaded = loadVoicePanelPreferences(storage);
    expect(loaded).toEqual({
      ...DEFAULT_VOICE_PANEL_PREFS,
      voicePanelWidth: 460,
      t3PanelWidth: 510,
    });

    // Migration persists the unified v1 record so future loads read it directly.
    const migratedRaw = storage.getItem(VOICE_PANEL_PREFS_STORAGE_KEY);
    expect(migratedRaw).not.toBeNull();
    expect(JSON.parse(migratedRaw!)).toEqual({
      version: VOICE_PANEL_PREFS_VERSION,
      ...DEFAULT_VOICE_PANEL_PREFS,
      voicePanelWidth: 460,
      t3PanelWidth: 510,
    });
  });

  test("falls back to legacy widths and defaults when stored JSON is corrupt or partial", () => {
    const corruptStorage = createMemoryStorage({
      [VOICE_PANEL_PREFS_STORAGE_KEY]: "{bad-json",
      [VOICE_PANEL_WIDTH_STORAGE_KEY]: "444",
    });
    expect(loadVoicePanelPreferences(corruptStorage)).toEqual({
      ...DEFAULT_VOICE_PANEL_PREFS,
      voicePanelWidth: 444,
      t3PanelWidth: DEFAULT_PANEL_WIDTH,
    });

    const partialStorage = createMemoryStorage({
      [VOICE_PANEL_PREFS_STORAGE_KEY]: JSON.stringify({
        voicePanelOpen: false,
        t3PanelOpen: true,
      }),
      [T3_PANEL_WIDTH_STORAGE_KEY]: "505",
    });
    expect(loadVoicePanelPreferences(partialStorage)).toEqual({
      ...DEFAULT_VOICE_PANEL_PREFS,
      voicePanelOpen: false,
      t3PanelOpen: true,
      t3PanelWidth: 505,
    });
  });
});

describe("voice page panel persistence wiring", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");

  test("initialises panel preferences synchronously via lazy useState and persists on change", () => {
    expect(voiceSource).toContain("useState<VoicePanelPreferences>(() => loadVoicePanelPreferences())");
    expect(voiceSource).toContain("saveVoicePanelPreferences(next)");
  });
});
