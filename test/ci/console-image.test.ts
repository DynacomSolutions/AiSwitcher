import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ALLOWED_ENV, auditOciLayout, configViolations, pathViolation } from "../../scripts/ci/console-image-audit.ts";
import { selectChanges } from "../../scripts/ci/affected.ts";
import { planConsoleImage, type PlanInput } from "../../scripts/ci/console-image-plan.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const base: PlanInput = { event: "push", refType: "branch", refName: "main", sha: SHA, releaseTag: "", promote: false, prerelease: false, draft: false };
const plan = (over: Partial<PlanInput>) => planConsoleImage({ ...base, ...over });

describe("console image plan", () => {
  test("a pull request builds and pushes nothing", () => {
    const result = plan({ event: "pull_request", refType: "branch", refName: "42/merge" });
    expect(result).toMatchObject({ build: true, push: false, tags: [] });
  });
  test("a push to main publishes the sha tag only, never the release channel", () => {
    expect(plan({})).toMatchObject({ build: true, push: true, tags: [SHA] });
  });
  test("a push to another branch does not publish", () => {
    expect(plan({ refName: "feature" })).toMatchObject({ build: true, push: false, tags: [] });
  });
  test("a CLI release publishes the sha, the release channel and the version", () => {
    const result = plan({ event: "release", refType: "tag", refName: "v0.5.135", releaseTag: "v0.5.135" });
    expect(result).toMatchObject({ build: true, push: true, tags: [SHA, "release", "v0.5.135"] });
  });
  test("a prerelease or a draft publishes the sha tag only and never moves the channel or the version", () => {
    for (const flags of [{ prerelease: true }, { draft: true }, { prerelease: true, draft: true }]) {
      const result = plan({ event: "release", refType: "tag", refName: "v0.5.136", releaseTag: "v0.5.136", ...flags });
      expect(result).toMatchObject({ build: true, push: true, tags: [SHA], movesRelease: false, manualPromote: false });
    }
  });
  test("movesRelease and manualPromote mark exactly the runs that touch the channel", () => {
    const release = plan({ event: "release", refType: "tag", refName: "v0.5.135", releaseTag: "v0.5.135" });
    expect(release).toMatchObject({ movesRelease: true, manualPromote: false });
    expect(plan({})).toMatchObject({ movesRelease: false, manualPromote: false });
    expect(plan({ event: "workflow_dispatch" })).toMatchObject({ movesRelease: false, manualPromote: false });
    expect(plan({ event: "workflow_dispatch", promote: true })).toMatchObject({ movesRelease: true, manualPromote: true });
    expect(plan({ event: "pull_request", refName: "1/merge" })).toMatchObject({ movesRelease: false, manualPromote: false });
  });
  test("other releases (live image, host app) build no console image", () => {
    for (const releaseTag of ["live-v1.2.3", "host-v0.1.0", "v1.2", "v1.2.3-rc1", "0.5.135", ""]) {
      expect(plan({ event: "release", refType: "tag", refName: releaseTag, releaseTag })).toMatchObject({ build: false, push: false, tags: [] });
    }
  });
  test("a manual run on main publishes the sha tag and promotes only when asked", () => {
    expect(plan({ event: "workflow_dispatch" }).tags).toEqual([SHA]);
    expect(plan({ event: "workflow_dispatch", promote: true }).tags).toEqual([SHA, "release"]);
  });
  test("a manual run on a version tag promotes the release channel and the version", () => {
    const input = { event: "workflow_dispatch", refType: "tag", refName: "v0.5.135" };
    expect(plan(input).tags).toEqual([SHA]);
    expect(plan({ ...input, promote: true }).tags).toEqual([SHA, "release", "v0.5.135"]);
  });
  test("a branch other than main or a non-version tag can never promote", () => {
    expect(() => plan({ event: "workflow_dispatch", refName: "feature", promote: true })).toThrow();
    expect(() => plan({ event: "workflow_dispatch", refType: "tag", refName: "live-v1.0.0", promote: true })).toThrow();
    expect(plan({ event: "workflow_dispatch", refName: "feature" })).toMatchObject({ build: true, push: false });
  });
  test("pull requests and pushes never promote", () => {
    expect(() => plan({ event: "pull_request", promote: true })).toThrow();
    expect(() => plan({ promote: true })).toThrow();
  });
  test("an unknown event or a short commit id is an error", () => {
    expect(() => plan({ event: "schedule" })).toThrow();
    expect(() => plan({ sha: "abc123" })).toThrow();
  });
  test("the sha tag is always the first tag", () => {
    for (const result of [plan({}), plan({ event: "release", refType: "tag", refName: "v1.0.0", releaseTag: "v1.0.0" })]) {
      expect(result.tags[0]).toBe(SHA);
    }
  });
});

describe("console image audit: paths", () => {
  test("the known files of the final stage pass", () => {
    for (const path of [
      "home/", "home/ais/", "home/ais/.bashrc", "home/ais/.profile", "home/ais/.bash_logout", "home/ais/.local/",
      "home/ais/.local/bin/", "home/ais/.local/bin/ais", "web/", "web/state/", "web/dist/index.html", "web/dist/assets/app.js",
      "usr/local/bin/ais", "usr/local/bin/bun", "usr/local/bin/bunx", "usr/local/bin/kubectl", "usr/local/share/ca-certificates/",
      "root/.bashrc", "tmp/", "etc/ssl/certs/ca-certificates.crt", "etc/ssl/certs/ACCVRAIZ1.pem", "usr/share/ca-certificates/mozilla/x.crt",
      "opt/ais/", "opt/ais/usage-opencode/", "opt/ais/usage-opencode/LICENSE",
      "opt/ais/usage-opencode/bin/", "opt/ais/usage-opencode/bin/opencode",
    ]) expect(pathViolation(path)).toBeNull();
  });
  test("credentials, private config and surprise files fail", () => {
    for (const path of [
      "home/ais/.ssh/id_rsa", "home/ais/.aws/credentials", "home/ais/.kube/config", "home/ais/.ais/config/spend-guard.json",
      "home/ais/.claude/.credentials.json", "home/ais/.npmrc", "web/state/server.json", "web/.env", "web/dist/.env.local",
      "web/server.key", "usr/local/bin/extra-tool", "usr/local/bin/.env", "opt/app/config.yaml", "root/.ssh/authorized_keys",
      "app/.git/config", "home/ais/notes.txt", "tmp/leftover",
      "usr/local/bin/opencode", "opt/ais/usage-opencode/bin/extra-tool", "opt/ais/usage-opencode/auth.json",
    ]) expect(pathViolation(path)).not.toBeNull();
  });
});

describe("console image audit: config", () => {
  const good = {
    config: {
      Env: ["PATH=/usr/local/bin:/usr/bin", "HOME=/home/ais", "AIS_WEB_HOST=0.0.0.0", "AIS_WEB_PORT=47129", "AIS_WEB_DIST=/web/dist"],
      User: "1000",
      Labels: { "org.opencontainers.image.source": "https://github.com/DynacomSolutions/AiSwitcher", "org.opencontainers.image.revision": SHA },
    },
    history: [{ created_by: "RUN /bin/sh -c useradd --uid 1000 --create-home ais # buildkit" }],
  };
  test("the expected config passes", () => {
    expect(configViolations(good)).toEqual([]);
    expect(ALLOWED_ENV).toContain("AIS_WEB_PORT");
  });
  test("an extra environment variable, a missing one or root fail", () => {
    const withToken = { ...good, config: { ...good.config, Env: [...good.config.Env, "EXTRA_TOKEN=x"] } };
    expect(configViolations(withToken).join("\n")).toContain("EXTRA_TOKEN");
    const withoutPort = { ...good, config: { ...good.config, Env: good.config.Env.filter((entry) => !entry.startsWith("AIS_WEB_PORT")) } };
    expect(configViolations(withoutPort).join("\n")).toContain("AIS_WEB_PORT");
    for (const User of ["", "0", "root", "ais"]) expect(configViolations({ ...good, config: { ...good.config, User } }).length).toBeGreaterThan(0);
  });
  test("a private host, address, email or home path in the metadata fails", () => {
    // Built at run time so that the repository scans see no private-looking literal.
    const host = ["registry", "internal-corp", "dev"].join(".");
    const address = [10, 1, 2, 3].join(".");
    for (const created_by of [
      `RUN curl https://${host}/x`, `RUN ping ${address}`, `ENV CONTACT=ops@${host}`, `COPY ${["", "home", "someone", ".ais"].join("/")} /x`,
    ]) {
      expect(configViolations({ ...good, history: [{ created_by }] }).length).toBeGreaterThan(0);
    }
  });
});

describe("console image audit: layout", () => {
  const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  /** A one-layer OCI layout that holds `files` (path to content). */
  const layout = (files: Record<string, string>, config: object) => {
    const dir = mkdtempSync(join(tmpdir(), "console-image-audit-"));
    const blobs = join(dir, "blobs", "sha256");
    mkdirSync(blobs, { recursive: true });
    const root = join(dir, "root");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const tar = join(dir, "layer.tar");
    expect(Bun.spawnSync(["tar", "-cf", tar, "-C", root, "."]).exitCode).toBe(0);
    const layerBytes = readFileSync(tar);
    const layerDigest = sha(layerBytes);
    writeFileSync(join(blobs, layerDigest), layerBytes);
    const configText = JSON.stringify(config);
    const configDigest = sha(configText);
    writeFileSync(join(blobs, configDigest), configText);
    const manifestText = JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${configDigest}` }, layers: [{ digest: `sha256:${layerDigest}` }] });
    const manifestDigest = sha(manifestText);
    writeFileSync(join(blobs, manifestDigest), manifestText);
    writeFileSync(join(dir, "index.json"), JSON.stringify({ schemaVersion: 2, manifests: [{ digest: `sha256:${manifestDigest}` }] }));
    return { dir, manifestDigest };
  };
  const goodConfig = {
    config: { Env: ["PATH=/usr/bin", "HOME=/home/ais", "AIS_WEB_HOST=0.0.0.0", "AIS_WEB_PORT=47129", "AIS_WEB_DIST=/web/dist"], User: "1000" },
    history: [],
  };
  test("a clean image passes and the listing names the baked files", () => {
    const { dir, manifestDigest } = layout({ "usr/local/bin/ais": "x", "home/ais/.local/bin/ais": "x", "web/dist/index.html": "x", "etc/ssl/certs/a.pem": "x" }, goodConfig);
    try {
      const result = auditOciLayout(dir);
      expect(result.violations).toEqual([]);
      expect(result.digest).toBe(`sha256:${manifestDigest}`);
      expect(result.listing).toContain("usr/local/bin/ais");
      expect(result.listing).toContain("web/dist/ (1 entries)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a baked-in credential file fails", () => {
    const { dir } = layout({ "usr/local/bin/ais": "x", "home/ais/.npmrc": "x" }, goodConfig);
    try {
      expect(auditOciLayout(dir).violations.join("\n")).toContain("home/ais/.npmrc");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("console image workflow", () => {
  const workflow = readFileSync(".github/workflows/ais-console-image.yml", "utf8");
  const dockerfile = readFileSync("Dockerfile", "utf8");
  const archivePaths = (/git archive HEAD -- ([^\\\n]+)/.exec(workflow)?.[1] ?? "").trim().split(/\s+/);

  test("the exported context, the Dockerfile COPY lines and the CI selection stay equal", () => {
    const sources = dockerfile.split("\n")
      .filter((line) => /^COPY\s/.test(line) && !line.includes("--from"))
      .flatMap((line) => line.trim().split(/\s+/).slice(1, -1));
    expect(sources.length).toBeGreaterThan(0);
    const covered = (source: string) => archivePaths.some((path) => source === path || source.startsWith(`${path}/`));
    for (const source of sources) expect(covered(source)).toBe(true);
    for (const path of archivePaths) {
      if (path === "Dockerfile" || path === ".dockerignore") continue;
      expect(sources.some((source) => source === path || source.startsWith(`${path}/`))).toBe(true);
    }
    for (const path of [...archivePaths, ".bun-version"]) {
      const isFile = path === "Dockerfile" || path.includes(".");
      expect(selectChanges([isFile ? path : `${path}/x.ts`]).image).toBe(true);
    }
  });
  test("it is hosted, pinned, unscheduled and builds without Docker", () => {
    expect(workflow).not.toMatch(/^\s*schedule:/m);
    expect(workflow).not.toMatch(/self-hosted/);
    for (const line of workflow.split("\n").filter((entry) => /^\s*runs-on:/.test(entry))) expect(line).toContain("ubuntu-latest");
    for (const line of workflow.split("\n").filter((entry) => /^\s*(?:- )?uses:\s/.test(entry))) {
      expect(line).toMatch(/@[0-9a-f]{40}\s+#/);
    }
    expect(workflow).not.toMatch(/\bdocker (build|buildx|push|login|run)\b/);
    expect(workflow).toContain("buildah");
    expect(workflow).not.toMatch(/\bsecrets\./);
  });
  test("only the publish job can write packages, and the scan comes before the push", () => {
    const writers = workflow.match(/^\s+packages: write$/gm) ?? [];
    expect(writers.length).toBe(1);
    expect(workflow.search(/^\s+packages: write$/m)).toBeGreaterThan(workflow.indexOf("  publish:"));
    expect(workflow.indexOf("Audit the image content")).toBeLessThan(workflow.indexOf("trivy-action"));
    expect(workflow.indexOf("trivy-action")).toBeLessThan(workflow.indexOf("Keep the scanned image"));
    expect(workflow).toContain('exit-code: "1"');
  });
  test("ci.yml calls it only when the image is selected and its gate needs it", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(ci).toContain("uses: ./.github/workflows/ais-console-image.yml");
    expect(ci).toContain("needs.changes.outputs.image == 'true'");
    expect(ci).toMatch(/needs: \[[^\]]*console-image[^\]]*\]/);
  });
});
