import type { GatewayDeps } from "./app.ts";
import { providerError } from "./errors.ts";
import { adapterFor } from "./providers/index.ts";
import { upstreamHeaders } from "./app.ts";
import { personaplexBase } from "./providers/basalt.ts";
import { CODEX_UPSTREAM_BASE } from "./providers/codex.ts";
import { GROK_CHAT_PROXY_BASE, GROK_XAI_BASE } from "./providers/grok.ts";
import { GROKBUILD_BACKEND_BASE, GROKBUILD_CATALOG_BASE } from "./providers/grokbuild.ts";
import { KIMI_ANTHROPIC_BASE } from "./providers/kimi.ts";
import { allowedMembers, memberUsages, utilisationOf } from "./select.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "./types.ts";
import { GEMINI_DAILY_BASE, GEMINI_LIST_METHOD, parseGeminiListPath } from "./gemini-wire.ts";
import { classifySurface, type SurfaceRefusal } from "./gemini-surface.ts";
import { codexGatewayAccountId } from "../identities/codex-gateway-home.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";

/**
 * Routes that are not a plain "app prefix, then the same path on the provider" pass-through.
 *
 * - `upstream`: the request is forwarded (same credential, pool, failover, ledger and metrics as a chat call) but to a
 *   different provider URL than the pass-through would build. `side` marks a call that is not a model call: an
 *   app's model allowlist does not apply to it, and its 401/429/402/403 answers are passed through untouched (no forced login
 *   refresh, no pool hold or failover), so an unverified side route can never disable a login chat calls depend on. The
 *   daily token cap still applies, and these calls
 *   are also counted per app against AIS_GATEWAY_SIDE_DAILY_LIMIT requests a day when that is set (no token rows are invented for them).
 * - `serve`: the gateway answers itself from its own pool state (a pinned app gets PIN_FORWARD's provider answer instead).
 * - `account`: see AccountOp.
 *
 * Sources for the provider paths:
 * - models: Anthropic `/v1/models`; Codex `<backend-api/codex>/models` (what the codex CLI calls); the OpenAI-style bases
 *   of kimi, zai, grok and opencode all expose `/models` under their base.
 * - grok: two upstream hosts (grokHostOf). A bare app path goes to the chat proxy, as before. An app path under `/xai/`
 *   goes to the xAI API, and one under `/cli-chat-proxy/` to the chat proxy. There, `GET /models` is the pool list of that
 *   host, `POST /tokenize-text` is a side call, and a POST of `/responses` or `/chat/completions` is a
 *   model call. `GET /xai/v1/api-key` is served synthetically (`grok-api-key`) because xAI's `/v1/api-key` rejects OIDC
 *   tokens and `grok` probes it with a 400 ms timeout during ACP `initialize`. Source: the capture of grok 1.0.79 (docs/agents/tools-grok-kimi.md).
 * - kimi search and fetch: `<coding/v1>/search` and `<coding/v1>/fetch`, the services kimi-cli's SearchWeb and FetchURL
 *   tools call with the same OAuth bearer. Not proven live from this host (no kimi-cli installed): Task 9 style TODO.
 * - speech to text: ChatGPT's `backend-api/transcribe`, the endpoint behind ChatGPT dictation for a ChatGPT login (multipart
 *   audio, bytes passed through untouched). Named from memory of the ChatGPT backend, not present in the installed codex
 *   0.145 binary, and not proven live.
 * - Codex reset credits: `/wham/rate-limit-reset-credits` (also `/api/codex/...`). Pinned apps forward this route to
 *   upstream (`PIN_FORWARD`). Pool apps sum `available_count` across allowed members because a pool has no single
 *   upstream account.
 * - Codex accounts check: `/wham/accounts/check` (also `/accounts/check[/<version>]`), which codex 0.167 calls on `account/read`
 *   ("workspace routing discovery") and requires to list the selected workspace, i.e. the placeholder login's `ais-<app>` id.
 *   Forwarded with the member's login it would list real workspaces, so the gateway serves a one-workspace answer built from
 *   the app alone, for pool and pinned apps alike (no upstream call, no member data). That holds for the placeholder caller
 *   only: any other caller under `/backend-api` (the ChatGPT app) is forwarded, see `chatgptCallerRoute`.
 * - Codex usage: `/wham/usage` (and `/api/codex/usage`), what codex 0.166 calls for `account/rateLimits/read` when its
 *   config sets `chatgpt_base_url` (T3 Code reads usage this way). Pinned apps forward this route to upstream
 *   (`PIN_FORWARD`). Pool apps serve the least-used member's polled windows because a pool has no single upstream
 *   account. Codex adds `/backend-api` to that base, so every codex served path is also accepted under `/backend-api`.
 *   Other `/backend-api/*` account paths forward to upstream with the member's login, except credential-minting paths
 *   which are denied with 403.
 */
export type Route =
  | { kind: "upstream"; url: string; side: boolean; /** Allow one locked 401 refresh and retry on this side route (e.g. speech-to-text and Grok speech routes). */ refreshOn401?: boolean; /** A model list: "list" the collection, "one" a single model. Every app gets the union over its allowed members (models-union.ts). A pin is a one-member pool. */ models?: "list" | "one"; /** The id of the one model asked for ("one" lists of a provider whose answer is cut from its list). */ modelId?: string }
  | { kind: "serve"; name: ServedName }
  | { kind: "account"; op: AccountOp; url: string; /** false: not counted against the daily side limit (telemetry and the like). */ count?: false }
  | { kind: "deny"; status: 403 | 404 | 426; /** A Gemini refusal: the family, slug and reason that the answer body names. */ refusal?: SurfaceRefusal };

/**
 * `account`: an account-feature request (usage, limits, reset credits, profile, plugins and the like). The gateway forwards it
 * to the provider with the REAL login of the member the app maps to (pin: that identity; pool: the member owning the resource,
 * else the one the pool would route to now), see account.ts. The member's token never reaches the client. Counted as a side call.
 * - `forward`: as is, to `url` (plus the query string).
 * - `claude-profile`: pool serves a synthetic profile from the app name (no upstream call, no member login), so each pool is its own account in a client such as T3 Code; pin SWR-caches the member's profile in KV.
 * - `claude-usage`: pin forwards; pool serves the windows and merges the chosen member's `cedar_ember` when asked for.
 * - `claude-org`: `/api/organizations/<org>/...`; the org is rewritten to the member's, and a reset redeem goes to the member owning the grant.
 * - `codex-consume`: spending a Codex reset credit through the app's authenticated member; admin spending pins a stored identity directly.
 */
export type AccountOp = "forward" | "claude-usage" | "claude-profile" | "claude-org" | "codex-consume";

export type ServedName = "codex-usage" | "codex-reset-credits" | "codex-accounts-check" | "claude-style-usage" | "claude-style-profile" | "app-style" | "grokbuild-exchange" | "grok-api-key";

/** The reserved meta path every app answers itself: `GET /<app>/ais/app`. No vendor API uses an `ais/` prefix, so it never shadows a vendor path. */
export const APP_STYLE_PATH = "/ais/app";
/** Response header that repeats the style of the app. */
export const APP_STYLE_HEADER = "x-ais-app-style";

/** Served names a pinned app gets forwarded to the provider instead (the real body of its one identity). */
export const PIN_FORWARD: Partial<Record<ServedName, string>> = {
  "codex-usage": "https://chatgpt.com/backend-api/wham/usage",
  "codex-reset-credits": "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
};

/**
 * Side and served requests an app may make per day, only when AIS_GATEWAY_SIDE_DAILY_LIMIT is set. Unset means no limit: the gateway
 * never invents its own caps, the provider's own answers decide (a default cap here once blocked Claude Code's /api/oauth calls for the
 * whole agent pool).
 */
export function sideDailyLimitFromEnv(env: Record<string, string | undefined> = process.env): number | undefined {
  const n = Number(env.AIS_GATEWAY_SIDE_DAILY_LIMIT ?? "");
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** Repeated slashes collapsed, so a rule and the path sent upstream agree ("/api//oauth" is "/api/oauth"). */
export function collapseSlashes(path: string): string {
  return path.replace(/\/{2,}/g, "/");
}

/** How long a codex reset-credit total is reused for one app. */
export const RESET_CREDITS_TTL_MS = 60_000;
const RESET_CREDITS_FAILURE_TTL_MS = 15_000;

/**
 * A path split into segments, each also in its normal form: repeatedly percent-decoded, `;params` dropped, lower-cased. Every
 * classification (what is account API, what is model traffic, what mints a credential) reads the normal form; what is sent
 * upstream is the original. Undefined: a segment cannot be decoded, decodes to a slash or backslash, or is a dot segment, so it
 * cannot be shown safe.
 */
export function normalisePath(path: string): { segs: string[]; nsegs: string[]; norm: string } | undefined {
  const segs = collapseSlashes(path).split("/");
  const nsegs: string[] = [];
  for (const seg of segs) {
    let p = seg;
    let settled = false;
    for (let i = 0; i < 6; i++) {
      let next: string;
      try {
        next = decodeURIComponent(p);
      } catch {
        return undefined;
      }
      if (next === p) {
        settled = true;
        break;
      }
      p = next;
    }
    if (!settled) return undefined;
    p = p.replace(/;.*$/, "").toLowerCase();
    if (/[/\\]/.test(p) || p === "." || p === "..") return undefined;
    nsegs.push(p);
  }
  return { segs, nsegs, norm: nsegs.join("/") };
}

/** Paths that would hand the app a durable credential of the member (API keys, long-lived or OAuth tokens): never forwarded. */
const CREDENTIAL_MINTING = /(?:^|\/)(?:create[_-]?api[_-]?key|api[_-]?keys?|oauth[_-]?tokens?|setup[_-]?tokens?|access[_-]?tokens?|create[_-]?token)(?:\/|$)|^\/api\/oauth\/(?:token|authorize)(?:\/|$)|\/oauth\/token(?:\/|$)/;

/**
 * Claude model traffic: the gateway's model path (allowlist where the body names a model, ledger, caps, pool hold and failover).
 * Every `/v1/*` path is model traffic (messages, batches, complete, sessions, ...) except `/v1/models` (a side route) and
 * `/v1/oauth*` (account). Everything outside `/v1/` on the Claude host is an account call.
 */
const CLAUDE_MODEL_PATH = /^\/v1\/(?!oauth(?:\/|$))/;
/** Telemetry-style Claude calls: forwarded and logged, but not counted against the daily side limit (a busy client must not lock itself out of usage, profile and redeem). */
const CLAUDE_UNCOUNTED = /^\/api\/(?:event_logging|claude_code|hello|eval)(?:\/|$)/;
/** Codex calls that run a model through the ChatGPT backend: cloud tasks and conversations (writes only; GET listings are account reads). */
const CODEX_MODEL_WRITE = /^\/(?:wham\/tasks(?:\/.*)?|conversation|f\/conversation)$/;

/** The index of the organisation uuid segment in `/api/organizations/<org>/...` or `/api/oauth/organizations/<org>/...` (normal form), else -1. */
export function orgSegmentIndex(nsegs: string[]): number {
  if (nsegs[1] !== "api") return -1;
  const at = nsegs[2] === "oauth" ? 4 : 3;
  return nsegs[at - 1] === "organizations" && nsegs[at] ? at : -1;
}

const CODEX_BACKEND = "https://chatgpt.com/backend-api";
/** Z.ai's OpenAI-compatible base (`zaiAdapter.upstreamBase("openai")`), used for model listing across both styles. */
const ZAI_OPENAI_BASE = "https://api.z.ai/api/coding/paas/v4";
const KIMI_V1 = `${KIMI_ANTHROPIC_BASE}/v1`;

const stripTrailingSlash = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/**
 * The one classification of a request path:
 * `orig` is the client's spelling (slashes collapsed, one trailing `/` removed), `n` its normal form (decoded, lower case,
 * `;...` removed; undefined when it has none) and `path` the form that routes are matched on. A path whose last segment
 * is empty after normalising (`/chat/completions/;x/`) loses that trailing `/` here, in the one place.
 */
export function classifiedPath(rest: string): { orig: string; n: ReturnType<typeof normalisePath>; path: string } {
  const orig = stripTrailingSlash(collapseSlashes(rest));
  const n = normalisePath(orig);
  return { orig, n, path: n ? stripTrailingSlash(n.norm) : orig };
}

/** The model-list URL for a provider, or "serve" when the gateway answers itself. `id` is "" or "/<model id>". */
function modelsRoute(provider: GatewayProvider, style: ApiStyle, id: string): Route | undefined {
  const models = id === "" ? ("list" as const) : ("one" as const);
  switch (provider) {
    case "claude":
      return { kind: "upstream", url: `${adapterFor("claude").upstreamBase(style)}/v1/models${id}`, side: true, models };
    case "codex":
      // The Codex backend lists models only as a collection.
      return id === "" ? { kind: "upstream", url: `${CODEX_UPSTREAM_BASE}/models`, side: true, models } : undefined;
    case "kimi":
      return { kind: "upstream", url: `${KIMI_V1}/models${id}`, side: true, models };
    case "gemini":
      // One POST of the project lists a member's models (the adapter's `listRequest`); the id only cuts one entry from it.
      return { kind: "upstream", url: `${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, side: true, models, ...(id === "" ? {} : { modelId: id.slice(1) }) };
    case "zai":
      // Z.ai lists its models at one path: the OpenAI-compatible base (`/api/coding/paas/v4/models`, the list the gateway checks and
      // that OpenAI-style apps read every day). An Anthropic-style app asks the same list: the credential is the same bearer key, and
      // both answers are `{data: [{id, ...}]}`. Inference calls still follow the app style only.
      return { kind: "upstream", url: `${ZAI_OPENAI_BASE}/models${id}`, side: true, models };
    case "subq":
      // SubQ is OpenAI-compatible with one list (`GET /v1/models`); the one style is openai.
      return { kind: "upstream", url: `${adapterFor("subq").upstreamBase(style)}/models${id}`, side: true, models };
    case "localllm":
      // Local LLM is OpenAI-compatible (`GET /v1/models`); the one style is openai.
      return { kind: "upstream", url: `${adapterFor("localllm").upstreamBase(style)}/models${id}`, side: true, models };
    case "basalt":
      // Basalt is OpenAI-compatible (`GET /v1/models`); the one style is openai.
      return { kind: "upstream", url: `${adapterFor("basalt").upstreamBase(style)}/models${id}`, side: true, models };
    case "bedrock":
      // One list for both styles, like Z.ai: the Mantle list. The URL is a shape only: the adapter's `listRequest` asks the host of each
      // member's own region (the host never comes from the client or from the app).
      return { kind: "upstream", url: `${adapterFor("bedrock").upstreamBase("openai")}/models${id}`, side: true, models };
    case "grokbuild":
      // Cursor SDK catalog (`CursorSdkCatalog.ts`) lists models at `GET https://api.cursor.com/v1/models` (`{ items: [...] }`).
      return { kind: "upstream", url: `${GROKBUILD_CATALOG_BASE}/v1/models${id}`, side: true, models };
    case "grok":
    case "opencode": {
      const base = adapterFor(provider).upstreamBase(style);
      // An Anthropic-style base has no /v1 of its own; an OpenAI-style one does (or is versioned, as zai's /v4).
      return { kind: "upstream", url: `${base}${style === "anthropic" ? "/v1" : ""}/models${id}`, side: true, models };
    }
  }
}

/** The grok host an app path prefix names, and the first segment of its tail. Undefined: the path has no host prefix. */
export function grokHostOf(n: ReturnType<typeof normalisePath>): { base: string; from: number } | undefined {
  if (!n) return undefined;
  const seg = n.nsegs[1];
  if (seg !== "xai" && seg !== "cli-chat-proxy") return undefined;
  // Each base holds its version, so a `v1` segment of the client after the prefix is dropped.
  return { base: seg === "xai" ? GROK_XAI_BASE : GROK_CHAT_PROXY_BASE, from: n.nsegs[2] === "v1" ? 3 : 2 };
}

/**
 * A grok path under a host prefix. `path` is the normal form of the tail and `orig` the client's spelling of it. The list
 * is the pool list of that host (models-union.ts), as `modelsRoute` gives it for a bare path. The side calls and billing
 * are the bare rules on that host. Everything else is sent on as a bare path is, so a POST of `/responses` or
 * `/chat/completions` takes the model path (ledger, caps, pool pick and failover).
 */
function grokHostRoute(m: string, path: string, orig: string, base: string): Route {
  if (/^(?:\/v1)?\/realtime\/client_secrets(?:\/|$)/.test(path)) return { kind: "deny", status: 403 };
  if (m === "GET") {
    const models = /^(?:\/v1)?\/models(\/[^/]+)?$/.exec(orig);
    if (models) return { kind: "upstream", url: `${base}/models${models[1] ?? ""}`, side: true, models: models[1] === undefined ? "list" : "one" };
    if (/^(?:\/v1)?\/billing$/.test(path)) return { kind: "account", op: "forward", url: `${base}/billing` };
    if (/^(?:\/v1)?\/api-key$/.test(path)) {
      if (base === GROK_XAI_BASE) return { kind: "serve", name: "grok-api-key" };
      return { kind: "upstream", url: `${base}/api-key`, side: true };
    }
  }
  if (m === "POST") {
    if (/^(?:\/v1)?\/tokenize-text$/.test(path)) return { kind: "upstream", url: `${base}/tokenize-text`, side: true };
    if (base === GROK_XAI_BASE) {
      const speech = /^(?:\/v1)?\/(stt|tts)$/.exec(path);
      if (speech) return { kind: "upstream", url: `${GROK_XAI_BASE}/${speech[1]}`, side: true, refreshOn401: true };
    }
  }
  return { kind: "upstream", url: `${base}${orig}`, side: false };
}

/**
 * Explicit read-only allowlist of `aiserver.v1.DashboardService` RPCs that `@cursor/sdk` and T3's `cursor` driver
 * may call through the gateway. All other `DashboardService` RPCs (account, billing, key management, and team
 * mutations) are denied by default.
 */
const GROKBUILD_DASHBOARD_ALLOWLIST = new Set([
  "/aiserver.v1.dashboardservice/getme",
  "/aiserver.v1.dashboardservice/getplaninfo",
  "/aiserver.v1.dashboardservice/getcurrentperiodusage",
  "/aiserver.v1.dashboardservice/getusagebasedpremiumrequests",
  "/aiserver.v1.dashboardservice/gethardlimit",
  "/aiserver.v1.dashboardservice/getuserprivacymode",
]);

/** Decides whether `rest` (the path after the app name) is one of the special routes. Undefined: plain pass-through. */
export function routeFor(provider: GatewayProvider, style: ApiStyle, method: string, rest: string): Route | undefined {
  const m = method.toUpperCase();
  const strip = stripTrailingSlash;
  const { orig, n, path: classified } = classifiedPath(rest);
  const strict = provider === "claude" || provider === "codex" || provider === "grok";
  // The gateway's own meta path, for every provider and every style (`anthropic`, `openai`, `gemini`), before any provider table: never forwarded upstream.
  if (classified === APP_STYLE_PATH) return m === "GET" ? { kind: "serve", name: "app-style" } : { kind: "deny", status: 404 };
  if (provider === "gemini") {
    // One table decides the whole Gemini surface (gemini-surface.ts): a path the table does not pass is refused with a Google-shaped
    // answer that names the family. A passed route goes on the model path (member pick, live model bound, quota, usage) or, for the
    // list, is a read of the gateway.
    const decision = classifySurface(m, orig);
    if (decision.verdict === "refuse") return { kind: "deny", status: decision.status, refusal: decision };
    if (decision.row.kind === "list") {
      const list = parseGeminiListPath(orig);
      if (list) return modelsRoute(provider, style, list.id === "" ? "" : `/${list.id}`);
      return { kind: "deny", status: 404, refusal: { status: 404, family: "unknown", slug: "unknown_path", reason: "This path is not part of the Gemini surface that the gateway serves." } };
    }
    if (decision.row.kind === "live") {
      // Live routes require a WebSocket upgrade (handled in prepareRealtime before HTTP routing).
      return { kind: "deny", status: 426 };
    }
    return undefined;
  }
  if (provider === "grokbuild") {
    // T3 `cursor` driver ("Grok Build") routes:
    // - Client `POST /auth/exchange_user_api_key` is answered by the gateway with the client's own gateway token so no real upstream token leaks.
    // - Credential-minting endpoints (`CreateUserApiKey`, `/auth/poll`) and non-allowlisted `DashboardService` RPCs are denied with 403.
    // - Only explicitly allowlisted REST catalog reads (`GET /v1/models`, `GET /models`, `GET /v1/me`) go to `api.cursor.com` with the member's API key.
    // - ConnectRPC agent calls (`Run`, `RunSSE`, `RunPoll`, `NameAgent`, `CreateTranscriptOverview`, `BidiAppend`) pass through to `api2.cursor.sh` on the model path.
    // - Non-inference ConnectRPC helpers (`ServerConfigService`, allowlisted read-only `DashboardService` RPCs, `AnalyticsService`, metadata `AgentService` calls) are side/account meta routes.
    if (!n) return { kind: "deny", status: 404 };
    if (m === "GET") {
      const models = /^(?:\/v1)?\/models(\/[^/]+)?$/.exec(orig);
      if (models) return modelsRoute(provider, style, models[1] ?? "");
    }
    if (m === "POST" && classified === "/auth/exchange_user_api_key") return { kind: "serve", name: "grokbuild-exchange" };
    if (classified === "/auth/poll" || classified === "/aiserver.v1.dashboardservice/createuserapikey" || CREDENTIAL_MINTING.test(classified)) {
      return { kind: "deny", status: 403 };
    }
    if (m === "GET" && classified === "/v1/me") {
      return { kind: "account", op: "forward", url: `${GROKBUILD_CATALOG_BASE}${orig}` };
    }
    if (/^\/aiserver\.v1\.analyticsservice(?:\/|$)/.test(classified)) {
      return { kind: "account", op: "forward", url: `${GROKBUILD_BACKEND_BASE}${orig}`, count: false };
    }
    if (/^\/aiserver\.v1\.dashboardservice(?:\/|$)/.test(classified)) {
      if ((m === "POST" || m === "GET") && GROKBUILD_DASHBOARD_ALLOWLIST.has(classified)) {
        return { kind: "account", op: "forward", url: `${GROKBUILD_BACKEND_BASE}${orig}` };
      }
      return { kind: "deny", status: 403 };
    }
    if (/^\/aiserver\.v1\.serverconfigservice(?:\/|$)/.test(classified)) {
      return { kind: "upstream", url: `${GROKBUILD_BACKEND_BASE}${orig}`, side: true };
    }
    if (/^\/agent\.v1\.agentservice\/(?:getusablemodels|getdefaultmodelforcli|getallowedmodelintents|warmup|getpromptcontextusage|getnewchatnudge\w*|listlocalsubscriptiontools|notifyconversationclone|updateconversationmetadata|uploadconversationblobs|uploadlocalagentruntopromptquality|getsignedurlforattachedmedia|streamlocalagentmailbox)$/.test(classified)) {
      return { kind: "upstream", url: `${GROKBUILD_BACKEND_BASE}${orig}`, side: true };
    }
    if (/^\/(?:agent\.v1\.agentservice\/|aiserver\.v1\.bidiservice\/bidiappend$)/.test(classified)) {
      return undefined;
    }
    return { kind: "deny", status: 404 };
  }
  // A model list is a side route of its own (the id may carry an encoded slash, which pathAllowed has already vetted).
  if (m === "GET") {
    const models = /^(?:\/v1)?\/models(\/[^/]+)?$/.exec(orig);
    if (models) return modelsRoute(provider, style, models[1] ?? "");
  }
  if (!n) return strict ? { kind: "deny", status: 404 } : specialRoute(provider, style, m, orig, orig);
  let path = classified;
  let origPath = orig;
  // Grok: the prefix names the host. The tail is classified in its normal form and sent on as the client wrote it.
  const grok = provider === "grok" ? grokHostOf(n) : undefined;
  if (grok) {
    // The bare prefix names nothing.
    if (n.nsegs.length <= grok.from) return { kind: "deny", status: 404 };
    path = strip(n.nsegs.slice(grok.from).length > 0 ? `/${n.nsegs.slice(grok.from).join("/")}` : "");
    origPath = strip(n.segs.slice(grok.from).length > 0 ? `/${n.segs.slice(grok.from).join("/")}` : "");
    return grokHostRoute(m, path, origPath, grok.base);
  }
  let backend = false;
  if (provider === "codex" && n.nsegs[1] === "backend-api") {
    // The prefix is matched in its normal form; the tail is classified in its normal form and forwarded as the client wrote it.
    backend = true;
    path = strip(n.nsegs.slice(2).length > 0 ? `/${n.nsegs.slice(2).join("/")}` : "");
    origPath = strip(n.segs.slice(2).length > 0 ? `/${n.segs.slice(2).join("/")}` : "");
  }
  if (provider === "claude" || provider === "codex") {
    if (CREDENTIAL_MINTING.test(path)) return { kind: "deny", status: 403 };
  }
  const route = specialRoute(provider, style, m, path, origPath);
  if (backend && route?.kind !== "serve" && route?.kind !== "account" && route?.kind !== "upstream") {
    // ChatGPT's account API (plugins, accounts, wham, ...) is forwarded with the member's login. Model traffic (`/codex/*`)
    // has its own pass-through, ledger and caps, so it is not reachable this way, and the bare prefix names nothing.
    if (path === "" || path === "/") return { kind: "deny", status: 404 };
    // The codex client lists models at GET /codex/models (with ?client_version=): that is a list, so it uses the union path.
    if (m === "GET" && path === "/codex/models") return modelsRoute(provider, style, "");
    // Model traffic (`/codex/*`) goes through the model path: ledger, caps, pool selection and failover.
    if (/^\/codex(?:\/|$)/.test(path)) return { kind: "upstream", url: `${CODEX_BACKEND}${origPath}`, side: false };
    return { kind: "account", op: "forward", url: `${CODEX_BACKEND}${origPath}` };
  }
  return route;
}

/** `path` is the normal form (classification); `orig` is the client's spelling (what is sent on). */
function specialRoute(provider: GatewayProvider, style: ApiStyle, m: string, path: string, orig: string): Route | undefined {
  if (m === "GET") {
    const models = /^(?:\/v1)?\/models(\/[^/]+)?$/.exec(orig);
    if (models) return modelsRoute(provider, style, models[1] ?? "");
    if (provider === "kimi" && /^(?:\/v1)?\/usages$/.test(path)) return { kind: "account", op: "forward", url: `${KIMI_V1}/usages` };
    if (provider === "zai" && /^\/api\/monitor\/.+/.test(path)) return { kind: "account", op: "forward", url: `https://api.z.ai${orig}` };
    if (provider === "opencode" && /^(?:\/v1)?\/usage$/.test(path)) return { kind: "account", op: "forward", url: "https://opencode.ai/zen/go/v1/usage" };
    if (provider === "grok" && /^(?:\/v1)?\/billing$/.test(path)) return { kind: "account", op: "forward", url: `${GROK_CHAT_PROXY_BASE}/billing` };
    if (provider === "codex" && /^(?:\/api\/codex|\/wham)?\/rate-limit-reset-credits$/.test(path)) return { kind: "serve", name: "codex-reset-credits" };
    if (provider === "codex" && /^(?:\/api\/codex|\/wham)?\/accounts\/check(?:\/[^/]+)?$/.test(path)) return { kind: "serve", name: "codex-accounts-check" };
    if (provider === "codex" && /^(?:\/api\/codex|\/wham)\/usage$/.test(path)) return { kind: "serve", name: "codex-usage" };
    if (provider === "codex" && /^(?:\/v1)?\/settings\/voices$/.test(path)) return { kind: "account", op: "forward", url: `${CODEX_BACKEND}/settings/voices` };
  }
  // Claude Code on a kimi or zai app (Anthropic-style) reads its limits and account the Claude way; the gateway answers both
  // itself from the pool readings. Served routes count against the side limit like claude-usage does.
  if ((provider === "kimi" || provider === "zai") && m === "GET" && (path === "/api/oauth/usage" || path === "/api/oauth/profile")) {
    // Only an Anthropic-style app gets these. An openai-style app must never fall through to the upstream.
    if (style !== "anthropic") return { kind: "deny", status: 404 };
    return { kind: "serve", name: path === "/api/oauth/usage" ? "claude-style-usage" : "claude-style-profile" };
  }
  if (provider === "claude") {
    if (m === "GET" && path === "/api/oauth/usage") return { kind: "account", op: "claude-usage", url: "https://api.anthropic.com/api/oauth/usage" };
    if (m === "GET" && path === "/api/oauth/profile") return { kind: "account", op: "claude-profile", url: "https://api.anthropic.com/api/oauth/profile" };
    // Anything on the Claude host that is not a model call (account API, telemetry, settings, hello) is an account call: no
    // allowlist, no pool hold, no failover, no forced refresh beyond the locked account one.
    if (!CLAUDE_MODEL_PATH.test(path)) {
      return { kind: "account", op: orgSegmentIndex(path.split("/")) >= 0 ? "claude-org" : "forward", url: `https://api.anthropic.com${orig}`, ...(CLAUDE_UNCOUNTED.test(path) ? { count: false as const } : {}) };
    }
  }
  if (provider === "grok" && /^(?:\/v1)?\/realtime\/client_secrets(?:\/|$)/.test(path)) return { kind: "deny", status: 403 };
  if (m === "POST") {
    if (provider === "kimi") {
      const k = /^(?:\/v1)?\/(search|fetch)$/.exec(path);
      if (k) return { kind: "upstream", url: `${KIMI_V1}/${k[1]}`, side: true };
    }
    if (provider === "codex") {
      if (/^(?:\/codex)?(?:\/v1)?\/realtime\/calls$/.test(path)) return { kind: "upstream", url: `${CODEX_UPSTREAM_BASE}/realtime/calls`, side: false };
      if (/^(?:\/v1)?\/audio\/transcriptions$|^\/transcribe$/.test(path)) return { kind: "upstream", url: `${CODEX_BACKEND}/transcribe`, side: true, refreshOn401: true };
      if (/^(?:\/api\/codex|\/wham)?\/rate-limit-reset-credits\/consume$/.test(path)) return { kind: "account", op: "codex-consume", url: `${CODEX_BACKEND}/wham/rate-limit-reset-credits/consume` };
    }
    if (provider === "grok") {
      const speech = /^(?:\/v1)?\/(stt|tts)$/.exec(path);
      if (speech) return { kind: "upstream", url: `${GROK_XAI_BASE}/${speech[1]}`, side: true, refreshOn401: true };
    }
  }
  if (provider === "codex" && m !== "GET" && m !== "HEAD" && CODEX_MODEL_WRITE.test(path)) return { kind: "upstream", url: `${CODEX_BACKEND}${orig}`, side: false };
  // The rest of codex's ChatGPT account API (wham/*, api/codex/*) sits on the backend-api host, not under the model base.
  if (provider === "codex" && /^\/(?:wham|api\/codex)(?:\/|$)/.test(path)) return { kind: "account", op: "forward", url: `${CODEX_BACKEND}${orig}` };
  return undefined;
}

/**
 * A served `accounts/check` answer and the codex model union are for the placeholder login of a codex client (its
 * `chatgpt-account-id` is the app's placeholder id). Any other caller under `/backend-api` (the ChatGPT app: features,
 * entitlements, voice, its own model list) gets the member's real answer from ChatGPT. The codex client's own list
 * (`/backend-api/codex/models`) is never changed.
 */
export function chatgptCallerRoute(route: Route | undefined, app: string, headers: Headers, rest: string): Route | undefined {
  const servedCheck = route?.kind === "serve" && route.name === "codex-accounts-check";
  const modelUnion = route?.kind === "upstream" && route.models === "list";
  if (!servedCheck && !modelUnion) return route;
  if (headers.get("chatgpt-account-id") === codexGatewayAccountId(app)) return route;
  const { n } = classifiedPath(rest);
  if (n?.nsegs[1] !== "backend-api") return route;
  // The union answers the bare `/backend-api/models` only: any other list path keeps its own rule.
  if (modelUnion && (n.nsegs.length !== 3 || n.nsegs[2] !== "models")) return route;
  return { kind: "account", op: "forward", url: `${CODEX_BACKEND}/${n.segs.slice(2).join("/")}` };
}

/** Safe single-segment Anthropic organization UUID pattern. */
export const CLAUDE_ORG_UUID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A websocket upgrade of a basalt, claude, codex or grok app that names a voice/realtime route:
 * - basalt: `/personaplex/api/chat` -> `ws(s)://<personaplexBase>/api/chat` (when `personaplexBase()` is non-empty).
 * - claude: `/api/ws/voice/webrtc`, `/api/ws/voice/webrtc/organizations/<orgUuid>`,
 *   `/api/ws/voice/webrtc/app/organizations/<orgUuid>`, `/api/ws/voice/webrtc/app/organizations/<orgUuid>/agent_chat`,
 *   `/api/ws/speech_to_text/voice_stream`, or `/api/ws/text_to_speech/text_stream` -> `wss://api.anthropic.com/...`.
 * - codex: `realtime` under the ChatGPT backend (`/backend-api/...`) or under the codex base (`/v1/realtime`, `/codex/v1/realtime`).
 * - grok: `/xai/(v1/)?realtime|stt|tts` or bare `/(v1/)?realtime|stt|tts` -> `wss://api.x.ai/v1/{realtime|stt|tts}`.
 * Returns the `ws://`/`wss://` URL, or undefined when the path is no realtime/voice socket route. The query is added by the caller.
 */
export function realtimeSocketUrl(provider: GatewayProvider, rest: string): string | undefined {
  if (provider !== "basalt" && provider !== "claude" && provider !== "codex" && provider !== "grok") return undefined;
  const { n, path } = classifiedPath(rest);
  if (!n) return undefined;
  if (provider === "basalt") {
    if (path !== "/personaplex/api/chat") return undefined;
    const base = personaplexBase();
    if (!base) return undefined;
    const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
    return `${wsBase}/api/chat`;
  }
  if (provider === "claude") {
    const wsBase = adapterFor("claude").upstreamBase("anthropic").replace(/^https:/, "wss:");
    if (
      path === "/api/ws/voice/webrtc" ||
      path === "/api/ws/speech_to_text/voice_stream" ||
      path === "/api/ws/text_to_speech/text_stream"
    ) {
      return `${wsBase}${path}`;
    }
    if (
      n.nsegs.length === 7 &&
      n.nsegs[1] === "api" &&
      n.nsegs[2] === "ws" &&
      n.nsegs[3] === "voice" &&
      n.nsegs[4] === "webrtc" &&
      n.nsegs[5] === "organizations"
    ) {
      const orgUuid = n.segs[6];
      if (orgUuid && CLAUDE_ORG_UUID_RE.test(orgUuid)) {
        return `${wsBase}/api/ws/voice/webrtc/organizations/${orgUuid}`;
      }
    }
    if (
      n.nsegs.length === 8 &&
      n.nsegs[1] === "api" &&
      n.nsegs[2] === "ws" &&
      n.nsegs[3] === "voice" &&
      n.nsegs[4] === "webrtc" &&
      n.nsegs[5] === "app" &&
      n.nsegs[6] === "organizations"
    ) {
      const orgUuid = n.segs[7];
      if (orgUuid && CLAUDE_ORG_UUID_RE.test(orgUuid)) {
        return `${wsBase}/api/ws/voice/webrtc/app/organizations/${orgUuid}`;
      }
    }
    if (
      n.nsegs.length === 9 &&
      n.nsegs[1] === "api" &&
      n.nsegs[2] === "ws" &&
      n.nsegs[3] === "voice" &&
      n.nsegs[4] === "webrtc" &&
      n.nsegs[5] === "app" &&
      n.nsegs[6] === "organizations" &&
      n.nsegs[8] === "agent_chat"
    ) {
      const orgUuid = n.segs[7];
      if (orgUuid && CLAUDE_ORG_UUID_RE.test(orgUuid)) {
        return `${wsBase}/api/ws/voice/webrtc/app/organizations/${orgUuid}/agent_chat`;
      }
    }
    return undefined;
  }
  if (provider === "grok") {
    const tail = n.nsegs[1] === "xai" ? n.nsegs.slice(2) : n.nsegs.slice(1);
    const endpoint = tail[0] === "v1" ? tail.slice(1) : tail;
    if (endpoint.length !== 1) return undefined;
    const name = endpoint[0];
    if (name !== "realtime" && name !== "stt" && name !== "tts") return undefined;
    return `${GROK_XAI_BASE.replace(/^https:/, "wss:")}/${name}`;
  }
  const backend = n.nsegs[1] === "backend-api";
  const from = backend ? 2 : 1;
  const tail = n.nsegs.slice(from);
  const codexPrefix = tail[0] === "codex" ? 1 : 0;
  const rt = tail.slice(codexPrefix);
  const i = rt[0] === "v1" ? 1 : 0;
  if (rt[i] !== "realtime") return undefined;
  const sent = n.segs.slice(from + (tail[0] === "codex" && !backend ? 1 : 0));
  const base = backend ? CODEX_BACKEND : CODEX_UPSTREAM_BASE;
  return `${base.replace(/^https:/, "wss:")}/${sent.join("/")}`;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export interface ResetCreditsCache {
  [app: string]: { generation: string; until: number; status: number; body: string } | undefined;
}

export interface ServeContext {
  app: GatewayApp;
  /** Per-app memory of the last reset-credit answer (owned by the gateway app). */
  cache: ResetCreditsCache;
  style: ApiStyle;
  deps: GatewayDeps;
  signal: AbortSignal;
  /** The verified gateway token presented by the client on this request (used by `grokbuild-exchange`). */
  presentedToken?: string;
}

/** Answers a `serve` route. The result never contains a token, a login identity or an upstream error body. */
export async function serveRoute(name: ServedName, ctx: ServeContext): Promise<Response> {
  switch (name) {
    case "app-style":
      return appStyle(ctx);
    case "grokbuild-exchange":
      return grokbuildExchange(ctx);
    case "grok-api-key":
      return grokApiKey(ctx);
    case "claude-style-usage":
      return claudeStyleUsage(ctx);
    case "claude-style-profile":
      return claudeStyleProfile(ctx.app);
    case "codex-usage":
      return codexUsage(ctx);
    case "codex-reset-credits":
      return codexResetCredits(ctx);
    case "codex-accounts-check":
      return codexAccountsCheck(ctx.app);
  }
}

/**
 * `POST /<app>/auth/exchange_user_api_key` for `grokbuild`: returns the client's own verified gateway token as
 * `accessToken`, so `@cursor/sdk` sends that gateway token back on ConnectRPC calls and no real upstream credential
 * ever leaves the gateway.
 */
function grokbuildExchange(ctx: ServeContext): Response {
  if (!ctx.presentedToken) return providerError(ctx.style, 401, "invalid or missing gateway token", "bad_token");
  return new Response(JSON.stringify({ accessToken: ctx.presentedToken }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * `GET /<app>/xai/v1/api-key`: synthetic key-metadata response for `grok`'s 400 ms ACP `initialize` probe.
 * xAI's `/v1/api-key` rejects OIDC access tokens with 401 `API key is missing.`, which makes `grok` report the
 * pool as not signed in. No upstream call is made and no secret is ever returned.
 */
async function grokApiKey(ctx: ServeContext): Promise<Response> {
  let names: string[];
  try {
    names = await allowedMembers(ctx.app, ctx.deps);
  } catch {
    return providerError(ctx.style, 503, "unable to check grok pool members", "pool_unavailable");
  }
  if (names.length === 0) return providerError(ctx.style, 503, "no usable grok account available for this app", "no_members");
  const id = stableUuid(`grok-api-key:${ctx.app.name}`);
  return new Response(
    JSON.stringify({
      redacted_api_key: "ais-gateway***",
      user_id: stableUuid(`grok-user:${ctx.app.name}`),
      name: `AIS ${ctx.app.name}`,
      create_time: "2025-01-01T00:00:00Z",
      modify_time: "2025-01-01T00:00:00Z",
      modified_by: id,
      team_id: stableUuid(`grok-team:${ctx.app.name}`),
      acls: [],
      api_key_id: id,
      api_key_blocked: false,
      api_key_disabled: false,
      team_blocked: false,
      disabled: false,
    }),
    { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
  );
}

/** `GET /<app>/ais/app`: the app name, provider and API style only. Built from the app record, never from a login or the upstream. */
function appStyle(ctx: ServeContext): Response {
  const res = json({ app: ctx.app.name, provider: ctx.app.provider, style: ctx.style });
  res.headers.set(APP_STYLE_HEADER, ctx.style);
  return res;
}

/** codex 0.167 workspace routing discovery: one workspace, the placeholder login's id. Built from the app name only. */
function codexAccountsCheck(app: GatewayApp): Response {
  const id = codexGatewayAccountId(app.name);
  return json({
    accounts: [
      {
        id,
        account_user_id: `user-ais__${id}`,
        account_user_role: "account-owner",
        structure: "workspace",
        plan_type: "pro",
        is_zdr: false,
        is_openai_internal: false,
        tbo_config: { plan_eligible: false, tbo_available: false, waitlist_info: "NO_WAITLIST" },
        account_residency_region: "no_constraint",
        can_access_with_session: true,
        enable_account_switching: false,
        is_deactivated: false,
        is_fedramp_compliant_workspace: false,
        workspace_backend_origin: "NO_CONSTRAINT",
        account_routing_override: "NO_CONSTRAINT",
        name: `AIS ${app.name}`,
        profile_picture_url: null,
        sso_connection_name: null,
      },
    ],
    default_account_id: id,
    account_ordering: [id],
  });
}

/**
 * The reading of the member the pool would route to: the pin, or the pool member with the lowest utilisation.
 * The member is chosen on account-wide windows. With `scoped`, its reading keeps its per-model windows (a Fable weekly).
 */
export async function leastUsed(ctx: ServeContext, scoped = false): Promise<PoolUsage | undefined> {
  const chosen = await memberUsages(ctx.app, ctx.deps);
  const full = scoped ? await memberUsages(ctx.app, ctx.deps, undefined, true) : chosen;
  const nowMs = ctx.deps.now().getTime();
  let best: number | undefined;
  chosen.forEach((u, i) => {
    const util = utilisationOf(u, nowMs);
    if (u === undefined || util === undefined) return;
    if (best === undefined || util < (utilisationOf(chosen[best], nowMs) ?? 0)) best = i;
  });
  return best === undefined ? undefined : full[best];
}

/** The two windows of the member the pool would route to (lowest utilisation), in the shape of Anthropic's usage endpoint. */
export async function claudeUsageBody(ctx: ServeContext): Promise<Record<string, unknown>> {
  return claudeUsageBodyOf(await leastUsed(ctx, true));
}

/** The same body for one reading (a pinned member's own poll data). */
export function claudeUsageBodyOf(best: PoolUsage | undefined): Record<string, unknown> {
  const win = (label: string): { utilization: number; resets_at: string | null } | null => {
    const w = best?.windows?.find((x) => x.label === label);
    return w ? { utilization: w.utilization, resets_at: w.resetsAt ?? null } : null;
  };
  const body: Record<string, unknown> = { five_hour: win("five-hour"), seven_day: win("seven-day"), seven_day_opus: null, seven_day_sonnet: null, extra_usage: null };
  // Model-scoped weekly windows (a Fable weekly) travel as upstream's `limits[]` entries: kind weekly_scoped, percent, resets_at,
  // scope.model.display_name. Upstream lists the session and weekly_all windows there too, so they are repeated.
  const scoped = (best?.windows ?? []).filter((w) => w.model !== undefined && Number.isFinite(w.utilization));
  if (scoped.length > 0) {
    const entry = (kind: string, group: string, w: { utilization: number; resetsAt?: string | undefined }, scope: unknown) => ({ kind, group, percent: w.utilization, resets_at: w.resetsAt ?? null, scope });
    const five = best?.windows?.find((x) => x.label === "five-hour");
    const seven = best?.windows?.find((x) => x.label === "seven-day");
    body.limits = [
      ...(five ? [entry("session", "session", five, null)] : []),
      ...(seven ? [entry("weekly_all", "weekly", seven, null)] : []),
      ...scoped.map((w) => entry("weekly_scoped", "weekly", w, { model: { id: null, display_name: w.model }, surface: null })),
    ];
  }
  return body;
}

/**
 * The length of a codex limit window from its AIS label (src/cli/limits/codex-limits.ts names a window by its length:
 * "session" up to 6 h, "week" up to 14 d, "month" up to 42 d, otherwise "~Nh" or "~Nd"). Undefined: no length known.
 */
export function codexWindowSeconds(label: string): number | undefined {
  const l = label.toLowerCase().trim();
  const approx = /^~(\d+)([hd])$/.exec(l);
  if (approx) return Number(approx[1]) * (approx[2] === "h" ? 3_600 : 86_400);
  if (/session|five|5h|hour/.test(l)) return 5 * 3_600;
  if (/week|seven|7d/.test(l)) return 7 * 86_400;
  if (/month/.test(l)) return 30 * 86_400;
  return undefined;
}

/**
 * The windows of the member the pool would route to, in the shape of ChatGPT's `wham/usage` (what codex decodes for
 * `account/rateLimits/read`; `allowed` and `limit_reached` are required). The shortest window is primary, the next one
 * secondary, each with its own length (a monthly-only account shows one 30-day primary window, never a 5 h one). The
 * plan is not known to the gateway, so it is always "pro". No reading at all: 502, so the client shows "unavailable"
 * rather than an invented 0%.
 */
async function codexUsage(ctx: ServeContext): Promise<Response> {
  const best = await leastUsed(ctx);
  const nowSec = Math.floor(ctx.deps.now().getTime() / 1000);
  const windows = (best?.windows ?? [])
    .map((w) => ({ w, seconds: codexWindowSeconds(w.label) }))
    .filter((x): x is { w: (typeof x)["w"]; seconds: number } => x.seconds !== undefined && Number.isFinite(x.w.utilization))
    .sort((a, b) => a.seconds - b.seconds)
    .slice(0, 2)
    .map(({ w, seconds }) => {
      const parsed = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
      // A window always resets within its own length; no known reset is shown as a full window away.
      const resetAt = Number.isFinite(parsed) ? Math.floor(parsed / 1000) : nowSec + seconds;
      return { used_percent: Math.max(0, Math.round(w.utilization)), limit_window_seconds: seconds, reset_after_seconds: Math.max(0, resetAt - nowSec), reset_at: resetAt };
    });
  if (windows.length === 0) return providerError(ctx.style, 502, "no usage figures are available for this app", "usage_unavailable");
  const full = windows.some((w) => w.used_percent >= 100);
  return json({
    plan_type: "pro",
    rate_limit: { allowed: !full, limit_reached: full, primary_window: windows[0] ?? null, secondary_window: windows[1] ?? null },
  });
}

/**
 * Claude's usage shape for a kimi or zai app, from the member the pool would route to. The two Claude slots are filled from
 * the member's windows by length (codexWindowSeconds):
 * - five_hour: the shortest window of at most 6 h (kimi "session" or "~Nh", zai "session" = 5 h).
 * - seven_day: the next window of at least 1 day: "week" first, else "month" or the longest "~Nd" window. A month window
 *   shows in the seven_day slot because Claude has no monthly slot.
 * A missing window is null. No reading at all: 502, so the client shows "unavailable", never an invented 0%.
 */
export function claudeStyleWindows(best: PoolUsage | undefined): { five_hour: { utilization: number; resets_at: string | null } | null; seven_day: { utilization: number; resets_at: string | null } | null } | undefined {
  type W = NonNullable<PoolUsage["windows"]>[number];
  const known = (best?.windows ?? [])
    .filter((w) => !w.model && Number.isFinite(w.utilization))
    .map((w) => ({ w, seconds: codexWindowSeconds(w.label) }))
    .filter((x): x is { w: W; seconds: number } => x.seconds !== undefined);
  if (known.length === 0) return undefined;
  const shape = (w: W | undefined) => (w ? { utilization: w.utilization, resets_at: w.resetsAt ?? null } : null);
  const short = known.filter((x) => x.seconds <= 6 * 3_600).sort((a, b) => a.seconds - b.seconds)[0];
  const long = known.filter((x) => x.seconds >= 86_400);
  const week = long.find((x) => /^(?:week|seven.*|7d)$/.test(x.w.label.toLowerCase().trim()) || x.seconds === 7 * 86_400);
  const longest = [...long].sort((a, b) => b.seconds - a.seconds)[0];
  return { five_hour: shape(short?.w), seven_day: shape((week ?? longest)?.w) };
}

async function claudeStyleUsage(ctx: ServeContext): Promise<Response> {
  const mapped = claudeStyleWindows(await leastUsed(ctx));
  if (!mapped) return providerError(ctx.style, 502, "no usage figures are available for this app", "usage_unavailable");
  return json({ ...mapped, seven_day_opus: null, seven_day_sonnet: null, extra_usage: null });
}

/** A stable uuid-shaped id from a string (not a real identifier of anyone). */
function stableUuid(seed: string): string {
  const h = new Bun.CryptoHasher("sha256").update(`ais-gateway:${seed}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A made-up Claude profile for a kimi or zai app: stable ids from the app name, no personal data and no member login. */
function claudeStyleProfile(app: GatewayApp): Response {
  return syntheticClaudeProfile(app, app.provider === "zai" ? "Z.ai" : "Kimi");
}

/**
 * A made-up Claude profile built from the app name alone. Used for kimi and zai apps, and for a pinned claude app when the
 * member's real profile cannot be read. The member's plan is not known to the gateway, so it is shown as Max.
 */
export function syntheticClaudeProfile(app: GatewayApp, label: string): Response {
  return json({
    account: {
      uuid: stableUuid(`account:${app.name}`),
      full_name: `${label} (AIS gateway)`,
      display_name: `${label} (AIS gateway)`,
      email: `${app.name}@gateway.invalid`,
      has_claude_max: true,
      has_claude_pro: false,
      created_at: "2025-01-01T00:00:00Z",
    },
    organization: {
      uuid: stableUuid(`organization:${app.name}`),
      name: `${label} (AIS gateway)`,
      organization_type: "claude_max",
      billing_type: "stripe_subscription",
      rate_limit_tier: "default_claude_max_5x",
      has_extra_usage_enabled: false,
      subscription_status: "active",
    },
  });
}

const CODEX_RESET_URL = `${CODEX_BACKEND}/wham/rate-limit-reset-credits`;

export function availableCount(body: unknown): number | undefined {
  const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined);
  const top = obj(body);
  const n = top?.available_count ?? obj(top?.rate_limit_reset_credits)?.available_count;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** Reuse a pooled reset-credit answer only while every routed member keeps the same generation. */
async function codexResetCredits(ctx: ServeContext): Promise<Response> {
  const unavailable = () => providerError(ctx.style, 502, "reset credit figures are not available for this app", "reset_credits_unavailable");
  let names: string[];
  try {
    names = await allowedMembers(ctx.app, ctx.deps);
  } catch {
    return unavailable();
  }
  const generation = () => ctx.deps.codexResetGenerations?.(names)
    .then((versions) => JSON.stringify(versions.sort()), () => undefined);
  let before = await generation();
  if (before === undefined) return readResetCredits(ctx, names);
  const nowMs = ctx.deps.now().getTime();
  const hit = ctx.cache[ctx.app.name];
  if (hit?.generation === before && hit.until > nowMs) {
    return new Response(hit.body, { status: hit.status, headers: { "content-type": "application/json" } });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await readResetCredits(ctx, names);
    const after = await generation();
    if (after === before) {
      const body = await res.clone().text();
      ctx.cache[ctx.app.name] = { generation: before, until: nowMs + (res.ok ? RESET_CREDITS_TTL_MS : RESET_CREDITS_FAILURE_TTL_MS), status: res.status, body };
      return res;
    }
    if (after === undefined) break;
    before = after;
  }
  return unavailable();
}

/** Sums the unspent reset credits over the members the app may use. Each is read by the gateway with its own login; only the total is returned. */
async function readResetCredits(ctx: ServeContext, names: string[]): Promise<Response> {
  const adapter = adapterFor("codex");
  let total = 0;
  let known = 0;
  await Promise.all(
    names.map(async (name) => {
      try {
        const cred = await ctx.deps.creds.get("codex", name);
        const res = await ctx.deps.fetch(CODEX_RESET_URL, { method: "GET", headers: upstreamHeaders(adapter, cred, new Headers({ accept: "application/json" })), signal: ctx.signal, redirect: "manual" });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return;
        }
        const n = availableCount(await res.json().catch(() => undefined));
        if (n !== undefined) {
          total += n;
          known += 1;
        }
      } catch {
        // This member's figure is unknown; the others still count.
      }
    }),
  );
  if (known !== names.length) return providerError(ctx.style, 502, "reset credit figures are not available for every account in this app", "reset_credits_unavailable");
  return json({ available_count: total });
}
