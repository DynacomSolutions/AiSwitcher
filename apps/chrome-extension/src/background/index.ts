// Service worker entry: wires storage, connection, executor, overlay and state together.
import { Connection } from "./connection.ts";
import type { SocketLike } from "./connection.ts";
import { realChromeApi } from "./chrome-api.ts";
import { Executor } from "./executor.ts";
import { clearToken, KEYS, loadSettings } from "./pairing.ts";
import { State } from "./state.ts";
import { colorForIdentity, TabManager } from "./tabs.ts";
import { PopupGuard } from "./popups.ts";
import { HOST_NAME, Updater } from "./updater.ts";
import { handleMessage } from "./messages.ts";
import { PeerManager, realContextMenusApi } from "./peers.ts";
import { ChatHub, servePort } from "./chat.ts";
import { hexForIdentity, OverlayUi } from "./ui.ts";
import { REQUESTS_CHANGED } from "../shared/request.ts";
import type { PanelStatus } from "../shared/panel.ts";

const DISCONNECTED_KEY = "disconnected";

const api = realChromeApi();
const state = new State(api.storage);
const tabs = new TabManager(api);
// Registered at top level so Chrome wakes the worker for tab events.
const popups = new PopupGuard(api, tabs);
const ui = new OverlayUi();
const hub = new ChatHub({
  send: frame => connection.sendChat(frame),
  tabs,
  storage: api.sessionStorage,
  local: api.storage,
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  resumeSession: sessionId => state.resumeSession(sessionId),
  endSession: sessionId => { for (const tabId of ui.markedTabs(sessionId)) void ui.unmarkSession(tabId, sessionId); state.resumeSession(sessionId); },
});
// Link changes reach the gateway through the hub. While offline it sends nothing: the welcome sends every chat's current links.
const executor = new Executor({ api, tabs, state, ui, onLinks: (sessionId, tabIds) => hub.onLinks(sessionId, tabIds) });
const updater = new Updater({
  sendNative: msg => chrome.runtime.sendNativeMessage(HOST_NAME, msg),
  reload: async () => { await tabs.handover().catch(() => {}); chrome.runtime.reload(); },
  version: chrome.runtime.getManifest().version,
  isIdle: () => state.inflightCount === 0,
  storage: api.storage,
});
// The side panel and the popup page reload their cards when a request starts or ends.
executor.requests.onChange(() => { void chrome.runtime.sendMessage({ type: REQUESTS_CHANGED }).catch(() => {}); });
let disconnected = false;

const peers = new PeerManager({
  createTab: url => api.tabs.openActive(url),
  sendOpenUrl: (id, targetBrowserId, url) => connection.sendOpenUrl(id, targetBrowserId, url),
  menus: realContextMenusApi(),
});
// Registered at top level so Chrome wakes the worker when the user clicks "Open in AIS browser".
chrome.contextMenus?.onClicked.addListener(info => { void peers.handleMenuClick(info); });

const connection = new Connection({
  createSocket: url => new WebSocket(url) as unknown as SocketLike,
  version: chrome.runtime.getManifest().version,
  isPaused: () => state.paused,
  onCall: req => executor.run(req),
  onAbort: id => state.abort(id),
  onStatus: status => {
    void api.storage.set({ status });
    hub.setConnected(status === "connected");
    if (status !== "connected") peers.onDisconnect();
  },
  onChat: frame => hub.handleFrame(frame),
  onWelcome: () => hub.onWelcome(),
  onPeers: (list, selfBinding) => peers.setPeers(list, selfBinding),
  onOpenUrl: (id, url) => peers.handleIncomingOpenUrl(id, url),
  onOpenUrlReply: result => peers.handleOpenUrlReply(result),
  onSignedOut: () => { void clearToken(api.storage); },
});

async function connect(): Promise<void> {
  const s = await loadSettings(api.storage);
  if (!s.gatewayUrl || !s.token || disconnected) {
    connection.stop();
    return;
  }
  try { connection.start(s.gatewayUrl, s.token); } catch { connection.stop(); }
}

tabs.onExpired = sessionId => state.resumeSession(sessionId);
state.onChange(paused => connection.sendState(paused));
// Stop ends every grant: the user takes the groups back.
state.onStop(() => tabs.revokeAll());
// The full Stop also ends the running turn of every chat.
state.onStop(() => hub.cancelRunning());
// A granted group the user closed or dissolved is no longer granted.
chrome.tabGroups.onRemoved.addListener(() => { void tabs.pruneGrants(); });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (KEYS.token in changes || KEYS.gatewayUrl in changes)) void connect();
});

// Controlled tabs that load a new page lose the overlay with the old document: draw it again.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url !== undefined || info.groupId !== undefined) tabs.scheduleSavedRefresh(); // a saved group's snapshot follows navigation and regrouping
  tabs.tabUpdated({ ...(info.url !== undefined ? { url: info.url } : {}), ...(info.status !== undefined ? { status: info.status } : {}), ...(info.groupId !== undefined ? { groupId: info.groupId } : {}) }); // a browser restart restores tabs lazily: relink again once they load
  if (info.status === "complete" && ui.has(tabId) && !state.paused) void ui.refresh(tabId);
});

chrome.tabs.onMoved.addListener(() => tabs.scheduleSavedRefresh());
chrome.tabs.onCreated.addListener(() => tabs.scheduleSavedRefresh());
chrome.tabs.onAttached.addListener(() => tabs.scheduleSavedRefresh());
chrome.tabs.onDetached.addListener(() => tabs.scheduleSavedRefresh());

// The panel opens from the toolbar button.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

async function panelStatus(): Promise<PanelStatus> {
  tabs.expireIdle();
  await tabs.pruneGrants();
  const attached = new Set(executor.attachedTabIds());
  const s = await loadSettings(api.storage);
  return {
    status: disconnected && s.token ? "disconnected" : connection.status,
    paused: state.paused,
    inflight: state.inflightCount,
    signedIn: Boolean(s.token),
    ...(s.binding ? { binding: s.binding } : {}),
    ...(s.target ? { target: s.target } : {}),
    ...(s.profileLabel ? { profileLabel: s.profileLabel } : {}),
    peers: peers.list(),
    update: updater.info(),
    sessions: [...tabs.sessions].map(([id, t]) => ({
      id, identity: t.identity, label: t.label, tabs: t.tabIds.size, color: hexForIdentity(t.identity), group: colorForIdentity(t.identity),
      groupId: t.groupId, tabIds: [...t.tabIds], controlledTabIds: ui.markedTabs(id), attachedTabIds: [...t.tabIds].filter(x => attached.has(x)), grantedGroupIds: tabs.grantedGroups(id),
    })),
  };
}

const startup = Promise.all([state.load(), api.storage.get([DISCONNECTED_KEY]).then(r => { disconnected = r[DISCONNECTED_KEY] === true; }), tabs.load(), hub.load(), popups.load(), updater.load()]).then(connect);

// Keeps the worker (and thus the socket) honest after Chrome suspends it. Waits for the startup load so it never races it.
chrome.alarms.create("ais-keepalive", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  void startup.then(async () => { tabs.expireIdle(); if (connection.needsRestart()) await connect(); await updater.tick().catch(() => {}); });
});

// A stopped agent leaves the page at once. Its next call is rejected until the user resumes it.
state.onSessionStop(sessionId => { hub.onSessionStopped(sessionId); for (const tabId of ui.markedTabs(sessionId)) void ui.unmarkSession(tabId, sessionId); });
state.setSessionsOnTab(tabId => ui.sessionsOn(tabId));

// The side panel keeps one port open. The hub pushes its window's chat state on it.
chrome.runtime.onConnect.addListener(port => { servePort(port, hub, chrome.runtime.id); });

// Control messages from the side panel and the in-page Stop button (see messages.ts for who may send what).
chrome.runtime.onMessage.addListener((msg: unknown, sender, reply) => handleMessage(msg, sender, reply, {
  runtimeId: chrome.runtime.id,
  state,
  status: panelStatus,
  setDisconnected: async value => {
    disconnected = value;
    await api.storage.set({ [DISCONNECTED_KEY]: value });
    await connect();
  },
  isMarked: tabId => ui.has(tabId),
  isSessionMarked: (tabId, sessionId) => ui.sessionsOn(tabId).includes(sessionId),
  grant: (groupId, sessionId) => tabs.grant(groupId, sessionId),
  revoke: async groupId => { tabs.revoke(groupId); },
  chatCommand: cmd => hub.command(cmd),
  requests: executor.requests,
  updater,
  openUrl: (targetBrowserId, url) => peers.openUrlInPeer(targetBrowserId, url),
}));
