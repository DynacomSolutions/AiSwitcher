import { expandSelection, type AccountTree } from "./account-tree";
import { enumField, listField, numberEnumField } from "./url-state-core";

/**
 * Pure model of the Sessions page: the URL schema, the old query keys and the filter. No React and no alias imports,
 * so unit tests run in plain bun.
 */

export const SESSION_DAY_OPTIONS = [1, 7, 30, 90] as const;
export type SessionDays = (typeof SESSION_DAY_OPTIONS)[number];
export const SESSION_DEFAULT_DAYS: SessionDays = 30;
export const SESSION_VIEWS = ["active", "all"] as const;

/**
 * Everything the Sessions page keeps in the query string. `tool` is the old key of `provider` and `show=all` is the old
 * form of `view=all`: both still read. `identity` holds tree tokens (`<provider>.<name>`) or, in an old link, a bare name.
 * The open chat is a path segment, not here. `flip` lists the folded or opened session rows.
 */
export const SESSIONS_SCHEMA = {
  provider: listField(),
  tool: listField(),
  identity: listField(),
  pool: listField(),
  view: enumField(SESSION_VIEWS, "active"),
  show: enumField(["", "all"] as const, ""),
  days: numberEnumField(SESSION_DAY_OPTIONS, SESSION_DEFAULT_DAYS),
  /** Session ids whose fold differs from the default of their section. */
  flip: listField(),
};

export interface SessionsState {
  provider: string[];
  tool: string[];
  identity: string[];
  pool: string[];
  view: "active" | "all";
  show: "" | "all";
  days: SessionDays;
  flip: string[];
}

/** The state with the old keys folded in: `tool` into `provider`, `show=all` into `view=all`. */
export function normaliseSessions(state: SessionsState): SessionsState {
  const provider = state.provider.length > 0 ? state.provider : state.tool;
  const view = state.view === "all" || state.show === "all" ? "all" : "active";
  return { ...state, provider, tool: [], view, show: "" };
}

/** A filter over the pair (provider, identity name). Tokens with a dot name one provider and one identity. A bare token matches the name. */
export function sessionMatcher(
  state: Pick<SessionsState, "provider" | "identity" | "pool">,
  tree: AccountTree | undefined,
): (provider: string, identity: string) => boolean {
  const tokens = new Set(state.identity);
  if (tree) for (const token of expandSelection(tree, { identity: [], pool: state.pool })) tokens.add(token);
  const providers = new Set(state.provider);
  const wantsPool = state.pool.length > 0;
  return (provider, identity) => {
    if (providers.size > 0 && !providers.has(provider)) return false;
    if (tokens.size === 0) return !wantsPool || tree === undefined;
    return tokens.has(`${provider}.${identity}`) || tokens.has(identity);
  };
}

/** The one value that a single-valued server read can take, or "" to read everything and filter here. */
export function singleServerValue(values: readonly string[]): string {
  return values.length === 1 ? values[0]! : "";
}

/** The chat of a session as one path segment: `tool:identity:id`, encoded. */
export const chatSegment = (tool: string, identity: string, id: string): string => encodeURIComponent(`${tool}:${identity}:${id}`);

/** Read the chat target of a path segment or of the old `?chat=` value. A value without three parts is no chat. */
export function parseChatSegment(raw: string | null | undefined): { tool: string; identity: string; id: string } | null {
  if (!raw) return null;
  const [tool = "", identity = "", ...rest] = raw.split(":");
  const id = rest.join(":");
  return tool && identity && id ? { tool, identity, id } : null;
}

/** The fold of one row: the default of its section, turned over when the row is in `flip`. */
export const isFolded = (id: string, byDefault: boolean, flip: ReadonlySet<string>): boolean => (flip.has(id) ? !byDefault : byDefault);

/**
 * The flip list after "expand all" or "collapse all" on one section. `rows` hold each row with children and its default
 * fold. A row is in the list only when its default differs from the wanted fold. Ids of other sections stay.
 */
export function flipAfterSetAll(flip: readonly string[], rows: readonly { id: string; folded: boolean }[], fold: boolean): string[] {
  const mine = new Set(rows.map((r) => r.id));
  return [...flip.filter((id) => !mine.has(id)), ...rows.filter((r) => r.folded !== fold).map((r) => r.id)];
}
