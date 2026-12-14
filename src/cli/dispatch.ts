import { boolFlag, foldValuedFlags, parseArgs } from "./args.ts";
import { bold } from "./colors.ts";
import { runDoctorCommand } from "./doctor/dispatch.ts";
import { CliUsageError } from "./errors.ts";
import { helpRequest, helpText } from "./help.ts";
import { runIdentitiesCommand } from "./identities/dispatch.ts";
import { runLimitsCommand } from "./limits/dispatch.ts";
import { runResumeCommand } from "./resume/dispatch.ts";
import { runUpdate } from "./update.ts";
import { runUpgrade } from "./upgrade.ts";
import { runUpgradePins } from "./upgrade-pins.ts";
import { runUsageCommand } from "./usage/dispatch.ts";
import { runVersion } from "./version.ts";
import { runSyncCommand } from "./sync/dispatch.ts";
import { startBackgroundProfileSync } from "../sync/background.ts";
import { migrateLegacyAisHome } from "../shared/migrate-ais-home.ts";
import { runAuthCommand } from "./auth/dispatch.ts";
import { runMemoryCommand } from "./memory.ts";
import { runHerdrCommand } from "./herdr.ts";
import { runTuiCommand } from "./tui.ts";
import { runClaudeSwapCommand } from "./claude-swap/dispatch.ts";
import { runSwapCommand } from "./swap/dispatch.ts";
import { runLaunchCommand } from "./launch.ts";
import { runLocalCommand } from "./local/dispatch.ts";
import { runStatuslineCommand } from "./statusline.ts";
import { runLiveCommand } from "./live/dispatch.ts";
import { runHostCommand } from "./host/dispatch.ts";
import { runGatewayCommand } from "./gateway/dispatch.ts";
import { runBrowserCommand } from "./browser/dispatch.ts";

/** Commands that kick off the detached background sync. `identities retire`,
 * `unretire` and `route-all-via-gateway` are excluded: a sync running while the
 * command saves its own change could race the write and undo it. */
export function wantsAutoBackgroundSync(command: string | undefined, rest: string[]): boolean {
  if (command === undefined || !["identities", "usage", "limits", "doctor"].includes(command)) return false;
  return !(command === "identities" && (rest[0] === "retire" || rest[0] === "unretire" || rest[0] === "route-all-via-gateway" || rest[0] === "adopt-login"));
}

export async function runCli(argv: string[]): Promise<void> {
  // The ACP relay owns stdin and stdout (a JSON-RPC stream) and passes the agent's arguments on unread, so it runs
  // before argument parsing, help, home migration and background sync.
  if (argv[0] === "__acp_relay") {
    const { runAcpRelayProcess } = await import("./gateway/t3-acp.ts");
    process.exit(await runAcpRelayProcess(argv.slice(1)));
  }
  const { positionals, flags } = parseArgs(argv);
  const [command, ...rest] = positionals;
  const identityTreeCheck = command === "gateway" && rest[0] === "identity-tree-check";

  try {
    // `ais version`/`-v` wins; every other help form shares one text source.
    const args = identityTreeCheck ? foldValuedFlags(argv, ["root"]) : argv;
    const helpPath = command === "version" || command === "-v" ? undefined : helpRequest(args);
    if (helpPath) return void console.log(helpText(helpPath));
    // Raw host transport must not trigger home migration or launch background
    // sync before consuming its framed stdin/stdout protocol.
    if (command === "host") return await runHostCommand(rest, flags);
    // The node audit must not migrate the caller's home before the scan.
    if (identityTreeCheck) {
      const { positionals, flags } = parseArgs(args);
      return await runGatewayCommand(positionals.slice(1), flags);
    }

    // Self-healing, idempotent, and must run before anything below reads a
    // path that now defaults under ~/.ais (sync config/cache, the managed
    // npm prefix) — see migrate-ais-home.ts. Never throws.
    await migrateLegacyAisHome();

    if (command === "version" || command === "-v" || boolFlag(flags, "version")) {
      return runVersion();
    }

    // Resume launches must never wait for SSH, and neither may any other
    // `ais` command. A prior version `await`ed `automaticSync()` in this very
    // process — the same blocking SSH/rsync/lock-wait work `run-wrapper.ts`
    // deliberately detaches for claude/codex/grok/kimi/zai launches — which
    // made `ais limits`/`ais usage` (and `identities`/`doctor`) hang for as
    // long as reconciliation with a slow or unreachable remote took, up to
    // forever. Fixed to spawn the exact same detached `ais sync background`
    // worker `startBackgroundProfileSync` already uses elsewhere. Reporting
    // commands stay quiet so the detached reconciliation does not add noise
    // to their output.
    if (wantsAutoBackgroundSync(command, rest)) {
      startBackgroundProfileSync({ direction: "both", scope: { kind: "all" } });
    }

    switch (command) {
      case "update":
        return await runUpdate({ skipBackup: boolFlag(flags, "no-backup") });
      case "upgrade":
        return boolFlag(flags, "pins") ? await runUpgradePins() : await runUpgrade();
      case "identities":
        await runIdentitiesCommand(rest, flags);
        break;
      case "usage":
        // Raw, unparsed remainder of argv (not `flags`/`rest`) — usage's own
        // dispatcher needs to see a literal "--" to split its own flags from
        // a tokscale passthrough command; the shared parseArgs() above would
        // have already mangled that split. See usage/dispatch.ts.
        return await runUsageCommand(argv.slice(1));
      case "limits":
        await runLimitsCommand(rest, flags);
        break;
      case "doctor":
        await runDoctorCommand(flags);
        break;
      case "resume":
        await runResumeCommand(rest, flags);
        break;
      case "sync":
        return await runSyncCommand(rest, flags);
      case "__scan_worker":
        // Dynamic import: a static one here drags the whole scan-engine
        // graph into every entrypoint's init and segfaults bun --compile
        // binaries at load (observed live); lazily loaded only when this
        // hidden internal command actually runs.
        {
          const { runScanWorkerStdio } = await import("../server/workers.ts");
          await runScanWorkerStdio();
          break;
        }
      case "__usage_snapshot_daemon":
        // Kept out of the ordinary CLI startup graph. The host service
        // supervises this persistent dirty-marker/TTL producer.
        {
          // Service installation can probe the exact entrypoint without
          // starting a long-running process.
          if (boolFlag(flags, "check")) break;
          (await import("../identities/model-price-source.ts")).startModelPriceRefresh();
          const { runUsageSnapshotDaemon } = await import("../server/workers.ts");
          await runUsageSnapshotDaemon();
          break;
        }
      case "__profile_sync_daemon":
        // Host-level watcher for live sessions' identity trees (see
        // sync/profile-sync-daemon.ts); supervised by a user service.
        {
          if (boolFlag(flags, "check")) break;
          const { runProfileSyncDaemon } = await import("../sync/profile-sync-daemon.ts");
          const code = await runProfileSyncDaemon();
          if (code !== 0) process.exitCode = code;
          break;
        }
      case "__spend_refresh":
        // Same dynamic-import discipline as __scan_worker: the spend
        // refresh drags the AWS SDK clients in, which must never load in
        // the shim/wrapper path (the launch gate itself is SDK-free by
        // design and spawns THIS detached instead of fetching inline).
        {
          const { runSpendRefreshCommand } = await import("../spend/refresh.ts");
          await runSpendRefreshCommand();
          break;
        }
      case "web": {
        // Loaded here, not at the top: the console server graph is large, and every `ais` process (the remote `ais sync` one too,
        // whose byte budget test/sync/steady-state-pipeline.test.ts pins) would read it at start.
        const { runWebCommand } = await import("./web.ts");
        await runWebCommand(rest, flags);
        break;
      }
      case "tui":
        await runTuiCommand(rest, flags);
        break;
      case "herdr":
        // Raw subcommand argv (not the shared parseArgs output): herdr folds
        // its valued flags' natural space form (--remote <t>) pre-parse.
        return await runHerdrCommand(argv.slice(1));
      case "auth":
        await runAuthCommand(rest, flags);
        break;
      case "gateway":
        await runGatewayCommand(rest, flags);
        break;
      case "t3": {
        const { runT3Command } = await import("./t3/dispatch.ts");
        await runT3Command(rest, flags);
        break;
      }
      case "agents": {
        const { runAgentsCommand } = await import("./agents/dispatch.ts");
        await runAgentsCommand(rest, flags);
        break;
      }
      case "browser":
        if (rest[0] === "upload") {
          // Raw argv: its valued flags take the space form, and file names may start with "-".
          const { runBrowserUpload } = await import("./browser/upload.ts");
          if (!(await runBrowserUpload(argv.slice(2)))) process.exitCode = 1;
          break;
        }
        await runBrowserCommand(rest, flags);
        break;
      case "claude-swap":
        await runClaudeSwapCommand(rest, flags);
        break;
      case "swap": {
        const [tool, ...toolRest] = rest;
        if (!tool) throw new CliUsageError("Usage: ais swap <claude|codex|kimi|pi|grok|opencode|zai> [status|to|next|allow|disallow|auto|usage|pool create|hook] ...");
        await runSwapCommand(tool, toolRest, flags);
        break;
      }
      case "statusline":
        // Raw argv: --wrap takes a free-form command that parseArgs would mangle.
        return await runStatuslineCommand(argv.slice(1));
      case "memory":
        await runMemoryCommand(rest, flags);
        break;
      case "mcp": {
        const { runMcpCommand } = await import("./mcp.ts");
        await runMcpCommand(rest, flags);
        break;
      }
      case "launch":
        await runLaunchCommand(rest, flags);
        break;
      case "local":
        await runLocalCommand(rest, flags);
        break;
      case "live":
        await runLiveCommand(rest, flags);
        break;
      case "sessions": {
        const { runSessionsCommand } = await import("./sessions/dispatch.ts");
        await runSessionsCommand(argv.slice(1));
        break;
      }
      default:
        helpText([command]); // throws the one-line "did you mean" error for an unknown name
        throw new CliUsageError(`Unknown command "${command}". Run "ais help" for the list.`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${bold("Error:")} ${message}`);
    process.exit(1);
  }
}
