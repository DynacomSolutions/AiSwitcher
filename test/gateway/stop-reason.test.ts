import { describe, expect, test } from "bun:test";
import { isAbnormalStopReason, PrometheusMetrics } from "../../src/gateway/metrics.ts";

describe("gateway stopReason observability", () => {
  test("isAbnormalStopReason classifies normal vs abnormal finish reasons across providers", () => {
    for (const normal of [undefined, "", "STOP", "stop", "end_turn", "tool_use", "tool_calls", "stop_sequence", "function_call", "completed"]) {
      expect(isAbnormalStopReason(normal)).toBe(false);
    }
    for (const abnormal of ["STOP_REASON_ERROR", "MAX_TOKENS", "SAFETY", "RECITATION", "MALFORMED_FUNCTION_CALL", "length", "content_filter"]) {
      expect(isAbnormalStopReason(abnormal)).toBe(true);
    }
  });

  test("PrometheusMetrics.stopReason increments with normalised labels and bounds cardinality", () => {
    const gauges = { ledgerDepth: () => 0, ledgerDropped: () => 0, activeRequests: () => 0, activeSessions: () => 0 };
    const metrics = new PrometheusMetrics(gauges);
    metrics.stopReason({ provider: "gemini", reason: "STOP_REASON_ERROR" });
    metrics.stopReason({ provider: "gemini", reason: "STOP_REASON_ERROR" });
    metrics.stopReason({ provider: "anthropic", reason: "max_tokens" });
    metrics.stopReason({ provider: "openai", reason: "bad value with spaces!" });

    const out = metrics.render();
    expect(out).toContain('ais_gateway_stop_reasons_total{provider="-",reason="none"} 0');
    expect(out).toContain('ais_gateway_stop_reasons_total{provider="gemini",reason="stop_reason_error"} 2');
    expect(out).toContain('ais_gateway_stop_reasons_total{provider="anthropic",reason="max_tokens"} 1');
    expect(out).toContain('ais_gateway_stop_reasons_total{provider="openai",reason="other"} 1');

    // Fill past the 40 distinct label cap and verify overflow collapses to "other".
    const bounded = new PrometheusMetrics(gauges);
    for (let i = 0; i < 45; i++) {
      bounded.stopReason({ provider: "gemini", reason: `custom_reason_${i}` });
    }
    const boundedOut = bounded.render();
    const lines = boundedOut.split("\n").filter((l) => l.startsWith('ais_gateway_stop_reasons_total{provider="gemini",'));
    expect(lines.some((l) => l.includes('reason="other"') && l.endsWith(" 5"))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(41);
  });
});
