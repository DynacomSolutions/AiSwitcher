import type { ToolConfig } from "../../identities/types.ts";

const PROVIDER_ALIASES: Record<string, string> = {
  anthropic: "anthropic",
  "claude-cli": "anthropic",
  openai: "openai",
  "openai-codex": "openai",
  "codex-cli": "openai",
  xai: "xai",
  grok: "xai",
  kimi: "kimi",
  "kimi-coding": "kimi",
  "local-kimi": "kimi",
  moonshot: "kimi",
  zai: "zai",
  // OpenCode names its plan credentials with underscores in tokscale output
  // but HYPHENS in its own auth.json ("zai-coding-plan" et al, confirmed on
  // disk) — both spellings must collapse onto the same upstream.
  "zai_coding_plan": "zai",
  "zai-coding-plan": "zai",
  "opencode-go": "opencode-go",
  // tokscale's opencode client spells the Go plan with an UNDERSCORE, and
  // can also emit comma-joined multi-plan strings for a single model entry
  // (observed live 2026-09-03: "opencode_go" and "opencode_go,
  // zai_coding_plan"); the underscore spelling must collapse onto the same
  // upstream as the hyphenated one.
  "opencode_go": "opencode-go",
  // AWS Bedrock identities (codex/claude wrappers pointed at Bedrock): both
  // spellings collapse so any future underscore-emitting source still lands
  // on one upstream. Real dollars for this provider come from Cost Explorer
  // (see usage/aws-bedrock-usage.ts), limits from AWS Budgets.
  "aws-bedrock": "aws-bedrock",
  "aws_bedrock": "aws-bedrock",
  "party-cli": "unattributed",
  // Google One AI Ultra through the Antigravity login (gateway provider "gemini").
  gemini: "google",
  antigravity: "google",
};

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  xai: "xAI",
  kimi: "Kimi",
  zai: "Z.ai",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode",
  "aws-bedrock": "AWS Bedrock",
  google: "Google One AI",
  unattributed: "Unattributed",
  detecting: "Detecting providers",
};

/**
 * Providers of wrapped tools that no longer exist. The gateway ledger and the imported host history keep their rows
 * (history is never deleted), but the live Usage report must not list them as a provider. "ali" left in v0.5.145.
 */
const REMOVED_USAGE_PROVIDERS: ReadonlySet<string> = new Set(["ali"]);

/** True when `provider` (any alias or comma-joined label) names only removed providers. */
export function isRemovedUsageProvider(provider: string): boolean {
  const parts = provider.split(",").map((part) => canonicalUsageProvider(part)).filter((part) => part !== "unattributed");
  return parts.length > 0 && parts.every((part) => REMOVED_USAGE_PROVIDERS.has(part));
}

/** Collapses provider aliases emitted by different clients into the actual
 * upstream provider. This is intentionally client-agnostic: OpenAI usage is
 * OpenAI whether it came from Codex directly or Pi's openai-codex adapter.
 * Comma-joined multi-provider strings (tokscale's opencode client merges a
 * model entry across plans into e.g. "opencode_go, zai_coding_plan") are
 * split, each part canonicalised, and the parts re-joined deterministically
 * so one logical entry can't fragment into a row per spelling. */
export function canonicalUsageProvider(provider: string): string {
  const normalised = provider.trim().toLowerCase();
  if (!normalised) return "unattributed";
  if (normalised.includes(",")) {
    const parts = [
      ...new Set(
        normalised
          .split(",")
          .map((part) => canonicalUsageProvider(part))
          .filter((part) => part !== "unattributed"),
      ),
    ].sort();
    return parts.length > 0 ? parts.join(", ") : "unattributed";
  }
  return PROVIDER_ALIASES[normalised] ?? normalised;
}

/** Fallback for a wrapper whose local usage source failed before it could
 * expose the provider recorded in its own session entries. */
export function providerForTool(toolName: ToolConfig["toolName"] | "gemini"): string {
  switch (toolName) {
    case "claude":
      return "anthropic";
    case "codex":
      return "openai";
    case "grok":
      return "xai";
    case "kimi":
      return "kimi";
    case "zai":
      return "zai";
    case "opencode":
      // Multi-provider client (like pi): its sessions record the real
      // upstream per message, so there is no single fallback — this is
      // only the label used before/without any local session data.
      return "opencode";
    case "pi":
      return "detecting";
    case "gemini":
      return "google";
  }
}

export function usageProviderLabel(provider: string): string {
  if (provider.includes(",")) {
    return provider.split(",").map((part) => usageProviderLabel(part)).join(", ");
  }
  const canonical = canonicalUsageProvider(provider);
  const known = PROVIDER_LABELS[canonical];
  if (known) return known;
  return canonical
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}
