// Fast path for `ais __acp_relay`: skip importing the CLI, sync, and session-sidecar module graphs.
if (process.argv[2] === "__acp_relay") {
  const relayArg = process.argv[3];
  if (relayArg === "--supported" || relayArg === "--supported=binary") {
    process.exit(0);
  }
  const { runAcpRelayProcess } = await import("./cli/gateway/t3-acp.ts");
  process.exit(await runAcpRelayProcess(process.argv.slice(3)));
}

const [{ runCli }, { TOOL_CONFIGS }, { runSessionSidecar, takeSidecarSpec }] = await Promise.all([
  import("./cli/dispatch.ts"),
  import("./cli/identities/resolve-tool.ts"),
  import("./shared/session-sidecar.ts"),
]);

// `ais resume` execs the real tool and re-enters this binary as the detached
// session sidecar (see shared/session-sidecar.ts); it is not a user command.
const sidecarSpec = takeSidecarSpec(process.argv, process.env);
if (sidecarSpec) {
  await runSessionSidecar(TOOL_CONFIGS[sidecarSpec.toolName], sidecarSpec).catch(() => {});
  process.exit(0);
}
await runCli(process.argv.slice(2));
