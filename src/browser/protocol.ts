// Shared with the Chrome extension: keep free of Node and Bun imports.
import type { ChatFromExt, ChatToExt } from "./chat-protocol.ts";
import type { BrowserTarget } from "./types.ts";

export const BROWSER_TOOLS = ["list_browsers", "tabs_context", "tabs_create", "adopt_tab", "split_tabs", "unsplit_tabs", "save_group", "open_group", "forget_group", "close_group", "request_group", "navigate", "screenshot", "read_page", "find", "click", "type", "key", "scroll", "hover", "form_input", "upload_file", "javascript", "get_console", "get_network", "wait", "resize", "close_tab", "handle_dialog"] as const;
export type BrowserTool = (typeof BROWSER_TOOLS)[number];
/** Internal notice that an agent session ended. Not an MCP tool: the shim sends it, the gateway relays it, the extension closes what the session created. */
export const SESSION_END_TOOL = "session_end";

export const BROWSER_ERROR_CODES = ["paused_by_user", "stopped_by_user", "no_browser", "ambiguous_browser", "forbidden_tab", "tab_closed", "tab_hidden", "dialog_open", "timeout", "browser_disconnected", "bad_args", "internal"] as const;
export const MAX_ERROR_MESSAGE = 1000;
export type BrowserErrorCode = "paused_by_user" | "stopped_by_user" | "no_browser" | "ambiguous_browser" | "forbidden_tab" | "tab_closed" | "tab_hidden" | "dialog_open" | "timeout" | "browser_disconnected" | "bad_args" | "internal";

export interface CallRequest {
  id: string;
  session: { id: string; identity: string; label: string; /** Stable id of the chat that survives a change of session id (context compaction). Absent from an older shim. */ chatId?: string; /** Chat id of the root T3 thread: sessions of one root share one tab group. */ rootChatId?: string; color?: string; chat?: true };
  tool: BrowserTool | typeof SESSION_END_TOOL;
  args: Record<string, unknown>;
}

export type CallResult =
  | { id: string; ok: true; content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: "image/jpeg" | "image/png"; data: string }> }
  | { id: string; ok: false; error: BrowserErrorCode; message: string };

export type ExtToGateway = { t: "hello"; token: string; version: string; paused: boolean } | { t: "ping" } | { t: "result"; result: CallResult } | { t: "state"; paused: boolean } | ChatFromExt;

export type GatewayToExt = { t: "welcome"; binding: string; target: BrowserTarget } | { t: "pong" } | { t: "call"; req: CallRequest } | { t: "abort"; id: string } | ChatToExt;

export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
export const WAIT_CALL_TIMEOUT_MS = 120_000;
/** request_group waits up to 100 seconds per call, then reports "pending". Agent tool timeouts are near 135 seconds. */
export const REQUEST_GROUP_CALL_TIMEOUT_MS = 130_000;
/** An upload carries the file content, so the gateway allows it longer to reach the extension. */
export const UPLOAD_CALL_TIMEOUT_MS = 120_000;
