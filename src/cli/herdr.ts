import { boolFlag, foldValuedFlags, parseArgs, stringFlag } from "./args.ts";
import { CliUsageError } from "./errors.ts";
import { resolveHerdrBinary } from "../shared/herdr-bin.ts";
import { ensureAistuiBinary, resolveTuiBinary } from "../shared/aistui-bin.ts";
import { isAisLive } from "../shared/live-mode.ts";

/**
 * `ais herdr`: plain launcher around the third-party herdr client.
 *
 * In live mode (`AIS_LIVE=1`) or with `--raw`, this command executes the
 * resolved `herdr` binary directly without starting the console daemon.
 * Otherwise it executes `aistui herdr` (the Rust TUI under apps/tui), which
 * embeds the real herdr client in a PTY on the left and renders the local
 * identity/limits/cost overview panel on the right.
 *
 * herdr itself is never bundled with ais: it is resolved from PATH /
 * ~/.local/bin / AIS_HERDR_BIN at run time and passed to aistui via
 * `--herdr-bin`, so herdr updates stay independent.
 *
 * Remote support: `--remote=<ssh-target>` passes `--remote <target>` to the
 * real herdr client. The overview panel always reads the local ais console
 * and shows a note line saying so when `--remote` is set.
 *
 * This command never starts, stops, signals, or configures any herdr
 * process beyond launching the client directly. Quitting the wrapper stops
 * only that client, because herdr sessions live server-side.
 */

export const DEFAULT_PANEL_WIDTH = 42;
export const MIN_PANEL_WIDTH = 16;
export const MAX_PANEL_WIDTH = 80;

/** If `ais herdr` starts the console daemon itself, the daemon exits after
 * this idle window with no request from any consumer. Set
 * `AIS_HERDR_KEEP_CONSOLE=1` to keep a freshly spawned daemon running. An
 * already-running daemon (for example from `ais web start`) is reused as-is. */
export const HERDR_CONSOLE_IDLE_SHUTDOWN_MS = 10 * 60_000;

/** Pure decision behind the idle-shutdown opt-out above, exported for unit tests. */
export function herdrConsoleEnsureOptions(env: NodeJS.ProcessEnv): { idleShutdownMs?: number } {
  return env.AIS_HERDR_KEEP_CONSOLE === "1" ? {} : { idleShutdownMs: HERDR_CONSOLE_IDLE_SHUTDOWN_MS };
}

/* ------------------------------ argument model ----------------------------- */

export interface HerdrInvocation {
  /** --raw: exec plain herdr with no wrapper. */
  raw: boolean;
  /** --force: proceed even when already inside a herdr pane. */
  force: boolean;
  remote?: string;
  panelWidth: number;
}

/** herdr flags that carry a value. They accept both `--flag=value` and
 * `--flag value` (folded before parsing); `--raw` and `--force` are bare booleans. */
export const HERDR_VALUED_FLAGS = ["remote", "panel-width"] as const;

const ALLOWED_HERDR_FLAGS = new Set<string>(["raw", "force", ...HERDR_VALUED_FLAGS]);

export function parseHerdrArgs(
  rest: string[],
  flags: Record<string, string | true>,
): HerdrInvocation {
  if (rest.length > 0) {
    throw new CliUsageError(`unexpected argument "${rest[0]}": ais herdr takes no positionals`);
  }
  for (const flag of Object.keys(flags)) {
    if (!ALLOWED_HERDR_FLAGS.has(flag)) {
      throw new CliUsageError(`unknown flag "--${flag}" for ais herdr`);
    }
  }
  const raw = boolFlag(flags, "raw");
  const force = boolFlag(flags, "force");
  const remote = stringFlag(flags, "remote");
  let panelWidth = DEFAULT_PANEL_WIDTH;
  const widthRaw = stringFlag(flags, "panel-width");
  if (widthRaw !== undefined) {
    const parsed = Number(widthRaw);
    if (!Number.isInteger(parsed) || parsed < MIN_PANEL_WIDTH || parsed > MAX_PANEL_WIDTH) {
      throw new CliUsageError(
        `--panel-width must be an integer between ${MIN_PANEL_WIDTH} and ${MAX_PANEL_WIDTH} (got "${widthRaw}")`,
      );
    }
    panelWidth = parsed;
  }
  return {
    raw,
    force,
    ...(remote !== undefined ? { remote } : {}),
    panelWidth,
  };
}

/** herdr panes carry `HERDR_*` env vars (`HERDR_PANE_ID`, `HERDR_WORKSPACE_ID`, ...).
 * Exported because `ais upgrade` also checks it before running `herdr update`. */
export function insideHerdrPane(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some((key) => key.startsWith("HERDR_"));
}

/** Nesting guard: refuse launching a herdr client inside an existing herdr pane. */
export function nestingConflict(env: NodeJS.ProcessEnv): "herdr" | undefined {
  if (insideHerdrPane(env)) return "herdr";
  return undefined;
}

/* ---------------------------------- exec ----------------------------------- */

/** Build the `aistui herdr` argv from the resolved herdr path and parsed flags. */
export function wrapperArgv(opts: {
  herdrPath: string;
  inv: HerdrInvocation;
}): string[] {
  const argv = ["herdr", "--herdr-bin", opts.herdrPath, "--panel-width", String(opts.inv.panelWidth)];
  if (opts.inv.remote) argv.push("--remote", opts.inv.remote);
  return argv;
}

/* ---------------------------------- deps ----------------------------------- */

export interface HerdrCommandDeps {
  env: NodeJS.ProcessEnv;
  isInteractive(): boolean;
  herdrPath(): string | null;
  tuiPath(): string | null;
  /** One-shot self-heal when tuiPath() finds nothing: downloads aistui
   * from the matching release into ~/.local/bin. */
  ensureTuiPath?(): Promise<string>;
  /** Ensures the local console daemon is up and returns its URL. */
  consoleUrl(): Promise<string>;
  consoleToken(): Promise<string>;
  /** Runs the wrapper TUI with the given env and inherited stdio. */
  runAistui(argv: string[], env: Record<string, string>): Promise<number>;
  /** Full-stdio raw herdr exec (`--raw` or live mode). */
  execRaw(command: string, args: string[]): Promise<number>;
  log(message: string): void;
}

function realDeps(): HerdrCommandDeps {
  return {
    env: process.env,
    isInteractive: () => process.stdin.isTTY === true,
    herdrPath: () => resolveHerdrBinary() ?? null,
    tuiPath: () => resolveTuiBinary() ?? null,
    ensureTuiPath: () => ensureAistuiBinary(),
    consoleUrl: async () => {
      const { ensureConsoleRunning } = await import("./web.ts");
      const port = await ensureConsoleRunning(undefined, herdrConsoleEnsureOptions(process.env));
      return `http://127.0.0.1:${port}`;
    },
    consoleToken: async () => {
      const { readServerState } = await import("../server/state.ts");
      return (await readServerState())?.token ?? "";
    },
    runAistui: async (argv, env) => {
      const { spawnReal } = await import("../shared/exec.ts");
      const [bin, ...args] = argv;
      return await spawnReal(bin!, args, env);
    },
    execRaw: async (command, args) => {
      const { spawnReal } = await import("../shared/exec.ts");
      return await spawnReal(command, args, {});
    },
    log: (message) => console.log(message),
  };
}

function requireBinary(path: string | null, what: string, hint: string): string {
  if (path) return path;
  throw new CliUsageError(`${what} is required but was not found. ${hint}`);
}

/** Resolve `aistui`, attempting one release download if it is missing. */
async function requireTuiBinary(deps: {
  tuiPath(): string | null;
  ensureTuiPath?(): Promise<string>;
}): Promise<string> {
  const found = deps.tuiPath();
  if (found) return found;
  let reason: string | undefined;
  if (deps.ensureTuiPath) {
    try {
      return await deps.ensureTuiPath();
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err);
    }
  }
  throw new CliUsageError(
    `the aistui binary is required but was not found${reason ? `, and the automatic download from the GitHub release failed (${reason})` : ""}. Build it with (cd apps/tui && cargo build --release), or install it to ~/.local/bin/aistui.`,
  );
}

/** `ais herdr`: launch plain `herdr` in live/`--raw` mode, or run `aistui herdr`
 * in the foreground with the local overview panel. */
export async function runHerdrCommand(
  subArgv: string[],
  deps: HerdrCommandDeps = realDeps(),
): Promise<void> {
  const { positionals: rest, flags } = parseArgs(foldValuedFlags(subArgv, HERDR_VALUED_FLAGS));
  const inv = parseHerdrArgs(rest, flags);

  if (inv.raw || isAisLive(deps.env)) {
    if (!inv.raw && isAisLive(deps.env)) deps.log("ais live: ais herdr overview disabled; using raw herdr");
    const herdr = requireBinary(
      deps.herdrPath(),
      "herdr",
      'Install herdr from the herdrdev/herdr releases on GitHub (ais never bundles or installs it), or point AIS_HERDR_BIN at it.',
    );
    const code = await deps.execRaw(herdr, inv.remote ? ["--remote", inv.remote] : []);
    if (code !== 0) process.exit(code);
    return;
  }

  if (!deps.isInteractive()) {
    throw new CliUsageError(
      "ais herdr runs an interactive full-screen wrapper and needs a terminal on stdin. Run it from a shell (or use --raw for a plain non-wrapper herdr).",
    );
  }

  const conflict = nestingConflict(deps.env);
  if (conflict && !inv.force) {
    throw new CliUsageError(
      "refusing to nest: this shell already runs inside a herdr pane and ais herdr would open another herdr client inside it. Pass --force if you really mean it.",
    );
  }

  const herdr = requireBinary(
    deps.herdrPath(),
    "herdr",
    'Install herdr from the herdrdev/herdr releases on GitHub (ais never bundles or installs it), or point AIS_HERDR_BIN at it.',
  );
  const tui = await requireTuiBinary(deps);

  const env: Record<string, string> = {
    ...(await baseConsoleEnv(deps)),
  };
  if (inv.remote) {
    env.AIS_OVERVIEW_LABEL = `remote:${inv.remote}`;
    env.AIS_OVERVIEW_NOTE = `herdr is showing ${inv.remote}; this panel shows the LOCAL console`;
  }

  const argv = [tui, ...wrapperArgv({ herdrPath: herdr, inv })];
  const code = await deps.runAistui(argv, env);
  if (code !== 0) process.exit(code);
}

async function baseConsoleEnv(deps: HerdrCommandDeps): Promise<Record<string, string>> {
  const env: Record<string, string> = { AIS_CONSOLE_URL: await deps.consoleUrl() };
  const token = await deps.consoleToken();
  if (token) env.AIS_CONSOLE_TOKEN = token;
  return env;
}
