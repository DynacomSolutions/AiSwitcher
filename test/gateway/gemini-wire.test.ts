import { describe, expect, test } from "bun:test";
import { unwrapJsonText, unwrapSseStream } from "../../src/gateway/gemini-wire.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { projectOf, rig } from "./helpers/gemini-rig.ts";

describe("gemini-wire unwrapJsonText", () => {
  test("cleans array-wrapped error frames via cleanPublicError", () => {
    const project = projectOf("a");
    const dirty = [
      {
        error: {
          code: 400,
          message: `Request contains an invalid argument in projects/${project} for user@example.invalid see https://accounts.example.invalid/x`,
          status: "INVALID_ARGUMENT",
          details: [
            { "@type": "type.googleapis.com/google.rpc.Help", links: [{ url: "https://accounts.example.invalid/help" }] },
          ],
        },
      },
    ];
    const out = unwrapJsonText(JSON.stringify(dirty), project);
    for (const secret of [project, "user@example.invalid", "accounts.example.invalid"]) {
      expect(out).not.toContain(secret);
    }
    const parsed = JSON.parse(out) as Array<{ error: { code: number; status: string; message: string; details?: unknown[] } }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.error.code).toBe(400);
    expect(parsed[0]!.error.status).toBe("INVALID_ARGUMENT");
    expect(parsed[0]!.error.message).toContain("Request contains an invalid argument");
    expect(parsed[0]!.error.details).toBeUndefined();
  });

  test("unwraps array-wrapped response objects and leaves plain arrays unchanged", () => {
    expect(unwrapJsonText('[{"response":{"a":1},"traceId":"t"},{"b":2}]')).toBe('[{"a":1},{"b":2}]');
    expect(unwrapJsonText('[{"a":1}]')).toBe('[{"a":1}]');
    expect(unwrapJsonText("[1,2]")).toBe("[1,2]");
  });

  test("unwrapSseStream cleans array-wrapped SSE error frames", async () => {
    const project = projectOf("a");
    const raw =
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}}\n\n' +
      `data: [{"error":{"code":400,"message":"Invalid argument in projects/${project}","status":"INVALID_ARGUMENT"}}]\n\n`;
    const out = await new Response(unwrapSseStream(new Response(raw).body!, { project })).text();
    expect(out).not.toContain(project);
    expect(out).toContain('"status":"INVALID_ARGUMENT"');
    expect(out).toContain('"code":400');
  });
});

describe("gemini in-stream error observability", () => {
  const usageChunk =
    'data: {"response":{"modelVersion":"gemini-synthetic-1","candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":1534}}}\n\n';

  for (const [label, trailingError] of [
    [
      "array-wrapped SSE error frame",
      'data: [{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}]\n\n',
    ],
    [
      "bare JSON object error line",
      '{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}\n',
    ],
    [
      "bare JSON array error line",
      '[{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}]\n',
    ],
  ] as const) {
    test(`${label} after valid usage chunks fires stream_error log and metric`, async () => {
      const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
      const wire = usageChunk + trailingError;
      const r = await rig(() => new Response(wire, { status: 200, headers: { "content-type": "text/event-stream" } }), {
        extraDeps: { metrics },
      });
      const res = await r.call("gemini-synthetic-1", '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}', "streamGenerateContent");
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(wire);

      const streamErrorLogs = r.logs.filter((l) => l.event === "stream_error");
      expect(streamErrorLogs).toHaveLength(1);
      expect(streamErrorLogs[0]).toMatchObject({ upstream: "gemini", http: 200, type: "error", code: "400" });
      expect(streamErrorLogs[0]).not.toHaveProperty("message");

      const rendered = metrics.render();
      expect(rendered).toContain('ais_gateway_stream_errors_total{app="gem",provider="gemini",event="error",error_type="none"} 1');

      const rows = await r.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "stream_error", httpStatus: 200, inputTokens: 100, outputTokens: 1534 });
    });
  }
});
