import { CliUsageError } from "../errors.ts";
import { shipperConfigFromEnv } from "../../gateway/transcripts/config.ts";
import { PgTranscriptIndex } from "../../gateway/transcripts/index-store.ts";
import { S3ObjectStore } from "../../gateway/transcripts/object-store.ts";
import { getGatewayDbRoutes, releaseGatewayDbRoutes, workloadFromEnv } from "../../gateway/pg-routes.ts";
import { migrate } from "../../gateway/pg-store.ts";
import { runShipper } from "../../gateway/transcripts/serve.ts";
import { TranscriptShipper } from "../../gateway/transcripts/shipper.ts";

/**
 * `ais gateway transcript-ship`: the transcript shipper, run as its own DaemonSet (`ais-transcript-ship`), one pod per node. Settings are in
 * the environment (docs/agents/gateway.md, "Transcript archive"). Runs until SIGTERM or SIGINT.
 */
export async function runTranscriptShipCommand(): Promise<void> {
  let cfg;
  try {
    cfg = shipperConfigFromEnv(process.env);
  } catch (err) {
    throw new CliUsageError((err as Error).message);
  }
  const log = (m: string): void => console.info(`transcript-ship: ${m}`);
  // The shipper holds no session state: every statement is a plain read or a short transaction, so it uses the transaction route.
  const dbRoute = { txUrl: cfg.databaseUrl, sessionUrl: cfg.sessionDatabaseUrl, workload: workloadFromEnv(process.env, "transcript-ship"), metricsApp: "transcript-ship" as const };
  // The start steps (migrations, the pool) run inside the loop with a back-off: a database that is down at start is retried
  // in this process and never ends it, so a dependency outage cannot make a container restart loop.
  const running = await runShipper(
    async () => {
      // The gateway replicas run the migrations too. Running them here keeps the shipper from failing when it starts first.
      await migrate(cfg.databaseUrl);
      const sql = getGatewayDbRoutes(dbRoute).tx;
      return new TranscriptShipper({
        root: cfg.root,
        node: cfg.node,
        index: new PgTranscriptIndex(sql),
        store: new S3ObjectStore(cfg.store),
        concurrency: cfg.concurrency,
        flushGapMs: cfg.flushGapSeconds * 1000,
        settleMs: cfg.settleSeconds * 1000,
        partBytes: cfg.partBytes,
        retryMs: cfg.retrySeconds * 1000,
        ...(cfg.recipient ? { recipient: cfg.recipient } : {}),
      });
    },
    cfg,
    { log },
  );
  log(`node ${cfg.node}, health and metrics on :${running.port}`);
  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
  });
  const t0 = Date.now();
  const { clean } = await running.stop();
  // Closing the pool must not delay the exit either: the pod drain waits for every container.
  await Promise.race([releaseGatewayDbRoutes(dbRoute).catch(() => undefined), new Promise((r) => setTimeout(r, 1000))]);
  log(`stopped ${clean ? "clean" : "with work abandoned"} after ${Date.now() - t0} ms`);
  // Abandoned work (an S3 call or a database call in flight) must not keep the process alive.
  process.exit(0);
}
