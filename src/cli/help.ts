import { bold, cyan, dim } from "./colors.ts";
import { CliUsageError } from "./errors.ts";

/** One help node: a command group, or a subcommand of one. Single source for
 * `ais help`, `ais <group> help|--help|-h`, `ais help <group>` and
 * `ais <group> <sub> --help`. Keep it terse; long prose belongs in docs/. */
interface HelpNode {
  usage: string;
  desc: string;
  flags?: Array<[string, string]>;
  examples?: string[];
  subs?: Record<string, HelpNode>;
}

const TOOL = "--tool=<tool>";
const sub = (usage: string, desc: string): HelpNode => ({ usage, desc });

export const HELP: Record<string, HelpNode> = {
  version: { usage: "ais version", desc: "Print the installed version" },
  update: { usage: "ais update [--no-backup]", desc: "Re-download the latest ais and wrapper binaries (backs up tool configs first unless --no-backup)" },
  upgrade: { usage: "ais upgrade [--pins]", desc: "Install or upgrade every real CLI the shims need (--pins prints the provider CLI pins as JSON)" },
  identities: {
    usage: "ais identities [subcommand] [flags]",
    desc: "Manage identities",
    flags: [[TOOL, "claude|codex|grok|kimi|zai|pi|opencode; optional when the name is unique"]],
    examples: ["ais identities list --tool=claude", "ais identities create --tool=codex --name=work"],
    subs: {
      list: sub(`ais identities [list] [${TOOL}]`, "List identities (default)"),
      show: sub(`ais identities show <name> [${TOOL}]`, "Show one identity in full"),
      create: sub(`ais identities create ${TOOL} [--name=] [--api-key=]`, "Create one (prompts for anything omitted)"),
      update: sub(`ais identities update <name> ${TOOL} [--label=] [--api-key=]`, "Change label, description, configDir or key"),
      delete: sub(`ais identities delete <name> ${TOOL} --yes`, "Remove from the registry; configDir stays on disk"),
      retire: sub(`ais identities retire <name> [${TOOL}] [--yes]`, "Retire: never selected again, credentials deleted"),
      unretire: sub(`ais identities unretire <name> [${TOOL}]`, "Restore a retired identity (sign in again)"),
      "route-all-via-gateway": sub("ais identities route-all-via-gateway [--dry-run]", "Move each login the gateway holds into its member store, back up and replace it with the gateway entry"),
      "adopt-login": sub("ais identities adopt-login <claude|codex> <identity>", "Use the login already in the folder as the gateway's account for a routed identity (replaces the member store copy, old one backed up)"),
      "add-directory": sub(`ais identities add-directory <name> <pattern> ${TOOL}`, "Select this identity in a directory"),
      "remove-directory": sub(`ais identities remove-directory <name> <pattern> ${TOOL}`, "Drop a directory pattern"),
      "add-alias": sub(`ais identities add-alias <name> <alias> ${TOOL}`, "Add an alias"),
      "remove-alias": sub(`ais identities remove-alias <name> <alias> ${TOOL}`, "Remove an alias"),
      "chrome-overrides": sub(
        `ais identities chrome-overrides list|add|remove [${TOOL}] [--directories=a,b] [--target-identity=<name>] [<index>]`,
        "Per-directory Chrome identity overrides",
      ),
    },
  },
  usage: {
    usage: "ais usage [breakdown|service install|import-batch] [--identity=] [--tool=] [--json]",
    desc: "Token usage and cost, grouped by provider",
    flags: [
      ["--days=30", "breakdown window"],
      ["<tokscale args>", "anything else runs tokscale, e.g. `ais usage tui`"],
    ],
    examples: ["ais usage --json", "ais usage breakdown --days=7", "ais usage service install"],
    subs: {
      breakdown: sub("ais usage breakdown [identity] [--tool=] [--days=30] [--json]", "Per-tool-call breakdown"),
      service: sub("ais usage service install", "Install the bounded Linux user collector unit"),
      "import-batch": sub("ais usage import-batch <batch-manifest.json> [--dry-run] [--json]", "Keep sessions an older batch copy has and the current batch lost"),
    },
  },
  limits: {
    usage: "ais limits [identity] [--tool=] [--json|--watch|--cached|--compact]",
    desc: "Live 5h, weekly and monthly rate-limit use",
    flags: [
      ["--watch", "redraw every --interval=30 seconds"],
      ["--cached", "no live calls"],
      ["--compact", "one line each"],
    ],
    examples: ["ais limits --compact", "ais limits work --tool=claude --watch"],
  },
  auth: {
    usage: "ais auth <refresh|import|sync> [identity] [flags]",
    desc: "Credentials: renewal, import",
    examples: ["ais auth refresh work --tool=claude"],
    subs: {
      refresh: sub("ais auth refresh <identity> --tool=codex|claude|grok|kimi|opencode", "Renew credentials without re-login"),
      import: sub("ais auth import <pi-id> --tool=pi --claude=<id> [--codex= --grok= --kimi= --zai= --opencode-go]", "Merge provider credentials into a Pi identity"),
    },
  },
  gateway: {
    usage: "ais gateway serve|local|app|usage|usage-history|auto-reset|store|release|claude-proxy|claude-preload|t3-proxy|t3-telemetry|t3-models|t3-claude-sync|t3-usage|t3-acp|t3-instance|t3-instances|codex-home|transcript-ship|identity-tree-check|favourites-token|instances-token|pair ...",
    desc: "AI Gateway: token-authenticated proxy over AIS logins",
    subs: {
      serve: {
        usage: "ais gateway serve [--port=] [--admin-port=]",
        desc: "Run the proxy and admin API (env: AIS_GATEWAY_PORT, AIS_GATEWAY_ADMIN_PORT, AIS_GATEWAY_DATABASE_URL, AIS_GATEWAY_ADMIN_TOKEN; PostgreSQL credential store: AIS_GATEWAY_CREDENTIAL_STORE=pg, AIS_GATEWAY_STORE_KEY, AIS_GATEWAY_REPLICA_URL; session ingest routes: AIS_GATEWAY_SESSIONS_INGEST=1, AIS_GATEWAY_SESSIONS_TOKEN, AIS_GATEWAY_SESSIONS_FLUSH_GAP_SECONDS; session restore routes: AIS_GATEWAY_SESSIONS_RESTORE_TOKEN)",
        examples: ["AIS_GATEWAY_DATABASE_URL=postgres://... AIS_GATEWAY_ADMIN_TOKEN=... ais gateway serve"],
      },
      store: sub("ais gateway store import [--dry-run] | sync [--once] | prune --retired --tool=<tool> [--dry-run] | prune --backups [--days=<n>] [--dry-run] | setup --key-file=<path>", "import: the only command that reads host login files into the PostgreSQL credential store (the gateway and the host sync never create a row); copies this host's gateway logins, registries and heartbeat, first keeping every replaced row as a backup row; idempotent, a login is only replaced by a fresher one (env: AIS_GATEWAY_DATABASE_URL, AIS_GATEWAY_STORE_KEY). sync: keep this host's login files in step with the store (gateway refreshes written back, a changed host login pushed only when it is fresher than its row; it creates no row, run import for a new login); the profile-sync daemon runs it whenever the store key is set; it uses the gateway admin API and needs no database (env or ~/.secrets: AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN, AIS_GATEWAY_STORE_KEY or AIS_GATEWAY_STORE_KEY_FILE; the old direct path needs AIS_GATEWAY_STORE_DIRECT=1 and AIS_GATEWAY_STORE_DATABASE_URL). prune --retired --tool=<tool>: delete the store rows of identities that the registry of that tool no longer holds (tombstoned or unlisted, not a swap pool or pool account, not pinned by an active gateway app); needs direct database access and the admin API; refuses everything when the registry is missing, empty or unreadable or the app list cannot be read; --dry-run lists only. prune --backups: delete the import backup rows older than --days (default 30). setup: check the database URL (stdin) and key, and record them in ~/.secrets"),
      release: sub("ais gateway release <tool>/<identity> [--force]", "End the gateway's sticky ownership of one login on this host. Until then no host refresher renews a login the gateway ever named in its heartbeat, even when the heartbeat is stale. Refused while a fresh heartbeat still names the login, unless --force"),
      pair: sub("ais gateway pair [--gateway=<url>] [--label=<text>] [--lan-port=<n>] [--timeout=<seconds>] [--invert]", "Pair this machine with a gateway by QR code, with no setup on the gateway host. Without --gateway (LAN mode): listens on this machine's private LAN addresses only (RFC 1918 and fc00::/7), shows a QR code and waits for the console to push a grant sealed to this machine's key, then shows a 6-digit verification code from the received grant; type that code (or y) after you compare it with the console, and Enter alone refuses. A different existing AIS_GATEWAY_PROXY_URL needs an explicit y, and the old device binding is revoked when it is replaced. With --gateway=<url> (remote mode): asks the gateway for a pairing session, shows the QR code and code, and polls until the console approves. Saves AIS_GATEWAY_PROXY_URL and AIS_GATEWAY_DEVICE_TOKEN to ~/.secrets (mode 0600; no secret is printed). Timeout 30 to 600 s, default 300; --invert for a light terminal; AIS_GATEWAY_PAIR_ALLOW_CGNAT=1 also allows shared address space (RFC 6598)"),
      local: sub("ais gateway local [install|status]", "Host-local failover proxy on 127.0.0.1 (env: AIS_GATEWAY_LOCAL_PORT, AIS_GATEWAY_REMOTE_URL); also a CONNECT relay on 127.0.0.1:47132 that fails over across AIS_GATEWAY_CONNECT_UPSTREAMS (host:port list, ~/.secrets or env; port AIS_GATEWAY_CONNECT_LOCAL_PORT); install sets up the ais-gateway-local.service user unit"),
      app: sub(
        "ais gateway app add|update <name> --namespace=<ns> --provider=<p> [--style=anthropic|openai] (--pool | --identity=<id>) [--models=glob,glob] [--daily-tokens=N] [--reserve=100] [--consumer=<group>]; app list|show|rotate|revoke [<name>]",
        "Manage gateway apps; add and rotate write Secret ais-gateway-<app> and ~/.secrets (admin: AIS_GATEWAY_ADMIN_URL, AIS_GATEWAY_ADMIN_TOKEN, AIS_GATEWAY_PROXY_URL in ~/.secrets). Tokens: add makes a new app only and is refused on any existing name, a revoked one included; update changes no token; rotate mints a new token and the old tokens keep working for the overlap (default 24 h; admin API overlapHours 0 to 720, 0 cuts them off at once) and is refused on a revoked app; revoke is final, every token stops at once on every replica and the name can never be used again",
      ),
      usage: sub("ais gateway usage [sessions] [--app=] [--provider=] [--days=7] [--json]", "Tokens used per app. `usage sessions [--session=<id,id>] [--prefix=<text>] [--limit=50]` lists cost per session and account from the ledger: ESTIMATED cost, requests, failed requests, tool calls and errors. A task is a set of sessions chosen with --session or --prefix, and gets one total"),
      "auto-reset": sub("ais gateway auto-reset list [--json] | set pool <name> on|off [--provider <name>]", "Read or change automatic reset for the pools of every provider with a reset API (Codex and Claude) through the gateway admin API. It is a pool setting only. A provider without a reset API is listed as not supported."),
      "usage-history": sub("ais gateway usage-history import [--snapshot=<path>] [--zone=<IANA zone>] [--batch-size=500] [--dry-run] [--verify-only]", "Import the host usage history (per model all time, per day, per day tokens only) into the gateway database under the snapshot generation, skipping ais-gateway results, then print host against gateway per provider and identity; exits non-zero when a cost differs by more than $1 or tokens differ. Same generation is idempotent, a newer one adds rows, nothing is deleted. --dry-run prints the host figures only; --verify-only skips the import"),
      "claude-proxy": sub(
        "ais gateway claude-proxy <claude config dir>... [--url=<gateway-app-url>] [--check]",
        "Point Claude folders at the direct AIS gateway app, remove generic proxy settings and preserve user:profile; --check reports legacy proxy settings",
      ),
      "claude-preload": sub(
        "ais gateway claude-preload --print | --install[=<path>]",
        "Print the Claude account preload (.cjs), or write it to <path> (default ~/.ais/claude/account-preload.cjs), for a Claude process that runs without the ais launcher, such as a cluster agent pod; it redirects only the Claude profile and plan-usage reads to the gateway app",
      ),
      "t3-proxy": sub(
        "ais gateway t3-proxy [--proxy=<url>] [--ca=<path>] [--check] [--remove]",
        "Route api.anthropic.com (all paths), opencode.ai /zen/go/v1/usage and cli-chat-proxy.grok.com /v1/billing for the T3 Code server only (not its children) through the gateway CONNECT proxy so T3's account usage, reset credits, OpenCode Go usage and Grok billing come from the gateway (every other host is a plain tunnel): installs ~/.ais/t3/anthropic-proxy.cjs and sets NODE_OPTIONS (--require), AIS_T3_ANTHROPIC_PROXY and NODE_EXTRA_CA_CERTS in ~/.t3/service.env (T3CODE_HOME honoured; never HTTPS_PROXY); --check only reports, --remove undoes it; restart T3 to apply (never done here)",
      ),
      "t3-telemetry": sub(
        "ais gateway t3-telemetry [--check]",
        "Turn telemetry off for T3 Code and its agents: sets T3CODE_TELEMETRY_ENABLED=false, DISABLE_TELEMETRY=1, DISABLE_ERROR_REPORTING=1, DO_NOT_TRACK=1 and KIMI_DISABLE_TELEMETRY=1 in ~/.t3/service.env (T3 passes them to every child), and [analytics], [feedback] and [otel] opt-outs in the config.toml of every Codex home; T3 Claude homes get theirs from t3-claude-sync; the profile-sync daemon repairs the Codex keys and reports service.env drift every 10 minutes; --check writes nothing and fails on drift; restart T3 to apply (never done here)",
      ),
      "t3-models": sub(
        "ais gateway t3-models [--check]",
        "Make the model lists of the T3 Code gateway folders (~/.t3/gateway/*: kimi-code config.toml [models.*] blocks of a type=kimi provider, opencode.json provider models) equal to the gateway's GET <base>/models now; every other key stays; the profile-sync daemon does this every 10 minutes; --check only reports",
      ),
      "t3-claude-sync": sub(
        "ais gateway t3-claude-sync [--check|--update]",
        "Make every T3 Claude home (<T3 home>/gateway/pool-home and t3-claude-<id>) carry the full config and plugins of its source identity (the pool home maps to the swap pool, t3-claude-<id> to identity <id>): settings.json with all keys, enabled plugins, plugin configs, marketplaces and hooks, except the gateway auth and routing env keys, the attribution keys and the local-login claude-swap hook, which stay the home's own. a restricted identity never gets Jev, typesafe or telemetry plugins or hooks. Kimi and Z.ai homes (t3-claude-kimi-*, t3-claude-zai-*) map to the swap pool too, but keep their own model keys. A plugin version that differs from the source is drift: the repair installs the source version, and a home that is ahead tells you the source needs an update. The profile-sync daemon runs the check every 10 minutes and logs drift; --check only reports and fails on drift; --update first updates every marketplace and plugin in every Claude identity folder and T3 Claude home through the Claude CLI (restricted folders skip third-party senders), then repairs",
      ),
      "t3-usage": sub(
        "ais gateway t3-usage [--check]",
        "Give T3 Code's built-in OpenCode and Grok drivers a usage credential that is only the gateway app token: per T3 provider instance (settings.json providerInstances, T3CODE_HOME honoured, read only) writes <XDG_DATA_HOME>/opencode/auth.json (opencode-go entry) and adds opencode-go to disabled_providers in opencode.json, or writes <GROK_HOME>/auth.json (0600); reports Grok env that hides usage in T3; the profile-sync daemon does this every 10 minutes; --check writes nothing and fails when a file is out of date, failed or has a problem",
      ),
      "t3-acp": sub(
        "ais gateway t3-acp [--check] [--remove]",
        "Start T3 Code's ACP registry agents (kimi-code, grok-build, glm-acp-agent) and a ZCode ACP launcher behind the AIS relay, so a failed turn shows its reason in the thread and not an empty or generic failed turn: writes one launcher per agent to ~/.ais/t3/acp/ and sets it as the executable override of each provider instance in T3 Code's settings.json (backup kept; an instance with its own override is left alone). A ZCode instance (local source, launcher that exports ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) gets its own ~/.ais/t3/acp/zcode-<hash> launcher, which records its original launcher. When an agent process ends with a prompt open, the relay answers each open prompt with an error that says why (exit code or signal, last stderr lines). Sessions started after it use the relay. --check writes nothing and fails when something is not in place, or when the registry has a newer agent version than the one installed; --remove undoes it (a ZCode instance gets its original launcher back)",
      ),
      "t3-instance": sub(
        "ais gateway t3-instance <instance-id> --driver=claude|grok|opencode|pi --app=<gateway app> [--name=<name>|--display-name=<name>] [--provider=<slug>] [--models=a,b,...] [--source=<identity>|none] [--like=<claude instance id, binary path only>] [--binary=<path>] [--check] [--remove]",
        "Create or update one T3 Code provider instance whose folder (<T3 home>/gateway/<id>) holds only the gateway app token: writes the instance into T3's settings.json (backup kept, other instances untouched), and for claude the folder settings.json (a full copy of the source identity config with the gateway base URL, models and no generic proxy; the source is found by the instance id, or --source=<identity>, or --source=none for a kimi or zai home) and .credentials.json (a cached oauthAccount in the folder .claude.json that is not the gateway account is removed), for grok a launcher in ~/.ais/t3/grok/<id> that reads the token at start, plus the usage auth.json, for opencode the folder opencode.json (gateway provider) with environment OPENCODE_CONFIG_DIR and XDG_DATA_HOME set to the folder and the usage auth.json (opencode-go entry), for pi (Pi coding agent, --models required) the folder models.json (anthropic-messages provider at the gateway base URL, key read from the token file with !cat, so no token inside) and settings.json (default provider and model), and the PI_CODING_AGENT_DIR instance environment; --provider sets the pi provider slug (default: the app's provider from the gateway admin API, else the app name); says created, updated or current; --check writes nothing and fails on a difference; --remove drops the instance entry and leaves the folder",
      ),
      "t3-instances": sub(
        "ais gateway t3-instances sync [--check] [--flavour=host|pod] [--binary-dir=<dir>] [--token-dir=<dir>] [--gateway-dir=<dir>] [--only-missing]",
        "Read the gateway app list now (GET /apps) and make T3 Code's provider instances match it: every active pool or pin app of claude, codex, grok, kimi, opencode and zai gets an instance (<claude|codex>-pool, t3-<provider>-pool, t3-<provider>-<identity>, ACP drivers end in -acp), an instance of a revoked or removed app is dropped, and every other instance (your own, ZCode, usage-only) is left alone; settings.json backup kept; no list of pools is stored anywhere, so a new pool app shows on the next run; an app without a token in ~/.secrets is skipped; the profile-sync daemon runs it every 5 minutes; --check writes nothing and fails on a difference; with the admin token (a host) the list and the app tokens come from the admin API and ~/.secrets; with only AIS_GATEWAY_INSTANCES_TOKEN (a pod) the list and each app token (valid 7 days, renewed on every run) come from the gateway now; --gateway-dir (or AIS_T3_GATEWAY_DIR) names the folder of the instance homes; --flavour=pod and --token-dir read tokens from a mounted folder (one file per app) and use the pod's agent binaries; --only-missing leaves every existing instance as it is and only adds the missing ones and removes the ones whose app is gone",
      ),
      "transcript-ship": sub(
        "ais gateway transcript-ship",
        "Run the transcript shipper (its own DaemonSet, ais-transcript-ship). Reads the agent identity folders under AIS_TRANSCRIPT_ROOT read-only and ships every transcript, live and history, as append-only gzip parts to the HoardDB object store (AIS_TRANSCRIPT_STORE_URL, AIS_TRANSCRIPT_BUCKET, AIS_TRANSCRIPT_ACCESS_KEY_ID, AIS_TRANSCRIPT_SECRET_ACCESS_KEY), with an index in the gateway Postgres (AIS_GATEWAY_DATABASE_URL). AIS_TRANSCRIPT_NODE names the node. Serves GET /healthz and GET /metrics on AIS_TRANSCRIPT_HEALTH_PORT (default 9464). Never writes, renames or deletes a local file. Runs until SIGTERM",
      ),
      "identity-tree-check": sub(
        "ais gateway identity-tree-check [--root <path>] [--json]",
        "Scan the identity root on a Linux node as root. If --root is absent, use AIS_TRANSCRIPT_ROOT. The check fails if it cannot scan the root. Failing classes are vendor-refresh, mcp-oauth-present, credential-variant, credential-file-symlink, tool-dir-symlink, identity-dir-symlink, unreadable and unknown-oauth.",
      ),
      "favourites-token": sub(
        "ais gateway favourites-token",
        "Print the favourites-only token that is derived from the gateway admin token (env or ~/.secrets AIS_GATEWAY_ADMIN_TOKEN): HMAC-SHA256 of the admin token with the text ais-favourites-v1, as hex. The gateway accepts it on GET and POST /favourites only, so a T3 pod sidecar can run `ais t3 favourites sync` without the admin token (set it there as AIS_GATEWAY_FAVOURITES_TOKEN). It changes when the admin token changes. Seal the output into a Secret; the command prints nothing else",
      ),
      "instances-token": sub(
        "ais gateway instances-token",
        "Print the t3-instances token that is derived from the gateway admin token (env or ~/.secrets AIS_GATEWAY_ADMIN_TOKEN): HMAC-SHA256 of the admin token with a fixed text, as hex. Seal it into the Secret of a T3 pod as AIS_GATEWAY_INSTANCES_TOKEN. The gateway accepts it on GET /apps (names, namespace, provider, mode and target only) and on POST /apps/<app>/instance-token (the token that the instance uses for that app, same on every call, only for an active app in a namespace of AIS_GATEWAY_INSTANCES_NAMESPACES, default dev and agents; every read is logged). It cannot change an app, rotate or read other tokens, touch the credential store or favourites. It changes when the admin token changes. With it set, `ais gateway t3-instances sync` reads the list and every app token from the gateway, so no per-app token list is kept",
      ),
      "codex-home": sub(
        "ais gateway codex-home <codex home dir>... [--check]",
        "Set up Codex folders on the gateway so Codex and T3 Code show real usage limits: placeholder ChatGPT login (auth.json 0600, token from AIS_GATEWAY_APP_<APP>_TOKEN in ~/.secrets), chatgpt_base_url, requires_openai_auth; registers the folder in ~/.ais/gateway-codex-homes.json so app add/rotate refresh its token; --check only reports",
      ),
    },
  },
  t3: {
    usage: "ais t3 favourites sync [--once] [--t3-home=<dir>] [--metrics-listen=<host:port>] [--interval=<seconds>] [--origin=<label>]",
    desc: "T3 Code: keep model favourites in step with the AIS gateway",
    examples: ["ais t3 favourites sync --once", "AIS_GATEWAY_ADMIN_URL=<admin url> AIS_GATEWAY_ADMIN_TOKEN=<token> T3CODE_HOME=<dir> ais t3 favourites sync"],
    subs: {
      favourites: sub(
        "ais t3 favourites sync [--once] [--t3-home=<dir>] [--metrics-listen=<host:port>] [--interval=<seconds>] [--origin=<label>]",
        "Sync the model favourites of one T3 Code home with the AIS gateway list, in both directions, so a star in T3 shows in the Chrome side panel and the other way round. Changes only the favorites key of <T3 home>/userdata/settings.json (written next to the file and renamed, mode and owner kept); a favourite whose instance AIS does not manage is left alone. T3 reloads the file by itself. A removal in T3 is found by comparing with the last sync (kept in the AIS state folder). Env or ~/.secrets: AIS_GATEWAY_ADMIN_URL and AIS_GATEWAY_FAVOURITES_TOKEN (the favourites-only token from `ais gateway favourites-token`, preferred) or AIS_GATEWAY_ADMIN_TOKEN; T3CODE_HOME or --t3-home picks the home (default ~/.t3). --once runs one round and exits; without it the command follows the file (watch plus a slow poll, --interval seconds, default 60) and the gateway (a held request, updates in about 5 s), and the profile-sync daemon runs it for this host. --metrics-listen serves GET /metrics (pulls, pushes, writes, errors) for a scraper; the same counters go to the AIS state folder for the console /metrics. The pool instance of every tool maps to one fixed pool key (@pool), so no pool name is needed on hosts or in pods; --pool-names and AIS_T3_POOL_NAMES are ignored. A favourite of a usage-only instance (an id that ends in -usage) is never synced. --origin (or AIS_T3_FAVOURITES_ORIGIN) is a short label for pods that share one T3CODE_HOME path: it goes in the origin that the gateway keeps and in the home metric label",
      ),
    },
  },
  agents: {
    usage: "ais agents <list|get|create|update|delete|export> [args] [flags]",
    desc: "Manage shared portable agents for /voice and T3 threads",
    examples: [
      "ais agents list --team=game-designers",
      "ais agents get Ara --json",
      "ais agents create --name=Ara --team=game-designers --toolboxes=web,t3_read",
      "ais agents export --team=game-designers",
    ],
    subs: {
      list: sub("ais agents [list] [--team=<team>] [--tag=<tag>] [--q=<search>] [--json]", "List saved agents"),
      get: sub("ais agents get <id-or-name> [--json]", "Show one agent by ID or name"),
      create: sub(
        "ais agents create --name=<name> [--role=<role>] [--team=<team>] [--tags=a,b] [--provider=<grok|codex|gemini>] [--voice=<voice>] [--text-model=<model>] [--text-provider=<id>] [--prompt=<text>] [--toolboxes=a,b] [--file=<path>|--stdin] [--json]",
        "Create one agent, or a batch from a JSON file or standard input",
      ),
      update: sub(
        "ais agents update <id-or-name> [--name=] [--role=] [--team=] [--tags=a,b] [--provider=] [--voice=] [--text-model=] [--text-provider=] [--prompt=] [--toolboxes=a,b] [--json]",
        "Update an existing agent",
      ),
      delete: sub("ais agents delete <id-or-name> [--json]", "Delete a saved agent"),
      export: sub("ais agents export [--team=<team>] [--tag=<tag>]", "Export agents as an Ergon-portable JSON bundle"),
    },
  },
  browser: {
    usage: "ais browser approve|list|revoke|agent-token|extension|headers|mcp-config|codex-config|mcp|upload ...",
    desc: "AIS Browser: bind Chrome extensions to an identity or swap pool; agent tokens",
    examples: ["ais browser approve ABCD2345 --identity=work --name=work-chrome"],
    subs: {
      approve: sub("ais browser approve <code> (--identity=<id> | --pool=<pool>) [--provider=<provider>] [--name=<n>]", "Approve a pairing code shown by the extension and bind that profile to the target. With --provider the binding serves the agent tokens of that provider only (the same identity name under another provider is another identity). Without it the binding serves every provider that has the name"),
      list: sub("ais browser list [--json]", "List browser bindings"),
      revoke: sub("ais browser revoke <name>", "Revoke a browser binding and drop its connection"),
      "agent-token": sub(
        "ais browser agent-token <identity> [--tool=<provider>] [--revoke | --revoke-old]",
        "Mint one agent token per provider that has the identity (replacing the earlier token of that provider only); each is written to <configDir>/ais-browser-token (0600) in the registry folder of its own provider (claude, codex, kimi, grok, zai, opencode; --tool limits it to one) and to ~/.secrets as AIS_BROWSER_AGENT_<PROVIDER>__<IDENTITY>_TOKEN, never printed. A Gemini login has no folder: it gets the server token and ~/.secrets only. A mint without --tool also revokes the old shared token from before providers once every token is written; if a write fails it keeps that token and prints the --revoke-old command. --revoke-old revokes only that old token and its ~/.secrets key. --revoke removes the tokens of every provider, or of --tool only",
      ),
      extension: sub(
        "ais browser extension path | update [--from=<zip>]",
        "path prints the folder to Load unpacked (~/.ais/browser-extension); update installs the latest ais-browser-extension.zip release asset there atomically (gh, else GITHUB_TOKEN/GH_TOKEN), or --from=<zip> for a local file",
      ),
      headers: sub(
        "ais browser headers [--tool=<provider>] [--config-dir=<dir>] [--reveal]",
        "Prints the JSON headers (bearer token of the session's identity or pool member, session id, session name, chat id, pool) for the gateway MCP endpoint /browser/mcp. Claude runs it as headersHelper of the shared-skills plugin, Codex as http_headers_helper. Prints {} for a folder with no identity, a T3 folder of another provider, or no token. A tool reads only its own identity registry. Plain `ais browser headers` masks the bearer token (first 4 characters, then an ellipsis): use it to inspect. With --tool or --reveal it prints the real token: only the Claude and Codex helper entries use that form. Agents must never run the helper form or --reveal by hand",
      ),
      "mcp-config": sub(
        "ais browser mcp-config --tool=<provider>|all [<folder>...] [--check] [--remove] [--pod] [--token-file=<path>] [--gateway=<url>]",
        "Writes the ais-browser MCP server in the config file of each agent folder, in the shape its client reads: Codex and Grok config.toml block, OpenCode opencode.json, Kimi mcp.json, Z.ai crush.json, Gemini (agy) mcp_config.json. No token is written, except the 0600 agy file. Kimi, ZCode and glm ACP agents and Claude need no file (the relay or the plugin adds the server). A named folder must be a T3 instance folder of the tool or a config folder in its registry, else usage error (nothing is written). --tool=all applies each client to its own provider's folders only. Skips a file with its own ais-browser entry and a symlink. --check reports only, --remove deletes the entry, --pod is for agent pods (folders named, created when missing, token file from AIS_BROWSER_AGENT_TOKEN_FILE)",
      ),
      "codex-config": sub(
        "ais browser codex-config [<codex home>...] [--check] [--remove]",
        "The old name of `ais browser mcp-config --tool=codex`: it calls that command",
      ),
      upload: sub(
        "ais browser upload --session <id> [--label <name>] --tab <tabId> (--ref <ref> | --coordinate <x,y>) [--browser <name>] <paths...>",
        "Upload files from this machine to a page's file input through the gateway. The gateway MCP server cannot read your files, so its upload_file tool error names this command with the session id. Limits: 10 files, 10 MiB in total",
      ),
      mcp: sub("ais browser mcp", "Stdio MCP server exposing the browser tools (a fallback for a client that cannot reach the gateway endpoint /browser/mcp; launches no longer start it). It reads upload_file paths itself"),
    },
  },
  swap: {
    usage: "ais swap <claude|codex|kimi|pi|grok|opencode|zai> [subcommand]",
    desc: "Swap pools: switch a login between member accounts",
    examples: ["ais swap claude status", "ais swap claude next --if-limited"],
    subs: {
      status: sub("ais swap <tool> [status] [pool] [--json]", "Members, active marker, usage, allowed flag"),
      to: sub("ais swap <tool> to <account> [--pool=]", "Swap to a member"),
      next: sub("ais swap <tool> next [--if-limited] [--pool=]", "Swap to the member with most headroom"),
      "allow|disallow": sub("ais swap <tool> allow|disallow <account>", "Edit the allowed accounts"),
      auto: sub("ais swap <tool> auto on|off [--threshold=95]", "Automatic swap near the limit"),
      pool: sub("ais swap <tool> pool create <name> --accounts=a,b [--config-dir=]", "Create a pool identity (grok, opencode, zai: a record only, one account is enough; undo it with: ais identities delete <pool-name> --tool=<tool> --yes, then the gateway uses every login again; never retire it, that leaves no member)"),
      hook: sub("ais swap claude hook on|off [--pool=]", "Optional StopFailure rate-limit hook (claude only)"),
      usage: sub("ais swap <tool> usage [--json] [--scan]", "Per-member usage split (claude, codex); claude --json reads the collector snapshot, --scan forces a live scan"),
    },
  },
  "claude-swap": { usage: "ais claude-swap [subcommand]", desc: 'Alias of "ais swap claude"; see "ais swap help"' },
  sync: {
    usage: "ais sync <subcommand>",
    desc: "Merge and recover profiles over SSH or locally",
    examples: ["ais sync add my-host", "ais sync now --pull-only"],
    subs: {
      list: sub("ais sync list", "List sync hosts"),
      add: sub("ais sync add <ssh-host>", "Add an SSH-config alias"),
      remove: sub("ais sync remove <ssh-host>", "Remove a host"),
      now: sub("ais sync now [--pull-only|--push-only]", "Exchange now"),
      dedupe: sub("ais sync dedupe [--dry-run]", "Enforce or preview session deduplication"),
      recover: sub("ais sync recover [--dry-run]", "Restore histories kept by older conflict archives"),
    },
  },
  live: {
    usage: "ais live <net-check|apply-inbox --stdin|write-outbox>",
    desc: "Live image diagnostics, inbox and outbox",
    subs: {
      "net-check": sub("ais live net-check [--json] [--fresh]", "Check internet and local model readiness"),
      "apply-inbox": sub("ais live apply-inbox --stdin", "Apply a verified inbox tar from standard input"),
      "write-outbox": sub("ais live write-outbox", "Write a portable outbox tar to standard output"),
    },
  },
  statusline: { usage: "ais statusline [--wrap <command>]", desc: "Claude Code statusLine: run <command>, then print cached usage bars" },
  mcp: {
    usage: "ais mcp gateway [--config=<path>]",
    desc: "AIS MCP gateway: one stdio MCP server with tool_search, tool_call and tool_servers over every AIS MCP server",
    subs: {
      gateway: sub("ais mcp gateway [--config=<path>]", "Serve the gateway on stdio. The config (default ~/.ais/config/mcp-gateway.json, env AIS_MCP_GATEWAY_CONFIG) names the upstream stdio and http servers"),
    },
  },
  memory: {
    usage: "ais memory [show|path|init|edit|add] [--stdin]",
    desc: "Machine-local memory shared by every agent",
    subs: {
      show: sub("ais memory [show]", "Print the memory"),
      path: sub("ais memory path", "Print the file path"),
      init: sub("ais memory init", "Create the file"),
      edit: sub("ais memory edit", "Open in $VISUAL or $EDITOR"),
      add: sub("ais memory add <text...> | --stdin", "Append an entry"),
    },
  },
  doctor: { usage: "ais doctor [--identity=] [--tool=] [--json]", desc: "Probe each identity for a hung or stuck session" },
  resume: { usage: "ais resume [session-id] [--identity=] [--tool=] [--json]", desc: "Pick or resume a session started in this directory" },
  sessions: {
    usage: "ais sessions verify-host --node=<name> --config-dir=<dir> [--days=30] [--rows=<file>] [--strict] [--json] [--out=<file>]",
    desc: "Compare database session trees with host files",
    subs: {
      "verify-host": sub(
        "ais sessions verify-host --node=<name> --config-dir=<dir> [--config-dir=<dir> ...] [--days=30] [--rows=<file>] [--strict] [--json] [--out=<file>] | --print-sql",
        "Compare host session files with the database tree for one node (read-only). Exits 0 at 99.9% matched parity with 0 unexplained differences.",
      ),
    },
  },
  web: {
    usage: "ais web [start|stop|status|open] [--port=] [--foreground]",
    desc: "Local web console",
    subs: {
      start: sub("ais web start [--port=] [--foreground]", "Start the console"),
      stop: sub("ais web stop", "Stop it"),
      status: sub("ais web status", "Show state"),
      open: sub("ais web open", "Open it in a browser"),
    },
  },
  tui: { usage: "ais tui", desc: "Terminal dashboard on the local console API" },
  host: {
    usage: "ais host --stdio",
    desc: "Private framed transport endpoint for host-app sync",
  },
  launch: { usage: "ais launch", desc: "Pick a tool, then an identity or pool, and start it" },
  local: {
    usage: "ais local [list|start [name]] [--json]",
    desc: "Local models: list them, or start one",
    subs: {
      list: sub("ais local [list] [--json]", "List local models and the runner (default)"),
      start: sub("ais local start [name]", "Start a model (the only one when name is omitted)"),
    },
  },
  herdr: { usage: "ais herdr [--remote=<ssh-target>] [--raw] [--panel-width=42]", desc: "herdr beside an ais overview panel" },
  help: { usage: "ais help [command [subcommand]]", desc: "Show help; also `ais <command> help` or `--help`" },
};

function table(rows: Array<[string, string]>): string {
  const width = Math.max(...rows.map(([k]) => k.length));
  return rows.map(([k, d]) => `  ${cyan(k.padEnd(width))}  ${dim(d)}`).join("\n");
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}

/** The 3 closest names: prefix or substring matches rank first, then edit distance. */
function nearest(word: string, candidates: string[]): string {
  const score = (c: string): number => (c.startsWith(word) || c.includes(word) ? 0 : distance(word, c));
  return [...candidates].sort((a, b) => score(a) - score(b)).slice(0, 3).join(", ");
}

/** Resolve a help path (group, then optional subcommand) or throw a one-line error. */
function resolve(path: string[]): { node: HelpNode; title: string } {
  const [group, subName] = path;
  const node = group === undefined ? undefined : HELP[group];
  if (group === undefined || !node) {
    throw new CliUsageError(`Unknown command "${group}". Did you mean: ${nearest(group ?? "", Object.keys(HELP))}`);
  }
  if (subName === undefined) return { node, title: group };
  const leaf = node.subs && Object.hasOwn(node.subs, subName) ? node.subs[subName] : undefined;
  if (!leaf) {
    throw new CliUsageError(`Unknown ${group} subcommand "${subName}". Did you mean: ${nearest(subName, Object.keys(node.subs ?? {}))}`);
  }
  return { node: leaf, title: `${group} ${subName}` };
}

export function helpText(path: string[] = []): string {
  if (path.length === 0) {
    return [
      `${bold("ais")}: manage identities and AI CLI binaries`,
      "",
      bold("Usage:") + "  ais <command> [subcommand] [flags]",
      "        ais help <command>   (or: ais <command> help)",
      "",
      bold("Commands:"),
      table(Object.entries(HELP).map(([k, n]): [string, string] => [k, n.desc])),
    ].join("\n");
  }
  const { node } = resolve(path);
  const out = [`${bold("Usage:")} ${node.usage}`, node.desc];
  if (node.subs) out.push("", bold("Subcommands:"), table(Object.entries(node.subs).map(([k, n]): [string, string] => [k, n.desc])));
  if (node.flags) out.push("", bold("Flags:"), table(node.flags));
  if (node.examples) out.push("", bold("Examples:"), ...node.examples.map((e) => `  ${e}`));
  return out.join("\n");
}

/** Help path requested by argv, or undefined when argv is a normal command.
 * Handles: no args, `help [path]`, `-h`/`--help` anywhere before `--`, and
 * `<group> help`. */
export function helpRequest(argv: string[]): string[] | undefined {
  const end = argv.indexOf("--");
  const head = end === -1 ? argv : argv.slice(0, end);
  const words = head.filter((a) => !a.startsWith("-"));
  if (argv.length === 0) return [];
  if (words[0] === "help") return words.slice(1);
  // `ais usage --help` belongs to tokscale; only our own `breakdown` has ais help.
  if (words[0] && Object.hasOwn(HELP, words[0]) && words[1] === "help") return [words[0]];
  if (words[0] === "usage" && words[1] !== "breakdown") return undefined;
  if (head.includes("-h") || head.includes("--help")) return words;
  return undefined;
}
