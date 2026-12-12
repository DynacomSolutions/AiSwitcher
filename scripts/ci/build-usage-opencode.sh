#!/bin/sh
# Build the upstream CLI and server from the exact OpenCode PR #70283 source.
set -eu

commit=e6622724c0d94c13f4928ba7d2ae4c76ede4aa1e
archive_sha256=445baa79ad1a98636e57ee06a639c02575dcea3961851afae78eefe7f8747786
workdir=${1:?absolute path to a new build directory required}
output=${2:?absolute output file path required}
case "$workdir:$output" in
  /*:/*) ;;
  *) echo 'Build directory and output must use absolute paths' >&2; exit 1 ;;
esac

test "$(bun --version)" = 1.4.4
case "$(uname -sm)" in
  'Linux x86_64') target=linux-x64-baseline ;;
  'Linux aarch64') target=linux-arm64 ;;
  *) echo 'Unsupported platform for the gateway OpenCode build' >&2; exit 1 ;;
esac

mkdir "$workdir"
cd "$workdir"
mkdir src home tmp
curl --fail --silent --show-error --location --retry 3 \
  "https://github.com/anomalyco/opencode/archive/$commit.tar.gz" -o source.tar.gz
printf '%s  source.tar.gz\n' "$archive_sha256" | sha256sum --check
tar -xzf source.tar.gz -C src --strip-components=1

cd src
sha256sum bun.lock > ../lock.sha256
env -i PATH="$PATH" HOME="$workdir/home" TMPDIR="$workdir/tmp" \
  bun install --frozen-lockfile --ignore-scripts --network-concurrency=12
env -i PATH="$PATH" HOME="$workdir/home" TMPDIR="$workdir/tmp" \
  OPENCODE_CHANNEL=ais-usage OPENCODE_VERSION="0.0.0-ais-usage.$commit" OPENCODE_TARGET="$target" \
  bun run --cwd packages/cli script/build.ts --skip-install --skip-web-ui --skip-ripgrep
sha256sum --check ../lock.sha256
install -Dm755 "packages/cli/dist/cli-$target/bin/opencode" "$output"
install -m644 LICENSE "$(dirname "$output")/LICENSE"
