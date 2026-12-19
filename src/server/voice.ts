import { randomBytes } from "node:crypto";
import type { Hono } from "hono";
import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import type { ApiStyle, GatewayProvider } from "../gateway/types.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";
import { poolAppsNamespace } from "./gateway-ensure.ts";
import {
  createVoiceAgentsStore,
  normalizeVoiceAgentInput,
  type VoiceAgentInput,
  type VoiceAgentRecord,
  type VoiceAgentsSql,
  type VoiceAgentsStore,
} from "./voice-agents-store.ts";
import {
  createVoiceRoomStore,
  validateVoiceRoomId,
  type VoiceRoomCheckpoint,
  type VoiceRoomRosterEntry,
  type VoiceRoomSql,
  type VoiceRoomStore,
  type VoiceRoomTurnInput,
  type VoiceRoomTurnRecord,
} from "./voice-room-store.ts";
import {
  createT3Thread,
  defaultT3WsRpcCall,
  getT3ThreadDetail,
  isClusterInternalHost,
  listT3Environments,
  listT3Projects,
  listT3Threads,
  parseHttpBaseUrl,
  resolveT3Nodes,
  sanitizeHttpUrl,
  sendT3ThreadMessage,
  type T3WsRpcCaller,
  type VoiceT3Config,
  type VoiceT3Environment,
  type VoiceT3EnvironmentError,
  type VoiceT3Message,
  type VoiceT3Project,
  type VoiceT3ThreadDetail,
  type VoiceT3ThreadSummary,
} from "./t3-client.ts";
import { HttpError } from "./types.ts";
import {
  createVoicePreviewService,
  fetchCodexSettingsVoicePreview,
  isValidWavBuffer,
  type ConnectPreviewWebSocket,
  type VoicePreviewServiceDeps,
} from "./voice-preview.ts";
import {
  fetchVoiceWebPage,
  searchVoiceWeb,
  type VoiceWebDeps,
  type VoiceWebFetchInput,
  type VoiceWebFetchResponse,
  type VoiceWebSearchInput,
  type VoiceWebSearchResponse,
} from "./voice-web.ts";
import {
  invokeVoiceToolBridge,
  type BridgeToolboxId,
  type ToolGrantScope,
  type VoiceToolInvokeInput,
  type VoiceToolInvokeResponse,
} from "./voice-tools-bridge.ts";

export type {
  BridgeToolboxId,
  T3WsRpcCaller,
  ToolGrantScope,
  VoiceAgentInput,
  VoiceAgentRecord,
  VoiceAgentsSql,
  VoiceAgentsStore,
  VoiceRoomCheckpoint,
  VoiceRoomRosterEntry,
  VoiceRoomSql,
  VoiceRoomStore,
  VoiceRoomTurnInput,
  VoiceRoomTurnRecord,
  VoiceT3Config,
  VoiceT3Environment,
  VoiceT3EnvironmentError,
  VoiceT3Message,
  VoiceT3Project,
  VoiceT3ThreadDetail,
  VoiceT3ThreadSummary,
  VoiceToolInvokeInput,
  VoiceToolInvokeResponse,
  VoiceWebDeps,
  VoiceWebFetchInput,
  VoiceWebFetchResponse,
  VoiceWebSearchInput,
  VoiceWebSearchResponse,
};

export type VoiceProviderId = "grok" | "gemini" | "codex" | "claude" | "personaplex";
export type VoiceTransport = "websocket" | "webrtc" | "ws-webrtc" | "claude-stream" | "personaplex-ws";

export interface DedicatedVoiceAppSpec {
  readonly name: string;
  readonly gatewayProvider: GatewayProvider;
  readonly style: ApiStyle;
}

export const DEDICATED_VOICE_APP_OWNER = "ais-voice";
export const DEDICATED_VOICE_APP_CONSUMER = "ais-voice";

export const DEDICATED_VOICE_APPS: Readonly<Record<VoiceProviderId, DedicatedVoiceAppSpec>> = {
  grok: { name: "ais-voice-grok", gatewayProvider: "grok", style: "openai" },
  gemini: { name: "ais-voice-gemini", gatewayProvider: "gemini", style: "gemini" },
  codex: { name: "ais-voice-codex", gatewayProvider: "codex", style: "openai" },
  claude: { name: "ais-voice-claude", gatewayProvider: "claude", style: "anthropic" },
  personaplex: { name: "ais-voice-personaplex", gatewayProvider: "basalt", style: "openai" },
};

export function dedicatedVoiceAppForProvider(provider: VoiceProviderId): DedicatedVoiceAppSpec {
  return DEDICATED_VOICE_APPS[provider];
}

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

export interface VoiceSessionInfo {
  provider: VoiceProviderId;
  transport: VoiceTransport;
  model: string;
  voice: string;
  app: string;
  url: string;
  ttsUrl?: string;
  turnUrl?: string;
  voicesUrl?: string;
  token?: string;
  expiresAt?: string;
}

export interface VoiceRoutesDeps {
  adminConfig?: typeof gatewayAdminConfig;
  proxyUrl?: () => Promise<string | undefined>;
  publicGatewayUrl?: () => Promise<string | undefined>;
  t3Config?: () => Promise<VoiceT3Config | undefined>;
  t3Environments?: () => Promise<readonly VoiceT3Config[] | undefined>;
  t3WsRpcCall?: T3WsRpcCaller;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  ha?: boolean;
  secretsPath?: string;
  agentsStore?: VoiceAgentsStore;
  agentsSql?: VoiceAgentsSql;
  agentsFilePath?: string;
  roomStore?: VoiceRoomStore;
  roomSql?: VoiceRoomSql;
  roomFilePath?: string;
  preview?: {
    cacheDir?: string;
    timeoutMs?: number;
    connectWebSocket?: ConnectPreviewWebSocket;
    synthesize?: VoicePreviewServiceDeps["synthesize"];
  };
  web?: VoiceWebDeps;
  toolBridgeTimeoutMs?: number;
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
    defaultModel: "models/antigravity-voice",
    models: ["models/antigravity-voice"],
    defaultVoice: "Fola",
    voices: ["Fola", "Arlo", "Cleo", "Finn", "Gero", "Lora", "Neno", "Olin", "Tari", "Zephyr"],
    pathSuffix: "/v1beta/live",
  },
  {
    id: "codex",
    label: "ChatGPT / Codex Realtime",
    transport: "webrtc",
    defaultModel: "gpt-realtime-1.5",
    models: ["gpt-realtime-1.5"],
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"],
    pathSuffix: "/realtime/calls",
    voicesPathSuffix: "/settings/voices",
  },
  {
    id: "claude",
    label: "Claude Voice",
    transport: "claude-stream",
    defaultModel: "claude-voice",
    models: ["claude-voice", "claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
    defaultVoice: "buttery",
    voices: ["buttery", "airy", "mellow", "glassy", "rounded"],
    pathSuffix: "/api/ws/speech_to_text/voice_stream",
  },
  {
    id: "personaplex",
    label: "PersonaPlex (Local)",
    transport: "personaplex-ws",
    defaultModel: "nvidia/personaplex-7b-v1",
    models: ["nvidia/personaplex-7b-v1"],
    defaultVoice: "NATF2",
    voices: [
      "NATF0", "NATF1", "NATF2", "NATF3",
      "NATM0", "NATM1", "NATM2", "NATM3",
      "VARF0", "VARF1", "VARF2", "VARF3", "VARF4",
      "VARM0", "VARM1", "VARM2", "VARM3", "VARM4",
    ],
    pathSuffix: "/personaplex/api/chat",
  },
] as const;

const VOICE_PROVIDER_MAP = new Map<VoiceProviderId, VoiceProviderSpec>(
  VOICE_PROVIDERS.map((p) => [p.id, p]),
);

/** Legacy voice names mapped to canonical voices so existing saved agents continue working. */
export const LEGACY_VOICE_ALIASES: Partial<Record<VoiceProviderId, Readonly<Record<string, string>>>> = {
  gemini: {
    puck: "Finn",
    charon: "Neno",
    fenrir: "Arlo",
    aoede: "Cleo",
    kore: "Fola",
  },
  claude: {
    default: "buttery",
  },
};

/** Returns the canonical voice name if `voice` is supported by `provider` (case-insensitive, including legacy aliases), else undefined. */
export function canonicalVoiceForProvider(provider: VoiceProviderId, voice: string | undefined): string | undefined {
  const spec = VOICE_PROVIDER_MAP.get(provider);
  if (!spec || typeof voice !== "string") return undefined;
  const trimmed = voice.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  const direct = spec.voices.find((candidate) => candidate.toLowerCase() === lower);
  if (direct) return direct;
  const aliases = Object.hasOwn(LEGACY_VOICE_ALIASES, provider) ? LEGACY_VOICE_ALIASES[provider] : undefined;
  const aliased = aliases && Object.hasOwn(aliases, lower) ? aliases[lower] : undefined;
  if (aliased) {
    return spec.voices.find((candidate) => candidate.toLowerCase() === aliased.toLowerCase());
  }
  return undefined;
}

/** Returns true when `voice` is in the valid voice catalog for `provider`. */
export function isValidVoiceForProvider(provider: VoiceProviderId, voice: string | undefined): boolean {
  return canonicalVoiceForProvider(provider, voice) !== undefined;
}

/** Resolves `voice` against `provider`'s valid voice catalog, falling back to `spec.defaultVoice` for legacy/invalid values. */
export function normalizeVoiceForProvider(provider: VoiceProviderId, voice: string | undefined): string {
  const spec = VOICE_PROVIDER_MAP.get(provider);
  if (!spec) return voice?.trim() || "";
  return canonicalVoiceForProvider(provider, voice) ?? spec.defaultVoice;
}

/** Filters an arbitrary list of voice names to unique canonical voices supported by `provider`. */
export function filterVoicesForProvider(provider: VoiceProviderId, voices: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of voices) {
    const canonical = canonicalVoiceForProvider(provider, raw);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_T3_MESSAGE_CHARS = 16_000;
const MAX_T3_TITLE_CHARS = 240;
const MAX_IDENTIFIER_CHARS = 128;
const MAX_INT32 = 2_147_483_647;

function parseStrictNonNegativeInt32(raw: string, label: string, min = 0): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new HttpError(400, `invalid ${label}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > MAX_INT32) {
    throw new HttpError(400, `invalid ${label}`);
  }
  return parsed;
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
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

function validateSafeProjectRef(value: string, label: string, maxLen = MAX_T3_TITLE_CHARS): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLen ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    /[\x00-\x1f\x7f?#%]/.test(trimmed)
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
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    const prefix = trimmed.slice(0, slashIdx);
    const rest = trimmed.slice(slashIdx + 1);
    validateSafeIdentifier(prefix, "model", MAX_IDENTIFIER_CHARS);
    validateSafeIdentifier(rest, "model", MAX_IDENTIFIER_CHARS - prefix.length - 1);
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
    if (typeof item?.name !== "string") continue;
    const mappedProvider: VoiceProviderId | undefined =
      item.provider === "basalt"
        ? "personaplex"
        : isVoiceProvider(item.provider)
          ? item.provider
          : undefined;
    if (!mappedProvider) continue;
    const dedicated = dedicatedVoiceAppForProvider(mappedProvider);
    if (item.name !== dedicated.name) continue;
    const state = item.state === "revoked" ? "revoked" : "active";
    if (state !== "active") continue;
    const rawTarget = item.target as { kind?: unknown; identity?: unknown } | undefined;
    if (rawTarget?.kind !== "pool") continue;
    result.push({ name: dedicated.name, provider: mappedProvider, target: { kind: "pool" }, state });
  }
  return result;
}

export async function ensureDedicatedVoiceApp(
  admin: { url: string; token: string },
  provider: VoiceProviderId,
  fetchImpl: typeof fetch = fetch,
): Promise<VoiceAppSummary> {
  const dedicated = dedicatedVoiceAppForProvider(provider);
  let response: Response;
  try {
    response = await fetchImpl(`${admin.url}/apps/${encodeURIComponent(dedicated.name)}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${admin.token}`,
        "content-type": "application/json",
        "if-none-match": "*",
      },
      body: JSON.stringify({
        owner: DEDICATED_VOICE_APP_OWNER,
        namespace: poolAppsNamespace(),
        provider: dedicated.gatewayProvider,
        style: dedicated.style,
        target: { kind: "pool" },
        consumer: DEDICATED_VOICE_APP_CONSUMER,
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
  } catch {
    throw new HttpError(502, "gateway admin unreachable");
  }
  if (response.status === 200 || response.status === 201) {
    return { name: dedicated.name, provider, target: { kind: "pool" }, state: "active" };
  }
  const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
  const detail =
    typeof body?.error === "string" && body.error.trim().length > 0
      ? body.error.slice(0, 240)
      : `gateway admin answered ${response.status}`;
  if (response.status === 409) {
    if (/\brevoked\b/i.test(detail)) {
      throw new HttpError(409, `dedicated voice app "${dedicated.name}" is revoked`);
    }
    return { name: dedicated.name, provider, target: { kind: "pool" }, state: "active" };
  }
  const status = [400, 403, 404, 409, 503].includes(response.status) ? response.status : 502;
  throw new HttpError(status, `failed to ensure dedicated voice app "${dedicated.name}": ${detail}`);
}

async function resolveDedicatedVoiceApp(
  admin: { url: string; token: string },
  provider: VoiceProviderId,
  fetchImpl: typeof fetch,
): Promise<VoiceAppSummary> {
  const dedicated = dedicatedVoiceAppForProvider(provider);
  const apps = await fetchGatewayVoiceApps(admin, fetchImpl);
  const existing = apps.find((a) => a.provider === provider && a.name === dedicated.name && a.state === "active");
  if (existing) return existing;
  return ensureDedicatedVoiceApp(admin, provider, fetchImpl);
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

export function registerVoiceRoutes(app: Hono, deps: VoiceRoutesDeps = {}): void {
  const fetchImpl = deps.fetch ?? fetch;
  const wsRpcCall = deps.t3WsRpcCall ?? defaultT3WsRpcCall;
  const noStore = { "cache-control": "no-store" };

  const previewService = createVoicePreviewService({
    cacheDir: deps.preview?.cacheDir,
    timeoutMs: deps.preview?.timeoutMs,
    connectWebSocket: deps.preview?.connectWebSocket,
    synthesize: deps.preview?.synthesize,
    resolveGateway: async (provider) => {
      const [admin, proxyUrl] = await Promise.all([
        (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
        resolveProxyUrl(deps),
      ]);
      if (!admin || !proxyUrl) {
        throw new HttpError(503, "gateway admin or proxy URL is not configured for voice previews");
      }
      const chosen = await resolveDedicatedVoiceApp(admin, provider, fetchImpl);
      const { token } = await mintInstanceToken(admin, chosen.name, fetchImpl);
      return { proxyUrl, app: chosen, token };
    },
  });

  app.get("/api/voice/preview", async (c) => {
    const providerRaw = c.req.query("provider")?.trim();
    if (!isVoiceProvider(providerRaw)) {
      throw new HttpError(400, '"provider" must be one of: grok, gemini, codex, claude, personaplex');
    }
    const spec = VOICE_PROVIDER_MAP.get(providerRaw)!;
    const voiceRaw = c.req.query("voice")?.trim();
    if (!voiceRaw) {
      throw new HttpError(400, '"voice" is required');
    }
    const canonicalVoice = canonicalVoiceForProvider(providerRaw, voiceRaw);
    if (!canonicalVoice) {
      throw new HttpError(
        400,
        `unsupported voice "${voiceRaw}" for ${providerRaw}; supported voices: ${spec.voices.join(", ")}`,
      );
    }
    const identityRaw = c.req.query("identity")?.trim();
    const identity = identityRaw ? validateSafeIdentifier(identityRaw, "identity") : undefined;

    // ChatGPT Codex OAuth tokens reject server-side WebSocket /realtime with HTTP 403, while
    // browser WebRTC (POST /api/voice/codex/offer -> /realtime/calls) works live. Serve any cached
    // WAV or direct /settings/voices preview audio when available; otherwise return structured
    // WebRTC instructions instead of a broken 502.
    if (providerRaw === "codex" && !deps.preview?.synthesize && !deps.preview?.connectWebSocket) {
      const cachedWav = await previewService.readCachedPreview("codex", canonicalVoice);
      if (cachedWav) {
        return new Response(cachedWav, {
          status: 200,
          headers: {
            "content-type": "audio/wav",
            "content-length": String(cachedWav.byteLength),
            "cache-control": "private, max-age=86400",
            "x-voice-preview-cache": "hit",
          },
        });
      }
      const [admin, proxyUrl] = await Promise.all([
        (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
        resolveProxyUrl(deps),
      ]);
      if (admin && proxyUrl) {
        const chosen = await resolveDedicatedVoiceApp(admin, "codex", fetchImpl).catch(() => undefined);
        if (chosen) {
          const minted = await mintInstanceToken(admin, chosen.name, fetchImpl).catch(() => undefined);
          if (minted) {
            const directAudio = await fetchCodexSettingsVoicePreview(
              proxyUrl,
              chosen.name,
              minted.token,
              canonicalVoice,
              fetchImpl,
            );
            if (directAudio) {
              if (directAudio.contentType === "audio/wav" && isValidWavBuffer(directAudio.bytes)) {
                await previewService.writeCachedPreview("codex", canonicalVoice, directAudio.bytes);
              }
              return new Response(directAudio.bytes, {
                status: 200,
                headers: {
                  "content-type": directAudio.contentType,
                  "content-length": String(directAudio.bytes.byteLength),
                  "cache-control": "private, max-age=86400",
                  "x-voice-preview-cache": "miss",
                },
              });
            }
          }
        }
      }
      return c.json(
        {
          mode: "webrtc",
          provider: "codex",
          voice: canonicalVoice,
          model: spec.defaultModel,
          offerUrl: "/api/voice/codex/offer",
          message: "Codex voice preview uses browser WebRTC via POST /api/voice/codex/offer.",
        },
        200,
        noStore,
      );
    }

    const { wav, cached } = await previewService.getPreview({
      provider: providerRaw,
      voice: canonicalVoice,
      spec,
      identity,
    });
    return new Response(wav, {
      status: 200,
      headers: {
        "content-type": "audio/wav",
        "content-length": String(wav.byteLength),
        "cache-control": "private, max-age=86400",
        "x-voice-preview-cache": cached ? "hit" : "miss",
      },
    });
  });

  app.get("/api/voice/config", async (c) => {
    const [admin, proxyUrl, t3Nodes] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
      resolveT3Nodes(deps),
    ]);
    const apps = admin ? await fetchGatewayVoiceApps(admin, fetchImpl) : [];
    const gatewayConfigured = Boolean(admin && proxyUrl);
    const primaryWebUrl = t3Nodes.map((n) => sanitizeHttpUrl(n.webUrl)).find((u): u is string => Boolean(u));
    const body: VoiceConfigDto = {
      providers: VOICE_PROVIDERS,
      gatewayConfigured,
      gatewayProxyUrl: proxyUrl ?? null,
      apps,
      t3:
        t3Nodes.length > 0
          ? { configured: true, ...(primaryWebUrl ? { webUrl: primaryWebUrl } : {}) }
          : {
              configured: false,
              note: "T3 Code API is not configured. Set AIS_T3_ENVIRONMENTS or AIS_T3_API_URL to enable live thread sync, or use standalone voice chat.",
            },
    };
    return c.json(body, 200, noStore);
  });

  app.get("/api/voice/t3/environments", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
      return c.json({ configured: false, environments: [] as VoiceT3Environment[] }, 200, noStore);
    }
    const result = await listT3Environments(nodes, fetchImpl);
    return c.json(
      {
        configured: true,
        environments: result.environments,
        ...(result.environmentErrors ? { environmentErrors: result.environmentErrors } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      200,
      noStore,
    );
  });

  app.get("/api/voice/t3/projects", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
      return c.json({ configured: false, projects: [] as VoiceT3Project[] }, 200, noStore);
    }
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const result = await listT3Projects(nodes, { environmentId }, fetchImpl);
    return c.json(
      {
        configured: true,
        projects: result.projects,
        ...(result.environmentErrors ? { environmentErrors: result.environmentErrors } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      200,
      noStore,
    );
  });

  app.get("/api/voice/t3/threads", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
      return c.json({ configured: false, threads: [] as VoiceT3ThreadSummary[] }, 200, noStore);
    }
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const projectIdRaw = c.req.query("projectId")?.trim();
    const projectId = projectIdRaw ? validateSafeIdentifier(projectIdRaw, "projectId") : undefined;
    const q = c.req.query("q")?.trim();
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Math.min(Math.max(Number.parseInt(limitRaw, 10) || 40, 1), 100) : 40;
    const result = await listT3Threads(nodes, { environmentId, projectId, q, limit }, fetchImpl);
    return c.json(
      {
        configured: true,
        threads: result.threads,
        ...(result.environmentErrors ? { environmentErrors: result.environmentErrors } : {}),
        ...(result.error ? { error: result.error } : {}),
      },
      200,
      noStore,
    );
  });

  app.post("/api/voice/t3/threads", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
      throw new HttpError(503, "T3 Code API is not configured");
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const projectIdRaw =
      typeof body.projectId === "string" && body.projectId.trim().length > 0
        ? body.projectId.trim()
        : typeof body.project === "string"
          ? body.project.trim()
          : "";
    const projectId = projectIdRaw ? validateSafeProjectRef(projectIdRaw, "projectId") : undefined;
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
    const created = await createT3Thread(
      nodes,
      {
        ...(projectId ? { projectId } : {}),
        title,
        ...(promptRaw ? { prompt: promptRaw } : {}),
        ...(environmentId ? { environmentId } : {}),
        ...(agentName ? { agentName } : {}),
      },
      fetchImpl,
      wsRpcCall,
    );
    return c.json(created, 201, noStore);
  });

  app.get("/api/voice/t3/threads/:id", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
      return c.json({ configured: false, thread: null, messages: [] as VoiceT3Message[] }, 200, noStore);
    }
    const id = validateSafeIdentifier(c.req.param("id"), "threadId");
    const environmentIdRaw = c.req.query("environmentId")?.trim();
    const environmentId = environmentIdRaw ? validateSafeIdentifier(environmentIdRaw, "environmentId") : undefined;
    const afterRaw = c.req.query("after")?.trim();
    const after = afterRaw ? validateSafeIdentifier(afterRaw, "after") : undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Math.min(Math.max(Number.parseInt(limitRaw, 10) || 30, 1), 100) : 30;
    const detail = await getT3ThreadDetail(nodes, id, { environmentId, after, limit }, fetchImpl);
    return c.json(
      {
        configured: true,
        thread: detail.thread,
        messages: detail.messages,
        ...(detail.cursor ? { cursor: detail.cursor } : {}),
      },
      200,
      noStore,
    );
  });

  app.post("/api/voice/t3/threads/:id/send", async (c) => {
    const nodes = await resolveT3Nodes(deps);
    if (nodes.length === 0) {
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
    const result = await sendT3ThreadMessage(
      nodes,
      id,
      {
        text,
        ...(environmentId ? { environmentId } : {}),
        ...(agentName ? { agentName } : {}),
      },
      fetchImpl,
      wsRpcCall,
    );
    return c.json(result, 200, noStore);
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
    const chosen = await resolveDedicatedVoiceApp(admin, "codex", fetchImpl).catch(() => undefined);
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
      const rawVoices = list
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
      const voices = filterVoicesForProvider("codex", rawVoices);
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
      throw new HttpError(400, '"provider" must be one of: grok, gemini, codex, claude, personaplex');
    }
    const spec = VOICE_PROVIDER_MAP.get(body.provider)!;
    const model =
      typeof body.model === "string" && body.model.trim().length > 0
        ? validateModelName(body.model)
        : spec.defaultModel;
    const voice = normalizeVoiceForProvider(
      spec.id,
      typeof body.voice === "string" && body.voice.trim().length > 0
        ? validateSafeIdentifier(body.voice, "voice")
        : spec.defaultVoice,
    );
    const [admin, proxyUrl, publicGatewayUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
      resolvePublicGatewayUrl(deps),
    ]);
    const gatewayBase = proxyUrl ?? publicGatewayUrl;
    if (!admin || !gatewayBase) {
      throw new HttpError(503, "gateway admin or proxy URL is not configured for voice sessions");
    }

    // Legacy caller-supplied `body.app` overrides are silently ignored: voice sessions always use the dedicated app.
    const chosen = await resolveDedicatedVoiceApp(admin, spec.id, fetchImpl);

    const browserGatewayBase = resolveBrowserGatewayBaseUrl(gatewayBase, publicGatewayUrl, c.req);
    const minted =
      spec.transport === "webrtc"
        ? undefined
        : await mintInstanceToken(admin, chosen.name, fetchImpl);
    const appBaseHttp = `${browserGatewayBase}/${encodeURIComponent(chosen.name)}`;
    const appBaseWs = toWebSocketBase(appBaseHttp);
    const url =
      spec.transport === "websocket" ||
      spec.transport === "ws-webrtc" ||
      spec.transport === "claude-stream" ||
      spec.transport === "personaplex-ws"
        ? `${appBaseWs}${spec.pathSuffix}`
        : `${appBaseHttp}${spec.pathSuffix}`;

    const session: VoiceSessionInfo = {
      provider: spec.id,
      transport: spec.transport,
      model,
      voice,
      app: chosen.name,
      url,
      ...(spec.transport === "claude-stream"
        ? {
            ttsUrl: `${appBaseWs}/api/ws/text_to_speech/text_stream`,
            turnUrl: "/api/voice/claude/turn",
          }
        : {}),
      ...(spec.voicesPathSuffix ? { voicesUrl: `${appBaseHttp}${spec.voicesPathSuffix}` } : {}),
      ...(minted ? { token: minted.token } : {}),
      ...(minted?.expiresAt ? { expiresAt: minted.expiresAt } : {}),
    };

    return c.json({ session }, 200, noStore);
  });

  app.post("/api/voice/claude/turn", async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const body = raw as Record<string, unknown>;
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new HttpError(400, '"messages" must be a non-empty array');
    }
    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    for (const item of body.messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new HttpError(400, 'each message must be an object with "role" and "content"');
      }
      const rec = item as Record<string, unknown>;
      if (rec.role !== "user" && rec.role !== "assistant") {
        throw new HttpError(400, 'message "role" must be "user" or "assistant"');
      }
      if (typeof rec.content !== "string" || rec.content.trim().length === 0) {
        throw new HttpError(400, 'message "content" must be a non-empty string');
      }
      messages.push({ role: rec.role, content: rec.content });
    }

    let system: string | undefined;
    if (body.system !== undefined && body.system !== null) {
      if (typeof body.system !== "string") {
        throw new HttpError(400, '"system" must be a string');
      }
      const trimmedSystem = body.system.trim();
      if (trimmedSystem.length > 0) {
        system = trimmedSystem;
      }
    }

    let resolvedModel = "claude-sonnet-5-5";
    if (body.model !== undefined && body.model !== null) {
      if (typeof body.model !== "string") {
        throw new HttpError(400, "invalid model");
      }
      const trimmedModel = body.model.trim();
      if (trimmedModel.length > 0 && trimmedModel !== "claude-voice") {
        resolvedModel = validateModelName(trimmedModel);
      }
    }

    const [admin, proxyUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
    ]);
    if (!admin || !proxyUrl) {
      throw new HttpError(503, "gateway admin or proxy URL is not configured for voice sessions");
    }

    const chosen = await resolveDedicatedVoiceApp(admin, "claude", fetchImpl);
    const { token } = await mintInstanceToken(admin, chosen.name, fetchImpl);
    const messagesUrl = `${proxyUrl}/${encodeURIComponent(chosen.name)}/v1/messages?beta=true`;
    const systemBlocks: Array<{ type: "text"; text: string }> = [
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
      ...(system ? [{ type: "text" as const, text: system }] : []),
    ];

    let upstream: Response;
    try {
      upstream = await fetchImpl(messagesUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
          "user-agent": "claude-cli/2.1.100 (external, cli)",
          "x-app": "cli",
        },
        body: JSON.stringify({
          model: resolvedModel,
          max_tokens: 1024,
          stream: true,
          system: systemBlocks,
          messages,
        }),
        signal: c.req.raw.signal,
        redirect: "error",
      });
    } catch (err) {
      if (c.req.raw.signal.aborted) {
        throw new HttpError(499, "voice turn aborted");
      }
      const detail = err instanceof Error && err.message.trim() ? `: ${err.message.trim().slice(0, 160)}` : "";
      throw new HttpError(502, `gateway Claude messages endpoint unreachable${detail}`);
    }

    if (!upstream.ok) {
      const rawErr = await upstream.text().catch(() => "");
      let detail = "";
      try {
        const parsed = JSON.parse(rawErr) as { error?: { message?: unknown } | string; message?: unknown };
        const msg =
          typeof parsed?.error === "object" && parsed.error && typeof parsed.error.message === "string"
            ? parsed.error.message
            : typeof parsed?.error === "string"
              ? parsed.error
              : typeof parsed?.message === "string"
                ? parsed.message
                : "";
        detail = msg
          .replaceAll(token, "[redacted]")
          .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
          .trim()
          .slice(0, 200);
      } catch {
        detail = "";
      }
      throw new HttpError(
        502,
        detail
          ? `gateway Claude turn failed (${upstream.status}): ${detail}`
          : `gateway Claude turn failed (${upstream.status})`,
      );
    }

    const upstreamBody = upstream.body;
    if (!upstreamBody) {
      throw new HttpError(502, "gateway Claude turn returned an empty response stream");
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const sseFrame = (event: string, data: Record<string, unknown>): Uint8Array =>
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const reader = upstreamBody.getReader();
        let buffer = "";
        let finished = false;
        let errored = false;

        const emitEventBlock = (block: string): void => {
          const lines = block.split(/\r?\n/);
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
          if (dataLines.length === 0) return;
          const payloadStr = dataLines.join("\n").trim();
          if (!payloadStr || payloadStr === "[DONE]") return;
          let parsed: Record<string, unknown>;
          try {
            const val = JSON.parse(payloadStr) as unknown;
            if (!val || typeof val !== "object" || Array.isArray(val)) return;
            parsed = val as Record<string, unknown>;
          } catch {
            return;
          }
          const type = typeof parsed.type === "string" ? parsed.type : "";
          if (type === "content_block_delta") {
            const delta = parsed.delta as Record<string, unknown> | undefined;
            if (delta && delta.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
              controller.enqueue(sseFrame("delta", { text: delta.text }));
            }
          } else if (type === "error") {
            const errObj = parsed.error as Record<string, unknown> | undefined;
            const message =
              typeof errObj?.message === "string" && errObj.message.trim()
                ? errObj.message.trim().slice(0, 240)
                : typeof parsed.message === "string" && parsed.message.trim()
                  ? parsed.message.trim().slice(0, 240)
                  : "Claude stream error";
            errored = true;
            controller.enqueue(sseFrame("error", { message }));
          } else if (type === "message_stop") {
            finished = true;
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              buffer += decoder.decode(value, { stream: true });
              let sepIdx = buffer.search(/\r?\n\r?\n/);
              while (sepIdx !== -1) {
                const block = buffer.slice(0, sepIdx);
                const match = /\r?\n\r?\n/.exec(buffer.slice(sepIdx));
                buffer = buffer.slice(sepIdx + (match ? match[0].length : 2));
                emitEventBlock(block);
                if (errored) break;
                sepIdx = buffer.search(/\r?\n\r?\n/);
              }
              if (errored) break;
            }
          }
          buffer += decoder.decode();
          if (!errored && buffer.trim().length > 0) {
            emitEventBlock(buffer);
          }
          if (!errored) {
            controller.enqueue(sseFrame("done", {}));
            finished = true;
          }
        } catch (err) {
          if (!c.req.raw.signal.aborted && !finished && !errored) {
            const message =
              err instanceof Error && err.message.trim()
                ? err.message.trim().slice(0, 240)
                : "Claude stream interrupted";
            try {
              controller.enqueue(sseFrame("error", { message }));
            } catch {
              // stream already closed
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      },
      async cancel() {
        try {
          await upstreamBody.cancel();
        } catch {
          // ignore
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
      },
    });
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
    const voice = normalizeVoiceForProvider(
      "codex",
      typeof body.voice === "string" && body.voice.trim()
        ? validateSafeIdentifier(body.voice, "voice")
        : spec.defaultVoice,
    );
    const [admin, proxyUrl] = await Promise.all([
      (deps.adminConfig ?? gatewayAdminConfig)({ secretsPath: deps.secretsPath }),
      resolveProxyUrl(deps),
    ]);
    if (!admin || !proxyUrl) {
      throw new HttpError(503, "gateway admin or proxy URL is not configured for voice sessions");
    }
    // Legacy caller-supplied `body.app` overrides are silently ignored: voice calls always use the dedicated app.
    const chosen = await resolveDedicatedVoiceApp(admin, "codex", fetchImpl);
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

  let agentsStore: VoiceAgentsStore | undefined;
  const getAgentsStore = (): VoiceAgentsStore => {
    if (!agentsStore) {
      agentsStore = createVoiceAgentsStore({
        store: deps.agentsStore,
        sql: deps.agentsSql,
        filePath: deps.agentsFilePath,
        env: deps.env,
        ha: deps.ha,
      });
    }
    return agentsStore;
  };

  const parseAgentBody = (raw: unknown, forcedId?: string): VoiceAgentInput => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const body = raw as Record<string, unknown>;
    if (!isVoiceProvider(body.provider)) {
      throw new HttpError(400, '"provider" must be one of: grok, gemini, codex, claude, personaplex');
    }
    const spec = VOICE_PROVIDER_MAP.get(body.provider)!;
    let rawId: string;
    if (forcedId !== undefined) {
      rawId = forcedId;
    } else if (body.id === undefined || body.id === null) {
      rawId = `agent-${spec.id}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    } else if (typeof body.id !== "string") {
      throw new HttpError(400, "invalid id");
    } else {
      const trimmed = body.id.trim();
      rawId = trimmed.length > 0 ? trimmed : `agent-${spec.id}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    }
    let model: string;
    if (body.model === undefined || body.model === null) {
      model = spec.defaultModel;
    } else if (typeof body.model !== "string") {
      throw new HttpError(400, "invalid model");
    } else {
      const trimmed = body.model.trim();
      model = trimmed.length > 0 ? trimmed : spec.defaultModel;
    }
    let voice: string;
    if (body.voice === undefined || body.voice === null) {
      voice = normalizeVoiceForProvider(spec.id, spec.defaultVoice);
    } else if (typeof body.voice !== "string") {
      throw new HttpError(400, "invalid voice");
    } else {
      const trimmed = body.voice.trim();
      voice = normalizeVoiceForProvider(spec.id, trimmed.length > 0 ? trimmed : spec.defaultVoice);
    }
    const candidate: Record<string, unknown> = {
      id: rawId,
      name: body.name,
      provider: spec.id,
      model,
      voice,
    };
    if (body.paletteId !== undefined) candidate.paletteId = body.paletteId;
    if (body.customPrompt !== undefined) candidate.customPrompt = body.customPrompt;
    if (body.systemPrompt !== undefined) candidate.systemPrompt = body.systemPrompt;
    if (body.color !== undefined) candidate.color = body.color;
    if (body.t3EnvironmentId !== undefined) candidate.t3EnvironmentId = body.t3EnvironmentId;
    if (body.t3ThreadId !== undefined) candidate.t3ThreadId = body.t3ThreadId;
    if (body.team !== undefined) candidate.team = body.team;
    if (body.tags !== undefined) candidate.tags = body.tags;
    if (body.textModel !== undefined) candidate.textModel = body.textModel;
    if (body.textProviderInstanceId !== undefined) candidate.textProviderInstanceId = body.textProviderInstanceId;
    if (body.textOptions !== undefined) candidate.textOptions = body.textOptions;
    if (body.toolboxes !== undefined) candidate.toolboxes = body.toolboxes;
    if (body.metadata !== undefined) {
      if (
        body.metadata !== null &&
        (typeof body.metadata !== "object" || Array.isArray(body.metadata))
      ) {
        throw new HttpError(400, "invalid metadata");
      }
      candidate.metadata = body.metadata;
    }
    if (body.role !== undefined && body.role !== null) {
      if (typeof body.role !== "string" || body.role.includes("\x00") || body.role.trim().length > 160) {
        throw new HttpError(400, "invalid role");
      }
      const trimmedRole = body.role.trim();
      const baseMeta =
        candidate.metadata && typeof candidate.metadata === "object" && !Array.isArray(candidate.metadata)
          ? { ...(candidate.metadata as Record<string, unknown>) }
          : {};
      if (trimmedRole.length > 0) {
        baseMeta.role = trimmedRole;
      } else {
        delete baseMeta.role;
      }
      candidate.metadata = baseMeta;
    }
    if (body.sortOrder !== undefined) candidate.sortOrder = body.sortOrder;
    return normalizeVoiceAgentInput(candidate as unknown as VoiceAgentInput);
  };

  const filterAgents = (
    agents: readonly VoiceAgentRecord[],
    query: { team?: string; tag?: string; q?: string },
  ): VoiceAgentRecord[] => {
    const teamFilter = query.team?.trim().toLowerCase();
    const tagFilter = query.tag?.trim().toLowerCase();
    const qFilter = query.q?.trim().toLowerCase();
    return agents.filter((agent) => {
      if (teamFilter && (agent.team?.trim().toLowerCase() ?? "") !== teamFilter) {
        return false;
      }
      if (tagFilter && !agent.tags.some((t) => t.trim().toLowerCase() === tagFilter)) {
        return false;
      }
      if (qFilter) {
        const role = typeof agent.metadata?.role === "string" ? agent.metadata.role : "";
        const haystacks = [agent.name, role, agent.team ?? ""];
        if (!haystacks.some((h) => h.toLowerCase().includes(qFilter))) {
          return false;
        }
      }
      return true;
    });
  };

  const resolveAgentByIdOrName = (
    agents: readonly VoiceAgentRecord[],
    rawIdOrName: string,
  ): VoiceAgentRecord => {
    const trimmed = rawIdOrName.trim();
    if (!trimmed || trimmed.includes("\x00") || trimmed.length > 160) {
      throw new HttpError(400, "invalid agent identifier");
    }
    const exactId = agents.find((a) => a.id === trimmed);
    if (exactId) return exactId;
    const lower = trimmed.toLowerCase();
    const nameMatches = agents.filter((a) => a.name.trim().toLowerCase() === lower);
    if (nameMatches.length === 1) return nameMatches[0]!;
    if (nameMatches.length > 1) {
      const ids = nameMatches.map((a) => a.id).join(", ");
      throw new HttpError(409, `ambiguous agent name "${trimmed}"; matches ids: ${ids}`);
    }
    throw new HttpError(404, `agent "${trimmed}" not found`);
  };

  const runStoreOp = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(503, "voice agents store unavailable");
    }
  };

  const handleListAgents = async (c: {
    req: { query(key: string): string | undefined };
    json: (body: unknown, status?: 200, headers?: Record<string, string>) => Response;
  }) => {
    const store = getAgentsStore();
    const allAgents = await runStoreOp(() => store.listVoiceAgents());
    const seeded =
      allAgents.length > 0 || (store.isSeeded ? await runStoreOp(() => store.isSeeded!()) : false);
    const agents = filterAgents(allAgents, {
      team: c.req.query("team"),
      tag: c.req.query("tag"),
      q: c.req.query("q"),
    });
    return c.json({ agents, seeded, backend: store.backend }, 200, noStore);
  };

  const handleCreateAgent = async (c: {
    req: { json(): Promise<unknown> };
    json: (body: unknown, status?: 201, headers?: Record<string, string>) => Response;
  }) => {
    const raw = await c.req.json().catch(() => undefined);
    const input = parseAgentBody(raw);
    const store = getAgentsStore();
    const agent = await runStoreOp(() => store.upsertVoiceAgent(input));
    return c.json({ agent }, 201, noStore);
  };

  const handleUpdateAgent = async (c: {
    req: { param(name: string): string; json(): Promise<unknown> };
    json: (body: unknown, status?: 200, headers?: Record<string, string>) => Response;
  }) => {
    const id = validateSafeIdentifier(c.req.param("id"), "id");
    const raw = await c.req.json().catch(() => undefined);
    const input = parseAgentBody(raw, id);
    const store = getAgentsStore();
    const agent = await runStoreOp(() => store.upsertVoiceAgent(input));
    return c.json({ agent }, 200, noStore);
  };

  const handleDeleteAgent = async (c: {
    req: { param(name: string): string };
    json: (body: unknown, status?: 200, headers?: Record<string, string>) => Response;
  }) => {
    const id = validateSafeIdentifier(c.req.param("id"), "id");
    const store = getAgentsStore();
    const deleted = await runStoreOp(() => store.deleteVoiceAgent(id));
    return c.json({ ok: true as const, deleted }, 200, noStore);
  };

  app.get("/api/voice/agents", handleListAgents);
  app.post("/api/voice/agents", handleCreateAgent);
  app.put("/api/voice/agents/:id", handleUpdateAgent);
  app.delete("/api/voice/agents/:id", handleDeleteAgent);

  // Portable shared agent registry aliases (usable by both /voice and T3 threads / Ergon).
  app.get("/api/agents", handleListAgents);
  app.get("/api/agents/export", async (c) => {
    const store = getAgentsStore();
    const allAgents = await runStoreOp(() => store.listVoiceAgents());
    const agents = filterAgents(allAgents, {
      team: c.req.query("team"),
      tag: c.req.query("tag"),
      q: c.req.query("q"),
    });
    return c.json(
      {
        schemaVersion: 1 as const,
        exportedAt: new Date().toISOString(),
        agents,
      },
      200,
      noStore,
    );
  });
  app.get("/api/agents/:idOrName", async (c) => {
    const store = getAgentsStore();
    const allAgents = await runStoreOp(() => store.listVoiceAgents());
    const agent = resolveAgentByIdOrName(allAgents, c.req.param("idOrName"));
    return c.json({ agent }, 200, noStore);
  });
  app.post("/api/agents", handleCreateAgent);
  app.put("/api/agents/:id", handleUpdateAgent);
  app.delete("/api/agents/:id", handleDeleteAgent);

  let roomStore: VoiceRoomStore | undefined;
  const getRoomStore = (): VoiceRoomStore => {
    if (!roomStore) {
      roomStore = createVoiceRoomStore({
        store: deps.roomStore,
        sql: deps.roomSql,
        filePath: deps.roomFilePath,
        env: deps.env,
        ha: deps.ha,
      });
    }
    return roomStore;
  };

  const runRoomStoreOp = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(503, "voice room store unavailable");
    }
  };

  app.get("/api/voice/rooms/:roomId", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const rawAfterSeq = c.req.query("afterSeq");
    const rawLimit = c.req.query("limit");
    let afterSeq: number | undefined;
    if (rawAfterSeq !== undefined && rawAfterSeq.trim().length > 0) {
      afterSeq = parseStrictNonNegativeInt32(rawAfterSeq, "afterSeq", 0);
    }
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit.trim().length > 0) {
      limit = parseStrictNonNegativeInt32(rawLimit, "limit", 1);
    }
    const store = getRoomStore();
    const room = await runRoomStoreOp(() => store.getRoomCheckpoint(roomId, { afterSeq, limit }));
    return c.json({ room, backend: store.backend }, 200, noStore);
  });

  app.post("/api/voice/rooms/:roomId/turns", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const body = raw as Record<string, unknown>;
    if (body.playedAudioMs !== undefined && body.playedAudioMs !== null) {
      if (
        typeof body.playedAudioMs !== "number" ||
        !Number.isInteger(body.playedAudioMs) ||
        body.playedAudioMs < 0 ||
        body.playedAudioMs > MAX_INT32
      ) {
        throw new HttpError(400, 'invalid "playedAudioMs"');
      }
    }
    const store = getRoomStore();
    const result = await runRoomStoreOp(() =>
      store.appendTurn(roomId, raw as VoiceRoomTurnInput),
    );
    return c.json(
      {
        seq: result.seq,
        turn: result.turn,
        room: result.checkpoint,
      },
      201,
      noStore,
    );
  });

  app.delete("/api/voice/rooms/:roomId", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const store = getRoomStore();
    const { cleared } = await runRoomStoreOp(() => store.clearRoom(roomId));
    return c.json({ ok: true as const, cleared }, 200, noStore);
  });

  app.post("/api/voice/rooms/:roomId/archive", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const raw = await c.req.json().catch(() => ({}));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const rawTitle = (raw as Record<string, unknown>).title;
    if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== "string") {
      throw new HttpError(400, "invalid title");
    }
    const store = getRoomStore();
    const result = await runRoomStoreOp(() =>
      store.archiveRoom(roomId, { title: typeof rawTitle === "string" ? rawTitle : undefined }),
    );
    return c.json({ ok: true as const, archive: result.archive, room: result.checkpoint }, 200, noStore);
  });

  app.get("/api/voice/rooms/:roomId/archives", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const store = getRoomStore();
    const archives = await runRoomStoreOp(() => store.listArchives(roomId));
    return c.json({ archives, backend: store.backend }, 200, noStore);
  });

  app.get("/api/voice/rooms/:roomId/archives/:archiveId", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const archiveId = c.req.param("archiveId");
    const store = getRoomStore();
    const archive = await runRoomStoreOp(() => store.getArchive(roomId, archiveId));
    return c.json({ archive }, 200, noStore);
  });

  app.patch("/api/voice/rooms/:roomId/archives/:archiveId", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const archiveId = c.req.param("archiveId");
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const store = getRoomStore();
    const archive = await runRoomStoreOp(() =>
      store.renameArchive(roomId, archiveId, (raw as Record<string, unknown>).title),
    );
    return c.json({ archive }, 200, noStore);
  });

  app.delete("/api/voice/rooms/:roomId/archives/:archiveId", async (c) => {
    const roomId = validateVoiceRoomId(c.req.param("roomId"));
    const archiveId = c.req.param("archiveId");
    const store = getRoomStore();
    const { deleted } = await runRoomStoreOp(() => store.deleteArchive(roomId, archiveId));
    return c.json({ ok: true as const, deleted }, 200, noStore);
  });

  const webDeps: VoiceWebDeps = {
    ...(deps.web?.fetch !== undefined
      ? { fetch: deps.web.fetch }
      : deps.fetch !== undefined
        ? { fetch: deps.fetch }
        : {}),
    ...(deps.web?.lookup !== undefined ? { lookup: deps.web.lookup } : {}),
    env: deps.web?.env ?? deps.env,
    ha: deps.web?.ha ?? deps.ha,
    ...(deps.web?.searchUrl !== undefined ? { searchUrl: deps.web.searchUrl } : {}),
    ...(deps.web?.searchTimeoutMs !== undefined ? { searchTimeoutMs: deps.web.searchTimeoutMs } : {}),
    ...(deps.web?.fetchTimeoutMs !== undefined ? { fetchTimeoutMs: deps.web.fetchTimeoutMs } : {}),
    ...(deps.web?.maxFetchBytes !== undefined ? { maxFetchBytes: deps.web.maxFetchBytes } : {}),
  };

  app.post("/api/voice/web/search", async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const result = await searchVoiceWeb(raw as VoiceWebSearchInput, webDeps);
    return c.json(result, 200, noStore);
  });

  app.post("/api/voice/web/fetch", async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const result = await fetchVoiceWebPage(raw as VoiceWebFetchInput, webDeps);
    return c.json(result, 200, noStore);
  });

  app.post("/api/voice/tools/invoke", async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(400, "request body must be a JSON object");
    }
    const result = await invokeVoiceToolBridge(raw, {
      fetch: fetchImpl,
      env: deps.env,
      timeoutMs: deps.toolBridgeTimeoutMs,
      getAgentsStore,
    });
    return c.json(result, 200, noStore);
  });
}
