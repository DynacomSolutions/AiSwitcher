import type { RoomMode, VoiceAgentSlot } from "./model";

export interface VoiceRoomRosterItem {
  agent: VoiceAgentSlot;
  isInRoom: boolean;
  isPendingJoin: boolean;
  isChecked: boolean;
}

export type VoiceRoomRosterToggleAction = "join" | "leave" | "noop";

/**
 * Record a new pending join attempt for an agent and return its unique token.
 * Overwriting an older token ensures an earlier attempt's cleanup cannot clear a newer lock.
 */
export function beginPendingJoin(
  tokens: Map<string, number>,
  agentId: string,
  nextToken: () => number,
): number {
  const token = nextToken();
  tokens.set(agentId, token);
  return token;
}

/**
 * Clear an agent's pending join token only if it still matches the given attempt token.
 * Returns true if the token was removed.
 */
export function finishPendingJoin(
  tokens: Map<string, number>,
  agentId: string,
  token: number,
): boolean {
  if (tokens.get(agentId) !== token) {
    return false;
  }
  tokens.delete(agentId);
  return true;
}

/**
 * Unconditionally clear any pending join token for an agent (e.g. when unticking while connecting).
 * Returns true if a pending token existed and was removed.
 */
export function clearPendingJoin(tokens: Map<string, number>, agentId: string): boolean {
  return tokens.delete(agentId);
}

/**
 * Clear all pending join tokens (e.g. when ending the call).
 */
export function clearAllPendingJoins(tokens: Map<string, number>): void {
  tokens.clear();
}

/**
 * Compute the synchronous next call roster and room mode for an incoming join,
 * combining already-joined agents with any concurrent pending joins before React re-renders.
 */
export function computeNextRoomJoinPlan(params: {
  agent: VoiceAgentSlot;
  joinedAgents: readonly VoiceAgentSlot[];
  allAgents: readonly VoiceAgentSlot[];
  pendingJoinIds: ReadonlySet<string> | ReadonlyMap<string, number>;
}): {
  isStartingNewCall: boolean;
  nextCallAgents: VoiceAgentSlot[];
  nextMode: RoomMode;
} {
  const existing: VoiceAgentSlot[] = [];
  const seen = new Set<string>();

  for (const joined of params.joinedAgents) {
    if (seen.has(joined.id)) continue;
    seen.add(joined.id);
    existing.push(joined);
  }

  for (const pendingId of params.pendingJoinIds.keys()) {
    if (seen.has(pendingId)) continue;
    const match = params.allAgents.find((a) => a.id === pendingId);
    if (match) {
      seen.add(match.id);
      existing.push(match);
    }
  }

  const isStartingNewCall = existing.length === 0;
  const nextCallAgents = seen.has(params.agent.id) ? existing : [...existing, params.agent];
  const nextMode: RoomMode = nextCallAgents.length >= 2 ? "round-table" : "direct";

  return {
    isStartingNewCall,
    nextCallAgents,
    nextMode,
  };
}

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
 * Catches asynchronous rejections so UI toggles never cause unhandled promise rejections.
 */
export function applyRosterToggle(params: {
  agent: VoiceAgentSlot;
  inRoomAgentIds: readonly string[];
  pendingJoinIds?: ReadonlySet<string>;
  onJoinAgent: (agent: VoiceAgentSlot) => void | Promise<void>;
  onLeaveAgent: (agentId: string) => void | Promise<void>;
  onError?: (err: unknown) => void;
}): VoiceRoomRosterToggleAction {
  const action = resolveRosterToggleAction(
    params.agent,
    params.inRoomAgentIds,
    params.pendingJoinIds,
  );
  if (action === "join") {
    void Promise.resolve(params.onJoinAgent(params.agent)).catch((err) => {
      params.onError?.(err);
    });
  } else if (action === "leave") {
    void Promise.resolve(params.onLeaveAgent(params.agent.id)).catch((err) => {
      params.onError?.(err);
    });
  }
  return action;
}
