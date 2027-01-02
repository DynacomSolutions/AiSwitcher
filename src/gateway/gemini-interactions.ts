import { normaliseModelDisplayLabel } from "../identities/model-display-label.ts";
import type { ResponseBodyBudget } from "./body-budget.ts";
import { GATEWAY_ERROR_HEADER } from "./errors.ts";
import { refusedFamilies } from "./gemini-surface.ts";
import {
  cleanPublicError,
  FILE_SCAN_LIMIT_SLUG,
  googleError,
  isGeminiSuspension,
  MAX_JSON_ANSWER_BYTES,
  MAX_SSE_EVENT_BYTES,
  MAX_UPSTREAM_ERROR_BYTES,
  namesStoredResource,
  norm,
  sseToJsonArray,
  UNOWNED_FILE_SLUG,
  usageDigest,
  type PublicFrame,
} from "./gemini-wire.ts";
import type { RequestRefusal } from "./providers/shared.ts";

/**
 * Interactions API translator for Google AI Ultra (`google-ai-plan`).
 *
 * Translates incoming Code Assist (`v1internal:streamGenerateContent` / `generateContent`) and public `v1beta`
 * generation requests to `POST https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota`,
 * and converts Interactions SSE frames back into `GenerateContentResponse` SSE / JSON / JSON-array responses.
 */

export const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
export const MODELS_DEV_CATALOG_URL = "https://models.dev/api.json";
export const GEMINI_INTERACTIONS_USER_AGENT = "opencode/2.5.1";

const LEVEL_SUFFIX = /^(.+)-(minimal|low|medium|high)$/i;
const SKIP_THOUGHT_SIG = "skip_thought_signature_validator";
const MAX_CONTINUATION_HOPS = 3;

const enc = new TextEncoder();

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Resolves a requested model ID (bare, `models/<id>`, or level-suffixed `<id>-high`) to a base model
 * and optional `thinking_level`. Accepts any non-empty model ID and lets Google's Interactions API
 * decide which models it supports.
 */
export function resolveUltraModel(rawModel: string): { model: string; thinkingLevel?: string } | undefined {
  const bare = rawModel.trim().replace(/^models\//, "");
  if (!bare) return undefined;
  const match = LEVEL_SUFFIX.exec(bare);
  if (match) {
    return { model: match[1] as string, thinkingLevel: (match[2] as string).toLowerCase() };
  }
  return { model: bare };
}

/** The effort levels a catalog entry lists in `reasoning_options` (`{type: "effort", values}`); empty when it lists none. */
function thinkingLevelsOf(options: unknown): string[] {
  if (!Array.isArray(options)) return [];
  const levels: string[] = [];
  for (const o of options) {
    if (!isObj(o) || o.type !== "effort" || !Array.isArray(o.values)) continue;
    for (const v of o.values) if (typeof v === "string" && v.trim() !== "" && v !== "null") levels.push(v.trim());
  }
  return [...new Set(levels)];
}

/**
 * Maps the public `models.dev/api.json` catalog's `google.models` entries into Gemini `v1beta/models` shape.
 * Filters dynamically by capability (no hardcoded model IDs): `gemini-*` models with `tool_call: true` and text output.
 */
export function mapModelsDevGoogleCatalog(body: unknown): { models: Json[] } | undefined {
  if (!isObj(body) || !isObj(body.google) || !isObj(body.google.models)) return undefined;
  const rawModels = body.google.models;
  const models: Json[] = [];
  for (const id of Object.keys(rawModels).sort()) {
    if (!id.startsWith("gemini-")) continue;
    const entry = rawModels[id];
    if (!isObj(entry)) continue;
    if (entry.tool_call !== true) continue;
    const modalities = isObj(entry.modalities) ? entry.modalities : undefined;
    if (Array.isArray(modalities?.output) && !modalities.output.includes("text")) continue;
    const limit = isObj(entry.limit) ? entry.limit : undefined;
    const ctx = limit?.context;
    const out = limit?.output;
    const levels = thinkingLevelsOf(entry.reasoning_options);
    models.push({
      name: `models/${id}`,
      version: "ais-google-ai-plan",
      displayName: normaliseModelDisplayLabel(id, typeof entry.name === "string" ? entry.name : undefined),
      ...(typeof ctx === "number" ? { inputTokenLimit: ctx } : {}),
      ...(typeof out === "number" ? { outputTokenLimit: out } : {}),
      ...(levels.length > 0 ? { aisThinkingLevels: levels } : {}),
      supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
    });
  }
  return models.length > 0 ? { models } : undefined;
}

/** Schema keys that Code Assist encodes as proto int64 strings ("5"); the Interactions API rejects them unless they are numbers. */
const INT_SCHEMA_KEYS = new Set(["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties"]);
/** Proto `Type` enum names (`OBJECT`, `STRING`) that JSON Schema writes in lower case. */
const PROTO_TYPES = new Set(["STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"]);
/** Keys whose values are data, not sub-schemas. */
const SCHEMA_DATA_KEYS = new Set(["enum", "default", "example", "examples", "const"]);

/**
 * Converts a Code Assist (`Schema` proto JSON) tool schema to the JSON Schema that the Interactions API accepts:
 * int64 strings become numbers and upper-case proto type names become lower case. Other values pass unchanged.
 */
export function toJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (!isObj(schema)) return schema;
  const out: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (INT_SCHEMA_KEYS.has(key) && typeof value === "string" && /^\d+$/.test(value.trim())) out[key] = Number(value.trim());
    else if (key === "type" && typeof value === "string" && PROTO_TYPES.has(value)) out[key] = value.toLowerCase();
    else if (key === "type" && Array.isArray(value)) out[key] = value.map((t) => (typeof t === "string" && PROTO_TYPES.has(t) ? t.toLowerCase() : t));
    else if (SCHEMA_DATA_KEYS.has(key)) out[key] = value;
    else out[key] = toJsonSchema(value);
  }
  return out;
}

const HOSTED_TOOL_KEYS = new Set([
  "googlesearch",
  "googlesearchretrieval",
  "codeexecution",
  "urlcontext",
]);

const DOCUMENT_MIME_TYPES = new Set([
  "application/pdf",
  "text/csv",
  "text/plain",
  "text/markdown",
  "text/html",
  "application/json",
  "application/msword",
]);

function mediaKindForMime(mime: string): "image" | "audio" | "video" | "document" | undefined {
  const lower = mime.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (lower.startsWith("image/")) return "image";
  if (lower.startsWith("audio/")) return "audio";
  if (lower.startsWith("video/")) return "video";
  if (
    DOCUMENT_MIME_TYPES.has(lower)
    || (lower.startsWith("application/vnd.") && /(?:ms-excel|ms-powerpoint|openxmlformats-officedocument)/.test(lower))
  ) {
    return "document";
  }
  return undefined;
}

function getField(obj: Json, camel: string, snake: string): unknown {
  return obj[camel] !== undefined ? obj[camel] : obj[snake];
}

function extractTextParts(content: unknown): string | undefined {
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!isObj(content)) return undefined;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const texts: string[] = [];
  for (const part of parts) {
    if (isObj(part) && typeof part.text === "string") texts.push(part.text);
  }
  const joined = texts.join("\n").trim();
  return joined ? joined : undefined;
}

const HARM_CATEGORY_MAP: Record<string, string> = {
  HARM_CATEGORY_HARASSMENT: "harassment",
  HARM_CATEGORY_HATE_SPEECH: "hate_speech",
  HARM_CATEGORY_SEXUALLY_EXPLICIT: "sexually_explicit",
  HARM_CATEGORY_DANGEROUS_CONTENT: "dangerous_content",
  HARM_CATEGORY_CIVIC_INTEGRITY: "civic_integrity",
};

const HARM_THRESHOLD_MAP: Record<string, string> = {
  BLOCK_NONE: "block_none",
  BLOCK_ONLY_HIGH: "block_only_high",
  BLOCK_MEDIUM_AND_ABOVE: "block_medium_and_above",
  BLOCK_LOW_AND_ABOVE: "block_low_and_above",
  OFF: "off",
};

export type InteractionsTranslationResult =
  | { kind: "ok"; body: Uint8Array; json: Json; model: string }
  | { kind: "refuse"; refuse: RequestRefusal["refuse"] };

/**
 * Translates a buffered Code Assist or public `v1beta` generation request body into an Interactions API JSON payload.
 */
export function translateToInteractionsRequest(
  bodyBytes: Uint8Array,
  opts: { isCodeAssist: boolean; model?: string },
): InteractionsTranslationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes));
  } catch {
    return { kind: "refuse", refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
  }
  if (!isObj(parsed)) {
    return { kind: "refuse", refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
  }

  let rawModel = opts.model;
  let inner: Json;
  if (opts.isCodeAssist) {
    if (!rawModel && typeof parsed.model === "string") rawModel = parsed.model;
    if (!isObj(parsed.request)) {
      return { kind: "refuse", refuse: { status: 400, message: "the Code Assist request body is missing request", slug: "body_invalid" } };
    }
    inner = parsed.request;
  } else {
    if (!rawModel && typeof parsed.model === "string") rawModel = parsed.model;
    inner = parsed;
  }

  const stored = namesStoredResource(inner);
  if (stored) {
    const f = refusedFamilies().find((x) => x.family === stored.family);
    const reason = stored.slug === UNOWNED_FILE_SLUG
      ? "A file reference (fileData) points at a stored resource that no app owns. Send the data inline (inlineData) instead."
      : stored.slug === FILE_SCAN_LIMIT_SLUG
        ? "The request is nested too deeply to check for file references, so it is refused."
        : (f?.reason ?? "Stored resources are not supported.");
    return { kind: "refuse", refuse: { status: 403, message: reason, slug: stored.slug ?? f?.slug ?? "stored_resource", family: stored.family } };
  }

  const resolved = rawModel ? resolveUltraModel(rawModel) : undefined;
  if (!resolved) {
    return {
      kind: "refuse",
      refuse: {
        status: 400,
        message: `model "${rawModel ?? ""}" is not supported on Google AI Ultra`,
        slug: "unsupported_ultra_model",
      },
    };
  }

  // Tools translation + hosted tool rejection.
  const tools: Json[] = [];
  const rawTools = inner.tools;
  if (Array.isArray(rawTools)) {
    for (const tool of rawTools) {
      if (!isObj(tool)) continue;
      for (const key of Object.keys(tool)) {
        if (HOSTED_TOOL_KEYS.has(norm(key))) {
          return {
            kind: "refuse",
            refuse: {
              status: 400,
              message: `hosted tool "${key}" is not supported on Google AI Ultra`,
              slug: "unsupported_ultra_tool",
            },
          };
        }
      }
      const decls = getField(tool, "functionDeclarations", "function_declarations");
      if (Array.isArray(decls)) {
        for (const decl of decls) {
          if (!isObj(decl) || typeof decl.name !== "string" || !decl.name) continue;
          const parameters = getField(decl, "parameters", "parametersJsonSchema");
          tools.push({
            type: "function",
            name: decl.name,
            ...(typeof decl.description === "string" ? { description: decl.description } : {}),
            ...(isObj(parameters) ? { parameters: toJsonSchema(parameters) } : {}),
          });
        }
      }
    }
  }

  // Contents -> input[] steps.
  const input: Json[] = [];
  let syntheticCallCounter = 0;
  const pendingCallsByName = new Map<string, string[]>();
  const nextSyntheticId = (): string => `call_${++syntheticCallCounter}`;
  const rememberCall = (name: string, id: string): void => {
    const q = pendingCallsByName.get(name) ?? [];
    q.push(id);
    pendingCallsByName.set(name, q);
  };
  const takeCallId = (name: string, explicitId: unknown): string => {
    if (typeof explicitId === "string" && explicitId.trim()) {
      const q = pendingCallsByName.get(name);
      if (q) {
        const idx = q.indexOf(explicitId.trim());
        if (idx !== -1) q.splice(idx, 1);
      }
      return explicitId.trim();
    }
    const q = pendingCallsByName.get(name);
    if (q && q.length > 0) return q.shift() as string;
    return nextSyntheticId();
  };

  const contents = Array.isArray(inner.contents) ? inner.contents : [];
  for (const content of contents) {
    if (!isObj(content)) continue;
    const role = typeof content.role === "string" ? content.role.toLowerCase() : "user";
    const parts = Array.isArray(content.parts) ? content.parts : [];

    if (role === "model") {
      let modelContent: Json[] = [];
      let sawThoughtSig = false;
      const flushModel = (): void => {
        if (modelContent.length > 0) {
          input.push({ type: "model_output", content: modelContent });
          modelContent = [];
        }
      };

      for (const part of parts) {
        if (!isObj(part)) continue;
        const thoughtSigRaw = getField(part, "thoughtSignature", "thought_signature");
        const thoughtSig = typeof thoughtSigRaw === "string" && thoughtSigRaw ? thoughtSigRaw : undefined;
        const fnCall = getField(part, "functionCall", "function_call");

        if (part.thought === true) {
          flushModel();
          const step: Json = { type: "thought" };
          if (thoughtSig) {
            step.signature = thoughtSig;
            sawThoughtSig = true;
          }
          if (typeof part.text === "string" && part.text.length > 0) {
            step.summary = [{ type: "text", text: part.text }];
          }
          input.push(step);
          continue;
        }

        if (isObj(fnCall) && typeof fnCall.name === "string" && fnCall.name) {
          flushModel();
          const callId = typeof fnCall.id === "string" && fnCall.id.trim() ? fnCall.id.trim() : nextSyntheticId();
          rememberCall(fnCall.name, callId);
          const args = isObj(fnCall.args) ? fnCall.args : isObj(fnCall.arguments) ? fnCall.arguments : {};
          const sig = thoughtSig ?? (sawThoughtSig ? undefined : SKIP_THOUGHT_SIG);
          input.push({
            type: "function_call",
            id: callId,
            name: fnCall.name,
            arguments: args,
            ...(sig ? { signature: sig } : {}),
          });
          continue;
        }

        if (typeof part.text === "string") {
          modelContent.push({ type: "text", text: part.text });
        }
      }
      flushModel();
    } else {
      let userContent: Json[] = [];
      const flushUser = (): void => {
        if (userContent.length > 0) {
          input.push({ type: "user_input", content: userContent });
          userContent = [];
        }
      };

      for (const part of parts) {
        if (!isObj(part)) continue;
        const fnRes = getField(part, "functionResponse", "function_response");
        if (isObj(fnRes) && typeof fnRes.name === "string" && fnRes.name) {
          flushUser();
          const callId = takeCallId(fnRes.name, fnRes.id);
          const resp = fnRes.response;
          const isError = isObj(resp) && (resp.error !== undefined || resp.is_error === true || resp.isError === true);
          const result = typeof resp === "string" ? resp : JSON.stringify(resp ?? {});
          input.push({
            type: "function_result",
            call_id: callId,
            name: fnRes.name,
            result,
            is_error: isError,
          });
          continue;
        }

        const inlineData = getField(part, "inlineData", "inline_data");
        if (isObj(inlineData)) {
          const mimeRaw = getField(inlineData, "mimeType", "mime_type");
          const mime = typeof mimeRaw === "string" ? mimeRaw : "";
          const data = typeof inlineData.data === "string" ? inlineData.data : "";
          const kind = mediaKindForMime(mime);
          if (!kind) {
            return {
              kind: "refuse",
              refuse: {
                status: 400,
                message: `MIME type "${mime || "unknown"}" is not supported on Google AI Ultra`,
                slug: "unsupported_mime_type",
              },
            };
          }
          userContent.push({ type: kind, data, mime_type: mime });
          continue;
        }

        if (typeof part.text === "string") {
          userContent.push({ type: "text", text: part.text });
        }
      }
      flushUser();
    }
  }

  // System instruction.
  const systemInstruction = extractTextParts(getField(inner, "systemInstruction", "system_instruction"));

  // Generation config.
  const genCfg: Json = {};
  const rawGen = getField(inner, "generationConfig", "generation_config");
  let bodyThinkingLevel: string | undefined;
  let includeThoughts = true;
  if (isObj(rawGen)) {
    const maxOut = getField(rawGen, "maxOutputTokens", "max_output_tokens");
    if (typeof maxOut === "number" && Number.isFinite(maxOut)) genCfg.max_output_tokens = maxOut;
    if (typeof rawGen.temperature === "number" && Number.isFinite(rawGen.temperature)) genCfg.temperature = rawGen.temperature;
    const topP = getField(rawGen, "topP", "top_p");
    if (typeof topP === "number" && Number.isFinite(topP)) genCfg.top_p = topP;
    if (typeof rawGen.seed === "number" && Number.isFinite(rawGen.seed)) genCfg.seed = rawGen.seed;
    const stopSeqs = getField(rawGen, "stopSequences", "stop_sequences");
    if (Array.isArray(stopSeqs)) {
      const strs = stopSeqs.filter((s): s is string => typeof s === "string");
      if (strs.length > 0) genCfg.stop_sequences = strs;
    }
    const thinking = getField(rawGen, "thinkingConfig", "thinking_config");
    if (isObj(thinking)) {
      if (getField(thinking, "includeThoughts", "include_thoughts") === false) includeThoughts = false;
      const level = getField(thinking, "thinkingLevel", "thinking_level");
      // Google decides which level a model accepts (the model list names them), so any level word passes through.
      if (typeof level === "string" && /^[a-z][a-z0-9_-]{0,31}$/i.test(level.trim())) {
        bodyThinkingLevel = level.trim().toLowerCase();
      }
    }
  }
  const thinkingLevel = resolved.thinkingLevel ?? bodyThinkingLevel;
  if (thinkingLevel) genCfg.thinking_level = thinkingLevel;
  // Thought summaries are asked for on every request, whether or not the client names a level. Google returns empty thought
  // parts (signature only) otherwise, so OpenCode with no effort variant would show no reasoning. Only an explicit
  // `includeThoughts: false` turns them off.
  genCfg.thinking_summaries = includeThoughts ? "auto" : "none";

  // Tool config -> generation_config.tool_choice.
  const rawToolConfig = getField(inner, "toolConfig", "tool_config");
  if (isObj(rawToolConfig)) {
    const fcCfg = getField(rawToolConfig, "functionCallingConfig", "function_calling_config");
    if (isObj(fcCfg) && typeof fcCfg.mode === "string") {
      const mode = fcCfg.mode.toUpperCase();
      const allowed = getField(fcCfg, "allowedFunctionNames", "allowed_function_names");
      const allowedNames = Array.isArray(allowed) ? allowed.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
      if (mode === "NONE") genCfg.tool_choice = "none";
      else if (mode === "AUTO") genCfg.tool_choice = "auto";
      else if (mode === "ANY") {
        genCfg.tool_choice = allowedNames.length > 0 ? { allowed_tools: { mode: "any", tools: allowedNames } } : "any";
      }
    }
  }

  // Safety settings.
  const safetySettings: Json[] = [];
  const rawSafety = getField(inner, "safetySettings", "safety_settings");
  if (Array.isArray(rawSafety)) {
    for (const s of rawSafety) {
      if (!isObj(s) || typeof s.category !== "string" || typeof s.threshold !== "string") continue;
      const type = HARM_CATEGORY_MAP[s.category] ?? s.category.replace(/^HARM_CATEGORY_/, "").toLowerCase();
      const threshold = HARM_THRESHOLD_MAP[s.threshold] ?? s.threshold.toLowerCase();
      safetySettings.push({ type, threshold });
    }
  }

  const payload: Json = {
    model: resolved.model,
    input,
    stream: true,
    store: false,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(Object.keys(genCfg).length > 0 ? { generation_config: genCfg } : {}),
    ...(safetySettings.length > 0 ? { safety_settings: safetySettings } : {}),
  };

  return { kind: "ok", body: enc.encode(JSON.stringify(payload)), json: payload, model: resolved.model };
}

/* -------------------------- Response translation -------------------------- */

interface StepBuffer {
  type: "thought" | "model_output" | "function_call" | "other";
  id?: string;
  name?: string;
  argsText: string;
  argsObj?: Json;
  signature?: string;
  releases: Array<() => void>;
  bytes: number;
}

interface UsageTotals {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount: number;
  thoughtsTokenCount: number;
  hasOutput: boolean;
  hasThoughts: boolean;
  totalTokenCount?: number;
}

function addHopUsage(totals: UsageTotals, usage: unknown): void {
  if (!isObj(usage)) return;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const input = num(usage.total_input_tokens) ?? num(usage.raw_prompt_token);
  if (input !== undefined) totals.promptTokenCount = input;
  const cached = num(usage.total_cached_tokens);
  if (cached !== undefined) totals.cachedContentTokenCount = cached;
  const output = num(usage.total_output_tokens);
  if (output !== undefined) {
    totals.candidatesTokenCount += output;
    totals.hasOutput = true;
  }
  const thought = num(usage.total_thought_tokens);
  if (thought !== undefined) {
    totals.thoughtsTokenCount += thought;
    totals.hasThoughts = true;
  }
  const total = num(usage.total_tokens);
  if (total !== undefined) totals.totalTokenCount = total;
}

function buildUsageMetadata(totals: UsageTotals): Json | undefined {
  const meta: Json = {};
  if (totals.promptTokenCount !== undefined) meta.promptTokenCount = totals.promptTokenCount;
  if (totals.cachedContentTokenCount !== undefined) meta.cachedContentTokenCount = totals.cachedContentTokenCount;
  if (totals.hasOutput) meta.candidatesTokenCount = totals.candidatesTokenCount;
  if (totals.hasThoughts) meta.thoughtsTokenCount = totals.thoughtsTokenCount;
  if (totals.promptTokenCount !== undefined || totals.hasOutput || totals.hasThoughts) {
    meta.totalTokenCount = (totals.promptTokenCount ?? 0) + totals.candidatesTokenCount + totals.thoughtsTokenCount;
  } else if (totals.totalTokenCount !== undefined) {
    meta.totalTokenCount = totals.totalTokenCount;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function finishReasonForStatus(status: unknown): string {
  if (status === "incomplete") return "MAX_TOKENS";
  if (status === "failed" || status === "cancelled") return "OTHER";
  return "STOP";
}

class StreamLimitError extends Error {
  constructor(readonly kind: "budget" | "big" | "timeout") {
    super(
      kind === "budget"
        ? "AIS gateway: response body budget exhausted"
        : kind === "big"
          ? "AIS gateway: upstream answer too large"
          : "AIS gateway: upstream response stream timed out while idle",
    );
    this.name = "StreamLimitError";
  }
}

type ByteStreamReader = { read(): Promise<{ done: true; value?: Uint8Array } | { done: false; value: Uint8Array }> };

/** Reads the next chunk from `reader`, returning `{ kind: "timeout" }` when no chunk arrives within `idleTimeoutMs` (> 0). */
async function readWithIdleTimeout(
  reader: ByteStreamReader,
  idleTimeoutMs?: number,
): Promise<{ kind: "chunk"; result: { done: true; value?: Uint8Array } | { done: false; value: Uint8Array } } | { kind: "timeout" }> {
  if (!idleTimeoutMs || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    return { kind: "chunk", result: await reader.read() };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<{ kind: "chunk"; result: { done: true; value?: Uint8Array } | { done: false; value: Uint8Array } } | { kind: "timeout" }>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        fn();
      };
      timer = setTimeout(() => {
        done(() => resolve({ kind: "timeout" }));
      }, idleTimeoutMs);
      timer.unref?.();
      reader.read().then(
        (result) => done(() => resolve({ kind: "chunk", result })),
        (err: unknown) => done(() => reject(err)),
      );
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readCappedBytes(res: Response, cap: number, idleTimeoutMs?: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < cap) {
      const next = await readWithIdleTimeout(reader, idleTimeoutMs);
      if (next.kind === "timeout") break;
      const r = next.result;
      if (r.done) break;
      const take = r.value.subarray(0, cap - size);
      chunks.push(take);
      size += take.length;
    }
  } catch {
    // keep what was read
  } finally {
    await reader.cancel().catch(() => undefined);
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel.
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

interface ParseSseOptions {
  bodyBudget?: ResponseBodyBudget;
  maxLineBytes?: number;
  maxTotalBytes?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
}

async function* parseSseJsonFrames(body: ReadableStream<Uint8Array>, opts: ParseSseOptions = {}): AsyncGenerator<Json> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let bufBytes = 0;
  let totalRawBytes = 0;
  const lineReleases: Array<() => void> = [];
  const releaseLineBudget = (): void => {
    for (let i = lineReleases.length - 1; i >= 0; i -= 1) lineReleases[i]!();
    lineReleases.length = 0;
  };
  let completed = false;
  let cancelled = false;
  const cancelReader = async (): Promise<void> => {
    if (cancelled) return;
    cancelled = true;
    await reader.cancel().catch(() => undefined);
  };
  const onAbort = (): void => {
    void cancelReader();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      await cancelReader();
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released after cancel.
      }
      return;
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const parseLines = (lines: string[]): Json[] => {
    const out: Json[] = [];
    for (const raw of lines) {
      if (opts.maxLineBytes !== undefined && Buffer.byteLength(raw, "utf8") > opts.maxLineBytes) {
        throw new StreamLimitError("big");
      }
      if (!raw.startsWith("data:")) continue;
      const data = raw.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (isObj(parsed)) out.push(parsed);
      } catch {
        // Ignore malformed frame.
      }
    }
    return out;
  };
  try {
    for (;;) {
      const next = await readWithIdleTimeout(reader, opts.idleTimeoutMs);
      if (next.kind === "timeout") {
        await cancelReader();
        throw new StreamLimitError("timeout");
      }
      const r = next.result;
      if (r.done) break;
      const chunk = r.value;
      if (chunk.length === 0) continue;
      totalRawBytes += chunk.length;
      if (opts.maxTotalBytes !== undefined && totalRawBytes > opts.maxTotalBytes) {
        await cancelReader();
        throw new StreamLimitError("big");
      }
      const hasNewline = chunk.includes(10) || chunk.includes(13);
      if (!hasNewline && opts.maxLineBytes !== undefined && bufBytes + chunk.length > opts.maxLineBytes) {
        await cancelReader();
        throw new StreamLimitError("big");
      }
      let chunkRel: (() => void) | undefined;
      if (opts.bodyBudget) {
        chunkRel = opts.bodyBudget.tryReserve(chunk.length);
        if (!chunkRel) {
          await cancelReader();
          throw new StreamLimitError("budget");
        }
        lineReleases.push(chunkRel);
      }
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split(/\r\n|\n|\r/);
      buf = lines.pop() ?? "";
      bufBytes = Buffer.byteLength(buf, "utf8");
      if (opts.maxLineBytes !== undefined && bufBytes > opts.maxLineBytes) {
        await cancelReader();
        throw new StreamLimitError("big");
      }
      for (const frame of parseLines(lines)) yield frame;
      // Once at least one newline was seen, every earlier chunk's bytes have been consumed into `lines`.
      // Release previous chunk reservations; keep only `chunkRel` if an unterminated tail remains in `buf`.
      if (lines.length > 0 && lineReleases.length > 0) {
        if (buf.length === 0) {
          releaseLineBudget();
        } else if (chunkRel) {
          const keep = lineReleases.pop()!;
          releaseLineBudget();
          lineReleases.push(keep);
        }
      }
    }
    const tail = buf + decoder.decode();
    if (tail) {
      if (opts.maxLineBytes !== undefined && Buffer.byteLength(tail, "utf8") > opts.maxLineBytes) {
        throw new StreamLimitError("big");
      }
      for (const frame of parseLines([tail])) yield frame;
    }
    completed = true;
  } catch (err) {
    await cancelReader();
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    if (!completed) await cancelReader();
    releaseLineBudget();
    try {
      reader.releaseLock();
    } catch {
      // Reader may already be released after cancel.
    }
  }
}

/** What the gateway knows about one conversation turn when Google answers its generic 400: the last count Google measured and the model limits. */
export interface ContextOverflowFacts {
  /** The prompt token count Google measured on the last successful turn of the same conversation and model. */
  lastPromptTokens?: number;
  /** The model's input token limit (`inputTokenLimit` of the enumerated model list). */
  inputTokenLimit?: number;
  /** The model's output token limit (`outputTokenLimit` of the enumerated model list). */
  outputTokenLimit?: number;
}

/** The one generic text Google gives for a prompt over the model's input window. */
const GENERIC_INVALID_INPUT = "Invalid input received.";

/** True when `bytes` is exactly Google's generic input refusal: HTTP 400, `INVALID_ARGUMENT`, the text "Invalid input received.". */
export function isGenericInvalidInput(status: number, bytes: Uint8Array): boolean {
  if (status !== 400) return false;
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
    if (!isObj(body) || !isObj(body.error)) return false;
    return body.error.status === "INVALID_ARGUMENT" && typeof body.error.message === "string" && body.error.message.trim() === GENERIC_INVALID_INPUT;
  } catch {
    return false;
  }
}

/**
 * The context-overflow answer for Google's generic 400, or undefined when the facts do not prove an overflow. An overflow is proved
 * when the last count plus the model's output limit is over the model's input limit. The text matches the Gemini-style overflow
 * pattern of OpenCode (`input token count ... exceeds the maximum`), so OpenCode compacts the session. Google's own text stays in it.
 */
export function contextOverflowError(facts: ContextOverflowFacts | undefined): { error: Json } | undefined {
  const last = facts?.lastPromptTokens;
  const limit = facts?.inputTokenLimit;
  const out = facts?.outputTokenLimit;
  if (last === undefined || limit === undefined || out === undefined) return undefined;
  if (![last, limit, out].every((n) => Number.isSafeInteger(n) && n >= 0)) return undefined;
  if (last + out <= limit) return undefined;
  const message = `The input token count (${last}) plus the output reserve (${out}) exceeds the maximum number of tokens allowed (${limit}). Google said: ${GENERIC_INVALID_INPUT}`;
  return { error: { code: 400, message, status: "INVALID_ARGUMENT" } };
}

export interface InteractionsResponseContext {
  isCodeAssist: boolean;
  frame: PublicFrame;
  model?: string;
  /** Reads the overflow facts of this call's conversation. Called only when Google answered its generic 400. */
  contextOverflow?: () => Promise<ContextOverflowFacts | undefined>;
  retryContinuation?: (token: string) => Promise<Response>;
  tapWrite?: (chunk: Uint8Array) => void;
  /** Shared gateway body budget for buffered non-streamed responses. */
  bodyBudget?: ResponseBodyBudget;
  /** Per-chunk idle timeout in ms for buffered response reads (`0` disables). */
  streamIdleTimeoutMs?: number;
  /** Override for `MAX_JSON_ANSWER_BYTES` (tests). */
  maxJsonAnswerBytes?: number;
  /** Override for `MAX_SSE_EVENT_BYTES` (tests). */
  maxSseEventBytes?: number;
}

function budgetExhaustedResponse(): Response {
  return new Response(JSON.stringify(googleError(503, "AIS gateway: response body budget exhausted")), {
    status: 503,
    headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "body_budget_exhausted" },
  });
}

function answerTooLargeResponse(): Response {
  return new Response(JSON.stringify(googleError(502, "AIS gateway: upstream answer too large")), {
    status: 502,
    headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "upstream_failure" },
  });
}

function idleTimeoutResponse(): Response {
  return new Response(JSON.stringify(googleError(504, "AIS gateway: upstream response stream timed out while idle")), {
    status: 504,
    headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "stream_idle_timeout" },
  });
}

function limitFailureResponse(kind: "budget" | "big" | "timeout"): Response {
  if (kind === "budget") return budgetExhaustedResponse();
  if (kind === "big") return answerTooLargeResponse();
  return idleTimeoutResponse();
}

/**
 * Translates an Interactions API response into a Code Assist `{ response }` or public `v1beta`
 * `GenerateContentResponse` in the framing requested (`sse`, `array`, or `json`), handling up to
 * 3 `requires_continuation` hops transparently.
 */
export async function translateInteractionsResponse(res: Response, ctx: InteractionsResponseContext): Promise<Response> {
  if (res.status >= 400) {
    const bytes = await readCappedBytes(res, MAX_UPSTREAM_ERROR_BYTES, ctx.streamIdleTimeoutMs);
    const headers = new Headers(res.headers);
    headers.set("content-type", "application/json");
    headers.delete("content-length");
    headers.delete("content-encoding");
    if (isGeminiSuspension(res.status, bytes)) headers.set(GATEWAY_ERROR_HEADER, "upstream_suspended");
    if (ctx.contextOverflow && isGenericInvalidInput(res.status, bytes)) {
      const overflow = contextOverflowError(await ctx.contextOverflow().catch(() => undefined));
      if (overflow) return new Response(JSON.stringify(overflow), { status: 400, statusText: res.statusText, headers });
    }
    if (!ctx.isCodeAssist) {
      return new Response(JSON.stringify(cleanPublicError(res.status, bytes)), { status: res.status, statusText: res.statusText, headers });
    }
    return new Response(bytes, { status: res.status, statusText: res.statusText, headers });
  }

  const wrap = (chunk: Json): Json => (ctx.isCodeAssist ? { response: chunk } : chunk);
  const maxJsonBytes = ctx.maxJsonAnswerBytes ?? MAX_JSON_ANSWER_BYTES;
  const maxLineBytes = ctx.maxSseEventBytes ?? MAX_SSE_EVENT_BYTES;

  // Build an SSE stream of translated GenerateContentResponse chunks (wrapped when Code Assist).
  const totals: UsageTotals = { candidatesTokenCount: 0, thoughtsTokenCount: 0, hasOutput: false, hasThoughts: false };
  const bufferedParts: Json[] = [];
  let finalFinishReason = "STOP";
  let finalUsage: Json | undefined;
  let errorPayload: Json | undefined;

  async function processStream(
    initial: Response,
    emit: (chunk: Json) => void,
    opts: {
      collectParts?: boolean;
      bodyBudget?: ResponseBodyBudget;
      maxLineBytes?: number;
      maxBufferedBytes?: number;
      maxTotalBytes?: number;
      idleTimeoutMs?: number;
      partReleases?: Array<() => void>;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    let currentRes: Response | undefined = initial;
    let hops = 0;
    let bufferedBytes = 0;
    const partReleases = opts.partReleases ?? [];
    const reserveForStep = (step: StepBuffer, bytes: number): void => {
      if (bytes <= 0) return;
      bufferedBytes += bytes;
      if (opts.maxBufferedBytes !== undefined && bufferedBytes > opts.maxBufferedBytes) {
        throw new StreamLimitError("big");
      }
      if (opts.bodyBudget) {
        const rel = opts.bodyBudget.tryReserve(bytes);
        if (!rel) throw new StreamLimitError("budget");
        step.releases.push(rel);
      }
      step.bytes += bytes;
    };
    const releaseStep = (step: StepBuffer): void => {
      for (let i = step.releases.length - 1; i >= 0; i -= 1) step.releases[i]!();
      step.releases.length = 0;
      bufferedBytes = Math.max(0, bufferedBytes - step.bytes);
      step.bytes = 0;
    };
    const pushPart = (part: Json): void => {
      if (!opts.collectParts) return;
      const size = Buffer.byteLength(JSON.stringify(part), "utf8");
      bufferedBytes += size;
      if (opts.maxBufferedBytes !== undefined && bufferedBytes > opts.maxBufferedBytes) {
        throw new StreamLimitError("big");
      }
      if (opts.bodyBudget) {
        const rel = opts.bodyBudget.tryReserve(size);
        if (!rel) throw new StreamLimitError("budget");
        partReleases.push(rel);
      }
      bufferedParts.push(part);
    };

    while (currentRes && currentRes.body) {
      const steps = new Map<number, StepBuffer>();
      let continuationToken: string | undefined;
      let completedStatus: string | undefined;
      let hopMadeProgress = false;
      const parseOpts: ParseSseOptions = {
        ...(opts.bodyBudget ? { bodyBudget: opts.bodyBudget } : {}),
        ...(opts.maxLineBytes !== undefined ? { maxLineBytes: opts.maxLineBytes } : {}),
        ...(opts.maxTotalBytes !== undefined ? { maxTotalBytes: opts.maxTotalBytes } : {}),
        ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      };
      const gen = parseSseJsonFrames(currentRes.body, parseOpts);
      try {
        for await (const frame of gen) {
          const eventType = typeof frame.event_type === "string" ? frame.event_type : "";

          if (eventType === "step.start") {
            const idx = typeof frame.index === "number" ? frame.index : 0;
            const prev = steps.get(idx);
            if (prev) releaseStep(prev);
            const step = isObj(frame.step) ? frame.step : {};
            const rawType = typeof step.type === "string" ? step.type : "other";
            const initialArgsText = typeof step.arguments === "string" ? step.arguments : "";
            const buf: StepBuffer = {
              type: rawType === "thought" || rawType === "model_output" || rawType === "function_call" ? rawType : "other",
              ...(typeof step.id === "string" ? { id: step.id } : {}),
              ...(typeof step.name === "string" ? { name: step.name } : {}),
              argsText: initialArgsText,
              ...(isObj(step.arguments) ? { argsObj: step.arguments } : {}),
              ...(typeof step.signature === "string" ? { signature: step.signature } : {}),
              releases: [],
              bytes: 0,
            };
            steps.set(idx, buf);
            if (initialArgsText) {
              reserveForStep(buf, Buffer.byteLength(initialArgsText, "utf8"));
            } else if (buf.argsObj) {
              reserveForStep(buf, Buffer.byteLength(JSON.stringify(buf.argsObj), "utf8"));
            }
            if (buf.signature) {
              reserveForStep(buf, Buffer.byteLength(buf.signature, "utf8"));
            }

            if (buf.type === "thought" && Array.isArray(step.summary)) {
              for (const item of step.summary) {
                if (isObj(item) && typeof item.text === "string" && item.text.length > 0) {
                  hopMadeProgress = true;
                  const part: Json = { thought: true, text: item.text, ...(buf.signature ? { thoughtSignature: buf.signature } : {}) };
                  pushPart(part);
                  emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
                }
              }
            } else if (buf.type === "model_output" && Array.isArray(step.content)) {
              for (const item of step.content) {
                if (isObj(item) && typeof item.text === "string" && item.text.length > 0) {
                  hopMadeProgress = true;
                  const part: Json = { text: item.text };
                  pushPart(part);
                  emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
                }
              }
            }
            continue;
          }

          if (eventType === "step.delta") {
            const idx = typeof frame.index === "number" ? frame.index : 0;
            const delta = isObj(frame.delta) ? frame.delta : {};
            const deltaType = typeof delta.type === "string" ? delta.type : "";
            const buf = steps.get(idx);

            if (deltaType === "text" && typeof delta.text === "string" && delta.text.length > 0) {
              hopMadeProgress = true;
              const part: Json = { text: delta.text };
              pushPart(part);
              emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
            } else if (deltaType === "thought_summary") {
              const text = typeof delta.text === "string"
                ? delta.text
                : isObj(delta.content) && typeof delta.content.text === "string"
                  ? delta.content.text
                  : undefined;
              if (text && text.length > 0) {
                hopMadeProgress = true;
                const part: Json = { thought: true, text };
                pushPart(part);
                emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
              }
            } else if (deltaType === "thought_signature" && typeof delta.signature === "string" && delta.signature.length > 0) {
              if (buf) {
                reserveForStep(buf, Buffer.byteLength(delta.signature, "utf8"));
                buf.signature = delta.signature;
              }
              if (!buf || buf.type === "thought") {
                hopMadeProgress = true;
                const part: Json = { thought: true, text: "", thoughtSignature: delta.signature };
                pushPart(part);
                emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
              }
            } else if (deltaType === "arguments_delta") {
              const frag = typeof delta.arguments === "string"
                ? delta.arguments
                : typeof delta.delta === "string"
                  ? delta.delta
                  : typeof delta.text === "string"
                    ? delta.text
                    : "";
              if (buf && frag) {
                reserveForStep(buf, Buffer.byteLength(frag, "utf8"));
                buf.argsText += frag;
                hopMadeProgress = true;
              }
            }
            continue;
          }

          if (eventType === "step.stop") {
            const idx = typeof frame.index === "number" ? frame.index : 0;
            const buf = steps.get(idx);
            if (buf) {
              try {
                if (buf.type === "function_call" && buf.name) {
                  hopMadeProgress = true;
                  let args: Json = buf.argsObj ?? {};
                  if (buf.argsText.trim()) {
                    try {
                      const parsedArgs: unknown = JSON.parse(buf.argsText);
                      if (isObj(parsedArgs)) args = parsedArgs;
                    } catch {
                      // Keep empty or initial args if JSON is incomplete.
                    }
                  }
                  const fc: Json = { ...(buf.id ? { id: buf.id } : {}), name: buf.name, args };
                  const part: Json = { functionCall: fc, ...(buf.signature ? { thoughtSignature: buf.signature } : {}) };
                  // Free the raw argument buffer before reserving the parsed part so peak budget does not double-count.
                  buf.argsText = "";
                  buf.argsObj = undefined;
                  releaseStep(buf);
                  pushPart(part);
                  emit({ candidates: [{ content: { role: "model", parts: [part] }, index: 0 }] });
                }
              } finally {
                releaseStep(buf);
                steps.delete(idx);
              }
            }
            continue;
          }

          if (eventType === "interaction.status_update") {
            if (frame.usage) addHopUsage(totals, frame.usage);
            if (frame.status === "requires_continuation" && typeof frame.continuation_token === "string" && frame.continuation_token) {
              continuationToken = frame.continuation_token;
            }
            continue;
          }

          if (eventType === "interaction.completed") {
            const interaction = isObj(frame.interaction) ? frame.interaction : frame;
            if (interaction.usage) addHopUsage(totals, interaction.usage);
            completedStatus = typeof interaction.status === "string" ? interaction.status : "completed";
            if (completedStatus === "requires_continuation" && typeof interaction.continuation_token === "string" && interaction.continuation_token) {
              continuationToken = interaction.continuation_token;
            }
            continue;
          }

          if (eventType === "error") {
            const err = isObj(frame.error) ? frame.error : {};
            const msg = typeof err.message === "string" && err.message ? err.message : "Google AI Ultra interaction error";
            const code = typeof err.code === "number" ? err.code : 500;
            errorPayload = googleError(code, msg);
            emit(errorPayload);
            return;
          }
        }
      } finally {
        for (const step of steps.values()) releaseStep(step);
        steps.clear();
        await gen.return(undefined).catch(() => undefined);
      }

      if (opts.signal?.aborted) return;

      if (continuationToken && ctx.retryContinuation && hops < MAX_CONTINUATION_HOPS) {
        hops += 1;
        const nextRes = await ctx.retryContinuation(continuationToken);
        if (!nextRes.ok) {
          errorPayload = googleError(nextRes.status, `Google AI Ultra continuation failed (HTTP ${nextRes.status})`);
          emit(errorPayload);
          return;
        }
        currentRes = nextRes;
        if (!hopMadeProgress && hops >= MAX_CONTINUATION_HOPS) break;
        continue;
      }

      finalFinishReason = finishReasonForStatus(completedStatus);
      finalUsage = buildUsageMetadata(totals);
      const finalChunk: Json = {
        candidates: [{ content: { role: "model", parts: [] }, finishReason: finalFinishReason, index: 0 }],
        ...(finalUsage ? { usageMetadata: finalUsage } : {}),
        ...(ctx.model ? { modelVersion: ctx.model } : {}),
      };
      emit(finalChunk);
      return;
    }
  }

  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");

  if (ctx.frame === "json") {
    const budget = ctx.bodyBudget;
    const partReleases: Array<() => void> = [];
    const releaseParts = (): void => {
      for (let i = partReleases.length - 1; i >= 0; i -= 1) partReleases[i]!();
      partReleases.length = 0;
    };
    let releaseSerialised: (() => void) | undefined;
    const writeUsageDigest = (text?: string): void => {
      if (!ctx.tapWrite) return;
      if (text !== undefined) {
        const digest = usageDigest(text);
        if (digest) {
          ctx.tapWrite(enc.encode(digest));
          return;
        }
      }
      const usageMetadata = finalUsage ?? buildUsageMetadata(totals);
      const calls = bufferedParts.filter((p) => isObj(p.functionCall) && typeof (p.functionCall as Json).name === "string").map((p) => ({ functionCall: { name: (p.functionCall as Json).name } }));
      if (!usageMetadata && calls.length === 0) return;
      const digestObj: Json = {
        ...(usageMetadata ? { usageMetadata } : {}),
        ...(ctx.model ? { modelVersion: ctx.model } : {}),
        candidates: [{ finishReason: finalFinishReason, content: { parts: calls } }],
      };
      ctx.tapWrite(enc.encode(JSON.stringify(digestObj)));
    };
    try {
      try {
        await processStream(res, () => undefined, {
          collectParts: true,
          ...(budget ? { bodyBudget: budget } : {}),
          maxLineBytes,
          maxBufferedBytes: maxJsonBytes,
          maxTotalBytes: maxJsonBytes,
          ...(ctx.streamIdleTimeoutMs !== undefined ? { idleTimeoutMs: ctx.streamIdleTimeoutMs } : {}),
          partReleases,
        });
      } catch (err) {
        if (err instanceof StreamLimitError) {
          // Record any usage metadata already received from upstream before returning 502/503/504.
          writeUsageDigest();
          return limitFailureResponse(err.kind);
        }
        throw err;
      }
      headers.set("content-type", "application/json; charset=UTF-8");
      if (errorPayload) {
        return new Response(JSON.stringify(errorPayload), { status: 502, headers });
      }
      const merged: Json = {
        candidates: [{ content: { role: "model", parts: bufferedParts }, finishReason: finalFinishReason, index: 0 }],
        ...(finalUsage ? { usageMetadata: finalUsage } : {}),
        ...(ctx.model ? { modelVersion: ctx.model } : {}),
      };
      const text = JSON.stringify(wrap(merged));
      // Record usage digest before checking the final size/budget cap so spent tokens are never dropped after Google finished.
      writeUsageDigest(text);
      const textBytes = Buffer.byteLength(text, "utf8");
      if (textBytes > maxJsonBytes) return answerTooLargeResponse();
      if (budget) {
        releaseSerialised = budget.tryReserve(textBytes);
        if (!releaseSerialised) return budgetExhaustedResponse();
      }
      return new Response(text, { status: res.status, statusText: res.statusText, headers });
    } finally {
      releaseSerialised?.();
      releaseParts();
    }
  }

  const streamAbort = new AbortController();
  const sseStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // Streamed (`sse`/`array`) responses do NOT use `bodyBudget`, total-stream `maxTotalBytes`, or an inner `idleTimeoutMs`:
        // - `bodyBudget` only accounts for buffered non-streamed JSON answers; applying it here would kill live streams when
        //   another request fills the budget.
        // - `app.ts`'s response pump already enforces the stream idle timeout and records `stream_idle_timeout` + `streamTimeout`.
        // Keep only the per-line `maxLineBytes` and per-step `maxBufferedBytes` (`argsText`/signature) safety caps.
        await processStream(res, (chunk) => {
          if (streamAbort.signal.aborted) return;
          const line = enc.encode(`data: ${JSON.stringify(wrap(chunk))}\n\n`);
          controller.enqueue(line);
        }, {
          maxLineBytes,
          maxBufferedBytes: maxJsonBytes,
          signal: streamAbort.signal,
        });
        if (!streamAbort.signal.aborted) controller.close();
      } catch (err) {
        if (!streamAbort.signal.aborted) controller.error(err);
      }
    },
    cancel() {
      streamAbort.abort();
    },
  });

  if (ctx.frame === "array") {
    headers.set("content-type", "application/json; charset=UTF-8");
    const tapped = ctx.tapWrite
      ? sseStream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            ctx.tapWrite!(chunk);
            controller.enqueue(chunk);
          },
        }))
      : sseStream;
    return new Response(sseToJsonArray(tapped), { status: res.status, statusText: res.statusText, headers });
  }

  headers.set("content-type", "text/event-stream; charset=UTF-8");
  return new Response(sseStream, { status: res.status, statusText: res.statusText, headers });
}

// --- Native Interactions API (OpenCode, Gemini 4 models) ------------------------------------------------------------------------

/**
 * The native body with `generation_config.thinking_summaries: "auto"` added when the client names no value. OpenCode sends no
 * thinking setting until the user picks an effort variant, and Google then returns thought parts with empty text. A value the
 * client set (`"none"` too) stays. Any other member of the body passes unchanged. A body that is not one JSON object passes as is.
 */
export function withThoughtSummaries(body: Uint8Array): Uint8Array {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    if (!isObj(parsed)) return body;
    const gen = parsed.generation_config;
    if (gen !== undefined && !isObj(gen)) return body;
    if (isObj(gen) && gen.thinking_summaries !== undefined) return body;
    return new TextEncoder().encode(JSON.stringify({ ...parsed, generation_config: { ...(isObj(gen) ? gen : {}), thinking_summaries: "auto" } }));
  } catch {
    return body;
  }
}

/** The check of a native `POST /interactions` body: one JSON object. The bytes themselves go upstream unchanged. */
export function checkNativeInteractionsBody(body: Uint8Array | undefined): RequestRefusal | undefined {
  if (!body || body.length === 0) return { refuse: { status: 400, message: "the request body is empty", slug: "body_empty" } };
  try {
    return isObj(JSON.parse(new TextDecoder().decode(body))) ? undefined : { refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
  } catch {
    return { refuse: { status: 400, message: "the request body is not one JSON object", slug: "body_invalid" } };
  }
}

/** Reads what the usage tap needs from a native Interactions answer: the last usage object and the names of the function calls. */
class NativeInteractionsReader {
  usage: unknown;
  readonly calls: string[] = [];
  private buf = "";
  private readonly decoder = new TextDecoder();
  private whole: Uint8Array[] = [];
  private wholeSize = 0;
  private overflow = false;
  private completed = false;

  constructor(private readonly sse: boolean) {}

  push(chunk: Uint8Array): void {
    if (this.sse) {
      this.buf += this.decoder.decode(chunk, { stream: true });
      const lines = this.buf.split(/\r\n|\n|\r/);
      this.buf = lines.pop() ?? "";
      for (const line of lines) this.line(line);
      return;
    }
    if (this.overflow) return;
    this.wholeSize += chunk.length;
    if (this.wholeSize > MAX_JSON_ANSWER_BYTES) {
      this.overflow = true;
      this.whole = [];
      return;
    }
    this.whole.push(chunk);
  }

  end(): void {
    if (this.sse) {
      this.line(this.buf + this.decoder.decode());
      this.buf = "";
      return;
    }
    if (this.overflow) return;
    let bytes: Uint8Array;
    if (this.whole.length === 1) {
      bytes = this.whole[0]!;
      this.whole = [];
    } else {
      bytes = new Uint8Array(this.wholeSize);
      let at = 0;
      for (const c of this.whole) {
        bytes.set(c, at);
        at += c.length;
      }
      this.whole = [];
    }
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (isObj(parsed)) {
        this.completed = true;
        this.interaction(parsed);
      }
    } catch {
      // Not JSON: nothing to count.
    }
  }

  private interaction(i: Json): void {
    if (i.usage !== undefined) this.usage = i.usage;
    if (Array.isArray(i.steps)) {
      for (const s of i.steps) if (isObj(s) && s.type === "function_call" && typeof s.name === "string") this.calls.push(s.name);
    }
  }

  private line(raw: string): void {
    if (!raw.startsWith("data:")) return;
    const data = raw.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let frame: unknown;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObj(frame)) return;
    if (frame.event_type === "step.start" && isObj(frame.step) && frame.step.type === "function_call" && typeof frame.step.name === "string") this.calls.push(frame.step.name);
    // The usage of an Interactions answer is cumulative: the last one seen is the total of the call.
    if (frame.event_type === "interaction.status_update" && frame.usage !== undefined) this.usage = frame.usage;
    if (frame.event_type === "interaction.completed") {
      this.completed = true;
      this.interaction(isObj(frame.interaction) ? frame.interaction : frame);
    }
  }

  /** The digest line for the usage tap: the same `usageMetadata` shape the translated path writes. Undefined when nothing was read. */
  digest(model: string | undefined): string | undefined {
    const totals: UsageTotals = { candidatesTokenCount: 0, thoughtsTokenCount: 0, hasOutput: false, hasThoughts: false };
    addHopUsage(totals, this.usage);
    const usageMetadata = buildUsageMetadata(totals);
    if (!usageMetadata && this.calls.length === 0) return undefined;
    const digest: Json = {
      ...(usageMetadata ? { usageMetadata } : {}),
      ...(model ? { modelVersion: model } : {}),
      candidates: [{ ...(this.completed ? { finishReason: "STOP" } : {}), content: { parts: this.calls.map((name) => ({ functionCall: { name } })) } }],
    };
    return `data: ${JSON.stringify(digest)}\n\n`;
  }
}

/**
 * The answer of a native `POST /interactions` call. An error goes through the same clean-up as every other Ultra error. A streamed (SSE)
 * success passes to the client byte for byte without buffering, while a read-only copy feeds the usage tap one digest line when the
 * answer ends. A non-streamed JSON success is read incrementally inside `bodyBudget` (when provided) with `streamIdleTimeoutMs`
 * enforcement so a large or stalled response cannot grow unbounded or pin shared RAM; budget exhaustion cancels the upstream stream,
 * releases all reserved bytes, and returns 503 `body_budget_exhausted`.
 */
export async function passInteractionsResponse(
  res: Response,
  ctx: { model?: string; tapWrite?: (chunk: Uint8Array) => void; contextOverflow?: () => Promise<ContextOverflowFacts | undefined>; bodyBudget?: ResponseBodyBudget; streamIdleTimeoutMs?: number },
): Promise<Response> {
  if (res.status >= 400 || !res.body) {
    return translateInteractionsResponse(res, {
      isCodeAssist: false,
      frame: "json",
      ...(ctx.contextOverflow ? { contextOverflow: ctx.contextOverflow } : {}),
      ...(ctx.bodyBudget ? { bodyBudget: ctx.bodyBudget } : {}),
      ...(ctx.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: ctx.streamIdleTimeoutMs } : {}),
    });
  }
  const sse = (res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
  if (!sse && ctx.bodyBudget) {
    const budget = ctx.bodyBudget;
    const rawLen = res.headers.get("content-length");
    const declared = rawLen !== null && rawLen.trim() !== "" ? Number(rawLen) : Number.NaN;
    if (Number.isFinite(declared) && declared > MAX_JSON_ANSWER_BYTES) {
      await res.body.cancel().catch(() => undefined);
      return answerTooLargeResponse();
    }
    if (Number.isFinite(declared) && declared > budget.limit) {
      await res.body.cancel().catch(() => undefined);
      return budgetExhaustedResponse();
    }
    const streamReader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    const chunkReleases: Array<() => void> = [];
    let totalBytes = 0;
    const releaseChunks = (): void => {
      for (let i = chunkReleases.length - 1; i >= 0; i -= 1) chunkReleases[i]!();
      chunkReleases.length = 0;
      chunks.length = 0;
    };
    let copyRelease: (() => void) | undefined;
    try {
      for (;;) {
        const next = await readWithIdleTimeout(streamReader, ctx.streamIdleTimeoutMs);
        if (next.kind === "timeout") {
          await streamReader.cancel().catch(() => undefined);
          return idleTimeoutResponse();
        }
        const r = next.result;
        if (r.done) break;
        const chunk = r.value;
        if (chunk.length === 0) continue;
        totalBytes += chunk.length;
        if (totalBytes > MAX_JSON_ANSWER_BYTES) {
          await streamReader.cancel().catch(() => undefined);
          return answerTooLargeResponse();
        }
        const rel = budget.tryReserve(chunk.length);
        if (!rel) {
          await streamReader.cancel().catch(() => undefined);
          return budgetExhaustedResponse();
        }
        chunkReleases.push(rel);
        chunks.push(chunk);
      }
      let bytes: Uint8Array;
      let copyBudgetFailed = false;
      if (chunks.length === 0) {
        bytes = new Uint8Array(0);
      } else if (chunks.length === 1) {
        bytes = chunks[0]!;
        chunks.length = 0;
      } else {
        if (totalBytes > 0) {
          copyRelease = budget.tryReserve(totalBytes);
          if (!copyRelease) copyBudgetFailed = true;
        }
        if (copyBudgetFailed) {
          // Upstream already finished delivering all chunks: parse usage digest from the buffered chunks before returning 503
          // so spent token counts are never dropped from the ledger.
          if (ctx.tapWrite) {
            const parseReader = new NativeInteractionsReader(false);
            for (const c of chunks) parseReader.push(c);
            parseReader.end();
            const line = parseReader.digest(ctx.model);
            if (line) ctx.tapWrite(enc.encode(line));
          }
          return budgetExhaustedResponse();
        }
        bytes = new Uint8Array(totalBytes);
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.length;
        }
        releaseChunks();
      }
      const parseReader = new NativeInteractionsReader(false);
      parseReader.push(bytes);
      parseReader.end();
      const line = parseReader.digest(ctx.model);
      if (line && ctx.tapWrite) ctx.tapWrite(enc.encode(line));
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(bytes, { status: res.status, statusText: res.statusText, headers });
    } catch {
      await streamReader.cancel().catch(() => undefined);
      return new Response(JSON.stringify(googleError(502, "AIS gateway: the Gemini upstream answer broke while it was read")), {
        status: 502,
        headers: { "content-type": "application/json", [GATEWAY_ERROR_HEADER]: "upstream_failure" },
      });
    } finally {
      copyRelease?.();
      releaseChunks();
      try {
        streamReader.releaseLock();
      } catch {
        // Reader may already be released after cancel.
      }
    }
  }
  const reader = new NativeInteractionsReader(sse);
  let written = false;
  const finish = (): void => {
    if (written) return;
    written = true;
    reader.end();
    const line = reader.digest(ctx.model);
    if (line && ctx.tapWrite) ctx.tapWrite(enc.encode(line));
  };
  const body = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        try {
          reader.push(chunk);
        } catch {
          // Reading is best effort: it never changes the answer.
        }
        controller.enqueue(chunk);
      },
      flush: finish,
      cancel: finish,
    } as Transformer<Uint8Array, Uint8Array>),
  );
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}
