import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  clampPanelWidth,
  DEFAULT_PANEL_WIDTH,
  getPanelWidthBounds,
  KEYBOARD_RESIZE_SHIFT_STEP,
  KEYBOARD_RESIZE_STEP,
  loadSavedPanelWidth,
  MIN_PANEL_WIDTH,
  MIN_STAGE_WIDTH,
  nextPanelWidthForKey,
  nextPanelWidthForKeyInBounds,
  resolveDesktopPanelWidths,
  savePanelWidth,
  storageKeyForPanel,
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

describe("voice panel resize math", () => {
  test("computes min and max bounds respecting both MIN_PANEL_WIDTH and MIN_STAGE_WIDTH", () => {
    expect(getPanelWidthBounds(1040)).toEqual({
      min: MIN_PANEL_WIDTH,
      max: 1040 - MIN_STAGE_WIDTH,
    });
    expect(getPanelWidthBounds(800)).toEqual({
      min: MIN_PANEL_WIDTH,
      max: 800 - MIN_STAGE_WIDTH,
    });
  });

  test("clamps panel width within bounds for wide and narrow containers", () => {
    expect(clampPanelWidth(500, 1040)).toBe(500);
    expect(clampPanelWidth(120, 1040)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(900, 1040)).toBe(1040 - MIN_STAGE_WIDTH);

    // When container narrows below preferred width, panel clamps so stage stays >= MIN_STAGE_WIDTH.
    const preferred = 560;
    expect(clampPanelWidth(preferred, 800)).toBe(440);
    // When container widens back, the preserved preferred width applies again.
    expect(clampPanelWidth(preferred, 1040)).toBe(560);
  });

  test("handles containers narrower than MIN_PANEL_WIDTH + MIN_STAGE_WIDTH without overflowing", () => {
    expect(getPanelWidthBounds(600)).toEqual({ min: MIN_PANEL_WIDTH, max: MIN_PANEL_WIDTH });
    expect(clampPanelWidth(500, 600)).toBe(MIN_PANEL_WIDTH);
    expect(clampPanelWidth(500, 280)).toBe(280);
  });

  test("falls back to DEFAULT_PANEL_WIDTH on non-finite inputs", () => {
    expect(clampPanelWidth(Number.NaN, 1040)).toBe(DEFAULT_PANEL_WIDTH);
    expect(getPanelWidthBounds(0)).toEqual({
      min: MIN_PANEL_WIDTH,
      max: DEFAULT_PANEL_WIDTH,
    });
  });

  test("supports keyboard resizing with ArrowLeft, ArrowRight, and Shift modifier", () => {
    expect(nextPanelWidthForKey("ArrowLeft", 384, 1040, false)).toBe(384 + KEYBOARD_RESIZE_STEP);
    expect(nextPanelWidthForKey("ArrowRight", 384, 1040, false)).toBe(384 - KEYBOARD_RESIZE_STEP);
    expect(nextPanelWidthForKey("ArrowLeft", 384, 1040, true)).toBe(384 + KEYBOARD_RESIZE_SHIFT_STEP);
    expect(nextPanelWidthForKey("ArrowRight", 384, 1040, true)).toBe(MIN_PANEL_WIDTH);
    expect(nextPanelWidthForKey("ArrowLeft", 670, 1040, true)).toBe(1040 - MIN_STAGE_WIDTH);
    expect(nextPanelWidthForKey("Enter", 384, 1040, false)).toBeNull();
  });

  test("resolves 0, 1, and 2 independent desktop panels cleanly without overflow", () => {
    // Stage only
    const none = resolveDesktopPanelWidths({
      containerWidth: 1280,
      voiceOpen: false,
      t3Open: false,
      preferredVoiceWidth: 420,
      preferredT3Width: 400,
    });
    expect(none.voiceWidth).toBe(0);
    expect(none.t3Width).toBe(0);
    expect(none.stageWidth).toBe(1280);

    // Voice chat only
    const voiceOnly = resolveDesktopPanelWidths({
      containerWidth: 1280,
      voiceOpen: true,
      t3Open: false,
      preferredVoiceWidth: 420,
      preferredT3Width: 400,
    });
    expect(voiceOnly.voiceWidth).toBe(420);
    expect(voiceOnly.t3Width).toBe(0);
    expect(voiceOnly.stageWidth).toBe(860);

    // T3 thread only
    const t3Only = resolveDesktopPanelWidths({
      containerWidth: 1280,
      voiceOpen: false,
      t3Open: true,
      preferredVoiceWidth: 420,
      preferredT3Width: 460,
    });
    expect(t3Only.voiceWidth).toBe(0);
    expect(t3Only.t3Width).toBe(460);
    expect(t3Only.stageWidth).toBe(820);

    // Both panels open side-by-side at 1440px
    const bothWide = resolveDesktopPanelWidths({
      containerWidth: 1440,
      voiceOpen: true,
      t3Open: true,
      preferredVoiceWidth: 400,
      preferredT3Width: 440,
    });
    expect(bothWide.voiceWidth).toBe(400);
    expect(bothWide.t3Width).toBe(440);
    expect(bothWide.stageWidth).toBe(600);
    expect(bothWide.voiceBounds).toEqual({
      min: MIN_PANEL_WIDTH,
      max: 1440 - MIN_STAGE_WIDTH - 440,
    });
    expect(bothWide.t3Bounds).toEqual({
      min: MIN_PANEL_WIDTH,
      max: 1440 - MIN_STAGE_WIDTH - 400,
    });
    expect(nextPanelWidthForKeyInBounds("ArrowLeft", bothWide.t3Width, bothWide.t3Bounds, false)).toBe(
      440 + KEYBOARD_RESIZE_STEP,
    );
  });

  test("clamps both open panels on narrow desktop windows and preserves MIN_STAGE_WIDTH", () => {
    // 1040px with preferred 500 + 500 -> budget is 1040 - 360 = 680 -> each clamps to 340
    const squeezed = resolveDesktopPanelWidths({
      containerWidth: 1040,
      voiceOpen: true,
      t3Open: true,
      preferredVoiceWidth: 500,
      preferredT3Width: 500,
    });
    expect(squeezed.stageWidth).toBeGreaterThanOrEqual(MIN_STAGE_WIDTH);
    expect(squeezed.voiceWidth).toBeGreaterThanOrEqual(MIN_PANEL_WIDTH);
    expect(squeezed.t3Width).toBeGreaterThanOrEqual(MIN_PANEL_WIDTH);
    expect(squeezed.voiceWidth + squeezed.t3Width + squeezed.stageWidth).toBe(1040);

    // Very narrow desktop (840px < MIN_STAGE_WIDTH + 2*MIN_PANEL_WIDTH): never overflows
    const veryNarrow = resolveDesktopPanelWidths({
      containerWidth: 840,
      voiceOpen: true,
      t3Open: true,
      preferredVoiceWidth: 420,
      preferredT3Width: 420,
    });
    expect(veryNarrow.voiceWidth + veryNarrow.t3Width + veryNarrow.stageWidth).toBe(840);
    expect(veryNarrow.stageWidth).toBeGreaterThan(200);
  });
});

describe("voice panel width persistence", () => {
  test("saves and loads valid widths independently for voice chat and T3 thread panels", () => {
    const storage = createMemoryStorage();
    expect(loadSavedPanelWidth(storage)).toBe(DEFAULT_PANEL_WIDTH);
    expect(loadSavedPanelWidth(storage, T3_PANEL_WIDTH_STORAGE_KEY)).toBe(DEFAULT_PANEL_WIDTH);

    savePanelWidth(512.4, storage, storageKeyForPanel("voice"));
    savePanelWidth(440.2, storage, storageKeyForPanel("t3"));
    expect(storage.getItem(VOICE_PANEL_WIDTH_STORAGE_KEY)).toBe("512");
    expect(storage.getItem(T3_PANEL_WIDTH_STORAGE_KEY)).toBe("440");
    expect(loadSavedPanelWidth(storage, VOICE_PANEL_WIDTH_STORAGE_KEY)).toBe(512);
    expect(loadSavedPanelWidth(storage, T3_PANEL_WIDTH_STORAGE_KEY)).toBe(440);
  });

  test("ignores invalid or too-small stored values", () => {
    expect(loadSavedPanelWidth(createMemoryStorage({ [VOICE_PANEL_WIDTH_STORAGE_KEY]: "not-a-number" }))).toBe(
      DEFAULT_PANEL_WIDTH,
    );
    expect(loadSavedPanelWidth(createMemoryStorage({ [VOICE_PANEL_WIDTH_STORAGE_KEY]: "100" }))).toBe(
      DEFAULT_PANEL_WIDTH,
    );
    expect(
      loadSavedPanelWidth(createMemoryStorage({ [T3_PANEL_WIDTH_STORAGE_KEY]: "200" }), T3_PANEL_WIDTH_STORAGE_KEY),
    ).toBe(DEFAULT_PANEL_WIDTH);
  });

  test("guards safely against missing or throwing storage (SSR / private mode)", () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadSavedPanelWidth(null)).toBe(DEFAULT_PANEL_WIDTH);
    expect(loadSavedPanelWidth(throwingStorage)).toBe(DEFAULT_PANEL_WIDTH);
    expect(() => savePanelWidth(480, null)).not.toThrow();
    expect(() => savePanelWidth(480, throwingStorage)).not.toThrow();
  });
});

describe("voice panel resize markup contract", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");

  test("exposes independent desktop panels with accessible vertical separators while preserving mobile full-width drawer", () => {
    expect(voiceSource).toContain('role="separator"');
    expect(voiceSource).toContain('aria-orientation="vertical"');
    expect(voiceSource).toContain('aria-label="Resize voice chat panel"');
    expect(voiceSource).toContain('aria-label="Resize T3 thread panel"');
    expect(voiceSource).toContain("cursor-col-resize");
    expect(voiceSource).toContain("md:w-[var(--voice-panel-width)]");
    expect(voiceSource).toContain("md:w-[var(--t3-panel-width)]");
    expect(voiceSource).toContain('data-slot="voice-chat-toggle"');
    expect(voiceSource).toContain('data-slot="t3-thread-toggle"');
    expect(voiceSource).toContain("fixed inset-0 z-50 flex h-dvh w-full flex-col bg-[#090a0f] md:hidden");
  });
});
