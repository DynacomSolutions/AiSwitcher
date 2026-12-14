// Peer browser tracking, context menus ("Open in AIS browser") and cross-browser open_url handling.
import { OPEN_URL_TIMEOUT_MS, validateOpenUrl } from "../../../../src/browser/protocol.ts";
import type { OpenUrlResult, PeerBrowser } from "../../../../src/browser/protocol.ts";
import { peerDisplayName } from "../shared/panel.ts";

export const PARENT_MENU_ID = "ais-open-in-browser";
export const CHILD_MENU_PREFIX = "ais-open-in-browser:";
export const childMenuId = (peerId: string): string => `${CHILD_MENU_PREFIX}${peerId}`;

export interface ContextMenuCreateProps {
  id: string;
  parentId?: string;
  title: string;
  contexts: ["page", "link"];
}

export interface ContextMenusApi {
  removeAll(): Promise<void>;
  create(props: ContextMenuCreateProps): void;
}

export interface MenuClickInfo {
  menuItemId: string | number;
  linkUrl?: string;
  pageUrl?: string;
}

export interface PeerManagerDeps {
  createTab(url: string): Promise<{ id: number }>;
  sendOpenUrl(id: string, targetBrowserId: string, url: string): boolean;
  menus?: ContextMenusApi;
  newId?: () => string;
  timeoutMs?: number;
}

interface PendingRequest {
  timer: ReturnType<typeof setTimeout>;
  resolve(result: OpenUrlResult): void;
}

export function realContextMenusApi(): ContextMenusApi | undefined {
  if (typeof chrome === "undefined" || !chrome.contextMenus) return undefined;
  return {
    removeAll: () => new Promise<void>(resolve => { chrome.contextMenus.removeAll(() => resolve()); }),
    create: props => {
      try {
        chrome.contextMenus.create(props, () => { void chrome.runtime.lastError; });
      } catch {
        // best effort
      }
    },
  };
}

export class PeerManager {
  private peers: PeerBrowser[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private menuQueue: Promise<void> = Promise.resolve();
  private readonly newId: () => string;
  private readonly timeoutMs: number;

  constructor(private readonly deps: PeerManagerDeps) {
    this.newId = deps.newId ?? (() => crypto.randomUUID());
    this.timeoutMs = deps.timeoutMs ?? (OPEN_URL_TIMEOUT_MS + 2_000);
  }

  list(): PeerBrowser[] {
    return this.peers.map(p => ({ ...p }));
  }

  /** Replaces the peer list (excluding self and offline entries) and updates context menus. */
  setPeers(raw: readonly PeerBrowser[], selfBinding?: string): void {
    const next: PeerBrowser[] = [];
    const seen = new Set<string>();
    for (const p of raw) {
      if (!p || typeof p.id !== "string" || !p.id || p.id === selfBinding || !p.online || seen.has(p.id)) continue;
      seen.add(p.id);
      next.push({ id: p.id, label: typeof p.label === "string" && p.label ? p.label : p.id, online: true });
    }
    this.peers = next;
    void this.syncContextMenus();
  }

  /** Clears peer list, fails pending outgoing open_url calls, and removes context menus. */
  onDisconnect(): void {
    this.peers = [];
    for (const [id, p] of [...this.pending]) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.resolve({ id, ok: false, error: "Disconnected from the gateway." });
    }
    void this.syncContextMenus();
  }

  /** Target side: validates http/https and opens the URL in a new background tab. An open_url command can come from an agent (the open shim), and agents never move the owner's foreground. */
  async handleIncomingOpenUrl(id: string, rawUrl: string): Promise<OpenUrlResult> {
    const checked = validateOpenUrl(rawUrl);
    if (!checked.ok) return { id, ok: false, error: checked.error };
    try {
      const tab = await this.deps.createTab(checked.url);
      return { id, ok: true, tabId: tab.id };
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : "Could not open tab.";
      return { id, ok: false, error: message };
    }
  }

  /** Sender side: sends an open_url request to a connected peer browser via the gateway. */
  openUrlInPeer(targetBrowserId: string, rawUrl: string): Promise<OpenUrlResult> {
    const id = this.newId();
    const target = targetBrowserId.trim();
    if (!target) return Promise.resolve({ id, ok: false, error: "Target browser is required." });
    const checked = validateOpenUrl(rawUrl);
    if (!checked.ok) return Promise.resolve({ id, ok: false, error: checked.error });
    return new Promise<OpenUrlResult>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ id, ok: false, error: "Timed out waiting for the target browser." });
      }, this.timeoutMs);
      this.pending.set(id, { timer, resolve });
      if (!this.deps.sendOpenUrl(id, target, checked.url)) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ id, ok: false, error: "Not connected to the gateway." });
      }
    });
  }

  /** Resolves an outgoing open_url request when the gateway replies. */
  handleOpenUrlReply(result: OpenUrlResult): void {
    const p = this.pending.get(result.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(result.id);
    p.resolve(result);
  }

  /** Handles a click on a context menu child item. Ignores unrelated menu items. */
  async handleMenuClick(info: MenuClickInfo): Promise<OpenUrlResult | undefined> {
    const itemId = String(info.menuItemId);
    if (!itemId.startsWith(CHILD_MENU_PREFIX)) return undefined;
    const targetBrowserId = itemId.slice(CHILD_MENU_PREFIX.length);
    const url = info.linkUrl || info.pageUrl || "";
    return this.openUrlInPeer(targetBrowserId, url);
  }

  /** Rebuilds the context menu tree from the current peer list. Serialised to avoid races. */
  syncContextMenus(): Promise<void> {
    const menus = this.deps.menus;
    if (!menus) return Promise.resolve();
    const snapshot = this.peers.map(p => ({ ...p }));
    this.menuQueue = this.menuQueue
      .then(async () => {
        await menus.removeAll();
        if (snapshot.length === 0) return;
        menus.create({ id: PARENT_MENU_ID, title: "Open in AIS browser", contexts: ["page", "link"] });
        for (const peer of snapshot) {
          menus.create({ id: childMenuId(peer.id), parentId: PARENT_MENU_ID, title: peerDisplayName(peer), contexts: ["page", "link"] });
        }
      })
      .catch(() => {});
    return this.menuQueue;
  }
}
