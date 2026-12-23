import { parseCodeAssistPath, parseInteractionsPath, parsePublicCall } from "./gemini-wire.ts";
import { appConsumer, type GatewayApp, type GatewayProvider, type GeminiPoolRoute } from "./types.ts";

/**
 * Bounded refusal reasons for `ais_gateway_blocked_non_cli_total{provider,reason}`.
 * - `disallowed_app`: registered gateway app is a product/non-CLI app not permitted on OAuth subscription routes (checked before User-Agent).
 * - `missing_user_agent`: request omitted `User-Agent` or sent an empty value.
 * - `non_cli_user_agent`: caller sent a non-CLI `User-Agent` (`node`, `undici`, `curl`, SDK, browser, etc.).
 * - `client_mismatch`: caller presented an official CLI `User-Agent` belonging to a different provider or route.
 * - `protocol_switch`: caller attempted protocol translation on an OAuth pool (e.g. `v1beta` -> `v1internal` wrapping).
 */
export const BLOCKED_NON_CLI_REASONS = [
  "disallowed_app",
  "missing_user_agent",
  "non_cli_user_agent",
  "client_mismatch",
  "protocol_switch",
] as const;

export type BlockedNonCliReason = (typeof BLOCKED_NON_CLI_REASONS)[number];

/** OAuth subscription providers whose live proxied routes require an authorized CLI app and official CLI client signature. */
export const CLI_GUARDED_OAUTH_PROVIDERS = ["claude", "codex", "gemini", "grok", "kimi"] as const;
export type CliGuardedOAuthProvider = (typeof CLI_GUARDED_OAUTH_PROVIDERS)[number];

/** Product-app owner marker set by `POST /api/gateway/apps/product`. */
export const PRODUCT_APP_OWNER = "ais-console-product";

/** Namespaces reserved for authorized CLI, T3, and host agent apps. */
export const AUTHORIZED_CLI_NAMESPACES = new Set(["agents", "dev", "t3", "ais", "cli", "host"]);

/** App consumers (groups) authorized to call OAuth-backed CLI pools. */
export const AUTHORIZED_CLI_CONSUMERS = new Set(["agents", "t3", "ais", "ais-voice"]);

/** Registered gateway app metadata evaluated BEFORE inspecting spoofable request headers (`User-Agent`). */
export type CliGuardApp = Pick<GatewayApp, "name" | "owner" | "namespace" | "target" | "consumer" | "provider">;

export type CliGuardVerdict =
  | { ok: true }
  | { ok: false; reason: BlockedNonCliReason; message: string };

const CLAUDE_CLI_UA = /^claude-cli\/\S+/i;
const CODEX_CLI_UA = /^(?:codex_cli_rs|codex_exec|codex_sdk_ts|T3 Code)\/\S+/i;
const ANTIGRAVITY_CLI_UA = /^antigravity\/\S+/i;
const OPENCODE_CLI_UA = /^opencode\/\S+/i;
const GROK_CLI_UA = /^(?:grok-shell|grok-build|grok-cli|grok)\/\S+/i;
const KIMI_CLI_UA = /^(?:kimi-code-cli|kimi-code|kimi-cli|kimicli|kimi)\/\S+/i;

const ANY_OFFICIAL_CLI_UA = [
  CLAUDE_CLI_UA,
  CODEX_CLI_UA,
  ANTIGRAVITY_CLI_UA,
  OPENCODE_CLI_UA,
  GROK_CLI_UA,
  KIMI_CLI_UA,
] as const;

function isGuardedOAuthProvider(provider: GatewayProvider): provider is CliGuardedOAuthProvider {
  return (CLI_GUARDED_OAUTH_PROVIDERS as readonly string[]).includes(provider);
}

function isAnyOfficialCliUserAgent(ua: string): boolean {
  return ANY_OFFICIAL_CLI_UA.some((re) => re.test(ua));
}

function isAuthorizedCliNamespace(namespace: string, env: Record<string, string | undefined> = process.env): boolean {
  const ns = namespace.trim().toLowerCase();
  if (!ns) return false;
  if (AUTHORIZED_CLI_NAMESPACES.has(ns)) return true;
  for (const key of ["AIS_GATEWAY_POOL_APPS_NAMESPACE", "AIS_GATEWAY_APPS_NAMESPACE"] as const) {
    const configured = env[key]?.trim().toLowerCase();
    if (configured && ns === configured) return true;
  }
  return false;
}

function isAuthorizedCliPoolApp(app: CliGuardApp): boolean {
  const consumer = appConsumer(app).trim().toLowerCase();
  if (AUTHORIZED_CLI_CONSUMERS.has(consumer)) return true;
  const name = app.name.trim().toLowerCase();
  return name.startsWith("agents-") || name.startsWith("t3-") || name.startsWith("ais-");
}

/**
 * Evaluates whether a registered gateway app is permitted to call an OAuth-backed CLI route/pool.
 * Runs BEFORE inspecting spoofable request headers (`User-Agent`), so product/non-CLI apps cannot
 * bypass the guard by forging an official CLI `User-Agent`.
 */
export function validateRegisteredOAuthApp(app: CliGuardApp): CliGuardVerdict {
  if (app.owner.trim().toLowerCase() === PRODUCT_APP_OWNER) {
    return {
      ok: false,
      reason: "disallowed_app",
      message: `registered product app "${app.name}" is not permitted on OAuth subscription routes; use an API-key or self-hosted provider`,
    };
  }
  if (!isAuthorizedCliNamespace(app.namespace)) {
    return {
      ok: false,
      reason: "disallowed_app",
      message: `registered app "${app.name}" in namespace "${app.namespace}" is not permitted on OAuth subscription routes; use an API-key or self-hosted provider`,
    };
  }
  if (app.target.kind === "pool" && !isAuthorizedCliPoolApp(app)) {
    return {
      ok: false,
      reason: "disallowed_app",
      message: `registered pool app "${app.name}" is not an authorized CLI/agent app on OAuth subscription routes; use an API-key or self-hosted provider`,
    };
  }
  return { ok: true };
}

function checkUserAgent(
  rawUa: string | null | undefined,
  expected: RegExp,
  expectedLabel: string,
): CliGuardVerdict {
  const ua = rawUa?.trim() ?? "";
  if (!ua) {
    return {
      ok: false,
      reason: "missing_user_agent",
      message: `official ${expectedLabel} CLI User-Agent is required on this OAuth route`,
    };
  }
  if (expected.test(ua)) return { ok: true };
  if (isAnyOfficialCliUserAgent(ua)) {
    return {
      ok: false,
      reason: "client_mismatch",
      message: `client User-Agent does not match the official ${expectedLabel} CLI required for this OAuth route`,
    };
  }
  return {
    ok: false,
    reason: "non_cli_user_agent",
    message: `non-CLI clients are blocked on this OAuth route; use the official ${expectedLabel} CLI`,
  };
}

export interface ValidateOAuthCliInput {
  provider: GatewayProvider;
  method: string;
  rest: string;
  userAgent: string | null | undefined;
  /** Resolved Gemini route for the target pool or pinned identity (`"antigravity"` or `"google-ai-plan"`). */
  geminiRoute?: GeminiPoolRoute | undefined;
  /** Registered gateway app metadata; evaluated before trusting `User-Agent`. */
  app?: CliGuardApp | undefined;
}

/**
 * Validates that a live proxied request on an OAuth-backed provider route comes from an authorized CLI/agent app
 * and a genuine official CLI, and does not attempt protocol switching (`v1beta` -> `v1internal` OAuth wrapping
 * or `v1internal` -> Ultra).
 *
 * Non-OAuth providers (API-key and self-hosted) always pass.
 */
export function validateOAuthCliRequest(input: ValidateOAuthCliInput): CliGuardVerdict {
  if (!isGuardedOAuthProvider(input.provider)) return { ok: true };
  if (input.app) {
    const appVerdict = validateRegisteredOAuthApp(input.app);
    if (!appVerdict.ok) return appVerdict;
  }
  switch (input.provider) {
    case "claude":
      return checkUserAgent(input.userAgent, CLAUDE_CLI_UA, "Claude Code (claude-cli/)");
    case "codex":
      return checkUserAgent(input.userAgent, CODEX_CLI_UA, "Codex (codex_cli_rs/, codex_exec/, codex_sdk_ts/, T3 Code/)");
    case "grok":
      return checkUserAgent(input.userAgent, GROK_CLI_UA, "Grok (grok-shell/, grok-build/, grok-cli/, grok/)");
    case "kimi":
      return checkUserAgent(input.userAgent, KIMI_CLI_UA, "Kimi (kimi-code-cli/, kimi-cli/, KimiCLI/)");
    case "gemini": {
      const isPost = input.method.toUpperCase() === "POST";
      const isPublicV1Beta = isPost && parsePublicCall(input.rest) !== undefined;
      const isInteractions = isPost && parseInteractionsPath(input.rest);
      const isCodeAssist = isPost && parseCodeAssistPath(input.rest) !== undefined;
      const isUltra = input.geminiRoute === "google-ai-plan";

      // Block v1beta -> v1internal OAuth wrapping on Antigravity (non-Ultra) pools.
      if (isPublicV1Beta && !isUltra) {
        return {
          ok: false,
          reason: "protocol_switch",
          message: "protocol switching (v1beta to v1internal) is blocked on OAuth pools; use the official Antigravity CLI on v1internal",
        };
      }
      // Block Code Assist v1internal -> Ultra Interactions translation on google-ai-plan pools.
      if (isCodeAssist && isUltra) {
        return {
          ok: false,
          reason: "protocol_switch",
          message: "protocol switching (v1internal to Google AI Ultra Interactions) is blocked on OAuth pools; use OpenCode on v1beta",
        };
      }
      // Google AI Ultra routes (Interactions API or Ultra v1beta) require genuine OpenCode CLI.
      if (isUltra || isInteractions) {
        return checkUserAgent(input.userAgent, OPENCODE_CLI_UA, "OpenCode (opencode/)");
      }
      // Antigravity Code Assist routes (v1internal:*) require genuine Antigravity CLI.
      return checkUserAgent(input.userAgent, ANTIGRAVITY_CLI_UA, "Antigravity (antigravity/)");
    }
  }
}

/**
 * Validates that a realtime WebSocket upgrade on an OAuth-backed provider route comes from an authorized CLI/agent app
 * and a genuine official CLI.
 */
export function validateOAuthRealtimeRequest(
  provider: GatewayProvider,
  userAgent: string | null | undefined,
  app?: CliGuardApp | undefined,
): CliGuardVerdict {
  if (!isGuardedOAuthProvider(provider)) return { ok: true };
  if (app) {
    const appVerdict = validateRegisteredOAuthApp(app);
    if (!appVerdict.ok) return appVerdict;
  }
  switch (provider) {
    case "claude":
      return checkUserAgent(userAgent, CLAUDE_CLI_UA, "Claude Code (claude-cli/)");
    case "codex":
      return checkUserAgent(userAgent, CODEX_CLI_UA, "Codex (codex_cli_rs/, codex_exec/, codex_sdk_ts/, T3 Code/)");
    case "gemini":
      return checkUserAgent(userAgent, ANTIGRAVITY_CLI_UA, "Antigravity (antigravity/)");
    case "grok":
      return checkUserAgent(userAgent, GROK_CLI_UA, "Grok (grok-shell/, grok-build/, grok-cli/, grok/)");
    case "kimi":
      return checkUserAgent(userAgent, KIMI_CLI_UA, "Kimi (kimi-code-cli/, kimi-cli/, KimiCLI/)");
  }
}
