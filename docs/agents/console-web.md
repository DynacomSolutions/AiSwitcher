# Console (ais web) and WebUI logins

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 1278-1342). Read before touching this area._

- **The console (`ais web` + `ais tui`) is a thin HTTP surface over the
  existing engines, not a second brain.** Every data endpoint delegates to
  the same functions the CLI uses (store/actions for registry mutations, the
  limits FETCHERS, usage/run.ts's provider-first aggregation, resume's
  READERS, zai-auth for key writes), so a behaviour fixed once is
  fixed for CLI, web, and TUI together. The two frontends (apps/web: Vite +
  React + shadcn/ui + TanStack Query; apps/tui: Rust ratatui) use the same JSON API.
  The WebUI uses one authenticated stream for limits, usage and reset settings.
  The stream observer and JSON routes share cached reads across clients.
  Other WebUI queries and the TUI poll at the intervals in docs/API.md.
  Security model, decided up front because this server can write real
  identity state: binds loopback only; Host header must be loopback-shaped
  (DNS-rebinding guard); requests authenticate via the per-boot bearer token
  in ~/.ais/web/server.json OR by being loopback peers running as the server's own uid (Linux, via /proc/net/tcp{,6}; unknown fails closed); every mutating method
  additionally requires `X-AIS-Console: 1`, a custom header cross-site pages
  cannot attach without a CORS preflight this server never answers (this is
  the CSRF story); secrets are WRITE-ONLY through the API (keys/cookies can
  be set, never read back); file editing is confined to whitelisted roots
  with dual lexical+realpath containment checks and pre-edit backups. The
   server code follows the repo's test-injection convention (`configs =
   Object.values(TOOL_CONFIGS)` parameters everywhere) so tests exercise the
   real mutation paths against synthetic temp-dir registries and can never
   touch a live home. Two gotchas are load-bearing: cli/args.ts's parseArgs
   reads ONLY `--flag=value` (a space-separated value silently degrades into a
   boolean flag plus stray positional — bit once already during the daemon
   spawn work), and identities/match.ts's expandPath resolves bare relative
   paths against process.cwd(), which is registry-storage semantics and
   therefore deliberately NOT used for user-supplied paths inside the files
   API (there, relative means "relative to the selected root").

- **WebUI logins run the real CLIs' own flows with piped stdio (or a
  script PTY), surfaced to a remote browser — never a second auth
  implementation.** The console's Identities page can start a per-identity login
  for claude/codex/grok/kimi (`POST /api/auth/login` -> LoginFlowManager,
  src/server/login-flows.ts). The design constraints, all verified live on
  this machine (2026-09-10): the user's browser is on a DIFFERENT device
  (SSH-hosted daemon), so the daemon surfaces the flow's auth URL/device
  code through the API instead of opening anything locally.
  A reload must not strand a running flow: the 409 of a second start carries `flowId`, and the Identities card shows "Resume sign-in" for any flow with no `endedAt` (`apps/web/src/lib/login-resume.ts`). The one-flow-per-identity rule stays.
  claude's `auth login` renders an Ink UI that prints NOTHING under plain
  pipes, so the daemon allocates a pseudo-terminal with util-linux `script`
  (`-qfec`); claude's redirect URI is a remote page that displays a code, so
  completion works from any device and the pasted code (or full redirect
  URL) is injected on the CLI's own stdin prompt ("Paste code here if
  prompted") — injection verified live down to the real token exchange
  (an invalid code visibly reached it). codex/grok/kimi ship device-code
  flows that work under plain pipes and poll to completion themselves
  (`--device-auth`, `--device-auth`, bare `login`), so no injection is
  needed; device codes are surfaced to the UI (they are display values, not
  secrets). pi has no login subcommand and opencode's clack prompts proved
  non-injectable under a script PTY (verified live: keystrokes reached the
  pty but the prompt never submitted), so both fall back to the legacy
  terminal handoff, and zai remains a key write by design.
  Load-bearing details: the flows spawn `resolveRealBinary()`'s REAL binary,
  never the shim (spawning the shim from a daemon with a nonstandard HOME
  recursed shim-into-shim, observed live, because the managed-bin dir moves
  with HOME); session-marker env vars are stripped for the same reason
  exec.ts strips them; credential completion is detected by path+mtime+size
  fingerprints (never contents) shared with the status probes via
  credentialPathsForTool(); error text is redacted (token-shaped runs) and
  output tails never contain the pasted code; flows time out after 15
  minutes. GET /api/auth additionally reports per-identity expiry
  timestamps read from the stored credentials (claude `.credentials.json`,
  codex JWTs, kimi/pi/opencode expiry fields) plus the scheduler refresh
  state, so the identity list can show logged in / expiring / expired /
  not logged in / unknown per tool.
- The console's refresh scheduler (`src/server/auth-refresh.ts`) never refreshes a claude, codex, grok or kimi login that
  the gateway's PostgreSQL credential store owns (a `login` row in `gateway_home_files`), manual runs included: the gateway
  renews it and a second refresher would fork the rotating refresh token. Set `AIS_GATEWAY_STORE_DATABASE_URL` on the
  console wherever the gateway runs on that store. When the store cannot be read the scheduler stands down for all four
  tools (fail closed) and retries the check after 15 s. Without the variable nothing changes.
- The WebUI is an installable PWA (`apps/web/public`: `manifest.webmanifest`, icons, `sw.js`). The service worker is
  deliberately network-only: it never uses the Cache API and answers nothing but a failed page navigation (with an
  inline offline page), so the console stays a live view and no API response or token lands in browser storage. The
  static server marks only Vite's hashed `/assets/` as immutable; every other file (index.html, sw.js, the manifest,
  icons) is `no-cache` so installs pick up new releases. Static files sit outside the `/api` guard, so the browser can
  fetch the manifest and worker without the token.
- Gateway page (`pages/gateway.tsx`, pure logic in `features/gateway/model.ts`, no react import): level 1 is one row per app (consumer) from `consumers[]`, level 2 is the key list of the open app, at route `/gateway-apps/<app>` (history push). Filters `provider`, `state` (empty means active), `q` and `sort` are URL state (history replace). A key the `consumers` array does not list still shows under its own `consumer`. The key edit form has an "App" field (placeholder is the current app); it can be replaced, never cleared. A pin key links to `/identities/<provider>/<identity>`; a pool key links to `/identities/pools/<provider>/<pool>` when the API names its pool (`pool` in `GatewayAppDto`, set only when the provider has exactly one live pool), else to `/identities?provider=<provider>`. "App" is the consumer, "Key" is the API `name`.
- Reset log: `GET /api/logs/resets` (`src/server/gateway-reset-log.ts`) is a read-only proxy of the gateway `GET /reset-log`. It checks the query with `parseResetLogQuery`, passes only known keys and answers an empty page when no gateway admin is set. The console sends `X-AIS-Actor: console` on reset calls so the gateway row names the console. Contract in `docs/API.md`; design in `docs/agents/gateway.md`.
- Reset-expiry push (`src/server/reset-expiry-push.ts`, `src/server/web-push.ts`): the worker also handles `push` and
  `notificationclick` (still no Cache API). Web Push is implemented with `node:crypto` only (RFC 8291 aes128gcm, RFC 8292
  VAPID; a test pins the RFC 8291 Appendix A vector), no web-push dependency. The daemon checks hourly through the shared
  limits scan, only while a subscription exists, and records each grant's sent stage (7d, 3d, 24h) only after a device
  accepted it, so a push service outage retries. Pool rows are skipped. Contract in `docs/API.md` (Push notifications).
  Gateway mode (owner rule, 2 Dec 2026): when `AIS_GATEWAY_ADMIN_URL`, `AIS_GATEWAY_ADMIN_TOKEN` and `AIS_GATEWAY_STORE_KEY` are in
  the environment, VAPID keys, subscriptions and the sent-stage and pool-episode state live in the PostgreSQL store (`src/server/push-state.ts`,
  rows `console/push/*`, kind `derived` so host mirrors never pull them, compare-and-swap retried on 409) and nothing is written to
  disk. Plain local `ais web` keeps the JSON files. An explicit `pushDir` or `statePath` always means file mode.
- Pool threshold alerts (owner rule, 30 Nov 2026; `ResetExpiryNotifier.tickPools`, `apps/web/src/lib/pool-reset-view.ts`): a pool
  at 90% or more is alerted ONLY when the gateway review says `available`. For any other answer (`unsupported`, `no_credit`,
  `unavailable`, missing review or a review that throws) nothing is sent and no episode is saved, so a reset that appears later in
  the same stay above 90% still gets one alert. A "below" or "verified" follow-up exists only for an alerted episode. Trigger: a zai
  pool at 92% pushed an alert whose `?reset=1` link opened "This provider has no supported pool reset credit." The review is asked
  for every provider, not only codex: the gateway decides. The pool detail (`/identities/pools/<provider>/<pool>`) shows the `Review reset` button and opens the dialog only
  for `available`; `?reset=1` without a reset is removed with history replace and the card says nothing (3 Dec 2026: the old line "No reset is available for this
  pool." also showed for `below_threshold`, a pool with credits that is under its limit, so it read as zero credits; only `unavailable` is told, as a failed check). Loading and error never claim that no reset exists; an error shows `Try again`.
  New episodes carry `alerted: 1`; `loadPoolEpisodes` drops older ones (old code saved every crossing, so a zai pool would get a
  "Pool usage update"). A "not available" review is held 30 minutes per pool in memory (`POOL_REVIEW_RECHECK_MS`; the review
  makes live provider calls); `available` is never held and a failed review is retried on the next tick. The pool page
  invalidates the review after a confirmed reset and focuses "Back to Identities" when the review button is gone.
- Running agents (owner fault 30 Nov): the console pod sees only its own `/proc`, but agent sessions run in other pods. So the count of
  running agents is the gateway session ledger (`src/server/gateway-agents.ts`, admin `GET /usage/sessions`): a session with a request
  in the last `AGENT_ACTIVE_WINDOW_MS` (10 min). `/api/processes` (`gateway`) and the widget panel `agents` use that one source; the
  console reads no process table: the table "Processes on the console node (not counted)", the local `/proc` scan behind it and its
  attribution code (`agent-identity.ts`, `agent-session.ts`) were removed on 5 Dec 2026 (owner decision). The console pod ran with `hostPID` on
  hq0, so the table showed the agent pods of one node, all already counted through the gateway, and it confused the owner. `/api/processes`
  now answers `{ gateway }` only. `processes.ts` stays because the spend guard needs it. An unreadable ledger gives an error (`total: null`), never 0.
  Meta requests (model lists, usage and limit reads, token reads) never make a session or a group here (owner rule, 5 Dec 2026): the gateway writes
  no ledger row for them and `usageBySession` skips old `side` and `account` rows (`docs/agents/gateway.md`, "Inference and meta requests").
  Cause of the 30 Nov miss (19 shown, all `agents-claude`): the session ledger holds only requests with a session id, and the gateway
  reads an id only from Claude Code, Codex and OpenCode requests (`src/gateway/session-key.ts`). Codex, grok, kimi and zai apps showed
  requests but no session row, so the gateway read no id from them (the tool sends none, or a proxy drops it). The count now also reads the request ledger (admin `GET /usage/models`)
  in the same window. Requests of one (app, provider, account) that no listed session explains count as ONE agent with no session
  id (`noSessionId`, a floor: the gateway cannot split several agents of one app and account). A failed read of either ledger is an
  error, never a smaller count. The sessions page lists sessions with an id only.
  Only MODEL requests count (owner rule: a probe is no agent; fault 30 Nov, 38 of 60 groups were apps of a monitoring agent that sent one
  request every 10 minutes). The gateway tags every ledger row with `route_kind` (`model`, `account` or `side`), and the count reads
  `/usage/models?by=route_kind`. `isModelRequestRow` in `src/server/gateway-agents.ts` counts `model` rows even when a refusal has no model
  or tokens (such as an early `daily_cap` hit), skips `account` and `side` rows, and falls back to the model/token rule on legacy rows with
  `route_kind` null.
  The admin API has no in-flight count, so none is shown. Contract in `docs/API.md` (Live processes).
  Running pods (1 Dec 2026, trigger: Headlamp showed 9 agents while 13 to 14 agent-run pods ran): the ledgers list only agents with a
  request in the window, but a waiting agent still runs. When the console runs in the cluster and `AIS_AGENT_PODS_GROUP` names the
  label group of the agent runtime (config, never a literal host name in the repo), `src/server/agent-pods.ts` lists the pods of
  namespace `agents` (`app.kubernetes.io/name=agent`, `managed-by=agent-runtime`, provider not `exec`, `status.phase=Running`) as
  METADATA only (`PartialObjectMetadataList`: no spec, env or status), and `mergeAgentPods` makes each pod one agent. The match with
  the ledger is by COUNT per gateway APP, never by name and never by provider (a zcode or pi pod has another provider label than the
  ledger rows of its app). Extra pods are idle rows (`identitySource` `pod-idle`, pool by the rule of `agentRoute`, provider of the
  app; `activeIdentity` always null, a pool agent's pod identity in `sessionIdentity`); they add no identity or last-seen to their
  group. Ledger agents with no pod (host agents) stay. A failed pod read (no RBAC, no group, a cut pod list) and a cut session list
  never fail the count; they add a note to `gateway.notes` and to the panel summary. A console outside a cluster adds no note.
  The console service account needs `list` on `pods` in namespace `agents` (a Role in the `.cluster` agent-runtime chart).
  The same summary note appears when the gateway app list cannot be read (every pool unknown).
  Pool name (owner decision, 1 Dec 2026: "pools are grouped by their name; agents-pool for codex is the same as agents-pool for claude"):
  the `pool` of a row is the name of the AIS pool, never the gateway APP name (`agents-claude`, `agents-codex`, `agents-gemini`). The app
  stays in `app`. Why not from `/apps`: the app target is `{kind:"pool"}` with no pool name, because a pool app follows the live pool of
  its provider (`appPoolMemberNames`). So `createGatewayAgentsSource` takes `poolNames` (provider to its live pools, `poolsByProvider` over
  `loadPoolsByProvider` in `src/server/pools-usage.ts`) and `withAppPoolNames` adds the name of each pool app by the provider of its app. The provider can have several live pools (an allowed member that is in the registry and not retired). A row then takes the one pool that holds the account that served it
  (`agentRoute`); the names joined with `, ` are the fallback for an idle pod row or an account in none or several of them. A pool app
  with no known name keeps `route: "pool"` and `pool: null` and adds the note `pool name unknown for <app>`; an
  unreadable registry adds a note; neither fails the count. The old rule `pinned ? null : app.name` stays only in the reset log
  (`src/gateway/account.ts`), where the row names the app on purpose. Padding rows for a cut session list stop at 200.
- Usage day cube (2 Dec 2026): `GET /api/usage/series` gives rows by day, provider, identity, pool, app, consumer, model and source, so the page can filter on the client (gateway rows exactly; the per-day model split of host rows is an estimate) (the old model filter kept a whole series when any entry had the model). It shares the `/api/usage` sources and refresh path through the SSE topic `usage-series`, with an `ETag`, `If-None-Match` and gzip. A page uses `apps/web/src/lib/usage-cube.ts` (pure, no React) to decode, filter, bucket and total. It leaves `noModelLabel` out of model filters and never adds `costKind` estimate to real. Contract: docs/API.md "Usage series"; reasons: usage-tokscale.md.
- Usage page on the day cube (2 Dec 2026, redesign phase 3): `pages/usage.tsx` reads `GET /api/usage/series` through `useUsageSeriesQuery` (SSE topic `usage-series`) and filters and buckets on the client, so a filter change makes no request. Every filter is a multiselect and lives in the URL through `useUrlState(USAGE_SCHEMA)` (`lib/usage-view.ts`): `provider`, `identity`, `pool` (tree tokens, a pool tick is its members), `model`, `app`, `since`, `g`, `metric`, and the chart range `from`, `to`. The tab is a path segment and `PageTabs` keeps the query string on a tab change. The tree tokens use the tool name; `cubeToken` turns them into the cube provider (claude to anthropic, codex to openai). Total card, chart and By model table read the same filtered rows (`buildUsageView`), and the card equals the sum of its four segments (input, cache write, output, cache read). Host rows have app null and take a model from the host report (the day split of that model is an estimate, `splitHostRows`), so an active app filter leaves them out, and a model filter leaves out only host usage whose report names no model. With a model filter on, a note says that included host usage has estimated per-day model values (`hostModelEstimate`) and a fixed-height note says how many tokens (`modelLeftOut`, `appLeftOut`). Junk ids and the no-model label are never filter options. Estimate and real cost never share a column: the chart and card use the estimate only, and real spend stays in the Sources tab. The tab list is static (the Gateway tab always shows; an unconfigured gateway gets an empty state). The Projects and Repos tabs follow one provider and one identity only; with several selected they show all and say so. Their rows come from the gateway database on a cluster console (`source: "gateway-ledger"`, a repository label and never a folder, a "Project data starts on <day>" note, a "(no project reported)" row for old requests; the Repos tab is an org tree, every org expanded by default with GitHub avatar and summed totals, and the old `/usage/orgs` path redirects to `/usage/repos` with its query string) and from the host file on a host install (`source: "file"`); see `docs/API.md` and `docs/agents/gateway.md`.
- `components/charts/TimeSeriesChart.tsx` (generic props: buckets, stacked series, value formatter; the Breakdown page reuses it) with `ChartSkeleton`. The plot scrolls sideways, each bar is at least 14 px (touch) or 8 px (mouse), the y axis is a fixed column outside the scroller, and the chart opens at the newest bucket. Zoom changes the slot width in 1.5x steps: pinch, ctrl and wheel, "+" and "-" buttons. A tap pins the tooltip, a press outside a bar or Escape closes it. X labels thin by width (`thinLabels`) and are never rotated. The visible range goes to `from` and `to` after scrolling settles; the default view (narrowest zoom at the newest bucket) leaves the URL clean. Geometry is pure in `lib/chart-geometry.ts`; tests in `test/web/chart-geometry.test.ts` and `test/web/usage-view.test.ts`.
- Sessions page (owner fault 30 Nov): the console pod's identity folders hold no transcript of agent pods on other nodes (their
  `CLAUDE_CONFIG_DIR` is a hostPath of THEIR node), and agent pods run on six nodes, so a console mount cannot reach them. `GET
  /api/sessions/gateway` (`src/server/gateway-sessions.ts`) lists active and historical sessions from the same gateway ledger.
  The transcript cell says exactly `transcript on node <node>: not served yet` (`unknown node` when the ledger names none). No
  transcript root, no new store, no new transcript reader (a root-mount plan was dropped on 30 Nov). The gateway admin does not
  report a node yet; the console reads an optional `node` string on a session when it does.
- The widgets listener (`AIS_WIDGETS_PORT`, `src/server/widgets.ts`) has no auth on purpose. It serves only `GET` and `HEAD`
  for the widget panel routes. Every panel is a masked read-only summary. No public route points at the port. In the
  cluster, any pod can reach `podIP:port`. The main console port is already reachable the same way. A Host check stops DNS
  rebinding: it accepts only an IP literal, a loopback name or an `AIS_WEB_ALLOWED_HOSTS` vhost, and answers 403 for any
  other Host. Kubernetes RBAC on `services/proxy` guards Headlamp access through the API server. The listener sends no CORS
  headers and is off unless the variable is set. The main-listener routes keep the full console guard. Both listeners share
  one `WidgetService` cache, built in `serve.ts`. A failed build is remembered for up to 60 seconds, and the last good model
  is served while a refresh fails. Panel `link` values are empty unless `AIS_WIDGETS_LINK_BASE` is set. Headlamp cannot resolve
  console-relative paths. Contract: docs/API.md (Widget panels). The `gateway-usage` rows add the optional `group` (the consumer of the key); the label stays the key and the panel version stays 1.

- Models page (`/models`, `/models/<provider>.<identity>`, `/models/pool.<provider>`; `src/gateway/models-check.ts`,
  `src/server/gateway-models.ts`, `apps/web/src/pages/models.tsx`): for every identity and pool it shows the models the
  provider offers for the login (upstream), the models each gateway app lists on `GET /<app>/models` (gateway), and the
  difference. It is read-only and spends nothing: it calls model list endpoints only. The gateway runs it, because only the
  gateway holds the logins and the app registry. The console asks the gateway admin API (`GET /models-check`) and never
  holds a provider login. The gateway side runs `poolModels` (the code of the real route) over the same member reads.
  The check lists only providers in `GATEWAY_PROVIDERS` that are not in `src/shared/removed-providers.ts` (shared with
  Usage). Stored apps of a removed provider (for example `ali`) make no entry; they stay in the apps admin list as history.
  Each (URL, login) pair is read once per run, behind a global gate of 6 reads and a gate of 1 per login, each with an 8 s
  timeout; the gateway keeps the answer for 30 s and shares one run between callers. An error is a row with its stage
  (login found, provider request, models parsed, pool union, app route), status and error class, never an empty list. The
  report holds no token, header or login path: a login shows as a 12 character fingerprint of its access token. One URL
  segment names one identity or pool (`pool.<provider>`; an identity key has no dot, so the forms never meet). Filters
  (`provider`, `diff=1`, `app`) are query keys written with history replace. An app of a style other than the provider's native style (for
  example a Z.AI app in the Anthropic style) is read at its own URL, so a style difference shows as a diff.

- Gateway mode (owner rule, 2 Dec 2026: "we are in gateway mode, we should not be storing anything on the host, all of our data should be in the database"; `src/server/gateway-registry.ts`, `gateway-login.ts`). The console is in gateway mode when it has the gateway admin address, the admin token AND the store key (`AIS_GATEWAY_ADMIN_URL`, `AIS_GATEWAY_ADMIN_TOKEN`, `AIS_GATEWAY_STORE_KEY`, from the environment or the secrets file), or when a test injects a store (`ConsoleAppDeps.gatewayRegistry`; `{ enabled: false }` forces local files). Then PostgreSQL (`HomeStore`) is the only source of truth for identities, pools and credentials, and the console pod writes NOTHING to its disk for them:
  - Registry mutations (`POST /api/identities/:tool`, `PATCH|DELETE /api/identities/:tool/:name`, `retire`, `unretire`, `directories`, `aliases`, `POST /api/gateway/identities/:tool`, `PUT /api/gateway/pools/:tool/:pool/members/:member`) read the tool's `identities.json` row, run the SAME pure actions the CLI uses (`src/cli/identities/actions.ts`), validate the result and write it back with `expectedVersion` (compare-and-swap). A lost race is 409 "try again", a store failure is 502, an edit that changes nothing writes nothing. They never call `saveIdentitiesFile`. A tool with no row yet gets one (`expectedVersion: null`), so the first identity of any tool in a fresh database needs no host. The tools are `GATEWAY_EDITABLE_TOOLS`: every wrapped tool (`GATEWAY_REGISTRY_TOOLS`: `claude codex grok kimi zai pi opencode`), `gemini`, `subq` and `bedrock`. `ali` left (removed provider). Gemini has its own account registry (`.ais/gemini/identities.json`, a `derived` row, #1188) that goes through the same `editGatewayRegistry` path, so create, update, retire, unretire and delete work for it too (`migrateGeminiRegistry` and the Gemini add use that path). SubQ and Bedrock (3 Dec 2026) are the same shape: its account registry is the `derived` row `.ais/subq/identities.json` and `gatewayRetireIdentity` purges its key row.
  - `GET /api/identities` reads the store rows in gateway mode, so a registry the console just wrote is what the next read shows. `configDirExists` is always true there: the folder belongs to another machine.
  - The Gemini list and sign-in read the same account registry row that add and edit use. The list includes accounts before their first sign-in. The console uses saved grants and current block or revocation markers to derive pool membership.
  - Retire in gateway mode marks the registry row AND removes the identity's credentials from the store (`purgeGatewayCredentials`): the store client has no delete, so each `login` row of the account (`<tool>/<identity>`) is overwritten with an empty tombstone of kind `marker` (a zai key and a same-named pi copy are stripped entry by entry, and a `login-revoked.json` marker row records it). `unretire` restores the registry entry only, never a credential (hard rule). The answer lists the rows in `purge.removed`. A retire of an already retired identity runs the purge again, to finish a failed one.
  - SubQ keys: `POST /api/auth/subq-key` (`gatewayWriteSubqKey`) writes `.ais/gateway-members/subq/<identity>/api-key.json` as a `login` row (account `subq/<identity>`, compare-and-swap). It is write-only (the answer is `{ok: true}`), needs gateway mode (409 without it, since a SubQ identity has no home on a disk), and 502 when the store refuses. `GET /api/auth` adds one `subq` row per live identity (`src/server/subq-auth.ts`: `missing` or `ok` with a key fingerprint, `fixable: ["subq-key"]`). Reauthenticate opens the key editor (`ApiKeyDialog`). Retiring the identity tombstones the key row (`kind: "marker"`, `{}`), so no key stays in the database.
  - Credentials: `POST /api/auth/zai-key` writes `crush.json` as a `login` row (account `zai/<identity>`, compare-and-swap) and fails with 502 when the store refuses (a create with `apiKey` names the created identity in the error). `POST /api/auth/kimi-refresh` and `POST /api/auth/refresh` answer 409 in gateway mode: the gateway renews claude, codex, grok and kimi logins from the store, and a console refresh would write a second copy of a rotating refresh token to the pod. Console sign-ins (`LoginFlowManager`) resolve the identity from the store registry; when the real CLI finishes, `gatewayAdoptLogin` pushes each credential file as a row (the replaced-login marker first, the login file last) and removes the scratch copy only after the store took every row. The scratch folder is cleared in a `finally` block, so a store that refuses leaves no credential on the pod: the flow ends with `gateway.outcome` "error" and the owner signs in again. In gateway mode `POST /api/auth/login` never falls back to a terminal login that writes this pod's disk: a tool with no managed flow answers 501. The Google One AI sign-in (`GeminiLoginManager.completeInStore`) writes the grant and its markers straight to the store and never to the member-store folder.
  - Host sync never fights these rows. A registry row the console wrote alone is taken by a host whose file did not move since it was last in step (`home-mirror.ts` `reconcileRegistry`); a stale host file never overwrites it (it merges per identity name, so neither side loses an identity, and for an identity on both sides the STORE entry wins, so a console retire, label, alias, directory or `swapPool.active` edit is never undone; only a strictly newer host `addedAt` re-creation wins), and a row never waits for a host heartbeat. Deletes use tombstones (`deleted`), and a re-add newer than the tombstone wins (`registry-sync.ts`). Do not add a path that pushes a whole host registry over a store row.
  - Known limit: the real CLI of a sign-in writes its folder on the console pod before the push. The folder is scratch and goes after the push, successful or not. A CLI-free sign-in (Google One AI) writes no file at all.

- AWS Bedrock (gateway provider `bedrock`, 3 Dec 2026): a gateway-only provider built like Gemini, DB-first with zero host files. The Add
  identity dialog offers `bedrock` (no pool field). `POST /api/gateway/identities/bedrock` writes the `derived` registry row
  `.ais/bedrock/identities.json`. The Identities page lists it through the read-only gateway-only reader (`GATEWAY_ONLY_READERS`, like SubQ); retire, unretire
  and delete go through the store registry row, and retire or delete tombstone the key row. `GET /api/auth` adds one `apikey` row per account (`missing` or `ok`; the detail names the
  region and a key fingerprint, never the key; fix `bedrock-key`). Reauthenticate opens "Set Bedrock API key" (`BedrockKeyDialog`: key and
  AWS region, the region checked in the browser and again on the server), which calls `POST /api/auth/bedrock-key`. The key is write-only and
  is never put on this pod's disk: without the gateway store the route answers 503. See gateway.md, "bedrock".
- Google One AI (Antigravity) sign-in (`src/server/gemini-login.ts`, `src/identities/gemini-oauth.ts`, `gemini-grant.ts`,
  `src/gateway/gemini-renewal.ts`): the gateway provider "gemini" has no CLI, so the console runs the OAuth code flow
  itself. Thomas chose this route against Google's terms (29 Nov 2026); the console says so beside the button. It reuses the
  login routes: `POST /api/auth/login {tool:"gemini", identity}`, `/api/auth/flows*` and the login dialog of the Identities page (flow
  `toolName` "gemini", `mode` "oauth", failed flows carry `errorCode`). PKCE S256, redirect
  `http://localhost:51121/oauth-callback` by default, or `http://<loopback-host>:<port>/auth/callback` when the WebUI sends `redirectToConsole: true` on a loopback Console host (`src/server/oauth-callback.ts`). `GET /auth/callback` sits outside `/api/*`, checks `allowedHost`, matches an active flow by constant-time `state` comparison (Gemini or managed CLI flows), completes the sign-in, strips query parameters, notifies the dialog via `BroadcastChannel`/`postMessage` and redirects to `/auth`. Manual paste remains available as a fallback for remote or fixed-port flows.
  A bad paste (state mismatch, foreign address) is a 400 and leaves the flow open. The first valid paste claims the flow
  before anything is awaited, so a code works once. A flow ends after 15 minutes. The OAuth client id and secret are public
  installed-app values but never live in this public repository: the deployment sets `AIS_GEMINI_OAUTH_CLIENT_ID` and
  `AIS_GEMINI_OAUTH_CLIENT_SECRET`, or writes `~/.ais/config/gemini-oauth.json` (`{clientId, clientSecret}`). Without them
  `start` answers 503. After the code exchange the console calls `loadCodeAssist` (daily host first). A 403 TOS_VIOLATION or
  a 412 is a hard stop: the flow fails with that `errorCode`, nothing is stored and no other host is tried. The grant is
  written to `<member store>/gemini/<identity>/antigravity.json` (0600) and pushed to the credential store (account
  `gemini/<identity>`, kind login, `pushLoginFile`). If the push fails the flow still completes, with `gateway.outcome`
  "error" and a `note`. The old refresh token's fingerprint goes into `login-replaced.json` (same file as claude and codex
  adopt, `recordLoginReplaced`) before the new grant is written, and the marker is pushed to the store before the grant, so a
  sync never puts the old account's token back. A 403 TOS_VIOLATION or 412 at sign-in writes `login-blocked.json` (see
  provider-first.md) and pushes it. `GET /api/auth` appends one `gemini` row per stored login, and per blocked identity with no
  login. A dead login, a login past its expiry and a blocked account read "expired" with a sign-in action and the reason in
  `detail`. The Auth list excludes retired identities and swap pools. A Gemini registry account with no login has a `missing` row, so its card offers the sign-in.
  Gateway mode reads the registry, grants and markers directly from the store. Local mode reads the member-store copy.
  A past-expiry row means: check `AIS_GEMINI_OAUTH_CLIENT_ID` and `AIS_GEMINI_OAUTH_CLIENT_SECRET` (or
  `~/.ais/config/gemini-oauth.json`) on the GATEWAY pods too, not only on the console host: the keep-alive cannot renew without
  them. Logs, DTOs and errors carry the 16 hex digit refresh-token fingerprint only.

- Removed routes (3 Dec 2026, owner decision): `GET /api/usage/breakdown` and `GET /api/sessions` are gone and answer 404 (`test/server/removed-routes.test.ts`). They read host files; `/api/sessions` took about 10 s and returned nothing in a pod. `ais tui` moved its Breakdown tab to `GET /api/usage/breakdown/series` (`from` 30 days back, `group=identity,name`, summed over days in the client) and its Sessions tab to `GET /api/sessions/tree?active=1` (the web default; a `days=30` tree scan takes 120s and answers 500 on the cluster console; 30s poll, 45s ceiling, one request in flight). A `building` or `missing` identity shows that state and no figures. The scan kind `sessions` is gone from `scan-worker.ts`. `ais resume`, `ais usage breakdown`, the breakdown snapshot store and the host collector keep their engines. Do not add the routes back.

- Breakdown series (2026-12-02): `GET /api/usage/breakdown/series` reads the collector's daily rollup files only
  (`src/cli/usage/breakdown-series.ts`, contract in `docs/API.md`, "Usage breakdown series"). A request never scans and never
  parses a transcript. A missing rollup answers `building` and leaves one coalesced marker (`breakdown-rollup-requests.ts`).
  Targets are accounts, pool folders (pooled sessions are counted on the pool) and retired identities. States are
  `ready|stale|building|missing`; `status.json` in the rollup folder carries stale and failed marks. Answers are capped at
  100,000 rows (coarser grain, then `truncated`). The answer has an `ETag` and honours `If-None-Match`. The `usage-breakdown`
  console topic (file stats only, 20 s) fires when a rollup or the status file is rewritten, so the page revalidates the series
  instead of polling. The rollup refresh runs in its own background scan child (own slot outside the shared limiter, nice and ionice), not in this process. The series request itself reads rollup files synchronously in this process (measured in `usage-tokscale.md`: 21 ms for a 10,000 file identity, about 0.5 s for 20 identities cold); repeats are served from a small cache by ETag. Sources that no longer exist keep their contribution, so all time never shrinks. The Breakdown page reads this endpoint (next entry); the old `GET /api/usage/breakdown` stays for the CLI. Tests of
  this route live in `test/server/breakdown-series.test.ts` and must not import a web file. In tests, build dotted
  `<tool>.<name>` tokens with a helper: a literal such as that with a real top-level domain suffix fails the identifier scan.

- Breakdown series from the ledger (2026-12-02): with a gateway admin configured, `GET /api/usage/breakdown/series` is built from the
  gateway's daily tool rollup (`src/server/breakdown-ledger.ts`, loaders `src/server/gateway-tools.ts`), not from rollup files. The
  response has the same keys plus `source: "gateway-ledger"` and `toolDataFrom`; there is no `building` state. `complete` is true only when
  the rollup is rolled through today in its zone; otherwise a note says it is catching up. A failed admin read is a 502; a gateway that has no
  tool route yet is a 503 "gateway not yet updated"; a pool list that cannot load is a 502. The `usage-breakdown` topic reads only the cheap
  revision (`GET /usage/tools/revision`, 60 s). The route builds its ETag from that revision, the query, the console zone and the pool members,
  answers 304 without reading rows, and on a change reads only the requested day range with apps summed (`GET /usage/tools/daily`), keeping
  up to 16 built answers by ETag. A rollup zone that differs from `usageBucketZone()` adds a short note with both zones (no operator instruction on the page; the env var is in `docs/agents/gateway.md`). Without a
  gateway the file path above is unchanged (`source: "transcripts"`). The collector code stays for host installs. Contract: `docs/API.md`;
  tests: `test/server/breakdown-ledger.test.ts`.

- Breakdown page on the daily rollup (2 Dec 2026, redesign phase 4): `pages/breakdown.tsx` reads `GET /api/usage/breakdown/series` through
  `useBreakdownSeriesQuery`: ONE read per server filter set (identity set, pool set, tool, `from`), SWR with `keepPreviousData`, no polling.
  The SSE topic `usage-breakdown` invalidates the key prefix `breakdown-series` (the only topic that matches by prefix, because the key
  carries its filter set). The page asks for `group=name` (the identity and model columns are not needed). Kind, bucketing, metric and the
  top consumers ranking run on the client (`lib/breakdown-view.ts`, pure, tests in `test/web/breakdown-view.test.ts`), so a kind, metric or
  granularity change makes no request. Defaults: period "All time" and nothing selected, which means all accounts, pools and retired
  identities. Filters (`useUrlState(BREAKDOWN_SCHEMA)`, query string, history replace, defaults removed): `tool`, `kind`, `identity`, `pool`
  (tree tokens; a pool tick is its members), `since`, `g`, `metric` (cost, tokens, calls) and the chart range `from`, `to`. The tab is the path
  segment `/breakdown/:tab?` (overview, consumers). The identity tree only offers claude and codex (`breakdownTree`); the period "Last N
  days" becomes the server `from`. Old links `?days=N` and `?identity=<name>` or `<tool>:<name>` are rewritten once to the new keys
  (`mapLegacyBreakdownParams`, history replace; a bare name waits for the tree and is dropped when unknown). The chart is the shared
  `TimeSeriesChart`, stacked by kind (chat, mcp, edit, web, tool). The server grain can be coarser than day (size cap): the page then
  disables the finer granularity buttons. Rows with no date (all time only) count in the cards and table, not in the chart, and a note says so.
  Honest states live in one reserved note slot (`seriesStatus`, `statusText`): `building` (first rollup, with the accounts already known),
  `stale` with `filesBehind`, `failedSince`, `filesRetained`, and the server notes. A first build with no rows shows "Building the first
  rollup", never "No usage" and never a zero. The summary cards keep the "estimate" label and the first card holds the period total with a
  `SegmentBar` share by kind. The page drops, against the old endpoint: the per-project rows (the rollup has none), `lastUsedAt` per
  row, `filesRead` and the 7/30/90 day cap. The old `getBreakdown` web call is gone; the server route stays for the CLI.
  `useUrlState` now reads the latest query string from a ref, not the render copy, so a chart timer or two quick clicks cannot write over a newer query.
  Ledger source (after #1186): the answer carries `source` (`gateway-ledger` or `transcripts`), `toolDataFrom` and `complete`. The note slot (a minimum height that reserves room and grows, never clips or scrolls) always starts with "Source: Gateway ledger" or "Source: Transcripts" (`sourceNotes`). Ledger mode adds "Rollup is catching up. Totals are partial." while `complete` is false, the first day with tool data, and that per-tool call counts are a lower bound. Ledger mode has no `building` state. The server notes that repeat these are not shown twice.
  E2E: `apps/web/test/breakdown.e2e.ts` (also in `test:e2e:web`).

- Every gateway provider on every page (row 25.437): the one runtime list is `GATEWAY_PROVIDERS` (`src/gateway/types.ts`); the
  `GatewayProvider` type derives from it. `GET /api/identities` appends a read-only registry (`readOnly: true`) for each provider
  with no tool config (`GATEWAY_ONLY_READERS` in `src/server/registries.ts`, today gemini, subq and bedrock, read from the member store through
  `loadRegistryFor`). The Identities page shows it without wrapper actions. An excluded login carries `excluded`
  (`retired`, `pool`, `unknown` or `unreadable`, from `classifyGeminiIdentity`) and only a real retirement also sets `retired`, so a
  failed registry read shows as "Unreadable", not "Retired" (`exclusionBadge` in `apps/web/src/lib/exclusion.ts`). The Breakdown
  page skips read-only registries (no breakdown source). A new gateway provider with no wrapper fails to compile until
  it has a reader. Gemini accounts are added in the Console (`POST /api/gateway/identities/gemini`) into a registry that lives in the gateway store only
  (`docs/agents/gateway.md`, "Gemini account registry"). `GATEWAY_IDENTITY_TOOLS` is `claude`, `codex`, `gemini`, `subq` and `bedrock` (a Gemini, SubQ or Bedrock add has no pool field). `DB_SESSION_TOOLS` and `GATEWAY_REFRESH_TOOLS` stay wrapped-tool lists on purpose; each
  carries a comment that says why gemini is not in it. `GATEWAY_PROVIDERS` also feeds `GET /api/models` and the pool limits routes.

## Console image

- The image builds in `.github/workflows/ais-console-image.yml` and publishes to `ghcr.io/dynacomsolutions/ais-console`. Read `release.md` ("AIS console image") first.
- The image holds no secret, credential, private host or private config. Its environment is `HOME`, `AIS_WEB_HOST`, `AIS_WEB_PORT` and `AIS_WEB_DIST` only. The audit gate fails the build on any other variable.
- Automatic gateway apps (owner rule 29 Nov; `src/server/gateway-ensure.ts`, design in `docs/agents/gateway.md`): the console
  creates the pin and pool apps that are missing. It runs after a console sign-in (`onSignedIn` of `LoginFlowManager` and
  `GeminiLoginManager`), after a pool member is added, at start-up, every 10 minutes and on `POST /api/gateway/apps/ensure`.
  `serve.ts` owns one `GatewayAppsEnsurer`; a failure shows as `ensureError` on `GET /api/gateway/apps`.
- Product pool apps (owner order 7 Dec 2026; `src/server/gateway-product-apps.ts`, contract in `docs/API.md`): `POST /api/gateway/apps/product` creates `<product>-<provider>` (for example `ergon-claude`) with the wiring and the limits of `agents-<provider>` and its own token. The gateway admin port (47131) is open to pods by network policy, but a pod has no mount of the admin Secret and so holds no admin token. The console holds it and does the work. The name is built from a checked product and provider, never from the caller. `agents` and `t3` are reserved. Only products in `AIS_CONSOLE_PRODUCT_APPS` (deployment config, comma list) are allowed; unset or empty refuses all (403). The route needs a credential in every mode, never the loopback or vhost shortcut. It accepts the console bearer, or a route-scoped credential: `AIS_CONSOLE_PRODUCT_APPS_TOKEN` (deployment config, at least 32 characters) or the gateway admin token the console already holds (`AIS_GATEWAY_ADMIN_TOKEN`). The admin token is used only when AIS_CONSOLE_PRODUCT_APPS_TOKEN is unset. A value that is set but empty or shorter than 32 characters gives no route credential (only the console bearer works) and a start-up warning. The route-scoped credential is checked in constant time, only for `POST` on this route (the token grants nothing on any other route: those routes keep their own checks, including the loopback and vhost shortcuts that need no bearer in non-HA mode), and still needs `X-AIS-Console: 1`. No token appears in a log or an error body. An app made here has the owner marker `ais-console-product` and the namespace of `agents-<provider>`; only such an app is ever rotated or recovered, any other same-named app answers 409. The token is returned once with `no-store`: never logged, never in a kube Secret, never in `~/.secrets`. A repeat call mints nothing (`existed`); `rotate: true` mints one new token for that product app only; a marked app with no usable token (failed mint) gets its first one (`recovered`).
- Any new setting for the console or the gateway comes from the deployment (chart values or a Secret). Never add an `ENV`, a `COPY` of config or a build argument that carries a value to the Dockerfile.
- When you add a `COPY` line, update the `git archive` list in the workflow and `IMAGE_PREFIXES` in `scripts/ci/affected.ts`. `test/ci/console-image.test.ts` fails until the three agree.
- Transcript archive (board row 23.451): `GET /api/transcripts/status|sessions|transcript` (`src/server/transcripts/`) read the Postgres index and the object store for every node, joined with the gateway ledger. The Sessions page shows the archive panel under the tree, with "import x of y files" per node until its history is in. No route reads a local folder for it. Settings and contract: `docs/agents/gateway.md` ("Transcript archive") and `docs/API.md`. The deployment sets the `AIS_TRANSCRIPT_*` values on the console; the image holds none.

- **WebUI foundations (`apps/web/src`).** Query defaults are stale-while-revalidate: `staleTime` 30 s, `gcTime` 30 min,
  refetch on mount and reconnect, held in memory only (no browser storage of API data). SSE-fed and heavy reads set their own
  `staleTime` (`hooks/queries.ts`) so mounting a page never asks the server more often than the poll. Filters live in the
  query string through `lib/url-state.ts` (`useUrlState`, history replace, defaults removed, sorted keys, lists as one
  comma-separated key); content identity stays a path segment. Shared parts live in `components/data/` (`QueryBoundary`,
  `StatCard`, `ShareBar`, `SegmentBar`, `DataTable`, `FilterBar`, `MultiSelect`, `IdentityTreeSelect`, `PeriodSelect`,
  `ViewSwitch`); each has a skeleton with the same frame. Account filters use the tokens `identity=<provider>.<name>` and
  `pool=<provider>.<name>` (`lib/account-tree.ts`; a fully selected pool is one pool token). Pages load with `React.lazy`.
  The type scale tokens (`text-title`, `text-section`, `text-body`, `text-meta`, `text-caption`; minimum 12 px) live in `index.css`.

- **Identities page (`/identities`, `apps/web/src/features/accounts`, `pages/identities.tsx`).** One page replaced Identities, Limits and
  Auth (merged 2 Dec 2026): they showed the same (provider, identity) pairs three times. `buildAccountsModel` (`features/accounts/model.ts`,
  pure, no React) joins the existing reads: `/api/identities`, `/api/auth` with `/api/auth/refresh` (the renewal report), `/api/limits`,
  `/api/pools/usage`, `/api/limits/auto-reset` and `/api/usage` (7-day tokens of pool members). No server route was added. An account is
  `<provider>/<identity>` where provider is the tool name; a pool row is a pool, never an account. Every account keeps all its limit rows
  (a Pi login or a Bedrock budget adds rows of other upstream providers; the row of its own provider heads the card).
  - Views (`?view=provider|identity|pools`, default `provider`): per provider, each pool is a group box and its member identities are cards
    inside it (a pooled account is not shown again outside its pool; the others follow as "Direct", retired ones last); per identity, one card
    per name with a row per provider login; pools, one card per pool with pooled usage, automatic reset and compact member rows (the
    push toggle and the global usage cards sit above it). The header, view switch and filter bar always render; filters are `provider`,
    `status`, `q`, `sort` in the query string (history replace; an unknown provider reads as "all" and is corrected with replace).
  - One `AccountCard` (with `AccountCard.Skeleton` of the same frame) serves all views, in two variants (2 Dec 2026). `compact` (the list
    views) shows the name, colour, provider, login state badge (and a Cached or Unavailable badge only when the reading is not live), one
    bar per limit window with the percentage and the reset countdown, at most one reset credit line, the refresh button and the menu.
    Compact and full cards offer Reauthenticate even when a login is healthy or the status read is pending or failed.
    It opens the provider login or key editor. Gemini offers both routes. A running flow offers Resume sign-in.
    Pool entries and cluster credentials have no login of their own. `full` (the detail sheet and page, `variant="full"`) adds the plan, auth and renewal detail, notes, overage, holds, the
    per-credit reset detail with its spend buttons, the last claim and every login action. The skeleton of each variant has the height of its
    card (`COMPACT_MIN`, `LOGIN_MIN`, `LIMITS_MIN`), so a read arriving moves nothing. Edit, directory patterns, aliases, retire and delete are in the menu. The dialogs live in `features/accounts/dialogs/`. The Identities page is gateway-only
    (owner rule) and shows only the "Add identity" button; the provider of a new identity is chosen inside the "Add identity" dialog.
  - Reset lines (owner rule, 2 Dec 2026: "We should also not show reset lines if we don't have any of that specific type"). One pure
    function, `visibleResetLines` (`features/accounts/reset-lines.ts`), decides every reset line of an account; the compact summary, the
    detail block (`ResetCreditsDetail`) and the last claim all read it. A Claude grant with `resetsLeft` 0, an empty grant list, a Codex
    count of 0 with no credit list, a cooldown in the past or none, a claim that never happened, and a provider without automatic reset
    render no line and no heading. The heading "Reset credits (N)" renders only when at least one credit line does. States that carry
    information stay: a listed credit whose expiry passed, a stale list (flagged), a future cooldown. A failed read is an honest row of its
    own, not a reset line. The automatic reset control of a pool shows "Last claim" only when the pool made a claim. A limit window's own
    "resets in" countdown stays: the window exists. Do not add a reset line outside this function.
    The same rule covers the other zero lines (3 Dec 2026): `creditsNote` and `geminiCreditsLabel` (`lib/credits-note.ts`) give a note only
    while credits are on and left ("Credits: none" and "none left" are gone), `visibleOverage` drops an overage with nothing spent that is not
    in use ("subscription only", "out of extra usage"), and a provider without automatic reset shows no "not supported" line. The e2e
    `zero reset lines` (`test/live-faults.e2e.ts`) checks the DOM text of the three views, the pool panel and the detail.
  - Detail routes are path segments (history push): `/identities/<provider>/<identity>` and `/identities/pools/<provider>/<pool>`. A wide
    screen shows a side sheet over the list, a phone shows a page, from the same route (`identities/*` is one route, so the list stays mounted).
    The pool detail holds the reset review (`?reset=1`).
  - Old addresses redirect with replace (`legacyRedirect` in `features/accounts/paths.ts`, `LegacyRedirect` in `App.tsx`): `/limits`,
    `/limits/overview` and `/auth` to `/identities` (the old Auth filters `tool`, `state`, `sort`, `q` map to `provider`, `status`, `sort`, `q`);
    `/limits/<upstream provider>` (`anthropic`, `openai`, ...) to `/identities?provider=<tool>`; `/limits/pools/<tool>/<pool>` to
    `/identities/pools/<tool>/<pool>` keeping `reset`. The server still sends push links as `/limits` and `/limits/pools/...`; the redirect
    opens them. `poolApiPath` in `lib/api.ts` is the server route of the pool review, not a page.

- Local Models (owner decision, 2 Dec 2026): the web console has no Local Models page. `/local-models` and `/local-models/*` redirect (replace) to `/`. The CLI (`ais local`) and the TUI keep it, so `GET /api/local-models` stays (TUI only).

- Route prefixes (2 Dec 2026): the SPA owns no path under a prefix that the server or the proxy owns. `/api/` is the console API. On the production host `/gateway/` is routed to the LLM gateway proxy (`/gateway/<app>/...` is each key's API base), `/v1/` is the provider API surface, and `/healthz` and `/metrics` belong to the servers. So the Gateway page lives at `/gateway-apps/:app?`. `/gateway` and `/gateway/:app` stay only as client redirects (replace) for old in-app links and bookmarks that reach the SPA. `test/web/page-url-state.test.ts` fails when another route uses a reserved prefix.
- Sessions page in a pod (2 Dec 2026): the page must not need a collector or host files. Three sources, each with its own state. The gateway table (`GET /api/sessions/gateway`, the query lives in the page, `provider` and `identity` are comma lists the server filters) shows as soon as it answers. The archive (`/api/transcripts/sessions`, same days, unscoped) joins to the rows by session id (`archiveFor`, `ledgerKeyOf`): a row with an archive copy links to the archive viewer (`?archive=`), and the column says ONCE above the table why the others have no transcript (`transcriptColumnNote`). The server `transcript.note` stays in the DTO and the page does not print it per row. The host tree (`/api/sessions/tree`) is host work: a cold scan took 117 s and then a 500 live, so it is its own section, last on the page, with a fixed-height skeleton, and an identity with no local transcript gets no card (one line counts them). The filter bar counts per source (`sourceCountText`): `Gateway: 20 sessions, 20 active · This node: no local transcripts`, never one count next to the rows of another. The Window filter is off with Active only (the active window is minutes) and says why in its title (`windowDisabledReason`); it reads "Not used" then. Host-only parts kept for host installs: the session tree, `/api/sessions/transcript` chat reading, the 15 minute local activity window.
- URL state on the remaining pages (2 Dec 2026): Sessions (`lib/sessions-view.ts`): `provider`, `identity`, `pool` (tree tokens), `view` (`active` or `all`), `days`, `flip` (rows whose fold differs from the default) in the query; the open chat is the path segment `/sessions/<tool:identity:id, encoded>`. Old keys `tool`, `show=all` and `?chat=` redirect with replace. Server reads take one provider and one identity, so with several chosen the page reads all and filters on the client. Models: `provider`, `diff`, `app` (lists). Browsers: `revoked`. Logs (reset log, 3 Dec 2026): `identity` and `pool` (tree tokens, an `IdentityTreeSelect` over claude and codex with no retired identities), `provider`, `trigger`, `outcome` (`MultiSelect`, sorted comma lists), `from`, `to`. The endpoint pages by cursor, so the filter stays on the server: `GET /api/logs/resets` takes comma lists, and the page sends a pool and its identities as `account=<provider>.<identity>,...` (`resetLogScope` in `lib/reset-log.ts`). A pool that names no account makes no request. An old `?identity=<bare name>` link is mapped to tokens once the tree is known, with history replace (`mapLegacyResetLogIdentities`). Pricing provider chips toggle: several can be on, one sorted comma list in `provider`.
- Filter lists (3 Dec 2026): every list filter uses `sortedListField` (`lib/url-state-core.ts`), so one set is one address whatever the click order. `useUrlState(schema, { canonical: true })` (Usage, Identities, Gateway apps) also rewrites an address that is not canonical (unknown item, other order) once, with history replace. Sort controls stay single choice: a sort is one choice. The Dashboard has only its path tab.

- Live faults, round 3 (3 Dec 2026): the `FilterBar` row scrolls sideways on a phone and fades the edge that has more controls
  (`data-more-start`, `data-more-end`, a mask); Sessions holds the height of the Updated label, the transcript note and the archive panel
  (layout shift under 0.05 with slow sources, e2e `sessions.e2e.ts`); `truncated` of the session list stays only when the cut hides rows
  of the view (the oldest kept session is newer than the view start), and the count line says "at least N"; Models and Sessions use
  `sortedListField`; `/limits` and `/auth` keep a valid `sort` (name, attention, usage, expires, reset); `/herdr` redirects to `/`; the
  Gateway apps Sort is a `Select`; the Pricing chips count `applyUsedFilter` rows; the nav sheet shows the version on a phone; the gateway
  pool review resolves the derived Gemini `agent-pool` (`derivedGeminiPools`), so a key link to it does not 404.

- Console live faults 4 (3 Dec 2026). Sessions page: the gateway table skeleton reserves 20 rows on a first visit and the row count of the last answer
  after that (`sessionStorage` key `ais.sessions.gateway-rows`), the count sits on its own reserved line in the card title, and the transcript note reserves two
  lines on a phone. The e2e uses 22 rows and answers delayed 2.5 to 6 s, and holds layout shift under 0.02 at 390 and 1440 px (before: 0.133 and 0.077).
  A table that scrolls sideways fades its cut edge: `ui/table.tsx` uses `lib/scroll-fade.ts`, the same hook and mask as the filter row. Do not build a second one.
  `PickerShell` focuses its trigger in the same event that closes the list (when focus is inside the list), so a Tab that follows Escape at once starts there;
  `keepFocusIfMoved` still stops a late focus return from closing the next list. An address that carries the default `sort` keeps it: `useUrlState` leaves a valid value alone on purpose.

- Sessions page in a cluster console from the store (3 Dec 2026, owner decision "shipper plus store"): a pod has no transcript files, so
  `sessionsSourceOf` (`src/server/sessions-store.ts`, the `isGatewayOnlyConsole` switch, no second one) makes `/api/sessions/tree` and
  `/api/sessions/transcript` read the transcript archive and never spawn a scan child. Every read has a deadline (6 s, 12 s for a transcript) and the
  Postgres store sets `statement_timeout` 4 s per read (`PgArchiveReadStore.bounded`, `SET LOCAL`). A store with no data is `200` with
  `available: false` and a reason, never a 500 after 120 s (that was the host tree scan on the pod's host mount). `GET /api/status` has `sessionsSource`
  (`store` or `files`). The page reads it: with `store` it shows the gateway table and the archive only (no `/api/sessions/tree` request, no "local
  transcripts" section, no "This node" count), and the archive panel says "No agent node has shipped transcripts yet" or what archive setting is missing.
  A host install (`files` in `/api/status`) reads Claude and Codex sessions from the session database by default when all database, S3 and age settings are present (`AIS_SESSIONS_SOURCE` unset defaults to `db`; set `AIS_SESSIONS_SOURCE=files` to force host files, or leave those settings unset to fall back to `files`; see `docs/agents/gateway.md`). The transcript route finds a session by tool, identity and id (`ArchiveReadStore.find`): the old deep link
  `/sessions/<tool:identity:id>` still opens a Claude or Codex chat from the archive. A failed scan child kept no HTTP status through the cache before
  (`ScanFailure` in `workers.ts` now carries it), which is why an unknown identity was a 500: it is a 404. Layout shift stays under 0.02 (e2e
  `sessions.e2e.ts`, cluster cases). Where the shipper runs and what `.cluster` must set: `docs/agents/gateway.md`, "Transcript archive", "Where the shipper runs".
- Pricing frame (3 Dec 2026): everything above the filter row holds its final height before the data arrives. The header reserves "Updated ..." (`reserveUpdated`). The status strip has a pulsing skeleton of the same wrapped shape and every strip item is one 22 px line, so the unpriced button never changes the height. The chips, the count line and the note line are reserved from `sessionStorage` key `ais.pricing.shape` (chip count and note flag; default 8 chips, no note), and the table skeleton uses the real head. E2e `pricing.e2e.ts` (3 s late answer, 360, 390 and 1440 px, three strip variants): filter row moves at most 1 px, first row at most 4 px, layout shift under 0.02. Before: filter row 172 to 250 px at 390 and 148 to 186 px at 1440.
  Review fixes (3 Dec 2026): `ArchiveReadStore.find` takes the newest copy by event time, then generation, then id (index `ais_transcript_file_session`).
  `withDeadline` hands the work an `AbortSignal`; the object store `get` reads as a stream and cancels at the abort, so a late read frees its socket and
  buffers. `storeTree` logs the failure kind once a minute (no value). `ais tui` shows `available: false` with its reason as an error, never "no active
  sessions". The tree route maps an unknown identity to 404 like the transcript route (`cachedScan` keeps the child status, also on a repeated request).
- Usage and Breakdown frame (3 Dec 2026): the title, the filter bar and the tab row hold their top from the first frame on. Cause on Usage at 390 px: the header had no `reserveUpdated`, so "Updated ..." wrapped the header line in later (filter bar down 16 px), and `UsageDataStatus` (the "Estimate updated ... sources, errors" box, filled by the slowest answer `/api/usage`) sat between the filter bar and the tab row and came in at its wrapped height (tab row down 54 to 74 px more). The box now sits LAST on the Usage page, below the tab content, so its height is not known in advance and moves nothing above it. Breakdown: the header description changed a word when the source answer came (a wrapped line, 20 px) and now is constant (the cards and the chart name the source). E2e `usage-layout.e2e.ts` (a frame recorder from the first paint, seven routes, 360, 390 and 1440 px, answers 0.3 to 4 s late, 21 sources, 30 project rows): filter bar and tab row move at most 1 px. Before: filter bar 176 to 192 px and tab row 268 to 358 px at 390 px; Breakdown filter bar 176 to 212 px.
- Usage and Breakdown tables (3 Dec 2026): the tables hold their place while data loads. Causes (live v0.5.185): (1) `components/usage-projects.tsx` showed a 192 px grey block (`h-48`) for the table and rendered the description in two parts that came late: the ledger note (1 to 3 lines) and the "Covers ... of ..." line (1 to 3 lines) were empty or absent before the answer, so the table head moved 84 px at 390 px, 84 px at 360 px and 24 px at 1440 px (Projects, Repos and Orgs alike; the live shift score was 0.027 to 0.098). (2) The table was auto layout: the head cells took their width from the rows, so every column moved when the real rows replaced the skeleton. (3) `pages/breakdown.tsx` Top consumers had the same auto layout (skeleton cells `w-full`): five head cells moved up to 215 px. (4) A page of 20 rows gets a scrollbar and took 15 px of width. Fix: fixed layout with a `colgroup` of px widths (`COLUMNS`, `CONSUMER_COLUMNS`); the skeleton uses the real head and the row count of the last answer (`sessionStorage` key `ais.usage.projects.shape`, default one row, cluster console); the ledger note and the "Covers" line are `Slot`s that share a grid cell with their longest variant (invisible), so the answer changes words and never height; `html { scrollbar-gutter: stable }`. E2e `usage-layout.e2e.ts` (second block: live shape with one unlabelled row, and 20 labelled rows; 360, 390 and 1440 px; four routes): the card content top, the head top, every head column left edge and the note top move at most 1 px, and the layout-shift score is under 0.005. Before: 24 of 24 failed (card content 545 to 629 px, shift up to 0.103, consumer columns up to 215 px). After: 24 pass, shift 0.0000 to 0.0003.
- Intro line shifts (3 Dec 2026, owner reports on live v0.5.185): late text of unknown length no longer sits ABOVE a table. Causes: (1) `components/usage-projects.tsx` reserved the "Covers ..." line with one invisible variant of fixed widest amounts, and the note with two variants, so live text with more notes or longer digits wrapped to more lines at 360 and 390 px (head 609 to 629 px at 390, 629 to 649 px at 360); (2) `components/gateway-sessions-card.tsx` reserved the archive note ("N of M sessions are in the transcript archive ...") as `min-h-8` (phone) or `min-h-4` (desktop) above the table, and the archive answer (2 to 8 s after the list) can wrap to more, so head and first row moved 24 px at 1440 and 40 px at 360 and 390. Fix by design: the ledger note, the "Covers" line and the archive note render BELOW the table (`projects-footer`, `transcript-note`), so no length can push a row; a reserved height is only a guess of a wrap. The fixed intro keeps a `Slot` of its two source variants. The Sessions intro is one constant text that is true on both consoles (it said "on a host install, the session trees ..." as a fact for every console; a text that depends on `cluster` would change length when `/api/status` answers and shift the page, 0.47 at 1440 px). E2e: `usage-layout.e2e.ts` shape `long` (long digits, catching-up rollup, cut-off date, unpriced count) checks head and first row at 360, 390 and 1440 px; `sessions.e2e.ts` "holds its place when the archive answers late" (archive 2 s after the list, one node still importing). Old code: 9 of 9 long shape and 3 of 3 sessions tests fail (head 517 to 557 px at 360 and 390 px, 373 to 397 px at 1440 px); new code: all pass, spread 0.
- Sessions and Usage late reflow (3 Dec 2026, live v0.5.186). Causes: (1) `components/gateway-sessions-card.tsx` was an auto layout table, so the columns took their width from the rows: skeleton cells to long app and identity names moved columns up to 402 px at 390 px and 73 px at 1440 px. The row count was not a second answer: the skeleton reserved 20 rows (first visit) or the last count, the real list had 16, and the skeleton row was 2 px shorter than a data row (bottom -132 px or +32 px; the archive section and the note under the table moved with it). Fix: fixed layout with a `colgroup` (`COLUMNS`), a `min-w` that scrolls sideways on a phone, one-line truncated cells and one row height (`ROW_CLASS`) for skeleton and data. `pages/sessions.tsx` also keeps the archive panel and the local trees hidden (`hidden`, still mounted) until the gateway list and the archive list have answered, because the skeleton cannot know the final row count and the note under the table cannot know its length. (2) `usage.tsx` gave `UsageProjects` `?? 0` for the total, so "Covers X of $0.00" showed until the series answered. The total is now `undefined` until known and the line is absent. The status box ("Estimate updated ...") now renders through `UsageProjects` (`after`) on the Projects, Repos and Orgs tabs, only once the table answer and the total are both in. The notes and the box then appear in one step and the box never moves: a box that comes first is pushed down by notes of unknown height. Other tabs keep the box last. (3) `layout/app-shell.tsx`: the sidebar footer path line (`aisHome`) came with `/api/status` and pushed the bottom-pinned footer up 20 px. The line now always holds 16 px (`h-4`). E2e: `sessions.e2e.ts` and `usage-layout.e2e.ts` blocks "live fault of 3 Dec 2026" (360, 390 and 1440 px, first and second visit): old code failed 6 of 6 and 18 of 18, new code passes 9 of 9 and 18 of 18.
- Skeleton shifts, round 3 (3 Dec 2026, live v0.5.186 plus 2ae0c267). E2e `skeleton-shift.e2e.ts` (360, 390 and 1440 px; in `test:e2e:web`).
  (1) Sessions: the old first visit default of 20 skeleton rows against 10 to 14 live rows pulled the table bottom up 396 px. The key
  `ais.sessions.gateway-rows` did work on a later visit (the second visit already held), only the first visit painted 20. The default is now 8 rows
  (`DEFAULT_SKELETON_ROWS`): a table that grows only moves what is below it, a table that collapses moves the page the reader reads. Second visit: bottom moves 0 px.
  (2) Usage Projects, Repos and Orgs: the skeleton bar was 16 px (`h-4`) and a loaded cell line is 20 px, so a skeleton row was 4 px short per row.
  The bar is `h-5` now (`SKELETON_BAR_CLASS`), the row takes its height from content in both states. A fixed row height does not work (borders).
  (3) Identities, measured at 1440 px (live shape, three read steps): the push toggle card (`reset-push-toggle.tsx`) returned null until the browser
  answered and pushed everything 82 px down (82 px at 1440 px); the pool summary skeleton was 144 px, then 208 px (usage pending), then 284 px;
  `PageHeader` did not reserve "Updated ..." (header actions grew 6 px on a phone) and the "Add identity" button came with the registry, so the header row wrapped and the filter bar moved 24 px on a phone. Fix: the toggle card is always there; the pool summary skeleton has the lines of the loaded figures and the height the last visit measured
  (`lib/remembered-height.ts`, session storage key `ais.skeleton-height.<name>@<window width>`, default: two windows, no partial warning);
  the same memory holds the compact card limit bars and the automatic reset control of a pool (`PoolAutoReset` `pending`, `autoResetPending` of
  `useAccounts`); `PageHeader reserveUpdated`. Not solved: a card whose limits carry a different number of bars or reset credits than the last visit
  saw (or a first visit with such cards) still changes height when its limits arrive.
  Review of PR 1249 (4 Dec 2026), five changes; e2e blocks "review point 1" to "review point 4" in `skeleton-shift.e2e.ts`:
  (1) The stored name carries the place, because each place has its own width: `pool-summary:<group|card|detail>:<pool>`, `pool-usage:` and `auto-reset:` the same,
  `limits:<pool-group|direct|identity|pool-detail>:<account>` (`PoolPlace`, `CardPlace`). Before, the Pools view and the pool page overwrote the height of the Provider view
  at the same window width (pool box 766 px then 750 px at 1440 px). (2) The header always holds the place of "Add identity": the button when a gateway registry exists, else an
  invisible, `aria-hidden`, unfocusable copy of the same size (`add-identity-spacer`). A spacer that is removed when the registry answers `[]` wraps the header again (24 px at 360 and
  390 px), so it stays. (3) `useRememberHeight(name, settled)`
  stores a height only while `settled` is true (every read answered, no error line, no partial usage, bars present) and batches writes (250 ms, flushed on unmount), so a resize drag is
  one write per height and an error line or a partial block is never stored. (4) The push toggle card holds no tallest-variant slot. A state known at once (no push API, blocked
  permission) renders at once; otherwise the card has the shape of the last settled state of the tab (`ais.push-toggle.state`, default "off") with its words and controls invisible.
  A settled card is as tall as its own content: 78 px (360 px, text on two lines) and 62 or 78 px (390 px) in the unsupported and denied states, 122 px in the off state (the
  button is on its own row, as before PR 1249); the version with the invisible full set was 122 px in every state. A first visit that answers "unsupported" late still moves from the "off" shape.
  (5) The pool summary skeleton and its usage grid clip (`overflow-hidden`), so a stored value cannot make them paint over the next block.

## Console jobs in the gateway (PR 1: lease plane)

Owner rules: console jobs run from the gateway database, never from host files. A console job is never turned off. PR 1 changes the behaviour of no job: it adds the lease, run-report and runner pieces, and the old console pod keeps running all eight jobs.

- Job table (`CONSOLE_JOB_TABLE`, `src/gateway/console-jobs.ts`): all eight starters of `startLocalConsoleJobs`: `auth-refresh`, `spend-guard`, `pool-swap`, `reset-expiry-push`, `gateway-apps`, `model-price-refresh`, `usage-caches` (sampler and breakdown markers), `gemini-registry`. Each has an explicit failure policy. `auth-refresh`, `pool-swap` and `reset-expiry-push` FAIL CLOSED (a second run forks a refresh token, swaps twice or pushes twice). The other five are idempotent and may fail open.
- Table `gateway_console_jobs` (migration `0049_console_jobs.sql`, additive; rollback is `DROP TABLE`). One row per job: holder, fencing generation, lease expiry on the database clock, mode (`on` or `observe`, no `off`; `observe` is a shadow mode of the gateway runner only: the shadow run reads the mode and takes NO lease, so the console copy is never refused; the console client always receives `on`), last run status and a short error. Lease design reason: `console-ha.md`, "Worker ownership".
- Lease TTL is 60 s (`LEASE_DEFAULT_MS`), heartbeat every 15 s, maximum 120 s. A crashed holder blocks its job for at most 60 s. A holder survives ONE missed heartbeat: the run signal ABORTS at 45 s (TTL minus one heartbeat) by a local monotonic deadline, so two missed heartbeats in a row abort the run before another holder can take the lease. An abort is a request: a body that ignores the signal goes on running, and a stuck body keeps running after its lease lapses (`stuckGraceMs`, logged `stuck`). The runner deadline is the lease end minus one heartbeat. The client `deadline` is the lease end with no margin: a caller must stop before `deadline` minus its own margin (at least one heartbeat). A runner whose heartbeat is longer than a third of its lease shortens the heartbeat to a quarter of the lease and logs `heartbeat_clamped`. The runner waits for a heartbeat in flight before it reports and releases, and the lease SQL decides expiry with `clock_timestamp()`, not `now()`.
- Gateway admin routes (`src/gateway/admin-console-jobs.ts`, admin bearer token, 404 without a store): `GET /console-jobs`, `POST /console-jobs/:job/lease|release|report`, `PUT /console-jobs/:job/mode`. The lease answer carries `active`, `remainingMs` and `mode`, all computed in SQL. A live lease is granted again only with its generation, so a second process that reuses a holder name is refused. A renewal (a call with a generation) is granted only when the row is live and holder and generation both match: it never takes an expired or released lease, so a late heartbeat leaves no orphan lease and no split brain. The client answers `{allow: false, lost: true}` when a renewal is refused or returns another generation, and returns `remainingMs` and a monotonic `deadline` on a grant. Stale writes get 409, and the gateway logs and counts them. A store failure answers 503, is logged (`admin_error`) and counted (`ais_gateway_console_job_errors_total`).
- Metrics: `ais_gateway_job_runs_total{job,outcome}` and `ais_gateway_job_last_success_timestamp_seconds{job}` (run reports).
- `lastError` is redacted for token shapes (`redactText`) before it is cut to 200 characters and stored.
- Console client `src/server/console-jobs-client.ts`: the admin URL and token are injected, never read from `~/.secrets` or any file. The holder is `<hostname>:<pid>:<random>`. It never compares a lease expiry with its own clock. Every degraded answer, refused report and failed release is logged (default: the console log).
- `LeaderJobRunner` (`src/gateway/jobs/runner.ts`, ported from the superseded PR 1368): leader only, one lease per run with heartbeat renewal. The run aborts at its timeout, at drain (`stop()` aborts at once), on lost lead, on a lost lease (a heartbeat that is refused or returns another generation) and when the local monotonic deadline passes (send time plus database `remainingMs` minus one heartbeat), even when every heartbeat fails. In `observe` the run takes no lease (it reads the mode with `getMode`), so it has no heartbeat, report or release. After a timeout the lease and the `running` flag stay until the body settles; `stop()` waits for the body. A body stuck beyond the grace limit is logged `stuck` and its lease is left to lapse. Log lines use `redactText`. It registers no job yet.
- For PR 2: `spend-guard` signals local processes and `usage-caches` warms per-process caches, so each needs a decision (singleton or per replica) before it moves. Fail closed pauses `auth-refresh`, `pool-swap` and `reset-expiry-push` during a gateway outage: add an alert on the degraded-closed count before the client is wired.
- Tests: `test/gateway/console-jobs.test.ts` (routes, client, clock skew, no host file), `test/gateway/jobs/runner.test.ts` (timeout, lost lead, drain, fail policy) and `test/gateway/pg-console-jobs.test.ts` (database: races for a free and an expired row, crashed holder, duplicate holder; it fails in CI when no database is set).

## Voice room engine: floor lease, barge-in and debug drawer

Files: `apps/web/src/features/voice/voice-engine.ts`, `voice-debug.ts`, `VoiceDebugDrawer.tsx`, page `apps/web/src/pages/voice.tsx`. Gemini side: `src/gateway/gemini-live-bridge.ts`.

- Floor lease: `grantFloor` arms one lease per holder. It expires after 8 s without output (time to first output, renewed by each audio, text or tool event) and after 90 s in total. Expiry calls `forceReleaseFloor`: stop playback, provider cancel, holder back to `listening`, clear `openQuestionOwnerId` and `lastSpeakerId` that point to the holder, then give the current user turn to the next eligible agent. A holder with a running tool call or audible playback renews the idle part. The hard cap always applies.
- `exitThinking(session)` is the one way out of `thinking` on benign errors, stale tool replies and `turnComplete` frames that match no other branch.
- Codex and Grok track `response.id` from `response.created`. A bounded set of cancelled IDs drops late deltas, transcripts and `done` events. A barge-in while `response.create` is in flight cancels the response when `response.created` arrives. An already-active error queues the create for the next `response.done`, but only when no live response is tracked. Codex WebRTC barge-in sends `response.cancel`, then `output_audio_buffer.clear`, and mutes the remote stream until `output_audio_buffer.cleared` or `.stopped` (silence fallback 1.5 s).
- Gemini barge-in sets `discardUntilBoundary`. Model output is dropped until `interrupted` or `turnComplete`. Dispatch never clears the flag. The next trigger is queued and sent at the boundary, or after 4 s. The bridge keeps buffered `turnComplete: false` context, and emits `turnComplete` when `StreamVoice` returns to `LISTENING` with a pending user turn and no output.
- A non-ear agent receives its dispatch only after the final user transcript (2.5 s fallback to interim text). Gemini `inputTranscription.finished` is a final transcript. User turn IDs are `user-turn-<engineId>-<n>`, so a reload cannot overwrite saved turns.
- Debug drawer: `Bug` button next to Interrupt, `Shift+D` (ignored in inputs), or `?debug=1`. `debugOpen` persists in the panel prefs. On phones it is the "Debug" tab of the full-screen drawer. The log holds 400 events. Audio and SDP are logged as byte counts only, secret-shaped keys and values are redacted, and no token reaches the buffer. `getDebugSnapshot()` and `subscribeDebug()` (4 Hz) feed the drawer.
- Tests: `test/web/voice-bargein-thinking.test.ts`, `test/web/voice-debug.test.ts`, `test/gateway/gemini-live-bridge.test.ts`, and the voice case of `apps/web/test/mobile-layout.e2e.ts` (zero overflow with the drawer open at 360, 390, 1280 and 1440 px).

- Saved page filters (10 Dec 2026): `lib/filter-preferences.ts` keeps one store of saved filters and chart controls per page (`GET`/`PATCH /api/preferences/filters`, `docs/API.md` "Page preferences"; gateway key `ui-prefs:v1:filters`, durable, no TTL; local file `~/.ais/config/ui-preferences.json` without a gateway). `usePageFilters(page, schema, { canonical, exclude })` wraps `useUrlState`: it replaces each field default with the saved value (`withSavedDefaults`), so the order is URL key, saved value, page default, and a URL is never rewritten on mount. A change writes the URL (history replace) and saves the keys it touched, to `localStorage` at once and to the server after 600 ms. `main.tsx` loads the server copy once; `localStorage` gives the first render. Pages that read their own query string (`logs`, `pricing`) use `useSavedSearchParams(page, keys)`. Wired: usage, breakdown, sessions, models, identities, gateway, browsers, logs, pricing. Left out on purpose: search text (`q`), chart ranges (`from`, `to`), open rows (`flip`), legacy keys and the Models `app` detail filter. Dashboard (path tabs only), Permissions, Files (navigation state) and Voice (own panel prefs) have no filters. Usage defaults are monthly and cost (`USAGE_SCHEMA`). `exclude` arrays must be module constants. A link built with `writeUrlState` and the plain schema omits default keys, so a saved value can apply on the page it opens.

### Gateway usage totals

Overview reads the same gateway project report as Projects and Repos. The chart and totals include blank project labels and all four token counters.
Apply provider, account, pool, model, app and date filters to these rows.
The console reads `/usage/projects/daily?by=detail` for the usage report and series. Use the zone of the served report.
Keep imported snapshots in gateway storage for audit. Never read them as a second total or scan nodes on a failed read.
Keep the ledger coverage warning, unpriced request count and unattributed amount visible during rebuilds.
