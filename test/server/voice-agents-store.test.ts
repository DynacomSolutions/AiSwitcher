import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createVoiceAgentsStore,
  FileVoiceAgentsStore,
  normalizeVoiceAgentInput,
  PostgresVoiceAgentsStore,
  resolveVoiceAgentsDatabaseUrl,
  voiceAgentsPgPoolOptions,
  type VoiceAgentInput,
  type VoiceAgentsSql,
} from "../../src/server/voice-agents-store.ts";
import { HttpError } from "../../src/server/types.ts";

interface FakePgRow {
  id: string;
  name: string;
  provider: string;
  model: string;
  voice: string;
  app: string | null;
  palette_id: string;
  custom_prompt: string;
  system_prompt: string;
  color: string | null;
  t3_environment_id: string | null;
  t3_thread_id: string | null;
  team: string | null;
  tags: string;
  text_model: string | null;
  text_provider_instance_id: string | null;
  text_options: string;
  toolboxes: string;
  metadata: string;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
}

const ALL_VOICE_AGENT_COLUMNS = [
  "id",
  "name",
  "provider",
  "model",
  "voice",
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
];

function createInMemoryPgFake(opts: { failFirstDdl?: boolean; existingColumns?: string[] } = {}) {
  const rows = new Map<string, FakePgRow>();
  const meta = new Map<string, string>();
  const queries: string[] = [];
  let ddlFailedOnce = false;
  let beginCalls = 0;
  let tick = 1_765_000_000_000;

  const exec = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(query);

    if (query.startsWith("SET LOCAL lock_timeout")) {
      return [];
    }
    if (query.startsWith("SELECT pg_advisory_xact_lock")) {
      return [{ pg_advisory_xact_lock: "" }];
    }
    if (query.startsWith("CREATE TABLE IF NOT EXISTS voice_agents (")) {
      if (opts.failFirstDdl && !ddlFailedOnce) {
        ddlFailedOnce = true;
        throw new Error("connection refused");
      }
      return [];
    }
    if (query.startsWith("SELECT column_name FROM information_schema.columns")) {
      const cols = opts.existingColumns ?? ALL_VOICE_AGENT_COLUMNS;
      return cols.map((column_name) => ({ column_name }));
    }
    if (query.startsWith("ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS")) {
      return [];
    }
    if (query.startsWith("CREATE TABLE IF NOT EXISTS voice_agents_meta")) {
      return [];
    }
    if (query.startsWith("INSERT INTO voice_agents_meta")) {
      if (!meta.has("seeded")) meta.set("seeded", "1");
      return [];
    }
    if (query.startsWith("SELECT value FROM voice_agents_meta")) {
      const val = meta.get("seeded");
      return val !== undefined ? [{ value: val }] : [];
    }
    if (query.startsWith("SELECT") && query.includes("FROM voice_agents")) {
      return Array.from(rows.values()).sort((a, b) => {
        if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
        const t = a.created_at.getTime() - b.created_at.getTime();
        if (t !== 0) return t;
        return a.id.localeCompare(b.id);
      });
    }
    if (query.startsWith("INSERT INTO voice_agents")) {
      const [
        id,
        name,
        provider,
        model,
        voice,
        app,
        paletteId,
        customPrompt,
        systemPrompt,
        color,
        t3EnvironmentId,
        t3ThreadId,
        team,
        tags,
        textModel,
        textProviderInstanceId,
        textOptions,
        toolboxes,
        metadata,
        sortOrder,
      ] = values as [
        string,
        string,
        string,
        string,
        string,
        string | null,
        string,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string,
        string | null,
        string | null,
        string,
        string,
        string,
        number,
      ];
      const existing = rows.get(id);
      tick += 1000;
      const now = new Date(tick);
      const saved: FakePgRow = {
        id,
        name,
        provider,
        model,
        voice,
        app,
        palette_id: paletteId,
        custom_prompt: customPrompt,
        system_prompt: systemPrompt,
        color,
        t3_environment_id: t3EnvironmentId,
        t3_thread_id: t3ThreadId,
        team,
        tags,
        text_model: textModel,
        text_provider_instance_id: textProviderInstanceId,
        text_options: textOptions,
        toolboxes,
        metadata,
        sort_order: sortOrder,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      rows.set(id, saved);
      return [saved];
    }
    if (query.startsWith("DELETE FROM voice_agents")) {
      const [id] = values as [string];
      if (!rows.has(id)) return [];
      rows.delete(id);
      return [{ id }];
    }
    throw new Error(`unexpected SQL in fake: ${query}`);
  };

  const sql: VoiceAgentsSql = Object.assign(exec, {
    begin: async <T>(fn: (tx: VoiceAgentsSql) => Promise<T>): Promise<T> => {
      beginCalls += 1;
      return await fn(exec);
    },
  });

  return { sql, rows, meta, queries, getBeginCalls: () => beginCalls };
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("PostgresVoiceAgentsStore", () => {
  test("bootstraps schema once idempotently and supports lossless CRUD + ordering", async () => {
    const fake = createInMemoryPgFake();
    const store = new PostgresVoiceAgentsStore(fake.sql);
    expect(store.backend).toBe("postgres");

    expect(await store.listVoiceAgents()).toEqual([]);

    const created = await store.upsertVoiceAgent({
      id: "agent-grok-custom",
      name: "Architect Eve",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Eve",
      app: "agents-grok",
      paletteId: "ember",
      customPrompt: "Speak concisely and challenge assumptions.",
      systemPrompt: "Always check edge cases.",
      color: "#f97316",
      t3EnvironmentId: "env-primary",
      t3ThreadId: "thread-123",
      sortOrder: 2,
    });
    expect(created.id).toBe("agent-grok-custom");
    expect(created.customPrompt).toBe("Speak concisely and challenge assumptions.");
    expect(created.systemPrompt).toBe("Always check edge cases.");
    expect(created.app).toBeUndefined();
    expect(created.color).toBe("#f97316");
    expect(created.t3EnvironmentId).toBe("env-primary");
    expect(created.t3ThreadId).toBe("thread-123");
    expect(created.sortOrder).toBe(2);

    await store.upsertVoiceAgent({
      id: "agent-gemini-first",
      name: "Gemini First",
      provider: "gemini",
      model: "models/antigravity-voice",
      voice: "Zephyr",
      sortOrder: 1,
    });

    const list = await store.listVoiceAgents();
    expect(list.map((a) => a.id)).toEqual(["agent-gemini-first", "agent-grok-custom"]);
    expect(list[0].paletteId).toBe("sapphire");
    expect(list[1].customPrompt).toBe("Speak concisely and challenge assumptions.");

    // Update preserves createdAt and updates customPrompt + updatedAt
    const updated = await store.upsertVoiceAgent({
      id: "agent-grok-custom",
      name: "Architect Eve v2",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Ara",
      customPrompt: "Updated custom prompt",
      sortOrder: 0,
    });
    expect(updated.name).toBe("Architect Eve v2");
    expect(updated.voice).toBe("Ara");
    expect(updated.customPrompt).toBe("Updated custom prompt");
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).not.toBe(created.updatedAt);

    // Schema DDL ran only once across all operations inside a locked transaction
    // and skipped redundant ALTER TABLE statements when columns already exist.
    expect(fake.getBeginCalls()).toBe(1);
    expect(fake.queries).toContain("SET LOCAL lock_timeout = '5000'");
    expect(fake.queries).toContain("SELECT pg_advisory_xact_lock(?)");
    const createTableCalls = fake.queries.filter((q) =>
      q.startsWith("CREATE TABLE IF NOT EXISTS voice_agents ("),
    );
    expect(createTableCalls).toHaveLength(1);
    const alterCalls = fake.queries.filter((q) =>
      q.startsWith("ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS"),
    );
    expect(alterCalls).toHaveLength(0);

    // Delete existing and missing
    expect(await store.deleteVoiceAgent("agent-grok-custom")).toBe(true);
    expect(await store.deleteVoiceAgent("agent-grok-custom")).toBe(false);
    expect((await store.listVoiceAgents()).map((a) => a.id)).toEqual(["agent-gemini-first"]);
    expect(await store.deleteVoiceAgent("agent-gemini-first")).toBe(true);
    expect(await store.listVoiceAgents()).toEqual([]);
    // Deleting the last agent keeps seeded = true so defaults do not reappear on reload.
    expect(await store.isSeeded()).toBe(true);
  });

  test("adds only missing columns when bootstrapping an older table", async () => {
    const fake = createInMemoryPgFake({
      existingColumns: ["id", "name", "provider", "model", "voice"],
    });
    const store = new PostgresVoiceAgentsStore(fake.sql);
    expect(await store.isSeeded()).toBe(false);
    const alterCalls = fake.queries.filter((q) =>
      q.startsWith("ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS"),
    );
    expect(alterCalls).toHaveLength(17);
  });

  test("retries schema bootstrap after a transient startup error", async () => {
    const fake = createInMemoryPgFake({ failFirstDdl: true });
    const store = new PostgresVoiceAgentsStore(fake.sql);

    await expect(store.listVoiceAgents()).rejects.toThrow("connection refused");
    expect(await store.listVoiceAgents()).toEqual([]);
  });
});

describe("FileVoiceAgentsStore", () => {
  test("persists agents across instances in local JSON file and handles concurrent writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-voice-agents-store-"));
    tempDirs.push(dir);
    const filePath = join(dir, "voice", "agents.json");

    const storeA = new FileVoiceAgentsStore(filePath);
    expect(storeA.backend).toBe("file");
    expect(await storeA.listVoiceAgents()).toEqual([]);

    const [a1, a2] = await Promise.all([
      storeA.upsertVoiceAgent({
        id: "agent-codex-1",
        name: "Codex One",
        provider: "codex",
        model: "gpt-realtime-1.5",
        voice: "alloy",
        customPrompt: "Be direct.",
        sortOrder: 2,
      }),
      storeA.upsertVoiceAgent({
        id: "agent-grok-1",
        name: "Grok One",
        provider: "grok",
        model: "grok-voice-realtime",
        voice: "Eve",
        customPrompt: "Ask clarifying questions.",
        sortOrder: 1,
      }),
    ]);
    expect(a1.id).toBe("agent-codex-1");
    expect(a2.id).toBe("agent-grok-1");

    // A fresh store instance reading the same file sees both persisted agents in sortOrder.
    const storeB = new FileVoiceAgentsStore(filePath);
    const loaded = await storeB.listVoiceAgents();
    expect(loaded.map((a) => a.id)).toEqual(["agent-grok-1", "agent-codex-1"]);
    expect(loaded[0].customPrompt).toBe("Ask clarifying questions.");
    expect(loaded[1].customPrompt).toBe("Be direct.");

    // Delete persists across restart
    expect(await storeB.deleteVoiceAgent("agent-grok-1")).toBe(true);
    expect(await storeB.deleteVoiceAgent("non-existent")).toBe(false);

    const storeC = new FileVoiceAgentsStore(filePath);
    expect((await storeC.listVoiceAgents()).map((a) => a.id)).toEqual(["agent-codex-1"]);
    expect(await storeC.isSeeded()).toBe(true);

    // Deleting the last agent keeps seeded = true across reloads
    expect(await storeC.deleteVoiceAgent("agent-codex-1")).toBe(true);
    const storeD = new FileVoiceAgentsStore(filePath);
    expect(await storeD.listVoiceAgents()).toEqual([]);
    expect(await storeD.isSeeded()).toBe(true);
  });
});

describe("HA fail-closed guard, pooler options, and validation boundaries", () => {
  test("createVoiceAgentsStore fails closed with 503 in HA mode without Postgres URL", () => {
    expect(() => createVoiceAgentsStore({ env: { AIS_CONSOLE_HA: "1" } })).toThrow(HttpError);
    try {
      createVoiceAgentsStore({ env: { AIS_CONSOLE_HA: "1" }, filePath: "/tmp/should-not-use.json" });
      throw new Error("expected 503");
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(503);
    }
  });

  test("voiceAgentsPgPoolOptions respects AIS_GATEWAY_PG_PREPARE", () => {
    expect(voiceAgentsPgPoolOptions({}).prepare).toBeUndefined();
    expect(voiceAgentsPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "1" }).prepare).toBeUndefined();
    expect(voiceAgentsPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "0" }).prepare).toBe(false);
    expect(voiceAgentsPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "false" }).prepare).toBe(false);
    expect(voiceAgentsPgPoolOptions({ AIS_GATEWAY_PG_PREPARE: "off" }).prepare).toBe(false);
  });

  test("normalizeVoiceAgentInput enforces prompt length, id, NUL byte, provider, and type boundaries", () => {
    const base: VoiceAgentInput = {
      id: "agent-valid",
      name: "Valid Agent",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Eve",
    };

    // Prompt > 16,000 chars rejected
    expect(() => normalizeVoiceAgentInput({ ...base, customPrompt: "a".repeat(16_001) })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, systemPrompt: "b".repeat(16_001) })).toThrow(HttpError);
    expect(normalizeVoiceAgentInput({ ...base, customPrompt: "a".repeat(16_000) }).customPrompt.length).toBe(16_000);

    // Invalid id rejected
    expect(() => normalizeVoiceAgentInput({ ...base, id: "../bad" })).toThrow(HttpError);

    // NUL bytes rejected in name, customPrompt, and systemPrompt
    expect(() => normalizeVoiceAgentInput({ ...base, name: "Bad\x00Name" })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, customPrompt: "Hello\x00World" })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, systemPrompt: "System\x00Prompt" })).toThrow(HttpError);

    // Invalid provider rejected
    expect(() =>
      normalizeVoiceAgentInput({ ...base, provider: "anthropic" as VoiceAgentInput["provider"] }),
    ).toThrow(HttpError);

    // Legacy/custom app overrides are ignored and cleared
    expect(normalizeVoiceAgentInput({ ...base, app: "agents-grok" }).app).toBeUndefined();
    expect(normalizeVoiceAgentInput({ ...base, app: 123 as unknown as string }).app).toBeUndefined();
    // Non-string / non-number optional fields rejected
    expect(() =>
      normalizeVoiceAgentInput({ ...base, sortOrder: "first" as unknown as number }),
    ).toThrow(HttpError);

    // Portable registry fields: trim, deduplicate, and validate
    const portable = normalizeVoiceAgentInput({
      ...base,
      team: "  game-designers  ",
      tags: [" Combat ", "combat", "UI", "", "  "],
      textModel: " claude-sonnet-5-5 ",
      textProviderInstanceId: " claude-pool ",
      textOptions: { thought_level: "medium" },
      toolboxes: ["web", "t3_read", "WEB", ""],
      metadata: { role: "Lead Designer", version: 1 },
    });
    expect(portable.team).toBe("game-designers");
    expect(portable.tags).toEqual(["Combat", "UI"]);
    expect(portable.textModel).toBe("claude-sonnet-5-5");
    expect(portable.textProviderInstanceId).toBe("claude-pool");
    expect(portable.textOptions).toEqual({ thought_level: "medium" });
    expect(portable.toolboxes).toEqual(["web", "t3_read"]);
    expect(portable.metadata).toEqual({ role: "Lead Designer", version: 1 });

    // Reject invalid portable fields
    expect(() => normalizeVoiceAgentInput({ ...base, team: "../evil" })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, tags: "not-an-array" as unknown as string[] })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, toolboxes: ["bad toolbox"] })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, textOptions: ["bad"] as unknown as Record<string, unknown> })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, metadata: "bad" as unknown as Record<string, unknown> })).toThrow(HttpError);

    // Reject NUL bytes inside JSONB fields (textOptions, metadata) while allowing literal "\\u0000"
    expect(() => normalizeVoiceAgentInput({ ...base, textOptions: { a: "foo\u0000bar" } })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, metadata: { nested: "\u0000" } })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, metadata: { nested: "\\\u0000" } })).toThrow(HttpError);
    expect(normalizeVoiceAgentInput({ ...base, textOptions: { escaped: "\\u0000" } }).textOptions).toEqual({
      escaped: "\\u0000",
    });
    expect(normalizeVoiceAgentInput({ ...base, metadata: { escaped: "\\u0000" } }).metadata).toEqual({
      escaped: "\\u0000",
    });

    // Reject reserved agent ID "export" (case-insensitive)
    expect(() => normalizeVoiceAgentInput({ ...base, id: "export" })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, id: "EXPORT" })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, id: " Export " })).toThrow(HttpError);

    // Reject oversized raw string lists even when entries are empty or duplicates
    expect(() => normalizeVoiceAgentInput({ ...base, tags: Array(257).fill("") })).toThrow(HttpError);
    expect(() => normalizeVoiceAgentInput({ ...base, toolboxes: Array(257).fill("web") })).toThrow(HttpError);
  });

  test("persists and reads back portable team, tags, textModel, toolboxes and metadata in Postgres and File stores", async () => {
    const fake = createInMemoryPgFake();
    const pgStore = new PostgresVoiceAgentsStore(fake.sql);
    const saved = await pgStore.upsertVoiceAgent({
      id: "agent-ara",
      name: "Ara",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Ara",
      team: "game-designers",
      tags: ["design", "combat"],
      textModel: "claude-sonnet-5-5",
      textProviderInstanceId: "claude-pool",
      textOptions: { thought_level: "medium" },
      toolboxes: ["web", "t3_read"],
      metadata: { role: "Systems Designer" },
    });
    expect(saved.team).toBe("game-designers");
    expect(saved.tags).toEqual(["design", "combat"]);
    expect(saved.textModel).toBe("claude-sonnet-5-5");
    expect(saved.textProviderInstanceId).toBe("claude-pool");
    expect(saved.textOptions).toEqual({ thought_level: "medium" });
    expect(saved.toolboxes).toEqual(["web", "t3_read"]);
    expect(saved.metadata).toEqual({ role: "Systems Designer" });

    const dir = await mkdtemp(join(tmpdir(), "ais-voice-agents-portable-"));
    tempDirs.push(dir);
    const fileStore = new FileVoiceAgentsStore(join(dir, "agents.json"));
    await fileStore.upsertVoiceAgent({
      id: "agent-eve",
      name: "Eve",
      provider: "grok",
      model: "grok-voice-realtime",
      voice: "Eve",
      team: "game-designers",
      tags: ["narrative"],
      textModel: "gpt-6.2-sol",
      textProviderInstanceId: "codex-pool",
      textOptions: { effort: "high" },
      toolboxes: ["web", "t3_read", "t3_write"],
      metadata: { role: "Narrative Lead" },
    });
    const loaded = await fileStore.listVoiceAgents();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.team).toBe("game-designers");
    expect(loaded[0]!.tags).toEqual(["narrative"]);
    expect(loaded[0]!.textModel).toBe("gpt-6.2-sol");
    expect(loaded[0]!.textProviderInstanceId).toBe("codex-pool");
    expect(loaded[0]!.textOptions).toEqual({ effort: "high" });
    expect(loaded[0]!.toolboxes).toEqual(["web", "t3_read", "t3_write"]);
    expect(loaded[0]!.metadata).toEqual({ role: "Narrative Lead" });
  });

  test("accepts claude provider and defaults palette to gold", async () => {
    const normalized = normalizeVoiceAgentInput({
      id: "agent-claude-voice",
      name: "Claude Voice",
      provider: "claude",
      model: "claude-voice",
      voice: "default",
    });
    expect(normalized.provider).toBe("claude");
    expect(normalized.paletteId).toBe("gold");

    const dir = await mkdtemp(join(tmpdir(), "ais-voice-agents-claude-"));
    tempDirs.push(dir);
    const fileStore = new FileVoiceAgentsStore(join(dir, "agents.json"));
    const saved = await fileStore.upsertVoiceAgent({
      id: "agent-claude-voice",
      name: "Claude Voice",
      provider: "claude",
      model: "claude-voice",
      voice: "default",
    });
    expect(saved.provider).toBe("claude");
    expect(saved.paletteId).toBe("gold");
    const loaded = await fileStore.listVoiceAgents();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.provider).toBe("claude");
  });

  test("accepts personaplex provider, slash model id, and defaults palette to violet", async () => {
    const normalized = normalizeVoiceAgentInput({
      id: "agent-personaplex-voice",
      name: "PersonaPlex Voice",
      provider: "personaplex",
      model: "nvidia/personaplex-7b-v1",
      voice: "NATF2",
    });
    expect(normalized.provider).toBe("personaplex");
    expect(normalized.model).toBe("nvidia/personaplex-7b-v1");
    expect(normalized.voice).toBe("NATF2");
    expect(normalized.paletteId).toBe("violet");

    const dir = await mkdtemp(join(tmpdir(), "ais-voice-agents-personaplex-"));
    tempDirs.push(dir);
    const fileStore = new FileVoiceAgentsStore(join(dir, "agents.json"));
    const saved = await fileStore.upsertVoiceAgent({
      id: "agent-personaplex-voice",
      name: "PersonaPlex Voice",
      provider: "personaplex",
      model: "nvidia/personaplex-7b-v1",
      voice: "NATF2",
    });
    expect(saved.provider).toBe("personaplex");
    expect(saved.paletteId).toBe("violet");
    const loaded = await fileStore.listVoiceAgents();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]!.provider).toBe("personaplex");
    expect(loaded[0]!.model).toBe("nvidia/personaplex-7b-v1");
  });
});

describe("resolveVoiceAgentsDatabaseUrl", () => {
  test("checks configured Postgres env vars in priority order", () => {
    const urlA = "postgres://user:SYNTHETIC_FIXTURE_A@localhost:5432/voice";
    const urlB = "postgres://user:SYNTHETIC_FIXTURE_B@localhost:5432/gateway";
    const urlC = "postgres://user:SYNTHETIC_FIXTURE_C@localhost:5432/ais";
    const urlD = "postgres://user:SYNTHETIC_FIXTURE_D@localhost:5432/default";

    expect(resolveVoiceAgentsDatabaseUrl({})).toBeUndefined();
    expect(resolveVoiceAgentsDatabaseUrl({ DATABASE_URL: urlD })).toBe(urlD);
    expect(resolveVoiceAgentsDatabaseUrl({ AIS_DATABASE_URL: urlC, DATABASE_URL: urlD })).toBe(urlC);
    expect(
      resolveVoiceAgentsDatabaseUrl({
        AIS_GATEWAY_DATABASE_URL: urlB,
        AIS_DATABASE_URL: urlC,
        DATABASE_URL: urlD,
      }),
    ).toBe(urlB);
    expect(
      resolveVoiceAgentsDatabaseUrl({
        AIS_VOICE_DATABASE_URL: urlA,
        AIS_GATEWAY_DATABASE_URL: urlB,
      }),
    ).toBe(urlA);
  });
});
