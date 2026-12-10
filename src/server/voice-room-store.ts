import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SQL } from "bun";
import { databaseMetrics } from "../gateway/pg-db-metrics.ts";
import { createRouteGuard, instrumentSql } from "../gateway/pg-instrument.ts";
import {
  applicationName,
  dbFeaturesFromEnv,
  GATEWAY_SESSION_URL_ENV,
  preparedStatementsFromEnv,
  sessionUrlFromEnv,
  workloadFromEnv,
} from "../gateway/pg-routes.ts";
import { aisVoiceRoomsPath } from "../shared/ais-home.ts";
import { consoleHaEnabled } from "./console-ha.ts";
import { HttpError } from "./types.ts";
import { resolveVoiceAgentsDatabaseUrl, type VoiceAgentsSql } from "./voice-agents-store.ts";

export type VoiceRoomSql = VoiceAgentsSql;

export type VoiceRoomSpeakerType = "user" | "agent" | "system";

export interface VoiceRoomRosterEntry {
  id: string;
  name: string;
  provider?: string;
}

export interface VoiceRoomTurnRecord {
  roomId: string;
  turnSeq: number;
  turnId: string;
  speakerType: VoiceRoomSpeakerType;
  speakerId: string;
  speakerName: string;
  text: string;
  interrupted: boolean;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: Record<string, unknown>;
  createdAt: string;
}

export interface VoiceRoomCheckpoint {
  roomId: string;
  seq: number;
  floorHolderId: string | null;
  roster: VoiceRoomRosterEntry[];
  summary: string;
  turns: VoiceRoomTurnRecord[];
  updatedAt: string;
}

export interface VoiceRoomTurnInput {
  turnId?: string;
  speakerType?: VoiceRoomSpeakerType;
  speakerId: string;
  speakerName: string;
  text: string;
  interrupted?: boolean;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: Record<string, unknown> | null;
  floorHolderId?: string | null;
  roster?: VoiceRoomRosterEntry[];
  summary?: string;
}

export interface VoiceRoomAppendResult {
  seq: number;
  turn: VoiceRoomTurnRecord;
  checkpoint: VoiceRoomCheckpoint;
}

export interface VoiceRoomArchiveMeta {
  id: string;
  roomId: string;
  title: string;
  summary: string;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceRoomArchive extends VoiceRoomArchiveMeta {
  roster: VoiceRoomRosterEntry[];
  turns: VoiceRoomTurnRecord[];
}

export interface VoiceRoomArchiveResult {
  archive: VoiceRoomArchiveMeta | null;
  checkpoint: VoiceRoomCheckpoint;
}

export interface VoiceRoomStore {
  readonly backend: "postgres" | "file";
  getRoomCheckpoint(
    roomId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<VoiceRoomCheckpoint>;
  appendTurn(roomId: string, input: VoiceRoomTurnInput): Promise<VoiceRoomAppendResult>;
  clearRoom(roomId: string): Promise<{ cleared: boolean }>;
  archiveRoom(roomId: string, opts?: { title?: string }): Promise<VoiceRoomArchiveResult>;
  listArchives(roomId: string): Promise<VoiceRoomArchiveMeta[]>;
  getArchive(roomId: string, archiveId: string): Promise<VoiceRoomArchive>;
  renameArchive(roomId: string, archiveId: string, title: unknown): Promise<VoiceRoomArchiveMeta>;
  deleteArchive(roomId: string, archiveId: string): Promise<{ deleted: boolean }>;
  close?(): Promise<void>;
}

const VALID_SPEAKER_TYPES = new Set<VoiceRoomSpeakerType>(["user", "agent", "system"]);
const RESERVED_PROTOTYPE_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);
const MAX_INT32 = 2_147_483_647;
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 160;
const MAX_TEXT_CHARS = 32_000;
const MAX_SUMMARY_CHARS = 16_000;
const MAX_UI_SURFACE_BYTES = 32_768;
const MAX_ROSTER_ENTRIES = 32;
const DEFAULT_TURN_LIMIT = 100;
const MAX_TURN_LIMIT = 500;
const MAX_FILE_TURNS_PER_ROOM = 500;
const MAX_ARCHIVE_TITLE_CHARS = 160;
const MAX_ARCHIVE_LIST = 100;
const MAX_FILE_ARCHIVES_PER_ROOM = 200;
const DEFAULT_ARCHIVE_TITLE = "Archive chat";

/** Arbitrary constant key serialising concurrent voice_rooms schema bootstraps. */
const VOICE_ROOMS_SCHEMA_LOCK_KEY = 7_410_201;

export function validateVoiceRoomId(value: string): string {
  return validateIdentifier(value, "roomId");
}

function validateIdentifier(value: string, label: string, maxLen = MAX_ID_CHARS): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    RESERVED_PROTOTYPE_KEYS.has(trimmed) ||
    /[\x00-\x1f\x7f\s?#%]/.test(trimmed)
  ) {
    throw new HttpError(400, `invalid ${label}`);
  }
  return trimmed;
}

function validateLabel(value: unknown, label: string, maxLen = MAX_NAME_CHARS): string {
  if (typeof value !== "string") throw new HttpError(400, `"${label}" is required`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\x00") || trimmed.length > maxLen) {
    throw new HttpError(400, `invalid ${label}`);
  }
  return trimmed;
}

function optionalLabel(value: unknown, label: string, maxLen = MAX_NAME_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `invalid ${label}`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("\x00") || trimmed.length > maxLen) {
    throw new HttpError(400, `invalid ${label}`);
  }
  return trimmed;
}

function normalizeRoster(raw: unknown): VoiceRoomRosterEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, '"roster" must be an array');
  if (raw.length > MAX_ROSTER_ENTRIES) {
    throw new HttpError(400, `"roster" exceeds ${MAX_ROSTER_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  const out: VoiceRoomRosterEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(400, "invalid roster entry");
    }
    const rec = item as Record<string, unknown>;
    const id = validateIdentifier(typeof rec.id === "string" ? rec.id : "", "roster.id");
    if (seen.has(id)) continue;
    seen.add(id);
    const name = validateLabel(rec.name, "roster.name");
    const provider =
      typeof rec.provider === "string" && rec.provider.trim()
        ? validateIdentifier(rec.provider, "roster.provider", 64)
        : undefined;
    out.push({ id, name, ...(provider ? { provider } : {}) });
  }
  return out;
}

function normalizeUiSurface(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, '"uiSurface" must be a JSON object');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new HttpError(400, '"uiSurface" must be serializable JSON');
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_UI_SURFACE_BYTES) {
    throw new HttpError(400, `"uiSurface" exceeds ${MAX_UI_SURFACE_BYTES} bytes`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

export interface NormalizedVoiceRoomTurnInput {
  turnId?: string;
  speakerType: VoiceRoomSpeakerType;
  speakerId: string;
  speakerName: string;
  text: string;
  interrupted: boolean;
  interruptedBy?: string;
  playedAudioMs?: number;
  uiSurface?: Record<string, unknown>;
  floorHolderId?: string | null;
  roster?: VoiceRoomRosterEntry[];
  summary?: string;
}

export function normalizeVoiceRoomTurnInput(input: VoiceRoomTurnInput): NormalizedVoiceRoomTurnInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "room turn payload must be a JSON object");
  }
  const speakerType: VoiceRoomSpeakerType =
    input.speakerType === undefined
      ? "agent"
      : VALID_SPEAKER_TYPES.has(input.speakerType)
        ? input.speakerType
        : (() => {
            throw new HttpError(400, '"speakerType" must be one of: user, agent, system');
          })();

  const speakerId = validateIdentifier(
    typeof input.speakerId === "string" ? input.speakerId : "",
    "speakerId",
  );
  const speakerName = validateLabel(input.speakerName, "speakerName");

  if (typeof input.text !== "string") {
    throw new HttpError(400, '"text" is required');
  }
  if (input.text.includes("\x00")) {
    throw new HttpError(400, 'invalid "text"');
  }
  const text = input.text.trim();
  if (text.length > MAX_TEXT_CHARS) {
    throw new HttpError(400, `"text" exceeds ${MAX_TEXT_CHARS} characters`);
  }

  const uiSurface = normalizeUiSurface(input.uiSurface);
  if (text.length === 0 && !uiSurface) {
    throw new HttpError(400, '"text" or "uiSurface" is required');
  }

  const turnId =
    input.turnId !== undefined && input.turnId !== null && String(input.turnId).trim().length > 0
      ? validateIdentifier(String(input.turnId), "turnId")
      : undefined;

  const interrupted = Boolean(input.interrupted);
  const interruptedBy = optionalLabel(input.interruptedBy, "interruptedBy");

  let playedAudioMs: number | undefined;
  if (input.playedAudioMs !== undefined && input.playedAudioMs !== null) {
    if (
      typeof input.playedAudioMs !== "number" ||
      !Number.isInteger(input.playedAudioMs) ||
      input.playedAudioMs < 0 ||
      input.playedAudioMs > MAX_INT32
    ) {
      throw new HttpError(400, 'invalid "playedAudioMs"');
    }
    playedAudioMs = input.playedAudioMs;
  }

  let floorHolderId: string | null | undefined;
  if (input.floorHolderId === null) {
    floorHolderId = null;
  } else if (input.floorHolderId !== undefined) {
    if (typeof input.floorHolderId !== "string") {
      throw new HttpError(400, 'invalid "floorHolderId"');
    }
    const trimmed = input.floorHolderId.trim();
    floorHolderId = trimmed.length > 0 ? validateIdentifier(trimmed, "floorHolderId") : null;
  }

  const roster = normalizeRoster(input.roster);

  let summary: string | undefined;
  if (input.summary !== undefined && input.summary !== null) {
    if (typeof input.summary !== "string" || input.summary.includes("\x00")) {
      throw new HttpError(400, 'invalid "summary"');
    }
    if (input.summary.length > MAX_SUMMARY_CHARS) {
      throw new HttpError(400, `"summary" exceeds ${MAX_SUMMARY_CHARS} characters`);
    }
    summary = input.summary;
  }

  return {
    ...(turnId ? { turnId } : {}),
    speakerType,
    speakerId,
    speakerName,
    text,
    interrupted,
    ...(interruptedBy ? { interruptedBy } : {}),
    ...(playedAudioMs !== undefined ? { playedAudioMs } : {}),
    ...(uiSurface ? { uiSurface } : {}),
    ...(floorHolderId !== undefined ? { floorHolderId } : {}),
    ...(roster !== undefined ? { roster } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

function normalizeLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_TURN_LIMIT;
  return Math.max(1, Math.min(MAX_TURN_LIMIT, Math.trunc(limit)));
}

function normalizeAfterSeq(afterSeq?: number): number {
  if (afterSeq === undefined || !Number.isFinite(afterSeq)) return 0;
  return Math.max(0, Math.trunc(afterSeq));
}

function isoString(value: unknown, fallback: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallback;
}

function parseRosterJson(raw: unknown): VoiceRoomRosterEntry[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is VoiceRoomRosterEntry =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as { id?: unknown }).id === "string" &&
        typeof (entry as { name?: unknown }).name === "string",
    );
  } catch {
    return [];
  }
}

function parseUiSurfaceJson(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore corrupt JSON rather than breaking checkpoint hydration.
  }
  return undefined;
}

interface PgVoiceRoomRow {
  room_id: string;
  seq: number | string;
  floor_holder_id?: string | null;
  roster_json?: string | null;
  summary?: string | null;
  updated_at?: Date | string | null;
}

interface PgVoiceRoomTurnRow {
  room_id: string;
  turn_seq: number | string;
  turn_id?: string | null;
  speaker_type?: string | null;
  speaker_id: string;
  speaker_name: string;
  text: string;
  interrupted?: boolean | null;
  interrupted_by?: string | null;
  played_audio_ms?: number | string | null;
  ui_surface_json?: string | null;
  created_at?: Date | string | null;
}

function toInt(value: number | string | null | undefined, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function turnRowToRecord(row: PgVoiceRoomTurnRow): VoiceRoomTurnRecord {
  const nowIso = new Date().toISOString();
  const seq = toInt(row.turn_seq, 0);
  const speakerType: VoiceRoomSpeakerType = VALID_SPEAKER_TYPES.has(
    row.speaker_type as VoiceRoomSpeakerType,
  )
    ? (row.speaker_type as VoiceRoomSpeakerType)
    : "agent";
  const uiSurface = parseUiSurfaceJson(row.ui_surface_json);
  const playedAudioMs =
    row.played_audio_ms !== undefined && row.played_audio_ms !== null
      ? toInt(row.played_audio_ms, 0)
      : undefined;
  return {
    roomId: String(row.room_id),
    turnSeq: seq,
    turnId: row.turn_id?.trim() || `turn-${seq}`,
    speakerType,
    speakerId: String(row.speaker_id),
    speakerName: String(row.speaker_name),
    text: typeof row.text === "string" ? row.text : "",
    interrupted: Boolean(row.interrupted),
    ...(row.interrupted_by ? { interruptedBy: String(row.interrupted_by) } : {}),
    ...(playedAudioMs !== undefined ? { playedAudioMs } : {}),
    ...(uiSurface ? { uiSurface } : {}),
    createdAt: isoString(row.created_at, nowIso),
  };
}

function validateArchiveId(value: string): string {
  return validateIdentifier(value, "archiveId");
}

export function normalizeArchiveTitle(value: unknown): string {
  if (typeof value !== "string") throw new HttpError(400, '"title" is required');
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\x00") || trimmed.length > MAX_ARCHIVE_TITLE_CHARS) {
    throw new HttpError(400, "invalid title");
  }
  return trimmed;
}

function archiveTitleOrDefault(value: unknown): string {
  if (typeof value === "string" && value.trim()) return normalizeArchiveTitle(value);
  return DEFAULT_ARCHIVE_TITLE;
}

function newArchiveId(): string {
  return `arc-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
}

function archiveMeta(a: VoiceRoomArchive | VoiceRoomArchiveMeta): VoiceRoomArchiveMeta {
  return {
    id: a.id,
    roomId: a.roomId,
    title: a.title,
    summary: a.summary,
    turnCount: a.turnCount,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

function emptyCheckpoint(roomId: string): VoiceRoomCheckpoint {
  return {
    roomId,
    seq: 0,
    floorHolderId: null,
    roster: [],
    summary: "",
    turns: [],
    updatedAt: new Date().toISOString(),
  };
}

function jsonColumn<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

interface PgArchiveRow {
  id: string;
  room_id: string;
  title: string;
  summary?: string | null;
  roster?: unknown;
  turns?: unknown;
  turn_count?: number | string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
}

function archiveRowToMeta(row: PgArchiveRow): VoiceRoomArchiveMeta {
  const nowIso = new Date().toISOString();
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    title: String(row.title),
    summary: typeof row.summary === "string" ? row.summary : "",
    turnCount: toInt(row.turn_count, 0),
    createdAt: isoString(row.created_at, nowIso),
    updatedAt: isoString(row.updated_at, nowIso),
  };
}

function archiveRowToFull(row: PgArchiveRow): VoiceRoomArchive {
  const roster = jsonColumn<unknown>(row.roster, []);
  const turns = jsonColumn<unknown>(row.turns, []);
  return {
    ...archiveRowToMeta(row),
    roster: Array.isArray(roster) ? (roster as VoiceRoomRosterEntry[]) : [],
    turns: Array.isArray(turns) ? (turns as VoiceRoomTurnRecord[]) : [],
  };
}

/**
 * Postgres-backed durable room broker for `/voice` multi-agent rooms.
 * Transaction-pooler safe: uses only DDL inside a transaction with advisory xact lock
 * and parameterized CRUD.
 */
export class PostgresVoiceRoomStore implements VoiceRoomStore {
  readonly backend = "postgres" as const;
  private schemaReady: Promise<void> | undefined;

  constructor(
    private readonly sql: VoiceRoomSql,
    private readonly closeFn?: () => Promise<void>,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        const runSchema = async (tx: VoiceRoomSql): Promise<void> => {
          await tx`SET LOCAL lock_timeout = '5000'`;
          await tx`SELECT pg_advisory_xact_lock(${VOICE_ROOMS_SCHEMA_LOCK_KEY})`;
          await tx`
            CREATE TABLE IF NOT EXISTS voice_rooms (
              room_id TEXT PRIMARY KEY,
              seq INTEGER NOT NULL DEFAULT 0,
              floor_holder_id TEXT,
              roster_json TEXT NOT NULL DEFAULT '[]',
              summary TEXT NOT NULL DEFAULT '',
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
          `;
          await tx`
            CREATE TABLE IF NOT EXISTS voice_room_turns (
              room_id TEXT NOT NULL REFERENCES voice_rooms(room_id) ON DELETE CASCADE,
              turn_seq INTEGER NOT NULL,
              turn_id TEXT NOT NULL,
              speaker_type TEXT NOT NULL DEFAULT 'agent',
              speaker_id TEXT NOT NULL,
              speaker_name TEXT NOT NULL,
              text TEXT NOT NULL,
              interrupted BOOLEAN NOT NULL DEFAULT FALSE,
              interrupted_by TEXT,
              played_audio_ms INTEGER,
              ui_surface_json TEXT,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              PRIMARY KEY (room_id, turn_seq)
            )
          `;
          await tx`
            CREATE INDEX IF NOT EXISTS voice_room_turns_room_seq_idx
            ON voice_room_turns (room_id, turn_seq DESC)
          `;
          await tx`
            CREATE TABLE IF NOT EXISTS voice_room_archives (
              id TEXT PRIMARY KEY,
              room_id TEXT NOT NULL,
              title TEXT NOT NULL,
              summary TEXT NOT NULL DEFAULT '',
              roster JSONB NOT NULL DEFAULT '[]'::jsonb,
              turns JSONB NOT NULL DEFAULT '[]'::jsonb,
              turn_count INT NOT NULL DEFAULT 0,
              created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
          `;
          await tx`
            CREATE INDEX IF NOT EXISTS voice_room_archives_room_created_idx
            ON voice_room_archives (room_id, created_at DESC)
          `;
        };
        if (typeof this.sql.begin === "function") {
          await this.sql.begin(runSchema);
        } else {
          await runSchema(this.sql);
        }
      })().catch((err) => {
        this.schemaReady = undefined;
        throw err;
      });
    }
    await this.schemaReady;
  }

  async getRoomCheckpoint(
    roomId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<VoiceRoomCheckpoint> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const afterSeq = normalizeAfterSeq(opts?.afterSeq);
    const limit = normalizeLimit(opts?.limit);
    await this.ensureSchema();

    const runRead = async (tx: VoiceRoomSql): Promise<VoiceRoomCheckpoint> => {
      const roomRows = (await tx`
        SELECT room_id, seq, floor_holder_id, roster_json, summary, updated_at
        FROM voice_rooms
        WHERE room_id = ${cleanRoomId}
      `) as PgVoiceRoomRow[];
      const roomRow = roomRows[0];
      const nowIso = new Date().toISOString();
      if (!roomRow) {
        return {
          roomId: cleanRoomId,
          seq: 0,
          floorHolderId: null,
          roster: [],
          summary: "",
          turns: [],
          updatedAt: nowIso,
        };
      }

      const turnRows = (await tx`
        SELECT
          room_id,
          turn_seq,
          turn_id,
          speaker_type,
          speaker_id,
          speaker_name,
          text,
          interrupted,
          interrupted_by,
          played_audio_ms,
          ui_surface_json,
          created_at
        FROM voice_room_turns
        WHERE room_id = ${cleanRoomId}
          AND turn_seq > ${afterSeq}
        ORDER BY turn_seq DESC
        LIMIT ${limit}
      `) as PgVoiceRoomTurnRow[];

      const turns = turnRows.map(turnRowToRecord).reverse();
      const maxTurnSeq = turns.reduce((max, t) => Math.max(max, t.turnSeq), 0);
      return {
        roomId: cleanRoomId,
        seq: Math.max(toInt(roomRow.seq, 0), maxTurnSeq),
        floorHolderId: roomRow.floor_holder_id ?? null,
        roster: parseRosterJson(roomRow.roster_json),
        summary: typeof roomRow.summary === "string" ? roomRow.summary : "",
        turns,
        updatedAt: isoString(roomRow.updated_at, nowIso),
      };
    };

    if (typeof this.sql.begin === "function") {
      return await this.sql.begin(runRead);
    }
    return await runRead(this.sql);
  }

  async appendTurn(roomId: string, input: VoiceRoomTurnInput): Promise<VoiceRoomAppendResult> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const clean = normalizeVoiceRoomTurnInput(input);
    await this.ensureSchema();

    const runAppend = async (tx: VoiceRoomSql): Promise<VoiceRoomAppendResult> => {
      const hasFloorHolder = clean.floorHolderId !== undefined;
      const floorHolderParam = clean.floorHolderId ?? null;
      const rosterJsonParam = clean.roster !== undefined ? JSON.stringify(clean.roster) : null;
      const summaryParam = clean.summary !== undefined ? clean.summary : null;

      const roomRows = (await tx`
        INSERT INTO voice_rooms (
          room_id,
          seq,
          floor_holder_id,
          roster_json,
          summary,
          created_at,
          updated_at
        )
        VALUES (
          ${cleanRoomId},
          1,
          ${floorHolderParam},
          ${rosterJsonParam ?? "[]"},
          ${summaryParam ?? ""},
          NOW(),
          NOW()
        )
        ON CONFLICT (room_id) DO UPDATE SET
          seq = voice_rooms.seq + 1,
          floor_holder_id = CASE WHEN ${hasFloorHolder} THEN ${floorHolderParam} ELSE voice_rooms.floor_holder_id END,
          roster_json = COALESCE(${rosterJsonParam}, voice_rooms.roster_json),
          summary = COALESCE(${summaryParam}, voice_rooms.summary),
          updated_at = NOW()
        RETURNING room_id, seq, floor_holder_id, roster_json, summary, updated_at
      `) as PgVoiceRoomRow[];

      const roomRow = roomRows[0];
      if (!roomRow) {
        throw new HttpError(500, "voice room turn append returned no room row");
      }
      const seq = toInt(roomRow.seq, 1);
      const turnId = clean.turnId ?? `turn-${seq}`;
      const uiSurfaceJson = clean.uiSurface ? JSON.stringify(clean.uiSurface) : null;

      const insertedRows = (await tx`
        INSERT INTO voice_room_turns (
          room_id,
          turn_seq,
          turn_id,
          speaker_type,
          speaker_id,
          speaker_name,
          text,
          interrupted,
          interrupted_by,
          played_audio_ms,
          ui_surface_json,
          created_at
        )
        VALUES (
          ${cleanRoomId},
          ${seq},
          ${turnId},
          ${clean.speakerType},
          ${clean.speakerId},
          ${clean.speakerName},
          ${clean.text},
          ${clean.interrupted},
          ${clean.interruptedBy ?? null},
          ${clean.playedAudioMs ?? null},
          ${uiSurfaceJson},
          NOW()
        )
        RETURNING
          room_id,
          turn_seq,
          turn_id,
          speaker_type,
          speaker_id,
          speaker_name,
          text,
          interrupted,
          interrupted_by,
          played_audio_ms,
          ui_surface_json,
          created_at
      `) as PgVoiceRoomTurnRow[];

      const turnRow = insertedRows[0];
      const nowIso = new Date().toISOString();
      const turn: VoiceRoomTurnRecord = turnRow
        ? turnRowToRecord(turnRow)
        : {
            roomId: cleanRoomId,
            turnSeq: seq,
            turnId,
            speakerType: clean.speakerType,
            speakerId: clean.speakerId,
            speakerName: clean.speakerName,
            text: clean.text,
            interrupted: clean.interrupted,
            ...(clean.interruptedBy ? { interruptedBy: clean.interruptedBy } : {}),
            ...(clean.playedAudioMs !== undefined ? { playedAudioMs: clean.playedAudioMs } : {}),
            ...(clean.uiSurface ? { uiSurface: clean.uiSurface } : {}),
            createdAt: nowIso,
          };

      const checkpoint: VoiceRoomCheckpoint = {
        roomId: cleanRoomId,
        seq,
        floorHolderId: roomRow.floor_holder_id ?? null,
        roster: parseRosterJson(roomRow.roster_json),
        summary: typeof roomRow.summary === "string" ? roomRow.summary : "",
        turns: [turn],
        updatedAt: isoString(roomRow.updated_at, nowIso),
      };

      return { seq, turn, checkpoint };
    };

    if (typeof this.sql.begin === "function") {
      return await this.sql.begin(runAppend);
    }
    return await runAppend(this.sql);
  }

  async clearRoom(roomId: string): Promise<{ cleared: boolean }> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    await this.ensureSchema();
    const runClear = async (tx: VoiceRoomSql): Promise<{ cleared: boolean }> => {
      await tx`DELETE FROM voice_room_turns WHERE room_id = ${cleanRoomId}`;
      const rows = (await tx`
        DELETE FROM voice_rooms
        WHERE room_id = ${cleanRoomId}
        RETURNING room_id
      `) as Array<{ room_id?: string }>;
      return { cleared: rows.length > 0 };
    };
    if (typeof this.sql.begin === "function") {
      return await this.sql.begin(runClear);
    }
    return await runClear(this.sql);
  }

  async archiveRoom(roomId: string, opts?: { title?: string }): Promise<VoiceRoomArchiveResult> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const title = archiveTitleOrDefault(opts?.title);
    await this.ensureSchema();
    const runArchive = async (tx: VoiceRoomSql): Promise<VoiceRoomArchiveResult> => {
      const roomRows = (await tx`
        SELECT room_id, seq, floor_holder_id, roster_json, summary, updated_at
        FROM voice_rooms
        WHERE room_id = ${cleanRoomId}
        FOR UPDATE
      `) as PgVoiceRoomRow[];
      const roomRow = roomRows[0];
      if (!roomRow) return { archive: null, checkpoint: emptyCheckpoint(cleanRoomId) };
      const turnRows = (await tx`
        SELECT
          room_id,
          turn_seq,
          turn_id,
          speaker_type,
          speaker_id,
          speaker_name,
          text,
          interrupted,
          interrupted_by,
          played_audio_ms,
          ui_surface_json,
          created_at
        FROM voice_room_turns
        WHERE room_id = ${cleanRoomId}
        ORDER BY turn_seq ASC
      `) as PgVoiceRoomTurnRow[];
      const turns = turnRows.map(turnRowToRecord);
      const summary = typeof roomRow.summary === "string" ? roomRow.summary : "";
      let archive: VoiceRoomArchiveMeta | null = null;
      if (turns.length > 0 || summary.trim().length > 0) {
        const roster = parseRosterJson(roomRow.roster_json);
        const inserted = (await tx`
          INSERT INTO voice_room_archives (id, room_id, title, summary, roster, turns, turn_count)
          VALUES (
            ${newArchiveId()},
            ${cleanRoomId},
            ${title},
            ${summary},
            ${JSON.stringify(roster)}::jsonb,
            ${JSON.stringify(turns)}::jsonb,
            ${turns.length}
          )
          RETURNING id, room_id, title, summary, turn_count, created_at, updated_at
        `) as PgArchiveRow[];
        if (!inserted[0]) throw new HttpError(500, "voice room archive insert returned no row");
        archive = archiveRowToMeta(inserted[0]);
      }
      await tx`DELETE FROM voice_room_turns WHERE room_id = ${cleanRoomId}`;
      await tx`DELETE FROM voice_rooms WHERE room_id = ${cleanRoomId}`;
      return { archive, checkpoint: emptyCheckpoint(cleanRoomId) };
    };
    if (typeof this.sql.begin === "function") return await this.sql.begin(runArchive);
    return await runArchive(this.sql);
  }

  async listArchives(roomId: string): Promise<VoiceRoomArchiveMeta[]> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT id, room_id, title, summary, turn_count, created_at, updated_at
      FROM voice_room_archives
      WHERE room_id = ${cleanRoomId}
      ORDER BY created_at DESC
      LIMIT ${MAX_ARCHIVE_LIST}
    `) as PgArchiveRow[];
    return rows.map(archiveRowToMeta);
  }

  async getArchive(roomId: string, archiveId: string): Promise<VoiceRoomArchive> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT id, room_id, title, summary, roster, turns, turn_count, created_at, updated_at
      FROM voice_room_archives
      WHERE room_id = ${cleanRoomId} AND id = ${cleanId}
    `) as PgArchiveRow[];
    if (!rows[0]) throw new HttpError(404, "archive not found");
    return archiveRowToFull(rows[0]);
  }

  async renameArchive(roomId: string, archiveId: string, title: unknown): Promise<VoiceRoomArchiveMeta> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    const cleanTitle = normalizeArchiveTitle(title);
    await this.ensureSchema();
    const rows = (await this.sql`
      UPDATE voice_room_archives
      SET title = ${cleanTitle}, updated_at = now()
      WHERE room_id = ${cleanRoomId} AND id = ${cleanId}
      RETURNING id, room_id, title, summary, turn_count, created_at, updated_at
    `) as PgArchiveRow[];
    if (!rows[0]) throw new HttpError(404, "archive not found");
    return archiveRowToMeta(rows[0]);
  }

  async deleteArchive(roomId: string, archiveId: string): Promise<{ deleted: boolean }> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    await this.ensureSchema();
    const rows = (await this.sql`
      DELETE FROM voice_room_archives
      WHERE room_id = ${cleanRoomId} AND id = ${cleanId}
      RETURNING id
    `) as Array<{ id?: string }>;
    return { deleted: rows.length > 0 };
  }

  async close(): Promise<void> {
    await this.closeFn?.();
  }
}

interface StoredRoomsFilePayload {
  version: 1;
  rooms: Record<string, VoiceRoomCheckpoint>;
  archives: VoiceRoomArchive[];
}

/**
 * Local JSON file fallback (`~/.ais/voice/rooms.json`) for standalone non-HA
 * `ais web` installs when Postgres is not configured.
 */
export class FileVoiceRoomStore implements VoiceRoomStore {
  readonly backend = "file" as const;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly filePath: string = aisVoiceRoomsPath()) {}

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readAllUnsafe(): Promise<Record<string, VoiceRoomCheckpoint>> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return Object.create(null) as Record<string, VoiceRoomCheckpoint>;
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return Object.create(null) as Record<string, VoiceRoomCheckpoint>;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.create(null) as Record<string, VoiceRoomCheckpoint>;
    }
    const roomsObj = (parsed as { rooms?: unknown }).rooms;
    if (!roomsObj || typeof roomsObj !== "object" || Array.isArray(roomsObj)) {
      return Object.create(null) as Record<string, VoiceRoomCheckpoint>;
    }
    const out = Object.create(null) as Record<string, VoiceRoomCheckpoint>;
    for (const [key, value] of Object.entries(roomsObj as Record<string, unknown>)) {
      if (RESERVED_PROTOTYPE_KEYS.has(key)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      const turns = Array.isArray(rec.turns)
        ? (rec.turns.filter((t) => t && typeof t === "object") as VoiceRoomTurnRecord[])
        : [];
      const maxTurnSeq = turns.reduce((max, t) => Math.max(max, toInt(t.turnSeq, 0)), 0);
      out[key] = {
        roomId: typeof rec.roomId === "string" ? rec.roomId : key,
        seq: Math.max(toInt(rec.seq as number | string, 0), maxTurnSeq),
        floorHolderId: typeof rec.floorHolderId === "string" ? rec.floorHolderId : null,
        roster: Array.isArray(rec.roster) ? (rec.roster as VoiceRoomRosterEntry[]) : [],
        summary: typeof rec.summary === "string" ? rec.summary : "",
        turns,
        updatedAt: isoString(rec.updatedAt, new Date().toISOString()),
      };
    }
    return out;
  }

  private async readArchivesUnsafe(): Promise<VoiceRoomArchive[]> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.filePath, "utf8"));
    } catch {
      return [];
    }
    const raw = (parsed as { archives?: unknown } | null)?.archives;
    if (!Array.isArray(raw)) return [];
    const out: VoiceRoomArchive[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || typeof rec.roomId !== "string") continue;
      const nowIso = new Date().toISOString();
      const turns = Array.isArray(rec.turns) ? (rec.turns as VoiceRoomTurnRecord[]) : [];
      out.push({
        id: rec.id,
        roomId: rec.roomId,
        title: typeof rec.title === "string" ? rec.title : DEFAULT_ARCHIVE_TITLE,
        summary: typeof rec.summary === "string" ? rec.summary : "",
        turnCount: toInt(rec.turnCount as number | string, turns.length),
        roster: Array.isArray(rec.roster) ? (rec.roster as VoiceRoomRosterEntry[]) : [],
        turns,
        createdAt: isoString(rec.createdAt, nowIso),
        updatedAt: isoString(rec.updatedAt, nowIso),
      });
    }
    return out;
  }

  private async writeAllUnsafe(
    rooms: Record<string, VoiceRoomCheckpoint>,
    archivesIn?: VoiceRoomArchive[],
  ): Promise<void> {
    const archives = archivesIn ?? (await this.readArchivesUnsafe());
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const payload: StoredRoomsFilePayload = { version: 1, rooms, archives };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async getRoomCheckpoint(
    roomId: string,
    opts?: { afterSeq?: number; limit?: number },
  ): Promise<VoiceRoomCheckpoint> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const afterSeq = normalizeAfterSeq(opts?.afterSeq);
    const limit = normalizeLimit(opts?.limit);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      const existing = Object.hasOwn(rooms, cleanRoomId) ? rooms[cleanRoomId] : undefined;
      if (!existing) {
        return {
          roomId: cleanRoomId,
          seq: 0,
          floorHolderId: null,
          roster: [],
          summary: "",
          turns: [],
          updatedAt: new Date().toISOString(),
        };
      }
      const filtered = existing.turns
        .filter((t) => t.turnSeq > afterSeq)
        .sort((a, b) => a.turnSeq - b.turnSeq);
      const turns = filtered.length > limit ? filtered.slice(-limit) : filtered;
      const maxTurnSeq = existing.turns.reduce((max, t) => Math.max(max, t.turnSeq), 0);
      return {
        ...existing,
        seq: Math.max(existing.seq, maxTurnSeq),
        turns,
      };
    });
  }

  async appendTurn(roomId: string, input: VoiceRoomTurnInput): Promise<VoiceRoomAppendResult> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const clean = normalizeVoiceRoomTurnInput(input);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      const nowIso = new Date().toISOString();
      const existing = Object.hasOwn(rooms, cleanRoomId)
        ? rooms[cleanRoomId]
        : {
            roomId: cleanRoomId,
            seq: 0,
            floorHolderId: null,
            roster: [],
            summary: "",
            turns: [],
            updatedAt: nowIso,
          };
      const seq = existing.seq + 1;
      const turn: VoiceRoomTurnRecord = {
        roomId: cleanRoomId,
        turnSeq: seq,
        turnId: clean.turnId ?? `turn-${seq}`,
        speakerType: clean.speakerType,
        speakerId: clean.speakerId,
        speakerName: clean.speakerName,
        text: clean.text,
        interrupted: clean.interrupted,
        ...(clean.interruptedBy ? { interruptedBy: clean.interruptedBy } : {}),
        ...(clean.playedAudioMs !== undefined ? { playedAudioMs: clean.playedAudioMs } : {}),
        ...(clean.uiSurface ? { uiSurface: clean.uiSurface } : {}),
        createdAt: nowIso,
      };
      const nextTurns = [...existing.turns, turn].slice(-MAX_FILE_TURNS_PER_ROOM);
      const updated: VoiceRoomCheckpoint = {
        roomId: cleanRoomId,
        seq,
        floorHolderId:
          clean.floorHolderId !== undefined ? clean.floorHolderId : existing.floorHolderId,
        roster: clean.roster !== undefined ? clean.roster : existing.roster,
        summary: clean.summary !== undefined ? clean.summary : existing.summary,
        turns: nextTurns,
        updatedAt: nowIso,
      };
      rooms[cleanRoomId] = updated;
      await this.writeAllUnsafe(rooms);
      return {
        seq,
        turn,
        checkpoint: {
          ...updated,
          turns: [turn],
        },
      };
    });
  }

  async clearRoom(roomId: string): Promise<{ cleared: boolean }> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      if (!Object.hasOwn(rooms, cleanRoomId)) {
        return { cleared: false };
      }
      delete rooms[cleanRoomId];
      await this.writeAllUnsafe(rooms);
      return { cleared: true };
    });
  }

  async archiveRoom(roomId: string, opts?: { title?: string }): Promise<VoiceRoomArchiveResult> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const title = archiveTitleOrDefault(opts?.title);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      const existing = Object.hasOwn(rooms, cleanRoomId) ? rooms[cleanRoomId] : undefined;
      if (!existing) return { archive: null, checkpoint: emptyCheckpoint(cleanRoomId) };
      let archive: VoiceRoomArchiveMeta | null = null;
      let archives = await this.readArchivesUnsafe();
      if (existing.turns.length > 0 || existing.summary.trim().length > 0) {
        const nowIso = new Date().toISOString();
        const full: VoiceRoomArchive = {
          id: newArchiveId(),
          roomId: cleanRoomId,
          title,
          summary: existing.summary,
          turnCount: existing.turns.length,
          roster: existing.roster,
          turns: existing.turns,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        archive = archiveMeta(full);
        archives = [...archives, full];
        const forRoom = archives.filter((a) => a.roomId === cleanRoomId);
        if (forRoom.length > MAX_FILE_ARCHIVES_PER_ROOM) {
          const drop = new Set(
            forRoom
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .slice(0, forRoom.length - MAX_FILE_ARCHIVES_PER_ROOM)
              .map((a) => a.id),
          );
          archives = archives.filter((a) => !drop.has(a.id));
        }
      }
      delete rooms[cleanRoomId];
      await this.writeAllUnsafe(rooms, archives);
      return { archive, checkpoint: emptyCheckpoint(cleanRoomId) };
    });
  }

  async listArchives(roomId: string): Promise<VoiceRoomArchiveMeta[]> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    return await this.runSerialized(async () =>
      (await this.readArchivesUnsafe())
        .filter((a) => a.roomId === cleanRoomId)
        .map((a, index) => ({ a, index }))
        .sort((x, y) => y.a.createdAt.localeCompare(x.a.createdAt) || y.index - x.index)
        .map(({ a }) => a)
        .slice(0, MAX_ARCHIVE_LIST)
        .map(archiveMeta),
    );
  }

  async getArchive(roomId: string, archiveId: string): Promise<VoiceRoomArchive> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    return await this.runSerialized(async () => {
      const found = (await this.readArchivesUnsafe()).find(
        (a) => a.roomId === cleanRoomId && a.id === cleanId,
      );
      if (!found) throw new HttpError(404, "archive not found");
      return found;
    });
  }

  async renameArchive(roomId: string, archiveId: string, title: unknown): Promise<VoiceRoomArchiveMeta> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    const cleanTitle = normalizeArchiveTitle(title);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      const archives = await this.readArchivesUnsafe();
      const found = archives.find((a) => a.roomId === cleanRoomId && a.id === cleanId);
      if (!found) throw new HttpError(404, "archive not found");
      found.title = cleanTitle;
      found.updatedAt = new Date().toISOString();
      await this.writeAllUnsafe(rooms, archives);
      return archiveMeta(found);
    });
  }

  async deleteArchive(roomId: string, archiveId: string): Promise<{ deleted: boolean }> {
    const cleanRoomId = validateVoiceRoomId(roomId);
    const cleanId = validateArchiveId(archiveId);
    return await this.runSerialized(async () => {
      const rooms = await this.readAllUnsafe();
      const archives = await this.readArchivesUnsafe();
      const next = archives.filter((a) => !(a.roomId === cleanRoomId && a.id === cleanId));
      if (next.length === archives.length) return { deleted: false };
      await this.writeAllUnsafe(rooms, next);
      return { deleted: true };
    });
  }
}

export interface CreateVoiceRoomStoreOptions {
  store?: VoiceRoomStore;
  sql?: VoiceRoomSql;
  databaseUrl?: string;
  filePath?: string;
  env?: Record<string, string | undefined>;
  ha?: boolean;
}

const sharedPgRoomStores = new Map<string, PostgresVoiceRoomStore>();

export function voiceRoomPgPoolOptions(env: Record<string, string | undefined>) {
  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(
    env,
    sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined,
  );
  return {
    max: 2,
    idleTimeout: 30,
    connectionTimeout: 10,
    ...(features.named ? { connection: { application_name: applicationName(workload, "tx") } } : {}),
    ...(!preparedStatementsFromEnv(env) ? { prepare: false } : {}),
  };
}

function getOrCreateSharedPgRoomStore(
  databaseUrl: string,
  env: Record<string, string | undefined>,
): PostgresVoiceRoomStore {
  const existing = sharedPgRoomStores.get(databaseUrl);
  if (existing) return existing;

  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(
    env,
    sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined,
  );
  const options = voiceRoomPgPoolOptions(env);
  const raw = new SQL(databaseUrl, options);
  const { startOperation, unregister } = databaseMetrics.registerPool("console", options.max, true);
  const instrumented = instrumentSql(raw, {
    workload,
    route: "tx",
    metrics: databaseMetrics,
    statements: features.instrument,
    guard: features.instrument ? createRouteGuard(databaseMetrics) : undefined,
    startOperation,
  });
  const store = new PostgresVoiceRoomStore(instrumented as unknown as VoiceRoomSql, async () => {
    sharedPgRoomStores.delete(databaseUrl);
    await raw.close().catch(() => undefined);
    unregister();
  });
  sharedPgRoomStores.set(databaseUrl, store);
  return store;
}

export function createVoiceRoomStore(opts: CreateVoiceRoomStoreOptions = {}): VoiceRoomStore {
  if (opts.store) return opts.store;
  if (opts.sql) return new PostgresVoiceRoomStore(opts.sql);
  const env = opts.env ?? process.env;
  const isHa = opts.ha ?? consoleHaEnabled(env);
  if (!isHa && opts.filePath && !opts.databaseUrl) {
    return new FileVoiceRoomStore(opts.filePath);
  }
  const databaseUrl = opts.databaseUrl?.trim() || resolveVoiceAgentsDatabaseUrl(env);
  if (databaseUrl) {
    return getOrCreateSharedPgRoomStore(databaseUrl, env);
  }
  if (isHa) {
    throw new HttpError(503, "voice room database URL is required in console HA mode");
  }
  return new FileVoiceRoomStore(opts.filePath ?? aisVoiceRoomsPath());
}
