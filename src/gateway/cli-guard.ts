import { parseCodeAssistPath, parseInteractionsPath, parsePublicCall } from "./gemini-wire.ts";
import type { GatewayProvider, GeminiPoolRoute } from "./types.ts";

/**
 * Bounded refusal reasons for `ais_gateway_blocked_non_cli_total{provider,reason}`.
 * - `missing_user_agent`: request omitted `User-Agent` or sent an empty value.
 * - `non_cli_user_agent`: caller sent a non-CLI `User-Agent` (`node`, `undici`, `curl`, raw HTTP, browser, etc.).
 * - `client_mismatch`: caller presented an official CLI `User-Agent` belonging to a different provider or route.
 * - `protocol_switch`: caller attempted protocol translation on an OAuth pool (e.g. `v1beta` -> `v1internal` wrapping).
 */
export const BLOCKED_NON_CLI_REASONS = [
  "missing_user_agent",
  "non_cli_user_agent",
  "client_mismatch",
  "protocol_switch",
] as const;

export type BlockedNonCliReason = (typeof BLOCKED_NON_CLI_REASONS)[number];

/** OAuth subscription providers whose live proxied routes require an official CLI/SDK client signature. */
export const CLI_GUARDED_OAUTH_PROVIDERS = ["claude", "codex", "gemini", "grok", "kimi"] as const;
export type CliGuardedOAuthProvider = (typeof CLI_GUARDED_OAUTH_PROVIDERS)[number];

export type CliGuardVerdict =
  | { ok: true }
  | { ok: false; reason: BlockedNonCliReason; message: string };

const CLAUDE_CLI_UA = /^(?:claude-cli|claude-code|T3 Code)\/\S+/i;
const CODEX_CLI_UA = /^(?:codex_cli_rs|codex_exec|codex_sdk_ts|T3 Code)\/\S+/i;
const ANTIGRAVITY_CLI_UA = /^antigravity\/\S+/i;
const OPENCODE_CLI_UA = /^opencode\/\S+/i;
const GROK_CLI_UA = /^(?:grok-shell|grok-build|grok-cli|grok|T3 Code)\/\S+/i;
const KIMI_CLI_UA = /^(?:kimi-code-cli|kimi_code_cli|kimi-code|kimi-cli|kimicli|kimi|T3 Code)\/\S+/i;
const KIMI_ACP_SDK_UA = /^(?:OpenAI|Anthropic)\/JS\s+\S+/i;
const KIMI_PLATFORM_HEADER = /^kimi_code_(?:cli|desktop|vscode)$/i;
const MAX_KIMI_CLIENT_METADATA_LENGTH = 4096;
const KIMI_EXPECTED_LABEL = "Kimi (kimi-code-cli/, kimi_code_cli/, kimi-cli/, KimiCLI/, T3 Code/)";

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

function hasValidKimiClientMetadata(raw: string | null | undefined): boolean {
  if (!raw || raw.length > MAX_KIMI_CLIENT_METADATA_LENGTH) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return (
      typeof record.agent_role === "string" &&
      record.agent_role.trim().length > 0 &&
      typeof record.session_mode === "string" &&
      record.session_mode.trim().length > 0
    );
  } catch {
    return false;
  }
}

function hasValidKimiPlatform(raw: string | null | undefined): boolean {
  return typeof raw === "string" && KIMI_PLATFORM_HEADER.test(raw.trim());
}

function checkKimiRequest(input: ValidateOAuthCliInput): CliGuardVerdict {
  const verdict = checkUserAgent(input.userAgent, KIMI_CLI_UA, KIMI_EXPECTED_LABEL);
  if (verdict.ok) return verdict;
  const ua = input.userAgent?.trim() ?? "";
  if (
    KIMI_ACP_SDK_UA.test(ua) &&
    (hasValidKimiClientMetadata(input.kimiClientMetadata) || hasValidKimiPlatform(input.kimiPlatform))
  ) {
    return { ok: true };
  }
  return verdict;
}

export interface ValidateOAuthCliInput {
  provider: GatewayProvider;
  method: string;
  rest: string;
  userAgent: string | null | undefined;
  /** Optional `x-msh-client-metadata` header sent by official Kimi Code CLI/ACP requests. */
  kimiClientMetadata?: string | null | undefined;
  /** Optional `x-msh-platform` header sent by official Kimi Code CLI/ACP requests. */
  kimiPlatform?: string | null | undefined;
  /** Resolved Gemini route for the target pool or pinned identity (`"antigravity"` or `"google-ai-plan"`). */
  geminiRoute?: GeminiPoolRoute | undefined;
}

/**
 * Validates that a live proxied request on an OAuth-backed provider route comes from a genuine official CLI/SDK,
 * and does not attempt protocol switching (`v1beta` -> `v1internal` OAuth wrapping or `v1internal` -> Ultra).
 *
 * Non-OAuth providers (API-key and self-hosted) always pass.
 */
export function validateOAuthCliRequest(input: ValidateOAuthCliInput): CliGuardVerdict {
  if (!isGuardedOAuthProvider(input.provider)) return { ok: true };
  switch (input.provider) {
    case "claude":
      return checkUserAgent(input.userAgent, CLAUDE_CLI_UA, "Claude Code (claude-cli/, claude-code/, T3 Code/)");
    case "codex":
      return checkUserAgent(input.userAgent, CODEX_CLI_UA, "Codex (codex_cli_rs/, codex_exec/, codex_sdk_ts/, T3 Code/)");
    case "grok":
      return checkUserAgent(input.userAgent, GROK_CLI_UA, "Grok (grok-shell/, grok-build/, grok-cli/, grok/, T3 Code/)");
    case "kimi":
      return checkKimiRequest(input);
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
 * Validates that a realtime WebSocket upgrade on an OAuth-backed provider route comes from a genuine official CLI/SDK.
 */
export function validateOAuthRealtimeRequest(
  provider: GatewayProvider,
  userAgent: string | null | undefined,
): CliGuardVerdict {
  if (!isGuardedOAuthProvider(provider)) return { ok: true };
  switch (provider) {
    case "claude":
      return checkUserAgent(userAgent, CLAUDE_CLI_UA, "Claude Code (claude-cli/, claude-code/, T3 Code/)");
    case "codex":
      return checkUserAgent(userAgent, CODEX_CLI_UA, "Codex (codex_cli_rs/, codex_exec/, codex_sdk_ts/, T3 Code/)");
    case "gemini":
      return checkUserAgent(userAgent, ANTIGRAVITY_CLI_UA, "Antigravity (antigravity/)");
    case "grok":
      return checkUserAgent(userAgent, GROK_CLI_UA, "Grok (grok-shell/, grok-build/, grok-cli/, grok/, T3 Code/)");
    case "kimi":
      return checkUserAgent(userAgent, KIMI_CLI_UA, KIMI_EXPECTED_LABEL);
  }
}
