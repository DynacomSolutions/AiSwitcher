import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolConfig } from "./types.ts";

export const CLAUDE_CONFIG: ToolConfig = {
  toolName: "claude",
  realBinaryName: "claude",
  envVarName: "CLAUDE_CONFIG_DIR",
  globalMemoryProjection: "claude-append-file",
  identitiesJsonPath: join(homedir(), ".claude", "identities.json"),
  identitiesRootDir: join(homedir(), ".claude", "identities"),
};

export const CODEX_CONFIG: ToolConfig = {
  toolName: "codex",
  realBinaryName: "codex",
  envVarName: "CODEX_HOME",
  globalMemoryProjection: "codex-developer-instructions",
  identitiesJsonPath: join(homedir(), ".codex", "identities.json"),
  identitiesRootDir: join(homedir(), ".codex", "identities"),
};

export const GROK_CONFIG: ToolConfig = {
  toolName: "grok",
  realBinaryName: "grok",
  envVarName: "GROK_HOME",
  globalMemoryProjection: "grok-rules",
  identitiesJsonPath: join(homedir(), ".grok", "identities.json"),
  identitiesRootDir: join(homedir(), ".grok", "identities"),
};

// Kimi Code's home is `~/.kimi-code` (NOT `~/.kimi` — that's the legacy
// kimi-cli, a different product). KIMI_CODE_HOME confirmed live: a redirected
// `kimi doctor` looks for config.toml/tui.toml under the override.
export const KIMI_CONFIG: ToolConfig = {
  toolName: "kimi",
  realBinaryName: "kimi",
  envVarName: "KIMI_CODE_HOME",
  globalMemoryProjection: "kimi-global-agents",
  identitiesJsonPath: join(homedir(), ".kimi-code", "identities.json"),
  identitiesRootDir: join(homedir(), ".kimi-code", "identities"),
};

// Pi is a multi-provider coding agent. Unlike the provider-specific wrappers
// above, one Pi identity can hold credentials for several providers at once.
// PI_CODING_AGENT_DIR is Pi's documented complete profile boundary: auth,
// settings, extensions and sessions all live underneath it.
//
// SINGLE-INSTANCE MODE (2026-09-13): pi no longer proxies per identity. One
// shared instance (Pi's own default home, ~/.pi/agent) normally launches
// without prompting; if active pools exist and no identity resolves, the
// identity/pool picker is offered. The AIS pi extension reads the registry
// below and exposes EVERY identity's credentials as namespaced providers
// (<provider>--<identity>) with in-app switching (/ais). Per-identity
// configDirs remain the credential stores (auth.json/models.json) the
// extension resolves from; refreshes are written back into the SOURCE
// identity's auth.json, preserving the one-credential-per-(identity,
// provider) law. The registered identities below are therefore still the
// source of truth for credentials, labels and directory patterns; only the
// launch boundary changed. Ordinary identities keep using the shared instance;
// a selected pool launches from its configured pool directory.
export const PI_CONFIG: ToolConfig = {
  toolName: "pi",
  realBinaryName: "pi",
  envVarName: "PI_CODING_AGENT_DIR",
  globalMemoryProjection: "pi-append-file",
  singleInstanceDir: join(homedir(), ".pi", "agent"),
  identitiesJsonPath: join(homedir(), ".pi", "identities.json"),
  identitiesRootDir: join(homedir(), ".pi", "identities"),
};

// OpenCode spreads one profile across its bespoke config override and three
// XDG roots. Point all four at one AIS identity directory so config, auth,
// cache and state are isolated together. OpenCode appends its own `opencode`
// subdirectory to the XDG roots; OPENCODE_CONFIG_DIR is used as-is.
export const OPENCODE_CONFIG: ToolConfig = {
  toolName: "opencode",
  realBinaryName: "opencode",
  envVarName: "OPENCODE_CONFIG_DIR",
  globalMemoryProjection: "opencode-config-content",
  extraEnvVarNames: [
    { name: "XDG_DATA_HOME", subdir: "data" },
    { name: "XDG_CACHE_HOME", subdir: "cache" },
    { name: "XDG_STATE_HOME", subdir: "state" },
  ],
  identitiesJsonPath: join(homedir(), ".opencode", "identities.json"),
  identitiesRootDir: join(homedir(), ".opencode", "identities"),
};

// "zai" is NOT a real CLI — it's a fake proxy identity name this project
// invents for the real `crush` binary (github.com/charmbracelet/crush, npm
// `@charmland/crush`, brew `charmbracelet/tap/crush`), a multi-provider
// terminal coding agent by Charm, configured to talk to the ZAI/Z.ai
// provider. Two prior designs were tried and retired the same day
// (2026-07-17) — see AGENTS.md's "zai case study" for the full history:
// take 1 proxied `opencode` (also multi-provider, correct model display, but
// its auth had no known non-interactive path at the time); take 2 proxied
// `claude` redirected via ANTHROPIC_BASE_URL (simple non-interactive auth,
// but Claude Code's UI always shows its own model alias — e.g. "Opus" —
// regardless of what actually answers server-side, which is unacceptable
// for a tool whose whole point is running GLM models).
//
// Crush gets both properties at once: it's a real multi-provider CLI (shows
// the actual model, e.g. literal `zai/glm-4.6`, not a translated alias) AND
// its Z.ai auth can be provisioned non-interactively — confirmed live
// (2026-07-17): writing a plain `crush.json` with a "zai" provider entry
// (id/name/base_url/api_key) and running NO login at all was enough for
// `crush run "..." --model zai/glm-4.6` to attempt a REAL request to Z.ai's
// endpoint (rejected only for an invalid placeholder key — "unauthorized:
// token expired or incorrect" — proving the config was actually read and
// used for the request, not just listed from Crush's own static model
// catalog, which lists every `zai/glm-*` entry unconditionally even with
// zero config present). See identities/zai-auth.ts for the writer this
// project uses at identity-creation time.
//
// Config isolation needs only two vars (simpler than opencode's four-way XDG
// spread, and no collision-avoidance workaround like take 2's claude-sharing
// needed): CRUSH_GLOBAL_CONFIG (the directory holding crush.json — confirmed
// via `crush dirs` that this env var actually redirects it) and
// CRUSH_GLOBAL_DATA (session/model-cache state). crush's real binary name is
// unique to this tool, so envVarName can be the literal var crush itself
// reads, with no bespoke-var-to-avoid-collision trick needed.
//
// CRUSH_GLOBAL_DATA MUST resolve to a directory distinct from
// CRUSH_GLOBAL_CONFIG, not the identity's bare configDir — confirmed live
// (2026-07-18): pointing both env vars at the literal same path makes crush
// double-register every provider/model (11 configured GLM models showed up
// as 22 in `crush models`). Hence `subdir: "data"` below, a nested
// subdirectory of the identity's own configDir — still "one directory = one
// identity, holds everything" from identities.json's point of view (nothing
// else in this project treats configDir as needing to be a single flat
// directory), just with crush's own session/model-cache state one level
// deeper than crush.json itself.
//
// Kept in its OWN `~/.zai` registry (not merged into any other tool's), per
// an explicit ask: a user may want a "identity-a" identity in multiple
// providers at once (e.g. one real Anthropic-backed via `claude`, one
// Z.ai-backed via `zai`), and they must stay fully separate, distinguishable
// registries for that to work.
export const ZAI_CONFIG: ToolConfig = {
  toolName: "zai",
  realBinaryName: "crush",
  envVarName: "CRUSH_GLOBAL_CONFIG",
  globalMemoryProjection: "crush-global-context",
  extraEnvVarNames: [{ name: "CRUSH_GLOBAL_DATA", subdir: "data" }],
  identitiesJsonPath: join(homedir(), ".zai", "identities.json"),
  identitiesRootDir: join(homedir(), ".zai", "identities"),
};
