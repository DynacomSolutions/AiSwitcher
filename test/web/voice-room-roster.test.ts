import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createDefaultAgents, type VoiceAgentSlot } from "../../apps/web/src/features/voice/model";
import {
  applyRosterToggle,
  buildVoiceRoomRosterItems,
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
});

describe("voice room roster popup UI wiring", () => {
  const voiceSource = readFileSync(voicePagePath, "utf8");
  const modalSource = readFileSync(voiceCallModalPath, "utf8");

  test("removes the standalone Call button and opens the same roster popup from Add and Remove", () => {
    expect(voiceSource).not.toContain('data-slot="voice-call-button"');
    expect(voiceSource).not.toContain("handleConfirmCall");
    expect(voiceSource).toContain('data-slot="voice-room-add-button"');
    expect(voiceSource).toContain('data-slot="voice-room-remove-button"');
    expect(voiceSource).toContain("onJoinAgent={handleJoinAgentFromRoster}");
    expect(voiceSource).toContain("onLeaveAgent={handleLeaveAgentById}");
  });

  test("deduplicates joins in VoicePage and connects/disconnects directly from roster checkboxes", () => {
    expect(voiceSource).toContain("joiningAgentIdsRef");
    expect(voiceSource).toContain(
      "currentJoined.some((a) => a.id === agent.id) || joiningAgentIdsRef.current.has(agent.id)",
    );

    expect(modalSource).toContain("buildVoiceRoomRosterItems");
    expect(modalSource).toContain("applyRosterToggle");
    expect(modalSource).toContain("checked={isChecked}");
    expect(modalSource).toContain("onChange={() => handleToggleAgent(agent)}");
    expect(modalSource).not.toContain('data-slot="voice-call-submit"');
    expect(modalSource).not.toContain("Start Call");
    expect(modalSource).not.toContain("Add to Call");
    expect(modalSource).toContain('data-slot="voice-call-new-agent-toggle"');
    expect(modalSource).toContain('data-slot="voice-call-edit-agent"');
    expect(modalSource).toContain('data-slot="voice-call-delete-agent"');
  });
});
