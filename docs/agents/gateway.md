# AI Gateway: giving an app AI access

_Read before wiring a cluster app to a provider, or before touching `src/cli/gateway/`._

## When to use it

Use the gateway when a cluster app needs to call a provider that AIS already holds a
subscription login for (Claude, Codex, Kimi, Grok, Z.AI, OpenCode Go, Google One AI Ultra). The
app keeps the provider's real SDK and changes only its base URL and API key. AIS
swaps in the live login and refreshes it, so one refresh in AIS fixes every app, and
every request is recorded against the app that made it. Do not copy provider
credentials into an app.

## The one command

Run it from a host that has `kubectl` access to the app's namespace. The admin
endpoint and token are read from `~/.secrets` (`AIS_GATEWAY_ADMIN_URL`,
`AIS_GATEWAY_ADMIN_TOKEN`, plus `AIS_GATEWAY_PROXY_URL`, the public proxy base). The base may carry a path prefix
(for example `https://gw.example.com/gateway`); clients append `/<app>/...` and
`/browser/...` to it unchanged. There is no built-in default: when it is unset
the CLI asks for it.

```sh
ais gateway app add billing --namespace=shop --provider=claude --pool
```

Flags use the `--flag=value` form.

`add` registers the app with the admin API, mints its token, applies Secret
`ais-gateway-<app>` into `--namespace` (keys `AIS_GATEWAY_URL`,
`AIS_GATEWAY_USERNAME`, `AIS_GATEWAY_TOKEN`) with your kube context, and stores the
token in `~/.secrets` as `AIS_GATEWAY_APP_<NAME_UPPER_SNAKE>_TOKEN` (after a
`~/.secrets.bak.<epoch>` backup, mode 0600). The token is printed once and is never
passed to `kubectl` on the command line (the manifest goes through stdin). The
Secret is created out of band, not through GitOps; mount it in the app's manifests
with `envFrom` / `secretKeyRef`.

`--url=<base>` overrides `AIS_GATEWAY_PROXY_URL` for one run.

Other commands:

```sh
ais gateway app list | show <name> | update <name> [flags] | rotate <name> | revoke <name>
ais gateway usage [--app=billing] [--provider=claude] [--days=7] [--json]
ais gateway usage sessions [--session=<id,id>] [--prefix=<text>] [--days=7] [--limit=50] [--json]
ais gateway usage-history import [--snapshot=<path>] [--zone=<IANA zone>] [--batch-size=500] [--dry-run] [--verify-only]
```

`usage-history import` copies the host usage history into the gateway database
(table `gateway_usage_history`, admin `POST` and `GET /usage/history`). It reads
the host snapshot and never changes it. Host results labelled `ais-gateway` are
skipped, because the gateway ledger holds that traffic already. It imports three
sources. Never add them together:
- `host-snapshot-models`: per identity and model, all time, every provider.
- `host-snapshot-daily`: per identity and day, cost and tokens, where the host holds day splits.
- `host-snapshot-daily-tokens`: per identity and day, tokens only (cost 0 means unknown), for results without day costs.

Every row carries a `generation` (the snapshot's `aggregateGeneratedAt`), the
first and last day of its host result, and the `zone` that buckets the days. A
reader uses the days to trim the overlap with the ledger. Reimporting a generation
updates supplied keys when counters and coverage hold. The audit keeps prior values and rejected versions.
An identical reimport adds no audit row. A newer snapshot adds a generation. `GET /usage/history` needs `source`, reads
the `latest` generation by default (`generation=<ISO instant>` for another), and
treats `since` and `until` as inclusive days (YYYY-MM-DD). The command reads back
only the sources and the generation it imported. It prints host cost against
gateway cost per provider and identity, and exits non-zero when a cost differs by
more than $1 or a token count differs. A host report total that differs from the
sum of its entries is a warning only.

The console (`ais web`) has a Gateway page with the same list, edit (reserve,
models, daily cap; it can also clear them), rotate and revoke. Its rotate calls the CLI's own
`rotateApp`, so the Secret and `~/.secrets` on the console host are updated as
`ais gateway app rotate` does, and the new token is shown once. Existing
tokens cannot be shown: the gateway keeps only prefixes and hashes.

## Pinned or pool

- `--identity=<id>` pins the app to one AIS identity. Use it when the app needs one
  specific account.
- `--pool` lets the gateway pick among the provider's swap pool members by headroom. The
  members are the allowed accounts of the provider's swap pools in the registry (the pool
  `ais swap` and the Identities page show), never every login the gateway holds: an account
  kept for its own threads (a pinned `t3-claude-<id>` app) stays out unless a swap pool
  lists it. A registry with no swap pool uses every real login that is not retired.
  The app follows the live pool: a new member is used at once. There is no member list, and
  `--identities` and `target.identities` are refused (admin API 400: "pool apps follow
  the live pool; member lists are not accepted"). An old stored list is ignored.
  Prefer the pool unless there is a reason to pin.
- The two are mutually exclusive, and one of them is required.
- `--style=anthropic|openai` is required for `kimi` and `zai`, which offer both API
  styles. Other providers have one style and it is filled in for you.

## Caps and reserve

- `--daily-tokens=N` caps the app's tokens per day.
- `--reserve=N` (1 to 100, default 100) is the share of an identity's limit that apps
  may use, keeping the rest for people working in AIS directly. The default is 100:
  no app is refused before the provider itself says the account is full. Set a lower
  value only for an app that must leave headroom for others.
- `--models=id,id` restricts which models the app may request. Each entry is an
  exact model id, as the request body names it; globs and prefixes are not matched.

The admin API owns validation; its reason is shown when a value is refused.

`update` merges your flags over the current app. It cannot clear a field (such as
`--models` or a cap), and it does not move the Secret to another namespace. To do
either, `add` a new app under a new name and `revoke` the old one. A revoked name cannot be reused.

## Banned models (`src/gateway/banned-models.ts`)

The gateway enforces a gateway-wide banned-model policy (`BANNED_GATEWAY_MODELS`: `gemini-4-hydrogen` and `gemini-flash-worker-agy`)
at the proxy boundary before any upstream request is sent.

- **Normalisation:** `bannedGatewayModel` trims and lowercases the requested model id, strips leading `models/`, `google/`, and
  `publishers/google/models/` prefixes, and matches a banned id at a delimiter (`-`, `:`, `/`, `@`, or end-of-string). Suffix variants
  such as `-high`, `-tiered-high`, `-latest`, `-preview`, `-001`, `-free`, and `:free` are blocked without matching allowed models
  such as `gemini-4-neon` or `gemini-helium`.
- **HTTP and Live rejection:** HTTP inference requests for a banned model fail closed before upstream with HTTP `403`,
  `x-ais-gateway-error: banned_model`, ledger rejection reason `banned_model`, and `ais_gateway_rejections_total{app,reason="banned_model"}`.
  Gemini Live WebSocket setup messages for a banned model close with code `1008` and reason `banned_model`.
- **Large streamed Gemini bodies (>32 MiB):** Streamed model-bearing Gemini requests extract any leading top-level `model` from
  `body.head` before upstream. If the leading model is banned, the gateway returns `403 banned_model` with zero upstream calls. If a
  streamed model-bearing Gemini request has no verifiable top-level `model` in `body.head` (for example, `model` placed after a >32 MiB
  payload), the gateway fails closed with `413` (`body_too_large`) before upstream contact. As defence in depth, `rewriteGeminiBody`
  and `onModel` also fault mid-stream before the closing `}` if a later duplicate `model` key names a banned model.
- **Model lists and `models-check`:** `GET /models` (`models-union.ts`) strips banned models from list responses and returns `404` on
  single-model lookups for banned ids. `runModelsCheck` (`models-check.ts`) excludes banned upstream ids from `missing` and surfaces
  them in `banned`, so Gemini apps stay `verdict: "match"` with zero false mismatches.

## Out of capacity

When every allowed pool member is over its limit or reserve (or a pinned member is), claude and codex apps answer
in the provider's own limit shape, so the CLI shows its built-in limit message and resets. This applies to model
calls. A model list is never refused by the reserve (see "Extra routes" below).

- claude: `429` with a `rate_limit_error` body and the `anthropic-ratelimit-unified-*` headers (status `rejected`,
  reset in epoch seconds, representative claim, 5h and 7d families) plus `retry-after`.
- codex: `429` with `error.type` `usage_limit_reached`, `resets_at` and `resets_in_seconds`, plus `x-codex-primary-*`
  and `x-codex-secondary-*` headers.

A pool switches members when an answer confirms subscription usage exhaustion or a non-quota burst HTTP 429 (such as Codex `route_rate_limit_exceeded`). It tries each eligible member for the requested model.
When every member confirms subscription exhaustion, the gateway returns one native limit answer with the earliest known reset. Usage readings count only when current and valid.
A non-quota burst 429 places only a short shared burst hold (`Retry-After`, capped at 60 s, default 15 s) on that member, never marks subscription exhaustion, never triggers auto-reset or usage refreshes, fails over immediately to the next eligible member (`ais_gateway_failovers_total{reason="burst_rate_limit"}`), and waits via `waitForShortHold` when every eligible member is briefly burst-held.
For Codex pool requests, an HTTP 400 whose body reports the requested top-level `model` as unsupported (matching `param === "model"` or naming the requested model alongside a Codex model-unsupported phrase, `model_not_found`, `unsupported_model`, or `does not have access to model`) places a bounded model-scoped hold (`UNSUPPORTED_MODEL_HOLD_MS`, 10 minutes; model name capped at 300 chars and 256 active entries) on that member for that model only and fails over immediately (`ais_gateway_failovers_total{reason="unsupported_model"}`). Other models keep using that member, normal validation 400s (including non-model Codex errors like unsupported tools/parameters or nested params such as `tools[0].model`) return immediately without failover or hold, pinned apps return the 400 directly, and when every member is held for `unsupported_model` the gateway probes one member (oldest hold first) so plan upgrades recover immediately while still returning 400 if rejected (never 429 or an infinite loop). Codex pool selection also excludes only members whose cached `GET /models` list (`models-cache.ts`) is present and lacks the requested model—leaving members with unread lists eligible and keeping pinned session members unless their own cached list lacks the model—and falls back cleanly so a stale cache never blocks a valid model. Provider parity: Gemini already handles model-not-found via `retryGeminiTransient404` / `isGeminiModelNotFound`; other pool providers expose a uniform model catalogue across members rather than tier-divergent ChatGPT OAuth accounts.
A payment error, invalid request or authentication error is not proof of subscription exhaustion. The gateway returns that provider answer intact.
A pinned app also passes provider errors through unchanged. Other providers use their native error shape when available, or a gateway limit answer with the known reset.

The gateway returns non-429 provider errors intact, including HTTP 500, 502, 503, 504 and 529 answers, plus SSE `overloaded_error` and `api_error` events. It does not replay a request after those answers. A provider quota or burst-429 error may switch only before the gateway emits answer or tool effects. A request whose upstream response body fails before the gateway receives a response can still retry another member. File uploads, message batches and other create calls never replay. Each failover counts in `ais_gateway_failovers_total{reason}` and writes one `failover` log line.

Answers the gateway builds itself carry `x-ais-gateway-error: <reason>`, and their message starts with `AIS gateway: `
(limit answers keep their `You've hit your ... limit` opening and name the gateway inside the brackets). They never use
status 529 or `overloaded_error`: those belong to the provider. Answers that pass through from a provider carry
`x-ais-gateway-upstream: <provider>`.

### Full Claude pools and short holds

No custom "members held" error (owner rule, 2 Dec 2026). The gateway never answers with a message that says a pool member is
"held" or "briefly held" (the old `pool_members_held` reason). A member that meets a rate limit is skipped and the next eligible
member gets the request. When no member can serve it:
- A member answered with a 429 in this request, a member would be free if the short holds were ignored, and none of the pool is
  quota-exhausted: the provider's own 429 reaches the client as it is (Claude, Codex and other pools). A Gemini pool answers with
  the standard rate limit text and the real reset, because a soft refusal can carry a quota body that the gateway downgraded.
- The pool was refused before any upstream call, and a member would be free if the short holds were ignored: the generic limit
  answer (`genericLimitResponse` with kind `rate`) for every provider, with the real end of the hold as its reset, plus
  `retry-after`. The gateway never builds a provider-native usage answer for a short hold (no `five_hour` claim, no
  `5h-utilization`, no `usage_limit_reached`), because a short hold is not a usage limit. The text keeps the form
  `You've hit your rate limit (...). Resets at <ISO>.` that clients and the ACP relay read.

Owner rule: the gateway is a proxy, not a harness. Full Claude pools do not open a synthetic `200 text/event-stream` hold stream
and do not cap `retry-after` at 55 s. When every eligible Claude pool member is at its reserve or quota limit, the gateway returns
HTTP `429` in Anthropic's native limit shape (`anthropicLimitResponse` with `anthropic-ratelimit-unified-*` headers, the real
`retry-after` in seconds, and `You've hit your ... limit (...). Resets at <ISO>Z.`). Claude Code and T3 Code read the reset time
and resume at reset, just like other pools. Pool member switching and retry on another member with headroom stay active.
Tests: `test/gateway/pool-hold.test.ts`.

### Pool headroom metric

`ais_gateway_pool_members_with_headroom{provider,threshold="0.9"}` counts pool members whose weekly use is below 90%
(the fullest weekly window that applies to every model). `ais_gateway_pool_members_with_reading{provider}` counts the
members that have a weekly figure, so a missing reading never counts as headroom. Neither carries a member name. Each
replica sets them every 60 s from the shared usage readings, with the other gateway gauges, and the cluster's scrape of
`/metrics` takes them into VictoriaMetrics. The .cluster alert fires when the claude figure is under 2 for 15 minutes.

### Pool session affinity (`src/gateway/affinity.ts`)

Owner rule (5 Dec 2026, final): each conversation stays on its own account until that account cannot serve it. Then it moves to
another account and stays there. How many conversations share one account does not matter. There is NO balancing move: a
conversation never leaves a working account because another account has more headroom. A new conversation (no pin yet, or whose
pinned member cannot serve) round-robins across eligible pool members with headroom below the reserve (starting from the least-used
member), so concurrent new sessions spread across accounts instead of hitting one member's burst rate limit.

Why: the prompt cache is per account (Gemini: per Code Assist project of the member). When a conversation hops between members, each
hop misses the cache and costs quota. `pickIdentity` chooses the least-used member for every request, so two members with close
readings swap places many times per hour.

Rules:

- Only pool apps, only requests that carry an id known to name ONE conversation (`session-key.ts`): a header id
  (`x-claude-code-session-id`, `session-id`, `x-opencode-session-id`, `x-opencode-session`, `x-grok-conv-id`, `x-session-id`), or a body id (Claude
  `metadata.user_id`, Gemini `request.sessionId`). The tail of the body (last 4 KB) is searched for all id fields, in this order: the
  `session_id` or legacy `_session_` suffix inside `metadata.user_id`, the last plain `session_id`, the last `request.sessionId`, and
  `prompt_cache_key`. For Claude, the tail must contain the full top-level `metadata` object. Its direct `user_id` field must be a string.
  The scan skips an incomplete string at the start of the tail.
  A plain field counts only at the top level or one level in (`request.session_id`): a field
  deeper (a tool input or function call that the model wrote) never replaces the real id. Such a field, and a quoted copy in message text,
  are the last choice and are marked `quoted`; for Gemini a `quoted` result makes the gateway parse the whole body for `request.sessionId`.
  The ledger uses the same choice. A body `prompt_cache_key` counts for Codex only: the client chooses it, and for
  Grok, Kimi, Z.AI, SubQ and OpenCode it can be one value per user or project, so all new conversations of that user would take
  an old pin. An escaped `session_id` that sits in message text (not in `metadata.user_id`) is ignored too. The ledger still records
  both keys. A request with no usable id goes through the normal pick. The gateway never derives
  a key. Side calls (lists, search, speech) never use affinity.
- "Cannot serve" is the test that `pickIdentity` applies to every member. The pin is checked by the same function: the pinned member
  stays only when it is a live pool member, not logged out, not in the held or exhausted list (quota hold, rate hold, credential hold,
  model capacity), and its figure for the request model is under the app reserve, or credits cover a full
  Gemini window, or it has no fresh figure and no other member has a known figure below the reserve. A member with a stale or
  missing figure (for Claude a stale reading often means a 429) yields to a member that has room. The pre-send recheck and the
  failover paths are unchanged.
- Failover inside one request keeps its old behaviour (same picks, same holds). The member that finally served becomes the pin.
- The pin is written only when a member has served the request (a 2xx answer has started). A refused or failed request never moves a
  pin. The pin is the member name as the pool lists it (`servedBy`). The ledger row names `canon(servedBy)`: the same name, because
  the pool lists canonical names. A 200 answer whose body later fails (`stream_error`) still pins: the member did answer, and waiting
  for the end of a stream would leave parallel requests of one session unpinned.
- A full member (100% or more) is not "able to serve" while another member is below the reserve. The normal pick spends credits (Gemini) or
  `allowFull` only when no member has plan room, and so does a preferred member. A full pinned member stays only when no other member has room.
- The pin lives 6 hours after the last served request (sliding). `AIS_GATEWAY_AFFINITY_TTL_MINUTES` (default 360) sets it.
- Affinity never refuses, delays or fails a request. Every call is in `try/catch`. A store read has three results: found, missing (404)
  and error. An error, or no answer within `AIS_GATEWAY_AFFINITY_LOOKUP_MS` (default 20 ms), is `fail_open`: the request uses the
  normal pick and records NOTHING (no store write, no memory write), because the real pin may still stand in the store. A late answer
  is kept in memory. Memory is the fallback only for a pin that this replica already holds.
- The Claude swap pools (`claude-swap-pools.md`) are a separate mechanism and are not touched.

Flags (`codex` is on by default when unset; all other providers are off by default; one per provider; a replica restart reads them):

| Variable | Provider |
|---|---|
| `AIS_GATEWAY_AFFINITY_GEMINI` | gemini (Antigravity, first to enable in production) |
| `AIS_GATEWAY_AFFINITY_CLAUDE` | claude |
| `AIS_GATEWAY_AFFINITY_CODEX` | codex (default on when unset; set `0`, `false`, `off` or `no` to disable) |
| `AIS_GATEWAY_AFFINITY_KIMI` | kimi |
| `AIS_GATEWAY_AFFINITY_ZAI` | zai |
| `AIS_GATEWAY_AFFINITY_SUBQ` | subq |
| `AIS_GATEWAY_AFFINITY_OPENCODE` | opencode |
| `AIS_GATEWAY_AFFINITY_GROK` | grok |
| `AIS_GATEWAY_AFFINITY_BEDROCK` | bedrock |
| `AIS_GATEWAY_AFFINITY_GROKBUILD` | grokbuild |

A flag is on for `1`, `true`, `on` or `yes`; anything else is off. Other variables: `AIS_GATEWAY_AFFINITY_TTL_MINUTES`,
`AIS_GATEWAY_AFFINITY_LOOKUP_MS`, and the optional `AIS_GATEWAY_AFFINITY_SALT` (keys the hash of the shared store key).

Store: memory of each replica (at most 50,000 pins, least recently used first out) in front of the shared HoardDB KV
(`AIS_GATEWAY_KV_URL`, the client of `kv-cache.ts`), prefix `affinity:v1:`. The KV key is a SHA-256 (HMAC with the salt, when set) of
provider, app and session id: the session id never reaches the store in clear text, because a client may put a user name in it. The
value is the member name and the write time. The KV expires it by TTL.

- A memory pin is trusted for 60 s. After that the next lookup answers at once from memory and re-reads the KV in the background, so
  a move made by another replica is adopted. For up to 60 s two replicas can disagree about one session. This is accepted.
- A new or moved pin is written at once (the last write wins). A pin that stays is refreshed in the KV when less than half of the
  stored TTL is left, and only after a read: when the KV holds another member (another replica moved the pin), this replica adopts it and
  writes nothing. A request that went to the pinned member never writes over a newer pin that a background refresh adopted while it ran
  (`record(..., pinned)`): only a member that differs from the pinned one is a move. A pin taken from the KV keeps its stored write time,
  so a replica that starts late in the life of a pin still refreshes it in time. The stored pin lives at least half a TTL (3 h) after the last served request, and the memory pin a full TTL.
- When the preferred member cannot serve, the replica reads the KV once more (within the lookup budget) before it picks, and prefers the
  stored member if that one can serve. A replica with an old copy therefore does not move the session to a third member. This holds
  within the lookup budget only: a KV that is slow or fails gives no stored pin, and the normal pick runs. The read is skipped only when the
  lookup of the same request read the KV less than one lookup budget ago (`readAt`), so a failover request does not pay the budget twice.
  After a wait for a short hold (up to 90 s) the lookup is older, so the KV is read again: another request of the session may have moved
  the pin during the wait.
- A KV that answers slower than the lookup budget still gives a clean miss: the late "missing" answer is kept for 30 s, so the next
  request can pin the session. The marker does not skip the read: each lookup still reads within the budget. A pin that another replica
  wrote in the meantime is found and adopted. Only a read that is late again gives the clean miss. A late read that ends with an error removes the marker, so the lookup after it
  fails open (the request that waited cannot know the read ended in an error).
- The background read of a pin that stays sets its write time from the stored write time (not the larger of the two). A failed write
  therefore does not count as done, and the next served request writes again.
- The KV has no compare-and-swap. Two replicas that pin one new session at the same time write twice: the last write wins, and both
  adopt it within 60 s.
- Without KV configured, each replica keeps its own pins (six replicas, so a client that opens a new connection may land on a replica
  with no pin: that is a new pin, not an error).

Metric: `ais_gateway_pool_affinity_total{app,provider,outcome}`, one outcome per request that used affinity:

- `new`: the session had no pin, and the member that served is now its pin.
- `hit`: the pinned member served.
- `repin`: another member served (the pinned member could not serve, or a failover), and the pin moved.
- `fail_open`: the store read failed or ran out of time, or the record failed. The normal pick ran and no pin was written.

No label holds a session id or a pin. Requests with no key, side calls and a flag that is off count nothing.

Roll out one provider at a time: gemini first, then claude, codex and the rest, each in the `.cluster` gateway values (a values change
and a rollout, not a release). Check after a day: `fail_open` near zero, `hit` far above `repin`, and the member readings of the pool
drifting apart no further than the sessions explain. Roll back: remove the variable (or set it to `0`) and roll out. The KV pins expire
by TTL, and nothing needs repair.

Proof of the gain (compare the same models, the same weekday mix, before and after the flag):

1. Cache-read share per account and model. From the ledger table `gateway_usage`: the sum of `cache_read_tokens` divided by the sum of
   `input_tokens` plus `cache_read_tokens`, grouped by `identity`, `model` and day. For Gemini read the view `gemini_request_ledger_v`
   (columns `account`, `model`, `input_tokens`, `cache_read_tokens`). With affinity the share per account rises towards the
   single-member value (Gemini neon: from about 87% towards 93%). Check that `input_tokens` excludes cache reads for the usage style
   of the provider before you compare providers.
2. Uncached input tokens per served request per model fall (Gemini neon: from about 22k towards 13k).
3. Accounts per session. Group the view by `session_hash` (the md5 of the session key) and count `DISTINCT account`. Without
   affinity a long session shows several accounts. With affinity it shows one, unless a member could not serve. For the other
   providers use `usageBySession` or the console Sessions page.
4. Weighted spend per 1% of the weekly quota falls (the method of the Gemini quota notes).

Tests: `test/gateway/affinity.test.ts` (every provider through the app, the store, the flags, `pickIdentity` with a preferred member).

## Consumer (app group, migration 0029)

A gateway app is one key. The `consumer` field joins the keys of one consumer: `agents-claude`, `agents-codex` and
`agents-gemini` have consumer `agents`; `t3-claude-<identity>` has consumer `t3`. `consumerOf(name)` in
`src/gateway/types.ts` derives it: the name without the first `-<provider>` part and all that follows. `<provider>` is ANY
known provider name (`CONSUMER_PROVIDER_NAMES`: the gateway providers and the removed `ali`), with optional digits, and
it must end the name or be followed by `-`. So `e2e-claude2` gives `e2e`, `headlamp-agent-codex2` gives `headlamp-agent`
and `t3-claude-kimi-<x>` gives `t3`. A match at the start of the name is skipped. A name with no provider part is its own
consumer. Migration `0029_app_consumer.sql` adds a nullable column and backfills it with the first rule (the key's own
provider, no digits). Migration `0030_app_consumer_numbered.sql` moves only the rows whose stored value equals the 0029
result to the new rule's result, so a consumer set by hand stays. It holds the provider list inline: a test fails when the
SQL list and `CONSUMER_PROVIDER_NAMES` differ. A new provider needs a new migration that repeats the move. A null value reads as `consumerOf(...)` (`appConsumer`), so old rows and a replica that is not yet
migrated still work.

- Admin: `GET /apps` returns `consumer`, `defaultConsumer` (the rule's result for the key name, whatever is stored). A pool target stores no name: a pool key follows the live pools of its provider, so the admin row has no pool name. The console (`GET /api/gateway/apps`) adds `pool` from `loadPoolsByProvider`, the source of `GET /api/pools/usage` (for example `agent-pool`), only when the provider has exactly one live pool. `PUT /apps/<name>` accepts an optional `consumer` (1 to 64 characters,
  `[a-z0-9][a-z0-9-]*`). A PUT without it keeps the stored value. `GET /usage` rows carry `consumer`.
- CLI: `ais gateway app add|update --consumer=<group>`. `GatewayAppsEnsurer` sets `agents` for pool apps and `t3` for pin
  apps of new apps (names in `src/t3/instances/plan.ts`). It still never changes an existing app.
- Console: `GET /api/gateway/apps` adds `consumers[]` (usage is the sum of known key figures, null only when all are null). Revoked keys count: the admin `/usage` lists revoked apps, so their tokens and `lastUsedAt` are in the sums.
- Metrics: `ais_gateway_app_info{app,consumer,provider,target} 1` for each active app (`target` is `pool` or `pin`, never an
  identity name). The `app` label of every other series still means the key. Dashboards join with
  `* on(app) group_left(consumer) group by (app, consumer) (ais_gateway_app_info)`. Every replica exports the series for every app, so the `group by` is needed to avoid a duplicate match group. After a consumer change, two series can exist for up to 60 s. A revoked or removed app drops its series at the next 60 s gauge tick.
- Widget panel `gateway-usage`: each row adds the optional `group` (the consumer). The row label stays the key.

## Add, update, rotate and revoke

What each command does to tokens:

- `add` creates a new app and its first token. It is refused for any name that already exists, a revoked
  app included.
- `update` changes settings only. No token changes.
- `rotate` mints a new token and rewrites the Secret and `~/.secrets`. Earlier tokens keep working for an
  overlap window (24 hours by default) so pods can restart onto the new Secret. The admin API takes
  `overlapHours` (0 up to 720) in the body of `POST /apps/<name>/tokens`. With `0` the earlier tokens stop at
  once. `rotate` is refused on a revoked app.
- `revoke` is final. Every token of the app stops working at once, on every replica, and the name can never
  be used again. `add`, `update` (PUT) and `rotate` on a revoked name answer `409` with: `app "<name>" is
  revoked; a revoked app stays revoked and its tokens never work again. Register a new name.`

If `kubectl` fails during `add` or `rotate`, the token is still saved to `~/.secrets`; fix access and
run `rotate`.

Why a revoke holds on every replica: the admin API reads apps and tokens from the database, never from the
replica's own cache, so a replica that has not yet seen a revoke still refuses to change or revive the app.
The database also refuses to update a revoked app or to add a token to it. A revoke sets every token's expiry
to now in the same transaction. Each change sends a PostgreSQL `NOTIFY` on `gateway_apps_changed` with the
app name, and every replica re-reads that app at once. The 15 s full refresh stays as the fallback.

## Automatic apps (owner rule, 29 Nov 2026)

Adding an identity or a pool creates its gateway apps in the same step. No person runs `ais gateway app add` for it.
Agent pods hold no admin token, so the console does it (`src/server/gateway-ensure.ts`, `GatewayAppsEnsurer`). The console
already holds the admin credential and uses the same token delivery as `ais gateway app add` (`deliverToken`: kube Secret
`ais-gateway-<app>` and `~/.secrets`).

- One idempotent pass, `ensureGatewayApps`. `ENSURE_PROVIDERS` is typed `Readonly<Record<GatewayProvider, { style: ApiStyle }>>` and covers all 12 `GATEWAY_PROVIDERS`: `claude`, `codex`, `kimi`, `grok`, `zai`, `opencode`, `gemini`, `subq`, `bedrock`, `grokbuild`, `localllm` and `basalt`. For
  each eligible identity it makes a pin app. For each provider with at least one eligible pool member it makes a pool app.
  `localllm` and `basalt` expose only a pool app while their cluster service is active (`AIS_LOCAL_LLM_URL` / `AIS_BASALT_UPSTREAM`).
  Gemini has no swap pools, so its pool app exists when at least one eligible login exists. An eligible Gemini login is a live entry of the Gemini account registry (see "Gemini account registry").
- Eligible means live (not retired, not a swap pool, not deleted), with a readable login/key, and not dead:
  - `claude`, `codex`: refreshable copy in the member store without a `login-revoked.json` marker for its current refresh token.
  - `kimi`, `grok`: readable, usable OAuth grant (`readEffectiveGrant` locally, or the native credential row in the PostgreSQL store in gateway mode); grants expired without a refresh token are excluded. (`login-revoked.json` markers currently exist only for `claude` and `codex`.)
  - `zai`: literal Z.ai API key in `crush.json` (`readZaiApiKey`, or PostgreSQL store in gateway mode).
  - `opencode`: usable `opencode-go` key (v2 DB, derived `ais-gateway-key.json`, or legacy `auth.json`; PostgreSQL store in gateway mode).
  - `gemini`: non-`blocked`, non-`needs_signin` grant (`src/identities/gemini-eligibility.ts`, or PostgreSQL store in gateway mode).
  - `subq`, `bedrock`, `grokbuild`: stored key row in the member store (or PostgreSQL in gateway mode); `bedrock` requires a valid region, and `grokbuild` requires an unexpired key.
  - `localllm`, `basalt`: enabled by environment (`localLlmEnabled` / `basaltEnabled`).
  In gateway mode, `subq`, `bedrock`, `grokbuild`, `gemini`, `zai`, `kimi`, `grok` and `opencode` read directly from PostgreSQL and are exempt from the local member-store directory check. Saving keys via `/api/auth/subq-key`, `/api/auth/zai-key`, `/api/auth/bedrock-key` or `/api/auth/grokbuild-key` triggers `gatewayEnsure` immediately.
  A pool app needs at least one live, signed-in member; members named by an alias count as the identity they name. The pool
  rule is the one the gateway uses for a pool app (`appPoolMemberNames`, `src/identities/pool/swap-pool.ts`): the allowed
  accounts of the swap pools, and every real login when the registry has no swap pool record at all.
- Aliases: a sign-in trigger and an existing app pinned by an alias are resolved to the identity name before pins are matched.
- Apps are matched by TARGET (provider and pinned identity, or provider and pool), never by name. An app under any other
  name counts. Revoked apps do not count. An existing app is never changed, renamed or revoked.
- Product pool apps (`<product>-<provider>`, owner marker `ais-console-product`, made by `POST /api/gateway/apps/product`, see `docs/agents/console-web.md`) are not part of this design. The ensurer drops them before it matches anything: they never stand in for `agents-<provider>` and never set the owner or namespace of a new app. For a pool target the exact name `agents-<provider>` is checked first; only when it does not exist does the "any name counts" match apply to the other apps. A product that sorts before `agents` (for example `abc`) therefore never hides the `agents-<provider>` namespace move or its "no deliverable token" check. The route is allowed only for products in `AIS_CONSOLE_PRODUCT_APPS` and needs the console bearer in every mode.
- New names follow `src/t3/instances/plan.ts`: pool `agents-<provider>`, pin `t3-<provider>-<identity>`. Style is fixed per
  provider (`claude`/`kimi`/`zai`: `anthropic`, `codex`/`grok`/`opencode`/`subq`/`bedrock`/`localllm`/`basalt`: `openai`, `gemini`: `gemini`, `grokbuild`: `cursor`). Pin app namespace and owner come from `AIS_GATEWAY_APPS_NAMESPACE` and
  `AIS_GATEWAY_APPS_OWNER`, else from the existing apps of the provider.
- Pool apps (`agents-<provider>`) use the namespace `AIS_GATEWAY_POOL_APPS_NAMESPACE`, default `agents`. Agent pods read the kube Secret
  `ais-gateway-agents-<provider>` there. The Secret has the keys `AIS_GATEWAY_URL`, `AIS_GATEWAY_USERNAME` and `AIS_GATEWAY_TOKEN`
  (`writeAppSecret`, `src/cli/gateway/kube-secret.ts`). The kube probe `auth can-i create secrets` runs for that namespace.
- An existing pool app under the standard name with another namespace is moved in each pass. The pass sends a plain `PUT /apps/<name>`
  with the same owner, style and target. Tokens, consumer and creation time stay. The pass moves only the record. It does not copy a
  token into the new namespace, because the console holds no minted token after a restart. A person runs `ais gateway app rotate
  <app>` to deliver the Secret there. Pin apps and pool apps under other names are never moved.
- If a new name is taken by an active app with another target, the pass reports a failure and changes nothing. A revoked app
  under the standard name is final: the failure says so and asks for an app under another name (`ais gateway app add`).
- Create-only write, so two console replicas cannot both create the app and no app made between the read and the write is
  re-pointed: the pass sends `PUT /apps/<name>` with `If-None-Match: *`. The store inserts with `ON CONFLICT DO NOTHING`
  (`GatewayStore.createApp`; the memory and cached stores match) and the route answers 409 when the row exists (revoked too).
  Only the replica that gets 201 mints and delivers the token. A plain `PUT` without the header still updates as before.
- A minted token stays in memory until it is delivered. A failed delivery retries only the step that failed (a failed mint, then
  the kube Secret, then the `~/.secrets` key) and never mints twice. If the kube write worked, the app is never rotated. The
  retry of each app backs off from 1 minute, doubling to 1 hour. The backoff is a floor, not a timer: a retry runs only on a
  pass (the 10-minute timer or a trigger), so the real gap is the next pass at or after the due time. A retry that finds the
  right `~/.secrets` value writes no `.bak` copy.
- Every delivery try first reads the app. A revoked or removed app drops its pending delivery, so a revoke stops the kube and
  `~/.secrets` retries too. Before a mint the app's token list is read again: a token (not a derived instance token) made after
  the delivery began means the mint answer was lost. The console never mints a second token for it. It reports a failure that
  names `ais gateway app rotate <app>`, and the pending entry clears once `~/.secrets` holds a token for the app.
- A restart of the console loses a pending token. The next pass finds the app under its standard name with no deliverable
  token (none, or only expired tokens and derived instance tokens) and an age of at least 5 minutes. It does NOT mint: a mint is a
  rotation (it expires the tokens other holders use for 24 hours), and the create-only PUT does not guard a second mint by another
  replica. It reports a failure that names `ais gateway app rotate <app>` (owner decision of 29 Nov 2026: no atomic mint guard
  in the gateway, so the person rotates). A derived instance token is a token whose prefix starts with `z` AND that has an expiry
  (every instance token has one); a real app token made before 26 Nov with a `z` prefix and no expiry counts as delivered. An
  app under another name is never reported. The lost-mint check compares the prefix of the `~/.secrets` value with the prefixes of the tokens seen
  (never the value); an older token of the app does not clear the report.
- No kube access (a pod with no Role, no kubeconfig, no `kubectl`, or an API that refuses): the pass probes
  `kubectl auth can-i create secrets` once per namespace and pass. In a pod (`KUBERNETES_SERVICE_HOST`) any refusal counts. Elsewhere
  only a "connection refused", missing-config or forbidden text of the probe counts. The Secret write follows the same split: only in a
  pod does a no-kube refusal of the apply (such as Forbidden) skip the Secret. On a host (no `KUBERNETES_SERVICE_HOST`) a Forbidden or any other
  kube failure of the apply is a real failure in `ensureError` and retries with backoff, because a consumer would get no Secret and no error.
  Every kube call of the ensurer carries `--request-timeout=10s`, and `runKubectl` kills the process after 20 s, so a hung API server cannot
  stall the serial queue. In that mode the kube Secret is skipped. T3 pods do not need it: they
  get a per-window token from `POST /apps/<app>/instance-token`. For an app that a T3 instance uses, the console creates the app and
  mints no token (it would be thrown away). The status carries one info note per app (`notes`; `ensureNotes` on
  `GET /api/gateway/apps`), never `ensureError`, and the app is not reported as empty. An app that no T3 instance uses is minted only when the
  secrets file can be written.
- A console with no gateway admin configured does nothing: no `ensureError` and no log line (the explicit route answers 503).
- A member store that is missing in the console's home is reported once as one `ensureError`, not as silence.
- Triggers: after a successful console sign-in (gemini, claude and codex) for that provider and identity, after a pool
  member is added, once at console start-up (one retry after a minute), every 10 minutes, and on demand
  (`POST /api/gateway/apps/ensure`, contract in `docs/API.md`).
- Each created app is logged at info (name, provider, target). Failures are logged and shown on the console
  (`ensureError` on `GET /api/gateway/apps`). Tokens never reach the answer, a log line or an error.

## What the app sets

| Setting | Value |
| --- | --- |
| Base URL | `AIS_GATEWAY_URL` (`<proxy base>/<app>`) |
| API key | `AIS_GATEWAY_TOKEN` |

```python
# Anthropic SDK
import os, anthropic
client = anthropic.Anthropic(base_url=os.environ["AIS_GATEWAY_URL"], api_key=os.environ["AIS_GATEWAY_TOKEN"])

# OpenAI SDK
import os, openai
client = openai.OpenAI(base_url=os.environ["AIS_GATEWAY_URL"], api_key=os.environ["AIS_GATEWAY_TOKEN"])
```

The gateway changes credential headers only. It does not rewrite bodies, with one exception: Kimi file references the
provider itself refuses (see "Kimi uploads the provider marked as failed" below).

## Usage recording

Some Chat Completions providers send usage only when the request sets
`stream_options={"include_usage": true}`. The gateway records usage when the provider sends it.
Anthropic Messages carry usage in `message_delta`. Responses API streams carry it in `response.usage` on completion.

Set `AIS_GATEWAY_STREAM_USAGE_INJECT=1` or `true` on the gateway to request usage for SubQ and Kimi OpenAI Chat Completions streams.
The default is off. The gateway adds `stream_options.include_usage=true` to a buffered JSON request when `stream=true` and the option is absent.
It preserves client values, including `false`. A request above the replay limit passes through without injection.
The provider can then send a final usage chunk with an empty `choices` array. The gateway forwards that chunk as received.

### Durable ledger spool (`src/gateway/ledger-buffer.ts`)

When `spoolDir` is set (`AIS_GATEWAY_LEDGER_SPOOL_DIR` or `~/.ais/state/gateway-ledger-spool`), overflow and shutdown-pending usage rows spill to lexicographically ordered segment files (`seg-<ts>-<seq>.jsonl`, default 1,000 rows per segment) instead of one unbounded file. Permanently rejected DB data-error rows and corrupt spool lines are quarantined to `rejected.jsonl`.

- **Per-batch checkpoints:** Replay claims each `seg-*.jsonl` file by atomically renaming it to `inflight-seg-<ts>-<seq>-<claimTs>-<claimSeq>.jsonl` (carrying its `.ckpt` sidecar across) before reading, so a concurrent process appending late rows to the segment name cannot lose rows on unlink. Replay then streams each file in fixed-size chunks and writes an atomic O(1) sidecar checkpoint (`<file>.ckpt` via `<file>.ckpt.tmp` and `renameSync`) containing the exact byte offset after every committed DB batch. On restart or retry, replay validates the `.ckpt` offset (within file bounds and on a line boundary) and seeks directly to it so committed rows are not re-inserted. If writing `.ckpt` fails, replay stops immediately instead of advancing without durable progress. In-memory `replayedIds` prevents re-inserting that batch on the next retry in the same process, and replay writes the pending prior `.ckpt` before committing any new batch so repeated checkpoint failures never advance past unwritten progress. Corrupt spool lines are quarantined to `rejected.jsonl` only when their covering `.ckpt` write succeeds. A process crash in the narrow window between DB commit and the `.ckpt` write can still repeat up to one batch (500 rows), matching base behaviour. When a file finishes, the buffer unlinks the data file and then its `.ckpt` sidecar. Startup scans count lines from each file's validated `.ckpt` offset onward and remove orphan `.ckpt` and `.ckpt.tmp` files.
- **Legacy compatibility:** Any pre-upgrade `pending.jsonl` is atomically renamed to `inflight-<ts>-<seq>.jsonl` before reading so a shutting-down older process cannot append to `pending.jsonl` during a DB await and lose rows. Legacy `inflight-*.jsonl` files drain in order with the same streaming and `.ckpt` checkpointing before `seg-*.jsonl` segments.
- **Rollback behaviour:** Older gateway versions only read `pending.jsonl` and `inflight-*.jsonl`. Rolling back to an older version leaves `seg-*.jsonl` files (and their `.ckpt` sidecars) untouched on disk until the gateway is rolled forward again.

## Per-provider notes

Subscription endpoints can insist on the request shape of their own CLI. The gateway
is transparent, so an app that does not meet the shape gets the provider's own error
back; meeting it is the app's job.

- **claude** (anthropic style, proven live with the Anthropic SDK): the Claude OAuth login expects Claude Code's identity
  system prompt as the first system block (`You are Claude Code, Anthropic's official
  CLI for Claude.`). Add it to the app's system prompt. The gateway adds the
  `anthropic-beta: oauth-2025-04-20` header and merges the app's own betas.
- **codex** (openai style): a ChatGPT login reaches only the Codex backend, so the
  OpenAI SDK works through the Responses API, not Chat Completions. Proven live
  with the OpenAI SDK, as app-side requirements: send `instructions`, a list-shaped
  `input` (`[{role, content}]`; a bare string gets 400 `Input must be a list`),
  `store: false` and `stream: true` (a plain request gets 400 `Stream must be set
  to true`, so there is no non-streamed call). The SDK's `responses.stream()`
  helper throws on the backend's `response.metadata` event; iterate
  `responses.create({ stream: true })` instead. Known gap: the Codex backend sends
  its SSE without a `content-type` header, so the gateway sniffs the body
  (`event:`, `data:` or `:` first means SSE) so usage is still recorded.
- **kimi** (anthropic or openai): the Kimi Coding endpoint; choose the style that
  matches your SDK. kimi-code (`type = "kimi"`) speaks the OpenAI-style API under `/v1` whatever style the app has.
  The gateway reads Chat Completions usage on `/v1/chat/completions` and `/chat/completions` for either app style.
  The app style still selects the upstream base. The tap reads both JSON responses and SSE streams without requiring request injection.
  [Kimi Code's model list](https://www.kimi.com/code/docs/en/kimi-code/models.html) identifies `k3.1-pro` as K3.1 Pro.
  Kimi Code bills by subscription, so the ledger reports API list-price estimates for its usage.
  The estimate uses Moonshot's API list rates for `kimi-k3.1-pro` in USD per million tokens.
  Input costs $2, output costs $10, and cache reads cost $0.20. Cache writes cost $2 for 5 minutes or $4 for 1 hour.
  The ledger stores one cache-write count, so the estimate uses the default 5-minute rate.
  [Moonshot model pricing](https://platform.kimi.ai/docs/pricing/chat#k3-series-models) (checked 6 December 2026 ICT).
- **grok** (openai style): Chat Completions. The endpoint answers 426 to a caller
  with no Grok CLI version; send the header `x-grok-client-version: 1.0.70` (any
  version from 1.0.13 up). Grok 1.0.79 talks to two upstream hosts
  (`src/gateway/providers/grok.ts`): the chat proxy `https://cli-chat-proxy.grok.com/v1`
  (`GROK_CHAT_PROXY_BASE`, the base of every bare app path) and the xAI API
  `https://api.x.ai/v1` (`GROK_XAI_BASE`). The app path prefix selects the host. See
  "grok, two upstream hosts" under "Extra routes".
- **zai** (anthropic or openai): choose the style that matches your client. The gateway forwards inference by app, never
  by request path (owner rule: it is a proxy to the original APIs, not a custom harness). An Anthropic-style app sends
  inference requests to `https://api.z.ai/api/anthropic`. An OpenAI-style app sends inference requests to
  `https://api.z.ai/api/coding/paas/v4`. The app style also picks the usage tap and the error shape. Model listing is
  the one exception: `GET /models` and `GET /v1/models` of every zai app, either style, go to the OpenAI-compatible list
  (`https://api.z.ai/api/coding/paas/v4/models`, see "Z.ai in T3 Code"). The T3 ACP instance `t3-zai-<x>-acp` runs the
  ZCode CLI (`anthropic-messages`, calling `/v1/messages`, see "Z.ai in T3 Code: the ZCode CLI") and uses an
  Anthropic-style app, as do Claude Code sessions that use Z.AI in Anthropic style (`/v1/messages`, the Claude usage
  routes and the `/api/monitor/*` account calls). Until 30 Nov 2026 the gateway picked the upstream from the request
  path, so the Anthropic-style pool app `agents-zai` served the earlier `glm-acp-agent` instance. That rule
  (`effectiveStyle`, `zaiPathFamily`) is removed: a chat completions POST on an Anthropic-style app now goes to the
  Anthropic base, and Z.AI answers what it answers. Kimi has no such rule: its apps keep one style. Tests:
  `test/gateway/zai-by-app.test.ts`.
  Error envelope in a 200 answer (6 Dec 2026): Z.AI answers some failures with HTTP 200 and a JSON body such as
  `{"code":404,"msg":"Not found","success":false}`. A Chat Completions POST on an Anthropic-style app reaches the Anthropic
  base and gets this answer. The gateway reads a whole JSON answer of up to 64 KiB on a Z.AI inference request. If the body is
  an envelope (`success` is false and `code` is a number), the request is a failure. The ledger row has status
  `upstream_error`, the real code as `httpStatus` (502 if the code is not 400 to 599), the session id and the serving account.
  The client gets an error in the app's own style, with the header `x-ais-gateway-error: upstream_error_envelope`. On an
  Anthropic-style app with a Chat Completions path, the message says that this path needs an OpenAI-style app. Event streams,
  larger JSON bodies and meta calls pass unchanged. The gateway still does not rewrite the path (owner rule above). The
  ZCode client must use an Anthropic-style app, such as `agents-zai`, with `/v1/messages`.
- Session id (ledger `session_key`) and account (`identity`) on every row, for every provider (owner rule, 5 Dec 2026: "track all the
  data we can, including session and account per message, for all providers"). The id is read-only, from these headers: `x-claude-code-session-id`,
  `x-opencode-session-id`, `x-ais-session`, `x-ais-session-id`, `session-id`, `session_id`, `thread-id`, `x-thread-id`, `x-session-id`, `x-opencode-session` and `x-grok-conv-id` (plus `x-request-id` for `grokbuild`; internal `x-ais-session` and `x-ais-session-id` headers are stripped before forwarding upstream); else from the end of a buffered body (`session_id`
  of Claude `metadata.user_id`, then plain `session_id`, then agy's `request.sessionId`, then `prompt_cache_key`, then plain top-level `conversation_id`/`conversationId`); for Gemini, from `geminiBodyMetadata` (buffered) or `geminiHeadMetadata` + `gemini-stream.ts` `onSessionKey` (streamed bodies above `REPLAY_LIMIT_BYTES`): `sessionId`/`session_id`/`conversationId`/`conversation_id` on `request`, top-level, then `metadata`, then `<user_information> Conversation ID:` (linear-time `indexOf` across full text with extracted block capped at 64 KiB), then `userPromptId`/`user_prompt_id` (stripping any `########<turn>` suffix). `prompt_cache_key` is chosen by the client. It may be one value per user or per project, so it can merge several conversations into one session, and it can hold a user name or a user id. The ledger stores it and the console shows it as it is. The gateway reads only a plain top-level/request field (never a copy inside message contents). A value must match the id shape (8 to 128 characters of letters, digits, `.`, `_`, `:`, `-`). No prompt text is stored. Where a client sends no id, the key stays NULL: the gateway never invents one. Live gateway rows with a non-null `session_key` appear as session slices in `/usage/projects/sessions` (`PROJECT_SESSIONS_SQL` in `src/gateway/projects-rollup-pg.ts`); live rows without a `session_key` stay in `totals.other`.

  | Provider (client) | Where the client puts its session id | Read | Ledger `session_key` |
  | --- | --- | --- | --- |
  | claude (Claude Code), also kimi and zai in Anthropic style, bedrock | header `x-claude-code-session-id`; body `metadata.user_id` | header, then body tail | the id |
  | codex | header `session-id`, `thread-id`, `x-thread-id`; body `prompt_cache_key` | header, then body tail | the id |
  | opencode | header `x-opencode-session-id` (v2), or `x-opencode-session` (legacy clients) | conversation header first | the id |
  | grok | header `x-grok-conv-id` | header (added 5 Dec 2026) | the id |
  | grokbuild | header `x-request-id`, `x-ais-session`, `x-session-id` | header | the id |
  | gemini (agy / `v1internal`) | header `x-ais-session` / `session-id`; body `request.sessionId`, `request.session_id`, `conversation_id`, `metadata.*`, `<user_information> Conversation ID:`, `user_prompt_id`/`userPromptId` | header, body tail, whole-body parse, or streamed `gemini-stream.ts` | the id |
  | gemini (Gemini CLI / `v1beta`) | header `x-ais-session` / `session-id`; body `request.session_id`, `conversation_id`, `user_prompt_id` | header, body tail, whole-body parse, or streamed `gemini-stream.ts` | the id |
  | kimi, zai, subq, localllm, basalt (chat clients) | header `x-ais-session` / `thread-id` / `session-id`; body `prompt_cache_key` or `conversation_id` | header, then body tail | the id, else NULL (no client id) |
  | crush (zai CLI), kimi-cli without a cache key | none known | none | NULL (no client id) |

- **Model and `thought_level` telemetry parity (`src/gateway/telemetry-labels.ts`, `src/gateway/metrics.ts`, migration `0088_usage_thought_level.sql`)**:
  - `ais_gateway_requests_total` and `ais_gateway_tokens_total` carry bounded-cardinality `model` and `thought_level` labels across all 12 gateway providers, live/realtime websocket bridges (`gemini-live-bridge.ts`, `realtime-proxy.ts`, which omit `latencyMs` so `ais_gateway_upstream_seconds` is not polluted with zeros), and out-of-band `agy` telemetry (`admin-agy-telemetry.ts`).
  - **Model cardinality guard (`sanitizeMetricModel` + `PrometheusMetrics.modelLabel`)**: trims and lowercases the model name, strips any `models/` prefix and Gemini thinking-level suffix (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`, `-max`), enforces an 80-character limit and `/^[a-z0-9][a-z0-9._:/@-]{0,79}$/`, maps missing/meta models to `"-"`, and collapses invalid strings to `"other"`. Known static priced models from `src/identities/model-pricing.ts` are always permitted without consuming overflow slots. Unknown served models (`status="ok"`) share a 64-slot cap before overflowing to `"other"`; rejected or failed unserved requests (such as 401/403 allowlist rejections or upstream 404 errors) map unknown models directly to `"other"` without consuming a slot.
  - **`thought_level` fixed enum**: `"low" | "medium" | "high" | "xhigh" | "max" | "auto" | "none"` (`DEFAULT_THOUGHT_LEVEL = "none"`).
    - **Gemini**: model suffix (`gemini-4-neon-high` -> model `gemini-4-neon`, `thought_level="high"`), `generationConfig.thinkingConfig.thinkingLevel` / `thinkingBudget` (`-1` maps to `"auto"` for dynamic thinking; `includeThoughts: false` does not disable thinking; read at root or under `request`, buffered or streamed via `gemini-stream.ts`), and Interactions `generation_config.thinking_level`.
    - **Codex / OpenAI / Grok / OpenCode / Kimi / Z.ai / SubQ / LocalLLM / Basalt / GrokBuild**: `reasoning.effort` or `reasoning_effort` (`low`/`medium`/`high`/`xhigh`/`max`).
    - **Claude / Anthropic (and Bedrock / Z.ai / Kimi Anthropic style)**: `output_config.effort`, `thinking.type === "enabled"` (mapped from `budget_tokens`), `thinking.type === "adaptive"` (`"medium"`), or `thinking.type === "disabled"` (`"none"`). Bedrock also inspects `additionalModelRequestFields.thinking` and `reasoningConfig.effort`.
  - **Ledger & pricing**: `gateway_usage.thought_level` (nullable `text`, zero-downtime migration `0088_usage_thought_level.sql`) records the extracted `thought_level` alongside `model`. `src/identities/model-pricing.ts` strips Gemini thinking suffixes during vendor pricing so both base and suffixed names price cleanly with zero unpriced models. Tests: `test/gateway/telemetry-parity.test.ts`.

  The grok header name comes from the owner's report of the client, and agy's field from the agy 1.5.20 capture (`test/gateway/gemini.test.ts`
  envelope). Nothing here calls a live service. Tests: `test/gateway/ledger-session-account.test.ts` (one request per provider and client
  form, a two-member pool whose second member has the headroom).

  Account: `identity` is the pool MEMBER that served the request, never the pool name. A failover or retry records the member that gave the
  final answer (one row). Gemini also writes a status-only row for each member that refused an attempt with a limit or a suspension
  (`noteRefusedAttempt`), with the same session id. A refusal after a member answered the request (a pool left with no headroom after a
  429, a model-capacity refusal) records the LAST member tried (5 Dec 2026; before that it recorded `-`). A refusal before any member was
  tried (no headroom for any member, all logins dead, daily cap, path refused, model lists and served pool answers) keeps `-`, because no
  account served it. The request log line uses the same value, so `"identity":"-"` in the gateway log means that no member served that call.
  A request with none has no session row. The console count of running agents covers it through the request ledger (see
  `console-web.md`, Running agents). That count reads MODEL-route requests only (`GET /usage/models?by=route_kind`). The gateway tags each
  ledger row with `route_kind` (`model`, `account` or `side`; migration `0038_usage_route_kind`). Account calls, model lists and served pool
  answers record `account` or `side` and never make an agent, while model-route refusals with no model name still count. Legacy rows with
  `route_kind` null fall back to the model/token rule.
- Inference and meta requests (owner rule, 5 Dec 2026: "Enumerating model lists shouldn't be an agent session... agents are agents").
  The gateway classifies every request in `record()` (`src/gateway/app.ts`) from its route class:
  - `inference`: a model call (`routeKind` `model`) that produces output for an agent turn. Only inference writes a session key, a ledger
    row (`gateway_usage`), a runaway observation and a Console session count.
  - `meta`: everything else. Model lists (`GET <app>/models`, log reason `opencode:forward` and the like), usage and limit reads,
    served pool answers (`/wham/usage`, `/api/oauth/usage`, profile, `/ais/app`), account forwards (billing, `usages`), `api-key`, `tokenize-text`,
    list, search and speech side calls, Kimi file uploads, `count_tokens` and Gemini `countTokens` (Code Assist and public form),
    Code Assist probes without a model (`loadCodeAssist`, `fetchAvailableModels`, quota reads), unknown GET or HEAD paths, and refused paths.
    An unknown POST path stays `inference` (it may be a model call). Meta calls also skip pool affinity (lookup and record).
    A meta request with a session header still creates no session or ledger row. The `instance-token` admin route bypasses `record()`.
  - App style route (`GET <app>/ais/app`, every provider and every style; `style` is the stored app style: `anthropic`, `openai` or `gemini` (Gemini apps only)). The gateway answers it itself with the app's own bearer token (the
    same auth as every app route). Body: `{"app":"<name>","provider":"<id>","style":"<app style>"}` and nothing else. The header
    `x-ais-app-style` repeats the style. Clients read it instead of guessing the style from the app name. Rules: `routeFor` checks the
    path first (`APP_STYLE_PATH` in `src/gateway/routes.ts`), before every provider table, so no provider forwards it. No vendor API uses
    an `ais/` prefix, so it shadows no vendor path. It never reads a provider login, never calls upstream and never writes a session or
    ledger row (it is `meta`, log `kind:"meta"`). It is not a side call and not under the daily token cap, so a client can always read
    its style. Any other method on that path answers 404. A Gemini app answers `"style":"gemini"` (its stored style). Tests:
    `test/gateway/app-style-route.test.ts`.
  - The one exception is spend: a meta call that the provider billed in tokens (a side call whose answer holds a usage block, such as `tokenize-text`) still writes its row, with no
    session key, so real spend stays complete. Embeddings are inference, not meta.
  - Every request log line has a field `kind` (`inference` or `meta`). Each meta request also adds one count to
    `ais_gateway_meta_requests_total{app,provider,kind}`, where `kind` is the route class: `models_list`, `account`, `serve`, `side`,
    `plain`, `deny` or `other`. `other` covers the meta calls that sit on the model route class: `count_tokens`, Gemini `countTokens`,
    unknown GET and HEAD paths, and the Gemini `path_not_allowed` refusal. The existing request metrics still count every request.
  - Reads of old data: `usageBySession` (the Console sessions and groups) leaves out rows with `route_kind` `side` or `account`, which
    older gateways wrote with the app's fixed session key. Migration `0041_gemini_request_ledger_view_agent_turns` does the same for
    `public.gemini_request_ledger_v` (same columns as 0039). Rows with a NULL route kind stay visible. The usage breakdown by model
    keeps old meta rows until they age out: they are no longer written. Tests: `test/gateway/meta-not-session.test.ts`.
- **bedrock** (anthropic or openai, AWS Bedrock; `src/gateway/providers/bedrock.ts`, added 3 Dec 2026): a gateway-only provider, DB-first, with
  no host file. The credential is a Bedrock API key (`AWS_BEARER_TOKEN_BEDROCK`) sent as `Authorization: Bearer <key>` (a static key,
  `refreshable: false`) and the AWS region it belongs to. One provider serves both endpoints, picked by the style of the app:
  - `openai`: the Mantle endpoint `https://bedrock-mantle.<region>.api.aws/v1` (`/chat/completions`, `/responses`, `/completions`,
    `/embeddings`, `/models`). A leading `/v1` of the client path is dropped, so no `/v1/v1` is sent. `usageStyle(style, rest)` reads `/responses` as the Responses shape and every other path as Chat Completions.
  - `anthropic`: the native runtime `https://bedrock-runtime.<region>.amazonaws.com` (`/model/<id>/converse`, `converse-stream`, `invoke`,
    `invoke-with-response-stream`). Claude Code uses it with `CLAUDE_CODE_USE_BEDROCK=1` and `ANTHROPIC_BEDROCK_BASE_URL` set to the app URL, and an
    AWS SDK with an endpoint override. The model comes from the path (`bedrockModelFromPath`). Usage style `bedrock` reads a Converse body
    (`usage.inputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens`), an Anthropic body (InvokeModel) and the metadata frame of a ConverseStream.
    Streams are AWS event-stream frames (`UsageTap.writeFrames`): each complete frame is read as it arrives, with memory bounded by one frame (a
    length prefix above 1 MiB ends the observation). An `invoke-with-response-stream` frame holds `{"bytes":"<base64>"}`, which wraps one
    Anthropic stream event: `message_start` gives `input_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`, `message_delta`
    the cumulative `output_tokens` and the stop reason. So Claude Code on Bedrock records tokens and cost. The model for pricing stays the Bedrock
    id of the request path, never the short name inside the event.
  - The host comes from the credential's region and from nothing else. `prepare()` builds it after the region matches
    `/^[a-z]{2}-[a-z0-9-]+-\d$/` (`BEDROCK_REGION`, `src/identities/bedrock-key.ts`): a stored value with a dot, slash, `@`, colon, space or
    newline is refused with 502 `invalid_region`, never turned into a URL, and the key reader treats such a file as no login. The static
    `upstreamBase()` is a shape only (`<region>` placeholder). A path outside the style's surface is `path_denied`. A SigV4 client's
    `x-amz-*` signature headers and the session token are stripped: only the Bearer key goes upstream.
  - Model list: both styles read the Mantle list (`GET /models`), asked at the region of each member (`listRequest`), like Z.ai.
  - Credential: `<member store>/bedrock/<identity>/api-key.json` = `{ apiKey, region }`. In gateway mode it is the store row
    `.ais/gateway-members/bedrock/<identity>/api-key.json` (kind `login`, account `bedrock/<identity>`). The account registry is the `derived`
    row `.ais/bedrock/identities.json` (same pattern as SubQ: the console writes it by compare-and-swap, a host never does).
    `loadRegistryFor("bedrock")` lists exactly the registry entries (a retired entry stays listed as retired, its name stays taken), so a
    key folder with no registry entry is never a member. `gatewayDeleteIdentity` and retire purge the key row. The Console
    adds an account (`POST /api/gateway/identities/bedrock`) and sets its key (`POST /api/auth/bedrock-key`). Retiring tombstones the key row. `0035_app_consumer_bedrock` regroups app consumers with `bedrock` in the provider list (same rule as 0034).
  - Pricing: `AWS_BEDROCK_MODEL_PRICES` in `src/identities/model-pricing.ts` (the gateway estimate asks it first for provider `bedrock`).
    Amazon Ergo (`amazon.ergo-1.0`, not "Ergon") is priced at input 1.00, output 3.00, cache read 0.03, cache write 1.25 USD per million
    tokens, also as `global.amazon.ergo-1.0`. The `us.amazon.ergo-1.0` profile has its own row (1.10, 3.30, 0.033, 1.375). The lookup takes
    the full id first, so a regional profile keeps its own rate before the region prefix is stripped.
  - Not yet wired (dated allowlist in `test/provider-contract.test.ts`): a T3 instance kind, limits and a pool adapter.
    Bedrock quotas are AWS service quotas, so there is no per-key window to read. A pool app uses every Bedrock account that holds a key.
  - Limit: a body over the replay cap is refused with 413 (the adapter has `prepare` and no `prepareStream`).
- **grokbuild** (`cursor` style, T3 Grok Build `cursor` driver, `src/gateway/providers/grokbuild.ts`, added 7 Dec 2026): a DB-first gateway provider for T3 0.1.14's `@cursor/sdk` ("Grok Build") driver (`T3_PROVIDER_REGISTRY.grokbuild = null` until T3 instance sync is wired). It is separate from the xAI `grok` provider (which uses the `grok-build` ACP agent). It never translates wire formats and never reads host login files.
  - Upstream hosts: allowlisted REST catalog calls (`GET /v1/models`, `GET /models`, `GET /v1/me`) go to `https://api.cursor.com` with `Authorization: Bearer <apiKey>`. ConnectRPC calls (`/agent.v1.AgentService/*`, `/aiserver.v1.BidiService/BidiAppend`, `/aiserver.v1.ServerConfigService/*`, allowlisted read-only `/aiserver.v1.DashboardService/*` RPCs, and `/aiserver.v1.AnalyticsService/*`) go to `https://api2.cursor.sh` with `Authorization: Bearer <exchangedJwt>`.
  - Token exchange and isolation: client `POST /auth/exchange_user_api_key` is answered by the gateway (`grokbuild-exchange`, meta) with `{ "accessToken": "<presented gateway token>" }`. No real Cursor API key or exchanged JWT leaves the gateway. Inside the gateway, `CredentialCache` exchanges the member's stored API key at `POST https://api2.cursor.sh/auth/exchange_user_api_key` (single-flight, cached until JWT expiry) and re-exchanges on HTTP 401 via `refreshAfter401` with the standard 60 s cooldown. A 401 or 403 from the exchange endpoint marks the member `login-dead`. Cached entries and liveness also honour `apiKeyExpiresAtMs` against the current clock.
  - Security: `POST /aiserver.v1.DashboardService/CreateUserApiKey`, `/auth/poll`, credential-minting paths, and non-allowlisted `DashboardService/*` RPCs return 403. Non-allowlisted `GET /v0/*` and `GET /v1/*` paths return 404. Only explicit read-only endpoints (`GET /v1/models`, `GET /v1/me`, and read-only `DashboardService` status/usage RPCs) pass.
  - Multi-instance T3 routing: T3 0.1.14 reads one process-wide `CURSOR_BACKEND_URL` across all `cursor` instances in a pod. Standard `/<app>/*` URLs work directly (`GET /<app>/ais/app` returns style `cursor`). The gateway also serves `/_grokbuild/*`, which resolves the active `grokbuild` app from the presented Bearer `aisg_...` token so Pool (`agents-grokbuild`) and pinned apps (`t3-grokbuild-dynacom`) share one `CURSOR_BACKEND_URL` with full per-app isolation.
  - Model list cache: `GET /v1/models` and `GET /models` merge `{ items: [...] }` across pool members and use the shared `ModelsListCache` (`grokbuild-models:`, 5 min fresh, 24 h stale-while-revalidate).
  - Headers, streaming and failover: `grokbuild` preserves `x-request-id` (needed to pair HTTP/1.1 `RunSSE` and `BidiAppend`) and forwards Connect frames byte-for-byte. `grokbuild` never refuses a request from a cross-request hold marker, and in-request pool failover stays active for `/agent.v1.AgentService/*` and `/aiserver.v1.BidiService/BidiAppend`. Inference rows record `sessionKey` (from standard session headers, `x-cursor-conversation-id`, or `x-request-id`) and canonical serving `identity`. Model lists, `/v1/me`, `/auth/exchange_user_api_key`, `ServerConfigService`, allowlisted `DashboardService`, and `AnalyticsService` stay `meta`.
  - Credential storage: `.ais/grokbuild/identities.json` (store kind `derived`) and `.ais/gateway-members/grokbuild/<identity>/api-key.json` (store kind `login`). Operators add accounts via `POST /api/gateway/identities/grokbuild` and save keys write-only via `POST /api/auth/grokbuild-key`. Migration `0050_app_consumer_grokbuild` adds `grokbuild` to SQL consumer derivation.
- **opencode** (openai style only): OpenCode Go. The gateway forwards the OpenCode v2 conversation ID from
  `x-opencode-session-id` as `x-opencode-session`. It also accepts a client-supplied `x-opencode-session` when the conversation header is absent.
  OpenCode Go requires `x-opencode-session` for inference. It returns 400 `MissingSessionID` when the header is absent.
  `GET /models` lists the models the plan serves; `glm-5` is
  not one of them.
  The ledger uses these rates to estimate usage against the OpenCode Go subscription allowance.
  Pay-as-you-go prices are separate.
  These estimates also price historical requests with a missing cost.

  | Model | Input | Output | Cache read |
  | --- | ---: | ---: | ---: |
  | `glm-5.2` | $1.40 | $4.40 | $0.26 |
  | `glm-5.3` | $1.40 | $4.40 | $0.26 |
  | `glm-5.3-flash` | $0.15 | $0.50 | $0.03 |

  Rates are USD per million tokens. OpenCode Go lists no cache-write rate.
  The project assumes cache writes use the input rate.
  OpenCode Go lists both 5.3 rates in its model API. [Go model API, checked 6 Dec 2026 ICT](https://opencode.ai/inference/go/v1/models)
  OpenCode Go deprecated `glm-5.2` on 19 November 2026. Its archived pricing page supplies the rate for historical usage.
  [OpenCode Go pricing, 8 Oct 2026](https://github.com/anomalyco/opencode/blob/03146dab56b2c0cec7b6fafd1d8fad2750627256/packages/web/src/content/docs/go.mdx#L167)

- **subq** (openai style only): SubQ, a static API key (3 Dec 2026). See "SubQ (API key)" below.
- **gemini** (gemini style only): the Google One AI Ultra subscription through the Antigravity route. See "Gemini
  (Google One AI Ultra, Antigravity)" below. Risk: this route is the owner's choice and is against Google's terms
  (29 Nov 2026).

### SubQ (API key)

SubQ is the simplest gateway provider: a static API key, no OAuth, no refresh, no CLI of its own, no swap pools.

- **Upstream.** One base, `https://api.subq.ai/v1` (`src/gateway/providers/subq.ts`, allowlisted as `api.subq.ai` in `scripts/identifier-allowlist.ts`).
  The gateway forwards `POST /chat/completions` (streamed SSE or not), `POST /responses`, `GET /models` (a side route, `routes.ts`)
  and `POST /systemone` (Snap decisions) as the client sent them. The credential is `Authorization: Bearer <key>`. The client's own
  credential headers are stripped (`BASE_STRIP_HEADERS`). The optional stream usage flag affects Chat Completions only.
  SubQ Savant takes `temperature` omitted or `1`, and
  the gateway adds none. A 401 from SubQ passes to the client (`refreshable: false`, so `NotRefreshableError`: replace the key).
- **App.** `ais gateway app add <name> --provider=subq (--identity=<name> | --pool)`. The style is `openai` and is filled in. A pool app
  uses every non-retired SubQ login (there are no swap pools, so `appPoolMemberNames` keeps every real login).
- **Automatic apps (3 Dec 2026).** `ENSURE_PROVIDERS` names `subq` (style `openai`). `subqCandidates` (`src/server/gateway-ensure.ts`) lists the
  non-retired accounts of the SubQ registry that hold a stored key: each gets the pin app `t3-subq-<identity>` (consumer `t3`), and the pool app
  `agents-subq` (consumer `agents`) exists while at least one such account exists. Setting a key (`POST /api/auth/subq-key`) triggers the pass for
  that account. Apps are matched by target, never renamed or revoked (same rules as "Automatic apps").
- **T3 Code instance (3 Dec 2026).** `src/t3/instances/plan.ts` plans `t3-subq-<identity>` and `t3-subq-pool` (kind `opencode-subq`) from the
  active SubQ apps. Display names are `<Identity> (SubQ)` and `★ Pool (SubQ)`. The entry is a local `acpRegistry` entry (`source: "local"`,
  `commandPath` = the `opencode` binary of the host shim folder or the pod binary folder, `commandArgs: ["acp"]`, no `agentId`), the same on a
  host and in a pod, with `OPENCODE_CONFIG_DIR` = the instance folder and `XDG_DATA_HOME` = `<folder>/data`. Using `source: "local"` without
  `agentId` prevents T3 Code from sharing the `opencode` model cache between `t3-subq-*` and `t3-opencode-*`. `applyOpencodeSubq` (`sync.ts`)
  writes the folder `opencode.json` (`src/t3/instances/subq.ts`): one provider `subq` (`@ai-sdk/openai-compatible`),
  `enabled_providers: ["subq"]` (so OpenCode's built-in `opencode/*` and `opencode-go/*` models never appear), `baseURL` =
  `<gateway root>/<app>`, `apiKey` = `{file:token}`, and the models `subq-savant-1.4`, `subq-savant-latest`, `subq-snap-1.2`,
  `subq-snap-latest`, each with `temperature: false` (OpenCode then sends no temperature: SubQ Savant takes it omitted or `1`, and nothing here
  overrides that). The default model is `subq/subq-savant-latest`. The token goes to the 0600 file `<folder>/token` only, never to argv, the
  log, `settings.json` or the entry environment. On a host it comes from the app token source (`~/.secrets`), in a pod from
  `POST /apps/<app>/instance-token`. There is no usage twin (`-usage`) and no OpenCode Go login: SubQ publishes no limits. A user key in the
  folder `opencode.json` stays; a file that is not a JSON object fails that instance only and is left unchanged. The audit
  (`FILE_SPECS["opencode-subq"]`, `subqReasons`) checks the `subq` provider of that file and requires `source: "local"`, `commandPath`,
  `commandArgs: ["acp"]`, and no `agentId`.
- **Usage.** The gateway reads Responses usage counters on `/responses` and `/systemone`. It uses Chat Completions counters on `/chat/completions`.
  For streamed Chat Completions, see "Usage recording" for the client option and gateway flag.
  A Chat Completions usage object is read by any counter name (6 Dec 2026): `prompt_tokens` or `input_tokens`, `completion_tokens` or
  `output_tokens`, else `total_tokens` minus the prompt. Counts are cumulative, so a later chunk never lowers the output count. A usage
  object with only an output count is read too. An answer that counts input but no output logs `usage_output_missing` (key names only,
  one per app per window), so a new wire name shows in the gateway log. Tests: `test/gateway/subq-proxy.test.ts`.
  History: the ledger has no byte, body or raw-usage column, and the SubQ OpenCode sessions keep tokens in an
  SQLite store outside the transcript archive (see "Transcript archive" restore rule), and SubQ has no provider export. Rows with output 0
  (5 Dec and earlier) therefore have no per-request source in the database. A restore needs those OpenCode SQLite stores, which are not
  collected. The Kimi restore rebuilds from archived Kimi steps only.
  Cost estimate (`CHAT_MODEL_PRICES`, `src/identities/model-pricing.ts`), USD per million tokens:
  `subq-savant-1.4` and `subq-savant-latest` input 0.10, cache read 0.01, output 0.50; `subq-snap-1.2` and `subq-snap-latest` input 0.04, output 0.
  Snap publishes no cache rate, so a Snap cache read bills at the input rate. An unknown SubQ model is unpriced (never a made-up price).
- **Consumer migration.** `0034_app_consumer_subq` regroups app consumers with `subq` in the provider list (same rule as 0030 and
  `consumerOf`); `test/gateway/consumer.test.ts` keeps the newest consumer migration equal to `CONSUMER_PROVIDER_NAMES`. A later provider adds the next migration.
- **Accounts, DB-first, zero host files.** A SubQ account is an entry of the SubQ registry, the `derived` store row `.ais/subq/identities.json`
  (like the Gemini registry: `aisSubqRegistryPath`, `GATEWAY_EDITABLE_TOOLS`). Its key is the `login` row
  `.ais/gateway-members/subq/<identity>/api-key.json` (account `subq/<identity>`, body `{"apiKey": "..."}`, `src/identities/subq-key.ts`). A replica
  materialises the rows into its home; `loadRegistryFor("subq")` lists the registry entries with their member-store key folder and
  `readCredential` reads the key from it. The console adds the account (`POST /api/gateway/identities/subq`), sets the key
  (`POST /api/auth/subq-key`, write-only) and retires it (`gatewayRetireIdentity` tombstones the key row, so no key stays in the database).
  See `docs/API.md`, "SubQ accounts", and `console-web.md`.
- **CLI.** SubQ ships none: its docs configure OpenCode and VS Code with a custom OpenAI-compatible endpoint. `PROVIDER_CLIS.subq` lists `opencode`
  (the `opencode` shim and `ais upgrade opencode` carry it, and the T3 instance runs it: roles `wrapper` and `t3`). There is no browser client,
  no limits endpoint and no pool entity: each is a dated allowlist row in `test/provider-contract.test.ts` (3 Dec 2026).
- **Tests.** `test/gateway/subq.test.ts` (adapter, key store, credential loader, pricing), `test/gateway/subq-proxy.test.ts` (the proxy: URL, key
  header, untouched body, ledger row and cost), `test/server/subq-gateway.test.ts` (create, set key, retire, unretire, delete; write-only key), `test/t3/instances-subq.test.ts` (plan, host and pod sync, audit),
  `test/server/gateway-ensure.test.ts` (automatic apps).

### Gemini (Google One AI Ultra, Antigravity)

**Google AI Ultra monthly allowance.** The gateway uses [OpenCode PR 70283](https://github.com/anomalyco/opencode/pull/70283) at commit
`e6622724c0d94c13f4928ba7d2ae4c76ede4aa1e`. Install that build at `/opt/ais/usage-opencode/bin/opencode` outside PATH.
Standard agent OpenCode and the OpenCode Go reader use their existing paths.

Normal account polling and manual refresh use the existing gateway `/limits` path.
The console checks managed Gemini accounts every 15 seconds or sooner near expiry. It requests a maximum console cache age of five seconds.
The gateway shares each reading for 45 seconds. On a cold or expired read, Limits waits for OpenCode and verifies the login again.
Proxy selection continues without waiting. Each Ultra read starts an authenticated loopback OpenCode
server with a private, empty profile and an in-memory credential database. On Linux, the gateway refuses to run it if `/etc/opencode`
exists. OpenCode has project config discovery disabled and receives a new home and XDG directories. The gateway removes the profile after
the read. The service process has a deadline and the gateway limits concurrent processes.

The AIS account store remains the source of the OAuth grant. The gateway reads the stored Google subject and access expiry. It passes the
access token and subject through OpenCode's documented `POST /api/credential` API. The OAuth schema requires a refresh string, which AIS
sets to an empty string. AIS supplies no DPoP key. The Google integration needs that key to refresh, so AIS keeps sole ownership of renewal.
Each read requires more than OpenCode's five-minute renewal margin plus the request deadline.

An AIS login without a stored subject needs a new AIS sign-in before the gateway can bind its usage to an account.
The pinned service has no API to recover the user identity of an imported access token.

The gateway checks that the same credential is the only active entry before and after `GET /api/experimental/usage/limits` and verifies
the response location. It checks the AIS login binding again before use. The response contains Google usage data and no account identifier.
Full and compact account cards show the remaining monthly allowance, reset time and model shares. Missing or mismatched data, older grants
without a Google subject and expired readings give an unknown allowance. These figures supply no routing windows or reset credits.

Every Gemini row of the console `GET /limits` also carries `ledger`: the gateway's own requests and tokens for that one login over the last
7 days (`GEMINI_LEDGER_DAYS`), from `usageByIdentity`, filtered to provider `gemini` and that identity. `status` is `ok`, `no-activity` (the
gateway served no request) or `error` (the ledger could not be read or took too long, no count). The ledger is usage, never a quota. Holds
(429) show beside it with their end time. No estimate is made and no login is mixed with another.
The store scan has no provider filter, so the cost is bounded three ways: one shared read stands for `GEMINI_LEDGER_TTL_MS` (60 s) and a read
in flight is joined; a caller waits only for its remaining answer budget (the existing `freshBudgetMs`), and a slower read goes on in the
background and fills the cache; and the T3 quota answer (`/t3/quota`) never reads the ledger. A failed ledger read is not cached.

**Risk note.** Google's terms do not allow this use of a subscription login. The owner chose to build it and to accept
a suspension of the account (29 Nov 2026). The gateway never hides the risk: Google's suspension answer reaches the client as
Google sent it, the member is blocked at once and the pool moves to the next member. Do not call the route stable.

**Pass-through (owner design, 30 Nov 2026, board row 24.453).** The gateway is a proxy to the original API, not a harness of
its own. `agy` runs in its own Google sign-in mode and builds every call itself: the path, the query, the body (the envelope
with `project`, `requestId`, `request`, `model`, `userAgent`, `requestType`), the request id and the `User-Agent`. The gateway
changes two things only: the header `Authorization` (the token of the serving member) and the top-level `project` of the body, wherever it stands
(the project of the serving member, because agy keeps the project of its latest `loadCodeAssist` answer and any pool member can
have given it). Everything else passes unchanged, in both directions. The gateway builds nothing and holds no static model list.
It only reads the answer: the usage tap, the credit balances and the limit errors. These wire facts come from a capture of the
real client (`agy` 1.5.20 in its own Google sign-in mode). The facts of the gateway's own list and summary reads come from
third-party open-source Antigravity clients. None is proven live from this host.

Files: `src/gateway/providers/gemini.ts` (adapter), `gemini-wire.ts` (path logic, the one body change, the read-only answer
readers), `gemini-ua.ts` (the `User-Agent` of the gateway's own list and summary reads), `gemini-settings.ts` (the owner credit setting),
`src/identities/gemini-grant.ts` (the stored grant and its refresh, owned by the console sign-in), usage tap style `gemini` in `usage.ts`, list code in `models-union.ts`.

- **App.** `ais gateway app add <name> --provider=gemini --pool` (or `--identity=`). The style is `gemini` and is filled in.
  A client uses the public Gemini API with the base URL `<proxy>/<app>/v1beta` and the gateway token in `x-goog-api-key`
  (or any header the gateway accepts). `?key=` is never read.
- **T3 Code (owner rule 29 Nov 2026: every T3 provider goes through the gateway with its gateway app token, never direct).** A
  gemini app gives the ACP instance `t3-gemini-pool-acp` (pool app `agents-gemini` or `t3-gemini-pool`) or `t3-gemini-<identity>-acp`
  (pin app `t3-gemini-<identity>`). With `AIS_GATEWAY_AGY_NATIVE_BIN` set it gives the native instance of T3's own `antigravity`
  driver instead, with the same ids and no `-acp` suffix (see "Gemini on T3's `antigravity` driver" below). The ACP instance is made by `ais gateway t3-instances sync` like kimi and zai (`src/t3/instances/plan.ts`, `sync.ts`).
  An ACP entry starts the configured cluster adapter at `<binary-dir>/agy`. The adapter starts the Antigravity CLI in an agent pod.
  **Forms.** A pod always gets the gateway form (see below). The Google form needs a proxy that confines the Google user-info call, and the sync never
  writes a proxy variable, so the sync never writes a Google-form entry (owner rule, 30 Nov 2026). `AIS_GATEWAY_AGY_PASSTHROUGH` no longer selects a form.
  In a pod with the value `1`, the sync ignores it, writes the gateway form and prints one warning line that names the variable (item id
  `AIS_GATEWAY_AGY_PASSTHROUGH`, status `skipped`, no token and no URL). Remove the variable from the deployment.
  A Google-form entry that an earlier run wrote moves to the gateway form and loses its proxy variables when the run succeeds. When the run fails for that id,
  the run removes its proxy variables and sets `enabled: false` (the entry keeps its Google-form arguments but cannot start). That disable is reversible:
  when the entry was enabled, the run writes the marker `<gateway dir>/<id>/.ais-sync-disabled` (mode 0600, no secret). The next successful run for the id
  writes the gateway form with `enabled` true, stages its token as for any enabled entry, deletes the marker after the settings write, and reports `updated`.
  A disable without a marker is the user's: the entry stays disabled, reported `skipped`, with no token file. `--check` writes no marker and removes none.
  If the marker cannot be written, the run still disables the entry and the failed item says so: enable the entry again in T3 after the cause is fixed.
  A gateway-form or native entry on a failed path keeps its enabled state.
  On a host, direct ACP fails with the prerequisite text below and the sync writes no Google-form entry there either. Only unit tests reach the Google-form
  code, through the test-only option `googleForm` (no variable, flag or CLI path sets it).
  The text below describes the argument list of that retired form.
  The Google-form argument order is
  `["acp", "--disable-telemetry", "--cloud_code_endpoint=<proxy>/<app>", "--gemini-dir=<instance folder>"]` (`agyCommandArgs`).
  The endpoint argument is `<gateway root>/<app>` with no trailing slash. The gateway root is the gateway proxy URL of the sync: its
  in-cluster `http://` form in a T3 pod. `--cloud_code_endpoint` points the Code Assist calls
  of agy (`POST /v1internal:<method>`) at the gateway app, which forwards them (see "Pass-through"). `--gemini-dir` moves the login
  file and the settings of agy to `<instance folder>/antigravity-cli/`. agy ignores `GEMINI_HOME` for them. Without the flag it
  reads `<HOME>/.gemini/antigravity-cli/`, where a personal Google login can be. The sync never writes there.
  **Gateway form** (v0.5.144, agy in its own gateway mode, the public Gemini API through the gateway app): a pod without the gate
  keeps it unchanged. `commandArgs` is `["acp"]`; the environment is `GEMINI_HOME=<instance folder>`, `AGY_LLM_GATEWAY_URL=<proxy>/<app>`
  with no key in the entry. The settings file `antigravity-acp/settings.json` selects gateway auth.
  The stage-2 relay authenticates privately. It does not require `AGY_ACP_FORCE_FILE_STORAGE`, which the publisher removes.
  The detail of the sync item names the form (`agy form: google` or `agy form: gateway`).
  The Google form sets `GEMINI_HOME` for the cluster adapter and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` for agy.
  Normal sync removes proxy variable names in any case, including `AIS_AGY_PROXY` and the retired bypass settings.
  It keeps unrelated ACP environment entries. The Google form omits `AGY_LLM_GATEWAY_URL` and `AGY_LLM_GATEWAY_API_KEY`
  because agy uses gateway mode when those variables are present.
  The adapter reads the app from `--cloud_code_endpoint` and the folder from `GEMINI_HOME`. The pod shim writes the placeholder
  with the mounted app token. The long expiry prevents refresh. The gateway holds the Google credentials.
  The Google form clears only the old gateway auth selection. Both ACP forms keep unrelated settings in the instance profile.
  The legacy `.gemini/.env` migration removes only the complete AIS block. It preserves comments and multiline user settings byte for byte.
  If it cannot identify the block, sync and audit report incomplete migration and keep the original file.
  Sync validates the profile and stages all edits before it publishes an entry. A write failure restores the previous profile.
  For gateway-form ACP, sync removes only an AIS-owned placeholder. Unknown login files block the change and remain in place.
  AIS writes no models. The catalogue comes from agy.
  **Direct host ACP requires a verified launcher.** The pinned vendor binary does not provide userinfo confinement on its own.
  Host sync reports the prerequisite and does not create a direct entry. It disables any retained managed direct ACP entry.
  This does not change a running session or remove its history. A host with a supported native adapter can use the native driver.
  `agy` is in `UPGRADE_SPECS` (installer `agy-tarball`, `src/cli/upgrade-agy.ts`): a PINNED release tarball (version, build id and
  SHA-256 in the source; only `linux-x64` has a pin, any other platform fails with a clear row). The tarball holds one executable named
  `antigravity`; it is saved as `agy` in the managed bin folder by a temporary name and an atomic rename. A checksum mismatch unpacks
  nothing. The run re-probes `agy --version` and fails the row unless it reports the pinned version (an exit code alone is no proof).
  `ais upgrade` installs it only when a Gemini T3 instance exists. The installer writes the executable. T3 and the runtime control
  the launch environment. A new agy release needs a new pin in a pull request.
- **Rollout for 24.453 and 130.1118.** Release the agent runtime first. Its in-band authentication path keeps compatibility with older T3.
  Deploy the compatible T3 image with the previous AIS pin. A pod selects gateway-form ACP whatever `AIS_GATEWAY_AGY_PASSTHROUGH` holds (the value `1` only adds a warning).
  The ACP entry uses `/opt/t3-agents/default/agy` and `["acp"]`. The relay authenticates privately over ACP before initialisation.
  T3 0.1.7 only accepts its native sign-in methods in settings. Keep `config.authMethod: "oauth-personal"` for native T3.
  The stage-2 relay must acknowledge the native client's eager request after private gateway authentication.
  The native eager request must never reach agy as a Google login.
  Keep the native launcher path and app bindings. Prove startup, userinfo confinement, and proxy-free child environments on the deployed stack.
  Once a node passes, update `AIS_VERSION` and `AIS_SHA256` in the T3 image build. The cluster pins these in `t3-cluster/Dockerfile`.
  Keep offline or incompatible nodes on their matched runtime and AIS pins until they can follow the same order.
  Run full sync and standalone audit on each upgraded node. Retain the legacy CONNECT deny rules while old sessions drain.
  To roll back to a runtime that requires a proxy, restore its matching AIS pin and configuration before launching new ACP sessions.
  Run the matching sync to restore the legacy ACP settings. Keep the same native IDs and app bindings during the rollout.
- **T3 native drivers (owner rule, 3 Dec 2026).** Never swap a T3 provider off its native driver onto a custom or generic ACP driver without explicit owner approval. Keep every provider on its native T3 driver wherever one exists for feature support and parity. Exception (7 Dec 2026): Grok, whose native driver T3 0.1.14 retired (see "Grok on T3 0.1.14").
- **Gemini by login route (owner decision 13 Dec 2026).** The Gemini logins use two routes: Antigravity (Code Assist) and
  Google AI Ultra (`google-ai-plan`). Google allows the Ultra route for OpenCode, not for agy. So each login runs on the client
  of its own route, and one T3 entry never mixes the two.
  - A gemini pool app has an optional `target.route` (`GeminiPoolRoute` in `src/gateway/types.ts`). The gateway then picks only
    members of that route (`src/gateway/app.ts`). Only a gemini pool app takes a route. A pool app without a route takes every member.
  - The ensurer makes one pool app per route that has a live login: `agents-gemini` (Antigravity) and `agents-gemini-opencode`
    (Ultra). It writes the route on an older route-less `agents-gemini` or `agents-gemini-opencode` (`src/server/gateway-ensure.ts`).
  - Ultra model listing (`GET /<app>/v1beta/models` on `google-ai-plan` members) enumerates models dynamically from
    `GET https://models.dev/api.json` (`src/gateway/providers/gemini.ts`, `mapModelsDevGoogleCatalog` in `src/gateway/gemini-interactions.ts`), unauthenticated and cached across pool members, because Google's `peruserquota` OAuth scope does not grant `ModelService.ListModels`. T3 OpenCode sync
    enumerates models dynamically from `GET <app>/v1beta/models` (`src/t3/instances/gemini-opencode.ts`) with no hardcoded model list.
  - Thought summaries on the translated path (`generateContent`, Google AI Ultra members only): `translateToInteractionsRequest` asks for
    `thinking_summaries: "auto"` on every request, with or without a level. Only `generationConfig.thinkingConfig.includeThoughts: false`
    sends `"none"`. A level goes through when the body (`thinkingLevel`) or the model suffix (`<id>-<level>`) names one. The gateway holds
    no list of levels: Google rejects a level the model does not accept. The Antigravity route is unchanged. The stream translator turns
    each `thought_summary` delta into a `{thought: true, text}` part, which OpenCode shows as reasoning.
  - Effort levels: the Ultra model list carries `aisThinkingLevels` for each model, read from the `reasoning_options` effort values of
    models.dev (a model with none has no field). T3 OpenCode sync writes one `variants` entry per level
    (`{thinkingConfig: {includeThoughts: true, thinkingLevel}}`), so the effort picker offers them. No level list is in the code.
    `fetchGeminiOpencodeModels` in `src/t3/instances/gemini-opencode.ts` reads them (`thinkingLevels`). The default model does not change.
  - `GET /apps` lists `route` on gemini apps: the route of a pool app, or the route of a pin's login. A pin whose route the
    gateway cannot read is listed as `unknown`. The plan then makes nothing for it and keeps its entry as it is (`heldInstanceIds`).
  - Native Interactions API (`POST /<app>/v1beta/interactions`, also `/v1/interactions`). OpenCode 2.6.0 sends the Gemini 4 models
    (and its title requests) to this path with Google's own body (`model`, `input`, `stream`, `store`, `system_instruction`, `tools`).
    The gateway does not translate this body. `prepare` in `src/gateway/providers/gemini.ts` checks that it is one JSON object and sends
    the same bytes to `GEMINI_INTERACTIONS_URL` (`interactions:createPerUserQuota`) with the member OAuth token. `passInteractionsResponse`
    in `src/gateway/gemini-interactions.ts` streams SSE answers back unchanged without buffering. `BodyBudget` and the buffered idle
    timer apply ONLY to non-streamed buffered JSON answers (`passInteractionsResponse` JSON, `translateInteractionsResponse`
    `frame: "json"`, and `transformPublic` JSON in `src/gateway/providers/gemini.ts`), never to streamed SSE or `array` responses
    (where `app.ts`'s pump already enforces the stream idle timeout and records `stream_idle_timeout` + `streamTimeout`, and streamed
    responses keep only per-line `MAX_SSE_EVENT_BYTES` and per-step safety caps rather than a total-stream cap or `BodyBudget`).
    Buffered non-streamed JSON answers reserve incrementally inside the shared `BodyBudget` (`tryReserve`, non-blocking so response
    drains never deadlock queued request-admission `reserve()` waiters), enforce `MAX_JSON_ANSWER_BYTES` (502 `upstream_failure`) and
    `streamIdleTimeoutMs` (504 `stream_idle_timeout`), and cancel the upstream stream + release all reserved bytes + return 503
    `body_budget_exhausted` if the shared budget runs out (unlike request admission in `app.ts`, which queues until headroom frees
    rather than answering 503). Upstream 4xx/5xx error bodies (<= 1 MiB) stay outside `BodyBudget` so a full budget never rewrites
    Google's 429/403 or drops `upstream_suspended`, and usage digests are preserved to `tapWrite` on all post-completion 503s (including
    multi-chunk `readFull` assembled-copy overflows in `providers/gemini.ts`, `passInteractionsResponse`, and
    `translateInteractionsResponse`).
    - The call takes the same model path as every other call: pool member pick, session affinity, short 429 failover, quota holds, the
      native quota refusal when all members are exhausted, the in-flight and project labels, and the ledger. A route-less pool keeps only
      `google-ai-plan` members for this path. A member of the Antigravity route answers 501 `unsupported_interactions_route`.
    - Metering reads a copy of the answer. The last `usage` object (`interaction.status_update` or `interaction.completed`) gives the
      input, output and thought tokens, and each `function_call` step gives a tool call. The model is the `model` of the body. No model
      list is in the code: Google decides which model it serves.
    - Thought summaries (Dec 2026): OpenCode sends no thinking setting until the user picks an effort variant, and Google then returns thought
      parts with empty text. So the gateway adds `generation_config.thinking_summaries: "auto"` to a native body that names no value
      (`withThoughtSummaries`). A value the client set, `"none"` too, stays. Every other member passes unchanged.
    - A body over the replay cap is refused with 413. No other `/interactions` sub-path is open (default deny, 404).
    - Proof: the real `opencode run -m google/gemini-4-neon|gemini-4-carbon|gemini-4-hydrogen` against a local gateway and a fake
      upstream (text turn, tool turn, title request). `test/gateway/gemini-ultra-native-interactions.test.ts` holds the unit proof.
  - Used-up plan allowance (20 Dec 2026, owner rule: a pool that is out shows a usage limit with the resume time, never a provider error).
    When a member's monthly allowance is gone, Google answers HTTP 429, status `RESOURCE_EXHAUSTED`, with only the text
    `You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key ... or wait for it to reset.`
    The gateway log (`gemini_upstream_4xx`, `gemini_refusal`) shows no `ErrorInfo`, no `RetryInfo` and no `google` detail for it, so the body
    names no reset time. Before this change `classifyGeminiError` read it as a burst `rate` refusal, and every pool member refused in turn.
    The client then got Google's raw 429. Measured with the real `opencode` 2.6.0 against a stub that answers this text: it retries without
    end (12 calls in 75 s, "retrying (attempt N)"). Against the new limit text it stops after 3 calls and shows the text as the error.
    - `geminiAllowanceExhausted` (`gemini-wire.ts`) matches the sentence (a period word and `allowance`, never a per-minute text). The
      refusal is then `quota` (log `gemini_refusal` has `allowance: true` and a `shape` of the body: status and detail types, no text).
      The member still holds nothing across requests (rule of 7 Dec 2026): only this request fails over.
    - When every eligible member refused with it, `allowanceAnswer` (`app.ts`) replaces Google's first refusal with `geminiAllowanceRefusal`
      (`gemini-reserve-limit.ts`): 429, `RESOURCE_EXHAUSTED`, the same native quota shape and the same last sentence as the reserve
      refusal (`You've hit your usage limit (Google AI Ultra plan allowance for <model>; resets ...). Resets at <ISO>Z.`), so the ACP relay
      reads it like the Antigravity text. Log `gemini_allowance_refusal`, metric `ais_gateway_rejections_total{reason="allowance"}`.
    - Google's current refusal takes priority. If it omits the reset, use the Ultra usage reader (`opencode-ultra-usage.ts`, OpenCode's own `usage/limits` call, `resetAt`).
      `ultraAllowanceReset` (`gemini-allowance.ts`) takes the EARLIEST reset of the members and only when EVERY member has a future one
      (a member with none can be back at any time). It reads the unwrapped usage source, refreshes a member that has no reset (one read,
      subject to the reader's own deadline), and keeps each reset per replica in `GeminiState` (an observation, never a hold). With no
      reset the answer says `Reset time is unavailable.` and carries no `retry-after`: a time is never guessed.
    - The `gemini_usage_degraded ... timeout` lines were ours. `geminiFreshUsage` waited up to 3 s for a reader that starts OpenCode and takes
      longer, for every request. A member with a cached Ultra reading (or an `unknown` one) now returns at once, and the refresh runs in the
      background. An Ultra reading never gated a request, so no decision changed. Proof: `test/gateway/gemini-ultra-allowance.test.ts`.
    - Not done here: the T3 OpenCode instance shows the error text as the turn error (no relay wraps OpenCode, so no T3 snooze or resume
      from the reset). A follow-up row is the OpenCode ACP agent behind the relay.
  - Context overflow (20 Dec 2026, owner approved). A long session can pass the input window of a Gemini model
    (1,048,576 tokens for the Gemini 4 models). For this fault Google answers only HTTP 400,
    `{"error":{"code":400,"message":"Invalid input received.","status":"INVALID_ARGUMENT"}}`, with no details. The native
    `/interactions` call and the translated `generateContent` call give the same answer, so the conversion is not at fault.
    OpenCode compacts a session only when the error text matches one of its overflow patterns. Google's text matches none,
    so OpenCode never compacts and every later turn fails.
    - The gateway keeps the last prompt token count that Google measured for each conversation, model and app
      (`notePromptTokens` in `src/gateway/gemini-state.ts`). The key is the session key of the request. A success of the Ultra
      route writes it. The map holds 10,000 entries and drops the oldest. It is per replica and is an observation only.
    - The memory is empty after a restart, and another replica can have served the last turn. A session that is already over the
      limit never has a good turn again, so memory alone would never learn its count. When memory has no count, the gateway reads
      the newest served model row of the same app, session key and model from the ledger (`lastPromptTokens` of the store:
      `input_tokens + cache_read_tokens`, the last 7 days). The read runs only after Google's generic 400, on the transaction
      pool (no session-only statement), never on the hot path. Memory stays the first source. With no row, or a failed read,
      Google's error goes through unchanged.
    - When Google answers exactly that 400 (`isGenericInvalidInput`), the gateway reads `inputTokenLimit` and `outputTokenLimit`
      of the model from the enumerated model list (`listAppModels`, the models.dev catalogue). If the last count plus the output
      limit is more than the input limit, the answer becomes a 400 with the text
      `The input token count (<n>) plus the output reserve (<o>) exceeds the maximum number of tokens allowed (<limit>). Google said: Invalid input received.`
      (`contextOverflowError` in `src/gateway/gemini-interactions.ts`). It matches the OpenCode 2.6.0 pattern
      `/input token count.*exceeds the maximum/i`.
    - In every other case the gateway relays Google's error unchanged: no count for this conversation, no limit in the list,
      a count under the limit, another 400 text. No number is in the code.
    - Every Google 4xx on a Gemini app writes one log line `gemini_upstream_4xx` with `http`, the error `status` word and
      `detailTypes` (the `@type` of each detail). It holds no message text, no prompt data and no token.
    - The T3 sync writes `limit.context` and `limit.output` of each model of the `opencode.json` from `inputTokenLimit` and
      `outputTokenLimit` of the same list (`src/t3/instances/gemini-opencode.ts`). It leaves out a limit that the list does not give.
      When the gateway cannot give the list, the limits already in the file stay.
    - Proof: `test/gateway/gemini-context-overflow.test.ts` (with a fresh gateway and a stored row), the store contract `lastPromptTokens`, `test/t3/instances-gemini-opencode.test.ts`, and a real
      `opencode run` against an in-process gateway with a fake Google upstream (OpenCode sends its summary request and continues).
  - A route pool keeps its members for every request. On the Ultra pool, a request that route cannot serve gets the member's 501.
  - With no live Antigravity login, the ensurer still sets the route on an existing route-less `agents-gemini`, but creates no app.
  - The plan gives an Ultra app the kind `opencode-gemini`, id `t3-gemini-<x>-opencode`, display name `<X> (Gemini OpenCode)`.
    It is a local OpenCode ACP entry. Its folder `opencode.json` points the built-in `google` provider at `<app>/v1beta`
    (`src/t3/instances/gemini-opencode.ts`). An Antigravity app keeps its form (`antigravity` or `-acp`).
  - The sync removes the earlier entry of a login that moved to the Ultra form. This change of driver for the Ultra logins has
    the owner's approval (AGENTS.md, "T3 native drivers").
- **Gemini on T3's `antigravity` driver (owner order 30 Nov 2026).** T3 0.1.7 has its own `antigravity` driver, so Gemini is not
  always an `acpRegistry` entry. The switch is `AIS_GATEWAY_AGY_NATIVE_BIN` in the environment of the sync (the place where
  `AIS_GATEWAY_AGY_PASSTHROUGH` is read). Its value is the absolute path of the adapter. A relative value fails the sync and the audit
  with a clear message, before any write (`syncT3InstancesLive` reads it first, so no token file is written either).
  **Not set or empty:** pod sync selects ACP. It removes the native entry after the replacement passes the same validation as standalone audit.
  Either explicit disable flag takes precedence. A disabled replacement cannot displace an enabled twin.
  Pod Gemini sync requires the token directory that the launcher reads. A malformed scoped token reply or empty app list leaves
  the previous settings and mounts intact. Gemini and Kimi profile writes and token mounts roll back if the settings write fails.
  Pruning requires a successful sync. If another sync holds the settings, profiles or token mount lock, retry after it completes.
  If a managed setting changes during sync, the write stops and the profile rolls back. A retry starts from the current settings.
  If a replacement fails, sync retains the old entry, removes prohibited variables, and reports it as outside the plan.
  On a host, unverified direct ACP fails. Any existing native entry keeps its ID.
  **One value on every runner.** Every runner of the instance sync on one node must have the same value of `AIS_GATEWAY_AGY_NATIVE_BIN`,
  including the host profile-sync daemon tick (`src/sync/t3-instances-ticker.ts`). Pods use the container environment.
  The rollback leaves `enableProviderUpdateChecks` as it is: the earlier value is not known, so AIS does not restore it.
  **Adapter check.** Before any write, the sync makes the check that T3 0.1.7 makes: the path resolves (`realpath`), the real file
  is a file with an execute bit, and an executable file `localharness_external` is in the folder of the REAL path. When one check
  fails, the run goes on as if the switch were not set (the `-acp` entries are planned and kept, nothing native is written, no
  top-level key is set) and reports one `failed` item named `AIS_GATEWAY_AGY_NATIVE_BIN` that gives the path and the failed check. It never
  throws. The audit makes the same check and fails every native entry while it fails.
  **Ownership.** With the switch on or off (the rollback needs it), an id `t3-gemini-<x>` without `-acp` is owned only when this run plans it, or when its entry has
  `driver: "antigravity"` and an environment item `AIS_GATEWAY_AGY_APP` (`isNativeGeminiEntry`). A hand-made entry such as
  `t3-gemini-mine` with another driver is never removed or changed.
  With the switch set, the plan for `gemini` holds one kind, `antigravity` (`src/t3/instances/plan.ts`, `geminiNative`), with ids
  `t3-gemini-pool` and `t3-gemini-<identity>`. The `acp-gemini` kind is not planned. The sync removes the old `t3-gemini-*-acp` entry of
  an instance with the usual removal path, once its native twin is made or current. A twin that is skipped or failed keeps the old entry.
  The entry is exactly:
  `{driver: "antigravity", displayName, enabled: true, config: {authMethod: "oauth-personal", binaryPath: <the switch value>},
  environment: [{name: "AIS_GATEWAY_AGY_APP", value: <gateway app name of the instance>, sensitive: false}]}`. `enabled: true` is
  required, because the T3 schema default is false. The sync keeps the keys that T3 or the user own (`displayName`, `enabled`,
  `accentColor`, other `config` keys). It removes `config.apiKey`, `gcpProject`, `gcpLocation`, `customModels` and every ACP key
  (`command`, `commandPath`, `commandArgs`, `source`, `agentId`, `authMethodId`, `distribution`). The environment holds that one name only.
  T3 starts `<binaryPath> --uid=` and speaks ACP. In a T3 pod that path is the cluster adapter, which starts the real `agy` in an
  agent pod. That pod holds the gateway URL and the placeholder login. T3 sends `authenticate` with `oauth-personal` and `agy` answers
  from the placeholder. The models and the `thought_level` option come from `agy` over ACP, so AIS holds no model list.
  **No login file, no token and no proxy variable go into the T3 home.** The sync writes nothing in the instance folder: no
  placeholder, no `antigravity-acp/settings.json`, no `.env`. It does not create the folder, and an old folder stays. The reason is the
  T3 usage probe. After every provider health check it reads `<T3 base dir>/userdata/providers/antigravity/<sha256 hex of the
  instance id>/antigravity-acp/acp_token.json`. When that file holds `client_id`, `client_secret` and `refresh_token`, the T3 server
  calls Google with it (token refresh, user info, Code Assist). When the file does not exist, the probe is silent.
  With the switch set, the sync also sets the top-level T3 setting `enableProviderUpdateChecks: false` in `settings.json`. T3 then makes
  no hourly model-manifest fetch. Without the switch the key is not touched. Other top-level keys stay.
  The audit judges a native entry by its shape (`judgeNative` in `audit.ts`): driver `antigravity`, `authMethod` `oauth-personal`, an
  absolute `binaryPath` equal to the switch, and exactly one `AIS_GATEWAY_AGY_APP` that is non-empty and names the planned app, with
  no other variable. It fails when the entry holds `AGY_LLM_GATEWAY_URL`, `AGY_LLM_GATEWAY_API_KEY`, `GEMINI_API_KEY`,
  `GOOGLE_API_KEY` or any proxy variable, when `config.apiKey` is set, or when `acp_token.json` (or any login-named file)
  exists in the T3 profile folder above. It prints the path of that file, never its content. A profile folder that it cannot read (any error but a missing folder, for example `EACCES`) also fails the entry, with the folder path only. A native row has no base URL host and
  no token evidence in the entry: `host` and `token` read `none`. Audit requires the app token from the configured mount or host secrets store.
  The lookups accept both id forms, because nodes switch one at a time: `parseInstanceId` parses `t3-gemini-<x>` with or without `-acp`, and
  `instanceIdsFor` lists the `-acp` id and then the native id. So the favourites mapping and `hasGeminiT3Instance` (which makes
  `ais upgrade` install `agy`) treat both forms alike. The plan, the sync and the removal rule still choose one form by the switch.
- **Audit.** Every `t3-instances sync` run prints one `audit` line per planned instance (instance id, driver, base URL host, token
  source `gateway app <name>` or `none`, fingerprint at most, pass or fail). `ais gateway t3-instances --audit` prints the same table
  and exits non-zero on any fail: a base URL host that is not the gateway host, a key without the `aisg_` prefix, or no gateway token.
  The audit reads only the keys the sync writes for each kind (`FILE_SPECS` in `audit.ts`): claude `ANTHROPIC_BASE_URL` in
  `settings.json` and the token in `.credentials.json`, codex the gateway provider `base_url` and the `auth.json` login, kimi
  `[providers.gateway]`, gemini the login file `antigravity-cli/antigravity-oauth-token` of the instance folder (the base URL of a gemini
  instance is its `--cloud_code_endpoint` argument). Unrelated MCP `base_url` or `*_API_KEY` keys of a copied config never count.
  Gemini ACP audit checks the saved driver, local command path, arguments, environment, and exact app URL against the selected form.
  Both ACP forms require the app name to match the instance family. If a pin uses a different app name, sync retains its native twin and reports the mismatch.
  Use the same `--flavour`, `--binary-dir`, and `--token-dir` for standalone audit as for sync.
  The gateway form takes its URL from `AGY_LLM_GATEWAY_URL` (the retired Google form took it from `--cloud_code_endpoint`).
  Both forms reject credential selectors and login files outside the expected placeholder rules.
  Gemini sync and the host ticker report audit failures. Missing app tokens fail the run for Gemini and do not suppress proxy cleanup.
  A Gemini entry that fails validation for any reason (wrong app family, unknown login file, failed native audit, an error during the run) keeps no
  proxy variable: the run removes them from the retained entry, and still reports `failed`. The list also holds `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`,
  `REQUESTS_CA_BUNDLE` and `CURL_CA_BUNDLE`.
  A Gemini entry that a user disabled in T3 is reported as `skipped` (detail `disabled in T3; ...`), never `failed`, because the cluster runs the sync
  every 300 s and a failure count feeds an alert. The run still removes proxy variables and credentials from it and never enables it. The standalone
  `--audit` still lists it as `fail` with the reason `Gemini instance is disabled in T3`.
  The T3 settings guard of Gemini sync ("T3 settings changed during Gemini sync") covers the Gemini entries only. A T3 edit to another provider's entry
  during a run does not fail the run. Token files are staged for every planned app, as before, except a Gemini app whose entry failed or was skipped (a user-disabled entry gets no token file, and the live audit does not fail it for that).
  `--check` writes nothing and validates the live Gemini token mount. `--only-missing` applies Gemini launch repairs and preserves unrelated settings.
  A pod OpenCode chat instance has no
  `opencode.json`: its base URL is read from the folder of its `-usage` twin. T3 blanks a sensitive env value after it reads it; such a
  redacted key counts only when `.gateway-token-sha` in the folder equals the hash of the current app token (a pod token file or the secrets
  file). With no hash file or no token to compare, the row is `unverified` (not a pass); with another hash it is a fail. `--audit` exits non-zero
  on anything but a pass.
- **Gemini privacy.** The audit fails any managed Gemini entry that contains a proxy variable, including empty and redacted entries.
  It prints the variable names only. It also checks managed entries that remain outside the current plan.
  This audit covers saved settings. Release also requires proof that the runtime confines the userinfo request and removes inherited proxy
  variables from agy and its child commands. `--disable-telemetry` remains set. The gateway holds the Google credentials.
- **Provider contract.** `test/provider-contract.test.ts` prints a provider by capability table (sign-in, renewal, automatic apps,
  models, CLI, T3 kind, limits, usage tap, metrics, and each console page) and fails on a gap that is not in its dated allowlist.
- **Routes served.** A pass-through for every Code Assist call of the CLI: `POST /<app>/v1internal:<method>`, sent to
  `daily-cloudcode-pa`. agy runs with `--cloud_code_endpoint=<gateway app URL>`, so the call arrives at the gateway as a plain request.
  The method is a plain word (`loadCodeAssist`, `onboardUser` (refused since 30 Nov 2026, see "Gemini fixed vendor API surface"), `fetchAvailableModels`, `retrieveUserQuotaSummary`, `fetchUserInfo`,
  `fetchAdminControls`, `listExperiments`, `writeTrajectoryAcls`, `streamGenerateContent`, `generateContent`, ...). The methods
  `streamGenerateContent`, `generateContent` and `countTokens` run a model. Every method goes on the model path, so each gets the
  member pick, the refresh after a 401, the hold and the failover after a limit answer (see "Holds" and "Errors"). A method that
  runs no model has no model allowlist and no daily token cap, and writes a ledger row with the status only (no token counts).
  `GET /<app>/v1beta/models`, `/v1/models` and `/models` are the union list of the pool, a read for the console (unchanged).
  Every other path and method is refused with a Google-shaped body and no upstream call (see "Gemini fixed vendor API surface"), so a member's login never reaches another Google endpoint.
  The rollout must prove confinement of the CLI account call (`GET www.googleapis.com/oauth2/v2/userinfo`) at the runtime boundary.
- **Request.** The body passes byte for byte, except its top-level `project` (`withMemberProject` in `gemini-wire.ts`): its value
  becomes the project of the serving member, wherever the key stands. agy writes it first, but agent-compaction writes a shortened body
  with its keys in alphabetical order (`model` before `project`), and the order of the keys has no meaning in JSON. A model method
  (`streamGenerateContent`, `generateContent`, `countTokens`) always carries the serving member's project: agy sends a generate envelope
  with no `project` at all when `loadCodeAssist` gave it none (proved, R7b), so the key is inserted right after the opening brace.
  Any other method without a `project` (`loadCodeAssist` is `{"metadata":{...}}`, `onboardUser`, `writeTrajectoryAcls`) passes
  unchanged. A member with no project gets 502 `no_project` for every Code Assist call. Its token never goes out with a body that
  can hold another member's project. Three bodies get 502 `unsupported_request_body` and no upstream call. The first starts with a
  byte order mark. The second is not UTF-8. The third has a top-level `project` that is not a
  string (every method, not only a model method). A non-empty body that is not one JSON object (an array, a trailing comma,
  single quotes, text after the object) gets 400 `body_invalid` and no upstream call: a looser upstream parser could read a second
  `project` in it. An empty body passes as it came. A `Content-Encoding` other than `identity` gets 415
  `unsupported_content_encoding` (the gateway never decodes a body, so it cannot check one). The upstream always gets
  `Content-Type: application/json`, whatever the client sent.
  A body that names a top-level `project` twice, both keys spelled in plain text, gets 400 `duplicate_project` and no upstream call:
  the gateway would replace the first key and the upstream parser would keep the last. The gateway refuses it and does not write
  the parsed object again, because that would change number and string bytes that the client sent. An escaped duplicate
  (`"pro\u006aect"`) does not reach that check: the file-reference check reads every body that holds a `\u` escape and sends a body
  with a repeated key as the parsed object (the last value wins, one `project` key stays). The member's project then replaces it, so
  the call is served with one `project`, the member's own (proved by a gateway test).
  The client's path and its own query string pass as they came. The gateway adds no field: no `requestId`, no `userAgent`, no `requestType`, no `enabledCreditTypes` (the credit owner
  setting now decides the pool pick only, see "Credits"). The model of a generation call is the top-level `model` of the envelope
  (`models/<id>` or `<id>`, both read as the bare id; `envelopeModel`), so an app's model allowlist, the ledger and the hold family
  see it. Headers: the client's own headers pass (User-Agent, content type, `x-goog-*`, ...). The gateway removes the hop-by-hop
  headers, the headers that carry the gateway token (`authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cookie`,
  `proxy-authorization`), `host`, `content-length` and the proxy and CDN metadata (`cf-*`, `x-envoy-*`, `x-forwarded-*`), and sets
  `accept-encoding: identity` (the gateway does not decompress) and `Authorization: Bearer <the member's token>`. That is the one
  header it changes. A client call goes once, with the client's own `User-Agent`, and Google's answer goes back unchanged, also a 403 `VALIDATION_REQUIRED` (owner rule, 30 Nov 2026). There is no `antigravity/1.0` retry and no memory of one (PR 1056 added them; they are removed). Reason: `antigravity/1.0` is a lesser client identity (18 model ids against 41; generation answered 404 NOT_FOUND; quota read gave the third-party group only), and the real 403 is the account check the owner clears (real agy shows "Verification Required"; direct run of agy 1.5.20 against Google, 30 Nov 2026). A client call is sent to one host (one `fetch` in `app.ts`). The gateway's own quota read has no host retry either: it asks the daily host only (see "Hosts for the summary call"). A body over the 32 MiB replay cap is streamed (see "Large bodies" below), not refused.
- **Answer.** Every answer passes unchanged, in both directions: the JSON envelope `{response, traceId, remainingCredits?}` and each
  SSE `data:` line stay as Google sent them. The gateway only reads the answer (`observeCredits`, `transformResponse`): the credit
  balances (`remainingCredits`) go to the member's state and stay in the client's bytes. Nothing is wrapped, unwrapped, cut or
  rewritten. A line over 8 MiB is passed and not read. A suspension (403 or 412 `TOS_VIOLATION`) gets the marker header
  `x-ais-gateway-error: upstream_suspended` and its body as it came. The answer headers pass unchanged too: on a capacity 503 the
  gateway writes no `retry-after` into Google's answer (see "Holds").
- **Usage.** The tap reads `response.usageMetadata` of a Code Assist answer (JSON or SSE `data:` line; cumulative, the last event
  wins): `promptTokenCount` includes the cached tokens, so input = prompt minus `cachedContentTokenCount`; output =
  `candidatesTokenCount` + `thoughtsTokenCount`. `modelVersion` names the model, `finishReason` is the stop reason, `functionCall`
  parts are tool calls (names only). Cost is an ESTIMATE from `model-pricing.ts`; an unknown model has no estimate and counts as
  unpriced. A subscription has no real per-call cost.
- **Errors.** A Google error body (`{error: {code, message, status, details}}`) passes unchanged, so clients read `RetryInfo` and
  `ErrorInfo`; an HTML page from an edge passes as it is too. Gateway errors use the same shape with a Google status name.
  **401:** the member's token is refreshed once (`ensureFreshGeminiGrant`) and the call is sent once more. A Code Assist call never
  answers 401 to agy (proved, R8c and R9c: on a 401 agy does not retry the call, it asks `oauth2.googleapis.com` for a token with
  its placeholder refresh token and ends the turn with an error). When the refresh fails or the second call is a 401 too, the member
  is held back as a credential failure, the next member gets the request, and the client gets the gateway's 502
  `credential_unavailable` when nobody serves. **429:** `ErrorInfo.reason` `QUOTA_EXHAUSTED` with `metadata.quotaResetDelay` is a long hold on that member until the
  reset; any other 429 (`RESOURCE_EXHAUSTED`, with a `RetryInfo` delay or without) is a short hold. In both cases the next member
  gets the same request with its own token and its own project. **Suspension:** an `ErrorInfo` with reason `TOS_VIOLATION` (403 or
  412), or a 412 `FAILED_PRECONDITION` whose message is the exact "suspended Antigravity access" form, blocks the member at once
  (`markBlocked` writes the marker; see "Google block") and the next member gets the request. When no member is left, the client
  gets Google's own answer with `x-ais-gateway-error: upstream_suspended`, never the pool's limit answer. A 403 blocks a member
  only on the `ErrorInfo` reason, never on text that holds the word. **403 `VALIDATION_REQUIRED`** passes through unchanged: the
  member is not held or blocked (report only, reason `upstream_validation_required` in the log). Any other 412 (for example
  "This model is disabled for your project tier") passes through as an honest error with no block marker. **Every member held:** the
  client gets the gateway's own limit answer in Gemini's shape (`429`, `RESOURCE_EXHAUSTED`, "Resets at ..." with the reset of the
  hold, a short `retry-after` for rate holds) and no upstream call is made. `503 MODEL_CAPACITY_EXHAUSTED` is a backoff for the
  model, not a hold (see "Holds").
  **Refusal details (30 Nov 2026).** The Gemini `request` log line holds `method` (the Code Assist method), `model`, `ua` (the kind
  of the client's `User-Agent`: `client-1.5.20`, `antigravity-1.0` or `other`), `host` (`daily`) and, for a non-2xx answer,
  `google`: `status`, `reason`, filtered metadata and quota violations. Quota summary refusals and validation refusals log only reviewed
  codes and numeric quota durations. The `upstream` summary contains the HTTP status as its code. A 429 that a pool answers with the next
  member writes a `gemini_refusal` line.
  It also writes a ledger row with the status only for the refused call (`upstream_error`, no tokens, no metric). The request writes
  its own row when it ends. The project id and the token never reach a log. A request the gateway refuses before the call is logged as
  `rejected`, never as `upstream_error`, and it starts no failover. Four refusals exist. A path that is not served answers 404. A
  body over the replay cap is streamed and answers 413 only for a public `countTokens` call (see "Large bodies"). A body that cannot take the member's project answers 502 `unsupported_request_body`. A login
  with no project answers 502 `no_project`.
- **Large bodies (streamed).** A body over the 32 MiB replay cap (a video or image blob, for example) is no longer refused with 413.
  `readBody` holds at most the replay cap (and the body budget limits that), then hands the rest on as a stream, and the adapter's
  `prepareStream` (`providers/gemini.ts`, `src/gateway/gemini-stream.ts`) rewrites it as it passes, with memory that does not grow with
  the body (a constant-memory JSON reader; no value is held, only keys and a `fileUri` value, each up to 64 KiB). The upstream call has
  no `content-length` (chunked). A streamed body goes once: it cannot be replayed on another member and gets no 401 retry, as for
  every provider. The checks are the same as for a buffered body: `Content-Encoding` other than `identity` gets 415, a login with no
  project gets 502 `no_project`, the upstream content type is `application/json`, the body must be one strict JSON object (UTF-8, no
  byte order mark, no trailing comma), a stored-resource reference is refused (403), and a repeated or non-string top-level `project`
  is refused (400 `duplicate_project`, 502 `unsupported_request_body`). Differences from the buffered path, by design: (1) on Code
  Assist a model call with no `project` gets it as the LAST member (the order of the members of a JSON object has no meaning); (2) top-level members are written again with no space
  between them, nested values pass byte for byte; (3) a fault is found only when the reader reaches it. The reader never writes the
  closing brace of the top-level object until the whole body has passed, so Google never gets a complete body that failed a check
  (the upstream call ends on a broken body, and the client gets the refusal from `fault()`); (4) a public `/v1beta/models/<m>:countTokens`
  body is rebuilt from parsed fields, so it cannot stream: it keeps the 413 `body_too_large`. A public generate body is wrapped
  as `{"project":..,"requestId":..,"request":<the body without its envelope keys>,"model":..}`. The `model` member goes AFTER the
  request because the level model id (`<base>-<level>`, the same rule as `levelModelId`) depends on `generationConfig.thinkingConfig.thinkingLevel`,
  which the reader keeps (a few bytes) while the body passes. Without it Code Assist answers 404 to the base id (live bug on v0.5.173).
  The resolved model is written to the ledger row (`onModel`). Tests: `test/gateway/gemini-stream.test.ts`.
- **Models.** Each member's list is `POST /v1internal:fetchAvailableModels {project}` on the daily host (a read, no quota). It maps to
  `{models: [{name: "models/<id>", displayName, supportedGenerationMethods}]}`. A model's `quotaInfo` rides on its entry as `aisQuota`
  (`remainingFraction`, `resetTime`) inside the gateway only. `withoutAisQuota` removes it before any client answer. The console reads
  it: `/api/models/gemini.<identity>` has `upstream.quota` (one row for each model with a quota). `/api/limits` for gemini does NOT
  carry per-model windows: it shows only the 5-hour and the weekly limit ("Windows shown" below). The usage fetcher makes no
  `fetchAvailableModels` call, and `mapGatewayLimitRow` drops any other Gemini window label (owner defect, 30 Nov 2026: PR 1029 had
  added per-model windows, the same defect that PRs 977 and 987 fixed). The pool list is the union by id (`mergeModelLists`). The model list check (`models-check.ts`)
  has `gemini` entries (`gemini.<identity>`, `pool.gemini`) that read the same way. Its fetch allows this one POST and memoises it
  by URL, login and body.
- **Grant.** There is one grant store and one refresh path, both owned by the console sign-in (`provider-first.md`, "Google One AI
  (Antigravity) login"). The grant is `<members root>/gemini/<identity>/antigravity.json`
  `{accessToken, refreshToken, expiresAt (epoch ms), projectId, ...}`. The gateway has no grant type, store or helper of its own.
  `CredentialCache` (`credentials.ts`) reads it through `ensureFreshGeminiGrant`: a token with time left comes from the file with no
  network, a token with under 10 minutes left is refreshed under that module's lock before the send, and a 401 forces one refresh
  (`rejectedAccessToken`) and one retry. A cooldown of one minute stops a loop of forced refreshes. The adapter has
  `refreshable: true` so the 401 code of the proxy, the local gateway and the account routes runs. The refresh never goes through the
  claude and codex `refreshIdentityOAuthGrant` path, so a refresh token never forks. The leader keep-alive (`gemini-renewal.ts`) is the
  only other caller. A refresh that fails while the old token still has over 30 seconds left serves the old token. A missing grant
  or `invalid_grant` (`login_dead`, the revoked marker) is `login-dead`: the client gets a 502 that says to sign in again on the
  console Identities page. Request-time refreshes count in `ais_gateway_refresh_total{provider="gemini"}` (refreshed, shared, dead, blocked, failed).
- **Google block (hard stop).** A refresh answered 403 TOS_VIOLATION or 412 (`ensureFreshGeminiGrant` writes `login-blocked.json` first), or
  a Code Assist call answered with a suspension (`isGeminiSuspension` on the 403 or 412 body, then `CredentialCache.markBlocked` writes the same
  marker at once), makes the member `login-blocked`: no retry, no refresh, no later upstream call for it, the pool skips it at once
  and gives the request to the next member (30 Nov 2026)
  (`loggedOut` is true, so `select.ts`, `models-union.ts` and the hold code treat it like a dead login). Other replicas and the
  keep-alive see the marker through the store. A later sign-in (a grant minted after the marker) ends it.
- **Members.** Gemini has no CLI. `loadRegistryFor("gemini")` lists the folders under
  `<members root>/gemini/` that hold a grant (`listGeminiIdentities`), so the members are the identities that signed in. A Gemini
  account is a name in the **Gemini account registry** (2 Dec 2026, see "Gemini account registry" below), never a name that a wrapped
  tool registry holds. The console checks the name against that registry at sign-in, and the pool member list uses the same eligibility
  rule (`src/identities/gemini-eligibility.ts`): a name that the registry holds retired, or that it does not hold while its file exists
  (deleted), is retired here, and a blocked member is not listed (`geminiPoolMemberNames`). A Gemini app can pin one member or use all of them (`--pool`); a swap pool
  of the AIS registries does not apply, and an alias is not resolved (the sign-in stores the canonical name).
- **Gemini account registry (owner decision, 2 Dec 2026).** The owner adds a new Gemini account in the Console (`POST
  /api/gateway/identities/gemini`), signs it in on the Identities page, and it joins the derived `agent-pool`.
  - **Where it lives: the gateway credential store only.** One row, path `.ais/gemini/identities.json`, kind `derived`, shape of every
    registry (`{ version: 1, identities: [...], deleted?: [...] }`). The console writes it over the gateway admin API with a version check
    (`editRegistry` in `src/server/gateway-identities.ts`, the same code as the claude and codex add). The first add makes the row (`expectedVersion: null`).
    No host file, no file under the console host's AIS home. Kind `derived` is the reason: a host mirror (`fileStore`) keeps a `derived` row off the host
    (`home-mirror.ts`), and `collectImportEntries` never names the path. A scratch replica (a gateway pod, the console pod) writes the row
    into its own home (`aisGeminiRegistryPath`) so the eligibility rule can read it. Why not a tool registry row: Gemini has no wrapped tool, and a
    name borrowed from another registry made "add a Gemini-only account" impossible. Why not a new table: the row reuses the encrypted
    store, its compare-and-swap, its replica mirror and the `ais gateway store` tools, with no migration.
  - **Eligibility reads only this registry** (`defaultGeminiRegistryPaths`). A live entry makes a login eligible. A retired entry, or a
    name with no entry while the file exists, excludes it from the pool, the pin apps and the keep-alive. With no registry file at all
    (a replica that has not yet received the row) nothing is excluded for being unknown, as before.
  - **Migration (`migrateGeminiRegistry`, `src/server/gemini-registry-migrate.ts`).** Names that already hold a login (and every Google
    block marker) join the row, so no current pool member drops out. The old rule decides each entry (`legacyGeminiRegistryPaths`, the wrapped
    tools' registries): a name it excluded joins as `retired`, so the migration never makes an excluded login live. A name a tombstone
    covers is skipped. Idempotent: an existing entry is never changed, and a run with nothing to add writes nothing. It runs at console start-up and
    before each add. With no stored login it makes no store call.
  - **Console.** Add (`POST /api/gateway/identities/gemini`; name rule `IDENTITY_NAME_PATTERN`; `agent-pool`, a taken name or alias, and a pool name are
    refused), then the Google sign-in (`POST /api/auth/login`, tool `gemini`). A registry account with no login yet has an Auth row in state `missing`,
    so its card offers the sign-in. Retire and delete go through the registry entry (`retired: true`, or removal); a console route for them is a later change.
  - Tests: `test/gateway/gemini-account-registry.test.ts`, `test/web/gateway-identity.test.ts`.
- **Pool entity (`agent-pool`, row 24.445).** Gemini has the pool app `agents-gemini` (made by `ensureGatewayApps`) but no registry, so
  no pool record existed and the pool showed nowhere. The pool is now derived, never stored: `src/identities/pool/gemini-pool.ts`
  (`GEMINI_POOL_NAME`, `geminiPoolRow`, `withGeminiPoolRow`). Its members are `geminiPoolMemberNames` (the same list the app serves). It is
  NOT a `PoolAdapter` and has no folder: a swap would copy a grant, and a copy forks the refresh token (one credential per identity and
  provider). The gateway reads each member's own `antigravity.json` in place (`CredentialCache`, `ensureFreshGeminiGrant`). Surfaces:
  `GET /api/identities` (gemini registry, last row, `swapPool`), `GET /api/pools/usage` (`loadGatewayOnlyPoolRefs`), and the limits row
  (`loadGatewayLimits` adds it to the gemini rows. `GET /limits` lists the pool members AND the identity of every active pinned app, and
  `ensureGatewayApps` never revokes `t3-gemini-<identity>` pins, so a blocked or retired login can still have a row. Each row therefore
  carries `poolMember` (`limitsIdentitiesWithMembers`), and only `poolMember: true` rows are members. An older gateway omits the field:
  the host member store decides, else the row lists no member. A login cannot be named `agent-pool` (`isGeminiIdentityName`); `ais limits --tool=gemini` and `GET /api/limits?tool=gemini` show it as a pointer to the
  members, like a mirrored claude pool). Provider contract: capability `agent-pool`.
  `GatewayProvider` and `ApiStyle` have `gemini`. `MEMBER_STORE_TOOLS` stays `claude` and `codex` on purpose: it means "a wrapped CLI
  whose login moves into the store" (`MEMBER_FILES`, `hasMemberCopy`, the sync guard), and Gemini has none of that.
- **Eligibility errors.** When the eligibility check of a member fails (a registry cannot be read), the member is excluded, not offered, and
  one warning `gemini_eligibility_failed` (identity and error name and code only) is logged. The result is cached for 5 seconds.
- **Limits and resets (row 24.424).** Route is the owner's choice against Google's terms (29 Nov). All of it is real data from Google,
  never an estimate (`model-pricing.ts` has no Gemini entry on purpose: the Ultra plan is flat and Google publishes no per-token
  price for this route, so a token cost would be invented).
  - *Quota windows.* The Gemini web usage page shows two windows, "Current usage" (5 hours) and "Weekly limit".
    Its `UsagePageQuery` returns `GXU_FIVE_HOURLY` and `GXU_WEEKLY` (row 24.444).
    The gateway summary retains both windows for each group that Google sends.
    The Gemini group uses bucket IDs `gemini-5h` and `gemini-weekly`. The third-party group uses `3p-5h` and `3p-weekly`.
    The gateway keeps the upstream precision when it converts each fraction to a percentage.
    If one window is missing, the reading keeps the other window and gives a note.
    If the summary gives no trusted figure for either group, the reading is unavailable.
    The summary excludes monthly, Argon and per-model windows.
  - *Gemini CLI quota call: not used (row 24.444).* The open-source `@google/gemini-cli` v0.67.0 reads quota with `retrieveUserQuota
    {"project"}` on the production host (`cloudcode-pa.googleapis.com`, method `v1internal:retrieveUserQuota`). It is the call behind
    `/stats`: `refreshUserQuota` in
    [`packages/core/src/config/config.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/config/config.ts)
    and `retrieveUserQuota` in
    [`packages/core/src/code_assist/server.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/server.ts).
    The answer is `buckets[]` of `{modelId, tokenType, remainingFraction, remainingAmount, resetTime}` (`BucketInfo` in
    [`packages/core/src/code_assist/types.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/types.ts)):
    one bucket for each model, with NO 5-hour or weekly window name. AIS does NOT make this call, for three reasons. (1) Google refuses it
    for consumer Ultra logins with 403 `SUBSCRIPTION_REQUIRED` (CodexBar notes that Google stopped Gemini CLI OAuth for consumer Ultra
    accounts on 2026-06-18), so it fails on every poll. (2) Even when it answers, it gives per-model buckets, not the two windows of the
    web page. (3) It would send a `GeminiCLI` `User-Agent` with the Antigravity OAuth token to the production host on every poll: a
    client mismatch that Google can see, with a risk of a ban. The code for it was removed; do not add it back. The one source is
    `retrieveUserQuotaSummary` (an Antigravity method, not in gemini-cli; cortexkit antigravity-auth, cq, sub2api), which gives the
    5-hour and weekly buckets that match the web page. Per-model windows are dropped on purpose. A third-party window is scoped to Claude and GPT
    models (`geminiScopeApplies`), so it never limits a Gemini request.
  - *Hosts for the summary call (proved live, 30 Nov 2026, same account, same token, client string).* The DAILY host
    (`daily-cloudcode-pa.googleapis.com`) is the host that serves the client's calls (real agy never called the other host in any run). It
    answers the real state: `gemini-5h` 0.9912 and `gemini-weekly` 0.9978 left, each with a FIXED `resetTime` (the same in every read
    since the window began). The PRODUCTION host (`cloudcode-pa.googleapis.com`) answers 200 too, but every bucket is 1 and `resetTime` is
    the second of the request plus the window: an untouched counter that this client never uses (generation there answers 429
    RESOURCE_EXHAUSTED for the same account). A 200 from it is wrong data, a fabricated zero, so the gateway never asks it and has no host
    fallback. So the call goes to the daily host only. When it fails (any error), the reading is its honest error (`unavailable`) and the
    usage source keeps its last reading as stale. A client call goes to the host the client named (see "Routes served").
    The limits mapping turns the bucket reset into `resetsAt` (the label from `formatResetLabel`) and `resetsAtMs`.
  - *Read.* `src/gateway/gemini-quota.ts` posts `retrieveUserQuotaSummary {"project"}` to the daily host only with the member's own login. The
    buckets `gemini-5h`, `gemini-weekly`, `3p-5h` and `3p-weekly` become windows (`gemini-argon-wtu-weekly` does not) with `remainingFraction`
    (shown as used percent) and `resetTime`. A bucket with no number or `disabled: true` is left out: an unknown share is never zero.
    The parser is tolerant (row 24.440): it finds `buckets` lists at any depth, reads the window from its name or the bucket id,
    accepts snake case, `usedFraction`, and a reset as text, epoch (below 1e11 is seconds) or `{seconds}`, and a bucket id found twice is
    one bucket (a stated figure wins over inferred or unknown, then the lowest remaining share wins). A bucket with a reset but no figure
    is read as used up (proto3 JSON omits a zero) ONLY when all of this holds: another bucket of the same answer states `remainingFraction`,
    `remaining_fraction` or `usedFraction` (the field name is proved), its reset is later than now, no `disabled` or `unlimited` flag is
    set in any form (`true`, `"true"`, `1`), and it holds no unknown key. Otherwise the share is UNKNOWN: the bucket is not a window (so it never feeds
    `utilisationOf`, the pick or a hold) and appears only as a `note` line, `<scope> <window>: unknown, resets at <ICT> (<UK>)`. The
    Models page applies the same rule to per-model `quotaInfo`. A per-model window named by a model id matches that exact id only (`scopedModelMatches`),
    never a substring; a display name (`Fable`) still matches by containment.
    A failed read keeps the last successful windows, their full precision and their original capture time.
    Each replica reads the latest Gemini observation from shared storage. The store uses its own clock to order the start of each read.
    Reads made during an outage use a local clock for their age.
    The replica subtracts the age reported by the store from its local query start time.
    The replica keeps the local result until a shared observation can be placed at or after it.
    A success clears the failure if its observation time is the same or later.
    When a read fails, the store keeps the latest successful windows in shared storage.
    Shared refusals without windows preserve any successful windows the replica already has.
    The store repairs rows dated in its future and excludes their windows from the failed reading.
    A reading becomes stale at its TTL. Refresh jitter changes when the replica polls again.
    Stale windows do not affect pool selection or reserves.
    The pool display uses the default reserve, available credits and the same fallback order as the router.
    With no successful reading, the row is unavailable and shows the failure reason.
    A dead login keeps `loginRevoked: true` with or without cached windows.
    The quota poll can refresh an expiring token through `ensureFreshGeminiGrant`.
  - *User-Agent.* The gateway forwards client calls with their original `User-Agent`.
    Its own model list and quota summary reads use the Antigravity CLI 1.5.20 string from `src/identities/gemini-oauth.ts`.
    If configured, `AIS_GATEWAY_GEMINI_USER_AGENT` sets the string for both reads.
    The gateway logs both strings in `gemini-ua-policy` at start.
    Each quota read makes one request. The usage source stores the refusal reason.
    Login calls (`loadCodeAssist` and user info in `gemini-oauth.ts`) use `antigravity/1.0`.
  - *Model list body and keys.* The list body stays `{"project"}`: the real client and the open-source clients send only the project, and the client identity (version) rides in the `User-Agent`; the `metadata` object
    (`ideType`) belongs to `loadCodeAssist`; the real client sends it nowhere else. The model list is ONLY Google's answer: no model name is
    written in the code and there is no fallback list (`test/gateway/gemini-ua.test.ts` holds it). `mapAvailableModels` reads every model key of the answer: the
    `models` map, any other top-level model map, `agentModelSorts[].groups[].modelIds` and `defaultAgentModelId`. The id lists of tab,
    command, image, web search and commit message models are not chat models and are not read.
  - *Call headers and refusals.* The summary request sends the CLI `User-Agent`, bearer token, JSON content type and gzip encoding.
    The gateway reads up to 64 KiB from an error body. The public error and `gemini-quota-summary-refused` log use reviewed status
    and reason codes. The `gemini-quota-refused-details` log adds reviewed reason codes and numeric quota durations.
    A missing scope adds the fixed instruction to sign in again on the console Identities page.
    The account validation error is `Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)`.
    Logs and quota errors omit provider text, account IDs and links.
    A client call still receives the original Google response.
  - *Scope.* Each window limits one family of models, set in `window.model`: `Gemini` or `Third-party` (the two scopes shown now; the
    `Third-party` group is Google's "Claude and GPT models"). `Argon` windows are not read; the scope code stays for model matching. `select.ts` `scopedModelMatches` knows these scopes (`gemini-wire.ts` `geminiScopeApplies`),
    so a full third-party window never stops a Gemini request and the reverse. The reading has no `maxUtilization` for that reason, and its status follows the Gemini windows when they exist.
  - *Read-out.* `ais limits` shows a "Google One AI" provider section (`src/cli/limits/gemini-limits.ts`: the gateway admin `GET /limits?provider=gemini`
    only, as there is no wrapper or registry; `--tool=gemini` selects it; without a gateway admin there is no row unless `--tool=gemini` asks).
    The console Identities page shows two Gemini quota rows on each gemini card. They are the account-level Antigravity windows, labelled
    "Antigravity usage (5 hours)" and "Antigravity weekly limit" (owner order, 7 Dec 2026), read from the same `retrieveUserQuotaSummary` source that the
    hold and the reserve check use. The account has no per-model quota: the page shows no per-model row. A failed read or a dead login is an honest
    error row, never a zero. Tests: `test/server/gemini-antigravity-limits.test.ts`, `apps/web/test/gemini-account-windows.e2e.ts`.
    Each available row shows a whole percent and a popover with two decimal places.
    An absent Gemini window shows "Unavailable". Third-party windows stay in the API and CLI.
    The page also shows the credit balance, holds and errors that the gateway reports.
  - *Credits (the reset analogue).* Purchased GOOGLE_ONE_AI credits are drawn by Google only when the request envelope carries
    `enabledCreditTypes: ["GOOGLE_ONE_AI"]`. Since the pass-through (30 Nov 2026) the gateway sends nothing in the body, so the owner
    setting no longer reaches the envelope: the client's envelope goes out as it came, and Google draws credits only when the client
    itself asks for them. The setting keeps one effect: with it on, the pool pick lets a call through to a member whose window is full
    when the member has a credit balance (`creditsCoverFullWindow` in `select.ts`). That is an owner setting, OFF by default: on a host
    the file is `~/.ais/config/gateway-gemini.json`; in a cluster pod the home folder is not kept, so mount the file from a ConfigMap and set
    `AIS_GATEWAY_GEMINI_SETTINGS` to the mounted path. The file holds `{"enabledCreditTypes":["GOOGLE_ONE_AI"]}` and is read again every 5 s.
    Unknown types, a bad file or no file change nothing. `remainingCredits` from the answer (SSE event or JSON) stays in the client's
    answer, is kept per member and replica (`gemini-state.ts`) and is shown as an extra-usage line
    ("Google One AI credits: N left", with a note when the setting is off). The existing auto-reset machinery does NOT fit: it spends a
    reset credit with a POST to the provider and then reads the windows again (`AUTO_RESET_PROVIDERS`: codex, claude). Google has no
    spend call: credits are drawn by Google inside a request when the envelope allows it. So Gemini stays in `AUTO_RESET_UNSUPPORTED`
    and the owner setting replaces the per-pool switch.
  - *No Gemini hold, fresh reserve (owner rule, 7 Dec 2026).* The gateway never refuses a Gemini request from a stored refusal. There is no quota hold,
    rate hold, false-429 hold, probe timer, held-send gate, stored model backoff or shared hold table (`hold-share.ts`, `hold-sync.ts` and
    `ais_gateway_hold_share_errors_total` are gone; the table `provider_holds` of migration 0028 stays unused). Each request goes to Google. A real
    Google 429 only moves THIS request to the next pool member (the member is skipped in per-request maps that die with the request). When every
    member really refuses, the client gets Google's FIRST refusal unchanged (status, headers, body bytes; no prefix, no rewrite). Google's 503
    `MODEL_CAPACITY_EXHAUSTED` also passes unchanged. The logs say what Google said: `gemini_refusal` (app, member, model, http, kind, reset, google details).
  - *The reserve (kept).* Before the first send, `pickIdentity` applies the app reserve to a reading taken now: `geminiFreshUsage`
    (`src/gateway/gemini-fresh.ts`) refreshes the member (single flight, a 5 s memo, 3 s read limit). The figure is the ACCOUNT-LEVEL window: the
    Gemini web 5-hour and weekly windows of `retrieveUserQuotaSummary` (`gemini-quota.ts`, windows with `model` "Gemini"; "Third-party" for a third-party
    model; chosen by `usageForModel` + `utilisationOf`). Only account-level windows (and the `Third-party`/`Argon` scope windows) gate a request: windows that name one model are dropped in `geminiFreshUsage`. A missing, stale, old or
    failed reading never refuses: the request goes to Google and `gemini_usage_degraded` is logged.
    When every member is at or over the reserve, the gateway answers in the NATIVE Google shape (`geminiReserveRefusal`, `gemini-reserve-limit.ts`):
    429, `RESOURCE_EXHAUSTED`, ErrorInfo `QUOTA_EXHAUSTED` with `metadata.model`, `quotaResetDelay` and `quotaResetTimeStamp`, a RetryInfo `retryDelay`, the
    `retry-after` header, all from the earliest window reset of any member (the latest blocking window of a member counts for that member). The message
    ends with `You've hit your rate limit (AIS gateway reserve for <model>). Resets at <ISO>Z.`, the sentence that the ACP relay reads to snooze the thread
    until the reset (`src/acp/relay.ts` `LIMIT_LINE`). With no known reset (a blocking window has none) there is no refusal. Log: `gemini_reserve_refusal`.
  - *Non-limit failures.* A dead or unusable login answers a native `401 UNAUTHENTICATED` (never a limit error: a limit error makes the client snooze).
    A pool with no identity answers a native `503 UNAVAILABLE`. A transport failure answers `502`. All carry `x-ais-gateway-error`.
    What agy does with a refusal (proved, 30 Nov 2026): a 429 with a long `RetryInfo`, a 403 or a 412 makes agy give up generating for
    the rest of that process, so the gateway's member switch is what hides it; on a 429 agy calls `loadCodeAssist` 10 times in 35 ms,
    so the member switch on `loadCodeAssist` stops the burst. A call another member now takes leaves a ledger row with the status only for the refused member.
    Metric `ais_gateway_gemini_refusals_total{app,model,kind}` counts every Gemini 429 from Google by app and model (kind `quota` or `rate`). `model` is a model of the app's live pool list, else `other`.
  - *Where the flash-lite calls come from (1 Dec 2026, proved on `agy` 1.5.20 with a local stand-in gateway, no real account).* `agy acp` names a
    conversation with a small call to a flash-lite model: no tools, a system prompt of about 660 characters ("conversation title generator"), the
    first user message as its only content, one call for each new conversation (a loaded conversation does not repeat it). It goes out as
    `/v1beta/models/<flash-lite id>:streamGenerateContent`, so on a pool app it counts against the flash-lite quota and not against the main model.
    The env var `AGY_LLM_GATEWAY_TIER_FLASH_LITE=<model id>` moves that tier to another model (proved: the title call then goes to the named model;
    `AGY_LLM_GATEWAY_TIER_FLASH` and `AGY_LLM_GATEWAY_TIER_PRO` exist for the other tiers). agy has no setting that turns the title call off. The T3 pod
    launch env (`.cluster`, `agent-runtime`) is where the variable belongs; whether to set it, and to which model, is an owner choice.
  - *Errors, never silent.* The request log line (`event: request`) carries `reason`: `provider_rate_limit`, `provider_quota`, `model_capacity`,
    `model_capacity:backoff`, `upstream_suspended`, `upstream_validation_required`, `credential:login-dead`, `credential:login-blocked`, `reserve`. The client
    always gets a Gemini-shaped error (`{error:{code,status,message}}`) with an "AIS gateway" message for the gateway's own non-limit answers. The
    limits row of `GET /limits` carries `holds` (`kind` rate, quota or model_capacity, `until`, `reason`, `model`, `family` for a quota hold, `replica`), `loginRevoked`, and
    the failure text of a failed read; a blocked login also shows on the console Identities page (row 24.422).
### Gemini fixed vendor API surface (30 Nov 2026)

Owner decision (30 Nov 2026): Gemini model API calls use the AIS base URL. Everything else goes direct. The pods hold no proxy
variable and no Google token. The gateway is the sign-in and the usage meter of the vendor API. It is NOT a generic proxy.

One table decides every path of a Gemini app: `SURFACE` in `src/gateway/gemini-surface.ts`. This section holds the same table
(a test fails when the two differ; `bun run` the function `surfaceTableMarkdown` prints it). To move a family between PASS and
REFUSE, change its row and its test. A path that no row matches is denied (default deny).

**Upstream contract.** One origin only: the daily Code Assist host (`GEMINI_DAILY_BASE`, `/v1internal:<method>`). The credential is the
selected member's OAuth access token (`Authorization: Bearer`). The gateway never uses an API key, never calls
`generativelanguage.googleapis.com` and never restores the production Code Assist host. A second origin needs a new credential and owner
approval. Upstream calls use `redirect: "manual"`: any 3xx answer is an upstream error (502, `upstream_redirect`), never followed and never
relayed, so the member token cannot go to another host. The app token never goes upstream: it is read from `x-goog-api-key`,
`Authorization: Bearer` or the `key` query parameter (only on a Gemini app) and removed. A public call goes out with its own headers only
(content type, the Antigravity `User-Agent`, `Authorization`): the client's SDK headers, such as `x-goog-user-project`, stay at the gateway.

| Client family | Upstream method and path | Envelope | Response | Usage |
| --- | --- | --- | --- | --- |
| `/{v1\|v1beta}/models/<m>:generateContent` | `POST /v1internal:generateContent` | `{project: member project, requestId, model: <m>, request: <client body>}`; the client body goes only under `request` | `{response: X}` becomes `X` | `usageMetadata` of `X` |
| `/{v1\|v1beta}/models/<m>:streamGenerateContent` (with or without `alt=sse`) | `POST /v1internal:streamGenerateContent?alt=sse` (always SSE) | same | each SSE event `data: {response: X}` becomes `data: X` (event size bounded). Without `alt=sse` the gateway builds the JSON array `[X, ...]` from the events | last `usageMetadata` |
| `/{v1\|v1beta}/models/<m>:countTokens` | `POST /v1internal:countTokens` | `{request: {model: "models/<m>", contents}}` | as the upstream answers | none; the model bound still applies |
| `GET /{v1\|v1beta}/models`, `/models/<m>` (query `pageSize`, `pageToken` ignored) | `POST /v1internal:fetchAvailableModels` | `{project: member project}` | mapped to `{models: [{name: "models/<id>", ...}]}` | none |
| `/v1internal:<allowed method>` (a client that speaks Code Assist, for example agy) | same method, same host | client envelope; `project` replaced by the member project | no unwrap | as for any model call |

**Body rules.** `wrapGenerate` and `unwrapSseStream` are restored from commit 567308c038 (the native public form). The client body can not
set an envelope key (`model`, `project`, `requestId`, `userAgent`, `requestType`, `enabledCreditTypes`): those keys are removed. The client
`labels` field is dropped: client metadata, not proved to be accepted by the Cloud Code `request`. A body that names a stored resource is
refused (403): `cachedContent` or `cached_content` (family `cachedContents`), `fileSearch`, `fileSearchStoreNames` or `retrieval` (family `corpora`),
and any `fileData` or `file_data` part of `contents[].parts[]`, `systemInstruction.parts[]` or `functionResponse.parts[]` (family `files`, slug
`unowned_file_reference`, 403, the URI is never echoed; `inlineData` stays allowed; a tool schema or function argument named `fileData` is not a
file reference). Every entry is read, with no size limit; a nesting limit refuses (`file_scan_limit`, fail closed). A public body is sent as the parsed
object, so what is checked is what is sent (a repeated key cannot hide a reference). On `/v1internal` only a `fileUri` that names a stored resource
(`files/...`, `cachedContents/...`, `gs://`, value trimmed, key escapes decoded) is refused, with the same slug. That check reads the parsed JSON, so an
escaped key is caught; a body with a repeated key is sent as the parsed object; every other Code Assist body passes as on main. An error event
inside a 200 public stream is rebuilt like a public error body. The `countTokens` envelope is not proved live; an upstream refusal reaches the client as it is.
The `streamGenerateContent` SDK framing: the Gemini SDKs (JavaScript, Python, Go) and the Gemini CLI send `alt=sse`; the JSON array form
is the answer to a plain REST call without it (the public API documents it).

**Model bound.** A PUBLIC model call (`/{v1|v1beta}/models/<m>:<method>`) must name a model in the app's live pool list: the same union list
that `GET models` answers (`fetchAvailableModels` of the members, kept 30 s; the read has its own time limit; a list that cannot be read again
is used for 10 minutes at most). There is no static list. An unknown model is 404 in Google error JSON. When no list can be read, the call is
refused 503 (`model_list_unavailable`), never let through unchecked. A Code Assist call (`/v1internal:<method>`) has NO live model bound: it keeps
the behaviour of main, because agy uses tab, command, image and other models there that the chat list does not hold, and a Code Assist
`countTokens` body has no top-level model. Quota, holds, the member pick, the 401 refresh, the failover, suspension and the usage tap are the
ones of a Code Assist call for both forms.

**Transient 404 NOT_FOUND (mo-krxa6o).** Google sometimes answers 404 NOT_FOUND for a model that the live list names. The gateway
retries only a replayable model call, only when the list holds the model, and never a gateway refusal. In a pool, it asks every other
eligible member once, in the normal pick order, until one answers something other than this 404. It never asks one member twice in a
request. The number of members sets the bound. Each hop logs one `gemini_transient_404_retry` event (`from`, `to`, `model`). When all
members answer 404, the gateway logs `gemini_404_all_members` with the `tried` members and returns the last Google 404 unchanged. A pin,
or a pool with no other eligible member, retries the same member once after a short abortable sleep. The retry holds no member: Gemini
keeps no cross-request hold, and the 404 is intermittent (a bare model name failed on two members and later answered, 19 Dec 2026).
A model-scoped hold was not added for this 404. Reason: it would hide members that answer the next request.

**Code Assist (`/v1internal:<method>`).** Every method that main passes still passes, unchanged and never answered locally (thin proxy, no made-up
answer): `writeTrajectoryAcls`, `recordCodeAssistMetrics` and `embedContent` included. Only two account writes are refused, `onboardUser` and
`setCodeAssistGlobalUserSetting`. The agy path inventory of the fixture owner confirms this list; a method that agy needs and the table refuses is
a one-row change. The "Request" and "Answer" paragraphs of "Routes served" above describe these calls.

**Public errors.** An upstream error of a public call is rebuilt for the app: code, status name, a cleaned message (no link, email or project id),
each `ErrorInfo` reason with its `quotaResetDelay`, and each `RetryInfo` delay. Other details and metadata values are dropped, so an app never
sees member data. The gateway reads the raw upstream error first for the quota, hold and suspension decisions.

**Usage.** An SSE frame is tapped as it streams. A JSON-array frame is tapped from the unwrapped SSE events before they become the array, and a
JSON frame from a digest of the answer (`usageMetadata`, `modelVersion`, finish reasons, tool names). Tokens count when the client leaves
mid-stream and for answers over the tap size limit.

**Query key.** `?key=<app token>` works for Gemini SDKs, and the gateway removes it before its own logs and the upstream call. A proxy or
ingress in front of the gateway may still write the URL to its access log, so clients should send `x-goog-api-key` instead.

**Refusals.** Every refusal is a Google-shaped error with the family, a reason slug, a short reason sentence and the SANITISED path
(app name and method kept; no query string; resource ids, model ids, file names, project ids, emails and tokens replaced by `{id}`).
A refused known family is 403; an unknown path is 404 with family `unknown`. The request log line holds the same sanitised path,
never the query. Reasons: stored resources (`files`, `cachedContents`, `batches`, `tunedModels`, `corpora`, `operations`) have no app owner;
`account` calls (`onboardUser`, `setCodeAssistGlobalUserSetting`) change the member account; public `embeddings`, `predict` and `live` have no Code
Assist path with its own quota. Public embeddings: no Code Assist embedding method is proved (the repository has none; the Gemini CLI client
stubs it), so no PASS entry exists. On `/v1internal` an `embedContent` call passes as on main.

**Surface table** (generated from `SURFACE`):

| Verdict | Family | Method | Route | Upstream method | Enforcement |
| --- | --- | --- | --- | --- | --- |
| PASS | generate | POST | `/{v1\|v1beta}/models/{model}:generateContent` | `generateContent` | app token, member pick, live model bound, quota and failover, usage; body wrapped in the Cloud Code envelope with the member project; labels dropped |
| PASS | stream | POST | `/{v1\|v1beta}/models/{model}:streamGenerateContent` | `streamGenerateContent?alt=sse` | app token, member pick, live model bound, quota and failover, usage; upstream is always SSE, the client gets SSE (alt=sse) or a JSON array |
| PASS | count | POST | `/{v1\|v1beta}/models/{model}:countTokens` | `countTokens` | app token, member pick, live model bound; no usage tokens counted; no project in the envelope (contract table) |
| PASS | interactions | POST | `/{v1\|v1beta}/interactions` | `interactions:createPerUserQuota` | app token, member pick, live model bound, quota and failover, usage; google-ai-plan members only (others get 501); body forwarded unchanged, SSE or JSON streamed back unchanged; no sub-path |
| PASS | models | GET | `/{v1\|v1beta}/models and /models (query pageSize, pageToken ignored)` | `fetchAvailableModels` | app token; the live pool list, never a static list |
| PASS | model | GET | `/{v1\|v1beta}/models/{model} and /models/{model}` | `fetchAvailableModels` | app token; cut from the live pool list |
| PASS | live | GET | `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` | `BidiGenerateContent` | app token, daily cap, app.models allowlist on setup.model, member pick and pre-setupComplete failover; WebSocket-to-gRPC bridge to aicode.googleapis.com |
| PASS | live | GET | `/v1beta/live` | `BidiGenerateContent` | app token, daily cap, app.models allowlist on setup.model, member pick and pre-setupComplete failover; WebSocket-to-gRPC bridge to aicode.googleapis.com |
| REFUSE | account | any | `/v1internal:onboardUser` | - | 403 `account_change`: This call changes the member account, so an app cannot make it. |
| REFUSE | account | any | `/v1internal:setCodeAssistGlobalUserSetting` | - | 403 `account_change`: This call changes the member account settings, so an app cannot make it. |
| PASS | ca-generate | POST | `/v1internal:generateContent` | `generateContent` | app token, member pick, quota and failover, usage; member project put in the envelope; no live model bound (agy uses tab, command and image models here) |
| PASS | ca-stream | POST | `/v1internal:streamGenerateContent` | `streamGenerateContent` | app token, member pick, quota and failover, usage; member project put in the envelope; no live model bound (agy uses tab, command and image models here) |
| PASS | ca-count | POST | `/v1internal:countTokens` | `countTokens` | app token, member pick; member project put in the envelope; no live model bound |
| PASS | ca-models | POST | `/v1internal:fetchAvailableModels` | `fetchAvailableModels` | app token, member pick; read; no model bound |
| PASS | ca-load | POST | `/v1internal:loadCodeAssist` | `loadCodeAssist` | app token, member pick; read; no model bound |
| PASS | ca-quota | POST | `/v1internal:retrieveUserQuota` | `retrieveUserQuota` | app token, member pick; read; no model bound |
| PASS | ca-quota-summary | POST | `/v1internal:retrieveUserQuotaSummary` | `retrieveUserQuotaSummary` | app token, member pick; read (agy 1.5.20 capture, session start); no model bound |
| PASS | ca-admin | POST | `/v1internal:fetchAdminControls` | `fetchAdminControls` | app token, member pick; read (agy 1.5.20 capture, session start); no model bound |
| PASS | ca-experiments | POST | `/v1internal:listExperiments` | `listExperiments` | app token, member pick; read (agy 1.5.20 capture, session start); no model bound |
| PASS | ca-user-info | POST | `/v1internal:fetchUserInfo` | `fetchUserInfo` | app token, member pick; read (agy 1.5.20 capture, session start); no model bound |
| PASS | ca-other | POST | `/v1internal:<any other method>` | `same method` | as on main: forwarded unchanged with the member token and project, member pick and quota; no local answer. Includes writeTrajectoryAcls, recordCodeAssistMetrics and embedContent. The agy path inventory of the fixture owner confirms the list of refused methods |
| REFUSE | files | any | `/{version}/files/..., /upload/{version}/files` | - | 403 `stored_resource_files`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | cachedContents | any | `/{version}/cachedContents/...` | - | 403 `stored_resource_cached_contents`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | batches | any | `/{version}/batches/..., models/{model}:batchGenerateContent` | - | 403 `stored_resource_batches`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | batches | any | `/{version}/models/{model}:batchGenerateContent` | - | 403 `stored_resource_batches`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | tunedModels | any | `/{version}/tunedModels/...` | - | 403 `stored_resource_tuned_models`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | corpora | any | `/{version}/corpora/..., /{version}/fileSearchStores/...` | - | 403 `stored_resource_corpora`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | corpora | any | `/{version}/fileSearchStores/...` | - | 403 `stored_resource_corpora`: The gateway cannot tie a stored resource to an app owner, so apps cannot create or read it. |
| REFUSE | operations | any | `/{version}/operations/..., /{version}/models/{model}/operations/...` | - | 403 `long_running_operations`: A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it. |
| REFUSE | operations | any | `/{version}/models/{model}/operations/...` | - | 403 `long_running_operations`: A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it. |
| REFUSE | operations | any | `/v1internal/operations/...` | - | 403 `long_running_operations`: A long-running operation is a stored resource with no app owner, so apps cannot poll or cancel it. |
| REFUSE | embeddings | any | `/{version}/models/{model}:embedContent, :batchEmbedContents, :asyncBatchEmbedContent` | - | 403 `no_quota_path_embeddings`: Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it. |
| REFUSE | embeddings | any | `(same)` | - | 403 `no_quota_path_embeddings`: Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it. |
| REFUSE | embeddings | any | `(same)` | - | 403 `no_quota_path_embeddings`: Code Assist has no embedding method with its own quota, so the gateway cannot enforce quota for it. |
| REFUSE | predict | any | `/{version}/models/{model}:predict` | - | 403 `no_quota_path_predict`: Image and video generation (Imagen, Veo) has no Code Assist path with its own quota, so the gateway cannot enforce quota for it. |
| REFUSE | predict | any | `/{version}/models/{model}:predictLongRunning` | - | 403 `no_quota_path_predict`: Image and video generation (Imagen, Veo) has no Code Assist path with its own quota, so the gateway cannot enforce quota for it. |
| REFUSE | unknown | any | any other path or method | - | 404 `unknown_path`: default deny |

### Claude usage body: one parser and the raw body (row 24.471)

- One reading rule for every path. `usageWindowsFromBody` (`src/identities/claude-usage-api.ts`) turns a provider usage body into the
  session, week and per-model week windows. The top-level `five_hour` and `seven_day` fields win. `limits[]` (`session`, `weekly_all`)
  fills a window the top level lacks. When both carry a figure, the top-level figure shows (the live rule since #520). Figures clamp to 0..100.
  `parseUsageBody` (the direct read) and `windowsFromUsageBody` (`src/cli/limits/claude-limits.ts`: the saved copy, `ais limits` and the
  console) both use it, so a saved copy gives the same windows as the direct read. Before this, the saved copy read only `limits[]`, and the week
  flipped between two figures every 60 seconds. Other `limits[]` kinds follow as extra windows on the host list only.
- The raw body. The direct read keeps the last provider body per member in `<cache>/claude-usage-body/<identity>.json` (mode 0600, random
  temp name), next to the saved copy. `redactUsageBody` is an ALLOWLIST with a strict shape per key: numbers, flags, ISO times (at time keys only, at most 9 fraction digits) and
  short labels (`kind`, `group`, `surface`, `currency` and the reason keys: lowercase snake_case; grant `label`: lowercase words joined by `-`;
  model `display_name`: plain words). The weekly breakdown stays as numbers, times and labels only: `seven_day_breakdown.as_of` and `window_started_at` (time keys), `rows[].percent` and `percent_of_limit` (a JSON number, 0 to 1000, never a numeric string), `rows[].key` (the `kind` label shape) and `rows[].display_name` (the model `display_name` shape); `weekly_scoped_shares[].limit_index`, `used_percent_of_weekly` and `allowance_percent_of_weekly` (numbers). Any other key there stays redacted. They help to find why a member at `weekly_all` 100 can still serve turns. A label with a token-shaped word (long mixed letters and digits, long hex, capitals inside a word)
  is replaced. An unknown key keeps only null, and its value becomes `"REDACTED"`. A key that names an identity or a credential (any case or camelCase) loses its
  whole subtree. A key name stays only as short lowercase snake_case, otherwise it becomes `"REDACTED"`. No header is kept. A body over 32 KB (bytes) is dropped. The redaction runs before the write, again on read, again in the
  admin route and again in the console.
- Who gets the body. Only the gateway usage reading asks for it (`withProviderBody` in `fetchPoolUsage`), so it rides on the shared reading as
  `providerBody` and `providerBodyAt` and every replica returns it. Every other caller of `fetchMemberUsage` gets none, and `poolStatus` strips
  it, so `GET /api/claude-swap` and `ais swap status --json` never print it.
- Access. The admin `GET /limits` row carries the body only with `?body=1` (admin token). The row always carries `noSessionLimit` when the
  stored body shows no 5-hour window. The console asks for `?body=1` only on `GET /api/limits?tool=claude&raw=1`. No web page shows the body.

### Extra routes (`src/gateway/routes.ts`)

These sit beside the plain pass-through. They use the same app key, pool, failover,
ledger and metrics. The model allowlist does not apply to them (a list, search or
speech call is not a model call); the daily token cap does.

- **Model lists**, `GET /models` or `/v1/models` (and `/models/<id>` where the
  provider has it), for every provider. An app gets what its allowed members can serve, not one
  member's plan (`src/gateway/models-union.ts`, board 13.190): the list is the union of every member
  the app may use (matched by `slug` or `id`; "list" visibility beats "hide", and
  that entry's fields come from a member that lists it; Codex entries in `priority`
  order; its own ETag), and `/models/<id>` is answered by the first member that has
  it. A member that fails is left out; if none lists, the first member's answer
  stands. Conditional headers are not sent on. A pin is a one-member pool and uses
  the same path. A model list consumes no quota. The reserve never refuses it, and
  an upstream quota answer passes through unchanged.
- **kimi** `POST /search` and `POST /fetch` (also under `/v1`), sent to the Kimi
  Coding `search` and `fetch` services. UNPROVEN live.
- **grok, two upstream hosts** (`grokHostOf` and `grokHostRoute` in `src/gateway/routes.ts`).
  Grok 1.0.79 keeps each of its two base URL variables as it is and appends one path segment:
  `GROK_CLI_CHAT_PROXY_BASE_URL` is the chat proxy and `GROK_XAI_API_BASE_URL` the xAI API.
  `ais gateway t3-instances sync` gives the native `grok` instance only `GROK_XAI_API_BASE_URL=<app URL>/xai/v1`
  (`src/identities/t3-instance.ts`, grok branch). The launcher derives `GROK_CLI_CHAT_PROXY_BASE_URL=<app URL>/cli-chat-proxy/v1`
  for the grok process; in a pod agent-run sets it. It must never be in the T3 entry (see "Grok twin removal"). The app path prefix names the host:
  `/xai/<rest>` goes to `https://api.x.ai/v1/<rest>` and `/cli-chat-proxy/<rest>` to
  `https://cli-chat-proxy.grok.com/v1/<rest>`. A `v1` segment of the client after the prefix is
  dropped, because each base holds its version. Under either prefix, `GET /models` (and
  `/models/<id>`) is the pool list of that host, `GET /api-key` and `POST /tokenize-text` are
  side calls (forwarded with the member's key, their errors never touch the pool, counted
  against the side daily limit), `GET /billing` keeps its account rule, and a POST of
  `/responses` or `/chat/completions` is a model call (model from the body, ledger, caps, pool
  pick and failover). Any other path under a prefix is sent on as a bare path is. The bare
  prefix names nothing (404). The bare form (an instance whose two variables are the app URL
  itself) keeps its behaviour: every path goes to the chat proxy, and no path selects the xAI
  API. The bare form was for the earlier built-in grok driver (`t3-grok-<identity>` now uses `/xai/v1`, see "Grok on T3 0.1.14"). Sources and the
  open points: docs/agents/tools-grok-kimi.md, "grok 1.0.79 upstream capture".
- **codex** `POST /v1/audio/transcriptions` (or `/transcribe`), sent to ChatGPT's
  `backend-api/transcribe` with the multipart body untouched. UNPROVEN live.
- **Account API, forwarded with the member's login** (`kind: "account"`, `src/gateway/account.ts`). One rule for every
  provider: a request for an account feature (usage and limits, reset credits view and spend, profile, plugins) is sent to
  the provider with the REAL login of the member the app maps to. A pinned app uses its identity; a pool app uses the member
  that owns the resource (below), else the member the pool would route to now (lowest utilisation). The member's token is
  added by the gateway and never returned; the app token is never sent on. Decision of 10 Nov 2026 (replaces the earlier
  "never let an app read account detail" design). These calls count as side calls (no token rows, the daily side limit and
  token cap apply, the reserve does not), are logged as app, class and status only, and one 401 gets one locked refresh.
  - **claude**: every `/v1/*` path is model traffic (messages, batches, complete, sessions, ...) on the model path (allowlist where
    the body names a model, ledger row, token cap, pool hold and failover), except `/v1/models` (side) and `/v1/oauth*`
    (account). Every other path goes to `api.anthropic.com` as an account call: `/api/oauth/*`, `/api/claude_cli*`,
    `/api/organizations/*`, telemetry, settings, hello. Telemetry-style calls (`/api/event_logging`, `/api/claude_code`,
    `/api/hello`, `/api/eval`) are logged but not counted against the daily side limit. Account calls
    holds a member, fails over or forces a refresh beyond the locked account one (profile answers keep the real account and
    organisation uuids). A
    pinned app forwards `/api/oauth/usage` whole. A pool app keeps the served windows of the least-used member and, when the
    query has `cedar_ember=1`, merges that member's real `cedar_ember` block in. `POST /api/organizations/<org>/reset_rate_limits`
    reads a fresh `cedar_ember` view of each member to find the one owning `grant_id`, and is sent with that member's login
    and organisation; when the org in the path differs from the member's (from its `/api/oauth/profile`, kept 10 minutes) the
    path is rewritten to the member's, so a stale local uuid still works.
  - **codex**: `POST .../rate-limit-reset-credits/consume` goes to the member with an unspent credit (the pin for a pinned
    app). Model traffic goes through the model path (ledger, token cap, pool selection and failover): `/backend-api/codex/*`, and
    writes to `/backend-api/conversation`, `/f/conversation` and `wham/tasks*`. The bare `/backend-api` is 404. Every other
    `/backend-api/*` path and `wham/*` / `api/codex/*` (including GET task listings) go to
    `chatgpt.com/backend-api/*` with the login and `chatgpt-account-id`. Pool apps still get the served `wham/usage` (windows
    of the least-used member) and the summed `rate-limit-reset-credits`; pinned apps get the provider's real bodies.
    Codex 0.166 reads `account/rateLimits/read` from `<chatgpt_base_url>/wham/usage` when its config sets `chatgpt_base_url`
    and `auth.json` holds a placeholder ChatGPT login whose `access_token` is the app token (how T3 Code shows limits).
  - **codex, ChatGPT app callers (no placeholder id)**: a request whose `chatgpt-account-id` is not the app's placeholder `ais-<app>`
    is the ChatGPT app, not the codex client. Under `/backend-api` it gets the member's real answer from ChatGPT for
    `accounts/check` and for the bare `GET /backend-api/models` (its own model and capability list, voice included). A codex client
    (placeholder id) keeps the served one-workspace answer and the codex model union. `/backend-api/codex/models` is always the union.
  - **Realtime websocket (voice), codex apps**: a `GET` with `Upgrade: websocket` on `/v1/realtime`, `/codex/v1/realtime`
    (to `wss://chatgpt.com/backend-api/codex/...`) or `/backend-api/[codex/]realtime...` (to `wss://chatgpt.com/backend-api/...`) is
    relayed by `src/gateway/realtime-proxy.ts`. The gateway checks the app token, picks the member as an account call does, opens the
    upstream socket with the member's own login and `chatgpt-account-id` (client credential headers and `Sec-WebSocket-*` are
    replaced), then accepts the client socket and relays frames unchanged. No frame is read or logged; one `request` line
    (`reason: codex:realtime`, status 101, or the refusal) is written. Other apps and paths never upgrade. UNPROVEN live: the upstream
    path is the one codex builds from its provider base (`<base>/v1/realtime`). The drain closes every open relay with 1012 (`closeAllRealtime`). A session counts once against the side daily limit and obeys the daily token cap (429). The local route (`127.0.0.1:47140`) strips `upgrade`, so voice works only when the client connects to the gateway directly; the local route logs one warning line when an upgrade arrives. No ledger row per voice session yet (follow-up). Read the line `"reason":"codex:realtime"` in the gateway log.
  - **kimi** `GET /usages` (`api.kimi.com/coding/v1/usages`), **zai** `GET /api/monitor/*` (`api.z.ai`), **opencode**
    `GET /usage` (`opencode.ai/zen/go/v1/usage`), **grok** `GET /billing` (`cli-chat-proxy.grok.com/v1/billing`, or the xAI
    host under the `/xai/` prefix): forwarded with the member's login.
  - **No usable login**: a pinned identity that is unknown, retired, logged out, unmanaged or without a credential, and a pool
    with no member (or with every member logged out), answer 409. A pinned app gets the reason; a pool app gets a generic text
    that names no member. A pool call skips logged-out members, as model calls do. An unknown app token is 401. Server-side
    failures answer 5xx: a failed member lookup, a failed token refresh (`refresh-failed`) or an unreadable organisation.
  - **Never forwarded (403)**: paths that mint a durable credential of the member, which would bypass the gateway:
    `create_api_key`, `api_keys`, `oauth_tokens`, `setup_token`, `access_token`, `oauth/token`, `oauth/authorize`
    (Claude and ChatGPT). The owner should know the app can still see account detail, but never obtains a key.
  - Classification reads the normal form of the path (repeated percent-decoding, `;params` dropped, lower-case, `//`
    collapsed); what is sent upstream is the client's spelling. A path that cannot be normalised is refused (404).
  - Organisation ids are fail-closed: for `/api/(oauth/)organizations/<org>[/...]` the org sent upstream is always the
    member's own (from its profile); if that cannot be read the answer is 502 and the client's org is never sent.
  - Account request bodies are capped at 1 MiB, read in chunks inside the body budget (413 over it).
  - An `aisg_` token in `x-api-key`, `api-key` or a Basic password is treated like the bearer by the CONNECT proxy.
  - All of this is UNPROVEN live.
- **CONNECT proxy** (`src/gateway/usage-proxy.ts`, board row 25.484): the proxy is restricted to a fixed set of hosts
  and never acts as a general forward proxy. It permits CONNECT only to:
  - the three intercepted vendor usage hosts on port 443 (`api.anthropic.com`, `opencode.ai`, `cli-chat-proxy.grok.com`),
    when the loaded TLS certificate covers the host name;
  - the pod-local TLS health host (`ais-gateway-health.invalid`) on port 443, answered locally with `{ "ok": true }` on
    `GET /health`, `HEAD /health`, `GET /` and `HEAD /`;
  - the pod-local kubelet probe (`isProbeTarget`), only when the client peer address is loopback, which dials the
    loopback literal directly.
  Every request on an intercepted host with an `aisg_` bearer (any method and path, body included) goes to that app's
  route. An `aisg_` token the gateway does not accept gets `401` and is never sent on. Other bearers go to the real host
  unchanged.
  Every other CONNECT request (including GitHub, Google or `agy` hosts, arbitrary public hosts, private addresses,
  non-443 ports, and intercepted hosts not covered by the certificate) is refused with `403 Forbidden` (reason
  `host not allowed`) and opens no tunnel. Malformed hosts (empty, trailing dot after single strip, or `..`) get
  `400 Bad Request` (`bad-host`). No `agy` proxy-user rule or `AIS_GATEWAY_CONNECT_AGY_ALLOW_HOSTS` variable exists
  because all nodes run `agy` proxy-free (`#1086`). The proxy never logs `Proxy-Authorization` header values.
  **Refusal counter** (row 23.466): every refused CONNECT adds 1 to `ais_gateway_connect_refused_total{reason}` (also
  when its log line is suppressed, capped at 20 lines a second). The reasons are a fixed set (`CONNECT_REFUSAL_LABELS`
  in `src/gateway/connect-guard.ts`): `host-not-allowed`, `private`, `node`, `bad-host`, `agy-allowlist`, `agy-blocked`,
  `no-deny-list`, `unresolved` and `other`. Every reason is present at 0 on a replica that runs a CONNECT proxy, so an
  alert can use `increase()`; the series is absent when no CONNECT proxy is configured.
- **Side routes** (lists, search, fetch, speech) pass the provider's 401/402/403/429 straight to the app: no login
  refresh, no pool hold, no failover. Side and served calls have no gateway limit by default; only when
  `AIS_GATEWAY_SIDE_DAILY_LIMIT` is set are they counted per app and day and answered 429 over it. No token rows are
  written for them. Codex reset credits
  are cached 60 s per app.
- Repeated slashes in any app path are collapsed before matching and before the path is sent upstream. Claude paths are
  matched after decoding, lower-casing and dropping `;params`.

### Claude limits for gateway-routed Claude Code

Claude Code sends model traffic directly to the configured `ANTHROPIC_BASE_URL`. The gateway URL must be HTTPS,
loopback HTTP for an explicit local setup, or plain HTTP on a cluster service host (a name that ends in `.svc` or
`.svc.cluster.local`, for example `http://ais-gateway.dev.svc.cluster.local:47130/<app>`). Any other plain HTTP host
is rejected. Claude Code reads plan limits from the fixed host
(`https://api.anthropic.com/api/oauth/usage`) and needs the `user:profile` scope.

The AIS Claude shim adds a process-local Bun preload for gateway entries. The preload rewrites only authenticated `GET`
requests to `/api/oauth/usage` and `/api/oauth/profile` from `api.anthropic.com` to the configured gateway app URL.
It supports native `node:https` and global `fetch`, preserves the query string, and requires the `aisg_` app token.
All other requests keep the native transport and destination. Cross-origin redirects do not carry the app token.

The shim passes both `user:inference` and `user:profile` in the gateway entry. Normal Claude accounts keep their existing
settings and transport. The preload is enabled only for that Claude process, and removes its own Bun option before child
processes start. It also removes generic proxy variables from the Claude launch environment.

#### Preload in a cluster agent pod

A pod does not start Claude with the ais launcher, so it sets the preload itself. The preload does the same work as
with the launcher. It redirects only the profile and plan-usage reads to the gateway app, and no other request.

1. Get the file. Run `ais gateway claude-preload --install=<path>` to write it, or `ais gateway claude-preload --print`
   to print it. The usual pod path is `/home/<user>/.ais/claude/account-preload.cjs`. Without `=<path>`, `--install`
   writes `~/.ais/claude/account-preload.cjs`. The agent image can also bake the file in at build time.
2. Set `BUN_OPTIONS=--preload <path>` and `AIS_CLAUDE_ACCOUNT_PRELOAD=1` in the Claude process environment.
3. Claude must have `ANTHROPIC_BASE_URL` (environment or the folder `settings.json`) set to the in-cluster gateway app
   URL, and `CLAUDE_CONFIG_DIR/.credentials.json` must hold the `aisg_` app token as `claudeAiOauth.accessToken`.

Claude Code passes its own `https.Agent` with every account call. The preload drops an `agent` whose protocol differs
from the gateway URL's (a plain HTTP cluster gateway): Node throws `ERR_INVALID_PROTOCOL` for an HTTPS Agent on an
`http:` request, and Claude Code then reports `rate_limits: null`. T3 Code shows that as "Could not read limits." on
every Claude instance (2 Dec 2026, all six T3 nodes). `test/identities/claude-account-preload.test.ts` keeps a case
with an HTTPS Agent against the cluster URL.

The preload does nothing when `AIS_CLAUDE_ACCOUNT_PRELOAD` is not `1`, when the base URL is not accepted, or when the
stored token does not start with `aisg_`. It removes its own marker and its own Bun option before child processes start.

`ais gateway claude-proxy <dir>...` writes the direct gateway app URL to `ANTHROPIC_BASE_URL`, removes generic proxy
settings and preserves the CA and bypass configuration. It also adds `user:profile` to a gateway credentials entry.
`--check` reports folders that still contain a generic proxy setting. Run a real `claude -p` turn on each folder after a
change.

### CONNECT routing

The cluster Service routes connections on TCP 47132 to ready gateway replicas. T3 Code can use the cluster hostname
from a host. Cluster pods use the Service address. The host installer no longer creates the optional local gateway unit.
If a host still needs the local model proxy, set `AIS_GATEWAY_CONNECT_UPSTREAMS=` in its unit environment to disable
the separate CONNECT listener.

### T3 Code account API (resets)

`ais gateway t3-proxy [--proxy=<url>] [--ca=<path>] [--check] [--remove]` makes T3 Code's own Anthropic account reads
(usage, reset credits and redeem) go through the gateway. It installs a preload at `~/.ais/t3/anthropic-proxy.cjs` and
upserts `NODE_OPTIONS=--require <preload>` (other flags kept), `AIS_T3_ANTHROPIC_PROXY` and `NODE_EXTRA_CA_CERTS` in
`~/.t3/service.env` (`T3CODE_HOME` honoured; the old file is saved to `~/.t3/backups/service.env.pre-anthropic-proxy.<epoch>`).
The preload acts only when the process is the T3 server binary and only for `api.anthropic.com`; every other host and
every other process stays direct. Never put `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` in `service.env`: T3 hands its
env to every child and the CONNECT proxy refuses all hosts but `api.anthropic.com`, so git, gh, npm and codex would
break in every thread. The command refuses to write them and fails when the file already has one; `--check` and
`ais doctor` report that and an out-of-date preload. The proxy URL comes from `--proxy`, `AIS_GATEWAY_CONNECT_PROXY_URL`
in `~/.secrets`, the environment, or the hostname of `AIS_GATEWAY_PROXY_URL` with port `47132`. The command skips old
loopback defaults. Set `--port` or
`AIS_GATEWAY_CONNECT_PROXY_PORT` to change the derived port. An explicit proxy URL always wins. T3 must be restarted to
apply a change; the command never restarts it.

### T3 Code model lists (Kimi ACP, OpenCode, ZCode)

kimi-code, OpenCode and ZCode do not list the models of a custom provider: they show only what their config names. AIS
keeps those lists equal to the gateway's `GET <base>/models` (`src/identities/t3-gateway-models.ts`). It scans every folder
under `~/.t3/gateway/` (`T3CODE_HOME` honoured), and reads the ZCode ACP launcher named in T3 Code's settings.json:

- `config.toml` (kimi-code, `KIMI_CODE_HOME`): for each `[providers.<p>]` with `type = "kimi"`, `base_url` and `api_key`,
  the `[models.<id>]` blocks of that provider become one per gateway model, in gateway order: `provider`, `model`,
  `display_name`, `max_context_size` (`context_length`) and `capabilities` (`image_in`/`video_in`/`audio_in` from the input
  modalities, `always_thinking` when `supports_thinking_type` is `only`, else `thinking` for a reasoning model,
  `dynamically_loaded_tools` from `supports_dynamic_tools`). Other keys of a block that stays, blocks of other providers,
  comments and every other table are kept. A `default_model` that names a model that is gone moves to the first gateway
  model. A file whose content already matches is not rewritten, whatever its formatting.
- `opencode.json`: for each `provider.<p>` with `options.baseURL`, `options.apiKey` and a `models` map, the map becomes the
  gateway ids; an entry that stays keeps its keys and `name` follows the gateway. `{file:...}` and `{env:...}` in the key,
  base URL and headers are resolved as OpenCode does. The request sends any configured provider headers.
- ZCode personal provider config (JSON): for each `acpRegistry` instance in settings.json. A managed Z.ai instance (`t3-zai-<x>-acp`)
  names its file by `ZCODE_HOME` (`<ZCODE_HOME>/v2/provider_config.json`); any other instance (one a user made, `t3-zcode-*`) by the
  `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` its launcher exports (a quoted path with spaces is read whole). Only the rule `ais-gateway`
  is synced, and only when its `api.baseUrl` is on the gateway origin of the entry (`ZCODE_GATEWAY_URL`) or of `AIS_GATEWAY_PROXY_URL`:
  the call carries the rule's key, so a vendor rule is never called and never rewritten. That rule has its
  `personalModelIds` and `modelOrder` set to the gateway ids, in gateway order. Its `providerModelRules` gain one entry per
  model: a rule that stays keeps its keys (`contextWindow` follows the gateway when the gateway gives one), a new model gets
  the gateway's context and output limits when present. Rules of other providers, `manualProviderModelRules` and every other
  key stay. A `defaultModelSelection` naming a model that is gone moves to the first gateway model. The file is written in the
  encoding of the ZCode CLI (strict schema, both rule lists, its key order).

Clients that list models themselves are not written. grok-build fetches the gateway list (`GET <xai base>/models`, the
pool union of the xAI host) into its own `models_cache.json`, and Codex fetches it through its CLI (the pool list is the union of the members).

A list that cannot be read (network error, non-2xx such as an expired upstream key, empty list) leaves the file as it is.
Files keep their mode. The host profile-sync daemon (`ais __profile_sync_daemon`) runs the sync at start and every
10 minutes in the background, logging changes and each new failure once, so a new gateway model needs no command.
`ais gateway t3-models` runs it now; `--check` writes nothing and fails when a list is out of date or unreadable. T3 Code
0.1.7 reads an ACP picker from the live config of the instance's latest session, so a new model shows after a new session
of that instance starts.

T3 Claude homes (`<T3 home>/gateway/pool-home`, `t3-claude-<id>`) are full copies of their source identity (the pool home maps
to the swap pool, `t3-claude-<id>` to identity `<id>`): `settings.json` with all keys, enabled plugins, plugin configs, marketplaces,
hooks and `cleanupPeriodDays`. Only the gateway auth and routing env keys, the attribution keys and the `ais claude-swap` hook differ.
The two plugin JSON files keep the absolute paths of the source, so the home reads the source plugin trees. For a restricted identity no
Jev, typesafe or telemetry plugin, marketplace, hook or env key is copied. `ais gateway t3-instance` builds the home this way
(`--source=<identity>|none`; `--like` only gives the binary path). `ais gateway t3-claude-sync [--check]` repairs or reports all homes;
the profile-sync daemon runs the check every 10 minutes and logs drift (`src/shared/t3-claude-sync.ts`).

### Z.ai in T3 Code: the ZCode CLI (`src/t3/instances/zcode.ts`, `applyZcode` in `sync.ts`)

Owner order, 30 Nov 2026: every T3 provider except Gemini runs its real CLI, the gateway is only a proxy to the original API,
all sign-in goes through it and AIS tracks all usage. For Z.ai the real CLI is ZCode (the headless CLI of the ZCode desktop app,
3.18.2 in the cluster images), started through its ACP server `zcode-acp-server`. The earlier entry (`glm-acp-agent` from the T3
registry, a community agent) is gone. The instance ids stay (`t3-zai-<x>-acp`), so the favourites, the audit and the cluster
adapter map keep working; the sync rewrites an old entry in place (also with `--only-missing`) and leaves the old `sessions`
folder on disk (and the `.gateway-token-sha` file of the old form: nothing reads it for a ZCode entry). The instances `t3-zcode-*`
that a user made are never planned or changed, and the model sync reads only the rule `ais-gateway` on the gateway origin.
The sync makes or moves an entry only after it has a model list (see "Provider file"), and on a host only when `zcode-acp` is installed.
A moved entry loses `config.agentId` and the whole `ACP_GLM_*` and `Z_AI_API_KEY` environment. It gets `ZCODE_HOME`, `ZCODE_GATEWAY_URL`,
`ZCODE_ENDPOINT_ORIGIN` and `ZCODE_PROVIDER`. The pool app stays Anthropic-style (`agents-zai`, ZCode calls `/v1/messages`). The sync never points the
pool at an OpenAI-style app. An entry of the earlier form that cannot move for a fixed reason (no app token, or only an OpenAI-style app) is a
`failed` item, not a silent skip (6 Dec 2026: such an entry posts `/chat/completions` to the Anthropic-style app and gets a 404). A skip that ends by
itself (no model list, no `zcode-acp` yet) stays `skipped`. Tests: `test/t3/instances-sync-zcode.test.ts`.

- **Entry.** `{driver: "acpRegistry", config: {source: "local", commandPath, commandArgs: []}, environment}`, no `agentId`.
  Environment (none is a secret): `ZCODE_HOME=<folder>/.zcode`, `ZCODE_GATEWAY_URL=<proxy>/<app>` and
  `ZCODE_ENDPOINT_ORIGIN=<proxy>/<app>` and `ZCODE_PROVIDER=ais-gateway` (pins the provider: the bridge otherwise picks its built-in vendor
  default when the file lists no model). The ACP server reads `ZCODE_HOME` for its own files, and the ZCode backend honours it
  only when the last segment is `.zcode` (otherwise the session database goes to the home folder of the user, shared by every
  instance). `ZCODE_GATEWAY_URL` is what the cluster adapter reads to find the gateway app.
- **Command.** A host gets the launcher `<folder>/zcode-launch` (mode 0755, written by the sync): it exports
  `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` and `ZCODE_PROVIDER`, unsets the proxy variables (the call to the gateway is direct), shortens
  a `TMPDIR` of more than 15 characters (the ZCode backend socket path must stay under 62 characters) and runs `zcode-acp server` by
  the absolute path the sync found (the managed npm folder, then `PATH`; without it the sync skips the instance and keeps the old entry). When the sync also finds `zcode` (the same folders), the launcher exports it as `ZCODE_BIN`, because T3 starts the launcher with a `PATH` that lacks the managed folder; a pod writes no launcher and keeps the `zcode` of its image. `ais gateway t3-acp` then puts the relay in front of it (the
  generic ZCode path); the sync keeps the relay's launcher as `commandPath` while it records this launcher as its original. A host
  needs `zcode-acp` (the npm package `zcode-acp-server`) and the ZCode CLI: `ais upgrade` installs both at pinned versions when a Z.AI T3 instance exists (docs/agents/upgrade.md). A pod gets the
  agent shim `<binaryDir>/zcode`; the cluster adapter runs the agent pod, which has the CLI and the token.
- **Provider file.** `<folder>/.zcode/v2/provider_config.json` (mode 0600): provider `ais-gateway`, `access.type: "api-key"`
  with the app token, `api.type: "anthropic-messages"` and `api.baseUrl: <proxy>/<app>`. ZCode then calls
  `POST <proxy>/<app>/v1/messages` with the token, which requires an `anthropic`-style `zai` app (the gateway forwards by app style only, never by request path). The model lists come from `GET <proxy>/<app>/models` (the live gateway list, gateway order, context and
  output limits): the sync reads them when it is given `fetch` (the live sync is), and `ais gateway t3-models` and the profile-sync
  daemon keep them equal later. When the gateway does not answer, the lists of a file that has models stay. A file with none makes no
  entry and moves no old one (`skipped`): there is no built-in list, and the bridge would use a vendor default model. Other rules and keys
  of the file stay. The file follows the strict schema of the ZCode CLI 3.18.2 (every object is `.strict()`; both `providerModelRules` and
  `manualProviderModelRules` are required) and its own key order (`canonicalZcodeConfig`), so the CLI does not rewrite it. The CLI
  writes the file with mode 0600 (temporary file, then rename), so a rewrite by the CLI never loosens the mode.
  **Model list of a zai app (30 Nov 2026):** `routes.ts` `modelsRoute` sends `GET /models` and `GET /v1/models` of every zai app, either
  style, to the vendor's OpenAI-compatible list (`.../api/coding/paas/v4/models`) with the app's own upstream key (Bearer for both
  styles). That is the list the gateway checks (`models-check.ts`) and that OpenAI-style apps read every day; the Anthropic base
  (`.../api/anthropic/v1/models`) was never seen to answer. A client of an Anthropic-style zai app therefore gets an OpenAI-shaped list
  (`{data: [{id, ...}]}`, no `display_name`). Chat is unchanged (`POST /v1/messages` still goes to the Anthropic base). The list is the
  vendor's own, never one that AIS makes up.
- **`v2/config.json` is never written.** It is the legacy credentials file of ZCode. The quota client of the ACP server reads the
  key from it and sends it to a Z.ai host (not to the gateway). Without that file the quota call fails before any request. A test
  pins that the folder holds only `v2/provider_config.json`.
- **Reasoning.** It is a separate ACP option, not a repeated model: the ACP server sends `configOptions` with id `thought` and
  category `thought_level`, and the model option is `<provider>\<model>`. T3's generic ACP reasoning field uses it. The level list
  per model is the fallback of the server (`low`, `high`, `max`) unless the provider file names levels; the sync writes none.
- **The one call outside the provider.** At each backend start the ACP server asks `GET <origin>/api/v1/client/configs` (an
  anonymous call that decides if the dynamic-workflow feature is on). `ZCODE_ENDPOINT_ORIGIN` points it at the gateway app. The
  gateway answers 401 (`bad_token`: the call has no token), and the server then treats the gate as off (fail closed). So the
  call never leaves the gateway, and no gateway route exists for it: a route would need an open path to a vendor host, or an
  invented answer. The cost is one 401 row per backend start in the request log, and no dynamic-workflow commands in ZCode.
- **Audit.** The provider file is the token evidence of the instance (`audit.ts`): its `api.baseUrl` must be the gateway host and
  name the app, its key must carry the gateway prefix. `ZCODE_ENDPOINT_ORIGIN` is checked like a base URL and must be set. The audit also
  fails when `.zcode/v2/config.json` exists, or when the provider file breaks the CLI schema (`zcodeProviderFileIssues`).
- **Not proved yet (no live run was made):** the exact reasoning level list of a custom model, the session index tables of
  `cli/db/db.sqlite`, whether the plugin marketplace and account calls of the CLI stay silent with egress denied, and the
  telemetry switch `ZCODE_MODEL_TELEMETRY_ENABLED`. The cluster proves the egress with one session on a synthetic prompt.

### T3 Code ACP agents: a failed turn shows its error (`src/acp/`)

T3 Code runs Kimi through an ACP agent from its registry (`kimi-code`). Z.ai runs the ZCode CLI (see above, it was `glm-acp-agent` until 30 Nov 2026). Grok runs as the `grok-build` ACP agent (since T3 0.1.14 retired the native `grok` driver, 7 Dec 2026; the old `t3-grok-<x>-acp` twin is removed by the sync). It
shows a turn as failed, with a message, only when the agent answers `session/prompt` with a JSON-RPC error. Measured on
18 Nov 2026 with each real agent against a stub provider:

| Agent | Provider 400, 429 or 5xx | What the thread showed |
|---|---|---|
| kimi-code 2.5.2 | answers `stopReason: "end_turn"`, no text; the reason is only in its session log | an empty, completed turn |
| grok-build 1.0.79 | JSON-RPC error `Internal error`, reason in `data.message` | "Internal error" |
| glm-acp-agent 1.17.0 | JSON-RPC error `Internal error`, reason in `data.details` | "Internal error" |

`ais gateway t3-acp` puts the AIS relay between T3 Code and these agents. It changes only the end of a prompt:

- `end_turn` for a turn the agent's own records say failed becomes a JSON-RPC error: `Turn failed: <reason> (HTTP <status>,
  <agent code>)`. For kimi-code the record is the `turn.ended` line the session's `wire.jsonl` got after the prompt: the
  relay notes the size of the log before the agent sees the prompt, so an earlier turn's failure is never taken for this
  one, whatever the clocks say.
- An error with a generic message (`Internal error`) gets the detail from its `data` as the message.
- `end_turn` after a turn with no output, when nothing is known about how it ended, is kept, with a notice before it:
  `[No reply: the agent ended this turn without any output and gave no reason.]` A turn the agent's records say ended
  well never gets the notice.

Turns the agent starts by itself (measured 18 Nov 2026, kimi-code 2.5.2: a finished background task wakes the agent with
no `session/prompt`). T3 Code has no run for such a turn. It shows none of its output, and it answers the turn's
`session/request_permission` by selecting the agent's reject option, so the agent tells the model "the user rejected the
approval request" although nobody was asked. The relay:

- never sends the client a permission request of a session with no open prompt. It answers it itself: with the same
  option kind the client chose for this session's last request, when the client chose an allow option within 250 ms
  (`AUTO_ANSWER_MS`: no person answers that fast, so the thread's mode approves by itself, as in full access); else
  `cancelled`, which the agent reports as a cancelled request, never as a rejection by the user. The relay's answer goes
  to the agent between the client's lines, never inside one.
- notes output a session sends while none of its prompts is open. Until a prompt of that session has output again, an
  empty answer gets `[No reply: the agent is busy with a turn it started by itself ...]` and not the plain empty notice.

The cause is removed at the source too: the cluster's Kimi `config.toml` files turn off its background tools (see
DynacomSolutions/.cluster `agent-runtime/README.md`).

Every other line passes unchanged, byte for byte, in both directions. Reasons are cut to 500 characters and
credential-shaped text is removed (`redactText`).

An agent that ends while a prompt is open (measured 25 Nov 2026 on a ZCode instance). A host process reaper stopped the
agent's systemd scope during two turns. The ACP stream only closed (`ACP protocol terminated`) and T3 Code showed its
default text, "Provider turn failed.", because it shows only the `message` of a JSON-RPC error on `session/prompt`. Now,
when the agent process ends (an exit code, or a signal) while one or more `session/prompt` requests have no answer, the
relay writes one JSON-RPC error for each open request id, flushes it, then ends. The message says why in plain words:
`The ACP agent <id> stopped during the turn: it was ended by SIGTERM.` or `... it exited with code 1.` It adds `The relay
received SIGTERM first, so something outside the agent stopped its process group or systemd scope.` when the relay itself
got a signal first, and `Last agent output: <last five stderr lines>` (redacted) when the agent wrote to stderr. The
message stays under 4096 characters. The agent's stderr still goes to the client's stderr unchanged. A prompt the agent
already answered is never answered again. When the relay gets SIGTERM, SIGINT or SIGHUP it forwards the signal to the
agent's process group (the agent runs in its own group, so what it started gets the signal too) and waits up to 3 seconds
(`SIGNAL_GRACE_MS`) for it to end. An agent that does not end is killed with its group, and the open prompts are answered
the same way. The relay acts on the agent's exit, not on the close of its streams: after the exit it waits at most 500 ms
(`STDOUT_DRAIN_MS`) for the rest of stdout and never for stderr, so a helper process that holds a pipe cannot keep it
waiting. No agent line follows the error answer. If the relay itself is killed without a chance to forward, the agent sees
its stdin close, and a stop of the relay's systemd scope still kills the whole group.

ZCode is not a registry agent. Its provider instance has `source: "local"` and a `commandPath` that names a launcher
script (it exports `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` and starts the ZCode ACP server). `ais gateway t3-acp` moves that
instance behind the relay too: it writes `~/.ais/t3/acp/zcode-<hash of the original path>`, one launcher per original
launcher (two ZCode instances with different launchers never share one). It records the original launcher (`ORIGINAL=`)
and starts `ais __acp_relay zcode --binary=<original launcher>` (probed with `--supported=binary`, so a T3 install record
never wins over the launcher that exports the config), or the original launcher directly when `ais` is missing or has no
relay. `__acp_relay zcode` has no agent adapter: it passes normal lines through and applies the shared relay rules
(generic error detail, fail-fast `pending:` / bounded `session/load|resume` timeouts, and silence keepalives). The
model-list sync (`src/identities/t3-gateway-models.ts`) follows the recorded original launcher to find
`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`, so it keeps working. `--remove` puts each original launcher back as `commandPath`.
A re-run changes nothing.

How it is installed: one launcher per agent in `~/.ais/t3/acp/<agentId>`, set as the "Executable override"
(`config.commandPath`) of each `acpRegistry` provider instance of that agent in `<t3Home>/userdata/settings.json`. T3 Code
starts the launcher with the registry's arguments and the instance's environment; the launcher starts
`ais __acp_relay <agentId> --fallback=<executable> <args>`, which runs the executable T3 Code itself installed (newest
record in `<t3Home>/caches/acp-registry/package-installs`, else the fallback written at install time). The agent always
starts: without `ais`, or with an `ais` from before the relay (the launcher asks `ais __acp_relay --supported` first), the
launcher starts the agent directly. T3 Code reads its settings file again by itself; sessions started after the change
use the relay, a running agent keeps going as it is. A backup of the settings goes to `<t3Home>/backups` and is never
written over; when T3 Code writes the file during the change, the command starts again and loses nothing. An instance
with its own override, or of another agent, is not changed. A second T3 Code folder (`T3CODE_HOME`) gets its own launcher
directory (`~/.ais/t3/acp-<hash>`). T3 Code itself is not changed.

- `ais gateway t3-acp --check` writes nothing and fails when an instance (a registry agent or a ZCode launcher instance)
  lacks the relay, a launcher is missing or out of date, the original ZCode launcher is gone, `ais` is missing or has no
  relay, or the registry has a newer agent version than the one installed.
- While the override is set, T3 Code does not install a newer agent version. To update: `ais gateway t3-acp --remove`,
  start the agent once in T3 Code, then `ais gateway t3-acp`.
- `ais gateway t3-acp --remove` takes the override out (a ZCode instance gets its original launcher back) and deletes the
  launchers.

### Gemini (agy) usage limit: snooze and wake (row 24.507)

Fault, 1 Dec 2026: a T3 Gemini thread (native `antigravity` driver, a `delegate_task` child) ended its run as "completed". Its final
message was the gateway limit text. Nothing snoozed the thread or woke it at the reset, and the parent got the limit text as the result.

Where the text comes from (measured with the real `agy` 1.5.20 against a stub gateway, 1 Dec 2026):

- The gateway makes it: `limitMessage` in `src/gateway/native-limit.ts` (`You've hit your usage limit (AIS gateway: ...; resets ...). Resets at <ISO>Z.`),
  sent as a Gemini-shaped `429 RESOURCE_EXHAUSTED` with a `RetryInfo` entry.
  When the reset time is unknown (no `retry-after`), the answer carries a `google.rpc.ErrorInfo` entry with reason `QUOTA_EXHAUSTED` instead
  (`withRetryInfo` in `src/gateway/errors.ts`, 5 Dec 2026). Proved with agy 1.5.20 against a fake server: a bare 429 makes agy retry 9 times over
  about 150 s before it fails with the raw text. With the `ErrorInfo` agy stops after one request and reports the quota error at once.
- agy turns that answer into a chat message and ends the turn normally. The ACP stream holds
  `agent_message_chunk` `"\n⚠ You've hit your usage limit (...). Resets at <ISO>Z.\n"` and then `{"stopReason":"end_turn"}`. There is no ACP error.
- A Google-shaped `QUOTA_EXHAUSTED` answer does not help: agy then shows `You have exhausted your quota on this model.` with no reset time,
  and still ends with `end_turn`. So the gateway answer shape cannot fix this.
- T3's own native driver finds a failed agy turn only by reading agy's local session log (`<profile>/antigravity-acp/conversations/<session>.db`).
  agy runs in an agent pod, and the T3 pod cannot read that file. T3 then sees `end_turn` and records a completed run. The log text
  (`RESOURCE_EXHAUSTED (code 429): ...`) has no `quotaResetTimeStamp` or `retryDelay`, so T3 would have no reset time even with the file.

The gateway keeps the validated absolute reset on a quota 429. It includes the reset in the message because agy can discard the metadata.
The pod runs `ais __acp_relay agy`. The relay holds the quota warning, including split chunks, and discards it on failure.
It reads only the final error step written during this prompt in the agent pod. Other text passes through.

T3's native Antigravity driver hides JSON-RPC prompt errors behind a general failure. It recognises ACP `stopReason: "refusal"` as a usage limit.
The relay sends that result and puts only the session ID and known reset in `_meta["ais/usage_limit"]`.
The cluster launcher makes the reset available to the native reader in the T3 profile before it forwards the result.
T3 records the error, snoozes the thread and resumes the same turn at reset. An unknown reset gives a refusal without a timer.
The relay never writes a quota message to chat or schedules a separate wake for this driver.
Other drivers retain their own error transport. The native Antigravity reader alone needs this local session step.

**Orphaned question cards (2 Dec 2026).** T3 can close an `elicitation/create` card (or a permission card) without a response and without
`session/cancel`, for example when a delegated child ends while the card is open. agy then waits for the answer and rejects every later
`session/prompt` with `-32603` ("the running prompt is waiting for a permission or question answer"). T3 shows only "Provider turn failed.",
so the thread stays stuck. The relay option `cancelOrphanedAsks` (on for agy only) keeps each ask it passed to the client until the client
answers it, sends `session/cancel` for the session, or the prompt ends. A new `session/prompt` for a session with unanswered asks first sends
the agent `{"result":{"action":"cancel"}}` per elicitation (`{"result":{"outcome":{"outcome":"cancelled"}}}` per permission request), then
`session/cancel`, then the prompt. The relay logs `acp-relay: cancelled orphaned elicitation <id> ... before new prompt`. A late client answer
to a cancelled id is dropped (`fromClient` returns null).

**Silence keepalive, active tool progress, and provider parity (`mo-6c8iie`, 26 Dec 2026).** During long silent commands or model waits,
T3's `idle_timeout` can terminate an active ACP session. `ais __acp_relay` runs a silence timer (`KEEPALIVE_INTERVAL_MS = 30_000`,
configurable via `keepaliveIntervalMs`, `0` disables) while any `session/prompt` is open and active, resetting on real child stdout and
stopping on prompt end, cancel, in-place recovery, or exit:
- **All six ACP agents (`agy`, `kimi-code`, `grok-build`, `glm-acp-agent`, `zcode`, `opencode`)**: when an open tool call is silent, the
  relay emits `tool_call_update` preserving the tracked `status` (never mutating `title`, carrying elapsed time in `_meta["ais/keepalive"]`
  and `elapsedMs`); when no tool call is open, it emits a non-polluting empty `agent_thought_chunk` with `_meta`. Keepalives bypass
  `fromAgent` so they never affect `EMPTY_TURN_NOTICE` or mid-stream recovery, and are re-validated per session and per tool call inside the
  ordered output `chain` right before writing so a completed tool card is never reopened and a cancelled prompt never gets a stray update.
- **Live task-log tailing (`pollToolOutput`) — `agy` only, with proof:** `agy` writes background shell output to
  `<gemini-dir>/antigravity-{cli,acp}/brain/<sessionId>/.system_generated/tasks/*.log` without streaming it over ACP while a command runs.
  `agyAdapter.pollToolOutput` (`src/acp/agy-turn.ts`) tails complete newline-terminated lines from those files (capped at 16 KiB per read,
  dropping oversized single lines until the next newline so secrets split across reads are never partially emitted, redacting each line while
  preserving newlines, and accumulating the latest `PROGRESS_TEXT_MAX` tail). The other five ACP agents (`kimi-code`, `grok-build`,
  `glm-acp-agent`, `zcode`, `opencode`) do not write per-command task log files to a documented local directory — they stream tool output
  over ACP directly and still receive the shared silence keepalives and active tool-call heartbeats.

**Transient `turn.agent_busy` retry on `session/prompt` (`mo-1dbrbp`, 26 Dec 2026).** When a wakeup or follow-up dispatches
`session/prompt` `<1s` after the prior turn completed, an ACP child (first observed on `kimi-code`: `AcpSession.assertNoActiveTurn()`)
can reject the prompt at entry with JSON-RPC error `data.code: "turn.agent_busy"` or message `"another turn is already in progress"`
while its previous driver settles. With full provider parity, `ais __acp_relay` enables bounded retry across all six ACP children
(`kimi-code`, `agy`, `zcode`, `glm-acp-agent`, `opencode`, `grok-build`) whenever `toAgent` is wired:
- Detects `error.data.code === "turn.agent_busy"` (case-insensitive) or `"another turn is already in progress"` in `error.message` /
  `error.data`. Unrelated `-32600` invalid-request errors and permission-wait errors pass through without retry.
- Suppresses the transient error and retries with bounded backoff (`DEFAULT_TURN_BUSY_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000]`,
  configurable via `turnBusyRetryDelaysMs` or `AIS_ACP_RELAY_TURN_BUSY_RETRY_MS`) using a fresh internal request id mapped back to the
  client prompt key, preserving the original prompt params.
- Cancelling (`session/cancel` / `$/cancelRequest`) or steering during a pending retry cancels the timer immediately and synthesizes
  `stopReason: "cancelled"` without waiting for the child. Child exit or in-place restart clears all pending retry timers cleanly so
  replayed prompts never double-send. Retry exhaustion surfaces the final JSON-RPC error honestly to the client.
- Mid-stream `"continue"` retries that hit `turn.agent_busy` are retried using the same bounded backoff.

### Codex credits per identity (`src/gateway/codex-settings.ts`, 13 Dec 2026)

Owner request (13 Dec 2026): named Codex identities may spend their purchased ChatGPT credits when a plan window is full.
OpenAI draws the credits itself once the plan windows are full. The gateway only stops refusing that member.

- The setting is per identity, never per pool. The file holds `{"creditIdentities":["<identity>", ...]}`. On a host it is
  `~/.ais/config/gateway-codex.json`. In a cluster pod, mount it from a ConfigMap and set `AIS_GATEWAY_CODEX_SETTINGS` to the
  mounted path. It is read again every 5 s. No file, a bad file or an empty list allows no identity. The identity names stay in
  the cluster repository, never in this one.
- `creditsCoverFullWindow` in `select.ts` covers a Codex member only when all of these are true: its window is full (100% or more), the
  usage read shows credits available (`extraUsageFromCredits`: `hasCredits` with a positive or unknown balance, or `unlimited`), and
  the setting names the identity. A member over the reserve but under 100% is never covered.
- A pool uses a covered member only when no member has plan room (`chooseGatewayPoolMember`). A pin uses its covered identity at once.

### Codex usage limits on a folder

`ais gateway codex-home <dir>...` sets up Codex folders (CODEX_HOME, for example T3 Code's) that run through the gateway
so Codex and `codex app-server` show real limits. It reads the app from the folder's
`[model_providers.ais-gateway] base_url = "<base>/<app>"`, takes the token from `AIS_GATEWAY_APP_<APP>_TOKEN` in
`~/.secrets`, then:

- writes `auth.json` (0600): a placeholder ChatGPT login whose `access_token` is the app token (the `id_token` needs a
  non-empty signature segment: codex 0.145 rejects an empty one);
- sets top-level `chatgpt_base_url = "<base>/<app>/backend-api"` in config.toml and `requires_openai_auth = true` on the
  provider, and removes `[model_providers.ais-gateway.auth]` (codex refuses provider auth combined with
  `requires_openai_auth`);
- sets `features.apps = false` for the gateway home. The placeholder login grants model and limit access through AIS.
  The built-in ChatGPT Apps server needs a ChatGPT session. Direct Codex logins can still use their own Apps;
- registers the folder in `~/.ais/gateway-codex-homes.json`.

Run the command again for existing gateway homes. A full `ais gateway t3-instances sync` updates T3's managed Codex homes.

`app add` and `app rotate` then rewrite `auth.json` in every registered folder of that app and report the count (never the
token); a failure there is reported and never hides the minted-token message. `--check` writes nothing and reports each
folder (`ok` or the problem).

### Automatic resets for every pool

Automatic reset is a setting of a named pool, for every provider that has a reset credit or grant API.
Today these are Codex (reset credits) and Claude (reset grants, the `cedar_ember` list behind Claude Code `/limit-reset`).
Kimi, Z.ai, Grok and OpenCode have no reset API. The console and the CLI list them as not supported and give them no toggle.
No account has its own setting. An account card shows only the last claim that its pool made on it.
The setting defaults to off. A setting change never spends a credit.

```sh
ais gateway auto-reset list [--json]
ais gateway auto-reset set pool <pool-name> on|off [--provider codex|claude]
```

The commands use `AIS_GATEWAY_ADMIN_URL` and `AIS_GATEWAY_ADMIN_TOKEN`. Add `--provider` when two providers use one pool name.
The console has the control on each pool of the Identities page. `ais limits` shows the pool settings and the last claims.

The gateway spends a reset only when all of these are true:
- The pool setting is on for the provider of the request.
- The provider sent a subscription 429 for the whole account (Claude: a rejected `5h`, `7d` or unified status header, not a rejection of one model window).
- Before it contacts the provider, the pool check accepts a cached full weekly reading of any age that is not stale. Pool selection refuses the request on the same figure.
  Before 28 Nov 2026 (row 21.405), a reading older than 45 s made the gateway answer a local limit and never renew.
  The 429 and the fresh reads below still decide the spend.
- The pool check acts only when a pool that holds a member of the app has the setting on. A pool that is off never probes.
- The pool check makes one provider call per 5 min per replica (`QUOTA_PROBE_INTERVAL_MS`) for one set of weekly reset times (one per member).
  The wait key holds `member@reset time`, never a capture time: Codex usage is read again every 45 s and would give a new key each time.
  Each reset time counts in whole minutes (rounded down), because a reset time without its own `reset_at` moves by about 1 s per read.
  A request that arrives while a probe and its recovery run (up to 35 s) does not probe too.
  It waits for the running renewal for up to 35 s (`FULL_POOL_PROBE_IN_FLIGHT_MS`) and then selects a member again. A restored pool has room for it. A client that leaves stops its own wait only.
  A probe that ends without a provider answer below 400 starts the 5 min wait. This covers a refusal, a failed recovery, a 5xx answer, the 5 s timeout and a client that left.
  A quota refusal without a recovery starts the wait, and wakes the waiting requests, as soon as it is known. They do not wait for the end of the leader's request. Any other 400+ answer starts it when the request ends, so a repaired media answer below 400 can still end it.
  A client that leaves before the spend POST starts stops the renewal. After the POST starts the renewal runs on (`onSpendStarted` in `RecoverInput`), because the credit is spent.
  The waiting requests then wake with the result. A restored pool loses its member holds and starts no wait, also when the leader's client has left.
  The replay after the renewal is for the client: it stops when the client leaves (also at the provider, with its stream), and an unused answer is discarded. Followers stay served.
  A restored pool starts no wait when the replay gives the leader no answer (the deadline, a replay that is not ok, not whole or not a passing stream, or an error). `recover` returns the restored member without a response. The leader then gets the same error answer as after a failed renewal, and the caller clears the probe (row 21.414).
  The member is kept and its holds are released before any stop check, so a drain or the deadline right after the restore starts no wait.
  A replay that is a proven quota refusal is the exception: a 402, a 429 that proves the quota, or a usage-limit event in a passing stream. For Claude the 429 headers prove it (`provesSubscriptionExhaustion`). For other providers a bounded read of the body proves it (a usage-limit error). The gateway holds that member again, `recover` returns nothing, and the 5 min wait starts as after a failed renewal. A proven Codex 429 gets the long hold until the `resets_at` time of its body, as a first proven quota 429 does (without that time, the 5 min default). A Claude 429 holds until its reset header. A 402 on the replay sets no hold, because `holdQuota` sets none for a 402 without the exhaustion marker. Only the 5 min wait starts. Otherwise each request could cost a send, usage reads and a replay until a hold formed.
  A short rate-limit 429 on the replay (no `rejected` status for Claude, no usage-limit body for Codex) proves nothing about the quota. `recover` returns the restored member, no hold is set and no wait starts.
  Inside the wait, the client gets the gateway's own full-pool answer.
  A changed reset time, or a provider answer below 400, ends the wait at once.
- A live usage read of every routed member proves a full weekly window with no paid headroom. Codex names it `week` and Claude names it `seven-day`.
- A live grant or credit read lists a usable credit. For Claude only a `full` grant counts, with an absolute expiry. A grant read again just before the POST must still match.
- One durable claim wins the race in PostgreSQL. Only one claim spends at a time, across all gateway replicas.

Claude spends the named grant with the stored gateway credential and the claude-cli User-Agent. A grant ID is used once by the automatic path.
An unclear answer is an unknown outcome and the gateway never sends a second POST for that claim.

Send the admin bearer token with every request.
- `GET /limits/auto-reset` lists every provider: `{ providers: [...] }`. A supported entry has `provider`, `supported: true`, `pools` and `memberClaims`.
  A pool has `name`, `enabled`, `members` and `lastClaim` when it has history. `memberClaims` maps a member to the last claim that a pool made on it.
  An unsupported entry has `supported: false` and a `reason`.
- `GET /limits/{provider}/auto-reset` returns one entry. `GET /limits/codex/auto-reset` is the path that Codex used first, and it still works.
- `PUT /limits/{provider}/auto-reset/pool` takes `{"name":"example","enabled":true}`. A provider without a reset API answers 400.
- `PUT /limits/{provider}/auto-reset/identity` answers 410. The identity setting was removed (27 Nov 2026) and the route writes nothing.

Codex pool rules stay in `codex_auto_reset_settings`. The new table `auto_reset_settings` holds the rules of the other providers.
The migration `0022_auto_reset_every_pool` copies and rewrites no stored rule. Old identity rows stay in `codex_auto_reset_settings`.
No query reads them, so they have no effect and never become pool settings.

### Reset log (`src/gateway/reset-log.ts`, table `reset_log`, migration 0024)

Every reset attempt that goes through the gateway writes one row, on every path: manual Claude (`POST /limits/claude/:identity/resets/:grant`), manual Codex (`POST /limits/codex/:identity/resets/use`),
the Codex pool route (`confirmPoolReset`), the resets that an app sends through the proxy (`account.ts`) and the automatic engine for Claude and Codex (`createAutoResetRecovery`, option `resetLog`).
Only gateway paths log. The local console with no gateway admin configured spends a reset on the host and writes no row. `GET /api/logs/resets` then answers `configured: false`.
The row is written in the same code path as the reset. No path can skip it. The table is append-only and never pruned. Nothing else in the gateway deletes from it.
Only a row with outcome `reset` is updated, once, to fill `after` and `after_at` from the first stored usage reading that is newer than the row (`createUsageSource` option `onReading`).
A row of any other outcome keeps `after` null for good, because no window changed.
The write is never awaited on a response path. `finish` counts the attempt in the metric at once, then writes in the background. The logger keeps each write in a set, and `drain()` (called by `stop()`) waits for them.
A failed write is tried three times (waits of 250 ms and 1 s). At drain, the waits are skipped and each try starts at once. At most 1000 writes may wait. A write over that limit is dropped.
The logger makes one `attempt_id` (a UUID) in `begin`. Every try of the write sends it. The column is unique and the insert uses `ON CONFLICT (attempt_id) DO NOTHING`.
A try that timed out may still land later, so a retry never adds a second row. A write that fails every try, and a dropped write, count in
`ais_gateway_reset_log_write_failures_total{provider}` and log one short line with no secret. A failed write never blocks or fails a reset.
`ais_gateway_resets_total{provider,trigger,outcome}` counts every attempt, also when the write fails.
Each row has `at` (the attempt ended, the row was made) and `started_at` (the attempt started, null for an old row).
The list order is `at` descending, then `id` descending. `nextBefore` and `before` are one opaque cursor (base64url of the `at` and `id` of the last row), not a row ID.
The list of distinct identities is cached for 60 seconds. A new identity joins the list at once only on the replica that wrote it. Other replicas show it within 60 seconds.
`before` holds every window of the latest cached reading before the reset (the decision reading for the pool route and the automatic engine).
Free text goes through `redactText`. `grant_id` is a credit or grant ID only.

| Path | actor | outcome mapping |
| --- | --- | --- |
| Manual Claude (admin route) | `user`, or `user:<name>` from the `X-AIS-Actor` header (the console sends `console`) | `reset`, `no_credit`, `already_redeemed` by the answer. `nothing_to_reset` and a refusal before the POST (400, 403, 404, 409, 429; the profile endpoint unreachable or without an organisation; `postAttempted: false`) are `rejected`. A lost or unclear answer is `error`. |
| Manual Codex (admin route) | same | the same mapping |
| Claude reset from an app (`POST /api/organizations/<org>/reset_rate_limits` through the proxy, `account.ts`) | `app:<app name>` | the relayed answer goes through `claudeManualOutcome`. A refusal status (400, 403, 404, 409, 429) is `rejected`. Another status or an unreadable answer is `error`. A missing organisation or login, a client that left before the POST, a 401 and a reset that finds no pool member (message "no pool member owns this grant", identity `pool:<app name>` for a pool app) are `rejected`. |
| Codex consume from an app (`POST .../rate-limit-reset-credits/consume` through the proxy, `account.ts`) | `app:<app name>` | the relayed `code` goes through `codexResultOutcome`. A status or a thrown error goes through `failureOutcome`. A fence or a missing login is `rejected`. |
| Codex pool route | `pool-route`, or `pool-route:<name>` | POST answered `reset` is `reset`, also while the relief check is pending. `already_attempted` is `already_redeemed`: the message says "repeat confirmation of an earlier attempt (local journal)" when the local journal holds the attempt (for example one that ended as `pending`), and says that the provider reported it when the provider answered `already_redeemed`. An error before the POST is `rejected`. A declined or changed pool is `no_credit` or `rejected`. A sent POST with no recorded answer is `error`. |
| Automatic Claude and Codex | `auto-reset-worker` | claim `reset` is `reset`. Provider `no_credit` or `already_redeemed` keep their names. A claim `rejected` is `rejected`. A claim `unknown` is `error`. |

`account` is set only where the credential is in hand (the pool route). It is `null` on the other paths. `pool` is set for automatic and pool-route rows.
`GET /reset-log` on the gateway admin API reads the log (same admin token as the other routes). The console serves it as `GET /api/logs/resets`. See `docs/API.md`.

### Model list check (`src/gateway/models-check.ts`)

`GET /models-check` on the admin API (admin token only; query `provider`, `id`) compares, for every managed identity and the pool of each provider that has a pool app, the provider's own model list with the list that each app serves. It reuses `routeFor`, `poolModels` and `mergeModelLists`, so it is the code path of `GET /<app>/models`, not a copy. It reads model list endpoints only, with a shared per-run fetch: one read per (URL, login), a global limit of 6, one at a time per login, an 8 s timeout, and a 30 s cache with single flight (a second request shares a run that is still going, and the cache age counts from the end of the run). A whole run has a 60 s deadline that never throws: reads that are not done show a `timeout` stage and finished reads stay; only the gateway drain aborts a run (admin answers 503 "the gateway is stopping"). Before it reads an app, the check applies the daily token cap of the real route (a read of `usageSince`, never a count); an app over its cap shows a 429 `route` stage. The daily count of list, search and speech calls is NOT checked: the store has no read-only reader for it, and `bumpSideCount` counts. The page shows a list that could not be read as "Not available: <stage> (<status>)", never as an empty list. A revoked app is listed and not read. The answer holds stage results, status codes, error classes and a 12 character login fingerprint, no token. The console serves it as `GET /api/models`. See `docs/API.md`.

Codex lists models only for a named client. OpenAI rejects requests without `client_version` (HTTP 400) and hides newer models for older CLI versions. Both proxied client requests and internal gateway reads (`models-check` and `listAppModels`) call `listUrl` (`models-union.ts`), which always sets `client_version` to `codexListClientVersion()` (`AIS_GATEWAY_CODEX_LIST_CLIENT_VERSION` env var if valid semver, else `CODEX_LIST_CLIENT_VERSION` = `"99.0.0"` in `providers/codex.ts`). Every Codex client receives the full unfiltered list and shares the same cache entry. Without `client_version`, the check showed "Provider request failed" for every codex row (30 Nov 2026), while codex turns still worked. The index row carries `upstreamFailedStatus` and `upstreamFailedDetail`, so the page shows the HTTP status and a short cause. The cause passes `redactText`, `redactLinks` and a UUID filter. A pool with no active member says "the gateway pool has no active member" instead of "no pool member answered".

### Codex model list cache (`src/gateway/models-cache.ts`)

Cause (5 Dec 2026): about 45 Codex workers read `GET /<app>/models` at the same time, and upstream answered every read with 429. T3 then used a stale catalogue without `gpt-6.2-sol`, and `thread/start` stalled.

The gateway now keeps one Codex model list for each upstream account (identity). Every app on that account, and every gateway replica, shares it. Storage is L1 memory plus the HoardDB KV (`SwrCache`, key prefix `codex-models:`, the key also holds the URL because of `client_version`). No new store.

- Fresh for 5 minutes. After that, a stale list is served at once and one background read refreshes it (stale window 24 hours).
- Single flight: one upstream read for each account at a time on a replica. The shared read has its own 15 s timeout, so one client abort does not cancel it for the others.
- An upstream 429, 5xx or bad body is never cached. A stale list is served with 200 and one `codex_models_stale_served` log line. A failed read starts a 30 s backoff for the background refresh of that key, and only when the key has a list to serve.
- A key with no list is never refused from a stored marker: it always calls upstream. Parallel callers share that one read and all get its answer. The gateway stores no error for a later caller and never answers with an empty list.
- Hold check: `/models` answers before the member pick and before any hold code. A 429 on `/models` sets no hold and does not count against the account. A test proves that `/responses` still goes upstream after it.
- The only gateway-made `/models` reads are the model list check (admin `GET /models-check`) and the Gemini live list (`listAppModels`). Both use the same cache for Codex. They do not cause the storm: the client fan-out does.
- Metric `ais_gateway_codex_models_cache_total{event}`: `hit`, `stale`, `upstream`, `upstream_error`.

Every provider but Gemini now uses the same cache (`ModelsListCache`, key prefix `<provider>-models:`, owner rule 7 Dec 2026: never an empty list while a last-good list exists). Grok, Claude, Kimi, Z.ai, OpenCode, SubQ and Bedrock keep one shared list per account and URL, fresh 5 minutes, stale one day, one read at a time, KV shared across replicas. An error, a non-list body or an EMPTY list is never stored and never replaces a good list. A key with no list always calls upstream (no refusal from a stored marker, hold or error), and parallel callers share that one read. Its error goes to those callers with the upstream status, headers (without hop-by-hop headers) and body, and nobody gets it later. Gemini is exempt: its list carries live quota and GeminiState keeps its own cache of model ids. Metric `ais_gateway_models_list_cache_total{provider,event}`. The proven cause of the missing Grok picker entries is the T3 0.1.14 retirement of the native grok driver ("No V2 provider adapter is registered"); the gateway was healthy. This cache only guards against upstream failures. It covers the list route only: a single-model read (`/models/<id>`) goes live. The key holds provider, account, URL and the list-relevant request headers (`x-grok-client-version`, `anthropic-version`, `anthropic-beta`), so one caller's headers never decide the answer of another; Codex keeps its original key. The empty-list rule applies to Codex too: an account with a truly empty list reads upstream again after the 30 s backoff of its background refresh. Bounds: the key space is small. The query is limited to `client_version` and `limit` with short values (sorted), and header values are sorted, deduplicated and limited to 16 short tokens. Any other read goes live and is not cached. Each cache holds at most 512 entries in memory (expired first, then the oldest), a replica writes at most 1024 distinct keys to the KV store per stale window, and the backoff map holds at most 256 keys.

### Codex reset outcomes that need reconciliation

Before a pool or automatic reset POST, the gateway commits an account guard in PostgreSQL under the shared redemption lock.
All gateway reset routes check the guard by canonical identity or provider account ID.
If either credential lacks a provider account ID, the guard blocks the spend because the gateway cannot rule out an alias.
Pending accounts remain in pool usage calculations. The gateway excludes their credits from reset selection.

A valid provider outcome records both credit IDs and clears the account guard in one write.
If the response omits the credit field, the gateway uses the requested ID as the effective credit ID.
The gateway retains credit-level protection for both IDs. A different credit ID does not verify the selected reset.
The pool confirmation reports pending if the outcome write fails or the response is invalid.
Automatic claim summaries include `spendPending: true` while the account guard remains.

An exact reservation can be released when the sending process proves it never sent the POST.
A crash or missing receipt can leave the account guard in place indefinitely.
To reconcile it, verify the original outcome with the provider using the redemption request ID.
Record the verified outcome and reported credit ID on the exact journal entry in the same database write that clears the guard.
Keep the guard if no provider evidence identifies the outcome and reported credit.
An inventory refresh, natural reset or change in usage does not clear this guard. Inference and usage reads remain available.

### Kimi uploads the provider marked as failed (`src/gateway/media-recovery.ts`)

kimi-code uploads each image and video to Kimi's file service (`POST /v1/files`) and sends the returned id in the chat
request as `ms://<id>`, caching the id on disk. Kimi answers some uploads `200` with `"status":"error"` (measured 18 Nov
2026: `image moderation unavailable` for images with a side under about 16 px, `parsing failed` for bytes it cannot read).

- **Upload**: a 2xx answer to `POST [/v1]/files` whose body says `status: "error"` is answered `422` (OpenAI error shape,
  `upload rejected by provider: <status_details>`). kimi-code then sends the image inline and keeps no id. The request log
  shows `"reason":"upload_rejected"` with the provider's note.
- **Chat**: the gateway never rewrites `ms://` media parts in Kimi chat request bodies and never looks up or retries refused
  chat requests. Upstream 4xx answers pass through to the client unchanged.

A turn that still fails is silent in T3 Code: kimi-code's ACP server ends a failed turn with `stopReason: "end_turn"` and
only logs the error (its own design note says ACP has no failed stop reason). Neither the gateway nor AIS can change
that; the session's `agents/main/wire.jsonl` (`turn.ended`, `reason: "failed"`) and the gateway request log hold the reason.

### Public host

`/metrics`, `/healthz`, `/readyz` and `/browser/pair*` answer 404 when the request names a public host (Host or
X-Forwarded-Host is in `AIS_GATEWAY_PUBLIC_HOSTS`, comma-separated; no default is compiled in, so the deployment must set it); the pod address still works for probes and
vmagent. Every `cf-*`, `x-forwarded-*` and `x-envoy-*` header, `cdn-loop`, `forwarded`, `x-real-ip`, `x-request-id`, `x-client-ip` and `true-client-ip` (Cloudflare Access JWTs and client credentials included) is removed before a
request goes to a provider. The side-route daily count lives in the gateway database (table `gateway_side_counts`); if the
database cannot answer, each replica counts in memory and an owner alert (`side-count-unavailable`) is raised.

The path is matched after repeated percent-decoding, slash collapsing and lower-casing. A path that cannot be decoded (a stray
`%` escape) cannot be shown to be harmless, so on a public host it is treated as one of the operational paths and answers 404.
Side-count database calls are limited to four at once; the rest queue for a slot within the same time limit, and only a
database error or running out of time falls back to memory and raises the alert.

The live proof lives in `test/gateway-e2e/` (one script per provider using the
unmodified official SDK, configured with `AIS_GATEWAY_URL` and `AIS_GATEWAY_TOKEN`
only) and `test/gateway-e2e/run-in-cluster.sh <script>`, which runs one from a
throwaway pod outside the `dev` namespace.

## Device pairing (`src/pair/`, `src/gateway/device/`, `ais gateway pair`)

A machine joins a gateway by scanning or pasting a QR code. No tunnel, no kubectl and no manual token copy. The machine ends up with
`AIS_GATEWAY_PROXY_URL` and `AIS_GATEWAY_DEVICE_TOKEN` in `~/.secrets` (mode 0600). With the device token it asks for
24 hour app tokens (`POST /api/device/apps/:app/token`) for the apps that the console user chose. The device token never reaches
the proxy path and never sits in the database in clear (SHA-256 hash only, like an app token). Revoking a device stops new
app tokens and ends every token it minted, at once (each minted token record names its device).

Two modes, one QR text `ais-pair:1:<base64url JSON>` (at most 512 bytes; `src/pair/payload.ts`, no Node imports, so the console
can read it):

| Mode | QR content | Who connects to whom |
| --- | --- | --- |
| `lan` | `{m, ips (max 4), port, pub, nonce, exp}` | The gateway (reverse push) posts the sealed grant to the device. |
| `remote` | `{m, g, s, exp}`; no secret | The device polls the gateway (`POST /api/pair/poll`) until a console user approves. |

- Crypto (`src/pair/crypto.ts`): X25519 ECDH between a fresh sender key and the device key, HKDF-SHA256 (salt = nonce, info
  `ais-pair-v1`, 64 bytes: AES key and acknowledgement key), AES-256-GCM with AAD `v1|mode|nonce|devicePub|senderEphemeralPub`.
  The device returns an HMAC acknowledgement that only the key holder can compute. The 6-digit verification code (SAS) is a hash
  of public values. Remote: the device shows it and the console user types it in the approval; one wrong code ends the session.
  LAN: the code binds the device key, the nonce AND the sender key `epk` of the grant (`lanSasCode()`), so it exists only after the
  push. The push answer returns it (`{device, apps, sas}`) and the device shows it after it opened the grant. The user compares the two
  and presses Enter on the device only when they match; on a mismatch the user revokes the device. A push that sends `sas` is refused (400).
  `validDevicePub()` (trial DH, refuses all-zero and low-order points) runs before any binding is made, in `/api/pair/start`, approve and push.
- Reverse-SSRF guard (`src/pair/lan-target.ts`, built on `classifyAddress()` of `connect-guard.ts`). The QR is untrusted input.
  Only literal strict RFC 1918 and IPv6 unique-local (`fc00::/7`) addresses pass. At most 4 addresses, one port 1024 to 65535, fixed
  path `/pair`. Loopback, link-local (the metadata address), IPv4-mapped IPv6, NAT64, 6to4, public and every name are refused.
  The gateway's own interface addresses and `AIS_GATEWAY_PAIR_DENY_ADDRESSES` (the cluster pod, service and node ranges) are refused too.
  In a cluster (`KUBERNETES_SERVICE_HOST` set) an unset deny list refuses EVERY target (fail closed); `none` opts out on purpose.
  Shared address space (RFC 6598) needs `AIS_GATEWAY_PAIR_ALLOW_CGNAT=1`. Do not widen this list.
- Push (`src/pair/lan-push.ts`): dials the checked literal address (no lookup, so no rebinding), `redirect: "error"`, 3 s per address,
  response read up to 1 KiB, and the device acknowledgement must verify. The caller gets `ok` or `unreachable`, nothing else.
  A failed push revokes the binding that was made for it.
- Gateway routes. Public (proxy port, mounted before `/:app`; `api`, `pair` and `device` are reserved app names):
  `POST /api/pair/start` (10 a minute per client, and at most 200 pairings waiting for everyone: more get 429), `POST /api/pair/poll`
  (60 a minute), `POST /api/device/apps/:app/token` (device bearer; 60 a minute), `POST /api/device/revoke` (device bearer; the device
  gives up its own binding, which `ais gateway pair` uses when it replaces an old pairing). Admin: `POST /pair/sessions/:id/approve {apps, sas, gateway?}`, `POST /pair/lan/preview {qr}`
  (whether the target would pass; no code), `POST /pair/lan/push {qr, apps, label?, gateway?}` (5 a minute; answers the code),
  `GET /devices`, `POST /devices/:name/revoke`. The grant holds the gateway URL from the request or from
  `AIS_GATEWAY_PAIR_PROXY_URL`. A session lives 5 minutes and is claimed once (the claim deletes the row). An approved grant that
  nobody collects leaves an active binding: the expiry sweep (on `/api/pair/start`, `GET /devices`, and a late poll or approval)
  revokes the binding of every expired approved pairing.
- Rate limit key (`clientIp()` in `src/gateway/pair-common.ts`, shared with browser pairing): the TCP peer address is the client, and the
  rightmost `X-Forwarded-For` entry counts only when that peer is a trusted proxy. Default trusted peers: private, shared (CGNAT),
  link-local and loopback addresses (the in-cluster ingress); a public peer can never forge its key. `AIS_GATEWAY_TRUSTED_PROXIES`
  (addresses and ranges, or `none`) replaces that default. The global cap on pending pairings is the real bound: the per-client limit
  alone cannot bound the table when the client controls its key.
- Tables (migrations 0031 and 0032): `device_bindings` (hashed device token, `apps`, `state`), `device_pairings` (sealed grant, never a
  plain token) and a `device` column on `gateway_tokens`. The column is the only marker of a device-minted token; the prefix says nothing.
- Metric `ais_gateway_device_pair_total{event,outcome}`: events `start`, `approval`, `claim`, `lan_push`, `revocation`, `app_token`; fixed
  outcome labels only (no device name, no text).
- CLI (`src/cli/gateway/pair.ts`, QR renderer `qr-terminal.ts` on the pinned `uqr` package): `ais gateway pair [--gateway=<url>] [--label=]
  [--lan-port=] [--timeout=] [--invert]`. LAN mode binds one socket per private LAN address (never a wildcard), shows the QR (no code
  yet: the code binds the sender key of the grant) and waits for the push, then shows the code from the received grant. The user must
  type that code (or `y`) after comparing it with the code in the console push answer; Enter alone, `n` and any other text refuse, and
  only then are the secrets saved. A refused grant is revoked with its own token (`POST /api/device/revoke`), else the CLI names the
  device to revoke in the console. When `AIS_GATEWAY_PROXY_URL` already holds another gateway, the CLI shows both and needs an explicit `y`
  before it replaces it. After a save that replaces an old device token, the CLI revokes the old binding with the old token (best
  effort; it says how to do it by hand when that fails). Remote mode polls every 2 s. No secret is printed.
- Minted app tokens are plain rows that expire after 24 hours and carry `device` (the binding name). Each mint prunes the expired ones
  of the app (`pruneDeviceTokens`) and refuses with 429 at 20 live ones for the device (`MAX_DEVICE_TOKENS_PER_DEVICE`, per app) or at
  500 live ones for the app, so one device cannot fill the app for the others and the proxy token scan stays bounded. They do not
  count in the instance-token generation. `putDeviceBinding` inserts only: a name clash fails and never overwrites another device's
  token hash. A device revoke caps every token of the device at once (`capDeviceTokens`); a mint that races a revoke re-reads the state
  after its insert and caps its own token. `ais gateway app rotate` caps the device tokens of the app at the overlap too (overlap 0
  ends them now). The binding survives a rotation: the device may mint a new token of the new generation, so revoke the device to cut it off.

## Operations notes

- The request log (one JSON line per request on stdout) says why a provider refused: an `upstream_error` line carries
  `upstream: {type, code, message}` from the provider's error body (first 64 KiB read, message cut to 300 characters,
  tokens, keys, e-mail addresses and long opaque runs removed; `src/gateway/upstream-error.ts`). A call that failed
  before any answer has `reason` set to the failure's code or class (`ECONNRESET`, `TimeoutError`). A line with status
  400 or more also carries `method` and `path` (the app path without its query string, for every provider; a Gemini line
  keeps `method` as its Code Assist method, see "Refusal details"), so a 404 shows which path failed. Request bodies,
  whole response bodies and headers are never logged.
  `kubectl -n <ns> logs deploy/ais-gateway | grep upstream_error`.
- An error inside a 200 answer (the provider sent the HTTP status first, then failed in the body) is found while the bytes
  stream past, with no change to them and no added wait (`UsageTap.streamError()` in `src/gateway/usage.ts`). It covers
  the Responses `error` and `response.failed` events, a Chat Completions `{"error":...}` chunk, an Anthropic `event: error`
  and a failed non-streamed body. The gateway then writes one `{"event":"stream_error",...}` log line per response with
  `app` (the route), `upstream` (provider), `style`, `model`, `type` (the event), `errorType`, `code`, `message` (cut to 300
  characters, credential shapes removed) and `requestId` (the body's id, else the upstream's `x-request-id` header). An event
  with no message still gives a line. Prompt text is never logged. The request is recorded with status `stream_error`
  instead of `ok` (log, ledger and `ais_gateway_requests_total`; a `stream_error` status also marks a body read that failed
  half way). The counter `ais_gateway_stream_errors_total{app,provider,event,error_type}` counts each one; the Watchdog rule
  `ais-gateway-stream-errors` alerts on more than 5 in 15 minutes for one app.
  `kubectl -n <ns> logs deploy/ais-gateway | grep '"event":"stream_error"'`.
- Upstream headers timeout, stream-chunk idle timeout, and abort cleanup (`src/gateway/app.ts`, `test/gateway/stream-timeouts.test.ts`):
  - `AIS_GATEWAY_UPSTREAM_HEADERS_TIMEOUT_MS` (and optional `GatewayOptions.upstreamHeadersTimeoutMs`, default `300000` ms = 5 min, `0` disables): caps how long an upstream `fetch()` may wait for response headers across every provider using a per-attempt abort controller so the request controller stays alive for failover. The timer clears as soon as response headers arrive so long streams are governed by the idle timeout instead. For replayable pool requests, a headers timeout performs bounded failover (at most 1 retry = 2 total attempts) and records `upstream_headers_timeout` failover telemetry when another member takes over. When no eligible member succeeds or the failover bound is reached, the gateway logs a request event with `status: "upstream_headers_timeout"` and `durationMs`, returns HTTP `504` (`x-ais-gateway-error: upstream_headers_timeout`), and increments `ais_gateway_stream_timeouts_total{provider,phase="headers"}`.
  - `AIS_GATEWAY_STREAM_IDLE_TIMEOUT_MS` (and optional `GatewayOptions.streamIdleTimeoutMs`, default `180000` ms = 3 min, `0` disables): caps the idle gap between chunks in the streaming response pump across every provider, resetting on every chunk. On timeout, the gateway aborts the upstream request, cancels the upstream reader, logs `status: "stream_idle_timeout"` with `durationMs` and `idleMs`, errors the downstream stream cleanly, and increments `ais_gateway_stream_timeouts_total{provider,phase="idle"}`.
  - When a client disconnects mid-stream (`req.signal` abort), the gateway clears any active idle timer, aborts the upstream controller, cancels the upstream reader, and logs `status: "client_aborted"` with `durationMs`.
- Served and requested model (5 Dec 2026). The gateway forwards the client's model name on Z.ai and Kimi routes.
  A ledger row's `model` is the model the upstream reports in its answer (the requested name only when the answer names none).
  The model name that the gateway read from the request is kept apart in `requested_model` (migration `0040_usage_requested_model`). For a Gemini public call this is the levelled id (the client name with the thinking level applied), not the original client name. A `claude-*` request on a Z.ai
  or Kimi app is accepted and forwarded unchanged (old Claude Code sends `claude-3-5-haiku-*` and `claude-sonnet-4-5[1m]` for background calls). The ledger
  never shows a Claude label there (owner order, 6 Dec 2026: "Sonnet/Haiku under Z.ai should not be possible"). When the upstream answer names no
  model, or echoes a `claude-*` name or a bare `sonnet`, `opus` or `haiku` alias, the row's `model` is the model the route serves (`glm-5.3-flash` on
  Z.ai, `kimi-for-coding` on Kimi), also on error and refused rows. `requested_model` keeps the client name. Pricing is unchanged. The real GLM model
  of a sonnet or opus alias may be dearer (`glm-5.4`), so the label is a lower bound (`test/gateway/usage-tap-kimi-zai.test.ts`, `test/gateway/zai-by-app.test.ts`).
- Usage tap outcome (5 Dec 2026). The counter `ais_gateway_usage_tap_total{app,provider,result,format}` counts every model-route request that
  the upstream answered (HTTP below 400), except a Gemini `countTokens` call (it runs no model). `result` is `ok`, `none` (an answer
  with no usage), `unparseable`, `overflow`, `aborted` or `absent` (the request never reached the tap). `aborted` marks a client abort or a
  `stream_error` inside a 200 answer: the answer was cut, so it is not a miss. The `request` log line carries the same value in `tap`. A rise of
  `none`, `unparseable`, `overflow` or `absent` for one app means that tokens are not recorded.
  The Chat Completions tap uses the top-level `usage` when it has a numeric prompt count. Otherwise, it checks `choices[].usage`.
  It reads the cached count from `prompt_tokens_details.cached_tokens` or `usage.cached_tokens`.
  Migration `0044_usage_reasoning_tokens` adds a nullable ledger field for `completion_tokens_details.reasoning_tokens`.
  The output count and vendor cost already include these reasoning tokens through `completion_tokens`.
- The request log includes the HTTP method and masked path for 2xx tap misses.
  For all usage styles, if `tap=ok` and every inference counter is zero, the log includes the same diagnostic.
  Each replica includes the zero-counter diagnostic at most once per app and provider every 10 minutes.
  A full map skips new pairs until a window expires. Each request still has a log entry and a tap result.
  An Anthropic usage object needs a recognised numeric counter for `tap=ok`. A counter of zero meets this condition.
  It includes the client's `stream` flag, `includeUsageSet` and the upstream media type. Null flags mean the gateway could not read them.
  `responseShape` holds up to 1 KiB of sorted JSON key paths and types to depth four.
  For SSE, it covers the last data frame before `[DONE]`. For Anthropic, it prefers the last frame with fields in `usage`.
  It keeps up to 16 event names in order from the start and end.
  Unknown keys and event names use placeholders. The diagnostic excludes the query, media-type parameters and JSON values.
  The metric's `format` label is `json`, `sse` or `other` for tap misses. It stays `-` for `tap=ok`, including zero counters.
- Revoking an app needs the database. While the database is down, revoke
  returns 503 and the app stays active; retry once the database is back.
- The usage table becomes a TimescaleDB hypertable only on the first migration.
  If TimescaleDB is added to the database later, the table stays a plain table
  until someone converts it by hand.
- Wide usage reads (`usageByIdentity`, `usageByModel`, `usageByModelDaily`) sum the continuous aggregate
  `gateway_usage_15m` (migration 0009): one row per 15 minutes, provider, identity, app and model, with real-time
  aggregation on. A refresh policy runs every 5 minutes over all history and leaves the last hour to the real-time tail.
  A range is split into an aligned middle (aggregate) and raw edges (ledger), so results equal a raw scan, except that
  cost sums may differ in the last bits. A row replayed after a ledger outage, with a ts older than the watermark, shows after the next policy run, at most 5 minutes later. Daily reads fall
  back to the raw ledger for a zone whose offset is not a multiple of 15 minutes. Without the aggregate (plain table,
  or `new PgGatewayStore(url, { usageRollup: "off" })`) the store scans `gateway_usage`. If TimescaleDB is added later,
  run the SQL of `0009_usage_rollup.sql` by hand after the hypertable conversion.

## Side-panel chat (operators)

The gateway can run chats for the Chrome extension side panel. Each chat is an `AgentSession` pod that the gateway creates and talks to. The feature guide is `docs/agents/browser.md`, section "Side-panel chat".

Environment. Chat is on only when `AIS_GATEWAY_CHAT_GROUP` and `AIS_GATEWAY_CHAT_MCP_URL` are both set. With both set, `AIS_GATEWAY_CHAT_NAMESPACE` and `AIS_GATEWAY_CHAT_NODE` are required. If one is missing, the gateway logs a warning and runs with chat off.

| Variable | Meaning | Default |
| --- | --- | --- |
| `AIS_GATEWAY_CHAT_GROUP` | API group of the `AgentSession` resource. | none (chat off) |
| `AIS_GATEWAY_CHAT_MCP_URL` | URL of this gateway's `/browser/mcp`, as the pods reach it. | none (chat off) |
| `AIS_GATEWAY_CHAT_NAMESPACE` | Namespace of the sessions. | required |
| `AIS_GATEWAY_CHAT_NODE` | Node that chat pods run on (`spec.node`). | required |
| `AIS_GATEWAY_CHAT_CLASS` | Value of `spec.class` of every chat session. | `chat` |
| `AIS_GATEWAY_CHAT_CONFIG_MAP` | ConfigMap with the picker list (key `config.json`). | `agent-runtime-config` |
| `AIS_GATEWAY_CHAT_MAX` | Open chats on the whole gateway. | 12 |
| `AIS_GATEWAY_CHAT_IDLE_MINUTES` | Idle time before a chat pod ends. Never more than 180. | 120 |
| `AIS_GATEWAY_CHAT_START_TIMEOUT_MS` | Time limit of one pod start. | 240000 |

RBAC. The gateway ServiceAccount needs a token (`automountServiceAccountToken: true`) and a Role in the session namespace:

- `agentsessions` in the chat group: `create`, `get`, `list`, `watch`, `patch`, `delete`. `list` finds sessions after a rollout. `patch` writes the heartbeat annotations.
- `configmaps`: `get`, limited to the one ConfigMap name.
- `pods/attach`: `create` and `get`, for the ACP stream.

Four rules differ from the first design. Operators must apply them:

1. Chat pods use `workspace: chat`. Never `tree`: it mounts the whole projects root read-write.
2. The Role needs `list`, `patch` and the ConfigMap `get` above. The gateway no longer runs without the Kubernetes API.
3. The agent container reads its stdin from the attach and stops when the attach closes (`stdinOnce`). A pod cannot be reattached. A rollout ends the pods and the next prompt starts a new one, which loads the earlier session.
4. Admission cannot read other objects. A chat session name matches `^chat-[0-9a-f]{8}-[0-9]{1,3}$`. A create policy lets only the gateway ServiceAccount create `chat-` names, and forces `workspace: chat` and the label `<group>/created-by: ais-gateway`. The attach policy lets the gateway attach only to pods `agent-chat-...` that match the pattern.

No new NetworkPolicy is needed. The agent egress policy already allows the gateway on its port.

The database needs migration `0012_chat`. Chat events, leases and states live there. Closed chats are deleted after 30 days.

Metrics: `ais_gateway_chat_sessions_total`, `ais_gateway_chat_turns_total`, `ais_gateway_chat_errors_total`, `ais_gateway_chat_pod_start_seconds` and `ais_gateway_chats_active`. A rising `ais_gateway_chat_errors_total{kind="owner_unreachable"}` means a replica did not answer a forwarded command.

Rollout. On SIGTERM, readiness drops first. The chat drain then starts: new prompts get `unavailable`, open asks end as cancelled, and turns in flight finish with no timer. Pods end and leases free after the turns. The ledger flushes after the drain. Chats resume with `session/load` on the next prompt.

## Starred models: T3 Code and the side panel (`src/t3/favourites/`)

The model stars of the Chrome side panel picker and of T3 Code follow each other, in both directions, for every T3 home that AIS manages. T3 Code is not patched: it keeps its stars in `<T3 home>/userdata/settings.json` (`favorites: [{provider: <instance id>, model}]`), watches that file and reloads it by itself, so a write of the `favorites` key shows at once.

Gateway. One list for the gateway owner, in `gateway_favourites` (migration `0013_favourites`, which also makes the one-row `gateway_favourites_meta` that holds the store epoch; an in-memory store for tests, same contract test). A change is `{provider, identity, model, op: add|remove, at}`. The newest `at` of a model wins, so a star in Chrome and a star in T3 at the same time both stay. A removed model keeps a row, so a late older add cannot bring it back. An `at` up to a minute ahead of the gateway clock is kept (clock skew). An `at` more than a minute ahead, or older than a week, counts as now. The sender dates a change with the time it was made: the extension keeps the click time with each change that waits offline (`chatFavouritesAt`), and the host dates a change found in T3 with the modification time of the `settings.json` read that first found it (T3 does not date its stars). The host keeps that time in a `pending` map of its state file, by star id and op, and reuses it on later reads, so an unrelated T3 save does not make an old removal look newer. The entry goes when the gateway lists the change or refuses it as `stale`; a `cap`-refused add keeps it. At most 200 stars. A removal of a model that has no row changes nothing and moves no version. The store has an epoch, a random id made once with the store (a new database or an in-memory restart gives a new one; a restore from a backup or a `TRUNCATE` keeps it, because the meta row is not touched). Every list carries it: the `epoch` field of `chat.fav.list` and of the `GET` and `POST /favourites` bodies. A client keeps the epoch with its last synced list. A changed epoch means the gateway lost its data, so the client treats its last list as unknown: it sends every star it holds and removes nothing. A restore keeps the epoch, so a client also keeps the last `seq` with the epoch and treats a list with the same epoch and a lower `seq` as the same reset (the host and the extension both do). An older client ignores the field. A change notice `{t: "favs"}` goes over the chat bus, so every replica pushes the new list to its panels and wakes its long polls.

- Panel socket (needs a gateway with chat on): the panel sends `chat.fav.list` (read) and `chat.fav.set {changes}`. The gateway answers and pushes `chat.fav.list {seq, items}` after an attach and after every change. An older extension drops the unknown frame (`parseChatToExt` returns undefined for a type it does not know, and the connection ignores it). An older gateway drops `chat.fav.*` from a newer extension (`parseChatFromExt` returns undefined), so the panel keeps its local cache.
- Daemon API (admin bearer token or the favourites token, admin port): `GET /favourites` answers `{seq, items}`. With `?since=N&ms=M` it answers at once when the list version differs from N, else when the list changes or after M ms (at most 25 s): this is the long poll that gives updates in about 5 s or less. `POST /favourites {origin, changes}` applies changes and answers with the list and `refused`: `[{provider, identity, model, reason}]` for the changes that the store did not apply. `reason` is `stale` (a newer change of the same model won) or `cap` (an add while 200 stars are present). A `stale` add is dead: the newer change wins everywhere, so the host does not keep or resend it, and T3 follows the gateway list (it drops the star when the newer change is a remove). Only a `cap` add stays in T3: the host does not record it as synced and sends it again next round. The `chat.fav.set` socket frame gets the same `refused` list in its `chat.fav.list` reply (not in pushes to other panels). The panel shows "You have 200 favourites. Remove one to add another." in the picker popover for a `cap` refusal. Both answer 404 until the chat stack is up. One gateway holds at most 32 long polls at once (a call that needs no wait is not counted). Above that `GET` answers 429 with `Retry-After: 5`, counted as `rate_limited`; the host client backs off and asks again. A wait ends clean on its timer or when the caller aborts.
- Metric `ais_gateway_favourites_total{event}` (`refused` also has a `reason` label, `stale` or `cap`): `socket_list`, `socket_set`, `http_get`, `http_post`, `change`, `push`, `refused`, `rate_limited`, `error`, `pool_migrated`.

Extension. The service worker owns the stars (`ChatHub`): the panel sends `ais-chat-favourite`, the worker sends the change to the gateway, saves the list in `chrome.storage.local` (`chatFavourites`, with `chatFavouritesSynced` for the last gateway list) and follows `chat.fav.list` live. After each connect the first list is merged once with the local one: a local star the gateway never reported goes up, and a star taken away offline is removed at the gateway. Offline the star stays local and goes up on the next connect.

Gemini stars sync between native and ACP T3 instances through the gateway. AIS sends `scope=all` on daemon API requests and checks for `"scope": "all"` in the reply. The gateway shows only chat providers to Chrome clients and to daemon clients that omit this query parameter. A sync against an older gateway keeps Gemini stars and pending changes locally until the gateway supports them.

Host: `ais t3 favourites sync [--once] [--t3-home=<dir>]`. It reads the gateway list, sends the stars made in T3 since the last run, and makes T3's mapped favourites equal to the gateway list. It changes only the `favorites` key, writes next to the file and renames (mode and owner kept, the indent and the final newline kept), and does nothing when the file is already right, so the file event of its own write ends the loop. When T3 writes the file during a round, the round starts again: the write checks the text, then the size, inode and modification time, just before the rename (a rename cannot be made conditional, so a write inside the last microseconds can still be lost, and the next round sends the star again). A `settings.json` that is a symlink is written through: the temp file goes next to the link target and the link stays. The file goes through `JSON.parse` and `JSON.stringify`, which normalises CRLF, escapes, the key order of integer-like keys and number forms; T3 files carry none of these. The folder watch sees only writes in the `userdata` folder, so a target in another folder is picked up by the 60 s poll. A favourite whose instance AIS does not map stays where it is and is never sent. A removal in T3 is found by comparing with the last sync, kept in `~/.ais/state/t3-favourites/<home hash>.json`. The long-running mode watches the settings folder, holds a long poll at the gateway and polls every 60 s as a backup. The profile-sync daemon runs it for the T3 home of this host (`T3CODE_HOME`, else `~/.t3`) when `AIS_GATEWAY_ADMIN_URL` and `AIS_GATEWAY_ADMIN_TOKEN` are set (environment or `~/.secrets`). Cluster T3 pods run `ais t3 favourites sync` as a sidecar, as described in "Sidecar in a cluster T3 pod" below.

Pool key migration. A pool star is `{provider, "@pool", model}` everywhere. The side panel marks a pool row from the catalogue (`kind: "pool"`, set by the gateway from its identity registry) and stars it under `@pool`; a pick on that row still names the real pool. An older release kept pool stars under the real pool name. The gateway moves them: when the favourites service starts it reads the pool names from the catalogue (`ChatCatalog.pools()`), and for each present star of a pool it adds the `@pool` star with the time of the old one and removes the old star, in one store call (one lock, one list version step), so no star is lost. It retries every 60 s until the catalogue is readable, and a second replica that runs it changes nothing. While it runs, a change that names a pool by its real name (an older host or panel) is stored under `@pool`. The host sync and the extension cache need no step of their own: the host sees the old key leave the gateway list and the new key arrive, and its own key for the pool instance is already the new one, so it sends no removal and no add back; the extension drops the cached old key when the gateway list lacks it (it is in the last synced list, so it is not sent up again). A host that still runs an older release reads the new key as unknown and drops that pool star from its T3 file until it is updated; the gateway list keeps it.

Instance mapping. No instance id is listed in code or here: the pattern is defined once in `src/t3/instances/plan.ts` and the same file makes the instances from the live gateway app list (`ais gateway t3-instances sync`, below). A pool instance maps to the fixed identity `@pool`; only the canonical identity name comes from the identity files of a host.

| T3 instance id pattern | AIS provider | AIS identity |
| --- | --- | --- |
| `<claude or codex>-pool` | claude, codex | `@pool` |
| `t3-<claude, codex>-<identity>` | claude, codex | `<identity>` |
| `t3-<kimi, zai>-<identity>-acp` | kimi, zai | `<identity>` |
| `t3-grok-<identity>` (an old `-acp` twin still maps until the sync removes it) | grok | `<identity>` |
| `t3-gemini-<identity>` with or without `-acp` | gemini | `<identity>` |
| `t3-opencode-<identity>` | opencode | `<identity>` |
| `t3-<kimi, zai>-pool-acp`, `t3-grok-pool`, `t3-opencode-pool` | kimi, zai, grok, opencode | `@pool` |
| `t3-gemini-pool` with or without `-acp` | gemini | `@pool` |
| `claudeAgent`, `codex`, `t3-claude-kimi-*`, `t3-claude-zai-*` (retired), `t3-zcode-*`, any id that ends in `-usage` | none | not synced |

Provider instances from the live app list. `ais gateway t3-instances sync [--check]` reads `GET /apps` each time it runs and makes T3's `providerInstances` match it. Each active app of a known provider (claude, codex, grok, kimi, opencode, zai, gemini) gives its instances by the pattern above: a pool app (`agents-<provider>` for claude and codex, `t3-<provider>-pool` for the others) gives the pool instance, a pin app named `t3-<provider>-...` gives `t3-<provider>-<pinned identity>`. Kimi and Z.ai use ACP. A Z.ai ACP instance runs the ZCode CLI (`anthropic-messages`) and uses the anthropic-style app of its pool or identity, because the gateway forwards inference by app style. When the list holds both styles for one pool or identity, the anthropic-style app wins the instance. When it holds only an OpenAI-style zai app, the plan still names the instance, so nothing removes it, and the sync reports it as skipped with the reason and changes nothing. Gemini supports native and ACP modes as described above. Grok uses the native `grok` driver. A revoked or removed app drops its instances. Other instances (your own, ZCode, usage-only, T3's defaults) are never changed, and the retired `t3-claude-kimi-*` and `t3-claude-zai-*` entries are removed. The settings file is backed up on every change. An app with no token in `~/.secrets` is skipped and keeps its instance. An empty app list changes nothing. Nothing caches the list: the profile-sync daemon runs the command every 5 minutes, and a new pool app shows on the next run. In a pod, `--flavour=pod --token-dir=<mounted tokens>` uses the pod's agent binaries and reads each app token from a file.
Order in T3 Code (pools first). T3 Code 0.1.7 has no order field and no collapse, hide or group flag for a provider instance. It sorts the provider list by display name. The key order of `providerInstances` in settings.json has no effect. Evidence from the T3 Code source (tag `v0.1.7`; every image of the cluster pins that version):
- `apps/server/src/provider/providerStatusCache.ts`, `orderProviderSnapshots`: sorts by the driver rank (`BUILT_IN_DRIVER_ORDER`: codex, claudeAgent, cursor, grok, opencode, antigravity, fx, kiro, then other drivers by name), then `displayName.localeCompare`, then the instance id. `ProviderRegistry.ts` calls it on all three paths that publish the list. The registry builds its entries in key order, but this sort discards that order.
- `apps/web/src/providerInstances.ts`: the client groups the instances by driver and puts the default instance (`claude`, `codex`, `grok`) first. It keeps the server order for the rest. A disabled default instance is hidden, so a pool is then the first visible entry. The kimi, zai, gemini and opencode-chat instances share the `acpRegistry` group.
- Schema `ProviderInstanceConfig`: the fields are `driver`, `displayName`, `accentColor`, `environment`, `enabled`, `config`. There is no order, hidden, collapsed or group field, and the schema drops unknown keys. `enabled: false` hides an instance, but it also disables it, and the sync leaves `enabled` to the user, so AIS does not use it.
- The Favourites view orders models by the instance order of the server list, so pool favourites lead with no change to `src/t3/favourites/*`.
Owner decision (1 Dec 2026): the name does the ordering. Every pool instance has a leading star: `★ Pool (Claude)`, `★ Pool (Codex)`, `★ Pool (Grok)`, `★ Pool (Kimi)`, `★ Pool (Z.AI)`, `★ Pool (OpenCode Go)`, `★ Pool (Gemini)`. A pod also names its OpenCode chat entry `★ Pool (OpenCode Go) chat`. Identity entries have no star. A star sorts before every letter, and the pools of one driver sort together by name. A name that starts with punctuation (for example `(Work)` or `_work`) sorts before the star, because the T3 comparison puts punctuation before symbols. A user-chosen name of that kind therefore leads the list, ahead of the pools. T3 Code is not ours: do not change its sort. The earlier key reorder (`orderInstanceIds`, the `instance-order` item, PR #1054) had no effect and is removed. A sync never reorders keys now.
The sync gives a new pool entry the starred name (`displayName` in `src/t3/instances/sync.ts`). An existing entry keeps its name, with one exception: an existing pool entry whose name equals the earlier generated name (`Pool (<Provider>)`, with ` chat` for the OpenCode chat entry) is renamed to the starred name. Any other name is the user's and stays. A pin is never renamed. The rename runs in a normal sync. It does not run with `--only-missing` for a Claude, Codex, Grok, Kimi, OpenCode or ZCode pool entry, because that flag leaves every existing field as it is. Two kinds are the exception (`applyInstance` in `src/t3/instances/sync.ts`, the first line): a Gemini entry (ACP and native) and a Z.AI entry of the earlier GLM kind (`glm-acp-agent`) are always applied, so `--only-missing` still renames them. The pod sync of the cluster chart runs without `--only-missing`. The 5-minute daemon run applies it to a host. The cluster chart (`DynacomSolutions/.cluster`, `t3-cluster/k8s/values.yaml`) also seeds `claude-pool` and `codex-pool` with the starred names, so the seed and the sync agree. T3 reloads the file by itself. T3 Code has no way to collapse the pinned instances by default: that needs a T3 Code change (a per-instance flag in `ProviderInstanceConfig`, for example `collapsed`, a user-set value that wins, and a "more" row in the sidebar of `ProviderModelPicker`).

The native Grok instance holds `GROK_HOME`, `GROK_AUTH_PATH` (host only) and `GROK_XAI_API_BASE_URL=<app URL>/xai/v1`. Its launcher
reads the gateway app token from `$GROK_HOME/token`, exports it as `XAI_API_KEY`, and derives
`GROK_CLI_CHAT_PROXY_BASE_URL=<app URL>/cli-chat-proxy/v1` from the xAI URL for the grok process only (see "grok, two upstream hosts"
under "Extra routes"). No vendor token is stored.

T3 keeps its Grok limit panel (owner order, 30 Nov 2026: "not negotiable"). T3 0.1.7 `readGrokCredential` reads `$GROK_HOME/auth.json`
and calls `cli-chat-proxy.grok.com/v1/billing`, which the T3 server preload sends to the gateway (`src/gateway/usage-proxy.ts`). It returns early,
and the panel stays empty, when the instance environment holds any name of `GROK_BLOCKING_ENV` (`XAI_API_KEY`,
`GROK_CLI_CHAT_PROXY_BASE_URL`, `GROK_MODELS_BASE_URL`, `GROK_AUTH`, `GROK_OIDC_*`, `GROK_OAUTH2_*`, and others), or when `$GROK_HOME/config.toml` sets
`auth`, `grok_com_config` or `endpoints`. So none of those names may be in a native grok entry (a test pins it), and `ais gateway t3-usage`
reports a `config.toml` with those keys as a problem. `src/identities/t3-usage-credentials.ts` writes `auth.json` with the gateway
token. It runs in the sync for both flavours: a pod gives the token through `tokenFor` or `tokenDir` and needs no secrets file. In a pod the
live token source comes first, and an old folder `token` of an earlier sync (a persistent mount) is removed, because it is stale after the token
window and T3's billing call would get a 401 (a dry run reports it as out of date).
Owners also see Grok limits with `ais limits --tool=grok` and in the AIS console (`src/cli/limits/grok-limits.ts`, `src/server/gateway-usage.ts`).

### T3 Limits tab for Gemini

Owner defect (2 Dec 2026): Gemini was missing from T3's Usage -> Limits page on every node. T3 0.1.13 has a reader for the limits of Claude,
Codex, Grok and OpenCode only. The Gemini entry is an ACP entry behind the AIS relay, so no T3 driver can ask the CLI. T3 has one generic
route for such a case, the `usageLimitSources` setting with `kind: "http"`. T3 sends `GET <url>` with `Authorization: Bearer <managementKey>`
(10 s, 1 MiB, no redirect, refreshed with the provider health interval) and reads `{version: 1, accounts: [{id, label, providerInstanceId?,
windows: [{id, kind, label, usedPercent, resetsAt?}]}]}`. The Limits page shows a section with the source label, then each account with
"<n>% left" and the reset time of each window. `providerInstanceId` also puts the windows into the limit view of a thread that runs on that instance.

- **Route.** `GET /t3/quota?provider=gemini` (`src/gateway/admin-t3-quota.ts`). It reads the same cached readings as `GET /limits` (no fresh read) and
  maps them: one account per Gemini login that has a figure (id and label are the identity, `providerInstanceId` is `t3-gemini-<identity>-acp`), and one account
  `agent-pool` (label "Pool", instance `t3-gemini-pool-acp`). The pool has no figure of its own: it shows the 5-hour and weekly windows of the pool member
  that has the most room, which is the member the gateway tries first. A pinned login that is not a pool member never stands for the pool. Only the 5-hour
  and weekly windows leave (kind `session` and `weekly`), never a per-model window, hold, error text, credit balance or login detail. A login with no reading gives no
  account and never a zero. Any other provider answers 400. A gateway with no limits source answers 404. The answer is `cache-control: no-store`.
- **Scope.** The admin token and the derived `t3-instances` token open it (`instancesRoute`). The scope token still opens nothing else: `GET /limits` stays admin only.
- **Source in T3.** The sync (`src/t3/instances/quota-source.ts`, `syncLockedT3Instances`) writes `usageLimitSources.ais-gateway-gemini` when the plan holds a Gemini
  instance: `kind: "http"`, label "Gemini (AIS gateway)", `url` = `<AIS_GATEWAY_ADMIN_URL>/t3/quota?provider=gemini`, `managementKey` = the scoped token
  (a pod: its own `AIS_GATEWAY_INSTANCES_TOKEN`; a host with an admin token: the token derived from it, never the admin token). The user's label, `enabled` flag and every other
  source stay. T3 moves the key into its secret store and shows a mask (`••••••`) in settings.json, so the sync records the hash of the key it wrote in
  `<gateway dir>/.gemini-quota-source-sha` and counts a masked key as current while that hash equals the hash of the current token. A rotated token rewrites the
  entry once. The run reports the item `ais-gateway-gemini` (`updated`, `current`). A `--check` run writes nothing.
- **Proof (2 Dec 2026).** The real T3 0.1.13 server (public release binary) ran against the real gateway admin app with synthetic readings. It sent the bearer request, accepted
  the body and published `usageLimitSourcesUpdated` with the quota accounts of a login and of the pool, 5-hour and weekly. After T3 masked the key, a second sync said `current`.
  Tests: `test/gateway/admin-t3-quota.test.ts`, `test/t3/gemini-quota-source.test.ts`.
- **Not covered.** No live read on a real node before rollout. The figures are the gateway's cached Google readings, so a cold login shows no row until the gateway has read it.

Grok on T3 0.1.14 (7 Dec 2026). T3 0.1.14 disabled the native `grok` driver (`resolveProviderInstanceEnabled` is false for it; the picker shows
a stale model as Unavailable). The name "Grok Build" now belongs to T3's `cursor` driver (Cursor SDK, `CURSOR_API_KEY` or a Cursor sign-in,
Cursor backend model catalogue, a paid Cursor plan). The xAI `grok` provider cannot use T3's `cursor` driver because the gateway never
translates formats, so T3's `cursor` ("Grok Build") driver uses the separate `grokbuild` gateway provider (`cursor` style,
`T3_PROVIDER_REGISTRY.grokbuild = null` until T3 instance sync is wired). Meanwhile, xAI Grok instances (`t3-grok-pool`, `t3-grok-<identity>`)
are now `acpRegistry` entries with `config: { source: "registry", agentId:
"grok-build", commandPath: <launcher or pod shim> }`; the wire stays native xAI through the app. The environment is unchanged
(`GROK_HOME`, `GROK_AUTH_PATH` on a host, `GROK_XAI_API_BASE_URL=<app URL>/xai/v1`). The native key `binaryPath` is dropped. Both 0.1.13 and
0.1.14 list `grok-build` as an ACP registry agent, so the generator needs no T3 version switch: one shape serves both, and the stop-gap
revert to 0.1.13 keeps working. The floor is T3 0.1.14 for the new shape to be the only one that works. The sync migrates an existing native
`grok` entry in place (also under `--only-missing`), and the usage login reads an `acpRegistry` `grok-build` entry as it read the native one.
This is a move off a native driver (owner rule of 3 Dec 2026), approved for Grok only because the native driver is gone.
Adapter dependency (proved by live handshake, grok CLI 1.0.100 and 1.0.106): `grok agent stdio` reads its key from the environment variable
`XAI_API_KEY` (a login file alone fails with -32000 "Authentication required") and its base URL from `GROK_XAI_API_BASE_URL`. In a pod, the agent-run adapter that T3 starts
supplies the key. On a host, the AIS launcher reads `$GROK_HOME/token` and exports `XAI_API_KEY` for the grok process. So the instance JSON holds no token and no key variable.
T3 limits display for an `acpRegistry` Grok entry is unproven: `GROK_AUTH_PATH` stays on host entries for T3's usage reader, which belonged to the native driver. Check it in the eu4 canary. A pod entry is exactly `GROK_HOME` and
`GROK_XAI_API_BASE_URL`, with `config` keys `source`, `agentId`, `commandPath` only (no `commandArgs`). This shape is not yet run in T3.
The owner's order of 7 Dec 2026 approves the exception to the 3 Dec 2026 rule, because the native driver is gone.

Grok twin removal (owner order, 30 Nov 2026). Before T3 0.1.14 T3 ran Grok on its native `grok` driver only. The sync removes a leftover
`t3-grok-<x>-acp` instance (agent `grok-build`) once its native instance `t3-grok-<x>` is in place. The removal is not subject to the
"more than half" guard, because the native instance proves the app list holds that app. If the twin was enabled, the native instance
becomes enabled in the same run, because the user ran Grok through the twin. After that run the native `enabled` flag is the
user's. A check run reports the carry-over. A twin is an entry with driver `acpRegistry` and agent `grok-build` (an entry named `*-acp` with another
driver is the user's own and is never removed). A twin stays, and the run reports "kept", when its native instance is planned but
skipped or failed, or left "current" by `--only-missing` (that mode repairs nothing, so it is no replacement). When the native instance
is not planned, `twinOf` is undefined and the twin is an ordinary stale id under the "more than half" size guard. For Gemini, `--only-missing` still repairs the chosen entry and removes prohibited values from any retained twin. A full sync retires the twin after the replacement is ready.

Grok in a pod (`flavour: "pod"`). The entry names the agent-run `grok` shim in the binary directory (default `/opt/t3-agents/default/grok`)
directly. No launcher, no folder token file and no `XAI_API_KEY`: agent-run sets the gateway URL and login in the agent pod, and the
pod's own values win, including `GROK_CLI_CHAT_PROXY_BASE_URL`. The entry environment holds `GROK_HOME` and `GROK_XAI_API_BASE_URL` only,
with no sensitive value.

Instances token. A pod must not hold the admin token and needs no sealed token per app. The gateway accepts a derived `t3-instances` bearer token on three routes only: `GET /apps` (a reduced view: name, namespace, provider, style, state, target; never owner, models, limits or token data), `POST /apps/<app>/instance-token` and `GET /t3/quota` (the Gemini windows for the T3 Limits tab, see "T3 Limits tab for Gemini"). Every other route answers 401 to it. The token is `HMAC-SHA256(adminToken, "ais-t3-instances-v1")` as hex (`src/gateway/instances-token.ts`); `ais gateway instances-token` prints it. The second route returns the token that the instance uses for that app. The gateway stores hashes only, so the token is derived from the admin token, the app and a 7 day window: the first call in a window adds its hash with an expiry of the window end plus 1 day, later calls in the window return the same token, and the next window gets a new one (every sync run asks again, so a token never runs out). Minted tokens have a prefix that starts with `z`, which the gateway never gives to other tokens. Rotating the app (`POST /apps/<app>/tokens`) caps every minted token at the rotation overlap and changes the next mint (the derivation holds the number of the app's own tokens), so after a leak rotate the app. Rotating the admin token also stops every derived token. A mint deletes the expired minted records of the app. Other tokens of the app are not touched. The route refuses an app outside `AIS_GATEWAY_INSTANCES_NAMESPACES` (default `dev` and `agents`, the pool apps namespace; an explicit value replaces the default; empty turns the scope off), or an app that no T3 instance maps to, with 403, and the scope's `GET /apps` lists only those namespaces, answers 404 for a revoked or unknown app, and logs one JSON line per read (event `instance-token`, app, outcome, prefix; never the token). With `AIS_GATEWAY_INSTANCES_TOKEN` set, `ais gateway t3-instances sync` reads the list and every app token from the gateway at each run and writes them to `--token-dir` (mode 0600). The Kimi folder `config.toml` follows a changed token: only `base_url` and `api_key` of `[providers.gateway]` change, the model lines stay.

Favourites token. The admin token can also mint app tokens and write credential store files, so a pod should not hold it. The gateway also accepts a favourites-only bearer token on `GET /favourites` and `POST /favourites` and nowhere else (every other admin route answers 401 to it, the same as to a wrong token). The token is `HMAC-SHA256(adminToken, "ais-favourites-v1")` as hex, compared in constant time (`src/gateway/favourites-token.ts`). It needs no store and no database row: it follows the admin token, so a new admin token gives a new favourites token. `ais gateway favourites-token` reads `AIS_GATEWAY_ADMIN_TOKEN` (environment first, then `~/.secrets`) and prints the derived token and nothing else. Seal that output into the Secret of the pod. `ais t3 favourites sync` and the profile-sync daemon read `AIS_GATEWAY_FAVOURITES_TOKEN` first and `AIS_GATEWAY_ADMIN_TOKEN` second (environment or `~/.secrets`).

Sidecar in a cluster T3 pod. The sidecar runs `ais t3 favourites sync --metrics-listen=0.0.0.0:<port>` (no `--once`). A pod has no AIS identity files and shares one `T3CODE_HOME` path with the other pods, so these options replace what a host reads from its files:

- Pools need no name. The pool instance of each provider maps to the reserved identity `@pool` (`POOL_IDENTITY`), the same key on a host, in a pod, at the gateway and in the side panel. `@` is not valid in an instance id or an identity name, so the key never equals a real identity. `--pool-names` and `AIS_T3_POOL_NAMES` are ignored (the flag is still accepted for one release, so a pod that passes it starts). Old stars: a star kept under a pool's real name, for example `{claude, <pool name>, <model>}`, is moved to `@pool` by the gateway (see "Pool key migration").
- Usage-only instances. A T3 instance id that ends in `-usage` (for example `t3-opencode-<identity>-usage`) is never mapped. Its favourites stay in T3 and are never sent, and a gateway star never goes to it.
- Origin label. `--origin=<label>` or `AIS_T3_FAVOURITES_ORIGIN` (the flag wins) tells pods apart: they share a home path, so they would send the same home hash. The label is 1 to 40 characters of letters, digits, `_` and `-`, starting with a letter or digit; the command stops with a usage error on any other value. It is added after the hash: the origin that the gateway keeps is `t3:<hash>-<label>`, the state file is `<hash>-<label>.json`, and the `home` metric label is `<hash>-<label>`.

Exact sidecar environment (one pod):

```
AIS_GATEWAY_ADMIN_URL=<gateway admin address, in-cluster service URL>
AIS_GATEWAY_FAVOURITES_TOKEN=<output of `ais gateway favourites-token`, from a Secret>
T3CODE_HOME=<the T3 home folder of the pod>
AIS_T3_FAVOURITES_ORIGIN=<one label per pod>
```

Command: `ais t3 favourites sync --metrics-listen=0.0.0.0:<port>`.

Metrics of the host sync: `ais_t3_favourites_sync_{pulls,pushes,writes,refused,errors}_total` and `..._last_success_timestamp_seconds`, `..._last_write_timestamp_seconds`, `..._started_timestamp_seconds`, labelled `home` (a short hash and the optional `--origin` label, never a path), `role` (`daemon` or `cli`) and `pid`. Each sync process writes its own snapshot file, `~/.ais/state/t3-favourites/<home hash>.<role>-<pid>.metrics.json`, so two processes for one home never overwrite each other and no counter runs backwards. A process that ends clean removes its file; the console skips a file whose pid is gone. The console `/metrics` serves these files, and `--metrics-listen` serves the counters from the process.

## Database routes: session and transaction (`src/gateway/pg-routes.ts`)

A transaction-mode pooler (PgBouncer, pgpool) gives each transaction its own server connection. So work that needs ONE
connection for its whole life cannot use it. The gateway therefore has two database routes:

- The SESSION route is a direct or session-mode URL. It carries LISTEN, the leader lock, the refresh locks and anything
  else that holds a connection across statements.
- The TRANSACTION route is the existing URL, and a transaction pooler is fine there. It carries every other read and write.
  State that must last for one transaction (`SET LOCAL`, `pg_advisory_xact_lock`, `pg_try_advisory_xact_lock`) lives inside
  an explicit transaction.

**No default change.** With no session URL set, the gateway runs as it did before this change:

- ONE pool on the existing URL serves both kinds of work (route label `single`). It has the same size and options.
- No `application_name` is sent. A pooler may reject an unknown startup parameter, and `pg-refresh-backend.ts` left it out on purpose.
- The main pool reports in-flight operations. Statement classification and timing stay off.
- The synthetic NOTIFY heartbeat does not run: no timer and no extra statement.
- The start order is the same.

**The one intended change with the flag off** is the LISTEN reconnect fix (see Recovery). The LISTEN connection now reports
its close, so a fresh connection opens, every channel is listened on again and the components replay what they missed.
Before this fix a notice sent during the gap was lost without a sound. This fix stays on in every setup.

Setting the session URL splits the pools and turns on the names, counters, guard and heartbeat. Bun opens a connection only
on the first statement. A canary can point both URLs at the same direct or session-mode endpoint.
The two extra switches `AIS_DATABASE_METRICS=1` and `AIS_DATABASE_HEARTBEAT=1` turn on the counters and the heartbeat
without a split (default: off). `AIS_GATEWAY_PG_APPLICATION_NAME=1` sends the name without a split.

### Variables

| Variable | Route | Notes |
| --- | --- | --- |
| `AIS_GATEWAY_DATABASE_URL` | transaction | Existing. Read by `ais gateway serve` and by the transcript shipper. |
| `AIS_GATEWAY_SESSION_DATABASE_URL` | session | New. `ais gateway serve`. Unset: the session work uses `AIS_GATEWAY_DATABASE_URL`. |
| `AIS_TRANSCRIPT_DATABASE_URL` | transaction | Existing. The console transcript reader (falls back to `AIS_GATEWAY_DATABASE_URL`). |
| `AIS_TRANSCRIPT_SESSION_DATABASE_URL` | session | New. Read by the transcript shipper. The shipper holds no session state today, so nothing opens on it yet. |
| `AIS_DATABASE_WORKLOAD` | both | Workload name for `application_name` and metric labels. Default: `gateway-node` (serve), `transcript-ship`, `console`. Only `a-z 0-9 . _ -` are kept. |
| `AIS_GATEWAY_PG_PREPARE` | transaction | `0`, `false`, `off` or `no` turns prepared statements off. Default: ON (the Bun default, unchanged). Turn it off only when the pooler cannot track prepared statements. The session route always keeps them on. |
| `AIS_GATEWAY_SESSION_PG_POOL_MAX` | session | New. Size of the session pool when split. Default 2. The transaction pool keeps `AIS_GATEWAY_PG_POOL_MAX` (default 6). |
| `AIS_GATEWAY_PG_APPLICATION_NAME` | both | Default: sent only when the routes are split. Any value except `0`, `false`, `off`, `no` sends it on an unsplit pool too. An off value stops it on a split pool (for a pooler that refuses it). |
| `AIS_DATABASE_METRICS` | both | `1` turns on the statement counters and timing on an unsplit pool. Always on when split. Default: off. |
| `AIS_DATABASE_HEARTBEAT` | session | `1` turns on the synthetic NOTIFY on an unsplit setup. Always on when split. Default: off. |

Secret contract for the cluster team: the Secret `postgres-ais-gateway` keeps key `uri` (the pooler URL, the transaction
route). The cluster team adds a key `session_uri` (a direct or session-mode URL) next to it and maps it to
`AIS_GATEWAY_SESSION_DATABASE_URL` (and `AIS_TRANSCRIPT_SESSION_DATABASE_URL` for the shipper). Until the key exists and the
variable is set, nothing changes. The cluster side is not part of this repository.

`application_name` is `<workload>-session` and `<workload>-tx` on a split setup. On a single pool it is the plain `<workload>`, and
only when `AIS_GATEWAY_PG_APPLICATION_NAME` asks for it. The LISTEN connection and the leader connection carry
`<workload>-session` under the same rule.

### Connection budget

The session pool has its own size, `AIS_GATEWAY_SESSION_PG_POOL_MAX` (default 2). It serves only the refresh lock holders, and
each holder pins one connection, so the session pool allows as many concurrent holders as it has connections. (Unsplit, a
holder count is the pool size minus two free connections, as before.) Per replica, on a split setup:

| Connection | Count | Route |
| --- | --- | --- |
| Transaction pool (`AIS_GATEWAY_PG_POOL_MAX`) | 6 by default | transaction |
| Session pool (`AIS_GATEWAY_SESSION_PG_POOL_MAX`) | 2 by default | session |
| LISTEN connection | 1 | session |
| Leader connection | 1 (only with the credential store) | session |

With the default limits, that is up to 10 client connections per replica, of which 4 are session connections. For 6 replicas: up to 60
client connections, of which 24 are session connections. Check both limits before the canary: the pooler `max_client_conn`
must hold the 60 client connections, and Postgres `max_connections` must hold the server connections the session route takes
(24 pinned ones, plus the transaction pooler's own `default_pool_size`). Pools open connections only on use, so idle
replicas hold fewer.

### Every use of the connection and its route

| Use | Where | Route | Why |
| --- | --- | --- | --- |
| LISTEN and UNLISTEN (apps, home files, browser cluster, chat, heartbeat) | `pg-listen.ts` (`bunListenConn`, `SharedListener`) | session | A LISTEN lives on one connection. A pooler would drop it with the first server connection. |
| Leader lock `pg_try_advisory_lock` on `sql.reserve()` | `pg-leader.ts` | session | A session advisory lock lasts as long as its connection. The connection stays open for the life of the process. |
| Refresh lock: `reserve()`, `SET statement_timeout`, `pg_try_advisory_lock`, unlock, `RESET`, and the journal calls made while the lock is held | `pg-refresh-backend.ts` (`acquire`) | session | Same reason. The journal calls stay on the lock's connection so a holder never needs a second connection. |
| `resolveFresh`, journal `summary`, journal `prune` | `pg-refresh-backend.ts` | transaction | Single statements that hold no state. `resolveFresh` runs on a pool on purpose, because the lock connection may be the broken one. |
| Store reads and writes (apps, tokens, caps, usage, ledger, reset log, credit cache) | `pg-store.ts`, `usage-readings.ts`, `reset-log.ts`, `reset-credit-cache.ts`, `ledger-buffer.ts` | transaction | Plain statements. The driver may use prepared statements (see `AIS_GATEWAY_PG_PREPARE`). |
| `pg_notify` (apps, home files, browser, chat, heartbeat) | `pg-store.ts`, `home-store.ts`, `chat/bus.ts`, `browser/cluster.ts`, `pg-heartbeat.ts` | transaction | NOTIFY is one statement. It needs no session. |
| Explicit transactions with `SET LOCAL` and `pg_try_advisory_xact_lock` (usage rollups) | `tools-rollup-pg.ts`, `projects-rollup-pg.ts` | transaction | The setting and the lock end with the transaction. |
| Claim lock `pg_advisory_xact_lock` inside a transaction | `auto-reset-store.ts`, `chat/pg-chat-store.ts`, `chat/pg-favourites-store.ts`, `sessions/session-store.ts` | transaction | The lock only guards that one transaction. |
| Migrations: one transaction with `pg_advisory_xact_lock`, `SET LOCAL lock_timeout` and savepoints | `pg-store.ts` (`migrate`) | transaction | Everything is inside one transaction. It opens its own pool and closes it at the end. |
| Transcript index reads and the part commit transaction | `transcripts/index-store.ts`, `cli/gateway/transcript-ship.ts` | transaction | Plain statements and one short transaction. |
| Console archive reads: `begin` with `SET LOCAL statement_timeout` | `server/transcripts/archive.ts`, `routes.ts` | transaction | Named `console-tx`. |
| Session enrichment and session restore store | `sessions/enrich-setup.ts`, `sessions/session-store.ts` | transaction | They take the shared transaction pool. They run on the leader, but the leader flag comes from the session route, not from a statement of theirs. |
| `store import`, `store prune`, `store sync` (direct database path) and `verify-host` | `cli/gateway/dispatch.ts`, `gateway/host-sync.ts`, `cli/sessions/verify-host.ts` | not routed | Short commands on one URL that the caller chooses. The direct path needs a direct or session-mode URL because it holds a refresh lock and a LISTEN. |
| A component built without the shared listener (CLI and tests) that calls `sql.listen` on its own pool | `pg-store.ts`, `home-store.ts`, `browser/cluster.ts` | session | `serve` always passes the shared listener. The statement guard counts any other use on the transaction pool. |

### Statement classes and the guard

Every statement of a pool is counted by route and class (`pg-instrument.ts`, `pg-statement-class.ts`). The session-only
classes are `listen`, `advisory_lock` (session-level locks and their unlocks; the `_xact_` forms are NOT in this class),
`set` (`SET`, `SET SESSION`, `RESET`, and `set_config` unless its last argument is a literal `true`, so a parameter counts as
session; `SET LOCAL` and `SET TRANSACTION` are NOT), `temp_table` (`CREATE TEMP TABLE`, `SELECT ... INTO TEMP`; a table that is
named `temp` is not one) and `reserve`. Everything else is `other`. The classifier reads the text only, and it skips comments and
the inside of string literals, quoted names and dollar quotes. It is a safety net and not a SQL parser.

On the transaction route of a split setup a session-only statement is counted in
`ais_database_session_statement_on_tx_total{workload,class}` and logged at most once per minute. It still runs, so the guard
never turns a working call into an outage. Under `bun test` (`NODE_ENV=test`) it throws `SessionStatementOnTxRoute`.
During the canary, check that this counter has no series. This check covers the statements that the guard can classify.

### Limits of the split

- The guard reads SQL from instrumented tagged templates and `sql.unsafe(...)`, including calls on wrapped transaction and reserved handles.
  It counts `listen()` and `reserve()` by method name. It cannot see `sql.file(...)` or calls on unwrapped handles.
- The classifier recognises direct `set_config` calls in SQL text, including view definitions and simple function bodies.
  It cannot look up a stored view or routine. A query that reads a view can therefore run `set_config` without the guard seeing it.
  The same limit applies to triggers, dynamic SQL and other work that PostgreSQL starts internally.
- The classifier assumes standard-conforming strings. It treats a `set_config` flag it cannot identify as literal true as session-wide.
  The production guard records what it detects. The caller still selects the route and must keep transaction-local work in an explicit transaction.
- Use a direct or session-mode endpoint for session work, including when both URLs are equal or the split is off.
  The routes do not verify pooler mode. Check startup parameter support, prepared statements, timeouts and connection budgets in the go-live checklist.
- The pool operation gauges count queued work and exclude statements on reserved connections and calls to `sql.file(...)`.
  Bun exposes no exact open, idle or waiting connection counts. Connection gauges depend on the driver's close notifications.

### Metrics

The names are provisional. All of them are defined in `src/gateway/pg-db-metrics.ts` (`DB_METRIC_NAMES`), so a rename is one
edit. The gateway and the shipper expose them on `/metrics`.

| Metric | Type | Meaning |
| --- | --- | --- |
| `ais_database_leader{workload,role}` | gauge | 1 when this replica holds the leader role (`role="gateway"`). |
| `ais_database_notify_age_seconds{workload}` | gauge | Seconds since this process last received any NOTIFY. A synthetic NOTIFY every 5 s (`pg-heartbeat.ts`, channel `ais_db_heartbeat`) keeps it under about 6 s on a healthy listener. Alert when it grows. |
| `ais_database_refresh_lock_busy_total{workload}` | counter | Refresh lock attempts that found the lock held (once per attempt, however long it polls). |
| `ais_database_operation_seconds_bucket{workload,route,le}`, `ais_database_operation_seconds_sum{workload,route}`, `ais_database_operation_seconds_count{workload,route}` | histogram | Seconds one statement took, per route. |
| `ais_database_statements_total{workload,route,class}` | counter | Statements by route and class. |
| `ais_database_session_statement_on_tx_total{workload,class}` | counter | Session-only statements seen on the transaction route. The goal is that it stays at zero. |

The gateway, console and transcript shipper expose these PostgreSQL gauges on their existing `/metrics` paths:

| Metric | Meaning |
| --- | --- |
| `ais_pg_pool_max{app}` | Sum of the configured connection limits of registered pools for the app. |
| `ais_pg_operations_inflight{app}` | Started queries and transactions on the main pool that have not settled. |
| `ais_pg_operations_inflight_peak{app}` | Highest in-flight count since process start. A scrape does not reset it. |
| `ais_pg_dedicated_connection_up{app,kind}` | 1 when the gateway holds the dedicated connection, else 0. `kind` is `leader` or `listen`. |

The `app` label is `gateway-node`, `console` or `transcript-ship` on the main pool. `gateway-node-session` reports the
configured limit of the separate gateway session pool. The console reports its transcript archive pool once it loads.
The shipper reports its index pool after the start steps succeed. The optional shipper session route carries no work.
Short-lived migration pools are outside this scope. The dedicated connection gauges use `app="gateway-node"`.
The leader gauge tracks the reserved connection from a successful reservation, even if another replica holds the lock.
The series is absent when the credential store is disabled.
The LISTEN gauge reads 1 after the first successful subscription. It returns to 0 on a drop, close or final unsubscribe.
The LISTEN gauge relies on Bun's `onclose` callback. If it misses a socket failure, the gauge stays at 1 until the next LISTEN or close.

The operation count includes time in Bun's queue. In-flight above the pool limit is a saturation signal for driver queuing.
One transaction counts as one operation through commit or rollback. The statements inside it do not add
to the count. Work on a reserved connection is outside this count. The count excludes `sql.file(...)`, so it is a lower bound for all pool operations.
Bun SQL 1.4.4 keeps its open and idle counts and its
queue private. Its close callback can run without a matching connect callback. Exact open, idle and waiting connection
counts are unavailable through the public API.

### Recovery

- The LISTEN connection reports a close (Bun's `onclose`). The shared listener then opens a fresh connection, listens on
  every channel again, and only then calls the reconnect handlers, so each component reads its state again and replays what
  it missed. Before this change Bun re-listened by itself and no handler ran, so a notice sent during the gap was lost.
  A close that arrives while a new connection is still opening is not ignored: the listener drops that connection and tries again.
  This fix is the one behaviour change that is on with the session URL unset.
- The leader lock is a session lock. If its connection dies, the connection reports the close (`onclose`) and the old leader
  steps down at once, not at the next tick. The database frees the lock, and exactly one other replica takes it.
- A reserved (pinned) connection is not recycled by the pool's `maxLifetime`. Bun replaces idle pool connections at that age
  and leaves a reserved one alone. A pooler's own `server_lifetime` (3600 s by default) is a pooler setting: keep the
  session route away from a pooler that enforces one on busy connections. `test/gateway/pg-recovery.test.ts` proves the driver
  behaviour with a 1 s lifetime and the failover scenarios with fake and real drivers.

## Refresh guard

The gateway alone refreshes account logins, and a provider rotates the refresh
token on every refresh, so two refreshes racing (or one replayed with a spent
token) kill the login. `src/gateway/refresh-guard.ts` wraps the one refresh
that the credential cache and the idle keep-alive both use (design after
CLIProxyAPI's refresh journal):

- One refresh per account at a time across all replicas: a PostgreSQL
  session-level advisory lock on a reserved connection
  (`src/gateway/pg-refresh-backend.ts`). A holder that dies loses its session,
  so the database frees the lock. The journal queries run on that same
  connection. With a split, the session pool allows two concurrent holders by default.
  With one pool, two connections stay free for ordinary queries, so the default pool of six allows four holders.
  Every backend call is bounded to about 5 s
  (a client timeout, plus a best-effort `SET statement_timeout` on the reserved connection; never a startup parameter, which a connection pooler rejects).
- Adopt first: the latest stored grant is re-read under the lock. A newer
  refresh token or expiry (or an access token that no longer matches the one
  the caller saw) is used as it is; no token request and no journal row. A grant
  read error fails retryably (no alert, nothing sent).
- Journal (`gateway_refresh_journal`, indexed by account and old fingerprint):
  the claim is written by the refresher (`beforePost`) immediately before the
  token request, under its file locks, and resolved after it (retried on
  error). A pass that sends nothing journals nothing. Rows hold refresh-token
  fingerprints only, never a token. Outcomes: `refreshed`, `failed`, `lost`
  (provider rotated but no store was written), `interrupted`, `recovered`, `dead`
  (the token endpoint answered a dead-grant code; the OAuth code is stored in the
  nullable `code` column, migration 0007).
- Never resend a dead grant: at the first dead answer the claim is resolved `dead`,
  the revoked marker is written and the `login-revoked` alert is raised (once per
  login and fingerprint; the text names the provider and identity). Every replica
  then refuses that refresh token before any request, by the journal, so the keep-alive,
  the 401 path and `ensureUsable` all stop. A new login (a different refresh token)
  clears the marker, the alert and `ais_gateway_login_revoked`.
- Never reuse a rotated-out token: a stored token the journal shows as
  `refreshed` or `lost` (the provider rotated it) to a different token is refused (a restored backup or lagging
  store), and this process also remembers such tokens in memory for the times
  the journal cannot be read. An unresolved claim for the stored token (a
  crash, a SIGTERM or kill, a lost answer) is AMBIGUOUS: the provider may have
  rotated the token. It is closed as `interrupted`, the login is flagged `at-risk`
  and the token is NEVER sent again, on any replica (owner decision, 6 Dec 2026:
  the old rule that sent it once more met a spent token, and a provider with
  reuse detection can revoke the whole token family). Only a new login (a
  different refresh token) clears it. An open claim
  younger than 2 minutes that another holder made is a refresh in flight (its lock can be lost
  to a database failover while the request is out): nothing is sent and the call is retryable.
  A token request that timed out after it was sent, or that got a success status
  with an unreadable body, is journalled `interrupted` with code `timeout` and
  flags the login at-risk at once. A store write that fails after the provider
  answered with a new token is journalled `interrupted` with code `persist-failed`
  (at-risk as well). The `login-at-risk` alert is raised once, with the login command. Resolve
  retries run on a fresh pool connection, not the lock's. A claim whose token
  the stores have moved past is closed as `recovered`.
- Retention: every 6 hours resolved rows older than 30 days are deleted,
  keeping the newest 50 per account and all open claims; rotated-out evidence
  (`refreshed`, `lost`, `interrupted`) is kept for a year.
- A lock handle that arrives after the guard gave up is released, never leaked.
- Database or guard unavailable (lock timeout, connection error, journal read or
  claim error): nothing refreshes. The refresh throws a retryable error, the
  `refresh-guard-degraded` alert is raised (it says the login is not refreshed
  until the guard works), and the current access token is served until it expires.
  A lock call that is slow or fails is retried on a fresh connection while the 60 s
  lock deadline lasts, so a database restart does not fail the refresh at once. Only a
  gateway with no database (`fileLockFallback`) refreshes under AIS's
  `.oauth_refresh.lock` file lock and the `expectedAccessToken` compare-and-swap.
  A lock timeout is not alerted as a dead login.
- Renew ahead: the keep-alive renews claude and grok logins at 50% of the access-token
  lifetime (expiry minus mint time, else 8 h for claude and 6 h for grok), never closer
  than 20 minutes to expiry. The lifetime is observed when the grant has no mint time: expiry
  minus the time of the last successful refresh (kept from the journal). No renewal ahead runs again
  within half of that lifetime after a success. Codex and kimi keep their own rules.
- Gauges: every replica, every minute, seeds from the journal and re-reads each managed login (expiry, lifetime,
  revoked), so a new sign-in clears `ais_gateway_login_revoked` on all replicas. The `login-revoked` alert,
  the dead-grant counter and the marker come only from the replica that received the dead answer; a refusal by
  the journal is logged and counted as `refused-dead` and raises nothing. A migration waits at most 5 s for its
  table lock and retries, so it never queues behind the retention delete.
- One JSON log line per refresh result:
  `{"event":"refresh","provider","identity","replica","outcome","expiresAt","code"}`.
  No token and no email.
- `stop()` waits for refreshes and the keep-alive in flight before closing the
  backend.
- Metrics, per `provider` and `identity`:
  `ais_gateway_refresh_attempts_total`, `ais_gateway_refresh_successes_total`
  (renewed or adopted), `ais_gateway_refresh_failures_total`,
  `ais_gateway_refresh_lock_waits_total`,
  `ais_gateway_refresh_lock_wait_seconds_total` and
  `ais_gateway_refresh_guard_degraded_total`.
- Renewal metrics, per `provider` and `identity` (aggregate with `max by (provider, identity)` across
  replicas): `ais_gateway_refresh_last_success_timestamp_seconds` (seeded from the journal at start),
  `ais_gateway_login_expiry_timestamp_seconds`, `ais_gateway_login_lifetime_seconds`,
  `ais_gateway_login_revoked` and `ais_gateway_refresh_dead_grant_total{code}`.
- Admin route `GET /logins/renewal` (admin token): per login, `renewedBy`, `lastRefreshAt`,
  `lastRefreshReplica`, `lastError` (only while newer than the last success), `expiresAt`,
  `nextRefreshAt` and `revoked`, from the journal and the stored login.
- Admin route `GET /limits` (admin token, optional `provider` and `identity` filters): `{ limits: [...] }`,
  one row per managed identity of claude, codex, kimi and zai (pool members plus the pins of active apps,
  canonical names, deduplicated). Each row carries the usage source's reading: `status`, `capturedAt`,
  `stale`, `maxUtilization`, `windows[]` (`label`, `utilization`, `resetsAt`, `model`) and `extraUsage`.
  A claude row also carries `plan` (`type`, for example `claude_max`, `tier`, `checkedAt`, `stale`). It comes from
  the login's own `GET /api/oauth/profile`, read again every hour, so a plan upgrade shows without a new login.
  The `subscriptionType` saved in a login file is written at login and is never the plan source.
  Codex, kimi and zai rows carry `planLabel`, the short plan display label of their limits fetch. The console
  maps both forms onto the row's `plan` display label (`mapGatewayLimitRow`).
  The reads come from the same 45 s cache the proxy selects on: a request never waits on a fresh fetch
  and never refreshes a token. An identity with no reading yet answers `status: "unavailable"` and fills
  in behind. The console Identities page merges these rows over its host scan (`src/server/gateway-limits.ts`).

## Credential store and replicas

The gateway can keep every login in PostgreSQL instead of host files, so it runs on any node and as several replicas
(`src/gateway/home-store.ts`, `home-mirror.ts`, `home-import.ts`, `pg-leader.ts`, `browser/cluster.ts`). PostgreSQL is
the source of truth.

What is stored: an encrypted copy of exactly the files the file-based model uses, keyed by their HOME-relative path
(table `gateway_home_files`): the identity registries, each account's credential files (member store copies with their
`.claude.json`, identity-folder logins, swap pool copies, pi and kimi copies, zai `crush.json`, opencode
`auth.json`), revoked markers, the ownership heartbeat and the host home the registries were written on. Every replica
writes the rows into its own HOME and follows changes (LISTEN `ais_gateway_files`, plus a 5 s poll), so the refresh, the
guard and the credential cache work unchanged. Registry paths are translated with `AIS_HOST_HOME`, taken from the
imported metadata when the deployment does not set it. Opencode's SQLite database is not copied: when it holds a Go
credential (static key or the Console login's OAuth access token), the import writes it to
`data/opencode/ais-gateway-key.json` for the replicas (never onto the host), even when `auth.json` still holds a key.
OpenCode v2 never updates `auth.json` after a new sign-in, so its key can be long expired. The gateway reads the
database first, then that derived file, then `auth.json`.
The Console login is a 30-day OAuth grant with a rotating refresh token that OpenCode renews only when it runs. The
console's auth refresh scheduler renews it 72 hours before expiry (`src/identities/opencode-console-refresh.ts`,
OpenCode's own `POST <server>/auth/device/token` request) and writes it back to opencode.db with a compare-and-swap;
after every pass (renewal or not) the same refresher pushes the derived key row straight into the gateway database through
the admin path (`pushDerivedRow`, kind `derived`, compare-and-swap, like a kimi login). No host-sync import runs and the gateway
reads no host file. A failed push is a loud error and is retried on the next pass; with no store config in the process the
refresher only says so. `ais auth refresh <identity> --tool=opencode` renews it now.

Encryption: AES-256-GCM, key in `AIS_GATEWAY_STORE_KEY` (32 random bytes, base64 or hex; `openssl rand -base64 32`), the
path as associated data. Losing the key loses the logins (re-run the import from the host files); rotating it means a
fresh import into an emptied table.

Refresh: under the account's advisory lock the guard first pulls the account's rows into HOME (adopt-first and the
journal see the store's copy), refreshes, and pushes the changed files back (compare-and-swap on the version it pulled)
before the lock is released. If the lock cannot be taken (database error) the refresh is refused and retried later: a file
lock is local to one pod, so refreshing without the shared lock could send one single-use token twice. A push that fails is
retried (also pushing every changed tracked file of the account), then raises the alert `credential-store-write-failed`
(cleared by the next good push) and is left to the background pass; `stop()` makes a final bounded push of anything still
unpushed, and the keep-alive stops starting refreshes once the gateway drains. The journal already refuses the spent token
anywhere else. A row that does not decrypt is skipped with a warning naming only its path. Everything for one account in one process runs under an in-process mutex, so a background
pull never lands between a refresh's write and its push.

Host sync keeps any login entry that is not fresher than its row: a host entry is never overwritten unless that entry holds no real login (a placeholder), shares a refresh token with the row's corresponding entry, holds a token the refresh journal shows rotated out for the same account, or holds a token the owner replaced. A shared sibling entry (Claude `mcpOAuth`, another Grok account) never proves lineage for a different entry. The rule is the same on every branch: row unchanged, row moved, first pass after a restart and `ais gateway store sync --once`. Proven copies merge per entry (including per server key inside Claude `mcpOAuth`) and push while respecting `keepHostLogin`, so a second login in the file is never dropped and a gateway-owned login never lands in a native identity folder. An unproven entry stays untouched, one warning names the path, and a retry (`ais gateway store import` with direct database access, or `ais gateway store sync --once`) pushes it once it is fresher. A shared pi `auth.json` merges per entry instead.

The host never creates rows, with one narrow exception: `pushDerivedRow` (OpenCode renewal) creates the `derived` OpenCode Go key row of an identity through the admin route, compare-and-swap.

Sync rule per file (base = the version and hash this replica last synced): local unchanged and row moved, the row is
written; local changed and row unchanged, the file is pushed; both changed (or no base yet), a login goes to the fresher
grant (later expiry, ties to the store), registries and host files keep the host's copy under a file store and take the
row otherwise. The shared pi `auth.json` (account `pi/<name>`, one entry per provider) is merged per top-level key instead:
the fresher subtree wins per key, so two replicas rotating different providers both keep their entry; a push that cannot
settle throws. Every pass lists all row metadata (versions can commit out of order). Deleted files are not propagated.

Environment (`ais gateway serve`):

- `AIS_GATEWAY_CREDENTIAL_STORE=pg` is the only mode (owner rule, 7 Dec 2026: the accounts are only logged into the gateway, everything
  goes through the database, never host files). `files` or unset fails closed at start.
- `AIS_GATEWAY_STORE_KEY` (required).
- `AIS_GATEWAY_FILE_STORE` and `AIS_GATEWAY_STORE_IMPORT` are removed. The gateway has no startup import, no timed import and no file
  store mode: HOME is a writable pod-local directory (emptyDir) and is overwritten from the store. A deployment that still sets
  either variable fails to start (`credentialStoreFromEnv`). A login file found in a replica HOME is never uploaded: the mirror
  replaces an older file with the row, and pushes a FRESHER local login again after a container restart (the emptyDir HOME survives a
  container restart, the in-memory bases do not, so the only copy of a rotated token is never overwritten). A login file with no row at
  all is renamed to `<file>.unlisted` at start (`HomeMirror.setAsideUnlistedLogins`), so no reader serves it and nothing is deleted.
  The scan covers every login file name the readers read (`.credentials.json`, `auth.json`, `credentials.json`, `auth.toml`,
  `crush.json`, `api-key.json`, `oauth_creds.json`, `antigravity.json`, `credentials/kimi-code.json`, the OpenCode `auth.json` and
  `ais-gateway-key.json`, and the OpenCode `opencode.db` with its `-wal` and `-shm` files) in `.ais/gateway-members` (walked like a tool folder) and in the tool folders (`.claude`, `.codex`, `.grok`,
  `.kimi-code`, `.pi`, `.opencode`, `.zai`, to depth 6, skipping history and cache folders). Update the list when a reader learns a new login file (`test/gateway/reader-files-set-aside.test.ts` walks `readerLoginFiles` and fails on a name the set-aside misses).
  The set-aside renames files in real tool folders, so it runs only on a declared scratch HOME: `AIS_GATEWAY_SCRATCH_HOME=1` and nothing else (a pod alone never counts: agent pods hold live logins); a HOME that holds `.ais/config` never counts. On any other HOME it logs why and renames nothing. Rollout order: set `AIS_GATEWAY_SCRATCH_HOME=1` in the `ais-gateway-node` DaemonSet container env in `.cluster` FIRST (harmless to the old image), then release this change. Without the variable the set-aside does not run and the gateway logs it.
  `startGateway` itself needs `credentialStore` (the old file mode is gone for every caller, not only the CLI).
  Test: `test/gateway/no-host-login-files.test.ts`.
- `AIS_GATEWAY_REPLICA_URL` (default `http://$POD_IP:<admin port>`): this replica's admin address for the browser relay.

Import (the ONLY importer of host login files into the database): `ais gateway store import [--dry-run]` on the host
that holds the files (needs `AIS_GATEWAY_DATABASE_URL` and `AIS_GATEWAY_STORE_KEY`; nothing in the gateway or console server calls
it). Every row it replaces is first copied to a `backup` row (`.ais/import-backups/<run>/<path>`, kind `backup`, never written into a
HOME), and the answer lists paths only, never content (`runStoreImport`). Idempotent: a missing path is added; registries, host files and markers take the host copy; a
login is replaced only by a strictly fresher grant, under the account's refresh lock, and never by a refresh token the
journal shows rotated out; the heartbeat is only seeded. The host sync below never runs it. The backup row is written BEFORE the
replace, and a failed backup write aborts the replace. Backup rows have no account, so `ais gateway store prune --backups [--days=<n>]`
(and `prune --retired`) removes the ones older than 30 days. The admin API never lists, serves or accepts a `backup` row, so a host never
writes old login content to disk.

Host files (`src/gateway/host-sync.ts`, `ais gateway store sync`): the replicas have no hostPath, so the host that holds the
real login files keeps them in step itself. It runs the file-store mirror (HomeMirror with `fileStore`, the rule above)
against the host HOME. It has NO import: no startup import, no timed import (owner rule, 7 Dec 2026: new logins reach the database only
through a console sign-in or `ais gateway store import`). TRANSITIONAL EXCEPTION, kept on purpose: a gateway refresh is written into the
host file (so grok, kimi, pi, zai, opencode and anything else reading its own files never holds a refresh token the gateway rotated), and a
host file that changed (a host tool's own refresh) is still pushed when its grant is fresher. Blocking that push now would fork tokens,
because those host CLIs refresh their own login: the database would keep a refresh token the host rotated out, and the gateway login
would die. Follow-up: remove the push (make the host mirror database-authoritative) when no host CLI refreshes its own login.
Newest token wins both ways; a login never replaces a fresher one, and the admin API refuses a token the journal shows rotated out.
Freshness is the grant's expiry (`grantFreshness`); a refresh token's own expiry (`refreshTokenExpiresAt`,
`refresh_token_expires_*`) is ignored, because Claude Code keeps it when it blanks a login after a failed refresh, and
counting it made a blanked file look fresher than the live grant.

- Runs as a child of the host profile-sync daemon (`src/sync/store-sync-supervisor.ts`), no unit of its own, only when
  the host holds the key (`AIS_GATEWAY_STORE_KEY` or a file named by `AIS_GATEWAY_STORE_KEY_FILE`). The host opens no
  database connection: it calls the gateway admin API (`AIS_GATEWAY_ADMIN_URL`, `AIS_GATEWAY_ADMIN_TOKEN`) at `/store/*`
  (`src/gateway/admin-store.ts`, client `src/gateway/home-store-http.ts`). Rows travel encrypted: the host encrypts and
  decrypts with its key (same AES-256-GCM, path as AAD), and the gateway only checks that a pushed row decrypts with its own
  key and matches its checksum. A long poll (`GET /store/wait`, 25 s) replaces LISTEN; the 5 s poll stays as a fallback.
  The import's journal check reads `GET /store/journal`. It holds no lock; its writes are compare-and-swap on the row
  version. The old direct path runs only with `AIS_GATEWAY_STORE_DIRECT=1` and `AIS_GATEWAY_STORE_DATABASE_URL` (kept for one
  release; `store prune` still needs it). `AIS_GATEWAY_STORE_DATABASE_URL` also makes the console stand down. Restarted
  with a backoff (10 s to 5 minutes); it exits when the daemon goes. One per host (lock `~/.ais/state/gateway-store-sync.lock`).
- `ais gateway store prune --retired --tool=<tool> [--dry-run]` (owner command, direct database path) deletes the rows below
  `.<tool>/identities/<name>/` for a name that the tool's store registry (`.<tool>/identities.json`) tombstones or no longer
  lists. It keeps a swap pool record, a pool account, and any name that an active gateway app pins. Each delete is
  compare-and-swap on the listed version. It refuses the whole run when the registry row is missing, unreadable or lists no
  identity, or when `GET /apps` fails (`src/gateway/store-prune.ts`).
- `ais gateway store setup --key-file=<path>` reads the database URL from stdin (never argv), proves the database answers
  and the key decrypts a row, writes both into `~/.secrets` (backup first, mode 0600) and restarts the daemon.
  The URL must reach the database from the host: the pooler's service address, not an in-cluster DNS name the host
  cannot resolve.
- `ais gateway store sync --once`: one pass, prints counts only (written, pushed).
- Logs name paths and error class names only, never a token.

Replicas:

- Leader: a session advisory lock (`ais-gateway-leader`). Only the leader runs the idle keep-alive and writes the
  heartbeat (pushed to the store, so a file-store replica writes it back for the host). Every replica serves and refreshes
  on demand (401, expiry) through the guard.
- In-memory state that is per replica and safe to diverge: exhausted and short holds (each replica learns a 429 or a
  credential failure from the upstream itself, at the cost of one extra failed attempt per replica), the side-count
  fallback while the database is down, the 401 refresh cooldown, pairing rate limits and active-session counts. Shared:
  apps, tokens, usage, side counts, the refresh lock and journal, the logins, browser presence.
- Quota holds (a 429 proving exhaustion, a 402/403, a model-scoped 429) last until the provider's reset. They end early
  when the one fresh usage read right after the 429 is live and below 100% for the request's model, or by a probe: while
  the pool has no headroom, one request per held member, replica and 5 minutes goes to that member anyway. Anthropic's
  answer decides: a 2xx ends its account hold and its hold for that model; a refusal renews the hold and is passed through.
  The usage endpoint answers 429 for full accounts, so without the probe a reset spent outside the gateway (incident 16 Nov
  2026) stayed held for days on every replica that had seen the 429.
- Browser relay: see `docs/agents/browser.md` (sockets stay on their replica; calls are forwarded).

Health: `/healthz` is liveness (`ok` while the process serves, unless the CONNECT listener stays down; see below). `/readyz` is readiness: 503 while warming (with the
store: until the first full pull finished) or draining. Once warm, a replica stays ready while the database is down: it
serves from the logins it loaded, ledger rows queue in memory (oldest dropped past 50,000) and the store sync retries
on its poll. Taking it out of rotation would leave no gateway at all while the PostgreSQL primary is down. The body
says `ready, database unreachable` when the database has not answered a ping (every 5 s, 2 s timeout) for 15 s, and
the log has one `database unreachable` line per outage. A replica that never warmed stays unready.

CONNECT listener (TCP 47132, only when the replica is configured with a CONNECT proxy): a failed start never stops the
gateway, but the replica is not ready without it. The gateway retries the start with a backoff (1 s, doubling to 30 s) and
logs each failure with its reason at error level, and logs once when the listener is up. Until it listens, `/readyz`
answers `503 connect proxy not listening` (checked after the other readiness answers). If the listener stays down for 5
minutes, `/healthz` answers `503 connect proxy not listening for <n> s`, so the kubelet restarts the container. A replica
with no CONNECT proxy configured is unchanged. Metrics: `ais_gateway_connect_proxy_up` (1 listening, 0 configured but not
listening; the series is absent when no CONNECT proxy is configured), `ais_gateway_connect_proxy_down_seconds` (same
rule) and `ais_gateway_connect_proxy_start_failures_total` (always present). `ais_gateway_ready` and `ready()` follow
`/readyz`, so they are 0 while a configured CONNECT proxy is not listening. A listener that dies after it started (a server
error or an unexpected close) is closed, reported as not listening, and started again with the same backoff; the 5 minute
`/healthz` limit counts from that moment. Each start attempt is given up after 10 s, and a start that finishes late is
closed. The cluster liveness probe also opens a TCP connection to the CONNECT port, so it can restart the container after
about 3 minutes of a dead listener, before the 5 minute `/healthz` limit, and it catches a listener that dies after start. A failed start releases its loopback TLS listener and renewal timer, so retries leak nothing.

Drain (`src/gateway/drain.ts`, incident 27 Nov 2026: six rolls in 100 minutes cut agent streams). On SIGTERM a replica
fails `/readyz` at once and then runs three phases. No fixed sleep sets how long it lives.
1. Settle. The listeners stay open and every request that still arrives is served, with `connection: close`, because
   kube-proxy and the routers need a moment to stop sending traffic. The phase ends when no client request or CONNECT has
   arrived for `AIS_GATEWAY_DRAIN_SETTLE_QUIET_MS` (default 2000), at most `AIS_GATEWAY_DRAIN_SETTLE_MAX_MS` (15000) after
   SIGTERM. Health, readiness and metrics requests never count as arrivals.
2. Refuse. A new request gets 503 with `retry-after: 1`, `connection: close` and the error reason `draining`, in the
   provider's error shape. Clients retry that status on the next replica. A new CONNECT gets `503 Service Unavailable` with
   `retry-after`. The pod-local probe tunnels (CONNECT to 127.0.0.1 on the proxy port) and the probe paths still answer, so
   the kubelet and the monitoring see the drain.
3. Wait. The replica exits when no request, stream or busy CONNECT tunnel is in flight. A tunnel counts as busy for 5 s
   after its last byte (`TUNNEL_BUSY_MS`); an idle tunnel is cut and its client reconnects. There is no timer on this wait.
   `AIS_GATEWAY_DRAIN_CEILING_MS` (default 0, no ceiling) is for the platform: set it below the pod's grace period. At the
   ceiling the replica adds what it holds to `ais_gateway_drain_cut_streams_total`, stays up for
   `AIS_GATEWAY_DRAIN_CUT_HOLD_MS` (default 45000, longer than the 30 s scrape interval) so the count is scraped, and then closes the rest.
   The grace period must be longer than the ceiling plus the hold.
Metrics (scrape the pod while it drains: use a Service with `publishNotReadyAddresses`): `ais_gateway_inflight_requests`,
`ais_gateway_open_tunnels`, `ais_gateway_draining`, `ais_gateway_drain_phase{phase}`, `ais_gateway_drain_seconds`,
`ais_gateway_drain_inflight_at_start`, `ais_gateway_drain_cut_streams_total` and `ais_gateway_drain_refused_total`.
Bun's `server.stop(false)` closes idle keep-alive connections at once, which is why the listener stays open until the drain
ends: a client that reuses an idle connection during the roll gets an answer, not a reset.

The console stands down for every store-owned login (`docs/agents/console-web.md`, `AIS_GATEWAY_STORE_DATABASE_URL`).

## Member store and routing every identity through the gateway

The gateway used to read each account's login from the same identity folders the local tools use (the registry's
`configDir`, mounted into the pod). Replacing those files with a gateway entry would therefore have destroyed the
gateway's logins. The gateway now has its own member store, `~/.ais/gateway-members/<tool>/<identity>/`
(`AIS_GATEWAY_MEMBERS_DIR` overrides; claude: `.credentials.json` plus the `oauthAccount` record of `.claude.json`;
codex: `auth.json`). It lives under `~/.ais`, which the gateway pod already mounts read-write, so no new mount is needed,
and the host snapshot export skips it. `bun run backup` (and the pre-install backup) commits it as the `gateway` group,
since once identities are routed it holds the only live logins. A store copy counts only when its login file parses and
holds a refresh token: an empty or partial file left by a crash is ignored.

- `ais gateway serve` and `ais gateway local` (`enableMemberStore()` in `src/identities/gateway-members.ts`) resolve any
  identity whose store holds its login file to the store folder, at the one I/O boundary (`loadIdentitiesFile`). Identities
  without a store copy behave as before, so grok, kimi and pi (no local route yet) are unchanged. `saveIdentitiesFile`
  refuses to write store paths into a registry. The heartbeat carries `memberStore: true` so the host can tell which build
  is running.
- Every other process (host timers, CLI, console pod) treats an account with a store copy as the gateway's
  (`isGatewayManagedHere`), heartbeat or not: it never refreshes, heals or reconciles that login. For claude, such an account
  is gateway-managed even when it is not a member of a gateway-routed pool. Usage readers skip a folder that holds the
  gateway app token, so it never reaches Anthropic.
- Sticky ownership (`src/identities/gateway-owned.ts`, file `~/.ais/gateway-owned.json`): a login the gateway ever named
  in its heartbeat stays the gateway's on the host until `ais gateway release <tool>/<identity>`. The host store sync
  records the heartbeat's held list each time it pulls the heartbeat, and `isGatewayManagedHere` records a codex, grok or
  kimi login the first time it sees a fresh heartbeat name it. The record never shrinks by itself, so a stale heartbeat
  (gateway down, database push failing) never hands a login to a host refresher. Every host refresher goes through that one
  check: `ais gateway local`, the web daemon, `ais auth refresh` (also with `--force`), the kimi usage refresh (also for a
  pi-only kimi login, now under a lock), and the pi import and sync (an owned login is left out of pi's `auth.json`).
  The store sync never writes a store row into the identity folder of an owned login, and the sync merge guard and swap
  pools count it as held here. `release` refuses while a fresh heartbeat still names the login, unless `--force`.

`ais identities route-all-via-gateway [--dry-run]` (host CLI only, never inside a gateway process) does the switch. Per
identity, under the account's refresh locks (the ones the gateway takes before it renews the login):

1. it refuses unless a fresh heartbeat from a gateway built with the member store names the account with a successful
   renewal;
2. it refuses while any session uses the folder: a running `claude` or `codex` process (this user's, found in `/proc`)
   whose `CLAUDE_CONFIG_DIR` / `CODEX_HOME` is the folder (or, without the variable, the tool's default folder). A session
   started before the switch keeps the old login in memory and later refreshes it with the single-use refresh token the
   gateway now renews; the gateway's copy then fails `refresh_token_reused` and the account is lost. Codex also writes that
   login back over the gateway entry. The report lists the pids; end those sessions, then run the command again. There is
   no override. Checked again under the locks, right before anything is written, and once more after the switch (pids
   found then are reported as a warning and the exit code is 1). Detection: argv[0], the executable or a node launcher's
   argv[1] named after the tool or its package entry (`node …/@anthropic-ai/claude-code/cli.js`, or the Agent SDK's bundled
   `node …/@anthropic-ai/claude-agent-sdk/cli.js`); folders compared after
   resolving symlinks; a process without the variable uses the default folder in its own `HOME`. A console-pod session
   carrying `AIS_HOST_HOME` has its container paths (under its `HOME`, e.g. `/home/ais`) mapped back to the host home; a
   pod session without `AIS_HOST_HOME`, or running as another uid, is not seen. When the scan cannot run (no `/proc`, as on
   macOS, an unreadable `/proc`, or one that hides this very process, as with `hidepid`) the identity is refused.

   It also refuses while another copy of the login would keep refreshing it:
   - a swap pool folder of the same tool that is not gateway-routed and whose active member is this identity, or whose
     login has the same refresh token or account. Every session started with the pool uses that copy. Pools are routed
     first in the same run (see "Swap pools" below), so this only refuses when the pool itself was refused (a running
     session in it, a symlink, the gateway holding none of its members): fix that, or swap the pool to another member
     (`ais swap <tool> to <member> --pool=<pool>`), then run again. A routed pool folder holds no login and never counts;
   - pi keeps its own copy of each identity's claude (`anthropic`) and codex (`openai-codex`) login in the same-named pi
     identity's `auth.json` (`oauth-reconcile.ts`), and once the store copy exists the reconcile no longer converges them.
     pi has no local gateway route, so that entry is removed (under pi's `auth.json.lock`, after a unique
     `auth.json.pre-gateway.<timestamp>.bak`; every other provider is kept) when it is the same refresh token or provably
     older (claude: `expires`; codex: the token's `iat` against `last_refresh`). pi then has no login for that provider for
     the identity until pi gets a gateway route. Refused instead: a pi copy that may be fresher (run
     `ais auth sync --tool=pi` first), a pi swap pool or a differently named pi identity holding the same refresh token,
     and any running pi session. Any pi session at all, whatever its folder, refuses the routing of every identity with a
     pi copy: one pi instance reads every pi identity's `auth.json`, so stop all pi sessions first;
3. pi's copy is removed first (a failure there leaves everything else as it was), then it moves the login into the member store. A store copy already there is the gateway's live login: it is replaced only
   by a login of the same account (claude: the `.claude.json` account uuid; codex: the token's account id) that is
   provably fresher (claude: later `expiresAt`; codex: later `last_refresh`), after a unique backup. A folder holding a
   different account is refused; an older, equally fresh or undatable local login (a restored or touched folder) leaves the
   store copy as it is. The store files are written durably (temp file flushed, renamed, folder flushed) and read back, and
   nothing local changes unless the store then holds a usable login. The login file is written last: its presence is what
   switches the gateway to the store. Any failure from the store write on (a read-back mismatch, `EACCES` on the folder)
   rolls back, so the login keeps exactly one holder: the folder gets its login back and the store copy this run wrote is
   renamed to `<file>.rolled-back.<timestamp>.bak`, so the gateway reads the folder again. If the folder cannot be
   restored, the store copy stays active and is then the only holder (the folder's login is in its `.pre-gateway` backup);
4. it backs up each local file it changes to `<file>.pre-gateway.<timestamp>.bak` (exclusive, 0600, flushed and read back,
   never overwritten or deleted) and writes the entry: claude `.credentials.json` gateway entry, `ANTHROPIC_BASE_URL=<configured
   AIS_GATEWAY_PROXY_URL>/agents-claude` in `settings.json`, `apiKeyHelper` removed; codex `auth.json` as an API-key file holding the app key, `model_provider =
   "ais-gateway"` and its tables in `config.toml`, with the key printed by `~/.local/bin/ais-codex-gateway-key` (created if
   absent, an existing one is kept).

Keys are `AIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN` and `AIS_GATEWAY_APP_AGENTS_CODEX_TOKEN` (apps `agents-claude`,
`agents-codex`). Reported and left alone, exit code 1: a tool with no local route (`src/gateway/local-routes.ts`: today
grok, kimi, pi) or no key, an account the gateway does not hold, a folder with running sessions, a folder whose login is
a different account than its store copy, a folder without a refreshable login, a swap pool folder the gateway holds none
of the members of, and a symlinked file.

Re-running changes nothing in an identity already routed, but checks its other holders again: a swap pool holding the
login or a pi copy that may be fresher is reported (status `already-routed`, exit code 1), and pi's same-named copy is
removed as on a first run. An entry written before the routing record existed (see below) gets the record on a re-run.
To undo one identity, see "Undoing the routing" below.

### Swap pools with routed members

A gateway-routed pool folder holds the gateway entry, never a member's login (claude: `.credentials.json` entry and
`ANTHROPIC_BASE_URL` at the gateway; codex: the API-key `auth.json` with the app key, or the `ais gateway codex-home`
placeholder login, plus `model_provider = "ais-gateway"`). Detection: `src/identities/pool/gateway-pool.ts`
(`isGatewayRoutedPool`; codex: the entry in `auth.json` or the gateway provider in `config.toml`).

How the gateway picks a member: per request, `src/gateway/select.ts` `pickIdentity` takes the member with the lowest
utilisation below the app's reserve (unknown usage after known headroom). A pool only offers logins the gateway manages.
`poolManagementCheck` (serve.ts) gates the member list through `onlyManaged`, even without a credential store. An opencode
identity is a member only while the gateway holds a credential copy for it, so a non-gateway identity is never a candidate.
A known-dead login is also never a candidate on either path. `CredentialCache.loggedOut` is a cheap probe (no refresh, no
network) that selection consults first. It reports a dead-grant diagnosis that still matches the store, a matching durable
revoked marker, a retired or unknown identity, or a plain identity with no credential. Selection drops those members, so a
streamed body (which cannot fail over) never lands on a logged-out login. The local proxy's direct fallback path
(`defaultLocalMembers` in `src/gateway/local.ts`) tries the pool's `swapPool.active` first. There is no pinned member for
pool apps (a pin is rejected, task 4.119). So for a routed pool:

- `ais swap <tool> to|next` (manual, auto, launch, hook) records the active member (registry and ledger) and copies no
  login: the note says the gateway picks the member. The pool's gateway entry stays; a real login found there (a `/login`
  or `codex login` inside the pool, an older build's copy) is backed up (0600 `.pre-swap` / `.pre-heal`) and replaced, and
  is never written back to a member (the gateway holds the members' logins). No app token in the secrets file is an error,
  never a fall back to a member login. Codex sessions of a routed pool need no relaunch after a swap.
- Pool heal (scheduler tick and launch check) keeps the entry in place and never restores the active member's login over
  it. Before this, the codex heal treated the entry as a damaged pool file and restored the active member's vault into it,
  and the launch check, not counting the entry as credentials, bootstrapped a member copy in: that is how a member login
  reappeared in a routed codex pool about a second after the entry was written.
- A plain (unrouted) pool refuses to swap to a routed member (one with a member store copy, or whose folder holds the
  entry) with the way out (route the pool), instead of copying the entry or the store login.
- Codex pool creation accepts members whose login the gateway holds.
- The pool keeps the refresh write-through away: a member's refresh never writes into a routed pool folder (claude and
  codex, `poolStoreDirsFor`).
- Usage reads: the gateway logs `{"event":"usage-read","outcome":"failed","error":...}` when a member's upstream usage
  read starts failing, and `"outcome":"recovered"` when it reads again, once per change (`src/gateway/usage-source.ts`).
  Its figure is otherwise kept, marked stale, with no other trace.
- AIS sync and the live inbox never put an arriving login over a routed pool's entry (`kept-pool-entry`, logged); other
  pool files merge as before (`src/sync/gateway-guard.ts`).
- Usage: `ais swap status`, `ais limits`, the console and the gateway's own pool choice read a routed member's usage from
  its member store copy: claude with the store's access token (never refreshed here; an expired copy is reported), codex
  with one GET of `chatgpt.com/backend-api/wham/usage` with the store's access token (no `codex app-server` against the
  store, which could refresh and spend the gateway's refresh token). `ais swap status` marks the pool as routed
  (`gatewayRouted: true` in `--json`); `*` is the recorded active member.

`ais identities route-all-via-gateway` routes pool folders before their members, with the same checks as a member: no
running session in the pool folder, no symlinked file, and the gateway must hold at least one of the pool's members. A
login found in the pool folder is a copy of a member's login (sessions in the pool refresh it): under the pool lock and the
refresh locks (pool folder first, then the owner's folder and store copy, the order swap and refresh use), it goes back to
the member it belongs to (same refresh token, else same account; the active member first) when it is provably fresher
than that member's copy (the member store copy when the gateway holds the member, else its folder), after a unique backup.
Then the pool's files are backed up (`.pre-gateway`) and get the entry, as a member's do. A pool login that matches no
member is only kept in that backup. Members routed in the same run are no longer held by the pool; a member whose pool
stayed unrouted is reported with a warning that the pool cannot swap to it.

### Hosts that AIS sync connects

AIS sync copies every identity folder between hosts, logins included (newest wins). The member store is never synced, so
on the other host (say hq1) the identity is not in a member store, and its own copy of the login kept refreshing: the
gateway's copy then failed `refresh_token_reused`, and hq1's newer file synced back over the gateway entry. The receiving
side of every sync merge and of the live inbox now applies these rules (`src/sync/gateway-guard.ts`) to the claude
`.credentials.json` and codex `auth.json` of every plain identity, under the identity's refresh lock.

The gateway entry carries a routing record (key `aisGatewayRouting`, nothing secret in it): the routing host's name, the
time, the first 16 hex digits of the sha256 of each routed refresh token (the folder's and the member store's), the
freshness of the routed login (claude `expiresAt`, codex `last_refresh`) and its account. With it the receiving host tells
its own copy of the routed login from a sign-in made there after the routing (a new refresh token family the gateway never
held, harmless to it):

- a host that holds a member store copy of the identity never replaces its folder file, whatever arrives;
- an arriving gateway entry replaces a real login only when that login is the routed one: a routed refresh token, or not
  fresher than the routed login and not a different account. The replaced file is backed up first to
  `~/.ais/gateway-replaced/<tool>-<identity>-<file>.<timestamp>.bak` (exclusive, 0600; `~/.ais` is not synced, so the
  login does not travel on), and the sync (or inbox) log names the identity;
- an arriving entry never replaces a sign-in made after the routing (fresher than the routed login, or another account):
  the log says it was kept, at each sync. A login that cannot be told apart (an entry without the routing record, written
  by an earlier build of this command, or an undatable login) is kept too and logged; re-run the command on the routing
  host to add the record;
- the routing host keeps its own login whatever entry arrives once it has no member store copy (it was un-routed);
- a gateway entry is replaced by a real login only when that login is provably a separate one (fresher than the routed
  login, or another account): a host that has not seen the routing yet cannot undo it with its old copy, but a fresh
  sign-in, or the login restored on the routing host when un-routing, spreads like any login (newest wins after that).

**Routed identities stop working on the other synced hosts.** After the next sync, the other host's folder holds the gateway entry,
pointing at its configured AIS gateway URL, and that host's gateway has no copy of the login (the member store is per host), so sessions there
fail, without refreshing anything. On hq1 `isGatewayManagedHere` treats an identity whose folder holds the pure gateway
entry as the gateway's, so `ais serve` auth-refresh, `ais auth refresh` and the pi reconcile never refresh or reconcile it
there. To use the identity on hq1 again, sign in again there (`/login`, `codex login`): that is a new login, the next sync
keeps it, hq1 refreshes it as usual (its folder holds a real login, so it is not gateway-managed), and the routing host
keeps its gateway entry (it holds the member store copy). The command's report says this for every routed identity when the
sync config names remotes.
- pi's same-named copy (`anthropic` / `openai-codex`) of a routed login is dropped from an arriving pi `auth.json`, and after
  each merge removed from the live file (unique `.pre-gateway` backup first, under pi's `auth.json.lock`).

Every synced host must run a build with these rules: a remote with an older build still merges by time on its side.

What sync cannot do is stop a session on hq1 that is already running: it keeps the old login in memory and refreshes it at
its next refresh, which kills the gateway's copy. The command cannot see those sessions, so it does not refuse, but its
report (dry run too) warns and names the sync remotes: stop every Claude Code, Codex and pi session of the identities being
routed on those hosts before running it.

### Undoing the routing

Restore on the routing host only, and let sync carry the login; never put a `.pre-gateway` or `gateway-replaced` login
backup back on any host (its refresh token may be rotated away already, and a restored copy beside the live one is a
second holder of one token):

1. on every other synced host, stop the identity's sessions (they hold only the gateway entry);
2. on the routing host, stop the identity's sessions, copy (`cp`, so the file gets a new time and wins the sync) the member store's login file
   (`~/.ais/gateway-members/<tool>/<identity>/`) back into the identity folder (the gateway has kept it current), restore the
   `settings.json` or `config.toml` backup the same way, then move the store folder aside so the gateway reads the identity folder again.
   From then on this host keeps that login whatever gateway entry arrives;
3. let sync run. The restored login replaces the other hosts' gateway entry when it is fresher than the routed login (the
   gateway renewed it since the routing). If it is not (un-routed before the gateway's first renewal), sync keeps the
   entry there: on that host move the identity's gateway entry file aside (`.credentials.json` / `auth.json`; it holds no
   login) and sync again, or sign in again there.

### Portal login status and sign-in for a routed identity

The Identities tab (`src/server/auth.ts`, `probeViaGateway`) probes the member-store login of an identity whose folder holds
the gateway entry, not the folder (which has no expiry): the detail reads "via gateway member store: ...". A routed folder with
no store copy on this host is "unknown" with a detail, never "ok". When the gateway's refresh gets a dead-grant answer
(`invalid_grant`, `refresh_token_*`, `token_revoked`) it writes `login-revoked.json` next to the store copy
(`src/identities/gateway-revoked.ts`: code, time, refresh-token fingerprint, no secret); the tab then shows "refresh token
revoked: re-login required". The marker names the refresh token it was written for, so a new login in the store ends it at once.

A portal sign-in writes the new login over the gateway entry in the folder. When the gateway holds the account (a store copy
exists), `LoginFlowManager` then runs route-all for that one identity (`adoptLoginIntoGateway`): same account, provably fresher
than the store copy, no running session, no other holder. The new login moves to the store, the folder gets the gateway entry
back, the marker is cleared. Whatever route-all refuses is returned as the flow's `note`.

## Session store ingest

Migrations `0014_sessions` and `0015_sessions_one_copy` hold the session index (`ais_session_file`, `ais_session_part`, `ais_session_path`, view `ais_session_tree`). `SessionStore` (`src/gateway/sessions/session-store.ts`) is the only writer. One session is stored once, keyed by tool (`kind`) and session id (`session_ref`); the host path is not part of the key. `ais_session_path` records every `(node, root, rel_path)` that held the session. The `node`, `root` and `rel_path` columns of the file row are the path that stored it first.

The shipper reaches the store through `/sessions/v1/*` on the admin port (`src/gateway/admin-sessions.ts`, wire contract in `docs/API.md`, "Session ingest"). The routes are off unless `AIS_GATEWAY_SESSIONS_INGEST=1`. `AIS_GATEWAY_SESSIONS_TOKEN` is a scoped bearer token that opens these routes and no other admin route (the favourites token works the same way). `AIS_GATEWAY_SESSIONS_FLUSH_GAP_SECONDS` (default 120) is the least time between two flushes of a live file; the shipper reads it from every answer. Deployment: add the token to the gateway Secret and the shipper Secret, set the flag, roll the gateways. The migration is additive to 0014 and safe to run first.

Who may write a session (one copy per session). A path holds a session when its row in `ais_session_path` points at the CURRENT generation. Only such a holder appends, and only it may start a new generation (a rewrite); it gets `rewritten` when its head or anchor no longer matches. Any other path, even one that held an older generation, gets `other_copy` and starts nothing, so two diverged copies never take turns. A path that joins the session must send an `anchor` in its record: the SHA-256 of its own bytes in the range of the last stored part (`anchor` in the cursor answer). It is checked against the stored part that starts at that offset, so a copy that differs after the first 4 KiB cannot append to the stored bytes. Without it the answer is `proof_required` and the path is not recorded. Part objects live under `objects/v1/<kind>/<16 hex of SHA-256 of the session id>/g<generation>/`, and the gateway refuses a record whose keys are elsewhere. Values that Postgres refuses (generation or lines above int4, a modification time outside 1970 to 2099, control characters in a name) end as an `invalid` result for that record only.

Known gap: the gateway does not check that a part object exists before it commits the row (spec 4.2, `hooks.sessionObjectExists`). No object store client with a read key is configured yet (board row 20.306, blocked). The gateway logs a warning at start while the routes are on. The shipper sends the object first, so the index names no missing object while the shipper behaves. Wire the hook when the read key exists.

## Session store restore

The store is readable for restore: a pod fetches a session file before a provider resumes it. Wire contract: `docs/API.md`, "Session restore". Code: `src/gateway/admin-sessions-restore.ts`, with `SessionStore.restoreFile` and `restorePart`.

- Token: `AIS_GATEWAY_SESSIONS_RESTORE_TOKEN` (at least 32 characters, different from the admin and ingest tokens; `startGateway` checks). Optional: unset means the routes answer 404 (admin token) or 401 (anyone else). The token opens only `GET /sessions/v1/restore` and `/restore/part`. The admin middleware in `admin.ts` keeps the ingest token away from them, and the restore token away from every other route. It is separate from the ingest flag: restore works with ingest off.
- Object access: the same read-only `AIS_SESSIONS_S3_*` key and `AIS_SESSIONS_AGE_IDENTITY` as the enrichment, read with `sessionsObjectConfigFromEnv`. No new crypto: the part route uses `S3PartSource` and `decodePartBytes` (age, gunzip, length and SHA-256 against the index row). With a setting missing, a warning names the variable and the routes stay off.
- Never send unverified bytes. The part route holds the whole decrypted part in memory (at most 64 MiB), checks it, then sends it. A failed check is a 502 and counts in `ais_sessions_restore_errors_total{kind}`. Do not stream before the check, and do not add a path that skips `decodePartBytes`.
- Read only. The routes never write, delete or rewrite an object or an index row. Ingest behaviour is unchanged.
- Manifest rule: the current generation only, parts contiguous from 0, `totalBytes` equal to the last `endOffset`. A gap is a 502 `index_inconsistent`, not a guess. The part route accepts any stored generation, so a client that holds an older manifest still reads its parts.
- Deployment: add the token to the gateway Secret and to the Secret of the pods that restore, make sure the `AIS_SESSIONS_*` settings are present on the gateway, roll the gateways. Alert on a rise of `ais_sessions_restore_errors_total{kind="checksum"}` and `{kind="decrypt"}`: they mean damaged data or a wrong key.

## Session ledger: which account served which session

Each ledger row of a model request carries the client's own session id (`session_key`) and the tool family from its user
agent (`client`). Migration `0011_usage_session` adds the two nullable columns with no index (an index build would
block ledger writes; reads are bound by time and by `session_key IS NOT NULL`). Older rows keep null.

- Claude Code sends `x-claude-code-session-id`. The same id is `session_id` in `metadata.user_id` of the body (JSON
  string, or a `..._session_<id>` suffix in older versions), which is read from the last 4 KiB of a buffered body when
  the header is missing. Codex sends `session-id` (also `thread-id`). `session_id` and `x-session-id` also count. A value
  must look like an id (8 to 128 characters of letters, digits, `.`, `_`, `:` and `-`), else the row has no key.
- Proven on live traffic shape: the Claude Code header and `metadata.user_id.session_id` both equal the id of
  `claude --session-id <id>`; the Codex `session-id` equals the id in the rollout file name. The console reads the
  same id for a running agent (see `docs/API.md`, live processes).
- Admin `GET /usage/models/daily` sums apps by default (one row per day, provider, identity and model). `by=app` keeps the keys
  apart: each row adds `app` and `consumer` (the stored app group, else `consumerOf`). Any other `by` is a 400. The console reads
  `by=app` for the usage day cube (`GET /api/usage/series`). An older admin ignores `by`, and the cube then has no app. The rollup
  and raw reads must return equal rows for `by=app` too (`test/gateway/pg-store.test.ts`, which needs a test database).
- Daily tool rollup (2026-12-02, owner decision: the gateway never depends on a host usage tracker; the pod rolls up the raw numbers).
  Migration `0033_usage_tools_daily` adds two plain tables, both keyed by ZONE: `gateway_usage_tools_daily` (key: zone, day, app, provider,
  identity, model, kind, name) and `gateway_usage_tools_state` (zone, `rolled_through`, `tool_data_from`, `complete`, `updated_at`). It is not a
  continuous aggregate because it expands the distinct tool names of each request. `src/gateway/tools-rollup-pg.ts` recomputes whole days from
  `gateway_usage` and replaces their rows in one transaction. Scheduling: `serve.ts` runs `rollupToolsDaily` on the LEADER (`PgLeader`) every
  5 minutes (first run 20 s after start; hooks `toolsRollupMs`, `toolsRollupFirstMs`, `toolsRollupCatchUpMs`). A normal tick reruns today and
  yesterday; every 12th tick (hourly) reruns the last 3 days, so a replayed late row shows within the hour. Each chunk takes
  `pg_try_advisory_xact_lock`, `SET LOCAL statement_timeout` (60 s) and `lock_timeout` (5 s), so a second replica, a leader change or a retry
  skips or repeats the same rows and never doubles one, and a slow read ends the call instead of holding the pool. Catch-up: the first run
  starts at the first ledger day; each call does at most 2 chunks of 7 days and, while behind, the leader calls again after 30 s. That is about
  28 days of history a minute if a chunk takes a few seconds (not measured on live data): 90 days in about 3 minutes, 365 days in about
  13 minutes. A late row older than the trailing window needs `rollupToolsDaily(zone, { from })` (no route yet).
  Day zone: `AIS_USAGE_DAY_ZONE` on the gateway pods (default UTC); it must equal the zone of the usage cube (`usageBucketZone()` in the console), and
  the console adds a note to the series when they differ. A changed zone is built NEXT to the old one: reads serve the configured zone once it is
  `complete`, else the newest complete zone, so history never looks empty. When the new zone is complete the zones that nobody has written for an
  hour are deleted, so a rolling deploy with two zones does not delete in a loop. Failed requests (status not `ok`) count no request, call or
  error (the rule of `usageBySession`) but keep their tokens and cost on `conversation`, as the existing usage rollup does, so day totals equal
  `/usage/models/daily`. Attribution is in `src/gateway/tools-rollup.ts` and reuses `classifyToolCall` from `src/cli/usage/breakdown.ts`. The
  ledger keeps distinct names per request, so per-name call counts are a lower bound and the call total is exact. The cost of the tool rows
  is capped at the ledger cost of their group (shares scale down), so the cost over all rows equals the ledger. Requests of one shape (day,
  status, key, model, call count, names) are split together, so remainder tokens fall on the group. Admin reads: `GET /usage/tools/daily`
  (apps summed unless `by=app`; the newest days are kept when rows pass 200,000, with `truncatedBefore`) and `GET /usage/tools/revision`
  (one row: zone, `rolledThrough`, `toolDataFrom`, `backfilled`, `updatedAt`); see `docs/API.md`. The memory store computes the same rows on
  read (contract test in `test/gateway/store-contract.ts`); the Postgres tests (rollup = raw sums, idempotent re-run, catch-up, late rows, lock
  held by another replica, zone swap, truncation order, failed requests, DST day) are in `test/gateway/pg-store.test.ts` and need
  `AIS_GATEWAY_TEST_DATABASE_URL`. Cluster config owed (not in this repo): set `AIS_USAGE_DAY_ZONE` on the gateway pods to the console's usage zone.

### Usage authority and recovery

The read-only Claude preview joins a project-folder root to a nested subagent path with the transcript classifier.
It checks both the account and the native session. It compares both rules against the same snapshot and excludes inactive and manually assigned rows.
Only diagnostics enable the proposed rule. The importer, rollup and recovery worker keep their current rules until the comparison is verified.

All nodes use the same gateway. Only the gateway owns account logins and published usage.
A legacy source name describes the origin of an import. It never directs a reader to a node.

1. Import records once. Retain the original bytes, versions, archive paths, account, native session and event references, dates and zone when supplied.
2. Deduplicate within the provider and account. Use native event evidence. Keep every source copy and exclude superseded versions from current totals.
3. Treat snapshots as evidence. Never add a snapshot to overlapping events. Preserve uncovered balances even if no session or project is known.
4. Repair from stored gateway archives only. Never rescan a node, replace originals, invent identifiers or transfer labels between accounts.
5. Use active `gateway_usage` events for reporting. Keep original timestamps. Derive calendar days in the served zone.
6. Compare requests, all four token counters, missing prices and known cost by day, provider and account. Include blank projects.
7. Verify the recovery cursor and monthly reconciliation in `/api/usage/projects/diagnostics`. Rollup completion alone proves neither coverage nor attribution.

Live project evidence requires active usage with no historical key and excludes the historical importer.
This rule applies to the known project list and account-scoped session recovery. Stored archive evidence remains separate.
Recovery version 8 checks completed days again in bounded passes. It leaves the import version unchanged to avoid a full archive reimport.

Migration `0082` adds model and app to the daily projection. Its deferred trigger saves each replaced or removed row in `gateway_usage_projects_history`.
An unchanged rebuild creates no extra version. The history table never contributes to report totals.
For balanced groups, `increasesUsd` and `decreasesUsd` measure gross changes in unattributed cost separately.
`singleProjectLoss` counts groups with a known account, one changed named project and exact cost balance.
The blank project must gain requests, priced requests, tokens and cost. No token counter or unpriced count can decrease.
These aggregate differences guide investigation. They do not identify requests or authorise changes to project assignments.

Read `/api/usage/projects/retained-sessions` separately from diagnostics. An error indicates unavailable evidence.
The preview reads balances, dated requests and session history in one read-only repeatable snapshot.
Each query has 15 seconds. The console allows 50 seconds for the preview.
The preview skips the final query if no balanced requests have usable session keys. A failed query returns no partial totals.
The preview checks single-project losses against active live requests. It excludes groups with an earlier blank row from session matching.
Each group must match requests, unpriced counts, four token counters and cost exactly. Unmatched amounts remain visible as `unmatched_balance`.
Each unmatched row gives the first failed check in `mismatch`. The preview excludes `prior_blank`, `historical_import` and `mixed_sources` groups.
Each blank app and model combination must balance separately. One failed check rejects the whole group.
The preview applies the daily rollup rules to stored project labels on both requests and session evidence.
The preview reports `extra_live_requests` or `fewer_live_requests` relative to the daily blank count.
The excess raw blank movement of an extra group can equal the named daily growth over stored labels on the same day, provider, account, client, app and model.
All seven counters must balance exactly on active billable rows: requests, unpriced, four tokens and cost. Then `extra_live_requests_offset` replaces `extra_live_requests`.
Any other result stays `extra_live_requests`. Neither value makes a group eligible, names a project or states a cause.
Opposing differences across apps or models give `mixed_request_counts`. Equal counts with different unpriced counts give `unpriced_counts`.
Other failures include `no_live_candidates`, `token_counts` and `cost`.
For cost differences, the preview sums the original active, billable blank requests directly with PostgreSQL `float8`.
It compares each day, provider, account, client, app and model separately, without rounding or tolerance.
If every disputed sum equals the daily value, the preview reports `cost_float_replay`. Otherwise it reports `cost`.
PostgreSQL can change the addition order. Both results stay unmatched and neither identifies a project.
Only `cost` and `cost_float_replay` rows include `costDifference`. Older gateways omit this field.
For each day, provider, account, client, app and model, the preview subtracts the daily cost from the sum of raw request costs.
`disputedKeys` counts combinations with a nonzero difference. The three USD amounts are decimal strings that preserve PostgreSQL numeric precision.
`signedUsd` sums the differences. `absoluteUsd` sums their magnitudes so opposite differences cannot cancel. `maxAbsoluteUsd` gives the largest magnitude.
These differences do not change reported spend or eligibility.
Sum all rows for each provider and reason. Counts and costs describe the retained movement, including when live counters differ.
For `same_session`, a successful labelled model request must agree with the prior project, provider, account, app, client and session.
The check considers all active live dates. It separates `conflict`, `no_session` and `unconfirmed`. It never assigns projects.
Overview, Models, Projects and Repos use the same projection. Keep source paths on the archive records. A daily aggregate can represent many files.

**Project label and the daily project rollup (3 Dec 2026, owner decision: the Usage tabs Projects, Repos and Orgs read the gateway database).**
The gateway runs in pods and saves raw numbers; the pod rolls them up; nothing depends on the host collector or `ais-usage-snapshot.service`
(which stays for host CLI use).
- *Signal.* The request header `X-AIS-Project: <org>/<repo>`. The wrappers build it at launch from the `origin` remote of the working folder
  (plain file reads, `src/shared/git-remote.ts`, `src/shared/project-label.ts`). Allowed: 2 to 3 segments of `[A-Za-z0-9._-]` (3 so a GitLab
  subgroup `group/sub/repo` works), each at most 100 characters, none starting with a dot, and the label is stored in LOWER CASE, so one repository
  gives one row. No host, no path, no home folder. The launch never turns a path into a label (`labelFromRemoteUrl`): a `file:` url, a url with a
  backslash, a single-letter host (a Windows drive), and an scp-like remote whose path starts with `/` or `~` (`user@host:/home/user/x.git`) give no
  label; `ssh://` and scp-like remotes give a label only for exactly `org/repo`; only `https://`, `http://` and `git://` allow the subgroup.
  A parent (an agent pod) may set `AIS_PROJECT_LABEL=<org>/<repo>` instead (same check): it is the POD OVERRIDE and nothing else sets it.
  The header goes ONLY on gateway traffic, never to a provider. On EVERY Claude launch the wrapper first removes its own `X-AIS-Project` line from
  the inherited `ANTHROPIC_CUSTOM_HEADERS` (a parent's label never leaks to a provider or another repository) and adds it again only for a launch
  routed through the gateway (`isGatewayRoutedDir`) that has a label; the user's other lines stay, and the variable is unset when nothing is left.
  Every OTHER tool removes the same line too (the pi bundle holds an Anthropic SDK client that sends each line as a request header), and every launch
  that does not set its own Codex override unsets an inherited `AIS_PROJECT_HEADER_VALUE`. The header name is matched before the first colon, trimmed
  and lower-cased. Only Codex reads `AIS_PROJECT_HEADER_VALUE`, and only through its gateway provider override, so it cannot reach a provider.
  Codex gets `-c model_providers.ais-gateway.env_http_headers={"X-AIS-Project"="AIS_PROJECT_HEADER_VALUE"}` plus that variable (its own name, so a
  wrapper started inside Codex still reports its own repository), only when the folder's `config.toml` already has the `ais-gateway` provider table
  and no `env_http_headers` of its own, inline or as a sub-table (the user's headers are never replaced). A dotted key with a quoted segment does
  not work in Codex 0.169, the inline table does; a Codex folder on the built-in provider with `chatgpt_base_url` has no hook. ONLY Claude,
  Codex, zai and opencode send the label today (zai and opencode from 12 Dec 2026, see "Astra loop 6"); grok, kimi, pi and agy send nothing yet. Both captures were proved with a loopback server (Claude Code
  2.1.326, Codex 0.169.0). Claude's own `settings.json` `env` would override the wrapper value (the row then has no project).
- *Gateway.* `app.ts` reads the header with `validProjectLabel` (a value of another shape is dropped, never stored, never logged) into
  `gateway_usage.project` (nullable, migration 0036, no index) and strips the header from the upstream request (`upstreamHeaders`).
- *Rollup.* `src/gateway/projects-rollup-pg.ts`, the same pattern as the tool rollup and the same 5 minute leader tick (`serve.ts`): own
  advisory lock key (`PROJECTS_ROLLUP_LOCK_KEY`), zone-keyed rows and state (`gateway_usage_projects_daily`, `gateway_usage_projects_state`),
  whole days replaced in one transaction, `statement_timeout` and `lock_timeout` per chunk, a pass that loses the lock reports `skipped` and the
  tick runs again, a zone served only when complete, a chunk that hits the statement timeout is halved and retried (a first backfill cannot stall),
  and all verified projects retain their labels regardless of activity rank. The first
  project day comes from the rollup rows just written, not from a second scan of the ledger. Count active successful requests and any active row with tokens or cost. `est_cost_usd` is the sum of known costs and
  `unpriced_requests` counts requests with tokens and no price: a missing price is never a zero cost.
  Each chunk checks the PostgreSQL cursor row version before it commits. If a rewind changed that version, the chunk rolls back and the next pass reads the new cursor.
  The ledger scan holds no lock on the cursor row. Zone completion also checks the row version so a concurrent rewind stays incomplete.
- *Session fallback.* When a served request carries no `X-AIS-Project` (for example T3 Code threads in cluster pods that call the gateway directly)
  and has a `session_key`, the rollup looks up missing project labels by provider, account and session reference in `ais_session_file` on the newest generation that holds `project` or `cwd` (normalised with the `projectFromCwd`
  layout rule to lower-case `org/repo` matching `validProjectLabel`). Requests with `X-AIS-Project` always keep it, unmatched requests stay under
  `''` ("(no project reported)"), and totals never double-count. Migration `0037_usage_projects_session_backfill.sql` rewinds
  `gateway_usage_projects_state` while keeping existing rows readable until replaced.
- *Session drilldown evidence.* Exact session evidence matches provider, account and session reference.
  The archive lookup reads missing session keys once per range. It checks files, copy paths and transcripts separately against those keys.
  Session import version 5, recovery version 6 and the daily report share `verifiedSessionFolder` for Claude.
  Check the primary file account before its copies. Each alternate path must independently match the account and native session, including the subagent suffix.
  Check the stored identity, pool, root and relative path for conflicting account names.
  Decode the project folder only. Never infer a working directory from an archive storage root.
  Conflicting archive labels block weaker ledger and activity guesses. Duplicate copies contribute one session match.
  Nearby ledger labels and live app evidence use the event's UTC day, the preceding seven days and the following day.
  Report filters and rollup chunk boundaries do not change this window.
  Live rows with a blank project can contradict the app link. A link needs one app and a matching explicit project.
  Claude folder copies must match account and native session. A keyless Claude hour requires one project for the account.
  The app-day fallback requires a single project on the same account and applies only to rows without a session.
  Migration `0080` rewinds the project rollup. It preserves the ledger and keeps existing daily rows readable during the rebuild.
- *Transcript archive rule (5 Dec 2026, owner decision: restore from stored data, no new files, no shipper).* Cause of the lost attribution: the project of a
  request without the header came only from `ais_session_file.cwd/project`, which the enrichment loop (`sessions/enrich.ts`) fills OLDEST file first, 128 MiB
  per pass, claude and codex only. Against an archive of 25,000 files the loop stopped near 28 Nov 2026, so newer sessions had no cwd (inferred from the code and
  the live data; the gateway metrics `ais_sessions_unindexed_files` and `ais_sessions_enrich_lag_seconds` prove it). The rollup now also reads
  `ais_transcript_file`, which needs no enrichment (`transcript-project.ts`, one rule, in this order): (1) the header; (2) the session record;
  (3) the archive file of the same session (tool = provider, session id = `session_key`, newest generation): Claude's `project_key` is the encoded cwd,
  read ONLY against labels already reported (header labels, session records, rollup rows) and only as a full-segment match: the encoding is lossy (`-` stands for `/`, `.` and `-`), so a key whose repository was never reported, a longer name that only starts like a known one, or a key that fits two known labels gets NO label, never a guess; (4) a request with NO session id (all rows before 22 Nov): the archive files of the
  same tool and account whose event window covers the same UTC hour, used only when exactly one project is left (two or more stay unattributed);
  (5) the empty project. The rule only picks a label, so request, token and cost totals equal the ledger. Migration `0042` rewinds EVERY state row (complete or not) so every day is rolled up again.
  Rolling-deploy caveat: a gateway replica still on the old code that holds the leader lock can re-roll rewound days with the old rule and move the position forward. After every replica runs the new code, run the same `UPDATE gateway_usage_projects_state` as in `0042` once more (there is no admin route for a manual re-roll).
  Not covered: Codex (its archive `project_key` is `_`; its cwd is in the rollout's first line and reaches `ais_session_file` only through the enrichment loop,
  so `AIS_SESSIONS_ENRICH=1` and its S3 settings in `.cluster` are needed), and grok, kimi, pi, opencode, zai and agy (no archive project; only the header).
- *Astra loop 5 attribution (10 Dec 2026).* (1) A Codex `session_meta` git remote (`git.repository_url`, `git.url`, `repository_url`) names the project when the cwd does not; a Claude session path may start at the encoded project folder; a session with no project of its own can use verified alternate paths in `ais_session_path`. A parent can contradict a label but cannot supply one. Session state rows carry `attribution_version` (`HISTORICAL_SESSION_ATTRIBUTION_VERSION`): a finished, project-less session below it is read again. Session and transcript inserts use `repairBlankProject`: an existing row changes ONLY when its project is blank and the new one is not, never tokens, cost or a non-blank project. (2) `splitBedrockHistoryByProject`: a priced, project-less `hh:bedrock:` day is split by token share over the projects of exactly one unpriced Codex `tr:` identity of that day (same identity, or a Bedrock alias with the same `-dev` suffix, within 5% of the day's input plus output tokens). Largest-remainder rounding keeps every sum exact; keys are `<hh key>:p:<project>`. (3) `.git` suffixes are stripped from labels; `.gitignore`, `node_modules.*` and documentation paths are rejected; a URL is never read as a `/repositories/` path. (4) Diagnostics return `historicalSessionStateStats`. Migration `0069` adds the column and rewinds the roll-up.
- *Astra loop 6, part 1 (12 Dec 2026).* (1) Fix D: a folder `.worktrees/<org>/<task>/<repo>` is the task layout ONLY directly under `repositories` (`projectFromCwd`, `CANONICAL_REPO_PATH_RE`, the `session_projects` SQL). Any other `.worktrees` folder is a repo-local worktree: the folder before it names the repository, and it resolves to `<org>/<repo>` only when exactly ONE known owner has that repository (`ProjectContext.repoOwners`). Known labels come from EXPLICIT sources only (`src/gateway/project-knowledge-pg.ts`): live `X-AIS-Project` labels of the last 90 days (cached 30 minutes), app default projects, canonical repository folders, and session or transcript labels under an owner those name. The rolled-up table `gateway_usage_projects_daily` is never read back: that loop re-learned every wrong label (`org/apps`, `org/packages`, image names). `validProjectLabel(value, knowledge)` and `isPlausibleOrg` reject digit-only owners, registry prefixes, dot-prefixed tool folders (`.next`, `.codex`), file names (`bun.lock`, `*.yaml`) and generic folders (`apps`, `packages`) under an unknown owner; an explicit label always passes (`acme-org/.cluster` stays). Migration `0070` blanks the project (only the project column) of the `tr:` rows, transcript detections, session records and ingest state rows whose label fails that test, sends the affected files back through the ingest (`repairBlankProject` only fills a blank), and rewinds the roll-up. `TRANSCRIPT_METADATA_VERSION` is 4 and `HISTORICAL_SESSION_ATTRIBUTION_VERSION` is 3. The attributed share may dip until the files are read again: the bogus labels are cleared honestly first. (2) Fix B: a Codex `token_count` takes the last `turn_context` model (or the first one of the file for an earlier turn) so no `tr:` row is blank and unpriced. A cost-only `hh:` residual becomes an exact 0 (`costCovered`) only when PRICED `tr:` rows (`est_cost_usd > 0`) hold ALL its tokens; unpriced rows never cover a cost. `HISTORICAL_HISTORY_RECONCILE_VERSION` is 10. Diagnostics return `unpricedByProviderModel`. (3) Fix C: `CwdPrefixIndex` (`src/shared/project-context.ts`) answers for a working folder at or below a folder where an explicit session ran, when EVERY explicit session in or below it agrees on one label; it never answers for an ambiguous folder, a home folder or fewer than three segments. It is the last evidence after the layout and the known-label match (`labelFromCwd`), used by the extractors, the tracker, the project-key decoder and the roll-up archive step (session record folders). (4) Fix E: `zai` writes the header into `providers.<id>.extra_headers` of the identity's `crush.json` and `opencode` into `provider.<id>.options.headers` of `OPENCODE_CONFIG_CONTENT`, on gateway providers only (loopback proxy or `AIS_GATEWAY_REMOTE_URL` / `AIS_GATEWAY_PROXY_URL` origin), after removing a stale label; `AIS_PROJECT_LABEL` overrides. Several launches of one identity share `crush.json`, so the newest launch sets the label.
- *Astra loop 6, part 2: historical project recovery (12 Dec 2026).* `src/gateway/project-recovery-pg.ts` labels BLANK historical `tr:` rows from evidence that is already stored (decisions in `project-recovery.ts`, pure and tested without a database). Account and tool isolation: the unit is one session of one UTC day, named by the row's OWN key. The key must be `tr:<provider>:<identity>:<session>:...` with the row's own provider and identity (`claude`, `codex`, `kimi`, `gemini`, `subq`; Pi and every other shape are skipped and shown as `unsupported_key`), and a row with no `session_key` gets it from that key only when the archive holds the session for the same provider and identity (a keyless row without that proof is `no_session_key`). Evidence is loaded for that provider and identity only: session records (identity derived from their place, as the column is NULL in production), their paths, the transcript archive (`tool`, `identity`, `session_id`) and LIVE ledger rows near the day. The recovered and the historical ledger are never evidence. A label is applied only when ALL of the session's own evidence names ONE repository (two labels: `ambiguous_evidence`). The parent session (`parent_ref`, same identity) can only contradict: a parent that names another repository makes the session ambiguous, and a parent alone gives nothing (`parent_uncorroborated`). A folder resolves through the repository layout or an exact `<org>/<repo>` pair of a known label; the learned-folder lookup and the former "one owner has a repository of this name" tier are removed, so a folder name alone never gives a label. Writes: only the `project` of blank, billable, `app = 'historical-ingest'` rows (and a missing `session_key` that the row's own key proves). Every written row is in `gateway_usage_project_recovery_rows` (key, label, version, whether it filled the session key). Later passes re-evaluate only rows whose project still equals that label: new evidence moves them, ambiguity gives them back, and a manual edit releases ownership while retaining the provenance. `rollbackRecoveredProjects` gives back only those rows, in bounded batches. Bounds: a pass reads at most `PROJECT_RECOVERY_MAX_SESSIONS` session-days, a dense day continues from a keyset (`resume_*` in `gateway_usage_project_recovery_state`), there is a transaction time budget, and a statement timeout rolls the pass back, halves `work_budget` and retries (default 3 attempts, down to one session; a session that still times out is marked `timed_out` and skipped for an hour). All reads use ts bounds (chunk exclusion) and all writes are batch statements. A day in a compressed TimescaleDB chunk (`timescaledb_information.chunks`) is counted (`compressed_chunk`) and never changed, because an update would decompress it; the repository sets no compression policy, so a deployment that adds one gets those days recovered only after they are decompressed (the sweep then finds them). After the cursor catches up the pass reads the last 2 days again and sweeps old days in windows (every 5 minutes) for late evidence. A change rewinds the roll-up from the earliest changed row. Statistics (`gateway_usage_project_recovery_stats`) are recomputed from the ledger for a whole day each time (never accumulated): every blank or recovered `tr:`/`hh:` row of the day is in exactly one category, with `rows`, `unpriced_rows`, `tokens` and priced cost, and `nonbillable` and `host_history_only` (`hh:` rows have no session and no project, so they stay unassigned) are rows of their own. Diagnostics return `projectRecovery` with `byMonthProviderCategory` (sessionDays, rows, unpricedRows, nonbillableRows, tokens, estCostUsd), `compression` and `reconciliation` (statistics against a live recount, by month). Migration `0074`. Limits: no live data was changed or checked in this change; the TimescaleDB test runs only where the extension and compression exist (CI image), and the compression branch was proven against a fake catalogue locally. Tests: `test/gateway/project-recovery.test.ts`, `test/gateway/project-recovery-pg.test.ts` (PostgreSQL).
- *Historical ingest repair (task 23.548).* Bedrock project attribution requires an exact identity or an unambiguous registry alias.
  The Codex registry can supply historical aliases from retired accounts whose names and aliases are absent from the Bedrock registry.
  A conflicting Codex owner blocks the Bedrock alias group.
  Evidence for an identity and day can match one host-history identity. The 5% token tolerance still applies.
  Reconcile version 14 records changes to the host projection in one transaction. See "Historical ledger revisions".
  Both archive importers count raw UTF-8 bytes per JSONL record. Migration `0072` records oversized lines as `partial` with their count and attempted limit.
  A partial read adds no ledger rows because a skipped record can change later event keys and context.
  Rows that finished before `0072` hold `line_limit_bytes=0`. Each such row (not `post_cutoff`) whose file is larger than the limit gets one bounded recheck in both importers. The recheck stores the limit, so it never repeats. Earlier rows stay and re-inserts use the same keys.
  Migration `0073` stores the registry fingerprint with each host-history reconcile. The fingerprint includes the presence of each registry, even if it supplies no aliases.
  A registry that has never been present is optional. A failed read or the disappearance of a previously present registry stops reconciliation and preserves the published history.
  A valid empty registry is authoritative. Changes to registry presence or eligible aliases trigger a reconcile.
  Archive imports request reconciliation by invalidating the history version and keep the last published fingerprint.
  Older fingerprints record effective aliases only. With either registry absent, reconciliation requires the same effective aliases and keeps the old fingerprint.
  The next reconcile records both registries when both are readable.
  Reconciliation checks each source generation, watermark and registry fingerprint under the historical ingest lock.
  The importer retries after the file changes or `AIS_HISTORICAL_INGEST_MAX_LINE_BYTES` increases above the attempted limit. The default is 16 MiB.
  Diagnostics report `skippedRecords` for affected archive state groups. Existing state rows have no skip count from earlier imports.
- *Historical spend follow-up (task 23.552).* Recovery version 5 recognises Claude's archived `parent/agent` session references.
  The ledger key must still match its provider, account and any stored session reference. A missing reference still requires archive proof.
  Claude recovery checks the stored identity, relative path, root and pool independently. An explicit `.claude/projects` root names the default account.
  A conflict invalidates the primary record, including its project and working folder. An alternate path must independently prove the same account.
  When evidence changes or disappears, the pass re-evaluates its own labels and restores the previous values it no longer supports.
  A failed evidence read rolls back the pass. Recovery stores the exact prior key for new writes, including a known NULL.
  Migration `0076_project_recovery_ownership` tracks prior-key certainty and retains earlier provenance.
  Migration `0077_project_recovery_ownership` applies the same schema for compatibility with earlier builds.
  Recovery preserves an unknown original key and reports `previous_key_unknown`. It can still retract a project it owns.
  Recovery records the exact project and key it leaves after retraction. It retries only when both still match.
  An independent project edit or key clear records a durable manual override. Replay, sweeps and rollback respect it.
  Migration 0078 requires a transaction-local protocol marker on recovery writes. Old workers fail before they can alter recovery state or provenance.
  Historical ingest and independent ledger edits still use their usual write paths.
  It rejects conflicts between the recorded project and working folder, and disables learned folders for raw and encoded archive paths.
  An unpriced Codex project change, rollback or newly observed manual override rewinds the project rollup and invalidates host-history reconciliation in one transaction.
  Invalidation resets the reconciliation version and retains the Bedrock registry fingerprint.
  Migration 0079 rewinds the rollup once for existing Codex overrides from recovery v4 or earlier and invalidates reconciliation.
  Reconciliation reads both transcript evidence sets under the historical ingest lock and keeps a separate blank share for a matched Bedrock day.
  The identity and token tolerance checks still apply to the whole day. The split preserves cost and all token totals.
- *Backfill.* Old rows without `X-AIS-Project` and without a matching `ais_session_file` row stay under the empty project, shown as "(no project reported)". `project_data_from` is
  the first day with a reported or session-attributed project, and the tabs say "Project data starts on <day>".
- *Read.* Admin `GET /usage/projects/daily` (see `docs/API.md`); the console `GET /api/usage/projects` serves `source: "gateway-ledger"` when a gateway
  admin is configured, else the host file (`source: "file"`). A cluster console without an admin answers 503, never the frozen file. The console requests all days. One session drilldown covers up to 367 days. The admin read has a 20 s statement limit. A 503 means "not run yet" only when its body carries `code: "rollup_not_run"`; any other 503 is an error row. A host install that holds gateway admin credentials reads the ledger for these tabs too (as Breakdown does); only a host with none keeps the file.
- *Agent pods.* They send the label when they start the agent through these wrappers on a checkout with an `origin` remote. The pod image and
  entrypoint are in another repository; `AIS_PROJECT_LABEL` is the optional explicit hook there (the pod override; Codex's own variable is `AIS_PROJECT_HEADER_VALUE`). Tests: `test/gateway/project-ledger.test.ts`,
  the Postgres block "daily project rollup" in `test/gateway/pg-store.test.ts` (needs `AIS_GATEWAY_TEST_DATABASE_URL`), `test/shared/project-label.test.ts`.
- Admin `GET /usage/concurrency` (`range` `24h|7d|30d` default `24h`, `granularity` `15m|1h|6h|1d`, optional `provider`):
  returns `{ asOf, range, granularity, since, until, bucketMs, rangePeak, rangePeakAt, averagePeak, totalSessions, truncated, coveredFrom, buckets }`.
  Reconstructs each model-route request's active interval as `[ts - clamped_latency_ms, min(now, ts + 10 min)]` (latency capped at 15 min,
  lookback widened by 25 min before `since`), merges overlapping intervals per `(provider, session_key)` via gap-and-island SQL
  (`PgGatewayStore`) or `mergeSessionRequestIntervals` (`MemoryGatewayStore`), orders newest first (`last_ts DESC`) so row-cap truncation
  preserves recent buckets and surfaces `coveredFrom`, and caches responses per `(range, granularity, provider)` for 20s in-memory.
  Uses `SET LOCAL statement_timeout = 10000` inside `sql.begin(...)` (transaction-pooler safe). Historical counts include model requests without a `session_key` (grouped by `(provider, app, identity, client)` to match `summariseGatewayAgents`), merge persisted 30 s live-parity snapshots from `gateway_agent_concurrency_samples` (`POST /usage/concurrency/sample`), and optionally apply a VictoriaMetrics/Prometheus running-pod floor via `AIS_METRICS_QUERY_URL`.
- Admin `GET /usage/sessions` (same window rules as `/usage/models`; filters `provider`, `app`, and `session` up to 500
  ids): `{ since, sessions: [{ sessionKey, provider, app, client, activeIdentity, identities: [{ identity, turns,
  inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, firstTs, lastTs }], turns, firstTs, lastTs }] }`.
  Only served requests (`status = ok`) with a key and a real identity count. `activeIdentity` is the account of the latest
  request. `identities` is newest first. A pool that swaps member in the middle of a session shows both accounts.

### Cost per session and per task (`ais gateway usage sessions`, board row 23.409)

The same route also answers the cost view. No new route, table or query path exists: the CLI reads `/usage/sessions`.

- Each `identities` entry and each session also carry `estCostUsd`, `unpricedRequests`, `failedRequests`, `toolCalls`,
  `toolErrors` and `models` (sorted, distinct). A session also carries the token sums. `estCostUsd` is an ESTIMATE from
  the ledger's `est_cost_usd`. A served row stored without a cost is priced at read time from tokens and model, as in
  `/usage/models`. A row with tokens and no price counts in `unpricedRequests` and makes the figure a floor. It is never
  a provider bill, and it never joins a real-spend column.
- `failedRequests` counts rows with a real identity and a session key whose status is not `ok` (rejected, upstream
  error, client abort), in the same account group. They add no tokens and no cost and are not in `turns`. A group with
  no served request is not listed in `sessions` and not in `totals`, because it has nothing to cost. The answer lists it apart in
  `failedOnly` (`sessionKey`, `provider`, `app`, `identity`, `failedRequests`, `firstTs`, `lastTs` of its failed requests), so the
  console can tell that those failed requests belong to a client session and not to a client with no id. `tool_calls` and `tool_errors` (migration 0023) are
  summed. Older rows hold null and add 0. Tool names are never returned.
- Optional filter `prefix=<text>` (at most 128 characters, no control character) keeps the sessions whose key starts
  with the text. It is a plain prefix test (`starts_with`), never a pattern, so `%` and `_` match only themselves.
  The answer echoes `prefix`. The CLI refuses an answer without the echo or without `estCostUsd` (an older gateway), because
  it would print a wrong task total or zero costs. The Postgres store reads the window with ONE grouped scan (by session, provider,
  app, identity and model, with `FILTER` aggregates for served, failed and unpriced rows) and folds the model level in code.
  It holds no transaction. A served row with no stored cost counts as unpriced only when it carries tokens, as in the memory store.
- Each `session` id and the `prefix` are at most 128 characters with no control character (`\u0000` to `\u001f` and `\u007f`);
  the admin answers 400 otherwise, and the CLI checks `--session`, `--prefix`, `--days` and `--limit` before it connects.
- Row cap: the route lists at most 1000 sessions (newest first). It always sends `truncated` and `totals` (`byProvider` and
  `all`, computed on the server over every session of the window). When `truncated` is true, the CLI shows a note and uses
  these totals, never the sum of the cut list. An older gateway sends neither field and the CLI uses the rows. The console
  reader (`loadGatewaySessions`, `src/gateway/usage-view.ts`) can filter by session id (at most 500 ids). No console code
  uses that filter now: the process attribution that did was removed on 5 Dec 2026.
- `client` of a session row is the largest client name over its served rows, in both stores, so it does not depend on row order.
- The CLI shows times as Bangkok time (ICT, UTC+07:00) first, with the UK time alongside (Europe/London, GMT or BST by date).
- `session_key` is the client's own session id (see above). The ledger holds no task id and no T3 thread id, and the
  keys are UUIDs, so a prefix has no meaning of its own. A "task" is therefore a set of sessions that the caller chooses:
  `--session=<id,id>` (ids from the agent's transcript or `ais sessions`) or `--prefix=<text>` for ids that share a
  prefix. The CLI adds one task total over the chosen set. Linking a T3 thread to its session ids needs a ledger or
  header change and is not done.
- CLI: `ais gateway usage sessions [--days=7] [--app=] [--provider=] [--session=<id,id>] [--prefix=<text>] [--limit=50]
  [--json]`. One row per provider, account and session (a session that swapped account has one row for each account),
  newest first inside a provider. Totals per provider come after the table. A task total is added when `--session` or
  `--prefix` is set, and an all-providers total when more than one provider shows. The admin takes 500 ids per call, so
  a longer `--session` list goes in several calls. An admin or network failure is an error, never an empty table.
  `--json` adds `estimate: true` and `costUnit: "USD"`. Code: `src/cli/gateway/session-cost.ts`,
  `src/cli/gateway/apps.ts` (`runSessionCostCommand`). Tests: `test/cli/gateway-usage-sessions.test.ts`,
  `test/gateway/session-ledger.test.ts`, `test/gateway/store-contract.ts`.

## Ledger metadata: TTFB, stop reason and tool calls

Each ledger row can also carry the metadata below (board row 23.407, from the TruLens spike). It is metadata only: the
gateway never stores or logs a prompt, an answer, a tool input or a tool result. Migration `0023_usage_tool_metadata`
adds five nullable columns to `gateway_usage` with no index (the same reason as `0011`). Older rows keep null.

| Column (`UsageRow` field) | Meaning |
|---|---|
| `ttfb_ms` (`ttfbMs`) | Milliseconds from the request's arrival to the first non-empty upstream body byte, as one number with `latency_ms`. Set in the response pump with one `undefined` check per chunk. Null when no body byte arrived (rejections, upstream failures). |
| `stop_reason` (`stopReason`) | Anthropic `stop_reason` (body, or `message_delta.delta`). Chat Completions `finish_reason`. Responses and Codex: the terminal `status` (`completed`, `incomplete`, `failed`, `cancelled`), or the `incomplete_details.reason` when `incomplete`. At most 64 characters, control characters removed. |
| `tool_calls` (`toolCalls`) | Tool calls in the answer. 0 when the answer was read whole and held none; null when no answer was read, or when it was an error body (HTTP 400 and above), too large or not parseable. Anthropic `tool_use`, `server_tool_use`, `mcp_tool_use` blocks. Responses items whose type ends in `_call` (`function_call`, `custom_tool_call`, `web_search_call`, ...), counted once by item id, call id or output index across `output_item.added`, `.done` and the final `output`. Chat Completions `tool_calls`, once per choice and call index. |
| `tool_names` (`toolNames`) | JSON array (stored as text, read with `tool_names::jsonb`) of the distinct tool names: at most 32 names, each at most 64 characters. `tool_calls` stays exact when the list is full. |
| `tool_errors` (`toolErrors`) | `tool_result` blocks with `is_error: true` in the LAST message of the request. Anthropic-style apps only (`claude`, Kimi and Z.AI in Anthropic style); null elsewhere because OpenAI bodies carry no such flag. Only the last message counts, because older messages repeat on every turn. Only `status = ok` rows on a `…/messages` path carry it (not `count_tokens`), because a client resends the same body after a refusal or a failure. |

- Response fields come from `UsageTap.meta()` (`src/gateway/usage.ts`). The tap reads the same events it already parses
  for usage, so the streaming path stays pass-through and adds no per-chunk work beyond the existing tap. The request
  scan is `countToolErrors()` in `src/gateway/request-meta.ts`. It walks the bytes to the last element of `messages`
  (no objects built, like `scanModel`) and parses only that element, and only when it contains `is_error`. A long
  session costs a byte walk, never a parse of its whole history. Bodies over 16 MiB are not read.
- Metrics (`metrics.ts`), labelled by `provider` and `model` only, never by app, identity, session or tool name:
  `ais_gateway_ttfb_seconds` (histogram), `ais_gateway_tool_calls_total` and `ais_gateway_tool_errors_total`. The model
  label holds at most 64 distinct names per process; later names count as `other`. An unknown model is `-`. Only
  `status = ok` requests feed these metrics (the ledger row keeps the values of every request), so error bodies and
  client retries do not skew them or use up model labels.
- Do not add a content field here, and do not add a per-session or per-tool-name metric label (cardinality and privacy).

## Gemini request ledger view (`gemini_request_ledger_v`, migration 0039)

A read-only view for analysis of the Gemini pool traffic. It is plain SQL over `gateway_usage` (no copy of data) and uses
`CREATE OR REPLACE VIEW`, so a second run is safe. It has `security_barrier = true`, so a predicate that a caller pushes down
cannot run before the row filter and leak other rows.

- Rows: `provider = 'gemini'`, `app = 'agents-gemini'` or `app LIKE 't3-gemini-%'`, and `ts >= now() - interval '30 days'`.
  Other providers, other Gemini apps and older rows are not visible.
- Columns, in this order: `ts`, `app`, `account` (the `identity` column), `model`, `session_hash`, `client`, `status`,
  `http_status`, `input_tokens`, `cache_read_tokens`, `cache_write_tokens`, `output_tokens`, `latency_ms`, `streamed`,
  `tool_calls`, `tool_names`, `stop_reason`.
- Privacy rule: the session key is exposed only as `md5(session_key)` (`session_hash`; NULL stays NULL). The view has no
  `session_key`, `project`, `est_cost_usd`, `route_kind`, credential or content column. Do not add one.
- Access: this migration grants no privilege and creates no role. The cluster broker grants `SELECT` to a dedicated role.
- Tests: `test/gateway/gemini-ledger-view.test.ts` (SQL text always; a database section runs when
  `AIS_GATEWAY_TEST_DATABASE_URL` is set).

## Scoped count views (migration 0043)

The cluster broker grants `SELECT` on two read-only views for its `db-read` scopes.
Both views use `security_barrier = true`. The migration grants no privileges and creates no roles.

- `ais_db_connections` reads `ais_gateway/public.pg_connection_counts_v` to count sessions in the current database.
  Its columns are `application_name` (text), `state` (text), `details_visible` (boolean), and `connections` (bigint).
  An empty application name shows as `(empty)`. PostgreSQL shows application names to all readers.
  The querying role can see its own session state. The cluster controls `pg_read_all_stats` for other roles' session details.
  If PostgreSQL hides the state and backend type, the view reports `(hidden)` with `details_visible = false`.
  That group can include workers connected to the database because PostgreSQL hides their backend type too.
  The view excludes query text, usernames, client addresses, process IDs, and wait events.
- `ais_ledger_counts` reads `ais_gateway/public.gateway_usage_counts_v` for request, token, and estimated cost totals.
  Its columns are `day_ict` (date), `provider`, `status`, `route_kind` (text), `zero_tokens`, `has_session` (boolean),
  `requests`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` (bigint), and
  `est_cost_usd` (double precision), in that order.
  The first six columns define each group. The view groups rows by Bangkok date.
  The view uses a rolling 35-day window, measured from the current transaction time.
  A missing route kind stays NULL. A missing cost contributes zero.
  The view excludes request IDs, session keys, identities, apps, projects, models, tool names, and request content.

## Runaway session alert (`src/gateway/runaway.ts`)

Board row 23.408. The gateway flags one agent session that burns requests or tokens far above normal, or whose tool
results fail many times in a row. It is detection only: `RunawayTracker.observe` runs after the request ends (in
`record()`), is synchronous and never throws. It never blocks, slows, throttles or refuses a request.

- Per session: a sliding window of 10 buckets (window divided by 10) holding request and token counts, plus a streak of
  consecutive served requests that each report a tool error. Memory is fixed for each session. The map holds at most
  `maxSessions` entries: the least recently seen one is evicted first, and a session idle for longer than the window
  is dropped. A request with no session key (no Claude Code or Codex session header or body id) is not tracked.
- A session is "running away" while any limit is met inside the window. It counts as one event when it starts (an edge).
  It leaves the gauge when every figure falls under 80% of its limit (the tool error streak: under its limit), or when it
  ages out. This gap stops a session that hovers at a limit from firing once for each bucket turn. Falling clear and going
  over again is a new event.
- Tokens are input, output and cache write. Cache reads are left out: a normal long session re-reads its whole context
  on each turn, so they would trip a token limit on healthy work. Tool errors come from the same `toolErrors` figure as
  the ledger, so they exist for Anthropic-style apps only. A request that cannot tell leaves the streak unchanged.
- One tracker for each replica. A session whose requests reach several replicas (pool apps) is counted on each one
  separately, so the real figure can be higher than a replica shows. Sizes below are per replica and per window.

| Variable | Default | Meaning |
|---|---|---|
| `AIS_GATEWAY_RUNAWAY` | on | `off`, `0` or `false` turns the tracker off. |
| `AIS_GATEWAY_RUNAWAY_WINDOW_S` | `600` | Window in seconds. |
| `AIS_GATEWAY_RUNAWAY_REQUESTS` | `600` | Requests from one session inside the window (60 a minute). `0` turns the check off. Claude Code subagents and fan-outs may share the parent's session id, so the default leaves room for them. |
| `AIS_GATEWAY_RUNAWAY_TOKENS` | `3000000` | Input, output and cache write tokens inside the window. `0` turns the check off. |
| `AIS_GATEWAY_RUNAWAY_TOOL_ERROR_STREAK` | `20` | Consecutive served requests that each carry a tool error. `0` turns the check off. |
| `AIS_GATEWAY_RUNAWAY_MAX_SESSIONS` | `5000` | Sessions tracked at once. |

A bad or negative value falls back to its default.

- Metrics (no session, app, identity or model label): `ais_gateway_runaway_sessions` (gauge, sessions over a limit now),
  `ais_gateway_runaway_events_total{provider}` (counter, one for each start), `ais_gateway_runaway_tracked_sessions`
  (gauge) and `ais_gateway_runaway_evicted_total` (counter, a full tracker dropped a live session).
- Log: one JSON line `{"event":"runaway_session","session","app","provider","identity","reasons","requests","tokens",
  "toolErrorStreak","windowSeconds"}` when a session starts to run away. The `session` field contains the first 12 hexadecimal characters
  of the session key's SHA-256 hash.
- Alert: `ais-gateway-runaway-session` in the .cluster watchdog values (`watchdog/k8s/values.yaml`), next to
  `ais-gateway-ledger-dropped`. It reads the events counter, not the gauge, so a short loop that ends is still reported.
- Do not add a per-session metric label, and do not turn this into throttling without a new owner decision.

## Session store enrichment (`src/gateway/sessions/enrich*.ts`)

The shipper stores transcript parts (gzip, then age) in object storage and the ingest routes record them in
`ais_session_file` and `ais_session_part`. The enrichment loop turns the stored bytes into the index fields (title,
cwd, project, model, times, message count, parent). It is off by default.

- Flag and settings: `AIS_SESSIONS_ENRICH=1` (or `true`) turns it on. Then `AIS_SESSIONS_S3_ENDPOINT`,
  `AIS_SESSIONS_S3_BUCKET`, `AIS_SESSIONS_S3_ACCESS_KEY_ID`, `AIS_SESSIONS_S3_SECRET_ACCESS_KEY` and
  `AIS_SESSIONS_AGE_IDENTITY` must be set. `AIS_SESSIONS_S3_PREFIX` (default none) limits which part keys the loop fetches,
  `AIS_SESSIONS_S3_REGION` defaults to `auto`. `AIS_SESSIONS_ENRICH_INTERVAL_MS` (5000) and `AIS_SESSIONS_ENRICH_BATCH` (50)
  are optional. A missing setting logs its name (never a value) and leaves the loop off.
- Leader only: each pass first asks the gateway leader lock (`PgLeader`). A replica that is not the leader does nothing.
- One pass: list files with `indexed_bytes < committed_bytes` (kinds `claude` and `codex`, oldest ingest first, at most
  `AIS_SESSIONS_ENRICH_BATCH`), read each file's next parts (at most 16 MiB plain per file, 128 MiB per pass), fetch,
  age decrypt, gunzip, check length and SHA-256 against the part row, split into lines and call `advanceSessionIndex`.
  The fields and the new `scan_state` go to the row in one `UPDATE ... WHERE indexed_bytes = <value read>`. Another
  runner that got there first makes that update a no-op, so a leader change never double-writes.
- The Codex index and historical importer use project fields from the first `session_meta` record for the matching native session.
  The working folder, explicit project and hosted Git remotes must agree if they name a repository.
  The index stores the canonical label and preserves existing projects.
  Migration `0080` keeps conflicting paths in `headerCwd` and legacy remote labels in `headerRemoteProject`.
  Older workers can resume the version 1 state without using those fields for attribution.
  The database keeps existing project and working-folder values if an older worker submits fields from a stale conflict state.
- Resume: the stored `scan_state` is continued only when it has the known version and kind, belongs to the same path and
  ends at `indexed_bytes`. Anything else is read again from byte 0. A crash loses nothing: the state moves only with the
  write.
- Errors and back-off: a file with a gap in its parts, a missing object, a decrypt or integrity failure or a storage error
  is left unchanged and skipped by later passes (30 s, doubling, at most 30 minutes). A pass in which nothing moved
  and storage or the database failed also slows the whole loop (5 s, doubling, at most 5 minutes).
- The loop never writes `session_ref`: the shipper finds a session by it (tool and session id from the path), so only the
  ingest sets it. It also lists only the newest generation of a session.
- Not done here: identity and pool resolution, and the Codex thread name from `session_index.jsonl` (that file is marked
  as indexed without being read).
- Metrics (job `ais-gateway`): `ais_sessions_files_enriched_total`, `ais_sessions_enrich_parts_total`,
  `ais_sessions_enrich_bytes_total{kind="plain|object"}`, `ais_sessions_indexer_errors_total{kind}`,
  `ais_sessions_indexer_last_success_timestamp_seconds`, `ais_sessions_enrich_leader`, and, on the leader only,
  `ais_sessions_unindexed_files`, `ais_sessions_unindexed_bytes`, `ais_sessions_enrich_lag_seconds`.

### Refresh stored project evidence

Claude archive records can split the tool and account between the stored root and the relative path.
Only a literal `claude` root permits `account/projects` or `account.projects` at the start of that path.
A root can also end in `claude/account/projects/<encoded-folder>` or `claude/account.projects/<encoded-folder>`.
Only the matching session file or its exact subagent path completes this layout.
Recovery version 7 verifies the native session and account before using that folder. Existing ledger keys remain unchanged.

Historical session attribution version 6 re-reads eligible finished imports with blank projects from their stored parts.
The archive metadata pass rechecks blank Claude projects with metadata versions below 7.
It can store a verified label from the archived folder key.
When it needs transcript records, it reads all shipped Claude parts before it marks the evidence complete.
Migration `0081` lets incomplete reads keep their previous version.
Missing objects and part gaps retry after five minutes. Oversized records retry when the configured line limit increases.
Both can retry when new bytes ship. Unattempted files run before retries.
A new label rewinds the bounded project recovery cursor to the first event day. The recovery pass records each ledger change and rewinds the roll-up.
Both passes use the existing keys and preserve previously attributed rows.
Only drive-qualified working folders can use Windows backslashes as separators.

To refresh a completed Codex session tree index, select a bounded batch of affected file IDs with blank projects.
Reset `indexed_bytes` to zero and `scan_state` to `'{}'::jsonb` in one update.
Match each observed generation, committed offset and indexed offset in the update.
Keep the file rows and parts so the normal enrichment loop can replay them after the update.
Verify the project, committed offsets and message count after enrichment completes.

## Transcript archive (`src/gateway/transcripts/`, board row 23.451, release 2)

Agent pods write transcripts under the identities root on their node. The transcript shipper copies each transcript to the HoardDB object store.
The console reads the archive from the object store and the `ais_transcript_*` index tables (migrations `0025_transcripts`, `0026_transcript_encryption`).
The session store uses `ais_session_*` tables (still age-encrypted). The transcript archive defaults to plain gzipped objects (`.jsonl.gz` / `.sqlite.gz`, `encrypted = false`) unless `AIS_TRANSCRIPT_ENCRYPT=1` or `true`. HoardDB keeps all transcript data and ledger rows.

### Historical ledger revisions

Migration `0076` keeps historical usage rows and their original values.
Reconcile version 14 records the logical ledger key and full row images in `gateway_usage_historical_audit`, including for TimescaleDB chunks.
The ledger keeps superseded `hh:` rows with `historical_active = false`.
Current project rollups and diagnostics count active rows.

- A repair needs source coverage of every active row for the provider and identity.
  A daily snapshot must cover the old local day. A model snapshot must cover the model and date span.
  Unknown host keys, later edits and compressed chunks block the affected accounts.
- A reimport under the same snapshot key needs all counters, messages, cost and date coverage to hold or increase.
  The audit records the complete candidate and prior row as `REJECTED_UPDATE` if a field decreases, coverage narrows or the time zone changes.
  The accepted snapshot remains available. A new generation also needs to preserve published totals unless an atomic transfer accounts for a decrease.
- An overlapping archive batch adds transcript rows and debits the corresponding host balances in one transaction.
  A pause or blocked coverage holds the batch and keeps its scan checkpoints.
  A shared transcript requires complete coverage for each account before applying its proportional debit.
  If any account lacks coverage, the archive retry keeps the previous balances for all affected accounts.
  A complete new snapshot can set a higher host balance before the next archive retry.
  Resolve blocked coverage by supplying the complete snapshot or making the relevant chunks writable.
  Check `blocked_accounts` in `gateway_usage_historical_history_state`. Mixed snapshot zones or a registry read failure stop publication.
- Before publishing, both archive workers check the current file generation, part descriptors and ingest checkpoint under the ingest lock.
  A stale read leaves the ledger, host balance and checkpoints unchanged.
- For duplicate Codex copies with different native and header references, both archives must match on node, path, account and all plaintext bytes.
  The reader hashes verified bytes at the other archive’s part boundaries. Publication checks the hashes again against the current part list.
  The importer reuses a matching ledger event and keeps its project. Time and token counts alone cannot establish a match.
- Inspect `gateway_usage_history_repairs` and its audit entries by `repair_id`.
  From the gateway code, `rollbackHistoricalRepair(sql)` reverses the latest applied repair under the ingest lock.
  A later operator edit aborts the transaction, even if the row has the same value again.
  Rollback pauses publication, marks any affected archive checkpoints for replay, and sets the reconcile version to zero.
  The registry fingerprint and input watermark stay available.
- Migration `0076` starts paused when existing host history is present.
  During a mixed deployment, the database stops older host and Codex ledger writers.
  It also stops older transcript writers for providers with an active host projection.
  Older readers lack the active-row filter. Drain all old gateway and console readers, rollup workers and historical ingest writers before resuming.
  Verify that the current registry is readable and that the accepted snapshots cover the active host rows.
  Before any attribution change, compare the proposed assignments against current assignments on the same ledger revision.
  Inspect `retainedComparison` for previous changes. The first retained batch can omit unchanged rows. Never restore labels from aggregate balances.
  During the pause, check `historyPublication.coverage` in project diagnostics. The publisher and diagnostics use the same local day and model coverage rules.
  A zero `blockedAccounts` from the last publication cannot prove current coverage.
  Check `coverage.bedrockEvidence.unverifiedModelDays` before using a direct day match. The splitter compares all models on the account day together.
  A fallback date or a gap in any stored model interval invalidates that day as evidence. The preview preserves every original balance.
  Check for one snapshot zone, no missing sources and no uncovered rows. Check registry continuity and account balances separately.
  Use a reviewed release step for the transition. Do not change the production database directly.

- The Codex transcript archive uses the first record's `session_meta.id` for the event key, with the filename as a fallback.
  The session archive uses its native reference. Metadata with a different reference supplies no project evidence.
  A verified filename-keyed ledger row retains its key and usage. The source paths, archive indexes and objects remain available.
  Live session cutoffs match the provider, account and session reference.
- The audit starts at this migration. It has no evidence for rows overwritten or deleted before it.

### Kimi usage restore, 2 to 6 December 2026

Migration `0045` creates the backup, progress and quarantine tables.
Set `AIS_GATEWAY_USAGE_RESTORE_20261206=apply` to write the restore on the gateway leader after readiness.
Set `AIS_GATEWAY_USAGE_RESTORE_20261206=dry-run` to scan and report without database writes.

**Second pass (7 Dec 2026).** Rows from 2 and 3 Dec have `route_kind` NULL (the column came with migration 0038), so the first pass never took them as candidates.
Set `AIS_GATEWAY_USAGE_RESTORE_20261207=dry-run`, then `=apply`, to run the second pass. It takes rows with `route_kind = 'model'` or NULL (with a model name) and zero counters, over the same window and with the same step match.
It has its own tables (`gateway_usage_restore_{backup,state,quarantine}_20261207`, migration 0048), lease 7_410_157 and log event `usage_restore_20261207`. The revert, retention and quarantine-rewind steps below name the first-pass tables. For the second pass, use the three `_20261207` tables and the event `usage_restore_20261207_quarantined`. It also retries rows that stayed unmatched in the first pass, for example when a transcript came late. If both variables are set, only the second pass runs.
A row with no archive or no unique step stays at zero and shows in `reasons`. The restore never invents a count.

Dry run always starts at midnight Bangkok time on 2 December, regardless of the apply checkpoint.
An unset or unrecognised value keeps the job off.
The gateway needs the transcript bucket's read settings and age identity listed under the console reader below.
It reads the archive index in the gateway database, as migration `0042` does.
The gateway DaemonSet needs access to the same read-only transcript bucket as the console for this job.

The scan covers Bangkok calendar days and leaves a 15-minute buffer for ingestion. Apply mode checkpoints each window after a successful write.
Each query reads at most 4,096 rows plus one overflow indicator. An overflow halves the window.
Failures retry the same window with exponential backoff from two seconds, capped at five minutes.
Object store, database, lock and timeout failures keep retrying at the cap until they recover.
Five consecutive failures of the same deterministic class quarantine the window. Other classes require at least five consecutive failures spanning ten minutes.
Apply mode records the window and error class in `gateway_usage_restore_quarantine_20261206` and advances the checkpoint in one transaction.
Dry run skips the failed window in memory. Both modes log `usage_restore_20261206_quarantined` (second pass: `usage_restore_20261207_quarantined`).
Retry counts are local to the running leader. Committed quarantine records survive leader changes.
The first-pass scan selects only ledger rows marked as model calls. It excludes metadata calls such as model lists. The second pass also takes NULL-route rows that have a model name.
It reports matched and unmatched candidate counts and before and after token sums for each day. A partial report covers the processed part of that day.
Kimi's journal holds dated step starts and ends. The step end can hold uncached input, output, cache reads and cache writes.
Kimi's normalised step usage has no separate reasoning count. Unknown reasoning stays NULL.
The match requires the exact native session ID and one gateway request within one archive step window, with a 500 ms clock allowance.
Incomplete steps, competing requests, missing sessions and incomplete archive reads leave candidates unmatched.
A duplicate candidate ledger key fails the window and follows the quarantine flow.

The day log line `usage_restore_20261206` also explains each count. It holds numbers only, never a value, key or token.
The old fields keep their meaning. The new fields add no matching rule and no write rule.
`excluded` counts Kimi rows in the window that never become candidates. Each row counts once, by the first rule that applies:
`routeNull` (NULL `route_kind`), `routeOther` (`route_kind` is not `model`) and `hasTokens` (a `model` row with non-zero tokens).
Rows from 2 December until migration `0038` was deployed on 4 December have a NULL `route_kind`. In the first pass they show in `routeNull`. In the second pass only NULL-route rows with no model name show in `routeNull`.
The candidate query does not test status or session key. A candidate with status not `ok` or no session key stays a candidate and shows under `reasons`.
`reasons` counts each unmatched candidate once. The sum of `reasons` equals `unmatched` for a day processed fully after the upgrade. The reasons are:

- `no_session`: the ledger row has no session key.
- `wrong_client`: the client is not `openai` or `kimi-code-cli`.
- `status`: the status is not `ok`.
- `no_model`: the row has no model.
- `no_archive`: the archive has no file for the session, or a file with no shipped bytes. An archive reader without reasons also reports this.
- `cap_exceeded`: the session has more than 12 files, 16 MiB or 48 parts, or a part is too large to read.
- `gap`: a part is missing, has a hole or the wrong size, fails its integrity check, or the last line is cut.
- `diverged`: the archive marks a file of the session as diverged.
- `bad_line`: a step record cannot be read.
- `no_step`: no archive step covers the request.
- `ambiguous_steps`: more than one step covers the request, another ledger request shares the step, or the step is open or longer than five minutes.
- `step_no_usage`: one step covers the request, but its end record has no usable counters.
- `error_step`: the one step ended with an error, abort, cancel or interrupt.

A checkpoint written before these fields existed counts them from zero. A day that spans the upgrade reports them only for the part after the upgrade.
The `excluded` counts come from one aggregate read per final window, in the same read-only transaction as the candidate read.
The reason counts come from the existing match, with no second pass over a row.

The job skips SubQ because its OpenCode sessions use SQLite outside the transcript archive and no source can provide per-request usage.

The backup and ledger changes commit together. The ledger has no row ID. The job uses the unique combination of timestamp, provider, app and session.
Deploy the Kimi k3.1-pro price before you enable apply mode. [PR #1327](https://github.com/DynacomSolutions/AiSwitcher/pull/1327)
Without that price, restored k3.1-pro rows retain a NULL cost until the regular cost backfill runs.
Keep `gateway_usage_restore_backup_20261206` and `gateway_usage_restore_backup_20261207` until the owner approves their drop. The job never deletes a backup.
TimescaleDB invalidates changed buckets in the usage cube. Its 5-minute policy refreshes those buckets. The real-time tail and counts view read the ledger directly.
The same transaction rewinds the Tools and Projects rollups. The next rollup scans replace the changed days.

For a revert, disable the job on all replicas. Set `from` and `until` as psql variables for each bounded timestamp window.
The uniqueness check rejects a timestamp, provider, app and session key that appears more than once in the ledger.

```sql
BEGIN;
SET LOCAL lock_timeout = '250ms';
SET LOCAL statement_timeout = '5s';

WITH saved AS (
  SELECT * FROM gateway_usage_restore_backup_20261206 -- second pass: gateway_usage_restore_backup_20261207
  WHERE ts >= :'from'::timestamptz AND ts < :'until'::timestamptz
), unique_keys AS (
  SELECT g.ts, g.provider, g.app, g.session_key
  FROM gateway_usage g JOIN saved s USING (ts, provider, app, session_key)
  WHERE g.ts >= :'from'::timestamptz AND g.ts < :'until'::timestamptz
  GROUP BY g.ts, g.provider, g.app, g.session_key HAVING count(*) = 1
)
UPDATE gateway_usage g
SET input_tokens = s.input_tokens, output_tokens = s.output_tokens,
    cache_read_tokens = s.cache_read_tokens, cache_write_tokens = s.cache_write_tokens,
    reasoning_tokens = s.reasoning_tokens, est_cost_usd = s.est_cost_usd
FROM saved s JOIN unique_keys k USING (ts, provider, app, session_key)
WHERE g.ts = s.ts AND g.provider = s.provider AND g.app = s.app AND g.session_key = s.session_key
  AND g.ts >= :'from'::timestamptz AND g.ts < :'until'::timestamptz;

UPDATE gateway_usage_projects_state
SET rolled_through = LEAST(rolled_through, (:'from'::timestamptz AT TIME ZONE zone)::date - 1), complete = false;
UPDATE gateway_usage_tools_state
SET rolled_through = LEAST(rolled_through, (:'from'::timestamptz AT TIME ZONE zone)::date - 1), complete = false;
COMMIT;
```

To rerun a quarantined window, correct the cause and disable the job on all replicas. Wait for any active restore transaction to finish.
Take a database backup of the restore state, quarantine and backup tables before you rewind. For the second pass, use the `_20261207` tables.
After a revert and a rewind, delete the reverted backup rows first. If you do not, the next apply hits a duplicate key and retries for ever.
Use the exact `from_at` and `until_at` from the target quarantine row as the psql variables `from` and `until`.
The transaction clears that quarantine and all later quarantines, rewinds the cursor to `from`, and resets the current day's totals.
Later windows are scanned again. The zero-token guard leaves previously restored rows in place. Daily totals after the rewind cover the replay only.
Keep the ledger backup rows. Set the job to `apply` after the rewind commits.

```sql
BEGIN;
WITH target AS (
  SELECT q.from_at
  FROM gateway_usage_restore_quarantine_20261206 q
  JOIN gateway_usage_restore_state_20261206 s ON s.singleton AND s.cursor_at >= q.until_at
  WHERE q.from_at = :'from'::timestamptz AND q.until_at = :'until'::timestamptz
), removed AS (
  DELETE FROM gateway_usage_restore_quarantine_20261206 q USING target
  WHERE q.from_at >= target.from_at
  RETURNING q.from_at
)
UPDATE gateway_usage_restore_state_20261206
SET cursor_at = :'from'::timestamptz,
    totals = '{"kimi":{"matched":0,"unmatched":0,"before":{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0},"after":{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0}}}'::jsonb
WHERE singleton AND EXISTS (SELECT FROM removed);
COMMIT;
```

### Interim: identities root outside the shared tree (plan M)

The cluster moves the node identities root outside the repositories tree. Each agent pod mounts only the subpaths for its own identity.
Transcripts and hooks must also stay out of the shared `.data/_host/identities` tree.
The node paths hold the interim copies. The target stores are the gateway database for gateway app tokens and Cloudwarden for `mcpOAuth`.

Run `ais gateway identity-tree-check --root <path>` as root on the Linux node. The check is read-only and defaults to `AIS_TRANSCRIPT_ROOT` when `--root` is absent.
Add `--json` for a JSON array with the same fields as the text output.

- Claude `.credentials.json` classes are `gateway-entry`, `vendor-refresh`, `no-oauth` and `unknown-oauth` for other OAuth objects.
- Codex `auth.json` classes are `placeholder` for the text `none` in `tokens.refresh_token`, `vendor-refresh` and `empty`.
- `mcp-oauth-present` reports a top-level `mcpOAuth` key. `credential-variant` reports a backup or temporary file by name.
- `unreadable` covers a login the check cannot classify. The check reads at most 1 MiB per file and skips symlink targets.
- Symlinks have three classes: `tool-dir-symlink`, `identity-dir-symlink` and `credential-file-symlink`.
- Exit `1` applies to all three symlink classes, `vendor-refresh`, `mcp-oauth-present`, `credential-variant`, `unreadable` and `unknown-oauth`.
- The scan also fails if it cannot inspect the root or finds no real `claude` or `codex` directory. A clean scan exits `0`.

### The shipper (`ais gateway transcript-ship`)

Its own DaemonSet `ais-transcript-ship` in namespace `dev`, one pod per agent node. Same AIS image as the gateway. The gateway pods do not change.
Owner decision (3 Dec 2026): not a container in the gateway pod, because a second container that crashes or restarts makes the whole gateway pod
NotReady (with or without a readiness probe) and can take a gateway out of service.

The shipper DaemonSet mounts the node identities root read-only from a path outside the repositories tree. `AIS_TRANSCRIPT_ROOT` is the only setting for the mount location.
The shipper classifies paths relative to that root, including `claude/<identity>` and sibling `claude/<identity>.projects` folders.
Its separate pod can finish shipping transcripts after an agent pod exits.

Shipper settings (set in `.cluster`, not here):

- The mount is a read-only `hostPath` of the node identities folder. A cluster console ignores `AIS_SESSIONS_SOURCE`.
- The load has no byte-rate limit. It is bounded by `AIS_TRANSCRIPT_CONCURRENCY` (cluster value 2), nice and idle IO class, and the container CPU limit.
- Parts default to plain gzip (`.jsonl.gz` / `.sqlite.gz`, `encrypted = false`) even if `AIS_TRANSCRIPT_AGE_RECIPIENT` is still present in the environment. Set `AIS_TRANSCRIPT_ENCRYPT=1` (or `true`) to enable client-side age encryption.
- The console must read the same bucket that the shipper writes (the transcript bucket). `AIS_TRANSCRIPT_AGE_IDENTITY` is optional for plain parts; keep it set while legacy `encrypted = true` parts remain in the archive.
- Port `9464` serves `/healthz` and `/metrics`. Add the alerts below.

- Read only, and symlink safe (`safe-open.ts`). The listing uses `lstat` and never lists a symlink. The open uses
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (no write, no symlink at the last name, no hang on a FIFO), then `fstat` on the open descriptor: it must
  be a regular file with the device and inode of the listing, and the real path of the descriptor (`/proc/self/fd/<n>`, Linux) must be under the
  real root (this catches a parent folder that became a symlink). Any other result skips the file, logs the reason (never a path) and counts
  `ais_transcript_files_skipped_unsafe_total`. A file that is gone at the open (deleted, moved to `archived_sessions/`, or renamed during a long
  pass) is normal: it is skipped quietly and counted in `ais_transcript_files_gone_total`, never as unsafe. The shipper never writes, renames, truncates or deletes a file. The mount must be read only too.
  Tests: symlink swap after the listing, FIFO, a file swapped for a new inode, a parent folder swapped for a symlink (same inode through a hard
  link), and a read-only tree whose content, size, times and names stay the same.
- Which files: `classify.ts`. `claude/<identity>/projects/<project-key>/<session>.jsonl` (also the sibling folder
  `claude/<identity>.projects/<project-key>/`, and `subagents/**/agent-<id>.jsonl`), `codex/<identity>/sessions/**/rollout-*.jsonl`
  (and `archived_sessions/`), `pi/<identity>/sessions/<bucket>/*.jsonl`, `grok/<identity>/sessions/<bucket>/<id>/chat_history.jsonl`,
  `kimi/<identity>/sessions/**/agents/<agent>/wire.jsonl`. Tools that keep sessions in a database (zai, ali, opencode) ship nothing.
  A new tool layout needs a new case in `classifyTranscript` and a `WALK_DIRS` entry.
- Append only parts. A part is a byte range cut at a line end, at most `AIS_TRANSCRIPT_PART_BYTES` (4 MiB, at most 16 MiB). One longer line
  extends the part up to 32 MiB (`MAX_PART_PLAIN_BYTES`); a line without an end for 32 MiB is cut there.
  Each part is gzip compressed by default (`.jsonl.gz` / `.sqlite.gz`, `encrypted = false`), even when `AIS_TRANSCRIPT_AGE_RECIPIENT` is set in the deployment manifest for zero-downtime rollout.
  Set `AIS_TRANSCRIPT_ENCRYPT=1` (or `true`) to enable client-side age encryption for the public recipient `AIS_TRANSCRIPT_AGE_RECIPIENT`. The shipper never
  holds the private key. The index row holds `sha256` (plain bytes, checked after gunzip/decrypt) and `stored_sha256` (the stored object bytes,
  checked before gunzip/decrypt).
  The object key is `<tool>/<identity>/<project-key>/<session-id>/<offset>-<end>.<nonce>.jsonl.gz` (or `.sqlite.gz`; `.age` suffix only when encrypted; `g<n>/` before the range for generation n > 0;
  a segment holds only `A-Za-z0-9._-`, every other byte is `%XX`; the nonce is 24 random hex characters). A Claude or Kimi subagent session id is
  `<session>/<agent>`. The nonce is new for each write attempt, because Bun's S3 client cannot send `If-None-Match: *` (spike 0.2 of the session store), so a unique key is what stops a write
  from replacing an object (a 96 bit nonce cannot collide). The object goes first, then the index row. A crash between the two leaves an
  unreferenced object, which is harmless: the next pass ships the range again under a new key. The shipper never overwrites and never deletes
  an object (the store interface has no delete).
- Migrating legacy `.age` parts to plain `.gz`: run `ais gateway migrate-transcripts-plain [--dry-run] [--delete-old] [--limit=<n>] [--after=<file_id>:<start_offset>] [--concurrency=<n>] [--json]`.
  It requires `AIS_GATEWAY_DATABASE_URL`, `AIS_TRANSCRIPT_STORE_URL`, `AIS_TRANSCRIPT_ACCESS_KEY_ID`, `AIS_TRANSCRIPT_SECRET_ACCESS_KEY`, and (for pass 1 only) `AIS_TRANSCRIPT_AGE_IDENTITY` (falling back to `AIS_SESSIONS_AGE_IDENTITY`).
  It runs as a safe two-pass workflow:
  - Pass 1 (default, no deletion): for each `ais_transcript_part` row with `encrypted = true` (ordered by `file_id ASC, start_offset ASC`, resumable with `--after=<file_id>:<start_offset>`), it fetches the `.age` object, verifies `stored_sha256`, decrypts with `age`, gunzips, verifies `plain_bytes` and `sha256`, uploads the plain `.gz` object (`Content-Type: application/gzip`), reads the plain object back to verify exact byte length and SHA-256, and only then updates Postgres atomically (`WHERE file_id = $4 AND start_offset = $5 AND encrypted = true AND object_key = $6`). Pass 1 never deletes `.age` objects.
  - Pass 2 (`--delete-old`, after a grace period using a separate short-lived migration key with delete permission): scans `encrypted = false` rows, derives `<object_key>.age`, checks whether it exists, reads and verifies the plain object against the DB row, confirms no row in `ais_transcript_part` still references `<object_key>.age`, and only then deletes the old `.age` object. `deletedOld` and `deleteFailed` are counted separately from migration counts.
  The S3 `DELETE` helper lives in `src/gateway/transcripts/migrate-plain.ts` (guarded to `.jsonl.gz.age` and `.sqlite.gz.age` keys only) so `ObjectStore` in `object-store.ts` remains append-only.
- Memory: a part is built in memory (plain, gzip, age output). Parts of the normal size (at most `AIS_TRANSCRIPT_PART_BYTES`) run in parallel on
  `AIS_TRANSCRIPT_CONCURRENCY` workers. A part that outgrows the normal size (a line longer than the part size) takes a lock, so at most one such
  part is in memory. Measured on a synthetic tree (3 workers, 4 MiB parts, 142 MB shipped): peak RSS 10 MiB above the loaded baseline; with one
  incompressible 31 MiB line and two normal workers: 42 MiB above it. Computed worst bound: one large part (plain 32 + gzip 32 + age 32 + the
  16 MiB read buffer it grew from, about 130 MiB) plus two normal workers (about 16 MiB each), so about 165 MiB above the baseline of the
  process (about 120 MiB with a big file list). Recommended container resources: request 256 MiB, limit 512 MiB.
- Shutdown: `SIGTERM` sets a stop flag that the loop checks between files and between parts, so a pass ends after the part in flight (under a few
  seconds; a test measures it). The process then waits at most 5 s (`stop()` deadline) for in flight calls, closes the pool for at most 1 s, and calls
  `process.exit(0)`. Worst case from `SIGTERM` to exit: about 6 s, whatever a hung store or database call does (a test with a store call that never
  ends measures the deadline). The shipper never holds the pod drain. Keep the pod `terminationGracePeriodSeconds` as the gateway needs it:
  the shipper adds nothing, it exits long before. Abandoned work is safe: an unreferenced object may remain, and the index cursor moves only with
  a committed row.
- Index (Postgres, `PgTranscriptIndex`): `ais_transcript_file` (one row per node, tool, identity, project key, session id and generation, with the
  relative path, the cursor `shipped_bytes`, head hash, first and last event time, `diverged_at`), `ais_transcript_part` (one row per
  part: offsets, plain and stored bytes, line count, `sha256` of the plain bytes, tail hash, object key, first and last event time,
  `shipped_at`) and `ais_transcript_node` (progress and health per node). The cursor moves forward only, by compare and set in one
  transaction with the part row, so two shippers of one node never ship one range twice. The first and last event time come from the
  `timestamp` of the first and last lines of the part (best effort, null when a line has none).
- Resume: after a restart the shipper loads the cursors of its node from the index and ships from there. Before it appends, it reads the
  head and the last shipped bytes again and compares their hashes.
- Divergence: a file that is shorter than its cursor, or whose head or last shipped bytes changed, is `diverged`. The shipper logs it
  (no content), sets `diverged_at` and `divergence` on the generation, opens the next generation and ships the file from byte 0 under `g<n>/`.
  The old generation and its objects stay. The console reads the newest generation, and an older one with `?generation=`.
  Not detected: a change in the middle of a shipped file that leaves the head and the last bytes as they were.
- Live files: a file ships at most once per `AIS_TRANSCRIPT_FLUSH_GAP_SECONDS` (30), unless a whole part is waiting. A last line without a
  line end waits, and ships alone when the file did not change for `AIS_TRANSCRIPT_SETTLE_SECONDS` (300).
- History import: each pass first lists every file with its size and modification time (metadata only, one walk, no file reads). It then
  ships newest first across the whole list, in bounded batches of 64 files with up to `AIS_TRANSCRIPT_CONCURRENCY` (3) files at once, so a live
  file never waits behind an older backlog. The totals cover the full list from the first save. A stop during the walk saves nothing, so no
  partial list can look complete. The process sets CPU nice 10 and the idle IO class (class 3, level 0, `io-priority.ts`, Linux; a failed call is ignored). The node row in
  `ais_transcript_node` counts `files_total`, `files_shipped`, `bytes_total`, `bytes_shipped`, `failures` and `last_ship_at`, and sets
  `import_complete_at` once, after the first uninterrupted pass that leaves nothing pending. An empty or missing root never completes the import (it may be an
  unmounted folder): the row stays open and `ais_transcript_root_empty` reads 1. A failed file waits (30 s, doubling, at most 15 minutes) and the
  other files go on. The error text holds the class and the code only, never a path, an endpoint or a key.
- Settings (environment; a missing required one stops the start and the error names the variable, never a value):

| Variable | Default | Meaning |
|---|---|---|
| `AIS_TRANSCRIPT_ROOT` | required | Path to the read-only mount of the node identities root. |
| `AIS_TRANSCRIPT_NODE` | required | Node name, from the downward API (`spec.nodeName`). Labels index rows and metrics. |
| `AIS_TRANSCRIPT_STORE_URL` | required | S3 endpoint of the HoardDB object store (Bun `S3Client`, SigV4). Set by `.cluster`, never hard-coded. |
| `AIS_TRANSCRIPT_BUCKET` | `ais-agent-transcripts` | Bucket. |
| `AIS_TRANSCRIPT_ACCESS_KEY_ID`, `AIS_TRANSCRIPT_SECRET_ACCESS_KEY` | required | Write key, from a Secret. The console never uses it. |
| `AIS_TRANSCRIPT_AGE_RECIPIENT` | required | Public age recipient (`age1...`) that every part is encrypted for. A private key is refused. |
| `AIS_TRANSCRIPT_REGION` | `auto` | S3 region. |
| `AIS_GATEWAY_DATABASE_URL` | required | The gateway Postgres. The shipper runs the migrations at start, like a gateway replica. |
| `AIS_TRANSCRIPT_HEALTH_PORT` | `9464` | Port of `/healthz` and `/metrics` (all interfaces; the kubelet probes the pod address). |
| `AIS_TRANSCRIPT_SCAN_SECONDS` | `20` | Pause between two passes. Must be less than `AIS_TRANSCRIPT_STUCK_MINUTES` times 60, else the start fails. |
| `AIS_TRANSCRIPT_CONCURRENCY` | `3` | Files shipped at once (1 to 16). |
| `AIS_TRANSCRIPT_FLUSH_GAP_SECONDS`, `AIS_TRANSCRIPT_SETTLE_SECONDS`, `AIS_TRANSCRIPT_PART_BYTES`, `AIS_TRANSCRIPT_RETRY_SECONDS` | 30, 300, 4194304, 30 | See above. |
| `AIS_TRANSCRIPT_STUCK_MINUTES` | 10 | The liveness limit (below). |

### Health and metrics

- `GET /healthz` is the **liveness** check and answers 503 only when the ship loop made no progress for `AIS_TRANSCRIPT_STUCK_MINUTES` (every
  file done, every pass start and end, and every start step attempt counts as progress, so a long import is not "stuck"). Nothing else fails it.
  A store or Postgres outage never fails it: a restart cannot fix a dependency, and a restart loop would hide it. A call to the store or Postgres
  has its own time limit, so a hung dependency is an error and not a stuck loop.
- **No `readinessProbe`.** The shipper serves no traffic, so it needs no readiness. It runs in its own pod, so a crash never touches a gateway.
- The start steps (the migrations) run inside the loop, after the listener is up, and retry with a back-off (2 s, doubling, at most 60 s) with
  a 90 s limit for each attempt. A database that is down at start never ends the process.
- `GET /metrics` (Prometheus text, label `node`): `ais_transcript_files_pending`, `ais_transcript_bytes_pending`,
  `ais_transcript_last_ship_timestamp_seconds` (0 before the first ship), `ais_transcript_ship_failures_total`,
  `ais_transcript_store_up` and `ais_transcript_index_up` (1 when the last call worked, else 0). `index_up` is 0 before the start steps worked,
  so an alert sees a node that never became ready. `store_up` has no series until the first object store call ends, so a database outage at
  start never reads as a store outage. `ais_transcript_root_empty` (1 when the last pass found no transcript file),
  `ais_transcript_files_skipped_unsafe_total`, `ais_transcript_files_gone_total` (files that vanished before the open), and the extras
  `ais_transcript_files_total`, `ais_transcript_bytes_total`, `ais_transcript_files_diverged`, `ais_transcript_last_scan_timestamp_seconds`.
  Scrape it into VictoriaMetrics next to the other node metrics.
- Suggested alert rules for `.cluster` (watchdog):

```
- alert: AisTranscriptShipperBehind
  expr: ais_transcript_bytes_pending > 0 and (time() - ais_transcript_last_ship_timestamp_seconds) > 900
  for: 5m
  annotations: { summary: "Transcript shipper on {{ $labels.node }} is more than 15 minutes behind" }
- alert: AisTranscriptStoreDown
  expr: ais_transcript_store_up == 0
  for: 10m
  annotations: { summary: "Transcript shipper on {{ $labels.node }} cannot reach the object store" }
- alert: AisTranscriptIndexDown
  expr: ais_transcript_index_up == 0
  for: 10m
  annotations: { summary: "Transcript shipper on {{ $labels.node }} cannot reach the index database" }
- alert: AisTranscriptRootEmpty
  expr: ais_transcript_root_empty == 1
  for: 30m
  annotations: { summary: "Transcript shipper on {{ $labels.node }} sees no transcript files (mount missing?)" }
- alert: AisTranscriptShipFailures
  expr: increase(ais_transcript_ship_failures_total[30m]) > 10
- alert: AisTranscriptUnsafeFiles
  expr: increase(ais_transcript_files_skipped_unsafe_total[1h]) > 0
- alert: AisTranscriptShipperRestarting
  expr: increase(kube_pod_container_status_restarts_total{container="transcript-ship"}[30m]) > 2
```

  A node with no transcript metric at all is also a gap: alert on `absent` per node, or on a node that runs a `ais-transcript-ship` pod and has no sample.
  Set the low priority in the container spec too (small CPU request, a low CPU limit, and the IO weight where the runtime has one): the
  process asks for nice 10 and the idle IO class (`io-priority.ts`), but a container may refuse it.

### Console read (`src/server/transcripts/`)

The console reads the archive through the index and the object store, never from a local folder. Routes: `GET /api/transcripts/status`,
`/sessions`, `/transcript`, `/part` and `/raw` (wire contract in `docs/API.md`, "Transcript archive"). The Sessions page shows the archive panel
(`apps/web/src/components/transcript-archive.tsx`): per node "import x of y files" until `import_complete_at` is set, then the
sessions of every node, past and live, joined with the gateway ledger (`gateway_usage` by `session_key`; cost is an ESTIMATE).
`GET /api/transcripts/sessions` also exposes `detectedProject`, `parentSessionId` (from `ais_session_file.parent_ref` via `LEFT JOIN LATERAL ... LIMIT 1`, falling back to the `<parent>` prefix of `<parent>/<agent>`), `title` and `model`, and supports `?detectedProject=`.

- Raw decrypt routes (`GET /api/transcripts/part`, `GET /api/transcripts/raw`): both routes enforce a fail-closed principal gate via
  `AIS_TRANSCRIPT_AUTH_USER_HEADER` (default `x-auth-user`) and `AIS_TRANSCRIPT_AUTH_ALLOWED_USERS` (comma-separated allowed principals).
  When `AIS_TRANSCRIPT_AUTH_ALLOWED_USERS` is empty, or the request header is absent or not in the allowed set, the route immediately returns
  `404` (`{ error: "not found" }`, `Cache-Control: private, no-store`). Both routes reject non-JSONL formats (such as SQLite snapshots) with `400`.
  `/part` decrypts one part (`?objectKey=` or `?fileId=&startOffset=`). `/raw` streams all contiguous parts of one file generation
  (`?fileId=` or `?node=&tool=&identity=&project=&session=[&generation=]`) one part at a time via `ReadableStream<Uint8Array>`, with no
  whole-session byte cap. Metadata queries are bounded by `ARCHIVE_STATEMENT_TIMEOUT_MS` (4 s), while the streaming body is not aborted by the
  12 s buffered DTO deadline. Per-part limits remain `MAX_PART_PLAIN_BYTES` (32 MiB) and `MAX_PART_STORED_BYTES` (34 MiB).
- Settings: `AIS_TRANSCRIPT_DATABASE_URL` (else `AIS_GATEWAY_DATABASE_URL`), `AIS_TRANSCRIPT_STORE_URL`, `AIS_TRANSCRIPT_BUCKET`,
  `AIS_TRANSCRIPT_REGION`, the read key `AIS_TRANSCRIPT_READ_ACCESS_KEY_ID` and `AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY`, and the age identity
  `AIS_TRANSCRIPT_AGE_IDENTITY` (else `AIS_SESSIONS_AGE_IDENTITY`, which the console already holds for the session store: it is the same key
  pair, so the recipient of the shipper is its public half). There is **no fallback from the read key to the shipper write key**: with the read
  key missing the archive read is off, `/status` answers `enabled: false` with the names of the missing variables and the data routes answer 503.
  A part is checked in this order: size caps from the row (plain at most 32 MiB, stored at most 34 MiB; a part above them is refused before it
  is fetched), the `stored_sha256` of the fetched bytes, age decrypt, gunzip with an output limit of the row's plain size, then plain length and
  `sha256`. A part stored before encryption (`encrypted` false) is gzip only and still reads.
- Suggested database role for `.cluster` (a separate Postgres user for the console archive read, in `AIS_TRANSCRIPT_DATABASE_URL`):
  `GRANT SELECT ON ais_transcript_file, ais_transcript_part, ais_transcript_node, ais_session_file TO <role>;` and the ledger join, which needs
  `GRANT SELECT (session_key, provider, app, identity, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, est_cost_usd, ts, status) ON gateway_usage TO <role>;`.
  No `INSERT`, `UPDATE` or `DELETE`. Give the object store read key `GetObject` only on the bucket. `AIS_TRANSCRIPT_READ_WINDOW_BYTES` (4 MiB, at most 16 MiB) is the tail window of a transcript.
- A transcript read takes the last parts that fill the window, fetches each, decrypts and gunzips it and checks its length and SHA-256 against the index
  row, then gives the lines to the same normalisers as the file reader (Claude and Codex). Other tools return raw lines. A part that fails a
  check is a 502, never short or wrong text. Parts must be contiguous and reach the cursor.
- Do not add a path that reads a local root for this page. Do not delete or rewrite an archive object or row from the console.

## Console Sessions page from the database (`src/server/sessions-db/`)

The console Sessions page (`/api/sessions/tree`, `/api/sessions/transcript`) reads Claude and Codex sessions from the session
store by default when all database, object store and age settings are present (Row 20.312). Otherwise it falls back to host
files.

- Switch: `AIS_SESSIONS_SOURCE=files|db|auto`. When unset or empty, it defaults to `db` if all database, object store and age
  settings are present, and falls back to `files` otherwise. An unknown value falls back to `files`.
  - `files`: no database is touched. Use `AIS_SESSIONS_SOURCE=files` to force host files even when database settings exist.
  - `db`: Claude and Codex sessions come from the database. Missing settings make a read fail, and the error names the
    settings, never values. The driver connect limit is 10 s. A failed read is an error (the tree slice carries `error`, a transcript answers `502`).
  - `auto`: the database when its settings are complete and it answers a probe, else the files. The probe waits 3 s at most
    (the driver connect timeout is 3 s in this mode, and the pending connection closes in the background). A failed probe is
    reported to the console process, which tells the next scan children to use the files without probing for 60 s. A failed read, or a
    session that is not stored yet, falls back to the files for that request. The console logs the chosen source once at
    start (`sessions: reading db|files (...)`, no values).
  - Every other tool (Pi, Grok, Kimi, Zai) reads files in every mode until its kind is shipped.
- Settings: `AIS_SESSIONS_DATABASE_URL` (else `AIS_GATEWAY_DATABASE_URL`), plus the object store and age settings of the
  enrichment loop (`AIS_SESSIONS_S3_ENDPOINT`, `_BUCKET`, `_PREFIX`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`,
  `AIS_SESSIONS_AGE_IDENTITY`). The key only needs read rights. `AIS_SESSIONS_ENRICH` is not needed.
  `AIS_SESSIONS_READ_WINDOW_BYTES` (4 MiB, at most 16 MiB) is the transcript tail window.
  `AIS_SESSIONS_PART_CACHE_BYTES` (32 MiB, 0 turns it off, at most 512 MiB) caps the decrypted part cache.
- Integrity: a transcript read checks that the stored parts reach the committed size of the file and, when the window
  starts inside the file, that they fill the window. A missing part row gives an integrity error, never short text.
- Tree: one indexed query on `ais_session_tree` per tool (`updated_at` inside the window). Slices follow the registry
  identities. A session whose `identity` is still null (identity resolution is not built yet) shows in a slice named
  `(unassigned)`, unless the request names an identity. The transcript of such a session is read with identity `(unassigned)`
  in `db` and `auto` mode (files mode keeps the "no identity" error). A request for a named identity never finds a session
  that has no identity. Node fields follow the file reader (Claude counts messages for
  sessions only, Codex shows no count).
- Transcript: the last parts that cover the window are fetched, age decrypted, gunzipped and checked (length and SHA-256
  against the part row), then split into lines and given to the same normalisers as the file reader (`claudeTranscriptFromLines`,
  `codexTranscriptFromLines`). One part is held at a time. A part that fails a check throws: the page shows an error and
  never wrong text. A session that fits the window gives the same payload as the file. A larger one has `truncated: true`,
  `totalTurns` counts the window only, and `session` (title, folder, times) comes from the index.
- The scan child is short-lived, so it returns its counters and the console process adds them. The part cache lives per
  process, so it helps only where the read runs in a long-lived process.
- Metrics (job `ais-console`): `ais_console_sessions_source{source}`, `ais_console_sessions_read_requests_total{kind,source,outcome}`,
  `ais_console_sessions_read_errors_total{kind}`, `ais_console_sessions_parts_total{source="fetch|cache"}`,
  `ais_console_sessions_part_bytes_total{kind}`, `ais_console_sessions_part_fetch_seconds` (histogram),
  `ais_console_sessions_read_last_error_timestamp_seconds`.

## Telemetry is off for T3 and its agents

Owner order, 25 Nov 2026. `ais` enforces it in three places.

- `~/.t3/service.env`: `T3CODE_TELEMETRY_ENABLED=false`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1`,
  `DO_NOT_TRACK=1`, `KIMI_DISABLE_TELEMETRY=1`. T3 passes them to every child. `ais gateway t3-telemetry` sets them.
  `ais gateway t3-proxy` also sets them. `--check` and `ais doctor` report a missing or wrong value.
- T3 Claude homes: `settings.json` env holds `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING` and `DO_NOT_TRACK`
  (`TELEMETRY_OFF_ENV`). They are exempt from the third-party filter, because they stop sends. `t3-claude-sync` repairs them.
  Never set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`: it also stops model listing and auth.
- Codex homes (identity folders, `t3-codex-*`, `codex-pool*`): `config.toml` holds `[analytics] enabled = false`,
  `[feedback] enabled = false` and `[otel]` exporters `none`. The profile-sync daemon repairs them every 10 minutes
  (`t3-telemetry-ticker.ts`). `ais gateway codex-home` also sets them.

Never patch T3. A cluster T3 pod takes its env from the chart (`deployment.yaml`), not from `service.env`.

### Go-live checklist (cluster team)

Check each point before the session URL is set on a replica:

1. The transaction pooler tracks prepared statements (`max_prepared_statements` in PgBouncer 1.21 or later), or the gateway runs with
   `AIS_GATEWAY_PG_PREPARE=0` (the session route keeps prepared statements either way).
2. `server_reset_query` and `DISCARD ALL` must never run on the session pool. They would drop the session locks and the LISTEN.
3. The leader and LISTEN connections must be exempt from `server_lifetime` and the idle timeouts of the pooler, or use a direct
   URL that has none. A reserved connection outlives the driver's `maxLifetime`, but a pooler timeout would still close it.
4. The session URL is a direct or session-mode endpoint, never a transaction-mode one.
5. Check the connection budget against `max_client_conn` and Postgres `max_connections` for all replicas.
   Use `AIS_GATEWAY_PG_POOL_MAX` (default 6) and `AIS_GATEWAY_SESSION_PG_POOL_MAX` (default 2).
   Include one LISTEN connection and, if the credential store is enabled, one leader connection per gateway replica.
6. After the canary starts, check that `ais_database_session_statement_on_tx_total{workload,class}` has no series.
   Check that `ais_database_notify_age_seconds{workload}` stays below about 6 seconds for the gateway workload.

### Codex reset events and guard slot errors (PR 1352)

The Codex reset route writes two JSON log lines on the gateway (`POST /limits/codex/:identity/resets/use`, `src/gateway/admin.ts`, hook `resetEventLog`, default `console.info`)
and the same two on the console route (`POST /api/limits/codex/:identity/resets/use`, `src/server/app.ts`):
- `codex_reset_request`: `identity`, `requestId`, `pod`.
- `codex_reset_outcome`: the same fields plus `outcome` (a provider result, or `error`), `code`, `status`, `durationMs`. An error line also has `message` (200 characters at most).
Names, ids and counts only. No token enters a line.

A busy refresh guard (no free slot, or the lock is held: `SwapLockError` with `timedOut`, or `GatewayCredentialError` `refresh-lock-timeout` from `creds.get`) answers 503 with code `refresh_lock_busy`.
The console keeps the status and the code. The text names the slot holders and waiters and says that no credit was spent. The guard fails before any call to OpenAI, so the retry with the same request ID is safe.
The error text comes from `poolState()` of `pg-refresh-backend.ts`. The `refresh_guard_pool` log line carries the same pool state when a wait for a slot times out.

### Refresh rollout safety, logs and attempts (6 Dec 2026)

SIGTERM: `stop()` sets `draining` first and logs `refresh_shutdown` (`phase: sigterm`). The guard then starts no new
refresh (`isStopping`): it throws a retryable error before the claim, so the next replica refreshes. A refresh already past its
claim finishes and persists. `stop()` waits for in-flight refreshes (up to `refreshDrainMs`, default 120 s, inside the 900 s
grace), then logs `refresh_shutdown` (`phase: drained`, `waitedMs`, `abandoned`).
Order of writes: the new grant goes to the credential store, then the journal row is marked `refreshed`.

Journal columns (migration 0046): `replica`, `pod_started_at`, `seq` (claim write), `resolved_replica`, `resolved_seq`.
`seq` rises by one per journal write in a process.

Table `gateway_refresh_attempts` (migration 0047, one row per attempt, written best effort) and view
`gateway_refresh_attempts_v` (no secrets, for the db-read broker): `attempt_id`, `provider`, `identity`, `replica`,
`pod_started_at`, `claim_ts`, `send_ts`, `response_ts`, `status`, `code`, `outcome`, `reason`, `old_fp`, `new_fp`, `duration_ms`.
A dead login is provable from it: `SELECT * FROM gateway_refresh_attempts_v WHERE identity = '<name>' ORDER BY updated_at DESC LIMIT 20`.
Retention follows the journal evidence rule (a year).

Log events (JSON, one line each, ids, codes, outcomes and 8-character fingerprint prefixes only, never a token):

- `refresh_claim`: attemptId, provider, identity, replica, podStartedAt, fingerprint, journalId, seq, leaseExpiresAt (claim time plus the 2 minute in-flight bound).
- `refresh_send`: attemptId, endpoint (a class such as `claude-token-endpoint`, never a URL), timeoutMs.
- `refresh_response`: attemptId, ok, status, code, timedOut, durationMs, newRefreshToken.
- `refresh_persist`: attemptId, storeWrite (`ok`, `failed`, `n/a`), journalWrite, ms.
- `refresh_outcome`: attemptId, outcome (`refreshed`, `dead`, `interrupted`, `failed`, `lost`, `refused-dead`, `refused-ambiguous`, `refused-rotated-out`, `aborted-by-shutdown`, `retryable`), reason, fingerprint, durationMs.
- `refresh_retry_refused`: attemptId, why (`dead`, `rotated-out`, `ambiguous`, `shutdown`), detail.
- `refresh_forensics`: on every death and every at-risk finding: provider, identity, state, reason, fingerprint, thisReplica, thisPodStartedAt, rows (the last 5 journal rows for the token: id, ts, replica, podStartedAt, seq, outcome, code, resolvedReplica, resolvedSeq, oldFp, newFp).
- `refresh_shutdown`: phase (`sigterm`, `drained`), replica, inFlightRefreshes, waitedMs, abandoned.
- `refresh_leader`: leader (true or false), replica, podStartedAt, at (the replica gained or lost the leader lock).
- The older `refresh` line (outcome per call) stays; it gains outcome `refused-ambiguous`.

Metrics:

- `ais_gateway_refresh_attempt_outcome_total{provider,outcome}`: finished attempts that reached the claim.
- `ais_gateway_refresh_duration_seconds{provider}` (histogram): claim to outcome.
- `ais_gateway_refresh_retry_refused_total{provider,reason}`: tokens not sent again.
- `ais_gateway_login_at_risk{provider,identity}` (gauge): 1 while the login has an unknown outcome and no new login. Alert on `ais_gateway_login_at_risk == 1 or ais_gateway_login_revoked == 1`.
- `ais_gateway_refresh_attempt_write_failures_total`: failed attempt-row writes.
- Existing: `ais_gateway_login_revoked`, `ais_gateway_refresh_dead_grant_total`, `ais_gateway_refresh_total{outcome}` (gains `refused-ambiguous`).

Guard connections (`PgRefreshBackend`): the lock connection is held for the whole refresh, including the provider call, by design (a
session advisory lock needs one connection for its life). It is released in `finally` on every path. One account is worked on by one
holder at a time in a process: a second refresh of the same login queues in memory and holds no slot and no connection, so one busy login
never uses up the slots of the other logins. When no slot is free the lock fails with `no free guard connection` and logs
`refresh_guard_pool` (replica, podStartedAt, inUse, max, waiting, holders with account and heldMs). Gauges:
`ais_gateway_refresh_guard_pool_in_use`, `_max`, `_waiting` and `_oldest_hold_seconds`.

Unknown outcome rule (6 Dec 2026, review of PR 1350): after a token request went out, every failure that does not prove that nothing was
sent counts as an unknown outcome: a timeout, a reset or broken pipe, any 5xx answer (also edge answers such as 502, 504 and 520-524, and
500 and 503, by owner choice: a provider outage puts due logins at risk, a re-login fixes it), a 200 whose body is unreadable, `null` or has
no `access_token`. The same rule holds for Kimi. Only a DNS failure, a refused connection or a TLS certificate failure before any request
byte proves nothing was sent; those retry. The journal code is `timeout`, `reset`, `server-error` or `bad-answer`. Each claim row
carries `attempt_id`; an open claim whose attempt row ends as `failed`, `retryable`, `aborted-by-shutdown` or `refused-*` sent nothing and is
closed as `failed:no-rotation` on any replica (a claim INSERT that commits after its client timeout, a failed result write). `no-rotation` also covers
a plain 3xx or 4xx refusal: the request went out, but the provider rotated nothing.
Any error that is not an `OAuthRefreshError` after the send (a bug in the answer mapping) is also an unknown outcome (`bad-answer`).
Both token requests use `redirect: "error"`: a token endpoint never redirects, and a redirect would send the refresh token to another place
or send it again (the resulting error is an unknown outcome, `reset`). Only certificate codes count as a TLS failure before any request
byte; `EPROTO` and `ERR_SSL_*` count as unknown.
Known trade-offs: during a rollout an old replica still resends an at-risk token (roll when no Claude login is near its refresh, and do
not roll back below this version without accepting that risk). A connect-phase timeout counts as sent, because fetch does not say whether
the socket connected.

### Gemini: no hold, fresh reserve (7 Dec 2026, replaces "Gemini hold wake" of 6 Dec 2026)

The 6 Dec design (a hold per model until Google's reset, probes every 5 minutes, hold sharing) is removed: it refused requests from stored state
while the console showed headroom. Tests: `test/gateway/gemini-no-markers.test.ts` (fake Google, fake usage source; a hand-made hold store is never read;
real 429 passthrough; failover; reserve refusal snapshot; the relay contract; account-window reserve) with the rig in
`test/gateway/helpers/gemini-rig.ts`. See "No Gemini hold, fresh reserve" above for the rules.

### OpenCode web search (mo-kfir16)

Every OpenCode T3 instance on a host gets the plugin `plugins/ais-websearch.js` from the T3 instance sync. A pod gets it from the ACP
relay (`ais __acp_relay opencode`), which writes it into the pod identity folder. It routes the built-in `websearch` tool to DonSeTch, so no provider form shows. Design, call path and measurements:
`docs/agents/opencode.md`, "Web search through DonSeTch".

### Out-of-band `agy` telemetry and quota ingest (mo-rjkhej)

Direct-OAuth `agy` instances report usage and quota snapshots out of band without proxying model traffic through AIS Gateway. Active `t3-gemini-pool` and `v1internal` inline proxy routes remain untouched in Phase 1.

- **Endpoints** (`src/gateway/admin-agy-telemetry.ts`, `src/gateway/agy-telemetry.ts`):
  - `POST /telemetry/agy/usage`: accepts one event or `{ events: [...] }` (max 200 events, 512 KiB body cap). Computes real vendor list cost via `estimateCostWarn("gemini", ...)`, attributes `project` from payload `project` or `X-AIS-Project`, and inserts atomically via `gateway_agy_telemetry_events` (migration `0087_agy_telemetry_ingest.sql`) so retries on `(identity, session_id, invocation_id)` never double-count `gateway_usage` or Prometheus metrics.
  - `POST /telemetry/agy/quota`: accepts `five_hour`/`seven_day` (or `weekly` / `windows[]`) snapshots from `agy usage --json`, normalises them to Gemini `PoolUsage`, and publishes them into `usage_readings` via `UsageSource.publishSnapshot`. `GET /limits?provider=gemini` and `GET /t3/quota?provider=gemini` include reported Gemini identities automatically.
- **Auth**: both routes accept `AIS_GATEWAY_ADMIN_TOKEN` or the scoped `AIS_GATEWAY_AGY_TELEMETRY_TOKEN` (which opens only these two `POST` routes and fails closed everywhere else).
- **CLI helper** (`src/cli/gateway/agy-telemetry.ts`):
  - `ais gateway agy-telemetry usage [--identity=<id>] [--session=<id>] [--project=<org/repo>] [--transcript=<path>] [--url=<admin-url>] [--token=<token>] [--timeout-ms=<ms>] [--quiet]`
  - `ais gateway agy-telemetry quota --identity=<id> [--file=<path>] [--url=<admin-url>] [--token=<token>] [--timeout-ms=<ms>] [--quiet]`
  - Uses a 3 s default timeout so `PostInvocation` hooks stay fast and non-blocking. Never logs secrets, prompt text, or model output.

