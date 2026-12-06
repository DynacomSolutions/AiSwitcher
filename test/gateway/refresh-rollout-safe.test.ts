import { describe, expect, test } from "bun:test";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { grantFingerprint, type OAuthGrant } from "../../src/identities/oauth-reconcile.ts";
import { OAuthRefreshError, postRefreshTokenGrant, type IdentityGrantRefresh, type RefreshObserver } from "../../src/identities/oauth-refresh.ts";
import { guardRefresh, MemoryRefreshBackend, RefreshGuardRetryable, RefreshRefused, type AttemptRecord, type RefreshGuardBackend } from "../../src/gateway/refresh-guard.ts";

const ID = { name: "acct1", label: "acct1", configDir: "/x" } as never;
const metricsOf = () => new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Opts = { force?: boolean; beforePost?: (i: { fingerprint: string }) => Promise<void>; observer?: RefreshObserver };

/** A provider that rotates the refresh token on every request. `afterAnswer` runs after the answer and before the grant is stored. */
function world(afterAnswer?: () => void | Promise<void>) {
  let n = 1;
  let grant: OAuthGrant = { access_token: "SYNTHETIC_FIXTURE-access-1", refresh_token: "SYNTHETIC_FIXTURE-refresh-1", expires_at: 1000 };
  const w = {
    posts: 0,
    get grant() {
      return grant;
    },
    set grant(g: OAuthGrant) {
      grant = g;
    },
    read: async () => ({ ...grant }),
    refresh: (async (tool: string, id: { name: string }, o?: Opts): Promise<IdentityGrantRefresh> => {
      const base = { tool, identity: id.name, written: [], writeFailures: [], detail: "" } as never as IdentityGrantRefresh;
      if (!o?.force) return { ...base, outcome: "skipped-fresh" };
      const before = grantFingerprint(grant);
      await o.beforePost?.({ fingerprint: before });
      w.posts += 1;
      o.observer?.onSend?.({ timeoutMs: 15_000 });
      await sleep(2);
      o.observer?.onResponse?.({ durationMs: 2, ok: true, status: 200, timedOut: false, rotated: true });
      await afterAnswer?.();
      n += 1;
      grant = { access_token: `SYNTHETIC_FIXTURE-access-${n}`, refresh_token: `SYNTHETIC_FIXTURE-refresh-${n}`, expires_at: 1000 + n };
      return { ...base, outcome: "refreshed", beforeFingerprint: before, afterFingerprint: grantFingerprint(grant) };
    }) as never,
  };
  return w;
}

describe("refresh rollout safety", () => {
  test("a refresh that starts after SIGTERM is refused before the claim: nothing is journalled or sent", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const lines: string[] = [];
    const metrics = metricsOf();
    const guard = guardRefresh(w.refresh, { backend, metrics, readGrant: w.read, isStopping: () => true, log: (l) => void lines.push(l) });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshGuardRetryable);
    expect(w.posts).toBe(0);
    expect(backend.entries).toHaveLength(0);
  });

  test("SIGTERM after the lock wait, before the claim: the attempt ends as aborted-by-shutdown, nothing sent", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    let stopping = false;
    const lines: string[] = [];
    const metrics = metricsOf();
    const guard = guardRefresh(w.refresh, {
      backend,
      metrics,
      // The flag flips while the guard reads the grant under the lock, i.e. after entry and before the claim.
      readGrant: async () => {
        const g = { ...w.grant };
        stopping = true;
        return g;
      },
      isStopping: () => stopping,
      log: (l) => void lines.push(l),
    });
    const err = await guard("claude", ID, { force: true }).catch((e) => e);
    expect(err).toBeInstanceOf(RefreshGuardRetryable);
    expect((err as RefreshGuardRetryable).why).toBe("shutdown");
    expect(w.posts).toBe(0);
    expect(backend.entries).toHaveLength(0);
    const events = lines.map((l) => JSON.parse(l));
    expect(events.map((e) => e.event)).toEqual(["refresh_retry_refused", "refresh_outcome"]);
    expect(events[1]).toMatchObject({ outcome: "aborted-by-shutdown" });
    expect(metrics.render()).toContain('ais_gateway_refresh_retry_refused_total{provider="claude",reason="shutdown"} 1');
  });

  test("a refresh already past its token request finishes and persists when SIGTERM arrives", async () => {
    let stopping = false;
    const w = world(() => {
      stopping = true; // SIGTERM arrives after the provider answered
    });
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, isStopping: () => stopping, log: () => {} });
    const res = await guard("claude", ID, { force: true });
    expect(res.outcome).toBe("refreshed");
    expect(backend.entries.map((e) => e.outcome)).toEqual(["refreshed"]);
  });

  test("the new grant is stored before the journal marks success", async () => {
    const w = world();
    const inner = new MemoryRefreshBackend();
    const order: string[] = [];
    const backend: RefreshGuardBackend = {
      acquire: async (a, t) => {
        const h = await inner.acquire(a, t);
        return {
          ...h,
          resolve: async (id, outcome, ...rest) => {
            order.push(`journal:${outcome}`);
            return h.resolve(id, outcome, ...rest);
          },
        };
      },
    };
    const sync = { run: async (_a: unknown, fn: () => Promise<unknown>) => fn(), pull: async () => {}, push: async () => void order.push("store") };
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, sync: sync as never, log: () => {} });
    await guard("claude", ID, { force: true });
    expect(order).toEqual(["store", "journal:refreshed"]);
  });

  test("a store failure after the provider answered flags the old token at-risk, and it is never sent again", async () => {
    const w = world(() => {
      throw new Error("disk full");
    });
    const backend = new MemoryRefreshBackend();
    const risks: string[] = [];
    const lines: string[] = [];
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, onAtRisk: (_a, i) => void risks.push(`${i.reason}:${i.fresh}`), forensics: (l) => void lines.push(l), log: () => {} });
    await expect(guard("claude", ID, { force: true })).rejects.toThrow(/disk full/);
    expect(backend.entries.map((e) => `${e.outcome}:${e.code}`)).toEqual(["interrupted:persist-failed"]);
    expect(risks).toEqual(["interrupted:true"]);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "refresh_forensics", state: "at-risk", reason: "persist-failed" });
    const again = await guard("claude", ID, { force: true }).catch((e) => e);
    expect((again as RefreshRefused).kind).toBe("at-risk");
    expect(w.posts).toBe(1);
  });

  test("claim and result rows carry replica, pod start and a rising sequence; the attempt row joins both", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend() as MemoryRefreshBackend & { recordAttempt?: (r: AttemptRecord) => Promise<void> };
    const rows = new Map<string, AttemptRecord>();
    backend.recordAttempt = async (r) => void rows.set(r.attemptId, { ...r });
    const lines: string[] = [];
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, replica: "pod-a", podStartedAt: "2026-12-06T00:00:00.000Z", log: (l) => void lines.push(l) });
    const before = grantFingerprint(w.grant);
    await guard("claude", ID, { force: true });
    const e = backend.entries[0]!;
    expect(e).toMatchObject({ replica: "pod-a", podStartedAt: "2026-12-06T00:00:00.000Z", resolvedReplica: "pod-a" });
    expect(e.resolvedSeq!).toBeGreaterThan(e.seq!);
    const events = lines.map((l) => JSON.parse(l));
    expect(events.map((x) => x.event)).toEqual(["refresh_claim", "refresh_send", "refresh_response", "refresh_persist", "refresh_outcome"]);
    expect(new Set(events.map((x) => x.attemptId)).size).toBe(1);
    expect(events[0]).toMatchObject({ fingerprint: before, replica: "pod-a" });
    expect(events[0].leaseExpiresAt).toBeString();
    expect(events[1]).toMatchObject({ timeoutMs: 15_000 });
    expect(events[2]).toMatchObject({ status: 200, newRefreshToken: true });
    expect(events[3]).toMatchObject({ storeWrite: "n/a", journalWrite: "ok" });
    expect(events[4]).toMatchObject({ outcome: "refreshed" });
    expect(lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
    const row = rows.get(events[0].attemptId)!;
    expect(row).toMatchObject({ provider: "claude", replica: "pod-a", outcome: "refreshed", oldFp: before, newFp: grantFingerprint(w.grant), status: 200 });
    expect(row.claimTs && row.sendTs && row.responseTs).toBeTruthy();
  });

  test("a dead answer logs one refresh_forensics line with the last rows, replica and pod start; the dead token is never resent", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const refresh = (async (_t: string, _i: unknown, o?: Opts) => {
      await o?.beforePost?.({ fingerprint: grantFingerprint(w.grant) });
      throw new OAuthRefreshError("token refresh rejected (HTTP 400 invalid_grant)", true, grantFingerprint(w.grant), "invalid_grant", false, 400);
    }) as never;
    const deads: boolean[] = [];
    const lines: string[] = [];
    const metrics = metricsOf();
    const guard = guardRefresh(refresh, { backend, metrics, readGrant: w.read, replica: "pod-a", podStartedAt: "2026-12-06T00:00:00.000Z", onDead: (_a, i) => void deads.push(i.fresh), forensics: (l) => void lines.push(l), log: () => {} });
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(OAuthRefreshError);
    const f = JSON.parse(lines[0]!);
    expect(f).toMatchObject({ event: "refresh_forensics", state: "dead", reason: "invalid_grant", thisReplica: "pod-a", thisPodStartedAt: "2026-12-06T00:00:00.000Z" });
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]).toMatchObject({ outcome: "dead", replica: "pod-a", code: "invalid_grant" });
    expect(lines[0]).not.toContain("SYNTHETIC_FIXTURE");
    await expect(guard("claude", ID, { force: true })).rejects.toBeInstanceOf(RefreshRefused);
    expect(deads).toEqual([true, false]);
    expect(lines).toHaveLength(1);
    expect(metrics.render()).toContain('ais_gateway_refresh_attempt_outcome_total{provider="claude",outcome="dead"} 1');
    expect(metrics.render()).toContain('ais_gateway_refresh_duration_seconds_count{provider="claude"}');
  });

  test("the journal summary reports an at-risk login until a later refresh succeeds", async () => {
    const w = world();
    const backend = new MemoryRefreshBackend();
    const guard = guardRefresh(w.refresh, { backend, metrics: metricsOf(), readGrant: w.read, inFlightMs: 0, log: () => {}, forensics: () => {} });
    const lock = await backend.acquire({ provider: "claude", identity: "acct1" }, 1000);
    await lock.claim(grantFingerprint(w.grant), "dead-pod:1");
    await lock.release();
    await guard("claude", ID, { force: true }).catch(() => undefined);
    expect((await backend.summary())[0]?.atRisk?.oldFp).toBe(grantFingerprint(w.grant));
  });
});

describe("token endpoint answers", () => {
  const body = { client_id: "x", grant_type: "refresh_token", refresh_token: "SYNTHETIC_FIXTURE-refresh-1" };
  test("a success status with an unreadable body is an unknown outcome (timedOut), not a plain failure", async () => {
    const fetchImpl = (async () => new Response("<html>cut", { status: 200 })) as unknown as typeof fetch;
    const err = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthRefreshError);
    expect((err as OAuthRefreshError).timedOut).toBe(true);
  });

  test("a rejected answer keeps its HTTP status", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as unknown as typeof fetch;
    const err = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl }).catch((e) => e);
    expect((err as OAuthRefreshError).httpStatus).toBe(400);
    expect((err as OAuthRefreshError).timedOut).toBe(false);
  });
});

describe("unknown outcome classes", () => {
  const body = { client_id: "x", grant_type: "refresh_token", refresh_token: "SYNTHETIC_FIXTURE-refresh-1" };
  const rejects = (err: unknown) => (async () => { throw err; }) as unknown as typeof fetch;
  test("a reset or a broken pipe after the send is unknown; a refused connection or a DNS failure is not", async () => {
    const reset = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl: rejects(Object.assign(new TypeError("closed"), { code: "ECONNRESET" })) }).catch((e) => e);
    expect(reset.timedOut).toBe(true);
    expect(reset.unknownKind).toBe("reset");
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "ConnectionRefused", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
      const err = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl: rejects(Object.assign(new TypeError("x"), { code })) }).catch((e) => e);
      expect(err.timedOut).toBe(false);
    }
  });
  test("5xx answers and a null or empty body are unknown, a 4xx rejection is not", async () => {
    for (const status of [500, 502, 503, 504, 522]) {
      const err = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl: (async () => new Response("", { status })) as unknown as typeof fetch }).catch((e) => e);
      expect(err).toBeInstanceOf(OAuthRefreshError);
      expect(err.timedOut).toBe(true);
    }
    const nul = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl: (async () => new Response("null", { status: 200 })) as unknown as typeof fetch }).catch((e) => e);
    expect(nul.timedOut).toBe(true);
    const four = await postRefreshTokenGrant("https://oauth.invalid/token", body, { fetchImpl: (async () => new Response("{}", { status: 429 })) as unknown as typeof fetch }).catch((e) => e);
    expect(four.timedOut).toBe(false);
  });
  test("the Kimi token request follows the same rule", async () => {
    const { refreshKimiOAuthToken } = await import("../../src/cli/limits/kimi-limits.ts");
    const cred = { access_token: "SYNTHETIC_FIXTURE-a", refresh_token: "SYNTHETIC_FIXTURE-r" };
    const timeout = await refreshKimiOAuthToken(cred, { fetchImpl: rejects(new DOMException("timed out", "TimeoutError")) }).catch((e) => e);
    expect(timeout).toBeInstanceOf(OAuthRefreshError);
    expect(timeout.timedOut).toBe(true);
    const cut = await refreshKimiOAuthToken(cred, { fetchImpl: (async () => new Response("{\"acc", { status: 200 })) as unknown as typeof fetch }).catch((e) => e);
    expect(cut).toBeInstanceOf(OAuthRefreshError);
    expect(cut.timedOut).toBe(true);
    const noToken = await refreshKimiOAuthToken(cred, { fetchImpl: (async () => new Response("{\"refresh_token\":\"SYNTHETIC_FIXTURE-n\"}", { status: 200 })) as unknown as typeof fetch }).catch((e) => e);
    expect(noToken.timedOut).toBe(true);
    const bad = await refreshKimiOAuthToken(cred, { fetchImpl: (async () => new Response("", { status: 502 })) as unknown as typeof fetch }).catch((e) => e);
    expect(bad.timedOut).toBe(true);
  });
});

describe("not-sent code list", () => {
  test("only certificate codes prove a TLS failure came before any request byte; ERR_SSL_* and EPROTO do not", async () => {
    const { fetchRejectionSentNothing } = await import("../../src/identities/oauth-refresh.ts");
    expect(fetchRejectionSentNothing({ code: "DEPTH_ZERO_SELF_SIGNED_CERT" })).toBe(true);
    expect(fetchRejectionSentNothing({ code: "ERR_SSL_PROTOCOL_ERROR" })).toBe(false);
    expect(fetchRejectionSentNothing({ code: "ERR_SSL_WRONG_VERSION_NUMBER" })).toBe(false);
    expect(fetchRejectionSentNothing({ code: "EPROTO" })).toBe(false);
  });
});
