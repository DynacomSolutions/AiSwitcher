import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminApp } from "../../src/gateway/admin.ts";
import {
  AGY_TELEMETRY_QUOTA_PATH,
  AGY_TELEMETRY_USAGE_PATH,
  agyEventKey,
  parseAgyPostInvocationInput,
  parseAgyQuotaPayload,
  parseAgyTranscriptLine,
  parseAgyUsagePayload,
  parseAgyUsageQuotaJson,
} from "../../src/gateway/agy-telemetry.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { MemoryUsageReadings } from "../../src/gateway/usage-readings.ts";
import { createUsageSource } from "../../src/gateway/usage-source.ts";
import { runAgyTelemetryCommand } from "../../src/cli/gateway/agy-telemetry.ts";

const ADMIN_TOKEN = "adm_SYNTHETIC_FIXTURE_000000000000000000000001";
const TELEMETRY_TOKEN = "tel_SYNTHETIC_FIXTURE_000000000000000000000002";
const NOW = new Date("2026-12-23T12:00:00.000Z");

function buildHarness(opts: { canonical?: (p: string, id: string) => Promise<string>; noQuota?: boolean } = {}) {
  const store = new MemoryGatewayStore();
  const readings = new MemoryUsageReadings(() => NOW.getTime());
  const usageSource = createUsageSource({
    fetchUsage: async () => ({ status: "unavailable", windows: [], capturedAt: NOW.toISOString() }),
    now: () => NOW.getTime(),
    shared: readings,
  });
  const metrics = new PrometheusMetrics({
    ledgerDepth: () => 0,
    ledgerDropped: () => 0,
  });
  const admin = createAdminApp({
    store,
    adminToken: ADMIN_TOKEN,
    agyTelemetryToken: TELEMETRY_TOKEN,
    now: () => NOW,
    metrics,
    ...(opts.canonical ? { canonical: (p, id) => opts.canonical!(p, id) } : {}),
    usageFor: async (provider, identity) => usageSource.get(provider, identity),
    ...(!opts.noQuota
      ? {
          publishAgyQuota: async (identity, reading, observedAtMs) => usageSource.publishSnapshot("gemini", identity, reading, observedAtMs),
          reportedGeminiIdentities: async () =>
            (await readings.loadAll())
              .filter((r) => r.provider === "gemini" && (r.reading.windows?.length ?? 0) > 0)
              .map((r) => r.identity),
        }
      : {}),
  });
  return { store, readings, usageSource, metrics, admin };
}

function postJson(admin: ReturnType<typeof createAdminApp>, path: string, body: unknown, token?: string, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  return admin.fetch(new Request(`http://localhost${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
}

describe("out-of-band agy telemetry & quota ingest", () => {
  test("auth fails closed and scoped agyTelemetryToken opens only telemetry POST routes", async () => {
    const { admin } = buildHarness();

    // Missing auth
    const noAuthUsage = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, { identity: "alpha" });
    expect(noAuthUsage.status).toBe(401);

    const noAuthQuota = await postJson(admin, AGY_TELEMETRY_QUOTA_PATH, { identity: "alpha" });
    expect(noAuthQuota.status).toBe(401);

    // Wrong token
    const badAuth = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, { identity: "alpha" }, "wrong_SYNTHETIC_FIXTURE_token");
    expect(badAuth.status).toBe(401);

    // Scoped token cannot access other admin routes
    for (const forbidden of ["/apps", "/limits?provider=gemini", "/usage", "/t3/quota?provider=gemini"]) {
      const res = await admin.fetch(new Request(`http://localhost${forbidden}`, { headers: { authorization: `Bearer ${TELEMETRY_TOKEN}` } }));
      expect(res.status).toBe(401);
    }

    // Scoped token works on both telemetry POST routes
    const okUsage = await postJson(
      admin,
      AGY_TELEMETRY_USAGE_PATH,
      {
        identity: "user-alpha",
        session_id: "sess-1",
        invocation_id: "inv-1",
        model: "gemini-4-neon",
        input_tokens: 1000,
        output_tokens: 200,
      },
      TELEMETRY_TOKEN,
    );
    expect(okUsage.status).toBe(200);
    expect(await okUsage.json()).toEqual({ ok: true, accepted: 1, duplicates: 0 });

    const okQuota = await postJson(
      admin,
      AGY_TELEMETRY_QUOTA_PATH,
      {
        identity: "user-alpha",
        five_hour: { utilization: 15, resets_at: "2026-12-23T17:00:00.000Z" },
      },
      TELEMETRY_TOKEN,
    );
    expect(okQuota.status).toBe(200);
  });

  test("idempotency deduplicates retries, intra-batch duplicates, and canonical aliases without double-counting metrics", async () => {
    const { admin, store, metrics } = buildHarness({
      canonical: async (_p, id) => (id === "alpha-alias" ? "user-alpha" : id),
    });

    const event = {
      identity: "user-alpha",
      session_id: "sess-dedup",
      invocation_id: "inv-42",
      model: "gemini-4-neon",
      input_tokens: 2000,
      output_tokens: 500,
      cache_read_tokens: 1000,
      thought_tokens: 150,
    };

    // First delivery + intra-batch duplicate
    const r1 = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, { events: [event, event] }, ADMIN_TOKEN);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true, accepted: 1, duplicates: 1 });

    // Retry with identical payload
    const r2 = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, event, ADMIN_TOKEN);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, accepted: 0, duplicates: 1 });

    // Retry using an alias that canonicalizes to the same identity
    const r3 = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, { ...event, identity: "alpha-alias" }, ADMIN_TOKEN);
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ ok: true, accepted: 0, duplicates: 1 });

    // Ledger holds exactly one row
    const rows = await store.usageByModel(new Date("2026-12-22T00:00:00.000Z"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.requests).toBe(1);
    expect(rows[0]!.inputTokens).toBe(2000);
    expect(rows[0]!.outputTokens).toBe(500);
    expect(rows[0]!.cacheReadTokens).toBe(1000);
    expect(rows[0]!.estCostUsd).toBeGreaterThan(0);

    // Prometheus metrics incremented exactly once
    const prom = metrics.render();
    expect(prom).toContain('ais_gateway_requests_total{app="agy-direct",provider="gemini",identity="user-alpha",status="ok",model="gemini-4-neon",thought_level="none"} 1');
    expect(prom).toContain('ais_gateway_tokens_total{app="agy-direct",provider="gemini",identity="user-alpha",kind="input",model="gemini-4-neon",thought_level="none"} 2000');
    expect(prom).toContain('ais_gateway_tokens_total{app="agy-direct",provider="gemini",identity="user-alpha",kind="output",model="gemini-4-neon",thought_level="none"} 500');
    expect(prom).toContain('ais_gateway_tokens_total{app="agy-direct",provider="gemini",identity="user-alpha",kind="cache_read",model="gemini-4-neon",thought_level="none"} 1000');
  });

  test("attributes project from payload or X-AIS-Project header and prices via vendor list prices", async () => {
    const { admin, store } = buildHarness();

    const r1 = await postJson(
      admin,
      AGY_TELEMETRY_USAGE_PATH,
      {
        identity: "user-beta",
        session_id: "sess-proj",
        step_index: 0,
        model: "gemini-4-neon",
        input_tokens: 100_000,
        output_tokens: 10_000,
        cache_read_tokens: 50_000,
        prompt: "SECRET_PROMPT_MUST_BE_IGNORED",
        response: "SECRET_OUTPUT_MUST_BE_IGNORED",
      },
      TELEMETRY_TOKEN,
      { "x-ais-project": "org-a/repo-header" },
    );
    expect(r1.status).toBe(200);

    const r2 = await postJson(
      admin,
      AGY_TELEMETRY_USAGE_PATH,
      {
        identity: "user-beta",
        session_id: "sess-proj",
        step_index: 1,
        model: "gemini-4-neon",
        input_tokens: 10_000,
        output_tokens: 2_000,
        project: "org-a/repo-payload",
      },
      TELEMETRY_TOKEN,
      { "x-ais-project": "org-a/repo-header" },
    );
    expect(r2.status).toBe(200);

    const projects = await store.usageProjectsDaily({ from: "2026-12-23", to: "2026-12-23" }, "UTC");
    expect(projects).toBeDefined();
    const names = projects!.rows.map((r) => r.project).sort();
    expect(names).toEqual(["org-a/repo-header", "org-a/repo-payload"]);
    for (const row of projects!.rows) {
      expect(row.estCostUsd).toBeGreaterThan(0);
    }
  });

  test("rejects invalid usage payloads and oversized bodies", async () => {
    const { admin } = buildHarness();

    // Malformed JSON
    const badJson = await admin.fetch(
      new Request(`http://localhost${AGY_TELEMETRY_USAGE_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TELEMETRY_TOKEN}`, "content-type": "application/json" },
        body: "{not-json",
      }),
    );
    expect(badJson.status).toBe(400);

    // Oversized body (> 512 KiB)
    const huge = await admin.fetch(
      new Request(`http://localhost${AGY_TELEMETRY_USAGE_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TELEMETRY_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(600 * 1024) }),
      }),
    );
    expect(huge.status).toBe(413);

    const invalidCases: unknown[] = [
      { events: [] },
      { identity: "", session_id: "s", invocation_id: "i", model: "m", input_tokens: 1, output_tokens: 1 },
      { identity: "a", session_id: "s", model: "m", input_tokens: 1, output_tokens: 1 }, // missing invocation_id & step_index
      { identity: "a", session_id: "s", invocation_id: "i", model: "m", input_tokens: -1, output_tokens: 1 },
      { identity: "a", session_id: "s", invocation_id: "i", model: "m", input_tokens: 1, output_tokens: 200_000_000 },
      { identity: "a", session_id: "s", invocation_id: "i", model: "m", input_tokens: 1, output_tokens: 1, app: "historical-ingest" },
      { identity: "a", session_id: "s", invocation_id: "i", model: "m", input_tokens: 1, output_tokens: 1, project: "../bad/path" },
      { identity: "a", session_id: "s", invocation_id: "i", model: "m", input_tokens: 1, output_tokens: 1, timestamp: "2027-01-01T00:00:00.000Z" },
    ];
    for (const payload of invalidCases) {
      const res = await postJson(admin, AGY_TELEMETRY_USAGE_PATH, payload, TELEMETRY_TOKEN);
      expect(res.status).toBe(400);
    }
  });

  test("quota snapshot ingest populates GET /limits and GET /t3/quota and respects observed_at ordering", async () => {
    const { admin } = buildHarness();

    const snap1 = await postJson(
      admin,
      AGY_TELEMETRY_QUOTA_PATH,
      {
        identity: "direct-user-1",
        observed_at: "2026-12-23T11:55:00.000Z",
        five_hour: { utilization: 35, resets_at: "2026-12-23T16:55:00.000Z" },
        seven_day: { remaining_fraction: 0.8, resets_at: "2026-12-30T00:00:00.000Z" },
      },
      TELEMETRY_TOKEN,
    );
    expect(snap1.status).toBe(200);
    const snap1Body = (await snap1.json()) as { status: string; windows: Array<{ label: string; utilization: number; model?: string; resetsAt?: string }> };
    expect(snap1Body.status).toBe("live");
    expect(snap1Body.windows).toEqual([
      { label: "five-hour", utilization: 35, model: "Gemini", resetsAt: "2026-12-23T16:55:00.000Z" },
      { label: "seven-day", utilization: 20, model: "Gemini", resetsAt: "2026-12-30T00:00:00.000Z" },
    ]);

    // Older snapshot must NOT overwrite newer reading
    const olderSnap = await postJson(
      admin,
      AGY_TELEMETRY_QUOTA_PATH,
      {
        identity: "direct-user-1",
        observed_at: "2026-12-23T11:30:00.000Z",
        five_hour: { utilization: 99 },
      },
      TELEMETRY_TOKEN,
    );
    expect(olderSnap.status).toBe(200);

    // GET /limits?provider=gemini surfaces direct-user-1 with the newer 35% reading
    const limitsRes = await admin.fetch(
      new Request("http://localhost/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
    );
    expect(limitsRes.status).toBe(200);
    const limitsBody = (await limitsRes.json()) as { limits: Array<{ identity: string; status: string; windows: Array<{ label: string; utilization: number }> }> };
    expect(limitsBody.limits).toHaveLength(1);
    expect(limitsBody.limits[0]!.identity).toBe("direct-user-1");
    expect(limitsBody.limits[0]!.status).toBe("live");
    expect(limitsBody.limits[0]!.windows[0]!.utilization).toBe(35);

    // GET /t3/quota?provider=gemini also surfaces direct-user-1
    const t3Res = await admin.fetch(
      new Request("http://localhost/t3/quota?provider=gemini", { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
    );
    expect(t3Res.status).toBe(200);
    const t3Body = (await t3Res.json()) as { version: number; accounts: Array<{ id: string; windows: Array<{ id: string; usedPercent: number }> }> };
    expect(t3Body.version).toBe(1);
    expect(t3Body.accounts.some((a) => a.id === "direct-user-1" && a.windows[0]?.usedPercent === 35)).toBe(true);

    // Rate-limited snapshot (100%) sets status = "rate-limited"
    const fullSnap = await postJson(
      admin,
      AGY_TELEMETRY_QUOTA_PATH,
      {
        identity: "direct-user-1",
        observed_at: "2026-12-23T11:59:00.000Z",
        five_hour: { utilization: 100, resets_at: "2026-12-23T16:55:00.000Z" },
      },
      TELEMETRY_TOKEN,
    );
    expect(fullSnap.status).toBe(200);
    expect(((await fullSnap.json()) as { status: string }).status).toBe("rate-limited");

    // Invalid quota payloads return 400
    expect((await postJson(admin, AGY_TELEMETRY_QUOTA_PATH, { identity: "direct-user-1" }, TELEMETRY_TOKEN)).status).toBe(400);
    expect((await postJson(admin, AGY_TELEMETRY_QUOTA_PATH, { identity: "direct-user-1", five_hour: { utilization: 120 } }, TELEMETRY_TOKEN)).status).toBe(400);
  });

  test("parsers handle transcript.jsonl usageMetadata, PostInvocation JSON, and agy usage --json buckets", () => {
    // Gemini usageMetadata: promptTokenCount includes cachedContentTokenCount; thoughtsTokenCount adds to output
    const line = JSON.stringify({
      id: "turn-9",
      sessionId: "conv-abc",
      modelVersion: "gemini-4-neon",
      timestamp: "2026-12-23T11:50:00.000Z",
      promptText: "never stored",
      usageMetadata: {
        promptTokenCount: 5000,
        cachedContentTokenCount: 3000,
        candidatesTokenCount: 400,
        thoughtsTokenCount: 100,
      },
    });
    const ev = parseAgyTranscriptLine(line, { identity: "user-alpha", project: "org-a/repo-b" });
    expect(ev).toEqual({
      identity: "user-alpha",
      session_id: "conv-abc",
      invocation_id: "turn-9",
      model: "gemini-4-neon",
      input_tokens: 2000,
      output_tokens: 500,
      cache_read_tokens: 3000,
      cache_write_tokens: 0,
      thought_tokens: 100,
      timestamp: "2026-12-23T11:50:00.000Z",
      project: "org-a/repo-b",
    });

    // Non-usage line is ignored
    expect(parseAgyTranscriptLine(JSON.stringify({ type: "user_message", text: "hi" }), { identity: "user-alpha" })).toBeUndefined();

    // PostInvocation parser
    const parsedHook = parseAgyPostInvocationInput(
      { session_id: "conv-1", invocation_id: "inv-1", model: "gemini-helium", input_tokens: 10, output_tokens: 20 },
      { identity: "user-alpha" },
    );
    expect(parsedHook).toHaveLength(1);
    expect(parsedHook[0]!.identity).toBe("user-alpha");

    // agy usage --json groups[].buckets[] shape
    const quotaInput = parseAgyUsageQuotaJson(
      {
        groups: [
          {
            name: "Gemini",
            buckets: [
              { window: "5h", remainingFraction: 0.75, resetTime: "2026-12-23T17:00:00.000Z" },
              { window: "weekly", remainingFraction: 0.6, resetTime: "2026-12-30T00:00:00.000Z" },
            ],
          },
        ],
      },
      { identity: "user-alpha", observedAt: "2026-12-23T12:00:00.000Z" },
    );
    expect(typeof quotaInput).not.toBe("string");
    const validated = parseAgyQuotaPayload(quotaInput, { now: NOW });
    expect(typeof validated).not.toBe("string");
    if (typeof validated !== "string") {
      expect(validated.windows).toEqual([
        { label: "five-hour", utilization: 25, model: "Gemini", resetsAt: "2026-12-23T17:00:00.000Z" },
        { label: "seven-day", utilization: 40, model: "Gemini", resetsAt: "2026-12-30T00:00:00.000Z" },
      ]);
    }

    // Deterministic event key
    expect(agyEventKey("a", "s", "i")).toBe(agyEventKey("a", "s", "i"));
    expect(agyEventKey("a", "s", "i")).not.toBe(agyEventKey("a", "s", "j"));

    // Payload parser sanity
    const parsedUsage = parseAgyUsagePayload(
      { identity: "a", session_id: "s", step_index: 3, model: "gemini-4-neon", input_tokens: 5, output_tokens: 7 },
      { now: NOW },
    );
    expect(Array.isArray(parsedUsage)).toBe(true);
  });

  test("CLI helper `ais gateway agy-telemetry` posts usage (stdin & transcript_path) and quota", async () => {
    const { admin } = buildHarness();
    const out: string[] = [];
    const mockFetch = ((input: string | Request | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = url.replace("https://gateway.example.test", "http://localhost");
      return admin.fetch(new Request(rewritten, init));
    }) as typeof fetch;

    // 1. Usage via stdin PostInvocation JSON referencing a transcript.jsonl file
    const dir = await mkdtemp(join(tmpdir(), "agy-tel-test-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      await writeFile(
        transcriptPath,
        [
          JSON.stringify({ type: "meta", note: "ignored" }),
          JSON.stringify({
            id: "inv-file-1",
            model: "gemini-4-neon",
            usageMetadata: { promptTokenCount: 1500, cachedContentTokenCount: 500, candidatesTokenCount: 250, thoughtsTokenCount: 50 },
          }),
        ].join("\n"),
        "utf8",
      );

      await runAgyTelemetryCommand(
        ["usage"],
        { url: "https://gateway.example.test", token: TELEMETRY_TOKEN },
        {
          fetch: mockFetch,
          kubectl: async () => ({ code: 0, stdout: "", stderr: "" }),
          out: (l) => out.push(l),
          now: () => NOW.getTime(),
          readStdin: async () =>
            JSON.stringify({
              identity: "cli-user",
              session_id: "sess-cli",
              project: "org-a/repo-cli",
              transcript_path: transcriptPath,
            }),
        },
      );
      expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, accepted: 1, duplicates: 0 });

      // 2. Quota via stdin `agy usage --json`
      await runAgyTelemetryCommand(
        ["quota"],
        { url: "https://gateway.example.test", token: TELEMETRY_TOKEN, identity: "cli-user" },
        {
          fetch: mockFetch,
          kubectl: async () => ({ code: 0, stdout: "", stderr: "" }),
          out: (l) => out.push(l),
          now: () => NOW.getTime(),
          readStdin: async () =>
            JSON.stringify({
              groups: [{ name: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.5, resetTime: "2026-12-23T17:00:00.000Z" }] }],
            }),
        },
      );
      const quotaOut = JSON.parse(out.at(-1)!) as { ok: boolean; identity: string; windows: Array<{ utilization: number }> };
      expect(quotaOut.ok).toBe(true);
      expect(quotaOut.identity).toBe("cli-user");
      expect(quotaOut.windows[0]!.utilization).toBe(50);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
