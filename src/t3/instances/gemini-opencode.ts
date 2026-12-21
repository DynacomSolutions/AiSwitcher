// The T3 Code instance of a Google AI Ultra Gemini login or of the Ultra pool (`t3-gemini-<x>-opencode`). Google allows the
// Ultra OAuth route for OpenCode, not for agy, so these logins run the OpenCode ACP agent (owner decision 13 Dec 2026). The
// entry is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a folder `opencode.json`
// whose built-in `google` provider points at the gemini-style AIS Gateway app (`<app>/v1beta`). The gateway translates the
// public Gemini calls to the Interactions API (src/gateway/gemini-interactions.ts). The same entry runs on a host and in a pod.
// It holds only the gateway app token (a `{file:token}` reference), never a Google token or a direct upstream URL.

import { isRawModelLabel, resolveModelDisplayLabel } from "../../identities/model-display-label.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

const FETCH_TIMEOUT_MS = 10_000;

/** The OpenCode provider of the instance: the built-in `google` provider, so the bundled Gemini SDK serves it. */
export const GEMINI_OPENCODE_PROVIDER_ID = "google";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const GEMINI_OPENCODE_TOKEN_FILE = "token";

/** The token limits of one model, as the gateway model list gives them (`inputTokenLimit`, `outputTokenLimit`). A limit the list does not give is absent. */
export interface GeminiOpencodeLimits {
  inputTokenLimit?: number;
  outputTokenLimit?: number;
}

/** A model of the gateway list: its normalised ID, display name, limits and the thinking levels it names (`aisThinkingLevels`; absent when it names none). */
export interface GeminiOpencodeListedModel extends GeminiOpencodeLimits {
  id: string;
  displayName?: string;
  thinkingLevels?: string[];
}

/** Normalises a list of Gemini model IDs (stripping whitespace and optional `models/` prefixes, deduplicating). */
export function geminiOpencodeModels(appModels: readonly string[] | undefined): string[] {
  const own = (appModels ?? []).map((m) => m.trim().replace(/^models\//, "")).filter((m) => m !== "");
  return [...new Set(own)];
}

/**
 * Enumerates Gemini models dynamically from the gateway's `GET <gatewayUrl>/v1beta/models`.
 * Returns the normalised model IDs with their token limits and thinking levels on success, or `undefined` when the gateway is unreachable or returns no models.
 */
export async function fetchGeminiOpencodeModels(
  gatewayUrl: string,
  token: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<GeminiOpencodeListedModel[] | undefined> {
  const endpoint = `${gatewayUrl.replace(/\/+$/, "")}/v1beta/models`;
  try {
    const res = await fetchFn(endpoint, {
      method: "GET",
      headers: { "x-goog-api-key": token },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const body = obj(await res.json());
    if (!body || !Array.isArray(body.models)) return undefined;
    const out = new Map<string, GeminiOpencodeListedModel>();
    for (const entry of body.models) {
      const e = obj(entry);
      if (!e) continue;
      const name = typeof e.name === "string" ? e.name : typeof e.id === "string" ? e.id : undefined;
      const id = name ? geminiOpencodeModels([name])[0] : undefined;
      if (!id || out.has(id)) continue;
      const rawDisplayName =
        typeof e.displayName === "string" && e.displayName.trim() !== ""
          ? e.displayName.trim()
          : typeof e.display_name === "string" && e.display_name.trim() !== ""
            ? e.display_name.trim()
            : undefined;
      const displayName = rawDisplayName && !isRawModelLabel(rawDisplayName, id) ? rawDisplayName : undefined;
      const limit = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
      const inputTokenLimit = limit(e.inputTokenLimit);
      const outputTokenLimit = limit(e.outputTokenLimit);
      const thinkingLevels = Array.isArray(e.aisThinkingLevels) ? e.aisThinkingLevels.filter((l): l is string => typeof l === "string" && l !== "") : [];
      out.set(id, {
        id,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(inputTokenLimit !== undefined ? { inputTokenLimit } : {}),
        ...(outputTokenLimit !== undefined ? { outputTokenLimit } : {}),
        ...(thinkingLevels.length > 0 ? { thinkingLevels } : {}),
      });
    }
    return out.size > 0 ? [...out.values()] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance are
 * set; any other key and any other provider of the file stay. `listed` is the gateway model list: each model's `limit` is written from its
 * `inputTokenLimit` (context) and `outputTokenLimit` (output), and a limit the list does not give is left out. With no list (`undefined`,
 * the gateway was unreachable) the limits already in the file stay. Each model gets one effort `variants` entry per thinking level the list
 * names (never a list of our own), so the T3 picker offers them; a model that names none gets none. `enabled_providers` is `["google"]`, so OpenCode's own `opencode/*`
 * models never appear. Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function geminiOpencodeText(existing: string | undefined, gatewayUrl: string, ids: readonly string[], listed?: readonly GeminiOpencodeListedModel[]): string {
  const models = ids;
  let own: Json = { $schema: "https://opencode.ai/config.json", permission: { "*": "allow", external_directory: "allow" } };
  if (existing !== undefined && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error("opencode.json is not valid JSON; it is left unchanged");
    }
    const o = obj(parsed);
    if (!o) throw new Error("opencode.json is not a JSON object; it is left unchanged");
    own = o;
  }
  const providers = obj(own.provider) ?? {};
  const mine = obj(providers[GEMINI_OPENCODE_PROVIDER_ID]) ?? {};
  const options: Json = { ...obj(mine.options), baseURL: `${gatewayUrl.replace(/\/+$/, "")}/v1beta`, apiKey: `{file:${GEMINI_OPENCODE_TOKEN_FILE}}` };
  const existingModels = obj(mine.models);
  const entries = Object.fromEntries(
    models.map((id) => {
      const prev = obj(existingModels?.[id]);
      const known = listed?.find((m) => m.id === id);
      const { context: _context, output: _output, ...otherLimits } = obj(prev?.limit) ?? {};
      const limit: Json | undefined =
        listed === undefined
          ? obj(prev?.limit)
          : { ...otherLimits, ...(known?.inputTokenLimit !== undefined ? { context: known.inputTokenLimit } : {}), ...(known?.outputTokenLimit !== undefined ? { output: known.outputTokenLimit } : {}) };
      const { limit: _prevLimit, ...prevRest } = prev ?? {};
      const prevName = typeof prev?.name === "string" && prev.name !== "" ? prev.name : undefined;
      return [
        id,
        {
          ...prevRest,
          name: resolveModelDisplayLabel(id, known?.displayName, prevName),
          tool_call: true,
          reasoning: true,
          attachment: true,
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
          // One OpenCode effort variant per level the model list names (never a list of our own), so the picker offers them.
          ...((known?.thinkingLevels?.length ?? 0) > 0
            ? { variants: { ...obj(prev?.variants), ...Object.fromEntries((known?.thinkingLevels ?? []).map((l) => [l, { thinkingConfig: { includeThoughts: true, thinkingLevel: l } }])) } }
            : {}),
          ...(limit !== undefined && Object.keys(limit).length > 0 ? { limit } : {}),
        },
      ];
    }),
  );
  own.provider = {
    ...providers,
    [GEMINI_OPENCODE_PROVIDER_ID]: { ...mine, name: "Gemini (AIS Gateway)", options, models: listed !== undefined ? entries : { ...existingModels, ...entries } },
  };
  own.enabled_providers = [GEMINI_OPENCODE_PROVIDER_ID];
  const prefix = `${GEMINI_OPENCODE_PROVIDER_ID}/`;
  const current = typeof own.model === "string" ? own.model : "";
  const stale = current.startsWith(prefix) && !models.includes(current.slice(prefix.length));
  if ((current === "" || stale) && models[0]) own.model = `${prefix}${models[0]}`;
  else if (listed !== undefined && stale && !models[0]) delete own.model;
  return `${JSON.stringify(own, null, 2)}\n`;
}
