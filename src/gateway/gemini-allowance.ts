import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { GeminiState } from "./gemini-state.ts";

/**
 * When the plan allowance of the Google AI Ultra pool is back (owner rule, 20 Dec 2026).
 *
 * When Google omits the reset time, use the Ultra usage reader (OpenCode's own
 * `usage/limits` call, `opencode-ultra-usage.ts`), which gives `resetAt` of the allowance for one login. The pool is back when its FIRST
 * member is back, so the answer is the earliest reset, and only when EVERY member has a reset in the future: one member with no known
 * reset can be back at any time, so no time is named. Nothing is guessed. `undefined` means "reset unknown".
 */
export interface AllowanceResetInput {
  app: string;
  /** The pool members that Google refused in this request. */
  members: readonly string[];
  state: Pick<GeminiState, "allowanceReset" | "noteAllowanceReset">;
  /** The unwrapped usage source (the request-path wrapper drops slow Ultra readings). */
  source: {
    usageFor(provider: "gemini", identity: string): Promise<PoolUsage | undefined>;
    refreshUsage?(provider: "gemini", identity: string): Promise<void>;
  };
  now: () => number;
  /** The longest wait for one member's read. */
  readMs: number;
  signal?: AbortSignal;
}

const futureReset = (usage: PoolUsage | undefined, nowMs: number): number | undefined => {
  const at = usage?.geminiUltra?.resetAt;
  return typeof at === "number" && Number.isFinite(at) && at > nowMs ? at : undefined;
};

async function memberReset(input: AllowanceResetInput, member: string): Promise<number | undefined> {
  const remembered = input.state.allowanceReset(input.app, member, input.now());
  if (remembered !== undefined) return remembered;
  const cached = futureReset(await input.source.usageFor("gemini", member).catch(() => undefined), input.now());
  if (cached !== undefined) return cached;
  if (input.signal?.aborted) return undefined;
  if (input.source.refreshUsage) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), input.readMs); });
    let onAbort: (() => void) | undefined;
    const aborted = input.signal ? new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("aborted"));
      input.signal?.addEventListener("abort", onAbort, { once: true });
    }) : undefined;
    try {
      await Promise.race([input.source.refreshUsage("gemini", member), late, ...(aborted ? [aborted] : [])]);
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) input.signal?.removeEventListener("abort", onAbort);
    }
  }
  return futureReset(await input.source.usageFor("gemini", member).catch(() => undefined), input.now());
}

export async function ultraAllowanceReset(input: AllowanceResetInput): Promise<number | undefined> {
  if (input.members.length === 0) return undefined;
  const resets = await Promise.all(input.members.map((member) => memberReset(input, member)));
  let earliest: number | undefined;
  for (let i = 0; i < resets.length; i++) {
    const at = resets[i];
    if (at === undefined) return undefined;
    input.state.noteAllowanceReset(input.app, input.members[i] as string, at);
    if (earliest === undefined || at < earliest) earliest = at;
  }
  return earliest;
}
