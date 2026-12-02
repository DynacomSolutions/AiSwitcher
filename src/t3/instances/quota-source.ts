import { createHash } from "node:crypto";

/**
 * The T3 Code usage limit source for Gemini (docs/agents/gateway.md, "T3 Limits tab for Gemini").
 *
 * T3 shows a Limits row for a provider instance only when a reader exists for its driver (Grok, OpenCode, Claude, Codex). The Gemini
 * entry is an ACP entry behind the AIS relay, so T3 has no reader for it. T3's generic `http` usage limit source does the job: T3 sends
 * `GET <url>` with a bearer key and reads the quota body that the gateway serves at `/t3/quota` (src/gateway/admin-t3-quota.ts).
 * The key is the derived t3-instances token (read-only, scoped); never an admin token, never a provider credential.
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);

/** The id of the source in T3's `usageLimitSources`. Only this id is ours. */
export const GEMINI_QUOTA_SOURCE_ID = "ais-gateway-gemini";
export const GEMINI_QUOTA_SOURCE_LABEL = "Gemini (AIS gateway)";
/** The name of the file (in the gateway folder) that holds the hash of the key T3 has read. T3 may blank a secret in settings.json after it reads it. */
export const GEMINI_QUOTA_MARKER = ".gemini-quota-source-sha";

export interface GeminiQuotaSource {
  /** The gateway admin base, no trailing slash. */
  adminUrl: string;
  /** The derived t3-instances token. */
  key: string;
}

export const geminiQuotaUrl = (adminUrl: string): string => `${adminUrl.replace(/\/+$/, "")}/t3/quota?provider=gemini`;
export const quotaKeyHash = (key: string): string => createHash("sha256").update(key).digest("hex");

export interface QuotaSourcePlan {
  /** True when settings.json must change. */
  change: boolean;
  /** The whole `usageLimitSources` value to write. Only set when `change` is true. */
  next?: Json;
  /** What differs, for the run report. Never holds the key. */
  detail?: string;
}

/**
 * Compares the entry in `settings.usageLimitSources` with the wanted one. The user's own label and `enabled` flag stay.
 * The key counts as current when the file holds the same key, or when the marker holds the hash of this key (T3 blanked it after reading).
 */
export function planQuotaSource(settings: Json, wanted: GeminiQuotaSource, markerHash: string | undefined): QuotaSourcePlan {
  const sources = obj(settings.usageLimitSources) ?? {};
  const existing = obj(sources[GEMINI_QUOTA_SOURCE_ID]);
  const url = geminiQuotaUrl(wanted.adminUrl);
  const keyKnown = existing !== undefined && (existing.managementKey === wanted.key || markerHash === quotaKeyHash(wanted.key));
  const problems: string[] = [];
  if (!existing) problems.push("missing");
  else {
    if (existing.kind !== "http") problems.push("kind");
    if (existing.url !== url) problems.push("url");
    if (!keyKnown) problems.push("key");
  }
  if (problems.length === 0) return { change: false };
  const entry: Json = {
    ...existing,
    kind: "http",
    label: typeof existing?.label === "string" && existing.label !== "" ? existing.label : GEMINI_QUOTA_SOURCE_LABEL,
    url,
    managementKey: wanted.key,
    enabled: existing?.enabled === false ? false : true,
  };
  return { change: true, next: { ...sources, [GEMINI_QUOTA_SOURCE_ID]: entry }, detail: problems.join(", ") };
}

/** Removes only our entry from `usageLimitSources`, for a run whose plan holds no Gemini app. Other sources stay. Undefined when ours is absent. */
export function planQuotaSourceRemoval(settings: Json): Json | undefined {
  const sources = obj(settings.usageLimitSources);
  if (!sources || !(GEMINI_QUOTA_SOURCE_ID in sources)) return undefined;
  const { [GEMINI_QUOTA_SOURCE_ID]: _gone, ...rest } = sources;
  return rest;
}
