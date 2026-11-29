import { constants } from "node:fs";
import { open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { sep } from "node:path";

/**
 * Safe read-only open of a transcript file. The listing saw a regular file at a path; between the listing and the open a
 * process could swap the file, or a parent folder, for a symlink or a FIFO. So the open:
 *  - uses `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (no write, no symlink at the last name, no hang on a FIFO),
 *  - takes `fstat` of the open descriptor and requires a regular file with the device and inode of the listing,
 *  - reads the real path of the open descriptor (`/proc/self/fd/<n>`, Linux) and requires it under the real root, which
 *    also catches a parent folder that became a symlink.
 * Any other result is a skip: the caller logs it and ships nothing from that path in this pass.
 */

export type UnsafeReason = "missing" | "symlink" | "not_regular" | "changed" | "outside_root" | "unreadable";

export class UnsafeFile extends Error {
  constructor(readonly reason: UnsafeReason) {
    super(`unsafe transcript file: ${reason}`);
    this.name = "UnsafeFile";
  }
}

export interface Listed {
  dev: bigint;
  ino: bigint;
}

export interface OpenedFile {
  fh: FileHandle;
  size: number;
  mtimeMs: number;
}

const FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const under = (real: string, root: string): boolean => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);

/** Opens `path` for reading under `root`, or throws `UnsafeFile`. The caller closes `fh`. */
export async function openTranscript(root: string, path: string, listed: Listed): Promise<OpenedFile> {
  let fh: FileHandle;
  try {
    fh = await open(path, FLAGS);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new UnsafeFile("missing");
    if (code === "ELOOP") throw new UnsafeFile("symlink");
    if (code === "ENXIO" || code === "EISDIR") throw new UnsafeFile("not_regular");
    throw new UnsafeFile("unreadable");
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile()) throw new UnsafeFile("not_regular");
    if (st.dev !== listed.dev || st.ino !== listed.ino) throw new UnsafeFile("changed");
    let real: string;
    try {
      // Linux: the kernel's own answer for what this descriptor points at.
      real = process.platform === "linux" ? await readlink(`/proc/self/fd/${fh.fd}`) : await realpath(path);
    } catch {
      throw new UnsafeFile("unreadable");
    }
    // A deleted file reads back as "<path> (deleted)": that is not under the root as a real file either.
    const realRoot = await realpath(root).catch(() => root);
    if (!under(real, realRoot)) throw new UnsafeFile("outside_root");
    return { fh, size: Number(st.size), mtimeMs: Number(st.mtimeMs) };
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
}
