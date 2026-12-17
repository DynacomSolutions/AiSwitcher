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
import { aisVoiceAgentsPath } from "../shared/ais-home.ts";
import { consoleHaEnabled } from "./console-ha.ts";
import { HttpError } from "./types.ts";

export type VoiceAgentProviderId = "grok" | "gemini" | "codex" | "claude" | "personaplex";

export interface VoiceAgentRecord {
  id: string;
  name: string;
  provider: VoiceAgentProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId: string;
  customPrompt: string;
  systemPrompt: string;
  color?: string;
  t3EnvironmentId?: string;
  t3ThreadId?: string;
  team?: string;
  tags: string[];
  textModel?: string;
  textProviderInstanceId?: string;
  textOptions: Record<string, unknown>;
  toolboxes: string[];
  metadata: Record<string, unknown>;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface VoiceAgentInput {
  id: string;
  name: string;
  provider: VoiceAgentProviderId;
  model: string;
  voice: string;
  app?: string;
  paletteId?: string;
  customPrompt?: string;
  systemPrompt?: string;
  color?: string;
  t3EnvironmentId?: string;
  t3ThreadId?: string;
  team?: string;
  tags?: string[];
  textModel?: string;
  textProviderInstanceId?: string;
  textOptions?: Record<string, unknown>;
  toolboxes?: string[];
  metadata?: Record<string, unknown>;
  sortOrder?: number;
}

export interface VoiceAgentsStore {
  readonly backend: "postgres" | "file";
  listVoiceAgents(): Promise<VoiceAgentRecord[]>;
  isSeeded?(): Promise<boolean>;
  upsertVoiceAgent(agent: VoiceAgentInput): Promise<VoiceAgentRecord>;
  deleteVoiceAgent(id: string): Promise<boolean>;
  close?(): Promise<void>;
}

/** Minimal tagged-template SQL executor compatible with Bun's `SQL` and test fakes. */
export type VoiceAgentsSql = ((
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown[]>) & {
  begin?: <T>(fn: (tx: VoiceAgentsSql) => Promise<T>) => Promise<T>;
};

export const VOICE_AGENT_DB_URL_ENVS = [
  "AIS_VOICE_DATABASE_URL",
  "AIS_GATEWAY_DATABASE_URL",
  "AIS_DATABASE_URL",
  "DATABASE_URL",
  "AIS_GATEWAY_STORE_DATABASE_URL",
] as const;

const VALID_PROVIDERS = new Set<VoiceAgentProviderId>(["grok", "gemini", "codex", "claude", "personaplex"]);
const RESERVED_AGENT_IDS = new Set(["export"]);
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 160;
const MAX_PROMPT_CHARS = 16_000;
const MAX_COLOR_CHARS = 64;
const MAX_TEAM_CHARS = 128;
const MAX_TAG_CHARS = 64;
const MAX_TAGS = 32;
const MAX_TOOLBOX_CHARS = 64;
const MAX_TOOLBOXES = 32;
const MAX_TEXT_MODEL_CHARS = 160;
const MAX_TEXT_OPTIONS_BYTES = 8_192;
const MAX_METADATA_BYTES = 16_384;

export function defaultPaletteForVoiceProvider(provider: VoiceAgentProviderId): string {
  if (provider === "grok") return "ember";
  if (provider === "gemini") return "sapphire";
  if (provider === "claude") return "gold";
  if (provider === "personaplex") return "violet";
  return "emerald";
}

export function resolveVoiceAgentsDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  for (const key of VOICE_AGENT_DB_URL_ENVS) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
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
    /[\x00-\x1f\x7f\s?#%]/.test(trimmed)
  ) {
    throw new HttpError(400, `invalid ${label}`);
  }
  return trimmed;
}

function validateModel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_CHARS) {
    throw new HttpError(400, "invalid model");
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    const prefix = trimmed.slice(0, slashIdx);
    const rest = trimmed.slice(slashIdx + 1);
    validateIdentifier(prefix, "model", MAX_ID_CHARS);
    validateIdentifier(rest, "model", MAX_ID_CHARS - prefix.length - 1);
    return trimmed;
  }
  return validateIdentifier(trimmed, "model", MAX_ID_CHARS);
}

function optionalIdentifier(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `invalid ${label}`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return validateIdentifier(trimmed, label);
}

function optionalColor(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, "invalid color");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_COLOR_CHARS || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new HttpError(400, "invalid color");
  }
  return trimmed;
}

function normalizePrompt(value: unknown, label: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new HttpError(400, `invalid ${label}`);
  if (value.includes("\x00")) {
    throw new HttpError(400, `invalid ${label}`);
  }
  if (value.length > MAX_PROMPT_CHARS) {
    throw new HttpError(400, `${label} exceeds ${MAX_PROMPT_CHARS} characters`);
  }
  return value;
}

function normalizeSortOrder(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(400, "invalid sortOrder");
  }
  return Math.trunc(value);
}

function optionalTeam(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, "invalid team");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > MAX_TEAM_CHARS ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new HttpError(400, "invalid team");
  }
  return trimmed;
}

function optionalTextModel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, "invalid textModel");
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > MAX_TEXT_MODEL_CHARS ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f\s?#%]/.test(trimmed)
  ) {
    throw new HttpError(400, "invalid textModel");
  }
  return trimmed;
}

function normalizeStringList(
  value: unknown,
  label: string,
  opts: { maxItems: number; maxItemChars: number; disallowWhitespace?: boolean },
): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new HttpError(400, `invalid ${label}`);
  }
  const maxRawItems = Math.max(opts.maxItems * 4, 256);
  if (value.length > maxRawItems) {
    throw new HttpError(400, `${label} exceeds ${maxRawItems} entries`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      throw new HttpError(400, `invalid ${label}`);
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (
      trimmed.length > opts.maxItemChars ||
      /[\x00-\x1f\x7f]/.test(trimmed) ||
      (opts.disallowWhitespace && /[\s/\\?#%]/.test(trimmed))
    ) {
      throw new HttpError(400, `invalid ${label}`);
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length > opts.maxItems) {
      throw new HttpError(400, `${label} exceeds ${opts.maxItems} items`);
    }
  }
  return out;
}

function normalizeJsonObject(
  value: unknown,
  label: string,
  maxBytes: number,
): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `invalid ${label}`);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new HttpError(400, `invalid ${label}`);
  }
  if (!serialized || /(?:^|[^\\])(?:\\\\)*\\u0000/i.test(serialized)) {
    throw new HttpError(400, `invalid ${label}`);
  }
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new HttpError(400, `${label} exceeds ${maxBytes} bytes`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

export function normalizeVoiceAgentInput(input: VoiceAgentInput): Required<
  Pick<
    VoiceAgentRecord,
    | "id"
    | "name"
    | "provider"
    | "model"
    | "voice"
    | "paletteId"
    | "customPrompt"
    | "systemPrompt"
    | "tags"
    | "textOptions"
    | "toolboxes"
    | "metadata"
    | "sortOrder"
  >
> &
  Pick<
    VoiceAgentRecord,
    "app" | "color" | "t3EnvironmentId" | "t3ThreadId" | "team" | "textModel" | "textProviderInstanceId"
  > {
  if (!input || typeof input !== "object") {
    throw new HttpError(400, "voice agent payload must be an object");
  }
  if (typeof input.id !== "string") throw new HttpError(400, '"id" is required');
  const id = validateIdentifier(input.id, "id");
  if (RESERVED_AGENT_IDS.has(id.toLowerCase())) {
    throw new HttpError(400, `reserved id "${id}"`);
  }

  if (typeof input.name !== "string" || input.name.trim().length === 0) {
    throw new HttpError(400, '"name" is required');
  }
  if (input.name.includes("\x00")) {
    throw new HttpError(400, 'invalid "name"');
  }
  const name = input.name.trim();
  if (name.length > MAX_NAME_CHARS) {
    throw new HttpError(400, `"name" exceeds ${MAX_NAME_CHARS} characters`);
  }

  if (typeof input.provider !== "string" || !VALID_PROVIDERS.has(input.provider as VoiceAgentProviderId)) {
    throw new HttpError(400, '"provider" must be one of: grok, gemini, codex, claude, personaplex');
  }
  const provider = input.provider as VoiceAgentProviderId;

  if (typeof input.model !== "string" || input.model.trim().length === 0) {
    throw new HttpError(400, '"model" is required');
  }
  const model = validateModel(input.model);

  if (typeof input.voice !== "string" || input.voice.trim().length === 0) {
    throw new HttpError(400, '"voice" is required');
  }
  const voice = validateIdentifier(input.voice, "voice");

  const app = optionalIdentifier(input.app, "app");
  const paletteId =
    optionalIdentifier(input.paletteId, "paletteId") ?? defaultPaletteForVoiceProvider(provider);
  const customPrompt = normalizePrompt(input.customPrompt, "customPrompt");
  const systemPrompt = normalizePrompt(input.systemPrompt, "systemPrompt");
  const color = optionalColor(input.color);
  const t3EnvironmentId = optionalIdentifier(input.t3EnvironmentId, "t3EnvironmentId");
  const t3ThreadId = optionalIdentifier(input.t3ThreadId, "t3ThreadId");
  const team = optionalTeam(input.team);
  const tags = normalizeStringList(input.tags, "tags", {
    maxItems: MAX_TAGS,
    maxItemChars: MAX_TAG_CHARS,
  });
  const textModel = optionalTextModel(input.textModel);
  const textProviderInstanceId = optionalIdentifier(input.textProviderInstanceId, "textProviderInstanceId");
  const textOptions = normalizeJsonObject(input.textOptions, "textOptions", MAX_TEXT_OPTIONS_BYTES);
  const toolboxes = normalizeStringList(input.toolboxes, "toolboxes", {
    maxItems: MAX_TOOLBOXES,
    maxItemChars: MAX_TOOLBOX_CHARS,
    disallowWhitespace: true,
  });
  const metadata = normalizeJsonObject(input.metadata, "metadata", MAX_METADATA_BYTES);
  const sortOrder = normalizeSortOrder(input.sortOrder);

  return {
    id,
    name,
    provider,
    model,
    voice,
    ...(app ? { app } : {}),
    paletteId,
    customPrompt,
    systemPrompt,
    ...(color ? { color } : {}),
    ...(t3EnvironmentId ? { t3EnvironmentId } : {}),
    ...(t3ThreadId ? { t3ThreadId } : {}),
    ...(team ? { team } : {}),
    tags,
    ...(textModel ? { textModel } : {}),
    ...(textProviderInstanceId ? { textProviderInstanceId } : {}),
    textOptions,
    toolboxes,
    metadata,
    sortOrder,
  };
}

function isoString(value: unknown, fallback: string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallback;
}

function parsePgStringArray(raw: unknown): string[] {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function parsePgJsonObject(raw: unknown): Record<string, unknown> {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

interface PgVoiceAgentRow {
  id: string;
  name: string;
  provider: string;
  model: string;
  voice: string;
  app?: string | null;
  palette_id?: string | null;
  custom_prompt?: string | null;
  system_prompt?: string | null;
  color?: string | null;
  t3_environment_id?: string | null;
  t3_thread_id?: string | null;
  team?: string | null;
  tags?: unknown;
  text_model?: string | null;
  text_provider_instance_id?: string | null;
  text_options?: unknown;
  toolboxes?: unknown;
  metadata?: unknown;
  sort_order?: number | string | null;
  created_at?: Date | string | null;
  updated_at?: Date | string | null;
}

function rowToRecord(row: PgVoiceAgentRow): VoiceAgentRecord {
  const provider: VoiceAgentProviderId = VALID_PROVIDERS.has(row.provider as VoiceAgentProviderId)
    ? (row.provider as VoiceAgentProviderId)
    : "grok";
  const nowIso = new Date().toISOString();
  const sortOrderNum =
    typeof row.sort_order === "number"
      ? row.sort_order
      : typeof row.sort_order === "string"
        ? Number.parseInt(row.sort_order, 10)
        : 0;
  const team = typeof row.team === "string" && row.team.trim() ? row.team.trim() : undefined;
  const textModel =
    typeof row.text_model === "string" && row.text_model.trim() ? row.text_model.trim() : undefined;
  const textProviderInstanceId =
    typeof row.text_provider_instance_id === "string" && row.text_provider_instance_id.trim()
      ? row.text_provider_instance_id.trim()
      : undefined;
  return {
    id: String(row.id),
    name: String(row.name),
    provider,
    model: String(row.model),
    voice: String(row.voice),
    ...(row.app ? { app: String(row.app) } : {}),
    paletteId: row.palette_id?.trim() || defaultPaletteForVoiceProvider(provider),
    customPrompt: typeof row.custom_prompt === "string" ? row.custom_prompt : "",
    systemPrompt: typeof row.system_prompt === "string" ? row.system_prompt : "",
    ...(row.color ? { color: String(row.color) } : {}),
    ...(row.t3_environment_id ? { t3EnvironmentId: String(row.t3_environment_id) } : {}),
    ...(row.t3_thread_id ? { t3ThreadId: String(row.t3_thread_id) } : {}),
    ...(team ? { team } : {}),
    tags: parsePgStringArray(row.tags),
    ...(textModel ? { textModel } : {}),
    ...(textProviderInstanceId ? { textProviderInstanceId } : {}),
    textOptions: parsePgJsonObject(row.text_options),
    toolboxes: parsePgStringArray(row.toolboxes),
    metadata: parsePgJsonObject(row.metadata),
    sortOrder: Number.isFinite(sortOrderNum) ? Math.trunc(sortOrderNum) : 0,
    createdAt: isoString(row.created_at, nowIso),
    updatedAt: isoString(row.updated_at, nowIso),
  };
}

function compareAgents(a: VoiceAgentRecord, b: VoiceAgentRecord): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  const timeCmp = a.createdAt.localeCompare(b.createdAt);
  if (timeCmp !== 0) return timeCmp;
  return a.id.localeCompare(b.id);
}

/** Arbitrary constant key serialising concurrent voice_agents schema bootstraps. */
const VOICE_AGENTS_SCHEMA_LOCK_KEY = 7_410_199;

const VOICE_AGENTS_EXTRA_COLUMNS = [
  "app",
  "palette_id",
  "custom_prompt",
  "system_prompt",
  "color",
  "t3_environment_id",
  "t3_thread_id",
  "team",
  "tags",
  "text_model",
  "text_provider_instance_id",
  "text_options",
  "toolboxes",
  "metadata",
  "sort_order",
  "created_at",
  "updated_at",
] as const;

/**
 * Postgres-backed store for `/voice` saved agents.
 * Uses only transaction-pooler-safe statements (DDL + parameterized CRUD).
 */
export class PostgresVoiceAgentsStore implements VoiceAgentsStore {
  readonly backend = "postgres" as const;
  private schemaReady: Promise<void> | undefined;

  constructor(
    private readonly sql: VoiceAgentsSql,
    private readonly closeFn?: () => Promise<void>,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        const runSchema = async (tx: VoiceAgentsSql): Promise<void> => {
          await tx`SET LOCAL lock_timeout = '5000'`;
          await tx`SELECT pg_advisory_xact_lock(${VOICE_AGENTS_SCHEMA_LOCK_KEY})`;
          await tx`
            CREATE TABLE IF NOT EXISTS voice_agents (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              provider TEXT NOT NULL,
              model TEXT NOT NULL,
              voice TEXT NOT NULL,
              app TEXT,
              palette_id TEXT NOT NULL DEFAULT 'ember',
              custom_prompt TEXT NOT NULL DEFAULT '',
              system_prompt TEXT NOT NULL DEFAULT '',
              color TEXT,
              t3_environment_id TEXT,
              t3_thread_id TEXT,
              team TEXT,
              tags JSONB NOT NULL DEFAULT '[]'::jsonb,
              text_model TEXT,
              text_provider_instance_id TEXT,
              text_options JSONB NOT NULL DEFAULT '{}'::jsonb,
              toolboxes JSONB NOT NULL DEFAULT '[]'::jsonb,
              metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
              sort_order INTEGER NOT NULL DEFAULT 0,
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
          `;
          const colRows = (await tx`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'voice_agents'
          `) as Array<{ column_name?: string }>;
          const existingCols = new Set(
            colRows
              .map((row) => row.column_name)
              .filter((col): col is string => typeof col === "string" && col.length > 0),
          );
          if (VOICE_AGENTS_EXTRA_COLUMNS.some((col) => !existingCols.has(col))) {
            if (!existingCols.has("app")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS app TEXT`;
            }
            if (!existingCols.has("palette_id")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS palette_id TEXT NOT NULL DEFAULT 'ember'`;
            }
            if (!existingCols.has("custom_prompt")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS custom_prompt TEXT NOT NULL DEFAULT ''`;
            }
            if (!existingCols.has("system_prompt")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS system_prompt TEXT NOT NULL DEFAULT ''`;
            }
            if (!existingCols.has("color")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS color TEXT`;
            }
            if (!existingCols.has("t3_environment_id")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS t3_environment_id TEXT`;
            }
            if (!existingCols.has("t3_thread_id")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS t3_thread_id TEXT`;
            }
            if (!existingCols.has("team")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS team TEXT`;
            }
            if (!existingCols.has("tags")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb`;
            }
            if (!existingCols.has("text_model")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_model TEXT`;
            }
            if (!existingCols.has("text_provider_instance_id")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_provider_instance_id TEXT`;
            }
            if (!existingCols.has("text_options")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_options JSONB NOT NULL DEFAULT '{}'::jsonb`;
            }
            if (!existingCols.has("toolboxes")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS toolboxes JSONB NOT NULL DEFAULT '[]'::jsonb`;
            }
            if (!existingCols.has("metadata")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb`;
            }
            if (!existingCols.has("sort_order")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0`;
            }
            if (!existingCols.has("created_at")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
            }
            if (!existingCols.has("updated_at")) {
              await tx`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
            }
          }
          await tx`
            CREATE TABLE IF NOT EXISTS voice_agents_meta (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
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

  private async markSeeded(): Promise<void> {
    await this.sql`
      INSERT INTO voice_agents_meta (key, value, updated_at)
      VALUES ('seeded', '1', NOW())
      ON CONFLICT (key) DO NOTHING
    `;
  }

  async isSeeded(): Promise<boolean> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT value
      FROM voice_agents_meta
      WHERE key = 'seeded'
    `) as Array<{ value?: string }>;
    return rows.some((row) => row.value === "1");
  }

  async listVoiceAgents(): Promise<VoiceAgentRecord[]> {
    await this.ensureSchema();
    const rows = (await this.sql`
      SELECT
        id,
        name,
        provider,
        model,
        voice,
        app,
        palette_id,
        custom_prompt,
        system_prompt,
        color,
        t3_environment_id,
        t3_thread_id,
        team,
        tags,
        text_model,
        text_provider_instance_id,
        text_options,
        toolboxes,
        metadata,
        sort_order,
        created_at,
        updated_at
      FROM voice_agents
      ORDER BY sort_order ASC, created_at ASC, id ASC
    `) as PgVoiceAgentRow[];
    return rows.map(rowToRecord);
  }

  async upsertVoiceAgent(input: VoiceAgentInput): Promise<VoiceAgentRecord> {
    const clean = normalizeVoiceAgentInput(input);
    const teamValue = clean.team ?? null;
    await this.ensureSchema();
    const rows = (await this.sql`
      INSERT INTO voice_agents (
        id,
        name,
        provider,
        model,
        voice,
        app,
        palette_id,
        custom_prompt,
        system_prompt,
        color,
        t3_environment_id,
        t3_thread_id,
        team,
        tags,
        text_model,
        text_provider_instance_id,
        text_options,
        toolboxes,
        metadata,
        sort_order,
        created_at,
        updated_at
      )
      VALUES (
        ${clean.id},
        ${clean.name},
        ${clean.provider},
        ${clean.model},
        ${clean.voice},
        ${clean.app ?? null},
        ${clean.paletteId},
        ${clean.customPrompt},
        ${clean.systemPrompt},
        ${clean.color ?? null},
        ${clean.t3EnvironmentId ?? null},
        ${clean.t3ThreadId ?? null},
        ${teamValue},
        ${JSON.stringify(clean.tags)}::jsonb,
        ${clean.textModel ?? null},
        ${clean.textProviderInstanceId ?? null},
        ${JSON.stringify(clean.textOptions)}::jsonb,
        ${JSON.stringify(clean.toolboxes)}::jsonb,
        ${JSON.stringify(clean.metadata)}::jsonb,
        ${clean.sortOrder},
        NOW(),
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        provider = EXCLUDED.provider,
        model = EXCLUDED.model,
        voice = EXCLUDED.voice,
        app = EXCLUDED.app,
        palette_id = EXCLUDED.palette_id,
        custom_prompt = EXCLUDED.custom_prompt,
        system_prompt = EXCLUDED.system_prompt,
        color = EXCLUDED.color,
        t3_environment_id = EXCLUDED.t3_environment_id,
        t3_thread_id = EXCLUDED.t3_thread_id,
        team = EXCLUDED."team",
        tags = EXCLUDED.tags,
        text_model = EXCLUDED.text_model,
        text_provider_instance_id = EXCLUDED.text_provider_instance_id,
        text_options = EXCLUDED.text_options,
        toolboxes = EXCLUDED.toolboxes,
        metadata = EXCLUDED.metadata,
        sort_order = EXCLUDED.sort_order,
        updated_at = NOW()
      RETURNING
        id,
        name,
        provider,
        model,
        voice,
        app,
        palette_id,
        custom_prompt,
        system_prompt,
        color,
        t3_environment_id,
        t3_thread_id,
        team,
        tags,
        text_model,
        text_provider_instance_id,
        text_options,
        toolboxes,
        metadata,
        sort_order,
        created_at,
        updated_at
    `) as PgVoiceAgentRow[];
    const row = rows[0];
    if (!row) {
      throw new HttpError(500, "voice agent upsert returned no row");
    }
    await this.markSeeded();
    return rowToRecord(row);
  }

  async deleteVoiceAgent(id: string): Promise<boolean> {
    const cleanId = validateIdentifier(id, "id");
    await this.ensureSchema();
    const rows = (await this.sql`
      DELETE FROM voice_agents
      WHERE id = ${cleanId}
      RETURNING id
    `) as Array<{ id?: string }>;
    await this.markSeeded();
    return rows.length > 0;
  }

  async close(): Promise<void> {
    await this.closeFn?.();
  }
}

interface StoredFilePayload {
  version: 1;
  seeded?: boolean;
  agents: VoiceAgentRecord[];
}

/**
 * Persistent local JSON file fallback (`~/.ais/voice/agents.json`) for standalone
 * `ais web` installs where Postgres is not configured.
 */
export class FileVoiceAgentsStore implements VoiceAgentsStore {
  readonly backend = "file" as const;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly filePath: string = aisVoiceAgentsPath()) {}

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readStateUnsafe(): Promise<{ agents: VoiceAgentRecord[]; seeded: boolean }> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { agents: [], seeded: false };
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { agents: [], seeded: false };
    }
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { agents?: unknown }).agents)
        ? (parsed as { agents: unknown[] }).agents
        : [];
    const records: VoiceAgentRecord[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      try {
        const clean = normalizeVoiceAgentInput({
          id: typeof rec.id === "string" ? rec.id : "",
          name: typeof rec.name === "string" ? rec.name : "",
          provider: rec.provider as VoiceAgentProviderId,
          model: typeof rec.model === "string" ? rec.model : "",
          voice: typeof rec.voice === "string" ? rec.voice : "",
          app: typeof rec.app === "string" ? rec.app : undefined,
          paletteId: typeof rec.paletteId === "string" ? rec.paletteId : undefined,
          customPrompt: typeof rec.customPrompt === "string" ? rec.customPrompt : "",
          systemPrompt: typeof rec.systemPrompt === "string" ? rec.systemPrompt : "",
          color: typeof rec.color === "string" ? rec.color : undefined,
          t3EnvironmentId: typeof rec.t3EnvironmentId === "string" ? rec.t3EnvironmentId : undefined,
          t3ThreadId: typeof rec.t3ThreadId === "string" ? rec.t3ThreadId : undefined,
          team: typeof rec.team === "string" ? rec.team : undefined,
          tags: Array.isArray(rec.tags) ? (rec.tags as string[]) : undefined,
          textModel: typeof rec.textModel === "string" ? rec.textModel : undefined,
          textProviderInstanceId:
            typeof rec.textProviderInstanceId === "string" ? rec.textProviderInstanceId : undefined,
          textOptions:
            rec.textOptions && typeof rec.textOptions === "object" && !Array.isArray(rec.textOptions)
              ? (rec.textOptions as Record<string, unknown>)
              : undefined,
          toolboxes: Array.isArray(rec.toolboxes) ? (rec.toolboxes as string[]) : undefined,
          metadata:
            rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
              ? (rec.metadata as Record<string, unknown>)
              : undefined,
          sortOrder: typeof rec.sortOrder === "number" ? rec.sortOrder : 0,
        });
        const nowIso = new Date().toISOString();
        records.push({
          ...clean,
          createdAt: isoString(rec.createdAt, nowIso),
          updatedAt: isoString(rec.updatedAt, nowIso),
        });
      } catch {
        // Skip malformed entries rather than breaking the entire local file.
      }
    }
    records.sort(compareAgents);
    const explicitSeeded =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { seeded?: unknown }).seeded === true;
    return { agents: records, seeded: explicitSeeded || records.length > 0 };
  }

  private async writeAllUnsafe(agents: readonly VoiceAgentRecord[], seeded = true): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const sorted = [...agents].sort(compareAgents);
    const payload: StoredFilePayload = { version: 1, seeded, agents: sorted };
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async listVoiceAgents(): Promise<VoiceAgentRecord[]> {
    return await this.runSerialized(async () => (await this.readStateUnsafe()).agents);
  }

  async isSeeded(): Promise<boolean> {
    return await this.runSerialized(async () => (await this.readStateUnsafe()).seeded);
  }

  async upsertVoiceAgent(input: VoiceAgentInput): Promise<VoiceAgentRecord> {
    const clean = normalizeVoiceAgentInput(input);
    return await this.runSerialized(async () => {
      const { agents: existing } = await this.readStateUnsafe();
      const nowIso = new Date().toISOString();
      const idx = existing.findIndex((a) => a.id === clean.id);
      const record: VoiceAgentRecord = {
        ...clean,
        createdAt: idx >= 0 ? existing[idx].createdAt : nowIso,
        updatedAt: nowIso,
      };
      if (idx >= 0) {
        existing[idx] = record;
      } else {
        existing.push(record);
      }
      await this.writeAllUnsafe(existing, true);
      return record;
    });
  }

  async deleteVoiceAgent(id: string): Promise<boolean> {
    const cleanId = validateIdentifier(id, "id");
    return await this.runSerialized(async () => {
      const { agents: existing, seeded } = await this.readStateUnsafe();
      const next = existing.filter((a) => a.id !== cleanId);
      if (next.length === existing.length) {
        if (!seeded) await this.writeAllUnsafe(existing, true);
        return false;
      }
      await this.writeAllUnsafe(next, true);
      return true;
    });
  }
}

export interface CreateVoiceAgentsStoreOptions {
  store?: VoiceAgentsStore;
  sql?: VoiceAgentsSql;
  databaseUrl?: string;
  filePath?: string;
  env?: Record<string, string | undefined>;
  ha?: boolean;
}

const sharedPgStores = new Map<string, PostgresVoiceAgentsStore>();

export function voiceAgentsPgPoolOptions(env: Record<string, string | undefined>) {
  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(env, sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined);
  return {
    max: 2,
    idleTimeout: 30,
    connectionTimeout: 10,
    ...(features.named ? { connection: { application_name: applicationName(workload, "tx") } } : {}),
    ...(!preparedStatementsFromEnv(env) ? { prepare: false } : {}),
  };
}

function getOrCreateSharedPgStore(
  databaseUrl: string,
  env: Record<string, string | undefined>,
): PostgresVoiceAgentsStore {
  const existing = sharedPgStores.get(databaseUrl);
  if (existing) return existing;

  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(env, sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined);
  const options = voiceAgentsPgPoolOptions(env);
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
  const store = new PostgresVoiceAgentsStore(instrumented as unknown as VoiceAgentsSql, async () => {
    sharedPgStores.delete(databaseUrl);
    await raw.close().catch(() => undefined);
    unregister();
  });
  sharedPgStores.set(databaseUrl, store);
  return store;
}

export function createVoiceAgentsStore(opts: CreateVoiceAgentsStoreOptions = {}): VoiceAgentsStore {
  if (opts.store) return opts.store;
  if (opts.sql) return new PostgresVoiceAgentsStore(opts.sql);
  const env = opts.env ?? process.env;
  const isHa = opts.ha ?? consoleHaEnabled(env);
  if (!isHa && opts.filePath && !opts.databaseUrl) {
    return new FileVoiceAgentsStore(opts.filePath);
  }
  const databaseUrl = opts.databaseUrl?.trim() || resolveVoiceAgentsDatabaseUrl(env);
  if (databaseUrl) {
    return getOrCreateSharedPgStore(databaseUrl, env);
  }
  if (isHa) {
    throw new HttpError(503, "voice agents database URL is required in console HA mode");
  }
  return new FileVoiceAgentsStore(opts.filePath ?? aisVoiceAgentsPath());
}
