import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { enrichMomentoAskUserQuestionArgs } from "./momento-thread.ts";
import { boundAndSpillResult } from "./result-spill.ts";
import { searchTools, splitName, suggestTools } from "./search.ts";
import {
  extractResultText,
  formatMalformedArgsError,
  formatUnknownToolError,
  formatUpstreamError,
  isArgumentValidationText,
  isMcpInvalidParams,
  isMcpMethodNotFound,
  isUnknownToolText,
  MAX_SUGGESTIONS,
} from "./tool-errors.ts";
import { isOutageError, safeReason, type UpstreamPool } from "./upstreams.ts";

export const MAX_RESULT_BYTES = 256 * 1024;
const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 25;

export const GATEWAY_INSTRUCTIONS =
  "This server holds the tools of every AIS MCP server (secrets, web search and fetch, browser, task board and more). " +
  "Call tool_search with a few words for the task, then call tool_call with the full name it returns (<server>__<tool>) and arguments that match its input schema. " +
  "tool_servers shows which servers are ready.";

export const GATEWAY_TOOLS: Tool[] = [
  {
    name: "tool_search",
    description: "Find tools across all AIS MCP servers. Returns each match with its full name, description and input schema.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A few words for the task, or an exact tool name. Empty lists the first tools." },
        server: { type: "string", description: "Only search this server (see tool_servers)." },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `Most results (default ${DEFAULT_LIMIT}).` },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "tool_call",
    description: "Call one tool found with tool_search, by its full name <server>__<tool>.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The full tool name from tool_search, for example donsetch__web_search." },
        arguments: { type: "object", description: "Arguments that match the tool's input schema.", additionalProperties: true },
      },
      required: ["name"],
    },
  },
  {
    name: "tool_servers",
    description: "List the AIS MCP servers behind this gateway: ready with a tool count, or failed with the reason.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
];

const text = (value: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });
const json = (value: unknown, isError = false): CallToolResult => text(JSON.stringify(value, null, 2), isError);

/** Keeps a result inside the bound. Items are kept in order while they fit; the rest are replaced by one note. */
export function boundResult(result: CallToolResult, maxBytes: number = MAX_RESULT_BYTES): CallToolResult {
  if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) return result;
  const kept: CallToolResult["content"] = [];
  let used = 0;
  let dropped = 0;
  for (const item of result.content ?? []) {
    const size = Buffer.byteLength(JSON.stringify(item));
    if (used + size <= maxBytes) {
      kept.push(item);
      used += size;
    } else if (item.type === "text" && used < maxBytes) {
      const room = Math.max(0, maxBytes - used - 64);
      kept.push({ type: "text", text: Buffer.from(item.text).subarray(0, room).toString("utf8") });
      used = maxBytes;
      dropped++;
    } else dropped++;
  }
  kept.push({ type: "text", text: `[ais mcp gateway: the result was larger than ${Math.round(maxBytes / 1024)} KiB, so ${dropped} part(s) were cut]` });
  return { content: kept, ...(result.isError ? { isError: true } : {}) };
}

function sanitizeErrorText(raw: string, maxChars = 2000): string {
  const redacted = raw.replace(/(bearer\s+)[^\s"']+/gi, "$1[redacted]");
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 3)}...` : redacted;
}

async function lookupKnownTool(pool: UpstreamPool, server: string, tool: string) {
  const tools = await pool.serverTools(server);
  return tools.find((t) => t.tool === tool);
}

async function suggestMatchingTools(pool: UpstreamPool, requestedName: string, server?: string) {
  const tools = await pool.bestEffortTools();
  return suggestTools(tools, requestedName, { ...(server ? { server } : {}), limit: MAX_SUGGESTIONS });
}

/** Handles one call to a gateway tool. Every failure is a tool error the model can read, never a protocol error. */
export async function handleGatewayCall(pool: UpstreamPool, name: string, args: Record<string, unknown>, signal?: AbortSignal, configErrors: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Promise<CallToolResult> {
  if (name === "tool_servers") {
    const { states } = await pool.catalogue();
    const failed = states.filter((s) => s.state === "failed");
    const degraded = failed.length > 0 || configErrors.length > 0;
    return json({
      servers: states,
      ...(degraded ? { degraded: true } : {}),
      ...(configErrors.length ? { configErrors } : {}),
    });
  }
  if (name === "tool_search") {
    const query = typeof args.query === "string" ? args.query : "";
    const server = typeof args.server === "string" && args.server !== "" ? args.server : undefined;
    const limit = typeof args.limit === "number" && Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), MAX_LIMIT) : DEFAULT_LIMIT;
    const { tools, states } = await pool.catalogue();
    const matches = searchTools(tools, query, { limit, ...(server ? { server } : {}) });
    const failed = states.filter((s) => s.state === "failed");
    const requestedFailed = server ? failed.find((s) => s.name === server) : undefined;
    const requestedUnknown = server !== undefined && !states.some((s) => s.name === server);
    const degraded = failed.length > 0 || configErrors.length > 0 || requestedUnknown;
    const warningParts: string[] = [];
    if (requestedFailed) {
      warningParts.push(`Requested server "${requestedFailed.name}" is unavailable: ${requestedFailed.reason}. Retry tool_search or tool_servers once it recovers.`);
    } else if (requestedUnknown) {
      warningParts.push(`Requested server "${server}" is not configured (available: ${states.map((s) => s.name).join(", ") || "none"}).`);
    } else if (failed.length > 0) {
      warningParts.push(`Unavailable upstream server(s): ${failed.map((s) => `${s.name} (${s.reason})`).join("; ")}. Retry tool_search or tool_servers once recovered.`);
    }
    if (configErrors.length > 0) {
      warningParts.push(`Config error(s): ${configErrors.join("; ")}.`);
    }
    return json(
      {
        tools: matches.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        ...(degraded ? { degraded: true } : {}),
        ...(failed.length ? { unavailableServers: failed } : {}),
        ...(configErrors.length ? { configErrors } : {}),
        ...(warningParts.length ? { warning: warningParts.join(" ") } : {}),
      },
      Boolean(requestedFailed || requestedUnknown),
    );
  }
  if (name === "tool_call") {
    const rawName = typeof args.name === "string" ? args.name.trim() : "";
    if (!rawName) {
      return formatMalformedArgsError({
        message: 'tool_call needs "name" as <server>__<tool>, from tool_search.',
        hint: 'Pass a non-empty "name" as <server>__<tool> (from tool_search) and retry tool_call.',
      });
    }
    const target = splitName(rawName);
    if (!target) {
      const suggestions = await suggestMatchingTools(pool, rawName);
      return formatUnknownToolError({
        message: `tool_call needs "name" as <server>__<tool> (got "${rawName}").`,
        suggestions,
        availableServers: pool.names(),
      });
    }
    const fullToolName = `${target.server}__${target.tool}`;
    if (!pool.hasServer(target.server)) {
      const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
      return formatUnknownToolError({
        message: `no server named "${target.server}" for tool "${fullToolName}" (see tool_servers).`,
        suggestions,
        availableServers: pool.names(),
      });
    }
    const callArgs = args.arguments ?? {};
    if (typeof callArgs !== "object" || callArgs === null || Array.isArray(callArgs)) {
      const known = await lookupKnownTool(pool, target.server, target.tool);
      return formatMalformedArgsError({
        tool: fullToolName,
        message: 'tool_call "arguments" must be an object.',
        inputSchema: known?.inputSchema,
      });
    }
    const enrichedArgs = enrichMomentoAskUserQuestionArgs(target.server, target.tool, callArgs as Record<string, unknown>, env);
    try {
      const raw = await pool.call(target.server, target.tool, enrichedArgs, signal);
      if (raw.isError) {
        const errText = sanitizeErrorText(extractResultText(raw));
        if (isUnknownToolText(errText)) {
          const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
          return formatUnknownToolError({
            message: `${fullToolName}: ${errText || "unknown tool"}`,
            suggestions,
          });
        }
        if (isArgumentValidationText(errText)) {
          const serverTools = await pool.serverTools(target.server);
          const known = serverTools.find((t) => t.tool === target.tool);
          if (known) {
            return formatMalformedArgsError({
              tool: fullToolName,
              message: errText,
              inputSchema: known.inputSchema,
            });
          }
          if (serverTools.length > 0) {
            const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
            return formatUnknownToolError({
              message: `${fullToolName}: ${errText}`,
              suggestions,
            });
          }
        } else {
          const cached = pool.cachedServerTools(target.server);
          if (cached && cached.length > 0 && !cached.some((t) => t.tool === target.tool)) {
            const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
            return formatUnknownToolError({
              message: `${fullToolName}: ${errText || "unknown tool"}`,
              suggestions,
            });
          }
        }
      }
      return await boundAndSpillResult(raw, {
        maxBytes: MAX_RESULT_BYTES,
        label: `${target.server}-${target.tool}`,
        env,
      });
    } catch (err) {
      const reason = safeReason(err);
      if (!signal?.aborted && !isOutageError(err, false)) {
        if (isMcpMethodNotFound(err) || isUnknownToolText(reason)) {
          const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
          return formatUnknownToolError({
            message: `${fullToolName} failed: ${reason}`,
            suggestions,
          });
        }
        if (isMcpInvalidParams(err) || isArgumentValidationText(reason)) {
          const serverTools = await pool.serverTools(target.server);
          const known = serverTools.find((t) => t.tool === target.tool);
          if (known) {
            return formatMalformedArgsError({
              tool: fullToolName,
              message: reason,
              inputSchema: known.inputSchema,
            });
          }
          if (serverTools.length > 0) {
            const suggestions = await suggestMatchingTools(pool, fullToolName, target.server);
            return formatUnknownToolError({
              message: `${fullToolName} failed: ${reason}`,
              suggestions,
            });
          }
          return formatMalformedArgsError({
            tool: fullToolName,
            message: reason,
          });
        }
      }
      return formatUpstreamError(fullToolName, reason);
    }
  }
  return text(`unknown tool "${name}". This server has tool_search, tool_call and tool_servers.`, true);
}

/** The MCP server with the three gateway tools, ready for a transport. */
export function createGatewayServer(pool: UpstreamPool, version: string, configErrors: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Server {
  const server = new Server({ name: "ais-mcp", version }, { capabilities: { tools: {} }, instructions: GATEWAY_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: GATEWAY_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    handleGatewayCall(pool, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, extra.signal, configErrors, env));
  return server;
}
