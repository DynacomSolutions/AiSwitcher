/** Routes of the Identities page. Content identity is a path segment (history push); filters stay in the query string. Pure. */

export const IDENTITIES_PATH = "/identities";

/** The sort values of the Identities page (`ACCOUNT_SORTS` in `url.ts`, repeated here so this file stays free of imports). */
const PAGE_SORTS = ["name", "attention", "usage", "expires", "reset"] as const;

/** Where one account opens: `/identities/<provider>/<identity>`. */
export function accountPath(provider: string, name: string): string {
  return `${IDENTITIES_PATH}/${encodeURIComponent(provider)}/${encodeURIComponent(name)}`;
}

/** Where one pool opens: `/identities/pools/<provider>/<pool>`. */
export function poolPath(provider: string, pool: string): string {
  return `${IDENTITIES_PATH}/pools/${encodeURIComponent(provider)}/${encodeURIComponent(pool)}`;
}

export type AccountRoute =
  | { kind: "list" }
  | { kind: "account"; provider: string; name: string }
  | { kind: "pool"; provider: string; pool: string };

const decode = (segment: string): string | null => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

/** Reads the splat of `identities/*`. Anything that is not a detail route is the list. */
export function parseAccountRoute(splat: string | undefined): AccountRoute {
  const parts = (splat ?? "").split("/").filter((s) => s !== "").map(decode);
  if (parts.some((p) => p === null)) return { kind: "list" };
  const [a, b, c] = parts as string[];
  if (a === "pools" && parts.length === 3 && b && c) return { kind: "pool", provider: b, pool: c };
  if (a !== "pools" && parts.length === 2 && a && b) return { kind: "account", provider: a, name: b };
  return { kind: "list" };
}

/** The view the page shows behind a detail. A pool address always sits on the Pools view; others keep the chosen view. */
export function viewBehindDetail<V extends string>(route: AccountRoute, chosen: V): V | "pools" {
  return route.kind === "pool" ? "pools" : chosen;
}

/** The provider a legacy Limits tab named, as a tool name. The old tabs used upstream provider names. */
const LEGACY_PROVIDER: Record<string, string> = { anthropic: "claude", openai: "codex", xai: "grok", google: "gemini", "aws-bedrock": "codex" };
/** The tool name of a provider name from an old link (`openai` is `codex`). A tool name stays as it is. */
export const toolForProvider = (provider: string): string => LEGACY_PROVIDER[provider] ?? provider;

/** The sort keys of the old Auth page that still have a meaning here. */
const LEGACY_SORT: Record<string, string> = { tool: "name", identity: "name", state: "attention", expires: "expires" };

/** The sort of an old link as the Identities page writes it: an old Auth key is mapped, a page value stays, an unknown value goes. */
function sortOf(raw: string | null): string | undefined {
  return LEGACY_SORT[raw ?? ""] ?? ((PAGE_SORTS as readonly string[]).includes(raw ?? "") ? raw! : undefined);
}

/**
 * Where an old link goes. Returns null for a path the redirect does not own.
 * `/limits` and `/auth` become `/identities`; `/limits/<provider>` becomes `/identities?provider=<tool>`;
 * `/limits/pools/<tool>/<pool>` becomes `/identities/pools/<tool>/<pool>`. A query string that still means something stays
 * (`reset`, and the filters `q`, `sort`, `status` and `view` of the old Auth page where they match).
 */
export function legacyRedirect(pathname: string, search: string): string | null {
  const parts = pathname.split("/").filter((s) => s !== "");
  const params = new URLSearchParams(search);
  const finish = (path: string, keep: (key: string) => boolean, extra: Record<string, string> = {}): string => {
    const out = new URLSearchParams();
    for (const [key, value] of params) if (keep(key)) out.set(key, value);
    for (const [key, value] of Object.entries(extra)) out.set(key, value);
    const text = [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v).replace(/%2C/gi, ",")}`).join("&");
    return text ? `${path}?${text}` : path;
  };
  if (parts[0] === "auth" && parts.length === 1) {
    // The old Auth page called its filters `tool` and `state` (all, attention, ok).
    const state = params.get("state");
    const sort = sortOf(params.get("sort"));
    return finish(IDENTITIES_PATH, (k) => k === "q", {
      ...(params.get("tool") ? { provider: params.get("tool")! } : {}),
      ...(state === "attention" ? { status: "attention" } : state === "ok" ? { status: "ok" } : {}),
      ...(sort ? { sort } : {}),
    });
  }
  if (parts[0] !== "limits") return null;
  const keepSort = (k: string) => k === "q" || (k === "sort" && sortOf(params.get("sort")) !== undefined);
  if (parts.length === 1) return finish(IDENTITIES_PATH, keepSort);
  if (parts[1] === "pools" && parts.length === 4) return finish(`${IDENTITIES_PATH}/pools/${parts[2]}/${parts[3]}`, (k) => k === "reset");
  if (parts.length === 2) {
    const tab = decode(parts[1]!) ?? "";
    if (tab === "overview") return finish(IDENTITIES_PATH, keepSort);
    return finish(IDENTITIES_PATH, keepSort, { provider: LEGACY_PROVIDER[tab] ?? tab });
  }
  return finish(IDENTITIES_PATH, () => false);
}
