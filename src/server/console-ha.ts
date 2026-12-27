import { HttpError } from "./types.ts";
import { decryptFile, parseStoreKey } from "../gateway/home-store.ts";
import { parseIdentitiesFile } from "../identities/store.ts";
import { registryStorePath } from "./gateway-registry.ts";

export function consoleHaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AIS_CONSOLE_HA === "1";
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new HttpError(503, `${name} is required in console HA mode`);
  return value;
}

function httpBase(value: string, name: string): string {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new HttpError(503, `${name} must be an HTTP base URL without credentials, query or fragment`);
  }
}

function bearer(value: string, name: string): string {
  if (!/^[\x21-\x7e]+$/.test(value)) throw new HttpError(503, `${name} must be a valid bearer token`);
  return value;
}

function consoleBearer(value: string, name: string): string {
  if (value.length < 32) throw new HttpError(503, `${name} must have at least 32 characters`);
  return bearer(value, name);
}

export function consoleStoreSettings(env: NodeJS.ProcessEnv) {
  const url = httpBase(required(env, "AIS_GATEWAY_ADMIN_URL"), "AIS_GATEWAY_ADMIN_URL");
  const token = bearer(required(env, "AIS_GATEWAY_ADMIN_TOKEN"), "AIS_GATEWAY_ADMIN_TOKEN");
  const rawKey = required(env, "AIS_GATEWAY_STORE_KEY");
  try {
    return { url, token, key: parseStoreKey(rawKey) };
  } catch {
    throw new HttpError(503, "AIS_GATEWAY_STORE_KEY must decode to 32 bytes");
  }
}

interface HostDispatch {
  url: string;
  token: string;
}

export interface ConsoleHostReceiver {
  hostname: string;
  port: number;
  token: string;
}

export function consoleHostReceiver(env: NodeJS.ProcessEnv = process.env): ConsoleHostReceiver | undefined {
  if (!env.AIS_CONSOLE_HOST_TOKEN) return undefined;
  const url = new URL(httpBase(required(env, "AIS_CONSOLE_HOST_URL"), "AIS_CONSOLE_HOST_URL"));
  return {
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
    token: bearer(required(env, "AIS_CONSOLE_HOST_TOKEN"), "AIS_CONSOLE_HOST_TOKEN"),
  };
}

export interface ConsoleHa {
  storeSettings: () => ReturnType<typeof consoleStoreSettings>;
  token: string;
  previousToken?: string;
  host?: HostDispatch;
}

export function consoleHaConfig(env: NodeJS.ProcessEnv = process.env): ConsoleHa | undefined {
  if (!consoleHaEnabled(env)) return undefined;
  const storeSettings = () => consoleStoreSettings(env);
  const admin = storeSettings();
  const token = consoleBearer(required(env, "AIS_CONSOLE_TOKEN"), "AIS_CONSOLE_TOKEN");
  const previous = env.AIS_CONSOLE_PREVIOUS_TOKEN?.trim();
  const previousToken = previous ? consoleBearer(previous, "AIS_CONSOLE_PREVIOUS_TOKEN") : undefined;
  const host = env.AIS_CONSOLE_HOST_DISPATCH === "1" ? {
    url: httpBase(required(env, "AIS_CONSOLE_HOST_URL"), "AIS_CONSOLE_HOST_URL"),
    token: bearer(required(env, "AIS_CONSOLE_HOST_TOKEN"), "AIS_CONSOLE_HOST_TOKEN"),
  } : undefined;
  // The dedicated product route token counts only when it is a usable credential (set and at least 32 characters).
  const routeToken = env.AIS_CONSOLE_PRODUCT_APPS_TOKEN;
  const route = routeToken !== undefined && routeToken.length >= 32 ? routeToken : undefined;
  if (new Set([admin.token, token, ...(previousToken ? [previousToken] : []), ...(host ? [host.token] : []), ...(route ? [route] : [])]).size
      !== 2 + Number(!!previousToken) + Number(!!host) + Number(!!route)) {
    throw new HttpError(503, "console, previous console, gateway admin, host and product route bearer tokens must be distinct");
  }
  return { storeSettings, token, ...(previousToken ? { previousToken } : {}), ...(host ? { host } : {}) };
}

export function mutationMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD";
}

interface HostRoute {
  method: "GET" | "POST" | "PUT";
  path: RegExp;
  needsEnsurer?: boolean;
}

/** Keep both sides of the interim dispatch on the same method and path allowlist. */
const HOST_ROUTES: readonly HostRoute[] = [
  { method: "PUT", path: /^\/api\/gateway\/pools\/[^/]+\/[^/]+\/members\/[^/]+$/, needsEnsurer: true },
  { method: "GET", path: /^\/api\/gateway\/apps$/ },
  { method: "POST", path: /^\/api\/auth\/subq-key$/, needsEnsurer: true },
  { method: "GET", path: /^\/api\/push$/ },
  { method: "POST", path: /^\/api\/push\/reset-expiry\/check$/ },
  { method: "GET", path: /^\/api\/widgets\/(?:claude-swap|spend-guard)$/ },
];

export function consoleHostRoute(method: string, path: string): HostRoute | undefined {
  return HOST_ROUTES.find((route) => route.method === method && route.path.test(path));
}

export function consoleHostUnavailable(): Response {
  return Response.json({
    code: "host_unavailable",
    error: "This action needs the host service. The host service is unavailable.",
  }, { status: 503, headers: { "cache-control": "no-store" } });
}

export async function dispatchConsoleHost(request: Request, host: HostDispatch): Promise<Response> {
  const url = new URL(request.url);
  const route = consoleHostRoute(request.method, url.pathname);
  if (!route) return consoleHostUnavailable();

  const headers = new Headers({ authorization: `Bearer ${host.token}` });
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const write = mutationMethod(request.method);
  if (write) headers.set("x-ais-console", "1");
  try {
    // One dispatch per request. A connection failure can leave a write in progress at the host.
    const response = await fetch(`${host.url}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "error",
      keepalive: false,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(45_000)]),
    });
    const responseHeaders = new Headers({ "cache-control": "no-store" });
    const type = response.headers.get("content-type");
    if (type) responseHeaders.set("content-type", type);
    // Read the write result before sending headers so a lost response has a clear outcome.
    const body = write && response.body ? await response.arrayBuffer() : response.body;
    return new Response(body, { status: response.status, headers: responseHeaders });
  } catch {
    return write ? Response.json({
      error: "The host write result is unknown. Check the result before you try again.",
      code: "outcome_unknown",
    }, { status: 504, headers: { "cache-control": "no-store" } }) : consoleHostUnavailable();
  }
}

/** GET routes whose data sources run on the portable replica. */
export const CONSOLE_HA_READ_ROUTES = [
  "/api/status",
  "/api/processes",
  "/api/dashboard/concurrency",
  "/api/browsers",
  "/api/identities",
  "/api/events",
  "/api/limits",
  "/api/pools/usage",
  "/api/limits/auto-reset",
  "/api/limits/:provider/auto-reset",
  "/api/limits/pools/:tool/:pool",
  "/api/logs/resets",
  "/api/gateway/usage",
  "/api/models",
  "/api/models/:id",
  "/api/pricing",
  "/api/usage",
  "/api/usage/series",
  "/api/usage/breakdown/series",
  "/api/usage/projects",
  "/api/usage/projects/sessions",
  "/api/sessions/gateway",
  "/api/sessions/tree",
  "/api/sessions/transcript",
  "/api/transcripts/status",
  "/api/transcripts/sessions",
  "/api/transcripts/transcript",
  "/api/transcripts/part",
  "/api/transcripts/raw",
  "/api/auth",
  "/api/auth/refresh",
  "/api/auth/refresh-attempts",
  "/api/widgets",
  "/api/widgets/:id",
  "/api/voice/config",
  "/api/voice/codex/voices",
  "/api/voice/t3/environments",
  "/api/voice/t3/projects",
  "/api/voice/t3/threads",
  "/api/voice/t3/threads/:id",
  "/api/voice/agents",
  "/api/agents",
  "/api/agents/export",
  "/api/agents/:id",
  "/api/voice/rooms/:roomId",
  "/api/voice/rooms/:roomId/archives",
  "/api/voice/rooms/:roomId/archives/:archiveId",
] as const;

const readPaths = new RegExp(`^(?:${CONSOLE_HA_READ_ROUTES.map((route) => route.replace(/:\w+/g, "[^/]+")).join("|")})$`);

/** Admit routes as their shared sources are wired. Every other route stays closed on the portable tier. */
export function consoleHaRoute(method: string, path: string): boolean {
  if (!mutationMethod(method)) {
    return readPaths.test(path);
  }
  if (method === "POST") {
    return /^\/api\/identities\/[^/]+(?:\/[^/]+\/(?:retire|unretire|directories|aliases))?$/.test(path) ||
      /^\/api\/gateway\/identities\/[^/]+$/.test(path) ||
      path === "/api/gateway/apps/product" ||
      /^\/api\/auth\/(?:zai-key|bedrock-key|kimi-refresh|refresh)$/.test(path) ||
      path === "/api/voice/session" ||
      path === "/api/voice/codex/offer" ||
      path === "/api/voice/t3/threads" ||
      /^\/api\/voice\/t3\/threads\/[^/]+\/send$/.test(path) ||
      path === "/api/voice/agents" ||
      path === "/api/agents" ||
      /^\/api\/voice\/rooms\/[^/]+\/(?:turns|archive)$/.test(path) ||
      path === "/api/voice/web/search" ||
      path === "/api/voice/web/fetch" ||
      path === "/api/voice/tools/invoke";
  }
  if (method === "PUT") {
    return (
      /^\/api\/voice\/agents\/[^/]+$/.test(path) ||
      (/^\/api\/agents\/[^/]+$/.test(path) && path !== "/api/agents/export")
    );
  }
  if (method === "PATCH") {
    return /^\/api\/identities\/[^/]+\/[^/]+$/.test(path) || /^\/api\/voice\/rooms\/[^/]+\/archives\/[^/]+$/.test(path);
  }
  return (
    method === "DELETE" &&
    (/^\/api\/identities\/[^/]+\/[^/]+(?:\/(?:directories|aliases))?$/.test(path) ||
      /^\/api\/voice\/agents\/[^/]+$/.test(path) ||
      (/^\/api\/agents\/[^/]+$/.test(path) && path !== "/api/agents/export") ||
      /^\/api\/voice\/rooms\/[^/]+$/.test(path) ||
      /^\/api\/voice\/rooms\/[^/]+\/archives\/[^/]+$/.test(path))
  );
}

/** Exercise the real read API without reading home or changing a row. A new store can be empty. */
export function consoleHaStoreProbe(ha: ConsoleHa, doFetch = fetch): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const paths = (["claude", "codex", "gemini"] as const).map(registryStorePath);
  const probe = async (settings: ReturnType<ConsoleHa["storeSettings"]>) => {
    try {
      const response = await doFetch(`${settings.url}/store/files/read`, {
        method: "POST",
        headers: { authorization: `Bearer ${settings.token}`, "content-type": "application/json" },
        body: JSON.stringify({ paths }),
        redirect: "error",
        signal: AbortSignal.timeout(2_500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const { files } = await response.json() as { files?: { path: string; cipher: string }[] };
      if (!Array.isArray(files)) throw new Error();
      for (const row of files) {
        if (!paths.includes(row.path) || typeof row.cipher !== "string") throw new Error();
        const content = decryptFile(settings.key, row.path, Buffer.from(row.cipher, "base64"));
        parseIdentitiesFile(JSON.parse(content.toString("utf8")));
      }
    } catch {
      throw new HttpError(503, "the console gateway store is unavailable");
    }
  };
  return async () => {
    const settings = ha.storeSettings();
    pending ??= probe(settings).finally(() => { pending = undefined; });
    await pending;
  };
}
