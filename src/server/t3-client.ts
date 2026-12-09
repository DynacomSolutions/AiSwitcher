import crypto from "node:crypto";
import { HttpError } from "./types.ts";

export interface VoiceT3Environment {
  id: string;
  name: string;
  kind?: string;
  status?: string;
  webUrl?: string;
  error?: string;
}

export interface VoiceT3EnvironmentError {
  environmentId: string;
  environmentName: string;
  error: string;
}

export interface VoiceT3ModelSelection {
  instanceId: string;
  model: string;
  options?: Record<string, unknown>;
}

export interface VoiceT3Project {
  id: string;
  name: string;
  environmentId?: string;
  environmentName?: string;
  path?: string;
  repo?: string;
  webUrl?: string;
}

export interface VoiceT3ThreadSummary {
  id: string;
  title: string;
  environmentId?: string;
  environmentName?: string;
  projectId?: string;
  projectName?: string;
  updatedAt?: string;
  status?: string;
  webUrl?: string;
}

export interface VoiceT3Message {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  createdAt?: string;
  author?: string;
}

export interface VoiceT3ThreadDetail extends VoiceT3ThreadSummary {
  messages: VoiceT3Message[];
  cursor?: string;
}

export interface VoiceT3Config {
  id?: string;
  name?: string;
  apiUrl: string;
  token?: string;
  webUrl?: string;
}

export interface ResolvedT3Node {
  id: string;
  name: string;
  apiUrl: string;
  token?: string;
  webUrl?: string;
}

export type T3WsRpcCaller = (
  node: ResolvedT3Node,
  tag: string,
  payload: unknown,
  fetchImpl: typeof fetch,
) => Promise<unknown>;

const DEFAULT_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const T3_ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";
const T3_ORCHESTRATION_PROTOCOL_VERSION = "2";

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function parseHttpBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.search || url.hash) return undefined;
    return trimTrailingSlash(`${url.origin}${url.pathname}`);
  } catch {
    return undefined;
  }
}

export function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (url.pathname === "/" && !url.search && !url.hash) {
      return trimTrailingSlash(url.href);
    }
    return url.href;
  } catch {
    return undefined;
  }
}

export function isClusterInternalHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return bare.endsWith(".svc.cluster.local") || bare.endsWith(".cluster.local") || bare.endsWith(".local");
}

function sanitizeBrowserWebUrl(raw: unknown): string | undefined {
  const safe = sanitizeHttpUrl(raw);
  if (!safe) return undefined;
  try {
    const parsed = new URL(safe);
    if (isClusterInternalHost(parsed.hostname)) return undefined;
    return safe;
  } catch {
    return undefined;
  }
}

function deriveNodeLabelFromUrl(apiUrl: string): string {
  try {
    const hostname = new URL(apiUrl).hostname;
    const firstSegment = hostname.split(".")[0]?.trim() || hostname;
    return firstSegment.replace(/^t3-/i, "") || firstSegment;
  } catch {
    return "t3";
  }
}

function normaliseNodeConfig(cfg: VoiceT3Config): ResolvedT3Node | undefined {
  const apiUrl = parseHttpBaseUrl(cfg.apiUrl);
  if (!apiUrl) return undefined;
  const derived = deriveNodeLabelFromUrl(apiUrl);
  const id = cfg.id?.trim() || derived;
  const name = cfg.name?.trim() || derived;
  const token = cfg.token?.trim() || undefined;
  const hasExplicitWebUrl = cfg.webUrl !== undefined && cfg.webUrl.trim().length > 0;
  const webUrl = hasExplicitWebUrl ? sanitizeBrowserWebUrl(cfg.webUrl) : sanitizeBrowserWebUrl(apiUrl);
  return {
    id,
    name,
    apiUrl,
    ...(token ? { token } : {}),
    ...(webUrl ? { webUrl } : {}),
  };
}

export function parseT3EnvironmentsFromEnv(env: NodeJS.ProcessEnv): ResolvedT3Node[] {
  const defaultToken = (env.AIS_T3_API_TOKEN ?? env.T3_API_TOKEN ?? "").trim() || undefined;
  const nodes: ResolvedT3Node[] = [];
  const seenApiUrls = new Set<string>();

  const pushNode = (cfg: VoiceT3Config) => {
    const resolved = normaliseNodeConfig(cfg);
    if (!resolved) return;
    if (seenApiUrls.has(resolved.apiUrl)) return;
    seenApiUrls.add(resolved.apiUrl);
    nodes.push(resolved);
  };

  // 1. Structured JSON list: AIS_T3_ENVIRONMENTS='[{"id":"env-1","name":"node-a","apiUrl":"...","webUrl":"...","token":"..."}]'
  const rawJson = env.AIS_T3_ENVIRONMENTS?.trim();
  if (rawJson) {
    try {
      const parsed: unknown = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const apiUrl = typeof rec.apiUrl === "string" ? rec.apiUrl : typeof rec.url === "string" ? rec.url : "";
          if (!apiUrl) continue;
          const tokenEnvName = typeof rec.tokenEnv === "string" ? rec.tokenEnv.trim() : "";
          const tokenFromNamedEnv = tokenEnvName ? env[tokenEnvName]?.trim() : undefined;
          const token =
            typeof rec.token === "string" && rec.token.trim().length > 0
              ? rec.token.trim()
              : tokenFromNamedEnv || defaultToken;
          pushNode({
            id: typeof rec.id === "string" ? rec.id : undefined,
            name: typeof rec.name === "string" ? rec.name : typeof rec.label === "string" ? rec.label : undefined,
            apiUrl,
            token,
            webUrl: typeof rec.webUrl === "string" ? rec.webUrl : undefined,
          });
        }
      }
    } catch {
      // Ignore malformed JSON; fall through to other env vars.
    }
  }

  // 2. Comma-separated list: AIS_T3_API_URLS='node-a=http://...,node-b=http://...'
  const rawList = env.AIS_T3_API_URLS?.trim();
  if (rawList) {
    for (const part of rawList.split(",")) {
      const entry = part.trim();
      if (!entry) continue;
      const eqIdx = entry.indexOf("=");
      if (eqIdx > 0 && !entry.slice(0, eqIdx).includes("://")) {
        const name = entry.slice(0, eqIdx).trim();
        const apiUrl = entry.slice(eqIdx + 1).trim();
        pushNode({ id: name, name, apiUrl, token: defaultToken });
      } else {
        pushNode({ apiUrl: entry, token: defaultToken });
      }
    }
  }

  // 3. Single primary endpoint: AIS_T3_API_URL / T3_API_URL
  const primaryApiUrl = env.AIS_T3_API_URL ?? env.T3_API_URL;
  if (primaryApiUrl) {
    pushNode({
      apiUrl: primaryApiUrl,
      token: defaultToken,
      webUrl: env.AIS_T3_WEB_URL ?? env.T3_WEB_URL,
    });
  }

  return nodes;
}

export async function resolveT3Nodes(deps: {
  t3Config?: () => Promise<VoiceT3Config | undefined>;
  t3Environments?: () => Promise<readonly VoiceT3Config[] | undefined>;
  env?: NodeJS.ProcessEnv;
}): Promise<ResolvedT3Node[]> {
  if (deps.t3Environments) {
    const list = await deps.t3Environments();
    if (!list || list.length === 0) return [];
    const seen = new Set<string>();
    const resolved: ResolvedT3Node[] = [];
    for (const item of list) {
      const node = normaliseNodeConfig(item);
      if (node && !seen.has(node.apiUrl)) {
        seen.add(node.apiUrl);
        resolved.push(node);
      }
    }
    return resolved;
  }
  if (deps.t3Config) {
    const cfg = await deps.t3Config();
    if (!cfg) return [];
    const node = normaliseNodeConfig(cfg);
    return node ? [node] : [];
  }
  return parseT3EnvironmentsFromEnv(deps.env ?? process.env);
}

function t3Headers(
  node: ResolvedT3Node,
  opts: { json?: boolean; orchestration?: boolean } = {},
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (node.token) headers.authorization = `Bearer ${node.token}`;
  if (opts.json) headers["content-type"] = "application/json";
  if (opts.orchestration) headers[T3_ORCHESTRATION_PROTOCOL_HEADER] = T3_ORCHESTRATION_PROTOCOL_VERSION;
  return headers;
}

function isJsonResponse(response: Response): boolean {
  const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
  return ct.includes("json");
}

function normaliseRole(raw: unknown): VoiceT3Message["role"] {
  if (raw === "user" || raw === "human") return "user";
  if (raw === "system") return "system";
  if (raw === "tool") return "tool";
  return "assistant";
}

function extractMessageText(raw: Record<string, unknown>): string {
  if (typeof raw.text === "string") return raw.text;
  if (typeof raw.content === "string") return raw.content;
  if (typeof raw.message === "string") return raw.message;
  if (Array.isArray(raw.content)) {
    return raw.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function normaliseMessages(payload: unknown): VoiceT3Message[] {
  const rawList = Array.isArray(payload) ? payload : [];
  const messages: VoiceT3Message[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = extractMessageText(rec).trim();
    if (!text) continue;
    const id = typeof rec.id === "string" ? rec.id : `msg-${i}`;
    messages.push({
      id,
      role: normaliseRole(rec.role),
      text,
      ...(typeof rec.createdAt === "string" ? { createdAt: rec.createdAt } : {}),
      ...(typeof rec.author === "string" ? { author: rec.author } : {}),
    });
  }
  return messages;
}

export function buildThreadWebUrl(webUrl: string | undefined, threadId: string, environmentId?: string): string | undefined {
  const base = sanitizeBrowserWebUrl(webUrl);
  if (!base) return undefined;
  const query = environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : "";
  return `${base}/threads/${encodeURIComponent(threadId)}${query}`;
}

function normaliseLegacyEnvironments(payload: unknown, fallbackWebUrl?: string): VoiceT3Environment[] {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { environments?: unknown })?.environments)
      ? (payload as { environments: unknown[] }).environments
      : [];
  const envs: VoiceT3Environment[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.environmentId === "string" ? rec.environmentId : "";
    if (!id) continue;
    const name = typeof rec.name === "string" ? rec.name : typeof rec.label === "string" ? rec.label : id;
    const safeWebUrl = sanitizeBrowserWebUrl(rec.webUrl) ?? sanitizeBrowserWebUrl(fallbackWebUrl);
    envs.push({
      id,
      name,
      ...(typeof rec.kind === "string" ? { kind: rec.kind } : {}),
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    });
  }
  return envs;
}

function extractRepoFromProjectRecord(rec: Record<string, unknown>): string | undefined {
  if (typeof rec.repo === "string" && rec.repo.trim().length > 0) {
    return rec.repo.trim();
  }
  const identity = rec.repositoryIdentity;
  if (identity && typeof identity === "object") {
    const idRec = identity as Record<string, unknown>;
    const owner = typeof idRec.owner === "string" ? idRec.owner.trim() : "";
    const repoName = typeof idRec.name === "string" ? idRec.name.trim() : "";
    if (owner && repoName) return `${owner}/${repoName}`;
    if (typeof idRec.displayName === "string" && idRec.displayName.trim().length > 0) {
      return idRec.displayName.trim();
    }
    if (typeof idRec.canonicalKey === "string" && idRec.canonicalKey.trim().length > 0) {
      return idRec.canonicalKey.trim();
    }
  }
  return undefined;
}

function normaliseProjectsList(
  payload: unknown,
  nodeContext: { id: string; name: string; webUrl?: string },
): VoiceT3Project[] {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { projects?: unknown })?.projects)
      ? (payload as { projects: unknown[] }).projects
      : [];
  const projects: VoiceT3Project[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.projectId === "string" ? rec.projectId : "";
    if (!id) continue;
    const name =
      typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : typeof rec.title === "string" && rec.title.trim().length > 0
          ? rec.title.trim()
          : id;
    const envId = typeof rec.environmentId === "string" ? rec.environmentId : nodeContext.id;
    const envName = typeof rec.environmentName === "string" ? rec.environmentName : nodeContext.name;
    const path =
      typeof rec.path === "string"
        ? rec.path
        : typeof rec.workspaceRoot === "string"
          ? rec.workspaceRoot
          : undefined;
    const repo = extractRepoFromProjectRecord(rec);
    const safeWebUrl = sanitizeBrowserWebUrl(rec.webUrl) ?? sanitizeBrowserWebUrl(nodeContext.webUrl);
    projects.push({
      id,
      name,
      ...(envId ? { environmentId: envId } : {}),
      ...(envName ? { environmentName: envName } : {}),
      ...(path ? { path } : {}),
      ...(repo ? { repo } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    });
  }
  return projects;
}

function pickThreadTimestamp(rec: Record<string, unknown>): string | undefined {
  for (const key of ["updatedAt", "latestRunCompletedAt", "latestRunStartedAt", "latestUserMessageAt", "createdAt"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function normaliseThreadsList(
  payload: unknown,
  nodeContext: { id: string; name: string; webUrl?: string },
  projectNames?: Map<string, string>,
): VoiceT3ThreadSummary[] {
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { threads?: unknown })?.threads)
      ? (payload as { threads: unknown[] }).threads
      : [];
  const threads: VoiceT3ThreadSummary[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : typeof rec.threadId === "string" ? rec.threadId : "";
    if (!id) continue;
    const envId = typeof rec.environmentId === "string" ? rec.environmentId : nodeContext.id;
    const envName = typeof rec.environmentName === "string" ? rec.environmentName : nodeContext.name;
    const projectId = typeof rec.projectId === "string" ? rec.projectId : undefined;
    const projectName =
      typeof rec.projectName === "string" && rec.projectName.trim().length > 0
        ? rec.projectName.trim()
        : projectId
          ? projectNames?.get(projectId)
          : undefined;
    const updatedAt = pickThreadTimestamp(rec);
    const safeWebUrl = sanitizeBrowserWebUrl(rec.webUrl) ?? buildThreadWebUrl(nodeContext.webUrl, id, envId);
    threads.push({
      id,
      title: typeof rec.title === "string" && rec.title.trim().length > 0 ? rec.title.trim() : id,
      ...(envId ? { environmentId: envId } : {}),
      ...(envName ? { environmentName: envName } : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    });
  }
  return threads;
}

interface NodeDescriptor {
  node: ResolvedT3Node;
  resolvedId: string;
  resolvedName: string;
  kind?: string;
  status: "online" | "unreachable";
  isNativeT3: boolean;
  legacyEnvs?: VoiceT3Environment[];
  error?: string;
}

async function probeNode(node: ResolvedT3Node, fetchImpl: typeof fetch): Promise<NodeDescriptor> {
  // 1. Try real T3 Code environment descriptor endpoint (/.well-known/t3/environment)
  try {
    const descRes = await fetchImpl(`${node.apiUrl}/.well-known/t3/environment`, {
      headers: t3Headers(node),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "error",
    });
    if (descRes.ok && isJsonResponse(descRes)) {
      const data = (await descRes.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (data && (typeof data.environmentId === "string" || typeof data.label === "string")) {
        const resolvedId =
          typeof data.environmentId === "string" && data.environmentId.trim().length > 0
            ? data.environmentId.trim()
            : node.id;
        const resolvedName =
          typeof data.label === "string" && data.label.trim().length > 0 ? data.label.trim() : node.name;
        const kind = typeof data.platform === "string" ? data.platform : "t3";
        return {
          node,
          resolvedId,
          resolvedName,
          kind,
          status: "online",
          isNativeT3: true,
        };
      }
    }
  } catch {
    // Fall through to legacy check or mark unreachable below.
  }

  // 2. Fallback: legacy/custom T3 REST proxy (/api/environments)
  try {
    const legacyRes = await fetchImpl(`${node.apiUrl}/api/environments`, {
      headers: t3Headers(node),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: "error",
    });
    if (legacyRes.ok && isJsonResponse(legacyRes)) {
      const data = await legacyRes.json().catch(() => undefined);
      const envs = normaliseLegacyEnvironments(data, node.webUrl);
      const first = envs[0];
      return {
        node,
        resolvedId: first?.id ?? node.id,
        resolvedName: first?.name ?? node.name,
        kind: first?.kind,
        status: "online",
        isNativeT3: false,
        legacyEnvs: envs,
      };
    }
    if (!legacyRes.ok) {
      return {
        node,
        resolvedId: node.id,
        resolvedName: node.name,
        status: "unreachable",
        isNativeT3: false,
        error: `T3 API answered ${legacyRes.status}`,
      };
    }
    return {
      node,
      resolvedId: node.id,
      resolvedName: node.name,
      status: "unreachable",
      isNativeT3: false,
      error: "T3 API returned non-JSON response",
    };
  } catch {
    return {
      node,
      resolvedId: node.id,
      resolvedName: node.name,
      status: "unreachable",
      isNativeT3: false,
      error: "T3 Code API is unreachable",
    };
  }
}

function toWebSocketUrl(httpBaseUrl: string): string {
  const clean = trimTrailingSlash(httpBaseUrl);
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}`;
  return clean;
}

function redactRpcErrorText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(
      /(["']?)\b(wsTicket|token|api[_-]?key|secret|password)\1\s*([=:])\s*(?:"[^"]*"|'[^']*'|["']?[^\s&"',;)}\]]+)/gi,
      "$1$2$1$3[redacted]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\b(?:sk|xai|ghp|gho|glpat|AIza)[A-Za-z0-9._-]{10,}\b/g, "[redacted]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
}

function extractErrorDetailFromUnknown(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value !== "object") return undefined;

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractErrorDetailFromUnknown(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  const rec = value as Record<string, unknown>;

  // Effect-TS v4 Cause: { failures: [...] }
  if (Array.isArray(rec.failures)) {
    for (const item of rec.failures) {
      const found = extractErrorDetailFromUnknown(item, depth + 1);
      if (found) return found;
    }
  }

  // Effect-TS v3 / v4 Cause & RpcError wrappers
  for (const key of ["error", "failure", "defect", "cause", "left", "right"]) {
    if (rec[key] !== undefined) {
      const found = extractErrorDetailFromUnknown(rec[key], depth + 1);
      if (found) return found;
    }
  }

  // Direct message / detail / reason fields
  for (const key of ["message", "detail", "reason"]) {
    if (typeof rec[key] === "string" && rec[key].trim().length > 0) {
      return rec[key].trim();
    }
  }

  // Schema ParseError issues
  if (Array.isArray(rec.issues)) {
    const found = extractErrorDetailFromUnknown(rec.issues, depth + 1);
    if (found) return found;
  }

  // Fallback to _tag / name when it carries a meaningful error type (skip generic cause tags)
  const tag = typeof rec._tag === "string" ? rec._tag.trim() : typeof rec.name === "string" ? rec.name.trim() : "";
  if (
    tag &&
    !["Exit", "Failure", "Fail", "Die", "Sequential", "Parallel", "Empty", "Cause", "Defect"].includes(tag)
  ) {
    return tag;
  }

  return undefined;
}

export function extractT3RpcErrorMessage(frame: Record<string, unknown>, tag: string): string {
  const rawDetail =
    frame._tag === "Defect"
      ? extractErrorDetailFromUnknown(frame.defect ?? frame.error ?? frame.message)
      : extractErrorDetailFromUnknown((frame.exit as Record<string, unknown> | undefined)?.cause ?? frame.exit);
  if (!rawDetail) {
    return frame._tag === "Defect" ? `T3 RPC ${tag} returned a server defect` : `T3 RPC ${tag} failed`;
  }
  const clean = redactRpcErrorText(rawDetail);
  if (!clean) {
    return `T3 RPC ${tag} failed`;
  }
  const prefixed = clean.startsWith(`T3 RPC ${tag}`) ? clean : `T3 RPC ${tag} failed: ${clean}`;
  return prefixed.length > 240 ? `${prefixed.slice(0, 237)}...` : prefixed;
}

export async function defaultT3WsRpcCall(
  node: ResolvedT3Node,
  tag: string,
  payload: unknown,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  if (typeof WebSocket === "undefined") {
    throw new HttpError(502, "WebSocket client is unavailable for T3 RPC");
  }

  // Mint short-lived RPC WebSocket ticket
  let ticket: string | undefined;
  for (const ticketPath of ["/api/auth/websocket-ticket/rpc", "/api/auth/websocket-ticket"]) {
    try {
      const res = await fetchImpl(`${node.apiUrl}${ticketPath}`, {
        method: "POST",
        headers: t3Headers(node, { json: true }),
        body: "{}",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        redirect: "error",
      });
      if (res.ok && isJsonResponse(res)) {
        const body = (await res.json().catch(() => undefined)) as { ticket?: unknown } | undefined;
        if (typeof body?.ticket === "string" && body.ticket.trim().length > 0) {
          ticket = body.ticket.trim();
          break;
        }
      }
    } catch {
      // Try next path or fail below.
    }
  }
  if (!ticket) {
    throw new HttpError(502, "unable to obtain T3 WebSocket RPC ticket");
  }

  const wsUrl = `${toWebSocketUrl(node.apiUrl)}/ws?orchestrationProtocol=${T3_ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
  const requestId = "1";

  return await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new HttpError(502, `T3 WebSocket RPC timed out (${tag})`));
    }, DEFAULT_TIMEOUT_MS);

    const finish = (err: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(value);
    };

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          _tag: "Request",
          id: requestId,
          tag,
          payload,
          headers: [],
        }),
      );
    });

    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      const frames = Array.isArray(parsed) ? parsed : [parsed];
      for (const frame of frames) {
        if (!frame || typeof frame !== "object") continue;
        const rec = frame as Record<string, unknown>;
        if (rec._tag === "Exit" && String(rec.requestId ?? "") === requestId) {
          const exit = rec.exit as Record<string, unknown> | undefined;
          if (exit?._tag === "Success") {
            finish(null, exit.value);
            return;
          }
          finish(new HttpError(502, extractT3RpcErrorMessage(rec, tag)));
          return;
        }
        if (rec._tag === "Defect") {
          finish(new HttpError(502, extractT3RpcErrorMessage(rec, tag)));
          return;
        }
      }
    });

    ws.addEventListener("error", () => {
      finish(new HttpError(502, "T3 WebSocket RPC connection failed"));
    });

    ws.addEventListener("close", () => {
      if (!settled) {
        finish(new HttpError(502, "T3 WebSocket RPC closed before responding"));
      }
    });
  });
}

async function resolveTargetNodes(
  nodes: readonly ResolvedT3Node[],
  environmentId: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{ targets: NodeDescriptor[]; notFound?: string }> {
  if (!environmentId || environmentId === "all") {
    const probed = await Promise.all(nodes.map((node) => probeNode(node, fetchImpl)));
    return { targets: probed };
  }

  // Direct match on configured id or name avoids probing unrelated nodes when possible.
  const directMatch = nodes.find((n) => n.id === environmentId || n.name === environmentId);
  if (directMatch) {
    const desc = await probeNode(directMatch, fetchImpl);
    return { targets: [desc] };
  }

  // Probe all nodes to match by discovered environmentId or legacy environment list.
  const probed = await Promise.all(nodes.map((node) => probeNode(node, fetchImpl)));
  const matched = probed.filter(
    (d) =>
      d.resolvedId === environmentId ||
      d.resolvedName === environmentId ||
      d.node.id === environmentId ||
      d.node.name === environmentId ||
      (d.legacyEnvs?.some((env) => env.id === environmentId || env.name === environmentId) ?? false),
  );
  if (matched.length > 0) {
    return { targets: matched };
  }
  // If only one node exists (e.g. a legacy proxy serving multiple envs), forward to it.
  if (probed.length === 1) {
    return { targets: probed };
  }
  return { targets: [], notFound: `T3 environment "${environmentId}" not found` };
}

export async function listT3Environments(
  nodes: readonly ResolvedT3Node[],
  fetchImpl: typeof fetch,
): Promise<{
  environments: VoiceT3Environment[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}> {
  const probed = await Promise.all(nodes.map((node) => probeNode(node, fetchImpl)));
  const environments: VoiceT3Environment[] = [];
  const environmentErrors: VoiceT3EnvironmentError[] = [];
  const seenIds = new Set<string>();

  for (const desc of probed) {
    if (desc.legacyEnvs && desc.legacyEnvs.length > 0) {
      for (const env of desc.legacyEnvs) {
        if (seenIds.has(env.id)) continue;
        seenIds.add(env.id);
        environments.push(env);
      }
      continue;
    }

    if (desc.status === "unreachable") {
      environmentErrors.push({
        environmentId: desc.resolvedId,
        environmentName: desc.resolvedName,
        error: desc.error ?? "T3 Code API is unreachable",
      });
      if (nodes.length > 1 && !seenIds.has(desc.resolvedId)) {
        seenIds.add(desc.resolvedId);
        environments.push({
          id: desc.resolvedId,
          name: desc.resolvedName,
          status: "unreachable",
          ...(desc.node.webUrl ? { webUrl: desc.node.webUrl } : {}),
          error: desc.error ?? "T3 Code API is unreachable",
        });
      }
      continue;
    }

    if (!seenIds.has(desc.resolvedId)) {
      seenIds.add(desc.resolvedId);
      environments.push({
        id: desc.resolvedId,
        name: desc.resolvedName,
        ...(desc.kind ? { kind: desc.kind } : {}),
        status: desc.status,
        ...(desc.node.webUrl ? { webUrl: desc.node.webUrl } : {}),
      });
    }
  }

  const allFailed = environments.length === 0 && environmentErrors.length > 0;
  return {
    environments,
    ...(environmentErrors.length > 0 ? { environmentErrors } : {}),
    ...(allFailed ? { error: environmentErrors[0].error } : {}),
  };
}

export async function listT3Projects(
  nodes: readonly ResolvedT3Node[],
  opts: { environmentId?: string },
  fetchImpl: typeof fetch,
): Promise<{
  projects: VoiceT3Project[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}> {
  const { targets, notFound } = await resolveTargetNodes(nodes, opts.environmentId, fetchImpl);
  if (notFound) {
    return { projects: [], error: notFound };
  }

  const projects: VoiceT3Project[] = [];
  const environmentErrors: VoiceT3EnvironmentError[] = [];

  await Promise.all(
    targets.map(async (desc) => {
      const node = desc.node;
      const envContext = {
        id: desc.resolvedId,
        name: desc.resolvedName,
        webUrl: node.webUrl,
      };
      const params = new URLSearchParams();
      if (!desc.isNativeT3 && opts.environmentId && opts.environmentId !== "all") {
        params.set("environmentId", opts.environmentId);
      }
      const query = params.toString();

      try {
        const res = await fetchImpl(`${node.apiUrl}/api/projects${query ? `?${query}` : ""}`, {
          headers: t3Headers(node),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          redirect: "error",
        });
        if (res.ok && isJsonResponse(res)) {
          const data = await res.json().catch(() => []);
          projects.push(...normaliseProjectsList(data, envContext));
          return;
        }
        // Fallback to /api/orchestration/shell if /api/projects is unavailable
        const shellRes = await fetchImpl(`${node.apiUrl}/api/orchestration/shell`, {
          headers: t3Headers(node, { orchestration: true }),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          redirect: "error",
        });
        if (shellRes.ok && isJsonResponse(shellRes)) {
          const shellData = await shellRes.json().catch(() => ({}));
          projects.push(...normaliseProjectsList(shellData, envContext));
          return;
        }
        environmentErrors.push({
          environmentId: desc.resolvedId,
          environmentName: desc.resolvedName,
          error: `T3 API answered ${res.status}`,
        });
      } catch {
        environmentErrors.push({
          environmentId: desc.resolvedId,
          environmentName: desc.resolvedName,
          error: "T3 Code API is unreachable",
        });
      }
    }),
  );

  const allFailed = projects.length === 0 && environmentErrors.length > 0 && targets.length === environmentErrors.length;
  return {
    projects,
    ...(environmentErrors.length > 0 ? { environmentErrors } : {}),
    ...(allFailed ? { error: environmentErrors[0].error } : {}),
  };
}

export async function listT3Threads(
  nodes: readonly ResolvedT3Node[],
  opts: { environmentId?: string; projectId?: string; q?: string; limit: number },
  fetchImpl: typeof fetch,
): Promise<{
  threads: VoiceT3ThreadSummary[];
  environmentErrors?: VoiceT3EnvironmentError[];
  error?: string;
}> {
  const { targets, notFound } = await resolveTargetNodes(nodes, opts.environmentId, fetchImpl);
  if (notFound) {
    return { threads: [], error: notFound };
  }

  const allThreads: VoiceT3ThreadSummary[] = [];
  const environmentErrors: VoiceT3EnvironmentError[] = [];

  await Promise.all(
    targets.map(async (desc) => {
      const node = desc.node;
      const envContext = {
        id: desc.resolvedId,
        name: desc.resolvedName,
        webUrl: node.webUrl,
      };

      // 1. Try real T3 Code orchestration shell endpoint first
      try {
        const shellRes = await fetchImpl(`${node.apiUrl}/api/orchestration/shell`, {
          headers: t3Headers(node, { orchestration: true }),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          redirect: "error",
        });
        if (shellRes.ok && isJsonResponse(shellRes)) {
          const shellData = (await shellRes.json().catch(() => ({}))) as Record<string, unknown>;
          const projectNames = new Map<string, string>();
          if (Array.isArray(shellData.projects)) {
            for (const p of shellData.projects) {
              if (!p || typeof p !== "object") continue;
              const pr = p as Record<string, unknown>;
              const pid = typeof pr.id === "string" ? pr.id : "";
              const pname =
                typeof pr.title === "string" && pr.title.trim()
                  ? pr.title.trim()
                  : typeof pr.name === "string" && pr.name.trim()
                    ? pr.name.trim()
                    : "";
              if (pid && pname) projectNames.set(pid, pname);
            }
          }
          let items = normaliseThreadsList(shellData, envContext, projectNames);
          if (opts.projectId) {
            items = items.filter((th) => th.projectId === opts.projectId);
          }
          if (opts.q) {
            const needle = opts.q.toLowerCase();
            items = items.filter(
              (th) =>
                th.title.toLowerCase().includes(needle) ||
                th.id.toLowerCase().includes(needle) ||
                (th.projectName?.toLowerCase().includes(needle) ?? false) ||
                (th.environmentName?.toLowerCase().includes(needle) ?? false),
            );
          }
          allThreads.push(...items);
          return;
        }
      } catch {
        // Fall through to legacy endpoint check.
      }

      // 2. Fallback: legacy/custom T3 REST proxy (/api/threads)
      const params = new URLSearchParams({ limit: String(opts.limit) });
      if (opts.environmentId && opts.environmentId !== "all") params.set("environmentId", opts.environmentId);
      if (opts.projectId) params.set("projectId", opts.projectId);
      if (opts.q) params.set("q", opts.q);

      try {
        const res = await fetchImpl(`${node.apiUrl}/api/threads?${params.toString()}`, {
          headers: t3Headers(node),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          redirect: "error",
        });
        if (res.ok && isJsonResponse(res)) {
          const data = await res.json().catch(() => []);
          allThreads.push(...normaliseThreadsList(data, envContext));
          return;
        }
        environmentErrors.push({
          environmentId: desc.resolvedId,
          environmentName: desc.resolvedName,
          error: res.ok ? "T3 API returned non-JSON response" : `T3 API answered ${res.status}`,
        });
      } catch {
        environmentErrors.push({
          environmentId: desc.resolvedId,
          environmentName: desc.resolvedName,
          error: "T3 Code API is unreachable",
        });
      }
    }),
  );

  // Sort newest first by updatedAt (threads without updatedAt stay at the end in stable order)
  allThreads.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
    if (Number.isFinite(tb)) return 1;
    if (Number.isFinite(ta)) return -1;
    return 0;
  });

  const sliced = allThreads.slice(0, opts.limit);
  const allFailed =
    sliced.length === 0 && environmentErrors.length > 0 && targets.length === environmentErrors.length;
  return {
    threads: sliced,
    ...(environmentErrors.length > 0 ? { environmentErrors } : {}),
    ...(allFailed ? { error: environmentErrors[0].error } : {}),
  };
}

function sliceMessages(messages: VoiceT3Message[], after: string | undefined, limit: number): VoiceT3Message[] {
  let list = messages;
  if (after) {
    const idx = list.findIndex((m) => m.id === after);
    if (idx >= 0) {
      list = list.slice(idx + 1);
    }
  }
  if (list.length > limit) {
    list = list.slice(list.length - limit);
  }
  return list;
}

async function fetchThreadFromNode(
  desc: NodeDescriptor,
  threadId: string,
  opts: { environmentId?: string; after?: string; limit: number },
  fetchImpl: typeof fetch,
): Promise<{ thread: VoiceT3ThreadDetail; messages: VoiceT3Message[]; cursor?: string } | "not_found"> {
  const node = desc.node;

  // 1. Try real T3 Code orchestration thread snapshot endpoint
  try {
    const res = await fetchImpl(`${node.apiUrl}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
      headers: t3Headers(node, { orchestration: true }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
    if (res.ok && isJsonResponse(res)) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const projection = (data.projection && typeof data.projection === "object" ? data.projection : undefined) as
        | Record<string, unknown>
        | undefined;
      if (projection) {
        const rawThread = (projection.thread && typeof projection.thread === "object"
          ? projection.thread
          : {}) as Record<string, unknown>;
        const allMessages = normaliseMessages(projection.messages);
        const messages = sliceMessages(allMessages, opts.after, opts.limit);
        const cursor = messages.length > 0 ? messages[messages.length - 1].id : opts.after;
        const envId = desc.resolvedId;
        const safeWebUrl = buildThreadWebUrl(node.webUrl, threadId, envId);
        const thread: VoiceT3ThreadDetail = {
          id: threadId,
          title:
            typeof rawThread.title === "string" && rawThread.title.trim().length > 0
              ? rawThread.title.trim()
              : threadId,
          environmentId: envId,
          environmentName: desc.resolvedName,
          ...(typeof rawThread.projectId === "string" ? { projectId: rawThread.projectId } : {}),
          ...(typeof rawThread.updatedAt === "string"
            ? { updatedAt: rawThread.updatedAt }
            : typeof projection.updatedAt === "string"
              ? { updatedAt: projection.updatedAt }
              : {}),
          ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
          messages,
          ...(cursor ? { cursor } : {}),
        };
        return { thread, messages, ...(cursor ? { cursor } : {}) };
      }
    }
    if (res.status === 404 && isJsonResponse(res)) {
      const errBody = (await res.json().catch(() => undefined)) as { reason?: unknown } | undefined;
      if (errBody?.reason === "thread_not_found") {
        return "not_found";
      }
    }
  } catch {
    // Fall through to legacy endpoint check.
  }

  // 2. Fallback: legacy/custom T3 REST proxy (/api/threads/:id)
  const params = new URLSearchParams({ limit: String(opts.limit) });
  if (opts.environmentId && opts.environmentId !== "all") params.set("environmentId", opts.environmentId);
  if (opts.after) params.set("after", opts.after);

  const response = await fetchImpl(`${node.apiUrl}/api/threads/${encodeURIComponent(threadId)}?${params.toString()}`, {
    headers: t3Headers(node),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    redirect: "error",
  });
  if (response.status === 404) {
    return "not_found";
  }
  if (!response.ok) {
    throw new HttpError(502, `T3 API answered ${response.status}`);
  }
  if (!isJsonResponse(response)) {
    throw new HttpError(502, "T3 API returned non-JSON response");
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const rawThread = (data.thread && typeof data.thread === "object" ? data.thread : data) as Record<string, unknown>;
  const messages = normaliseMessages(data.messages ?? rawThread.messages);
  const envId = typeof rawThread.environmentId === "string" ? rawThread.environmentId : opts.environmentId ?? desc.resolvedId;
  const cursor =
    typeof data.cursor === "string"
      ? data.cursor
      : messages.length > 0
        ? messages[messages.length - 1].id
        : undefined;
  const safeWebUrl = sanitizeBrowserWebUrl(rawThread.webUrl) ?? buildThreadWebUrl(node.webUrl, threadId, envId);
  const thread: VoiceT3ThreadDetail = {
    id: threadId,
    title: typeof rawThread.title === "string" && rawThread.title.trim().length > 0 ? rawThread.title.trim() : threadId,
    ...(envId ? { environmentId: envId } : {}),
    environmentName: desc.resolvedName,
    ...(typeof rawThread.projectId === "string" ? { projectId: rawThread.projectId } : {}),
    ...(typeof rawThread.projectName === "string" ? { projectName: rawThread.projectName } : {}),
    ...(typeof rawThread.updatedAt === "string" ? { updatedAt: rawThread.updatedAt } : {}),
    ...(typeof rawThread.status === "string" ? { status: rawThread.status } : {}),
    ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    messages,
    ...(cursor ? { cursor } : {}),
  };
  return { thread, messages, ...(cursor ? { cursor } : {}) };
}

export async function getT3ThreadDetail(
  nodes: readonly ResolvedT3Node[],
  threadId: string,
  opts: { environmentId?: string; after?: string; limit: number },
  fetchImpl: typeof fetch,
): Promise<{ thread: VoiceT3ThreadDetail; messages: VoiceT3Message[]; cursor?: string }> {
  const { targets, notFound } = await resolveTargetNodes(nodes, opts.environmentId, fetchImpl);
  if (notFound) {
    throw new HttpError(404, notFound);
  }

  let sawNotFound = false;
  let lastError: HttpError | undefined;

  for (const desc of targets) {
    try {
      const result = await fetchThreadFromNode(desc, threadId, opts, fetchImpl);
      if (result === "not_found") {
        sawNotFound = true;
        continue;
      }
      return result;
    } catch (err) {
      lastError = err instanceof HttpError ? err : new HttpError(502, "T3 Code API is unreachable");
    }
  }

  if (sawNotFound && !lastError) {
    throw new HttpError(404, "thread not found");
  }
  throw lastError ?? new HttpError(404, "thread not found");
}

function extractModelSelection(raw: unknown): VoiceT3ModelSelection | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const instanceId =
    typeof rec.instanceId === "string" && rec.instanceId.trim().length > 0
      ? rec.instanceId.trim()
      : typeof rec.provider === "string" && rec.provider.trim().length > 0
        ? rec.provider.trim()
        : "";
  const model = typeof rec.model === "string" && rec.model.trim().length > 0 ? rec.model.trim() : "";
  if (!instanceId || !model) return undefined;
  const options =
    rec.options && typeof rec.options === "object" && !Array.isArray(rec.options)
      ? (rec.options as Record<string, unknown>)
      : undefined;
  return {
    instanceId,
    model,
    ...(options ? { options } : {}),
  };
}

interface ResolvedProjectCandidate {
  project: VoiceT3Project;
  target: NodeDescriptor;
  defaultModelSelection?: VoiceT3ModelSelection;
  nodeFallbackModelSelection?: VoiceT3ModelSelection;
}

async function fetchNodeProjectsAndModels(
  desc: NodeDescriptor,
  opts: { environmentId?: string },
  fetchImpl: typeof fetch,
): Promise<{
  target: NodeDescriptor;
  candidates: ResolvedProjectCandidate[];
  nodeFallbackModelSelection?: VoiceT3ModelSelection;
  failed: boolean;
}> {
  const node = desc.node;
  const envContext = {
    id: desc.resolvedId,
    name: desc.resolvedName,
    webUrl: node.webUrl,
  };

  // For native T3 nodes, /api/orchestration/shell gives projects, defaultModelSelection, and recent threads in one call.
  if (desc.isNativeT3) {
    try {
      const shellRes = await fetchImpl(`${node.apiUrl}/api/orchestration/shell`, {
        headers: t3Headers(node, { orchestration: true }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (shellRes.ok && isJsonResponse(shellRes)) {
        const shellData = (await shellRes.json().catch(() => ({}))) as Record<string, unknown>;
        const rawProjects = Array.isArray(shellData.projects) ? shellData.projects : [];
        const rawThreads = Array.isArray(shellData.threads) ? shellData.threads : [];

        // Map projectId -> defaultModelSelection
        const projectModelMap = new Map<string, VoiceT3ModelSelection>();
        for (const p of rawProjects) {
          if (!p || typeof p !== "object") continue;
          const pr = p as Record<string, unknown>;
          const pid = typeof pr.id === "string" ? pr.id : typeof pr.projectId === "string" ? pr.projectId : "";
          const ms = extractModelSelection(pr.defaultModelSelection);
          if (pid && ms) projectModelMap.set(pid, ms);
        }

        // Capture most recent thread's modelSelection per project and overall for this node
        const threadModelByProject = new Map<string, { ts: number; ms: VoiceT3ModelSelection }>();
        let nodeFallback: { ts: number; ms: VoiceT3ModelSelection } | undefined;
        for (const t of rawThreads) {
          if (!t || typeof t !== "object") continue;
          const tr = t as Record<string, unknown>;
          const ms = extractModelSelection(tr.modelSelection);
          if (!ms) continue;
          const tsRaw = pickThreadTimestamp(tr);
          const ts = tsRaw ? Date.parse(tsRaw) : 0;
          const safeTs = Number.isFinite(ts) ? ts : 0;
          if (!nodeFallback || safeTs >= nodeFallback.ts) {
            nodeFallback = { ts: safeTs, ms };
          }
          const pid = typeof tr.projectId === "string" ? tr.projectId : "";
          if (pid) {
            const prev = threadModelByProject.get(pid);
            if (!prev || safeTs >= prev.ts) {
              threadModelByProject.set(pid, { ts: safeTs, ms });
            }
          }
        }

        const normalised = normaliseProjectsList(shellData, envContext);
        return {
          target: desc,
          failed: false,
          ...(nodeFallback?.ms ? { nodeFallbackModelSelection: nodeFallback.ms } : {}),
          candidates: normalised.map((project) => ({
            project,
            target: desc,
            defaultModelSelection: projectModelMap.get(project.id) ?? threadModelByProject.get(project.id)?.ms,
            nodeFallbackModelSelection: nodeFallback?.ms,
          })),
        };
      }
    } catch {
      // Fall through to /api/projects fallback below.
    }
  }

  const params = new URLSearchParams();
  if (!desc.isNativeT3 && opts.environmentId && opts.environmentId !== "all") {
    params.set("environmentId", opts.environmentId);
  }
  const query = params.toString();
  try {
    const res = await fetchImpl(`${node.apiUrl}/api/projects${query ? `?${query}` : ""}`, {
      headers: t3Headers(node),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
    if (res.ok && isJsonResponse(res)) {
      const data = await res.json().catch(() => []);
      const normalised = normaliseProjectsList(data, envContext);
      return {
        target: desc,
        failed: false,
        candidates: normalised.map((project) => ({ project, target: desc })),
      };
    }
    return { target: desc, failed: true, candidates: [] };
  } catch {
    return { target: desc, failed: true, candidates: [] };
  }
}

function formatProjectListForError(candidates: readonly ResolvedProjectCandidate[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = `${c.project.id}::${c.target.resolvedId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = c.project.environmentName
      ? `${c.project.name} (${c.project.id}, ${c.project.environmentName})`
      : `${c.project.name} (${c.project.id})`;
    unique.push(label);
    if (unique.length >= 12) break;
  }
  return unique.join(", ");
}

function pathBasename(pathStr: string | undefined): string {
  if (!pathStr) return "";
  const trimmed = pathStr.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function repoShortName(repo: string | undefined): string {
  if (!repo) return "";
  const trimmed = repo.trim().replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function normaliseProjectLookupKey(value: string | undefined): string {
  if (!value) return "";
  return value
    .trim()
    .toLowerCase()
    .split("/")
    .map((segment) => segment.replace(/[\s_-]+/g, ""))
    .join("/");
}

function matchProjectCandidate(
  query: string,
  candidates: readonly ResolvedProjectCandidate[],
): { match?: ResolvedProjectCandidate; error?: string } {
  const raw = query.trim();
  const lower = raw.toLowerCase();
  const fuzzy = normaliseProjectLookupKey(raw);

  const tiers: Array<(c: ResolvedProjectCandidate) => boolean> = [
    (c) => c.project.id === raw,
    (c) => c.project.id.toLowerCase() === lower,
    (c) => (c.project.repo?.toLowerCase() ?? "") === lower,
    (c) => c.project.name.toLowerCase() === lower,
    (c) => pathBasename(c.project.path).toLowerCase() === lower || (c.project.path?.toLowerCase() ?? "") === lower,
    (c) => repoShortName(c.project.repo).toLowerCase() === lower,
    ...(fuzzy
      ? [
          (c: ResolvedProjectCandidate) => normaliseProjectLookupKey(c.project.id) === fuzzy,
          (c: ResolvedProjectCandidate) => normaliseProjectLookupKey(c.project.repo) === fuzzy,
          (c: ResolvedProjectCandidate) => normaliseProjectLookupKey(c.project.name) === fuzzy,
          (c: ResolvedProjectCandidate) => normaliseProjectLookupKey(pathBasename(c.project.path)) === fuzzy,
          (c: ResolvedProjectCandidate) => normaliseProjectLookupKey(repoShortName(c.project.repo)) === fuzzy,
        ]
      : []),
  ];

  for (const predicate of tiers) {
    const matches = candidates.filter(predicate);
    if (matches.length === 1) {
      return { match: matches[0] };
    }
    if (matches.length > 1) {
      return {
        error: `T3 project "${raw}" matched multiple projects (${formatProjectListForError(matches)}). Specify environmentId or the exact projectId.`,
      };
    }
  }

  if (candidates.length === 0) {
    return {
      error: `T3 project "${raw}" not found. No projects are registered in T3 Code.`,
    };
  }
  return {
    error: `T3 project "${raw}" not found. Available projects: ${formatProjectListForError(candidates)}.`,
  };
}

async function resolveModelSelectionForNativeNode(
  candidate: {
    target: NodeDescriptor;
    project?: { id: string; name: string };
    defaultModelSelection?: VoiceT3ModelSelection;
    nodeFallbackModelSelection?: VoiceT3ModelSelection;
  },
  explicit: VoiceT3ModelSelection | undefined,
  fetchImpl: typeof fetch,
  wsRpcCall: T3WsRpcCaller,
): Promise<VoiceT3ModelSelection> {
  if (explicit) return explicit;
  if (candidate.defaultModelSelection) return candidate.defaultModelSelection;
  if (candidate.nodeFallbackModelSelection) return candidate.nodeFallbackModelSelection;

  // Fallback: query server.getConfig for an enabled provider and default model
  try {
    const config = (await wsRpcCall(candidate.target.node, "server.getConfig", {}, fetchImpl)) as
      | Record<string, unknown>
      | undefined;
    if (config && typeof config === "object") {
      const settings = config.settings as Record<string, unknown> | undefined;
      const fromSettings = extractModelSelection(settings?.defaultModelSelection);
      if (fromSettings) return fromSettings;

      const providers = Array.isArray(config.providers) ? config.providers : [];
      const ranked = [...providers]
        .filter(
          (p): p is Record<string, unknown> =>
            Boolean(p && typeof p === "object") && (p as Record<string, unknown>).enabled !== false,
        )
        .sort((a, b) => {
          const score = (p: Record<string, unknown>) =>
            (p.enabled === true ? 4 : 0) + (p.installed === true ? 2 : 0) + (p.status === "ready" ? 1 : 0);
          return score(b) - score(a);
        });
      for (const p of ranked) {
        const instanceId = typeof p.instanceId === "string" ? p.instanceId.trim() : "";
        const models = Array.isArray(p.models) ? p.models : [];
        if (!instanceId || models.length === 0) continue;
        const validModels = models.filter(
          (m): m is Record<string, unknown> =>
            Boolean(m && typeof m === "object" && typeof (m as Record<string, unknown>).slug === "string"),
        );
        if (validModels.length === 0) continue;
        const preferred = validModels.find((m) => m.isDefault === true) ?? validModels[0];
        const slug = String(preferred.slug).trim();
        if (slug) {
          return { instanceId, model: slug };
        }
      }
    }
  } catch {
    // Fall through to descriptive error below.
  }

  throw new HttpError(
    400,
    candidate.project?.name
      ? `T3 environment "${candidate.target.resolvedName}" has no default model configured for project "${candidate.project.name}"`
      : `T3 environment "${candidate.target.resolvedName}" has no default model configured`,
  );
}

export async function sendT3ThreadMessage(
  nodes: readonly ResolvedT3Node[],
  threadId: string,
  opts: { text: string; environmentId?: string; agentName?: string },
  fetchImpl: typeof fetch,
  wsRpcCall: T3WsRpcCaller = defaultT3WsRpcCall,
): Promise<{ ok: true; messageId?: string; sentAt: string }> {
  const { targets, notFound } = await resolveTargetNodes(nodes, opts.environmentId, fetchImpl);
  if (notFound) {
    throw new HttpError(404, notFound);
  }
  let target = targets[0];
  if (!target) {
    throw new HttpError(503, "T3 Code API is not configured");
  }
  if (targets.length > 1) {
    let foundTarget: NodeDescriptor | undefined;
    let notFoundCount = 0;
    for (const candidate of targets) {
      try {
        const probe = await fetchThreadFromNode(candidate, threadId, { limit: 1 }, fetchImpl);
        if (probe !== "not_found") {
          foundTarget = candidate;
          break;
        }
        notFoundCount += 1;
      } catch {
        // Try next node.
      }
    }
    if (foundTarget) {
      target = foundTarget;
    } else if (notFoundCount === targets.length) {
      throw new HttpError(404, "thread not found");
    }
  }

  // If this is a legacy/custom REST adapter (not native T3 Code), try POST /api/threads/:id/send first.
  if (!target.isNativeT3) {
    try {
      const response = await fetchImpl(`${target.node.apiUrl}/api/threads/${encodeURIComponent(threadId)}/send`, {
        method: "POST",
        headers: t3Headers(target.node, { json: true }),
        body: JSON.stringify({
          text: opts.text,
          ...(opts.environmentId && opts.environmentId !== "all" ? { environmentId: opts.environmentId } : {}),
          ...(opts.agentName ? { source: `ais-voice:${opts.agentName}` } : { source: "ais-voice" }),
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (response.ok && isJsonResponse(response)) {
        const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        return {
          ok: true,
          ...(typeof result.messageId === "string" ? { messageId: result.messageId } : {}),
          sentAt: new Date().toISOString(),
        };
      }
      if (!response.ok && isJsonResponse(response)) {
        const status = [400, 403, 404, 409].includes(response.status) ? response.status : 502;
        const errBody = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
        throw new HttpError(
          status,
          typeof errBody?.error === "string" ? errBody.error.slice(0, 240) : `T3 API answered ${response.status}`,
        );
      }
      if (!response.ok) {
        throw new HttpError(502, `T3 API answered ${response.status}`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "T3 Code API is unreachable");
    }
  }

  // Native T3 Code server: dispatch message via WebSocket RPC (orchestration.dispatchCommand)
  const messageId = crypto.randomUUID();
  const commandId = crypto.randomUUID();
  await wsRpcCall(
    target.node,
    "orchestration.dispatchCommand",
    {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId,
      threadId,
      messageId,
      text: opts.text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    },
    fetchImpl,
  );
  return {
    ok: true,
    messageId,
    sentAt: new Date().toISOString(),
  };
}

export async function createT3Thread(
  nodes: readonly ResolvedT3Node[],
  opts: {
    projectId?: string;
    title: string;
    prompt?: string;
    environmentId?: string;
    agentName?: string;
    modelSelection?: VoiceT3ModelSelection;
  },
  fetchImpl: typeof fetch,
  wsRpcCall: T3WsRpcCaller = defaultT3WsRpcCall,
): Promise<{ ok: true; thread: VoiceT3ThreadSummary; createdAt: string }> {
  const { targets, notFound } = await resolveTargetNodes(nodes, opts.environmentId, fetchImpl);
  if (notFound) {
    throw new HttpError(404, notFound);
  }
  if (targets.length === 0) {
    throw new HttpError(503, "T3 Code API is not configured");
  }

  const projectResults = await Promise.all(
    targets.map((desc) => fetchNodeProjectsAndModels(desc, { environmentId: opts.environmentId }, fetchImpl)),
  );
  const allCandidates = projectResults.flatMap((r) => r.candidates);
  const allProjectFetchesFailed = projectResults.length > 0 && projectResults.every((r) => r.failed);

  const requestedProjectId = opts.projectId?.trim() ?? "";
  let target = targets.find((desc) => desc.status === "online") ?? targets[0];
  let resolvedProjectId: string | undefined = requestedProjectId || undefined;
  let resolvedProjectName: string | undefined;
  let matchedCandidate: ResolvedProjectCandidate | undefined;

  if (requestedProjectId && !allProjectFetchesFailed) {
    const matched = matchProjectCandidate(requestedProjectId, allCandidates);
    if (!matched.match) {
      throw new HttpError(400, matched.error ?? `T3 project "${requestedProjectId}" not found`);
    }
    matchedCandidate = matched.match;
    target = matched.match.target;
    resolvedProjectId = matched.match.project.id;
    resolvedProjectName = matched.match.project.name;
  }

  const targetProjectResult = projectResults.find((r) => r.target === target);

  if (!target.isNativeT3) {
    try {
      const response = await fetchImpl(`${target.node.apiUrl}/api/threads`, {
        method: "POST",
        headers: t3Headers(target.node, { json: true }),
        body: JSON.stringify({
          ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
          title: opts.title,
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
          ...(opts.environmentId && opts.environmentId !== "all" ? { environmentId: opts.environmentId } : {}),
          source: opts.agentName ? `ais-voice:${opts.agentName}` : "ais-voice",
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        const status = [400, 403, 404, 409].includes(response.status) ? response.status : 502;
        const errBody = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
        throw new HttpError(
          status,
          typeof errBody?.error === "string" ? errBody.error.slice(0, 240) : `T3 API answered ${response.status}`,
        );
      }
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const rawThread = (data.thread && typeof data.thread === "object" ? data.thread : data) as Record<string, unknown>;
      const createdId =
        typeof rawThread.id === "string"
          ? rawThread.id
          : typeof rawThread.threadId === "string"
            ? rawThread.threadId
            : "";
      if (!createdId) {
        throw new HttpError(502, "T3 API returned no thread id");
      }
      const envId = typeof rawThread.environmentId === "string" ? rawThread.environmentId : opts.environmentId ?? target.resolvedId;
      const safeWebUrl = sanitizeBrowserWebUrl(rawThread.webUrl) ?? buildThreadWebUrl(target.node.webUrl, createdId, envId);
      const finalProjectId =
        typeof rawThread.projectId === "string" && rawThread.projectId.trim().length > 0
          ? rawThread.projectId
          : resolvedProjectId;
      const thread: VoiceT3ThreadSummary = {
        id: createdId,
        title: typeof rawThread.title === "string" && rawThread.title.trim().length > 0 ? rawThread.title.trim() : opts.title,
        ...(envId ? { environmentId: envId } : {}),
        environmentName: target.resolvedName,
        ...(finalProjectId ? { projectId: finalProjectId } : {}),
        ...(typeof rawThread.projectName === "string"
          ? { projectName: rawThread.projectName }
          : resolvedProjectName
            ? { projectName: resolvedProjectName }
            : {}),
        ...(typeof rawThread.updatedAt === "string" ? { updatedAt: rawThread.updatedAt } : {}),
        ...(typeof rawThread.status === "string" ? { status: rawThread.status } : {}),
        ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
      };
      return {
        ok: true,
        thread,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "T3 Code API is unreachable");
    }
  }

  // Native T3 Code server: launchThread via WebSocket RPC
  const modelSelection = await resolveModelSelectionForNativeNode(
    matchedCandidate ?? {
      ...(resolvedProjectId
        ? { project: { id: resolvedProjectId, name: resolvedProjectName ?? resolvedProjectId } }
        : {}),
      target,
      nodeFallbackModelSelection: targetProjectResult?.nodeFallbackModelSelection,
    },
    opts.modelSelection,
    fetchImpl,
    wsRpcCall,
  );

  const buildLaunchPayload = (projectId?: string) => ({
    commandId: crypto.randomUUID(),
    creationSource: "web",
    ...(projectId ? { projectId } : {}),
    title: opts.title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    ...(projectId ? { workspaceStrategy: { type: "root" } } : {}),
    ...(opts.prompt
      ? {
          initialMessage: {
            messageId: crypto.randomUUID(),
            text: opts.prompt,
            attachments: [],
          },
        }
      : {}),
  });

  let result: Record<string, unknown> | undefined;
  try {
    result = (await wsRpcCall(
      target.node,
      "orchestration.launchThread",
      buildLaunchPayload(resolvedProjectId),
      fetchImpl,
    )) as Record<string, unknown> | undefined;
  } catch (err) {
    // If T3 requires a projectId when launching without a project, fall back to a dedicated Scratch project if present on the node.
    const msg = err instanceof Error ? err.message : "";
    const scratchCandidate =
      !resolvedProjectId && /projectId/i.test(msg)
        ? targetProjectResult?.candidates.find(
            (c) =>
              normaliseProjectLookupKey(c.project.name) === "scratch" ||
              normaliseProjectLookupKey(c.project.id) === "scratch",
          )
        : undefined;
    if (!scratchCandidate) {
      throw err;
    }
    resolvedProjectId = scratchCandidate.project.id;
    resolvedProjectName = scratchCandidate.project.name;
    result = (await wsRpcCall(
      target.node,
      "orchestration.launchThread",
      buildLaunchPayload(resolvedProjectId),
      fetchImpl,
    )) as Record<string, unknown> | undefined;
  }

  const createdId = typeof result?.threadId === "string" ? result.threadId : "";
  if (!createdId) {
    throw new HttpError(502, "T3 API returned no thread id");
  }
  const safeWebUrl = buildThreadWebUrl(target.node.webUrl, createdId, target.resolvedId);
  return {
    ok: true,
    thread: {
      id: createdId,
      title: opts.title,
      environmentId: target.resolvedId,
      environmentName: target.resolvedName,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    },
    createdAt: new Date().toISOString(),
  };
}
