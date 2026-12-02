import { describe, expect, test } from "bun:test";
import { nativeManifestParts, reportEntriesFromMessages } from "../../../src/cli/usage/retained-sessions.ts";
import { providerReportsFromTokscale, type UsageTarget } from "../../../src/cli/usage/run.ts";
import { NO_MODEL_LABEL } from "../../../src/shared/model-id.ts";
import type { TokscaleEntry, TokscaleReport } from "../../../src/cli/usage/tokscale.ts";

const JUNK = ["<synthetic>", "", "unknown"];
const tokens = (input: number, output: number) => ({ input, output, cache_read: 0, cache_write: 0, reasoning: 0 });
const message = (model: string | undefined, input: number, output: number, cost: number) => ({
  client: "claude", ...(model === undefined ? {} : { model_id: model }), provider_id: "anthropic", tokens: tokens(input, output), cost, message_count: 1,
});
const sum = (entries: TokscaleEntry[], key: "input" | "output" | "cost" | "messageCount") => entries.reduce((s, e) => s + e[key], 0);

describe("junk model ids in usage", () => {
  test("reportEntriesFromMessages keeps tokens, hides junk ids", () => {
    const messages = [
      message("claude-opus-5", 10, 5, 1),
      message("<synthetic>", 3, 2, 0.25),
      message("", 4, 1, 0),
      message(undefined, 0, 0, 0),
      message("unknown", 0, 0, 0),
    ];
    const entries = reportEntriesFromMessages(messages, "claude");
    expect(entries.map((e) => e.model)).toEqual(["claude-opus-5", NO_MODEL_LABEL]);
    expect(sum(entries, "input")).toBe(17);
    expect(sum(entries, "output")).toBe(8);
    expect(sum(entries, "cost")).toBeCloseTo(1.25);
    // The label row has tokens, so it keeps all its messages.
    expect(sum(entries, "messageCount")).toBe(5);
  });

  test("a junk row without tokens or cost goes away", () => {
    expect(reportEntriesFromMessages([message("<synthetic>", 0, 0, 0)], "claude")).toEqual([]);
  });

  test("retained manifest entries fold junk ids and keep the integrity checks", () => {
    const sha = "a".repeat(64);
    const raw = (model: string, input: number) => ({ client: "claude", model, provider: "anthropic", input, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost: 0.5 });
    const manifest = { generatedAt: "2026-12-01T00:00:00.000Z", messagesSha256: sha, segments: [{ sha256: sha, bytes: 2, messages: 1 }], hourly: [] };
    const envelope = {
      exportSegmentCount: 0,
      exportMessagesSha256: sha,
      exportHourly: [],
      retainedSessions: [{
        sessionId: "session-1", sha256: sha, bytes: 2, messages: 1, retainedAt: "2026-12-01T00:00:00.000Z", hourly: [],
        entries: JUNK.map((model, i) => raw(model, i + 1)).concat([raw("claude-opus-5", 10)]),
      }],
    };
    const [session] = nativeManifestParts(envelope, manifest).retained;
    expect(session!.entries.map((e) => e.model)).toEqual([NO_MODEL_LABEL, "claude-opus-5"]);
    expect(sum(session!.entries, "input")).toBe(16);
    expect(sum(session!.entries, "cost")).toBeCloseTo(2);
    // The integrity check on the retained list still fails for a mismatched count.
    expect(() => nativeManifestParts({ ...envelope, exportSegmentCount: 1 }, manifest)).toThrow("invalid-native-batch");
  });

  test("tokscale report mapping folds junk ids and keeps report totals", () => {
    const target = { toolName: "claude", identity: { name: "acme", label: "acme", configDir: "" } } as unknown as UsageTarget;
    const entry = (model: string, input: number, cost: number): TokscaleEntry => ({ client: "claude", model, provider: "anthropic", input, output: input === 0 && cost === 0 ? 0 : 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost });
    const entries = [entry("claude-opus-5", 10, 1), entry("<synthetic>", 4, 0.5), entry("unknown", 0, 0), entry("", 1, 0)];
    const report: TokscaleReport = { entries, totalInput: 15, totalOutput: 8, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 4, totalCost: 1.5 };
    const results = providerReportsFromTokscale(target, report);
    const mapped = results.flatMap((r) => r.report!.entries);
    expect(mapped.map((e) => e.model)).toEqual(["claude-opus-5", NO_MODEL_LABEL]);
    expect(sum(mapped, "input")).toBe(report.totalInput);
    expect(results[0]!.report!.totalInput).toBe(15);
    expect(results[0]!.report!.totalOutput).toBe(8);
    expect(results[0]!.report!.totalCost).toBe(1.5);
    expect(sum(mapped, "cost")).toBeCloseTo(1.5);
  });
});
