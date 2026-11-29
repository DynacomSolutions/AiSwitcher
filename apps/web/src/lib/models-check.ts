import type { ModelsCheckApp, ModelsCheckEntry, ModelsIndexRow, ModelsList, ModelsStage } from "../types/api";

/** Pure model of the Models page: the filters in the URL, what they keep and the text of a stage. */

export const MODELS_PATH = "/models";
/** The detail page of one identity or pool. The id is `<provider>.<identity>` or `pool.<provider>`. */
export const modelsPath = (id: string): string => `${MODELS_PATH}/${encodeURIComponent(id)}`;

export const MODELS_PROVIDERS = ["claude", "codex", "kimi", "grok", "zai", "ali", "opencode", "gemini"] as const;
export const MODELS_PROVIDER_LABELS: Record<(typeof MODELS_PROVIDERS)[number], string> = {
  claude: "Claude",
  codex: "Codex",
  kimi: "Kimi",
  grok: "Grok",
  zai: "Z.AI",
  ali: "Ali",
  opencode: "OpenCode",
  gemini: "Gemini",
};

export interface ModelsFilters {
  /** One provider, or "" for all. */
  provider: string;
  /** Only identities, pools and apps whose lists differ or fail. */
  diff: boolean;
  /** One app name on a detail page, or "". */
  app: string;
}

export type ModelsFilterKey = keyof ModelsFilters;
export const EMPTY_MODELS_FILTERS: ModelsFilters = { provider: "", diff: false, app: "" };
/** The URL of a view is always written in this key order. */
const KEYS: readonly ModelsFilterKey[] = ["provider", "diff", "app"];

/** Reads the filters from the address. An unknown provider is ignored, so a bad link shows the whole list. */
export function readModelsFilters(params: URLSearchParams): ModelsFilters {
  const provider = params.get("provider") ?? "";
  return {
    provider: (MODELS_PROVIDERS as readonly string[]).includes(provider) ? provider : "",
    diff: params.get("diff") === "1",
    app: params.get("app")?.trim() ?? "",
  };
}

export function modelsSearch(filters: ModelsFilters): URLSearchParams {
  const out = new URLSearchParams();
  for (const key of KEYS) {
    if (key === "diff") {
      if (filters.diff) out.set("diff", "1");
    } else if (filters[key]) out.set(key, filters[key] as string);
  }
  return out;
}

/** The address query after one filter changes. Other keys of the address stay. */
export function withModelsFilter(params: URLSearchParams, key: ModelsFilterKey, value: string | boolean): URLSearchParams {
  const next = readModelsFilters(params);
  const merged: ModelsFilters = { ...next, [key]: value } as ModelsFilters;
  return modelsSearch(merged);
}

export const hasModelsFilters = (f: ModelsFilters): boolean => f.provider !== "" || f.diff || f.app !== "";

/** True when the address is not in the form `modelsSearch` writes, so the page can replace it. */
export function needsCanonicalModelsSearch(params: URLSearchParams): boolean {
  return modelsSearch(readModelsFilters(params)).toString() !== params.toString();
}

export function filterIndexRows(rows: readonly ModelsIndexRow[], f: ModelsFilters): ModelsIndexRow[] {
  return rows.filter((r) => (f.provider === "" || r.provider === f.provider) && (!f.diff || r.mismatches > 0 || !r.upstreamOk));
}

export function filterApps(apps: readonly ModelsCheckApp[], f: ModelsFilters): ModelsCheckApp[] {
  return apps.filter((a) => (f.app === "" || a.app === f.app) && (!f.diff || (a.verdict !== "match" && a.verdict !== "revoked")));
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
