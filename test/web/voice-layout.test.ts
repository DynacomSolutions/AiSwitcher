import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../..");
const voicePagePath = join(repoRoot, "apps/web/src/pages/voice.tsx");
const appShellPath = join(repoRoot, "apps/web/src/components/layout/app-shell.tsx");

describe("voice mobile viewport fit layout contract", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");
  const appShellSource = readFileSync(appShellPath, "utf8");

  test("VoicePage fills its parent main container instead of exceeding viewport below TopBar", () => {
    // Regression guard: using h-dvh on VoicePage inside <main> below the 56px TopBar
    // makes VoicePage 56px taller than <main> and clips the bottom Connect dock.
    expect(voiceSource).toMatch(/data-slot="voice-stage"[^>]*className="[^"]*\bh-full\b[^"]*\bmin-h-0\b[^"]*\bflex-1\b[^"]*\boverflow-hidden\b/);
    expect(voiceSource).not.toMatch(/data-slot="voice-stage"[^>]*\bh-dvh\b/);
  });

  test("AppShell locks fullBleed routes to h-dvh with flex-1 min-h-0 main (no 100vh overflow)", () => {
    expect(appShellSource).toContain('fullBleed ? "h-dvh overflow-hidden" : "min-h-full"');
    expect(appShellSource).toContain('fullBleed ? "flex min-h-0 flex-col overflow-hidden p-0" : "p-4 md:p-6"');
    expect(appShellSource).not.toContain("h-[calc(100vh-3.5rem)]");
  });

  test("VoicePage footer keeps Connect dock above safe-area-inset-bottom and wraps cleanly", () => {
    expect(voiceSource).toContain("pb-[max(1rem,env(safe-area-inset-bottom))]");
    expect(voiceSource).toMatch(/data-slot="voice-control-dock"[^>]*className="[^"]*\bmax-w-full\b[^"]*\bflex-wrap\b/);
  });

  test("VoicePage error banner and live caption are height-bounded so they never push the dock off-screen", () => {
    expect(voiceSource).toMatch(/role="alert"[^>]*className="[^"]*\bmax-h-24\b[^"]*\boverflow-y-auto\b/);
    expect(voiceSource).toContain("min-w-0 flex-1 leading-relaxed break-words");
  });

  test("VoicePage live caption spans wide on desktop while remaining height-bounded on mobile with read-aloud highlight slots", () => {
    expect(voiceSource).toContain("max-w-5xl");
    expect(voiceSource).toMatch(
      /data-slot="voice-live-caption"[^>]*className="[^"]*\bw-full\b[^"]*\bmax-h-24\b[^"]*\boverflow-y-auto\b[^"]*\bsm:max-h-32\b[^"]*\bmd:max-h-52\b[^"]*\blg:max-h-60\b/,
    );
    expect(voiceSource).toContain('data-slot="voice-caption-spoken"');
    expect(voiceSource).toContain('data-slot="voice-caption-active"');
    expect(voiceSource).toContain('data-slot="voice-caption-upcoming"');
  });
});
