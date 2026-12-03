import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PANEL_WIDTH,
  HERDR_CONSOLE_IDLE_SHUTDOWN_MS,
  herdrConsoleEnsureOptions,
  insideHerdrPane,
  nestingConflict,
  parseHerdrArgs,
  runHerdrCommand,
  wrapperArgv,
  type HerdrCommandDeps,
} from "../../src/cli/herdr.ts";
import { CliUsageError } from "../../src/cli/errors.ts";

function invocationFlags(overrides: Record<string, string | true> = {}): Record<string, string | true> {
  return { ...overrides };
}

describe("parseHerdrArgs", () => {
  test("defaults: no raw/force/remote, width 42", () => {
    expect(parseHerdrArgs([], invocationFlags())).toEqual({
      raw: false,
      force: false,
      panelWidth: DEFAULT_PANEL_WIDTH,
    });
  });

  test("accepts the documented flags", () => {
    const parsed = parseHerdrArgs(
      [],
      invocationFlags({ raw: true, force: true, remote: "box", "panel-width": "38" }),
    );
    expect(parsed).toEqual({
      raw: true,
      force: true,
      remote: "box",
      panelWidth: 38,
    });
  });

  test("rejects positionals and a malformed width", () => {
    expect(() => parseHerdrArgs(["extra"], invocationFlags())).toThrow(CliUsageError);
    expect(() => parseHerdrArgs([], invocationFlags({ "panel-width": "42x" }))).toThrow(CliUsageError);
    expect(() => parseHerdrArgs([], invocationFlags({ "panel-width": "200" }))).toThrow(CliUsageError);
    expect(parseHerdrArgs([], invocationFlags({ "panel-width": "42" })).panelWidth).toBe(42);
  });

  test("rejects removed and unknown flags", () => {
    for (const flag of ["remote-ais", "new", "panel-cmd", "tmux-socket", "unknown-flag"]) {
      expect(() => parseHerdrArgs([], invocationFlags({ [flag]: true }))).toThrow(
        new RegExp(`unknown flag "--${flag}"`),
      );
      expect(() => parseHerdrArgs([], invocationFlags({ [flag]: "value" }))).toThrow(CliUsageError);
    }
  });
});

describe("herdrConsoleEnsureOptions (console daemon lifetime)", () => {
  test("default: a daemon herdr spawns itself is told to idle-shutdown", () => {
    expect(herdrConsoleEnsureOptions({})).toEqual({ idleShutdownMs: HERDR_CONSOLE_IDLE_SHUTDOWN_MS });
  });

  test("AIS_HERDR_KEEP_CONSOLE=1 opts back into keeping a freshly spawned daemon running", () => {
    expect(herdrConsoleEnsureOptions({ AIS_HERDR_KEEP_CONSOLE: "1" })).toEqual({});
  });

  test("any other value (including unset) keeps the default idle-shutdown", () => {
    expect(herdrConsoleEnsureOptions({ AIS_HERDR_KEEP_CONSOLE: "true" })).toEqual({
      idleShutdownMs: HERDR_CONSOLE_IDLE_SHUTDOWN_MS,
    });
    expect(herdrConsoleEnsureOptions({ AIS_HERDR_KEEP_CONSOLE: "0" })).toEqual({
      idleShutdownMs: HERDR_CONSOLE_IDLE_SHUTDOWN_MS,
    });
  });
});

describe("nestingConflict", () => {
  test("HERDR_* vars mean herdr; clean env passes", () => {
    expect(nestingConflict({ HERDR_PANE_ID: "w1:p1" })).toBe("herdr");
    expect(nestingConflict({ PATH: "/usr/bin" })).toBeUndefined();
  });

  test("tmux is NOT a conflict: the native wrapper is a plain TUI and nests fine", () => {
    expect(nestingConflict({ TMUX: "/tmp/tmux-0/default,1,0" })).toBeUndefined();
  });
});

describe("insideHerdrPane", () => {
  test("any HERDR_* variable means this shell sits in a herdr pane", () => {
    expect(insideHerdrPane({ HERDR_PANE_ID: "w1:p1" })).toBe(true);
    expect(insideHerdrPane({ HERDR_WORKSPACE_ID: "ws" })).toBe(true);
  });

  test("plain tmux or a clean env does not", () => {
    expect(insideHerdrPane({ TMUX: "/tmp/tmux-0/default,1,0" })).toBe(false);
    expect(insideHerdrPane({})).toBe(false);
  });
});

describe("wrapperArgv", () => {
  test("subcommand first, resolved herdr path, panel width", () => {
    const inv = parseHerdrArgs([], invocationFlags());
    expect(wrapperArgv({ herdrPath: "/usr/bin/herdr", inv })).toEqual([
      "herdr",
      "--herdr-bin",
      "/usr/bin/herdr",
      "--panel-width",
      "42",
    ]);
  });

  test("--remote rides as the passthrough flag pair", () => {
    const inv = parseHerdrArgs([], invocationFlags({ remote: "herdr.example", "panel-width": "38" }));
    expect(wrapperArgv({ herdrPath: "/opt/bin/herdr", inv })).toEqual([
      "herdr",
      "--herdr-bin",
      "/opt/bin/herdr",
      "--panel-width",
      "38",
      "--remote",
      "herdr.example",
    ]);
  });
});

/* ------------------------------- command runner ----------------------------- */

interface Harness {
  tuiRuns: Array<{ argv: string[]; env: Record<string, string> }>;
  raw: string[][];
  logs: string[];
  consoleEnsured: number;
  deps(overrides?: Partial<HerdrCommandDeps>): HerdrCommandDeps;
}

function harness(env: NodeJS.ProcessEnv = {}): Harness {
  const tuiRuns: Array<{ argv: string[]; env: Record<string, string> }> = [];
  const raw: string[][] = [];
  const logs: string[] = [];
  let consoleEnsured = 0;
  return {
    tuiRuns,
    raw,
    logs,
    get consoleEnsured() {
      return consoleEnsured;
    },
    deps(overrides: Partial<HerdrCommandDeps> = {}): HerdrCommandDeps {
      return {
        env,
        isInteractive: () => true,
        herdrPath: () => "/usr/bin/herdr",
        tuiPath: () => "/usr/local/bin/aistui",
        consoleUrl: async () => {
          consoleEnsured++;
          return "http://127.0.0.1:47129";
        },
        consoleToken: async () => "sekrit-token",
        runAistui: async (argv, runEnv) => {
          tuiRuns.push({ argv, env: runEnv });
          return 0;
        },
        execRaw: async (_command, args) => {
          raw.push(args);
          return 0;
        },
        log: (message) => logs.push(message),
        ...overrides,
      };
    },
  };
}

describe("runHerdrCommand", () => {
  test("live mode uses raw herdr without starting the console", async () => {
    const exitCode = process.exitCode ?? 0;
    const h = harness({ AIS_LIVE: "1" });
    await runHerdrCommand(["--remote=synthetic-target"], h.deps());
    expect(h.raw).toEqual([["--remote", "synthetic-target"]]);
    expect(h.tuiRuns).toEqual([]);
    expect(h.consoleEnsured).toBe(0);
    expect(h.logs).toEqual(["ais live: ais herdr overview disabled; using raw herdr"]);
    expect(process.exitCode ?? 0).toBe(exitCode);
  });

  test("--raw execs plain herdr with no wrapper (and honours --remote)", async () => {
    const h = harness();
    await runHerdrCommand(["--raw"], h.deps());
    expect(h.raw).toEqual([[]]);
    expect(h.tuiRuns).toEqual([]);
    await runHerdrCommand(["--raw", "--remote=box"], h.deps());
    expect(h.raw[1]).toEqual(["--remote", "box"]);
  });

  test("missing herdr explains the never-bundled rule and names the herdr releases", async () => {
    const h = harness();
    await expect(
      runHerdrCommand([], { ...h.deps(), herdrPath: () => null }),
    ).rejects.toThrow(/herdrdev\/herdr releases/);
  });

  test("non-interactive stdin is refused before any side effects", async () => {
    const h = harness();
    await expect(
      runHerdrCommand([], { ...h.deps(), isInteractive: () => false }),
    ).rejects.toThrow(/needs a terminal/);
    expect(h.consoleEnsured).toBe(0);
    expect(h.tuiRuns).toEqual([]);
  });

  test("the nesting guard refuses inside a herdr pane; --force overrides it", async () => {
    const h = harness({ HERDR_PANE_ID: "w1:p1" });
    await expect(runHerdrCommand([], h.deps())).rejects.toThrow(/herdr pane|--force/);
    const forced = harness({ HERDR_PANE_ID: "w1:p1" });
    await runHerdrCommand(["--force"], forced.deps());
    expect(forced.tuiRuns).toHaveLength(1);
  });

  test("plain mode: console ensured, env carries credentials, aistui herdr runs in the foreground", async () => {
    const h = harness();
    await runHerdrCommand([], h.deps());
    expect(h.tuiRuns).toEqual([
      {
        argv: ["/usr/local/bin/aistui", "herdr", "--herdr-bin", "/usr/bin/herdr", "--panel-width", "42"],
        env: {
          AIS_CONSOLE_URL: "http://127.0.0.1:47129",
          AIS_CONSOLE_TOKEN: "sekrit-token",
        },
      },
    ]);
  });

  test("space form folds: --remote box --panel-width 38", async () => {
    const h = harness();
    await runHerdrCommand(["--remote", "box.example", "--panel-width", "38"], h.deps());
    expect(h.tuiRuns[0]!.argv).toEqual([
      "/usr/local/bin/aistui",
      "herdr",
      "--herdr-bin",
      "/usr/bin/herdr",
      "--panel-width",
      "38",
      "--remote",
      "box.example",
    ]);
  });

  test("a bare valued flag with no value keeps its requires-a-value error", async () => {
    await expect(runHerdrCommand(["--remote"], harness().deps())).rejects.toThrow(
      /--remote requires a value/,
    );
  });

  test("a following boolean flag is never eaten as a space-form value", async () => {
    await expect(runHerdrCommand(["--remote", "--raw"], harness().deps())).rejects.toThrow(
      /--remote requires a value/,
    );
  });

  test("an unknown positional after space-form flags still fails", async () => {
    const h = harness();
    await expect(runHerdrCommand(["--remote", "box.example", "junk"], h.deps())).rejects.toThrow(
      /takes no positionals/,
    );
    expect(h.tuiRuns).toEqual([]);
  });

  test("--remote passes through to herdr and shows local console data with a note", async () => {
    const h = harness();
    await runHerdrCommand(["--remote", "box.example"], h.deps());
    expect(h.tuiRuns[0]!.argv.at(-1)).toBe("box.example");
    expect(h.tuiRuns[0]!.env.AIS_OVERVIEW_LABEL).toBe("remote:box.example");
    expect(h.tuiRuns[0]!.env.AIS_OVERVIEW_NOTE).toContain("shows the LOCAL console");
    expect(h.tuiRuns[0]!.env.AIS_CONSOLE_URL).toBe("http://127.0.0.1:47129");
  });

  test("non-zero exit code from aistui propagates via process.exit", async () => {
    const h = harness();
    const deps = h.deps({
      runAistui: async (argv, env) => {
        h.tuiRuns.push({ argv, env });
        return 3;
      },
    });
    const realExit = process.exit;
    let exitCode: number | undefined;
    (process as { exit: (code?: number) => never }).exit = ((code?: number) => {
      exitCode = code;
      throw new Error(`exit ${code}`);
    }) as (code?: number) => never;
    try {
      await expect(runHerdrCommand([], deps)).rejects.toThrow(/exit 3/);
    } finally {
      process.exit = realExit;
    }
    expect(exitCode).toBe(3);
  });

  test("aistui self-heal: a missing binary downloads once from the release before launching", async () => {
    const h = harness();
    let healCalls = 0;
    await runHerdrCommand(
      [],
      h.deps({
        tuiPath: () => null,
        ensureTuiPath: async () => {
          healCalls++;
          return "/home/user/.local/bin/aistui";
        },
      }),
    );
    expect(healCalls).toBe(1);
    expect(h.tuiRuns[0]!.argv[0]).toBe("/home/user/.local/bin/aistui");
  });

  test("aistui unresolvable even after self-heal: error names both the build and the download failure", async () => {
    const h = harness();
    await expect(
      runHerdrCommand(
        [],
        h.deps({
          tuiPath: () => null,
          ensureTuiPath: async () => {
            throw new Error("no network");
          },
        }),
      ),
    ).rejects.toThrow(/no network[\s\S]*cargo build --release/);
    expect(h.tuiRuns).toEqual([]);
  });
});
