import { describe, expect, test } from "bun:test";
import { manifestMismatch, resolveBuildVersion, stampManifest } from "../stamp.ts";

describe("release tag stamping", () => {
  test("a planned tag wins over a stale package.json; no tag keeps the local version", () => {
    expect(resolveBuildVersion("v0.5.272", "0.5.218")).toBe("0.5.272");
    expect(resolveBuildVersion("0.5.272", "0.5.218")).toBe("0.5.272");
    expect(resolveBuildVersion(undefined, "0.5.218")).toBe("0.5.218");
    expect(resolveBuildVersion("  ", "0.5.218")).toBe("0.5.218");
    expect(() => resolveBuildVersion("v0.5.272-rc.1", "0.5.218")).toThrow();
  });
  test("the zip gate catches a stale manifest", () => {
    expect(manifestMismatch("0.5.272", "v0.5.272")).toBeUndefined();
    expect(manifestMismatch("0.5.218", "v0.5.272")).toContain("does not match");
    expect(manifestMismatch("0.5.272", "latest")).toContain("not a stable");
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
    const proc = Bun.spawn(["bun", "run", "build.ts", dir], { cwd: `${import.meta.dir}/..`, stdout: "ignore", stderr: "inherit" });
    expect(await proc.exited).toBe(0);
    const pkg = (await Bun.file(`${import.meta.dir}/../../../package.json`).json()) as { version: string };
    expect((await Bun.file(`${dir}/manifest.json`).json()).version).toBe(pkg.version.split("-")[0]!);
  });
});
