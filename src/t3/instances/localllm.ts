// The T3 Code instance of the cluster-local LLM (`t3-localllm-<x>`). T3 Code has no dedicated local-LLM driver,
// so the instance is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a
// folder `opencode.json` whose single provider points at the OpenAI-style AIS Gateway app. The same entry runs on
// a host and in a pod. It holds only the gateway app token, never a direct upstream URL.

import { localLlmContextLimit, localLlmOutputLimit } from "../../gateway/providers/localllm.ts";
import { resolveModelDisplayLabel } from "../../identities/model-display-label.ts";
import type { GatewayModel } from "../../identities/t3-gateway-models.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the one OpenCode provider in the instance's `opencode.json`. */
export const LOCALLLM_PROVIDER_ID = "localllm";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const LOCALLLM_TOKEN_FILE = "token";

export interface LocalLlmLimits {
  readonly context: number;
  readonly output: number;
}

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance
 * are set; any other key and any other provider of the file stay. `enabled_providers` is set to `["localllm"]` so OpenCode's
 * built-in `opencode/*` and `opencode-go/*` models never appear. The key is a `{file:token}` reference, never the token.
 * When `listed` is given (from `GET <app>/models`), `models` is replaced cleanly with the live list so removed models are pruned;
 * when `listed` is undefined (gateway unreachable), existing models on disk stay and no static defaults are injected.
 * Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function localllmOpencodeText(
  existing: string | undefined,
  gatewayUrl: string,
  listed?: readonly GatewayModel[],
  limits: LocalLlmLimits = { context: localLlmContextLimit(), output: localLlmOutputLimit() },
): string {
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
  const mine = obj(providers[LOCALLLM_PROVIDER_ID]) ?? {};
  const options: Json = { ...obj(mine.options), baseURL: gatewayUrl, apiKey: `{file:${LOCALLLM_TOKEN_FILE}}` };
  const existingModels = obj(mine.models);
  const models: Json =
    listed === undefined
      ? (existingModels ?? {})
      : Object.fromEntries(
          listed.map((m) => {
            const prev = obj(existingModels?.[m.id]);
            const prevLimit = obj(prev?.limit);
            const prevName = typeof prev?.name === "string" && prev.name !== "" ? prev.name : undefined;
            const multimodal = m.input.includes("image");
            return [
              m.id,
              {
                ...prev,
                name: resolveModelDisplayLabel(m.id, m.displayName, prevName),
                tool_call: true,
                reasoning: true,
                attachment: multimodal,
                modalities: { input: multimodal ? ["text", "image"] : ["text"], output: ["text"] },
                limit: {
                  ...prevLimit,
                  context: m.contextLength ?? limits.context,
                  output: m.maxOutput ?? limits.output,
                },
              },
            ];
          }),
        );
  own.provider = {
    ...providers,
    [LOCALLLM_PROVIDER_ID]: {
      npm: "@ai-sdk/openai-compatible",
      ...mine,
      name: "Llama",
      options,
      models,
    },
  };
  own.enabled_providers = [LOCALLLM_PROVIDER_ID];
  if (listed !== undefined) {
    const defaultModel = listed[0]?.id;
    const knownModelIds = new Set(listed.map((m) => m.id));
    const currentModel = typeof own.model === "string" ? own.model : "";
    const prefix = `${LOCALLLM_PROVIDER_ID}/`;
    const staleLocalModel = currentModel.startsWith(prefix) && !knownModelIds.has(currentModel.slice(prefix.length));
    if ((currentModel === "" || staleLocalModel) && defaultModel) {
      own.model = `${prefix}${defaultModel}`;
    } else if (staleLocalModel && !defaultModel) {
      delete own.model;
    }
  }
  return `${JSON.stringify(own, null, 2)}\n`;
}
