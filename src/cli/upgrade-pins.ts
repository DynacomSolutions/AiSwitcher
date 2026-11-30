import { resolveRealBinary } from "../shared/resolve-binary.ts";
import { spawnCapturedBounded } from "../shared/exec.ts";
import { BinaryResolutionError } from "../identities/errors.ts";
import { buildPins, type CliPinsFile } from "./provider-clis.ts";
import { extractSemver } from "./upgrade.ts";

type Resolvable = Parameters<typeof resolveRealBinary>[0];

/** The version a binary reports, or null when it is not installed or prints none. */
async function installedVersion(binary: string): Promise<string | null> {
  try {
    const path = resolveRealBinary(binary as Resolvable);
    const probe = await spawnCapturedBounded(path, ["--version"], {}, 10_000);
    return probe.timedOut || probe.exitCode !== 0 ? null : (extractSemver(probe.stdout) ?? null);
  } catch (err) {
    if (err instanceof BinaryResolutionError) return null;
    return null;
  }
}

/**
 * `ais upgrade --pins`: the provider CLI pins as JSON on stdout (nothing else, exit 0). A `source` pin is fixed in this repository.
 * A `latest` CLI has no pin, so its row carries the version that is installed here: the cluster images follow it.
 */
export async function pinsWithInstalled(probe: (binary: string) => Promise<string | null> = installedVersion): Promise<CliPinsFile> {
  const file = buildPins();
  for (const rows of Object.values(file.providers)) {
    await Promise.all(
      rows.map(async (row) => {
        if (row.pin.kind === "latest") row.installed = await probe(row.binary);
      }),
    );
  }
  return file;
}

export async function runUpgradePins(): Promise<void> {
  process.stdout.write(`${JSON.stringify(await pinsWithInstalled(), null, 2)}\n`);
}
