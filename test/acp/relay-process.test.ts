import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { kimiAdapter } from "../../src/acp/kimi-turn.ts";
import { adapterFor, agentEndMessage, END_MESSAGE_MAX, LineSplitter, MAX_LINE_BYTES, MAX_TURN_BUSY_RETRIES, MAX_TURN_BUSY_RETRY_DELAY_MS, OVERSIZED_LINE_RPC_CODE, parseTurnBusyRetryDelays, recoverJsonRpcMetaFromSamples, runAcpRelay, STDOUT_HIGH_WATERMARK_BYTES, STDOUT_LOW_WATERMARK_BYTES, STDOUT_PER_LINE_OVERHEAD_BYTES, StdoutBackpressure, type OversizedLineInfo, type RelayProcessOptions } from "../../src/acp/relay-process.ts";
import { EMPTY_TURN_NOTICE, ERROR_SOURCE, SESSION_RESUME_ERROR_CODE, TURN_FAILED_CODE } from "../../src/acp/relay.ts";
import { LimitSnoozer, type McpCaller, type McpEndpoint } from "../../src/acp/limit-snooze.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

const root = await mkdtemp(join(tmpdir(), "ais-acp-relay-"));
afterAll(() => rm(root, { recursive: true, force: true }));

/**
 * A stand-in ACP agent. It answers `initialize` and `session/new`, and each `session/prompt` by the prompt's text:
 * - "fail": writes a failed `turn.ended` line to its session log as kimi-code does, then answers `end_turn`;
 * - "ok": sends a message chunk, writes a completed `turn.ended`, answers `end_turn`;
 * - "empty": answers `end_turn` with no output and no log line;
 * - "rpc": answers a JSON-RPC error with a generic message and the reason in `data`.
 * It writes the arguments and one environment variable it got to stderr-free files, so the test can check them.
 */
const AGENT = `
const fs = require("node:fs");
const path = require("node:path");
const log = process.env.FAKE_WIRE_LOG;
fs.writeFileSync(process.env.FAKE_SEEN, JSON.stringify({ args: process.argv.slice(2), marker: process.env.FAKE_MARKER }));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const ended = (reason, error) => fs.appendFileSync(log, JSON.stringify({ type: "turn.ended", time: 1, reason, ...(error ? { error } : {}) }) + "\\n");
const retrying = (reset) => fs.appendFileSync(log, JSON.stringify({ type: "turn.step.retrying", agentId: "main", turnId: 0, step: 1, failedAttempt: 1, nextAttempt: 2, maxAttempts: 10, delayMs: 256304000, errorName: "APIProviderRateLimitError", errorMessage: "You've hit your usage limit (SYNTHETIC_FIXTURE). Resets at " + reset + ".", statusCode: 429, time: 5000 }) + "\\n");
let openPrompt = null;
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "session_fake" } });
    else if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text;
      if (text === "fail") { ended("failed", { code: "provider.api_error", message: "Invalid request Error", retryable: false, details: { statusCode: 400 } }); send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); }
      else if (text === "ok") { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session_fake", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } }); ended("completed"); send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); }
      else if (text === "empty") send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      else if (text === "limit") { openPrompt = m.id; retrying(process.env.FAKE_RESET); } // sleeps until cancelled
      else if (text === "burst") { openPrompt = m.id; retrying(process.env.FAKE_BURST_RESET); } // short reset, no snooze
      else if (text === "rpc") send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error", data: { details: "API error (status 500): upstream down" } } });
      else if (text === "exit") process.exit(7);
      else if (text === "die") { process.stderr.write("boom: out of memory SYNTHETIC_FIXTURE\\n"); process.kill(process.pid, "SIGKILL"); }
      else if (text === "fail7") { process.stderr.write("fatal: cannot read config key=sk-SYNTHETIC_FIXTURE_abcdefgh1234\\n"); process.exit(1); }
      else if (text === "hang") { openPrompt = m.id; fs.writeFileSync(process.env.FAKE_SEEN + ".ready", "1"); }
      else if (text === "stubborn") { openPrompt = m.id; process.on("SIGTERM", () => {}); fs.writeFileSync(process.env.FAKE_SEEN + ".ready", "1"); }
      else if (text === "answer-then-exit") { send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); setTimeout(() => process.exit(3), 20); }
      else if (text === "wake") { send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); setTimeout(() => send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "session_fake", options: [{ optionId: "approve", name: "Approve once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }], toolCall: { toolCallId: "t1", title: "Bash" } } }), 50); }
    } else if (m.method === "session/cancel") {
      ended("cancelled");
      if (openPrompt !== null) { send({ jsonrpc: "2.0", id: openPrompt, result: { stopReason: "end_turn" } }); openPrompt = null; }
    } else if (m.id === "perm-1") {
      fs.writeFileSync(process.env.FAKE_SEEN + ".perm", JSON.stringify(m));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session_fake", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "permission answered" } } } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

async function start(name: string, opts: { limit?: LimitSnoozer; inTurnWatchMs?: number; env?: Record<string, string | undefined>; extra?: Partial<RelayProcessOptions> } = {}) {
  const reset = new Date(Date.now() + 3 * 3600_000).toISOString(); // a long reset, over the two-minute horizon
  const burstReset = new Date(Date.now() + 30_000).toISOString(); // a short burst reset, under the horizon
  const dir = join(root, name);
  const home = join(dir, "kimi-home");
  const logDir = join(home, "sessions", "wd_synthetic", "session_fake", "agents", "main");
  await mkdir(logDir, { recursive: true });
  const wire = join(logDir, "wire.jsonl");
  await writeFile(wire, "");
  const script = join(dir, "agent.cjs");
  await writeFile(script, AGENT);
  const seen = join(dir, "seen.json");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines: string[] = [];
  let pending = "";
  let wake: (() => void) | undefined;
  stdout.on("data", (d: Buffer) => {
    pending += d.toString("utf8");
    for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
      lines.push(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
    }
    wake?.();
  });
  const notes: string[] = [];
  const stderr = new PassThrough();
  let errText = "";
  stderr.on("data", (d: Buffer) => (errText += d.toString("utf8")));
  const exit = runAcpRelay({
    command: process.execPath,
    args: [script, "acp", "--flag=value with space"],
    env: { ...process.env, FAKE_WIRE_LOG: wire, FAKE_SEEN: seen, FAKE_MARKER: "SYNTHETIC_FIXTURE_env", FAKE_RESET: reset, FAKE_BURST_RESET: burstReset, ...opts.env },
    adapter: kimiAdapter(home),
    stdin,
    stdout,
    log: (l) => notes.push(l),
    stderr,
    agentName: "zcode",
    ...(opts.extra ?? {}),
    ...(opts.limit ? { limit: opts.limit } : {}),
    ...(opts.inTurnWatchMs !== undefined ? { inTurnWatchMs: opts.inTurnWatchMs } : {}),
  });
  let read = 0;
  /** The next `count` lines the client gets. */
  const next = async (count: number): Promise<Array<Record<string, any>>> => {
    const deadline = Date.now() + 10_000;
    while (lines.length < read + count) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(r, 50);
      });
    }
    const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
    read += count;
    return out;
  };
  const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);
  const prompt = (id: number, text: string) => send({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "session_fake", prompt: [{ type: "text", text }] } });
  return { stdin, send, prompt, next, exit, notes, seen, lines, reset, burstReset, stderrText: () => errText };
}

test("a client talks to the agent through the relay: failed, good, empty and error turns", async () => {
  const a = await start("turns");
  a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
  expect(await a.next(1)).toEqual([{ jsonrpc: "2.0", id: 0, result: { protocolVersion: 1, agentCapabilities: {} } }]);
  a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
  expect((await a.next(1))[0]!.result).toEqual({ sessionId: "session_fake" });

  // The wedge as T3 Code saw it: the agent answers end_turn for a turn its own log says failed.
  a.prompt(2, "fail");
  const [failed] = await a.next(1);
  expect(failed).toEqual({
    jsonrpc: "2.0",
    id: 2,
    error: { code: TURN_FAILED_CODE, message: "Turn failed: Invalid request Error (HTTP 400, provider.api_error)", data: { source: "ais-acp-relay", code: "provider.api_error", status: 400, retryable: false } },
  });

  a.prompt(3, "ok");
  const good = await a.next(2);
  expect(good[0]!.params.update.content.text).toBe("hello");
  expect(good[1]).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

  a.prompt(4, "empty");
  const empty = await a.next(2);
  expect(empty[0]!.params.update).toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: EMPTY_TURN_NOTICE } });
  expect(empty[1]).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });

  a.prompt(5, "rpc");
  expect((await a.next(1))[0]!.error).toEqual({ code: -32603, message: "API error (status 500): upstream down", data: { details: "API error (status 500): upstream down" } });

  a.stdin.end();
  expect(await a.exit).toBe(0);
  expect(JSON.parse(await Bun.file(a.seen).text())).toEqual({ args: ["acp", "--flag=value with space"], marker: "SYNTHETIC_FIXTURE_env" });
  expect(a.notes).toEqual([
    "acp-relay: failed turn reported as an error (provider.api_error, HTTP 400)",
    "acp-relay: empty turn, notice added",
    "acp-relay: prompt error given its reason (code -32603)",
  ]);
}, 30_000);

test("output the client has not read yet is not lost when the agent exits", async () => {
  // An agent that prints 4 MiB in 64 lines and exits at once; the client starts to read 500 ms later.
  const dir = join(root, "flush");
  await mkdir(dir, { recursive: true });
  const script = join(dir, "big.cjs");
  await writeFile(script, 'const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { x: "a".repeat(65536 - 60) } }) + "\\n"; for (let i = 0; i < 64; i++) process.stdout.write(line); process.stdout.write("tail-without-newline");');
  const stdout = new PassThrough({ highWaterMark: 1024 });
  stdout.pause();
  let bytes = 0;
  let last = "";
  setTimeout(() => {
    stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      last = (last + d.toString("utf8")).slice(-20);
    });
    stdout.resume();
  }, 500);
  const code = await runAcpRelay({ command: process.execPath, args: [script], stdin: new PassThrough(), stdout, log: () => {} });
  expect(code).toBe(0);
  const one = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { x: "a".repeat(65536 - 60) } }).length + 1;
  expect(bytes).toBe(64 * one + "tail-without-newline".length);
  expect(last).toBe("tail-without-newline");
}, 30_000);

test("the relay ends with the agent's exit code", async () => {
  const a = await start("exit");
  a.prompt(1, "exit");
  expect(await a.exit).toBe(7);
}, 30_000);

/** Waits until the stand-in agent has the open prompt (a loaded host can start it late). */
async function ready(a: { seen: string }): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await Bun.file(`${a.seen}.ready`).exists())) {
    if (Date.now() > deadline) throw new Error("the agent never got the prompt");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("an agent that ends with a prompt open", () => {
  test("it exits with a code: each open prompt gets one error with the reason, and stderr still reaches the client", async () => {
    const a = await start("end-code");
    a.prompt(1, "hang");
    a.prompt(2, "fail7"); // the agent exits at this prompt; prompt 1 is open too
    expect(await a.exit).toBe(1);
    const parsed = a.lines.map((l) => JSON.parse(l));
    const receipts = parsed.filter((x) => x.method === "_ais/steer_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.params).toMatchObject({ promptRequestId: 2, state: "unconsumed_on_turn_end", reason: "agent_ended" });
    const answers = parsed.filter((x) => x.id !== undefined);
    expect(answers.map((x) => x.id).sort()).toEqual([1, 2]);
    for (const x of answers) {
      expect(x.error.code).toBe(TURN_FAILED_CODE);
      expect(x.error.message).toContain("The ACP agent zcode stopped during the turn: it exited with code 1.");
      expect(x.error.message).toContain("Last agent output: fatal: cannot read config key=");
      expect(x.error.message).not.toContain("SYNTHETIC_FIXTURE_abcdefgh1234"); // redacted
      expect(x.error.message.length).toBeLessThan(END_MESSAGE_MAX);
      expect(x.error.data).toMatchObject({ source: "ais-acp-relay", reason: "agent_ended", exitCode: 1 });
    }
    expect(a.stderrText()).toContain("fatal: cannot read config key="); // the client still gets the agent's stderr, unchanged
    expect(a.stderrText()).toContain("sk-SYNTHETIC_FIXTURE_abcdefgh1234");
  }, 30_000);

  test("it is ended by a signal the relay never saw: the message says only the agent was stopped", async () => {
    const a = await start("end-signal");
    a.prompt(1, "die");
    expect(await a.exit).toBe(137);
    const [err] = await a.next(1);
    expect(err!.id).toBe(1);
    expect(err!.error.message).toContain("it was ended by SIGKILL.");
    expect(err!.error.message).toContain("The relay received no signal");
    expect(err!.error.message).toContain("boom: out of memory");
    expect(err!.error.data).toMatchObject({ signal: "SIGKILL" });
    expect(a.lines.length).toBe(1);
  }, 30_000);

  test("the relay gets SIGTERM first: the signal is forwarded, and the error names the outside stop", async () => {
    const a = await start("relay-sigterm");
    a.prompt(1, "hang");
    await ready(a); // the agent has the prompt
    process.emit("SIGTERM");
    expect(await a.exit).toBe(143);
    const [err] = await a.next(1);
    expect(err!.id).toBe(1);
    expect(err!.error.message).toContain("it was ended by SIGTERM.");
    expect(err!.error.message).toContain("The relay received SIGTERM first, so something outside the agent stopped its process group or systemd scope.");
    expect(err!.error.data).toMatchObject({ signal: "SIGTERM", relaySignal: "SIGTERM" });
    expect(a.lines.length).toBe(1);
  }, 30_000);

  test("an agent that ignores the signal is stopped after the grace time, and the prompt is still answered", async () => {
    const a = await start("relay-stubborn", { extra: { signalGraceMs: 300 } });
    a.prompt(1, "stubborn");
    await ready(a);
    process.emit("SIGTERM");
    expect(await a.exit).toBe(143);
    const [err] = await a.next(1);
    expect(err!.error.message).toContain("it did not end within 0.3 seconds after the relay received SIGTERM, so the relay stopped it.");
    expect(a.lines.length).toBe(1);
  }, 30_000);

  test("a prompt the agent already answered is not answered a second time", async () => {
    const a = await start("no-double");
    a.prompt(1, "answer-then-exit");
    a.prompt(2, "hang");
    expect(await a.exit).toBe(3);
    const answers = a.lines.map((l) => JSON.parse(l)).filter((x) => x.id !== undefined); // the empty-turn notice has no id
    expect(answers.map((x) => x.id)).toEqual([1, 2]);
    expect(answers[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
    expect(answers[1].error.message).toContain("it exited with code 3.");
  }, 30_000);

  test("no prompt open: the stream ends with no extra line", async () => {
    const a = await start("no-open");
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.prompt(1, "ok");
    await a.next(2);
    a.prompt(2, "exit");
    a.stdin.end();
    // prompt 2 is open, so it gets one; the answered prompt 1 does not
    expect(await a.exit).toBe(7);
    expect(a.lines.map((l) => JSON.parse(l).id).filter((id) => id !== undefined)).toEqual([0, 1, 2]);
  }, 30_000);

  test("lines pass byte for byte: odd spacing, key order and unicode stay as the agent wrote them", async () => {
    const dir = join(root, "bytes");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "echo.cjs");
    const payload = '{ "jsonrpc":"2.0",  "method":"session/update","params":{"z":1,"a":"é\u00e9 ✓"} }';
    await writeFile(script, `process.stdout.write(${JSON.stringify(`${payload}
`)}); process.stdin.on("data", (d) => process.stdout.write(d)); process.stdin.on("end", () => process.exit(0));`);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let got = "";
    stdout.on("data", (d: Buffer) => (got += d.toString("utf8")));
    const done = runAcpRelay({ command: process.execPath, args: [script], stdin, stdout, stderr: new PassThrough(), log: () => {} });
    stdin.write("client  line  one\n");
    await new Promise((r) => setTimeout(r, 300));
    stdin.end();
    expect(await done).toBe(0);
    expect(got.startsWith(`${payload}\n`)).toBe(true);
    expect(got).toContain("client  line  one");
  }, 30_000);

  test("agentEndMessage: a start error, and a long stderr tail stays under the limit with its last lines", () => {
    expect(agentEndMessage({ agent: "zcode", code: null, signal: null, startError: "spawn ENOENT" })).toBe("The ACP agent zcode could not start: spawn ENOENT");
    const tail = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(100)}`).join("\n");
    const m = agentEndMessage({ agent: "zcode", code: 2, signal: null, stderrTail: tail });
    expect(m.length).toBeLessThanOrEqual(END_MESSAGE_MAX);
    expect(m).toContain("line 199");
    expect(m).not.toContain("line 100 ");
  });
});

describe("an agent whose helper process keeps its output open", () => {
  const PROMPT = '{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{"sessionId":"s1"}}\n';
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  async function waitFor(file: string): Promise<string> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const f = Bun.file(file);
      if (await f.exists()) {
        const t = (await f.text()).trim();
        if (t !== "") return t;
      }
      if (Date.now() > deadline) throw new Error(`${file} never appeared`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  test("a helper that inherits stderr does not keep the relay waiting: the prompt gets its error within a second", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const t0 = Date.now();
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", "read l; sleep 3 >/dev/null </dev/null & exit 1"], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false });
    stdin.write(PROMPT);
    expect(await done).toBe(1);
    expect(Date.now() - t0).toBeLessThan(2000);
    const answers = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(answers.length).toBe(1);
    expect(answers[0].id).toBe(7);
    expect(answers[0].error.message).toContain("it exited with code 1.");
  }, 30_000);

  test("a line a helper writes to stdout after the error answer is not passed on", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const late = '{"jsonrpc":"2.0","method":"session/update","params":{"late":true}}';
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", `read l; (sleep 1.2; echo '${late}') >&1 2>/dev/null & exit 1`], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false });
    stdin.write(PROMPT);
    expect(await done).toBe(1);
    await new Promise((r) => setTimeout(r, 1800)); // the helper writes now
    const lines = out.trim().split("\n");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!).error.message).toContain("it exited with code 1.");
    expect(out).not.toContain("late");
  }, 30_000);

  test("a helper that holds stdout after the agent exits is stopped, and the message says the agent exited", async () => {
    const dir = join(root, "orphan-stdout");
    await mkdir(dir, { recursive: true });
    const pidFile = join(dir, "helper.pid");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", `read l; (sleep 31 & echo $! > ${pidFile}; wait) & while [ ! -s ${pidFile} ]; do sleep 0.05; done; exit 3`], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false });
    stdin.write(PROMPT);
    const pid = Number(await waitFor(pidFile));
    expect(await done).toBe(3);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid)).toBe(false);
    const err = JSON.parse(out.trim().split("\n")[0]!);
    expect(err.error.message).toContain("it exited with code 3. Its output stayed open for 500 ms after that, so the relay stopped waiting for it.");
    expect(err.error.message).not.toContain("more than");
  }, 30_000);

  test("a helper that closed its output is stopped too after a normal exit", async () => {
    const dir = join(root, "orphan-normal");
    await mkdir(dir, { recursive: true });
    const pidFile = join(dir, "helper.pid");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.resume();
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", `read l; sleep 31 >/dev/null 2>&1 </dev/null & echo $! > ${pidFile}; exit 0`], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false });
    stdin.write(PROMPT);
    const pid = Number(await waitFor(pidFile));
    expect(await done).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(pid)).toBe(false);
  }, 30_000);

  test("a signal reaches the agent's helper too: nothing is left running after the relay ends", async () => {
    const dir = join(root, "orphan");
    await mkdir(dir, { recursive: true });
    const pidFile = join(dir, "helper.pid");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.resume();
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", `read l; sleep 31 & echo $! > ${pidFile}; wait`], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false, signalGraceMs: 2000 });
    stdin.write(PROMPT);
    const pid = Number(await waitFor(pidFile));
    expect(alive(pid)).toBe(true);
    process.emit("SIGTERM");
    expect(await done).toBe(143);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(pid)).toBe(false);
  }, 30_000);

  test("an agent that ignores the signal: the group is killed after the grace time, helper included", async () => {
    const dir = join(root, "orphan-stubborn");
    await mkdir(dir, { recursive: true });
    const pidFile = join(dir, "helper.pid");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const done = runAcpRelay({ command: "/bin/sh", args: ["-c", `trap "" TERM; read l; sleep 31 & echo $! > ${pidFile}; wait`], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false, signalGraceMs: 1000 });
    stdin.write(PROMPT);
    const pid = Number(await waitFor(pidFile));
    process.emit("SIGTERM");
    expect(await done).toBe(143);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(pid)).toBe(false);
    const err = JSON.parse(out.trim().split("\n")[0]!);
    expect(err.error.message).toContain("it did not end within 1 second after the relay received SIGTERM, so the relay stopped it.");
  }, 30_000);
});

test("the end message separates an agent that did not end from one whose output stayed open, with singular and plural seconds", () => {
  const base = { agent: "zcode", code: null, signal: null, relaySignal: "SIGTERM" as const };
  expect(agentEndMessage({ ...base, timedOut: { graceMs: 1000 } })).toContain("it did not end within 1 second after the relay received SIGTERM, so the relay stopped it.");
  expect(agentEndMessage({ ...base, timedOut: { graceMs: 3000 } })).toContain("it did not end within 3 seconds after");
  // the agent ended and its output stayed open: the message says the agent ended, never "more than N seconds"
  const open = agentEndMessage({ agent: "zcode", code: 3, signal: null, outputOpen: { drainMs: 500 } });
  expect(open).toContain("it exited with code 3. Its output stayed open for 500 ms after that, so the relay stopped waiting for it.");
  expect(open).not.toContain("more than");
  expect(agentEndMessage({ agent: "zcode", code: null, signal: "SIGKILL", outputOpen: { drainMs: 500 } })).toContain("it was ended by SIGKILL. Its output stayed open for 500 ms after that");
  expect(agentEndMessage({ agent: "zcode", code: 0, signal: null })).not.toContain("output stayed open");
});

test("a stderr tail that was cut loses its partial first line, and secrets in it are redacted", () => {
  const idKey = `${"0123456789abcdef".repeat(2)}.${"AbCdEfGh".repeat(2)}`; // built here, not written out: no key-shaped literal
  const tail = ["ial first line", "fatal: password=hunter2extra", "token: SYNTHETIC_FIXTURE_tok", `x-api-key: ${idKey}`].join("\n");
  const cut = agentEndMessage({ agent: "zcode", code: 1, signal: null, stderrTail: tail, stderrCut: true });
  expect(cut).not.toContain("ial first line");
  expect(cut).toContain("fatal: password=[redacted]");
  expect(cut).toContain("token: [redacted]");
  expect(cut).not.toContain("hunter2extra");
  expect(cut).not.toContain("AbCdEfGh");
  expect(agentEndMessage({ agent: "zcode", code: 1, signal: null, stderrTail: tail })).toContain("ial first line"); // not cut: kept
});

test("an agent that cannot start gives 127 and a note", async () => {
  const notes: string[] = [];
  const code = await runAcpRelay({ command: join(root, "no-such-agent"), args: [], stdin: new PassThrough(), stdout: new PassThrough(), log: (l) => notes.push(l) });
  expect(code).toBe(127);
  expect(notes[0]).toContain("acp-relay: cannot start");
}, 30_000);

test("adapterFor: kimi-code reads its session log, other agents have no adapter", () => {
  const kimi = adapterFor("kimi-code", { KIMI_CODE_HOME: join(root, "h") });
  expect(kimi?.turnOutcome).toBeDefined();
  expect(kimi?.inTurnLimit).toBeDefined(); // the in-turn watch is kimi-specific
  expect(adapterFor("grok-build", {})).toBeUndefined();
  expect(adapterFor("glm-acp-agent", {})).toBeUndefined();
});

test("regression: a permission request from a turn the agent started itself is answered cancelled, never sent to the client", async () => {
  const t = await start("wake");
  t.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
  t.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
  await t.next(2);
  t.prompt(3, "wake"); // the turn ends; 50 ms later the agent asks permission with no prompt open
  const [notice, end] = await t.next(2);
  expect(end!.id).toBe(3);
  expect(notice!.method).toBe("session/update");
  const [after] = await t.next(1); // the agent got its answer and went on; the client never saw the request
  expect(after!.params.update.content.text).toBe("permission answered");
  expect(t.lines.some((l) => l.includes("session/request_permission"))).toBe(false);
  const { readFile } = await import("node:fs/promises");
  expect(JSON.parse(await readFile(`${t.seen}.perm`, "utf8")).result).toEqual({ outcome: { outcome: "cancelled" } });
  expect(t.notes).toContain("acp-relay: permission asked with no prompt open, nobody can answer: cancelled");
  t.stdin.end();
  expect(await t.exit).toBe(0);
});

describe("in-turn limit watch (end to end)", () => {
  const EP: McpEndpoint = { url: "http://127.0.0.1:1/mcp", authorization: ["Bear", "er SYNTHETIC"].join("") };
  const stdioServer = { name: "t3-code", command: "t3", args: ["acp-mcp-bridge"], env: [{ name: "T3_ACP_MCP_ENDPOINT", value: EP.url }, { name: "T3_ACP_MCP_AUTHORIZATION", value: EP.authorization }] };
  function snoozer(subagent = false) {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        calls.push([tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: subagent ? "subagent" : null, creationSource: subagent ? "provider" : "web" } };
        return {};
      },
    };
    return { calls, limit: new LimitSnoozer({ caller, log: () => {} }) };
  }
  const newSession = (a: Awaited<ReturnType<typeof start>>) => a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [stdioServer] } });

  test("a long limit retry snoozes, notifies and cancels the sleeping turn", async () => {
    const { calls, limit } = snoozer();
    const a = await start("inturn-long", { limit, inTurnWatchMs: 40 });
    newSession(a);
    await a.next(1);
    a.prompt(2, "limit");
    const [notice, answer] = await a.next(2); // the notice, then the cancelled turn's answer
    expect(notice!.method).toBe("session/update");
    expect(notice!.params.update.sessionUpdate).toBe("agent_message_chunk");
    expect(notice!.params.update.content.text).toContain("Usage limit");
    expect(notice!.params.update.content.text).toContain(a.reset);
    expect(answer!.id).toBe(2);
    expect(answer!.result.stopReason).toBe("end_turn");
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: a.reset });
    expect(calls.some((c) => c[0] === "delete_scheduled_task")).toBe(false); // the resume survives the cancelled end
    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 30_000);

  test("a provider-native subagent thread snoozes without a resume", async () => {
    const { calls, limit } = snoozer(true);
    const a = await start("inturn-sub", { limit, inTurnWatchMs: 40 });
    newSession(a);
    await a.next(1);
    a.prompt(2, "limit");
    const [notice, answer] = await a.next(2);
    expect(notice!.params.update.content.text).toContain(a.reset);
    expect(answer!.id).toBe(2);
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read", "delete_scheduled_task"]);
    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 30_000);

  test("a short burst retry does not snooze, notify or cancel", async () => {
    const { calls, limit } = snoozer();
    const a = await start("inturn-burst", { limit, inTurnWatchMs: 40 });
    newSession(a);
    await a.next(1);
    a.prompt(2, "burst");
    await new Promise((r) => setTimeout(r, 250)); // several poll intervals
    expect(calls.length).toBe(0);
    expect(a.lines.length).toBe(1); // only the session/new answer, no notice
    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 30_000);

  test("a completed turn with the watch on makes no limit calls and ends cleanly", async () => {
    const { calls, limit } = snoozer();
    const a = await start("inturn-ok", { limit, inTurnWatchMs: 40 });
    newSession(a);
    await a.next(1);
    a.prompt(2, "ok");
    const [chunk, answer] = await a.next(2);
    expect(chunk!.params.update.content.text).toBe("hello");
    expect(answer!.id).toBe(2);
    expect(calls.length).toBe(0);
    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 30_000);

  test("slow MCP snooze and one-shot schedule complete before the relay returns the stopped turn and exits", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const caller: McpCaller = {
      async call(_e, tool, args) {
        await new Promise((r) => setTimeout(r, 35));
        calls.push([tool, args]);
        if (tool === "schedule_task") return { scheduledTask: { scheduledTaskId: "task-1", boundThreadId: "thread-1" } };
        if (tool === "t3_thread_read") return { thread: { relationshipToParent: null, creationSource: "web" } };
        return {};
      },
    };
    const limit = new LimitSnoozer({ caller, log: () => {} });
    const a = await start("inturn-slow-mcp", { limit, inTurnWatchMs: 40 });
    newSession(a);
    await a.next(1);
    a.prompt(2, "limit");
    const [notice, answer] = await a.next(2);
    expect(notice!.params.update.content.text).toContain(a.reset);
    expect(answer!.id).toBe(2);
    // Both t3_thread_organize and schedule_task must already have finished before the turn ended.
    expect(calls.map((c) => c[0])).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
    expect(calls[0]![1]).toEqual({ action: "snooze", snoozedUntil: a.reset });
    expect(calls[1]![1]).toMatchObject({
      bindToCurrentThread: true,
      schedule: { type: "once", runAt: new Date(Date.parse(a.reset) + 30_000).toISOString() },
    });
    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 30_000);

  test("env fallback (T3_ACP_MCP_ENDPOINT/AUTHORIZATION) works end to end over HTTP without leaking auth in logs", async () => {
    const secret = ["Bear", "er SYNTHETIC_FIXTURE_ENV_TOKEN"].join("");
    const seen: Array<{ tool: string; args: Record<string, unknown>; auth: string | null }> = [];
    const logs: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        if (body.id === undefined) return new Response("", { status: 202 });
        if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers: { "mcp-session-id": "s-env" } });
        if (body.method === "tools/call") {
          const tool = body.params!.name!;
          const args = body.params!.arguments!;
          seen.push({ tool, args, auth: req.headers.get("authorization") });
          if (tool === "schedule_task") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { scheduledTask: { scheduledTaskId: "task-env", boundThreadId: "thread-env" } } } });
          }
          if (tool === "t3_thread_read") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { thread: { relationshipToParent: null, creationSource: "web" } } } });
          }
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { structuredContent: {} } });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });
    try {
      const a = await start("inturn-env-http", {
        inTurnWatchMs: 40,
        env: { T3_ACP_MCP_ENDPOINT: server.url.toString(), T3_ACP_MCP_AUTHORIZATION: secret },
        extra: { log: (l) => logs.push(l) },
      });
      a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
      await a.next(1);
      a.prompt(2, "limit");
      const [notice, answer] = await a.next(2);
      expect(notice!.params.update.content.text).toContain(a.reset);
      expect(answer!.id).toBe(2);
      expect(seen.map((s) => s.tool)).toEqual(["t3_thread_organize", "schedule_task", "t3_thread_read"]);
      expect(seen.every((s) => s.auth === secret)).toBe(true);
      expect(seen[0]!.args).toEqual({ action: "snooze", snoozedUntil: a.reset });
      expect(seen[1]!.args).toMatchObject({
        bindToCurrentThread: true,
        schedule: { type: "once", runAt: new Date(Date.parse(a.reset) + 30_000).toISOString() },
      });
      for (const line of logs) {
        expect(line).not.toContain("SYNTHETIC_FIXTURE_ENV_TOKEN");
        expect(line).not.toContain(server.url.toString());
      }
      a.stdin.end();
      expect(await a.exit).toBe(0);
    } finally {
      server.stop(true);
    }
  }, 30_000);
});

describe("client to agent bytes", () => {
  /** `cat` as the agent echoes what it gets on stdin to stdout, which the relay passes on line by line. */
  async function through(chunks: Buffer[]): Promise<Buffer> {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const got: Buffer[] = [];
    stdout.on("data", (c: Buffer) => got.push(c));
    const done = runAcpRelay({ command: "/bin/cat", args: [], stdin, stdout, stderr: new PassThrough(), log: () => {}, limit: false });
    for (const c of chunks) {
      stdin.write(c);
      await new Promise((r) => setTimeout(r, 15));
    }
    stdin.end();
    await done;
    return Buffer.concat(got);
  }

  test("lines split across chunks arrive whole", async () => {
    const out = await through([Buffer.from('{"a":'), Buffer.from('1}\n{"b"'), Buffer.from(":2}\n")]);
    expect(out.toString()).toBe('{"a":1}\n{"b":2}\n');
  });

  test("a last line with no newline arrives at end", async () => {
    const out = await through([Buffer.from('{"a":1}\n{"tail":true}')]);
    expect(out.toString()).toBe('{"a":1}\n{"tail":true}');
  });

  test("CRLF and invalid UTF-8 keep their exact bytes", async () => {
    const input = Buffer.concat([Buffer.from('{"x":"a"}\r\n'), Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0xc3, 0x28, 0x22, 0x7d, 0x0a])]);
    const out = await through([input]);
    expect(out.equals(input)).toBe(true);
  });
});

describe("agy steer orphaned-elicitation framing and exit-0 recovery", () => {
  /**
   * Stand-in agy-like ACP agent with per-run persistence (counter file + received-message log).
   * - Tracks `waitingAsk` (set on prompt "ask-bg").
   * - If `session/cancel` arrives while `waitingAsk` is true, logs "stopped due to user force cancellation" and exits 0.
   * - If a steer prompt arrives while `waitingAsk` is still true (before elicitation cancel settles), returns -32603.
   * - Supports modes via FAKE_MODE:
   *   - "layer1": unwinds `waitingAsk` 20 ms after receiving elicitation cancel, then accepts steer cleanly.
   *   - "exit0-on-steer": run 1 exits 0 when steer prompt arrives; run 2 loads session and answers steer.
   *   - "exit0-on-elicit-cancel": run 1 exits 0 immediately when elicitation cancel arrives (while steer is deferred in settle queue); run 2 answers steer.
   *   - "exit0-idle": run 1 completes prompt 1, then exits 0 while idle; run 2 loads session and answers prompt 2.
   *   - "exit0-loop": every run exits 0 on `session/prompt` (tests bounded restart guard).
   *   - "sigterm-exit0": exits 0 cleanly on SIGTERM (tests real SIGTERM does not respawn).
   */
  const AGY_AGENT = `
const fs = require("node:fs");
const countFile = process.env.FAKE_COUNT;
const traceFile = process.env.FAKE_TRACE;
const mode = process.env.FAKE_MODE;
const run = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
fs.writeFileSync(countFile, String(run));
const record = (ev) => fs.appendFileSync(traceFile, JSON.stringify({ run, ...ev }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

if (mode === "sigterm-exit0") {
  process.on("SIGTERM", () => {
    record({ event: "sigterm" });
    process.exit(0);
  });
}

let waitingAsk = false;
let askId = null;
let openPromptId = null;
let buf = "";

process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line);
    const params = m.method === "authenticate" ? { redacted: true } : m.params;
    record({ method: m.method ?? null, id: m.id ?? null, hasResult: m.result !== undefined, params });
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (m.method === "authenticate") {
      send({ jsonrpc: "2.0", id: m.id, result: { authenticated: true } });
    } else if (m.method === "session/new") {
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_recover" } });
    } else if (m.method === "session/load") {
      // Emit history replay updates before the session/load response; the relay must suppress these during recovery.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed-history-must-not-echo" } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId } });
    } else if (m.method === "session/cancel") {
      if (waitingAsk) {
        process.stderr.write("stopped due to user force cancellation\\n");
        process.exit(0);
      }
      if (openPromptId !== null) {
        send({ jsonrpc: "2.0", id: openPromptId, result: { stopReason: "cancelled" } });
        openPromptId = null;
      }
    } else if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text;
      if (mode === "exit0-loop") {
        process.exit(0);
      }
      if (text === "ask-bg") {
        openPromptId = m.id;
        waitingAsk = true;
        askId = "el-1";
        send({ jsonrpc: "2.0", id: askId, method: "elicitation/create", params: { sessionId: m.params.sessionId, mode: "form", message: "SYNTHETIC_FIXTURE question" } });
        continue;
      }
      if (mode === "exit0-on-steer" && run === 1 && text === "steer") {
        process.stderr.write("stopped due to user force cancellation\\n");
        process.exit(0);
      }
      if (waitingAsk) {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "the running prompt is waiting for a permission or question answer" } });
        continue;
      }
      if (openPromptId !== null) {
        send({ jsonrpc: "2.0", id: openPromptId, result: { stopReason: "end_turn" } });
        openPromptId = null;
      }
      if (mode === "midstream-400" && text !== "continue") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-1" } } });
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." } });
        continue;
      }
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text + ":run" + run } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      if (mode === "exit0-idle" && run === 1 && text === "first") {
        setTimeout(() => process.exit(0), 20);
      }
    } else if (m.id === askId && m.result !== undefined) {
      if (mode === "exit0-on-elicit-cancel" && run === 1) {
        process.exit(0);
      }
      // Simulate async elicitation unwind: takes 20 ms before waitingAsk clears.
      setTimeout(() => {
        waitingAsk = false;
      }, 20);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

  async function startAgy(name: string, mode: string, extra: Partial<RelayProcessOptions> = {}) {
    const dir = join(root, `agy-${name}`);
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agy-fake.cjs");
    const countFile = join(dir, "count.txt");
    const traceFile = join(dir, "trace.jsonl");
    await writeFile(script, AGY_AGENT);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr,
      log: (l) => notes.push(l),
      agentName: "agy",
      limit: false,
      answerIdlePermissions: false,
      cancelOrphanedAsks: true,
      orphanCancelSettleMs: 60,
      restartBackoffMs: 10,
      ...extra,
      env: { ...process.env, FAKE_COUNT: countFile, FAKE_TRACE: traceFile, FAKE_MODE: mode, ...extra.env },
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);
    const prompt = (id: number, text: string) => send({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "s_recover", prompt: [{ type: "text", text }] } });
    const trace = async () => (await Bun.file(traceFile).text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    const runs = async () => Number(await Bun.file(countFile).text());
    return { stdin, send, prompt, next, exit, notes, lines, trace, runs };
  }

  test("Layer 1: steer during open elicitation cancels ask without session/cancel, settles, and keeps ordering even with mid-line chunk", async () => {
    const a = await startAgy("layer1", "layer1");
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    a.prompt(2, "ask-bg");
    const [elicit] = await a.next(1);
    expect(elicit!.method).toBe("elicitation/create");

    // Send steer prompt together with a trailing partial line so fromClient.midLine() is true during processing.
    const steerLine = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s_recover", prompt: [{ type: "text", text: "steer" }] } });
    a.stdin.write(`${steerLine}\n{"jsonrpc":"2.0","method":"ping"`);

    // Agent unwinds elicitation (20 ms), receives steer after settle (60 ms), finishes prompt 2 and answers prompt 3.
    const [p2End, chunk, receipt, p3End] = await a.next(4);
    expect(p2End).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
    expect(chunk!.params.update.content.text).toBe("reply:steer:run1");
    expect(receipt!.method).toBe("_ais/steer_receipt");
    expect(receipt!.params).toMatchObject({ sessionId: "s_recover", promptRequestId: 3, supersededPromptRequestId: 2, state: "consumed" });
    expect(p3End).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

    // Finish the partial line and close cleanly.
    a.stdin.write("}\n");
    a.stdin.end();
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(1); // never exited or respawned

    const events = await a.trace();
    // No session/cancel was sent, and elicitation cancel arrived strictly before prompt 3.
    expect(events.some((e) => e.method === "session/cancel")).toBe(false);
    const elicitCancelIdx = events.findIndex((e) => e.id === "el-1" && e.hasResult === true);
    const steerIdx = events.findIndex((e) => e.method === "session/prompt" && e.id === 3);
    expect(elicitCancelIdx).toBeGreaterThan(-1);
    expect(steerIdx).toBeGreaterThan(elicitCancelIdx);
  }, 30_000);

  test("Layer 2: unexpected exit 0 mid-steer respawns in-place, replays initialize + authenticate + session/load silently, and completes steer", async () => {
    const a = await startAgy("exit0-steer", "exit0-on-steer");
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1, clientInfo: { name: "t3" } } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "authenticate", params: { methodId: "token", token: "SYNTHETIC_FIXTURE_auth_secret" } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/x", mcpServers: [{ name: "t3-code" }] } });
    await a.next(1);

    a.prompt(3, "ask-bg");
    const [elicit] = await a.next(1);
    expect(elicit!.id).toBe("el-1");

    // Steer triggers exit 0 on run 1; relay recovers in-place on run 2.
    a.prompt(4, "steer");
    const [p3Cancelled, chunk, receipt, p4End] = await a.next(4);
    expect(p3Cancelled).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
    expect(chunk!.params.update.content.text).toBe("reply:steer:run2");
    expect(receipt!.method).toBe("_ais/steer_receipt");
    expect(receipt!.params).toMatchObject({ sessionId: "s_recover", promptRequestId: 4, supersededPromptRequestId: 3, state: "consumed" });
    expect(p4End).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });

    // Late client response to dead-child elicitation is dropped and never sent to run 2.
    a.send({ jsonrpc: "2.0", id: "el-1", result: { action: "accept" } });
    a.prompt(5, "after");
    const [chunk5, p5End] = await a.next(2);
    expect(chunk5!.params.update.content.text).toBe("reply:after:run2");
    expect(p5End).toEqual({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } });

    // Real client EOF ends cleanly without respawning.
    a.stdin.end();
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(2);

    // No duplicate handshake responses or session/load history replay reached the upstream client.
    const allOut = a.lines.join("\n");
    expect(allOut).not.toContain("__ais_relay_recover_");
    expect(allOut).not.toContain("replayed-history-must-not-echo");
    // Auth secret never leaked into relay logs.
    expect(a.notes.join("\n")).not.toContain("SYNTHETIC_FIXTURE_auth_secret");

    const run2Events = (await a.trace()).filter((e) => e.run === 2);
    expect(run2Events.slice(0, 4).map((e) => e.method)).toEqual(["initialize", "authenticate", "session/load", "session/prompt"]);
    expect(run2Events[2]!.params).toEqual({ sessionId: "s_recover", cwd: "/x", mcpServers: [{ name: "t3-code" }] });
    expect(run2Events.some((e) => e.id === "el-1")).toBe(false);
  }, 30_000);

  test("Layer 2: unexpected exit 0 during deferred/queued steer prompt replays prompt once on respawn", async () => {
    const a = await startAgy("exit0-queued", "exit0-on-elicit-cancel", { orphanCancelSettleMs: 120 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    a.prompt(2, "ask-bg");
    await a.next(1); // elicitation/create

    // Elicitation cancel hits run 1 and kills it while prompt 3 is still waiting in the Layer 1 settle queue.
    a.prompt(3, "queued-steer");
    const [p2Cancelled, chunk, receipt, p3End] = await a.next(4);
    expect(p2Cancelled).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "cancelled" } });
    expect(chunk!.params.update.content.text).toBe("reply:queued-steer:run2");
    expect(receipt!.method).toBe("_ais/steer_receipt");
    expect(receipt!.params).toMatchObject({ sessionId: "s_recover", promptRequestId: 3, supersededPromptRequestId: 2, state: "consumed" });
    expect(p3End).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(2);

    const run2Prompts = (await a.trace()).filter((e) => e.run === 2 && e.method === "session/prompt");
    expect(run2Prompts.length).toBe(1);
    expect(run2Prompts[0]!.id).toBe(3);
  }, 30_000);

  test("Layer 2: unexpected exit 0 between prompts recovers and forwards prompts arriving during recovery", async () => {
    const a = await startAgy("exit0-idle", "exit0-idle", { restartBackoffMs: 80 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    a.prompt(2, "first");
    const [c1, p2] = await a.next(2);
    expect(c1!.params.update.content.text).toBe("reply:first:run1");
    expect(p2!.id).toBe(2);

    // Wait just past the 20 ms idle exit so run 1 has exited and recovery backoff (80 ms) is in progress.
    await new Promise((r) => setTimeout(r, 45));
    a.prompt(3, "during-recovery");
    const [c2, p3] = await a.next(2);
    expect(c2!.params.update.content.text).toBe("reply:during-recovery:run2");
    expect(p3).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(2);
  }, 30_000);

  test("Layer 2: bounded crash-loop protection stops after maxRestarts and answers open prompt with an error", async () => {
    const a = await startAgy("exit0-loop", "exit0-loop", { maxRestarts: 2, restartBackoffMs: 10 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    a.prompt(2, "boom");
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(3); // initial run + 2 bounded restarts
    const [err] = await a.next(1);
    expect(err!.id).toBe(2);
    expect(err!.error.code).toBe(TURN_FAILED_CODE);
    expect(err!.error.message).toContain("exited with code 0");
    expect(a.notes.some((n) => n.includes("giving up"))).toBe(true);
  }, 30_000);

  test("Layer 2: real SIGTERM shutdown does not trigger recovery even when child exits 0", async () => {
    const a = await startAgy("sigterm-exit0", "sigterm-exit0");
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    process.emit("SIGTERM");
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(1);
  }, 30_000);

  test("mid-stream generic INVALID_ARGUMENT (code 400) after output recovers in-place with continue", async () => {
    const a = await startAgy("midstream-400", "midstream-400", { recoverMidstreamInvalidArgument: true });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.next(1);

    a.prompt(2, "do-work");
    const [thought, toolCall, continued, done] = await a.next(4);
    expect(thought!.params.update.sessionUpdate).toBe("agent_thought_chunk");
    expect(toolCall!.params.update.sessionUpdate).toBe("tool_call");
    expect(continued!.params.update.content.text).toBe("reply:continue:run1");
    expect(done).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);
    expect(await a.runs()).toBe(1);
  }, 30_000);
});

describe("silence keepalive and active tool progress in relay process (mo-6c8iie)", () => {
  const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

  function startScriptAgent(script: string, extra: Partial<RelayProcessOptions> = {}) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: Array<Record<string, any>> = [];
    const waiters: Array<() => void> = [];
    let buf = "";
    stdout.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const raw = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (raw.trim() === "") continue;
        lines.push(JSON.parse(raw));
      }
      for (const w of waiters.splice(0)) w();
    });
    const waitFor = async (pred: () => boolean, timeoutMs = 5000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for condition; got ${JSON.stringify(lines)}`);
        await new Promise<void>((res) => {
          const t = setTimeout(res, 25);
          waiters.push(() => { clearTimeout(t); res(); });
        });
      }
    };
    const exit = runAcpRelay({
      command: process.execPath,
      args: ["-e", script],
      stdin,
      stdout,
      limit: false,
      recoverOnUnexpectedExit0: false,
      log: () => {},
      ...extra,
    });
    const send = (msg: Record<string, unknown>) => stdin.write(`${JSON.stringify(msg)}\n`);
    return { stdin, stdout, lines, waitFor, send, exit };
  }

  test("emits periodic tool_call_update heartbeats during silent tool call and stops cleanly on completion", async () => {
    const script = `
      const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
          const m = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-ka-1" } });
          if (m.method === "session/prompt") {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ka-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Long build", status: "in_progress" } } });
            setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ka-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" } } }), 140);
            setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), 160);
          }
        }
      });
    `;
    const a = startScriptAgent(script, { keepaliveIntervalMs: 40 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.waitFor(() => a.lines.some((l) => l.id === 0));
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 1));
    a.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s-ka-1", prompt: [{ type: "text", text: "build" }] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 2));

    const heartbeats = a.lines.filter(
      (l) => l.method === "session/update" && l.params?.update?.sessionUpdate === "tool_call_update" && l.params?.update?._meta?.["ais/keepalive"] === true,
    );
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(heartbeats[0]!.params.update.status).toBe("in_progress");
    expect(heartbeats[0]!.params.update.toolCallId).toBe("tc-1");
    expect(heartbeats[0]!.params.update.title).toBeUndefined();
    expect(typeof heartbeats[0]!.params.update._meta.elapsedMs).toBe("number");

    const countAtEnd = a.lines.length;
    await sleep(120);
    expect(a.lines.length).toBe(countAtEnd);

    a.stdin.end();
    expect(await a.exit).toBe(0);
  });

  test("emits empty agent_thought_chunk keepalive when no tool call is open and stops on child exit", async () => {
    const script = `
      const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
          const m = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-ka-2" } });
          if (m.method === "session/prompt") {
            setTimeout(() => process.exit(1), 130);
          }
        }
      });
    `;
    const a = startScriptAgent(script, { keepaliveIntervalMs: 40 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.waitFor(() => a.lines.some((l) => l.id === 0));
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 1));
    a.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s-ka-2", prompt: [{ type: "text", text: "think" }] } });

    expect(await a.exit).toBe(1);
    const keepalives = a.lines.filter(
      (l) => l.method === "session/update" && l.params?.update?.sessionUpdate === "agent_thought_chunk" && l.params?.update?._meta?.["ais/keepalive"] === true,
    );
    expect(keepalives.length).toBeGreaterThanOrEqual(2);
    expect(keepalives[0]!.params.update.content.text).toBe("");

    const countAtEnd = a.lines.length;
    await sleep(120);
    expect(a.lines.length).toBe(countAtEnd);
  });

  test("resets the silence timer when real child output arrives", async () => {
    const script = `
      const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
          const m = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-ka-3" } });
          if (m.method === "session/prompt") {
            let n = 0;
            const iv = setInterval(() => {
              n++;
              send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ka-3", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tick" + n } } } });
              if (n === 5) {
                clearInterval(iv);
                send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
              }
            }, 35);
          }
        }
      });
    `;
    const a = startScriptAgent(script, { keepaliveIntervalMs: 80 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.waitFor(() => a.lines.some((l) => l.id === 0));
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 1));
    a.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s-ka-3", prompt: [{ type: "text", text: "chatty" }] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 2));

    const keepalives = a.lines.filter((l) => l.method === "session/update" && l.params?.update?._meta?.["ais/keepalive"] === true);
    expect(keepalives).toHaveLength(0);

    a.stdin.end();
    expect(await a.exit).toBe(0);
  });

  test("slow pollToolOutput never reopens a tool call that completed before the poll finished", async () => {
    const script = `
      const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
          const m = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-ka-race" } });
          if (m.method === "session/prompt") {
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ka-race", update: { sessionUpdate: "tool_call", toolCallId: "tc-race", title: "Build", status: "in_progress" } } });
            setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-ka-race", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-race", status: "completed" } } }), 60);
            setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), 180);
          }
        }
      });
    `;
    const a = startScriptAgent(script, {
      keepaliveIntervalMs: 30,
      adapter: {
        promptStarting: () => ({}),
        pollToolOutput: async () => {
          await sleep(80);
          return "delayed log line\n";
        },
      },
    });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.waitFor(() => a.lines.some((l) => l.id === 0));
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 1));
    a.send({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s-ka-race", prompt: [{ type: "text", text: "race" }] } });
    await a.waitFor(() => a.lines.some((l) => l.id === 2));

    const toolUpdates = a.lines.filter(
      (l) => l.method === "session/update" && l.params?.update?.toolCallId === "tc-race",
    );
    const completedIdx = toolUpdates.findIndex((l) => l.params?.update?.status === "completed");
    expect(completedIdx).toBeGreaterThanOrEqual(0);
    // No tool_call_update may follow the terminal "completed" status.
    expect(toolUpdates.slice(completedIdx + 1)).toEqual([]);

    a.stdin.end();
    expect(await a.exit).toBe(0);
  });
});

describe("pending: session fail-fast and bounded session/load|resume timeouts (mo-wxpkpd)", () => {
  async function startSessionAgent(name: string, extra: Partial<RelayProcessOptions> = {}) {
    const dir = join(root, name);
    await mkdir(dir, { recursive: true });
    const traceFile = join(dir, "trace.jsonl");
    const script = join(dir, "agent.cjs");
    const code = `
const fs = require("node:fs");
const trace = process.env.TRACE;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    fs.appendFileSync(trace, JSON.stringify({ method: m.method, id: m.id, sessionId: m.params && m.params.sessionId }) + "\\n");
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "session_fresh" } });
    else if (m.method === "session/load" || m.method === "session/resume") {
      if (m.params.sessionId === "session_fast") {
        send({ jsonrpc: "2.0", id: m.id, result: {} });
      } else if (m.params.sessionId === "session_hang_late") {
        setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: {} }), 180);
      } else if (m.params.sessionId === "session_exit0") {
        process.exit(0);
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
    await writeFile(script, code);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      env: { ...process.env, TRACE: traceFile },
      stdin,
      stdout,
      log: (l) => notes.push(l),
      stderr: new PassThrough(),
      agentName: "agy",
      limit: false,
      ...extra,
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 5_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 20);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l));
      read += count;
      return out;
    };
    const send = (msg: Record<string, unknown>) => stdin.write(`${JSON.stringify(msg)}\n`);
    const trace = async () => {
      try {
        const text = await Bun.file(traceFile).text();
        return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
      } catch {
        return [];
      }
    };
    return { stdin, lines, notes, exit, next, send, trace };
  }

  test("pending: session/load and session/resume fail fast without reaching the child agent", async () => {
    const a = await startSessionAgent("pending-failfast");
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);

    const startMs = Date.now();
    a.send({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "pending:thread:abc", cwd: "/w" } });
    a.send({ jsonrpc: "2.0", id: 2, method: "session/resume", params: { sessionId: "pending:thread:xyz", cwd: "/w" } });
    const [err1, err2] = await a.next(2);
    expect(Date.now() - startMs).toBeLessThan(1_000);
    expect(err1).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "Session not found: placeholder pending sessionId cannot be resumed",
        data: { source: ERROR_SOURCE, reason: "pending_session_id", method: "session/load", sessionId: "pending:thread:abc" },
      },
    });
    expect(err2).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "Session not found: placeholder pending sessionId cannot be resumed",
        data: { source: ERROR_SOURCE, reason: "pending_session_id", method: "session/resume", sessionId: "pending:thread:xyz" },
      },
    });

    // Client recovers cleanly with session/new on the same child process.
    a.send({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    const [fresh] = await a.next(1);
    expect(fresh).toEqual({ jsonrpc: "2.0", id: 3, result: { sessionId: "session_fresh" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);

    const events = await a.trace();
    expect(events.map((e) => e.method)).toEqual(["initialize", "session/new"]);
  }, 15_000);

  test("stale session/load times out, drops late response, and allows subsequent session/new", async () => {
    const a = await startSessionAgent("stale-timeout", { sessionResumeTimeoutMs: 60 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId: "session_hang_late", cwd: "/w" } });
    const [timeoutErr] = await a.next(1);
    expect(timeoutErr!.id).toBe(10);
    expect(timeoutErr!.error.code).toBe(SESSION_RESUME_ERROR_CODE);
    expect(timeoutErr!.error.data).toEqual({
      source: ERROR_SOURCE,
      reason: "session_resume_timeout",
      method: "session/load",
      sessionId: "session_hang_late",
      timeoutMs: 60,
    });

    // Wait past the child's delayed response (180 ms), then send session/new.
    await new Promise((r) => setTimeout(r, 240));
    a.send({ jsonrpc: "2.0", id: 11, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    const [fresh] = await a.next(1);
    expect(fresh).toEqual({ jsonrpc: "2.0", id: 11, result: { sessionId: "session_fresh" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);

    // Only one reply for id 10 was ever sent to the client.
    const repliesFor10 = a.lines.map((l) => JSON.parse(l)).filter((m) => m.id === 10);
    expect(repliesFor10).toHaveLength(1);
    expect(a.notes.some((n) => n.includes("dropped late response"))).toBe(true);
  }, 15_000);

  test("fast session/resume passes through unchanged without synthesizing a timeout error", async () => {
    const a = await startSessionAgent("fast-resume", { sessionResumeTimeoutMs: 80 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 20, method: "session/resume", params: { sessionId: "session_fast", cwd: "/w" } });
    const [ok] = await a.next(1);
    expect(ok).toEqual({ jsonrpc: "2.0", id: 20, result: {} });

    await new Promise((r) => setTimeout(r, 120));
    a.stdin.end();
    expect(await a.exit).toBe(0);
    const repliesFor20 = a.lines.map((l) => JSON.parse(l)).filter((m) => m.id === 20);
    expect(repliesFor20).toHaveLength(1);
  }, 15_000);

  test("child exit 0 during session/load settles the request with agent_restarted and recovers cleanly", async () => {
    const a = await startSessionAgent("exit0-during-load", {
      sessionResumeTimeoutMs: 1_000,
      restartBackoffMs: 10,
    });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 30, method: "session/load", params: { sessionId: "session_exit0", cwd: "/w" } });
    const [err] = await a.next(1);
    expect(err).toEqual({
      jsonrpc: "2.0",
      id: 30,
      error: {
        code: SESSION_RESUME_ERROR_CODE,
        message: "session/load aborted: agent process restarted while loading session session_exit0",
        data: { source: ERROR_SOURCE, reason: "agent_restarted", method: "session/load", sessionId: "session_exit0" },
      },
    });

    // Recovered child handles a fresh session/new cleanly without replaying the aborted session/load.
    a.send({ jsonrpc: "2.0", id: 31, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    const [fresh] = await a.next(1);
    expect(fresh).toEqual({ jsonrpc: "2.0", id: 31, result: { sessionId: "session_fresh" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);

    const repliesFor30 = a.lines.map((l) => JSON.parse(l)).filter((m) => m.id === 30);
    expect(repliesFor30).toHaveLength(1);
    const events = await a.trace();
    expect(events.filter((e) => e.method === "session/load")).toHaveLength(1);
  }, 15_000);
});

describe("turn.agent_busy retry on session/prompt (end to end, mo-1dbrbp)", () => {
  const BUSY_AGENT = `
const fs = require("node:fs");
const traceFile = process.env.FAKE_TRACE;
const countFile = process.env.FAKE_COUNT;
const mode = process.env.FAKE_MODE;
const run = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
fs.writeFileSync(countFile, String(run));
const record = (ev) => fs.appendFileSync(traceFile, JSON.stringify({ run, ...ev }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let promptAttempts = 0;
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === "") continue;
    const m = JSON.parse(line);
    record({ method: m.method ?? null, id: m.id ?? null, ...(m.method === "session/prompt" ? { text: m.params?.prompt?.[0]?.text } : {}) });
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "session_busy" } });
    else if (m.method === "session/load") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId } });
    else if (m.method === "session/prompt") {
      promptAttempts += 1;
      if (mode === "flaky-busy") {
        if (promptAttempts <= 2) {
          send({ jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "Invalid request", data: { code: "turn.agent_busy", message: "another turn is already in progress" } } });
        } else {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session_busy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } } } });
          send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        }
      } else if (mode === "always-busy") {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "Invalid request", data: { code: "turn.agent_busy", message: "another turn is already in progress" } } });
      } else if (mode === "busy-then-exit0") {
        if (run === 1) {
          send({ jsonrpc: "2.0", id: m.id, error: { code: -32600, message: "Invalid request", data: { code: "turn.agent_busy", message: "another turn is already in progress" } } });
          setTimeout(() => process.exit(0), 15);
        } else {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session_busy", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-restart" } } } });
          send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        }
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

  async function startBusyAgent(name: string, mode: string, extra: Partial<RelayProcessOptions> = {}, env: Record<string, string> = {}) {
    const dir = join(root, `busy-${name}`);
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    const traceFile = join(dir, "trace.jsonl");
    const countFile = join(dir, "count.txt");
    await writeFile(script, BUSY_AGENT);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      env: { ...process.env, FAKE_TRACE: traceFile, FAKE_COUNT: countFile, FAKE_MODE: mode, ...env },
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: (l) => notes.push(l),
      limit: false,
      agentName: "opencode",
      ...extra,
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);
    const trace = async () => {
      const f = Bun.file(traceFile);
      if (!(await f.exists())) return [];
      return (await f.text())
        .trim()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, any>);
    };
    return { stdin, send, next, exit, notes, lines, trace };
  }

  test("retries transient turn.agent_busy end-to-end with no agent-specific adapter and returns only end_turn", async () => {
    const a = await startBusyAgent("happy", "flaky-busy", {}, { AIS_ACP_RELAY_TURN_BUSY_RETRY_MS: "10,10,10" });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 42, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "hi" }] } });
    const [chunk, done] = await a.next(2);
    expect(chunk!.params.update.content.text).toBe("recovered");
    expect(done).toEqual({ jsonrpc: "2.0", id: 42, result: { stopReason: "end_turn" } });

    a.stdin.end();
    expect(await a.exit).toBe(0);
    const events = await a.trace();
    expect(events.filter((e) => e.method === "session/prompt")).toHaveLength(3);
  }, 15_000);

  test("exhausted turn.agent_busy surfaces final JSON-RPC error honestly", async () => {
    const a = await startBusyAgent("exhaust", "always-busy", { turnBusyRetryDelaysMs: [5, 5] });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "hi" }] } });
    const [err] = await a.next(1);
    expect(err!.id).toBe(7);
    expect(err!.error.code).toBe(-32600);
    expect(err!.error.data.code).toBe("turn.agent_busy");

    a.stdin.end();
    expect(await a.exit).toBe(0);
  }, 15_000);

  test("session/cancel during pending retry backoff settles immediately without hanging", async () => {
    const a = await startBusyAgent("cancel", "always-busy", { turnBusyRetryDelaysMs: [200] });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await a.next(1);

    const t0 = Date.now();
    a.send({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "hi" }] } });
    await new Promise((r) => setTimeout(r, 30));
    a.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session_busy" } });
    const [cancelled] = await a.next(1);
    expect(cancelled).toEqual({ jsonrpc: "2.0", id: 9, result: { stopReason: "cancelled" } });
    expect(Date.now() - t0).toBeLessThan(150);

    a.stdin.end();
    expect(await a.exit).toBe(0);
    const events = await a.trace();
    expect(events.filter((e) => e.method === "session/prompt")).toHaveLength(1);
  }, 15_000);

  test("child exit 0 during pending retry backoff clears old timer and replays prompt once on recovery", async () => {
    const a = await startBusyAgent("exit0-busy", "busy-then-exit0", { turnBusyRetryDelaysMs: [120], restartBackoffMs: 10 });
    a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await a.next(1);
    a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await a.next(1);

    a.send({ jsonrpc: "2.0", id: 21, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "hi" }] } });
    const [chunk, done] = await a.next(2);
    expect(chunk!.params.update.content.text).toBe("after-restart");
    expect(done).toEqual({ jsonrpc: "2.0", id: 21, result: { stopReason: "end_turn" } });

    await new Promise((r) => setTimeout(r, 150));
    a.stdin.end();
    expect(await a.exit).toBe(0);
    const events = await a.trace();
    expect(events.filter((e) => e.run === 2 && e.method === "session/prompt")).toHaveLength(1);
  }, 15_000);

  test("held retry fired during a partial cancel or steer line is dropped instead of sent after cancel/steer", async () => {
    for (const kind of ["cancel", "steer"] as const) {
      const a = await startBusyAgent(`held-${kind}`, "always-busy", { turnBusyRetryDelaysMs: [25] });
      a.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
      await a.next(1);
      a.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
      await a.next(1);

      a.send({ jsonrpc: "2.0", id: 10, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "first" }] } });
      await new Promise((r) => setTimeout(r, 10));

      // Write the first half of the cancel/steer line with no newline so fromClient.midLine() is true when the 25ms retry timer fires.
      const followUp = kind === "cancel"
        ? JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "session_busy" } })
        : JSON.stringify({ jsonrpc: "2.0", id: 11, method: "session/prompt", params: { sessionId: "session_busy", prompt: [{ type: "text", text: "second" }] } });
      const mid = Math.floor(followUp.length / 2);
      a.stdin.write(followUp.slice(0, mid));
      await new Promise((r) => setTimeout(r, 55));
      a.stdin.write(`${followUp.slice(mid)}\n`);

      const [cancelled] = await a.next(1);
      expect(cancelled).toEqual({ jsonrpc: "2.0", id: 10, result: { stopReason: "cancelled" } });
      await new Promise((r) => setTimeout(r, 40));

      a.stdin.end();
      expect(await a.exit).toBe(0);
      const events = await a.trace();
      const firstPromptCalls = events.filter((e) => e.method === "session/prompt" && e.text === "first");
      expect(firstPromptCalls).toHaveLength(1);
      expect(events.filter((e) => e.id === "__ais_relay_busy_1")).toEqual([]);
    }
  }, 15_000);

  test("parseTurnBusyRetryDelays enforces non-empty entries, max delay, and max retry count", () => {
    expect(parseTurnBusyRetryDelays(undefined)).toBeUndefined();
    expect(parseTurnBusyRetryDelays("")).toBeUndefined();
    expect(parseTurnBusyRetryDelays("off")).toEqual([]);
    expect(parseTurnBusyRetryDelays("none")).toEqual([]);
    expect(parseTurnBusyRetryDelays("0, 250, 500")).toEqual([0, 250, 500]);
    expect(parseTurnBusyRetryDelays(`${MAX_TURN_BUSY_RETRY_DELAY_MS}`)).toEqual([MAX_TURN_BUSY_RETRY_DELAY_MS]);

    // Invalid / out-of-bounds inputs fall back to undefined (defaults).
    expect(parseTurnBusyRetryDelays("100,")).toBeUndefined();
    expect(parseTurnBusyRetryDelays(",100")).toBeUndefined();
    expect(parseTurnBusyRetryDelays("100,,200")).toBeUndefined();
    expect(parseTurnBusyRetryDelays("1e12")).toBeUndefined();
    expect(parseTurnBusyRetryDelays(String(MAX_TURN_BUSY_RETRY_DELAY_MS + 1))).toBeUndefined();
    expect(parseTurnBusyRetryDelays("-5")).toBeUndefined();
    expect(parseTurnBusyRetryDelays(Array.from({ length: MAX_TURN_BUSY_RETRIES + 1 }, () => "10").join(","))).toBeUndefined();
  });
});

describe("in-place recovery model and effort restoration with read-back verification (ASTRA-08 / mo-0va77v)", () => {
  async function startZcodeRecovery(label: string, mode: "restore-ok" | "refuse-model" | "mismatch-effort") {
    const dir = join(root, `zcode-recover-${label}`);
    await mkdir(dir, { recursive: true });
    const countFile = join(dir, "count");
    const traceFile = join(dir, "trace.jsonl");
    const script = join(dir, "fake-zcode.mjs");
    await writeFile(
      script,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const countFile = process.env.FAKE_COUNT;
const traceFile = process.env.FAKE_TRACE;
const mode = process.env.FAKE_MODE;
const run = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(run));
const trace = (o) => appendFileSync(traceFile, JSON.stringify({ run, ...o }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let curModel = "glm-4.5-air";
let curEffort = "medium";

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  trace({ method: m.method ?? null, id: m.id ?? null, params: m.params ?? null });
  if (m.method === "initialize") { send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === "session/new") { send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_zcode_rec" } }); return; }
  if (m.method === "session/load") {
    // Simulate ZCode forgetting model & effort on load, returning fallback defaults.
    curModel = "glm-4.5-air";
    curEffort = "medium";
    send({ jsonrpc: "2.0", id: m.id, result: { models: { currentModelId: curModel }, configOptions: [{ id: "thought_level", currentValue: curEffort }] } });
    return;
  }
  if (m.method === "session/set_model") {
    if (run > 1 && mode === "refuse-model") {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "model switch refused" } });
      return;
    }
    curModel = m.params.modelId;
    send({ jsonrpc: "2.0", id: m.id, result: { models: { currentModelId: curModel } } });
    return;
  }
  if (m.method === "session/set_config_option") {
    if (run > 1 && mode === "mismatch-effort") {
      // Simulate ASTRA-08: non-error response but read-back still shows the old effort.
      send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: m.params.configId, currentValue: "medium" }] } });
      return;
    }
    if (m.params.configId === "thought_level") curEffort = m.params.value;
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: m.params.configId, currentValue: m.params.value }] } });
    return;
  }
  if (m.method === "session/prompt") {
    if (run === 1) { process.exit(0); }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "model=" + curModel + ";effort=" + curEffort } } } });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
    );
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr,
      log: (l) => notes.push(l),
      agentName: "zcode",
      limit: false,
      answerIdlePermissions: false,
      cancelOrphanedAsks: true,
      questionForms: true,
      restartBackoffMs: 10,
      env: { ...process.env, FAKE_COUNT: countFile, FAKE_TRACE: traceFile, FAKE_MODE: mode },
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);
    const trace = async () => (await Bun.file(traceFile).text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    return { stdin, send, next, exit, notes, trace };
  }

  test("re-applies and verifies remembered model and thought_level after session/load resets them", async () => {
    const z = await startZcodeRecovery("ok", "restore-ok");
    z.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await z.next(1);
    z.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await z.next(1);
    z.send({ jsonrpc: "2.0", id: 2, method: "session/set_model", params: { sessionId: "s_zcode_rec", modelId: "glm-5.2" } });
    await z.next(1);
    z.send({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s_zcode_rec", configId: "thought_level", value: "xhigh" } });
    await z.next(1);

    // Run 1 exits 0 on prompt; relay respawns, reloads, re-applies model+effort, and completes prompt on glm-5.2 + xhigh.
    z.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "s_zcode_rec", prompt: [{ type: "text", text: "go" }] } });
    const [chunk, done] = await z.next(2);
    expect(chunk!.params.update.content.text).toBe("model=glm-5.2;effort=xhigh");
    expect(done).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });

    z.stdin.end();
    expect(await z.exit).toBe(0);
    const events = await z.trace();
    const run2Methods = events.filter((e) => e.run === 2).map((e) => e.method);
    expect(run2Methods).toEqual(["initialize", "session/load", "session/set_model", "session/set_config_option", "session/prompt"]);
  }, 15_000);

  test("fails recovery honestly when re-applied model is refused or effort read-back mismatches (no silent wrong-model turn)", async () => {
    for (const mode of ["refuse-model", "mismatch-effort"] as const) {
      const z = await startZcodeRecovery(mode, mode);
      z.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
      await z.next(1);
      z.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
      await z.next(1);
      z.send({ jsonrpc: "2.0", id: 2, method: "session/set_model", params: { sessionId: "s_zcode_rec", modelId: "glm-5.2" } });
      await z.next(1);
      z.send({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s_zcode_rec", configId: "thought_level", value: "xhigh" } });
      await z.next(1);

      z.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "s_zcode_rec", prompt: [{ type: "text", text: "go" }] } });
      const [errResp] = await z.next(1);
      expect(errResp!.id).toBe(4);
      expect(errResp!.error).toBeDefined();

      z.stdin.end();
      await z.exit;
      const events = await z.trace();
      // The prompt must NEVER be dispatched on run 2 when model/effort restoration failed.
      expect(events.filter((e) => e.run === 2 && e.method === "session/prompt")).toEqual([]);
      expect(z.notes.some((n) => n.includes("in-place recovery of zcode failed"))).toBe(true);
    }
  }, 15_000);

  test("configOptions-only agent (no session/set_model): model change via set_config_option, reload drift restoration, and stricter session/set_mode preserved", async () => {
    const dir = join(root, "config-options-only-recovery");
    await mkdir(dir, { recursive: true });
    const countFile = join(dir, "count");
    const traceFile = join(dir, "trace.jsonl");
    const modeFile = join(dir, "mode");
    const script = join(dir, "fake-config-only-agent.mjs");
    await writeFile(
      script,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const countFile = process.env.FAKE_COUNT;
const traceFile = process.env.FAKE_TRACE;
const modeFile = process.env.FAKE_MODE_FILE;
const run = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(run));
const trace = (o) => appendFileSync(traceFile, JSON.stringify({ run, ...o }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

let curModel = "glm-4.5-air";
let curEffort = "medium";
let curMode = existsSync(modeFile) ? readFileSync(modeFile, "utf8") : "yolo";
const saveMode = (m) => { curMode = m; writeFileSync(modeFile, m); };
const configOptions = () => [
  { id: "model", category: "model", currentValue: curModel },
  { id: "thought_level", category: "thought_level", currentValue: curEffort },
  { id: "mode", category: "mode", currentValue: curMode },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  trace({ method: m.method ?? null, id: m.id ?? null, params: m.params ?? null });
  if (m.method === "initialize") { send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === "session/set_model") {
    // ZCode/OpenCode-style agent does NOT implement session/set_model.
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found: session/set_model" } });
    return;
  }
  if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cfg_only", configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/load") {
    // Simulate model & effort drifting back to defaults on reload while persisted mode stays at its last set_mode value.
    curModel = "glm-4.5-air";
    curEffort = "medium";
    curMode = existsSync(modeFile) ? readFileSync(modeFile, "utf8") : "yolo";
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/set_mode") {
    saveMode(m.params.modeId);
    send({ jsonrpc: "2.0", id: m.id, result: {} });
    return;
  }
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "model") {
      curModel = m.params.value;
      // Changing model can adjust valid effort levels; agent returns the full configOptions list.
      curEffort = m.params.value === "glm-5.3" ? "high" : "medium";
    } else if (m.params.configId === "thought_level") {
      curEffort = m.params.value;
    } else if (m.params.configId === "mode") {
      saveMode(m.params.value);
    }
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/prompt") {
    if (run === 1) { process.exit(0); }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "model=" + curModel + ";effort=" + curEffort + ";mode=" + curMode } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr,
      log: (l) => notes.push(l),
      agentName: "opencode",
      limit: false,
      answerIdlePermissions: false,
      cancelOrphanedAsks: true,
      questionForms: true,
      restartBackoffMs: 10,
      env: { ...process.env, FAKE_COUNT: countFile, FAKE_TRACE: traceFile, FAKE_MODE_FILE: modeFile },
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);

    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await next(1);
    // Start by loading an existing session whose initial mode is "yolo" and model is "glm-4.5-air".
    send({ jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s_cfg_only", cwd: "/w", mcpServers: [] } });
    await next(1);
    // (a) Change model via session/set_config_option after session/load (which also updates valid effort to "high").
    send({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: "s_cfg_only", configId: "model", value: "glm-5.3" } });
    await next(1);
    // Explicitly set mode to "yolo" via set_config_option, then narrow to stricter "plan" via session/set_mode.
    send({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s_cfg_only", configId: "mode", value: "yolo" } });
    await next(1);
    send({ jsonrpc: "2.0", id: 4, method: "session/set_mode", params: { sessionId: "s_cfg_only", modeId: "plan" } });
    await next(1);

    // Run 1 exits 0 on prompt; run 2 reloads (drifting model back to glm-4.5-air / effort medium, mode stays plan).
    // Recovery MUST restore model via set_config_option (NEVER session/set_model) and MUST NOT replay mode=yolo!
    send({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: { sessionId: "s_cfg_only", prompt: [{ type: "text", text: "go" }] } });
    const [chunk, done] = await next(2);
    expect(chunk!.params.update.content.text).toBe("model=glm-5.3;effort=high;mode=plan");
    expect(done).toEqual({ jsonrpc: "2.0", id: 5, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);

    const events = (await Bun.file(traceFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const run2 = events.filter((e) => e.run === 2);
    // Never called session/set_model on a configOptions-only agent.
    expect(events.some((e) => e.method === "session/set_model")).toBe(false);
    // Never replayed mode via set_config_option during recovery.
    expect(run2.some((e) => e.method === "session/set_config_option" && e.params?.configId === "mode")).toBe(false);
    // Model was restored via set_config_option ("model" -> "glm-5.3"), and because changing model already set effort to "high",
    // no redundant effort call was needed (or if re-applied, it matches "high").
    expect(run2.map((e) => e.method)).toEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"]);
    expect(run2[2]!.params).toEqual({ sessionId: "s_cfg_only", configId: "model", value: "glm-5.3" });
  }, 15_000);

  test("config_option_update model change (glm-5.3 -> glm-5.4) is remembered across recovery and not overwritten back to glm-5.3", async () => {
    const dir = join(root, "config-option-update-model-recovery");
    await mkdir(dir, { recursive: true });
    const countFile = join(dir, "count");
    const traceFile = join(dir, "trace.jsonl");
    const modelFile = join(dir, "model");
    const script = join(dir, "fake-cfg-update-model.mjs");
    await writeFile(
      script,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const countFile = process.env.FAKE_COUNT;
const traceFile = process.env.FAKE_TRACE;
const modelFile = process.env.FAKE_MODEL_FILE;
const run = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(run));
const trace = (o) => appendFileSync(traceFile, JSON.stringify({ run, ...o }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

let curModel = existsSync(modelFile) ? readFileSync(modelFile, "utf8") : "glm-5.3";
const saveModel = (v) => { curModel = v; writeFileSync(modelFile, v); };
const configOptions = () => [
  { id: "model", category: "model", currentValue: curModel },
  { id: "thought_level", category: "thought_level", currentValue: "medium" },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  trace({ method: m.method ?? null, id: m.id ?? null, params: m.params ?? null });
  if (m.method === "initialize") { send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === "session/new") {
    saveModel("glm-5.3");
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cfg_upd_model", configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/load") {
    curModel = existsSync(modelFile) ? readFileSync(modelFile, "utf8") : "glm-5.3";
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "model") saveModel(m.params.value);
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (text === "/model glm-5.4") {
      saveModel("glm-5.4");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "switched" } },
        },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (run === 1) { process.exit(0); }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "model=" + curModel } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr,
      log: () => {},
      agentName: "zcode",
      limit: false,
      answerIdlePermissions: false,
      cancelOrphanedAsks: true,
      questionForms: true,
      restartBackoffMs: 10,
      env: { ...process.env, FAKE_COUNT: countFile, FAKE_TRACE: traceFile, FAKE_MODEL_FILE: modelFile },
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);

    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await next(1);
    send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await next(1);
    send({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: "s_cfg_upd_model", configId: "model", value: "glm-5.3" } });
    await next(1);
    // Agent announces model change (glm-5.3 -> glm-5.4) via config_option_update.
    send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s_cfg_upd_model", prompt: [{ type: "text", text: "/model glm-5.4" }] } });
    await next(3);

    // Run 1 exits 0 on the next prompt; recovery must keep glm-5.4 and NOT overwrite it back to glm-5.3.
    send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "s_cfg_upd_model", prompt: [{ type: "text", text: "go" }] } });
    const [chunk, done] = await next(2);
    expect(chunk!.params.update.content.text).toBe("model=glm-5.4");
    expect(done).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);

    const events = (await Bun.file(traceFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const run2 = events.filter((e) => e.run === 2);
    expect(run2.map((e) => e.method)).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(run2.some((e) => e.method === "session/set_config_option" && e.params?.value === "glm-5.3")).toBe(false);
  }, 15_000);

  test("config_option_update effort correction (max -> high) prevents recovery from re-applying refused max", async () => {
    const dir = join(root, "config-option-update-effort-recovery");
    await mkdir(dir, { recursive: true });
    const countFile = join(dir, "count");
    const traceFile = join(dir, "trace.jsonl");
    const script = join(dir, "fake-cfg-update-effort.mjs");
    await writeFile(
      script,
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const countFile = process.env.FAKE_COUNT;
const traceFile = process.env.FAKE_TRACE;
const run = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(run));
const trace = (o) => appendFileSync(traceFile, JSON.stringify({ run, ...o }) + "\\n");
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

let curModel = "glm-5.3";
let curEffort = "medium";
const configOptions = () => [
  { id: "model", category: "model", currentValue: curModel },
  { id: "thought_level", category: "thought_level", currentValue: curEffort },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  trace({ method: m.method ?? null, id: m.id ?? null, params: m.params ?? null });
  if (m.method === "initialize") { send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }); return; }
  if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cfg_upd_effort", configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/load") {
    // Effort drifts back to default "medium" on reload so recovery must re-apply the remembered effort.
    curEffort = "medium";
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "thought_level") {
      if (run > 1 && m.params.value === "max") {
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "unsupported thought_level: max" } });
        return;
      }
      curEffort = m.params.value;
    }
    send({ jsonrpc: "2.0", id: m.id, result: { configOptions: configOptions() } });
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (text === "clamp-effort") {
      curEffort = "high";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clamped" } },
        },
      });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (run === 1) { process.exit(0); }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "effort=" + curEffort } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const lines: string[] = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        lines.push(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr,
      log: () => {},
      agentName: "zcode",
      limit: false,
      answerIdlePermissions: false,
      cancelOrphanedAsks: true,
      questionForms: true,
      restartBackoffMs: 10,
      env: { ...process.env, FAKE_COUNT: countFile, FAKE_TRACE: traceFile },
    });
    let read = 0;
    const next = async (count: number): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 10_000;
      while (lines.length < read + count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} line(s); have ${lines.slice(read).join(" | ")}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
      const out = lines.slice(read, read + count).map((l) => JSON.parse(l) as Record<string, any>);
      read += count;
      return out;
    };
    const send = (o: unknown) => stdin.write(`${JSON.stringify(o)}\n`);

    send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
    await next(1);
    send({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } });
    await next(1);
    send({ jsonrpc: "2.0", id: 2, method: "session/set_config_option", params: { sessionId: "s_cfg_upd_effort", configId: "thought_level", value: "max" } });
    await next(1);
    // Agent announces effort correction (max -> high) via config_option_update.
    send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s_cfg_upd_effort", prompt: [{ type: "text", text: "clamp-effort" }] } });
    await next(3);

    // Run 1 exits 0 on the next prompt; run 2 refuses "max" and drifts to "medium" on load.
    // Recovery must re-apply "high" (NOT "max") and complete the turn on "high".
    send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "s_cfg_upd_effort", prompt: [{ type: "text", text: "go" }] } });
    const [chunk, done] = await next(2);
    expect(chunk!.params.update.content.text).toBe("effort=high");
    expect(done).toEqual({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);

    const events = (await Bun.file(traceFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const run2 = events.filter((e) => e.run === 2);
    expect(run2.map((e) => e.method)).toEqual(["initialize", "session/load", "session/set_config_option", "session/prompt"]);
    expect(run2[2]!.params).toEqual({ sessionId: "s_cfg_upd_effort", configId: "thought_level", value: "high" });
    expect(run2.some((e) => e.method === "session/set_config_option" && e.params?.value === "max")).toBe(false);
  }, 15_000);
});

describe("LineSplitter line cap (mo-zdpqpw)", () => {
  test("defaults to a 40 MiB line cap", () => {
    expect(MAX_LINE_BYTES).toBe(40 * 1024 * 1024);
    const splitter = new LineSplitter();
    expect(splitter.maxLineBytes).toBe(40 * 1024 * 1024);
  });

  test("accepts lines up to the exact cap and discards lines exceeding it, then resynchronises on newline", () => {
    const overflows: OversizedLineInfo[] = [];
    const splitter = new LineSplitter(16, (info) => overflows.push(info));

    const exact = "a".repeat(16);
    const tooLong = "b".repeat(17);
    const after = '{"ok":1}';
    const lines = splitter.push(Buffer.from(`${exact}\n${tooLong}\n${after}\n`));

    expect(lines.map((b) => b.toString("utf8"))).toEqual([exact, after]);
    expect(splitter.overflowCount).toBe(1);
    expect(overflows.map((o) => ({ observed: o.observedBytes, limit: o.maxLineBytes }))).toEqual([{ observed: 17, limit: 16 }]);
    expect(splitter.midLine()).toBe(false);
  });

  test("discards multi-chunk oversized lines without buffering unboundedly, retains bounded head/tail samples, and recovers at the next newline", () => {
    const overflows: OversizedLineInfo[] = [];
    const splitter = new LineSplitter(64, (info) => overflows.push(info), 32);

    // Stream head + 50 chunks of 32 bytes + tail with no newline until the end.
    expect(splitter.push(Buffer.from('{"jsonrpc":"2.0","id":77,'))).toEqual([]);
    const chunk = Buffer.alloc(32, 0x78);
    for (let i = 0; i < 50; i++) {
      expect(splitter.push(chunk)).toEqual([]);
    }
    expect(splitter.midLine()).toBe(true);
    // Callback fires when the oversized line terminates so tail sample is complete.
    expect(overflows).toEqual([]);

    const out = splitter.push(Buffer.from(',"method":"session/prompt"}\n{"recovered":true}\n'));
    expect(out.map((b) => b.toString("utf8"))).toEqual(['{"recovered":true}']);
    expect(splitter.midLine()).toBe(false);
    expect(splitter.overflowCount).toBe(1);
    expect(overflows).toHaveLength(1);
    expect(overflows[0]!.observedBytes).toBe(25 + 50 * 32 + 27);
    expect(overflows[0]!.head.length).toBeLessThanOrEqual(32);
    expect(overflows[0]!.tail.length).toBeLessThanOrEqual(32);
    expect(recoverJsonRpcMetaFromSamples(overflows[0]!.head, overflows[0]!.tail)).toEqual({
      id: 77,
      method: "session/prompt",
    });
  });

  test("discards an unterminated oversized line on rest()", () => {
    const overflows: OversizedLineInfo[] = [];
    const splitter = new LineSplitter(10, (info) => overflows.push(info));
    expect(splitter.push(Buffer.from("01234567890"))).toEqual([]);
    expect(splitter.midLine()).toBe(true);
    expect(splitter.rest().length).toBe(0);
    expect(splitter.overflowCount).toBe(1);
    expect(overflows).toHaveLength(1);
    expect(splitter.midLine()).toBe(false);
  });

  test("recoverJsonRpcMetaFromSamples extracts top-level id/method before or after huge payload and ignores nested keys", () => {
    const before = Buffer.from('{"jsonrpc":"2.0","id":"req-1","method":"session/prompt","params":{"id":"nested","method":"nested","data":"xxxx');
    const beforeTail = Buffer.from('xxxx"}}');
    expect(recoverJsonRpcMetaFromSamples(before, beforeTail)).toEqual({ id: "req-1", method: "session/prompt" });

    const afterHead = Buffer.from('{"jsonrpc":"2.0","params":{"id":999,"method":"nested","blob":"xxxx');
    const afterTail = Buffer.from('xxxx"},"method":"session/prompt","id":42}');
    expect(recoverJsonRpcMetaFromSamples(afterHead, afterTail)).toEqual({ id: 42, method: "session/prompt" });

    // Notification (no top-level id even if nested object has "id").
    const notifHead = Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{"id":"nested-only","text":"xxxx');
    const notifTail = Buffer.from('xxxx"}}');
    expect(recoverJsonRpcMetaFromSamples(notifHead, notifTail)).toEqual({ method: "session/update" });
  });

  test("recoverJsonRpcMetaFromSamples rejects a numeric id cut off at the exact end of the head sample", () => {
    // e.g. `18461` truncated right after `1` at the end of the head sample must NOT be misread as `1`.
    const cutHead = Buffer.from('{"jsonrpc":"2.0","method":"session/prompt","id":1');
    const cutTail = Buffer.from('8461,"params":{"text":"xxxx"}}');
    expect(recoverJsonRpcMetaFromSamples(cutHead, cutTail)).toEqual({ method: "session/prompt" });

    const cutMultiDigit = Buffer.from('{"jsonrpc":"2.0","id":184');
    expect(recoverJsonRpcMetaFromSamples(cutMultiDigit, Buffer.from('61,"params":{}}'))).toEqual({});

    // A numeric id followed by a valid JSON delimiter in the head sample is still accepted.
    const delimitedHead = Buffer.from('{"jsonrpc":"2.0","id":18461,"method":"session/prompt","params":{"text":"xxxx');
    expect(recoverJsonRpcMetaFromSamples(delimitedHead, Buffer.from('xxxx"}}'))).toEqual({
      id: 18461,
      method: "session/prompt",
    });
  });

  test("rejects invalid maxLineBytes", () => {
    expect(() => new LineSplitter(0)).toThrow(RangeError);
    expect(() => new LineSplitter(-1)).toThrow(RangeError);
    expect(() => new LineSplitter(Number.NaN)).toThrow(RangeError);
  });
});

describe("StdoutBackpressure (mo-zdpqpw)", () => {
  test("defaults to 4 MiB high watermark and 1 MiB low watermark", () => {
    expect(STDOUT_HIGH_WATERMARK_BYTES).toBe(4 * 1024 * 1024);
    expect(STDOUT_LOW_WATERMARK_BYTES).toBe(1 * 1024 * 1024);
    expect(STDOUT_PER_LINE_OVERHEAD_BYTES).toBeGreaterThan(0);
    const bp = new StdoutBackpressure();
    expect(bp.highWatermarkBytes).toBe(4 * 1024 * 1024);
    expect(bp.lowWatermarkBytes).toBe(1 * 1024 * 1024);
  });

  test("pauses above high watermark, holds through hysteresis band, and resumes below low watermark", () => {
    let pauses = 0;
    let resumes = 0;
    const stream = {
      destroyed: false,
      readableEnded: false,
      pause: () => {
        pauses += 1;
      },
      resume: () => {
        resumes += 1;
      },
    };
    const transitions: Array<{ paused: boolean; queued: number }> = [];
    const bp = new StdoutBackpressure(100, 25, (paused, queued) => transitions.push({ paused, queued }));

    // At exact high watermark: still not paused.
    bp.add(100, stream, false);
    expect(pauses).toBe(0);
    expect(bp.paused).toBe(false);

    // Exceeding high watermark pauses once.
    bp.add(1, stream, false);
    expect(pauses).toBe(1);
    expect(bp.paused).toBe(true);

    // Further additions while paused do not pause again.
    bp.add(50, stream, false);
    expect(pauses).toBe(1);
    expect(bp.queuedBytes).toBe(151);

    // Draining to exact low watermark stays paused (must drop below low watermark).
    bp.release(126, stream, false);
    expect(bp.queuedBytes).toBe(25);
    expect(resumes).toBe(0);
    expect(bp.paused).toBe(true);

    // Dropping below low watermark resumes once.
    bp.release(1, stream, false);
    expect(bp.queuedBytes).toBe(24);
    expect(resumes).toBe(1);
    expect(bp.paused).toBe(false);
    expect(transitions).toEqual([
      { paused: true, queued: 101 },
      { paused: false, queued: 24 },
    ]);
  });

  test("ties pause state to the specific stream instance across respawns", () => {
    let s1Resumes = 0;
    let s2Resumes = 0;
    const stream1 = { destroyed: false, readableEnded: false, pause: () => {}, resume: () => { s1Resumes += 1; } };
    const stream2 = { destroyed: false, readableEnded: false, pause: () => {}, resume: () => { s2Resumes += 1; } };
    const bp = new StdoutBackpressure(100, 25);

    bp.add(60, stream1, false);
    // Stream 1 ends, child respawns with stream 2, stream 2 gets paused.
    bp.resetPause(stream1);
    bp.add(60, stream2, false);
    expect(bp.paused).toBe(true);

    // Releasing old stream1 bytes must NOT clear or resume stream2's pause state.
    bp.release(60, stream1, true);
    expect(bp.paused).toBe(true);
    expect(s1Resumes).toBe(0);
    expect(s2Resumes).toBe(0);

    // Releasing stream2 bytes resumes stream2.
    bp.release(60, stream2, false);
    expect(bp.paused).toBe(false);
    expect(s2Resumes).toBe(1);
  });

  test("resumeIfPaused explicitly resumes only the paused stream", () => {
    let s1Resumes = 0;
    const stream1 = { destroyed: false, readableEnded: false, pause: () => {}, resume: () => { s1Resumes += 1; } };
    const stream2 = { destroyed: false, readableEnded: false, pause: () => {}, resume: () => {} };
    const bp = new StdoutBackpressure(10, 5);
    bp.add(20, stream1, false);
    expect(bp.paused).toBe(true);

    bp.resumeIfPaused(stream2);
    expect(bp.paused).toBe(true);
    expect(s1Resumes).toBe(0);

    bp.resumeIfPaused(stream1);
    expect(bp.paused).toBe(false);
    expect(s1Resumes).toBe(1);
  });

  test("does not resume an ended, destroyed, or readableEnded stream", () => {
    for (const variant of [
      { ended: true, destroyed: false, readableEnded: false },
      { ended: false, destroyed: true, readableEnded: false },
      { ended: false, destroyed: false, readableEnded: true },
    ]) {
      let resumes = 0;
      const stream = {
        destroyed: false,
        readableEnded: false,
        pause: () => {},
        resume: () => {
          resumes += 1;
        },
      };
      const bp = new StdoutBackpressure(10, 5);
      bp.add(20, stream, false);
      expect(bp.paused).toBe(true);
      stream.destroyed = variant.destroyed;
      stream.readableEnded = variant.readableEnded;
      bp.release(20, stream, variant.ended);
      expect(bp.paused).toBe(false);
      expect(resumes).toBe(0);
    }
  });

  test("rejects invalid watermarks including lowWatermarkBytes <= 0", () => {
    expect(() => new StdoutBackpressure(0, 1)).toThrow(RangeError);
    expect(() => new StdoutBackpressure(100, 0)).toThrow(RangeError);
    expect(() => new StdoutBackpressure(100, -1)).toThrow(RangeError);
    expect(() => new StdoutBackpressure(100, 101)).toThrow(RangeError);
  });
});

describe("runAcpRelay stdout backpressure and line cap (mo-zdpqpw)", () => {
  test("discards an oversized agent stdout line and keeps delivering subsequent valid lines", async () => {
    const dir = join(root, "line-cap-e2e");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cap" } });
    else if (m.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_cap", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before" } } } });
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_cap", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "X".repeat(2000) } } } }) + "\\n");
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_cap", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after" } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: (l) => notes.push(l),
      limit: false,
      maxLineBytes: 512,
    });

    const waitFor = async (count: number) => {
      const deadline = Date.now() + 10_000;
      while (received.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} messages; got ${received.length}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 25);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_cap", prompt: [{ type: "text", text: "go" }] } })}\n`);

    await waitFor(5);
    stdin.end();
    expect(await exit).toBe(0);

    expect(received[2]!.params.update.content.text).toBe("before");
    expect(received[3]!.params.update.content.text).toBe("after");
    expect(received[4]).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
    expect(notes.some((n) => n.includes("discarded agent stdout line exceeding 512 bytes"))).toBe(true);
  }, 15_000);

  test("pauses child stdout above high watermark and resumes below low watermark without dropping or reordering messages", async () => {
    const dir = join(root, "stdout-backpressure-e2e");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    const TOTAL = 40;
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_bp" } });
    else if (m.method === "session/prompt") {
      const pad = "p".repeat(256);
      for (let i = 0; i < ${TOTAL}; i++) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_bp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "seq:" + i + ":" + pad } } } });
      }
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let holdWrites = false;
    const heldCallbacks: Array<() => void> = [];
    let wake: (() => void) | undefined;

    const slowStdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        pending += chunk.toString("utf8");
        for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
          received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
          pending = pending.slice(nl + 1);
        }
        wake?.();
        if (holdWrites) {
          heldCallbacks.push(callback);
        } else {
          callback();
        }
      },
    });

    const bpEvents: Array<{ paused: boolean; queuedBytes: number }> = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout: slowStdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      stdoutHighWatermarkBytes: 2048,
      stdoutLowWatermarkBytes: 512,
      onStdoutBackpressure: (paused, queuedBytes) => {
        bpEvents.push({ paused, queuedBytes });
        wake?.();
      },
    });

    const waitUntil = async (cond: () => boolean, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 15);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    await waitUntil(() => received.length >= 2, "handshake responses");

    // Hold client stdout writes so queued bytes accumulate above the 2 KiB high watermark.
    holdWrites = true;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_bp", prompt: [{ type: "text", text: "burst" }] } })}\n`);
    await waitUntil(() => bpEvents.some((e) => e.paused), "stdout pause");

    const pauseEvent = bpEvents.find((e) => e.paused)!;
    expect(pauseEvent.queuedBytes).toBeGreaterThan(2048);

    // Release writes so the chain drains below the 512 B low watermark and resumes child stdout.
    holdWrites = false;
    while (heldCallbacks.length > 0) heldCallbacks.shift()!();

    await waitUntil(() => received.length >= 2 + TOTAL + 1, "all burst messages");
    stdin.end();
    expect(await exit).toBe(0);

    const resumeEvent = bpEvents.find((e) => !e.paused);
    expect(resumeEvent).toBeDefined();
    expect(resumeEvent!.queuedBytes).toBeLessThan(512);

    const updates = received.slice(2, 2 + TOTAL);
    expect(updates.map((m) => Number(String(m.params.update.content.text).split(":")[1]))).toEqual(
      Array.from({ length: TOTAL }, (_, i) => i),
    );
    expect(received[2 + TOTAL]).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
  }, 15_000);

  test("oversized client request (id before params and id after params) returns JSON-RPC error and allows subsequent normal requests", async () => {
    const dir = join(root, "oversized-client-req");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cli" } });
    else if (m.method === "session/prompt") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_cli", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const notes: string[] = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: (l) => notes.push(l),
      limit: false,
      maxLineBytes: 512,
    });

    const waitFor = async (count: number) => {
      const deadline = Date.now() + 10_000;
      while (received.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count}; got ${received.length}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 20);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    await waitFor(2);

    const secretPayload = "SECRET_PAYLOAD_NEVER_LOG_".repeat(40);
    // 1. Oversized client request with id BEFORE params.
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "cli-before", method: "session/prompt", params: { sessionId: "s_cli", prompt: [{ type: "text", text: secretPayload }] } })}\n`);
    await waitFor(3);
    expect(received[2]!.id).toBe("cli-before");
    expect(received[2]!.error.code).toBe(OVERSIZED_LINE_RPC_CODE);
    expect(received[2]!.error.message).toContain("512-byte line cap");
    expect(received[2]!.error.message).not.toContain("SECRET_PAYLOAD");

    // 2. Oversized client request with id AFTER params.
    stdin.write(`{"jsonrpc":"2.0","params":{"sessionId":"s_cli","prompt":[{"type":"text","text":"${secretPayload}"}]},"method":"session/prompt","id":99}\n`);
    await waitFor(4);
    expect(received[3]!.id).toBe(99);
    expect(received[3]!.error.code).toBe(OVERSIZED_LINE_RPC_CODE);
    expect(received[3]!.error.message).toContain("512-byte line cap");
    expect(received[3]!.error.message).not.toContain("SECRET_PAYLOAD");

    // 3. Subsequent normal request still succeeds.
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 100, method: "session/prompt", params: { sessionId: "s_cli", prompt: [{ type: "text", text: "ok" }] } })}\n`);
    await waitFor(6);
    expect(received[4]!.params.update.content.text).toBe("ok");
    expect(received[5]).toEqual({ jsonrpc: "2.0", id: 100, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);
    expect(notes.every((n) => !n.includes("SECRET_PAYLOAD"))).toBe(true);
  }, 15_000);

  test("oversized agent response to session/prompt returns JSON-RPC error, closes prompt state cleanly, and subsequent normal requests succeed", async () => {
    const dir = join(root, "oversized-agent-resp");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_resp" } });
    else if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text;
      if (text === "huge-response") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_resp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before-oversized-resp" } } } });
        // Put id at the tail after a huge result payload.
        process.stdout.write('{"jsonrpc":"2.0","result":{"stopReason":"end_turn","blob":"' + "Z".repeat(2000) + '"},"id":' + JSON.stringify(m.id) + '}\\n');
      } else {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_resp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
        send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      keepaliveIntervalMs: 80,
      maxLineBytes: 512,
    });

    const waitFor = async (count: number) => {
      const deadline = Date.now() + 10_000;
      while (received.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count}; got ${received.length}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 20);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_resp", prompt: [{ type: "text", text: "huge-response" }] } })}\n`);

    await waitFor(4);
    expect(received[2]!.params.update.content.text).toBe("before-oversized-resp");
    expect(received[3]!.id).toBe(2);
    expect(received[3]!.error.code).toBe(OVERSIZED_LINE_RPC_CODE);
    expect(received[3]!.error.data.direction).toBe("agent_response");

    // Wait past keepaliveIntervalMs to verify the prompt was closed cleanly and no keepalives fire.
    await new Promise((r) => setTimeout(r, 180));
    expect(received.length).toBe(4);

    // Subsequent normal prompt succeeds.
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s_resp", prompt: [{ type: "text", text: "normal" }] } })}\n`);
    await waitFor(6);
    expect(received[4]!.params.update.content.text).toBe("ok");
    expect(received[5]).toEqual({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);
    // Prompt 2 must not be answered a second time on exit.
    expect(received.filter((m) => m.id === 2)).toHaveLength(1);
  }, 15_000);

  test("oversized agent-to-client request returns JSON-RPC error to the agent for that id", async () => {
    const dir = join(root, "oversized-agent-req");
    await mkdir(dir, { recursive: true });
    const traceFile = join(dir, "agent-received.jsonl");
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const fs = require("node:fs");
const traceFile = process.env.TRACE_FILE;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    fs.appendFileSync(traceFile, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_areq" } });
    else if (m.method === "session/prompt") {
      // Agent sends an oversized request to client.
      send({ jsonrpc: "2.0", id: "agent-req-7", method: "elicitation/create", params: { sessionId: "s_areq", message: "Q".repeat(2000) } });
    } else if (m.id === "agent-req-7" && m.error) {
      // Agent got the relay's error reply and finishes the prompt cleanly.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_areq", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "handled-oversized-req" } } } });
      send({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      maxLineBytes: 512,
      env: { ...process.env, TRACE_FILE: traceFile },
    });

    const waitFor = async (count: number) => {
      const deadline = Date.now() + 10_000;
      while (received.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count}; got ${received.length}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 20);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_areq", prompt: [{ type: "text", text: "ask" }] } })}\n`);

    await waitFor(4);
    expect(received[2]!.params.update.content.text).toBe("handled-oversized-req");
    expect(received[3]).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

    stdin.end();
    expect(await exit).toBe(0);

    const agentTrace = (await Bun.file(traceFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const errReply = agentTrace.find((m) => m.id === "agent-req-7");
    expect(errReply).toBeDefined();
    expect(errReply!.error.code).toBe(OVERSIZED_LINE_RPC_CODE);
    expect(errReply!.error.data.direction).toBe("agent_request");
  }, 15_000);

  test("explicitly resumes paused child stdout on child exit so relay finishes cleanly without stalling", async () => {
    const dir = join(root, "paused-stdout-exit");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/prompt") {
      // Burst small lines (per-line overhead + payload triggers pause) and exit immediately while stdout is paused.
      for (let i = 0; i < 30; i++) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_exit", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "m" + i } } } });
      }
      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      process.exit(0);
    }
  }
});
`,
    );

    const stdin = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let holdWrites = false;
    const heldCallbacks: Array<() => void> = [];
    let wake: (() => void) | undefined;

    const slowStdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        pending += chunk.toString("utf8");
        for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
          received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
          pending = pending.slice(nl + 1);
        }
        wake?.();
        if (holdWrites) heldCallbacks.push(callback);
        else callback();
      },
    });

    const bpEvents: Array<{ paused: boolean; queuedBytes: number }> = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout: slowStdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      recoverOnUnexpectedExit0: false,
      stdoutHighWatermarkBytes: 1024,
      stdoutLowWatermarkBytes: 256,
      onStdoutBackpressure: (paused, queuedBytes) => {
        bpEvents.push({ paused, queuedBytes });
        wake?.();
      },
    });

    const waitUntil = async (cond: () => boolean, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 15);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    await waitUntil(() => received.length >= 1, "init");

    holdWrites = true;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s_exit", prompt: [{ type: "text", text: "go" }] } })}\n`);
    await waitUntil(() => bpEvents.some((e) => e.paused), "stdout pause");
    // Child exits while writes are still held; exit handler must resume paused stdout immediately.
    await waitUntil(() => bpEvents.some((e) => !e.paused), "explicit resume on child exit");

    holdWrites = false;
    while (heldCallbacks.length > 0) heldCallbacks.shift()!();

    expect(await exit).toBe(0);
    expect(received.at(-1)).toEqual({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
  }, 15_000);

  test("does not re-pause stdout after child exits with >4 MiB backlog and >500 ms client stall; delivers every update and real end_turn intact", async () => {
    const dir = join(root, "paused-exit-large-backlog");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    // 64 updates * ~72 KiB = ~4.6 MiB (> 4 MiB default high watermark), followed by 12 small tail updates + end_turn.
    const BIG_COUNT = 64;
    const TAIL_COUNT = 12;
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_big" } });
    else if (m.method === "session/prompt") {
      const pad = "x".repeat(72 * 1024);
      let idx = 0;
      const writeNext = () => {
        while (idx < ${BIG_COUNT}) {
          const ok = send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s_big", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "big:" + idx + ":" + pad } } },
          });
          idx += 1;
          if (!ok) {
            process.stdout.once("drain", writeNext);
            return;
          }
        }
        // Once the >4 MiB burst has pushed the relay over its high watermark, write final small updates + end_turn and exit with code 3.
        for (let t = 0; t < ${TAIL_COUNT}; t++) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "s_big", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tail:" + t } } },
          });
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n", () => {
          process.exit(3);
        });
      };
      writeNext();
    }
  }
});
`,
    );

    const stdin = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let holdWrites = false;
    const heldCallbacks: Array<() => void> = [];
    let wake: (() => void) | undefined;

    const slowStdout = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        pending += chunk.toString("utf8");
        for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
          received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
          pending = pending.slice(nl + 1);
        }
        wake?.();
        if (holdWrites) heldCallbacks.push(callback);
        else callback();
      },
    });

    const bpEvents: Array<{ paused: boolean; queuedBytes: number }> = [];
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout: slowStdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      onStdoutBackpressure: (paused, queuedBytes) => {
        bpEvents.push({ paused, queuedBytes });
        wake?.();
      },
    });

    const waitUntil = async (cond: () => boolean, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 15);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    await waitUntil(() => received.length >= 2, "handshake");

    // Hold client stdout writes while the agent floods >4 MiB and exits.
    holdWrites = true;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_big", prompt: [{ type: "text", text: "flood" }] } })}\n`);
    await waitUntil(() => bpEvents.some((e) => e.paused), "stdout pause above 4 MiB");

    // Keep client stalled for 700 ms (> 500 ms STDOUT_DRAIN_MS) while child exits.
    await new Promise((r) => setTimeout(r, 700));

    // Release the client stall and let the queued chain drain.
    holdWrites = false;
    while (heldCallbacks.length > 0) heldCallbacks.shift()!();

    expect(await exit).toBe(3);
    expect(pending).toBe("");

    const bigUpdates = received.filter((m) => String(m.params?.update?.content?.text ?? "").startsWith("big:"));
    const tailUpdates = received.filter((m) => String(m.params?.update?.content?.text ?? "").startsWith("tail:"));
    expect(bigUpdates.map((m) => Number(String(m.params.update.content.text).split(":")[1]))).toEqual(
      Array.from({ length: BIG_COUNT }, (_, i) => i),
    );
    expect(tailUpdates.map((m) => Number(String(m.params.update.content.text).split(":")[1]))).toEqual(
      Array.from({ length: TAIL_COUNT }, (_, i) => i),
    );
    const promptResponses = received.filter((m) => m.id === 2);
    expect(promptResponses).toEqual([{ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }]);
  }, 15_000);

  test("separates a trailing partial stdout fragment from the relay's JSON-RPC error answer on agent exit", async () => {
    const dir = join(root, "partial-fragment-before-error");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/prompt") {
      // Emit a partial JSON fragment without a trailing newline and crash with code 3 while prompt is open.
      process.stdout.write('{"jsonrpc":"2.0","method":"session/update","partial":tr', () => {
        process.exit(3);
      });
    }
  }
});
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let rawOut = "";
    stdout.on("data", (d: Buffer) => {
      rawOut += d.toString("utf8");
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
    });

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s_frag", prompt: [{ type: "text", text: "go" }] } })}\n`);

    expect(await exit).toBe(3);
    const outLines = rawOut.trim().split("\n");
    expect(outLines.length).toBeGreaterThanOrEqual(3);
    // The error answer on the final line must parse cleanly as standalone JSON (not glued onto the partial fragment).
    const lastMsg = JSON.parse(outLines.at(-1)!) as Record<string, any>;
    expect(lastMsg.id).toBe(1);
    expect(lastMsg.error.data.reason).toBe("agent_ended");
    expect(lastMsg.error.data.exitCode).toBe(3);
  }, 15_000);

  test("oversized client response to agent request (colliding id: 2) sends error to agent and no spurious error to client", async () => {
    const dir = join(root, "oversized-client-resp");
    await mkdir(dir, { recursive: true });
    const traceFile = join(dir, "agent-received.jsonl");
    const script = join(dir, "agent.cjs");
    await writeFile(
      script,
      `
const fs = require("node:fs");
const traceFile = process.env.TRACE_FILE;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    fs.appendFileSync(traceFile, JSON.stringify(m) + "\\n");
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s_cresp" } });
    else if (m.method === "session/prompt") {
      // Agent initiates a request with id: 2, intentionally colliding with the open client prompt id: 2.
      send({ jsonrpc: "2.0", id: 2, method: "elicitation/create", params: { sessionId: "s_cresp", message: "choose" } });
    } else if (m.id === 2 && m.method === undefined && m.error) {
      // Agent received the relay's error for the oversized client response and completes the prompt cleanly.
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s_cresp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agent-got-client-resp-err" } } } });
      send({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    );

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: Array<Record<string, any>> = [];
    let pending = "";
    let wake: (() => void) | undefined;
    stdout.on("data", (d: Buffer) => {
      pending += d.toString("utf8");
      for (let nl = pending.indexOf("\n"); nl !== -1; nl = pending.indexOf("\n")) {
        received.push(JSON.parse(pending.slice(0, nl)) as Record<string, any>);
        pending = pending.slice(nl + 1);
      }
      wake?.();
    });
    const exit = runAcpRelay({
      command: process.execPath,
      args: [script],
      stdin,
      stdout,
      stderr: new PassThrough(),
      log: () => {},
      limit: false,
      maxLineBytes: 512,
      env: { ...process.env, TRACE_FILE: traceFile },
    });

    const waitFor = async (count: number) => {
      const deadline = Date.now() + 10_000;
      while (received.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${count}; got ${received.length}`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 20);
        });
      }
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s_cresp", prompt: [{ type: "text", text: "ask" }] } })}\n`);

    // Wait for init, session/new, and agent's elicitation/create request (id: 2).
    await waitFor(3);
    expect(received[2]!.id).toBe(2);
    expect(received[2]!.method).toBe("elicitation/create");

    // Client replies to the agent's request with an oversized response (id: 2, no method).
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { action: "accept", content: { blob: "R".repeat(2000) } } })}\n`);

    // Wait for the agent's update and final end_turn response for prompt id: 2.
    await waitFor(5);
    expect(received[3]!.params.update.content.text).toBe("agent-got-client-resp-err");
    expect(received[4]).toEqual({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });

    // Client must NOT have received any spurious JSON-RPC error for id: 2.
    expect(received.filter((m) => m.id === 2 && m.error !== undefined)).toEqual([]);

    stdin.end();
    expect(await exit).toBe(0);

    // Agent must have received the JSON-RPC error for id: 2 with direction: "client_response".
    const agentTrace = (await Bun.file(traceFile).text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);
    const errToAgent = agentTrace.find((m) => m.id === 2 && m.method === undefined && m.error !== undefined);
    expect(errToAgent).toBeDefined();
    expect(errToAgent!.error.code).toBe(OVERSIZED_LINE_RPC_CODE);
    expect(errToAgent!.error.data.direction).toBe("client_response");
  }, 15_000);
});
