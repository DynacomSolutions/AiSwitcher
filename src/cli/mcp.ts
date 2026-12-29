import pkg from "../../package.json" with { type: "json" };
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_CONFIG_PATH, loadGatewayConfig } from "../mcp-gateway/config.ts";
import { createMomentoOutageStamp } from "../mcp-gateway/outage-stamp.ts";
import { createGatewayServer } from "../mcp-gateway/server.ts";
import { DEFAULT_CONNECT_TIMEOUT_MS, sdkConnector, UpstreamPool } from "../mcp-gateway/upstreams.ts";
import { CliUsageError } from "./errors.ts";

/**
 * `ais mcp gateway [--config=<path>]`: the AIS MCP gateway on stdio (docs/agents/mcp-gateway.md). Stdout carries JSON-RPC
 * only. Config problems go to stderr and to `tool_servers`, and never stop the server, so the client always starts.
 */
export async function runMcpCommand(rest: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [sub] = rest;
  if (sub !== "gateway") throw new CliUsageError("Usage: ais mcp gateway [--config=<path>]");
  const path = typeof flags.config === "string" && flags.config !== "" ? flags.config : DEFAULT_CONFIG_PATH();
  const config = await loadGatewayConfig(path);
  for (const error of config.errors) process.stderr.write(`ais mcp gateway: ${error}\n`);
  const pool = new UpstreamPool(config.upstreams, sdkConnector, DEFAULT_CONNECT_TIMEOUT_MS, {
    outageStamp: createMomentoOutageStamp(process.env),
  });
  const server = createGatewayServer(pool, pkg.version, config.errors);
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
    server.onclose = () => resolve();
  });
  let shuttingDown = false;
  const onSignal = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.close().catch(() => undefined).finally(resolveClosed);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await server.connect(new StdioServerTransport());
    await closed;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await pool.close();
  }
}
