// The T3 Code instance of the cluster-local LLM (`t3-localllm-<x>`). T3 Code has no dedicated local-LLM driver,
// so the instance is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a
// folder `opencode.json` whose single provider points at the OpenAI-style AIS Gateway app. The same entry runs on
// a host and in a pod. It holds only the gateway app token, never a direct upstream URL.

import { localLlmModels, type LocalLlmModel } from "../../gateway/providers/localllm.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the one OpenCode provider in the instance's `opencode.json`. */
export const LOCALLLM_PROVIDER_ID = "localllm";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const LOCALLLM_TOKEN_FILE = "token";

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance
 * are set; any other key and any other provider of the file stay. `enabled_providers` is set to `["localllm"]` so OpenCode's
 * built-in `opencode/*` and `opencode-go/*` models never appear. The key is a `{file:token}` reference, never the token.
 * Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function localllmOpencodeText(
  existing: string | undefined,
  gatewayUrl: string,
  modelsList: readonly LocalLlmModel[] = localLlmModels(),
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
  const models = Object.fromEntries(modelsList.map((m) => [m.id, { ...obj(obj(mine.models)?.[m.id]), name: m.name }]));
  own.provider = {
    ...providers,
    [LOCALLLM_PROVIDER_ID]: {
      npm: "@ai-sdk/openai-compatible",
      ...mine,
      name: "Local LLM (gateway)",
      options,
      models: { ...obj(mine.models), ...models },
    },
  };
  own.enabled_providers = [LOCALLLM_PROVIDER_ID];
  const defaultModel = modelsList[0]?.id;
  if ((typeof own.model !== "string" || own.model === "") && defaultModel) {
    own.model = `${LOCALLLM_PROVIDER_ID}/${defaultModel}`;
  }
  return `${JSON.stringify(own, null, 2)}\n`;
}
