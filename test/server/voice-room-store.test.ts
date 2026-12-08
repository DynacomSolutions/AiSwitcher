import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { consoleHaRoute } from "../../src/server/console-ha.ts";
import { HttpError } from "../../src/server/types.ts";
import {
  createVoiceRoomStore,
  FileVoiceRoomStore,
  PostgresVoiceRoomStore,
  voiceRoomPgPoolOptions,
  type VoiceRoomSql,
} from "../../src/server/voice-room-store.ts";

interface FakePgRoom {
  room_id: string;
  seq: number;
  floor_holder_id: string | null;
  roster_json: string;
  summary: string;
  updated_at: Date;
}

interface FakePgTurn {
  room_id: string;
  turn_seq: number;
  turn_id: string;
  speaker_type: string;
  speaker_id: string;
  speaker_name: string;
  text: string;
  interrupted: boolean;
  interrupted_by: string | null;
  played_audio_ms: number | null;
  ui_surface_json: string | null;
  created_at: Date;
}

function createFakeRoomSql() {
  const rooms = new Map<string, FakePgRoom>();
  const turns: FakePgTurn[] = [];
  const queries: string[] = [];

  const exec = (async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(query);

    if (
      query.startsWith("SET LOCAL lock_timeout") ||
      query.startsWith("SELECT pg_advisory_xact_lock") ||
      query.startsWith("CREATE TABLE IF NOT EXISTS voice_rooms") ||
      query.startsWith("CREATE TABLE IF NOT EXISTS voice_room_turns") ||
      query.startsWith("CREATE INDEX IF NOT EXISTS voice_room_turns_room_seq_idx")
    ) {
      return [];
    }

    if (query.startsWith("SELECT room_id, seq, floor_holder_id, roster_json, summary, updated_at FROM voice_rooms")) {
      const roomId = String(values[0]);
      const row = rooms.get(roomId);
      return row ? [{ ...row }] : [];
    }

    if (query.startsWith("SELECT room_id, turn_seq, turn_id, speaker_type")) {
      const roomId = String(values[0]);
      const afterSeq = Number(values[1] ?? 0);
      const limit = Number(values[2] ?? 100);
      return turns
        .filter((t) => t.room_id === roomId && t.turn_seq > afterSeq)
        .sort((a, b) => b.turn_seq - a.turn_seq)
        .slice(0, limit)
        .map((t) => ({ ...t }));
    }

    if (query.startsWith("INSERT INTO voice_rooms")) {
      const roomId = String(values[0]);
      const floorHolderParam = (values[1] as string | null) ?? null;
      const rosterJsonInsert = String(values[2] ?? "[]");
      const summaryInsert = String(values[3] ?? "");
      const hasFloorHolder = Boolean(values[4]);
      const floorHolderUpdate = (values[5] as string | null) ?? null;
      const rosterJsonUpdate = (values[6] as string | null) ?? null;
      const summaryUpdate = (values[7] as string | null) ?? null;

      const existing = rooms.get(roomId);
      const now = new Date();
      if (!existing) {
        const created: FakePgRoom = {
          room_id: roomId,
          seq: 1,
          floor_holder_id: floorHolderParam,
          roster_json: rosterJsonInsert,
          summary: summaryInsert,
          updated_at: now,
        };
        rooms.set(roomId, created);
        return [{ ...created }];
      }
      const updated: FakePgRoom = {
        ...existing,
        seq: existing.seq + 1,
        floor_holder_id: hasFloorHolder ? floorHolderUpdate : existing.floor_holder_id,
        roster_json: rosterJsonUpdate ?? existing.roster_json,
        summary: summaryUpdate ?? existing.summary,
        updated_at: now,
      };
      rooms.set(roomId, updated);
      return [{ ...updated }];
    }

    if (query.startsWith("INSERT INTO voice_room_turns")) {
      const row: FakePgTurn = {
        room_id: String(values[0]),
        turn_seq: Number(values[1]),
        turn_id: String(values[2]),
        speaker_type: String(values[3]),
        speaker_id: String(values[4]),
        speaker_name: String(values[5]),
        text: String(values[6]),
        interrupted: Boolean(values[7]),
        interrupted_by: (values[8] as string | null) ?? null,
        played_audio_ms: values[9] !== null && values[9] !== undefined ? Number(values[9]) : null,
        ui_surface_json: (values[10] as string | null) ?? null,
        created_at: new Date(),
      };
      turns.push(row);
      return [{ ...row }];
    }

    if (query.startsWith("DELETE FROM voice_room_turns")) {
      const roomId = String(values[0]);
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].room_id === roomId) turns.splice(i, 1);
      }
      return [];
    }

    if (query.startsWith("DELETE FROM voice_rooms")) {
      const roomId = String(values[0]);
      const existed = rooms.delete(roomId);
      return existed ? [{ room_id: roomId }] : [];
    }

    throw new Error(`Unexpected fake room SQL query: ${query}`);
  }) as VoiceRoomSql;

  exec.begin = async <T>(fn: (tx: VoiceRoomSql) => Promise<T>): Promise<T> => fn(exec);

  return { sql: exec, queries, rooms, turns };
}

const tempDirs: string[] = [];
function makeTempFile(name = "rooms.json"): string {
  const dir = mkdtempSync(join(tmpdir(), "ais-voice-rooms-test-"));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PostgresVoiceRoomStore", () => {
  test("bootstraps schema with advisory xact lock + lock_timeout and appends monotonic turns with A2UI surfaces", async () => {
    const fake = createFakeRoomSql();
    const store = new PostgresVoiceRoomStore(fake.sql);

    const empty = await store.getRoomCheckpoint("room-alpha");
    expect(empty.roomId).toBe("room-alpha");
    expect(empty.seq).toBe(0);
    expect(empty.turns).toEqual([]);
    expect(fake.queries.some((q) => q.includes("SET LOCAL lock_timeout = '5000'"))).toBe(true);
    expect(fake.queries.some((q) => q.includes("pg_advisory_xact_lock"))).toBe(true);

    const first = await store.appendTurn("room-alpha", {
      speakerType: "user",
      speakerId: "user",
      speakerName: "Speaker 1",
      text: "Compare Postgres and Redis for room state.",
      roster: [{ id: "agent-grok", name: "Grok", provider: "grok" }],
      floorHolderId: "agent-grok",
    });
    expect(first.seq).toBe(1);
    expect(first.turn.turnSeq).toBe(1);

    const surface = {
      surfaceId: "arch-1",
      title: "Room State Options",
      components: [{ type: "text", content: "Postgres gives ACID durability." }],
    };
    const second = await store.appendTurn("room-alpha", {
      speakerType: "agent",
      speakerId: "agent-grok",
      speakerName: "Grok",
      text: "Postgres already runs in CloudNativePG.",
      interrupted: true,
      interruptedBy: "Speaker 1",
      playedAudioMs: 1420,
      uiSurface: surface,
      summary: "Discussing Postgres vs Redis.",
    });
    expect(second.seq).toBe(2);
    expect(second.turn.interrupted).toBe(true);
    expect(second.turn.interruptedBy).toBe("Speaker 1");
    expect(second.turn.uiSurface).toEqual(surface);

    const full = await store.getRoomCheckpoint("room-alpha");
    expect(full.seq).toBe(2);
    expect(full.floorHolderId).toBe("agent-grok");
    expect(full.roster).toEqual([{ id: "agent-grok", name: "Grok", provider: "grok" }]);
    expect(full.summary).toBe("Discussing Postgres vs Redis.");
    expect(full.turns.map((t) => t.turnSeq)).toEqual([1, 2]);
    expect(full.turns[1].uiSurface).toEqual(surface);

    const delta = await store.getRoomCheckpoint("room-alpha", { afterSeq: 1 });
    expect(delta.turns.map((t) => t.turnSeq)).toEqual([2]);

    const cleared = await store.clearRoom("room-alpha");
    expect(cleared.cleared).toBe(true);
    const afterClear = await store.getRoomCheckpoint("room-alpha");
    expect(afterClear.seq).toBe(0);
    expect(afterClear.turns).toEqual([]);
  });

  test("respects preparedStatementsFromEnv in pool options", () => {
    const disabled = voiceRoomPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "0" });
    expect(disabled.prepare).toBe(false);
    const enabled = voiceRoomPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "1" });
    expect(enabled.prepare).toBeUndefined();
  });
});

describe("FileVoiceRoomStore and HA fail-closed behaviour", () => {
  test("persists turns atomically to local JSON file and clears cleanly", async () => {
    const filePath = makeTempFile();
    const store = new FileVoiceRoomStore(filePath);

    const t1 = await store.appendTurn("default", {
      speakerType: "user",
      speakerId: "user",
      speakerName: "You",
      text: "Hello room",
    });
    expect(t1.seq).toBe(1);

    const t2 = await store.appendTurn("default", {
      speakerType: "agent",
      speakerId: "agent-gemini",
      speakerName: "Zephyr",
      text: "Hello!",
      floorHolderId: null,
    });
    expect(t2.seq).toBe(2);

    const reloaded = new FileVoiceRoomStore(filePath);
    const checkpoint = await reloaded.getRoomCheckpoint("default");
    expect(checkpoint.seq).toBe(2);
    expect(checkpoint.turns).toHaveLength(2);

    const cleared = await reloaded.clearRoom("default");
    expect(cleared.cleared).toBe(true);
    expect((await reloaded.getRoomCheckpoint("default")).turns).toHaveLength(0);
  });

  test("fails closed with HTTP 503 in HA mode without a Postgres URL", () => {
    expect(() =>
      createVoiceRoomStore({
        ha: true,
        env: {},
        filePath: makeTempFile(),
      }),
    ).toThrow(HttpError);

    try {
      createVoiceRoomStore({ ha: true, env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(503);
    }
  });
});

describe("Voice room REST endpoints and HA allowlist", () => {
  test("allowlists GET/POST/DELETE room routes in consoleHaRoute", () => {
    expect(consoleHaRoute("GET", "/api/voice/rooms/default")).toBe(true);
    expect(consoleHaRoute("POST", "/api/voice/rooms/default/turns")).toBe(true);
    expect(consoleHaRoute("DELETE", "/api/voice/rooms/default")).toBe(true);
    expect(consoleHaRoute("POST", "/api/voice/rooms/default")).toBe(false);
    expect(consoleHaRoute("PUT", "/api/voice/rooms/default")).toBe(false);
  });

  test("serves GET/POST/DELETE /api/voice/rooms/:roomId and enforces X-AIS-Console on mutations", async () => {
    const fake = createFakeRoomSql();
    const token = "SYNTHETIC_FIXTURE_console_token_0123456789abcdef";
    const app = createApp({
      token,
      port: 47120,
      startedAt: 1_765_238_400_000,
      voice: {
        roomSql: fake.sql,
      },
    });

    const authHeaders = {
      host: "127.0.0.1:47120",
      authorization: `Bearer ${token}`,
    };

    // Missing X-AIS-Console on POST should be rejected (CSRF guard).
    const noCsrf = await app.request("http://127.0.0.1:47120/api/voice/rooms/default/turns", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ speakerId: "user", speakerName: "You", text: "Hi" }),
    });
    expect(noCsrf.status).toBe(403);

    // Valid POST appends turn and returns monotonic seq.
    const postRes = await app.request("http://127.0.0.1:47120/api/voice/rooms/default/turns", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json", "x-ais-console": "1" },
      body: JSON.stringify({
        speakerType: "agent",
        speakerId: "agent-codex",
        speakerName: "Codex",
        text: "All tests are green.",
      }),
    });
    expect(postRes.status).toBe(201);
    const postJson = (await postRes.json()) as { seq: number; turn: { text: string } };
    expect(postJson.seq).toBe(1);
    expect(postJson.turn.text).toBe("All tests are green.");

    // GET returns checkpoint.
    const getRes = await app.request("http://127.0.0.1:47120/api/voice/rooms/default", {
      headers: authHeaders,
    });
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { room: { seq: number; turns: unknown[] }; backend: string };
    expect(getJson.backend).toBe("postgres");
    expect(getJson.room.seq).toBe(1);
    expect(getJson.room.turns).toHaveLength(1);

    // DELETE clears room history.
    const delRes = await app.request("http://127.0.0.1:47120/api/voice/rooms/default", {
      method: "DELETE",
      headers: { ...authHeaders, "x-ais-console": "1" },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { ok: boolean; cleared: boolean };
    expect(delJson).toEqual({ ok: true, cleared: true });
  });

  test("returns 503 on room routes in HA mode without Postgres", async () => {
    const token = "SYNTHETIC_FIXTURE_ha_console_token_0123456789abcdef";
    const app = createApp({
      token,
      port: 47120,
      startedAt: 1_765_238_400_000,
      voice: {
        ha: true,
        env: {},
      },
    });
    const res = await app.request("http://127.0.0.1:47120/api/voice/rooms/default", {
      headers: {
        host: "127.0.0.1:47120",
        authorization: `Bearer ${token}`,
      },
    });
    expect(res.status).toBe(503);
  });

  test("rejects reserved prototype keys in room IDs with HTTP 400", async () => {
    const filePath = makeTempFile();
    const token = "SYNTHETIC_FIXTURE_proto_console_token_0123456789abcdef";
    const app = createApp({
      token,
      port: 47120,
      startedAt: 1_765_238_400_000,
      voice: {
        roomFilePath: filePath,
      },
    });
    const authHeaders = {
      host: "127.0.0.1:47120",
      authorization: `Bearer ${token}`,
    };

    for (const badId of ["constructor", "toString", "__proto__", "prototype", "valueOf", "hasOwnProperty"]) {
      const getRes = await app.request(`http://127.0.0.1:47120/api/voice/rooms/${badId}`, {
        headers: authHeaders,
      });
      expect(getRes.status).toBe(400);

      const postRes = await app.request(`http://127.0.0.1:47120/api/voice/rooms/${badId}/turns`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json", "x-ais-console": "1" },
        body: JSON.stringify({ speakerId: "user", speakerName: "User", text: "Hi" }),
      });
      expect(postRes.status).toBe(400);

      const delRes = await app.request(`http://127.0.0.1:47120/api/voice/rooms/${badId}`, {
        method: "DELETE",
        headers: { ...authHeaders, "x-ais-console": "1" },
      });
      expect(delRes.status).toBe(400);
    }
  });

  test("validates afterSeq, limit, and playedAudioMs as strict non-negative 32-bit integers", async () => {
    const filePath = makeTempFile();
    const token = "SYNTHETIC_FIXTURE_int32_console_token_0123456789abcdef";
    const app = createApp({
      token,
      port: 47120,
      startedAt: 1_765_238_400_000,
      voice: {
        roomFilePath: filePath,
      },
    });
    const authHeaders = {
      host: "127.0.0.1:47120",
      authorization: `Bearer ${token}`,
    };

    for (const badQuery of [
      "afterSeq=-1",
      "afterSeq=12abc",
      "afterSeq=1.5",
      "afterSeq=2147483648",
      "limit=0",
      "limit=10px",
      "limit=2147483648",
    ]) {
      const res = await app.request(`http://127.0.0.1:47120/api/voice/rooms/default?${badQuery}`, {
        headers: authHeaders,
      });
      expect(res.status).toBe(400);
    }

    for (const badMs of [-1, 1.5, 2_147_483_648, "100"]) {
      const res = await app.request("http://127.0.0.1:47120/api/voice/rooms/default/turns", {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json", "x-ais-console": "1" },
        body: JSON.stringify({
          speakerId: "agent-a",
          speakerName: "Eve",
          text: "Test",
          playedAudioMs: badMs,
        }),
      });
      expect(res.status).toBe(400);
    }
  });
});
