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

const TAG = /^v?(\d+\.\d+\.\d+)(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

/** The version a build stamps: the release tag when one is planned (vX.Y.Z or a manual prerelease vX.Y.Z-rc.1), else the package.json version. */
export function resolveBuildVersion(releaseTag: string | undefined, packageVersion: string): string {
  const tag = releaseTag?.trim();
  if (!tag) return packageVersion;
  const m = TAG.exec(tag);
  if (!m) throw new Error(`AIS_EXTENSION_VERSION "${tag}" is not a vX.Y.Z or vX.Y.Z-prerelease release tag`);
  return `${m[1]}${m[2] ?? ""}`;
}

/** Checks a built manifest against the release tag. Returns an error text, or undefined when it matches.
 * A stable tag needs `version` = x.y.z and no `version_name`. A prerelease tag needs `version` = x.y.z AND `version_name` = the full
 * prerelease version, so a stable zip can never pass for a prerelease tag. */
export function manifestMismatch(manifest: { version?: unknown; version_name?: unknown }, releaseTag: string): string | undefined {
  const m = TAG.exec(releaseTag.trim());
  if (!m) return `release tag "${releaseTag}" is not a vX.Y.Z or vX.Y.Z-prerelease tag`;
  const wantName = m[2] ? `${m[1]}${m[2]}` : undefined;
  if (manifest.version !== m[1]) return `manifest version ${String(manifest.version)} does not match release tag ${releaseTag}`;
  if (manifest.version_name !== wantName) return `manifest version_name ${manifest.version_name === undefined ? "(none)" : String(manifest.version_name)} does not match release tag ${releaseTag}`;
  return undefined;
}
