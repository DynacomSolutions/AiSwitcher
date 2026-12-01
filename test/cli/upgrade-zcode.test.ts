import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnCaptured } from "../../src/shared/exec.ts";
import { t3Paths } from "../../src/identities/t3-anthropic-proxy.ts";
import { hasZaiT3Instance } from "../../src/t3/instances/present.ts";
import {
  cleanStaleZcodeEntries,
  compareZcodeVersions,
  defaultZcodeInstallDeps,
  extractArMember,
  installZcodeRelease,
  sha512OfFile,
  ZCODE_ACP_SERVER_VERSION,
  ZCODE_APP_VERSION,
  ZCODE_CLI_VERSION,
  ZCODE_RELEASE_BUILDS,
  zcodePlatformKey,
  zcodeHostTag,
  zcodeShimText,
  cleanStaleZcodeShims,
  type ZcodeInstallDeps,
} from "../../src/cli/upgrade-zcode.ts";

/** One `ar` member: 60-byte header, data, a newline pad to an even offset. */
function arMember(name: string, data: Uint8Array): Uint8Array {
  const field = (text: string, width: number) => text.padEnd(width, " ");
  const header = field(`${name}/`, 16) + field("0", 12) + field("0", 6) + field("0", 6) + field("100644", 8) + field(String(data.length), 10) + "`\n";
  const pad = data.length % 2 === 1 ? new Uint8Array([10]) : new Uint8Array(0);
  return Buffer.concat([Buffer.from(header), data, pad]);
}
const ar = (...members: Array<[string, Uint8Array]>): Uint8Array => Buffer.concat([Buffer.from("!<arch>\n"), ...members.map(([n, d]) => arMember(n, d))]);

const PAYLOAD = new TextEncoder().encode("SYNTHETIC_FIXTURE payload bytes!"); // odd and even sizes are both covered below
const DEB = ar(["debian-binary", new TextEncoder().encode("2.0\n")], ["control.tar.xz", new TextEncoder().encode("SYNTHETIC_FIXTURE control")], ["data.tar.xz", PAYLOAD]);
const sha512 = (bytes: Uint8Array): string => createHash("sha512").update(bytes).digest("hex");
const PLATFORM = "synthetic-x64";
const OK = { exitCode: 0, stdout: "", stderr: "" };

let work: string;
let bin: string;
let root: string;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "zcode-test-"));
  bin = join(work, "bin");
  root = join(work, "zcode");
  ZCODE_RELEASE_BUILDS[PLATFORM] = { url: "https://cdn-zcode.z.ai/synthetic/ZCode.deb", sha512: sha512(DEB) };
});
afterEach(async () => {
  delete ZCODE_RELEASE_BUILDS[PLATFORM];
  await rm(work, { recursive: true, force: true });
});

/** Fake unpack: the files the deb would give, no real tar. */
const goodExtract: ZcodeInstallDeps["extract"] = async (archive, _members, into) => {
  expect(await readFile(archive)).toEqual(Buffer.from(PAYLOAD));
  const resources = join(into, "opt", "ZCode", "resources");
  await mkdir(join(resources, "glm", "packages"), { recursive: true });
  await mkdir(join(resources, "config", "provider"), { recursive: true });
  await writeFile(join(resources, "glm", "zcode.cjs"), "// SYNTHETIC_FIXTURE bundle\n");
  await writeFile(join(resources, "config", "provider", "zcode-builtin.json"), "{}\n");
  return OK;
};

const deps = (over: Partial<ZcodeInstallDeps> = {}): ZcodeInstallDeps => ({
  platformKey: PLATFORM,
  binDir: bin,
  rootDir: root,
  nodePath: "/synthetic/node",
  download: async (_url, to) => await writeFile(to, DEB),
  extract: goodExtract,
  checkNode: async () => OK,
  ...over,
});

describe("zcode pin", () => {
  test("the linux-x64 build is pinned: an https vendor url with the release version and a sha512", () => {
    const build = ZCODE_RELEASE_BUILDS["linux-x64"]!;
    expect(build.sha512).toMatch(/^[0-9a-f]{128}$/);
    expect(build.url.startsWith("https://")).toBe(true);
    expect(build.url).toContain(`/${ZCODE_APP_VERSION}/`);
    expect(build.url).toContain(`ZCode-${ZCODE_APP_VERSION}-linux-x64.deb`);
    expect(zcodePlatformKey("linux", "x64")).toBe("linux-x64");
  });

  test("the pins are exact versions", () => {
    for (const v of [ZCODE_APP_VERSION, ZCODE_CLI_VERSION, ZCODE_ACP_SERVER_VERSION]) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe("extractArMember", () => {
  test("reads a member by name, whatever its size parity", async () => {
    const path = join(work, "a.deb");
    await writeFile(path, DEB);
    await extractArMember(path, "data.tar.xz", join(work, "out.bin"));
    expect(await readFile(join(work, "out.bin"))).toEqual(Buffer.from(PAYLOAD));
    await extractArMember(path, "control.tar.xz", join(work, "control.bin"));
    expect(await readFile(join(work, "control.bin"), "utf8")).toBe("SYNTHETIC_FIXTURE control");
  });

  test("a file that is not an ar archive, or lacks the member, throws", async () => {
    const bad = join(work, "bad.deb");
    await writeFile(bad, "SYNTHETIC_FIXTURE not an archive at all");
    await expect(extractArMember(bad, "data.tar.xz", join(work, "x"))).rejects.toThrow(/not an ar archive/);
    const noData = join(work, "nodata.deb");
    await writeFile(noData, ar(["debian-binary", new TextEncoder().encode("2.0\n")]));
    await expect(extractArMember(noData, "data.tar.xz", join(work, "x"))).rejects.toThrow(/no data.tar.xz member/);
  });

  test("a member cut short throws", async () => {
    const cut = join(work, "cut.deb");
    await writeFile(cut, DEB.slice(0, DEB.length - 10));
    await expect(extractArMember(cut, "data.tar.xz", join(work, "x"))).rejects.toThrow(/cut short/);
  });
});

describe("installZcodeRelease", () => {
  test("a matching checksum installs the bundle and a shim, and leaves no temporary file", async () => {
    const result = await installZcodeRelease(deps());
    expect(result.exitCode).toBe(0);
    expect((await readdir(root)).sort()).toEqual([ZCODE_APP_VERSION]);
    expect(await readFile(join(root, ZCODE_APP_VERSION, "glm", "zcode.cjs"), "utf8")).toContain("SYNTHETIC_FIXTURE");
    expect(await readdir(bin)).toEqual(["zcode"]);
    expect((await stat(join(bin, "zcode"))).mode & 0o777).toBe(0o755);
    const shim = await readFile(join(bin, "zcode"), "utf8");
    expect(shim).toContain(`'${join(root, ZCODE_APP_VERSION, "glm", "zcode.cjs")}'`);
    expect(shim).toContain("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE");
  });

  test("a second run gives the same result (idempotent) and keeps the previous bundle", async () => {
    await mkdir(join(root, "1.0.0"), { recursive: true });
    await installZcodeRelease(deps());
    await installZcodeRelease(deps());
    expect((await readdir(root)).sort()).toEqual(["1.0.0", ZCODE_APP_VERSION]);
    expect(await readdir(bin)).toEqual(["zcode"]);
  });

  test("prune keeps the current and the previous version and deletes older ones", async () => {
    const [major] = ZCODE_APP_VERSION.split(".").map(Number) as [number];
    const previous = `${major - 1}.20.0`;
    const newer = `${major + 1}.0.0`;
    for (const v of ["0.1.0", `${major - 1}.3.0`, previous, newer]) await mkdir(join(root, v), { recursive: true });
    await installZcodeRelease(deps());
    // The previous version is the highest one below the current (compared by number, not text); a newer folder is left alone.
    expect((await readdir(root)).sort(compareZcodeVersions)).toEqual([previous, ZCODE_APP_VERSION, newer]);
  });

  test("a failure between the two swap steps keeps the working install and leaves nothing behind", async () => {
    const withContent = (text: string): ZcodeInstallDeps["extract"] => async (archive, members, into) => {
      const result = await goodExtract(archive, members, into);
      await writeFile(join(into, "opt", "ZCode", "resources", "glm", "zcode.cjs"), text);
      return result;
    };
    await installZcodeRelease(deps({ extract: withContent("// first\n") }));
    const bundle = join(root, ZCODE_APP_VERSION, "glm", "zcode.cjs");
    let calls = 0;
    const failSecond = async (from: string, to: string): Promise<void> => {
      calls += 1;
      if (calls === 2) throw new Error("simulated rename failure");
      await rename(from, to);
    };
    await expect(installZcodeRelease(deps({ extract: withContent("// second\n"), renameFn: failSecond }))).rejects.toThrow(/simulated rename failure/);
    expect(calls).toBe(2);
    expect(await readFile(bundle, "utf8")).toBe("// first\n");
    expect(await readFile(join(root, ZCODE_APP_VERSION, "config", "provider", "zcode-builtin.json"), "utf8")).toBe("{}\n");
    expect((await readdir(root)).sort()).toEqual([ZCODE_APP_VERSION]);
    // A later run with no failure swaps the new bundle in.
    await installZcodeRelease(deps({ extract: withContent("// second\n") }));
    expect(await readFile(bundle, "utf8")).toBe("// second\n");
    expect((await readdir(root)).sort()).toEqual([ZCODE_APP_VERSION]);
  });

  test("a prune that fails after a good install is a warning, and the install stands", async () => {
    for (const v of ["1.0.0", "1.1.0", "1.2.0"]) await mkdir(join(root, v), { recursive: true });
    const warnings: string[] = [];
    const result = await installZcodeRelease(deps({ warn: (m) => warnings.push(m), removeFn: async () => Promise.reject(new Error("simulated EBUSY")) }));
    expect(result.exitCode).toBe(0);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("could not be removed: simulated EBUSY");
    expect((await readdir(root)).sort()).toEqual(["1.0.0", "1.1.0", "1.2.0", ZCODE_APP_VERSION]);
    expect((await readdir(bin)).sort()).toEqual(["zcode"]);
  });

  test("a checksum mismatch unpacks nothing and installs nothing", async () => {
    let extracted = false;
    await expect(
      installZcodeRelease(
        deps({
          download: async (_url, to) => await writeFile(to, ar(["data.tar.xz", new TextEncoder().encode("SYNTHETIC_FIXTURE tampered")])),
          extract: async () => {
            extracted = true;
            return OK;
          },
        }),
      ),
    ).rejects.toThrow(/checksum mismatch/);
    expect(extracted).toBe(false);
    expect(await readdir(root)).toEqual([]);
    await expect(readdir(bin)).rejects.toThrow();
  });

  test("a platform with no pin fails with its name, before any download", async () => {
    let downloaded = false;
    await expect(installZcodeRelease(deps({ platformKey: "plan9-mips", download: async () => void (downloaded = true) }))).rejects.toThrow(/no pinned zcode .* for plan9-mips/);
    expect(downloaded).toBe(false);
  });

  test("a host with no usable Node fails with a clear reason, before any download", async () => {
    let downloaded = false;
    const download = async () => void (downloaded = true);
    await expect(installZcodeRelease(deps({ checkNode: async () => ({ exitCode: 1, stdout: "", stderr: "no sqlite" }), download }))).rejects.toThrow(/needs Node\.js with node:sqlite/);
    await expect(installZcodeRelease(deps({ checkNode: async () => Promise.reject(new Error("spawn node ENOENT")), download }))).rejects.toThrow(/needs Node\.js/);
    expect(downloaded).toBe(false);
  });

  test("a deb without the bundle fails and leaves no install", async () => {
    await expect(installZcodeRelease(deps({ extract: async () => OK }))).rejects.toThrow(/no usable zcode\.cjs/);
    expect(await readdir(root)).toEqual([]);
    await expect(readdir(bin)).rejects.toThrow();
  });

  test("a failed unpack gives its exit code back and installs nothing", async () => {
    const result = await installZcodeRelease(deps({ extract: async () => ({ exitCode: 2, stdout: "", stderr: "bad" }) }));
    expect(result.exitCode).toBe(2);
    expect(await readdir(root)).toEqual([]);
  });

  test("a download error passes through and leaves nothing", async () => {
    await expect(installZcodeRelease(deps({ download: async () => Promise.reject(new Error("zcode download failed: HTTP 404")) }))).rejects.toThrow(/HTTP 404/);
    expect(await readdir(root)).toEqual([]);
  });
});

describe("stale entries of a crashed run", () => {
  const deadPid = async (): Promise<number> => {
    const child = Bun.spawn(["true"]);
    await child.exited;
    return child.pid;
  };

  test("a run deletes .work-<pid> folders and .*.tmp entries of a dead pid, and keeps those of a live pid and every other entry", async () => {
    const dead = await deadPid();
    const live = process.ppid;
    await mkdir(join(root, `.work-${dead}`, "out"), { recursive: true });
    await mkdir(join(root, `.work-${live}`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${dead}.tmp`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${live}.tmp`), { recursive: true });
    await writeFile(join(root, ".partial.tmp"), "x");
    await writeFile(join(root, "notes.txt"), "keep");
    await mkdir(join(root, "1.0.0"), { recursive: true });
    await installZcodeRelease(deps());
    expect((await readdir(root)).sort()).toEqual([`.${ZCODE_APP_VERSION}.${live}.tmp`, `.work-${live}`, "1.0.0", ZCODE_APP_VERSION, "notes.txt"].sort());
  });

  test("the names hold the host, and a run never judges the entries of another host by pid", async () => {
    const dead = await deadPid();
    const tag = zcodeHostTag();
    const other = "pod_other_host";
    expect(tag).toMatch(/^[A-Za-z0-9_]+$/);
    expect(zcodeHostTag("my-host.example.invalid")).toMatch(/^my_host_example_invalid_[0-9a-f]{8}$/);
    // The same pid on another host may be alive there: its entries stay. The entries of this host with a dead pid go.
    await mkdir(join(root, `.work-${other}-${dead}`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${other}.${dead}.tmp`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${other}.${dead}.old`), { recursive: true });
    await mkdir(join(root, `.work-${tag}-${dead}`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${tag}.${dead}.tmp`), { recursive: true });
    await cleanStaleZcodeEntries(root);
    expect((await readdir(root)).sort()).toEqual([`.${ZCODE_APP_VERSION}.${other}.${dead}.old`, `.${ZCODE_APP_VERSION}.${other}.${dead}.tmp`, `.work-${other}-${dead}`].sort());
  });

  test("host names that share a readable form still give different tags, and a run keeps the entries of the other one", async () => {
    expect(zcodeHostTag("a-b")).not.toBe(zcodeHostTag("a.b"));
    expect(zcodeHostTag("a-b")).toBe(zcodeHostTag("a-b"));
    const long = "h".repeat(50);
    expect(zcodeHostTag(`${long}1`)).not.toBe(zcodeHostTag(`${long}2`));
    for (const t of [zcodeHostTag("a-b"), zcodeHostTag("a.b"), zcodeHostTag(`${long}1`)]) expect(t).toMatch(/^[A-Za-z0-9_]+$/);
    const dead = await deadPid();
    const mine = zcodeHostTag("a-b");
    const theirs = zcodeHostTag("a.b");
    await mkdir(join(root, `.work-${theirs}-${dead}`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${theirs}.${dead}.tmp`), { recursive: true });
    await mkdir(join(root, `.work-${mine}-${dead}`), { recursive: true });
    await cleanStaleZcodeEntries(root, process.pid, mine);
    expect((await readdir(root)).sort()).toEqual([`.${ZCODE_APP_VERSION}.${theirs}.${dead}.tmp`, `.work-${theirs}-${dead}`].sort());
    await mkdir(bin, { recursive: true });
    for (const name of [`.zcode.${mine}.${dead}.tmp`, `.zcode.${theirs}.${dead}.tmp`]) await writeFile(join(bin, name), "x");
    await cleanStaleZcodeShims(bin, process.pid, mine);
    expect(await readdir(bin)).toEqual([`.zcode.${theirs}.${dead}.tmp`]);
  });

  test("names from before the hash (readable host part only, or no host) are still read and cleaned for this host", async () => {
    const dead = await deadPid();
    const own = zcodeHostTag("my-host.example.invalid");
    const readable = "my_host_example_invalid";
    await mkdir(join(root, `.work-${readable}-${dead}`), { recursive: true });
    await mkdir(join(root, `.${ZCODE_APP_VERSION}.${readable}.${dead}.tmp`), { recursive: true });
    await mkdir(join(root, `.work-${dead}`), { recursive: true });
    await mkdir(join(root, `.work-pod_other_host-${dead}`), { recursive: true });
    await cleanStaleZcodeEntries(root, process.pid, own);
    expect(await readdir(root)).toEqual([`.work-pod_other_host-${dead}`]);
    await mkdir(bin, { recursive: true });
    for (const name of [`.zcode.${readable}.${dead}.tmp`, `.zcode.${dead}.tmp`, `.zcode.pod_other_host.${dead}.tmp`]) await writeFile(join(bin, name), "x");
    await cleanStaleZcodeShims(bin, process.pid, own);
    expect(await readdir(bin)).toEqual([`.zcode.pod_other_host.${dead}.tmp`]);
  });

  test("a run writes its own temporary names with the host, and leaves none behind", async () => {
    const names: string[] = [];
    await installZcodeRelease(deps({ hostTag: "synthetic_host", extract: async (a, m, i) => { names.push(...(await readdir(root))); return await goodExtract(a, m, i); } }));
    expect(names).toContain(`.work-synthetic_host-${process.pid}`);
    expect(await readdir(root)).toEqual([ZCODE_APP_VERSION]);
    expect((await readdir(bin)).sort()).toEqual(["zcode"]);
  });

  test("an install moved aside under a pre-release version comes back, with and without the host part of the name", async () => {
    const dead = await deadPid();
    const tag = zcodeHostTag();
    const aside = join(root, `.3.19.0-rc.1.${tag}.${dead}.old`);
    await mkdir(join(aside, "glm"), { recursive: true });
    await writeFile(join(aside, "glm", "zcode.cjs"), "// rc\n");
    await cleanStaleZcodeEntries(root);
    expect(await readdir(root)).toEqual(["3.19.0-rc.1"]);
    expect(await readFile(join(root, "3.19.0-rc.1", "glm", "zcode.cjs"), "utf8")).toBe("// rc\n");
    // A numeric host and a pre-release with a number still split the right way.
    const numeric = join(root, `.3.19.0-rc.2.7.${dead}.old`);
    await mkdir(join(numeric, "glm"), { recursive: true });
    await cleanStaleZcodeEntries(root, process.pid, "7");
    expect((await readdir(root)).sort()).toEqual(["3.19.0-rc.1", "3.19.0-rc.2"]);
  });

  test("the shim staging files of a dead pid in the bin folder are removed; a live pid, another host and every other file stay", async () => {
    const dead = await deadPid();
    const live = process.ppid;
    const tag = zcodeHostTag();
    await mkdir(bin, { recursive: true });
    for (const name of [`.zcode.${dead}.tmp`, `.zcode.${tag}.${dead}.tmp`, `.zcode.${tag}.${live}.tmp`, `.zcode.pod_other_host.${dead}.tmp`, "zcode", "other-tool", ".zcode.keep"]) await writeFile(join(bin, name), "x");
    await installZcodeRelease(deps());
    expect((await readdir(bin)).sort()).toEqual([`.zcode.${tag}.${live}.tmp`, ".zcode.keep", ".zcode.pod_other_host." + dead + ".tmp", "other-tool", "zcode"].sort());
    await cleanStaleZcodeShims(join(work, "absent"));
  });

  test("the cleanup touches only the zcode folder: a sibling with the same kind of name stays", async () => {
    const dead = await deadPid();
    const sibling = join(work, `.work-${dead}`);
    await mkdir(sibling, { recursive: true });
    await mkdir(join(root, `.work-${dead}`), { recursive: true });
    await cleanStaleZcodeEntries(root);
    expect(await readdir(root)).toEqual([]);
    expect((await stat(sibling)).isDirectory()).toBe(true);
  });

  test("a missing folder is not an error", async () => {
    await cleanStaleZcodeEntries(join(work, "absent"));
  });

  test("an install moved aside by a crashed swap comes back when its version is missing, and is deleted when the version exists", async () => {
    const dead = await deadPid();
    const aside = join(root, `.${ZCODE_APP_VERSION}.${dead}.old`);
    await mkdir(join(aside, "glm"), { recursive: true });
    await writeFile(join(aside, "glm", "zcode.cjs"), "// kept\n");
    await cleanStaleZcodeEntries(root);
    expect(await readFile(join(root, ZCODE_APP_VERSION, "glm", "zcode.cjs"), "utf8")).toBe("// kept\n");
    expect(await readdir(root)).toEqual([ZCODE_APP_VERSION]);
    await mkdir(aside, { recursive: true });
    await cleanStaleZcodeEntries(root);
    expect(await readdir(root)).toEqual([ZCODE_APP_VERSION]);
    expect(await readFile(join(root, ZCODE_APP_VERSION, "glm", "zcode.cjs"), "utf8")).toBe("// kept\n");
  });
});

describe("the real tar and xz unpack", () => {
  const canTar = Bun.which("tar") !== null && Bun.which("xz") !== null;
  test.skipIf(!canTar)("unpacks only the kept members of a tar.xz", async () => {
    const src = join(work, "src");
    await mkdir(join(src, "opt", "ZCode", "resources", "glm", "packages"), { recursive: true });
    await mkdir(join(src, "opt", "ZCode", "resources", "config", "provider"), { recursive: true });
    await mkdir(join(src, "opt", "ZCode", "resources", "other"), { recursive: true });
    await writeFile(join(src, "opt", "ZCode", "resources", "glm", "zcode.cjs"), "SYNTHETIC_FIXTURE");
    await writeFile(join(src, "opt", "ZCode", "resources", "glm", ".node-bundle-meta.json"), "{}");
    await writeFile(join(src, "opt", "ZCode", "resources", "glm", "packages", "p.txt"), "p");
    await writeFile(join(src, "opt", "ZCode", "resources", "config", "provider", "zcode-builtin.json"), "{}");
    await writeFile(join(src, "opt", "ZCode", "resources", "other", "big.bin"), "SYNTHETIC_FIXTURE not kept");
    const tarball = join(work, "data.tar.xz");
    expect((await spawnCaptured("tar", ["-cJf", tarball, "-C", src, "./opt"], {})).exitCode).toBe(0);
    const out = join(work, "unpacked");
    await mkdir(out);
    const { extract } = defaultZcodeInstallDeps();
    const members = ["./opt/ZCode/resources/glm/zcode.cjs", "./opt/ZCode/resources/glm/packages", "./opt/ZCode/resources/glm/.node-bundle-meta.json", "./opt/ZCode/resources/config/provider/zcode-builtin.json"];
    expect((await extract(tarball, members, out)).exitCode).toBe(0);
    expect((await readdir(join(out, "opt", "ZCode", "resources"))).sort()).toEqual(["config", "glm"]);
  });
});

describe("helpers", () => {
  test("sha512OfFile equals the digest of the bytes", async () => {
    const path = join(work, "f.bin");
    await writeFile(path, DEB);
    expect(await sha512OfFile(path)).toBe(sha512(DEB));
  });

  test("the shim quotes its paths and falls back to node on PATH", () => {
    const text = zcodeShimText("/synthetic/it's/root", "/synthetic/node");
    expect(text).toContain(`'/synthetic/it'\\''s/root/glm/zcode.cjs'`);
    expect(text).toContain('[ -x "$NODE" ] || NODE=node');
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
  });
});

describe("hasZaiT3Instance", () => {
  test("is true only for a Z.AI instance in the T3 settings", async () => {
    const home = join(work, "home");
    expect(await hasZaiT3Instance({ home, env: {} })).toBe(false);
    const dir = join(t3Paths({ home, env: {} }).t3Home, "userdata");
    await mkdir(dir, { recursive: true });
    const write = async (ids: string[]) => await writeFile(join(dir, "settings.json"), JSON.stringify({ providerInstances: Object.fromEntries(ids.map((id) => [id, { driver: "acpRegistry" }])) }));
    await write(["t3-gemini-pool-acp", "t3-kimi-org-acp"]);
    expect(await hasZaiT3Instance({ home, env: {} })).toBe(false);
    await write(["t3-zai-pool-acp"]);
    expect(await hasZaiT3Instance({ home, env: {} })).toBe(true);
  });
});
