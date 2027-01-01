// Tab ownership: Map<sessionId, {groupId, tabIds}>, one Chrome tab group per agent session.
import { CHAT_PALETTE } from "../shared/chat-palette.ts";
import { groupTitle, isFallbackLabel, isProvisionalTitle } from "../shared/group-title.ts";
import { UnsupportedApiError } from "./chrome-api.ts";
import type { ChromeApi, GroupColor, TabInfo } from "./chrome-api.ts";

/** `adopted` is the subset of `tabIds` the session did not create itself (adopt_tab, or tabs opened inside a user-granted group): they outlive it. */
export interface SessionTabs { groupId: number; tabIds: Set<number>; adopted: Set<number>; identity: string; label: string; /** Stable chat id from the shim (T3 thread id), the same across compaction. Absent for an older shim. */ chatId?: string; /** Chat id of the ROOT T3 thread. Sessions of one identity and one root share one tab group. */ rootChatId?: string; chat?: true; color?: string; /** Tabs of a group the user approved with request_group: never closed and never ungrouped by the session. */ approved?: Set<number>; }
export interface SessionRef { id: string; identity: string; label: string; chatId?: string; rootChatId?: string; chat?: true; color?: string }

const SESSIONS_KEY = "sessions";
const LAST_CALLS_KEY = "lastCalls";
/** First start of this browser run, in chrome.storage.session: a service worker restart reuses it, so the relink window never restarts. */
const RUN_STARTED_KEY = "runStartedAt";
const GRANTS_KEY = "grants";
const USER_HOLDS_KEY = "userHolds";
const POPUPS_KEY = "popupTabs";
/** Sibling interest in reused tabs, in the session storage. */
const INTERESTS_KEY = "tabInterests";
const HANDOVER_KEY = "handover";
const CHAT_LINKS_KEY = "chatLinks";
const SAVED_KEY = "savedGroups";
const AGENTS_KEY = "agentGroups";
/** A group record that nobody refreshed for this long is dropped at load. */
const AGENT_MAX_AGE_MS = 14 * 24 * 3_600_000;
/** After a start, tabs that finish loading may complete a relink for this long (a browser restores tabs lazily). */
const RELINK_WINDOW_MS = 10 * 60_000;
const RELINK_DEBOUNCE_MS = 400;
/**
 * A holder session that made no call for this long, and has no call running, no longer blocks a new session of the same chat. A restart of the agent
 * (for example after context compaction) gives a new session id within minutes, long before SESSION_END_MS.
 */
export const HOLDER_LIVE_MS = 10 * 60_000;
/** The call time of a session is written to the session storage at most this often. */
const CALL_STORE_MS = 30_000;
/** Tab changes in a saved group are written to its snapshot after this quiet time, so closing a whole group never shrinks the snapshot tab by tab. */
const SAVED_REFRESH_MS = 1500;
/** A snapshot only shrinks when the group is still alive this long after the first refresh that saw the shrink. */
const SHRINK_COMMIT_MS = 10_000;
/** A handover older than this is from an earlier browser run: tab ids no longer mean anything. */
const HANDOVER_MAX_AGE_MS = 5 * 60_000;
/** No call for this long: the session is treated as ended, its grants are revoked and it is dropped when it holds no tabs. */
export const SESSION_END_MS = 30 * 60_000;
/** A removal and a replacement of the same tab id that arrive within this time belong together. */
const REPLACE_WINDOW_MS = 2000;
const KNOWN_TABS_MAX = 2000;
const COLORS: GroupColor[] = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

/** Stable colour per identity: FNV-1a hash into the palette. */
export function colorForIdentity(identity: string): GroupColor {
  let h = 0x811c9dc5;
  for (let i = 0; i < identity.length; i++) h = Math.imul(h ^ identity.charCodeAt(i), 0x01000193) >>> 0;
  return COLORS[h % COLORS.length]!;
}

export type RequestCheck = { ok: true; already: boolean; title: string; tabCount: number; tabIds: number[]; /** Another session made or holds this group. */ shared: boolean; /** allowClose was asked, but a tab may hold an earlier approval that could not be matched: every tab stays approved. */ allowCloseSkipped?: true } | { ok: false; code: "forbidden_tab" | "bad_args"; message: string };
/** `dialog`: a JavaScript dialog is open. `user`: the agent marked the tab with wait_for_user (sign-in, 2FA, CAPTCHA, manual input). */
export type UserHoldReason = "dialog" | "user";
/** What waits on a held tab. A tab can have both. `identity` and `rootChatId` are the holder's, kept after the session ends so only the same identity and root can release it. */
export interface UserHold { sessionId: string; identity: string; rootChatId?: string; at: number; dialog: boolean; user: boolean; note?: string }
/** A session of a root that reused a tab another session of the root made. It keeps the tab open until that session ends explicitly, however long it stays quiet. Never read for liveness. */
export interface TabInterest { sessionId: string; identity: string; label: string; chatId?: string; rootChatId: string }
export type GrantResult = "ok" | "no_session" | "no_group" | "in_use";

/** One tab of a saved group. `split` is a pair label (1, 2, ...) shared by the two tabs of a split view; absent when the tab is not in one. */
export interface SavedTab { url: string; title: string; split?: number }
/**
 * What the saving chat owned in a saved group, per tab. `owned`: the tab belongs to the chat that held the group (a tab the user dragged in does not).
 * `approved`: the user approved the tab with request_group, so no session closes or ungroups it.
 */
export interface SavedFlag { owned: boolean; approved: boolean }
/** A named tab group that outlives the agent session. `groupId` is -1 while the group is closed. `tabIds` are the live tab ids, used to check that a group id still means this group. */
export interface SavedGroup { name: string; title: string; color: GroupColor; groupId: number; identity: string; tabIds: number[]; tabs: SavedTab[]; /** One entry per `tabIds` entry, same order, so it survives a relink. Absent in older entries: nothing is known to be owned and every tab counts as approved. */ flags?: SavedFlag[]; /** The session that last held the group: it regains the grant after idling out. */ holder?: string; /** The chat (session label) that saved the group. A later session of the same identity and chat regains the group. Absent in entries from older versions. */ label?: string; /** Stable chat id of the saving chat. When the entry and the caller both have one, they must match. Absent in older entries: the label rule alone applies. */ chatId?: string; /** Root T3 thread of the saving chat. When both the entry and the caller have one, they must match. */ rootChatId?: string }
/** One tab of an agent group record. `owned` is false for a tab that sits in the group but never belonged to the session (a tab the user added). */
export interface AgentTab { id: number; url: string; adopted: boolean; owned: boolean; /** A tab of a group the user approved with request_group: no session of the chat closes or ungroups it. */ approved?: true; /** The agent marked the tab with wait_for_user. Only this flag is stored: no note, no extra URL. After a browser restart the tab ids change and chrome.storage.session is gone, so the flag is the only thing that can protect the tab. */ hold?: true }
/** A group that an agent session created. It outlives the session and the browser run, and stays with the chat (identity plus label). */
export interface AgentGroup { identity: string; label: string; title: string; color: GroupColor; groupId: number; tabs: AgentTab[]; /** The session that last held the group. */ holder: string; /** Stable chat id of the holder (T3 thread id). Two chats with one label never share a record when both have an id. */ chatId?: string; /** Root T3 thread of the holder. Two roots with one label never share a record when both have a root. */ rootChatId?: string; /** The session ended explicitly while a tab waited for the user: only the wait_for_user flags remain. Such a record only protects. It never grants a session a group, a tab, an owner flag or a chat link, and it holds no chat id. It is deleted when no flagged tab is left. */ holdOnly?: true; updatedAt: number }
export interface GroupOverview { groupId: number; title: string; tabCount: number; scope: "own" | "granted" | "saved" | "other"; /** Only for the own group of another session with the same identity. */ holderLabel?: string; holderLive?: boolean; /** Tabs of the group that no list in the response shows, because another session owns them. */ hiddenTabCount: number }
export type SaveResult = { ok: true; groupId: number; tabCount: number } | { ok: false; code: "bad_args" | "forbidden_tab" | "internal"; message: string };
export type OpenResult =
  | { ok: true; name: string; groupId: number; tabs: Array<{ tabId: number; url: string; splitViewId?: number }>; warnings: string[] }
  | { ok: false; code: "bad_args" | "forbidden_tab" | "internal"; message: string };
export type ForgetResult = { ok: true; wasOpen: boolean } | { ok: false; code: "bad_args" | "forbidden_tab" | "internal"; message: string };

export class TabManager {
  readonly sessions = new Map<string, SessionTabs>();
  /** User-granted tab groups: groupId -> session id. The group is never renamed, recoloured or closed by the session. */
  private readonly grants = new Map<number, string>();
  /** Expiry bookkeeping only: set by a call and by expireIdle. Never read for liveness. */
  private readonly lastSeen = new Map<string, number>();
  /** Time of the last real call of each session (call start, call end, touch, reclaim). The only input of holderLive. */
  private readonly lastCall = new Map<string, number>();
  /** Tabs the user linked to each chat session. A tab may be linked to several chats. */
  private readonly links = new Map<string, Set<number>>();

  // ---- chat links --------------------------------------------------------

  /** Replaces the link set of a chat session. */
  setChatLinks(sessionId: string, tabIds: number[], silent = false): void {
    if (tabIds.length === 0) this.links.delete(sessionId); else this.links.set(sessionId, new Set(tabIds));
    this.persist();
    if (!silent) this.linksChanged(sessionId);
  }

  /** Called with the new link set of a chat on every change. Set by the executor. */
  onLinksChanged?: (sessionId: string, tabIds: number[]) => void | Promise<void>;

  private linksChanged(sessionId: string): void {
    if (!this.onLinksChanged) return;
    try { void Promise.resolve(this.onLinksChanged(sessionId, this.chatLinks(sessionId))).catch(() => {}); } catch { /* a failing sender never breaks tab handling */ }
  }

  chatLinks(sessionId: string): number[] { return [...(this.links.get(sessionId) ?? [])]; }

  chatLinked(sessionId: string, tabId: number): boolean { return this.links.get(sessionId)?.has(tabId) ?? false; }

  /** The chat ended: its links go. */
  dropChat(sessionId: string): void {
    if (this.links.delete(sessionId)) { this.persist(); this.linksChanged(sessionId); }
  }
  /** Saved groups by name, shared by every session of this browser. Persisted in chrome.storage.local. */
  private readonly saved = new Map<string, SavedGroup>();
  /** When the call time of each session was last written to the session storage. */
  private readonly callStored = new Map<string, number>();
  private readonly opening = new Set<string>();
  private readonly shrinkSince = new Map<string, number>();
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Agent group records by identity and label, persisted in chrome.storage.local. */
  private readonly agents = new Map<string, AgentGroup>();
  private relinkTimer: ReturnType<typeof setTimeout> | undefined;
  private startedAt: number | undefined;
  /** Set while load() runs: refreshAgents waits for it, so it never writes an incomplete record list over the stored one. */
  private loadingAgents: Promise<void> | undefined;
  /** Calls in progress per session: a holder with a long call running (wait and similar) counts as live. */
  private readonly busy = new Map<string, number>();
  private reclaiming = Promise.resolve();
  /** Groups with a request_group prompt open: one pending request per group. */
  private readonly requests = new Set<number>();
  /**
   * Tabs that wait for the user (an open JavaScript dialog, for example), with the session that held each one.
   * Persisted in the session storage with the sessions, so a service worker restart keeps them (a browser restart gives
   * new tab ids and clears them). A held tab is never closed by a session end. Nothing releases it on a timer.
   */
  private readonly userHolds = new Map<number, UserHold>();
  /** tabId -> sessions of the same identity and root that reused the tab. Only an explicit end (closeSession) removes an entry, never time. Persisted with the sessions. */
  private readonly interests = new Map<number, Map<string, TabInterest>>();
  /** Tabs that a page in a session tab opened (target=_blank, window.open): never reused by tabs_create. Persisted with the sessions. */
  private readonly popups = new Set<number>();
  constructor(private readonly api: ChromeApi, private readonly now: () => number = Date.now) {
    api.tabs.onRemoved(tabId => {
      // Chrome may send onRemoved for the id that onReplaced just retired: the tab lives on under its new id.
      if (!this.recentlyReplaced(tabId)) this.forget(tabId, true);
      this.scheduleSavedRefresh();
    });
    api.tabs.onCreated(tab => this.know(tab.id));
    api.tabs.onReplaced((addedTabId, removedTabId) => this.replaced(addedTabId, removedTabId));
    api.tabGroups.onUpdated(() => this.scheduleSavedRefresh());
  }

  /** Tab ids seen in onCreated or in a query during this run, oldest first. Bounded. */
  private readonly knownTabs = new Set<number>();

  private know(id: number): void {
    this.knownTabs.delete(id);
    this.knownTabs.add(id);
    while (this.knownTabs.size > KNOWN_TABS_MAX) this.knownTabs.delete(this.knownTabs.values().next().value as number);
  }

  private async queryTabs(): Promise<TabInfo[]> {
    const all = await this.api.tabs.query();
    for (const t of all) this.know(t.id);
    return all;
  }

  // ---- saved groups ------------------------------------------------------

  /** Saved groups of this identity with their live state. A group id that no longer means the saved group (browser restart) counts as closed. */
  async savedGroups(identity?: string): Promise<Array<{ name: string; groupId: number; open: boolean; tabCount: number }>> {
    const out = [];
    for (const g of this.saved.values()) {
      if (identity !== undefined && g.identity !== identity) continue;
      const live = await this.liveTabs(g);
      out.push({ name: g.name, groupId: live ? g.groupId : -1, open: live !== undefined, tabCount: live ? live.length : g.tabs.length });
    }
    return out;
  }

  /** The saved group that an open Chrome group belongs to, or undefined. Used to keep other sessions from adopting its tabs. */
  async savedNameOfGroup(groupId: number): Promise<string | undefined> {
    if (groupId === -1) return undefined;
    for (const g of this.saved.values()) if (g.groupId === groupId && await this.liveTabs(g)) return g.name;
    return undefined;
  }

  /** True when the tab sits in an open saved group held by a session other than this one (or by none). Sync: uses the snapshot tab ids. */
  private savedHeldElsewhere(tabId: number, sessionId: string): boolean {
    for (const g of this.saved.values()) if (g.groupId !== -1 && g.tabIds.includes(tabId)) return this.grants.get(g.groupId) !== sessionId;
    return false;
  }

  /** Removes the tab ids of a saved group from every session except `keep`: the holder is the only owner. */
  private stripSavedTabs(ids: number[], keep?: string): void {
    for (const [sid, s] of this.sessions) {
      if (sid === keep) continue;
      for (const id of ids) { s.tabIds.delete(id); s.adopted.delete(id); }
    }
  }

  /** The live tabs of a saved group in strip order, or undefined when the group is closed. */
  private async liveTabs(g: SavedGroup, all?: TabInfo[]): Promise<TabInfo[] | undefined> {
    if (g.groupId === -1 || !(await this.api.tabGroups.get(g.groupId))) return undefined;
    const members = (all ?? await this.queryTabs()).filter(t => t.groupId === g.groupId);
    if (members.length === 0 || !members.some(t => g.tabIds.includes(t.id))) return undefined; // the id now belongs to another group
    return members.sort((x, y) => x.windowId - y.windowId || x.index - y.index);
  }

  /** True when the saved group was linked by the unique relink. */
  private async relink(g: SavedGroup): Promise<boolean> { return (await this.relinkPool()).has(g); }

  /**
   * Links groups of saved groups and agent records whose group id is stale (a browser restart gives new ids).
   * A group is linked only when it is certainly the same one: the title matches, the tab URLs equal the stored URLs (same count, same order),
   * and no session, grant or live record or saved group claims it. The link must also be unique: when two items, of any identity,
   * match one group, or one item matches two groups, none of them links. The stored tab list is not rewritten.
   */
  private async relinkPool(): Promise<Set<SavedGroup | AgentGroup>> {
    const all = await this.queryTabs();
    const taken = new Set<number>();
    for (const gid of this.grants.keys()) taken.add(gid);
    for (const s of this.sessions.values()) if (s.groupId !== -1) taken.add(s.groupId);
    const items: Array<{ item: SavedGroup | AgentGroup; title: string; urls: string[] }> = [];
    for (const g of this.saved.values()) {
      if (g.groupId !== -1 && await this.liveTabs(g, all)) taken.add(g.groupId);
      else if (g.tabs.length > 0) items.push({ item: g, title: g.title, urls: g.tabs.map(t => t.url) });
    }
    for (const r of this.agents.values()) {
      if (r.groupId !== -1 && await this.liveAgent(r, all)) taken.add(r.groupId);
      else if (r.tabs.length > 0) items.push({ item: r, title: r.title, urls: r.tabs.map(t => t.url) });
    }
    const linked = new Set<SavedGroup | AgentGroup>();
    if (items.length === 0) return linked;
    const groups = new Map<number, TabInfo[]>();
    for (const t of all) if (t.groupId !== -1) groups.set(t.groupId, [...(groups.get(t.groupId) ?? []), t]);
    const candidates = new Map<(typeof items)[number], Array<{ id: number; members: TabInfo[] }>>();
    const claimants = new Map<number, number>();
    for (const it of items) {
      const found: Array<{ id: number; members: TabInfo[] }> = [];
      if (it.title !== "") {
        for (const [id, raw] of groups) {
          if (taken.has(id)) continue;
          const info = await this.api.tabGroups.get(id);
          if (!info || info.title !== it.title) continue;
          const members = raw.slice().sort((x, y) => x.windowId - y.windowId || x.index - y.index);
          if (members.length !== it.urls.length || members.some((t, i) => t.url !== it.urls[i])) continue;
          found.push({ id, members });
        }
      }
      candidates.set(it, found);
      for (const c of found) claimants.set(c.id, (claimants.get(c.id) ?? 0) + 1);
    }
    let savedChanged = false;
    let agentsChanged = false;
    for (const it of items) {
      const found = candidates.get(it)!;
      if (found.length !== 1 || claimants.get(found[0]!.id) !== 1) continue;
      const { id, members } = found[0]!;
      const item = it.item;
      if ("name" in item) { item.groupId = id; item.tabIds = members.map(t => t.id); savedChanged = true; } else { const old = item.tabs; item.tabs = members.map((t, i) => ({ ...old[i]!, id: t.id })); item.groupId = id; agentsChanged = true; }
      linked.add(it.item);
    }
    let holdsChanged = false;
    for (const it of linked) if (!("name" in it) && this.restoreHolds(it)) holdsChanged = true;
    if (holdsChanged) this.persist();
    if (savedChanged) await this.persistSaved();
    if (agentsChanged) await this.persistAgents();
    return linked;
  }

  private async loadSaved(): Promise<void> {
    const raw = (await this.api.storage.get([SAVED_KEY]))[SAVED_KEY];
    if (!Array.isArray(raw)) return;
    for (const e of raw as SavedGroup[]) {
      if (typeof e?.name !== "string" || !Array.isArray(e.tabs)) continue;
      const g: SavedGroup = { ...e, identity: typeof e.identity === "string" ? e.identity : "", tabIds: Array.isArray(e.tabIds) ? e.tabIds : [] };
      const okFlags = Array.isArray(e.flags) && e.flags.length === g.tabIds.length && e.flags.every(f => typeof f?.owned === "boolean" && typeof f.approved === "boolean");
      if (okFlags) g.flags = e.flags!.map(f => ({ owned: f.owned, approved: f.approved })); else delete g.flags;
      // After a browser restart the ids are new. The group only counts as open when its id still names a group with the saved title.
      const info = g.groupId === -1 ? undefined : await this.api.tabGroups.get(g.groupId);
      if (!info || info.title !== g.title || !(await this.liveTabs(g))) { g.groupId = -1; this.saved.set(g.name, g); } else this.saved.set(g.name, g); // the unique relink runs after the agent records are loaded
    }
    await this.persistSaved();
  }

  private async persistSaved(): Promise<void> {
    await this.api.storage.set({ [SAVED_KEY]: [...this.saved.values()] }).catch(() => {});
  }

  /** Title and colour follow the live group. */
  private async syncLook(g: SavedGroup): Promise<void> {
    const info = await this.api.tabGroups.get(g.groupId);
    if (info) { g.title = info.title; if (info.color) g.color = info.color; }
  }

  /**
   * Flags for `ids`, from the earlier flags of the entry and the holder session. A tab is owned when the earlier flags or the holder say so: a tab that
   * nothing owns (one the user dragged in) is never owned. Approved never clears. A tab with no flag and no owner counts as approved (fail closed).
   */
  private flagsFor(g: SavedGroup, ids: number[], holder: SessionTabs | undefined): SavedFlag[] {
    const aligned = g.flags !== undefined && g.flags.length === g.tabIds.length;
    return ids.map(id => {
      const i = aligned ? g.tabIds.indexOf(id) : -1;
      const old = i === -1 ? undefined : g.flags![i];
      const held = holder?.tabIds.has(id) === true;
      const heldApproved = holder?.approved?.has(id) === true;
      if (old) return { owned: old.owned || held, approved: old.approved || heldApproved };
      return held ? { owned: true, approved: heldApproved } : { owned: false, approved: true };
    });
  }

  private holderSession(g: SavedGroup): SessionTabs | undefined {
    const gid = this.grants.get(g.groupId);
    return g.groupId === -1 || gid === undefined ? undefined : this.sessions.get(gid);
  }

  /** The session ends or idles out: its view of the saved groups it holds goes into the entries before the tabs are stripped from it. */
  private captureFlags(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    let any = false;
    for (const [gid, sid] of this.grants) {
      if (sid !== sessionId) continue;
      const g = [...this.saved.values()].find(x => x.groupId === gid);
      if (!g) continue;
      g.flags = this.flagsFor(g, g.tabIds, s);
      any = true;
    }
    if (any) void this.persistSaved();
  }

  private async snapshotOf(g: SavedGroup, members: TabInfo[], holder = this.holderSession(g)): Promise<void> {
    g.flags = this.flagsFor(g, members.map(t => t.id), holder);
    const labels = new Map<number, number>();
    for (const t of members) if (t.splitViewId !== -1 && !labels.has(t.splitViewId)) labels.set(t.splitViewId, labels.size + 1);
    g.tabs = members.map(t => ({ url: t.url, title: t.title, ...(t.splitViewId !== -1 ? { split: labels.get(t.splitViewId)! } : {}) }));
    g.tabIds = members.map(t => t.id);
    await this.syncLook(g);
    this.shrinkSince.delete(g.name);
  }

  /**
   * Writes the live state of every open saved group to its snapshot. A group that lost tabs keeps its last full snapshot
   * until it is still alive SHRINK_COMMIT_MS later: closing a whole group removes its tabs one by one, then the group is gone.
   */
  async refreshSaved(): Promise<void> {
    let changed = false;
    let later = false;
    for (const g of this.saved.values()) {
      const live = await this.liveTabs(g);
      if (!live) { this.shrinkSince.delete(g.name); continue; }
      await this.syncLook(g);
      changed = true;
      const liveIds = new Set(live.map(t => t.id));
      if (!g.tabIds.some(id => !liveIds.has(id))) { await this.snapshotOf(g, live); continue; }
      const since = this.shrinkSince.get(g.name);
      if (since === undefined) { this.shrinkSince.set(g.name, this.now()); later = true; } else if (this.now() - since >= SHRINK_COMMIT_MS) await this.snapshotOf(g, live); else later = true;
    }
    if (changed) await this.persistSaved();
    if (await this.refreshAgents()) later = true;
    if (later) this.scheduleSavedRefresh(SHRINK_COMMIT_MS);
  }

  /** Called after a tab or group of a saved group may have changed (created, closed, moved, navigated, renamed). Debounced. */
  scheduleSavedRefresh(delay = SAVED_REFRESH_MS): void {
    if (this.saved.size === 0 && this.agents.size === 0 && ![...this.sessions.values()].some(x => x.groupId !== -1)) return;
    if (this.savedTimer !== undefined) clearTimeout(this.savedTimer);
    this.savedTimer = setTimeout(() => { this.savedTimer = undefined; void this.refreshSaved().catch(() => {}); }, delay);
  }

  private mismatch(g: SavedGroup, ref: SessionRef): { ok: false; code: "forbidden_tab"; message: string } | undefined {
    return g.identity === ref.identity ? undefined : { ok: false, code: "forbidden_tab", message: `The name "${g.name}" belongs to a saved group of another identity.` };
  }

  /**
   * Saves the session's own group (no groupId) or a group granted to it under `name`. The group is then held for the owner:
   * the session gets it as a grant, so its end never closes or ungroups the tabs, and the session gets a fresh own group next time.
   */
  save(ref: SessionRef, name: string, groupId?: number): Promise<SaveResult> {
    return this.serial(ref.id, async () => {
      const s = this.sessions.get(ref.id);
      const noGroup: SaveResult = { ok: false, code: "bad_args", message: "This session has no tab group yet. Open a tab with tabs_create first." };
      if (!s || s.identity !== ref.identity) return noGroup;
      const same = this.saved.get(name);
      if (same) { const m = this.mismatch(same, ref); if (m) return m; }
      // The session's own group became a saved group earlier: saving it again by name refreshes that group.
      let gid = groupId;
      if (gid === undefined && s.groupId === -1 && same && this.grants.get(same.groupId) === ref.id && await this.liveTabs(same)) gid = same.groupId;
      const own = gid === undefined || gid === s.groupId;
      gid ??= s.groupId;
      if (own && s.groupId === -1) return noGroup;
      if (!own && this.grants.get(gid) !== ref.id) return { ok: false, code: "forbidden_tab", message: `Group ${gid} is not this session's own group and is not granted to it.` };
      const info = await this.api.tabGroups.get(gid);
      if (!info) return { ok: false, code: "bad_args", message: `Group ${gid} no longer exists.` };
      for (const g of this.saved.values()) {
        if (g.groupId === gid && g.name !== name && await this.liveTabs(g)) return { ok: false, code: "bad_args", message: `This group is already saved as "${g.name}". Use forget_group first to save it under another name.` };
      }
      // A name is never taken over from a different group, open or closed.
      if (same && !(same.groupId === gid && await this.liveTabs(same))) return { ok: false, code: "bad_args", message: `The name "${name}" is already used by another saved group. Choose another name, or use forget_group to delete the saved group first.` };
      const members = (await this.queryTabs()).filter(t => t.groupId === gid).sort((x, y) => x.windowId - y.windowId || x.index - y.index);
      const color = info.color ?? colorForIdentity(ref.identity);
      const savedAlready = same !== undefined;
      if (own && !savedAlready) await this.api.tabGroups.update(gid, { title: name, color });
      const entry: SavedGroup = same ?? { name, title: own ? name : info.title, color, groupId: gid, identity: ref.identity, tabIds: [], tabs: [] };
      entry.groupId = gid;
      entry.holder = ref.id;
      if (ref.label !== "" && ref.chat !== true) entry.label = ref.label;
      if (ref.chatId !== undefined) entry.chatId = ref.chatId;
      if (ref.rootChatId !== undefined) entry.rootChatId = ref.rootChatId;
      await this.snapshotOf(entry, members, s);
      this.saved.set(name, entry);
      this.grants.set(gid, ref.id);
      this.dropAgentGroup(gid); // the saved group keeps the group from now on
      this.stripSavedTabs(members.map(t => t.id), ref.id);
      if (own && s.groupId === gid) {
        for (const t of members) if (s.tabIds.has(t.id)) s.adopted.add(t.id); // now the owner's: they outlive the session
        s.groupId = -1;
      }
      this.persist();
      await this.persistSaved();
      return { ok: true, groupId: gid, tabCount: members.length };
    });
  }

  /** Opens a saved group for the session: grants the open group, or recreates a closed one (inactive tabs, saved order, split views). */
  open(ref: SessionRef, name: string): Promise<OpenResult> {
    return this.serial(ref.id, async () => {
      const g = this.saved.get(name);
      if (!g) return { ok: false, code: "bad_args", message: `No saved group named "${name}". See savedGroups in tabs_context.` };
      const m = this.mismatch(g, ref);
      if (m) return m;
      if (this.opening.has(name)) return { ok: false, code: "forbidden_tab", message: `Group "${name}" is in use: another session is opening it.` };
      this.opening.add(name);
      try {
        const warnings: string[] = [];
        let live = await this.liveTabs(g);
        if (!live && await this.relink(g)) live = await this.liveTabs(g);
        if (live) {
          // The chat that saved the group gets it back as its own: tabs owned, nothing moved. Any other session only gets the grant.
          if (!(await this.regainSaved(ref, g, live))) {
            const r = await this.grant(g.groupId, ref.id);
            if (r === "in_use") return { ok: false, code: "forbidden_tab", message: `Group "${name}" is in use by another session.` };
            if (r !== "ok") return { ok: false, code: "bad_args", message: `Group "${name}" could not be opened (${r}).` };
          }
          g.holder = ref.id;
          this.stripSavedTabs(live.map(t => t.id), ref.id);
          this.persist();
          await this.syncLook(g);
          const liveIds = new Set(live.map(t => t.id));
          if (!g.tabIds.some(id => !liveIds.has(id))) await this.snapshotOf(g, live);
          await this.persistSaved();
          return { ok: true, name, groupId: g.groupId, tabs: live.map(t => ({ tabId: t.id, url: t.url, ...(t.splitViewId !== -1 ? { splitViewId: t.splitViewId } : {}) })), warnings };
        }
        return await this.recreate(ref, g, warnings);
      } finally {
        this.opening.delete(name);
      }
    });
  }

  /** A session that lost its grant by idling past SESSION_END_MS regains the saved groups it held, when nobody else holds them. */
  async regrant(ref: SessionRef): Promise<void> {
    for (const g of this.saved.values()) {
      if (g.holder !== ref.id || g.identity !== ref.identity || g.groupId === -1 || this.grants.has(g.groupId)) continue;
      const live = await this.liveTabs(g);
      if (!live || this.grants.has(g.groupId)) continue;
      const s = this.session(ref);
      const flags = this.regainFlags(g, live);
      this.grants.set(g.groupId, ref.id);
      for (const t of live) {
        const f = flags.get(t.id)!;
        if (f.owned) { s.tabIds.add(t.id); s.adopted.add(t.id); }
        if (f.approved) { s.approved ??= new Set(); s.approved.add(t.id); }
      }
      this.stripSavedTabs(live.map(t => t.id), ref.id);
      this.persist();
    }
  }

  /**
   * A later session of the chat that saved an open group regains it as its own. All must hold: same identity; same chat (the saved label equals the
   * session label, or an entry without a label and the chat's own agent record links the same live group); the session has no live own group with tabs;
   * no live session holds the group (a call in progress counts as live). The state is then the one right after save_group: the group is granted to
   * the session and only the tabs the saving chat owned (the flags of the entry, the earlier holder, or the agent record of an older entry) are
   * session-own and adopted, so they outlive the session. A tab the user added is not owned. Approved tabs stay approved; an unknown tab counts as
   * approved. No tab is moved, activated, reloaded, ungrouped or closed.
   */
  private async regainSaved(ref: SessionRef, g: SavedGroup, live: TabInfo[]): Promise<boolean> {
    if (ref.label === "" || ref.chat === true || g.identity !== ref.identity || g.groupId === -1) return false;
    if (!TabManager.rootFits(g.rootChatId, ref.rootChatId)) return false; // another root with the same title
    const records = this.chatRecords(ref.identity, ref.label, undefined, ref.rootChatId).filter(r => r.groupId === g.groupId);
    if (g.label !== undefined ? g.label !== ref.label : records.length === 0) return false;
    if (g.chatId !== undefined && ref.chatId !== undefined && g.chatId !== ref.chatId) return false; // another chat with the same label
    const s = this.session(ref);
    if (s.groupId !== -1 && s.tabIds.size > 0 && await this.api.tabGroups.get(s.groupId)) return false;
    let rec: AgentGroup | undefined;
    for (const r of records) if (await this.liveAgent(r)) { rec = r; break; }
    if (g.label === undefined && !rec) return false;
    // No await from here to the commit: the holder checks and the takeover are one step.
    const gid = g.groupId;
    const busy = (id: string): boolean => this.holderLive(id) || this.queues.has(id);
    const granted = this.grants.get(gid);
    if (granted !== undefined && granted !== ref.id && busy(granted)) return false;
    if (g.holder !== undefined && g.holder !== ref.id && busy(g.holder)) return false;
    for (const [oid, o] of this.sessions) if (oid !== ref.id && o.groupId === gid && busy(oid)) return false;
    const liveIds = live.map(t => t.id);
    const flags = this.regainFlags(g, live, rec);
    const ids = liveIds.filter(id => flags.get(id)!.owned);
    const approved = new Set<number>(liveIds.filter(id => flags.get(id)!.approved));
    for (const [oid, o] of this.sessions) {
      if (oid === ref.id) continue;
      for (const id of liveIds) if (o.approved?.has(id)) { approved.add(id); o.approved.delete(id); }
      if (o.groupId === gid) o.groupId = -1;
    }
    this.stripSavedTabs(liveIds, ref.id);
    this.grants.set(gid, ref.id);
    g.holder = ref.id;
    g.label = ref.label;
    if (ref.rootChatId !== undefined) g.rootChatId = ref.rootChatId;
    for (const id of ids) { s.tabIds.add(id); s.adopted.add(id); }
    if (approved.size > 0) { s.approved ??= new Set(); for (const id of approved) s.approved.add(id); }
    this.dropAgentGroup(gid); // the saved group keeps the group from now on
    this.persist();
    await this.persistSaved();
    await this.refreshAgents();
    return true;
  }

  /**
   * The flag of each live tab of a saved group for a session that regains it: the stored flags, the earlier holder session when it is still known
   * and (for an older entry with no flags) the chat's agent record. A tab with no known owner is not owned and counts as approved.
   */
  private regainFlags(g: SavedGroup, live: TabInfo[], rec?: AgentGroup): Map<number, SavedFlag> {
    const holder = (g.holder === undefined ? undefined : this.sessions.get(g.holder)) ?? this.holderSession(g);
    const stored = new Map<number, SavedFlag>();
    const fromEntry = this.flagsFor(g, live.map(t => t.id), holder);
    const known = g.flags !== undefined && g.flags.length === g.tabIds.length;
    live.forEach((t, i) => {
      let f = fromEntry[i]!;
      const r = known ? undefined : rec?.tabs.find(x => x.id === t.id);
      if (r) f = { owned: f.owned || r.owned, approved: r.approved === true || (f.owned ? f.approved : false) };
      stored.set(t.id, f);
    });
    return stored;
  }

  /** The first call of a session: regains an open saved group of its own chat. */
  private async reclaimSaved(ref: SessionRef): Promise<boolean> {
    for (const g of [...this.saved.values()]) {
      if (g.identity !== ref.identity || g.groupId === -1 || !TabManager.rootFits(g.rootChatId, ref.rootChatId) || (g.label !== undefined && g.label !== ref.label) || (g.chatId !== undefined && ref.chatId !== undefined && g.chatId !== ref.chatId)) continue;
      if (g.label === undefined && this.chatRecords(ref.identity, ref.label, undefined, ref.rootChatId).every(r => r.groupId !== g.groupId)) continue; // an older entry: only the chat's own record links it
      const s = this.sessions.get(ref.id);
      if (s && this.grants.get(g.groupId) === ref.id && g.tabIds.every((id, i) => g.flags?.[i]?.owned !== true || s.tabIds.has(id))) continue; // already holds every tab it owns
      const live = await this.liveTabs(g);
      if (live && await this.regainSaved(ref, g, live)) return true;
    }
    return false;
  }

  private async recreate(ref: SessionRef, g: SavedGroup, warnings: string[]): Promise<OpenResult> {
    const s = this.session(ref);
    const made: Array<{ id: number; saved: SavedTab }> = [];
    let windowId: number | undefined;
    for (const saved of g.tabs) {
      try {
        const tab = await this.api.tabs.create(saved.url === "" ? undefined : saved.url, windowId === undefined ? undefined : { windowId });
        windowId ??= tab.windowId;
        made.push({ id: tab.id, saved });
      } catch (e) {
        warnings.push(`Could not open ${saved.url}: ${e instanceof Error ? e.message : "unknown error"}`);
      }
    }
    if (made.length === 0) return { ok: false, code: "bad_args", message: `Group "${g.name}" has no tab that could be opened again.` };
    let groupId: number;
    try {
      groupId = await this.api.tabs.group(made.map(m => m.id), undefined, windowId);
      await this.api.tabGroups.update(groupId, { title: g.title, color: g.color });
    } catch (e) {
      // Close only the tabs this call made. Nothing is saved or granted.
      for (const m of made) await this.api.tabs.remove(m.id).catch(() => {});
      return { ok: false, code: "internal", message: `Group "${g.name}" could not be opened: ${e instanceof Error ? e.message : "grouping failed"}.` };
    }
    const oldFlags = g.flags !== undefined && g.flags.length === g.tabs.length ? g.flags : undefined;
    const madeFlags = new Map<number, SavedFlag>();
    for (const m of made) {
      s.tabIds.add(m.id); s.adopted.add(m.id); // in a group held for the owner: stays open when the session ends
      const approved = oldFlags ? oldFlags[g.tabs.indexOf(m.saved)]!.approved : true; // an entry with no flags counts as approved
      madeFlags.set(m.id, { owned: true, approved });
      if (approved) { s.approved ??= new Set(); s.approved.add(m.id); }
    }
    const pairs = new Map<number, number[]>();
    for (const m of made) if (m.saved.split !== undefined) pairs.set(m.saved.split, [...(pairs.get(m.saved.split) ?? []), m.id]);
    let splitSkipped = false;
    for (const ids of pairs.values()) {
      if (ids.length !== 2) continue;
      if (!this.api.tabs.splitSupported()) { splitSkipped = true; continue; }
      try { await this.api.tabs.createSplit([ids[0]!, ids[1]!]); } catch (e) {
        if (e instanceof UnsupportedApiError) splitSkipped = true;
        else warnings.push(`Could not restore a split view: ${e instanceof Error ? e.message : "unknown error"}`);
      }
    }
    if (splitSkipped) warnings.push("Split views were not restored: this Chrome has no split view support (Chrome 155 or later).");
    g.groupId = groupId;
    g.holder = ref.id;
    this.grants.set(groupId, ref.id);
    const members = (await this.queryTabs()).filter(t => t.groupId === groupId).sort((x, y) => x.windowId - y.windowId || x.index - y.index);
    g.tabIds = members.map(t => t.id); // the saved tab list and its split pairing stay as saved, even when a tab or a split view could not be restored
    g.flags = members.map(t => madeFlags.get(t.id) ?? { owned: false, approved: true });
    this.persist();
    await this.persistSaved();
    return { ok: true, name: g.name, groupId, tabs: members.map(t => ({ tabId: t.id, url: t.url, ...(t.splitViewId !== -1 ? { splitViewId: t.splitViewId } : {}) })), warnings };
  }

  /** Deletes a saved group. An open group is released to the user (grant revoked); its tabs are never closed. */
  async forgetSaved(ref: SessionRef, name: string): Promise<ForgetResult> {
    const g = this.saved.get(name);
    if (!g) return { ok: false, code: "bad_args", message: `No saved group named "${name}".` };
    const m = this.mismatch(g, ref);
    if (m) return m;
    const open = (await this.liveTabs(g)) !== undefined;
    const holder = open ? this.grants.get(g.groupId) : undefined;
    if (holder !== undefined && holder !== ref.id && !this.sameRoot(holder, ref.id)) return { ok: false, code: "forbidden_tab", message: `Group "${name}" is in use by another session.` };
    this.saved.delete(name);
    this.shrinkSince.delete(name);
    if (open && holder === ref.id) this.revoke(g.groupId);
    await this.persistSaved();
    return { ok: true, wasOpen: open };
  }


  // ---- agent groups ------------------------------------------------------

  private static agentTab(t: TabInfo, owned: boolean, adopted: boolean, approved: boolean, hold = false): AgentTab {
    return { id: t.id, url: t.url, owned, adopted, ...(approved ? { approved: true as const } : {}), ...(hold ? { hold: true as const } : {}) };
  }

  private static agentKey(identity: string, label: string): string { return `${identity}\u0000${label}`; }

  /** A key for a record: one chat may have several records (an unlinked old one next to a new one). */
  private freeKey(r: { identity: string; label: string }): string {
    const base = TabManager.agentKey(r.identity, r.label);
    let key = base;
    for (let i = 2; this.agents.has(key); i++) key = `${base}\u0000#${i}`;
    return key;
  }

  /** A record or entry of another root never counts as the same chat: two roots can share a verified title. A record without a root (older data) keeps the label rule. */
  private static rootFits(stored: string | undefined, asked: string | undefined): boolean { return stored === undefined || asked === undefined || stored === asked; }

  private chatRecords(identity: string, label: string, chatId?: string, rootChatId?: string): AgentGroup[] {
    return [...this.agents.values()].filter(r => r.holdOnly !== true && r.identity === identity && TabManager.rootFits(r.rootChatId, rootChatId) && ((label !== "" && r.label === label) || (chatId !== undefined && r.chatId === chatId)));
  }

  /** True when the session made a call within HOLDER_LIVE_MS. A session that is unknown (after a reload), ended or expired is not live. */
  private holderLive(sessionId: string): boolean {
    if ((this.busy.get(sessionId) ?? 0) > 0) return true;
    const seen = this.lastCall.get(sessionId);
    // The call times live in chrome.storage.session, so a service worker restart keeps them. A browser restart clears them: every session of the earlier run is dead then.
    return seen !== undefined && this.now() - seen <= HOLDER_LIVE_MS;
  }

  private savedClaims(groupId: number): boolean {
    for (const g of this.saved.values()) if (g.groupId === groupId) return true;
    return false;
  }

  /** The live tabs of an agent group in strip order, or undefined when the group id no longer means this group. */
  private async liveAgent(r: AgentGroup, all?: TabInfo[]): Promise<TabInfo[] | undefined> {
    if (r.groupId === -1 || !(await this.api.tabGroups.get(r.groupId))) return undefined;
    const members = (all ?? await this.queryTabs()).filter(t => t.groupId === r.groupId);
    if (members.length === 0 || !members.some(t => r.tabs.some(x => x.id === t.id))) return undefined;
    return members.sort((x, y) => x.windowId - y.windowId || x.index - y.index);
  }

  private async persistAgents(): Promise<void> {
    await this.api.storage.set({ [AGENTS_KEY]: [...this.agents.values()] }).catch(() => {});
  }

  /**
   * A record became linked to a live group (a unique link after a browser restart): its wait_for_user flags protect the tabs again.
   * The link needs the same title and the same ordered URLs, and must be unique. Ambiguous or missing links restore nothing: the tabs stay unowned and are never closed.
   * Nothing is adopted by title or URL alone: a hold only protects, it never gives any session a tab.
   */
  private restoreHolds(r: AgentGroup): boolean {
    let any = false;
    for (const t of r.tabs) {
      if (t.hold !== true || this.userHolds.has(t.id)) continue;
      this.userHolds.set(t.id, { sessionId: r.holder, identity: r.identity, ...(r.rootChatId !== undefined ? { rootChatId: r.rootChatId } : {}), at: this.now(), dialog: false, user: true });
      any = true;
    }
    return any;
  }

  /** Forgets the record of this group: a saved or granted group is held by other means. */
  private dropAgentGroup(groupId: number): void {
    let any = false;
    for (const [k, r] of [...this.agents]) if (r.groupId === groupId) { this.agents.delete(k); this.shrinkSince.delete(`agent:${k}`); any = true; }
    if (any) void this.persistAgents();
  }

  private async loadAgents(): Promise<void> {
    const raw = (await this.api.storage.get([AGENTS_KEY]))[AGENTS_KEY];
    if (!Array.isArray(raw)) return;
    for (const e of raw as AgentGroup[]) {
      if (typeof e?.identity !== "string" || typeof e.label !== "string" || e.label === "" || !Array.isArray(e.tabs) || typeof e.holder !== "string") continue;
      const updatedAt = typeof e.updatedAt === "number" ? e.updatedAt : this.now();
      if (this.now() - updatedAt > AGENT_MAX_AGE_MS) continue;
      const r: AgentGroup = { ...e, updatedAt, title: typeof e.title === "string" ? e.title : e.label, color: e.color ?? colorForIdentity(e.identity), groupId: typeof e.groupId === "number" ? e.groupId : -1 };
      // After a browser restart the ids are new: the record only counts as live when its id still names a group with the stored title.
      const info = r.groupId === -1 ? undefined : await this.api.tabGroups.get(r.groupId);
      if (!info || info.title !== r.title || !(await this.liveAgent(r))) { r.groupId = -1; this.agents.set(this.freeKey(r), r); } else this.agents.set(this.freeKey(r), r);
    }
    await this.persistAgents();
  }

  /**
   * Writes the live state of every agent group to its record: creates the record for the own group of a session, then follows the group.
   * A record never shrinks while the group closes: the same hold as for saved groups. Returns true when a later pass is needed.
   */
  async refreshAgents(): Promise<boolean> {
    if (this.loadingAgents) await this.loadingAgents;
    let changed = false;
    let later = false;
    const all = await this.queryTabs(); // one query for the whole pass
    for (const [sid, s] of this.sessions) {
      if (s.chat || s.label === "" || s.groupId === -1 || this.grants.has(s.groupId) || this.savedClaims(s.groupId)) continue;
      let r = this.chatRecords(s.identity, s.label, undefined, s.rootChatId).find(x => x.groupId === s.groupId);
      if (!r) {
        const main = this.agents.get(TabManager.agentKey(s.identity, s.label));
        if (main && main.holdOnly !== true && TabManager.rootFits(main.rootChatId, s.rootChatId)) {
          const live = await this.liveAgent(main, all);
          if (live && main.holder !== sid) continue; // another session of the same chat holds a live group
          if (live) { this.agents.delete(TabManager.agentKey(s.identity, s.label)); } // this session moved to a new group
          // An unlinked record of the chat stays: its restored tabs can still link later.
        }
        const info = await this.api.tabGroups.get(s.groupId);
        if (!info) continue;
        for (const [k, o] of [...this.agents]) if (o.groupId === s.groupId) this.agents.delete(k); // the chat was renamed
        const members = all.filter(t => t.groupId === s.groupId).sort((x, y) => x.windowId - y.windowId || x.index - y.index);
        if (members.length === 0) continue;
        r = { identity: s.identity, label: s.label, title: info.title, color: info.color ?? colorForIdentity(s.identity), groupId: s.groupId, tabs: members.map(t => TabManager.agentTab(t, s.tabIds.has(t.id), s.adopted.has(t.id), s.approved?.has(t.id) === true, this.userHolds.get(t.id)?.user === true)), holder: sid, ...(s.chatId !== undefined ? { chatId: s.chatId } : {}), ...(s.rootChatId !== undefined ? { rootChatId: s.rootChatId } : {}), updatedAt: this.now() };
        this.agents.set(this.freeKey(r), r);
        changed = true;
      }
      r.holder = sid;
      if (s.chatId !== undefined) r.chatId = s.chatId;
      if (s.rootChatId !== undefined) r.rootChatId = s.rootChatId;
    }
    for (const [key, r] of this.agents) {
      const live = await this.liveAgent(r, all);
      if (!live) {
        this.shrinkSince.delete(`agent:${key}`);
        // A hold-only record of a group that is gone has nothing left to protect. An unlinked one (group id -1) waits for the relink after a browser restart.
        if (r.holdOnly === true && r.groupId !== -1 && !(await this.api.tabGroups.get(r.groupId))) { this.agents.delete(key); changed = true; }
        continue;
      }
      if (r.holdOnly === true) {
        // Hold-only: keep the flagged tabs and the tabs the record already had (the relink needs the same ordered URLs). Never owned, adopted, or new.
        const kept = live.filter(t => this.userHolds.get(t.id)?.user === true || r.tabs.some(x => x.id === t.id));
        if (!kept.some(t => this.userHolds.get(t.id)?.user === true)) { this.agents.delete(key); this.shrinkSince.delete(`agent:${key}`); changed = true; continue; } // released, or the flagged tab closed
        r.tabs = kept.map(t => TabManager.agentTab(t, false, false, r.tabs.find(x => x.id === t.id)?.approved === true, this.userHolds.get(t.id)?.user === true));
        r.updatedAt = this.now();
        changed = true;
        continue;
      }
      const hs = this.sessions.get(r.holder);
      const mine = hs !== undefined && hs.groupId === r.groupId ? hs : undefined;
      const next: AgentTab[] = live.map(t => {
        const prev = r.tabs.find(x => x.id === t.id);
        const inSession = mine?.tabIds.has(t.id) === true;
        const owned = inSession || (prev?.owned ?? false); // a tab once owned stays owned while it lives: a join by title must not clear it
        return TabManager.agentTab(t, owned, inSession ? mine!.adopted.has(t.id) : (prev?.adopted ?? false), mine?.approved?.has(t.id) === true || prev?.approved === true, this.userHolds.get(t.id)?.user === true);
      });
      const info = await this.api.tabGroups.get(r.groupId);
      if (info) { r.title = info.title; if (info.color) r.color = info.color; }
      changed = true;
      const liveIds = new Set(live.map(t => t.id));
      const commit = (): void => { r.tabs = next; r.updatedAt = this.now(); this.shrinkSince.delete(`agent:${key}`); };
      if (!r.tabs.some(x => !liveIds.has(x.id))) { commit(); continue; }
      // The record keeps its tabs while the group shrinks, but a wait_for_user flag is written at once: a restart in the shrink window must still find it.
      for (const t of r.tabs) { const h = this.userHolds.get(t.id)?.user === true; if (h && t.hold !== true) t.hold = true; else if (!h && t.hold === true) delete t.hold; }
      const since = this.shrinkSince.get(`agent:${key}`);
      if (since === undefined) { this.shrinkSince.set(`agent:${key}`, this.now()); later = true; } else if (this.now() - since >= SHRINK_COMMIT_MS) commit(); else later = true;
    }
    if (changed) await this.persistAgents();
    return later;
  }

  /**
   * The session makes a call: when it has the identity and the label of a chat that owned a group, and the earlier holder is not live,
   * the group becomes the session's own group. No tab is moved, closed, reloaded or activated. A live holder keeps the group.
   */
  reclaim(ref: SessionRef): Promise<boolean> {
    // One chain for all sessions: two sessions of the same chat can never both take the group.
    const run = this.reclaiming.then(() => this.serial(ref.id, () => this.reclaimNow(ref)), () => this.serial(ref.id, () => this.reclaimNow(ref)));
    this.reclaiming = run.then(() => {}, () => {});
    return run;
  }

  private async reclaimNow(ref: SessionRef): Promise<boolean> {
    {
      this.markCall(ref.id);
      if ((ref.label === "" && ref.chatId === undefined) || ref.chat === true) return false;
      if (await this.reclaimSession(ref)) return true;
      for (const r of this.chatRecords(ref.identity, ref.label, ref.chatId, ref.rootChatId)) if (await this.reclaimRecord(ref, r)) return true;
      return this.reclaimSaved(ref);
    }
  }

  /** A call happened: the session is live and is not idle. */
  private markCall(id: string): void {
    const now = this.now();
    const stored = this.callStored.get(id);
    this.lastCall.set(id, now);
    this.lastSeen.set(id, now);
    // The stored call time only has to be fresh within HOLDER_LIVE_MS: write it at most once per CALL_STORE_MS.
    if (stored === undefined || now - stored >= CALL_STORE_MS) { this.callStored.set(id, now); this.persist(); }
  }

  /**
   * Reclaim from known session state: the caller has no own group with tabs, and another session of the same identity and label
   * has an own group with tabs and is not live. The caller takes that group over with the adopted, approved and owned flags.
   * The old session is dropped. No tab is closed, moved, ungrouped, reloaded or activated.
   */
  private async reclaimSession(ref: SessionRef): Promise<boolean> {
    const s = this.session(ref);
    // A session that already has a live own group (made after a compaction) still takes the tabs of an earlier dead session of its chat: they join its tab set, the group id stays.
    const hasGroup = s.groupId !== -1 && s.tabIds.size > 0 && await this.api.tabGroups.get(s.groupId) !== undefined;
    for (const [oid, o] of [...this.sessions]) {
      // The same chat id is the same chat, also when the label changed between runs (a thread title that arrived after the first call).
      const sameChat = (ref.label !== "" && o.label === ref.label) || (o.chatId !== undefined && o.chatId === ref.chatId);
      if (oid === ref.id || o.chat || o.identity !== ref.identity || !sameChat || o.groupId === -1 || o.tabIds.size === 0) continue;
      // Two chats can share a label. Two different chat ids never hand over. Only the same chat id moves tabs into an own group; without ids (an older shim) the label alone keeps its earlier rule.
      if (o.chatId !== undefined && ref.chatId !== undefined && o.chatId !== ref.chatId) continue;
      if (!TabManager.rootFits(o.rootChatId, ref.rootChatId)) continue; // another root with the same title never hands tabs over
      if (hasGroup && (o.chatId === undefined || o.chatId !== ref.chatId)) continue;
      if (hasGroup && o.groupId === s.groupId) continue;
      if (this.holderLive(oid) || this.queues.has(oid) || this.grantedGroups(oid).length > 0) continue;
      if (this.grants.has(o.groupId) || this.savedClaims(o.groupId)) continue;
      if (!(await this.api.tabGroups.get(o.groupId))) continue;
      const all = await this.queryTabs();
      const members = new Set(all.filter(t => t.groupId === o.groupId).map(t => t.id));
      if (![...o.tabIds].some(id => members.has(id))) continue;
      // The tabs of the earlier group that joined the old session from other groups (an earlier compaction) stay with the chat.
      const alive = new Set(all.map(t => t.id));
      const ids = [...o.tabIds].filter(id => alive.has(id));
      if (hasGroup) {
        for (const id of ids) {
          s.tabIds.add(id);
          if (o.adopted.has(id)) s.adopted.add(id);
          if (o.approved?.has(id)) { s.approved ??= new Set(); s.approved.add(id); }
        }
        for (const r of this.agents.values()) if (r.groupId === o.groupId && r.holder === oid) r.holder = ref.id;
        this.sessions.delete(oid);
        this.lastSeen.delete(oid);
        this.lastCall.delete(oid);
        this.persist();
        await this.persistAgents();
        return true;
      }
      s.groupId = o.groupId;
      s.tabIds = new Set(ids);
      s.adopted = new Set(ids.filter(id => o.adopted.has(id)));
      const approved = ids.filter(id => o.approved?.has(id));
      if (approved.length > 0) s.approved = new Set(approved); else delete s.approved;
      // refreshAgents skips a session without a label, so it cannot move the record to the caller: do it here, or the dead old holder stays on the record and a later session of the chat takes the group from the live caller.
      for (const r of this.agents.values()) if (r.groupId === o.groupId && r.holder === oid) r.holder = ref.id;
      this.sessions.delete(oid);
      this.lastSeen.delete(oid);
      this.lastCall.delete(oid);
      this.persist();
      await this.refreshAgents();
      return true;
    }
    return false;
  }

  private async reclaimRecord(ref: SessionRef, r: AgentGroup): Promise<boolean> {
    {
      if (r.holder !== ref.id && this.holderLive(r.holder)) return false;
      if (r.chatId !== undefined && ref.chatId !== undefined && r.chatId !== ref.chatId) return false; // another chat with the same label
      if (!TabManager.rootFits(r.rootChatId, ref.rootChatId)) return false; // another root with the same title
      let live = await this.liveAgent(r);
      if (!live && (await this.relinkPool()).has(r)) live = await this.liveAgent(r);
      if (!live) return false;
      const s = this.session(ref);
      if (s.groupId === r.groupId) return false;
      if (s.groupId !== -1 && await this.api.tabGroups.get(s.groupId)) return false; // the session has its own live group already
      if (this.grants.has(r.groupId) || this.savedClaims(r.groupId)) return false;
      const liveIds = new Set(live.map(t => t.id));
      const owned = r.tabs.filter(x => x.owned && liveIds.has(x.id));
      if (owned.length === 0) return false;
      for (const [id, o] of [...this.sessions]) {
        if (id === ref.id) continue;
        if (o.groupId === r.groupId) o.groupId = -1;
        for (const x of owned) { o.tabIds.delete(x.id); o.adopted.delete(x.id); }
        if (o.tabIds.size === 0 && o.groupId === -1 && !this.queues.has(id) && this.grantedGroups(id).length === 0) this.sessions.delete(id);
      }
      s.groupId = r.groupId;
      s.tabIds = new Set(owned.map(x => x.id));
      s.adopted = new Set(owned.filter(x => x.adopted).map(x => x.id));
      const approved = owned.filter(x => x.approved).map(x => x.id);
      if (approved.length > 0) s.approved = new Set(approved); else delete s.approved;
      r.holder = ref.id;
      if (ref.chatId !== undefined) r.chatId = ref.chatId;
      if (ref.rootChatId !== undefined) r.rootChatId = ref.rootChatId;
      r.tabs = live.map(t => TabManager.agentTab(t, s.tabIds.has(t.id), s.adopted.has(t.id), s.approved?.has(t.id) === true, this.userHolds.get(t.id)?.user === true));
      r.updatedAt = this.now();
      this.persist();
      await this.persistAgents();
      return true;
    }
  }

  /** A tab changed (url, loading state, group). Within the first minutes after a start, a relink that failed on a half-loaded tab is tried again. */
  tabUpdated(info: { url?: string; status?: string; groupId?: number }): void {
    if (this.startedAt === undefined || this.now() - this.startedAt > RELINK_WINDOW_MS) return;
    if (info.status !== "complete" && info.url === undefined && info.groupId === undefined) return;
    if (![...this.agents.values()].some(r => r.groupId === -1) && ![...this.saved.values()].some(g => g.groupId === -1)) return;
    if (this.relinkTimer !== undefined) clearTimeout(this.relinkTimer);
    this.relinkTimer = setTimeout(() => { this.relinkTimer = undefined; void this.retryRelink().catch(() => {}); }, RELINK_DEBOUNCE_MS);
  }

  /** Tries to link every saved group and agent group whose group is not open. Returns true when one linked. */
  async retryRelink(): Promise<boolean> {
    return (await this.relinkPool()).size > 0;
  }

  /** Every live group in every window, with the part it has for this session. */
  async groupsOverview(sessionId: string): Promise<GroupOverview[]> {
    const all = await this.queryTabs();
    const ids = new Map<number, number>();
    for (const t of all) if (t.groupId !== -1) ids.set(t.groupId, (ids.get(t.groupId) ?? 0) + 1);
    const me = this.sessions.get(sessionId);
    const mine = me?.groupId;
    const grantedMine = new Set(this.grantedGroups(sessionId));
    const out: GroupOverview[] = [];
    for (const [groupId, tabCount] of ids) {
      const info = await this.api.tabGroups.get(groupId);
      const members = all.filter(t => t.groupId === groupId);
      const scope = groupId === mine || (me !== undefined && members.length > 0 && members.every(t => me.tabIds.has(t.id)) && !this.grants.has(groupId)) ? "own" : this.grants.get(groupId) === sessionId ? "granted" : [...this.saved.values()].some(g => g.groupId === groupId && members.some(t => g.tabIds.includes(t.id))) ? "saved" : "other";
      let holder: { label: string; live: boolean } | undefined;
      if (me && groupId !== mine) for (const [oid, o] of this.sessions) if (oid !== sessionId && (o.groupId === groupId || (members.length > 0 && members.every(t => o.tabIds.has(t.id)))) && o.identity === me.identity && !o.chat) { holder = { label: o.label, live: this.holderLive(oid) }; break; }
      const hiddenTabCount = grantedMine.has(groupId) ? 0 : members.filter(t => { const o = this.ownerOf(t.id); return o !== undefined && o !== sessionId && !this.sameRoot(o, sessionId); }).length;
      out.push({ groupId, title: info?.title ?? "", tabCount, scope, ...(holder ? { holderLabel: holder.label, holderLive: holder.live } : {}), hiddenTabCount });
    }
    return out;
  }

  // ---- one-time approval (request_group) ---------------------------------

  beginRequest(groupId: number): boolean {
    if (this.requests.has(groupId)) return false;
    this.requests.add(groupId);
    return true;
  }

  endRequest(groupId: number): void { this.requests.delete(groupId); }

  /**
   * Group-level rule of close_group. Only the own group of the session can be closed: never a granted group, a saved group or the group of another session.
   * The per-tab rule (owns, not approved) is checked by the caller with the same predicate as close_tab.
   */
  checkClose(ref: SessionRef, groupId: number, memberIds: number[] = []): { ok: true } | { ok: false; code: "forbidden_tab"; message: string } {
    const refuse = (message: string) => ({ ok: false as const, code: "forbidden_tab" as const, message });
    if (groupId < 0) return refuse(`Group ${groupId} is not a tab group.`);
    if (this.grants.has(groupId)) return refuse(`Group ${groupId} is granted to a session. A granted group belongs to the user and is never closed.`);
    if (this.savedClaims(groupId)) return refuse(`Group ${groupId} is a saved group. It belongs to the user and is never closed.`);
    const s = this.sessions.get(ref.id);
    // A group that an earlier session of this chat made is own too, once its tabs joined this session (see reclaimSession).
    const ownTabs = memberIds.length > 0 && s !== undefined && memberIds.every(id => s.tabIds.has(id));
    if (!s || s.identity !== ref.identity || (s.groupId !== groupId && !ownTabs)) return refuse(`Group ${groupId} is not the own group of this session, so it cannot be closed.`);
    return { ok: true };
  }

  /** The agent record of a group that a session closed on purpose is dropped: a later restore of its tabs must not give the group back. */
  closedGroup(groupId: number): void {
    this.dropAgentGroup(groupId);
  }

  /** True when the tab sits in a group the user approved for this session: the session never closes or ungroups it. */
  isApproved(sessionId: string, tabId: number): boolean { return this.sessions.get(sessionId)?.approved?.has(tabId) ?? false; }

  /** Every refusal rule of request_group. It runs before the prompt and again after the click. */
  async checkRequest(ref: SessionRef, groupId: number, allowClose = false): Promise<RequestCheck> {
    const s = this.sessions.get(ref.id);
    if (s && s.groupId === groupId && await this.api.tabGroups.get(groupId)) return { ok: true, already: true, title: s.label, tabCount: s.tabIds.size, tabIds: [...s.tabIds], shared: false };
    const info = await this.api.tabGroups.get(groupId);
    if (!info) return { ok: false, code: "bad_args", message: `Group ${groupId} no longer exists.` };
    if (this.grants.has(groupId)) return { ok: false, code: "forbidden_tab", message: `Group ${groupId} is granted to a session. It cannot be given to another one.` };
    if (this.savedClaims(groupId)) return { ok: false, code: "forbidden_tab", message: `Group ${groupId} is a saved group. Use open_group.` };
    for (const [id, o] of this.sessions) if (id !== ref.id && o.groupId === groupId && !this.sameRoot(id, ref.id) && this.holderLive(id)) return { ok: false, code: "forbidden_tab", message: `Group ${groupId} is the own group of another live session.` };
    // Safe only because the live-holder refusal above runs first: every other session that owns this group is not live. Keep that order.
    const deadSameIdentity = [...this.sessions].some(([id, o]) => id !== ref.id && o.groupId === groupId && o.identity === ref.identity && !o.chat);
    for (const r of this.agents.values()) if (r.holdOnly !== true && r.groupId === groupId && !(r.identity === ref.identity && (r.label === ref.label || deadSameIdentity || (r.chatId !== undefined && [...this.sessions].some(([id, o]) => o.groupId === groupId && this.sameRoot(id, ref.id) && o.chatId === r.chatId))))) return { ok: false, code: "forbidden_tab", message: `Group ${groupId} belongs to another chat.` };
    let shared = false;
    for (const [id, o] of this.sessions) {
      if (id === ref.id || o.groupId !== groupId) continue;
      if (o.identity !== ref.identity) return { ok: false, code: "forbidden_tab", message: `Group ${groupId} was made by a session of another identity.` };
      shared = true;
    }
    for (const r of this.agents.values()) if (r.holdOnly !== true && r.groupId === groupId && r.holder !== ref.id) shared = true;
    if (s && s.groupId !== -1 && s.tabIds.size > 0 && await this.api.tabGroups.get(s.groupId)) return { ok: false, code: "bad_args", message: "This session already has an own group with tabs. This session already has its own group. Save it with save_group, then use another chat for the other group." };
    if (allowClose) {
      for (const r of this.agents.values()) {
        if (r.identity !== ref.identity || r.title !== info.title || r.groupId === groupId) continue;
        const live = r.groupId !== -1 && (await this.api.tabGroups.get(r.groupId))?.title === r.title && await this.liveAgent(r);
        // An unlinked record can still link while its tabs load. That wait ends with the relink window: after it, a tab that never loads (for example one stuck on a "Leave site?" dialog) no longer blocks.
        const waiting = this.startedAt === undefined || this.now() - this.startedAt <= RELINK_WINDOW_MS;
        if (!live && waiting) return { ok: false, code: "forbidden_tab", message: "This group may hold tabs that an earlier approval protects. Wait until its tabs finish loading, then ask again." };
      }
    }
    const tabIds = (await this.queryTabs()).filter(t => t.groupId === groupId).map(t => t.id);
    return { ok: true, already: false, title: info.title, tabCount: tabIds.length, tabIds, shared };
  }

  /**
   * The user approved: checks every rule again, then the group becomes the own group of the session. Every tab is adopted and approved.
   * No tab is moved, closed, reloaded or activated. The agent record is written at once.
   */
  takeGroup(ref: SessionRef, groupId: number, counted: number[], allowClose = false): Promise<RequestCheck> {
    const run = this.reclaiming.then(() => this.serial(ref.id, () => this.takeNow(ref, groupId, counted, allowClose)), () => this.serial(ref.id, () => this.takeNow(ref, groupId, counted, allowClose)));
    this.reclaiming = run.then(() => {}, () => {});
    return run;
  }

  private async takeNow(ref: SessionRef, groupId: number, counted: number[], allowClose: boolean): Promise<RequestCheck> {
    this.session(ref);
    const c = await this.checkRequest(ref, groupId, allowClose);
    if (!c.ok || c.already) return c;
    const members = (await this.queryTabs()).filter(t => t.groupId === groupId);
    if (members.length === 0) return { ok: false, code: "bad_args", message: `Group ${groupId} has no tab.` };
    // Only the tabs the user saw in the prompt may be taken. Removed tabs are fine. A new tab means the user approved something else.
    if (members.some(t => !counted.includes(t.id))) return { ok: false, code: "forbidden_tab", message: "The group changed while the prompt was open. Ask again." };
    const created = new Set<number>(); // tabs the old own-group session made itself: they stay owned, not adopted
    const protectedTabs = new Set<number>(); // tabs an earlier approval protected: allowClose never removes that
    for (const [id, o] of this.sessions) {
      if (id !== ref.id) for (const t of members) if (o.approved?.has(t.id)) protectedTabs.add(t.id);
    }
    for (const r of this.agents.values()) for (const t of r.tabs) if (t.approved === true && members.some(m => m.id === t.id)) protectedTabs.add(t.id);
    // After the relink window an unlinked record of the same identity and title can still hold approved tabs (old tab ids after a browser restart, or a tab that never loaded).
    // They match by URL. allowClose never removes an earlier approval: when an approved tab of such a record has no match, every tab stays approved.
    let allowCloseSkipped = false;
    if (allowClose) {
      const title = (await this.api.tabGroups.get(groupId))?.title;
      const matched = new Set<number>();
      for (const r of this.agents.values()) {
        if (r.identity !== ref.identity || r.title !== title || r.groupId === groupId) continue;
        if (r.groupId !== -1 && await this.liveAgent(r)) continue; // linked: protected by tab id above
        const free = new Map<number, string>(members.map(m => [m.id, m.url]));
        for (const t of r.tabs) {
          if (t.approved !== true) continue;
          const hit = [...free].find(([, url]) => url === t.url);
          if (hit) { free.delete(hit[0]); matched.add(hit[0]); } else allowCloseSkipped = true;
        }
      }
      for (const id of matched) protectedTabs.add(id);
    }
    for (const [id, o] of [...this.sessions]) {
      if (id === ref.id) continue;
      if (o.groupId === groupId && o.identity === ref.identity) for (const t of members) if (o.tabIds.has(t.id) && !o.adopted.has(t.id)) created.add(t.id);
      if (o.groupId === groupId) o.groupId = -1;
      for (const t of members) { o.tabIds.delete(t.id); o.adopted.delete(t.id); o.approved?.delete(t.id); }
      if (o.tabIds.size === 0 && o.groupId === -1 && !this.queues.has(id) && this.grantedGroups(id).length === 0) this.sessions.delete(id);
    }
    const s = this.session(ref);
    s.groupId = groupId;
    for (const t of members) {
      s.tabIds.add(t.id);
      const keep = !allowClose || allowCloseSkipped || protectedTabs.has(t.id) || s.approved?.has(t.id) === true;
      // allowClose: the tab is owned like a created tab (close_tab works, the session end closes it), unless an earlier approval protected it.
      if (keep) { s.approved ??= new Set(); s.approved.add(t.id); if (!created.has(t.id)) s.adopted.add(t.id); }
    }
    this.persist();
    await this.refreshAgents();
    return allowCloseSkipped ? { ...c, allowCloseSkipped: true } : c;
  }

  // ---- grants ------------------------------------------------------------

  grantee(groupId: number): string | undefined { return this.grants.get(groupId); }

  grantedGroups(sessionId: string): number[] {
    return [...this.grants].filter(([, sid]) => sid === sessionId || this.sameRoot(sid, sessionId)).map(([gid]) => gid);
  }

  /** A group no agent uses may be granted to one live session. */
  async grant(groupId: number, sessionId: string): Promise<GrantResult> {
    if (!this.sessions.has(sessionId)) return "no_session";
    if (groupId < 0 || !(await this.api.tabGroups.get(groupId))) return "no_group";
    const current = this.grants.get(groupId);
    // A group that a session of the same root holds is shared with the caller: no change of holder.
    if (current !== undefined && current !== sessionId && this.sameRoot(current, sessionId)) return "ok";
    if ((current !== undefined && current !== sessionId) || [...this.sessions.values()].some(x => x.groupId === groupId)) return "in_use";
    this.grants.set(groupId, sessionId);
    this.dropAgentGroup(groupId);
    this.persist();
    return "ok";
  }

  revoke(groupId: number): void {
    if (this.grants.delete(groupId)) this.persist();
  }

  revokeAll(): void {
    if (this.grants.size === 0) return;
    this.grants.clear();
    this.persist();
  }

  /** Revokes grants whose group is gone (closed by the user). */
  async pruneGrants(): Promise<void> {
    let dropped = false;
    for (const gid of [...this.grants.keys()]) if (!(await this.api.tabGroups.get(gid))) { this.grants.delete(gid); dropped = true; }
    if (dropped) this.persist();
  }

  private hasInterest(sessionId: string): boolean {
    for (const m of this.interests.values()) if (m.has(sessionId)) return true;
    return false;
  }

  /** A sibling reused the tab: it stays open until that sibling ends too. */
  private addInterest(ref: SessionRef, tabId: number): void {
    const root = ref.rootChatId ?? this.sessions.get(ref.id)?.rootChatId;
    if (root === undefined) return;
    const m = this.interests.get(tabId) ?? new Map<string, TabInterest>();
    const s = this.sessions.get(ref.id);
    m.set(ref.id, { sessionId: ref.id, identity: ref.identity, label: s?.label || ref.label, ...((s?.chatId ?? ref.chatId) !== undefined ? { chatId: (s?.chatId ?? ref.chatId)! } : {}), rootChatId: root });
    this.interests.set(tabId, m);
    this.persist();
  }

  /** The session ended explicitly: it no longer holds any interest. */
  private dropInterests(sessionId: string): void {
    for (const [t, m] of [...this.interests]) if (m.delete(sessionId) && m.size === 0) this.interests.delete(t);
  }

  /**
   * Sessions matching `identity` and `thread` (by `chatId` when `scope === "thread"`, or `rootChatId || chatId` when `scope === "root"`)
   * that still hold reuse interests (even if the session itself already expired from `this.sessions`).
   */
  interestSessionIdsForThread(identity: string, thread: string, scope: "thread" | "root"): Array<{ id: string; identity: string; label: string }> {
    const out = new Map<string, { id: string; identity: string; label: string }>();
    for (const m of this.interests.values()) {
      for (const i of m.values()) {
        if (i.identity !== identity) continue;
        const match = scope === "root" ? (i.rootChatId === thread || i.chatId === thread) : i.chatId === thread;
        if (match && !out.has(i.sessionId)) out.set(i.sessionId, { id: i.sessionId, identity: i.identity, label: i.label });
      }
    }
    return [...out.values()];
  }

  /** The live sibling of the same root that uses the same group as `s`: it takes over the tabs of a session that ends. Never a session of another group, root or identity. */
  private heirOf(id: string, s: SessionTabs): SessionTabs | undefined {
    if (s.groupId === -1) return undefined;
    for (const o of this.siblingIds(id)) {
      const os = this.sessions.get(o)!;
      if (os.groupId === s.groupId && os.identity === s.identity && this.holderLive(o)) return os;
    }
    return undefined;
  }

  // ---- tabs that wait for the user ---------------------------------------

  /** A sibling of the same identity and root that reused the tab and has not ended. It need not be live. */
  private interestHeir(id: string, s: SessionTabs, tabId: number): TabInterest | undefined {
    for (const i of this.interests.get(tabId)?.values() ?? []) {
      if (i.sessionId === id || i.identity !== s.identity || s.rootChatId === undefined || i.rootChatId !== s.rootChatId) continue;
      const o = this.sessions.get(i.sessionId);
      if (o && (o.identity !== i.identity || (o.groupId !== -1 && o.groupId !== s.groupId))) continue; // it moved to another group: no sharing
      return i;
    }
    return undefined;
  }

  /** A tab waits for the user (a dialog, or wait_for_user): a session end never closes it, and no timer releases it. Persisted. */
  holdForUser(sessionId: string, tabId: number, reason: UserHoldReason, note?: string): void {
    const s = this.sessions.get(sessionId);
    const old = this.userHolds.get(tabId);
    const identity = s?.identity ?? old?.identity ?? "";
    const rootChatId = s?.rootChatId ?? old?.rootChatId;
    const h: UserHold = { sessionId, identity, ...(rootChatId !== undefined ? { rootChatId } : {}), at: old?.at ?? this.now(), dialog: old?.dialog === true || reason === "dialog", user: old?.user === true || reason === "user", ...(note !== undefined && note !== "" ? { note: note.slice(0, 200) } : old?.note !== undefined ? { note: old.note } : {}) };
    this.userHolds.set(tabId, h);
    this.persist();
    this.recordHolds();
  }

  /** Writes the wait_for_user flags into the group record at once, so a browser restart right after the mark still finds them. */
  private recordHolds(): void { void this.refreshAgents().catch(() => {}); }

  /** One kind of wait ended (the dialog closed, or wait_for_user release). The tab becomes ordinary when no wait is left. */
  releaseUserHold(tabId: number, reason?: UserHoldReason): void {
    const h = this.userHolds.get(tabId);
    if (!h) return;
    if (reason === "dialog") h.dialog = false; else if (reason === "user") { h.user = false; delete h.note; } else { h.dialog = false; h.user = false; }
    if (!h.dialog && !h.user) this.userHolds.delete(tabId);
    this.persist();
    this.recordHolds();
  }

  /** True while the tab waits for the user. */
  isHeldForUser(tabId: number): boolean { return this.userHolds.has(tabId); }

  /** True while the agent marked the tab with wait_for_user. A dialog alone does not count: the agent answers it with handle_dialog. */
  isUserWait(tabId: number): boolean { return this.userHolds.get(tabId)?.user === true; }

  userHold(tabId: number): UserHold | undefined { return this.userHolds.get(tabId); }

  /**
   * May this session release the wait on the tab? The holder identity must match. The session must own the tab, or be of the same root as the holder
   * (the holder ended and the tab has no owner, or a sibling holds it). Another identity, another root or a session with no root never releases it.
   */
  mayReleaseHold(ref: SessionRef, tabId: number): boolean {
    const h = this.userHolds.get(tabId);
    if (!h) return true;
    if (h.identity !== ref.identity) return false;
    if (this.owns(ref.id, tabId, ref.identity) || h.sessionId === ref.id) return true;
    return h.rootChatId !== undefined && h.rootChatId === ref.rootChatId;
  }

  /** The tab ids that wait for the user (a copy). */
  userHeldTabs(): number[] { return [...this.userHolds.keys()]; }

  /** The session ended: its grants go and it is dropped when it holds no tabs. */
  endSession(id: string): void {
    this.captureFlags(id); // the saved groups it holds keep what it owned and what the user approved
    for (const [gid, sid] of [...this.grants]) {
      if (sid !== id) continue;
      const saved = [...this.saved.values()].find(g => g.groupId === gid);
      if (saved) this.stripSavedTabs(saved.tabIds); // a saved group nobody holds has no session owner
      this.grants.delete(gid);
    }
    if (this.sessions.get(id)?.tabIds.size === 0) this.sessions.delete(id);
    this.lastSeen.delete(id);
    this.lastCall.delete(id); this.callStored.delete(id);
    this.persist();
  }

  /**
   * The session ended for good: closes the tabs it created, releases the ones it adopted (ungrouped only when they sit in its own group),
   * revokes its grants and drops it. Tabs in a user-granted group are never touched.
   */
  closeSession(id: string, identity?: string, opts: { keepActive?: boolean } = {}): Promise<void> {
    return this.serial(id, async () => {
      const s = this.sessions.get(id);
      this.captureFlags(id); // before the session is dropped: a later session of the chat regains the same flags
      if (s) {
        const granted = new Set(this.grantedGroups(id));
        const adopted = [...s.tabIds].filter(t => s.adopted.has(t));
        const created = [...s.tabIds].filter(t => !s.adopted.has(t));
        if (s.groupId !== -1 && !granted.has(s.groupId)) {
          const release: number[] = [];
          for (const tabId of adopted) {
            const tab = await this.api.tabs.get(tabId).catch(() => undefined);
            if (tab && tab.groupId === s.groupId && !s.approved?.has(tabId) && !this.userHolds.has(tabId)) release.push(tabId); // an approved group stays grouped; a tab that waits for the user stays where it is
          }
          if (release.length > 0) await this.api.tabs.ungroup(release).catch(() => {});
        }
        // A live sibling of the same root that uses the SAME group takes over the created tabs that sit in that group: they stay in use.
        // A sibling in another group, or none, never receives a tab. A tab that is not in the shared group closes as before.
        const heir = identity === undefined || identity === s.identity ? this.heirOf(id, s) : undefined;
        for (const tabId of created) {
          if (s.approved?.has(tabId)) continue; // an approved tab is never closed
          const tab = await this.api.tabs.get(tabId).catch(() => undefined);
          if (!tab) continue; // the user already closed it
          if (opts.keepActive === true && tab.active) continue; // a caller may ask to keep the tab the user is looking at
          if (heir && tab.groupId === s.groupId) { heir.tabIds.add(tabId); continue; }
          // A sibling that reused this tab and has not ended keeps it, however long it was quiet. It becomes the owner (a created tab, not adopted).
          const keeper = tab.groupId === s.groupId && s.groupId !== -1 ? this.interestHeir(id, s, tabId) : undefined;
          if (keeper) {
            const ks = this.session({ id: keeper.sessionId, identity: keeper.identity, label: keeper.label, ...(keeper.chatId !== undefined ? { chatId: keeper.chatId } : {}), rootChatId: keeper.rootChatId });
            ks.tabIds.add(tabId);
            if (ks.groupId === -1) ks.groupId = s.groupId;
            this.interests.get(tabId)?.delete(keeper.sessionId);
            continue;
          }
          if (this.userHolds.has(tabId)) continue; // waits for the user: left open and grouped, owned by nobody
          await this.api.tabs.remove(tabId).catch(() => {});
        }
        if (heir) {
          const heirId = [...this.sessions].find(([, o]) => o === heir)![0];
          for (const r of this.agents.values()) if (r.holder === id && r.groupId === s.groupId) r.holder = heirId;
          for (const [t, h] of this.userHolds) if (h.sessionId === id && heir.tabIds.has(t)) h.sessionId = heirId;
          this.persist();
          await this.persistAgents();
        }
      }
      this.sessions.delete(id);
      this.dropInterests(id);
      this.endSession(id);
      let dropped = false;
      let live: TabInfo[] | undefined;
      for (const [k, r] of [...this.agents]) {
        if (r.holder !== id || (identity !== undefined && r.identity !== identity)) continue;
        // A tab that waits for the user keeps only its flag: the record turns hold-only, so a browser restart cannot lose the protection. No authority stays.
        const held = r.tabs.some(t => this.userHolds.get(t.id)?.user === true);
        const members = held && r.groupId !== -1 ? (live ??= await this.queryTabs()).filter(t => t.groupId === r.groupId) : [];
        if (members.some(t => this.userHolds.get(t.id)?.user === true)) {
          const ids = new Set(r.tabs.map(t => t.id));
          const keep = members.filter(t => ids.has(t.id)).sort((x, y) => x.windowId - y.windowId || x.index - y.index);
          this.agents.set(k, { identity: r.identity, label: r.label, title: r.title, color: r.color, groupId: r.groupId, tabs: keep.map(t => TabManager.agentTab(t, false, false, r.tabs.find(x => x.id === t.id)?.approved === true, this.userHolds.get(t.id)?.user === true)), holder: r.holder, ...(r.rootChatId !== undefined ? { rootChatId: r.rootChatId } : {}), holdOnly: true, updatedAt: this.now() });
        } else this.agents.delete(k);
        dropped = true;
      }
      // A record of a group with no live tab is an orphan: Chrome removes the empty group itself.
      for (const [k, r] of [...this.agents]) if (s && (identity === undefined || identity === s.identity) && r.identity === s.identity && r.groupId === s.groupId && s.groupId !== -1 && !(await this.api.tabGroups.get(r.groupId))) { this.agents.delete(k); dropped = true; }
      if (dropped) await this.persistAgents();
    });
  }

  /** Records that the session just made a call, registering it when it has no tabs yet (so it can be granted a group). */
  /** A call of the session starts: the session is live until the call ends, however long it runs. */
  callStarted(sessionId: string): void {
    this.busy.set(sessionId, (this.busy.get(sessionId) ?? 0) + 1);
    this.markCall(sessionId);
  }

  callEnded(sessionId: string): void {
    const n = (this.busy.get(sessionId) ?? 1) - 1;
    if (n <= 0) this.busy.delete(sessionId); else this.busy.set(sessionId, n);
    this.markCall(sessionId);
  }

  /** Records a call from the session. Returns true when the session's name changed (e.g. after /rename). */
  touch(ref: SessionRef): boolean {
    this.markCall(ref.id);
    const stored = this.sessions.get(ref.id);
    if (stored && stored.identity !== ref.identity) return false;
    const before = stored?.label;
    this.session(ref);
    // An empty label (a caller that does not know the name) never renames the group.
    const renamed = before !== undefined && ref.label !== "" && before !== ref.label;
    if (renamed) void this.retitle(ref).catch(() => {});
    else if (stored && stored.groupId !== -1 && ref.label !== "" && !isFallbackLabel(ref.label) && !this.titleChecked.has(ref.id)) {
      // First verified title of this session: a group that still shows a provisional (folder or generic) title gets it. A verified title is never replaced here.
      this.titleChecked.add(ref.id);
      void this.serial(ref.id, async () => { const s = this.sessions.get(ref.id); if (s && s.groupId !== -1) await this.refreshTitle(ref, s.groupId, this.groupColour(ref, s)); }).catch(() => {});
    }
    return renamed;
  }

  /** Sessions whose verified title was already offered to their group. */
  private readonly titleChecked = new Set<string>();

  /** Retitles the session's OWN group. A group the user granted keeps the user's title. */
  private retitle(ref: SessionRef): Promise<void> {
    return this.serial(ref.id, async () => {
      const s = this.sessions.get(ref.id);
      if (!s || s.groupId === -1 || this.grants.has(s.groupId)) return;
      // A child of a root thread never renames the shared group: only the root thread names it.
      if (s.rootChatId !== undefined && s.chatId !== s.rootChatId && this.siblingIds(ref.id).some(id => this.sessions.get(id)!.groupId === s.groupId)) { await this.refreshTitle(ref, s.groupId, this.groupColour(ref, s)); return; }
      const info = await this.api.tabGroups.get(s.groupId);
      if (!info) return;
      // A fallback label never overwrites a verified title: only a provisional one.
      if (isFallbackLabel(ref.label) && !isProvisionalTitle(info.title)) return;
      await this.api.tabGroups.update(s.groupId, { title: groupTitle(ref.label), color: this.groupColour(ref, this.sessions.get(ref.id)) });
    });
  }

  /** Called with the id of a session that expired from idleness. The state clears its stop block there. */
  onExpired?: (sessionId: string) => void;

  /** Ends sessions that made no call for SESSION_END_MS. */
  expireIdle(): void {
    for (const id of [...this.sessions.keys()]) {
      const seen = this.lastSeen.get(id);
      if (seen === undefined) this.lastSeen.set(id, this.now());
      else if (this.now() - seen > SESSION_END_MS) { this.endSession(id); this.onExpired?.(id); }
    }
    void this.pruneGone().catch(() => {});
  }

  /**
   * Drops records of tabs that are genuinely gone (the user closed them, or Chrome did). Time alone never closes, releases or hands over a tab:
   * only an explicit session end (closeSession) or the user does. A session with no tab left, no grant and no queued work is dropped.
   */
  async pruneGone(): Promise<void> {
    const live = new Set((await this.queryTabs()).map(t => t.id));
    let changed = false;
    for (const [id, s] of [...this.sessions]) {
      for (const t of [...s.tabIds]) if (!live.has(t)) { s.tabIds.delete(t); s.adopted.delete(t); s.approved?.delete(t); changed = true; }
      if (s.tabIds.size === 0 && !this.queues.has(id) && this.grantedGroups(id).length === 0 && !this.hasInterest(id)) { this.sessions.delete(id); changed = true; }
    }
    for (const t of [...this.interests.keys()]) if (!live.has(t)) { this.interests.delete(t); changed = true; }
    for (const t of [...this.userHolds.keys()]) if (!live.has(t)) { this.userHolds.delete(t); changed = true; }
    if (changed) this.persist();
  }

  /** True when the tab sits in a group the user granted to this session. */
  inGrantedGroup(sessionId: string, identity: string, tab: TabInfo): boolean {
    const s = this.sessions.get(sessionId);
    return s !== undefined && s.identity === identity && tab.groupId !== -1 && ((g) => g === sessionId || (g !== undefined && this.sameRoot(g, sessionId)))(this.grants.get(tab.groupId));
  }

  /** Opens a tab inside a granted group. The group keeps its title and colour. */
  createInGranted(ref: SessionRef, groupId: number, url?: string, opts?: { splitWithTabId?: number; windowId?: number }): Promise<TabInfo | undefined> {
    return this.serial(ref.id, async () => {
      if (!this.grantedGroups(ref.id).includes(groupId) || !(await this.api.tabGroups.get(groupId))) return undefined;
      const tab = await this.api.tabs.create(url, opts);
      const s = this.session(ref);
      s.tabIds.add(tab.id);
      s.adopted.add(tab.id); // sits in the user's group: stays open when the session ends
      try { await this.api.tabs.group([tab.id], groupId); } finally { this.persist(); }
      this.scheduleSavedRefresh();
      return tab;
    });
  }

  /** True only when the session id AND the identity that created it both match. */
  owns(sessionId: string, tabId: number, identity: string): boolean {
    const s = this.sessions.get(sessionId);
    if (s !== undefined && s.identity === identity && s.tabIds.has(tabId) && !this.savedHeldElsewhere(tabId, sessionId)) return true;
    return s !== undefined && s.identity === identity && this.siblingOwns(sessionId, tabId);
  }

  /** True when the tab sits in an open saved group (held or not). */
  inSavedGroup(tabId: number): boolean {
    for (const g of this.saved.values()) if (g.groupId !== -1 && g.tabIds.includes(tabId)) return true;
    return false;
  }

  /**
   * adopt_tab on a tab that another session of the same identity owns, when that session is dead: not live (no call for HOLDER_LIVE_MS,
   * none running), not a chat panel, holding no grant. The tab leaves the old session so the caller can take it. A live holder keeps it.
   * The tab joins the caller's session at once, with the approved flag, and the chat record stops counting it as owned, so the old chat cannot take it back later.
   * Returns false when the tab stays with its holder.
   */
  releaseDeadHolder(ref: SessionRef, tabId: number): boolean {
    const oid = this.ownerOf(tabId);
    if (oid === undefined) return true;
    const o = this.sessions.get(oid)!;
    // The same session id under another identity is another session: never given up.
    if (oid === ref.id || o.identity !== ref.identity || o.chat === true || this.holderLive(oid) || this.queues.has(oid) || this.grantedGroups(oid).length > 0) return false;
    // The tab moves to the caller in this same synchronous step: addToSession runs later in the queue of the caller, and a tab without an owner in between could be adopted by a session of another identity.
    const s = this.session(ref);
    o.tabIds.delete(tabId);
    o.adopted.delete(tabId);
    s.tabIds.add(tabId);
    s.adopted.add(tabId);
    if (o.approved?.delete(tabId)) {
      s.approved ??= new Set();
      s.approved.add(tabId);
    }
    let touched = false;
    for (const r of this.agents.values()) for (const x of r.tabs) if (x.id === tabId && x.owned) { x.owned = false; touched = true; }
    if (touched) void this.persistAgents();
    this.persist();
    return true;
  }

  ownerOf(tabId: number): string | undefined {
    for (const [id, s] of this.sessions) if (s.tabIds.has(tabId) && !this.savedHeldElsewhere(tabId, id)) return id;
    return undefined;
  }

  /** Old tab ids that Chrome replaced, with the time of the replacement. */
  private readonly replacedAt = new Map<number, number>();
  /** Memory of tabs that a removal event dropped, kept briefly in case onReplaced arrives after onRemoved. */
  private readonly tombstones = new Map<number, { at: number; sessions: Array<{ id: string; adopted: boolean; approved: boolean; owned: boolean; whole?: SessionTabs }>; links: string[] }>();

  private recentlyReplaced(tabId: number): boolean {
    const at = this.replacedAt.get(tabId);
    if (at === undefined) return false;
    if (this.now() - at <= REPLACE_WINDOW_MS) return true;
    this.replacedAt.delete(tabId);
    return false;
  }

  /** True when a session, a chat link, a saved group or an agent record already holds the tab. */
  private tabInUse(tabId: number): boolean {
    for (const s of this.sessions.values()) if (s.tabIds.has(tabId) || s.adopted.has(tabId) || s.approved?.has(tabId)) return true;
    for (const set of this.links.values()) if (set.has(tabId)) return true;
    for (const g of this.saved.values()) if (g.tabIds.includes(tabId)) return true;
    for (const r of this.agents.values()) if (r.tabs.some(t => t.id === tabId)) return true;
    return false;
  }

  /**
   * Chrome gave a tab a new id (prerender activation, restore of a discarded tab). The tab keeps its place in every session, grant, saved group,
   * agent record and chat link. An unknown old id changes nothing, unless a removal of that id arrived a moment ago: then the tab is restored.
   */
  replaced(addedTabId: number, removedTabId: number): void {
    if (addedTabId === removedTabId) return;
    // The new id must not already belong to anything: a replace never merges two tabs.
    if (this.tabInUse(addedTabId)) return;
    const now = this.now();
    for (const [id, at] of this.replacedAt) if (now - at > REPLACE_WINDOW_MS) this.replacedAt.delete(id);
    for (const [id, t] of this.tombstones) if (now - t.at > REPLACE_WINDOW_MS) this.tombstones.delete(id);
    let touched = false;
    const swapSet = (set: Set<number> | undefined): boolean => {
      if (!set || !set.has(removedTabId)) return false;
      set.delete(removedTabId); set.add(addedTabId);
      return true;
    };
    for (const s of this.sessions.values()) {
      if (swapSet(s.tabIds)) touched = true;
      swapSet(s.adopted);
      swapSet(s.approved);
    }
    const tomb = this.tombstones.get(removedTabId);
    // Restore from a removal only for a tab id that is new: a tab that was known before is a user tab, not the replacement.
    if (!touched && tomb && !this.knownTabs.has(addedTabId)) {
      // onRemoved came first and dropped the tab: put it back.
      for (const t of tomb.sessions) {
        let s = this.sessions.get(t.id);
        if (!s && t.whole) { s = t.whole; this.sessions.set(t.id, s); }
        if (!s) continue;
        s.tabIds.add(addedTabId);
        if (t.adopted) s.adopted.add(addedTabId);
        if (t.approved) (s.approved ??= new Set()).add(addedTabId);
        touched = true;
      }
      for (const id of tomb.links) { const set = this.links.get(id) ?? new Set<number>(); set.add(addedTabId); this.links.set(id, set); touched = true; }
    }
    this.tombstones.delete(removedTabId);
    const hold = this.userHolds.get(removedTabId);
    if (hold) { this.userHolds.delete(removedTabId); this.userHolds.set(addedTabId, hold); touched = true; }
    const intr = this.interests.get(removedTabId);
    if (intr) { this.interests.delete(removedTabId); this.interests.set(addedTabId, intr); touched = true; }
    if (this.popups.delete(removedTabId)) { this.popups.add(addedTabId); touched = true; }
    const changed: string[] = [];
    for (const [id, set] of this.links) if (swapSet(set)) { changed.push(id); touched = true; }
    let savedChanged = false;
    for (const g of this.saved.values()) {
      const i = g.tabIds.indexOf(removedTabId);
      if (i !== -1) { g.tabIds[i] = addedTabId; savedChanged = true; touched = true; }
    }
    let agentsChanged = false;
    for (const r of this.agents.values()) for (const t of r.tabs) if (t.id === removedTabId) { t.id = addedTabId; agentsChanged = true; touched = true; }
    if (!touched) return;
    this.know(addedTabId);
    this.replacedAt.set(removedTabId, now);
    this.persist();
    if (savedChanged) void this.persistSaved();
    if (agentsChanged) void this.persistAgents();
    for (const id of changed) this.linksChanged(id);
    this.scheduleSavedRefresh();
  }

  /** Drop a tab from every session (tab closed, by the user or by us). `remember`: keep a short memory of it, for an onReplaced that follows. */
  forget(tabId: number, remember = false): void {
    const tomb: { at: number; sessions: Array<{ id: string; adopted: boolean; approved: boolean; owned: boolean; whole?: SessionTabs }>; links: string[] } = { at: this.now(), sessions: [], links: [] };
    for (const [id, set] of this.links) if (set.has(tabId)) tomb.links.push(id);
    for (const [id, s] of this.sessions) {
      if (!s.tabIds.has(tabId)) continue;
      const entry: { id: string; adopted: boolean; approved: boolean; owned: boolean; whole?: SessionTabs } = { id, adopted: s.adopted.has(tabId), approved: s.approved?.has(tabId) === true, owned: true };
      if (s.tabIds.size === 1 && !this.queues.has(id) && this.grantedGroups(id).length === 0) entry.whole = { ...s, tabIds: new Set(), adopted: new Set(), ...(s.approved ? { approved: new Set<number>() } : {}) };
      tomb.sessions.push(entry);
    }
    if (remember && (tomb.sessions.length > 0 || tomb.links.length > 0)) this.tombstones.set(tabId, tomb);
    for (const [id, s] of this.sessions) {
      s.tabIds.delete(tabId);
      s.adopted.delete(tabId);
      s.approved?.delete(tabId);
      if (s.tabIds.size === 0 && !this.queues.has(id) && this.grantedGroups(id).length === 0) this.sessions.delete(id); // session over: Chrome drops the empty group itself
    }
    this.userHolds.delete(tabId);
    this.interests.delete(tabId);
    this.popups.delete(tabId);
    const changed: string[] = [];
    for (const [id, set] of this.links) if (set.delete(tabId)) { changed.push(id); if (set.size === 0) this.links.delete(id); }
    this.persist();
    for (const id of changed) this.linksChanged(id);
  }

  private snapshot(): Record<string, unknown> {
    const data = [...this.sessions].map(([id, s]) => ({ id, groupId: s.groupId, identity: s.identity, label: s.label, ...(s.chatId !== undefined ? { chatId: s.chatId } : {}), ...(s.rootChatId !== undefined ? { rootChatId: s.rootChatId } : {}), tabIds: [...s.tabIds], adoptedTabIds: [...s.adopted], ...(s.approved && s.approved.size > 0 ? { approvedTabIds: [...s.approved] } : {}), ...(s.chat ? { chat: true } : {}), ...(s.color !== undefined ? { color: s.color } : {}) }));
    const interests = [...this.interests].map(([tabId, m]) => ({ tabId, sessions: [...m.values()] }));
    const grants = [...this.grants].map(([groupId, sessionId]) => ({ groupId, sessionId }));
    const userHolds = [...this.userHolds].map(([tabId, h]) => ({ tabId, ...h }));
    const popups = [...this.popups];
    const chatLinks = [...this.links].map(([sessionId, tabIds]) => ({ sessionId, tabIds: [...tabIds] }));
    return { [SESSIONS_KEY]: data, [GRANTS_KEY]: grants, [CHAT_LINKS_KEY]: chatLinks, [LAST_CALLS_KEY]: Object.fromEntries([...this.lastCall].filter(([, at]) => this.now() - at <= HOLDER_LIVE_MS)), [USER_HOLDS_KEY]: userHolds, [POPUPS_KEY]: popups, [INTERESTS_KEY]: interests };
  }

  private persist(): void {
    void this.api.sessionStorage.set(this.snapshot()).catch(() => {});
  }

  /**
   * Before the extension reloads itself (self-update): chrome.storage.session is cleared by a reload, so the sessions
   * and grants are handed to the next instance through chrome.storage.local. Tab and group ids stay valid.
   */
  async handover(): Promise<void> {
    const started = (await this.api.sessionStorage.get([RUN_STARTED_KEY]))[RUN_STARTED_KEY];
    await this.api.storage.set({ [HANDOVER_KEY]: { at: this.now(), ...this.snapshot(), ...(typeof started === "number" ? { [RUN_STARTED_KEY]: started } : {}) } });
  }

  /** Rebuild ownership and grants after a service-worker restart or a self-update reload; tabs and groups that no longer exist are dropped. */
  async load(): Promise<void> {
    let done!: () => void;
    this.loadingAgents = new Promise<void>(r => { done = r; });
    try {
      await this.loadSessions();
      await this.loadSaved(); // after the sessions, so a session's own group is never linked to a saved group
      await this.loadAgents(); // after the saved groups: an explicit save wins
      await this.relinkPool();
      this.startedAt = await this.runStart();
    } finally {
      this.loadingAgents = undefined;
      done();
    }
  }

  /** First start of this browser run. chrome.storage.session survives a service worker restart, so a restart reuses it. */
  private async runStart(): Promise<number> {
    const at = (await this.api.sessionStorage.get([RUN_STARTED_KEY]))[RUN_STARTED_KEY];
    if (typeof at === "number" && at <= this.now()) return at;
    const now = this.now();
    await this.api.sessionStorage.set({ [RUN_STARTED_KEY]: now }).catch(() => {});
    return now;
  }

  private async loadSessions(): Promise<void> {
    let stored = await this.api.sessionStorage.get([SESSIONS_KEY, GRANTS_KEY, CHAT_LINKS_KEY, LAST_CALLS_KEY, USER_HOLDS_KEY, POPUPS_KEY, INTERESTS_KEY]);
    const handed = (await this.api.storage.get([HANDOVER_KEY]))[HANDOVER_KEY] as ({ at?: number } & Record<string, unknown>) | undefined;
    if (handed) {
      await this.api.storage.remove([HANDOVER_KEY]);
      if (!Array.isArray(stored[SESSIONS_KEY]) && typeof handed.at === "number" && this.now() - handed.at < HANDOVER_MAX_AGE_MS) {
        stored = handed;
        await this.api.sessionStorage.set({ [SESSIONS_KEY]: handed[SESSIONS_KEY], [GRANTS_KEY]: handed[GRANTS_KEY], [CHAT_LINKS_KEY]: handed[CHAT_LINKS_KEY] ?? [], [LAST_CALLS_KEY]: handed[LAST_CALLS_KEY] ?? {}, [USER_HOLDS_KEY]: handed[USER_HOLDS_KEY] ?? [], [POPUPS_KEY]: handed[POPUPS_KEY] ?? [], [INTERESTS_KEY]: handed[INTERESTS_KEY] ?? [], ...(typeof handed[RUN_STARTED_KEY] === "number" ? { [RUN_STARTED_KEY]: handed[RUN_STARTED_KEY] } : {}) });
      }
    }
    const raw = stored[SESSIONS_KEY];
    // Tabs that wait for the user outlive their session: they load even when no session is left. Only tabs that still exist stay held.
    const storedHolds = stored[USER_HOLDS_KEY];
    if (Array.isArray(storedHolds) && storedHolds.length > 0) {
      const present = new Set((await this.queryTabs()).map(t => t.id));
      for (const h of storedHolds as Array<{ tabId?: unknown; sessionId?: unknown; reason?: unknown; at?: unknown; identity?: unknown; rootChatId?: unknown; dialog?: unknown; user?: unknown; note?: unknown }>) {
        if (typeof h.tabId !== "number" || typeof h.sessionId !== "string" || !present.has(h.tabId)) continue;
        // Older data has `reason: "dialog"` and no identity. The flags decide; an entry with none counts as a dialog.
        const user = h.user === true;
        const dialog = h.dialog === true || !user;
        const root = typeof h.rootChatId === "string" ? h.rootChatId : undefined;
        this.userHolds.set(h.tabId, { sessionId: h.sessionId, identity: typeof h.identity === "string" ? h.identity : "", ...(root !== undefined ? { rootChatId: root } : {}), at: typeof h.at === "number" ? h.at : this.now(), dialog, user, ...(typeof h.note === "string" ? { note: h.note } : {}) });
      }
    }
    const storedInterests = stored[INTERESTS_KEY];
    if (Array.isArray(storedInterests) && storedInterests.length > 0) {
      const present = new Set((await this.queryTabs()).map(t => t.id));
      for (const e of storedInterests as Array<{ tabId?: unknown; sessions?: unknown }>) {
        if (typeof e.tabId !== "number" || !present.has(e.tabId) || !Array.isArray(e.sessions)) continue;
        const m = new Map<string, TabInterest>();
        for (const i of e.sessions as Array<Partial<TabInterest>>) if (typeof i.sessionId === "string" && typeof i.identity === "string" && typeof i.label === "string" && typeof i.rootChatId === "string") m.set(i.sessionId, { sessionId: i.sessionId, identity: i.identity, label: i.label, ...(typeof i.chatId === "string" ? { chatId: i.chatId } : {}), rootChatId: i.rootChatId });
        if (m.size > 0) this.interests.set(e.tabId, m);
      }
    }
    const storedPopups = stored[POPUPS_KEY];
    if (Array.isArray(storedPopups) && storedPopups.length > 0) {
      const present = new Set((await this.queryTabs()).map(t => t.id));
      for (const id of storedPopups) if (typeof id === "number" && present.has(id)) this.popups.add(id);
    }
    if (!Array.isArray(raw)) return;
    const calls = stored[LAST_CALLS_KEY];
    if (typeof calls === "object" && calls !== null) for (const [id, at] of Object.entries(calls)) if (typeof at === "number" && this.now() - at <= HOLDER_LIVE_MS) { this.lastCall.set(id, at); this.callStored.set(id, at); }
    const live = new Set((await this.queryTabs()).map(t => t.id));
    const storedLinks = stored[CHAT_LINKS_KEY];
    if (Array.isArray(storedLinks)) {
      for (const e of storedLinks as Array<{ sessionId?: unknown; tabIds?: unknown }>) {
        if (typeof e.sessionId !== "string" || !Array.isArray(e.tabIds)) continue;
        const ids = e.tabIds.filter((t): t is number => typeof t === "number" && live.has(t));
        if (ids.length > 0) this.links.set(e.sessionId, new Set(ids));
        if (ids.length !== e.tabIds.length) this.linksChanged(e.sessionId);
      }
    }
    const grants = Array.isArray(stored[GRANTS_KEY]) ? stored[GRANTS_KEY] as Array<{ groupId: number; sessionId: string }> : [];
    for (const e of raw as Array<{ id: string; groupId: number; identity: string; label: string; chatId?: string; rootChatId?: string; tabIds: number[]; adoptedTabIds?: number[]; approvedTabIds?: number[]; chat?: boolean; color?: string }>) {
      const tabIds = new Set(e.tabIds.filter(id => live.has(id)));
      const adopted = new Set((e.adoptedTabIds ?? []).filter(id => tabIds.has(id))); // older data has no split: every tab counts as created
      if (tabIds.size > 0 || grants.some(g => g.sessionId === e.id)) this.sessions.set(e.id, { groupId: e.groupId, tabIds, adopted, ...(e.approvedTabIds?.some(id => tabIds.has(id)) ? { approved: new Set(e.approvedTabIds.filter(id => tabIds.has(id))) } : {}), identity: e.identity, label: e.label, ...(typeof e.chatId === "string" ? { chatId: e.chatId } : {}), ...(typeof e.rootChatId === "string" ? { rootChatId: e.rootChatId } : {}), ...(e.chat ? { chat: true as const } : {}), ...(typeof e.color === "string" ? { color: e.color } : {})});
    }
    for (const g of grants) if (this.sessions.has(g.sessionId)) this.grants.set(g.groupId, g.sessionId);
    await this.pruneGrants();
  }

  /** Ids of the other sessions of the same identity and the same root T3 thread (a parent, children and grandchildren). They share one tab group. */
  private siblingIds(sessionId: string): string[] {
    const me = this.sessions.get(sessionId);
    if (!me || me.chat === true || me.rootChatId === undefined) return [];
    return [...this.sessions].filter(([id, o]) => id !== sessionId && o.chat !== true && o.identity === me.identity && o.rootChatId === me.rootChatId).map(([id]) => id);
  }

  /** True when the two sessions belong to one root T3 thread of one identity. */
  sameRoot(a: string, b: string): boolean { return a !== b && this.siblingIds(a).includes(b); }

  /** True when a session of the same root owns the tab. The caller may use it, and a live sibling never blocks it. */
  siblingOwns(sessionId: string, tabId: number): boolean {
    return this.siblingIds(sessionId).some(id => this.sessions.get(id)!.tabIds.has(tabId));
  }

  /** The tabs of the sessions of the same root. */
  siblingTabIds(sessionId: string): Set<number> {
    const out = new Set<number>();
    for (const id of this.siblingIds(sessionId)) for (const t of this.sessions.get(id)!.tabIds) out.add(t);
    return out;
  }

  private session(ref: SessionRef): SessionTabs {
    let s = this.sessions.get(ref.id);
    // A caller of another identity never changes a stored session (same session id, other token): it gets a detached empty one.
    if (s && s.identity !== ref.identity) return { groupId: -1, tabIds: new Set(), adopted: new Set(), identity: ref.identity, label: ref.label };
    if (!s) {
      s = { groupId: -1, tabIds: new Set(), adopted: new Set(), identity: ref.identity, label: ref.label };
      this.sessions.set(ref.id, s);
    }
    if (ref.label !== "") s.label = ref.label;
    if (ref.chatId !== undefined) s.chatId = ref.chatId;
    if (ref.rootChatId !== undefined) s.rootChatId = ref.rootChatId;
    if (ref.chat === true) s.chat = true;
    if (ref.color !== undefined) s.color = ref.color;
    return s;
  }

  /** A chat group takes the chat's palette colour. Every other session keeps its identity colour. */
  private groupColour(ref: SessionRef, s?: SessionTabs): GroupColor {
    const chat = ref.chat === true || s?.chat === true;
    const hex = ref.color ?? s?.color;
    return (chat && hex !== undefined ? CHAT_PALETTE.find(p => p.hex === hex)?.group : undefined) ?? colorForIdentity(ref.identity);
  }

  private async newGroup(ref: SessionRef, s: SessionTabs, tabId: number): Promise<void> {
    s.groupId = await this.api.tabs.group([tabId]);
    await this.api.tabGroups.update(s.groupId, { title: groupTitle(ref.label || s.label), color: this.groupColour(ref, s) });
  }

  /** One queue per root thread and identity (else per session): siblings that start together place their tabs one after the other, so they find one group. */
  private placementKey(ref: SessionRef): string {
    const root = ref.rootChatId ?? this.sessions.get(ref.id)?.rootChatId;
    return root !== undefined && ref.chat !== true ? `root:${ref.identity}:${root}` : ref.id;
  }

  /**
   * The group title may improve: a verified title replaces a fallback or technical one. The root thread always names the group;
   * a child only replaces a title that is a fallback, so two stale child titles never fight.
   */
  private async refreshTitle(ref: SessionRef, groupId: number, color: GroupColor): Promise<void> {
    if (ref.label === "" || isFallbackLabel(ref.label) || this.grants.has(groupId)) return;
    const info = await this.api.tabGroups.get(groupId);
    if (!info) return;
    const want = groupTitle(ref.label);
    const isRoot = ref.chatId !== undefined && ref.chatId === ref.rootChatId;
    if (info.title === want || (!isRoot && !isProvisionalTitle(info.title))) return;
    await this.api.tabGroups.update(groupId, { title: want, color }).catch(() => {});
  }

  /** One queue per session id: group creation for a session is strictly serial, so concurrent first calls cannot make two groups. */
  private readonly queues = new Map<string, Promise<void>>();

  private serial<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(() => {}, () => {});
    this.queues.set(sessionId, tail);
    void tail.then(() => { if (this.queues.get(sessionId) === tail) this.queues.delete(sessionId); });
    return run;
  }

  /** Reuses the session's live group, else joins the group of a sibling of the same root, else creates one. */
  private async placeInGroup(ref: SessionRef, s: SessionTabs, tabId: number): Promise<void> {
    if (s.groupId !== -1 && await this.api.tabGroups.get(s.groupId)) {
      try { await this.api.tabs.group([tabId], s.groupId); await this.refreshTitle(ref, s.groupId, this.groupColour(ref, s)); return; } catch { /* group vanished between the check and the call */ }
    }
    s.groupId = -1;
    // One group per root T3 thread: join the live group of a session of the same root before any title lookup or new group.
    for (const sid of this.siblingIds(ref.id)) {
      const sib = this.sessions.get(sid)!;
      if (sib.groupId === -1 || this.grants.has(sib.groupId) || !(await this.api.tabGroups.get(sib.groupId))) continue;
      try {
        await this.api.tabs.group([tabId], sib.groupId);
        s.groupId = sib.groupId;
        // The root thread names the group. A child that made it first may only have a fallback label.
        await this.refreshTitle(ref, sib.groupId, this.groupColour(ref, s));
        return;
      } catch { /* group vanished: try the next sibling */ }
    }
    // A group is never adopted by its title: a title repeats across roots, identities and the user's own groups, also when the label is verified.
    // A group comes back to a chat only through its own record (identity, root and chat id, see reclaim), through a sibling of the same root, or through a saved group.
    await this.newGroup(ref, s, tabId);
  }

  /** Put a tab into the session's group, creating the group on first use (or after the user dissolved it). */
  addToSession(ref: SessionRef, tabId: number, adopted = true): Promise<void> {
    const place = async (): Promise<void> => {
      const s = this.session(ref);
      s.tabIds.add(tabId); // owned even if grouping fails
      if (adopted) s.adopted.add(tabId); else s.adopted.delete(tabId);
      try {
        await this.placeInGroup(ref, s, tabId);
      } finally {
        this.persist();
        this.scheduleSavedRefresh();
      }
    };
    const key = this.placementKey(ref);
    // A sibling group queue runs outside the session queue, so a lone session never waits on itself.
    return key === ref.id ? this.serial(ref.id, place) : this.serial(key, () => this.serial(ref.id, place));
  }

  /**
   * A page in a session tab opened `tab` (target=_blank link, window.open): it belongs to the same session.
   * In a user-granted group it stays there and outlives the session; otherwise it joins the session's own group
   * and is closed with it. Returns the session id, or undefined when the opener is not a session tab.
   */
  async claimOpened(tab: TabInfo, opener: TabInfo): Promise<string | undefined> {
    // A tab of a saved group: the popup joins that group, under its current holder, or alone in the group when nobody holds it. Never another session's group.
    const saved = opener.groupId === -1 ? undefined : [...this.saved.values()].find(g => g.groupId === opener.groupId && g.tabIds.includes(opener.id));
    if (saved) {
      const holder = this.grants.get(saved.groupId);
      const hs = holder === undefined ? undefined : this.sessions.get(holder);
      if (tab.groupId !== saved.groupId) await this.api.tabs.group([tab.id], saved.groupId).catch(() => {});
      if (hs) { hs.tabIds.add(tab.id); hs.adopted.add(tab.id); this.persist(); }
      this.scheduleSavedRefresh();
      return holder ?? "saved-group";
    }
    const owner = this.ownerOf(opener.id);
    const s = owner === undefined ? undefined : this.sessions.get(owner);
    if (owner === undefined || !s) return undefined;
    if (opener.groupId !== -1 && this.grants.get(opener.groupId) === owner) {
      await this.serial(owner, async () => {
        s.tabIds.add(tab.id);
        s.adopted.add(tab.id);
        this.popups.add(tab.id);
        if (tab.groupId !== opener.groupId) await this.api.tabs.group([tab.id], opener.groupId).catch(() => {});
        this.persist();
      });
      return owner;
    }
    this.popups.add(tab.id);
    await this.addToSession({ id: owner, identity: s.identity, label: s.label, ...(s.chatId !== undefined ? { chatId: s.chatId } : {}), ...(s.rootChatId !== undefined ? { rootChatId: s.rootChatId } : {}), ...(s.chat ? { chat: true as const } : {}), ...(s.color !== undefined ? { color: s.color } : {}) }, tab.id, false);
    if (s.chat) {
      // A page of a chat opened this tab: the chat may use it, so the gateway must hear of it.
      this.setChatLinks(owner, [...new Set([...this.chatLinks(owner), tab.id])]);
    }
    return owner;
  }

  /**
   * A tab that tabs_create may return instead of opening a duplicate. Every rule must hold, else undefined (a new tab opens):
   * the caller is an ordinary session (not a chat); the tab is in the session's own group, or in the own group of a live-or-dead session of the SAME
   * identity and root; its URL equals the asked URL exactly; the session created it (not adopt_tab, a popup, an approved, granted or saved tab);
   * it is in no split view, not pinned, not held for the user, shows no dialog and `busy` says no call works on it.
   * Nothing is navigated, grouped or activated by this lookup.
   */
  async findReusable(ref: SessionRef, url: string, busy: (tabId: number) => boolean): Promise<TabInfo | undefined> {
    const me = this.sessions.get(ref.id);
    if (ref.chat === true || !me || me.identity !== ref.identity || me.chat === true) return undefined;
    const want = TabManager.sameUrlKey(url);
    if (want === undefined) return undefined;
    const holders = [ref.id, ...this.siblingIds(ref.id)];
    for (const hid of holders) {
      const h = this.sessions.get(hid)!;
      if (h.identity !== ref.identity || h.groupId === -1 || this.grants.has(h.groupId) || this.savedClaims(h.groupId)) continue;
      for (const id of h.tabIds) {
        if (h.adopted.has(id) || h.approved?.has(id) || this.popups.has(id) || this.userHolds.has(id) || this.links.get(hid)?.has(id) || busy(id)) continue;
        const tab = await this.api.tabs.get(id).catch(() => undefined);
        if (!tab || tab.groupId !== h.groupId || tab.splitViewId !== -1 || tab.pinned || TabManager.sameUrlKey(tab.url) !== want) continue;
        if (this.savedHeldElsewhere(id, ref.id) || this.inSavedGroup(id)) continue;
        if (hid !== ref.id) this.addInterest(ref, id); // a sibling's tab: the owner's end no longer closes it while this session lives on
        return tab;
      }
    }
    return undefined;
  }

  /** The URL as a comparison key: the exact URL, with only the scheme and host case and the empty path normalised by URL. A fragment counts (it can be another page state). */
  private static sameUrlKey(raw: string): string | undefined {
    try { const u = new URL(raw); return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : undefined; } catch { return undefined; }
  }

  async create(ref: SessionRef, url?: string, opts?: { splitWithTabId?: number; windowId?: number }): Promise<TabInfo> {
    // Inactive: an agent must never pull the owner away from the tab they are using.
    const tab = await this.api.tabs.create(url, opts);
    await this.addToSession(ref, tab.id, false);
    return tab;
  }

  /** Session tabs that still exist (own, plus those in granted groups); prunes the ones the user closed. */
  async list(sessionId: string, identity?: string): Promise<{ own: TabInfo[]; granted: TabInfo[]; other: TabInfo[] }> {
    await this.pruneGrants();
    const all = await this.queryTabs();
    const live = new Set(all.map(t => t.id));
    const s0 = this.sessions.get(sessionId);
    const s = s0 && (identity === undefined || s0.identity === identity) ? s0 : undefined;
    if (s) for (const id of [...s.tabIds]) if (!live.has(id)) { s.tabIds.delete(id); s.adopted.delete(id); }
    const mine = new Set(this.grantedGroups(sessionId));
    const sib = s ? this.siblingTabIds(sessionId) : new Set<number>();
    const own = all.filter(t => s?.tabIds.has(t.id) || sib.has(t.id));
    const granted = all.filter(t => mine.has(t.groupId) && !s?.tabIds.has(t.id));
    const other = all.filter(t => this.ownerOf(t.id) === undefined && !mine.has(t.groupId) && !sib.has(t.id));
    return { own, granted, other };
  }
}
