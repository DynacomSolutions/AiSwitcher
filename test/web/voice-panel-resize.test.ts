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
  savePanelWidth,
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
});

describe("voice panel width persistence", () => {
  test("saves and loads valid widths via storage", () => {
    const storage = createMemoryStorage();
    expect(loadSavedPanelWidth(storage)).toBe(DEFAULT_PANEL_WIDTH);

    savePanelWidth(512.4, storage);
    expect(storage.getItem(VOICE_PANEL_WIDTH_STORAGE_KEY)).toBe("512");
    expect(loadSavedPanelWidth(storage)).toBe(512);
  });

  test("ignores invalid or too-small stored values", () => {
    expect(loadSavedPanelWidth(createMemoryStorage({ [VOICE_PANEL_WIDTH_STORAGE_KEY]: "not-a-number" }))).toBe(
      DEFAULT_PANEL_WIDTH,
    );
    expect(loadSavedPanelWidth(createMemoryStorage({ [VOICE_PANEL_WIDTH_STORAGE_KEY]: "100" }))).toBe(
      DEFAULT_PANEL_WIDTH,
    );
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

  test("exposes accessible vertical separator on desktop only while preserving mobile full-width drawer", () => {
    expect(voiceSource).toContain('role="separator"');
    expect(voiceSource).toContain('aria-orientation="vertical"');
    expect(voiceSource).toContain('aria-label="Resize thread panel"');
    expect(voiceSource).toContain("cursor-col-resize");
    expect(voiceSource).toContain("md:w-[var(--voice-panel-width)]");
    expect(voiceSource).toContain("fixed inset-0 z-50 flex h-dvh w-full flex-col");
  });
});
