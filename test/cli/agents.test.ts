import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args.ts";
import { resolveConsoleConnection, runAgentsCommand } from "../../src/cli/agents/dispatch.ts";
import { createApp } from "../../src/server/app.ts";

function makeConsoleFetch(app: ReturnType<typeof createApp>) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const req = new Request(`http://127.0.0.1${parsed.pathname}${parsed.search}`, {
      method: init?.method ?? "GET",
      headers: {
        host: "127.0.0.1:47120",
        ...(init?.headers as Record<string, string> | undefined),
      },
      body: init?.body,
    });
    return await app.fetch(req);
  }) as unknown as typeof fetch;
}

describe("ais agents CLI", () => {
  test("resolves console URL and token from env or local server state", async () => {
    const fromEnv = await resolveConsoleConnection({
      env: { AIS_CONSOLE_URL: "http://127.0.0.1:47120/", AIS_CONSOLE_TOKEN: "SYNTHETIC_FIXTURE_TOK" },
      readSecret: async () => undefined,
    });
    expect(fromEnv).toEqual({ url: "http://127.0.0.1:47120", token: "SYNTHETIC_FIXTURE_TOK" });

    const fromState = await resolveConsoleConnection({
      env: {},
      readSecret: async () => undefined,
      readState: async () => ({
        pid: process.pid,
        port: 47999,
        token: "SYNTHETIC_FIXTURE_STATE",
        startedAt: new Date().toISOString(),
      }),
    });
    expect(fromState).toEqual({ url: "http://127.0.0.1:47999", token: "SYNTHETIC_FIXTURE_STATE" });
  });

  test("supports create, batch create, list, get, update, export, and delete against console API", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-agents-cli-"));
    try {
      const token = "SYNTHETIC_FIXTURE_CONSOLE_TOKEN";
      const app = createApp({
        token,
        port: 47120,
        startedAt: Date.now(),
        peerAddress: "127.0.0.1",
        peerPort: 50000,
        peerUid: () => process.getuid?.(),
        voice: { agentsFilePath: join(dir, "agents.json") },
      });
      const fakeFetch = makeConsoleFetch(app);

      const run = async (argv: string[], extra: { stdin?: string; fileText?: string } = {}) => {
        const lines: string[] = [];
        const { positionals, flags } = parseArgs(argv);
        await runAgentsCommand(positionals, flags, {
          fetch: fakeFetch,
          env: { AIS_CONSOLE_URL: "http://127.0.0.1:47120", AIS_CONSOLE_TOKEN: token },
          readSecret: async () => undefined,
          readStdinText: extra.stdin !== undefined ? async () => extra.stdin! : undefined,
          readFileText: extra.fileText !== undefined ? async () => extra.fileText! : undefined,
          writeStdout: (text) => lines.push(text),
        });
        return lines.join("\n");
      };

      // Single create
      const createdOut = await run([
        "create",
        "--name=Ara",
        "--role=Systems Designer",
        "--team=game-designers",
        "--tags=combat,balance",
        "--provider=grok",
        "--voice=Ara",
        "--text-model=claude-sonnet-5-5",
        "--text-provider=claude-pool",
        "--prompt=Focus on combat loops.",
        "--toolboxes=web,t3_read",
        "--json",
      ]);
      const ara = JSON.parse(createdOut) as {
        id: string;
        name: string;
        team: string;
        tags: string[];
        toolboxes: string[];
        textModel: string;
        textProviderInstanceId: string;
        metadata: { role: string };
      };
      expect(ara.name).toBe("Ara");
      expect(ara.team).toBe("game-designers");
      expect(ara.tags).toEqual(["combat", "balance"]);
      expect(ara.toolboxes).toEqual(["web", "t3_read"]);
      expect(ara.textModel).toBe("claude-sonnet-5-5");
      expect(ara.textProviderInstanceId).toBe("claude-pool");
      expect(ara.metadata.role).toBe("Systems Designer");

      // Batch create via --stdin
      const batchOut = await run(["create", "--stdin", "--json"], {
        stdin: JSON.stringify([
          {
            id: "agent-eve",
            name: "Eve",
            team: "game-designers",
            role: "Narrative Lead",
            tags: ["story"],
            voice: "Eve",
            toolboxes: ["web", "t3_read"],
          },
          {
            id: "agent-rex",
            name: "Rex",
            team: "platform",
            tags: ["infra"],
            provider: "codex",
            voice: "alloy",
          },
        ]),
      });
      const batch = JSON.parse(batchOut) as Array<{ id: string }>;
      expect(batch.map((a) => a.id)).toEqual(["agent-eve", "agent-rex"]);

      // List filtered by team
      const listOut = await run(["list", "--team=game-designers", "--json"]);
      const listed = JSON.parse(listOut) as Array<{ name: string }>;
      expect(listed.map((a) => a.name).sort()).toEqual(["Ara", "Eve"]);

      // Get by case-insensitive name
      const getOut = await run(["get", "eve", "--json"]);
      const eve = JSON.parse(getOut) as { id: string; name: string };
      expect(eve.id).toBe("agent-eve");

      // Update by name (preserves existing fields)
      const updateOut = await run(["update", "Eve", "--tags=story,dialogue", "--text-model=gpt-6.2-sol", "--json"]);
      const updatedEve = JSON.parse(updateOut) as {
        id: string;
        team: string;
        tags: string[];
        textModel: string;
      };
      expect(updatedEve.id).toBe("agent-eve");
      expect(updatedEve.team).toBe("game-designers");
      expect(updatedEve.tags).toEqual(["story", "dialogue"]);
      expect(updatedEve.textModel).toBe("gpt-6.2-sol");

      // Export team bundle
      const exportOut = await run(["export", "--team=game-designers"]);
      const bundle = JSON.parse(exportOut) as { schemaVersion: number; agents: Array<{ name: string }> };
      expect(bundle.schemaVersion).toBe(1);
      expect(bundle.agents.map((a) => a.name).sort()).toEqual(["Ara", "Eve"]);

      // Delete by name
      const delOut = await run(["delete", "Rex", "--json"]);
      expect(JSON.parse(delOut)).toEqual({
        ok: true,
        deleted: true,
        id: "agent-rex",
        name: "Rex",
      });

      const afterList = JSON.parse(await run(["list", "--json"])) as Array<{ name: string }>;
      expect(afterList.map((a) => a.name).sort()).toEqual(["Ara", "Eve"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
