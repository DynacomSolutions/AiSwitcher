# ais upgrade

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 929-992). Read before touching this area._

- **`ais upgrade` owns a deterministic real-CLI installation for every
  installed AIS shim.** The old design blindly invoked each real binary's
  supposed `update` subcommand and skipped missing tools. An unsupported
  subcommand can be interpreted as a chat prompt, and a successful updater
  can leave an older binary selected by `PATH`. Neither proves an upgrade.
  Presence of `~/.local/bin/{claude,codex,grok,kimi,zai}` now expresses the
  intended tool set. `upgrade.ts` installs/upgrades Claude Code
  (`@anthropic-ai/claude-code`), Codex (`@openai/codex`), Kimi Code
  (`@moonshot-ai/kimi-code`), and Crush (`@charmland/crush`, the real CLI
  behind `zai`) in the user-owned `~/.ais/npm` prefix (formerly
  `~/.local/share/ais/npm` — see "~/.ais: one consolidated root" below). Grok
  uses xAI's `https://x.ai/cli/install.sh`, which writes to `~/.grok/bin`. AIS
  gives that installer a process-local PATH containing the target directory
  and clears `SHELL`, preventing it from rewriting shell startup files or
  symlinking the real binary over the shim. `resolveRealBinary()` prefers
  those locations, so the upgraded binary wins immediately over stale system
  packages. A native updater is only a fallback when the managed installer is
  unavailable or fails, and is called only after the exact subcommand is found
  as its own command line in `--help`. npm's install-script policy is
  satisfied with narrow per-tool allowlists (Claude's own package; Kimi plus
  `node-pty`; Crush's own package), never
  `--dangerously-allow-all-scripts`. This is distinct from `ais update`, which
  only refreshes this project's shim binaries and, on Linux with a user
  systemd manager, (re)installs and starts `ais-profile-sync.service`
  (restarted when `ais` itself changed; a missing manager is only a warning). For the public npm registry,
  `upgrade.ts` resolves the small `/latest` manifest, pins npm to that exact
  version with `--prefer-online` (sent on every managed install, including the
  `@latest` fallback, so npm's cached packument can never pick yesterday's
  release) and avoids reinstalling only when the package manifest AND the
  managed binary's reported `--version` semver agree with the pinned version.
  A custom
  scoped or default npm registry never triggers a public-registry lookup.
  Exit codes are never treated as evidence on their own (verified live
  2026-09-12: `grok update` exits 0 printing "installed successfully" while
  npm's install-script policy blocked the package postinstall and the binary
  was untouched). After any install, the runner re-probes `--version` and
  parses the first semver it prints (every vendor shape: `2.1.268 (Claude
  Code)`, `codex-cli 0.154.0`, `crush version v0.93.1`, `grok 1.0.25 (sha)
  [stable]`): a manifest that did not move to the pinned version, or a binary
  on the RESOLVED path (what the shim actually execs) still reporting an older
  version than installed, turns the row into an honest FAILED with the reason
  (the latter is PATH shadowing: another install is winning, and reinstalling
  cannot fix it). Grok is checked against xAI's own stable channel
  (`https://x.ai/cli/stable`, GCS mirror fallback: the same two URLs its
  install.sh reads, and the source its updater announces updates from; npm
  knows nothing about it): when `grok update` exits 0 but the version is
  still below the channel, the row falls through to xAI's installer, and if
  the version is STILL short afterwards the row fails with "grok still
  reports X ... channel latest is Y". With the channel unreachable the row
  degrades to before/after version evidence ("already X" for an unchanged
  readable version, mirroring herdr) instead of a fabricated success.
  The Antigravity CLI `agy` (runs the T3 Gemini entries, see gateway.md "Gemini") has no npm package and no
  shim. `ais upgrade` installs it only when a gemini T3 instance exists (`presence`). The installer is `agy-tarball`
  (`src/cli/upgrade-agy.ts`): a PINNED release tarball (version, build id and SHA-256 in the source), never "latest". The archive
  is checked against the pin before anything is unpacked; the single executable `antigravity` is saved as `agy` in the managed bin
  folder (temporary name, atomic rename). The row is a failure unless `agy --version` reports the pinned version afterwards. Only
  `linux-x64` has a pin: another platform fails with a clear reason. A new release needs a new pin in a pull request.
  ZCode (the Z.AI CLI that runs the T3 Z.AI entries) has no npm package either. `ais upgrade` installs it only when a Z.AI T3
  instance exists (`presence`, `hasZaiT3Instance`). Two rows: `zcode` (installer `zcode-bundle`, `src/cli/upgrade-zcode.ts`) and
  `zcode-acp` (npm `zcode-acp-server` at an EXACT pin: no `/latest` lookup, `--ignore-scripts`, no native updater, no fallback).
  `zcode` is a PINNED release deb of the vendor CDN (release version, URL and SHA-512 in the source). The deb is streamed to a work
  folder under `~/.ais/zcode`, its SHA-512 is checked before anything is unpacked, the `ar` archive is read in TypeScript (no `ar`
  needed), and `tar -xJ` unpacks only the `glm` folder and the built-in provider table to `~/.ais/zcode/<version>` (paths from
  `src/shared/ais-home.ts`). A shell shim `zcode` in the managed bin folder runs the bundle with Node. The version folder is swapped in three steps (old folder aside, new folder in, old folder deleted; a failure moves the old one back). The previous version stays, so a running session keeps its bundle; only older ones are deleted. Temporary names hold the host name, because a host and a pod can share `~/.ais` and a pid means nothing across them: `.work-<host>-<pid>`, `.<version>.<host>.<pid>.tmp` and `.<version>.<host>.<pid>.old`. Each run first deletes the stale entries of dead pids of its own host in `~/.ais/zcode` (entries of another host stay), and the stale `.zcode.<host>.<pid>.tmp` shim files in the managed bin folder. A `.old` folder of a pre-release version also comes back. A prune of old versions that fails after a good install is a warning, not an error. The host needs Node with
  `node:sqlite` and `node:sea` (22.13 or later): without it the row fails with that reason. `zcode --version` prints the CLI version
  (`ZCODE_CLI_VERSION`, 0.17.1), not the release version (`ZCODE_APP_VERSION`, 3.18.2): the row checks the first. Both rows are a
  failure unless the probe reports exactly the pin (a newer binary is also reinstalled). Only `linux-x64` has a pin. Tests never
  download: they use synthetic deb fixtures and fake `download`/`extract` deps.
- **Every provider ships its CLI** (owner rule, 29 Nov 2026). `src/cli/provider-clis.ts` (`PROVIDER_CLIS`) is typed over
  `GatewayProvider`: a new provider is a compile error until its CLI is listed. The `cli` capability of
  `test/provider-contract.test.ts` fails on a provider with no CLI, a CLI with no `UPGRADE_SPECS` entry, a `source` pin with no exact
  version or checksum or no row in `src/cli/cli-pins.json`, and a T3 instance kind whose binary is not listed with role `t3`
  (`T3_KIND_BINARIES`; this is what stops Z.ai from passing on `crush` while T3 runs ZCode). Pins in source: `agy` (1.5.20,
  sha256 and sha512), `zcode` (3.18.2, sha512) and `zcode-acp-server` (0.88.1). The other CLIs follow the newest release. Regenerate
  the committed file with `bun scripts/cli-pins.ts --write`; a test fails on drift.
- **Pods use the same pins.** `ais upgrade --pins` prints the pins as JSON (and the installed version of each `latest` CLI). The
  cluster images name their Dockerfile ARGs in `podArgs`. A pin bump is two pull requests, in this order: the pin here first, then
  the Dockerfile ARGs. The cluster side tests equality against `src/cli/cli-pins.json`.
  Since the parallel-status redesign (2026-09), the upgrades themselves run
  CONCURRENTLY: `planUpgrades` checks every shim, then groups specs by
  installer key so identical physical installers collapse onto one
  leader whose followers await its result, and `runUpgradeWithDeps` starts
  all leaders at once. A tool's failure never aborts its siblings; the
  overall exit code is non-zero when any tool failed, and a cancellation
  exit code (Ctrl-C: 129/130/131/143) still propagates after the in-flight
  installs settle. On a TTY, `runUpgrade` renders a stable one-row-per-tool
  status list (pending/running/done/failed/skipped, spinners via live.ts's
  `withLiveRender`, the same pattern as `ais limits`) driven by the pure
  transition reducer in `cli/upgrade-status.ts`; every installer child runs
  captured (`exec.ts`'s `spawnCaptured`) so npm/Grok noise cannot interleave
  into the frame and is printed tail-truncated only for failed tools. On a
  pipe or CI the same run degrades to plain start/finish lines per tool, so
  logs stay useful without the old scrolling npm output.

