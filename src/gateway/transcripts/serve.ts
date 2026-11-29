import { lowerPriority } from "./io-priority.ts";
import type { ShipperConfig } from "./config.ts";
import type { TranscriptShipper } from "./shipper.ts";

/** Prometheus text of the shipper, labelled by node. */
export function renderShipperMetrics(s: TranscriptShipper, node: string): string {
  const l = `{node="${node.replace(/[\\"\n]/g, "_")}"}`;
  const p = s.progress;
  const lines = [
    "# HELP ais_transcript_files_pending Transcript files with bytes not shipped yet.",
    "# TYPE ais_transcript_files_pending gauge",
    `ais_transcript_files_pending${l} ${p ? p.filesTotal - p.filesShipped : 0}`,
    "# HELP ais_transcript_bytes_pending Transcript bytes not shipped yet.",
    "# TYPE ais_transcript_bytes_pending gauge",
    `ais_transcript_bytes_pending${l} ${p ? p.bytesTotal - p.bytesShipped : 0}`,
    "# HELP ais_transcript_files_total Transcript files under the root.",
    "# TYPE ais_transcript_files_total gauge",
    `ais_transcript_files_total${l} ${p?.filesTotal ?? 0}`,
    "# HELP ais_transcript_bytes_total Transcript bytes under the root.",
    "# TYPE ais_transcript_bytes_total gauge",
    `ais_transcript_bytes_total${l} ${p?.bytesTotal ?? 0}`,
    "# HELP ais_transcript_files_diverged Files that have a newer generation after a rewrite.",
    "# TYPE ais_transcript_files_diverged gauge",
    `ais_transcript_files_diverged${l} ${p?.filesDiverged ?? 0}`,
    "# HELP ais_transcript_last_ship_timestamp_seconds Unix time of the last part shipped (0 before the first).",
    "# TYPE ais_transcript_last_ship_timestamp_seconds gauge",
    `ais_transcript_last_ship_timestamp_seconds${l} ${s.lastShipSeconds}`,
    "# HELP ais_transcript_last_scan_timestamp_seconds Unix time of the last finished scan pass (0 before the first).",
    "# TYPE ais_transcript_last_scan_timestamp_seconds gauge",
    `ais_transcript_last_scan_timestamp_seconds${l} ${Math.floor(s.lastScanMs / 1000)}`,
    "# HELP ais_transcript_ship_failures_total Files that failed to ship (store, index or read errors).",
    "# TYPE ais_transcript_ship_failures_total counter",
    `ais_transcript_ship_failures_total${l} ${s.failuresTotal}`,
  ];
  return `${lines.join("\n")}\n`;
}

export interface RunningShipper {
  port: number;
  stop(): Promise<void>;
}

/**
 * The scan loop and the HTTP side: `GET /healthz` (200 or 503 with the reasons) and `GET /metrics`. The health check fails
 * when the loop made no progress, or the store or the index failed for too long. The listener binds all interfaces, because
 * the kubelet probes the pod address.
 */
export async function runShipper(shipper: TranscriptShipper, cfg: ShipperConfig, log: (m: string) => void = (m) => console.info(`transcript-ship: ${m}`)): Promise<RunningShipper> {
  const prio = lowerPriority();
  log(`low priority: nice ${prio.nice ? "set" : "not set"}, io priority ${prio.ioprio ? "set" : "not set"}`);
  const stuckMs = cfg.stuckMinutes * 60_000;
  const unreachableMs = cfg.unreachableMinutes * 60_000;
  const server = Bun.serve({
    port: cfg.healthPort,
    hostname: "0.0.0.0",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        const h = shipper.health(stuckMs, unreachableMs);
        return new Response(h.ok ? "ok\n" : `unhealthy: ${h.reasons.join("; ")}\n`, { status: h.ok ? 200 : 503 });
      }
      if (path === "/metrics") return new Response(renderShipperMetrics(shipper, cfg.node), { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
      return new Response("not found\n", { status: 404 });
    },
  });
  let stopped = false;
  let wake: (() => void) | undefined;
  const loop = (async () => {
    while (!stopped) {
      try {
        const r = await shipper.scanOnce();
        if (r.shippedParts > 0 || r.failures > 0) log(`pass: ${r.shippedParts} parts, ${r.shippedBytes} bytes, ${r.failures} failures; ${r.filesShipped} of ${r.filesTotal} files shipped`);
      } catch (err) {
        shipper.failuresTotal += 1;
        log(`pass failed: ${(err as Error).name}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, cfg.scanSeconds * 1000);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  })();
  return {
    port: server.port ?? cfg.healthPort,
    async stop() {
      stopped = true;
      wake?.();
      server.stop(true);
      await loop;
    },
  };
}
