import { databaseMetrics } from "../pg-db-metrics.ts";
import { lowerPriority } from "./io-priority.ts";
import type { ShipperConfig } from "./config.ts";
import type { TranscriptShipper } from "./shipper.ts";

const gauge = (name: string, help: string, l: string, value: number | string): string[] => [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name}${l} ${value}`];

/**
 * Prometheus text of the shipper, labelled by node. `s` is undefined until the start steps (migrations) have worked: the
 * gauges then read zero and `ais_transcript_index_up` reads 0, so an alert can see a node that never became ready.
 * `ais_transcript_store_up` has no series until the first object store call ends.
 */
export function renderShipperMetrics(s: TranscriptShipper | undefined, node: string): string {
  const l = `{node="${node.replace(/[\\"\n]/g, "_")}"}`;
  const p = s?.progress;
  const lines = [
    ...gauge("ais_transcript_files_pending", "Transcript files with bytes not shipped yet.", l, p ? p.filesTotal - p.filesShipped : 0),
    ...gauge("ais_transcript_bytes_pending", "Transcript bytes not shipped yet.", l, p ? p.bytesTotal - p.bytesShipped : 0),
    ...gauge("ais_transcript_files_total", "Transcript files under the root.", l, p?.filesTotal ?? 0),
    ...gauge("ais_transcript_bytes_total", "Transcript bytes under the root.", l, p?.bytesTotal ?? 0),
    ...gauge("ais_transcript_files_diverged", "Files that have a newer generation after a rewrite.", l, p?.filesDiverged ?? 0),
    ...gauge("ais_transcript_last_ship_timestamp_seconds", "Unix time of the last part shipped (0 before the first).", l, s?.lastShipSeconds ?? 0),
    ...gauge("ais_transcript_last_scan_timestamp_seconds", "Unix time of the last finished scan pass (0 before the first).", l, Math.floor((s?.lastScanMs ?? 0) / 1000)),
    // No series until the first object store call has ended: a database outage at start must not read as a store outage.
    ...(s?.storeChecked ? gauge("ais_transcript_store_up", "1 when the last call to the object store worked, else 0. No series before the first store call ends. Liveness never reads it.", l, s.storeUp ? 1 : 0) : []),
    ...gauge("ais_transcript_index_up", "1 when the last call to the index database worked, else 0. Liveness never reads it.", l, s?.indexUp ? 1 : 0),
    ...gauge("ais_transcript_root_empty", "1 when the last pass found no transcript file under the root (an unmounted or empty folder).", l, s?.rootEmpty ? 1 : 0),
    "# HELP ais_transcript_ship_failures_total Files that failed to ship (store, index or read errors).",
    "# TYPE ais_transcript_ship_failures_total counter",
    `ais_transcript_ship_failures_total${l} ${s?.failuresTotal ?? 0}`,
    "# HELP ais_transcript_files_skipped_unsafe_total Files skipped by the open checks (symlink, FIFO, swapped file, path outside the root).",
    "# TYPE ais_transcript_files_skipped_unsafe_total counter",
    `ais_transcript_files_skipped_unsafe_total${l} ${s?.unsafeSkips ?? 0}`,
    "# HELP ais_transcript_files_gone_total Files that vanished between the listing and the open (deleted, moved or renamed). Normal, not unsafe.",
    "# TYPE ais_transcript_files_gone_total counter",
    `ais_transcript_files_gone_total${l} ${s?.goneSkips ?? 0}`,
  ];
  return `${lines.join("\n")}\n`;
}

export interface RunningShipper {
  port: number;
  /** Ends the loop. Resolves with `clean: false` when in flight work did not end within the deadline (the caller then exits anyway). */
  stop(): Promise<{ clean: boolean }>;
}

export interface RunOptions {
  log?: (m: string) => void;
  /** The most time `stop()` waits for in flight work (default 5000 ms). The exit never waits longer. */
  stopDeadlineMs?: number;
  /** First pause after a failed start step (default 2000 ms, doubling to 60 s). */
  startRetryMs?: number;
}

const START_STEP_TIMEOUT_MS = 90_000;
const START_RETRY_MIN_MS = 2_000;
const START_RETRY_MAX_MS = 60_000;

const withTimeout = async <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), ms)))]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * The scan loop and the HTTP side: `GET /healthz` and `GET /metrics`. `/healthz` is the liveness check and answers 503 only
 * when the loop made no progress for `stuckMinutes`. A store or database outage never fails it (see `ais_transcript_store_up`
 * and `ais_transcript_index_up`). The listener binds first, so a start step that needs retries (the migrations) keeps the
 * container alive and answering. The listener binds all interfaces, because the kubelet probes the pod address.
 *
 * `source` is a shipper, or a function that builds it (it runs the migrations and may fail: it is retried here, with a
 * back-off, and never ends the process).
 */
export async function runShipper(source: TranscriptShipper | (() => Promise<TranscriptShipper>), cfg: ShipperConfig, opts: RunOptions = {}): Promise<RunningShipper> {
  const log = opts.log ?? ((m: string) => console.info(`transcript-ship: ${m}`));
  const prio = lowerPriority();
  log(`low priority: nice ${prio.nice ? "set" : "not set"}, io priority ${prio.ioprio ? "set" : "not set"}`);
  const stuckMs = cfg.stuckMinutes * 60_000;
  let shipper: TranscriptShipper | undefined = typeof source === "function" ? undefined : source;
  let startBeat = Date.now();
  const server = Bun.serve({
    port: cfg.healthPort,
    hostname: "0.0.0.0",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") {
        const reasons = shipper ? shipper.health(stuckMs).reasons : Date.now() - startBeat > stuckMs ? ["the start steps made no progress"] : [];
        return new Response(reasons.length === 0 ? "ok\n" : `unhealthy: ${reasons.join("; ")}\n`, { status: reasons.length === 0 ? 200 : 503 });
      }
      if (path === "/metrics") return new Response(`${renderShipperMetrics(shipper, cfg.node).replace(/\n*$/, "\n")}${databaseMetrics.render().join("\n")}\n`, { headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } });
      return new Response("not found\n", { status: 404 });
    },
  });
  let stopped = false;
  let wake: (() => void) | undefined;
  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  const loop = (async () => {
    let startDelay = opts.startRetryMs ?? START_RETRY_MIN_MS;
    while (!stopped) {
      if (!shipper && typeof source === "function") {
        startBeat = Date.now();
        try {
          const built = await withTimeout(source(), START_STEP_TIMEOUT_MS);
          shipper = built;
          if (stopped) built.requestStop();
        } catch (err) {
          // A dependency that is down at start (the database) is retried here, never by a container restart.
          log(`start step failed (${(err as Error).name}); retrying in ${Math.round(startDelay / 1000)} s`);
          await sleep(startDelay);
          startDelay = Math.min(startDelay * 2, Math.max(START_RETRY_MAX_MS, startDelay));
        }
        continue;
      }
      const s = shipper!;
      try {
        const r = await s.scanOnce();
        if (r.shippedParts > 0 || r.failures > 0) log(`pass: ${r.shippedParts} parts, ${r.shippedBytes} bytes, ${r.failures} failures; ${r.filesShipped} of ${r.filesTotal} files shipped`);
        if (s.rootEmpty) log("the root holds no transcript file (an unmounted or empty folder?)");
      } catch (err) {
        s.failuresTotal += 1;
        log(`pass failed: ${(err as Error).name}`);
      }
      if (!stopped) await sleep(cfg.scanSeconds * 1000);
    }
  })();
  return {
    port: server.port ?? cfg.healthPort,
    async stop() {
      stopped = true;
      shipper?.requestStop();
      wake?.();
      server.stop(true);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), opts.stopDeadlineMs ?? 5000)));
      const clean = await Promise.race([loop.then(() => true, () => true), deadline]);
      if (timer) clearTimeout(timer);
      return { clean };
    },
  };
}
