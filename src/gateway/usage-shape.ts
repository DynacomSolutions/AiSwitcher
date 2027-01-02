/** Only protocol names can reach the log. Unknown keys can themselves contain secrets or user text. */
const KEYS = new Set([
  "id", "object", "created", "created_at", "model", "modelVersion", "type", "status", "sequence_number",
  "choices", "index", "delta", "message", "role", "content", "finish_reason", "stop_reason", "stop_sequence",
  "text", "reasoning", "reasoning_content", "refusal", "tool_calls", "function_call", "function", "name", "arguments",
  "response", "output", "output_index", "content_index", "item", "item_id", "data", "embedding",
  "content_block", "completion", "error", "code", "detail", "details", "request_id", "requestId",
  "usage", "usageMetadata", "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "total_tokens",
  "input_tokens_details", "output_tokens_details", "prompt_tokens_details", "completion_tokens_details", "cached_tokens",
  "cache_creation_input_tokens", "cache_read_input_tokens", "reasoning_tokens",
  "candidates", "parts", "finishReason", "promptTokenCount", "candidatesTokenCount", "totalTokenCount",
  "cachedContentTokenCount", "thoughtsTokenCount", "inputTokens", "outputTokens", "totalTokens", "metrics",
]);

const EVENTS = new Set([
  "message", "ping", "error", "message_start", "message_delta", "message_stop",
  "content_block_start", "content_block_delta", "content_block_stop",
  "response.created", "response.in_progress", "response.completed", "response.done", "response.incomplete", "response.failed",
  "response.output_item.added", "response.output_item.done", "response.content_part.added", "response.content_part.done",
  "response.output_text.delta", "response.output_text.done", "response.function_call_arguments.delta",
  "response.function_call_arguments.done", "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.refusal.delta", "response.refusal.done",
]);

const CONTENT_TYPES = new Set([
  "application/json", "application/problem+json", "application/x-ndjson", "application/jsonl",
  "application/octet-stream", "application/vnd.amazon.eventstream", "text/event-stream", "text/plain", "text/html",
]);

const PATH_SEGMENTS = new Set([
  "v1", "v2", "v3", "v4", "v1beta", "api", "coding", "paas", "backend-api", "codex", "xai", "cli-chat-proxy",
  "chat", "completions", "messages", "responses", "compact", "embeddings", "systemone", "models", "files",
  "batches", "count_tokens", "audio", "images", "rerank", "invoke", "invoke-with-response-stream", "converse", "converse-stream",
  "oauth", "usage", "profile", "organizations", "reset_rate_limits", "wham", "billing", "zen", "go", "ws", "voice", "webrtc", "realtime",
]);

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH"]);
export const usageLogMethod = (method: string): string => HTTP_METHODS.has(method) ? method : "other";
export const usageLogPath = (path: string): string =>
  path.split("/", 9).map((part) => part === "" || PATH_SEGMENTS.has(part) ? part : "{id}").join("/");
export const usageLogContentType = (header: string): string => {
  const mime = header.split(";", 1)[0]!.trim().toLowerCase();
  return CONTENT_TYPES.has(mime) ? mime : mime ? "other" : "missing";
};
export const usageLogEvent = (name: string): string => EVENTS.has(name) ? name : name ? "other" : "message";

type ShapeFormat = "json" | "sse" | "other";
export interface UsageShape {
  format: ShapeFormat;
  events?: readonly string[];
  paths?: readonly string[];
  data?: "empty" | "unparseable" | "overflow";
  truncated?: true;
}

const MAX_SHAPE_BYTES = 1024;
const MAX_NODES = 256;
export const MAX_SHAPE_EVENTS = 16;

/** JSON keys are sorted after normalisation. Array elements share a path and can have more than one type. */
export function usageShape(value: unknown, format: "json" | "sse", events?: readonly string[], eventsTruncated = false): UsageShape {
  const paths = new Map<string, Set<string>>();
  const visit = (item: unknown, path: string, depth: number): void => {
    const type = Array.isArray(item) ? "array" : item === null ? "null" : typeof item;
    const types = paths.get(path);
    if (types) types.add(type);
    else paths.set(path, new Set([type]));
    if (depth === 4 || item === null || typeof item !== "object") return;
    const array = Array.isArray(item);
    for (const key in item) {
      if (remaining === 0) {
        truncated = true;
        break;
      }
      if (!Object.hasOwn(item, key)) continue;
      remaining--;
      const childPath = array ? `${path}[]` : `${path}.${KEYS.has(key) ? key : "*"}`;
      visit((item as Record<string, unknown>)[key], childPath, depth + 1);
    }
  };
  let remaining = MAX_NODES - 1;
  let truncated = eventsTruncated;
  visit(value, "$", 0);
  const shape: UsageShape = { format, ...(events ? { events: events.slice(0, MAX_SHAPE_EVENTS).map(usageLogEvent) } : {}), paths: [] };
  // All retained names are ASCII. Reserve room for separators and the truncation marker.
  let size = JSON.stringify({ ...shape, truncated: true }).length;
  const sorted: string[] = [];
  const entries = [...paths.keys()].sort().flatMap((path) => [...paths.get(path)!].sort().map((type) => `${path}:${type}`));
  for (const entry of entries) {
    size += entry.length + 3;
    if (size > MAX_SHAPE_BYTES) {
      truncated = true;
      break;
    }
    sorted.push(entry);
  }
  return { ...shape, paths: sorted, ...(truncated ? { truncated: true } : {}) };
}
