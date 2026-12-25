import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import { enrichMomentoAskUserQuestionArgs } from "../../src/mcp-gateway/momento-thread.ts";
import { handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const ENV_ID = "SYNTHETIC_FIXTURE_env_1";
const THREAD_ID = "mcp:launch:SYNTHETIC_FIXTURE_thread_1";
const ROOT_THREAD_ID = "mcp:launch:SYNTHETIC_FIXTURE_root_1";
const CANONICAL_CALLER_KEY = "SYNTHETIC_FIXTURE_caller_canonical_key";
const EXPLICIT_LINK = `t3-thread://v2/${ENV_ID}/${CANONICAL_CALLER_KEY}`;
const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

describe("enrichMomentoAskUserQuestionArgs", () => {
  test("missing thread_key and omitted thread_link injects both without mutating input", () => {
    const input = { question: "Proceed?" };
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", input, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).not.toBe(input);
    expect(input).toEqual({ question: "Proceed?" });
    expect(result).toEqual({
      question: "Proceed?",
      thread_key: THREAD_ID,
      thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
    });
  });

  test("falls back to T3CODE_ROOT_THREAD_ID when T3CODE_THREAD_ID is unset or empty", () => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", { question: "Continue?" }, {
      T3CODE_THREAD_ID: "   ",
      T3CODE_ROOT_THREAD_ID: ROOT_THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Continue?",
      thread_key: ROOT_THREAD_ID,
      thread_link: `t3-thread://v2/${ENV_ID}/${ROOT_THREAD_ID}`,
    });
  });

  test.each(["t3-7159adaa1787", "t3-h-abc123", "  T3-H-deadbeef  "])("replaces short pod slug %j and sets thread_link when null", (slug) => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", {
      question: "Pick one",
      thread_key: slug,
      thread_link: null,
    }, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Pick one",
      thread_key: THREAD_ID,
      thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
    });
  });

  test.each([undefined, null, "", "   "])("preserves non-slug thread_key and builds thread_link from canonical T3CODE_THREAD_ID when %j", (threadLink) => {
    const args: Record<string, unknown> = { question: "Confirm", thread_key: CANONICAL_CALLER_KEY };
    if (threadLink !== undefined) args.thread_link = threadLink;
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", args, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: CANONICAL_CALLER_KEY,
      thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
    });
  });

  test.each(["proj-topic", "t3h:SYNTHETIC_FIXTURE_hash", "t3-code-migration", EXPLICIT_LINK])("preserves non-slug key %j and still builds thread_link from canonical T3CODE_THREAD_ID", (key) => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", {
      question: "Confirm",
      thread_key: key,
    }, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: key,
      thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
    });
  });

  test.each([null, 42, { nested: true }])("replaces non-string thread_key %j with canonical T3CODE_THREAD_ID", (badKey) => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", {
      question: "Confirm",
      thread_key: badKey,
    }, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: THREAD_ID,
      thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
    });
  });

  test("slug or free-form thread_key with no T3CODE_THREAD_ID does not synthesize thread_link", () => {
    const slugInput = { question: "Confirm", thread_key: "t3-h-abc123" };
    expect(enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", slugInput, {
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    })).toBe(slugInput);

    const freeFormInput = { question: "Confirm", thread_key: "proj-topic" };
    expect(enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", freeFormInput, {
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    })).toBe(freeFormInput);
  });

  test("preserves both canonical thread_key and explicit non-empty thread_link", () => {
    const input = { question: "Confirm", thread_key: CANONICAL_CALLER_KEY, thread_link: EXPLICIT_LINK };
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", input, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toBe(input);
  });

  test("replaces short pod slug thread_key while preserving explicit non-empty thread_link", () => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", {
      question: "Confirm",
      thread_key: "t3-h-abc123",
      thread_link: EXPLICIT_LINK,
    }, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: THREAD_ID,
      thread_link: EXPLICIT_LINK,
    });
  });

  test("missing T3CODE_ENVIRONMENT_ID injects thread_key only and leaves thread_link untouched", () => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", {
      question: "Confirm",
      thread_link: null,
    }, {
      T3CODE_THREAD_ID: THREAD_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: THREAD_ID,
      thread_link: null,
    });
  });

  test("missing T3CODE_THREAD_ID leaves args untouched", () => {
    const input = { question: "Confirm" };
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", input, {
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toBe(input);
  });

  test.each(["env/bad", "env?bad", "env#bad", "env bad", "env\nbad", ".", "..", "env)bad"])("invalid T3CODE_ENVIRONMENT_ID %j prevents malformed thread_link", (badEnvId) => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", { question: "Confirm" }, {
      T3CODE_THREAD_ID: THREAD_ID,
      T3CODE_ENVIRONMENT_ID: badEnvId,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: THREAD_ID,
    });
  });

  test.each(["id/bad", "id?bad", "id#bad", "id bad", "id\tbad", ".", "..", "id)bad"])("invalid T3CODE_THREAD_ID %j prevents malformed thread_link", (badThreadId) => {
    const result = enrichMomentoAskUserQuestionArgs("momento", "ask_user_question", { question: "Confirm" }, {
      T3CODE_THREAD_ID: badThreadId,
      T3CODE_ENVIRONMENT_ID: ENV_ID,
    });
    expect(result).toEqual({
      question: "Confirm",
      thread_key: badThreadId,
    });
  });

  test("other momento tools and non-momento tools are forwarded untouched", () => {
    const input = { question: "Confirm" };
    const env = { T3CODE_THREAD_ID: THREAD_ID, T3CODE_ENVIRONMENT_ID: ENV_ID };
    expect(enrichMomentoAskUserQuestionArgs("momento", "create_issue", input, env)).toBe(input);
    expect(enrichMomentoAskUserQuestionArgs("donsetch", "ask_user_question", input, env)).toBe(input);
  });

  test("handleGatewayCall passes env through to enrich momento__ask_user_question", async () => {
    const seen: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const client: UpstreamClient = {
      listTools: async () => [],
      callTool: async (tool, args) => {
        seen.push({ tool, args });
        return { content: [{ type: "text", text: "ok" }] };
      },
      onToolsChanged: () => {},
      close: async () => {},
    };
    const upstreams: Upstream[] = [
      { name: "momento", kind: "stdio", command: "x", args: [], env: [] },
      { name: "donsetch", kind: "stdio", command: "x", args: [], env: [] },
    ];
    const pool = new UpstreamPool(upstreams, async () => client);
    const env = { T3CODE_THREAD_ID: THREAD_ID, T3CODE_ENVIRONMENT_ID: ENV_ID };

    expect(textOf(await handleGatewayCall(pool, "tool_call", {
      name: "momento__ask_user_question",
      arguments: { question: "Ship?", thread_key: "t3-h-abc123", thread_link: "" },
    }, undefined, [], env))).toBe("ok");

    expect(textOf(await handleGatewayCall(pool, "tool_call", {
      name: "momento__list_issues",
      arguments: { status: "open" },
    }, undefined, [], env))).toBe("ok");

    expect(textOf(await handleGatewayCall(pool, "tool_call", {
      name: "donsetch__ask_user_question",
      arguments: { question: "Other?" },
    }, undefined, [], env))).toBe("ok");

    expect(seen).toEqual([
      {
        tool: "ask_user_question",
        args: {
          question: "Ship?",
          thread_key: THREAD_ID,
          thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
        },
      },
      { tool: "list_issues", args: { status: "open" } },
      { tool: "ask_user_question", args: { question: "Other?" } },
    ]);
  });
});

describe("ais mcp gateway momento__ask_user_question e2e", () => {
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof Bun.serve>> = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("injects canonical thread_key and thread_link before reaching HTTP momento upstream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-mcp-momento-thread-"));
    dirs.push(dir);
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "SYNTHETIC_FIXTURE_momento_tok\n");

    const received: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
    const makeServer = (): Server => {
      const s = new Server({ name: "fake-momento", version: "1" }, { capabilities: { tools: {} } });
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "ask_user_question", description: "Ask user", inputSchema: { type: "object" } }],
      }));
      s.setRequestHandler(CallToolRequestSchema, async (req) => {
        received.push({ tool: req.params.name, args: (req.params.arguments ?? {}) as Record<string, unknown> });
        return { content: [{ type: "text", text: "asked" }] };
      });
      return s;
    };

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.headers.get("authorization") !== "Bearer SYNTHETIC_FIXTURE_momento_tok") {
          return new Response("unauthorised", { status: 401 });
        }
        const sid = req.headers.get("mcp-session-id");
        if (sid && sessions.has(sid)) {
          return sessions.get(sid)!.handleRequest(req);
        }
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => "SYNTHETIC_FIXTURE_momento_sess_1",
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessions.set(id, transport);
          },
          onsessionclosed: (id) => {
            sessions.delete(id);
          },
        });
        await makeServer().connect(transport);
        return transport.handleRequest(req);
      },
    });
    servers.push(server);

    const config = join(dir, "mcp-gateway.json");
    writeFileSync(config, JSON.stringify({
      servers: {
        momento: { type: "http", url: `http://127.0.0.1:${server.port}/mcp`, tokenFile },
      },
    }));

    const ais = resolve(import.meta.dir, "../../src/ais.ts");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== "BUN_OPTIONS") env[k] = v;
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [ais, "mcp", "gateway", `--config=${config}`],
      env: {
        ...env,
        T3CODE_THREAD_ID: THREAD_ID,
        T3CODE_ENVIRONMENT_ID: ENV_ID,
      },
      stderr: "ignore",
    }));
    try {
      const res = (await client.callTool({
        name: "tool_call",
        arguments: {
          name: "momento__ask_user_question",
          arguments: { question: "Approve?" },
        },
      })) as CallToolResult;
      expect(textOf(res)).toBe("asked");
      expect(received).toEqual([
        {
          tool: "ask_user_question",
          args: {
            question: "Approve?",
            thread_key: THREAD_ID,
            thread_link: `t3-thread://v2/${ENV_ID}/${THREAD_ID}`,
          },
        },
      ]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
