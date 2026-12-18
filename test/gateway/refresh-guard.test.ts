import { describe, expect, test } from "bun:test";
import type { OAuthGrant } from "../../src/identities/oauth-reconcile.ts";
import { grantFingerprint } from "../../src/identities/oauth-reconcile.ts";
import { OAuthRefreshError, type IdentityGrantRefresh } from "../../src/identities/oauth-refresh.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { guardRefresh, MemoryRefreshBackend, RefreshGuardRetryable, RefreshRefused, type RefreshGuardBackend } from "../../src/gateway/refresh-guard.ts";

const ID = { name: "acct1", label: "acct1", configDir: "/x" } as never;
const ACCOUNT = { provider: "claude", identity: "acct1" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake provider and store: every POST rotates the refresh token, and a reused token is counted. A non-forced call is a no-op pass. */
function world(opts: { postMs?: number; failWrite?: boolean; crashAfterPost?: boolean } = {}) {
  let seq = 1;
  let grant: OAuthGrant = { access_token: "SYNTHETIC_FIXTURE-access-1", refresh_token: "SYNTHETIC_FIXTURE-refresh-1", expires_at: 1000 };
  const spent = new Set<string>();
  const w = {
    posts: 0,
    reusedTokenPosts: 0,
    get grant() {
      return grant;
    },
    set grant(g: OAuthGrant) {
      grant = g;
    },
    read: async () => ({ ...grant }),
    refresh: (async (
      tool: string,
      id: { name: string },
      o?: { force?: boolean; expectedAccessToken?: string; beforePost?: (i: { fingerprint: string }) => Promise<void> },
    ): Promise<IdentityGrantRefresh> => {
      const base = { tool, identity: id.name, written: [], writeFailures: [], detail: "" } as never as IdentityGrantRefresh;
      if (!o?.force) return { ...base, outcome: "skipped-fresh", detail: "not due" };
      if (o.expectedAccessToken !== undefined && o.expectedAccessToken !== grant.access_token) return { ...base, outcome: "skipped-fresh" };
      await o.beforePost?.({ fingerprint: grantFingerprint(grant) });
      const used = grant.refresh_token as string;
      w.posts += 1;
      if (spent.has(used)) w.reusedTokenPosts += 1;
      spent.add(used);
      await sleep(opts.postMs ?? 5);
      if (opts.crashAfterPost) throw new Error("process died");
      seq += 1;
      const next: OAuthGrant = { access_token: `SYNTHETIC_FIXTURE-access-${seq}`, refresh_token: `SYNTHETIC_FIXTURE-refresh-${seq}`, expires_at: 1000 + seq };
      const before = grantFingerprint(grant);
      if (opts.failWrite) return { ...base, outcome: "failed", beforeFingerprint: before, afterFingerprint: grantFingerprint(next) };
      grant = next;
      return { ...base, outcome: "refreshed", beforeFingerprint: before, afterFingerprint: grantFingerprint(next) };
    }) as never,
  };
  return w;
}

const metricsOf = () => new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });

/** Leaves a claim unresolved, as a pod that died mid-refresh would. */
async function seedOpenClaim(backend: MemoryRefreshBackend, fp: string): Promise<void> {
  const lock = await backend.acquire(ACCOUNT, 1000);
  await lock.claim(fp, "dead-pod:1");
  await lock.release();
}

describe("refresh guard", () => {
  test("concurrent refreshes of one account make exactly one token request", async () => {
    const w = world({ postMs: 30 });
    const backend = new MemoryRefreshBackend();
    const metrics = metricsOf();
    const guards = [1, 2, 3].map(() => guardRefresh(w.refresh, { backend, metrics, readGrant: w.read }));
    const stale = w.grant.access_token;
    const results = await Promise.all(guards.map((g) => g("claude", ID, { force: true, expectedAccessToken: stale })));
    expect(w.posts).toBe(1);
    expect(w.reusedTokenPosts).toBe(0);
    expect(results.filter((r) => r.outcome === "refreshed")).toHaveLength(1);
    const text = metrics.render();
    expect(text).toContain('ais_gateway_refresh_attempts_total{provider="claude",identity="acct1"} 3');
    expect(text).toContain('ais_gateway_refresh_successes_total{provider="claude",identity="acct1"} 3');
    expect(text).toContain('ais_gateway_refresh_lock_waits_total{provider="claude",identity="acct1"} 2');
    expect(text).toContain("ais_gateway_refresh_lock_wait_seconds_total");
    expect(text).not.toContain("ais_gateway_refresh_failures_total{");
  });

  test("a stale reader adopts the newer grant without a token request or a journal row", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const held = await backend.acquire(ACCOUNT, 1000);
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read });
    const pending = guard("claude", ID, { force: true });
    await sleep(20);
    w.grant = { access_token: "SYNTHETIC_FIXTURE-access-9", refresh_token: "SYNTHETIC_FIXTURE-refresh-9", expires_at: 5000 };
    await held.release();
    const res = await pending;
    expect(w.posts).toBe(0);
    expect(res.outcome).toBe("skipped-fresh");
    expect(res.detail).toContain("adopted");
    expect(backend.entries).toHaveLength(0);
  });

  test("a caller whose access token was already rotated adopts without a request", async () => {
    const w = world();
    const guard = guardRefresh(w.refresh, { backend: new MemoryRefreshBackend(), metrics: metricsOf(), readGrant: w.read });
    const res = await guard("claude", ID, { force: true, expectedAccessToken: "SYNTHETIC_FIXTURE-access-old" });
    expect(w.posts).toBe(0);
    expect(res.detail).toContain("adopted");
  });

  test("the journal holds fingerprints only, never a token", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read });
    const first = w.grant;
    await guard("claude", ID, { force: true });
    expect(backend.entries[0]).toMatchObject({ outcome: "refreshed", oldFp: grantFingerprint(first), newFp: grantFingerprint(w.grant) });
    expect(JSON.stringify(backend.entries)).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("A: a pass that sends nothing journals nothing, so a failed journal write cannot strand the account", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {} });
    const ka = await guard("claude", ID, {});
    expect(ka.outcome).toBe("skipped-fresh");
    expect(backend.entries).toHaveLength(0);
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("refreshed");
    expect(w.posts).toBe(1);
  });

  test("crash mid-refresh: the open claim is closed as interrupted, the token is NOT sent again and the login is flagged at-risk", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    await seedOpenClaim(backend, grantFingerprint(w.grant));
    const risks: string[] = [];
    const lines: string[] = [];
    const metrics = metricsOf();
    const guard = guardRefresh(w.refresh, { backend, metrics, readGrant: w.read, inFlightMs: 0, onAtRisk: (_a, i) => void risks.push(`${i.reason}:${i.fresh}`), forensics: (l) => void lines.push(l), log: (l) => void lines.push(l), replica: "pod-b", podStartedAt: "2026-12-06T00:00:00.000Z" });
    const err = await guard("claude", ID, { force: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RefreshRefused);
    expect((err as RefreshRefused).kind).toBe("at-risk");
    expect(w.posts).toBe(0);
    expect(backend.entries.map((e) => `${e.outcome}:${e.code}`)).toEqual(["interrupted:unresolved"]);
    expect(risks).toEqual(["unresolved-claim:true"]);
    // The next attempt, on any replica, is refused again without a new forensics line.
    const again = await guard("claude", ID, { force: true }).catch((e) => e);
    expect((again as RefreshRefused).kind).toBe("at-risk");
    expect(risks.at(-1)).toBe("interrupted:false");
    expect(w.posts).toBe(0);
    const forensics = lines.map((l) => JSON.parse(l)).filter((l) => l.event === "refresh_forensics");
    expect(forensics).toHaveLength(1);
    expect(forensics[0]).toMatchObject({ state: "at-risk", reason: "unresolved-claim", thisReplica: "pod-b" });
    const text = metrics.render();
    expect(text).toContain('ais_gateway_refresh_retry_refused_total{provider="claude",reason="ambiguous"} 2');
    expect(text).toContain('ais_gateway_refresh_attempt_outcome_total{provider="claude",outcome="refused-ambiguous"} 2');
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("a new login (a different refresh token) clears the ambiguity: the new token is sent", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    await seedOpenClaim(backend, grantFingerprint(w.grant));
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, inFlightMs: 0 });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshRefused);
    w.grant = { access_token: "SYNTHETIC_FIXTURE-access-30", refresh_token: "SYNTHETIC_FIXTURE-refresh-30", expires_at: 1030 };
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("refreshed");
    expect(w.posts).toBe(1);
    expect(w.reusedTokenPosts).toBe(0);
  });

  test("a young unresolved claim of another holder is a refresh in flight: nothing is sent and the claim is left alone", async () => {
    // Replica A lost its lock to a database failover while its token request was out. Replica B takes the lock and must wait.
    const w = world();
    const backend = new MemoryRefreshBackend();
    await seedOpenClaim(backend, grantFingerprint(w.grant)); // written just now by "dead-pod:1"
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, holder: "pod-b:1" });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshGuardRetryable);
    expect(w.posts).toBe(0);
    expect(backend.entries.map((e) => e.outcome)).toEqual([undefined]);
    // Once the claim is older than the in-flight bound it is ambiguous: refused, never sent again.
    backend.entries[0]!.ts = new Date(Date.now() - 5 * 60_000).toISOString();
    const err = await guard("claude", ID, { force: true }).catch((e) => e);
    expect((err as RefreshRefused).kind).toBe("at-risk");
    expect(backend.entries.map((e) => e.outcome)).toEqual(["interrupted"]);
    expect(w.posts).toBe(0);
  });

  test("a token request that timed out after it was sent is interrupted and the token is never sent again", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    let posts = 0;
    const refresh = (async (_t: string, _i: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: grantFingerprint(w.grant) });
      posts += 1;
      throw new OAuthRefreshError("token endpoint unreachable: The operation timed out.", false, undefined, undefined, true);
    }) as never;
    const risks: string[] = [];
    const guard = guardRefresh(refresh, { backend, metrics: metricsOf(), readGrant: w.read, holder: "pod-a:1", onAtRisk: (_a, i) => void risks.push(`${i.reason}:${i.fresh}`), forensics: () => {}, log: () => {} });
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/timed out/);
    expect(risks).toEqual(["timeout:true"]);
    expect(backend.entries.map((e) => `${e.outcome}:${e.code}`)).toEqual(["interrupted:timeout"]);
    // The second attempt, on any replica, sends nothing.
    const other = guardRefresh(refresh, { backend, metrics: metricsOf(), readGrant: w.read, holder: "pod-b:1", log: () => {} });
    const err = await other("claude", ID, { force: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RefreshRefused);
    expect((err as RefreshRefused).kind).toBe("at-risk");
    expect(posts).toBe(1);
  });

  test("a plain transport failure stays failed and is retried without limit", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    let posts = 0;
    const refresh = (async (_t: string, _i: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: grantFingerprint(w.grant) });
      posts += 1;
      throw new OAuthRefreshError("token endpoint unreachable: connect refused", false);
    }) as never;
    const guard = guardRefresh(refresh, { backend, metrics: metricsOf(), readGrant: w.read });
    for (let i = 0; i < 4; i += 1) await expect(guard("claude", ID, { force: true })).rejects.toThrow(/unreachable/);
    expect(posts).toBe(4);
    expect(backend.entries.map((e) => e.outcome)).toEqual(["failed", "failed", "failed", "failed"]);
  });

  test("A2 (network blips): two blips between claim and resolve do not strand a token the provider never received", async () => {
    const state = { down: false };
    const w = world();
    const inner = new MemoryRefreshBackend();
    let blips = 2;
    const refresh = (async (tool: string, id: { name: string }, o?: { force?: boolean; beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: grantFingerprint(w.grant) });
      if (blips-- > 0) {
        state.down = true;
        throw new Error("ECONNREFUSED (request never left the pod)");
      }
      return (w.refresh as unknown as (...a: unknown[]) => Promise<unknown>)(tool, id, { ...o, beforePost: undefined });
    }) as never;
    const backend: RefreshGuardBackend = {
      acquire: async (a, t) => {
        const h = await inner.acquire(a, t);
        // The lock's own connection is broken while the blip lasts; fresh-connection retries still work.
        return { ...h, resolve: async (...x) => { if (state.down) throw new Error("conn reset"); return h.resolve(...x); } };
      },
    };
    const guard = guardRefresh(refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {}, callTimeoutMs: 50 });
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/ECONNREFUSED/);
    state.down = false;
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/ECONNREFUSED/);
    state.down = false;
    const third = await guard("claude", ID, { force: true });
    expect(third.outcome).toBe("refreshed");
    expect(w.posts).toBe(1);
  });

  test("crash recovery: when the newer grant reached the stores the stale claim is recovered and the newest token is used", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    await seedOpenClaim(backend, grantFingerprint(w.grant));
    w.grant = { access_token: "SYNTHETIC_FIXTURE-access-7", refresh_token: "SYNTHETIC_FIXTURE-refresh-7", expires_at: 1007 };
    const recoveredFp = grantFingerprint(w.grant);
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, inFlightMs: 0 });
    const res = await guard("claude", ID, { force: true });
    expect(backend.entries[0]).toMatchObject({ outcome: "recovered", newFp: recoveredFp });
    expect(w.reusedTokenPosts).toBe(0);
    expect(res.outcome).toBe("refreshed");
  });

  test("a rotated-out refresh token in the stores is never reused", async () => {
    const w = world();
    const guard = guardRefresh(w.refresh, { backend: new MemoryRefreshBackend(), metrics: metricsOf(), readGrant: w.read });
    const old = w.grant;
    await guard("claude", ID, { force: true });
    w.grant = old;
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/rotated out/);
    expect(w.posts).toBe(1);
    expect(w.reusedTokenPosts).toBe(0);
  });

  test("a refresh whose write-through failed is journalled lost, and that token is then refused as rotated out", async () => {
    const w = world({ failWrite: true });
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read });
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("failed");
    expect(backend.entries[0]?.outcome).toBe("lost");
    // The provider spent the token and issued a new one that no store kept: sending the old one again would revoke the family.
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/rotated out/);
    // Another replica reads the journal and refuses too.
    await expect(guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read })("claude", ID, { force: true })).rejects.toThrow(/rotated out/);
    expect(w.posts).toBe(1);
    expect(w.reusedTokenPosts).toBe(0);
  });

  test("C: an acquire that completes after the outer bound releases its late handle instead of leaking the account lock", async () => {
    const w = world();
    const inner = new MemoryRefreshBackend();
    let slow = true;
    const backend: RefreshGuardBackend = {
      acquire: async (a, t) => {
        const h = await inner.acquire(a, t);
        if (slow) {
          slow = false;
          await sleep(120);
        }
        return h;
      },
    };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {}, lockTimeoutMs: 50, callTimeoutMs: 20 });
    // The outer bound fires: with a database backend nothing is refreshed.
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshGuardRetryable);
    expect(w.posts).toBe(0);
    await sleep(100); // the late handle arrives and is released
    const second = await guard("claude", ID, { force: true });
    expect(second.outcome).toBe("refreshed");
    expect(inner.entries.some((e) => e.outcome === "refreshed")).toBe(true);
  });

  test("the degraded alert says why: error name, code and a masked, short message", async () => {
    const w = world();
    const reasons: string[] = [];
    const err = Object.assign(new Error("unsupported startup parameter: statement_timeout (postgres://user:pw@host/db)"), { name: "ConnectionError", code: "ERR_CONNECT" });
    const backend: RefreshGuardBackend = { acquire: async () => { throw err; } };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, fileLockFallback: true, onDegraded: (_a, why) => void reasons.push(why) });
    await guard("claude", ID, { force: true });
    expect(reasons[0]).toBe("ConnectionError ERR_CONNECT - unsupported startup parameter: statement_timeout (<url>");
    expect(reasons[0]).not.toContain("pw");
  });

  test("alert reasons: a PostgresError gives name, code, SQLSTATE and the server message; other errors are masked", async () => {
    const reasonFor = async (err: Error): Promise<string> => {
      const w = world();
      const out: string[] = [];
      const backend: RefreshGuardBackend = { acquire: async () => { throw err; } };
      await guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, fileLockFallback: true, onDegraded: (_a, why) => void out.push(why) })("claude", ID, { force: true });
      return out[0] as string;
    };
    const pg = Object.assign(new Error('unsupported startup parameter: statement_timeout'), { name: "PostgresError", code: "ERR_POSTGRES_SERVER_ERROR", errno: "08P01" });
    expect(await reasonFor(pg)).toBe("PostgresError ERR_POSTGRES_SERVER_ERROR 08P01 - unsupported startup parameter: statement_timeout");
    const HOSTPART = ["db", "internal"].join("."); // built at run time: no host literal in the repository
    const other = new Error(`connect failed {"password":"hunter2","host":"db"} for dsn user:s3cret@${HOSTPART}:5432 key \'abc123\' and "quoted-secret" token=zzz`);
    const text = await reasonFor(other);
    for (const leak of ["hunter2", "s3cret", "abc123", "quoted-secret", "zzz", "db.internal"]) expect(text).not.toContain(leak);
    expect(text.startsWith("Error - connect failed")).toBe(true);
  });

  test("a journal read error still refuses a token this process saw rotated out", async () => {
    const w = world();
    const inner = new MemoryRefreshBackend();
    let breakJournal = false;
    const backend: RefreshGuardBackend = {
      acquire: async (a, t) => {
        const h = await inner.acquire(a, t);
        return { ...h, findByOldFp: async (fp) => { if (breakJournal) throw new Error("conn reset"); return h.findByOldFp(fp); } };
      },
    };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {} });
    const old = w.grant;
    await guard("claude", ID, { force: true });
    w.grant = old;
    breakJournal = true;
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/rotated out/);
    expect(w.posts).toBe(1);
  });

  test("degraded mode still refuses a token this process saw rotated out", async () => {
    const w = world();
    let down = false;
    const inner = new MemoryRefreshBackend();
    const backend: RefreshGuardBackend = {
      acquire: async (a, t) => {
        if (down) throw new Error("connect refused");
        return inner.acquire(a, t);
      },
    };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, fileLockFallback: true });
    const old = w.grant;
    await guard("claude", ID, { force: true });
    w.grant = old;
    down = true;
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/rotated out/);
    expect(w.posts).toBe(1);
  });

  test("a failed token request is journalled failed, leaves the token usable and counts a failure", async () => {
    const w = world();
    const metrics = metricsOf();
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh((async (_t: string, _i: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: grantFingerprint(w.grant) });
      throw new OAuthRefreshError("token refresh rejected (HTTP 500)", false);
    }) as never, { backend, metrics, readGrant: w.read });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(OAuthRefreshError);
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(OAuthRefreshError);
    expect(backend.entries.map((e) => e.outcome)).toEqual(["failed", "failed"]);
    expect(metrics.render()).toContain('ais_gateway_refresh_failures_total{provider="claude",identity="acct1"} 2');
  });

  test("B: a grant read error under the lock fails retryably and never sends an unjournalled request", async () => {
    const w = world();
    let n = 0;
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, {
      backend,
      metrics: metricsOf(),
      readGrant: async () => {
        n += 1;
        if (n === 2) throw new Error("EBUSY");
        return w.read();
      },
      warn: () => {},
    });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshGuardRetryable);
    expect(w.posts).toBe(0);
    await guard("claude", ID, { force: true });
    expect(w.posts).toBe(1);
    expect(backend.entries.map((e) => e.outcome)).toEqual(["refreshed"]);
  });

  test("an unavailable database falls back to the file-lock refresh, with an alert and a metric", async () => {
    const w = world();
    const broken: RefreshGuardBackend = {
      acquire: async () => {
        throw new Error("connect refused");
      },
    };
    const metrics = metricsOf();
    const raised: string[] = [];
    const guard = guardRefresh(w.refresh, { backend: broken, metrics, readGrant: w.read, fileLockFallback: true, onDegraded: (a, why) => void raised.push(`${a.provider}/${a.identity}:${why}`) });
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("refreshed");
    expect(w.posts).toBe(1);
    expect(raised).toEqual(["claude/acct1:Error - connect refused"]);
    expect(metrics.render()).toContain('ais_gateway_refresh_guard_degraded_total{provider="claude",identity="acct1"} 1');
  });

  test("a journal that fails or hangs is bounded and the refresh still goes ahead, degraded", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const orig = backend.acquire.bind(backend);
    backend.acquire = async (...a) => ({ ...(await orig(...a)), claim: () => new Promise<number>(() => {}) });
    const raised: string[] = [];
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, callTimeoutMs: 40, fileLockFallback: true, onDegraded: (_a, why) => void raised.push(why) });
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("refreshed");
    expect(w.posts).toBe(1);
    expect(raised).toHaveLength(1);
  });

  test("a resolve write that fails once is retried", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const orig = backend.acquire.bind(backend);
    let failures = 1;
    backend.acquire = async (...a) => {
      const h = await orig(...a);
      return {
        ...h,
        resolve: async (...r) => {
          if (failures-- > 0) throw new Error("connection reset");
          return h.resolve(...r);
        },
      };
    };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {} });
    await guard("claude", ID, { force: true });
    expect(backend.entries.map((e) => e.outcome)).toEqual(["refreshed"]);
  });

  test("resolve retries go through a fresh connection when the lock's own one is broken", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const orig = backend.acquire.bind(backend);
    backend.acquire = async (...a) => {
      const h = await orig(...a);
      return { ...h, resolve: async () => { throw new Error("conn reset"); }, resolveFresh: (...r) => h.resolve(...r) };
    };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, warn: () => {} });
    await guard("claude", ID, { force: true });
    expect(backend.entries.map((e) => e.outcome)).toEqual(["refreshed"]);
  });

  test("lock wait beyond the timeout is a timed-out lock error", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    await backend.acquire(ACCOUNT, 100);
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, lockTimeoutMs: 30 });
    await expect(guard("claude", ID, { force: true })).rejects.toMatchObject({ timedOut: true });
    expect(w.posts).toBe(0);
  });

  test("different accounts do not block each other", async () => {
    const w = world({ postMs: 40 });
    const guard = guardRefresh(w.refresh, { backend: new MemoryRefreshBackend(), metrics: metricsOf(), readGrant: w.read });
    const t0 = Date.now();
    await Promise.all([guard("claude", ID, { force: true }), guard("codex", { name: "other", label: "o", configDir: "/y" } as never, { force: true })]);
    expect(Date.now() - t0).toBeLessThan(75);
  });

  test("retention drops old resolved rows but keeps open claims and rotated-out evidence", async () => {
    const backend = new MemoryRefreshBackend();
    const old = new Date(Date.now() - 90 * 86_400_000).toISOString();
    for (let i = 0; i < 80; i += 1) backend.entries.push({ id: i + 1, ts: old, ...ACCOUNT, holder: "h", oldFp: `f${i}`, outcome: "failed" });
    backend.entries.push({ id: 100, ts: old, ...ACCOUNT, holder: "h", oldFp: "lostfp", outcome: "lost" });
    backend.entries.push({ id: 101, ts: old, ...ACCOUNT, holder: "h", oldFp: "openfp" });
    const removed = await backend.prune(30 * 86_400_000);
    expect(removed).toBe(80 - 48);
    expect(backend.entries.some((e) => e.oldFp === "lostfp")).toBe(true);
    backend.entries.push({ id: 102, ts: new Date(Date.now() - 400 * 86_400_000).toISOString(), ...ACCOUNT, holder: "h", oldFp: "ancient", newFp: "z", outcome: "refreshed" });
    backend.entries.push({ id: 103, ts: new Date(Date.now() - 90 * 86_400_000).toISOString(), ...ACCOUNT, holder: "h", oldFp: "evidence", newFp: "y", outcome: "refreshed" });
    for (let i = 0; i < 60; i += 1) backend.entries.push({ id: 200 + i, ts: new Date().toISOString(), ...ACCOUNT, holder: "h", oldFp: `n${i}`, outcome: "failed" });
    await backend.prune(30 * 86_400_000);
    expect(backend.entries.some((e) => e.oldFp === "evidence")).toBe(true); // rotated-out evidence outlives ordinary rows
    expect(backend.entries.some((e) => e.oldFp === "ancient")).toBe(false);
    expect(backend.entries.some((e) => e.oldFp === "openfp")).toBe(true);
  });

  test("with a shared credential store, a lock backend failure refuses the refresh instead of running without the lock", async () => {
    const w = world();
    const backend: RefreshGuardBackend = { acquire: async () => Promise.reject(new Error("connection refused")) };
    const degraded: string[] = [];
    const metrics = metricsOf();
    const sync = { run: <T,>(_a: unknown, fn: () => Promise<T>) => fn(), pull: async () => {}, push: async () => {} };
    const guard = guardRefresh(w.refresh, { backend, metrics, readGrant: w.read, sync, onDegraded: (_a, why) => void degraded.push(why) });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshGuardRetryable);
    expect(w.posts).toBe(0);
    expect(degraded).toHaveLength(1);
    expect(metrics.render()).toContain('ais_gateway_refresh_failures_total{provider="claude",identity="acct1"} 1');
    // A gateway with no database (fileLockFallback) still refreshes on the file lock.
    const plain = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, fileLockFallback: true });
    expect((await plain("claude", ID, { force: true })).outcome).toBe("refreshed");
  });

  test("a store write that keeps failing after a refresh calls onStoreWriteFailed", async () => {
    const w = world();
    const failed: string[] = [];
    const sync = {
      run: <T,>(_a: unknown, fn: () => Promise<T>) => fn(),
      pull: async () => {},
      push: async () => {
        throw new Error("down");
      },
    };
    const guard = guardRefresh(w.refresh, { backend: new MemoryRefreshBackend(), metrics: metricsOf(), readGrant: w.read, sync, warn: () => {}, onStoreWriteFailed: (a) => void failed.push(`${a.provider}/${a.identity}`) });
    expect((await guard("claude", ID, { force: true })).outcome).toBe("refreshed");
    expect(failed).toEqual(["claude/acct1"]);
  });

  test("re-pulls and adopts when OpenAI returns refresh_token_reused or refresh_token_invalidated and a newer token is in store", async () => {
    for (const code of ["refresh_token_reused", "refresh_token_invalidated"] as const) {
      let grant: OAuthGrant = { access_token: "SYNTHETIC_FIXTURE-at-1", refresh_token: "SYNTHETIC_FIXTURE-rt-1", expires_at: 1000 };
      const oldFp = grantFingerprint(grant);
      const backend = new MemoryRefreshBackend();
      const deadCalls: string[] = [];
      let pulls = 0;
      const sync = {
        run: <T,>(_a: unknown, fn: () => Promise<T>) => fn(),
        pull: async () => {
          pulls += 1;
          // On the post-error re-pull (2nd pull), the store now holds a rotated token written by another replica.
          if (pulls >= 2) grant = { access_token: "SYNTHETIC_FIXTURE-at-2", refresh_token: "SYNTHETIC_FIXTURE-rt-2", expires_at: 2000 };
        },
        push: async () => {},
      };
      const inner = (async (_tool: string, _id: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
        await o?.beforePost?.({ fingerprint: oldFp });
        throw new OAuthRefreshError(`HTTP 401 ${code}`, true, oldFp, code);
      }) as never;
      const guard = guardRefresh(inner, {
        backend,
        metrics: metricsOf(),
        readGrant: async () => ({ ...grant }),
        sync,
        onDead: (_a, info) => void deadCalls.push(info.code),
        warn: () => {},
      });
      const res = await guard("codex", ID, { force: true });
      expect(res.outcome).toBe("skipped-fresh");
      expect(res.detail).toContain("adopted");
      expect(pulls).toBe(2);
      expect(deadCalls).toEqual([]);
      expect(backend.entries[0]?.outcome).toBe("recovered");
      expect(backend.entries[0]?.newFp).toBe(grantFingerprint(grant));
      const attempts = await backend.recentAttempts({ provider: "codex" });
      expect(attempts[0]?.outcome).toBe("adopted");
      expect(attempts[0]?.oldFpPrefix).toBe(oldFp.slice(0, 8));
      expect(attempts[0]?.newFpPrefix).toBe(grantFingerprint(grant).slice(0, 8));
    }
  });

  test("marks login dead when re-pull after refresh_token_invalidated still holds the same dead fingerprint", async () => {
    const grant: OAuthGrant = { access_token: "SYNTHETIC_FIXTURE-at-1", refresh_token: "SYNTHETIC_FIXTURE-rt-1", expires_at: 1000 };
    const oldFp = grantFingerprint(grant);
    const backend = new MemoryRefreshBackend();
    const deadCalls: string[] = [];
    let pulls = 0;
    const sync = {
      run: <T,>(_a: unknown, fn: () => Promise<T>) => fn(),
      pull: async () => { pulls += 1; },
      push: async () => {},
    };
    const inner = (async (_tool: string, _id: unknown, o?: { beforePost?: (i: { fingerprint: string }) => Promise<void> }) => {
      await o?.beforePost?.({ fingerprint: oldFp });
      throw new OAuthRefreshError("HTTP 401 refresh_token_invalidated", true, oldFp, "refresh_token_invalidated");
    }) as never;
    const guard = guardRefresh(inner, {
      backend,
      metrics: metricsOf(),
      readGrant: async () => ({ ...grant }),
      sync,
      onDead: (_a, info) => void deadCalls.push(info.code),
      warn: () => {},
    });
    await expect(guard("codex", ID, { force: true })).rejects.toBeInstanceOf(OAuthRefreshError);
    expect(pulls).toBe(2);
    expect(deadCalls).toEqual(["refresh_token_invalidated"]);
    expect(backend.entries[0]?.outcome).toBe("dead");
  });
});
