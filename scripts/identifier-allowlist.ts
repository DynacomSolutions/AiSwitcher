// Single reviewed allowlist for scripts/identifier-scan.ts.
//
// Everything NOT listed here is blocked by default. Add an entry only with
// a one-line justification, and prefer leaving something out (letting the
// scanner block it) over a vague or "just in case" addition.
//
// Domains are matched as an exact apex match or as a subdomain of the
// listed apex (e.g. listing "kimi.com" also allows "api.kimi.com"). An entry
// marked `exact` matches that name only, never a subdomain: use it for a
// shared vendor apex (a cloud provider's) where only named hosts are wanted.

export interface AllowlistEntry {
  readonly domain: string;
  /** Match this exact name only, never a subdomain of it. */
  readonly exact?: boolean;
  readonly reason: string;
}

// RFC 2606 / RFC 6761 reserved names: guaranteed to never resolve to a real
// registration, so they are always safe as examples/fixtures/documentation.
export const RESERVED_DOMAINS: readonly AllowlistEntry[] = [
  { domain: "example.com", reason: "RFC 2606 reserved example domain" },
  { domain: "example.org", reason: "RFC 2606 reserved example domain" },
  { domain: "example.net", reason: "RFC 2606 reserved example domain" },
  { domain: "example", reason: "RFC 6761 reserved TLD" },
  { domain: "test", reason: "RFC 6761 reserved TLD" },
  { domain: "invalid", reason: "RFC 6761 reserved TLD" },
  { domain: "localhost", reason: "RFC 6761 reserved name, always loopback" },
];

// Genuine third-party public domains the code calls, or a fixed reference it
// needs, to function. Enumerated from the actual source: every entry below
// has at least one call site or normative reference in this repository.
export const VENDOR_DOMAINS: readonly AllowlistEntry[] = [
  { domain: "chromiumapp.org", reason: "Chrome-defined redirect host of chrome.identity.launchWebAuthFlow, validated by the console sign-in page (src/server/browser-authorize.ts)" },
  { domain: "github.com", reason: "org avatar images in the console Usage Repos tree (apps/web/src/lib/usage-org-tree.ts), release asset URLs and repo links (src/shared/release-assets.ts) and the connectivity probe (src/shared/connectivity.ts)" },
  { domain: "huggingface.co", reason: "pinned local model download host (apps/host/crates/core/src/model.rs)" },
  { domain: "hf.co", reason: "download redirect hosts used by huggingface.co for pinned model files (apps/host/crates/core/src/model.rs)" },
  { domain: "apache.org", reason: "normative address inside the verbatim Apache-2.0 text shown before model acceptance (apps/host/crates/core/src/model-catalogue.json)" },
  { domain: "githubusercontent.com", reason: "release asset download redirects accepted by the host app fetcher (apps/host/crates/core/src/fetch.rs)" },
  { domain: "npmjs.org", reason: "npm registry version check (src/cli/upgrade.ts)" },
  { domain: "googleapis.com", reason: "Grok CLI public build-artifact bucket (src/cli/upgrade.ts) and the pinned Antigravity CLI (agy) release tarball (src/cli/upgrade-agy.ts); Google OAuth token, userinfo and Code Assist hosts for the Google One AI (Antigravity) sign-in (src/identities/gemini-oauth.ts); Cloud Code API hosts (daily-cloudcode-pa, cloudcode-pa) of the Gemini gateway pass-through and quota read (src/gateway/gemini-wire.ts, test/gateway/gemini.test.ts); AI Code gRPC host (aicode.googleapis.com) for the Gemini Live WebSocket-to-gRPC bridge (src/gateway/gemini-live-bridge.ts); the Google hosts the CONNECT proxy blocks for the agy proxy user (www, play, oauth2) (src/gateway/usage-proxy.ts)" },
  { domain: "google.com", reason: "Google OAuth authorisation host accounts.google.com for the Google One AI (Antigravity) sign-in (src/identities/gemini-oauth.ts); synthetic VALIDATION_REQUIRED answers in test/gateway/gemini-limits.test.ts and test/gateway/gemini.test.ts" },
  { domain: "kimi.com", reason: "Kimi provider API and OAuth (src/cli/limits/kimi-limits.ts, src/identities/oauth-refresh.ts)" },
  { domain: "platform.kimi.ai", exact: true, reason: "Moonshot API list price source for Kimi K3.1 Pro (src/identities/model-pricing.ts)" },
  { domain: "chatgpt.com", reason: "Codex/OpenAI auth and rate-limit endpoint (src/cli/limits/codex-limits.ts, http.ts)" },
  { domain: "openai.com", reason: "OpenAI OAuth token endpoint (src/identities/oauth-refresh.ts)" },
  { domain: "claude.com", reason: "Anthropic platform/OAuth endpoint (src/identities/oauth-refresh.ts)" },
  { domain: "claude.ai", reason: "Anthropic's consumer product, referenced when distinguishing plan types (src/cli/limits/claude-limits.ts)" },
  { domain: "anthropic.com", reason: "Anthropic API: GET /api/oauth/usage for claude swap pool limits (src/identities/claude-usage-api.ts), plus OAuth context in src/identities/oauth-refresh.ts" },
  { domain: "x.ai", reason: "xAI (Grok) OAuth and installer domains (src/cli/upgrade.ts, oauth-refresh.ts)" },
  { domain: "grok.com", reason: "Grok CLI chat proxy upstream (src/gateway/providers/grok.ts)" },
  { domain: "api.cursor.com", exact: true, reason: "Grok Build (T3 cursor driver) REST catalog upstream for /v1/models and /v1/me (src/gateway/providers/grokbuild.ts)" },
  { domain: "api2.cursor.sh", exact: true, reason: "Grok Build (T3 cursor driver) ConnectRPC and API key exchange upstream (src/gateway/providers/grokbuild.ts, src/identities/grokbuild-key.ts)" },
  { domain: "z.ai", reason: "Zai provider API and docs (src/identities/zai-auth.ts, src/cli/limits/zai-limits.ts); the pinned ZCode release deb on the vendor CDN cdn-zcode.z.ai (src/cli/upgrade-zcode.ts)" },
  { domain: "api.subq.ai", reason: "SubQ provider API base (OpenAI-compatible /v1) the gateway forwards to (src/gateway/providers/subq.ts)" },
  { domain: "amazonaws.com", exact: true, reason: "the bare apex that is left when a source line names the Bedrock host as a template (bedrock-runtime.<region>.amazonaws.com in src/gateway/providers/bedrock.ts and docs/agents/gateway.md); it allows no other amazonaws.com host, only the hosts named below" },
  { domain: "bedrock-runtime.us-east-1.amazonaws.com", reason: "AWS Bedrock Runtime (native) endpoint of one region, a synthetic URL in test/gateway/bedrock.test.ts; the gateway builds the host from the stored region (src/gateway/providers/bedrock.ts)" },
  { domain: "bedrock-runtime.eu-central-1.amazonaws.com", reason: "AWS Bedrock Runtime (native) endpoint of one region, a synthetic URL in test/gateway/bedrock.test.ts; the gateway builds the host from the stored region (src/gateway/providers/bedrock.ts)" },
  { domain: "opencode.ai", reason: "OpenCode provider usage API (src/cli/limits/opencode-limits.ts)" },
  { domain: "models.dev", reason: "public model pricing/catalogue data source (src/identities/model-pricing.ts)" },
  { domain: "no-color.org", reason: "NO_COLOR convention this CLI implements, cited in a comment (src/cli/colors.ts)" },
  { domain: "tokscale.ai", reason: "upstream Tokscale Pi client logo URL preserved in the pinned v4.20.0 patch (vendor/tokscale/patches/v4.20.0-ais.patch)" },
  { domain: "k8s.io", reason: "official Kubernetes release download used by the image build (Dockerfile)" },
  { domain: "golang.org", reason: "Go module paths (golang.org/x/net, golang.org/x/text) bumped when building kubectl from source in the Dockerfile; not a network endpoint" },
  { domain: "kubernetes.io", reason: "well-known Kubernetes label-key namespace, e.g. kubernetes.io/hostname (k8s/deployment.yaml)" },
  { domain: "getambassador.io", reason: "Emissary-ingress Mapping API group used in apiVersion fields (k8s/*.yaml)" },
  { domain: "w3.org", reason: "SVG namespace URI required by the SVG spec, not a network endpoint (apps/web/index.html)" },
  { domain: "bigmodel.cn", reason: "Zhipu/Z.ai China-region API endpoint, alongside the global z.ai endpoint (AGENTS.md)" },
  { domain: "libc.so", reason: "file name of the Linux C library, passed to dlopen in src/gateway/transcripts/io-priority.ts; not a host and never contacted" },
  { domain: "archlinux.org", reason: "Arch Linux Archive and mirrors pinned by the live image build recipe (image/pins.env, image/build/bootstrap.sh)" },
  { domain: "pkgbuild.com", reason: "Arch Linux infrastructure hosts: official ISO mirror (geo.mirror), used as the first download host for the bootstrap tarball by the live image build (image/pins.env, image/build/bootstrap.sh)" },
  { domain: "seblu.net", reason: "history only: an early commit of the live image download fix named this Arch Linux Archive mirror (ala.seblu.net), which did not resolve from CI and is no longer used; the per-commit scan reads old commits with this list" },
  { domain: "apache.org", reason: "licence-only: the standard licence URL inside the unmodified herdr licence text shipped in the live image (image/archiso/airootfs/usr/share/licenses/herdr/LICENSE); never used as an endpoint" },
  { domain: "ghcr.io", reason: "GitHub container registry host of the public console image ghcr.io/dynacomsolutions/ais-console, pushed by .github/workflows/ais-console-image.yml with the job token" },
  { domain: "docker.io", reason: "CI only: registries.conf search registry so that buildah resolves the short base image names of the Dockerfile in .github/workflows/ais-console-image.yml" },
  { domain: "ubuntu.com", reason: "CI only: scripts/ci/apt-install.sh matches the runner's Ubuntu archive and security mirror URLs to swap them for a fallback mirror; never called by the product" },
  { domain: "kernel.org", reason: "CI only: scripts/ci/apt-install.sh falls back to the public Ubuntu mirror on mirrors.edge.kernel.org when the runner cannot resolve the Ubuntu archive hosts; never called by the product" },
  { domain: "command.run", reason: "engine event name in mods/ais-usage, not a host" },
  { domain: "process.run", reason: "engine event name in mods/ais-usage, not a host" },
  { domain: "chat.link", reason: "chat frame type name, not a host; covers chat frame type names repo-wide" },
];

// Not a domain/hostname (no TLD-shaped last label), so the scanner never
// flags it, but noted here for audit purposes since it names this
// repository's own owning organisation: src/shared/release-assets.ts's
// `REPO = "DynacomSolutions/AiSwitcher"` constant is this repo's own public
// github.com/<owner>/<repo> path, required for every release download
// (installer, `ais update`, the aistui self-heal) and already public since
// this file lives in that repo. Scoped to exactly that path; not a general
// exemption for the owning organisation's name elsewhere.

export const ALLOWED_DOMAINS: readonly AllowlistEntry[] = [...RESERVED_DOMAINS, ...VENDOR_DOMAINS];

// File-extension-shaped tokens that must never be treated as a TLD, because
// this repository's own source tree is full of them (import paths, doc
// references to other files, etc). Some of these ARE real ccTLDs/gTLDs
// (.ts = Trinidad & Tobago, .rs = Serbia) which is exactly why they would
// otherwise cause a flood of false positives on ordinary file references
// like "guard.ts" or "app.rs".
export const EXCLUDED_TLDS: ReadonlySet<string> = new Set([
  "ts", "tsx", "js", "jsx", "rs", "md", "json", "yaml", "yml", "toml",
  "lock", "sh", "py", "go", "rb", "css", "html", "svg", "png", "txt",
  "db", "gz", "jsonl", "wasm",
  "pt", // PyTorch voice-prompt checkpoint file extension used by PersonaPlex (e.g. NATF2.pt), not a host
  "app", // macOS .app bundle paths (/Applications/Codex.app), not a TLD in use here
  // These four ARE real gTLDs/ccTLDs (.name, .id = Indonesia, .at = Austria,
  // .info) but no vendor this project talks to uses one, and they are also
  // extremely common object-property/field names (`x.name`, `event.id`,
  // `array.at(i)`, `console.log(...).info`), so treating them as a TLD here
  // produces far more code-chain false positives than it ever catches.
  "name", "id", "at", "info",
  "email", // real gTLD, but also the `user.email`/`git config user.email` key literally used here
]);
