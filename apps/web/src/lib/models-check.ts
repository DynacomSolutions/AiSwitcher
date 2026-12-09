import { boolField, sortedListField, writeUrlState } from "./url-state-core";
import type { ModelsCheckApp, ModelsCheckEntry, ModelsIndexRow, ModelsList, ModelsStage } from "../types/api";

/** Pure model of the Models page: the filters in the URL, what they keep and the text of a stage. */

export const MODELS_PATH = "/models";
/** The detail page of one identity or pool. The id is `<provider>.<identity>` or `pool.<provider>`. */
export const modelsPath = (id: string): string => `${MODELS_PATH}/${encodeURIComponent(id)}`;

export const MODELS_PROVIDERS = ["claude", "codex", "kimi", "grok", "zai", "opencode", "gemini", "subq", "bedrock", "grokbuild", "localllm", "basalt"] as const;
export const MODELS_PROVIDER_LABELS: Record<(typeof MODELS_PROVIDERS)[number], string> = {
  claude: "Claude",
  codex: "Codex",
  kimi: "Kimi",
  grok: "Grok",
  zai: "Z.AI",
  opencode: "OpenCode",
  gemini: "Gemini",
  subq: "SubQ",
  bedrock: "AWS Bedrock",
  grokbuild: "Grok Build",
  localllm: "Local LLM",
  basalt: "Basalt",
};

/** Everything the Models page keeps in the query string. Providers and apps are lists. An old single value still reads. */
export const MODELS_SCHEMA = {
  provider: sortedListField(MODELS_PROVIDERS),
  diff: boolField(false),
  app: sortedListField(),
};

export interface ModelsFilters {
  /** Providers to keep. Empty means all. */
  provider: string[];
  /** Only identities, pools and apps whose lists differ or fail. */
  diff: boolean;
  /** App names to keep on a detail page. Empty means all. */
  app: string[];
}

export const EMPTY_MODELS_FILTERS: ModelsFilters = { provider: [], diff: false, app: [] };

export const hasModelsFilters = (f: ModelsFilters): boolean => f.provider.length > 0 || f.diff || f.app.length > 0;

/** The query string (with its `?`, or empty) that a link between the index and a detail page keeps. */
export function modelsLinkSearch(f: ModelsFilters): string {
  const text = writeUrlState(MODELS_SCHEMA, { ...EMPTY_MODELS_FILTERS, provider: f.provider, diff: f.diff }).toString();
  return text ? `?${text}` : "";
}

export function filterIndexRows(rows: readonly ModelsIndexRow[], f: ModelsFilters): ModelsIndexRow[] {
  return rows.filter((r) => (f.provider.length === 0 || f.provider.includes(r.provider)) && (!f.diff || r.mismatches > 0 || !r.upstreamOk));
}

export function filterApps(apps: readonly ModelsCheckApp[], f: ModelsFilters): ModelsCheckApp[] {
  return apps.filter((a) => (f.app.length === 0 || f.app.includes(a.app)) && (!f.diff || (a.verdict !== "match" && a.verdict !== "revoked")));
}

export const STAGE_LABELS: Record<ModelsStage["stage"], string> = {
  credential: "Login found",
  upstream: "Provider request",
  parse: "Models parsed",
  union: "Pool union",
  route: "App route",
};

/** What the index says when the provider read stopped at a stage. */
export const STAGE_FAILED_LABELS: Record<ModelsStage["stage"], string> = {
  credential: "No usable login",
  upstream: "Provider request failed",
  parse: "Not a model list",
  union: "No pool member answered",
  route: "App route failed",
};

/** The cause under a failed provider read on the index: "HTTP 400: Missing client_version", or the stage label alone when there is no detail. */
export function failureCause(row: Pick<ModelsIndexRow, "upstreamFailedStage" | "upstreamFailedStatus" | "upstreamFailedDetail">): string {
  const label = STAGE_FAILED_LABELS[row.upstreamFailedStage ?? "upstream"];
  const status = row.upstreamFailedStatus !== undefined ? `HTTP ${row.upstreamFailedStatus}` : "";
  const detail = row.upstreamFailedDetail?.trim() ?? "";
  const cause = [status, detail].filter(Boolean).join(": ");
  return cause ? `${label}: ${cause}` : label;
}

export const VERDICT_LABELS: Record<ModelsCheckApp["verdict"], string> = {
  match: "Match",
  diff: "Differs",
  app_error: "App error",
  upstream_error: "Provider error",
  revoked: "Revoked",
};

/** The first stage that failed, or undefined when every stage passed. */
export const failedStage = (list: ModelsList): ModelsStage | undefined => list.stages.find((s) => !s.ok);

/** One short line that says where a list stops: "App route: 403 forbidden", or "5 models" when it works. */
export function listSummary(list: ModelsList): string {
  const bad = failedStage(list);
  if (!bad) return `${list.models.length} ${list.models.length === 1 ? "model" : "models"}`;
  const code = bad.status !== undefined ? `${bad.status} ` : "";
  return `${STAGE_LABELS[bad.stage]}: ${code}${(bad.errorClass ?? "failed").replace(/_/g, " ")}`;
}

/**
 * The text for a list that could not be read: "Not available: app route failed (403)". A column that holds this text is unknown, not empty,
 * so it never reads as "None" and never counts as a match. Undefined when the list was read.
 */
export function unavailableNote(list: ModelsList): string | undefined {
  const bad = failedStage(list);
  if (list.ok && !bad) return undefined;
  if (!bad) return "Not available: the list was not read";
  const why = bad.status !== undefined ? ` (${bad.status})` : bad.errorClass ? ` (${bad.errorClass.replace(/_/g, " ")})` : "";
  return `Not available: ${STAGE_FAILED_LABELS[bad.stage].toLowerCase()}${why}`;
}

/** What each column of one app card shows. Undefined means the list is known (it may be empty). */
export function appColumnNotes(app: ModelsCheckApp, upstream: ModelsList): { provider?: string; gateway?: string; missing?: string } {
  const provider = unavailableNote(upstream);
  const gateway = app.verdict === "revoked" ? undefined : unavailableNote(app.list);
  // The missing list needs both sides. The note names the side that failed; the app route comes first, as it is the one this card is about.
  const missing = gateway ?? provider;
  return { ...(provider ? { provider } : {}), ...(gateway ? { gateway } : {}), ...(missing ? { missing } : {}) };
}

export const entryHasProblem = (e: ModelsCheckEntry): boolean => e.mismatches > 0 || !e.upstream.ok;

/** Model list reads go to the providers: the page asks once a minute, as the gateway keeps its own 30 second cache. */
export const MODELS_POLL_MS = 60_000;
