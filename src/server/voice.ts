import type { Hono } from "hono";
import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";
import { HttpError } from "./types.ts";

export type VoiceProviderId = "grok" | "gemini" | "codex";
export type VoiceTransport = "websocket" | "webrtc";

export interface VoiceProviderSpec {
  id: VoiceProviderId;
  label: string;
  transport: VoiceTransport;
  defaultModel: string;
  models: readonly string[];
  defaultVoice: string;
  voices: readonly string[];
  pathSuffix: string;
  voicesPathSuffix?: string;
}

export interface VoiceAppSummary {
  name: string;
  provider: VoiceProviderId;
  target: { kind: "pin"; identity: string } | { kind: "pool" };
  state: "active" | "revoked";
}

export interface VoiceT3Status {
  configured: boolean;
  webUrl?: string;
  note?: string;
}

export interface VoiceConfigDto {
  providers: readonly VoiceProviderSpec[];
  gatewayConfigured: boolean;
  gatewayProxyUrl: string | null;
  apps: VoiceAppSummary[];
  t3: VoiceT3Status;
}

export interface VoiceT3Environment {
  id: string;
  name: string;
  kind?: string;
  status?: string;
  webUrl?: string;
}

export interface VoiceT3Project {
  id: string;
  name: string;
  environmentId?: string;
  path?: string;
  repo?: string;
  webUrl?: string;
}

export interface VoiceT3ThreadSummary {
  id: string;
  title: string;
  environmentId?: string;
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

export interface VoiceSessionInfo {
  provider: VoiceProviderId;
  transport: VoiceTransport;
  model: string;
  voice: string;
  app: string;
  url: string;
  voicesUrl?: string;
  token?: string;
  expiresAt?: string;
}

export interface VoiceT3Config {
  apiUrl: string;
  token?: string;
  webUrl?: string;
}

export interface VoiceRoutesDeps {
  adminConfig?: typeof gatewayAdminConfig;
  proxyUrl?: () => Promise<string | undefined>;
  publicGatewayUrl?: () => Promise<string | undefined>;
  t3Config?: () => Promise<VoiceT3Config | undefined>;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  secretsPath?: string;
}

export const VOICE_PROVIDERS: readonly VoiceProviderSpec[] = [
  {
    id: "grok",
    label: "Grok Realtime",
    transport: "websocket",
    defaultModel: "grok-voice-realtime",
    models: ["grok-voice-realtime"],
    defaultVoice: "Eve",
    voices: ["Eve", "Ara", "Rex", "Sal", "Leo"],
    pathSuffix: "/xai/v1/realtime",
  },
  {
    id: "gemini",
    label: "Gemini Live",
    transport: "websocket",
    defaultModel: "models/gemini-4-hydrogen",
    models: [
      "models/gemini-4-hydrogen",
      "models/gemini-3.5-flash-lite",
      "models/gemini-omni-1.2-flash",
    ],
    defaultVoice: "Aoede",
    voices: ["Aoede", "Puck", "Charon", "Kore", "Fenrir"],
    pathSuffix: "/v1beta/live",
  },
  {
    id: "codex",
    label: "ChatGPT / Codex Realtime",
    transport: "webrtc",
    defaultModel: "gpt-realtime-1.5",
    models: ["gpt-realtime-1.5"],
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
    pathSuffix: "/realtime/calls",
    voicesPathSuffix: "/settings/voices",
  },
] as const;

const VOICE_PROVIDER_MAP = new Map<VoiceProviderId, VoiceProviderSpec>(
  VOICE_PROVIDERS.map((p) => [p.id, p]),
);

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_T3_MESSAGE_CHARS = 16_000;
const MAX_T3_TITLE_CHARS = 240;
const MAX_IDENTIFIER_CHARS = 128;

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseHttpBaseUrl(raw: string | undefined): string | undefined {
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

function sanitizeHttpUrl(raw: unknown): string | undefined {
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

function validateSafeIdentifier(value: string, label: string, maxLen = MAX_IDENTIFIER_CHARS): string {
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
    throw new HttpError(400, `invalid ${label}`);
  }
  return trimmed;
}

function validateModelName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTIFIER_CHARS) {
    throw new HttpError(400, "invalid model");
  }
  if (trimmed.startsWith("models/")) {
    validateSafeIdentifier(trimmed.slice("models/".length), "model", MAX_IDENTIFIER_CHARS - "models/".length);
    return trimmed;
  }
  return validateSafeIdentifier(trimmed, "model", MAX_IDENTIFIER_CHARS);
}

function toWebSocketBase(httpUrl: string): string {
  const clean = trimTrailingSlash(httpUrl);
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}`;
  return clean;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  );
}

function isClusterInternalHost(hostname: string): boolean {
  const bare = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return bare.endsWith(".svc.cluster.local") || bare.endsWith(".cluster.local") || bare.endsWith(".local");
}

function isValidHostHeader(rawHost: string): boolean {
  if (!rawHost || /[@/\\?#\s\x00-\x1f\x7f]/.test(rawHost)) return false;
  const ipv6Match = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(rawHost);
  if (ipv6Match) {
    const portStr = ipv6Match[2];
    if (portStr !== undefined) {
      const port = Number(portStr);
      if (port < 1 || port > 65535) return false;
    }
    return true;
  }
  const hostMatch = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/.exec(rawHost);
  if (!hostMatch) return false;
  const host = hostMatch[1];
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  const portStr = hostMatch[2];
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (port < 1 || port > 65535) return false;
  }
  return true;
}

function resolveRequestOrigin(req: { url: string; header(name: string): string | undefined }): URL | undefined {
  let reqUrl: URL | undefined;
  try {
    reqUrl = new URL(req.url);
  } catch {
    reqUrl = undefined;
  }

  const forwardedProto = req.header("x-forwarded-proto")?.trim().toLowerCase();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? `${forwardedProto}:`
      : reqUrl && (reqUrl.protocol === "https:" || reqUrl.protocol === "http:")
        ? reqUrl.protocol
        : "http:";

  const hostHeader = req.header("host");
  const rawHost = hostHeader !== undefined ? hostHeader.trim() : reqUrl?.host;
  if (!rawHost || !isValidHostHeader(rawHost)) return undefined;

  try {
    const parsed = new URL(`${proto}//${rawHost}`);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function resolveBrowserGatewayBaseUrl(
  proxyUrl: string,
  publicGatewayUrl: string | undefined,
  req: { url: string; header(name: string): string | undefined },
): string {
  if (publicGatewayUrl) {
    const publicParsed = new URL(publicGatewayUrl);
    if (isClusterInternalHost(publicParsed.hostname)) {
      throw new HttpError(503, "gateway public URL cannot use a cluster-internal host");
    }
    return publicGatewayUrl;
  }

  const proxyParsed = new URL(proxyUrl);
  const proxyIsClusterInternal = isClusterInternalHost(proxyParsed.hostname);
  const requestOrigin = resolveRequestOrigin(req);

  if (!requestOrigin) {
    if (proxyIsClusterInternal) {
      throw new HttpError(503, "unable to resolve a browser-reachable gateway URL");
    }
    return proxyUrl;
  }

  if (isClusterInternalHost(requestOrigin.hostname)) {
    throw new HttpError(503, "unable to resolve a browser-reachable gateway URL");
  }

  const requestIsLoopback = isLoopbackHost(requestOrigin.hostname);

  if (requestIsLoopback && !proxyIsClusterInternal) {
    return proxyUrl;
  }

  if (proxyIsClusterInternal || proxyParsed.origin !== requestOrigin.origin) {
    return `${requestOrigin.origin}/gateway`;
  }

  return proxyUrl;
}

async function resolveProxyUrl(deps: VoiceRoutesDeps): Promise<string | undefined> {
  if (deps.proxyUrl) return parseHttpBaseUrl(await deps.proxyUrl());
  const env = deps.env ?? process.env;
  const fromSecrets = await readSecretsKey("AIS_GATEWAY_PROXY_URL", deps.secretsPath).catch(() => undefined);
  return parseHttpBaseUrl(fromSecrets ?? env.AIS_GATEWAY_PROXY_URL);
}

async function resolvePublicGatewayUrl(deps: VoiceRoutesDeps): Promise<string | undefined> {
  if (deps.publicGatewayUrl) return parseHttpBaseUrl(await deps.publicGatewayUrl());
  const env = deps.env ?? process.env;
  const fromEnv = parseHttpBaseUrl(env.AIS_GATEWAY_PUBLIC_URL);
  if (fromEnv) return fromEnv;
  const fromSecrets = await readSecretsKey("AIS_GATEWAY_PUBLIC_URL", deps.secretsPath).catch(() => undefined);
  return parseHttpBaseUrl(fromSecrets);
}

async function resolveT3Config(deps: VoiceRoutesDeps): Promise<VoiceT3Config | undefined> {
  if (deps.t3Config) {
    const cfg = await deps.t3Config();
    if (!cfg) return undefined;
    const apiUrl = parseHttpBaseUrl(cfg.apiUrl);
    if (!apiUrl) return undefined;
    return {
      apiUrl,
      token: cfg.token?.trim() || undefined,
      webUrl: parseHttpBaseUrl(cfg.webUrl),
    };
  }
  const env = deps.env ?? process.env;
  const apiUrl = parseHttpBaseUrl(env.AIS_T3_API_URL ?? env.T3_API_URL);
  if (!apiUrl) return undefined;
  const token = (env.AIS_T3_API_TOKEN ?? env.T3_API_TOKEN ?? "").trim() || undefined;
  const webUrl = parseHttpBaseUrl(env.AIS_T3_WEB_URL ?? env.T3_WEB_URL ?? apiUrl);
  return {
    apiUrl,
    token,
    webUrl,
  };
}

function isVoiceProvider(value: unknown): value is VoiceProviderId {
  return typeof value === "string" && VOICE_PROVIDER_MAP.has(value as VoiceProviderId);
}

async function fetchGatewayVoiceApps(
  admin: { url: string; token: string },
  fetchImpl: typeof fetch,
): Promise<VoiceAppSummary[]> {
  let response: Response;
  try {
    response = await fetchImpl(`${admin.url}/apps`, {
      headers: { authorization: `Bearer ${admin.token}` },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  const data = (await response.json().catch(() => undefined)) as
    | { apps?: Array<{ name?: unknown; provider?: unknown; target?: unknown; state?: unknown }> }
    | Array<{ name?: unknown; provider?: unknown; target?: unknown; state?: unknown }>
    | undefined;
  const rawList = Array.isArray(data) ? data : Array.isArray(data?.apps) ? data.apps : [];
  const result: VoiceAppSummary[] = [];
  for (const item of rawList) {
    if (typeof item?.name !== "string" || !isVoiceProvider(item?.provider)) continue;
    const state = item.state === "revoked" ? "revoked" : "active";
    if (state !== "active") continue;
    const rawTarget = item.target as { kind?: unknown; identity?: unknown } | undefined;
    const target: VoiceAppSummary["target"] =
      rawTarget?.kind === "pin" && typeof rawTarget.identity === "string"
        ? { kind: "pin", identity: rawTarget.identity }
        : { kind: "pool" };
    result.push({ name: item.name, provider: item.provider, target, state });
  }
  return result;
}

function pickDefaultApp(apps: readonly VoiceAppSummary[], provider: VoiceProviderId, requested?: string): VoiceAppSummary | undefined {
  const matching = apps.filter((a) => a.provider === provider && a.state === "active");
  if (requested) {
    return matching.find((a) => a.name === requested);
  }
  const standardPool = matching.find((a) => a.name === `agents-${provider}`);
  if (standardPool) return standardPool;
  const anyPool = matching.find((a) => a.target.kind === "pool");
  if (anyPool) return anyPool;
  return matching[0];
}

async function mintInstanceToken(
  admin: { url: string; token: string },
  appName: string,
  fetchImpl: typeof fetch,
): Promise<{ token: string; expiresAt?: string }> {
  let response: Response;
  try {
    response = await fetchImpl(`${admin.url}/apps/${encodeURIComponent(appName)}/instance-token`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${admin.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ purpose: "console-voice" }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    throw new HttpError(502, "gateway admin unreachable");
  }
  const body = (await response.json().catch(() => undefined)) as
    | { token?: unknown; expiresAt?: unknown; error?: unknown }
    | undefined;
  if (!response.ok) {
    const status = [400, 403, 404, 409, 503].includes(response.status) ? response.status : 502;
    const detail = typeof body?.error === "string" ? body.error.slice(0, 240) : `gateway admin answered ${response.status}`;
    throw new HttpError(status, detail);
  }
  if (typeof body?.token !== "string" || body.token.length === 0) {
    throw new HttpError(502, "gateway admin returned no voice session token");
  }
  return {
    token: body.token,
    ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
  };
}

function t3Headers(cfg: VoiceT3Config, json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  if (json) headers["content-type"] = "application/json";
  return headers;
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

function normaliseEnvironments(payload: unknown, fallbackWebUrl?: string): VoiceT3Environment[] {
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
    const safeWebUrl = sanitizeHttpUrl(rec.webUrl) ?? sanitizeHttpUrl(fallbackWebUrl);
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

function normaliseProjects(payload: unknown, fallbackWebUrl?: string): VoiceT3Project[] {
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
    const envId = typeof rec.environmentId === "string" ? rec.environmentId : undefined;
    const safeWebUrl = sanitizeHttpUrl(rec.webUrl) ?? sanitizeHttpUrl(fallbackWebUrl);
    projects.push({
      id,
      name,
      ...(envId ? { environmentId: envId } : {}),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
      ...(typeof rec.repo === "string" ? { repo: rec.repo } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    });
  }
  return projects;
}

function buildThreadWebUrl(webUrl: string | undefined, threadId: string, environmentId?: string): string | undefined {
  const base = parseHttpBaseUrl(webUrl);
  if (!base) return undefined;
  const query = environmentId ? `?environmentId=${encodeURIComponent(environmentId)}` : "";
  return `${base}/threads/${encodeURIComponent(threadId)}${query}`;
}

function normaliseThreads(payload: unknown, webUrl?: string): VoiceT3ThreadSummary[] {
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
    const envId = typeof rec.environmentId === "string" ? rec.environmentId : undefined;
    const safeWebUrl = sanitizeHttpUrl(rec.webUrl) ?? buildThreadWebUrl(webUrl, id, envId);
    threads.push({
      id,
      title: typeof rec.title === "string" && rec.title.trim().length > 0 ? rec.title.trim() : id,
      ...(envId ? { environmentId: envId } : {}),
      ...(typeof rec.projectId === "string" ? { projectId: rec.projectId } : {}),
      ...(typeof rec.projectName === "string" ? { projectName: rec.projectName } : {}),
      ...(typeof rec.updatedAt === "string" ? { updatedAt: rec.updatedAt } : {}),
      ...(typeof rec.status === "string" ? { status: rec.status } : {}),
      ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
    });
  }
  return threads;
}

function normaliseMessages(payload: unknown): VoiceT3Message[] {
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

export function registerVoiceRoutes(app: Hono, deps: VoiceRoutesDeps = {}): void {
  const fetchImpl = deps.fetch ?? fetch;
  const noStore = { "cache-control": "no-store" };

  app.get("/api/voice/config", async (c) => {
    const [admin, proxyUrl, t3] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
      resolveT3Config(deps),
    ]);
    const apps = admin ? await fetchGatewayVoiceApps(admin, fetchImpl) : [];
    const gatewayConfigured = Boolean(admin && proxyUrl);
    const body: VoiceConfigDto = {
      providers: VOICE_PROVIDERS,
      gatewayConfigured,
      gatewayProxyUrl: proxyUrl ?? null,
      apps,
      t3: t3
        ? { configured: true, ...(sanitizeHttpUrl(t3.webUrl) ? { webUrl: sanitizeHttpUrl(t3.webUrl) } : {}) }
        : {
            configured: false,
            note: "T3 Code API is not configured. Set AIS_T3_API_URL to enable live thread sync, or use standalone voice chat.",
          },
    };
    return c.json(body, 200, noStore);
  });

  app.get("/api/voice/t3/environments", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      return c.json({ configured: false, environments: [] as VoiceT3Environment[] }, 200, noStore);
    }
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/environments`, {
        headers: t3Headers(t3),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        return c.json(
          { configured: true, environments: [] as VoiceT3Environment[], error: `T3 API answered ${response.status}` },
          200,
          noStore,
        );
      }
      const data = await response.json().catch(() => []);
      return c.json(
        { configured: true, environments: normaliseEnvironments(data, t3.webUrl) },
        200,
        noStore,
      );
    } catch {
      return c.json(
        { configured: true, environments: [] as VoiceT3Environment[], error: "T3 Code API is unreachable" },
        200,
        noStore,
      );
    }
  });

  app.get("/api/voice/t3/projects", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      return c.json({ configured: false, projects: [] as VoiceT3Project[] }, 200, noStore);
    }
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const params = new URLSearchParams();
    if (environmentId) params.set("environmentId", environmentId);
    const query = params.toString();
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/projects${query ? `?${query}` : ""}`, {
        headers: t3Headers(t3),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        return c.json(
          { configured: true, projects: [] as VoiceT3Project[], error: `T3 API answered ${response.status}` },
          200,
          noStore,
        );
      }
      const data = await response.json().catch(() => []);
      return c.json(
        { configured: true, projects: normaliseProjects(data, t3.webUrl) },
        200,
        noStore,
      );
    } catch {
      return c.json(
        { configured: true, projects: [] as VoiceT3Project[], error: "T3 Code API is unreachable" },
        200,
        noStore,
      );
    }
  });

  app.get("/api/voice/t3/threads", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      return c.json({ configured: false, threads: [] as VoiceT3ThreadSummary[] }, 200, noStore);
    }
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const projectIdRaw = c.req.query("projectId")?.trim();
    const projectId = projectIdRaw ? validateSafeIdentifier(projectIdRaw, "projectId") : undefined;
    const q = c.req.query("q")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Math.min(Math.max(Number.parseInt(limitRaw, 10) || 40, 1), 100) : 40;
    const params = new URLSearchParams({ limit: String(limit) });
    if (environmentId) params.set("environmentId", environmentId);
    if (projectId) params.set("projectId", projectId);
    if (q) params.set("q", q);
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/threads?${params.toString()}`, {
        headers: t3Headers(t3),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        return c.json(
          { configured: true, threads: [] as VoiceT3ThreadSummary[], error: `T3 API answered ${response.status}` },
          200,
          noStore,
        );
      }
      const data = await response.json().catch(() => []);
      return c.json(
        { configured: true, threads: normaliseThreads(data, t3.webUrl) },
        200,
        noStore,
      );
    } catch {
      return c.json(
        { configured: true, threads: [] as VoiceT3ThreadSummary[], error: "T3 Code API is unreachable" },
        200,
        noStore,
      );
    }
  });

  app.post("/api/voice/t3/threads", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      throw new HttpError(503, "T3 Code API is not configured");
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const projectIdRaw = typeof body.projectId === "string" ? body.projectId.trim() : "";
    if (!projectIdRaw) throw new HttpError(400, '"projectId" is required');
    const projectId = validateSafeIdentifier(projectIdRaw, "projectId");
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) throw new HttpError(400, '"title" is required');
    if (title.length > MAX_T3_TITLE_CHARS) {
      throw new HttpError(400, `"title" exceeds ${MAX_T3_TITLE_CHARS} characters`);
    }
    const promptRaw = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (promptRaw.length > MAX_T3_MESSAGE_CHARS) {
      throw new HttpError(400, `"prompt" exceeds ${MAX_T3_MESSAGE_CHARS} characters`);
    }
    const environmentIdRaw = typeof body.environmentId === "string" ? body.environmentId.trim() : "";
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const agentName = typeof body.agentName === "string" && body.agentName.trim() ? body.agentName.trim() : undefined;
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/threads`, {
        method: "POST",
        headers: t3Headers(t3, true),
        body: JSON.stringify({
          projectId,
          title,
          ...(promptRaw ? { prompt: promptRaw } : {}),
          ...(environmentId ? { environmentId } : {}),
          source: agentName ? `ais-voice:${agentName}` : "ais-voice",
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
      const envId = typeof rawThread.environmentId === "string" ? rawThread.environmentId : environmentId;
      const safeWebUrl = sanitizeHttpUrl(rawThread.webUrl) ?? buildThreadWebUrl(t3.webUrl, createdId, envId);
      const thread: VoiceT3ThreadSummary = {
        id: createdId,
        title: typeof rawThread.title === "string" && rawThread.title.trim().length > 0 ? rawThread.title.trim() : title,
        ...(envId ? { environmentId: envId } : {}),
        projectId: typeof rawThread.projectId === "string" ? rawThread.projectId : projectId,
        ...(typeof rawThread.projectName === "string" ? { projectName: rawThread.projectName } : {}),
        ...(typeof rawThread.updatedAt === "string" ? { updatedAt: rawThread.updatedAt } : {}),
        ...(typeof rawThread.status === "string" ? { status: rawThread.status } : {}),
        ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
      };
      return c.json(
        {
          ok: true,
          thread,
          createdAt: new Date().toISOString(),
        },
        201,
        noStore,
      );
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "T3 Code API is unreachable");
    }
  });

  app.get("/api/voice/t3/threads/:id", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      return c.json({ configured: false, thread: null, messages: [] as VoiceT3Message[] }, 200, noStore);
    }
    const id = validateSafeIdentifier(c.req.param("id"), "threadId");
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const afterRaw = c.req.query("after")?.trim();
    const after = afterRaw ? validateSafeIdentifier(afterRaw, "after") : undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Math.min(Math.max(Number.parseInt(limitRaw, 10) || 30, 1), 100) : 30;
    const params = new URLSearchParams({ limit: String(limit) });
    if (environmentId) params.set("environmentId", environmentId);
    if (after) params.set("after", after);
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/threads/${encodeURIComponent(id)}?${params.toString()}`, {
        headers: t3Headers(t3),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (response.status === 404) {
        throw new HttpError(404, "thread not found");
      }
      if (!response.ok) {
        throw new HttpError(502, `T3 API answered ${response.status}`);
      }
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const rawThread = (data.thread && typeof data.thread === "object" ? data.thread : data) as Record<string, unknown>;
      const messages = normaliseMessages(data.messages ?? rawThread.messages);
      const envId = typeof rawThread.environmentId === "string" ? rawThread.environmentId : environmentId;
      const cursor =
        typeof data.cursor === "string"
          ? data.cursor
          : messages.length > 0
            ? messages[messages.length - 1].id
            : undefined;
      const safeWebUrl = sanitizeHttpUrl(rawThread.webUrl) ?? buildThreadWebUrl(t3.webUrl, id, envId);
      const thread: VoiceT3ThreadDetail = {
        id,
        title: typeof rawThread.title === "string" && rawThread.title.trim().length > 0 ? rawThread.title.trim() : id,
        ...(envId ? { environmentId: envId } : {}),
        ...(typeof rawThread.projectId === "string" ? { projectId: rawThread.projectId } : {}),
        ...(typeof rawThread.projectName === "string" ? { projectName: rawThread.projectName } : {}),
        ...(typeof rawThread.updatedAt === "string" ? { updatedAt: rawThread.updatedAt } : {}),
        ...(typeof rawThread.status === "string" ? { status: rawThread.status } : {}),
        ...(safeWebUrl ? { webUrl: safeWebUrl } : {}),
        messages,
        ...(cursor ? { cursor } : {}),
      };
      return c.json({ configured: true, thread, messages, ...(cursor ? { cursor } : {}) }, 200, noStore);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "T3 Code API is unreachable");
    }
  });

  app.post("/api/voice/t3/threads/:id/send", async (c) => {
    const t3 = await resolveT3Config(deps);
    if (!t3) {
      throw new HttpError(503, "T3 Code API is not configured");
    }
    const id = validateSafeIdentifier(c.req.param("id"), "threadId");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new HttpError(400, '"text" is required');
    if (text.length > MAX_T3_MESSAGE_CHARS) {
      throw new HttpError(400, `"text" exceeds ${MAX_T3_MESSAGE_CHARS} characters`);
    }
    const environmentIdRaw = typeof body.environmentId === "string" ? body.environmentId.trim() : "";
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const agentName = typeof body.agentName === "string" && body.agentName.trim() ? body.agentName.trim() : undefined;
    try {
      const response = await fetchImpl(`${t3.apiUrl}/api/threads/${encodeURIComponent(id)}/send`, {
        method: "POST",
        headers: t3Headers(t3, true),
        body: JSON.stringify({
          text,
          ...(environmentId ? { environmentId } : {}),
          ...(agentName ? { source: `ais-voice:${agentName}` } : { source: "ais-voice" }),
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        const status = [400, 403, 404, 409].includes(response.status) ? response.status : 502;
        const errBody = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
        throw new HttpError(status, typeof errBody?.error === "string" ? errBody.error.slice(0, 240) : `T3 API answered ${response.status}`);
      }
      const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      return c.json(
        {
          ok: true,
          ...(typeof result.messageId === "string" ? { messageId: result.messageId } : {}),
          sentAt: new Date().toISOString(),
        },
        200,
        noStore,
      );
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, "T3 Code API is unreachable");
    }
  });

  app.get("/api/voice/codex/voices", async (c) => {
    const spec = VOICE_PROVIDER_MAP.get("codex")!;
    const [admin, proxyUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
    ]);
    if (!admin || !proxyUrl) {
      return c.json({ voices: [...spec.voices], source: "default" }, 200, noStore);
    }
    const apps = await fetchGatewayVoiceApps(admin, fetchImpl);
    const requestedAppRaw = c.req.query("app")?.trim();
    const requestedApp = requestedAppRaw ? validateSafeIdentifier(requestedAppRaw, "app") : undefined;
    const chosen = pickDefaultApp(apps, "codex", requestedApp);
    if (!chosen) {
      return c.json({ voices: [...spec.voices], source: "default" }, 200, noStore);
    }
    try {
      const { token } = await mintInstanceToken(admin, chosen.name, fetchImpl);
      const response = await fetchImpl(`${proxyUrl}/${encodeURIComponent(chosen.name)}/settings/voices`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
      if (!response.ok) {
        return c.json({ voices: [...spec.voices], source: "default" }, 200, noStore);
      }
      const data = (await response.json().catch(() => undefined)) as
        | { voices?: unknown }
        | unknown[]
        | undefined;
      const list = Array.isArray(data) ? data : Array.isArray(data?.voices) ? data.voices : [];
      const voices = list
        .map((entry) => {
          if (typeof entry === "string") return entry.trim();
          if (entry && typeof entry === "object") {
            const rec = entry as Record<string, unknown>;
            if (typeof rec.voice === "string") return rec.voice.trim();
            if (typeof rec.id === "string") return rec.id.trim();
            if (typeof rec.name === "string") return rec.name.trim();
          }
          return "";
        })
        .filter((v): v is string => v.length > 0);
      return c.json(
        { voices: voices.length > 0 ? voices : [...spec.voices], source: voices.length > 0 ? "gateway" : "default" },
        200,
        noStore,
      );
    } catch {
      return c.json({ voices: [...spec.voices], source: "default" }, 200, noStore);
    }
  });

  app.post("/api/voice/session", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!isVoiceProvider(body.provider)) {
      throw new HttpError(400, '"provider" must be one of: grok, gemini, codex');
    }
    const spec = VOICE_PROVIDER_MAP.get(body.provider)!;
    const model =
      typeof body.model === "string" && body.model.trim().length > 0
        ? validateModelName(body.model)
        : spec.defaultModel;
    const voice =
      typeof body.voice === "string" && body.voice.trim().length > 0
        ? validateSafeIdentifier(body.voice, "voice")
        : spec.defaultVoice;
    const requestedApp =
      typeof body.app === "string" && body.app.trim().length > 0
        ? validateSafeIdentifier(body.app, "app")
        : undefined;

    const [admin, proxyUrl, publicGatewayUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
      resolvePublicGatewayUrl(deps),
    ]);
    const gatewayBase = proxyUrl ?? publicGatewayUrl;
    if (!admin || !gatewayBase) {
      throw new HttpError(503, "gateway admin or proxy URL is not configured for voice sessions");
    }

    const apps = await fetchGatewayVoiceApps(admin, fetchImpl);
    const chosen = pickDefaultApp(apps, spec.id, requestedApp);
    if (!chosen) {
      throw new HttpError(
        404,
        requestedApp
          ? `gateway app "${requestedApp}" is not an active ${spec.id} app`
          : `no active gateway app found for provider "${spec.id}"`,
      );
    }

    const browserGatewayBase = resolveBrowserGatewayBaseUrl(gatewayBase, publicGatewayUrl, c.req);
    const minted =
      spec.transport === "webrtc"
        ? undefined
        : await mintInstanceToken(admin, chosen.name, fetchImpl);
    const appBaseHttp = `${browserGatewayBase}/${encodeURIComponent(chosen.name)}`;
    const url =
      spec.transport === "websocket"
        ? `${toWebSocketBase(appBaseHttp)}${spec.pathSuffix}`
        : `${appBaseHttp}${spec.pathSuffix}`;

    const session: VoiceSessionInfo = {
      provider: spec.id,
      transport: spec.transport,
      model,
      voice,
      app: chosen.name,
      url,
      ...(spec.voicesPathSuffix ? { voicesUrl: `${appBaseHttp}${spec.voicesPathSuffix}` } : {}),
      ...(minted ? { token: minted.token } : {}),
      ...(minted?.expiresAt ? { expiresAt: minted.expiresAt } : {}),
    };

    return c.json({ session }, 200, noStore);
  });

  app.post("/api/voice/codex/offer", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const sdp = typeof body.sdp === "string" ? body.sdp : "";
    if (!sdp.trim()) throw new HttpError(400, '"sdp" is required');
    const spec = VOICE_PROVIDER_MAP.get("codex")!;
    const model =
      typeof body.model === "string" && body.model.trim()
        ? validateModelName(body.model)
        : spec.defaultModel;
    const voice =
      typeof body.voice === "string" && body.voice.trim()
        ? validateSafeIdentifier(body.voice, "voice")
        : spec.defaultVoice;
    const requestedApp =
      typeof body.app === "string" && body.app.trim()
        ? validateSafeIdentifier(body.app, "app")
        : undefined;

    const [admin, proxyUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
    ]);
    if (!admin || !proxyUrl) {
      throw new HttpError(503, "gateway admin or proxy URL is not configured for voice sessions");
    }
    const apps = await fetchGatewayVoiceApps(admin, fetchImpl);
    const chosen = pickDefaultApp(apps, "codex", requestedApp);
    if (!chosen) {
      throw new HttpError(404, `no active gateway app found for provider "codex"`);
    }
    const { token } = await mintInstanceToken(admin, chosen.name, fetchImpl);
    const callUrl = `${proxyUrl}/${encodeURIComponent(chosen.name)}${spec.pathSuffix}`;
    let response: Response;
    try {
      response = await fetchImpl(callUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sdp,
          session: {
            type: "realtime",
            model,
          },
        }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "error",
      });
    } catch {
      throw new HttpError(502, "gateway realtime call endpoint unreachable");
    }
    const answerSdp = await response.text().catch(() => "");
    if ((response.status !== 200 && response.status !== 201) || !answerSdp.trim()) {
      throw new HttpError(502, `gateway realtime call failed (${response.status})`);
    }
    return c.json({ sdp: answerSdp, app: chosen.name, model, voice }, 200, noStore);
  });
}
