// Background chat hub: keeps every chat's feed, talks to the gateway and serves the side panel.
// All gateway frames reach the hub already checked by the protocol parsers.
import type { ChatCatalogProvider, ChatFromExt, ChatProvider, ChatSummary, ChatToExt, FavChange, FavKey, FavRefusal } from "../../../../src/browser/chat-protocol.ts";
import { favId, MAX_CHAT_TABS, MAX_CHATS_PER_WINDOW, MAX_FAVOURITES, parseChatFromExt, sessionIdForChat } from "../../../../src/browser/chat-protocol.ts";
import { nextChatColour } from "../shared/chat-palette.ts";
import { CAP_MESSAGE, FAVOURITES_FULL } from "../shared/chat.ts";
import type { ChatCommandResult, ChatItem, ChatPanelCommand, ChatPanelState, ChatView } from "../shared/chat.ts";
import { parsePanelCommand, parsePortSubscribe } from "../shared/chat.ts";
import type { ChromeApi } from "./chrome-api.ts";
import { acceptPort } from "./messages.ts";
import type { TabManager } from "./tabs.ts";

export const MAX_ITEMS = 500;
/** A listener gets this window id when a change touches every window. */
export const ALL_WINDOWS = -1;
const STORE_KEY = "chatHub";
export const OFFLINE_MESSAGE = "AIS is not connected to the gateway. Connect it in the extension panel, then try again.";
const PERSIST_DELAY_MS = 250;
/** Local storage keys of the starred models: the list the panel shows, and the list the gateway last reported. */
export const FAVOURITES_KEY = "chatFavourites";
export const FAVOURITES_SYNCED_KEY = "chatFavouritesSynced";
/** The epoch of the gateway store that `chatFavouritesSynced` came from. */
export const FAVOURITES_EPOCH_KEY = "chatFavouritesEpoch";
/** The list version of the last gateway list. A list with the same epoch and a lower version is a restore of old data. */
export const FAVOURITES_SEQ_KEY = "chatFavouritesSeq";
/** The time of each click that the gateway has not confirmed yet, by star id. A change that waits offline keeps it, so the gateway orders it by the click and not by the reconnect. */
export const FAVOURITES_AT_KEY = "chatFavouritesAt";

interface Click { op: "add" | "remove"; at: number }

export interface ChatHubDeps {
  /** Sends a frame to the gateway. Returns false when it cannot (offline). */
  send(f: ChatFromExt): boolean;
  tabs: TabManager;
  storage: ChromeApi["sessionStorage"];
  now(): number;
  newId(): string;
  /** Lifts the stop block of a chat session on pages. Called before a new prompt. */
  resumeSession?(sessionId: string): void;
  /** A chat ended: remove its cursor and pill from pages and clear its stop block. */
  endSession?(sessionId: string): void;
  /** Local storage for the starred models. It is a cache: the gateway list wins once the panel is connected. Without it the stars last for the worker only. */
  local?: ChromeApi["storage"];
  /** Timer for coalesced writes. Tests replace it. */
  timer?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}

interface Entry { view: ChatView; provisional: boolean; resumeFrom?: number }
interface Stored { chats: Array<{ view: ChatView }> }

export class ChatHub {
  private readonly chats = new Map<string, Entry>();
  private readonly listeners = new Set<(windowId: number) => void>();
  private readonly catalogReqs = new Map<string, ChatProvider | undefined>();
  private catalog: ChatCatalogProvider[] | undefined;
  /** The starred models the panel shows. */
  private favs: FavKey<ChatProvider>[] = [];
  /** The list the gateway reported last. A star in `favs` that is not here was made while offline. */
  private favsSynced: FavKey<ChatProvider>[] = [];
  /** The store epoch of `favsSynced`. A list with another epoch means the gateway lost its data. Undefined until a gateway has named one. */
  private favsEpoch: string | undefined;
  /** The list version of the last gateway list. A restore from a backup keeps the epoch, so the version going backwards is the sign of it. */
  private favsSeq: number | undefined;
  /** Clicks that wait for the gateway to confirm them. */
  private favsClicks = new Map<string, Click>();
  /** True from a welcome until the first list of the gateway has been merged with the local one. */
  private favsMerge = false;
  /** A line for the picker popover while the last add was refused because the list is full. */
  private favsNotice: string | undefined;
  private connected = false;
  /** Panel error text per window. A reject that names no chat goes in `globalError` and shows in every window. */
  private readonly errors = new Map<number, string>();
  private globalError: string | undefined;
  private persistTimer: unknown;
  private writing: Promise<void> | undefined;
  private dirty = false;

  constructor(private readonly d: ChatHubDeps) {}

  /** Restores chats after a service worker restart. Call before the tab manager loads. */
  async load(): Promise<void> {
    await this.loadFavourites();
    const raw = (await this.d.storage.get([STORE_KEY]))[STORE_KEY] as Stored | undefined;
    if (!raw || !Array.isArray(raw.chats)) return;
    for (const c of raw.chats) {
      const id = c?.view?.summary?.chatId;
      if (typeof id !== "string" || !Array.isArray(c.view.items) || this.chats.has(id) || c.view.summary.state === "closed") continue; // a closed chat never comes back
      this.chats.set(id, { view: c.view, provisional: false });
    }
  }

  private async loadFavourites(): Promise<void> {
    if (!this.d.local) return;
    try {
      const r = await this.d.local.get([FAVOURITES_KEY, FAVOURITES_SYNCED_KEY, FAVOURITES_EPOCH_KEY, FAVOURITES_SEQ_KEY, FAVOURITES_AT_KEY]);
      this.favs = cleanFavs(r[FAVOURITES_KEY]);
      this.favsSynced = cleanFavs(r[FAVOURITES_SYNCED_KEY]);
      const epoch = r[FAVOURITES_EPOCH_KEY];
      this.favsEpoch = typeof epoch === "string" && epoch !== "" ? epoch : undefined;
      const seq = r[FAVOURITES_SEQ_KEY];
      this.favsSeq = typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined;
      this.favsClicks = cleanClicks(r[FAVOURITES_AT_KEY]);
    } catch { /* no cache: the gateway list fills it */ }
  }

  private saveFavourites(): void {
    void this.d.local?.set({ [FAVOURITES_KEY]: this.favs, [FAVOURITES_SYNCED_KEY]: this.favsSynced, [FAVOURITES_EPOCH_KEY]: this.favsEpoch ?? "", [FAVOURITES_SEQ_KEY]: this.favsSeq ?? -1, [FAVOURITES_AT_KEY]: Object.fromEntries(this.favsClicks) }).catch(() => { /* a full store keeps the list in memory */ });
  }

  /** Writes now, without waiting for the timer. Used on chat close and when the panel disconnects. */
  async flush(): Promise<void> {
    if (this.persistTimer !== undefined) { this.clearTimer(); this.persistTimer = undefined; }
    do { await this.write(); } while (this.dirty);
  }

  // ---- panel side --------------------------------------------------------

  state(windowId: number): ChatPanelState {
    const chats = [...this.chats.values()].filter(e => e.view.summary.windowId === windowId).map(e => e.view);
    return { windowId, connected: this.connected, chats, ...(this.catalog ? { catalog: this.catalog } : {}), favourites: this.favs, ...(this.favsNotice !== undefined ? { favouritesNotice: this.favsNotice } : {}), cap: MAX_CHATS_PER_WINDOW, ...(this.errors.get(windowId) ?? this.globalError ? { error: (this.errors.get(windowId) ?? this.globalError) as string } : {}) };
  }

  subscribe(l: (windowId: number) => void): () => void {
    this.listeners.add(l);
    return () => { this.listeners.delete(l); };
  }

  setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.changed(ALL_WINDOWS, false);
  }

  private changed(windowId: number, persist = true): void {
    if (persist) this.persist();
    for (const l of [...this.listeners]) { try { l(windowId); } catch { /* a bad listener never stops the hub */ } }
  }

  /** Writes soon. Many events in a burst make one write. */
  private persist(): void {
    this.dirty = true;
    if (this.persistTimer !== undefined) return;
    const timer = this.d.timer ?? { set: (fn: () => void, ms: number) => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.persistTimer = timer.set(() => { this.persistTimer = undefined; void this.write(); }, PERSIST_DELAY_MS);
    this.clearTimer = () => timer.clear(this.persistTimer);
  }

  private clearTimer: () => void = () => {};

  private write(): Promise<void> {
    if (this.writing) return this.writing;
    const run = async (): Promise<void> => {
      while (this.dirty) {
        this.dirty = false;
        const data: Stored = { chats: [...this.chats.values()].filter(e => !e.provisional).map(e => ({ view: e.view })) };
        try { await this.d.storage.set({ [STORE_KEY]: data }); } catch { /* storage full: the feed stays in memory */ }
      }
    };
    this.writing = run().finally(() => { this.writing = undefined; });
    return this.writing;
  }

  // ---- gateway side ------------------------------------------------------

  /** A new connection is ready: ask for the list, replay what is missing, then publish the links. */
  onWelcome(): void {
    this.connected = true;
    this.d.send({ t: "chat.list" });
    // The gateway sends the list on attach too. The first one after a welcome is merged with the stars of this browser.
    this.favsMerge = true;
    this.d.send({ t: "chat.fav.list" });
    for (const [chatId, e] of this.chats) { e.resumeFrom = lastSeq(e.view); this.d.send({ t: "chat.resume", chatId, afterSeq: e.resumeFrom }); }
    for (const chatId of this.chats.keys()) this.sendLinks(chatId);
    this.changed(ALL_WINDOWS, false);
  }

  /** The link set of a chat session changed (a tab closed, moved or was created by the agent). */
  onLinks(sessionId: string, tabIds: number[]): void {
    const chatId = chatIdOf(sessionId);
    const e = chatId === undefined ? undefined : this.chats.get(chatId);
    if (chatId === undefined || !e) return;
    e.view.summary = { ...e.view.summary, tabIds: [...tabIds] };
    this.d.send({ t: "chat.link", chatId, tabIds: tabIds.slice(0, MAX_CHAT_TABS) });
    this.changed(e.view.summary.windowId);
  }

  /** The user stopped the agent of this chat on a page: the turn stops too. */
  onSessionStopped(sessionId: string): void {
    const chatId = chatIdOf(sessionId);
    if (chatId !== undefined && this.chats.has(chatId)) this.d.send({ t: "chat.cancel", chatId });
  }

  /** The full Stop: cancel the turn of every chat that has one running. */
  cancelRunning(): void {
    for (const [chatId, e] of this.chats) if (e.view.summary.state === "thinking" || e.view.summary.state === "waiting") this.d.send({ t: "chat.cancel", chatId });
  }

  private sendLinks(chatId: string): void {
    this.d.send({ t: "chat.link", chatId, tabIds: this.d.tabs.chatLinks(sessionIdForChat(chatId)).slice(0, MAX_CHAT_TABS) });
  }

  handleFrame(f: ChatToExt): void {
    switch (f.t) {
      case "chat.event": return this.onEvent(f.chatId, f.seq, f.ts, f.body);
      case "chat.state": return this.onState(f.summary);
      case "chat.list": return this.onList(f.chats);
      case "chat.catalog": {
        const had = this.catalogReqs.has(f.reqId);
        const provider = this.catalogReqs.get(f.reqId);
        this.catalogReqs.delete(f.reqId);
        if (!had) return;
        this.catalog = provider === undefined ? f.providers : [...(this.catalog ?? []).filter(p => p.provider !== provider), ...f.providers];
        this.changed(ALL_WINDOWS, false);
        return;
      }
      case "chat.fav.list": return this.onFavourites(f.items, f.epoch, f.refused, f.seq);
      case "chat.reject": return this.onReject(f);
    }
  }

  /**
   * The gateway list. The first one after a connect is merged with the local one once: a star made here that the gateway
   * never reported goes up, and a star taken away here that the gateway still holds is removed there. After that the gateway list
   * is the truth, and the panel follows it live.
   * A list with another epoch than the last one comes from a store that lost its data. It is merged like a first run with no known list:
   * every local star goes up, and nothing is dropped or removed because the new list lacks it.
   * A restore from a backup keeps the epoch, so a list version below the last one seen is a reset too, like on the host.
   */
  private onFavourites(items: FavKey<ChatProvider>[], epoch?: string, refused: FavRefusal<ChatProvider>[] = [], seq?: number): void {
    const gateway = new Set(items.map(favId));
    let shown = items;
    const reset = (epoch !== undefined && this.favsEpoch !== undefined && epoch !== this.favsEpoch) || (seq !== undefined && this.favsSeq !== undefined && seq < this.favsSeq);
    if (this.favsMerge || reset) {
      this.favsMerge = false;
      const mine = new Set(this.favs.map(favId));
      const known = new Set((reset ? [] : this.favsSynced).map(favId));
      const now = this.d.now();
      const clickAt = (f: FavKey, op: Click["op"]): number => { const c = this.favsClicks.get(favId(f)); return c?.op === op ? c.at : now; };
      const localOnly = this.favs.filter(f => !gateway.has(favId(f)) && !known.has(favId(f)));
      const takenAway = (reset ? [] : this.favsSynced).filter(f => !mine.has(favId(f)) && gateway.has(favId(f)));
      const changes: FavChange<ChatProvider>[] = [...localOnly.map(f => ({ ...f, op: "add" as const, at: clickAt(f, "add") })), ...takenAway.map(f => ({ ...f, op: "remove" as const, at: clickAt(f, "remove") }))].slice(0, MAX_FAVOURITES);
      if (changes.length > 0) this.d.send({ t: "chat.fav.set", changes });
      const gone = new Set(takenAway.map(favId));
      shown = [...items.filter(f => !gone.has(favId(f))), ...localOnly].slice(-MAX_FAVOURITES);
    }
    this.favsSynced = [...items];
    // A click that the gateway list now agrees with is confirmed: drop its time.
    for (const [id, c] of this.favsClicks) if (gateway.has(id) === (c.op === "add")) this.favsClicks.delete(id);
    // A refused add is over: the gateway list is the truth, so the star is not shown and its click is not kept.
    // `stale` needs no message (a newer change won). `cap` tells the user why the star went: the list is full.
    for (const r of refused) this.favsClicks.delete(favId(r));
    if (refused.some(r => r.reason === "cap")) this.favsNotice = FAVOURITES_FULL;
    else if (items.length < MAX_FAVOURITES) this.favsNotice = undefined;
    if (epoch !== undefined) this.favsEpoch = epoch;
    if (seq !== undefined) this.favsSeq = seq;
    this.favs = shown;
    this.saveFavourites();
    this.changed(ALL_WINDOWS, false);
  }

  private favourite(c: Extract<ChatPanelCommand, { type: "ais-chat-favourite" }>): ChatCommandResult {
    const f: FavKey<ChatProvider> = { provider: c.provider, identity: c.identity, model: c.model };
    const change: FavChange<ChatProvider> = { ...f, op: c.op, at: this.d.now() };
    if (!parseChatFromExt({ t: "chat.fav.set", changes: [change] })) return this.fail("The favourite is not valid.");
    const id = favId(f);
    this.favsNotice = undefined;
    this.favsClicks.set(id, { op: c.op, at: change.at as number });
    this.favs = c.op === "add" ? [...this.favs.filter(x => favId(x) !== id), f].slice(-MAX_FAVOURITES) : this.favs.filter(x => favId(x) !== id);
    this.saveFavourites();
    this.changed(ALL_WINDOWS, false);
    // Offline, or on a gateway that does not know the frame: the star stays here and the next connect merges it.
    this.d.send({ t: "chat.fav.set", changes: [change] });
    return { ok: true };
  }

  private onEvent(chatId: string, seq: number, ts: number, body: ChatItem["body"]): void {
    const e = this.chats.get(chatId);
    if (!e) return;
    const last = lastSeq(e.view);
    if (seq <= last) return; // seen: a replay after a resume
    if (seq > last + 1) {
      // A gap. Drop the event and ask for the missing ones once for this position.
      if (e.resumeFrom !== last) { e.resumeFrom = last; this.d.send({ t: "chat.resume", chatId, afterSeq: last }); }
      return;
    }
    e.resumeFrom = undefined;
    e.provisional = false;
    const items = [...e.view.items, { seq, ts, body }];
    if (items.length > MAX_ITEMS) items.splice(0, items.length - MAX_ITEMS);
    let pending = e.view.pending;
    if (body.k === "permission") pending = { permission: body.requestId };
    else if (body.k === "permission_resolved" && pending?.permission === body.requestId) pending = undefined;
    e.view = { summary: e.view.summary, items, ...(pending ? { pending } : {}) };
    this.changed(e.view.summary.windowId);
  }

  private onState(summary: ChatSummary): void {
    if (summary.state === "closed") {
      // A closed chat leaves the list and the cap at once, and is not stored.
      this.chats.delete(summary.chatId);
      this.d.tabs.setChatLinks(sessionIdForChat(summary.chatId), [], true);
      this.changed(summary.windowId);
      return;
    }
    const e = this.chats.get(summary.chatId);
    if (e) { e.view = { ...e.view, summary }; e.provisional = false; } else this.chats.set(summary.chatId, { view: { summary, items: [] }, provisional: false });
    this.catchUp(summary.chatId);
    this.changed(summary.windowId);
  }

  private onList(list: ChatSummary[]): void {
    const seen = new Set<string>();
    for (const summary of list) {
      if (summary.state === "closed") continue;
      seen.add(summary.chatId);
      const e = this.chats.get(summary.chatId);
      if (e) { e.view = { ...e.view, summary }; e.provisional = false; } else this.chats.set(summary.chatId, { view: { summary, items: [] }, provisional: false });
      this.catchUp(summary.chatId);
    }
    // The gateway no longer knows these chats (closed or expired).
    for (const [id, e] of [...this.chats]) {
      if (seen.has(id) || e.provisional) continue;
      this.chats.delete(id);
      this.d.tabs.setChatLinks(sessionIdForChat(id), [], true);
    }
    this.changed(ALL_WINDOWS);
  }

  /** The gateway is ahead of the feed: ask once for the items after the last one seen. */
  private catchUp(chatId: string): void {
    const e = this.chats.get(chatId);
    if (!e) return;
    const last = lastSeq(e.view);
    if (e.view.summary.lastSeq <= last || e.resumeFrom === last) return;
    e.resumeFrom = last;
    this.d.send({ t: "chat.resume", chatId, afterSeq: last });
  }

  private onReject(f: Extract<ChatToExt, { t: "chat.reject" }>): void {
    if (f.reqId !== undefined) this.catalogReqs.delete(f.reqId);
    const e = f.chatId === undefined ? undefined : this.chats.get(f.chatId);
    if (e) { this.errors.set(e.view.summary.windowId, f.message); e.resumeFrom = undefined; } else this.globalError = f.message;
    if (f.chatId !== undefined && e?.provisional) {
      this.chats.delete(f.chatId);
      this.d.tabs.setChatLinks(sessionIdForChat(f.chatId), [], true);
    }
    this.changed(e?.view.summary.windowId ?? ALL_WINDOWS);
  }

  // ---- commands from the panel ------------------------------------------

  async command(c: ChatPanelCommand): Promise<ChatCommandResult> {
    const windowId = c.type === "ais-chat-create" ? c.windowId : "chatId" in c ? this.chats.get(c.chatId)?.view.summary.windowId : undefined;
    const r = this.run(c);
    if (r.ok) {
      const had = this.errors.delete(windowId ?? ALL_WINDOWS) || (windowId === undefined && this.globalError !== undefined);
      if (windowId === undefined) this.globalError = undefined;
      if (had) this.changed(windowId ?? ALL_WINDOWS, false);
    } else if (windowId !== undefined) { this.errors.set(windowId, r.error); this.changed(windowId, false); } else { this.globalError = r.error; this.changed(ALL_WINDOWS, false); }
    return r;
  }

  private fail(error: string): ChatCommandResult { return { ok: false, error }; }

  private known(chatId: string): Entry | undefined { return this.chats.get(chatId); }

  private send(f: ChatFromExt): ChatCommandResult {
    return this.d.send(f) ? { ok: true } : this.fail(OFFLINE_MESSAGE);
  }

  private run(c: ChatPanelCommand): ChatCommandResult {
    switch (c.type) {
      case "ais-chat-create": return this.create(c);
      case "ais-chat-prompt": {
        if (!this.known(c.chatId)) return this.fail("This chat no longer exists.");
        if (c.text.length === 0) return this.fail("Write a message first.");
        const r = this.send({ t: "chat.prompt", chatId: c.chatId, text: c.text });
        // A page Stop blocked this agent. The user speaks to it again, so the block ends.
        if (r.ok) this.d.resumeSession?.(sessionIdForChat(c.chatId));
        return r;
      }
      case "ais-chat-cancel": return this.known(c.chatId) ? this.send({ t: "chat.cancel", chatId: c.chatId }) : this.fail("This chat no longer exists.");
      case "ais-chat-permission": {
        if (!this.known(c.chatId)) return this.fail("This chat no longer exists.");
        return this.send({ t: "chat.permission", chatId: c.chatId, requestId: c.requestId, ...(c.optionId !== undefined ? { optionId: c.optionId } : {}) });
      }
      case "ais-chat-link": return this.link(c.chatId, c.tabIds);
      case "ais-chat-config": {
        if (!this.known(c.chatId)) return this.fail("This chat no longer exists.");
        return this.send({ t: "chat.config", chatId: c.chatId, ...(c.model !== undefined ? { model: c.model } : {}), ...(c.effort !== undefined ? { effort: c.effort } : {}) });
      }
      case "ais-chat-rename": return this.known(c.chatId) ? this.send({ t: "chat.rename", chatId: c.chatId, name: c.name }) : this.fail("This chat no longer exists.");
      case "ais-chat-close": return this.close(c.chatId);
      case "ais-chat-favourite": return this.favourite(c);
      case "ais-chat-catalog": {
        const reqId = this.d.newId();
        const r = this.send({ t: "chat.catalog", reqId, ...(c.provider !== undefined ? { provider: c.provider } : {}) });
        if (r.ok) this.catalogReqs.set(reqId, c.provider);
        return r;
      }
    }
  }

  private create(c: Extract<ChatPanelCommand, { type: "ais-chat-create" }>): ChatCommandResult {
    const inWindow = [...this.chats.values()].map(e => e.view.summary).filter(s => s.windowId === c.windowId && s.state !== "closed");
    if (inWindow.length >= MAX_CHATS_PER_WINDOW) return this.fail(CAP_MESSAGE);
    const color = nextChatColour(inWindow.map(s => s.color));
    if (color === undefined) return this.fail(CAP_MESSAGE);
    const names = new Set(inWindow.map(s => s.name));
    let n = 1;
    while (names.has(`Chat ${n}`)) n++;
    const chatId = this.d.newId();
    const tabIds = [...new Set(c.tabIds)].slice(0, MAX_CHAT_TABS);
    const frame: ChatFromExt = { t: "chat.create", chatId, name: `Chat ${n}`, color, windowId: c.windowId, selection: c.selection, tabIds };
    if (!parseChatFromExt(frame)) return this.fail("The chat request is not valid.");
    if (!this.d.send(frame)) return this.fail(OFFLINE_MESSAGE);
    const summary: ChatSummary = { chatId, name: frame.name, color, windowId: c.windowId, state: "starting", selection: c.selection, tabIds, lastSeq: 0, updatedAt: this.d.now() };
    this.chats.set(chatId, { view: { summary, items: [] }, provisional: true });
    this.d.tabs.setChatLinks(sessionIdForChat(chatId), tabIds, true);
    this.changed(c.windowId);
    if (c.text !== undefined && c.text.length > 0) this.d.send({ t: "chat.prompt", chatId, text: c.text });
    return { ok: true };
  }

  private link(chatId: string, tabIds: number[]): ChatCommandResult {
    const e = this.known(chatId);
    if (!e) return this.fail("This chat no longer exists.");
    const sessionId = sessionIdForChat(chatId);
    // The panel sends the tabs the user picked. Tabs the agent created stay linked.
    const s = this.d.tabs.sessions.get(sessionId);
    const created = s ? [...s.tabIds].filter(t => !s.adopted.has(t)) : [];
    const merged = [...new Set([...tabIds, ...created])].slice(0, MAX_CHAT_TABS);
    this.d.tabs.setChatLinks(sessionId, merged, true);
    e.view.summary = { ...e.view.summary, tabIds: merged };
    this.changed(e.view.summary.windowId);
    return this.send({ t: "chat.link", chatId, tabIds: merged });
  }

  private close(chatId: string): ChatCommandResult {
    const e = this.known(chatId);
    if (!e) return this.fail("This chat no longer exists.");
    const r = this.send({ t: "chat.close", chatId });
    if (!r.ok) return r;
    this.chats.delete(chatId);
    this.d.tabs.dropChat(sessionIdForChat(chatId));
    this.d.endSession?.(sessionIdForChat(chatId));
    this.changed(e.view.summary.windowId);
    void this.flush();
    return r;
  }
}

/** The stored click times: only entries with a known op and a time. */
function cleanClicks(v: unknown): Map<string, Click> {
  const out = new Map<string, Click>();
  if (typeof v !== "object" || v === null || Array.isArray(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    const c = raw as Partial<Click> | null;
    if (c && (c.op === "add" || c.op === "remove") && typeof c.at === "number" && Number.isSafeInteger(c.at) && c.at >= 0) out.set(id, { op: c.op, at: c.at });
    if (out.size >= MAX_FAVOURITES * 2) break;
  }
  return out;
}

/** The valid stars of a stored list, without duplicates. */
function cleanFavs(v: unknown): FavKey<ChatProvider>[] {
  if (!Array.isArray(v)) return [];
  const out: FavKey<ChatProvider>[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    const f = raw as Partial<FavKey> | null;
    const c = f && typeof f === "object" ? { t: "chat.fav.set", changes: [{ provider: f.provider, identity: f.identity, model: f.model, op: "add" }] } : undefined;
    const ok = parseChatFromExt(c);
    if (!ok || ok.t !== "chat.fav.set" || !ok.changes[0] || seen.has(favId(ok.changes[0]))) continue;
    const { provider, identity, model } = ok.changes[0];
    seen.add(favId(ok.changes[0]));
    out.push({ provider, identity, model });
    if (out.length >= MAX_FAVOURITES) break;
  }
  return out;
}

const lastSeq = (v: ChatView): number => v.items.at(-1)?.seq ?? 0;

function chatIdOf(sessionId: string): string | undefined {
  return sessionId.startsWith("chat:") ? sessionId.slice(5) : undefined;
}

// ---- runtime port --------------------------------------------------------

export interface PortLike {
  name: string;
  sender?: { id?: string; origin?: string };
  postMessage(m: unknown): void;
  disconnect(): void;
  onMessage: { addListener(l: (m: unknown) => void): void };
  onDisconnect: { addListener(l: () => void): void };
}

/** Serves one panel. The panel names its window, and the hub pushes that window's state on every change. */
export function servePort(port: PortLike, hub: ChatHub, runtimeId: string): boolean {
  if (!acceptPort(port, runtimeId)) { try { port.disconnect(); } catch { /* already closed */ } return false; }
  let windowId: number | undefined;
  const push = (): void => { if (windowId !== undefined) { try { port.postMessage(hub.state(windowId)); } catch { /* the panel went away */ } } };
  const off = hub.subscribe(w => { if (w === ALL_WINDOWS || w === windowId) push(); });
  port.onMessage.addListener(m => {
    const sub = parsePortSubscribe(m);
    if (sub) { windowId = sub.windowId; push(); return; }
    const cmd = parsePanelCommand(m);
    if (cmd) void hub.command(cmd);
  });
  port.onDisconnect.addListener(() => { off(); void hub.flush(); });
  return true;
}
