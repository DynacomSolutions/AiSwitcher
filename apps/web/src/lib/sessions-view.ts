import { expandSelection, type AccountTree } from "./account-tree";
import { enumField, numberEnumField, sortedListField } from "./url-state-core";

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
  provider: sortedListField(),
  tool: sortedListField(),
  identity: sortedListField(),
  pool: sortedListField(),
  view: enumField(SESSION_VIEWS, "active"),
  show: enumField(["", "all"] as const, ""),
  days: numberEnumField(SESSION_DAY_OPTIONS, SESSION_DEFAULT_DAYS),
  /** Session ids whose fold differs from the default of their section. */
  flip: sortedListField(),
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

/* ---- counts, one per source ---- */

/** What the filter bar says about one source. `loaded` is false until that source answered. */
export interface SourceCount {
  loaded: boolean;
  /** A failed read. Never shown as a zero. */
  failed?: boolean;
  total: number;
  live: number;
  /** The source cut its list, so the count is a floor. */
  truncated?: boolean;
}

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/**
 * The count line of the filter bar: one honest count for each source, never a sum and never a count of one source
 * next to the rows of another. A source that has not answered adds nothing. The gateway ledger is the list of every node. The
 * local transcripts are the files of the machine the console runs on, and a pod has none.
 */
export function sourceCountText(gateway: SourceCount, local: SourceCount): string {
  const parts: string[] = [];
  if (gateway.loaded) {
    const { failed, total, live, truncated } = gateway;
    parts.push(failed ? "Gateway: unavailable" : `Gateway: ${truncated ? "at least " : ""}${plural(total, "session", "sessions")}${live > 0 ? `, ${live} active` : ""}`);
  }
  if (local.loaded) {
    const { failed, total, live } = local;
    parts.push(failed ? "This node: unavailable" : total === 0 ? "This node: no local transcripts" : `This node: ${plural(total, "session", "sessions")}${live > 0 ? `, ${live} live` : ""}`);
  }
  return parts.join(" · ");
}

/** The count of a list of gateway rows: the rows that show, not the total of the unfiltered answer. */
export function gatewayCount(rows: readonly { active: boolean }[] | undefined, truncated: boolean, failed: boolean): SourceCount {
  if (!rows && !failed) return { loaded: false, total: 0, live: 0 };
  return { loaded: true, failed, total: rows?.length ?? 0, live: rows?.filter((r) => r.active).length ?? 0, truncated };
}

/** Why the Window filter does nothing right now, or null when it works. */
export function windowDisabledReason(view: "active" | "all"): string | null {
  return view === "active" ? "The window has no effect while only active sessions show. Active means a request in the last 10 minutes. Turn off Active only to pick a window." : null;
}

/** The `provider` and `identity` lists that the server reads take, as comma lists. */
export function serverLists(providers: readonly string[], tokens: readonly string[]): { provider: string; identity: string } {
  return { provider: providers.join(","), identity: tokens.join(",") };
}

/* ---- transcript column ---- */

/** The ledger names a session by the client session id, which is the parent id for a Claude subagent. */
export const ledgerKeyOf = (sessionId: string): string => sessionId.split("/")[0]!;

export interface ArchiveRef {
  node: string;
  tool: string;
  identity: string;
  projectKey: string;
  sessionId: string;
  generation: number;
}

/** The archive copy of a gateway session, newest first. Null when the archive holds none. */
export function archiveFor(sessionId: string, provider: string, archive: readonly (ArchiveRef & { lastEventAt?: string | null })[]): ArchiveRef | null {
  const hits = archive.filter((a) => ledgerKeyOf(a.sessionId) === sessionId);
  if (hits.length === 0) return null;
  const best = hits.find((a) => a.tool === provider) ?? hits[0]!;
  return { node: best.node, tool: best.tool, identity: best.identity, projectKey: best.projectKey, sessionId: best.sessionId, generation: best.generation };
}

/** The value of the `archive` address parameter that opens one archived transcript. */
export const archiveParam = (t: ArchiveRef): string => JSON.stringify([t.node, t.tool, t.identity, t.projectKey, t.sessionId, t.generation]);

export type ArchiveState = "loading" | "off" | "failed" | "ready";

/** The one line above the table that says what the Transcript column can and cannot show. */
export function transcriptColumnNote(state: ArchiveState, archived: number, rows: number): string {
  if (state === "loading") return "";
  if (state === "off") return "The transcript archive is off, so no transcript can be read here.";
  if (state === "failed") return "The transcript archive did not answer, so no transcript can be linked now.";
  if (rows === 0) return "";
  if (archived === 0) return "The gateway ledger does not say which node holds a transcript. None of these sessions is in the archive yet.";
  return archived === rows ? "" : `${archived} of ${rows} sessions are in the transcript archive. The others have not been shipped yet.`;
}
