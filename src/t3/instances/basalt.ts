// The T3 Code instance of the cluster-local Basalt server (`t3-basalt-<x>`). T3 Code has no dedicated Basalt driver,
// so the instance is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`, no `agentId`) with a
// folder `opencode.json` whose single provider points at the OpenAI-style AIS Gateway app. The same entry runs on
// a host and in a pod. It holds only the gateway app token, never a direct upstream URL.

import { basaltContextLimit, basaltModels, basaltOutputLimit, type BasaltModel } from "../../gateway/providers/basalt.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the one OpenCode provider in the instance's `opencode.json`. */
export const BASALT_PROVIDER_ID = "basalt";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const BASALT_TOKEN_FILE = "token";

export interface BasaltLimits {
  readonly context: number;
  readonly output: number;
}

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance
 * are set; any other key and any other provider of the file stay. `enabled_providers` is set to `["basalt"]` so OpenCode's
 * built-in `opencode/*` and `opencode-go/*` models never appear. The key is a `{file:token}` reference, never the token.
 * Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function basaltOpencodeText(
  existing: string | undefined,
  gatewayUrl: string,
  modelsList: readonly BasaltModel[] = basaltModels(),
  limits: BasaltLimits = { context: basaltContextLimit(), output: basaltOutputLimit() },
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
  const mine = obj(providers[BASALT_PROVIDER_ID]) ?? {};
  const options: Json = { ...obj(mine.options), baseURL: gatewayUrl, apiKey: `{file:${BASALT_TOKEN_FILE}}` };
  const existingModels = obj(mine.models);
  const models = Object.fromEntries(
    modelsList.map((m) => {
      const prev = obj(existingModels?.[m.id]);
      const prevLimit = obj(prev?.limit);
      const multimodal = m.multimodal === true;
      return [
        m.id,
        {
          ...prev,
          name: m.name,
          tool_call: true,
          reasoning: true,
          attachment: multimodal,
          modalities: { input: multimodal ? ["text", "image"] : ["text"], output: ["text"] },
          limit: {
            ...prevLimit,
            context: m.contextLimit ?? limits.context,
            output: m.outputLimit ?? limits.output,
          },
        },
      ];
    }),
  );
  own.provider = {
    ...providers,
    [BASALT_PROVIDER_ID]: {
      npm: "@ai-sdk/openai-compatible",
      ...mine,
      name: "Basalt (gateway)",
      options,
      models: { ...existingModels, ...models },
    },
  };
  own.enabled_providers = [BASALT_PROVIDER_ID];
  const defaultModel = modelsList[0]?.id;
  const knownModelIds = new Set(modelsList.map((m) => m.id));
  const currentModel = typeof own.model === "string" ? own.model : "";
  const prefix = `${BASALT_PROVIDER_ID}/`;
  const staleBasaltModel = currentModel.startsWith(prefix) && !knownModelIds.has(currentModel.slice(prefix.length));
  if ((currentModel === "" || staleBasaltModel) && defaultModel) {
    own.model = `${BASALT_PROVIDER_ID}/${defaultModel}`;
  }
  return `${JSON.stringify(own, null, 2)}\n`;
}
