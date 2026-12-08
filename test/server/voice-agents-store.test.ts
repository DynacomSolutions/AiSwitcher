import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileVoiceAgentsStore,
  PostgresVoiceAgentsStore,
  resolveVoiceAgentsDatabaseUrl,
  type VoiceAgentsSql,
} from "../../src/server/voice-agents-store.ts";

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
  sort_order: number;
  created_at: Date;
  updated_at: Date;
}

function createInMemoryPgFake(opts: { failFirstDdl?: boolean } = {}) {
  const rows = new Map<string, FakePgRow>();
  const queries: string[] = [];
  let ddlFailedOnce = false;
  let tick = 1_765_000_000_000;

  const sql: VoiceAgentsSql = async (strings, ...values) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(query);

    if (query.startsWith("CREATE TABLE IF NOT EXISTS voice_agents")) {
      if (opts.failFirstDdl && !ddlFailedOnce) {
        ddlFailedOnce = true;
        throw new Error("connection refused");
      }
      return [];
    }
    if (query.startsWith("ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS")) {
      return [];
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

  return { sql, rows, queries };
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
    expect(created.app).toBe("agents-grok");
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

    // Schema DDL ran only once across all operations
    const createTableCalls = fake.queries.filter((q) =>
      q.startsWith("CREATE TABLE IF NOT EXISTS voice_agents"),
    );
    expect(createTableCalls).toHaveLength(1);

    // Delete existing and missing
    expect(await store.deleteVoiceAgent("agent-grok-custom")).toBe(true);
    expect(await store.deleteVoiceAgent("agent-grok-custom")).toBe(false);
    expect((await store.listVoiceAgents()).map((a) => a.id)).toEqual(["agent-gemini-first"]);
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
