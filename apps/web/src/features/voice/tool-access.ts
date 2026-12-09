import type { A2UIActionItem, A2UIComponent, A2UISurface } from "./a2ui";
import {
  AGENT_TOOLBOX_OPTIONS,
  type AgentToolboxId,
  type VoiceAgentSlot,
} from "./model";

export const DEFAULT_AGENT_TOOLBOXES: readonly AgentToolboxId[] = ["web", "t3_read"] as const;

export const BRIDGE_TOOLBOX_IDS = ["higgsfield", "local_llm", "cluster_mcp"] as const;
export type BridgeToolboxId = (typeof BRIDGE_TOOLBOX_IDS)[number];

export type ToolGrantScope = "persisted" | "session" | "once";

export type ToolAccessDecision = "allow_once" | "allow_session" | "always_allow" | "deny";

export type ToolAccessRequestStatus =
  | "pending"
  | "resolving"
  | "approved_once"
  | "approved_session"
  | "approved_always"
  | "denied"
  | "expired";

export interface PendingToolAccessRequest {
  requestId: string;
  surfaceId: string;
  agentId: string;
  agentName: string;
  toolbox: AgentToolboxId;
  actionSummary: string;
  reason: string;
  status: ToolAccessRequestStatus;
  errorMessage?: string;
}

const VALID_TOOLBOX_SET = new Set<string>(AGENT_TOOLBOX_OPTIONS.map((t) => t.id));
const BRIDGE_TOOLBOX_SET = new Set<string>(BRIDGE_TOOLBOX_IDS);
const TOOLBOX_LABEL_MAP = new Map<AgentToolboxId, string>(
  AGENT_TOOLBOX_OPTIONS.map((t) => [t.id, t.label]),
);

export function isAgentToolboxId(value: unknown): value is AgentToolboxId {
  return typeof value === "string" && VALID_TOOLBOX_SET.has(value);
}

export function isBridgeToolboxId(value: unknown): value is BridgeToolboxId {
  return typeof value === "string" && BRIDGE_TOOLBOX_SET.has(value);
}

export function toolboxLabel(toolbox: AgentToolboxId): string {
  return TOOLBOX_LABEL_MAP.get(toolbox) ?? toolbox;
}

/**
 * Returns an agent's effective persisted toolboxes.
 * Defaults to `["web", "t3_read"]` when unset or empty for backward compatibility
 * with read-only tools.
 */
export function effectivePersistedToolboxes(
  agent: Pick<VoiceAgentSlot, "toolboxes">,
): AgentToolboxId[] {
  const raw = agent.toolboxes;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...DEFAULT_AGENT_TOOLBOXES];
  }
  const out: AgentToolboxId[] = [];
  const seen = new Set<AgentToolboxId>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (isAgentToolboxId(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_AGENT_TOOLBOXES];
}

/**
 * Maps a voice tool invocation to its required named toolbox, or `null` if the
 * tool is ungated (such as `request_tool_access`, `request_interjection`, `render_ui`).
 */
export function resolveRequiredToolbox(
  toolName: string,
  args?: Record<string, unknown>,
): AgentToolboxId | null {
  switch (toolName) {
    case "web_search":
    case "web_fetch":
      return "web";
    case "list_projects":
    case "list_t3_projects":
    case "list_threads":
    case "list_t3_threads":
    case "read_thread":
    case "read_t3_thread":
      return "t3_read";
    case "create_thread":
    case "create_t3_thread":
    case "launch_thread":
    case "send_to_thread":
    case "send_to_t3_thread":
      return "t3_write";
    case "invoke_toolbox": {
      const requested = typeof args?.toolbox === "string" ? args.toolbox.trim() : "";
      return isBridgeToolboxId(requested) ? requested : null;
    }
    default:
      return null;
  }
}

export const TOOL_ACCESS_SURFACE_PREFIX = "tool-access-";
const TOOL_ACCESS_ACTION_RE = /^tool_access:(allow_once|allow_session|always_allow|deny):([A-Za-z0-9_-]+)$/;

export function makeToolAccessSurfaceId(requestId: string): string {
  return `${TOOL_ACCESS_SURFACE_PREFIX}${requestId}`;
}

export function isToolAccessSurfaceId(surfaceId: string): boolean {
  return surfaceId.startsWith(TOOL_ACCESS_SURFACE_PREFIX);
}

export function parseToolAccessActionId(
  actionId: string,
): { decision: ToolAccessDecision; requestId: string } | null {
  const match = TOOL_ACCESS_ACTION_RE.exec(actionId);
  if (!match) return null;
  return {
    decision: match[1] as ToolAccessDecision,
    requestId: match[2]!,
  };
}

function decisionStatusText(req: PendingToolAccessRequest): { content: string; tone: "accent" | "warning" | "muted" } | null {
  if (req.errorMessage) {
    return { content: `Error: ${req.errorMessage}`, tone: "warning" };
  }
  switch (req.status) {
    case "resolving":
      return { content: "Saving permission...", tone: "muted" };
    case "approved_once":
      return { content: "Decision: Approved (Allow once)", tone: "accent" };
    case "approved_session":
      return { content: "Decision: Approved (Allow for this call)", tone: "accent" };
    case "approved_always":
      return { content: "Decision: Approved (Always allow, saved)", tone: "accent" };
    case "denied":
      return { content: "Decision: Denied", tone: "warning" };
    case "expired":
      return { content: "Decision: Expired (session ended)", tone: "muted" };
    default:
      return null;
  }
}

/**
 * Builds a safe declarative A2UI approval card surface for `request_tool_access`.
 */
export function buildToolAccessApprovalSurface(req: PendingToolAccessRequest): A2UISurface {
  const disabled = req.status !== "pending";
  const actionItems: A2UIActionItem[] = [
    {
      id: `tool_access:allow_once:${req.requestId}`,
      label: "Allow once",
      variant: "secondary",
      disabled,
    },
    {
      id: `tool_access:allow_session:${req.requestId}`,
      label: "Allow for this call",
      variant: "primary",
      disabled,
    },
    {
      id: `tool_access:always_allow:${req.requestId}`,
      label: "Always allow",
      variant: "primary",
      disabled,
    },
    {
      id: `tool_access:deny:${req.requestId}`,
      label: "Deny",
      variant: "danger",
      disabled,
    },
  ];

  const children: A2UIComponent[] = [
    {
      type: "text",
      content: `Action: ${req.actionSummary}`,
    },
    {
      type: "text",
      content: `Reason: ${req.reason}`,
      tone: "muted",
    },
  ];

  const statusLine = decisionStatusText(req);
  if (statusLine) {
    children.push({
      type: "text",
      content: statusLine.content,
      tone: statusLine.tone,
    });
  }

  children.push({
    type: "actions",
    items: actionItems,
  });

  return {
    surfaceId: req.surfaceId,
    title: "Tool Access Request",
    components: [
      {
        type: "card",
        title: `${req.agentName} requests ${toolboxLabel(req.toolbox)}`,
        subtitle: `Toolbox: ${req.toolbox}`,
        children,
      },
    ],
  };
}

export function formatToolAccessNotification(
  req: Pick<PendingToolAccessRequest, "toolbox" | "agentName" | "actionSummary">,
  decision: ToolAccessDecision,
): string {
  if (decision === "deny") {
    return `[Tool Access Denied: ${req.toolbox} for ${req.agentName}. Do not retry this action.]`;
  }
  const scope =
    decision === "allow_once"
      ? "once"
      : decision === "allow_session"
        ? "session"
        : "always";
  return `[Tool Access Approved: ${req.toolbox} (${scope}) for ${req.agentName}. You may now proceed with: ${req.actionSummary}]`;
}
