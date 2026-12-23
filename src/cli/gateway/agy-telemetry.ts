import { readFile } from "node:fs/promises";
import {
  AGY_TELEMETRY_DEFAULT_TIMEOUT_MS,
  AGY_TELEMETRY_TOKEN_ENV,
  parseAgyPostInvocationInput,
  parseAgyTranscriptLine,
  parseAgyUsageQuotaJson,
  postAgyQuotaSnapshot,
  postAgyTelemetryUsage,
  type AgyUsageEventInput,
} from "../../gateway/agy-telemetry.ts";
import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import type { GatewayCliDeps } from "./apps.ts";
import { defaultSecretsPath, readSecretsKey } from "./secrets-file.ts";

/**
 * `ais gateway agy-telemetry usage|quota`: thin, fast helper for `agy`'s `PostInvocation`
 * hook and low-frequency `agy usage --json` quota snapshots.
 *
 * Usage:
 *   ais gateway agy-telemetry usage [--identity=<id>] [--session=<id>] [--project=<org/repo>]
 *     [--transcript=<path>] [--url=<admin-url>] [--token=<token>] [--timeout-ms=<ms>] [--quiet]
 *   ais gateway agy-telemetry quota --identity=<id> [--file=<path>]
 *     [--url=<admin-url>] [--token=<token>] [--timeout-ms=<ms>] [--quiet]
 */

export interface AgyTelemetryCliDeps extends GatewayCliDeps {
  readStdin?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

async function defaultReadStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveEndpoint(
  flags: ParsedArgs["flags"],
  deps: AgyTelemetryCliDeps,
): Promise<{ url: string; token: string; timeoutMs: number }> {
  const env = deps.env ?? process.env;
  const secretsPath = deps.secretsPath ?? defaultSecretsPath();

  const url =
    stringFlag(flags, "url")?.trim() ||
    env.AIS_GATEWAY_TELEMETRY_URL?.trim() ||
    env.AIS_GATEWAY_ADMIN_URL?.trim() ||
    (await readSecretsKey("AIS_GATEWAY_ADMIN_URL", secretsPath))?.trim();
  if (!url) {
    throw new CliUsageError("gateway admin URL is required (--url, AIS_GATEWAY_TELEMETRY_URL, or AIS_GATEWAY_ADMIN_URL)");
  }

  const token =
    stringFlag(flags, "token")?.trim() ||
    env[AGY_TELEMETRY_TOKEN_ENV]?.trim() ||
    env.AIS_GATEWAY_ADMIN_TOKEN?.trim() ||
    (await readSecretsKey(AGY_TELEMETRY_TOKEN_ENV, secretsPath))?.trim() ||
    (await readSecretsKey("AIS_GATEWAY_ADMIN_TOKEN", secretsPath))?.trim();
  if (!token) {
    throw new CliUsageError(`gateway token is required (--token, ${AGY_TELEMETRY_TOKEN_ENV}, or AIS_GATEWAY_ADMIN_TOKEN)`);
  }

  const rawTimeout = stringFlag(flags, "timeout-ms");
  let timeoutMs = AGY_TELEMETRY_DEFAULT_TIMEOUT_MS;
  if (rawTimeout !== undefined && rawTimeout !== "") {
    const parsed = Number(rawTimeout);
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 30_000) {
      throw new CliUsageError("--timeout-ms must be an integer from 100 to 30000");
    }
    timeoutMs = parsed;
  }

  return { url, token, timeoutMs };
}

function parseTranscriptText(
  text: string,
  defaults: { identity: string; sessionId?: string; project?: string },
): AgyUsageEventInput[] {
  const events: AgyUsageEventInput[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const ev = parseAgyTranscriptLine(lines[i]!, { ...defaults, stepIndex: i });
    if (ev) events.push(ev);
  }
  return events;
}

export async function runAgyTelemetryCommand(
  args: string[],
  flags: ParsedArgs["flags"],
  deps: AgyTelemetryCliDeps,
): Promise<void> {
  const mode = args[0];
  if (mode !== "usage" && mode !== "quota") {
    throw new CliUsageError("Usage: ais gateway agy-telemetry usage|quota [flags]");
  }
  const quiet = boolFlag(flags, "quiet");
  const { url, token, timeoutMs } = await resolveEndpoint(flags, deps);
  const readStdin = deps.readStdin ?? defaultReadStdin;

  if (mode === "usage") {
    const identity = stringFlag(flags, "identity")?.trim() || (deps.env ?? process.env).AIS_AGY_IDENTITY?.trim();
    const sessionId = stringFlag(flags, "session")?.trim() || (deps.env ?? process.env).AIS_AGY_SESSION_ID?.trim();
    const project = stringFlag(flags, "project")?.trim() || (deps.env ?? process.env).AIS_PROJECT?.trim();
    const transcriptPath = stringFlag(flags, "transcript")?.trim();

    let events: AgyUsageEventInput[] = [];
    if (transcriptPath) {
      if (!identity) throw new CliUsageError("--identity (or AIS_AGY_IDENTITY) is required with --transcript");
      const text = await readFile(transcriptPath, "utf8");
      events = parseTranscriptText(text, { identity, ...(sessionId ? { sessionId } : {}), ...(project ? { project } : {}) });
    } else {
      const rawText = (await readStdin()).trim();
      if (!rawText) {
        if (!quiet) deps.out("agy-telemetry: no input on stdin; nothing sent");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        // Fallback: treat stdin as JSONL transcript lines.
        if (!identity) throw new CliUsageError("stdin is not a JSON object; pass --identity to parse JSONL lines");
        events = parseTranscriptText(rawText, { identity, ...(sessionId ? { sessionId } : {}), ...(project ? { project } : {}) });
      }
      if (parsed !== undefined) {
        // If PostInvocation hook JSON names a `transcript_path` without inline token counts, parse that file.
        events = parseAgyPostInvocationInput(parsed, {
          ...(identity ? { identity } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(project ? { project } : {}),
        });
        if (events.length === 0 && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          const hookTranscript = typeof rec.transcript_path === "string" ? rec.transcript_path : typeof rec.transcriptPath === "string" ? rec.transcriptPath : undefined;
          const hookIdentity = (typeof rec.identity === "string" ? rec.identity.trim() : undefined) || identity;
          const hookSession = (typeof rec.session_id === "string" ? rec.session_id.trim() : typeof rec.sessionId === "string" ? rec.sessionId.trim() : undefined) || sessionId;
          const hookProject = (typeof rec.project === "string" ? rec.project.trim() : undefined) || project;
          if (hookTranscript && hookIdentity) {
            const text = await readFile(hookTranscript, "utf8");
            events = parseTranscriptText(text, {
              identity: hookIdentity,
              ...(hookSession ? { sessionId: hookSession } : {}),
              ...(hookProject ? { project: hookProject } : {}),
            });
          }
        }
      }
    }

    if (events.length === 0) {
      if (!quiet) deps.out("agy-telemetry: no billable usage events found");
      return;
    }

    const res = await postAgyTelemetryUsage({
      url,
      token,
      events,
      ...(project ? { project } : {}),
      fetch: deps.fetch,
      timeoutMs,
    });
    if (!res.ok) throw new Error(`agy-telemetry usage ingest failed (${res.status}): ${res.error ?? "unknown error"}`);
    if (!quiet) deps.out(JSON.stringify(res.body));
    return;
  }

  // mode === "quota"
  const identity = stringFlag(flags, "identity")?.trim() || (deps.env ?? process.env).AIS_AGY_IDENTITY?.trim();
  if (!identity) throw new CliUsageError("--identity (or AIS_AGY_IDENTITY) is required for quota ingest");
  const filePath = stringFlag(flags, "file")?.trim();
  const rawText = filePath ? await readFile(filePath, "utf8") : await readStdin();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CliUsageError("quota input must be valid JSON (from `agy usage --json`)");
  }
  const snapshot = parseAgyUsageQuotaJson(parsed, { identity });
  if (typeof snapshot === "string") throw new CliUsageError(snapshot);

  const res = await postAgyQuotaSnapshot({
    url,
    token,
    snapshot,
    fetch: deps.fetch,
    timeoutMs,
  });
  if (!res.ok) throw new Error(`agy-telemetry quota ingest failed (${res.status}): ${res.error ?? "unknown error"}`);
  if (!quiet) deps.out(JSON.stringify(res.body));
}
