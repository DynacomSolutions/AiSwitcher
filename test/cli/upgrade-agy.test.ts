import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_RELEASE_BUILDS, AGY_VERSION, agyPlatformKey, installAgyRelease, sha256Hex } from "../../src/cli/upgrade-agy.ts";

const BYTES = new TextEncoder().encode("SYNTHETIC_FIXTURE archive bytes");
const PLATFORM = "synthetic-x64";
let bin: string;

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), "agy-bin-"));
  AGY_RELEASE_BUILDS[PLATFORM] = { url: "https://storage.googleapis.com/synthetic/agy.tar.gz", sha256: sha256Hex(BYTES) };
});
afterEach(async () => {
  delete AGY_RELEASE_BUILDS[PLATFORM];
  await rm(bin, { recursive: true, force: true });
});

describe("agy pin", () => {
  test("the linux-x64 build is pinned with a sha256 and the pinned version", () => {
    const build = AGY_RELEASE_BUILDS["linux-x64"]!;
    expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(build.sha512).toMatch(/^[0-9a-f]{128}$/);
    expect(build.url).toContain(`/${AGY_VERSION}-`);
    expect(build.url.startsWith("https://")).toBe(true);
    expect(agyPlatformKey("linux", "x64")).toBe("linux-x64");
  });
});

describe("installAgyRelease", () => {
  test("a matching checksum installs the executable as agy (mode 755) and leaves no temp file", async () => {
    const extractCalls: string[][] = [];
    const result = await installAgyRelease({
      platformKey: PLATFORM,
      binDir: bin,
      download: async () => BYTES,
      extract: async (archive, member, into) => {
        extractCalls.push([member]);
        expect(await readFile(archive)).toEqual(Buffer.from(BYTES));
        await writeFile(join(into, member), "#!/bin/sh\necho 1.5.20\n");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(result.exitCode).toBe(0);
    expect(extractCalls).toEqual([["antigravity"]]);
    expect(await readdir(bin)).toEqual(["agy"]);
    expect((await stat(join(bin, "agy"))).mode & 0o777).toBe(0o755);
  });

  test("a checksum mismatch unpacks nothing and installs nothing", async () => {
    let extracted = false;
    await expect(
      installAgyRelease({
        platformKey: PLATFORM,
        binDir: bin,
        download: async () => new TextEncoder().encode("SYNTHETIC_FIXTURE tampered"),
        extract: async () => {
          extracted = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/checksum mismatch/);
    expect(extracted).toBe(false);
    expect(await readdir(bin)).toEqual([]);
  });

  test("a build with a sha512 is checked against it too: a SHA-256 match alone is not enough", async () => {
    AGY_RELEASE_BUILDS[PLATFORM] = { url: "https://storage.googleapis.com/synthetic/agy.tar.gz", sha256: sha256Hex(BYTES), sha512: "0".repeat(128) };
    let extracted = false;
    await expect(installAgyRelease({ platformKey: PLATFORM, binDir: bin, download: async () => BYTES, extract: async () => ((extracted = true), { exitCode: 0, stdout: "", stderr: "" }) })).rejects.toThrow(/checksum mismatch \(got sha512/);
    expect(extracted).toBe(false);
  });

  test("a platform with no pin fails with its name", async () => {
    await expect(installAgyRelease({ platformKey: "plan9-mips", binDir: bin, download: async () => BYTES, extract: async () => ({ exitCode: 0, stdout: "", stderr: "" }) })).rejects.toThrow(/no pinned agy .* for plan9-mips/);
  });

  test("an archive without the executable fails and leaves no binary", async () => {
    await expect(installAgyRelease({ platformKey: PLATFORM, binDir: bin, download: async () => BYTES, extract: async () => ({ exitCode: 0, stdout: "", stderr: "" }) })).rejects.toThrow(/no usable antigravity executable/);
    expect(await readdir(bin)).toEqual([]);
  });

  test("a failed unpack gives its exit code back and installs nothing", async () => {
    const result = await installAgyRelease({ platformKey: PLATFORM, binDir: bin, download: async () => BYTES, extract: async () => ({ exitCode: 2, stdout: "", stderr: "bad" }) });
    expect(result.exitCode).toBe(2);
    expect(await readdir(bin)).toEqual([]);
  });
});
