import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { CatalogueTool } from "./search.ts";

export type ToolCallErrorType = "unknown_tool" | "malformed_args" | "upstream_error";

export const MAX_ERROR_SCHEMA_BYTES = 8 * 1024;
export const MAX_SUGGESTIONS = 5;

const UNKNOWN_TOOL_PATTERNS: readonly RegExp[] = [
  /\bunknown\s+tool\b/i,
  /\bno\s+such\s+tool\b/i,
  /\btool\s+["'`]?[^"'`\s]+["'`]?\s+(?:not\s+found|does\s+not\s+exist|is\s+not\s+registered|is\s+unknown)\b/i,
  /\b(?:unrecognized|invalid|unsupported)\s+tool\b/i,
  /\bmethod\s+not\s+found\b/i,
  /\b-32601\b/,
];

const ARG_VALIDATION_PATTERNS: readonly RegExp[] = [
  /\b-32602\b/,
  /\bmissing_field\b/i,
  /\binvalid_argument(?:s)?\b/i,
  /\binvalid_param(?:s|eter|eters)?\b/i,
  /\binvalid_input\b/i,
  /\binvalid_type\b/i,
  /\bunrecognized_key(?:s)?\b/i,
  /\b(?:argument|parameter|input|schema)\s+validation\s+(?:error|failed)\b/i,
  /\bvalidation\s+(?:error|failed)\b/i,
  /\bmissing\s+(?:required\s+)?(?:field|property|parameter|argument|param|key)\b/i,
  /\bmissing\s+[a-z][a-z0-9_]*_[a-z0-9_]+\b/i,
  /\brequired\s+(?:field|property|parameter|argument)\b/i,
  /\b(?:is|are)\s+required\b/i,
  /\bmust\s+be\s+(?:a|an)\s+(?:string|number|integer|boolean|object|array)\b/i,
  /\bexpected\s+(?:string|number|integer|boolean|object|array)\b/i,
  /\bunexpected\s+(?:field|property|parameter|argument|key)\b/i,
  /\bunknown\s+(?:field|property|parameter|argument|key)\b/i,
];

export function isMcpMethodNotFound(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.MethodNotFound;
}

export function isMcpInvalidParams(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.InvalidParams;
}

export function isUnknownToolText(message: string): boolean {
  return UNKNOWN_TOOL_PATTERNS.some((pattern) => pattern.test(message));
}

export function isArgumentValidationText(message: string): boolean {
  return ARG_VALIDATION_PATTERNS.some((pattern) => pattern.test(message));
}

export function extractResultText(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((item): item is Extract<CallToolResult["content"][number], { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

function compactPropertySchema(prop: unknown, maxDescriptionChars: number): Record<string, unknown> {
  if (!prop || typeof prop !== "object" || Array.isArray(prop)) return {};
  const src = prop as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (src.type !== undefined) out.type = src.type;
  if (Array.isArray(src.enum)) out.enum = src.enum.slice(0, 20);
  if (src.const !== undefined) out.const = src.const;
  if (src.default !== undefined) out.default = src.default;
  if (typeof src.description === "string" && src.description.trim() !== "") {
    const desc = src.description.trim();
    out.description = desc.length > maxDescriptionChars ? `${desc.slice(0, maxDescriptionChars - 3)}...` : desc;
  }
  if (src.items && typeof src.items === "object" && !Array.isArray(src.items)) {
    const items = src.items as Record<string, unknown>;
    const compactItems: Record<string, unknown> = {};
    if (items.type !== undefined) compactItems.type = items.type;
    if (Array.isArray(items.enum)) compactItems.enum = items.enum.slice(0, 12);
    if (Array.isArray(items.required)) compactItems.required = items.required;
    if (Object.keys(compactItems).length > 0) out.items = compactItems;
  }
  if (Array.isArray(src.required)) out.required = src.required;
  return out;
}

/**
 * Formats a tool's inputSchema for inclusion in a malformed-args error response.
 * Returns the exact schema verbatim when it fits within `maxBytes`; otherwise returns a bounded summary
 * that prioritizes required fields, property types, and descriptions.
 */
export function formatBoundedInputSchema(schema: unknown, maxBytes: number = MAX_ERROR_SCHEMA_BYTES): string | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const exact = JSON.stringify(schema, null, 2);
  if (Buffer.byteLength(exact) <= maxBytes) return exact;

  const src = schema as Record<string, unknown>;
  const required = Array.isArray(src.required) ? src.required.filter((r): r is string => typeof r === "string") : [];
  const requiredSet = new Set(required);
  const rawProps = src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)
    ? (src.properties as Record<string, unknown>)
    : undefined;

  const orderedEntries: [string, unknown][] = [];
  if (rawProps) {
    for (const key of required) {
      if (Object.prototype.hasOwnProperty.call(rawProps, key)) orderedEntries.push([key, rawProps[key]]);
    }
    for (const [key, value] of Object.entries(rawProps)) {
      if (!requiredSet.has(key)) orderedEntries.push([key, value]);
    }
  }

  for (const descLimit of [200, 80, 0]) {
    const compactProps: Record<string, unknown> = {};
    for (const [key, value] of orderedEntries) {
      compactProps[key] = compactPropertySchema(value, descLimit);
    }
    const summary: Record<string, unknown> = {
      ...(src.type !== undefined ? { type: src.type } : {}),
      ...(required.length > 0 ? { required } : {}),
      ...(rawProps ? { properties: compactProps } : {}),
      ...(src.additionalProperties !== undefined ? { additionalProperties: src.additionalProperties } : {}),
    };
    const pretty = JSON.stringify(summary, null, 2);
    if (Buffer.byteLength(pretty) <= maxBytes) return pretty;
    const tight = JSON.stringify(summary);
    if (Buffer.byteLength(tight) <= maxBytes) return tight;
  }

  // Final incremental trim: keep required fields first, then optional fields while under budget.
  const keptProps: Record<string, unknown> = {};
  let omitted = 0;
  for (const [key, value] of orderedEntries) {
    const candidateProps = { ...keptProps, [key]: compactPropertySchema(value, 60) };
    const candidate: Record<string, unknown> = {
      ...(src.type !== undefined ? { type: src.type } : {}),
      ...(required.length > 0 ? { required } : {}),
      properties: candidateProps,
      _truncated: "some properties omitted; call tool_search for the full schema",
    };
    if (Buffer.byteLength(JSON.stringify(candidate, null, 2)) <= maxBytes) {
      keptProps[key] = candidateProps[key];
    } else {
      omitted++;
    }
  }

  const finalSummary: Record<string, unknown> = {
    ...(src.type !== undefined ? { type: src.type } : {}),
    ...(required.length > 0 ? { required } : {}),
    ...(Object.keys(keptProps).length > 0 ? { properties: keptProps } : {}),
    ...(omitted > 0 ? { _truncated: `${omitted} property(s) omitted; call tool_search for the full schema` } : {}),
  };
  const finalJson = JSON.stringify(finalSummary, null, 2);
  if (Buffer.byteLength(finalJson) <= maxBytes) return finalJson;
  const compactFinal = JSON.stringify(finalSummary);
  if (Buffer.byteLength(compactFinal) <= maxBytes) return compactFinal;
  return `${Buffer.from(compactFinal).subarray(0, Math.max(0, maxBytes - 3)).toString("utf8")}...`;
}

export function formatUnknownToolError(opts: {
  message: string;
  suggestions: readonly CatalogueTool[];
  availableServers?: readonly string[];
  hint?: string;
}): CallToolResult {
  const lines = [`[unknown_tool] ${opts.message}`];
  if (opts.availableServers && opts.availableServers.length > 0) {
    lines.push(`Available servers: ${opts.availableServers.join(", ")}`);
  }
  if (opts.suggestions.length > 0) {
    lines.push(`Closest valid tools: ${opts.suggestions.map((t) => t.name).join(", ")}`);
  }
  lines.push(
    `Hint: ${opts.hint ?? (opts.suggestions.length > 0 ? "Call tool_call with one of the suggested full tool names (<server>__<tool>), or run tool_search to inspect available tools." : "Run tool_search or tool_servers to find valid <server>__<tool> names.")}`,
  );
  return { content: [{ type: "text", text: lines.join("\n") }], isError: true };
}

export function formatMalformedArgsError(opts: {
  tool?: string;
  message: string;
  inputSchema?: unknown;
  hint?: string;
  maxSchemaBytes?: number;
}): CallToolResult {
  const prefix = opts.tool ? `${opts.tool}: ` : "";
  const lines = [`[malformed_args] ${prefix}${opts.message}`];
  const schemaText = formatBoundedInputSchema(opts.inputSchema, opts.maxSchemaBytes);
  if (schemaText) {
    lines.push(`Hint: ${opts.hint ?? "Fix the arguments to match the tool's inputSchema below and retry tool_call."}`);
    lines.push(`inputSchema:\n${schemaText}`);
  } else {
    lines.push(`Hint: ${opts.hint ?? "Check the tool's inputSchema via tool_search and retry tool_call with valid arguments."}`);
  }
  return { content: [{ type: "text", text: lines.join("\n") }], isError: true };
}

export function formatUpstreamError(tool: string, reason: string): CallToolResult {
  return {
    content: [{ type: "text", text: `[upstream_error] ${tool} failed: ${reason}` }],
    isError: true,
  };
}
