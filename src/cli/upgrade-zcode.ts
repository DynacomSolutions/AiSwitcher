import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { aisZcodeDir } from "../shared/ais-home.ts";
import { MANAGED_REAL_BIN_DIR } from "../shared/resolve-binary.ts";
import { spawnCaptured, type CapturedRunResult } from "../shared/exec.ts";

/**
 * The ZCode CLI (the Z.AI coding agent) runs the T3 Z.AI entries, behind the ZCode ACP server (`zcode-acp-server`, an npm package that
 * `upgrade.ts` installs at an exact pin). ZCode has no npm package, so `ais upgrade` installs a PINNED release of the vendor's Linux
 * deb and checks its SHA-512 before it unpacks anything. A new release needs a new pin here, reviewed in a pull request: the upgrade
 * never follows "latest". The cluster images take the same pins (`ais upgrade --pins`, docs/agents/upgrade.md).
 *
 * Only the `glm` folder of the deb (the bundled CLI `zcode.cjs`, run by Node) and the built-in provider table are kept. Layout:
 *   <~/.ais/zcode>/<ZCODE_APP_VERSION>/glm/zcode.cjs
 *   <~/.ais/zcode>/<ZCODE_APP_VERSION>/config/provider/zcode-builtin.json   (the ACP server finds it as ../config/provider of glm)
 * `zcode` in the managed bin folder is a small shell shim that runs the bundle with Node. The deb is read in TypeScript (it is an `ar`
 * archive), so the host needs no `ar`; the inner `data.tar.xz` is unpacked with `tar` (with xz support).
 */

/** The release version of the deb. The cluster image names it `ZCODE_VERSION`. */
export const ZCODE_APP_VERSION = "3.18.2";
/** What `zcode --version` prints for that release (the bundled CLI has its own version number). The row checks this. */
export const ZCODE_CLI_VERSION = "0.17.1";
/** The ACP bridge T3 talks to (npm), at an exact pin. `zcode-acp --version` prints the package version. */
export const ZCODE_ACP_SERVER_PACKAGE = "zcode-acp-server";
export const ZCODE_ACP_SERVER_VERSION = "0.88.1";

export const ZCODE_BINARY = "zcode";
export const ZCODE_ACP_BINARY = "zcode-acp";

export interface ZcodeBuild {
  url: string;
  sha512: string;
}

/** Only `linux-x64` has a pin: the other platforms fail with a clear reason, as agy does. */
export const ZCODE_RELEASE_BUILDS: Record<string, ZcodeBuild> = {
  "linux-x64": {
    url: `https://cdn-zcode.z.ai/zcode/electron/releases/${ZCODE_APP_VERSION}/linux-x64/ZCode-${ZCODE_APP_VERSION}-linux-x64.deb`,
    sha512: "6b0138b11007d533c186f2c65a8149c619f93f22f4262e247cc7f7f985bfc3506f19625a1386e21da060ed047f51935760fb583efb2e613772620632160c8cb3",
  },
};

/** The parts of the deb that are kept (paths inside `data.tar.xz`). */
export const ZCODE_DEB_MEMBERS = [
  "./opt/ZCode/resources/glm/zcode.cjs",
  "./opt/ZCode/resources/glm/packages",
  "./opt/ZCode/resources/glm/.node-bundle-meta.json",
  "./opt/ZCode/resources/config/provider/zcode-builtin.json",
] as const;
const DEB_PAYLOAD = "data.tar.xz";
const UNPACKED_ROOT = "opt/ZCode/resources";

export const zcodePlatformKey = (platform: string = process.platform, arch: string = process.arch): string => `${platform}-${arch}`;

/** Reads a file in chunks and gives its SHA-512 (the deb is over 200 MB: it is never held in memory). */
export async function sha512OfFile(path: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Copies one member of an `ar` archive (a deb) to a file. Only the plain GNU form that `dpkg-deb` writes is read: a member name
 * of 16 bytes at most, a decimal size, data padded to an even offset. Throws when the archive is not an `ar` file or lacks the member.
 */
export async function extractArMember(archive: string, name: string, to: string): Promise<void> {
  const file = Bun.file(archive);
  const total = file.size;
  const magic = new TextDecoder().decode(await file.slice(0, 8).arrayBuffer());
  if (magic !== "!<arch>\n") throw new Error("the deb is not an ar archive");
  let offset = 8;
  while (offset + 60 <= total) {
    const header = new TextDecoder().decode(await file.slice(offset, offset + 60).arrayBuffer());
    if (header.slice(58, 60) !== "`\n") throw new Error("the deb has a damaged ar header");
    const memberName = header.slice(0, 16).trim().replace(/\/$/, "");
    const size = Number.parseInt(header.slice(48, 58).trim(), 10);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("the deb has a damaged ar member size");
    const start = offset + 60;
    if (memberName === name) {
      if (start + size > total) throw new Error(`the deb member ${name} is cut short`);
      // Streamed: the payload of the real deb is over 200 MB. (A zero-size member has no byte range to read.)
      if (size === 0) await writeFile(to, "");
      else await pipeline(createReadStream(archive, { start, end: start + size - 1 }), createWriteStream(to));
      return;
    }
    offset = start + size + (size % 2);
  }
  throw new Error(`the deb has no ${name} member`);
}

export interface ZcodeInstallDeps {
  /** Downloads the url into the file (streamed). Throws on a network or HTTP error. */
  download(url: string, to: string): Promise<void>;
  /** Unpacks the named members of a tar.xz into the (empty) folder. Gives the process result. */
  extract(archive: string, members: readonly string[], into: string): Promise<CapturedRunResult>;
  /** Runs the capability check: Node with `node:sqlite` and `node:sea`. A non-zero exit means the CLI cannot run here. */
  checkNode(): Promise<CapturedRunResult>;
  /** The absolute path of node, written into the shim. */
  nodePath?: string;
  /** Folder the `zcode` shim is saved in. Default: the managed real-binary folder. */
  binDir?: string;
  /** Folder of the versioned bundles. Default: `~/.ais/zcode`. */
  rootDir?: string;
  platformKey?: string;
  /** Shows a warning. Default: `console.warn`. */
  warn?: (message: string) => void;
  /** The remove used to prune old version folders (a test makes it fail). Default: `fs.rm`. */
  removeFn?: (path: string, options: { recursive: boolean; force: boolean }) => Promise<void>;
  /** The host part of the temporary names. Default: the host name. A test sets another host to see that its entries stay. */
  hostTag?: string;
  /** The rename used for the two steps of the version swap (a test makes one fail). Default: `fs.rename`. */
  renameFn?: (from: string, to: string) => Promise<void>;
}

const VERSION_DIR = /^\d+\.\d+\.\d+$/;
const versionParts = (v: string): number[] => v.split(".").map((n) => Number.parseInt(n, 10));
/** Orders two `x.y.z` folder names, oldest first. */
export function compareZcodeVersions(a: string, b: string): number {
  const x = versionParts(a);
  const y = versionParts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The host part of the names a run writes in the shared zcode and bin folders. A host and a pod can share `~/.ais`, and a process id
 * means nothing across them: a pod pid can be a live or dead pid on the host. A name holds the host, and a run only judges
 * (and removes) the entries of its own host. Letters, digits and underscores only, so it never holds a dot or a hyphen. The readable
 * part alone is not unique (`a-b` and `a.b` both give `a_b`, and a long name is cut), so 8 hex characters of the SHA-256 of the raw
 * host name end the tag: `<readable>_<hash>`.
 */
export const zcodeHostTag = (host: string = hostname()): string => {
  const hash = createHash("sha256").update(host).digest("hex").slice(0, 8);
  return `${host.replace(/[^A-Za-z0-9_]+/g, "_").slice(0, 40) || "host"}_${hash}`;
};

/** The tag a version before the hash wrote for this host: the readable part only. `undefined` when the tag has no hash. */
const legacyTag = (tag: string): string | undefined => /^(.+)_[0-9a-f]{8}$/.exec(tag)?.[1];

/**
 * The tag and pid of a name made by this version, or by an older one. A name with no host (the oldest form) follows the pid rule alone.
 * A name with the readable part only (the form before the hash) counts as this host when it equals the readable part of the own tag:
 * that form cannot tell two such hosts apart, so it keeps the rule it always had.
 */
const owner = (tag: string | undefined, pid: string, ownTag: string): { pid: number; sameHost: boolean } => ({
  pid: Number(pid),
  sameHost: tag === undefined || tag === ownTag || (legacyTag(ownTag) !== undefined && tag === legacyTag(ownTag)),
});

/**
 * Removes what a crashed run left in the zcode folder `root` (only direct entries of it, matched by exact name patterns, never a glob
 * outside it): `.work-<host>-<pid>` folders and `.<version>.<host>.<pid>.tmp` staging entries whose pid is gone, `.*.tmp` entries with no readable
 * pid, and `.<version>.<host>.<pid>.old` folders (the install that a swap moved aside) of a dead pid. A `.old` folder comes back as its
 * version when that version is missing, because a crash between the two swap renames then left no install. An entry of another host is
 * never touched. Names from before the host part (`.work-<pid>`, `.<version>.<pid>.tmp`, `.<version>.<pid>.old`) follow the pid rule alone.
 */
export async function cleanStaleZcodeEntries(root: string, ownPid: number = process.pid, ownTag: string = zcodeHostTag()): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return;
  }
  const dead = (o: { pid: number; sameHost: boolean }): boolean => o.sameHost && o.pid !== ownPid && !pidAlive(o.pid);
  for (const entry of entries) {
    const path = join(root, entry);
    const work = /^\.work-(?:([A-Za-z0-9_]+)-)?(\d+)$/.exec(entry);
    if (work) {
      if (dead(owner(work[1], work[2]!, ownTag))) await rm(path, { recursive: true, force: true });
      continue;
    }
    // The version may be a pre-release (`3.19.0-rc.1`). With the host part the name ends in exactly two tokens, so the split is unambiguous.
    // A name from before the host part holds a plain version only: a pre-release there could not be told from a host.
    const aside = /^\.(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+?)?)\.([A-Za-z0-9_]+)\.(\d+)\.old$/.exec(entry) ?? /^\.(\d+\.\d+\.\d+)\.()(\d+)\.old$/.exec(entry);
    if (aside) {
      if (!dead(owner(aside[2] || undefined, aside[3]!, ownTag))) continue;
      if (entries.includes(aside[1]!)) await rm(path, { recursive: true, force: true });
      else await rename(path, join(root, aside[1]!)).catch(() => undefined);
      continue;
    }
    if (/^\..*\.tmp$/.test(entry)) {
      const named = /^\.\d+\.\d+\.\d+\.(?:([A-Za-z0-9_]+)\.)?(\d+)\.tmp$/.exec(entry);
      if (named === null || dead(owner(named[1], named[2]!, ownTag))) await rm(path, { recursive: true, force: true });
    }
  }
}

/**
 * Removes the shim staging files `.zcode.<host>.<pid>.tmp` (and the older `.zcode.<pid>.tmp`) that a crashed run left in the managed
 * bin folder, by the same rule: a dead pid of this host. Only those exact names, and never the `zcode` shim itself.
 */
export async function cleanStaleZcodeShims(binDir: string, ownPid: number = process.pid, ownTag: string = zcodeHostTag()): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(binDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const m = /^\.zcode\.(?:([A-Za-z0-9_]+)\.)?(\d+)\.tmp$/.exec(entry);
    if (!m) continue;
    const o = owner(m[1], m[2]!, ownTag);
    if (o.sameHost && o.pid !== ownPid && !pidAlive(o.pid)) await rm(join(binDir, entry), { force: true });
  }
}

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shim text: runs the bundle with Node, and gives the ACP server its built-in provider table unless the caller set one. */
export function zcodeShimText(bundleRoot: string, node: string): string {
  return [
    "#!/bin/sh",
    "# Written by `ais upgrade`; do not edit. Runs the pinned ZCode CLI bundle.",
    `NODE=${shQuote(node)}`,
    '[ -x "$NODE" ] || NODE=node',
    `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=\${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:-${shQuote(join(bundleRoot, "config", "provider", "zcode-builtin.json"))}}`,
    "export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
    `exec "$NODE" ${shQuote(join(bundleRoot, "glm", "zcode.cjs"))} "$@"`,
    "",
  ].join("\n");
}

const nonEmptyFile = async (path: string): Promise<boolean> => {
  try {
    const s = await stat(path);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
};

/**
 * Downloads the pinned deb, checks its SHA-512, unpacks the CLI bundle and writes the `zcode` shim (temporary names, then atomic
 * renames, so a failed run never leaves a half-written install). Throws, with a reason for the status row, when the platform has no
 * pin, Node cannot run the CLI, the download fails, the checksum differs (nothing is unpacked) or the deb does not hold the bundle.
 * The caller re-probes `zcode --version`: an exit code alone is not proof.
 */
export async function installZcodeRelease(deps: ZcodeInstallDeps): Promise<CapturedRunResult> {
  const key = deps.platformKey ?? zcodePlatformKey();
  const build = ZCODE_RELEASE_BUILDS[key];
  if (!build) throw new Error(`no pinned zcode ${ZCODE_APP_VERSION} build for ${key} (pinned: ${Object.keys(ZCODE_RELEASE_BUILDS).join(", ")})`);
  const node = await deps.checkNode().catch((): CapturedRunResult => ({ exitCode: 127, stdout: "", stderr: "node not found" }));
  if (node.exitCode !== 0) throw new Error("zcode needs Node.js with node:sqlite and node:sea (Node 22.13 or later) on PATH; install it first");
  const root = deps.rootDir ?? aisZcodeDir();
  const binDir = deps.binDir ?? MANAGED_REAL_BIN_DIR;
  await mkdir(root, { recursive: true });
  const tag = deps.hostTag ?? zcodeHostTag();
  await cleanStaleZcodeEntries(root, process.pid, tag);
  await cleanStaleZcodeShims(binDir, process.pid, tag);
  const swap = deps.renameFn ?? rename;
  const work = join(root, `.work-${tag}-${process.pid}`);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  try {
    const deb = join(work, "zcode.deb");
    await deps.download(build.url, deb);
    const actual = await sha512OfFile(deb);
    if (actual !== build.sha512) throw new Error(`zcode ${ZCODE_APP_VERSION} deb checksum mismatch (got sha512 ${actual.slice(0, 12)}..., pinned ${build.sha512.slice(0, 12)}...); nothing was unpacked`);
    const payload = join(work, DEB_PAYLOAD);
    await extractArMember(deb, DEB_PAYLOAD, payload);
    await rm(deb, { force: true });
    const out = join(work, "out");
    await mkdir(out);
    const result = await deps.extract(payload, ZCODE_DEB_MEMBERS, out);
    if (result.exitCode !== 0) return result;
    const resources = join(out, UNPACKED_ROOT);
    const staged = join(root, `.${ZCODE_APP_VERSION}.${tag}.${process.pid}.tmp`);
    await rm(staged, { recursive: true, force: true });
    await mkdir(staged);
    try {
      if (!(await nonEmptyFile(join(resources, "glm", "zcode.cjs"))) || !(await nonEmptyFile(join(resources, "config", "provider", "zcode-builtin.json")))) {
        throw new Error("the zcode deb holds no usable zcode.cjs or zcode-builtin.json");
      }
      await rename(join(resources, "glm"), join(staged, "glm"));
      await rename(join(resources, "config"), join(staged, "config"));
      const final = join(root, ZCODE_APP_VERSION);
      // Not atomic by one call, so in three steps: move the old folder aside, move the new one in, delete the old one. A failure
      // after the first step moves the old folder back, so the version folder is never left missing or half-written.
      const aside = join(root, `.${ZCODE_APP_VERSION}.${tag}.${process.pid}.old`);
      await rm(aside, { recursive: true, force: true });
      let movedAside = false;
      try {
        await swap(final, aside);
        movedAside = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      try {
        await swap(staged, final);
      } catch (err) {
        if (movedAside) await rename(aside, final);
        throw err;
      }
      if (movedAside) await rm(aside, { recursive: true, force: true });
      await mkdir(binDir, { recursive: true });
      const shim = join(binDir, `.${ZCODE_BINARY}.${tag}.${process.pid}.tmp`);
      try {
        await writeFile(shim, zcodeShimText(final, deps.nodePath ?? Bun.which("node") ?? "node"), { mode: 0o755 });
        await chmod(shim, 0o755);
        await rename(shim, join(binDir, ZCODE_BINARY));
      } catch (err) {
        await rm(shim, { force: true });
        throw err;
      }
      // A running session may still use the previous bundle: keep the current and the previous version, and delete older ones only.
      const older = (await readdir(root)).filter((e) => VERSION_DIR.test(e) && compareZcodeVersions(e, ZCODE_APP_VERSION) < 0).sort(compareZcodeVersions);
      // The install is good by now: a prune that fails (a folder in use, a permission error) is a warning, never a failed upgrade.
      for (const entry of older.slice(0, -1)) {
        try {
          await (deps.removeFn ?? rm)(join(root, entry), { recursive: true, force: true });
        } catch (err) {
          (deps.warn ?? console.warn)(`zcode ${ZCODE_APP_VERSION} is installed, but the old version folder ${entry} could not be removed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      await rm(staged, { recursive: true, force: true });
      throw err;
    }
    return result;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export const defaultZcodeInstallDeps = (): ZcodeInstallDeps => ({
  download: async (url, to) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(900_000) });
    if (!response.ok) throw new Error(`zcode download failed: HTTP ${response.status}`);
    await Bun.write(to, response);
  },
  // Only the named members are unpacked, into a folder this process just made. The archive path is data, never a command.
  extract: async (archive, members, into) => await spawnCaptured(Bun.which("tar") ?? "tar", ["-xJf", archive, "-C", into, ...members], {}),
  checkNode: async () => await spawnCaptured(Bun.which("node") ?? "node", ["-e", 'require("node:sqlite");require("node:sea")'], {}),
});
