import { readFile } from "node:fs/promises";
import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";

type ParsedFlags = ParsedArgs["flags"];
import { bold, cyan, dim } from "../colors.ts";
import { CliUsageError } from "../errors.ts";
import { readSecretsKey } from "../gateway/secrets-file.ts";
import { pidAlive, readServerState, type ConsoleServerState } from "../../server/state.ts";
import type { VoiceAgentProviderId, VoiceAgentRecord } from "../../server/voice-agents-store.ts";

export interface AgentsCliDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  readState?: () => Promise<ConsoleServerState | undefined>;
  readSecret?: (key: string) => Promise<string | undefined>;
  readFileText?: (path: string) => Promise<string>;
  readStdinText?: () => Promise<string>;
  writeStdout?: (text: string) => void;
}

export interface ConsoleConnection {
  url: string;
  token?: string;
}

const VALID_PROVIDERS = new Set<VoiceAgentProviderId>(["grok", "gemini", "codex", "claude", "personaplex"]);

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseCsvFlag(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function defaultReadStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function resolveConsoleConnection(deps: AgentsCliDeps = {}): Promise<ConsoleConnection> {
  const env = deps.env ?? process.env;
  const readSecret = deps.readSecret ?? ((key: string) => readSecretsKey(key).catch(() => undefined));

  const envUrl = env.AIS_CONSOLE_URL?.trim() || env.AIS_API_URL?.trim();
  const envToken = env.AIS_CONSOLE_TOKEN?.trim() || env.AIS_API_TOKEN?.trim();

  if (envUrl) {
    const token =
      envToken ||
      (await readSecret("AIS_CONSOLE_TOKEN"))?.trim() ||
      (await readSecret("AIS_API_TOKEN"))?.trim() ||
      undefined;
    return { url: trimTrailingSlash(envUrl), ...(token ? { token } : {}) };
  }

  const secretUrl =
    (await readSecret("AIS_CONSOLE_URL"))?.trim() ||
    (await readSecret("AIS_API_URL"))?.trim();
  if (secretUrl) {
    const token =
      envToken ||
      (await readSecret("AIS_CONSOLE_TOKEN"))?.trim() ||
      (await readSecret("AIS_API_TOKEN"))?.trim() ||
      undefined;
    return { url: trimTrailingSlash(secretUrl), ...(token ? { token } : {}) };
  }

  const state = await (deps.readState ?? readServerState)();
  if (state && (deps.readState !== undefined || pidAlive(state.pid))) {
    return {
      url: `http://127.0.0.1:${state.port}`,
      ...(state.token ? { token: state.token } : {}),
    };
  }

  throw new CliUsageError(
    "AIS console is not reachable. Start it with `ais web start` or set AIS_CONSOLE_URL.",
  );
}

async function consoleRequest<T>(
  conn: ConsoleConnection,
  path: string,
  opts: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<T> {
  const method = opts.method ?? "GET";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    accept: "application/json",
  };
  if (conn.token) {
    headers.authorization = `Bearer ${conn.token}`;
  }
  if (method !== "GET") {
    headers["x-ais-console"] = "1";
  }
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }

  let response: Response;
  try {
    response = await fetchImpl(`${conn.url}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      redirect: "error",
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to reach AIS console at ${conn.url}: ${detail}`);
  }

  const text = await response.text().catch(() => "");
  let parsed: unknown;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }

  if (!response.ok) {
    const serverError =
      parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : text.trim() || `HTTP ${response.status}`;
    throw new Error(`Console API error (${response.status}): ${serverError}`);
  }

  return parsed as T;
}

function formatAgentRow(agent: VoiceAgentRecord): string {
  const role = typeof agent.metadata?.role === "string" ? agent.metadata.role : "";
  const metaParts: string[] = [];
  if (agent.team) metaParts.push(`team=${agent.team}`);
  if (role) metaParts.push(`role=${role}`);
  if (agent.tags.length > 0) metaParts.push(`tags=${agent.tags.join(",")}`);
  if (agent.toolboxes.length > 0) metaParts.push(`toolboxes=${agent.toolboxes.join(",")}`);
  if (agent.textModel) metaParts.push(`textModel=${agent.textModel}`);
  const suffix = metaParts.length > 0 ? `  ${dim(metaParts.join("  "))}` : "";
  return `  ${cyan(agent.name)} ${dim(`(${agent.id})`)}  ${agent.provider}/${agent.voice}${suffix}`;
}

function formatAgentDetail(agent: VoiceAgentRecord): string {
  const role = typeof agent.metadata?.role === "string" ? agent.metadata.role : undefined;
  const lines = [
    `${bold(agent.name)} ${dim(`(${agent.id})`)}`,
    `  Provider:  ${agent.provider}`,
    `  Model:     ${agent.model}`,
    `  Voice:     ${agent.voice}`,
  ];
  if (agent.team) lines.push(`  Team:      ${agent.team}`);
  if (role) lines.push(`  Role:      ${role}`);
  if (agent.tags.length > 0) lines.push(`  Tags:      ${agent.tags.join(", ")}`);
  if (agent.toolboxes.length > 0) lines.push(`  Toolboxes: ${agent.toolboxes.join(", ")}`);
  if (agent.textModel) lines.push(`  TextModel: ${agent.textModel}`);
  if (agent.textProviderInstanceId) lines.push(`  TextProv:  ${agent.textProviderInstanceId}`);
  if (agent.customPrompt.trim()) lines.push(`  Prompt:    ${agent.customPrompt.trim()}`);
  return lines.join("\n");
}

function buildPayloadFromFlags(
  flags: ParsedFlags,
  base?: VoiceAgentRecord,
): Record<string, unknown> {
  const name = stringFlag(flags, "name") ?? base?.name;
  if (!name || !name.trim()) {
    throw new CliUsageError("--name=<name> is required.");
  }

  const rawProvider = stringFlag(flags, "provider") ?? base?.provider ?? "grok";
  if (!VALID_PROVIDERS.has(rawProvider as VoiceAgentProviderId)) {
    throw new CliUsageError('--provider must be one of: grok, gemini, codex, claude, personaplex.');
  }

  const payload: Record<string, unknown> = {
    ...(base ? {
      id: base.id,
      model: base.model,
      voice: base.voice,
      app: base.app,
      paletteId: base.paletteId,
      customPrompt: base.customPrompt,
      systemPrompt: base.systemPrompt,
      color: base.color,
      t3EnvironmentId: base.t3EnvironmentId,
      t3ThreadId: base.t3ThreadId,
      team: base.team,
      tags: base.tags,
      textModel: base.textModel,
      textProviderInstanceId: base.textProviderInstanceId,
      textOptions: base.textOptions,
      toolboxes: base.toolboxes,
      metadata: { ...base.metadata },
      sortOrder: base.sortOrder,
    } : {}),
    name: name.trim(),
    provider: rawProvider,
  };

  const id = stringFlag(flags, "id");
  if (id !== undefined && !base) payload.id = id;

  const model = stringFlag(flags, "model");
  if (model !== undefined) payload.model = model;

  const voice = stringFlag(flags, "voice");
  if (voice !== undefined) payload.voice = voice;

  const team = stringFlag(flags, "team");
  if (team !== undefined) payload.team = team;

  const tags = parseCsvFlag(stringFlag(flags, "tags"));
  if (tags !== undefined) payload.tags = tags;

  const textModel = stringFlag(flags, "text-model");
  if (textModel !== undefined) payload.textModel = textModel;

  const textProvider = stringFlag(flags, "text-provider");
  if (textProvider !== undefined) payload.textProviderInstanceId = textProvider;

  const prompt = stringFlag(flags, "prompt");
  if (prompt !== undefined) payload.customPrompt = prompt;

  const toolboxes = parseCsvFlag(stringFlag(flags, "toolboxes"));
  if (toolboxes !== undefined) payload.toolboxes = toolboxes;

  const role = stringFlag(flags, "role");
  if (role !== undefined) payload.role = role;

  return payload;
}

function parseBatchPayloads(rawText: string): Array<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CliUsageError(`Invalid JSON input: ${detail}`);
  }
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { agents?: unknown }).agents)
      ? (parsed as { agents: unknown[] }).agents
      : parsed && typeof parsed === "object"
        ? [parsed]
        : null;

  if (!items || items.length === 0) {
    throw new CliUsageError("JSON input must be an agent object, an array of agents, or an export bundle.");
  }

  const out: Array<Record<string, unknown>> = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new CliUsageError("Each agent entry must be a JSON object.");
    }
    const rec = { ...(item as Record<string, unknown>) };
    if (rec.provider === undefined || rec.provider === null || rec.provider === "") {
      rec.provider = "grok";
    }
    out.push(rec);
  }
  return out;
}

function buildFilterQuery(flags: ParsedFlags): string {
  const params = new URLSearchParams();
  const team = stringFlag(flags, "team");
  const tag = stringFlag(flags, "tag");
  const q = stringFlag(flags, "q");
  if (team) params.set("team", team);
  if (tag) params.set("tag", tag);
  if (q) params.set("q", q);
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export async function runAgentsCommand(
  positionals: string[],
  flags: ParsedFlags,
  deps: AgentsCliDeps = {},
): Promise<void> {
  const [sub = "list", ...rest] = positionals;
  const asJson = boolFlag(flags, "json");
  const write = deps.writeStdout ?? ((text: string) => console.log(text));
  const conn = await resolveConsoleConnection(deps);

  switch (sub) {
    case "list": {
      const qs = buildFilterQuery(flags);
      const data = await consoleRequest<{ agents: VoiceAgentRecord[]; backend?: string }>(
        conn,
        `/api/agents${qs}`,
        { fetchImpl: deps.fetch },
      );
      if (asJson) {
        write(JSON.stringify(data.agents, null, 2));
        return;
      }
      if (data.agents.length === 0) {
        write("No saved agents found.");
        return;
      }
      write(data.agents.map(formatAgentRow).join("\n"));
      return;
    }

    case "get": {
      const idOrName = rest[0]?.trim();
      if (!idOrName) {
        throw new CliUsageError("Usage: ais agents get <id-or-name> [--json]");
      }
      const data = await consoleRequest<{ agent: VoiceAgentRecord }>(
        conn,
        `/api/agents/${encodeURIComponent(idOrName)}`,
        { fetchImpl: deps.fetch },
      );
      if (asJson) {
        write(JSON.stringify(data.agent, null, 2));
        return;
      }
      write(formatAgentDetail(data.agent));
      return;
    }

    case "create": {
      const filePath = stringFlag(flags, "file");
      const fromStdin = boolFlag(flags, "stdin");
      if (filePath && fromStdin) {
        throw new CliUsageError("Use either --file=<path> or --stdin, not both.");
      }

      if (filePath || fromStdin) {
        const rawText = filePath
          ? await (deps.readFileText ?? ((p: string) => readFile(p, "utf8")))(filePath)
          : await (deps.readStdinText ?? defaultReadStdinText)();
        const payloads = parseBatchPayloads(rawText);
        const created: VoiceAgentRecord[] = [];
        for (const payload of payloads) {
          const res = await consoleRequest<{ agent: VoiceAgentRecord }>(conn, "/api/agents", {
            method: "POST",
            body: payload,
            fetchImpl: deps.fetch,
          });
          created.push(res.agent);
        }
        if (asJson) {
          write(JSON.stringify(created.length === 1 && !rawText.trim().startsWith("[") ? created[0] : created, null, 2));
          return;
        }
        write(`Created ${created.length} agent${created.length === 1 ? "" : "s"}:\n${created.map(formatAgentRow).join("\n")}`);
        return;
      }

      const payload = buildPayloadFromFlags(flags);
      const data = await consoleRequest<{ agent: VoiceAgentRecord }>(conn, "/api/agents", {
        method: "POST",
        body: payload,
        fetchImpl: deps.fetch,
      });
      if (asJson) {
        write(JSON.stringify(data.agent, null, 2));
        return;
      }
      write(`Created agent:\n${formatAgentDetail(data.agent)}`);
      return;
    }

    case "update": {
      const idOrName = rest[0]?.trim();
      if (!idOrName) {
        throw new CliUsageError("Usage: ais agents update <id-or-name> [--name=] [--team=] [--tags=] [...] [--json]");
      }
      const current = await consoleRequest<{ agent: VoiceAgentRecord }>(
        conn,
        `/api/agents/${encodeURIComponent(idOrName)}`,
        { fetchImpl: deps.fetch },
      );
      const payload = buildPayloadFromFlags(flags, current.agent);
      const updated = await consoleRequest<{ agent: VoiceAgentRecord }>(
        conn,
        `/api/agents/${encodeURIComponent(current.agent.id)}`,
        {
          method: "PUT",
          body: payload,
          fetchImpl: deps.fetch,
        },
      );
      if (asJson) {
        write(JSON.stringify(updated.agent, null, 2));
        return;
      }
      write(`Updated agent:\n${formatAgentDetail(updated.agent)}`);
      return;
    }

    case "delete": {
      const idOrName = rest[0]?.trim();
      if (!idOrName) {
        throw new CliUsageError("Usage: ais agents delete <id-or-name> [--json]");
      }
      const current = await consoleRequest<{ agent: VoiceAgentRecord }>(
        conn,
        `/api/agents/${encodeURIComponent(idOrName)}`,
        { fetchImpl: deps.fetch },
      );
      const res = await consoleRequest<{ ok: true; deleted?: boolean }>(
        conn,
        `/api/agents/${encodeURIComponent(current.agent.id)}`,
        {
          method: "DELETE",
          fetchImpl: deps.fetch,
        },
      );
      if (asJson) {
        write(JSON.stringify({ ok: res.ok, deleted: res.deleted ?? true, id: current.agent.id, name: current.agent.name }, null, 2));
        return;
      }
      write(`Deleted agent "${current.agent.name}" (${current.agent.id}).`);
      return;
    }

    case "export": {
      const qs = buildFilterQuery(flags);
      const bundle = await consoleRequest<{
        schemaVersion: number;
        exportedAt: string;
        agents: VoiceAgentRecord[];
      }>(conn, `/api/agents/export${qs}`, { fetchImpl: deps.fetch });
      write(JSON.stringify(bundle, null, 2));
      return;
    }

    default:
      throw new CliUsageError(
        `Unknown agents subcommand "${sub}". Use: list, get, create, update, delete, export.`,
      );
  }
}
