import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Single consolidated root for every directory THIS project's own tooling
 * creates and manages — the git-managed backup repo, SSH sync's local
 * cache/staging trees, the npm prefix `ais upgrade` installs real vendor
 * CLIs into, and this project's own sync config. Distinct from each wrapped
 * tool's own identity data (`~/.claude`, `~/.codex`, ...), and from
 * `~/.ais/hooks` / `~/.ais/skills-shared` / `~/.ais/AGENTS.md` /
 * `~/.ais/STANDING-DEFAULTS.md` — pre-existing, separately-managed shared
 * cross-tool infrastructure this project's tooling reads but never creates
 * or writes. Before this consolidation these lived scattered across
 * `~/.ai-switcher-backups`, `~/.cache/ais`, `~/.config/ais`, and
 * `~/.local/share/ais` — four unrelated top-level directories for one
 * project's own data. `~/.local/bin` (the shim binaries themselves, plus
 * `ais`) deliberately stays OUTSIDE `~/.ais`: those need to be on `PATH`
 * with zero shell-rc edits (see AGENTS.md's "Shims install to ~/.local/bin"
 * design decision) — this module is only about this project's own *data*,
 * not the installed program.
 */
export function aisHome(home: string = homedir()): string {
  return join(home, ".ais");
}

/** Git-managed backup repo — see scripts/backup.ts. */
export function aisBackupsDir(home: string = homedir()): string {
  return join(aisHome(home), "backups");
}

/** Consistent online-backup copies of live SQLite databases kept out of the git backup, one timestamped set per run. */
export function aisBackupsSqliteDir(home: string = homedir()): string {
  return join(aisHome(home), "backups-sqlite");
}

/** Home-relative form of aisRemoteCacheDir(), for building the equivalent
 * path on a remote host reached over SSH (sync/service.ts constructs both a
 * local absolute path and a remote home-relative path for the same
 * snapshot staging tree — this constant is the one source of truth for the
 * relative half, so the two can never drift apart). */
export const AIS_REMOTE_CACHE_REL = ".ais/remote-cache";

/** SSH sync's local cache/staging trees: the sync lock, incoming/outgoing
 * snapshot staging, and conflict/dedupe archives. Formerly `~/.cache/ais`. */
export function aisRemoteCacheDir(home: string = homedir()): string {
  return join(aisHome(home), "remote-cache");
}

/** This project's own config (currently just sync-v2.json). Formerly
 * `~/.config/ais`. */
export function aisConfigDir(home: string = homedir()): string {
  return join(aisHome(home), "config");
}

/** Optional off-host backup settings (`remote`, `localRetentionDays`); see
 * scripts/backup.ts. `AIS_BACKUP_CONFIG` overrides the location. */
export function aisBackupConfigPath(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return env.AIS_BACKUP_CONFIG || join(aisConfigDir(home), "backup.json");
}

/** Lock serialising backup runs; outside the backup repo's working tree. */
export function aisBackupLockPath(home: string = homedir()): string {
  return join(aisHome(home), "backups.lock");
}

/** Canonical, machine-local memory shared by every AIS-managed agent and
 * identity. It is outside every vendor profile, SSH sync tree, and backup
 * group. Vendor files are projections, never the authority. */
export function aisGlobalMemoryPath(home: string = homedir()): string {
  return join(aisHome(home), "memory", "GLOBAL.md");
}

/** Launcher-owned folder for SDK host Claude launches. Its `CLAUDE.md` is a
 * link to the global memory file; see `projectGlobalMemoryForLaunch`. It is a
 * sibling of `memory`, never inside it, because the memory folder can be a
 * link into a read-only checkout. */
export function aisClaudeProjectionDir(home: string = homedir()): string {
  return join(aisHome(home), "claude-memory-projection");
}

/** Explicit corrections for sessions whose immutable transcript metadata was
 * created from the wrong working directory. Kept outside the transcript so a
 * live writer never has its open rollout file replaced underneath it. */
export function aisResumeCwdOverridesPath(home: string = homedir()): string {
  return join(aisConfigDir(home), "resume-cwd-overrides.json");
}

/** npm prefix `ais upgrade` installs/upgrades real vendor CLIs into
 * (Claude Code, Codex, Kimi Code, Crush) — see cli/upgrade.ts. Formerly
 * `~/.local/share/ais/npm`. */
export function aisNpmDir(home: string = homedir()): string {
  return join(aisHome(home), "npm");
}

/** Pinned vendor bundles that `ais upgrade` unpacks itself (no npm package): the ZCode CLI, one folder per version
 * (`<root>/<version>/glm`, `<root>/<version>/config`). See src/cli/upgrade-zcode.ts. */
export function aisZcodeDir(home: string = homedir()): string {
  return join(aisHome(home), "zcode");
}

/** scripts/install.ts's own idempotent-install manifest. Formerly
 * `~/.local/bin/.ais-manifest.json` — dev-tooling-only, never read by any
 * compiled wrapper/ais binary. */
export function aisManifestPath(home: string = homedir()): string {
  return join(aisHome(home), "manifest.json");
}

/** Derived-state cache (currently the spend guard's last computed per-account
 * state). Pure convenience for readers that must never block on a recompute:
 * the launch gate reads this file and enforces on last-known state, while
 * the daemon and the internal refresh command rewrite it in the background.
 * Semantically distinct from remote-cache (SSH sync staging) — this is
 * machine-local derived data, always safe to delete. */
export function aisCacheDir(home: string = homedir()): string {
  return join(aisHome(home), "cache");
}

/** Cached synthesised voice preview WAV clips (`<provider>-<voice>.wav`).
 * Machine-local derived audio cache, always safe to delete. */
export function aisVoicePreviewsCacheDir(home: string = homedir()): string {
  return join(aisCacheDir(home), "voice-previews");
}

/** Spilled oversized binary/image/resource parts from `ais mcp gateway` tool calls.
 * Machine-local derived cache, always safe to delete. */
export function aisMcpGatewaySpillDir(home: string = homedir()): string {
  return join(aisCacheDir(home), "mcp-gateway-spill");
}

/** Persistent local voice data directory (`~/.ais/voice`), used when Postgres is not configured. */
export function aisVoiceDir(home: string = homedir()): string {
  return join(aisHome(home), "voice");
}

/** Persistent local JSON store for saved `/voice` agents when Postgres is not configured. */
export function aisVoiceAgentsPath(home: string = homedir()): string {
  return join(aisVoiceDir(home), "agents.json");
}

/** Persistent local JSON store for `/voice` room checkpoints when Postgres is not configured. */
export function aisVoiceRoomsPath(home: string = homedir()): string {
  return join(aisVoiceDir(home), "rooms.json");
}

/** Machine-local operational state that is neither a cache (safe to delete)
 * nor config: append-only ledgers and similar history. Currently the
 * claude-swap event ledger and the gateway ledger spill spool. */
export function aisStateDir(home: string = homedir()): string {
  return join(aisHome(home), "state");
}

/** Durable JSONL spill and quarantine directory for the gateway usage ledger buffer. */
export function aisLedgerSpoolDir(home: string = homedir()): string {
  return join(aisStateDir(home), "gateway-ledger-spool");
}

/**
 * Where a gateway replica keeps the Gemini account registry: an `identities.json` of the accounts that the Console added for Google
 * One AI (`POST /api/gateway/identities/gemini`). The registry lives in the gateway credential store only (row kind `derived`,
 * path `.ais/gemini/identities.json`). A scratch replica (a gateway pod, the console pod) writes the row here so the eligibility
 * rule can read it (src/identities/gemini-eligibility.ts). A host mirror never writes it and the host import never carries it.
 */
export function aisGeminiRegistryPath(home: string = homedir()): string {
  return join(aisHome(home), "gemini", "identities.json");
}

/**
 * The AWS Bedrock account registry: the accounts that the Console added for the gateway provider "bedrock". Same shape and same rules
 * as the Gemini registry (a `derived` store row, `.ais/bedrock/identities.json`; the Console writes it with compare-and-swap and a host
 * mirror never does). The API key and region of an account live in its member-store row (src/identities/bedrock-key.ts).
 */
export function aisBedrockRegistryPath(home: string = homedir()): string {
  return join(aisHome(home), "bedrock", "identities.json");
}

/**
 * The Grok Build (T3 `cursor` driver) account registry: the accounts that the Console added for the gateway provider "grokbuild".
 * Same shape and rules as the Bedrock registry (a `derived` store row, `.ais/grokbuild/identities.json`).
 * The Cursor User API key of an account lives in its member-store row (`src/identities/grokbuild-key.ts`).
 */
export function aisGrokbuildRegistryPath(home: string = homedir()): string {
  return join(aisHome(home), "grokbuild", "identities.json");
}

/** Last identity picked in the interactive picker, per tool:
 * `{"claude": "<name>"}`. Convenience only; safe to delete. */
export function aisLastIdentityPath(home: string = homedir()): string {
  return join(aisStateDir(home), "last-identity.json");
}

/** JSONL ledger of claude-swap events ({ts, pool, from, to, reason}). The
 * usage attribution reads it to map transcript timestamps to the member
 * account that was active. */
export function aisClaudeSwapLedgerPath(home: string = homedir()): string {
  return aisSwapLedgerPath("claude", home);
}

/** Per-tool swap pool ledger: `<tool>-swap.jsonl` (claude keeps its historical name). */
export function aisSwapLedgerPath(tool: string, home: string = homedir()): string {
  return join(aisStateDir(home), `${tool}-swap.jsonl`);
}

/**
 * Where a gateway replica keeps the SubQ account registry: an `identities.json` of the accounts that the Console added for SubQ
 * (`POST /api/gateway/identities/subq`). Like the Gemini registry it lives in the gateway credential store only (row kind `derived`,
 * path `.ais/subq/identities.json`); a replica writes the row here and the gateway reads its members from it.
 */
export function aisSubqRegistryPath(home: string = homedir()): string {
  return join(aisHome(home), "subq", "identities.json");
}
