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
  sessionUrlFromEnv,
  workloadFromEnv,
} from "../gateway/pg-routes.ts";
import { aisVoiceAgentsPath } from "../shared/ais-home.ts";
import { HttpError } from "./types.ts";

export type VoiceAgentProviderId = "grok" | "gemini" | "codex";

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
  sortOrder?: number;
}

export interface VoiceAgentsStore {
  readonly backend: "postgres" | "file";
  listVoiceAgents(): Promise<VoiceAgentRecord[]>;
  upsertVoiceAgent(agent: VoiceAgentInput): Promise<VoiceAgentRecord>;
  deleteVoiceAgent(id: string): Promise<boolean>;
  close?(): Promise<void>;
}

/** Minimal tagged-template SQL executor compatible with Bun's `SQL` and test fakes. */
export type VoiceAgentsSql = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<unknown[]>;

export const VOICE_AGENT_DB_URL_ENVS = [
  "AIS_VOICE_DATABASE_URL",
  "AIS_GATEWAY_DATABASE_URL",
  "AIS_DATABASE_URL",
  "DATABASE_URL",
  "AIS_GATEWAY_STORE_DATABASE_URL",
] as const;

const VALID_PROVIDERS = new Set<VoiceAgentProviderId>(["grok", "gemini", "codex"]);
const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 160;
const MAX_PROMPT_CHARS = 16_000;
const MAX_COLOR_CHARS = 64;

export function defaultPaletteForVoiceProvider(provider: VoiceAgentProviderId): string {
  if (provider === "grok") return "ember";
  if (provider === "gemini") return "sapphire";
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
  if (trimmed.startsWith("models/")) {
    validateIdentifier(trimmed.slice("models/".length), "model", MAX_ID_CHARS - "models/".length);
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

export function normalizeVoiceAgentInput(input: VoiceAgentInput): Required<
  Pick<
    VoiceAgentRecord,
    "id" | "name" | "provider" | "model" | "voice" | "paletteId" | "customPrompt" | "systemPrompt" | "sortOrder"
  >
> &
  Pick<VoiceAgentRecord, "app" | "color" | "t3EnvironmentId" | "t3ThreadId"> {
  if (!input || typeof input !== "object") {
    throw new HttpError(400, "voice agent payload must be an object");
  }
  if (typeof input.id !== "string") throw new HttpError(400, '"id" is required');
  const id = validateIdentifier(input.id, "id");

  if (typeof input.name !== "string" || input.name.trim().length === 0) {
    throw new HttpError(400, '"name" is required');
  }
  const name = input.name.trim();
  if (name.length > MAX_NAME_CHARS) {
    throw new HttpError(400, `"name" exceeds ${MAX_NAME_CHARS} characters`);
  }

  if (typeof input.provider !== "string" || !VALID_PROVIDERS.has(input.provider as VoiceAgentProviderId)) {
    throw new HttpError(400, '"provider" must be one of: grok, gemini, codex');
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
        await this.sql`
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
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS app TEXT`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS palette_id TEXT NOT NULL DEFAULT 'ember'`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS custom_prompt TEXT NOT NULL DEFAULT ''`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS system_prompt TEXT NOT NULL DEFAULT ''`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS color TEXT`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS t3_environment_id TEXT`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS t3_thread_id TEXT`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
        await this.sql`ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`;
      })().catch((err) => {
        this.schemaReady = undefined;
        throw err;
      });
    }
    await this.schemaReady;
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
        sort_order,
        created_at,
        updated_at
    `) as PgVoiceAgentRow[];
    const row = rows[0];
    if (!row) {
      throw new HttpError(500, "voice agent upsert returned no row");
    }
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
    return rows.length > 0;
  }

  async close(): Promise<void> {
    await this.closeFn?.();
  }
}

interface StoredFilePayload {
  version: 1;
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

  private async readAllUnsafe(): Promise<VoiceAgentRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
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
    return records;
  }

  private async writeAllUnsafe(agents: readonly VoiceAgentRecord[]): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const sorted = [...agents].sort(compareAgents);
    const payload: StoredFilePayload = { version: 1, agents: sorted };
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
    return await this.runSerialized(() => this.readAllUnsafe());
  }

  async upsertVoiceAgent(input: VoiceAgentInput): Promise<VoiceAgentRecord> {
    const clean = normalizeVoiceAgentInput(input);
    return await this.runSerialized(async () => {
      const existing = await this.readAllUnsafe();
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
      await this.writeAllUnsafe(existing);
      return record;
    });
  }

  async deleteVoiceAgent(id: string): Promise<boolean> {
    const cleanId = validateIdentifier(id, "id");
    return await this.runSerialized(async () => {
      const existing = await this.readAllUnsafe();
      const next = existing.filter((a) => a.id !== cleanId);
      if (next.length === existing.length) return false;
      await this.writeAllUnsafe(next);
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
}

const sharedPgStores = new Map<string, PostgresVoiceAgentsStore>();

function getOrCreateSharedPgStore(
  databaseUrl: string,
  env: Record<string, string | undefined>,
): PostgresVoiceAgentsStore {
  const existing = sharedPgStores.get(databaseUrl);
  if (existing) return existing;

  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(env, sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined);
  const options = {
    max: 2,
    idleTimeout: 30,
    connectionTimeout: 10,
    ...(features.named ? { connection: { application_name: applicationName(workload, "tx") } } : {}),
  };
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
  const executor: VoiceAgentsSql = (strings, ...values) =>
    (instrumented as unknown as VoiceAgentsSql)(strings, ...values);
  const store = new PostgresVoiceAgentsStore(executor, async () => {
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
  if (opts.filePath && !opts.databaseUrl) {
    return new FileVoiceAgentsStore(opts.filePath);
  }
  const databaseUrl = opts.databaseUrl?.trim() || resolveVoiceAgentsDatabaseUrl(env);
  if (databaseUrl) {
    return getOrCreateSharedPgStore(databaseUrl, env);
  }
  return new FileVoiceAgentsStore(opts.filePath ?? aisVoiceAgentsPath());
}
