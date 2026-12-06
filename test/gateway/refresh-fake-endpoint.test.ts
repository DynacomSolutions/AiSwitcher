import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { guardRefresh, MemoryRefreshBackend, RefreshGuardRetryable, RefreshRefused, type RefreshGuardBackend } from "../../src/gateway/refresh-guard.ts";
import { grantFingerprint, type OAuthGrant } from "../../src/identities/oauth-reconcile.ts";
import { grantFromTokenResponse, OAuthRefreshError, postRefreshTokenGrant, type IdentityGrantRefresh, type RefreshObserver } from "../../src/identities/oauth-refresh.ts";

/**
 * Fake-integration tests (owner's testing order, 6 Dec 2026): a fake OAuth token endpoint on a local socket, two fake replicas
 * that share one journal and one credential store. Each case asserts how often the refresh token reaches the endpoint, the journal and
 * attempts rows, the at-risk or dead state seen by both replicas, and the log events and metric names that the case emits.
 */

type Mode = "rotate" | "invalid_grant" | "reset" | "502" | "504" | "no-access-token" | "hang" | "slow-rotate";

const ID = { name: "acct1", label: "acct1", configDir: "/x" } as never;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const servers: Server[] = [];
const sockets = new Set<Socket>();

class FakeEndpoint {
  mode: Mode = "rotate";
  /** Token requests that reached the endpoint (one per connection that sent bytes). */
  requests = 0;
  readonly seenTokens: string[] = [];
  port = 0;
  private server!: Server;
  async start(): Promise<void> {
    this.server = createServer((sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
      sock.on("error", () => {});
      let got = "";
      let counted = false;
      sock.on("data", (d) => {
        got += d.toString();
        if (!counted) {
          counted = true;
          this.requests += 1;
        }
        if (!got.includes("refresh_token=")) return;
        const token = decodeURIComponent(got.split("refresh_token=")[1]!.split("&")[0]!);
        if (this.seenTokens.at(-1) !== token || this.mode !== "hang") this.seenTokens.push(token);
        this.answer(sock, token);
      });
    });
    servers.push(this.server);
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
  }
  get url(): string {
    return `http://127.0.0.1:${this.port}/token`;
  }
  private answer(sock: Socket, token: string): void {
    const reply = (status: string, body: string): void => void sock.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    if (this.mode === "reset") setTimeout(() => sock.destroy(), 20);
    else if (this.mode === "hang") return;
    else if (this.mode === "invalid_grant") reply("400 Bad Request", JSON.stringify({ error: "invalid_grant" }));
    else if (this.mode === "502") reply("502 Bad Gateway", "<html>bad gateway</html>");
    else if (this.mode === "504") reply("504 Gateway Timeout", "");
    else if (this.mode === "no-access-token") reply("200 OK", JSON.stringify({ refresh_token: "SYNTHETIC_FIXTURE-rotated-but-lost" }));
    else {
      const n = this.seenTokens.length;
      const body = JSON.stringify({ access_token: `SYNTHETIC_FIXTURE-access-n${n}`, refresh_token: `SYNTHETIC_FIXTURE-refresh-n${n}`, expires_in: 3600 });
      if (this.mode === "slow-rotate") setTimeout(() => reply("200 OK", body), 150);
      else reply("200 OK", body);
    }
    void token;
  }
}

/** Shared state of the two replicas: one credential store, one journal (and attempts table), one endpoint. */
class World {
  grant: OAuthGrant = { access_token: "SYNTHETIC_FIXTURE-access-0", refresh_token: "SYNTHETIC_FIXTURE-refresh-0", expires_at: 1000 };
  readonly backend: RefreshGuardBackend & MemoryRefreshBackend = new MemoryRefreshBackend();
  readonly endpoint = new FakeEndpoint();
  /** Alerts raised per replica: `at-risk:<fresh>` and `dead:<fresh>`. */
  readonly alerts = new Map<string, string[]>();
  stopping = false;
  /** Overrides the URL the next request goes to (a closed port for a refused connection). */
  urlOverride: string | undefined;

  replica(name: string) {
    const lines: string[] = [];
    this.alerts.set(name, []);
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const refresh = (async (tool: string, id: { name: string }, o?: { force?: boolean; expectedAccessToken?: string; beforePost?: (i: { fingerprint: string }) => Promise<void>; observer?: RefreshObserver }): Promise<IdentityGrantRefresh> => {
      const base = { tool, identity: id.name, written: [], writeFailures: [], detail: "" } as never as IdentityGrantRefresh;
      if (!o?.force) return { ...base, outcome: "skipped-fresh" };
      const current = this.grant;
      const before = grantFingerprint(current);
      await o.beforePost?.({ fingerprint: before });
      o.observer?.onSend?.({ timeoutMs: 400 });
      const t0 = Date.now();
      let wire;
      try {
        wire = await postRefreshTokenGrant(this.urlOverride ?? this.endpoint.url, { grant_type: "refresh_token", refresh_token: current.refresh_token! }, { timeoutMs: 400 });
      } catch (err) {
        const e = err as OAuthRefreshError;
        o.observer?.onResponse?.({ durationMs: Date.now() - t0, ok: false, timedOut: e.timedOut, rotated: false, ...(e.httpStatus !== undefined ? { status: e.httpStatus } : {}), ...(e.oauthCode ? { code: e.oauthCode } : {}) });
        // As the real refresher: a dead answer keeps the fingerprint of the token that was sent.
        if (e.revoked) throw new OAuthRefreshError(e.message, true, before, e.oauthCode);
        throw err;
      }
      let next: OAuthGrant;
      try {
        next = grantFromTokenResponse(current, wire, 2000);
      } catch (err) {
        o.observer?.onResponse?.({ durationMs: Date.now() - t0, ok: false, timedOut: (err as OAuthRefreshError).timedOut, rotated: false, status: 200 });
        throw err;
      }
      o.observer?.onResponse?.({ durationMs: Date.now() - t0, ok: true, status: 200, timedOut: false, rotated: next.refresh_token !== current.refresh_token });
      this.grant = next; // persisted before the journal marks success
      return { ...base, outcome: "refreshed", beforeFingerprint: before, afterFingerprint: grantFingerprint(next) };
    }) as never;
    const guard = guardRefresh(refresh, {
      backend: this.backend,
      metrics,
      readGrant: async () => ({ ...this.grant }),
      holder: `${name}:1`,
      replica: name,
      podStartedAt: "2026-12-06T00:00:00.000Z",
      inFlightMs: 0,
      isStopping: () => this.stopping,
      log: (l) => void lines.push(l),
      forensics: (l) => void lines.push(l),
      warn: () => {},
      onAtRisk: (_a, i) => void this.alerts.get(name)!.push(`at-risk:${i.fresh}`),
      onDead: (_a, i) => void this.alerts.get(name)!.push(`dead:${i.fresh}`),
    });
    /** One forced refresh as the credential layer sends it: with the access token the caller holds. */
    const run = (stale = this.grant.access_token) => guard("claude", ID, { force: true, expectedAccessToken: stale });
    const events = (): string[] => lines.map((l) => JSON.parse(l).event);
    return { run, lines, events, metrics, name };
  }
}

const metricNames = (text: string): string[] => [...new Set([...text.matchAll(/^(ais_gateway_[a-z_]+)(?:\{|\s)/gm)].map((m) => m[1]!))].filter((n) => /refresh_(attempt_outcome|retry_refused|duration)/.test(n)).sort();

async function world(mode: Mode): Promise<World> {
  const w = new World();
  await w.endpoint.start();
  w.endpoint.mode = mode;
  return w;
}

afterAll(() => {
  for (const s of sockets) s.destroy();
  for (const s of servers) s.close();
});

describe("fake token endpoint, two replicas, one store", () => {
  test("200 with a rotated token: one request, the other replica adopts it, journal and attempts agree", async () => {
    const w = await world("rotate");
    const a = w.replica("pod-a");
    const b = w.replica("pod-b");
    const stale = w.grant.access_token;
    const first = await a.run(stale);
    const second = await b.run(stale);
    expect(first.outcome).toBe("refreshed");
    expect(second.detail).toContain("adopted");
    expect(w.endpoint.requests).toBe(1);
    expect(w.backend.entries.map((e) => `${e.outcome}:${e.replica}`)).toEqual(["refreshed:pod-a"]);
    expect([...w.backend.attempts.values()].map((r) => `${r.outcome}:${r.status}:${r.replica}`)).toEqual(["refreshed:200:pod-a"]);
    expect(a.events()).toEqual(["refresh_claim", "refresh_send", "refresh_response", "refresh_persist", "refresh_outcome"]);
    expect(b.events()).toEqual([]);
    expect(metricNames(a.metrics.render())).toEqual(["ais_gateway_refresh_attempt_outcome_total", "ais_gateway_refresh_duration_seconds_bucket", "ais_gateway_refresh_duration_seconds_count", "ais_gateway_refresh_duration_seconds_sum"]);
    expect(w.alerts.get("pod-a")).toEqual([]);
  });

  test("invalid_grant: one request, dead on the first replica, refused on the other with no second request", async () => {
    const w = await world("invalid_grant");
    const a = w.replica("pod-a");
    const b = w.replica("pod-b");
    await expect(a.run()).rejects.toBeInstanceOf(OAuthRefreshError);
    await expect(b.run()).rejects.toBeInstanceOf(RefreshRefused);
    expect(w.endpoint.requests).toBe(1);
    expect(w.backend.entries.map((e) => `${e.outcome}:${e.code}`)).toEqual(["dead:invalid_grant"]);
    expect(w.alerts.get("pod-a")).toEqual(["dead:true"]);
    expect(w.alerts.get("pod-b")).toEqual(["dead:false"]);
    expect(a.events()).toEqual(["refresh_claim", "refresh_send", "refresh_response", "refresh_forensics", "refresh_outcome"]);
    expect(b.events()).toEqual(["refresh_retry_refused", "refresh_outcome"]);
    expect(b.metrics.render()).toContain('ais_gateway_refresh_retry_refused_total{provider="claude",reason="dead"} 1');
  });

  for (const [mode, kind] of [["reset", "reset"], ["502", "server-error"], ["504", "server-error"], ["no-access-token", "bad-answer"], ["hang", "timeout"]] as const) {
    test(`${mode}: an unknown outcome reaches the endpoint once, both replicas refuse the token and flag at-risk`, async () => {
      const w = await world(mode);
      const a = w.replica("pod-a");
      const b = w.replica("pod-b");
      const stale = w.grant.access_token;
      await expect(a.run(stale)).rejects.toBeInstanceOf(OAuthRefreshError);
      const again = await b.run(stale).catch((e) => e);
      const third = await a.run(stale).catch((e) => e);
      expect(again).toBeInstanceOf(RefreshRefused);
      expect((again as RefreshRefused).kind).toBe("at-risk");
      expect((third as RefreshRefused).kind).toBe("at-risk");
      // The token reached the endpoint exactly once, whatever the answer was.
      expect(w.endpoint.requests).toBe(1);
      expect(w.backend.entries.map((e) => `${e.outcome}:${e.code}`)).toEqual([`interrupted:${kind}`]);
      expect([...w.backend.attempts.values()].filter((r) => r.outcome === "interrupted")).toHaveLength(1);
      expect(w.alerts.get("pod-a")).toEqual(["at-risk:true", "at-risk:false"]);
      expect(w.alerts.get("pod-b")).toEqual(["at-risk:false"]);
      expect(a.events()).toEqual(["refresh_claim", "refresh_send", "refresh_response", "refresh_forensics", "refresh_outcome", "refresh_retry_refused", "refresh_outcome"]);
      expect(b.events()).toEqual(["refresh_retry_refused", "refresh_outcome"]);
      expect(b.metrics.render()).toContain('ais_gateway_refresh_retry_refused_total{provider="claude",reason="ambiguous"} 1');
      expect(b.lines.join("\n")).not.toContain("SYNTHETIC_FIXTURE");
      // A new login (a different refresh token) clears it: the new token is sent once and refreshes.
      w.grant = { access_token: "SYNTHETIC_FIXTURE-access-new", refresh_token: "SYNTHETIC_FIXTURE-refresh-new", expires_at: 5000 };
      w.endpoint.mode = "rotate";
      const ok = await b.run(w.grant.access_token);
      expect(ok.outcome).toBe("refreshed");
      expect(w.endpoint.requests).toBe(2);
      expect(w.endpoint.seenTokens.at(-1)).toBe("SYNTHETIC_FIXTURE-refresh-new");
    }, 15_000);
  }

  test("connection refused: nothing was sent, the token stays usable and the other replica sends it once", async () => {
    const w = await world("rotate");
    const a = w.replica("pod-a");
    const b = w.replica("pod-b");
    const stale = w.grant.access_token;
    w.urlOverride = "http://127.0.0.1:1/token"; // nothing listens here
    const err = await a.run(stale).catch((e) => e);
    expect(err).toBeInstanceOf(OAuthRefreshError);
    expect((err as OAuthRefreshError).timedOut).toBe(false);
    expect(w.backend.entries.map((e) => `${e.outcome}`)).toEqual(["failed"]);
    expect(w.alerts.get("pod-a")).toEqual([]);
    w.urlOverride = undefined;
    const ok = await b.run(stale);
    expect(ok.outcome).toBe("refreshed");
    expect(w.endpoint.requests).toBe(1);
    expect(w.backend.entries.map((e) => e.outcome)).toEqual(["failed", "refreshed"]);
    expect(w.alerts.get("pod-b")).toEqual([]);
  });

  test("SIGTERM during a refresh: the refresh in flight finishes and persists, a new one does not start", async () => {
    const w = await world("slow-rotate");
    const a = w.replica("pod-a");
    const b = w.replica("pod-b");
    const stale = w.grant.access_token;
    const inflight = a.run(stale);
    await sleep(50);
    w.stopping = true; // SIGTERM reaches the process while the request is out
    const late = await b.run(stale).catch((e) => e);
    expect(late).toBeInstanceOf(RefreshGuardRetryable);
    expect((late as RefreshGuardRetryable).why).toBe("shutdown");
    const done = await inflight;
    expect(done.outcome).toBe("refreshed");
    expect(w.grant.refresh_token).toBe("SYNTHETIC_FIXTURE-refresh-n1");
    expect(w.endpoint.requests).toBe(1);
    expect(w.backend.entries.map((e) => e.outcome)).toEqual(["refreshed"]);
    expect(b.events()).toEqual(["refresh_retry_refused", "refresh_outcome"]);
    expect(JSON.parse(b.lines[1]!).outcome).toBe("aborted-by-shutdown");
  });

  test("orphan claim: no attempt record means ambiguous on every replica; an attempt that ended without a send frees the token", async () => {
    const w = await world("rotate");
    const a = w.replica("pod-a");
    const b = w.replica("pod-b");
    const fp = grantFingerprint(w.grant);
    const lock = await w.backend.acquire({ provider: "claude", identity: "acct1" }, 1000);
    await lock.claim(fp, "dead-pod:9", undefined, "11111111-1111-4111-8111-111111111111"); // the pod died: no attempt row
    await lock.release();
    const first = await a.run().catch((e) => e);
    const second = await b.run().catch((e) => e);
    expect((first as RefreshRefused).kind).toBe("at-risk");
    expect((second as RefreshRefused).kind).toBe("at-risk");
    expect(w.endpoint.requests).toBe(0);
    // A claim whose INSERT committed late: its attempt ended as retryable (nothing sent). Another login, same flow.
    const w2 = await world("rotate");
    const c = w2.replica("pod-c");
    const lock2 = await w2.backend.acquire({ provider: "claude", identity: "acct1" }, 1000);
    await lock2.claim(grantFingerprint(w2.grant), "pod-x:1", undefined, "22222222-2222-4222-8222-222222222222");
    await lock2.release();
    await w2.backend.recordAttempt({ attemptId: "22222222-2222-4222-8222-222222222222", provider: "claude", identity: "acct1", replica: "pod-x", podStartedAt: "2026-12-06T00:00:00.000Z", outcome: "retryable" });
    const ok = await c.run();
    expect(ok.outcome).toBe("refreshed");
    expect(w2.backend.entries.map((e) => `${e.outcome}:${e.code ?? ""}`)).toEqual(["failed:not-sent", "refreshed:"]);
    expect(w2.alerts.get("pod-c")).toEqual([]);
    expect(w2.endpoint.requests).toBe(1);
  });
});
