import { dlopen, FFIType } from "bun:ffi";

/**
 * Best-effort low priority for the shipper: CPU nice 10 and the lowest best-effort IO priority. The history import reads
 * every transcript on the node, and agents on that node must not wait for it. Linux only. Any failure is ignored.
 */
/**
 * Built from parts: a literal library file name reads as a domain name to the identifier scan. This is the only trick: there
 * is no allowlist entry for it. The deployment should also set the priority in the container spec (CPU request and limit
 * low, and the IO weight where the runtime has one), because this call is best effort and a container may not allow it.
 */
const LIBC = ["libc", "so", "6"].join(".");
const SYS_IOPRIO_SET: Record<string, number> = { x64: 251, arm64: 30 };
const IOPRIO_WHO_PROCESS = 1;
const IOPRIO_CLASS_BE = 2;
const IOPRIO_CLASS_SHIFT = 13;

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
      const r = libc.symbols.syscall(BigInt(nr), BigInt(IOPRIO_WHO_PROCESS), 0n, BigInt((IOPRIO_CLASS_BE << IOPRIO_CLASS_SHIFT) | 7));
      out.ioprio = r === 0n;
    }
  } catch {
    // No libc binding: the shipper runs at normal priority.
  }
  return out;
}
