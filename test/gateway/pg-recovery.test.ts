import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { DatabaseMetrics } from "../../src/gateway/pg-db-metrics.ts";
import { HEARTBEAT_CHANNEL, NotifyHeartbeat } from "../../src/gateway/pg-heartbeat.ts";
import { PgLeader } from "../../src/gateway/pg-leader.ts";
import { bunListenConn, SharedListener, type ListenConn, type OpenListenConn } from "../../src/gateway/pg-listen.ts";
import { PgRefreshBackend } from "../../src/gateway/pg-refresh-backend.ts";
import { closeDbRoutes, openDbRoutes } from "../../src/gateway/pg-routes.ts";
import { templateText } from "../../src/gateway/pg-statement-class.ts";

/**
 * Recovery rehearsal for the session route. The first half uses fake drivers and always runs; the second half runs the same
 * scenarios on a real database (AIS_GATEWAY_TEST_DATABASE_URL), where the session is really cut with pg_terminate_backend.
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const quiet = (): void => undefined;

/** A fake database that owns session advisory locks. A killed or closed session loses its locks, like the real server. */
class FakeLockDb {
  private readonly owners = new Map<string, number>();
  private nextId = 0;
  readonly sessions = new Map<number, { dead: boolean }>();
  /** A SQL stand-in: `reserve()` opens one fake session. */
  readonly sql = { reserve: async () => this.open() } as never;

  private free(id: number): void {
    for (const [k, v] of this.owners) if (v === id) this.owners.delete(k);
  }

  /** The session ends from the server side (a failover, pg_terminate_backend, a pooler restart). */
  kill(id: number): void {
    this.sessions.get(id)!.dead = true;
    this.free(id);
  }

  private open() {
    const id = (this.nextId += 1);
    const state = { dead: false };
    this.sessions.set(id, state);
    const conn = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (state.dead) return Promise.reject(new Error("terminating connection due to administrator command"));
      const text = templateText(strings);
      if (/pg_try_advisory_lock/.test(text)) {
        const key = String(values[0]);
        const holder = this.owners.get(key);
        const got = holder === undefined || holder === id;
        if (got) this.owners.set(key, id);
        return Promise.resolve([{ got }]);
      }
      return Promise.resolve([{ x: 1 }]);
    }) as unknown as Record<string, unknown>;
    conn.close = async () => {
      state.dead = true;
      this.free(id);
    };
    conn.unsafe = async () => [];
    conn.release = () => undefined;
    return conn;
  }
}

describe("leader election after a forced session disconnect (fake driver)", () => {
  test("exactly one leader at every step, and the next replica takes over after the leader's session is cut", async () => {
    const db = new FakeLockDb();
    const metrics = new DatabaseMetrics();
    const a = new PgLeader("postgres://unused", 60_000, 50, { sql: db.sql, workload: "a", metrics });
    const b = new PgLeader("postgres://unused", 60_000, 50, { sql: db.sql, workload: "b", metrics });
    const leaders = (): number => [a, b].filter((l) => l.isLeader()).length;

    await a.tick();
    await b.tick();
    expect([a.isLeader(), b.isLeader(), leaders()]).toEqual([true, false, 1]);
    expect([metrics.leaderValue("a", "gateway"), metrics.leaderValue("b", "gateway")]).toEqual([1, 0]);

    // The leader's session dies. Its next tick notices (the ping fails) and steps down; the database freed the lock.
    db.kill(1);
    expect(leaders()).toBe(1);
    await a.tick();
    expect(leaders()).toBe(0);
    expect(metrics.leaderValue("a", "gateway")).toBe(0);
    await b.tick();
    expect([a.isLeader(), b.isLeader(), leaders()]).toEqual([false, true, 1]);
    expect(metrics.leaderValue("b", "gateway")).toBe(1);

    // The old leader comes back on a fresh session and stays a follower: still one leader.
    await a.tick();
    expect([a.isLeader(), b.isLeader(), leaders()]).toEqual([false, true, 1]);
    await a.stop();
    await b.stop();
    expect([metrics.leaderValue("a", "gateway"), metrics.leaderValue("b", "gateway")]).toEqual([0, 0]);
  });

  test("a leader that stops hands the lock to the other replica", async () => {
    const db = new FakeLockDb();
    const a = new PgLeader("postgres://unused", 60_000, 50, { sql: db.sql, workload: "a", metrics: new DatabaseMetrics() });
    const b = new PgLeader("postgres://unused", 60_000, 50, { sql: db.sql, workload: "b", metrics: new DatabaseMetrics() });
    await a.tick();
    await b.tick();
    await a.stop();
    await b.tick();
    expect([a.isLeader(), b.isLeader()]).toEqual([false, true]);
    await b.stop();
  });
});

/** A fake LISTEN connection factory (as in pg-listen.test.ts). */
function fakeOpener() {
  const opened: Array<{ listening: Set<string>; closed: boolean; notify: (channel: string, payload: string) => void; drop: () => void }> = [];
  const open: OpenListenConn = async (onNotify, onClose) => {
    const rec = { listening: new Set<string>(), closed: false, notify: onNotify, drop: onClose };
    opened.push(rec);
    const conn: ListenConn = {
      listen: async (channel) => void rec.listening.add(channel),
      unlisten: async (channel) => void rec.listening.delete(channel),
      close: async () => void (rec.closed = true),
    };
    return conn;
  };
  return { open, opened };
}

describe("LISTEN recovery (fake driver)", () => {
  test("a dropped connection is re-listened on every channel, then the components replay what they missed", async () => {
    const { open, opened } = fakeOpener();
    const listener = new SharedListener(open, quiet, 10);
    // The "table": the source of truth. NOTIFY is only a hint; the replay reads the rows after the last one seen.
    const table: Array<{ seq: number; v: string }> = [];
    const applied: string[] = [];
    let lastSeq = 0;
    const replay = (): void => {
      for (const row of table.filter((r) => r.seq > lastSeq)) {
        lastSeq = row.seq;
        applied.push(row.v);
      }
    };
    const insert = (v: string): void => void table.push({ seq: table.length + 1, v });
    let reconnects = 0;
    listener.onReconnect(() => {
      reconnects += 1;
      replay();
    });
    await listener.listen("a", replay);
    await listener.listen("b", replay);

    insert("one");
    opened[0]!.notify("a", "");
    expect(applied).toEqual(["one"]);

    // The session is cut. An event is written while nothing listens: its NOTIFY is lost.
    opened[0]!.drop();
    insert("two");
    for (let i = 0; i < 100 && opened.length < 2; i += 1) await sleep(10);
    expect(opened).toHaveLength(2);
    expect([...opened[1]!.listening].sort()).toEqual(["a", "b"]);
    expect(reconnects).toBe(1);
    expect(applied).toEqual(["one", "two"]);

    // New events arrive on the new connection, and the old one is not used any more.
    insert("three");
    opened[1]!.notify("b", "");
    expect(applied).toEqual(["one", "two", "three"]);
    opened[0]!.notify("a", "stale");
    expect(applied).toHaveLength(3);
    await listener.close();
  });

  test("the notify age grows while the connection is silent and drops when a notice arrives", async () => {
    const { open, opened } = fakeOpener();
    let clock = 1_000_000;
    const listener = new SharedListener(open, quiet, 10, () => clock);
    const metrics = new DatabaseMetrics();
    const sent: string[] = [];
    const hb = new NotifyHeartbeat({ listener, notify: async (c) => void sent.push(c), workload: "w", sender: "me", metrics, intervalMs: 5_000, now: () => clock });
    await hb.start();
    expect(sent).toEqual([HEARTBEAT_CHANNEL]);
    expect(hb.ageSeconds()).toBe(0);
    clock += 12_000;
    expect(hb.ageSeconds()).toBe(12);
    expect(metrics.render().join("\n")).toContain('ais_database_notify_age_seconds{workload="w"} 12');
    // The heartbeat comes back through the connection: the age resets.
    opened[0]!.notify(HEARTBEAT_CHANNEL, "me");
    expect(hb.ageSeconds()).toBe(0);
    clock += 3_000;
    opened[0]!.notify("any_other_channel", "x");
    expect(hb.ageSeconds()).toBe(0);
    await hb.stop();
    expect(metrics.render().join("\n")).not.toContain("ais_database_notify_age_seconds{");
    await listener.close();
  });

  test("the heartbeat sends on its interval, and a failed send is reported once", async () => {
    const { open } = fakeOpener();
    const listener = new SharedListener(open, quiet, 10);
    const warnings: string[] = [];
    let sends = 0;
    const hb = new NotifyHeartbeat({
      listener,
      notify: async () => {
        sends += 1;
        throw new Error("down");
      },
      workload: "w",
      sender: "me",
      metrics: new DatabaseMetrics(),
      intervalMs: 15,
      warn: (m) => warnings.push(m),
    });
    await hb.start();
    await sleep(100);
    await hb.stop();
    expect(sends).toBeGreaterThanOrEqual(3);
    expect(warnings).toHaveLength(1);
    await listener.close();
  });
});

describe("refresh lock busy counter (fake driver)", () => {
  test("a lock held by another holder counts once per acquire, and a free lock counts nothing", async () => {
    const db = new FakeLockDb();
    const metrics = new DatabaseMetrics();
    const backend = new PgRefreshBackend("postgres://unused", 200, db.sql, 6, { workload: "w", metrics });
    const account = { provider: "claude", identity: "busy-acct" };
    const first = await backend.acquire(account, 500);
    expect(first.contended).toBe(false);
    expect(metrics.render().join("\n")).not.toContain('ais_database_refresh_lock_busy_total{');
    // A second holder polls a lock that the first one keeps: it counts once, however long it polls.
    await expect(backend.acquire(account, 350)).rejects.toThrow();
    expect(metrics.render().join("\n")).toContain('ais_database_refresh_lock_busy_total{workload="w"} 1');
  });

  test("a wait behind a holder in this process and then a lock held by another replica counts once for that acquire", async () => {
    const db = new FakeLockDb();
    const other = new PgRefreshBackend("postgres://unused", 200, db.sql, 6, { workload: "other", metrics: new DatabaseMetrics() });
    const metrics = new DatabaseMetrics();
    const backend = new PgRefreshBackend("postgres://unused", 200, db.sql, 6, { workload: "w", metrics });
    const account = { provider: "claude", identity: "busy-acct-2" };
    await other.acquire(account, 500); // another replica holds the lock for the whole test
    const first = backend.acquire(account, 300).catch(() => "timeout"); // polls the foreign lock: counts once
    const second = backend.acquire(account, 1200).catch(() => "timeout"); // queues behind the first (counts once), then polls the foreign lock
    expect(await Promise.all([first, second])).toEqual(["timeout", "timeout"]);
    // One count per acquire: two acquires, two counts (before the fix the second acquire counted twice).
    expect(metrics.render().join("\n")).toContain('ais_database_refresh_lock_busy_total{workload="w"} 2');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The same scenarios on a real database.

const url = process.env.AIS_GATEWAY_TEST_DATABASE_URL;
const optOut = process.env.AIS_GATEWAY_TEST_NO_DATABASE === "1";

if (!url && process.env.CI && !optOut) {
  test("database recovery tests need AIS_GATEWAY_TEST_DATABASE_URL in CI", () => {
    throw new Error("AIS_GATEWAY_TEST_DATABASE_URL is unset in CI; provide a Postgres service or set AIS_GATEWAY_TEST_NO_DATABASE=1");
  });
} else if (!url) {
  test.skip("database recovery tests need AIS_GATEWAY_TEST_DATABASE_URL", () => {});
} else {
  const dbName = new URL(url).pathname.replace(/^\//, "");
  if (!dbName.includes("test")) throw new Error(`refusing to use database "${dbName}": its name must contain "test"`);
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await Promise.race([c().catch(() => undefined), sleep(3000)]);
  });
  const admin = (): SQL => {
    const sql = new SQL(url, { max: 2 });
    cleanups.push(() => sql.close());
    return sql;
  };
  /** Ends every backend that runs under `application_name` (a forced session disconnect). Returns how many it ended. */
  const terminate = async (sql: SQL, appName: string): Promise<number> => {
    const rows = await sql`SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity WHERE application_name = ${appName} AND pid <> pg_backend_pid()`;
    return rows.length;
  };

  describe("recovery on a real database", () => {
    test("two leaders on one database: one at a time, and the other takes over after the leader's backend is terminated", async () => {
      const a = new PgLeader(url, 60_000, 2_000, { workload: "rehearsal-a", metrics: new DatabaseMetrics(), named: true, instrumented: true });
      const b = new PgLeader(url, 60_000, 2_000, { workload: "rehearsal-b", metrics: new DatabaseMetrics(), named: true, instrumented: true });
      cleanups.push(() => a.stop(), () => b.stop());
      const sql = admin();
      await a.tick();
      await b.tick();
      expect([a.isLeader(), b.isLeader()]).toEqual([true, false]);
      expect(await terminate(sql, "rehearsal-a-session")).toBeGreaterThan(0);
      // The old leader is NOT ticked: its close hook steps it down at once, before the next try.
      for (let i = 0; i < 40 && a.isLeader(); i += 1) await sleep(25);
      expect(a.isLeader()).toBe(false);
      await b.tick();
      expect([a.isLeader(), b.isLeader()]).toEqual([false, true]);
      await a.tick();
      expect([a.isLeader(), b.isLeader()]).toEqual([false, true]);
    });

    test("a cut LISTEN session is listened on again and the missed event is replayed", async () => {
      const sql = admin();
      await sql.unsafe("CREATE TABLE IF NOT EXISTS pgr_rehearsal (seq bigserial PRIMARY KEY, v text NOT NULL)");
      await sql.unsafe("TRUNCATE pgr_rehearsal");
      const listener = new SharedListener(bunListenConn(url, { workload: "rehearsal-l", metrics: new DatabaseMetrics(), named: true, instrumented: true }), quiet, 100);
      cleanups.push(() => listener.close(), () => sql.unsafe("DROP TABLE IF EXISTS pgr_rehearsal"));
      const applied: string[] = [];
      let lastSeq = 0;
      const replay = async (): Promise<void> => {
        const rows = await sql`SELECT seq, v FROM pgr_rehearsal WHERE seq > ${lastSeq} ORDER BY seq`;
        for (const r of rows as Array<{ seq: string | number; v: string }>) {
          lastSeq = Number(r.seq);
          applied.push(r.v);
        }
      };
      let reconnects = 0;
      listener.onReconnect(() => {
        reconnects += 1;
        void replay();
      });
      await listener.listen("pgr_rehearsal", () => void replay());
      const send = async (v: string): Promise<void> => {
        await sql`INSERT INTO pgr_rehearsal (v) VALUES (${v})`;
        await sql`SELECT pg_notify('pgr_rehearsal', ${v})`;
      };
      await send("one");
      for (let i = 0; i < 50 && applied.length < 1; i += 1) await sleep(50);
      expect(applied).toEqual(["one"]);

      // Cut the session, then write an event while nothing listens.
      expect(await terminate(sql, "rehearsal-l-session")).toBeGreaterThan(0);
      await send("two");
      for (let i = 0; i < 100 && applied.length < 2; i += 1) await sleep(50);
      expect(applied).toEqual(["one", "two"]);
      expect(reconnects).toBe(1);

      // The new session works for later events, and only one LISTEN session of this listener exists.
      await send("three");
      for (let i = 0; i < 50 && applied.length < 3; i += 1) await sleep(50);
      expect(applied).toEqual(["one", "two", "three"]);
      const live = await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'rehearsal-l-session'`;
      expect(live[0]!.n).toBe(1);
    });

    test("the heartbeat reaches the listener through the database, and the age stays under one interval", async () => {
      const metrics = new DatabaseMetrics();
      const routes = openDbRoutes({ txUrl: url, sessionUrl: url, workload: "rehearsal-h", metrics });
      const listener = new SharedListener(bunListenConn(routes.sessionUrl, { workload: "rehearsal-h", metrics, named: true, instrumented: true }), quiet, 100);
      const hb = new NotifyHeartbeat({ listener, notify: (channel, payload) => routes.tx`SELECT pg_notify(${channel}, ${payload})`, workload: "rehearsal-h", sender: "t", metrics, intervalMs: 100 });
      cleanups.push(() => closeDbRoutes(routes), () => listener.close(), () => hb.stop());
      await hb.start();
      await sleep(600);
      expect(hb.ageSeconds()).toBeLessThan(0.5);
      expect(listener.lastNotifyAt).toBeGreaterThan(0);
      expect(metrics.render().join("\n")).not.toContain("ais_database_session_statement_on_tx_total{");
    });

    test("a pinned session connection outlives a short backend lifetime, while an idle pool connection is replaced", async () => {
      const routes = openDbRoutes({ txUrl: url, sessionUrl: url, workload: "rehearsal-p", metrics: new DatabaseMetrics(), poolExtra: { session: { maxLifetimeS: 1 } } });
      cleanups.push(() => closeDbRoutes(routes));
      const pinned = await routes.session.reserve();
      const [{ pid }] = await pinned`SELECT pg_backend_pid() AS pid`;
      await pinned`SELECT pg_try_advisory_lock(hashtextextended('pgr-lifetime', 0))`;
      const [{ p1 }] = await routes.session`SELECT pg_backend_pid() AS p1`;
      await sleep(3_200);
      const [{ pid: after }] = await pinned`SELECT pg_backend_pid() AS pid`;
      expect(after).toBe(pid);
      const held = await admin()`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = ${pid}`;
      expect(held[0]!.n).toBe(1);
      const [{ p2 }] = await routes.session`SELECT pg_backend_pid() AS p2`;
      expect(p2).not.toBe(p1);
      pinned.release();
    });

    test("a refresh lock held on the session route survives the lifetime too, and a second holder stays out", async () => {
      const metrics = new DatabaseMetrics();
      const routes = openDbRoutes({ txUrl: url, sessionUrl: url, workload: "rehearsal-r", metrics, poolExtra: { session: { maxLifetimeS: 1 } } });
      cleanups.push(() => closeDbRoutes(routes));
      const holder = new PgRefreshBackend(routes.sessionUrl, undefined, routes.session, undefined, { txSql: routes.tx, workload: "rehearsal-r", metrics });
      const other = new PgRefreshBackend(url);
      cleanups.push(() => other.close());
      const account = { provider: "claude", identity: "pgr-lifetime" };
      const lock = await holder.acquire(account, 2_000);
      await sleep(2_500);
      await expect(other.acquire(account, 300)).rejects.toThrow();
      await lock.release();
      const again = await other.acquire(account, 2_000);
      await again.release();
      const text = metrics.render().join("\n");
      expect(text).toContain('route="session",class="advisory_lock"');
      expect(text).not.toContain("ais_database_session_statement_on_tx_total{");
    });
  });
}
