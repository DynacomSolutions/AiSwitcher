import { BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";

/**
 * Cluster-internal local LLM (`llama.cpp` OpenAI-compatible server):
 * - Upstream base URL comes from `AIS_LOCAL_LLM_URL` (trailing slashes stripped). When unset or empty, the provider is
 *   inactive (empty registry, no automatic gateway apps).
 * - OpenAI-compatible (`POST /chat/completions`, `POST /responses`, `GET /models`).
 * - Protected by cluster NetworkPolicy with no external API key: `authHeaders` returns `{}` and `refreshable` is false.
 * - Synthetic active identity `"cluster"` is active whenever `AIS_LOCAL_LLM_URL` is non-empty.
 */
export const LOCALLLM_PROVIDER = "localllm" as const;
export const LOCALLLM_CLUSTER_IDENTITY = "cluster" as const;

export interface LocalLlmModel {
  readonly id: string;
  readonly name: string;
  readonly contextLimit?: number;
  readonly outputLimit?: number;
  readonly multimodal?: boolean;
}

export const DEFAULT_LOCALLLM_MODELS: readonly LocalLlmModel[] = [
  { id: "qwen3.5-9b-abliterated", name: "Qwen 3.5 9B Abliterated", contextLimit: 49152, outputLimit: 8192, multimodal: true },
  { id: "qwen3-14b-abliterated", name: "Qwen 3 14B Abliterated", contextLimit: 24576, outputLimit: 8192, multimodal: false },
  { id: "qwen4-35b-a3b-uncensored", name: "Qwen 4 35B-A3B Uncensored", contextLimit: 65536, outputLimit: 8192, multimodal: true },
  { id: "qwen4-35b-a3b-abliterated", name: "Qwen 4 35B-A3B Abliterated", contextLimit: 65536, outputLimit: 8192, multimodal: true },
];

export const DEFAULT_LOCALLLM_MODEL = DEFAULT_LOCALLLM_MODELS[0]!.id;

export const DEFAULT_LOCAL_LLM_CONTEXT_LIMIT = 49152;
export const DEFAULT_LOCAL_LLM_OUTPUT_LIMIT = 8192;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Context window limit from `AIS_LOCAL_LLM_CTX_SIZE` (positive integer), falling back to `DEFAULT_LOCAL_LLM_CONTEXT_LIMIT`. */
export function localLlmContextLimit(env: Record<string, string | undefined> = process.env): number {
  return parsePositiveInt(env.AIS_LOCAL_LLM_CTX_SIZE, DEFAULT_LOCAL_LLM_CONTEXT_LIMIT);
}

/** Max output token limit from `AIS_LOCAL_LLM_OUTPUT_LIMIT` (positive integer), falling back to `DEFAULT_LOCAL_LLM_OUTPUT_LIMIT`. */
export function localLlmOutputLimit(env: Record<string, string | undefined> = process.env): number {
  return parsePositiveInt(env.AIS_LOCAL_LLM_OUTPUT_LIMIT, DEFAULT_LOCAL_LLM_OUTPUT_LIMIT);
}

/** Trimmed upstream base URL from `AIS_LOCAL_LLM_URL`, or empty string when unset. */
export function localLlmBase(env: Record<string, string | undefined> = process.env): string {
  return (env.AIS_LOCAL_LLM_URL ?? "").trim().replace(/\/+$/, "");
}

/** True when `AIS_LOCAL_LLM_URL` is configured with a non-empty base URL. */
export function localLlmEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return localLlmBase(env).length > 0;
}

/**
 * Configured model list from `AIS_LOCAL_LLM_MODELS` (comma-separated `id` or `id=Label`),
 * falling back to `DEFAULT_LOCALLLM_MODELS` when unset or empty.
 */
export function localLlmModels(env: Record<string, string | undefined> = process.env): readonly LocalLlmModel[] {
  const raw = (env.AIS_LOCAL_LLM_MODELS ?? "").trim();
  if (!raw) return DEFAULT_LOCALLLM_MODELS;
  const parsed: LocalLlmModel[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const id = (eq === -1 ? trimmed : trimmed.slice(0, eq)).trim();
    const label = (eq === -1 ? id : trimmed.slice(eq + 1)).trim() || id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    parsed.push({ id, name: label });
  }
  return parsed.length > 0 ? parsed : DEFAULT_LOCALLLM_MODELS;
}

export const localllmAdapter: ProviderAdapter = {
  provider: LOCALLLM_PROVIDER,
  upstreamBase: () => localLlmBase(),
  authHeaders: () => ({}),
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: false,
  usageStyle: (_style, rest) => (rest !== undefined && /\/responses(\/|$)/.test(rest) ? "openai-responses" : "openai-chat"),
};
