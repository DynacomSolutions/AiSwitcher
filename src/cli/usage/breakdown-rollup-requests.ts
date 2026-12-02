import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aisCacheDir } from "../../shared/ais-home.ts";

/** Where the per-identity daily rollups live: `<root>/<key>.json`, with coalesced refresh markers in `<root>/requests/`. */
export function breakdownRollupRoot(): string {
  return join(aisCacheDir(), "usage", "breakdown-daily");
}

export function breakdownRollupKey(tool: string, identityName: string, configDir: string): string {
  return createHash("sha256").update(`ais-breakdown-rollup-v1\0${tool}\0${identityName}\0${configDir}`).digest("hex");
}

export interface BreakdownRollupRequest {
  tool: string;
  identity: string;
}

function requestsDir(root: string): string {
  return join(root, "requests");
}

function requestId(tool: string, identity: string): string {
  return createHash("sha256").update(`ais-breakdown-rollup-request-v1\0${tool}\0${identity}`).digest("hex");
}

/** Marks one identity for a rollup refresh. Repeated calls coalesce into one tiny marker; this never reads history.
 * Returns true when it wrote a new marker. */
export function requestBreakdownRollup(tool: string, identity: string, root: string = breakdownRollupRoot()): boolean {
  mkdirSync(requestsDir(root), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(join(requestsDir(root), `${requestId(tool, identity)}.json`), JSON.stringify({ tool, identity }), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") return false;
    throw error;
  }
}

/** Source-dirty events name their partition `target:<tool>:<identity>`; other partitions have no rollup. */
export function requestBreakdownRollupFromPartition(partitionKey: string, root?: string): boolean {
  const match = /^target:([^:]+):(.+)$/u.exec(partitionKey);
  if (!match) return false;
  return requestBreakdownRollup(match[1]!, match[2]!, root);
}

/** Collector side: the marked identities. Markers stay until `clearBreakdownRollupRequest` says the target finished,
 * so a child that dies or stops part way does not lose a request. */
export function readBreakdownRollupRequests(root: string = breakdownRollupRoot()): BreakdownRollupRequest[] {
  const directory = requestsDir(root);
  let names: string[];
  try { names = readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.json$/u.test(name)); } catch { return []; }
  const found: BreakdownRollupRequest[] = [];
  for (const name of names) {
    const path = join(directory, name);
    let value: Partial<BreakdownRollupRequest> | undefined;
    try { value = JSON.parse(readFileSync(path, "utf8")) as Partial<BreakdownRollupRequest>; } catch { value = undefined; }
    if (typeof value?.tool === "string" && typeof value.identity === "string") found.push({ tool: value.tool, identity: value.identity });
    else { try { unlinkSync(path); } catch { /* damaged marker already gone */ } }
  }
  return found;
}

export function clearBreakdownRollupRequest(tool: string, identity: string, root: string = breakdownRollupRoot()): void {
  try { unlinkSync(join(requestsDir(root), `${requestId(tool, identity)}.json`)); } catch { /* none */ }
}
