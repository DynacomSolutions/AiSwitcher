import { describe, expect, test } from "bun:test";
import { manifestMismatch, resolveBuildVersion, stampManifest } from "../stamp.ts";

// The release job exports AIS_EXTENSION_VERSION to `bun test`; a dev-build fixture must not inherit it.
const devBuildEnv = (): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.AIS_EXTENSION_VERSION;
  return env;
};

describe("release tag stamping", () => {
  test("the dev-build fixture env never carries an inherited release tag", () => {
    const saved = process.env.AIS_EXTENSION_VERSION;
    process.env.AIS_EXTENSION_VERSION = "v0.5.273";
    try {
      expect("AIS_EXTENSION_VERSION" in devBuildEnv()).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.AIS_EXTENSION_VERSION;
      else process.env.AIS_EXTENSION_VERSION = saved;
    }
  });
  test("a planned tag wins over a stale package.json; no tag keeps the local version", () => {
    expect(resolveBuildVersion("v0.5.272", "0.5.218")).toBe("0.5.272");
    expect(resolveBuildVersion("0.5.272", "0.5.218")).toBe("0.5.272");
    expect(resolveBuildVersion(undefined, "0.5.218")).toBe("0.5.218");
    expect(resolveBuildVersion("  ", "0.5.218")).toBe("0.5.218");
    expect(resolveBuildVersion("v0.5.273-rc.1", "0.5.218")).toBe("0.5.273-rc.1");
    expect(() => resolveBuildVersion("latest", "0.5.218")).toThrow();
    expect(() => resolveBuildVersion("v0.5", "0.5.218")).toThrow();
  });
  test("the zip gate catches a stale manifest", () => {
    expect(manifestMismatch({ version: "0.5.272" }, "v0.5.272")).toBeUndefined();
    expect(manifestMismatch({ version: "0.5.218" }, "v0.5.272")).toContain("does not match");
    expect(manifestMismatch({ version: "0.5.272" }, "latest")).toContain("not a vX.Y.Z");
    // A stable tag never accepts a prerelease manifest.
    expect(manifestMismatch({ version: "0.5.272", version_name: "0.5.272-rc.1" }, "v0.5.272")).toContain("version_name");
  });
  test("a manual prerelease passes only with its own version_name, never a stable zip", () => {
    expect(manifestMismatch({ version: "0.5.273", version_name: "0.5.273-rc.1" }, "v0.5.273-rc.1")).toBeUndefined();
    expect(manifestMismatch({ version: "0.5.273" }, "v0.5.273-rc.1")).toContain("version_name");
    expect(manifestMismatch({ version: "0.5.273", version_name: "0.5.273-rc.2" }, "v0.5.273-rc.1")).toContain("version_name");
    expect(manifestMismatch({ version: "0.5.272", version_name: "0.5.273-rc.1" }, "v0.5.273-rc.1")).toContain("does not match");
  });
  test("a tagged build stamps the tag and the final zip passes the gate", async () => {
    const root = `${import.meta.dir}/..`;
    const dist = `${root}/dist/tag-test`;
    const zip = `${root}/dist/tag-test.zip`;
    const build = Bun.spawn(["bun", "run", "build.ts", dist], { cwd: root, env: { ...process.env, AIS_EXTENSION_VERSION: "v9.8.7" }, stdout: "ignore", stderr: "inherit" });
    expect(await build.exited).toBe(0);
    expect((await Bun.file(`${dist}/manifest.json`).json()).version).toBe("9.8.7");
    await Bun.spawn(["rm", "-f", zip]).exited;
    expect(await Bun.spawn(["zip", "-q", "-r", zip, "."], { cwd: dist }).exited).toBe(0);
    const gate = (tag: string) => Bun.spawn(["bun", `${root}/../../scripts/ci/extension-zip-gate.ts`, zip, tag], { stdout: "ignore", stderr: "ignore" }).exited;
    expect(await gate("v9.8.7")).toBe(0);
    expect(await gate("v9.8.8")).toBe(1);
    await Bun.spawn(["rm", "-rf", dist, zip]).exited;
  });
  test("a prerelease-tagged build stamps version_name; the stable-tag gate rejects it and a stable zip fails the prerelease gate", async () => {
    const root = `${import.meta.dir}/..`;
    const build = async (name: string, tag?: string) => {
      const dist = `${root}/dist/${name}`;
      const zip = `${root}/dist/${name}.zip`;
      const env = { ...process.env, ...(tag ? { AIS_EXTENSION_VERSION: tag } : { AIS_EXTENSION_VERSION: "v9.8.9" }) };
      expect(await Bun.spawn(["bun", "run", "build.ts", dist], { cwd: root, env, stdout: "ignore", stderr: "inherit" }).exited).toBe(0);
      await Bun.spawn(["rm", "-f", zip]).exited;
      expect(await Bun.spawn(["zip", "-q", "-r", zip, "."], { cwd: dist }).exited).toBe(0);
      return { dist, zip };
    };
    const gate = (zip: string, tag: string) => Bun.spawn(["bun", `${root}/../../scripts/ci/extension-zip-gate.ts`, zip, tag], { stdout: "ignore", stderr: "ignore" }).exited;
    const pre = await build("pre-test", "v9.8.9-rc.1");
    const stable = await build("stable-test");
    expect(await gate(pre.zip, "v9.8.9-rc.1")).toBe(0);
    expect(await gate(pre.zip, "v9.8.9")).toBe(1);
    expect(await gate(stable.zip, "v9.8.9-rc.1")).toBe(1);
    await Bun.spawn(["rm", "-rf", pre.dist, pre.zip, stable.dist, stable.zip]).exited;
  });
});

describe("stampManifest", () => {
  test("uses the AIS version", () => {
    expect(stampManifest({ version: "0.0.0", name: "x" }, "0.5.33")).toEqual({ version: "0.5.33", name: "x" });
  });
  test("prerelease suffix only goes in version_name", () => {
    expect(stampManifest({ version: "0.0.0" }, "0.6.0-rc.1")).toEqual({ version: "0.6.0", version_name: "0.6.0-rc.1" });
  });
  test("rejects versions Chrome would refuse", () => {
    expect(() => stampManifest({}, "v1")).toThrow();
    expect(() => stampManifest({}, "1.70000.0")).toThrow();
  });
  test("a build stamps the root package.json version", async () => {
    const dir = `${import.meta.dir}/../dist/stamp-test`;
    const proc = Bun.spawn(["bun", "run", "build.ts", dir], { cwd: `${import.meta.dir}/..`, env: devBuildEnv(), stdout: "ignore", stderr: "inherit" });
    expect(await proc.exited).toBe(0);
    const pkg = (await Bun.file(`${import.meta.dir}/../../../package.json`).json()) as { version: string };
    expect((await Bun.file(`${dir}/manifest.json`).json()).version).toBe(pkg.version.split("-")[0]!);
  });
});
