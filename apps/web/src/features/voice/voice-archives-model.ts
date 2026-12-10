import type { VoiceRoomArchiveDto } from "../../types/api";
import type { VoiceTranscriptItem } from "./model";

/** Map archived room turns to read-only transcript rows. They never reach a live agent. */
export function archiveTurnsToTranscript(archive: VoiceRoomArchiveDto): VoiceTranscriptItem[] {
  return archive.turns.map((turn) => ({
    id: `${archive.id}-${turn.turnSeq}`,
    role: turn.speakerType === "user" ? "user" : turn.speakerType === "system" ? "system" : "assistant",
    text: turn.text,
    createdAt: turn.createdAt,
    agentId: turn.speakerType === "agent" ? turn.speakerId : undefined,
    agentName: turn.speakerType === "agent" ? turn.speakerName : undefined,
    interrupted: turn.interrupted,
  }));
}
