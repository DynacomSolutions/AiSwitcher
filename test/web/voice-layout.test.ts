import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { computeAuraLayout } from "../../apps/web/src/features/voice/aura-layout";

const repoRoot = join(import.meta.dir, "../..");
const voicePagePath = join(repoRoot, "apps/web/src/pages/voice.tsx");
const voiceAuraPath = join(repoRoot, "apps/web/src/features/voice/VoiceAuraCanvas.tsx");
const voiceChatFeedPath = join(repoRoot, "apps/web/src/features/voice/VoiceChatFeed.tsx");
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

describe("multi-agent voice aura spatial layout and flash-free resize contract", () => {
  const auraSource = readFileSync(voiceAuraPath, "utf8");

  test("centres a single agent orb and arranges 2+ agents into distinct non-overlapping positions", () => {
    const single = computeAuraLayout(1, 900, 760);
    expect(single).toHaveLength(1);
    expect(single[0].x).toBe(450);

    for (const [w, h] of [
      [360, 680],
      [640, 760],
      [1280, 800],
    ] as const) {
      for (const count of [2, 3, 4]) {
        const slots = computeAuraLayout(count, w, h);
        expect(slots).toHaveLength(count);
        for (let i = 0; i < slots.length; i++) {
          const s = slots[i];
          expect(s.baseRadius).toBeGreaterThanOrEqual(18);
          expect(s.x - s.baseRadius).toBeGreaterThan(0);
          expect(s.x + s.baseRadius).toBeLessThan(w);
          expect(s.y - s.baseRadius).toBeGreaterThan(0);
          expect(s.y + s.baseRadius).toBeLessThan(h);
          for (let j = i + 1; j < slots.length; j++) {
            const dist = Math.hypot(s.x - slots[j].x, s.y - slots[j].y);
            expect(dist).toBeGreaterThan(s.baseRadius + slots[j].baseRadius);
          }
        }
      }
    }

    // 2 agents form a balanced horizontal pair
    const pair = computeAuraLayout(2, 900, 760);
    expect(pair[0].y).toBeCloseTo(pair[1].y, 4);
    expect(pair[0].x).toBeLessThan(450);
    expect(pair[1].x).toBeGreaterThan(450);

    // 3 agents form a triangle (apex above two lower peers)
    const trio = computeAuraLayout(3, 900, 760);
    expect(trio[0].y).toBeLessThan(trio[1].y);
    expect(trio[1].y).toBeCloseTo(trio[2].y, 4);
  });

  test("synchronously paints immediately after buffer resize so drag-resize never flashes blank", () => {
    // ResizeObserver delegates directly to renderFrame, which calls syncCanvasBuffer then paints backdrop + orbs.
    expect(auraSource).toContain("const didResize = syncCanvasBuffer();");
    expect(auraSource).toContain("const onResize = () => {");
    expect(auraSource).toContain("renderFrame(performance.now(), false);");
    expect(auraSource).toContain("new ResizeObserver(onResize)");
  });
});

describe("voice chat feed modern bubble layout contract", () => {
  const feedSource = readFileSync(voiceChatFeedPath, "utf8");

  test("renders right-aligned user bubbles, left-aligned provider-tinted agent bubbles, and centred muted system pills", () => {
    expect(feedSource).toContain('data-chat-role="user"');
    expect(feedSource).toContain("flex flex-col items-end");
    expect(feedSource).toContain("rounded-2xl rounded-br-md");
    expect(feedSource).toContain('data-chat-role="assistant"');
    expect(feedSource).toContain("flex flex-col items-start");
    expect(feedSource).toContain("rounded-2xl rounded-bl-md");
    expect(feedSource).toContain("<ProviderIcon");
    expect(feedSource).toContain('data-chat-role="system"');
    expect(feedSource).toContain("flex justify-center");
    expect(feedSource).toContain("rounded-full border border-white/8");
  });
});
