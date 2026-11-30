import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * GET /api/limits?tool=claude&raw=1 passes the redacted raw provider body of each Claude gateway row through. The default answer never
 * carries it. The gateway is a local fake; the host scan is mocked in a child process (as limits-gateway-api.test.ts does).
 */
test("raw=1 returns the redacted provider body per Claude member, and the default answer carries none", async () => {
  const home = await mkdtemp(join(tmpdir(), "ais-limits-raw-"));
  const asked: string[] = [];
  const week = "2026-12-02T19:00:00.000Z";
  const secretEmail = "SYNTHETIC_FIXTURE-person@example.com";
  const secretKey = ["sk", "-ant-", "SYNTHETIC_FIXTURE-abcdef0123456789"].join("");
  const row = (identity: string, providerBody: { five_hour?: unknown } & Record<string, unknown>): Record<string, unknown> => ({
    provider: "claude", identity, status: "live", capturedAt: "2026-11-30T05:00:00.000Z",
    windows: [{ label: "seven-day", utilization: 71, resetsAt: week }],
    ...(providerBody.five_hour === null ? { noSessionLimit: true } : {}),
    providerBody, providerBodyAt: "2026-11-30T05:00:00.000Z",
  });
  const gateway = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      asked.push(url.pathname + url.search);
      // Like the real admin route, the body travels only with ?body=1.
      const send = (r: Record<string, unknown>) => (url.searchParams.get("body") === "1" ? r : Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("providerBody"))));
      return Response.json({ limits: [
        // No session limit on this plan: five_hour is null. The body carries values that must never leave the console.
        row("no-session", { five_hour: null, seven_day: { utilization: 71, resets_at: week }, account_uuid: "00000000-0000-4000-8000-000000000000", note: secretEmail, other: secretKey }),
        row("with-session", { five_hour: { utilization: 40, resets_at: "2026-11-30T09:00:00.000Z" }, seven_day: { utilization: 71, resets_at: week } }),
      ].map(send) });
    },
  });
  try {
    await Bun.write(join(home, ".secrets"), `AIS_GATEWAY_ADMIN_URL=http://127.0.0.1:${gateway.port}\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_token\n`);
    const child = Bun.spawn([process.execPath, "--eval", `
      import { mock } from "bun:test";
      const workersPath = ${JSON.stringify(new URL("../../src/server/workers.ts", import.meta.url).pathname)};
      const workers = await import(workersPath);
      mock.module(workersPath, () => ({
        ...workers,
        runScanIsolated: async () => ({ ok: true, payload: { results: [], cached: false, fetchedAt: "2026-11-30T05:00:00.000Z" } }),
      }));
      const { createApp } = await import(${JSON.stringify(new URL("../../src/server/app.ts", import.meta.url).pathname)});
      const app = createApp({ token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.() });
      const get = async (path) => {
        const res = await app.request(path, { headers: { Host: "127.0.0.1:47129" } });
        return { status: res.status, text: await res.text() };
      };
      const out = {};
      out.plain = await get("/api/limits?tool=claude");
      out.raw = await get("/api/limits?tool=claude&raw=1");
      out.rawOneIdentity = await get("/api/limits?tool=claude&identity=with-session&raw=1");
      out.rawNoTool = await get("/api/limits?raw=1");
      out.rawOtherTool = await get("/api/limits?tool=codex&raw=1");
      console.log(JSON.stringify(out));
    `], { env: { ...process.env, HOME: home, AIS_SECRETS_FILE: join(home, ".secrets") }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exitCode, stderr: exitCode ? stderr : "" }).toEqual({ exitCode: 0, stderr: "" });
    type Answer = { status: number; text: string };
    const out = JSON.parse(stdout) as Record<"plain" | "raw" | "rawOneIdentity" | "rawNoTool" | "rawOtherTool", Answer>;
    const rows = (a: Answer) => (JSON.parse(a.text) as { results: Array<Record<string, any>> }).results;

    // Default answer: unchanged, no body at all. The session label flag still shows for the member with no five_hour.
    expect(out.plain.status).toBe(200);
    expect(out.plain.text).not.toContain("providerBody");
    const plain = rows(out.plain);
    expect(plain.map((r) => [r.identity.name, r.noSessionLimit === true])).toEqual([["no-session", true], ["with-session", false]]);

    // raw=1: the body passes through with ids, emails and keys replaced. Figures and the null session stay.
    expect(out.raw.status).toBe(200);
    for (const secret of [secretEmail, secretKey, "00000000-0000-4000-8000-000000000000"]) expect(out.raw.text).not.toContain(secret);
    const raw = rows(out.raw);
    expect(raw[0]!.providerBody).toEqual({ five_hour: null, seven_day: { utilization: 71, resets_at: week }, account_uuid: "REDACTED", note: "REDACTED", other: "REDACTED" });
    expect(raw[0]!.providerBodyAt).toBe("2026-11-30T05:00:00.000Z");
    expect(raw[1]!.providerBody.five_hour.utilization).toBe(40);
    // The windows themselves are the same in both answers.
    expect(raw.map((r) => r.windows)).toEqual(plain.map((r) => r.windows));
    expect(rows(out.rawOneIdentity).map((r) => r.identity.name)).toEqual(["with-session"]);

    // raw=1 is for Claude only.
    expect(out.rawNoTool.status).toBe(400);
    expect(out.rawOtherTool.status).toBe(400);
    expect(asked).toEqual(["/limits", "/limits?provider=claude&body=1", "/limits?provider=claude&identity=with-session&body=1"]);
  } finally {
    gateway.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 45_000);
