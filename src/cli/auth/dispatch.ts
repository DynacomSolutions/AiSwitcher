import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { OPENCODE_CONFIG } from "../../identities/tool-configs.ts";
import { refreshOpencodeConsoleGrant } from "../../identities/opencode-console-refresh.ts";
import { TOOL_CONFIGS } from "../identities/resolve-tool.ts";
import { findIdentityByNameOrAlias, loadIdentitiesFile } from "../../identities/store.ts";
import { expandPath } from "../../identities/match.ts";
import { isRetired } from "../../identities/retired.ts";
import type { Identity } from "../../identities/types.ts";
import {
  refreshIdentityOAuthGrant,
  type IdentityGrantRefresh,
  type RefreshableTool,
} from "../../identities/oauth-refresh.ts";
import { runPiAuthImport } from "./pi-import.ts";
import { runPiAuthSync } from "./pi-sync.ts";

/** Auth actions never touch a retired identity: its credentials were purged
 * on retirement, and a login or refresh would silently recreate them. */
function assertNotRetired(tool: string, identity: Identity): void {
  if (isRetired(identity)) {
    throw new CliUsageError(
      `Identity "${identity.name}" (${tool}) is retired, so auth actions are refused. Run "ais identities unretire ${identity.name} --tool=${tool}" first, then log in again.`,
    );
  }
}

/** The OAuth-backed tools `ais auth refresh <identity> --tool=<t>` can heal
 * without a re-login: the daemon-side refresh machinery
 * (src/identities/oauth-refresh.ts) exchanges the stored refresh token at
 * the provider's token endpoint and writes the rotated grant through to
 * every store of the account. */
const OAUTH_REFRESH_TOOLS: readonly RefreshableTool[] = ["codex", "claude", "grok", "kimi"];

function renderRefreshOutcome(result: IdentityGrantRefresh): void {
  console.log(`${result.tool}/${result.identity}: ${result.detail}`);
  for (const failure of result.writeFailures) {
    console.error(`  store write failed (${failure.path}): ${failure.error}`);
  }
}

/** `ais auth refresh <identity> --tool=<t>`: codex/claude/grok/kimi run the OAuth grant refresh and opencode renews its Console login. Failures are
 * LOUD and non-zero-exit. */
async function runAuthRefresh(rest: string[], flags: ParsedArgs["flags"]): Promise<void> {
  const tool = stringFlag(flags, "tool");
  if (tool === undefined) throw new CliUsageError(`auth refresh needs --tool=${OAUTH_REFRESH_TOOLS.join("|")}|opencode`);
  if (tool === "opencode") {
    await runOpencodeConsoleRefresh(rest, flags);
    return;
  }
  if (!(OAUTH_REFRESH_TOOLS as readonly string[]).includes(tool)) {
    throw new CliUsageError(
      `auth refresh supports --tool=${OAUTH_REFRESH_TOOLS.join("|")}|opencode (got "${tool}")`,
    );
  }
  const cfg = TOOL_CONFIGS[tool as keyof typeof TOOL_CONFIGS];
  const file = await loadIdentitiesFile(cfg.identitiesJsonPath);
  const key = rest[0] ?? stringFlag(flags, "identity");
  if (rest.length > 1) throw new CliUsageError("auth accepts at most one identity");
  if (!key) {
    throw new CliUsageError(`Specify the identity (for example: ais auth refresh <identity> --tool=${tool}).`);
  }
  const identity = findIdentityByNameOrAlias(file.identities, key);
  if (!identity) throw new CliUsageError(`No ${tool} identity named "${key}".`);
  assertNotRetired(tool, identity);
  const resolved: typeof identity = { ...identity, configDir: expandPath(identity.configDir) };
  try {
    const result = await refreshIdentityOAuthGrant(tool as RefreshableTool, resolved, { force: true });
    if (!boolFlag(flags, "quiet")) renderRefreshOutcome(result);
    if (result.outcome === "skipped-revoked") {
      console.error(`${tool}/${result.identity}: ${result.detail}`);
      process.exitCode = 1;
    } else if (result.outcome === "failed" || result.outcome === "skipped-read-error" || result.writeFailures.length > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${tool} refresh failed for ${identity.name}: ${message}`);
    process.exitCode = 1;
  }
}

/** `ais auth refresh <identity> --tool=opencode`: renews the OpenCode Console login now (opencode-console-refresh.ts). */
async function runOpencodeConsoleRefresh(rest: string[], flags: ParsedArgs["flags"]): Promise<void> {
  const file = await loadIdentitiesFile(OPENCODE_CONFIG.identitiesJsonPath);
  const key = rest[0] ?? stringFlag(flags, "identity");
  if (rest.length > 1) throw new CliUsageError("auth accepts at most one identity");
  if (!key) throw new CliUsageError("Specify the identity (for example: ais auth refresh <identity> --tool=opencode).");
  const identity = findIdentityByNameOrAlias(file.identities, key);
  if (!identity) throw new CliUsageError(`No opencode identity named "${key}".`);
  assertNotRetired("opencode", identity);
  try {
    const result = await refreshOpencodeConsoleGrant(identity.name, expandPath(identity.configDir), { force: true });
    if (!boolFlag(flags, "quiet")) console.log(`opencode/${identity.name}: ${result.detail}`);
  } catch (err) {
    console.error(`opencode refresh failed for ${identity.name}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

export async function runAuthCommand(positionals: string[], flags: ParsedArgs["flags"]): Promise<void> {
  const [subcommand = "refresh", ...rest] = positionals;
  if (subcommand === "import") {
    await runPiAuthImport(rest, flags);
    return;
  }
  if (subcommand === "sync") {
    await runPiAuthSync(rest, flags);
    return;
  }
  if (subcommand === "refresh") {
    await runAuthRefresh(rest, flags);
    return;
  }
  throw new CliUsageError(`Unknown auth action "${subcommand}". Use refresh, import or sync.`);
}
