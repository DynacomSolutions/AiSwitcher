// A tiny MCP server for the gateway tests: stdio by default, Streamable HTTP when MCP_FAKE_HTTP_PORT_FILE is set.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const label = process.env.MCP_FAKE_LABEL ?? "fake";
const make = (): Server => {
  const server = new Server({ name: label, version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: "echo", description: `Echo the text back (${label})`, inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "secret_env", description: "Show whether MCP_FAKE_PASSED is set", inputSchema: { type: "object", properties: {} } },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "echo") return { content: [{ type: "text", text: `${label}:${String((req.params.arguments as { text?: unknown })?.text ?? "")}` }] };
    if (req.params.name === "secret_env") return { content: [{ type: "text", text: `passed=${process.env.MCP_FAKE_PASSED ?? "unset"} blocked=${process.env.MCP_FAKE_BLOCKED ?? "unset"}` }] };
    return { content: [{ type: "text", text: "no such tool" }], isError: true };
  });
  return server;
};

if (process.env.MCP_FAKE_HTTP_PORT_FILE) {
  const { WebStandardStreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js");
  const token = process.env.MCP_FAKE_TOKEN ?? "";
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorised", { status: 401 });
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await make().connect(transport);
      return transport.handleRequest(req);
    },
  });
  await Bun.write(process.env.MCP_FAKE_HTTP_PORT_FILE, String(http.port));
} else {
  await make().connect(new StdioServerTransport());
}
