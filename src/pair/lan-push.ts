import { sameAck } from "./crypto.ts";
import { checkLanTarget, lanUrl, type LanPolicy } from "./lan-target.ts";
import type { SealedGrant } from "./crypto.ts";

/**
 * The reverse push: the gateway posts the sealed grant to the device that the QR names.
 * - The target is checked first (lan-target.ts) and the checked literal address is dialled, so there is no lookup to rebind.
 * - `redirect: "error"`: a redirect is a failure, never followed. One request per address, 3 s each, at most 4 addresses.
 * - The answer is read up to 1 KiB. It must be JSON `{ ok: true, ack }` with the device acknowledgement, which only the holder of
 *   the device key can compute. Anything else counts as `unreachable`.
 * - The result is only `ok` or `unreachable`: no status code, error text or address detail returns to the caller, so the push
 *   cannot be used to map a network.
 */

export const LAN_PUSH_TIMEOUT_MS = 3000;
export const LAN_PUSH_MAX_RESPONSE = 1024;

export type LanPushOutcome = "ok" | "unreachable";

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface LanPushInput {
  ips: readonly string[];
  port: number;
  policy: LanPolicy;
  nonce: string;
  sealed: SealedGrant;
  /** The acknowledgement the device must return. */
  expectedAck: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Reads at most `max` bytes; undefined when the body is longer. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    size += r.value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(r.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function pushOne(ip: string, port: number, body: string, expectedAck: string, doFetch: FetchLike, timeoutMs: number): Promise<boolean> {
  try {
    const res = await doFetch(lanUrl(ip, port), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return false;
    }
    const text = await readCapped(res, LAN_PUSH_MAX_RESPONSE);
    if (text === undefined) return false;
    const answer: unknown = JSON.parse(text);
    if (typeof answer !== "object" || answer === null) return false;
    const { ok, ack } = answer as { ok?: unknown; ack?: unknown };
    return ok === true && typeof ack === "string" && sameAck(expectedAck, ack);
  } catch {
    return false;
  }
}

export async function pushToDevice(input: LanPushInput): Promise<LanPushOutcome> {
  const target = checkLanTarget(input.ips, input.port, input.policy);
  if (!target.ok) return "unreachable";
  const doFetch: FetchLike = input.fetch ?? ((url, init) => fetch(url, init));
  const body = JSON.stringify({ v: 1, nonce: input.nonce, sealed: input.sealed });
  for (const ip of target.ips) {
    if (await pushOne(ip, target.port, body, input.expectedAck, doFetch, input.timeoutMs ?? LAN_PUSH_TIMEOUT_MS)) return "ok";
  }
  return "unreachable";
}
