# Release assets and aistui self-heal

Read before touching either release pipeline.

## Portable host releases

`host-app.yml` uses GitHub-hosted `macos-latest` arm64 and `ubuntu-latest`
x86_64 runners. Windows x86_64 is compiled, linted, packaged (NSIS installer
and portable zip) and test-built on `ubuntu-latest` with a pinned `cargo-xwin`
(`windows-build`); `windows-latest` only runs the resulting test executables
and the package launch smoke (`windows-test`, via `scripts/host/windows-tests.ts`).
Integration tests find their spawned binaries through `AIS_TEST_BIN_DIR`
because `CARGO_BIN_EXE_*` is baked in at compile time. It uses no schedules
or containers. PR selection follows `scripts/host/affected.ts`;
shared inputs, unknown changes, default-branch pushes and release calls run
the full suite. The always-running `gate` accepts intentional skips only
when selection is `skip`; failed, cancelled or unexpectedly skipped jobs fail.

`release-host-app.yml` runs on `host-v*` tags or manual dispatch with an
existing tag. The tag must equal `host-v` plus the host package version,
resolve to the exact workflow commit, and belong to `main` history. Full
production checks run again at that SHA. Bun, the native Tauri CLI and Cargo
inputs are pinned; builds use the lockfiles and the host Rust toolchain.
The image trust key is `image/release/minisign.pub`.
Unsigned development builds may use the explicit development placeholder;
production packages reject it.

Default permissions are `contents: read`. Only the draft-release creation
job receives `contents: write`. PR checks never receive signing secrets.
The signing job reads only these repository secret names:

- `DYNACOM_APPLE_DEVELOPER_ID_P12_BASE64`
- `DYNACOM_APPLE_DEVELOPER_ID_P12_PASSWORD`
- `DYNACOM_APPLE_ASC_KEY_P8_BASE64`
- `DYNACOM_APPLE_ASC_KEY_ID`
- `DYNACOM_APPLE_ASC_ISSUER_ID`

Missing credentials emit a notice, skip signing cleanly and prevent release
creation. An isolated temporary keychain holds the Developer ID certificate.
Passwords reach `security` through standard input; the notary account IDs
reach its credential prompt through a private terminal. Tool output containing
certificate or account details is suppressed. No credential value goes in
command arguments or release metadata.

Nested executables are signed before the application, with hardened runtime.
Only the Bun adapter needs the documented JIT entitlement. Notarisation must
return `Accepted`, then stapling, signature validation and Gatekeeper
assessment must pass. The final ZIP is created after stapling.

Assets are the macOS arm64 application ZIP, unsigned Windows x86_64 portable
ZIP, Linux x86_64 AppImage, per-platform dependency notices and `SHA256SUMS`.
Checksums cover the final signed and stapled bytes. Windows signing remains
deferred and WebView2 is required. The Linux privileged helper installation
is separate from its portable package.

The workflow creates a draft prerelease and downloads it afresh on all three
native runners to verify hashes, package contents and launch. Linux tests the
extracted read-only payload without FUSE; all targets use a fresh path with
spaces and non-ASCII characters. Keep the draft unpublished until those checks
and the real privilege/USB acceptance evidence in `host-app.md` pass.

## AIS console image (GHCR)

The AIS console and the AI Gateway run from one image. It builds here, in
`.github/workflows/ais-console-image.yml`, and publishes to
`ghcr.io/dynacomsolutions/ais-console`. Owner decision, 29 Nov 2026: the image
builds in this repository, not in the cluster repository. Read this section
before you change the workflow, the Dockerfile or the tags.

### What the image holds

The final image holds only these items. The audit gate (below) checks them on
every build.

- Debian slim base, with `util-linux`, `ca-certificates` and `libzstd1`.
- `/usr/local/bin/ais` (compiled from `src`), `bun`, `bunx` and `kubectl`.
- `/web/dist` (the built WebUI) and an empty `/web/state`.
- User `ais` (uid 1000) with `/home/ais/.local/bin/ais`.
- Five environment variables: `PATH`, `HOME`, `AIS_WEB_HOST`, `AIS_WEB_PORT` and `AIS_WEB_DIST`.

The image holds no secret, credential, token, private host or private config.
Source, scripts, `mods`, `apps/web` sources, `node_modules` and the Go toolchain
exist only in discarded build stages. Every tracked file that reaches those
stages already passes the identifier and secret scans (`bun run lint`).
All runtime configuration comes from the deployment, never from the image:
`AIS_WEB_ALLOWED_HOSTS`, `AIS_HOST_HOME`, `AIS_GATEWAY_ADMIN_URL`,
`AIS_GATEWAY_ADMIN_TOKEN`, the gateway store and key settings, the database
URL, and every credential. The cluster chart supplies them as values or
Secrets. The image needs nothing new from the chart for this change.

### Pipeline

All jobs run on GitHub-hosted `ubuntu-latest`. There is no schedule, no
self-hosted runner and no new secret. Docker is not used: `buildah` builds the
image (rootful, through `sudo`) and `skopeo` copies it.

1. `plan` (`scripts/ci/console-image-plan.ts`) decides what the event may push.
2. `build` exports the clean build context (the Dockerfile `COPY` set only),
   builds the image, exports it as an OCI layout, audits it and scans it.
3. `publish` is the only job with `packages: write`. It pushes the exact OCI
   layout that the audit and the scan read, so every tag has the scanned digest.
   The build job exports that digest as a job output. Publish fails when the
   downloaded layout has another digest, and it runs the audit again on the
   downloaded layout before it logs in.

The audit (`scripts/ci/console-image-audit.ts`) fails the build when the
environment has any other variable, when the user is root, when the metadata
names a host, address, email or home path, or when a layer holds a credential
file or an unexpected file in `home`, `web`, `usr/local`, `root`, `opt`, `srv`,
`tmp`, `app` or `mnt`. The Trivy scan fails on any fixable HIGH or CRITICAL
finding. Both run before any tag is pushed.

### Tags and rolls

| Tag | Set by | Rule |
| --- | --- | --- |
| `<full commit sha>` | a push to `main` that changes an image input, and every release | Immutable. An existing tag is kept. |
| `release` | a published stable CLI release (`vX.Y.Z`), or a manual run with `promote` | The only tag that the cluster follows. A prerelease or a draft never moves it. It never moves backwards (see below). |
| `vX.Y.Z` | a published CLI release | Immutable. Pushed last. |

A prerelease or a draft publishes the sha tag only: no `release` and no version tag.
A pull request builds, audits and scans, and pushes nothing. A push to `main`
never moves `release`, so only a release rolls the cluster. Releases of other
kinds (`live-v*`, `host-v*`) build no console image.

`release: published` starts the workflow. `release.yml` creates the release
with an app token, and GitHub starts workflows for app-token events (the job
token cannot). The tag commit must be on `main`, or the job fails. If a release
publishes and no run starts, run the workflow by hand on the tag:
`gh workflow run ais-console-image.yml --ref vX.Y.Z -f promote=true`.
An urgent fix needs no release: run it by hand on `main` with `promote` ticked.

Tag safety rules in the publish job:

- All non-PR runs of one commit share the group `ais-console-image-<sha>`. Every run
  that moves `release` also shares the publish group `ais-console-release-channel`.
  Neither group cancels a running job. GitHub keeps one pending run per group, so a
  third run replaces a pending one. If a release run shows as cancelled, run it again by
  hand on the tag with `promote`.
- Before it moves `release`, the job reads `org.opencontainers.image.revision` of the
  current `release` image. That commit must be an ancestor of the commit that moves it.
  Otherwise the job fails. Only a manual run with `promote` skips this check (a rollback
  or a first publish).
- Editing a prerelease into a stable release sends `released`, not `published`. The
  channel then does not move until you run the workflow by hand with `promote`.
- The job checks every existing immutable tag against the image before it pushes or moves
  anything. A mismatch fails the run with no change.
- An existing sha tag or version tag is never overwritten. If the sha tag exists with
  another digest than this run built (a repeat run builds a different image), the job
  keeps that digest, copies it to `release` and the version tag, and pushes no new digest.
  A version tag with a digest that differs from the commit image fails the job.
- Only "manifest unknown" or "name unknown" (the package does not exist yet) means that a
  tag is absent. Any other registry error fails the job.

### CI selection

`ci.yml` calls the workflow through its `console-image` job. `scripts/ci/affected.ts`
sets the `image` output from the Dockerfile `COPY` set plus `.bun-version` and the
workflow file. A change outside that set (docs, tests, the board, the host app, the live
image) skips the job. A version-only bump of `package.json` also skips it, because every
release rebuilds the image anyway. `ci-gate` needs the job and accepts a skip.
`test/ci/console-image.test.ts` keeps the exported context, the Dockerfile and the
selection equal.

### One-time owner step: make the package public

A new GHCR package is private, and no API changes that. After the first publish, open the
package settings for `ais-console` in the DynacomSolutions organisation and set the
visibility to Public. Until then the publish job warns "The package is not public yet", and
the cluster cannot pull the image without a credential. The image is safe to publish:
see "What the image holds". The label `org.opencontainers.image.source` links the package
to this repository, so later pushes with the job token keep working.

### Cluster side

The cluster chart (a separate repository) follows `ghcr.io/dynacomsolutions/ais-console:release`
through the Argo CD Image Updater, with the digest strategy. The cluster pulls GHCR directly, as
it does for other public GHCR images. It rolls with the readiness gate and the drain that the
gateway and console already have. This repository holds no cluster host name.
The cluster repository pins the first digest by hand (the first publish has no release to
follow). The pin must be a real `sha256:` digest of 64 hex digits. The gateway DaemonSet
rolls with `maxSurge: 0` and `maxUnavailable: 1`, so an invalid pin leaves a node without a
gateway (`InvalidImageName`). A policy check in that repository rejects any other value.

### Automatic CLI release start

A release PR ("chore(release): vX.Y.Z") only bumps `package.json` `version`.
`release.yml` starts by itself on a push to `main` that changes `package.json`.
Manual dispatch (input `tag`, optional `draft` and `prerelease`) stays as it was.

The first job, `plan` (`scripts/ci/release-plan.ts`), decides. Every other job
needs it and skips when it says no, so a stopped run is green with no release.
An automatic release starts only when all of these hold:

- The version is stable `X.Y.Z` (no prerelease or build suffix).
- It is higher than the version in the commit before the push.
- Tag `vX.Y.Z` and release `vX.Y.Z` do not exist.
- The commit is an ancestor of `origin/main`.

The release is never a draft and never a prerelease. It uses the same jobs and the
same app token as a manual run, so `release: published` still starts
`ais-console-image.yml` and the cluster follows the `release` tag as before.
A failed run does not retry itself, and a re-run stops at the plan once the tag
exists. Start it again by hand with `gh workflow run release.yml -f tag=vX.Y.Z`;
delete a partial release first.

## CLI release history

### Live image releases

The live image build runs only by hand (`workflow_dispatch` on `live-image.yml`) or
for a `live-v*` tag. It does not run on pull requests or pushes to `main`.
A manual run builds and boot-checks the test image. Tick `release` to add the production image.

`release-live-image.yml` accepts only raw `live-v*` tags. It calls the shared
`live-image.yml` workflow with `release: true`, which builds the CI test image
and a separate production image without test-only packages, then boots
both flavours under BIOS and UEFI. The release job checks that the tag commit
is on `main`, writes the exact `ais-live.img` SHA256 manifest and signs it when
`MINISIGN_SECRET_KEY` is configured. `MINISIGN_PASSWORD` is required for a
password-protected key and may be empty only for an unencrypted key. Without
the key, the signing and publish path reports a notice and skips. The
minisign public key is `image/release/minisign.pub`. Live releases are marked
non-latest so they do not change the CLI release selected by `ais update`,
which uses GitHub's latest-release lookup.

The host app is not part of this release. The asset name `ais-live.img` is an
assumed host input contract. `image/docs/drive-identity.md` specifies
partitioning, but does not define release asset names.

### aistui ships in releases; `ais tui`/`ais herdr` self-heal (2026-09-15)

- release.yml builds the Rust TUI alongside the bun binaries:
  `aistui-darwin-arm64`/`aistui-darwin-x64` (aarch64-apple-darwin and
  x86_64-apple-darwin, requiring appropriate GitHub-hosted macOS runners),
  `aistui-linux-x64` (x86_64-unknown-linux-gnu on ubuntu) and
  `aistui-linux-arm64` (aarch64-unknown-linux-gnu via `cross`, the pinned
  container toolchain from the historical CLI pipeline). This is historical
  context, not an allowed host-app build path. Same
  `<tool>-<platform>` asset convention the installer downloads by.
- The installer binary fetches `aistui-<platform>` during fresh installs. It
  is the one tolerated failure: releases older than aistui have no such
  asset, so a miss is a warning, never an install error.
- First `ais tui` / `ais herdr` on a machine without the binary self-heals
  (shared/aistui-bin.ts `ensureAistuiBinary()`): download `aistui-<platform>`
  from the release matching the RUNNING ais (`v<pkg.version>`; latest release
  as fallback when that tag predates aistui), install atomically into
  `~/.local/bin/aistui` (temp file, chmod 755, rename, destination symlink
  never followed), then launch. ONE attempt per tag per invocation, no retry
  loop; if the download fails the historical not-found error returns with
  the reason attached.
- Resolution order is unchanged: `AIS_TUI_BIN` > `~/.local/bin/aistui` >
  dev cargo checkout (`apps/tui/target/release/aistui`). Dev checkouts never
  download. `ais update` refreshes an already-installed aistui like every
  other managed binary (and never installs a first copy itself).
- `bun run install:shims` (scripts/install.ts) still installs dist/ binaries
  only: aistui is a Rust artifact, not a bun compile output, so dev machines
  get it via `cargo build --release` in apps/tui (or the self-heal above).

