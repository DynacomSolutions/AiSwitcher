// The T3 Code instance of a SubQ account or pool (`t3-subq-<x>`). T3 Code has no SubQ driver, but SubQ is OpenAI-compatible and the
// gateway serves it as an OpenAI-style app, so the instance is a local OpenCode ACP entry (`source: "local"`, `commandArgs: ["acp"]`,
// no `agentId`) with a folder `opencode.json` whose one provider names the gateway app. The same entry runs on a host and in a pod.
// It holds only the gateway app token, never a SubQ key.

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the one OpenCode provider in the instance's `opencode.json`. */
export const SUBQ_PROVIDER_ID = "subq";

/** The SubQ models the instance lists (docs of 3 Dec 2026; the gateway forwards any id, `GET <app>/models` lists the live ones). */
export const SUBQ_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "subq-savant-1.4", name: "SubQ Savant 1.4" },
  { id: "subq-savant-latest", name: "SubQ Savant (latest)" },
  { id: "subq-snap-1.2", name: "SubQ Snap 1.2" },
  { id: "subq-snap-latest", name: "SubQ Snap (latest)" },
];
export const SUBQ_DEFAULT_MODEL = "subq-savant-latest";

/** The token file of the instance folder, read by `{file:token}` (relative to the folder of `opencode.json`). */
export const SUBQ_TOKEN_FILE = "token";

/**
 * The text of the folder `opencode.json`. `existing` is the text now on disk (undefined: none). Only the keys of this instance are set; any
 * other key and any other provider of the file stay. `enabled_providers` is set to `["subq"]` so OpenCode's built-in `opencode/*` and
 * `opencode-go/*` models never appear. The key is a `{file:token}` reference, never the token. A model entry has
 * `temperature: false`: OpenCode then sends no temperature, and SubQ Savant takes only an omitted temperature or 1 (the gateway adds none).
 * Throws when `existing` is not a JSON object (the file is the user's: it is never overwritten).
 */
export function subqOpencodeText(existing: string | undefined, gatewayUrl: string): string {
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
  const models = Object.fromEntries(SUBQ_MODELS.map((m) => [m.id, { ...obj(obj(mine.models)?.[m.id]), name: m.name, temperature: false }]));
  own.provider = { ...providers, [SUBQ_PROVIDER_ID]: { npm: "@ai-sdk/openai-compatible", ...mine, name: "SubQ (gateway)", options, models: { ...obj(mine.models), ...models } } };
  own.enabled_providers = [SUBQ_PROVIDER_ID];
  if (typeof own.model !== "string" || own.model === "") own.model = `${SUBQ_PROVIDER_ID}/${SUBQ_DEFAULT_MODEL}`;
  return `${JSON.stringify(own, null, 2)}\n`;
}
