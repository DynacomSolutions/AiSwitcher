import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { DatabaseMetrics } from "../../src/gateway/pg-db-metrics.ts";
import { leaderSqlOptions, PgLeader } from "../../src/gateway/pg-leader.ts";
import { bunListenConn, listenSqlOptions, SharedListener, type ListenConn, type OpenListenConn } from "../../src/gateway/pg-listen.ts";
import type { PgOptions } from "../../src/gateway/pg-routes.ts";
import { templateText } from "../../src/gateway/pg-statement-class.ts";

/**
 * Close hooks of the session connections, with fake drivers (they always run, no database needed).
 * They fail when a hook is removed: the leader's `onclose`, the LISTEN `onclose` that calls `onClose()`, and the retry after a
 * close that happens while the LISTEN connection is still opening.
 */

const quiet = (): void => undefined;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(5);
}

describe("leader close hook (fake driver)", () => {
  /** A fake `new SQL` for the leader: it records the options and answers the lock query with `got: true`. */
  function leaderDriver() {
    const made: Array<{ options: PgOptions; closed: number }> = [];
    const open = (_url: string, options: PgOptions): SQL => {
      const rec = { options, closed: 0 };
      made.push(rec);
      const conn = ((strings: TemplateStringsArray) => Promise.resolve(/pg_try_advisory_lock/.test(templateText(strings)) ? [{ got: true }] : [{ x: 1 }])) as unknown as Record<string, unknown>;
      conn.close = async () => void (rec.closed += 1);
      const pool = { reserve: async () => conn, close: async () => void (rec.closed += 1) };
      return pool as never;
    };
    return { open, made };
  }

  test("a lost session drops leadership at once, without a tick of the old leader", async () => {
    const { open, made } = leaderDriver();
    const metrics = new DatabaseMetrics();
    const leader = new PgLeader("postgres://unused", 60_000, 50, { workload: "w", metrics, open });
    expect(leader.connectionUp).toBe(false);
    await leader.tick();
    expect(leader.connectionUp).toBe(true);
    expect(leader.isLeader()).toBe(true);
    expect(metrics.leaderValue("w", "gateway")).toBe(1);

    // The server closes the session. The driver calls `onclose`. No tick runs after that.
    (made[0]!.options as { onclose: () => void }).onclose();
    expect(leader.connectionUp).toBe(false);
    expect(leader.isLeader()).toBe(false);
    expect(metrics.leaderValue("w", "gateway")).toBe(0);
    expect(made[0]!.closed).toBe(1);

    // The next tick opens a new connection and takes the lock again.
    await leader.tick();
    expect(leader.isLeader()).toBe(true);
    await leader.stop();
    expect(leader.connectionUp).toBe(false);
  });

  test("closing the leader on purpose does not report a lost session", async () => {
    const { open, made } = leaderDriver();
    const metrics = new DatabaseMetrics();
    const leader = new PgLeader("postgres://unused", 60_000, 50, { workload: "w", metrics, open });
    await leader.tick();
    await leader.stop();
    const before = made[0]!.closed;
    (made[0]!.options as { onclose: () => void }).onclose();
    expect(made[0]!.closed).toBe(before);
    expect(metrics.leaderValue("w", "gateway")).toBe(0);
  });

  test("a late close from the old session leaves the new leader in place", async () => {
    const { open, made } = leaderDriver();
    const metrics = new DatabaseMetrics();
    const leader = new PgLeader("postgres://unused", 60_000, 50, { workload: "w", metrics, open });
    try {
      expect(await leader.tick()).toBe(true);
      const oldClose = (made[0]!.options as { onclose: () => void }).onclose;
      oldClose();
      expect(await leader.tick()).toBe(true);

      oldClose();
      expect(leader.isLeader()).toBe(true);
      expect(metrics.leaderValue("w", "gateway")).toBe(1);
      expect(made).toHaveLength(2);
      expect(made[1]!.closed).toBe(0);
    } finally {
      await leader.stop();
    }
  });

  test("the plain leader pool sends no application_name; the named one sends <workload>-session", async () => {
    const plain = leaderSqlOptions("w", false, quiet) as Record<string, unknown>;
    expect(plain.max).toBe(1);
    expect("connection" in plain).toBe(false);
    expect(leaderSqlOptions("w", true, quiet)).toMatchObject({ max: 1, connection: { application_name: "w-session" } });
    const { open, made } = leaderDriver();
    const leader = new PgLeader("postgres://unused", 60_000, 50, { workload: "w", open });
    await leader.tick();
    expect("connection" in made[0]!.options).toBe(false);
    await leader.stop();
  });
});

describe("LISTEN close hook (fake driver)", () => {
  /** A fake `new SQL` for the LISTEN instance: `listen` records the channel and keeps the callback. */
  function listenDriver(opts: { dropOnListen?: (n: number) => boolean } = {}) {
    const made: Array<{ options: PgOptions; closed: number; listening: Map<string, (payload: string) => void> }> = [];
    const open = (_url: string, options: PgOptions): SQL => {
      const rec = { options, closed: 0, listening: new Map<string, (payload: string) => void>() };
      made.push(rec);
      const n = made.length;
      const raw = {
        listen: async (channel: string, cb: (payload: string) => void) => {
          rec.listening.set(channel, cb);
          // The server closes this connection while the shared listener is still listening on its channels.
          if (opts.dropOnListen?.(n)) (rec.options as { onclose: () => void }).onclose();
          return { unlisten: async () => void rec.listening.delete(channel) };
        },
        close: async () => void (rec.closed += 1),
      };
      return raw as never;
    };
    return { open, made };
  }

  test("a close of the driver connection is reported: a new connection listens on every channel, then the components replay", async () => {
    const { open, made } = listenDriver();
    const listener = new SharedListener(bunListenConn("postgres://unused", { open, metrics: new DatabaseMetrics() }), quiet, 10);
    expect(listener.connectionUp).toBe(false);
    const got: string[] = [];
    let replays = 0;
    listener.onReconnect(() => void (replays += 1));
    const unsubscribeA = await listener.listen("chan-a", (p) => got.push(p));
    const unsubscribeB = await listener.listen("chan-b", (p) => got.push(p));
    expect(listener.connectionUp).toBe(true);
    made[0]!.listening.get("chan-a")!("one");
    expect(got).toEqual(["one"]);

    // The driver reports the close (a failover, a pooler restart). Without `onClose()` in this hook nothing below happens.
    (made[0]!.options as { onclose: () => void }).onclose();
    expect(listener.connectionUp).toBe(false);
    await until(() => replays === 1);
    expect(replays).toBe(1);
    expect(listener.connectionUp).toBe(true);
    expect(made).toHaveLength(2);
    expect(made[0]!.closed).toBeGreaterThanOrEqual(1);
    expect([...made[1]!.listening.keys()].sort()).toEqual(["chan-a", "chan-b"]);
    made[1]!.listening.get("chan-b")!("two");
    expect(got).toEqual(["one", "two"]);
    await unsubscribeA();
    expect(listener.connectionUp).toBe(true);
    await unsubscribeB();
    expect(listener.connectionUp).toBe(false);
    await listener.close();
    expect(listener.connectionUp).toBe(false);
  });

  test("the close hook reports once, even when the driver calls it again", async () => {
    const { open, made } = listenDriver();
    let reports = 0;
    const conn = await bunListenConn("postgres://unused", { open })(() => undefined, () => void (reports += 1));
    await conn.listen("c");
    const hook = (made[0]!.options as { onclose: () => void }).onclose;
    hook();
    hook();
    expect(reports).toBe(1);
    expect(made[0]!.closed).toBe(1);
  });

  test("a close that happens before the connection is stored is retried (the listener does not stay on a dead connection)", async () => {
    // Connection 2 is closed by the server while the listener is still listening on its channels (inside `ensure`).
    const { open, made } = listenDriver({ dropOnListen: (n) => n === 2 });
    const listener = new SharedListener(bunListenConn("postgres://unused", { open }), quiet, 10);
    let replays = 0;
    listener.onReconnect(() => void (replays += 1));
    await listener.listen("chan-a", () => undefined);
    // Drop connection 1 so that the listener opens connection 2, which is closed while it opens.
    (made[0]!.options as { onclose: () => void }).onclose();
    await until(() => replays === 1);
    expect(replays).toBe(1);
    expect(made.length).toBeGreaterThanOrEqual(3);
    expect(made[2]!.listening.has("chan-a")).toBe(true);
    await listener.close();
  });

  test("the plain LISTEN options send no application_name; the named ones send <workload>-session", () => {
    const plain = listenSqlOptions("w", false, quiet) as Record<string, unknown>;
    expect("connection" in plain).toBe(false);
    expect(plain.max).toBe(1);
    expect(typeof plain.onclose).toBe("function");
    expect(listenSqlOptions("w", true, quiet)).toMatchObject({ connection: { application_name: "w-session" } });
    const { open, made } = listenDriver();
    void bunListenConn("postgres://unused", { open })(() => undefined, quiet);
    expect("connection" in made[0]!.options).toBe(false);
  });
});

describe("SharedListener: a close while the connection opens (fake connection)", () => {
  test("the retry is scheduled when the close comes before this.conn is set", async () => {
    const opened: Array<{ listening: Set<string>; closed: boolean }> = [];
    const drops: Array<() => void> = [];
    const open: OpenListenConn = async (_onNotify, onClose) => {
      const rec = { listening: new Set<string>(), closed: false };
      opened.push(rec);
      drops.push(onClose);
      const me = opened.length;
      const conn: ListenConn = {
        listen: async (channel) => {
          rec.listening.add(channel);
          // Connection 2 is closed by the server while the listener still listens on its channels.
          if (me === 2) onClose();
        },
        unlisten: async () => undefined,
        close: async () => void (rec.closed = true),
      };
      return conn;
    };
    const listener = new SharedListener(open, quiet, 10);
    let replays = 0;
    listener.onReconnect(() => void (replays += 1));
    await listener.listen("a", () => undefined);
    // Connection 1 drops. The retry opens connection 2, which closes while it opens. Without the fix the listener keeps it.
    drops[0]!();
    await until(() => replays === 1);
    expect(replays).toBe(1);
    expect(opened.length).toBeGreaterThanOrEqual(3);
    expect(opened[1]!.closed).toBe(true);
    expect(opened.at(-1)!.listening.has("a")).toBe(true);
    await listener.close();
  });
});
