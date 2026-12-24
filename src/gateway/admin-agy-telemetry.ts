import type { Hono } from "hono";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import {
  AGY_TELEMETRY_MAX_BODY_BYTES,
  AGY_TELEMETRY_QUOTA_PATH,
  AGY_TELEMETRY_USAGE_PATH,
  agyEventKey,
  parseAgyQuotaPayload,
  parseAgyUsagePayload,
  quotaSnapshotToPoolUsage,
} from "./agy-telemetry.ts";
import type { GatewayMetrics } from "./metrics.ts";
import type { GatewayStore } from "./store.ts";
import type { AgyTelemetryStoreEntry, UsageRow } from "./types.ts";
import { estimateCostWarn } from "./usage.ts";

export interface AgyTelemetryAdminDeps {
  store: GatewayStore;
  now(): Date;
  canonical?(provider: "gemini", identity: string): Promise<string>;
  publishQuota?(identity: string, reading: PoolUsage, observedAtMs: number): Promise<void>;
  metrics?: Pick<GatewayMetrics, "request">;
  err(status: 400 | 404 | 413 | 503, message: string): Response;
}

async function readBoundedJson(req: Request, maxBytes: number): Promise<{ ok: true; json: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const lenHeader = req.headers.get("content-length");
  if (lenHeader !== null) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, status: 413, error: `request body exceeds ${maxBytes} bytes` };
    }
  }
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    return { ok: false, status: 413, error: `request body exceeds ${maxBytes} bytes` };
  }
  try {
    return { ok: true, json: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { ok: false, status: 400, error: "invalid JSON body" };
  }
}

/**
 * Registers out-of-band `agy` telemetry and quota snapshot ingest routes on the admin app:
 * - `POST /telemetry/agy/usage`: idempotent usage ingest into `gateway_usage` + Prometheus metrics
 * - `POST /telemetry/agy/quota`: low-frequency `agy usage --json` quota snapshot ingest into shared Gemini readings
 */
export function registerAgyTelemetryAdmin(hono: Hono, deps: AgyTelemetryAdminDeps): void {
  hono.post(AGY_TELEMETRY_USAGE_PATH, async (c) => {
    const body = await readBoundedJson(c.req.raw, AGY_TELEMETRY_MAX_BODY_BYTES);
    if (!body.ok) return deps.err(body.status, body.error);

    const parsed = parseAgyUsagePayload(body.json, {
      now: deps.now(),
      headerProject: c.req.header("x-ais-project") ?? undefined,
    });
    if (typeof parsed === "string") return deps.err(400, parsed);

    const entries: AgyTelemetryStoreEntry[] = [];
    const byKey = new Map<string, UsageRow>();

    for (const ev of parsed) {
      const identity = (await deps.canonical?.("gemini", ev.identity).catch(() => ev.identity)) ?? ev.identity;
      const eventKey = agyEventKey(identity, ev.sessionId, ev.invocationId);
      const estCostUsd = estimateCostWarn("gemini", {
        model: ev.model,
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
        cacheReadTokens: ev.cacheReadTokens,
        cacheWriteTokens: ev.cacheWriteTokens,
        ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
      });
      const row: UsageRow = {
        ts: ev.timestamp,
        app: ev.app,
        provider: "gemini",
        identity,
        model: ev.model,
        requestedModel: ev.requestedModel,
        thoughtLevel: ev.thoughtLevel,
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
        ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
        cacheReadTokens: ev.cacheReadTokens,
        cacheWriteTokens: ev.cacheWriteTokens,
        ...(estCostUsd !== undefined ? { estCostUsd } : {}),
        status: ev.status,
        httpStatus: ev.httpStatus,
        latencyMs: ev.latencyMs,
        streamed: ev.streamed,
        sessionKey: ev.sessionId,
        client: ev.client,
        ...(ev.project ? { project: ev.project } : {}),
        ...(ev.stopReason ? { stopReason: ev.stopReason } : {}),
        ...(ev.toolCalls !== undefined ? { toolCalls: ev.toolCalls } : {}),
        ...(ev.toolNames ? { toolNames: ev.toolNames } : {}),
        ...(ev.toolErrors !== undefined ? { toolErrors: ev.toolErrors } : {}),
        routeKind: "model",
        attemptKey: eventKey,
      };
      entries.push({
        eventKey,
        identity,
        sessionId: ev.sessionId,
        invocationId: ev.invocationId,
        row,
      });
      if (!byKey.has(eventKey)) byKey.set(eventKey, row);
    }

    const result = await deps.store.ingestAgyTelemetry(entries);

    // Increment Prometheus counters ONLY for newly accepted (non-duplicate) events.
    for (const key of result.acceptedKeys) {
      const row = byKey.get(key);
      if (!row) continue;
      deps.metrics?.request({
        app: row.app,
        provider: row.provider,
        identity: row.identity,
        status: row.status,
        httpStatus: row.httpStatus,
        latencyMs: row.latencyMs,
        model: row.model,
        ...(row.thoughtLevel !== undefined ? { thoughtLevel: row.thoughtLevel } : {}),
        ...(row.toolCalls !== undefined ? { toolCalls: row.toolCalls } : {}),
        ...(row.toolErrors !== undefined ? { toolErrors: row.toolErrors } : {}),
        tokens: {
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
        },
      });
    }

    return c.json({ ok: true, accepted: result.accepted, duplicates: result.duplicates }, 200, { "cache-control": "no-store" });
  });

  hono.post(AGY_TELEMETRY_QUOTA_PATH, async (c) => {
    if (!deps.publishQuota) return deps.err(404, "quota snapshot ingest is not available");
    const body = await readBoundedJson(c.req.raw, AGY_TELEMETRY_MAX_BODY_BYTES);
    if (!body.ok) return deps.err(body.status, body.error);

    const snap = parseAgyQuotaPayload(body.json, { now: deps.now() });
    if (typeof snap === "string") return deps.err(400, snap);

    const identity = (await deps.canonical?.("gemini", snap.identity).catch(() => snap.identity)) ?? snap.identity;
    const reading = quotaSnapshotToPoolUsage(snap);
    await deps.publishQuota(identity, reading, snap.observedAtMs);

    return c.json(
      {
        ok: true,
        identity,
        observedAt: snap.observedAt,
        status: reading.status,
        windows: reading.windows,
      },
      200,
      { "cache-control": "no-store" },
    );
  });
}
