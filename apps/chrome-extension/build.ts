import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { resolveBuildVersion, stampManifest } from "./stamp.ts";

const root = import.meta.dir;
// Optional output directory (the e2e builds into its own per-run directory).
const dist = process.argv[2] ?? join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// The content script is injected as a classic script, so it is bundled as an IIFE.
const entries = [
  ["src/background/index.ts", "background", "esm"],
  ["src/sidepanel/sidepanel.ts", "sidepanel", "esm"],
  ["src/sidepanel/request.ts", "request", "esm"],
  ["src/content/index.ts", "content", "iife"],
] as const;
for (const [entry, name, format] of entries) {
  const result = await Bun.build({ entrypoints: [join(root, entry)], outdir: dist, target: "browser", format, naming: `${name}.js`, define: { AIS_E2E: process.env.AIS_E2E === "1" ? "true" : "false" } });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}
// A release build stamps the planned release tag (AIS_EXTENSION_VERSION, "v0.5.272" or "0.5.272"), never the root
// package.json, which can lag behind the tag. A local build has no tag and keeps the package.json version.
const aisVersion = resolveBuildVersion(process.env.AIS_EXTENSION_VERSION, (await Bun.file(join(root, "../../package.json")).json() as { version: string }).version);
const manifest = stampManifest(await Bun.file(join(root, "manifest.json")).json() as Record<string, unknown>, aisVersion);
await Bun.write(join(dist, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await cp(join(root, "src/sidepanel/sidepanel.html"), join(dist, "sidepanel.html"));
await cp(join(root, "src/sidepanel/request.html"), join(dist, "request.html"));
await cp(join(root, "src/sidepanel/sidepanel.css"), join(dist, "sidepanel.css"));
await cp(join(root, "icons"), join(dist, "icons"), { recursive: true });
console.log(`Built ${process.argv[2] ?? "apps/chrome-extension/dist"}`);
