// The T3 Code instance of a SubQ account or pool (`t3-subq-<x>`). T3 Code has no SubQ driver, but SubQ is OpenAI-compatible and the
// gateway serves it as an OpenAI-style app, so the instance is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`,
// no `agentId`) with a folder `opencode.json` whose one provider names the gateway app. The same entry runs on a host and in a pod.
// It holds only the gateway app token, never a SubQ key.

import { resolveModelDisplayLabel } from "../../identities/model-display-label.ts";
import type { GatewayModel } from "../../identities/t3-gateway-models.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the one OpenCode provider in the instance's `opencode.json`. */
export const SUBQ_PROVIDER_ID = "subq";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const SUBQ_TOKEN_FILE = "token";

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance are set; any
 * other key and any other provider of the file stay. `enabled_providers` is set to `["subq"]` so OpenCode's built-in `opencode/*` and
 * `opencode-go/*` models never appear. The key is a `{file:token}` reference, never the token. When `listed` is given (from `GET <app>/models`),
 * `models` is replaced cleanly with the live list so removed models are pruned; when `listed` is undefined (gateway unreachable), existing models
 * on disk stay and no static defaults are injected. Each model entry has `temperature: false`: OpenCode then sends no temperature, and SubQ Savant
 * takes only an omitted temperature or 1 (the gateway adds none). Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function subqOpencodeText(existing: string | undefined, gatewayUrl: string, listed?: readonly GatewayModel[]): string {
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
  const mine = obj(providers[SUBQ_PROVIDER_ID]) ?? {};
  const options: Json = { ...obj(mine.options), baseURL: gatewayUrl, apiKey: `{file:${SUBQ_TOKEN_FILE}}` };
  const existingModels = obj(mine.models);
  const models: Json =
    listed === undefined
      ? (existingModels ?? {})
      : Object.fromEntries(
          listed.map((m) => {
            const prev = obj(existingModels?.[m.id]);
            const prevLimit = obj(prev?.limit);
            const prevName = typeof prev?.name === "string" && prev.name !== "" ? prev.name : undefined;
            const limit = m.contextLength
              ? { ...prevLimit, context: m.contextLength, ...(m.maxOutput ? { output: Math.min(m.maxOutput, m.contextLength) } : {}) }
              : prevLimit;
            return [
              m.id,
              {
                ...prev,
                name: resolveModelDisplayLabel(m.id, m.displayName, prevName),
                temperature: false,
                ...(limit && Object.keys(limit).length > 0 ? { limit } : {}),
              },
            ];
          }),
        );
  own.provider = { ...providers, [SUBQ_PROVIDER_ID]: { npm: "@ai-sdk/openai-compatible", ...mine, name: "SubQ (gateway)", options, models } };
  own.enabled_providers = [SUBQ_PROVIDER_ID];
  if (listed !== undefined) {
    const defaultModel = listed[0]?.id;
    const knownModelIds = new Set(listed.map((m) => m.id));
    const currentModel = typeof own.model === "string" ? own.model : "";
    const prefix = `${SUBQ_PROVIDER_ID}/`;
    const staleSubqModel = currentModel.startsWith(prefix) && !knownModelIds.has(currentModel.slice(prefix.length));
    if ((currentModel === "" || staleSubqModel) && defaultModel) {
      own.model = `${prefix}${defaultModel}`;
    } else if (staleSubqModel && !defaultModel) {
      delete own.model;
    }
  }
  return `${JSON.stringify(own, null, 2)}\n`;
}
