/**
 * Two-tier controlled interjection gate for multi-agent `/voice` rooms.
 *
 * Tier 1 (hard deterministic code gates):
 * - 45 s room-wide interjection cooldown
 * - 90 s per-agent interjection cooldown
 * - 6 s minimum active-speaker window before another agent can flag an error
 * - Maximum 1 winning interjection per turn
 * - User rambling redirects NEVER cut the user off mid-sentence: only after
 *   sustained continuous user speech (>= 4.5 min) or repeated agenda drift
 *   may an agent raise a subtle UI "hand raised" indicator and wait for a
 *   natural pause to ask once whether to redirect (honouring declines per topic).
 */

export const INTERJECTION_ROOM_COOLDOWN_MS = 45_000;
export const INTERJECTION_AGENT_COOLDOWN_MS = 90_000;
export const INTERJECTION_MIN_SPEAKER_WINDOW_MS = 6_000;
export const INTERJECTION_USER_RAMBLE_MIN_MS = 270_000; // 4.5 minutes
export const INTERJECTION_MIN_AGENDA_DRIFT_COUNT = 2;
export const INTERJECTION_MAX_PER_TURN = 1;

export type InterjectionUrgency = "error_correction" | "redirect_suggestion";

export interface InterjectionRequest {
  agentId: string;
  agentName?: string;
  reason: string;
  targetSpeaker?: string;
  urgency: InterjectionUrgency;
  topicKey?: string;
}

export interface InterjectionContext {
  nowMs: number;
  activeTurnId: string | null;
  activeSpeakerId: string | null;
  activeSpeakerType: "user" | "agent" | null;
  activeSpeakerStartedAtMs: number | null;
  continuousUserSpeechMs: number;
  agendaDriftCount?: number;
}

export interface RaisedHandState {
  agentId: string;
  agentName: string;
  reason: string;
  topicKey: string;
  raisedAtMs: number;
}

export type InterjectionDenyCode =
  | "disabled"
  | "invalid_request"
  | "self_target"
  | "no_active_speaker"
  | "user_floor_protected"
  | "speaker_warmup"
  | "room_cooldown"
  | "agent_cooldown"
  | "turn_limit"
  | "user_ramble_threshold"
  | "topic_declined";

export type InterjectionDecision =
  | {
      action: "allow_interrupt";
      agentId: string;
      agentName: string;
      reason: string;
      targetSpeaker?: string;
    }
  | {
      action: "raise_hand";
      hand: RaisedHandState;
    }
  | {
      action: "deny";
      code: InterjectionDenyCode;
      detail: string;
      retryAfterMs?: number;
    };

export interface InterjectionGateOptions {
  enabled?: boolean;
  roomCooldownMs?: number;
  agentCooldownMs?: number;
  minSpeakerWindowMs?: number;
  userRambleMinMs?: number;
  minAgendaDriftCount?: number;
  maxPerTurn?: number;
}

export function normalizeTopicKey(raw: string | undefined): string {
  const clean = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 64);
  return clean || "current-topic";
}

export function isInterjectionUrgency(value: unknown): value is InterjectionUrgency {
  return value === "error_correction" || value === "redirect_suggestion";
}

export class InterjectionGate {
  private enabled: boolean;
  private readonly roomCooldownMs: number;
  private readonly agentCooldownMs: number;
  private readonly minSpeakerWindowMs: number;
  private readonly userRambleMinMs: number;
  private readonly minAgendaDriftCount: number;
  private readonly maxPerTurn: number;

  private lastRoomInterjectionAtMs: number | null = null;
  private lastAgentInterjectionAtMs = new Map<string, number>();
  private turnWinCounts = new Map<string, number>();
  private declinedTopics = new Set<string>();
  private pendingHandRaise: RaisedHandState | null = null;

  constructor(options?: InterjectionGateOptions) {
    this.enabled = options?.enabled ?? true;
    this.roomCooldownMs = options?.roomCooldownMs ?? INTERJECTION_ROOM_COOLDOWN_MS;
    this.agentCooldownMs = options?.agentCooldownMs ?? INTERJECTION_AGENT_COOLDOWN_MS;
    this.minSpeakerWindowMs = options?.minSpeakerWindowMs ?? INTERJECTION_MIN_SPEAKER_WINDOW_MS;
    this.userRambleMinMs = options?.userRambleMinMs ?? INTERJECTION_USER_RAMBLE_MIN_MS;
    this.minAgendaDriftCount = options?.minAgendaDriftCount ?? INTERJECTION_MIN_AGENDA_DRIFT_COUNT;
    this.maxPerTurn = options?.maxPerTurn ?? INTERJECTION_MAX_PER_TURN;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.pendingHandRaise = null;
    }
  }

  getRaisedHand(): RaisedHandState | null {
    return this.pendingHandRaise;
  }

  isTopicDeclined(topicKey: string): boolean {
    return this.declinedTopics.has(normalizeTopicKey(topicKey));
  }

  evaluate(req: InterjectionRequest, ctx: InterjectionContext): InterjectionDecision {
    if (!this.enabled) {
      return {
        action: "deny",
        code: "disabled",
        detail: "Controlled interjections are disabled for this room.",
      };
    }

    const reason = req.reason.trim();
    if (!reason || !req.agentId.trim()) {
      return {
        action: "deny",
        code: "invalid_request",
        detail: "An interjection request requires both agentId and a concise reason.",
      };
    }

    const nowMs = ctx.nowMs;

    if (this.lastRoomInterjectionAtMs !== null) {
      const elapsed = nowMs - this.lastRoomInterjectionAtMs;
      if (elapsed < this.roomCooldownMs) {
        return {
          action: "deny",
          code: "room_cooldown",
          detail: "Room-wide interjection cooldown is active.",
          retryAfterMs: Math.max(0, this.roomCooldownMs - elapsed),
        };
      }
    }

    const lastAgentAt = this.lastAgentInterjectionAtMs.get(req.agentId);
    if (lastAgentAt !== undefined) {
      const elapsed = nowMs - lastAgentAt;
      if (elapsed < this.agentCooldownMs) {
        return {
          action: "deny",
          code: "agent_cooldown",
          detail: "Per-agent interjection cooldown is active.",
          retryAfterMs: Math.max(0, this.agentCooldownMs - elapsed),
        };
      }
    }

    if (ctx.activeTurnId) {
      const wins = this.turnWinCounts.get(ctx.activeTurnId) ?? 0;
      if (wins >= this.maxPerTurn) {
        return {
          action: "deny",
          code: "turn_limit",
          detail: "Only one winning interjection is permitted per turn.",
        };
      }
    }

    const agentName = req.agentName?.trim() || req.agentId;

    if (req.urgency === "error_correction") {
      if (!ctx.activeSpeakerId || !ctx.activeSpeakerType) {
        return {
          action: "deny",
          code: "no_active_speaker",
          detail: "No active speaker to interrupt; wait for your normal turn.",
        };
      }
      if (ctx.activeSpeakerType === "user") {
        return {
          action: "deny",
          code: "user_floor_protected",
          detail: "Cannot cut off the user mid-sentence; wait for a pause or raise a hand.",
        };
      }
      if (ctx.activeSpeakerId === req.agentId) {
        return {
          action: "deny",
          code: "self_target",
          detail: "An agent cannot interject on its own active turn.",
        };
      }
      const speakerElapsed =
        ctx.activeSpeakerStartedAtMs !== null ? nowMs - ctx.activeSpeakerStartedAtMs : 0;
      if (speakerElapsed < this.minSpeakerWindowMs) {
        return {
          action: "deny",
          code: "speaker_warmup",
          detail: "Active speaker has not reached the minimum speaking window yet.",
          retryAfterMs: Math.max(0, this.minSpeakerWindowMs - speakerElapsed),
        };
      }

      this.recordWin(req.agentId, ctx.activeTurnId, nowMs);
      return {
        action: "allow_interrupt",
        agentId: req.agentId,
        agentName,
        reason,
        ...(req.targetSpeaker ? { targetSpeaker: req.targetSpeaker } : {}),
      };
    }

    // redirect_suggestion: NEVER cuts the user off mid-sentence; raises a subtle UI hand badge instead.
    const topicKey = normalizeTopicKey(req.topicKey ?? reason);
    if (this.declinedTopics.has(topicKey)) {
      return {
        action: "deny",
        code: "topic_declined",
        detail: "The user already declined a redirect for this topic; stay quiet.",
      };
    }

    const driftCount = ctx.agendaDriftCount ?? 0;
    const metRambleDuration = ctx.continuousUserSpeechMs >= this.userRambleMinMs;
    const metRepeatedDrift = driftCount >= this.minAgendaDriftCount;
    if (!metRambleDuration && !metRepeatedDrift) {
      return {
        action: "deny",
        code: "user_ramble_threshold",
        detail:
          "User has not spoken off-track long enough to suggest a redirect; keep listening.",
        retryAfterMs: Math.max(0, this.userRambleMinMs - ctx.continuousUserSpeechMs),
      };
    }

    this.recordWin(req.agentId, ctx.activeTurnId, nowMs);
    const hand: RaisedHandState = {
      agentId: req.agentId,
      agentName,
      reason,
      topicKey,
      raisedAtMs: nowMs,
    };
    this.pendingHandRaise = hand;
    return {
      action: "raise_hand",
      hand,
    };
  }

  acceptHandRaise(): RaisedHandState | null {
    const hand = this.pendingHandRaise;
    this.pendingHandRaise = null;
    return hand;
  }

  dismissHandRaise(declined = true): RaisedHandState | null {
    const hand = this.pendingHandRaise;
    this.pendingHandRaise = null;
    if (hand && declined) {
      this.declinedTopics.add(hand.topicKey);
    }
    return hand;
  }

  declineTopic(topicKey: string): void {
    this.declinedTopics.add(normalizeTopicKey(topicKey));
    if (this.pendingHandRaise?.topicKey === normalizeTopicKey(topicKey)) {
      this.pendingHandRaise = null;
    }
  }

  reset(): void {
    this.lastRoomInterjectionAtMs = null;
    this.lastAgentInterjectionAtMs.clear();
    this.turnWinCounts.clear();
    this.declinedTopics.clear();
    this.pendingHandRaise = null;
  }

  private recordWin(agentId: string, activeTurnId: string | null, nowMs: number): void {
    this.lastRoomInterjectionAtMs = nowMs;
    this.lastAgentInterjectionAtMs.set(agentId, nowMs);
    if (activeTurnId) {
      this.turnWinCounts.set(activeTurnId, (this.turnWinCounts.get(activeTurnId) ?? 0) + 1);
      if (this.turnWinCounts.size > 64) {
        const oldest = this.turnWinCounts.keys().next().value;
        if (oldest !== undefined) this.turnWinCounts.delete(oldest);
      }
    }
  }
}
