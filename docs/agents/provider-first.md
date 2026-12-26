# Provider-first limits and usage; OAuth reconcile and refresh

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 2853-3056). Read before touching this area._

Gateway reports use the [active ledger](gateway.md#usage-authority-and-recovery) for all nodes.
Group by provider and account before aggregation. Keep retired accounts in historical totals.
A shared login does not prove that two sessions belong together. Keep account slices when a gateway record proves a swap.
A monthly provider allowance is a separate measurement from estimated usage cost.

### Provider-first views for limits and usage

Both `ais limits` and `ais usage` group results by PROVIDER + identity.
The wrapper/tool is collection provenance, retained in internal records,
logs and source diagnostics, never as a reporting dimension.

What the rule means in practice, now enforced in both pipelines:

- **`ToolLimitResult.provider` is the report's grouping key.** The six 1:1
  tools stamp it from `providerForTool` in one place (`singleToolFetcher` in
  limits/collect.ts); their fetchers return the narrower
  `FetchedLimitResult` (no provider field), which makes it a compile error
  to construct a provider-less result anywhere else. The multi-provider
  clients' adapters (`pi-limits.ts`, `opencode-limits.ts`) stamp each
  result's provider themselves — only they know which upstream each answer
  came from. `formatLimitsReport` renders one section per provider
  (Anthropic, OpenAI, xAI, Kimi, Z.ai, OpenCode Go, ...), never a
  tool name.
- **The same provider+identity reached through two wrappers merges into one
  row** (`aggregateLimitResults`, the counterpart of usage/run.ts's
  `aggregateUsageResults`). This is the common case, not the edge case: pi's
  auth.json was IMPORTED from the native tools (identities/pi-auth.ts), so
  its Z.ai key IS the zai tool's key. Windows come from the best-ranked
  result (live > cached > unavailable; the flat target order puts native
  tools first so ties resolve deterministically); a live answer discards the
  duplicate source's error text, two failures merge their reasons, and a
  resolved result always supersedes a pending placeholder.
- **Native-covered providers are skipped, not duplicated.** Pi's
  anthropic/openai-codex/xai entries contribute nothing: the native
  claude/codex/grok fetchers already answer for the same account through
  their own authenticated paths (Claude/Codex/Grok limit reads go through the
  native CLI itself),
  and a pi/opencode row would either duplicate the branch or add an
  unactionable "can't fetch" line. Fetchable from pi today: `zai` (static
  key, same quota endpoint as zai-limits), `kimi-coding` (OAuth via
  `fetchKimiUsageForCredentials`), and `opencode-go` (same Go-plan quota
  endpoint as opencode-limits). Fetchable from opencode today:
  `zai_coding_plan` and `opencode-go`.
  **OpenCode Go's quota endpoint** (`GET
  https://opencode.ai/zen/go/v1/usage`, Bearer the Go API key) uses the
  `/zen/go/v1` base path; `/zen/v1` does not serve Go quota requests.
  The endpoint returns the plan's three
  DOLLAR-denominated windows ($12/5h rolling, $30 weekly, $60 monthly) as
  `usage.{rolling,weekly,monthly}.{status,percent,resetsAt}` — percent is
  share-of-window-budget, `status: "rate-limited"` marks an exhausted
  window. Its real token usage also appears in `ais usage` (see
  usage/opencode-usage.ts).
  **OpenCode identity usage also reads its db directly**: tokscale's
  opencode client collapses multi-plan models into comma-joined
  pseudo-providers ("opencode_go, zai_coding_plan") and underscore
  spellings, fragmenting the report. Identity dbs are read with the same
  exact per-message providerID attribution as the default profile, and
  canonicalUsageProvider splits comma-joined provider strings so any
  residual joined form still collapses to one stable key. The db scan
  yields every ~500 rows — bun:sqlite is synchronous, and an unyielding
  scan of a large db can block the live render.
  **Default-profile usage is attributed by CREDENTIAL MATCH, not scope**
  because an unscoped profile can use a registered identity's account.
  The profile's auth.json keys are
  matched against every opencode/pi identity's keys; usage logs under the
  identity holding the same credential. The synthetic "default" identity
  is the fallback ONLY for providers no identity can claim.
- **ONE credential per (identity, provider) (kimi-store.ts, oauth-reconcile.ts).**
  Every OAuth provider pi imports (kimi, anthropic, openai-codex, xai)
  rotates its refresh token, and each account's grant lives in TWO stores:
  the native CLI's own file (kimi `credentials/kimi-code.json`; claude
  `.credentials.json` `claudeAiOauth`; codex `auth.json` `tokens`; grok
  `auth.json` account entries) and the same-named pi identity's imported
  `auth.json` entry. Left independent, whichever store refreshes first
  rotates the grant out from under the other copy, whose next refresh then
  fails (or, with provider-side reuse detection, revokes the grant
  everywhere: the 2026-09-12 forced re-login incident found 8 of 9 paired
  accounts diverged, pi's copies 10-24 days staler). The stores are views
  of ONE logical token, enforced at the two boundaries AIS owns:
  - READ/WRITE-THROUGH (kimi's own API path, `limits/kimi-store.ts`): reads
    take the FRESHEST copy (freshest-wins self-heals), and every refresh is
    written through to ALL of the account's stores in each store's own
    shape (pi's `expires` is milliseconds, kimi's `expires_at` seconds).
    pi's kimi-coding entry is a live projection, not a fork.
  - RECONCILE (all four providers, `identities/oauth-reconcile.ts`): pi's
    internal refreshes cannot be hooked, so convergence is enforced at
    AIS's boundaries instead. Every `ais pi` launch, `ais auth sync
    --tool=pi` and `ais auth import --tool=pi` compares both copies per
    provider, adopts the FRESHEST (JWT `iat` for codex/xai, numeric expiry
    for anthropic, `expires_at` for kimi; native wins ties), and rewrites
    the staler store in that store's own shape (units, field names,
    wrapping; 0600, temp+rename, one `.ais-bak` beside each rewritten
    native file). Import reconciles BEFORE overwriting so a fresher pi copy
    is adopted into the native store first and survives the import. Divergence
    is decided by refresh-token fingerprint (sha256 prefix, 8 hex; never
    the token value), and `ais doctor` reports a pi identity holding
    diverged copies as `forked` (degraded) with the fingerprints, drift and
    remediation. The sync stays ADD-ONLY for existing entries; the
    reconcile does the freshest-wins merge.
  - Residual race, stated honestly: pi may refresh between two reconciles,
    and that rotation is invisible to AIS until the next launch/sync heals
    it. In that window the native tool's copy is stale, and one refresh
    attempt from it can fail; worst case (a provider that revokes on
    reuse) that means a re-login of the account. Before this law there was
    NO healing path at all for anthropic/codex/xai: pi's copy drifted for
    weeks and every pi-side refresh replayed a long-dead token, which is
    the forced re-login the user kept hitting. Now the fork window is at
    most one pi session, and when PI is the fresher side the reconcile
    adopts pi's copy INTO the native store (observed live 2026-09-12:
    pi/personal's kimi-coding refreshed between the dry run and the write,
    and its grant was pushed back into the kimi store), so a pi-side
    refresh no longer strands the native tool.
  - Shape limits honoured by the reconcile: codex's pi-side expiry stamp
    can be synthetic (import time + 5 minutes) when an access token is not
    a JWT, so codex/xai recency prefers the JWT `iat` of the access token
    and falls back to codex's own `last_refresh`; claude's
    `refreshTokenExpiresAt` has no pi-side counterpart and is preserved
    verbatim on write-through (conservative; claude re-mints it on its next
    refresh); grok's multi-account store matches the account by refresh
    fingerprint, falling back to grok's own freshest entry.
- **Access tokens are REFRESHED proactively, not just reconciled
  (`identities/oauth-refresh.ts`).** The reconcile only arbitrates between
  existing copies; access tokens expire by design, and before this layer
  only the real CLI's own next run ever renewed the grant (an expired
  token stayed expired — the weekly "I keep logging in again" tax the
  2026-09-12 incident was about). The daemon's auth-refresh scheduler now
  carries OAuth refreshers for codex, claude, grok and kimi: each exchanges the stored refresh token at
  the provider's token endpoint (endpoints/client ids read straight from
  the installed CLIs' own code; xai runs plain OIDC discovery off the
  account entry's `oidc_issuer`/`oidc_client_id`) and writes the rotated
  grant through to EVERY store of the account per the one-credential law.
  Cadence: inside the expiry window (AIS_AUTH_REFRESH_EXPIRY_HOURS, default
  24) or at least once daily; manual `ais auth refresh <identity>
  --tool=<t>` and POST /api/auth/refresh force past the cadence. Claude is
  the exception, as is grok: their short access tokens (claude
  ~8h, grok ~6h) are always inside a 24h window, which
  rotated every refresh token each 10-minute tick and logged out running
  sessions ("Login expired"). Claude and grok refresh only inside
  `SHORT_TOKEN_EXPIRY_WINDOW_HOURS` (claude 1h, grok 1h; `min`
  with the configured window) and get no daily keep-alive while their token
  is valid; codex (~10 day token) keeps 24h + keep-alive. Kimi's ~15min
  token is under 1.5 ticks, so no window avoids a refresh per tick: the
  daemon never refreshes kimi on expiry (the kimi CLI does when used) and
  runs only the daily keep-alive (no successful refresh in 24h); forced
  refreshes and the limits path (`EXPIRY_SKEW_SECONDS` 300) are unchanged.
  The claude refresh holds
  Claude Code's `.oauth_refresh.lock` for the member dir AND every swap-pool
  dir holding the grant (sorted order, `withOauthRefreshLocks`) across
  read-freshest -> POST -> write-through, re-reading the freshest copy once
  locked so a grant someone else refreshed meanwhile is skipped. A revoked
  refresh token (provider `invalid_grant`/`invalid_client`) is terminal
  and honest: the diagnosis is pinned to that grant's fingerprint, further
  endpoint calls are skipped (never a loop), and doctor/auth status render
  "re-login required" — a re-login mints a different token and refreshes
  resume automatically.
  - RECONCILE-ON-READ: the OAuth-backed limits/usage fetchers reconcile
    ONCE per fetch before reading (codex and claude via
    `reconcileNativeProviderStores`; kimi's fetcher already reads the
    freshest copy and writes refreshes through both stores natively), and
    codex retries once on the 401/token_expired family with the healed
    store. grok's limits fetcher is a log scrape (no token read), so there
    is nothing to reconcile there.
  - Doctor: an auth-failed codex probe distinguishes "token expired
    (refreshable)" (daemon refresh or the one manual command heals it)
    from "revoked - re-login required" (only a re-login fixes it).
- **No tool-shaped placeholder rows exist for the multi-provider clients.**
  Neither a pending seed (the provider isn't known until the adapter reads
  the identity's own auth store — a placeholder would render a fake
  "Detecting providers"/"OpenCode" section) nor a cached-mode row (same
  problem, persistent). Both render nothing until their real per-provider
  results land; an explicit `--tool=` still gets one honest row. 1:1 tools
  keep their pending spinners unchanged.
- **No per-target timeout in the shared usage engine.** The console work
  must allow history scans to complete despite contention between concurrent
  targets. The CLI must never truncate good data; hangs stay bounded where they
  actually occur (tokscale's own spawn timeout; limits has never had a
  cap). Multi-provider source failures (a pi/opencode reader crashing
  before attributing any provider) are flagged `sourceOnlyError`: they
  render NO provider table row — never a fabricated "Unattributed" row —
  and surface only in the trailing Errors section under their SOURCE label
  (the tool and identity), the same "per-tool in diagnostics" allowance as the
  internal logs.
- **A source with nothing to report renders no row — unless the user asked
  for that source specifically.** Both pipelines thread an `explicitTool`
  flag (`--tool=<t>`): unscoped, an empty tokscale report or a pi identity
  with no sessions contributes nothing (no "0 messages" pseudo-provider
  rows, no Unattributed error rows); with an explicit `--tool=`, the same
  condition becomes one honest "unavailable" row instead of silence. Real
  failures (tokscale crashed, unreadable session data) keep their error rows
  in unscoped reports — a blank table over a broken environment would hide
  the problem.
- **ESTIMATES and REAL spend never share a column (real-cost placement
  rule, 2026-09-10).** The usage table's EST. COST column is exclusively a
  local token-based estimate; provider-reported real spend (AWS Bedrock's
  Cost Explorer figures are the only instance today) renders SEPARATELY: a
  dimmed `└ real …` sub-row directly under its provider row, plus one
  trailing real-spend total line beneath TOTAL. A sub-row was chosen over
  an extra column because the figure exists for one provider out of many,
  and a permanently near-empty column would widen every row's table for
  nothing. A real figure that could not be fetched renders "unavailable"
  with its reason, never a fabricated zero, never in the estimate column
  (the WebUI mirrors this with a sub-line per Bedrock row and the TUI's
  REAL $ column reads the same `realCost` payload field).

- **The account plan label is real wire data only (`ToolLimitResult.plan`).**
  Each fetcher builds the label from the words that its own wire sends:
  claude's profile plan (`claudePlanLabel`, type plus rate-limit tier, e.g.
  "Max 20x"), codex's `planType` (`codexPlanLabel`, rule below), kimi's
  `user.membership.level` (LEVEL_ prefix stripped, title-cased), zai's quota
  `data.level` (title-cased), and an active OpenCode Go quota read ("Go":
  that endpoint serves the Go plan only). Codex maps its `planType` in three
  steps. A known name (`free`, `go`, `plus`, `pro`, `team`, `enterprise`)
  keeps its short label ("Plus", "Pro", "Team", "Enterprise"). Any other
  non-empty value shows the words of the wire in title case, split on `_`
  and on whitespace: `promax` gives "Promax" and
  `self_serve_business_prolite` gives "Self Serve Business Prolite". A
  placeholder value (`unknown`, `none`, `null`, `n/a` and `-`, in any case,
  with the outer spaces removed) yields undefined. No label is ever
  invented: a value that names no plan yields undefined, never a guess.
  Grok's billing config carries no plan name, so
  those fetchers never set the field. Absent renders nothing in every view
  (web badge, CLI identity branch). The gateway rows carry the same label:
  claude's `plan` object is mapped in `mapGatewayLimitRow`, the other
  providers ride `PoolUsage.planLabel`. Aggregation inherits a duplicate
  source's label when the winner has none (same account). Claude's limits
  fetch reuses the shared plan reader (`claudePlanLabelFor` over
  `currentPlan`): its hourly profile cache and failure backoff apply, and
  no new endpoint is polled.

Verification should cover aggregation when native and multi-provider clients
share a credential, fallback to an available result when one source fails,
and omission of empty sources unless explicitly requested.

## Google One AI (Antigravity) login, provider "gemini"

- Route: the Antigravity desktop OAuth client, code flow with PKCE S256. Scopes: cloud-platform, userinfo.email,
  userinfo.profile, cclog, experimentsandconfigs, openid, aicode. Token endpoint `oauth2.googleapis.com/token`. Using it is against Google's
  terms; Thomas chose it knowingly (29 Nov 2026). A 403 TOS_VIOLATION or 412 "suspended" answer is a hard stop that is shown, never retried.
- One credential per (identity, provider): `<member store>/gemini/<identity>/antigravity.json` with `accessToken`,
  `refreshToken`, `expiresAt` (milliseconds since the epoch), `projectId`, and optional `tier`, `email`, `mintedAt`,
  `refreshedAt`. `projectId` comes from `loadCodeAssist` (`cloudaicompanionProject` as a string or `{id}`). Readers use
  `readGeminiGrant` and `ensureFreshGeminiGrant` (`src/identities/gemini-grant.ts`), never the file directly.
- Refresh: `ensureFreshGeminiGrant(identity, opts)` runs under the identity folder's refresh lock and re-reads the file inside
  it, so a pool, the keep-alive and a 401 never fork the token. Pass `rejectedAccessToken` after a 401: if the stored token
  already differs, no request is sent. The gateway keep-alive (`src/gateway/gemini-renewal.ts`, leader only, every 5 minutes,
  metric `ais_gateway_keepalive_total{provider="gemini"}`, outcomes renewed, fresh, dead, blocked, failed) renews tokens with
  less than 10 minutes left. It skips retired identities and pools (no call, no counter): `src/identities/gemini-eligibility.ts`
  applies the rule of every other provider to one registry, the Gemini account registry (a store row, see gateway.md): a name is usable
  when that registry holds it live, and refused when it holds it retired. A name that the registry does not hold was deleted, so it is
  skipped too while the registry file exists; with no registry file at all nothing is skipped for being unknown. An error in the check skips the renewal. The pass stops between identities on a drain or when the leader lock is lost, and `stop()` awaits it
  before the store hook and the mirror close. Under the lock, a lock lost before the token request refuses the refresh, and a lock
  lost during it never overwrites a newer file unless the answer rotated the refresh token.
- Blocked account: a 403 TOS_VIOLATION or 412 at sign-in or at refresh writes `login-blocked.json` (`at`, `code`, `httpStatus`,
  `suspended`; no token). While it stands, the keep-alive makes no call for the identity and the console shows "blocked by Google"
  with the time. A sign-in whose grant is minted after `at` ends it with no deletion (so it also holds across the store sync).
  The gateway needs `AIS_GEMINI_OAUTH_CLIENT_ID` and `AIS_GEMINI_OAUTH_CLIENT_SECRET` (or the config file) on its own pods: without
  them the keep-alive fails every pass and the console shows the login as expired once the access token is past its expiry.
- Dead login: `invalid_grant` writes `login-revoked.json` bound to the refresh token's fingerprint. Nothing refreshes that
  token again (`login_dead`), and the console shows the row as expired with a sign-in action. A new sign-in has another
  token, so the marker ends at once. Other failures (network, 5xx) mark nothing.
- The OAuth client id and secret come from the deployment (`AIS_GEMINI_OAUTH_CLIENT_ID`, `AIS_GEMINI_OAUTH_CLIENT_SECRET`, or
  `~/.ais/config/gemini-oauth.json`). Never put them in the repository, a fixture or a log. Tests use SYNTHETIC_FIXTURE values.
- The gateway provider "gemini" (gateway.md, "Gemini") adds `gemini` to `GatewayProvider` and reads this grant through
  `readGeminiGrant` and `ensureFreshGeminiGrant` in `CredentialCache`. It keeps no grant type, store or registry of its own, and
  `MEMBER_STORE_TOOLS` stays `claude` and `codex`. The only shared edit of the login is `LocalWriteKind` ("login" added) so the store
  hook can push a refreshed grant.

### Google One AI limits (row 24.424)

Limits for provider "gemini" are real readings from Google (`retrieveUserQuotaSummary`; the 5-hour and weekly windows only, never a per-model window), grouped
provider-first under "Google One AI" (`provider: "google"`), one row per identity, never an estimate and never a zero for a failed
read (a failed read is an `unavailable` row with its reason; a summary that is not read shows a `note`, row 24.440). `ais limits` reads them from the gateway admin only (`--tool=gemini`).
Purchased GOOGLE_ONE_AI credits are the reset analogue: drawn only when the owner setting file (`enabledCreditTypes`; host:
`~/.ais/config/gateway-gemini.json`, cluster pod: a ConfigMap file named by `AIS_GATEWAY_GEMINI_SETTINGS`) allows it, off by default; the balance from `remainingCredits` shows as extra usage. The auto-reset machinery
(spend a credit, read again) does not fit, because Google has no spend call. Details: gateway.md, "Gemini".

### Price every model by its vendor (owner rule, 5 December 2026)

Every request is priced at the API per-token list price of the VENDOR that owns the model, whatever plan or route served it (OpenCode Go,
Kimi for Coding, the Z.ai coding plan, a subscription). Cost columns are ESTIMATES at API list price. REAL spend (`realCost`) stays in its own
column and never mixes with them. The rules:

- Vendor of a model, not of the route: `kimi-*` is Moonshot, `grok-*` is xAI, `glm-*` is Z.ai, `qwen*` is Alibaba, `deepseek-*` is
  DeepSeek. `kimi-k3.1-pro` served by OpenCode Go uses the Moonshot price.
  OpenCode Go allowance rates for `glm-5.2`, `glm-5.3` and `glm-5.3-flash` equal the Z.ai rates. [OpenCode Go in the gateway guide](gateway.md#per-provider-notes)
- **Dynamic multi-source pricing enumeration (`src/identities/model-price-source.ts`, `src/server/pricing-snapshot.ts`).**
  Do not add new hardcoded per-model prices. At runtime, `ModelPriceSource` and the HA snapshot reader fetch three public
  catalogues in parallel (`Promise.allSettled`, once every 24 hours, 1 hour retry on total failure):
  1. LiteLLM (`MODEL_PRICES_URL`): bare ids and first-party vendor prefixes (`anthropic/`, `openai/`, `gemini/`, `xai/`,
     `moonshot/`, `zai/`, `zhipu/`, `zhipuai/`, `dashscope/`, `deepseek/`, `minimax/`, `mistral/`, `cohere/`), resolving
     `alias_of` chains (cycle-protected, e.g. `gemini/gemini-4-helium` -> `gemini/gemini-helium`), `image_generation`
     modality rates, and separate Bedrock regional entries (`parseLitellmBedrockPrices`).
  2. models.dev (`MODELS_DEV_URL`): first-party vendor buckets (`anthropic`, `openai`, `google`, `xai`, `moonshotai`, `zai`,
     `zhipuai`, `alibaba`, `deepseek`, `minimax`, `mistral`, `meta`), `amazon-bedrock`, and `opencode-go`.
  3. OpenCode Go live catalogue (`OPENCODE_GO_MODELS_URL`): nested `cost.text` rates (including object `cache.write` tiers).
  Priority is `litellm` > `models-dev` (first-party) > `opencode-go` > `models-dev` (`opencode-go`); a non-zero price
  always beats a `$0` placeholder. Dynamic lookups run first for chat, Bedrock (`lookupBedrock`), and OpenCode Go
  (`lookupOpencode`). `normaliseChatModelId` strips dated stamps, `[1m]`/`-latest`/`-free`/`:free`/`:global`, and chained
  Gemini effort/tier/thinking/control suffixes when the unsuffixed model has a price. Models with no dynamic price and no
  offline fallback stay `unpriced` honestly. `PricingSource` reports `"litellm" | "models-dev" | "opencode-go" | "fallback" | "alias" | "unpriced"`.
- The legacy offline fallback table (`VENDOR_PRICE_ROWS`, `ZAI_MODEL_PRICES`, `OPENCODE_GO_MODEL_PRICES`,
  `AWS_BEDROCK_MODEL_PRICES`) stays only for offline unit tests and static Crush config generation (`zai-auth.ts`).
  Each row has vendor, source and the date it was read. `MODEL_PRICE_ALIASES` holds structural client names that the vendor
  does not list. Each alias has a reason, and the owner confirms it.
- A Claude name sent to the Z.ai or Kimi route is what the client sent, not what ran (`ROUTE_MODEL_ALIASES`, `routeUpstreamModel`). The
  gateway forwards the body unchanged, so the route maps the name. Z.ai maps it to a GLM model (default GLM-5.3-Flash on
  docs.z.ai/devpack/tool/claude; the same page sample uses glm-5.4 for sonnet and opus). The Z.ai estimate applies to the
  Opus, Sonnet and Haiku aliases. The Kimi coding endpoint serves `kimi-for-coding`.
  These names never price as Anthropic. The real model of one past request is NOT in our logs and is not proven. A sonnet or opus name may map to
  `glm-5.4` (about 9 times dearer than `glm-5.3-flash`), so the cost of these requests is a LOWER BOUND.
- Image models bill mostly image tokens and the ledger does not split tokens by modality, so `gemini-3.1-flash-image` uses the image output rate
  (60) and `gpt-image-2` uses the image input rate (8), cached image input 2 and image output 30 (litellm keys, read 5 Dec 2026).
- `estimateCost` (`src/gateway/usage.ts`) is the one cost function. A stored row with tokens and no cost is priced from tokens at read time
  (`priceNullCostGroup`) and, for the project rollup, by `backfillNullCosts` (`src/gateway/cost-backfill-pg.ts`, called by `store.backfillCosts` in the rollup tick of `serve.ts`).
  It writes `est_cost_usd` for NULL rows only (a zero cost is a cost and stays). Work is cut into 7-day windows, 2 windows per tick, each one
  transaction with `SET LOCAL statement_timeout` and `lock_timeout`, every statement bounded by `ts`. One full pass runs from the oldest
  ledger row and also runs a one-off repricing (only rows whose stored cost is above zero, so a zero cost stays; Kimi rows with a Claude name, a `vendor/claude-` prefix included, to the `kimi-for-coding` price, Z.ai `glm-5.3-flash` rows from the
  old rate to the new one; never Anthropic or Bedrock rows). The hourly wide tick then re-runs the last 3 days, for rows that old pods write
  during a rolling update. It waits for the LiteLLM table and goes ahead after 3 skipped ticks. After a change it rewinds BOTH the project and
  the tool rollup to the day before the oldest changed row. Count what the repricing touches with:
  `SELECT provider, count(*) FROM gateway_usage WHERE status='ok' AND est_cost_usd > 0 AND ((provider='kimi' AND (lower(model) LIKE 'claude-%' OR lower(model) LIKE '%/claude-%')) OR (provider='zai' AND lower(model)='glm-5.3-flash')) GROUP BY 1`.
- The Pricing page and `GET /api/pricing` give every row a `vendor` and a `note`. The "have no price" note of the Usage ledger names the
  models. It shows only when a request has no price.
- `test/gateway/price-every-model.test.ts` lists the (provider, model) pairs seen in usage. It fails when one has no price. Add a new
  pair to its list when a gateway or host reports a new model.

## Gateway login source (owner rule, 7 Dec 2026)

The gateway and console servers read logins from the gateway database only. They never read or sync `~/.claude`, `~/.codex`,
`~/.gemini` or any other host login file on their own: no startup import, no timed import, no file store mode
(`gateway.md`, "Credential store and replicas"). The only importer of host files is the operator command
`ais gateway store import`, which writes a `backup` row (before the replace) for each row it replaces. The host profile-sync daemon
(`ais gateway store sync`) never imports. TRANSITIONAL EXCEPTION: its mirror still writes the database to the host files and pushes a
FRESHER host login, because host CLIs (grok, kimi, pi, zai, opencode) refresh their own login and blocking that would fork their tokens.
Follow-up: remove it when no host CLI refreshes its own login (`gateway.md`, "Host files").
