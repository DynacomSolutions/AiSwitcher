import { describe, expect, test } from "bun:test";
import { ErrorCode, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Upstream } from "../../src/mcp-gateway/config.ts";
import type { MomentoOutageStamp } from "../../src/mcp-gateway/outage-stamp.ts";
import { levenshteinDistance, MAX_TOOL_NAME_CHARS, suggestTools, type CatalogueTool } from "../../src/mcp-gateway/search.ts";
import { handleGatewayCall } from "../../src/mcp-gateway/server.ts";
import { formatBoundedInputSchema, MAX_ERROR_SCHEMA_BYTES } from "../../src/mcp-gateway/tool-errors.ts";
import { UpstreamPool, type UpstreamClient } from "../../src/mcp-gateway/upstreams.ts";

const textOf = (r: CallToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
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
  opts: { listTools?: () => Promise<Tool[]> } = {},
): UpstreamClient {
  return {
    listTools: opts.listTools ?? (async () => tools),
    callTool: async (name, args) =>
      (await onCall?.(name, args)) ?? { content: [{ type: "text", text: `ok:${name}` }] },
    onToolsChanged: () => {},
    close: async () => {},
  };
}

function fakeStamp(): { stamp: MomentoOutageStamp; events: string[] } {
  const events: string[] = [];
  const stamp: MomentoOutageStamp = {
    path: "/dev/null",
    markFailed: async (reason: string) => {
      events.push(`FAILED:${reason}`);
    },
    markReady: async () => {
      events.push("READY");
    },
  };
  return { stamp, events };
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

  test("bounds Levenshtein and suggestTools on 100k-character names in milliseconds", () => {
    const many: CatalogueTool[] = Array.from({ length: 300 }, (_, i) => catTool("momento", `some_tool_name_number_${i}`));
    const huge = "q".repeat(100_000);
    const t0 = performance.now();
    const dist = levenshteinDistance(huge, "create_issue");
    const suggestions = suggestTools(many, huge, { limit: 5 });
    const elapsedMs = performance.now() - t0;
    expect(dist).toBeLessThanOrEqual(MAX_TOOL_NAME_CHARS);
    expect(suggestions).toEqual([]);
    expect(elapsedMs).toBeLessThan(1000);
  });
});

describe("formatBoundedInputSchema", () => {
  test("returns normal schemas verbatim", () => {
    const formatted = formatBoundedInputSchema(CREATE_ISSUE_SCHEMA);
    expect(formatted).toBeDefined();
    expect(JSON.parse(formatted!)).toEqual(CREATE_ISSUE_SCHEMA);
  });

  test("tries compact JSON before falling back to lossy summary", () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 66; i++) {
      props[`f${i}`] = { type: "string", description: "d".repeat(60) };
    }
    const schema = { type: "object", required: ["f0"], properties: props };
    const prettyLen = Buffer.byteLength(JSON.stringify(schema, null, 2));
    const compactLen = Buffer.byteLength(JSON.stringify(schema));
    expect(prettyLen).toBeGreaterThan(MAX_ERROR_SCHEMA_BYTES);
    expect(compactLen).toBeLessThanOrEqual(MAX_ERROR_SCHEMA_BYTES);

    const formatted = formatBoundedInputSchema(schema);
    expect(formatted).toBeDefined();
    expect(Buffer.byteLength(formatted!)).toBeLessThanOrEqual(MAX_ERROR_SCHEMA_BYTES);
    expect(JSON.parse(formatted!)).toEqual(schema);
  });

  test("marks summarized schemas above 8 KiB with _truncated: true and preserves small anyOf/oneOf/$ref/nested properties", () => {
    const schema = {
      type: "object",
      required: ["a", "b"],
      properties: {
        a: { anyOf: [{ type: "string" }, { type: "null" }], description: "Nullable string" },
        b: { type: "object", required: ["x"], properties: { x: { type: "integer" } } },
        ref_field: { $ref: "#/$defs/Target" },
        one_of_field: { oneOf: [{ type: "string" }, { type: "number" }] },
        c: { type: "string", description: "z".repeat(9000) },
      },
      $defs: { Target: { type: "string" } },
    };
    expect(Buffer.byteLength(JSON.stringify(schema))).toBeGreaterThan(MAX_ERROR_SCHEMA_BYTES);

    const formatted = formatBoundedInputSchema(schema);
    expect(formatted).toBeDefined();
    expect(Buffer.byteLength(formatted!)).toBeLessThanOrEqual(MAX_ERROR_SCHEMA_BYTES);
    const parsed = JSON.parse(formatted!);
    expect(parsed._truncated).toBe(true);
    expect(parsed.required).toEqual(["a", "b"]);
    expect(parsed.properties.a.anyOf).toEqual([{ type: "string" }, { type: "null" }]);
    expect(parsed.properties.b.properties).toEqual({ x: { type: "integer" } });
    expect(parsed.properties.ref_field.$ref).toBe("#/$defs/Target");
    expect(parsed.properties.one_of_field.oneOf).toEqual([{ type: "string" }, { type: "number" }]);
    expect(parsed.$defs).toEqual({ Target: { type: "string" } });
  });

  test("bounds oversized and wide (5000-property) schemas quickly while prioritizing required fields", () => {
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
    expect(parsed._truncated).toBe(true);
    expect(parsed._omittedProperties).toBeGreaterThan(0);

    const wide: { type: string; required: string[]; properties: Record<string, unknown> } = {
      type: "object",
      required: ["field_0"],
      properties: {},
    };
    for (let i = 0; i < 5000; i++) {
      wide.properties[`field_${i}`] = { type: "string", description: "x".repeat(80) };
    }
    const t0 = performance.now();
    const wideOut = formatBoundedInputSchema(wide);
    const elapsedMs = performance.now() - t0;
    expect(wideOut).toBeDefined();
    expect(Buffer.byteLength(wideOut!)).toBeLessThanOrEqual(MAX_ERROR_SCHEMA_BYTES);
    expect(JSON.parse(wideOut!)._truncated).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);
  });
});

describe("handleGatewayCall tool_call error classification and enrichment", () => {
  async function makeWarmedPool(
    onMomentoCall?: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult> | CallToolResult,
  ): Promise<UpstreamPool> {
    const pool = new UpstreamPool([up("momento"), up("donsetch")], async (u) => {
      if (u.name === "momento") return fakeClient(MOMENTO_TOOLS, onMomentoCall);
      return fakeClient(DONSETCH_TOOLS);
    });
    await pool.catalogue();
    return pool;
  }

  test("missing or empty tool name returns malformed_args without calling upstream", async () => {
    const pool = await makeWarmedPool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "   " });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("[malformed_args]");
    expect(textOf(res)).toContain("<server>__<tool>");
  });

  test("unknown tool without server prefix returns unknown_tool with top-5 cached suggestions and hint", async () => {
    const pool = await makeWarmedPool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "create_issue", arguments: {} });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain("Closest valid tools:");
    expect(body).toContain("momento__create_issue");
    expect(body).toContain("Hint:");
  });

  test("unknown server returns unknown_tool with server name error and cross-server suggestions", async () => {
    const pool = await makeWarmedPool();
    const res = await handleGatewayCall(pool, "tool_call", { name: "momentos__get_issue", arguments: {} });
    expect(res.isError).toBe(true);
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain('no server named "momentos"');
    expect(body).toContain("Available servers: momento, donsetch");
    expect(body).toContain("momento__get_issue");
  });

  test("unknown tool on known server (McpError MethodNotFound or InvalidParams) returns unknown_tool with suggestions", async () => {
    const poolNotFound = await makeWarmedPool(() => {
      throw new McpError(ErrorCode.MethodNotFound, "Unknown tool: claim_issue");
    });
    const res1 = await handleGatewayCall(poolNotFound, "tool_call", { name: "momento__claim_issue", arguments: {} });
    expect(res1.isError).toBe(true);
    const body1 = textOf(res1);
    expect(body1).toContain("[unknown_tool]");
    expect(body1).toContain("Closest valid tools:");
    expect(body1).toContain("momento__create_issue");
    expect(body1).not.toContain("inputSchema:");

    const poolInvalidParams = await makeWarmedPool(() => {
      throw new McpError(ErrorCode.InvalidParams, "Tool not registered");
    });
    const res2 = await handleGatewayCall(poolInvalidParams, "tool_call", { name: "momento__list_issues", arguments: {} });
    expect(res2.isError).toBe(true);
    const body2 = textOf(res2);
    expect(body2).toContain("[unknown_tool]");
    expect(body2).toContain("momento__search_issues");
    expect(body2).not.toContain("inputSchema:");
  });

  test("unknown tool returning isError preserves original content and appends unknown_tool hint", async () => {
    const pool = await makeWarmedPool(() => ({ content: [{ type: "text", text: "no such tool" }], isError: true }));
    const res = await handleGatewayCall(pool, "tool_call", { name: "momento__crete_issue", arguments: {} });
    expect(res.isError).toBe(true);
    expect(res.content).toHaveLength(2);
    expect(res.content[0]).toEqual({ type: "text", text: "no such tool" });
    const body = textOf(res);
    expect(body).toContain("[unknown_tool]");
    expect(body).toContain("Closest valid tools: momento__create_issue");
  });

  test("non-object arguments on known tool returns malformed_args with exact inputSchema", async () => {
    const pool = await makeWarmedPool();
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
    const pool = await makeWarmedPool(() => {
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

  test("known tool returning isError with anchored prefix or structured JSON code appends schema hint while preserving original content and structuredContent", async () => {
    const poolMissing = await makeWarmedPool(() => ({
      isError: true,
      structuredContent: { code: "missing_field", field: "idempotency_key" },
      content: [
        { type: "text", text: "missing_field: idempotency_key is required" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    }));
    const res1 = await handleGatewayCall(poolMissing, "tool_call", {
      name: "momento__create_issue",
      arguments: { title: "Fix" },
    });
    expect(res1.isError).toBe(true);
    expect(res1.structuredContent).toEqual({ code: "missing_field", field: "idempotency_key" });
    expect(res1.content[0]).toEqual({ type: "text", text: "missing_field: idempotency_key is required" });
    expect(res1.content[1]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
    expect(res1.content).toHaveLength(3);
    const hint1 = res1.content[2]?.type === "text" ? res1.content[2].text : "";
    expect(hint1).toContain("[malformed_args]");
    expect(hint1).toContain('"idempotency_key"');
    expect(hint1).toContain("Short summary of the task");

    const poolJsonCode = await makeWarmedPool(() => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ code: "invalid_argument", message: "status must be a string" }) }],
    }));
    const res2 = await handleGatewayCall(poolJsonCode, "tool_call", {
      name: "momento__update_issue",
      arguments: { issue_id: "mo-453ajf", status: 123 },
    });
    expect(res2.isError).toBe(true);
    expect(res2.content).toHaveLength(2);
    expect(res2.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ code: "invalid_argument", message: "status must be a string" }),
    });
    const hint2 = res2.content[1]?.type === "text" ? res2.content[1].text : "";
    expect(hint2).toContain("[malformed_args]");
    expect(hint2).toContain('"issue_id"');
    expect(hint2).toContain("New issue status");

    const poolInvalidParamsCode = await makeWarmedPool(() => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: { code: "invalid_params", detail: "bad filter" } }) }],
    }));
    const res3 = await handleGatewayCall(poolInvalidParamsCode, "tool_call", {
      name: "momento__search_issues",
      arguments: { query: 42 },
    });
    expect(res3.isError).toBe(true);
    expect(res3.content).toHaveLength(2);
    expect(textOf(res3)).toContain("[malformed_args]");
    expect(textOf(res3)).toContain("inputSchema:");
  });

  test("business isError results with prose phrases never lose data, images, structuredContent, or get misclassified", async () => {
    const businessMessages = [
      "Approval is required before this secret can be read (approval_id=ap-1)",
      "Two reviews are required before close",
      "exit 1: TypeError: expected string or bytes-like object",
      "Deploy policy validation failed: 2 replicas unavailable",
      "ssh: tool 'docker' not found on host",
      "upstream said: Method not found in class Foo",
      "CI: missing access_token scope on remote",
      "missing build_artifact in release",
      "Unknown tool error inside guest VM log",
      "Issue mo-999999 not found",
    ];
    for (const msg of businessMessages) {
      const pool = await makeWarmedPool(() => ({
        isError: true,
        structuredContent: { approval_id: "ap-1" },
        content: [
          { type: "text", text: msg },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
      }));
      const res = await handleGatewayCall(pool, "tool_call", {
        name: "momento__get_issue",
        arguments: { issue_id: "mo-1" },
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toEqual({ approval_id: "ap-1" });
      expect(res.content).toEqual([
        { type: "text", text: msg },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ]);
      expect(textOf(res)).not.toContain("[malformed_args]");
      expect(textOf(res)).not.toContain("[unknown_tool]");
      expect(textOf(res)).not.toContain("inputSchema:");
    }
  });

  test("known tool in cached catalogue is never classified as [unknown_tool] even if error text says unknown tool", async () => {
    const pool = await makeWarmedPool(() => ({
      isError: true,
      content: [{ type: "text", text: "unknown tool: docker not installed on target host" }],
    }));
    const res = await handleGatewayCall(pool, "tool_call", {
      name: "momento__get_issue",
      arguments: { issue_id: "mo-1" },
    });
    expect(res.isError).toBe(true);
    expect(res.content).toEqual([{ type: "text", text: "unknown tool: docker not installed on target host" }]);
    expect(textOf(res)).not.toContain("[unknown_tool]");

    const poolThrown = await makeWarmedPool(() => {
      throw new McpError(ErrorCode.MethodNotFound, "Method not found in nested RPC");
    });
    const res2 = await handleGatewayCall(poolThrown, "tool_call", {
      name: "momento__get_issue",
      arguments: { issue_id: "mo-1" },
    });
    expect(res2.isError).toBe(true);
    expect(textOf(res2)).toContain("[upstream_error]");
    expect(textOf(res2)).not.toContain("[unknown_tool]");
  });

  test("long business isError text is never truncated to 2000 chars even when it contains 'validation failed'", async () => {
    const longText = `lint validation failed\n${"x".repeat(50_000)}`;
    const pool = await makeWarmedPool(() => ({
      isError: true,
      content: [{ type: "text", text: longText }],
    }));
    const res = await handleGatewayCall(pool, "tool_call", {
      name: "momento__get_issue",
      arguments: { issue_id: "mo-1" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe(longText);
  });

  test("SDK output-schema -32602 errors classify as [upstream_error] without retry hint or inputSchema", async () => {
    const outputErrors = [
      "Structured content does not match the tool's output schema: data must have id",
      "Failed to validate structured content: invalid type",
      "Output validation error: Tool create_issue has an output schema but no structured content was provided",
      "Output validation error: Invalid structured content for tool create_issue: missing id",
      "Tool output does not match outputSchema",
    ];
    for (const msg of outputErrors) {
      const pool = await makeWarmedPool(() => {
        throw new McpError(ErrorCode.InvalidParams, msg);
      });
      const res = await handleGatewayCall(pool, "tool_call", {
        name: "momento__create_issue",
        arguments: { title: "Deploy", project_id: "p1", idempotency_key: "k1" },
      });
      expect(res.isError).toBe(true);
      const body = textOf(res);
      expect(body).toContain("[upstream_error]");
      expect(body).not.toContain("[malformed_args]");
      expect(body).not.toContain("inputSchema:");
      expect(body).not.toContain("Hint:");
      expect(body).not.toContain("retry");
    }
  });

  test("upstream transport errors and internal errors return upstream_error without schema or suggestions", async () => {
    const poolTransport = await makeWarmedPool(() => {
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

    const poolInternal = await makeWarmedPool(() => {
      throw new McpError(ErrorCode.InternalError, "database unavailable");
    });
    const res2 = await handleGatewayCall(poolInternal, "tool_call", { name: "momento__get_issue", arguments: { issue_id: "mo-1" } });
    expect(res2.isError).toBe(true);
    const body2 = textOf(res2);
    expect(body2).toContain("[upstream_error]");
    expect(body2).not.toContain("inputSchema:");
    expect(body2).not.toContain("Closest valid tools:");
  });

  test("error-path lookups never connect, listTools, or mutate Momento outage stamp", async () => {
    // Regression A: unknown server typo when momento is down must NOT connect to momento or mark it failed.
    const stampA = fakeStamp();
    let momentoConnectsA = 0;
    const poolA = new UpstreamPool(
      [up("momento"), up("donsetch")],
      async (u) => {
        if (u.name === "momento") {
          momentoConnectsA++;
          throw new Error("ECONNREFUSED");
        }
        return fakeClient(DONSETCH_TOOLS);
      },
      1000,
      { outageStamp: stampA.stamp },
    );
    const resA = await handleGatewayCall(poolA, "tool_call", { name: "donsetchh__web_search" });
    expect(resA.isError).toBe(true);
    expect(textOf(resA)).toContain("[unknown_tool]");
    expect(momentoConnectsA).toBe(0);
    expect(stampA.events).toEqual([]);

    // Regression B: after momento fails catalogue() once, an error-path call must NOT silently cache tools and prevent recovery from clearing the stamp.
    const stampB = fakeStamp();
    let listCallsB = 0;
    const poolB = new UpstreamPool(
      [up("momento")],
      async () =>
        fakeClient(MOMENTO_TOOLS, undefined, {
          listTools: async () => {
            listCallsB++;
            if (listCallsB === 1) throw new Error("HTTP 503");
            return MOMENTO_TOOLS;
          },
        }),
      1000,
      { outageStamp: stampB.stamp },
    );
    await poolB.catalogue();
    expect(stampB.events).toEqual(["FAILED:HTTP 503"]);
    await handleGatewayCall(poolB, "tool_call", { name: "bogus" });
    expect(listCallsB).toBe(1);
    expect(stampB.events).toEqual(["FAILED:HTTP 503"]);
    await poolB.catalogue();
    expect(listCallsB).toBe(2);
    expect(stampB.events).toEqual(["FAILED:HTTP 503", "READY"]);

    // Regression B2: error-path lookup concurrent with real catalogue() must NOT suppress real catalogue failure stamp.
    const stampB2 = fakeStamp();
    const poolB2 = new UpstreamPool(
      [up("momento")],
      async () =>
        fakeClient(MOMENTO_TOOLS, undefined, {
          listTools: async () => {
            await Bun.sleep(20);
            throw new Error("HTTP 503");
          },
        }),
      1000,
      { outageStamp: stampB2.stamp },
    );
    await Promise.all([handleGatewayCall(poolB2, "tool_call", { name: "bogus" }), poolB2.catalogue()]);
    expect(stampB2.events).toEqual(["FAILED:HTTP 503"]);
  });

  test("error-path replies stay bounded in latency and size on hung upstreams and 100k-char tool names", async () => {
    // Hung upstream must never stall error replies.
    const poolHung = new UpstreamPool(
      [up("momento"), up("hung")],
      async (u) => {
        if (u.name === "hung") return new Promise<UpstreamClient>(() => {});
        return fakeClient(MOMENTO_TOOLS);
      },
      3000,
    );
    const tHung = performance.now();
    const resHung = await handleGatewayCall(poolHung, "tool_call", { name: "bogus" });
    const hungMs = performance.now() - tHung;
    expect(resHung.isError).toBe(true);
    expect(textOf(resHung)).toContain("[unknown_tool]");
    expect(hungMs).toBeLessThan(200);

    // 100k-char tool name must stay fast and cap echoed name length in error text.
    const many: Tool[] = Array.from({ length: 300 }, (_, i) => ({
      name: `some_tool_name_number_${i}`,
      inputSchema: CREATE_ISSUE_SCHEMA,
    }));
    const poolMany = new UpstreamPool([up("momento")], async () => fakeClient(many));
    await poolMany.catalogue();

    for (const longName of ["q".repeat(100_000), `${"s".repeat(50_000)}__${"t".repeat(50_000)}`]) {
      const t0 = performance.now();
      const res = await handleGatewayCall(poolMany, "tool_call", { name: longName });
      const elapsedMs = performance.now() - t0;
      const body = textOf(res);
      expect(res.isError).toBe(true);
      expect(body).toContain("[unknown_tool]");
      expect(elapsedMs).toBeLessThan(500);
      expect(Buffer.byteLength(body)).toBeLessThan(2048);
    }
  });
});
