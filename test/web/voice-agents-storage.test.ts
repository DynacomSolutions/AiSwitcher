import { describe, expect, test } from "bun:test";
import {
  agentDtoToSlot,
  agentSlotToUpsertBody,
  hasVoiceAgentsCache,
  initializeVoiceAgents,
  LEGACY_VOICE_AGENTS_KEYS,
  migrateLocalVoiceAgents,
  readVoiceAgentsCache,
  VOICE_AGENTS_MIGRATED_KEY,
  writeVoiceAgentsCache,
  type StorageLike,
} from "../../apps/web/src/features/voice/agents-storage";
import {
  buildThreadContextPrompt,
  createDefaultAgents,
  type VoiceAgentSlot,
} from "../../apps/web/src/features/voice/model";
import type { VoiceAgentDto, VoiceAgentUpsertBody } from "../../apps/web/src/types/api";

function makeMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function dtoFromBody(body: VoiceAgentUpsertBody): VoiceAgentDto {
  return {
    id: body.id ?? "generated-id",
    name: body.name,
    provider: body.provider,
    model: body.model,
    voice: body.voice,
    ...(body.app ? { app: body.app } : {}),
    paletteId: body.paletteId ?? "ember",
    customPrompt: body.customPrompt ?? "",
    systemPrompt: body.systemPrompt ?? "",
    ...(body.color ? { color: body.color } : {}),
    ...(body.t3EnvironmentId ? { t3EnvironmentId: body.t3EnvironmentId } : {}),
    ...(body.t3ThreadId ? { t3ThreadId: body.t3ThreadId } : {}),
    sortOrder: body.sortOrder ?? 0,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

describe("voice agents localStorage -> DB migration", () => {
  test("migrates missing legacy localStorage agents once, skips existing DB agents, and updates cache", async () => {
    const legacyAgents: VoiceAgentSlot[] = [
      {
        id: "agent-already-in-db",
        name: "Local Stale Copy",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Eve",
        paletteId: "ember",
      },
      {
        id: "agent-local-only",
        name: "My Custom Architect",
        provider: "codex",
        model: "gpt-realtime-1.5",
        voice: "sage",
        paletteId: "emerald",
        customPrompt: "Focus on Postgres reliability.",
      },
    ];
    const storage = makeMemoryStorage({
      [LEGACY_VOICE_AGENTS_KEYS[0]]: JSON.stringify(legacyAgents),
    });

    const remoteAgents: VoiceAgentSlot[] = [
      {
        id: "agent-already-in-db",
        name: "Server Authoritative Copy",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Ara",
        paletteId: "ember",
        customPrompt: "Server prompt",
      },
    ];

    const posted: VoiceAgentUpsertBody[] = [];
    const first = await migrateLocalVoiceAgents({
      remoteAgents,
      storage,
      createAgent: async (body) => {
        posted.push(body);
        return dtoFromBody(body);
      },
    });

    expect(posted).toHaveLength(1);
    expect(posted[0].id).toBe("agent-local-only");
    expect(posted[0].customPrompt).toBe("Focus on Postgres reliability.");
    expect(first.migratedCount).toBe(1);
    expect(first.failedIds).toEqual([]);
    expect(first.agents.map((a) => a.id)).toEqual(["agent-already-in-db", "agent-local-only"]);
    // Server copy wins for overlapping IDs
    expect(first.agents[0].name).toBe("Server Authoritative Copy");
    expect(storage.getItem(VOICE_AGENTS_MIGRATED_KEY)).toBe("1");
    expect(storage.getItem(LEGACY_VOICE_AGENTS_KEYS[0])).toBeNull();
    expect(readVoiceAgentsCache(storage).map((a) => a.id)).toEqual([
      "agent-already-in-db",
      "agent-local-only",
    ]);

    // Second run does not re-POST anything
    const second = await migrateLocalVoiceAgents({
      remoteAgents: first.agents,
      storage,
      createAgent: async (body) => {
        posted.push(body);
        return dtoFromBody(body);
      },
    });
    expect(posted).toHaveLength(1);
    expect(second.migratedCount).toBe(0);
  });

  test("preserves legacy keys and allows retry when a migration POST fails", async () => {
    const storage = makeMemoryStorage({
      [LEGACY_VOICE_AGENTS_KEYS[1]]: JSON.stringify([
        {
          id: "agent-retry-me",
          name: "Retry Agent",
          provider: "gemini",
          model: "models/antigravity-voice",
          voice: "Zephyr",
          paletteId: "sapphire",
        },
      ]),
    });

    const first = await migrateLocalVoiceAgents({
      remoteAgents: [],
      storage,
      createAgent: async () => {
        throw new Error("503 database unavailable");
      },
    });
    expect(first.migratedCount).toBe(0);
    expect(first.failedIds).toEqual(["agent-retry-me"]);
    expect(storage.getItem(VOICE_AGENTS_MIGRATED_KEY)).toBeNull();
    expect(storage.getItem(LEGACY_VOICE_AGENTS_KEYS[1])).not.toBeNull();

    // Retry succeeds once DB is reachable
    const second = await migrateLocalVoiceAgents({
      remoteAgents: [],
      storage,
      createAgent: async (body) => dtoFromBody(body),
    });
    expect(second.migratedCount).toBe(1);
    expect(second.failedIds).toEqual([]);
    expect(storage.getItem(VOICE_AGENTS_MIGRATED_KEY)).toBe("1");
    expect(storage.getItem(LEGACY_VOICE_AGENTS_KEYS[1])).toBeNull();
  });
});

describe("buildThreadContextPrompt with persisted customPrompt", () => {
  test("includes customPrompt and systemPrompt in agent instructions", () => {
    const agent: VoiceAgentSlot = {
      id: "agent-1",
      name: "Reviewer",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Eve",
      paletteId: "ember",
      systemPrompt: "Verify every SQL migration is idempotent.",
      customPrompt: "Speak in short bullet points.",
    };
    const prompt = buildThreadContextPrompt({
      activeAgent: agent,
      allAgents: [agent],
      t3Messages: [],
      voiceTranscript: [],
    });
    expect(prompt).toContain("Verify every SQL migration is idempotent.");
    expect(prompt).toContain("Speak in short bullet points.");
  });
});

describe("initializeVoiceAgents starter default seeding", () => {
  test("seeds starter defaults once on an empty unseeded store, preserves untouched defaults on reload, and keeps an empty roster after deleting all agents", async () => {
    const storage = makeMemoryStorage();
    const defaults = createDefaultAgents();
    const persisted = new Map<string, VoiceAgentDto>();

    // First load on empty unseeded store persists all 3 starter defaults
    const first = await initializeVoiceAgents({
      remoteAgents: [],
      remoteSeeded: false,
      defaultAgents: defaults,
      storage,
      createAgent: async (body) => {
        const dto = dtoFromBody(body);
        persisted.set(dto.id, dto);
        return dto;
      },
    });
    expect(first.seededDefaultsCount).toBe(defaults.length);
    expect(first.agents.map((a) => a.id)).toEqual(defaults.map((d) => d.id));
    expect(persisted.size).toBe(defaults.length);

    // Editing one agent and reloading keeps the untouched starter defaults intact
    const edited = { ...first.agents[0], name: "Grok Eve Custom" };
    const afterEditReload = await initializeVoiceAgents({
      remoteAgents: [edited, first.agents[1], first.agents[2]],
      remoteSeeded: true,
      defaultAgents: defaults,
      storage,
      createAgent: async () => {
        throw new Error("should not re-seed on reload");
      },
    });
    expect(afterEditReload.seededDefaultsCount).toBe(0);
    expect(afterEditReload.agents.map((a) => a.name)).toEqual([
      "Grok Eve Custom",
      first.agents[1].name,
      first.agents[2].name,
    ]);

    // Deleting the last agent keeps the roster empty on reload (no default reappearance)
    const afterDeleteAll = await initializeVoiceAgents({
      remoteAgents: [],
      remoteSeeded: true,
      defaultAgents: defaults,
      storage,
      createAgent: async () => {
        throw new Error("should not re-seed after deleting all agents");
      },
    });
    expect(afterDeleteAll.seededDefaultsCount).toBe(0);
    expect(afterDeleteAll.agents).toEqual([]);
    expect(hasVoiceAgentsCache(storage)).toBe(true);
    expect(readVoiceAgentsCache(storage)).toEqual([]);
  });

  test("preserves portable team, tags, toolboxes, textModel, textProviderInstanceId, textOptions and metadata", () => {
    const storage = makeMemoryStorage();
    const dto: VoiceAgentDto = {
      id: "agent-ara",
      name: "Ara",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Ara",
      paletteId: "ember",
      customPrompt: "Combat systems",
      systemPrompt: "",
      team: "game-designers",
      tags: ["combat", "balance"],
      textModel: "claude-sonnet-5-5",
      textProviderInstanceId: "claude-pool",
      textOptions: { thought_level: "medium" },
      toolboxes: ["web", "t3_read"],
      metadata: { role: "Systems Designer" },
      sortOrder: 1,
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };

    const slot = agentDtoToSlot(dto);
    expect(slot.team).toBe("game-designers");
    expect(slot.tags).toEqual(["combat", "balance"]);
    expect(slot.textModel).toBe("claude-sonnet-5-5");
    expect(slot.textProviderInstanceId).toBe("claude-pool");
    expect(slot.textOptions).toEqual({ thought_level: "medium" });
    expect(slot.toolboxes).toEqual(["web", "t3_read"]);
    expect(slot.metadata).toEqual({ role: "Systems Designer" });

    const body = agentSlotToUpsertBody(slot);
    expect(body.team).toBe("game-designers");
    expect(body.tags).toEqual(["combat", "balance"]);
    expect(body.toolboxes).toEqual(["web", "t3_read"]);
    expect(body.textModel).toBe("claude-sonnet-5-5");
    expect(body.textProviderInstanceId).toBe("claude-pool");
    expect(body.textOptions).toEqual({ thought_level: "medium" });
    expect(body.metadata).toEqual({ role: "Systems Designer" });

    writeVoiceAgentsCache([slot], storage);
    const cached = readVoiceAgentsCache(storage);
    expect(cached).toHaveLength(1);
    expect(cached[0]!.team).toBe("game-designers");
    expect(cached[0]!.tags).toEqual(["combat", "balance"]);
    expect(cached[0]!.toolboxes).toEqual(["web", "t3_read"]);
    expect(cached[0]!.textModel).toBe("claude-sonnet-5-5");
    expect(cached[0]!.textProviderInstanceId).toBe("claude-pool");
    expect(cached[0]!.metadata).toEqual({ role: "Systems Designer" });
  });

  test("preserves claude voice agents in cache and DTO conversion", () => {
    const storage = makeMemoryStorage();
    const dto: VoiceAgentDto = {
      id: "agent-claude-1",
      name: "Claude Voice",
      provider: "claude",
      model: "claude-voice",
      voice: "default",
      paletteId: "",
      customPrompt: "Be concise",
      systemPrompt: "",
      tags: [],
      textOptions: {},
      toolboxes: [],
      metadata: {},
      sortOrder: 0,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const slot = agentDtoToSlot(dto);
    expect(slot.provider).toBe("claude");
    expect(slot.paletteId).toBe("gold");

    writeVoiceAgentsCache([slot], storage);
    const cached = readVoiceAgentsCache(storage);
    expect(cached).toHaveLength(1);
    expect(cached[0]!.provider).toBe("claude");
    expect(cached[0]!.model).toBe("claude-voice");
    expect(cached[0]!.voice).toBe("default");
    expect(cached[0]!.paletteId).toBe("gold");
  });

  test("preserves personaplex voice agents in cache and DTO conversion", () => {
    const storage = makeMemoryStorage();
    const dto: VoiceAgentDto = {
      id: "agent-personaplex-1",
      name: "PersonaPlex Local",
      provider: "personaplex",
      model: "nvidia/personaplex-7b-v1",
      voice: "NATF2",
      paletteId: "",
      customPrompt: "Be friendly",
      systemPrompt: "",
      tags: [],
      textOptions: {},
      toolboxes: [],
      metadata: {},
      sortOrder: 0,
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const slot = agentDtoToSlot(dto);
    expect(slot.provider).toBe("personaplex");
    expect(slot.paletteId).toBe("violet");

    writeVoiceAgentsCache([slot], storage);
    const cached = readVoiceAgentsCache(storage);
    expect(cached).toHaveLength(1);
    expect(cached[0]!.provider).toBe("personaplex");
    expect(cached[0]!.model).toBe("nvidia/personaplex-7b-v1");
    expect(cached[0]!.voice).toBe("NATF2");
    expect(cached[0]!.paletteId).toBe("violet");
  });
});
