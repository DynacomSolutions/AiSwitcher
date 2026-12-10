import { describe, expect, test } from "bun:test";

import { archiveTurnsToTranscript } from "../src/features/voice/voice-archives-model.ts";

describe("archiveTurnsToTranscript", () => {
  test("maps archived turns to read-only transcript rows", () => {
    const rows = archiveTurnsToTranscript({
      id: "arc-1",
      roomId: "default",
      title: "Archive chat",
      summary: "",
      turnCount: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      roster: [],
      turns: [
        { roomId: "default", turnSeq: 1, turnId: "t1", speakerType: "user", speakerId: "user", speakerName: "You", text: "hi", interrupted: false, createdAt: "2026-01-01T00:00:00.000Z" },
        { roomId: "default", turnSeq: 2, turnId: "t2", speakerType: "agent", speakerId: "agent-a", speakerName: "Agent A", text: "hello", interrupted: true, createdAt: "2026-01-01T00:00:01.000Z" },
      ],
    });
    expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
    expect(rows[1]).toMatchObject({ agentId: "agent-a", agentName: "Agent A", interrupted: true });
    expect(rows[0].agentId).toBeUndefined();
  });
});
