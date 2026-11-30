import { join } from "node:path";
import { transformZcodeConfig, type GatewayModel } from "../../identities/t3-gateway-models.ts";

/**
 * Z.AI in T3 Code runs the real ZCode CLI through the ZCode ACP server (`zcode-acp-server`), with the AIS gateway as its only
 * provider. This file holds the pure parts of that entry: the folder layout, the provider file and the environment. The writer
 * that puts them on disk is `applyZcode` in ./sync.ts.
 *
 * Folder layout (one instance folder `<gateway dir>/<id>`):
 *   <folder>/.zcode/v2/provider_config.json   the ZCode personal provider file (mode 0600): the gateway app URL, the app token, the models
 *   <folder>/zcode-launch                     host only: the launcher T3 Code starts (mode 0755)
 *
 * The folder is named `.zcode` on purpose. The ZCode backend reads `ZCODE_HOME` only when its last segment is `.zcode`; any other
 * name sends the session database to `$HOME/.zcode` of the user, shared by every instance (zcode-acp-server `zcodeDataBaseDirEnv`).
 *
 * `v2/config.json` is the legacy credentials file of ZCode. It is NEVER written here: the quota client of the ACP server reads the
 * key from it and sends it to a Z.AI host (never to the gateway). No code here writes that path; a test pins it.
 */

/** The provider id in the personal provider file. The cluster launcher uses the same id (`ZCODE_PROVIDER`). */
export const ZCODE_PROVIDER_ID = "ais-gateway";
const ZCODE_PROVIDER_NAME = "Z.AI (gateway)";
/**
 * The API style of the provider. ZCode then calls `POST <baseUrl>/v1/messages`, which every Z.AI gateway app serves whatever its
 * own style (`zaiPathFamily` in `src/gateway/routes.ts`), so the existing zai apps need no change.
 */
export const ZCODE_API_TYPE = "anthropic-messages";

/** The directory the ZCode ACP server takes as `ZCODE_HOME`. */
export const zcodeHomeOf = (folder: string): string => join(folder, ".zcode");
/** The personal provider file of an instance folder. */
export const zcodeProviderFileOf = (folder: string): string => join(zcodeHomeOf(folder), "v2", "provider_config.json");
/** The host launcher of an instance folder. */
export const zcodeLauncherOf = (folder: string): string => join(folder, "zcode-launch");

/**
 * The environment of the T3 entry. No value is a secret: the token is only in the provider file. `ZCODE_GATEWAY_URL` is what the
 * cluster adapter reads to find the gateway app of the instance. `ZCODE_ENDPOINT_ORIGIN` sends the one call that the ACP server
 * makes at each backend start (`GET <origin>/api/v1/client/configs`, the workflow gate) to the gateway instead of the vendor host.
 */
export function zcodeEnvironment(folder: string, url: string): { name: string; value: string; sensitive: false }[] {
  return [
    { name: "ZCODE_HOME", value: zcodeHomeOf(folder), sensitive: false },
    { name: "ZCODE_GATEWAY_URL", value: url, sensitive: false },
    { name: "ZCODE_ENDPOINT_ORIGIN", value: url, sensitive: false },
  ];
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The host launcher. T3 Code starts it with the entry's environment (`ZCODE_HOME`). It names the personal provider file, which is
 * what `ais gateway t3-acp` reads to put the relay in front of it, and starts the ZCode ACP server in its stdio mode. The server
 * finds the ZCode CLI itself (`ZCODE_BIN`, `zcode` on `PATH`, or the desktop bundle).
 */
export function zcodeLauncherText(folder: string): string {
  return [
    "#!/bin/sh",
    "# Written by `ais gateway t3-instances sync`; do not edit. Starts the ZCode ACP server for one gateway instance.",
    `export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=${shQuote(zcodeProviderFileOf(folder))}`,
    'exec zcode-acp server "$@"',
    "",
  ].join("\n");
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/**
 * The text of the personal provider file. `existing` is the file now (undefined: none). The gateway provider rule gets the app URL,
 * the token and the `anthropic-messages` style; every other key and every other provider rule stays. With `models` (the gateway's
 * `GET <app>/models`, gateway order) the model lists follow them (`transformZcodeConfig`, the rules of the model-list sync). Without
 * `models` the lists that the file has stay, and a new file has empty lists: there is NO built-in model list, so a new file holds
 * no model until the gateway has answered. Idempotent. Throws when `existing` is not a JSON object (the caller leaves it as it is).
 */
export function zcodeProviderFileText(existing: string | undefined, url: string, token: string, models: readonly GatewayModel[] | undefined): string {
  let config: Json = { schemaVersion: 1, config: {} };
  if (existing !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error("the ZCode provider file is not valid JSON, so it is left as it is");
    }
    const o = obj(parsed);
    if (!o) throw new Error("the ZCode provider file is not a JSON object, so it is left as it is");
    config = o;
  }
  const inner: Json = { ...obj(config.config) };
  const rulesRoot: Json = { ...obj(inner.providerConfigRules) };
  const rules: unknown[] = Array.isArray(rulesRoot.providerRules) ? [...rulesRoot.providerRules] : [];
  const at = rules.findIndex((r) => obj(r)?.providerId === ZCODE_PROVIDER_ID);
  const old = at >= 0 ? obj(rules[at]) : undefined;
  const oc: Json = { ...obj(old?.config) };
  const rule: Json = {
    ...old,
    providerId: ZCODE_PROVIDER_ID,
    providerName: typeof old?.providerName === "string" ? old.providerName : ZCODE_PROVIDER_NAME,
    config: {
      ...oc,
      group: typeof oc["group"] === "string" ? oc["group"] : "standard-personal",
      access: { ...obj(oc.access), type: "api-key", apiKey: token },
      api: { ...obj(oc.api), type: ZCODE_API_TYPE, baseUrl: url },
      personalModelIds: Array.isArray(oc.personalModelIds) ? oc.personalModelIds : [],
      modelOrder: Array.isArray(oc.modelOrder) ? oc.modelOrder : [],
    },
  };
  if (at >= 0) rules[at] = rule;
  else rules.push(rule);
  rulesRoot.providerRules = rules;
  inner.providerConfigRules = rulesRoot;
  let next: Json = { ...config, schemaVersion: config.schemaVersion ?? 1, config: inner };
  if (models) {
    next = transformZcodeConfig(next, ZCODE_PROVIDER_ID, [...models]);
    const { defaultModelSelection, ...others } = obj(next.config) ?? {};
    // A file with no default model gets the first gateway model. A default that is gone has moved already (transformZcodeConfig).
    if (models.length > 0 && obj(defaultModelSelection) === undefined) {
      next = { ...next, config: { ...others, defaultModelSelection: { providerId: ZCODE_PROVIDER_ID, modelId: models[0]!.id } } };
    }
  }
  return `${JSON.stringify(next, null, 2)}\n`;
}
