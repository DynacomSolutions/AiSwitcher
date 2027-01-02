import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { enrichMomentoAskUserQuestionArgs } from "./momento-thread.ts";
import { boundAndSpillResult } from "./result-spill.ts";
import { boundToolName, searchTools, splitName, suggestTools } from "./search.ts";
import {
  formatMalformedArgsError,
  formatMalformedArgsHint,
  formatUnknownToolError,
  formatUnknownToolHint,
  formatUpstreamError,
  isArgumentValidationResult,
  isArgumentValidationText,
  isMcpInvalidParams,
  isMcpMethodNotFound,
  isOutputSchemaValidationError,
  isUnknownToolResult,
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

function lookupCachedTool(pool: UpstreamPool, server: string, tool: string) {
  return pool.cachedServerTools(server)?.find((t) => t.tool === tool);
}

function suggestCachedTools(pool: UpstreamPool, requestedName: string, server?: string) {
  return suggestTools(pool.cachedTools(), requestedName, { ...(server ? { server } : {}), limit: MAX_SUGGESTIONS });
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
    const displayRawName = boundToolName(rawName);
    const target = splitName(rawName);
    if (!target) {
      const suggestions = suggestCachedTools(pool, rawName);
      return formatUnknownToolError({
        message: `tool_call needs "name" as <server>__<tool> (got "${displayRawName}").`,
        suggestions,
        availableServers: pool.names(),
      });
    }
    const fullToolName = `${target.server}__${target.tool}`;
    const displayServer = boundToolName(target.server);
    const displayToolName = boundToolName(fullToolName);
    if (!pool.hasServer(target.server)) {
      const suggestions = suggestCachedTools(pool, fullToolName, target.server);
      return formatUnknownToolError({
        message: `no server named "${displayServer}" for tool "${displayToolName}" (see tool_servers).`,
        suggestions,
        availableServers: pool.names(),
      });
    }
    const callArgs = args.arguments ?? {};
    if (typeof callArgs !== "object" || callArgs === null || Array.isArray(callArgs)) {
      const known = lookupCachedTool(pool, target.server, target.tool);
      return formatMalformedArgsError({
        tool: displayToolName,
        message: 'tool_call "arguments" must be an object.',
        inputSchema: known?.inputSchema,
      });
    }
    const enrichedArgs = enrichMomentoAskUserQuestionArgs(target.server, target.tool, callArgs as Record<string, unknown>, env);
    try {
      const raw = await pool.call(target.server, target.tool, enrichedArgs, signal);
      if (raw.isError) {
        const cachedTools = pool.cachedServerTools(target.server);
        const knownInCache = cachedTools?.find((t) => t.tool === target.tool);
        if (!knownInCache && isUnknownToolResult(raw)) {
          const suggestions = suggestCachedTools(pool, fullToolName, target.server);
          const hintBlock = formatUnknownToolHint({
            tool: displayToolName,
            suggestions,
          });
          return await boundAndSpillResult(
            { ...raw, content: [...(raw.content ?? []), { type: "text", text: hintBlock }], isError: true },
            { maxBytes: MAX_RESULT_BYTES, label: `${target.server}-${target.tool}`, env },
          );
        }
        if (isArgumentValidationResult(raw)) {
          if (knownInCache) {
            const hintBlock = formatMalformedArgsHint({
              tool: displayToolName,
              inputSchema: knownInCache.inputSchema,
            });
            return await boundAndSpillResult(
              { ...raw, content: [...(raw.content ?? []), { type: "text", text: hintBlock }], isError: true },
              { maxBytes: MAX_RESULT_BYTES, label: `${target.server}-${target.tool}`, env },
            );
          }
          if (cachedTools && cachedTools.length > 0) {
            const suggestions = suggestCachedTools(pool, fullToolName, target.server);
            const hintBlock = formatUnknownToolHint({
              tool: displayToolName,
              suggestions,
            });
            return await boundAndSpillResult(
              { ...raw, content: [...(raw.content ?? []), { type: "text", text: hintBlock }], isError: true },
              { maxBytes: MAX_RESULT_BYTES, label: `${target.server}-${target.tool}`, env },
            );
          }
          const hintBlock = formatMalformedArgsHint({ tool: displayToolName });
          return await boundAndSpillResult(
            { ...raw, content: [...(raw.content ?? []), { type: "text", text: hintBlock }], isError: true },
            { maxBytes: MAX_RESULT_BYTES, label: `${target.server}-${target.tool}`, env },
          );
        } else if (!knownInCache && cachedTools && cachedTools.length > 0) {
          const suggestions = suggestCachedTools(pool, fullToolName, target.server);
          const hintBlock = formatUnknownToolHint({
            tool: displayToolName,
            suggestions,
          });
          return await boundAndSpillResult(
            { ...raw, content: [...(raw.content ?? []), { type: "text", text: hintBlock }], isError: true },
            { maxBytes: MAX_RESULT_BYTES, label: `${target.server}-${target.tool}`, env },
          );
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
        if (isOutputSchemaValidationError(err)) {
          return formatUpstreamError(displayToolName, reason);
        }
        const cachedTools = pool.cachedServerTools(target.server);
        const knownInCache = cachedTools?.find((t) => t.tool === target.tool);
        if (!knownInCache && (isMcpMethodNotFound(err) || isUnknownToolText(reason))) {
          const suggestions = suggestCachedTools(pool, fullToolName, target.server);
          return formatUnknownToolError({
            message: `${displayToolName} failed: ${reason}`,
            suggestions,
          });
        }
        if (isMcpInvalidParams(err) || isArgumentValidationText(reason)) {
          if (knownInCache) {
            return formatMalformedArgsError({
              tool: displayToolName,
              message: reason,
              inputSchema: knownInCache.inputSchema,
            });
          }
          if (cachedTools && cachedTools.length > 0) {
            const suggestions = suggestCachedTools(pool, fullToolName, target.server);
            return formatUnknownToolError({
              message: `${displayToolName} failed: ${reason}`,
              suggestions,
            });
          }
          return formatMalformedArgsError({
            tool: displayToolName,
            message: reason,
          });
        }
      }
      return formatUpstreamError(displayToolName, reason);
    }
  }
  return text(`unknown tool "${boundToolName(name)}". This server has tool_search, tool_call and tool_servers.`, true);
}

/** The MCP server with the three gateway tools, ready for a transport. */
export function createGatewayServer(pool: UpstreamPool, version: string, configErrors: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): Server {
  const server = new Server({ name: "ais-mcp", version }, { capabilities: { tools: {} }, instructions: GATEWAY_INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: GATEWAY_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    handleGatewayCall(pool, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, extra.signal, configErrors, env));
  return server;
}
