import { dlopen, FFIType } from "bun:ffi";

/**
 * Low priority for the shipper: CPU nice 10 and the idle IO class (class 3, level 0), so it only reads when the disk is free. The history import reads
 * every transcript on the node, and agents on that node must not wait for it. Linux only. Any failure is ignored.
 */
/**
 * The library file name is a literal, and the identifier allowlist has one justified entry for it (`libc.so`). History
 * needs that entry: the scan reads every incoming commit with the allowlist. The deployment should also set the priority
 * in the container spec (small CPU request, low CPU limit, and the IO weight where the runtime has one), because this call
 * can fail, and a container may not allow it. Any failure is ignored.
 */
const LIBC = "libc.so.6";
const SYS_IOPRIO_SET: Record<string, number> = { x64: 251, arm64: 30 };
const IOPRIO_WHO_PROCESS = 1;
/** IOPRIO_CLASS_IDLE: the process gets disk time only when no other process wants it. */
const IOPRIO_CLASS_IDLE = 3;
const IOPRIO_CLASS_SHIFT = 13;

/** The `ioprio_set` value: class shifted by 13 bits, then the level (0 for the idle class). */
export const IOPRIO_IDLE_VALUE = (IOPRIO_CLASS_IDLE << IOPRIO_CLASS_SHIFT) | 0;

export function lowerPriority(): { nice: boolean; ioprio: boolean } {
  const out = { nice: false, ioprio: false };
  if (process.platform !== "linux") return out;
  try {
    const libc = dlopen(LIBC, {
      nice: { args: [FFIType.i32], returns: FFIType.i32 },
      syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
    });
    libc.symbols.nice(10);
    out.nice = true;
    const nr = SYS_IOPRIO_SET[process.arch];
    if (nr !== undefined) {
      const r = libc.symbols.syscall(BigInt(nr), BigInt(IOPRIO_WHO_PROCESS), 0n, BigInt(IOPRIO_IDLE_VALUE));
      out.ioprio = r === 0n;
    }
  } catch {
    // No libc binding: the shipper runs at normal priority.
  }
  return out;
}
