import type { VoiceAgentDto, VoiceAgentUpsertBody, VoiceProviderId } from "../../types/api";
import { defaultPaletteForProvider, type VoiceAgentSlot } from "./model";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export const VOICE_AGENTS_CACHE_KEY = "ais.voice.agents.cache.v1";
export const VOICE_AGENTS_MIGRATED_KEY = "ais.voice.agents.migrated.v1";

/** Legacy localStorage keys that older builds or browser drafts may have used for saved voice agents. */
export const LEGACY_VOICE_AGENTS_KEYS = [
  "ais.voice.agents.v1",
  "ais_voice_agents",
  "ais-voice-agents",
  "voice_agents",
] as const;

const VALID_PROVIDERS = new Set<VoiceProviderId>(["grok", "gemini", "codex", "claude", "personaplex"]);

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    const candidate = (globalThis as { localStorage?: StorageLike }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

export function agentDtoToSlot(dto: VoiceAgentDto): VoiceAgentSlot {
  return {
    id: dto.id,
    name: dto.name,
    provider: dto.provider,
    model: dto.model,
    voice: dto.voice,
    ...(dto.app ? { app: dto.app } : {}),
    paletteId: dto.paletteId || defaultPaletteForProvider(dto.provider),
    customPrompt: dto.customPrompt ?? "",
    systemPrompt: dto.systemPrompt ?? "",
    ...(dto.color ? { color: dto.color } : {}),
    ...(dto.t3EnvironmentId ? { t3EnvironmentId: dto.t3EnvironmentId } : {}),
    ...(dto.t3ThreadId ? { t3ThreadId: dto.t3ThreadId } : {}),
    ...(dto.team ? { team: dto.team } : {}),
    tags: Array.isArray(dto.tags) ? dto.tags : [],
    ...(dto.textModel ? { textModel: dto.textModel } : {}),
    ...(dto.textProviderInstanceId ? { textProviderInstanceId: dto.textProviderInstanceId } : {}),
    textOptions: dto.textOptions && typeof dto.textOptions === "object" && !Array.isArray(dto.textOptions) ? dto.textOptions : {},
    toolboxes: Array.isArray(dto.toolboxes) ? dto.toolboxes : [],
    metadata: dto.metadata && typeof dto.metadata === "object" && !Array.isArray(dto.metadata) ? dto.metadata : {},
    sortOrder: dto.sortOrder ?? 0,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

export function agentSlotToUpsertBody(agent: VoiceAgentSlot): VoiceAgentUpsertBody {
  return {
    id: agent.id,
    name: agent.name,
    provider: agent.provider,
    model: agent.model,
    voice: agent.voice,
    ...(agent.app ? { app: agent.app } : {}),
    paletteId: agent.paletteId,
    customPrompt: agent.customPrompt ?? "",
    systemPrompt: agent.systemPrompt ?? "",
    ...(agent.color ? { color: agent.color } : {}),
    ...(agent.t3EnvironmentId ? { t3EnvironmentId: agent.t3EnvironmentId } : {}),
    ...(agent.t3ThreadId ? { t3ThreadId: agent.t3ThreadId } : {}),
    ...(agent.team ? { team: agent.team } : {}),
    ...(Array.isArray(agent.tags) ? { tags: agent.tags } : {}),
    ...(agent.textModel ? { textModel: agent.textModel } : {}),
    ...(agent.textProviderInstanceId ? { textProviderInstanceId: agent.textProviderInstanceId } : {}),
    ...(agent.textOptions ? { textOptions: agent.textOptions } : {}),
    ...(Array.isArray(agent.toolboxes) ? { toolboxes: agent.toolboxes } : {}),
    ...(agent.metadata ? { metadata: agent.metadata } : {}),
    ...(typeof agent.sortOrder === "number" ? { sortOrder: agent.sortOrder } : {}),
  };
}

function parseStoredAgent(raw: unknown): VoiceAgentSlot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const provider =
    typeof rec.provider === "string" && VALID_PROVIDERS.has(rec.provider as VoiceProviderId)
      ? (rec.provider as VoiceProviderId)
      : null;
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  const voice = typeof rec.voice === "string" ? rec.voice.trim() : "";
  if (!id || !name || !provider || !model || !voice) return null;

  const paletteId =
    typeof rec.paletteId === "string" && rec.paletteId.trim()
      ? rec.paletteId.trim()
      : defaultPaletteForProvider(provider);

  return {
    id,
    name,
    provider,
    model,
    voice,
    ...(typeof rec.app === "string" && rec.app.trim() ? { app: rec.app.trim() } : {}),
    paletteId,
    customPrompt: typeof rec.customPrompt === "string" ? rec.customPrompt : "",
    systemPrompt: typeof rec.systemPrompt === "string" ? rec.systemPrompt : "",
    ...(typeof rec.color === "string" && rec.color.trim() ? { color: rec.color.trim() } : {}),
    ...(typeof rec.t3EnvironmentId === "string" && rec.t3EnvironmentId.trim()
      ? { t3EnvironmentId: rec.t3EnvironmentId.trim() }
      : {}),
    ...(typeof rec.t3ThreadId === "string" && rec.t3ThreadId.trim()
      ? { t3ThreadId: rec.t3ThreadId.trim() }
      : {}),
    ...(typeof rec.team === "string" && rec.team.trim() ? { team: rec.team.trim() } : {}),
    ...(Array.isArray(rec.tags)
      ? { tags: rec.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim()) }
      : {}),
    ...(typeof rec.textModel === "string" && rec.textModel.trim() ? { textModel: rec.textModel.trim() } : {}),
    ...(typeof rec.textProviderInstanceId === "string" && rec.textProviderInstanceId.trim()
      ? { textProviderInstanceId: rec.textProviderInstanceId.trim() }
      : {}),
    ...(rec.textOptions && typeof rec.textOptions === "object" && !Array.isArray(rec.textOptions)
      ? { textOptions: rec.textOptions as Record<string, unknown> }
      : {}),
    ...(Array.isArray(rec.toolboxes)
      ? { toolboxes: rec.toolboxes.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim()) }
      : {}),
    ...(rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
      ? { metadata: rec.metadata as Record<string, unknown> }
      : {}),
    ...(typeof rec.sortOrder === "number" && Number.isFinite(rec.sortOrder)
      ? { sortOrder: Math.trunc(rec.sortOrder) }
      : {}),
    ...(typeof rec.createdAt === "string" && rec.createdAt.trim() ? { createdAt: rec.createdAt } : {}),
    ...(typeof rec.updatedAt === "string" && rec.updatedAt.trim() ? { updatedAt: rec.updatedAt } : {}),
  };
}

function parseAgentListJson(raw: string | null): VoiceAgentSlot[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { agents?: unknown }).agents)
        ? (parsed as { agents: unknown[] }).agents
        : [];
    const result: VoiceAgentSlot[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const agent = parseStoredAgent(item);
      if (agent && !seen.has(agent.id)) {
        seen.add(agent.id);
        result.push(agent);
      }
    }
    return result;
  } catch {
    return [];
  }
}

/** Reads any saved agents from legacy localStorage keys (deduplicated by id). */
export function readLegacyLocalVoiceAgents(storage?: StorageLike | null): VoiceAgentSlot[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  const merged: VoiceAgentSlot[] = [];
  const seen = new Set<string>();
  for (const key of LEGACY_VOICE_AGENTS_KEYS) {
    let raw: string | null = null;
    try {
      raw = store.getItem(key);
    } catch {
      raw = null;
    }
    for (const agent of parseAgentListJson(raw)) {
      if (!seen.has(agent.id)) {
        seen.add(agent.id);
        merged.push(agent);
      }
    }
  }
  return merged;
}

/** Offline read-only cache helpers. Never treated as the authoritative store. */
export function hasVoiceAgentsCache(storage?: StorageLike | null): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(VOICE_AGENTS_CACHE_KEY) !== null;
  } catch {
    return false;
  }
}

export function readVoiceAgentsCache(storage?: StorageLike | null): VoiceAgentSlot[] {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    return parseAgentListJson(store.getItem(VOICE_AGENTS_CACHE_KEY));
  } catch {
    return [];
  }
}

export function writeVoiceAgentsCache(
  agents: readonly VoiceAgentSlot[],
  storage?: StorageLike | null,
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(VOICE_AGENTS_CACHE_KEY, JSON.stringify(agents));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}

export interface MigrateLocalVoiceAgentsResult {
  agents: VoiceAgentSlot[];
  migratedCount: number;
  failedIds: string[];
}

/**
 * One-time safe migration: posts any localStorage-only voice agents that do not
 * yet exist in the server list, then clears the legacy keys once every missing
 * agent has been persisted to Postgres.
 */
export async function migrateLocalVoiceAgents(opts: {
  remoteAgents: readonly VoiceAgentSlot[];
  createAgent: (body: VoiceAgentUpsertBody) => Promise<VoiceAgentDto>;
  storage?: StorageLike | null;
}): Promise<MigrateLocalVoiceAgentsResult> {
  const store = resolveStorage(opts.storage);
  const remoteById = new Map<string, VoiceAgentSlot>();
  for (const agent of opts.remoteAgents) {
    remoteById.set(agent.id, agent);
  }

  if (!store) {
    return { agents: Array.from(remoteById.values()), migratedCount: 0, failedIds: [] };
  }

  let alreadyMigrated = false;
  try {
    alreadyMigrated = store.getItem(VOICE_AGENTS_MIGRATED_KEY) === "1";
  } catch {
    alreadyMigrated = false;
  }

  const legacyAgents = alreadyMigrated ? [] : readLegacyLocalVoiceAgents(store);
  const missing = legacyAgents.filter((agent) => !remoteById.has(agent.id));

  let migratedCount = 0;
  const failedIds: string[] = [];

  for (const localAgent of missing) {
    try {
      const saved = await opts.createAgent(agentSlotToUpsertBody(localAgent));
      remoteById.set(saved.id, agentDtoToSlot(saved));
      migratedCount += 1;
    } catch {
      failedIds.push(localAgent.id);
    }
  }

  if (!alreadyMigrated && failedIds.length === 0) {
    try {
      store.setItem(VOICE_AGENTS_MIGRATED_KEY, "1");
      for (const key of LEGACY_VOICE_AGENTS_KEYS) {
        store.removeItem?.(key);
      }
    } catch {
      // Ignore storage write errors.
    }
  }

  const merged = Array.from(remoteById.values());
  writeVoiceAgentsCache(merged, store);
  return { agents: merged, migratedCount, failedIds };
}

export interface InitializeVoiceAgentsResult {
  agents: VoiceAgentSlot[];
  migratedCount: number;
  seededDefaultsCount: number;
  failedIds: string[];
}

/**
 * Loads voice agents from the authoritative server response:
 * 1. Migrates any legacy localStorage-only agents once.
 * 2. When the server has never been seeded (`remoteSeeded === false`) and no
 *    agents exist after migration, persists the starter defaults to the server
 *    so editing one agent keeps the others and deleting all agents keeps the
 *    roster empty across reloads.
 */
export async function initializeVoiceAgents(opts: {
  remoteAgents: readonly VoiceAgentSlot[];
  remoteSeeded: boolean;
  defaultAgents: readonly VoiceAgentSlot[];
  createAgent: (body: VoiceAgentUpsertBody) => Promise<VoiceAgentDto>;
  storage?: StorageLike | null;
}): Promise<InitializeVoiceAgentsResult> {
  const store = resolveStorage(opts.storage);
  const migrated = await migrateLocalVoiceAgents({
    remoteAgents: opts.remoteAgents,
    createAgent: opts.createAgent,
    storage: store,
  });

  if (opts.remoteSeeded || migrated.agents.length > 0 || migrated.failedIds.length > 0) {
    return {
      agents: migrated.agents,
      migratedCount: migrated.migratedCount,
      seededDefaultsCount: 0,
      failedIds: migrated.failedIds,
    };
  }

  const seeded: VoiceAgentSlot[] = [];
  const failedIds: string[] = [];
  for (let idx = 0; idx < opts.defaultAgents.length; idx += 1) {
    const starter = opts.defaultAgents[idx];
    const body = agentSlotToUpsertBody({
      ...starter,
      sortOrder: typeof starter.sortOrder === "number" ? starter.sortOrder : idx,
    });
    try {
      const saved = await opts.createAgent(body);
      seeded.push(agentDtoToSlot(saved));
    } catch {
      failedIds.push(starter.id);
    }
  }

  writeVoiceAgentsCache(seeded, store);
  return {
    agents: seeded,
    migratedCount: migrated.migratedCount,
    seededDefaultsCount: seeded.length,
    failedIds,
  };
}
