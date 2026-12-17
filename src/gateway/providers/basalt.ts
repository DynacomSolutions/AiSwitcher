import { BASE_STRIP_HEADERS, type ProviderAdapter } from "./shared.ts";
import type { LocalLlmModel } from "./localllm.ts";

/**
 * Cluster-internal Basalt LLM server (OpenAI-compatible, RTX 5080 on `local-llm-hq`):
 * - Upstream base URL comes from `AIS_BASALT_UPSTREAM`, defaulting to
 *   `http://local-llm-basalt.local-llm.svc.cluster.local:8080` (normalised with `/v1`).
 *   Explicitly setting `AIS_BASALT_UPSTREAM=""` disables the provider.
 * - OpenAI-compatible (`POST /chat/completions`, `POST /responses`, `GET /models`).
 * - Protected by cluster NetworkPolicy with no external API key: `authHeaders` returns `{}` and `refreshable` is false.
 * - Synthetic active identity `"cluster"` is active whenever `basaltBase()` is non-empty.
 */
export const BASALT_PROVIDER = "basalt" as const;
export const BASALT_CLUSTER_IDENTITY = "cluster" as const;
export const DEFAULT_BASALT_UPSTREAM = "http://local-llm-basalt.local-llm.svc.cluster.local:8080";
export const DEFAULT_PERSONAPLEX_UPSTREAM = "http://personaplex.local-llm.svc.cluster.local:8998";

export type BasaltModel = LocalLlmModel;

export const DEFAULT_BASALT_MODELS: readonly BasaltModel[] = [
  { id: "qwen4-35b-a3b-uncensored", name: "Uncensored Qwen4 35B", contextLimit: 65536, outputLimit: 8192, multimodal: true },
  { id: "qwen4-35b-a3b-abliterated", name: "Abliterated Qwen4 35B", contextLimit: 65536, outputLimit: 8192, multimodal: true },
];

export const DEFAULT_BASALT_MODEL = DEFAULT_BASALT_MODELS[0]!.id;

export const DEFAULT_BASALT_CONTEXT_LIMIT = 65536;
export const DEFAULT_BASALT_OUTPUT_LIMIT = 8192;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Context window limit from `AIS_BASALT_CTX_SIZE` (positive integer), falling back to `DEFAULT_BASALT_CONTEXT_LIMIT`. */
export function basaltContextLimit(env: Record<string, string | undefined> = process.env): number {
  return parsePositiveInt(env.AIS_BASALT_CTX_SIZE, DEFAULT_BASALT_CONTEXT_LIMIT);
}

/** Max output token limit from `AIS_BASALT_OUTPUT_LIMIT` (positive integer), falling back to `DEFAULT_BASALT_OUTPUT_LIMIT`. */
export function basaltOutputLimit(env: Record<string, string | undefined> = process.env): number {
  return parsePositiveInt(env.AIS_BASALT_OUTPUT_LIMIT, DEFAULT_BASALT_OUTPUT_LIMIT);
}

/**
 * Trimmed OpenAI-compatible upstream base URL from `AIS_BASALT_UPSTREAM`,
 * defaulting to `DEFAULT_BASALT_UPSTREAM` when unset and appending `/v1` when absent.
 * Explicitly setting `AIS_BASALT_UPSTREAM` to an empty string disables the provider.
 */
export function basaltBase(env: Record<string, string | undefined> = process.env): string {
  const raw = env.AIS_BASALT_UPSTREAM === undefined ? DEFAULT_BASALT_UPSTREAM : env.AIS_BASALT_UPSTREAM;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/** True when Basalt has a non-empty upstream base URL. */
export function basaltEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return basaltBase(env).length > 0;
}

/**
 * Trimmed PersonaPlex upstream base URL from `AIS_PERSONAPLEX_UPSTREAM`,
 * defaulting to `DEFAULT_PERSONAPLEX_UPSTREAM` when unset.
 * Explicitly setting `AIS_PERSONAPLEX_UPSTREAM` to an empty string disables the route.
 */
export function personaplexBase(env: Record<string, string | undefined> = process.env): string {
  const raw = env.AIS_PERSONAPLEX_UPSTREAM === undefined ? DEFAULT_PERSONAPLEX_UPSTREAM : env.AIS_PERSONAPLEX_UPSTREAM;
  return raw.trim().replace(/\/+$/, "");
}

/**
 * Configured model list from `AIS_BASALT_MODELS` (comma-separated `id` or `id=Label`),
 * falling back to `DEFAULT_BASALT_MODELS` when unset or empty.
 */
export function basaltModels(env: Record<string, string | undefined> = process.env): readonly BasaltModel[] {
  const raw = (env.AIS_BASALT_MODELS ?? "").trim();
  if (!raw) return DEFAULT_BASALT_MODELS;
  const parsed: BasaltModel[] = [];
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
  return parsed.length > 0 ? parsed : DEFAULT_BASALT_MODELS;
}

export const basaltAdapter: ProviderAdapter = {
  provider: BASALT_PROVIDER,
  upstreamBase: () => basaltBase(),
  authHeaders: () => ({}),
  stripRequestHeaders: BASE_STRIP_HEADERS,
  refreshable: false,
  usageStyle: (_style, rest) => (rest !== undefined && /\/responses(\/|$)/.test(rest) ? "openai-responses" : "openai-chat"),
};
