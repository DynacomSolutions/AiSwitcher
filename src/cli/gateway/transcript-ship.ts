import { CliUsageError } from "../errors.ts";
import { shipperConfigFromEnv } from "../../gateway/transcripts/config.ts";
import { PgTranscriptIndex } from "../../gateway/transcripts/index-store.ts";
import { S3ObjectStore } from "../../gateway/transcripts/object-store.ts";
import { releaseGatewaySql, getGatewaySql } from "../../gateway/pg-pool.ts";
import { migrate } from "../../gateway/pg-store.ts";
import { runShipper } from "../../gateway/transcripts/serve.ts";
import { TranscriptShipper } from "../../gateway/transcripts/shipper.ts";

/**
 * `ais gateway transcript-ship`: the transcript shipper, run as an extra container of the node DaemonSet. Settings are in
 * the environment (docs/agents/gateway.md, "Transcript archive"). Runs until SIGTERM or SIGINT.
 */
export async function runTranscriptShipCommand(): Promise<void> {
  let cfg;
  try {
    cfg = shipperConfigFromEnv(process.env);
  } catch (err) {
    throw new CliUsageError((err as Error).message);
  }
  // The gateway replicas run the migrations too. Running them here keeps the shipper from failing when it starts first.
  await migrate(cfg.databaseUrl);
  const sql = getGatewaySql(cfg.databaseUrl);
  const shipper = new TranscriptShipper({
    root: cfg.root,
    node: cfg.node,
    index: new PgTranscriptIndex(sql),
    store: new S3ObjectStore(cfg.store),
    concurrency: cfg.concurrency,
    flushGapMs: cfg.flushGapSeconds * 1000,
    settleMs: cfg.settleSeconds * 1000,
    partBytes: cfg.partBytes,
    retryMs: cfg.retrySeconds * 1000,
  });
  const running = await runShipper(shipper, cfg);
  console.info(`transcript-ship: node ${cfg.node}, health and metrics on :${running.port}`);
  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
  });
  await running.stop();
  await releaseGatewaySql(cfg.databaseUrl);
}
