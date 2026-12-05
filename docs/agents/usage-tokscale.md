# ais usage, tokscale and breakdown

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 763-928). Read before touching this area._

- **`ais usage` (per-identity/provider token usage via tokscale) is a new
  `ais` subcommand, not another proxy binary.** The proxy pattern
  (`claude`/`codex`/`grok`/`kimi`/`zai`/`open`) exists for tools where exactly
  one identity is active per invocation — resolve it, swap in one (or, for
  zai, a few — see "zai case study") env var(s), exec once.
  tokscale's job is the opposite shape: survey many identities/providers in
  one report, which the "resolve one identity" model can't express. `ais`
  already does this kind of cross-identity, read-only work generically
  (`ais identities list`/`show` already loop over every tool's registry), so
  `ais usage` (`src/cli/usage/`) is a small extension of that, not a new
  category of tool.
  - **Per-tool scoping:** codex/grok/kimi need
    nothing extra — tokscale itself reads `CODEX_HOME`/`GROK_HOME`/
    `KIMI_CODE_HOME`, the exact env vars this project already redirects per
    identity. claude is the odd
    one out: tokscale hardcodes `<home>/.claude/projects` with no
    `CLAUDE_CONFIG_DIR`-equivalent override anywhere in its source, so
    `tokscaleInvocationFor()` (`src/cli/usage/tokscale.ts`) instead sets
    `TOKSCALE_EXTRA_DIRS=claude:<identity's configDir>/projects` — an
    additive extra scan root tokscale supports without symlinks. Its default
    scan root remains active, so the top-level `~/.claude/projects` must be
    empty to avoid including unrelated sessions.
  - **bunx concurrency race (history):** several concurrent
    `bunx tokscale@latest` processes can fail with `error: Failed to link
    @tokscale/cli: EEXIST` in bunx's global `.bin` link step, even on a warm
    cache (reproduced on bun 1.3.11). Report scans worked around it first by
    serializing bunx, then by spawning the native binary bunx had cached in
    `~/.bun/install/cache/@tokscale/` after a daily `--version` warm-up.
    That machinery was removed on 2026-11-06: every report and daily figure
    now comes from the AIS-patched shared binary's native export (below), so
    no collector path runs PATH/bunx Tokscale. Passthrough execs one process,
    so the race does not arise there. Every remaining Tokscale spawn still
    goes through one process-wide slot (`withTokscaleProcessSlot`) to bound
    memory.
  - tokscale is deliberately not a `package.json` dependency of this project
    (see `resolveTokscaleCommand()`) — it ships heavy platform-specific
    native optional-deps that don't belong bundled into a thin-wrapper
    project's own install; `Bun.which("tokscale")` first, `bunx` on demand
    otherwise.
  - **The aggregate report alone wasn't "full tokscale capability"** — the
    first cut only exposed the JSON summary table, not the TUI/`graph`/
    `monthly`/`hourly`/`pricing`/`report`/`wrapped`/social commands tokscale
    actually has. Fixed by adding `ais usage [--identity=] [--tool=]
    <tokscale args>` passthrough (`src/cli/usage/passthrough.ts`), which
    `execReal`s the real tokscale process with full stdio inheritance (so the
    interactive TUI's raw-mode terminal handling works) instead of capturing
    stdout for JSON parsing. Scoped to exactly one identity when `--identity=`
    is given (an interactive/streaming invocation can't run once per identity
    and merge results the way the JSON report can; ambiguous `--identity`
    matches require `--tool=` to disambiguate, same rule as
    `resolveMutationTarget`) — see the next two bullets for what "unscoped"
    actually means and why a literal `--` turned out not to be required.
  - **"--identity omitted" must NOT mean "no env injection at all" — that
    was the first cut and it was wrong.** tokscale's own bare defaults
    resolve to this project's top-level `~/.claude`/`~/.codex`/`~/.grok`/
    `~/.kimi-code` containers, which are deliberately empty of real session
    data (every real identity's data lives one level down, in
    `identities/<name>/` — see
    "Disk layout"). An unscoped passthrough with no env injection therefore
    showed next to nothing, defeating the entire point of "show me
    everything" commands like `tui`. Fixed by merging every configured
    identity (optionally narrowed by `--tool=`) into one `TOKSCALE_EXTRA_DIRS`
    value (`buildMergedExtraDirs()` in `src/cli/usage/tokscale.ts`) and
    running a single tokscale process — confirmed empirically that
    `TOKSCALE_EXTRA_DIRS` accepts multiple comma-separated entries, including
    several for the same client id, and that a merged value surfaces every
    identity/provider's data simultaneously with correct per-client totals.
    Building an extra-dir entry needs the SAME final relative path tokscale's
    own env-var resolution appends (`.../projects` for claude, `.../sessions`
    for codex, grok, and kimi — see `EXTRA_DIR_RELATIVE`), not just the
    identity's bare `configDir`. One real limitation this doesn't solve:
    tokscale itself has no "identity"/"account" concept for claude, grok, or
    kimi (only client/model/workspace/session) — merging several identities'
    data means
    tokscale sees one undifferentiated pool of e.g. claude sessions, not
    N separate accounts. `--group-by workspace,model` is the closest
    tokscale-native approximation (each identity's projects tend to live
    under distinct directories) but it's a correlation, not a first-class
    field — don't oversell this as true per-account breakdown in future docs.
  - **A literal `--` before the tokscale args turned out not to be required
    — first cut demanded it, second pass removed that friction.**
    `splitPassthroughArgs()` (`src/cli/usage/dispatch.ts`) now triggers
    passthrough on either an explicit `--` OR the first token that isn't one
    of `ais usage`'s own recognized flags (`identity`, `tool`, `json`) —
    whether that's a bare tokscale subcommand (`tui`, `monthly`) or one of
    tokscale's own flags (`--group-by`, `--client`). Deliberately does NOT
    just split on "the first bare positional token": a tokscale flag that
    takes a space-separated value (`--group-by workspace,model`) has its
    VALUE as a bare token, and treating that value as "the start of a
    subcommand" would silently produce a broken command — the fix instead
    checks the FLAG NAME against a small fixed whitelist of `ais`'s own three
    flags, so any `--xxx` we don't recognize (regardless of what follows it)
    immediately starts passthrough, not just bare words. `--` is still fully
    supported for `ais usage -- --json` (tokscale's own `--json` flag,
    distinct from ais's own `--json` aggregate-mode flag, which would
    otherwise win by default when typed bare).
  - **zai has no tokscale integration at all.** Its real binary, `crush`
    (github.com/charmbracelet/crush), has an as-yet-uninvestigated
    session-storage format, and tokscale (github.com/junhoyeo/tokscale, a
    third-party project) has no `"zai"`/`"crush"` client id of its own
    regardless — not a gap this project's own env-var-mapping trick can
    close the way it did for claude. `tokscaleInvocationFor()`
    returns `undefined` for `"zai"` and every caller (`run.ts`'s `runOne`,
    `passthrough.ts`) reports "not supported" for that target instead of
    crashing; `buildMergedExtraDirs()` silently drops zai targets from the
    merged `TOKSCALE_EXTRA_DIRS` value rather than erroring the whole
    unscoped passthrough over one unsupported tool.
  - **`--client` must come AFTER the tokscale subcommand, not before —
    confirmed by direct testing, undocumented in tokscale itself.**
    `tokscale --client claude models` silently ignores the filter (every
    other clients' data can leak into the report);
    `tokscale models --client claude` scopes correctly. Root-level
    invocations with no subcommand accept either order fine. So
    `runPassthrough()` always appends `clientArgs` (`--client <tool>`) AFTER
    the caller's own tokscale args, never before — the exact inverse of what
    would seem natural, and easy to get wrong again if this ever gets
    refactored without re-reading why.

- **The usage snapshot collector runs Tokscale exactly once per source: the
  AIS-patched native export (2026-11-05).** Its daily figures (date span,
  per-day tokens and totals) used to come from a second process, an
  `hourly --client <tool> --json` via PATH/`bunx tokscale@latest`: unpatched
  upstream Tokscale with no AIS cache, no stat-only mode and none of the
  warm-scan fixes, re-reading every transcript once per identity. The
  collector now derives them from the export it already reads and validates
  (`dailyUsageFromNativeMessages`, applied in `snapshot.ts`'s
  `savePartition`), mirroring Tokscale 4.20's hourly aggregation: recovery
  daily rows and undated balances skipped, timestamp-less rows keyed by date,
  costs summed per hour in message order.
  - **Bucket timezone: the exporter's config wins.** Hours are keyed in the
    `scanner.bucketTimezone` of the `settings.json` in the TOKSCALE_CONFIG_DIR
    the exporting process ran with (carried as the batch candidate's
    `tokscaleConfigDir`, read after the run so Tokscale's own first-run pin
    is seen). That is the isolated config, not the user's default
    `~/.config/tokscale`: the exporter never reads the default, and the
    batch's own `date` fields and recovery rows were bucketed in the
    isolated zone, so any other file would contradict the batch.
  - **Zone names match chrono-tz, not Intl.** Tokscale parses the name with
    chrono-tz 0.10.4 (case-sensitive IANA names and links); anything else
    (`asia/bangkok`, `+07:00`) means local time. `tokscale-zones.ts` holds
    that crate's name list; regenerate it when the vendored Tokscale moves.
  - `test/fixtures/tokscale-native-daily` (regenerate with its
    `generate.ts` and the patched binary) pins equality with the patched
    binary's own `hourly` over duplicates, the recovery overlay and a DST
    change.

  Report scans have no PATH/bunx fallback (a missing export is an error
  row). PATH/bunx Tokscale remains only for `ais usage <tokscale args>`
  passthrough (other than `tui`).

- **Collector disk I/O: a cycle reads and writes what changed, not the
  history (2026-11-06).** Measured live before this change, a pool cycle read
  about 19 GB (mostly page cache, 1.8 GB from disk) and wrote 0.8 GB, because
  appended multi-GB Claude transcripts were read whole three times. The rules:
  - Swap-pool attribution (`claude-swap/attribution.ts`) keeps a schema-2
    cache: a small index (`<key>.v2.json`) plus one append-only hits log per
    transcript (`<key>.v2.json.d/`). An unchanged transcript is not opened, a
    grown one is read from its last newline, and only new hits are appended.
    Resume safety is a sampled check (same inode, not shorter than the
    offset, which may lie past the pre-read stat size of a file that grew
    mid-read, SHA-256 of the
    first 4 KiB and the 64 KiB before the offset); see `CachedUsageFile` for
    the trade-off. Schema-1 hits of unchanged files are adopted once.
  - Claude checkpoint resumes in the patched Tokscale verify a sampled prefix
    digest (at most 256 KiB read), not a full-prefix hash
    (`vendor/tokscale/README.md`).
  - Each committed batch records `messagesSha256` and its `bucketTimezone`.
    The next export passes the digest; identical messages come back as a
    small `unchanged` envelope, the partition keeps its batch pointer and
    daily figures, and nothing is promoted or read back. The digest is offered
    (and an `unchanged` answer accepted) only while the batch file keeps the
    size and mtime recorded at promotion.
  - Codex Bedrock partitions read their all-time rollouts through a per-file
    record cache (`usage/local-spend/`), keyed on dev, inode, size, mtime and ctime.
  - Each native export passes `TOKSCALE_AIS_CACHE_SCOPE`, a hash of the tool
    and the scanned source directory (`aisTokscaleCacheScope`), so Tokscale
    keeps one message cache per source
    (`isolated-config/cache/source-message-cache-v2-ais-scope/<scope>/`) and
    an export loads and rewrites only its own entries. Keying by directory,
    not identity name, keeps the cache across a rename; cache entries are
    keyed by absolute path, so a new directory could not reuse them anyway.
    Every scoped export stamps its scope directory's mtime; a cycle removes a
    scope only when no live source uses it and it has been idle for 30 days,
    and skips the sweep when target or pool discovery failed or a native
    tool that has identity directories has no identities registry file (a
    missing file loads as an empty list). A tool never used on the host (no
    identity directories) needs no registry. The age floor also protects a second collector that sees
    the same caches under translated paths. Measured live on 7 Nov
    2026 before this change, every Claude export read the whole 611 MB Claude
    namespace and every Codex export the 337 MB Codex one, even for an
    unchanged identity: about 8 GB of the roughly 10 GB a full round read.
    Each scope seeds itself once from the shared shards (see
    `vendor/tokscale/README.md`).
  - Codex resumes and Codex fingerprints use the sampled digest, as Claude
    checkpoints do, instead of hashing the whole rollout.
  - An unchanged Claude or Codex source is not exported again
    (`source-fingerprint.ts`). Before a due source is read, the cycle takes a
    stat fingerprint of every file under the roots Tokscale v4.20.0 scans for
    it (Claude: `<config>/projects`, `<config>/transcripts`, the Claude
    desktop session stores and its IndexedDB store and blob directory, in
    all three app locations; Codex: `sessions`, `archived_sessions`, the
    headless `codex` roots), plus the AIS release and the running compiled
    AIS image's SHA-256 (`/proc/self/exe` on Linux, so a build renamed over
    the path mid-cycle is not mistaken for the running one; a merge without a
    version bump is a new build; an unreadable image leaves the version only), the exporter binary's
    SHA-256, the isolated `settings.json`, `custom-pricing.json` and
    `recovered-usage-v1.json` (a missing file counts as its own value) and
    the pricing caches' data (their hourly refresh stamp excluded). Digests of the binary and pricing files are remembered with
    their stat in `native-tokscale/source-fingerprint-digests.json`. When the
    fingerprint equals the one recorded at the partition's last export, the
    committed batch is intact, the last attempt succeeded and that export is
    under 6 hours old, the partition keeps its batch and rows, relabelled with
    the identity as it is now, and Tokscale is not started. Only the live
    extra-cost probe runs, six at a time, alongside the exports, so a slow
    probe never delays a changed or dirty source. A symlink in a source
    tree, a `~/.cc-mirror` directory or configured extra scan paths make a
    source undecidable: it is always exported. Dirty markers still force an
    export. A source whose snapshot write throws is recorded as an error
    with its last committed rows, batch and success time and no fingerprint,
    so the next cycle exports it again; the others still commit; neither batch rejects, so no write of the
    cycle happens after it returns and releases the snapshot lock. Why: every export loads the source's whole Tokscale message cache
    even to answer `unchanged`. That is cheap only from the page cache; on
    7 Nov 2026 kernel reclaim during each host update emptied the collector's
    page cache (about 3.9 GB stolen in 20 minutes, restart or not), and the
    next rounds re-read 2.5-3.5 GB from disk although almost no source had
    changed. On a 200,000-message Claude fixture with a cold page cache, a due
    unchanged source cost 50.8 MB of disk reads before and 0.1 MB after.
  - Native batches are segmented (`native-segments.ts`, vendor README). A
    collector export passes `TOKSCALE_AIS_SEGMENT_DIR`
    (`usage/native/<partitionId>/segments/`), so the staged export is a small
    manifest and the messages are content-addressed segments. Measured live
    before this change, the swap-pool batch (about 478 MB) was rewritten and
    read back on every changed cycle: nearly all of the collector's writes,
    about 0.66 MB/s in ~550 MB bursts. On a 119 MB fixture with three growing
    transcripts a changed cycle now writes and reads about 14 MB
    (3 of 42 segments plus a 0.4 MB manifest). The rules:
    - Promotion reads the manifest and only segments it has not verified: a
      segment recorded for the previous batch is trusted while its file keeps
      the size, mtime, ctime and inode recorded then (ctime cannot be set
      back, so damage with a restored mtime is still caught); any other is
      read and must match its size, SHA-256, message count and parse as
      message objects. Segment files are 0600 in a 0700 directory.
    - The exporter may skip writing only segments AIS lists as reusable, and
      AIS lists them only when the committed manifest and every one of its
      segments are intact. One damaged or missing segment means no list and
      no `unchanged` digest, so the next export rewrites every segment (a
      full rebuild); a manifest naming a damaged segment fails promotion and
      the prior batch stays.
    - Daily figures come from the manifest's `hourly` (Tokscale's own
      rollup), not from the messages.
    - Crash safety: segments are published before their manifest and are
      only removed by the collector's collection pass, so a cycle that dies
      leaves the committed manifest and all its segments valid.
    - Collection keeps every segment named by a retained batch (listed, the
      two latest generations, anything inside the 10-minute reader grace) and
      any unnamed segment younger than 2 hours, the staging lifetime, since an
      export in flight names its new segments only in a staged manifest; if a
      retained manifest cannot be read, nothing is removed. Exporter
      temporaries older than 2 hours go too.
    - Migration: a single-file batch stays valid and is kept while its
      messages are unchanged (the digest is the same in both formats). The
      first changed export writes a full segment set, and the single-file
      generation ages out under the usual two-generation rule. Opencode and
      Pi captures (`captureNativeBatch`) still write single-file batches.
    - Still open: the Grok reader re-reads its whole session tree (about
      0.9 GB per round) while a session is active, and a segment damaged in
      place with its size, mtime and ctime unchanged (not possible through
      ordinary writes) would be caught by the TUI reader's checksum, not by
      the collector; and the registry check cannot see identities whose
      config directory lies outside the tool's identities root.
  - Recorded usage is never lost (`retained-sessions.ts`, 5.189). Tokscale
    keeps a deleted transcript's usage only while its cache entry holds
    retained history, and an entry for a whole transcript usually holds none,
    so a removed transcript drops out of the next export. On 12 Nov 2026 the
    copied-in transcripts of one Claude identity went missing from disk, and
    the next export dropped 60 sessions ($3.1k) from the store. The rules:
    - When a promoted export of a single-source partition (Claude, Codex,
      Grok, Kimi; not swap pools, whose rows come from member transcripts)
      lacks every message of a session the committed batch had, the session
      id is not a synthetic `local-recovery:daily:` row, and no transcript
      file of it is under the source's transcript roots (Claude `projects`
      and `transcripts`: `<id>.jsonl`; Codex `sessions` and
      `archived_sessions`: `rollout-*-<id>.jsonl[.zst]`; Grok and Kimi
      `sessions`: a file named by the id or inside `<id>/`), AIS stores the
      session's messages as a segment of their own and lists it after the
      export's segments. A leftover `<id>/` folder without the transcript
      file does not count. A directory the check cannot read is skipped
      (logged once): the export cannot read it either, so the session counts
      as gone and promotion never waits on it.
    - Left out of a retained session: messages the new export holds under
      another session (same dedup key), also for sessions already retained
      whenever the export changes; and messages on a day either export has a
      recovery balance row for (Tokscale's daily floors in
      `recovered-usage-v1.json`): that row grows when the day loses a
      session, so retaining the session would count it twice.
    - Segments are checked by size and SHA-256 when read, never by the
      stat stamps, so a chmod or chown on the cache does not stop retention.
      Only segments that differ between the two exports and the retained
      ones are read; the shared ones only when a session would be added.
    - The manifest AIS writes then carries `retainedSessions` (per session:
      segment, report entries, hourly part, bucket timezone),
      `exportSegmentCount`, `exportMessagesSha256` and `exportHourly`;
      `hourly` and `messageCount` include the retained sessions and
      `messagesSha256` names the combination. The snapshot keeps Tokscale's
      digest, so an `unchanged` answer still works, and that answer keeps the
      batch with its retained sessions.
    - The partition's report rows get the retained entries (same provider
      row, same client and model entry, totals and message counts; a new row
      when the export has none), then the daily figures from the combined
      `hourly`, also on `unchanged` cycles and when the export is empty. The
      TUI reader and `projects.json` read the retained segments like any
      other.
    - Every later manifest carries the retained sessions, so collection never
      removes their segments. A session the export holds again replaces its
      retained copy; a missing or damaged retained segment is logged and
      dropped. Any other read error while retaining, and a committed
      manifest that cannot be read or parsed, fails the promotion
      (`retention`): the partition keeps its last batch and rows, shows the
      error, and the next cycle tries again.
    - `ais usage import-batch <manifest.json> [--dry-run] [--json]` absorbs
      an older batch copy (the manifest beside its `segments/`) under the
      snapshot lock: the sessions the current batch lacks and that have no
      transcript on disk become retained sessions. Running it again adds
      nothing.
    - Not covered: a transcript moved to another identity's directory is
      counted in both partitions while the old one retains it.
  - Totals stay those of a cold scan: every shortcut is either exact (an
    unchanged file, an append of whole lines, byte-identical messages) or
    falls back to the full read.

- **`ais usage breakdown` answers WHAT consumed the tokens, per tool call
  (2026-09-10).** tokscale aggregates per model; breakdown.ts
  (`src/cli/usage/breakdown.ts`) re-reads the same local logs one level
  deeper: built-in tool calls, MCP servers rolled up to `mcp:<server>` with
  per-tool detail, edit/write tools grouped as kind "edit", and a
  "conversation" row. Only claude and codex have readers (their logs carry
  both per-turn token usage and tool-call names); every other tool answers
  an explicit `unavailable` reason (grok's history names calls but has zero
  usage fields; kimi/Crush/pi/opencode store message or session totals
  without per-call attribution) — never fabricated rows. **The attribution
  rule is one convention and must stay consistent:** prompt-side tokens
  (input + cache read + cache write) price the turn's context, so they
  always land on the conversation row; output tokens split EVENLY across
  the turn's tool calls (claude: the message's `tool_use` blocks; codex:
  the response items buffered per `turn_context`), and a turn with no calls
  keeps its output on conversation. The logs simply do not record per-call
  usage, so this is a heuristic and every surface labels it an estimate:
  costs use CHAT_MODEL_PRICES (models.dev list rates,
  identities/model-pricing.ts) under the same estimate-only convention as
  the report's EST. COST, unpriced models are listed in `notes`, and
  nothing is ever presented as real billed spend. Scans stream line by line
  with the spend-guard's file pruning (listRecentFiles), run in the
  isolated scan worker (the `/api/usage/breakdown` route was removed on 3 Dec 2026; the CLI and the host collector keep this engine; 240s child ceiling; a 12GB codex store needs minutes), and the CLI is
  `ais usage breakdown [identity] [--tool=] [--days=30] [--json]`.
  **Daily rollup and series API (2026-12-02).** The per-query path
  above stays for `ais usage breakdown` (the `GET /api/usage/breakdown` route is gone). It
  is NOT served from the rollup, on purpose: its answer has per-project rows,
  `lastUsedAt` and `filesRead`, and its window cuts at an exact instant, none
  of which a day-keyed sum can reproduce byte for byte. Its request queue,
  cold keys and 15 minute key TTL stay until the CLI and the page read the
  series (follow-up). The new path: `breakdown.ts` exports the attribution walk
  (`attributeClaudeEvents`, `attributeCodexEvents` over an `AttributionSink`),
  so the query accumulator and the daily accumulator share ONE rule.
  **Files.** `breakdown-daily.ts` keeps, per target, under
  `<cache>/usage/breakdown-daily/`: 256 SHARDS `<key>.d/<xx>.json` (the day cells
  of the source files whose key starts with `xx`, one fingerprint each; collector
  only), a pre-summed subtotal `<key>.d/<xx>.sub.json` per shard,
  `<key>.manifest.json` (fingerprint and session id of every current and retained
  source, zone, flags; an unchanged tick reads only this and stats the sources) and
  `<key>.json` (the served columnar sum, which records the revision of each subtotal
  it holds). A subtotal also records the hash of the shard text it was summed from.
  A change re-reads and re-parses ONLY changed and new files (events from the
  projection cache when its fingerprint matches, `projectSourceFile`) and rewrites
  ONLY the shards that hold them: the served rollup is updated by subtracting the
  old subtotal of those shards and adding the new one. Write order: shard,
  subtotal, rollup, manifest. The manifest goes last, so a run that stopped early (a
  crash, ENOSPC) leaves it behind the files and the next run visits the same shards
  again. A shard written without its subtotal shows as a hash mismatch on that visit
  and is summed again. A shard with files and NO readable subtotal (a first write that
  failed, or a deleted or damaged file) counts as a mismatch too. Each tick lists the
  shard folder once (no file reads): a shard file with no subtotal file makes the tick
  visit that shard. A rebuild from all subtotals reads each shard once and sums again
  any shard whose subtotal is missing, damaged or of other text. A damaged subtotal of a
  shard that no tick visits stays unseen until the next rebuild; the served rollup stays
  correct meanwhile. A subtotal revision that the rollup does not hold makes the
  next run rebuild the rollup from all subtotals. So a failed write leaves a late
  rollup, never a wrong one. Measured in a REAL child process (`scripts/bench-breakdown-rollup-child.ts`):
  one big identity, 10,000 files, a one-file update writes 5 files and 1.7 MiB (2.0
  MiB when every file spans the year) at peak RSS 79-90 MiB; the old single parts
  file peaked at 1.2 GiB. **Recorded usage is never lost** (the same idea as
  `retained-sessions.ts`): a source file that no longer exists KEEPS its cells and
  is never re-read, because Claude deletes old transcripts (`cleanupPeriodDays`) and
  Breakdown defaults to all time. A replaced source (same path, new content)
  updates its cells; a moved file replaces its retained entry. A retained entry keeps
  the session id (the file's base name). When that id is a CURRENT file in any
  target (a session moved from an identity folder to a pool folder, or a copy that
  `ais sync dedupe` archived), the retained entry is dropped, so a session is never
  counted twice. The collector lists every target's files once per tick to know
  the ids. A moving file
  (changed during both reads) never fails the target: its second read is used
  uncached and it counts as "behind"; an unreadable file keeps its last cells. Both
  show as `stale` through `status.json`. **Targets** are every claude and codex
  identity AND every swap pool folder (pooled sessions land in the pool folder and
  are counted on the pool, never split per member), retired identities included at
  the lowest priority (checked at most hourly; a request marker does not move a
  retired target up; reading local files is not a live probe). Cost is priced per
  (day, kind, name, model) cell at rollup time, an ESTIMATE like everything else
  here. DAY KEYS follow the usage snapshot zone rule (`usageDayZone()`: Tokscale's
  pinned `bucketTimezone`, else local); a zone change re-cuts every current file
  from the projection cache (retained cells keep the old zone's day keys).
  **Where it runs.** The collector tick starts ONE `breakdownRollups` child through
  `runScanIsolated(..., { background: true })`: its own slot OUTSIDE the shared
  `ConcurrencyLimiter` (so with the default concurrency of 1 it never holds the
  slot of limits, usage or sessions jobs), started under `nice -n 19` and
  `ionice -c3 -t` where those binaries exist (never an error when missing; `-t`
  keeps going when a container refuses the I/O class), one child
  at a time per process, never in the server event loop. The child has a time budget
  (`AIS_BREAKDOWN_ROLLUP_BUDGET_MS`, default 45 s), a hard deadline (budget plus 3
  minutes) and a memory ceiling (`AIS_BREAKDOWN_ROLLUP_RSS_MB`, default 1024: above
  it the child stops cleanly between files and the next tick resumes in a fresh
  process). It works one target at a time, under a per-target lock file
  (`<key>.lock`, O_EXCL, holds the owner's pid, host, boot id and pid-namespace
  inode; replaced when the owner pid is gone AND the owner runs in this same host,
  boot and namespace, or when it was not touched for 15 minutes; a lock from
  another host or namespace counts as live until that timeout; a takeover that
  claims a lock another collector just replaced puts it back and fails; the owner
  is never signalled; a busy target is skipped). Order: active targets named by source-dirty
  markers, targets with no rollup, least recently checked (`progress.json`), then
  retired. Before a target does work (after taking its lock) the child writes an
  attempt mark, a file `<key>.attempt` next to the lock, so a second collector never
  mistakes a live target for a dead one. A child that was killed leaves the mark
  with no live lock, and the next run gives that target a strike and holds it back
  (5 minutes, then 4 times longer per strike, 6 hours at most) while the others run.
  A partial run is progress and clears the strike. A SIGTERM (a planned restart)
  clears the mark and the lock first, so it gives no strike and no `failedSince`. A request marker (`<root>/requests/`, written by source-dirty events
  and by series reads) is deleted only when its target finished.
  Ledger source (2026-12-02): when the console has a gateway, the series is built from the gateway's daily tool rollup instead
  (`src/server/breakdown-ledger.ts`; rollup in `src/gateway/tools-rollup*.ts`, see `gateway.md`). The attribution rule is applied as far as
  the ledger allows: prompt tokens (input, cache read, cache write) stay on `conversation`; the output of a request with tool calls splits
  evenly over its distinct `tool_names`; a request with no call is `conversation`. The ledger stores distinct names per request, not one
  entry per call, so per-name call counts are a LOWER BOUND and only the `tool_calls` total is exact. Cost is the group's ledger cost less the
  list-rate cost of the moved output (never below 0). Every figure is an ESTIMATE and says so in `label` and `attribution`.
  `breakdown-series.ts` is the reader behind `GET /api/usage/breakdown/series`:
  rollup files only, never a scan. It reads and parses rollups synchronously in the
  server process: measured, a 10,000 file identity answers in 21 ms and 20
  identities (28,000 rows) in about 530 ms with cold files and 380 ms with the
  rollups in memory. Parsed rollups sit in a byte-bounded LRU
  (`AIS_BREAKDOWN_ROLLUP_CACHE_MB`, default 64; a parsed rollup counts 2 heap bytes
  per JSON byte, measured 1.16). Built answers are kept by ETag INSIDE the same
  bound (estimated size; an answer that does not fit is not kept), so a repeat of a
  query never reads or parses a rollup again. A pass that needs more parsed rollups
  than the bound holds reads them without caching, so it cannot evict what it just
  stored. Temporary files this code names (rollup, manifest, shard,
  subtotal, status, progress) older than an hour are removed on each tick, in the
  rollup folder and its shard folders only. For Codex at the window edge the rollup
  gives output to the tool where the old query gives it to the conversation (see
  `docs/API.md`). Junk model ids fold under `(no model reported)`
  (`src/shared/model-id.ts`) in the rollup as everywhere. Benchmarks (not part of
  `bun test`): `bun run scripts/bench-breakdown-rollup.ts --dir=<scratch>` (500
  files, 20 identities, in process, with the old path for comparison) and
  `bun run scripts/bench-breakdown-rollup-child.ts --dir=<scratch>` (one big
  identity, real child processes, peak RSS and bytes written).
  **Per-project rows (`projects`) follow a second, simpler rule:** each
  usage event's full tokens go to the project of its session cwd (claude:
  top-level `cwd` on the usage line; codex: `session_meta`/`turn_context`
  payload cwd, projected as `["p", cwd]` events), resolved by pure file
  reads (no git subprocess) and memoised per collection run. The
  projection cache and snapshot schema versions were bumped to 2 for this.

- **Gateway-backed usage rows leave out non-usage (row 24.471, 30 Nov 2026).**
  Cause of the wrong rows on the live console: `GET /api/usage` has no `days`
  parameter, so it always showed all-time imported host history plus 90 days of
  ledger. That history held `ali` rows (client `host`, from before the tool left
  in v0.5.145). The ledger also held rows with no model and no tokens (refusals,
  probes, model lists, account calls), and `Gateway (no account)` turned them
  into `(unknown)` entries with request counts and zero tokens. Rules now, in
  `src/server/gateway-usage.ts`: (1) a provider in `REMOVED_USAGE_PROVIDERS`
  (`src/cli/usage/providers.ts`) builds no row from the ledger or the history.
  The stored rows stay in the gateway store, so a later decision can show them
  again as retired history. (2) A ledger or per-day row with no tokens and no
  cost builds nothing when it has no model or belongs to the no-account
  identity. The test runs on the sum of a provider, identity and model bucket
  over all apps and days, so a ledger row and its per-day rows fall together.
  Only the retired `ali` name is hidden; `alibaba` through a live tool stays. A named model with no tokens and no cost builds nothing either (every request for a model id that does not exist fails, so it has requests only). It is not a used model on Pricing and has no usage row, legend entry or model row on Usage. Its tokens are none, so no total changes. (3) A group
  with no entries makes no row. Request counts of refusals belong on the agents
  and sessions views (board row 463), never in the usage table.

## Placeholder model ids

`src/shared/model-id.ts` holds the one check, `isReportableModel`. Placeholder ids are empty, `unknown`, `<synthetic>` (Claude Code's locally made messages) and any id wholly in angle brackets. A row with such an id and real tokens or cost is folded under `(no model reported)`, so every total stays equal. The web model filters leave that label out. A placeholder row with no tokens and no cost is dropped. The check applies in `reportEntriesFromMessages`, `parseEntries`, `providerReportsFromTokscale`, the gateway merge, the breakdown tallies, the pricing model lists and the Claude session indexer.

- **Usage day cube, `GET /api/usage/series` (2 Dec 2026, `src/server/usage-series.ts`).** The Usage page filters on the
  client, so it needs one data shape with day x provider x identity x pool x app x consumer x model x source. Read this
  before changing it.
  - **Real grain of each source.** Gateway ledger: day x provider x identity x model (admin `/usage/models/daily`), and
    x app with `by=app` (the console asks for it; an older admin ignores it and the cube then has `app` null, flagged by
    `gatewayAppGrain: false`). Host transcripts and imported host history: day x provider x identity only
    (`dailyTotals`). The host has per-model TOTALS but no per-day model split, so each host row (dated or undated) is shared across the report models in proportion to their host totals
    (`splitHostRows`, 5 Dec 2026; before it the host rows kept `model` null and the Models tab showed 46 percent of tokens as
    "(no model reported)"). The identity and provider totals stay exact; the day split of a model is an estimate. The old
    splice (`spliceHostWithGateway`) scales pre-coverage model entries by a day ratio. The cube first refused to do that
    (a filter must be exact), but the owner requires a model on every row (5 Dec 2026), so the cube now splits host rows
    in proportion to the model weights, limited to the span of each model, with parts below one token dropped. Exact:
    the total of an identity and a provider, and every gateway row. Estimate: the day split of a host model; the total of
    a model is exact only when the host day totals equal the sum of the model totals.
    Method (`splitHostRows`): one pass over the host rows per field, in whole units (cost in millionths of a dollar).
    Each model target is its weight scaled to the sum of the rows. Each row is shared by the pace a model still needs,
    inside the bounds that keep an exact split reachable, and rounded by largest remainder, so a small model gets its
    units later and every model with a target of one unit or more appears. The shares of a row always add up to its
    value, so day, identity and provider totals are exact even when no exact model split exists (no usage is invented).
    A repair step then moves units along rows from models over their target to models under it, inside the spans. The
    leftover units are given in one step, so the run time does not grow with the token size. The cube of
    `GET /api/usage/series` is cached by a digest of its inputs (`loadUsageSeriesCube`), so an unchanged refresh costs nothing. Models count only inside their span. If the
    rows pass `MAX_SERIES_ROWS`, the fold to week grain starts at the oldest week start that makes the count fit (never
    newer than 180 days back), so day grain stays as long as the cap allows, and totals and models stay exact.
  - **No double count.** The cube is built from the merged `/api/usage` payload (`mergeGatewayUsageWithHistory` or the host
    scan) and the same gateway view behind it. The merge already cuts each provider and identity at its first gateway day.
    The cube follows that cut: a day with gateway rows takes them from the gateway, any other day is a host row. So the
    sum of the cube equals `dailyTotals` of `/api/usage` per provider and identity, tested in `test/server/usage-series.test.ts`.
    Reuse this rule. Do not read the host or the ledger a second time for the cube.
  - **Estimates and real spend.** Rows carry `costKind`. The cube holds estimates only. Real spend (`realCost`, Bedrock)
    never enters it, and a client never adds the two kinds.
  - **Models.** Ids pass through `src/shared/model-id.ts` (`reportableModelOrLabel`). Junk ids fold under the fixed label
    and `noModelLabel` names it in the response. A model filter leaves it out (`modelOptions`).
  - **Cache and size.** Topic `usage-series` in `ConsoleEvents` (60 s), strong ETag from the data (not `generatedAt`),
    gzip on request. Above 200,000 rows for all time, days older than 180 days go out at week grain, and `segments` says so.
  - **Client helper.** `apps/web/src/lib/usage-cube.ts` decodes the columns and filters, buckets and totals them. It
    imports no React, so the root typecheck and `test/web/usage-cube.test.ts` run without the web dependencies.
