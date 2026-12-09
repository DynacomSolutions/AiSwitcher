import { HttpError } from "./types.ts";
import type { VoiceAgentsStore } from "./voice-agents-store.ts";
import { redactVoiceWebText } from "./voice-web.ts";

export const BRIDGE_TOOLBOX_IDS = ["higgsfield", "local_llm", "cluster_mcp"] as const;
export type BridgeToolboxId = (typeof BRIDGE_TOOLBOX_IDS)[number];

export const TOOL_GRANT_SCOPES = ["persisted", "session", "once"] as const;
export type ToolGrantScope = (typeof TOOL_GRANT_SCOPES)[number];

export interface VoiceToolInvokeInput {
  agentId: string;
  toolbox: BridgeToolboxId;
  action: string;
  params?: Record<string, unknown>;
  grantScope?: ToolGrantScope;
}

export interface VoiceToolInvokeResponse {
  ok: boolean;
  configured: boolean;
  toolbox: BridgeToolboxId;
  action?: string;
  server?: string;
  result?: unknown;
  message?: string;
  error?: string;
}

export interface VoiceToolsBridgeDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxResponseBytes?: number;
  getAgentsStore: () => VoiceAgentsStore;
}

const VALID_TOOLBOXES = new Set<string>(BRIDGE_TOOLBOX_IDS);
const VALID_GRANT_SCOPES = new Set<string>(TOOL_GRANT_SCOPES);

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RESPONSE_BYTES = 262_144; // 256 KiB
const MAX_AGENT_ID_CHARS = 128;
const MAX_ACTION_CHARS = 160;
const MAX_SERVER_NAME_CHARS = 128;
const MAX_PARAMS_BYTES = 32_768;

function validateSafeIdentifier(value: unknown, label: string, maxLen: number): string {
  if (typeof value !== "string") {
    throw new HttpError(400, `"${label}" must be a string`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f\s?#%]/.test(trimmed)
  ) {
    throw new HttpError(400, `invalid "${label}"`);
  }
  return trimmed;
}

function validateActionName(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, '"action" must be a string');
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ACTION_CHARS ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new HttpError(400, 'invalid "action"');
  }
  return trimmed;
}

function validateParamsObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, '"params" must be a plain JSON object');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new HttpError(400, '"params" must be serializable JSON');
  }
  if (!serialized || /(?:^|[^\\])(?:\\\\)*\\u0000/i.test(serialized)) {
    throw new HttpError(400, '"params" contains invalid null bytes');
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_PARAMS_BYTES) {
    throw new HttpError(400, `"params" exceeds ${MAX_PARAMS_BYTES} bytes`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

function parseConfiguredHttpUrl(raw: string | undefined, envName: string): URL {
  const trimmed = raw?.trim() ?? "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(503, `${envName} is not a valid HTTP(S) URL`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new HttpError(503, `${envName} must be a clean HTTP(S) URL without credentials`);
  }
  return parsed;
}

function resolveLocalLlmCompletionsUrl(base: URL): string {
  const cleanHref = base.href.replace(/\/+$/, "");
  if (cleanHref.endsWith("/chat/completions")) return cleanHref;
  if (cleanHref.endsWith("/v1")) return `${cleanHref}/chat/completions`;
  return `${cleanHref}/v1/chat/completions`;
}

function parseClusterMcpAllowlist(raw: string | undefined): Record<string, string> | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new HttpError(503, "AIS_CLUSTER_MCP_ALLOWLIST must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(503, "AIS_CLUSTER_MCP_ALLOWLIST must be a JSON object mapping server names to URLs");
  }
  const map: Record<string, string> = Object.create(null);
  for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || typeof val !== "string" || !val.trim()) continue;
    map[cleanKey] = val.trim();
  }
  return map;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new HttpError(502, "upstream tool response exceeded size limit");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(502, "upstream tool response exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function sanitizeResultPayload(value: unknown): unknown {
  if (typeof value === "string") return redactVoiceWebText(value);
  if (Array.isArray(value)) return value.map(sanitizeResultPayload);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeResultPayload(v);
    }
    return out;
  }
  return value;
}

async function postJsonRpcToolCall(opts: {
  url: string;
  token?: string;
  action: string;
  args: Record<string, unknown>;
  toolbox: "higgsfield" | "cluster_mcp";
  server?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  maxResponseBytes: number;
}): Promise<VoiceToolInvokeResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }

  let response: Response;
  try {
    response = await opts.fetchImpl(opts.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "ais-voice-1",
        method: "tools/call",
        params: {
          name: opts.action,
          arguments: opts.args,
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
      redirect: "error",
    });
  } catch {
    return {
      ok: false,
      configured: true,
      toolbox: opts.toolbox,
      action: opts.action,
      ...(opts.server ? { server: opts.server } : {}),
      error: "Upstream MCP endpoint unreachable or timed out.",
    };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: false,
      configured: true,
      toolbox: opts.toolbox,
      action: opts.action,
      ...(opts.server ? { server: opts.server } : {}),
      error: `Upstream MCP endpoint returned HTTP ${response.status}.`,
    };
  }

  let rawText: string;
  try {
    rawText = await readBoundedText(response, opts.maxResponseBytes);
  } catch (err) {
    const error =
      err instanceof HttpError ? err.message : "Failed to read upstream MCP response.";
    return {
      ok: false,
      configured: true,
      toolbox: opts.toolbox,
      action: opts.action,
      ...(opts.server ? { server: opts.server } : {}),
      error,
    };
  }

  let parsed: Record<string, unknown> | undefined;
  try {
    const candidate = JSON.parse(rawText);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = undefined;
  }

  if (!parsed) {
    return {
      ok: false,
      configured: true,
      toolbox: opts.toolbox,
      action: opts.action,
      ...(opts.server ? { server: opts.server } : {}),
      error: "Upstream MCP endpoint returned invalid JSON.",
    };
  }

  if (parsed.error && typeof parsed.error === "object") {
    const errObj = parsed.error as Record<string, unknown>;
    const errMsg =
      typeof errObj.message === "string" && errObj.message.trim()
        ? redactVoiceWebText(errObj.message.trim().slice(0, 300))
        : "Upstream MCP tool call failed.";
    return {
      ok: false,
      configured: true,
      toolbox: opts.toolbox,
      action: opts.action,
      ...(opts.server ? { server: opts.server } : {}),
      error: errMsg,
    };
  }

  return {
    ok: true,
    configured: true,
    toolbox: opts.toolbox,
    action: opts.action,
    ...(opts.server ? { server: opts.server } : {}),
    result: sanitizeResultPayload(parsed.result ?? parsed),
  };
}

export async function invokeVoiceToolBridge(
  rawBody: unknown,
  deps: VoiceToolsBridgeDeps,
): Promise<VoiceToolInvokeResponse> {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new HttpError(400, "request body must be a JSON object");
  }
  const body = rawBody as Record<string, unknown>;

  const agentId = validateSafeIdentifier(body.agentId, "agentId", MAX_AGENT_ID_CHARS);
  const rawToolbox = typeof body.toolbox === "string" ? body.toolbox.trim() : "";
  if (!VALID_TOOLBOXES.has(rawToolbox)) {
    throw new HttpError(400, '"toolbox" must be one of: higgsfield, local_llm, cluster_mcp');
  }
  const toolbox = rawToolbox as BridgeToolboxId;
  const action = validateActionName(body.action);
  const params = validateParamsObject(body.params);

  let grantScope: ToolGrantScope = "persisted";
  if (body.grantScope !== undefined && body.grantScope !== null) {
    if (typeof body.grantScope !== "string" || !VALID_GRANT_SCOPES.has(body.grantScope.trim())) {
      throw new HttpError(400, '"grantScope" must be one of: persisted, session, once');
    }
    grantScope = body.grantScope.trim() as ToolGrantScope;
  }

  if (grantScope === "persisted") {
    let agents;
    try {
      agents = await deps.getAgentsStore().listVoiceAgents();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(503, "voice agents store unavailable");
    }
    const agent = agents.find((a) => a.id === agentId);
    if (!agent || !Array.isArray(agent.toolboxes) || !agent.toolboxes.includes(toolbox)) {
      throw new HttpError(403, `agent "${agentId}" does not have persisted access to toolbox "${toolbox}"`);
    }
  }

  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (toolbox === "higgsfield") {
    const rawUrl = env.AIS_HIGGSFIELD_MCP_URL?.trim();
    if (!rawUrl) {
      return {
        ok: false,
        configured: false,
        toolbox: "higgsfield",
        action,
        message: "Higgsfield MCP endpoint is not configured on this console (set AIS_HIGGSFIELD_MCP_URL).",
      };
    }
    const parsedUrl = parseConfiguredHttpUrl(rawUrl, "AIS_HIGGSFIELD_MCP_URL");
    const token = env.AIS_HIGGSFIELD_MCP_TOKEN?.trim() || undefined;
    return postJsonRpcToolCall({
      url: parsedUrl.href,
      token,
      action,
      args: params,
      toolbox: "higgsfield",
      fetchImpl,
      timeoutMs,
      maxResponseBytes,
    });
  }

  if (toolbox === "local_llm") {
    const rawUrl = env.AIS_LOCAL_LLM_URL?.trim();
    if (!rawUrl) {
      return {
        ok: false,
        configured: false,
        toolbox: "local_llm",
        action,
        message: "Local LLM endpoint is not configured on this console (set AIS_LOCAL_LLM_URL).",
      };
    }
    const parsedUrl = parseConfiguredHttpUrl(rawUrl, "AIS_LOCAL_LLM_URL");
    const endpoint = resolveLocalLlmCompletionsUrl(parsedUrl);
    const token = env.AIS_LOCAL_LLM_TOKEN?.trim() || undefined;

    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const model =
      typeof params.model === "string" && params.model.trim().length > 0
        ? params.model.trim().slice(0, 160)
        : env.AIS_LOCAL_LLM_MODEL?.trim() || "default";

    let messages: Array<{ role: string; content: string }>;
    if (params.messages !== undefined && params.messages !== null) {
      if (!Array.isArray(params.messages) || params.messages.length === 0) {
        throw new HttpError(400, '"params.messages" must be a non-empty array of message objects');
      }
      messages = params.messages.map((m) => {
        if (!m || typeof m !== "object" || Array.isArray(m)) {
          throw new HttpError(400, 'each entry in "params.messages" must be a message object');
        }
        const rec = m as Record<string, unknown>;
        if (rec.role !== undefined && (typeof rec.role !== "string" || rec.role.trim().length === 0)) {
          throw new HttpError(400, 'each entry in "params.messages" must have a non-empty string "role"');
        }
        if (typeof rec.content !== "string") {
          throw new HttpError(400, 'each entry in "params.messages" must include a string "content"');
        }
        return {
          role: typeof rec.role === "string" ? rec.role.trim() : "user",
          content: rec.content,
        };
      });
    } else {
      const promptText =
        typeof params.prompt === "string" && params.prompt.trim().length > 0
          ? params.prompt.trim()
          : typeof params.input === "string" && params.input.trim().length > 0
            ? params.input.trim()
            : action;
      messages = [{ role: "user", content: promptText }];
    }

    const payload: Record<string, unknown> = { model, messages };
    if (typeof params.temperature === "number" && Number.isFinite(params.temperature)) {
      payload.temperature = Math.min(2, Math.max(0, params.temperature));
    }
    if (typeof params.max_tokens === "number" && Number.isFinite(params.max_tokens) && params.max_tokens > 0) {
      payload.max_tokens = Math.min(8192, Math.floor(params.max_tokens));
    }

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch {
      return {
        ok: false,
        configured: true,
        toolbox: "local_llm",
        action,
        error: "Local LLM endpoint unreachable or timed out.",
      };
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        configured: true,
        toolbox: "local_llm",
        action,
        error: `Local LLM endpoint returned HTTP ${response.status}.`,
      };
    }

    let rawText: string;
    try {
      rawText = await readBoundedText(response, maxResponseBytes);
    } catch (err) {
      const error =
        err instanceof HttpError ? err.message : "Failed to read local LLM response.";
      return {
        ok: false,
        configured: true,
        toolbox: "local_llm",
        action,
        error,
      };
    }

    let parsed: Record<string, unknown> | undefined;
    try {
      const candidate = JSON.parse(rawText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (!parsed) {
      return {
        ok: false,
        configured: true,
        toolbox: "local_llm",
        action,
        error: "Local LLM endpoint returned invalid JSON.",
      };
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : undefined;
    const msg = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : undefined;
    const content = typeof msg?.content === "string" ? redactVoiceWebText(msg.content) : undefined;

    return {
      ok: true,
      configured: true,
      toolbox: "local_llm",
      action,
      result: sanitizeResultPayload({
        ...(content !== undefined ? { content } : {}),
        ...(typeof parsed.model === "string" ? { model: parsed.model } : {}),
        ...(parsed.usage && typeof parsed.usage === "object" ? { usage: parsed.usage } : {}),
        ...(content === undefined ? { raw: parsed } : {}),
      }),
    };
  }

  // toolbox === "cluster_mcp"
  const allowlist = parseClusterMcpAllowlist(env.AIS_CLUSTER_MCP_ALLOWLIST);
  if (!allowlist || Object.keys(allowlist).length === 0) {
    return {
      ok: false,
      configured: false,
      toolbox: "cluster_mcp",
      action,
      message: "Cluster MCP allowlist is not configured on this console (set AIS_CLUSTER_MCP_ALLOWLIST).",
    };
  }

  const server = validateSafeIdentifier(params.server, "params.server", MAX_SERVER_NAME_CHARS);
  if (!Object.prototype.hasOwnProperty.call(allowlist, server)) {
    throw new HttpError(400, `unknown cluster MCP server "${server}"`);
  }
  const serverUrl = parseConfiguredHttpUrl(allowlist[server], `AIS_CLUSTER_MCP_ALLOWLIST.${server}`);
  const rawArgs = params.arguments;
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    throw new HttpError(400, '"params.arguments" must be a plain JSON object');
  }
  const toolArgs = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
  const token = env.AIS_CLUSTER_MCP_TOKEN?.trim() || undefined;

  return postJsonRpcToolCall({
    url: serverUrl.href,
    token,
    action,
    args: toolArgs,
    toolbox: "cluster_mcp",
    server,
    fetchImpl,
    timeoutMs,
    maxResponseBytes,
  });
}
