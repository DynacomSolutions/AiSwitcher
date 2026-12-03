# ais tui status page, ais herdr

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 3317-3341 3594-3713). Read before touching this area._

### `ais tui` status page (2026-09-10)

- Tab 1 (Status) leads with an "Identity cost and limits" panel: one row per
  identity and provider, merged live from `/api/limits` + `/api/usage`. It
  follows the provider-first views rule: the tool never appears; a Pi/OpenCode
  identity contributes one row per upstream provider it actually answers for.
- Columns: IDENTITY, PROVIDER (with the limits fetch-state glyph: `●` live,
  `○` cached, `✗` unavailable), EST $, REAL $, LIMITS (worst window as a
  gauge), RESETS (the worst window's scheduled reset, plus a blocking note
  like "credits depleted" and any `manualReset.availableCount` credits),
  ERROR. The full per-window detail stays on the Limits and Usage tabs.
- The EST/REAL split is the real-vs-estimate distinction, preserved: EST $ is
  tokscale's token-estimate valuation of local token counts (never billed);
  REAL $ is provider-reported billed spend from `extraCost`/`overage`
  (`spentUsd`, or the provider's own status wording when no figure exists;
  `-` when the provider has no overage concept at all). AWS Bedrock rows
  feed the same column from the usage payload's `realCost` (Cost Explorer
  month-to-date + the enforced budget's limit, rendered `$actual/$limit`);
  only an ANSWERED query maps, so an errored real fetch never renders as a
  confirmed zero.
- Polling reuses the shared per-endpoint loops: status/processes 3s,
  limits/usage 60s (server caches 45s); `r` on the status tab refreshes all
  four sources. Scan requests use a per-endpoint client timeout (50s limits,
  70s usage) that outlasts the console's server-side scan budget, so a
  cold-cache poll is waited out rather than aborted mid-scan.

## Herdr bridge, tab titles and swap continue (removed, 2 Dec 2026)

The owner removed these on 2 Dec 2026: the console Herdr tab, the server
endpoint `GET /api/herdr-bridge` and its scheduler, the Herdr tab titles set by
the session sidecar and the Pi extension, the overview panel's bridge poll and
highlight markers, and the Herdr-driven `ais claude-swap continue` step. See `history.md`.

`ais herdr` and `apps/tui/src/herdr.rs` stay as a plain launcher. The live image
tty1 boot runs `exec /usr/bin/ais herdr`
(`image/archiso/airootfs/etc/profile.d/ais-live-boot.sh`) and Herdr stays
installed in the live image. In live mode the command execs the raw herdr client
directly without starting the console daemon. Outside live mode, the right-hand
overview panel renders cost, limit bars, resets and breach markers. It polls
only `/api/limits`, `/api/usage` and `/api/spend-guard`, and does not mark open
herdr panes. `ais upgrade` keeps its herdr row.

## `ais herdr` plain launcher

`src/cli/herdr.ts`, `apps/tui/src/herdr.rs` and `apps/tui/src/overview.rs`
implement the foreground launcher:

- **Herdr stays independent.** AIS never bundles, vendors or installs herdr.
  `resolveHerdrBinary()` (`src/shared/herdr-bin.ts`) checks `AIS_HERDR_BIN`,
  then `PATH`, then `~/.local/bin/herdr`. Missing herdr returns a clear error.
- **Live and `--raw` modes.** When `AIS_LIVE=1` or `--raw` is set, `ais herdr`
  execs the resolved `herdr` binary directly (passing `--remote <target>` when
  given) and does not start the console daemon.
- **Native overview wrapper.** Otherwise `ais herdr` requires an interactive
  TTY, checks the `HERDR_*` nesting guard (`--force` bypasses it), resolves
  `aistui` (with one-shot release self-heal) and runs `aistui herdr` in the
  foreground with herdr on the left and the local overview panel on the right
  (`--panel-width=16..80`, default `42`).
- **Console credentials and idle shutdown.** `AIS_CONSOLE_URL` and
  `AIS_CONSOLE_TOKEN` pass to `aistui` through environment variables, never
  `argv`. A console daemon started by `ais herdr` exits after
  `HERDR_CONSOLE_IDLE_SHUTDOWN_MS` of idle time unless
  `AIS_HERDR_KEEP_CONSOLE=1` is set.
- **Remote passthrough.** `--remote=<ssh-target>` passes `--remote <target>` to
  the real `herdr` client. The overview panel always reads the local console and
  shows `AIS_OVERVIEW_LABEL` and `AIS_OVERVIEW_NOTE` to say so.
- **Removed flags.** Unknown flags fail with `CliUsageError`. The remote-console
  SSH tunnel (`--remote-ais`) and old tmux-era flags (`--new`, `--panel-cmd`,
  `--tmux-socket`) are removed.
