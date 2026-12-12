/** Stamps the real AIS version into the extension manifest. */

/** Chrome accepts 1-4 dot-separated integers (0-65535) in `version`; a prerelease or build suffix goes in `version_name`. */
export function stampManifest(manifest: Record<string, unknown>, aisVersion: string): Record<string, unknown> {
  const m = /^(\d+(?:\.\d+){0,3})(?=$|[-+])/.exec(aisVersion.trim());
  if (!m || m[1]!.split(".").some((n) => Number(n) > 65535)) throw new Error(`Cannot derive a Chrome extension version from "${aisVersion}"`);
  const out: Record<string, unknown> = { ...manifest, version: m[1] };
  if (m[1] !== aisVersion.trim()) out.version_name = aisVersion.trim();
  else delete out.version_name;
  return out;
}

/** The version a build stamps: the release tag when one is planned (must be stable x.y.z), else the package.json version. */
export function resolveBuildVersion(releaseTag: string | undefined, packageVersion: string): string {
  const tag = releaseTag?.trim();
  if (!tag) return packageVersion;
  const m = /^v?(\d+\.\d+\.\d+)$/.exec(tag);
  if (!m) throw new Error(`AIS_EXTENSION_VERSION "${tag}" is not a stable vX.Y.Z release tag`);
  return m[1]!;
}

/** Checks a built manifest against the release tag. Returns an error text, or undefined when it matches. */
export function manifestMismatch(manifestVersion: unknown, releaseTag: string): string | undefined {
  const want = /^v?(\d+\.\d+\.\d+)$/.exec(releaseTag.trim())?.[1];
  if (!want) return `release tag "${releaseTag}" is not a stable vX.Y.Z tag`;
  return manifestVersion === want ? undefined : `manifest version ${String(manifestVersion)} does not match release tag ${releaseTag}`;
}
