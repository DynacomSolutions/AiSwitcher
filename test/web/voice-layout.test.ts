import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { computeAuraLayout } from "../../apps/web/src/features/voice/aura-layout";
import {
  isAgentActiveInRoom,
  isInterruptedTranscriptItem,
  providerSupportsVoicePreview,
  selectActiveAuraAgents,
} from "../../apps/web/src/features/voice/model";
import {
  computeSpeakingVisualiserBars,
  computeThinkingRipples,
  orbStateCue,
  sampleAudioRms,
} from "../../apps/web/src/features/voice/orb-visuals";

const repoRoot = join(import.meta.dir, "../..");
const voicePagePath = join(repoRoot, "apps/web/src/pages/voice.tsx");
const voiceAuraPath = join(repoRoot, "apps/web/src/features/voice/VoiceAuraCanvas.tsx");
const voiceCallModalPath = join(repoRoot, "apps/web/src/features/voice/VoiceCallModal.tsx");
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

  test("VoicePage footer keeps Connect dock above safe-area-inset-bottom with a static centred mic control", () => {
    expect(voiceSource).toContain("pb-[max(1rem,env(safe-area-inset-bottom))]");
    expect(voiceSource).toMatch(/data-slot="voice-control-dock"[^>]*className="[^"]*\bgrid\b[^"]*\bgrid-cols-\[minmax\(0,1fr\)_auto_minmax\(0,1fr\)\]/);
    expect(voiceSource).toContain('data-slot="voice-mic-control"');
  });

  test("VoicePage error banner and live caption are height-bounded so they never push the dock off-screen", () => {
    expect(voiceSource).toMatch(/role="alert"[^>]*className="[^"]*\bmax-h-24\b[^"]*\boverflow-y-auto\b/);
    expect(voiceSource).toContain("min-w-0 flex-1 leading-relaxed break-words");
  });

  test("VoicePage live caption is borderless, spans wide on desktop, and allows 4-5+ lines on mobile with read-aloud highlight slots", () => {
    expect(voiceSource).toContain("max-w-5xl");
    expect(voiceSource).toMatch(
      /data-slot="voice-live-caption"[^>]*className="[^"]*\bw-full\b[^"]*\bmax-h-44\b[^"]*\boverflow-y-auto\b[^"]*\bborder-0\b[^"]*\bbg-transparent\b[^"]*\bshadow-none\b[^"]*\bsm:max-h-48\b[^"]*\bmd:max-h-56\b[^"]*\blg:max-h-64\b/,
    );
    expect(voiceSource).not.toMatch(/data-slot="voice-live-caption"[^>]*\bborder-white\b/);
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

describe("active-only voice aura orb filtering", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");
  const auraSource = readFileSync(voiceAuraPath, "utf8");

  test("excludes idle and error agents from the canvas orb list while keeping active room agents", () => {
    expect(isAgentActiveInRoom("idle")).toBe(false);
    expect(isAgentActiveInRoom("error")).toBe(false);
    expect(isAgentActiveInRoom(undefined)).toBe(false);
    expect(isAgentActiveInRoom("connecting")).toBe(true);
    expect(isAgentActiveInRoom("listening")).toBe(true);
    expect(isAgentActiveInRoom("thinking")).toBe(true);
    expect(isAgentActiveInRoom("speaking")).toBe(true);

    const mixed = [
      { id: "grok", name: "Grok Eve", state: "listening" as const },
      { id: "gemini", name: "Gemini Live", state: "idle" as const },
      { id: "codex", name: "Codex Voice", state: "speaking" as const },
      { id: "broken", name: "Errored", state: "error" as const },
    ];
    expect(selectActiveAuraAgents(mixed).map((a) => a.id)).toEqual(["grok", "codex"]);

    // 0 active agents -> empty list so canvas renders a single calm standby orb
    const allIdle = [
      { id: "grok", name: "Grok Eve", state: "idle" as const },
      { id: "gemini", name: "Gemini Live", state: "idle" as const },
      { id: "codex", name: "Codex Voice", state: "idle" as const },
    ];
    expect(selectActiveAuraAgents(allIdle)).toEqual([]);
  });

  test("VoicePage maps only joinedAgents into VoiceAuraCanvas and VoiceAuraCanvas filters via selectActiveAuraAgents", () => {
    expect(voiceSource).not.toContain("joinedAgents.length > 0 ? joinedAgents : agents");
    expect(voiceSource).toContain("joinedAgents.map((a) => ({");
    expect(auraSource).toContain("selectActiveAuraAgents");
  });
});

describe("voice chat feed flat minimal layout contract", () => {
  const feedSource = readFileSync(voiceChatFeedPath, "utf8");

  test("renders borderless right-aligned user text, flat borderless agent surfaces with un-outlined icons and muted model text, and flat centred system text", () => {
    expect(feedSource).toContain('data-chat-role="user"');
    expect(feedSource).toContain("items-end");
    expect(feedSource).not.toContain("rounded-2xl rounded-br-md");
    expect(feedSource).not.toContain("border-sky-");
    expect(feedSource).not.toContain("bg-sky-");
    expect(feedSource).toContain('data-chat-role="assistant"');
    expect(feedSource).toContain("items-start");
    expect(feedSource).not.toContain("borderColor:");
    expect(feedSource).not.toContain("rounded-full border");
    expect(feedSource).toContain("<ProviderIcon");
    expect(feedSource).toContain("bare");
    expect(feedSource).toContain('className="h-5 w-5"');
    expect(feedSource).toContain('data-chat-role="system"');
    expect(feedSource).toContain("flex justify-center");
    expect(feedSource).not.toContain("rounded-full border border-white/8");
  });
});

describe("voice call-app flow and Direct/Group removal contract", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");
  const modalSource = readFileSync(voiceCallModalPath, "utf8");

  test("removes Direct/Group toggle, static bottom roster strip, and Call All / Join all", () => {
    expect(voiceSource).not.toContain("handleToggleRoomMode");
    expect(voiceSource).not.toContain("roomModeLabel");
    expect(voiceSource).not.toContain("Join all");
    expect(voiceSource).not.toContain("Call All");
    expect(voiceSource).not.toContain('aria-label="Session voice agents"');
    // Automatic 1-on-1 vs group call derivation from live agent count
    expect(voiceSource).toContain('joinedAgents.length >= 2 ? "round-table" : "direct"');
  });

  test("exposes a single Add/Remove roster button and red End Call control without separate Call or Remove buttons", () => {
    expect(voiceSource).not.toContain('data-slot="voice-call-button"');
    expect(voiceSource).not.toContain('data-slot="voice-room-remove-button"');
    expect(voiceSource).toContain('data-slot="voice-end-call-button"');
    expect(voiceSource).toContain('data-slot="voice-room-add-button"');
    expect(voiceSource).toContain('data-slot="voice-mic-control"');
    expect(voiceSource).toContain("<VoiceCallModal");
  });

  test("VoiceCallModal acts as an immediate room roster popup with New Agent, Edit, and Delete actions", () => {
    expect(modalSource).toContain('data-slot="voice-call-modal"');
    expect(modalSource).toContain('data-slot="voice-call-agent-list"');
    expect(modalSource).toContain('type="checkbox"');
    expect(modalSource).toContain('data-slot="voice-call-new-agent-toggle"');
    expect(modalSource).toContain('data-slot="voice-call-new-agent-form"');
    expect(modalSource).toContain('data-slot="voice-call-save-agent"');
    expect(modalSource).toContain('data-slot="voice-call-edit-agent"');
    expect(modalSource).toContain('data-slot="voice-call-delete-agent"');
    expect(modalSource).not.toContain('data-slot="voice-call-submit"');
    expect(modalSource).not.toContain("Start Call");
    expect(modalSource).not.toContain("Add to Call");
    expect(modalSource).toContain("In room");
    expect(modalSource).toContain("onJoinAgent");
    expect(modalSource).toContain("onLeaveAgent");
  });

  test("VoiceCallModal supports voice preview controls across all voice providers including Claude via GET /api/voice/preview", async () => {
    expect(providerSupportsVoicePreview("claude")).toBe(true);
    expect(providerSupportsVoicePreview("personaplex")).toBe(true);
    expect(providerSupportsVoicePreview("grok")).toBe(true);
    expect(providerSupportsVoicePreview("gemini")).toBe(true);
    expect(providerSupportsVoicePreview("codex")).toBe(true);
    expect(modalSource).toContain("providerSupportsVoicePreview(provider)");
    expect(modalSource).not.toContain("startClaudeWebRtcPreview");
    expect(modalSource).not.toContain("claude-webrtc-preview");
    expect(modalSource).toContain("getVoicePreview: api.getVoicePreview");
    expect(modalSource).toContain("fetchAndPlayVoicePreviewAudio(");
    expect(modalSource).toContain("{supportsPreview ? (() => {");
    expect(modalSource).toContain("{supportsPreview ? (\n                        <button");

    const { FALLBACK_PROVIDERS } = await import("../../apps/web/src/features/voice/model");
    const claudeSpec = FALLBACK_PROVIDERS.find((p) => p.id === "claude");
    expect(claudeSpec?.voices).toEqual(["buttery", "airy", "mellow", "glassy", "rounded"]);

    // Verify the modal's preview helper calls getVoicePreview({ provider: "claude", voice }) and plays the WAV blob.
    const previewCalls: Array<{ provider: string; voice: string }> = [];
    const playedUrls: string[] = [];
    let playingFired = false;
    let endedFired = false;
    const fakeAudio = {
      onended: null as (() => void) | null,
      onerror: null as (() => void) | null,
      play: async () => undefined,
    };

    const { fetchAndPlayVoicePreviewAudio } = await import("../../apps/web/src/features/voice/model");
    const ac = new AbortController();
    await fetchAndPlayVoicePreviewAudio({
      provider: "claude",
      voice: "buttery",
      signal: ac.signal,
      getVoicePreview: async (params) => {
        previewCalls.push({ provider: params.provider, voice: params.voice });
        return new Blob([new Uint8Array([0x52, 0x49, 0x46, 0x46])], { type: "audio/wav" });
      },
      createObjectURL: () => "blob:claude-buttery-preview",
      createAudio: (url) => {
        playedUrls.push(url);
        return fakeAudio;
      },
      isCurrent: () => true,
      onAudioReady: () => undefined,
      onEnded: () => {
        endedFired = true;
      },
      onError: () => undefined,
      onPlaying: () => {
        playingFired = true;
      },
    });

    expect(previewCalls).toEqual([{ provider: "claude", voice: "buttery" }]);
    expect(playedUrls).toEqual(["blob:claude-buttery-preview"]);
    expect(playingFired).toBe(true);
    fakeAudio.onended?.();
    expect(endedFired).toBe(true);
  });

  test("live captions include prominent provider icon and speaker badge with high-contrast text", () => {
    expect(voiceSource).toContain('data-slot="voice-caption-speaker"');
    expect(voiceSource).toContain('data-slot="voice-caption-provider-icon"');
    expect(voiceSource).toContain("<ProviderIcon provider={captionProvider}");
  });
});

describe("voice orb visual states, provider icon, label, and interactive remove", () => {
  const auraSource = readFileSync(voiceAuraPath, "utf8");

  test("computeThinkingRipples produces concentric ripples radiating outward within safe bounds", () => {
    const t0 = computeThinkingRipples(0.2, 64, 150, 4);
    const t1 = computeThinkingRipples(0.9, 64, 150, 4);
    expect(t0).toHaveLength(4);
    for (const r of t0) {
      expect(r.radius).toBeGreaterThanOrEqual(64 * 0.42);
      expect(r.radius).toBeLessThanOrEqual(150 * 0.96);
      expect(r.alpha).toBeGreaterThan(0);
      expect(r.lineWidth).toBeGreaterThan(1);
    }
    // Radii advance over phase
    expect(t0[0].radius).not.toBeCloseTo(t1[0].radius, 3);
  });

  test("computeSpeakingVisualiserBars produces audio-reactive radial bars extending outward from orb perimeter", () => {
    const quiet = computeSpeakingVisualiserBars({
      barCount: 36,
      baseRadius: 64,
      maxSafeRadius: 150,
      audioLevel: 0.05,
      spectrum: new Array(36).fill(0.05),
      phase: 1.0,
    });
    const loud = computeSpeakingVisualiserBars({
      barCount: 36,
      baseRadius: 64,
      maxSafeRadius: 150,
      audioLevel: 0.85,
      spectrum: new Array(36).fill(0.75),
      phase: 1.0,
    });

    expect(quiet).toHaveLength(36);
    expect(loud).toHaveLength(36);

    const avgQuiet = quiet.reduce((s, b) => s + b.length, 0) / quiet.length;
    const avgLoud = loud.reduce((s, b) => s + b.length, 0) / loud.length;
    expect(avgLoud).toBeGreaterThan(avgQuiet * 1.8);

    for (const bar of loud) {
      expect(bar.outerRadius).toBeGreaterThan(bar.innerRadius);
      expect(bar.outerRadius).toBeLessThanOrEqual(150);
    }
  });

  test("sampleAudioRms returns 0 on silence and scales up on active audio waveforms", () => {
    const buf = new Uint8Array(new ArrayBuffer(64));
    const silentAnalyser = {
      getByteTimeDomainData(arr: Uint8Array) {
        arr.fill(128);
      },
    };
    const loudAnalyser = {
      getByteTimeDomainData(arr: Uint8Array) {
        for (let i = 0; i < arr.length; i++) {
          arr[i] = i % 2 === 0 ? 196 : 60;
        }
      },
    };

    expect(sampleAudioRms(null, buf)).toBe(0);
    expect(sampleAudioRms(silentAnalyser, buf)).toBe(0);
    expect(sampleAudioRms(loudAnalyser, buf)).toBeGreaterThan(0.5);
  });

  test("VoiceAuraCanvas wires thinking ripples, speaking radial bars, provider icon, clear label, and remove popover", () => {
    expect(auraSource).toContain("computeThinkingRipples");
    expect(auraSource).toContain("computeSpeakingVisualiserBars");
    expect(auraSource).toContain("sampleAudioRms");
    expect(auraSource).toContain('data-slot="voice-orb-icon"');
    expect(auraSource).toContain("<ProviderIcon");
    expect(auraSource).toContain('data-slot="voice-orb-label"');
    expect(auraSource).toContain('data-slot="voice-orb-state-cue"');
    expect(auraSource).toContain('data-slot="voice-orb-popover"');
    expect(auraSource).toContain('data-slot="voice-orb-remove"');
    expect(auraSource).toContain("Remove from call");
    expect(orbStateCue("thinking")).toBe("Thinking");
    expect(orbStateCue("speaking")).toBe("Speaking");
    expect(orbStateCue("listening")).toBe("Listening");
  });
});

describe("voice chat feed multi-speaker colours and collapsed interrupted messages", () => {
  const feedSource = readFileSync(voiceChatFeedPath, "utf8");
  const voiceSource = readFileSync(voicePagePath, "utf8");

  test("isInterruptedTranscriptItem identifies interrupted assistant turns by flag or [interrupted] suffix", () => {
    expect(
      isInterruptedTranscriptItem({
        id: "a1",
        role: "assistant",
        text: "I was explaining the architecture",
        createdAt: "2026-12-09T02:00:00.000Z",
        interrupted: true,
      }),
    ).toBe(true);
    expect(
      isInterruptedTranscriptItem({
        id: "a2",
        role: "assistant",
        text: "Let me check the deployment... [interrupted]",
        createdAt: "2026-12-09T02:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      isInterruptedTranscriptItem({
        id: "a3",
        role: "assistant",
        text: "Complete answer.",
        createdAt: "2026-12-09T02:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isInterruptedTranscriptItem({
        id: "u1",
        role: "user",
        text: "Something [interrupted]",
        createdAt: "2026-12-09T02:00:00.000Z",
        interrupted: true,
      }),
    ).toBe(false);
  });

  test("wires collapsed interrupted disclosure toggle and multi-speaker colours in VoiceChatFeed and VoicePage", () => {
    // Collapsed interrupted assistant message contract (accessible aria-expanded, flat disclosure, retains full text + Send to T3)
    expect(feedSource).toContain('data-interrupted="true"');
    expect(feedSource).toContain('data-slot="voice-interrupted-toggle"');
    expect(feedSource).toContain("aria-expanded={isExpanded}");
    expect(feedSource).toContain('data-slot="voice-interrupted-body"');
    expect(feedSource).toContain("toggleInterrupted(item.id)");
    expect(feedSource).toContain("Interrupted");

    // Multi-speaker user message contract (distinct speaker id, dot, label, accent bar)
    expect(feedSource).toContain("data-speaker-id={item.speakerId ?? undefined}");
    expect(feedSource).toContain('data-slot="voice-speaker-dot"');
    expect(feedSource).toContain('data-slot="voice-speaker-label"');
    expect(feedSource).toContain('data-slot="voice-speaker-accent"');

    // VoicePage wires speaker metadata into transcript + live caption and sets interrupted: true on barge-in
    expect(voiceSource).toContain("interrupted: true");
    expect(voiceSource).toContain("speakerId: speaker?.speakerId");
    expect(voiceSource).toContain("speakerLabel: speaker?.speakerLabel");
    expect(voiceSource).toContain("speakerColor: speaker?.speakerColor");
  });
});
