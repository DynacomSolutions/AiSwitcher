// Shared with the Chrome extension: keep free of Node and Bun imports.
import type { ChatFromExt, ChatToExt } from "./chat-protocol.ts";
import type { BrowserTarget } from "./types.ts";

export const BROWSER_TOOLS = ["list_browsers", "tabs_context", "tabs_create", "adopt_tab", "split_tabs", "unsplit_tabs", "save_group", "open_group", "forget_group", "close_group", "request_group", "navigate", "screenshot", "read_page", "find", "click", "type", "key", "scroll", "hover", "form_input", "upload_file", "javascript", "get_console", "get_network", "wait", "resize", "close_tab", "handle_dialog", "wait_for_user"] as const;
export type BrowserTool = (typeof BROWSER_TOOLS)[number];
/** Internal notice that an agent session ended. Not an MCP tool: the shim sends it, the gateway relays it, the extension closes what the session created. */
export const SESSION_END_TOOL = "session_end";
/** Internal gateway-to-extension calls of the thread sweep. `sweep_list` lists the T3 root threads that own tab groups. `sweep_end` ends every session of one root thread (`args.root`). */
export const SWEEP_LIST_TOOL = "sweep_list";
export const SWEEP_END_TOOL = "sweep_end";
/** Internal gateway-to-extension call to end sessions of one T3 thread (or root thread tree) for the caller's identity or pool. */
export const THREAD_END_TOOL = "thread_end";
export type InternalTool = typeof SESSION_END_TOOL | typeof SWEEP_LIST_TOOL | typeof SWEEP_END_TOOL | typeof THREAD_END_TOOL;

export const BROWSER_ERROR_CODES = ["paused_by_user", "stopped_by_user", "no_browser", "ambiguous_browser", "forbidden_tab", "tab_closed", "tab_hidden", "dialog_open", "timeout", "browser_disconnected", "bad_args", "internal"] as const;
export const MAX_ERROR_MESSAGE = 1000;
export type BrowserErrorCode = "paused_by_user" | "stopped_by_user" | "no_browser" | "ambiguous_browser" | "forbidden_tab" | "tab_closed" | "tab_hidden" | "dialog_open" | "timeout" | "browser_disconnected" | "bad_args" | "internal";

export interface CallRequest {
  id: string;
  session: { id: string; identity: string; label: string; /** Stable id of the chat that survives a change of session id (context compaction). Absent from an older shim. */ chatId?: string; /** Chat id of the root T3 thread: sessions of one root share one tab group. */ rootChatId?: string; color?: string; chat?: true };
  tool: BrowserTool | InternalTool;
  args: Record<string, unknown>;
}

export type CallResult =
  | { id: string; ok: true; content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: "image/jpeg" | "image/png"; data: string }> }
  | { id: string; ok: false; error: BrowserErrorCode; message: string };

export interface PeerBrowser {
  /** Binding name (unique browser id). */
  id: string;
  /** Profile label shown to the user. */
  label: string;
  /** True while connected to the gateway. */
  online: boolean;
}

export type OpenUrlResult =
  | { id: string; ok: true; tabId: number }
  | { id: string; ok: false; error: string };

export const MAX_OPEN_URL_LENGTH = 8192;
export const OPEN_URL_TIMEOUT_MS = 10_000;

/** Validates a URL for manual cross-browser opening. Accepts only http: and https:. */
export function validateOpenUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "URL must be a string." };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "URL is required." };
  if (trimmed.length > MAX_OPEN_URL_LENGTH) return { ok: false, error: "URL is too long." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "URL is not valid." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `Only http and https URLs are allowed (got ${parsed.protocol}).` };
  }
  return { ok: true, url: parsed.href };
}

/** Parses an untrusted OpenUrlResult frame, capping error length. */
export function sanitiseOpenUrlResult(v: unknown): OpenUrlResult | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id || typeof r.ok !== "boolean") return undefined;
  if (r.ok) {
    if (typeof r.tabId !== "number" || !Number.isInteger(r.tabId) || r.tabId < 0) return undefined;
    return { id: r.id, ok: true, tabId: r.tabId };
  }
  const error = typeof r.error === "string" && r.error.trim() ? r.error.slice(0, MAX_ERROR_MESSAGE) : "Could not open URL.";
  return { id: r.id, ok: false, error };
}

export type ExtToGateway =
  | { t: "hello"; token: string; version: string; paused: boolean }
  | { t: "ping" }
  | { t: "result"; result: CallResult }
  | { t: "state"; paused: boolean }
  | { t: "peers_list" }
  | { t: "open_url"; id: string; targetBrowserId: string; url: string }
  | { t: "open_url_result"; result: OpenUrlResult }
  | ChatFromExt;

export type GatewayToExt =
  | { t: "welcome"; binding: string; target: BrowserTarget; peers?: PeerBrowser[] }
  | { t: "pong" }
  | { t: "call"; req: CallRequest }
  | { t: "abort"; id: string }
  | { t: "peers"; peers: PeerBrowser[] }
  | { t: "open_url"; id: string; url: string }
  | { t: "open_url_reply"; result: OpenUrlResult }
  | ChatToExt;

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const WAIT_CALL_TIMEOUT_MS = 120_000;
/** request_group waits up to 100 seconds per call, then reports "pending". Agent tool timeouts are near 135 seconds. */
export const REQUEST_GROUP_CALL_TIMEOUT_MS = 130_000;
/** An upload carries the file content, so the gateway allows it longer to reach the extension. */
export const UPLOAD_CALL_TIMEOUT_MS = 120_000;
