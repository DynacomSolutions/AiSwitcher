import { describe, expect, test } from "bun:test";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import { suggestTools, type CatalogueTool } from "../../src/mcp-gateway/search.ts";
import { handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { formatBoundedInputSchema, MAX_ERROR_SCHEMA_BYTES } from "../../src/mcp-gateway/tool-errors.ts";
import { UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const up = (name: string): Upstream => ({ name, kind: "stdio", command: "x", args: [], env: [] });

const catTool = (server: string, tool: string, description = "", inputSchema: unknown = { type: "object" }): CatalogueTool => ({
  server,
  tool,
  name: `${server}__${tool}`,
  description,
  inputSchema,
});

const CREATE_ISSUE_SCHEMA: Tool["inputSchema"] = {
  type: "object",
  required: ["title", "project_id", "idempotency_key"],
  properties: {
    title: { type: "string", description: "Short summary of the task" },
    project_id: { type: "string", description: "Target Momento project ID" },
    idempotency_key: { type: "string", description: "Unique caller-generated key to avoid duplicate creation" },
    priority: { type: "string", enum: ["P0", "P1", "P2", "P3"], description: "Priority tier" },
  },
};

const MOMENTO_TOOLS: Tool[] = [
  { name: "create_issue", description: "Create an issue", inputSchema: CREATE_ISSUE_SCHEMA },
  {
    name: "update_issue",
    description: "Update an issue",
    inputSchema: {
      type: "object",
      required: ["issue_id"],
      properties: {
        issue_id: { type: "string", description: "Issue ID such as mo-xxxxxx" },
        status: { type: "string", description: "New issue status" },
      },
    },
  },
  {
    name: "get_issue",
    description: "Fetch an issue by ID",
    inputSchema: {
      type: "object",
      required: ["issue_id"],
      properties: { issue_id: { type: "string", description: "Issue ID" } },
    },
  },
  { name: "search_issues", description: "Search issues", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "list_projects", description: "List projects", inputSchema: { type: "object", properties: {} } },
  { name: "list_docs", description: "List documents", inputSchema: { type: "object", properties: {} } },
  { name: "close_issue", description: "Close an issue", inputSchema: { type: "object", required: ["issue_id"], properties: { issue_id: { type: "string" } } } },
];

const DONSETCH_TOOLS: Tool[] = [
  { name: "web_search", description: "Search the web", inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } } },
  { name: "web_fetch", description: "Fetch a URL", inputSchema: { type: "object", required: ["url"], properties: { url: { type: "string" } } } },
];

function fakeClient(
  tools: Tool[],
  onCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult> | CallToolResult,
): UpstreamClient {
  return {
    listTools: async () => tools,
    callTool: async (name, args) =>
      (await onCall?.(name, args)) ?? { content: [{ type: "text", text: `ok:${name}` }] },
    onToolsChanged: () => {},
    close: async () => {},
  };
}

describe("suggestTools", () => {
  const catalogue: CatalogueTool[] = [
    ...MOMENTO_TOOLS.map((t) => catTool("momento", t.name, t.description, t.inputSchema)),
    ...DONSETCH_TOOLS.map((t) => catTool("donsetch", t.name, t.description, t.inputSchema)),
  ];

  test("ranks edit-distance typo #1 on the same server", () => {
    const suggestions = suggestTools(catalogue, "momento__crete_issue", { server: "momento", limit: 5 });
    expect(suggestions).toHaveLength(5);
    expect(suggestions[0]?.name).toBe("momento__create_issue");
  });

  test("ranks prefix and token matches on the same server and caps at top 5", () => {
    const suggestions = suggestTools(catalogue, "momento__list_issues", { server: "momento", limit: 5 });
    expect(suggestions).toHaveLength(5);
    expect(suggestions.every((s) => s.server === "momento")).toBe(true);
    const names = suggestions.map((s) => s.name);
    expect(names).toContain("momento__search_issues");
    expect(names).toContain("momento__list_projects");
  });

  test("finds exact tool match across servers when server prefix is omitted or wrong", () => {
    expect(suggestTools(catalogue, "create_issue", { limit: 5 })[0]?.name).toBe("momento__create_issue");
    expect(suggestTools(catalogue, "donsetch__create_issue", { server: "donsetch", limit: 5 })[0]?.name).toBe("momento__create_issue");
    expect(suggestTools(catalogue, "momentos__get_issue", { server: "momentos", limit: 5 })[0]?.name).toBe("momento__get_issue");
  });

  test("falls back to tools on the requested server when nothing shares tokens or edit similarity", () => {
    const suggestions = suggestTools(catalogue, "donsetch__zzzzz", { server: "donsetch", limit: 5 });
    expect(suggestions.map((s) => s.name)).toEqual(["donsetch__web_search", "donsetch__web_fetch"]);
  });
});

describe("formatBoundedInputSchema", () => {
  test("returns normal schemas verbatim", () => {
    const formatted = formatBoundedInputSchema(CREATE_ISSUE_SCHEMA);
    expect(formatted).toBeDefined();
    expect(JSON.parse(formatted!)).toEqual(CREATE_ISSUE_SCHEMA);
  });

  test("bounds oversized schemas while preserving required fields first", () => {
    const properties: Record<string, unknown> = {
      idempotency_key: { type: "string", description: "Required idempotency key for safe retries" },
      title: { type: "string", description: "Required title" },
    };
    for (let i = 0; i < 80; i++) {
      properties[`optional_field_${i}`] = {
        type: "string",
        description: `Long description for optional field ${i}: ${"x".repeat(250)}`,
      };
    }
    const hugeSchema = {
      type: "object",
      required: ["idempotency_key", "title"],
      properties,
    };
    expect(Buffer.byteLength(JSON.stringify(hugeSchema, null, 2))).toBeGreaterThan(MAX_ERROR_SCHEMA_BYTES);

    const bounded = formatBoundedInputSchema(hugeSchema, 1500);
    expect(bounded).toBeDefined();
    expect(Buffer.byteLength(bounded!)).toBeLessThanOrEqual(1500);
    const parsed = JSON.parse(bounded!);
    expect(parsed.required).toEqual(["idempotency_key", "title"]);
    expect(parsed.properties.idempotency_key.type).toBe("string");
    expect(parsed.properties.title.type).toBe("string");
    expect(parsed._truncated).toContain("omitted");
  });
});

describe("handleGatewayCall tool_call error classification and enrichment", () => {
  function makePool(onMomentoCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult> | CallToolResult): UpstreamPool {
    return new UpstreamPool([up("momento"), up("donsetch")], async (u) => {
      if (u.name === "momento") return fakeClient(MOMENTO_TOOLS, onMomentoCall);
      return fakeClient(DONSETCH_TOOLS);
    });
  }

  test("missing or empty tool name returns malformed_args without calling upstream", async () => {
    const pool = makePool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "   " });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("[malformed_args]");
    expect(textOf(res)).toContain("<server>__<tool>");
  });

  test("unknown tool without server prefix returns unknown_tool with top-5 suggestions and hint", async () => {
    const pool = makePool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "create_issue", arguments: {} });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain("Closest valid tools:");
    expect(body).toContain("momento__create_issue");
    expect(body).toContain("Hint:");
  });

  test("unknown server returns unknown_tool with server name error and cross-server suggestions", async () => {
    const pool = makePool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "momentos__get_issue", arguments: {} });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain('no server named "momentos"');
    expect(body).toContain("Available servers: momento, donsetch");
    expect(body).toContain("momento__get_issue");
  });

  test("unknown tool on known server (McpError MethodNotFound or InvalidParams) returns unknown_tool with suggestions", async () => {
    const poolNotFound = makePool(() => {
      throw new McpError(ErrorCode.MethodNotFound, "Unknown tool: claim_issue");
    });
    const res1 = await handleGatewayCall(poolNotFound, "tool_call", { name: "momento__claim_issue", arguments: {} });
    expect(res1.isError).toBe(true);
    const body1 = textOf(res1);
    expect(body1).toContain("[unknown_tool]");
    expect(body1).toContain("Closest valid tools:");
    expect(body1).toContain("momento__create_issue");
    expect(body1).not.toContain("inputSchema:");

    const poolInvalidParams = makePool(() => {
      throw new McpError(ErrorCode.InvalidParams, "Tool not registered");
    });
    const res2 = await handleGatewayCall(poolInvalidParams, "tool_call", { name: "momento__list_issues", arguments: {} });
    expect(res2.isError).toBe(true);
    const body2 = textOf(res2);
    expect(body2).toContain("[unknown_tool]");
    expect(body2).toContain("momento__search_issues");
    expect(body2).not.toContain("inputSchema:");
  });

  test("unknown tool returning isError result returns unknown_tool with suggestions", async () => {
    const pool = makePool(() => ({ content: [{ type: "text", text: "no such tool" }], isError: true }));
    const res = await handleGatewayCall(pool, "tool_call", { name: "momento__crete_issue", arguments: {} });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain("Closest valid tools: momento__create_issue");
  });

  test("non-object arguments on known tool returns malformed_args with exact inputSchema", async () => {
    const pool = makePool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "momento__create_issue", arguments: ["bad"] });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[malformed_args]");
    expect(body).toContain('tool_call "arguments" must be an object.');
    expect(body).toContain("inputSchema:");
    expect(body).toContain('"idempotency_key"');
    expect(body).toContain('"project_id"');
  });

  test("known tool throwing McpError -32602 attaches exact inputSchema", async () => {
    const pool = makePool(() => {
      throw new McpError(ErrorCode.InvalidParams, "missing idempotency_key");
    });
    const res = await handleGatewayCall(pool, "tool_call", {
      name: "momento__create_issue",
      arguments: { title: "Fix facade", project_id: "proj-1" },
    });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[malformed_args]");
    expect(body).toContain("missing idempotency_key");
    expect(body).toContain("inputSchema:");
    const schemaJson = body.slice(body.indexOf("inputSchema:\n") + "inputSchema:\n".length);
    expect(JSON.parse(schemaJson)).toEqual(CREATE_ISSUE_SCHEMA);
  });

  test("known tool returning isError with missing_field or invalid_argument attaches exact inputSchema", async () => {
    const poolMissing = makePool(() => ({
      content: [{ type: "text", text: "missing_field: idempotency_key is required" }],
      isError: true,
    }));
    const res1 = await handleGatewayCall(poolMissing, "tool_call", {
      name: "momento__create_issue",
      arguments: { title: "Fix" },
    });
    expect(res1.isError).toBe(true);
    expect(textOf(res1)).toContain("[malformed_args]");
    expect(textOf(res1)).toContain('"idempotency_key"');
    expect(textOf(res1)).toContain("Short summary of the task");

    const poolInvalid = makePool(() => ({
      content: [{ type: "text", text: "invalid_argument: status must be a string" }],
      isError: true,
    }));
    const res2 = await handleGatewayCall(poolInvalid, "tool_call", {
      name: "momento__update_issue",
      arguments: { issue_id: "mo-453ajf", status: 123 },
    });
    expect(res2.isError).toBe(true);
    expect(textOf(res2)).toContain("[malformed_args]");
    expect(textOf(res2)).toContain('"issue_id"');
    expect(textOf(res2)).toContain("New issue status");
  });

  test("upstream transport errors and internal errors return upstream_error without schema or suggestions", async () => {
    const poolTransport = makePool(() => {
      throw new Error("ECONNRESET Bearer SYNTHETIC_FIXTURE_secret");
    });
    const res1 = await handleGatewayCall(poolTransport, "tool_call", { name: "momento__get_issue", arguments: { issue_id: "mo-1" } });
    expect(res1.isError).toBe(true);
    const body1 = textOf(res1);
    expect(body1).toContain("[upstream_error]");
    expect(body1).toContain("Bearer [redacted]");
    expect(body1).not.toContain("SYNTHETIC_FIXTURE_secret");
    expect(body1).not.toContain("inputSchema:");
    expect(body1).not.toContain("Closest valid tools:");

    const poolInternal = makePool(() => {
      throw new McpError(ErrorCode.InternalError, "database unavailable");
    });
    const res2 = await handleGatewayCall(poolInternal, "tool_call", { name: "momento__get_issue", arguments: { issue_id: "mo-1" } });
    expect(res2.isError).toBe(true);
    const body2 = textOf(res2);
    expect(body2).toContain("[upstream_error]");
    expect(body2).not.toContain("inputSchema:");
    expect(body2).not.toContain("Closest valid tools:");
  });

  test("known tool returning non-validation business isError passes through cleanly without schema or suggestions", async () => {
    const pool = makePool(() => ({
      content: [{ type: "text", text: "Issue mo-999999 not found" }],
      isError: true,
    }));
    const res = await handleGatewayCall(pool, "tool_call", { name: "momento__get_issue", arguments: { issue_id: "mo-999999" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe("Issue mo-999999 not found");
  });
});
