import type { VoiceAgentSlot } from "./model";

export interface VoiceRoomRosterItem {
  agent: VoiceAgentSlot;
  isInRoom: boolean;
  isPendingJoin: boolean;
  isChecked: boolean;
}

export type VoiceRoomRosterToggleAction = "join" | "leave" | "noop";

/**
 * Build the deduplicated room roster rows.
 * Every agent already in the room is marked checked so it cannot be added twice.
 */
export function buildVoiceRoomRosterItems(
  agents: readonly VoiceAgentSlot[],
  inRoomAgentIds: readonly string[],
  pendingJoinIds?: ReadonlySet<string>,
): VoiceRoomRosterItem[] {
  const inRoomSet = new Set(inRoomAgentIds);
  const seen = new Set<string>();
  const items: VoiceRoomRosterItem[] = [];

  for (const agent of agents) {
    if (seen.has(agent.id)) continue;
    seen.add(agent.id);
    const isInRoom = inRoomSet.has(agent.id);
    const isPendingJoin = !isInRoom && (pendingJoinIds?.has(agent.id) ?? false);
    items.push({
      agent,
      isInRoom,
      isPendingJoin,
      isChecked: isInRoom || isPendingJoin,
    });
  }

  return items;
}

/**
 * Resolve what happens when the user toggles a roster checkbox.
 * - Already in the room -> immediately leave/disconnect.
 * - Already connecting -> no-op (prevents duplicate join calls).
 * - Not in the room -> immediately join/connect.
 */
export function resolveRosterToggleAction(
  agent: VoiceAgentSlot,
  inRoomAgentIds: readonly string[],
  pendingJoinIds?: ReadonlySet<string>,
): VoiceRoomRosterToggleAction {
  if (inRoomAgentIds.includes(agent.id)) {
    return "leave";
  }
  if (pendingJoinIds?.has(agent.id)) {
    return "noop";
  }
  return "join";
}

/**
 * Execute an immediate room roster toggle against the room join/leave handlers.
 */
export function applyRosterToggle(params: {
  agent: VoiceAgentSlot;
  inRoomAgentIds: readonly string[];
  pendingJoinIds?: ReadonlySet<string>;
  onJoinAgent: (agent: VoiceAgentSlot) => void | Promise<void>;
  onLeaveAgent: (agentId: string) => void | Promise<void>;
}): VoiceRoomRosterToggleAction {
  const action = resolveRosterToggleAction(
    params.agent,
    params.inRoomAgentIds,
    params.pendingJoinIds,
  );
  if (action === "join") {
    void params.onJoinAgent(params.agent);
  } else if (action === "leave") {
    void params.onLeaveAgent(params.agent.id);
  }
  return action;
}
