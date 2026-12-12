# Gateway OpenCode usage build

The AIS gateway image contains a dedicated OpenCode binary at
`/opt/ais/usage-opencode/bin/opencode`. Gateway usage consumers must invoke this
absolute path. The image keeps the binary off `PATH`.

The build uses the full source of [OpenCode PR #70283](https://github.com/anomalyco/opencode/pull/70283)
at commit `e6622724c0d94c13f4928ba7d2ae4c76ede4aa1e`. The archive SHA-256 is
`445baa79ad1a98636e57ee06a639c02575dcea3961851afae78eefe7f8747786`.
The image build stage pins Bun 1.4.4 by image digest.

`scripts/ci/build-usage-opencode.sh` checks the archive before extraction and
installs dependencies from the upstream lockfile with lifecycle scripts disabled.
It runs the upstream CLI build with the committed model snapshot and skips the
optional web UI and embedded ripgrep. The version embeds the full commit ID.
The upstream compiler embeds absolute build paths. Use the same build directory
to compare binary hashes. The image stage uses `/opencode-build`.

Image CI runs the packaged executable with an empty home and XDG profile, loopback
binding, a synthetic server password and container networking disabled. The real
server must return HTTP 200 and `data: null` from
`GET /api/experimental/usage/limits`. Its OpenAPI schema must expose the Google
usage fields on that response. This check requires no provider account or traffic.
