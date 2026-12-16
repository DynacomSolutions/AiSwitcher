// Content audit of the built AIS console image (ais-console-image.yml), before any tag is pushed.
//
// The image is public, so it must hold no secret, credential, private hostname or private config.
// This gate proves that from the finished image, not from the Dockerfile:
// - the environment holds exactly the known runtime variables (no value is baked in that the
//   deployment should supply),
// - the image runs as a numeric non-root user,
// - the environment, labels and build history name no host, address, email or home path,
// - the layers hold nothing under the user-controlled paths except the known files, and no file
//   with a credential name anywhere in those paths.
// Usage: bun scripts/ci/console-image-audit.ts <OCI layout directory>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findDomains, findEmails, findHomePaths, findIps } from "../identifier-scan.ts";

/** Variables the image may set. Anything else (a token, a URL, a proxy, a key) fails the audit. */
export const ALLOWED_ENV = ["PATH", "HOME", "AIS_WEB_HOST", "AIS_WEB_PORT", "AIS_WEB_DIST"] as const;

/** Executables of the final stage (usr/local/bin). Nothing else may sit there. */
const LOCAL_BIN = new Set(["ais", "bun", "bunx", "kubectl"]);
const OPT_AIS_PATHS = new Set([
  "opt/ais", "opt/ais/scripts", "opt/ais/scripts/reconcile-usage-v3.ts",
  "opt/ais/usage-opencode", "opt/ais/usage-opencode/LICENSE",
  "opt/ais/usage-opencode/bin", "opt/ais/usage-opencode/bin/opencode",
]);

// Paths that the image builder controls. The Debian base owns the rest (etc, usr, var, lib).
const USER_ROOTS = ["home", "web", "usr/local", "root", "opt", "srv", "tmp", "app", "mnt"];

const CREDENTIAL_NAME = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /^\.(npmrc|netrc|pgpass|git-credentials|yarnrc|pypirc)$/,
  /^(\.credentials|credentials|auth|secrets?|kubeconfig)(\.json|\.ya?ml)?$/i,
];
const CREDENTIAL_DIR = new Set([".ssh", ".aws", ".kube", ".git", ".claude", ".codex", ".gnupg", ".docker", ".ais"]);

export function normalisePath(path: string): string {
  return path.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

/** The reason why a layer path is not allowed, or null. Debian base paths outside USER_ROOTS are not judged. */
export function pathViolation(raw: string): string | null {
  const path = normalisePath(raw);
  if (path === "" || path === ".") return null;
  const root = USER_ROOTS.find((candidate) => path === candidate || path.startsWith(`${candidate}/`));
  if (!root) return null;
  const parts = path.split("/");
  const name = parts[parts.length - 1]!;
  const inDist = path.startsWith("web/dist/");

  if (parts.some((part) => CREDENTIAL_DIR.has(part))) return `credential folder in the image: ${path}`;
  if (CREDENTIAL_NAME.some((pattern) => pattern.test(name)) && !inDist) return `credential-like file name: ${path}`;
  if (inDist && /^\.env/i.test(name)) return `credential-like file name: ${path}`;

  if (root === "home") {
    return /^home$|^home\/ais$|^home\/ais\/\.(bash_logout|bashrc|profile)$|^home\/ais\/\.local(\/bin(\/ais)?)?$/.test(path)
      ? null : `unexpected file in the home folder: ${path}`;
  }
  if (root === "web") {
    return /^web$|^web\/state$|^web\/dist(\/.*)?$/.test(path) ? null : `unexpected file under /web: ${path}`;
  }
  if (root === "usr/local") {
    // Debian and ca-certificates own some empty folders here; only the executables are judged.
    if (path.startsWith("usr/local/bin/") && parts.length === 4) {
      return LOCAL_BIN.has(name) ? null : `unexpected executable in /usr/local/bin: ${path}`;
    }
    return null;
  }
  if (root === "root") {
    return /^root$|^root\/\.(bashrc|profile)$/.test(path) ? null : `unexpected file in the root home: ${path}`;
  }
  if (root === "opt" && OPT_AIS_PATHS.has(path)) return null;
  // The other roots contain only their empty top-level directories.
  return parts.length > 1 ? `unexpected file under /${root}: ${path}` : null;
}

/** Findings for the image config: the environment, the user and the identifiers in metadata text. */
export function configViolations(config: {
  config?: { Env?: string[]; User?: string; Labels?: Record<string, string> };
  history?: { created_by?: string; comment?: string }[];
}): string[] {
  const found: string[] = [];
  const env = config.config?.Env ?? [];
  const names = env.map((entry) => entry.slice(0, entry.indexOf("=")));
  for (const name of names) {
    if (!(ALLOWED_ENV as readonly string[]).includes(name)) found.push(`unexpected environment variable baked into the image: ${name}`);
  }
  for (const name of ALLOWED_ENV) {
    if (name.startsWith("AIS_") && !names.includes(name)) found.push(`missing environment variable: ${name}`);
  }
  const user = config.config?.User ?? "";
  if (!/^[1-9][0-9]*(:[0-9]+)?$/.test(user)) found.push(`the image must run as a numeric non-root user, got "${user}"`);

  const text = [
    ...env,
    ...Object.entries(config.config?.Labels ?? {}).map(([key, value]) => `${key}=${value}`),
    ...(config.history ?? []).flatMap((entry) => [entry.created_by ?? "", entry.comment ?? ""]),
  ].join("\n");
  for (const [kind, hits] of [
    ["domain", findDomains(text)],
    ["address", findIps(text)],
    ["email", findEmails(text)],
    ["home path", findHomePaths(text)],
  ] as const) {
    for (const hit of hits) found.push(`${kind} in the image metadata: ${hit}`);
  }
  return found;
}

type Descriptor = { digest: string };

function blobPath(dir: string, digest: string): string {
  const [algorithm, hex] = digest.split(":");
  if (algorithm !== "sha256" || !/^[a-f0-9]{64}$/.test(hex ?? "")) throw new Error(`Unsupported digest "${digest}".`);
  return join(dir, "blobs", "sha256", hex!);
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

/** Audits an OCI layout directory with one image. Returns the findings and the listing lines for the record. */
export function auditOciLayout(dir: string): { violations: string[]; listing: string[]; digest: string } {
  if (!existsSync(join(dir, "index.json"))) throw new Error(`${dir} is not an OCI layout directory.`);
  const index = readJson<{ manifests: Descriptor[] }>(join(dir, "index.json"));
  if (index.manifests.length !== 1) throw new Error(`Expected one image in the layout, found ${index.manifests.length}.`);
  const digest = index.manifests[0]!.digest;
  const manifest = readJson<{ config: Descriptor; layers: Descriptor[] }>(blobPath(dir, digest));
  const violations = configViolations(readJson(blobPath(dir, manifest.config.digest)));
  const listing: string[] = [];
  for (const layer of manifest.layers) {
    const listed = Bun.spawnSync(["tar", "-tf", blobPath(dir, layer.digest)], { maxBuffer: 256 * 1024 * 1024 });
    if (listed.exitCode !== 0) throw new Error(`tar could not list layer ${layer.digest}: ${listed.stderr.toString().slice(0, 300)}`);
    let webDist = 0;
    for (const line of listed.stdout.toString().split("\n")) {
      if (line === "") continue;
      const path = normalisePath(line);
      const reason = pathViolation(path);
      if (reason) violations.push(reason);
      if (path.startsWith("web/dist/")) {
        webDist += 1;
      } else if (!line.endsWith("/") && USER_ROOTS.some((root) => path === root || path.startsWith(`${root}/`))) {
        listing.push(path);
      }
    }
    if (webDist > 0) listing.push(`web/dist/ (${webDist} entries)`);
  }
  return { violations: [...new Set(violations)], listing, digest };
}

if (import.meta.main) {
  const dir = Bun.argv[2];
  if (!dir) throw new Error("Usage: console-image-audit.ts <OCI layout directory>");
  const { violations, listing, digest } = auditOciLayout(dir);
  console.log(`Image ${digest}`);
  console.log("Files in the user-controlled paths (home, web, usr/local, root, opt, srv, tmp, app, mnt):");
  for (const line of listing) console.log(`  ${line}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const text = [`### Console image content audit`, `Image \`${digest}\``, "", "```", ...listing, "```", ""].join("\n");
    await Bun.write(summary, (await Bun.file(summary).text().catch(() => "")) + text);
  }
  if (violations.length > 0) {
    for (const violation of violations) console.error(`AUDIT FAILED: ${violation}`);
    process.exit(1);
  }
  console.log("Audit passed: no baked-in secret, credential, private host or private config.");
}
