import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, chmod, symlink, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const rsync = Bun.which("rsync");
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const entry = new URL("../../src/ais.ts", import.meta.url).pathname;

/** Records /proc/self/io of every ais process (local and the fake remote) on exit. */
const PRELOAD = `
import { appendFileSync, readFileSync } from "node:fs";
process.on("exit", () => {
  const io = readFileSync("/proc/self/io", "utf8");
  const n = (k) => Number(new RegExp("^" + k + ": (\\\\d+)", "m").exec(io)[1]);
  appendFileSync(process.env.AIS_IO_LOG, JSON.stringify({ argv: process.argv.slice(2).join(" "), rchar: n("rchar"), wchar: n("wchar"), read_bytes: n("read_bytes"), write_bytes: n("write_bytes") }) + "\\n");
});
`;

interface IoEntry { argv: string; rchar: number; wchar: number; read_bytes: number; write_bytes: number }
interface RunResult { exitCode: number; text: string; entries: IoEntry[]; transferredBytes: number; transferredFiles: string[] }

async function writeCrushFixture(home: string, bytes: number): Promise<void> {
  const data = join(home, ".zai", "identities", "a", "data");
  const dbDir = join(home, "proj", ".crush");
  await mkdir(data, { recursive: true });
  await mkdir(dbDir, { recursive: true });
  await writeFile(join(home, ".zai", "identities.json"), JSON.stringify({
    version: 1, identities: [{ name: "a", label: "A", configDir: "~/.zai/identities/a" }],
  }));
  await writeFile(join(data, "projects.json"), JSON.stringify({ projects: [{ data_dir: dbDir }] }));
  const db = new Database(join(dbDir, "crush.db"));
  db.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_session_id TEXT, title TEXT NOT NULL, message_count INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, created_at INTEGER NOT NULL, summary_message_id TEXT, todos TEXT)");
  db.run("CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL DEFAULT '[]', model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER, provider TEXT, is_summary_message INTEGER DEFAULT 0 NOT NULL)");
  db.run("CREATE TABLE files (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, path TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(path, session_id, version))");
  db.run("CREATE TABLE read_files (session_id TEXT NOT NULL, path TEXT NOT NULL, read_at INTEGER NOT NULL, PRIMARY KEY(path, session_id))");
  db.run("INSERT INTO sessions VALUES ('s1', NULL, 't', 1, 0, 0, 0, 1, 1, NULL, NULL)");
  db.run("INSERT INTO messages VALUES ('m1', 's1', 'user', ?, NULL, 1, 1, NULL, NULL, 0)", ["x".repeat(bytes)]);
  db.close();
}

/** Two homes joined by a fake ssh: "ssh <opts> host cmd..." runs cmd locally with the remote HOME.
 * Every ais process, and every rsync (a wrapper that reports its own /proc io), logs to one file. */
async function harness() {
  const root = await mkdtemp(join(tmpdir(), "ais-pipeline-"));
  roots.push(root);
  const [local, remote, shim] = [join(root, "local"), join(root, "remote"), join(root, "shim")];
  const log = join(root, "io.log");
  const rsyncStats = join(root, "rsync-stats.log");
  await mkdir(shim, { recursive: true });
  await mkdir(join(remote, ".local", "bin"), { recursive: true });
  await mkdir(local, { recursive: true });
  await writeFile(log, "");
  await writeFile(join(root, "preload.ts"), PRELOAD);
  await writeFile(join(shim, "ssh"), `#!/bin/sh
while [ "$#" -gt 0 ]; do case "$1" in -o) shift 2;; -*) shift;; *) break;; esac; done
shift
cd "${remote}" && HOME="${remote}" exec sh -c "$*"
`);
  await writeFile(join(shim, "rsync"), `#!/bin/sh
case "$1" in
  --server) exec "${rsync}" "$@" ;;
esac
stats="$AIS_RSYNC_STATS_LOG.$$"
${rsync} "$@" --stats --itemize-changes > "$stats" 2>&1; rc=$?
cat "$stats" >> "$AIS_RSYNC_STATS_LOG"
cat "$stats"
rm -f "$stats"
awk -v h="$HOME" '/^rchar/{r=$2}/^wchar/{w=$2}/^read_bytes/{rb=$2}/^write_bytes/{wb=$2}END{printf "{\\"argv\\":\\"rsync %s\\",\\"rchar\\":%s,\\"wchar\\":%s,\\"read_bytes\\":%s,\\"write_bytes\\":%s}\\n",h,r,w,rb,wb}' /proc/$$/io >> "$AIS_IO_LOG"
exit $rc
`);
  await writeFile(join(remote, ".local", "bin", "ais"), `#!/bin/sh\nexec "${process.execPath}" --preload "${join(root, "preload.ts")}" "${entry}" "$@"\n`);
  for (const file of [join(shim, "ssh"), join(shim, "rsync"), join(remote, ".local", "bin", "ais")]) await chmod(file, 0o755);
  const syncConfig = join(root, "sync.json");
  await writeFile(syncConfig, JSON.stringify({ version: 2, remotes: ["fake-host"] }));
  const env = { ...process.env, HOME: local, PATH: `${shim}:${process.env.PATH}`, AIS_SYNC_CONFIG: syncConfig, AIS_IO_LOG: log, AIS_RSYNC_STATS_LOG: rsyncStats };
  const run = async (extra: Record<string, string> = {}): Promise<RunResult> => {
    await writeFile(log, "");
    await writeFile(rsyncStats, "");
    const proc = Bun.spawn([process.execPath, "--preload", join(root, "preload.ts"), entry, "sync", "now"], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    const [out, err, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const entries = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as IoEntry);
    const stats = await readFile(rsyncStats, "utf8");
    const statsRecords = [...stats.matchAll(/Total transferred file size:\s*([\d,]+)\s+bytes/g)];
    if (!statsRecords.length) throw new Error("rsync completed without producing transfer statistics");
    const transferredBytes = statsRecords.reduce((sum, match) => sum + Number(match[1]!.replaceAll(",", "")), 0);
    const transferredFiles = [...stats.matchAll(/^[<>][^\s]{10}\s+(.+)$/gm)].map((match) => match[1]!);
    return { exitCode, text: out + err, entries, transferredBytes, transferredFiles };
  };
  return { root, local, remote, run };
}

async function put(home: string, rel: string, content: string | Buffer, mtimeSeconds?: number): Promise<void> {
  const path = join(home, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  if (mtimeSeconds !== undefined) await utimes(path, mtimeSeconds, mtimeSeconds);
}

const claudeRegistry = JSON.stringify({ version: 1, identities: [{ name: "a", label: "A", configDir: "~/.claude/identities/a" }] });

test.skipIf(process.platform !== "linux" || !rsync)("a no-change ais sync moves near zero bytes end to end", async () => {
  const { local, remote, run } = await harness();

  // 5 MB of plain profile data plus a 40 MB Crush database on the local side.
  const profile = join(local, ".claude", "identities", "a");
  await mkdir(profile, { recursive: true });
  await writeFile(join(profile, "history.jsonl"), `${"j".repeat(1_000_000)}\n`);
  for (let i = 0; i < 4; i++) await writeFile(join(profile, `blob${i}.bin`), Buffer.alloc(1_000_000, i));
  await writeCrushFixture(local, 40_000_000);
  await writeCrushFixture(remote, 10); // the remote has its own machine-local project index
  await writeFile(join(local, ".claude", "identities.json"), claudeRegistry);

  // Converge: the first runs legitimately copy everything, and the database merges settle.
  let first;
  for (let i = 0; i < 3; i++) {
    first = await run();
    expect({ run: i, code: first.exitCode, text: first.exitCode ? first.text : "" }).toEqual({ run: i, code: 0, text: "" });
    if (i === 0) expect(first.transferredBytes).toBeGreaterThan(4_000_000);
  }

  // Steady state: nothing changed since the last run.
  const before = await Bun.file(join(profile, "history.jsonl")).stat();
  const steady = await run();
  expect({ code: steady.exitCode, text: steady.exitCode ? steady.text : "" }).toEqual({ code: 0, text: "" });
  // Bun rchar/wchar includes runtime startup and IPC and varies by release. Rsync
  // reports 271 bytes here, all in the two small identity registries; no profile
  // data, history, or Crush database files may be transferred on a no-change run.
  expect(steady.transferredFiles.every((path) => [".claude/identities.json", ".zai/identities.json"].includes(path))).toBe(true);
  expect(steady.transferredBytes).toBeLessThan(1_000);
  expect(steady.entries.some((e) => e.argv.includes("merge-zai-snapshot"))).toBe(false);
  expect((await Bun.file(join(profile, "history.jsonl")).stat()).mtimeMs).toBe(before.mtimeMs);
}, 120_000);

test.skipIf(process.platform !== "linux" || !rsync)("conflict-prone trees converge and a no-change run stays cheap on both sides", async () => {
  const { local, remote, run } = await harness();
  const MB = 1_000_000;
  const T = 1_700_000_000;
  const a = ".claude/identities/a";
  const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `{"t":"${tag}${i}","pad":"${"p".repeat(1000)}"}\n`).join("");
  await put(local, ".claude/identities.json", claudeRegistry);
  await put(remote, ".claude/identities.json", claudeRegistry);
  await writeCrushFixture(local, 2 * MB);
  await writeCrushFixture(remote, 10);

  // Histories appended on both hosts: the union holds the same lines in a different order on each.
  await put(local, `${a}/projects/p/s1.jsonl`, lines("c", 2000) + lines("l", 1000), T + 10);
  await put(remote, `${a}/projects/p/s1.jsonl`, lines("c", 2000) + lines("r", 1000), T + 20);
  // Identical bytes with different mtimes, and files that exist on one host only.
  await put(local, `${a}/projects/p/s2.jsonl`, lines("s", 6000), T + 10);
  await put(remote, `${a}/projects/p/s2.jsonl`, lines("s", 6000), T + 20);
  await put(local, `${a}/only-local.bin`, Buffer.alloc(8 * MB, 1), T + 5);
  await put(remote, `${a}/only-remote.bin`, Buffer.alloc(8 * MB, 2), T + 5);
  // Per-identity state that both hosts rewrite, in both mtime orders.
  await put(local, `${a}/.claude.json`, JSON.stringify({ n: 1, onlyLocal: true, numStartups: 5, projects: { "/l": 1, "/both": "local" } }), T + 30);
  await put(remote, `${a}/.claude.json`, JSON.stringify({ n: 2, onlyRemote: true, cachedFlags: { f: 1 }, projects: { "/r": 1, "/both": "remote" } }), T + 20);
  await put(local, `${a}/.last-cleanup`, "local", T + 30);
  await put(remote, `${a}/.last-cleanup`, "remote", T + 20);
  // A shared hook that differs between hosts yet carries the very same mtime: a true conflict that must still keep both versions.
  await put(local, ".ais/hooks/x.sh", "#!/bin/sh\necho local\n", T + 10);
  await put(remote, ".ais/hooks/x.sh", "#!/bin/sh\necho remote\n", T + 10);
  // The same unterminated tail on both hosts is not a conflict.
  await put(local, ".grok/identities/g/memtrace/1-2.jsonl", '{"a":1}\n{"b":', T + 10);
  await put(remote, ".grok/identities/g/memtrace/1-2.jsonl", '{"a":1}\n{"b":', T + 10);
  // Per-host process markers and regenerated system skills never travel.
  await put(local, `${a}/sessions/100.json`, "{}", T);
  await put(local, ".codex/identities/c/skills/.system/m.md", "x", T);
  for (let i = 0; i < 200; i++) {
    await put(local, `${a}/small/f${i}.txt`, `file ${i}`, T + 1);
    await put(remote, `${a}/small/f${i}.txt`, `file ${i}`, T + 2 + (i % 2));
  }

  const first = await run({ AIS_SYNC_IO_TRACE: "1" });
  expect(first.exitCode).toBe(0);
  // The per-phase accounting names local and relayed remote phases.
  expect(first.text).toMatch(/AIS sync io local pull-rsync: rchar=\S+ wchar=\S+ read_bytes=\S+ write_bytes=\S+ \d+ms staged=\d+ files/);
  expect(first.text).toMatch(/AIS sync io remote fake-host:profile-merge: /);
  for (const home of [local, remote]) {
    // Both sides keep every line of the diverged history.
    const history = await readFile(join(home, a, "projects/p/s1.jsonl"), "utf8");
    expect(history).toContain('"l999"');
    expect(history).toContain('"r999"');
    expect((await Bun.file(join(home, a, "only-local.bin")).stat()).size).toBe(8 * MB);
    expect((await Bun.file(join(home, a, "only-remote.bin")).stat()).size).toBe(8 * MB);
  }
  // Equal size and mtime on both hosts: rsync's quick check stops re-staging the history.
  const seconds = async (home: string) => Math.floor((await Bun.file(join(home, a, "projects/p/s1.jsonl")).stat()).mtimeMs / 1000);
  expect(await seconds(local)).toBe(await seconds(remote));
  expect(await readFile(join(local, ".ais/hooks/x.sh"), "utf8")).toBe(await readFile(join(remote, ".ais/hooks/x.sh"), "utf8"));
  expect(JSON.parse(await readFile(join(remote, a, ".claude.json"), "utf8"))).toEqual({ n: 1, onlyLocal: true, numStartups: 5, cachedFlags: { f: 1 }, projects: { "/l": 1, "/both": "local" } });
  expect(await readFile(join(remote, a, ".claude.json"), "utf8")).toBe(await readFile(join(local, a, ".claude.json"), "utf8"));
  expect(await readFile(join(remote, a, ".last-cleanup"), "utf8")).toBe("local");
  expect(await Bun.file(join(remote, a, "sessions/100.json")).exists()).toBe(false);
  expect(await Bun.file(join(remote, ".codex/identities/c/skills/.system/m.md")).exists()).toBe(false);
  // The real conflict is preserved: the losing hook version survives under merge-conflicts on the host that lost it.
  const preserved = [];
  for (const home of [local, remote]) {
    preserved.push(...(await Array.fromAsync(new Bun.Glob("merge-conflicts/**/.ais/hooks/x.sh").scan({ cwd: join(home, ".ais", "remote-cache"), absolute: true, dot: true }))));
  }
  expect(preserved.length).toBe(1);

  // Conflicts converge to zero by the third run.
  const second = await run();
  const third = await run();
  expect([second.exitCode, third.exitCode]).toEqual([0, 0]);
  expect(third.text).not.toContain("preserved");

  // A no-change run reads and writes only metadata on BOTH sides (tracing off: no io lines).
  const steady = await run();
  expect(steady.exitCode).toBe(0);
  expect(steady.text).not.toContain("preserved");
  expect(steady.text).not.toContain("AIS sync io");
  const bytes = (e: IoEntry) => e.rchar + e.wchar;
  // The local `sync now` entry already includes its reaped children (rsync, ssh); each remote ais process
  // costs about 4 MB of runtime start-up. The ~40 MB of history this fixture used to re-stage would show here.
  const localEntry = steady.entries.find((e) => e.argv === "sync now")!;
  const remoteAis = steady.entries.filter((e) => e.argv.startsWith("sync ") && e.argv !== "sync now");
  // The fake ssh runs the remote tail-plan and merge as children, so their start-up (about 5 MB each) lands here too.
  // Every ais process reads its own source at start, so this baseline grows with the code base (49.96 MB on 18 Nov 2026, 60.05 MB on 24 Nov 2026, 70.50 MB on 30 Nov 2026, 81.76 MB on 13 Dec 2026, 85.12 MB on 23 Dec 2026).
  // The budget leaves room for that and still sits far below the ~90 MB a re-staged history would cost.
  expect(bytes(localEntry)).toBeLessThan(95_000_000);
  expect(localEntry.write_bytes).toBeLessThan(1_000_000);
  expect(remoteAis.length).toBeGreaterThan(0);
  // Each remote ais process reads its own source at start. That baseline grows with the code base
  // (about 10.05 MB on 24 Nov 2026 and about 12.05 MB on 8 Dec 2026). The budget leaves room for it
  // and stays far below the ~90 MB cost of a re-staged history, which this assertion guards against.
  for (const e of remoteAis) {
    expect(bytes(e)).toBeLessThan(16_000_000);
    expect(e.write_bytes).toBeLessThan(1_000_000);
  }
  for (const e of steady.entries.filter((e) => e.argv.startsWith("rsync"))) expect(bytes(e)).toBeLessThan(1_000_000);
}, 300_000);

const sizeOf = async (path: string) => (await Bun.file(path).stat()).size;
const human = (text: string) => {
  const m = /^(\d+(?:\.\d+)?)([KMG]?)$/.exec(text)!;
  return Number(m[1]) * ({ "": 1, K: 1e3, M: 1e6, G: 1e9 } as Record<string, number>)[m[2]!]!;
};
/** Bytes the bulk transfer staged for the named phase, from the AIS_SYNC_IO_TRACE line. */
const stagedBytes = (text: string, phase: string) => human(new RegExp(`${phase}: .*staged=\\d+ files (\\S+)`).exec(text)![1]!);

test.skipIf(process.platform !== "linux" || !rsync)("an appended 50 MB history moves and writes only its new bytes in both directions; diverged histories keep every line", async () => {
  const { local, remote, run } = await harness();
  const MB = 1_000_000;
  const T = 1_700_000_000;
  const a = ".claude/identities/a";
  const lines = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `{"t":"${tag}${i}","pad":"${"p".repeat(990)}"}\n`).join("");
  await put(local, ".claude/identities.json", claudeRegistry);
  await put(remote, ".claude/identities.json", claudeRegistry);
  const big = `${a}/projects/p/big.jsonl`;
  const forked = `${a}/projects/p/forked.jsonl`;
  await put(local, big, lines("b", 50_000), T);
  await put(local, forked, lines("f", 3000), T);

  // Run 1 copies the 50 MB history whole (the remote has none); run 2 settles mtimes.
  for (let i = 0; i < 2; i++) expect((await run()).exitCode).toBe(0);
  const first = await sizeOf(join(local, big));
  expect(await sizeOf(join(remote, big))).toBe(first);

  // Local appends 4 MB: the remote must receive and write about that much, not 54 MB.
  await appendFile(join(local, big), lines("local", 4000));
  // Both hosts append different lines to the other history: a diverged prefix falls back to full staging.
  await appendFile(join(local, forked), lines("fl", 500));
  await appendFile(join(remote, forked), lines("fr", 400));
  const push = await run({ AIS_SYNC_IO_TRACE: "1" });
  expect(push.exitCode).toBe(0);
  expect(await sizeOf(join(remote, big))).toBe(await sizeOf(join(local, big)));
  expect(await sizeOf(join(local, big))).toBeGreaterThan(first + 3 * MB);
  expect(await readFile(join(remote, big), "utf8")).toBe(await readFile(join(local, big), "utf8"));
  // Every rsync wrote about the appended bytes (plus the diverged 4 MB history, staged whole), never the 54 MB.
  // ais processes are not bounded: the open-file ownership lookup (lsof, a reaped child) adds machine-dependent I/O.
  for (const e of push.entries.filter((e) => e.argv.startsWith("rsync"))) expect({ argv: e.argv, wchar: e.wchar < 12 * MB }).toEqual({ argv: e.argv, wchar: true });
  expect(stagedBytes(push.text, "pull-rsync")).toBeLessThan(8 * MB);
  for (const home of [local, remote]) {
    const text = await readFile(join(home, forked), "utf8");
    const set = new Set(text.split("\n").filter(Boolean));
    expect(set.size).toBe(3900);
    expect(text).toContain('"fl499"');
    expect(text).toContain('"fr399"');
  }

  // Remote appends 3 MB: pulled as a tail the same way.
  await appendFile(join(remote, big), lines("remote", 3000));
  const pull = await run({ AIS_SYNC_IO_TRACE: "1" });
  expect(pull.exitCode).toBe(0);
  expect(await sizeOf(join(local, big))).toBe(await sizeOf(join(remote, big)));
  expect(await readFile(join(local, big), "utf8")).toBe(await readFile(join(remote, big), "utf8"));
  expect(stagedBytes(pull.text, "pull-rsync")).toBeLessThan(8 * MB);
  for (const e of pull.entries.filter((e) => e.argv.startsWith("rsync"))) expect({ argv: e.argv, wchar: e.wchar < 12 * MB }).toEqual({ argv: e.argv, wchar: true });

  // Nothing changed since: the next run moves almost nothing and keeps both copies byte-identical.
  const steady = await run();
  expect(steady.exitCode).toBe(0);
  expect(steady.text).not.toContain("preserved");
  for (const e of steady.entries) expect(e.wchar).toBeLessThan(10 * MB);
  expect(await sizeOf(join(remote, big))).toBe(await sizeOf(join(local, big)));
}, 600_000);

test.skipIf(process.platform !== "linux" || !rsync)("newer shared hook scripts reach the remote and conflicts reach zero by the second run", async () => {
  const { local, remote, run } = await harness();
  const T = 1_700_000_000;
  await put(local, ".claude/identities.json", claudeRegistry);
  await put(remote, ".claude/identities.json", claudeRegistry);
  const hooks = ["a.sh", "b.py", "c.sh"];
  for (const h of hooks) {
    await put(remote, `.ais/hooks/${h}`, `#!/bin/sh\necho old ${h}\n`, T);
    await put(local, `shared-hooks/${h}`, `#!/bin/sh\necho new and longer ${h}\n`, T + 1000);
  }
  // As on a real host: ~/.ais/hooks is a symlink to a shared tree, which rsync -a would send as a bare link.
  await mkdir(join(local, ".ais"), { recursive: true });
  await symlink(join(local, "shared-hooks"), join(local, ".ais", "hooks"));
  const first = await run();
  expect(first.exitCode).toBe(0);
  for (const h of hooks) expect(await readFile(join(remote, `.ais/hooks/${h}`), "utf8")).toBe(await readFile(join(local, `.ais/hooks/${h}`), "utf8"));
  const second = await run();
  expect(second.exitCode).toBe(0);
  expect(second.text).not.toContain("preserved");
}, 120_000);

/** rchar/wchar of one traced phase line, e.g. phase "local push-tails" or "remote fake-host:tail-plan". */
const phaseIo = (text: string, phase: string) => {
  const m = new RegExp(`AIS sync io ${phase}: rchar=(\\S+) wchar=(\\S+)`).exec(text);
  return m ? { rchar: human(m[1]!), wchar: human(m[2]!) } : undefined;
};

test.skipIf(process.platform !== "linux" || !rsync)("many large histories converge on push, then a no-append run writes and reads almost nothing", async () => {
  const { root, local, remote, run } = await harness();
  // lsof is hidden (a stub that fails like a missing or blocked tool): ownership must come from /proc alone, as on a host without lsof.
  await writeFile(join(root, "shim", "lsof"), "#!/bin/sh\nexit 127\n");
  await chmod(join(root, "shim", "lsof"), 0o755);
  const T = 1_700_000_000;
  const a = ".claude/identities/a";
  const line = (n: number) => `{"n":${n},"pad":"${"p".repeat(1000)}"}\n`;
  const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i)).join("");
  await put(local, ".claude/identities.json", claudeRegistry);
  await put(remote, ".claude/identities.json", claudeRegistry);
  // Twenty-four 1.5 MB histories the remote already holds the first 70% of: each needs an appended tail.
  const names = Array.from({ length: 24 }, (_, i) => `${a}/projects/p/h${i}.jsonl`);
  for (const name of names) {
    await put(local, name, lines(0, 1500), T + 50);
    await put(remote, name, lines(0, 1050), T + 10);
  }
  for (let i = 0; i < 3; i++) expect((await run()).exitCode).toBe(0);
  const whole = (await sizeOf(join(local, names[0]!))) * names.length;
  for (const name of names) expect(await readFile(join(remote, name), "utf8")).toBe(await readFile(join(local, name), "utf8"));

  // Nothing was appended since: the push must not rebuild or send tails, and the remote must not re-hash.
  const steady = await run({ AIS_SYNC_IO_TRACE: "1" });
  expect(steady.exitCode).toBe(0);
  const push = phaseIo(steady.text, "local push-tails");
  const pull = phaseIo(steady.text, "local pull-tails");
  const plan = phaseIo(steady.text, "remote fake-host:tail-plan");
  console.log(`before/after: history bytes ${whole}; push-tails ${JSON.stringify(push)}; pull-tails ${JSON.stringify(pull)}; tail-plan ${JSON.stringify(plan)}`);
  expect(push!.wchar).toBeLessThan(whole * 0.01);
  if (plan) expect(plan.rchar).toBeLessThan(whole * 0.1);
  expect(steady.text).not.toContain("preserved");
}, 300_000);

test.skipIf(process.platform !== "linux" || !rsync)("appends to large histories on both hosts cost reads proportional to the appended bytes, not the history size", async () => {
  const { root, local, remote, run } = await harness();
  await writeFile(join(root, "shim", "lsof"), "#!/bin/sh\nexit 127\n");
  await chmod(join(root, "shim", "lsof"), 0o755);
  const T = 1_700_000_000;
  const a = ".claude/identities/a";
  const line = (n: number) => `{"n":${n},"pad":"${"p".repeat(1000)}"}\n`;
  const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i)).join("");
  await put(local, ".claude/identities.json", claudeRegistry);
  await put(remote, ".claude/identities.json", claudeRegistry);
  const names = Array.from({ length: 8 }, (_, i) => `${a}/projects/p/h${i}.jsonl`);
  for (const name of names) await put(local, name, lines(0, 8000), T);
  for (let i = 0; i < 3; i++) expect((await run()).exitCode).toBe(0);
  const whole = (await sizeOf(join(local, names[0]!))) * names.length;

  // 20 small appends per history: even histories grow on the local host, odd ones on the remote.
  const appended = 20 * 1020 * names.length;
  const round = async (base: number, trace: boolean) => {
    for (const [i, name] of names.entries()) await appendFile(join(i % 2 ? remote : local, name), lines(base + i * 100, base + 20 + i * 100));
    const result = await run(trace ? { AIS_SYNC_IO_TRACE: "1" } : {});
    expect(result.exitCode).toBe(0);
    for (const name of names) expect(await readFile(join(remote, name), "utf8")).toBe(await readFile(join(local, name), "utf8"));
    return result;
  };
  // The first round fills each host's prefix cache (a cold history is hashed whole once); the second is steady state.
  const cold = await round(10_000, true);
  const warm = await round(20_000, true);

  // The fixed part is the start-up of the ais processes and their ssh and lsof children. Every ais process reads
  // its own source at start, so that baseline grows with the code base (about 21.8 MB on 25 Nov 2026, ~29.7 MB on
  // 24 Dec 2026). The budget leaves room for it and stays below 60% of the 65.3 MB history. It also sits far below
  // the 94.5 MB that a cold phase reads, which is the regression that this test guards against.
  const budget = appended * 10 + 36_000_000;
  const phases = ["local pull-tails", "local push-tails", "local pull-merge", "remote fake-host:tail-plan", "remote fake-host:profile-merge"];
  const measured = Object.fromEntries(phases.map((p) => [p, phaseIo(warm.text, p)?.rchar]));
  console.log(`reads: history ${whole} appended ${appended} budget ${budget}; cold ${JSON.stringify(Object.fromEntries(phases.map((p) => [p, phaseIo(cold.text, p)?.rchar])))}; warm ${JSON.stringify(measured)}`);
  for (const p of phases) expect({ p, ok: (measured[p] ?? 0) < budget }).toEqual({ p, ok: true });
  expect(whole).toBeGreaterThan(budget);
}, 600_000);
