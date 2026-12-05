import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANAGED_REAL_BIN_DIR } from "../shared/resolve-binary.ts";
import { spawnCaptured, type CapturedRunResult } from "../shared/exec.ts";
import { AGY_BINARY } from "../t3/instances/agy.ts";

/**
 * The Antigravity CLI (`agy`, closed source, one Go binary) runs the T3 Gemini entries (`agy acp`). It has no npm package, so
 * `ais upgrade` installs a PINNED release tarball and checks its SHA-256 before it unpacks anything. A new release needs a new pin
 * here (version, build id and checksum), reviewed in a pull request: the upgrade never follows "latest".
 *
 * The tarball holds one executable named `antigravity`. It is saved as `agy` in the managed bin folder (the same folder as the
 * other real CLIs). Only the platforms listed in AGY_RELEASE_BUILDS have a pin; any other platform fails with a clear reason.
 */
export const AGY_VERSION = "1.5.25";
const AGY_BUILD_ID = "4542227695927296";
const AGY_BASE_URL = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-${AGY_BUILD_ID}`;
/** The member of the tarball that holds the executable. */
export const AGY_ARCHIVE_MEMBER = "antigravity";

export interface AgyBuild {
  url: string;
  sha256: string;
  /** The checksum the cluster images carry (`AGY_SHA512`). When set, it is checked as well as the SHA-256. */
  sha512?: string;
}

export const AGY_RELEASE_BUILDS: Record<string, AgyBuild> = {
  "linux-x64": {
    url: `${AGY_BASE_URL}/linux-x64/cli_linux_x64.tar.gz`,
    sha256: "1b46028b579c9e14ddff352caa5d921a4e9c6bd81cdfa936ab4c48ec5c217210",
    sha512: "b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a",
  },
};

/** `linux-x64`, `darwin-arm64`, ... of this machine (the key of AGY_RELEASE_BUILDS). */
export function agyPlatformKey(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

export interface AgyInstallDeps {
  /** Downloads the archive. Throws on a network or HTTP error. */
  download(url: string): Promise<Uint8Array>;
  /** Unpacks `member` of the archive file into the (empty) folder. Gives the process result. */
  extract(archive: string, member: string, into: string): Promise<CapturedRunResult>;
  /** Folder the `agy` executable is saved in. Default: the managed real-binary folder. */
  binDir?: string;
  platformKey?: string;
}

/**
 * Downloads the pinned tarball, checks its SHA-256, unpacks the executable and saves it as `<binDir>/agy` (a temporary name, then
 * an atomic rename, so a failed run never leaves a half-written binary). Throws, with a reason for the status row, when the platform
 * has no pin, the download fails, the checksum differs (nothing is unpacked) or the archive does not hold the executable.
 * The caller re-probes `agy --version`: an exit code alone is not proof.
 */
export async function installAgyRelease(deps: AgyInstallDeps): Promise<CapturedRunResult> {
  const key = deps.platformKey ?? agyPlatformKey();
  const build = AGY_RELEASE_BUILDS[key];
  if (!build) throw new Error(`no pinned agy ${AGY_VERSION} build for ${key} (pinned: ${Object.keys(AGY_RELEASE_BUILDS).join(", ")})`);
  const bytes = await deps.download(build.url);
  const actual = sha256Hex(bytes);
  if (actual !== build.sha256) throw new Error(`agy ${AGY_VERSION} archive checksum mismatch (got sha256 ${actual.slice(0, 12)}..., pinned ${build.sha256.slice(0, 12)}...); nothing was unpacked`);
  if (build.sha512 !== undefined) {
    const actual512 = createHash("sha512").update(bytes).digest("hex");
    if (actual512 !== build.sha512) throw new Error(`agy ${AGY_VERSION} archive checksum mismatch (got sha512 ${actual512.slice(0, 12)}..., pinned ${build.sha512.slice(0, 12)}...); nothing was unpacked`);
  }
  const work = await mkdtemp(join(tmpdir(), "ais-agy-install."));
  try {
    const archive = join(work, "archive.tar.gz");
    const out = join(work, "out");
    await mkdir(out);
    await writeFile(archive, bytes, { mode: 0o600 });
    const result = await deps.extract(archive, AGY_ARCHIVE_MEMBER, out);
    if (result.exitCode !== 0) return result;
    const binDir = deps.binDir ?? MANAGED_REAL_BIN_DIR;
    await mkdir(binDir, { recursive: true });
    const staged = join(binDir, `.${AGY_BINARY}.${process.pid}.tmp`);
    try {
      await Bun.write(staged, Bun.file(join(out, AGY_ARCHIVE_MEMBER)));
      await chmod(staged, 0o755);
      await rename(staged, join(binDir, AGY_BINARY));
    } catch (err) {
      await rm(staged, { force: true });
      throw new Error(`agy archive has no usable ${AGY_ARCHIVE_MEMBER} executable (${err instanceof Error ? err.message : String(err)})`);
    }
    return result;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export const defaultAgyInstallDeps = (): AgyInstallDeps => ({
  download: async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`agy download failed: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  },
  // Only the named member is unpacked, into a folder this process just made. The archive path is data, never a command.
  extract: async (archive, member, into) => await spawnCaptured(Bun.which("tar") ?? "tar", ["-xzf", archive, "-C", into, member], {}),
});
