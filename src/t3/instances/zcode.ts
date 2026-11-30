import { join } from "node:path";
import { canonicalZcodeConfig, transformZcodeConfig, ZCODE_GATEWAY_PROVIDER_ID, type GatewayModel } from "../../identities/t3-gateway-models.ts";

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
export const ZCODE_PROVIDER_ID = ZCODE_GATEWAY_PROVIDER_ID;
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
 * cluster adapter reads to find the gateway app of the instance, and what the model sync checks a rule's base URL against.
 * `ZCODE_ENDPOINT_ORIGIN` sends the one call that the ACP server makes at each backend start (`GET <origin>/api/v1/client/configs`,
 * the workflow gate) to the gateway instead of the vendor host. `ZCODE_PROVIDER` pins the provider: without it the bridge may pick
 * its built-in default (the vendor coding plan) when it lists no model of the file.
 */
export function zcodeEnvironment(folder: string, url: string): { name: string; value: string; sensitive: false }[] {
  return [
    { name: "ZCODE_HOME", value: zcodeHomeOf(folder), sensitive: false },
    { name: "ZCODE_GATEWAY_URL", value: url, sensitive: false },
    { name: "ZCODE_ENDPOINT_ORIGIN", value: url, sensitive: false },
    { name: "ZCODE_PROVIDER", value: ZCODE_PROVIDER_ID, sensitive: false },
  ];
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The host launcher. T3 Code starts it with the entry's environment (`ZCODE_HOME`). `acpPath` is the absolute path of `zcode-acp`
 * that the sync found (a bare name would fail when T3 starts it with another `PATH`). It names the personal provider file, which is
 * what `ais gateway t3-acp` reads to put the relay in front of it, and starts the ZCode ACP server in its stdio mode. The server
 * finds the ZCode CLI through `ZCODE_BIN`, then `zcode` on `PATH`, then the desktop bundle. T3 Code starts the launcher with its own
 * `PATH`, which does not hold the managed folder of AIS. So `zcodePath` (the absolute path of `zcode` that the sync found) is written
 * as `ZCODE_BIN`. Without it, the server looks on `PATH` only. Three safe parts follow the pod launcher (`zcode-acp-launch` of the
 * cluster images):
 * - `ZCODE_PROVIDER` pins the gateway provider;
 * - proxy variables are unset, so the call to the gateway app is direct;
 * - `TMPDIR` is short: the ZCode backend makes the socket `$TMPDIR/znr-<uuid>.sock` (45 characters after `TMPDIR`) and dies when the path
 *   is over 61 characters, as a macOS or CI `TMPDIR` often is. A long `TMPDIR` becomes `XDG_RUNTIME_DIR` (when short) or `/tmp`.
 */
export function zcodeLauncherText(folder: string, acpPath: string, zcodePath?: string): string {
  return [
    "#!/bin/sh",
    "# Written by `ais gateway t3-instances sync`; do not edit. Starts the ZCode ACP server for one gateway instance.",
    `export ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=${shQuote(zcodeProviderFileOf(folder))}`,
    `export ZCODE_PROVIDER=${ZCODE_PROVIDER_ID}`,
    ...(zcodePath === undefined ? [] : [`export ZCODE_BIN=${shQuote(zcodePath)}`]),
    "unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy",
    'if [ "${#TMPDIR}" -gt 15 ]; then',
    '  if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ "${#XDG_RUNTIME_DIR}" -le 15 ] && [ -d "$XDG_RUNTIME_DIR" ]; then TMPDIR=$XDG_RUNTIME_DIR; else TMPDIR=/tmp; fi',
    "  export TMPDIR",
    "fi",
    `exec ${shQuote(acpPath)} server "$@"`,
    "",
  ].join("\n");
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/**
 * The text of the personal provider file. `existing` is the file now (undefined: none). The gateway provider rule gets the app URL,
 * the token and the `anthropic-messages` style; every other key and every other provider rule stays. With `models` (the gateway's
 * `GET <app>/models`, gateway order) the model lists follow them (`transformZcodeConfig`, the rules of the model-list sync). Without
 * `models` the lists that the file has stay (the caller makes no new file then: there is NO built-in model list). The file is in the
 * encoding of the ZCode CLI (`canonicalZcodeConfig`): the CLI rejects a file with no `modelConfigRules.manualProviderModelRules`, and
 * rewrites one in another key order. An existing `manualProviderModelRules` stays. Idempotent. Throws when `existing` is not a JSON
 * object (the caller leaves it as it is).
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
  return `${JSON.stringify(canonicalZcodeConfig(next), null, 2)}\n`;
}

const KEYS = {
  root: ["schemaVersion", "config"],
  config: ["providerOrder", "providerConfigRules", "modelConfigRules", "defaultModelSelection"],
  providerRule: ["providerId", "templateId", "providerName", "enabled", "config"],
  providerConfig: ["group", "logo", "access", "api", "personalModelIds", "modelOrder", "visibility"],
  access: ["type", "apiKey", "apiKeyManagementUrl"],
  api: ["type", "baseUrl", "headers"],
  modelRule: ["modelId", "config", "providerId"],
  modelConfig: ["enabled", "properties", "optionSpecs"],
  properties: ["requiresMfjsToolSchema", "contextWindow", "inputFormat", "outputFormat", "supportsToolCall", "supportsJsonSchemaOutput", "supportsNativeWebSearch", "supportsMidConversationSystem"],
  optionSpecs: ["reasoningLevel", "maxOutputTokens"],
  selection: ["providerId", "modelId", "options"],
  // A manual rule uses the narrower schema `u8`: four properties and `inputFormat`, no `outputFormat`, no `supportsText`, and `maxOutputTokens` holds `max` only.
  manualProperties: ["contextWindow", "supportsJsonSchemaOutput", "supportsNativeWebSearch", "supportsMidConversationSystem", "inputFormat"],
  manualInput: ["supportsImage", "supportsVideo", "supportsPdf"],
  manualReasoning: ["values", "map"],
  manualMax: ["max"],
} as const;

/** True when an option-map source can return a JSON object: an object literal, or a conditional (any `?`) whose branches are not checked here. */
const mapMayReturnObject = (src: string): boolean => {
  const t = src.trim().replace(/^\(+/, "");
  return t.startsWith("{") || /\?/.test(t);
};

/**
 * What the ZCode CLI 3.18.2 would reject in a personal provider file, as far as its schemas can be read (`decodeProviderConfigFile`:
 * the file schema, `PersonalProviderConfigRules`, `PersonalModelConfigRules`; every object is `.strict()`, so an unknown key fails).
 * A manual rule is checked against its narrower schema `u8`: required keys, no extra keys, a non-empty option map that can return an object (an object literal or a conditional; the expression is not compiled here), no repeated reasoning value. `enabled` is optional there. Not covered: the inner keys of `outputFormat` of a provider rule, the compile of an option map, and the key order. An empty array is a good result.
 */
export function zcodeProviderFileIssues(file: unknown): string[] {
  const issues: string[] = [];
  const isObj = (v: unknown): v is Json => obj(v) !== undefined;
  const strictKeys = (v: Json, allowed: readonly string[], at: string): void => {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) issues.push(`${at}: unknown key "${k}"`);
  };
  const ids = (v: unknown, at: string): void => {
    if (v === undefined || v === null) return;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x === "")) issues.push(`${at}: must be a list of non-empty strings`);
  };
  if (!isObj(file)) return ["the file is not a JSON object"];
  strictKeys(file, KEYS.root, "file");
  if (file.schemaVersion !== 1) issues.push("schemaVersion must be 1");
  const config = obj(file.config);
  if (!config) return [...issues, "config is missing"];
  strictKeys(config, KEYS.config, "config");
  const prc = obj(config.providerConfigRules);
  if (!prc) issues.push("config.providerConfigRules is required");
  else {
    strictKeys(prc, ["providerRules"], "providerConfigRules");
    const seen = new Set<string>();
    if (!Array.isArray(prc.providerRules)) issues.push("providerRules must be a list");
    else
      prc.providerRules.forEach((r, i) => {
        const at = `providerRules[${i}]`;
        const rule = obj(r);
        if (!rule) return void issues.push(`${at}: not an object`);
        strictKeys(rule, KEYS.providerRule, at);
        if (typeof rule.providerId !== "string" || rule.providerId === "") issues.push(`${at}.providerId is required`);
        else if (seen.has(rule.providerId)) issues.push(`${at}.providerId "${rule.providerId}" is repeated`);
        else seen.add(rule.providerId);
        const rc = obj(rule.config);
        if (!rc) return void issues.push(`${at}.config is required`);
        strictKeys(rc, KEYS.providerConfig, `${at}.config`);
        if (rc["group"] !== undefined && rc["group"] !== null && rc["group"] !== "standard-personal") issues.push(`group of ${at}.config must be "standard-personal"`);
        const access = obj(rc.access);
        if (access) {
          strictKeys(access, KEYS.access, `${at}.config.access`);
          if (access.type !== "api-key" && access.type !== "zhipu-coding-plan-api-key") issues.push(`${at}.config.access.type is not an api-key type`);
        }
        const api = obj(rc.api);
        if (api) {
          strictKeys(api, KEYS.api, `${at}.config.api`);
          if (!["anthropic-messages", "openai-chat-completions", "openai-responses"].includes(String(api.type))) issues.push(`${at}.config.api.type is not a known API type`);
          if (typeof api.baseUrl !== "string") issues.push(`${at}.config.api.baseUrl must be a string`);
        }
        ids(rc.personalModelIds, `${at}.config.personalModelIds`);
        ids(rc.modelOrder, `${at}.config.modelOrder`);
      });
  }
  const mrc = obj(config.modelConfigRules);
  if (!mrc) issues.push("config.modelConfigRules is required");
  else {
    strictKeys(mrc, ["providerModelRules", "manualProviderModelRules"], "modelConfigRules");
    const keyOf = (r: unknown): string => JSON.stringify([obj(r)?.providerId, obj(r)?.modelId]);
    for (const list of ["providerModelRules", "manualProviderModelRules"] as const) {
      const rules = mrc[list];
      if (!Array.isArray(rules)) {
        issues.push(`modelConfigRules.${list} is required and must be a list`);
        continue;
      }
      rules.forEach((r, i) => {
        const at = `${list}[${i}]`;
        const rule = obj(r);
        if (!rule) return void issues.push(`${at}: not an object`);
        strictKeys(rule, KEYS.modelRule, at);
        for (const k of ["modelId", "providerId"] as const) if (typeof rule[k] !== "string" || rule[k] === "") issues.push(`${at}.${k} is required`);
        const mc = obj(rule.config);
        if (!mc) return void issues.push(`${at}.config is required`);
        strictKeys(mc, KEYS.modelConfig, `${at}.config`);
        const props = obj(mc.properties);
        if (props) {
          strictKeys(props, KEYS.properties, `${at}.config.properties`);
          if (props.contextWindow !== undefined && (!Number.isInteger(props.contextWindow) || (props.contextWindow as number) <= 0)) issues.push(`${at}.config.properties.contextWindow must be a positive integer`);
        }
        const specs = obj(mc.optionSpecs);
        if (specs) strictKeys(specs, KEYS.optionSpecs, `${at}.config.optionSpecs`);
        // A manual rule follows the schema `u8` (a strict, narrower form): `enabled` is optional (a boolean or null), the rest is required. A provider rule may be sparse.
        if (list === "manualProviderModelRules") {
          if ("enabled" in mc && mc.enabled !== null && typeof mc.enabled !== "boolean") issues.push(`${at}.config.enabled must be a boolean or null`);
          if (!props) issues.push(`${at}.config.properties is required`);
          else {
            const pAt = `${at}.config.properties`;
            for (const k of Object.keys(props)) if (!KEYS.manualProperties.includes(k as never)) issues.push(`${pAt}: key "${k}" is not allowed in a manual rule`);
            if (!Number.isInteger(props.contextWindow) || (props.contextWindow as number) <= 0) issues.push(`${pAt}.contextWindow is required (a positive integer)`);
            for (const k of ["supportsJsonSchemaOutput", "supportsNativeWebSearch", "supportsMidConversationSystem"]) if (typeof props[k] !== "boolean") issues.push(`${pAt}.${k} is required (a boolean)`);
            const input = obj(props.inputFormat);
            if (!input) issues.push(`${pAt}.inputFormat is required`);
            else {
              for (const k of Object.keys(input)) if (!KEYS.manualInput.includes(k as never)) issues.push(`${pAt}.inputFormat: key "${k}" is not allowed in a manual rule`);
              for (const k of KEYS.manualInput) if (typeof input[k] !== "boolean") issues.push(`${pAt}.inputFormat.${k} is required (a boolean)`);
            }
          }
          if (!specs) issues.push(`${at}.config.optionSpecs is required`);
          else {
            const level = obj(specs.reasoningLevel);
            const lAt = `${at}.config.optionSpecs.reasoningLevel`;
            if (!level) issues.push(`${lAt} is required`);
            else {
              for (const k of Object.keys(level)) if (!KEYS.manualReasoning.includes(k as never)) issues.push(`${lAt}: unknown key "${k}"`);
              const values = level.values;
              if (!Array.isArray(values) || values.length === 0 || values.some((v) => typeof v !== "string" || v.trim() === "")) issues.push(`${lAt}.values must be a non-empty list of non-empty strings`);
              else if (new Set(values).size !== values.length) issues.push(`${lAt}.values must not repeat a value`);
              if (typeof level.map !== "string" || level.map.trim() === "") issues.push(`${lAt}.map is required (a non-empty option map)`);
              else if (!mapMayReturnObject(level.map)) issues.push(`${lAt}.map must return a JSON object`);
            }
            const max = obj(specs.maxOutputTokens);
            const mAt = `${at}.config.optionSpecs.maxOutputTokens`;
            if (!max) issues.push(`${mAt} is required`);
            else {
              for (const k of Object.keys(max)) if (!KEYS.manualMax.includes(k as never)) issues.push(`${mAt}: key "${k}" is not allowed in a manual rule`);
              if (!Number.isInteger(max.max) || (max.max as number) <= 0) issues.push(`${mAt}.max is required (a positive integer)`);
            }
          }
        }
      });
    }
    if (Array.isArray(mrc.providerModelRules) && Array.isArray(mrc.manualProviderModelRules)) {
      const have = new Set(mrc.providerModelRules.map(keyOf));
      mrc.manualProviderModelRules.forEach((r, i) => {
        if (have.has(keyOf(r))) issues.push(`manualProviderModelRules[${i}] repeats a provider model rule`);
      });
    }
  }
  const sel = obj(config.defaultModelSelection);
  if (sel) strictKeys(sel, KEYS.selection, "defaultModelSelection");
  return issues;
}
