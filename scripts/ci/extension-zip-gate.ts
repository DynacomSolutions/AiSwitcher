// Release gate: the final AIS Browser extension zip must carry the release tag as its manifest version.
// Usage: bun scripts/ci/extension-zip-gate.ts <zip> <tag>. Exits 1 on any mismatch, before anything is published.
import { manifestMismatch } from "../../apps/chrome-extension/stamp.ts";

export async function zipManifest(zip: string): Promise<{ version?: unknown; version_name?: unknown }> {
  const proc = Bun.spawn(["unzip", "-p", zip, "manifest.json"], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`cannot read manifest.json at the zip root: ${err.trim() || `exit ${code}`}`);
  return JSON.parse(out) as { version?: unknown; version_name?: unknown };
}

if (import.meta.main) {
  const [zip, tag] = process.argv.slice(2);
  if (!zip || !tag) {
    console.error("Usage: bun scripts/ci/extension-zip-gate.ts <zip> <tag>");
    process.exit(2);
  }
  try {
    const bad = manifestMismatch(await zipManifest(zip), tag);
    if (bad) {
      console.error(`extension zip gate failed: ${bad}`);
      process.exit(1);
    }
    console.log(`extension zip gate ok: ${zip} matches ${tag}`);
  } catch (e) {
    console.error(`extension zip gate failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
