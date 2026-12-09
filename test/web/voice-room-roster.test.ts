import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  FALLBACK_PROVIDERS,
  createDefaultAgents,
  filterVoicesForProvider,
  normalizeVoiceForProvider,
  voiceHintForProvider,
  type VoiceAgentSlot,
} from "../../apps/web/src/features/voice/model";
import {
  applyRosterToggle,
  beginPendingJoin,
  buildVoiceAgentTeamSummaries,
  buildVoiceRoomRosterItems,
  clearAllPendingJoins,
  clearPendingJoin,
  collectAgentTeamNames,
  computeNextRoomJoinPlan,
  finishPendingJoin,
  parseCommaSeparatedList,
  resolveRosterToggleAction,
} from "../../apps/web/src/features/voice/room-roster";

const repoRoot = join(import.meta.dir, "../..");
const voicePagePath = join(repoRoot, "apps/web/src/pages/voice.tsx");
const voiceCallModalPath = join(repoRoot, "apps/web/src/features/voice/VoiceCallModal.tsx");

function sampleAgents(): VoiceAgentSlot[] {
  const defaults = createDefaultAgents();
  if (defaults.length >= 2) return defaults;
  return [
    {
      id: "agent-grok-eve",
      name: "Grok Eve",
      provider: "grok",
      model: "grok-2-voice",
      voice: "Eve",
      paletteId: "ember",
    },
    {
      id: "agent-codex-alloy",
      name: "Codex Alloy",
      provider: "codex",
      model: "gpt-realtime",
      voice: "alloy",
      paletteId: "ocean",
    },
  ];
}

describe("voice room roster popup logic", () => {
  test("marks already-joined agents as pre-ticked and deduplicates agent rows", () => {
    const agents = sampleAgents();
    const first = agents[0];
    const second = agents[1];

    const items = buildVoiceRoomRosterItems([first, first, second], [first.id]);
    expect(items).toHaveLength(2);

    const firstRow = items.find((item) => item.agent.id === first.id);
    const secondRow = items.find((item) => item.agent.id === second.id);

    expect(firstRow?.isInRoom).toBe(true);
    expect(firstRow?.isChecked).toBe(true);
    expect(secondRow?.isInRoom).toBe(false);
    expect(secondRow?.isChecked).toBe(false);
  });

  test("ticking an unjoined agent immediately triggers joinAgent and blocks duplicate joins while connecting", () => {
    const [first, second] = sampleAgents();
    const joinedCalls: VoiceAgentSlot[] = [];
    const leftCalls: string[] = [];
    const pending = new Set<string>();

    const firstAction = applyRosterToggle({
      agent: first,
      inRoomAgentIds: [],
      pendingJoinIds: pending,
      onJoinAgent: (agent) => {
        pending.add(agent.id);
        joinedCalls.push(agent);
      },
      onLeaveAgent: (id) => {
        leftCalls.push(id);
      },
    });

    expect(firstAction).toBe("join");
    expect(joinedCalls.map((a) => a.id)).toEqual([first.id]);
    expect(leftCalls).toEqual([]);

    // A second click while the first join is still connecting must not duplicate joinAgent.
    const duplicateAction = applyRosterToggle({
      agent: first,
      inRoomAgentIds: [],
      pendingJoinIds: pending,
      onJoinAgent: (agent) => {
        joinedCalls.push(agent);
      },
      onLeaveAgent: (id) => {
        leftCalls.push(id);
      },
    });

    expect(duplicateAction).toBe("noop");
    expect(joinedCalls.map((a) => a.id)).toEqual([first.id]);

    // Pending join renders as checked so the user sees immediate feedback.
    const pendingItems = buildVoiceRoomRosterItems([first, second], [], pending);
    expect(pendingItems[0].isChecked).toBe(true);
    expect(pendingItems[0].isPendingJoin).toBe(true);
    expect(pendingItems[1].isChecked).toBe(false);
  });

  test("unticking an already-joined agent immediately triggers leaveAgent and never joins a duplicate", () => {
    const [first, second] = sampleAgents();
    const joinedCalls: VoiceAgentSlot[] = [];
    const leftCalls: string[] = [];

    expect(resolveRosterToggleAction(first, [first.id])).toBe("leave");
    expect(resolveRosterToggleAction(second, [first.id])).toBe("join");

    const action = applyRosterToggle({
      agent: first,
      inRoomAgentIds: [first.id],
      onJoinAgent: (agent) => {
        joinedCalls.push(agent);
      },
      onLeaveAgent: (id) => {
        leftCalls.push(id);
      },
    });

    expect(action).toBe("leave");
    expect(leftCalls).toEqual([first.id]);
    expect(joinedCalls).toEqual([]);
  });

  test("per-attempt join tokens prevent rapid tick/untick/re-tick races from clearing a newer lock", () => {
    const [first] = sampleAgents();
    const tokens = new Map<string, number>();
    let seq = 0;

    // Attempt 1 starts connecting
    const token1 = beginPendingJoin(tokens, first.id, () => ++seq);
    expect(tokens.get(first.id)).toBe(token1);

    // User unticks while connecting -> pending token is cleared immediately so row never snaps back to Connecting
    expect(clearPendingJoin(tokens, first.id)).toBe(true);
    expect(tokens.has(first.id)).toBe(false);
    const afterLeave = buildVoiceRoomRosterItems([first], [], new Set(tokens.keys()));
    expect(afterLeave[0].isPendingJoin).toBe(false);
    expect(afterLeave[0].isChecked).toBe(false);

    // User immediately re-ticks -> Attempt 2 takes a fresh token
    const token2 = beginPendingJoin(tokens, first.id, () => ++seq);
    expect(token2).toBeGreaterThan(token1);
    expect(tokens.get(first.id)).toBe(token2);

    // Attempt 1's stale finally settles -> must NOT delete Attempt 2's lock
    expect(finishPendingJoin(tokens, first.id, token1)).toBe(false);
    expect(tokens.get(first.id)).toBe(token2);

    // Attempt 2 finishes -> clears its own lock
    expect(finishPendingJoin(tokens, first.id, token2)).toBe(true);
    expect(tokens.has(first.id)).toBe(false);

    // End Call clears all pending join locks immediately
    beginPendingJoin(tokens, first.id, () => ++seq);
    clearAllPendingJoins(tokens);
    expect(tokens.size).toBe(0);
  });

  test("concurrent multi-agent joins transition roomMode to round-table before React re-renders", () => {
    const [first, second] = sampleAgents();
    const allAgents = [first, second];
    const pendingTokens = new Map<string, number>();
    let seq = 0;

    // First agent ticked from empty room -> starts a direct call
    const plan1 = computeNextRoomJoinPlan({
      agent: first,
      joinedAgents: [],
      allAgents,
      pendingJoinIds: pendingTokens,
    });
    expect(plan1.isStartingNewCall).toBe(true);
    expect(plan1.nextMode).toBe("direct");
    expect(plan1.nextCallAgents.map((a) => a.id)).toEqual([first.id]);
    beginPendingJoin(pendingTokens, first.id, () => ++seq);

    // Second agent ticked immediately before React re-renders (joinedAgents still empty, first is pending)
    const plan2 = computeNextRoomJoinPlan({
      agent: second,
      joinedAgents: [],
      allAgents,
      pendingJoinIds: pendingTokens,
    });
    expect(plan2.isStartingNewCall).toBe(false);
    expect(plan2.nextMode).toBe("round-table");
    expect(plan2.nextCallAgents.map((a) => a.id)).toEqual([first.id, second.id]);
  });

  test("applyRosterToggle catches rejected async join/leave promises and forwards them to onError", async () => {
    const [first] = sampleAgents();
    const errors: unknown[] = [];

    const action = applyRosterToggle({
      agent: first,
      inRoomAgentIds: [],
      onJoinAgent: async () => {
        throw new Error("gateway offline");
      },
      onLeaveAgent: () => undefined,
      onError: (err) => {
        errors.push(err);
      },
    });

    expect(action).toBe("join");
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("gateway offline");
  });
});

describe("voice room roster popup UI wiring", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");
  const modalSource = readFileSync(voiceCallModalPath, "utf8");

  test("removes the standalone Call and duplicate Remove buttons and opens the roster popup from a single button", () => {
    expect(voiceSource).not.toContain('data-slot="voice-call-button"');
    expect(voiceSource).not.toContain("handleConfirmCall");
    expect(voiceSource).toContain('data-slot="voice-room-add-button"');
    expect(voiceSource).not.toContain('data-slot="voice-room-remove-button"');
    expect(voiceSource).toContain("onJoinAgent={handleJoinAgentFromRoster}");
    expect(voiceSource).toContain("onLeaveAgent={handleLeaveAgentById}");
  });

  test("deduplicates joins in VoicePage and connects/disconnects directly from roster checkboxes", () => {
    expect(voiceSource).toContain("joiningAgentIdsRef");
    expect(voiceSource).toContain("useRef<Map<string, number>>(new Map())");
    expect(voiceSource).toContain(
      "currentJoined.some((a) => a.id === agent.id) || joiningAgentIdsRef.current.has(agent.id)",
    );
    expect(voiceSource).toContain("computeNextRoomJoinPlan");
    expect(voiceSource).toContain("clearAllPendingJoins(joiningAgentIdsRef.current)");
    expect(voiceSource).toContain("if ((wasActive || wasPending) && target)");

    expect(modalSource).toContain("buildVoiceRoomRosterItems");
    expect(modalSource).toContain("applyRosterToggle");
    expect(modalSource).toContain("pendingJoinTokensRef");
    expect(modalSource).toContain("checked={isChecked}");
    expect(modalSource).toContain("disabled={isPendingJoin || isDeleting}");
    expect(modalSource).toContain("aria-busy={isPendingJoin}");
    expect(modalSource).toContain("aria-label={`${agent.name} in voice room`}");
    expect(modalSource).toContain('className="peer sr-only"');
    expect(modalSource).toContain("peer-focus-visible:ring-2");
    expect(modalSource).toContain("onChange={() => handleToggleAgent(agent)}");
    expect(modalSource).not.toContain('data-slot="voice-call-submit"');
    expect(modalSource).not.toContain("Start Call");
    expect(modalSource).not.toContain("Add to Call");
    expect(modalSource).toContain('data-slot="voice-call-new-agent-toggle"');
    expect(modalSource).toContain('data-slot="voice-call-edit-agent"');
    expect(modalSource).toContain('data-slot="voice-call-delete-agent"');
    expect(modalSource).toContain('data-slot="voice-call-add-team"');
    expect(modalSource).toContain('data-slot="voice-call-agent-team-badge"');
    expect(modalSource).toContain('data-slot="voice-call-toolboxes"');
    expect(modalSource).toContain('data-slot="voice-call-text-model"');
    expect(modalSource).toContain('data-slot="voice-call-text-provider"');
  });

  test("groups saved agents by team and computes unjoined members for one-click Add team", () => {
    const teamAgents: VoiceAgentSlot[] = [
      {
        id: "agent-ara",
        name: "Ara",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Ara",
        paletteId: "ember",
        team: "game-designers",
      },
      {
        id: "agent-eve",
        name: "Eve",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Eve",
        paletteId: "sapphire",
        team: "game-designers",
      },
      {
        id: "agent-ops",
        name: "Ops",
        provider: "codex",
        model: "gpt-realtime-1.5",
        voice: "alloy",
        paletteId: "emerald",
        team: "platform",
      },
    ];

    expect(collectAgentTeamNames(teamAgents)).toEqual(["game-designers", "platform"]);
    expect(parseCommaSeparatedList(" combat, Combat , design , , UI ")).toEqual(["combat", "design", "UI"]);

    const summaries = buildVoiceAgentTeamSummaries(teamAgents, ["agent-ara"], new Set(["agent-ops"]));
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({
      team: "game-designers",
      allInRoom: false,
    });
    expect(summaries[0]!.unjoinedAgents.map((a) => a.id)).toEqual(["agent-eve"]);
    expect(summaries[1]).toMatchObject({
      team: "platform",
      allInRoom: true,
    });
    expect(summaries[1]!.unjoinedAgents).toEqual([]);
  });

  test("exposes all 10 Antigravity Gemini voices with register hints and legacy alias normalization", () => {
    const gemini = FALLBACK_PROVIDERS.find((p) => p.id === "gemini");
    expect(gemini?.defaultVoice).toBe("Fola");
    expect(gemini?.voices).toEqual(["Fola", "Arlo", "Cleo", "Finn", "Gero", "Lora", "Neno", "Olin", "Tari", "Zephyr"]);

    expect(normalizeVoiceForProvider("gemini", "Puck")).toBe("Finn");
    expect(normalizeVoiceForProvider("gemini", "Charon")).toBe("Neno");
    expect(normalizeVoiceForProvider("gemini", "Fenrir")).toBe("Arlo");
    expect(normalizeVoiceForProvider("gemini", "Aoede")).toBe("Cleo");
    expect(normalizeVoiceForProvider("gemini", "Kore")).toBe("Fola");
    expect(normalizeVoiceForProvider("gemini", "Zephyr")).toBe("Zephyr");
    expect(normalizeVoiceForProvider("gemini", "unknown")).toBe("Fola");

    expect(voiceHintForProvider("gemini", "Fola")).toBe("Female, default");
    expect(voiceHintForProvider("gemini", "Neno")).toBe("Male, deep");
    expect(voiceHintForProvider("gemini", "Gero")).toBe("Female, alto");
    expect(voiceHintForProvider("grok", "Eve")).toBeUndefined();

    for (const protoKey of ["constructor", "__proto__", "toString"]) {
      expect(normalizeVoiceForProvider("gemini", protoKey)).toBe("Fola");
      expect(voiceHintForProvider("gemini", protoKey)).toBeUndefined();
    }
    expect(filterVoicesForProvider("gemini", ["constructor", "__proto__", "toString", "Fola"])).toEqual(["Fola"]);

    const modalSource = readFileSync(voiceCallModalPath, "utf8");
    expect(modalSource).toContain("voiceHintForProvider(provider, v)");
  });
});
