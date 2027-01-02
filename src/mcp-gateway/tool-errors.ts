import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { CatalogueTool } from "./search.ts";

export type ToolCallErrorType = "unknown_tool" | "malformed_args" | "upstream_error";

export const MAX_ERROR_SCHEMA_BYTES = 8 * 1024;
export const MAX_SUGGESTIONS = 5;

const MAX_JSON_INSPECT_CHARS = 16 * 1024;
const MAX_INLINE_SUBSCHEMA_BYTES = 512;
const MAX_TOP_LEVEL_EXTRA_BYTES = 1024;

const ARG_VALIDATION_JSON_CODES = new Set([
  "missing_field",
  "invalid_argument",
  "invalid_arguments",
  "invalid_params",
]);

const UNKNOWN_TOOL_JSON_CODES = new Set([
  "unknown_tool",
  "method_not_found",
]);

const MCP_ERROR_PREFIX = /^(?:(?:mcp|json-?rpc)\s+)?error\s+-?\d+\s*:\s*/i;

const UNKNOWN_TOOL_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:(?:mcp|json-?rpc)\s+)?(?:error\s+)?-32601(?:\s*:|\b)/i,
  /^(?:unknown[_\s]+tool|no\s+such\s+tool|unrecognized\s+tool|unsupported\s+tool|method\s+not\s+found)(?:\s*[:!.\-]|$)/i,
  /^tool\s+(?:["'`]?[^"'`\s]+["'`]?\s+)?(?:not\s+found|not\s+registered|does\s+not\s+exist|is\s+not\s+registered|is\s+unknown)(?:\s*[:!.\-]|$)/i,
];

const ARG_VALIDATION_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:missing_field|invalid_argument|invalid_arguments|invalid_params)\s*:/i,
  /^(?:(?:mcp|json-?rpc)\s+)?(?:error\s+)?-32602(?:\s*:|\b)/i,
];

const OUTPUT_SCHEMA_ERROR_PATTERNS: readonly RegExp[] = [
  /\boutput\s*schema\b/i,
  /\boutputSchema\b/,
  /\bstructured\s*content\b/i,
  /\bstructuredContent\b/,
  /\boutput\s+validation\s+error\b/i,
  /\boutput\s+does\s+not\s+match\b/i,
  /\binvalid\s+tools\/call\s+result\b/i,
  /\binvalid\s+task\s+creation\s+result\b/i,
];

export function isMcpMethodNotFound(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.MethodNotFound;
}

export function isMcpInvalidParams(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.InvalidParams;
}

/**
 * True when an error is an MCP SDK output-schema / structuredContent validation error (which the SDK throws with
 * `ErrorCode.InvalidParams` `-32602` AFTER the tool has already executed). Classifying it as `[upstream_error]`
 * prevents callers from re-running an already-executed mutation.
 */
export function isOutputSchemaValidationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!message) return false;
  return OUTPUT_SCHEMA_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function readStructuredErrorCode(obj: unknown): string | number | undefined {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.code === "string" || typeof rec.code === "number") return rec.code;
  if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
    const nested = rec.error as Record<string, unknown>;
    if (typeof nested.code === "string" || typeof nested.code === "number") return nested.code;
  }
  if (typeof rec.error === "string") return rec.error;
  return undefined;
}

function parseSmallJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || trimmed.length > MAX_JSON_INSPECT_CHARS) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not valid JSON.
  }
  return undefined;
}

function matchesArgValidationCode(code: string | number | undefined): boolean {
  if (code === ErrorCode.InvalidParams || code === "-32602") return true;
  return typeof code === "string" && ARG_VALIDATION_JSON_CODES.has(code.trim().toLowerCase());
}

function matchesUnknownToolCode(code: string | number | undefined): boolean {
  if (code === ErrorCode.MethodNotFound || code === "-32601") return true;
  return typeof code === "string" && UNKNOWN_TOOL_JSON_CODES.has(code.trim().toLowerCase());
}

export function isUnknownToolText(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  const obj = parseSmallJsonObject(trimmed);
  if (obj && matchesUnknownToolCode(readStructuredErrorCode(obj))) return true;
  if (UNKNOWN_TOOL_PREFIX_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  const stripped = trimmed.replace(MCP_ERROR_PREFIX, "");
  if (stripped !== trimmed && UNKNOWN_TOOL_PREFIX_PATTERNS.some((pattern) => pattern.test(stripped))) return true;
  return false;
}

export function isArgumentValidationText(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed || isOutputSchemaValidationError(trimmed)) return false;
  const obj = parseSmallJsonObject(trimmed);
  if (obj && matchesArgValidationCode(readStructuredErrorCode(obj))) return true;
  return ARG_VALIDATION_PREFIX_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isUnknownToolResult(result: CallToolResult): boolean {
  if (matchesUnknownToolCode(readStructuredErrorCode(result.structuredContent))) return true;
  let checkedFirstText = false;
  for (const item of result.content ?? []) {
    if (item.type !== "text") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const obj = parseSmallJsonObject(trimmed);
    if (obj && matchesUnknownToolCode(readStructuredErrorCode(obj))) return true;
    if (!checkedFirstText) {
      checkedFirstText = true;
      if (isUnknownToolText(trimmed)) return true;
    }
  }
  return false;
}

export function isArgumentValidationResult(result: CallToolResult): boolean {
  if (matchesArgValidationCode(readStructuredErrorCode(result.structuredContent))) return true;
  let checkedFirstText = false;
  for (const item of result.content ?? []) {
    if (item.type !== "text") continue;
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const obj = parseSmallJsonObject(trimmed);
    if (obj && matchesArgValidationCode(readStructuredErrorCode(obj))) return true;
    if (!checkedFirstText) {
      checkedFirstText = true;
      if (isArgumentValidationText(trimmed)) return true;
    }
  }
  return false;
}

export function extractResultText(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((item): item is Extract<CallToolResult["content"][number], { type: "text" }> => item.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

function tryKeepSmall(value: unknown, maxBytes: number): unknown | undefined {
  if (value === undefined) return undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(value)) <= maxBytes) return value;
  } catch {
    return undefined;
  }
  return undefined;
}

function compactPropertySchema(prop: unknown, maxDescriptionChars: number, depth = 0): Record<string, unknown> {
  if (!prop || typeof prop !== "object" || Array.isArray(prop)) return {};
  const src = prop as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (src.type !== undefined) out.type = src.type;
  if (typeof src.$ref === "string") out.$ref = src.$ref;
  if (Array.isArray(src.enum)) out.enum = src.enum.slice(0, 20);
  if (src.const !== undefined) out.const = src.const;
  if (src.default !== undefined) {
    const smallDefault = tryKeepSmall(src.default, 128);
    if (smallDefault !== undefined) out.default = smallDefault;
  }
  if (maxDescriptionChars > 0 && typeof src.description === "string" && src.description.trim() !== "") {
    const desc = src.description.trim();
    out.description = desc.length > maxDescriptionChars ? `${desc.slice(0, Math.max(1, maxDescriptionChars - 3))}...` : desc;
  }
  if (Array.isArray(src.anyOf)) {
    const kept = tryKeepSmall(src.anyOf, MAX_INLINE_SUBSCHEMA_BYTES);
    if (kept !== undefined) {
      out.anyOf = kept;
    } else if (depth < 2) {
      const compacted = src.anyOf.slice(0, 8).map((branch) => compactPropertySchema(branch, Math.min(maxDescriptionChars, 40), depth + 1));
      if (tryKeepSmall(compacted, MAX_INLINE_SUBSCHEMA_BYTES) !== undefined) out.anyOf = compacted;
    }
  }
  if (Array.isArray(src.oneOf)) {
    const kept = tryKeepSmall(src.oneOf, MAX_INLINE_SUBSCHEMA_BYTES);
    if (kept !== undefined) {
      out.oneOf = kept;
    } else if (depth < 2) {
      const compacted = src.oneOf.slice(0, 8).map((branch) => compactPropertySchema(branch, Math.min(maxDescriptionChars, 40), depth + 1));
      if (tryKeepSmall(compacted, MAX_INLINE_SUBSCHEMA_BYTES) !== undefined) out.oneOf = compacted;
    }
  }
  if (src.items && typeof src.items === "object" && !Array.isArray(src.items)) {
    if (depth < 2) {
      const compactItems = compactPropertySchema(src.items, Math.min(maxDescriptionChars, 40), depth + 1);
      if (Object.keys(compactItems).length > 0) out.items = compactItems;
    } else {
      const items = src.items as Record<string, unknown>;
      const shallow: Record<string, unknown> = {};
      if (items.type !== undefined) shallow.type = items.type;
      if (typeof items.$ref === "string") shallow.$ref = items.$ref;
      if (Object.keys(shallow).length > 0) out.items = shallow;
    }
  }
  if (Array.isArray(src.required)) out.required = src.required;
  if (depth < 2 && src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)) {
    const keptProps = tryKeepSmall(src.properties, MAX_INLINE_SUBSCHEMA_BYTES);
    if (keptProps !== undefined) {
      out.properties = keptProps;
    } else {
      const entries = Object.entries(src.properties as Record<string, unknown>).slice(0, 12);
      const compactNested: Record<string, unknown> = {};
      for (const [k, v] of entries) {
        compactNested[k] = compactPropertySchema(v, Math.min(maxDescriptionChars, 40), depth + 1);
      }
      if (tryKeepSmall(compactNested, MAX_INLINE_SUBSCHEMA_BYTES) !== undefined) {
        out.properties = compactNested;
      }
    }
  }
  return out;
}

/**
 * Formats a tool's inputSchema for inclusion in a malformed-args error response.
 * Returns the exact schema verbatim (pretty-printed, or compact JSON when pretty exceeds `maxBytes`) when it fits;
 * otherwise returns a bounded summary with `_truncated: true` that prioritizes required fields, property types,
 * combinators (`anyOf`/`oneOf`/`$ref` when small), and descriptions.
 */
export function formatBoundedInputSchema(schema: unknown, maxBytes: number = MAX_ERROR_SCHEMA_BYTES): string | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const exactPretty = JSON.stringify(schema, null, 2);
  if (Buffer.byteLength(exactPretty) <= maxBytes) return exactPretty;
  const exactCompact = JSON.stringify(schema);
  if (Buffer.byteLength(exactCompact) <= maxBytes) return exactCompact;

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

  const topExtras: Record<string, unknown> = {};
  if (typeof src.$ref === "string") topExtras.$ref = src.$ref;
  if (Array.isArray(src.anyOf)) {
    const kept = tryKeepSmall(src.anyOf, MAX_TOP_LEVEL_EXTRA_BYTES);
    if (kept !== undefined) topExtras.anyOf = kept;
  }
  if (Array.isArray(src.oneOf)) {
    const kept = tryKeepSmall(src.oneOf, MAX_TOP_LEVEL_EXTRA_BYTES);
    if (kept !== undefined) topExtras.oneOf = kept;
  }
  if (src.$defs && typeof src.$defs === "object") {
    const kept = tryKeepSmall(src.$defs, MAX_TOP_LEVEL_EXTRA_BYTES);
    if (kept !== undefined) topExtras.$defs = kept;
  }
  if (src.definitions && typeof src.definitions === "object") {
    const kept = tryKeepSmall(src.definitions, MAX_TOP_LEVEL_EXTRA_BYTES);
    if (kept !== undefined) topExtras.definitions = kept;
  }
  if (src.additionalProperties !== undefined) topExtras.additionalProperties = src.additionalProperties;

  for (const descLimit of [200, 80, 0]) {
    const compactProps: Record<string, unknown> = {};
    for (const [key, value] of orderedEntries) {
      compactProps[key] = compactPropertySchema(value, descLimit);
    }
    const summary: Record<string, unknown> = {
      ...(src.type !== undefined ? { type: src.type } : {}),
      ...(required.length > 0 ? { required } : {}),
      ...(rawProps ? { properties: compactProps } : {}),
      ...topExtras,
      _truncated: true,
    };
    const pretty = JSON.stringify(summary, null, 2);
    if (Buffer.byteLength(pretty) <= maxBytes) return pretty;
    const tight = JSON.stringify(summary);
    if (Buffer.byteLength(tight) <= maxBytes) return tight;
  }

  // O(n) incremental trim using compact byte accounting so wide schemas (thousands of properties) stay fast.
  const baseSkeleton: Record<string, unknown> = {
    ...(src.type !== undefined ? { type: src.type } : {}),
    ...(required.length > 0 ? { required } : {}),
    properties: {},
    ...topExtras,
    _truncated: true,
    _omittedProperties: orderedEntries.length,
  };
  let usedBytes = Buffer.byteLength(JSON.stringify(baseSkeleton));
  const keptProps: Record<string, unknown> = {};
  let omitted = 0;

  for (let i = 0; i < orderedEntries.length; i++) {
    const [key, value] = orderedEntries[i]!;
    const compactVal = compactPropertySchema(value, 60);
    const entryBytes = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(compactVal)) + (Object.keys(keptProps).length > 0 ? 1 : 0);
    if (usedBytes + entryBytes <= maxBytes) {
      keptProps[key] = compactVal;
      usedBytes += entryBytes;
    } else {
      omitted += orderedEntries.length - i;
      break;
    }
  }

  const finalSummary: Record<string, unknown> = {
    ...(src.type !== undefined ? { type: src.type } : {}),
    ...(required.length > 0 ? { required } : {}),
    ...(Object.keys(keptProps).length > 0 ? { properties: keptProps } : {}),
    ...topExtras,
    _truncated: true,
    ...(omitted > 0 ? { _omittedProperties: omitted } : {}),
  };
  const finalPretty = JSON.stringify(finalSummary, null, 2);
  if (Buffer.byteLength(finalPretty) <= maxBytes) return finalPretty;
  const finalCompact = JSON.stringify(finalSummary);
  if (Buffer.byteLength(finalCompact) <= maxBytes) return finalCompact;

  const minimal = JSON.stringify({
    ...(src.type !== undefined ? { type: src.type } : {}),
    ...(required.length > 0 ? { required } : {}),
    _truncated: true,
  });
  if (Buffer.byteLength(minimal) <= maxBytes) return minimal;
  const bare = JSON.stringify({ _truncated: true });
  if (Buffer.byteLength(bare) <= maxBytes) return bare;
  return `${Buffer.from(finalCompact).subarray(0, Math.max(0, maxBytes - 3)).toString("utf8")}...`;
}

export function formatUnknownToolHint(opts: {
  tool: string;
  suggestions: readonly CatalogueTool[];
  availableServers?: readonly string[];
  hint?: string;
}): string {
  const lines = [`[unknown_tool] ${opts.tool}`];
  if (opts.availableServers && opts.availableServers.length > 0) {
    lines.push(`Available servers: ${opts.availableServers.join(", ")}`);
  }
  if (opts.suggestions.length > 0) {
    lines.push(`Closest valid tools: ${opts.suggestions.map((t) => t.name).join(", ")}`);
  }
  lines.push(
    `Hint: ${opts.hint ?? (opts.suggestions.length > 0 ? "Call tool_call with one of the suggested full tool names (<server>__<tool>), or run tool_search to inspect available tools." : "Run tool_search or tool_servers to find valid <server>__<tool> names.")}`,
  );
  return lines.join("\n");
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

export function formatMalformedArgsHint(opts: {
  tool: string;
  inputSchema?: unknown;
  hint?: string;
  maxSchemaBytes?: number;
}): string {
  const lines = [`[malformed_args] ${opts.tool}`];
  const schemaText = formatBoundedInputSchema(opts.inputSchema, opts.maxSchemaBytes);
  if (schemaText) {
    lines.push(`Hint: ${opts.hint ?? "Fix the arguments to match the tool's inputSchema below and retry tool_call."}`);
    lines.push(`inputSchema:\n${schemaText}`);
  } else {
    lines.push(`Hint: ${opts.hint ?? "Check the tool's inputSchema via tool_search and retry tool_call with valid arguments."}`);
  }
  return lines.join("\n");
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
